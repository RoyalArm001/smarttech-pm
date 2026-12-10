import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.mjs';
import { loadConfig } from '../src/config.mjs';
import { generateTotpCode, hashPasswordSync } from '../src/crypto.mjs';
import { openDatabase } from '../src/db.mjs';
import { runMigrations } from '../src/migrate.mjs';
import { connectMysqlWire } from '../src/mysql-wire.mjs';

function reqJson(baseUrl, pathname, { method = 'GET', headers = {}, body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathname, baseUrl);
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    let data = null;
    if (body !== undefined) {
      data = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(data);
    }
    const req = http.request(u, { method, headers: h }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function mergeCookies(prev, setCookieHeader) {
  const map = new Map();
  for (const part of String(prev || '').split(';').map(s => s.trim()).filter(Boolean)) {
    const eq = part.indexOf('=');
    if (eq > 0) map.set(part.slice(0, eq), part.slice(eq + 1));
  }
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const raw of list) {
    const kv = String(raw).split(';')[0].trim();
    const eq = kv.indexOf('=');
    if (eq > 0) map.set(kv.slice(0, eq), kv.slice(eq + 1));
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

test('Real MySQL 8.4 End-to-End Dual Database Initialization, Migration & Full Workspace CRUD', async t => {
  const host = process.env.DB_HOST || '127.0.0.1';
  const port = Number(process.env.DB_PORT || 3306);
  const database = process.env.DB_DUAL_NAME || 'smarttech_dual';
  const user = process.env.DB_USER || 'verifier';
  const password = process.env.DB_PASSWORD;
  if (!password) throw new Error('Run this CI integration test against mysql-staging service with DB_PASSWORD');

  if (process.env.MYSQL_ROOT_PASSWORD) {
    const admin = await connectMysqlWire({ host, port, user: 'root', password: process.env.MYSQL_ROOT_PASSWORD, database: 'mysql' });
    try {
      await admin.query('DROP DATABASE IF EXISTS smarttech_dual');
      await admin.query('CREATE DATABASE smarttech_dual CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
      await admin.query(`GRANT ALL PRIVILEGES ON smarttech_dual.* TO '${user.replace(/[^a-zA-Z0-9_]/g, '')}'@'%'`);
      await admin.query('FLUSH PRIVILEGES');
    } finally {
      await admin.close();
    }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mysql-ci-'));
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(path.join(shared, 'data'), { recursive: true });
  const dbPath = path.join(shared, 'data', 'smarttech.db');

  const env = {
    NODE_ENV: 'production',
    SHARED_DIR: shared,
    APP_URL: 'https://bebest.am',
    DB_PATH: dbPath,
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    REQUIRE_MFA_FOR_PRIVILEGED: '0',
    HTTPS_REDIRECT: '0',
    COOKIE_SECURE: '0',
  };
  const cfg = loadConfig(env);
  const sdb = openDatabase(dbPath);
  runMigrations(sdb, cfg, { skipBackup: true });
  sdb.run(
    "INSERT INTO users (name, title, email, password_hash, access, must_change_password) VALUES ('Ադմին', 'Lead', 'sa@bebest.am', ?, 'super_admin', 0)",
    hashPasswordSync('RealMysql#CI2026!')
  );
  sdb.run("INSERT INTO employee_profiles (user_id, department, employment_status) VALUES (1, 'Engineering', 'active')");
  sdb.run("INSERT INTO projects (name, client, description, owner_id) VALUES ('Հայկական Նախագիծ', 'SmartTech LLC', 'Dual DB check', 1)");
  sdb.run("INSERT INTO tasks (project_id, title, assignee_id, created_by) VALUES (1, 'Առաջադրանք 1', 1, 1)");
  sdb.run("INSERT INTO work_logs (project_id, task_id, user_id, work_date, hours, description, billable) VALUES (1, 1, 1, '2026-12-09', 3.5, 'Migration source row', 1)");
  sdb.close();

  fs.writeFileSync(path.join(shared, '.env'), Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n'), { mode: 0o600 });
  const app = createApp(env, { allowSetupMode: true });
  t.after(async () => {
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const addr = await app.start(0, '127.0.0.1');
  const url = `http://127.0.0.1:${addr.port}`;
  const hdr = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' };

  const login = await reqJson(url, '/api/v1/login', {
    method: 'POST', headers: hdr,
    body: { email: 'sa@bebest.am', password: 'RealMysql#CI2026!', clientType: 'web' },
  });
  assert.equal(login.status, 200, login.text);
  let cookie = mergeCookies('', login.headers['set-cookie']);
  let csrf = login.json.csrfToken;

  // Production enforces mandatory 2FA on Super Admin: enroll TOTP before calling setup/DB endpoints.
  assert.equal(login.json.mfaSetupRequired, true);
  const mfaSetup = await reqJson(url, '/api/v1/auth/mfa/setup', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { currentPassword: 'RealMysql#CI2026!' },
  });
  assert.equal(mfaSetup.status, 200, mfaSetup.text);
  const mfaConfirm = await reqJson(url, '/api/v1/auth/mfa/confirm', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { code: generateTotpCode(mfaSetup.json.secret) },
  });
  assert.equal(mfaConfirm.status, 200, mfaConfirm.text);
  cookie = mergeCookies(cookie, mfaConfirm.headers['set-cookie']);
  csrf = mfaConfirm.json.csrfToken || csrf;

  // Test connection -> Initialize -> Migrate & Activate on REAL MySQL 8.4
  const testRes = await reqJson(url, '/api/v1/setup/test-db', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { dbType: 'mysql', dbHost: host, dbPort: port, dbName: database, dbUser: user, dbPassword: password },
  });
  assert.equal(testRes.status, 200, testRes.text);

  const migRes = await reqJson(url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      appUrl: 'https://bebest.am', adminEmail: 'sa@bebest.am',
      dbType: 'mysql', dbPath, dbHost: host, dbPort: port, dbName: database, dbUser: user, dbPassword: password,
      initializeMysql: true, migrateToMysql: true, activateDualDb: true,
    },
  });
  assert.equal(migRes.status, 200, migRes.text);
  assert.equal(migRes.json.dualDbMode, 'dual_mysql');
  cookie = mergeCookies(cookie, migRes.headers['set-cookie']);
  csrf = migRes.json.csrfToken || csrf;

  // Verify ALL workspace operations now read/write against REAL MySQL 8.4!
  const empRes = await reqJson(url, '/api/v1/users', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { name: 'Արամ Կարապետյան', title: 'Developer', email: 'aram@bebest.am', access: 'employee', password: 'StDevStrong#992026!', department: 'R&D' },
  });
  assert.equal(empRes.status, 200, empRes.text);

  const hrUpd = await reqJson(url, `/api/v1/employees/${empRes.json.id}`, {
    method: 'PUT', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { phone: '+37499000111', salary: '850000 AMD' },
  });
  assert.equal(hrUpd.status, 200, hrUpd.text);
  assert.equal(hrUpd.json.phone, '+37499000111');

  const projNew = await reqJson(url, '/api/v1/projects', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { name: 'Երկրորդ Նախագիծ', client: 'BeBest', memberIds: [empRes.json.id] },
  });
  assert.equal(projNew.status, 200, projNew.text);

  const taskNew = await reqJson(url, '/api/v1/tasks', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { projectId: projNew.json.id, title: 'MySQL Task', assigneeId: empRes.json.id, coassignees: [], watchers: [], estimate: 8 },
  });
  assert.equal(taskNew.status, 200, taskNew.text);

  const wlNew = await reqJson(url, '/api/v1/work-logs', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { projectId: projNew.json.id, taskId: taskNew.json.id, workDate: '2026-12-09', hours: 2.25, description: 'Real MySQL row', billable: 1 },
  });
  assert.equal(wlNew.status, 200, wlNew.text);

  const state = await reqJson(url, '/api/v1/state', { headers: hdr, cookie });
  assert.equal(state.status, 200, state.text);
  assert.equal(state.json.projects.length, 2);
  assert.equal(state.json.tasks.length, 2);
  assert.equal(state.json.workLogs.length, 2);

  // v1.4.7: work-log filters run in SQL before LIMIT (same results on MySQL as on SQLite).
  const wlByProject = await reqJson(url, `/api/v1/work-logs?projectId=${projNew.json.id}`, { headers: hdr, cookie });
  assert.equal(wlByProject.status, 200, wlByProject.text);
  assert.deepEqual(wlByProject.json.map(w => w.description), ['Real MySQL row']);
  const wlByTaskUser = await reqJson(url, `/api/v1/work-logs?taskId=1&userId=1`, { headers: hdr, cookie });
  assert.equal(wlByTaskUser.status, 200, wlByTaskUser.text);
  assert.deepEqual(wlByTaskUser.json.map(w => w.description), ['Migration source row']);
  assert.equal((await reqJson(url, '/api/v1/work-logs?projectId=x', { headers: hdr, cookie })).status, 400);

  // v1.4.7: documents listing filters in SQL on MySQL.
  const docUp = await reqJson(url, '/api/v1/documents', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { filename: 'spec.txt', dataBase64: Buffer.from('mysql doc').toString('base64'), scope: 'project', projectId: projNew.json.id },
  });
  assert.equal(docUp.status, 200, docUp.text);
  const docsP2 = await reqJson(url, `/api/v1/documents?projectId=${projNew.json.id}`, { headers: hdr, cookie });
  assert.equal(docsP2.status, 200, docsP2.text);
  assert.equal(docsP2.json.length, 1);
  assert.equal((await reqJson(url, '/api/v1/documents?projectId=1', { headers: hdr, cookie })).json.length, 0);

  // v1.4.7: notifications (migration 008) on MySQL; invalid paging no longer yields HTTP 500.
  const empNotif = app.dualDb.getWorkDb().get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?', empRes.json.id);
  assert.equal(Number(empNotif.n), 1, 'task assignment notification stored in MySQL');
  for (const q of ['limit=abc', 'limit=2.5', 'limit=500']) {
    const n = await reqJson(url, `/api/v1/notifications?${q}`, { headers: hdr, cookie });
    assert.equal(n.status, 200, q + ' ' + n.text);
  }
  const prefs = await reqJson(url, '/api/v1/notifications/preferences', {
    method: 'PUT', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { enabled: true, notifyAssigned: true, notifyUpdated: false, mobilePlatform: 'web' },
  });
  assert.equal(prefs.status, 200, prefs.text);
  assert.equal(prefs.json.preferences.notifyUpdated, false);
  const readTooMany = await reqJson(url, '/api/v1/notifications/read', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { ids: Array.from({ length: 501 }, (_, i) => i + 1) },
  });
  assert.equal(readTooMany.status, 400);

  // v1.5.0: personal settings and profile photos on MySQL (own account, joined into /api/state).
  const setPrefs = await reqJson(url, '/api/v1/me/preferences', {
    method: 'PUT', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { theme: 'dark', accent: 'green', dashboard: { team: false }, workspace: { worklogHours: 4 } },
  });
  assert.equal(setPrefs.status, 200, setPrefs.text);
  const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const avatarUp = await reqJson(url, '/api/v1/me/avatar', { method: 'PUT', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie, body: { image: tinyPng } });
  assert.equal(avatarUp.status, 200, avatarUp.text);
  let st2 = await reqJson(url, '/api/v1/state', { headers: hdr, cookie });
  assert.equal(st2.status, 200, st2.text);
  assert.equal(st2.json.me.preferences.accent, 'green');
  assert.equal(st2.json.me.preferences.workspace.worklogHours, 4);
  assert.equal(st2.json.me.preferencesStored, true);
  assert.equal(st2.json.me.avatarVersion, 1);
  assert.equal(st2.json.users.find(u => u.id === 1).avatarVersion, 1);
  // An installation initialized before v1.5.0: /api/state keeps working without the new tables, and the additive
  // upgrade creates them (CREATE TABLE IF NOT EXISTS) without touching existing rows.
  const { upgradeMysqlWorkspace, MYSQL_WORKSPACE_SCHEMA_VERSION } = await import('../src/mysql-schema.mjs');
  const w2 = app.dualDb.getWorkDb();
  w2.raw.query('DROP TABLE user_avatars');
  w2.raw.query('DROP TABLE user_preferences');
  w2.run('DELETE FROM work_schema_migrations WHERE version = ?', MYSQL_WORKSPACE_SCHEMA_VERSION);
  st2 = await reqJson(url, '/api/v1/state', { headers: hdr, cookie });
  assert.equal(st2.status, 200, 'state without v1.5.0 tables: ' + st2.text);
  assert.equal(st2.json.me.preferences.theme, 'system');
  assert.equal(st2.json.tasks.length, 2);
  assert.equal(upgradeMysqlWorkspace(w2), MYSQL_WORKSPACE_SCHEMA_VERSION);
  assert.equal(upgradeMysqlWorkspace(w2), null, 'second run is a no-op');
  assert.equal((await reqJson(url, '/api/v1/me/preferences', { method: 'PUT', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie, body: { theme: 'light' } })).status, 200);
  assert.equal(Number(w2.get('SELECT COUNT(*) AS n FROM tasks').n), 2);

  // v1.5.3+: Office ticket checklist + two-stage Manager -> Director approval pipeline on MySQL
  const tkCreate = await reqJson(url, '/api/v1/tasks', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      projectId: projNew.json.id, title: 'MySQL Approval Ticket', workflowType: 'ticket',
      managerId: 1, directorId: 1, checklist: ['Verify specs'], submitForApproval: true,
    },
  });
  assert.equal(tkCreate.status, 200, tkCreate.text);
  assert.equal(tkCreate.json.approvalStage, 'manager_review');
  const tkCl = await reqJson(url, `/api/v1/tasks/${tkCreate.json.id}/checklist`, { headers: hdr, cookie });
  assert.equal(tkCl.status, 200, tkCl.text);
  const tkTick = await reqJson(url, `/api/v1/tasks/${tkCreate.json.id}/checklist/${tkCl.json.items[0].id}`, {
    method: 'PUT', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie, body: { done: true },
  });
  assert.equal(tkTick.status, 200, tkTick.text);
  assert.equal(tkTick.json.checklistDone, 1);
  const tkMgr = await reqJson(url, `/api/v1/tasks/${tkCreate.json.id}/approval`, {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie, body: { action: 'manager_approve', directorId: 1 },
  });
  assert.equal(tkMgr.status, 200, tkMgr.text);
  assert.equal(tkMgr.json.approvalStage, 'director_review');
  const tkDir = await reqJson(url, `/api/v1/tasks/${tkCreate.json.id}/approval`, {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie, body: { action: 'director_approve', markDone: true },
  });
  assert.equal(tkDir.status, 200, tkDir.text);
  assert.equal(tkDir.json.approvalStage, 'approved');
  const st3 = await reqJson(url, '/api/v1/state', { headers: hdr, cookie });
  assert.equal(st3.status, 200, st3.text);
  const tkFromState = st3.json.tasks.find(x => x.id === tkCreate.json.id);
  assert.equal(tkFromState?.checklistTotal, 1);
  assert.equal(tkFromState?.checklistDone, 1);
  assert.equal(tkFromState?.approvalStage, 'approved');

  // Security check: auth hashes & TOTP secrets NEVER copied to MySQL!
  const wdb = app.dualDb.getWorkDb();
  const mysqlUser = wdb.get('SELECT password_hash FROM users WHERE id = 1');
  assert.equal(mysqlUser.password_hash, '!auth-in-control-db');
});
