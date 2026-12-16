import './isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';
import { initSqliteBackupSchema } from '../src/sqlite-backup.mjs';
import { createRequestHandler } from '../src/http.mjs';
import { createRoutes } from '../src/routes.mjs';
import { encryptField, generateTotpSecret, hashPassword } from '../src/crypto.mjs';
import { mfaSubkey } from '../src/auth.mjs';
import { upsertIntegration } from '../src/integrations-store.mjs';
import { upstreamBreakers, upstreamHostScheduler } from '../src/integrations-net.mjs';
import { clearNextcloudCapabilitiesCache } from '../src/integrations-nextcloud.mjs';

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
    assert.equal(dirTools.json.result.tools.length, 18, 'All 18 MCP tools must be exposed for full scopes');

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
