import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  installationStatus,
  runAutoUpdateCron,
  runCpanelGitSync,
} from '../../lib/autoupdate.mjs';
import { installation, readValidPointer, runWorker } from '../../lib/deployment.mjs';
import {
  autoUpdateScheduleDue,
  enqueue,
  openOperations,
  save,
  saveAutoUpdateSettings,
} from '../../lib/operations.mjs';
import { pack } from '../../lib/release.mjs';
import { nextPatchVersion } from '../../lib/versioning.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import { createTestMysqlDb, root } from '../helpers/helpers.mjs';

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

test('autoUpdateScheduleDue allows install immediately at any hour even right after a recent check', () => {
  const now = new Date('2026-12-16T20:00:00Z');
  const recentCheck = new Date('2026-12-16T19:58:00Z').toISOString();

  // preferredHourLocal === null ("Any hour") must remain installDue after /api/system/offer or check.sh updates lastCheckAt
  const anyHour = autoUpdateScheduleDue({
    enabled: true,
    autoInstall: true,
    intervalMinutes: 60,
    preferredHourLocal: null,
    timezoneOffsetMin: 240,
    windowMinutes: 60,
    lastCheckAt: recentCheck,
    lastAutoUpdateAt: null,
  }, now);
  assert.equal(anyHour.checkDue, false);
  assert.equal(anyHour.installDue, true);

  // 12-hour cooldown after an actual release install is still enforced
  const cooling = autoUpdateScheduleDue({
    enabled: true,
    autoInstall: true,
    intervalMinutes: 60,
    preferredHourLocal: null,
    timezoneOffsetMin: 240,
    windowMinutes: 60,
    lastCheckAt: recentCheck,
    lastAutoUpdateAt: new Date('2026-12-16T15:00:00Z').toISOString(),
  }, now);
  assert.equal(cooling.installDue, false);

  // Disabled auto-update never schedules checks or installs
  const disabled = autoUpdateScheduleDue({
    enabled: false,
    autoInstall: true,
    intervalMinutes: 60,
    preferredHourLocal: null,
    lastCheckAt: null,
    lastAutoUpdateAt: null,
  }, now);
  assert.deepEqual(disabled, { checkDue: false, installDue: false });
});

