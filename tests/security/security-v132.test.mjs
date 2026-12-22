import '../helpers/isolated-env.mjs';
// v1.3.2 Security Hardening regression tests (isolated temporary databases only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { generateTotpCode } from '../../src/auth/crypto.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { getClientIp, isAllowedHost, isHttpsRequest } from '../../src/core/http.mjs';
import { tlsOptionsFor } from '../../src/mail/mail.mjs';
import { runMigrations } from '../../src/db/migrate.mjs';
import { decodeBody, startFakeSmtp, waitFor } from '../helpers/smtp-fake.mjs';
import { makeSelfSignedCert } from '../helpers/tls-fixture.mjs';

const SA_EMAIL = 'sa@st.am';
const SA_PW = 'SuperAdmin#2026!';
const PW = 'StrongPass#2026';

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `smarttech-v132-${name}-`));
}

function baseEnv(dir, extra = {}) {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    SMARTTECH_DATA_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'cfg_only_placeholder',
    DB_USER: 'root',
    DB_PASSWORD: 'cfg-password',
    BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'),
    LOGS_DIR: path.join(dir, 'logs'),
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: SA_EMAIL,
    ADMIN_PASSWORD: SA_PW,
    ...extra,
  };
}

async function boot(name, extra = {}, { env = null, dir = null } = {}) {
  const d = dir || tmpDir(name);
  const ownsMysql = !env;
  const mysql = ownsMysql ? createTestMysqlDb('v132') : null;
  const e = env || baseEnv(d, { ...mysql.env, ...extra });
  const app = createApp(e, { skipMigrationBackup: true });
  const addr = await app.start(0, '127.0.0.1');
  return {
    app,
    dir: d,
    env: e,
    base: `http://127.0.0.1:${addr.port}`,
    async stop() { await app.stop(); },
    async close() {
      await app.stop();
      if (mysql) mysql.drop();
      fs.rmSync(d, { recursive: true, force: true });
    },
  };
}

async function req(base, method, url, { body, cookies = '', csrf = '', bearer = '', headers = {}, redirect = 'manual' } = {}) {
  const h = { 'X-Requested-With': 'fetch', ...headers };
  if (cookies) h.Cookie = cookies;
  if (csrf) h['X-CSRF-Token'] = csrf;
  if (bearer) h.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(base + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined, redirect });
  const setCookie = res.headers.getSetCookie?.() || [];
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, headers: res.headers, setCookie, data };
}

// fetch() silently replaces a caller-supplied Host header, so host-sensitive checks use node:http directly.
function rawGet(base, pathname, headers = {}) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: u.hostname, port: u.port, path: pathname, method: 'GET', headers, setHost: !('Host' in headers) }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* non-JSON response */ }
        resolve({ status: res.statusCode, headers: res.headers, json });
      });
    });
    r.on('error', reject);
    r.end();
  });
}

const jar = setCookie => setCookie.map(c => c.split(';')[0]).filter(c => !/=$/.test(c)).join('; ');

async function webLogin(base, email, password, headers = {}) {
  const r = await req(base, 'POST', '/api/login', { body: { email, password, clientType: 'web' }, headers });
  return { ...r, cookies: jar(r.setCookie), csrf: r.data?.csrfToken };
}

async function mobileLogin(base, email, password, headers = {}) {
  return req(base, 'POST', '/api/login', { body: { email, password, clientType: 'mobile' }, headers });
}

async function createUsers(ctx, sa, list) {
  const out = {};
  for (const [key, access] of list) {
    const r = await req(ctx.base, 'POST', '/api/users', {
      cookies: sa.cookies, csrf: sa.csrf,
      body: { name: key, email: `${key}@st.am`, access },
    });
    assert.equal(r.status, 200, `create ${key}: ${JSON.stringify(r.data)}`);
    setTestUserPassword(ctx.app.db, r.data.id, PW);
    out[key] = r.data;
  }
  return out;
}

