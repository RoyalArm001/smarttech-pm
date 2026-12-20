import '../helpers/isolated-env.mjs';
// v1.5.0: voluntary 2FA for non-privileged roles, personal settings and profile photos (isolated temporary data only).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { generateTotpCode } from '../../src/auth/crypto.mjs';

const SA_EMAIL = 'sa@st.am';
const SA_PW = 'SuperAdmin#2026!';
const PW = 'StrongPass#2026';

async function boot(name, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `smarttech-v150-${name}-`));
  const mysql = createTestMysqlDb('ps');
  const env = {
    NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', SMARTTECH_DATA_DIR: dir,
    ...mysql.env, BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'), LOGS_DIR: path.join(dir, 'logs'),
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: SA_EMAIL, ADMIN_PASSWORD: SA_PW, ...extra,
  };
  const app = createApp(env, { skipMigrationBackup: true });
  const addr = await app.start(0, '127.0.0.1');
  return {
    app, base: `http://127.0.0.1:${addr.port}`,
    async close() { await app.stop(); mysql.drop(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); },
  };
}

async function req(base, method, url, { body, cookies = '', csrf = '', bearer = '' } = {}) {
  const h = { 'X-Requested-With': 'fetch' };
  if (cookies) h.Cookie = cookies;
  if (csrf) h['X-CSRF-Token'] = csrf;
  if (bearer) h.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(base + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, setCookie: res.headers.getSetCookie?.() || [], data };
}
const jar = setCookie => setCookie.map(c => c.split(';')[0]).filter(c => !/=$/.test(c)).join('; ');
async function webLogin(base, email, password) {
  const r = await req(base, 'POST', '/api/login', { body: { email, password, clientType: 'web' } });
  return { ...r, cookies: jar(r.setCookie), csrf: r.data?.csrfToken };
}
const mobileLogin = (base, email, password) => req(base, 'POST', '/api/login', { body: { email, password, clientType: 'mobile' } });

async function createUsers(ctx, sa, list) {
  const out = {};
  for (const [key, access] of list) {
    const r = await req(ctx.base, 'POST', '/api/users', { cookies: sa.cookies, csrf: sa.csrf, body: { name: `User ${key}`, email: `${key}@st.am`, access } });
    assert.equal(r.status, 200, `create ${key}: ${JSON.stringify(r.data)}`);
    setTestUserPassword(ctx.app.db, r.data.id, PW);
    out[key] = r.data;
  }
  return out;
}

