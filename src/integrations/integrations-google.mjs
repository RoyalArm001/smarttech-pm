import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { hardenFilePermissions, isLoopbackHost, isPlaceholderValue } from '../core/config.mjs';
import { decryptField, deriveSubkey, encryptField, randomToken } from '../auth/crypto.mjs';
import { utcNowSql, utcShiftSql } from '../db/db.mjs';
import { allowLocalIntegrations, safeOutboundRequest } from './integrations-net.mjs';
import { getIntegrationWithSecrets, updateIntegrationStatus, updateIntegrationTokens } from './integrations-store.mjs';
import { ensureSystemSettingsRow } from '../db/mysql-schema.mjs';
import { isMissingSchemaError } from '../auth/rbac.mjs';
import { HttpError } from '../core/validation.mjs';

const GOOGLE_SYSTEM_AAD = 'system:google_oauth:client_secret';
const GOOGLE_FILE_ID_RE = /^[A-Za-z0-9_-]{4,200}$/;
const SAFE_GOOGLE_LINK_HOSTS = new Set([
  'drive.google.com',
  'docs.google.com',
  'sheets.google.com',
  'slides.google.com',
  'forms.google.com',
  'www.googleapis.com',
]);
const GOOGLE_FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,webViewLink,iconLink,parents,shared,driveId,owners(displayName,emailAddress)';
const DRIVE_PREVIEW_BASES = Object.freeze({
  'application/vnd.google-apps.document': 'https://docs.google.com/document/d/',
  'application/vnd.google-apps.spreadsheet': 'https://docs.google.com/spreadsheets/d/',
  'application/vnd.google-apps.presentation': 'https://docs.google.com/presentation/d/',
});

function allowedGoogleApiHosts(cfg) {
  const hosts = new Set(['accounts.google.com', 'oauth2.googleapis.com', 'www.googleapis.com', 'drive.googleapis.com']);
  if (allowLocalIntegrations(cfg)) {
    for (const raw of [cfg.integrations.google.authUrl, cfg.integrations.google.tokenUrl, cfg.integrations.google.revokeUrl, cfg.integrations.google.userInfoUrl, cfg.integrations.google.apiBaseUrl]) {
      try {
        const h = new URL(raw).hostname.toLowerCase();
        if (isLoopbackHost(h)) hosts.add(h);
      } catch { /* ignore */ }
    }
  }
  return hosts;
}

export function assertGoogleConfigured(cfg) {
  if (!cfg?.integrations?.google?.configured) {
    throw new HttpError(
      503,
      'Интеграция Google Drive ещё не настроена администратором системы',
      'INTEGRATION_NOT_CONFIGURED'
    );
  }
}

function googleSystemSubkey(cfg) {
  return deriveSubkey(cfg.dataKey, 'system-google-oauth-v1');
}

function defaultGoogleRedirectUri(cfg) {
  return cfg.appOrigin ? `${cfg.appOrigin}/api/v1/integrations/google/callback` : '';
}

