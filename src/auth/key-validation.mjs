import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decryptBuffer, decryptField, deriveSubkey } from './crypto.mjs';

const STREAM_MAGIC = Buffer.from('STFS1', 'ascii');
const LEGACY_DOC_MAGIC = Buffer.from('STF1', 'ascii');

function tableExists(db, name) {
  try {
    if (db.engine === 'mysql') {
      return Boolean(
        db.get('SELECT 1 AS e FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', name)
      );
    }
    return Boolean(db.get("SELECT 1 AS e FROM sqlite_master WHERE type = 'table' AND name = ?", name));
  } catch {
    return false;
  }
}

function columnExists(db, table, col) {
  try {
    if (db.engine === 'mysql') {
      return Boolean(
        db.get(
          'SELECT 1 AS e FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
          table,
          col
        )
      );
    }
    return db.all(`PRAGMA table_info("${table}")`).some(r => r.name === col);
  } catch {
    return false;
  }
}

function resolveUnder(baseDir, relPath) {
  if (!baseDir || !relPath) return null;
  const root = path.resolve(baseDir);
  const full = path.resolve(root, relPath);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

export function verifyDocumentFileDecryption(filePath, dataKey, docUuid) {
  const raw = fs.readFileSync(filePath);
  if (raw.length < 32 || !raw.subarray(0, 4).equals(LEGACY_DOC_MAGIC)) {
    throw new Error('Invalid encrypted document header');
  }
  const key = deriveSubkey(dataKey, 'document-encryption-v1');
  const iv = raw.subarray(4, 16);
  const tag = raw.subarray(16, 32);
  const ct = raw.subarray(32);
  const plain = decryptBuffer(ct, iv, tag, key, docUuid);
  plain.fill(0);
}

export function verifyStreamBlobDecryption(filePath, dataKey) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.allocUnsafe(21);
    if (fs.readSync(fd, header, 0, 21, 0) !== 21 || !header.subarray(0, 5).equals(STREAM_MAGIC)) {
      throw new Error('Invalid STFS1 stream blob header');
    }
    const salt = header.subarray(5, 21);
    const lenBuf = Buffer.allocUnsafe(4);
    if (fs.readSync(fd, lenBuf, 0, 4, 21) !== 4) {
      throw new Error('Truncated STFS1 chunk header');
    }
    const plainLen = lenBuf.readUInt32BE(0);
    if (plainLen > 256 * 1024) throw new Error('Invalid STFS1 chunk length');
    const frameLen = 12 + 16 + plainLen;
    const frame = Buffer.allocUnsafe(frameLen);
    if (fs.readSync(fd, frame, 0, frameLen, 25) !== frameLen) {
      throw new Error('Truncated STFS1 chunk frame');
    }
    const chunkKey = Buffer.from(
      crypto.hkdfSync('sha256', deriveSubkey(dataKey, 'storage-stream-blob-v1'), salt, Buffer.from('smarttech-stfs1-chunk'), 32)
    );
    const iv = frame.subarray(0, 12);
    const tag = frame.subarray(12, 28);
    const ct = frame.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', chunkKey, iv);
    decipher.setAAD(Buffer.from(`c:0:${plainLen === 0 ? 1 : 0}`));
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(ct), decipher.final()]);
    dec.fill(0);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Counts encrypted records and validates that `cfg.dataKey` decrypts every supported encrypted data class.
 */
