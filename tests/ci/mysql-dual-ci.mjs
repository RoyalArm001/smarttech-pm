import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../src/core/app.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { generateTotpCode, hashPasswordSync } from '../../src/auth/crypto.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { runMigrations } from '../../src/db/migrate.mjs';
import { connectMysqlWire } from '../../src/db/mysql-wire.mjs';
import { upgradeMysqlSchema, MYSQL_SCHEMA_VERSION } from '../../src/db/mysql-schema.mjs';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';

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
    if (eq > 0) {
      const v = kv.slice(eq + 1);
      if (v) map.set(kv.slice(0, eq), v); else map.delete(kv.slice(0, eq));
    }
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

test('Real MySQL/MariaDB Single-Database Setup, SQLite Migration, CRUD & Encrypted SQLite Recovery', async t => {
  let host = process.env.DB_HOST || '127.0.0.1';
  let port = Number(process.env.DB_PORT || 3306);
  let database = process.env.DB_DUAL_NAME || 'smarttech_dual';
  let user = process.env.DB_USER || 'verifier';
  let password = process.env.DB_PASSWORD;
  let localMysql = null;

  if (!password) {
    localMysql = createTestMysqlDb('ci');
    host = localMysql.host;
    port = localMysql.port;
    database = localMysql.database;
    user = localMysql.user;
    password = localMysql.password;
  } else if (process.env.MYSQL_ROOT_PASSWORD) {
    const admin = await connectMysqlWire({ host, port, user: 'root', password: process.env.MYSQL_ROOT_PASSWORD, database: 'mysql' });
    try {
      await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
      await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      await admin.query(`GRANT ALL PRIVILEGES ON \`${database}\`.* TO '${user.replace(/[^a-zA-Z0-9_]/g, '')}'@'%'`);
      await admin.query('FLUSH PRIVILEGES');
    } finally {
      await admin.close();
    }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mysql-ci-'));
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(path.join(shared, 'data'), { recursive: true });
  const legacyDbPath = path.join(shared, 'data', 'smarttech.db');

  const env = {
    NODE_ENV: 'production',
    SHARED_DIR: shared,
    APP_URL: 'https://bebest.am',
    DB_PATH: legacyDbPath,
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    REQUIRE_MFA_FOR_PRIVILEGED: '0',
    HTTPS_REDIRECT: '0',
    COOKIE_SECURE: '0',
  };
  const cfg = loadConfig(env, { allowSetupMode: true });

  // Prepare legacy v11 SQLite snapshot with UTF-8/Armenian business records to migrate into MySQL
  const sdb = openDatabase(legacyDbPath);
  runMigrations(sdb, cfg, { skipBackup: true });
  sdb.run(
    "INSERT INTO users (name, title, email, password_hash, access, must_change_password) VALUES ('Ադմին', 'Lead', 'sa@bebest.am', ?, 'super_admin', 0)",
    hashPasswordSync('RealMysql#CI2026!')
  );
  sdb.run("INSERT INTO employee_profiles (user_id, department, employment_status) VALUES (1, 'Engineering', 'active')");
  sdb.run("INSERT INTO projects (name, client, description, owner_id) VALUES ('Հայկական Նախագիծ', 'SmartTech LLC', 'Single MySQL check', 1)");
  sdb.run("INSERT INTO tasks (project_id, title, assignee_id, created_by) VALUES (1, 'Առաջադրանք 1', 1, 1)");
  sdb.run("INSERT INTO work_logs (project_id, task_id, user_id, work_date, hours, description, billable) VALUES (1, 1, 1, '2026-12-09', 3.5, 'Migration source row', 1)");
  sdb.close();

  fs.writeFileSync(path.join(shared, '.env'), Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n'), { mode: 0o600 });
  const app = createApp(env, { allowSetupMode: true });
  t.after(async () => {
    await app.stop();
    localMysql?.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const addr = await app.start(0, '127.0.0.1');
  const url = `http://127.0.0.1:${addr.port}`;
  const hdr = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' };

  // 1. Setup Bootstrap via shared/.setup-token, then configure + initialize + migrate into REAL MySQL
  const setupToken = fs.readFileSync(path.join(shared, '.setup-token'), 'utf8').trim();
  const bs = await reqJson(url, '/api/v1/setup/bootstrap', {
    method: 'POST', headers: hdr,
    body: { setupToken, name: 'Ադմին', email: 'sa@bebest.am', password: 'RealMysql#CI2026!' },
  });
  assert.equal(bs.status, 200, bs.text);
  let cookie = mergeCookies('', bs.headers['set-cookie']);
  let csrf = bs.json.csrfToken;

  const testRes = await reqJson(url, '/api/v1/setup/test-db', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { dbType: 'mysql', dbHost: host, dbPort: port, dbName: database, dbUser: user, dbPassword: password },
  });
  assert.equal(testRes.status, 200, testRes.text);

  // Dry-run & apply migration after activating MySQL
  const saveRes = await reqJson(url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      appUrl: 'https://bebest.am', adminEmail: 'sa@bebest.am',
      dbType: 'mysql', dbHost: host, dbPort: port, dbName: database, dbUser: user, dbPassword: password,
    },
  });
  assert.equal(saveRes.status, 200, saveRes.text);
  assert.equal(saveRes.json.setupLocked, true);
  assert.equal(saveRes.json.schemaVersion, MYSQL_SCHEMA_VERSION);
  cookie = mergeCookies(cookie, saveRes.headers['set-cookie']);
  csrf = saveRes.json.csrfToken || csrf;

  // Production enforces mandatory 2FA on Super Admin: enroll TOTP on MySQL before migration & workspace APIs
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

  // Migrate legacy SQLite data into MySQL (Dry-run -> Skip conflicting Admin #1 while inserting legacy records)
  const dryMig = await reqJson(url, '/api/v1/setup/migrate-sqlite', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { sqlitePath: legacyDbPath, dryRun: true, conflictMode: 'skip' },
  });
  assert.equal(dryMig.status, 200, dryMig.text);
  assert.equal(dryMig.json.dryRun, true);

  // Post-setup SQLite import requires explicit Super Admin recovery confirmation + password
  const blockedMig = await reqJson(url, '/api/v1/setup/migrate-sqlite', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { sqlitePath: legacyDbPath, dryRun: false, conflictMode: 'skip' },
  });
  assert.equal(blockedMig.status, 400);

  const applyMig = await reqJson(url, '/api/v1/setup/migrate-sqlite', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      sqlitePath: legacyDbPath,
      dryRun: false,
      conflictMode: 'skip',
      confirmRecovery: true,
      currentPassword: 'RealMysql#CI2026!',
    },
  });
  assert.equal(applyMig.status, 200, applyMig.text);
  assert.equal(applyMig.json.ok, true);
  assert.equal(applyMig.json.summary.projects.inserted, 1);
  assert.equal(applyMig.json.summary.tasks.inserted, 1);
  assert.equal(applyMig.json.summary.work_logs.inserted, 1);

  // Verify ALL workspace operations now read/write against REAL MySQL!
  const empRes = await reqJson(url, '/api/v1/users', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { name: 'Արամ Կարապետյան', title: 'Developer', email: 'aram@bebest.am', access: 'employee', department: 'R&D' },
  });
  assert.equal(empRes.status, 200, empRes.text);
  setTestUserPassword({ host, port, database, user, password }, empRes.json.id, 'StDevStrong#992026!');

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

  // work-log filters run in SQL before LIMIT
  const wlByProject = await reqJson(url, `/api/v1/work-logs?projectId=${projNew.json.id}`, { headers: hdr, cookie });
  assert.equal(wlByProject.status, 200, wlByProject.text);
  assert.deepEqual(wlByProject.json.map(w => w.description), ['Real MySQL row']);
  const wlByTaskUser = await reqJson(url, `/api/v1/work-logs?taskId=1&userId=1`, { headers: hdr, cookie });
  assert.equal(wlByTaskUser.status, 200, wlByTaskUser.text);
  assert.deepEqual(wlByTaskUser.json.map(w => w.description), ['Migration source row']);
  assert.equal((await reqJson(url, '/api/v1/work-logs?projectId=x', { headers: hdr, cookie })).status, 400);

  // Documents listing filters in SQL on MySQL
  const docUp = await reqJson(url, '/api/v1/documents', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { filename: 'spec.txt', dataBase64: Buffer.from('mysql doc').toString('base64'), scope: 'project', projectId: projNew.json.id },
  });
  assert.equal(docUp.status, 200, docUp.text);
  const docsP2 = await reqJson(url, `/api/v1/documents?projectId=${projNew.json.id}`, { headers: hdr, cookie });
  assert.equal(docsP2.status, 200, docsP2.text);
  assert.equal(docsP2.json.length, 1);
  assert.equal((await reqJson(url, '/api/v1/documents?projectId=1', { headers: hdr, cookie })).json.length, 0);

  // Notifications & bounds on MySQL
  const empNotif = app.db.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?', empRes.json.id);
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

  // Personal settings and profile photos on MySQL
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

  // Additive upgrade safety on MySQL
  app.db.raw.query('DROP TABLE user_avatars');
  app.db.raw.query('DROP TABLE user_preferences');
  app.db.run('DELETE FROM schema_migrations WHERE version = ?', MYSQL_SCHEMA_VERSION);
  st2 = await reqJson(url, '/api/v1/state', { headers: hdr, cookie });
  assert.equal(st2.status, 200, 'state without optional user tables: ' + st2.text);
  assert.equal(st2.json.me.preferences.theme, 'system');
  assert.equal(st2.json.tasks.length, 2);
  assert.equal(upgradeMysqlSchema(app.db), MYSQL_SCHEMA_VERSION);
  assert.equal(upgradeMysqlSchema(app.db), null, 'second run is a no-op');
  assert.equal((await reqJson(url, '/api/v1/me/preferences', { method: 'PUT', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie, body: { theme: 'light' } })).status, 200);
  assert.equal(Number(app.db.get('SELECT COUNT(*) AS n FROM tasks').n), 2);

  // Two-stage Manager -> Director approval checklist ticket on MySQL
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

  // Weekly MySQL -> SQLite encrypted backup & Super Admin SQLite -> MySQL restore endpoint
  const bkRun = await reqJson(url, '/api/v1/admin/backups/run', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { kind: 'weekly' },
  });
  assert.equal(bkRun.status, 200, bkRun.text);
  assert.equal(bkRun.json.verified, true);
  assert.equal(bkRun.json.format, 'sqlite_enc_v1');

  const bkRestore = await reqJson(url, '/api/v1/admin/backups/restore', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { backupId: bkRun.json.backupId, confirm: true, currentPassword: 'RealMysql#CI2026!' },
  });
  assert.equal(bkRestore.status, 200, bkRestore.text);
  assert.equal(bkRestore.json.ok, true);
  assert.ok(bkRestore.json.safetyBackupId);

  // Confirm live auth hash lives directly in MySQL (no !auth-in-control-db stub; Node 22 uses scrypt2$, Node 24+ uses $argon2id$)
  const mysqlUser = app.db.get('SELECT password_hash FROM users WHERE id = 1');
  assert.notEqual(mysqlUser.password_hash, '!auth-in-control-db');
  assert.match(mysqlUser.password_hash, /^(\$argon2id\$|scrypt2\$)/);

  // v017 Task Reminders & Employee Positions live MySQL E2E
  const posCreate = await reqJson(url, '/api/v1/positions', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { name: 'QA Lead', department: 'Quality' },
  });
  assert.equal(posCreate.status, 201, posCreate.text);
  const qaPosId = posCreate.json.position.id;

  const empAssign = await reqJson(url, `/api/v1/users/${empRes.json.id}`, {
    method: 'PUT', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { positionId: qaPosId, department: 'Quality', directorId: 1 },
  });
  assert.equal(empAssign.status, 200, empAssign.text);
  assert.equal(empAssign.json.positionId, qaPosId);
  assert.equal(empAssign.json.title, 'QA Lead');
  assert.equal(empAssign.json.department, 'Quality');
  assert.equal(empAssign.json.access, 'employee');

  const dueTask = await reqJson(url, '/api/v1/tasks', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { projectId: projNew.json.id, title: 'MySQL Overdue Check', status: 'progress', priority: 'high', assigneeId: empRes.json.id, due: '2026-12-10' },
  });
  assert.equal(dueTask.status, 200, dueTask.text);

  const sweep = await reqJson(url, '/api/v1/admin/reminders/run', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { nowIso: '2026-12-12T10:00:00+04:00' },
  });
  assert.equal(sweep.status, 200, sweep.text);
  assert.ok(sweep.json.sent >= 1);

  const sweepDup = await reqJson(url, '/api/v1/admin/reminders/run', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { nowIso: '2026-12-12T10:05:00+04:00' },
  });
  assert.equal(sweepDup.status, 200, sweepDup.text);
  assert.equal(sweepDup.json.sent, 0);

  // v018 Departments, Card Directory, Support Lifecycle & Problems Dashboard live MySQL E2E
  const deptCreate = await reqJson(url, '/api/v1/departments', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { name: 'Engineering QA' },
  });
  assert.equal(deptCreate.status, 201, deptCreate.text);

  const empDir = await reqJson(url, '/api/v1/employees/directory?page=1&pageSize=24', { headers: hdr, cookie });
  assert.equal(empDir.status, 200, empDir.text);
  assert.ok(empDir.json.total >= 2);

  const supCreate = await reqJson(url, '/api/v1/support/requests', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { subject: 'MySQL Support E2E', description: 'Live verification check', category: 'technical_problem', priority: 'high' },
  });
  assert.equal(supCreate.status, 201, supCreate.text);
  const supResolve = await reqJson(url, `/api/v1/support/requests/${supCreate.json.request.id}`, {
    method: 'PUT', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { progress: 100, resolutionDescription: 'Verified on MySQL staging' },
  });
  assert.equal(supResolve.status, 200, supResolve.text);
  assert.equal(supResolve.json.request.status, 'resolved');

  const probDash = await reqJson(url, '/api/v1/admin/problems/dashboard', { headers: hdr, cookie });
  assert.equal(probDash.status, 200, probDash.text);
  assert.ok(probDash.json.stats.totalEmployees >= 2);
});
