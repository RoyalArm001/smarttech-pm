import { diagnosticHealth } from '../helpers/diagnostic-health.mjs';
import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runCpanelGitSync,
  runHealthWatchdogWithSelfHeal,
  installationStatus,
  verifyRuntimeMysqlHealth,
} from '../../lib/autoupdate.mjs';
import { installation, readValidPointer, runWorker } from '../../lib/deployment.mjs';
import {
  autoUpdateScheduleDue,
  openOperations,
  saveAutoUpdateSettings,
  statusOf,
} from '../../lib/operations.mjs';
import { pack } from '../../lib/release.mjs';
import { nextPatchVersion } from '../../lib/versioning.mjs';
import { createEncryptedBackup, restoreEncryptedBackup } from '../../src/db/backup.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { generateTotpCode, hashPasswordSync } from '../../src/auth/crypto.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../../src/db/mysql-db.mjs';
import { createTestMysqlDb, root, start } from '../helpers/helpers.mjs';

function fixture(version) {
  const bundle = JSON.parse(pack(root));
  for (const name of ['version.json', 'package.json', 'package-lock.json']) {
    const data = JSON.parse(Buffer.from(bundle.files[name], 'base64'));
    data.version = version;
    if (data.packages) data.packages[''].version = version;
    bundle.files[name] = Buffer.from(JSON.stringify(data)).toString('base64');
  }
  const bytes = Buffer.from(JSON.stringify(bundle));
  return { bytes, version, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'SmartTech CI',
      GIT_AUTHOR_EMAIL: 'ci@bebest.am',
      GIT_COMMITTER_NAME: 'SmartTech CI',
      GIT_COMMITTER_EMAIL: 'ci@bebest.am',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

test('cPanel Git update detection, fast-forward sync, ISO timestamps and auto-update schedule', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-gitupd-'));
  const bareOrigin = path.join(home, 'origin.git');
  const upstreamWork = path.join(home, 'upstream');
  const reposDir = path.join(home, 'repositories');
  const cpanelRepo = path.join(reposDir, 'smarttech-pm');
  const appDir = path.join(home, 'employees-app');
  const ctx = installation(appDir);
  const mysql1 = createTestMysqlDb('au1');
  let server;
  t.after(async () => {
    await server?.stop();
    mysql1.drop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const baseVersion = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8')).version;
  const nextVersion = nextPatchVersion(baseVersion);

  // 1. Set up bare remote, upstream authoring repo, and cPanel clone in $HOME/repositories/smarttech-pm
  fs.mkdirSync(reposDir, { recursive: true });
  execFileSync('git', ['init', '--bare', bareOrigin]);
  execFileSync('git', ['clone', bareOrigin, upstreamWork]);
  git(upstreamWork, ['checkout', '-b', 'main']);
  fs.writeFileSync(path.join(upstreamWork, 'version.json'), JSON.stringify({ version: baseVersion }));
  git(upstreamWork, ['add', 'version.json']);
  git(upstreamWork, ['commit', '-m', `chore: initial v${baseVersion}`]);
  git(upstreamWork, ['tag', `v${baseVersion}`]);
  git(upstreamWork, ['push', '-u', 'origin', 'main', '--tags']);
  execFileSync('git', ['--git-dir', bareOrigin, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  execFileSync('git', ['clone', bareOrigin, cpanelRepo]);

  const dataKey = randomBytes(32).toString('hex');
  const authSecret = randomBytes(32).toString('hex');
  const backupKey = randomBytes(32).toString('hex');
  const adminPw = 'AutoUpdateAdmin_2026!';
  fs.writeFileSync(path.join(ctx.shared, '.env'), [
    'NODE_ENV=production',
    'APP_URL=https://bebest.am',
    'TRUST_PROXY=1',
    'REQUIRE_MFA_FOR_PRIVILEGED=0',
    'HTTPS_REDIRECT=0',
    'COOKIE_SECURE=0',
    'SUPER_ADMIN_ID=1',
    'ADMIN_EMAIL=admin@bebest.am',
    `ADMIN_PASSWORD=${adminPw}`,
    'DB_TYPE=mysql',
    `DB_HOST=${mysql1.host}`,
    `DB_PORT=${mysql1.port}`,
    `DB_NAME=${mysql1.database}`,
    `DB_USER=${mysql1.user}`,
    `DB_PASSWORD=${mysql1.password}`,
    'SETUP_LOCKED=1',
    `DATA_ENCRYPTION_KEY=${dataKey}`,
    `AUTH_TOKEN_SECRET=${authSecret}`,
    `BACKUP_ENCRYPTION_KEY=${backupKey}`,
  ].join('\n') + '\n', { mode: 0o600 });

  let currentRelease = fixture(baseVersion);
  const services = {
    latest: async () => ({ version: currentRelease.version, digest: currentRelease.digest, published: '2026-12-09T10:00:00Z', notes: 'Release notes' }),
    download: async () => currentRelease.bytes,
    health: async (_ctxArg, id) => {
      assert.ok(readValidPointer(ctx).current === id);
    },
  };

  await runWorker(ctx, services, 'deploy');

  // 2. Push a new commit + nextVersion tag to origin so cPanel Git checkout falls behind by 1 commit
  fs.writeFileSync(path.join(upstreamWork, 'version.json'), JSON.stringify({ version: nextVersion }));
  git(upstreamWork, ['add', 'version.json']);
  git(upstreamWork, ['commit', '-m', `fix: auto-update sync v${nextVersion}`]);
  git(upstreamWork, ['tag', `v${nextVersion}`]);
  git(upstreamWork, ['push', 'origin', 'main', '--tags']);
  currentRelease = fixture(nextVersion);

  // 3. Check reports BOTH GitHub Release update AND Git origin/main +1 commit with ISO UTC timestamps
  await runWorker(ctx, services, 'check');
  let ops = openOperations(ctx.shared);
  let st = statusOf(ops);
  ops.close();
  assert.ok(st.checkedAt?.endsWith('Z'), 'checkedAt must be ISO UTC');
  assert.ok(st.history[0].created.endsWith('Z'), 'history timestamps must be normalized ISO UTC');
  assert.ok(st.logs[0].at.endsWith('Z'), 'log timestamps must be normalized ISO UTC');
  assert.equal(st.available, true);
  assert.equal(st.git.available, true);
  assert.equal(st.git.commitsAhead, 1);
  assert.equal(st.git.updateAvailable, true);
  assert.equal(st.git.latestTag, `v${nextVersion}`);

  // 4. cPanel Git + Release Sync fast-forwards $HOME/repositories/smarttech-pm and installs verified v1.4.1
  await runCpanelGitSync(ctx, services, { actor: 'super_admin' });
  ops = openOperations(ctx.shared);
  st = statusOf(ops);
  assert.equal(st.git.commitsAhead, 0);
  assert.equal(st.git.updateAvailable, false);
  assert.ok(fs.existsSync(path.join(ctx.root, 'tmp', 'restart.txt')));

  // 5. Verify Timezone-Aware Maintenance Window Logic (e.g. UTC+4 Asia/Yerevan -> 03:15 local == 23:15 UTC)
  const savedCfg = saveAutoUpdateSettings(ops, {
    enabled: true,
    autoInstall: true,
    intervalMinutes: 30,
    preferredHourLocal: 3,
    timezoneOffsetMin: 240,
    windowMinutes: 60,
    selfHeal: true,
    lastCheckAt: '2026-12-09T20:00:00Z',
  });
  // Allow immediate login/API verification below without sleeping 60s for the maintenance hold window.
  ops.prepare("UPDATE jobs SET created=datetime('now','-2 minutes'),finished=datetime('now','-1 minute') WHERE state IN ('done','failed')").run();
  ops.close();
  assert.equal(savedCfg.timezoneOffsetMin, 240);
  const dueInside = autoUpdateScheduleDue(savedCfg, new Date('2026-12-09T23:15:00Z'));
  assert.equal(dueInside.checkDue, true);
  assert.equal(dueInside.installDue, true);
  const dueOutside = autoUpdateScheduleDue(savedCfg, new Date('2026-12-09T12:15:00Z'));
  assert.equal(dueOutside.installDue, false);

  // 6. Live API PUT /api/system/settings & RBAC verification
  server = await start(path.join(ctx.root, 'app.js'), {});
  const hdr = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' };
  const login = await fetch(server.url + '/api/v1/login', {
    method: 'POST',
    headers: { ...hdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@bebest.am', password: adminPw, clientType: 'web' }),
  });
  assert.equal(login.status, 200);
  const loginJson = await login.json();
  let cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  let csrf = loginJson.csrfToken;
  if (loginJson.mfaSetupRequired) {
    const mfaSetup = await (await fetch(server.url + '/api/v1/auth/mfa/setup', {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf, 'X-Requested-With': 'fetch' },
      body: JSON.stringify({ currentPassword: adminPw }),
    })).json();
    const mfaRes = await fetch(server.url + '/api/v1/auth/mfa/confirm', {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf, 'X-Requested-With': 'fetch' },
      body: JSON.stringify({ code: generateTotpCode(mfaSetup.secret) }),
    });
    assert.equal(mfaRes.status, 200);
    const mfaJson = await mfaRes.json();
    cookie = mfaRes.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') || cookie;
    csrf = mfaJson.csrfToken || csrf;
  }

  const updSet = await fetch(server.url + '/api/v1/system/settings', {
    method: 'PUT',
    headers: { ...hdr, 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf, 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ enabled: true, autoInstall: false, intervalMinutes: 45, preferredHourLocal: 4, timezoneOffsetMin: 240, selfHeal: true, syncGit: true }),
  });
  assert.equal(updSet.status, 200);
  const sysJson = await updSet.json();
  assert.equal(sysJson.autoUpdate.intervalMinutes, 45);
  assert.equal(sysJson.autoUpdate.preferredHourLocal, 4);
  assert.ok(sysJson.serverTimeUtc.endsWith('Z'));
});

test('Self-Recovery: boot crash auto-rollback, watchdog HTTP 500 auto-rollback, 503 DB guard & SQLite backup restore into MySQL', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-selfheal-'));
  const appDir = path.join(home, 'employees-app');
  const ctx = installation(appDir);
  const mysql2 = createTestMysqlDb('au2');
  let server;
  t.after(async () => {
    await server?.stop();
    mysql2.drop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const dataKey = randomBytes(32).toString('hex');
  const authSecret = randomBytes(32).toString('hex');
  const backupKey = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(ctx.shared, '.env'), [
    'NODE_ENV=production',
    'APP_URL=https://bebest.am',
    'TRUST_PROXY=1',
    'HTTPS_REDIRECT=0',
    'COOKIE_SECURE=0',
    'SUPER_ADMIN_ID=1',
    'ADMIN_EMAIL=heal@bebest.am',
    `ADMIN_PASSWORD=${randomUUID()}`,
    'DB_TYPE=mysql',
    `DB_HOST=${mysql2.host}`,
    `DB_PORT=${mysql2.port}`,
    `DB_NAME=${mysql2.database}`,
    `DB_USER=${mysql2.user}`,
    `DB_PASSWORD=${mysql2.password}`,
    'SETUP_LOCKED=1',
    `DATA_ENCRYPTION_KEY=${dataKey}`,
    `AUTH_TOKEN_SECRET=${authSecret}`,
    `BACKUP_ENCRYPTION_KEY=${backupKey}`,
  ].join('\n') + '\n', { mode: 0o600 });

  let rel = fixture('1.6.0');
  const services = {
    latest: async () => ({ version: rel.version, digest: rel.digest, published: '2026-12-09T10:00:00Z' }),
    download: async () => rel.bytes,
    health: async () => {},
  };

  await runWorker(ctx, services, 'deploy');
  const id1 = JSON.parse(fs.readFileSync(ctx.pointer, 'utf8')).current;

  rel = fixture('1.6.1');
  await runWorker(ctx, services, 'check');
  await runWorker(ctx, services, 'install');
  const id2 = JSON.parse(fs.readFileSync(ctx.pointer, 'utf8')).current;
  assert.notEqual(id2, id1);

  // 1. Inject startup crash into id2 server.mjs -> app.js must automatically boot id1 instead of HTTP 500!
  const brokenServerPath = path.join(ctx.releases, id2, 'server.mjs');
  const origServerCode = fs.readFileSync(brokenServerPath, 'utf8');
  fs.writeFileSync(brokenServerPath, `throw new Error('Simulated v1.6.1 boot crash');\n${origServerCode}`);
  server = await start(path.join(ctx.root, 'app.js'), {});
  const h = await diagnosticHealth(server.url, ctx, { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' });
  assert.equal(h.status, 200);
  const hj = await h.json();
  assert.equal(hj.instance, id1, 'Boot crash self-recovery must roll back active release to healthy id1');
  assert.equal(JSON.parse(fs.readFileSync(ctx.pointer, 'utf8')).current, id1);
  await server.stop();
  server = undefined;
  fs.writeFileSync(brokenServerPath, origServerCode);

  // 2. Watchdog self-heal on live HTTP 500 -> rolls back id2 to previous id1; transient DB 503 skips rollback
  fs.writeFileSync(ctx.pointer, JSON.stringify({ current: id2, previous: id1 }));
  const dbOutageRes = await runHealthWatchdogWithSelfHeal(ctx, {
    ...services,
    quickHealth: async () => ({ ok: false, databaseUnavailable: true, status: 503 }),
  }, 'https://bebest.am', { forceProbe: true });
  assert.equal(dbOutageRes.skippedRollback, true);
  assert.equal(JSON.parse(fs.readFileSync(ctx.pointer, 'utf8')).current, id2);

  const wdRes = await runHealthWatchdogWithSelfHeal(ctx, {
    ...services,
    quickHealth: async () => ({ ok: false }),
  }, 'https://bebest.am', { forceProbe: true });
  assert.equal(wdRes.recovered, true);
  assert.ok(['auto_rollback', 'auto_recover'].includes(wdRes.kind));
  assert.equal(JSON.parse(fs.readFileSync(ctx.pointer, 'utf8')).current, id1);

  // 3. MySQL health verification + encrypted SQLite backup creation & recovery into MySQL
  assert.equal(verifyRuntimeMysqlHealth(ctx).ok, true);
  const cfg = loadConfig({
    NODE_ENV: 'production',
    SHARED_DIR: ctx.shared,
    ...mysql2.env,
    DATA_ENCRYPTION_KEY: dataKey,
    AUTH_TOKEN_SECRET: authSecret,
    BACKUP_ENCRYPTION_KEY: backupKey,
  });
  const mdb = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
  try {
    mdb.run(
      "INSERT INTO users (name, title, email, password_hash, access, must_change_password) VALUES ('Important Employee', 'Eng', 'emp@bebest.am', ?, 'employee', 0)",
      hashPasswordSync('EmpStrong#Pass2026!')
    );
    const snap = createEncryptedBackup(mdb, cfg, { kind: 'weekly', verifyAfter: true });
    assert.equal(snap.verified, true);
    mdb.run("DELETE FROM users WHERE email = 'emp@bebest.am'");
    assert.equal(mdb.get("SELECT email FROM users WHERE email = 'emp@bebest.am'"), undefined);
    const restored = restoreEncryptedBackup(snap.filePath, cfg, { liveDb: mdb, confirm: true, forceOverwrite: true });
    assert.equal(restored.ok, true);
    assert.equal(mdb.get("SELECT email FROM users WHERE email = 'emp@bebest.am'")?.email, 'emp@bebest.am');
  } finally {
    mdb.close();
  }

  // A runtime-unhealthy release must not immediately reinstall after watchdog rollback.
  await runCpanelGitSync(ctx, services, { actor: 'super_admin' });
  const opsNoop = openOperations(ctx.shared);
  try {
    const stNoop = installationStatus(ctx, opsNoop);
    assert.equal(stNoop.current, '1.6.0');
    assert.equal(stNoop.available, true);
    assert.equal(stNoop.failedRelease.version, '1.6.1');
    assert.equal(stNoop.failedRelease.phase, 'health');
    assert.equal(stNoop.history[0].action, 'sync');
    assert.equal(stNoop.history[0].state, 'done');
    assert.match(stNoop.history[0].step, /карантин/);
    assert.equal(JSON.parse(fs.readFileSync(ctx.pointer)).current, id1);
    // N02: A genuinely up-to-date sync also remains a no-op (latest equals active).
    rel = fixture('1.6.0');
    await runCpanelGitSync(ctx, services, { actor: 'super_admin' });
    const current = installationStatus(ctx, opsNoop);
    assert.equal(current.available, false);
    assert.equal(current.history[0].action, 'sync');
    assert.equal(current.history[0].state, 'done');
    assert.equal(JSON.parse(fs.readFileSync(ctx.pointer)).current, id1);
  } finally {
    opsNoop.close();
  }

  // N03: Setup Mode health response must prevent automatic rollback
  const setupCtx = installation(path.join(home, 'setup-mode-app'));
  fs.mkdirSync(path.join(setupCtx.releases, id2), { recursive: true });
  fs.writeFileSync(path.join(setupCtx.releases, id2, 'version.json'), JSON.stringify({ version: '1.8.1' }));
  fs.writeFileSync(path.join(setupCtx.shared, '.env'), 'NODE_ENV=production\nAPP_URL=https://bebest.am\nDB_TYPE=mysql\nDB_HOST=127.0.0.1\nDB_NAME=pending\n');
  fs.writeFileSync(setupCtx.pointer, JSON.stringify({ current: id2, previous: id1 }));
  const setupWd = await runHealthWatchdogWithSelfHeal(setupCtx, {
    quickHealth: async () => ({ ok: false, setupRequired: true, status: 503 }),
  }, 'https://bebest.am', { forceProbe: true });
  assert.equal(setupWd.skippedRollback, true);
  assert.equal(setupWd.reason, 'SETUP_REQUIRED');
  assert.equal(JSON.parse(fs.readFileSync(setupCtx.pointer, 'utf8')).current, id2);
});
