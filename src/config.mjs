import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(THIS_DIR, '..');
export const PUBLIC_DIR = path.join(APP_ROOT, 'public');
export const DIST_PUBLIC_DIR = path.join(APP_ROOT, 'dist', 'public');
export const MIGRATIONS_DIR = path.join(APP_ROOT, 'migrations');

function parseKeyMaterial(raw, name) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^[0-9a-fA-F]{64,}$/.test(s) && s.length % 2 === 0) {
    return Buffer.from(s, 'hex');
  }
  if (/^[A-Za-z0-9+/_-]{43,}={0,2}$/.test(s)) {
    const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
    const buf = Buffer.from(b64, 'base64');
    if (buf.length >= 32) return buf;
  }
  const utf = Buffer.from(s, 'utf8');
  if (utf.length >= 32) {
    return crypto.createHash('sha256').update(utf).digest();
  }
  throw new Error(`${name} must be at least 32 bytes (64 hex chars or base64url/string >= 32 chars)`);
}

export function isSubpath(targetPath, parentPath) {
  const norm = p => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const target = norm(targetPath);
  const parent = norm(parentPath);
  return target === parent || target.startsWith(parent + path.sep);
}

export function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dirPath, 0o700); } catch { /* ignore if restricted */ }
  }
}

export function hardenFilePermissions(filePath) {
  if (process.platform !== 'win32' && fs.existsSync(filePath)) {
    try { fs.chmodSync(filePath, 0o600); } catch { /* ignore */ }
  }
}

function loadOrCreateDevSecrets(dataDir, isProduction) {
  const secretsFile = path.join(dataDir, '.dev-secrets.json');
  if (isProduction) return null;
  ensurePrivateDir(dataDir);
  if (fs.existsSync(secretsFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
      if (parsed?.dataKey && parsed?.authSecret && parsed?.backupKey) {
        return {
          dataKey: Buffer.from(parsed.dataKey, 'hex'),
          authSecret: Buffer.from(parsed.authSecret, 'hex'),
          backupKey: Buffer.from(parsed.backupKey, 'hex'),
        };
      }
    } catch { /* regenerate below */ }
  }
  const created = {
    dataKey: crypto.randomBytes(32).toString('hex'),
    authSecret: crypto.randomBytes(32).toString('hex'),
    backupKey: crypto.randomBytes(32).toString('hex'),
  };
  fs.writeFileSync(secretsFile, JSON.stringify(created, null, 2), { mode: 0o600 });
  hardenFilePermissions(secretsFile);
  return {
    dataKey: Buffer.from(created.dataKey, 'hex'),
    authSecret: Buffer.from(created.authSecret, 'hex'),
    backupKey: Buffer.from(created.backupKey, 'hex'),
  };
}

