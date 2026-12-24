import { diagnosticHealth } from '../helpers/diagnostic-health.mjs';
import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import { installation } from '../../lib/deployment.mjs';
import { openOperations, save } from '../../lib/operations.mjs';
import { pack } from '../../lib/release.mjs';
import { createApp } from '../../src/core/app.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { runMigrations } from '../../src/db/migrate.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../../src/db/mysql-db.mjs';
import { initializeMysqlSchema } from '../../src/db/mysql-schema.mjs';
import { hashPasswordSync, encryptField, generateTotpSecret, generateTotpCode } from '../../src/auth/crypto.mjs';
import { piiSubkey, mfaSubkey } from '../../src/auth/auth.mjs';
import { applySetupConfiguration } from '../../src/routes/setup.mjs';
import { createTestMysqlDb, root, start } from '../helpers/helpers.mjs';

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

function pathToFileURLSafe(p) {
  return new URL('file:///' + path.resolve(p).replace(/\\/g, '/')).href;
}

test('Setup Mode: boots without .env, auto-creates active.json, rejects SQLite, configures MySQL & locks permanent .env', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-setup-fresh-'));
  const ctx = installation(path.join(dir, 'employees-app'));
  const mysql = createTestMysqlDb('su1');
  let server;
  t.after(async () => {
    await server?.stop();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const relId = stageRelease(ctx);
  assert.equal(fs.existsSync(ctx.pointer), false);
  assert.equal(fs.existsSync(path.join(ctx.shared, '.env')), false);

  server = await start(path.join(ctx.root, 'app.js'), {});

  // 1. app.js auto-generated active.json from valid release in releases/, never created live smarttech.db!
  assert.equal(JSON.parse(fs.readFileSync(ctx.pointer, 'utf8')).current, relId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.shared, 'active.json'), 'utf8')).current, relId);
  assert.equal(fs.existsSync(ctx.dbPath), false);

  // 2. Non-setup browser routes redirect to /setup; /setup & /api/v1/health return 200; workspace API returns 503 SETUP_REQUIRED
  const prodHdr = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' };
  const health = await reqJson(server.url, '/api/v1/health', { headers: prodHdr });
  assert.equal(health.status, 503);
  assert.deepEqual(health.json, { ok: false, status: 'unavailable' });
  const setupDiagnostics = await diagnosticHealth(server.url, ctx, prodHdr);
  assert.equal(setupDiagnostics.status, 503);
  assert.equal((await setupDiagnostics.json()).status, 'setup_required');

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
  const adminPw = 'StrongSetup#Password99';
  const badBoot = await reqJson(server.url, '/api/v1/setup/bootstrap', {
    method: 'POST', headers: prodHdr,
    body: { setupToken: 'wrong-token', email: 'admin@bebest.am', password: adminPw },
  });
  assert.equal(badBoot.status, 403);

  const setupToken = fs.readFileSync(path.join(ctx.shared, '.setup-token'), 'utf8').trim();
  const okBoot = await reqJson(server.url, '/api/v1/setup/bootstrap', {
    method: 'POST', headers: prodHdr,
    body: { setupToken, name: 'Admin', email: 'admin@bebest.am', password: adminPw },
  });
  assert.equal(okBoot.status, 200, okBoot.text);
  let cookie = mergeCookies('', okBoot.headers['set-cookie']);
  let csrf = okBoot.json.csrfToken;

  // 4. Test DB connection: SQLite selection is REJECTED 400; wrong MySQL rejects 400; valid MySQL succeeds 200
  const sqlTest = await reqJson(server.url, '/api/v1/setup/test-db', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { dbType: 'sqlite', dbPath: ctx.dbPath },
  });
  assert.equal(sqlTest.status, 400);

  const badMysql = await reqJson(server.url, '/api/v1/setup/test-db', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { dbType: 'mysql', dbHost: mysql.host, dbPort: mysql.port, dbName: mysql.database, dbUser: 'wrong_user', dbPassword: 'wrong' },
  });
  assert.equal(badMysql.status, 400);

  const okMysql = await reqJson(server.url, '/api/v1/setup/test-db', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { dbType: 'mysql', dbHost: mysql.host, dbPort: mysql.port, dbName: mysql.database, dbUser: mysql.user, dbPassword: mysql.password },
  });
  assert.equal(okMysql.status, 200, okMysql.text);
  assert.ok(['mysql', 'mariadb'].includes(okMysql.json.engine));

  // 5. Reject saving SQLite dbType; Save real MySQL -> writes locked .env, initializes 38 tables, cleans setup artifacts
  const rejectSqliteSave = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { appUrl: 'https://bebest.am', adminEmail: 'admin@bebest.am', dbType: 'sqlite' },
  });
  assert.equal(rejectSqliteSave.status, 400);

  const saveRes = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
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
  assert.equal(saveRes.json.dbType, 'mysql');
  assert.equal(saveRes.json.setupLocked, true);
  assert.equal(saveRes.json.setupCompleted, true);
  assert.equal(saveRes.json.schemaVersion, '028');
  assert.equal(saveRes.json.restartScheduled, true);
  cookie = mergeCookies(cookie, saveRes.headers['set-cookie']);
  csrf = saveRes.json.csrfToken || csrf;

  assert.ok(fs.existsSync(path.join(ctx.shared, '.env')));
  assert.ok(fs.existsSync(path.join(ctx.root, 'tmp', 'restart.txt')));
  assert.equal(fs.existsSync(path.join(ctx.shared, '.setup-token')), false);
  assert.equal(fs.existsSync(path.join(ctx.shared, '.setup-state.json')), false);
  assert.equal(fs.existsSync(ctx.dbPath), false, 'Live MySQL setup must never create smarttech.db');

  const writtenEnv = parseEnv(fs.readFileSync(path.join(ctx.shared, '.env'), 'utf8'));
  assert.equal(writtenEnv.APP_URL, 'https://bebest.am');
  assert.equal(writtenEnv.DB_TYPE, 'mysql');
  assert.equal(writtenEnv.DB_NAME, mysql.database);
  assert.equal(writtenEnv.SETUP_LOCKED, '1');
  assert.equal(writtenEnv.ADMIN_PASSWORD, undefined, 'Plaintext admin password must not stay in .env');
  assert.match(writtenEnv.DATA_ENCRYPTION_KEY, /^[0-9a-f]{64}$/);
  assert.match(writtenEnv.AUTH_TOKEN_SECRET, /^[0-9a-f]{64}$/);
  assert.match(writtenEnv.BACKUP_ENCRYPTION_KEY, /^[0-9a-f]{64}$/);
  assert.equal(new Set([writtenEnv.DATA_ENCRYPTION_KEY, writtenEnv.AUTH_TOKEN_SECRET, writtenEnv.BACKUP_ENCRYPTION_KEY]).size, 3);

  // Enroll mandatory 2FA on live MySQL admin so subsequent locked /setup/save API check can verify Super Admin authorization
  const mfaSetup = await reqJson(server.url, '/api/v1/auth/mfa/setup', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { currentPassword: adminPw },
  });
  assert.equal(mfaSetup.status, 200, mfaSetup.text);
  const mfaConfirm = await reqJson(server.url, '/api/v1/auth/mfa/confirm', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { code: generateTotpCode(mfaSetup.json.secret) },
  });
  assert.equal(mfaConfirm.status, 200, mfaConfirm.text);
  cookie = mergeCookies(cookie, mfaConfirm.headers['set-cookie']);
  csrf = mfaConfirm.json.csrfToken || csrf;

  // 6. Post-lock permanent configuration guard: requires confirmSystemSettingsChange + valid currentPassword
  const noConfirm = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { appUrl: 'https://bebest.am', dbHost: mysql.host, dbPort: mysql.port, dbName: mysql.database, dbUser: mysql.user },
  });
  assert.equal(noConfirm.status, 400);

  const wrongPw = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      appUrl: 'https://bebest.am', dbHost: mysql.host, dbPort: mysql.port, dbName: mysql.database, dbUser: mysql.user,
      confirmSystemSettingsChange: true, currentPassword: 'WrongPassword!123',
    },
  });
  assert.equal(wrongPw.status, 403);

  const unlockedChange = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      appUrl: 'https://bebest.am', dbHost: mysql.host, dbPort: mysql.port, dbName: mysql.database, dbUser: mysql.user,
      confirmSystemSettingsChange: true, currentPassword: adminPw,
    },
  });
  assert.equal(unlockedChange.status, 200, unlockedChange.text);

  // 7. Restarting server cleanly loads production mode with locked .env & MySQL without reactivating Setup Mode!
  await server.stop();
  server = await start(path.join(ctx.root, 'app.js'), {});
  const prodResponse = await diagnosticHealth(server.url, ctx, prodHdr);
  const prodHealth = { status: prodResponse.status, json: await prodResponse.json() };
  assert.equal(prodHealth.status, 200);
  assert.equal(prodHealth.json.setupMode, false);
  assert.equal(prodHealth.json.setupLocked, true);
  assert.equal(prodHealth.json.dbEngine, 'mysql');
  assert.equal(prodHealth.json.dbConnected, true);

  const envChk = spawnSync(process.execPath, [path.join(root, 'scripts/env-check.mjs'), ctx.root, path.join(ctx.shared, '.env')], { encoding: 'utf8' });
  assert.equal(envChk.status, 0, envChk.stderr);

  // Direct API guard on applySetupConfiguration after setupMode=false
  const persistedEnv = parseEnv(fs.readFileSync(path.join(ctx.shared, '.env'), 'utf8'));
  const persistedCfg = loadConfig({ ...persistedEnv, SHARED_DIR: ctx.shared });
  const mdb = wrapMysqlHelpers(new MysqlDatabase(persistedCfg.mysqlConfig));
  try {
    await assert.rejects(
      applySetupConfiguration(mdb, persistedCfg, {
        appUrl: 'https://bebest.am', dbHost: mysql.host, dbPort: mysql.port, dbName: mysql.database, dbUser: mysql.user,
      }, { actorUserId: 1 }),
      /подтвердите/
    );
  } finally {
    mdb.close();
  }
});

