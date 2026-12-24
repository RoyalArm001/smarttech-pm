import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { diagnoseTaskWorkflowIntegrityLocal } from '../../src/diagnostics/diagnostics.mjs';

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

async function uploadDirectFile(baseUrl, bearer, { taskId, projectId, name, content }) {
  const res = await fetch(`${baseUrl}/api/v1/files/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'X-Requested-With': 'fetch',
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(name),
      'X-Project-Id': String(projectId),
      'X-Task-Id': String(taskId),
    },
    body: Buffer.from(content, 'utf8'),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, text, json };
}

test('Intelligent task workflow v2.1.5: auto-start, independent progress, idempotent submit, revision loop, ID grouping, tags & RBAC', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-wf215-'));
  const mysql = createTestMysqlDb('wf215');
  const app = createApp({
    NODE_ENV: 'test',
    ...mysql.env,
    SMARTTECH_DATA_DIR: dir,
    ADMIN_EMAIL: 'admin@st.am',
    ADMIN_PASSWORD: 'AdminPassword!2026',
    PORT: '0',
  });
  t.after(async () => {
    await app.stop();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const addr = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  const adminLogin = await reqJson(base, 'POST', '/api/v1/login', {
    body: { email: 'admin@st.am', password: 'AdminPassword!2026', clientType: 'mobile' },
  });
  assert.equal(adminLogin.status, 200);
  const adminTok = adminLogin.json.accessToken;

  const mkUser = async (name, email, access) => {
    const r = await reqJson(base, 'POST', '/api/v1/users', {
      bearer: adminTok,
      body: { name, title: access, email, access },
    });
    assert.equal(r.status, 200, r.text);
    setTestUserPassword(app.db, r.json.id, 'StrongUserPass!2026');
    const lg = await reqJson(base, 'POST', '/api/v1/login', {
      body: { email, password: 'StrongUserPass!2026', clientType: 'mobile' },
    });
    assert.equal(lg.status, 200, lg.text);
    return { id: r.json.id, token: lg.json.accessToken, name };
  };

  const creator = await mkUser('Creator Manager', 'creator@st.am', 'manager');
  const reviewer = await mkUser('Dedicated Reviewer', 'reviewer@st.am', 'manager');
  // Deliberately share the exact same name for empA and empB to verify grouping strictly by employee ID!
  const empA = await mkUser('Armen Petrosyan', 'armen.a@st.am', 'employee');
  const empB = await mkUser('Armen Petrosyan', 'armen.b@st.am', 'employee');
  const observer = await mkUser('Observer Anna', 'obs@st.am', 'employee');
  const outsider = await mkUser('Outsider Bob', 'out@st.am', 'employee');

  // Create project owned by creator
  const projRes = await reqJson(base, 'POST', '/api/projects', {
    bearer: adminTok,
    body: { name: 'Solar Rollout', client: 'ACME', ownerId: creator.id, memberIds: [creator.id, reviewer.id, empA.id, empB.id, observer.id] },
  });
  assert.equal(projRes.status, 200, projRes.text);
  const projectId = projRes.json.id;

  // Create task assigned to empA + coassignee empB + watcher observer + explicit reviewer
  const taskRes = await reqJson(base, 'POST', '/api/tasks', {
    bearer: creator.token,
    body: {
      projectId,
      title: 'Prepare technical proposal',
      description: 'Gather supplier specs',
      instructions: 'Attach PDF and summary notes',
      priority: 'high',
      due: '2026-12-30T17:30',
      assigneeId: empA.id,
      reviewerId: reviewer.id,
      coassignees: [empB.id],
      watchers: [observer.id],
    },
  });
  assert.equal(taskRes.status, 200, taskRes.text);
  const taskId = taskRes.json.id;
  assert.equal(taskRes.json.workflowStatus, 'assigned');
  assert.equal(taskRes.json.instructions, 'Attach PDF and summary notes');
  assert.equal(taskRes.json.reviewerId, reviewer.id);

  // 1. Background state load & creator/admin/reviewer/observer opens MUST NOT transition to in_progress
  for (const [label, tok] of [['creator', creator.token], ['admin', adminTok], ['reviewer', reviewer.token], ['observer', observer.token]]) {
    const o = await reqJson(base, 'POST', `/api/tasks/${taskId}/open`, { bearer: tok, body: {} });
    assert.equal(o.status, 200, `${label}: ${o.text}`);
    assert.equal(o.json.transitioned, false, `${label} open must NOT auto-start task`);
  }
  const bgState = await reqJson(base, 'GET', '/api/state', { bearer: empA.token });
  assert.equal(bgState.status, 200);
  assert.equal(bgState.json.tasks.find(x => x.id === taskId).workflowStatus, 'assigned');

  const preOpenWs = await reqJson(base, 'GET', `/api/tasks/${taskId}/workspace`, { bearer: empA.token });
  assert.equal(preOpenWs.status, 200);
  assert.equal(preOpenWs.json.myProgress.status, 'not_started');
  assert.equal(preOpenWs.json.progressSummary.totalResponsible, 2, 'observer MUST NOT be counted in execution progress');
  assert.equal(preOpenWs.json.participants.observers.length, 1);

  // Outsider denied
  assert.equal((await reqJson(base, 'GET', `/api/tasks/${taskId}/workspace`, { bearer: outsider.token })).status, 403);
  // Observer denied from start/draft/submit/review
  assert.equal((await reqJson(base, 'POST', `/api/tasks/${taskId}/start`, { bearer: observer.token, body: {} })).status, 403);
  assert.equal((await reqJson(base, 'PUT', `/api/tasks/${taskId}/draft`, { bearer: observer.token, body: { draftNote: 'nope' } })).status, 403);
  assert.equal((await reqJson(base, 'POST', `/api/tasks/${taskId}/submit`, { bearer: observer.token, body: { note: 'nope' } })).status, 403);
  assert.equal((await reqJson(base, 'POST', `/api/tasks/${taskId}/review`, { bearer: observer.token, body: { action: 'accept', targetUserId: empA.id } })).status, 403);

  // 2. Explicit intentional open by responsible employee A auto-starts ONLY A
  const openA = await reqJson(base, 'POST', `/api/tasks/${taskId}/open`, { bearer: empA.token, body: {} });
  assert.equal(openA.status, 200, openA.text);
  assert.equal(openA.json.transitioned, true);
  assert.equal(openA.json.task.workflowStatus, 'in_progress');
  assert.ok(openA.json.task.startedAt);

  // Opening again must be idempotent (transitioned=false)
  const openA2 = await reqJson(base, 'POST', `/api/tasks/${taskId}/open`, { bearer: empA.token, body: {} });
  assert.equal(openA2.status, 200);
  assert.equal(openA2.json.transitioned, false);

  const wsAfterOpenA = await reqJson(base, 'GET', `/api/tasks/${taskId}/workspace`, { bearer: creator.token });
  assert.equal(wsAfterOpenA.status, 200);
  const pA0 = wsAfterOpenA.json.participants.responsible.find(r => r.userId === empA.id);
  const pB0 = wsAfterOpenA.json.participants.responsible.find(r => r.userId === empB.id);
  assert.equal(pA0.status, 'in_progress');
  assert.equal(pB0.status, 'not_started', 'Employee B must remain not_started when A opens task');
  assert.ok(wsAfterOpenA.json.activity.some(a => a.action === 'lifecycle_auto_started'));

  // 3. Employee A saves draft & submits with 0 files + idempotencyKey
  const drA = await reqJson(base, 'PUT', `/api/tasks/${taskId}/draft`, {
    bearer: empA.token,
    body: { draftNote: 'Initial research draft' },
  });
  assert.equal(drA.status, 200);

  const subKey = 'idem-empA-sub-1';
  const subA1 = await reqJson(base, 'POST', `/api/tasks/${taskId}/submit`, {
    bearer: empA.token,
    body: { note: 'Completed supplier pricing check (no files needed yet)', idempotencyKey: subKey },
  });
  assert.equal(subA1.status, 200, subA1.text);
  assert.equal(subA1.json.alreadySubmitted, false);
  const sub1Id = subA1.json.submissionId;
  assert.ok(sub1Id > 0);
  assert.notEqual(subA1.json.workspace.task.workflowStatus, 'completed', 'Single submission must NOT complete task');
  assert.equal(subA1.json.workspace.participants.responsible.find(r => r.userId === empB.id).status, 'not_started');

  // Duplicate retry with same idempotencyKey returns alreadySubmitted=true
  const subA1Dup = await reqJson(base, 'POST', `/api/tasks/${taskId}/submit`, {
    bearer: empA.token,
    body: { note: 'Completed supplier pricing check (no files needed yet)', idempotencyKey: subKey },
  });
  assert.equal(subA1Dup.status, 200);
  assert.equal(subA1Dup.json.alreadySubmitted, true);
  assert.equal(subA1Dup.json.submissionId, sub1Id);

  // Notification deep link check for reviewer
  const revNotifs = app.db.all('SELECT target_url FROM notifications WHERE user_id = ? ORDER BY id DESC', reviewer.id);
  assert.ok(revNotifs.some(n => String(n.target_url || '').includes(`/#task/${taskId}?submission=${sub1Id}`)), `expected deep link in ${JSON.stringify(revNotifs)}`);

  // 4. Reviewer requests revision (empty note MUST fail with 400)
  const badRev = await reqJson(base, 'POST', `/api/tasks/${taskId}/review`, {
    bearer: reviewer.token,
    body: { action: 'request_revision', targetUserId: empA.id, note: '' },
  });
  assert.equal(badRev.status, 400);

  const reqRev = await reqJson(base, 'POST', `/api/tasks/${taskId}/review`, {
    bearer: reviewer.token,
    body: { action: 'request_revision', targetUserId: empA.id, submissionId: sub1Id, note: 'Please attach the solar datasheet PDF' },
  });
  assert.equal(reqRev.status, 200, reqRev.text);
  assert.equal(reqRev.json.workspace.participants.responsible.find(r => r.userId === empA.id).status, 'revision_required');
  assert.equal(reqRev.json.workspace.participants.responsible.find(r => r.userId === empA.id).revisionCount, 1);

  // 5. Same-name employees A and B upload files -> grouped strictly by employee ID!
  const upA = await uploadDirectFile(base, empA.token, { taskId, projectId, name: 'spec-a.txt', content: 'Solar Spec A' });
  const upB = await uploadDirectFile(base, empB.token, { taskId, projectId, name: 'spec-b.txt', content: 'Solar Spec B' });
  assert.equal(upA.status, 200, upA.text);
  assert.equal(upB.status, 200, upB.text);
  const fileCountBefore = Number(app.db.get('SELECT COUNT(*) AS n FROM files WHERE task_id = ?', taskId).n);
  assert.equal(fileCountBefore, 2);

  // Employee A adds metadata + predefined & custom tags; outsider/observer denied
  const metaDenied = await reqJson(base, 'PUT', `/api/tasks/${taskId}/attachments/meta`, {
    bearer: observer.token,
    body: { sourceType: 'direct', fileId: upA.json.id, title: 'Hack' },
  });
  assert.equal(metaDenied.status, 403);

  const metaRes = await reqJson(base, 'PUT', `/api/tasks/${taskId}/attachments/meta`, {
    bearer: empA.token,
    body: {
      sourceType: 'direct',
      fileId: upA.json.id,
      title: 'Datasheet Rev 2',
      description: 'Updated inverter datasheet',
      comment: 'Verified warranty clause',
      category: 'result',
      tags: ['research', 'solar-spec'],
    },
  });
  assert.equal(metaRes.status, 200, metaRes.text);
  assert.equal(metaRes.json.workspace.attachments.groups.length, 2, 'Two employees with identical names MUST produce 2 separate ID-keyed groups');
  const groupIds = metaRes.json.workspace.attachments.groups.map(g => g.userId).sort((x, y) => x - y);
  assert.deepEqual(groupIds, [empA.id, empB.id].sort((x, y) => x - y));

  // Filter attachments by custom tag, predefined tag, and uploaderId
  const fCustom = await reqJson(base, 'GET', `/api/tasks/${taskId}/workspace?attTag=solar-spec`, { bearer: reviewer.token });
  assert.equal(fCustom.json.attachments.filteredCount, 1);
  assert.equal(fCustom.json.attachments.items[0].meta.title, 'Datasheet Rev 2');

  const fUpB = await reqJson(base, 'GET', `/api/tasks/${taskId}/workspace?attUploaderId=${empB.id}`, { bearer: reviewer.token });
  assert.equal(fUpB.json.attachments.filteredCount, 1);
  assert.equal(fUpB.json.attachments.items[0].name, 'spec-b.txt');

  // 6. Resubmit by A with fileId (must NOT duplicate file row!) & submit by B
  const subA2 = await reqJson(base, 'POST', `/api/tasks/${taskId}/submit`, {
    bearer: empA.token,
    body: { note: 'Attached revised datasheet', fileIds: [upA.json.id], idempotencyKey: 'idem-empA-sub-2' },
  });
  assert.equal(subA2.status, 200, subA2.text);
  assert.equal(Number(app.db.get('SELECT COUNT(*) AS n FROM files WHERE task_id = ?', taskId).n), fileCountBefore, 'Submitting must NOT duplicate files');
  assert.equal(subA2.json.workspace.submissions.length, 2, 'Prior submission must remain preserved immutably');
  assert.ok(subA2.json.workspace.submissions.some(s => s.id === sub1Id && s.status === 'revision_required'));

  const subB = await reqJson(base, 'POST', `/api/tasks/${taskId}/submit`, {
    bearer: empB.token,
    body: { note: 'Employee B finished part 2', fileIds: [upB.json.id], idempotencyKey: 'idem-empB-sub-1' },
  });
  assert.equal(subB.status, 200, subB.text);
  assert.equal(subB.json.workspace.task.workflowStatus, 'submitted');

  // 7. Accept both -> task moves to under_review (never auto-completes)
  const accA = await reqJson(base, 'POST', `/api/tasks/${taskId}/review`, {
    bearer: reviewer.token,
    body: { action: 'accept', targetUserId: empA.id, note: 'Looks solid' },
  });
  assert.equal(accA.status, 200);
  const accB = await reqJson(base, 'POST', `/api/tasks/${taskId}/review`, {
    bearer: reviewer.token,
    body: { action: 'accept', targetUserId: empB.id, note: 'Approved' },
  });
  assert.equal(accB.status, 200);
  assert.equal(accB.json.workspace.task.workflowStatus, 'under_review');
  assert.notEqual(accB.json.workspace.task.status, 'done');

  // 8. Participant update: demoting coassignee empB to watcher removes them from progress tracking
  const partRes = await reqJson(base, 'PUT', `/api/tasks/${taskId}/participants`, {
    bearer: creator.token,
    body: { coassignees: [], watchers: [observer.id, empB.id] },
  });
  assert.equal(partRes.status, 200, partRes.text);
  assert.equal(partRes.json.workspace.progressSummary.totalResponsible, 1);
  assert.equal(partRes.json.workspace.participants.observers.length, 2);

  // 9. Diagnostics check: healthy first, then detects corruption
  const diagOk = diagnoseTaskWorkflowIntegrityLocal(app.db);
  assert.equal(diagOk.status, 'healthy', JSON.stringify(diagOk));

  app.db.run(
    "INSERT INTO task_participant_progress (task_id, user_id, role, status, updated_at) VALUES (?, ?, 'coassignee', 'not_started', '2026-12-24 00:00:00')",
    taskId, observer.id
  );
  const diagBad = diagnoseTaskWorkflowIntegrityLocal(app.db);
  assert.notEqual(diagBad.status, 'healthy');
  assert.ok(diagBad.issues.some(i => i.code === 'TASK_OBSERVER_IN_PROGRESS'));
  app.db.run('DELETE FROM task_participant_progress WHERE task_id = ? AND user_id = ?', taskId, observer.id);

  // 10. Explicit Complete & Archive
  const doneRes = await reqJson(base, 'POST', `/api/tasks/${taskId}/complete`, { bearer: creator.token, body: {} });
  assert.equal(doneRes.status, 200, doneRes.text);
  assert.equal(doneRes.json.task.status, 'done');
  assert.equal(doneRes.json.task.workflowStatus, 'completed');

  const archRes = await reqJson(base, 'POST', `/api/tasks/${taskId}/archive`, { bearer: creator.token, body: { note: 'Closed Q4' } });
  assert.equal(archRes.status, 200, archRes.text);
  assert.equal(archRes.json.task.workflowStatus, 'archived');
  assert.ok(archRes.json.task.archivedAt);
});