test('runAutoUpdateCron installs immediately after recent check, survives Git sync error, and avoids cooldown on Git-only sync', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-autosched-'));
  const bareOrigin = path.join(home, 'origin.git');
  const upstream = path.join(home, 'upstream');
  const reposDir = path.join(home, 'repositories');
  const cpanelRepo = path.join(reposDir, 'smarttech-pm');
  const appDir = path.join(home, 'employees-app');
  const ctx = installation(appDir);
  const mysql = createTestMysqlDb('aus');
  t.after(() => {
    mysql.drop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const baseVersion = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8')).version;
  const nextVersion = nextPatchVersion(baseVersion);
  const thirdVersion = nextPatchVersion(nextVersion);

  fs.mkdirSync(reposDir, { recursive: true });
  execFileSync('git', ['init', '--bare', bareOrigin]);
  execFileSync('git', ['clone', bareOrigin, upstream]);
  git(upstream, ['checkout', '-b', 'main']);
  fs.writeFileSync(path.join(upstream, 'README.md'), 'initial\n');
  git(upstream, ['add', 'README.md']);
  git(upstream, ['commit', '-m', 'chore: init']);
  git(upstream, ['push', '-u', 'origin', 'main']);
  execFileSync('git', ['--git-dir', bareOrigin, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  execFileSync('git', ['clone', bareOrigin, cpanelRepo]);

  fs.writeFileSync(path.join(ctx.shared, '.env'), [
    'NODE_ENV=production',
    'APP_URL=https://bebest.am',
    'TRUST_PROXY=1',
    'SUPER_ADMIN_ID=1',
    'ADMIN_EMAIL=auto@bebest.am',
    `ADMIN_PASSWORD=${randomUUID()}`,
    'DB_TYPE=mysql',
    `DB_HOST=${mysql.host}`,
    `DB_PORT=${mysql.port}`,
    `DB_NAME=${mysql.database}`,
    `DB_USER=${mysql.user}`,
    `DB_PASSWORD=${mysql.password}`,
    'SETUP_LOCKED=1',
    `DATA_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`,
    `AUTH_TOKEN_SECRET=${randomBytes(32).toString('hex')}`,
    `BACKUP_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`,
  ].join('\n') + '\n', { mode: 0o600 });

  let currentRelease = fixture(baseVersion);
  const services = {
    latest: async () => ({ version: currentRelease.version, digest: currentRelease.digest, published: '2026-12-16T10:00:00Z' }),
    download: async () => currentRelease.bytes,
    health: async (_ctxArg, id) => {
      assert.equal(readValidPointer(ctx)?.current, id);
    },
    repoDir: cpanelRepo,
  };

  await runWorker(ctx, services, 'deploy');
  const idBase = readValidPointer(ctx).current;

  // 1. Git-only commit (no new release): runAutoUpdateCron syncs Git without triggering 12-hour lastAutoUpdateAt cooldown
  fs.writeFileSync(path.join(upstream, 'README.md'), 'docs update\n');
  git(upstream, ['add', 'README.md']);
  git(upstream, ['commit', '-m', 'docs: update readme']);
  git(upstream, ['push', 'origin', 'main']);

  let ops = openOperations(ctx.shared);
  try {
    saveAutoUpdateSettings(ops, {
      enabled: true,
      autoInstall: true,
      syncGit: true,
      intervalMinutes: 60,
      preferredHourLocal: null,
      lastCheckAt: new Date(Date.now() - 120 * 60_000).toISOString(),
      lastAutoUpdateAt: null,
    });
  } finally {
    ops.close();
  }

  const gitOnlyRes = await runAutoUpdateCron(ctx, services);
  assert.equal(gitOnlyRes.ran, true);
  assert.equal(gitOnlyRes.action, 'auto_sync');
  assert.equal(readValidPointer(ctx).current, idBase);
  ops = openOperations(ctx.shared);
  try {
    assert.equal(installationStatus(ctx, ops).autoUpdate.lastAutoUpdateAt, null, 'Git-only sync must not lock out release auto-installs for 12h');
  } finally {
    ops.close();
  }

  // 2. New release appears & check already ran 1 minute ago (simulating GET /api/system/offer):
  //    runAutoUpdateCron must STILL install immediately at preferredHourLocal=null!
  currentRelease = fixture(nextVersion);
  ops = openOperations(ctx.shared);
  try {
    const recentIso = new Date().toISOString();
    save(ops, 'latest', { version: currentRelease.version, digest: currentRelease.digest, published: recentIso, checkedAt: recentIso });
    save(ops, 'checkedAt', recentIso);
    saveAutoUpdateSettings(ops, { lastCheckAt: recentIso });
  } finally {
    ops.close();
  }

  const installRes = await runAutoUpdateCron(ctx, services);
  assert.equal(installRes.ran, true);
  assert.equal(installRes.action, 'auto_install');
  const idNext = readValidPointer(ctx).current;
  assert.notEqual(idNext, idBase);
  ops = openOperations(ctx.shared);
  try {
    assert.ok(installationStatus(ctx, ops).autoUpdate.lastAutoUpdateAt, 'Actual release install must record lastAutoUpdateAt');
  } finally {
    ops.close();
  }

  // 3. Diverged local commit in cPanel Git repo breaks `git merge --ff-only`, but verified GitHub release must STILL install!
  fs.writeFileSync(path.join(upstream, 'README.md'), 'upstream diverged\n');
  git(upstream, ['add', 'README.md']);
  git(upstream, ['commit', '-m', 'chore: upstream change']);
  git(upstream, ['push', 'origin', 'main']);

  fs.writeFileSync(path.join(cpanelRepo, 'LOCAL_CONFLICT.txt'), 'diverged\n');
  git(cpanelRepo, ['add', 'LOCAL_CONFLICT.txt']);
  git(cpanelRepo, ['commit', '-m', 'local diverged commit']);

  currentRelease = fixture(thirdVersion);
  await runCpanelGitSync(ctx, services, { actor: 'auto-schedule' });
  const idThird = readValidPointer(ctx).current;
  assert.notEqual(idThird, idNext, 'Non-fast-forward Git error must not abort verified release installation');
});

test('in-app triggerAutoUpdateSweep spawns detached worker with resolved PATH and worker.log', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-sweep-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const deploymentRoot = path.join(temp, 'employees-app');
  const shared = path.join(deploymentRoot, 'shared');
  const releases = path.join(deploymentRoot, 'releases');
  const fakeAppRoot = path.join(temp, 'fake-release');
  const fakeNodeDir = path.join(temp, 'nodevenv', 'bin');
  fs.mkdirSync(path.join(shared, 'logs'), { recursive: true });
  fs.mkdirSync(releases, { recursive: true });
  fs.mkdirSync(path.join(fakeAppRoot, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(fakeAppRoot, 'lib'), { recursive: true });
  fs.mkdirSync(fakeNodeDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'lib', 'operations.mjs'), path.join(fakeAppRoot, 'lib', 'operations.mjs'));
  fs.copyFileSync(path.join(root, 'lib', 'versioning.mjs'), path.join(fakeAppRoot, 'lib', 'versioning.mjs'));
  fs.copyFileSync(path.join(root, 'version.json'), path.join(fakeAppRoot, 'version.json'));
  fs.writeFileSync(path.join(shared, 'node.path'), path.join(fakeNodeDir, 'node') + '\n');

  const markerFile = path.join(temp, 'worker-ran.json');
  fs.writeFileSync(
    path.join(fakeAppRoot, 'scripts', 'worker.mjs'),
    `import fs from 'node:fs';
console.log('FAKE_WORKER_BOOT_LOG');
fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  root: process.env.SMARTTECH_ROOT,
  path: process.env.PATH,
  home: process.env.HOME,
}));
`
  );

  const ops = openOperations(shared);
  try {
    saveAutoUpdateSettings(ops, {
      enabled: true,
      autoInstall: true,
      intervalMinutes: 60,
      preferredHourLocal: null,
      lastCheckAt: new Date().toISOString(),
      lastAutoUpdateAt: null,
    });
    save(ops, 'latest', { version: '9.9.9', digest: 'sha256:' + 'b'.repeat(64) });
  } finally {
    ops.close();
  }

  const fakeDb = { get: () => null, all: () => [], run: () => ({ changes: 0 }), appendAuditLog: () => {} };
  const fakeCfg = {
    isTest: true,
    setupMode: false,
    deploymentRoot,
    sharedDir: shared,
    appRoot: fakeAppRoot,
    repoRoot: null,
    dataRoot: shared,
    backupsDir: path.join(shared, 'backups'),
    uploadsDir: path.join(shared, 'uploads'),
    logsDir: path.join(shared, 'logs'),
    authSecret: randomBytes(32),
    dataKey: randomBytes(32),
    backupKey: randomBytes(32),
    cookieSecure: false,
    trustProxy: false,
    trustedProxies: new Set(),
    corsOrigins: new Set(),
    allowedHosts: new Set(['localhost']),
    integrations: {},
    smtp: {},
    mcp: {},
  };

  const routes = createRoutes(fakeDb, fakeCfg, {});
  const res = await routes.triggerAutoUpdateSweep({ allowInTest: true });
  assert.equal(res.triggered, true);
  assert.equal(res.reason, 'install_due');

  // Wait up to 5s for the detached fake worker to write markerFile and worker.log
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(markerFile) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(fs.existsSync(markerFile), 'Detached worker must execute');
  const ran = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert.deepEqual(ran.argv, ['cron', deploymentRoot]);
  assert.equal(ran.root, deploymentRoot);
  assert.ok(ran.path.includes(fakeNodeDir), 'Worker PATH must include shared/node.path directory');
  assert.ok(ran.path.includes(path.dirname(process.execPath)), 'Worker PATH must include Node execPath directory');
  assert.ok(ran.home, 'Worker env must include HOME');

  const logPath = path.join(shared, 'logs', 'worker.log');
  assert.ok(fs.existsSync(logPath), 'Worker stdout/stderr must be logged to shared/logs/worker.log');
  assert.match(fs.readFileSync(logPath, 'utf8'), /FAKE_WORKER_BOOT_LOG/);

  // Quarantine must prevent spawning
  const opsQ = openOperations(shared);
  try {
    save(opsQ, 'failedRelease', { version: '9.9.9', digest: 'sha256:' + 'b'.repeat(64), reason: 'Build failed', phase: 'building', retryable: false });
  } finally {
    opsQ.close();
  }
  const resQ = await routes.triggerAutoUpdateSweep({ allowInTest: true });
  assert.equal(resQ.triggered, false);

  // Queued job must still trigger worker to rescue pending jobs
  const opsQueue = openOperations(shared);
  try {
    enqueue(opsQueue, 'check', '1');
  } finally {
    opsQueue.close();
  }
  const resQueue = await routes.triggerAutoUpdateSweep({ allowInTest: true });
  assert.equal(resQueue.triggered, true);
  assert.equal(resQueue.reason, 'queued_job');
  // Allow the second detached fake worker to finish writing & close worker.log before Windows temp cleanup
  fs.rmSync(markerFile, { force: true });
  const deadline2 = Date.now() + 5000;
  while (!fs.existsSync(markerFile) && Date.now() < deadline2) {
    await new Promise(r => setTimeout(r, 50));
  }
  await new Promise(r => setTimeout(r, 100));
});
