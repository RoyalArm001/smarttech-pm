import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { generateTotpCode } from '../../src/auth/crypto.mjs';

function reqJson(baseUrl, pathname, { method = 'GET', body, cookie = '', csrf = '' } = {}) {
  const headers = { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  return fetch(baseUrl + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async r => ({ status: r.status, headers: r.headers, data: await r.json().catch(() => null) }));
}

function mergeCookies(prev, setCookies = []) {
  const map = new Map();
  for (const part of String(prev || '').split(';').map(s => s.trim()).filter(Boolean)) {
    const eq = part.indexOf('=');
    if (eq > 0) map.set(part.slice(0, eq), part.slice(eq + 1));
  }
  for (const raw of setCookies) {
    const kv = String(raw).split(';')[0].trim();
    const eq = kv.indexOf('=');
    if (eq > 0) {
      const val = kv.slice(eq + 1);
      if (val) map.set(kv.slice(0, eq), val);
      else map.delete(kv.slice(0, eq));
    }
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

test('Per-user customizable permissions: strict regular-user restrictions, explicit admin grants and anti-escalation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-perms-'));
  const mysql = createTestMysqlDb('perms');
  const pw = 'SuperAdminPerms#2026!';
  const app = createApp({
    NODE_ENV: 'test',
    ...mysql.env,
    SHARED_DIR: dir,
    ADMIN_EMAIL: 'sa@bebest.am',
    ADMIN_PASSWORD: pw,
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  });
  t.after(async () => {
    await app.stop();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const addr = await app.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const saLogin = await reqJson(baseUrl, '/api/v1/login', { body: { email: 'sa@bebest.am', password: pw }, method: 'POST' });
  assert.equal(saLogin.status, 200);
  const saCookie = mergeCookies('', saLogin.headers.getSetCookie());
  const saCsrf = saLogin.data.csrfToken;

  // Create HR user & seed one project
  const hrPw = 'PeopleLeadKey#2026!';
  const hrCreate = await reqJson(baseUrl, '/api/v1/users', {
    method: 'POST', cookie: saCookie, csrf: saCsrf,
    body: { name: 'HR Lead', email: 'hr@bebest.am', access: 'hr' },
  });
  assert.equal(hrCreate.status, 200);
  setTestUserPassword(app.db, hrCreate.data.id, hrPw, { mustChangePassword: true });

  const proj = await reqJson(baseUrl, '/api/v1/projects', {
    method: 'POST', cookie: saCookie, csrf: saCsrf,
    body: { name: 'Core Project', client: 'Internal' },
  });
  assert.equal(proj.status, 200);

  // 1. Create an ordinary employee restricted ONLY to dashboard + board (no projects, no team, no worklogs, no files, no task creation)
  const empPw = 'OrdinaryStaff#2026!';
  const empCreate = await reqJson(baseUrl, '/api/v1/users', {
    method: 'POST', cookie: saCookie, csrf: saCsrf,
    body: {
      name: 'Ordinary User',
      email: 'regular@bebest.am',
      access: 'employee',
      permissions: {
        dashboard: true,
        board: true,
        projects: false,
        team: false,
        worklogs: false,
        files: false,
        tasks_manage: false,
        projects_manage: false,
        storage_view: false,
        security_view: false,
      },
    },
  });
  assert.equal(empCreate.status, 200, JSON.stringify(empCreate.data));
  assert.equal(empCreate.data.hasCustomPermissions, true);
  assert.equal(empCreate.data.permissions.team, false);
  setTestUserPassword(app.db, empCreate.data.id, empPw, { mustChangePassword: true });

  // Rotate temporary password and sign in as restricted user
  const mobEmp = await reqJson(baseUrl, '/api/v1/login', {
    method: 'POST',
    body: { email: 'regular@bebest.am', password: empPw, clientType: 'mobile' },
  });
  assert.equal(mobEmp.status, 200);
  const empNextPw = 'StaffRotatedKey#2026!';
  const rotRes = await fetch(baseUrl + '/api/v1/me/password', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mobEmp.data.accessToken}` },
    body: JSON.stringify({ current: empPw, next: empNextPw }),
  });
  assert.equal(rotRes.status, 200);

  const empLogin = await reqJson(baseUrl, '/api/v1/login', {
    method: 'POST',
    body: { email: 'regular@bebest.am', password: empNextPw },
  });
  assert.equal(empLogin.status, 200);
  const empCookie = mergeCookies('', empLogin.headers.getSetCookie());
  const empCsrf = empLogin.data.csrfToken;

  // Verify /api/state hides company roster and worklogs and exposes exact resolved permissions
  const st = await reqJson(baseUrl, '/api/v1/state', { cookie: empCookie });
  assert.equal(st.status, 200);
  assert.equal(st.data.me.permissions.projects, false);
  assert.equal(st.data.me.permissions.team, false);
  assert.equal(st.data.users.length, 1, 'Restricted employee must NOT see peer directory when team=false');
  assert.equal(st.data.users[0].id, empCreate.data.id);
  assert.equal(st.data.workLogs.length, 0);

  // Verify backend strictly rejects restricted modules
  assert.equal((await reqJson(baseUrl, '/api/v1/tasks', {
    method: 'POST', cookie: empCookie, csrf: empCsrf,
    body: { projectId: proj.data.id, title: 'Blocked Task' },
  })).status, 403);
  assert.equal((await reqJson(baseUrl, '/api/v1/work-logs', { cookie: empCookie })).status, 403);
  assert.equal((await reqJson(baseUrl, '/api/v1/files', { cookie: empCookie })).status, 403);
  assert.equal((await reqJson(baseUrl, '/api/v1/projects', {
    method: 'POST', cookie: empCookie, csrf: empCsrf, body: { name: 'Nope' },
  })).status, 403);
  assert.equal((await reqJson(baseUrl, '/api/v1/admin/storage/dashboard', { cookie: empCookie })).status, 403);

  // 2. Super Admin grants specific extra permissions to this user (without making them Admin!) -> effective immediately
  const grantRes = await reqJson(baseUrl, `/api/v1/users/${empCreate.data.id}`, {
    method: 'PUT', cookie: saCookie, csrf: saCsrf,
    body: {
      permissions: {
        dashboard: true,
        board: true,
        projects: true,
        team: false,
        worklogs: true,
        files: true,
        tasks_manage: true,
        projects_manage: true,
        storage_view: true,
        security_view: false,
      },
    },
  });
  assert.equal(grantRes.status, 200, JSON.stringify(grantRes.data));
  assert.equal(grantRes.data.permissions.projects_manage, true);

  const createdByEmp = await reqJson(baseUrl, '/api/v1/projects', {
    method: 'POST', cookie: empCookie, csrf: empCsrf,
    body: { name: 'Employee Granted Project', client: 'Partner' },
  });
  assert.equal(createdByEmp.status, 200, JSON.stringify(createdByEmp.data));
  const storageDash = await reqJson(baseUrl, '/api/v1/admin/storage/dashboard', { cookie: empCookie });
  assert.equal(storageDash.status, 200);
  // Still cannot run admin-only mutations or create users
  assert.equal((await reqJson(baseUrl, '/api/v1/users', {
    method: 'POST', cookie: empCookie, csrf: empCsrf,
    body: { name: 'Escalation', email: 'esc@bebest.am', access: 'employee' },
  })).status, 403);

  // 3. HR cannot grant security_view, storage_view, or projects_manage
  const hrMob = await reqJson(baseUrl, '/api/v1/login', {
    method: 'POST', body: { email: 'hr@bebest.am', password: hrPw, clientType: 'mobile' },
  });
  const hrNewPw = 'PeopleRotatedKey#2026!';
  await fetch(baseUrl + '/api/v1/me/password', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hrMob.data.accessToken}` },
    body: JSON.stringify({ current: hrPw, next: hrNewPw }),
  });
  const hrLogin = await reqJson(baseUrl, '/api/v1/login', {
    method: 'POST', body: { email: 'hr@bebest.am', password: hrNewPw },
  });
  const hrCookie = mergeCookies('', hrLogin.headers.getSetCookie());
  const hrCsrf = hrLogin.data.csrfToken;
  // Enroll HR 2FA if required
  if (hrLogin.data.mfaSetupRequired) {
    const ms = await reqJson(baseUrl, '/api/v1/auth/mfa/setup', { method: 'POST', cookie: hrCookie, csrf: hrCsrf, body: { currentPassword: hrNewPw } });
    await reqJson(baseUrl, '/api/v1/auth/mfa/confirm', { method: 'POST', cookie: hrCookie, csrf: hrCsrf, body: { code: generateTotpCode(ms.data.secret) } });
  }
  const hrEsc = await reqJson(baseUrl, `/api/v1/users/${empCreate.data.id}`, {
    method: 'PUT', cookie: hrCookie, csrf: hrCsrf,
    body: { permissions: { security_view: true } },
  });
  assert.equal(hrEsc.status, 403, 'HR must not be allowed to grant security_view');

  // 4. Resetting permissions=null restores role default (projects_manage=false for employee)
  const resetRes = await reqJson(baseUrl, `/api/v1/users/${empCreate.data.id}`, {
    method: 'PUT', cookie: saCookie, csrf: saCsrf,
    body: { permissions: null },
  });
  assert.equal(resetRes.status, 200);
  assert.equal(resetRes.data.hasCustomPermissions, false);
  assert.equal(resetRes.data.permissions.projects_manage, false);
  assert.equal(resetRes.data.permissions.team, true);
});