test('Setup Mode preserves existing encrypted MySQL data, migrates legacy SQLite safely, verifies DATA_ENCRYPTION_KEY & allows doctor.mjs check', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-setup-existing-'));
  const ctx = installation(path.join(dir, 'employees-app'));
  const mysql = createTestMysqlDb('su2');
  let server;
  t.after(async () => {
    await server?.stop();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const relId = stageRelease(ctx);
  const origDataKey = crypto.randomBytes(32).toString('hex');
  const origAuthKey = crypto.randomBytes(32).toString('hex');
  const origBackupKey = crypto.randomBytes(32).toString('hex');
  const origCfg = loadConfig({
    NODE_ENV: 'production', SHARED_DIR: ctx.shared, APP_URL: 'https://bebest.am',
    ...mysql.env, SETUP_LOCKED: '0', DATA_ENCRYPTION_KEY: origDataKey, AUTH_TOKEN_SECRET: origAuthKey, BACKUP_ENCRYPTION_KEY: origBackupKey,
  });

  // Seed existing MySQL DB with Super Admin + encrypted MFA + encrypted PII
  const mdb = wrapMysqlHelpers(new MysqlDatabase(origCfg.mysqlConfig));
  try {
    initializeMysqlSchema(mdb, mysql.database);
    const pwHash = hashPasswordSync('ExistingAdmin#2026!');
    const totpSec = generateTotpSecret();
    mdb.run(
      "INSERT INTO users (name, title, email, password_hash, access, mfa_enabled, mfa_secret_enc) VALUES ('Founder', 'CEO', 'admin@bebest.am', ?, 'super_admin', 1, ?)",
      pwHash, encryptField(totpSec, mfaSubkey(origCfg), 'user:1')
    );
    mdb.run(
      "INSERT INTO employee_profiles (user_id, phone_enc, employment_status) VALUES (1, ?, 'active')",
      encryptField('+37491999999', piiSubkey(origCfg), 'emp:1')
    );
  } finally { mdb.close(); }

  // Also stage a legacy SQLite file containing an extra employee whose encrypted PII must survive migration into MySQL
  const legacyDb = openDatabase(ctx.dbPath);
  try {
    runMigrations(legacyDb, origCfg, { skipBackup: true });
    legacyDb.run(
      "INSERT INTO users (id, name, title, email, password_hash, access, must_change_password) VALUES (1, 'Founder', 'CEO', 'admin@bebest.am', ?, 'super_admin', 0)",
      hashPasswordSync('ExistingAdmin#2026!')
    );
    legacyDb.run(
      "INSERT INTO users (id, name, title, email, password_hash, access, must_change_password) VALUES (2, 'Legacy Dev', 'Eng', 'legacy@bebest.am', ?, 'employee', 0)",
      hashPasswordSync('LegacyEmp#2026!')
    );
    legacyDb.run(
      "INSERT INTO employee_profiles (user_id, phone_enc, employment_status) VALUES (2, ?, 'active')",
      encryptField('+37477555111', piiSubkey(origCfg), 'emp:2')
    );
  } finally { legacyDb.close(); }

  // Reproduce cPanel incident: shared/.env has EXISTING_ placeholders for keys and missing active.json
  fs.writeFileSync(path.join(ctx.shared, '.env'), [
    'NODE_ENV=production',
    'APP_URL=https://bebest.am',
    'DB_TYPE=mysql',
    'DB_HOST=' + mysql.host,
    'DB_PORT=' + mysql.port,
    'DB_NAME=' + mysql.database,
    'DB_USER=' + mysql.user,
    'DB_PASSWORD=' + mysql.password,
    'DATA_ENCRYPTION_KEY=EXISTING_placeholder',
    'AUTH_TOKEN_SECRET=EXISTING_placeholder',
    'BACKUP_ENCRYPTION_KEY=EXISTING_placeholder',
    'ADMIN_PASSWORD=EXISTING_placeholder',
  ].join('\n'), { mode: 0o600 });

  server = await start(path.join(ctx.root, 'app.js'), {});
  const prodHdr = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' };

  const st = await reqJson(server.url, '/api/v1/setup/status', { headers: prodHdr });
  assert.equal(st.status, 200);
  assert.equal(st.json.setupMode, true);
  assert.equal(st.json.hasUsers, true);
  assert.equal(st.json.existingEncryptedData, undefined, 'public status hides recovery details');
  assert.equal(st.json.legacySqliteAvailable, undefined);

  // Existing Super Admin logs in using password + shared/.setup-token MFA recovery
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

  const privateSetup = await reqJson(server.url, '/api/v1/setup/config', { headers: prodHdr, cookie });
  assert.equal(privateSetup.status, 200);
  assert.equal(privateSetup.json.existingEncryptedData, true);
  assert.equal(privateSetup.json.legacySqliteAvailable, true);

  // Reject saving without original DATA_ENCRYPTION_KEY unless explicitly confirmed
  const rejectMissingKey = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: { appUrl: 'https://bebest.am', dbType: 'mysql', dbHost: mysql.host, dbPort: mysql.port, dbName: mysql.database, dbUser: mysql.user },
  });
  assert.equal(rejectMissingKey.status, 400);
  assert.equal(rejectMissingKey.json.code, 'CONFIRM_NEW_KEYS_REQUIRED');

  // Reject wrong DATA_ENCRYPTION_KEY that cannot decrypt existing MySQL PII/MFA
  const rejectWrongKey = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      appUrl: 'https://bebest.am', dbType: 'mysql', dbHost: mysql.host, dbPort: mysql.port, dbName: mysql.database, dbUser: mysql.user,
      dataEncryptionKey: crypto.randomBytes(32).toString('hex'),
    },
  });
  assert.equal(rejectWrongKey.status, 400);
  assert.equal(rejectWrongKey.json.code, 'INVALID_DATA_ENCRYPTION_KEY');

  // Supply original DATA_ENCRYPTION_KEY + migrate legacy SQLite -> verifies decryption, preserves admin #1, imports Legacy Dev #2!
  const saveOk = await reqJson(server.url, '/api/v1/setup/save', {
    method: 'POST', headers: { ...prodHdr, 'X-CSRF-Token': csrf }, cookie,
    body: {
      appUrl: 'https://bebest.am', adminEmail: 'admin@bebest.am',
      dbType: 'mysql', dbHost: mysql.host, dbPort: mysql.port, dbName: mysql.database, dbUser: mysql.user,
      dataEncryptionKey: origDataKey,
      migrateToMysql: true,
      sqlitePath: ctx.dbPath,
      conflictMode: 'skip',
    },
  });
  assert.equal(saveOk.status, 200, saveOk.text);
  assert.equal(saveOk.json.keySources.dataEncryptionKey, 'provided');
  assert.equal(saveOk.json.keySources.authTokenSecret, 'generated');
  assert.equal(saveOk.json.keySources.backupEncryptionKey, 'generated');
  assert.equal(saveOk.json.migrated.ok, true);

  const verifyCheck = wrapMysqlHelpers(new MysqlDatabase(origCfg.mysqlConfig));
  try {
    assert.equal(verifyCheck.get("SELECT email FROM users WHERE id = 2")?.email, 'legacy@bebest.am');
  } finally { verifyCheck.close(); }

  const envCheck = spawnSync(process.execPath, [path.join(root, 'scripts/env-check.mjs'), ctx.root, path.join(ctx.shared, '.env')], { encoding: 'utf8' });
  assert.equal(envCheck.status, 0, envCheck.stderr);
  assert.match(envCheck.stdout, /PASS DATA_ENCRYPTION_KEY/);

  // Even --setup-ok and doctor must reject configuration loss after permanent setup lock.
  const envSetup = path.join(ctx.shared, '.env.setup');
  fs.writeFileSync(envSetup, 'APP_URL=https://bebest.am\nDATA_ENCRYPTION_KEY=EXISTING_x\n');
  const setupChk = spawnSync(process.execPath, [path.join(root, 'scripts/env-check.mjs'), ctx.root, envSetup, '--setup-ok'], { encoding: 'utf8' });
  assert.notEqual(setupChk.status, 0);
  assert.match(setupChk.stderr + setupChk.stdout, /SETUP_LOCKED/);

  await server.stop();
  fs.writeFileSync(path.join(ctx.shared, '.env'), [
    'APP_URL=https://bebest.am',
    'DB_TYPE=mysql',
    'DB_HOST=' + mysql.host,
    'DB_PORT=' + mysql.port,
    'DB_NAME=' + mysql.database,
    'DB_USER=' + mysql.user,
    'DB_PASSWORD=' + mysql.password,
    'DATA_ENCRYPTION_KEY=EXISTING_x',
  ].join('\n'), { mode: 0o600 });
  await assert.rejects(start(path.join(ctx.root, 'app.js'), {}), /SETUP_LOCKED/);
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
  assert.notEqual(docRes.status, 0);
  assert.match(docRes.stdout + docRes.stderr, /SETUP_LOCKED/);
  assert.equal(relId.length, 36);
});

