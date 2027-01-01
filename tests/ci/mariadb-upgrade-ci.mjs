import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installation, loadSharedEnv, readValidPointer, runWorker, syncRuntimeBootstrap } from '../../lib/deployment.mjs';
import { runAutoUpdateCron } from '../../lib/autoupdate.mjs';
import { evaluateHealthResponse, healthProbeRequest } from '../../lib/health-protocol.mjs';
import { openOperations, save, saveAutoUpdateSettings, statusOf } from '../../lib/operations.mjs';
import { pack } from '../../lib/release.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { hashPassword } from '../../src/auth/crypto.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../../src/db/mysql-db.mjs';
import { createEncryptedBackup, restoreEncryptedBackup, verifyEncryptedBackup } from '../../src/db/backup.mjs';
import { getIntegrationWithSecrets, upsertIntegration } from '../../src/integrations/integrations-store.mjs';
import { computeMysqlLedgerChecksum } from '../../src/db/mysql-schema.mjs';
import { insertHashedAuditLog, verifyAuditLogChain } from '../../src/auth/audit-integrity.mjs';
import { getIntegrationMonitoringSettings } from '../../src/diagnostics/monitoring-and-incidents.mjs';

const fixture = process.env.MARIADB_PASSENGER_FIXTURE;
const root = process.env.MARIADB_PASSENGER_ROOT;
const passengerUrl = process.env.MARIADB_PASSENGER_URL || 'http://127.0.0.1:18766';
const targetHostHeader = process.env.MARIADB_APP_HOST || 'bebest.am';

assert.ok(fixture && root, 'MARIADB_PASSENGER_FIXTURE and MARIADB_PASSENGER_ROOT are required');
assert.ok(process.env.TEST_MARIADB_HOST, 'TEST_MARIADB_HOST is required');

const repoDir = process.cwd();
const targetMeta = JSON.parse(fs.readFileSync(path.join(repoDir, 'version.json'), 'utf8'));

function restartPassenger() {
  try {
    fs.writeFileSync(path.join(root, 'tmp', 'restart.txt'), `${Date.now()}\n`);
  } catch { /* ignore */ }
  try {
    execFileSync('sudo', ['passenger-config', 'restart-app', root], { stdio: 'ignore', timeout: 15_000 });
  } catch { /* ignore if not started yet */ }
}

