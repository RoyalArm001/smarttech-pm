import { diagnosticHealth } from '../helpers/diagnostic-health.mjs';
import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { installation, runWorker, syncRuntimeBootstrap } from '../../lib/deployment.mjs';
import { verifyInstalled } from '../../lib/recovery.mjs';
import { enqueue, openOperations, statusOf } from '../../lib/operations.mjs';
import { migrate } from '../../lib/schema.mjs';
import { githubSource, inspect, pack } from '../../lib/release.mjs';
import { makeSelfSignedCert } from '../helpers/tls-fixture.mjs';
import https from 'node:https';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { verifyEncryptedBackup } from '../../src/db/backup.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { createTestMysqlDb, root, start } from '../helpers/helpers.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../../src/db/mysql-db.mjs';
import { initializeMysqlSchema } from '../../src/db/mysql-schema.mjs';
import { isReleaseQuarantined } from '../../lib/update-errors.mjs';

function fixture(version, change = () => {}) {
  const bundle = JSON.parse(pack(root));
  for (const name of ['version.json', 'package.json', 'package-lock.json']) {
    const data = JSON.parse(Buffer.from(bundle.files[name], 'base64'));
    data.version = version;
    if (name === 'version.json') change(data);
    if (data.packages) data.packages[''].version = version;
    bundle.files[name] = Buffer.from(JSON.stringify(data)).toString('base64');
  }
  const bytes = Buffer.from(JSON.stringify(bundle));
  return { bytes, version, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
}

test('deploy, verified encrypted backups, upgrade, crash recovery, rollback and persistent state', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-worker-'));
  const ctx = installation(dir);
  const mysql = createTestMysqlDb('dep');
  fs.copyFileSync(path.join(root, 'app.js'), path.join(dir, 'app.js'));
  const db = openOperations(ctx.shared);
  let server;
  t.after(async () => {
    await server?.stop();
    db.close();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const dataKey = randomBytes(32).toString('hex');
  const authSecret = randomBytes(32).toString('hex');
  const backupKey = randomBytes(32).toString('hex');
  const envText = [
    'APP_URL=https://example.invalid',
    'TRUST_PROXY=1',
    'SUPER_ADMIN_ID=1',
    'ADMIN_EMAIL=first@example.invalid',
    `ADMIN_PASSWORD=${randomUUID()}`,
    'DB_TYPE=mysql',
    `DB_HOST=${mysql.host}`,
    `DB_PORT=${mysql.port}`,
    `DB_NAME=${mysql.database}`,
    `DB_USER=${mysql.user}`,
    `DB_PASSWORD=${mysql.password}`,
    'SETUP_LOCKED=1',
    `DATA_ENCRYPTION_KEY=${dataKey}`,
    `AUTH_TOKEN_SECRET=${authSecret}`,
    `BACKUP_ENCRYPTION_KEY=${backupKey}`,
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(ctx.shared, '.env'), envText);

  for (const name of ['documents', 'uploads']) {
    fs.writeFileSync(path.join(ctx.shared, name, 'example.txt'), 'preserve');
  }

  let release = fixture('1.6.0');
  let failNext = false;
  let interruptNextDownload = false;
  const services = {
    latest: async () => ({ version: release.version, digest: release.digest, published: '2026-01-01', notes: 'Test fixture', asset: 42 }),
    download: async () => {
      if (interruptNextDownload) {
        interruptNextDownload = false;
        throw Object.assign(new Error('Interrupted download (EAI_AGAIN)'), { phase: 'downloading', retryable: true });
      }
      return release.bytes;
    },
    health: async (ctxArg, id) => {
      await server?.stop();
      server = await start(path.join(dir, 'app.js'), {});
      if (failNext) {
        failNext = false;
        throw new Error('Simulated unhealthy deployment');
      }
      const response = await diagnosticHealth(server.url, ctxArg, { 'X-Forwarded-Proto': 'https' });
      const result = await response.json();
      assert.equal(response.status, 200);
      assert.equal(result.instance, id);
      assert.equal(result.ok, true);
    },
  };

  // Seed existing user in live MySQL database
  const initDb = wrapMysqlHelpers(new MysqlDatabase({ host: mysql.host, port: mysql.port, database: mysql.database, user: mysql.user, password: mysql.password }));
  initializeMysqlSchema(initDb, mysql.database);
  initDb.run("INSERT INTO users(name,email,password_hash,access) VALUES ('Existing','old@example.invalid','scrypt$0000000000000000$0000000000000000','admin')");
  initDb.close();

  await runWorker(ctx, services, 'deploy');
  const pointer = () => JSON.parse(fs.readFileSync(ctx.pointer, 'utf8'));
  const original = pointer().current;
  assert.ok(fs.existsSync(path.join(dir, 'package.json')), 'Application Root must contain package.json for cPanel Run NPM Install');

  const headers = { 'X-Forwarded-Proto': 'https' };
  assert.equal((await fetch(server.url + '/app.js', { headers })).status, 200);
  const redirect = await fetch(server.url + '/projects', { redirect: 'manual' });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), 'https://example.invalid/projects');

  // Idempotent re-deploy when already on latest release
  await runWorker(ctx, services, 'deploy');
  assert.equal(pointer().current, original);

  // Worker backup must export MySQL -> AES-256-GCM encrypted & verified SQLite recovery archive
  await runWorker(ctx, services, 'backup');
  const verified = statusOf(db).backup;
  assert.equal(verified.encrypted, true);
  assert.ok(verified.filename.endsWith('.db.gz.enc'));
  const cfg = loadConfig({
    NODE_ENV: 'production',
    SHARED_DIR: ctx.shared,
    ...mysql.env,
    DATA_ENCRYPTION_KEY: dataKey,
    AUTH_TOKEN_SECRET: authSecret,
    BACKUP_ENCRYPTION_KEY: backupKey,
  });
  const bkCheck = verifyEncryptedBackup(path.join(ctx.shared, 'backups', verified.filename), cfg);
  assert.equal(bkCheck.ok, true);
  assert.equal(bkCheck.counts.users, 1);

  release = fixture('1.6.1');
  await assert.rejects(runWorker(ctx, services, 'install'), /review/);
  await runWorker(ctx, services, 'check');
  enqueue(db, 'install', '1');
  assert.throws(() => enqueue(db, 'rollback', '1'), e => e.code === 'BUSY');
  await runWorker(ctx, services);
  const upgrade = pointer().current;
  assert.notEqual(upgrade, original);
  assert.equal(pointer().previous, original);

  const mDb = wrapMysqlHelpers(new MysqlDatabase({ host: mysql.host, port: mysql.port, database: mysql.database, user: mysql.user, password: mysql.password }));
  mDb.run("UPDATE users SET title='After update'");
  mDb.close();

  await runWorker(ctx, services, 'rollback');
  assert.equal(pointer().current, original);
  const mDb2 = wrapMysqlHelpers(new MysqlDatabase({ host: mysql.host, port: mysql.port, database: mysql.database, user: mysql.user, password: mysql.password }));
  assert.equal(mDb2.get('SELECT title FROM users').title, 'After update');
  mDb2.close();

  release = fixture('1.6.2');
  await runWorker(ctx, services, 'check');
  failNext = true;
  await assert.rejects(runWorker(ctx, services, 'install'), /previous state restored/);
  assert.equal(pointer().current, original);

  release = fixture('1.7.0', m => {
    const next = (m.schema?.max || 12) + 1;
    m.schema = { min: next, max: next + 1, target: next + 1 };
  });
  await runWorker(ctx, services, 'check');
  await assert.rejects(runWorker(ctx, services, 'install'), /prevent safe rollback/);
  assert.equal(pointer().current, original);

  const bad = fixture('1.7.1');
  release = { ...bad, digest: 'sha256:' + '0'.repeat(64) };
  await runWorker(ctx, services, 'check');
  await assert.rejects(runWorker(ctx, services, 'install'), /SHA-256 mismatch/);
  assert.equal(pointer().current, original);

  release = fixture('1.7.2');
  await runWorker(ctx, services, 'check');
  interruptNextDownload = true;
  await assert.rejects(runWorker(ctx, services, 'install'), /Interrupted download/);
  assert.equal(pointer().current, original);
  assert.equal(statusOf(db).lastFailure.phase, 'downloading');
  assert.equal(statusOf(db).lastFailure.retryable, true);
  assert.equal(isReleaseQuarantined(statusOf(db).failedRelease, release), false);

  const missing = fixture('1.7.3');
  const missingBundle = JSON.parse(missing.bytes);
  delete missingBundle.files['src/app.mjs'];
  const missingBytes = Buffer.from(JSON.stringify(missingBundle));
  release = {
    ...missing,
    bytes: missingBytes,
    digest: 'sha256:' + createHash('sha256').update(missingBytes).digest('hex'),
  };
  await runWorker(ctx, services, 'check');
  await assert.rejects(runWorker(ctx, services, 'install'), /Incomplete release/);
  assert.equal(pointer().current, original);

  const id = enqueue(db, 'install', '1');
  db.prepare("UPDATE jobs SET state='running',prior=? WHERE id=?").run(JSON.stringify(pointer()), id);
  fs.writeFileSync(ctx.pointer, JSON.stringify({ current: upgrade, previous: original }));
  await runWorker(ctx, services);
  assert.equal(pointer().current, original);
  assert.equal(statusOf(db).history[0].state, 'failed');

  const held = new DatabaseSync(path.join(ctx.shared, 'worker-lock.db'));
  held.exec('BEGIN IMMEDIATE');
  enqueue(db, 'backup', '1');
  try {
    await runWorker(ctx, services);
    assert.equal(statusOf(db).history[0].state, 'queued');
  } finally {
    held.close();
  }
  await runWorker(ctx, services);
  assert.equal(statusOf(db).history[0].state, 'done');
  assert.ok(statusOf(db).logs.length);

  for (const name of ['documents', 'uploads']) {
    assert.equal(fs.readFileSync(path.join(ctx.shared, name, 'example.txt'), 'utf8'), 'preserve');
  }
  assert.equal(fs.readFileSync(path.join(ctx.shared, '.env'), 'utf8'), envText);
});

