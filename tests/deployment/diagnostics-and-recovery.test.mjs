import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { openDatabase } from '../../src/db/db.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { encryptField, deriveSubkey, generateTotpSecret, hashPasswordSync, generateTotpCode } from '../../src/auth/crypto.mjs';
import { version as CURRENT_VERSION } from '../../lib/operations.mjs';
import { initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { upsertIntegration, getIntegrationWithSecrets, updateIntegrationStatus } from '../../src/integrations/integrations-store.mjs';
import { ensureFreshGoogleConnection } from '../../src/integrations/integrations-google.mjs';
import { bindNextcloudControlDb, resetNextcloudRuntimeState, saveNextcloudControlSettings } from '../../src/integrations/nextcloud-control.mjs';
import { recordEmployeeIncident } from '../../src/diagnostics/monitoring-and-incidents.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import {
  attachBackupToBaseline,
  capturePreUpdateBaseline,
  collectSystemHealth,
  computeKeyContinuityFingerprint,
  DIAG_STATUS,
  diagnoseAllEmployeesLocal,
  diagnoseEmployeeLocal,
  diagnoseIntegrationsLocal,
  evaluateResourcePressure,
  getDiagnosticRunDetail,
  getDiagnosticSettings,
  listDiagnosticHistory,
  listUpdateDiagnosticBaselines,
  recordAppResponseMetric,
  resetDiagnosticsRuntimeForTests,
  runControlledExternalVerification,
  runDiagnosticSuite,
  runSafeRecovery,
  saveDiagnosticSettings,
  verifyHistoricalMigrationChecksumsLocal,
  verifyPostUpdateBaseline,
  WORKLOAD_PRIORITY,
} from '../../src/diagnostics/diagnostics.mjs';
import { handleMcpProtocolHttp } from '../../src/mcp/mcp-server.mjs';
import { HttpError } from '../../src/core/validation.mjs';

