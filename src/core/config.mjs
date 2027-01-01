import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const DEFAULT_NEXTCLOUD_BASE_URL = 'https://smartcloud.royalarm.uk';

/** Canonical textual IP: strips IPv4-mapped IPv6 prefix and IPv6 zone/brackets. Returns '' for non-IP input. */
export function normalizeIp(value) {
  let s = String(value || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  if (s.startsWith('::ffff:') && net.isIPv4(s.slice(7))) s = s.slice(7);
  return net.isIP(s) ? s : '';
}

export function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

function stripWrappingQuotes(raw) {
  const s = String(raw || '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function loadSmtpConfig(env, { lenient = false } = {}) {
  const host = stripWrappingQuotes(env.SMTP_HOST);
  if (!host || isPlaceholderValue(host)) return null;
  const user = stripWrappingQuotes(env.SMTP_USER);
  const rawFromEmail = stripWrappingQuotes(env.SMTP_FROM_EMAIL);
  const rawFromName = String(env.SMTP_FROM_NAME || '').trim().replace(/^"|"$/g, '').replace(/[\r\n]+/g, ' ');
  const legacyFrom = String(env.SMTP_FROM || '').trim();
  const validEmailRe = /^[^\s<>@"]+@[^\s<>@"]+$/;
  let from = '';
  let fromEmail = '';
  let fromName = '';
  if (rawFromEmail) {
    if (!validEmailRe.test(rawFromEmail)) {
      const msg = 'SMTP_FROM_EMAIL must be a valid sender email address when configured';
      if (!lenient) throw new Error(msg);
      return { configured: false, host, fromEmail: '', fromName: rawFromName, error: msg };
    }
    fromEmail = rawFromEmail;
    fromName = rawFromName || 'Smart Tech | Administration';
    from = `"${fromName}" <${fromEmail}>`;
  } else if (legacyFrom) {
    const legacyEmail = legacyFrom.replace(/^.*<([^>]+)>\s*$/, '$1').trim();
    if (!validEmailRe.test(legacyEmail)) {
      const msg = 'SMTP_FROM must be set to a valid sender address when SMTP_HOST is configured';
      if (!lenient) throw new Error(msg);
      return { configured: false, host, fromEmail: '', fromName: '', error: msg };
    }
    fromEmail = legacyEmail;
    const mName = /^(.*)<[^>]+>\s*$/.exec(legacyFrom);
    fromName = mName ? mName[1].trim().replace(/^"|"$/g, '') : '';
    from = legacyFrom;
  } else if (validEmailRe.test(user)) {
    fromEmail = user;
    fromName = rawFromName || 'Smart Tech | Administration';
    from = `"${fromName}" <${fromEmail}>`;
  } else {
    const msg = 'SMTP_FROM must be set to a valid sender address when SMTP_HOST is configured';
    if (!lenient) throw new Error(msg);
    return { configured: false, host, fromEmail: '', fromName: rawFromName, error: msg };
  }

  const rawSecure = stripWrappingQuotes(env.SMTP_SECURE ?? '').toLowerCase();
  const defaultPort = ['1', 'true', 'tls', 'ssl'].includes(rawSecure) ? 465 : 587;
  const port = env.SMTP_PORT ? Number(stripWrappingQuotes(env.SMTP_PORT)) : defaultPort;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    const msg = `Invalid SMTP_PORT: ${env.SMTP_PORT}`;
    if (!lenient) throw new Error(msg);
    return { configured: false, host, from, fromEmail, fromName, error: msg };
  }
  let security;
  if (['1', 'true', 'tls', 'ssl'].includes(rawSecure)) security = 'tls';
  else if (['0', 'false', 'starttls'].includes(rawSecure)) security = 'starttls';
  else if (rawSecure === 'none') security = 'none';
  else if (rawSecure === '') security = port === 465 ? 'tls' : 'starttls';
  else {
    const msg = `Invalid SMTP_SECURE: ${env.SMTP_SECURE} (use true/tls, false/starttls or none)`;
    if (!lenient) throw new Error(msg);
    return { configured: false, host, port, from, fromEmail, fromName, error: msg };
  }
  if (security === 'none' && !isLoopbackHost(host)) {
    const msg = 'SMTP_SECURE=none is only allowed for a local MTA on localhost/127.0.0.1';
    if (!lenient) throw new Error(msg);
    return { configured: false, host, port, security, from, fromEmail, fromName, error: msg };
  }
  const rawPassword = String(env.SMTP_PASSWORD ?? '');
  const password = isPlaceholderValue(rawPassword) ? '' : rawPassword;
  const passwordMissing = Boolean(user) && !password;
  const userMissing = !user && Boolean(password);
  if (userMissing && !lenient) {
    throw new Error('SMTP_USER must be set when SMTP_PASSWORD is provided');
  }
  let ca = null;
  if (env.SMTP_CA_FILE) {
    try {
      ca = fs.readFileSync(path.resolve(env.SMTP_CA_FILE), 'utf8');
    } catch (err) {
      const msg = `SMTP_CA_FILE could not be read: ${err?.code || 'ERR_READ'}`;
      if (!lenient) throw new Error(msg);
      return { configured: false, host, port, security, user, from, fromEmail, fromName, error: msg };
    }
  }
  const configured = !passwordMissing && !userMissing;
  const smtpError = passwordMissing
    ? (isPlaceholderValue(rawPassword) ? 'SMTP_PASSWORD contains a placeholder' : 'SMTP_PASSWORD is not configured')
    : (userMissing ? 'SMTP_USER must be set when SMTP_PASSWORD is provided' : null);
  const smtp = {
    configured,
    ...(smtpError ? { error: smtpError } : {}),
    host,
    port,
    security,
    user,
    from,
    fromEmail,
    fromName,
    ca,
    timeoutMs: Math.max(1000, Number(env.SMTP_TIMEOUT_MS) || 15000),
  };
  // Non-enumerable: never ends up in JSON.stringify / console.log / status endpoints
  Object.defineProperty(smtp, 'password', { value: password, enumerable: false });
  return smtp;
}

const LIVE_SMTP_ENV_KEYS = [
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASSWORD',
  'SMTP_FROM_EMAIL', 'SMTP_FROM_NAME', 'SMTP_FROM', 'SMTP_CA_FILE', 'SMTP_TIMEOUT_MS',
];

/**
 * Reads live SMTP_* settings from shared/.env (read-only) outside test mode so .env edits on cPanel/Passenger
 * apply immediately to outgoing invitations without modifying .env or losing boot-time configuration.
 */
export function resolveLiveSmtpConfig(cfg) {
  if (!cfg || cfg.isTest || !cfg.sharedDir) return cfg;
  const envFile = path.join(cfg.sharedDir, '.env');
  if (!fs.existsSync(envFile)) return cfg;
  try {
    const diskEnv = parseEnv(fs.readFileSync(envFile, 'utf8'));
    const hasDiskSmtp = LIVE_SMTP_ENV_KEYS.some(k => Object.hasOwn(diskEnv, k));
    if (!hasDiskSmtp) return cfg;
    const mergedEnv = {};
    for (const k of LIVE_SMTP_ENV_KEYS) {
      if (Object.hasOwn(diskEnv, k)) mergedEnv[k] = diskEnv[k];
      else if (Object.hasOwn(process.env, k)) mergedEnv[k] = process.env[k];
    }
    const freshSmtp = loadSmtpConfig(mergedEnv, { lenient: true });
    if (!freshSmtp && cfg.smtp) return cfg;
    return { ...cfg, smtp: freshSmtp };
  } catch {
    return cfg;
  }
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = fs.existsSync(path.join(path.resolve(THIS_DIR, '..'), 'package.json'))
  ? path.resolve(THIS_DIR, '..')
  : path.resolve(THIS_DIR, '..', '..');
export const PUBLIC_DIR = path.join(APP_ROOT, 'public');
export const DIST_PUBLIC_DIR = path.join(APP_ROOT, 'dist', 'public');
export const MIGRATIONS_DIR = path.join(APP_ROOT, 'migrations');

const PLACEHOLDER_RE = /^(EXISTING_|REPLACE_|CHANGE_ME|YOUR_)/i;

export function isPlaceholderValue(value) {
  return PLACEHOLDER_RE.test(String(value || '').trim());
}

export function parseKeyMaterial(raw, name) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (PLACEHOLDER_RE.test(s)) throw new Error(name + ' contains a placeholder; restore the original secret');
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

function tryParseKeyMaterial(raw, name) {
  try {
    return { key: parseKeyMaterial(raw, name), error: null, placeholder: isPlaceholderValue(raw) };
  } catch (err) {
    return { key: null, error: err.message, placeholder: isPlaceholderValue(raw) };
  }
}

export function inspectEnvReadiness(env = process.env, sharedDir = null) {
  const hasEnvFile = sharedDir ? fs.existsSync(path.join(sharedDir, '.env')) : true;
  const placeholderKeys = [];
  const missingKeys = [];
  const invalidKeys = [];

  for (const [name, val] of [
    ['DATA_ENCRYPTION_KEY', env.DATA_ENCRYPTION_KEY || env.SESSION_SECRET],
    ['AUTH_TOKEN_SECRET', env.AUTH_TOKEN_SECRET || env.JWT_SECRET],
    ['BACKUP_ENCRYPTION_KEY', env.BACKUP_ENCRYPTION_KEY],
  ]) {
    const trimmed = String(val || '').trim();
    if (!trimmed) missingKeys.push(name);
    else if (isPlaceholderValue(trimmed)) placeholderKeys.push(name);
    else if (!tryParseKeyMaterial(trimmed, name).key) invalidKeys.push(name);
  }
  const isLocked = env.SETUP_LOCKED === '1'
    || Boolean(env.SETUP_COMPLETED)
    || Boolean(sharedDir && fs.existsSync(path.join(sharedDir, '.setup-locked')));
  if (!isLocked && isPlaceholderValue(env.ADMIN_PASSWORD)) placeholderKeys.push('ADMIN_PASSWORD');
  if (isPlaceholderValue(env.DB_PASSWORD)) placeholderKeys.push('DB_PASSWORD');
  const dbType = 'mysql';
  for (const k of ['DB_HOST', 'DB_NAME', 'DB_USER']) {
    if (!String(env[k] || '').trim()) missingKeys.push(k);
    else if (isPlaceholderValue(env[k])) placeholderKeys.push(k);
  }
  const hasDbPassword = Object.hasOwn(env, 'DB_PASSWORD') && String(env.DB_PASSWORD ?? '') !== '';
  if (!hasDbPassword && !isPlaceholderValue(env.DB_PASSWORD)) {
    const isTestOrDev = ['test', 'development'].includes(String(env.NODE_ENV || '').toLowerCase());
    if (!isTestOrDev || !Object.hasOwn(env, 'DB_PASSWORD')) {
      missingKeys.push('DB_PASSWORD');
    }
  }
  const needsSetup = !hasEnvFile || placeholderKeys.length > 0 || missingKeys.length > 0 || invalidKeys.length > 0;
  return { needsSetup, hasEnvFile, placeholderKeys, missingKeys, invalidKeys, dbType };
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

function loadOrCreateSetupSessionKey(dataDir) {
  const keyFile = path.join(dataDir, '.setup-session.key');
  ensurePrivateDir(dataDir);
  if (fs.existsSync(keyFile)) {
    try {
      const hex = fs.readFileSync(keyFile, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
    } catch { /* regenerate below */ }
  }
  const fresh = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, fresh.toString('hex'), { mode: 0o600 });
  hardenFilePermissions(keyFile);
  return fresh;
}

function loadIntegrationsConfig(env, { nodeEnv, appOrigin }) {
  const allowLocalInTest = nodeEnv === 'test' && env.SMARTTECH_TEST_ALLOW_LOCAL_INTEGRATIONS === '1';
  const normalizeBaseUrl = raw => {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:' && !(allowLocalInTest && u.protocol === 'http:' && isLoopbackHost(u.hostname))) {
        return '';
      }
      if (u.username || u.password || u.search || u.hash) return '';
      return (u.origin + u.pathname).replace(/\/+$/, '');
    } catch {
      return '';
    }
  };
  const nextcloudAllowedHosts = new Set(
    String(env.NEXTCLOUD_ALLOWED_HOSTS || '')
      .split(',')
      .map(raw => {
        const s = raw.trim().toLowerCase();
        if (!s) return '';
        if (s.includes('://')) {
          try { return new URL(s).hostname.toLowerCase(); } catch { return ''; }
        }
        return s.replace(/\/.*$/, '').replace(/:\d+$/, '');
      })
      .filter(Boolean)
  );
  const rawNcBase = env.NEXTCLOUD_BASE_URL === undefined || String(env.NEXTCLOUD_BASE_URL).trim() === ''
    ? DEFAULT_NEXTCLOUD_BASE_URL
    : env.NEXTCLOUD_BASE_URL;
  const nextcloudBaseUrl = normalizeBaseUrl(rawNcBase) || (String(env.NEXTCLOUD_BASE_URL || '').trim() ? '' : DEFAULT_NEXTCLOUD_BASE_URL);
  const lockBaseUrl = env.NEXTCLOUD_ALLOW_CUSTOM_URL !== '1';
  const lockLoginName = env.NEXTCLOUD_ALLOW_CUSTOM_LOGIN !== '1';
  if (lockBaseUrl && nextcloudBaseUrl && nextcloudAllowedHosts.size === 0) {
    try {
      nextcloudAllowedHosts.add(new URL(nextcloudBaseUrl).hostname.toLowerCase());
    } catch { /* ignore */ }
  }
  const clientId = String(env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = isPlaceholderValue(env.GOOGLE_CLIENT_SECRET) ? '' : String(env.GOOGLE_CLIENT_SECRET || '').trim();
  const apiKey = isPlaceholderValue(env.GOOGLE_API_KEY) ? '' : String(env.GOOGLE_API_KEY || '').trim();
  const appId = String(env.GOOGLE_APP_ID || '').trim();
  const rawRedirect = normalizeBaseUrl(env.GOOGLE_REDIRECT_URI);
  const redirectUri = rawRedirect || (appOrigin ? `${appOrigin}/api/v1/integrations/google/callback` : '');
  const defaultScopes = ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/drive.readonly'];
  const allowedDriveScopes = new Set([
    'openid',
    'email',
    'profile',
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/drive.metadata.readonly',
  ]);
  const requestedScopes = String(env.GOOGLE_DRIVE_SCOPES || '')
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(s => allowedDriveScopes.has(s));
  const hasDriveReadScope = requestedScopes.some(s => s.startsWith('https://www.googleapis.com/auth/drive.'));
  const scopes = requestedScopes.length && hasDriveReadScope ? [...new Set(requestedScopes)] : defaultScopes;

  const google = {
    configured: Boolean(clientId && clientSecret),
    clientId,
    apiKey,
    appId,
    pickerEnabled: Boolean(clientId && clientSecret && apiKey),
    redirectUri,
    scopes,
    authUrl: (allowLocalInTest && normalizeBaseUrl(env.GOOGLE_OAUTH_AUTH_URL)) || 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: (allowLocalInTest && normalizeBaseUrl(env.GOOGLE_OAUTH_TOKEN_URL)) || 'https://oauth2.googleapis.com/token',
    revokeUrl: (allowLocalInTest && normalizeBaseUrl(env.GOOGLE_OAUTH_REVOKE_URL)) || 'https://oauth2.googleapis.com/revoke',
    userInfoUrl: (allowLocalInTest && normalizeBaseUrl(env.GOOGLE_OAUTH_USERINFO_URL)) || 'https://www.googleapis.com/oauth2/v3/userinfo',
    apiBaseUrl: (allowLocalInTest && normalizeBaseUrl(env.GOOGLE_DRIVE_API_BASE_URL)) || 'https://www.googleapis.com',
    configSource: clientId && clientSecret ? 'env' : 'unconfigured',
  };
  Object.defineProperty(google, 'clientSecret', { value: clientSecret, enumerable: false, writable: true, configurable: true });

  return {
    allowLocalInTest,
    nextcloud: {
      defaultBaseUrl: nextcloudBaseUrl,
      allowedHosts: nextcloudAllowedHosts,
      allowAppPassword: false,
      lockBaseUrl,
      lockLoginName,
    },
    google,
  };
}

export function loadConfig(env = process.env, { allowSetupMode = false, lenientSmtp = allowSetupMode } = {}) {
  const nodeEnv = (env.NODE_ENV || 'development').trim().toLowerCase();
  const isProduction = nodeEnv === 'production';
  const isTest = nodeEnv === 'test';

  if (isProduction && !allowSetupMode && env.SETUP_LOCKED !== '1' && env.ADMIN_PASSWORD && PLACEHOLDER_RE.test(env.ADMIN_PASSWORD)) {
    throw new Error('ADMIN_PASSWORD contains a placeholder');
  }
  const dataRoot = env.SMARTTECH_DATA_DIR
    ? path.resolve(env.SMARTTECH_DATA_DIR)
    : env.SHARED_DIR
      ? path.resolve(env.SHARED_DIR)
      : path.join(APP_ROOT, 'data');

  const dbType = 'mysql';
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

  const sharedDirResolved = env.SHARED_DIR ? path.resolve(env.SHARED_DIR) : null;
  const readiness = inspectEnvReadiness(env, sharedDirResolved);
  const setupLockFile = sharedDirResolved && path.join(sharedDirResolved, '.setup-locked');
  const permanentlyLocked = env.SETUP_LOCKED === '1' || Boolean(env.SETUP_COMPLETED)
    || Boolean(setupLockFile && fs.existsSync(setupLockFile));
  if (isProduction && permanentlyLocked) {
    if (setupLockFile) {
      ensurePrivateDir(sharedDirResolved);
      try { fs.writeFileSync(setupLockFile, 'configured\n', { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    // Complete environment-injected configuration is valid without a physical .env.
    if (readiness.missingKeys.length || readiness.invalidKeys.length || readiness.placeholderKeys.length) {
      throw new Error('SETUP_LOCKED: restore the existing configuration using authorized recovery');
    }
  }


  let dataKey = allowSetupMode
    ? tryParseKeyMaterial(env.DATA_ENCRYPTION_KEY || env.SESSION_SECRET, 'DATA_ENCRYPTION_KEY').key
    : parseKeyMaterial(env.DATA_ENCRYPTION_KEY || env.SESSION_SECRET, 'DATA_ENCRYPTION_KEY');
  let authSecret = allowSetupMode
    ? tryParseKeyMaterial(env.AUTH_TOKEN_SECRET || env.JWT_SECRET, 'AUTH_TOKEN_SECRET').key
    : parseKeyMaterial(env.AUTH_TOKEN_SECRET || env.JWT_SECRET, 'AUTH_TOKEN_SECRET');
  let backupKey = allowSetupMode
    ? tryParseKeyMaterial(env.BACKUP_ENCRYPTION_KEY, 'BACKUP_ENCRYPTION_KEY').key
    : parseKeyMaterial(env.BACKUP_ENCRYPTION_KEY, 'BACKUP_ENCRYPTION_KEY');

  const hasValidDataKey = Boolean(dataKey);
  const hasValidAuthSecret = Boolean(authSecret);
  const hasValidBackupKey = Boolean(backupKey);
  let setupMode = false;

  if (isProduction && !allowSetupMode) {
    if (!dataKey) throw new Error('Production security violation: DATA_ENCRYPTION_KEY is required');
    if (!authSecret) throw new Error('Production security violation: AUTH_TOKEN_SECRET is required');
    if (!backupKey) throw new Error('Production security violation: BACKUP_ENCRYPTION_KEY is required');
    if (authSecret.equals(dataKey) || authSecret.equals(backupKey)) throw new Error('AUTH_TOKEN_SECRET must be distinct from encryption keys');
    if (Buffer.compare(dataKey, backupKey) === 0) {
      throw new Error('Production security violation: BACKUP_ENCRYPTION_KEY must be distinct from DATA_ENCRYPTION_KEY');
    }
  } else if (isProduction && allowSetupMode) {
    const keysCollision = (dataKey && authSecret && authSecret.equals(dataKey))
      || (backupKey && authSecret && authSecret.equals(backupKey))
      || (dataKey && backupKey && Buffer.compare(dataKey, backupKey) === 0);
    const mysqlPwPresent = Boolean(env.DB_PASSWORD) && !isPlaceholderValue(env.DB_PASSWORD);
    const missingDbConfig = !String(env.DB_HOST || '').trim()
      || !String(env.DB_NAME || '').trim()
      || !String(env.DB_USER || '').trim()
      || !mysqlPwPresent;
    const lockedAndComplete = permanentlyLocked
      && hasValidDataKey
      && hasValidAuthSecret
      && hasValidBackupKey
      && !keysCollision
      && !missingDbConfig;
    if (permanentlyLocked && (keysCollision || missingDbConfig || !dataKey || !authSecret || !backupKey)) {
      throw new Error('SETUP_LOCKED: restore the existing configuration using authorized recovery');
    }
    if (!lockedAndComplete && (!readiness.hasEnvFile || !dataKey || !authSecret || !backupKey || readiness.placeholderKeys.length > 0 || keysCollision || missingDbConfig)) {
      setupMode = true;
      authSecret = hasValidAuthSecret && !keysCollision ? authSecret : loadOrCreateSetupSessionKey(dataRoot);
      dataKey = dataKey || crypto.randomBytes(32);
      backupKey = backupKey || crypto.randomBytes(32);
    }
  } else {
    if (allowSetupMode && (env.SMARTTECH_SETUP_MODE === '1' || !readiness.hasEnvFile && sharedDirResolved)) {
      setupMode = true;
    }
    if (!dataKey || !authSecret || !backupKey) {
      const devSecrets = loadOrCreateDevSecrets(path.dirname(dbPath), false);
      dataKey = dataKey || devSecrets.dataKey;
      authSecret = authSecret || devSecrets.authSecret;
      backupKey = backupKey || devSecrets.backupKey;
    }
  }

  const port = env.PORT !== undefined ? Number(env.PORT) : 3000;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }

  const host = (env.HOST || '127.0.0.1').trim();
  const trustProxy = env.TRUST_PROXY === '1' || (setupMode && env.TRUST_PROXY !== '0');
  const trustCloudflare = env.TRUST_CLOUDFLARE === '1';
  const trustedProxies = [];
  const trustedProxyBlockList = new net.BlockList();
  for (const raw of (env.TRUSTED_PROXIES || '127.0.0.1,::1').split(',').map(s => s.trim()).filter(Boolean)) {
    const slash = raw.indexOf('/');
    if (slash !== -1) {
      const netIp = normalizeIp(raw.slice(0, slash));
      const prefix = Number(raw.slice(slash + 1));
      const family = netIp ? (net.isIPv4(netIp) ? 'ipv4' : 'ipv6') : '';
      const maxPrefix = family === 'ipv4' ? 32 : 128;
      if (!family || !Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
        throw new Error(`TRUSTED_PROXIES must contain literal IP addresses or valid CIDRs, got: ${raw}`);
      }
      trustedProxyBlockList.addSubnet(netIp, prefix, family);
    } else {
      const ip = normalizeIp(raw);
      if (!ip) throw new Error(`TRUSTED_PROXIES must contain literal IP addresses, got: ${raw}`);
      trustedProxies.push(ip);
      trustedProxyBlockList.addAddress(ip, net.isIPv4(ip) ? 'ipv4' : 'ipv6');
    }
  }

  const normalizeOriginEntry = raw => {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : s;
    } catch {
      return s;
    }
  };
  const corsOrigins = (env.CORS_ORIGINS || '')
    .split(',')
    .map(normalizeOriginEntry)
    .filter(Boolean);
  let appOrigin = null;
  if (env.APP_URL) {
    try {
      const u = new URL(env.APP_URL);
      if (isProduction && !setupMode && (u.protocol !== 'https:' || u.pathname !== '/' || u.username || u.password || u.search || u.hash)) {
        throw new Error('APP_URL must be a dedicated HTTPS origin');
      }
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.pathname === '/' && !u.username && !u.password && !u.search && !u.hash) {
        appOrigin = u.origin;
        corsOrigins.push(appOrigin);
      } else if (!setupMode) {
        throw new Error('APP_URL must be a dedicated HTTPS origin');
      }
    } catch (e) {
      if (!setupMode) throw e;
    }
  }
  if (setupMode && !appOrigin && isProduction) {
    appOrigin = 'https://bebest.am';
    corsOrigins.push(appOrigin);
  }
  const isHttpsOrigin = appOrigin && appOrigin.startsWith('https://');
  const cookieSecure = env.COOKIE_SECURE === '1' || (isProduction && env.COOKIE_SECURE !== '0' && (!setupMode || isHttpsOrigin !== false));

  // Host header allow-list (Host Header Injection defence). Loopback names stay allowed for local health probes.
  const normalizeAllowedHost = raw => {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (s.includes('://')) {
      try { return new URL(s).host.toLowerCase(); } catch { return ''; }
    }
    return s.replace(/\/.*$/, '');
  };
  const allowedHosts = new Set(
    (env.ALLOWED_HOSTS || '')
      .split(',')
      .map(normalizeAllowedHost)
      .filter(Boolean)
  );
  if (appOrigin) allowedHosts.add(new URL(appOrigin).host.toLowerCase());

  // Mandatory MFA for privileged roles is always enforced in production. v1.3.1's .env.example shipped
  // REQUIRE_MFA_FOR_PRIVILEGED=0, so an old value must not silently keep production unprotected. Users without
  // MFA are not locked out: they get a restricted session in which they can only enrol. Outside production the
  // variable is an opt-in ("1") for testing.
  const requireMfaForPrivileged = isProduction || env.REQUIRE_MFA_FOR_PRIVILEGED === '1';

  // cPanel account quota (bytes). Read from the env passed to loadConfig, so tests are not affected by the host.
  const quota = Number(env.HOSTING_DISK_QUOTA_BYTES);
  const hostingDiskQuotaBytes = Number.isFinite(quota) && quota > 0 ? quota : null;

  // Test-only simulated filesystem (never honoured outside NODE_ENV=test): keeps upload tests independent of the
  // real disk fill level of the machine running them (a shared hosting partition may be >= 90 % full).
  let simulatedDiskStats = null;
  const simulated = env.SMARTTECH_TEST_DISK_STATS ?? (nodeEnv === 'test' ? process.env.SMARTTECH_TEST_DISK_STATS : undefined);
  if (nodeEnv === 'test' && simulated) {
    try {
      const v = JSON.parse(simulated);
      if (Number(v.totalBytes) > 0 && Number(v.availableBytes) >= 0) simulatedDiskStats = { totalBytes: Number(v.totalBytes), availableBytes: Number(v.availableBytes) };
    } catch { /* ignore malformed test value */ }
  }

  const mysqlPassword = isPlaceholderValue(env.DB_PASSWORD) ? '' : String(env.DB_PASSWORD || '');
  const mysqlConfig = {
    host: String(env.DB_HOST || '127.0.0.1').trim(),
    port: Math.max(1, Math.min(65535, Number(env.DB_PORT) || 3306)),
    database: String(env.DB_NAME || '').trim(),
    user: String(env.DB_USER || '').trim(),
    caFile: String(env.DB_SSL_CA_FILE || '').trim(),
  };
  Object.defineProperty(mysqlConfig, 'password', { value: mysqlPassword, enumerable: false });

  if (!setupMode) {
    for (const [k, v] of [['DB_HOST', mysqlConfig.host], ['DB_NAME', mysqlConfig.database], ['DB_USER', mysqlConfig.user]]) {
      if (!v) throw new Error(`${k} is required for MySQL/MariaDB database`);
      if (isPlaceholderValue(v)) throw new Error(`${k} contains a placeholder; configure MySQL/MariaDB`);
    }
    if (isPlaceholderValue(env.DB_PASSWORD)) {
      throw new Error('DB_PASSWORD contains a placeholder; restore original database password');
    }
    if (isProduction && !mysqlPassword) {
      throw new Error('DB_PASSWORD is required in production mode');
    }
  }

  return {
    nodeEnv,
    isProduction,
    isTest,
    setupMode,
    setupLocked: !setupMode || env.SETUP_LOCKED === '1',
    setupDetails: {
      hasEnvFile: readiness.hasEnvFile,
      placeholderKeys: readiness.placeholderKeys,
      missingKeys: readiness.missingKeys,
      invalidKeys: readiness.invalidKeys,
      hasValidDataKey,
      hasValidAuthSecret,
      hasValidBackupKey,
    },
    dbType,
    mysqlConfig,
    host,
    port,
    appRoot: APP_ROOT,
    mailWindowsReleased: env.MAIL_WINDOWS_RELEASED === '1',
    deploymentRoot: env.APP_ROOT ? path.resolve(env.APP_ROOT) : null,
    repoRoot: (() => {
      const explicitRepo = env.SMARTTECH_REPO || env.GIT_REPO_DIR;
      if (explicitRepo && fs.existsSync(path.join(path.resolve(explicitRepo), '.git'))) {
        return path.resolve(explicitRepo);
      }
      if (env.APP_ROOT) {
        const absAppRoot = path.resolve(env.APP_ROOT);
        if (path.basename(absAppRoot) === 'employees-app') {
          const sibling = path.join(path.dirname(absAppRoot), 'repositories', 'smarttech-pm');
          if (fs.existsSync(path.join(sibling, '.git'))) return sibling;
        }
      }
      return fs.existsSync(path.join(APP_ROOT, '.git')) ? APP_ROOT : null;
    })(),
    sharedDir: sharedDirResolved,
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
    trustCloudflare,
    trustedProxies: new Set(trustedProxies),
    trustedProxyBlockList,
    corsOrigins: new Set(corsOrigins),
    accessTokenTtlSec: Math.max(60, Number(env.ACCESS_TOKEN_TTL_SEC) || 900),
    refreshTokenDays: Math.max(1, Number(env.REFRESH_TOKEN_DAYS) || 14),
    sessionIdleHours: Math.max(1, Number(env.SESSION_IDLE_HOURS) || 24),
    requireMfaForPrivileged,
    // HR and other roles enable 2FA voluntarily (v1.5.0); an account that has 2FA keeps it.
    mfaPrivilegedRoles: new Set(['super_admin', 'admin']),
    restrictedSessionMinutes: 15,
    allowedHosts,
    httpsRedirect: env.HTTPS_REDIRECT !== '0',
    hostingDiskQuotaBytes,
    simulatedDiskStats,
    smtp: loadSmtpConfig(env, { lenient: Boolean(lenientSmtp || allowSetupMode) }),
    mailImapHost: String(env.MAIL_IMAP_HOST || '').trim(),
    mailImapPort: Math.max(1, Math.min(65535, Number(env.MAIL_IMAP_PORT) || 993)),
    mailImapSecurity: ['tls', 'starttls', 'plain'].includes(String(env.MAIL_IMAP_SECURITY || '').trim().toLowerCase())
      ? String(env.MAIL_IMAP_SECURITY).trim().toLowerCase()
      : 'tls',
    mailCa: (() => {
      const caPath = stripWrappingQuotes(env.MAIL_CA_FILE || env.SMTP_CA_FILE || '');
      if (!caPath) return '';
      try { return fs.readFileSync(path.resolve(caPath), 'utf8'); } catch { return ''; }
    })(),
    integrations: loadIntegrationsConfig(env, { nodeEnv, appOrigin }),
    webPush: (() => {
      const wp = {
        publicKey: isPlaceholderValue(env.VAPID_PUBLIC_KEY) ? '' : String(env.VAPID_PUBLIC_KEY || '').trim(),
        subject: String(env.VAPID_SUBJECT || '').trim(),
      };
      const priv = isPlaceholderValue(env.VAPID_PRIVATE_KEY) ? '' : String(env.VAPID_PRIVATE_KEY || '').trim();
      Object.defineProperty(wp, 'privateKey', { value: priv, enumerable: false });
      return wp;
    })(),
    backupRetentionDaily: Math.max(4, Number(env.BACKUP_RETENTION_DAILY) || 28),
    backupRetentionWeeklyDays: Math.max(28, Number(env.BACKUP_RETENTION_WEEKLY_DAYS) || 28),
    backupRetentionWeeklyCount: Math.max(4, Number(env.BACKUP_RETENTION_WEEKLY_COUNT) || 4),
    backupRetentionPreUpdate: Math.max(2, Number(env.BACKUP_RETENTION_PRE_UPDATE) || 4),
    backupRetentionManual: Math.max(4, Number(env.BACKUP_RETENTION_MANUAL) || 14),
    updateHmacSecret: env.UPDATE_HMAC_SECRET ? parseKeyMaterial(env.UPDATE_HMAC_SECRET, 'UPDATE_HMAC_SECRET') : null,
    adminEmail: (env.ADMIN_EMAIL || 'admin@smarttech.local').trim().toLowerCase(),
    adminPassword: isPlaceholderValue(env.ADMIN_PASSWORD) ? '' : (env.ADMIN_PASSWORD || ''),
    demoMode: process.argv.includes('--demo'),
  };
}
