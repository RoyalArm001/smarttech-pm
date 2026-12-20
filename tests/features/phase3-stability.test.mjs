import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../src/core/app.mjs';
import { computeAuditHashV2 } from '../../src/auth/audit-integrity.mjs';
import { evaluateHealthResponse } from '../../lib/health-protocol.mjs';
import { admitRequest } from '../../lib/maintenance.mjs';
import { openOperations, enqueue, save, saveAutoUpdateSettings, statusOf } from '../../lib/operations.mjs';
import { installation, readValidPointer, runWorker } from '../../lib/deployment.mjs';
import { runAutoUpdateCron } from '../../lib/autoupdate.mjs';
import { pack } from '../../lib/release.mjs';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';

function reqJson(baseUrl, pathname, { method = 'GET', body, cookie = '', csrf = '', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathname, baseUrl);
    const reqHeaders = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https', ...headers };
    if (cookie) reqHeaders.Cookie = cookie;
    if (csrf) reqHeaders['X-CSRF-Token'] = csrf;
    let payload = null;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(u, { method, headers: reqHeaders }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function cookieHeader(setCookie) {
  const items = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  return items.map(s => String(s).split(';')[0]).filter(Boolean).join('; ');
}

test('Phase 3 (N02, H07, M04, M07, M11, L01): stability, localized push/notifications, full SQL audit & tamper alerts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-phase3-'));
  const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-phase3-shared-'));
  const mysql = createTestMysqlDb('phase3');
  let app;
  t.after(async () => {
    await app?.stop().catch(() => {});
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(sharedDir, { recursive: true, force: true });
  });

  const adminPass = 'SuperStrong#Phase3Admin2026!';
  app = createApp({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    APP_URL: 'https://bebest.am',
    SMARTTECH_DATA_DIR: dir,
    SHARED_DIR: sharedDir,
    ...mysql.env,
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: 'admin@bebest.am',
    ADMIN_PASSWORD: adminPass,
  }, { skipMigrationBackup: true });
  await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.server.address().port}`;

  // H07: unified evaluateHealthResponse on live app /api/v1/health
  const pubHealth = await reqJson(base, '/api/v1/health');
  assert.equal(pubHealth.status, 200);
  const evalPub = evaluateHealthResponse(pubHealth.status, pubHealth.json, {
    instance: pubHealth.json.instance,
    version: pubHealth.json.version,
    secure: false,
  });
  assert.equal(evalPub.ok, true);
  assert.equal(evalPub.ready, true);

  // N02: staging phase (progress < 70) must NOT activate blocking maintenance
  const opsDb = openOperations(sharedDir);
  try {
    const opId = enqueue(opsDb, 'install', 'Phase3Test');
    opsDb.prepare("UPDATE jobs SET state='running',progress=50 WHERE id=?").run(opId);
    const stageLease = admitRequest(sharedDir);
    assert.equal(stageLease.status.active, false, 'staging below 70% must keep HTTP operational');
    stageLease.release();
    opsDb.prepare("UPDATE jobs SET state='running',progress=72 WHERE id=?").run(opId);
    assert.equal(admitRequest(sharedDir).status.active, true, 'cutover at >=70% must enable maintenance mode');
  } finally {
    opsDb.close();
  }

  // Login as Super Admin
  const saLogin = await reqJson(base, '/api/v1/login', {
    method: 'POST',
    body: { email: 'admin@bebest.am', password: adminPass },
  });
  assert.equal(saLogin.status, 200, saLogin.text);
  const saCookie = cookieHeader(saLogin.headers['set-cookie']);
  const saCsrf = saLogin.json.csrfToken;

  // Create Armenian-speaking employee & English-speaking employee
  const createUser = async (name, email, preferredLanguage) => {
    const res = await reqJson(base, '/api/v1/users', {
      method: 'POST',
      cookie: saCookie,
      csrf: saCsrf,
      body: { name, email, access: 'employee', nationality: 'AM', preferredLanguage },
    });
    assert.equal(res.status, 200, res.text);
    setTestUserPassword(app.db, res.json.id, 'EmpUser#Phase3_2026!');
    return res.json;
  };
  const hyUser = await createUser('Արամ Հայկ', 'aram@bebest.am', 'hy');
  const enUser = await createUser('Jane Smith', 'jane@bebest.am', 'en');

  // M11: Native push token registration validation + persistence
  const enLogin = await reqJson(base, '/api/v1/login', {
    method: 'POST',
    body: { email: 'jane@bebest.am', password: 'EmpUser#Phase3_2026!', clientType: 'mobile' },
  });
  assert.equal(enLogin.status, 200);
  const enAuth = { Authorization: `Bearer ${enLogin.json.accessToken}` };

  const badPush = await reqJson(base, '/api/v1/push/mobile/register', {
    method: 'POST',
    headers: enAuth,
    body: { token: 'invalid-token', platform: 'android' },
  });
  assert.equal(badPush.status, 400);

  const okPush = await reqJson(base, '/api/v1/push/mobile/register', {
    method: 'POST',
    headers: enAuth,
    body: { token: 'ExpoPushToken[Phase3TestDevice98765]', platform: 'android', enabled: true },
  });
  assert.equal(okPush.status, 200, okPush.text);
  assert.equal(okPush.json.registered, true);
  assert.equal(okPush.json.platform, 'android');
  const prefRow = app.db.get('SELECT mobile_push_token, mobile_platform FROM notification_preferences WHERE user_id = ?', enUser.id);
  assert.equal(prefRow?.mobile_push_token, 'ExpoPushToken[Phase3TestDevice98765]');
  assert.equal(prefRow?.mobile_platform, 'android');

  // M07 + M11: Deferred comment notification -> manual dispatch -> recipient localization -> duplicate suppression
  const projRes = await reqJson(base, '/api/v1/projects', {
    method: 'POST',
    cookie: saCookie,
    csrf: saCsrf,
    body: { name: 'Phase3 Core', memberIds: [hyUser.id, enUser.id] },
  });
  assert.equal(projRes.status, 200, projRes.text);
  const taskRes = await reqJson(base, '/api/v1/tasks', {
    method: 'POST',
    cookie: saCookie,
    csrf: saCsrf,
    body: {
      projectId: projRes.json.id,
      title: 'Check Notifications & Localization',
      status: 'progress',
      priority: 'high',
      assigneeId: hyUser.id,
      coassignees: [enUser.id],
    },
  });
  assert.equal(taskRes.status, 200, taskRes.text);
  app.db.run('DELETE FROM notifications');

  const cmtRes = await reqJson(base, `/api/v1/tasks/${taskRes.json.id}/comments`, {
    method: 'POST',
    cookie: saCookie,
    csrf: saCsrf,
    body: { body: 'Please review the attached specification', mentionIds: [hyUser.id, enUser.id], deferNotify: true },
  });
  assert.equal(cmtRes.status, 200, cmtRes.text);
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM notifications')?.n || 0, 0, 'deferNotify=true must suppress immediate notification');

  const notifyRes = await reqJson(base, `/api/v1/tasks/${taskRes.json.id}/comments/${cmtRes.json.id}/notify`, {
    method: 'POST',
    cookie: saCookie,
    csrf: saCsrf,
    body: {},
  });
  assert.equal(notifyRes.status, 200, notifyRes.text);
  assert.equal(notifyRes.json.notified, 2);

  const hyNotif = app.db.get('SELECT title, body FROM notifications WHERE user_id = ?', hyUser.id);
  const enNotif = app.db.get('SELECT title, body FROM notifications WHERE user_id = ?', enUser.id);
  assert.ok(hyNotif?.title.includes('Ձեզ նշել են առաջադրանքում'), `expected hy notification title, got: ${hyNotif?.title}`);
  assert.ok(enNotif?.title.includes('You were mentioned in task'), `expected en notification title, got: ${enNotif?.title}`);

  // Calling /notify again within 45s window must deduplicate rather than duplicate notifications
  const notifyDup = await reqJson(base, `/api/v1/tasks/${taskRes.json.id}/comments/${cmtRes.json.id}/notify`, {
    method: 'POST',
    cookie: saCookie,
    csrf: saCsrf,
    body: {},
  });
  assert.equal(notifyDup.status, 200);
  assert.equal(notifyDup.json.notified, 0);
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM notifications WHERE task_id = ?', taskRes.json.id)?.n || 0, 2);

  // L01 + M04: Insert >2060 valid hash-chained rows (with >500 incidents) and verify NO 400/2000 row truncation
  let prevHash = app.db.get('SELECT entry_hash FROM audit_logs ORDER BY id DESC LIMIT 1')?.entry_hash || 'GENESIS';
  const baseTs = Date.now();
  const batchRows = [];
  for (let i = 0; i < 2060; i++) {
    const isIncident = i < 520;
    const action = isIncident ? 'auth.login_failed' : 'task.viewed';
    const status = isIncident ? 'failure' : 'success';
    const ts = new Date(baseTs + i).toISOString();
    const ipAddress = '127.0.0.10';
    const userAgent = 'Phase3AuditAgent/1.0';
    const targetType = 'audit_test';
    const targetId = String(i + 1);
    const entryHash = computeAuditHashV2({
      ts,
      actorUserId: enUser.id,
      actorRole: 'employee',
      action,
      targetType,
      targetId,
      status,
      ipAddress,
      userAgent,
      detailsJson: null,
    }, prevHash);
    batchRows.push([ts, enUser.id, 'employee', action, targetType, targetId, status, ipAddress, userAgent, null, prevHash, entryHash]);
    prevHash = entryHash;
  }
  const chunkSize = 500;
  for (let start = 0; start < batchRows.length; start += chunkSize) {
    const slice = batchRows.slice(start, start + chunkSize);
    const placeholders = slice.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?)').join(',');
    app.db.run(
      `INSERT INTO audit_logs (ts, actor_user_id, actor_role, action, target_type, target_id, status, ip_address, user_agent, details_json, prev_hash, entry_hash) VALUES ${placeholders}`,
      ...slice.flat()
    );
  }

  const verifyClean = await reqJson(base, '/api/v1/admin/audit-logs/verify?limit=5000', { cookie: saCookie });
  assert.equal(verifyClean.status, 200, verifyClean.text);
  assert.equal(verifyClean.json.healthy, true);
  assert.equal(verifyClean.json.ok, true);
  assert.ok(verifyClean.json.totalRows >= 2060);

  const secOverview = await reqJson(base, '/api/v1/admin/security/overview', { cookie: saCookie });
  assert.equal(secOverview.status, 200, secOverview.text);
  assert.ok(secOverview.json.incidentCounts.totalAllTime >= 520, `expected >=520 full-table incidents, got ${secOverview.json.incidentCounts.totalAllTime}`);
  assert.equal(secOverview.json.auditIntegrity.ok, true);

  const page82 = await reqJson(base, '/api/v1/admin/audit-logs?paginated=1&page=83&pageSize=25', { cookie: saCookie });
  assert.equal(page82.status, 200, page82.text);
  assert.ok(page82.json.total >= 2060, `expected >=2060 total audit logs, got ${page82.json.total}`);
  assert.ok(page82.json.items.length >= 1, 'pagination beyond 2000 rows must return actual records');

  const exportRes = await reqJson(base, '/api/v1/admin/audit-logs/export?incidentsOnly=1&limit=1000', { cookie: saCookie });
  assert.equal(exportRes.status, 200, exportRes.text);
  assert.ok(exportRes.json.total >= 520);
  assert.ok(exportRes.json.items.length >= 520);

  // M04: Tampering a stored audit row must immediately flip verify -> false & security/overview status -> critical
  const maxRow = app.db.get('SELECT id FROM audit_logs ORDER BY id DESC LIMIT 1');
  app.db.run('UPDATE audit_logs SET user_agent = ? WHERE id = ?', 'TamperedHeader/9.9', maxRow.id);
  const verifyBroken = await reqJson(base, '/api/v1/admin/audit-logs/verify?limit=5000', { cookie: saCookie });
  assert.equal(verifyBroken.status, 200);
  assert.equal(verifyBroken.json.ok, false);
  assert.equal(verifyBroken.json.healthy, false);
  assert.equal(verifyBroken.json.brokenAtId, maxRow.id);

  const overviewBroken = await reqJson(base, '/api/v1/admin/security/overview', { cookie: saCookie });
  assert.equal(overviewBroken.status, 200);
  assert.equal(overviewBroken.json.status, 'critical');
  assert.equal(overviewBroken.json.auditIntegrity.ok, false);
});

test('Upgrade Recovery: v1.7.8/v1.4.x legacy MySQL upgrade succeeds with lenient SMTP, redacted failure logs & auto-retry quarantine', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-upg-fix-'));
  const mysql = createTestMysqlDb('upgfix');
  t.after(() => {
    mysql.drop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  // Boot app once to populate MySQL DB + business task row, then inject legacy v1.7.8 016 & v1.4.x workspace checksums
  const dataKey = crypto.randomBytes(32).toString('hex');
  const authSecret = crypto.randomBytes(32).toString('hex');
  const backupKey = crypto.randomBytes(32).toString('hex');
  const appBoot = createApp({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    APP_URL: 'https://bebest.am',
    SMARTTECH_DATA_DIR: path.join(rootDir, 'init-data'),
    ...mysql.env,
    DATA_ENCRYPTION_KEY: dataKey,
    AUTH_TOKEN_SECRET: authSecret,
    BACKUP_ENCRYPTION_KEY: backupKey,
    ADMIN_EMAIL: 'sa@bebest.am',
    ADMIN_PASSWORD: 'StrongUpgrade#Admin2026!',
  }, { skipMigrationBackup: true });
  try {
    appBoot.db.run(
      'INSERT INTO projects (name, owner_id) VALUES (?, ?)',
      'Preserved Enterprise Project', 1
    );
    appBoot.db.run(
      'UPDATE schema_migrations SET checksum = ? WHERE version = ?',
      '1ced16b51a02a02afc12d052ae59bcfb22278c620021f0b8c2258ea36832c8e7', '016'
    );
    appBoot.db.run(
      'UPDATE work_schema_migrations SET name = ?, checksum = ? WHERE version = ?',
      '006_workspace_baseline.sql', 'a'.repeat(64), '006'
    );
  } finally {
    await appBoot.stop().catch(() => {});
  }

  // Simulate scripts/migrate.mjs running during cPanel upgrade with optional unreadable SMTP_CA_FILE
  const migOut = execFileSync(process.execPath, ['scripts/migrate.mjs', '--skip-backup'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      ...mysql.env,
      NODE_ENV: 'production',
      SHARED_DIR: path.join(rootDir, 'shared'),
      ALLOW_IN_APP_STORAGE: '0',
      DATA_ENCRYPTION_KEY: dataKey,
      AUTH_TOKEN_SECRET: authSecret,
      BACKUP_ENCRYPTION_KEY: backupKey,
      SMTP_HOST: 'smtp.bebest.am',
      SMTP_CA_FILE: path.join(rootDir, 'missing-optional-ca.pem'),
      SETUP_LOCKED: '1',
    },
    encoding: 'utf8',
  });
  assert.match(migOut, /"ok": true/);

  // Verify installation context, active pointer preservation, redacted subprocess diagnostics, and failed-release quarantine
  const ctx = installation(rootDir);
  const workingId = crypto.randomUUID();
  const workingDir = path.join(ctx.releases, workingId);
  fs.mkdirSync(workingDir, { recursive: true });
  const baseBundleBytes = pack(path.resolve('.'));
  const baseBundle = JSON.parse(baseBundleBytes.toString('utf8'));
  for (const [relPath, b64] of Object.entries(baseBundle.files)) {
    const dest = path.join(workingDir, relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(b64, 'base64'));
  }
  fs.cpSync(path.join(workingDir, 'public'), path.join(workingDir, 'dist', 'public'), { recursive: true });
  const workingMeta = JSON.parse(fs.readFileSync(path.join(workingDir, 'version.json'), 'utf8'));
  fs.writeFileSync(ctx.pointer, JSON.stringify({ current: workingId, previous: null }));
  const vault = path.join(ctx.shared, 'verified');
  fs.mkdirSync(vault, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(vault, `${workingId}.json`), baseBundleBytes, { mode: 0o600 });

  fs.writeFileSync(path.join(ctx.shared, '.env'), [
    'NODE_ENV=production',
    'APP_URL=https://bebest.am',
    `DB_HOST=${mysql.env.DB_HOST}`,
    `DB_PORT=${mysql.env.DB_PORT}`,
    `DB_NAME=${mysql.env.DB_NAME}`,
    `DB_USER=${mysql.env.DB_USER}`,
    `DB_PASSWORD=${mysql.env.DB_PASSWORD}`,
    `DATA_ENCRYPTION_KEY=${dataKey}`,
    `AUTH_TOKEN_SECRET=${authSecret}`,
    `BACKUP_ENCRYPTION_KEY=${backupKey}`,
    'SETUP_LOCKED=1',
  ].join('\n'), { mode: 0o600 });
  fs.writeFileSync(path.join(ctx.shared, '.setup-locked'), 'configured\n', { mode: 0o600 });

  // Craft a failing release v9.9.9 whose scripts/build.mjs prints a secret on stderr and exits 1
  const failBundle = JSON.parse(baseBundleBytes.toString('utf8'));
  for (const file of ['package.json', 'version.json', 'package-lock.json']) {
    const obj = JSON.parse(Buffer.from(failBundle.files[file], 'base64').toString('utf8'));
    obj.version = '9.9.9';
    if (obj.packages?.['']) obj.packages[''].version = '9.9.9';
    failBundle.files[file] = Buffer.from(JSON.stringify(obj)).toString('utf8');
    failBundle.files[file] = Buffer.from(failBundle.files[file]).toString('base64');
  }
  const secretToken = 'ghp_SuperSecretLeak9876543210';
  failBundle.files['scripts/build.mjs'] = Buffer.from(
    `console.error('Broken step with Bearer ${secretToken}'); process.exit(1);\n`
  ).toString('base64');
  const failBytes = Buffer.from(JSON.stringify(failBundle));
  const failDigest = 'sha256:' + crypto.createHash('sha256').update(failBytes).digest('hex');

  const opsDb0 = openOperations(ctx.shared);
  try {
    save(opsDb0, 'latest', { version: '9.9.9', digest: failDigest, published: new Date().toISOString() });
    save(opsDb0, `release:${workingId}`, { version: workingMeta.version, digest: 'sha256:' + crypto.createHash('sha256').update(baseBundleBytes).digest('hex') });
    saveAutoUpdateSettings(opsDb0, { enabled: true, autoInstall: true, preferredHourLocal: null, intervalMinutes: 5 });
  } finally {
    opsDb0.close();
  }

  let installCalls = 0;
  const services = {
    latest: async () => ({ version: '9.9.9', digest: failDigest, published: new Date().toISOString() }),
    download: async () => { installCalls++; return failBytes; },
    health: async () => ({ ready: true }),
  };

  await assert.rejects(
    () => runWorker(ctx, services, 'install'),
    err => /scripts\/build\.mjs failed \(exit 1\)/.test(err.message) && !err.message.includes(secretToken)
  );
  assert.equal(readValidPointer(ctx)?.current, workingId, 'failed install must keep working release pointer active');

  const opsAfter = openOperations(ctx.shared);
  let st;
  try {
    st = statusOf(opsAfter);
    // Advance clock past the 5-minute check interval so the next cron tick evaluates install eligibility
    saveAutoUpdateSettings(opsAfter, { lastCheckAt: new Date(Date.now() - 10 * 60_000).toISOString() });
  } finally {
    opsAfter.close();
  }
  assert.equal(st.failedRelease?.version, '9.9.9');
  assert.equal(st.failedRelease?.digest, failDigest);
  assert.equal(st.lastFailure?.subprocess, 'scripts/build.mjs');
  assert.equal(st.lastFailure?.exitCode, 1);
  assert.ok(st.logs.every(l => !l.message.includes(secretToken)), 'update logs must redact secrets');

  // Auto-update cron must NOT repeatedly install the exact same quarantined failed release
  installCalls = 0;
  const cronRes = await runAutoUpdateCron(ctx, services);
  assert.equal(cronRes.skippedReason, 'failed_release_quarantined');
  assert.equal(installCalls, 0);
});
