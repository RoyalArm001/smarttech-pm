import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { upstreamBreakers, upstreamHostScheduler } from '../../src/integrations/integrations-net.mjs';
import { resetNextcloudRuntimeState } from '../../src/integrations/nextcloud-control.mjs';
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
  verifyEmployeeIntegrationConnection,
} from '../../src/diagnostics/monitoring-and-incidents.mjs';
import { hashPassword } from '../../src/auth/crypto.mjs';

function makeTempDb(baseUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stpm-nc-mon-'));
  const cfg = loadConfig({
    NODE_ENV: 'test',
    SMARTTECH_DATA_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'cfg_only_nc_mon',
    DB_USER: 'root',
    DB_PASSWORD: 'test-config-password',
    SESSION_SECRET: 't'.repeat(48),
    DATA_ENCRYPTION_KEY: 'e'.repeat(64),
    INTEGRATIONS_ALLOW_LOCALHOST: '1',
    NEXTCLOUD_BASE_URL: baseUrl,
    NEXTCLOUD_ALLOWED_HOSTS: new URL(baseUrl).host,
  });
  cfg.integrations.allowLocalInTest = true;
  cfg.integrations.nextcloud.defaultBaseUrl = baseUrl;
  cfg.integrations.backgroundSpacingMs = 0;
  cfg.integrations.rateLimitBaseBackoffSec = 2;
  cfg.integrations.rateLimitJitterRatio = 0;
  const db = openDatabase(path.join(dir, 'test.sqlite'));
  initSqliteBackupSchema(db.raw);
  return {
    dir,
    cfg,
    db,
    cleanup() {
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

async function seedEmployees(db, count = 16) {
  const pwd = await hashPassword('StrongPass!2026');
  const ids = [];
  for (let i = 1; i <= count; i++) {
    const email = `emp${i}@bebest.am`;
    const res = db.run(
      `INSERT INTO users (name, email, password_hash, access, active, account_status)
       VALUES (?, ?, ?, ?, 1, 'active')`,
      `Employee ${i}`,
      email,
      pwd,
      i === 1 ? 'super_admin' : 'employee'
    );
    ids.push({ id: Number(res.lastInsertRowid), email, login: `emp${i}` });
  }
  return ids;
}

test('Nextcloud follow-up: capabilities cache is isolated per login on the same server', async () => {
  const mock = await createMockNextcloudServer();
  const env = makeTempDb(mock.baseUrl);
  try {
    clearNextcloudCapabilitiesCache();
    mock.state.capabilitiesByLogin.set('files-only', { files: {}, files_sharing: { api_enabled: true } });
    const one = await fetchNextcloudProfileAndCapabilities({ baseUrl: mock.baseUrl, loginName: 'files-only', appPassword: 'synthetic' }, env.cfg);
    const two = await fetchNextcloudProfileAndCapabilities({ baseUrl: mock.baseUrl, loginName: 'talk-user', appPassword: 'synthetic' }, env.cfg);
    assert.equal(one.capabilities.talkInstalled, false);
    assert.equal(two.capabilities.talkInstalled, true, 'One user without Talk must not disable Talk for other users');
    const before = mock.state.totalRequests;
    await fetchNextcloudProfileAndCapabilities({ baseUrl: mock.baseUrl, loginName: 'talk-user', appPassword: 'synthetic' }, env.cfg);
    assert.equal(mock.state.totalRequests - before, 1, 'Same-user capability caching remains enabled');
  } finally { env.cleanup(); clearNextcloudCapabilitiesCache(); upstreamHostScheduler.clear(); upstreamBreakers.clear(); await mock.close(); }
});

test('Nextcloud follow-up: HTTP 200 with HTML, invalid capabilities or failed OCS metadata is not a verified account', async () => {
  const mock = await createMockNextcloudServer();
  const env = makeTempDb(mock.baseUrl);
  try {
    for (const mode of ['invalid_profile', 'invalid_capabilities', 'failed_ocs']) {
      clearNextcloudCapabilitiesCache();
      mock.state.mode = mode;
      await assert.rejects(fetchNextcloudProfileAndCapabilities({ baseUrl: mock.baseUrl, loginName: 'test', appPassword: 'synthetic' }, env.cfg),
        error => error.code === 'UPSTREAM_INVALID_RESPONSE' && !error.message.includes('Upstream sign-in page'), mode);
    }
  } finally { env.cleanup(); clearNextcloudCapabilitiesCache(); upstreamHostScheduler.clear(); upstreamBreakers.clear(); await mock.close(); }
});

async function nextcloudRouteFixture() {
  const mock = await createMockNextcloudServer();
  const env = makeTempDb(mock.baseUrl);
  const [user] = await seedEmployees(env.db, 1);
  upsertIntegration(env.db, env.cfg, { userId: user.id, provider: 'nextcloud', baseUrl: mock.baseUrl,
    authType: 'app_password', accountId: 'fixture', loginName: 'fixture', accessSecret: 'preserved-fixture-secret',
    status: 'connected', capabilities: { talkInstalled: true, talkRoomApiVersion: 'v4' } });
  const routes = [];
  registerIntegrationRoutes((method, pattern, opts, handler) => routes.push({ method, pattern, handler }), { db: env.db, workDb: env.db, cfg: env.cfg });
  const call = (method, pattern, query = '') => routes.find(r => r.method === method && r.pattern === pattern).handler({ user, url: new URL('http://localhost' + pattern + query) });
  return { mock, env, user, call, async close() { env.cleanup(); clearNextcloudCapabilitiesCache(); upstreamHostScheduler.clear(); upstreamBreakers.clear(); await mock.close(); } };
}

test('Nextcloud follow-up: live Files and Talk 401 remain component failures and preserve the connected account', async () => {
  const fx = await nextcloudRouteFixture();
  try {
    const encrypted = fx.env.db.get('SELECT access_secret_enc FROM user_integrations WHERE user_id = ?', fx.user.id).access_secret_enc;
    fx.mock.state.mode = 'files_401';
    await assert.rejects(fx.call('GET', '/api/integrations/nextcloud/files', '?force=1'), error => error.status === 403 && error.code === 'REMOTE_ACCESS_REQUIRED');
    assert.equal(getIntegrationWithSecrets(fx.env.db, fx.env.cfg, fx.user.id, 'nextcloud').status, 'connected');
    assert.equal(fx.env.db.get("SELECT component FROM employee_incidents WHERE employee_id = ? ORDER BY id DESC LIMIT 1", fx.user.id).component, 'nextcloud_files');
    fx.mock.state.mode = 'talk_401';
    const talk = await fx.call('GET', '/api/chat/talk/rooms', '?force=1');
    assert.equal(talk.code, 'REMOTE_ACCESS_REQUIRED');
    assert.equal(talk.connected, true);
    assert.equal(getIntegrationWithSecrets(fx.env.db, fx.env.cfg, fx.user.id, 'nextcloud').status, 'connected');
    assert.equal(fx.env.db.get("SELECT component FROM employee_incidents WHERE employee_id = ? ORDER BY id DESC LIMIT 1", fx.user.id).component, 'nextcloud_talk');
    assert.equal(fx.env.db.get('SELECT access_secret_enc FROM user_integrations WHERE user_id = ?', fx.user.id).access_secret_enc, encrypted);
    fx.mock.state.mode = 'ok';
    await fx.call('GET', '/api/integrations/nextcloud/files', '?force=1');
    assert.equal(getIntegrationWithSecrets(fx.env.db, fx.env.cfg, fx.user.id, 'nextcloud').accessSecret, 'preserved-fixture-secret');
  } finally { await fx.close(); }
});

test('Nextcloud follow-up: profile-only checks preserve Files/Talk incidents and repeated live recovery clears new incidents', async () => {
  const fx = await nextcloudRouteFixture();
  try {
    const incident = component => recordEmployeeIncident(fx.env.db, { employeeId: fx.user.id, component,
      category: component === 'nextcloud' ? 'auth_expired' : 'access_denied', severity: 'medium', message: 'Synthetic incident',
      errorCode: component === 'nextcloud' ? 'INTEGRATION_REAUTH_REQUIRED' : 'REMOTE_ACCESS_REQUIRED' });
    const open = component => fx.env.db.all("SELECT id FROM employee_incidents WHERE employee_id = ? AND component = ? AND status IN ('new','investigating','in_progress')", fx.user.id, component).length;
    incident('nextcloud'); incident('nextcloud_files'); incident('nextcloud_talk');
    await fx.call('POST', '/api/integrations/nextcloud/test');
    assert.equal(open('nextcloud'), 0);
    assert.equal(open('nextcloud_files'), 1, 'A profile check did not verify WebDAV access');
    assert.equal(open('nextcloud_talk'), 1, 'A profile check did not verify Talk access');
    await fx.call('GET', '/api/integrations/nextcloud/files', '?force=1');
    assert.equal(open('nextcloud_files'), 0);
    assert.equal(open('nextcloud_talk'), 1);
    // Monitoring (or another Passenger process) records a new incident after the first successful guard.
    incident('nextcloud'); incident('nextcloud_files');
    await fx.call('GET', '/api/integrations/nextcloud/files', '?force=1');
    assert.equal(open('nextcloud'), 0);
    assert.equal(open('nextcloud_files'), 0);
    assert.equal(open('nextcloud_talk'), 1);
  } finally { await fx.close(); }
});

function createMockNextcloudServer() {
  const state = {
    mode: 'ok', // 'ok' | 'rate_limit' | 'outage_503' | 'talk_503' | 'auth_401_user'
    retryAfterSec: 2,
    auth401Login: '',
    delayMs: 0,
    totalRequests: 0,
    inFlight: 0,
    maxInFlight: 0,
    requestOrder: [],
    capabilitiesByLogin: new Map(),
  };

  const server = http.createServer((req, res) => {
    state.totalRequests += 1;
    state.inFlight += 1;
    if (state.inFlight > state.maxInFlight) state.maxInFlight = state.inFlight;

    const auth = String(req.headers.authorization || '');
    let login = '';
    if (auth.startsWith('Basic ')) {
      const dec = Buffer.from(auth.slice(6), 'base64').toString('utf8');
      login = dec.split(':')[0] || '';
    }
    state.requestOrder.push({ method: req.method, url: req.url, login });

    const finish = () => {
      state.inFlight = Math.max(0, state.inFlight - 1);
      if (state.mode === 'rate_limit') {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': String(state.retryAfterSec),
        });
        res.end(JSON.stringify({ message: 'Too Many Requests' }));
        return;
      }
      if (state.mode === 'outage_503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Service Unavailable' }));
        return;
      }
      if (state.mode === 'auth_401_user' && login === state.auth401Login) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }
      if (req.url.startsWith('/ocs/v2.php/cloud/user')) {
        if (state.mode === 'invalid_profile') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>Upstream sign-in page</html>');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ocs: { meta: { status: state.mode === 'failed_ocs' ? 'failure' : 'ok', statuscode: state.mode === 'failed_ocs' ? 997 : 200 }, data: { id: login, 'display-name': `NC ${login}`, email: `${login}@bebest.am` } },
        }));
        return;
      }
      if (req.url.startsWith('/ocs/v2.php/cloud/capabilities')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ocs: {
            meta: { status: 'ok', statuscode: 200 },
            data: {
              version: { string: '29.0.4' },
              capabilities: state.mode === 'invalid_capabilities' ? null : state.capabilitiesByLogin.get(login) || {
                files: {},
                files_sharing: { api_enabled: true },
                spreed: { features: ['conversation-v4', 'chat-v2'] },
              },
            },
          },
        }));
        return;
      }
      if (req.method === 'PROPFIND' && req.url.startsWith('/remote.php/dav/files/')) {
        if (state.mode === 'files_401') {
          res.writeHead(401); res.end(); return;
        }
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
          <d:response>
            <d:href>/remote.php/dav/files/${encodeURIComponent(login)}/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
          </d:response>
        </d:multistatus>`);
        return;
      }
      if (req.url.startsWith('/ocs/v2.php/apps/spreed/api/')) {
        if (state.mode === 'talk_401') {
          res.writeHead(401); res.end(); return;
        }
        if (state.mode === 'talk_503') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Talk temporarily unavailable' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ocs: { data: [] } }));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    };

    if (state.delayMs > 0) setTimeout(finish, state.delayMs);
    else finish();
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        origin: `http://127.0.0.1:${addr.port}`,
        state,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

test('Nextcloud 16-employee monitoring regression: scheduler, 429 cooldown, centralized incidents, restart recovery', async () => {
  upstreamBreakers.clear();
  upstreamHostScheduler.clear();
  clearNextcloudCapabilitiesCache();

  const mock = await createMockNextcloudServer();
  let env = null;
  try {
    env = makeTempDb(mock.baseUrl);
    const employees = await seedEmployees(env.db, 16);

    // 1. Persist encrypted credentials for 16 employees WITHOUT verifying yet (separated from verification).
    for (const emp of employees) {
      upsertIntegration(env.db, env.cfg, {
        userId: emp.id,
        provider: 'nextcloud',
        baseUrl: mock.baseUrl,
        authType: 'admin_preconfigured',
        accountId: emp.login,
        loginName: emp.login,
        accountEmail: emp.email,
        accountName: '',
        accessSecret: `app-secret-${emp.login}`,
        capabilities: {},
        status: 'connected',
        lastError: '',
        lastCheckedAt: null,
      });
    }

    // Verify all 16 encrypted credentials decrypt properly and NONE are marked needs_reauth.
    for (const emp of employees) {
      const conn = getIntegrationWithSecrets(env.db, env.cfg, emp.id, 'nextcloud');
      assert.ok(conn, `conn exists for ${emp.login}`);
      assert.equal(conn.accessSecret, `app-secret-${emp.login}`);
      assert.notEqual(conn.status, 'needs_reauth');
    }

    // 2. Healthy sweep across all 16 employees succeeds cleanly with capabilities caching & bounded concurrency.
    const t0 = Date.now();
    const healthySummary = await runIntegrationMonitoringSweep(env.db, env.cfg, { force: true });
    assert.equal(healthySummary.checked, 16);
    assert.equal(healthySummary.connected, 16);
    assert.equal(healthySummary.failed, 0);
    assert.equal(healthySummary.deferred, 0);
    assert.equal(mock.state.maxInFlight, 1, 'Background sweep must never burst parallel requests to the same host');
    assert.ok(Date.now() - t0 < 5000, 'Healthy 16-employee verification should complete rapidly');

    // Record each employee's verified last_sync_at before injecting an outage.
    const prevSyncByUser = new Map();
    for (const emp of employees) {
      const row = env.db.get(
        "SELECT last_sync_at AS lastSyncAt, status, files_status AS filesStatus, talk_status AS talkStatus FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'",
        emp.id
      );
      assert.equal(row.status, 'connected');
      assert.equal(row.filesStatus, 'connected');
      assert.equal(row.talkStatus, 'connected');
      assert.ok(row.lastSyncAt, 'last_sync_at must be set after verified connection');
      prevSyncByUser.set(emp.id, row.lastSyncAt);
    }

    // 3. Independent Profile / Files / Talk status: Talk returns 503 while Profile & Files stay connected.
    mock.state.mode = 'talk_503';
    const partialRes = await verifyEmployeeIntegrationConnection({
      db: env.db,
      cfg: env.cfg,
      userId: employees[0].id,
      provider: 'nextcloud',
      triggerSource: 'manual',
    });
    assert.equal(partialRes.profileStatus, 'connected');
    assert.equal(partialRes.filesStatus, 'connected');
    assert.equal(partialRes.talkStatus, 'temporarily_unavailable');
    assert.equal(partialRes.authStatus, 'valid', 'Temporary Talk 503 must NOT mark credentials expired');
    assert.notEqual(partialRes.status, 'needs_reauth');

    // 4. HTTP 429 + Retry-After shared across all 16 employees:
    //    - Background sweep suspends remaining employees immediately after first 429
    //    - Zero employees marked needs_reauth
    //    - last_sync_at preserved for all 16 employees
    //    - Single centralized system incident (employee_id IS NULL), NOT 16 per-employee incidents!
    upstreamBreakers.clear();
    upstreamHostScheduler.clear();
    mock.state.mode = 'rate_limit';
    mock.state.retryAfterSec = 2;
    const reqBefore429 = mock.state.totalRequests;
    const notifications = [];
    const rlSummary = await runIntegrationMonitoringSweep(env.db, env.cfg, {
      force: true,
      notify: payload => notifications.push(payload),
    });
    const reqDuring429 = mock.state.totalRequests - reqBefore429;
    assert.equal(rlSummary.checked, 1, 'Sweep must stop immediately after host enters 429 cooldown');
    assert.equal(rlSummary.deferred, 15, 'Remaining 15 employees must be deferred cleanly');
    assert.deepEqual(rlSummary.suspendedHosts, [mock.origin]);
    assert.equal(reqDuring429, 1, 'Must not hammer Nextcloud after receiving HTTP 429');
    assert.equal(upstreamHostScheduler.isHostCoolingDown(mock.origin), true);

    // Confirm NO employee was misclassified as needs_reauth and all last_sync_at values were preserved.
    for (const emp of employees) {
      const row = env.db.get(
        "SELECT status, last_sync_at AS lastSyncAt FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'",
        emp.id
      );
      assert.notEqual(row.status, 'needs_reauth', `Employee ${emp.login} must not become needs_reauth on 429`);
      assert.equal(row.lastSyncAt, prevSyncByUser.get(emp.id), `last_sync_at must be preserved for ${emp.login}`);
    }

    // Confirm ONE centralized rate_limited system incident (employee_id IS NULL) and ZERO per-employee incidents!
    const sharedRateLimitIncidents = env.db.all(
      "SELECT * FROM employee_incidents WHERE employee_id IS NULL AND component = 'nextcloud' AND category = 'rate_limited' AND status IN ('new', 'investigating', 'in_progress')"
    );
    const perEmployeeIncidents = env.db.all(
      "SELECT * FROM employee_incidents WHERE employee_id IS NOT NULL AND component LIKE 'nextcloud%' AND status IN ('new', 'investigating', 'in_progress')"
    );
    assert.equal(sharedRateLimitIncidents.length, 1, 'Shared 429 must be grouped into a single centralized system incident');
    assert.equal(perEmployeeIncidents.length, 0, 'Must not generate per-employee incidents for shared Nextcloud 429');

    // 5. Simulate application restart (clear in-memory scheduler/breakers), restore Nextcloud to 200 OK:
    //    - Credentials persist & decrypt across restart
    //    - Reconnection succeeds for all 16 employees
    //    - Centralized system incident auto-resolves after verified recovery!
    upstreamBreakers.clear();
    upstreamHostScheduler.clear();
    resetNextcloudRuntimeState(env.db);
    env.db.run('DELETE FROM nextcloud_rate_buckets');
    clearNextcloudCapabilitiesCache();
    mock.state.mode = 'ok';

    const recoveredSummary = await runIntegrationMonitoringSweep(env.db, env.cfg, { force: true });
    assert.equal(recoveredSummary.checked, 16);
    assert.equal(recoveredSummary.connected, 16);
    assert.equal(recoveredSummary.failed, 0);

    const openSharedAfterRecovery = env.db.all(
      "SELECT * FROM employee_incidents WHERE employee_id IS NULL AND component = 'nextcloud' AND status IN ('new', 'investigating', 'in_progress')"
    );
    const resolvedShared = env.db.all(
      "SELECT * FROM employee_incidents WHERE employee_id IS NULL AND component = 'nextcloud' AND status = 'resolved'"
    );
    assert.equal(openSharedAfterRecovery.length, 0, 'Centralized Nextcloud incidents must auto-resolve after verified recovery');
    assert.equal(resolvedShared.length, 2, 'Both centralized upstream_outage and rate_limited incidents must auto-resolve');

    // 6. Genuine 401 auth error for ONE employee marks ONLY that employee needs_reauth.
    mock.state.mode = 'auth_401_user';
    mock.state.auth401Login = employees[3].login;
    const authFailRes = await verifyEmployeeIntegrationConnection({
      db: env.db,
      cfg: env.cfg,
      userId: employees[3].id,
      provider: 'nextcloud',
      triggerSource: 'manual',
    });
    assert.equal(authFailRes.status, 'needs_reauth');
    assert.equal(authFailRes.authStatus, 'needs_reauth');
    const unaffected = env.db.get(
      "SELECT status FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'",
      employees[4].id
    );
    assert.equal(unaffected.status, 'connected');
    mock.state.mode = 'ok';

    // 7. Interactive priority ahead of queued background requests & overlapping sweep prevention.
    mock.state.delayMs = 25;
    mock.state.requestOrder = [];
    const bgConn1 = getIntegrationWithSecrets(env.db, env.cfg, employees[1].id, 'nextcloud');
    const bgConn2 = getIntegrationWithSecrets(env.db, env.cfg, employees[2].id, 'nextcloud');
    const interactiveConn = getIntegrationWithSecrets(env.db, env.cfg, employees[5].id, 'nextcloud');

    // Fill the single background slot, queue a 2nd background request, then immediately fire an interactive Files call.
    const pBg1 = listNextcloudFiles(bgConn1, env.cfg, '/', { priority: 'background' });
    const pBg2 = listNextcloudFiles(bgConn2, env.cfg, '/', { priority: 'background' });
    const pInteractive = listTalkRooms(interactiveConn, env.cfg, { priority: 'interactive' });
    await Promise.all([pBg1, pBg2, pInteractive]);

    const idxInteractive = mock.state.requestOrder.findIndex(r => r.login === employees[5].login);
    const idxBg2 = mock.state.requestOrder.findIndex(r => r.login === employees[2].login);
    assert.ok(idxInteractive >= 0 && idxBg2 >= 0);
    assert.ok(idxInteractive < idxBg2, 'Interactive employee request must run ahead of queued background monitoring');

    // Overlapping sweep guard (in-process)
    const [s1, s2] = await Promise.all([
      runIntegrationMonitoringSweep(env.db, env.cfg, { force: true }),
      runIntegrationMonitoringSweep(env.db, env.cfg, { force: true }),
    ]);
    assert.equal(s1.lockedByOtherProcess || s2.lockedByOtherProcess, true, 'Overlapping sweeps must be prevented');

    // Cross-process MySQL GET_LOCK simulation
    const fakeMysqlDb = {
      engine: 'mysql',
      get(sql) {
        if (sql.includes('GET_LOCK')) return { locked: 0 };
        return env.db.get(sql);
      },
    };
    const lockedRes = await runIntegrationMonitoringSweep(fakeMysqlDb, env.cfg, { force: true });
    assert.equal(lockedRes.lockedByOtherProcess, true);
    assert.equal(lockedRes.checked, 0);

    // Interactive login/profile works fast when healthy
    mock.state.delayMs = 0;
    const prof = await fetchNextcloudProfileAndCapabilities({
      baseUrl: mock.baseUrl,
      loginName: employees[0].login,
      appPassword: `app-secret-${employees[0].login}`,
    }, env.cfg, { priority: 'interactive' });
    assert.equal(prof.accountId, employees[0].login);
  } finally {
    upstreamBreakers.clear();
    upstreamHostScheduler.clear();
    clearNextcloudCapabilitiesCache();
    env?.cleanup();
    await mock.close();
  }
});

test('Nextcloud admin-preconfigured auto-connect across integrations, Files, Talk, legacy needs_reauth, singleFlight, 429 cooldown & case sensitivity', async () => {
  upstreamBreakers.clear();
  upstreamHostScheduler.clear();
  clearNextcloudCapabilitiesCache();

  const mock = await createMockNextcloudServer();
  let env = null;
  try {
    env = makeTempDb(mock.baseUrl);
    const employees = await seedEmployees(env.db, 5);
    const superAdmin = { id: employees[0].id, email: employees[0].email, access: 'super_admin', name: 'Employee 1' };
    const emp1 = { id: employees[1].id, email: employees[1].email, access: 'employee', name: 'Employee 2' };
    const emp2 = { id: employees[2].id, email: employees[2].email, access: 'employee', name: 'Employee 3' };
    const emp3 = { id: employees[3].id, email: employees[3].email, access: 'employee', name: 'Employee 4' };
    const emp4 = { id: employees[4].id, email: employees[4].email, access: 'employee', name: 'Employee 5' };

    const registered = [];
    registerIntegrationRoutes((method, pattern, opts, handler) => {
      registered.push({ method, pattern, opts, handler });
    }, { db: env.db, workDb: env.db, cfg: env.cfg });

    const findRoute = (method, pattern) => registered.find(r => r.method === method && r.pattern === pattern);
    const putAdminUserNc = findRoute('PUT', '/api/admin/integrations/nextcloud/users/:id');
    const getAdminUsersNc = findRoute('GET', '/api/admin/integrations/nextcloud/users');
    const getAdminUserNc = findRoute('GET', '/api/admin/integrations/nextcloud/users/:id');
    const getIntegrations = findRoute('GET', '/api/integrations');
    const getNcFiles = findRoute('GET', '/api/integrations/nextcloud/files');
    const getTalkRooms = findRoute('GET', '/api/chat/talk/rooms');

    // 1. Preconfigured employee saved with verifyNow: false (status='connected', lastCheckedAt=null, capabilities={})
    //    must show configured=true, connected=false to admin, then auto-connect and hydrate on GET /api/integrations
    const preRes = await putAdminUserNc.handler({
      user: superAdmin,
      params: { id: String(emp1.id) },
      body: { loginName: 'Armen.S', password: 'SecretPassword!1', verifyNow: false },
      ip: '127.0.0.1',
      userAgent: 'test',
    });
    assert.equal(preRes.reasonCode, 'PENDING_VERIFY');
    // Case-sensitive custom Nextcloud username must be preserved verbatim
    assert.equal(preRes.integration.loginName, 'Armen.S');

    const adminOneBefore = await getAdminUserNc.handler({ params: { id: String(emp1.id) } });
    assert.equal(adminOneBefore.configured, true);
    assert.equal(adminOneBefore.connected, false, 'Unverified verifyNow:false account must report connected=false until hydrated');

    const adminListBefore = await getAdminUsersNc.handler({ user: superAdmin });
    const emp1AdminRow = adminListBefore.users.find(u => u.userId === emp1.id);
    assert.equal(emp1AdminRow.configured, true);
    assert.equal(emp1AdminRow.connected, false);
    assert.equal(emp1AdminRow.loginName, 'Armen.S');

    const intRes1 = await getIntegrations.handler({ user: emp1 });
    assert.equal(intRes1.nextcloud.status, 'connected');
    assert.equal(intRes1.nextcloud.connected, true);
    assert.equal(intRes1.nextcloud.capabilities.talkInstalled, true);
    assert.equal(intRes1.nextcloud.accountId, 'Armen.S');
    assert.ok(intRes1.nextcloud.lastCheckedAt);

    const files1 = await getNcFiles.handler({ user: emp1, url: new URL('http://127.0.0.1/api/integrations/nextcloud/files') });
    assert.equal(files1.path, '/');

    const rooms1 = await getTalkRooms.handler({ user: emp1, url: new URL('http://127.0.0.1/api/chat/talk/rooms') });
    assert.equal(rooms1.connected, true);
    assert.equal(rooms1.available, true);

    // 2. Legacy preconfigured employee previously stuck in status='needs_reauth' (last_checked_at > 60s ago)
    //    must automatically reconnect when opening GET /api/integrations/nextcloud/files or GET /api/chat/talk/rooms
    upsertIntegration(env.db, env.cfg, {
      userId: emp2.id,
      provider: 'nextcloud',
      baseUrl: mock.baseUrl,
      authType: 'admin_preconfigured',
      accountId: 'emp3',
      loginName: 'emp3',
      accountEmail: emp2.email,
      accountName: '',
      accessSecret: 'SecretPassword!2',
      capabilities: {},
      status: 'needs_reauth',
      lastError: 'Old transient auth error',
      lastCheckedAt: '2020-01-01 00:00:00',
    });

    const files2 = await getNcFiles.handler({ user: emp2, url: new URL('http://127.0.0.1/api/integrations/nextcloud/files') });
    assert.equal(files2.path, '/');
    const emp2After = getIntegrationWithSecrets(env.db, env.cfg, emp2.id, 'nextcloud');
    assert.equal(emp2After.status, 'connected');
    assert.equal(emp2After.capabilities.talkInstalled, true);

    // 3. Concurrent calls (GET /api/integrations + GET /api/chat/talk/rooms + GET /api/integrations/nextcloud/files)
    //    deduplicate via singleFlight into a single /cloud/user call and reuse cached /cloud/capabilities
    upsertIntegration(env.db, env.cfg, {
      userId: emp3.id,
      provider: 'nextcloud',
      baseUrl: mock.baseUrl,
      authType: 'admin_preconfigured',
      accountId: 'emp4',
      loginName: 'emp4',
      accountEmail: emp3.email,
      accountName: '',
      accessSecret: 'SecretPassword!3',
      capabilities: {},
      status: 'needs_reauth',
      lastError: 'Legacy state',
      lastCheckedAt: '2020-01-01 00:00:00',
    });
    mock.state.delayMs = 20;
    mock.state.requestOrder = [];
    const [cInt, cRooms, cFiles] = await Promise.all([
      getIntegrations.handler({ user: emp3 }),
      getTalkRooms.handler({ user: emp3, url: new URL('http://127.0.0.1/api/chat/talk/rooms') }),
      getNcFiles.handler({ user: emp3, url: new URL('http://127.0.0.1/api/integrations/nextcloud/files') }),
    ]);
    mock.state.delayMs = 0;
    assert.equal(cInt.nextcloud.connected, true);
    assert.equal(cRooms.connected, true);
    assert.equal(cFiles.path, '/');
    const userReqsEmp3 = mock.state.requestOrder.filter(r => r.login === 'emp4' && r.url.includes('/cloud/user'));
    const capReqsEmp3 = mock.state.requestOrder.filter(r => r.login === 'emp4' && r.url.includes('/cloud/capabilities'));
    assert.equal(userReqsEmp3.length, 1, 'Concurrent auto-connect calls for the same employee must deduplicate into 1 /cloud/user request');
    assert.equal(capReqsEmp3.length, 1, 'Concurrent calls must fetch capabilities once for this employee instead of reusing another employee\'s permissions');

    // 4. When Nextcloud host is in 429 cooldown, auto-connect cleanly skips upstream without hammering Nextcloud or marking needs_reauth
    upsertIntegration(env.db, env.cfg, {
      userId: emp4.id,
      provider: 'nextcloud',
      baseUrl: mock.baseUrl,
      authType: 'admin_preconfigured',
      accountId: 'emp5',
      loginName: 'emp5',
      accountEmail: emp4.email,
      accountName: '',
      accessSecret: 'SecretPassword!4',
      capabilities: {},
      status: 'connected',
      lastError: '',
      lastCheckedAt: null,
    });
    upstreamHostScheduler.recordRateLimit(mock.origin, 5);
    const reqsBeforeCooling = mock.state.totalRequests;
    const coolingInt = await getIntegrations.handler({ user: emp4 });
    assert.equal(mock.state.totalRequests, reqsBeforeCooling, 'Must not call Nextcloud while host is in 429 cooldown');
    assert.notEqual(coolingInt.nextcloud.status, 'needs_reauth');
  } finally {
    upstreamBreakers.clear();
    upstreamHostScheduler.clear();
    clearNextcloudCapabilitiesCache();
    env?.cleanup();
    await mock.close();
  }
});

test('Nextcloud v1.10.1 monitoring isolation: 3600s default interval, background 503 never blocks interactive auth/Files/Talk or disconnects connected employees', async () => {
  const { getIntegrationMonitoringSettings, saveIntegrationMonitoringSettings } = await import('../../src/diagnostics/monitoring-and-incidents.mjs');
  upstreamBreakers.clear();
  upstreamHostScheduler.clear();
  clearNextcloudCapabilitiesCache();

  const mock = await createMockNextcloudServer();
  let env = null;
  try {
    env = makeTempDb(mock.baseUrl);
    const employees = await seedEmployees(env.db, 16);

    // 1. Default monitoring interval auto-upgrades untouched legacy 300s default to 3600s,
    //    while preserving any admin-customized interval.
    const defSettings = getIntegrationMonitoringSettings(env.db);
    assert.equal(defSettings.checkIntervalSeconds, 3600, 'Default monitoring interval must be 3600s');
    const savedCustom = saveIntegrationMonitoringSettings(env.db, { id: employees[0].id }, { checkIntervalSeconds: 900 });
    assert.equal(savedCustom.checkIntervalSeconds, 900);
    assert.equal(getIntegrationMonitoringSettings(env.db).checkIntervalSeconds, 900, 'Admin-configured monitoring interval must be preserved');

    // Seed 16 connected employees
    for (const emp of employees) {
      upsertIntegration(env.db, env.cfg, {
        userId: emp.id,
        provider: 'nextcloud',
        baseUrl: mock.baseUrl,
        authType: 'admin_preconfigured',
        accountId: emp.login,
        loginName: emp.login,
        accountEmail: emp.email,
        accessSecret: `iso-secret-${emp.login}`,
        status: 'connected',
      });
    }

    // 2. Simulate repeated background 503 errors that trip the BACKGROUND circuit breaker:
    //    - Connected employee DB status MUST stay 'connected' (never overwritten to 'error' or 'needs_reauth')
    //    - Credentials MUST remain intact & decryptable
    //    - Interactive employee Files & Talk requests MUST NOT be blocked by the background circuit breaker!
    mock.state.mode = 'outage_503';
    for (let i = 0; i < 4; i++) {
      await verifyEmployeeIntegrationConnection({
        db: env.db,
        cfg: env.cfg,
        userId: employees[i].id,
        provider: 'nextcloud',
        triggerSource: 'scheduled',
      });
    }
    assert.equal(upstreamHostScheduler.isHostCoolingDown(mock.origin, { priority: 'background' }), true, 'Background circuit should open after repeated background 503s');
    assert.equal(upstreamHostScheduler.isHostCoolingDown(mock.origin, { priority: 'interactive' }), false, 'Background 503s must NEVER trip the interactive circuit breaker');

    for (let i = 0; i < 4; i++) {
      const row = env.db.get("SELECT status FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", employees[i].id);
      assert.equal(row.status, 'connected', 'Temporary 503 outage must keep employee user_integrations.status=connected');
      const secretConn = getIntegrationWithSecrets(env.db, env.cfg, employees[i].id, 'nextcloud');
      assert.equal(secretConn.accessSecret, `iso-secret-${employees[i].login}`, 'Credentials must stay intact');
    }

    // Nextcloud recovers; interactive request succeeds IMMEDIATELY even while background breaker was open!
    mock.state.mode = 'ok';
    const interactiveConn = getIntegrationWithSecrets(env.db, env.cfg, employees[0].id, 'nextcloud');
    const filesRes = await listNextcloudFiles(interactiveConn, env.cfg, '/', { priority: 'interactive' });
    assert.ok(Array.isArray(filesRes.items), 'Interactive Nextcloud Files must work immediately without waiting for background circuit cooldown');
  } finally {
    upstreamBreakers.clear();
    upstreamHostScheduler.clear();
    clearNextcloudCapabilitiesCache();
    env?.cleanup();
    await mock.close();
  }
});

test('Nextcloud v1.10.3 error classification & INC-B7D768B8/INC-9CF16A85 prevention across 16 accounts (401/403/429/503/timeout/circuit/decrypt)', async () => {
  const { classifyNextcloudError, recordEmployeeIncident } = await import('../../src/diagnostics/monitoring-and-incidents.mjs');
  const { HttpError } = await import('../../src/core/validation.mjs');
  upstreamBreakers.clear();
  upstreamHostScheduler.clear();
  clearNextcloudCapabilitiesCache();

  const mock = await createMockNextcloudServer();
  let env = null;
  try {
    env = makeTempDb(mock.baseUrl);
    const employees = await seedEmployees(env.db, 16);

    // 1. Seed 16 configured employees (14 connected + 2 already confirmed needs_reauth)
    for (let i = 0; i < employees.length; i++) {
      const emp = employees[i];
      upsertIntegration(env.db, env.cfg, {
        userId: emp.id,
        provider: 'nextcloud',
        baseUrl: mock.baseUrl,
        authType: 'admin_preconfigured',
        accountId: emp.login,
        loginName: emp.login,
        accountEmail: emp.email,
        accessSecret: `v1103-secret-${emp.login}`,
        status: i >= 14 ? 'needs_reauth' : 'connected',
        lastCheckedAt: '2020-01-01 00:00:00',
      });
    }

    // 2. INC-B7D768B8 exact reproduction:
    //    Profile succeeds (200 OK), Files fails with 401, Talk hits 429 (Retry-After: 5).
    //    System-level rate_limited incident MUST carry UPSTREAM_RATE_LIMIT (NEVER INTEGRATION_REAUTH_REQUIRED)
    //    AND overall employee connection status MUST remain 'connected'!
    const mixedRes = await verifyEmployeeIntegrationConnection({
      db: env.db,
      cfg: env.cfg,
      userId: employees[0].id,
      provider: 'nextcloud',
      triggerSource: 'manual',
      ncProbes: {
        fetchProfile: async () => ({
          baseUrl: mock.baseUrl,
          accountId: employees[0].login,
          loginName: employees[0].login,
          accountName: employees[0].name,
          accountEmail: employees[0].email,
          capabilities: { talkInstalled: true, talkRoomApiVersion: 'v4' },
        }),
        listFiles: async () => { throw new HttpError(401, 'Требуется повторная авторизация Nextcloud', 'INTEGRATION_REAUTH_REQUIRED'); },
        listTalkRooms: async () => {
          const e = new HttpError(429, 'Nextcloud ограничил частоту запросов. Повторите позже.', 'UPSTREAM_RATE_LIMIT');
          e.retryAfterSec = 5;
          throw e;
        },
      },
    });
    assert.equal(mixedRes.dbStatus, 'connected', 'Files 401 after Profile 200 OK must NOT invalidate entire Nextcloud connection');
    assert.equal(mixedRes.authStatus, 'valid');
    assert.equal(mixedRes.filesStatus, 'error');
    assert.equal(mixedRes.talkStatus, 'rate_limited');

    const sysRateInc = env.db.get(
      "SELECT * FROM employee_incidents WHERE employee_id IS NULL AND component = 'nextcloud' AND category = 'rate_limited' ORDER BY id DESC LIMIT 1"
    );
    assert.ok(sysRateInc, 'Centralized system-level rate_limited incident must be created');
    assert.equal(sysRateInc.error_code, 'UPSTREAM_RATE_LIMIT', 'System rate_limited incident must NEVER carry INTEGRATION_REAUTH_REQUIRED (INC-B7D768B8)');
    assert.doesNotMatch(sysRateInc.sanitized_message, /повторн\S*\s+авториз|reauth/i);

    const filesEmpInc = env.db.get(
      "SELECT * FROM employee_incidents WHERE employee_id = ? AND component = 'nextcloud_files' ORDER BY id DESC LIMIT 1",
      employees[0].id
    );
    assert.ok(filesEmpInc, 'Files sub-component issue must be isolated on nextcloud_files');
    assert.equal(filesEmpInc.category, 'access_denied');
    assert.equal(filesEmpInc.error_code, 'REMOTE_ACCESS_REQUIRED');

    // Defensive invariant check in recordEmployeeIncident itself
    const guarded = recordEmployeeIncident(env.db, {
      employeeId: null,
      component: 'nextcloud',
      category: 'rate_limited',
      severity: 'medium',
      message: 'Требуется повторная авторизация Nextcloud',
      errorCode: 'INTEGRATION_REAUTH_REQUIRED',
    });
    const guardedRow = env.db.get('SELECT * FROM employee_incidents WHERE id = ?', guarded.id);
    assert.equal(guardedRow.error_code, 'UPSTREAM_RATE_LIMIT');

    // 3. Verify all 7 distinct error classifications: 401, 403, 429, 503, timeout, circuit breaker, decrypt failure
    assert.equal(classifyNextcloudError(new HttpError(401, 'unauth', 'INTEGRATION_REAUTH_REQUIRED')).category, 'auth_expired');
    assert.equal(classifyNextcloudError(new HttpError(403, 'forbidden', 'REMOTE_ACCESS_REQUIRED')).category, 'access_denied');
    assert.equal(classifyNextcloudError(new HttpError(429, 'rl', 'UPSTREAM_RATE_LIMIT')).category, 'rate_limited');
    assert.equal(classifyNextcloudError(new HttpError(503, 'unavail', 'UPSTREAM_UNAVAILABLE')).category, 'upstream_outage');
    assert.equal(classifyNextcloudError(new HttpError(504, 'timeout', 'UPSTREAM_TIMEOUT')).category, 'upstream_timeout');
    assert.equal(classifyNextcloudError(new HttpError(503, 'cb', 'UPSTREAM_CIRCUIT_OPEN')).category, 'circuit_breaker_open');
    assert.equal(classifyNextcloudError(new HttpError(500, 'dec', 'INTEGRATION_DECRYPT_ERROR')).category, 'credential_decryption_error');

    // 3a. HTTP 403 on Profile keeps connected status and creates access_denied (never needs_reauth)
    const res403 = await verifyEmployeeIntegrationConnection({
      db: env.db, cfg: env.cfg, userId: employees[1].id, provider: 'nextcloud', triggerSource: 'scheduled',
      ncProbes: { fetchProfile: async () => { throw new HttpError(403, 'Недостаточно прав в Nextcloud', 'REMOTE_ACCESS_REQUIRED'); } },
    });
    assert.equal(res403.dbStatus, 'connected', 'HTTP 403 must NOT downgrade connected employee to needs_reauth');
    assert.equal(res403.authStatus, 'valid');
    const inc403 = env.db.get("SELECT category, error_code, severity FROM employee_incidents WHERE employee_id = ? AND error_code = 'REMOTE_ACCESS_REQUIRED'", employees[1].id);
    assert.equal(inc403?.category, 'access_denied');
    assert.equal(inc403?.severity, 'medium');

    // 3b. Network timeout & Circuit breaker create separate system-level temporary incidents (never needs_reauth)
    const resTimeout = await verifyEmployeeIntegrationConnection({
      db: env.db, cfg: env.cfg, userId: employees[2].id, provider: 'nextcloud', triggerSource: 'scheduled',
      ncProbes: { fetchProfile: async () => { throw new HttpError(504, 'Внешний сервис не ответил вовремя', 'UPSTREAM_TIMEOUT'); } },
    });
    assert.equal(resTimeout.dbStatus, 'connected');
    assert.ok(env.db.get("SELECT id FROM employee_incidents WHERE employee_id IS NULL AND category = 'upstream_timeout' AND error_code = 'UPSTREAM_TIMEOUT'"));

    const resCb = await verifyEmployeeIntegrationConnection({
      db: env.db, cfg: env.cfg, userId: employees[3].id, provider: 'nextcloud', triggerSource: 'scheduled',
      ncProbes: { fetchProfile: async () => { throw new HttpError(503, 'Circuit open', 'UPSTREAM_CIRCUIT_OPEN'); } },
    });
    assert.equal(resCb.dbStatus, 'connected');
    assert.ok(env.db.get("SELECT id FROM employee_incidents WHERE employee_id IS NULL AND category = 'circuit_breaker_open' AND error_code = 'UPSTREAM_CIRCUIT_OPEN'"));

    // 3c. Local credential decryption failure is classified as INTEGRATION_DECRYPT_ERROR (never needs_reauth)
    //     and preserves the encrypted ciphertext untouched in DB!
    const origEnc = env.db.get("SELECT access_secret_enc FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", employees[4].id).access_secret_enc;
    const wrongKeyCfg = { ...env.cfg, dataKey: Buffer.from('f'.repeat(64), 'hex') };
    const decRes = await verifyEmployeeIntegrationConnection({
      db: env.db, cfg: wrongKeyCfg, userId: employees[4].id, provider: 'nextcloud', triggerSource: 'scheduled',
    });
    assert.equal(decRes.errorCode, 'INTEGRATION_DECRYPT_ERROR');
    assert.equal(decRes.dbStatus, 'error');
    assert.notEqual(decRes.dbStatus, 'needs_reauth', 'Local decryption failure must NEVER be marked needs_reauth');
    const afterEnc = env.db.get("SELECT access_secret_enc, status FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", employees[4].id);
    assert.equal(afterEnc.access_secret_enc, origEnc, 'Encrypted ciphertext must remain untouched after decrypt failure');
    assert.equal(afterEnc.status, 'error');
    assert.ok(env.db.get("SELECT id FROM employee_incidents WHERE employee_id = ? AND category = 'credential_decryption_error' AND error_code = 'INTEGRATION_DECRYPT_ERROR'", employees[4].id));
    // Restore status with real key for sweep test
    env.db.run("UPDATE user_integrations SET status = 'connected', last_checked_at = '2020-01-01 00:00:00', next_retry_after = NULL WHERE user_id = ? AND provider = 'nextcloud'", employees[4].id);

    // 4. INC-9CF16A85 prevention: Scheduled background sweep MUST skip already-confirmed needs_reauth accounts
    //    so rejected credentials never hammer Nextcloud and trigger brute-force 429 for all employees!
    mock.state.mode = 'ok';
    mock.state.requestOrder = [];
    for (let i = 0; i < 14; i++) {
      env.db.run("UPDATE user_integrations SET last_checked_at = '2020-01-01 00:00:00', next_retry_after = NULL WHERE user_id = ? AND provider = 'nextcloud'", employees[i].id);
    }
    // Concurrent overlapping sweeps: second call must report lockedByOtherProcess=true
    mock.state.delayMs = 15;
    const [sweep1, sweep2] = await Promise.all([
      runIntegrationMonitoringSweep(env.db, env.cfg, { force: false }),
      runIntegrationMonitoringSweep(env.db, env.cfg, { force: false }),
    ]);
    mock.state.delayMs = 0;
    assert.equal(sweep1.checked, 14, 'Scheduled sweep must check only the 14 non-needs_reauth accounts');
    assert.equal(sweep1.skipped, 2, 'Scheduled sweep must skip the 2 confirmed needs_reauth accounts');
    assert.equal(sweep2.lockedByOtherProcess, true, 'Overlapping sweep must be blocked by mutex');
    assert.equal(mock.state.requestOrder.filter(r => r.login === employees[14].login || r.login === employees[15].login).length, 0, 'Zero upstream requests must be sent for needs_reauth accounts during scheduled sweep');

    // 5. Verified recovery auto-resolves ALL centralized Nextcloud temporary incidents (preserving history!)
    const openTemp = env.db.all(
      "SELECT id FROM employee_incidents WHERE employee_id IS NULL AND component = 'nextcloud' AND category IN ('rate_limited', 'upstream_outage', 'upstream_timeout', 'circuit_breaker_open') AND status IN ('new', 'investigating', 'in_progress')"
    );
    assert.equal(openTemp.length, 0, 'All centralized temporary Nextcloud incidents must be auto-resolved after verified recovery');
    const resolvedHistory = env.db.all(
      "SELECT id, status FROM employee_incidents WHERE employee_id IS NULL AND component = 'nextcloud' AND status = 'resolved'"
    );
    assert.ok(resolvedHistory.length >= 3, 'Resolved historical incidents must be preserved in DB');

    // 6. Simulated restart: re-open DB and confirm all 16 employees' encrypted credentials remain intact
    env.db.close();
    const reopened = openDatabase(path.join(env.dir, 'test.sqlite'));
    try {
      for (const emp of employees) {
        const restored = getIntegrationWithSecrets(reopened, env.cfg, emp.id, 'nextcloud');
        assert.equal(restored.accessSecret, `v1103-secret-${emp.login}`, `Encrypted credentials must survive restart for ${emp.login}`);
      }
    } finally {
      reopened.close();
    }
  } finally {
    upstreamBreakers.clear();
    upstreamHostScheduler.clear();
    clearNextcloudCapabilitiesCache();
    env?.cleanup();
    await mock.close();
  }
});

test('Nextcloud password preservation (spaces & login-only update) and immediate incident auto-resolution on connect', async () => {
  const mock = await createMockNextcloudServer();
  let env;
  try {
    env = makeTempDb(mock.baseUrl);
    const seeded = await seedEmployees(env.db, 2);
    const admin = { id: seeded[0].id, email: seeded[0].email, access: 'super_admin' };
    const emp = { id: seeded[1].id, email: seeded[1].email, access: 'employee' };

    const routes = [];
    const rawRoute = (method, pattern, opts, handler) => routes.push({ method, pattern, opts, handler });
    registerIntegrationRoutes(rawRoute, { db: env.db, workDb: env.db, cfg: env.cfg });
    registerMonitoringAndIncidentRoutes(rawRoute, { db: env.db, workDb: env.db, cfg: env.cfg, notify: () => {} });
    const findRoute = (method, pattern) => routes.find(r => r.method === method && r.pattern === pattern);

    const putAdminNc = findRoute('PUT', '/api/admin/integrations/nextcloud/users/:id');
    const postNcTest = findRoute('POST', '/api/integrations/nextcloud/test');
    const getNcFiles = findRoute('GET', '/api/integrations/nextcloud/files');
    const getDash = findRoute('GET', '/api/admin/problems/dashboard');
    const getEmpInc = findRoute('GET', '/api/employees/:id/incidents');

    // 1. Seed an open INTEGRATION_REAUTH_REQUIRED incident for emp
    recordEmployeeIncident(env.db, {
      employeeId: emp.id,
      component: 'nextcloud',
      category: 'auth_expired',
      severity: 'high',
      message: 'Требуется повторная авторизация Nextcloud',
      errorCode: 'INTEGRATION_REAUTH_REQUIRED',
    });
    const dashBefore = await getDash.handler({
      user: admin,
      url: new URL('http://localhost/api/admin/problems/dashboard?status=active'),
    });
    assert.equal(dashBefore.incidents.length, 1);

    // 2. Save Nextcloud password containing leading/trailing spaces -> exact characters must be preserved,
    //    AND successful connect must immediately auto-resolve the open INTEGRATION_REAUTH_REQUIRED incident!
    const exactPass = '  NcPass With Spaces!  ';
    const saveRes = await putAdminNc.handler({
      user: admin,
      params: { id: String(emp.id) },
      body: { loginName: 'emp-nc@smarttech.local', password: exactPass },
      ip: '127.0.0.1',
      userAgent: 'test',
    });
    assert.equal(saveRes.connected, true);
    const stored1 = getIntegrationWithSecrets(env.db, env.cfg, emp.id, 'nextcloud');
    assert.equal(stored1.accessSecret, exactPass, 'Password leading/trailing spaces must never be trimmed');

    const dashAfterConnect = await getDash.handler({
      user: admin,
      url: new URL('http://localhost/api/admin/problems/dashboard?status=active'),
    });
    assert.equal(dashAfterConnect.incidents.length, 0, 'Active problems dashboard must clear resolved INTEGRATION_REAUTH_REQUIRED immediately');
    const empResolved = await getEmpInc.handler({
      user: admin,
      params: { id: String(emp.id) },
      url: new URL(`http://localhost/api/employees/${emp.id}/incidents?status=resolved`),
    });
    assert.equal(empResolved.incidents.length, 1, 'Resolved incident history must be preserved');

    // 3. Updating ONLY loginName (without resending password) must reuse saved password cleanly
    const loginOnlyRes = await putAdminNc.handler({
      user: admin,
      params: { id: String(emp.id) },
      body: { loginName: 'emp.alias@smarttech.local' },
      ip: '127.0.0.1',
      userAgent: 'test',
    });
    assert.equal(loginOnlyRes.connected, true);
    const stored2 = getIntegrationWithSecrets(env.db, env.cfg, emp.id, 'nextcloud');
    assert.equal(stored2.loginName, 'emp.alias@smarttech.local');
    assert.equal(stored2.accessSecret, exactPass, 'Login-only update must preserve existing encrypted password');

    // 4. POST /api/integrations/nextcloud/test immediately resolves open INTEGRATION_REAUTH_REQUIRED
    recordEmployeeIncident(env.db, {
      employeeId: emp.id,
      component: 'nextcloud',
      category: 'auth_expired',
      severity: 'high',
      message: 'Требуется повторная авторизация Nextcloud',
      errorCode: 'INTEGRATION_REAUTH_REQUIRED',
    });
    const testRes = await postNcTest.handler({ user: emp });
    assert.equal(testRes.ok, true);
    const activeAfterTest = await getEmpInc.handler({
      user: admin,
      params: { id: String(emp.id) },
      url: new URL(`http://localhost/api/employees/${emp.id}/incidents?status=active`),
    });
    assert.equal(activeAfterTest.incidents.length, 0, 'POST /api/integrations/nextcloud/test must resolve open reauth incidents');

    // 5. Successful live Nextcloud Files call auto-resolves stale INTEGRATION_REAUTH_REQUIRED for already-connected users
    recordEmployeeIncident(env.db, {
      employeeId: emp.id,
      component: 'nextcloud',
      category: 'auth_expired',
      severity: 'high',
      message: 'Старая ошибка авторизации Nextcloud',
      errorCode: 'INTEGRATION_REAUTH_REQUIRED',
    });
    await getNcFiles.handler({
      user: emp,
      url: new URL('http://localhost/api/integrations/nextcloud/files?path=/&force=1'),
    });
    const activeAfterLiveCall = await getEmpInc.handler({
      user: admin,
      params: { id: String(emp.id) },
      url: new URL(`http://localhost/api/employees/${emp.id}/incidents?status=active`),
    });
    assert.equal(activeAfterLiveCall.incidents.length, 0, 'Successful live Nextcloud API call must auto-resolve stale reauth incidents');

    // 6. Partial verification (profile connected, Files returns 403 access_denied) MUST still resolve auth_expired incident!
    recordEmployeeIncident(env.db, {
      employeeId: emp.id,
      component: 'nextcloud',
      category: 'auth_expired',
      severity: 'high',
      message: 'Требуется повторная авторизация Nextcloud',
      errorCode: 'INTEGRATION_REAUTH_REQUIRED',
    });
    const partialRes = await verifyEmployeeIntegrationConnection({
      db: env.db,
      cfg: env.cfg,
      userId: emp.id,
      provider: 'nextcloud',
      triggerSource: 'manual',
      ncProbes: {
        fetchProfile: async () => ({
          baseUrl: mock.baseUrl,
          accountId: 'emp.alias@smarttech.local',
          loginName: 'emp.alias@smarttech.local',
          accountEmail: 'emp-nc@smarttech.local',
          accountName: 'Connected Employee',
          capabilities: { talkInstalled: false },
        }),
        listFiles: async () => {
          const { HttpError } = await import('../../src/core/validation.mjs');
          throw new HttpError(403, 'Нет доступа к папке', 'REMOTE_ACCESS_REQUIRED');
        },
      },
    });
    assert.equal(partialRes.profileStatus, 'connected');
    const openReauth = env.db.all(
      "SELECT id FROM employee_incidents WHERE employee_id = ? AND error_code = 'INTEGRATION_REAUTH_REQUIRED' AND status IN ('new', 'investigating', 'in_progress')",
      emp.id
    );
    assert.equal(openReauth.length, 0, 'Verified Nextcloud profile auth must resolve INTEGRATION_REAUTH_REQUIRED even if Files has 403');
  } finally {
    upstreamBreakers.clear();
    upstreamHostScheduler.clear();
    clearNextcloudCapabilitiesCache();
    env?.cleanup();
    await mock.close();
  }
});
