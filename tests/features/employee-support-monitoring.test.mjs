import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/db/db.mjs';
import { initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { loginWithPassword } from '../../src/auth/auth.mjs';
import { hashPassword } from '../../src/auth/crypto.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import { upsertIntegration } from '../../src/integrations/integrations-store.mjs';
import { HttpError } from '../../src/core/validation.mjs';
import { renderServerNotification } from '../../src/core/i18n-server.mjs';
import {
  cleanupExpiredIncidents,
  recordEmployeeIncident,
  sanitizeErrorMessage,
  verifyEmployeeIntegrationConnection,
} from '../../src/diagnostics/monitoring-and-incidents.mjs';

function mkFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-emp-sup-'));
  const cfg = loadConfig({
    NODE_ENV: 'test',
    SMARTTECH_DATA_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'cfg_only_emp_sup',
    DB_USER: 'root',
    DB_PASSWORD: 'test-config-password',
    BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'),
    LOGS_DIR: path.join(dir, 'logs'),
    APP_URL: 'https://pm.test.local',
  });
  const dbPath = path.join(dir, 'test.sqlite');
  const db = openDatabase(dbPath);
  initSqliteBackupSchema(db.raw);
  return {
    dir,
    cfg,
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function callRoute(routes, method, urlPath, { user, body, query = '' } = {}) {
  const fullUrl = new URL(`http://127.0.0.1${urlPath}${query ? '?' + query : ''}`);
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = fullUrl.pathname.match(r.re);
    if (!m) continue;
    if (!r.public && (!user || !user.id)) throw new HttpError(401, 'Требуется вход');
    if (r.roles && !r.roles.includes(user.access)) throw new HttpError(403, 'Недостаточно прав');
    const params = m.groups || {};
    return await r.handler({
      user,
      params,
      body: body ?? {},
      url: fullUrl,
      ip: '127.0.0.1',
      userAgent: 'test-runner',
      auth: { csrfCookie: 'csrf' },
      req: { headers: {} },
      res: {},
    });
  }
  throw new Error(`Route not found: ${method} ${urlPath}`);
}

function seedUsers(db) {
  const pw = '$test-password-hash-0000';
  const saId = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, preferred_language, account_status) VALUES (?, ?, ?, ?, 'super_admin', 1, 'hy', 'active')",
    'Super Boss', 'CEO', 'sa@test.local', pw
  ).lastInsertRowid);
  const adminId = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, preferred_language, account_status) VALUES (?, ?, ?, ?, 'admin', 1, 'ru', 'active')",
    'Viewer Admin', 'Ops Admin', 'admin@test.local', pw
  ).lastInsertRowid);
  const emp1Id = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, preferred_language, nationality, account_status) VALUES (?, ?, ?, ?, 'employee', 1, 'hy', 'AM', 'active')",
    'Aram Dev', 'Backend Engineer', 'aram@test.local', pw
  ).lastInsertRowid);
  const emp2Id = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, preferred_language, account_status) VALUES (?, ?, ?, ?, 'employee', 1, 'en', 'pending_activation')",
    'Elena QA', 'QA Engineer', 'elena@test.local', pw
  ).lastInsertRowid);
  const projId = Number(db.run(
    "INSERT INTO projects (name, client, owner_id, status) VALUES ('Core Platform', 'Internal', ?, 'active')",
    saId
  ).lastInsertRowid);

  return {
    sa: { id: saId, name: 'Super Boss', access: 'super_admin', preferredLanguage: 'hy' },
    admin: { id: adminId, name: 'Viewer Admin', access: 'admin', preferredLanguage: 'ru' },
    emp1: { id: emp1Id, name: 'Aram Dev', access: 'employee', preferredLanguage: 'hy' },
    emp2: { id: emp2Id, name: 'Elena QA', access: 'employee', preferredLanguage: 'en' },
    projId,
  };
}

