import { diagnosticHealth } from '../helpers/diagnostic-health.mjs';
import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { parseEnv } from 'node:util';
import { createApp } from '../../src/core/app.mjs';
import { generateTotpCode, hashPasswordSync } from '../../src/auth/crypto.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { runMigrations } from '../../src/db/migrate.mjs';
import {
  bindMysqlParams,
  decryptMysqlPassword,
  encryptMysqlPassword,
  MysqlDatabase,
  mysqlSql,
  wrapMysqlHelpers,
} from '../../src/db/mysql-db.mjs';
import { connectMysqlWire } from '../../src/db/mysql-wire.mjs';
import {
  initializeMysqlSchema,
  MYSQL_SCHEMA_VERSION,
  normalizeMysqlDatetime,
  sortFoldersParentFirst,
  upgradeMysqlSchema,
} from '../../src/db/mysql-schema.mjs';
import { createTestMysqlDb } from '../helpers/helpers.mjs';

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

function encodeLenEnc(n) {
  if (n < 0xfb) return Buffer.from([n]);
  const b = Buffer.allocUnsafe(3);
  b[0] = 0xfc;
  b.writeUInt16LE(n, 1);
  return b;
}

function encodeLenEncStr(str) {
  const b = Buffer.from(String(str), 'utf8');
  return Buffer.concat([encodeLenEnc(b.length), b]);
}

function wrapPkt(seq, payload) {
  const h = Buffer.allocUnsafe(4);
  h.writeUIntLE(payload.length, 0, 3);
  h[3] = seq & 0xff;
  return Buffer.concat([h, payload]);
}

function eofPkt(seq) {
  return wrapPkt(seq, Buffer.from([0xfe, 0, 0, 2, 0]));
}

function okPkt(seq, affectedRows = 0, insertId = 0) {
  return wrapPkt(seq, Buffer.concat([Buffer.from([0x00]), encodeLenEnc(affectedRows), encodeLenEnc(insertId), Buffer.from([2, 0, 0, 0])]));
}

function buildTextResultSet(seqStart, cols, rows) {
  let seq = seqStart;
  const out = [wrapPkt(seq++, encodeLenEnc(cols.length))];
  for (const c of cols) {
    const colBuf = Buffer.concat([
      encodeLenEncStr('def'),
      encodeLenEncStr(''),
      encodeLenEncStr('t'),
      encodeLenEncStr('t'),
      encodeLenEncStr(c.name),
      encodeLenEncStr(c.name),
      Buffer.from([0x0c]),
      Buffer.from([45, 0]),
      Buffer.from([0xff, 0, 0, 0]),
      Buffer.from([c.type ?? 0xfd]),
      Buffer.from([0, 0]),
      Buffer.from([0, 0, 0]),
    ]);
    out.push(wrapPkt(seq++, colBuf));
  }
  out.push(eofPkt(seq++));
  for (const r of rows) {
    const parts = [];
    for (let i = 0; i < cols.length; i++) {
      const v = r[i];
      if (v === null || v === undefined) parts.push(Buffer.from([0xfb]));
      else parts.push(encodeLenEncStr(String(v)));
    }
    out.push(wrapPkt(seq++, Buffer.concat(parts)));
  }
  out.push(eofPkt(seq++));
  return Buffer.concat(out);
}

