import './isolated-env.mjs';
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
import { DatabaseSync } from 'node:sqlite';
import { parseEnv } from 'node:util';
import { installation } from '../lib/deployment.mjs';
import { openOperations, save } from '../lib/operations.mjs';
import { pack } from '../lib/release.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';
import { DualDatabaseManager } from '../src/dual-db.mjs';
import { runMigrations } from '../src/migrate.mjs';
import { hashPasswordSync, encryptField } from '../src/crypto.mjs';
import { piiSubkey, mfaSubkey } from '../src/auth.mjs';
import { generateTotpSecret } from '../src/crypto.mjs';
import { applySetupConfiguration } from '../src/setup.mjs';
import { root, start } from './helpers.mjs';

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
        try { json = JSON.parse(text); } catch { /* non-json */ }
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

function startMockMysqlServer(expectedUser = 'cpanel_u', expectedDb = 'cpanel_db') {
  const server = net.createServer(socket => {
    const scramble = crypto.randomBytes(20);
    // Build MySQL v10 greeting packet
    const ver = Buffer.from('8.0.40-Mock-MySQL\0');
    const fixed1 = Buffer.alloc(18);
    fixed1.writeUInt32LE(1, 0); // conn id
    scramble.copy(fixed1, 4, 0, 8);
    fixed1[12] = 0; // filler
    fixed1.writeUInt16LE(0xffff, 13); // cap low (incl. CLIENT_PLUGIN_AUTH high bit handled below)
    fixed1[15] = 45; // utf8mb4
    fixed1.writeUInt16LE(0x0002, 16); // status
    const fixed2 = Buffer.alloc(13);
    fixed2.writeUInt16LE(0x0008, 0); // cap high -> CLIENT_PLUGIN_AUTH
    fixed2[2] = 21; // auth len
    const part2 = Buffer.concat([scramble.subarray(8, 20), Buffer.from([0])]);
    const plugin = Buffer.from('mysql_native_password\0');
    const greet = Buffer.concat([Buffer.from([10]), ver, fixed1, fixed2, part2, plugin]);
    const wrap = (seq, payload) => {
      const hdr = Buffer.allocUnsafe(4);
      hdr.writeUIntLE(payload.length, 0, 3);
      hdr[3] = seq & 0xff;
      return Buffer.concat([hdr, payload]);
    };
    socket.write(wrap(0, greet));

    let step = 0;
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUIntLE(0, 3);
        if (buf.length < 4 + len) return;
        const seq = buf[3];
        const payload = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        if (step === 0) {
          step = 1;
          const userEnd = payload.indexOf(0x00, 32);
          const user = payload.subarray(32, userEnd).toString('utf8');
          const authLen = payload[userEnd + 1];
          const dbStart = userEnd + 2 + authLen;
          const dbEnd = payload.indexOf(0x00, dbStart);
          const db = dbEnd >= dbStart ? payload.subarray(dbStart, dbEnd).toString('utf8') : '';
          if (user === expectedUser && db === expectedDb) {
            socket.write(wrap(seq + 1, Buffer.from([0x00, 0, 0, 2, 0, 0, 0]))); // OK packet
          } else {
            const msg = Buffer.from(`#28000Access denied for user '${user}'@'localhost' (db '${db}')`);
            const errPkt = Buffer.allocUnsafe(3 + msg.length);
            errPkt[0] = 0xff; errPkt.writeUInt16LE(1045, 1); msg.copy(errPkt, 3);
            socket.write(wrap(seq + 1, errPkt));
          }
        } else if (payload[0] === 0x03) {
          socket.write(wrap(seq + 1, Buffer.from([0x00, 0, 0, 2, 0, 0, 0])));
        } else if (payload[0] === 0x01) {
          socket.end();
        }
      }
    });
  });
  return server;
}