test('Departments CRUD, employee card directory presence vs activation status, and pagination', async () => {
  const fx = mkFixture();
  try {
    const routes = createRoutes(fx.db, fx.cfg);
    const u = seedUsers(fx.db);

    const deptRes = await callRoute(routes, 'POST', '/api/departments', {
      user: u.sa,
      body: { name: 'Engineering', headUserId: u.admin.id },
    });
    assert.equal(deptRes.department.name, 'Engineering');
    await assert.rejects(
      callRoute(routes, 'POST', '/api/departments', { user: u.sa, body: { name: 'engineering' } }),
      err => err.status === 409
    );

    // Assign department + verify presence is tracked separately from account_status
    await callRoute(routes, 'PUT', `/api/users/${u.emp1.id}`, {
      user: u.sa,
      body: { departmentId: deptRes.department.id },
    });
    const nowMs = Date.now();
    fx.db.run(
      "INSERT INTO sessions (id, token_hash, token_family, user_id, created_at, last_used_at, expires_at) VALUES ('s1', 'h1', 'tf1', ?, ?, ?, ?)",
      u.emp1.id, nowMs - 10_000, nowMs - 10_000, nowMs + 600_000
    );

    const dir = await callRoute(routes, 'GET', '/api/employees/directory', {
      user: u.sa,
      query: 'page=1&pageSize=10',
    });
    assert.equal(dir.total, 4);
    const card1 = dir.items.find(c => c.id === u.emp1.id);
    const card2 = dir.items.find(c => c.id === u.emp2.id);
    assert.equal(card1.accountStatus, 'active');
    assert.equal(card1.onlineStatus, 'online');
    assert.equal(card1.department, 'Engineering');
    assert.equal(card2.accountStatus, 'pending_activation');
    assert.equal(card2.onlineStatus, 'offline');
    // Assigning department & head leaves emp1 role strictly 'employee'
    assert.equal(card1.access, 'employee');

    // Rename department propagates cleanly to assigned user; soft-deactivate preserves history
    await callRoute(routes, 'PUT', `/api/departments/${deptRes.department.id}`, {
      user: u.sa,
      body: { name: 'Platform R&D' },
    });
    const renamedDir = await callRoute(routes, 'GET', '/api/employees/directory', {
      user: u.sa,
      query: 'department=platform%20r%26d',
    });
    assert.equal(renamedDir.total, 1);
    assert.equal(renamedDir.items[0].id, u.emp1.id);
    await callRoute(routes, 'DELETE', `/api/departments/${deptRes.department.id}`, { user: u.sa });
    const afterDeact = fx.db.get('SELECT active FROM departments WHERE id = ?', deptRes.department.id);
    assert.equal(afterDeact.active, 0);
  } finally {
    fx.cleanup();
  }
});

