import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { stable, compare } from './operations.mjs';

export const assetName = 'smarttech-pm.json';
const baseRequired = [
  'app.js',
  'server.mjs',
  'package.json',
  'package-lock.json',
  'version.json',
  'public/index.html',
  'public/app.js',
  'public/app.css',
  'public/logo.svg',
  'scripts/build.mjs',
  'scripts/migrate.mjs',
  'scripts/backup.mjs',
  'scripts/verify-backup.mjs',
  'lib/schema.mjs',
  'lib/operations.mjs',
  'src/app.mjs',
  'src/config.mjs',
  'src/db.mjs',
  'src/migrate.mjs',
  'src/routes.mjs',
];
const required = [
  ...baseRequired,
  'lib/maintenance.mjs',
  'public/maintenance.js',
  'scripts/cleanup.mjs',
  'scripts/setup-access.mjs',
  'scripts/migrate-sqlite-to-mysql.mjs',
  'src/backup.mjs',
  'src/sqlite-backup.mjs',
  'src/setup.mjs',
  'src/mysql-wire.mjs',
  'src/mysql-probe.mjs',
  'src/mysql-db.mjs',
  'src/mysql-worker.mjs',
  'src/mysql-schema.mjs',
  'src/mysql-migrate.mjs',
  'src/storage.mjs',
  'src/storage-routes.mjs',
  'src/discussion-routes.mjs',
  'src/web-push.mjs',
  'src/countries.mjs',
  'src/welcome-email.mjs',
  'public/info.js',
  'public/system-admin.js',
  'public/countries-flags.js',
  'public/avatar-male.svg',
  'public/avatar-female.svg',
  'public/avatar-neutral.svg',
];

const allowed = name =>
  required.includes(name)
  || /^(lib|scripts|src)\/[a-z][a-z0-9-]*\.mjs$/.test(name)
  || /^migrations\/\d+_[a-zA-Z0-9_]+\.sql$/.test(name)
  || /^deploy\/[a-zA-Z0-9._-]+$/.test(name)
  || /^public\/[a-zA-Z0-9_-]+\.(js|css|png|svg|ico|webmanifest)$/.test(name);

export function pack(root) {
  const names = new Set(required);
  for (const dir of ['lib', 'scripts', 'src', 'migrations', 'deploy', 'public']) {
    const dirPath = path.join(root, dir);
    if (!fs.existsSync(dirPath)) continue;
    for (const file of fs.readdirSync(dirPath)) {
      const name = `${dir}/${file}`;
      if (allowed(name)) names.add(name);
    }
  }
  const files = Object.fromEntries(
    [...names].sort().map(name => [name, fs.readFileSync(path.join(root, name)).toString('base64')])
  );
  return Buffer.from(JSON.stringify({ format: 1, files }));
}

export function inspect(bytes, release, { requireCurrentManifest = true } = {}) {
  if (!/^sha256:[a-f0-9]{64}$/.test(release.digest) || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== release.digest) {
    throw new Error('Release SHA-256 mismatch');
  }
  const bundle = JSON.parse(bytes);
  const expectedFiles = requireCurrentManifest ? required : baseRequired;
  if (bundle.format !== 1 || !bundle.files || expectedFiles.some(name => !Object.hasOwn(bundle.files, name))) {
    throw new Error('Incomplete release');
  }
  const entryAllowed = name =>
    allowed(name)
    || (!requireCurrentManifest && (name === 'public/robots.txt' || name === 'public/.well-known/security.txt'));
  const files = new Map();
  for (const [name, data] of Object.entries(bundle.files)) {
    if (!entryAllowed(name) || typeof data !== 'string') throw new Error('Invalid release file');
    files.set(name, Buffer.from(data, 'base64'));
  }
  const meta = JSON.parse(files.get('version.json'));
  const pkg = JSON.parse(files.get('package.json'));
  const lock = JSON.parse(files.get('package-lock.json'));
  if (
    !stable.test(meta.version)
    || meta.version !== release.version
    || meta.version !== pkg.version
    || pkg.name !== 'smarttech-pm'
    || lock.packages?.['']?.version !== meta.version
  ) {
    throw new Error('Release version mismatch');
  }
  const minimum = /^>=(\d+)\.(\d+)(?:\.(\d+))?$/.exec(pkg.engines?.node || '');
  if (!minimum || compare(process.versions.node, [minimum[1], minimum[2], minimum[3] || '0'].join('.')) < 0) {
    throw new Error('Incompatible Node.js version');
  }
  if (lock.lockfileVersion !== 3 || JSON.stringify(pkg.dependencies || {}) !== JSON.stringify(lock.packages[''].dependencies || {})) {
    throw new Error('Release dependencies are not locked');
  }
  for (const plat of ['android', 'ios']) {
    const pol = meta.mobile?.[plat];
    if (pol && (!stable.test(pol.latest || '') || !stable.test(pol.minimum || '') || compare(pol.minimum, pol.latest) > 0)) {
      throw new Error('Invalid mobile policy metadata');
    }
  }
  const fields = ['min', 'target', 'max'].map(k => meta.schema?.[k]);
  if (!fields.every(n => Number.isSafeInteger(n) && n > 0) || fields[0] > fields[1] || fields[1] > fields[2]) {
    throw new Error('Invalid schema compatibility range');
  }
  return { meta, files };
}