function stageRelease(ctx) {
  const id = crypto.randomUUID();
  const relDir = path.join(ctx.releases, id);
  const bytes = Buffer.from(pack(root));
  const bundle = JSON.parse(bytes.toString('utf8'));
  for (const [name, data] of Object.entries(bundle.files)) {
    const dest = path.join(relDir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(data, 'base64'));
  }
  execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: relDir });
  fs.mkdirSync(path.join(ctx.shared, 'verified'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(ctx.shared, 'verified', `${id}.json`), bytes, { mode: 0o600 });
  const ops = openOperations(ctx.shared);
  try {
    const version = JSON.parse(fs.readFileSync(path.join(relDir, 'version.json'), 'utf8')).version;
    save(ops, 'release:' + id, { version, digest: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex') });
  } finally { ops.close(); }
  fs.copyFileSync(path.join(relDir, 'app.js'), path.join(ctx.root, 'app.js'));
  return id;
}

test('Setup Mode: boots without .env, auto-creates active.json, verifies SQLite/MySQL & builds valid .env', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-setup-fresh-'));
  const ctx = installation(path.join(dir, 'employees-app'));
  let server;
  const mysqlMock = startMockMysqlServer('cpanel_user', 'cpanel_db');
  mysqlMock.listen(0, '127.0.0.1');
  await once(mysqlMock, 'listening');
  t.after(async () => {
    await server?.stop();
    await new Promise(r => mysqlMock.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const relId = stageRelease(ctx);
  // Ensure NO active.json, NO shared/active.json, NO shared/.env exist before booting app.js!
  assert.equal(fs.existsSync(ctx.pointer), false);
  assert.equal(fs.existsSync(path.join(ctx.shared, '.env')), false);

  server = await start(path.join(ctx.root, 'app.js'), {});

  // 1. app.js auto-generated active.json from valid release in releases/!
  assert.equal(JSON.parse(fs.readFileSync(ctx.pointer, 'utf8')).current, relId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.shared, 'active.json'), 'utf8')).current, relId);

  // 2. Non-setup browser routes redirect to /setup; /setup & /api/v1/health return 200; business API returns 503 SETUP_REQUIRED
  const prodHdr = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' };
  const health = await reqJson(server.url, '/api/v1/health', { headers: prodHdr });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.setupMode, true);
  assert.equal(health.json.status, 'setup_required');

  const rootRedirect = await reqJson(server.url, '/', { headers: prodHdr });
  assert.equal(rootRedirect.status, 302);
  assert.equal(rootRedirect.headers.location, '/setup');

  const setupPage = await reqJson(server.url, '/setup', { headers: prodHdr });
  assert.equal(setupPage.status, 200);
  assert.match(setupPage.text, /setupBootstrapForm/);

  const blockedApi = await reqJson(server.url, '/api/v1/files', { headers: prodHdr });
  assert.equal(blockedApi.status, 503);
  assert.equal(blockedApi.json.code, 'SETUP_REQUIRED');

  // 3. Bootstrap requires valid Setup Token from shared/.setup-token
  const badBoot = await reqJson(server.url, '/api/v1/setup/bootstrap', {
    method: 'POST', headers: prodHdr,
    body: { setupToken: 'wrong-token', email: 'admin@bebest.am', password: 'StrongSetup#Password99' },
  });
  assert.equal(badBoot.status, 403);

  const setupToken = fs.readFileSync(path.join(ctx.shared, '.setup-token'), 'utf8').trim();
  const okBoot = await reqJson(server.url, '/api/v1/setup/bootstrap', {
    method: 'POST', headers: prodHdr,
    body: { setupToken, name: 'Admin', email: 'admin@bebest.am', password: 'StrongSetup#Password99' },
  });
  assert.equal(okBoot.status, 200, okBoot.text);
  let cookie = mergeCookies('', okBoot.headers['set-cookie']);
  let csrf = okBoot.json.csrfToken;

  // 4. Test DB connection: SQLite succeeds, bad MySQL rejects, valid MySQL succeeds
  const sqlTest = await reqJson(server.url, '/api/v1/setup/test-db', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { dbType: 'sqlite', dbPath: ctx.dbPath },
  });
  assert.equal(sqlTest.status, 200);
  assert.equal(sqlTest.json.ok, true);

  const badMysql = await reqJson(server.url, '/api/v1/setup/test-db', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { dbType: 'mysql', dbHost: '127.0.0.1', dbPort: mysqlMock.address().port, dbName: 'cpanel_db', dbUser: 'wrong_user', dbPassword: 'pw' },
  });
  assert.equal(badMysql.status, 400);
  assert.match(badMysql.json.error, /Access denied/);

  const okMysql = await reqJson(server.url, '/api/v1/setup/test-db', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { dbType: 'mysql', dbHost: '127.0.0.1', dbPort: mysqlMock.address().port, dbName: 'cpanel_db', dbUser: 'cpanel_user', dbPassword: 'pw' },
  });
  assert.equal(okMysql.status, 200, okMysql.text);
  assert.equal(okMysql.json.engine, 'mysql');

  // 5. Save configuration -> writes valid shared/.env with 3 distinct 64-hex keys, migrates DB, touches restart.txt
  const saveRes = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      appUrl: 'https://bebest.am',
      adminEmail: 'admin@bebest.am',
      dbType: 'mysql',
      dbPath: ctx.dbPath,
      dbHost: '127.0.0.1',
      dbPort: mysqlMock.address().port,
      dbName: 'cpanel_db',
      dbUser: 'cpanel_user',
      dbPassword: 'pw',
    },
  });
  assert.equal(saveRes.status, 200, saveRes.text);
  assert.equal(saveRes.json.restartTriggered, true);
  assert.ok(fs.existsSync(path.join(ctx.shared, '.env')));
  assert.ok(fs.existsSync(path.join(ctx.root, 'tmp', 'restart.txt')));
  assert.equal(fs.existsSync(path.join(ctx.shared, '.setup-token')), false);

  const writtenEnv = parseEnv(fs.readFileSync(path.join(ctx.shared, '.env'), 'utf8'));
  assert.equal(writtenEnv.APP_URL, 'https://bebest.am');
  assert.equal(writtenEnv.DB_TYPE, 'mysql');
  assert.equal(writtenEnv.DB_NAME, 'cpanel_db');
  assert.equal(writtenEnv.ADMIN_PASSWORD, undefined); // plaintext password must not stay in .env
  assert.match(writtenEnv.DATA_ENCRYPTION_KEY, /^[0-9a-f]{64}$/);
  assert.match(writtenEnv.AUTH_TOKEN_SECRET, /^[0-9a-f]{64}$/);
  assert.match(writtenEnv.BACKUP_ENCRYPTION_KEY, /^[0-9a-f]{64}$/);
  assert.equal(new Set([writtenEnv.DATA_ENCRYPTION_KEY, writtenEnv.AUTH_TOKEN_SECRET, writtenEnv.BACKUP_ENCRYPTION_KEY]).size, 3);

  // 6. Restarting server cleanly loads production mode with generated .env & existing admin!
  await server.stop();
  server = await start(path.join(ctx.root, 'app.js'), {});
  const prodHealth = await reqJson(server.url, '/api/v1/health', { headers: prodHdr });
  assert.equal(prodHealth.status, 200);
  assert.equal(prodHealth.json.setupMode, false);
  const envChk = spawnSync(process.execPath, [path.join(root, 'scripts/env-check.mjs'), ctx.root, path.join(ctx.shared, '.env')], { encoding: 'utf8' });
  assert.equal(envChk.status, 0, envChk.stderr);
  await server.stop();

  // Once setup is confirmed, a later Super Admin settings change requires explicit confirmation.
  // Saving SQLite system settings must not disable an already-active MySQL workspace.
  const activeMysqlDb = openDatabase(ctx.dbPath);
  try {
    activeMysqlDb.run("UPDATE system_settings SET db_mode = 'dual_mysql' WHERE id = 1");
  } finally {
    activeMysqlDb.close();
  }
  const persistedEnv = parseEnv(fs.readFileSync(path.join(ctx.shared, '.env'), 'utf8'));
  const persistedCfg = loadConfig({ ...persistedEnv, SHARED_DIR: ctx.shared });
  const controlDb = openDatabase(ctx.dbPath);
  const dualDb = new DualDatabaseManager(controlDb, persistedCfg);
  try {
    assert.equal(dualDb.getSettings().dbMode, 'dual_mysql');
    await assert.rejects(
      applySetupConfiguration(controlDb, persistedCfg, {
        appUrl: 'https://bebest.am',
        adminEmail: 'admin@bebest.am',
        dbType: 'sqlite',
        dbPath: ctx.dbPath,
      }, { actorUserId: 1, ip: '127.0.0.1', userAgent: 'setup-wizard-test', dualDb }),
      /явное подтверждение/
    );
    const changed = await applySetupConfiguration(controlDb, persistedCfg, {
      appUrl: 'https://bebest.am',
      adminEmail: 'admin@bebest.am',
      dbType: 'sqlite',
      dbPath: ctx.dbPath,
    }, {
      actorUserId: 1,
      ip: '127.0.0.1',
      userAgent: 'setup-wizard-test',
      dualDb,
      confirmSystemSettingsChange: true,
    });
    assert.equal(changed.dualDbMode, 'dual_mysql');
    assert.equal(controlDb.get('SELECT db_mode FROM system_settings WHERE id = 1')?.db_mode, 'dual_mysql');
  } finally {
    controlDb.close();
  }
  const changedEnv = parseEnv(fs.readFileSync(path.join(ctx.shared, '.env'), 'utf8'));
  assert.equal(changedEnv.DB_TYPE, 'sqlite');
});