function serializeEnvLineMap(entries) {
  const lines = [];
  for (const [k, v] of Object.entries(entries)) {
    if (v === undefined || v === null) continue;
    const val = String(v).replace(/[\r\n]/g, '');
    if (/[\s#"'$]/.test(val)) {
      lines.push(`${k}="${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
    } else {
      lines.push(`${k}=${val}`);
    }
  }
  return lines.join('\n') + '\n';
}

function syncCentralGoogleToSharedEnv(cfg, { clientId, clientSecret, apiKey, appId, redirectUri }) {
  const sharedDir = cfg.sharedDir;
  if (!sharedDir || cfg.isTest) return false;
  const envPath = path.join(sharedDir, '.env');
  if (!fs.existsSync(envPath)) return false;
  try {
    const existing = parseEnv(fs.readFileSync(envPath, 'utf8'));
    const next = { ...existing };
    const setOrDel = (key, val) => {
      if (val) next[key] = val;
      else delete next[key];
    };
    setOrDel('GOOGLE_CLIENT_ID', clientId);
    setOrDel('GOOGLE_CLIENT_SECRET', clientSecret);
    setOrDel('GOOGLE_API_KEY', apiKey);
    setOrDel('GOOGLE_APP_ID', appId);
    setOrDel('GOOGLE_REDIRECT_URI', redirectUri && redirectUri !== defaultGoogleRedirectUri(cfg) ? redirectUri : '');
    const tmpPath = `${envPath}.tmp-google-${process.pid}`;
    fs.writeFileSync(tmpPath, serializeEnvLineMap(next), { mode: 0o600 });
    fs.renameSync(tmpPath, envPath);
    hardenFilePermissions(envPath);
    return true;
  } catch {
    return false;
  }
}

export function applyCentralGoogleConfigToCfg(cfg, {
  clientId = '',
  clientSecret = '',
  apiKey = '',
  appId = '',
  redirectUri = '',
  source = 'unconfigured',
}) {
  const g = cfg?.integrations?.google;
  if (!g) return;
  const cleanClientId = String(clientId || '').trim();
  const cleanSecret = String(clientSecret || '').trim();
  const cleanApiKey = String(apiKey || '').trim();
  const cleanAppId = String(appId || '').trim();
  const cleanRedirect = String(redirectUri || '').trim() || defaultGoogleRedirectUri(cfg);

  g.clientId = cleanClientId;
  g.apiKey = cleanApiKey;
  g.appId = cleanAppId;
  g.redirectUri = cleanRedirect;
  g.configured = Boolean(cleanClientId && cleanSecret);
  g.pickerEnabled = Boolean(cleanClientId && cleanSecret && cleanApiKey);
  g.configSource = g.configured ? source : 'unconfigured';
  Object.defineProperty(g, 'clientSecret', {
    value: cleanSecret,
    enumerable: false,
    writable: true,
    configurable: true,
  });
}

/**
 * Loads the centrally saved Google OAuth / Picker configuration from MySQL `system_settings`
 * and merges it with `.env` fallback so configuration persists across updates, restarts, and rollbacks.
 */
export function hydrateCentralGoogleConfig(db, cfg) {
  if (!db || db.isSetupMemory || !cfg?.integrations?.google || !cfg.dataKey) return false;
  let row = null;
  try {
    row = db.get(
      `SELECT google_client_id, google_client_secret_enc, google_api_key, google_app_id, google_redirect_uri
       FROM system_settings
       WHERE id = 1`
    );
  } catch (err) {
    if (isMissingSchemaError(err)) return false;
    return false;
  }
  if (!row) return false;

  const dbClientId = String(row.google_client_id || '').trim();
  const dbApiKey = String(row.google_api_key || '').trim();
  const dbAppId = String(row.google_app_id || '').trim();
  const dbRedirect = String(row.google_redirect_uri || '').trim();
  let dbClientSecret = '';
  let secretDecryptError = false;
  if (row.google_client_secret_enc) {
    try {
      dbClientSecret = decryptField(String(row.google_client_secret_enc), googleSystemSubkey(cfg), GOOGLE_SYSTEM_AAD);
    } catch {
      dbClientSecret = '';
      secretDecryptError = true;
    }
  }
  if (cfg?.integrations?.google) {
    cfg.integrations.google.secretDecryptError = secretDecryptError;
  }

  const hasAnyDbValue = Boolean(dbClientId || dbClientSecret || dbApiKey || dbAppId || dbRedirect);
  if (!hasAnyDbValue) return false;

  const cur = cfg.integrations.google;
  const effectiveClientId = dbClientId || cur.clientId || '';
  const effectiveSecret = dbClientSecret || cur.clientSecret || '';
  const effectiveApiKey = dbApiKey || cur.apiKey || '';
  const effectiveAppId = dbAppId || cur.appId || '';
  const effectiveRedirect = dbRedirect || cur.redirectUri || defaultGoogleRedirectUri(cfg);

  applyCentralGoogleConfigToCfg(cfg, {
    clientId: effectiveClientId,
    clientSecret: effectiveSecret,
    apiKey: effectiveApiKey,
    appId: effectiveAppId,
    redirectUri: effectiveRedirect,
    source: dbClientId && dbClientSecret ? 'database' : (cur.configSource || 'env'),
  });
  return true;
}

export function getPublicAdminGoogleConfig(db, cfg, fallbackRedirectUri = '') {
  hydrateCentralGoogleConfig(db, cfg);
  const g = cfg.integrations.google;
  const defUri = defaultGoogleRedirectUri(cfg) || fallbackRedirectUri;
  return {
    configured: Boolean(g.configured),
    pickerEnabled: Boolean(g.pickerEnabled),
    clientId: g.clientId || '',
    hasClientSecret: Boolean(g.clientSecret),
    apiKey: g.apiKey || '',
    appId: g.appId || '',
    redirectUri: g.redirectUri || defUri,
    defaultRedirectUri: defUri,
    source: g.configSource || (g.configured ? 'env' : 'unconfigured'),
    scopes: g.scopes,
    readOnly: true,
  };
}

export function saveCentralGoogleConfig(db, cfg, input = {}, fallbackRedirectUri = '') {
  if (!db || db.isSetupMemory) {
    throw new HttpError(503, 'Сохранение центральной конфигурации Google доступно после настройки базы данных MySQL');
  }
  hydrateCentralGoogleConfig(db, cfg);

  const clientId = String(input.clientId ?? '').trim();
  const submittedSecret = String(input.clientSecret ?? '').trim();
  const clearClientSecret = Boolean(input.clearClientSecret);
  const apiKey = String(input.apiKey ?? '').trim();
  const appId = String(input.appId ?? '').trim();
  const rawRedirect = String(input.redirectUri ?? '').trim();

  for (const [label, val] of [
    ['Google Client ID', clientId],
    ['Google Client Secret', submittedSecret],
    ['Google Picker API Key', apiKey],
    ['Google App ID', appId],
  ]) {
    if (val && isPlaceholderValue(val)) {
      throw new HttpError(400, `${label} не может содержать значение-заглушку`);
    }
  }
  if (clientId.length > 255) throw new HttpError(400, 'Google Client ID слишком длинный (макс. 255 символов)');
  if (submittedSecret.length > 512) throw new HttpError(400, 'Google Client Secret слишком длинный');
  if (apiKey.length > 255) throw new HttpError(400, 'Google Picker API Key слишком длинный');
  if (appId && !/^[A-Za-z0-9._-]{1,128}$/.test(appId)) {
    throw new HttpError(400, 'Google App ID (Project Number) должен содержать только цифры или латинские символы');
  }

  let redirectUri = '';
  if (rawRedirect) {
    let parsed;
    try { parsed = new URL(rawRedirect); } catch {
      throw new HttpError(400, 'Некорректный формат Redirect URI');
    }
    if (parsed.username || parsed.password || parsed.hash) {
      throw new HttpError(400, 'Redirect URI не должен содержать учётные данные или фрагмент');
    }
    if (cfg.isProduction && parsed.protocol !== 'https:' && !isLoopbackHost(parsed.hostname)) {
      throw new HttpError(400, 'В production Redirect URI должен использовать HTTPS');
    }
    if (!['https:', 'http:'].includes(parsed.protocol)) {
      throw new HttpError(400, 'Redirect URI должен начинаться с https:// или http://');
    }
    redirectUri = parsed.toString().replace(/\/+$/, '');
  }

  const effectiveSecret = clearClientSecret
    ? ''
    : (submittedSecret || (clientId ? cfg.integrations.google.clientSecret || '' : ''));

  if (clientId && !effectiveSecret) {
    throw new HttpError(400, 'Укажите Google Client Secret для завершения центральной настройки OAuth');
  }
  if (!clientId && effectiveSecret) {
    throw new HttpError(400, 'Укажите Google Client ID вместе с Google Client Secret');
  }

  const encSecret = effectiveSecret
    ? encryptField(effectiveSecret, googleSystemSubkey(cfg), GOOGLE_SYSTEM_AAD)
    : null;
  const nowSql = utcNowSql();

  ensureSystemSettingsRow(db, nowSql);
  db.run(
    `UPDATE system_settings
     SET google_client_id = ?,
         google_client_secret_enc = ?,
         google_api_key = ?,
         google_app_id = ?,
         google_redirect_uri = ?,
         updated_at = ?
     WHERE id = 1`,
    clientId,
    encSecret,
    apiKey,
    appId,
    redirectUri,
    nowSql
  );

  applyCentralGoogleConfigToCfg(cfg, {
    clientId,
    clientSecret: effectiveSecret,
    apiKey,
    appId,
    redirectUri: redirectUri || defaultGoogleRedirectUri(cfg) || fallbackRedirectUri,
    source: clientId && effectiveSecret ? 'database' : 'unconfigured',
  });

  const envSynced = syncCentralGoogleToSharedEnv(cfg, {
    clientId,
    clientSecret: effectiveSecret,
    apiKey,
    appId,
    redirectUri,
  });

  return {
    ...getPublicAdminGoogleConfig(db, cfg, fallbackRedirectUri),
    envSynced,
  };
}

export function sanitizeGoogleWebUrl(rawUrl, cfg) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    if (allowLocalIntegrations(cfg) && (u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(host)) {
      return u.toString();
    }
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    if (!SAFE_GOOGLE_LINK_HOSTS.has(host)) return '';
    return u.toString();
  } catch {
    return '';
  }
}

export function assertValidGoogleFileId(fileId) {
  const clean = String(fileId || '').trim();
  if (!GOOGLE_FILE_ID_RE.test(clean)) {
    throw new HttpError(400, 'Некорректный идентификатор файла Google Drive', 'INVALID_FILE_ID');
  }
  return clean;
}

function escapeDriveQueryLiteral(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/[\0\r\n]/g, ' ');
}

function parseJsonSafe(buf) {
  if (!buf || !buf.length) return null;
  try { return JSON.parse(buf.toString('utf8')); } catch { return null; }
}

function mapGoogleError(status, retryAfterSec = 0, fallback = 'Ошибка запроса к Google Drive') {
  if (status === 401) return new HttpError(401, 'Требуется повторная авторизация Google Drive', 'INTEGRATION_REAUTH_REQUIRED');
  if (status === 403) return new HttpError(403, 'Нет доступа к этому файлу в Google Drive', 'REMOTE_ACCESS_REQUIRED');
  if (status === 404) return new HttpError(404, 'Файл не найден или недоступен в Google Drive', 'REMOTE_ACCESS_REQUIRED');
  if (status === 429) {
    const err = new HttpError(429, 'Google Drive ограничил частоту запросов. Повторите позже.', 'UPSTREAM_RATE_LIMIT');
    if (retryAfterSec) err.retryAfterSec = retryAfterSec;
    return err;
  }
  if (status >= 500) return new HttpError(503, 'Сервис Google Drive временно недоступен', 'UPSTREAM_UNAVAILABLE');
  return new HttpError(502, `${fallback} (HTTP ${status})`, 'UPSTREAM_ERROR');
}

export function createPkcePair() {
  const codeVerifier = randomToken(48);
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function buildGoogleAuthUrl(cfg, { state, codeChallenge, redirectUri }) {
  assertGoogleConfigured(cfg);
  const g = cfg.integrations.google;
  const u = new URL(g.authUrl);
  u.searchParams.set('client_id', g.clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', g.scopes.join(' '));
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('include_granted_scopes', 'true');
  u.searchParams.set('prompt', 'consent select_account');
  return u.toString();
}

export async function exchangeGoogleCode(cfg, { code, codeVerifier, redirectUri }) {
  assertGoogleConfigured(cfg);
  const g = cfg.integrations.google;
  const form = new URLSearchParams({
    code: String(code),
    client_id: g.clientId,
    client_secret: g.clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: codeVerifier,
  }).toString();
  const res = await safeOutboundRequest(g.tokenUrl, cfg, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(form),
      Accept: 'application/json',
    },
    body: form,
    allowedHosts: allowedGoogleApiHosts(cfg),
    maxBytes: 64 * 1024,
  });
  const json = parseJsonSafe(res.body);
  if (res.status < 200 || res.status >= 300 || typeof json?.access_token !== 'string') {
    throw new HttpError(400, 'Не удалось обменять код авторизации Google OAuth', 'OAUTH_EXCHANGE_FAILED');
  }
  const expiresIn = Math.max(60, Number(json.expires_in) || 3600);
  const out = {
    tokenExpiresAt: utcShiftSql(expiresIn * 1000),
    scopes: String(json.scope || '').split(/\s+/).filter(Boolean),
  };
  Object.defineProperty(out, 'accessToken', { value: json.access_token, enumerable: false });
  Object.defineProperty(out, 'refreshToken', { value: typeof json.refresh_token === 'string' ? json.refresh_token : '', enumerable: false });
  return out;
}

export async function fetchGoogleUserInfo(accessToken, cfg) {
  const res = await safeOutboundRequest(cfg.integrations.google.userInfoUrl, cfg, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    allowedHosts: allowedGoogleApiHosts(cfg),
    maxBytes: 64 * 1024,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapGoogleError(res.status, res.retryAfterSec, 'Не удалось получить профиль Google');
  }
  const json = parseJsonSafe(res.body) || {};
  return {
    accountId: String(json.sub || '').trim().slice(0, 180),
    accountEmail: String(json.email || '').trim().toLowerCase().slice(0, 190),
    accountName: String(json.name || json.email || 'Google Drive').trim().slice(0, 180),
  };
}

/**
 * Returns a valid Google Drive OAuth access token strictly for `userId`, refreshing once via single-flight if expired.
 */
export async function ensureFreshGoogleConnection(db, cfg, userId, singleFlight, { forceRefresh = false } = {}) {
  assertGoogleConfigured(cfg);
  const conn = getIntegrationWithSecrets(db, cfg, userId, 'google_drive');
  if (!conn) {
    throw new HttpError(409, 'Подключите личный Google Drive в Настройках → Интеграции', 'INTEGRATION_NOT_CONNECTED');
  }
  if (conn.decryptError) {
    throw new HttpError(409, 'Локальная ошибка расшифровки учётных данных Google Drive (проверьте ключ шифрования)', 'INTEGRATION_DECRYPT_ERROR');
  }
  const expMs = conn.tokenExpiresAt ? Date.parse(conn.tokenExpiresAt.replace(' ', 'T') + 'Z') : 0;
  const fresh = !forceRefresh && conn.status === 'connected' && conn.accessSecret && (!expMs || expMs - Date.now() > 60_000);
  if (fresh) return conn;
  if (!conn.refreshSecret) {
    updateIntegrationStatus(db, userId, 'google_drive', 'needs_reauth', 'Срок действия токена Google истёк; выполните повторный вход.');
    throw new HttpError(401, 'Срок действия токена Google Drive истёк. Подключите аккаунт повторно.', 'INTEGRATION_REAUTH_REQUIRED');
  }
  return singleFlight.run(`google-refresh:${userId}`, async () => {
    const latest = getIntegrationWithSecrets(db, cfg, userId, 'google_drive');
    if (!latest) throw new HttpError(409, 'Google Drive отключён', 'INTEGRATION_NOT_CONNECTED');
    if (latest.decryptError) {
      throw new HttpError(409, 'Локальная ошибка расшифровки учётных данных Google Drive (проверьте ключ шифрования)', 'INTEGRATION_DECRYPT_ERROR');
    }
    const latestExp = latest.tokenExpiresAt ? Date.parse(latest.tokenExpiresAt.replace(' ', 'T') + 'Z') : 0;
    if (!forceRefresh && latest.status === 'connected' && latest.accessSecret && latestExp - Date.now() > 60_000) {
      return latest;
    }
    const g = cfg.integrations.google;
    const form = new URLSearchParams({
      client_id: g.clientId,
      client_secret: g.clientSecret,
      refresh_token: latest.refreshSecret,
      grant_type: 'refresh_token',
    }).toString();
    const res = await safeOutboundRequest(g.tokenUrl, cfg, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(form),
        Accept: 'application/json',
      },
      body: form,
      allowedHosts: allowedGoogleApiHosts(cfg),
      maxBytes: 64 * 1024,
    });
    const json = parseJsonSafe(res.body);
    if (res.status === 400 || res.status === 401 || json?.error === 'invalid_grant') {
      updateIntegrationStatus(db, userId, 'google_drive', 'needs_reauth', 'Доступ Google Drive отозван; подключите аккаунт снова.');
      throw new HttpError(401, 'Доступ Google Drive истёк или отозван. Подключите аккаунт повторно.', 'INTEGRATION_REAUTH_REQUIRED');
    }
    if (res.status < 200 || res.status >= 300 || typeof json?.access_token !== 'string') {
      throw mapGoogleError(res.status, res.retryAfterSec, 'Не удалось обновить токен Google Drive');
    }
    const expiresIn = Math.max(60, Number(json.expires_in) || 3600);
    const tokenExpiresAt = utcShiftSql(expiresIn * 1000);
    const scopes = json.scope ? String(json.scope).split(/\s+/).filter(Boolean) : null;
    updateIntegrationTokens(db, cfg, userId, 'google_drive', {
      accessSecret: json.access_token,
      refreshSecret: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null,
      tokenExpiresAt,
      scopes,
    });
    return getIntegrationWithSecrets(db, cfg, userId, 'google_drive');
  });
}

export async function revokeGoogleToken(conn, cfg) {
  const token = conn?.refreshSecret || conn?.accessSecret;
  if (!token) return;
  try {
    const body = new URLSearchParams({ token }).toString();
    await safeOutboundRequest(cfg.integrations.google.revokeUrl, cfg, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
      body,
      allowedHosts: allowedGoogleApiHosts(cfg),
      timeoutMs: 5_000,
      maxBytes: 16 * 1024,
      skipCircuit: true,
    });
  } catch { /* best-effort revocation; local credentials are always removed */ }
}

function normalizeGoogleFile(raw, cfg) {
  const id = String(raw.id || '');
  const mimeType = String(raw.mimeType || 'application/octet-stream');
  const isDir = mimeType === 'application/vnd.google-apps.folder';
  const webViewLink = sanitizeGoogleWebUrl(raw.webViewLink, cfg)
    || (GOOGLE_FILE_ID_RE.test(id)
      ? (isDir ? `https://drive.google.com/drive/folders/${encodeURIComponent(id)}` : `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`)
      : '');
  const previewBase = DRIVE_PREVIEW_BASES[mimeType] || 'https://drive.google.com/file/d/';
  const previewUrl = !isDir && GOOGLE_FILE_ID_RE.test(id)
    ? sanitizeGoogleWebUrl(`${previewBase}${encodeURIComponent(id)}/preview`, cfg)
    : '';
  return {
    provider: 'google_drive',
    id,
    fileId: id,
    name: String(raw.name || 'file').slice(0, 255),
    mimeType,
    isDir,
    sizeBytes: Number.isFinite(Number(raw.size)) && Number(raw.size) >= 0 ? Number(raw.size) : 0,
    modifiedAt: raw.modifiedTime || null,
    webUrl: webViewLink,
    previewUrl,
    driveId: raw.driveId ? String(raw.driveId) : '',
    readOnly: true,
    shared: Boolean(raw.shared),
    ownerName: raw.owners?.[0]?.displayName || raw.owners?.[0]?.emailAddress || '',
  };
}

export async function listGoogleSharedDrives(accessToken, cfg, { pageToken = '', pageSize = 50 } = {}) {
  const params = new URLSearchParams({
    pageSize: String(Math.max(1, Math.min(100, Number(pageSize) || 50))),
    fields: 'nextPageToken,drives(id,name)',
  });
  if (pageToken) params.set('pageToken', String(pageToken).slice(0, 500));
  const url = `${cfg.integrations.google.apiBaseUrl}/drive/v3/drives?${params.toString()}`;
  const res = await safeOutboundRequest(url, cfg, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    allowedHosts: allowedGoogleApiHosts(cfg),
    maxBytes: 512 * 1024,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapGoogleError(res.status, res.retryAfterSec, 'Не удалось получить список общих дисков Google Drive');
  }
  const json = parseJsonSafe(res.body) || {};
  const drives = Array.isArray(json.drives)
    ? json.drives
      .filter(d => d && GOOGLE_FILE_ID_RE.test(String(d.id || '')))
      .map(d => ({
        id: String(d.id),
        name: String(d.name || 'Shared Drive').slice(0, 200),
      }))
    : [];
  return {
    drives,
    nextPageToken: typeof json.nextPageToken === 'string' ? json.nextPageToken : '',
  };
}

export async function listGoogleFiles(accessToken, cfg, {
  query = '',
  folderId = '',
  driveMode = 'my_drive',
  driveId = '',
  pageToken = '',
  pageSize = 25,
} = {}) {
  const mode = ['my_drive', 'shared_drives', 'shared_with_me'].includes(driveMode) ? driveMode : 'my_drive';
  const cleanDriveId = driveId ? assertValidGoogleFileId(driveId) : '';
  const clauses = ['trashed = false'];
  const cleanQuery = String(query || '').trim();
  if (cleanQuery) {
    clauses.push(`name contains '${escapeDriveQueryLiteral(cleanQuery.slice(0, 120))}'`);
  } else if (mode === 'shared_with_me') {
    if (folderId && folderId !== 'root') {
      const cleanFolder = assertValidGoogleFileId(folderId);
      clauses.push(`'${escapeDriveQueryLiteral(cleanFolder)}' in parents`);
    } else {
      clauses.push('sharedWithMe = true');
    }
  } else if (mode === 'shared_drives' && cleanDriveId) {
    const parentRef = folderId && folderId !== 'root' ? assertValidGoogleFileId(folderId) : cleanDriveId;
    clauses.push(`'${escapeDriveQueryLiteral(parentRef)}' in parents`);
  } else if (folderId) {
    const cleanFolder = folderId === 'root' ? 'root' : assertValidGoogleFileId(folderId);
    clauses.push(`'${escapeDriveQueryLiteral(cleanFolder)}' in parents`);
  } else if (mode === 'my_drive') {
    clauses.push("'root' in parents");
  }

  const params = new URLSearchParams({
    q: clauses.join(' and '),
    pageSize: String(Math.max(1, Math.min(50, Number(pageSize) || 25))),
    orderBy: 'folder,modifiedTime desc,name',
    fields: `nextPageToken,files(${GOOGLE_FILE_FIELDS})`,
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  if (cleanDriveId) {
    params.set('corpora', 'drive');
    params.set('driveId', cleanDriveId);
  } else if (cleanQuery || mode === 'shared_with_me') {
    params.set('corpora', 'allDrives');
  }
  if (pageToken) params.set('pageToken', String(pageToken).slice(0, 500));
  const url = `${cfg.integrations.google.apiBaseUrl}/drive/v3/files?${params.toString()}`;
  const res = await safeOutboundRequest(url, cfg, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    allowedHosts: allowedGoogleApiHosts(cfg),
    maxBytes: 1024 * 1024,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapGoogleError(res.status, res.retryAfterSec, 'Не удалось получить список файлов Google Drive');
  }
  const json = parseJsonSafe(res.body) || {};
  return {
    driveMode: mode,
    driveId: cleanDriveId,
    folderId: folderId || (cleanQuery ? '' : (cleanDriveId || (mode === 'shared_with_me' ? '' : 'root'))),
    nextPageToken: typeof json.nextPageToken === 'string' ? json.nextPageToken : '',
    items: Array.isArray(json.files) ? json.files.map(f => normalizeGoogleFile(f, cfg)) : [],
  };
}

export async function getGoogleFileMetadata(accessToken, cfg, fileId) {
  const cleanId = assertValidGoogleFileId(fileId);
  const params = new URLSearchParams({
    fields: GOOGLE_FILE_FIELDS,
    supportsAllDrives: 'true',
  });
  const url = `${cfg.integrations.google.apiBaseUrl}/drive/v3/files/${encodeURIComponent(cleanId)}?${params.toString()}`;
  const res = await safeOutboundRequest(url, cfg, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    allowedHosts: allowedGoogleApiHosts(cfg),
    maxBytes: 128 * 1024,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapGoogleError(res.status, res.retryAfterSec, 'Не удалось проверить файл Google Drive');
  }
  const json = parseJsonSafe(res.body);
  if (!json?.id) throw new HttpError(404, 'Файл не найден в Google Drive', 'REMOTE_ACCESS_REQUIRED');
  return normalizeGoogleFile(json, cfg);
}

/**
 * Opens an authenticated Google Drive file stream for internal SmartTech PM storage.
 * Google Workspace documents are exported as PDF; ordinary binary files use alt=media.
 */
export async function downloadGoogleFile(accessToken, cfg, fileId, { mimeType = '' } = {}) {
  const cleanId = assertValidGoogleFileId(fileId);
  const isWorkspace = String(mimeType || '').startsWith('application/vnd.google-apps.');
  const url = isWorkspace
    ? `${cfg.integrations.google.apiBaseUrl}/drive/v3/files/${encodeURIComponent(cleanId)}/export?mimeType=application%2Fpdf`
    : `${cfg.integrations.google.apiBaseUrl}/drive/v3/files/${encodeURIComponent(cleanId)}?alt=media&supportsAllDrives=true`;
  const res = await safeOutboundRequest(url, cfg, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: isWorkspace ? 'application/pdf' : 'application/octet-stream',
    },
    allowedHosts: allowedGoogleApiHosts(cfg),
    stream: true,
    timeoutMs: 60_000,
  });
  if (res.status < 200 || res.status >= 300) {
    res.destroy();
    throw mapGoogleError(res.status, res.retryAfterSec, 'Не удалось скачать файл из Google Drive');
  }
  return {
    stream: res.stream,
    destroy: res.destroy,
    contentType: String(res.headers['content-type'] || (isWorkspace ? 'application/pdf' : 'application/octet-stream')).split(';')[0].trim().toLowerCase(),
    contentLength: res.headers['content-length'] || null,
    exportedPdf: isWorkspace,
  };
}