test('Internal support request lifecycle, Super Admin unread vs resolved separation, 100% progress gate, and strict RBAC', async () => {
  const fx = mkFixture();
  try {
    const routes = createRoutes(fx.db, fx.cfg);
    const u = seedUsers(fx.db);

    const created = await callRoute(routes, 'POST', '/api/support/requests', {
      user: u.emp1,
      body: {
        subject: 'Nextcloud Files timeout on upload',
        description: 'Fails uploading PDF from mobile browser.',
        category: 'nextcloud_problem',
        priority: 'high',
      },
    });
    const reqId = created.request.id;
    assert.equal(created.request.progress, 0);
    assert.equal(created.request.status, 'new');
    assert.equal(created.request.unreadByAdmin, true);

    // Super Admin received in-app notification
    const saNotifs = fx.db.all("SELECT type, target_url FROM notifications WHERE user_id = ? AND type = 'support_new_request'", u.sa.id);
    assert.equal(saNotifs.length, 1);
    assert.equal(saNotifs[0].target_url, `/#support/${reqId}`);

    // Another employee cannot read or list emp1's requests
    await assert.rejects(
      callRoute(routes, 'GET', `/api/support/requests/${reqId}`, { user: u.emp2 }),
      err => err.status === 403
    );
    await assert.rejects(
      callRoute(routes, 'GET', '/api/support/requests', { user: u.emp2, query: `employeeId=${u.emp1.id}` }),
      err => err.status === 403
    );

    // Regular Admin has strictly read-only access: can read, CANNOT clear unread_by_admin, reply, edit, or convert
    const adminRead = await callRoute(routes, 'GET', `/api/support/requests/${reqId}`, { user: u.admin });
    assert.equal(adminRead.request.unreadByAdmin, true);
    assert.equal(adminRead.roleCapabilities.readOnly, true);
    await assert.rejects(
      callRoute(routes, 'POST', `/api/support/requests/${reqId}/messages`, { user: u.admin, body: { body: 'Admin reply' } }),
      err => err.status === 403
    );
    await assert.rejects(
      callRoute(routes, 'PUT', `/api/support/requests/${reqId}`, { user: u.admin, body: { progress: 50 } }),
      err => err.status === 403
    );
    await assert.rejects(
      callRoute(routes, 'POST', `/api/support/requests/${reqId}/convert-to-task`, { user: u.admin, body: {} }),
      err => err.status === 403
    );

    // Super Admin opening marks read WITHOUT resolving
    const saRead = await callRoute(routes, 'GET', `/api/support/requests/${reqId}`, { user: u.sa });
    assert.equal(saRead.request.unreadByAdmin, false);
    assert.equal(saRead.request.status, 'new');

    // Super Admin adds internal investigation note (hidden from admin & employee)
    await callRoute(routes, 'POST', `/api/support/requests/${reqId}/messages`, {
      user: u.sa,
      body: { body: 'Root cause: reverse proxy timeout', messageType: 'internal_note' },
    });
    const empReadAfterNote = await callRoute(routes, 'GET', `/api/support/requests/${reqId}`, { user: u.emp1 });
    assert.equal(empReadAfterNote.messages.some(m => m.messageType === 'internal_note'), false);
    const adminReadAfterNote = await callRoute(routes, 'GET', `/api/support/requests/${reqId}`, { user: u.admin });
    assert.equal(adminReadAfterNote.messages.some(m => m.messageType === 'internal_note'), false);

    // Setting 100% progress without resolution description fails cleanly
    await assert.rejects(
      callRoute(routes, 'PUT', `/api/support/requests/${reqId}`, { user: u.sa, body: { progress: 100 } }),
      err => err.status === 400 && err.code === 'RESOLUTION_REQUIRED'
    );

    // Setting 100% with resolution auto-marks resolved, notifies employee, updates archive & preserves history
    const resolved = await callRoute(routes, 'PUT', `/api/support/requests/${reqId}`, {
      user: u.sa,
      body: { progress: 100, resolutionDescription: 'Increased reverse proxy timeout to 60s and verified upload.' },
    });
    assert.equal(resolved.request.status, 'resolved');
    assert.equal(resolved.request.progress, 100);
    assert.equal(resolved.request.resolvedBy, u.sa.id);
    assert.ok(resolved.request.archivedAt);

    const empNotifs = fx.db.all("SELECT type, title FROM notifications WHERE user_id = ? AND type = 'support_resolved'", u.emp1.id);
    assert.equal(empNotifs.length, 1);

    // Archive filter lists it & Reopen restores active workflow
    const archiveRes = await callRoute(routes, 'GET', '/api/support/requests', { user: u.emp1, query: 'scope=archive' });
    assert.equal(archiveRes.total, 1);

    const reopened = await callRoute(routes, 'PUT', `/api/support/requests/${reqId}`, { user: u.sa, body: { reopen: true } });
    assert.equal(reopened.request.status, 'in_progress');
    assert.equal(reopened.request.progress, 75);

    // Convert to task creates linked task
    const conv = await callRoute(routes, 'POST', `/api/support/requests/${reqId}/convert-to-task`, {
      user: u.sa,
      body: { projectId: u.projId, assigneeId: u.sa.id },
    });
    assert.ok(conv.taskId > 0);
  } finally {
    fx.cleanup();
  }
});