test('Setup Mode preserves existing encrypted DB, verifies original DATA_ENCRYPTION_KEY & allows doctor.mjs check', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-setup-existing-'));
  const ctx = installation(path.join(dir, 'employees-app'));
  let server;
  t.after(async () => {
    await server?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const relId = stageRelease(ctx);
  const origDataKey = crypto.randomBytes(32).toString('hex');
  const origAuthKey = crypto.randomBytes(32).toString('hex');
  const origBackupKey = crypto.randomBytes(32).toString('hex');
  const origCfg = loadConfig({
    NODE_ENV: 'production', SHARED_DIR: ctx.shared, DB_PATH: ctx.dbPath, APP_URL: 'https://bebest.am',
    DATA_ENCRYPTION_KEY: origDataKey, AUTH_TOKEN_SECRET: origAuthKey, BACKUP_ENCRYPTION_KEY: origBackupKey,
  });

  // Create real pre-existing database with Super Admin + encrypted PII + MFA
  const db = openDatabase(ctx.dbPath);
  try {
    runMigrations(db, origCfg, { skipBackup: true });
    const pwHash = hashPasswordSync('ExistingAdmin#2026!');
    const totpSec = generateTotpSecret();
    db.run(
      "INSERT INTO users (name, title, email, password_hash, access, mfa_enabled, mfa_secret_enc) VALUES ('Founder', 'CEO', 'admin@bebest.am', ?, 'super_admin', 1, ?)",
      pwHash, encryptField(totpSec, mfaSubkey(origCfg), 'user:1')
    );
    db.run(
      "INSERT INTO employee_profiles (user_id, phone_enc, employment_status) VALUES (1, ?, 'active')",
      encryptField('+37491999999', piiSubkey(origCfg), 'emp:1')
    );
  } finally { db.close(); }

  // Reproduce cPanel incident: shared/.env has EXISTING_ placeholders and active.json is missing
  fs.writeFileSync(path.join(ctx.shared, '.env'), [
    'NODE_ENV=production',
    'APP_URL=https://bebest.am',
    'DB_PATH=' + ctx.dbPath,
    'DATA_ENCRYPTION_KEY=EXISTING_placeholder',
    'AUTH_TOKEN_SECRET=EXISTING_placeholder',
    'BACKUP_ENCRYPTION_KEY=EXISTING_placeholder',
    'ADMIN_PASSWORD=EXISTING_placeholder',
  ].join('\n'), { mode: 0o600 });

  server = await start(path.join(ctx.root, 'app.js'), {});
  const prodHdr = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' };

  // Non-empty DB with EXISTING_ triggers Setup Mode with hasUsers=true & existingEncryptedData=true
  const st = await reqJson(server.url, '/api/v1/setup/status', { headers: prodHdr });
  assert.equal(st.status, 200);
  assert.equal(st.json.setupMode, true);
  assert.equal(st.json.hasUsers, true);
  assert.equal(st.json.existingEncryptedData, true);

  // Existing Super Admin logs in using password + shared/.setup-token for MFA recovery
  const loginRes = await reqJson(server.url, '/api/v1/login', {
    method: 'POST', headers: prodHdr,
    body: { email: 'admin@bebest.am', password: 'ExistingAdmin#2026!', clientType: 'web' },
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.json.mfaRequired, true);
  assert.equal(loginRes.json.setupMfaRecovery, true);

  const setupToken = fs.readFileSync(path.join(ctx.shared, '.setup-token'), 'utf8').trim();
  const mfaRes = await reqJson(server.url, '/api/v1/auth/mfa/verify', {
    method: 'POST', headers: prodHdr,
    body: { challengeId: loginRes.json.challengeId, code: setupToken },
  });
  assert.equal(mfaRes.status, 200, mfaRes.text);
  const cookie = mergeCookies('', mfaRes.headers['set-cookie']);
  const csrf = mfaRes.json.csrfToken;

  // Reject saving without original DATA_ENCRYPTION_KEY unless explicitly confirmed
  const rejectMissingKey = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { appUrl: 'https://bebest.am', adminEmail: 'admin@bebest.am', dbType: 'sqlite', dbPath: ctx.dbPath },
  });
  assert.equal(rejectMissingKey.status, 400);
  assert.equal(rejectMissingKey.json.code, 'CONFIRM_NEW_KEYS_REQUIRED');

  // Reject wrong DATA_ENCRYPTION_KEY that cannot decrypt existing PII/MFA
  const rejectWrongKey = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      appUrl: 'https://bebest.am', adminEmail: 'admin@bebest.am', dbType: 'sqlite', dbPath: ctx.dbPath,
      dataEncryptionKey: crypto.randomBytes(32).toString('hex'),
    },
  });
  assert.equal(rejectWrongKey.status, 400);

  // Supply original DATA_ENCRYPTION_KEY -> verifies decryption, auto-generates missing auth/backup keys, activates!
  const saveOk = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      appUrl: 'https://bebest.am', adminEmail: 'admin@bebest.am', dbType: 'sqlite', dbPath: ctx.dbPath,
      dataEncryptionKey: origDataKey,
    },
  });
  assert.equal(saveOk.status, 200, saveOk.text);
  assert.equal(saveOk.json.keySources.dataEncryptionKey, 'provided');
  assert.equal(saveOk.json.keySources.authTokenSecret, 'generated');
  assert.equal(saveOk.json.keySources.backupEncryptionKey, 'generated');

  // Existing user & encrypted PII remain intact!
  const envCheck = spawnSync(process.execPath, [path.join(root, 'scripts/env-check.mjs'), ctx.root, path.join(ctx.shared, '.env')], { encoding: 'utf8' });
  assert.equal(envCheck.status, 0, envCheck.stderr);
  assert.match(envCheck.stdout, /PASS DATA_ENCRYPTION_KEY/);

  // Verify env-check.mjs --setup-ok recognizes Setup Mode cleanly
  const envSetup = path.join(ctx.shared, '.env.setup');
  fs.writeFileSync(envSetup, 'APP_URL=https://bebest.am\nDATA_ENCRYPTION_KEY=EXISTING_x\n');
  const setupChk = spawnSync(process.execPath, [path.join(root, 'scripts/env-check.mjs'), ctx.root, envSetup, '--setup-ok'], { encoding: 'utf8' });
  assert.equal(setupChk.status, 0, setupChk.stderr);
  assert.match(setupChk.stdout, /WARN SETUP_MODE active/);

  // Verify doctor.mjs allows Setup Mode when active.json + HTTP health/setup are healthy
  await server.stop();
  fs.writeFileSync(path.join(ctx.shared, '.env'), ['APP_URL=https://bebest.am', 'DB_PATH=' + ctx.dbPath, 'DATA_ENCRYPTION_KEY=EXISTING_x'].join('\n'), { mode: 0o600 });
  server = await start(path.join(ctx.root, 'app.js'), {});
  const hookDir = fs.mkdtempSync(path.join(dir, 'hook-'));
  const offlineHook = path.join(hookDir, 'doc-fetch.mjs');
  fs.writeFileSync(offlineHook, `
    const native = globalThis.fetch;
    globalThis.fetch = (u, opt) => {
      const s = String(u);
      if (s.startsWith('https://bebest.am/')) return native(s.replace('https://bebest.am', '${server.url}'), { ...opt, headers: { ...opt?.headers, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'bebest.am' } });
      throw new Error('offline');
    };
  `);
  const docRes = spawnSync(process.execPath, [path.join(root, 'scripts/doctor.mjs'), ctx.root], {
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '--import=' + pathToFileURLSafe(offlineHook) },
  });
  assert.equal(docRes.status, 0, docRes.stdout + docRes.stderr);
  assert.match(docRes.stdout, /WARN Setup Mode/);
  assert.match(docRes.stdout, /Setup Mode\)/);
  assert.equal(relId.length, 36);
});

