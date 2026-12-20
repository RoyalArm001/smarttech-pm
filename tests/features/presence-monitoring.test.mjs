import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/db/db.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';
import { version as CURRENT_VERSION } from '../../lib/operations.mjs';
import { initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { bindNextcloudControlDb, saveNextcloudControlSettings } from '../../src/integrations/nextcloud-control.mjs';
import { collectSystemHealth, capturePreUpdateBaseline, verifyPostUpdateBaseline } from '../../src/diagnostics/diagnostics.mjs';
import {
  bindPresenceDb,
  buildPresenceSummary,
  cleanupExpiredPresence,
  computePresenceMapForUsers,
  getPresenceRuntimeStats,
  getPresenceSettings,
  markPresenceSessionEnded,
  PRESENCE_STATUS,
  recordPresenceHeartbeat,
  recordPresenceLogin,
  resetPresenceRuntimeForTests,
  savePresenceSettings,
  touchPresenceFromAuth,
} from '../../src/routes/presence.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import { HttpError } from '../../src/core/validation.mjs';

function createFixture({ ncBaseUrl = 'http://127.0.0.1:1' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-pres-'));
  const cfg = loadConfig({
    NODE_ENV: 'test',
    SMARTTECH_DATA_DIR: dir,
    SHARED_DIR: dir,
    SMARTTECH_TEST_ALLOW_LOCAL_INTEGRATIONS: '1',
    NEXTCLOUD_BASE_URL: ncBaseUrl,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'pres_test',
    DB_USER: 'root',
    DB_PASSWORD: 'PresPassword!2026',
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'),
    LOGS_DIR: path.join(dir, 'logs'),
    APP_URL: 'https://pres.test.local',
  });
  const db = openDatabase(path.join(dir, 'pres.sqlite'));
  initSqliteBackupSchema(db.raw);
  db.isConnected = () => true;
  bindNextcloudControlDb(db);
  resetPresenceRuntimeForTests();
  bindPresenceDb(db);
  return {
    dir,
    cfg,
    db,
    cleanup: () => {
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedUsers(db) {
  const mk = (name, email, role, dept = 'Engineering') => {
    const id = Number(db.run(
      `INSERT INTO users (name, title, department, email, password_hash, access, active, account_status)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'active')`,
      name, role, dept, email, hashPasswordSync('StrongPass!2026'), role
    ).lastInsertRowid);
    return { id, name, email, access: role, permissions: { team: true, dashboard: true } };
  };
  return {
    sa: mk('Super Admin', 'sa@pres.local', 'super_admin', 'Executive'),
    admin: mk('Admin User', 'admin@pres.local', 'admin', 'Operations'),
    mgr: mk('Manager User', 'mgr@pres.local', 'manager', 'Engineering'),
    emp1: mk('Alice Online', 'alice@pres.local', 'employee', 'Engineering'),
    emp2: mk('Bob Away', 'bob@pres.local', 'employee', 'Design'),
    emp3: mk('Carol Never', 'carol@pres.local', 'employee', 'HR'),
  };
}

async function callRoute(routes, method, urlPath, { user, auth = null, body = {}, query = '', userAgent = 'Mozilla/5.0 (Windows NT 10.0) Chrome/122.0' } = {}) {
  const fullUrl = new URL(`http://127.0.0.1${urlPath}${query ? '?' + query : ''}`);
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = fullUrl.pathname.match(r.re);
    if (!m) continue;
    if (!r.public && (!user || !user.id)) throw new HttpError(401, 'Требуется вход');
    if (r.roles && !r.roles.includes(user.access)) throw new HttpError(403, 'Недостаточно прав');
    const captured = { status: null, headers: null, body: null };
    const mockRes = {
      setHeader() {},
      getHeader() { return []; },
      writeHead(code, headers) { captured.status = code; captured.headers = headers; },
      end(chunk) { captured.body = chunk; },
    };
    const result = await r.handler({
      user,
      auth: auth || { sessionId: `sess-${user?.id || 0}`, authType: 'cookie', user },
      params: m.groups || {},
      body,
      query: Object.fromEntries(fullUrl.searchParams.entries()),
      url: fullUrl,
      ip: '127.0.0.1',
      userAgent,
      req: { headers: { 'user-agent': userAgent } },
      res: mockRes,
    });
    return { result, captured };
  }
  throw new Error(`Route not found: ${method} ${urlPath}`);
}

test('1. Online, Away, Offline & Never Logged In transitions + server-side timestamp & disconnect detection', () => {
  const fx = createFixture();
  try {
    const u = seedUsers(fx.db);
    const t0 = 1_760_000_000_000;

    // Initially everyone is never_logged_in
    const initMap = computePresenceMapForUsers(fx.db, [u.emp1.id, u.emp3.id], { nowMs: t0 });
    assert.equal(initMap.get(u.emp1.id).presenceStatus, PRESENCE_STATUS.NEVER_LOGGED_IN);
    assert.equal(initMap.get(u.emp1.id).onlineStatus, PRESENCE_STATUS.OFFLINE);
    assert.equal(initMap.get(u.emp1.id).lastLoginAt, null);

    // emp1 logs in -> Online
    recordPresenceLogin(fx.db, { userId: u.emp1.id, sessionId: 'sess-emp1', clientType: 'web', userAgent: 'Mozilla/5.0 (Windows) Chrome/125.0', nowMs: t0 });
    const mOnline = computePresenceMapForUsers(fx.db, [u.emp1.id, u.emp3.id], { nowMs: t0 + 30_000, includeSessions: true });
    assert.equal(mOnline.get(u.emp1.id).presenceStatus, PRESENCE_STATUS.ONLINE);
    assert.equal(mOnline.get(u.emp1.id).activeSessionsCount, 1);
    assert.equal(mOnline.get(u.emp1.id).currentSessionDurationSec, 30);
    assert.equal(mOnline.get(u.emp1.id).disconnectedAt, null);
    assert.equal(mOnline.get(u.emp1.id).sessions[0].deviceLabel, 'Windows · Chrome');
    assert.equal(mOnline.get(u.emp3.id).presenceStatus, PRESENCE_STATUS.NEVER_LOGGED_IN);

    // Heartbeat after 5m inactivity (awayTimeout=300s) -> Away
    const tAway = t0 + 320_000;
    const hbAway = recordPresenceHeartbeat(fx.db, {
      userId: u.emp1.id,
      sessionId: 'sess-emp1',
      active: false,
      hidden: false,
      idleSeconds: 320,
      nowMs: tAway,
    });
    assert.equal(hbAway.status, PRESENCE_STATUS.AWAY);
    const mAway = computePresenceMapForUsers(fx.db, [u.emp1.id], { nowMs: tAway + 5_000 });
    assert.equal(mAway.get(u.emp1.id).presenceStatus, PRESENCE_STATUS.AWAY);
    assert.equal(mAway.get(u.emp1.id).activeSessionsCount, 1);

    // Network interruption / browser closed: > 3 min (180s) without heartbeat -> Offline with accurate disconnectedAt!
    const tOffline = tAway + 200_000;
    const mOff = computePresenceMapForUsers(fx.db, [u.emp1.id], { nowMs: tOffline });
    assert.equal(mOff.get(u.emp1.id).presenceStatus, PRESENCE_STATUS.OFFLINE);
    assert.equal(mOff.get(u.emp1.id).activeSessionsCount, 0);
    assert.equal(mOff.get(u.emp1.id).currentSessionDurationSec, 0);
    assert.equal(mOff.get(u.emp1.id).disconnectedAt, new Date(tAway + 180_000).toISOString());

    // Bogus negative/huge idleSeconds clamped safely server-side
    const hbClamped = recordPresenceHeartbeat(fx.db, {
      userId: u.emp1.id,
      sessionId: 'sess-emp1',
      active: true,
      hidden: false,
      idleSeconds: -999999,
      nowMs: tOffline + 1000,
    });
    assert.equal(hbClamped.status, PRESENCE_STATUS.ONLINE);
  } finally {
    fx.cleanup();
  }
});

test('2. Multiple devices, logout invalidation, shared Passenger workers & restart persistence', () => {
  const fx = createFixture();
  try {
    const u = seedUsers(fx.db);
    const t0 = 1_760_001_000_000;

    // Device A (Desktop Chrome) + Device B (Mobile iOS Safari)
    recordPresenceLogin(fx.db, { userId: u.emp1.id, sessionId: 'dev-desktop', clientType: 'web', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/125', nowMs: t0 });
    recordPresenceLogin(fx.db, { userId: u.emp1.id, sessionId: 'dev-mobile', clientType: 'mobile', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/605', nowMs: t0 + 10_000 });

    // Desktop goes Away while Mobile remains Online -> Employee must remain Online with 2 active sessions!
    recordPresenceHeartbeat(fx.db, { userId: u.emp1.id, sessionId: 'dev-desktop', active: false, hidden: true, idleSeconds: 400, nowMs: t0 + 60_000 });
    recordPresenceHeartbeat(fx.db, { userId: u.emp1.id, sessionId: 'dev-mobile', active: true, hidden: false, idleSeconds: 2, nowMs: t0 + 60_000 });

    // Simulate second Passenger worker / restart (clear all in-memory caches)
    resetPresenceRuntimeForTests();
    bindPresenceDb(fx.db);

    const mBoth = computePresenceMapForUsers(fx.db, [u.emp1.id], { nowMs: t0 + 65_000, includeSessions: true });
    assert.equal(mBoth.get(u.emp1.id).presenceStatus, PRESENCE_STATUS.ONLINE);
    assert.equal(mBoth.get(u.emp1.id).activeSessionsCount, 2);
    assert.equal(mBoth.get(u.emp1.id).sessions.length, 2);

    // Logging out Mobile leaves Desktop Away -> Employee immediately transitions to Away with 1 session
    markPresenceSessionEnded(fx.db, { sessionId: 'dev-mobile', userId: u.emp1.id, reason: 'logout', nowMs: t0 + 70_000 });
    const mOne = computePresenceMapForUsers(fx.db, [u.emp1.id], { nowMs: t0 + 72_000 });
    assert.equal(mOne.get(u.emp1.id).presenceStatus, PRESENCE_STATUS.AWAY);
    assert.equal(mOne.get(u.emp1.id).activeSessionsCount, 1);

    // Logging out Desktop -> Offline immediately with exact logout disconnectedAt
    markPresenceSessionEnded(fx.db, { sessionId: 'dev-desktop', userId: u.emp1.id, reason: 'logout', nowMs: t0 + 80_000 });
    const mZero = computePresenceMapForUsers(fx.db, [u.emp1.id], { nowMs: t0 + 81_000 });
    assert.equal(mZero.get(u.emp1.id).presenceStatus, PRESENCE_STATUS.OFFLINE);
    assert.equal(mZero.get(u.emp1.id).activeSessionsCount, 0);
    assert.equal(mZero.get(u.emp1.id).disconnectedAt, new Date(t0 + 80_000).toISOString());
  } finally {
    fx.cleanup();
  }
});

test('3. Complete Nextcloud & external integration independence (ZERO outbound Nextcloud requests)', async () => {
  let ncHits = 0;
  const fakeNc = http.createServer((req, res) => {
    ncHits++;
    res.writeHead(503);
    res.end('Down');
  });
  await new Promise(r => fakeNc.listen(0, '127.0.0.1', r));
  const ncUrl = `http://127.0.0.1:${fakeNc.address().port}`;
  const fx = createFixture({ ncBaseUrl: ncUrl });
  try {
    const u = seedUsers(fx.db);
    // Suspend ALL Nextcloud traffic and open circuit breaker
    saveNextcloudControlSettings(fx.db, u.sa, { suspendAll: true, pauseBackground: true });
    fx.db.run(
      `INSERT OR REPLACE INTO nextcloud_runtime_state (installation_key, circuit_state, circuit_open_until_ms, updated_at)
       VALUES (?, 'open', ?, datetime('now'))`,
      ncUrl, Date.now() + 300_000
    );

    const routes = createRoutes(fx.db, fx.cfg);
    recordPresenceLogin(fx.db, { userId: u.emp1.id, sessionId: 'nc-indep-sess', clientType: 'web' });
    const hb = (await callRoute(routes, 'POST', '/api/presence/heartbeat', {
      user: u.emp1,
      auth: { sessionId: 'nc-indep-sess', authType: 'cookie', user: u.emp1 },
      body: { active: true, hidden: false, idleSeconds: 0, clientType: 'web' },
    })).result;
    assert.equal(hb.status, PRESENCE_STATUS.ONLINE);

    const sum = (await callRoute(routes, 'GET', '/api/presence/summary', { user: u.sa })).result;
    assert.equal(sum.online, 1);
    const dir = (await callRoute(routes, 'GET', '/api/employees/directory', { user: u.sa, query: 'presenceStatus=online' })).result;
    assert.equal(dir.items.length, 1);
    assert.equal(dir.items[0].id, u.emp1.id);
    assert.equal(dir.items[0].presenceStatus, PRESENCE_STATUS.ONLINE);
    assert.equal(ncHits, 0, 'Presence monitoring MUST generate ZERO outbound Nextcloud requests');
  } finally {
    fx.cleanup();
    await new Promise(r => fakeNc.close(r));
  }
});

test('4. Super Admin settings, privacy visibility modes, rate limiting, write throttling & expired cleanup', async () => {
  const fx = createFixture();
  try {
    const u = seedUsers(fx.db);
    const routes = createRoutes(fx.db, fx.cfg);

    // RBAC on settings
    await assert.rejects(() => callRoute(routes, 'PUT', '/api/admin/presence/settings', { user: u.admin, body: { heartbeatIntervalSeconds: 45 } }), err => err.status === 403);
    await assert.rejects(() => callRoute(routes, 'PUT', '/api/admin/presence/settings', { user: u.emp1, body: { enabled: false } }), err => err.status === 403);

    // Super Admin updates settings
    const saved = (await callRoute(routes, 'PUT', '/api/admin/presence/settings', {
      user: u.sa,
      body: {
        enabled: true,
        heartbeatIntervalSeconds: 45,
        awayTimeoutSeconds: 240,
        offlineTimeoutSeconds: 150,
        dashboardRefreshSeconds: 20,
        historyRetentionDays: 14,
        visibilityMode: 'admins_and_managers',
      },
    })).result;
    assert.equal(saved.settings.heartbeatIntervalSeconds, 45);
    assert.equal(saved.settings.visibilityMode, 'admins_and_managers');

    // Privacy: regular employee blocked under admins_and_managers, manager allowed (without detailed session list!)
    recordPresenceLogin(fx.db, { userId: u.emp1.id, sessionId: 'priv-sess-1', clientType: 'web' });
    await assert.rejects(() => callRoute(routes, 'GET', '/api/presence/summary', { user: u.emp1 }), err => err.status === 403);
    const mgrSum = (await callRoute(routes, 'GET', '/api/presence/summary', { user: u.mgr })).result;
    assert.equal(mgrSum.online, 1);
    assert.equal(mgrSum.employees.find(e => e.id === u.emp1.id).sessions, undefined, 'Non-admin manager must not receive detailed device session array');
    const saSum = (await callRoute(routes, 'GET', '/api/presence/summary', { user: u.sa })).result;
    assert.ok(Array.isArray(saSum.employees.find(e => e.id === u.emp1.id).sessions), 'Super Admin receives detailed device sessions');

    // Write bounding: 10 rapid authenticated API touches -> only 1 DB write!
    resetPresenceRuntimeForTests();
    bindPresenceDb(fx.db);
    const now = Date.now();
    let writes = 0;
    for (let i = 0; i < 10; i++) {
      if (touchPresenceFromAuth(fx.db, { userId: u.emp2.id, sessionId: 'burst-sess', isInteractive: true, nowMs: now + i * 500 })) writes++;
    }
    assert.equal(writes, 1, 'Auth touch must throttle writes within 20s window');
    assert.equal(getPresenceRuntimeStats().authWritesThrottled, 9);

    // Rate limiting: > 8 heartbeats/min on same session -> 429 PRESENCE_RATE_LIMITED
    for (let i = 0; i < 8; i++) {
      recordPresenceHeartbeat(fx.db, { userId: u.emp1.id, sessionId: 'rl-sess', active: true, nowMs: now + i * 100 });
    }
    assert.throws(
      () => recordPresenceHeartbeat(fx.db, { userId: u.emp1.id, sessionId: 'rl-sess', active: true, nowMs: now + 900 }),
      err => err.status === 429 && err.code === 'PRESENCE_RATE_LIMITED'
    );

    // Cleanup marks expired sessions & prunes old ended sessions beyond historyRetentionDays
    const oldMs = now - 20 * 86_400_000;
    fx.db.run(
      "INSERT INTO employee_presence_sessions (session_id, user_id, client_type, device_label, started_at, last_heartbeat_at, last_activity_at, is_away, ended_at, end_reason) VALUES ('old-ended', ?, 'web', 'Chrome', ?, ?, ?, 0, ?, 'logout')",
      u.emp1.id, oldMs, oldMs, oldMs, oldMs + 1000
    );
    fx.db.run(
      "INSERT INTO employee_presence_sessions (session_id, user_id, client_type, device_label, started_at, last_heartbeat_at, last_activity_at, is_away, ended_at, end_reason) VALUES ('stale-open', ?, 'web', 'Chrome', ?, ?, ?, 0, NULL, '')",
      u.emp2.id, now - 600_000, now - 500_000, now - 500_000
    );
    const clean = cleanupExpiredPresence(fx.db, { nowMs: now });
    assert.ok(clean.expiredMarked >= 1);
    assert.ok(clean.prunedSessions >= 1);
    assert.equal(fx.db.get("SELECT end_reason FROM employee_presence_sessions WHERE session_id = 'stale-open'").end_reason, 'network_timeout');
    assert.equal(fx.db.get("SELECT 1 FROM employee_presence_sessions WHERE session_id = 'old-ended'"), undefined);
  } finally {
    fx.cleanup();
  }
});

test('5. Diagnostics integration & pre/post-update baseline compatibility on schema 022', () => {
  const fx = createFixture();
  try {
    const u = seedUsers(fx.db);
    const t0 = Date.now();
    recordPresenceLogin(fx.db, { userId: u.sa.id, sessionId: 'diag-sa', clientType: 'web', nowMs: t0 });
    recordPresenceLogin(fx.db, { userId: u.emp1.id, sessionId: 'diag-e1', clientType: 'pwa', nowMs: t0 });
    recordPresenceHeartbeat(fx.db, { userId: u.emp2.id, sessionId: 'diag-e2', active: false, hidden: true, idleSeconds: 400, nowMs: t0 });

    const health = collectSystemHealth(fx.db, fx.cfg);
    assert.ok(health.employeePresence);
    assert.equal(health.employeePresence.total, 6);
    assert.equal(health.employeePresence.online, 2);
    assert.equal(health.employeePresence.away, 1);
    assert.equal(health.employeePresence.neverLoggedIn, 3);

    // Pre/post-update baseline passes cleanly on schema 022
    const pre = capturePreUpdateBaseline(fx.db, fx.cfg, { fromVersion: '1.10.9', toVersion: CURRENT_VERSION });
    assert.equal(pre.blocked, false);
    const post = verifyPostUpdateBaseline(fx.db, fx.cfg, { baselineUuid: pre.baselineUuid, toVersion: CURRENT_VERSION, expectedSchema: 23 });
    assert.equal(post.ok, true);
    assert.equal(getPresenceSettings(fx.db).enabled, true);
  } finally {
    fx.cleanup();
  }
});