function createFixture({ ncBaseUrl = 'http://127.0.0.1:1', diskStats = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-diag-'));
  const env = {
    NODE_ENV: 'test',
    SMARTTECH_DATA_DIR: dir,
    SHARED_DIR: dir,
    SMARTTECH_TEST_ALLOW_LOCAL_INTEGRATIONS: '1',
    NEXTCLOUD_BASE_URL: ncBaseUrl,
    NEXTCLOUD_ALLOW_CUSTOM_URL: '1',
    GOOGLE_CLIENT_ID: 'diag-google-client-id',
    GOOGLE_CLIENT_SECRET: 'diag-google-client-secret-value',
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'diag_test',
    DB_USER: 'root',
    DB_PASSWORD: 'DiagDbPassword!2026',
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'),
    LOGS_DIR: path.join(dir, 'logs'),
    APP_URL: 'https://diag.test.local',
    ...(diskStats ? { SMARTTECH_TEST_DISK_STATS: JSON.stringify(diskStats) } : {}),
  };
  const cfg = loadConfig(env);
  const db = openDatabase(path.join(dir, 'diag.sqlite'));
  initSqliteBackupSchema(db.raw);
  db.isConnected = () => true;
  bindNextcloudControlDb(db);
  resetDiagnosticsRuntimeForTests();
  return {
    dir,
    env,
    cfg,
    db,
    cleanup: () => {
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Seeds a realistic production-like dataset with 16 employees (>= 15 active/pending/deleted),
 * password hashes, encrypted Nextcloud credentials, Google Drive tokens, 2FA secrets,
 * MCP OAuth records, projects, tasks, historical audit logs, and integration incidents.
 */
function seedProductionLikeDataset(db, cfg, ncBaseUrl) {
  const employees = [];
  const roles = ['super_admin', 'admin', 'manager', 'hr', 'employee'];
  for (let i = 1; i <= 15; i++) {
    const role = roles[Math.min(roles.length - 1, i - 1)];
    const email = `emp${i}@bebest.local`;
    const pw = `StrongEmpPass!${i}00`;
    const hash = hashPasswordSync(pw);
    const uid = Number(db.run(
      `INSERT INTO users (name, title, department, email, password_hash, access, active, account_status, permissions_json)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?)`,
      `Employee ${i}`,
      i === 1 ? 'CTO' : 'Engineer',
      i % 2 === 0 ? 'Engineering' : 'Operations',
      email,
      hash,
      role,
      i === 5 ? JSON.stringify({ dashboard: true, projects: true, board: true }) : null
    ).lastInsertRowid);

    // Enable 2FA on first 5 employees
    let mfaSecret = '';
    if (i <= 5) {
      mfaSecret = generateTotpSecret();
      const encMfa = encryptField(mfaSecret, deriveSubkey(cfg.dataKey, 'mfa-totp-secret-v1'), `user:${uid}`);
      db.run('UPDATE users SET mfa_enabled = 1, mfa_secret_enc = ? WHERE id = ?', encMfa, uid);
    }

    // Employee profile
    db.run('INSERT OR IGNORE INTO employee_profiles (user_id) VALUES (?)', uid);

    // Nextcloud encrypted credentials for 12 employees
    if (i <= 12) {
      upsertIntegration(db, cfg, {
        userId: uid,
        provider: 'nextcloud',
        baseUrl: ncBaseUrl,
        authType: i % 2 === 0 ? 'admin_preconfigured' : 'login_flow_v2',
        accountId: `nc_uid_${i}`,
        loginName: i === 3 ? 'custom_nc_login_3' : email,
        accountEmail: email,
        accountName: `Employee ${i}`,
        accessSecret: `nc-app-secret-${i}-xyz`,
        status: 'connected',
        capabilities: { talkInstalled: true, version: '29.0.0' },
      });
    }

    // Google Drive encrypted credentials for 6 employees
    if (i <= 6) {
      upsertIntegration(db, cfg, {
        userId: uid,
        provider: 'google_drive',
        baseUrl: 'https://www.googleapis.com',
        authType: 'oauth2',
        accountId: `g_sub_${i}`,
        loginName: email,
        accountEmail: email,
        accountName: `Employee ${i}`,
        accessSecret: `ya29.google-access-${i}`,
        refreshSecret: `1//google-refresh-${i}`,
        status: 'connected',
        scopes: ['openid', 'email', 'https://www.googleapis.com/auth/drive.readonly'],
      });
    }

    employees.push({ id: uid, email, password: pw, role, access: role, mfaSecret });
  }

  // Soft-deleted 16th employee with user_integrations.status = 'revoked' (tests HIGH backup bug fix!)
  const delUid = Number(db.run(
    `INSERT INTO users (name, email, password_hash, access, active, account_status, deleted_at)
     VALUES ('Former Employee', 'former@bebest.local', '!deleted:sentinel123', 'employee', 0, 'deleted', datetime('now'))`
  ).lastInsertRowid);
  db.run(
    `INSERT INTO user_integrations (user_id, provider, base_url, auth_type, account_id, login_name, status, last_error)
     VALUES (?, 'nextcloud', ?, 'admin_preconfigured', 'former', 'former@bebest.local', 'revoked', 'user_deleted')`,
    delUid, ncBaseUrl
  );

  // Projects, tasks, MCP OAuth client + connection, historical audit log & integration incident
  const projId = Number(db.run(
    "INSERT INTO projects (name, status, owner_id) VALUES ('Core Platform', 'active', ?)",
    employees[0].id
  ).lastInsertRowid);
  db.run(
    "INSERT INTO tasks (project_id, title, status, priority, assignee_id, created_by) VALUES (?, 'Stabilize Nextcloud', 'progress', 'high', ?, ?)",
    projId, employees[1].id, employees[0].id
  );
  db.run(
    `INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris_json, grant_types_json, token_endpoint_auth_method, scope, is_dynamic)
     VALUES ('claude-client-1', 'Claude AI', '["https://claude.ai/api/mcp/auth_callback"]', '["authorization_code","refresh_token"]', 'none', 'pm.read', 1)`
  );
  db.run(
    `INSERT INTO mcp_connections (user_id, client_id, client_name, connection_type, scopes, resource)
     VALUES (?, 'claude-client-1', 'Claude AI', 'oauth', 'pm.read', 'https://diag.test.local/mcp')`,
    employees[0].id
  );
  db.appendAuditLog({
    actorUserId: employees[0].id,
    actorRole: 'super_admin',
    action: 'system.seeded',
    targetType: 'system',
    targetId: 'init',
    status: 'success',
  });
  recordEmployeeIncident(db, {
    employeeId: employees[2].id,
    component: 'nextcloud_talk',
    category: 'rate_limited',
    severity: 'warning',
    errorCode: 'UPSTREAM_RATE_LIMIT',
    message: 'Simulated prior rate limit',
  });

  return { employees, deletedUserId: delUid, projectId: projId };
}

async function callRoute(routes, method, urlPath, { user, body, query = '' } = {}) {
  const fullUrl = new URL(`http://127.0.0.1${urlPath}${query ? '?' + query : ''}`);
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = fullUrl.pathname.match(r.re);
    if (!m) continue;
    if (!r.public && (!user || !user.id)) throw new HttpError(401, 'Требуется вход');
    if (r.roles && !r.roles.includes(user.access)) throw new HttpError(403, 'Недостаточно прав');
    const captured = { status: null, headers: null, body: null };
    const mockRes = {
      writeHead(code, headers) { captured.status = code; captured.headers = headers; },
      end(chunk) { captured.body = chunk; },
    };
    const result = await r.handler({
      user,
      params: m.groups || {},
      body: body ?? {},
      query: Object.fromEntries(fullUrl.searchParams.entries()),
      url: fullUrl,
      ip: '127.0.0.1',
      userAgent: 'diag-test',
      auth: { csrfCookie: 'csrf', sessionId: 1 },
      req: { headers: {} },
      res: mockRes,
    });
    return { result, captured };
  }
  throw new Error(`Route not found: ${method} ${urlPath}`);
}

test('1. Confirmed credential lifecycle bug fixes (MCP password bypass, revoked SQLite CHECK, decrypt errors, login/secret preservation)', async () => {
  const fx = createFixture();
  try {
    const { employees, deletedUserId } = seedProductionLikeDataset(fx.db, fx.cfg, 'http://127.0.0.1:1');
    const sa = employees[0];
    const emp3 = employees[2]; // has custom_nc_login_3

    // 1A. Soft-deleted employee with status='revoked' accepted in SQLite backup schema
    const delRow = fx.db.get("SELECT status FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", deletedUserId);
    assert.equal(delRow.status, 'revoked');

    // 1B. CRITICAL FIX: MCP /oauth/authorize POST rejects WRONG password even with valid TOTP!
    const authQs = new URLSearchParams({
      response_type: 'code',
      client_id: 'claude-client-1',
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      scope: 'pm.read',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
      resource: 'https://diag.test.local/mcp',
    }).toString();
    let getHtml = '';
    const getRes = {
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(code, hdrs) { Object.assign(this.headers, hdrs || {}); },
      end(chunk) { getHtml = String(chunk || ''); },
    };
    const getReq = Readable.from([]);
    getReq.method = 'GET';
    getReq.headers = { host: 'diag.test.local' };
    await handleMcpProtocolHttp({
      db: fx.db,
      workDb: fx.db,
      cfg: fx.cfg,
      req: getReq,
      res: getRes,
      url: new URL(`https://diag.test.local/oauth/authorize?${authQs}`),
      ip: '127.0.0.1',
      userAgent: 'test',
    });
    const csrfMatch = getHtml.match(/name="csrf_token"\s+value="([^"]+)"/);
    assert.ok(csrfMatch?.[1], 'GET /oauth/authorize must render CSRF token');
    const setCookieRaw = getRes.headers['set-cookie'];
    const cookieHeader = (Array.isArray(setCookieRaw) ? setCookieRaw : [setCookieRaw]).filter(Boolean).map(c => String(c).split(';')[0]).join('; ');

    const validTotp = generateTotpCode(sa.mfaSecret);
    const formBody = new URLSearchParams({
      response_type: 'code',
      client_id: 'claude-client-1',
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      scope: 'pm.read',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
      resource: 'https://diag.test.local/mcp',
      csrf_token: csrfMatch[1],
      email: sa.email,
      password: 'COMPLETELY_WRONG_PASSWORD',
      totp_code: validTotp,
      decision: 'approve',
    }).toString();
    let mcpResCode = 0;
    let mcpResBody = '';
    const mockReq = Readable.from([Buffer.from(formBody)]);
    mockReq.method = 'POST';
    mockReq.headers = {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(Buffer.byteLength(formBody)),
      host: 'diag.test.local',
      cookie: cookieHeader,
    };
    const mockRes = {
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(code, hdrs) { mcpResCode = code; Object.assign(this.headers, hdrs || {}); },
      end(chunk) { mcpResBody = String(chunk || ''); },
    };
    await handleMcpProtocolHttp({
      db: fx.db,
      workDb: fx.db,
      cfg: fx.cfg,
      req: mockReq,
      res: mockRes,
      url: new URL('https://diag.test.local/oauth/authorize'),
      ip: '127.0.0.1',
      userAgent: 'test',
    });
    assert.equal(mcpResCode, 200, 'Wrong password must re-render authorize error page, NOT 302 redirect with auth code');
    assert.ok(!mockRes.headers.location, 'Must NOT issue redirect with authorization code for wrong password');
    assert.ok(mcpResBody.includes('Неверный email, пароль'), 'Must show invalid credentials message');

    // 1C. HIGH FIX: Google Drive decryptError does NOT overwrite status to needs_reauth
    fx.db.run("UPDATE user_integrations SET access_secret_enc = 'enc:v1:AAAA:BBBB:CCCC', refresh_secret_enc = 'enc:v1:AAAA:BBBB:DDDD' WHERE user_id = ? AND provider = 'google_drive'", employees[1].id);
    await assert.rejects(
      () => ensureFreshGoogleConnection(fx.db, fx.cfg, employees[1].id, { run: (_, fn) => fn() }),
      err => err.code === 'INTEGRATION_DECRYPT_ERROR' && err.status === 409
    );
    const gRowAfter = fx.db.get("SELECT status, access_secret_enc FROM user_integrations WHERE user_id = ? AND provider = 'google_drive'", employees[1].id);
    assert.equal(gRowAfter.status, 'error', 'Google decrypt error must stay status=error, never needs_reauth');
    assert.equal(gRowAfter.access_secret_enc, 'enc:v1:AAAA:BBBB:CCCC', 'Encrypted ciphertext must remain untouched');

    // 1D. HIGH FIX: Nextcloud admin /verify and user /test report INTEGRATION_DECRYPT_ERROR instead of missing credentials
    fx.db.run("UPDATE user_integrations SET access_secret_enc = 'enc:v1:BAD:BAD:BAD' WHERE user_id = ? AND provider = 'nextcloud'", employees[1].id);
    const routes = createRoutes(fx.db, fx.cfg);
    await assert.rejects(
      () => callRoute(routes, 'POST', `/api/admin/integrations/nextcloud/users/${employees[1].id}/verify`, { user: sa, body: {} }),
      err => err.code === 'INTEGRATION_DECRYPT_ERROR' && err.status === 409
    );
    await assert.rejects(
      () => callRoute(routes, 'POST', '/api/integrations/nextcloud/test', { user: employees[1], body: {} }),
      err => err.code === 'INTEGRATION_DECRYPT_ERROR' && err.status === 409
    );

    // 1E. MEDIUM FIX: upsertIntegration preserves existing access_secret_enc when accessSecret is empty, and custom login_name is preserved
    const beforeEmp3 = fx.db.get("SELECT login_name, access_secret_enc FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", emp3.id);
    assert.equal(beforeEmp3.login_name, 'custom_nc_login_3');
    upsertIntegration(fx.db, fx.cfg, {
      userId: emp3.id,
      provider: 'nextcloud',
      baseUrl: 'http://127.0.0.1:1',
      authType: 'admin_preconfigured',
      accountId: 'nc_uid_3',
      loginName: 'custom_nc_login_3',
      accessSecret: '', // empty must NOT wipe existing ciphertext!
      status: 'connected',
    });
    const afterEmp3 = fx.db.get("SELECT access_secret_enc FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", emp3.id);
    assert.equal(afterEmp3.access_secret_enc, beforeEmp3.access_secret_enc, 'Empty accessSecret must preserve existing encrypted secret');

    // Saving new password without loginName preserves custom_nc_login_3
    await callRoute(routes, 'PUT', `/api/admin/integrations/nextcloud/users/${emp3.id}`, {
      user: sa,
      body: { password: 'updated-secret-3', verifyNow: false },
    });
    const savedEmp3 = fx.db.get("SELECT login_name FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", emp3.id);
    assert.equal(savedEmp3.login_name, 'custom_nc_login_3', 'Omitting loginName must preserve existing custom login_name');
  } finally {
    fx.cleanup();
  }
});

test('2. Stage A local diagnostics checks 15 employees with ZERO outbound Nextcloud requests & sanitized export', async () => {
  let externalHits = 0;
  const fakeNc = http.createServer((req, res) => {
    externalHits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise(r => fakeNc.listen(0, '127.0.0.1', r));
  const ncUrl = `http://127.0.0.1:${fakeNc.address().port}`;
  const fx = createFixture({ ncBaseUrl: ncUrl });
  try {
    const { employees } = seedProductionLikeDataset(fx.db, fx.cfg, ncUrl);

    const empDiag = diagnoseAllEmployeesLocal(fx.db, fx.cfg);
    assert.equal(empDiag.status, DIAG_STATUS.HEALTHY);
    assert.equal(empDiag.summary.total, 15);
    assert.equal(empDiag.summary.healthy, 15);
    assert.equal(empDiag.summary.nextcloudConfigured, 12);
    assert.equal(empDiag.summary.nextcloudDecryptable, 12);
    assert.equal(empDiag.summary.googleConfigured, 6);
    assert.equal(empDiag.summary.googleDecryptable, 6);
    assert.equal(empDiag.summary.mfaEnabled, 5);
    assert.equal(empDiag.summary.mfaBroken, 0);

    const intDiag = diagnoseIntegrationsLocal(fx.db, fx.cfg, { employeeDiag: empDiag });
    assert.equal(intDiag.status, DIAG_STATUS.HEALTHY);
    assert.equal(intDiag.components.encryptionIntegrity.keysValid, true);
    assert.equal(intDiag.components.claudeMcp.oauthClients, 1);

    const run = await runDiagnosticSuite(fx.db, fx.cfg, { mode: 'local', triggerSource: 'manual', allowExternal: false, actorUserId: employees[0].id });
    assert.ok([DIAG_STATUS.HEALTHY, DIAG_STATUS.WARNING].includes(run.overallStatus), `Expected healthy or warning, got ${run.overallStatus}`);
    assert.equal(run.failedCount, 0);
    assert.equal(run.outboundRequestsCount, 0);
    assert.equal(externalHits, 0, 'Stage A local diagnostics MUST make ZERO outbound Nextcloud requests');

    // Sanitized report check: never contains password hashes, app passwords, refresh tokens, or raw keys
    const detail = getDiagnosticRunDetail(fx.db, run.runUuid);
    const dumped = JSON.stringify(detail);
    assert.ok(!dumped.includes('nc-app-secret-'), 'Export must never leak Nextcloud app passwords');
    assert.ok(!dumped.includes('ya29.google-access-'), 'Export must never leak Google tokens');
    assert.ok(!dumped.includes('$argon2id$'), 'Export must never leak password hashes');
    assert.ok(!dumped.includes(fx.env.DATA_ENCRYPTION_KEY), 'Export must never leak DATA_ENCRYPTION_KEY');
  } finally {
    fx.cleanup();
    await new Promise(r => fakeNc.close(r));
  }
});

test('3. Pre-update & post-update baselines: authorized concurrent password change passes, unauthorized regression triggers rollback signal, external outage does NOT rollback', async () => {
  const fx = createFixture();
  try {
    const { employees } = seedProductionLikeDataset(fx.db, fx.cfg, 'http://127.0.0.1:1');

    // Capture clean pre-update baseline on 15 employees
    const pre = capturePreUpdateBaseline(fx.db, fx.cfg, { fromVersion: '1.10.7', toVersion: '1.10.8', jobId: 42 });
    assert.equal(pre.blocked, false);
    assert.equal(pre.preSnapshot.employeeCounts.total, 15);
    assert.equal(pre.preSnapshot.integrationCounts.nextcloudDecryptable, 12);
    attachBackupToBaseline(fx.db, fx.cfg, pre.baselineUuid, { backupId: 'smarttech-pre_update-test', verified: true });

    // Scenario A: Authorized concurrent password change during update window -> MUST PASS (no false positive!)
    const newHash = hashPasswordSync('UserChangedPass!2026');
    fx.db.run("UPDATE users SET password_hash = ?, password_changed_at = datetime('now') WHERE id = ?", newHash, employees[4].id);
    fx.db.appendAuditLog({
      actorUserId: employees[4].id,
      actorRole: 'employee',
      action: 'auth.password_changed',
      targetType: 'user',
      targetId: String(employees[4].id),
      status: 'success',
    });

    // Also simulate external Nextcloud circuit breaker OPEN -> MUST NOT trigger rollback!
    fx.db.run(
      `INSERT OR REPLACE INTO nextcloud_runtime_state (installation_key, circuit_state, circuit_open_until_ms, updated_at)
       VALUES ('http://127.0.0.1:1', 'open', ?, datetime('now'))`,
      Date.now() + 120_000
    );

    const postOk = verifyPostUpdateBaseline(fx.db, fx.cfg, {
      baselineUuid: pre.baselineUuid,
      toVersion: CURRENT_VERSION,
      expectedSchema: 23,
      rollbackAvailable: true,
    });
    assert.equal(postOk.ok, true, 'Authorized concurrent password change + external outage must pass local post-update checks');
    assert.equal(postOk.shouldRollback, false, 'External service unavailability must NEVER trigger rollback');
    assert.equal(postOk.comparison.externalUnavailableOnly, true);
    assert.equal(postOk.comparison.employeeComparison.concurrentAuthorizedChanges.length, 1);

    // Scenario B: Simulate critical regression (lost Nextcloud credential + unexpected password hash tamper)
    resetNextcloudRuntimeState(fx.db, 'http://127.0.0.1:1');
    const pre2 = capturePreUpdateBaseline(fx.db, fx.cfg, { fromVersion: '1.10.7', toVersion: '1.10.8', jobId: 43 });
    fx.db.run("UPDATE user_integrations SET access_secret_enc = NULL WHERE user_id = ? AND provider = 'nextcloud'", employees[2].id);
    fx.db.run("UPDATE users SET password_hash = ? WHERE id = ?", hashPasswordSync('UnauthorizedTamper!1'), employees[7].id);

    const postFail = verifyPostUpdateBaseline(fx.db, fx.cfg, {
      baselineUuid: pre2.baselineUuid,
      toVersion: CURRENT_VERSION,
      expectedSchema: 23,
      rollbackAvailable: true,
    });
    assert.equal(postFail.ok, false, 'Lost credential & unexpected password change MUST fail post-update diagnostics');
    assert.equal(postFail.shouldRollback, true, 'Critical local integrity regression MUST signal safe rollback');
    const codes = postFail.comparison.criticalRegressions.map(r => r.code);
    assert.ok(codes.includes('NEXTCLOUD_CREDENTIAL_LOST'));
    assert.ok(codes.includes('UNEXPECTED_PASSWORD_HASH_CHANGE'));
    // Automated processes must be halted to prevent destructive cascades
    assert.equal(getDiagnosticSettings(fx.db).pauseBackgroundDiagnostics, true);

    // Scenario C: Encryption key change detected immediately
    const wrongKeyCfg = { ...fx.cfg, dataKey: crypto.randomBytes(32) };
    const postKeyMismatch = verifyPostUpdateBaseline(fx.db, wrongKeyCfg, {
      baselineUuid: pre2.baselineUuid,
      toVersion: CURRENT_VERSION,
      expectedSchema: 23,
      rollbackAvailable: true,
    });
    assert.equal(postKeyMismatch.ok, false);
    assert.ok(postKeyMismatch.comparison.criticalRegressions.some(r => r.code === 'ENCRYPTION_KEY_CHANGED'));
  } finally {
    fx.cleanup();
  }
});

test('4. Pre-update blocks deployment on low disk space & migration checksum tamper', () => {
  const fx = createFixture({ diskStats: { totalBytes: 1024 * 1024 * 1024, availableBytes: 20 * 1024 * 1024 } }); // only 20 MB free
  try {
    seedProductionLikeDataset(fx.db, fx.cfg, 'http://127.0.0.1:1');
    const lowDiskPre = capturePreUpdateBaseline(fx.db, fx.cfg, { fromVersion: '1.10.7', toVersion: '1.10.8' });
    assert.equal(lowDiskPre.blocked, true, 'Critically low disk space MUST block deployment');
    assert.ok(lowDiskPre.blockingErrors.some(e => e.code === 'INSUFFICIENT_DISK_SPACE'));

    // Tamper historical migration checksum
    fx.db.run("UPDATE schema_migrations SET checksum = 'deadbeef0000' WHERE version = '001'");
    const migCheck = verifyHistoricalMigrationChecksumsLocal(fx.db);
    assert.equal(migCheck.ok, false);
    const tamperPre = capturePreUpdateBaseline(fx.db, fx.cfg, { fromVersion: '1.10.7', toVersion: '1.10.8' });
    assert.equal(tamperPre.blocked, true);
    assert.ok(tamperPre.blockingErrors.some(e => e.code === 'MIGRATION_CHECKSUM_MISMATCH'));
  } finally {
    fx.cleanup();
  }
});

test('5. Safe, bounded, idempotent self-healing recovery preserves passwords/keys and enforces retry limits', () => {
  const fx = createFixture();
  try {
    const { employees } = seedProductionLikeDataset(fx.db, fx.cfg, 'http://127.0.0.1:1');
    const pwBefore = fx.db.get('SELECT password_hash FROM users WHERE id = ?', employees[1].id).password_hash;
    const keyFpBefore = computeKeyContinuityFingerprint(fx.cfg).composite;

    // 1. Corrupt ciphertext mislabeled as needs_reauth -> safe recovery fixes status to 'error' preserving ciphertext!
    fx.db.run("UPDATE user_integrations SET access_secret_enc = 'enc:v1:CORRUPT:TAG:CT', status = 'needs_reauth' WHERE user_id = ? AND provider = 'nextcloud'", employees[1].id);
    // 2. Valid decryptable integration stuck in 'rate_limited' after cooldown cleared -> recovered to 'connected'
    fx.db.run("UPDATE user_integrations SET status = 'rate_limited', last_sync_at = datetime('now') WHERE user_id = ? AND provider = 'nextcloud'", employees[2].id);
    // 3. Delete singleton row to test config baseline restoration
    fx.db.run('DELETE FROM nextcloud_control_settings WHERE id = 1');

    saveDiagnosticSettings(fx.db, { maxRetryAttempts: 2, autoRecoveryEnabled: true });

    const actions1 = runSafeRecovery(fx.db, fx.cfg, { runUuid: 'rec-run-1' });
    assert.ok(actions1.some(a => a.actionType === 'restore_config_baseline' && a.targetComponent === 'nextcloud_control_settings'));
    assert.ok(actions1.some(a => a.actionType === 'reconcile_integration_status' && a.targetId === String(employees[1].id)));
    assert.ok(actions1.some(a => a.actionType === 'reconcile_integration_status' && a.targetId === String(employees[2].id)));

    const emp1Row = fx.db.get("SELECT status, access_secret_enc FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", employees[1].id);
    assert.equal(emp1Row.status, 'error', 'Decrypt error reconciled from needs_reauth to error');
    assert.equal(emp1Row.access_secret_enc, 'enc:v1:CORRUPT:TAG:CT', 'Ciphertext preserved untouched');

    const emp2Row = fx.db.get("SELECT status FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", employees[2].id);
    assert.equal(emp2Row.status, 'connected', 'Recovered temporary rate_limited integration back to connected');

    // Password hash and encryption keys NEVER touched by recovery
    assert.equal(fx.db.get('SELECT password_hash FROM users WHERE id = ?', employees[1].id).password_hash, pwBefore);
    assert.equal(computeKeyContinuityFingerprint(fx.cfg).composite, keyFpBefore);

    // Bounded retries: running again repeatedly cannot create infinite loops
    fx.db.run("UPDATE user_integrations SET status = 'needs_reauth' WHERE user_id = ? AND provider = 'nextcloud'", employees[1].id);
    runSafeRecovery(fx.db, fx.cfg, { runUuid: 'rec-run-2' }); // attempt 2 (hits maxRetryAttempts=2)
    fx.db.run("UPDATE user_integrations SET status = 'needs_reauth' WHERE user_id = ? AND provider = 'nextcloud'", employees[1].id);
    const actions3 = runSafeRecovery(fx.db, fx.cfg, { runUuid: 'rec-run-3' }); // attempt 3 MUST be skipped!
    assert.ok(!actions3.some(a => a.targetId === String(employees[1].id)), 'Bounded retry cap must prevent infinite recovery loops');
  } finally {
    fx.cleanup();
  }
});

test('6. Server overload protection & Stage B controlled external verification (429 abort, budget cap, emergency suspension)', async () => {
  let upstreamCalls = 0;
  let return429 = false;
  const fakeNc = http.createServer((req, res) => {
    upstreamCalls++;
    if (return429) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
      return res.end(JSON.stringify({ ocs: { meta: { statuscode: 429, message: 'Too Many Requests' } } }));
    }
    if (req.url.includes('/cloud/user')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ocs: { meta: { status: 'ok', statuscode: 200 }, data: { id: 'nc_uid', email: 'emp@bebest.local', 'display-name': 'Emp' } } }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ocs: { meta: { status: 'ok', statuscode: 200 }, data: { capabilities: { spreed: { features: ['chat-v2'] } } } } }));
  });
  await new Promise(r => fakeNc.listen(0, '127.0.0.1', r));
  const ncUrl = `http://127.0.0.1:${fakeNc.address().port}`;
  const fx = createFixture({ ncBaseUrl: ncUrl });
  try {
    seedProductionLikeDataset(fx.db, fx.cfg, ncUrl);
    // Make last_sync_at stale so candidates are eligible for Stage B
    fx.db.run("UPDATE user_integrations SET last_sync_at = '2020-01-01 00:00:00'");

    // 6A. Conservative default: externalVerificationEnabled is FALSE -> 0 requests!
    const defRes = await runControlledExternalVerification(fx.db, fx.cfg);
    assert.equal(defRes.skipped, true);
    assert.equal(defRes.outboundRequests, 0);
    assert.equal(upstreamCalls, 0);

    // 6B. Enable Stage B with strict budget = 3 -> never checks more than 3 of 12 accounts!
    saveDiagnosticSettings(fx.db, { externalVerificationEnabled: true, externalRequestBudget: 3 });
    saveNextcloudControlSettings(fx.db, null, { operatingMode: 'automatic', globalRpmLimit: 120, perUserRpmLimit: 30 });
    const budgeted = await runControlledExternalVerification(fx.db, fx.cfg);
    assert.equal(budgeted.skipped, false);
    assert.equal(budgeted.outboundRequests, 3, 'Stage B must strictly cap requests to externalRequestBudget=3');

    // 6C. Upstream 429 immediately suspends batch on first failure!
    return429 = true;
    fx.db.run("UPDATE user_integrations SET last_sync_at = '2020-01-01 00:00:00'");
    const callsBefore429 = upstreamCalls;
    const rateLimited = await runControlledExternalVerification(fx.db, fx.cfg);
    assert.equal(rateLimited.abortedForUpstream, true);
    assert.equal(rateLimited.status, DIAG_STATUS.EXTERNAL_UNAVAILABLE);
    assert.ok(upstreamCalls - callsBefore429 <= 2, '429 must immediately suspend remaining batch');

    // 6D. Emergency Integration Suspension blocks all Stage B calls even with force=true
    resetNextcloudRuntimeState(fx.db, ncUrl);
    return429 = false;
    saveDiagnosticSettings(fx.db, { emergencyIntegrationSuspension: true });
    const callsBeforeSusp = upstreamCalls;
    const suspended = await runControlledExternalVerification(fx.db, fx.cfg, { force: true });
    assert.equal(suspended.skipped, true);
    assert.equal(suspended.reason, 'emergency_integration_suspension_active');
    assert.equal(upstreamCalls, callsBeforeSusp);

    // 6E. High application latency overload guard defers scheduled background diagnostics while keeping interactive Priority 2 allowed
    saveDiagnosticSettings(fx.db, { emergencyIntegrationSuspension: false, appLatencyThresholdMs: 200 });
    for (let i = 0; i < 10; i++) recordAppResponseMetric(950, 200);
    const bgEval = evaluateResourcePressure(fx.db, fx.cfg, WORKLOAD_PRIORITY.OPTIONAL_DIAGNOSTICS);
    assert.equal(bgEval.allowed, false);
    assert.ok(bgEval.reason.includes('app_latency'));
    const interEval = evaluateResourcePressure(fx.db, fx.cfg, WORKLOAD_PRIORITY.INTERACTIVE_EMPLOYEE);
    assert.equal(interEval.allowed, true, 'Interactive employee operations must stay prioritized under load');
    const deferredRun = await runDiagnosticSuite(fx.db, fx.cfg, { mode: 'local', triggerSource: 'scheduled' });
    assert.equal(deferredRun.deferred, true);
  } finally {
    fx.cleanup();
    await new Promise(r => fakeNc.close(r));
  }
});