/** A valid 2×2 PNG. */
function png() {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('2FA: mandatory only for Super Admin and Admin; HR, managers and employees enrol voluntarily and keep it once enabled', async () => {
  const ctx = await boot('mfa', { REQUIRE_MFA_FOR_PRIVILEGED: '1' });
  try {
    const sa0 = await webLogin(ctx.base, SA_EMAIL, SA_PW);
    // The Super Admin itself must enrol before anything else (unchanged).
    assert.equal(sa0.data.mfaSetupRequired, true);
    const s = await req(ctx.base, 'POST', '/api/auth/mfa/setup', { cookies: sa0.cookies, csrf: sa0.csrf, body: { currentPassword: SA_PW } });
    const c = await req(ctx.base, 'POST', '/api/auth/mfa/confirm', { cookies: sa0.cookies, csrf: sa0.csrf, body: { code: generateTotpCode(s.data.secret) } });
    assert.equal(c.status, 200);
    const sa = { cookies: jar(c.setCookie), csrf: c.data.csrfToken };
    await createUsers(ctx, sa, [['a1', 'admin'], ['h1', 'hr'], ['m1', 'manager'], ['e1', 'employee']]);

    // No forced enrolment right after sign-in for HR, managers and employees: full session at once.
    for (const key of ['h1', 'm1', 'e1']) {
      const r = await mobileLogin(ctx.base, `${key}@st.am`, PW);
      assert.equal(r.status, 200);
      assert.equal(r.data.mfaSetupRequired, false, `${key} must not be forced into 2FA enrolment`);
      assert.ok(r.data.refreshToken, `${key} gets a normal session`);
      assert.equal((await req(ctx.base, 'GET', '/api/state', { bearer: r.data.accessToken })).status, 200);
      const w = await webLogin(ctx.base, `${key}@st.am`, PW);
      assert.equal(w.data.mfaSetupRequired, false);
    }
    // Admin stays mandatory.
    const a = await mobileLogin(ctx.base, 'a1@st.am', PW);
    assert.equal(a.data.mfaSetupRequired, true);
    assert.equal((await req(ctx.base, 'GET', '/api/state', { bearer: a.data.accessToken })).status, 403);

    // Voluntary enrolment by an employee from personal settings; afterwards every sign-in asks for the code.
    const e = await webLogin(ctx.base, 'e1@st.am', PW);
    const es = await req(ctx.base, 'POST', '/api/auth/mfa/setup', { cookies: e.cookies, csrf: e.csrf, body: { currentPassword: PW } });
    assert.equal(es.status, 200);
    const ec = await req(ctx.base, 'POST', '/api/auth/mfa/confirm', { cookies: e.cookies, csrf: e.csrf, body: { code: generateTotpCode(es.data.secret) } });
    assert.equal(ec.status, 200);
    const again = await mobileLogin(ctx.base, 'e1@st.am', PW);
    assert.equal(again.data.mfaRequired, true, 'existing 2FA protection is preserved');
    assert.equal(again.data.accessToken, undefined);

    // HR who already enabled 2FA keeps the challenge and may now turn it off voluntarily; Admin may not.
    const h = await webLogin(ctx.base, 'h1@st.am', PW);
    const hs = await req(ctx.base, 'POST', '/api/auth/mfa/setup', { cookies: h.cookies, csrf: h.csrf, body: { currentPassword: PW } });
    const hc = await req(ctx.base, 'POST', '/api/auth/mfa/confirm', { cookies: h.cookies, csrf: h.csrf, body: { code: generateTotpCode(hs.data.secret) } });
    assert.equal(hc.status, 200);
    assert.equal((await mobileLogin(ctx.base, 'h1@st.am', PW)).data.mfaRequired, true);
    // Sign in again with a recovery code (enrolment ends the other sessions).
    const hl = await webLogin(ctx.base, 'h1@st.am', PW);
    const hv = await req(ctx.base, 'POST', '/api/auth/mfa/verify', { body: { challengeId: hl.data.challengeId, recoveryCode: hc.data.recoveryCodes[0] } });
    assert.equal(hv.status, 200, JSON.stringify(hv.data));
    const hcookies = jar(hv.setCookie), hcsrf = hv.data.csrfToken;
    // The next TOTP step: the one used for confirmation cannot be replayed.
    const dis = await req(ctx.base, 'POST', '/api/auth/mfa/disable', {
      cookies: hcookies, csrf: hcsrf,
      body: { currentPassword: PW, code: generateTotpCode(hs.data.secret, Date.now() + 30_000) },
    });
    assert.equal(dis.status, 200, JSON.stringify(dis.data));
    assert.equal((await mobileLogin(ctx.base, 'h1@st.am', PW)).data.mfaSetupRequired, false, 'HR without 2FA: normal session');
    // Admin cannot switch mandatory 2FA off (unchanged)
    assert.equal((await req(ctx.base, 'POST', '/api/auth/mfa/disable', { cookies: sa.cookies, csrf: sa.csrf, body: { currentPassword: SA_PW, code: '000000' } })).status, 403);

    const health = ctx.app.db.get("SELECT COUNT(*) AS n FROM users WHERE active = 1 AND mfa_enabled = 0 AND access IN ('super_admin', 'admin')").n;
    assert.equal(health, 1, 'only the not-yet-enrolled Admin counts as a privileged account without 2FA');
  } finally { await ctx.close(); }
});

test('personal settings: validated, own account only, persisted across sessions and devices, returned with /api/state', async () => {
  const ctx = await boot('prefs');
  try {
    const sa = await webLogin(ctx.base, SA_EMAIL, SA_PW);
    const u = await createUsers(ctx, sa, [['e1', 'employee'], ['e2', 'employee']]);
    const e1 = await webLogin(ctx.base, 'e1@st.am', PW);
    const auth = { cookies: e1.cookies, csrf: e1.csrf };

    const def = await req(ctx.base, 'GET', '/api/me/preferences', auth);
    assert.equal(def.status, 200);
    assert.equal(def.data.stored, false);
    assert.deepEqual(def.data.preferences, {
      theme: 'system', accent: 'blue', language: 'ru', density: 'comfortable', contentWidth: 'full', startView: 'dashboard',
      dashboard: { stats: true, projects: true, deadlines: true, team: true, mineOnly: false },
      workspace: { boardAssignee: 'all', projectsStatus: '', worklogHours: 1 },
    });

    const put = await req(ctx.base, 'PUT', '/api/me/preferences', { ...auth, body: { theme: 'dark', accent: 'teal', language: 'en', density: 'compact', contentWidth: 'centered', startView: 'mine', dashboard: { team: false, mineOnly: true }, workspace: { boardAssignee: 'me', worklogHours: 2 } } });
    assert.equal(put.status, 200, JSON.stringify(put.data));
    assert.equal(put.data.preferences.dashboard.stats, true, 'partial update keeps other dashboard blocks');
    assert.equal(put.data.preferences.dashboard.team, false);
    assert.equal(put.data.preferences.workspace.projectsStatus, '');

    // Bad values and fields outside personal settings are refused, nothing is stored.
    for (const body of [
      { theme: 'neon' }, { accent: '#ff0000' }, { language: 'de' }, { startView: 'admin' }, { startView: 'security' },
      { dashboard: { stats: 'yes' } }, { dashboard: { salary: true } }, { workspace: { worklogHours: 3 } },
      { access: 'admin' }, { role: 'super_admin' }, { salary: 100000 }, { permissions: { team: true } }, { userId: u.e2.id },
      [], 'dark',
    ]) {
      const r = await req(ctx.base, 'PUT', '/api/me/preferences', { ...auth, body });
      assert.equal(r.status, 400, `must reject ${JSON.stringify(body)} (got ${r.status})`);
    }
    // Settings never touch the account: role and permissions are unchanged.
    assert.equal(ctx.app.db.get('SELECT access FROM users WHERE id = ?', u.e1.id).access, 'employee');
    assert.equal(ctx.app.db.get('SELECT permissions_json FROM users WHERE id = ?', u.e1.id).permissions_json, null);

    // Another session (another device) sees the same settings; another user keeps the defaults.
    const mob = await mobileLogin(ctx.base, 'e1@st.am', PW);
    const st = await req(ctx.base, 'GET', '/api/state', { bearer: mob.data.accessToken });
    assert.equal(st.status, 200);
    assert.equal(st.data.me.preferencesStored, true);
    assert.equal(st.data.me.preferences.theme, 'dark');
    assert.equal(st.data.me.preferences.accent, 'teal');
    assert.equal(st.data.me.preferences.startView, 'mine');
    assert.equal(st.data.me.preferences.workspace.worklogHours, 2);
    const e2 = await webLogin(ctx.base, 'e2@st.am', PW);
    const st2 = await req(ctx.base, 'GET', '/api/state', { cookies: e2.cookies });
    assert.equal(st2.data.me.preferences.theme, 'system');
    assert.equal(st2.data.me.preferencesStored, false);
    // The admin's state (all users) carries no other user's settings.
    const sts = await req(ctx.base, 'GET', '/api/state', { cookies: sa.cookies });
    assert.ok(sts.data.users.every(x => !('preferences' in x) && !('prefs_json' in x) && !('prefsJson' in x)));
    assert.equal(sts.data.me.preferences.theme, 'system');

    // CSRF still applies to cookie sessions.
    assert.equal((await req(ctx.base, 'PUT', '/api/me/preferences', { cookies: e1.cookies, body: { theme: 'light' } })).status, 403);
    // Signed-out requests are refused.
    assert.equal((await req(ctx.base, 'GET', '/api/me/preferences')).status, 401);

    // Employee profile: first/last name and personal contact fields are editable; title/role/salary/email cannot be changed from here.
    for (const body of [{ title: 'CEO' }, { access: 'admin' }, { salary: 1 }, { email: 'evil@st.am' }, { name: '   ' }, { firstName: '' }]) {
      assert.equal((await req(ctx.base, 'PUT', '/api/employees/me', { ...auth, body })).status, 400, JSON.stringify(body));
    }
    const updatedSelf = await req(ctx.base, 'PUT', '/api/employees/me', {
      ...auth,
      body: { firstName: 'Արման', lastName: 'Պետրոսյան', phone: '+374 10 000000' },
    });
    assert.equal(updatedSelf.status, 200);
    assert.equal(updatedSelf.data.name, 'Արման Պետրոսյան');
    const stRenamed = await req(ctx.base, 'GET', '/api/state', { bearer: mob.data.accessToken });
    assert.equal(stRenamed.data.me.name, 'Արման Պետրոսյան');
    assert.equal(stRenamed.data.users.find(x => x.id === u.e1.id).name, 'Արման Պետրոսյան');
    const renamedDirect = await req(ctx.base, 'PUT', '/api/employees/me', { ...auth, body: { name: 'Arman Petrosyan' } });
    assert.equal(renamedDirect.status, 200);
    assert.equal(renamedDirect.data.name, 'Arman Petrosyan');
  } finally { await ctx.close(); }
});

test('profile photo: upload, replace, remove; raster images only, size-limited, served safely to signed-in users', async () => {
  const ctx = await boot('avatar');
  try {
    const sa = await webLogin(ctx.base, SA_EMAIL, SA_PW);
    const u = await createUsers(ctx, sa, [['e1', 'employee'], ['e2', 'employee']]);
    const e1 = await webLogin(ctx.base, 'e1@st.am', PW);
    const auth = { cookies: e1.cookies, csrf: e1.csrf };
    const image = png();

    const up = await req(ctx.base, 'PUT', '/api/me/avatar', { ...auth, body: { image: 'data:image/png;base64,' + image.toString('base64') } });
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(up.data.avatarVersion, 1);
    const again = await req(ctx.base, 'PUT', '/api/me/avatar', { ...auth, body: { image: image.toString('base64') } });
    assert.equal(again.data.avatarVersion, 2, 'replacing bumps the version (cache busting)');

    // Colleagues see it; the response cannot be interpreted as anything but an image.
    const e2 = await webLogin(ctx.base, 'e2@st.am', PW);
    const get = await req(ctx.base, 'GET', `/api/users/${u.e1.id}/avatar?v=2`, { cookies: e2.cookies });
    assert.equal(get.status, 200);
    assert.equal(get.headers.get('content-type'), 'image/png');
    assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
    assert.match(get.headers.get('content-security-policy'), /sandbox/);
    assert.ok(Buffer.compare(get.data, image) === 0);
    assert.equal((await req(ctx.base, 'GET', `/api/users/${u.e1.id}/avatar`)).status, 401, 'not public');
    const st = await req(ctx.base, 'GET', '/api/state', { cookies: e2.cookies });
    assert.equal(st.data.users.find(x => x.id === u.e1.id).avatarVersion, 2);
    assert.equal(st.data.me.avatarVersion, 0);

    // Refused: SVG (script-capable), HTML, garbage, oversize, extra fields (e.g. another user's id).
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>').toString('base64');
    for (const body of [
      { image: svg }, { image: 'data:image/svg+xml;base64,' + svg }, { image: Buffer.from('<html>').toString('base64') },
      { image: 'not base64!' }, { image: '' }, { image: Buffer.concat([image, Buffer.alloc(256 * 1024)]).toString('base64') },
      { image: image.toString('base64'), userId: u.e2.id },
    ]) {
      const r = await req(ctx.base, 'PUT', '/api/me/avatar', { ...auth, body });
      assert.ok([400, 413].includes(r.status), `must reject (got ${r.status})`);
    }
    assert.equal((await req(ctx.base, 'GET', `/api/users/${u.e2.id}/avatar`, { cookies: e2.cookies })).status, 404);

    const del = await req(ctx.base, 'DELETE', '/api/me/avatar', auth);
    assert.equal(del.status, 200);
    assert.equal((await req(ctx.base, 'GET', `/api/users/${u.e1.id}/avatar`, { cookies: e2.cookies })).status, 404);
    assert.equal(ctx.app.db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action LIKE 'profile.avatar_%'").n, 3);
  } finally { await ctx.close(); }
});
