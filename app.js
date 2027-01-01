// Stable CommonJS startup file for cPanel Application Manager and CloudLinux Node.js Selector (Passenger).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

function compareSemver(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return Math.sign((pa[i] || 0) - (pb[i] || 0));
  }
  return 0;
}

function isUsableSecret(val) {
  const s = String(val || '').trim();
  if (!s || /^(EXISTING_|REPLACE_|CHANGE_ME|YOUR_)/i.test(s)) return false;
  if (/^[0-9a-fA-F]{64,}$/.test(s) && s.length % 2 === 0) return true;
  if (/^[A-Za-z0-9+/_-]{43,}={0,2}$/.test(s)) {
    const buf = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (buf.length >= 32) return true;
  }
  return Buffer.byteLength(s, 'utf8') >= 32;
}

function detectSetupNeeded(envExists, config) {
  if (!envExists) return true;
  if (/^(EXISTING_|REPLACE_|CHANGE_ME|YOUR_)/i.test(String(config.ADMIN_PASSWORD || '').trim())) return true;
  if (!isUsableSecret(config.DATA_ENCRYPTION_KEY || config.SESSION_SECRET)) return true;
  if (!isUsableSecret(config.AUTH_TOKEN_SECRET || config.JWT_SECRET)) return true;
  if (!isUsableSecret(config.BACKUP_ENCRYPTION_KEY)) return true;
  if (!String(config.APP_URL || '').trim()) return true;
  if (String(config.DB_TYPE || 'mysql').trim().toLowerCase() !== 'mysql') return true;
  for (const k of ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) {
    const v = String(config[k] || '').trim();
    if (!v || /^(EXISTING_|REPLACE_|CHANGE_ME|YOUR_)/i.test(v)) return true;
  }
  return false;
}

