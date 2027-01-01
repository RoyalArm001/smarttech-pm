import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertValidReleaseVersion, manifest, toTechnicalVersion } from '../lib/operations.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
assertValidReleaseVersion(manifest.version, { requireV2Policy: true });
const expectedPkgVersion = toTechnicalVersion(manifest.version);
const pkgVer = json('package.json').version;
const lockVer = json('package-lock.json').version;
const lockRootVer = json('package-lock.json').packages[''].version;
if ((pkgVer !== expectedPkgVersion && pkgVer !== manifest.version) || lockVer !== pkgVer || lockRootVer !== pkgVer) {
  throw new Error(`Version mismatch between package.json/package-lock.json (expected ${expectedPkgVersion}) and version.json (${manifest.version})`);
}

function walkFiles(baseDir, relPrefix, extFilter = null) {
  const out = [];
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkFiles(path.join(baseDir, entry.name), rel, extFilter));
    else if (entry.isFile() && (!extFilter || extFilter(entry.name))) out.push(rel);
  }
  return out;
}

const publicJsToCheck = walkFiles(path.join(root, 'public'), 'public', n => n.endsWith('.js') && !/^pdfjs(?:-worker)?\.js$/.test(n));

const filesToCheck = [
  'app.js',
  'server.mjs',
  ...['lib', 'scripts', 'src'].flatMap(dir => walkFiles(path.join(root, dir), dir, n => n.endsWith('.mjs'))),
  ...publicJsToCheck,
];

for (const name of filesToCheck) {
  execFileSync(process.execPath, ['--check', path.join(root, name)]);
}

// Copy public/ assets byte-for-byte into flat dist/public/ so lib/recovery.mjs verifyInstalled() matches signed release files.
// Runtime version/build stamping for manifest.webmanifest, sw.js, and index.html is applied dynamically by src/core/http.mjs.
const dest = path.join(root, 'dist', 'public');
fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });
for (const rel of walkFiles(path.join(root, 'public'), 'public')) {
  const srcFile = path.join(root, rel);
  const dstFile = path.join(dest, path.basename(rel));
  fs.copyFileSync(srcFile, dstFile);
}

for (const file of ['index.html', 'i18n.js', 'countries-flags.js', 'matrix.js', 'qr.js', 'sw.js', 'manifest.webmanifest', 'app.js', 'app.css', 'logo.svg', 'avatar-male.svg', 'avatar-female.svg', 'avatar-neutral.svg', 'screenshot-wide.png', 'screenshot-narrow.png']) {
  if (!fs.statSync(path.join(dest, file)).size) throw new Error(`Missing web asset: ${file}`);
}
console.log('Backend checked and production web assets built.');
