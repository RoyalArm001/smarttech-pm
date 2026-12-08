// Stable CommonJS startup file for cPanel Application Manager and CloudLinux Node.js Selector (Passenger).
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let entry = path.join(__dirname, 'server.mjs');
if (!fs.existsSync(entry)) {
  const root = __dirname;
  const shared = path.join(root, 'shared');
  const envFile = path.join(shared, '.env');
  if (!fs.existsSync(envFile)) {
    throw new Error(`Missing shared environment file: ${envFile}`);
  }
  process.loadEnvFile(envFile);
  const active = JSON.parse(fs.readFileSync(path.join(root, 'active.json'), 'utf8'));
  if (!/^[a-f0-9-]{36}$/.test(active.current)) {
    throw new Error('Invalid active release pointer');
  }
  Object.assign(process.env, {
    NODE_ENV: 'production',
    APP_ROOT: root,
    SHARED_DIR: shared,
    DB_PATH: process.env.DB_PATH || path.join(shared, 'data', 'smarttech.db'),
    RELEASE_INSTANCE: active.current,
  });
  entry = path.join(root, 'releases', active.current, 'server.mjs');
}
if (typeof PhusionPassenger !== 'undefined') PhusionPassenger.configure({ autoInstall: false });
import(pathToFileURL(entry).href).catch(error => {
  console.error(error.message);
  process.exit(1);
});
