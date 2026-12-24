import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/db/db.mjs';
import { initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import {
  bumpTaskReminderVersion,
  DEFAULT_REMINDER_TIMEZONE,
  evaluateDeadlineWindow,
  getReminderSettings,
  runTaskRemindersSweep,
  summarizeTaskReminderStatus,
  updateReminderSettings,
} from '../../src/routes/task-reminders.mjs';
import { resolvePositionForUser, validateHierarchyLinks } from '../../src/routes/positions.mjs';
import { renderServerNotification, renderTaskReminderEmail } from '../../src/core/i18n-server.mjs';
import { MOBILE_TRANSLATIONS, tMobile } from '../../mobile/i18n.mjs';
import { softDeleteEmployee } from '../../src/auth/user-deletion.mjs';

function mkTempFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-rempos-'));
  const cfg = loadConfig({
    NODE_ENV: 'test',
    SMARTTECH_DATA_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'cfg_only_rempos',
    DB_USER: 'root',
    DB_PASSWORD: 'test-config-password',
    BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'),
    LOGS_DIR: path.join(dir, 'logs'),
    APP_URL: 'https://pm.test.local',
    SMTP_HOST: 'smtp.test.local',
    SMTP_PORT: '587',
    SMTP_FROM_EMAIL: 'noreply@pm.test.local',
  });
  const dbPath = path.join(dir, 'test.sqlite');
  const db = openDatabase(dbPath);
  initSqliteBackupSchema(db.raw);
  return { dir, cfg, db, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function invokeRoute(routes, method, urlPath, { user, body, query = '' } = {}) {
  const fullUrl = new URL(`http://127.0.0.1${urlPath}${query ? '?' + query : ''}`);
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = fullUrl.pathname.match(r.re);
    if (!m) continue;
    const params = m.groups || {};
    return r.handler({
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

function seedHierarchyFixture(db) {
  const pwHash = '$test-password-hash-placeholder-0000';
  const directorId = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, preferred_language, account_status) VALUES (?, ?, ?, ?, ?, 1, 'hy', 'active')",
    'Armen Director', 'CTO', 'director@test.local', pwHash, 'employee'
  ).lastInsertRowid);
  const managerId = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, manager_id, director_id, preferred_language, account_status) VALUES (?, ?, ?, ?, ?, 1, NULL, ?, 'ru', 'active')",
    'Maria Lead', 'Team Lead', 'manager@test.local', pwHash, 'employee', directorId
  ).lastInsertRowid);
  const empId = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, manager_id, director_id, preferred_language, account_status) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'en', 'active')",
    'Tigran Dev', 'Developer', 'tigran@test.local', pwHash, 'employee', managerId, directorId
  ).lastInsertRowid);
  const coId = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, manager_id, director_id, preferred_language, account_status) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'hy', 'active')",
    'Ani QA', 'QA Engineer', 'ani@test.local', pwHash, 'employee', managerId, directorId
  ).lastInsertRowid);
  const creatorId = Number(db.run(
    "INSERT INTO users (name, title, email, password_hash, access, active, preferred_language, account_status) VALUES (?, ?, ?, ?, ?, 1, 'ru', 'active')",
    'Admin Author', 'Administrator', 'creator@test.local', pwHash, 'super_admin'
  ).lastInsertRowid);

  const projectId = Number(db.run(
    "INSERT INTO projects (name, status, priority, owner_id) VALUES (?, 'active', 'high', ?)",
    'Core ERP', creatorId
  ).lastInsertRowid);

  return { directorId, managerId, empId, coId, creatorId, projectId };
}