const auditCount = (db, action, status = null) =>
  db.get(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = ?${status ? ' AND status = ?' : ''}`, ...(status ? [action, status] : [action])).n;

/* ------------------------------------------------------------------ */
test('MFA: re-setup cannot disable active MFA, needs password + current TOTP, staged secret, no TOTP replay', async () => {
  const ctx = await boot('mfa');
  try {
    const sa = await webLogin(ctx.base, SA_EMAIL, SA_PW);
    const { e1 } = await createUsers(ctx, sa, [['e1', 'employee']]);
    const db = ctx.app.db;
    const timePasses = () => db.run('UPDATE users SET mfa_last_used_step = NULL WHERE id = ?', e1.id);

    const a = (await mobileLogin(ctx.base, 'e1@st.am', PW)).data;
    const b = (await mobileLogin(ctx.base, 'e1@st.am', PW)).data;

    assert.equal((await req(ctx.base, 'POST', '/api/auth/mfa/setup', { bearer: a.accessToken, body: {} })).status, 400);
    assert.equal((await req(ctx.base, 'POST', '/api/auth/mfa/setup', { bearer: a.accessToken, body: { currentPassword: 'Wrong#Pass2026' } })).status, 400);
    const s1 = await req(ctx.base, 'POST', '/api/auth/mfa/setup', { bearer: a.accessToken, body: { currentPassword: PW } });
    assert.equal(s1.status, 200);
    assert.equal(db.get('SELECT mfa_enabled FROM users WHERE id = ?', e1.id).mfa_enabled, 0, 'Setup alone must not change MFA state');

    const c1 = generateTotpCode(s1.data.secret);
    const conf = await req(ctx.base, 'POST', '/api/auth/mfa/confirm', { bearer: a.accessToken, body: { code: c1 } });
    assert.equal(conf.status, 200);
    assert.equal(conf.data.recoveryCodes.length, 8);
    assert.equal((await req(ctx.base, 'GET', '/api/state', { bearer: b.accessToken })).status, 401, 'Other sessions are revoked after MFA change');
    assert.equal((await req(ctx.base, 'GET', '/api/state', { bearer: a.accessToken })).status, 200, 'Current session survives');

    // TOTP replay: the confirm code cannot be reused for a login challenge
    const ch1 = await mobileLogin(ctx.base, 'e1@st.am', PW);
    assert.equal(ch1.data.mfaRequired, true);
    const replay = await req(ctx.base, 'POST', '/api/auth/mfa/verify', { body: { challengeId: ch1.data.challengeId, code: c1 } });
    assert.equal(replay.status, 401, 'A TOTP code must not be accepted twice');
    const nextCode = generateTotpCode(s1.data.secret, Date.now() + 30_000);
    const ok1 = await req(ctx.base, 'POST', '/api/auth/mfa/verify', { body: { challengeId: ch1.data.challengeId, code: nextCode } });
    assert.equal(ok1.status, 200);
    const ch2 = await mobileLogin(ctx.base, 'e1@st.am', PW);
    assert.equal((await req(ctx.base, 'POST', '/api/auth/mfa/verify', { body: { challengeId: ch2.data.challengeId, code: nextCode } })).status, 401);

    // The original vulnerability: calling setup again must NOT disable MFA or swap the secret
    const encBefore = db.get('SELECT mfa_secret_enc FROM users WHERE id = ?', e1.id).mfa_secret_enc;
    timePasses();
    const noCode = await req(ctx.base, 'POST', '/api/auth/mfa/setup', { bearer: ok1.data.accessToken, body: { currentPassword: PW } });
    assert.equal(noCode.status, 400, 'Replacing MFA requires a valid current TOTP code');
    const after = db.get('SELECT mfa_enabled, mfa_secret_enc FROM users WHERE id = ?', e1.id);
    assert.equal(after.mfa_enabled, 1);
    assert.equal(after.mfa_secret_enc, encBefore);

    timePasses();
    const s2 = await req(ctx.base, 'POST', '/api/auth/mfa/setup', {
      bearer: ok1.data.accessToken, body: { currentPassword: PW, code: generateTotpCode(s1.data.secret) },
    });
    assert.equal(s2.status, 200);
    assert.equal(s2.data.replacing, true);
    assert.equal(db.get('SELECT mfa_secret_enc FROM users WHERE id = ?', e1.id).mfa_secret_enc, encBefore, 'Old secret stays active until confirmation');
    timePasses();
    const ch3 = await mobileLogin(ctx.base, 'e1@st.am', PW);
    assert.equal((await req(ctx.base, 'POST', '/api/auth/mfa/verify', { body: { challengeId: ch3.data.challengeId, code: generateTotpCode(s1.data.secret) } })).status, 200);

    // Pending secret expires
    db.run('UPDATE users SET mfa_pending_expires_at = ? WHERE id = ?', Date.now() - 1, e1.id);
    timePasses();
    const expired = await req(ctx.base, 'POST', '/api/auth/mfa/confirm', { bearer: ok1.data.accessToken, body: { code: generateTotpCode(s2.data.secret) } });
    assert.equal(expired.status, 400);

    // Full replacement: new secret works, old secret no longer does
    timePasses();
    const s3 = await req(ctx.base, 'POST', '/api/auth/mfa/setup', {
      bearer: ok1.data.accessToken, body: { currentPassword: PW, code: generateTotpCode(s1.data.secret) },
    });
    timePasses();
    const conf3 = await req(ctx.base, 'POST', '/api/auth/mfa/confirm', { bearer: ok1.data.accessToken, body: { code: generateTotpCode(s3.data.secret) } });
    assert.equal(conf3.status, 200);
    timePasses();
    const ch4 = await mobileLogin(ctx.base, 'e1@st.am', PW);
    assert.equal((await req(ctx.base, 'POST', '/api/auth/mfa/verify', { body: { challengeId: ch4.data.challengeId, code: generateTotpCode(s1.data.secret) } })).status, 401);
    timePasses();
    assert.equal((await req(ctx.base, 'POST', '/api/auth/mfa/verify', { body: { challengeId: ch4.data.challengeId, code: generateTotpCode(s3.data.secret) } })).status, 200);

    // Disabling needs password AND code
    assert.equal((await req(ctx.base, 'POST', '/api/auth/mfa/disable', { bearer: ok1.data.accessToken, body: { currentPassword: PW } })).status, 400);

    // Audit trail
    assert.ok(auditCount(db, 'auth.mfa_setup_started') >= 3);
    assert.equal(auditCount(db, 'auth.mfa_enabled'), 1);
    assert.equal(auditCount(db, 'auth.mfa_replaced'), 1);
    assert.ok(auditCount(db, 'auth.mfa_setup_denied', 'denied') >= 3);
  } finally {
    await ctx.close();
  }
});

/* ------------------------------------------------------------------ */
test('RBAC: strict hierarchy for security operations, no self-escalation, last Super Admin protected, no reset token in responses', async () => {
  const ctx = await boot('rbac');
  try {
    const sa = await webLogin(ctx.base, SA_EMAIL, SA_PW);
    const u = await createUsers(ctx, sa, [
      ['sa2', 'super_admin'], ['a1', 'admin'], ['a2', 'admin'], ['h1', 'hr'], ['h2', 'hr'], ['m1', 'manager'], ['e1', 'employee'],
    ]);
    const tok = {};
    for (const k of ['a1', 'h1', 'm1', 'e1']) tok[k] = (await mobileLogin(ctx.base, `${k}@st.am`, PW)).data.accessToken;
    const call = (who, method, url, body) => req(ctx.base, method, url, { bearer: tok[who], body });
    const asSa = (method, url, body) => req(ctx.base, method, url, { cookies: sa.cookies, csrf: sa.csrf, body });

    // Manager / Employee: no account management at all
    assert.equal((await call('m1', 'POST', `/api/users/${u.e1.id}/password-reset`)).status, 403);
    assert.equal((await call('m1', 'PUT', `/api/users/${u.e1.id}`, { email: 'x@evil.test' })).status, 403);
    assert.equal((await call('e1', 'PUT', `/api/users/${u.e1.id}`, { access: 'super_admin' })).status, 403);

    // Admin: cannot create or manage admins, cannot escalate itself
    assert.equal((await call('a1', 'POST', '/api/users', { name: 'X', email: 'x@st.am', access: 'admin' })).status, 403);
    assert.equal((await call('a1', 'POST', '/api/users', { name: 'Y', email: 'y@st.am', access: 'hr' })).status, 200);
    for (const [m, url, body] of [
      ['PUT', `/api/users/${u.a2.id}`, { name: 'Hijack' }],
      ['PUT', `/api/users/${u.a2.id}`, { access: 'employee' }],
      ['PUT', `/api/users/${u.a2.id}`, { email: 'attacker@evil.test' }],
      ['POST', `/api/users/${u.a2.id}/password-reset`],
      ['POST', `/api/users/${u.a2.id}/unlock`],
      ['POST', `/api/users/${u.a2.id}/revoke-sessions`],
      ['POST', `/api/users/${u.a2.id}/mfa-reset`],
      ['PUT', `/api/users/${u.a1.id}`, { access: 'super_admin' }],
      ['PUT', `/api/users/${u.sa2.id}`, { name: 'x' }],
    ]) {
      const r = await call('a1', m, url, body);
      assert.equal(r.status, 403, `admin ${m} ${url} ${JSON.stringify(body)} -> ${r.status}`);
    }
    assert.equal((await call('a1', 'PUT', `/api/users/${u.h1.id}`, { title: 'HR lead' })).status, 200);

    // HR: manages only managers/employees
    for (const [m, url, body] of [
      ['PUT', `/api/users/${u.h2.id}`, { name: 'x' }],
      ['POST', `/api/users/${u.h2.id}/unlock`],
      ['POST', `/api/users/${u.h2.id}/password-reset`],
      ['PUT', `/api/users/${u.a1.id}`, { email: 'evil@evil.test' }],
      ['PUT', `/api/users/${u.e1.id}`, { access: 'hr' }],
      ['POST', '/api/users', { name: 'Z', email: 'z@st.am', access: 'hr' }],
    ]) {
      const r = await call('h1', m, url, body);
      assert.equal(r.status, 403, `hr ${m} ${url} -> ${r.status}`);
    }
    assert.equal((await call('h1', 'PUT', `/api/users/${u.m1.id}`, { access: 'employee' })).status, 200);
    assert.equal((await call('h1', 'POST', `/api/users/${u.e1.id}/unlock`)).status, 200);

    // Super Admin vs peer Super Admin: no credential takeover, but defensive actions allowed
    assert.equal((await asSa('POST', `/api/users/${u.sa2.id}/password-reset`)).status, 403);
    assert.equal((await asSa('PUT', `/api/users/${u.sa2.id}`, { email: 'other@st.am' })).status, 403);
    assert.equal((await asSa('PUT', `/api/users/${u.sa2.id}`, { password: 'NewStrong#2026x' })).status, 403);
    assert.equal((await asSa('POST', `/api/users/${u.sa2.id}/mfa-reset`)).status, 403);
    assert.equal((await asSa('POST', `/api/users/${u.sa2.id}/revoke-sessions`)).status, 200);
    assert.equal((await asSa('PUT', `/api/users/${u.sa2.id}`, { active: 0 })).status, 200);

    // Last active Super Admin cannot be demoted or disabled (not even by itself)
    const saId = ctx.app.db.get('SELECT id FROM users WHERE email = ?', SA_EMAIL).id;
    assert.equal((await asSa('PUT', `/api/users/${saId}`, { access: 'admin' })).status, 400);
    assert.equal((await asSa('PUT', `/api/users/${saId}`, { active: 0 })).status, 400);
    assert.equal(ctx.app.db.get("SELECT COUNT(*) AS n FROM users WHERE access = 'super_admin' AND active = 1").n, 1);

    // Password reset never returns the token (SMTP not configured here => 503, nothing stored)
    const rs = await asSa('POST', `/api/users/${u.e1.id}/password-reset`);
    assert.equal(rs.status, 503);
    assert.equal(rs.data.resetToken, undefined);
    assert.equal(JSON.stringify(rs.data).match(/token/i), null);

    assert.ok(auditCount(ctx.app.db, 'user.password_reset_denied', 'denied') >= 2);
  } finally {
    await ctx.close();
  }
});

/* ------------------------------------------------------------------ */
test('Login protection: distributed attack cannot lock out Super Admin; trusted device keeps access; progressive delay per IP+account', async () => {
  const ctx = await boot('lockout', { TRUST_PROXY: '1' });
  try {
    const db = ctx.app.db;
    const owner = await webLogin(ctx.base, SA_EMAIL, SA_PW, { 'X-Forwarded-For': '198.51.100.7' });
    assert.equal(owner.status, 200);
    const deviceCookie = owner.setCookie.find(c => c.startsWith('dt='));
    assert.ok(deviceCookie && /HttpOnly/i.test(deviceCookie) && /SameSite=Strict/i.test(deviceCookie));
    const dt = deviceCookie.split(';')[0];

    // Distributed attack: 1 wrong password from each of 25 different IPs
    for (let i = 1; i <= 25; i++) {
      const r = await req(ctx.base, 'POST', '/api/login', {
        body: { email: SA_EMAIL, password: `Wrong#${i}Pass`, clientType: 'web' },
        headers: { 'X-Forwarded-For': `203.0.113.${i}` },
      });
      assert.ok([401, 429].includes(r.status));
      if (i > 20) assert.equal(r.data.code, 'ACCOUNT_PROTECTED');
    }
    assert.equal(auditCount(db, 'auth.suspicious_activity'), 1);
    assert.equal(auditCount(db, 'auth.suspicious_login_notice', 'failure'), 1, 'Notice attempted (SMTP not configured => recorded as failure)');

    // Attacker with the right password from a new device is still refused
    const attacker = await webLogin(ctx.base, SA_EMAIL, SA_PW, { 'X-Forwarded-For': '203.0.113.200' });
    assert.equal(attacker.status, 429);
    // Owner on a previously used device logs in normally, even from a new network
    const viaTrusted = await req(ctx.base, 'POST', '/api/login', {
      body: { email: SA_EMAIL, password: SA_PW, clientType: 'web' },
      cookies: dt,
      headers: { 'X-Forwarded-For': '192.0.2.44' },
    });
    assert.equal(viaTrusted.status, 200, JSON.stringify(viaTrusted.data));
    assert.equal(db.get('SELECT locked_until FROM users WHERE email = ?', SA_EMAIL).locked_until, null, 'No global account lock');

    // Progressive delay for a single (IP, account) pair, then a temporary block of that pair only
    const ip = { 'X-Forwarded-For': '203.0.113.250' };
    const statuses = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await req(ctx.base, 'POST', '/api/login', { body: { email: 'nobody@st.am', password: 'Wrong#Pass1', clientType: 'web' }, headers: ip })).status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 429]);
  } finally {
    await ctx.close();
  }
});

