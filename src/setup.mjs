import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import {
  APP_ROOT,
  ensurePrivateDir,
  hardenFilePermissions,
  inspectEnvReadiness,
  isPlaceholderValue,
  isSubpath,
  loadConfig,
} from './config.mjs';
import { mfaSubkey, piiSubkey } from './auth.mjs';
import { decryptField, hashPassword, hashPasswordSync, verifyPassword } from './crypto.mjs';
import { utcNowSql } from './db.mjs';
import {
  decryptMysqlPassword,
  encryptMysqlPassword,
  MYSQL_UNAVAILABLE_CODES,
  MysqlDatabase,
  savedMysqlPasswordFor,
  translateMysqlError,
  wrapMysqlHelpers,
} from './mysql-db.mjs';
import { migrateSqliteToMysql } from './mysql-migrate.mjs';
import { probeMysqlConnection } from './mysql-probe.mjs';
import { initializeMysqlSchema } from './mysql-schema.mjs';
import { HttpError, emailStr, str } from './validation.mjs';

const SETUP_TOKEN_PREFIX = 'st2_';
export const SETUP_TOKEN_TTL_MS = 60 * 60 * 1000;

export function setupTokenPath(cfg) {
  const dir = cfg.sharedDir || cfg.dataRoot;
  return path.join(dir, '.setup-token');
}

function setupStatePath(cfg) {
  const dir = cfg.sharedDir || cfg.dataRoot;
  return path.join(dir, '.setup-state.json');
}

export function ensureSetupToken(cfg) {
  if (!cfg.setupMode || cfg.setupLocked) return null;
  const p = setupTokenPath(cfg);
  ensurePrivateDir(path.dirname(p));
  if (fs.existsSync(p)) {
    const cur = fs.readFileSync(p, 'utf8').trim();
    if (verifySetupToken(cfg, cur)) {
      hardenFilePermissions(p);
      return cur;
    }
  }
  const tok = `${SETUP_TOKEN_PREFIX}${crypto.randomBytes(24).toString('base64url')}`;
  fs.writeFileSync(p, `${tok}\n`, { mode: 0o600 });
  hardenFilePermissions(p);
  return tok;
}