function startWireTestServer({ plugin = 'mysql_native_password', serverVersion = '10.11.8-MariaDB', password = 'DbPass!2026' } = {}) {
  const rsaPair = plugin === 'caching_sha2_password'
    ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
    : null;

  const queriesSeen = [];
  const server = net.createServer(socket => {
    const scramble = crypto.randomBytes(20);
    const ver = Buffer.from(`${serverVersion}\0`);
    const f1 = Buffer.alloc(18);
    f1.writeUInt32LE(7, 0);
    scramble.copy(f1, 4, 0, 8);
    f1.writeUInt16LE(0xffff, 13);
    f1[15] = 45;
    f1.writeUInt16LE(0x0002, 16);
    const f2 = Buffer.alloc(13);
    f2.writeUInt16LE(0x0008, 0);
    f2[2] = 21;
    const greet = Buffer.concat([Buffer.from([10]), ver, f1, f2, scramble.subarray(8, 20), Buffer.from([0]), Buffer.from(`${plugin}\0`)]);
    socket.write(wrapPkt(0, greet));

    let phase = 'handshake';
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUIntLE(0, 3);
        if (buf.length < 4 + len) return;
        const seq = buf[3];
        const payload = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);

        if (phase === 'handshake') {
          if (plugin === 'caching_sha2_password') {
            phase = 'sha2_wait';
            socket.write(wrapPkt(seq + 1, Buffer.from([0x01, 0x04])));
          } else {
            phase = 'ready';
            socket.write(okPkt(seq + 1));
          }
        } else if (phase === 'sha2_wait') {
          if (payload.length === 1 && payload[0] === 0x02) {
            socket.write(wrapPkt(seq + 1, Buffer.concat([Buffer.from([0x01]), Buffer.from(rsaPair.publicKey)])));
          } else {
            const dec = crypto.privateDecrypt({ key: rsaPair.privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, payload);
            const plain = Buffer.allocUnsafe(dec.length);
            for (let i = 0; i < dec.length; i++) plain[i] = dec[i] ^ scramble[i % scramble.length];
            const gotPw = plain.subarray(0, plain.length - 1).toString('utf8');
            if (gotPw === password) {
              phase = 'ready';
              socket.write(okPkt(seq + 1));
            } else {
              socket.write(wrapPkt(seq + 1, Buffer.concat([Buffer.from([0xff]), Buffer.from([0x15, 0x04]), Buffer.from('#28000Access denied')])));
            }
          }
        } else if (payload[0] === 0x01) {
          socket.end();
        } else if (payload[0] === 0x03) {
          const sql = payload.subarray(1).toString('utf8');
          queriesSeen.push(sql);
          if (/^SHOW TABLES/i.test(sql)) {
            socket.write(buildTextResultSet(1, [{ name: 'Tables_in_db', type: 0xfd }], [['users'], ['projects'], ['work_logs']]));
          } else if (/^SELECT VERSION\(\)/i.test(sql)) {
            socket.write(buildTextResultSet(1, [{ name: 'version', type: 0xfd }], [[serverVersion]]));
          } else if (/^SELECT 1/i.test(sql) || /^SELECT.*test/i.test(sql)) {
            socket.write(buildTextResultSet(1, [
              { name: 'id', type: 0x08 },
              { name: 'hours', type: 0xf6 },
              { name: 'title', type: 0xfd },
              { name: 'note', type: 0xfd },
            ], [[42, '2.5', 'Աշխատաժամեր · Проверка', null]]));
          } else {
            socket.write(okPkt(1, 1, 9));
          }
        }
      }
    });
  });
  return { server, queriesSeen };
}

test('Pure-Node wire client supports MariaDB native + MySQL 8 caching_sha2_password, typed decoding & SQLi binding', async t => {
  const maria = startWireTestServer({ plugin: 'mysql_native_password', serverVersion: '10.11.8-MariaDB' });
  const mysql8 = startWireTestServer({ plugin: 'caching_sha2_password', serverVersion: '8.4.3-MySQL', password: 'StrongMysql!2026' });
  maria.server.listen(0, '127.0.0.1');
  mysql8.server.listen(0, '127.0.0.1');
  await Promise.all([once(maria.server, 'listening'), once(mysql8.server, 'listening')]);
  t.after(async () => {
    await new Promise(r => maria.server.close(r));
    await new Promise(r => mysql8.server.close(r));
  });

  const c1 = await connectMysqlWire({ host: '127.0.0.1', port: maria.server.address().port, user: 'u', password: 'p', database: 'db' });
  try {
    assert.match(c1.serverVersion, /MariaDB/);
    const rows = await c1.query('SELECT id, hours, title, note AS test FROM work_logs');
    assert.equal(rows[0].id, 42);
    assert.equal(rows[0].hours, 2.5);
    assert.equal(rows[0].title, 'Աշխատաժամեր · Проверка');
    assert.equal(rows[0].note, null);
  } finally { await c1.close(); }

  const c2 = await connectMysqlWire({ host: '127.0.0.1', port: mysql8.server.address().port, user: 'u', password: 'StrongMysql!2026', database: 'db' });
  try {
    assert.match(c2.serverVersion, /8\.4\.3/);
    const tbls = await c2.query('SHOW TABLES');
    assert.equal(tbls.length, 3);
  } finally { await c2.close(); }

  await assert.rejects(
    () => connectMysqlWire({ host: '127.0.0.1', port: mysql8.server.address().port, user: 'u', password: 'wrong', database: 'db' }),
    /Access denied/
  );

  await assert.rejects(
    () => connectMysqlWire({ host: 'mysql.example.invalid', port: 3306, user: 'u', password: 'p', database: 'db' }),
    /CA-сертификат/
  );

  const safeSql = bindMysqlParams("SELECT * FROM users WHERE name = ? AND title = '?' AND active = ?", ["a'; DROP TABLE users;--", 1]);
  assert.equal(safeSql, "SELECT * FROM users WHERE name = 'a\\'; DROP TABLE users;--' AND title = '?' AND active = 1");
  assert.match(mysqlSql("INSERT OR IGNORE INTO projects (name) VALUES ('x')"), /^INSERT IGNORE INTO/);
  assert.match(mysqlSql("UPDATE a SET b=excluded.b ON CONFLICT(id) DO UPDATE SET b=excluded.b"), /ON DUPLICATE KEY UPDATE b=VALUES\(b\)/);
});