test('Sanitized error logging, integration live verification, auto-resolve on recovery, and Problems Dashboard', async () => {
  const fx = mkFixture();
  try {
    const routes = createRoutes(fx.db, fx.cfg);
    const u = seedUsers(fx.db);

    // Secret scrubbing check
    const scrubbed = sanitizeErrorMessage('Bearer secret_tok_abc123 Basic dXNlcjpwYXNz password=MySecret!123 /home/cpanel/app/.env');
    assert.equal(scrubbed.includes('secret_tok_abc123'), false);
    assert.equal(scrubbed.includes('dXNlcjpwYXNz'), false);
    assert.equal(scrubbed.includes('MySecret!123'), false);
    assert.equal(scrubbed.includes('/home/cpanel'), false);

    // Store encrypted Nextcloud credential
    upsertIntegration(fx.db, fx.cfg, {
      userId: u.emp1.id,
      provider: 'nextcloud',
      baseUrl: 'https://cloud.example.test',
      authType: 'app_password',
      accountId: 'aram',
      loginName: 'aram',
      accessSecret: 'super-secret-app-pw',
      status: 'connected',
    });

    // Live check fails twice with 401 -> status needs_reauth, deduplicated incident occurrences=2, Super Admin alerted once
    const failingProbes = {
      fetchProfile: async () => { throw new HttpError(401, 'Unauthorized Bearer rawSecretToken999', 'INTEGRATION_REAUTH_REQUIRED'); },
    };
    const r1 = await verifyEmployeeIntegrationConnection({
      db: fx.db,
      cfg: fx.cfg,
      userId: u.emp1.id,
      provider: 'nextcloud',
      notify: routes.sendTaskNotifications,
      ncProbes: failingProbes,
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.status, 'needs_reauth');

    const r2 = await verifyEmployeeIntegrationConnection({
      db: fx.db,
      cfg: fx.cfg,
      userId: u.emp1.id,
      provider: 'nextcloud',
      notify: routes.sendTaskNotifications,
      ncProbes: failingProbes,
    });
    assert.equal(r2.consecutiveFailures, 2);

    const incRows = fx.db.all('SELECT * FROM employee_incidents WHERE employee_id = ?', u.emp1.id);
    assert.equal(incRows.length, 1);
    assert.equal(incRows[0].occurrences, 2);
    assert.equal(incRows[0].sanitized_message.includes('rawSecretToken999'), false);

    const saFailNotifs = fx.db.all("SELECT * FROM notifications WHERE user_id = ? AND type = 'integration_failure'", u.sa.id);
    assert.equal(saFailNotifs.length, 1);

    // Live probe succeeds -> marks connected, records history, auto-resolves incident & notifies employee
    const okProbes = {
      fetchProfile: async () => ({
        baseUrl: 'https://cloud.example.test',
        accountId: 'aram',
        loginName: 'aram',
        accountName: 'Aram Dev',
        accountEmail: 'aram@test.local',
        capabilities: { talkInstalled: true },
      }),
      listFiles: async () => [{ path: '/Docs' }],
      listTalkRooms: async () => [{ token: 'room1' }],
    };
    const rOk = await verifyEmployeeIntegrationConnection({
      db: fx.db,
      cfg: fx.cfg,
      userId: u.emp1.id,
      provider: 'nextcloud',
      notify: routes.sendTaskNotifications,
      ncProbes: okProbes,
    });
    assert.equal(rOk.ok, true);
    assert.equal(rOk.status, 'connected');
    assert.equal(rOk.filesStatus, 'connected');
    assert.equal(rOk.talkStatus, 'connected');

    const resolvedInc = fx.db.get('SELECT status, resolved_at FROM employee_incidents WHERE id = ?', incRows[0].id);
    assert.equal(resolvedInc.status, 'resolved');
    assert.ok(resolvedInc.resolved_at);

    const empRecov = fx.db.all("SELECT * FROM notifications WHERE user_id = ? AND type = 'integration_recovered'", u.emp1.id);
    assert.equal(empRecov.length, 1);

    const dash = await callRoute(routes, 'GET', '/api/admin/problems/dashboard', { user: u.admin });
    assert.equal(dash.stats.totalEmployees, 4);
    assert.equal(dash.stats.nextcloudConnected, 1);
    assert.equal(dash.stats.resolvedArchivedIncidents, 1);

    // Retention cleanup purges old resolved incidents cleanly while keeping recent active ones
    recordEmployeeIncident(fx.db, {
      employeeId: u.emp1.id,
      component: 'preview',
      category: 'preview_error',
      severity: 'low',
      message: 'Recent active preview issue',
    });
    fx.db.run("UPDATE employee_incidents SET last_seen_at = '2020-01-01 00:00:00' WHERE id = ?", incRows[0].id);
    const cleaned = cleanupExpiredIncidents(fx.db);
    assert.equal(cleaned.deletedIncidents, 1);
    assert.equal(fx.db.all('SELECT id FROM employee_incidents').length, 1);
  } finally {
    fx.cleanup();
  }
});

test('Multilingual HY/RU/EN notifications for support and integration monitoring', () => {
  for (const key of ['support_new_request', 'support_reply', 'support_resolved', 'integration_failure', 'integration_recovered']) {
    const out = {};
    for (const lang of ['hy', 'ru', 'en']) {
      out[lang] = renderServerNotification(lang, key, {
        requestCode: 'SUP-ABC123',
        subject: 'Help',
        employeeName: 'Aram',
        actorName: 'Admin',
        providerLabel: 'Nextcloud',
        error: 'Timeout',
        resolutionDescription: 'Fixed',
      });
      assert.ok(out[lang].title.length > 3, `missing title for ${key}/${lang}`);
    }
    assert.notEqual(out.hy.title, out.en.title);
    assert.notEqual(out.ru.title, out.en.title);
  }
});

test('Sections 12-13 completeness: lastSyncAt, firstSeenAt, incident-to-support linking, category filtering & auto-error hooks', async () => {
  const fx = mkFixture();
  const expoFailServer = http.createServer((req, res) => {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Upstream Expo outage' }));
  });
  await new Promise(r => expoFailServer.listen(0, '127.0.0.1', r));
  try {
    const expoPort = expoFailServer.address().port;
    const cfgWithExpo = { ...fx.cfg, expoPushUrl: `http://127.0.0.1:${expoPort}/push` };
    const routes = createRoutes(fx.db, cfgWithExpo);
    const u = seedUsers(fx.db);

    // Real hashed password for emp1 so login failure triggers auth_failed incident cleanly
    const realHash = await hashPassword('CorrectPass123!');
    fx.db.run('UPDATE users SET password_hash = ? WHERE id = ?', realHash, u.emp1.id);

    await assert.rejects(
      () => loginWithPassword(fx.db, cfgWithExpo, {
        email: 'aram@test.local',
        password: 'WrongPassword999!',
        clientType: 'web',
        ip: '10.0.0.5',
      }),
      err => err?.status === 401
    );

    // Seed integration last_sync_at and a support request, then verify snapshots + incident linking
    upsertIntegration(fx.db, cfgWithExpo, {
      userId: u.emp1.id,
      provider: 'nextcloud',
      baseUrl: 'https://cloud.example.test',
      authType: 'app_password',
      accountId: 'aram',
      loginName: 'aram',
      accessSecret: 'nc-app-secret',
      status: 'connected',
    });
    fx.db.run(
      "UPDATE user_integrations SET last_checked_at = '2026-12-15 10:00:00', last_sync_at = '2026-12-15 09:55:00' WHERE user_id = ? AND provider = 'nextcloud'",
      u.emp1.id
    );

    const integView = await callRoute(routes, 'GET', `/api/employees/${u.emp1.id}/integrations`, { user: u.admin });
    assert.equal(integView.nextcloud.lastSyncAt, '2026-12-15 09:55:00');

    const reqCreated = await callRoute(routes, 'POST', '/api/support/requests', {
      user: u.emp1,
      body: {
        subject: 'Cannot sign in on desktop',
        category: 'access_permission',
        priority: 'high',
        description: 'Getting rejected after password rotation',
      },
    });
    const reqId = reqCreated.request.id;

    // Register Expo token & fire a notification so failing Expo push server logs notification_failed incident
    fx.db.run(
      `INSERT INTO notification_preferences (user_id, enabled, notify_assigned, notify_updated, mobile_push_token, updated_at)
       VALUES (?, 1, 1, 1, ?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET mobile_push_token = excluded.mobile_push_token`,
      u.emp1.id, 'ExponentPushToken[test-fail-device]'
    );
    routes.sendTaskNotifications({
      recipientIds: [u.emp1.id],
      type: 'task_assigned',
      title: 'Push Test',
      body: 'Check Expo incident hook',
      deliverInApp: false,
      deliverPush: true,
    });
    await new Promise(r => setTimeout(r, 250));

    const incList = await callRoute(routes, 'GET', `/api/employees/${u.emp1.id}/incidents`, { user: u.sa });
    const authInc = incList.incidents.find(i => i.category === 'auth_failed');
    const pushInc = incList.incidents.find(i => i.category === 'notification_failed');
    assert.ok(authInc, 'Expected automatic auth_failed incident on wrong password for active employee');
    assert.ok(authInc.firstSeenAt, 'Expected firstSeenAt on incident row');
    assert.ok(pushInc, 'Expected automatic notification_failed incident on Expo HTTP 502 failure');

    // Associate authInc with the employee's support request and filter dashboard by category
    const patched = await callRoute(routes, 'PATCH', `/api/incidents/${authInc.id}`, {
      user: u.sa,
      body: {
        status: 'investigating',
        severity: 'high',
        linkedRequestId: reqId,
        investigationNotes: 'Matched failed login with ticket',
      },
    });
    assert.equal(patched.incident.linkedRequestId, reqId);

    const dashCat = await callRoute(routes, 'GET', '/api/admin/problems/dashboard?category=auth_failed', { user: u.admin });
    assert.equal(dashCat.incidents.length, 1);
    assert.equal(dashCat.incidents[0].id, authInc.id);
    assert.equal(dashCat.incidents[0].linkedRequestId, reqId);
    assert.ok(dashCat.incidents[0].firstSeenAt);

    // Frontend script check for rendered fields, edit pre-fill/request linker, and dashboard category filter
    const uiSrc = fs.readFileSync(path.join(process.cwd(), 'public/js/admin/employee-monitoring.js'), 'utf8');
    for (const marker of ['Последняя синхронизация', 'Первое событие', 'incEditReqId', 'pdCat', 'INC_CAT_DEFS']) {
      assert.ok(uiSrc.includes(marker), `Missing frontend marker ${marker} in public/employee-monitoring.js`);
    }
  } finally {
    expoFailServer.close();
    fx.cleanup();
  }
});
