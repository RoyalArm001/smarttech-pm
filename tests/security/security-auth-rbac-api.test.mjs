import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { generateTotpCode, verifyPassword } from '../../src/auth/crypto.mjs';
import { assertSafeOutboundUrl } from '../../src/core/validation.mjs';

function mkTempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `smarttech-sec-${name}-`));
}

async function reqJson(baseUrl, method, urlPath, { body = undefined, cookies = '', csrf = '', bearer = '', origin = '' } = {}) {
  const headers = { 'X-Requested-With': 'fetch' };
  if (cookies) headers.Cookie = cookies;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (origin) headers.Origin = origin;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const setCookie = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    data = await res.json();
  } else {
    data = await res.text();
  }
  return { status: res.status, headers: res.headers, setCookie, data };
}

function mergeCookies(setCookieHeaders) {
  return setCookieHeaders.map(h => h.split(';')[0]).join('; ');
}

test('End-to-End Security Audit: Argon2id, 2FA, JWT Rotation, 5-Role RBAC, Anti-IDOR, OWASP Controls', async () => {
  const dir = mkTempDir('api');
  const mysql = createTestMysqlDb('sec_api');
  const adminPw = 'SuperAdmin#2026!';
  const app = createApp({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    SMARTTECH_DATA_DIR: dir,
    ...mysql.env,
    BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'),
    LOGS_DIR: path.join(dir, 'logs'),
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: 'sa@smarttech.local',
    ADMIN_PASSWORD: adminPw,
    CORS_ORIGINS: 'https://app.smarttech.am',
  }, { skipMigrationBackup: true });

  const addr = await app.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Check Argon2id (Node >=24.7) or scrypt2 (Node 22.x) password hash on super_admin
    const expectedScheme = typeof crypto.argon2 === 'function' ? '$argon2id$' : 'scrypt2$';
    const saRow = app.db.get('SELECT password_hash FROM users WHERE email = ?', 'sa@smarttech.local');
    assert.ok(saRow.password_hash.startsWith(expectedScheme), `Expected ${expectedScheme} hash, got ${saRow.password_hash.slice(0, 12)}`);

    // 2. Super Admin login (Web cookie + CSRF)
    const loginSa = await reqJson(baseUrl, 'POST', '/api/login', {
      body: { email: 'sa@smarttech.local', password: adminPw, clientType: 'web' },
    });
    assert.equal(loginSa.status, 200);
    assert.ok(loginSa.data.csrfToken);
    const saCookies = mergeCookies(loginSa.setCookie);
    const saCsrf = loginSa.data.csrfToken;

    // 3. Security headers check
    assert.equal(loginSa.headers.get('x-frame-options'), 'DENY');
    assert.equal(loginSa.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(loginSa.headers.get('content-security-policy').includes("script-src 'self'"));

    // 4. Create users across all 5 roles: Admin, HR, Manager, Employee A, Employee B (passwordless -> pending_activation)
    const mkUser = async (name, email, access, pw, { mustChangePassword = false } = {}) => {
      const r = await reqJson(baseUrl, 'POST', '/api/users', {
        cookies: saCookies,
        csrf: saCsrf,
        body: { name, email, access, department: 'Ops' },
      });
      assert.equal(r.status, 200, `Create ${access} failed: ${JSON.stringify(r.data)}`);
      assert.equal(r.data.accountStatus, 'pending_activation');
      if (email === 'emp1@st.am') {
        const pendingAttempt = await reqJson(baseUrl, 'POST', '/api/login', {
          body: { email, password: pw, clientType: 'mobile' },
        });
        assert.equal(pendingAttempt.status, 403);
        assert.equal(pendingAttempt.data.code, 'ACCOUNT_PENDING_ACTIVATION');
      }
      setTestUserPassword(app.db, r.data.id, pw, { mustChangePassword });
      return r.data;
    };

    const userPw = 'StrongPass#2026';
    const uAdmin = await mkUser('Admin User', 'admin@st.am', 'admin', userPw);
    const uHr = await mkUser('HR User', 'hr@st.am', 'hr', userPw);
    const uMgr1 = await mkUser('Manager One', 'mgr1@st.am', 'manager', userPw);
    const uMgr2 = await mkUser('Manager Two', 'mgr2@st.am', 'manager', userPw);
    const uEmp1 = await mkUser('Emp One', 'emp1@st.am', 'employee', userPw, { mustChangePassword: true });
    const uEmp2 = await mkUser('Emp Two', 'emp2@st.am', 'employee', userPw);

    // Verify must_change_password blocks mutations until changed
    const emp1MobFirst = await reqJson(baseUrl, 'POST', '/api/login', {
      body: { email: 'emp1@st.am', password: userPw, clientType: 'mobile' },
    });
    assert.equal(emp1MobFirst.data.user.mustChangePassword, true);
    const blockedBeforePwChange = await reqJson(baseUrl, 'PUT', '/api/employees/me', {
      bearer: emp1MobFirst.data.accessToken,
      body: { phone: '+37499000111' },
    });
    assert.equal(blockedBeforePwChange.status, 403);
    assert.equal(blockedBeforePwChange.data.code, 'MUST_CHANGE_PASSWORD');

    // Change password via /api/me/password and re-verify
    const changedPw = 'EmpOneNew#2026!';
    const chPwRes = await reqJson(baseUrl, 'PUT', '/api/me/password', {
      bearer: emp1MobFirst.data.accessToken,
      body: { current: userPw, next: changedPw },
    });
    assert.equal(chPwRes.status, 200);

    // Clear must_change_password on other test users cleanly for test convenience
    for (const u of [uAdmin, uHr, uMgr1, uMgr2, uEmp2]) {
      app.db.run('UPDATE users SET must_change_password = 0 WHERE id = ?', u.id);
    }

    // Helper for mobile login
    const mobileLogin = async (email, password) => {
      const r = await reqJson(baseUrl, 'POST', '/api/login', {
        body: { email, password, clientType: 'mobile' },
      });
      assert.equal(r.status, 200, `Login failed for ${email}: ${JSON.stringify(r.data)}`);
      return r.data;
    };

    const tokAdmin = await mobileLogin('admin@st.am', userPw);
    const tokHr = await mobileLogin('hr@st.am', userPw);
    const tokMgr1 = await mobileLogin('mgr1@st.am', userPw);
    const tokMgr2 = await mobileLogin('mgr2@st.am', userPw);
    const tokEmp1 = await mobileLogin('emp1@st.am', changedPw);
    const tokEmp2 = await mobileLogin('emp2@st.am', userPw);

    // 5. CSRF enforcement on cookie auth
    const noCsrf = await reqJson(baseUrl, 'POST', '/api/projects', {
      cookies: saCookies,
      body: { name: 'NoCSRF', client: 'X' },
    });
    assert.equal(noCsrf.status, 403);

    // 6. CORS policy enforcement
    const badOrigin = await reqJson(baseUrl, 'GET', '/api/state', {
      bearer: tokAdmin.accessToken,
      origin: 'https://evil.attacker.example',
    });
    assert.equal(badOrigin.status, 403);

    // 7. RBAC Matrix Checks across all 5 roles
    // Admin CANNOT modify Super Admin or escalate self to Super Admin
    const adminModSa = await reqJson(baseUrl, 'PUT', '/api/users/1', {
      bearer: tokAdmin.accessToken,
      body: { name: 'Hacked SA' },
    });
    assert.equal(adminModSa.status, 403);

    const adminEscalate = await reqJson(baseUrl, 'PUT', `/api/users/${uAdmin.id}`, {
      bearer: tokAdmin.accessToken,
      body: { access: 'super_admin' },
    });
    assert.equal(adminEscalate.status, 403);

    // Admin CANNOT access Super Admin system status
    const adminSys = await reqJson(baseUrl, 'GET', '/api/admin/system/status', { bearer: tokAdmin.accessToken });
    assert.equal(adminSys.status, 403);
    const saSys = await reqJson(baseUrl, 'GET', '/api/admin/system/status', { cookies: saCookies });
    assert.equal(saSys.status, 200);
    assert.equal(saSys.data.dbQuickCheck, 'ok');
    assert.equal(saSys.data.dbEngine, 'mysql');

    // HR can edit employee encrypted PII, CANNOT promote to admin or delete projects
    const hrUpdateEmp1 = await reqJson(baseUrl, 'PUT', `/api/employees/${uEmp1.id}`, {
      bearer: tokHr.accessToken,
      body: {
        department: 'Engineering',
        phone: '+37491112233',
        nationalId: 'AM-00112233',
        salary: '2500 USD',
        hrNotes: 'Top performer',
      },
    });
    assert.equal(hrUpdateEmp1.status, 200);
    assert.equal(hrUpdateEmp1.data.salary, '2500 USD');

    // Verify PII is actually AES-256-GCM encrypted in SQLite!
    const rawProf = app.db.get('SELECT salary_enc, phone_enc, national_id_enc FROM employee_profiles WHERE user_id = ?', uEmp1.id);
    assert.ok(rawProf.salary_enc.startsWith('enc:v1:'));
    assert.ok(!rawProf.salary_enc.includes('2500'));
    assert.ok(!rawProf.national_id_enc.includes('AM-00112233'));

    // HR CANNOT grant admin role
    const hrCreateAdmin = await reqJson(baseUrl, 'POST', '/api/users', {
      bearer: tokHr.accessToken,
      body: { name: 'Rogue', email: 'rogue@st.am', access: 'admin' },
    });
    assert.equal(hrCreateAdmin.status, 403);

    // 8. Anti-IDOR: Employee 2 CANNOT read Employee 1's personal profile, Employee 1 CANNOT read own hrNotes/salary
    const emp2ReadEmp1 = await reqJson(baseUrl, 'GET', `/api/employees/${uEmp1.id}`, { bearer: tokEmp2.accessToken });
    assert.equal(emp2ReadEmp1.status, 403);

    const emp1Self = await reqJson(baseUrl, 'GET', '/api/employees/me', { bearer: tokEmp1.accessToken });
    assert.equal(emp1Self.status, 200);
    assert.equal(emp1Self.data.phone, '+37491112233');
    assert.equal(emp1Self.data.salary, undefined, 'Employee self endpoint must not expose internal HR salary/notes unless HR');
    assert.equal(emp1Self.data.hrNotes, undefined);

    // Mass Assignment rejection on /api/employees/me
    const emp1MassAssign = await reqJson(baseUrl, 'PUT', '/api/employees/me', {
      bearer: tokEmp1.accessToken,
      body: { phone: '+37491000000', access: 'super_admin', salary: '99999' },
    });
    assert.equal(emp1MassAssign.status, 400);

    // 9. Project & Task Anti-IDOR
    const p1 = await reqJson(baseUrl, 'POST', '/api/projects', {
      bearer: tokMgr1.accessToken,
      body: { name: 'Secret Project', client: 'Client A', budget: 40000, memberIds: [uEmp1.id] },
    });
    assert.equal(p1.status, 200);

    const t1 = await reqJson(baseUrl, 'POST', '/api/tasks', {
      bearer: tokMgr1.accessToken,
      body: { projectId: p1.data.id, title: 'Secret Task', assigneeId: uEmp1.id },
    });
    assert.equal(t1.status, 200);
    await reqJson(baseUrl, 'POST', `/api/tasks/${t1.data.id}/comments`, {
      bearer: tokEmp1.accessToken,
      body: { body: 'Confidential update' },
    });

    // Manager 2 CANNOT edit/delete Manager 1's project
    const mgr2EditP1 = await reqJson(baseUrl, 'PUT', `/api/projects/${p1.data.id}`, {
      bearer: tokMgr2.accessToken,
      body: { name: 'Hijacked' },
    });
    assert.equal(mgr2EditP1.status, 403);

    // Employee 2 (not in Secret Project) CANNOT see Secret Project in /api/state, CANNOT read comments (IDOR), CANNOT create task in it!
    const emp2State = await reqJson(baseUrl, 'GET', '/api/state', { bearer: tokEmp2.accessToken });
    assert.equal(emp2State.data.projects.length, 0);
    assert.equal(emp2State.data.tasks.length, 0);
    assert.equal(emp2State.data.users.find(u => u.id === uEmp1.id).email, null, 'Employee directory must not expose peer emails');

    const emp2ReadComments = await reqJson(baseUrl, 'GET', `/api/tasks/${t1.data.id}/comments`, { bearer: tokEmp2.accessToken });
    assert.equal(emp2ReadComments.status, 403);

    const emp2CreateTask = await reqJson(baseUrl, 'POST', '/api/tasks', {
      bearer: tokEmp2.accessToken,
      body: { projectId: p1.data.id, title: 'Injected Task' },
    });
    assert.equal(emp2CreateTask.status, 403);

    // Employee 1 CAN view Secret Project, but budget MUST be masked (null)
    const emp1State = await reqJson(baseUrl, 'GET', '/api/state', { bearer: tokEmp1.accessToken });
    assert.equal(emp1State.data.projects.length, 1);
    assert.equal(emp1State.data.projects[0].budget, null);

    // 10. Secure Document Upload & Download + Upload Bypass Prevention
    const badHtmlUpload = await reqJson(baseUrl, 'POST', '/api/documents', {
      bearer: tokEmp1.accessToken,
      body: {
        filename: 'xss.html',
        dataBase64: Buffer.from('<script>alert(1)</script>').toString('base64'),
        scope: 'employee_self',
        ownerUserId: uEmp1.id,
      },
    });
    assert.equal(badHtmlUpload.status, 400);

    const fakePdfUpload = await reqJson(baseUrl, 'POST', '/api/documents', {
      bearer: tokEmp1.accessToken,
      body: {
        filename: 'malware.pdf',
        dataBase64: Buffer.from('MZfakeExecutable').toString('base64'),
        scope: 'employee_self',
        ownerUserId: uEmp1.id,
      },
    });
    assert.equal(fakePdfUpload.status, 400);

    const validPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
    const okPdfUpload = await reqJson(baseUrl, 'POST', '/api/documents', {
      bearer: tokEmp1.accessToken,
      body: {
        filename: '../../etc/passport.pdf',
        dataBase64: validPdf.toString('base64'),
        scope: 'employee_self',
        ownerUserId: uEmp1.id,
      },
    });
    assert.equal(okPdfUpload.status, 200);
    assert.equal(okPdfUpload.data.originalName, 'passport.pdf');

    // Employee 2 CANNOT download Employee 1's document (IDOR)
    const emp2Dl = await reqJson(baseUrl, 'GET', `/api/documents/${okPdfUpload.data.id}/download`, { bearer: tokEmp2.accessToken });
    assert.equal(emp2Dl.status, 403);

    // HR CAN download and receives original decrypted bytes with sandbox CSP
    const hrDl = await fetch(`${baseUrl}/api/documents/${okPdfUpload.data.id}/download`, {
      headers: { Authorization: `Bearer ${tokHr.accessToken}` },
    });
    assert.equal(hrDl.status, 200);
    assert.equal(hrDl.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.ok(Buffer.from(await hrDl.arrayBuffer()).equals(validPdf));

    // Real multipart/form-data upload test (valid PNG magic bytes)
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const mpForm = new FormData();
    mpForm.append('scope', 'employee_hr');
    mpForm.append('ownerUserId', String(uEmp1.id));
    mpForm.append('file', new Blob([pngBytes], { type: 'image/png' }), 'badge.png');
    const mpUpload = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokHr.accessToken}` },
      body: mpForm,
    });
    assert.equal(mpUpload.status, 200);
    const mpDoc = await mpUpload.json();
    assert.equal(mpDoc.originalName, 'badge.png');
    const mpDl = await fetch(`${baseUrl}/api/documents/${mpDoc.id}/download`, {
      headers: { Authorization: `Bearer ${tokHr.accessToken}` },
    });
    assert.equal(mpDl.status, 200);
    assert.ok(Buffer.from(await mpDl.arrayBuffer()).equals(pngBytes));

    // 11. Path Traversal & Sensitive File Exposure Checks + Static Logo Asset
    const logoRes = await fetch(`${baseUrl}/logo.svg`);
    assert.equal(logoRes.status, 200);
    assert.ok(logoRes.headers.get('content-type').includes('image/svg+xml'));
    for (const p of ['/.env', '/.git/config', '/../package.json', '/data/smarttech.db', '/%2e%2e/server.mjs']) {
      const r = await fetch(`${baseUrl}${p}`);
      assert.ok(r.status === 403 || r.status === 404, `Path ${p} returned unexpected status ${r.status}`);
    }

    // 12. 2FA Setup, Challenge Login, Recovery Code
    const mfaSetupNoPw = await reqJson(baseUrl, 'POST', '/api/auth/mfa/setup', { bearer: tokEmp1.accessToken, body: {} });
    assert.equal(mfaSetupNoPw.status, 400, 'MFA setup must require the current password');
    const mfaSetup = await reqJson(baseUrl, 'POST', '/api/auth/mfa/setup', { bearer: tokEmp1.accessToken, body: { currentPassword: changedPw } });
    assert.equal(mfaSetup.status, 200);
    const code1 = generateTotpCode(mfaSetup.data.secret);
    const mfaConfirm = await reqJson(baseUrl, 'POST', '/api/auth/mfa/confirm', {
      bearer: tokEmp1.accessToken,
      body: { code: code1 },
    });
    assert.equal(mfaConfirm.status, 200);
    assert.equal(mfaConfirm.data.recoveryCodes.length, 8);

    const mfaLogin1 = await reqJson(baseUrl, 'POST', '/api/login', {
      body: { email: 'emp1@st.am', password: changedPw, clientType: 'mobile' },
    });
    assert.equal(mfaLogin1.data.mfaRequired, true);
    const mfaVerifyOk = await reqJson(baseUrl, 'POST', '/api/auth/mfa/verify', {
      body: { challengeId: mfaLogin1.data.challengeId, recoveryCode: mfaConfirm.data.recoveryCodes[0] },
    });
    assert.equal(mfaVerifyOk.status, 200);
    assert.ok(mfaVerifyOk.data.accessToken);

    // 13. Refresh Token Rotation & Reuse Detection
    const r1 = await reqJson(baseUrl, 'POST', '/api/auth/refresh', {
      body: { refreshToken: mfaVerifyOk.data.refreshToken },
    });
    assert.equal(r1.status, 200);
    assert.notEqual(r1.data.refreshToken, mfaVerifyOk.data.refreshToken);

    // Replay old rotated refresh token -> MUST fail & revoke entire family!
    const replay = await reqJson(baseUrl, 'POST', '/api/auth/refresh', {
      body: { refreshToken: mfaVerifyOk.data.refreshToken },
    });
    assert.equal(replay.status, 401);

    // Subsequent refresh using newer token from compromised family MUST ALSO fail!
    const afterCompromise = await reqJson(baseUrl, 'POST', '/api/auth/refresh', {
      body: { refreshToken: r1.data.refreshToken },
    });
    assert.equal(afterCompromise.status, 401);
    const revokedMfaAccess = await reqJson(baseUrl, 'GET', '/api/state', { bearer: mfaVerifyOk.data.accessToken });
    assert.equal(revokedMfaAccess.status, 401);

    // 14. Brute-Force protection (per IP+account, progressive delay) & Admin Unlock
    for (let i = 0; i < 5; i++) {
      const bad = await reqJson(baseUrl, 'POST', '/api/login', {
        body: { email: 'emp2@st.am', password: 'WrongPassword!123', clientType: 'mobile' },
      });
      assert.equal(bad.status, 401);
      if (i >= 2 && i < 4) {
        const early = await reqJson(baseUrl, 'POST', '/api/login', {
          body: { email: 'emp2@st.am', password: 'WrongPassword!123', clientType: 'mobile' },
        });
        assert.equal(early.status, 429, 'Progressive delay must reject attempts that come too early');
        assert.ok(Number(early.headers.get('retry-after')) >= 1);
        // Simulate the delay elapsing
        app.db.run("UPDATE login_rate_limits SET blocked_until = NULL WHERE bucket_key LIKE 'pair:%'");
      }
    }
    const lockedRes = await reqJson(baseUrl, 'POST', '/api/login', {
      body: { email: 'emp2@st.am', password: userPw, clientType: 'mobile' },
    });
    assert.equal(lockedRes.status, 429);

    const unlockRes = await reqJson(baseUrl, 'POST', `/api/users/${uEmp2.id}/unlock`, { bearer: tokHr.accessToken });
    assert.equal(unlockRes.status, 200);
    const afterUnlock = await mobileLogin('emp2@st.am', userPw);
    assert.ok(afterUnlock.accessToken);

    // 15. Password Reset Token Flow (must revoke active sessions)
    const anonResetReq = await reqJson(baseUrl, 'POST', '/api/auth/password-reset/request', {
      body: { email: 'emp2@st.am' },
    });
    // SMTP is not configured in this test: the API must not claim that an e-mail was sent
    assert.equal(anonResetReq.status, 503);
    assert.equal(anonResetReq.data.code, 'SMTP_NOT_CONFIGURED');
    assert.equal(anonResetReq.data.resetToken, undefined, 'Anonymous request must never leak reset token');

    const hrResetIssue = await reqJson(baseUrl, 'POST', `/api/users/${uEmp2.id}/password-reset`, {
      bearer: tokHr.accessToken,
    });
    assert.equal(hrResetIssue.status, 503);
    assert.equal(hrResetIssue.data.resetToken, undefined, 'Reset token must never be returned to administrators');
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND used_at IS NULL', uEmp2.id).n, 0);

    // Token delivered out-of-band (simulated: only its hash is stored server-side)
    const rawReset = crypto.randomBytes(32).toString('base64url');
    app.db.run(
      'INSERT INTO password_resets (user_id, token_hash, requested_by_ip, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
      uEmp2.id, crypto.createHash('sha256').update(rawReset).digest('hex'), '127.0.0.1', Date.now() + 600_000, Date.now()
    );

    // Reject weak password containing email local part
    const badReset = await reqJson(baseUrl, 'POST', '/api/auth/password-reset/confirm', {
      body: { token: rawReset, newPassword: 'Emp2Reset#2026!' },
    });
    assert.equal(badReset.status, 400);

    const resetConfirm = await reqJson(baseUrl, 'POST', '/api/auth/password-reset/confirm', {
      body: { token: rawReset, newPassword: 'RotatedStrong#2026!' },
    });
    assert.equal(resetConfirm.status, 200);
    const resetReplay = await reqJson(baseUrl, 'POST', '/api/auth/password-reset/confirm', {
      body: { token: rawReset, newPassword: 'AnotherStrong#2026!' },
    });
    assert.equal(resetReplay.status, 400, 'Reset tokens are single-use');

    // Old token for emp2 must be revoked immediately!
    const oldTokenCheck = await reqJson(baseUrl, 'GET', '/api/state', { bearer: afterUnlock.accessToken });
    assert.equal(oldTokenCheck.status, 401);

    // 15b. Legacy scrypt$ password auto-upgrades on login (scrypt2$ on Node 22, $argon2id$ on Node 24+)
    const legSalt = crypto.randomBytes(16);
    const legPass = 'LegacyUpgrade#2026';
    const legHash = `scrypt$${legSalt.toString('hex')}$${crypto.scryptSync(legPass, legSalt, 64).toString('hex')}`;
    const scrypt2Hash = `scrypt2$${legSalt.toString('hex')}$${crypto.scryptSync(legPass, legSalt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex')}`;
    assert.equal((await verifyPassword(legPass, legHash, { supportsArgon2: false })).needsRehash, true);
    assert.equal((await verifyPassword(legPass, scrypt2Hash, { supportsArgon2: false })).needsRehash, false);
    assert.equal((await verifyPassword(legPass, scrypt2Hash, { supportsArgon2: true })).needsRehash, true);
    app.db.run('UPDATE users SET password_hash = ? WHERE id = ?', legHash, uEmp2.id);
    const legLogin = await mobileLogin('emp2@st.am', legPass);
    assert.ok(legLogin.accessToken);
    const upgradedRow = app.db.get('SELECT password_hash FROM users WHERE id = ?', uEmp2.id);
    assert.ok(upgradedRow.password_hash.startsWith(expectedScheme));

    // 15c. Session list, anti-IDOR revoke, and logout-all
    const mySess = await reqJson(baseUrl, 'GET', '/api/auth/sessions', { bearer: legLogin.accessToken });
    assert.equal(mySess.status, 200);
    assert.ok(mySess.data.length >= 1);
    const adminSessions = await reqJson(baseUrl, 'GET', '/api/auth/sessions', { bearer: tokAdmin.accessToken });
    assert.equal(adminSessions.status, 200);
    const stealRevoke = await reqJson(baseUrl, 'DELETE', `/api/auth/sessions/${adminSessions.data[0].id}`, {
      bearer: legLogin.accessToken,
    });
    assert.equal(stealRevoke.status, 403);
    const logoutAll = await reqJson(baseUrl, 'POST', '/api/auth/logout-all', { bearer: legLogin.accessToken });
    assert.equal(logoutAll.status, 200);
    const afterLogoutAll = await reqJson(baseUrl, 'GET', '/api/state', { bearer: legLogin.accessToken });
    assert.equal(afterLogoutAll.status, 401);

    // 15d. Encrypted backup API run, verify, and download
    const bkRun = await reqJson(baseUrl, 'POST', '/api/admin/backups/run', {
      cookies: saCookies,
      csrf: saCsrf,
      body: { kind: 'manual' },
    });
    assert.equal(bkRun.status, 200);
    assert.equal(bkRun.data.verified, true);
    const bkVerify = await reqJson(baseUrl, 'POST', '/api/admin/backups/verify', {
      cookies: saCookies,
      csrf: saCsrf,
      body: { backupId: bkRun.data.backupId },
    });
    assert.equal(bkVerify.status, 200);
    assert.equal(bkVerify.data.ok, true);

    const bkDownload = await fetch(`${baseUrl}/api/admin/backup`, {
      method: 'POST',
      headers: { Cookie: saCookies, 'X-CSRF-Token': saCsrf, 'X-Requested-With': 'fetch' },
    });
    assert.equal(bkDownload.status, 200);
    const bkDlBytes = Buffer.from(await bkDownload.arrayBuffer());
    assert.equal(bkDlBytes.subarray(0, 5).toString('ascii'), 'STBK1');
    assert.equal(bkDlBytes.includes('SQLite format 3'), false);

    // 15e. SQLi & Prototype pollution payloads fail safely
    const sqliLogin = await reqJson(baseUrl, 'POST', '/api/login', {
      body: { email: "' OR 1=1 --", password: "' OR '1'='1", clientType: 'mobile' },
    });
    assert.equal(sqliLogin.status, 401);
    const protoPoll = await reqJson(baseUrl, 'PUT', '/api/employees/me', {
      bearer: tokAdmin.accessToken,
      body: JSON.parse('{"__proto__":{"polluted":true},"phone":"+37491000001"}'),
    });
    assert.equal(protoPoll.status, 400);

    // 16. SSRF Guard unit assertions & Codex /api/v1 compatibility
    const v1Health = await reqJson(baseUrl, 'GET', '/api/v1/health');
    assert.equal(v1Health.status, 200);
    assert.equal(v1Health.data.ok, true);
    const v1MobVer = await reqJson(baseUrl, 'GET', '/api/v1/mobile/version?platform=android&version=1.0.0');
    assert.equal(v1MobVer.status, 200);
    assert.equal(v1MobVer.data.required, false);

    assert.throws(() => assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data/'));
    assert.throws(() => assertSafeOutboundUrl('https://127.0.0.1:8080/hook'));
    assert.throws(() => assertSafeOutboundUrl('https://10.0.0.5/internal'));
    assert.equal(assertSafeOutboundUrl('https://api.github.com/repos/RoyalArm001/smarttech-pm'), 'https://api.github.com/repos/RoyalArm001/smarttech-pm');
  } finally {
    await app.stop();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
