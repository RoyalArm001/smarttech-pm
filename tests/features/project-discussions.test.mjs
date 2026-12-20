import '../helpers/isolated-env.mjs';
// v1.7.0: project suggestions & discussions — access control, statuses, history, task conversion, attachments,
// mentions and notifications (isolated temporary MySQL database only).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';

const SA_EMAIL = 'sa@st.am';
const SA_PW = 'SuperAdmin#2026!';
const PW = 'StrongPass#2026';

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-v170-disc-'));
  const mysql = createTestMysqlDb('pd');
  const env = {
    NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', SMARTTECH_DATA_DIR: dir,
    ...mysql.env, BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'), LOGS_DIR: path.join(dir, 'logs'),
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: SA_EMAIL, ADMIN_PASSWORD: SA_PW,
  };
  const app = createApp(env, { skipMigrationBackup: true });
  const addr = await app.start(0, '127.0.0.1');
  return {
    app, base: `http://127.0.0.1:${addr.port}`,
    async close() { await app.stop(); mysql.drop(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); },
  };
}

async function req(base, method, url, { body, raw, headers = {}, s } = {}) {
  const h = { 'X-Requested-With': 'fetch', ...headers };
  if (s?.cookies) h.Cookie = s.cookies;
  if (s?.csrf) h['X-CSRF-Token'] = s.csrf;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(base + url, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined), redirect: 'manual' });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, setCookie: res.headers.getSetCookie?.() || [], data };
}
const jar = setCookie => setCookie.map(c => c.split(';')[0]).filter(c => !/=$/.test(c)).join('; ');
async function login(base, email, password = PW) {
  const r = await req(base, 'POST', '/api/login', { body: { email, password, clientType: 'web' } });
  assert.equal(r.status, 200, `login ${email}: ${JSON.stringify(r.data)}`);
  return { cookies: jar(r.setCookie), csrf: r.data?.csrfToken };
}

