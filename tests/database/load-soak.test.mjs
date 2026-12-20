import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../src/core/app.mjs';
import { verifyAuditLogChain } from '../../src/auth/audit-integrity.mjs';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';

function reqJson(baseUrl, pathname, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathname, baseUrl);
    const reqHeaders = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https', ...headers };
    let payload = null;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(u, { method, headers: reqHeaders }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('R45: concurrent MySQL + HTTP load/soak stability across reads, writes, notifications, and audit hashing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-soak-'));
  const mysql = createTestMysqlDb('soak');
  let app;
  t.after(async () => {
    await app?.stop().catch(() => {});
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const adminPass = 'SuperStrong#LoadSoak2026!';
  app = createApp({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    APP_URL: 'https://bebest.am',
    SMARTTECH_DATA_DIR: dir,
    ...mysql.env,
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: 'sa@bebest.am',
    ADMIN_PASSWORD: adminPass,
  }, { skipMigrationBackup: true });
  await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const saLogin = await reqJson(base, '/api/v1/login', {
    method: 'POST',
    body: { email: 'sa@bebest.am', password: adminPass, clientType: 'mobile' },
  });
  assert.equal(saLogin.status, 200, saLogin.text);
  const saAuth = { Authorization: `Bearer ${saLogin.json.accessToken}` };

  // Seed realistic dataset: 12 employees, 15 projects, 1000 tasks, co-assignees & comments
  const userTokens = [saAuth];
  const userIds = [];
  for (let i = 0; i < 12; i++) {
    const email = `load${i}@bebest.am`;
    const access = i < 3 ? 'manager' : 'employee';
    const uRes = await reqJson(base, '/api/v1/users', {
      method: 'POST',
      headers: saAuth,
      body: { name: `Load User ${i}`, email, access, nationality: 'AM', preferredLanguage: i % 2 === 0 ? 'hy' : 'en' },
    });
    assert.equal(uRes.status, 200, uRes.text);
    setTestUserPassword(app.db, uRes.json.id, 'LoadPass#2026!');
    userIds.push(uRes.json.id);
    if (i < 6) {
      const lg = await reqJson(base, '/api/v1/login', {
        method: 'POST',
        body: { email, password: 'LoadPass#2026!', clientType: 'mobile' },
      });
      assert.equal(lg.status, 200);
      userTokens.push({ Authorization: `Bearer ${lg.json.accessToken}` });
    }
  }

  const projectIds = [];
  for (let p = 0; p < 15; p++) {
    const pr = await reqJson(base, '/api/v1/projects', {
      method: 'POST',
      headers: saAuth,
      body: { name: `Load Project ${p}`, memberIds: userIds },
    });
    assert.equal(pr.status, 200);
    projectIds.push(pr.json.id);
  }

  const seededTaskIds = [];
  app.db.tx(() => {
    for (let k = 0; k < 1000; k++) {
      const uid = userIds[k % userIds.length];
      const ins = app.db.run(
        `INSERT INTO tasks (project_id, title, status, priority, assignee_id, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        projectIds[k % projectIds.length], `Load Seed Task ${k}`, ['todo', 'progress', 'review'][k % 3], 'medium', uid, 1
      );
      if (k < 40) seededTaskIds.push(Number(ins.lastInsertRowid));
    }
  });

  // Execute 6 waves of 20 concurrent requests (120 mixed read/write/audit requests; below global 300/min IP ceiling)
  const latencies = [];
  let createdTasks = 0;
  let createdComments = 0;
  for (let wave = 0; wave < 6; wave++) {
    const batch = [];
    for (let slot = 0; slot < 20; slot++) {
      const auth = userTokens[(wave + slot) % userTokens.length];
      const mode = slot % 6;
      const t0 = Date.now();
      let p;
      if (mode === 0 || mode === 1) {
        p = reqJson(base, '/api/v1/state', { headers: auth }).then(r => ({ kind: 'state', r, ms: Date.now() - t0 }));
      } else if (mode === 2) {
        p = reqJson(base, `/api/v1/tasks`, {
          method: 'POST',
          headers: saAuth,
          body: {
            projectId: projectIds[(wave + slot) % projectIds.length],
            title: `Concurrent Task w${wave}-s${slot}`,
            status: 'todo',
            priority: 'high',
            assigneeId: userIds[slot % userIds.length],
          },
        }).then(r => { if (r.status === 200) createdTasks++; return { kind: 'createTask', r, ms: Date.now() - t0 }; });
      } else if (mode === 3) {
        const tid = seededTaskIds[(wave + slot) % seededTaskIds.length];
        p = reqJson(base, `/api/v1/tasks/${tid}/comments`, {
          method: 'POST',
          headers: saAuth,
          body: { body: `Concurrent comment w${wave}-s${slot}` },
        }).then(r => { if (r.status === 200) createdComments++; return { kind: 'comment', r, ms: Date.now() - t0 }; });
      } else if (mode === 4) {
        p = reqJson(base, '/api/v1/notifications', { headers: auth }).then(r => ({ kind: 'notifs', r, ms: Date.now() - t0 }));
      } else {
        p = reqJson(base, '/api/v1/admin/security/overview', { headers: saAuth }).then(r => ({ kind: 'sec', r, ms: Date.now() - t0 }));
      }
      batch.push(p);
    }
    const results = await Promise.all(batch);
    for (const item of results) {
      assert.equal(item.r.status, 200, `${item.kind} returned ${item.r.status}: ${item.r.text}`);
      if (item.kind === 'state') latencies.push(item.ms);
    }
  }

  assert.equal(createdTasks, 18);
  assert.equal(createdComments, 18);
  assert.ok(latencies.length >= 36);
  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.floor(latencies.length * 0.95)];
  assert.ok(p95 < 5000, `expected /api/v1/state p95 latency < 5000ms under concurrency, got ${p95}ms`);

  // Verify audit hash chain stayed 100% intact across all concurrent MySQL writes
  const chain = verifyAuditLogChain(app.db, { limit: 5000 });
  assert.equal(chain.ok, true, `audit chain broke under concurrency: ${chain.reason} at ${chain.brokenAtId}`);
});