test('7. Super Admin RBAC and full /api/admin/diagnostics/* route suite + history filtering + sanitized download', async () => {
  const fx = createFixture();
  try {
    const { employees } = seedProductionLikeDataset(fx.db, fx.cfg, 'http://127.0.0.1:1');
    const sa = employees[0];
    const admin = employees[1];
    const emp = employees[4];
    const routes = createRoutes(fx.db, fx.cfg);

    // Non-super-admin roles strictly denied
    await assert.rejects(() => callRoute(routes, 'GET', '/api/admin/diagnostics/overview', { user: admin }), err => err.status === 403);
    await assert.rejects(() => callRoute(routes, 'GET', '/api/admin/diagnostics/overview', { user: emp }), err => err.status === 403);
    await assert.rejects(() => callRoute(routes, 'POST', '/api/admin/diagnostics/run', { user: admin, body: { mode: 'local' } }), err => err.status === 403);

    // Super Admin full endpoints
    const ov = (await callRoute(routes, 'GET', '/api/admin/diagnostics/overview', { user: sa })).result;
    assert.ok([DIAG_STATUS.HEALTHY, DIAG_STATUS.WARNING].includes(ov.overallStatus));
    assert.equal(ov.employeeSummary.total, 15);

    const empsRes = (await callRoute(routes, 'GET', '/api/admin/diagnostics/employees', { user: sa, query: 'search=emp3' })).result;
    assert.equal(empsRes.employees.length, 1);
    assert.equal(empsRes.employees[0].email, 'emp3@bebest.local');

    const intRes = (await callRoute(routes, 'GET', '/api/admin/diagnostics/integrations', { user: sa })).result;
    assert.ok(intRes.components.nextcloudAuth && intRes.components.googleDrive && intRes.components.claudeMcp && intRes.components.encryptionIntegrity);

    const runRes = (await callRoute(routes, 'POST', '/api/admin/diagnostics/run', { user: sa, body: { mode: 'local', allowExternal: false, autoRecover: true } })).result;
    assert.equal(runRes.ok, true);
    assert.ok(runRes.run.runUuid);

    const histRes = (await callRoute(routes, 'GET', '/api/admin/diagnostics/history', { user: sa, query: `severity=${encodeURIComponent(runRes.run.overallStatus)}` })).result;
    assert.ok(histRes.items.length >= 1);

    const exp = await callRoute(routes, 'GET', `/api/admin/diagnostics/runs/${runRes.run.runUuid}/export`, { user: sa });
    assert.equal(exp.captured.status, 200);
    const parsedExport = JSON.parse(Buffer.from(exp.captured.body).toString('utf8'));
    assert.equal(parsedExport.runUuid, runRes.run.runUuid);

    // Settings persistence
    const savedSet = (await callRoute(routes, 'PUT', '/api/admin/diagnostics/settings', {
      user: sa,
      body: { diagnosticIntervalSeconds: 1800, externalRequestBudget: 6, minFreeDiskMb: 512 },
    })).result;
    assert.equal(savedSet.settings.diagnosticIntervalSeconds, 1800);
    assert.equal(savedSet.settings.externalRequestBudget, 6);
    assert.equal(savedSet.settings.minFreeDiskMb, 512);
    assert.equal(getDiagnosticSettings(fx.db).minFreeDiskMb, 512);

    // Pause shortcut syncs with Nextcloud Control
    const pauseRes = (await callRoute(routes, 'POST', '/api/admin/diagnostics/pause', {
      user: sa,
      body: { pauseBackgroundDiagnostics: true, pauseNextcloudBackground: true, emergencyIntegrationSuspension: false },
    })).result;
    assert.equal(pauseRes.settings.pauseBackgroundDiagnostics, true);
    assert.equal(pauseRes.nextcloudEmergency.pauseBackground, true);

    const updRes = (await callRoute(routes, 'GET', '/api/admin/diagnostics/updates', { user: sa })).result;
    assert.ok(Array.isArray(updRes.items));
  } finally {
    fx.cleanup();
  }
});
