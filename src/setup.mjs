import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseEnv } from 'node:util';
import { ensurePrivateDir, hardenFilePermissions, isPlaceholderValue, isSubpath, loadConfig } from './config.mjs';
import { decryptField, deriveSubkey, hashPassword } from './crypto.mjs';
import { openDatabase } from './db.mjs';
import { runMigrations } from './migrate.mjs';
import { savedMysqlPasswordFor } from './dual-db.mjs';
import { probeMysqlConnection } from './mysql-probe.mjs';
import { emailStr, HttpError, str, validatePassword } from './validation.mjs';

function setupTokenPath(dataRoot) {
  return path.join(dataRoot, '.setup-token');
}

function setupSessionKeyPath(dataRoot) {
  return path.join(dataRoot, '.setup-session.key');
}

// Tokens written before v1.4.7 were also printed to the application log (stderr.log under
// Passenger), so they are treated as exposed: only tokens with this prefix are reused.
const SETUP_TOKEN_PREFIX = 'st2_';

export function ensureSetupToken(cfg) {
  const file = setupTokenPath(cfg.dataRoot);
  ensurePrivateDir(cfg.dataRoot);
  if (fs.existsSync(file)) {
    try {
      const val = fs.readFileSync(file, 'utf8').trim();
      if (val.startsWith(SETUP_TOKEN_PREFIX) && val.length >= 24 + SETUP_TOKEN_PREFIX.length) return val;
    } catch { /* regenerate */ }
  }
  const token = SETUP_TOKEN_PREFIX + crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  hardenFilePermissions(file);
  return token;
}

export function verifySetupToken(cfg, candidate) {
  const file = setupTokenPath(cfg.dataRoot);
  if (!fs.existsSync(file)) return false;
  const expected = fs.readFileSync(file, 'utf8').trim();
  const actual = String(candidate || '').trim();
  // A legacy (possibly logged) token is never accepted, even if the file was not rotated yet.
  if (!expected.startsWith(SETUP_TOKEN_PREFIX) || actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(actual, 'utf8'));
}

export function cleanupSetupArtifacts(dataRoot) {
  for (const file of [setupTokenPath(dataRoot), setupSessionKeyPath(dataRoot)]) {
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  }
}

export function hasEncryptedRecords(db) {
  const hasTable = name => Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name));
  let mfaCount = 0;
  let piiCount = 0;
  let docCount = 0;
  let fileCount = 0;
  if (hasTable('users')) {
    mfaCount = db.get('SELECT COUNT(*) AS n FROM users WHERE mfa_secret_enc IS NOT NULL OR mfa_pending_secret_enc IS NOT NULL')?.n || 0;
  }
  if (hasTable('employee_profiles')) {
    piiCount = db.get(
      "SELECT COUNT(*) AS n FROM employee_profiles WHERE phone_enc LIKE 'enc:v1:%' OR address_enc LIKE 'enc:v1:%' OR emergency_contact_enc LIKE 'enc:v1:%' OR national_id_enc LIKE 'enc:v1:%' OR salary_enc LIKE 'enc:v1:%' OR hr_notes_enc LIKE 'enc:v1:%'"
    )?.n || 0;
  }
  if (hasTable('documents')) docCount = db.get('SELECT COUNT(*) AS n FROM documents')?.n || 0;
  if (hasTable('files')) fileCount = db.get("SELECT COUNT(*) AS n FROM files WHERE status <> 'deleted'")?.n || 0;
  return {
    any: mfaCount + piiCount + docCount + fileCount > 0,
    mfaCount,
    piiCount,
    docCount,
    fileCount,
  };
}