async function probePassengerHealth(ctx, id, expectedVersion, { timeoutMs = 45_000 } = {}) {
  const env = loadSharedEnv(ctx);
  const meta = JSON.parse(fs.readFileSync(path.join(ctx.releases, id, 'version.json'), 'utf8'));
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'no response';
  while (Date.now() < deadline) {
    try {
      const { url: signedUrl, headers, secure } = healthProbeRequest(ctx, id, 'https://' + targetHostHeader, env);
      const localUrl = new URL(signedUrl.pathname + signedUrl.search, passengerUrl);
      const res = await fetch(localUrl, {
        headers: {
          ...headers,
          Host: targetHostHeader,
          'X-Forwarded-Proto': 'https',
        },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      lastReason = `HTTP ${res.status}`;
      if (res.ok || (res.status === 503 && secure)) {
        const data = await res.json();
        const verdict = evaluateHealthResponse(res.status, data, {
          instance: id,
          version: expectedVersion,
          expectedSchema: meta.schema,
          secure,
        });
        if (verdict.ready) return { verdict, data, secure };
        lastReason = verdict.reason || lastReason;
      } else {
        await res.body?.cancel();
      }
    } catch (err) {
      lastReason = err.message;
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error(`Passenger health probe failed for ${id} (${expectedVersion}): ${lastReason}`);
}

const ctx = installation(root);
fs.copyFileSync(path.join(repoDir, 'app.js'), path.join(root, 'app.js'));

const keys = {
  DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
  BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  ADMIN_PASSWORD: crypto.randomBytes(24).toString('hex'),
};

const dbCfgLines = [
  'NODE_ENV=production',
  `APP_URL=https://${targetHostHeader}`,
  'TRUST_PROXY=1',
  `SMARTTECH_DATA_DIR=${ctx.shared}`,
  `SHARED_DIR=${ctx.shared}`,
  'DB_TYPE=mysql',
  `DB_HOST=${process.env.TEST_MARIADB_HOST}`,
  `DB_PORT=${process.env.TEST_MARIADB_PORT || '3307'}`,
  `DB_NAME=${process.env.TEST_MARIADB_NAME || 'smarttech_mariadb'}`,
  `DB_USER=${process.env.TEST_MARIADB_USER || 'verifier'}`,
  `DB_PASSWORD=${process.env.TEST_MARIADB_PASSWORD || ''}`,
  'SETUP_LOCKED=1',
  ...Object.entries(keys).map(([k, v]) => `${k}=${v}`),
];
const envPath = path.join(ctx.shared, '.env');
fs.writeFileSync(envPath, dbCfgLines.join('\n') + '\n', { mode: 0o600 });
fs.writeFileSync(path.join(ctx.shared, '.setup-locked'), 'configured\n', { mode: 0o600 });

const runtimeEnv = loadSharedEnv(ctx);
const sharedCfg = loadConfig(runtimeEnv, { lenientSmtp: true });

// 1. Confirm connection targets real MariaDB 10.11
const mariaCheckDb = wrapMysqlHelpers(new MysqlDatabase(sharedCfg.mysqlConfig));
try {
  const verRow = mariaCheckDb.get('SELECT VERSION() AS v');
  console.log('Target database VERSION():', verRow?.v);
  assert.match(String(verRow?.v || ''), /10\.11\./i, 'must be running against MariaDB 10.11');
  assert.match(String(verRow?.v || ''), /mariadb/i, 'must be genuine MariaDB 10.11');
} finally {
  mariaCheckDb.close();
}

// 2. Stage & boot genuine v1.7.9 release (packed & verified via v1.7.9 pack()) on Apache/Passenger + MariaDB 10.11
const v179SrcTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-v179-src-'));
execFileSync('bash', ['-c', 'git archive v1.7.9 | tar -x -C "$1"', '--', v179SrcTmp], { cwd: repoDir, stdio: 'inherit' });
const { pack: pack179 } = await import(pathToFileURL(path.join(v179SrcTmp, 'lib', 'release.mjs')).href);
const v179Bytes = pack179(v179SrcTmp);
const v179Digest = 'sha256:' + crypto.createHash('sha256').update(v179Bytes).digest('hex');
const v179Bundle = JSON.parse(v179Bytes.toString('utf8'));
fs.rmSync(v179SrcTmp, { recursive: true, force: true });

const v179Id = crypto.randomUUID();
const v179Dir = path.join(ctx.releases, v179Id);
fs.mkdirSync(v179Dir, { recursive: true, mode: 0o700 });
for (const [relPath, b64] of Object.entries(v179Bundle.files)) {
  const dest = path.join(v179Dir, relPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, Buffer.from(b64, 'base64'));
}
const v179Meta = JSON.parse(fs.readFileSync(path.join(v179Dir, 'version.json'), 'utf8'));
assert.equal(v179Meta.version, '1.7.9');
const verifiedDir = path.join(ctx.shared, 'verified');
fs.mkdirSync(verifiedDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(verifiedDir, `${v179Id}.json`), v179Bytes, { mode: 0o600 });

execFileSync('npm', ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], {
  cwd: v179Dir,
  stdio: 'inherit',
  timeout: 120_000,
});
execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: v179Dir, stdio: 'inherit' });
execFileSync(process.execPath, ['scripts/migrate.mjs', '--skip-backup'], {
  cwd: v179Dir,
  env: { ...process.env, ...runtimeEnv },
  stdio: 'inherit',
});

// Seed business data + pre-v1.8.2 historical migration ledger digests matching production v1.7.9
const v178Digest016 = '1ced16b51a02a02afc12d052ae59bcfb22278c620021f0b8c2258ea36832c8e7';
const seedPwHash = await hashPassword('MariaDbUpgrade#2026!');
const seedDb = wrapMysqlHelpers(new MysqlDatabase(sharedCfg.mysqlConfig));
try {
  seedDb.run(
    "INSERT INTO users (name, title, email, access, password_hash, active, must_change_password) VALUES ('Upgrade Admin', 'CTO', 'upgrade-admin@bebest.am', 'super_admin', ?, 1, 0)",
    seedPwHash
  );
  const adminUser = seedDb.get("SELECT id FROM users WHERE email = 'upgrade-admin@bebest.am'");
  seedDb.run(
    "INSERT INTO projects (name, client, description, status, priority, owner_id) VALUES ('MariaDB Production Project', 'SmartTech', 'Preserved across v1.7.9 -> target upgrade', 'active', 'high', ?)",
    adminUser.id
  );
  const proj = seedDb.get("SELECT id FROM projects WHERE name = 'MariaDB Production Project'");
  seedDb.run(
    "INSERT INTO tasks (project_id, title, status, priority, assignee_id, created_by) VALUES (?, 'Preserved Production Task', 'progress', 'high', ?, ?)",
    proj.id,
    adminUser.id,
    adminUser.id
  );
  seedDb.run("UPDATE schema_migrations SET checksum = ? WHERE version = '016'", v178Digest016);
  const v185Digest012 = '38279c987f71f6dec852eecdf201af834a88778a14f72b16a0a5d376d7c9b27c';
  seedDb.run("UPDATE schema_migrations SET checksum = ? WHERE version = '012'", v185Digest012);
  seedDb.run("UPDATE work_schema_migrations SET checksum = ? WHERE version = '012'", v185Digest012);
  if (seedDb.get("SELECT version FROM work_schema_migrations WHERE version = '006'")) {
    seedDb.run(
      "UPDATE work_schema_migrations SET name = '006_workspace_baseline.sql', checksum = ? WHERE version = '006'",
      'legacy0000000000000000000000000000000000000000000000000000000000'
    );
  }
} finally {
  seedDb.close();
}

syncRuntimeBootstrap(v179Dir, ctx);
fs.writeFileSync(ctx.pointer, JSON.stringify({ current: v179Id, previous: null }), { mode: 0o600 });
restartPassenger();
const v179Health = await probePassengerHealth(ctx, v179Id, '1.7.9');
assert.equal(v179Health.data.version, '1.7.9');
console.log('PASS: v1.7.9 running cleanly under Apache + Phusion Passenger + MariaDB 10.11');

// 3. Upgrade v1.7.9 -> 2.5.3 bridge -> two-part target release on Apache/Passenger + MariaDB 10.11
const bundleBytes = pack(repoDir);
const bundleDigest = 'sha256:' + crypto.createHash('sha256').update(bundleBytes).digest('hex');
const releaseObj = { version: targetMeta.version, digest: bundleDigest, published: new Date().toISOString() };

// Verify genuine v1.7.9 release.mjs inspect() rejects direct two-part targets and accepts the 2.5.3 bridge cleanly
const { inspect: inspect179 } = await import(pathToFileURL(path.join(v179Dir, 'lib', 'release.mjs')).href);
const cloneBundleVer = (metaVer, pkgVer = metaVer) => {
  const b = JSON.parse(bundleBytes.toString('utf8'));
  for (const [f, val] of [['version.json', metaVer], ['package.json', pkgVer], ['package-lock.json', pkgVer]]) {
    const obj = JSON.parse(Buffer.from(b.files[f], 'base64'));
    obj.version = val;
    if (obj.packages?.['']) obj.packages[''].version = val;
    b.files[f] = Buffer.from(JSON.stringify(obj)).toString('base64');
  }
  const bytes = Buffer.from(JSON.stringify(b));
  return { bytes, rel: { version: metaVer, digest: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex'), published: new Date().toISOString() } };
};
const twoPartObj = targetMeta.version === '2.5.3' ? cloneBundleVer('2.6', '2.6.0') : { bytes: bundleBytes, rel: releaseObj };
assert.throws(() => inspect179(twoPartObj.bytes, twoPartObj.rel), /Release version mismatch/);

const bridgeBuilt = targetMeta.version === '2.5.3' ? { bytes: bundleBytes, rel: releaseObj } : cloneBundleVer('2.5.3', '2.5.3');
const bridgeBytes = bridgeBuilt.bytes;
const bridgeReleaseObj = bridgeBuilt.rel;
const inspectedBridge = inspect179(bridgeBytes, bridgeReleaseObj);
assert.equal(inspectedBridge.meta.version, '2.5.3');

const { runWorker: runWorker179 } = await import(pathToFileURL(path.join(v179Dir, 'lib', 'deployment.mjs')).href);
const opsDbInit = openOperations(ctx.shared);
try {
  save(opsDbInit, `release:${v179Id}`, { version: '1.7.9', digest: v179Digest, published: new Date().toISOString() });
  save(opsDbInit, 'latest', bridgeReleaseObj);
  saveAutoUpdateSettings(opsDbInit, { enabled: true, autoInstall: true, preferredHourLocal: null, intervalMinutes: 5 });
} finally {
  opsDbInit.close();
}

async function probeLegacy179Health(id, expectedVersion, probeValue, { timeoutMs = 45_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${passengerUrl}/api/v1/health?probe=${encodeURIComponent(probeValue)}`, {
        headers: { Host: targetHostHeader, 'X-Forwarded-Proto': 'https' },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      lastReason = `HTTP ${res.status}`;
      if (res.ok) {
        const data = await res.json();
        if (data.ok && data.instance === id && (!expectedVersion || data.version === expectedVersion)) return data;
        lastReason = `payload mismatch: ${JSON.stringify(data)}`;
      } else {
        await res.body?.cancel();
      }
    } catch (err) {
      lastReason = err.message;
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error(`Legacy v1.7.9 health probe failed for ${id}: ${lastReason}`);
}

const v179UpgradeServices = {
  latest: async () => bridgeReleaseObj,
  byVersion: async ver => (ver === '1.7.9' ? { version: '1.7.9', digest: v179Digest } : (ver === '2.5.3' ? bridgeReleaseObj : releaseObj)),
  download: async rel => (rel?.version === '1.7.9' ? v179Bytes : (rel?.version === '2.5.3' ? bridgeBytes : bundleBytes)),
  health: async (_ctx, id) => {
    restartPassenger();
    const expectedVer = JSON.parse(fs.readFileSync(path.join(ctx.releases, id, 'version.json'), 'utf8')).version;
    return probeLegacy179Health(id, expectedVer, crypto.randomUUID());
  },
};

await runWorker179(ctx, v179UpgradeServices, 'install');

const bridgedPtr = readValidPointer(ctx);
assert.ok(bridgedPtr && bridgedPtr.current !== v179Id, 'pointer must advance from v1.7.9 to bridge 2.5.3');
assert.equal(bridgedPtr.previous, v179Id, 'previous pointer must retain v1.7.9');
const vBridgeId = bridgedPtr.current;

// Confirm v1.7.9's post-install cron quickHealthProbe (?probe=<13-digit-ts>) also succeeds without false auto-rollback
const quickProbeData = await probeLegacy179Health(vBridgeId, '2.5.3', String(Date.now()));
assert.equal(quickProbeData.ok, true);
assert.equal(quickProbeData.instance, vBridgeId);

// Now step from 2.5.3 bridge to two-part target release using two-part-capable worker
const twoPartTargetRel = twoPartObj.rel;
const twoPartTargetBytes = twoPartObj.bytes;
const finalTargetVer = twoPartTargetRel.version;
const opsDbV26 = openOperations(ctx.shared);
try {
  save(opsDbV26, 'latest', twoPartTargetRel);
} finally {
  opsDbV26.close();
}
await runWorker(ctx, {
  latest: async () => twoPartTargetRel,
  byVersion: async ver => (ver === '2.5.3' ? bridgeReleaseObj : twoPartTargetRel),
  download: async rel => (rel?.version === '2.5.3' ? bridgeBytes : twoPartTargetBytes),
  health: async (_ctx, id) => {
    restartPassenger();
    const expectedVer = JSON.parse(fs.readFileSync(path.join(ctx.releases, id, 'version.json'), 'utf8')).version;
    return (await probePassengerHealth(ctx, id, expectedVer)).verdict;
  },
}, 'install');

const upgradedPtr = readValidPointer(ctx);
assert.ok(upgradedPtr && upgradedPtr.current !== vBridgeId, 'pointer must advance from bridge 2.5.3 to target release');
assert.equal(upgradedPtr.previous, vBridgeId, 'previous pointer must retain bridge 2.5.3');
const vNewId = upgradedPtr.current;

// Confirm normal public /api/v1/health (without ?probe=) stays hardened (only { ok, status }), while /robots.txt & security.txt return 200
const pubHealthRes = await fetch(`${passengerUrl}/api/v1/health`, {
  headers: { Host: targetHostHeader, 'X-Forwarded-Proto': 'https' },
  cache: 'no-store',
});
assert.equal(pubHealthRes.status, 200);
const pubHealthJson = await pubHealthRes.json();
assert.deepEqual(pubHealthJson, { ok: true, status: 'healthy' });
for (const docPath of ['/robots.txt', '/.well-known/security.txt']) {
  const docRes = await fetch(`${passengerUrl}${docPath}`, {
    headers: { Host: targetHostHeader, 'X-Forwarded-Proto': 'https' },
    cache: 'no-store',
  });
  assert.equal(docRes.status, 200, `${docPath} must be served cleanly from src/http.mjs`);
}

// Now test H08 lenient SMTP tolerance on target release (1.8.4) backup/migrate & signed diagnostics
fs.appendFileSync(envPath, 'SMTP_HOST=smtp.example.invalid\nSMTP_USER=bot@bebest.am\nSMTP_CA_FILE=/nonexistent/optional-ca.pem\n');

const upgradeServices = {
  latest: async () => twoPartTargetRel,
  byVersion: async ver => (ver === '1.7.9' ? { version: '1.7.9', digest: v179Digest } : (ver === '2.5.3' ? bridgeReleaseObj : twoPartTargetRel)),
  download: async rel => (rel?.version === '1.7.9' ? v179Bytes : (rel?.version === '2.5.3' ? bridgeBytes : twoPartTargetBytes)),
  health: async (_ctx, id) => {
    restartPassenger();
    const ver = id === v179Id ? '1.7.9' : (id === vBridgeId ? '2.5.3' : finalTargetVer);
    return (await probePassengerHealth(ctx, id, ver)).verdict;
  },
};

const postHealth = await probePassengerHealth(ctx, vNewId, finalTargetVer);
assert.equal(postHealth.secure, true);
assert.equal(postHealth.data.version, finalTargetVer);
assert.equal(Number(postHealth.data.schema), Number(targetMeta.schema?.target || 32));
assert.match(String(postHealth.data.dbVersion || ''), /10\.11.*MariaDB/i);

// Confirm canonical ledger upgrade, business row preservation, and verified pre_update encrypted backup
const verifyDb = wrapMysqlHelpers(new MysqlDatabase(sharedCfg.mysqlConfig));
try {
  const row16 = verifyDb.get("SELECT checksum FROM schema_migrations WHERE version = '016'");
  assert.equal(row16?.checksum, computeMysqlLedgerChecksum('016', '016_internal_attachment_storage.sql'));
  const row12 = verifyDb.get("SELECT checksum FROM schema_migrations WHERE version = '012'");
  assert.equal(row12?.checksum, 'e7b196d8083434290a01e84b3c6fe645764e61e88c1bd095fcc90291be5488ff');
  const work12 = verifyDb.get("SELECT checksum FROM work_schema_migrations WHERE version = '012'");
  assert.equal(work12?.checksum, 'e7b196d8083434290a01e84b3c6fe645764e61e88c1bd095fcc90291be5488ff');
  const work06 = verifyDb.get("SELECT name, checksum FROM work_schema_migrations WHERE version = '006'");
  if (work06) {
    assert.equal(work06.name, '006_dual_database_and_work_logs.sql');
    assert.equal(work06.checksum, computeMysqlLedgerChecksum('006', '006_dual_database_and_work_logs.sql'));
  }
  const taskRow = verifyDb.get("SELECT title, status, priority FROM tasks WHERE title = 'Preserved Production Task'");
  assert.equal(taskRow?.status, 'progress');
  assert.equal(taskRow?.priority, 'high');
} finally {
  verifyDb.close();
}

const opsAfterUpgrade = openOperations(ctx.shared);
let upgradeStatus;
try {
  upgradeStatus = statusOf(opsAfterUpgrade);
} finally {
  opsAfterUpgrade.close();
}
assert.equal(upgradeStatus.backup?.status, 'verified', 'pre_update encrypted backup must be created and verified');
assert.equal(upgradeStatus.failedRelease, null);
console.log(`PASS: Direct v1.7.9 -> v${targetMeta.version} upgrade on Apache/Passenger + MariaDB 10.11 succeeded with data & backup verified`);

// 4. Verify failed pre-cutover release does not break active app, redacts secrets, and is quarantined
const failBundle = JSON.parse(bundleBytes.toString('utf8'));
for (const f of ['version.json', 'package.json', 'package-lock.json']) {
  const obj = JSON.parse(Buffer.from(failBundle.files[f], 'base64').toString('utf8'));
  obj.version = '9.9.9';
  if (obj.packages?.['']) obj.packages[''].version = '9.9.9';
  failBundle.files[f] = Buffer.from(JSON.stringify(obj, null, 2)).toString('base64');
}
const secretLeak = 'ghp_MariaDbCIleakToken987654321';
failBundle.files['scripts/build.mjs'] = Buffer.from(
  `console.error('Failing build with Bearer ${secretLeak}'); process.exit(1);\n`
).toString('base64');
const failBytes = Buffer.from(JSON.stringify(failBundle));
const failDigest = 'sha256:' + crypto.createHash('sha256').update(failBytes).digest('hex');
const failRelease = { version: '9.9.9', digest: failDigest, published: new Date().toISOString() };

const opsBeforeFail = openOperations(ctx.shared);
try {
  save(opsBeforeFail, 'latest', failRelease);
} finally {
  opsBeforeFail.close();
}

let quarantineDownloadCount = 0;
const failServices = {
  latest: async () => failRelease,
  byVersion: async ver => (ver === '1.7.9' ? { version: '1.7.9', digest: v179Digest } : (ver === '2.5.3' ? bridgeReleaseObj : (ver === finalTargetVer ? twoPartTargetRel : failRelease))),
  download: async rel => {
    if (rel?.version === '1.7.9') return v179Bytes;
    if (rel?.version === '2.5.3') return bridgeBytes;
    if (rel?.version === finalTargetVer) return twoPartTargetBytes;
    quarantineDownloadCount++;
    return failBytes;
  },
  health: upgradeServices.health,
};

await assert.rejects(
  () => runWorker(ctx, failServices, 'install'),
  err => /scripts\/build\.mjs failed \(exit 1\)/.test(err.message) && !err.message.includes(secretLeak)
);
assert.equal(readValidPointer(ctx)?.current, vNewId, 'defective build must leave active working release intact');

const opsQuarantine = openOperations(ctx.shared);
try {
  const qs = statusOf(opsQuarantine);
  assert.equal(qs.failedRelease?.version, '9.9.9');
  assert.equal(qs.lastFailure?.subprocess, 'scripts/build.mjs');
  assert.ok(qs.logs.every(l => !l.message.includes(secretLeak)), 'secret must be redacted from update logs');
  saveAutoUpdateSettings(opsQuarantine, { lastCheckAt: new Date(Date.now() - 10 * 60_000).toISOString() });
} finally {
  opsQuarantine.close();
}

quarantineDownloadCount = 0;
const cronRes = await runAutoUpdateCron(ctx, failServices);
assert.equal(cronRes.skippedReason, 'failed_release_quarantined');
assert.equal(quarantineDownloadCount, 0, 'cron must not download/install quarantined defective release again');
console.log('PASS: Defective build quarantine + secret redaction + live site preservation on MariaDB 10.11');

// 5. Verify automatic rollback on post-activation health failure restores working v1.8.3 & preserves data
const badActBundle = JSON.parse(bundleBytes.toString('utf8'));
for (const f of ['version.json', 'package.json', 'package-lock.json']) {
  const obj = JSON.parse(Buffer.from(badActBundle.files[f], 'base64').toString('utf8'));
  obj.version = '9.9.8';
  if (obj.packages?.['']) obj.packages[''].version = '9.9.8';
  badActBundle.files[f] = Buffer.from(JSON.stringify(obj, null, 2)).toString('base64');
}
const badActBytes = Buffer.from(JSON.stringify(badActBundle));
const badActDigest = 'sha256:' + crypto.createHash('sha256').update(badActBytes).digest('hex');
const badActRelease = { version: '9.9.8', digest: badActDigest, published: new Date().toISOString() };

const opsBeforeRollback = openOperations(ctx.shared);
try {
  save(opsBeforeRollback, 'latest', badActRelease);
  save(opsBeforeRollback, 'failedRelease', null);
} finally {
  opsBeforeRollback.close();
}

const rollbackServices = {
  latest: async () => badActRelease,
  byVersion: async ver => (ver === '1.7.9' ? { version: '1.7.9', digest: v179Digest } : (ver === '2.5.3' ? bridgeReleaseObj : (ver === finalTargetVer ? twoPartTargetRel : badActRelease))),
  download: async rel => (rel?.version === '1.7.9' ? v179Bytes : (rel?.version === '2.5.3' ? bridgeBytes : (rel?.version === finalTargetVer ? twoPartTargetBytes : badActBytes))),
  health: async (_ctx, id) => {
    if (id !== vNewId && id !== vBridgeId && id !== v179Id) {
      throw new Error('Simulated post-cutover Passenger startup failure');
    }
    restartPassenger();
    const ver = id === v179Id ? '1.7.9' : (id === vBridgeId ? '2.5.3' : finalTargetVer);
    return (await probePassengerHealth(ctx, id, ver)).verdict;
  },
};

await assert.rejects(
  () => runWorker(ctx, rollbackServices, 'install'),
  /previous state restored/i
);
assert.equal(readValidPointer(ctx)?.current, vNewId, 'automatic rollback must restore active release back to v1.8.3');
const rolledBackHealth = await probePassengerHealth(ctx, vNewId, finalTargetVer);
assert.equal(rolledBackHealth.data.version, finalTargetVer);

// Confirm zero artificial 30s/60s sleep waits in maintenance UI reload path while using server-authoritative countdown & jittered refresh
const maintJs = fs.readFileSync(path.join(repoDir, 'public', 'js', 'core', 'maintenance.js'), 'utf8');
assert.doesNotMatch(maintJs, /setTimeout\([^)]*(?:30000|30_000|60000|60_000)/);
assert.match(maintJs, /countdownEndsAt/);
assert.match(maintJs, /computeReloadJitterMs/);

// 6. Verify 15+ Nextcloud accounts, historical 'warning'/'error'/'info' audit_logs, MCP/OAuth & schema-19 backup/restore on live MariaDB 10.11
const mariaSeedDb = wrapMysqlHelpers(new MysqlDatabase(sharedCfg.mysqlConfig, { queryTimeoutMs: 120000 }));
try {
  const adminUser = mariaSeedDb.get("SELECT id FROM users WHERE email = 'upgrade-admin@bebest.am'");
  const monDef = getIntegrationMonitoringSettings(mariaSeedDb);
  assert.equal(monDef.checkIntervalSeconds, 3600, 'Default monitoring interval on upgraded MariaDB must normalize to 3600s');

  // Seed 15 employees with encrypted admin_preconfigured Nextcloud credentials
  const seededEmpIds = [];
  for (let i = 1; i <= 15; i++) {
    const email = `nc-emp-${i}@bebest.am`;
    let row = mariaSeedDb.get('SELECT id FROM users WHERE email = ?', email);
    if (!row) {
      const ins = mariaSeedDb.run(
        "INSERT INTO users (name, title, email, access, password_hash, active, must_change_password) VALUES (?, 'Engineer', ?, 'employee', ?, 1, 0)",
        `NC Employee ${i}`,
        email,
        seedPwHash
      );
      row = { id: Number(ins.lastInsertRowid) };
    }
    seededEmpIds.push({ id: Number(row.id), login: `nc-emp-${i}`, email });
    upsertIntegration(mariaSeedDb, sharedCfg, {
      userId: Number(row.id),
      provider: 'nextcloud',
      baseUrl: 'https://cloud.bebest.am',
      authType: 'admin_preconfigured',
      accountId: `nc-emp-${i}`,
      loginName: `nc-emp-${i}`,
      accountEmail: email,
      accessSecret: `MariaDbPreconfSecret#${i}`,
      status: 'connected',
    });
  }
  upsertIntegration(mariaSeedDb, sharedCfg, {
    userId: adminUser.id,
    provider: 'nextcloud',
    baseUrl: 'https://cloud.bebest.am',
    authType: 'admin_preconfigured',
    accountId: 'upgrade-admin',
    loginName: 'upgrade-admin',
    accountEmail: 'upgrade-admin@bebest.am',
    accessSecret: 'MariaDbPreconfSecret#192',
    status: 'disconnected',
  });
  // Seed historical audit_logs rows with 'warning', 'error', 'info' + canonical statuses to prove v1.10.0 CHECK failure is permanently fixed
  for (const st of ['success', 'denied', 'failure', 'warning', 'error', 'info']) {
    insertHashedAuditLog(mariaSeedDb, {
      actorUserId: adminUser.id,
      actorRole: 'super_admin',
      action: `upgrade.audit_${st}`,
      targetType: 'user_integration',
      targetId: String(adminUser.id),
      status: st,
      ipAddress: '127.0.0.1',
      userAgent: 'mariadb-upgrade-ci',
      details: { status: st },
    });
  }
  mariaSeedDb.run(
    "INSERT INTO integration_connection_history (user_id, provider, status, sanitized_error, error_code, trigger_source) VALUES (?, 'nextcloud', 'rate_limited', 'HTTP 429', 'UPSTREAM_RATE_LIMIT', 'scheduled')",
    seededEmpIds[0].id
  );
  mariaSeedDb.run(
    "INSERT IGNORE INTO mcp_oauth_clients (client_id, client_name, redirect_uris_json, grant_types_json, scope, token_endpoint_auth_method, is_dynamic, is_verified_claude) VALUES ('claude-mdb-ci', 'Claude AI', '[\"https://claude.ai/api/mcp/auth_callback\"]', '[\"authorization_code\",\"refresh_token\"]', 'pm.read', 'none', 1, 1)"
  );
  const reqId = Number(mariaSeedDb.run(
    "INSERT INTO support_requests (request_code, employee_id, subject, description, category, priority, status, progress, resolution_description) VALUES ('SUP-MDB1', ?, 'MariaDB support test', 'Preserved across backup restore', 'nextcloud_problem', 'medium', 'new', 0, '')",
    adminUser.id
  ).lastInsertRowid);
  mariaSeedDb.run(
    "INSERT INTO employee_incidents (incident_code, employee_id, component, category, severity, sanitized_message, error_code, status, investigation_notes, resolution_notes, linked_request_id) VALUES ('INC-MDB1', ?, 'nextcloud', 'auth_expired', 'medium', 'Sample MariaDB incident', 'NC_401', 'new', '', '', ?)",
    adminUser.id, reqId
  );
  mariaSeedDb.run(
    "INSERT INTO notifications (user_id, type, title, body) VALUES (?, 'support_new_request', 'MariaDB Notif', 'Body')",
    adminUser.id
  );

  const bk = createEncryptedBackup(mariaSeedDb, sharedCfg, { kind: 'manual', createdBy: adminUser.id, verifyAfter: true });
  assert.equal(bk.verified, true);
  assert.equal(verifyEncryptedBackup(bk.filePath, sharedCfg).ok, true);
  const isolatedCopy = path.join(fixture, 'mariadb-preconf-restore.db.gz.enc');
  fs.copyFileSync(bk.filePath, isolatedCopy);

  mariaSeedDb.run('DELETE FROM employee_incidents');
  mariaSeedDb.run('DELETE FROM support_requests');
  mariaSeedDb.run('DELETE FROM notifications');
  mariaSeedDb.run('DELETE FROM integration_connection_history');
  mariaSeedDb.run('DELETE FROM user_integrations');

  const rst = restoreEncryptedBackup(isolatedCopy, sharedCfg, { liveDb: mariaSeedDb, confirm: true, forceOverwrite: true });
  assert.equal(rst.ok, true);
  const ncAfter = getIntegrationWithSecrets(mariaSeedDb, sharedCfg, adminUser.id, 'nextcloud');
  assert.equal(ncAfter?.authType, 'admin_preconfigured');
  assert.equal(ncAfter?.accessSecret, 'MariaDbPreconfSecret#192');
  for (let i = 0; i < seededEmpIds.length; i++) {
    const empNc = getIntegrationWithSecrets(mariaSeedDb, sharedCfg, seededEmpIds[i].id, 'nextcloud');
    assert.equal(empNc?.authType, 'admin_preconfigured');
    assert.equal(empNc?.accessSecret, `MariaDbPreconfSecret#${i + 1}`);
  }
  const restoredWarnAudit = mariaSeedDb.get("SELECT status FROM audit_logs WHERE action = 'upgrade.audit_warning'");
  assert.equal(restoredWarnAudit?.status, 'warning', 'Historical warning audit_logs row must survive backup and restore verbatim');
  assert.equal(verifyAuditLogChain(mariaSeedDb).ok, true, 'Audit log hash chain must remain valid after backup restore');
  assert.equal(mariaSeedDb.get("SELECT status FROM integration_connection_history WHERE user_id = ? LIMIT 1", seededEmpIds[0].id)?.status, 'rate_limited');
  assert.equal(mariaSeedDb.get("SELECT client_name FROM mcp_oauth_clients WHERE client_id = 'claude-mdb-ci'")?.client_name, 'Claude AI');
  assert.equal(mariaSeedDb.get("SELECT subject FROM support_requests WHERE request_code = 'SUP-MDB1'")?.subject, 'MariaDB support test');
  assert.equal(mariaSeedDb.get("SELECT incident_code FROM employee_incidents WHERE incident_code = 'INC-MDB1'")?.incident_code, 'INC-MDB1');
  assert.equal(mariaSeedDb.get("SELECT title FROM notifications WHERE user_id = ?", adminUser.id)?.title, 'MariaDB Notif');
} finally {
  mariaSeedDb.close();
}

console.log(`PASS: Full cPanel/Passenger + MariaDB 10.11 v1.7.9 -> v${targetMeta.version} upgrade, quarantine, and automatic rollback verified`);
