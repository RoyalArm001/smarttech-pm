import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifest } from '../lib/operations.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
if ([json('package.json').version, json('package-lock.json').packages[''].version].some(v => v !== manifest.version)) {
  throw new Error('Version mismatch between package.json, package-lock.json and version.json');
}

const filesToCheck = [
  'app.js',
  'server.mjs',
  ...['lib', 'scripts', 'src']
    .flatMap(dir => fs.readdirSync(path.join(root, dir)).filter(f => f.endsWith('.mjs')).map(f => `${dir}/${f}`)),
  'public/i18n.js',
  'public/countries-flags.js',
  'public/matrix.js',
  'public/qr.js',
  'public/sw.js',
  'public/integrations.js',
  'public/info.js',
  'public/support.js',
  'public/employee-monitoring.js',
  'public/system-admin.js',
  'public/app.js',
  'public/maintenance.js',
];

for (const name of filesToCheck) {
  execFileSync(process.execPath, ['--check', path.join(root, name)]);
}

// Copy public/ byte-for-byte into dist/public/ so lib/recovery.mjs verifyInstalled() matches signed release files.
// Runtime version/build stamping for manifest.webmanifest, sw.js, and index.html is applied dynamically by src/http.mjs.
const dest = path.join(root, 'dist', 'public');
fs.mkdirSync(dest, { recursive: true });
fs.cpSync(path.join(root, 'public'), dest, { recursive: true });

for (const file of ['index.html', 'i18n.js', 'countries-flags.js', 'matrix.js', 'qr.js', 'sw.js', 'manifest.webmanifest', 'app.js', 'app.css', 'logo.svg', 'avatar-male.svg', 'avatar-female.svg', 'avatar-neutral.svg', 'screenshot-wide.png', 'screenshot-narrow.png']) {
  if (!fs.statSync(path.join(dest, file)).size) throw new Error(`Missing web asset: ${file}`);
}
console.log('Backend checked and production web assets built.');
