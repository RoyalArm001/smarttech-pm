// Imported FIRST by every test file. Tests must never touch production data or depend on the host.
//
// On cPanel the shell often has the production environment loaded (`set -a; source shared/.env`), and
// Passenger/nodevenv may export NODE_ENV, DB_PATH, APP_URL, keys … Child servers and workers started by the
// tests inherit process.env, so without this module a test server could open the REAL employee database.
// Here every application setting is removed from process.env before any test code runs; each test passes
// its own temporary paths and keys explicitly.
//
// It also pins a healthy simulated disk (test-only, honoured by src/config.mjs only when NODE_ENV=test), so
// that upload tests do not fail on a shared hosting server whose filesystem is >= 90 % full.
export const TEST_MYSQL_ADMIN = {
  host: process.env.TEST_MYSQL_HOST || process.env.MYSQL_HOST || '127.0.0.1',
  port: Number(process.env.TEST_MYSQL_PORT || process.env.MYSQL_PORT || (process.platform === 'win32' ? 3307 : 3306)),
  user: process.env.TEST_MYSQL_USER || 'root',
  password: process.env.TEST_MYSQL_PASSWORD ?? process.env.MYSQL_ROOT_PASSWORD ?? (process.platform === 'win32' ? 'rootpass' : ''),
};

const EXACT = new Set([
  'NODE_ENV', 'HOST', 'PORT', 'APP_URL', 'API_URL', 'APP_ROOT', 'SHARED_DIR', 'SMARTTECH_DATA_DIR',
  'SMARTTECH_ROOT', 'SMARTTECH_REPO', 'SMARTTECH_DOCROOT', 'RELEASE_INSTANCE',
  'DB_TYPE', 'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_SSL_CA_FILE', 'DB_PATH',
  'SETUP_COMPLETED', 'SETUP_LOCKED',
  'BACKUP_DIR', 'BACKUPS_DIR', 'UPLOAD_DIR', 'UPLOADS_DIR', 'LOGS_DIR', 'ALLOW_IN_APP_STORAGE',
  'DATA_ENCRYPTION_KEY', 'AUTH_TOKEN_SECRET', 'BACKUP_ENCRYPTION_KEY', 'JWT_SECRET', 'SESSION_SECRET',
  'UPDATE_HMAC_SECRET', 'GITHUB_TOKEN', 'GITHUB_REPOSITORY',
  'ADMIN_EMAIL', 'ADMIN_PASSWORD', 'SUPER_ADMIN_ID',
  'TRUST_PROXY', 'TRUSTED_PROXIES', 'COOKIE_SECURE', 'CORS_ORIGINS', 'ALLOWED_HOSTS', 'HTTPS_REDIRECT',
  'REQUIRE_MFA_FOR_PRIVILEGED', 'ACCESS_TOKEN_TTL_SEC', 'REFRESH_TOKEN_DAYS', 'SESSION_IDLE_HOURS',
  'HOSTING_DISK_QUOTA_BYTES', 'ANDROID_STORE_URL', 'IOS_STORE_URL',
]);
const PREFIXES = ['SMTP_', 'MAIL_IMAP_', 'BACKUP_RETENTION_', 'NEXTCLOUD_', 'GOOGLE_'];

export const removedEnv = [];
for (const name of Object.keys(process.env)) {
  if (EXACT.has(name) || PREFIXES.some(p => name.startsWith(p))) {
    removedEnv.push(name);
    delete process.env[name];
  }
}

export const HEALTHY_TEST_DISK = { totalBytes: 100 * 1024 ** 3, availableBytes: 80 * 1024 ** 3 };
process.env.SMARTTECH_TEST_DISK_STATS = JSON.stringify(HEALTHY_TEST_DISK);
process.env.SMARTTECH_UPDATE_COUNTDOWN_MS = '0';