export function verifySetupToken(cfg, presented) {
  if (!cfg.setupMode || cfg.setupLocked) return false;
  const raw = String(presented || '').trim();
  if (!raw.startsWith(SETUP_TOKEN_PREFIX) || raw.length < 24) return false;
  const p = setupTokenPath(cfg);
  if (!fs.existsSync(p)) return false;
  let expected;
  try {
    const age = Date.now() - fs.statSync(p).mtimeMs;
    if (age < -1000 || age >= SETUP_TOKEN_TTL_MS) return false;
    expected = fs.readFileSync(p, 'utf8').trim();
  } catch { return false; }
  if (!expected.startsWith(SETUP_TOKEN_PREFIX)) return false;
  const a = Buffer.from(raw, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// File ownership serializes token use across Passenger workers. A crashed claim fails closed.
export function consumeSetupToken(cfg, presented) {
  const tokenFile = setupTokenPath(cfg), claimFile = tokenFile + '.claim';
  let claim;
  try {
    claim = fs.openSync(claimFile, 'wx', 0o600);
    if (!verifySetupToken(cfg, presented)) return false;
    fs.unlinkSync(tokenFile);
    return true;
  } catch { return false; }
  finally {
    if (claim !== undefined) {
      fs.closeSync(claim);
      fs.unlinkSync(claimFile);
    }
  }
}

export function clearSetupArtifacts(cfg) {
  for (const p of [setupTokenPath(cfg), setupStatePath(cfg)]) {
    if (fs.existsSync(p)) {
      fs.rmSync(p, { force: true });
    }
  }
}

export function hasEncryptedRecords(db) {
  if (!db || db.engine === 'setup_memory') {
    return { any: false, profiles: 0, mfaUsers: 0, integrations: 0, documents: 0, files: 0 };
  }
  const hasTable = name => {
    try {
      return Boolean(
        db.get('SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', name)
      );
    } catch {
      return false;
    }
  };
  const safeCount = (table, sql) => {
    if (!hasTable(table)) return 0;
    try {
      return Number(db.get(sql)?.n || 0);
    } catch {
      return 0;
    }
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
  const documents = safeCount('documents', 'SELECT COUNT(*) AS n FROM documents');
  const files = safeCount('files', "SELECT COUNT(*) AS n FROM files WHERE status = 'active'");
  return { any: profiles + mfaUsers + integrations > 0, profiles, mfaUsers, integrations, documents, files };
}

/**
 * In-memory / shared-state setup handle used ONLY in Setup Mode before MySQL connection
 * parameters have been saved. Never touches or creates a live SQLite application database.
 */
export function createPreDbSetupHandle(cfg) {
  const stateFile = setupStatePath(cfg);
  const setupLog = path.join(cfg.logsDir || cfg.sharedDir || cfg.dataRoot, 'setup-audit.log');
  ensurePrivateDir(path.dirname(stateFile));
  ensurePrivateDir(path.dirname(setupLog));

  let state = { admin: null, sessions: [], rateLimits: {} };
  if (fs.existsSync(stateFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        state = {
          admin: parsed.admin || null,
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
          rateLimits: parsed.rateLimits && typeof parsed.rateLimits === 'object' ? parsed.rateLimits : {},
        };
      }
    } catch { /* start fresh setup state */ }
  }
  if (!state.admin && cfg.adminEmail && cfg.adminPassword) {
    state.admin = {
      id: 1,
      name: 'Супер Администратор',
      title: 'Руководитель системы',
      email: cfg.adminEmail,
      password_hash: hashPasswordSync(cfg.adminPassword),
      access: 'super_admin',
      active: 1,
      account_status: 'active',
      activated_at: null,
      deleted_at: null,
      deleted_by: null,
      original_email: null,
      must_change_password: 0,
      mfa_enabled: 0,
      mfa_secret_enc: null,
      mfa_pending_secret_enc: null,
      mfa_pending_expires_at: null,
      mfa_last_used_step: null,
      permissions_json: null,
    };
  }

  const persist = () => {
    fs.writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
    hardenFilePermissions(stateFile);
  };

  function setupError() {
    return new HttpError(503, 'База данных MySQL/MariaDB ещё не настроена. Завершите настройку через /setup.', 'SETUP_REQUIRED');
  }

  return {
    engine: 'setup_memory',
    isSetupMemory: true,
    serverVersion: '',
    isConnected: () => false,
    ping() { throw setupError(); },
    recordExists: () => false,
    clearStmtCache: () => {},
    getSeededAdmin() { return state.admin ? { ...state.admin } : null; },
    setAdmin({ id = 1, name, title = 'Руководитель системы', email, passwordHash }) {
      state.admin = {
        id,
        name,
        title,
        email: email.toLowerCase(),
        password_hash: passwordHash,
        access: 'super_admin',
        active: 1,
        account_status: 'active',
        activated_at: null,
        deleted_at: null,
        deleted_by: null,
        original_email: null,
        must_change_password: 0,
        mfa_enabled: 0,
        mfa_secret_enc: null,
        mfa_pending_secret_enc: null,
        mfa_pending_expires_at: null,
        mfa_last_used_step: null,
        permissions_json: null,
      };
      persist();
      return state.admin;
    },
    get(sql, ...params) {
      const s = String(sql).trim();
      if (/FROM users WHERE email = \?/i.test(s)) {
        const target = String(params[0] || '').trim().toLowerCase();
        return state.admin && state.admin.email === target ? { account_status: 'active', ...state.admin } : undefined;
      }
      if (/FROM users WHERE id = \?/i.test(s)) {
        return state.admin && Number(state.admin.id) === Number(params[0]) ? { account_status: 'active', ...state.admin } : undefined;
      }
      if (/SELECT COUNT\(\*\) AS n FROM users/i.test(s)) {
        return { n: state.admin ? 1 : 0 };
      }
      if (/FROM login_rate_limits WHERE bucket_key = \?/i.test(s)) {
        return state.rateLimits[String(params[0])] || undefined;
      }
      if (/FROM sessions s JOIN users u ON u\.id = s\.user_id\s+WHERE s\.token_hash = \?/i.test(s)) {
        const hit = state.sessions.find(x => x.token_hash === params[0]);
        if (!hit || !state.admin) return undefined;
        return {
          sid: hit.id,
          revokedAt: hit.revoked_at || null,
          exp: hit.expires_at,
          lastUsedAt: hit.last_used_at,
          mfaRestricted: hit.mfa_restricted || 0,
          id: state.admin.id,
          name: state.admin.name,
          title: state.admin.title,
          email: state.admin.email,
          access: state.admin.access,
          active: 1,
          accountStatus: state.admin.account_status ?? 'active',
          deletedAt: state.admin.deleted_at ?? null,
          mfaEnabled: 0,
          mustChangePassword: 0,
          permissionsJson: null,
        };
      }
      if (/FROM sessions s JOIN users u ON u\.id = s\.user_id\s+WHERE s\.id = \? AND s\.user_id = \?/i.test(s)) {
        const hit = state.sessions.find(x => x.id === params[0] && x.user_id === params[1]);
        if (!hit || !state.admin) return undefined;
        return {
          sid: hit.id,
          revokedAt: hit.revoked_at || null,
          exp: hit.expires_at,
          clientType: hit.client_type,
          mfaRestricted: hit.mfa_restricted || 0,
          id: state.admin.id,
          name: state.admin.name,
          title: state.admin.title,
          email: state.admin.email,
          access: state.admin.access,
          active: 1,
          accountStatus: state.admin.account_status ?? 'active',
          deletedAt: state.admin.deleted_at ?? null,
          mfaEnabled: 0,
          mustChangePassword: 0,
          permissionsJson: null,
        };
      }
      if (/FROM trusted_devices/i.test(s)) return undefined;
      if (/FROM security_notifications/i.test(s)) return undefined;
      return undefined;
    },
    all(sql) {
      if (/FROM users/i.test(String(sql))) {
        return state.admin ? [{ ...state.admin }] : [];
      }
      return [];
    },
    run(sql, ...params) {
      const s = String(sql).trim();
      if (/^INSERT INTO login_rate_limits/i.test(s)) {
        const [bucket_key, first_attempt_at, updated_at] = params;
        state.rateLimits[bucket_key] = { bucket_key, attempts: 1, first_attempt_at, blocked_until: null, updated_at };
        persist();
        return { changes: 1, lastInsertRowid: 0 };
      }
      if (/^UPDATE login_rate_limits SET attempts/i.test(s)) {
        const [now, key] = params;
        if (state.rateLimits[key]) {
          state.rateLimits[key].attempts++;
          state.rateLimits[key].updated_at = now;
          persist();
        }
        return { changes: 1, lastInsertRowid: 0 };
      }
      if (/^UPDATE login_rate_limits SET blocked_until/i.test(s)) {
        const [until, now, key] = params;
        if (state.rateLimits[key]) {
          state.rateLimits[key].blocked_until = until;
          state.rateLimits[key].updated_at = now;
          persist();
        }
        return { changes: 1, lastInsertRowid: 0 };
      }
      if (/^DELETE FROM login_rate_limits/i.test(s)) {
        if (params.length === 1) delete state.rateLimits[String(params[0])];
        else state.rateLimits = {};
        persist();
        return { changes: 1, lastInsertRowid: 0 };
      }
      if (/^INSERT INTO sessions/i.test(s)) {
        const [
          id, token_hash, token_family, refresh_token_hash, user_id, client_type,
          ip_address, user_agent, created_at, last_used_at, expires_at, refresh_expires_at, mfa_restricted,
        ] = params;
        state.sessions.push({
          id, token_hash, token_family, refresh_token_hash, user_id, client_type,
          ip_address, user_agent, created_at, last_used_at, expires_at, refresh_expires_at,
          revoked_at: null, revoked_reason: null, mfa_restricted,
        });
        persist();
        return { changes: 1, lastInsertRowid: 0 };
      }
      if (/^UPDATE sessions SET last_used_at/i.test(s)) {
        const sid = params[params.length - 1];
        const hit = state.sessions.find(x => x.id === sid);
        if (hit) {
          hit.last_used_at = params[0];
          if (params.length === 3) hit.expires_at = params[1];
          persist();
        }
        return { changes: hit ? 1 : 0, lastInsertRowid: 0 };
      }
      if (/^UPDATE sessions SET revoked_at/i.test(s)) {
        const now = params[0];
        const sid = params[params.length - 1];
        for (const x of state.sessions) {
          if (x.id === sid || x.user_id === sid) {
            x.revoked_at = now;
          }
        }
        persist();
        return { changes: 1, lastInsertRowid: 0 };
      }
      if (/^INSERT INTO trusted_devices/i.test(s)) {
        return { changes: 1, lastInsertRowid: 1 };
      }
      return { changes: 0, lastInsertRowid: 0 };
    },
    tx(fn) { return fn(); },
    appendAuditLog(entry) {
      try {
        fs.appendFileSync(setupLog, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
      } catch { /* ignore audit write in read-only edge */ }
    },
    close() {},
  };
}

export async function recoverSuperAdminAccess(db, cfg, { setupToken, email, newPassword, ip = '', userAgent = '' }) {
  if (!cfg.setupMode || cfg.setupLocked) {
    throw new HttpError(403, 'Восстановление через Setup Token доступно только в активном Setup Mode', 'SETUP_LOCKED');
  }
  if (!verifySetupToken(cfg, setupToken)) {
    throw new HttpError(403, 'Неверный или просроченный код настройки.');
  }
  const cleanPw = str(newPassword, 'Новый пароль', { required: true, min: 10, max: 128 });
  const normEmail = email ? emailStr(email) : '';
  if (!consumeSetupToken(cfg, setupToken)) throw new HttpError(403, 'Неверный или просроченный код настройки.');

  if (db.isSetupMemory) {
    const existing = db.getSeededAdmin();
    const targetEmail = normEmail || existing?.email || cfg.adminEmail;
    const pwHash = await hashPassword(cleanPw);
    const admin = db.setAdmin({
      id: existing?.id || 1,
      name: existing?.name || 'Супер Администратор',
      email: targetEmail,
      passwordHash: pwHash,
    });
    db.appendAuditLog({ actorUserId: admin.id, actorRole: 'super_admin', action: 'setup.super_admin_recovered', status: 'success', ipAddress: ip, userAgent });
    return { id: admin.id, name: admin.name, email: admin.email, access: 'super_admin' };
  }

  let target = db.get("SELECT id, name, email, access FROM users WHERE access = 'super_admin' ORDER BY id LIMIT 1");
  if (normEmail) {
    const byEmail = db.get("SELECT id, name, email, access FROM users WHERE lower(email) = ? AND access = 'super_admin'", normEmail);
    if (byEmail) target = byEmail;
  }
  if (!target) {
    const anySaEmail = normEmail || cfg.adminEmail;
    const pwHash = await hashPassword(cleanPw);
    const createdId = db.tx(() => {
      const r = db.run(
        "INSERT INTO users (name, title, email, password_hash, access, active, must_change_password) VALUES ('Супер Администратор', 'Руководитель системы', ?, ?, 'super_admin', 1, 0)",
        anySaEmail, pwHash
      );
      const id = Number(r.lastInsertRowid);
      db.run("INSERT IGNORE INTO employee_profiles (user_id, department, employment_status) VALUES (?, 'IT / Security', 'active')", id);
      return id;
    });
    db.appendAuditLog({ actorUserId: createdId, actorRole: 'super_admin', action: 'setup.super_admin_created', status: 'success', ipAddress: ip, userAgent });
    return { id: createdId, name: 'Супер Администратор', email: anySaEmail, access: 'super_admin' };
  }

  const finalEmail = normEmail || target.email;
  const pwHash = await hashPassword(cleanPw);
  const nowSql = utcNowSql();
  db.tx(() => {
    db.run(
      'UPDATE users SET email = ?, password_hash = ?, active = 1, must_change_password = 0, password_changed_at = ?, updated_at = ? WHERE id = ?',
      finalEmail, pwHash, nowSql, nowSql, target.id
    );
    db.run('DELETE FROM login_rate_limits');
  });
  db.appendAuditLog({
    actorUserId: target.id,
    actorRole: 'super_admin',
    action: 'setup.super_admin_recovered',
    targetType: 'user',
    targetId: target.id,
    status: 'success',
    ipAddress: ip,
    userAgent,
  });
  return { id: target.id, name: target.name, email: finalEmail, access: target.access };
}

function resolveSavedPassword(cfg, db = null, rawEnv = {}) {
  const host = String(rawEnv.DB_HOST || cfg.mysqlConfig?.host || '127.0.0.1').trim();
  const port = Number(rawEnv.DB_PORT || cfg.mysqlConfig?.port || 3306);
  const user = String(rawEnv.DB_USER || cfg.mysqlConfig?.user || '').trim();
  let password = '';
  if (rawEnv.DB_PASSWORD && !isPlaceholderValue(rawEnv.DB_PASSWORD)) {
    password = rawEnv.DB_PASSWORD;
  } else if (cfg.mysqlConfig?.password) {
    password = cfg.mysqlConfig.password;
  } else if (db && !db.isSetupMemory && db.engine === 'mysql') {
    try {
      const sRow = db.get('SELECT mysql_password_enc FROM system_settings WHERE id = 1');
      if (sRow?.mysql_password_enc) password = decryptMysqlPassword(cfg, sRow.mysql_password_enc);
    } catch { /* key mismatch */ }
  }
  return { host, port, user, password };
}

export async function testDatabaseConnection(cfg, input = {}, db = null) {
  const rawType = String(input.dbType || 'mysql').trim().toLowerCase();
  if (rawType === 'sqlite' || rawType === 'sqlite_only') {
    throw new HttpError(400, 'SQLite больше не поддерживается как основная БД приложения. Выберите MySQL / MariaDB.');
  }
  const host = str(input.dbHost ?? cfg.mysqlConfig?.host ?? 'localhost', 'DB_HOST', { required: true, max: 255 });
  const port = Number(input.dbPort ?? cfg.mysqlConfig?.port ?? 3306);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpError(400, 'Некорректный порт MySQL/MariaDB');
  }
  const database = str(input.dbName ?? cfg.mysqlConfig?.database ?? '', 'DB_NAME', { required: true, max: 128 });
  const user = str(input.dbUser ?? cfg.mysqlConfig?.user ?? '', 'DB_USER', { required: true, max: 128 });
  const caFile = input.dbSslCaFile !== undefined ? str(input.dbSslCaFile, 'DB_SSL_CA_FILE', { max: 512 }) : (cfg.mysqlConfig?.caFile || '');

  const saved = resolveSavedPassword(cfg, db);
  const password = input.dbPassword !== undefined && input.dbPassword !== ''
    ? String(input.dbPassword)
    : savedMysqlPasswordFor({ host, port, user }, saved);

  let probe;
  try {
    probe = await probeMysqlConnection({
      host,
      port,
      user,
      password,
      database,
      caFile,
    });
  } catch (err) {
    throw translateSetupMysqlError(err);
  }
  return {
    dbType: 'mysql',
    ...probe,
  };
}

function readExistingEnvMap(sharedDir) {
  const envFile = path.join(sharedDir, '.env');
  if (!fs.existsSync(envFile)) return {};
  try {
    return parseEnv(fs.readFileSync(envFile, 'utf8'));
  } catch {
    return {};
  }
}

function pickKeyHex(submitted, existingEnvVal, cfgBuf) {
  const cleanSub = typeof submitted === 'string' ? submitted.trim() : '';
  if (cleanSub) {
    if (isPlaceholderValue(cleanSub)) throw new HttpError(400, 'Секретный ключ не должен содержать placeholder (EXISTING_/REPLACE_)');
    return { hex: cleanSub, source: 'provided' };
  }
  const cleanEx = typeof existingEnvVal === 'string' ? existingEnvVal.trim() : '';
  if (cleanEx && !isPlaceholderValue(cleanEx) && cleanEx.length >= 32) {
    return { hex: cleanEx, source: 'existing' };
  }
  if (cfgBuf && Buffer.isBuffer(cfgBuf) && cfgBuf.length >= 32) {
    return { hex: cfgBuf.toString('hex'), source: 'existing' };
  }
  return { hex: crypto.randomBytes(32).toString('hex'), source: 'generated' };
}

function assertDataKeyMatchesExistingMysqlRecords(mysqlDb, validatedCfg, { source, confirmNewKeys }) {
  const enc = hasEncryptedRecords(mysqlDb);
  if (!enc.any) return;
  if (source === 'generated' && !confirmNewKeys) {
    throw new HttpError(
      400,
      'База данных уже содержит зашифрованные данные. Укажите исходный DATA_ENCRYPTION_KEY.',
      'CONFIRM_NEW_KEYS_REQUIRED'
    );
  }
  if (source === 'generated' && confirmNewKeys) return;

  const sampleProfile = mysqlDb.get(
    `SELECT user_id, phone_enc, address_enc, national_id_enc, emergency_contact_enc, salary_enc, hr_notes_enc
     FROM employee_profiles
     WHERE phone_enc LIKE 'enc:v1:%' OR address_enc LIKE 'enc:v1:%'
        OR national_id_enc LIKE 'enc:v1:%' OR emergency_contact_enc LIKE 'enc:v1:%'
        OR salary_enc LIKE 'enc:v1:%' OR hr_notes_enc LIKE 'enc:v1:%'
     LIMIT 1`
  );
  if (sampleProfile) {
    const val = ['phone_enc', 'address_enc', 'national_id_enc', 'emergency_contact_enc', 'salary_enc', 'hr_notes_enc']
      .map(col => sampleProfile[col])
      .find(v => typeof v === 'string' && v.startsWith('enc:v1:'));
    if (val) {
      try {
        decryptField(val, piiSubkey(validatedCfg), `emp:${sampleProfile.user_id}`);
      } catch {
        if (!confirmNewKeys) {
          throw new HttpError(400, 'Указанный DATA_ENCRYPTION_KEY не расшифровывает существующие данные сотрудников.', 'INVALID_DATA_ENCRYPTION_KEY');
        }
      }
      return;
    }
  }
  const sampleMfa = mysqlDb.get(
    "SELECT id, mfa_secret_enc FROM users WHERE mfa_secret_enc LIKE 'enc:v1:%' LIMIT 1"
  );
  if (sampleMfa?.mfa_secret_enc) {
    try {
      decryptField(sampleMfa.mfa_secret_enc, mfaSubkey(validatedCfg), `user:${sampleMfa.id}`);
    } catch {
      if (!confirmNewKeys) {
        throw new HttpError(400, 'Указанный DATA_ENCRYPTION_KEY не расшифровывает существующие ключи 2FA.', 'INVALID_DATA_ENCRYPTION_KEY');
      }
    }
  }
}

function serializeEnvFile(entries) {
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

/**
 * Validates, initializes/upgrades the live MySQL/MariaDB database, optionally migrates legacy SQLite data,
 * persists locked single-DB configuration to `shared/.env` + MySQL `system_settings`, and triggers Passenger reload.
 * Preserves existing records, passwords, encryption keys, and unrelated `.env` configuration.
 */
export async function applySetupConfiguration(
  db,
  cfg,
  payload = {},
  { actorUserId = null, ip = '', userAgent = '' } = {}
) {
  if (!cfg.setupMode && !payload.confirmSystemSettingsChange) {
    throw new HttpError(
      400,
      'Конфигурация базы данных уже закреплена. Для изменения подтвердите действие Super Admin (confirmSystemSettingsChange).'
    );
  }

  if (!cfg.setupMode && (payload.migrateToMysql || payload.sqlitePath)) {
    throw new HttpError(
      400,
      'Система уже работает на MySQL. Для восстановления из резервной копии используйте раздел «Безопасность» или инструмент восстановления.'
    );
  }

  const rawType = String(payload.dbType || 'mysql').trim().toLowerCase();
  if (rawType === 'sqlite' || rawType === 'sqlite_only' || payload.activateDualDb) {
    throw new HttpError(400, 'Dual Database и SQLite в качестве рабочей БД отключены; поддерживается только MySQL/MariaDB.');
  }

  const sharedDir = cfg.sharedDir || cfg.dataRoot;
  ensurePrivateDir(sharedDir);
  const prevEnv = readExistingEnvMap(sharedDir);

  let appOrigin = cfg.appOrigin || 'https://bebest.am';
  if (payload.appUrl) {
    let parsedUrl;
    try { parsedUrl = new URL(String(payload.appUrl).trim()); } catch {
      throw new HttpError(400, 'Некорректный URL приложения (пример: https://bebest.am)');
    }
    if (!['https:', 'http:'].includes(parsedUrl.protocol)) {
      throw new HttpError(400, 'APP_URL должен начинаться с https:// или http://');
    }
    if (cfg.isProduction && parsedUrl.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsedUrl.hostname)) {
      throw new HttpError(400, 'В production APP_URL должен использовать HTTPS');
    }
    appOrigin = parsedUrl.origin;
  }

  const dbHost = str(payload.dbHost ?? prevEnv.DB_HOST ?? cfg.mysqlConfig?.host ?? 'localhost', 'DB_HOST', { required: true, max: 255 });
  const dbPort = Number(payload.dbPort ?? prevEnv.DB_PORT ?? cfg.mysqlConfig?.port ?? 3306);
  if (!Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535) {
    throw new HttpError(400, 'Некорректный порт MySQL/MariaDB');
  }
  const dbName = str(payload.dbName ?? prevEnv.DB_NAME ?? cfg.mysqlConfig?.database ?? '', 'DB_NAME', { required: true, max: 128 });
  const dbUser = str(payload.dbUser ?? prevEnv.DB_USER ?? cfg.mysqlConfig?.user ?? '', 'DB_USER', { required: true, max: 128 });
  const dbSslCaFile = payload.dbSslCaFile !== undefined
    ? str(payload.dbSslCaFile, 'DB_SSL_CA_FILE', { max: 512 })
    : (prevEnv.DB_SSL_CA_FILE || cfg.mysqlConfig?.caFile || '');

  const savedCreds = resolveSavedPassword(cfg, db, prevEnv);
  const dbPassword = payload.dbPassword !== undefined && payload.dbPassword !== ''
    ? String(payload.dbPassword)
    : savedMysqlPasswordFor({ host: dbHost, port: dbPort, user: dbUser }, savedCreds);
  if (cfg.isProduction && !dbPassword) {
    throw new HttpError(400, 'Укажите пароль пользователя MySQL/MariaDB (DB_PASSWORD)');
  }

  const dataKeyPick = pickKeyHex(payload.dataEncryptionKey, prevEnv.DATA_ENCRYPTION_KEY, cfg.setupDetails?.hasValidDataKey ? cfg.dataKey : null);
  const authSecretPick = pickKeyHex(payload.authTokenSecret, prevEnv.AUTH_TOKEN_SECRET, cfg.setupDetails?.hasValidAuthSecret ? cfg.authSecret : null);
  const backupKeyPick = pickKeyHex(payload.backupEncryptionKey, prevEnv.BACKUP_ENCRYPTION_KEY, cfg.setupDetails?.hasValidBackupKey ? cfg.backupKey : null);
  const dataKeyHex = dataKeyPick.hex;
  const authSecretHex = authSecretPick.hex;
  const backupKeyHex = backupKeyPick.hex;

  const adminEmail = payload.adminEmail ? emailStr(payload.adminEmail) : (cfg.adminEmail || prevEnv.ADMIN_EMAIL || 'admin@bebest.am');
  const nextAdminPw = payload.adminPassword ? str(payload.adminPassword, 'Пароль администратора', { min: 10, max: 128 }) : '';

  const candidateEnv = {
    ...prevEnv,
    NODE_ENV: cfg.nodeEnv,
    APP_URL: appOrigin,
    API_URL: `${appOrigin}/api/v1`,
    CORS_ORIGINS: appOrigin,
    TRUST_PROXY: prevEnv.TRUST_PROXY ?? '1',
    TRUSTED_PROXIES: prevEnv.TRUSTED_PROXIES || '127.0.0.1,::1',
    COOKIE_SECURE: cfg.isProduction ? '1' : (prevEnv.COOKIE_SECURE ?? '0'),
    REQUIRE_MFA_FOR_PRIVILEGED: prevEnv.REQUIRE_MFA_FOR_PRIVILEGED ?? (cfg.isProduction ? '1' : '0'),
    HTTPS_REDIRECT: prevEnv.HTTPS_REDIRECT ?? (cfg.isProduction ? '1' : '0'),
    SHARED_DIR: sharedDir,
    ...(cfg.isProduction ? {} : { SMARTTECH_DATA_DIR: cfg.dataRoot }),
    DB_TYPE: 'mysql',
    DB_HOST: dbHost,
    DB_PORT: String(dbPort),
    DB_NAME: dbName,
    DB_USER: dbUser,
    DB_PASSWORD: dbPassword,
    DB_SSL_CA_FILE: dbSslCaFile || undefined,
    DATA_ENCRYPTION_KEY: dataKeyHex,
    AUTH_TOKEN_SECRET: authSecretHex,
    BACKUP_ENCRYPTION_KEY: backupKeyHex,
    ADMIN_EMAIL: adminEmail,
    SETUP_COMPLETED: '1',
    SETUP_LOCKED: '1',
    BACKUP_RETENTION_WEEKLY_DAYS: prevEnv.BACKUP_RETENTION_WEEKLY_DAYS || '28',
    BACKUP_RETENTION_WEEKLY_COUNT: prevEnv.BACKUP_RETENTION_WEEKLY_COUNT || '4',
    BACKUP_RETENTION_PRE_UPDATE: prevEnv.BACKUP_RETENTION_PRE_UPDATE || '4',
  };
  delete candidateEnv.ADMIN_PASSWORD;
  if (isPlaceholderValue(candidateEnv.UPDATE_HMAC_SECRET)) {
    delete candidateEnv.UPDATE_HMAC_SECRET;
  }

  // Validate candidate config strictly BEFORE writing anything or connecting
  let validatedCfg;
  try {
    validatedCfg = loadConfig(candidateEnv, { allowSetupMode: false });
  } catch (err) {
    throw new HttpError(400, err.message);
  }

  // Probe MySQL connectivity first
  try {
    await probeMysqlConnection({
      host: dbHost,
      port: dbPort,
      user: dbUser,
      password: dbPassword,
      database: dbName,
      caFile: dbSslCaFile,
    });
  } catch (err) {
    throw translateSetupMysqlError(err);
  }

  // Connect to MySQL and initialize/upgrade schema non-destructively (preserving all existing records!)
  const rawMysql = new MysqlDatabase(validatedCfg.mysqlConfig);
  let targetMysql = wrapMysqlHelpers(rawMysql);
  let adminUserId = actorUserId;
  let migrationReport = null;

  try {
    const initRes = initializeMysqlSchema(targetMysql, dbName);
    assertDataKeyMatchesExistingMysqlRecords(targetMysql, validatedCfg, {
      source: dataKeyPick.source,
      confirmNewKeys: Boolean(payload.confirmNewKeysOnEncryptedDb),
    });

    // Optional legacy SQLite migration is permitted ONLY during initial unconfigured Setup Mode.
    if (cfg.setupMode && (payload.migrateToMysql || payload.sqlitePath)) {
      const sqlSrc = payload.sqlitePath ? path.resolve(String(payload.sqlitePath)) : cfg.dbPath;
      if (!sqlSrc || !fs.existsSync(sqlSrc)) {
        throw new HttpError(404, `Файл SQLite для миграции не найден: ${sqlSrc}`);
      }
      migrationReport = migrateSqliteToMysql(sqlSrc, targetMysql, validatedCfg, {
        dryRun: false,
        conflictMode: payload.conflictMode || 'fail',
      });
    }

    // Ensure Super Admin user exists in MySQL if `users` is empty (or update email/password if explicit new setup)
    const userCount = Number(targetMysql.get('SELECT COUNT(*) AS n FROM users')?.n || 0);
    const stagedAdmin = db?.isSetupMemory ? db.getSeededAdmin() : null;
    const nowSql = utcNowSql();

    if (userCount === 0) {
      let pwHash = stagedAdmin?.password_hash || '';
      if (nextAdminPw) pwHash = await hashPassword(nextAdminPw);
      if (!pwHash) {
        throw new HttpError(400, 'Укажите пароль для создания первого Super Admin в MySQL');
      }
      const r = targetMysql.run(
        `INSERT INTO users (name, title, email, password_hash, access, active, must_change_password, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'super_admin', 1, 0, ?, ?)`,
        stagedAdmin?.name || 'Супер Администратор',
        stagedAdmin?.title || 'Руководитель системы',
        adminEmail,
        pwHash,
        nowSql,
        nowSql
      );
      adminUserId = Number(r.lastInsertRowid);
      targetMysql.run(
        "INSERT IGNORE INTO employee_profiles (user_id, department, employment_status, updated_by, updated_at) VALUES (?, 'IT / Security', 'active', ?, ?)",
        adminUserId, adminUserId, nowSql
      );
    } else if (actorUserId && actorUserId > 0) {
      const actorRow = targetMysql.get('SELECT id, email FROM users WHERE id = ?', actorUserId);
      if (actorRow) {
        if (nextAdminPw) {
          const pwHash = await hashPassword(nextAdminPw);
          targetMysql.run(
            'UPDATE users SET email = ?, password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ? WHERE id = ?',
            adminEmail, pwHash, nowSql, nowSql, actorUserId
          );
        } else if (payload.adminEmail && adminEmail !== String(actorRow.email).toLowerCase()) {
          targetMysql.run('UPDATE users SET email = ?, updated_at = ? WHERE id = ?', adminEmail, nowSql, actorUserId);
        }
      }
    }

    if (!adminUserId || adminUserId <= 0) {
      const saRow = targetMysql.get("SELECT id FROM users WHERE access = 'super_admin' AND active = 1 ORDER BY id LIMIT 1");
      adminUserId = saRow?.id || 1;
    }

    // Encrypt and store DB config lock status inside MySQL system_settings
    const encDbPass = dbPassword ? encryptMysqlPassword(validatedCfg, dbPassword) : '';
    targetMysql.run(
      `INSERT INTO system_settings (
         id, db_mode, mysql_host, mysql_port, mysql_database, mysql_user, mysql_password_enc,
         mysql_ssl_ca, mysql_server_version, mysql_initialized_at, mysql_schema_version,
         setup_completed_at, setup_locked, updated_at
       ) VALUES (1, 'mysql_only', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
       ON DUPLICATE KEY UPDATE
         db_mode = 'mysql_only',
         mysql_host = VALUES(mysql_host),
         mysql_port = VALUES(mysql_port),
         mysql_database = VALUES(mysql_database),
         mysql_user = VALUES(mysql_user),
         mysql_password_enc = CASE WHEN VALUES(mysql_password_enc) <> '' THEN VALUES(mysql_password_enc) ELSE mysql_password_enc END,
         mysql_ssl_ca = VALUES(mysql_ssl_ca),
         mysql_server_version = VALUES(mysql_server_version),
         mysql_initialized_at = COALESCE(mysql_initialized_at, VALUES(mysql_initialized_at)),
         mysql_schema_version = VALUES(mysql_schema_version),
         setup_completed_at = COALESCE(setup_completed_at, VALUES(setup_completed_at)),
         setup_locked = 1,
         updated_at = VALUES(updated_at)`,
      dbHost,
      dbPort,
      dbName,
      dbUser,
      encDbPass,
      dbSslCaFile,
      initRes.serverVersion || '',
      nowSql,
      initRes.schemaVersion,
      nowSql,
      nowSql
    );

    targetMysql.appendAuditLog({
      actorUserId: adminUserId || null,
      actorRole: 'super_admin',
      action: cfg.setupMode ? 'setup.mysql_initialized' : 'system.db_config_updated',
      targetType: 'system',
      targetId: dbName,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        dbHost,
        dbPort,
        dbName,
        schemaVersion: initRes.schemaVersion,
        migratedFromSqlite: Boolean(migrationReport),
      },
    });

    // Write shared/.env atomically with chmod 0600 AFTER MySQL initialization & verification succeed
    const envPath = path.join(sharedDir, '.env');
    const tmpEnvPath = `${envPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpEnvPath, serializeEnvFile(candidateEnv), { mode: 0o600 });
    fs.renameSync(tmpEnvPath, envPath);
    hardenFilePermissions(envPath);

    fs.writeFileSync(path.join(cfg.sharedDir || cfg.dataRoot, '.setup-locked'), 'configured\n', { mode: 0o600 });
    clearSetupArtifacts(cfg);

    let restartScheduled = false;
    if (cfg.deploymentRoot) {
      try {
        const tmpDir = path.join(cfg.deploymentRoot, 'tmp');
        ensurePrivateDir(tmpDir);
        fs.writeFileSync(path.join(tmpDir, 'restart.txt'), `${new Date().toISOString()}\n`);
        restartScheduled = true;
      } catch { /* ignore if read-only in test */ }
    }

    const adminRow = targetMysql.get('SELECT id, name, title, email, access, active, mfa_enabled AS mfaEnabled, must_change_password AS mustChangePassword, permissions_json AS permissionsJson FROM users WHERE id = ?', adminUserId);

    const out = {
      ok: true,
      dbType: 'mysql',
      setupLocked: true,
      setupCompleted: true,
      schemaVersion: initRes.schemaVersion,
      serverVersion: initRes.serverVersion || '',
      restartScheduled,
      migrated: migrationReport,
      keySources: {
        dataEncryptionKey: dataKeyPick.source,
        authTokenSecret: authSecretPick.source,
        backupEncryptionKey: backupKeyPick.source,
      },
      validatedCfg,
      adminUser: adminRow,
      _liveMysqlDb: targetMysql,
    };
    targetMysql = null; // transferred to caller or closed if error below
    return out;
  } finally {
    if (targetMysql) targetMysql.close();
  }
}

export function legacySqliteCandidatePath(cfg) {
  const candidates = [
    cfg.dbPath,
    cfg.sharedDir ? path.join(cfg.sharedDir, 'data', 'smarttech.db') : '',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).size > 0 && !isSubpath(c, APP_ROOT)) {
      return c;
    }
  }
  return null;
}

export function translateSetupMysqlError(err) {
  if (err instanceof HttpError) return err;
  if (MYSQL_UNAVAILABLE_CODES.has(err?.code)) return translateMysqlError(err, 'MySQL/MariaDB');
  return new HttpError(400, err?.message || 'Ошибка настройки MySQL/MariaDB');
}
