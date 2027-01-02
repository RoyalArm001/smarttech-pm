import { registerMcpManagementRoutes, buildMcpDiagnostics } from '../../src/mcp/mcp-server.mjs';
import { getMcpSettings, saveMcpSettings, employeeMcpAllowed, saveEmployeeMcpPermission, evaluateEmployeeMcpAccess, MCP_ALLOWED_ROLES } from '../../src/mcp/mcp-oauth.mjs';
import { diagnoseIntegrationsLocal } from '../../src/diagnostics/diagnostics.mjs';
import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { createRequestHandler } from '../../src/core/http.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import { encryptField, generateTotpSecret, hashPassword } from '../../src/auth/crypto.mjs';
import { mfaSubkey } from '../../src/auth/auth.mjs';
import { upsertIntegration } from '../../src/integrations/integrations-store.mjs';
import { upstreamBreakers, upstreamHostScheduler } from '../../src/integrations/integrations-net.mjs';
import { clearNextcloudCapabilitiesCache } from '../../src/integrations/integrations-nextcloud.mjs';

function generateTotpAt(base32Secret, stepOffset = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(base32Secret).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const ch of clean) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const key = Buffer.from(bytes);
  const step = Math.floor(Date.now() / 30_000) + stepOffset;
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

function httpReq(baseUrl, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

function startMockNextcloud() {
  const state = { rateLimit: false };
  const server = http.createServer((req, res) => {
    if (state.rateLimit) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '2' });
      res.end(JSON.stringify({ message: 'Too Many Requests' }));
      return;
    }
    if (req.url.startsWith('/ocs/v2.php/apps/spreed/api/v4/room')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ocs: {
          data: [{
            token: 'room_alpha',
            type: 2,
            displayName: 'Alpha Team Chat',
            description: 'Project updates',
            unreadMessages: 2,
            lastActivity: Math.floor(Date.now() / 1000),
          }],
        },
      }));
      return;
    }
    if (req.url.startsWith('/ocs/v2.php/apps/spreed/api/v1/chat/room_alpha')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ocs: {
          data: [{
            id: 501,
            token: 'room_alpha',
            actorType: 'users',
            actorId: 'director',
            actorDisplayName: 'Director',
            message: 'Please review the Q4 specification',
            timestamp: Math.floor(Date.now() / 1000),
            messageType: 'comment',
          }],
        },
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ocs: { data: [] } }));
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        state,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