test('Deadline monitor follows 48h -> 24h -> due_today (+manager) -> overdue (+director, creator, daily repeat), prevents duplicates across restarts & stops on completion/cancellation', async t => {
  const fx = mkTempFixture();
  t.after(fx.cleanup);
  const { db, cfg } = fx;
  const routes = createRoutes(db, cfg);
  const ids = seedHierarchyFixture(db);
  // Explicitly opt in test hierarchy users to email reminders (email reminders are strictly opt-in / OFF by default since v2.0.9).
  for (const uid of [ids.directorId, ids.managerId, ids.empId, ids.coId, ids.creatorId]) {
    db.run(
      'INSERT OR REPLACE INTO notification_preferences (user_id, enabled, notify_assigned, notify_updated, notify_email, task_reminder_email_allowed) VALUES (?, 1, 1, 1, 1, 1)',
      uid
    );
  }

  // Due date 2026-12-20 in Asia/Yerevan (UTC+4).
  const dueDate = '2026-12-20';
  const taskId = Number(db.run(
    `INSERT INTO tasks (project_id, title, description, status, priority, assignee_id, due_date, created_by)
     VALUES (?, 'Release Security Patch', 'Verify all endpoints', 'progress', 'critical', ?, ?, ?)`,
    ids.projectId, ids.empId, dueDate, ids.creatorId
  ).lastInsertRowid);
  db.run("INSERT INTO task_members (task_id, user_id, role) VALUES (?, ?, 'coassignee')", taskId, ids.coId);

  const doneTaskId = Number(db.run(
    `INSERT INTO tasks (project_id, title, status, priority, assignee_id, due_date, created_by)
     VALUES (?, 'Completed Task', 'done', 'medium', ?, ?, ?)`,
    ids.projectId, ids.empId, dueDate, ids.creatorId
  ).lastInsertRowid);
  const cancelledTaskId = Number(db.run(
    `INSERT INTO tasks (project_id, title, status, priority, assignee_id, due_date, created_by)
     VALUES (?, 'Cancelled Task', 'cancelled', 'low', ?, ?, ?)`,
    ids.projectId, ids.empId, dueDate, ids.creatorId
  ).lastInsertRowid);

  const sentEmails = [];
  const fakeSendMail = async (_cfg, msg) => {
    sentEmails.push(msg);
    return { ok: true };
  };

  assert.equal(getReminderSettings(db).timezone, DEFAULT_REMINDER_TIMEZONE);

  // 1) 2026-12-18 10:00 Asia/Yerevan (06:00Z): 38h left -> matches before_48h for both assignee and coassignee.
  const t48 = Date.parse('2026-12-18T06:00:00Z');
  const s1 = await runTaskRemindersSweep(db, cfg, { nowMs: t48, sendNotification: routes.sendTaskNotifications, sendEmail: fakeSendMail });
  assert.equal(s1.checked, 1, 'only incomplete/non-cancelled tasks must be checked');
  assert.equal(s1.sent, 2, '48h notifies both assignee and coassignee');
  assert.equal(sentEmails.length, 2);
  assert.ok(sentEmails.some(m => m.to === 'tigran@test.local' && m.text.includes('https://pm.test.local/#task/' + taskId)));
  assert.ok(sentEmails.some(m => m.to === 'ani@test.local' && m.text.includes('Core ERP')));

  // Simulate restart / duplicate sweep at the same timestamp -> zero duplicates sent.
  const s1Dup = await runTaskRemindersSweep(db, cfg, { nowMs: t48 + 300_000, sendNotification: routes.sendTaskNotifications, sendEmail: fakeSendMail });
  assert.equal(s1Dup.sent, 0);
  assert.equal(s1Dup.skippedDuplicates, 2);
  assert.equal(sentEmails.length, 2);

  // 2) 2026-12-19 10:00 Asia/Yerevan -> before_24h reminder
  const t24 = Date.parse('2026-12-19T06:00:00Z');
  const s2 = await runTaskRemindersSweep(db, cfg, { nowMs: t24, sendNotification: routes.sendTaskNotifications, sendEmail: fakeSendMail });
  assert.equal(s2.sent, 2);

  // 3) 2026-12-20 00:30 Asia/Yerevan (20:30Z on Dec 19): Asia/Yerevan date IS already 2026-12-20!
  // Notifies both assignees + direct manager (NOT director yet).
  const tDueYerevan = Date.parse('2026-12-19T20:30:00Z');
  assert.equal(evaluateDeadlineWindow(dueDate, tDueYerevan, 'Asia/Yerevan').state, 'due_today');
  assert.equal(evaluateDeadlineWindow(dueDate, tDueYerevan, 'UTC').state, 'approaching');
  const s3 = await runTaskRemindersSweep(db, cfg, { nowMs: tDueYerevan, sendNotification: routes.sendTaskNotifications, sendEmail: fakeSendMail });
  assert.equal(s3.sent, 3, 'due_today notifies 2 assignees + 1 direct manager');
  assert.ok(sentEmails.some(m => m.to === 'manager@test.local'));
  assert.equal(sentEmails.some(m => m.to === 'director@test.local'), false);

  // 4) 2026-12-21 10:00 Asia/Yerevan -> Day +1 overdue:
  // Notifies 2 assignees (daily) + director + creator!
  const tOver1 = Date.parse('2026-12-21T06:00:00Z');
  const s4 = await runTaskRemindersSweep(db, cfg, { nowMs: tOver1, sendNotification: routes.sendTaskNotifications, sendEmail: fakeSendMail });
  assert.equal(s4.sent, 4, 'overdue day 1 notifies 2 assignees + director + creator');
  assert.ok(sentEmails.some(m => m.to === 'director@test.local'));
  assert.ok(sentEmails.some(m => m.to === 'creator@test.local'));

  // Verify task badges summary
  const summaryMap = summarizeTaskReminderStatus(db, [{ id: taskId, status: 'progress', due: dueDate, reminderVersion: 1 }], { nowMs: tOver1, timezone: 'Asia/Yerevan' });
  const st = summaryMap.get(taskId);
  assert.equal(st.deadlineState, 'overdue');
  assert.equal(st.overdueDays, 1);
  assert.equal(st.managerNotified, true);
  assert.equal(st.directorNotified, true);

  // Repeat at same day -> zero duplicates
  const s4Dup = await runTaskRemindersSweep(db, cfg, { nowMs: tOver1 + 3_600_000, sendNotification: routes.sendTaskNotifications, sendEmail: fakeSendMail });
  assert.equal(s4Dup.sent, 0);

  // 5) 2026-12-22 10:00 Asia/Yerevan -> Day +2 overdue repeats only for assignees (director/creator already notified for expiration)
  const tOver2 = Date.parse('2026-12-22T06:00:00Z');
  const s5 = await runTaskRemindersSweep(db, cfg, { nowMs: tOver2, sendNotification: routes.sendTaskNotifications, sendEmail: fakeSendMail });
  assert.equal(s5.sent, 2, 'overdue day 2 sends daily overdue repeat to assignees only');

  // Assert completed and cancelled tasks never generated logs
  const badLogs = db.all('SELECT id FROM task_reminder_logs WHERE task_id IN (?, ?)', doneTaskId, cancelledTaskId);
  assert.equal(badLogs.length, 0);

  // Assert localized notification texts exist for hy, ru, en
  for (const lang of ['hy', 'ru', 'en']) {
    const n = renderServerNotification(lang, 'task_reminder_overdue_director', {
      title: 'Release Security Patch',
      projectName: 'Core ERP',
      responsibleNames: 'Tigran Dev, Ani QA',
      dueDate,
      overdueDays: 2,
    });
    assert.ok(n.title.length > 0 && n.body.includes('Core ERP'));
    const em = renderTaskReminderEmail(lang, {
      notificationKey: 'task_reminder_overdue_director',
      title: 'Release Security Patch',
      projectName: 'Core ERP',
      responsibleNames: 'Tigran Dev, Ani QA',
      dueDate,
      overdueDays: 2,
      taskUrl: `https://pm.test.local/#task/${taskId}`,
    });
    assert.ok(em.text.includes(`/#task/${taskId}`));
  }

  // Assert audit log history captured reminder & escalation events
  const auditRows = db.all("SELECT action FROM audit_logs WHERE target_type = 'task' AND target_id = ?", String(taskId));
  assert.ok(auditRows.some(r => r.action === 'task.reminder_sent'));
  assert.ok(auditRows.some(r => r.action === 'task.escalated_manager'));
  assert.ok(auditRows.some(r => r.action === 'task.escalated_director'));
});

