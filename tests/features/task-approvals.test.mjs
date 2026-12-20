import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';

async function reqJson(baseUrl, method, urlPath, { body, bearer } = {}) {
  const headers = { 'X-Requested-With': 'fetch' };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, text, json };
}

test('Bitrix-style ticketing: checklist builder, Manager item check -> Director final approval, reject cycle & Anti-IDOR', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-approval-'));
  const mysql = createTestMysqlDb('appr');
  const app = createApp({
    NODE_ENV: 'test',
    ...mysql.env,
    SMARTTECH_DATA_DIR: dir,
    ADMIN_EMAIL: 'director@st.am',
    ADMIN_PASSWORD: 'DirectorPassword!2026',
    PORT: '0',
  });
  t.after(async () => {
    await app.stop();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const addr = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const dirLogin = await reqJson(base, 'POST', '/api/v1/login', {
      body: { email: 'director@st.am', password: 'DirectorPassword!2026', clientType: 'mobile' },
    });
    assert.equal(dirLogin.status, 200);
    const dirToken = dirLogin.json.accessToken;
    const directorId = dirLogin.json.user.id;

    // Create manager, employee, and outsider users
    const mkUser = async (name, email, access) => {
      const r = await reqJson(base, 'POST', '/api/v1/users', {
        bearer: dirToken,
        body: { name, title: access, email, access },
      });
      assert.equal(r.status, 200, r.text);
      setTestUserPassword(app.db, r.json.id, 'UserStrongPass!2026');
      const lg = await reqJson(base, 'POST', '/api/v1/login', {
        body: { email, password: 'UserStrongPass!2026', clientType: 'mobile' },
      });
      assert.equal(lg.status, 200);
      return { id: r.json.id, token: lg.json.accessToken };
    };

    const mgr = await mkUser('Manager Anna', 'mgr@st.am', 'manager');
    const emp = await mkUser('Employee David', 'emp@st.am', 'employee');
    const outsider = await mkUser('Outsider Bob', 'out@st.am', 'employee');

    // Create project with employee as member
    const proj = await reqJson(base, 'POST', '/api/v1/projects', {
      bearer: dirToken,
      body: { name: 'Office Automation', client: 'Internal', ownerId: mgr.id },
    });
    assert.equal(proj.status, 200);
    const projId = proj.json.id;
    app.db.run('INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)', projId, emp.id, 'member');

    // 1. Employee opens a ticket with initial checklist items & submits straight to Manager
    const createTicket = await reqJson(base, 'POST', '/api/v1/tasks', {
      bearer: emp.token,
      body: {
        projectId: projId,
        title: 'Purchase office monitors',
        workflowType: 'ticket',
        managerId: mgr.id,
        directorId,
        checklist: ['Compare 27-inch models', 'Confirm invoice amount'],
        submitForApproval: true,
      },
    });
    assert.equal(createTicket.status, 200, createTicket.text);
    assert.equal(createTicket.json.workflowType, 'ticket');
    assert.equal(createTicket.json.approvalStage, 'manager_review');
    assert.equal(createTicket.json.checklistTotal, 2);
    assert.equal(createTicket.json.checklistDone, 0);
    const taskId = createTicket.json.id;

    // 2. Outsider cannot view checklist (Anti-IDOR + audit log)
    const idorRead = await reqJson(base, 'GET', `/api/v1/tasks/${taskId}/checklist`, { bearer: outsider.token });
    assert.equal(idorRead.status, 403);

    // 3. Employee cannot self-approve as Manager or Director
    assert.equal((await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/approval`, {
      bearer: emp.token,
      body: { action: 'manager_approve' },
    })).status, 403);
    assert.equal((await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/approval`, {
      bearer: emp.token,
      body: { action: 'director_approve' },
    })).status, 403);

    // 4. Manager reviews, adds 3rd checklist item, fails forward until all items are checked
    const addCl = await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/checklist`, {
      bearer: mgr.token,
      body: { title: 'Verify warranty terms' },
    });
    assert.equal(addCl.status, 200);
    assert.equal(addCl.json.checklistTotal, 3);

    const incompleteFwd = await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/approval`, {
      bearer: mgr.token,
      body: { action: 'manager_approve' },
    });
    assert.equal(incompleteFwd.status, 400);

    // 5. Manager checks all 3 items and forwards to Director
    for (const item of addCl.json.items) {
      const ck = await reqJson(base, 'PUT', `/api/v1/tasks/${taskId}/checklist/${item.id}`, {
        bearer: mgr.token,
        body: { done: true },
      });
      assert.equal(ck.status, 200);
    }

    const mgrFwd = await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/approval`, {
      bearer: mgr.token,
      body: { action: 'manager_approve', directorId, note: 'All 3 quotes verified' },
    });
    assert.equal(mgrFwd.status, 200, mgrFwd.text);
    assert.equal(mgrFwd.json.approvalStage, 'director_review');
    assert.equal(mgrFwd.json.managerApprovedBy, mgr.id);
    assert.equal(mgrFwd.json.checklistDone, 3);

    // Non-manager employee cannot tamper checklist once sent to Director
    assert.equal((await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/checklist`, {
      bearer: emp.token,
      body: { title: 'Tamper item' },
    })).status, 403);

    // 6. Manager cannot perform Director final approval
    assert.equal((await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/approval`, {
      bearer: mgr.token,
      body: { action: 'director_approve' },
    })).status, 403);

    // 7. Director rejects for revision with required note -> Author resubmits -> Manager forwards -> Director approves!
    const rejectEmpty = await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/approval`, {
      bearer: dirToken,
      body: { action: 'reject', note: '' },
    });
    assert.equal(rejectEmpty.status, 400);

    const rejectOk = await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/approval`, {
      bearer: dirToken,
      body: { action: 'reject', note: 'Attach tax invoice' },
    });
    assert.equal(rejectOk.status, 200);
    assert.equal(rejectOk.json.approvalStage, 'rejected');

    const resubmit = await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/approval`, {
      bearer: emp.token,
      body: { action: 'submit_manager', managerId: mgr.id },
    });
    assert.equal(resubmit.status, 200);
    assert.equal(resubmit.json.approvalStage, 'manager_review');

    const mgrFwd2 = await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/approval`, {
      bearer: mgr.token,
      body: { action: 'manager_approve', directorId },
    });
    assert.equal(mgrFwd2.status, 200);

    const dirApprove = await reqJson(base, 'POST', `/api/v1/tasks/${taskId}/approval`, {
      bearer: dirToken,
      body: { action: 'director_approve', note: 'Approved for payment', markDone: true },
    });
    assert.equal(dirApprove.status, 200, dirApprove.text);
    assert.equal(dirApprove.json.approvalStage, 'approved');
    assert.equal(dirApprove.json.status, 'done');
    assert.equal(dirApprove.json.directorApprovedBy, directorId);

    // Notifications were delivered to Manager and Employee along the workflow
    const empNotifs = await reqJson(base, 'GET', '/api/v1/notifications', { bearer: emp.token });
    assert.equal(empNotifs.status, 200);
    assert.ok(empNotifs.json.notifications.some(n => n.taskId === taskId && n.title.includes('Утверждено директором')));

    // H09: Archived task cannot be reopened via PUT /api/v1/tasks/:id by employee, while manager/owner can reopen
    const deniedPutReopen = await reqJson(base, 'PUT', `/api/v1/tasks/${taskId}`, {
      bearer: emp.token,
      body: { status: 'progress' },
    });
    assert.equal(deniedPutReopen.status, 403);
    assert.ok(app.db.get("SELECT id FROM audit_logs WHERE action = 'task.reopen_denied' AND target_id = ?", taskId));

    const okMgrPutReopen = await reqJson(base, 'PUT', `/api/v1/tasks/${taskId}`, {
      bearer: mgr.token,
      body: { status: 'todo' },
    });
    assert.equal(okMgrPutReopen.status, 200, okMgrPutReopen.text);
    assert.equal(okMgrPutReopen.json.status, 'todo');
    assert.equal(okMgrPutReopen.json.approvalStage, 'none');

    // Legacy 009 DB resilience: /api/state and task creation keep working without HTTP 500 if 010 DDL hasn't run yet
    app.db.run('DROP TABLE task_checklist_items');
    for (const fk of app.db.all(
      "SELECT CONSTRAINT_NAME AS c FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tasks' AND REFERENCED_TABLE_NAME IS NOT NULL AND COLUMN_NAME IN ('manager_id', 'director_id', 'manager_approved_by', 'director_approved_by')"
    )) {
      app.db.run(`ALTER TABLE tasks DROP FOREIGN KEY ${fk.c}`);
    }
    app.db.run('DROP INDEX idx_tasks_approval_stage ON tasks');
    for (const col of [
      'workflow_type', 'approval_stage', 'manager_id', 'director_id',
      'manager_approved_by', 'manager_approved_at', 'director_approved_by',
      'director_approved_at', 'approval_note', 'checklist_total', 'checklist_done',
    ]) {
      app.db.run(`ALTER TABLE tasks DROP COLUMN ${col}`);
    }

    const stateDir009 = await reqJson(base, 'GET', '/api/v1/state', { bearer: dirToken });
    assert.equal(stateDir009.status, 200, stateDir009.text);
    assert.equal(stateDir009.json.tasks.length, 1);
    assert.equal(stateDir009.json.tasks[0].approvalStage, 'none');

    const stateEmp009 = await reqJson(base, 'GET', '/api/v1/state', { bearer: emp.token });
    assert.equal(stateEmp009.status, 200, stateEmp009.text);
    assert.equal(stateEmp009.json.tasks.length, 1);

    const legacyCreate = await reqJson(base, 'POST', '/api/v1/tasks', {
      bearer: emp.token,
      body: { projectId: projId, title: 'Legacy schema task', assigneeId: emp.id },
    });
    assert.equal(legacyCreate.status, 200, legacyCreate.text);
    assert.equal(legacyCreate.json.approvalStage, 'none');

    const clFallback = await reqJson(base, 'GET', `/api/v1/tasks/${legacyCreate.json.id}/checklist`, { bearer: emp.token });
    assert.equal(clFallback.status, 200, clFallback.text);
    assert.deepEqual(clFallback.json.items, []);

    const apOutdated = await reqJson(base, 'POST', `/api/v1/tasks/${legacyCreate.json.id}/approval`, {
      bearer: emp.token,
      body: { action: 'submit_manager', managerId: mgr.id },
    });
    assert.equal(apOutdated.status, 503);
    assert.equal(apOutdated.json.code, 'WORKSPACE_SCHEMA_OUTDATED');
  } finally {
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