export function inspectEncryptedRecords(db, cfg = null) {
  const empty = {
    any: false,
    profiles: 0,
    mfaUsers: 0,
    integrations: 0,
    oauthStates: 0,
    pushSubscriptions: 0,
    systemSettings: 0,
    mailSystem: 0,
    mailAccounts: 0,
    documents: 0,
    files: 0,
    documentsOnDisk: 0,
    blobsOnDisk: 0,
  };
  if (!db || db.engine === 'setup_memory') return empty;

  const safeCount = (table, sql) => {
    if (!tableExists(db, table)) return 0;
    try { return Number(db.get(sql)?.n || 0); } catch { return 0; }
  };

  const profiles = safeCount(
    'employee_profiles',
    `SELECT COUNT(*) AS n FROM employee_profiles
     WHERE phone_enc LIKE 'enc:v1:%' OR address_enc LIKE 'enc:v1:%'
        OR national_id_enc LIKE 'enc:v1:%' OR emergency_contact_enc LIKE 'enc:v1:%'
        OR salary_enc LIKE 'enc:v1:%' OR hr_notes_enc LIKE 'enc:v1:%'`
  );
  const mfaUsers = safeCount(
    'users',
    "SELECT COUNT(*) AS n FROM users WHERE mfa_secret_enc LIKE 'enc:v1:%' OR mfa_pending_secret_enc LIKE 'enc:v1:%'"
  );
  const integrations = safeCount(
    'user_integrations',
    "SELECT COUNT(*) AS n FROM user_integrations WHERE access_secret_enc LIKE 'enc:v1:%' OR refresh_secret_enc LIKE 'enc:v1:%'"
  );
  const oauthStates = safeCount(
    'integration_oauth_states',
    "SELECT COUNT(*) AS n FROM integration_oauth_states WHERE payload_enc LIKE 'enc:v1:%'"
  );
  const pushSubscriptions = safeCount(
    'push_subscriptions',
    "SELECT COUNT(*) AS n FROM push_subscriptions WHERE auth_enc LIKE 'enc:v1:%'"
  );
  let systemSettings = 0;
  if (tableExists(db, 'system_settings')) {
    const ssCols = ['mysql_password_enc', 'vapid_private_key_enc', 'google_client_secret_enc'].filter(c => columnExists(db, 'system_settings', c));
    if (ssCols.length) {
      systemSettings = safeCount(
        'system_settings',
        `SELECT COUNT(*) AS n FROM system_settings WHERE ${ssCols.map(c => `${c} LIKE 'enc:v1:%'`).join(' OR ')}`
      );
    }
  }
  const mailSystem = safeCount(
    'mail_system_settings',
    "SELECT COUNT(*) AS n FROM mail_system_settings WHERE cpanel_token_enc LIKE 'enc:v1:%'"
  );
  const mailAccounts = safeCount(
    'user_mail_accounts',
    "SELECT COUNT(*) AS n FROM user_mail_accounts WHERE password_enc LIKE 'enc:v1:%'"
  ) + safeCount(
    'user_mail_extras',
    "SELECT COUNT(*) AS n FROM user_mail_extras WHERE password_enc LIKE 'enc:v1:%'"
  );
  const documents = safeCount('documents', 'SELECT COUNT(*) AS n FROM documents');
  const files = safeCount('files', "SELECT COUNT(*) AS n FROM files WHERE status = 'active'");

  let documentsOnDisk = 0;
  let blobsOnDisk = 0;
  if (cfg?.uploadsDir) {
    if (documents > 0 && tableExists(db, 'documents')) {
      for (const row of db.all('SELECT uuid, stored_name FROM documents')) {
        const full = resolveUnder(cfg.uploadsDir, row.stored_name);
        if (full && fs.existsSync(full)) documentsOnDisk++;
      }
    }
    if (tableExists(db, 'file_blobs')) {
      for (const row of db.all('SELECT stored_name FROM file_blobs')) {
        const full = resolveUnder(cfg.uploadsDir, row.stored_name);
        if (full && fs.existsSync(full)) blobsOnDisk++;
      }
    }
  }

  const any = (
    profiles + mfaUsers + integrations + oauthStates + pushSubscriptions + systemSettings
    + mailSystem + mailAccounts + documentsOnDisk + blobsOnDisk
  ) > 0;

  return {
    any,
    profiles,
    mfaUsers,
    integrations,
    oauthStates,
    pushSubscriptions,
    systemSettings,
    mailSystem,
    mailAccounts,
    documents,
    files,
    documentsOnDisk,
    blobsOnDisk,
  };
}

