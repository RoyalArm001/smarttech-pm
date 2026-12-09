// Stable CommonJS startup file for cPanel Application Manager and CloudLinux Node.js Selector (Passenger).
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let entry = path.join(__dirname, 'server.mjs');
if (fs.existsSync(path.join(__dirname, 'shared')) || !fs.existsSync(entry)) {
  const root = __dirname;
  const shared = path.join(root, 'shared');
  const envFile = path.join(shared, '.env');
  if (!fs.existsSync(envFile)) {
    throw new Error(`Missing shared environment file: ${envFile}`);
  }
  // The account-private file is authoritative for application settings, even if Selector retained old values.
  const config = require('node:util').parseEnv(fs.readFileSync(envFile, 'utf8'));
  if (config.DB_PATH && !path.isAbsolute(config.DB_PATH)) throw new Error('Use an absolute DB_PATH in shared/.env');
  const envKeyPattern = /^(APP_|API_|DB_|SMARTTECH_|BACKUP|UPLOAD|LOGS_|ADMIN_|AUTH_|ACCESS_|SESSION_|JWT_|REFRESH_|DATA_|COOKIE_|TRUST|CORS_|ALLOWED_|HTTPS_|REQUIRE_|SMTP_|UPDATE_|HOSTING_|ANDROID_|IOS_|SUPER_)/;
  for (const key of Object.keys(process.env)) {
    if (envKeyPattern.test(key) && !key.startsWith('SMARTTECH_TEST_') && !/^SMARTTECH_(ROOT|REPO|DOCROOT)$/.test(key) && !(key in config)) {
      delete process.env[key];
    }
  }
  for (const [key,value] of Object.entries(config)) {
    if (envKeyPattern.test(key)) process.env[key] = value;
  }
  if (!fs.existsSync(path.join(root,'active.json'))) throw new Error('Missing active.json; run doctor.sh and recover an authenticated release');
  const active = JSON.parse(fs.readFileSync(path.join(root, 'active.json'), 'utf8'));
  if (!/^[a-f0-9-]{36}$/.test(active.current)) {
    throw new Error('Invalid active release pointer');
  }
  Object.assign(process.env, {
    NODE_ENV: 'production',
    APP_ROOT: root,
    SHARED_DIR: shared,
    DB_PATH: config.DB_PATH || path.join(shared, 'data', 'smarttech.db'),
    RELEASE_INSTANCE: active.current,
  });
  if (!fs.existsSync(process.env.DB_PATH)) throw new Error('Configured production database is missing; verify DB_PATH before restart');
  entry = path.join(root, 'releases', active.current, 'server.mjs');
}
if (typeof PhusionPassenger !== 'undefined') PhusionPassenger.configure({ autoInstall: false });
import(pathToFileURL(entry).href).catch(error => {
  console.error(error.message);
  process.exit(1);
});
