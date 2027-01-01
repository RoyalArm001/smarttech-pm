import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { stable, compare, isSupportedReleaseVersion, toTechnicalVersion } from './operations.mjs';
import { networkFailure } from './update-errors.mjs';

export const assetName = 'smarttech-pm.json';
export const maxAssetBytes = 64 * 1024 * 1024;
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
  'lib/versioning.mjs',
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
  'public/mcp-admin.js',
  'public/work-time-admin.js',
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

function collectSrcFiles(root) {
  const srcRoot = path.join(root, 'src');
  const map = new Map();
  let hasNested = false;
  if (!fs.existsSync(srcRoot)) return { map, hasNested };
  for (const entry of fs.readdirSync(srcRoot, { withFileTypes: true })) {
    if (entry.isFile() && /^[a-z][a-z0-9-]*\.mjs$/.test(entry.name)) {
      map.set(`src/${entry.name}`, { diskPath: path.join(srcRoot, entry.name), nested: false });
    } else if (entry.isDirectory() && /^[a-z][a-z0-9-]*$/.test(entry.name)) {
      const subDir = path.join(srcRoot, entry.name);
      for (const sub of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (sub.isFile() && /^[a-z][a-z0-9-]*\.mjs$/.test(sub.name)) {
          hasNested = true;
          map.set(`src/${sub.name}`, { diskPath: path.join(subDir, sub.name), nested: true });
        }
      }
    }
  }
  return { map, hasNested };
}

