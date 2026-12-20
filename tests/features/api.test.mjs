import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { start, root, createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { call, organization } from '../../mobile/api.mjs';

test('web, mobile API v1, 5-role RBAC, encrypted backups and SPA', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-api-'));
  const mysql = createTestMysqlDb('api');
  const pw = 'SuperAdminTest#2026!';
  const userPw = 'StaffAccount#2026!';
  const email = 'first@example.invalid';
  const server = await start(path.join(root, 'app.js'), {
    ...mysql.env,
    SHARED_DIR: dir,
    APP_ROOT: dir,
    SUPER_ADMIN_ID: '1',
    ADMIN_EMAIL: email,
    ADMIN_PASSWORD: pw,
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  });
  t.after(async () => {
    await server.stop();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function request(route, method = 'GET', body = undefined, cookie = '', csrf = '') {
    const headers = { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers['X-CSRF-Token'] = csrf;
    return fetch(server.url + route, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  assert.equal((await request('/api/v1/health')).status, 200);
  assert.equal((await request('/api/v1/state')).status, 401);
  assert.equal((await request('/api/v2/state')).status, 404);
  assert.equal((await request('/api/v1/login', 'POST', { email, password: 'incorrect' })).status, 401);

  const login = await request('/api/login', 'POST', { email, password: pw });
  assert.equal(login.status, 200);
  const loginJson = await login.json();
  const cookie = login.headers.getSetCookie().map(h => h.split(';')[0]).join('; ');
  const csrf = loginJson.csrfToken;
  assert.ok(csrf);

  // Missing CSRF token must be rejected
  assert.equal((await request('/api/projects', 'POST', { name: 'NoCSRF' }, cookie)).status, 403);

  const legacy = await (await request('/api/state', 'GET', undefined, cookie)).json();
  assert.equal(legacy.me.superAdmin, true);
  assert.equal(legacy.me.access, 'super_admin');
  assert.deepEqual(legacy, await (await request('/api/v1/state', 'GET', undefined, cookie)).json());

  const project = await (await request('/api/projects', 'POST', { name: 'Persistence', client: 'Internal' }, cookie, csrf)).json();
  const task = await (await request('/api/v1/tasks', 'POST', { projectId: project.id, title: 'Shared task' }, cookie, csrf)).json();

  // Mobile v1 login + refresh + task mutation + logout
  const mobLogin = await call(server.url, 'login', { method: 'POST', body: { email, password: pw, clientType: 'mobile' } });
  assert.ok(mobLogin.accessToken && mobLogin.refreshToken);
  assert.equal((await call(server.url, 'state', { token: mobLogin.accessToken })).tasks[0].id, task.id);

  const refreshed = await call(server.url, 'auth/refresh', { method: 'POST', body: { refreshToken: mobLogin.refreshToken } });
  assert.ok(refreshed.accessToken && refreshed.refreshToken);
  await call(server.url, 'tasks/' + task.id, { method: 'PUT', token: refreshed.accessToken, body: { status: 'done' } });
  assert.equal((await (await request('/api/state', 'GET', undefined, cookie)).json()).tasks[0].status, 'done');

  for (const platform of ['ios', 'android']) {
    assert.equal((await call(server.url, 'mobile/version?platform=' + platform + '&version=1.2.0')).updateAvailable, false);
    const old = await call(server.url, 'mobile/version?platform=' + platform + '&version=0.9.0');
    assert.equal(old.required, true);
    assert.equal(old.updateAvailable, true);
  }
  assert.throws(() => organization('http://example.invalid'));
  assert.equal((await request('/api/v1/mobile/version?platform=ios&version=01.0.0')).status, 400);

  // Verify RBAC isolation across admin, hr, manager, employee
  for (const [idx, access] of ['admin', 'hr', 'manager', 'employee'].entries()) {
    const user = { name: access, access, email: `${access}@example.invalid` };
    const created = await request('/api/users', 'POST', user, cookie, csrf);
    assert.equal(created.status, 200);
    const createdJson = await created.json();
    assert.equal(createdJson.accountStatus, 'pending_activation');
    setTestUserPassword(mysql, createdJson.id, userPw, { mustChangePassword: true });
    const mMob = await call(server.url, 'login', { method: 'POST', body: { email: user.email, password: userPw, clientType: 'mobile' } });
    // Clear forced temporary password change cleanly via /api/me/password
    const rotatedPw = `RotatedStrong#2026!${idx}`;
    await call(server.url, 'me/password', { method: 'PUT', token: mMob.accessToken, body: { current: userPw, next: rotatedPw } });

    const otherLogin = await request('/api/login', 'POST', { email: user.email, password: rotatedPw });
    const otherJson = await otherLogin.json();
    const otherCookie = otherLogin.headers.getSetCookie().map(h => h.split(';')[0]).join('; ');
    const otherCsrf = otherJson.csrfToken;

    assert.equal((await request('/api/system', 'GET', undefined, otherCookie)).status, 403);
    for (const action of ['check', 'backup', 'install', 'rollback']) {
      assert.equal((await request('/api/system/' + action, 'POST', {}, otherCookie, otherCsrf)).status, 403);
    }
    assert.equal((await request('/api/users/1', 'PUT', { name: 'Hijack' }, otherCookie, otherCsrf)).status, 403);
  }

  assert.equal((await request('/api/system/install', 'POST', { command: 'example' }, cookie, csrf)).status, 400);
  assert.equal((await request('/api/system/arbitrary', 'POST', {}, cookie, csrf)).status, 404);
  assert.equal((await request('/api/system/backup', 'POST', {}, cookie, csrf)).status, 200);
  assert.equal((await request('/api/system/check', 'POST', {}, cookie, csrf)).status, 409);

  // Backup endpoint requires POST + CSRF and streams AES-256-GCM encrypted STBK1 bundle
  const backup = await request('/api/admin/backup', 'POST', {}, cookie, csrf);
  assert.equal(backup.status, 200);
  const bkBuf = Buffer.from(await backup.arrayBuffer());
  assert.equal(bkBuf.subarray(0, 5).toString('ascii'), 'STBK1');
  assert.equal(bkBuf.includes('SQLite format 3'), false);

  // N04: Single duplicate task handler resets done->todo and drops inactive/deleted assignees
  const dupProj = await (await request('/api/projects', 'POST', { name: 'DupProj', client: 'Co', status: 'active' }, cookie, csrf)).json();
  const delEmpRes = await request('/api/users', 'POST', { name: 'Removed Worker', email: 'removed@example.invalid', access: 'employee' }, cookie, csrf);
  const delEmp = await delEmpRes.json();
  const srcTaskRes = await request('/api/tasks', 'POST', {
    projectId: dupProj.id, title: 'Finished source task', status: 'done', priority: 'high', assigneeId: delEmp.id,
  }, cookie, csrf);
  const srcTask = await srcTaskRes.json();
  assert.equal((await request(`/api/users/${delEmp.id}`, 'PUT', { active: false }, cookie, csrf)).status, 200);
  const dupTaskRes = await request(`/api/tasks/${srcTask.id}/duplicate`, 'POST', {}, cookie, csrf);
  assert.equal(dupTaskRes.status, 200);
  const dupTask = await dupTaskRes.json();
  assert.equal(dupTask.status, 'todo');
  assert.equal(dupTask.assigneeId, null);

  await call(server.url, 'logout', { token: refreshed.accessToken, method: 'POST' });
  await assert.rejects(call(server.url, 'state', { token: refreshed.accessToken }), e => e.status === 401);
  assert.equal((await request('/.env')).status, 403);
  assert.equal((await request('/missing.js')).status, 404);
});
