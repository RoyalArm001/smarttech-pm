import fs from 'node:fs';
import { createHash } from 'node:crypto';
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
  'public/matrix.js',
  'public/qr.js',
  'public/sw.js',
  'public/integrations.js',
  'public/info.js',
  'public/app.js',
  'public/maintenance.js',
];

for (const name of filesToCheck) {
  execFileSync(process.execPath, ['--check', path.join(root, name)]);
}

const dest = path.join(root, 'dist', 'public');
fs.mkdirSync(dest, { recursive: true });
fs.cpSync(path.join(root, 'public'), dest, { recursive: true });

// Keep dist/public/manifest.webmanifest and dist/public/sw.js synchronized with version.json on every build.
const manifestPath = path.join(dest, 'manifest.webmanifest');
const manifestJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifestJson.version = manifest.version;
manifestJson.version_name = `v${manifest.version}`;
fs.writeFileSync(manifestPath, JSON.stringify(manifestJson, null, 2) + '\n');

const buildHash = createHash('sha256').update(manifest.version);
for (const name of ['index.html', 'app.js', 'integrations.js', 'info.js', 'app.css', 'i18n.js', 'maintenance.js', 'matrix.js', 'qr.js', 'sw.js', 'manifest.webmanifest', 'logo.svg']) {
  const f = path.join(root, 'public', name);
  if (fs.existsSync(f)) buildHash.update(fs.readFileSync(f));
}
const webBuildId = buildHash.digest('hex').slice(0, 24);
const swPath = path.join(dest, 'sw.js');
fs.writeFileSync(
  swPath,
  fs.readFileSync(swPath, 'utf8')
    .replaceAll('__APP_VERSION__', manifest.version)
    .replaceAll('__APP_BUILD__', webBuildId)
);

for (const file of ['index.html', 'i18n.js', 'matrix.js', 'qr.js', 'sw.js', 'manifest.webmanifest', 'app.js', 'app.css', 'logo.svg']) {
  if (!fs.statSync(path.join(dest, file)).size) throw new Error(`Missing web asset: ${file}`);
}
console.log('Backend checked and production web assets built.');