/**
 * Verifies every locked production dependency declared by a staged release is physically present
 * inside `<dir>/node_modules` and consistent with `package-lock.json` before activation.
 */
export function verifyInstalledDependencies(dir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  const deps = pkg.dependencies || {};
  if (JSON.stringify(deps) !== JSON.stringify(lock.packages?.['']?.dependencies || {})) {
    throw new Error('Staged release dependencies do not match package-lock.json');
  }
  for (const depName of Object.keys(deps)) {
    const depPkgFile = path.join(dir, 'node_modules', ...depName.split('/'), 'package.json');
    if (!fs.existsSync(depPkgFile)) {
      throw new Error(`Missing production dependency in staged release: ${depName}`);
    }
    const installed = JSON.parse(fs.readFileSync(depPkgFile, 'utf8'));
    const locked = lock.packages?.[`node_modules/${depName}`];
    if (locked?.version && installed.version !== locked.version) {
      throw new Error(`Dependency version mismatch for ${depName}: expected ${locked.version}, got ${installed.version}`);
    }
  }
  return true;
}

export function githubSource(repo, token = '') {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error('Configure valid GitHub repository (owner/name) in worker.env');
  }
  const cleanToken = typeof token === 'string' && token.trim() && !token.includes('REPLACE_WITH')
    ? token.trim()
    : '';
  const base = 'https://api.github.com/repos/' + repo;
  async function request(route, accept) {
    const headers = { Accept: accept, 'User-Agent': 'SmartTechPM-Deployment' };
    if (cleanToken) headers.Authorization = 'Bearer ' + cleanToken;
    const res = await fetch(base + route, {
      headers,
      signal: AbortSignal.timeout(45000),
    });
    if (!res.ok) {
      const hint = !cleanToken && (res.status === 401 || res.status === 403 || res.status === 404)
        ? ' (configure GITHUB_TOKEN in shared/worker.env for private repositories or rate limits)'
        : '';
      throw new Error('GitHub returned HTTP ' + res.status + hint);
    }
    return res;
  }
  async function published(route) {
      const r = await (await request(route, 'application/vnd.github+json')).json();
      const v = r.tag_name?.slice(1);
      const asset = r.assets?.find(a => a.name === assetName && a.state === 'uploaded');
      if (
        r.draft
        || r.prerelease
        || r.tag_name !== 'v' + v
        || !stable.test(v)
        || !asset
        || !Number.isSafeInteger(asset.id)
        || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)
        || asset.size > 16 * 1024 * 1024
      ) {
        throw new Error('No approved stable release with a verified deployment asset');
      }
      return { version: v, published: r.published_at, notes: (r.body || '').slice(0, 16000), asset: asset.id, digest: asset.digest };
  }
  return {
    latest: () => published('/releases/latest'),
    async byVersion(version) {
      if (!stable.test(version)) throw new Error('Invalid stable version');
      const result = await published('/releases/tags/v' + version);
      if (result.version !== version) throw new Error('Release tag mismatch');
      return result;
    },
    async download(release) {
      return Buffer.from(await (await request('/releases/assets/' + release.asset, 'application/octet-stream')).arrayBuffer());
    },
  };
}
