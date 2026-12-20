import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { syncGitCheckout } from '../../lib/git.mjs';
import { createApp } from '../../src/core/app.mjs';
import { savedMysqlPasswordFor } from '../../src/db/mysql-db.mjs';
import { ensureSetupToken, verifySetupToken } from '../../src/routes/setup.mjs';

function cookieJar(prev, setCookies = []) {
  const map = new Map(String(prev || '').split(';').map(s => s.trim()).filter(Boolean).map(p => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));
  for (const raw of setCookies) {
    const kv = String(raw).split(';')[0].trim();
    const eq = kv.indexOf('=');
    if (eq > 0) map.set(kv.slice(0, eq), kv.slice(eq + 1));
  }
  return [...map.entries()].filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
}

async function startApp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-bugaudit-'));
  const mysql = createTestMysqlDb('bugaudit');
  const pw = 'SuperAdminAudit#2026!';
  const app = createApp({
    NODE_ENV: 'test',
    ...mysql.env,
    SHARED_DIR: dir,
    ADMIN_EMAIL: 'sa@audit.test',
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
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (session, method, url, body) => {
    const headers = { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' };
    if (session?.cookie) headers.Cookie = session.cookie;
    if (session?.csrf) headers['X-CSRF-Token'] = session.csrf;
    const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => null), headers: r.headers };
  };
  const login = async (email, password) => {
    const r = await call(null, 'POST', '/api/login', { email, password });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return { cookie: cookieJar('', r.headers.getSetCookie()), csrf: r.data.csrfToken, id: r.data.user.id };
  };
  const sa = await login('sa@audit.test', pw);
  const createUser = async (name, email, access) => {
    const password = `Audit-${access}-Pass#2026`;
    const r = await call(sa, 'POST', '/api/users', { name, email, access });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    setTestUserPassword(app.db, r.data.id, password);
    return { id: r.data.id, password };
  };
  return { app, call, login, sa, createUser };
}

test('work-log filters are applied before the 300-row limit', async t => {
  const { app, call, sa, createUser } = await startApp(t);
  const emp = await createUser('Worker', 'worker@audit.test', 'employee');
  const busy = (await call(sa, 'POST', '/api/projects', { name: 'Busy', client: 'A', memberIds: [emp.id] })).data;
  const old = (await call(sa, 'POST', '/api/projects', { name: 'Old', client: 'B', memberIds: [emp.id] })).data;
  app.db.tx(() => {
    for (let i = 0; i < 310; i++) {
      app.db.run('INSERT INTO work_logs (project_id, task_id, user_id, work_date, hours, description, billable) VALUES (?, NULL, ?, ?, 1, ?, 1)',
        busy.id, emp.id, '2026-12-01', `busy ${i}`);
    }
    app.db.run('INSERT INTO work_logs (project_id, task_id, user_id, work_date, hours, description, billable) VALUES (?, NULL, ?, ?, 2, ?, 1)',
      old.id, emp.id, '2025-01-15', 'old entry');
  });

  const byProject = await call(sa, 'GET', `/api/work-logs?projectId=${old.id}`);
  assert.equal(byProject.status, 200);
  assert.equal(byProject.data.length, 1, 'the older entry of the filtered project is returned');
  assert.equal(byProject.data[0].description, 'old entry');

  const unfiltered = await call(sa, 'GET', '/api/work-logs');
  assert.equal(unfiltered.data.length, 300, 'the unfiltered list keeps its limit');
  assert.ok(!unfiltered.data.some(r => r.projectId === old.id));

  const empSession = await (async () => {
    const r = await call(null, 'POST', '/api/login', { email: 'worker@audit.test', password: emp.password });
    return { cookie: cookieJar('', r.headers.getSetCookie()), csrf: r.data.csrfToken };
  })();
  const own = await call(empSession, 'GET', `/api/work-logs?projectId=${old.id}`);
  assert.equal(own.data.length, 1);
  assert.equal((await call(sa, 'GET', '/api/work-logs?projectId=abc')).status, 400);

  // Invalid paging values must not reach SQL as LIMIT NaN (was HTTP 500).
  for (const q of ['limit=abc', 'limit=0', 'limit=-5', 'limit=1e9', 'limit=2.7']) {
    const r = await call(sa, 'GET', `/api/notifications?${q}`);
    assert.equal(r.status, 200, q);
  }
  const tooMany = await call(sa, 'POST', '/api/notifications/read', { ids: Array.from({ length: 501 }, (_, i) => i + 1) });
  assert.equal(tooMany.status, 400);
});