function tryVerifyExistingDataKey(db, rawKeyHexOrStr) {
  let keyMaterial;
  if (/^[0-9a-fA-F]{64,}$/.test(rawKeyHexOrStr) && rawKeyHexOrStr.length % 2 === 0) {
    keyMaterial = Buffer.from(rawKeyHexOrStr, 'hex');
  } else if (/^[A-Za-z0-9+/_-]{43,}={0,2}$/.test(rawKeyHexOrStr)) {
    keyMaterial = Buffer.from(rawKeyHexOrStr.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  } else {
    keyMaterial = crypto.createHash('sha256').update(Buffer.from(rawKeyHexOrStr, 'utf8')).digest();
  }
  const hasTable = name => Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name));
  if (hasTable('employee_profiles')) {
    const piiSub = deriveSubkey(keyMaterial, 'employee-pii-v1');
    const row = db.get("SELECT user_id, phone_enc, address_enc FROM employee_profiles WHERE phone_enc LIKE 'enc:v1:%' OR address_enc LIKE 'enc:v1:%' LIMIT 1");
    if (row) {
      const sample = String(row.phone_enc || '').startsWith('enc:v1:') ? row.phone_enc : row.address_enc;
      try { decryptField(sample, piiSub, `emp:${row.user_id}`); return true; } catch { return false; }
    }
  }
  if (hasTable('users')) {
    const mfaSub = deriveSubkey(keyMaterial, 'mfa-totp-secret-v1');
    const row = db.get('SELECT id, mfa_secret_enc FROM users WHERE mfa_secret_enc IS NOT NULL LIMIT 1');
    if (row) {
      try { decryptField(row.mfa_secret_enc, mfaSub, `user:${row.id}`); return true; } catch { return false; }
    }
  }
  return true;
}