test('Single-MySQL recovery, encrypted MySQL password storage & fail-closed 503 outage without SQLite fallback', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mysql-failclosed-'));
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(path.join(shared, 'data'), { recursive: true });
  const legacySqlitePath = path.join(shared, 'data', 'smarttech.db');
  const mysql = createTestMysqlDb('outage');

  const seedKey = crypto.randomBytes(32).toString('hex');
  const seedEnv = {
    NODE_ENV: 'production',
    SHARED_DIR: shared,
    APP_URL: 'https://bebest.am',
    ...mysql.env,
    // Legacy recovery fixture has never completed/locked Setup.
    SETUP_LOCKED: '0',
    DATA_ENCRYPTION_KEY: seedKey,
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  };
  const seedCfg = loadConfig(seedEnv);
  const mdb = wrapMysqlHelpers(new MysqlDatabase(seedCfg.mysqlConfig));
  initializeMysqlSchema(mdb, mysql.database);
  mdb.run(
    "INSERT INTO users (name, title, email, password_hash, access, must_change_password) VALUES ('Owner', 'CEO', 'admin@bebest.am', ?, 'super_admin', 0)",
    hashPasswordSync('OldForgotten#Password99')
  );
  mdb.close();

  // Simulate EXISTING_ key placeholders in shared/.env while MySQL is configured -> triggers Setup Mode recovery
  fs.writeFileSync(path.join(shared, '.env'), [
    'NODE_ENV=production',
    'APP_URL=https://bebest.am',
    'DB_TYPE=mysql',
    `DB_HOST=${mysql.host}`,
    `DB_PORT=${mysql.port}`,
    `DB_NAME=${mysql.database}`,
    `DB_USER=${mysql.user}`,
    `DB_PASSWORD=${mysql.password}`,
    'DATA_ENCRYPTION_KEY=EXISTING_old',
    'AUTH_TOKEN_SECRET=EXISTING_old',
    'BACKUP_ENCRYPTION_KEY=EXISTING_old',
    'ADMIN_PASSWORD=EXISTING_old',
  ].join('\n'), { mode: 0o600 });

  // Verify scripts/setup-access.mjs recovers the real MySQL Super Admin account
  const cliOut = execFileSync(process.execPath, [path.resolve('scripts/setup-access.mjs'), '--root', dir, '--reset-password'], { encoding: 'utf8' });
  assert.match(cliOut, /Email:\s+admin@bebest\.am/);
  assert.match(cliOut, /Password:\s+St#/);

  let app = createApp({
    ...seedEnv,
    ...parseEnv(fs.readFileSync(path.join(shared, '.env'), 'utf8')),
    SMARTTECH_SETUP_MODE: '1',
    SMARTTECH_ALLOW_SETUP: '1',
  }, { allowSetupMode: true });
  t.after(async () => {
    try { await app.stop(); } catch { /* ignore */ }
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const addr = await app.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const hdr = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' };

  const badRecover = await reqJson(baseUrl, '/api/v1/setup/recover-access', {
    method: 'POST', headers: hdr,
    body: { setupToken: 'bad-token', email: 'admin@bebest.am', newPassword: 'SecureVault#2026!' },
  });
  assert.equal(badRecover.status, 403);

  const tok = fs.readFileSync(path.join(shared, '.setup-token'), 'utf8').trim();
  const okRecover = await reqJson(baseUrl, '/api/v1/setup/recover-access', {
    method: 'POST', headers: hdr,
    body: { setupToken: tok, email: 'admin@bebest.am', newPassword: 'SecureVault#2026!' },
  });
  assert.equal(okRecover.status, 200, okRecover.text);
  let cookie = mergeCookies('', okRecover.headers['set-cookie']);
  let csrf = okRecover.json.csrfToken;

  const saveRes = await reqJson(baseUrl, '/api/v1/setup/save', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      appUrl: 'https://bebest.am',
      adminEmail: 'admin@bebest.am',
      dbType: 'mysql',
      dbHost: mysql.host,
      dbPort: mysql.port,
      dbName: mysql.database,
      dbUser: mysql.user,
      dbPassword: mysql.password,
    },
  });
  assert.equal(saveRes.status, 200, saveRes.text);
  assert.equal(saveRes.json.setupLocked, true);
  cookie = mergeCookies(cookie, saveRes.headers['set-cookie']);
  csrf = saveRes.json.csrfToken || csrf;

  const savedEnv = parseEnv(fs.readFileSync(path.join(shared, '.env'), 'utf8'));
  assert.equal(savedEnv.ADMIN_PASSWORD, undefined, 'Admin password must NEVER stay in .env');
  assert.equal(savedEnv.SETUP_LOCKED, '1');
  assert.match(savedEnv.DATA_ENCRYPTION_KEY, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(legacySqlitePath), false, 'Live MySQL app must never create smarttech.db');

  const row = app.db.get('SELECT db_mode, mysql_password_enc, setup_locked FROM system_settings WHERE id = 1');
  assert.equal(row.db_mode, 'mysql_only');
  assert.equal(Number(row.setup_locked), 1);
  assert.match(row.mysql_password_enc, /^enc:v1:/, 'MySQL password must be encrypted in system_settings');
  assert.equal(decryptMysqlPassword(app.cfg, row.mysql_password_enc), mysql.password);
  assert.equal(encryptMysqlPassword(app.cfg, 'x').startsWith('enc:v1:'), true);

  // Post-setup lockdown: public status leaks no DB paths; recover-access rejects 403 SETUP_LOCKED
  const pubStatus = await reqJson(baseUrl, '/api/v1/setup/status', { headers: hdr });
  assert.equal(pubStatus.status, 200);
  assert.equal(pubStatus.json.setupMode, false);
  assert.equal(pubStatus.json.defaults, undefined);

  const blockedRec = await reqJson(baseUrl, '/api/v1/setup/recover-access', {
    method: 'POST', headers: hdr, body: { setupToken: tok, newPassword: 'Another#Password123' },
  });
  assert.equal(blockedRec.status, 403);
  assert.equal(blockedRec.json.code, 'SETUP_LOCKED');

  // Production enforces mandatory 2FA on Super Admin -> enroll TOTP on MySQL, then exercise Work Hours API
  const mfaSetup = await reqJson(baseUrl, '/api/v1/auth/mfa/setup', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { currentPassword: 'SecureVault#2026!' },
  });
  assert.equal(mfaSetup.status, 200, mfaSetup.text);
  const totpSecret = mfaSetup.json.secret;
  const mfaConfirm = await reqJson(baseUrl, '/api/v1/auth/mfa/confirm', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { code: generateTotpCode(totpSecret) },
  });
  assert.equal(mfaConfirm.status, 200, mfaConfirm.text);
  cookie = mergeCookies(cookie, mfaConfirm.headers['set-cookie']);
  csrf = mfaConfirm.json.csrfToken || csrf;

  const projRes = await reqJson(baseUrl, '/api/v1/projects', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { name: 'Single MySQL Rollout', client: 'SmartTech' },
  });
  assert.equal(projRes.status, 200, projRes.text);

  const wlRes = await reqJson(baseUrl, '/api/v1/work-logs', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { projectId: projRes.json.id, workDate: '2026-12-09', hours: 4.5, description: 'Single MySQL live', billable: 1 },
  });
  assert.equal(wlRes.status, 200, wlRes.text);
  assert.equal(wlRes.json.hours, 4.5);

  const wlList = await reqJson(baseUrl, '/api/v1/work-logs', { headers: hdr, cookie });
  assert.equal(wlList.status, 200);
  assert.equal(wlList.json.length, 1);

  // Fail-closed MySQL outage: never fall back to SQLite or reactivate Setup Mode -> return controlled 503 DATABASE_UNAVAILABLE!
  await app.stop();
  const downEnv = {
    ...parseEnv(fs.readFileSync(path.join(shared, '.env'), 'utf8')),
    SHARED_DIR: shared,
    APP_ROOT: dir,
    DB_HOST: '127.0.0.1',
    DB_PORT: '1',
  };
  app = createApp(downEnv, { allowSetupMode: true });
  const addr2 = await app.start(0, '127.0.0.1');
  const url2 = `http://127.0.0.1:${addr2.port}`;

  const hDown = await reqJson(url2, '/api/v1/health', { headers: hdr });
  assert.equal(hDown.status, 503, 'Unavailable MySQL must return fail-closed HTTP 503 instead of HTTP 200 empty SQLite fallback');
  assert.deepEqual(hDown.json, { ok: false, status: 'unavailable' });

  const diagRes = await diagnosticHealth(url2, app.cfg, hdr);
  const diagDown = await diagRes.json();
  assert.equal(diagRes.status, 503);
  assert.equal(diagDown.ok, false);
  assert.equal(diagDown.error, 'DATABASE_UNAVAILABLE');
  assert.equal(diagDown.dbEngine, 'mysql');
  assert.equal(diagDown.dbConnected, false);

  const wsLogin = await reqJson(url2, '/api/v1/login', {
    method: 'POST', headers: hdr,
    body: { email: 'admin@bebest.am', password: 'SecureVault#2026!', clientType: 'web' },
  });
  assert.equal(wsLogin.status, 503);
  assert.equal(wsLogin.json.code, 'DATABASE_UNAVAILABLE');

  const wsProj = await reqJson(url2, '/api/v1/work-logs', { headers: hdr, cookie });
  assert.equal(wsProj.status, 503);
  assert.equal(wsProj.json.code, 'DATABASE_UNAVAILABLE');

  const wsCreateProj = await reqJson(url2, '/api/v1/projects', {
    method: 'POST', headers: { ...hdr, 'X-CSRF-Token': csrf }, cookie,
    body: { name: 'Should Fail Closed 503' },
  });
  assert.equal(wsCreateProj.status, 503);
  assert.equal(wsCreateProj.json.code, 'DATABASE_UNAVAILABLE');

  assert.equal(fs.existsSync(legacySqlitePath), false, 'Outage must never create an empty SQLite smarttech.db');
  await app.stop();
});