function flattenSrcImports(name, raw, { isNestedSrc, hasNestedSrc }) {
  if (!hasNestedSrc) return raw;
  if (isNestedSrc) {
    let txt = raw.toString('utf8');
    txt = txt.replace(/(from\s+['"]|import\s*\(\s*['"])\.\.\/(?!lib\/)[a-z][a-z0-9-]*\/([a-z][a-z0-9-]*\.mjs)(['"])/g, '$1./$2$3');
    txt = txt.replace(/(from\s+['"]|import\s*\(\s*['"])\.\.\/\.\.\/lib\//g, '$1../lib/');
    return Buffer.from(txt, 'utf8');
  }
  if (name === 'server.mjs' || ((name.startsWith('lib/') || name.startsWith('scripts/')) && name.endsWith('.mjs'))) {
    let txt = raw.toString('utf8');
    txt = txt.replace(/((?:from\s+|import\s*\(\s*)['"](?:\.\.\/|\.\/)+)src\/[a-z][a-z0-9-]*\/([a-z][a-z0-9-]*\.mjs)(['"])/g, '$1src/$2$3');
    return Buffer.from(txt, 'utf8');
  }
  return raw;
}

function collectPublicFiles(root) {
  const pubRoot = path.join(root, 'public');
  const map = new Map();
  if (!fs.existsSync(pubRoot)) return map;
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (/^[a-z][a-z0-9-]*$/.test(entry.name)) walk(full);
      } else if (entry.isFile()) {
        const canonical = `public/${entry.name}`;
        if (allowed(canonical)) map.set(canonical, full);
      }
    }
  };
  walk(pubRoot);
  return map;
}

export function pack(root) {
  const names = new Set(required);
  const { map: srcMap, hasNested: hasNestedSrc } = collectSrcFiles(root);
  const pubMap = collectPublicFiles(root);
  for (const name of srcMap.keys()) {
    if (allowed(name)) names.add(name);
  }
  for (const name of pubMap.keys()) {
    if (allowed(name)) names.add(name);
  }
  for (const dir of ['lib', 'scripts', 'migrations', 'deploy']) {
    const dirPath = path.join(root, dir);
    if (!fs.existsSync(dirPath)) continue;
    for (const file of fs.readdirSync(dirPath)) {
      const name = `${dir}/${file}`;
      if (allowed(name)) names.add(name);
    }
  }
  const files = Object.fromEntries(
    [...names].sort().map(name => {
      const srcEntry = srcMap.get(name);
      const diskPath = srcEntry ? srcEntry.diskPath : (pubMap.get(name) || path.join(root, name));
      const raw = fs.readFileSync(diskPath);
      const content = flattenSrcImports(name, raw, { isNestedSrc: Boolean(srcEntry?.nested), hasNestedSrc });
      return [name, content.toString('base64')];
    })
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
  const expectedTechnical = stable.test(meta.version) ? toTechnicalVersion(meta.version) : null;
  const pkgMatches = Boolean(
    expectedTechnical
    && (pkg.version === expectedTechnical || (meta.version !== expectedTechnical && pkg.version === meta.version))
  );
  if (
    !stable.test(meta.version)
    || !isSupportedReleaseVersion(meta.version)
    || meta.version !== release.version
    || !pkgMatches
    || pkg.name !== 'smarttech-pm'
    || lock.packages?.['']?.version !== pkg.version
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

export function githubSource(repo, token = '', { fetchImpl = globalThis.fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error('Configure valid GitHub repository (owner/name) in worker.env');
  }
  const cleanToken = typeof token === 'string' && token.trim() && !token.includes('REPLACE_WITH')
    ? token.trim()
    : '';
  const base = 'https://api.github.com/repos/' + repo;
  async function request(route, accept, format) {
    const headers = { Accept: accept, 'User-Agent': 'SmartTechPM-Deployment' };
    if (cleanToken) headers.Authorization = 'Bearer ' + cleanToken;
    const signal = AbortSignal.timeout(45000);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetchImpl(base + route, { headers, signal });
        if (!res.ok) {
          await res.body?.cancel();
          const retryAfter = res.headers?.get('retry-after');
          const rateLimited = res.status === 403 && res.headers?.get('x-ratelimit-remaining') === '0';
          const retryAfterMs = retryAfter
            ? Math.max(0, /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now())
            : rateLimited ? Math.max(6000, Number(res.headers?.get('x-ratelimit-reset') || 0) * 1000 - Date.now()) : 0;
          const hint = !cleanToken && (res.status === 401 || res.status === 403 || res.status === 404)
            ? ' (configure GITHUB_TOKEN in shared/worker.env for private repositories or rate limits)'
            : '';
          throw Object.assign(new Error('GitHub returned HTTP ' + res.status + hint), {
            code: 'GITHUB_HTTP_' + res.status,
            retryable: rateLimited || [408, 429, 500, 502, 503, 504].includes(res.status),
            retryAfterMs,
          });
        }
        // Body reads are part of the attempt; a reset during asset transfer is retryable too.
        return format === 'json' ? await res.json() : Buffer.from(await res.arrayBuffer());
      } catch (error) {
        const network = networkFailure(error);
        const retryable = error.retryable === true || network.retryable;
        // A longer server-requested cooldown is left to the next scheduled run.
        const delay = Math.max(attempt * 1000, error.retryAfterMs || 0);
        if (retryable && attempt < 3 && !signal.aborted && delay <= 5000) {
          await sleep(delay);
          if (!signal.aborted) continue;
        }
        const detail = /^GITHUB_HTTP_\d+$/.test(error.code || '') ? error.message
          : `GitHub request failed (${network.codes.join(', ') || 'NETWORK_ERROR'})`;
        throw Object.assign(new Error(`${detail}; attempts=${attempt}`), {
          phase: 'downloading', retryable, code: error.code || network.codes[0] || 'NETWORK_ERROR',
        });
      }
    }
  }
  function parseVerifiedRelease(r) {
    const v = r?.tag_name?.slice(1);
    const asset = r?.assets?.find(a => a.name === assetName && a.state === 'uploaded');
    if (
      !r
      || r.draft
      || r.prerelease
      || r.tag_name !== 'v' + v
      || !stable.test(v)
      || !isSupportedReleaseVersion(v)
      || !asset
      || !Number.isSafeInteger(asset.id)
      || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)
      || asset.size > maxAssetBytes
    ) {
      return null;
    }
    return { version: v, published: r.published_at, notes: (r.body || '').slice(0, 16000), asset: asset.id, digest: asset.digest };
  }
  async function published(route) {
    const parsed = parseVerifiedRelease(await request(route, 'application/vnd.github+json', 'json'));
    if (!parsed) throw new Error('No approved stable release with a verified deployment asset');
    return parsed;
  }
  return {
    async latest() {
      const r = await request('/releases/latest', 'application/vnd.github+json', 'json');
      const parsed = parseVerifiedRelease(r);
      if (parsed) return parsed;
      // Fail closed if GitHub /releases/latest points to a PM v* tag whose asset or digest is invalid.
      if (typeof r?.tag_name === 'string' && /^v\d/.test(r.tag_name)) {
        throw new Error('No approved stable release with a verified deployment asset');
      }
      // Otherwise scan recent releases so a companion-app tag never shadows SmartTech PM updates.
      const list = await request('/releases?per_page=15', 'application/vnd.github+json', 'json');
      const candidates = Array.isArray(list) ? list.map(parseVerifiedRelease).filter(Boolean) : [];
      if (!candidates.length) {
        throw new Error('No approved stable release with a verified deployment asset');
      }
      candidates.sort((a, b) => compare(b.version, a.version));
      return candidates[0];
    },
    async byVersion(version) {
      if (!stable.test(version)) throw new Error('Invalid stable version');
      const result = await published('/releases/tags/v' + version);
      if (result.version !== version) throw new Error('Release tag mismatch');
      return result;
    },
    async download(release) {
      return request('/releases/assets/' + release.asset, 'application/octet-stream', 'bytes');
    },
  };
}