test('HR cannot edit its own HR profile or manage Super Admin / own HR documents', async t => {
  const { call, login, sa, createUser } = await startApp(t);
  const hrUser = await createUser('HR', 'hr@audit.test', 'hr');
  const emp = await createUser('Emp', 'emp@audit.test', 'employee');
  const hr = await login('hr@audit.test', hrUser.password);

  const selfEdit = await call(hr, 'PUT', `/api/employees/${hrUser.id}`, { salary: '999999' });
  assert.equal(selfEdit.status, 403, 'HR may not raise its own salary');
  const empEdit = await call(hr, 'PUT', `/api/employees/${emp.id}`, { salary: '1200' });
  assert.equal(empEdit.status, 200);
  assert.equal(empEdit.data.salary, '1200');
  const saEditsHr = await call(sa, 'PUT', `/api/employees/${hrUser.id}`, { salary: '1500' });
  assert.equal(saEditsHr.status, 200, 'Super Admin still edits HR profiles');
  const ownContacts = await call(hr, 'PUT', '/api/employees/me', { phone: '+374 10 000000' });
  assert.equal(ownContacts.status, 200, 'own personal contacts stay self-service');

  const txt = Buffer.from('confidential').toString('base64');
  const upload = (session, scope, ownerUserId) => call(session, 'POST', '/api/documents', { filename: 'note.txt', dataBase64: txt, scope, ownerUserId });
  assert.equal((await upload(hr, 'employee_hr', sa.id)).status, 403, 'HR cannot file HR documents of the Super Admin');
  assert.equal((await upload(hr, 'employee_self', sa.id)).status, 403);
  assert.equal((await upload(hr, 'employee_hr', hrUser.id)).status, 403, 'HR cannot file its own HR documents');
  const ok = await upload(hr, 'employee_hr', emp.id);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));

  const saDoc = await upload(sa, 'employee_self', sa.id);
  assert.equal(saDoc.status, 200);
  assert.equal((await call(hr, 'DELETE', `/api/documents/${saDoc.data.id}`)).status, 403, 'HR cannot delete Super Admin documents');
  assert.equal((await call(hr, 'DELETE', `/api/documents/${ok.data.id}`)).status, 200);
});

test('document listing filters in SQL and keeps per-user access rules', async t => {
  const { call, login, sa, createUser } = await startApp(t);
  const a = await createUser('A', 'a@audit.test', 'employee');
  await createUser('B', 'b@audit.test', 'employee');
  const pa = (await call(sa, 'POST', '/api/projects', { name: 'PA', client: 'X', memberIds: [a.id] })).data;
  const pb = (await call(sa, 'POST', '/api/projects', { name: 'PB', client: 'Y' })).data;
  const txt = Buffer.from('doc').toString('base64');
  for (let i = 0; i < 5; i++) {
    assert.equal((await call(sa, 'POST', '/api/documents', { filename: `a${i}.txt`, dataBase64: txt, scope: 'project', projectId: pa.id })).status, 200);
    assert.equal((await call(sa, 'POST', '/api/documents', { filename: `b${i}.txt`, dataBase64: txt, scope: 'project', projectId: pb.id })).status, 200);
  }
  const sessA = await login('a@audit.test', a.password);
  const listA = await call(sessA, 'GET', '/api/documents');
  assert.equal(listA.status, 200);
  assert.equal(listA.data.length, 5);
  assert.ok(listA.data.every(d => d.projectId === pa.id));
  assert.equal((await call(sessA, 'GET', `/api/documents?projectId=${pb.id}`)).data.length, 0);
  assert.equal((await call(sa, 'GET', `/api/documents?projectId=${pb.id}`)).data.length, 5);
  assert.equal((await call(sa, 'GET', '/api/documents?projectId=x')).status, 400);
});

test('the stored MySQL password is only reused for the same server account', () => {
  const saved = { host: 'db.internal', port: 3306, user: 'pm', password: 'S3cret!' };
  assert.equal(savedMysqlPasswordFor({ host: 'DB.internal', port: '3306', user: 'pm' }, saved), 'S3cret!');
  assert.equal(savedMysqlPasswordFor({ host: 'attacker.example', port: 3306, user: 'pm' }, saved), '');
  assert.equal(savedMysqlPasswordFor({ host: 'db.internal', port: 3307, user: 'pm' }, saved), '');
  assert.equal(savedMysqlPasswordFor({ host: 'db.internal', port: 3306, user: 'root' }, saved), '');
  assert.equal(savedMysqlPasswordFor({ host: 'db.internal', port: 3306, user: 'pm' }, {}), '');
});

