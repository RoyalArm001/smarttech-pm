// Stable CommonJS startup file for both Passenger integrations.
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

let entry = path.join(__dirname, 'server.mjs');
if (!fs.existsSync(entry)) {
  const root = __dirname;
  const shared = path.join(root, 'shared');
  process.loadEnvFile(path.join(shared, '.env'));
  const active = JSON.parse(fs.readFileSync(path.join(root, 'active.json')));
  if (!/^[a-f0-9-]{36}$/.test(active.current)) throw new Error('Invalid active release');
  Object.assign(process.env, {NODE_ENV:'production', APP_ROOT:root, SHARED_DIR:shared,
    DB_PATH:path.join(shared,'data','smarttech.db'), RELEASE_INSTANCE:active.current});
  entry = path.join(root, 'releases', active.current, 'server.mjs');
}
if (typeof PhusionPassenger !== 'undefined') PhusionPassenger.configure({autoInstall:false});
import(pathToFileURL(entry).href).catch(error => { console.error(error.message); process.exit(1); });