/* ------------------------------------------------------------------ */
test('Mandatory MFA for privileged roles: restricted session only, no refresh token, existing sessions restricted, safe enrolment', async () => {
  const dir = tmpDir('mandatory');
  const mysql = createTestMysqlDb('v132m');
  const env = baseEnv(dir, { ...mysql.env, REQUIRE_MFA_FOR_PRIVILEGED: '0' });
  let ctx = await boot('mandatory', {}, { env, dir });
  try {
    const sa = await webLogin(ctx.base, SA_EMAIL, SA_PW);
    await createUsers(ctx, sa, [['a1', 'admin'], ['h1', 'hr'], ['e1', 'employee']]);
    const oldAdmin = (await mobileLogin(ctx.base, 'a1@st.am', PW)).data;
    assert.ok(oldAdmin.refreshToken);
    await ctx.stop();

    // Policy switched on for an existing installation
    env.REQUIRE_MFA_FOR_PRIVILEGED = '1';
    ctx = await boot('mandatory', {}, { env, dir });

    const st = await req(ctx.base, 'GET', '/api/state', { bearer: oldAdmin.accessToken });
    assert.equal(st.status, 403);
    assert.equal(st.data.code, 'MFA_SETUP_REQUIRED');
    assert.equal((await req(ctx.base, 'GET', '/api/employees', { bearer: oldAdmin.accessToken })).status, 403);
    const oldRefresh = await req(ctx.base, 'POST', '/api/auth/refresh', { body: { refreshToken: oldAdmin.refreshToken } });
    assert.equal(oldRefresh.status, 403);
    const me = await req(ctx.base, 'GET', '/api/auth/me', { bearer: oldAdmin.accessToken });
    assert.equal(me.data.mfaSetupRequired, true);

    // Employees are not affected
    const emp = (await mobileLogin(ctx.base, 'e1@st.am', PW)).data;
    assert.equal(emp.mfaSetupRequired, false);
    assert.equal((await req(ctx.base, 'GET', '/api/state', { bearer: emp.accessToken })).status, 200);

    // Fresh privileged login => restricted session without refresh token
    const r = (await mobileLogin(ctx.base, 'a1@st.am', PW)).data;
    assert.equal(r.mfaSetupRequired, true);
    assert.equal(r.refreshToken, undefined);
    assert.ok(r.expiresIn <= 15 * 60);
    const sess = ctx.app.db.get("SELECT mfa_restricted, refresh_token_hash, expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = 'a1@st.am' ORDER BY s.created_at DESC LIMIT 1");
    assert.equal(sess.mfa_restricted, 1);
    assert.equal(sess.refresh_token_hash, null);
    assert.ok(sess.expires_at <= Date.now() + 15 * 60_000 + 1000);
    for (const [m, url] of [['GET', '/api/state'], ['GET', '/api/employees'], ['GET', '/api/admin/audit-logs'], ['POST', '/api/projects'], ['GET', '/api/files']]) {
      const x = await req(ctx.base, m, url, { bearer: r.accessToken, body: m === 'POST' ? { name: 'P' } : undefined });
      assert.equal(x.status, 403, `${m} ${url} must be blocked in restricted session (got ${x.status})`);
    }
    assert.equal((await req(ctx.base, 'POST', '/api/auth/mfa/disable', { bearer: r.accessToken, body: {} })).status, 403);

    // Enrolment inside the restricted session yields a full session; restricted token is revoked
    const s = await req(ctx.base, 'POST', '/api/auth/mfa/setup', { bearer: r.accessToken, body: { currentPassword: PW } });
    assert.equal(s.status, 200);
    const c = await req(ctx.base, 'POST', '/api/auth/mfa/confirm', { bearer: r.accessToken, body: { code: generateTotpCode(s.data.secret) } });
    assert.equal(c.status, 200);
    assert.equal(c.data.mfaSetupRequired, false);
    assert.ok(c.data.refreshToken);
    assert.equal((await req(ctx.base, 'GET', '/api/state', { bearer: r.accessToken })).status, 401);
    assert.equal((await req(ctx.base, 'GET', '/api/state', { bearer: c.data.accessToken })).status, 200);
    assert.equal((await req(ctx.base, 'GET', '/api/state', { bearer: oldAdmin.accessToken })).status, 401, 'Pre-existing sessions are revoked after enrolment');
    assert.equal((await req(ctx.base, 'POST', '/api/auth/mfa/disable', { bearer: c.data.accessToken, body: {} })).status, 403, 'Privileged users cannot disable mandatory MFA');

    // Web (cookie) flow for the Super Admin: no lock-out, enrolment through the restricted session
    const w = await webLogin(ctx.base, SA_EMAIL, SA_PW);
    assert.equal(w.data.mfaSetupRequired, true);
    assert.equal((await req(ctx.base, 'GET', '/api/state', { cookies: w.cookies })).status, 403);
    const ws = await req(ctx.base, 'POST', '/api/auth/mfa/setup', { cookies: w.cookies, csrf: w.csrf, body: { currentPassword: SA_PW } });
    assert.equal(ws.status, 200);
    const wc = await req(ctx.base, 'POST', '/api/auth/mfa/confirm', { cookies: w.cookies, csrf: w.csrf, body: { code: generateTotpCode(ws.data.secret) } });
    assert.equal(wc.status, 200);
    const fullCookies = jar(wc.setCookie);
    assert.ok(fullCookies.includes('sid='));
    assert.equal((await req(ctx.base, 'GET', '/api/state', { cookies: fullCookies })).status, 200);
    assert.equal((await req(ctx.base, 'GET', '/api/state', { cookies: w.cookies })).status, 401);
  } finally {
    await ctx.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
test('Proxy headers: X-Forwarded-* trusted only from trusted peers; Host allow-list; HTTPS redirect without open redirect', async () => {
  const fakeReq = (remoteAddress, headers = {}, encrypted = false) => ({ socket: { remoteAddress, encrypted }, headers });
  const dir = tmpDir('proxy');
  try {
    const cfgOff = loadConfig(baseEnv(dir));
    assert.equal(getClientIp(cfgOff, fakeReq('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' })), '127.0.0.1');
    assert.equal(isHttpsRequest(cfgOff, fakeReq('127.0.0.1', { 'x-forwarded-proto': 'https' })), false);

    const cfg = loadConfig(baseEnv(dir, { TRUST_PROXY: '1' }));
    assert.equal(getClientIp(cfg, fakeReq('127.0.0.1', { 'x-forwarded-for': '1.1.1.1, 203.0.113.9' })), '203.0.113.9', 'Right-most untrusted hop wins');
    assert.equal(getClientIp(cfg, fakeReq('::ffff:127.0.0.1', { 'x-forwarded-for': '203.0.113.9, 127.0.0.1' })), '203.0.113.9');
    assert.equal(getClientIp(cfg, fakeReq('10.0.0.5', { 'x-forwarded-for': '203.0.113.9' })), '10.0.0.5', 'Untrusted peer cannot spoof');
    assert.equal(getClientIp(cfg, fakeReq(undefined, { 'x-forwarded-for': '203.0.113.9' })), '203.0.113.9', 'Passenger unix socket is a trusted peer');
    assert.equal(getClientIp(cfg, fakeReq('127.0.0.1', { 'x-forwarded-for': 'garbage, 203.0.113.9' })), '203.0.113.9');
    assert.equal(getClientIp(cfg, fakeReq('127.0.0.1', { 'x-forwarded-for': '203.0.113.9, not-an-ip' })), '127.0.0.1');
    assert.equal(isHttpsRequest(cfg, fakeReq('10.0.0.5', { 'x-forwarded-proto': 'https' })), false);
    assert.equal(isHttpsRequest(cfg, fakeReq('127.0.0.1', { 'x-forwarded-proto': 'https' })), true);
    assert.equal(isHttpsRequest(cfg, fakeReq('127.0.0.1', { 'x-forwarded-proto': 'https, http' })), false);

    const cfgProdLike = loadConfig(baseEnv(dir, { TRUST_PROXY: '1', APP_URL: 'https://pm.example.test' }));
    assert.equal(isAllowedHost(cfgProdLike, fakeReq('127.0.0.1', { host: 'pm.example.test' })), true);
    assert.equal(isAllowedHost(cfgProdLike, fakeReq('127.0.0.1', { host: 'evil.test' })), false);
    assert.equal(isAllowedHost(cfgProdLike, fakeReq('127.0.0.1', { host: '127.0.0.1:3000' })), true);
    assert.equal(isAllowedHost(cfgProdLike, fakeReq('127.0.0.1', { host: 'pm.example.test', 'x-forwarded-host': 'evil.test' })), false);
    assert.equal(isAllowedHost(cfgProdLike, fakeReq('10.0.0.5', { host: 'evil.test', 'x-forwarded-host': 'pm.example.test' })), false);
    assert.throws(() => loadConfig(baseEnv(dir, { TRUSTED_PROXIES: 'proxy.example.com' })), /literal IP/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Production instance (behind trusted loopback proxy)
  const prodEnv = { NODE_ENV: 'production', APP_URL: 'https://pm.example.test', TRUST_PROXY: '1', REQUIRE_MFA_FOR_PRIVILEGED: '0' };
  const prod = await boot('proxy-prod', prodEnv);
  try {
    const host = { Host: 'pm.example.test' };
    assert.equal((await rawGet(prod.base, '/api/health', { Host: 'evil.test', 'X-Forwarded-Proto': 'https' })).status, 421);
    assert.equal((await rawGet(prod.base, '/api/health', { Host: 'pm.example.test', 'X-Forwarded-Host': 'evil.test', 'X-Forwarded-Proto': 'https' })).status, 421);
    const redir = await rawGet(prod.base, '/projects?x=1', host);
    assert.equal(redir.status, 308);
    assert.equal(redir.headers.location, 'https://pm.example.test/projects?x=1');
    const openRedir = await rawGet(prod.base, '//evil.test/steal', host);
    assert.equal(openRedir.status, 308);
    assert.ok(openRedir.headers.location.startsWith('https://pm.example.test/'), openRedir.headers.location);
    const ok = await rawGet(prod.base, '/api/health', { ...host, 'X-Forwarded-Proto': 'https' });
    assert.equal(ok.status, 200);
    assert.ok(ok.headers['strict-transport-security']);
  } finally {
    await prod.close();
  }

  // Production instance that does NOT trust the peer: forged X-Forwarded-Proto cannot bypass the redirect,
  // and rotating X-Forwarded-For cannot bypass login rate limiting.
  const strict = await boot('proxy-strict', { NODE_ENV: 'production', APP_URL: 'https://pm.example.test', REQUIRE_MFA_FOR_PRIVILEGED: '0' });
  try {
    const forged = await rawGet(strict.base, '/api/health', { Host: 'pm.example.test', 'X-Forwarded-Proto': 'https' });
    assert.equal(forged.status, 308);
  } finally {
    await strict.close();
  }
  const rl = await boot('proxy-rl');
  try {
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const r = await req(rl.base, 'POST', '/api/login', {
        body: { email: SA_EMAIL, password: 'Wrong#Pass1', clientType: 'web' },
        headers: { 'X-Forwarded-For': `198.51.100.${i + 1}` },
      });
      statuses.push(r.status);
      rl.app.db.run("UPDATE login_rate_limits SET blocked_until = NULL WHERE bucket_key LIKE 'pair:%' AND attempts < 5");
    }
    assert.equal(statuses[5], 429, 'Spoofed X-Forwarded-For must not create fresh rate-limit buckets');
    const ips = rl.app.db.all("SELECT DISTINCT ip_address FROM audit_logs WHERE action = 'auth.login_failed'").map(r => r.ip_address);
    assert.deepEqual(ips, ['127.0.0.1']);
  } finally {
    await rl.close();
  }

  // Production domain migration (https://bebest.am): rejects legacy/alien hosts (421 MISDIRECTED_REQUEST),
  // normalizes CORS_ORIGINS / ALLOWED_HOSTS URL entries, supports trusted X-Forwarded-Host, and issues reset links on bebest.am.
  const domEnv = {
    NODE_ENV: 'production',
    APP_URL: 'https://bebest.am',
    API_URL: 'https://bebest.am/api/v1',
    CORS_ORIGINS: 'https://bebest.am/',
    ALLOWED_HOSTS: 'https://www.bebest.am',
    TRUST_PROXY: '1',
    TRUSTED_PROXIES: '127.0.0.1,::1',
    COOKIE_SECURE: '1',
    REQUIRE_MFA_FOR_PRIVILEGED: '0',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: '2525',
    SMTP_SECURE: 'none',
    SMTP_FROM: 'Smart Tech PM <no-reply@bebest.am>',
  };
  const dom = await boot('domain-bebest', domEnv);
  try {
    const okHost = await rawGet(dom.base, '/api/v1/health', { Host: 'bebest.am', 'X-Forwarded-Proto': 'https' });
    assert.equal(okHost.status, 200);
    assert.equal(okHost.json.ok, true);

    const oldDomain = await rawGet(dom.base, '/api/v1/health', { Host: 'retired.example.invalid', 'X-Forwarded-Proto': 'https' });
    assert.equal(oldDomain.status, 421);
    assert.equal(oldDomain.json.code, 'MISDIRECTED_REQUEST');

    const redirHttp = await rawGet(dom.base, '/api/v1/health', { Host: 'bebest.am', 'X-Forwarded-Proto': 'http' });
    assert.equal(redirHttp.status, 308);
    assert.equal(redirHttp.headers.location, 'https://bebest.am/api/v1/health');

    const preflight = await rawGet(dom.base, '/api/v1/state', {
      Host: 'bebest.am',
      Origin: 'https://bebest.am',
      'X-Forwarded-Proto': 'https',
    });
    assert.equal(preflight.headers['access-control-allow-origin'], 'https://bebest.am');

    const proxiedCorsOk = await rawGet(dom.base, '/api/v1/health', {
      Host: '127.0.0.1:3000',
      'X-Forwarded-Host': 'bebest.am',
      Origin: 'https://bebest.am',
      'X-Forwarded-Proto': 'https',
    });
    assert.equal(proxiedCorsOk.status, 200);
    assert.equal(proxiedCorsOk.headers['access-control-allow-origin'], 'https://bebest.am');

    const badCors = await rawGet(dom.base, '/api/v1/health', {
      Host: 'bebest.am',
      Origin: 'https://evil.test',
      'X-Forwarded-Proto': 'https',
    });
    assert.equal(badCors.status, 403);

    const normalizedAllowed = await rawGet(dom.base, '/api/v1/health', {
      Host: 'www.bebest.am',
      'X-Forwarded-Proto': 'https',
    });
    assert.equal(normalizedAllowed.status, 200);

    const cfgReset = loadConfig({ ...dom.env, DATA_ENCRYPTION_KEY: 'a'.repeat(64), AUTH_TOKEN_SECRET: 'b'.repeat(64), BACKUP_ENCRYPTION_KEY: 'c'.repeat(64) });
    assert.equal(cfgReset.appOrigin, 'https://bebest.am');
    assert.ok(cfgReset.corsOrigins.has('https://bebest.am'));
    assert.ok(cfgReset.allowedHosts.has('bebest.am'));
    assert.ok(cfgReset.allowedHosts.has('www.bebest.am'));
  } finally {
    await dom.close();
  }
});

/* ------------------------------------------------------------------ */
test('Password recovery by e-mail: one-time hashed tokens, no enumeration, MFA kept, sessions revoked, SMTP TLS verification', async () => {
  const smtp = await startFakeSmtp({ requireAuth: true });
  const smtpPassword = 'Smtp-Secret-Value-123';
  const ctx = await boot('smtp', {
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'none',
    SMTP_USER: 'mailer@smarttech.test', SMTP_PASSWORD: smtpPassword, SMTP_FROM: 'Смарт Тех PM <no-reply@smarttech.test>',
  });
  try {
    const db = ctx.app.db;
    const sa = await webLogin(ctx.base, SA_EMAIL, SA_PW);
    const { e1 } = await createUsers(ctx, sa, [['e1', 'employee']]);
    assert.equal((await req(ctx.base, 'GET', '/api/auth/password-reset/status')).data.emailDelivery, true);

    // Enable MFA for e1, keep a live session to verify revocation later
    const live = (await mobileLogin(ctx.base, 'e1@st.am', PW)).data;
    const s = await req(ctx.base, 'POST', '/api/auth/mfa/setup', { bearer: live.accessToken, body: { currentPassword: PW } });
    await req(ctx.base, 'POST', '/api/auth/mfa/confirm', { bearer: live.accessToken, body: { code: generateTotpCode(s.data.secret) } });

    const beforeReset = smtp.messages.length;
    const known = await req(ctx.base, 'POST', '/api/auth/password-reset/request', { body: { email: 'e1@st.am' } });
    const unknown = await req(ctx.base, 'POST', '/api/auth/password-reset/request', { body: { email: 'ghost@st.am' } });
    assert.equal(known.status, 200);
    assert.deepEqual(unknown.data, known.data, 'Same answer for existing and unknown addresses');
    const msg = await waitFor(() => smtp.messages.slice(beforeReset).find(m => m.to.includes('<e1@st.am>')));
    await new Promise(r => setTimeout(r, 200));
    assert.equal(smtp.messages.filter(m => m.to.includes('<ghost@st.am>')).length, 0);
    assert.ok(/Subject: =\?UTF-8\?B\?/.test(msg.data));
    assert.equal(smtp.authAttempts[0].user, 'mailer@smarttech.test');
    const text = decodeBody(msg.data);
    const token = decodeURIComponent(/#reset-token=([^\s]+)/.exec(text)[1]);

    // Only the hash is stored; token appears in no audit entry and in no API response
    assert.equal(db.get('SELECT COUNT(*) AS n FROM password_resets WHERE token_hash = ?', token).n, 0);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM audit_logs WHERE details_json LIKE ?', `%${token}%`).n, 0);

    const done = await req(ctx.base, 'POST', '/api/auth/password-reset/confirm', { body: { token, newPassword: 'BrandNew#Pass2026' } });
    assert.equal(done.status, 200);
    assert.equal((await req(ctx.base, 'POST', '/api/auth/password-reset/confirm', { body: { token, newPassword: 'Other#Pass20266' } })).status, 400, 'single use');
    assert.equal((await req(ctx.base, 'GET', '/api/state', { bearer: live.accessToken })).status, 401, 'sessions revoked after reset');
    const relog = await mobileLogin(ctx.base, 'e1@st.am', 'BrandNew#Pass2026');
    assert.equal(relog.data.mfaRequired, true, 'MFA stays enabled after password reset');

    // Per-account hourly limit: the 4th request in an hour sends nothing (answer unchanged)
    const before = smtp.messages.length;
    for (let i = 0; i < 3; i++) await req(ctx.base, 'POST', '/api/auth/password-reset/request', { body: { email: 'e1@st.am' } });
    await waitFor(() => smtp.messages.length - before >= 2);
    await new Promise(r => setTimeout(r, 250));
    assert.equal(smtp.messages.length - before, 2);

    // Admin-initiated reset: delivered to the employee only, token never in the response
    db.run("DELETE FROM login_rate_limits WHERE bucket_key LIKE 'reset:%'");
    const adm = await req(ctx.base, 'POST', `/api/users/${e1.id}/password-reset`, { cookies: sa.cookies, csrf: sa.csrf });
    assert.equal(adm.status, 200);
    assert.equal(adm.data.delivered, true);
    assert.equal(JSON.stringify(adm.data).includes('resetToken'), false);

    // SMTP secret never leaks through status endpoints
    const status = await req(ctx.base, 'GET', '/api/admin/system/status', { cookies: sa.cookies });
    assert.equal(status.data.smtpConfigured, true);
    assert.equal(JSON.stringify(status.data).includes(smtpPassword), false);
    assert.equal(JSON.stringify(ctx.app.cfg).includes(smtpPassword), false);
  } finally {
    await ctx.close();
    await smtp.close();
  }

  // STARTTLS is mandatory: a server that does not offer it gets nothing (and the token is invalidated)
  const plain = await startFakeSmtp();
  const noTls = await boot('smtp-notls', { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(plain.port), SMTP_SECURE: 'starttls', SMTP_FROM: 'no-reply@smarttech.test' });
  try {
    const sa = await webLogin(noTls.base, SA_EMAIL, SA_PW);
    const { e1 } = await createUsers(noTls, sa, [['e1', 'employee']]);
    const r = await req(noTls.base, 'POST', `/api/users/${e1.id}/password-reset`, { cookies: sa.cookies, csrf: sa.csrf });
    assert.equal(r.status, 502);
    assert.equal(r.data.code, 'SMTP_DELIVERY_FAILED');
    assert.equal(plain.messages.length, 0);
    assert.equal(noTls.app.db.get('SELECT COUNT(*) AS n FROM password_resets WHERE used_at IS NULL').n, 0);
  } finally {
    await noTls.close();
    await plain.close();
  }

  // Certificate verification: untrusted certificate is refused; trusted CA (SMTP_CA_FILE) works for TLS and STARTTLS
  const certDir = tmpDir('smtp-cert');
  const { key, cert } = makeSelfSignedCert(certDir);
  const tlsOpts = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  const tlsServer = await startFakeSmtp({ implicitTls: tlsOpts });
  const stServer = await startFakeSmtp({ starttls: tlsOpts });
  try {
    for (const [name, extra, server, expected] of [
      ['untrusted', { SMTP_PORT: String(tlsServer.port), SMTP_SECURE: 'tls' }, tlsServer, 502],
      ['trusted-tls', { SMTP_PORT: String(tlsServer.port), SMTP_SECURE: 'tls', SMTP_CA_FILE: cert }, tlsServer, 200],
      ['trusted-starttls', { SMTP_PORT: String(stServer.port), SMTP_SECURE: 'starttls', SMTP_CA_FILE: cert }, stServer, 200],
    ]) {
      const c = await boot(`smtp-${name}`, { SMTP_HOST: '127.0.0.1', SMTP_FROM: 'no-reply@smarttech.test', ...extra });
      try {
        const sa = await webLogin(c.base, SA_EMAIL, SA_PW);
        const { e1 } = await createUsers(c, sa, [['e1', 'employee']]);
        const before = server.messages.length;
        const r = await req(c.base, 'POST', `/api/users/${e1.id}/password-reset`, { cookies: sa.cookies, csrf: sa.csrf });
        assert.equal(r.status, expected, `${name}: ${JSON.stringify(r.data)}`);
        if (expected === 200) {
          assert.equal(server.messages.length, before + 1);
          assert.equal(server.messages.at(-1).secure, true);
        }
      } finally {
        await c.close();
      }
    }
  } finally {
    await tlsServer.close();
    await stServer.close();
    fs.rmSync(certDir, { recursive: true, force: true });
  }

  assert.equal(tlsOptionsFor({ host: 'mail.example.test', port: 465 }).rejectUnauthorized, true);
  assert.throws(() => loadConfig(baseEnv(os.tmpdir(), { SMTP_HOST: 'smtp.example.test', SMTP_SECURE: 'none', SMTP_FROM: 'a@b.test' })), /only allowed for a local MTA/);
  assert.throws(() => loadConfig(baseEnv(os.tmpdir(), { SMTP_HOST: 'smtp.example.test' })), /SMTP_FROM/);
});

/* ------------------------------------------------------------------ */
test('/api/state: constant SQL query count (no N+1) with unchanged visibility rules', async () => {
  const ctx = await boot('state');
  try {
    const db = ctx.app.db;
    const sa = await webLogin(ctx.base, SA_EMAIL, SA_PW);
    const u = await createUsers(ctx, sa, [['m1', 'manager'], ['e1', 'employee'], ['e2', 'employee']]);
    const mk = (name, owner) => Number(db.run('INSERT INTO projects (name, client, owner_id) VALUES (?, ?, ?)', name, name, owner).lastInsertRowid);
    const pVisible = mk('Visible', u.m1.id);
    const pHidden = mk('Hidden', u.m1.id);
    db.run('INSERT INTO project_members (project_id, user_id) VALUES (?, ?)', pVisible, u.e1.id);

    const addTasks = (n, offset) => {
      db.tx(() => {
        for (let i = 0; i < n; i++) {
          db.run('INSERT INTO tasks (project_id, title, created_by) VALUES (?, ?, ?)', i % 2 ? pVisible : pHidden, `T${offset + i}`, u.m1.id);
        }
      });
    };
    const e1 = (await mobileLogin(ctx.base, 'e1@st.am', PW)).data;
    const measure = async () => {
      let n = 0;
      const { all, get } = db;
      db.all = (...a) => { n++; return all(...a); };
      db.get = (...a) => { n++; return get(...a); };
      try {
        const r = await req(ctx.base, 'GET', '/api/state', { bearer: e1.accessToken });
        assert.equal(r.status, 200);
        return { n, data: r.data };
      } finally {
        db.all = all;
        db.get = get;
      }
    };

    addTasks(40, 0);
    // Existing rule kept as-is: participating in a task (incl. as watcher) grants read access to its project
    const pWatch = mk('Watched project', u.m1.id);
    const watched = Number(db.run('INSERT INTO tasks (project_id, title, created_by) VALUES (?, ?, ?)', pWatch, 'Watched', u.m1.id).lastInsertRowid);
    db.run("INSERT INTO task_members (task_id, user_id, role) VALUES (?, ?, 'watcher')", watched, u.e1.id);
    const small = await measure();
    addTasks(400, 100);
    const big = await measure();
    assert.equal(big.n, small.n, `query count must not grow with data (small=${small.n}, big=${big.n})`);
    assert.ok(big.n <= 8, `too many queries: ${big.n}`);

    // Visibility: member project + watched task's project; never the unrelated project
    assert.deepEqual(big.data.projects.map(p => p.id), [pVisible, pWatch]);
    assert.ok(big.data.projects.every(p => p.budget === null));
    assert.equal(big.data.tasks.filter(t => t.projectId === pHidden).length, 0);
    assert.deepEqual(big.data.tasks.filter(t => t.projectId === pWatch).map(t => t.id), [watched]);
    assert.equal(big.data.tasks.filter(t => t.projectId === pVisible).length, 220);
    assert.equal(big.data.tasks.find(t => t.id === watched).watchers.includes(u.e1.id), true);
    const e2 = (await mobileLogin(ctx.base, 'e2@st.am', PW)).data;
    const e2State = await req(ctx.base, 'GET', '/api/state', { bearer: e2.accessToken });
    assert.equal(e2State.data.projects.length, 0);
    assert.equal(e2State.data.tasks.length, 0);
  } finally {
    await ctx.close();
  }
});

/* ------------------------------------------------------------------ */
test('Migration 005 upgrades a v1.3.1 (schema 4) database without data loss and keeps MFA settings', async () => {
  const dir = tmpDir('mig');
  try {
    const env = baseEnv(dir);
    const cfg = loadConfig(env);
    const sqlitePath = path.join(dir, 'db', 'smarttech.db');
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
    const oldMigrations = path.join(dir, 'migrations-v131');
    fs.mkdirSync(oldMigrations);
    for (const f of fs.readdirSync(cfg.migrationsDir).filter(f => /^00[1-4]_/.test(f))) {
      fs.copyFileSync(path.join(cfg.migrationsDir, f), path.join(oldMigrations, f));
    }
    let db = openDatabase(sqlitePath);
    try {
      const r4 = runMigrations(db, { ...cfg, migrationsDir: oldMigrations }, { skipBackup: true });
      assert.equal(r4.currentVersion, '004');
      db.run("INSERT INTO users (name, email, password_hash, access, mfa_enabled, mfa_secret_enc) VALUES ('Old', 'old@st.am', 'scrypt$placeholder-hash-value-000000', 'admin', 1, 'enc:v1:dummy')");
      db.run("INSERT INTO projects (name, client) VALUES ('Legacy', 'C')");
    } finally {
      db.close();
    }

    db = openDatabase(sqlitePath);
    try {
      const r5 = runMigrations(db, cfg);
      assert.equal(r5.currentVersion, '027');
      const row = db.get("SELECT mfa_enabled, mfa_secret_enc, mfa_pending_secret_enc, mfa_last_used_step FROM users WHERE email = 'old@st.am'");
      assert.deepEqual({ ...row }, { mfa_enabled: 1, mfa_secret_enc: 'enc:v1:dummy', mfa_pending_secret_enc: null, mfa_last_used_step: null });
      assert.equal(db.get("SELECT COUNT(*) AS n FROM projects WHERE name = 'Legacy'").n, 1);
      assert.equal(db.get('PRAGMA user_version').user_version, 27);
      assert.equal(db.get('PRAGMA integrity_check').integrity_check, 'ok');
      assert.ok(fs.readdirSync(cfg.backupsDir).length >= 1, 'pre-migration encrypted backup created');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
test('Break-glass CLI scripts/reset-mfa.mjs: dry run changes nothing, --confirm resets 2FA and revokes sessions', async () => {
  const ctx = await boot('reset-mfa');
  try {
    const db = ctx.app.db;
    const sa = await webLogin(ctx.base, SA_EMAIL, SA_PW);
    const setup = await req(ctx.base, 'POST', '/api/auth/mfa/setup', { cookies: sa.cookies, csrf: sa.csrf, body: { currentPassword: SA_PW } });
    assert.equal(setup.status, 200);
    const conf = await req(ctx.base, 'POST', '/api/auth/mfa/confirm', { cookies: sa.cookies, csrf: sa.csrf, body: { code: generateTotpCode(setup.data.secret) } });
    assert.equal(conf.status, 200);
    const run = (...a) => spawnSync(process.execPath, [path.join(import.meta.dirname, '..', '..', 'scripts', 'reset-mfa.mjs'), ...a], { env: { ...process.env, ...ctx.env }, encoding: 'utf8' });
    const userRow = () => db.get('SELECT mfa_enabled AS m, mfa_secret_enc AS s FROM users WHERE email = ?', SA_EMAIL);

    const dry = run(`--email=${SA_EMAIL}`);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /"dryRun": true/);
    assert.equal(userRow().m, 1);
    assert.equal(run('--email=nobody@st.am', '--confirm').status, 1);

    const done = run(`--email=${SA_EMAIL.toUpperCase()}`, '--confirm');
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual({ ...userRow() }, { m: 0, s: null });
    assert.equal(db.get('SELECT COUNT(*) AS n FROM mfa_recovery_codes WHERE user_id = 1').n, 0);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = 1 AND revoked_at IS NULL').n, 0);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'user.mfa_reset' AND actor_role = 'cli'").n, 1);
    assert.equal((await req(ctx.base, 'GET', '/api/state', { cookies: conf.setCookie.length ? jar(conf.setCookie) : sa.cookies })).status, 401);
  } finally {
    await ctx.close();
  }
});
