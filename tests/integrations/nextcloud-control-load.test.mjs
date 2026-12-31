import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';
import { initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { upstreamBreakers, upstreamHostScheduler } from '../../src/integrations/integrations-net.mjs';
import {
  clearNextcloudCapabilitiesCache,
  fetchNextcloudProfileAndCapabilities,
  listNextcloudFiles,
  listTalkRooms,
} from '../../src/integrations/integrations-nextcloud.mjs';
import { getIntegrationWithSecrets, upsertIntegration } from '../../src/integrations/integrations-store.mjs';
import { registerIntegrationRoutes } from '../../src/integrations/integrations-routes.mjs';
import {
  recordEmployeeIncident,
  registerMonitoringAndIncidentRoutes,
  runIntegrationMonitoringSweep,
} from '../../src/diagnostics/monitoring-and-incidents.mjs';
import {
  bindNextcloudControlDb,
  buildNextcloudDashboardReport,
  getEffectiveNextcloudPolicy,
  getNextcloudControlSettings,
  getNextcloudRuntimeState,
  governedNextcloudRequest,
  registerNextcloudControlRoutes,
  resetNextcloudControlRuntime,
  resetNextcloudRuntimeState,
  saveNextcloudControlSettings,
} from '../../src/integrations/nextcloud-control.mjs';

function createControlledNextcloudUpstream() {
  const state = {
    baseUrl: '',
    mode: 'ok', // 'ok' | 'rate_limit' | 'disguised_403_rl' | 'outage_503' | 'email_dav_403' | 'slow'
    retryAfterSec: 2,
    delayMs: 0,
    totalRequests: 0,
    byEndpoint: { user: 0, capabilities: 0, files: 0, talk: 0, other: 0 },
    maxConcurrentObserved: 0,
    inFlight: 0,
    lastHeaders: {},
  };

  const server = http.createServer(async (req, res) => {
    state.totalRequests++;
    state.inFlight++;
    if (state.inFlight > state.maxConcurrentObserved) state.maxConcurrentObserved = state.inFlight;
    const finish = () => { state.inFlight = Math.max(0, state.inFlight - 1); };
    res.once('finish', finish);
    res.once('close', finish);

    if (state.delayMs > 0) {
      await new Promise(r => setTimeout(r, state.delayMs));
    }

    const url = new URL(req.url, state.baseUrl);
    state.lastHeaders = req.headers;
    const auth = String(req.headers.authorization || '');
    const decoded = auth.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64').toString('utf8') : ':';
    const [login] = decoded.split(':');
    const canonicalUid = login.includes('@') ? login.split('@')[0] : (login || 'user1');

    if (url.pathname.includes('/cloud/user')) state.byEndpoint.user++;
    else if (url.pathname.includes('/cloud/capabilities')) state.byEndpoint.capabilities++;
    else if (url.pathname.includes('/remote.php/dav/')) state.byEndpoint.files++;
    else if (url.pathname.includes('/apps/spreed/')) state.byEndpoint.talk++;
    else state.byEndpoint.other++;

    if (state.mode === 'rate_limit') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(state.retryAfterSec) });
      return res.end(JSON.stringify({ ocs: { meta: { status: 'failure', statuscode: 429, message: 'Too Many Requests' } } }));
    }
    if (state.mode === 'disguised_403_rl') {
      res.writeHead(403, { 'Content-Type': 'application/json', 'X-Nextcloud-Bruteforce': '1', 'Retry-After': '3' });
      return res.end(JSON.stringify({ message: 'Brute force rate limit active' }));
    }
    if (state.mode === 'outage_503') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Upstream unavailable' }));
    }

    if (url.pathname === '/ocs/v2.php/cloud/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ocs: { meta: { status: 'ok', statuscode: 200 }, data: { id: canonicalUid, 'display-name': canonicalUid, email: `${canonicalUid}@bebest.am` } },
      }));
    }
    if (url.pathname === '/ocs/v2.php/cloud/capabilities') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ocs: {
          meta: { status: 'ok', statuscode: 200 },
          data: {
            version: { string: '30.0.4' },
            capabilities: {
              files: { bigfilechunking: true },
              files_sharing: { api_enabled: true },
              spreed: { features: ['conversation-v4', 'chat-v2'] },
            },
          },
        },
      }));
    }
    if (req.method === 'PROPFIND' && url.pathname.startsWith('/remote.php/dav/files/')) {
      const seg = decodeURIComponent(url.pathname.slice('/remote.php/dav/files/'.length).split('/')[0] || '');
      if (state.mode === 'email_dav_403' && seg.includes('@')) {
        res.writeHead(403, { 'Content-Type': 'application/xml' });
        return res.end('<d:error xmlns:d="DAV:"><s:message xmlns:s="http://sabredav.org/ns">Forbidden: wrong user path</s:message></d:error>');
      }
      const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:response><d:href>/remote.php/dav/files/${encodeURIComponent(seg)}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/remote.php/dav/files/${encodeURIComponent(seg)}/Spec.pdf</d:href><d:propstat><d:prop><d:displayname>Spec.pdf</d:displayname><d:getcontenttype>application/pdf</d:getcontenttype><d:getcontentlength>1024</d:getcontentlength><oc:fileid>9001</oc:fileid></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      return res.end(xml);
    }
    if (url.pathname.includes('/apps/spreed/api/')) {
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"rooms-v1"' });
      return res.end(JSON.stringify({
        ocs: {
          meta: { status: 'ok', statuscode: 200 },
          data: [{ token: 'team-1', type: 2, displayName: 'Team', unreadMessages: 1, lastActivity: Math.floor(Date.now() / 1000) }],
        },
      }));
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      state.baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve({
        state,
        baseUrl: state.baseUrl,
        resetCounts() {
          state.totalRequests = 0;
          state.maxConcurrentObserved = 0;
          state.byEndpoint = { user: 0, capabilities: 0, files: 0, talk: 0, other: 0 };
        },
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}

function createTestHarness(baseUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stpm-nc-ctrl-'));
  const cfg = loadConfig({
    NODE_ENV: 'test',
    SMARTTECH_DATA_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'cfg_nc_ctrl',
    DB_USER: 'root',
    DB_PASSWORD: 'test-password',
    SESSION_SECRET: 's'.repeat(48),
    DATA_ENCRYPTION_KEY: 'd'.repeat(64),
    INTEGRATIONS_ALLOW_LOCALHOST: '1',
    NEXTCLOUD_BASE_URL: baseUrl,
    NEXTCLOUD_ALLOWED_HOSTS: new URL(baseUrl).host,
  });
  cfg.integrations.allowLocalInTest = true;
  cfg.integrations.nextcloud.defaultBaseUrl = baseUrl;
  cfg.integrations.backgroundSpacingMs = 0;
  cfg.integrations.rateLimitJitterRatio = 0;

  const dbPath = path.join(dir, 'test.sqlite');
  const db = openDatabase(dbPath);
  initSqliteBackupSchema(db.raw);
  bindNextcloudControlDb(db);

  const routes = [];
  const addRoute = (method, pattern, opts, handler) => routes.push({ method, pattern, opts: opts || {}, handler });
  registerIntegrationRoutes(addRoute, { db, workDb: db, cfg });
  registerMonitoringAndIncidentRoutes(addRoute, { db, workDb: db, cfg, notify: () => {} });
  registerNextcloudControlRoutes(addRoute, { db, cfg });

  const call = async (method, pattern, { user, params = {}, body = {}, query = '' } = {}) => {
    const r = routes.find(x => x.method === method && x.pattern === pattern);
    assert.ok(r, `Route not found: ${method} ${pattern}`);
    if (r.opts?.roles && !r.opts.roles.includes(user?.access)) {
      const err = new Error('Forbidden');
      err.status = 403;
      throw err;
    }
    return r.handler({
      req: { headers: {} },
      res: {},
      user,
      params,
      body,
      url: new URL(`http://127.0.0.1${pattern}${query}`),
      ip: '127.0.0.1',
      userAgent: 'test',
    });
  };

  const pwdHash = hashPasswordSync('StrongPass!2026');
  const users = [];
  for (let i = 1; i <= 20; i++) {
    const role = i === 1 ? 'super_admin' : (i === 2 ? 'admin' : (i === 3 ? 'manager' : 'employee'));
    const res = db.run(
      "INSERT INTO users (name, email, password_hash, access, active, account_status, department) VALUES (?, ?, ?, ?, 1, 'active', ?)",
      `Emp ${i}`, `emp${i}@bebest.am`, pwdHash, role, i % 2 === 0 ? 'Engineering' : 'Operations'
    );
    const uid = Number(res.lastInsertRowid);
    users.push({ id: uid, name: `Emp ${i}`, email: `emp${i}@bebest.am`, access: role });
    upsertIntegration(db, cfg, {
      userId: uid,
      provider: 'nextcloud',
      baseUrl,
      authType: 'admin_preconfigured',
      accountId: `emp${i}`,
      loginName: `emp${i}`,
      accountEmail: `emp${i}@bebest.am`,
      accountName: `Emp ${i}`,
      accessSecret: `secret-emp-${i}`,
      capabilities: { talkInstalled: true, talkRoomApiVersion: 'v4' },
      status: 'connected',
      lastCheckedAt: '2020-01-01 00:00:00',
    });
  }

  return {
    dir,
    dbPath,
    cfg,
    db,
    users,
    sa: users[0],
    admin: users[1],
    emp: users[3],
    call,
    cleanup() {
      resetNextcloudControlRuntime({ clearDbBinding: true });
      upstreamBreakers.clear();
      upstreamHostScheduler.clear();
      clearNextcloudCapabilitiesCache();
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

test('Nextcloud Control Center: operating modes, emergency pause/suspend, persistence across restart, RBAC & credential preservation', async () => {
  const mock = await createControlledNextcloudUpstream();
  const h = createTestHarness(mock.baseUrl);
  try {
    // 1. Default balanced mode is conservative: unread polling & Files/Talk background sweeps OFF by default
    const initCtrl = await h.call('GET', '/api/admin/nextcloud/control', { user: h.sa });
    assert.equal(initCtrl.settings.operatingMode, 'balanced');
    assert.equal(initCtrl.settings.unreadPollingEnabled, false);
    assert.equal(initCtrl.settings.filesBackgroundSyncEnabled, false);
    assert.equal(initCtrl.settings.talkBackgroundPollingEnabled, false);
    assert.equal(initCtrl.settings.pauseBackground, false);
    assert.equal(initCtrl.settings.suspendAll, false);

    // RBAC: non-super_admin cannot access control or dashboard
    await assert.rejects(() => h.call('GET', '/api/admin/nextcloud/control', { user: h.admin }), { status: 403 });
    await assert.rejects(() => h.call('GET', '/api/admin/nextcloud/dashboard', { user: h.emp }), { status: 403 });

    // 2. Unread polling from 20 employees x 3 browser tabs = 60 calls -> ZERO upstream requests under conservative default!
    mock.resetCounts();
    const unreadCalls = [];
    for (const u of h.users) {
      for (let tab = 0; tab < 3; tab++) {
        unreadCalls.push(h.call('GET', '/api/chat/talk/rooms', { user: u, query: '?source=unread_poll' }));
      }
    }
    const unreadResults = await Promise.all(unreadCalls);
    assert.ok(unreadResults.every(r => r.pollingDisabled === true));
    assert.equal(mock.state.totalRequests, 0, 'Default balanced mode must block unread polling storms (0 Nextcloud requests vs 60 before)');

    // 3. Scheduled background monitoring in balanced mode checks Profile ONLY (no WebDAV Files or Talk probes)
    mock.resetCounts();
    const balancedSweep = await runIntegrationMonitoringSweep(h.db, h.cfg, { force: false });
    assert.equal(balancedSweep.checked, 20);
    assert.equal(mock.state.byEndpoint.user, 20);
    assert.equal(mock.state.byEndpoint.files, 0, 'Balanced mode must NOT fire WebDAV PROPFIND in background sweeps by default');
    assert.equal(mock.state.byEndpoint.talk, 0, 'Balanced mode must NOT fire Talk rooms in background sweeps by default');

    // 4. Manual mode disables ALL background monitoring while allowing explicit interactive Files/Talk
    await h.call('PUT', '/api/admin/nextcloud/control', { user: h.sa, body: { operatingMode: 'manual' } });
    h.db.run("UPDATE user_integrations SET last_checked_at = '2020-01-01 00:00:00'");
    mock.resetCounts();
    const manualSweep = await runIntegrationMonitoringSweep(h.db, h.cfg, { force: false });
    assert.equal(manualSweep.checked, 0, 'Manual mode must execute zero background monitoring checks');
    assert.equal(mock.state.totalRequests, 0);
    const manualFiles = await h.call('GET', '/api/integrations/nextcloud/files', { user: h.emp });
    assert.equal(manualFiles.items.length, 1, 'Explicit interactive Files open must still work in Manual mode');

    // 5. Emergency Pause Background stops background sweeps, preserves interactive Files & credentials
    await h.call('PUT', '/api/admin/nextcloud/control', { user: h.sa, body: { operatingMode: 'automatic', backgroundMonitoringEnabled: true } });
    await h.call('POST', '/api/admin/nextcloud/emergency', { user: h.sa, body: { pauseBackground: true, reason: 'Load spike' } });
    mock.resetCounts();
    const pausedSweep = await runIntegrationMonitoringSweep(h.db, h.cfg, { force: false });
    assert.equal(pausedSweep.checked, 0);
    assert.equal(mock.state.totalRequests, 0);
    const interWhilePaused = await h.call('GET', '/api/integrations/nextcloud/files', { user: h.emp, query: '?force=1' });
    assert.equal(interWhilePaused.items.length, 1, 'Interactive Files still works when only background is paused');

    // 6. Emergency Suspend ALL blocks both background AND interactive, persists across restart, preserves credentials!
    await h.call('POST', '/api/admin/nextcloud/emergency', { user: h.sa, body: { suspendAll: true, reason: 'Upstream outage' } });
    mock.resetCounts();
    await assert.rejects(
      () => h.call('GET', '/api/integrations/nextcloud/files', { user: h.emp, query: '?force=1' }),
      err => err.code === 'NEXTCLOUD_SUSPENDED'
    );
    assert.equal(mock.state.totalRequests, 0, 'Suspend All must send ZERO outbound requests to Nextcloud');

    // Simulate application restart: reopen DB and verify emergency state & all 20 encrypted credentials survived
    resetNextcloudControlRuntime({ clearDbBinding: true });
    const reopened = openDatabase(h.dbPath);
    try {
      bindNextcloudControlDb(reopened);
      const afterRestart = getNextcloudControlSettings(reopened, { fresh: true });
      assert.equal(afterRestart.suspendAll, true);
      assert.equal(afterRestart.pauseBackground, true);
      assert.equal(afterRestart.emergencyReason, 'Upstream outage');
      for (const u of h.users) {
        const cred = getIntegrationWithSecrets(reopened, h.cfg, u.id, 'nextcloud');
        assert.equal(cred.accessSecret, `secret-emp-${u.id}`, `Credential preserved across restart for user ${u.id}`);
        assert.equal(cred.status, 'connected', 'Emergency suspension must never invalidate connected status');
      }
    } finally {
      reopened.close();
      bindNextcloudControlDb(h.db);
    }
  } finally {
    h.cleanup();
    await mock.close();
  }
});

test('Nextcloud Governor Load & Multi-Worker Test: global RPM, per-user RPM, deduplication, half-open single probe, disguised 403, latency backoff & UID self-heal', async () => {
  const mock = await createControlledNextcloudUpstream();
  const h = createTestHarness(mock.baseUrl);
  try {
    // 1. Request deduplication: 10 simultaneous identical reads -> 1 upstream request + 9 suppressed duplicates!
    mock.resetCounts();
    mock.state.delayMs = 40;
    const empConn = getIntegrationWithSecrets(h.db, h.cfg, h.emp.id, 'nextcloud');
    const dedupPromises = Array.from({ length: 10 }, () =>
      listNextcloudFiles(empConn, h.cfg, '/', { db: h.db, employeeId: h.emp.id })
    );
    const dedupRes = await Promise.all(dedupPromises);
    mock.state.delayMs = 0;
    assert.equal(dedupRes.length, 10);
    assert.equal(mock.state.byEndpoint.files, 1, '10 simultaneous identical Files calls must coalesce into 1 upstream request');

    // 2. Distributed Global RPM Limit across 2 simulated Passenger workers (cannot be exceeded even by manual/bulk checks!)
    const msLeftInMinute = 60_000 - (Date.now() % 60_000);
    if (msLeftInMinute < 4000) {
      await new Promise(resolve => setTimeout(resolve, msLeftInMinute + 50));
    }
    saveNextcloudControlSettings(h.db, h.sa, {
      operatingMode: 'automatic',
      globalRpmLimit: 8,
      perUserRpmLimit: 8,
      maxConcurrentRequests: 2,
    });
    h.db.run('DELETE FROM nextcloud_rate_buckets');
    mock.resetCounts();

    // Simulate Passenger Worker A + Worker B sharing the same DB (different paths so dedup doesn't coalesce)
    const workerDbB = openDatabase(h.dbPath);
    try {
      const burst = [];
      for (let i = 0; i < 20; i++) {
        const targetDb = i % 2 === 0 ? h.db : workerDbB;
        const u = h.users[i % 10];
        const c = getIntegrationWithSecrets(targetDb, h.cfg, u.id, 'nextcloud');
        burst.push(
          listNextcloudFiles(c, h.cfg, `/folder-${i}`, { db: targetDb, employeeId: u.id })
            .then(() => 'ok')
            .catch(err => err.code || 'err')
        );
      }
      const outcomes = await Promise.all(burst);
      const okCount = outcomes.filter(x => x === 'ok').length;
      const rlCount = outcomes.filter(x => x === 'UPSTREAM_RATE_LIMIT').length;
      assert.equal(okCount, 8, 'Exactly globalRpmLimit (8) requests succeed across two Passenger workers');
      assert.equal(rlCount, 12, 'Remaining 12 requests are strictly blocked locally by distributed global RPM limit');
      assert.equal(mock.state.totalRequests, 8, 'Upstream Nextcloud MUST NEVER receive more than globalRpmLimit (8) requests');
      assert.ok(mock.state.maxConcurrentObserved <= 2, `Max concurrent requests (${mock.state.maxConcurrentObserved}) must stay within limit`);
    } finally {
      workerDbB.close();
    }

    // 3. Disguised HTTP 403 brute-force / rate-limit MUST be classified as 429 UPSTREAM_RATE_LIMIT (not REMOTE_ACCESS_REQUIRED!)
    saveNextcloudControlSettings(h.db, h.sa, { globalRpmLimit: 100, perUserRpmLimit: 50, rateLimitCooldownSeconds: 10 });
    h.db.run('DELETE FROM nextcloud_rate_buckets');
    resetNextcloudRuntimeState(h.db);
    mock.state.mode = 'disguised_403_rl';
    await assert.rejects(
      () => listNextcloudFiles(empConn, h.cfg, '/test-403-rl', { db: h.db, employeeId: h.emp.id }),
      err => err.code === 'UPSTREAM_RATE_LIMIT' && err.status === 429
    );
    const rtAfter403Rl = getNextcloudRuntimeState(h.db, mock.baseUrl);
    assert.ok(rtAfter403Rl.cooldownRemainingSec > 0, 'Disguised 403 brute-force must activate shared cooldown');

    // 4. Circuit Breaker + Single Half-Open Recovery Probe (10 concurrent callers -> ONLY 1 recovery probe!)
    resetNextcloudRuntimeState(h.db);
    h.db.run('DELETE FROM nextcloud_rate_buckets');
    saveNextcloudControlSettings(h.db, h.sa, { circuitBreakerRecoverySeconds: 15, maxRetryAttempts: 0 });
    mock.state.mode = 'outage_503';
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() => listTalkRooms(empConn, h.cfg, { db: h.db, employeeId: h.emp.id, etag: `e${i}` }));
    }
    const openRt = getNextcloudRuntimeState(h.db, mock.baseUrl);
    assert.equal(openRt.circuitState, 'open', 'Circuit must open after 3 interactive 503 failures');

    // Fast-forward circuit_open_until_ms to trigger half_open, then fire 6 concurrent callers while upstream is slow
    h.db.run('UPDATE nextcloud_runtime_state SET circuit_open_until_ms = ? WHERE installation_key = ?', Date.now() - 1000, mock.baseUrl);
    upstreamBreakers.clear();
    mock.state.mode = 'ok';
    mock.state.delayMs = 50;
    mock.resetCounts();
    const probeResults = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        listTalkRooms(empConn, h.cfg, { db: h.db, employeeId: h.emp.id, etag: `probe-${i}` })
          .then(() => 'ok')
          .catch(err => err.code)
      )
    );
    mock.state.delayMs = 0;
    assert.equal(probeResults.filter(x => x === 'ok').length, 1, 'Exactly ONE controlled recovery probe allowed in half_open state');
    assert.equal(probeResults.filter(x => x === 'UPSTREAM_CIRCUIT_OPEN').length, 5, 'Other 5 callers wait instead of thundering-herd probing');
    assert.equal(getNextcloudRuntimeState(h.db, mock.baseUrl).circuitState, 'closed', 'Circuit closes after successful recovery probe');

    // 5. High-latency adaptive server protection suspends background traffic after 2 consecutive slow responses
    saveNextcloudControlSettings(h.db, h.sa, { highLatencyThresholdMs: 1000, rateLimitCooldownSeconds: 30 });
    resetNextcloudRuntimeState(h.db);
    h.db.run('DELETE FROM nextcloud_rate_buckets');
    mock.state.delayMs = 1050;
    await listTalkRooms(empConn, h.cfg, { db: h.db, employeeId: h.emp.id, etag: 'slow-1' });
    await listTalkRooms(empConn, h.cfg, { db: h.db, employeeId: h.emp.id, etag: 'slow-2' });
    mock.state.delayMs = 0;
    const rtSlow = getNextcloudRuntimeState(h.db, mock.baseUrl);
    assert.ok(rtSlow.adaptiveBgRemainingSec > 0, 'Repeated high latency must activate adaptive background suspension');
    assert.equal(rtSlow.adaptiveReason, 'high_latency');
    await assert.rejects(
      () => governedNextcloudRequest(`${mock.baseUrl}/ocs/v2.php/cloud/user?format=json`, h.cfg, {
        priority: 'background',
        db: h.db,
        component: 'monitoring',
      }),
      err => err.code === 'NEXTCLOUD_ADAPTIVE_BACKOFF'
    );

    // 6. Stale email-as-UID WebDAV 403 self-heals cleanly without losing credentials (INC-0C534479 root cause)
    resetNextcloudRuntimeState(h.db);
    h.db.run('DELETE FROM nextcloud_rate_buckets');
    upsertIntegration(h.db, h.cfg, {
      userId: h.emp.id,
      provider: 'nextcloud',
      baseUrl: mock.baseUrl,
      authType: 'admin_preconfigured',
      accountId: 'emp4@bebest.am', // stale email used as DAV path!
      loginName: 'emp4@bebest.am',
      accountEmail: 'emp4@bebest.am',
      accountName: 'Emp 4',
      accessSecret: 'secret-emp-4',
      capabilities: { talkInstalled: true, talkRoomApiVersion: 'v4' },
      status: 'connected',
    });
    mock.state.mode = 'email_dav_403';
    const healedFiles = await h.call('GET', '/api/integrations/nextcloud/files', { user: h.emp, query: '?force=1' });
    assert.equal(healedFiles.items.length, 1, 'Stale email-UID WebDAV 403 must self-heal via /cloud/user UID lookup');
    const healedConn = getIntegrationWithSecrets(h.db, h.cfg, h.emp.id, 'nextcloud');
    assert.equal(healedConn.accountId, 'emp4', 'Authoritative Nextcloud UID persisted to DB');
    assert.equal(healedConn.accessSecret, 'secret-emp-4', 'Encrypted credential preserved');

    // 7. Dashboard API generates ZERO outbound Nextcloud requests and returns accurate metrics across 1h/24h/7d/30d
    mock.resetCounts();
    for (const range of ['1h', '24h', '7d', '30d']) {
      const dash = await h.call('GET', '/api/admin/nextcloud/dashboard', { user: h.sa, query: `?range=${range}` });
      assert.equal(dash.ok, true);
      assert.equal(dash.range, range);
      assert.ok(dash.summary.totalRequests > 0);
      assert.ok(dash.summary.suppressedDuplicates >= 9, 'Dashboard must report suppressed duplicates');
      assert.ok(dash.summary.rateLimitedRequests >= 12, 'Dashboard must report rate-limited requests');
      assert.ok(dash.summary.topComponent, 'Dashboard must identify highest-volume component');
      assert.ok(Array.isArray(dash.series) && dash.series.length > 0);
      assert.ok(Array.isArray(dash.byEmployee) && dash.byEmployee.length > 0);
    }
    assert.equal(mock.state.totalRequests, 0, 'Monitoring dashboard MUST NEVER generate outbound Nextcloud requests');

    // 8. Employee Directory filters: role, unresolvedIncidents, resolvedIncidents
    recordEmployeeIncident(h.db, { employeeId: h.emp.id, component: 'nextcloud_files', category: 'access_denied', severity: 'medium', message: 'Open issue', errorCode: 'REMOTE_ACCESS_REQUIRED' });
    const resolvedRec = recordEmployeeIncident(h.db, { employeeId: h.users[4].id, component: 'nextcloud_talk', category: 'access_denied', severity: 'medium', message: 'Resolved issue', errorCode: 'REMOTE_ACCESS_REQUIRED' });
    h.db.run("UPDATE employee_incidents SET status = 'resolved' WHERE id = ?", resolvedRec.id);

    const managers = await h.call('GET', '/api/employees/directory', { user: h.sa, query: '?role=manager' });
    assert.equal(managers.total, 1);
    assert.equal(managers.items[0].access, 'manager');

    const withUnresolved = await h.call('GET', '/api/employees/directory', { user: h.sa, query: '?unresolvedIncidents=1' });
    assert.equal(withUnresolved.total, 1);
    assert.equal(withUnresolved.items[0].id, h.emp.id);

    const withResolved = await h.call('GET', '/api/employees/directory', { user: h.sa, query: '?resolvedIncidents=1' });
    assert.equal(withResolved.total, 1);
    assert.equal(withResolved.items[0].id, h.users[4].id);
  } finally {
    h.cleanup();
    await mock.close();
  }
});