test('SQLite-to-MySQL migration CLI supports dry-run, duplicate/conflict detection, overwrite & idempotency', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-migcli-'));
  const sqlitePath = path.join(dir, 'legacy.db');
  const mysql = createTestMysqlDb('migcli');
  t.after(() => {
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const keys = {
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  };
  const baseEnv = {
    NODE_ENV: 'production',
    SHARED_DIR: dir,
    APP_URL: 'https://bebest.am',
    DB_PATH: sqlitePath,
    ...mysql.env,
    ...keys,
  };
  const cfg = loadConfig(baseEnv);

  const sdb = openDatabase(sqlitePath);
  runMigrations(sdb, cfg, { skipBackup: true });
  sdb.run(
    "INSERT INTO users (id, name, title, email, password_hash, access, must_change_password) VALUES (1, 'Ադմին', 'CTO', 'cto@bebest.am', ?, 'super_admin', 0)",
    hashPasswordSync('MigAdmin#2026!')
  );
  sdb.run("INSERT INTO projects (id, name, client, owner_id) VALUES (1, 'Core Migration', 'SmartTech', 1)");
  sdb.run("INSERT INTO tasks (id, project_id, title, workflow_type, manager_id, created_by) VALUES (1, 1, 'Verify integrity', 'ticket', 1, 1)");
  sdb.run("INSERT INTO task_checklist_items (id, task_id, title, position, created_by) VALUES (1, 1, 'Check SHA-256', 0, 1)");
  sdb.close();

  const cli = path.resolve('scripts/migrate-sqlite-to-mysql.mjs');

  // 1. Dry-run reads SQLite & checks MySQL without mutating target MySQL
  const dry = spawnSync(process.execPath, [cli, `--sqlite=${sqlitePath}`, '--dry-run'], {
    env: { ...process.env, ...baseEnv },
    encoding: 'utf8',
  });
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.hasConflicts, false);

  const preCheck = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
  try {
    const tbls = preCheck.all('SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE()');
    assert.equal(tbls.length, 0, 'dry-run must not create tables or write rows into MySQL');
  } finally { preCheck.close(); }

  // 2. Transactional apply (--confirm --skip-backup since empty target DB)
  const applyRes = spawnSync(process.execPath, [cli, `--sqlite=${sqlitePath}`, '--confirm', '--skip-backup'], {
    env: { ...process.env, ...baseEnv },
    encoding: 'utf8',
  });
  assert.equal(applyRes.status, 0, applyRes.stdout + applyRes.stderr);
  const applyJson = JSON.parse(applyRes.stdout);
  assert.equal(applyJson.ok, true);
  assert.ok(applyJson.totalInserted >= 4);
  assert.equal(applyJson.summary.users.inserted, 1);
  assert.equal(applyJson.summary.projects.inserted, 1);
  assert.equal(applyJson.summary.tasks.inserted, 1);
  assert.equal(applyJson.summary.task_checklist_items.inserted, 1);

  // 3. Re-run identically -> idempotent (0 inserted, 0 conflicts)
  const rerunRes = spawnSync(process.execPath, [cli, `--sqlite=${sqlitePath}`, '--confirm', '--skip-backup'], {
    env: { ...process.env, ...baseEnv },
    encoding: 'utf8',
  });
  assert.equal(rerunRes.status, 0, rerunRes.stdout + rerunRes.stderr);
  assert.equal(JSON.parse(rerunRes.stdout).totalInserted, 0);

  // 4. Introduce conflict in SQLite -> --conflict-mode=fail aborts; --conflict-mode=skip succeeds keeping MySQL row; --conflict-mode=overwrite updates
  const sdbMod = openDatabase(sqlitePath);
  sdbMod.run("UPDATE tasks SET title = 'Updated Title v2' WHERE id = 1");
  sdbMod.close();

  const failConflict = spawnSync(process.execPath, [cli, `--sqlite=${sqlitePath}`, '--confirm', '--skip-backup', '--conflict-mode=fail'], {
    env: { ...process.env, ...baseEnv },
    encoding: 'utf8',
  });
  assert.notEqual(failConflict.status, 0);

  const skipConflict = spawnSync(process.execPath, [cli, `--sqlite=${sqlitePath}`, '--confirm', '--skip-backup', '--conflict-mode=skip'], {
    env: { ...process.env, ...baseEnv },
    encoding: 'utf8',
  });
  assert.equal(skipConflict.status, 0, skipConflict.stdout + skipConflict.stderr);

  const overwriteConflict = spawnSync(process.execPath, [cli, `--sqlite=${sqlitePath}`, '--confirm', '--skip-backup', '--conflict-mode=overwrite'], {
    env: { ...process.env, ...baseEnv },
    encoding: 'utf8',
  });
  assert.equal(overwriteConflict.status, 0, overwriteConflict.stdout + overwriteConflict.stderr);
  assert.equal(JSON.parse(overwriteConflict.stdout).totalUpdated, 1);

  const verifyDb = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
  try {
    assert.equal(verifyDb.get('SELECT title FROM tasks WHERE id = 1')?.title, 'Updated Title v2');
  } finally { verifyDb.close(); }
});

