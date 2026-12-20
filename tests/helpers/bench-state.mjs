// Benchmark for GET /api/state (not part of `npm test`).
// Usage: node tests/helpers/bench-state.mjs [codeRoot] [sizes]
//   codeRoot — directory of the code to measure (default: this repository); e.g. an extracted v1.3.1 for "before".
//   sizes    — comma-separated task counts (default 100,1000,10000).
// Every run uses a fresh temporary database with synthetic data, never real employee data.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createTestMysqlDb } from './helpers.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';

const root = path.resolve(process.argv[2] || path.join(import.meta.dirname, '..', '..'));
const sizes = (process.argv[3] || '100,1000,10000').split(',').map(Number);
const RUNS = 7;
const SA_EMAIL = 'bench-sa@bench.test';
const SA_PW = 'Bench#SuperAdmin2026';
const { createApp } = await import(pathToFileURL(path.join(root, 'src', 'core', 'app.mjs')).href);
const version = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8')).version;

function seed(db, tasks) {
  const sa = db.get('SELECT id, password_hash AS h FROM users WHERE email = ?', SA_EMAIL);
  const users = [];
  db.tx(() => {
    const roles = [...Array(4).fill('manager'), ...Array(25).fill('employee')];
    roles.forEach((role, i) => {
      users.push(Number(db.run(
        'INSERT INTO users (name, email, password_hash, access, must_change_password) VALUES (?, ?, ?, ?, 0)',
        `User ${i}`, `u${i}@bench.test`, sa.h, role
      ).lastInsertRowid));
    });
    const managers = users.slice(0, 4);
    const projects = [];
    for (let p = 0; p < 50; p++) {
      const pid = Number(db.run('INSERT INTO projects (name, client, owner_id) VALUES (?, ?, ?)', `Project ${p}`, 'Client', managers[p % 4]).lastInsertRowid);
      projects.push(pid);
      for (let k = 0; k < 4; k++) db.run('INSERT OR IGNORE INTO project_members (project_id, user_id) VALUES (?, ?)', pid, users[4 + ((p * 4 + k) % 25)]);
    }
    for (let t = 0; t < tasks; t++) {
      const assignee = users[4 + (t % 25)];
      const tid = Number(db.run(
        'INSERT INTO tasks (project_id, title, created_by, assignee_id) VALUES (?, ?, ?, ?)',
        projects[t % 50], `Task ${t}`, managers[t % 4], assignee
      ).lastInsertRowid);
      db.run("INSERT OR IGNORE INTO task_members (task_id, user_id, role) VALUES (?, ?, 'coassignee')", tid, users[4 + ((t + 7) % 25)]);
      db.run("INSERT OR IGNORE INTO task_members (task_id, user_id, role) VALUES (?, ?, 'watcher')", tid, users[4 + ((t + 13) % 25)]);
    }
  });
  return { employeeEmail: 'u4@bench.test' };
}

async function login(base, email) {
  const r = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ email, password: SA_PW, clientType: 'mobile' }),
  });
  const data = await r.json();
  if (!data.accessToken) throw new Error(`login failed for ${email}: ${r.status} ${JSON.stringify(data)}`);
  return data.accessToken;
}

async function measure(app, base, token) {
  const { all, get } = app.db;
  const times = [];
  let queries = 0;
  let projects = 0;
  let taskCount = 0;
  for (let i = 0; i < RUNS; i++) {
    let n = 0;
    app.db.all = (...a) => { n++; return all(...a); };
    app.db.get = (...a) => { n++; return get(...a); };
    const t0 = process.hrtime.bigint();
    const r = await fetch(`${base}/api/state`, { headers: { Authorization: `Bearer ${token}`, 'X-Requested-With': 'fetch' } });
    const body = await r.json();
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    app.db.all = all;
    app.db.get = get;
    if (r.status !== 200) throw new Error(`state ${r.status}`);
    if (i > 0) times.push(ms); // first run warms the statement cache
    queries = n;
    projects = body.projects.length;
    taskCount = body.tasks.length;
  }
  times.sort((a, b) => a - b);
  return { medianMs: Number(times[Math.floor(times.length / 2)].toFixed(1)), queries, visibleProjects: projects, visibleTasks: taskCount };
}

const results = [];
for (const n of sizes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-bench-'));
  const mysql = createTestMysqlDb('bench');
  const env = {
    NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', SMARTTECH_DATA_DIR: dir,
    BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'), LOGS_DIR: path.join(dir, 'logs'),
    ...mysql.env,
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: SA_EMAIL, ADMIN_PASSWORD: SA_PW,
  };
  const app = createApp(env);
  const addr = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const { employeeEmail } = seed(app.db, n);
    const admin = await measure(app, base, await login(base, SA_EMAIL));
    const employee = await measure(app, base, await login(base, employeeEmail));
    results.push({ version, tasks: n, role: 'super_admin', ...admin });
    results.push({ version, tasks: n, role: 'employee', ...employee });
  } finally {
    await app.stop();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.table(results);
console.log(JSON.stringify(results));
