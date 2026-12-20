import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../src/core/app.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { renderWelcomeEmail } from '../../src/mail/welcome-email.mjs';
import { createTestMysqlDb } from '../helpers/helpers.mjs';
import { startFakeSmtp } from '../helpers/smtp-fake.mjs';
import { makeSelfSignedCert } from '../helpers/tls-fixture.mjs';

function decodeMimeBodies(raw) {
  const parts = [];
  const boundaryMatch = /boundary="([^"]+)"/i.exec(raw);
  if (!boundaryMatch) {
    const [, body = ''] = raw.split('\r\n\r\n');
    return { text: Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8'), html: '' };
  }
  const chunks = raw.split(`--${boundaryMatch[1]}`);
  let text = '';
  let html = '';
  for (const ch of chunks) {
    const sep = ch.indexOf('\r\n\r\n');
    if (sep === -1) continue;
    const hdr = ch.slice(0, sep);
    const b64 = ch.slice(sep + 4).replace(/\r\n/g, '');
    if (!b64) continue;
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    if (/text\/plain/i.test(hdr)) text = decoded;
    if (/text\/html/i.test(hdr)) html = decoded;
    parts.push({ hdr, decoded });
  }
  return { text, html, parts };
}

function reqJson(baseUrl, pathname, { method = 'GET', headers = {}, body, cookie = '' } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathname, baseUrl);
    const h = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https', ...headers };
    if (cookie) h.Cookie = cookie;
    let payload = null;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(u, { method, headers: h }, res => {
      const bufs = [];
      res.on('data', d => bufs.push(d));
      res.on('end', () => {
        const text = Buffer.concat(bufs).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function extractCookieHeader(prev, setCookie) {
  const map = new Map();
  for (const p of String(prev || '').split(';').map(s => s.trim()).filter(Boolean)) {
    const eq = p.indexOf('=');
    if (eq > 0) map.set(p.slice(0, eq), p.slice(eq + 1));
  }
  for (const raw of Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []) {
    const kv = String(raw).split(';')[0].trim();
    const eq = kv.indexOf('=');
    if (eq > 0) map.set(kv.slice(0, eq), kv.slice(eq + 1));
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

test('Predefined welcome email templates render HY, RU, and EN accurately and safely', () => {
  const actUrl = 'https://bebest.am/#activate=SampleToken123456';
  const hy = renderWelcomeEmail({ nationality: 'AM', employeeEmail: 'ani@bebest.am', activationUrl: actUrl });
  assert.equal(hy.language, 'hy');
  assert.equal(hy.subject, 'Smart Tech — Մուտք BeBest.am աշխատանքային հարթակ');
  assert.match(hy.text, /Հարգելի՛ գործընկեր/);
  assert.match(hy.text, /ani@bebest\.am/);
  assert.match(hy.text, /SampleToken123456/);
  assert.doesNotMatch(hy.html, /TempPass/);

  const ru = renderWelcomeEmail({ nationality: 'BY', employeeEmail: 'ivan@bebest.am', activationUrl: actUrl });
  assert.equal(ru.language, 'ru');
  assert.equal(ru.subject, 'Smart Tech — Доступ к рабочей платформе BeBest.am');
  assert.match(ru.text, /Уважаемый коллега!/);
  assert.match(ru.text, /Smart Tech \| Administration/);

  const enFallback = renderWelcomeEmail({ nationality: 'EU', employeeEmail: 'jean@bebest.am', activationUrl: actUrl });
  assert.equal(enFallback.language, 'en');
  assert.equal(enFallback.subject, 'Smart Tech — Access to the BeBest.am Workplace Platform');
  assert.match(enFallback.text, /Dear Colleague,/);

  const override = renderWelcomeEmail({ nationality: 'AM', language: 'ru', employeeEmail: 'ov@bebest.am', activationUrl: actUrl });
  assert.equal(override.language, 'ru');

  const pw = 'TempPass#<2026>&!';
  const tempMode = renderWelcomeEmail({ nationality: 'AM', employeeEmail: 'ani@bebest.am', temporaryPassword: pw, mode: 'temporary_password' });
  assert.match(tempMode.html, /TempPass#&lt;2026&gt;&amp;!/);
});

test('Pending SMTP_PASSWORD never crashes boot or activates Setup Mode; secrets remain hidden', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-smtp-pending-'));
  const mysql = createTestMysqlDb('smtp_pend');
  let app;
  try {
    const env = {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: '0',
      APP_URL: 'https://bebest.am',
      TRUST_PROXY: '1',
      TRUSTED_PROXIES: '127.0.0.1,::1',
      SMARTTECH_DATA_DIR: dir,
      ...mysql.env,
      SETUP_LOCKED: '1',
      REQUIRE_MFA_FOR_PRIVILEGED: '0',
      DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
      BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      ADMIN_EMAIL: 'sa@bebest.am',
      ADMIN_PASSWORD: 'SuperStrong#Admin2026',
      SMTP_HOST: 'mail.smarttechllc.am',
      SMTP_PORT: '465',
      SMTP_SECURE: 'true',
      SMTP_USER: 'support@smarttechllc.am',
      SMTP_PASSWORD: '',
      SMTP_FROM_EMAIL: 'support@smarttechllc.am',
      SMTP_FROM_NAME: 'Smart Tech | Administration',
    };
    const cfg = loadConfig(env, { allowSetupMode: true });
    assert.equal(cfg.setupMode, false);
    assert.equal(cfg.smtp.configured, false);
    assert.equal(cfg.smtp.security, 'tls');
    assert.equal(JSON.stringify(cfg.smtp).includes('password'), false);

    app = createApp(env, { allowSetupMode: true });
    await app.start(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const health = await reqJson(baseUrl, '/api/v1/health');
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true, status: 'healthy' });
    assert.equal(app.cfg.setupMode, false);
  } finally {
    await app?.stop().catch(() => {});
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Employee registration sends localized welcome emails, preserves on SMTP failure, resends invites, and preserves avatars', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-welcome-flow-'));
  const tlsFiles = makeSelfSignedCert(dir);
  const smtp = await startFakeSmtp({
    implicitTls: { key: fs.readFileSync(tlsFiles.key), cert: fs.readFileSync(tlsFiles.cert) },
    requireAuth: true,
  });
  const mysql = createTestMysqlDb('welc');
  let app;
  try {
    const adminPass = 'SuperStrong#Admin2026!';
    const smtpPass = 'SecretSmtp#MailPass!';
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
      ADMIN_EMAIL: 'admin@bebest.am',
      ADMIN_PASSWORD: adminPass,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtp.port),
      SMTP_SECURE: 'true',
      SMTP_USER: 'support@smarttechllc.am',
      SMTP_PASSWORD: smtpPass,
      SMTP_FROM_EMAIL: 'support@smarttechllc.am',
      SMTP_FROM_NAME: 'Smart Tech | Administration',
      SMTP_CA_FILE: tlsFiles.cert,
    });
    await app.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${app.server.address().port}`;

    const loginRes = await reqJson(base, '/api/v1/login', {
      method: 'POST',
      body: { email: 'admin@bebest.am', password: adminPass },
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookieHeader('', loginRes.headers['set-cookie']);
    const csrf = loginRes.json.csrfToken;

    // 1. Check Super Admin SMTP status & verification (no secret leak)
    const smtpStatus = await reqJson(base, '/api/v1/admin/smtp/status?verify=1', { cookie });
    assert.equal(smtpStatus.status, 200, smtpStatus.text);
    assert.equal(smtpStatus.json.verified, true);
    assert.equal(smtpStatus.json.smtp.fromEmail, 'support@smarttechllc.am');
    assert.equal(smtpStatus.text.includes(smtpPass), false);

    // 2. Reject manual password on employee registration; register Armenian employee passwordlessly -> HY activation email
    const manualPwRejected = await reqJson(base, '/api/v1/users', {
      method: 'POST',
      cookie,
      headers: { 'X-CSRF-Token': csrf },
      body: {
        name: 'Blocked Manual',
        email: 'manual@bebest.am',
        access: 'employee',
        password: 'ManualPassword#2026!',
      },
    });
    assert.equal(manualPwRejected.status, 400);
    assert.equal(manualPwRejected.json.code, 'MANUAL_PASSWORD_DISABLED');

    const reg1 = await reqJson(base, '/api/v1/users', {
      method: 'POST',
      cookie,
      headers: { 'X-CSRF-Token': csrf },
      body: {
        name: 'Ani Sargsyan',
        title: 'Designer',
        email: 'ani@bebest.am',
        access: 'employee',
        gender: 'female',
        nationality: 'AM',
      },
    });
    assert.equal(reg1.status, 200, reg1.text);
    assert.equal(reg1.json.gender, 'female');
    assert.equal(reg1.json.nationality, 'AM');
    assert.equal(reg1.json.accountStatus, 'pending_activation');
    assert.equal(reg1.json.inviteStatus, 'sent');
    assert.equal(reg1.json.inviteLang, 'hy');
    assert.equal(reg1.json.welcomeEmail.delivered, true);

    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].to, ['<ani@bebest.am>']);
    const mail1 = decodeMimeBodies(smtp.messages[0].data);
    assert.match(mail1.text, /Հարգելի՛ գործընկեր/);
    assert.match(mail1.text, /ani@bebest\.am/);
    assert.match(mail1.html, /Smart Tech \| Administration/);
    const tok1Match = /#activate=([A-Za-z0-9_-]+)/.exec(mail1.text);
    assert.ok(tok1Match, 'Expected single-use activation token in welcome email');
    const aniActToken = tok1Match[1];

    // Pending account cannot sign in before activation; DB stores only hashed activation token
    const pendingLogin = await reqJson(base, '/api/v1/login', {
      method: 'POST',
      body: { email: 'ani@bebest.am', password: 'AnyPassword#2026!' },
    });
    assert.equal(pendingLogin.status, 403);
    assert.equal(pendingLogin.json.code, 'ACCOUNT_PENDING_ACTIVATION');

    const dbUser1 = app.db.get('SELECT password_hash, account_status, gender, nationality, invite_status FROM users WHERE id = ?', reg1.json.id);
    assert.equal(dbUser1.account_status, 'pending_activation');
    assert.ok(String(dbUser1.password_hash).startsWith('!pending:'));
    assert.equal(app.db.all('SELECT details_json FROM audit_logs WHERE details_json LIKE ?', `%${aniActToken}%`).length, 0);
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM account_activations WHERE user_id = ? AND token_hash = ?', reg1.json.id, aniActToken).n, 0);

    // 3. Register Russian-speaking override for Belarusian nationality -> RU activation email
    const reg2 = await reqJson(base, '/api/v1/users', {
      method: 'POST',
      cookie,
      headers: { 'X-CSRF-Token': csrf },
      body: {
        name: 'Dmitry Volkov',
        email: 'dmitry@bebest.am',
        access: 'employee',
        gender: 'male',
        nationality: 'BY',
        preferredLanguage: 'ru',
      },
    });
    assert.equal(reg2.status, 200, reg2.text);
    assert.equal(reg2.json.inviteLang, 'ru');
    assert.equal(reg2.json.preferredLanguage, 'ru');
    const mail2 = decodeMimeBodies(smtp.messages[1].data);
    assert.match(mail2.text, /Уважаемый коллега!/);
    const oldDmitryToken = (/#activate=([A-Za-z0-9_-]+)/.exec(mail2.text) || [])[1];
    assert.ok(oldDmitryToken);

    // 4. Resend invitation in EN generates a new single-use link, invalidates prior link, and logs history
    const resend = await reqJson(base, `/api/v1/users/${reg2.json.id}/welcome-email/send`, {
      method: 'POST',
      cookie,
      headers: { 'X-CSRF-Token': csrf },
      body: { language: 'en' },
    });
    assert.equal(resend.status, 200, resend.text);
    assert.equal(resend.json.lang, 'en');
    assert.equal(smtp.messages.length, 3);
    const mail3 = decodeMimeBodies(smtp.messages[2].data);
    assert.match(mail3.text, /Dear Colleague,/);
    const newDmitryToken = (/#activate=([A-Za-z0-9_-]+)/.exec(mail3.text) || [])[1];
    assert.ok(newDmitryToken && newDmitryToken !== oldDmitryToken);

    const revokedCheck = await reqJson(base, '/api/v1/auth/activate/inspect', {
      method: 'POST',
      body: { token: oldDmitryToken },
    });
    assert.equal(revokedCheck.status, 400);
    assert.equal(revokedCheck.json.code, 'ACTIVATION_TOKEN_REVOKED');

    const emailHist = await reqJson(base, `/api/v1/users/${reg2.json.id}/welcome-email`, { cookie });
    assert.equal(emailHist.status, 200, emailHist.text);
    assert.equal(emailHist.json.history.length, 2);
    assert.equal(emailHist.text.includes(newDmitryToken), false);

    // 5. Complete email link activation for ani@bebest.am, upload photo & update profile
    const inspectAni = await reqJson(base, '/api/v1/auth/activate/inspect', {
      method: 'POST',
      body: { token: aniActToken },
    });
    assert.equal(inspectAni.status, 200, inspectAni.text);
    assert.equal(inspectAni.json.email, 'ani@bebest.am');

    const emp1NewPw = 'ChangedAni#Pass2026!';
    const activateAni = await reqJson(base, '/api/v1/auth/activate', {
      method: 'POST',
      body: { token: aniActToken, password: emp1NewPw, confirmPassword: emp1NewPw },
    });
    assert.equal(activateAni.status, 200, activateAni.text);
    assert.equal(activateAni.json.activated, true);

    // Activation link is permanently single-use
    const replayAct = await reqJson(base, '/api/v1/auth/activate/inspect', {
      method: 'POST',
      body: { token: aniActToken },
    });
    assert.equal(replayAct.status, 400);
    assert.equal(replayAct.json.code, 'ACTIVATION_TOKEN_USED');

    const emp1Login = await reqJson(base, '/api/v1/login', {
      method: 'POST',
      body: { email: 'ani@bebest.am', password: emp1NewPw },
    });
    assert.equal(emp1Login.status, 200, emp1Login.text);
    const e1Cookie = extractCookieHeader('', emp1Login.headers['set-cookie']);
    const e1Csrf = emp1Login.json.csrfToken;

    // Minimal valid 1x1 PNG
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const upAv = await reqJson(base, '/api/v1/me/avatar', {
      method: 'PUT',
      cookie: e1Cookie,
      headers: { 'X-CSRF-Token': e1Csrf },
      body: { image: tinyPng },
    });
    assert.equal(upAv.status, 200, upAv.text);
    assert.equal(upAv.json.avatarVersion, 1);

    // Updating gender/nationality via PUT /api/employees/me preserves avatarVersion
    const selfUpd = await reqJson(base, '/api/v1/employees/me', {
      method: 'PUT',
      cookie: e1Cookie,
      headers: { 'X-CSRF-Token': e1Csrf },
      body: { gender: 'unspecified', nationality: 'EU', preferredLanguage: 'en' },
    });
    assert.equal(selfUpd.status, 200, selfUpd.text);
    assert.equal(selfUpd.json.gender, 'unspecified');
    assert.equal(selfUpd.json.nationality, 'EU');
    assert.equal(app.db.get('SELECT version FROM user_avatars WHERE user_id = ?', reg1.json.id).version, 1);

    // Resend-invite MUST be rejected once employee account is active
    const blockedResend = await reqJson(base, `/api/v1/users/${reg1.json.id}/resend-invite`, {
      method: 'POST',
      cookie,
      headers: { 'X-CSRF-Token': csrf },
      body: {},
    });
    assert.equal(blockedResend.status, 400);
    assert.equal(blockedResend.json.code, 'ACCOUNT_ALREADY_ACTIVATED');

    // 6. Stop SMTP server -> employee registration preserves account with inviteStatus='failed'
    await smtp.close();
    const regFail = await reqJson(base, '/api/v1/users', {
      method: 'POST',
      cookie,
      headers: { 'X-CSRF-Token': csrf },
      body: {
        name: 'Offline Smtp User',
        email: 'offline@bebest.am',
        access: 'employee',
        nationality: 'AM',
      },
    });
    assert.equal(regFail.status, 200, regFail.text);
    assert.equal(regFail.json.inviteStatus, 'failed');
    assert.equal(regFail.json.welcomeEmail.delivered, false);
    assert.ok(app.db.get("SELECT id FROM users WHERE email = 'offline@bebest.am'"));

    // H02: Decryption error sentinel must never overwrite valid/unreadable PII ciphertexts or return 500
    const brokenCid = 'enc:v1:invalidiv:invalidtag:invalidcipher';
    app.db.run(
      `INSERT INTO employee_profiles (user_id, phone_enc, address_enc, emergency_contact_enc, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET address_enc = excluded.address_enc`,
      reg1.json.id, '', brokenCid, '', reg1.json.id
    );
    const corruptedRead = await reqJson(base, '/api/v1/employees/me', { cookie: e1Cookie });
    assert.equal(corruptedRead.status, 200, corruptedRead.text);
    assert.equal(corruptedRead.json.address, '[DECRYPT_ERROR]');

    // Direct submission of '[DECRYPT_ERROR]' must be rejected with HTTP 400
    const blockedSentinel = await reqJson(base, '/api/v1/employees/me', {
      method: 'PUT',
      cookie: e1Cookie,
      headers: { 'X-CSRF-Token': e1Csrf },
      body: { address: '[DECRYPT_ERROR]' },
    });
    assert.equal(blockedSentinel.status, 400);

    // Updating another field while omitting unreadable address succeeds and keeps original ciphertext
    const safeSelfUpdate = await reqJson(base, '/api/v1/employees/me', {
      method: 'PUT',
      cookie: e1Cookie,
      headers: { 'X-CSRF-Token': e1Csrf },
      body: { phone: '+374 91 000111' },
    });
    assert.equal(safeSelfUpdate.status, 200, safeSelfUpdate.text);
    assert.equal(safeSelfUpdate.json.phone, '+374 91 000111');
    assert.equal(app.db.get('SELECT address_enc FROM employee_profiles WHERE user_id = ?', reg1.json.id).address_enc, brokenCid);

    const safeAdminUpdate = await reqJson(base, `/api/v1/employees/${reg1.json.id}`, {
      method: 'PUT',
      cookie,
      headers: { 'X-CSRF-Token': csrf },
      body: { department: 'Engineering', phone: '+374 91 000222' },
    });
    assert.equal(safeAdminUpdate.status, 200, safeAdminUpdate.text);
    assert.equal(safeAdminUpdate.json.phone, '+374 91 000222');
    assert.equal(app.db.get('SELECT address_enc FROM employee_profiles WHERE user_id = ?', reg1.json.id).address_enc, brokenCid);

    // H08: createApp boots cleanly in live HTTP + MySQL mode even with invalid optional SMTP_* env
    const mysqlH08 = createTestMysqlDb('h08');
    const dirH08 = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-h08-live-'));
    const appH08 = createApp({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      APP_URL: 'https://bebest.am',
      SMARTTECH_DATA_DIR: dirH08,
      ...mysqlH08.env,
      DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
      BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      ADMIN_EMAIL: 'admin@bebest.am',
      ADMIN_PASSWORD: adminPass,
      SMTP_HOST: 'mail.invalid',
      SMTP_PORT: '70000',
      SMTP_SECURE: 'broken',
      SMTP_CA_FILE: path.join(dirH08, 'missing-ca.pem'),
    });
    try {
      await appH08.start(0, '127.0.0.1');
      const h08Port = appH08.server.address().port;
      const h08Health = await reqJson(`http://127.0.0.1:${h08Port}`, '/api/v1/health');
      assert.equal(h08Health.status, 200);
      assert.equal(h08Health.json.ok, true);
    } finally {
      await appH08.stop().catch(() => {});
      mysqlH08.drop();
      fs.rmSync(dirH08, { recursive: true, force: true });
    }
  } finally {
    await app?.stop().catch(() => {});
    await smtp.close().catch(() => {});
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C01 & M03: email change revokes pending activations & M03 preserves old invite on SMTP failure and allows peer SA resend', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-c01-m03-'));
  const tlsFiles = makeSelfSignedCert(dir);
  const smtp = await startFakeSmtp({
    implicitTls: { key: fs.readFileSync(tlsFiles.key), cert: fs.readFileSync(tlsFiles.cert) },
    requireAuth: true,
  });
  const mysql = createTestMysqlDb('c01m03');
  let app;
  try {
    const adminPass = 'SuperStrong#Admin2026!';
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
      ADMIN_EMAIL: 'sa1@bebest.am',
      ADMIN_PASSWORD: adminPass,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtp.port),
      SMTP_SECURE: 'true',
      SMTP_USER: 'support@smarttechllc.am',
      SMTP_PASSWORD: 'SecretSmtp#MailPass!',
      SMTP_FROM_EMAIL: 'support@smarttechllc.am',
      SMTP_CA_FILE: tlsFiles.cert,
    });
    await app.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const saLogin = await reqJson(base, '/api/v1/login', { method: 'POST', body: { email: 'sa1@bebest.am', password: adminPass } });
    const saCookie = extractCookieHeader('', saLogin.headers['set-cookie']);
    const saCsrf = saLogin.json.csrfToken;

    // 1. Register pending employee -> capture invite #1
    const reg = await reqJson(base, '/api/v1/users', {
      method: 'POST',
      cookie: saCookie,
      headers: { 'X-CSRF-Token': saCsrf },
      body: { name: 'Token Lifecycle User', email: 'old-invite@bebest.am', access: 'employee', nationality: 'US' },
    });
    assert.equal(reg.status, 200, reg.text);
    const { text: mail1 } = decodeMimeBodies(smtp.messages.at(-1).data);
    const token1 = decodeURIComponent(/#activate=([A-Za-z0-9_.~-]+)/.exec(mail1)[1]);

    // 2. Register second Super Admin (pending_activation) -> peer SA resend works
    const sa2 = await reqJson(base, '/api/v1/users', {
      method: 'POST',
      cookie: saCookie,
      headers: { 'X-CSRF-Token': saCsrf },
      body: { name: 'Second SA', email: 'sa2@bebest.am', access: 'super_admin', nationality: 'US' },
    });
    assert.equal(sa2.status, 200, sa2.text);
    const saResend = await reqJson(base, `/api/v1/users/${sa2.json.id}/resend-invite`, {
      method: 'POST',
      cookie: saCookie,
      headers: { 'X-CSRF-Token': saCsrf },
      body: {},
    });
    assert.equal(saResend.status, 200, saResend.text);
    assert.equal(saResend.json.delivered, true);

    // 3. Stop SMTP & attempt resend on reg -> 502 failure must PRESERVE valid invite #1
    await smtp.close();
    const failedResend = await reqJson(base, `/api/v1/users/${reg.json.id}/resend-invite`, {
      method: 'POST',
      cookie: saCookie,
      headers: { 'X-CSRF-Token': saCsrf },
      body: {},
    });
    assert.equal(failedResend.status, 502);
    assert.equal(failedResend.json.code, 'SMTP_DELIVERY_FAILED');
    const stillValid = await reqJson(base, '/api/v1/auth/activate/inspect', {
      method: 'POST',
      body: { token: token1 },
    });
    assert.equal(stillValid.status, 200, stillValid.text);

    // 4. C01: Changing employee email atomically invalidates pending activation token #1
    const emailUpd = await reqJson(base, `/api/v1/users/${reg.json.id}`, {
      method: 'PUT',
      cookie: saCookie,
      headers: { 'X-CSRF-Token': saCsrf },
      body: { email: 'changed-email@bebest.am' },
    });
    assert.equal(emailUpd.status, 200, emailUpd.text);
    const oldInspect = await reqJson(base, '/api/v1/auth/activate/inspect', {
      method: 'POST',
      body: { token: token1 },
    });
    assert.equal(oldInspect.status, 400);
    assert.equal(oldInspect.json.code, 'ACTIVATION_TOKEN_REVOKED');
    const oldActivate = await reqJson(base, '/api/v1/auth/activate', {
      method: 'POST',
      body: { token: token1, password: 'Valid#UserPass2026!', confirmPassword: 'Valid#UserPass2026!' },
    });
    assert.equal(oldActivate.status, 400);
  } finally {
    await app?.stop().catch(() => {});
    await smtp.close().catch(() => {});
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