test('project suggestions & discussions: access, statuses, history, conversion, attachments, notifications', async () => {
  const ctx = await boot();
  try {
    const { base, app } = ctx;
    const sa = await login(base, SA_EMAIL, SA_PW);
    const users = {};
    for (const [key, access] of [['lead', 'manager'], ['member', 'employee'], ['peer', 'employee'], ['outsider', 'employee']]) {
      const r = await req(base, 'POST', '/api/users', { s: sa, body: { name: `User ${key}`, email: `${key}@st.am`, access } });
      assert.equal(r.status, 200, `create ${key}: ${JSON.stringify(r.data)}`);
      setTestUserPassword(app.db, r.data.id, PW);
      users[key] = r.data;
    }
    const proj = await req(base, 'POST', '/api/projects', {
      s: sa,
      body: { name: 'Discussed project', client: 'ACME', ownerId: users.lead.id, memberIds: [users.member.id, users.peer.id] },
    });
    assert.equal(proj.status, 200, JSON.stringify(proj.data));
    const pid = proj.data.id;
    const lead = await login(base, 'lead@st.am');
    const member = await login(base, 'member@st.am');
    const peer = await login(base, 'peer@st.am');
    const outsider = await login(base, 'outsider@st.am');

    // Outsiders can neither read nor write, and the denial is audited.
    assert.equal((await req(base, 'GET', `/api/projects/${pid}/discussions`, { s: outsider })).status, 403);
    assert.equal((await req(base, 'POST', `/api/projects/${pid}/discussions`, { s: outsider, body: { kind: 'suggestion', title: 'Nope', body: 'x' } })).status, 403);
    assert.ok(app.db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'discussion.access_denied'").n >= 2);

    // Validation: unknown fields, short title, mentioning someone without project access.
    assert.equal((await req(base, 'POST', `/api/projects/${pid}/discussions`, { s: member, body: { kind: 'suggestion', title: 'Idea', body: 'x', status: 'accepted' } })).status, 400);
    assert.equal((await req(base, 'POST', `/api/projects/${pid}/discussions`, { s: member, body: { kind: 'suggestion', title: 'ab', body: 'x' } })).status, 400);
    assert.equal((await req(base, 'POST', `/api/projects/${pid}/discussions`, { s: member, body: { kind: 'suggestion', title: 'Idea', body: 'x', mentionIds: [users.outsider.id] } })).status, 400);

    // A member uploads a file into the project and attaches it to a new suggestion that mentions a colleague.
    const up = await req(base, 'POST', '/api/files/upload', {
      s: member,
      raw: Buffer.from('plain text attachment for the suggestion\n'),
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'idea.txt', 'X-Project-Id': String(pid) },
    });
    assert.equal(up.status, 200, JSON.stringify(up.data));
    const fileId = up.data.id;
    const peerUp = await req(base, 'POST', '/api/files/upload', {
      s: peer, raw: Buffer.from('peer file\n'), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'peer.txt' },
    });
    assert.equal(peerUp.status, 200, JSON.stringify(peerUp.data));
    // Someone else's file cannot be attached (attaching would grant project members access to it).
    assert.equal((await req(base, 'POST', `/api/projects/${pid}/discussions`, { s: member, body: { kind: 'suggestion', title: 'Idea', body: 'x', fileIds: [peerUp.data.id] } })).status, 400);
    // Before it is attached, the outsider and the peer cannot download the member's file.
    assert.notEqual((await req(base, 'GET', `/api/files/${fileId}/download`, { s: peer })).status, 200);

    const created = await req(base, 'POST', `/api/projects/${pid}/discussions`, {
      s: member,
      body: { kind: 'suggestion', title: 'Automate weekly report', body: 'Let @User peer review the template.', mentionIds: [users.peer.id], fileIds: [fileId] },
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const did = created.data.id;

    // Attached files are readable by project participants only.
    const dl = await req(base, 'GET', `/api/files/${fileId}/download`, { s: peer });
    assert.equal(dl.status, 200);
    assert.equal(dl.data.toString(), 'plain text attachment for the suggestion\n');
    assert.notEqual((await req(base, 'GET', `/api/files/${fileId}/download`, { s: outsider })).status, 200);
    assert.equal((await req(base, 'GET', `/api/discussions/${did}`, { s: outsider })).status, 403);

    // Notifications: the mentioned colleague gets a mention, the project lead a "new suggestion".
    assert.equal(app.db.get("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND type = 'discussion_mention' AND project_id = ?", users.peer.id, pid).n, 1);
    assert.equal(app.db.get("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND type = 'discussion_new'", users.lead.id).n, 1);

    // Replies with attachments; the author is notified.
    const reply = await req(base, 'POST', `/api/discussions/${did}/replies`, { s: peer, body: { body: 'Good idea', fileIds: [peerUp.data.id] } });
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
    assert.equal(app.db.get("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND type = 'discussion_reply'", users.member.id).n, 1);

    // Only the lead (or an admin) manages statuses; conversion requires "accepted".
    assert.equal((await req(base, 'PUT', `/api/discussions/${did}/status`, { s: member, body: { status: 'accepted' } })).status, 403);
    assert.equal((await req(base, 'PUT', `/api/discussions/${did}/status`, { s: lead, body: { status: 'open' } })).status, 400);
    assert.equal((await req(base, 'POST', `/api/discussions/${did}/convert`, { s: lead, body: {} })).status, 409);
    assert.equal((await req(base, 'PUT', `/api/discussions/${did}/status`, { s: lead, body: { status: 'under_review' } })).status, 200);
    assert.equal((await req(base, 'PUT', `/api/discussions/${did}/status`, { s: lead, body: { status: 'accepted', note: 'Approved for Q1' } })).status, 200);
    assert.equal((await req(base, 'POST', `/api/discussions/${did}/convert`, { s: member, body: {} })).status, 403);
    assert.equal((await req(base, 'POST', `/api/discussions/${did}/convert`, { s: lead, body: { assigneeId: users.outsider.id } })).status, 400);
    const conv = await req(base, 'POST', `/api/discussions/${did}/convert`, { s: lead, body: { priority: 'high', assigneeId: users.member.id, due: '2026-12-31' } });
    assert.equal(conv.status, 200, JSON.stringify(conv.data));
    const task = app.db.get('SELECT project_id AS projectId, title, priority, assignee_id AS assigneeId, created_by AS createdBy FROM tasks WHERE id = ?', conv.data.taskId);
    assert.deepEqual({ ...task }, { projectId: pid, title: 'Automate weekly report', priority: 'high', assigneeId: users.member.id, createdBy: users.lead.id });
    assert.equal((await req(base, 'POST', `/api/discussions/${did}/convert`, { s: lead, body: {} })).status, 409);
    assert.ok(app.db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'suggestion.convert_to_task'").n >= 1);

    // Full history is kept and visible to participants.
    const detail = await req(base, 'GET', `/api/discussions/${did}`, { s: peer });
    assert.equal(detail.status, 200);
    assert.equal(detail.data.discussion.status, 'accepted');
    assert.equal(detail.data.discussion.convertedTaskId, conv.data.taskId);
    assert.deepEqual(detail.data.discussion.mentionIds, [users.peer.id]);
    assert.equal(detail.data.replies.length, 1);
    assert.equal(detail.data.attachments.length, 2);
    assert.deepEqual(detail.data.events.map(e => e.event), ['created', 'status', 'status', 'converted']);
    assert.equal(detail.data.events[2].note, 'Approved for Q1');
    assert.equal(detail.data.canManage, false);

    // List, filters and counters.
    const list = await req(base, 'GET', `/api/projects/${pid}/discussions?kind=suggestion&status=accepted`, { s: lead });
    assert.equal(list.status, 200);
    assert.equal(list.data.discussions.length, 1);
    assert.equal(list.data.discussions[0].replyCount, 1);
    assert.equal(list.data.discussions[0].attachmentCount, 2);
    assert.equal(list.data.canManage, true);
    assert.equal(list.data.counts.accepted, 1);
    assert.equal((await req(base, 'GET', `/api/projects/${pid}/discussions?status=bogus`, { s: lead })).status, 400);

    // Discussions: closed topics accept no replies until reopened.
    const topic = await req(base, 'POST', `/api/projects/${pid}/discussions`, { s: peer, body: { kind: 'discussion', title: 'Release planning', body: 'When do we ship?' } });
    assert.equal(topic.status, 200);
    assert.equal((await req(base, 'PUT', `/api/discussions/${topic.data.id}/status`, { s: lead, body: { status: 'accepted' } })).status, 400);
    assert.equal((await req(base, 'PUT', `/api/discussions/${topic.data.id}/status`, { s: lead, body: { status: 'closed' } })).status, 200);
    assert.equal((await req(base, 'POST', `/api/discussions/${topic.data.id}/replies`, { s: member, body: { body: 'late' } })).status, 409);
    assert.equal((await req(base, 'POST', `/api/discussions/${topic.data.id}/convert`, { s: lead, body: {} })).status, 400);
    assert.equal((await req(base, 'PUT', `/api/discussions/${topic.data.id}/status`, { s: sa, body: { status: 'open' } })).status, 200);
    assert.equal((await req(base, 'POST', `/api/discussions/${topic.data.id}/replies`, { s: member, body: { body: 'Next week' } })).status, 200);

    // The schema ledger records v013.
    assert.ok(app.db.get("SELECT version FROM schema_migrations WHERE version = '013'"));

    // M06: File attached to an inaccessible project's discussion AND an accessible project's discussion
    // must remain downloadable for members of the second project (no LIMIT 1 project check bug).
    const secretProj = await req(base, 'POST', '/api/projects', {
      s: sa,
      body: { name: 'Secret First Project', client: 'Internal', ownerId: users.lead.id, memberIds: [] },
    });
    assert.equal(secretProj.status, 200);
    const sharedFileRes = await req(base, 'POST', '/api/files/upload', {
      s: member,
      raw: Buffer.from('Multi-project shared specification\n', 'utf8'),
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'multi-project-spec.txt', 'X-Project-Id': String(pid) },
    });
    assert.equal(sharedFileRes.status, 200, JSON.stringify(sharedFileRes.data));
    const sharedFileId = sharedFileRes.data.id;
    // Link the file first to secretProj (where peer has NO access), then peer's access to pid must still permit download.
    const dSecret = await req(base, 'POST', `/api/projects/${secretProj.data.id}/discussions`, {
      s: sa,
      body: { kind: 'discussion', title: 'Hidden topic', body: 'Private' },
    });
    assert.equal(dSecret.status, 200);
    // Attach directly as owner in secretProj via discussion_attachments and accessible project pid
    app.db.run(
      'INSERT INTO project_discussion_attachments (discussion_id, file_id, added_by, created_at) VALUES (?, ?, ?, ?)',
      dSecret.data.id, sharedFileId, 1, new Date().toISOString().slice(0, 19).replace('T', ' ')
    );
    app.db.run(
      'INSERT INTO project_discussion_attachments (discussion_id, file_id, added_by, created_at) VALUES (?, ?, ?, ?)',
      did, sharedFileId, 1, new Date().toISOString().slice(0, 19).replace('T', ' ')
    );
    app.db.run('UPDATE files SET owner_id = ?, project_id = ? WHERE id = ?', users.lead.id, secretProj.data.id, sharedFileId);
    const dlPeer = await req(base, 'GET', `/api/files/${sharedFileId}/download`, { s: peer });
    assert.equal(dlPeer.status, 200, 'member of second linked project must access shared discussion file');

    // M08: Duplicate employee display names respect explicit selected user ID on discussions & task comments.
    const dupA = await req(base, 'POST', '/api/users', { s: sa, body: { name: 'Sergey Orlov', email: 'sorlov1@st.am', access: 'employee' } });
    const dupB = await req(base, 'POST', '/api/users', { s: sa, body: { name: 'Sergey Orlov', email: 'sorlov2@st.am', access: 'employee' } });
    assert.equal(dupA.status, 200);
    assert.equal(dupB.status, 200);
    setTestUserPassword(app.db, dupA.data.id, PW);
    setTestUserPassword(app.db, dupB.data.id, PW);
    const homProj = await req(base, 'POST', '/api/projects', {
      s: sa,
      body: { name: 'Homonym Project', client: 'ACME', ownerId: users.lead.id, memberIds: [users.member.id, users.peer.id, dupA.data.id, dupB.data.id] },
    });
    assert.equal(homProj.status, 200, JSON.stringify(homProj.data));
    const homPid = homProj.data.id;
    const dupDisc = await req(base, 'POST', `/api/projects/${homPid}/discussions`, {
      s: member,
      body: { kind: 'discussion', title: 'Homonym check', body: 'Привет @Sergey Orlov', mentionIds: [dupB.data.id] },
    });
    assert.equal(dupDisc.status, 200, JSON.stringify(dupDisc.data));
    const dupDiscDetail = await req(base, 'GET', `/api/discussions/${dupDisc.data.id}`, { s: member });
    assert.equal(dupDiscDetail.status, 200);
    assert.deepEqual(dupDiscDetail.data.discussion.mentionIds, [dupB.data.id], 'discussion must mention only explicitly chosen employee ID');

    const dupTask = await req(base, 'POST', '/api/tasks', {
      s: lead,
      body: { projectId: homPid, title: 'Task homonym', assigneeId: users.member.id },
    });
    assert.equal(dupTask.status, 200);
    const dupCmt = await req(base, 'POST', `/api/tasks/${dupTask.data.id}/comments`, {
      s: member,
      body: { body: '@Sergey Orlov посмотри', mentionIds: [dupB.data.id] },
    });
    assert.equal(dupCmt.status, 200, JSON.stringify(dupCmt.data));
    const notifDupA = app.db.all("SELECT id FROM notifications WHERE user_id = ? AND type = 'task_mention' AND task_id = ?", dupA.data.id, dupTask.data.id);
    const notifDupB = app.db.all("SELECT id FROM notifications WHERE user_id = ? AND type = 'task_mention' AND task_id = ?", dupB.data.id, dupTask.data.id);
    assert.equal(notifDupA.length, 0, 'duplicate-name non-selected user must not receive mention notification');
    assert.equal(notifDupB.length, 1, 'explicitly selected duplicate-name user must receive mention notification');
  } finally {
    await ctx.close();
  }
});
