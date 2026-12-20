import crypto from 'node:crypto';
import { decryptField, deriveSubkey, encryptField, randomToken, sha256Hex } from '../auth/crypto.mjs';
import { utcNowSql, utcShiftSql } from '../db/db.mjs';

const VALID_PROVIDERS = new Set(['nextcloud', 'google_drive']);

export function integrationSubkey(cfg) {
  return deriveSubkey(cfg.dataKey, 'user-integrations-v1');
}

function aadFor(userId, provider, field) {
  return `integration:${userId}:${provider}:${field}`;
}

function safeParseJson(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

/**
 * Strips all encrypted/raw secret material before exposing connection metadata to the owning user.
 */
export function toPublicIntegration(row) {
  if (!row) return null;
  return {
    provider: row.provider,
    connected: row.status === 'connected',
    status: row.status,
    authType: row.auth_type,
    baseUrl: row.base_url || '',
    accountId: row.account_id || '',
    loginName: row.login_name || '',
    accountEmail: row.account_email || '',
    accountName: row.account_name || '',
    scopes: safeParseJson(row.scopes_json, []),
    capabilities: safeParseJson(row.capabilities_json, {}),
    tokenExpiresAt: row.token_expires_at || null,
    hasRefreshToken: Boolean(row.refresh_secret_enc),
    lastError: row.last_error || '',
    lastCheckedAt: row.last_checked_at || null,
    connectedAt: row.connected_at || null,
    updatedAt: row.updated_at || null,
  };
}

export function listPublicIntegrations(db, userId) {
  const rows = db.all(
    `SELECT provider, base_url, auth_type, account_id, login_name, account_email, account_name,
            CASE WHEN refresh_secret_enc IS NOT NULL AND refresh_secret_enc != '' THEN 1 ELSE 0 END AS refresh_secret_enc,
            token_expires_at, scopes_json, capabilities_json, status, last_error, last_checked_at, connected_at, updated_at
     FROM user_integrations
     WHERE user_id = ?`,
    userId
  );
  const byProvider = Object.create(null);
  for (const r of rows) byProvider[r.provider] = toPublicIntegration(r);
  return byProvider;
}

export function getIntegrationWithSecrets(db, cfg, userId, provider) {
  if (!VALID_PROVIDERS.has(provider)) return null;
  const row = db.get(
    `SELECT id, user_id, provider, base_url, auth_type, account_id, login_name, account_email, account_name,
            access_secret_enc, refresh_secret_enc, token_expires_at, scopes_json, capabilities_json,
            status, last_error, last_checked_at, connected_at, updated_at
     FROM user_integrations
     WHERE user_id = ? AND provider = ?`,
    userId,
    provider
  );
  if (!row) return null;
  const key = integrationSubkey(cfg);
  let accessSecret = '';
  let refreshSecret = '';
  try {
    accessSecret = row.access_secret_enc ? decryptField(row.access_secret_enc, key, aadFor(userId, provider, 'access')) : '';
    refreshSecret = row.refresh_secret_enc ? decryptField(row.refresh_secret_enc, key, aadFor(userId, provider, 'refresh')) : '';
  } catch {
    // Credential decryption failure is a LOCAL encryption/configuration problem,
    // NOT an upstream Nextcloud/Google auth expiration. Preserve encrypted ciphertext
    // untouched and never misclassify as needs_reauth!
    const errMsg = 'Локальная ошибка расшифровки учётных данных интеграции (проверьте ключ шифрования).';
    try { updateIntegrationStatus(db, userId, provider, 'error', errMsg); } catch { /* non-fatal */ }
    const broken = toPublicIntegration({ ...row, status: 'error', last_error: errMsg });
    broken.userId = userId;
    broken.decryptError = true;
    broken.errorCode = 'INTEGRATION_DECRYPT_ERROR';
    Object.defineProperty(broken, 'accessSecret', { value: '', enumerable: false, writable: true });
    Object.defineProperty(broken, 'refreshSecret', { value: '', enumerable: false, writable: true });
    return broken;
  }
  const record = toPublicIntegration(row);
  record.userId = userId;
  // Non-enumerable secrets prevent accidental JSON serialization or logging.
  Object.defineProperty(record, 'accessSecret', { value: accessSecret, enumerable: false, writable: true });
  Object.defineProperty(record, 'refreshSecret', { value: refreshSecret, enumerable: false, writable: true });
  return record;
}

function syncMonitoringConnectedFields(db, userId, provider, checkedAtSql, capabilities = null) {
  if (!checkedAtSql) return;
  try {
    let capsObj = capabilities;
    if (capsObj && typeof capsObj === 'string') {
      try { capsObj = JSON.parse(capsObj); } catch { capsObj = null; }
    }
    let talkStatus = 'unknown';
    if (provider === 'nextcloud') {
      if (capsObj && typeof capsObj.talkInstalled === 'boolean') {
        talkStatus = capsObj.talkInstalled ? 'connected' : 'disconnected';
      } else {
        talkStatus = 'connected';
      }
    } else {
      talkStatus = 'disconnected';
    }
    db.run(
      `UPDATE /* sync_connected */ user_integrations
       SET last_sync_at = ?,
           connected_at = COALESCE(connected_at, ?),
           consecutive_failures = 0,
           next_retry_after = NULL,
           files_status = 'connected',
           talk_status = ?
       WHERE user_id = ? AND provider = ?`,
      checkedAtSql,
      checkedAtSql,
      talkStatus,
      userId,
      provider
    );
  } catch { /* non-fatal on pre-018 schemas or partial mocks */ }
}

export function upsertIntegration(db, cfg, {
  userId,
  provider,
  baseUrl = '',
  authType,
  accountId = '',
  loginName = '',
  accountEmail = '',
  accountName = '',
  accessSecret,
  refreshSecret,
  preserveAccessIfEmpty = true,
  allowClearAccessSecret = false,
  preserveRefreshIfEmpty = false,
  preserveMetadataIfEmpty = false,
  tokenExpiresAt = null,
  scopes = [],
  capabilities = {},
  status = 'connected',
  lastError = '',
  lastCheckedAt = undefined,
}) {
  if (!VALID_PROVIDERS.has(provider)) throw new Error(`Unsupported provider: ${provider}`);
  const key = integrationSubkey(cfg);
  const nowSql = utcNowSql();
  const checkedAtSql = lastCheckedAt === undefined ? nowSql : lastCheckedAt;
  let accessEnc = accessSecret ? encryptField(accessSecret, key, aadFor(userId, provider, 'access')) : null;
  let refreshEnc = refreshSecret ? encryptField(refreshSecret, key, aadFor(userId, provider, 'refresh')) : null;
  const scopesJson = JSON.stringify(Array.isArray(scopes) ? scopes : []);
  let capsJson = JSON.stringify(capabilities && typeof capabilities === 'object' ? capabilities : {});
  let effAccountName = String(accountName || '');

  db.tx(() => {
    const existing = db.get(
      'SELECT id, access_secret_enc, refresh_secret_enc, account_name, capabilities_json FROM user_integrations WHERE user_id = ? AND provider = ?',
      userId,
      provider
    );
    if (!accessEnc && !allowClearAccessSecret && preserveAccessIfEmpty && existing?.access_secret_enc) {
      accessEnc = existing.access_secret_enc;
    }
    if (!refreshEnc && preserveRefreshIfEmpty && existing?.refresh_secret_enc) {
      refreshEnc = existing.refresh_secret_enc;
    }
    if (preserveMetadataIfEmpty && existing) {
      if (!effAccountName && existing.account_name) effAccountName = String(existing.account_name);
      if ((!capabilities || Object.keys(capabilities).length === 0) && existing.capabilities_json) {
        capsJson = existing.capabilities_json;
      }
    }
    if (existing) {
      db.run(
        `UPDATE user_integrations
         SET base_url = ?, auth_type = ?, account_id = ?, login_name = ?, account_email = ?, account_name = ?,
             access_secret_enc = ?, refresh_secret_enc = ?, token_expires_at = ?,
             scopes_json = ?, capabilities_json = ?, status = ?, last_error = ?,
             last_checked_at = ?, updated_at = ?
         WHERE user_id = ? AND provider = ?`,
        baseUrl,
        authType,
        String(accountId || ''),
        String(loginName || ''),
        String(accountEmail || ''),
        effAccountName,
        accessEnc,
        refreshEnc,
        tokenExpiresAt || null,
        scopesJson,
        capsJson,
        status,
        String(lastError || '').slice(0, 300),
        checkedAtSql,
        nowSql,
        userId,
        provider
      );
    } else {
      db.run(
        `INSERT INTO user_integrations (
           user_id, provider, base_url, auth_type, account_id, login_name, account_email, account_name,
           access_secret_enc, refresh_secret_enc, token_expires_at, scopes_json, capabilities_json,
           status, last_error, last_checked_at, connected_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        userId,
        provider,
        baseUrl,
        authType,
        String(accountId || ''),
        String(loginName || ''),
        String(accountEmail || ''),
        effAccountName,
        accessEnc,
        refreshEnc,
        tokenExpiresAt || null,
        scopesJson,
        capsJson,
        status,
        String(lastError || '').slice(0, 300),
        checkedAtSql,
        nowSql,
        nowSql
      );
    }
    if (status === 'connected' && checkedAtSql !== null) {
      syncMonitoringConnectedFields(db, userId, provider, checkedAtSql, capsJson);
    }
  });
  return listPublicIntegrations(db, userId)[provider];
}

export function updateIntegrationStatus(db, userId, provider, status, lastError = '', capabilities = null) {
  const nowSql = utcNowSql();
  if (capabilities !== null) {
    db.run(
      `UPDATE user_integrations
       SET status = ?, last_error = ?, capabilities_json = ?, last_checked_at = ?, updated_at = ?
       WHERE user_id = ? AND provider = ?`,
      status,
      String(lastError || '').slice(0, 300),
      JSON.stringify(capabilities),
      nowSql,
      nowSql,
      userId,
      provider
    );
  } else {
    db.run(
      `UPDATE user_integrations
       SET status = ?, last_error = ?, last_checked_at = ?, updated_at = ?
       WHERE user_id = ? AND provider = ?`,
      status,
      String(lastError || '').slice(0, 300),
      nowSql,
      nowSql,
      userId,
      provider
    );
  }
  if (status === 'connected' && !capabilities?._monitoring?.temporary) {
    syncMonitoringConnectedFields(db, userId, provider, nowSql, capabilities);
  }
}

export function updateIntegrationTokens(db, cfg, userId, provider, { accessSecret, refreshSecret = null, tokenExpiresAt = null, scopes = null }) {
  const key = integrationSubkey(cfg);
  const nowSql = utcNowSql();
  const accessEnc = encryptField(accessSecret, key, aadFor(userId, provider, 'access'));
  const sets = ['access_secret_enc = ?', 'token_expires_at = ?', "status = 'connected'", "last_error = ''", 'updated_at = ?'];
  const params = [accessEnc, tokenExpiresAt || null, nowSql];
  if (refreshSecret) {
    sets.push('refresh_secret_enc = ?');
    params.push(encryptField(refreshSecret, key, aadFor(userId, provider, 'refresh')));
  }
  if (Array.isArray(scopes) && scopes.length) {
    sets.push('scopes_json = ?');
    params.push(JSON.stringify(scopes));
  }
  params.push(userId, provider);
  db.run(`UPDATE user_integrations SET ${sets.join(', ')} WHERE user_id = ? AND provider = ?`, ...params);
}

export function deleteIntegration(db, userId, provider) {
  db.run('DELETE FROM user_integrations WHERE user_id = ? AND provider = ?', userId, provider);
  db.run('DELETE FROM integration_oauth_states WHERE user_id = ? AND provider = ?', userId, provider);
}

/* ================= Short-lived OAuth / Login Flow v2 States ================= */
export function cleanupExpiredIntegrationStates(db) {
  if (!db || db.isSetupMemory) return;
  try {
    const has = db.engine === 'mysql'
      ? db.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'integration_oauth_states'")
      : db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='integration_oauth_states'");
    if (!has) return;
    db.run('DELETE FROM integration_oauth_states WHERE expires_at <= ?', utcNowSql());
  } catch { /* ignore on legacy DBs */ }
}

export function createFlowState(db, cfg, { userId, provider, baseUrl = '', redirectUri = '', payload = {}, ttlMs = 10 * 60_000 }) {
  cleanupExpiredIntegrationStates(db);
  // Keep at most 5 active pending flows per user/provider to prevent table churn
  const existing = db.all(
    'SELECT state_hash FROM integration_oauth_states WHERE user_id = ? AND provider = ? ORDER BY created_at DESC',
    userId,
    provider
  );
  if (existing.length >= 5) {
    for (const stale of existing.slice(4)) {
      db.run('DELETE FROM integration_oauth_states WHERE state_hash = ?', stale.state_hash);
    }
  }
  const token = randomToken(32);
  const hash = sha256Hex(token);
  const key = integrationSubkey(cfg);
  const payloadEnc = encryptField(JSON.stringify(payload), key, aadFor(userId, provider, 'state'));
  const expiresAt = utcShiftSql(ttlMs);
  db.run(
    `INSERT INTO integration_oauth_states (state_hash, user_id, provider, base_url, redirect_uri, payload_enc, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    hash,
    userId,
    provider,
    baseUrl,
    redirectUri,
    payloadEnc,
    expiresAt
  );
  return { token, expiresAt };
}

export function readFlowState(db, cfg, { token, userId, provider, consume = false }) {
  if (typeof token !== 'string' || token.length < 16 || token.length > 200) return null;
  const hash = sha256Hex(token);
  const nowSql = utcNowSql();
  let row;
  if (consume) {
    row = db.tx(() => {
      const found = db.get(
        'SELECT state_hash, user_id, provider, base_url, redirect_uri, payload_enc, expires_at FROM integration_oauth_states WHERE state_hash = ?',
        hash
      );
      if (!found) return null;
      if (found.provider !== provider || found.user_id !== userId) return null;
      db.run('DELETE FROM integration_oauth_states WHERE state_hash = ?', hash);
      return found;
    });
  } else {
    row = db.get(
      'SELECT state_hash, user_id, provider, base_url, redirect_uri, payload_enc, expires_at FROM integration_oauth_states WHERE state_hash = ? AND user_id = ? AND provider = ?',
      hash,
      userId,
      provider
    );
  }
  if (!row) return null;
  if (row.expires_at <= nowSql) {
    db.run('DELETE FROM integration_oauth_states WHERE state_hash = ?', hash);
    return null;
  }
  try {
    const key = integrationSubkey(cfg);
    const payload = JSON.parse(decryptField(row.payload_enc, key, aadFor(userId, provider, 'state')));
    return {
      userId: row.user_id,
      provider: row.provider,
      baseUrl: row.base_url,
      redirectUri: row.redirect_uri,
      expiresAt: row.expires_at,
      payload,
    };
  } catch {
    db.run('DELETE FROM integration_oauth_states WHERE state_hash = ?', hash);
    return null;
  }
}

export function deleteFlowState(db, token, userId, provider) {
  if (typeof token !== 'string' || !token) return;
  db.run(
    'DELETE FROM integration_oauth_states WHERE state_hash = ? AND user_id = ? AND provider = ?',
    sha256Hex(token),
    userId,
    provider
  );
}

/**
 * Verifies and atomically consumes a Google OAuth callback state using the short-lived HttpOnly SameSite=Lax
 * binding cookie when the browser withheld the main SameSite=Strict session cookie on cross-site redirect.
 */
export function consumeGoogleFlowByBindCookie(db, cfg, { token, bindToken }) {
  if (typeof token !== 'string' || token.length < 16 || typeof bindToken !== 'string' || bindToken.length < 16) {
    return null;
  }
  const hash = sha256Hex(token);
  const nowSql = utcNowSql();
  const row = db.get(
    "SELECT state_hash, user_id, provider, base_url, redirect_uri, payload_enc, expires_at FROM integration_oauth_states WHERE state_hash = ? AND provider = 'google_drive'",
    hash
  );
  if (!row) return null;
  if (row.expires_at <= nowSql) {
    db.run('DELETE FROM integration_oauth_states WHERE state_hash = ?', hash);
    return null;
  }
  let payload;
  try {
    const key = integrationSubkey(cfg);
    payload = JSON.parse(decryptField(row.payload_enc, key, aadFor(row.user_id, 'google_drive', 'state')));
  } catch {
    db.run('DELETE FROM integration_oauth_states WHERE state_hash = ?', hash);
    return null;
  }
  const actualHash = Buffer.from(sha256Hex(bindToken), 'utf8');
  const expectedHash = Buffer.from(String(payload?.bindHash || ''), 'utf8');
  if (actualHash.length !== expectedHash.length || !crypto.timingSafeEqual(actualHash, expectedHash)) {
    return null;
  }
  const del = db.run('DELETE FROM integration_oauth_states WHERE state_hash = ?', hash);
  if (!del?.changes) return null;
  return {
    userId: row.user_id,
    provider: row.provider,
    baseUrl: row.base_url,
    redirectUri: row.redirect_uri,
    expiresAt: row.expires_at,
    payload,
  };
}

/**
 * Maps Nextcloud account IDs on the exact same Nextcloud server to local user display metadata (never credentials).
 */
export function findLocalUsersByNextcloudAccount(db, baseUrl, accountIds) {
  const unique = [...new Set((accountIds || []).map(x => String(x || '')).filter(Boolean))];
  const map = new Map();
  if (!baseUrl || !unique.length) return map;
  const ph = unique.map(() => '?').join(',');
  const rows = db.all(
    `SELECT ui.account_id, u.id, u.name
     FROM user_integrations ui
     JOIN users u ON u.id = ui.user_id
     WHERE ui.provider = 'nextcloud' AND ui.base_url = ? AND ui.status = 'connected' AND u.active = 1
       AND ui.account_id IN (${ph})`,
    baseUrl,
    ...unique
  );
  for (const r of rows) {
    map.set(r.account_id, { id: r.id, name: r.name });
  }
  return map;
}

/**
 * Returns connected Nextcloud account IDs for specified local colleagues on the exact same Nextcloud server.
 * Used solely when a sender explicitly opts into granting a private user share (shareType=0).
 */
export function findConnectedNextcloudAccountsForUsers(db, baseUrl, userIds) {
  const unique = [...new Set((userIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!baseUrl || !unique.length) return [];
  const ph = unique.map(() => '?').join(',');
  return db.all(
    `SELECT ui.user_id AS userId, ui.account_id AS accountId
     FROM user_integrations ui
     JOIN users u ON u.id = ui.user_id
     WHERE ui.provider = 'nextcloud' AND ui.base_url = ? AND ui.status = 'connected'
       AND u.active = 1 AND ui.account_id != '' AND ui.user_id IN (${ph})`,
    baseUrl,
    ...unique
  );
}