test('Setup save rejects invalid existing env (e.g. broken SMTP) with 400 instead of 500 and preserves previous .env', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-setup-guard-'));
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(shared, { recursive: true });
  for (const d of ['data', 'backups', 'uploads', 'documents', 'logs']) fs.mkdirSync(path.join(shared, d), { recursive: true });
  const mysql = createTestMysqlDb('su3');
  const app = createApp({
    NODE_ENV: 'production',
    SHARED_DIR: shared,
    SMARTTECH_DATA_DIR: path.join(shared, 'data'),
    TRUST_PROXY: '1',
    TRUSTED_PROXIES: '127.0.0.1,::1',
    PORT: '0',
  }, { allowSetupMode: true });
  t.after(async () => {
    await app.stop();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const addr = await app.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const hdr = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' };
  const setupToken = fs.readFileSync(path.join(shared, '.setup-token'), 'utf8').trim();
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
    body: {
      appUrl: 'https://bebest.am', adminEmail: 'admin@bebest.am',
      dbType: 'mysql', dbHost: mysql.host, dbPort: mysql.port, dbName: mysql.database, dbUser: mysql.user, dbPassword: mysql.password,
    },
  });
  assert.equal(saveBad.status, 400, saveBad.text);
  assert.match(saveBad.json.error, /SMTP_FROM/);
  assert.equal(fs.readFileSync(path.join(shared, '.env'), 'utf8'), brokenEnvText);

  fs.writeFileSync(path.join(shared, '.env'), 'NODE_ENV=production\nUPDATE_HMAC_SECRET=EXISTING_placeholder\nDATA_ENCRYPTION_KEY=EXISTING_k\n', { mode: 0o600 });
  const saveOk = await reqJson(baseUrl, '/api/v1/setup/save', {
    method: 'POST',
    headers: { ...hdr, 'X-CSRF-Token': csrf },
    cookie,
    body: {
      appUrl: 'https://bebest.am', adminEmail: 'admin@bebest.am',
      dbType: 'mysql', dbHost: mysql.host, dbPort: mysql.port, dbName: mysql.database, dbUser: mysql.user, dbPassword: mysql.password,
    },
  });
  assert.equal(saveOk.status, 200, saveOk.text);
  assert.equal(saveOk.json.ok, true);
  assert.equal(saveOk.json.setupLocked, true);
});

