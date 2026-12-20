import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../src/core/app.mjs';
import { verifyAuditLogChain } from '../../src/auth/audit-integrity.mjs';
import { saveEncryptedDocument } from '../../src/storage/files.mjs';
import { softDeleteEmployee } from '../../src/auth/user-deletion.mjs';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';

function reqJson(baseUrl, pathname, { method = 'GET', body, cookie = '', csrf = '', bearer = '' } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathname, baseUrl);
    const headers = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' };
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    let payload = null;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(u, { method, headers }, res => {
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

test('M10: employee soft deletion reassignments, revocations, history preservation, RBAC, concurrency, and rollback', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-m10-delete-'));
  const mysql = createTestMysqlDb('m10del');
  let app;
  t.after(async () => {
    await app?.stop().catch(() => {});
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const adminPass = 'SuperStrong#DelAdmin2026!';
  app = createApp({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    APP_URL: 'https://bebest.am',
    SMARTTECH_DATA_DIR: dir,
    ...mysql.env,
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: 'sa@bebest.am',
    ADMIN_PASSWORD: adminPass,
  }, { skipMigrationBackup: true });
  await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const saLogin = await reqJson(base, '/api/v1/login', {
    method: 'POST',
    body: { email: 'sa@bebest.am', password: adminPass },
  });
  assert.equal(saLogin.status, 200, saLogin.text);
  const saCookie = cookieHeader(saLogin.headers['set-cookie']);
  const saCsrf = saLogin.json.csrfToken;

  const createActiveUser = async (name, email, access, extra = {}) => {
    const res = await reqJson(base, '/api/v1/users', {
      method: 'POST',
      cookie: saCookie,
      csrf: saCsrf,
      body: { name, email, access, nationality: 'AM', ...extra },
    });
    assert.equal(res.status, 200, res.text);
    setTestUserPassword(app.db, res.json.id, 'EmpUser#Pass2026!');
    return res.json;
  };

  const adminActor = await createActiveUser('Regular Admin', 'admin@bebest.am', 'admin');
  const peerSa = await createActiveUser('Peer SA', 'peersa@bebest.am', 'super_admin');
  const mgrTarget = await createActiveUser('Target Manager', 'target@bebest.am', 'manager');
  const replacementMgr = await createActiveUser('Replacement Manager', 'rep@bebest.am', 'manager', { preferredLanguage: 'en' });
  const plainEmp = await createActiveUser('Worker Emp', 'emp@bebest.am', 'employee');

  // Login as Target Manager (mobile) + create session, trusted device, push token, OAuth token
  const targetLogin = await reqJson(base, '/api/v1/login', {
    method: 'POST',
    body: { email: 'target@bebest.am', password: 'EmpUser#Pass2026!', clientType: 'mobile' },
  });
  assert.equal(targetLogin.status, 200, targetLogin.text);
  const targetBearer = targetLogin.json.accessToken;
  const targetRefresh = targetLogin.json.refreshToken;
  await reqJson(base, '/api/v1/push/mobile/register', {
    method: 'POST',
    bearer: targetBearer,
    body: { token: 'ExponentPushToken[TargetDeviceToken123456]', platform: 'android', enabled: true },
  });
  app.db.run(
    "INSERT INTO user_integrations (user_id, provider, status, access_secret_enc) VALUES (?, 'google_drive', 'connected', 'enc:v1:stub')",
    mgrTarget.id
  );

  // Create project owned by Target Manager + active task, approval task, completed task, comment, work log, document
  const projRes = await reqJson(base, '/api/v1/projects', {
    method: 'POST',
    bearer: targetBearer,
    body: { name: 'Target Active Project', client: 'Client A', status: 'active' },
  });
  assert.equal(projRes.status, 200, projRes.text);
  const projectId = projRes.json.id;

  const activeTaskRes = await reqJson(base, '/api/v1/tasks', {
    method: 'POST',
    bearer: targetBearer,
    body: {
      projectId,
      title: 'Active Task To Reassign',
      assigneeId: mgrTarget.id,
      coassignees: [plainEmp.id],
      status: 'progress',
      priority: 'high',
    },
  });
  assert.equal(activeTaskRes.status, 200, activeTaskRes.text);
  const activeTaskId = activeTaskRes.json.id;

  const doneTaskRes = await reqJson(base, '/api/v1/tasks', {
    method: 'POST',
    bearer: targetBearer,
    body: {
      projectId,
      title: 'Historical Completed Task',
      assigneeId: mgrTarget.id,
      status: 'done',
      priority: 'low',
    },
  });
  assert.equal(doneTaskRes.status, 200, doneTaskRes.text);
  const doneTaskId = doneTaskRes.json.id;

  await reqJson(base, `/api/v1/tasks/${activeTaskId}/comments`, {
    method: 'POST',
    bearer: targetBearer,
    body: { body: 'Preserved audit comment by departing manager' },
  });
  await reqJson(base, '/api/v1/work-logs', {
    method: 'POST',
    bearer: targetBearer,
    body: { projectId, taskId: activeTaskId, workDate: '2026-12-14', hours: 2.5, description: 'Preserved effort log' },
  });
  saveEncryptedDocument(app.db, app.cfg, { id: mgrTarget.id, access: 'manager' }, {
    scope: 'employee_self',
    ownerUserId: mgrTarget.id,
    filename: 'contract.txt',
    buffer: Buffer.from('Preserved historical employee document'),
  });

  // 1. Authorization & protection guards
  const adminLogin = await reqJson(base, '/api/v1/login', {
    method: 'POST',
    body: { email: 'admin@bebest.am', password: 'EmpUser#Pass2026!', clientType: 'mobile' },
  });
  const forbiddenDel = await reqJson(base, `/api/v1/users/${mgrTarget.id}`, {
    method: 'DELETE',
    bearer: adminLogin.json.accessToken,
    body: { replacementUserId: replacementMgr.id, confirm: true },
  });
  assert.equal(forbiddenDel.status, 403);

  const peerSaDel = await reqJson(base, `/api/v1/users/${peerSa.id}`, {
    method: 'DELETE',
    cookie: saCookie,
    csrf: saCsrf,
    body: { confirm: true },
  });
  assert.equal(peerSaDel.status, 403);
  assert.equal(peerSaDel.json.code, 'SUPER_ADMIN_PROTECTED');

  const selfDel = await reqJson(base, '/api/v1/users/1', {
    method: 'DELETE',
    cookie: saCookie,
    csrf: saCsrf,
    body: { confirm: true },
  });
  assert.equal(selfDel.status, 400);

  // 2. Summary & replacement requirements
  const sumRes = await reqJson(base, `/api/v1/users/${mgrTarget.id}/deletion-summary`, { cookie: saCookie });
  assert.equal(sumRes.status, 200, sumRes.text);
  assert.equal(sumRes.json.responsibilities.transferableTasks, 1);
  assert.equal(sumRes.json.responsibilities.transferableProjects, 1);
  assert.equal(sumRes.json.responsibilities.completedTasks, 1);

  const missingRep = await reqJson(base, `/api/v1/users/${mgrTarget.id}`, {
    method: 'DELETE',
    cookie: saCookie,
    csrf: saCsrf,
    body: { confirm: true },
  });
  assert.equal(missingRep.status, 400);

  const missingConfirm = await reqJson(base, `/api/v1/users/${mgrTarget.id}`, {
    method: 'DELETE',
    cookie: saCookie,
    csrf: saCsrf,
    body: { replacementUserId: replacementMgr.id, confirm: false },
  });
  assert.equal(missingConfirm.status, 400);

  // 3. Transaction rollback test: simulated failure before commit leaves ZERO partial state
  assert.throws(() => {
    softDeleteEmployee(app.db, app.cfg, {
      actorUser: { id: 1, access: 'super_admin' },
      targetId: mgrTarget.id,
      replacementUserId: replacementMgr.id,
      confirm: true,
      _beforeCommitHook: () => { throw new Error('Simulated DB failure before commit'); },
    });
  }, /Simulated DB failure/);
  const rollTarget = app.db.get('SELECT account_status, active, deleted_at FROM users WHERE id = ?', mgrTarget.id);
  assert.equal(rollTarget.account_status, 'active');
  assert.equal(Number(rollTarget.active), 1);
  assert.equal(rollTarget.deleted_at, null);
  assert.equal(app.db.get('SELECT owner_id AS o FROM projects WHERE id = ?', projectId).o, mgrTarget.id);
  assert.equal(app.db.get('SELECT assignee_id AS a FROM tasks WHERE id = ?', activeTaskId).a, mgrTarget.id);

  // 4. Successful atomic soft deletion via HTTP API
  const delRes = await reqJson(base, `/api/v1/users/${mgrTarget.id}`, {
    method: 'DELETE',
    cookie: saCookie,
    csrf: saCsrf,
    body: { replacementUserId: replacementMgr.id, confirm: true },
  });
  assert.equal(delRes.status, 200, delRes.text);
  assert.equal(delRes.json.deleted, true);
  assert.equal(delRes.json.transferredTasks, 1);
  assert.equal(delRes.json.transferredProjects, 1);
  assert.ok(delRes.json.revokedSessions >= 1);

  // Verify DB state: anonymized email, original_email saved, active tasks/projects transferred, history kept
  const deletedRow = app.db.get('SELECT email, original_email, active, account_status, deleted_at FROM users WHERE id = ?', mgrTarget.id);
  assert.equal(deletedRow.account_status, 'deleted');
  assert.equal(Number(deletedRow.active), 0);
  assert.equal(deletedRow.original_email, 'target@bebest.am');
  assert.notEqual(deletedRow.email, 'target@bebest.am');
  assert.ok(deletedRow.deleted_at);

  assert.equal(app.db.get('SELECT owner_id AS o FROM projects WHERE id = ?', projectId).o, replacementMgr.id);
  assert.equal(app.db.get('SELECT assignee_id AS a FROM tasks WHERE id = ?', activeTaskId).a, replacementMgr.id);
  assert.equal(app.db.get('SELECT assignee_id AS a, status FROM tasks WHERE id = ?', doneTaskId).a, mgrTarget.id, 'completed task history preserved');
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM comments WHERE task_id = ? AND user_id = ?', activeTaskId, mgrTarget.id).n, 1);
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM work_logs WHERE user_id = ?', mgrTarget.id).n, 1);
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM documents WHERE owner_user_id = ?', mgrTarget.id).n, 1);

  // Sessions, refresh tokens, push tokens, integrations revoked immediately
  assert.equal((await reqJson(base, '/api/v1/state', { bearer: targetBearer })).status, 401);
  assert.equal((await reqJson(base, '/api/v1/auth/refresh', { method: 'POST', body: { refreshToken: targetRefresh } })).status, 401);
  assert.equal((await reqJson(base, '/api/v1/login', { method: 'POST', body: { email: 'target@bebest.am', password: 'EmpUser#Pass2026!' } })).status, 401);
  assert.equal(app.db.get('SELECT mobile_push_token AS t, enabled FROM notification_preferences WHERE user_id = ?', mgrTarget.id).t, null);
  assert.equal(app.db.get('SELECT status, access_secret_enc FROM user_integrations WHERE user_id = ?', mgrTarget.id).status, 'revoked');

  // Replacement manager (EN preferredLanguage) received localized English handoff notification
  const repNotifs = app.db.all('SELECT title, body FROM notifications WHERE user_id = ? ORDER BY id DESC', replacementMgr.id);
  assert.ok(repNotifs.some(n => /reassigned|transferred/i.test(n.title)), 'M11+M10 replacement manager notification localized in English');

  // Second/concurrent delete returns 409 USER_ALREADY_DELETED and audit chain verifies cleanly
  const dupDel = await reqJson(base, `/api/v1/users/${mgrTarget.id}`, {
    method: 'DELETE',
    cookie: saCookie,
    csrf: saCsrf,
    body: { confirm: true },
  });
  assert.equal(dupDel.status, 409);
  assert.equal(dupDel.json.code, 'USER_ALREADY_DELETED');

  const chain = verifyAuditLogChain(app.db);
  assert.equal(chain.ok, true);
  assert.ok(chain.v2Count >= 1);
});
