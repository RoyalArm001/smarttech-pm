import '../helpers/isolated-env.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../../src/core/app.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { createRequestHandler } from '../../src/core/http.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import { saveMailSystemSettings, saveUserMailAccount } from '../../src/webmail/webmail-store.mjs';
import { createTestMysqlDb } from '../helpers/helpers.mjs';

function pkcePair() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const state = crypto.randomBytes(24).toString('base64url');
  return { verifier, challenge, state };
}

test('bebest.am Mail Bebest PKCE app-auth handoff (Windows & Android) enforces S256, strict callbacks, single-use replay protection & mailbox auto-load', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mail-app-auth-'));
  const pw = 'EmpPass#2026!';
  let mysql = null;
  let db = null;
  let cfg = null;
  let srv = null;
  let app = null;

  try {
    try {
      mysql = createTestMysqlDb('mail_app_auth');
      app = createApp({
        NODE_ENV: 'test',
        HOST: '127.0.0.1',
        PORT: '0',
        APP_URL: 'https://bebest.am',
        SMARTTECH_DATA_DIR: dir,
        ...mysql.env,
        ADMIN_EMAIL: 'mailapp-admin@example.invalid',
        ADMIN_PASSWORD: pw,
        DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
        AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
        BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      }, { skipMigrationBackup: true });
      await app.start(0, '127.0.0.1');
      db = app.db;
      cfg = app.cfg;
      srv = app.server;
    } catch (err) {
      if (err?.code !== 'MYSQL_UNAVAILABLE' || process.env.CI) throw err;
      try { mysql?.drop(); } catch {}
      mysql = { drop: () => {} };
      const rawDb = openDatabase(path.join(dir, 'app.sqlite'));
      initSqliteBackupSchema(rawDb.raw);
      db = Object.assign(Object.create(rawDb), {
        isConnected: () => true, isSetupMemory: false, serverVersion: '10.11.6-MariaDB-test', ping: () => true,
      });
      cfg = loadConfig({
        NODE_ENV: 'test',
        APP_URL: 'https://bebest.am',
        PORT: '0',
        SMARTTECH_DATA_DIR: dir,
        SHARED_DIR: dir,
        DB_TYPE: 'mysql',
        DB_HOST: '127.0.0.1',
        DB_NAME: 'mail_app_auth',
        DB_USER: 'root',
        DB_PASSWORD: 'pw',
        SETUP_LOCKED: '1',
        DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
        AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
        BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      });
      const routes = createRoutes(db, cfg);
      const handler = createRequestHandler({ db, cfg, routes });
      srv = http.createServer((req, res) => handler(req, res));
      srv.listen(0, '127.0.0.1');
      await once(srv, 'listening');
    }

    db.run(
      "INSERT INTO users(name,email,password_hash,access,account_status,must_change_password) VALUES('Mail User','mailuser@example.invalid',?,'employee','active',0)",
      hashPasswordSync(pw)
    );
    const userRow = db.get("SELECT id FROM users WHERE email = 'mailuser@example.invalid'");
    saveMailSystemSettings(db, cfg, { id: userRow.id, access: 'super_admin' }, {
      enabled: true,
      imapHost: '127.0.0.1',
      imapPort: 993,
      imapSecurity: 'tls',
      smtpHost: '127.0.0.1',
      smtpPort: 465,
      smtpSecurity: 'tls',
      allowedHosts: '127.0.0.1,localhost',
    });
    saveUserMailAccount(db, cfg, {
      userId: userRow.id,
      actorId: userRow.id,
      email: 'employee@smarttechllc.am',
      displayName: 'Employee',
      imapHost: '127.0.0.1',
      imapPort: 993,
      imapSecurity: 'tls',
      smtpHost: '127.0.0.1',
      smtpPort: 465,
      smtpSecurity: 'tls',
      password: 'MailboxSecret#1',
      authMode: 'admin_preconfigured',
      status: 'connected',
      lastError: '',
    });

    const origin = `http://127.0.0.1:${srv.address().port}`;

    // 1. Web login with CSRF + Cookie jar simulation
    const loginRes = await fetch(`${origin}/api/v1/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify({ email: 'mailuser@example.invalid', password: pw, clientType: 'web' }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json();
    const cookies = (loginRes.headers.getSetCookie?.() || [])
      .map(c => c.split(';')[0])
      .filter(Boolean)
      .join('; ');
    assert.ok(loginData.csrfToken && cookies);

    const postAuthed = (p, body) => fetch(`${origin}${p}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'fetch',
        Cookie: cookies,
        'X-CSRF-Token': loginData.csrfToken,
      },
      body: JSON.stringify(body),
    });

    // 2. Reject invalid / open-redirect callback URIs
    const badPkce = pkcePair();
    for (const [platform, badUri] of [
      ['windows', 'https://evil.example/callback'],
      ['windows', 'http://127.0.0.1:80/callback'],
      ['windows', 'http://192.168.1.10:5555/callback'],
      ['android', 'http://127.0.0.1:5555/callback'],
      ['android', 'mailbebest://other'],
    ]) {
      const bad = await postAuthed('/api/auth/mail-app/authorize', {
        platform,
        redirectUri: badUri,
        codeChallenge: badPkce.challenge,
        state: badPkce.state,
      });
      assert.equal(bad.status, 400, `Expected 400 for ${platform} ${badUri}`);
    }

    // 3. Valid Windows loopback handoff -> exchange -> auto mailbox retrieval -> single-use replay rejection
    const win = pkcePair();
    const winRedirect = 'http://127.0.0.1:49152/callback';
    const authRes = await postAuthed('/api/auth/mail-app/authorize', {
      platform: 'windows',
      redirectUri: winRedirect,
      codeChallenge: win.challenge,
      state: win.state,
    });
    assert.equal(authRes.status, 200);
    const authBody = await authRes.json();
    assert.equal(authBody.ok, true);
    assert.ok(authBody.code && authBody.redirectUrl.startsWith(winRedirect + '?code='));

    const wrongVer = await fetch(`${origin}/api/v1/auth/mail-app/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify({
        platform: 'windows',
        code: authBody.code,
        redirectUri: winRedirect,
        codeVerifier: pkcePair().verifier,
      }),
    });
    assert.equal(wrongVer.status, 400);

    const okEx = await fetch(`${origin}/api/v1/auth/mail-app/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify({
        platform: 'windows',
        code: authBody.code,
        redirectUri: winRedirect,
        codeVerifier: win.verifier,
      }),
    });
    assert.equal(okEx.status, 200);
    const tokData = await okEx.json();
    assert.ok(tokData.accessToken && tokData.refreshToken && tokData.user?.email === 'mailuser@example.invalid');

    const statusRes = await fetch(`${origin}/api/v1/webmail/status`, {
      headers: { Authorization: `Bearer ${tokData.accessToken}`, 'X-Requested-With': 'fetch' },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.accounts[0].email, 'employee@smarttechllc.am');

    const replayRes = await fetch(`${origin}/api/v1/auth/mail-app/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify({
        platform: 'windows',
        code: authBody.code,
        redirectUri: winRedirect,
        codeVerifier: win.verifier,
      }),
    });
    assert.equal(replayRes.status, 400);
    const replayAudit = db.get("SELECT action, status FROM audit_logs WHERE action = 'auth.mail_app_replay_detected' ORDER BY id DESC LIMIT 1");
    assert.equal(replayAudit?.status, 'denied');

    // 4. Valid Android custom-scheme handoff + cross-protocol separation from MCP OAuth
    const droid = pkcePair();
    const droidAuth = await postAuthed('/api/auth/mail-app/authorize', {
      platform: 'android',
      redirectUri: 'mailbebest://callback',
      codeChallenge: droid.challenge,
      state: droid.state,
    });
    assert.equal(droidAuth.status, 200);
    const droidJson = await droidAuth.json();
    assert.ok(droidJson.redirectUrl.startsWith('mailbebest://callback?code='));

    const crossProto = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: droidJson.code,
        client_id: 'mail-bebest-android',
        redirect_uri: 'mailbebest://callback',
        code_verifier: droid.verifier,
      }).toString(),
    });
    assert.equal(crossProto.status, 401);

    const droidEx = await fetch(`${origin}/api/v1/auth/mail-app/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify({
        platform: 'android',
        code: droidJson.code,
        redirectUri: 'mailbebest://callback',
        codeVerifier: droid.verifier,
      }),
    });
    assert.equal(droidEx.status, 200);
  } finally {
    if (app) await app.stop().catch(() => {});
    else {
      srv?.closeAllConnections?.();
      if (srv) await new Promise(r => srv.close(r));
      db?.close();
    }
    try { mysql?.drop(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