test('Deadline or assignee changes recalculate reminder cycle, and channel toggles are respected', async t => {
  const fx = mkTempFixture();
  t.after(fx.cleanup);
  const { db, cfg } = fx;
  const routes = createRoutes(db, cfg);
  const ids = seedHierarchyFixture(db);
  const creatorUser = db.get('SELECT * FROM users WHERE id = ?', ids.creatorId);

  const taskId = Number(db.run(
    `INSERT INTO tasks (project_id, title, status, priority, assignee_id, due_date, created_by)
     VALUES (?, 'Reassignable Task', 'todo', 'medium', ?, '2026-12-25', ?)`,
    ids.projectId, ids.empId, ids.creatorId
  ).lastInsertRowid);

  // Disable push and email channels, enable only In-App + custom 72h interval
  const updatedSettings = updateReminderSettings(db, {
    intervalsHours: [72, 24],
    channelInApp: true,
    channelPush: false,
    channelEmail: false,
    escalationUserIds: [ids.directorId],
  }, ids.creatorId);
  assert.deepEqual(updatedSettings.intervalsHours, [72, 24]);

  const emails = [];
  const t24 = Date.parse('2026-12-24T08:00:00Z');
  const r1 = await runTaskRemindersSweep(db, cfg, { nowMs: t24, sendNotification: routes.sendTaskNotifications, sendEmail: async (_c, m) => { emails.push(m); } });
  assert.equal(r1.sent, 1);
  assert.equal(emails.length, 0, 'email channel disabled -> zero emails sent');

  // Update task deadline & assignee via PUT /api/tasks/:id -> reminder_version increments cleanly
  await invokeRoute(routes, 'PUT', `/api/tasks/${taskId}`, {
    user: { ...creatorUser, hasCustomPermissions: false },
    body: { due: '2026-12-26', assigneeId: ids.coId },
  });
  const afterPut = db.get('SELECT reminder_version AS reminderVersion FROM tasks WHERE id = ?', taskId);
  assert.equal(Number(afterPut.reminderVersion), 2);

  // Next day (2026-12-25): new assignee receives fresh before_24h reminder!
  const tNext = Date.parse('2026-12-25T08:00:00Z');
  const r2 = await runTaskRemindersSweep(db, cfg, { nowMs: tNext, sendNotification: routes.sendTaskNotifications, sendEmail: async () => {} });
  assert.equal(r2.sent, 1);
  const latestLog = db.get('SELECT recipient_user_id AS uid, reminder_version AS rv FROM task_reminder_logs WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskId);
  assert.equal(latestLog.uid, ids.coId);
  assert.equal(latestLog.rv, 2);

  // Completing or cancelling cancels pending reminders cleanly
  await invokeRoute(routes, 'PUT', `/api/tasks/${taskId}`, {
    user: { ...creatorUser, hasCustomPermissions: false },
    body: { status: 'cancelled' },
  });
  const r3 = await runTaskRemindersSweep(db, cfg, { nowMs: Date.parse('2026-12-27T08:00:00Z'), sendNotification: routes.sendTaskNotifications, sendEmail: async () => {} });
  assert.equal(r3.checked, 0);
});

test('Task reminder emails are strictly opt-in (default OFF, separate from in-app notifications) and respect admin override', async t => {
  const fx = mkTempFixture();
  t.after(fx.cleanup);
  const { db, cfg } = fx;
  const routes = createRoutes(db, cfg);
  const ids = seedHierarchyFixture(db);
  const adminUser = db.get('SELECT * FROM users WHERE id = ?', ids.creatorId);
  const employeeUser = db.get('SELECT * FROM users WHERE id = ?', ids.empId);
  const taskId = Number(db.run(
    `INSERT INTO tasks (project_id, title, status, priority, assignee_id, due_date, created_by)
     VALUES (?, 'Selected Employee Email Test', 'todo', 'medium', ?, '2026-12-25', ?)`,
    ids.projectId, ids.empId, ids.creatorId
  ).lastInsertRowid);

  // 1. Default preferences: in-app notifications ON, task reminder emails OFF (opt-in)
  const initialNotifs = await invokeRoute(routes, 'GET', '/api/notifications', { user: employeeUser });
  assert.equal(initialNotifs.preferences.enabled, true);
  assert.equal(initialNotifs.preferences.notifyEmail, false, 'task reminder emails MUST default to OFF');
  assert.equal(initialNotifs.preferences.taskReminderEmailAllowed, true);
  const initialPushStatus = await invokeRoute(routes, 'GET', '/api/push/status', { user: employeeUser });
  assert.equal(initialPushStatus.notifyEmail, false);

  // Enabling/updating in-app notifications MUST NOT enable email reminders
  const inAppOnly = await invokeRoute(routes, 'PUT', '/api/notifications/preferences', {
    user: employeeUser,
    body: { enabled: true, notifyAssigned: true, notifyUpdated: true },
  });
  assert.equal(inAppOnly.preferences.notifyEmail, false, 'toggling in-app notifications must keep email reminders OFF');

  // 2. Default sweep sends in-app notification, ZERO emails!
  const sentEmailsDefault = [];
  const t48 = Date.parse('2026-12-23T08:00:00Z');
  const defaultSweep = await runTaskRemindersSweep(db, cfg, {
    nowMs: t48,
    sendNotification: routes.sendTaskNotifications,
    sendEmail: async (_cfg, msg) => { sentEmailsDefault.push(msg); },
  });
  assert.equal(defaultSweep.sent, 1, 'in-app reminder still fires when email is OFF');
  assert.equal(defaultSweep.emailsSent, 0, 'ZERO reminder emails sent when user has not opted in');
  assert.equal(sentEmailsDefault.length, 0);

  // Admin toggling permission on an opted-out user MUST NOT turn their notify_email ON
  await invokeRoute(routes, 'PUT', '/api/admin/reminders/email-preferences', {
    user: { ...adminUser, hasCustomPermissions: false },
    body: { userId: ids.coId, taskReminderEmailAllowed: true },
  });
  const coPrefs = await invokeRoute(routes, 'GET', '/api/notifications', {
    user: db.get('SELECT * FROM users WHERE id = ?', ids.coId),
  });
  assert.equal(coPrefs.preferences.notifyEmail, false, 'admin permission toggle must never auto-opt-in user email');

  // 3. Employee opts in via their own Settings, but admin disables permission -> blocked; admin re-enables -> email delivered
  updateReminderSettings(db, {
    intervalsHours: [24],
    channelInApp: false,
    channelPush: false,
    channelEmail: true,
  }, ids.creatorId);

  const disabled = await invokeRoute(routes, 'PUT', '/api/admin/reminders/email-preferences', {
    user: { ...adminUser, hasCustomPermissions: false },
    body: { userId: ids.empId, taskReminderEmailAllowed: false },
  });
  assert.equal(disabled.taskReminderEmailAllowed, false);
  const adminEmailPrefs = await invokeRoute(routes, 'GET', '/api/admin/reminders/email-preferences', {
    user: { ...adminUser, hasCustomPermissions: false },
  });
  const empAdminRow = adminEmailPrefs.items.find(item => item.userId === ids.empId);
  assert.equal(empAdminRow.taskReminderEmailAllowed, false);
  assert.equal(empAdminRow.notifyEmail, false);

  const employeeEmailPref = await invokeRoute(routes, 'PUT', '/api/notifications/preferences', {
    user: employeeUser,
    body: { notifyEmail: true },
  });
  assert.equal(employeeEmailPref.preferences.notifyEmail, true, 'employee can opt in to email reminders in their own settings');
  assert.equal(employeeEmailPref.preferences.taskReminderEmailAllowed, false);

  const sentEmails = [];
  const nowMs = Date.parse('2026-12-24T08:00:00Z');
  const disabledSweep = await runTaskRemindersSweep(db, cfg, {
    nowMs,
    sendEmail: async (_cfg, msg) => { sentEmails.push(msg); },
  });
  assert.equal(disabledSweep.emailsSent, 0);
  assert.equal(sentEmails.length, 0);

  const enabled = await invokeRoute(routes, 'PUT', '/api/admin/reminders/email-preferences', {
    user: { ...adminUser, hasCustomPermissions: false },
    body: { userId: ids.empId, taskReminderEmailAllowed: true },
  });
  assert.equal(enabled.taskReminderEmailAllowed, true);

  const enabledSweep = await runTaskRemindersSweep(db, cfg, {
    nowMs,
    sendEmail: async (_cfg, msg) => { sentEmails.push(msg); },
  });
  assert.equal(enabledSweep.emailsSent, 1);
  assert.equal(sentEmails.length, 1);
  assert.equal(db.get('SELECT notify_email AS notifyEmail FROM notification_preferences WHERE user_id = ?', ids.empId).notifyEmail, 1);

  // 4. Employee opts back OUT -> future reminders send ZERO emails again while keeping in-app active
  const optedOut = await invokeRoute(routes, 'PUT', '/api/notifications/preferences', {
    user: employeeUser,
    body: { notifyEmail: false },
  });
  assert.equal(optedOut.preferences.notifyEmail, false);
  assert.equal(optedOut.preferences.enabled, true, 'opting out of email reminders preserves in-app notifications');
  updateReminderSettings(db, { channelInApp: true, channelPush: false, channelEmail: true }, ids.creatorId);
  const dueDaySweep = await runTaskRemindersSweep(db, cfg, {
    nowMs: Date.parse('2026-12-25T08:00:00Z'),
    sendNotification: routes.sendTaskNotifications,
    sendEmail: async (_cfg, msg) => { sentEmails.push(msg); },
  });
  assert.ok(dueDaySweep.sent >= 1, 'in-app reminder still fires after opting out of email');
  assert.equal(dueDaySweep.emailsSent, 0, 'zero emails after user opted back out');
  assert.equal(sentEmails.length, 1);
  assert.ok(taskId > 0);
});

test('Job positions directory CRUD, RBAC isolation, circular hierarchy rejection, and historical preservation on delete', async t => {
  const fx = mkTempFixture();
  t.after(fx.cleanup);
  const { db, cfg } = fx;
  const routes = createRoutes(db, cfg);
  const ids = seedHierarchyFixture(db);
  const adminUser = db.get('SELECT * FROM users WHERE id = ?', ids.creatorId);

  // 1. Admin creates configurable job position (even named "Director of Engineering")
  const posCreate = await invokeRoute(routes, 'POST', '/api/positions', {
    user: { ...adminUser, hasCustomPermissions: false },
    body: { name: 'Director of Engineering', department: 'R&D' },
  });
  assert.equal(posCreate.ok, true);
  const posId = posCreate.position.id;

  // Assign position + manager + director to an ordinary employee -> access MUST remain 'employee' (no RBAC elevation!)
  const updatedEmp = await invokeRoute(routes, 'PUT', `/api/users/${ids.empId}`, {
    user: { ...adminUser, hasCustomPermissions: false },
    body: { positionId: posId, managerId: ids.managerId, directorId: ids.directorId },
  });
  assert.equal(updatedEmp.positionId, posId);
  assert.equal(updatedEmp.title, 'Director of Engineering');
  assert.equal(updatedEmp.department, 'R&D');
  assert.equal(updatedEmp.access, 'employee', 'job position must NEVER elevate RBAC role');
  assert.equal(updatedEmp.permissions.security_view, false);

  // 2. Prevent circular hierarchy loops (self, 2-hop, 3-hop)
  assert.throws(
    () => validateHierarchyLinks(db, ids.empId, ids.empId, null),
    err => err.code === 'HIERARCHY_CYCLE'
  );
  // Setting emp as manager of director creates cycle: director -> emp -> manager -> director
  await assert.rejects(
    async () => invokeRoute(routes, 'PUT', `/api/users/${ids.directorId}`, {
      user: { ...adminUser, hasCustomPermissions: false },
      body: { managerId: ids.empId },
    }),
    err => err.code === 'HIERARCHY_CYCLE'
  );

  // 3. Soft delete another employee, then edit & deactivate position -> deleted employee retains historical title!
  const formerId = Number(db.run(
    "INSERT INTO users (name, title, position_id, department, email, password_hash, access, active, account_status) VALUES (?, ?, ?, ?, ?, '$test-password-hash-placeholder-0000', 'employee', 1, 'active')",
    'Former Dev', 'Director of Engineering', posId, 'R&D', 'former@test.local'
  ).lastInsertRowid);
  softDeleteEmployee(db, cfg, { actorUser: adminUser, targetId: formerId, confirm: true, ip: '127.0.0.1', userAgent: 'test' });

  await invokeRoute(routes, 'PUT', `/api/positions/${posId}`, {
    user: { ...adminUser, hasCustomPermissions: false },
    body: { name: 'VP Engineering', department: 'Platform' },
  });
  const activeAfterRename = db.get('SELECT title, department FROM users WHERE id = ?', ids.empId);
  const deletedAfterRename = db.get('SELECT title FROM users WHERE id = ?', formerId);
  assert.equal(activeAfterRename.title, 'VP Engineering');
  assert.equal(deletedAfterRename.title, 'Director of Engineering', 'historical title of deleted employee must be preserved');

  // Deactivate unused/retired position -> cannot assign to new user, existing user keeps assignment safely
  await invokeRoute(routes, 'DELETE', `/api/positions/${posId}`, {
    user: { ...adminUser, hasCustomPermissions: false },
  });
  assert.throws(
    () => resolvePositionForUser(db, { positionId: posId, currentPositionId: null }),
    err => err.code === 'INACTIVE_POSITION'
  );
  const existingCanStay = resolvePositionForUser(db, { positionId: posId, currentPositionId: posId });
  assert.equal(existingCanStay.positionId, posId);

  // Mobile translations parity check
  for (const lang of ['hy', 'ru', 'en']) {
    for (const key of ['status_cancelled', 'dueApproaching', 'dueToday', 'dueOverdue', 'mgrNotified', 'dirNotified']) {
      assert.ok(MOBILE_TRANSLATIONS[lang][key], `Missing mobile i18n key ${key} for ${lang}`);
      assert.notEqual(tMobile(lang, key), key);
    }
  }
});

test('v2.1.2: 24h deadline date+time validation, Asia/Yerevan overdue math, POST /complete idempotency & approval guard', async () => {
  const { dueDateTimeStr } = await import('../../src/core/validation.mjs');
  const { db, cfg, cleanup } = mkTempFixture();
  try {
    // 1. Validate 24h date+time normalization & legacy compatibility
    assert.equal(dueDateTimeStr('', 'Срок'), null);
    assert.equal(dueDateTimeStr('2026-12-25', 'Срок'), '2026-12-25');
    assert.equal(dueDateTimeStr('2026-12-25 16:30', 'Срок'), '2026-12-25T16:30');
    assert.equal(dueDateTimeStr('2026-12-25T00:05', 'Срок'), '2026-12-25T00:05');
    assert.equal(dueDateTimeStr('2026-12-25T23:59', 'Срок'), '2026-12-25T23:59');
    assert.throws(() => dueDateTimeStr('2026-12-25T24:00', 'Срок'));
    assert.throws(() => dueDateTimeStr('2026-12-25T12:60', 'Срок'));
    assert.throws(() => dueDateTimeStr('2026-02-30T10:00', 'Срок'));

    // 2. Timezone-aware (Asia/Yerevan UTC+4) minute-level deadline evaluation
    const noonYerevanMs = Date.parse('2026-12-24T08:00:00Z'); // 12:00 Asia/Yerevan
    const dueLaterToday = evaluateDeadlineWindow('2026-12-24T16:30', noonYerevanMs, 'Asia/Yerevan');
    assert.equal(dueLaterToday.state, 'due_today');
    assert.equal(dueLaterToday.hasTime, true);
    assert.equal(Math.round(dueLaterToday.hoursLeft * 10), 45);

    const dueTwoHoursAgo = evaluateDeadlineWindow('2026-12-24T09:45', noonYerevanMs, 'Asia/Yerevan');
    assert.equal(dueTwoHoursAgo.state, 'overdue');
    assert.equal(dueTwoHoursAgo.overdueDays, 0);
    assert.equal(dueTwoHoursAgo.overdueMinutes, 135);

    // 3. Reminder email/notification includes 24h time & human-readable hours/minutes overdue
    const ovNotif = renderServerNotification('ru', 'task_reminder_overdue_employee', {
      title: 'Check invoices',
      projectName: 'Ops',
      dueDate: '2026-12-24 09:45',
      overdueDays: 0,
      overdueMinutes: 135,
    });
    assert.match(ovNotif.title, /2 ч 15 мин/);
    assert.match(ovNotif.body, /2026-12-24 09:45/);

    // 4. Dedicated POST /api/tasks/:id/complete: tracks completed_at & completed_by, idempotent, respects RBAC & approval workflow
    const ids = seedHierarchyFixture(db);
    db.run("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'lead')", ids.projectId, ids.managerId);
    db.run("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", ids.projectId, ids.empId);
    const routes = createRoutes(db, cfg);
    const empUser = { id: ids.empId, name: 'Emp', access: 'employee', active: true, mfaEnabled: false, hasCustomPermissions: false, permissions: { board: true, projects: true, tasks_manage: true } };
    const watchUser = { id: ids.coId, name: 'Watcher', access: 'employee', active: true, mfaEnabled: false, hasCustomPermissions: false, permissions: { board: true, projects: true, tasks_manage: true } };

    const created = await invokeRoute(routes, 'POST', '/api/tasks', {
      user: empUser,
      body: { projectId: ids.projectId, title: 'Send Report', assigneeId: ids.empId, watchers: [ids.coId], due: '2026-12-24 18:00' },
    });
    assert.equal(created.due, '2026-12-24T18:00');

    // Watcher forbidden
    assert.throws(
      () => invokeRoute(routes, 'POST', `/api/tasks/${created.id}/complete`, { user: watchUser, body: {} }),
      err => err.status === 403
    );

    // Active approval stage blocks bypass via quick-complete
    db.run("UPDATE tasks SET approval_stage = 'manager_review' WHERE id = ?", created.id);
    assert.throws(
      () => invokeRoute(routes, 'POST', `/api/tasks/${created.id}/complete`, { user: empUser, body: {} }),
      err => err.status === 409 && err.code === 'APPROVAL_STAGE_ACTIVE'
    );
    db.run("UPDATE tasks SET approval_stage = 'none' WHERE id = ?", created.id);

    // First complete succeeds & records completed_at + completed_by
    const c1 = await invokeRoute(routes, 'POST', `/api/tasks/${created.id}/complete`, { user: empUser, body: {} });
    assert.equal(c1.ok, true);
    assert.equal(c1.alreadyCompleted, false);
    assert.equal(c1.task.status, 'done');
    assert.ok(c1.task.completedAt);
    assert.equal(Number(c1.task.completedBy), ids.empId);
    const notifCount1 = db.get("SELECT COUNT(*) AS n FROM notifications WHERE task_id = ? AND type = 'task_updated'", created.id).n;
    assert.ok(notifCount1 >= 1);

    // Duplicate click is idempotent: zero duplicate notifications/audit entries
    const c2 = await invokeRoute(routes, 'POST', `/api/tasks/${created.id}/complete`, { user: empUser, body: {} });
    assert.equal(c2.ok, true);
    assert.equal(c2.alreadyCompleted, true);
    assert.equal(c2.task.completedAt, c1.task.completedAt);
    const notifCount2 = db.get("SELECT COUNT(*) AS n FROM notifications WHERE task_id = ? AND type = 'task_updated'", created.id).n;
    assert.equal(notifCount2, notifCount1);

    // Reopen clears completed_at & completed_by
    const reopened = await invokeRoute(routes, 'POST', `/api/tasks/${created.id}/reopen`, {
      user: { id: ids.managerId, name: 'Mgr', access: 'manager', active: true, mfaEnabled: false, hasCustomPermissions: false, permissions: { board: true, projects: true, tasks_manage: true } },
      body: { status: 'progress', note: 'Need extra chart' },
    });
    assert.equal(reopened.status, 'progress');
    assert.equal(reopened.completedAt, null);
    assert.equal(reopened.completedBy, null);
  } finally {
    cleanup();
  }
});