export function loadConfig(env = process.env) {
  const nodeEnv = (env.NODE_ENV || 'development').trim().toLowerCase();
  const isProduction = nodeEnv === 'production';
  const isTest = nodeEnv === 'test';

  const dataRoot = env.SMARTTECH_DATA_DIR
    ? path.resolve(env.SMARTTECH_DATA_DIR)
    : env.SHARED_DIR
      ? path.resolve(env.SHARED_DIR)
      : path.join(APP_ROOT, 'data');

  const dbPath = env.DB_PATH ? path.resolve(env.DB_PATH) : path.join(dataRoot, 'smarttech.db');
  const backupsDir = (env.BACKUPS_DIR || env.BACKUP_DIR)
    ? path.resolve(env.BACKUPS_DIR || env.BACKUP_DIR)
    : path.join(dataRoot, 'backups');
  const uploadsDir = (env.UPLOADS_DIR || env.UPLOAD_DIR)
    ? path.resolve(env.UPLOADS_DIR || env.UPLOAD_DIR)
    : path.join(dataRoot, 'uploads');
  const logsDir = env.LOGS_DIR ? path.resolve(env.LOGS_DIR) : path.join(dataRoot, 'logs');
  const publicDir = (isProduction && fs.existsSync(DIST_PUBLIC_DIR)) ? DIST_PUBLIC_DIR : PUBLIC_DIR;

  if (isProduction && env.ALLOW_IN_APP_STORAGE !== '1') {
    for (const [label, p] of [
      ['DB_PATH', dbPath],
      ['BACKUPS_DIR', backupsDir],
      ['UPLOADS_DIR', uploadsDir],
      ['LOGS_DIR', logsDir],
    ]) {
      if (isSubpath(p, APP_ROOT)) {
        throw new Error(
          `Production security violation: ${label} (${p}) must be located OUTSIDE the application code directory (${APP_ROOT}). Set SMARTTECH_DATA_DIR or explicit external paths.`
        );
      }
    }
  }

  let dataKey = parseKeyMaterial(env.DATA_ENCRYPTION_KEY || env.SESSION_SECRET, 'DATA_ENCRYPTION_KEY');
  let authSecret = parseKeyMaterial(env.AUTH_TOKEN_SECRET || env.JWT_SECRET, 'AUTH_TOKEN_SECRET');
  let backupKey = parseKeyMaterial(env.BACKUP_ENCRYPTION_KEY, 'BACKUP_ENCRYPTION_KEY');

  if (isProduction) {
    if (!dataKey) throw new Error('Production security violation: DATA_ENCRYPTION_KEY is required');
    if (!authSecret) throw new Error('Production security violation: AUTH_TOKEN_SECRET is required');
    if (!backupKey) throw new Error('Production security violation: BACKUP_ENCRYPTION_KEY is required');
    if (Buffer.compare(dataKey, backupKey) === 0) {
      throw new Error('Production security violation: BACKUP_ENCRYPTION_KEY must be distinct from DATA_ENCRYPTION_KEY');
    }
  } else if (!dataKey || !authSecret || !backupKey) {
    const devSecrets = loadOrCreateDevSecrets(path.dirname(dbPath), isProduction);
    dataKey = dataKey || devSecrets.dataKey;
    authSecret = authSecret || devSecrets.authSecret;
    backupKey = backupKey || devSecrets.backupKey;
  }

  const port = env.PORT !== undefined ? Number(env.PORT) : 3000;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }

  const host = (env.HOST || '127.0.0.1').trim();
  const cookieSecure = env.COOKIE_SECURE === '1' || (isProduction && env.COOKIE_SECURE !== '0');
  const trustProxy = env.TRUST_PROXY === '1';
  const trustedProxies = (env.TRUSTED_PROXIES || '127.0.0.1,::1,::ffff:127.0.0.1')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const corsOrigins = (env.CORS_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  let appOrigin = null;
  if (env.APP_URL) {
    const u = new URL(env.APP_URL);
    if (isProduction && (u.protocol !== 'https:' || u.pathname !== '/' || u.username || u.password || u.search || u.hash)) {
      throw new Error('APP_URL must be a dedicated HTTPS origin');
    }
    appOrigin = u.origin;
    corsOrigins.push(appOrigin);
  }

  return {
    nodeEnv,
    isProduction,
    isTest,
    host,
    port,
    appRoot: APP_ROOT,
    deploymentRoot: env.APP_ROOT ? path.resolve(env.APP_ROOT) : null,
    sharedDir: env.SHARED_DIR ? path.resolve(env.SHARED_DIR) : null,
    releaseInstance: env.RELEASE_INSTANCE || 'development',
    appOrigin,
    publicDir,
    migrationsDir: MIGRATIONS_DIR,
    dataRoot,
    dbPath,
    backupsDir,
    uploadsDir,
    logsDir,
    dataKey,
    authSecret,
    backupKey,
    cookieSecure,
    trustProxy,
    trustedProxies: new Set(trustedProxies),
    corsOrigins: new Set(corsOrigins),
    accessTokenTtlSec: Math.max(60, Number(env.ACCESS_TOKEN_TTL_SEC) || 900),
    refreshTokenDays: Math.max(1, Number(env.REFRESH_TOKEN_DAYS) || 14),
    sessionIdleHours: Math.max(1, Number(env.SESSION_IDLE_HOURS) || 24),
    requireMfaForPrivileged: env.REQUIRE_MFA_FOR_PRIVILEGED === '1',
    backupRetentionDaily: Math.max(3, Number(env.BACKUP_RETENTION_DAILY) || 14),
    backupRetentionPreUpdate: Math.max(5, Number(env.BACKUP_RETENTION_PRE_UPDATE) || 30),
    backupRetentionManual: Math.max(3, Number(env.BACKUP_RETENTION_MANUAL) || 14),
    updateHmacSecret: env.UPDATE_HMAC_SECRET ? parseKeyMaterial(env.UPDATE_HMAC_SECRET, 'UPDATE_HMAC_SECRET') : null,
    adminEmail: (env.ADMIN_EMAIL || 'admin@smarttech.local').trim().toLowerCase(),
    adminPassword: env.ADMIN_PASSWORD || '',
    demoMode: process.argv.includes('--demo'),
  };
}