test('rejects malformed deployment packages', () => {
  const r = fixture('1.3.5');
  const bundle = JSON.parse(r.bytes);
  bundle.files['../shared/.env'] = 'QQ==';
  const bytes = Buffer.from(JSON.stringify(bundle));
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  assert.throws(() => inspect(bytes, { ...r, digest }), /Invalid release file/);
});

test('replaces default cPanel stub app.js after creating a backup and stays idempotent on repeat sync', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-bootstrap-'));
  try {
    const ctx = installation(dir);
    const stubApp = "const http = require('http'); http.createServer((req, res) => res.end('It works!')).listen();";
    const stubPkg = '{"name":"cpanel-default-stub","version":"0.0.0"}';
    fs.writeFileSync(path.join(dir, 'app.js'), stubApp);
    fs.writeFileSync(path.join(dir, 'package.json'), stubPkg);

    const backed = syncRuntimeBootstrap(root, ctx, { overwriteAll: false });
    assert.equal(backed.length, 2);
    const appBackup = backed.find(p => p.endsWith(`${path.sep}app.js`));
    const pkgBackup = backed.find(p => p.endsWith(`${path.sep}package.json`));
    assert.ok(appBackup && fs.existsSync(appBackup));
    assert.ok(pkgBackup && fs.existsSync(pkgBackup));
    assert.equal(fs.readFileSync(appBackup, 'utf8'), stubApp);
    assert.equal(fs.readFileSync(pkgBackup, 'utf8'), stubPkg);

    assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), fs.readFileSync(path.join(root, 'app.js'), 'utf8'));
    assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'), fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

    // Repeat sync with genuine SmartTech PM bootstrap must not create duplicate backups.
    const second = syncRuntimeBootstrap(root, ctx, { overwriteAll: true });
    assert.deepEqual(second, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('githubSource downloads public repository releases without a token and sends Bearer auth when provided', async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers || {} });
    if (String(url).endsWith('/releases/latest')) {
      return new Response(JSON.stringify({
        draft: false,
        prerelease: false,
        tag_name: 'v1.3.5',
        published_at: '2026-12-08T00:00:00Z',
        body: 'Public release notes',
        assets: [{
          id: 777,
          name: 'smarttech-pm.json',
          state: 'uploaded',
          size: 64,
          digest: 'sha256:' + 'a'.repeat(64),
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url).includes('/releases/assets/777')) {
      return new Response(Buffer.from('{"format":1}'), { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };
  try {
    // 1. Empty or placeholder token -> works cleanly for public repositories without Authorization header.
    const pub = githubSource('RoyalArm001/smarttech-pm', 'REPLACE_WITH_FINE_GRAINED_CONTENTS_READ_ONLY_TOKEN');
    const rel = await pub.latest();
    assert.equal(rel.version, '1.3.5');
    const bytes = await pub.download(rel);
    assert.equal(bytes.toString('utf8'), '{"format":1}');
    assert.equal(calls[0].headers.Authorization, undefined);
    assert.equal(calls[1].headers.Authorization, undefined);

    // 2. Explicit token -> attaches Bearer Authorization header for private repositories.
    const priv = githubSource('RoyalArm001/smarttech-pm', 'ghp_private_secret');
    await priv.latest();
    assert.equal(calls[2].headers.Authorization, 'Bearer ghp_private_secret');

    // 3. Invalid repo identifier still rejected.
    assert.throws(() => githubSource('invalid repo'), /owner\/name/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('dispatch.sh resolves CloudLinux nodevenv node and CRLF shared/node.path in minimal cron PATH', { skip: process.platform === 'win32' }, async t => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-dispatch-'));
  const appRoot = path.join(fakeHome, 'employees-app');
  const ctx = installation(appRoot);
  const id = randomUUID();
  const { cert, key } = makeSelfSignedCert(fakeHome);
  fs.mkdirSync(path.join(ctx.releases, id), { recursive: true });
  fs.writeFileSync(path.join(ctx.releases, id, 'version.json'), JSON.stringify({ version: '1.3.5' }));
  fs.writeFileSync(ctx.pointer, JSON.stringify({ current: id }));

  const nodeBinDir = path.join(fakeHome, 'nodevenv', 'employees-app', '22', 'bin');
  fs.mkdirSync(nodeBinDir, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(nodeBinDir, 'node'));

  const srv = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    res.end(JSON.stringify({ ok: true, version: '1.3.5', instance: id }));
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(async () => {
    await new Promise(r => srv.close(r));
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(ctx.shared, '.env'), `APP_URL=https://127.0.0.1:${srv.address().port}\n`);
  const envMinimal = {
    HOME: fakeHome,
    PATH: '/usr/bin:/bin',
    NODE_EXTRA_CA_CERTS: cert,
  };
  await execFileAsync('/bin/bash', [path.join(root, 'scripts/dispatch.sh'), 'health'], { env: envMinimal, timeout: 12000 });
  assert.ok(fs.existsSync(path.join(ctx.shared, 'node.path')));

  // Verify CRLF line endings in shared/node.path are stripped safely.
  fs.writeFileSync(path.join(ctx.shared, 'node.path'), `${process.execPath}\r\n`);
  await execFileAsync('/bin/bash', [path.join(root, 'scripts/dispatch.sh'), 'health'], { env: envMinimal, timeout: 12000 });
});

test('verifyInstalled and inspect accept valid legacy v1.3.x installed releases lacking newer v1.4.x modules', async t => {
  const relMod = await import('../../lib/release.mjs');
  const bundle = JSON.parse(pack(root));
  for (const newerFile of [
    'scripts/setup-access.mjs',
    'scripts/cleanup.mjs',
    'scripts/migrate-sqlite-to-mysql.mjs',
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
  ]) {
    delete bundle.files[newerFile];
  }
  for (const name of ['version.json', 'package.json', 'package-lock.json']) {
    const data = JSON.parse(Buffer.from(bundle.files[name], 'base64'));
    data.version = '1.3.10';
    if (name === 'version.json') data.schema = { target: 5, min: 5, max: 5, upgradeFrom: [0, 1, 3, 4, 5], compatibleDowngrade: [4] };
    if (data.packages) data.packages[''].version = '1.3.10';
    bundle.files[name] = Buffer.from(JSON.stringify(data)).toString('base64');
  }
  const bytes = Buffer.from(JSON.stringify(bundle));
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const release = { version: '1.3.10', digest, published: '2026-12-08T00:00:00Z', notes: '' };

  // Installing a brand-new bundle missing current modules must still reject cleanly
  assert.throws(() => inspect(bytes, release), /Incomplete release/);

  // Re-verifying an older installed release on disk during upgrade must pass SHA-256 verification
  const legacyParsed = relMod.inspect(bytes, release, { requireCurrentManifest: false });
  assert.equal(legacyParsed.meta.version, '1.3.10');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-legacy-up-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctx = installation(path.join(home, 'employees-app'));
  const oldId = randomUUID();
  const relDir = path.join(ctx.releases, oldId);
  for (const [name, buf] of legacyParsed.files) {
    const dst = path.join(relDir, name);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, buf);
    if (name.startsWith('public/')) {
      const distDst = path.join(relDir, 'dist', name);
      fs.mkdirSync(path.dirname(distDst), { recursive: true });
      fs.writeFileSync(distDst, buf);
    }
  }
  fs.mkdirSync(path.join(relDir, 'node_modules', 'generated-dependency'), { recursive: true });
  fs.writeFileSync(path.join(relDir, 'node_modules', 'generated-dependency', 'index.js'), 'module.exports = {};');
  const ops = openOperations(ctx.shared);
  try {
    const meta = await verifyInstalled(ctx, oldId, {
      byVersion: async () => release,
      download: async () => bytes,
    }, ops, true);
    assert.equal(meta.version, '1.3.10');
  } finally {
    ops.close();
  }
});