function envFormatValue(val) {
  const s = String(val ?? '');
  if (!s) return '';
  if (/[\s#"'$`\\]/.test(s)) {
    return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';
  }
  return s;
}

function isUsableSecretString(raw) {
  const s = String(raw || '').trim();
  if (!s || isPlaceholderValue(s)) return false;
  if (/^[0-9a-fA-F]{64,}$/.test(s) && s.length % 2 === 0) return true;
  if (/^[A-Za-z0-9+/_-]{43,}={0,2}$/.test(s)) {
    const buf = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (buf.length >= 32) return true;
  }
  return Buffer.byteLength(s, 'utf8') >= 32;
}

export async function recoverSuperAdminAccess(db, cfg, { setupToken, email, newPassword, ip = '', userAgent = '' }) {
  if (!cfg.setupMode) {
    throw new HttpError(403, 'Восстановление по Setup Token доступно только в Setup Mode');
  }
  if (!verifySetupToken(cfg, setupToken)) {
    db.appendAuditLog({ action: 'system.setup_recover_denied', status: 'denied', ipAddress: ip, userAgent });
    throw new HttpError(403, 'Неверный Setup Token. Проверьте файл shared/.setup-token на сервере.');
  }

  let target = null;
  const suppliedEmail = email ? emailStr(email) : '';
  if (suppliedEmail) {
    target = db.get("SELECT id, name, title, email, access, active, mfa_enabled FROM users WHERE email = ? AND access = 'super_admin'", suppliedEmail);
  }
  if (!target) {
    target = db.get("SELECT id, name, title, email, access, active, mfa_enabled FROM users WHERE access = 'super_admin' ORDER BY id LIMIT 1");
  }
  if (!target) {
    throw new HttpError(404, 'Учётная запись Super Admin не найдена');
  }

  const nextEmail = suppliedEmail || target.email;
  const emailConflict = db.get('SELECT id FROM users WHERE email = ? AND id <> ?', nextEmail, target.id);
  if (emailConflict) {
    throw new HttpError(409, 'Этот Email уже занят другой учётной записью');
  }

  const validPw = validatePassword(newPassword, 'Новый пароль Super Admin', { emailHint: nextEmail });
  const pwHash = await hashPassword(validPw);

  db.tx(() => {
    db.run(
      "UPDATE users SET email = ?, password_hash = ?, active = 1, must_change_password = 0, password_changed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
      nextEmail, pwHash, target.id
    );
    // Clear rate limits for this account and IP so the operator is never locked out of Setup Mode
    if (ip) db.run('DELETE FROM login_rate_limits WHERE bucket_key = ?', `ip:${ip}`);
    db.run('DELETE FROM login_rate_limits WHERE bucket_key LIKE ? OR bucket_key = ?', `%:${target.email}`, `acct:${target.email}`);
    db.run('DELETE FROM login_rate_limits WHERE bucket_key LIKE ? OR bucket_key = ?', `%:${nextEmail}`, `acct:${nextEmail}`);
  });

  db.appendAuditLog({
    actorUserId: target.id,
    actorRole: 'super_admin',
    action: 'system.setup_access_recovered',
    targetType: 'user',
    targetId: target.id,
    status: 'success',
    ipAddress: ip,
    userAgent,
  });

  return {
    id: target.id,
    name: target.name,
    title: target.title,
    email: nextEmail,
    access: 'super_admin',
    mfaEnabled: Boolean(target.mfa_enabled),
    mustChangePassword: false,
  };
}

export async function testDatabaseConnection(cfg, input, dualDb = null) {
  const dbType = String(input.dbType || 'sqlite').trim().toLowerCase();
  if (dbType === 'mysql' || dbType === 'dual_mysql') {
    const saved = dualDb ? dualDb.getMysqlConnectionConfig() : {};
    const host = str(input.dbHost || saved.host || 'localhost', 'MySQL Host', { required: true, max: 255 });
    const port = Number(input.dbPort || saved.port || 3306);
    const database = str(input.dbName || saved.database, 'MySQL DB Name', { required: true, max: 128 });
    const user = str(input.dbUser || saved.user, 'MySQL User', { required: true, max: 128 });
    const password = (input.dbPassword !== undefined && input.dbPassword !== '')
      ? String(input.dbPassword)
      : savedMysqlPasswordFor({ host, port, user }, saved);
    const caFile = str(input.dbSslCaFile || saved.caFile || '', 'DB SSL CA File', { max: 500 });
    try {
      const res = await probeMysqlConnection({ host, port, user, password, database, caFile });
      return {
        ...res,
        message: `Подключение к ${res.engine === 'mariadb' ? 'MariaDB' : 'MySQL'} (${res.serverVersion}) успешно: база "${res.database}" доступна (таблиц: ${res.tableCount}).`,
      };
    } catch (err) {
      throw err instanceof HttpError ? err : new HttpError(400, `Ошибка подключения к MySQL/MariaDB: ${err.message}`);
    }
  }

  if (dbType !== 'sqlite') {
    throw new HttpError(400, 'Поддерживаются только SQLite или MySQL/MariaDB');
  }

  const rawPath = String(input.dbPath || cfg.dbPath || '').trim();
  if (!rawPath || !path.isAbsolute(rawPath)) {
    throw new HttpError(400, 'Укажите абсолютный путь к файлу SQLite (DB_PATH)');
  }
  const targetPath = path.resolve(rawPath);
  if (cfg.isProduction && isSubpath(targetPath, cfg.appRoot)) {
    throw new HttpError(400, 'В production файл SQLite должен находиться вне каталога кода приложения');
  }

  try {
    ensurePrivateDir(path.dirname(targetPath));
    const existed = fs.existsSync(targetPath);
    const probeDb = new DatabaseSync(targetPath);
    try {
      probeDb.exec('PRAGMA busy_timeout=5000;');
      const integrity = probeDb.prepare('PRAGMA integrity_check').get()?.integrity_check;
      if (integrity !== 'ok') throw new Error('SQLite integrity_check failed');
      const schemaVersion = probeDb.prepare('PRAGMA user_version').get()?.user_version || 0;
      const hasUsers = Boolean(probeDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get());
      const usersCount = hasUsers ? (probeDb.prepare('SELECT COUNT(*) AS n FROM users').get()?.n || 0) : 0;
      return {
        ok: true,
        engine: 'sqlite',
        dbPath: targetPath,
        existed,
        integrity,
        schemaVersion,
        usersCount,
        message: existed
          ? `Подключение к SQLite успешно: схема v${schemaVersion}, пользователей: ${usersCount}, integrity=ok`
          : `Каталог SQLite доступен для записи: новая база будет создана по пути ${targetPath}`,
      };
    } finally {
      probeDb.close();
    }
  } catch (err) {
    throw err instanceof HttpError ? err : new HttpError(400, `Ошибка подключения к SQLite: ${err.message}`);
  }
}

export async function applySetupConfiguration(
  db,
  cfg,
  payload,
  { actorUserId, ip, userAgent, dualDb = null, confirmSystemSettingsChange = false }
) {
  if (!cfg.setupMode && !confirmSystemSettingsChange) {
    throw new HttpError(403, 'Для изменения системных настроек требуется явное подтверждение Super Admin');
  }

  const rawType = String(payload.dbType || 'sqlite').trim().toLowerCase();
  const dbType = rawType === 'dual_mysql' ? 'mysql' : rawType;
  if (!['sqlite', 'mysql'].includes(dbType)) throw new HttpError(400, 'Недопустимый тип БД (выберите sqlite или mysql)');

  let appOrigin;
  try {
    const u = new URL(String(payload.appUrl || cfg.appOrigin || 'https://bebest.am').trim());
    if (cfg.isProduction && u.protocol !== 'https:') throw new Error('HTTPS required');
    if (!['http:', 'https:'].includes(u.protocol) || u.pathname !== '/' || u.username || u.password || u.search || u.hash) {
      throw new Error('Invalid origin');
    }
    appOrigin = u.origin;
  } catch {
    throw new HttpError(400, cfg.isProduction ? 'Укажите корректный HTTPS URL (например https://bebest.am)' : 'Укажите корректный URL приложения');
  }

  const adminEmail = emailStr(payload.adminEmail || cfg.adminEmail);
  const passwordInput = String(payload.adminPassword || '');
  const existingUsersCount = db.get('SELECT COUNT(*) AS n FROM users')?.n || 0;
  if (!existingUsersCount && !passwordInput) {
    throw new HttpError(400, 'Для создания первого администратора укажите надёжный пароль');
  }
  if (passwordInput) {
    validatePassword(passwordInput, 'Пароль администратора', { emailHint: adminEmail });
  }

  const dbPath = path.resolve(String(payload.dbPath || cfg.dbPath).trim());
  if (!path.isAbsolute(dbPath)) throw new HttpError(400, 'DB_PATH должен быть абсолютным путём');
  if (cfg.isProduction && isSubpath(dbPath, cfg.appRoot)) {
    throw new HttpError(400, 'В production DB_PATH должен находиться вне каталога кода приложения');
  }

  let mysqlSettings = null;
  if (dbType === 'mysql') {
    const testRes = await testDatabaseConnection(cfg, payload, dualDb);
    const saved = dualDb ? dualDb.getMysqlConnectionConfig() : {};
    mysqlSettings = {
      host: String(payload.dbHost || saved.host || 'localhost').trim(),
      port: Number(payload.dbPort || saved.port || 3306),
      database: String(payload.dbName || saved.database || '').trim(),
      user: String(payload.dbUser || saved.user || '').trim(),
      caFile: String(payload.dbSslCaFile || saved.caFile || '').trim(),
      serverVersion: testRes.serverVersion,
    };
    mysqlSettings.password = (payload.dbPassword !== undefined && payload.dbPassword !== '')
      ? String(payload.dbPassword)
      : savedMysqlPasswordFor(mysqlSettings, saved);
  } else {
    await testDatabaseConnection(cfg, { dbType: 'sqlite', dbPath });
  }

  const envTargetDir = cfg.sharedDir || cfg.dataRoot;
  const envFile = path.join(envTargetDir, '.env');
  const envExisted = fs.existsSync(envFile);
  const rawExistingEnv = envExisted ? parseEnv(fs.readFileSync(envFile, 'utf8')) : {};
  const existingEnv = Object.fromEntries(
    Object.entries(rawExistingEnv).filter(([, v]) => !isPlaceholderValue(v))
  );

  const pickOrGenerateKey = (suppliedRaw, existingRaw, name) => {
    const supplied = String(suppliedRaw || '').trim();
    if (supplied) {
      if (!isUsableSecretString(supplied)) {
        throw new HttpError(400, `${name} должен содержать 64 hex символа или минимум 32 байта и не быть placeholder`);
      }
      return { value: supplied, source: 'provided' };
    }
    if (isUsableSecretString(existingRaw)) {
      return { value: String(existingRaw).trim(), source: 'preserved' };
    }
    return { value: crypto.randomBytes(32).toString('hex'), source: 'generated' };
  };

  const dataKeyEntry = pickOrGenerateKey(payload.dataEncryptionKey, rawExistingEnv.DATA_ENCRYPTION_KEY || rawExistingEnv.SESSION_SECRET, 'DATA_ENCRYPTION_KEY');
  const authKeyEntry = pickOrGenerateKey(payload.authTokenSecret, rawExistingEnv.AUTH_TOKEN_SECRET || rawExistingEnv.JWT_SECRET, 'AUTH_TOKEN_SECRET');
  const backupKeyEntry = pickOrGenerateKey(payload.backupEncryptionKey, rawExistingEnv.BACKUP_ENCRYPTION_KEY, 'BACKUP_ENCRYPTION_KEY');

  if (new Set([dataKeyEntry.value, authKeyEntry.value, backupKeyEntry.value]).size !== 3) {
    throw new HttpError(400, 'Ключи DATA_ENCRYPTION_KEY, AUTH_TOKEN_SECRET и BACKUP_ENCRYPTION_KEY должны различаться');
  }

  const encStats = hasEncryptedRecords(db);
  if (encStats.any) {
    if (dataKeyEntry.source === 'provided' && !tryVerifyExistingDataKey(db, dataKeyEntry.value)) {
      throw new HttpError(400, 'Указанный DATA_ENCRYPTION_KEY не подходит к зашифрованным полям/2FA в существующей базе');
    }
    if (dataKeyEntry.source === 'generated' && !payload.confirmNewKeysOnEncryptedDb) {
      throw new HttpError(
        400,
        'В существующей базе есть зашифрованные данные или 2FA. Вставьте исходный DATA_ENCRYPTION_KEY или подтвердите генерацию новых ключей.',
        'CONFIRM_NEW_KEYS_REQUIRED'
      );
    }
  }

  const isHttpsOrigin = appOrigin.startsWith('https://');
  const merged = {
    ...existingEnv,
    NODE_ENV: cfg.isProduction ? 'production' : cfg.nodeEnv,
    APP_URL: appOrigin,
    API_URL: `${appOrigin}/api/v1`,
    TRUST_PROXY: '1',
    TRUSTED_PROXIES: existingEnv.TRUSTED_PROXIES || '127.0.0.1,::1',
    COOKIE_SECURE: isHttpsOrigin ? '1' : '0',
    CORS_ORIGINS: appOrigin,
    HTTPS_REDIRECT: isHttpsOrigin ? (existingEnv.HTTPS_REDIRECT === '0' ? '0' : '1') : '0',
    DB_TYPE: dbType,
    DB_PATH: dbPath,
    DATA_ENCRYPTION_KEY: dataKeyEntry.value,
    AUTH_TOKEN_SECRET: authKeyEntry.value,
    BACKUP_ENCRYPTION_KEY: backupKeyEntry.value,
    ADMIN_EMAIL: adminEmail,
    REQUIRE_MFA_FOR_PRIVILEGED: '1',
    ACCESS_TOKEN_TTL_SEC: existingEnv.ACCESS_TOKEN_TTL_SEC || '900',
    REFRESH_TOKEN_DAYS: existingEnv.REFRESH_TOKEN_DAYS || '14',
    SESSION_IDLE_HOURS: existingEnv.SESSION_IDLE_HOURS || '24',
    BACKUP_RETENTION_DAILY: existingEnv.BACKUP_RETENTION_DAILY || '14',
    BACKUP_RETENTION_PRE_UPDATE: existingEnv.BACKUP_RETENTION_PRE_UPDATE || '30',
    BACKUP_RETENTION_MANUAL: existingEnv.BACKUP_RETENTION_MANUAL || '14',
  };
  // Never store plaintext Admin or MySQL passwords inside .env; passwords live hashed/encrypted in SQLite while DATA_ENCRYPTION_KEY stays in .env
  delete merged.ADMIN_PASSWORD;
  delete merged.DB_PASSWORD;

  if (mysqlSettings) {
    merged.DB_HOST = mysqlSettings.host;
    merged.DB_PORT = String(mysqlSettings.port);
    merged.DB_NAME = mysqlSettings.database;
    merged.DB_USER = mysqlSettings.user;
    if (mysqlSettings.caFile) merged.DB_SSL_CA_FILE = mysqlSettings.caFile;
  }

  const sanitizedProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([, v]) => !isPlaceholderValue(v))
  );
  const nextEnv = {
    ...sanitizedProcessEnv,
    ...merged,
    NODE_ENV: cfg.isProduction ? 'production' : cfg.nodeEnv,
    SHARED_DIR: envTargetDir,
    ...(cfg.sharedDir ? {} : { SMARTTECH_DATA_DIR: cfg.dataRoot }),
    APP_ROOT: cfg.deploymentRoot || cfg.appRoot,
    RELEASE_INSTANCE: cfg.releaseInstance,
  };
  delete nextEnv.ADMIN_PASSWORD;
  delete nextEnv.DB_PASSWORD;
  delete nextEnv.SMARTTECH_SETUP_MODE;
  delete nextEnv.SMARTTECH_ALLOW_SETUP;

  let nextCfg;
  try {
    nextCfg = loadConfig(nextEnv);
  } catch (err) {
    throw err instanceof HttpError
      ? err
      : new HttpError(400, `Некорректная конфигурация параметров среды (.env): ${err.message}`);
  }

  const targetDb = dbPath === cfg.dbPath ? db : openDatabase(dbPath);
  let migrationResult;
  try {
    try {
      migrationResult = runMigrations(targetDb, nextCfg, { skipBackup: true });
    } catch (err) {
      throw err instanceof HttpError
        ? err
        : new HttpError(409, `Ошибка миграции SQLite: ${err.message}`);
    }
    const targetUsersCount = targetDb.get('SELECT COUNT(*) AS n FROM users')?.n || 0;
    if (!targetUsersCount && !passwordInput) {
      throw new HttpError(400, 'В выбранной базе данных нет пользователей; укажите пароль Super Admin');
    }

    let envBackupFile = null;
    try {
      if (envExisted) {
        const bakDir = nextCfg.backupsDir || cfg.backupsDir || path.join(cfg.dataRoot, 'backups');
        ensurePrivateDir(bakDir);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        envBackupFile = path.join(bakDir, `env-${stamp}.bak`);
        fs.copyFileSync(envFile, envBackupFile);
        hardenFilePermissions(envBackupFile);
      }
      const lines = [
        '# Generated/updated by SmartTech PM System & Database Setup',
        ...Object.entries(merged)
          .filter(([, v]) => v !== undefined && v !== null)
          .map(([k, v]) => `${k}=${envFormatValue(v)}`),
        '',
      ];
      ensurePrivateDir(envTargetDir);
      const tmpEnv = `${envFile}.${crypto.randomUUID()}`;
      fs.writeFileSync(tmpEnv, lines.join('\n'), { mode: 0o600 });
      fs.renameSync(tmpEnv, envFile);
      hardenFilePermissions(envFile);
    } catch (err) {
      throw err instanceof HttpError
        ? err
        : new HttpError(400, `Не удалось сохранить файл .env (${envFile}): ${err.message}`);
    }

    try {
      if (passwordInput || !targetUsersCount) {
        const pwHash = await hashPassword(passwordInput);
        const existingAdmin = targetDb.get('SELECT id, email FROM users WHERE id = ? OR email = ? ORDER BY id LIMIT 1', actorUserId || -1, adminEmail);
        if (existingAdmin) {
          targetDb.run(
            "UPDATE users SET email = ?, password_hash = ?, must_change_password = 0, password_changed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
            adminEmail, pwHash, existingAdmin.id
          );
        } else {
          const res = targetDb.run(
            "INSERT INTO users (name, title, email, password_hash, access, must_change_password) VALUES (?, ?, ?, ?, 'super_admin', 0)",
            'Супер Администратор', 'Руководитель системы', adminEmail, pwHash
          );
          targetDb.run("INSERT OR IGNORE INTO employee_profiles (user_id, department, employment_status) VALUES (?, 'IT / Security', 'active')", Number(res.lastInsertRowid));
        }
      } else if (actorUserId) {
        targetDb.run("UPDATE users SET email = ?, updated_at = datetime('now') WHERE id = ?", adminEmail, actorUserId);
      }
      targetDb.appendAuditLog({
        actorUserId: actorUserId || null,
        actorRole: 'super_admin',
        action: 'system.setup_saved',
        targetType: 'config',
        targetId: dbType,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: {
          appOrigin,
          dbType,
          migrationsApplied: migrationResult.appliedCount,
          keySources: {
            dataEncryptionKey: dataKeyEntry.source,
            authTokenSecret: authKeyEntry.source,
            backupEncryptionKey: backupKeyEntry.source,
          },
        },
      });
    } catch (err) {
      if (envBackupFile && fs.existsSync(envBackupFile)) {
        try { fs.copyFileSync(envBackupFile, envFile); hardenFilePermissions(envFile); } catch { /* ignore */ }
      } else if (!envExisted) {
        try { fs.rmSync(envFile, { force: true }); } catch { /* ignore */ }
      }
      throw err instanceof HttpError ? err : new HttpError(400, `Ошибка обновления БД SQLite: ${err.message}`);
    }

    const prevCfgSnapshot = {
      setupMode: cfg.setupMode,
      dbType: cfg.dbType,
      dbPath: cfg.dbPath,
      dataKey: cfg.dataKey,
      authSecret: cfg.authSecret,
      backupKey: cfg.backupKey,
      appOrigin: cfg.appOrigin,
      corsOrigins: cfg.corsOrigins,
      allowedHosts: cfg.allowedHosts,
      cookieSecure: cfg.cookieSecure,
      adminEmail: cfg.adminEmail,
      setupDetails: cfg.setupDetails,
      mysqlConfig: cfg.mysqlConfig,
      backupsDir: cfg.backupsDir,
      uploadsDir: cfg.uploadsDir,
      logsDir: cfg.logsDir,
      smtp: cfg.smtp,
      hostingDiskQuotaBytes: cfg.hostingDiskQuotaBytes,
    };

    Object.assign(cfg, {
      setupMode: false,
      dbType: nextCfg.dbType,
      dbPath: nextCfg.dbPath,
      dataKey: nextCfg.dataKey,
      authSecret: nextCfg.authSecret,
      backupKey: nextCfg.backupKey,
      appOrigin: nextCfg.appOrigin,
      corsOrigins: nextCfg.corsOrigins,
      allowedHosts: nextCfg.allowedHosts,
      cookieSecure: nextCfg.cookieSecure,
      adminEmail: nextCfg.adminEmail,
      setupDetails: nextCfg.setupDetails,
      mysqlConfig: nextCfg.mysqlConfig,
      backupsDir: nextCfg.backupsDir,
      uploadsDir: nextCfg.uploadsDir,
      logsDir: nextCfg.logsDir,
      smtp: nextCfg.smtp,
      hostingDiskQuotaBytes: nextCfg.hostingDiskQuotaBytes,
    });

    // Save encrypted MySQL settings into local SQLite system_settings
    let dualInitResult = null;
    let dualMigrateResult = null;
    const prevSettingsRow = (dualDb && dualDb.hasSettingsTable())
      ? db.get('SELECT * FROM system_settings WHERE id = 1') || null
      : null;
    try {
      if (dualDb) {
        if (mysqlSettings) {
          dualDb.saveMysqlSettings({
            dbMode: (payload.activateDualDb && !payload.migrateToMysql) ? 'dual_mysql' : dualDb.getSettings().dbMode,
            host: mysqlSettings.host,
            port: mysqlSettings.port,
            database: mysqlSettings.database,
            user: mysqlSettings.user,
            password: mysqlSettings.password,
            caFile: mysqlSettings.caFile,
            serverVersion: mysqlSettings.serverVersion,
            setupCompleted: !payload.initializeMysql && !payload.migrateToMysql,
          });
          if (payload.initializeMysql) {
            dualInitResult = dualDb.initializeMysql(mysqlSettings);
          }
          if (payload.migrateToMysql) {
            dualMigrateResult = dualDb.migrateDataAndActivate({ ...mysqlSettings, activate: true });
          }
        } else if (dualDb.getSettings().dbMode !== 'dual_mysql') {
          dualDb.saveMysqlSettings({ dbMode: 'sqlite_only', setupCompleted: true });
        }
        dualDb.markSetupLocked();
      }
    } catch (err) {
      Object.assign(cfg, prevCfgSnapshot);
      if (prevSettingsRow && dualDb?.hasSettingsTable()) {
        try {
          db.run(
            `UPDATE system_settings SET
               db_mode = ?, mysql_host = ?, mysql_port = ?, mysql_database = ?, mysql_user = ?,
               mysql_password_enc = ?, mysql_ssl_ca = ?, mysql_server_version = ?,
               mysql_initialized_at = ?, mysql_schema_version = ?, last_migrated_at = ?,
               last_migration_summary = ?, setup_completed_at = ?, setup_locked = ?, updated_at = ?
             WHERE id = 1`,
            prevSettingsRow.db_mode, prevSettingsRow.mysql_host, prevSettingsRow.mysql_port,
            prevSettingsRow.mysql_database, prevSettingsRow.mysql_user, prevSettingsRow.mysql_password_enc,
            prevSettingsRow.mysql_ssl_ca, prevSettingsRow.mysql_server_version,
            prevSettingsRow.mysql_initialized_at, prevSettingsRow.mysql_schema_version,
            prevSettingsRow.last_migrated_at, prevSettingsRow.last_migration_summary,
            prevSettingsRow.setup_completed_at, prevSettingsRow.setup_locked, prevSettingsRow.updated_at
          );
          dualDb.invalidateCache();
          dualDb.resetMysqlHandle();
        } catch { /* ignore */ }
      }
      if (envBackupFile && fs.existsSync(envBackupFile)) {
        try { fs.copyFileSync(envBackupFile, envFile); hardenFilePermissions(envFile); } catch { /* ignore */ }
      } else if (!envExisted) {
        try { fs.rmSync(envFile, { force: true }); } catch { /* ignore */ }
      }
      throw err instanceof HttpError ? err : new HttpError(400, `Ошибка настройки MySQL/MariaDB: ${err.message}`);
    }

    cleanupSetupArtifacts(cfg.dataRoot);

    const restartTargets = new Set();
    if (cfg.deploymentRoot) restartTargets.add(path.join(cfg.deploymentRoot, 'tmp', 'restart.txt'));
    if (cfg.sharedDir && path.basename(cfg.sharedDir) === 'shared') {
      restartTargets.add(path.join(path.dirname(cfg.sharedDir), 'tmp', 'restart.txt'));
    }
    let restartTriggered = false;
    for (const restartFile of restartTargets) {
      try {
        fs.mkdirSync(path.dirname(restartFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(restartFile, new Date().toISOString() + '\n');
        restartTriggered = true;
      } catch { /* ignore */ }
    }

    return {
      ok: true,
      envFile,
      dbType,
      dbPath,
      appUrl: appOrigin,
      migrationsApplied: migrationResult.appliedCount,
      schemaVersion: migrationResult.currentVersion,
      keySources: {
        dataEncryptionKey: dataKeyEntry.source,
        authTokenSecret: authKeyEntry.source,
        backupEncryptionKey: backupKeyEntry.source,
      },
      mysqlInitialized: Boolean(dualInitResult),
      mysqlMigrated: Boolean(dualMigrateResult),
      dualDbMode: dualDb ? dualDb.getSettings().dbMode : 'sqlite_only',
      restartTriggered,
      message: dualMigrateResult
        ? 'Конфигурация .env (chmod 600) сохранена, база MySQL/MariaDB инициализирована и данные перенесены. Dual Database Mode активен.'
        : dbType === 'mysql'
          ? 'Файл .env (chmod 600) сохранён, пароль MySQL/MariaDB зашифрован в SQLite. Выполните «Инициализировать БД» и «Перенести данные в MySQL».'
          : 'Файл .env (chmod 600) сохранён, ключи настроены, база данных готова. Перезапуск приложения инициирован.',
    };
  } finally {
    if (targetDb !== db) targetDb.close();
  }
}
