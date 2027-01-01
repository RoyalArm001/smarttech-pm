import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { root, createTestMysqlDb, start } from '../helpers/helpers.mjs';
import { diagnosticHealth } from '../helpers/diagnostic-health.mjs';
import { installation, loadSharedEnv, runWorker, syncRuntimeBootstrap } from '../../lib/deployment.mjs';
import { pack } from '../../lib/release.mjs';
import { openOperations, save, setting } from '../../lib/operations.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../../src/db/mysql-db.mjs';
import { initializeMysqlSchema } from '../../src/db/mysql-schema.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { insertHashedAuditLog, verifyAuditLogChain } from '../../src/auth/audit-integrity.mjs';
import { upsertIntegration, getIntegrationWithSecrets } from '../../src/integrations/integrations-store.mjs';
import { verifyEncryptedBackup } from '../../src/db/backup.mjs';

test('genuine installed v1.10.2 worker upgrades with historical audit rows; new worker uses verified target backup before migration', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-installed-upgrade-'));
  const ctx = installation(path.join(temp, 'app'));
  const mysql = createTestMysqlDb('installed');
  const ops = openOperations(ctx.shared);
  let server;
  t.after(async () => { await server?.stop(); ops.close(); mysql.drop(); fs.rmSync(temp, { recursive: true, force: true }); });
  const oldDir = path.join(temp, 'legacy-source');
  fs.mkdirSync(oldDir);
  // This is the production tag's actual implementation, not today's code with its version relabeled.
  const archive = execFileSync('git', ['archive', '--format=tar', 'v1.10.2'], { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', oldDir], { input: archive });
  const { pack: oldPack, inspect: oldInspect } = await import(pathToFileURL(path.join(oldDir, 'lib/release.mjs')));
  const oldBytes = oldPack(oldDir);
  const oldRelease = { version: '1.10.2', digest: 'sha256:' + createHash('sha256').update(oldBytes).digest('hex') };
  const oldId = randomUUID();
  const oldInstalled = path.join(ctx.releases, oldId);
  for (const [name, bytes] of oldInspect(oldBytes, oldRelease).files) {
    const file = path.join(oldInstalled, name);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
    if (name.startsWith('public/')) {
      const dist = path.join(oldInstalled, 'dist', name);
      fs.mkdirSync(path.dirname(dist), { recursive: true }); fs.writeFileSync(dist, bytes);
    }
  }
  const envText = Object.entries({ ...mysql.env, APP_URL: 'https://example.invalid', TRUST_PROXY: '1', SUPER_ADMIN_ID: '1',
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'), AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex') }).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  fs.writeFileSync(path.join(ctx.shared, '.env'), envText);
  const cfg = loadConfig(loadSharedEnv(ctx));
  const appDb = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
  t.after(() => appDb.close());
  initializeMysqlSchema(appDb, mysql.database);
  appDb.run("INSERT INTO users(name,email,password_hash,access) VALUES ('Fixture','fixture@example.invalid','scrypt$0000000000000000$0000000000000000','admin')");
  insertHashedAuditLog(appDb, { action: 'legacy.fixture', status: 'warning', actorUserId: 1 });
  upsertIntegration(appDb, cfg, { userId: 1, provider: 'nextcloud', baseUrl: 'https://cloud.example.invalid',
    authType: 'admin_preconfigured', status: 'connected', loginName: 'CaseSensitiveUser', accessSecret: 'synthetic-existing-secret' });
  const credentials = appDb.get('SELECT access_secret_enc FROM user_integrations WHERE user_id = 1').access_secret_enc;
  syncRuntimeBootstrap(oldInstalled, ctx);
  fs.writeFileSync(ctx.pointer, JSON.stringify({ current: oldId, previous: null }));
  save(ops, 'release:' + oldId, oldRelease);
  fs.mkdirSync(path.join(ctx.shared, 'verified'), { recursive: true });
  fs.writeFileSync(path.join(ctx.shared, 'verified', oldId + '.json'), oldBytes);
  let bytes = pack(root);
  const targetVersion = JSON.parse(fs.readFileSync(path.join(root, 'version.json'))).version;
  let release = { version: targetVersion, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };

  const cloneBundle = (metaVer, pkgVer = metaVer) => {
    const b = JSON.parse(bytes.toString('utf8'));
    for (const [name, val] of [['version.json', metaVer], ['package.json', pkgVer], ['package-lock.json', pkgVer]]) {
      const meta = JSON.parse(Buffer.from(b.files[name], 'base64'));
      meta.version = val; if (meta.packages) meta.packages[''].version = val;
      b.files[name] = Buffer.from(JSON.stringify(meta)).toString('base64');
    }
    const buf = Buffer.from(JSON.stringify(b));
    return { bytes: buf, release: { version: metaVer, digest: 'sha256:' + createHash('sha256').update(buf).digest('hex') } };
  };
  const bridge = targetVersion === '2.5.3' ? { bytes, release } : cloneBundle('2.5.3', '2.5.3');
  const twoPartTarget = targetVersion === '2.5.3' ? cloneBundle('2.6', '2.6.0') : { bytes, release };

  // Genuine v1.10.2 rejects a direct 2-part target version and must transition via a 3-part 2.5.3 bridge containing the new updater.
  assert.throws(() => oldInspect(twoPartTarget.bytes, twoPartTarget.release), /Release version mismatch/);

  let activeBytes = twoPartTarget.bytes;
  let activeRelease = twoPartTarget.release;
  const services = {
    latest: async () => activeRelease,
    download: async r => (r.version === '1.10.2' ? oldBytes : (r.version === '2.5.3' ? bridge.bytes : activeBytes)),
    byVersion: async v => (v === '1.10.2' ? oldRelease : (v === '2.5.3' ? bridge.release : activeRelease)),
    health: async (_ctx, id) => {
      await server?.stop(); server = await start(path.join(ctx.root, 'app.js'), {});
      const response = await diagnosticHealth(server.url, ctx, { 'X-Forwarded-Proto': 'https' });
      const result = await response.json();
      assert.equal(response.status, 200); assert.equal(result.instance, id); assert.equal(result.ok, true);
    },
  };
  await services.health(ctx, oldId);
  save(ops, 'latest', bridge.release);
  const { runWorker: oldWorker } = await import(pathToFileURL(path.join(oldInstalled, 'lib/deployment.mjs')));
  await oldWorker(ctx, { ...services, latest: async () => bridge.release }, 'install');
  const bridged = JSON.parse(fs.readFileSync(ctx.pointer));
  assert.notEqual(bridged.current, oldId); assert.equal(bridged.previous, oldId);
  assert.equal(verifyAuditLogChain(appDb).ok, true);
  assert.equal(appDb.get('SELECT access_secret_enc FROM user_integrations WHERE user_id = 1').access_secret_enc, credentials);
  assert.equal(getIntegrationWithSecrets(appDb, cfg, 1, 'nextcloud').accessSecret, 'synthetic-existing-secret');
  assert.equal(verifyEncryptedBackup(path.join(cfg.backupsDir, setting(ops, 'backup').filename), cfg).ok, true);

  // Now upgrade from the 2.5.3 bridge to two-part v2.6 using the two-part-capable worker
  save(ops, 'latest', twoPartTarget.release);
  await runWorker(ctx, services, 'install');
  const upgraded = JSON.parse(fs.readFileSync(ctx.pointer));
  assert.notEqual(upgraded.current, bridged.current); assert.equal(upgraded.previous, bridged.current);
  assert.equal(verifyAuditLogChain(appDb).ok, true);
  assert.equal(appDb.get('SELECT access_secret_enc FROM user_integrations WHERE user_id = 1').access_secret_enc, credentials);
  assert.equal(getIntegrationWithSecrets(appDb, cfg, 1, 'nextcloud').accessSecret, 'synthetic-existing-secret');
  assert.equal(verifyEncryptedBackup(path.join(cfg.backupsDir, setting(ops, 'backup').filename), cfg).ok, true);

  // A verified next release deliberately fails its own backup. The new worker must run that script,
  // retain the active application and report backup (not run its own older import or migrate anyway).
  const bundle = JSON.parse(pack(root));
  for (const name of ['version.json', 'package.json', 'package-lock.json']) {
    const meta = JSON.parse(Buffer.from(bundle.files[name], 'base64'));
    meta.version = '9.0.0'; if (meta.packages) meta.packages[''].version = '9.0.0';
    bundle.files[name] = Buffer.from(JSON.stringify(meta)).toString('base64');
  }
  bundle.files['scripts/backup.mjs'] = Buffer.from("console.error(JSON.stringify({ok:false,phase:'backup',error:'TARGET_BACKUP_SENTINEL',table:'audit_logs',constraint:'fixture CHECK'})); process.exitCode=1;").toString('base64');
  activeBytes = Buffer.from(JSON.stringify(bundle));
  activeRelease = { version: '9.0.0', digest: 'sha256:' + createHash('sha256').update(activeBytes).digest('hex') };
  save(ops, 'latest', activeRelease);
  await assert.rejects(runWorker(ctx, services, 'install'), /TARGET_BACKUP_SENTINEL/);
  assert.deepEqual(JSON.parse(fs.readFileSync(ctx.pointer)), upgraded);
  assert.equal(setting(ops, 'lastFailure').phase, 'backup');
  assert.equal(setting(ops, 'lastFailure').table, 'audit_logs');
  assert.equal(setting(ops, 'failedRelease').retryable, false);
  assert.equal(fs.readFileSync(path.join(ctx.shared, '.env'), 'utf8'), envText);
  const finalHealth = await fetch(server.url + '/api/health', { headers: { 'X-Forwarded-Proto': 'https', Connection: 'close' } })
    .catch(() => fetch(server.url + '/api/health', { headers: { 'X-Forwarded-Proto': 'https', Connection: 'close' } }));
  assert.equal(finalHealth.status, 200);
});