function writeAtomic(file, text) {
  const tmp = `${file}.${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function verifyReleaseCandidate(root, shared, id, schemaVer, { allowLegacyWithoutReceipt = false, allowMinimalEntry = false } = {}) {
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const semverRe = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})(?:\.(0|[1-9]\d{0,7}))?$/;
  if (!uuidRe.test(String(id || ''))) return null;
  const releasesDir = path.join(root, 'releases');
  const dir = path.join(releasesDir, id);
  if (!fs.existsSync(dir)) return null;
  try {
    if (fs.realpathSync(dir) !== path.join(fs.realpathSync(releasesDir), id)) return null;
    const srvFile = path.join(dir, 'server.mjs');
    if (!fs.lstatSync(srvFile).isFile()) return null;

    const receiptDir = path.join(shared, 'verified');
    const receiptPath = path.join(receiptDir, `${id}.json`);
    const hasReceipt = fs.existsSync(receiptPath) && fs.lstatSync(receiptPath).isFile();
    const vaultHasReceipts = fs.existsSync(receiptDir) && fs.readdirSync(receiptDir).some(f => f.endsWith('.json'));
    const metaFile = path.join(dir, 'version.json');
    if (allowMinimalEntry && !hasReceipt && !vaultHasReceipts && !fs.existsSync(metaFile)) {
      return { id, version: '0.0.0', mtimeMs: fs.statSync(dir).mtimeMs };
    }

    const pkgFile = path.join(dir, 'package.json');
    const appModFile = fs.existsSync(path.join(dir, 'src', 'core', 'app.mjs')) ? path.join(dir, 'src', 'core', 'app.mjs') : path.join(dir, 'src', 'app.mjs');
    const hasUi = fs.existsSync(path.join(dir, 'dist', 'public', 'index.html')) || fs.existsSync(path.join(dir, 'public', 'index.html'));
    if (!fs.lstatSync(metaFile).isFile() || !fs.lstatSync(pkgFile).isFile() || !fs.existsSync(appModFile) || !hasUi) return null;
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    if (!semverRe.test(meta.version || '') || pkg.name !== 'smarttech-pm' || !meta.schema) return null;
    if (schemaVer !== null && schemaVer > 0 && !(schemaVer >= meta.schema.min && schemaVer <= meta.schema.max)) return null;

    if (!hasReceipt) {
      if (!allowLegacyWithoutReceipt || vaultHasReceipts) return null;
    } else {
      const receiptBytes = fs.readFileSync(receiptPath);
      const bundle = JSON.parse(receiptBytes.toString('utf8'));
      const opsDbPath = path.join(shared, 'operations.db');
      if (fs.existsSync(opsDbPath)) {
        try {
          const { DatabaseSync } = require('node:sqlite');
          const ops = new DatabaseSync(opsDbPath, { readOnly: true });
          try {
            const relRow = ops.prepare('SELECT value FROM settings WHERE key = ?').get(`release:${id}`);
            if (relRow?.value) {
              const saved = JSON.parse(relRow.value);
              const actualDigest = 'sha256:' + crypto.createHash('sha256').update(receiptBytes).digest('hex');
              if (saved?.digest && saved.digest !== actualDigest) return null;
            }
          } finally { ops.close(); }
        } catch { /* ignore read-only telemetry lock */ }
      }
      const filesMap = new Map(Object.entries(bundle.files || {}).map(([k, v]) => [k, Buffer.from(v, 'base64')]));
      if (!filesMap.size) return null;
      for (const [name, content] of [...filesMap]) {
        if (name.startsWith('public/')) filesMap.set(`dist/${name}`, content);
      }
      for (const [name, expected] of filesMap.entries()) {
        const target = path.join(dir, name);
        if (!fs.existsSync(target) || !fs.lstatSync(target).isFile() || !fs.readFileSync(target).equals(expected)) {
          return null;
        }
      }
      const checkExtra = (folder, prefix) => {
        for (const ent of fs.readdirSync(folder, { withFileTypes: true })) {
          const rel = prefix + ent.name;
          if (ent.isDirectory()) {
            if (rel === 'node_modules' || rel === 'tmp') continue;
            if (!checkExtra(path.join(folder, ent.name), `${rel}/`)) return false;
          } else {
            if (!ent.isFile() || !filesMap.has(rel)) return false;
          }
        }
        return true;
      };
      if (!checkExtra(dir, '')) return null;
    }

    return { id, version: meta.version, mtimeMs: fs.statSync(dir).mtimeMs };
  } catch {
    return null;
  }
}

function readOpsSchemaVersion(shared) {
  const opsDbPath = path.join(shared, 'operations.db');
  if (!fs.existsSync(opsDbPath)) return null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const ops = new DatabaseSync(opsDbPath, { readOnly: true });
    try {
      const row = ops.prepare("SELECT value FROM settings WHERE key = 'mysqlSchemaVersion'").get();
      if (row?.value) return Number(JSON.parse(row.value)) || null;
    } finally { ops.close(); }
  } catch { /* ignore */ }
  return null;
}

function findNewestValidRelease(root, shared, { excludeIds = [] } = {}) {
  const excluded = new Set(excludeIds.filter(Boolean));
  const releasesDir = path.join(root, 'releases');
  if (!fs.existsSync(releasesDir)) return null;
  const schemaVer = readOpsSchemaVersion(shared);
  const candidates = [];
  for (const ent of fs.readdirSync(releasesDir, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.isSymbolicLink() || excluded.has(ent.name)) continue;
    const ok = verifyReleaseCandidate(root, shared, ent.name, schemaVer, { allowLegacyWithoutReceipt: true });
    if (ok) candidates.push(ok);
  }
  candidates.sort((a, b) => compareSemver(b.version, a.version) || b.mtimeMs - a.mtimeMs);
  return candidates[0] || null;
}

let entry = path.join(__dirname, 'server.mjs');
let bootFallback = null;
let onBootHealthy = null;
if (fs.existsSync(path.join(__dirname, 'shared')) || !fs.existsSync(entry)) {
  const root = __dirname;
  const shared = path.join(root, 'shared');
  const envFile = path.join(shared, '.env');
  const envExists = fs.existsSync(envFile);

  // The account-private file is authoritative for application settings, even if Selector retained old values.
  const config = envExists ? require('node:util').parseEnv(fs.readFileSync(envFile, 'utf8')) : {};
  const envKeyPattern = /^(APP_|API_|DB_|SMARTTECH_|BACKUP|UPLOAD|LOGS_|ADMIN_|AUTH_|ACCESS_|SESSION_|JWT_|REFRESH_|DATA_|COOKIE_|TRUST|CORS_|ALLOWED_|HTTPS_|REQUIRE_|SMTP_|UPDATE_|HOSTING_|ANDROID_|IOS_|SUPER_|SETUP_|NEXTCLOUD_|GOOGLE_|VAPID_|EXPO_)/;
  for (const key of Object.keys(process.env)) {
    if (envKeyPattern.test(key) && !key.startsWith('SMARTTECH_TEST_') && !/^SMARTTECH_(ROOT|REPO|DOCROOT)$/.test(key) && !(key in config)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(config)) {
    if (envKeyPattern.test(key)) process.env[key] = value;
  }

  for (const dir of [shared, path.join(root, 'tmp'), ...['data', 'backups', 'uploads', 'documents', 'logs'].map(d => path.join(shared, d))]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const schemaVer = readOpsSchemaVersion(shared);
  const loadValidPointer = (file, { allowMinimalEntry = false } = {}) => {
    if (!fs.existsSync(file)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || !/^[a-f0-9-]{36}$/.test(parsed.current)) return { invalid: true };
      if (!fs.existsSync(path.join(root, 'releases', parsed.current, 'server.mjs'))) return { missingFiles: true, current: parsed.current };
      if (!verifyReleaseCandidate(root, shared, parsed.current, schemaVer, { allowLegacyWithoutReceipt: true, allowMinimalEntry })) {
        return { corruptRelease: true, current: parsed.current, previous: parsed.previous || null };
      }
      return parsed;
    } catch {
      return { invalid: true };
    }
  };

  const rootPointerPath = path.join(root, 'active.json');
  const mirrorPointerPath = path.join(shared, 'active.json');
  let pendingMirrorWrite = null;
  let active = loadValidPointer(rootPointerPath, { allowMinimalEntry: true });
  if (!active || active.invalid || active.missingFiles || active.corruptRelease) {
    const mirror = loadValidPointer(mirrorPointerPath);
    if (mirror && !mirror.invalid && !mirror.missingFiles && !mirror.corruptRelease) {
      console.error('WARNING: Missing or damaged active.json; restoring from shared/active.json.');
      active = { current: mirror.current, previous: mirror.previous || null };
      writeAtomic(rootPointerPath, JSON.stringify(active));
    } else {
      const exclude = active?.corruptRelease && active?.current ? [active.current] : [];
      const autoCandidate = findNewestValidRelease(root, shared, { excludeIds: exclude });
      if (autoCandidate) {
        console.error(`WARNING: Missing or corrupt active release; selecting verified release v${autoCandidate.version} (${autoCandidate.id}).`);
        active = { current: autoCandidate.id, previous: null };
        writeAtomic(rootPointerPath, JSON.stringify(active));
        // Defer writing healthyAt to shared/active.json until startup import actually succeeds (H06)
        pendingMirrorWrite = { ...active, version: autoCandidate.version };
      } else if (!active) {
        throw new Error('Missing active.json; run scripts/doctor.sh, then scripts/recover.sh to restore a verified release');
      } else if (active.missingFiles) {
        throw new Error('Active release files are missing; run scripts/doctor.sh and scripts/recover.sh');
      } else if (active.corruptRelease) {
        throw new Error('Active release failed integrity verification; run scripts/doctor.sh and scripts/recover.sh');
      } else {
        throw new Error('Invalid active release pointer; run scripts/doctor.sh and scripts/recover.sh');
      }
    }
  }

  const lockFile = path.join(shared, '.setup-locked');
  const retainedData = ['backups', 'uploads', 'documents'].some(name => {
    const dir = path.join(shared, name);
    return fs.existsSync(dir) && fs.readdirSync(dir).some(entry => !entry.startsWith('.'));
  });
  const locked = config.SETUP_LOCKED === '1' || Boolean(config.SETUP_COMPLETED) || fs.existsSync(lockFile);
  if (locked) {
    try { fs.writeFileSync(lockFile, 'configured\n', { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const setupNeeded = detectSetupNeeded(envExists, config);
  if (setupNeeded && (locked || (!envExists && retainedData))) {
    throw new Error('SETUP_LOCKED: restore the existing configuration using authorized recovery');
  }

  Object.assign(process.env, {
    NODE_ENV: 'production',
    APP_ROOT: root,
    SHARED_DIR: shared,
    RELEASE_INSTANCE: active.current,
  });
  if (setupNeeded) {
    process.env.SMARTTECH_SETUP_MODE = '1';
    process.env.SMARTTECH_ALLOW_SETUP = '1';
  } else {
    delete process.env.SMARTTECH_SETUP_MODE;
    delete process.env.SMARTTECH_ALLOW_SETUP;
  }
  entry = path.join(root, 'releases', active.current, 'server.mjs');
  const failedId = active.current;
  onBootHealthy = () => {
    if (!pendingMirrorWrite) return;
    writeAtomic(mirrorPointerPath, JSON.stringify({ ...pendingMirrorWrite, healthyAt: new Date().toISOString() }));
    pendingMirrorWrite = null;
  };
  globalThis.__smarttechOnBootHealthy = onBootHealthy;
  bootFallback = error => {
    let fallbackId = null;
    if (active.previous && active.previous !== failedId) {
      const prevVerified = verifyReleaseCandidate(root, shared, active.previous, schemaVer, { allowLegacyWithoutReceipt: true });
      if (prevVerified) fallbackId = active.previous;
    }
    if (!fallbackId) {
      const mirrorPtr = loadValidPointer(mirrorPointerPath);
      if (mirrorPtr && !mirrorPtr.invalid && !mirrorPtr.missingFiles && !mirrorPtr.corruptRelease && mirrorPtr.current !== failedId) {
        fallbackId = mirrorPtr.current;
      }
    }
    if (!fallbackId) {
      const candidate = findNewestValidRelease(root, shared, { excludeIds: [failedId] });
      if (candidate) fallbackId = candidate.id;
    }
    if (!fallbackId) return null;
    const restoredPtr = { current: fallbackId, previous: null };
    writeAtomic(rootPointerPath, JSON.stringify(restoredPtr));
    let ver = null;
    try { ver = JSON.parse(fs.readFileSync(path.join(root, 'releases', fallbackId, 'version.json'), 'utf8')).version; } catch { /* ignore */ }
    // Record healthyAt only after the restored entry completes startup cleanly (onBootHealthy)
    pendingMirrorWrite = {
      ...restoredPtr,
      version: ver,
      recoveredFrom: failedId,
    };
    const opsDbPath = path.join(shared, 'operations.db');
    if (fs.existsSync(opsDbPath)) {
      try {
        const { DatabaseSync } = require('node:sqlite');
        const opsDb = new DatabaseSync(opsDbPath);
        try {
          opsDb.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(
            'recovery',
            JSON.stringify({
              at: new Date().toISOString(),
              trigger: 'app_boot_crash',
              kind: 'boot_auto_rollback',
              failedId,
              restoredId: fallbackId,
              restoredVersion: ver,
              ok: true,
              reason: String(error?.message || 'Startup error').slice(0, 300),
            })
          );
        } finally { opsDb.close(); }
      } catch { /* ignore ops telemetry failure */ }
    }
    try { fs.writeFileSync(path.join(root, 'tmp', 'restart.txt'), `${new Date().toISOString()}\n`); } catch { /* ignore */ }
    process.env.RELEASE_INSTANCE = fallbackId;
    return path.join(root, 'releases', fallbackId, 'server.mjs');
  };
}
if (typeof PhusionPassenger !== 'undefined') PhusionPassenger.configure({ autoInstall: false });
import(pathToFileURL(entry).href)
  .then(() => { if (typeof onBootHealthy === 'function') onBootHealthy(); })
  .catch(async error => {
    console.error('Active release startup error:', error.message);
    if (typeof bootFallback === 'function') {
      try {
        const restoredEntry = bootFallback(error);
        if (restoredEntry) {
          console.error('SELF-RECOVERY: Restored previous healthy release:', restoredEntry);
          await import(pathToFileURL(restoredEntry).href);
          if (typeof onBootHealthy === 'function') onBootHealthy();
          return;
        }
      } catch (fallbackErr) {
        console.error('SELF-RECOVERY failed:', fallbackErr.message);
      }
    }
    process.exit(1);
  });