function pathToFileURLSafe(p) {
  return new URL('file:///' + path.resolve(p).replace(/\\/g, '/')).href;
}

test('Setup save rejects invalid existing env (e.g. broken SMTP) with 400 instead of 500 and preserves previous .env', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-setup-guard-'));
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(shared, { recursive: true });
  for (const d of ['data', 'backups', 'uploads', 'documents', 'logs']) fs.mkdirSync(path.join(shared, d), { recursive: true });
  const dbPath = path.join(shared, 'data', 'smarttech.db');

  const { createApp } = await import('../src/app.mjs');
  const app = createApp({
    NODE_ENV: 'production',
    SHARED_DIR: shared,
    SMARTTECH_DATA_DIR: path.join(shared, 'data'),
    TRUST_PROXY: '1',
    TRUSTED_PROXIES: '127.0.0.1,::1',
    PORT: '0',
  }, { allowSetupMode: true });
  const addr = await app.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const hdr = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' };
    const setupToken = fs.readFileSync(path.join(shared, 'data', '.setup-token'), 'utf8').trim();
    const bs = await reqJson(baseUrl, '/api/v1/setup/bootstrap', {
      method: 'POST',
      headers: hdr,
      body: { setupToken, name: 'Admin', email: 'admin@bebest.am', password: 'StrongPassword!1234' },
    });
    assert.equal(bs.status, 200, bs.text);
    const cookie = mergeCookies('', bs.headers['set-cookie']);
    const csrf = bs.json.csrfToken;

    const brokenEnvText = 'NODE_ENV=production\nSMTP_HOST=localhost\nUPDATE_HMAC_SECRET=EXISTING_placeholder\nDATA_ENCRYPTION_KEY=EXISTING_k\n';
    fs.writeFileSync(path.join(shared, '.env'), brokenEnvText, { mode: 0o600 });

    const saveBad = await reqJson(baseUrl, '/api/v1/setup/save', {
      method: 'POST',
      headers: { ...hdr, 'X-CSRF-Token': csrf },
      cookie,
      body: { appUrl: 'https://bebest.am', adminEmail: 'admin@bebest.am', dbType: 'sqlite', dbPath },
    });
    assert.equal(saveBad.status, 400, saveBad.text);
    assert.match(saveBad.json.error, /SMTP_FROM/);
    assert.equal(fs.readFileSync(path.join(shared, '.env'), 'utf8'), brokenEnvText);

    fs.writeFileSync(path.join(shared, '.env'), 'NODE_ENV=production\nUPDATE_HMAC_SECRET=EXISTING_placeholder\nDATA_ENCRYPTION_KEY=EXISTING_k\n', { mode: 0o600 });
    const saveOk = await reqJson(baseUrl, '/api/v1/setup/save', {
      method: 'POST',
      headers: { ...hdr, 'X-CSRF-Token': csrf },
      cookie,
      body: { appUrl: 'https://bebest.am', adminEmail: 'admin@bebest.am', dbType: 'sqlite', dbPath },
    });
    assert.equal(saveOk.status, 200, saveOk.text);
    assert.equal(saveOk.json.ok, true);
  } finally {
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
