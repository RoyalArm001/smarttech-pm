import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../src/core/app.mjs';
import { generateTotpCode } from '../../src/auth/crypto.mjs';
import { openOperations, save } from '../../lib/operations.mjs';

async function reqJson(baseUrl, pathname, { method = 'GET', headers = {}, body, cookie, token } = {}) {
  const h = { 'X-Requested-With': 'fetch', ...headers };
  if (cookie) h.Cookie = cookie;
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${pathname}`, { method, headers: h, body: payload });
  const json = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, json };
}

test('Auto-update offer defaults, mobile info, task assignment notifications & Anti-IDOR isolation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-notif-'));
  const mysql = createTestMysqlDb('notif');
  const adminPw = 'NotifSuperAdmin!2026';
  const empPw = 'EmployeeStrong!2026';
  const prevEnv = {
    ANDROID_DOWNLOAD_URL: process.env.ANDROID_DOWNLOAD_URL,
    SMARTTECH_DISABLE_AUTO_WORKER: process.env.SMARTTECH_DISABLE_AUTO_WORKER,
  };
  process.env.ANDROID_DOWNLOAD_URL = 'https://bebest.am/downloads/smarttech-pm.apk';
  process.env.SMARTTECH_DISABLE_AUTO_WORKER = '1';

  const srv = await createApp({
    PORT: '0',
    NODE_ENV: 'test',
    APP_URL: 'https://bebest.am',
    SMARTTECH_DATA_DIR: dir,
    ...mysql.env,
    ADMIN_EMAIL: 'sa@bebest.am',
    ADMIN_PASSWORD: adminPw,
  });
  const addr = await srv.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    srv.server.closeAllConnections?.();
    await srv.stop();
    mysql.drop();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Seed a newer release candidate in operations.db to verify automatic offer endpoint
  const opsDb = openOperations(dir);
  try {
    save(opsDb, 'latest', {
      version: '9.9.9',
      published: '2026-12-09T12:00:00Z',
      checkedAt: new Date().toISOString(),
    });
    save(opsDb, 'checkedAt', new Date().toISOString());
  } finally {
    opsDb.close();
  }

  // Public mobile info exposes download/PWA capability cleanly without secrets
  const mobInfo = await reqJson(baseUrl, '/api/v1/mobile/info');
  assert.equal(mobInfo.status, 200);
  assert.equal(mobInfo.json.pwaEnabled, true);
  assert.equal(mobInfo.json.android.downloadUrl, 'https://bebest.am/downloads/smarttech-pm.apk');

  // Sign in as Super Admin (with 2FA in strict mode / direct session)
  const saLogin = await reqJson(baseUrl, '/api/v1/login', {
    method: 'POST',
    body: { email: 'sa@bebest.am', password: adminPw, clientType: 'web' },
  });
  assert.equal(saLogin.status, 200);
  let saCookie = saLogin.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  let saCsrf = saLogin.json.csrfToken;
  if (saLogin.json.mfaSetupRequired) {
    const setupRes = await reqJson(baseUrl, '/api/v1/auth/mfa/setup', {
      method: 'POST',
      cookie: saCookie,
      headers: { 'X-CSRF-Token': saCsrf },
      body: { currentPassword: adminPw },
    });
    const confRes = await reqJson(baseUrl, '/api/v1/auth/mfa/confirm', {
      method: 'POST',
      cookie: saCookie,
      headers: { 'X-CSRF-Token': saCsrf },
      body: { code: generateTotpCode(setupRes.json.secret) },
    });
    saCookie = confRes.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') || saCookie;
    saCsrf = confRes.json.csrfToken || saCsrf;
  }

  // Verify automatic update offer endpoint for Super Admin
  const offer = await reqJson(baseUrl, '/api/v1/system/offer', { cookie: saCookie });
  assert.equal(offer.status, 200);
  assert.equal(offer.json.autoUpdate.enabled, true);
  assert.equal(offer.json.available, true);
  assert.equal(offer.json.latest.version, '9.9.9');

  // Create two employees & a project
  const emp1Res = await reqJson(baseUrl, '/api/v1/users', {
    method: 'POST',
    cookie: saCookie,
    headers: { 'X-CSRF-Token': saCsrf },
    body: { name: 'Employee One', email: 'emp1@bebest.am', access: 'employee' },
  });
  assert.equal(emp1Res.status, 200);
  const emp1Id = emp1Res.json.id;
  setTestUserPassword(srv.db, emp1Id, empPw, { mustChangePassword: true });

  const emp2Res = await reqJson(baseUrl, '/api/v1/users', {
    method: 'POST',
    cookie: saCookie,
    headers: { 'X-CSRF-Token': saCsrf },
    body: { name: 'Employee Two', email: 'emp2@bebest.am', access: 'employee' },
  });
  assert.equal(emp2Res.status, 200);
  const emp2Id = emp2Res.json.id;
  setTestUserPassword(srv.db, emp2Id, empPw, { mustChangePassword: true });

  // Mobile logins + password clear + fresh token
  let m1 = await reqJson(baseUrl, '/api/v1/login', {
    method: 'POST',
    body: { email: 'emp1@bebest.am', password: empPw, clientType: 'mobile' },
  });
  assert.equal(m1.status, 200);
  const pw1 = await reqJson(baseUrl, '/api/v1/me/password', {
    method: 'PUT',
    token: m1.json.accessToken,
    body: { current: empPw, next: 'ZxQv#7841!Lm' },
  });
  assert.equal(pw1.status, 200);
  m1 = await reqJson(baseUrl, '/api/v1/login', {
    method: 'POST',
    body: { email: 'emp1@bebest.am', password: 'ZxQv#7841!Lm', clientType: 'mobile' },
  });
  assert.equal(m1.status, 200);
  let m2 = await reqJson(baseUrl, '/api/v1/login', {
    method: 'POST',
    body: { email: 'emp2@bebest.am', password: empPw, clientType: 'mobile' },
  });
  assert.equal(m2.status, 200);
  const pw2 = await reqJson(baseUrl, '/api/v1/me/password', {
    method: 'PUT',
    token: m2.json.accessToken,
    body: { current: empPw, next: 'KpMn#9523!Rw' },
  });
  assert.equal(pw2.status, 200);
  m2 = await reqJson(baseUrl, '/api/v1/login', {
    method: 'POST',
    body: { email: 'emp2@bebest.am', password: 'KpMn#9523!Rw', clientType: 'mobile' },
  });
  assert.equal(m2.status, 200);

  // Regular employee cannot query /api/v1/system/offer
  assert.equal((await reqJson(baseUrl, '/api/v1/system/offer', { token: m1.json.accessToken })).status, 403);

  // Employee 1 explicitly turns on mobile notifications for tasks
  const prefOn = await reqJson(baseUrl, '/api/v1/notifications/preferences', {
    method: 'PUT',
    token: m1.json.accessToken,
    body: { enabled: true, notifyAssigned: true, notifyUpdated: true, mobilePlatform: 'android' },
  });
  assert.equal(prefOn.status, 200);
  assert.equal(prefOn.json.preferences.enabled, true);
  assert.equal(prefOn.json.preferences.mobilePlatform, 'android');

  // Invalid preference platform rejected cleanly
  assert.equal((await reqJson(baseUrl, '/api/v1/notifications/preferences', {
    method: 'PUT',
    token: m1.json.accessToken,
    body: { mobilePlatform: 'symbian' },
  })).status, 400);

  // Create project + assign task to Employee 1
  const projRes = await reqJson(baseUrl, '/api/v1/projects', {
    method: 'POST',
    cookie: saCookie,
    headers: { 'X-CSRF-Token': saCsrf },
    body: { name: 'Mobile Alerts Rollout', status: 'active' },
  });
  assert.equal(projRes.status, 200);

  const taskRes = await reqJson(baseUrl, '/api/v1/tasks', {
    method: 'POST',
    cookie: saCookie,
    headers: { 'X-CSRF-Token': saCsrf },
    body: { projectId: projRes.json.id, title: 'Prepare Android build', assigneeId: emp1Id },
  });
  assert.equal(taskRes.status, 200);

  // Employee 1 receives the assigned task notification; Employee 2 sees none (Anti-IDOR)
  const nf1 = await reqJson(baseUrl, '/api/v1/notifications', { token: m1.json.accessToken });
  assert.equal(nf1.status, 200);
  assert.equal(nf1.json.unreadCount, 1);
  assert.match(nf1.json.notifications[0].title, /Prepare Android build/);

  const nf2 = await reqJson(baseUrl, '/api/v1/notifications', { token: m2.json.accessToken });
  assert.equal(nf2.status, 200);
  assert.equal(nf2.json.unreadCount, 0);

  // Employee 2 cannot mark Employee 1's notification as read
  await reqJson(baseUrl, '/api/v1/notifications/read', {
    method: 'POST',
    token: m2.json.accessToken,
    body: { id: nf1.json.notifications[0].id },
  });
  const nf1StillUnread = await reqJson(baseUrl, '/api/v1/notifications', { token: m1.json.accessToken });
  assert.equal(nf1StillUnread.json.unreadCount, 1);

  // Employee 1 marks notification read
  const readOk = await reqJson(baseUrl, '/api/v1/notifications/read', {
    method: 'POST',
    token: m1.json.accessToken,
    body: { id: nf1.json.notifications[0].id },
  });
  assert.equal(readOk.status, 200);
  assert.equal(readOk.json.unreadCount, 0);

  // Employee 1 mutes notifications -> no notification recorded on next assignment
  await reqJson(baseUrl, '/api/v1/notifications/preferences', {
    method: 'PUT',
    token: m1.json.accessToken,
    body: { enabled: false },
  });
  await reqJson(baseUrl, '/api/v1/tasks', {
    method: 'POST',
    cookie: saCookie,
    headers: { 'X-CSRF-Token': saCsrf },
    body: { projectId: projRes.json.id, title: 'Muted task', assigneeId: emp1Id },
  });
  const nf1Muted = await reqJson(baseUrl, '/api/v1/notifications', { token: m1.json.accessToken });
  assert.equal(nf1Muted.json.unreadCount, 0);

  // Employee 1 re-enables notifications -> receives comment & newly assigned tasks again
  await reqJson(baseUrl, '/api/v1/notifications/preferences', {
    method: 'PUT',
    token: m1.json.accessToken,
    body: { enabled: true },
  });
  await reqJson(baseUrl, '/api/v1/tasks', {
    method: 'POST',
    cookie: saCookie,
    headers: { 'X-CSRF-Token': saCsrf },
    body: { projectId: projRes.json.id, title: 'Live task alert', assigneeId: emp1Id, coassignees: [emp2Id] },
  });
  const nf1Final = await reqJson(baseUrl, '/api/v1/notifications', { token: m1.json.accessToken });
  assert.equal(nf1Final.json.unreadCount, 1);
  assert.match(nf1Final.json.notifications[0].title, /Live task alert/);
  const nf2Final = await reqJson(baseUrl, '/api/v1/notifications', { token: m2.json.accessToken });
  assert.equal(nf2Final.json.unreadCount, 1);
});
