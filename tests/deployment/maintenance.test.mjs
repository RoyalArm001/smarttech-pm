import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createTestMysqlDb } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { openOperations, enqueue } from '../../lib/operations.mjs';
import { maintenanceStatus, admitRequest, drainRequests } from '../../lib/maintenance.mjs';

test('maintenance closes immediately after completion, waits for running jobs, and exposes no raw logs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-maint-state-'));
  const db = openOperations(dir);
  try {
    assert.equal(maintenanceStatus(db).active, false);
    const id = enqueue(db, 'install', 'private actor');
    db.prepare("UPDATE jobs SET created='2026-12-10 12:00:00',state='done',finished='2026-12-10 12:00:10',step='secret /private/path' WHERE id=?").run(id);
    assert.equal(maintenanceStatus(db, Date.parse('2026-12-10T12:00:30Z')).active, false);
    assert.equal(maintenanceStatus(db, Date.parse('2026-12-10T12:01:01Z')).active, false);
    db.prepare("UPDATE jobs SET state='running',progress=72 WHERE id=?").run(id);
    const running = maintenanceStatus(db, Date.parse('2026-12-10T14:00:00Z'));
    assert.equal(running.active, true, 'never reopen while installation still runs');
    assert.equal(running.phase, 'backup');
    db.prepare("UPDATE jobs SET state='running',progress=80 WHERE id=?").run(id);
    assert.equal(maintenanceStatus(db, Date.parse('2026-12-10T14:00:00Z')).phase, 'migrating');
    assert.doesNotMatch(JSON.stringify(running), /secret|private/);
    db.prepare("UPDATE jobs SET state='failed' WHERE id=?").run(id);
    assert.equal(maintenanceStatus(db, Date.parse('2026-12-10T14:00:00Z')).active, false);
    assert.equal(maintenanceStatus(db).phase, 'failed');
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('workers drain already admitted requests and refuse to proceed if a request stays busy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-maint-drain-'));
  const db = openOperations(dir);
  let lease;
  try {
    lease = admitRequest(dir);
    assert.equal(lease.status.active, false);
    const id = enqueue(db, 'install', 'test');
    const qLease = admitRequest(dir);
    assert.equal(qLease.status.active, false, 'queued install does not interrupt live traffic before cutover');
    qLease.release();
    db.prepare("UPDATE jobs SET state='running',progress=50 WHERE id=?").run(id);
    const sLease = admitRequest(dir);
    assert.equal(sLease.status.active, false, 'build/staging progress < 70 keeps live app operational');
    sLease.release();
    db.prepare("UPDATE jobs SET state='running',progress=72 WHERE id=?").run(id);
    assert.equal(admitRequest(dir).status.active, true, 'cutover/migration phase blocks new workspace requests');
    await assert.rejects(drainRequests(db, { noticeMs: 0, timeoutMs: 0 }), /active requests/);
    lease.release(); lease = null;
    await drainRequests(db, { noticeMs: 0, timeoutMs: 100 });
  } finally { lease?.release(); db.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('HTTP maintenance blocks workspace writes during cutover while keeping staging live & PWA assets available', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-maint-http-'));
  const mysql = createTestMysqlDb('maint');
  const shared = path.join(root, 'shared');
  const app = createApp({ NODE_ENV: 'test', APP_ROOT: root, SHARED_DIR: shared, ...mysql.env,
    SMARTTECH_DATA_DIR: path.join(shared, 'data'), ADMIN_EMAIL: 'test@example.invalid', ADMIN_PASSWORD: 'MaintTest#2026!',
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'), AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'), BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
  t.after(() => mysql.drop());
  const db = openOperations(shared);
  try {
    const addr = await app.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${addr.port}`;
    const index = await fetch(base);
    assert.match(index.headers.get('cache-control'), /no-store/);
    const html = await index.text();
    assert.match(html, /app-build/);
    assert.match(html, /maintenance\.js\?v=[a-f0-9]+/);
    assert.match(html, /app\.css\?v=[a-f0-9]+/);
    const job = enqueue(db, 'install', 'test');
    db.prepare("UPDATE jobs SET state='running',progress=50 WHERE id=?").run(job);
    const duringBuild = await fetch(base + '/api/v1/tasks', { method: 'POST', body: '{}' });
    assert.equal(duringBuild.status, 401, 'staging/dependency/build phase keeps live API responsive');
    db.prepare("UPDATE jobs SET state='running',progress=72 WHERE id=?").run(job);
    const blocked = await fetch(base + '/api/v1/tasks', { method: 'POST', body: '{}' });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers.get('retry-after'), '2');
    assert.equal((await blocked.json()).code, 'UPDATE_IN_PROGRESS');
    const status = await (await fetch(base + '/api/v1/maintenance')).json();
    assert.equal(status.active, true);
    assert.equal(status.id, job);
    assert.equal((await fetch(base + '/api/v1/health')).status, 200);
    db.prepare("UPDATE jobs SET state='done',created=datetime('now','-2 minutes'),finished=datetime('now','-1 minute') WHERE id=?").run(job);
    assert.equal((await (await fetch(base + '/api/v1/maintenance')).json()).active, false);
    const unauth = await fetch(base + '/api/v1/tasks', { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401, 'normal authorization resumes');
  } finally { db.close(); await app.stop(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});