test('MySQL migration normalizes ISO datetimes, clears empty strings, and sorts folders parent-before-child', () => {
  assert.equal(normalizeMysqlDatetime('2026-12-09T17:01:19.123Z'), '2026-12-09 17:01:19');
  assert.equal(normalizeMysqlDatetime('2026-12-09 17:01:19'), '2026-12-09 17:01:19');
  assert.equal(normalizeMysqlDatetime('2026-12-09'), '2026-12-09 00:00:00');
  assert.equal(normalizeMysqlDatetime(''), null);
  assert.equal(normalizeMysqlDatetime(null), null);

  const shuffled = [
    { id: 1, parent_id: 5, name: 'Grandchild' },
    { id: 3, parent_id: 2, name: 'Child-A' },
    { id: 5, parent_id: 3, name: 'Nested-B' },
    { id: 2, parent_id: null, name: 'Root' },
  ];
  assert.deepEqual(sortFoldersParentFirst(shuffled).map(r => r.id), [2, 3, 5, 1]);
});

test('upgradeMysqlSchema recovers partial 012 state, handles checklist FK fallback, and skips unrelated FK audits', () => {
  const executed = [];
  const taskCols = ['id', 'project_id', 'title', 'description', 'status', 'priority', 'assignee_id', 'due_date', 'estimate', 'created_by', 'created_at', 'updated_at'];
  let hasChecklistTable = false;
  let fkCheckCalled = false;

  const mockDb = {
    get(sql, ...params) {
      if (/FROM (?:work_)?schema_migrations/i.test(sql)) {
        return params[0] === MYSQL_SCHEMA_VERSION ? { version: '012', checksum: 'abc' } : null;
      }
      if (/FROM information_schema\.columns/i.test(sql)) {
        const tbl = params[0];
        const col = params[1];
        if (col) {
          if (tbl === 'tasks') return taskCols.includes(col) ? { 1: 1 } : null;
          return { 1: 1 };
        }
      }
      if (/FROM information_schema\.statistics/i.test(sql)) {
        return { 1: 1 };
      }
      if (/FROM information_schema\.tables/i.test(sql)) {
        const tbl = params[0];
        if (tbl === 'task_checklist_items') return hasChecklistTable ? { 1: 1 } : null;
        return { 1: 1 };
      }
      return null;
    },
    run(sql, ...params) { executed.push({ sql, params }); return { changes: 1, lastInsertRowid: 0 }; },
    raw: {
      config: { database: 'cpanel_maria' },
      serverVersion: '10.11.20-MariaDB-cll-lve',
      foreignKeyErrors() {
        fkCheckCalled = true;
        return [{ table: 'unrelated_table' }];
      },
      query(sql, ...params) {
        executed.push({ sql, params });
        if (/FROM information_schema\.columns/i.test(sql)) {
          const tblMatch = /table_name = (?:'([^']+)'|\?)/i.exec(sql);
          const tbl = tblMatch?.[1] || params?.[0];
          if (tbl === 'tasks') return taskCols.map(c => ({ name: c }));
          return [{ name: 'id' }];
        }
        if (/FROM information_schema\.tables/i.test(sql)) {
          const tblMatch = /table_name = (?:'([^']+)'|\?)/i.exec(sql);
          const tbl = tblMatch?.[1] || params?.[0];
          if (tbl === 'task_checklist_items') return hasChecklistTable ? [{ ok: 1 }] : [];
          return [{ ok: 1 }];
        }
        if (/CREATE TABLE IF NOT EXISTS task_checklist_items/i.test(sql)) {
          if (/CONSTRAINT fk_tci_task/i.test(sql)) {
            const err = new Error('Can\'t create table `cpanel_maria`.`task_checklist_items` (errno: 150 "Foreign key constraint is incorrectly formed")');
            err.errno = 1005;
            throw err;
          }
          hasChecklistTable = true;
          return [];
        }
        const alterMatch = /ALTER TABLE `?tasks`? ADD COLUMN `([a-z0-9_]+)`/i.exec(sql);
        if (alterMatch) {
          assert.ok(!/VARCHAR\(1000\)/i.test(sql), 'approval_note uses TEXT instead of large inline VARCHAR');
          taskCols.push(alterMatch[1]);
        }
        return [];
      },
    },
  };

  const ver = upgradeMysqlSchema(mockDb);
  assert.equal(ver, MYSQL_SCHEMA_VERSION);
  assert.equal(hasChecklistTable, true, 'created task_checklist_items using non-FK fallback');
  assert.equal(fkCheckCalled, false, 'live upgrade skips unrelated foreignKeyErrors() audit');
  assert.ok(taskCols.includes('workflow_type'));
  assert.ok(taskCols.includes('approval_note'));
  assert.equal(upgradeMysqlSchema(mockDb), null, 'second run returns null once all tables & columns are verified');
});
