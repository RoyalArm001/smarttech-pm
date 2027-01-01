import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createApp } from '../../src/core/app.mjs';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import {
  VERSIONING_POLICY,
  assertValidReleaseVersion,
  compareVersions,
  isHistoricalVersion,
  isPolicyCompliantVersion,
  isSupportedReleaseVersion,
  nextMajorVersion,
  nextMinorVersion,
  nextPatchVersion,
  parseVersion,
} from '../../lib/versioning.mjs';
import {
  UPDATE_LIFECYCLE_STATES,
  compare,
  enqueue,
  getAutoUpdateSettings,
  openOperations,
  saveAutoUpdateSettings,
  saveUpdateAnnouncement,
} from '../../lib/operations.mjs';
import {
  clearUpdatePauseCache,
  isUpdatePauseActive,
  maintenanceStatus,
} from '../../lib/maintenance.mjs';
import { githubSource, inspect, maxAssetBytes, pack } from '../../lib/release.mjs';
import { evaluateResourcePressure, WORKLOAD_PRIORITY } from '../../src/diagnostics/diagnostics.mjs';
import { governedNextcloudRequest } from '../../src/integrations/nextcloud-control.mjs';

const root = path.resolve(new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

async function reqJson(base, urlPath, { method = 'GET', cookie = '', csrf = '', body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, headers: res.headers, data };
}

async function login(base, email, password) {
  const res = await fetch(`${base}/api/v1/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200, `Login failed for ${email}`);
  const cookies = res.headers.getSetCookie?.() || [res.headers.get('set-cookie')].filter(Boolean);
  const cookie = cookies.map(c => String(c).split(';')[0]).join('; ');
  const data = await res.json();
  return { cookie, csrf: data.csrfToken || data.user?.csrfToken || '', user: data.user || data };
}

test('1. Three-digit release versioning policy (0-9 minor/patch) and historical v1.x compatibility', async () => {
  assert.equal(VERSIONING_POLICY.scheme, 'three-digit-0-9');
  assert.equal(VERSIONING_POLICY.minorMax, 9);
  assert.equal(VERSIONING_POLICY.patchMax, 9);

  // Required progression examples
  assert.equal(nextPatchVersion('2.0.0'), '2.0.1');
  assert.equal(nextPatchVersion('2.0.8'), '2.0.9');
  assert.equal(nextPatchVersion('2.0.9'), '2.1.0');
  assert.equal(nextPatchVersion('2.1.9'), '2.2.0');
  assert.equal(nextPatchVersion('2.9.8'), '2.9.9');
  assert.equal(nextPatchVersion('2.9.9'), '3.0.0');
  assert.equal(nextPatchVersion('1.10.9'), '2.0.0');

  assert.equal(nextMinorVersion('2.0.3'), '2.1.0');
  assert.equal(nextMinorVersion('2.8.9'), '2.9.0');
  assert.equal(nextMinorVersion('2.9.4'), '3.0.0');
  assert.equal(nextMajorVersion('2.3.4'), '3.0.0');

  // Historical v1.10.x compatibility
  assert.equal(isHistoricalVersion('1.10.9'), true);
  assert.equal(isHistoricalVersion('v1.8.5'), true);
  assert.equal(isSupportedReleaseVersion('1.10.9'), true);
  assert.equal(isSupportedReleaseVersion('2.0.0'), true);
  assert.equal(isPolicyCompliantVersion('2.0.0'), true);
  assert.equal(isPolicyCompliantVersion('2.9.9'), true);
  assert.equal(isPolicyCompliantVersion('1.10.9'), false);

  // Comparisons across legacy and v2+ versions
  assert.equal(compareVersions('1.8.5', '1.10.9'), -1);
  assert.equal(compareVersions('1.10.9', '2.0.0'), -1);
  assert.equal(compareVersions('2.0.9', '2.1.0'), -1);
  assert.equal(compareVersions('2.9.9', '3.0.0'), -1);
  assert.equal(compare('1.10.9', '2.0.0'), -1);
  assert.equal(parseVersion('v2.0.0').normalized, '2.0.0');

  // Non-compliant v2+ versions (minor or patch > 9) are rejected
  assert.equal(isSupportedReleaseVersion('2.0.10'), false);
  assert.equal(isSupportedReleaseVersion('2.10.0'), false);
  assert.equal(isSupportedReleaseVersion('3.12.1'), false);
  assert.throws(() => assertValidReleaseVersion('2.0.10'), /three-digit policy/i);
  assert.throws(() => assertValidReleaseVersion('2.10.0'), /three-digit policy/i);

  // Release bundle metadata consistency across project files
  const verJson = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8'));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lockJson = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'public/manifest.webmanifest'), 'utf8'));
  const currentVer = verJson.version;
  assert.equal(pkgJson.version, currentVer);
  assert.equal(lockJson.version, currentVer);
  assert.equal(lockJson.packages[''].version, currentVer);
  assert.equal(manifest.version, currentVer);
  assert.equal(manifest.version_name, `v${currentVer}`);
  assertValidReleaseVersion(verJson.version, { requireV2Policy: true });

  // Release inspector rejects non-compliant 2.0.10 bundle while accepting valid current bundle
  const packed = pack(root);
  const digest = 'sha256:' + createHash('sha256').update(packed).digest('hex');
  assert.ok(packed.length <= maxAssetBytes, `Release asset ${packed.length} exceeds maxAssetBytes ${maxAssetBytes}`);
  const okRes = inspect(packed, { version: currentVer, digest });
  assert.equal(okRes.meta.version, currentVer);

  const mockSource = (sizeOverride = packed.length) => githubSource('RoyalArm001/smarttech-pm', '', {
    fetchImpl: async () => new Response(JSON.stringify({
      tag_name: `v${currentVer}`,
      published_at: '2027-01-01T00:00:00Z',
      assets: [{ id: 1, state: 'uploaded', name: 'smarttech-pm.json', size: sizeOverride, digest }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  const latestRel = await mockSource().latest();
  assert.equal(latestRel.version, currentVer);
  const byVerRel = await mockSource().byVersion(currentVer);
  assert.equal(byVerRel.version, currentVer);
  await assert.rejects(() => mockSource(maxAssetBytes + 1).latest(), /verified deployment asset/);

  const badBundle = JSON.parse(packed);
  for (const name of ['version.json', 'package.json', 'package-lock.json']) {
    const obj = JSON.parse(Buffer.from(badBundle.files[name], 'base64'));
    obj.version = '2.0.10';
    if (obj.packages?.['']) obj.packages[''].version = '2.0.10';
    badBundle.files[name] = Buffer.from(JSON.stringify(obj)).toString('base64');
  }
  const badBytes = Buffer.from(JSON.stringify(badBundle));
  const badDigest = 'sha256:' + createHash('sha256').update(badBytes).digest('hex');
  assert.throws(() => inspect(badBytes, { version: '2.0.10', digest: badDigest }), /Release version mismatch/);
});

test('2. All 15 synchronized update lifecycle states and strict public sanitization', () => {
  const expected15 = [
    'new_version_available',
    'preparing_update',
    'update_scheduled',
    'countdown_active',
    'saving_work',
    'maintenance_mode',
    'creating_backup',
    'installing_update',
    'migrating_database',
    'restarting_application',
    'post_update_diagnostics',
    'update_completed',
    'update_failed',
    'rollback_in_progress',
    'previous_version_restored',
  ];
  for (const state of expected15) {
    assert.ok(UPDATE_LIFECYCLE_STATES.includes(state), `Missing lifecycle state: ${state}`);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-v2-lifecycle-'));
  const ops = openOperations(dir);
  try {
    const now = Date.now();
    // 1. new_version_available
    saveUpdateAnnouncement(ops, { state: 'new_version_available', targetVersion: '2.0.1', sanitizedFailureReason: 'SECRET_DB_PASSWORD=topsecret' });
    let st = maintenanceStatus(ops, now);
    assert.equal(st.lifecycleState, 'new_version_available');
    assert.equal(st.active, false);
    assert.doesNotMatch(JSON.stringify(st), /SECRET_DB_PASSWORD|topsecret/, 'Public status must never leak failure reason or secrets');

    // 2. update_scheduled
    saveUpdateAnnouncement(ops, { state: 'update_scheduled', scheduledFor: new Date(now + 600_000).toISOString() });
    assert.equal(maintenanceStatus(ops, now).lifecycleState, 'update_scheduled');

    // 3. countdown_active -> 4. saving_work (<= 10s left)
    saveUpdateAnnouncement(ops, {
      state: 'countdown_active',
      countdownSeconds: 30,
      countdownStartsAt: new Date(now).toISOString(),
      countdownEndsAt: new Date(now + 25_000).toISOString(),
    });
    st = maintenanceStatus(ops, now);
    assert.equal(st.lifecycleState, 'countdown_active');
    assert.equal(st.remainingSeconds, 25);
    assert.equal(maintenanceStatus(ops, now + 18_000).lifecycleState, 'saving_work');
    assert.equal(maintenanceStatus(ops, now + 18_000).remainingSeconds, 7);

    // 5..11. Active install job progression through real server-side progress stages
    saveUpdateAnnouncement(ops, { state: 'idle', countdownStartsAt: null, countdownEndsAt: null });
    const jid = enqueue(ops, 'install', '1');
    ops.prepare("UPDATE jobs SET state='running',progress=40,step='secret /var/private' WHERE id=?").run(jid);
    assert.equal(maintenanceStatus(ops, now).lifecycleState, 'preparing_update');

    ops.prepare("UPDATE jobs SET state='running',progress=70 WHERE id=?").run(jid);
    assert.equal(maintenanceStatus(ops, now).lifecycleState, 'maintenance_mode');

    ops.prepare("UPDATE jobs SET state='running',progress=74 WHERE id=?").run(jid);
    assert.equal(maintenanceStatus(ops, now).lifecycleState, 'creating_backup');

    ops.prepare("UPDATE jobs SET state='running',progress=80 WHERE id=?").run(jid);
    assert.equal(maintenanceStatus(ops, now).lifecycleState, 'migrating_database');

    ops.prepare("UPDATE jobs SET state='running',progress=85 WHERE id=?").run(jid);
    assert.equal(maintenanceStatus(ops, now).lifecycleState, 'installing_update');

    ops.prepare("UPDATE jobs SET state='running',progress=92 WHERE id=?").run(jid);
    assert.equal(maintenanceStatus(ops, now).lifecycleState, 'restarting_application');

    ops.prepare("UPDATE jobs SET state='running',progress=96 WHERE id=?").run(jid);
    assert.equal(maintenanceStatus(ops, now).lifecycleState, 'post_update_diagnostics');

    // 12. update_completed
    ops.prepare("UPDATE jobs SET state='done',progress=100,finished=CURRENT_TIMESTAMP WHERE id=?").run(jid);
    saveUpdateAnnouncement(ops, { state: 'update_completed', completedVersion: '2.0.1', completedAt: new Date(now).toISOString() });
    st = maintenanceStatus(ops, now);
    assert.equal(st.lifecycleState, 'update_completed');
    assert.equal(st.completedVersion, '2.0.1');

    // 13..15. rollback_in_progress -> previous_version_restored -> update_failed
    saveUpdateAnnouncement(ops, { state: 'rollback_in_progress', recoveryStatus: 'in_progress' });
    assert.equal(maintenanceStatus(ops, now).lifecycleState, 'rollback_in_progress');
    saveUpdateAnnouncement(ops, { state: 'previous_version_restored', restoredVersion: '2.0.0', recoveryStatus: 'restored' });
    assert.equal(maintenanceStatus(ops, now).lifecycleState, 'previous_version_restored');
    saveUpdateAnnouncement(ops, { state: 'update_failed', recoveryStatus: 'preserved' });
    assert.equal(maintenanceStatus(ops, now).lifecycleState, 'update_failed');

    // Auto-update defaults include 30s countdown & autoAnnounce=true
    const au = getAutoUpdateSettings(ops);
    assert.equal(au.countdownSeconds, 30);
    assert.equal(au.autoAnnounce, true);
    const savedAu = saveAutoUpdateSettings(ops, { countdownSeconds: 45, autoAnnounce: false });
    assert.equal(savedAu.countdownSeconds, 45);
    assert.equal(savedAu.autoAnnounce, false);
  } finally {
    ops.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('3. Global update controls, RBAC, presence piggyback, pause guards, 0 Nextcloud traffic & security headers', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-v2-upd-'));
  const shared = path.join(rootDir, 'shared');
  const mysql = createTestMysqlDb('v2upd');
  const saPw = 'SuperAdminV2#2026!';
  const empPw = 'EmployeeV2#2026!';
  const app = createApp({
    NODE_ENV: 'test',
    APP_ROOT: rootDir,
    SHARED_DIR: shared,
    ...mysql.env,
    SMARTTECH_DATA_DIR: path.join(shared, 'data'),
    ADMIN_EMAIL: 'sa@example.invalid',
    ADMIN_PASSWORD: saPw,
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    REQUIRE_MFA_FOR_PRIVILEGED: '0',
  });
  t.after(async () => {
    clearUpdatePauseCache();
    await app.stop();
    mysql.drop();
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const addr = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  // Verify security headers including hardened X-Permitted-Cross-Domain-Policies
  const healthRes = await fetch(`${base}/api/v1/health`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(healthRes.headers.get('x-permitted-cross-domain-policies'), 'none');

  const sa = await login(base, 'sa@example.invalid', saPw);
  // Create ordinary employee & activate password cleanly
  const created = await reqJson(base, '/api/v1/users', {
    method: 'POST',
    cookie: sa.cookie,
    csrf: sa.csrf,
    body: { name: 'Emp V2', email: 'empv2@example.invalid', access: 'employee', title: 'Dev' },
  });
  assert.ok([200, 201].includes(created.status), `Expected 200/201 creating user, got ${created.status}`);
  setTestUserPassword(mysql, 'empv2@example.invalid', empPw);
  const emp = await login(base, 'empv2@example.invalid', empPw);

  // Ordinary employee must NEVER access Super Admin update announcement controls (403)
  for (const [m, p, b] of [
    ['GET', '/api/v1/system/announcement', undefined],
    ['POST', '/api/v1/system/announcement/notify', {}],
    ['POST', '/api/v1/system/announcement/schedule', { delayMinutes: 10 }],
    ['POST', '/api/v1/system/announcement/start-countdown', { countdownSeconds: 30 }],
    ['POST', '/api/v1/system/announcement/postpone', { addSeconds: 60 }],
    ['POST', '/api/v1/system/announcement/cancel', {}],
  ]) {
    const r = await reqJson(base, p, { method: m, cookie: emp.cookie, csrf: emp.csrf, body: b });
    assert.equal(r.status, 403, `Ordinary employee must get 403 on ${m} ${p}`);
  }

  // Super Admin reads announcement overview & sees connected employees (SA + Emp)
  const ann0 = await reqJson(base, '/api/v1/system/announcement', { cookie: sa.cookie });
  assert.equal(ann0.status, 200);
  const expectedVer = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8')).version;
  assert.equal(ann0.data.currentVersion, expectedVer);
  assert.equal(ann0.data.versionPolicy.scheme, 'three-digit-0-9');
  assert.ok(ann0.data.connectedEmployees.totalConnected >= 2, 'Connected employees must reflect live presence sessions');

  // Notify all connected employees -> visible globally on /api/v1/maintenance & piggybacked on heartbeat
  const notifyRes = await reqJson(base, '/api/v1/system/announcement/notify', {
    method: 'POST', cookie: sa.cookie, csrf: sa.csrf, body: { targetVersion: '2.0.1' },
  });
  assert.equal(notifyRes.status, 200);
  assert.equal(notifyRes.data.announcement.state, 'new_version_available');
  assert.equal(notifyRes.data.announcement.targetVersion, '2.0.1');

  const maintNotify = await (await fetch(`${base}/api/v1/maintenance`)).json();
  assert.equal(maintNotify.lifecycleState, 'new_version_available');
  assert.equal(maintNotify.targetVersion, '2.0.1');

  const hbNotify = await reqJson(base, '/api/v1/presence/heartbeat', {
    method: 'POST', cookie: emp.cookie, csrf: emp.csrf, body: { active: true, hidden: false, idleSeconds: 0, clientType: 'web' },
  });
  assert.equal(hbNotify.status, 200);
  assert.equal(hbNotify.data.updateStatus?.lifecycleState, 'new_version_available');

  // Schedule update
  const schedRes = await reqJson(base, '/api/v1/system/announcement/schedule', {
    method: 'POST', cookie: sa.cookie, csrf: sa.csrf, body: { targetVersion: '2.0.1', delayMinutes: 20, countdownSeconds: 30 },
  });
  assert.equal(schedRes.status, 200);
  assert.equal(schedRes.data.announcement.state, 'update_scheduled');
  assert.ok(schedRes.data.announcement.scheduledFor);

  // Start authoritative 30-second countdown
  const cdRes = await reqJson(base, '/api/v1/system/announcement/start-countdown', {
    method: 'POST', cookie: sa.cookie, csrf: sa.csrf, body: { targetVersion: '2.0.1', countdownSeconds: 30 },
  });
  assert.equal(cdRes.status, 200);
  assert.equal(cdRes.data.announcement.state, 'countdown_active');
  assert.ok(cdRes.data.announcement.countdownEndsAt);
  const firstEndMs = Date.parse(cdRes.data.announcement.countdownEndsAt);

  const maintCd = await (await fetch(`${base}/api/v1/maintenance`)).json();
  assert.equal(maintCd.lifecycleState, 'countdown_active');
  assert.ok(maintCd.remainingSeconds >= 25 && maintCd.remainingSeconds <= 30);

  // During active countdown: background diagnostics AND background Nextcloud requests MUST pause (0 outbound Nextcloud traffic)
  clearUpdatePauseCache(shared);
  assert.equal(isUpdatePauseActive(shared).paused, true);
  const diagGate = evaluateResourcePressure(app.db, app.cfg, WORKLOAD_PRIORITY.OPTIONAL_DIAGNOSTICS);
  assert.equal(diagGate.allowed, false);
  assert.equal(diagGate.reason, 'update_countdown_or_maintenance');

  await assert.rejects(
    governedNextcloudRequest(
      'https://cloud.example.invalid/ocs/v2.php/cloud/capabilities',
      app.cfg,
      { db: app.db, component: 'monitoring', priority: 'background', employeeId: 1 }
    ),
    err => err.code === 'UPDATE_COUNTDOWN_PAUSED' && err.status === 503
  );

  // Postpone countdown (+60s)
  const postRes = await reqJson(base, '/api/v1/system/announcement/postpone', {
    method: 'POST', cookie: sa.cookie, csrf: sa.csrf, body: { addSeconds: 60 },
  });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.data.announcement.postponedCount, 1);
  assert.equal(postRes.data.announcement.postponeReason, 'admin_postponed');
  assert.ok(Date.parse(postRes.data.announcement.countdownEndsAt) >= firstEndMs + 55_000);

  // Cancel countdown cleanly
  const cancelRes = await reqJson(base, '/api/v1/system/announcement/cancel', {
    method: 'POST', cookie: sa.cookie, csrf: sa.csrf, body: {},
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.data.announcement.state, 'idle');
  assert.equal(isUpdatePauseActive(shared).paused, false);

  const maintAfterCancel = await (await fetch(`${base}/api/v1/maintenance`)).json();
  assert.equal(maintAfterCancel.lifecycleState, 'idle');
});