export function validateDataKeyAgainstEncryptedStore(db, cfg, { sampleOnly = false, checkFilesDisk = true } = {}) {
  const details = { checked: 0, categories: [] };
  if (!db || db.engine === 'setup_memory' || !cfg?.dataKey) return details;

  const limitSql = sampleOnly ? ' LIMIT 1' : '';
  const mark = cat => {
    details.checked++;
    if (!details.categories.includes(cat)) details.categories.push(cat);
  };

  // 1. Employee PII columns
  if (tableExists(db, 'employee_profiles')) {
    const key = deriveSubkey(cfg.dataKey, 'employee-pii-v1');
    const cols = ['phone_enc', 'address_enc', 'national_id_enc', 'emergency_contact_enc', 'salary_enc', 'hr_notes_enc']
      .filter(c => columnExists(db, 'employee_profiles', c));
    for (const col of cols) {
      const rows = db.all(
        `SELECT user_id AS id, ${col} AS value FROM employee_profiles WHERE ${col} LIKE 'enc:v1:%'${limitSql}`
      );
      for (const row of rows) {
        decryptField(row.value, key, `emp:${row.id}`);
        mark(`employee_profiles.${col}`);
      }
    }
  }

  // 2. MFA secrets & pending secrets
  if (tableExists(db, 'users')) {
    const key = deriveSubkey(cfg.dataKey, 'mfa-totp-secret-v1');
    for (const [col, suffix] of [['mfa_secret_enc', ''], ['mfa_pending_secret_enc', ':pending']]) {
      if (!columnExists(db, 'users', col)) continue;
      const rows = db.all(`SELECT id, ${col} AS value FROM users WHERE ${col} LIKE 'enc:v1:%'${limitSql}`);
      for (const row of rows) {
        decryptField(row.value, key, `user:${row.id}${suffix}`);
        mark(`users.${col}`);
      }
    }
  }

  // 3. Integration OAuth credentials & pending flow states
  if (tableExists(db, 'user_integrations')) {
    const key = deriveSubkey(cfg.dataKey, 'user-integrations-v1');
    for (const [col, field] of [['access_secret_enc', 'access'], ['refresh_secret_enc', 'refresh']]) {
      if (!columnExists(db, 'user_integrations', col)) continue;
      const rows = db.all(`SELECT user_id, provider, ${col} AS value FROM user_integrations WHERE ${col} LIKE 'enc:v1:%'${limitSql}`);
      for (const row of rows) {
        decryptField(row.value, key, `integration:${row.user_id}:${row.provider}:${field}`);
        mark(`user_integrations.${col}`);
      }
    }
  }
  if (tableExists(db, 'integration_oauth_states') && columnExists(db, 'integration_oauth_states', 'payload_enc')) {
    const key = deriveSubkey(cfg.dataKey, 'user-integrations-v1');
    const rows = db.all(`SELECT user_id, provider, payload_enc AS value FROM integration_oauth_states WHERE payload_enc LIKE 'enc:v1:%'${limitSql}`);
    for (const row of rows) {
      decryptField(row.value, key, `integration:${row.user_id}:${row.provider}:state`);
      mark('integration_oauth_states.payload_enc');
    }
  }

  // 4. Web Push subscription auth secrets
  if (tableExists(db, 'push_subscriptions') && columnExists(db, 'push_subscriptions', 'auth_enc')) {
    const key = deriveSubkey(cfg.dataKey, 'push-subscription-auth-v1');
    const rows = db.all(`SELECT user_id, endpoint_hash, auth_enc AS value FROM push_subscriptions WHERE auth_enc LIKE 'enc:v1:%'${limitSql}`);
    for (const row of rows) {
      decryptField(row.value, key, `push:${row.user_id}:${row.endpoint_hash}:auth`);
      mark('push_subscriptions.auth_enc');
    }
  }

  // 5. System settings (DB cred, VAPID private key, Google OAuth secret)
  if (tableExists(db, 'system_settings')) {
    const ssSpecs = [
      ['mysql_password_enc', 'mysql-cred-v1', 'mysql:cred:1'],
      ['vapid_private_key_enc', 'system-vapid-v1', 'system:web_push:vapid_private_key'],
      ['google_client_secret_enc', 'system-google-oauth-v1', 'system:google_oauth:client_secret'],
    ];
    for (const [col, subinfo, aad] of ssSpecs) {
      if (!columnExists(db, 'system_settings', col)) continue;
      const rows = db.all(`SELECT ${col} AS value FROM system_settings WHERE ${col} LIKE 'enc:v1:%'${limitSql}`);
      if (!rows.length) continue;
      const key = deriveSubkey(cfg.dataKey, subinfo);
      for (const row of rows) {
        decryptField(row.value, key, aad);
        mark(`system_settings.${col}`);
      }
    }
  }

  // 5b. Built-in Webmail encrypted credentials (IMAP/SMTP passwords + optional cPanel API token)
  if (tableExists(db, 'mail_system_settings') && columnExists(db, 'mail_system_settings', 'cpanel_token_enc')) {
    const key = deriveSubkey(cfg.dataKey, 'user-webmail-v1');
    const rows = db.all(`SELECT cpanel_token_enc AS value FROM mail_system_settings WHERE cpanel_token_enc LIKE 'enc:v1:%'${limitSql}`);
    for (const row of rows) {
      decryptField(row.value, key, 'webmail:system:cpanel_token');
      mark('mail_system_settings.cpanel_token_enc');
    }
  }
  if (tableExists(db, 'user_mail_accounts') && columnExists(db, 'user_mail_accounts', 'password_enc')) {
    const key = deriveSubkey(cfg.dataKey, 'user-webmail-v1');
    const rows = db.all(`SELECT user_id, password_enc AS value FROM user_mail_accounts WHERE password_enc LIKE 'enc:v1:%'${limitSql}`);
    for (const row of rows) {
      decryptField(row.value, key, `webmail:${Number(row.user_id)}:password`);
      mark('user_mail_accounts.password_enc');
    }
  }

  if (tableExists(db, 'user_mail_extras')) {
    const key = deriveSubkey(cfg.dataKey, 'user-webmail-v1');
    for (const row of db.all(`SELECT user_id, account_id, password_enc FROM user_mail_extras WHERE password_enc LIKE 'enc:v1:%'${limitSql}`)) {
      decryptField(row.password_enc, key, `webmail:${Number(row.user_id)}:${row.account_id}:password`);
      mark('user_mail_extras.password_enc');
    }
  }

  // 6. Physical encrypted documents (.bin.enc) & managed attachment stream blobs (STFS1)
  if (checkFilesDisk && cfg.uploadsDir) {
    if (tableExists(db, 'documents')) {
      const docs = db.all(`SELECT uuid, stored_name FROM documents ORDER BY id DESC`);
      let checkedDocs = 0;
      for (const doc of docs) {
        const full = resolveUnder(cfg.uploadsDir, doc.stored_name);
        if (!full || !fs.existsSync(full)) continue;
        verifyDocumentFileDecryption(full, cfg.dataKey, doc.uuid);
        mark('documents');
        checkedDocs++;
        if (sampleOnly && checkedDocs >= 1) break;
      }
    }
    if (tableExists(db, 'file_blobs')) {
      const blobs = db.all('SELECT stored_name FROM file_blobs ORDER BY created_at DESC');
      let checkedBlobs = 0;
      for (const blob of blobs) {
        const full = resolveUnder(cfg.uploadsDir, blob.stored_name);
        if (!full || !fs.existsSync(full)) continue;
        verifyStreamBlobDecryption(full, cfg.dataKey);
        mark('file_blobs');
        checkedBlobs++;
        if (sampleOnly && checkedBlobs >= 1) break;
      }
    }
  }

  return details;
}