test('Git fast-forward sync rebuilds dist/public of a production checkout', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-gitbuild-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'CI', GIT_AUTHOR_EMAIL: 'ci@audit.test', GIT_COMMITTER_NAME: 'CI', GIT_COMMITTER_EMAIL: 'ci@audit.test', GIT_TERMINAL_PROMPT: '0' };
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' }).trim();
  const origin = path.join(home, 'origin.git');
  const upstream = path.join(home, 'upstream');
  const checkout = path.join(home, 'checkout');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  execFileSync('git', ['init', '-q', '-b', 'main', upstream], { env });
  fs.mkdirSync(path.join(upstream, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(upstream, 'public'), { recursive: true });
  // Minimal stand-in for scripts/build.mjs: copies public/ to dist/public/.
  fs.writeFileSync(path.join(upstream, 'scripts', 'build.mjs'),
    "import fs from 'node:fs';fs.cpSync(new URL('../public',import.meta.url),new URL('../dist/public',import.meta.url),{recursive:true});\n");
  fs.writeFileSync(path.join(upstream, 'public', 'app.js'), 'v1\n');
  fs.writeFileSync(path.join(upstream, '.gitignore'), 'dist/\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-q', '-m', 'v1');
  git(upstream, 'remote', 'add', 'origin', origin);
  git(upstream, 'push', '-q', 'origin', 'main');
  execFileSync('git', ['clone', '-q', origin, checkout], { env });
  execFileSync(process.execPath, [path.join(checkout, 'scripts', 'build.mjs')]);
  assert.equal(fs.readFileSync(path.join(checkout, 'dist', 'public', 'app.js'), 'utf8').trim(), 'v1');

  fs.writeFileSync(path.join(upstream, 'public', 'app.js'), 'v2\n');
  git(upstream, 'commit', '-q', '-am', 'v2');
  git(upstream, 'push', '-q', 'origin', 'main');

  return syncGitCheckout(checkout).then(result => {
    assert.equal(result.synced, true);
    assert.deepEqual(result.rebuild, { needed: true, ok: true });
    assert.equal(fs.readFileSync(path.join(checkout, 'dist', 'public', 'app.js'), 'utf8').trim(), 'v2', 'served frontend matches the new code');
    return syncGitCheckout(checkout);
  }).then(again => {
    assert.equal(again.rebuild.needed, false, 'no rebuild when nothing changed');
  });
});

test('Setup Token is never written to the log and legacy (possibly logged) tokens are rotated', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-setuptoken-'));
  let app;
  t.after(async () => { await app?.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tokenFile = path.join(dir, '.setup-token');
  const legacy = randomBytes(24).toString('base64url'); // v1.4.6 format, printed by v1.3.11-v1.4.6
  fs.writeFileSync(tokenFile, legacy + '\n');

  // Unit level: a legacy token is not accepted and is replaced.
  assert.equal(verifySetupToken({ dataRoot: dir, setupMode: true, setupLocked: false }, legacy), false);
  const fresh = ensureSetupToken({ dataRoot: dir, setupMode: true, setupLocked: false });
  assert.notEqual(fresh, legacy);
  assert.match(fresh, /^st2_[A-Za-z0-9_-]{32}$/);
  assert.equal(verifySetupToken({ dataRoot: dir, setupMode: true, setupLocked: false }, fresh), true);
  assert.equal(ensureSetupToken({ dataRoot: dir, setupMode: true, setupLocked: false }), fresh, 'a current token is stable across restarts');

  // App level, non-test mode (the mode that logs): boot in Setup Mode and capture every log line.
  fs.writeFileSync(tokenFile, legacy + '\n');
  const lines = [];
  const orig = { warn: console.warn, log: console.log, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.join(' '));
  try {
    app = createApp({ NODE_ENV: 'development', SMARTTECH_DATA_DIR: dir, ADMIN_EMAIL: 'sa@audit.test', ADMIN_PASSWORD: 'SuperAdminAudit#2026!', SMARTTECH_SETUP_MODE: '1', SMARTTECH_ALLOW_SETUP: '1' }, { allowSetupMode: true, skipMigrationBackup: true });
  } finally { Object.assign(console, orig); }
  assert.equal(app.cfg.setupMode, true);
  const active = fs.readFileSync(path.join(app.cfg.dataRoot, '.setup-token'), 'utf8').trim();
  assert.match(active, /^st2_/);
  const logged = lines.join('\n');
  assert.match(logged, /Setup Token/, 'the log still points to the token file');
  assert.ok(!logged.includes(active), 'the active token must not appear in logs');
  assert.ok(!logged.includes(legacy), 'the legacy token must not appear in logs');
  assert.equal(verifySetupToken(app.cfg, legacy), false, 'the exposed legacy token is invalidated');
});