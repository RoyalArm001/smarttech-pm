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
  for (const dir of [path.join(root, 'tmp'), ...['data', 'backups', 'uploads', 'documents', 'logs'].map(d => path.join(shared, d))]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // active.json is written only by the verified deployment worker. shared/active.json records the last
  // pointer that passed the HTTPS health check, so a lost or corrupted root pointer does not take the site down.
  const loadValidPointer = file => {
    if (!fs.existsSync(file)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || !/^[a-f0-9-]{36}$/.test(parsed.current)) return { invalid: true };
      if (!fs.existsSync(path.join(root, 'releases', parsed.current, 'server.mjs'))) return { missingFiles: true, current: parsed.current };
      return parsed;
    } catch {
      return { invalid: true };
    }
  };
  const rootPointerPath = path.join(root, 'active.json');
  const mirrorPointerPath = path.join(shared, 'active.json');
  let active = loadValidPointer(rootPointerPath);
  if (!active || active.invalid || active.missingFiles) {
    const mirror = loadValidPointer(mirrorPointerPath);
    if (mirror && !mirror.invalid && !mirror.missingFiles) {
      console.error('WARNING: Missing or damaged active.json; starting the last healthy release from shared/active.json. Run scripts/recover.sh to restore the pointer.');
      active = mirror;
    } else if (!active) {
      throw new Error('Missing active.json; run scripts/doctor.sh, then scripts/recover.sh to restore a verified release');
    } else if (active.missingFiles) {
      throw new Error('Active release files are missing; run scripts/doctor.sh and scripts/recover.sh');
    } else {
      throw new Error('Invalid active release pointer; run scripts/doctor.sh and scripts/recover.sh');
    }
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