test('Upgrade from v1.7.0 strict-mode schema (mysql_password_enc TEXT NOT NULL) boots cleanly and preserves credentials', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-upgrade-v170-'));
  const shared = path.join(dir, 'shared');
  const sharedData = path.join(shared, 'data');
  fs.mkdirSync(sharedData, { recursive: true });
  for (const d of ['backups', 'uploads', 'documents', 'logs']) fs.mkdirSync(path.join(shared, d), { recursive: true });
  fs.writeFileSync(path.join(shared, '.env'), 'SETUP_LOCKED=1\n', { mode: 0o600 });

  const mysql = createTestMysqlDb('up170');
  const mdb = wrapMysqlHelpers(new MysqlDatabase({
    host: mysql.host,
    port: mysql.port,
    database: mysql.database,
    user: mysql.user,
    password: mysql.password,
  }));

  let app1, app2;
  t.after(async () => {
    await app1?.stop().catch(() => {});
    await app2?.stop().catch(() => {});
    try { mdb.close(); } catch { /* ignore */ }
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Seed legacy v1.7.0 tables where system_settings TEXT columns lack DEFAULTs and are NOT NULL
  mdb.raw.query(`CREATE TABLE users (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(191) NOT NULL,
    title VARCHAR(191) NOT NULL DEFAULT '',
    email VARCHAR(191) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    access VARCHAR(32) NOT NULL DEFAULT 'employee',
    active TINYINT NOT NULL DEFAULT 1,
    must_change_password TINYINT NOT NULL DEFAULT 0,
    failed_attempts INT NOT NULL DEFAULT 0,
    locked_until VARCHAR(64) NULL DEFAULT NULL,
    mfa_enabled TINYINT NOT NULL DEFAULT 0,
    mfa_secret_enc TEXT NULL,
    mfa_backup_codes_enc TEXT NULL,
    permissions_json TEXT NULL,
    session_version INT NOT NULL DEFAULT 1,
    password_changed_at DATETIME NULL DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  mdb.run(
    "INSERT INTO users (id, name, title, email, password_hash, access, active) VALUES (1, 'Super Admin', 'CEO', 'admin@bebest.am', ?, 'super_admin', 1)",
    hashPasswordSync('StrongLegacy#Pass2026!')
  );

  mdb.raw.query(`CREATE TABLE system_settings (
    id INT NOT NULL PRIMARY KEY,
    db_mode VARCHAR(32) NOT NULL DEFAULT 'mysql_only',
    mysql_host VARCHAR(191) NOT NULL DEFAULT 'localhost',
    mysql_port INT NOT NULL DEFAULT 3306,
    mysql_database VARCHAR(128) NOT NULL DEFAULT '',
    mysql_user VARCHAR(128) NOT NULL DEFAULT '',
    mysql_password_enc TEXT NOT NULL,
    mysql_ssl_ca TEXT NOT NULL,
    mysql_server_version VARCHAR(128) NOT NULL DEFAULT '',
    mysql_initialized_at DATETIME NULL DEFAULT NULL,
    mysql_schema_version VARCHAR(32) NOT NULL DEFAULT '',
    last_migrated_at DATETIME NULL DEFAULT NULL,
    last_migration_summary MEDIUMTEXT NOT NULL,
    setup_completed_at DATETIME NULL DEFAULT NULL,
    setup_locked TINYINT NOT NULL DEFAULT 0,
    google_client_id VARCHAR(255) NOT NULL DEFAULT '',
    google_client_secret_enc TEXT NOT NULL,
    google_api_key VARCHAR(255) NOT NULL DEFAULT '',
    google_app_id VARCHAR(128) NOT NULL DEFAULT '',
    google_redirect_uri VARCHAR(512) NOT NULL DEFAULT '',
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  const legacyEncPassword = 'enc:v1:legacy:mysql-cred-kept';
  const legacyEncGoogleSecret = 'enc:v1:legacy:google-secret-kept';
  mdb.run(
    `INSERT INTO system_settings (
       id, db_mode, mysql_host, mysql_port, mysql_database, mysql_user,
       mysql_password_enc, mysql_ssl_ca, mysql_schema_version, last_migration_summary,
       setup_locked, google_client_id, google_client_secret_enc
     ) VALUES (1, 'mysql_only', ?, ?, ?, ?, ?, '', '012', '{"migrated":true}', 1, 'legacy-google-client', ?)`,
    mysql.host,
    mysql.port,
    mysql.database,
    mysql.user,
    legacyEncPassword,
    legacyEncGoogleSecret
  );
  mdb.close();

  const env = {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: '0',
    APP_URL: 'https://bebest.am',
    TRUST_PROXY: '1',
    TRUSTED_PROXIES: '127.0.0.1,::1',
    AUTH_TOKEN_SECRET: 'a'.repeat(64),
    DATA_ENCRYPTION_KEY: 'b'.repeat(64),
    BACKUP_ENCRYPTION_KEY: 'c'.repeat(64),
    ADMIN_EMAIL: 'admin@bebest.am',
    ADMIN_PASSWORD: 'EXISTING_PLACEHOLDER',
    ...mysql.env,
    SETUP_LOCKED: '1',
    SMARTTECH_ROOT: dir,
    SHARED_DIR: shared,
    SMARTTECH_DATA_DIR: sharedData,
    DB_PATH: path.join(sharedData, 'smarttech.db'),
    STORAGE_DIR: path.join(sharedData, 'storage'),
    BACKUP_DIR: path.join(shared, 'backups'),
  };

  app1 = createApp(env, { allowSetupMode: true });
  const addr1 = await app1.start(0, '127.0.0.1');
  const health1 = await reqJson(`http://127.0.0.1:${addr1.port}`, '/api/v1/health', {
    headers: { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' },
  });
  assert.equal(health1.status, 200, health1.text);
  assert.equal(health1.json.ok, true);
  assert.deepEqual(health1.json, { ok: true, status: 'healthy' });
  const diagnostics = await diagnosticHealth(`http://127.0.0.1:${addr1.port}`, app1.cfg, { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' });
  assert.equal((await diagnostics.json()).status, 'healthy');
  assert.equal(app1.cfg.setupMode, false);

  const row1 = app1.db.get('SELECT * FROM system_settings WHERE id = 1');
  assert.equal(row1.mysql_password_enc, legacyEncPassword);
  assert.equal(row1.google_client_secret_enc, legacyEncGoogleSecret);
  assert.equal(row1.google_client_id, 'legacy-google-client');
  assert.equal(row1.mysql_schema_version, '028');
  assert.equal(Number(row1.setup_locked), 1);
  assert.ok(String(row1.vapid_public_key || '').length > 20);
  assert.match(String(row1.vapid_private_key_enc || ''), /^enc:v1:/);

  const colMeta = app1.db.get(
    "SELECT IS_NULLABLE AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'system_settings' AND column_name = 'mysql_password_enc'"
  );
  assert.equal(colMeta.n, 'YES');

  const { saveCentralGoogleConfig } = await import('../../src/integrations/integrations-google.mjs');
  saveCentralGoogleConfig(app1.db, app1.cfg, { clientId: 'updated-google-client', clientSecret: 'GOCSPX-updated-test-secret' });
  const rowAfterGoogle = app1.db.get('SELECT mysql_password_enc, google_client_id FROM system_settings WHERE id = 1');
  assert.equal(rowAfterGoogle.mysql_password_enc, legacyEncPassword);
  assert.equal(rowAfterGoogle.google_client_id, 'updated-google-client');

  const { createEncryptedBackup, verifyEncryptedBackup } = await import('../../src/db/backup.mjs');
  const bak = createEncryptedBackup(app1.db, app1.cfg, { kind: 'pre_update', notes: 'post-upgrade-verify' });
  assert.equal(verifyEncryptedBackup(bak.filePath, app1.cfg).ok, true);

  const updatedAtAfterBoot1 = app1.db.get('SELECT updated_at FROM system_settings WHERE id = 1').updated_at;
  await app1.stop();
  app1 = null;

  await new Promise(r => setTimeout(r, 1100));
  app2 = createApp(env, { allowSetupMode: true });
  const row2 = app2.db.get('SELECT * FROM system_settings WHERE id = 1');
  assert.equal(row2.mysql_password_enc, legacyEncPassword);
  assert.equal(row2.vapid_public_key, row1.vapid_public_key);
  assert.equal(String(row2.updated_at), String(updatedAtAfterBoot1));

  // M05: Legacy 'mysql-unified-v012' ledger checksums were upgraded deterministically to 64-hex SHA-256
  const migRows = app2.db.all('SELECT version, checksum FROM schema_migrations');
  assert.ok(migRows.length >= 16);
  for (const r of migRows) {
    assert.match(String(r.checksum || ''), /^[a-f0-9]{64}$/, `v${r.version} must record deterministic SHA-256 checksum`);
  }
  const { initializeMysqlSchema } = await import('../../src/db/mysql-schema.mjs');
  app2.db.run("UPDATE schema_migrations SET checksum = '0000000000000000000000000000000000000000000000000000000000000000' WHERE version = '001'");
  assert.throws(() => initializeMysqlSchema(app2.db, mysql.database), e => e.code === 'MIGRATION_CHECKSUM_MISMATCH');

  // H01: Attachment-only database (no PII profiles or MFA) still validates DATA_ENCRYPTION_KEY against physical encrypted files
  // Clear synthetic legacy non-GCM dummy strings seeded earlier so key check validates real encrypted VAPID + physical .bin.enc
  app2.db.run("UPDATE system_settings SET mysql_password_enc = '', google_client_secret_enc = '' WHERE id = 1");
  const { saveEncryptedDocument } = await import('../../src/storage/files.mjs');
  const { hasEncryptedRecords } = await import('../../src/routes/setup.mjs');
  const { validateDataKeyAgainstEncryptedStore } = await import('../../src/auth/key-validation.mjs');
  app2.db.run(
    "INSERT INTO users (name, title, email, password_hash, access) VALUES ('Doc User', 'Ops', 'docu@bebest.am', '$scrypt$', 'employee')"
  );
  const docActor = app2.db.get("SELECT id, access FROM users WHERE email = 'docu@bebest.am'");
  saveEncryptedDocument(app2.db, app2.cfg, docActor, { scope: 'employee_self', ownerUserId: docActor.id, filename: 'h01.txt', buffer: Buffer.from('attachment key proof') });
  const encInfo = hasEncryptedRecords(app2.db, app2.cfg);
  assert.equal(encInfo.documentsOnDisk, 1);
  assert.equal(encInfo.any, true);
  const keyCheckOk = validateDataKeyAgainstEncryptedStore(app2.db, app2.cfg, { sampleOnly: false, checkFilesDisk: true });
  assert.ok(keyCheckOk.checked >= 1 && keyCheckOk.categories.includes('documents'));
  assert.throws(
    () => validateDataKeyAgainstEncryptedStore(app2.db, { ...app2.cfg, dataKey: crypto.randomBytes(32) }, { sampleOnly: false, checkFilesDisk: true }),
    /Unsupported state|authenticate/i
  );
});