test('MCP OAuth 2.1 + 2FA, all 18 tools, RBAC isolation, concurrency, Nextcloud Talk, personal tokens & revocation', async () => {
  upstreamBreakers.clear();
  upstreamHostScheduler.clear();
  clearNextcloudCapabilitiesCache();

  const nc = await startMockNextcloud();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stpm-mcp-test-'));
  const cfg = loadConfig({
    NODE_ENV: 'test',
    SMARTTECH_DATA_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'cfg_only_mcp',
    DB_USER: 'root',
    DB_PASSWORD: 'test-config-password',
    SESSION_SECRET: 's'.repeat(48),
    DATA_ENCRYPTION_KEY: 'k'.repeat(64),
    NEXTCLOUD_DEFAULT_URL: nc.baseUrl,
    NEXTCLOUD_ALLOWED_HOSTS: new URL(nc.baseUrl).host,
  });
  cfg.integrations.allowLocalInTest = true;
  const db = openDatabase(path.join(dir, 'test.sqlite'));
  initSqliteBackupSchema(db.raw);
  const routes = createRoutes(db, cfg);
  const handler = createRequestHandler({ db, cfg, routes });
  const appServer = http.createServer(handler);
  await new Promise(r => appServer.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${appServer.address().port}`;
  cfg.appOrigin = baseUrl;

  try {
    const pwdHash = await hashPassword('StrongPass!2026');
    const dirSecret = generateTotpSecret();
    const pm1Secret = generateTotpSecret();
    const pm2Secret = generateTotpSecret();

    const dirId = Number(db.run(
      "INSERT INTO users (name, email, password_hash, access, active, account_status, mfa_enabled) VALUES ('Director Անի', 'director@bebest.am', ?, 'super_admin', 1, 'active', 1)",
      pwdHash
    ).lastInsertRowid);
    db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(dirSecret, mfaSubkey(cfg), `user:${dirId}`), dirId);

    const pm1Id = Number(db.run(
      "INSERT INTO users (name, email, password_hash, access, active, account_status, mfa_enabled) VALUES ('PM One', 'pm1@bebest.am', ?, 'manager', 1, 'active', 1)",
      pwdHash
    ).lastInsertRowid);
    db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(pm1Secret, mfaSubkey(cfg), `user:${pm1Id}`), pm1Id);

    const pm2Id = Number(db.run(
      "INSERT INTO users (name, email, password_hash, access, active, account_status, mfa_enabled) VALUES ('PM Two', 'pm2@bebest.am', ?, 'manager', 1, 'active', 1)",
      pwdHash
    ).lastInsertRowid);
    db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(pm2Secret, mfaSubkey(cfg), `user:${pm2Id}`), pm2Id);

    // Seed 2 projects: PM1 owns Project 1, PM2 owns Project 2 (PM2 must NEVER access Project 1!).
    const p1Id = Number(db.run(
      "INSERT INTO projects (name, description, status, priority, owner_id, deadline) VALUES ('Երևան Tower', 'Main build', 'active', 'high', ?, '2026-12-30')",
      pm1Id
    ).lastInsertRowid);
    const p2Id = Number(db.run(
      "INSERT INTO projects (name, description, status, priority, owner_id, deadline) VALUES ('Gyumri Hub', 'Secondary', 'active', 'medium', ?, '2026-12-31')",
      pm2Id
    ).lastInsertRowid);
    db.run(
      "INSERT INTO tasks (project_id, title, description, status, priority, assignee_id, due_date, created_by) VALUES (?, 'Overdue Electrical Audit', 'Inspect panels', 'progress', 'critical', ?, '2025-01-10', ?)",
      p1Id, pm1Id, dirId
    );
    db.run(
      "INSERT INTO work_logs (project_id, user_id, work_date, hours, description, billable) VALUES (?, ?, '2026-12-15', 4.5, 'Site inspection', 1)",
      p1Id, pm1Id
    );

    // Connect Nextcloud for Director
    upsertIntegration(db, cfg, {
      userId: dirId,
      provider: 'nextcloud',
      baseUrl: nc.baseUrl,
      authType: 'admin_preconfigured',
      accountId: 'director',
      loginName: 'director',
      accountEmail: 'director@bebest.am',
      accountName: 'Director',
      accessSecret: 'nc-app-pass',
      capabilities: { talkInstalled: true, talkRoomApiVersion: 'v4', filesEnabled: true },
      status: 'connected',
    });

    // 1. OAuth Discovery (RFC 9728 & RFC 8414) + 401 WWW-Authenticate on /mcp
    const prm = await httpReq(baseUrl, 'GET', '/.well-known/oauth-protected-resource');
    assert.equal(prm.status, 200);
    assert.equal(prm.json.resource, `${baseUrl}/mcp`);
    assert.deepEqual(prm.json.authorization_servers, [baseUrl]);

    const asm = await httpReq(baseUrl, 'GET', '/.well-known/oauth-authorization-server');
    assert.equal(asm.status, 200);
    assert.equal(asm.json.authorization_endpoint, `${baseUrl}/oauth/authorize`);
    assert.equal(asm.json.token_endpoint, `${baseUrl}/oauth/token`);
    assert.deepEqual(asm.json.code_challenge_methods_supported, ['S256']);

    const unauthMcp = await httpReq(baseUrl, 'POST', '/mcp', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(unauthMcp.status, 401);
    assert.ok(String(unauthMcp.headers['www-authenticate'] || '').includes('/.well-known/oauth-protected-resource'));

    // 2. Dynamic Client Registration (RFC 7591) with official Claude callback + reject invalid redirect
    const badReg = await httpReq(baseUrl, 'POST', '/oauth/register', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Evil', redirect_uris: ['http://evil.example.com/cb'] }),
    });
    assert.equal(badReg.status, 400);

    const claudeReg = await httpReq(baseUrl, 'POST', '/oauth/register', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(claudeReg.status, 201);
    const clientId = claudeReg.json.client_id;

    // Helper to execute full OAuth 2.1 + PKCE S256 + 2FA login flow
    async function authorizeUser(email, totpSecret, scopes = ['pm.read', 'pm.write', 'chat.read'], stepOffset = 0) {
      const verifier = crypto.randomBytes(32).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const qs = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        scope: scopes.join(' '),
        state: 'st123',
      });
      const getAuth = await httpReq(baseUrl, 'GET', `/oauth/authorize?${qs}`);
      assert.equal(getAuth.status, 200);
      const csrfCookie = (getAuth.headers['set-cookie'] || []).find(c => c.startsWith('stpm_mcp_oauth_csrf=')).split(';')[0];
      const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(getAuth.text);
      assert.ok(csrfMatch);

      const form = new URLSearchParams({
        csrf_token: csrfMatch[1],
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        scope: scopes.join(' '),
        state: 'st123',
        email,
        password: 'StrongPass!2026',
        totp_code: generateTotpAt(totpSecret, stepOffset),
        decision: 'approve',
      });
      for (const sc of scopes) form.append('approved_scopes', sc);

      const postAuth = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrfCookie },
        body: form.toString(),
      });
      assert.equal(postAuth.status, 302);
      const loc = new URL(postAuth.headers.location);
      const code = loc.searchParams.get('code');
      assert.ok(code);
      assert.equal(loc.searchParams.get('state'), 'st123');

      const tokRes = await httpReq(baseUrl, 'POST', '/oauth/token', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code_verifier: verifier,
          resource: `${baseUrl}/mcp`,
        }).toString(),
      });
      assert.equal(tokRes.status, 200);
      return { ...tokRes.json, code, verifier };
    }

    // 3. Authorize Director (all 3 scopes) & PM2 (read-only)
    const dirTokens = await authorizeUser('director@bebest.am', dirSecret, ['pm.read', 'pm.write', 'chat.read'], 0);
    const pm2Tokens = await authorizeUser('pm2@bebest.am', pm2Secret, ['pm.read'], 0);

    // 4. Token isolation: MCP token must be REJECTED by regular /api/state endpoint!
    const apiWithMcpToken = await httpReq(baseUrl, 'GET', '/api/state', {
      headers: { Authorization: `Bearer ${dirTokens.access_token}` },
    });
    assert.equal(apiWithMcpToken.status, 401, 'MCP token must NOT be accepted by unrelated /api/* endpoints');

    // Helper for MCP JSON-RPC calls
    async function mcpCall(token, method, params = {}) {
      const res = await httpReq(baseUrl, 'POST', '/mcp', {
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return res;
    }

    // 5. MCP initialize + tools/list
    const initRes = await mcpCall(dirTokens.access_token, 'initialize', { protocolVersion: '2025-03-26' });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.json.result.protocolVersion, '2025-03-26');

    const dirTools = await mcpCall(dirTokens.access_token, 'tools/list');
    assert.equal(dirTools.json.result.tools.length, 43, 'All 43 pm.read/pm.write/chat.read MCP tools must be exposed');

    const pm2Tools = await mcpCall(pm2Tokens.access_token, 'tools/list');
    assert.equal(pm2Tools.json.result.tools.every(t => t.annotations.readOnlyHint === true), true, 'pm.read token must only list read-only tools');

    // 6. Phase 1 Read-only tools + PM2 cross-project isolation + Armenian search
    const ov = await mcpCall(dirTokens.access_token, 'tools/call', { name: 'get_overview', arguments: {} });
    assert.equal(ov.json.result.isError, false);
    assert.equal(ov.json.result.structuredContent.projects.total, 2);
    assert.equal(ov.json.result.structuredContent.tasks.overdue, 1);

    const armSearch = await mcpCall(dirTokens.access_token, 'tools/call', { name: 'list_projects', arguments: { search: 'Երևան' } });
    assert.equal(armSearch.json.result.structuredContent.items.length, 1);
    assert.equal(armSearch.json.result.structuredContent.items[0].id, p1Id);

    // PM2 must NOT access PM1's Project 1!
    const pm2Forbidden = await mcpCall(pm2Tokens.access_token, 'tools/call', { name: 'get_project', arguments: { projectId: p1Id } });
    assert.equal(pm2Forbidden.json.result.isError, true);
    assert.ok(pm2Forbidden.json.result.content[0].text.includes('FORBIDDEN'));

    // PM2 read-only token must NOT call create_task!
    const pm2WriteDenied = await mcpCall(pm2Tokens.access_token, 'tools/call', {
      name: 'create_task',
      arguments: { projectId: p2Id, title: 'Unauthorized write' },
    });
    assert.equal(pm2WriteDenied.json.result.isError, true);
    assert.ok(pm2WriteDenied.json.result.content[0].text.includes('INSUFFICIENT_SCOPE'));

    // 7. Phase 2 Write tools: create_task + idempotencyKey + update_task + optimistic concurrency + comment + request
    const create1 = await mcpCall(dirTokens.access_token, 'tools/call', {
      name: 'create_task',
      arguments: { projectId: p1Id, title: 'Prepare HVAC Schedule', assigneeId: pm1Id, dueDate: '2026-12-28', idempotencyKey: 'idem-hvac-1' },
    });
    assert.equal(create1.json.result.isError, false);
    const createdTask = create1.json.result.structuredContent;
    assert.equal(createdTask.createdSource, 'claude');

    // Duplicate retry with same idempotencyKey returns cached result without creating duplicate!
    const createReplay = await mcpCall(dirTokens.access_token, 'tools/call', {
      name: 'create_task',
      arguments: { projectId: p1Id, title: 'Prepare HVAC Schedule', assigneeId: pm1Id, dueDate: '2026-12-28', idempotencyKey: 'idem-hvac-1' },
    });
    assert.equal(createReplay.json.result.structuredContent.id, createdTask.id);
    assert.equal(createReplay.json.result.structuredContent.idempotentReplay, true);

    // Concurrency conflict check on update_task
    const badUpdate = await mcpCall(dirTokens.access_token, 'tools/call', {
      name: 'update_task',
      arguments: { taskId: createdTask.id, status: 'done', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' },
    });
    assert.equal(badUpdate.json.result.isError, true);
    assert.ok(badUpdate.json.result.content[0].text.includes('CONFLICT'));

    const goodUpdate = await mcpCall(dirTokens.access_token, 'tools/call', {
      name: 'update_task',
      arguments: { taskId: createdTask.id, status: 'done', expectedUpdatedAt: createdTask.updatedAt },
    });
    assert.equal(goodUpdate.json.result.isError, false);
    assert.equal(goodUpdate.json.result.structuredContent.status, 'done');

    const commentRes = await mcpCall(dirTokens.access_token, 'tools/call', {
      name: 'add_task_comment',
      arguments: { taskId: createdTask.id, body: 'Confirmed via Claude AI' },
    });
    assert.equal(commentRes.json.result.structuredContent.createdSource, 'claude');

    const reqCreate = await mcpCall(dirTokens.access_token, 'tools/call', {
      name: 'create_request',
      arguments: { projectId: p1Id, title: 'Order 200m Copper Cable', managerId: pm1Id },
    });
    assert.equal(reqCreate.json.result.structuredContent.workflowType, 'request');
    assert.equal(reqCreate.json.result.structuredContent.approvalStage, 'pending_manager');

    // 8. Phase 3 Nextcloud Talk & rate-limit resilience
    const chats = await mcpCall(dirTokens.access_token, 'tools/call', { name: 'list_chats', arguments: {} });
    assert.equal(chats.json.result.isError, false);
    assert.equal(chats.json.result.structuredContent.items[0].token, 'room_alpha');

    const msgs = await mcpCall(dirTokens.access_token, 'tools/call', { name: 'get_chat_messages', arguments: { roomToken: 'room_alpha' } });
    assert.equal(msgs.json.result.isError, false);
    assert.equal(msgs.json.result.structuredContent.messages[0].id, 501);

    // Nextcloud 429 must NOT mark user's Nextcloud integration as needs_reauth!
    nc.state.rateLimit = true;
    const rlChat = await mcpCall(dirTokens.access_token, 'tools/call', { name: 'list_chats', arguments: {} });
    assert.equal(rlChat.json.result.isError, true);
    const ncRow = db.get("SELECT status FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", dirId);
    assert.equal(ncRow.status, 'connected', 'Temporary Nextcloud 429 during MCP call must NEVER set needs_reauth');
    nc.state.rateLimit = false;

    // 9. Refresh token rotation + reuse detection revokes entire token family!
    const refreshed = await httpReq(baseUrl, 'POST', '/oauth/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: dirTokens.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    assert.equal(refreshed.status, 200);
    assert.notEqual(refreshed.json.access_token, dirTokens.access_token);
    assert.notEqual(refreshed.json.refresh_token, dirTokens.refresh_token);

    // Reusing the OLD rotated refresh token must trigger reuse detection and revoke the entire family!
    const reuseAttempt = await httpReq(baseUrl, 'POST', '/oauth/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: dirTokens.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    assert.equal(reuseAttempt.status, 400);

    // The newly rotated access token must ALSO be immediately invalidated!
    const afterReuse = await mcpCall(refreshed.json.access_token, 'tools/list');
    assert.equal(afterReuse.status, 401, 'Refresh token reuse detection must revoke the entire connection family');

    // 10. Immediate revocation via /oauth/revoke for PM2
    const rev = await httpReq(baseUrl, 'POST', '/oauth/revoke', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: pm2Tokens.access_token }).toString(),
    });
    assert.equal(rev.status, 200);
    const pm2AfterRevoke = await mcpCall(pm2Tokens.access_token, 'tools/list');
    assert.equal(pm2AfterRevoke.status, 401, 'Disconnected token must be rejected immediately');

    // 11. Distributed rate limit check (set min limit=10, 11th call returns 429 + Retry-After)
    db.run('UPDATE mcp_settings SET rate_limit_per_min = 10 WHERE id = 1');
    const pm1Tokens = await authorizeUser('pm1@bebest.am', pm1Secret, ['pm.read'], 0);
    for (let i = 0; i < 10; i++) {
      assert.equal((await mcpCall(pm1Tokens.access_token, 'ping')).status, 200);
    }
    const rlResp = await mcpCall(pm1Tokens.access_token, 'ping');
    assert.equal(rlResp.status, 429);
    assert.ok(Number(rlResp.headers['retry-after']) >= 1);

    const management = [];
    registerMcpManagementRoutes((method, path, opts, handler) => management.push({ method, path, opts, handler }), { db, cfg });
    const settingsRoute = management.find(r => r.path === '/api/admin/mcp/settings');
    const employeeRoute = management.find(r => r.path === '/api/admin/mcp/users/:id/permission');
    assert.deepEqual(settingsRoute.opts.roles, ['super_admin']);
    assert.deepEqual(employeeRoute.opts.roles, ['super_admin']);
    const overview = management.find(r => r.path === '/api/admin/mcp/overview').handler({ req: { headers: {} }, url: new URL('http://localhost/api/admin/mcp/overview') });
    assert.ok(overview.employees.some(e => e.userId === pm1Id && e.enabled === true));
    assert.throws(() => employeeRoute.handler({ user: { id: dirId, access: 'super_admin' }, params: { id: '1.5' }, body: { enabled: false } }), e => e.status === 400);
    // Backend employee policy revokes already-issued access and refresh credentials.
    assert.throws(() => saveEmployeeMcpPermission(db, { id: pm1Id, access: 'manager' }, pm1Id, { enabled: false }), e => e.status === 403);
    assert.throws(() => saveMcpSettings(db, { id: dirId, access: 'super_admin' }, { enabled: 'false' }), e => e.status === 400);
    saveEmployeeMcpPermission(db, { id: dirId, access: 'super_admin' }, pm1Id, { enabled: false });
    assert.equal(employeeMcpAllowed(db, pm1Id), false);
    assert.equal((await mcpCall(pm1Tokens.access_token, 'ping')).status, 401);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM mcp_tokens WHERE user_id = ? AND revoked_at IS NULL', pm1Id).n, 0);
    saveEmployeeMcpPermission(db, { id: dirId, access: 'super_admin' }, pm1Id, { enabled: true });
    assert.equal((await mcpCall(pm1Tokens.access_token, 'ping')).status, 401, 'Re-enabling cannot revive revoked credentials');
    assert.equal(employeeMcpAllowed({ get() { throw new Error('db down'); } }, pm1Id), false);
    assert.equal(getMcpSettings({ get() { throw new Error('db down'); } }).enabled, false);
    saveMcpSettings(db, { id: dirId, access: 'super_admin' }, { allowedRoles: [] });
    assert.deepEqual(getMcpSettings(db).allowedRoles, []);
    assert.equal((await mcpCall(pm1Tokens.access_token, 'ping')).status, 401);

    // 12. Verify www.bebest.am permanent HTTPS redirect (fixes MISDIRECTED_REQUEST)
    const prodCfg = { ...cfg, isProduction: true, appOrigin: 'https://bebest.am', allowedHosts: new Set(['bebest.am']) };
    const prodHandler = createRequestHandler({ db, cfg: prodCfg, routes });
    const prodSrv = http.createServer(prodHandler);
    await new Promise(r => prodSrv.listen(0, '127.0.0.1', r));
    const prodUrl = `http://127.0.0.1:${prodSrv.address().port}`;
    try {
      const wwwRes = await httpReq(prodUrl, 'GET', '/mcp?check=1', { headers: { Host: 'www.bebest.am' } });
      assert.equal(wwwRes.status, 308);
      assert.equal(wwwRes.headers.location, 'https://bebest.am/mcp?check=1');

      const evilHost = await httpReq(prodUrl, 'GET', '/mcp', { headers: { Host: 'evil.example.com' } });
      assert.equal(evilHost.status, 421);
    } finally {
      await new Promise(r => prodSrv.close(r));
    }
  } finally {
    upstreamBreakers.clear();
    upstreamHostScheduler.clear();
    clearNextcloudCapabilitiesCache();
    await new Promise(r => appServer.close(r));
    await nc.close();
    try { db.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('Claude MCP 2025-11-25 connector compatibility: CIMD, client_secret_basic, GET/HEAD 401 WWW-Authenticate, CORS, CSP form-action & .htaccess', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mcp-compat-'));
  const dbPath = path.join(dir, 'compat.db');
  const db = openDatabase(dbPath);
  initSqliteBackupSchema(db.raw);

  const cfg = loadConfig({
    NODE_ENV: 'test',
    SMARTTECH_DATA_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'cfg_only_mcp_compat',
    DB_USER: 'root',
    DB_PASSWORD: 'test-config-password',
    SESSION_SECRET: 's'.repeat(48),
    DATA_ENCRYPTION_KEY: 'c'.repeat(64),
  });
  cfg.integrations.allowLocalInTest = true;

  const dirSecret = generateTotpSecret();
  const dirHash = await hashPassword('DirectorPass!2026');
  const dirId = Number(db.run(
    `INSERT INTO users (name, title, email, password_hash, access, active, mfa_enabled, mfa_secret_enc, account_status)
     VALUES ('Director User', 'Director', 'dir@bebest.am', ?, 'super_admin', 1, 1, ?, 'active')`,
    dirHash, encryptField(dirSecret, mfaSubkey(cfg), 'user:1')
  ).lastInsertRowid);
  db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(dirSecret, mfaSubkey(cfg), `user:${dirId}`), dirId);

  // Local mock CIMD metadata server (simulates Claude Client ID Metadata Document)
  let cimdOrigin = '';
  const cimdSrv = http.createServer((req, res) => {
    if (req.url === '/oauth/claude-client.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        client_id: `${cimdOrigin}/oauth/claude-client.json`,
        client_name: 'Claude CIMD Connector',
        client_uri: 'https://claude.ai',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'pm.read pm.write',
      }));
      return;
    }
    if (req.url === '/oauth/spoofed-client.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        client_id: 'https://someone-else.example/wrong-id.json',
        client_name: 'Spoofed',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => cimdSrv.listen(0, '127.0.0.1', r));
  cimdOrigin = `http://127.0.0.1:${cimdSrv.address().port}`;

  const routes = createRoutes(db, cfg);
  const handler = createRequestHandler({ db, cfg, routes });
  const appServer = http.createServer(handler);
  await new Promise(r => appServer.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${appServer.address().port}`;
  cfg.appOrigin = baseUrl;

  try {
    // 1. All discovery endpoints support GET & HEAD and cross-origin CORS headers
    for (const p of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/mcp',
      '/.well-known/openid-configuration',
    ]) {
      const g = await httpReq(baseUrl, 'GET', p, { headers: { Origin: 'https://claude.ai' } });
      assert.equal(g.status, 200, `GET ${p} must return 200`);
      assert.equal(g.headers['access-control-allow-origin'], 'https://claude.ai');
      assert.equal(g.headers['cross-origin-resource-policy'], 'cross-origin');
      assert.equal(g.headers['access-control-allow-credentials'], undefined, 'Discovery CORS must never allow credentials');
      const h = await httpReq(baseUrl, 'HEAD', p);
      assert.equal(h.status, 200, `HEAD ${p} must return 200`);
    }

    // 2. OPTIONS CORS preflight on /mcp works for Claude, Gemini & MCP Inspector, rejects evil origins
    for (const allowedOrigin of ['https://claude.ai', 'https://claude.com', 'https://gemini.google.com', 'https://aistudio.google.com', 'http://localhost:6274']) {
      const opt = await httpReq(baseUrl, 'OPTIONS', '/mcp', {
        headers: {
          Origin: allowedOrigin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type,authorization,mcp-protocol-version',
        },
      });
      assert.equal(opt.status, 204, `OPTIONS /mcp must succeed for ${allowedOrigin}`);
      assert.equal(opt.headers['access-control-allow-origin'], allowedOrigin);
      assert.match(String(opt.headers['access-control-expose-headers'] || ''), /WWW-Authenticate/);
      assert.match(String(opt.headers['access-control-allow-headers'] || ''), /MCP-Protocol-Version/);
    }
    const evilOpt = await httpReq(baseUrl, 'OPTIONS', '/mcp', { headers: { Origin: 'https://evil.example' } });
    assert.equal(evilOpt.status, 403, 'Disallowed foreign Origin on /mcp must return 403');

    // 3. Unauthenticated GET, HEAD, DELETE, POST /mcp ALL return 401 + RFC 9728 WWW-Authenticate
    for (const m of ['GET', 'HEAD', 'DELETE', 'POST']) {
      const r = await httpReq(baseUrl, m, '/mcp', {
        headers: m === 'POST' ? { 'Content-Type': 'application/json' } : {},
        body: m === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) : null,
      });
      assert.equal(r.status, 401, `Unauthenticated ${m} /mcp must return 401 (never 405/204)`);
      assert.match(String(r.headers['www-authenticate'] || ''), /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
    }
    const badTok = await httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: 'Bearer stpm_mcpa_invalid', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(badTok.status, 401);
    assert.match(String(badTok.headers['www-authenticate'] || ''), /error="invalid_token"/);

    // 4. Client ID Metadata Document (CIMD) end-to-end OAuth 2.1 + 2FA + CSP form-action + MCP 2025-11-25
    const cimdClientId = `${cimdOrigin}/oauth/claude-client.json`;
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');

    // Spoofed CIMD (mismatched client_id inside document) must be rejected
    const spoofRes = await httpReq(
      baseUrl,
      'GET',
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(`${cimdOrigin}/oauth/spoofed-client.json`)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${challenge}&code_challenge_method=S256`
    );
    assert.equal(spoofRes.status, 400);

    // Valid CIMD authorize GET — also tests origin-level resource normalization (baseUrl -> baseUrl/mcp)
    const authGet = await httpReq(
      baseUrl,
      'GET',
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(cimdClientId)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(baseUrl)}&scope=${encodeURIComponent('claudeai pm.read')}&state=cimd_st_1`
    );
    assert.equal(authGet.status, 200);
    assert.match(String(authGet.headers['content-security-policy'] || ''), /form-action 'self' https:\/\/claude\.ai/, 'CSP form-action must allow validated OAuth callback origin');
    assert.match(String(authGet.headers['content-security-policy'] || ''), /style-src 'unsafe-inline'/);
    const csrfCookie = (authGet.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const csrfMatch = /name="csrf_token" value="([^"]+)"/.exec(authGet.text);
    assert.ok(csrfMatch?.[1]);

    const authPost = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrfCookie },
      body: new URLSearchParams({
        csrf_token: csrfMatch[1],
        response_type: 'code',
        client_id: cimdClientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        scope: 'pm.read',
        state: 'cimd_st_1',
        email: 'dir@bebest.am',
        password: 'DirectorPass!2026',
        totp_code: generateTotpAt(dirSecret, -1),
        approved_scopes: 'pm.read',
        decision: 'approve',
      }).toString(),
    });
    assert.equal(authPost.status, 302);
    const cbUrl = new URL(authPost.headers.location);
    assert.equal(cbUrl.origin + cbUrl.pathname, 'https://claude.ai/api/mcp/auth_callback');
    assert.equal(cbUrl.searchParams.get('state'), 'cimd_st_1');
    const cimdCode = cbUrl.searchParams.get('code');
    assert.ok(cimdCode);

    const cimdTok = await httpReq(baseUrl, 'POST', '/oauth/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: cimdCode,
        client_id: cimdClientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: verifier,
        resource: baseUrl,
      }).toString(),
    });
    assert.equal(cimdTok.status, 200);
    assert.ok(cimdTok.json.access_token.startsWith('stpm_mcpa_'));

    // Authenticated Streamable HTTP MCP 2025-11-25 negotiation + GET/HEAD/DELETE semantics
    const init202511 = await httpReq(baseUrl, 'POST', '/mcp', {
      headers: {
        Authorization: `Bearer ${cimdTok.json.access_token}`,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-11-25',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Claude', version: '2.0' } },
      }),
    });
    assert.equal(init202511.status, 200);
    assert.equal(init202511.json.result.protocolVersion, '2025-11-25');
    assert.equal(init202511.headers['mcp-protocol-version'], '2025-11-25');

    const authGetMcp = await httpReq(baseUrl, 'GET', '/mcp', { headers: { Authorization: `Bearer ${cimdTok.json.access_token}` } });
    assert.equal(authGetMcp.status, 405, 'Authenticated GET /mcp on stateless server must return 405');
    const authHeadMcp = await httpReq(baseUrl, 'HEAD', '/mcp', { headers: { Authorization: `Bearer ${cimdTok.json.access_token}` } });
    assert.equal(authHeadMcp.status, 200);
    const authDelMcp = await httpReq(baseUrl, 'DELETE', '/mcp', { headers: { Authorization: `Bearer ${cimdTok.json.access_token}` } });
    assert.equal(authDelMcp.status, 204);

    // 5. Confidential client_secret_basic DCR + token exchange WITHOUT client_id in form body
    const basicReg = await httpReq(baseUrl, 'POST', '/oauth/register', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Basic Confidential',
        redirect_uris: ['https://claude.com/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'client_secret_basic',
      }),
    });
    assert.equal(basicReg.status, 201);
    assert.ok(basicReg.json.client_id && basicReg.json.client_secret);

    const v2 = crypto.randomBytes(32).toString('base64url');
    const c2 = crypto.createHash('sha256').update(v2, 'ascii').digest('base64url');
    const ag2 = await httpReq(
      baseUrl,
      'GET',
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(basicReg.json.client_id)}&redirect_uri=${encodeURIComponent('https://claude.com/api/mcp/auth_callback')}&code_challenge=${c2}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}`
    );
    assert.equal(ag2.status, 200);
    const ck2 = (ag2.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const cs2 = /name="csrf_token" value="([^"]+)"/.exec(ag2.text)[1];
    const ap2 = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: ck2 },
      body: new URLSearchParams({
        csrf_token: cs2,
        response_type: 'code',
        client_id: basicReg.json.client_id,
        redirect_uri: 'https://claude.com/api/mcp/auth_callback',
        code_challenge: c2,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        scope: 'pm.read',
        email: 'dir@bebest.am',
        password: 'DirectorPass!2026',
        totp_code: generateTotpAt(dirSecret, 0),
        approved_scopes: 'pm.read',
        decision: 'approve',
      }).toString(),
    });
    assert.equal(ap2.status, 302);
    const code2 = new URL(ap2.headers.location).searchParams.get('code');
    const basicHeader = 'Basic ' + Buffer.from(`${encodeURIComponent(basicReg.json.client_id)}:${encodeURIComponent(basicReg.json.client_secret)}`).toString('base64');
    // Note: client_id intentionally omitted from POST body — must be read from Authorization: Basic header!
    const basicTok = await httpReq(baseUrl, 'POST', '/oauth/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basicHeader },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code2,
        redirect_uri: 'https://claude.com/api/mcp/auth_callback',
        code_verifier: v2,
      }).toString(),
    });
    assert.equal(basicTok.status, 200, 'client_secret_basic token exchange without body.client_id must succeed');
    assert.ok(basicTok.json.access_token.startsWith('stpm_mcpa_'));

    // 6. Verify deploy/cpanel-security.htaccess permits OAuth/MCP .well-known discovery while blocking dotfiles
    const htaccess = fs.readFileSync(path.join(process.cwd(), 'deploy', 'cpanel-security.htaccess'), 'utf8');
    assert.match(htaccess, /oauth-protected-resource/);
    assert.match(htaccess, /oauth-authorization-server/);
    assert.match(htaccess, /openid-configuration/);
    assert.ok(htaccess.includes('RewriteRule "(^|/)\\." - [F,L]'), '.htaccess must continue blocking dotfiles');
  } finally {
    await new Promise(r => appServer.close(r));
    await new Promise(r => cimdSrv.close(r));
    try { db.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('MCP Admin policy_mode (allow/deny/inherit), HR role, per-employee scopes, diagnostics, audit filtering & zero Nextcloud calls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mcp-admin-'));
  // Track if any Nextcloud HTTP call occurs during MCP admin reads
  let nextcloudHits = 0;
  const fakeNc = http.createServer((req, res) => {
    nextcloudHits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise(r => fakeNc.listen(0, '127.0.0.1', r));
  const fakeNcOrigin = `http://127.0.0.1:${fakeNc.address().port}`;
  let db = null;
  let appServer = null;
  try {
  const cfg = loadConfig({
    NODE_ENV: 'test',
    SMARTTECH_DATA_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'cfg_only_mcp_admin',
    DB_USER: 'root',
    DB_PASSWORD: 'test-config-password',
    SESSION_SECRET: 's'.repeat(48),
    DATA_ENCRYPTION_KEY: 'k'.repeat(64),
    NEXTCLOUD_DEFAULT_URL: fakeNcOrigin,
    NEXTCLOUD_ALLOWED_HOSTS: new URL(fakeNcOrigin).host,
  });
  cfg.integrations.allowLocalInTest = true;
  db = openDatabase(path.join(dir, 'mcp-admin.sqlite'));
  initSqliteBackupSchema(db.raw);

  const saHash = await hashPassword('SuperAdmin!2026');
  const admHash = await hashPassword('AdminPass!2026');
  const hrHash = await hashPassword('HrPass!2026');
  const emp1Hash = await hashPassword('EmpOnePass!2026');
  const emp2Hash = await hashPassword('EmpTwoPass!2026');
  const empNoMfaHash = await hashPassword('EmpNoMfa!2026');

  const saSecret = generateTotpSecret();
  const hrSecret = generateTotpSecret();
  const emp1Secret = generateTotpSecret();
  const emp2Secret = generateTotpSecret();

  const insertUser = (name, email, role, hash, mfaSecret) => {
    const r = db.run(
      `INSERT INTO users (name, email, access, password_hash, active, account_status, mfa_enabled)
       VALUES (?, ?, ?, ?, 1, 'active', ?)`,
      name, email, role, hash, mfaSecret ? 1 : 0
    );
    const uid = Number(r.lastInsertRowid);
    if (mfaSecret) {
      db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(mfaSecret, mfaSubkey(cfg), `user:${uid}`), uid);
    }
    return uid;
  };

  const saId = insertUser('Super Admin', 'sa@bebest.am', 'super_admin', saHash, saSecret);
  const admId = insertUser('Regular Admin', 'adm@bebest.am', 'admin', admHash, null);
  const hrId = insertUser('HR Specialist', 'hr@bebest.am', 'hr', hrHash, hrSecret);
  const emp1Id = insertUser('Employee One', 'emp1@bebest.am', 'employee', emp1Hash, emp1Secret);
  const emp2Id = insertUser('Employee Two', 'emp2@bebest.am', 'employee', emp2Hash, emp2Secret);
  const empNoMfaId = insertUser('Employee No2FA', 'nomfa@bebest.am', 'employee', empNoMfaHash, null);

  // Store Nextcloud credentials for emp1 to verify MCP admin NEVER triggers Nextcloud traffic
  upsertIntegration(db, cfg, {
    userId: emp1Id,
    provider: 'nextcloud',
    baseUrl: fakeNcOrigin,
    authType: 'admin_preconfigured',
    accountLogin: 'emp1',
    secret: { username: 'emp1', password: 'nc-secret-password' },
    status: 'connected',
  });

  // Restrict global allowedRoles to super_admin + admin only (reproducing role denial for employee & hr)
  saveMcpSettings(db, { id: saId, access: 'super_admin' }, {
    enabled: true,
    allowedRoles: ['super_admin', 'admin'],
    allowedScopes: ['pm.read', 'pm.write'],
    personalTokensEnabled: true,
    rateLimitPerMin: 90,
  });

  const routes = createRoutes(db, cfg);
  const handler = createRequestHandler({ db, cfg, routes });
  appServer = http.createServer(handler);
  await new Promise(r => appServer.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${appServer.address().port}`;
  cfg.appOrigin = baseUrl;

  const loginAs = async (email, password, secret = null) => {
    let res = await httpReq(baseUrl, 'POST', '/api/v1/login', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(res.status, 200, `Login for ${email} must succeed (got ${res.status}: ${res.text})`);
    if (res.json?.mfaRequired) {
      assert.ok(secret, `MFA required for ${email} but no TOTP secret supplied`);
      res = await httpReq(baseUrl, 'POST', '/api/v1/auth/mfa/verify', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: res.json.challengeId, code: generateTotpAt(secret, 0) }),
      });
      assert.equal(res.status, 200, `MFA verify for ${email} must succeed (got ${res.status}: ${res.text})`);
    }
    const cookies = (res.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const csrf = (res.headers['set-cookie'] || []).map(c => /^(?:stpm_)?csrf=([^;]+)/.exec(c)?.[1]).find(Boolean) || res.json?.csrfToken || '';
    return { cookies, csrf };
  };

    assert.ok(MCP_ALLOWED_ROLES.includes('hr'), 'hr role must be supported in MCP_ALLOWED_ROLES');

    const sa = await loginAs('sa@bebest.am', 'SuperAdmin!2026', saSecret);
    const adm = await loginAs('adm@bebest.am', 'AdminPass!2026');
    const emp1 = await loginAs('emp1@bebest.am', 'EmpOnePass!2026', emp1Secret);
    const emp2 = await loginAs('emp2@bebest.am', 'EmpTwoPass!2026', emp2Secret);

    // 1. Register DCR OAuth client for authorization checks
    const dcr = await httpReq(baseUrl, 'POST', '/oauth/register', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Policy Test',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(dcr.status, 201);

    const attemptOAuth = async (email, password, secret, scope = 'pm.read', stepOffset = 0) => {
      const verifier = crypto.randomBytes(32).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
      const ag = await httpReq(
        baseUrl,
        'GET',
        `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.json.client_id)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent(scope)}`
      );
      const ck = (ag.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
      const cs = /name="csrf_token" value="([^"]+)"/.exec(ag.text)[1];
      const ap = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: ck },
        body: new URLSearchParams({
          csrf_token: cs,
          response_type: 'code',
          client_id: dcr.json.client_id,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          resource: `${baseUrl}/mcp`,
          scope,
          email,
          password,
          totp_code: secret ? generateTotpAt(secret, stepOffset) : '',
          approved_scopes: scope,
          decision: 'approve',
        }).toString(),
      });
      return { ap, verifier };
    };

    // 2. Reproduce "Для вашей роли подключение MCP отключено администратором" for emp1 & hr
    const deniedEmp1 = await attemptOAuth('emp1@bebest.am', 'EmpOnePass!2026', emp1Secret, 'pm.read', -1);
    assert.notEqual(deniedEmp1.ap.status, 302, 'Role-denied employee must NOT receive OAuth redirect');
    assert.match(deniedEmp1.ap.text, /Для вашей роли подключение MCP отключено администратором/);

    // 3. Regular Admin can read overview (200) but CANNOT mutate settings or permissions (403)
    const admOv = await httpReq(baseUrl, 'GET', '/api/admin/mcp/overview', { headers: { Cookie: adm.cookies } });
    assert.equal(admOv.status, 200);
    const admMutate = await httpReq(baseUrl, 'PUT', `/api/admin/mcp/users/${emp1Id}/permission`, {
      headers: { Cookie: adm.cookies, 'X-CSRF-Token': adm.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ policyMode: 'allow', allowedScopes: ['pm.read'] }),
    });
    assert.equal(admMutate.status, 403);

    // Employee CANNOT read admin overview or audit (403)
    const empOv = await httpReq(baseUrl, 'GET', '/api/admin/mcp/overview', { headers: { Cookie: emp1.cookies } });
    assert.equal(empOv.status, 403);
    const empAud = await httpReq(baseUrl, 'GET', '/api/admin/mcp/audit', { headers: { Cookie: emp1.cookies } });
    assert.equal(empAud.status, 403);

    // 4. Super Admin grants individual read-only allow ONLY to emp1 WITHOUT changing emp1's role or opening emp2
    const grantRes = await httpReq(baseUrl, 'PUT', `/api/admin/mcp/users/${emp1Id}/permission`, {
      headers: { Cookie: sa.cookies, 'X-CSRF-Token': sa.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ policyMode: 'allow', allowedScopes: ['pm.read'] }),
    });
    assert.equal(grantRes.status, 200);
    assert.equal(grantRes.json.policyMode, 'allow');
    assert.deepEqual(grantRes.json.allowedScopes, ['pm.read']);

    // Verify role stayed 'employee'
    const emp1Db = db.get('SELECT access FROM users WHERE id = ?', emp1Id);
    assert.equal(emp1Db.access, 'employee', 'Individual MCP override must NEVER escalate user role');

    // Verify emp1 OAuth now SUCCEEDS, while emp2 is STILL denied
    const okEmp1 = await attemptOAuth('emp1@bebest.am', 'EmpOnePass!2026', emp1Secret, 'pm.read pm.write', 1);
    assert.equal(okEmp1.ap.status, 302, `Individually allowed employee must pass OAuth without role escalation (got ${okEmp1.ap.status})`);
    const emp1Code = new URL(okEmp1.ap.headers.location).searchParams.get('code');
    const emp1Tok = await httpReq(baseUrl, 'POST', '/oauth/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: emp1Code,
        client_id: dcr.json.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: okEmp1.verifier,
      }).toString(),
    });
    assert.equal(emp1Tok.status, 200);
    assert.equal(emp1Tok.json.scope, 'pm.read', 'Per-employee allowedScopes must cap granted OAuth scopes to pm.read');

    const deniedEmp2 = await attemptOAuth('emp2@bebest.am', 'EmpTwoPass!2026', emp2Secret, 'pm.read', 1);
    assert.notEqual(deniedEmp2.ap.status, 302, 'Other employees in the same role must remain denied');
    assert.match(deniedEmp2.ap.text, /Для вашей роли подключение MCP отключено администратором/);

    // 5. Individual allow STILL enforces mandatory 2FA (empNoMfa cannot connect)
    const grantNoMfa = await httpReq(baseUrl, 'PUT', `/api/admin/mcp/users/${empNoMfaId}/permission`, {
      headers: { Cookie: sa.cookies, 'X-CSRF-Token': sa.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ policyMode: 'allow', allowedScopes: ['pm.read'] }),
    });
    assert.equal(grantNoMfa.status, 200);
    const deniedNoMfa = await attemptOAuth('nomfa@bebest.am', 'EmpNoMfa!2026', null, 'pm.read');
    assert.notEqual(deniedNoMfa.ap.status, 302, 'Employee without 2FA must remain blocked even with individual allow');
    assert.match(deniedNoMfa.ap.text, /двухфакторн|2FA/i);
    assert.match(deniedNoMfa.ap.text, /Настройки → Безопасность → Включить 2FA/);
    assert.match(deniedNoMfa.ap.text, /подтвердите настройку кодом/);
    assert.match(deniedNoMfa.ap.text, /href="\/#settings\/security" target="_blank" rel="noopener noreferrer"/);
    // Reuse the existing authenticated QR enrollment API, then authorize MCP with that same factor.
    const enrolling = await loginAs('nomfa@bebest.am', 'EmpNoMfa!2026');
    const enrollmentHeaders = { Cookie: enrolling.cookies, 'X-CSRF-Token': enrolling.csrf, 'Content-Type': 'application/json' };
    const setup = await httpReq(baseUrl, 'POST', '/api/v1/auth/mfa/setup', {
      headers: enrollmentHeaders, body: JSON.stringify({ currentPassword: 'EmpNoMfa!2026' }),
    });
    assert.equal(setup.status, 200);
    assert.match(setup.json.otpauthUri, /^otpauth:\/\/totp\//);
    assert.ok(setup.json.secret);
    assert.equal(db.get('SELECT mfa_enabled FROM users WHERE id = ?', empNoMfaId).mfa_enabled, 0, 'Generating a QR must not activate MFA before confirmation');
    const confirmed = await httpReq(baseUrl, 'POST', '/api/v1/auth/mfa/confirm', {
      headers: enrollmentHeaders, body: JSON.stringify({ code: generateTotpAt(setup.json.secret) }),
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.mfaEnabled, true);
    const connectedAfterEnrollment = await attemptOAuth('nomfa@bebest.am', 'EmpNoMfa!2026', setup.json.secret, 'pm.read', 1);
    assert.equal(connectedAfterEnrollment.ap.status, 302, 'Confirmed profile factor must also authorize Claude MCP');

    // 6. Verify HR role can be enabled in allowedRoles via Super Admin settings
    const settingsRes = await httpReq(baseUrl, 'PUT', '/api/admin/mcp/settings', {
      headers: { Cookie: sa.cookies, 'X-CSRF-Token': sa.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        allowedRoles: ['super_admin', 'admin', 'hr'],
        allowedScopes: ['pm.read', 'pm.write'],
        personalTokensEnabled: true,
        rateLimitPerMin: 90,
      }),
    });
    assert.equal(settingsRes.status, 200);
    assert.ok(settingsRes.json.allowedRoles.includes('hr'));

    const okHr = await attemptOAuth('hr@bebest.am', 'HrPass!2026', hrSecret, 'pm.read');
    assert.equal(okHr.ap.status, 302, 'HR role must authorize once enabled in allowedRoles');

    // 7. Individual deny revokes emp1 active OAuth tokens immediately
    const denyEmp1 = await httpReq(baseUrl, 'PUT', `/api/admin/mcp/users/${emp1Id}/permission`, {
      headers: { Cookie: sa.cookies, 'X-CSRF-Token': sa.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ policyMode: 'deny' }),
    });
    assert.equal(denyEmp1.status, 200);
    const revokedPing = await httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${emp1Tok.json.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(revokedPing.status, 401, 'Denied employee active bearer token must be revoked immediately');

    // 8. Overview, Diagnostics (all 8 checks + diagnoseIntegrations), and Audit filtering
    const ov = await httpReq(baseUrl, 'GET', '/api/admin/mcp/overview?includeRevoked=1', { headers: { Cookie: sa.cookies } });
    assert.equal(ov.status, 200);
    assert.ok(Array.isArray(ov.json.employees) && ov.json.employees.length >= 6);
    assert.ok(Array.isArray(ov.json.diagnostics?.checks) && ov.json.diagnostics.checks.length === 8);
    assert.ok(ov.json.stats.authFailuresTotal >= 3, 'Real auth failures must be recorded in stats');
    assert.ok(ov.json.stats.revokedConnections >= 1, 'Revoked connections must be counted');

    const intDiag = diagnoseIntegrationsLocal(db, cfg);
    assert.ok(intDiag.components.claudeMcp, 'diagnoseIntegrationsLocal must include claudeMcp');
    assert.equal(intDiag.components.claudeMcp.checksCount, 8);

    const audFail = await httpReq(baseUrl, 'GET', '/api/admin/mcp/audit?status=denied&limit=20', { headers: { Cookie: sa.cookies } });
    assert.equal(audFail.status, 200);
    assert.ok(audFail.json.items.length >= 2);
    assert.ok(audFail.json.items.every(l => l.status === 'denied'));
    // Ensure zero token or secret exposure in audit payloads
    const audText = JSON.stringify(audFail.json);
    assert.ok(!audText.includes('stpm_mcpa_'), 'Audit logs must never expose access tokens');
    assert.ok(!audText.includes('nc-secret-password'), 'Audit logs must never expose credentials');

    // 8b. Google Gemini CLI personal token (2FA required) -> MCP initialize + tools/list + clientFamily === 'gemini'
    const gemTok = await httpReq(baseUrl, 'POST', '/api/mcp/personal-tokens', {
      headers: { Cookie: sa.cookies, 'X-CSRF-Token': sa.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Gemini CLI',
        expiresInDays: 30,
        totpCode: generateTotpAt(saSecret, 1),
        scopes: ['pm.read'],
      }),
    });
    assert.equal(gemTok.status, 200, `Gemini CLI personal token creation must succeed (got ${gemTok.status}: ${gemTok.text})`);
    assert.ok(gemTok.json.token.startsWith('stpm_mcpp_'));
    const gemInit = await httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${gemTok.json.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Gemini CLI', version: '1.0' } } }),
    });
    assert.equal(gemInit.status, 200);
    assert.equal(gemInit.json.result.protocolVersion, '2025-11-25');
    const saMcpStatus = await httpReq(baseUrl, 'GET', '/api/mcp/status', { headers: { Cookie: sa.cookies } });
    assert.equal(saMcpStatus.status, 200);
    const gemConn = saMcpStatus.json.connections.find(c => c.label === 'Gemini CLI');
    assert.ok(gemConn, 'Gemini CLI connection must appear in /api/mcp/status');
    assert.equal(gemConn.clientFamily, 'gemini', 'Gemini CLI connection must report clientFamily=gemini');

    // 9. Zero Nextcloud HTTP requests generated by any MCP admin operation
    assert.equal(nextcloudHits, 0, 'MCP administration & diagnostics must generate ZERO Nextcloud requests');

    // Suppress unused helper warnings
    assert.equal(typeof buildMcpDiagnostics, 'function');
    assert.equal(typeof evaluateEmployeeMcpAccess, 'function');
    assert.ok(emp2 && saId && admId && hrId);
  } finally {
    try { appServer?.closeAllConnections?.(); } catch { /* ignore */ }
    try { fakeNc?.closeAllConnections?.(); } catch { /* ignore */ }
    if (appServer) await new Promise(r => appServer.close(r));
    await new Promise(r => fakeNc.close(r));
    try { db?.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('v2.0.4 OAuth consent exposes pm.write/chat.read when client omits scope or sends claudeai, enforces per-user caps, and fixes MCP write RBAC', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mcp-v204-'));
  let db = null;
  let appServer = null;
  try {
    const cfg = loadConfig({
      NODE_ENV: 'test',
      SMARTTECH_DATA_DIR: dir,
      DB_TYPE: 'mysql',
      DB_HOST: '127.0.0.1',
      DB_PORT: '3307',
      DB_NAME: 'cfg_only_mcp_v204',
      DB_USER: 'root',
      DB_PASSWORD: 'test-config-password',
      SESSION_SECRET: 's'.repeat(48),
      DATA_ENCRYPTION_KEY: 'd'.repeat(64),
    });
    cfg.integrations.allowLocalInTest = true;
    db = openDatabase(path.join(dir, 'v204.sqlite'));
    initSqliteBackupSchema(db.raw);

    const saHash = await hashPassword('SuperPass!2026');
    const admHash = await hashPassword('AdminPass!2026');
    const mgrHash = await hashPassword('ManagerPass!2026');
    const admSecret = generateTotpSecret();
    const mgrSecret = generateTotpSecret();

    const insertUser = (name, email, role, hash, mfaSecret) => {
      const r = db.run(
        `INSERT INTO users (name, email, access, password_hash, active, account_status, mfa_enabled)
         VALUES (?, ?, ?, ?, 1, 'active', ?)`,
        name, email, role, hash, mfaSecret ? 1 : 0
      );
      const uid = Number(r.lastInsertRowid);
      if (mfaSecret) {
        db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(mfaSecret, mfaSubkey(cfg), `user:${uid}`), uid);
      }
      return uid;
    };

    const saId = insertUser('Super', 'sa@bebest.am', 'super_admin', saHash, null);
    const admId = insertUser('Admin Full', 'adm@bebest.am', 'admin', admHash, admSecret);
    const mgrId = insertUser('Manager Limited', 'mgr@bebest.am', 'manager', mgrHash, mgrSecret);
    const projId = Number(db.run(
      "INSERT INTO projects (name, description, status, priority, owner_id) VALUES ('MCP Alpha', 'Test project', 'active', 'high', ?)",
      mgrId
    ).lastInsertRowid);

    saveMcpSettings(db, { id: saId, access: 'super_admin' }, {
      enabled: true,
      allowedRoles: ['super_admin', 'admin', 'manager'],
      allowedScopes: ['pm.read', 'pm.write', 'chat.read', 'mail.read', 'mail.send'],
      personalTokensEnabled: true,
      rateLimitPerMin: 120,
    });

    const routes = createRoutes(db, cfg);
    const handler = createRequestHandler({ db, cfg, routes });
    appServer = http.createServer(handler);
    await new Promise(r => appServer.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${appServer.address().port}`;
    cfg.appOrigin = baseUrl;

    const dcr = await httpReq(baseUrl, 'POST', '/oauth/register', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Web v204',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(dcr.status, 201);

    // 1. Client omits scope completely -> consent page MUST still offer pm.read, pm.write, chat.read (only pm.read pre-checked)
    const v1 = crypto.randomBytes(32).toString('base64url');
    const c1 = crypto.createHash('sha256').update(v1, 'ascii').digest('base64url');
    const agNoScope = await httpReq(
      baseUrl,
      'GET',
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.json.client_id)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${c1}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}`
    );
    assert.equal(agNoScope.status, 200);
    assert.match(agNoScope.text, /value="pm\.read"\s+checked/, 'pm.read must stay checked by default');
    assert.match(agNoScope.text, /value="pm\.write"(?!\s+checked)/, 'pm.write must be visible and unchecked by default');
    assert.match(agNoScope.text, /value="chat\.read"(?!\s+checked)/, 'chat.read must be visible and unchecked by default');

    assert.match(agNoScope.text, /value="mail\.read"(?!\s+checked)/, 'Mailbox access requires explicit consent');
    assert.match(agNoScope.text, /value="mail\.send"(?!\s+checked)/, 'Sending email requires separate consent');

    // Wrong 2FA preserves checked pm.write + chat.read on re-render
    const ck1 = (agNoScope.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const cs1 = /name="csrf_token" value="([^"]+)"/.exec(agNoScope.text)[1];
    const retryParams = new URLSearchParams({
      csrf_token: cs1,
      response_type: 'code',
      client_id: dcr.json.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code_challenge: c1,
      code_challenge_method: 'S256',
      resource: `${baseUrl}/mcp`,
      scope: '',
      email: 'adm@bebest.am',
      password: 'AdminPass!2026',
      totp_code: '000000',
      decision: 'approve',
    });
    retryParams.append('approved_scopes', 'pm.read');
    retryParams.append('approved_scopes', 'pm.write');
    retryParams.append('approved_scopes', 'chat.read');
    const badTotpRes = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: ck1 },
      body: retryParams.toString(),
    });
    assert.equal(badTotpRes.status, 200);
    assert.match(badTotpRes.text, /value="pm\.write"\s+checked/, 'Retry page must preserve checked pm.write');
    assert.match(badTotpRes.text, /value="chat\.read"\s+checked/, 'Retry page must preserve checked chat.read');

    // 2. Client sends only scope=claudeai -> Admin checks pm.read + pm.write + chat.read -> token gets ALL 3 scopes
    const v2 = crypto.randomBytes(32).toString('base64url');
    const c2 = crypto.createHash('sha256').update(v2, 'ascii').digest('base64url');
    const agClaude = await httpReq(
      baseUrl,
      'GET',
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.json.client_id)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${c2}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=claudeai`
    );
    assert.equal(agClaude.status, 200);
    const ck2 = (agClaude.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const cs2 = /name="csrf_token" value="([^"]+)"/.exec(agClaude.text)[1];
    const okParams = new URLSearchParams({
      csrf_token: cs2,
      response_type: 'code',
      client_id: dcr.json.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code_challenge: c2,
      code_challenge_method: 'S256',
      resource: `${baseUrl}/mcp`,
      scope: 'claudeai',
      email: 'adm@bebest.am',
      password: 'AdminPass!2026',
      totp_code: generateTotpAt(admSecret, 0),
      decision: 'approve',
    });
    okParams.append('approved_scopes', 'pm.read');
    okParams.append('approved_scopes', 'pm.write');
    okParams.append('approved_scopes', 'chat.read');
    const apOk = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: ck2 },
      body: okParams.toString(),
    });
    assert.equal(apOk.status, 302);
    const code = new URL(apOk.headers.location).searchParams.get('code');
    const tokRes = await httpReq(baseUrl, 'POST', '/oauth/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: dcr.json.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: v2,
      }).toString(),
    });
    assert.equal(tokRes.status, 200);
    assert.equal(tokRes.json.scope, 'pm.read pm.write chat.read');

    const rpc = (method, params = {}, id = 1) => httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${tokRes.json.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });

    const toolsRes = await rpc('tools/list');
    assert.equal(toolsRes.status, 200);
    const toolNames = toolsRes.json.result.tools.map(t => t.name);
    for (const reqTool of ['create_task', 'update_task', 'add_task_comment', 'update_project', 'create_request', 'update_request', 'list_chats']) {
      assert.ok(toolNames.includes(reqTool), `tools/list must include ${reqTool}`);
    }

    // Real admin write operations: create_task, update_task, add_task_comment, update_project (previously returned 403!)
    const created = await rpc('tools/call', { name: 'create_task', arguments: { projectId: projId, title: 'Admin MCP Write Task', priority: 'high', status: 'todo' } }, 2);
    assert.equal(Boolean(created.json.result?.isError), false, `create_task failed: ${created.text}`);
    const newTaskId = created.json.result.structuredContent.id;
    assert.ok(newTaskId > 0);

    const updated = await rpc('tools/call', { name: 'update_task', arguments: { taskId: newTaskId, status: 'progress', title: 'Admin MCP Task Updated' } }, 3);
    assert.equal(Boolean(updated.json.result?.isError), false, `update_task failed: ${updated.text}`);
    assert.equal(updated.json.result.structuredContent.status, 'progress');

    const cmt = await rpc('tools/call', { name: 'add_task_comment', arguments: { taskId: newTaskId, body: 'Admin MCP comment ok' } }, 4);
    assert.equal(Boolean(cmt.json.result?.isError), false, `add_task_comment failed: ${cmt.text}`);

    const projUpd = await rpc('tools/call', { name: 'update_project', arguments: { projectId: projId, description: 'Updated by admin via MCP' } }, 5);
    assert.equal(Boolean(projUpd.json.result?.isError), false, `update_project failed: ${projUpd.text}`);

    // 3. Per-employee scope restriction (allowedScopes: ['pm.read']) blocks tampered POST approved_scopes=pm.write
    saveEmployeeMcpPermission(db, { id: saId, access: 'super_admin' }, mgrId, { policyMode: 'allow', allowedScopes: ['pm.read'] });
    const v3 = crypto.randomBytes(32).toString('base64url');
    const c3 = crypto.createHash('sha256').update(v3, 'ascii').digest('base64url');
    const agMgr = await httpReq(
      baseUrl,
      'GET',
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.json.client_id)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${c3}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}`
    );
    const ck3 = (agMgr.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const cs3 = /name="csrf_token" value="([^"]+)"/.exec(agMgr.text)[1];
    const tamperParams = new URLSearchParams({
      csrf_token: cs3,
      response_type: 'code',
      client_id: dcr.json.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code_challenge: c3,
      code_challenge_method: 'S256',
      resource: `${baseUrl}/mcp`,
      scope: '',
      email: 'mgr@bebest.am',
      password: 'ManagerPass!2026',
      totp_code: generateTotpAt(mgrSecret, 0),
      decision: 'approve',
    });
    tamperParams.append('approved_scopes', 'pm.read');
    tamperParams.append('approved_scopes', 'pm.write');
    tamperParams.append('approved_scopes', 'chat.read');
    const apTamper = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: ck3 },
      body: tamperParams.toString(),
    });
    assert.equal(apTamper.status, 302);
    const mgrCode = new URL(apTamper.headers.location).searchParams.get('code');
    const mgrTok = await httpReq(baseUrl, 'POST', '/oauth/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: mgrCode,
        client_id: dcr.json.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: v3,
      }).toString(),
    });
    assert.equal(mgrTok.status, 200);
    assert.equal(mgrTok.json.scope, 'pm.read', 'Per-employee allowedScopes must block tampered pm.write/chat.read');

    // 4. Manager with pm.write on their own project/task passes RBAC (verifies camelCase/canEditProject fix)
    saveEmployeeMcpPermission(db, { id: saId, access: 'super_admin' }, mgrId, { policyMode: 'allow', allowedScopes: ['pm.read', 'pm.write'] });
    const v4 = crypto.randomBytes(32).toString('base64url');
    const c4 = crypto.createHash('sha256').update(v4, 'ascii').digest('base64url');
    const agMgr2 = await httpReq(
      baseUrl,
      'GET',
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.json.client_id)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=${c4}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}`
    );
    const ck4 = (agMgr2.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const cs4 = /name="csrf_token" value="([^"]+)"/.exec(agMgr2.text)[1];
    const mgrOkParams = new URLSearchParams({
      csrf_token: cs4,
      response_type: 'code',
      client_id: dcr.json.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code_challenge: c4,
      code_challenge_method: 'S256',
      resource: `${baseUrl}/mcp`,
      scope: '',
      email: 'mgr@bebest.am',
      password: 'ManagerPass!2026',
      totp_code: generateTotpAt(mgrSecret, 1),
      decision: 'approve',
    });
    mgrOkParams.append('approved_scopes', 'pm.read');
    mgrOkParams.append('approved_scopes', 'pm.write');
    const apMgr2 = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: ck4 },
      body: mgrOkParams.toString(),
    });
    assert.equal(apMgr2.status, 302);
    const mgrTok2 = await httpReq(baseUrl, 'POST', '/oauth/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: new URL(apMgr2.headers.location).searchParams.get('code'),
        client_id: dcr.json.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: v4,
      }).toString(),
    });
    assert.equal(mgrTok2.status, 200);
    assert.equal(mgrTok2.json.scope, 'pm.read pm.write');

    const mgrRpc = (method, params = {}, id = 1) => httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${mgrTok2.json.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    const mgrProjUpd = await mgrRpc('tools/call', { name: 'update_project', arguments: { projectId: projId, description: 'Manager edit ok' } }, 10);
    assert.equal(Boolean(mgrProjUpd.json.result?.isError), false, `Manager update_project failed: ${mgrProjUpd.text}`);
    const mgrTaskCreate = await mgrRpc('tools/call', { name: 'create_task', arguments: { projectId: projId, title: 'Manager Task' } }, 11);
    assert.equal(Boolean(mgrTaskCreate.json.result?.isError), false, `Manager create_task failed: ${mgrTaskCreate.text}`);
    const mgrTaskId = mgrTaskCreate.json.result.structuredContent.id;
    const mgrTaskUpd = await mgrRpc('tools/call', { name: 'update_task', arguments: { taskId: mgrTaskId, status: 'review' } }, 12);
    assert.equal(Boolean(mgrTaskUpd.json.result?.isError), false, `Manager update_task failed: ${mgrTaskUpd.text}`);

    // 5. Refresh token rotation strictly downgrades scopes if admin later revokes pm.write
    saveMcpSettings(db, { id: saId, access: 'super_admin' }, {
      enabled: true,
      allowedRoles: ['super_admin', 'admin', 'manager'],
      allowedScopes: ['pm.read'],
      personalTokensEnabled: true,
      rateLimitPerMin: 120,
    });
    const refRes = await httpReq(baseUrl, 'POST', '/oauth/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: mgrTok2.json.refresh_token,
        client_id: dcr.json.client_id,
      }).toString(),
    });
    assert.equal(refRes.status, 200);
    assert.equal(refRes.json.scope, 'pm.read', 'Refresh token rotation must monotonically drop revoked scopes');

    assert.ok(admId > 0);
  } finally {
    try { appServer?.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise(r => appServer?.close(r));
    try { db?.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('v2.0.5: OAuth authorize auto-detects active 2FA session, hides QR when 2FA is enabled, and renders inline SVG QR only when missing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mcp-v205-'));
  let db = null;
  let appServer = null;
  try {
    const cfg = loadConfig({
      NODE_ENV: 'test',
      SMARTTECH_DATA_DIR: dir,
      DB_TYPE: 'mysql',
      DB_HOST: '127.0.0.1',
      DB_PORT: '3307',
      DB_NAME: 'cfg_only_mcp_v205',
      DB_USER: 'root',
      DB_PASSWORD: 'test-config-password',
      SESSION_SECRET: 's'.repeat(48),
      DATA_ENCRYPTION_KEY: 'd'.repeat(64),
    });
    cfg.integrations.allowLocalInTest = true;
    db = openDatabase(path.join(dir, 'v205.sqlite'));
    initSqliteBackupSchema(db.raw);

    const routes = createRoutes(db, cfg);
    const handler = createRequestHandler({ db, cfg, routes });
    appServer = http.createServer(handler);
    await new Promise(r => appServer.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${appServer.address().port}`;
    cfg.appOrigin = baseUrl;

    const hash = await hashPassword('StrongPass!2026');
    const saSecret = generateTotpSecret();
    const blockedSecret = generateTotpSecret();
    const saId = Number(db.run(
      "INSERT INTO users (name, title, email, password_hash, access, active, mfa_enabled, mfa_secret_enc, account_status) VALUES ('Super Admin', 'CEO', 'sa@bebest.am', ?, 'super_admin', 1, 1, '', 'active')",
      hash
    ).lastInsertRowid);
    db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(saSecret, mfaSubkey(cfg), `user:${saId}`), saId);

    const noMfaId = Number(db.run(
      "INSERT INTO users (name, title, email, password_hash, access, active, mfa_enabled, account_status) VALUES ('Admin No2FA', 'CTO', 'nomfa-admin@bebest.am', ?, 'admin', 1, 0, 'active')",
      hash
    ).lastInsertRowid);

    const noMfaCredsId = Number(db.run(
      "INSERT INTO users (name, title, email, password_hash, access, active, mfa_enabled, account_status) VALUES ('Admin CredsNo2FA', 'VP', 'creds-nomfa@bebest.am', ?, 'admin', 1, 0, 'active')",
      hash
    ).lastInsertRowid);

    const blockedEmpId = Number(db.run(
      "INSERT INTO users (name, title, email, password_hash, access, active, mfa_enabled, mfa_secret_enc, account_status) VALUES ('Blocked Emp', 'Staff', 'blocked@bebest.am', ?, 'employee', 1, 1, '', 'active')",
      hash
    ).lastInsertRowid);
    db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(blockedSecret, mfaSubkey(cfg), `user:${blockedEmpId}`), blockedEmpId);

    saveMcpSettings(db, { id: saId, access: 'super_admin' }, {
      enabled: true,
      allowedRoles: ['super_admin', 'admin'],
      allowedScopes: ['pm.read', 'pm.write', 'chat.read'],
      personalTokensEnabled: true,
      rateLimitPerMin: 120,
    });

    const dcr = await httpReq(baseUrl, 'POST', '/oauth/register', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(dcr.status, 201);
    const clientId = dcr.json.client_id;

    function makeOAuthQs(extra = {}) {
      const verifier = crypto.randomBytes(32).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const qs = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        state: 'v205state',
        ...extra,
      });
      return { verifier, challenge, qs };
    }

    function extractCsrf(res) {
      const cookie = (res.headers['set-cookie'] || []).find(c => c.startsWith('stpm_mcp_oauth_csrf=')).split(';')[0];
      const match = /name="csrf_token"\s+value="([^"]+)"/.exec(res.text);
      assert.ok(match, 'csrf_token hidden field must be present');
      return { cookie, token: match[1] };
    }

    async function loginSession(email, totpSecret = null) {
      const r = await httpReq(baseUrl, 'POST', '/api/v1/login', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'StrongPass!2026' }),
      });
      assert.equal(r.status, 200, `Login failed: ${r.text}`);
      if (r.json?.mfaRequired) {
        const mfaRes = await httpReq(baseUrl, 'POST', '/api/v1/auth/mfa/verify', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ challengeId: r.json.challengeId, code: generateTotpAt(totpSecret, 0) }),
        });
        assert.equal(mfaRes.status, 200, `MFA login failed: ${mfaRes.text}`);
        const sid = (mfaRes.headers['set-cookie'] || []).find(c => c.startsWith('sid=')).split(';')[0];
        return sid;
      }
      return (r.headers['set-cookie'] || []).find(c => c.startsWith('sid=')).split(';')[0];
    }

    // 1. Active 2FA-verified browser session fast-path (no password, no TOTP, no QR box)
    const saSid = await loginSession('sa@bebest.am', saSecret);
    const s1 = makeOAuthQs();
    const getSession = await httpReq(baseUrl, 'GET', `/oauth/authorize?${s1.qs}`, {
      headers: { Cookie: saSid },
    });
    assert.equal(getSession.status, 200);
    assert.match(getSession.text, /name="auth_mode"\s+value="session"/);
    assert.match(getSession.text, /2FA подтверждена в текущей сессии/);
    assert.match(getSession.text, /switch_account=1/);
    assert.doesNotMatch(getSession.text, /<svg class="mfa-qr"/);
    assert.doesNotMatch(getSession.text, /Настроить 2FA \/ получить новый QR-код/);
    assert.doesNotMatch(getSession.text, /<input type="password"/);

    const csrf1 = extractCsrf(getSession);
    const form1 = new URLSearchParams({
      csrf_token: csrf1.token,
      response_type: 'code',
      client_id: clientId,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code_challenge: s1.challenge,
      code_challenge_method: 'S256',
      resource: `${baseUrl}/mcp`,
      state: 'v205state',
      auth_mode: 'session',
      decision: 'approve',
    });
    form1.append('approved_scopes', 'pm.read');
    form1.append('approved_scopes', 'pm.write');
    const postSession = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `${saSid}; ${csrf1.cookie}` },
      body: form1.toString(),
    });
    assert.equal(postSession.status, 302, 'Active 2FA session must approve MCP without re-entering password or TOTP');
    const sessionCode = new URL(postSession.headers.location).searchParams.get('code');
    const sessionTok = await httpReq(baseUrl, 'POST', '/oauth/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: sessionCode,
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: s1.verifier,
      }).toString(),
    });
    assert.equal(sessionTok.status, 200);
    assert.equal(sessionTok.json.scope, 'pm.read pm.write');

    // ?switch_account=1 must show clean credentials form WITHOUT blue QR box
    const getSwitch = await httpReq(baseUrl, 'GET', `/oauth/authorize?${s1.qs}&switch_account=1`, {
      headers: { Cookie: saSid },
    });
    assert.equal(getSwitch.status, 200);
    assert.match(getSwitch.text, /name="auth_mode"\s+value="credentials"/);
    assert.doesNotMatch(getSwitch.text, /Настроить 2FA \/ получить новый QR-код/);
    assert.doesNotMatch(getSwitch.text, /<svg class="mfa-qr"/);

    // 2. Active browser session with mfa_enabled=0 shows inline SVG QR and enables 2FA + connects in 1 step
    const noMfaSid = await loginSession('nomfa-admin@bebest.am');
    const s2 = makeOAuthQs();
    const getInline = await httpReq(baseUrl, 'GET', `/oauth/authorize?${s2.qs}`, {
      headers: { Cookie: noMfaSid },
    });
    assert.equal(getInline.status, 200);
    assert.match(getInline.text, /<svg class="mfa-qr"/);
    assert.match(getInline.text, /name="auth_mode"\s+value="inline_mfa_confirm"/);
    assert.match(getInline.text, /href="\/#settings\/security" target="_blank" rel="noopener noreferrer"/);
    assert.equal(db.get('SELECT mfa_enabled FROM users WHERE id = ?', noMfaId).mfa_enabled, 0, 'Showing inline QR must NOT enable 2FA prematurely');

    const enrollMatch = /name="mfa_enroll_token"\s+value="([^"]+)"/.exec(getInline.text);
    assert.ok(enrollMatch);
    const enrollToken = enrollMatch[1];
    const secretMatch = /<code[^>]*>([A-Z2-7]{16,})<\/code>/.exec(getInline.text);
    assert.ok(secretMatch, 'Manual Base32 secret must be rendered alongside inline QR');
    const inlineSecret = secretMatch[1];
    const csrf2 = extractCsrf(getInline);

    // Wrong 6-digit code must fail and keep mfa_enabled=0
    const badConfirm = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `${noMfaSid}; ${csrf2.cookie}` },
      body: new URLSearchParams({
        csrf_token: csrf2.token,
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: s2.challenge,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        state: 'v205state',
        auth_mode: 'inline_mfa_confirm',
        mfa_enroll_token: enrollToken,
        totp_code: '000000',
        decision: 'approve',
      }).toString(),
    });
    assert.equal(badConfirm.status, 200);
    assert.match(badConfirm.text, /<svg class="mfa-qr"/);
    assert.equal(db.get('SELECT mfa_enabled FROM users WHERE id = ?', noMfaId).mfa_enabled, 0);

    // Tampered mfa_enroll_token must be rejected
    const csrf2b = extractCsrf(badConfirm);
    const tamperedConfirm = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `${noMfaSid}; ${csrf2b.cookie}` },
      body: new URLSearchParams({
        csrf_token: csrf2b.token,
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: s2.challenge,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        state: 'v205state',
        auth_mode: 'inline_mfa_confirm',
        mfa_enroll_token: `${enrollToken.slice(0, -2)}AA`,
        totp_code: generateTotpAt(inlineSecret, 0),
        decision: 'approve',
      }).toString(),
    });
    assert.equal(tamperedConfirm.status, 200);
    assert.match(tamperedConfirm.text, /Время настройки 2FA истекло/);
    assert.equal(db.get('SELECT mfa_enabled FROM users WHERE id = ?', noMfaId).mfa_enabled, 0);

    // Valid 6-digit code enables 2FA atomically and issues OAuth code immediately
    const csrf2c = extractCsrf(tamperedConfirm);
    const okConfirm = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `${noMfaSid}; ${csrf2c.cookie}` },
      body: new URLSearchParams({
        csrf_token: csrf2c.token,
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: s2.challenge,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        state: 'v205state',
        auth_mode: 'inline_mfa_confirm',
        mfa_enroll_token: enrollToken,
        totp_code: generateTotpAt(inlineSecret, 0),
        approved_scopes: 'pm.read',
        decision: 'approve',
      }).toString(),
    });
    assert.equal(okConfirm.status, 302, 'Confirming inline QR must enable 2FA and issue OAuth code in 1 step');
    assert.equal(db.get('SELECT mfa_enabled FROM users WHERE id = ?', noMfaId).mfa_enabled, 1);
    const inlineTok = await httpReq(baseUrl, 'POST', '/oauth/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: new URL(okConfirm.headers.location).searchParams.get('code'),
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_verifier: s2.verifier,
      }).toString(),
    });
    assert.equal(inlineTok.status, 200);

    // 3. Active browser session with blocked role shows denial immediately, NO QR code, NO approve button
    const blockedSid = await loginSession('blocked@bebest.am', blockedSecret);
    const s3 = makeOAuthQs();
    const getBlocked = await httpReq(baseUrl, 'GET', `/oauth/authorize?${s3.qs}`, {
      headers: { Cookie: blockedSid },
    });
    assert.equal(getBlocked.status, 200);
    assert.match(getBlocked.text, /Для вашей роли подключение MCP отключено администратором/);
    assert.doesNotMatch(getBlocked.text, /<svg class="mfa-qr"/);
    assert.doesNotMatch(getBlocked.text, /value="approve"/);

    // 4. Unauthenticated credentials flow: no giant QR box on initial render, clear errors for mfa_enabled=1, inline QR for mfa_enabled=0
    const s4 = makeOAuthQs();
    const getAnon = await httpReq(baseUrl, 'GET', `/oauth/authorize?${s4.qs}`);
    assert.equal(getAnon.status, 200);
    assert.doesNotMatch(getAnon.text, /Настроить 2FA \/ получить новый QR-код/);
    assert.doesNotMatch(getAnon.text, /<svg class="mfa-qr"/);
    const csrf4 = extractCsrf(getAnon);

    // Empty TOTP on mfa_enabled=1 must NOT show QR box
    const emptyTotp = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrf4.cookie },
      body: new URLSearchParams({
        csrf_token: csrf4.token,
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: s4.challenge,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        state: 'v205state',
        auth_mode: 'credentials',
        email: 'sa@bebest.am',
        password: 'StrongPass!2026',
        totp_code: '',
        decision: 'approve',
      }).toString(),
    });
    assert.equal(emptyTotp.status, 200);
    assert.match(emptyTotp.text, /2FA уже включена/);
    assert.doesNotMatch(emptyTotp.text, /<svg class="mfa-qr"/);

    // Replayed TOTP: pin mfa_last_used_step to the current step and submit step -1 so the test never flakes across :00/:30 boundaries
    const curStep = Math.floor(Date.now() / 30_000);
    db.run('UPDATE users SET mfa_last_used_step = ? WHERE id = ?', curStep, saId);
    const csrf4b = extractCsrf(emptyTotp);
    const replayTotp = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrf4b.cookie },
      body: new URLSearchParams({
        csrf_token: csrf4b.token,
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: s4.challenge,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        state: 'v205state',
        auth_mode: 'credentials',
        email: 'sa@bebest.am',
        password: 'StrongPass!2026',
        totp_code: generateTotpAt(saSecret, -1),
        decision: 'approve',
      }).toString(),
    });
    assert.equal(replayTotp.status, 200);
    assert.match(replayTotp.text, /30-секундном интервале/);
    assert.doesNotMatch(replayTotp.text, /<svg class="mfa-qr"/);

    // Unauthenticated credentials for mfa_enabled=0 renders inline QR and allows confirming in place
    const csrf4c = extractCsrf(replayTotp);
    const credsNoMfa = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrf4c.cookie },
      body: new URLSearchParams({
        csrf_token: csrf4c.token,
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: s4.challenge,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        state: 'v205state',
        auth_mode: 'credentials',
        email: 'creds-nomfa@bebest.am',
        password: 'StrongPass!2026',
        totp_code: '',
        decision: 'approve',
      }).toString(),
    });
    assert.equal(credsNoMfa.status, 200);
    assert.match(credsNoMfa.text, /<svg class="mfa-qr"/);
    assert.match(credsNoMfa.text, /Настройки → Безопасность → Включить 2FA/);
    assert.equal(db.get('SELECT mfa_enabled FROM users WHERE id = ?', noMfaCredsId).mfa_enabled, 0);
    const cEnroll = /name="mfa_enroll_token"\s+value="([^"]+)"/.exec(credsNoMfa.text)[1];
    const cSecret = /<code[^>]*>([A-Z2-7]{16,})<\/code>/.exec(credsNoMfa.text)[1];
    const csrf4d = extractCsrf(credsNoMfa);
    const credsConfirmed = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrf4d.cookie },
      body: new URLSearchParams({
        csrf_token: csrf4d.token,
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: s4.challenge,
        code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`,
        state: 'v205state',
        auth_mode: 'inline_mfa_confirm',
        mfa_enroll_token: cEnroll,
        totp_code: generateTotpAt(cSecret, 0),
        decision: 'approve',
      }).toString(),
    });
    assert.equal(credsConfirmed.status, 302);
    assert.equal(db.get('SELECT mfa_enabled FROM users WHERE id = ?', noMfaCredsId).mfa_enabled, 1);
  } finally {
    try { appServer?.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise(r => appServer?.close(r));
    try { db?.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('v2.0.6: Full MCP CRUD (create/edit/delete + Talk write), per-department access control (schema 024), and conditional visibility', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mcp-v206-'));
  let db = null;
  let appServer = null;
  let ncServer = null;
  try {
    // Mock Nextcloud Talk server for send_chat_message & create_chat_room
    const sentMessages = [];
    const createdRooms = [];
    ncServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url.includes('/chat/') && req.method === 'POST') {
          let payload = {};
          try { payload = JSON.parse(raw); } catch { /* ignore */ }
          sentMessages.push({ url: req.url, payload });
          return res.end(JSON.stringify({
            ocs: {
              meta: { status: 'ok', statuscode: 201 },
              data: { id: 9001, actorDisplayName: 'Admin', message: payload.message || '', timestamp: Math.floor(Date.now() / 1000) },
            },
          }));
        }
        if (req.url.includes('/room') && req.method === 'POST') {
          let payload = {};
          try { payload = JSON.parse(raw); } catch { /* ignore */ }
          createdRooms.push({ url: req.url, payload });
          return res.end(JSON.stringify({
            ocs: {
              meta: { status: 'ok', statuscode: 201 },
              data: { token: 'roomv206', displayName: payload.roomName || payload.invite || 'Talk Room', type: payload.roomType || 2 },
            },
          }));
        }
        if (req.url.includes('/capabilities')) {
          return res.end(JSON.stringify({
            ocs: { meta: { status: 'ok', statuscode: 200 }, data: { version: { string: '30.0.0' }, capabilities: { spreed: { features: ['conversation-v4'] } } } },
          }));
        }
        return res.end(JSON.stringify({ ocs: { meta: { status: 'ok', statuscode: 200 }, data: [] } }));
      });
    });
    await new Promise(r => ncServer.listen(0, '127.0.0.1', r));
    const ncOrigin = `http://127.0.0.1:${ncServer.address().port}`;

    const cfg = loadConfig({
      NODE_ENV: 'test',
      SMARTTECH_DATA_DIR: dir,
      DB_TYPE: 'mysql',
      DB_HOST: '127.0.0.1',
      DB_PORT: '3307',
      DB_NAME: 'cfg_only_mcp_v206',
      DB_USER: 'root',
      DB_PASSWORD: 'test-config-password',
      SESSION_SECRET: 's'.repeat(48),
      DATA_ENCRYPTION_KEY: 'd'.repeat(64),
      NEXTCLOUD_DEFAULT_URL: ncOrigin,
      NEXTCLOUD_ALLOWED_HOSTS: new URL(ncOrigin).host,
    });
    cfg.integrations.allowLocalInTest = true;
    db = openDatabase(path.join(dir, 'v206.sqlite'));
    initSqliteBackupSchema(db.raw);

    const routes = createRoutes(db, cfg);
    const handler = createRequestHandler({ db, cfg, routes });
    appServer = http.createServer(handler);
    await new Promise(r => appServer.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${appServer.address().port}`;
    cfg.appOrigin = baseUrl;

    const hash = await hashPassword('StrongPass!2026');
    const makeUser = (name, email, role, deptId = null, deptName = '') => {
      const secret = generateTotpSecret();
      const uid = Number(db.run(
        "INSERT INTO users (name, title, email, password_hash, access, active, mfa_enabled, mfa_secret_enc, department_id, department, account_status) VALUES (?, 'Title', ?, ?, ?, 1, 1, '', ?, ?, 'active')",
        name, email, hash, role, deptId, deptName
      ).lastInsertRowid);
      db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(secret, mfaSubkey(cfg), `user:${uid}`), uid);
      return { uid, secret };
    };

    const itDeptId = Number(db.run("INSERT INTO departments (name, description, active) VALUES ('IT', 'IT Department', 1)").lastInsertRowid);
    const salesDeptId = Number(db.run("INSERT INTO departments (name, description, active) VALUES ('Sales', 'Sales Department', 1)").lastInsertRowid);

    const sa = makeUser('Super Admin', 'sa@bebest.am', 'super_admin');
    const adm = makeUser('Ops Admin', 'adm@bebest.am', 'admin');
    const itEmp = makeUser('IT Emp', 'it@bebest.am', 'employee', itDeptId, 'IT');
    const salesEmp = makeUser('Sales Emp', 'sales@bebest.am', 'employee', salesDeptId, 'Sales');

    // Connect Nextcloud for Admin so Talk write tools can run
    upsertIntegration(db, cfg, {
      userId: adm.uid,
      provider: 'nextcloud',
      baseUrl: ncOrigin,
      authType: 'admin_preconfigured',
      accountId: 'adm',
      loginName: 'adm',
      accountEmail: 'adm@bebest.am',
      accountName: 'Ops Admin',
      accessSecret: 'nc-secret',
      capabilities: { talkInstalled: true, talkRoomApiVersion: 'v4', filesEnabled: true },
      status: 'connected',
    });

    // Global MCP policy: only super_admin & admin by role; all 4 scopes enabled
    saveMcpSettings(db, { id: sa.uid, access: 'super_admin' }, {
      enabled: true,
      allowedRoles: ['super_admin', 'admin'],
      allowedScopes: ['pm.read', 'pm.write', 'chat.read', 'chat.write'],
      personalTokensEnabled: true,
      rateLimitPerMin: 120,
    });

    const loginSession = async (email, totpSecret, stepOffset = 0) => {
      const r = await httpReq(baseUrl, 'POST', '/api/v1/login', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'StrongPass!2026' }),
      });
      assert.equal(r.status, 200);
      const mfa = await httpReq(baseUrl, 'POST', '/api/v1/auth/mfa/verify', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: r.json.challengeId, code: generateTotpAt(totpSecret, stepOffset) }),
      });
      assert.equal(mfa.status, 200);
      const cookies = (mfa.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
      const csrf = (mfa.headers['set-cookie'] || []).map(c => /^(?:stpm_)?csrf=([^;]+)/.exec(c)?.[1]).find(Boolean) || mfa.json?.csrfToken || '';
      return { cookies, csrf };
    };

    const saSess = await loginSession('sa@bebest.am', sa.secret);
    const admSess = await loginSession('adm@bebest.am', adm.secret);
    const itSess = await loginSession('it@bebest.am', itEmp.secret);
    const salesSess = await loginSession('sales@bebest.am', salesEmp.secret);

    const dcr = await httpReq(baseUrl, 'POST', '/oauth/register', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude CRUD v206',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(dcr.status, 201);
    const clientId = dcr.json.client_id;

    const oauthViaSession = async (sessCookies, approvedScopes) => {
      const verifier = crypto.randomBytes(32).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const qs = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: challenge, code_challenge_method: 'S256', resource: `${baseUrl}/mcp`, state: 's206',
      });
      const g = await httpReq(baseUrl, 'GET', `/oauth/authorize?${qs}`, { headers: { Cookie: sessCookies } });
      assert.equal(g.status, 200);
      const csrfCookie = (g.headers['set-cookie'] || []).find(c => c.startsWith('stpm_mcp_oauth_csrf=')).split(';')[0];
      const csrfVal = /name="csrf_token"\s+value="([^"]+)"/.exec(g.text)[1];
      const form = new URLSearchParams({
        csrf_token: csrfVal, response_type: 'code', client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: challenge, code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`, state: 's206', auth_mode: 'session', decision: 'approve',
      });
      for (const sc of approvedScopes) form.append('approved_scopes', sc);
      const p = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `${sessCookies}; ${csrfCookie}` },
        body: form.toString(),
      });
      assert.equal(p.status, 302, `Expected OAuth redirect, got ${p.status}`);
      const tok = await httpReq(baseUrl, 'POST', '/oauth/token', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: new URL(p.headers.location).searchParams.get('code'),
          client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_verifier: verifier,
        }).toString(),
      });
      assert.equal(tok.status, 200);
      return tok.json;
    };

    const mcpRpc = (token, method, params = {}, id = 1) => httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });

    // 1. Admin gets ALL 4 scopes -> verify all 25 tools including CRUD + Talk write
    const admTok = await oauthViaSession(admSess.cookies, ['pm.read', 'pm.write', 'chat.read', 'chat.write']);
    assert.equal(admTok.scope, 'pm.read pm.write chat.read chat.write');
    const listRes = await mcpRpc(admTok.access_token, 'tools/list');
    assert.equal(listRes.status, 200);
    const names = listRes.json.result.tools.map(t => t.name);
    for (const tool of ['create_project', 'delete_project', 'delete_task', 'delete_request', 'delete_task_comment', 'send_chat_message', 'create_chat_room']) {
      assert.ok(names.includes(tool), `Missing tool ${tool}`);
    }

    // Create -> Task -> Comment -> Delete Comment -> Update Task -> Delete Task -> Request -> Delete Request -> Delete Project
    const cp = await mcpRpc(admTok.access_token, 'tools/call', { name: 'create_project', arguments: { name: 'AI CRUD Project', client: 'ACME', description: 'Created by AI' } }, 2);
    assert.equal(Boolean(cp.json.result?.isError), false, cp.text);
    const projId = cp.json.result.structuredContent.id;

    const ct = await mcpRpc(admTok.access_token, 'tools/call', { name: 'create_task', arguments: { projectId: projId, title: 'AI Task', assigneeId: itEmp.uid } }, 3);
    assert.equal(Boolean(ct.json.result?.isError), false, ct.text);
    const taskId = ct.json.result.structuredContent.id;

    const cc = await mcpRpc(admTok.access_token, 'tools/call', { name: 'add_task_comment', arguments: { taskId, body: 'Admin note' } }, 4);
    assert.equal(Boolean(cc.json.result?.isError), false, cc.text);
    const commentId = cc.json.result.structuredContent.id;

    const dc = await mcpRpc(admTok.access_token, 'tools/call', { name: 'delete_task_comment', arguments: { commentId } }, 5);
    assert.equal(Boolean(dc.json.result?.isError), false, dc.text);

    const ut = await mcpRpc(admTok.access_token, 'tools/call', { name: 'update_task', arguments: { taskId, status: 'progress' } }, 6);
    assert.equal(Boolean(ut.json.result?.isError), false, ut.text);

    const dt = await mcpRpc(admTok.access_token, 'tools/call', { name: 'delete_task', arguments: { taskId } }, 7);
    assert.equal(Boolean(dt.json.result?.isError), false, dt.text);

    const cr = await mcpRpc(admTok.access_token, 'tools/call', { name: 'create_request', arguments: { projectId: projId, title: 'AI Purchase Request' } }, 8);
    assert.equal(Boolean(cr.json.result?.isError), false, cr.text);
    const reqId = cr.json.result.structuredContent.id;

    const dr = await mcpRpc(admTok.access_token, 'tools/call', { name: 'delete_request', arguments: { requestId: reqId } }, 9);
    assert.equal(Boolean(dr.json.result?.isError), false, dr.text);

    // Talk write tools work with chat.write
    const crRoom = await mcpRpc(admTok.access_token, 'tools/call', { name: 'create_chat_room', arguments: { roomType: 2, roomName: 'AI War Room' } }, 10);
    assert.equal(Boolean(crRoom.json.result?.isError), false, crRoom.text);
    assert.equal(createdRooms.length, 1);

    const sm = await mcpRpc(admTok.access_token, 'tools/call', { name: 'send_chat_message', arguments: { roomToken: 'roomv206', message: 'Hello from AI!' } }, 11);
    assert.equal(Boolean(sm.json.result?.isError), false, sm.text);
    assert.equal(sentMessages.length, 1);

    // chat.read-only token MUST be blocked from send_chat_message
    const readOnlyTok = await oauthViaSession(admSess.cookies, ['pm.read', 'chat.read']);
    const deniedSend = await mcpRpc(readOnlyTok.access_token, 'tools/call', { name: 'send_chat_message', arguments: { roomToken: 'roomv206', message: 'Blocked!' } }, 12);
    assert.equal(deniedSend.json.result?.isError, true, 'chat.read token must NOT send Talk messages');

    // 2. Department access control & conditional user visibility
    const itBefore = await httpReq(baseUrl, 'GET', '/api/mcp/status', { headers: { Cookie: itSess.cookies } });
    assert.equal(itBefore.status, 200);
    assert.equal(itBefore.json.effectiveAllowed, false, 'IT employee must NOT see AI integration before department is opened');

    const salesBefore = await httpReq(baseUrl, 'GET', '/api/mcp/status', { headers: { Cookie: salesSess.cookies } });
    assert.equal(salesBefore.json.effectiveAllowed, false);

    // Super Admin opens IT department ONLY with pm.read + pm.write
    const openIt = await httpReq(baseUrl, 'PUT', `/api/admin/mcp/departments/${itDeptId}/permission`, {
      headers: { Cookie: saSess.cookies, 'X-CSRF-Token': saSess.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ policyMode: 'allow', allowedScopes: ['pm.read', 'pm.write'] }),
    });
    assert.equal(openIt.status, 200, openIt.text);

    const itAfter = await httpReq(baseUrl, 'GET', '/api/mcp/status', { headers: { Cookie: itSess.cookies } });
    assert.equal(itAfter.json.effectiveAllowed, true, 'IT employee must now see AI integration');
    assert.equal(itAfter.json.departmentPolicyMode, 'allow');
    assert.deepEqual(itAfter.json.allowedScopes, ['pm.read', 'pm.write']);

    const salesAfter = await httpReq(baseUrl, 'GET', '/api/mcp/status', { headers: { Cookie: salesSess.cookies } });
    assert.equal(salesAfter.json.effectiveAllowed, false, 'Sales employee must remain hidden/blocked');

    // IT employee connects and verifies RBAC: cannot delete_project (no projects_manage), can create & delete OWN task
    const itTok = await oauthViaSession(itSess.cookies, ['pm.read', 'pm.write', 'chat.write']);
    assert.equal(itTok.scope, 'pm.read pm.write', 'Department scope cap must block chat.write');

    const empDelProj = await mcpRpc(itTok.access_token, 'tools/call', { name: 'delete_project', arguments: { projectId: projId } }, 13);
    assert.equal(empDelProj.json.result?.isError, true, 'Regular employee must NOT delete project');

    db.run("INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", projId, itEmp.uid);
    const empTask = await mcpRpc(itTok.access_token, 'tools/call', { name: 'create_task', arguments: { projectId: projId, title: 'IT Self Task' } }, 14);
    assert.equal(Boolean(empTask.json.result?.isError), false, empTask.text);
    const empTaskId = empTask.json.result.structuredContent.id;
    const empDelOwn = await mcpRpc(itTok.access_token, 'tools/call', { name: 'delete_task', arguments: { taskId: empTaskId } }, 15);
    assert.equal(Boolean(empDelOwn.json.result?.isError), false, empDelOwn.text);

    // Denying IT department IMMEDIATELY revokes IT employee active token
    const denyIt = await httpReq(baseUrl, 'PUT', `/api/admin/mcp/departments/${itDeptId}/permission`, {
      headers: { Cookie: saSess.cookies, 'X-CSRF-Token': saSess.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ policyMode: 'deny' }),
    });
    assert.equal(denyIt.status, 200);
    const revokedPing = await mcpRpc(itTok.access_token, 'ping');
    assert.equal(revokedPing.status, 401, 'Department deny must immediately revoke active employee MCP token');

    const itDeniedStatus = await httpReq(baseUrl, 'GET', '/api/mcp/status', { headers: { Cookie: itSess.cookies } });
    assert.equal(itDeniedStatus.json.effectiveAllowed, false);
    assert.equal(itDeniedStatus.json.effectiveReason, 'department_access_denied');

    // Individual allow overrides department deny
    const indAllow = await httpReq(baseUrl, 'PUT', `/api/admin/mcp/users/${itEmp.uid}/permission`, {
      headers: { Cookie: saSess.cookies, 'X-CSRF-Token': saSess.csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ policyMode: 'allow', allowedScopes: ['pm.read'] }),
    });
    assert.equal(indAllow.status, 200);
    const itIndStatus = await httpReq(baseUrl, 'GET', '/api/mcp/status', { headers: { Cookie: itSess.cookies } });
    assert.equal(itIndStatus.json.effectiveAllowed, true);
    assert.deepEqual(itIndStatus.json.allowedScopes, ['pm.read']);

    // Overview returns departments array & schema 024 diagnostic check passes
    const ov = await httpReq(baseUrl, 'GET', '/api/admin/mcp/overview', { headers: { Cookie: saSess.cookies } });
    assert.equal(ov.status, 200);
    assert.ok(Array.isArray(ov.json.departments) && ov.json.departments.length === 2);
    const dbCheck = ov.json.diagnostics.checks.find(c => c.code === 'database_configuration');
    assert.equal(dbCheck.status, 'healthy');

    // Delete the project cleanly via Admin
    const delProj = await mcpRpc(admTok.access_token, 'tools/call', { name: 'delete_project', arguments: { projectId: projId } }, 16);
    assert.equal(Boolean(delProj.json.result?.isError), false, delProj.text);
    assert.equal(db.get('SELECT id FROM projects WHERE id = ?', projId), undefined);
  } finally {
    try { appServer?.closeAllConnections?.(); } catch { /* ignore */ }
    try { ncServer?.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise(r => appServer?.close(r));
    await new Promise(r => ncServer?.close(r));
    try { db?.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('v2.0.7: Move task, reviewer/approver workflow, file upload, time tracking, notifications read, and update_user with strict RBAC', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mcp-v207-'));
  let db = null;
  let appServer = null;
  try {
    const cfg = loadConfig({
      NODE_ENV: 'test',
      SMARTTECH_DATA_DIR: dir,
      DB_TYPE: 'mysql',
      DB_HOST: '127.0.0.1',
      DB_PORT: '3307',
      DB_NAME: 'cfg_only_mcp_v207',
      DB_USER: 'root',
      DB_PASSWORD: 'test-config-password',
      SESSION_SECRET: 's'.repeat(48),
      DATA_ENCRYPTION_KEY: 'd'.repeat(64),
    });
    cfg.integrations.allowLocalInTest = true;
    db = openDatabase(path.join(dir, 'v207.sqlite'));
    initSqliteBackupSchema(db.raw);

    const routes = createRoutes(db, cfg);
    const handler = createRequestHandler({ db, cfg, routes });
    appServer = http.createServer(handler);
    await new Promise(r => appServer.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${appServer.address().port}`;
    cfg.appOrigin = baseUrl;

    const hash = await hashPassword('StrongPass!2026');
    const makeUser = (name, email, role, deptId = null, deptName = '') => {
      const secret = generateTotpSecret();
      const uid = Number(db.run(
        "INSERT INTO users (name, title, email, password_hash, access, active, mfa_enabled, mfa_secret_enc, department_id, department, account_status) VALUES (?, 'Staff', ?, ?, ?, 1, 1, '', ?, ?, 'active')",
        name, email, hash, role, deptId, deptName
      ).lastInsertRowid);
      db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(secret, mfaSubkey(cfg), `user:${uid}`), uid);
      return { uid, secret };
    };

    const deptId = Number(db.run("INSERT INTO departments (name, description, active) VALUES ('Engineering', 'Eng', 1)").lastInsertRowid);
    const sa = makeUser('Super', 'sa@bebest.am', 'super_admin');
    const adm = makeUser('Director', 'dir@bebest.am', 'admin');
    const hr = makeUser('HR Lead', 'hr@bebest.am', 'hr');
    const mgr = makeUser('PM Mgr', 'mgr@bebest.am', 'manager');
    const emp = makeUser('Dev Emp', 'emp@bebest.am', 'employee');

    saveMcpSettings(db, { id: sa.uid, access: 'super_admin' }, {
      enabled: true,
      allowedRoles: ['super_admin', 'admin', 'hr', 'manager', 'employee'],
      allowedScopes: ['pm.read', 'pm.write', 'chat.read', 'chat.write'],
      personalTokensEnabled: true,
      rateLimitPerMin: 120,
    });

    const p1Id = Number(db.run("INSERT INTO projects (name, status, priority, owner_id) VALUES ('Proj A', 'active', 'high', ?)", mgr.uid).lastInsertRowid);
    const p2Id = Number(db.run("INSERT INTO projects (name, status, priority, owner_id) VALUES ('Proj B', 'active', 'medium', ?)", adm.uid).lastInsertRowid);
    db.run("INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", p1Id, emp.uid);

    const dcr = await httpReq(baseUrl, 'POST', '/oauth/register', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude v207',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(dcr.status, 201);
    const clientId = dcr.json.client_id;

    const getTokenFor = async (email, secret, scopes) => {
      const r = await httpReq(baseUrl, 'POST', '/api/v1/login', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'StrongPass!2026' }),
      });
      const mfa = await httpReq(baseUrl, 'POST', '/api/v1/auth/mfa/verify', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: r.json.challengeId, code: generateTotpAt(secret, 0) }),
      });
      const cookies = (mfa.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
      const verifier = crypto.randomBytes(32).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const qs = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: challenge, code_challenge_method: 'S256', resource: `${baseUrl}/mcp`, state: 'v207',
      });
      const g = await httpReq(baseUrl, 'GET', `/oauth/authorize?${qs}`, { headers: { Cookie: cookies } });
      const csrfCookie = (g.headers['set-cookie'] || []).find(c => c.startsWith('stpm_mcp_oauth_csrf=')).split(';')[0];
      const csrfVal = /name="csrf_token"\s+value="([^"]+)"/.exec(g.text)[1];
      const form = new URLSearchParams({
        csrf_token: csrfVal, response_type: 'code', client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: challenge, code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`, state: 'v207', auth_mode: 'session', decision: 'approve',
      });
      for (const sc of scopes) form.append('approved_scopes', sc);
      const p = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `${cookies}; ${csrfCookie}` },
        body: form.toString(),
      });
      assert.equal(p.status, 302);
      const tok = await httpReq(baseUrl, 'POST', '/oauth/token', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: new URL(p.headers.location).searchParams.get('code'),
          client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_verifier: verifier,
        }).toString(),
      });
      assert.equal(tok.status, 200);
      return tok.json.access_token;
    };

    const admTok = await getTokenFor('dir@bebest.am', adm.secret, ['pm.read', 'pm.write', 'chat.read', 'chat.write']);
    const hrTok = await getTokenFor('hr@bebest.am', hr.secret, ['pm.read', 'pm.write']);
    const empTok = await getTokenFor('emp@bebest.am', emp.secret, ['pm.read', 'pm.write']);

    const callTool = (tok, name, args, id = 1) => httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    });

    // Verify total 32 tools exposed for full scopes
    const listAll = await httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${admTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(listAll.json.result.tools.length, 45);

    // 1. Create task with reviewer (managerId), approver (directorId), coassignees, watchers
    const ct = await callTool(admTok, 'create_task', {
      projectId: p1Id,
      title: 'Full Feature Task',
      assigneeId: emp.uid,
      managerId: mgr.uid,
      directorId: adm.uid,
      coassignees: [mgr.uid],
      watchers: [hr.uid],
    }, 2);
    assert.equal(Boolean(ct.json.result?.isError), false, ct.text);
    const taskId = ct.json.result.structuredContent.id;
    assert.equal(ct.json.result.structuredContent.managerId, mgr.uid);
    assert.equal(ct.json.result.structuredContent.directorId, adm.uid);

    // 2. Move task between projects (Admin succeeds; Emp moving to inaccessible Proj B fails 403)
    const empMoveFail = await callTool(empTok, 'update_task', { taskId, projectId: p2Id }, 3);
    assert.equal(empMoveFail.json.result?.isError, true, 'Employee must not move task to inaccessible project');

    const admMoveOk = await callTool(admTok, 'update_task', { taskId, projectId: p2Id, managerId: mgr.uid, directorId: adm.uid }, 4);
    assert.equal(Boolean(admMoveOk.json.result?.isError), false, admMoveOk.text);
    assert.equal(admMoveOk.json.result.structuredContent.projectId, p2Id);

    // 3. Approval workflow: submit_manager -> manager_approve -> director_approve -> reopen -> reject (note required)
    const sub = await callTool(admTok, 'update_task_approval', { taskId, action: 'submit_manager', managerId: mgr.uid, directorId: adm.uid }, 5);
    assert.equal(Boolean(sub.json.result?.isError), false, sub.text);
    assert.equal(sub.json.result.structuredContent.approvalStage, 'manager_review');

    const empDirDenied = await callTool(empTok, 'update_task_approval', { taskId, action: 'director_approve' }, 6);
    assert.equal(empDirDenied.json.result?.isError, true, 'Employee must not perform director_approve');

    const mgrOk = await callTool(admTok, 'update_task_approval', { taskId, action: 'manager_approve', directorId: adm.uid }, 7);
    assert.equal(Boolean(mgrOk.json.result?.isError), false, mgrOk.text);
    assert.equal(mgrOk.json.result.structuredContent.approvalStage, 'director_review');

    const rejNoNote = await callTool(admTok, 'update_task_approval', { taskId, action: 'reject' }, 8);
    assert.equal(rejNoNote.json.result?.isError, true, 'reject must require a note');

    const rejOk = await callTool(admTok, 'update_task_approval', { taskId, action: 'reject', note: 'Need extra detail' }, 9);
    assert.equal(Boolean(rejOk.json.result?.isError), false, rejOk.text);
    assert.equal(rejOk.json.result.structuredContent.approvalStage, 'rejected');

    await callTool(admTok, 'update_task_approval', { taskId, action: 'submit_manager', managerId: mgr.uid, directorId: adm.uid }, 10);
    const dirOk = await callTool(admTok, 'update_task_approval', { taskId, action: 'director_approve' }, 11);
    assert.equal(Boolean(dirOk.json.result?.isError), false, dirOk.text);
    assert.equal(dirOk.json.result.structuredContent.approvalStage, 'approved');
    assert.equal(dirOk.json.result.structuredContent.status, 'done');

    const reopenOk = await callTool(admTok, 'update_task_approval', { taskId, action: 'reopen' }, 12);
    assert.equal(Boolean(reopenOk.json.result?.isError), false, reopenOk.text);
    assert.equal(reopenOk.json.result.structuredContent.approvalStage, 'none');

    // 4. File upload: valid .txt and .pdf succeed; forbidden .exe blocked
    const upTxt = await callTool(admTok, 'upload_file', { filename: 'notes.txt', contentText: 'Hello MCP File!', projectId: p2Id, taskId }, 13);
    assert.equal(Boolean(upTxt.json.result?.isError), false, upTxt.text);
    assert.ok(upTxt.json.result.structuredContent.id > 0);

    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
    const upPdf = await callTool(admTok, 'upload_file', { filename: 'report.pdf', contentBase64: pdfBytes.toString('base64'), projectId: p2Id }, 14);
    assert.equal(Boolean(upPdf.json.result?.isError), false, upPdf.text);

    const upBad = await callTool(admTok, 'upload_file', { filename: 'malware.exe', contentBase64: Buffer.from('MZ1234').toString('base64'), projectId: p2Id }, 15);
    assert.equal(upBad.json.result?.isError, true, 'Forbidden .exe extension must be rejected');

    // 5. Time tracking: create -> update -> unauthorized delete blocked -> delete
    const wl = await callTool(admTok, 'create_time_entry', { projectId: p2Id, taskId, hours: 2.5, workDate: '2026-12-19', description: 'MCP Work', billable: true }, 16);
    assert.equal(Boolean(wl.json.result?.isError), false, wl.text);
    const wlId = wl.json.result.structuredContent.id;

    const wlUpd = await callTool(admTok, 'update_time_entry', { entryId: wlId, hours: 3.5, description: 'Updated Work' }, 17);
    assert.equal(Boolean(wlUpd.json.result?.isError), false, wlUpd.text);
    assert.equal(wlUpd.json.result.structuredContent.hours, 3.5);

    const empDelWl = await callTool(empTok, 'delete_time_entry', { entryId: wlId }, 18);
    assert.equal(empDelWl.json.result?.isError, true, 'Employee must not delete another user time entry');

    const wlDel = await callTool(admTok, 'delete_time_entry', { entryId: wlId }, 19);
    assert.equal(Boolean(wlDel.json.result?.isError), false, wlDel.text);

    // 6. Notifications mark read (by ID and all:true)
    const empUnreadBefore = Number(db.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', emp.uid).n);
    const n1 = Number(db.run("INSERT INTO notifications (user_id, type, title, body) VALUES (?, 'info', 'N1', 'Body 1')", adm.uid).lastInsertRowid);
    db.run("INSERT INTO notifications (user_id, type, title, body) VALUES (?, 'info', 'N2', 'Body 2')", adm.uid);
    db.run("INSERT INTO notifications (user_id, type, title, body) VALUES (?, 'info', 'Other', 'Body 3')", emp.uid);

    const mr1 = await callTool(admTok, 'mark_notifications_read', { notificationIds: [n1] }, 20);
    assert.equal(Boolean(mr1.json.result?.isError), false, mr1.text);
    assert.equal(mr1.json.result.structuredContent.unreadCount, 1);

    const mrAll = await callTool(admTok, 'mark_notifications_read', { all: true }, 21);
    assert.equal(Boolean(mrAll.json.result?.isError), false, mrAll.text);
    assert.equal(mrAll.json.result.structuredContent.unreadCount, 0);
    assert.equal(Number(db.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', emp.uid).n), empUnreadBefore + 1, 'Must never touch other user notifications');

    // 7. update_user: Admin updates emp; HR blocked from admin; Emp blocked; deactivating revokes MCP tokens
    const uOk = await callTool(admTok, 'update_user', { userId: emp.uid, title: 'Senior Dev', departmentId: deptId, managerId: mgr.uid, directorId: adm.uid }, 22);
    assert.equal(Boolean(uOk.json.result?.isError), false, uOk.text);
    assert.equal(uOk.json.result.structuredContent.title, 'Senior Dev');
    assert.equal(uOk.json.result.structuredContent.departmentId, deptId);

    const hrEsc = await callTool(hrTok, 'update_user', { userId: adm.uid, title: 'Hacked' }, 23);
    assert.equal(hrEsc.json.result?.isError, true, 'HR must not modify admin');

    const empSelf = await callTool(empTok, 'update_user', { userId: emp.uid, access: 'super_admin' }, 24);
    assert.equal(empSelf.json.result?.isError, true, 'Employee must not call update_user');

    const deact = await callTool(admTok, 'update_user', { userId: emp.uid, active: false }, 25);
    assert.equal(Boolean(deact.json.result?.isError), false, deact.text);
    assert.equal(deact.json.result.structuredContent.active, false);

    const empAfterDeact = await callTool(empTok, 'get_overview', {}, 26);
    assert.equal(empAfterDeact.status, 401, 'Deactivating user must immediately revoke active MCP token');
  } finally {
    try { appServer?.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise(r => appServer?.close(r));
    try { db?.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('v2.0.8: Super Admin-only platform work-time accrual (schema 025) & AI System Mode (system.read)', async () => {
  const { recordPresenceLogin, recordPresenceHeartbeat, markPresenceSessionEnded } = await import('../../src/routes/presence.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mcp-v208-'));
  let db = null;
  let appServer = null;
  try {
    const cfg = loadConfig({
      NODE_ENV: 'test',
      SMARTTECH_DATA_DIR: dir,
      DB_TYPE: 'mysql',
      DB_HOST: '127.0.0.1',
      DB_PORT: '3307',
      DB_NAME: 'cfg_only_mcp_v208',
      DB_USER: 'root',
      DB_PASSWORD: 'test-config-password',
      SESSION_SECRET: 's'.repeat(48),
      DATA_ENCRYPTION_KEY: 'd'.repeat(64),
    });
    cfg.integrations.allowLocalInTest = true;
    db = openDatabase(path.join(dir, 'v208.sqlite'));
    initSqliteBackupSchema(db.raw);

    const routes = createRoutes(db, cfg);
    const handler = createRequestHandler({ db, cfg, routes });
    appServer = http.createServer(handler);
    await new Promise(r => appServer.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${appServer.address().port}`;
    cfg.appOrigin = baseUrl;

    const hash = await hashPassword('StrongPass!2026');
    const makeUser = (name, email, role) => {
      const secret = generateTotpSecret();
      const uid = Number(db.run(
        "INSERT INTO users (name, title, email, password_hash, access, active, mfa_enabled, mfa_secret_enc, department, account_status) VALUES (?, 'Staff', ?, ?, ?, 1, 1, '', 'IT', 'active')",
        name, email, hash, role
      ).lastInsertRowid);
      db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(secret, mfaSubkey(cfg), `user:${uid}`), uid);
      return { uid, secret };
    };
    const sa = makeUser('Super Admin', 'sa@bebest.am', 'super_admin');
    const adm = makeUser('Ops Admin', 'adm@bebest.am', 'admin');
    const emp = makeUser('Worker', 'worker@bebest.am', 'employee');

    // Simulate worker platform time with exact timestamps:
    // t0 login -> t0+60s active -> t0+61s duplicate tab (+1s, no double count!) -> t0+121s away (+60s idle)
    // -> t0+6000s offline sleep gap (+0s!) -> t0+6060s active (+60s) -> t0+6090s logout (+30s)
    // Expected: active = 60 + 1 + 60 + 30 = 151s, idle = 60s, total = 211s
    const t0 = Date.now() - 10_000_000;
    recordPresenceLogin(db, { userId: emp.uid, sessionId: 'sess-w1', clientType: 'web', nowMs: t0 });
    recordPresenceHeartbeat(db, { userId: emp.uid, sessionId: 'sess-w1', active: true, hidden: false, idleSeconds: 0, nowMs: t0 + 60_000 });
    recordPresenceHeartbeat(db, { userId: emp.uid, sessionId: 'sess-w2', active: true, hidden: false, idleSeconds: 0, nowMs: t0 + 61_000 });
    recordPresenceHeartbeat(db, { userId: emp.uid, sessionId: 'sess-w1', active: false, hidden: true, idleSeconds: 300, nowMs: t0 + 121_000 });
    recordPresenceHeartbeat(db, { userId: emp.uid, sessionId: 'sess-w1', active: true, hidden: false, idleSeconds: 0, nowMs: t0 + 6_000_000 });
    recordPresenceHeartbeat(db, { userId: emp.uid, sessionId: 'sess-w1', active: true, hidden: false, idleSeconds: 0, nowMs: t0 + 6_060_000 });
    markPresenceSessionEnded(db, { sessionId: 'sess-w1', userId: emp.uid, reason: 'logout', nowMs: t0 + 6_090_000 });

    // Seed 1 technical incident and 1 support request
    const incId = Number(db.run(
      `INSERT INTO employee_incidents (incident_code, employee_id, component, category, severity, sanitized_message, error_code, status, investigation_notes, resolution_notes)
       VALUES ('INC-V208TEST', ?, 'nextcloud', 'rate_limited', 'high', 'Upstream 429 burst', 'UPSTREAM_RATE_LIMIT', 'new', '', '')`,
      emp.uid
    ).lastInsertRowid);
    db.run(
      `INSERT INTO support_requests (request_code, employee_id, subject, description, category, priority, status, resolution_description)
       VALUES ('SUP-V208TEST', ?, 'Bug report', 'Cannot open modal', 'system_error', 'high', 'new', '')`,
      emp.uid
    );

    saveMcpSettings(db, { id: sa.uid, access: 'super_admin' }, {
      enabled: true,
      allowedRoles: ['super_admin', 'admin', 'employee'],
      allowedScopes: ['pm.read', 'pm.write', 'chat.read', 'chat.write', 'system.read'],
      personalTokensEnabled: true,
      rateLimitPerMin: 120,
    });

    const loginAndGet = async (email, secret) => {
      const r = await httpReq(baseUrl, 'POST', '/api/v1/login', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'StrongPass!2026' }),
      });
      const mfa = await httpReq(baseUrl, 'POST', '/api/v1/auth/mfa/verify', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: r.json.challengeId, code: generateTotpAt(secret, 0) }),
      });
      assert.equal(mfa.status, 200);
      return (mfa.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    };
    const saCookies = await loginAndGet('sa@bebest.am', sa.secret);
    const admCookies = await loginAndGet('adm@bebest.am', adm.secret);
    const empCookies = await loginAndGet('worker@bebest.am', emp.secret);

    // 1. REST Work-Time endpoints: STRICTLY Super Admin ONLY
    const saWt = await httpReq(baseUrl, 'GET', '/api/admin/work-time?period=7d', { headers: { Cookie: saCookies } });
    assert.equal(saWt.status, 200, saWt.text);
    const empWtRow = saWt.json.employees.find(e => e.userId === emp.uid);
    assert.ok(empWtRow, 'Worker must appear in work-time report');
    assert.equal(empWtRow.activeSeconds, 151, `Expected 151 activeSeconds (got ${empWtRow.activeSeconds})`);
    assert.equal(empWtRow.idleSeconds, 60, `Expected 60 idleSeconds (got ${empWtRow.idleSeconds})`);
    assert.equal(empWtRow.totalSeconds, 211, `Expected 211 totalSeconds (got ${empWtRow.totalSeconds})`);

    const saDetail = await httpReq(baseUrl, 'GET', `/api/admin/work-time/${emp.uid}?period=7d`, { headers: { Cookie: saCookies } });
    assert.equal(saDetail.status, 200);
    assert.ok(saDetail.json.daily.length >= 1);

    const admWtDenied = await httpReq(baseUrl, 'GET', '/api/admin/work-time', { headers: { Cookie: admCookies } });
    assert.equal(admWtDenied.status, 403, 'Regular admin MUST NOT read /api/admin/work-time');
    const empWtDenied = await httpReq(baseUrl, 'GET', '/api/admin/work-time', { headers: { Cookie: empCookies } });
    assert.equal(empWtDenied.status, 403, 'Employee MUST NOT read /api/admin/work-time');

    // 2. MCP System Mode (system.read)
    const dcr = await httpReq(baseUrl, 'POST', '/oauth/register', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude System v208',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    const clientId = dcr.json.client_id;
    const oauthTok = async (cookies, scopes) => {
      const v = crypto.randomBytes(32).toString('base64url');
      const c = crypto.createHash('sha256').update(v).digest('base64url');
      const qs = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: c, code_challenge_method: 'S256', resource: `${baseUrl}/mcp`, state: 'v208',
      });
      const g = await httpReq(baseUrl, 'GET', `/oauth/authorize?${qs}`, { headers: { Cookie: cookies } });
      const csrfCookie = (g.headers['set-cookie'] || []).find(x => x.startsWith('stpm_mcp_oauth_csrf=')).split(';')[0];
      const csrfVal = /name="csrf_token"\s+value="([^"]+)"/.exec(g.text)[1];
      const form = new URLSearchParams({
        csrf_token: csrfVal, response_type: 'code', client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: c, code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`, state: 'v208', auth_mode: 'session', decision: 'approve',
      });
      for (const sc of scopes) form.append('approved_scopes', sc);
      const p = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `${cookies}; ${csrfCookie}` },
        body: form.toString(),
      });
      const tok = await httpReq(baseUrl, 'POST', '/oauth/token', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: new URL(p.headers.location).searchParams.get('code'),
          client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_verifier: v,
        }).toString(),
      });
      return tok.json.access_token;
    };

    const saTok = await oauthTok(saCookies, ['pm.read', 'pm.write', 'chat.read', 'chat.write', 'system.read']);
    const saSysOnlyTok = await oauthTok(saCookies, ['system.read']);
    const admTok = await oauthTok(admCookies, ['pm.read', 'pm.write', 'system.read']);
    const empTok = await oauthTok(empCookies, ['pm.read', 'system.read']);

    const callTool = (tok, name, args = {}, id = 1) => httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    });

    // Total 39 tools for Super Admin with all 5 scopes; 38 for Admin (no get_employee_work_time_report)
    const saList = await httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${saTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(saList.json.result.tools.length, 52);

    const admList = await httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${admTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(admList.json.result.tools.some(t => t.name === 'get_employee_work_time_report'), false);

    // Employee MUST be blocked from all system.read tools
    const empSysDenied = await callTool(empTok, 'get_system_status_and_updates');
    assert.equal(empSysDenied.json.result?.isError, true);

    // Admin reads updates, problems, diagnostics, users (WITHOUT workTimeToday), audit logs — and is blocked from work-time report
    const stRes = await callTool(admTok, 'get_system_status_and_updates');
    assert.equal(Boolean(stRes.json.result?.isError), false, stRes.text);
    assert.equal(stRes.json.result.structuredContent.schemaVersion, '037');

    const probRes = await callTool(admTok, 'list_system_problems_and_bugs', { includeSupportRequests: true });
    assert.equal(Boolean(probRes.json.result?.isError), false, probRes.text);
    assert.ok(probRes.json.result.structuredContent.items.some(i => i.code === 'INC-V208TEST'));
    assert.ok(probRes.json.result.structuredContent.items.some(i => i.code === 'SUP-V208TEST'));

    const diagRes = await callTool(admTok, 'get_system_diagnostics', { includeEmployees: true });
    assert.equal(Boolean(diagRes.json.result?.isError), false, diagRes.text);
    assert.ok(diagRes.json.result.structuredContent.health);

    const usersAdmRes = await callTool(admTok, 'list_system_users_and_activity');
    assert.equal(Boolean(usersAdmRes.json.result?.isError), false, usersAdmRes.text);
    assert.equal(usersAdmRes.json.result.structuredContent.includesWorkTime, false);
    assert.equal(usersAdmRes.json.result.structuredContent.items[0].workTimeToday, undefined);

    const admWorkTimeDenied = await callTool(admTok, 'get_employee_work_time_report', { period: '7d' });
    assert.equal(admWorkTimeDenied.json.result?.isError, true, 'Admin MUST NOT invoke get_employee_work_time_report');

    const audRes = await callTool(admTok, 'list_system_audit_logs', { limit: 20 });
    assert.equal(Boolean(audRes.json.result?.isError), false, audRes.text);

    // Super Admin CAN read work-time report & workTimeToday in users list
    const saWtMcp = await callTool(saTok, 'get_employee_work_time_report', { period: '7d' });
    assert.equal(Boolean(saWtMcp.json.result?.isError), false, saWtMcp.text);
    assert.equal(saWtMcp.json.result.structuredContent.employees.find(e => e.userId === emp.uid).totalSeconds, 211);

    const saUsersMcp = await callTool(saTok, 'list_system_users_and_activity');
    assert.equal(saUsersMcp.json.result.structuredContent.includesWorkTime, true);
    assert.ok(saUsersMcp.json.result.structuredContent.items[0].workTimeToday);

    // update_system_problem requires BOTH system.read AND pm.write
    const updNoWrite = await callTool(saSysOnlyTok, 'update_system_problem', { targetType: 'incident', id: incId, status: 'resolved', resolutionNotes: 'Nope' });
    assert.equal(updNoWrite.json.result?.isError, true, 'system.read alone must not mutate incidents');

    const updOk = await callTool(saTok, 'update_system_problem', { targetType: 'incident', id: incId, status: 'resolved', resolutionNotes: 'Fixed via governor' });
    assert.equal(Boolean(updOk.json.result?.isError), false, updOk.text);
    assert.equal(updOk.json.result.structuredContent.status, 'resolved');
  } finally {
    try { appServer?.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise(r => appServer?.close(r));
    try { db?.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('v2.1.1: MCP task checklists CRUD/toggle + recurring tasks (monthly/weekly/daily/yearly, calendar clamping, dedup sweep & REST)', async () => {
  const { computeNextRunDate, runRecurringTasksSweep, shiftYmdDays } = await import('../../src/routes/recurring-tasks.mjs');

  // 1. Pure calendar clamping tests (monthly day 31 across short months & leap year, weekly, daily, yearly)
  assert.equal(computeNextRunDate({ frequency: 'monthly', intervalValue: 1, dayOfMonth: 31, startDate: '2026-01-31' }, '2026-01-31'), '2026-02-28');
  assert.equal(computeNextRunDate({ frequency: 'monthly', intervalValue: 1, dayOfMonth: 31, startDate: '2026-01-31' }, '2026-02-28'), '2026-03-31');
  assert.equal(computeNextRunDate({ frequency: 'monthly', intervalValue: 1, dayOfMonth: 31, startDate: '2026-01-31' }, '2026-03-31'), '2026-04-30');
  assert.equal(computeNextRunDate({ frequency: 'monthly', intervalValue: 1, dayOfMonth: 31, startDate: '2028-01-31' }, '2028-01-31'), '2028-02-29');
  assert.equal(computeNextRunDate({ frequency: 'weekly', intervalValue: 2, dayOfWeek: 1, startDate: '2026-12-07' }, '2026-12-07'), '2026-12-21');
  assert.equal(computeNextRunDate({ frequency: 'daily', intervalValue: 3, startDate: '2026-12-01' }, '2026-12-01'), '2026-12-04');
  assert.equal(computeNextRunDate({ frequency: 'yearly', intervalValue: 1, monthOfYear: 2, dayOfMonth: 29, startDate: '2024-02-29' }, '2024-02-29'), '2025-02-28');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mcp-v211-'));
  let db, appServer;
  try {
    const dbPath = path.join(dir, 'test.sqlite');
    db = openDatabase(dbPath);
    initSqliteBackupSchema(db.raw);
    const cfg = loadConfig({
      NODE_ENV: 'test',
      SMARTTECH_DATA_DIR: dir,
      DB_TYPE: 'mysql',
      DB_HOST: '127.0.0.1',
      DB_PORT: '3307',
      DB_NAME: 'cfg_only_v211',
      DB_USER: 'root',
      DB_PASSWORD: 'test-config-password',
      DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
      BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      APP_URL: 'http://127.0.0.1',
    });
    const routes = createRoutes(db, cfg);
    appServer = http.createServer(createRequestHandler({ db, cfg, routes }));
    await new Promise(r => appServer.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${appServer.address().port}`;
    cfg.appUrl = baseUrl;
    cfg.appOrigin = baseUrl;

    const hash = await hashPassword('StrongPass!2026');
    const makeUser = (name, email, role) => {
      const secret = generateTotpSecret();
      const uid = Number(db.run(
        "INSERT INTO users (name, title, email, password_hash, access, active, mfa_enabled, mfa_secret_enc, department, account_status) VALUES (?, 'Staff', ?, ?, ?, 1, 1, '', 'Ops', 'active')",
        name, email, hash, role
      ).lastInsertRowid);
      db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(secret, mfaSubkey(cfg), `user:${uid}`), uid);
      return { uid, secret };
    };
    const adm = makeUser('Ops Admin', 'adm211@bebest.am', 'admin');
    const emp = makeUser('Regular Staff', 'emp211@bebest.am', 'employee');
    const projId = Number(db.run(
      "INSERT INTO projects (name, status, priority, owner_id) VALUES ('Monthly Ops', 'active', 'high', ?)",
      adm.uid
    ).lastInsertRowid);
    db.run("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", projId, adm.uid);

    saveMcpSettings(db, { id: adm.uid, access: 'super_admin' }, {
      enabled: true,
      allowedRoles: ['super_admin', 'admin', 'employee'],
      allowedScopes: ['pm.read', 'pm.write', 'chat.read', 'chat.write', 'system.read'],
      personalTokensEnabled: true,
      rateLimitPerMin: 200,
    });

    const loginCookies = async (email, secret) => {
      const r = await httpReq(baseUrl, 'POST', '/api/v1/login', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'StrongPass!2026' }),
      });
      const mfa = await httpReq(baseUrl, 'POST', '/api/v1/auth/mfa/verify', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: r.json.challengeId, code: generateTotpAt(secret, 0) }),
      });
      assert.equal(mfa.status, 200);
      return {
        cookies: (mfa.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; '),
        csrf: mfa.json.csrfToken || '',
      };
    };
    const admAuth = await loginCookies('adm211@bebest.am', adm.secret);
    const empAuth = await loginCookies('emp211@bebest.am', emp.secret);

    const dcr = await httpReq(baseUrl, 'POST', '/oauth/register', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude v211',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    const clientId = dcr.json.client_id;
    const oauthTok = async (cookies, scopes) => {
      const v = crypto.randomBytes(32).toString('base64url');
      const c = crypto.createHash('sha256').update(v).digest('base64url');
      const qs = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: c, code_challenge_method: 'S256', resource: `${baseUrl}/mcp`, state: 'v211',
      });
      const g = await httpReq(baseUrl, 'GET', `/oauth/authorize?${qs}`, { headers: { Cookie: cookies } });
      const csrfCookie = (g.headers['set-cookie'] || []).find(x => x.startsWith('stpm_mcp_oauth_csrf=')).split(';')[0];
      const csrfVal = /name="csrf_token"\s+value="([^"]+)"/.exec(g.text)[1];
      const form = new URLSearchParams({
        csrf_token: csrfVal, response_type: 'code', client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: c, code_challenge_method: 'S256',
        resource: `${baseUrl}/mcp`, state: 'v211', auth_mode: 'session', decision: 'approve',
      });
      for (const sc of scopes) form.append('approved_scopes', sc);
      const p = await httpReq(baseUrl, 'POST', '/oauth/authorize', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `${cookies}; ${csrfCookie}` },
        body: form.toString(),
      });
      const tok = await httpReq(baseUrl, 'POST', '/oauth/token', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: new URL(p.headers.location).searchParams.get('code'),
          client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_verifier: v,
        }).toString(),
      });
      return tok.json.access_token;
    };

    const admTok = await oauthTok(admAuth.cookies, ['pm.read', 'pm.write']);
    const admReadOnlyTok = await oauthTok(admAuth.cookies, ['pm.read']);
    const empTok = await oauthTok(empAuth.cookies, ['pm.read', 'pm.write']);

    const callTool = (tok, name, args = {}, id = 1) => httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    });

    // 2. MCP Checklists: create task with initial checklist, read, add single & batch, update/toggle, delete, RBAC
    const createdTask = await callTool(admTok, 'create_task', {
      projectId: projId,
      title: 'Monthly Closing',
      assigneeId: adm.uid,
      checklist: ['Collect bank statements', 'Reconcile payroll'],
    });
    assert.equal(Boolean(createdTask.json.result?.isError), false, createdTask.text);
    const taskId = createdTask.json.result.structuredContent.id;
    assert.equal(createdTask.json.result.structuredContent.checklistTotal, 2);
    assert.equal(createdTask.json.result.structuredContent.checklist.length, 2);

    const getTaskRes = await callTool(admTok, 'get_task', { taskId });
    assert.equal(getTaskRes.json.result.structuredContent.checklist.length, 2);

    const addBatch = await callTool(admTok, 'add_task_checklist_item', {
      taskId,
      titles: ['Verify tax filings', 'Send report to director'],
      idempotencyKey: 'cl-batch-1',
    });
    assert.equal(Boolean(addBatch.json.result?.isError), false, addBatch.text);
    assert.equal(addBatch.json.result.structuredContent.checklistTotal, 4);
    assert.equal(addBatch.json.result.structuredContent.addedItems.length, 2);

    const firstItemId = addBatch.json.result.structuredContent.items[0].id;
    const secondItemId = addBatch.json.result.structuredContent.items[1].id;

    // Rename + mark done + reorder
    const updItem = await callTool(admTok, 'update_task_checklist_item', {
      taskId,
      itemId: firstItemId,
      title: 'Collect all bank statements (USD/AMD)',
      done: true,
      position: 1,
    });
    assert.equal(Boolean(updItem.json.result?.isError), false, updItem.text);
    assert.equal(updItem.json.result.structuredContent.checklistDone, 1);
    assert.equal(updItem.json.result.structuredContent.item.done, true);
    assert.equal(updItem.json.result.structuredContent.item.checkedBy, adm.uid);
    assert.ok(updItem.json.result.structuredContent.item.checkedAt);

    // Uncheck item -> checklistDone drops back to 0
    const uncheckItem = await callTool(admTok, 'update_task_checklist_item', { taskId, itemId: firstItemId, done: false });
    assert.equal(uncheckItem.json.result.structuredContent.checklistDone, 0);
    assert.equal(uncheckItem.json.result.structuredContent.item.checkedBy, null);

    // Delete item -> checklistTotal drops to 3
    const delItem = await callTool(admTok, 'delete_task_checklist_item', { taskId, itemId: secondItemId });
    assert.equal(Boolean(delItem.json.result?.isError), false, delItem.text);
    assert.equal(delItem.json.result.structuredContent.checklistTotal, 3);
    assert.equal(delItem.json.result.structuredContent.deletedItemId, secondItemId);

    const listCl = await callTool(admReadOnlyTok, 'list_task_checklist', { taskId });
    assert.equal(listCl.json.result.structuredContent.items.length, 3);

    // Scope & RBAC enforcement: pm.read cannot mutate; unrelated employee cannot read/edit checklist
    const roAdd = await callTool(admReadOnlyTok, 'add_task_checklist_item', { taskId, title: 'Blocked' });
    assert.equal(roAdd.json.result?.isError, true);
    const empRead = await callTool(empTok, 'list_task_checklist', { taskId });
    assert.equal(empRead.json.result?.isError, true);

    // 3. MCP Recurring Tasks: monthly schedule with checklist template + createFirstNow + run_now dedup + sweep + update + delete
    const recCreate = await callTool(admTok, 'create_recurring_task', {
      projectId: projId,
      title: 'Ежемесячный отчёт по серверу',
      description: 'Автоматическая ежемесячная проверка',
      priority: 'high',
      assigneeId: adm.uid,
      frequency: 'monthly',
      intervalValue: 1,
      dayOfMonth: 15,
      startDate: '2026-01-15',
      dueOffsetDays: 2,
      checklist: ['Проверить бэкапы', 'Проверить свободное место', 'Отправить сводку'],
      createFirstNow: true,
    });
    assert.equal(Boolean(recCreate.json.result?.isError), false, recCreate.text);
    const rec = recCreate.json.result.structuredContent.recurringTask;
    const firstSpawned = recCreate.json.result.structuredContent.spawnedTask;
    assert.equal(rec.frequency, 'monthly');
    assert.equal(rec.dayOfMonth, 15);
    assert.equal(rec.occurrencesCreated, 1);
    const expectedNext1 = computeNextRunDate({ frequency: 'monthly', intervalValue: 1, dayOfMonth: 15, startDate: '2026-01-15' }, firstSpawned.occurrenceDate);
    assert.equal(rec.nextRunDate, expectedNext1);
    assert.ok(firstSpawned.id > 0);
    assert.equal(firstSpawned.dueDate, shiftYmdDays(firstSpawned.occurrenceDate, 2));
    assert.equal(firstSpawned.checklistTotal, 3);

    // Verify checklist items were actually copied onto spawned task
    const spawnedCl = await callTool(admTok, 'list_task_checklist', { taskId: firstSpawned.id });
    assert.equal(spawnedCl.json.result.structuredContent.items.length, 3);

    // Duplicate manual run for the SAME occurrenceDate MUST be skipped cleanly (zero duplicates!)
    const dupRun = await callTool(admTok, 'run_recurring_task_now', { recurringTaskId: rec.id, occurrenceDate: firstSpawned.occurrenceDate });
    assert.equal(Boolean(dupRun.json.result?.isError), false, dupRun.text);
    assert.equal(dupRun.json.result.structuredContent.created, false);
    assert.equal(dupRun.json.result.structuredContent.skipped, true);

    // Automatic sweep on expectedNext1 spawns the next monthly occurrence and advances nextRunDate cleanly!
    const sweepNext = await runRecurringTasksSweep(db, cfg, { nowMs: Date.parse(`${expectedNext1}T08:00:00Z`) });
    assert.equal(sweepNext.created, 1, `sweepNext=${JSON.stringify(sweepNext)} expectedNext1=${expectedNext1}`);
    const sweepNextAgain = await runRecurringTasksSweep(db, cfg, { nowMs: Date.parse(`${expectedNext1}T09:00:00Z`) });
    assert.equal(sweepNextAgain.created, 0, 'second sweep same day must produce zero duplicates');

    const expectedNext2 = computeNextRunDate({ frequency: 'monthly', intervalValue: 1, dayOfMonth: 15, startDate: '2026-01-15' }, expectedNext1);
    const recList = await callTool(admTok, 'list_recurring_tasks', { projectId: projId });
    assert.equal(recList.json.result.structuredContent.items.length, 1);
    assert.equal(recList.json.result.structuredContent.items[0].nextRunDate, expectedNext2);
    assert.equal(recList.json.result.structuredContent.items[0].occurrencesCreated, 2);

    // Pause via update_recurring_task -> sweep on expectedNext2 does NOT create task
    const paused = await callTool(admTok, 'update_recurring_task', { recurringTaskId: rec.id, active: false });
    assert.equal(paused.json.result.structuredContent.recurringTask.active, false);
    const sweepPaused = await runRecurringTasksSweep(db, cfg, { nowMs: Date.parse(`${expectedNext2}T08:00:00Z`) });
    assert.equal(sweepPaused.created, 0);

    // REST API check + RBAC check (employee without project access cannot see/delete admin's recurring task)
    const restListAdm = await httpReq(baseUrl, 'GET', '/api/recurring-tasks', { headers: { Cookie: admAuth.cookies } });
    assert.equal(restListAdm.status, 200);
    assert.equal(restListAdm.json.items.length, 1);
    const restListEmp = await httpReq(baseUrl, 'GET', '/api/recurring-tasks', { headers: { Cookie: empAuth.cookies } });
    assert.equal(restListEmp.status, 200);
    assert.equal(restListEmp.json.items.length, 0);

    // Delete recurring task schedule -> previously spawned tasks remain intact!
    const delRec = await callTool(admTok, 'delete_recurring_task', { recurringTaskId: rec.id });
    assert.equal(Boolean(delRec.json.result?.isError), false, delRec.text);
    assert.equal(delRec.json.result.structuredContent.deletedId, rec.id);
    const preservedTask = await callTool(admTok, 'get_task', { taskId: firstSpawned.id });
    assert.equal(preservedTask.json.result.structuredContent.id, firstSpawned.id);
  } finally {
    try { appServer?.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise(r => appServer?.close(r));
    try { db?.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('MCP Nextcloud reliability, project cloudFolder scoping, read-only list_folder/read_file/list_recent_files, Unicode search, and scan extraction', async t => {
  upstreamBreakers.clear();
  upstreamHostScheduler.clear();
  clearNextcloudCapabilitiesCache();
  const { createRequire } = await import('node:module');
  const zlib = await import('node:zlib');
  const XLSX = createRequire(import.meta.url)('../../public/js/vendor/sheetjs.js');

  function makeMinimalZip(entries) {
    const crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[i] = c >>> 0;
    }
    const crc32 = b => {
      let c = 0xffffffff;
      for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const [name, content] of entries) {
      const nameBuf = Buffer.from(name, 'utf8');
      const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      const crc = crc32(dataBuf);
      const lhdr = Buffer.alloc(30);
      lhdr.writeUInt32LE(0x04034b50, 0);
      lhdr.writeUInt16LE(20, 4);
      lhdr.writeUInt16LE(0, 8);
      lhdr.writeUInt32LE(crc, 14);
      lhdr.writeUInt32LE(dataBuf.length, 18);
      lhdr.writeUInt32LE(dataBuf.length, 22);
      lhdr.writeUInt16LE(nameBuf.length, 26);
      localParts.push(lhdr, nameBuf, dataBuf);

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0, 10);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(dataBuf.length, 20);
      cd.writeUInt32LE(dataBuf.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt32LE(offset, 42);
      centralParts.push(cd, nameBuf);
      offset += 30 + nameBuf.length + dataBuf.length;
    }
    const cdBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...localParts, cdBuf, eocd]);
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['Наименование', 'Дата', 'Итого AMD'],
    ['Бедек Давиташен — Акт №19', '2026-12-30', 3450000],
  ]), 'Акты');
  const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  const docxXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>Договор подряда — Бедек Давиташен</w:t></w:r></w:p>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>Этап</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Сумма</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>Монтаж</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>980000</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
      </w:body>
    </w:document>`;
  const docxBuf = makeMinimalZip([['word/document.xml', docxXml]]);
  const textPdfBuf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/Contents 4 0 R>>endobj\n4 0 obj<</Length 58>>stream\nBT /F1 12 Tf 10 200 Td (Act 2026-12-31 Total: 720000 AMD) Tj ET\nendstream\nendobj\ntrailer<</Size 5/Root 1 0 R>>\n%%EOF', 'latin1');
  const scanPdfBuf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/Resources<</XObject<</Im1 4 0 R>>>>>>endobj\n4 0 obj<</Type/XObject/Subtype/Image/Width 200/Height 200/Length 4>>stream\nSCAN\nendstream\nendobj\ntrailer<</Size 5/Root 1 0 R>>\n%%EOF', 'latin1');
  const scanPngBuf = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from('00000001000000010802000000907753de', 'hex')]);

  const ncEntries = new Map([
    ['/Private', { isDir: true, mime: 'httpd/unix-directory', buf: Buffer.alloc(0), mtime: 'Wed, 30 Dec 2026 09:00:00 GMT', owner: 'Alice PM' }],
    ['/Private/secret.txt', { isDir: false, mime: 'text/plain', buf: Buffer.from('PRIVATE KEY DATA'), mtime: 'Wed, 30 Dec 2026 09:00:00 GMT', owner: 'Alice PM' }],
    ['/Project/Projects/Bedek', { isDir: true, mime: 'httpd/unix-directory', buf: Buffer.alloc(0), mtime: 'Wed, 30 Dec 2026 09:00:00 GMT', owner: 'Armen Engineer' }],
    ['/Project/Projects/Bedek/Акты 2026', { isDir: true, mime: 'httpd/unix-directory', buf: Buffer.alloc(0), mtime: 'Wed, 30 Dec 2026 10:00:00 GMT', owner: 'Armen Engineer' }],
    ['/Project/Projects/Bedek/Հաշիվներ', { isDir: true, mime: 'httpd/unix-directory', buf: Buffer.alloc(0), mtime: 'Mon, 14 Dec 2026 10:00:00 GMT', owner: 'Armen Engineer' }],
    ['/Project/Projects/Bedek/Акты 2026/Акт_Бедек_19.xlsx', { isDir: false, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buf: xlsxBuf, mtime: 'Wed, 30 Dec 2026 12:00:00 GMT', owner: 'Narek PM' }],
    ['/Project/Projects/Bedek/Акты 2026/Договор_Бедек.docx', { isDir: false, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buf: docxBuf, mtime: 'Mon, 28 Dec 2026 12:00:00 GMT', owner: 'Narek PM' }],
    ['/Project/Projects/Bedek/Հաշիվներ/Ակտ_Հաշիվ_2026.pdf', { isDir: false, mime: 'application/pdf', buf: textPdfBuf, mtime: 'Thu, 31 Dec 2026 08:00:00 GMT', owner: 'Sona Accounting' }],
    ['/Project/Projects/Bedek/Акты 2026/Скан_акт.pdf', { isDir: false, mime: 'application/pdf', buf: scanPdfBuf, mtime: 'Mon, 07 Dec 2026 08:00:00 GMT', owner: 'Narek PM' }],
    ['/Project/Projects/Bedek/Акты 2026/Скан_фото.png', { isDir: false, mime: 'image/png', buf: scanPngBuf, mtime: 'Tue, 29 Dec 2026 15:00:00 GMT', owner: 'Armen Engineer' }],
  ]);

  let ncDown = false;
  let forceSearchEmpty = false;
  let ncServer = null;
  let baseUrl = '';
  let db = null;
  let appServer = null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stpm-nc-mcp-'));

  try {
    ncServer = http.createServer(async (req, res) => {
      if (ncDown) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Nextcloud unavailable' }));
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && u.pathname.includes('/spreed/api/v4/room')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ocs: { data: [{ token: 'room-bedek', type: 2, displayName: 'Bedek Chat', unreadMessages: 0 }] } }));
      }
      if (req.method === 'SEARCH' && u.pathname === '/remote.php/dav/') {
        // Simulates Nextcloud SEARCH returning empty XML (e.g. non-ASCII case folding quirk) to exercise recursive Unicode fallback
        if (forceSearchEmpty) {
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
          return res.end('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>');
        }
        res.writeHead(405);
        return res.end();
      }
      const prefix = '/remote.php/dav/files/pmuser';
      if (u.pathname.startsWith(prefix)) {
        const relRaw = decodeURIComponent(u.pathname.slice(prefix.length)) || '/';
        const rel = relRaw.length > 1 ? relRaw.replace(/\/+$/, '') : '/';
        if (req.method === 'PROPFIND') {
          const depth = String(req.headers.depth || '1');
          const matches = [];
          for (const [p, entry] of ncEntries.entries()) {
            if (p === rel) matches.push([p, entry]);
            else if (depth !== '0') {
              const parent = p.slice(0, p.lastIndexOf('/')) || '/';
              if (parent === rel) matches.push([p, entry]);
            }
          }
          if (!matches.length) {
            res.writeHead(404);
            return res.end();
          }
          const xmlRows = matches.map(([p, e]) => {
            const name = p.split('/').pop();
            const href = `${prefix}${p.split('/').map(encodeURIComponent).join('/')}`;
            return `<d:response><d:href>${href}</d:href><d:propstat><d:prop>
              <d:displayname>${name}</d:displayname>
              <d:resourcetype>${e.isDir ? '<d:collection/>' : ''}</d:resourcetype>
              <d:getcontenttype>${e.isDir ? '' : e.mime}</d:getcontenttype>
              <d:getcontentlength>${e.buf.length}</d:getcontentlength>
              <d:getlastmodified>${e.mtime}</d:getlastmodified>
              <oc:fileid>${Math.abs(p.length * 101)}</oc:fileid>
              <oc:owner-display-name>${e.owner}</oc:owner-display-name>
              <nc:last-modified-by>${e.owner}</nc:last-modified-by>
            </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
          }).join('');
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
          return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${xmlRows}</d:multistatus>`);
        }
        if (req.method === 'GET') {
          const entry = ncEntries.get(rel);
          if (!entry || entry.isDir) { res.writeHead(404); return res.end(); }
          res.writeHead(200, { 'Content-Type': entry.mime, 'Content-Length': entry.buf.length });
          return res.end(entry.buf);
        }
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(r => ncServer.listen(0, '127.0.0.1', r));
    const ncOrigin = `http://127.0.0.1:${ncServer.address().port}`;

    const dbPath = path.join(dir, 'nc-mcp.db');
    fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
    const cfg = loadConfig({
      NODE_ENV: 'test',
      DB_PATH: dbPath,
      DB_TYPE: 'mysql',
      DB_HOST: '127.0.0.1',
      DB_PORT: '3306',
      DB_NAME: 'nc_mcp_test',
      DB_USER: 'root',
      DB_PASSWORD: 'test-password',
      SETUP_LOCKED: '1',
      SHARED_DIR: dir,
      UPLOADS_DIR: path.join(dir, 'uploads'),
      BACKUPS_DIR: path.join(dir, 'backups'),
      APP_URL: 'https://bebest.am',
      DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
      BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      NEXTCLOUD_DEFAULT_URL: ncOrigin,
      NEXTCLOUD_ALLOWED_HOSTS: new URL(ncOrigin).host,
      SMARTTECH_TEST_ALLOW_LOCAL_INTEGRATIONS: '1',
    });
    cfg.integrations.allowLocalInTest = true;
    db = openDatabase(dbPath);
    initSqliteBackupSchema(db.raw);
    const pwHash = await hashPassword('Pass!2026');
    db.run("INSERT INTO users (id, name, email, password_hash, access, active, account_status, must_change_password, mfa_enabled) VALUES (1, 'Director', 'dir@bebest.am', ?, 'admin', 1, 'active', 0, 1)", pwHash);
    db.run("INSERT INTO projects (id, name, client, status, owner_id, cloud_folder) VALUES (1, 'Бедек Давиташен', 'Bedek', 'active', 1, '/Project/Projects/Bedek')");
    db.run("INSERT INTO mcp_settings (id, enabled, allowed_roles_json, allowed_scopes_json, personal_tokens_enabled, rate_limit_per_min) VALUES (1, 1, '[\"admin\",\"manager\"]', '[\"pm.read\",\"pm.write\",\"chat.read\"]', 1, 240) ON CONFLICT(id) DO UPDATE SET enabled=1, allowed_roles_json='[\"admin\",\"manager\"]', allowed_scopes_json='[\"pm.read\",\"pm.write\",\"chat.read\"]'");
    upsertIntegration(db, cfg, {
      userId: 1,
      provider: 'nextcloud',
      baseUrl: ncOrigin,
      authType: 'app_password',
      accountId: 'pmuser',
      loginName: 'pmuser',
      accountEmail: 'dir@bebest.am',
      accountName: 'PM User',
      accessSecret: 'nc-app-pw-secret-2026',
      status: 'connected',
      filesStatus: 'ok',
      talkStatus: 'ok',
    });

    const routes = createRoutes(db, cfg);
    const handler = createRequestHandler({ db, cfg, routes });
    appServer = http.createServer((req, res) => handler(req, res));
    await new Promise(r => appServer.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${appServer.address().port}`;

    const tok = 'stpm_mcpa_' + crypto.randomBytes(36).toString('base64url');
    db.run("INSERT INTO mcp_connections (user_id, client_id, scopes) VALUES (1, 'claude', 'pm.read pm.write chat.read')");
    const cid = db.get('SELECT max(id) AS id FROM mcp_connections').id;
    db.run("INSERT INTO mcp_tokens (connection_id, user_id, token_type, token_hash, scopes, expires_at) VALUES (?, 1, 'access', ?, 'pm.read pm.write chat.read', datetime('now','+1 hour'))",
      cid, crypto.createHash('sha256').update(tok).digest('hex'));

    const call = (name, args = {}) => httpReq(baseUrl, 'POST', '/mcp', {
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });

    // 1. cloudFolder present in list_projects and get_project
    const projs = await call('list_projects', { search: 'Бедек' });
    assert.equal(projs.json.result.structuredContent.items[0].cloudFolder, '/Project/Projects/Bedek');
    const gotProj = await call('get_project', { projectId: 1 });
    assert.equal(gotProj.json.result.structuredContent.cloudFolder, '/Project/Projects/Bedek');

    // 2. Circuit breaker recovery check: 503 outage -> open circuit -> recovery elapsed -> immediately succeeds without infinite UPSTREAM_CIRCUIT_OPEN loop
    ncDown = true;
    for (let i = 0; i < 4; i++) {
      const errCall = await call('list_chats');
      assert.equal(errCall.json.result.isError, true);
    }
    const openCall = await call('list_chats');
    assert.equal(openCall.json.result.isError, true);
    assert.match(openCall.text, /UPSTREAM_CIRCUIT_OPEN|UPSTREAM_UNAVAILABLE/);

    // Also search_files(includeNextcloud=true) MUST return an explicit error (NOT empty list []) when Nextcloud is down
    const downSearch = await call('search_files', { query: 'акт', includeNextcloud: true });
    assert.equal(downSearch.json.result.isError, true, 'search_files with includeNextcloud=true must fail explicitly on outage');

    // Fast-forward DB circuit cooldown past half-open probe window and restore Nextcloud -> succeeds immediately!
    db.run("UPDATE nextcloud_runtime_state SET circuit_state = 'half_open', circuit_open_until_ms = ?, cooldown_until_ms = 0, adaptive_bg_suspended_until_ms = 0, half_open_probe_in_flight = 0", Date.now() - 5000);
    ncDown = false;
    const recoveredChats = await call('list_chats');
    assert.equal(recoveredChats.json.result.isError, false, recoveredChats.text);
    assert.equal(recoveredChats.json.result.structuredContent.items[0].token, 'room-bedek');

    // 3. Disconnected Nextcloud with search_files(includeNextcloud=true) gives explicit error
    db.run("UPDATE user_integrations SET status = 'needs_reauth' WHERE user_id = 1 AND provider = 'nextcloud'");
    const reauthSearch = await call('search_files', { query: 'акт', includeNextcloud: true });
    assert.equal(reauthSearch.json.result.isError, true);
    db.run("UPDATE user_integrations SET status = 'connected' WHERE user_id = 1 AND provider = 'nextcloud'");

    // 4. Unicode search_files finds BOTH folders and files in Russian, Armenian, and Latin even when SEARCH returns empty 207
    forceSearchEmpty = true;
    const ruSearch = await call('search_files', { query: 'акт', includeNextcloud: true });
    assert.equal(ruSearch.json.result.isError, false, ruSearch.text);
    assert.ok(ruSearch.json.result.structuredContent.items.some(i => i.name === 'Акты 2026' && i.type === 'folder'));
    assert.ok(ruSearch.json.result.structuredContent.items.some(i => i.name === 'Акт_Бедек_19.xlsx' && i.type === 'file'));
    assert.ok(!ruSearch.text.includes('secret.txt'));

    const hySearch = await call('search_files', { query: 'ակտ', includeNextcloud: true });
    assert.ok(hySearch.json.result.structuredContent.items.some(i => i.name === 'Ակտ_Հաշիվ_2026.pdf'));
    const latSearch = await call('search_files', { query: 'Bedek', includeNextcloud: true });
    assert.ok(latSearch.json.result.structuredContent.items.some(i => i.path.includes('Договор_Бедек.docx')));

    // 5. list_folder & security confinement (forbids /Private and path traversal)
    const rootList = await call('list_folder', { path: '/' });
    assert.equal(rootList.json.result.structuredContent.items.length, 1);
    assert.equal(rootList.json.result.structuredContent.items[0].path, '/Project/Projects/Bedek');

    const bedekList = await call('list_folder', { path: '/Project/Projects/Bedek' });
    assert.equal(bedekList.json.result.isError, false, bedekList.text);
    assert.equal(bedekList.json.result.structuredContent.items[0].modifiedBy, 'Armen Engineer');

    const privDenied = await call('list_folder', { path: '/Private' });
    assert.equal(privDenied.json.result.isError, true);
    assert.match(privDenied.text, /CLOUD_PATH_FORBIDDEN/);
    const travDenied = await call('read_file', { path: '/Project/Projects/Bedek/../../Private/secret.txt' });
    assert.equal(travDenied.json.result.isError, true);

    // 6. read_file extracts XLSX tables, DOCX paragraphs+tables, PDF text, and returns scans natively
    const xlsxRead = await call('read_file', { path: '/Project/Projects/Bedek/Акты 2026/Акт_Бедек_19.xlsx' });
    assert.equal(xlsxRead.json.result.isError, false, xlsxRead.text);
    assert.equal(xlsxRead.json.result.structuredContent.kind, 'spreadsheet');
    assert.match(xlsxRead.json.result.structuredContent.text, /3450000/);

    const docxRead = await call('read_file', { path: '/Project/Projects/Bedek/Акты 2026/Договор_Бедек.docx' });
    assert.equal(docxRead.json.result.structuredContent.kind, 'docx');
    assert.match(docxRead.json.result.structuredContent.text, /Договор подряда/);
    assert.equal(docxRead.json.result.structuredContent.tables[0].rows[1][1], '980000');

    const pdfRead = await call('read_file', { path: '/Project/Projects/Bedek/Հաշիվներ/Ակտ_Հաշիվ_2026.pdf' });
    assert.equal(pdfRead.json.result.structuredContent.kind, 'pdf');
    assert.equal(pdfRead.json.result.structuredContent.isScan, false);
    assert.match(pdfRead.json.result.structuredContent.text, /720000 AMD/);

    const scanPdfRead = await call('read_file', { path: '/Project/Projects/Bedek/Акты 2026/Скан_акт.pdf' });
    assert.equal(scanPdfRead.json.result.structuredContent.isScan, true);
    assert.equal(scanPdfRead.json.result.structuredContent.returnRawFile, true);
    assert.ok(scanPdfRead.json.result.content.some(b => b.type === 'resource' && b.resource?.mimeType === 'application/pdf'));

    const scanPngRead = await call('read_file', { path: '/Project/Projects/Bedek/Акты 2026/Скан_фото.png' });
    assert.equal(scanPngRead.json.result.structuredContent.isScan, true);
    assert.ok(scanPngRead.json.result.content.some(b => b.type === 'image' && b.mimeType === 'image/png'));

    const privFileDenied = await call('read_file', { path: '/Private/secret.txt' });
    assert.equal(privFileDenied.json.result.isError, true);

    // 7. list_recent_files recursively includes subfolder updates >= since and excludes older scans
    const recent = await call('list_recent_files', { path: '/Project/Projects/Bedek', since: '2026-12-28T00:00:00Z' });
    assert.equal(recent.json.result.isError, false, recent.text);
    const recentNames = recent.json.result.structuredContent.items.map(x => x.name);
    assert.ok(recentNames.includes('Акт_Бедек_19.xlsx'));
    assert.ok(recentNames.includes('Ակտ_Հաշիվ_2026.pdf'));
    assert.equal(recentNames.includes('Скан_акт.pdf'), false, 'Older December 7 scan must be excluded');
    assert.equal(recentNames.includes('secret.txt'), false, 'Private folder must never appear');
  } finally {
    try { appServer?.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise(r => appServer?.close(r));
    await new Promise(r => ncServer?.close(r));
    try { db?.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
