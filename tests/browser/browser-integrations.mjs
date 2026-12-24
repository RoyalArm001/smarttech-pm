// Opt-in browser test for Nextcloud Talk, Nextcloud Files, Google Drive, Desktop, Mobile, and PWA UI.
// Install Playwright in a test environment and run from repository root:
// CHROME_EXECUTABLE="C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" node tests/browser-integrations.mjs
import '../helpers/isolated-env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { createTestMysqlDb } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';

const { chromium, devices } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

function readReqBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function startMockNextcloudBrowserServer() {
  const pass = 'browser-nc-app-password';
  let msgId = 200;
  const rooms = new Map([
    ['room-eng', {
      token: 'room-eng',
      type: 2,
      displayName: 'Engineering Team',
      unread: 1,
      lastRead: 199,
      messages: [
        { id: 160, token: 'room-eng', actorType: 'users', actorId: 'carol', actorDisplayName: 'Carol External', timestamp: 1700000100, messageType: 'comment', message: 'Earlier kickoff message', messageParameters: {}, referenceId: '' },
        ...Array.from({ length: 38 }, (_, i) => ({
          id: 161 + i,
          token: 'room-eng',
          actorType: 'users',
          actorId: 'carol',
          actorDisplayName: 'Carol External',
          timestamp: 1700000101 + i,
          messageType: 'comment',
          message: `Thread message #${i + 1}`,
          messageParameters: {},
          referenceId: '',
        })),
        { id: 199, token: 'room-eng', actorType: 'users', actorId: 'alice', actorDisplayName: 'Alice Cloud', timestamp: 1700000200, messageType: 'comment', message: 'Architecture ready', messageParameters: {}, referenceId: '' },
        { id: 200, token: 'room-eng', actorType: 'users', actorId: 'carol', actorDisplayName: 'Carol External', timestamp: 1700000300, messageType: 'comment', message: 'Check {file}', messageParameters: { file: { type: 'file', id: '501', name: 'Diagram.png', path: 'Diagram.png', mimetype: 'image/png', size: 68 } }, referenceId: '' },
      ],
    }],
    ['room-dm', {
      token: 'room-dm',
      type: 1,
      displayName: 'Direct With Carol',
      unread: 0,
      lastRead: 0,
      messages: [],
    }],
  ]);
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const ncFiles = new Map([
    ['/Diagram.png', { fileId: '501', name: 'Diagram.png', mime: 'image/png', content: tinyPng }],
    ['/Roadmap.txt', { fileId: '502', name: 'Roadmap.txt', mime: 'text/plain', content: Buffer.from('Q1: Nextcloud Talk\nQ2: Google Drive') }],
    ['/Docs', { fileId: '500', name: 'Docs', isDir: true, mime: 'inode/directory', content: Buffer.alloc(0) }],
  ]);

  const flows = new Map();
  const state = { baseUrl: '', down: false, shareTypes: [], roomsEtag: '"v1"' };
  const server = http.createServer(async (req, res) => {
    if (state.down) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'outage' }));
    }
    const url = new URL(req.url, state.baseUrl);
    const body = await readReqBody(req);
    if (req.method === 'POST' && url.pathname === '/index.php/login/v2') {
      const tok = 'br-poll-' + crypto.randomBytes(8).toString('hex');
      flows.set(tok, { approved: false });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        poll: { token: tok, endpoint: `${state.baseUrl}/login/v2/poll` },
        login: `${state.baseUrl}/login/v2/flow/${tok}`,
      }));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/login/v2/flow/')) {
      const tok = decodeURIComponent(url.pathname.slice('/login/v2/flow/'.length));
      if (flows.has(tok)) flows.get(tok).approved = true;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><body><h1>Nextcloud Authorized</h1></body></html>');
    }
    if (req.method === 'POST' && url.pathname === '/login/v2/poll') {
      const tok = new URLSearchParams(body).get('token');
      const flow = flows.get(tok);
      if (!flow || !flow.approved) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'pending' }));
      }
      flows.delete(tok);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ server: state.baseUrl, loginName: 'alice@example.invalid', appPassword: pass }));
    }
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Basic ')) { res.writeHead(401); return res.end(); }
    const [u, p] = Buffer.from(auth.slice(6), 'base64').toString('utf8').split(':');
    if ((u !== 'alice' && u.toLowerCase() !== 'alice@example.invalid') || p !== pass) { res.writeHead(401); return res.end(); }

    if (req.method === 'GET' && url.pathname === '/ocs/v2.php/cloud/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ocs: { data: { id: 'alice', 'display-name': 'Alice Cloud', email: 'alice@example.invalid' } } }));
    }
    if (req.method === 'GET' && url.pathname === '/ocs/v2.php/cloud/capabilities') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ocs: {
          data: {
            version: { string: '30.0.4' },
            capabilities: {
              files: { bigfilechunking: true },
              files_sharing: { api_enabled: true },
              spreed: { features: ['conversation-v4', 'chat-v2', 'chat-replies', 'chat-read-status', 'chat-reference-id'] },
            },
          },
        },
      }));
    }
    if (req.method === 'DELETE' && url.pathname === '/ocs/v2.php/core/apppassword') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ocs: { data: [] } }));
    }
    if (req.method === 'GET' && url.pathname === '/ocs/v2.php/apps/spreed/api/v4/room') {
      const list = [...rooms.values()].map(r => ({
        token: r.token,
        type: r.type,
        displayName: r.displayName,
        unreadMessages: r.unread,
        lastReadMessage: r.lastRead,
        lastCommonReadMessage: 199,
        lastActivity: r.messages.length ? r.messages[r.messages.length - 1].timestamp : 1700000000,
        lastMessage: r.messages.length ? r.messages[r.messages.length - 1] : null,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: state.roomsEtag });
      return res.end(JSON.stringify({ ocs: { data: list } }));
    }
    const cm = /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/chat\/([^/]+)(\/read)?$/.exec(url.pathname);
    if (cm) {
      const room = rooms.get(decodeURIComponent(cm[1]));
      if (!room) { res.writeHead(404); return res.end(); }
      if (cm[2] === '/read' && req.method === 'POST') {
        room.unread = 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ocs: { data: [] } }));
      }
      if (req.method === 'GET') {
        const future = url.searchParams.get('lookIntoFuture') === '1';
        const lastKnown = Number(url.searchParams.get('lastKnownMessageId') || 0);
        const limit = Number(url.searchParams.get('limit') || 40);
        const slice = future
          ? room.messages.filter(m => m.id > lastKnown).slice(0, limit)
          : (lastKnown > 0 ? room.messages.filter(m => m.id < lastKnown) : room.messages).slice(-limit).reverse();
        const maxId = room.messages.length ? room.messages[room.messages.length - 1].id : 0;
        if (!slice.length) {
          res.writeHead(304, { 'X-Chat-Last-Given': String(lastKnown || maxId), 'X-Chat-Last-Common-Read': '199' });
          return res.end();
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Chat-Last-Given': String(maxId), 'X-Chat-Last-Common-Read': '199' });
        return res.end(JSON.stringify({ ocs: { data: slice } }));
      }
      if (req.method === 'POST') {
        const pld = JSON.parse(body || '{}');
        const parent = pld.replyTo ? room.messages.find(m => m.id === Number(pld.replyTo)) : null;
        const m = {
          id: ++msgId,
          token: room.token,
          actorType: 'users',
          actorId: 'alice',
          actorDisplayName: 'Alice Cloud',
          timestamp: 1700000400 + msgId,
          messageType: 'comment',
          message: pld.message || '',
          messageParameters: {},
          referenceId: pld.referenceId || '',
          ...(parent ? { parent } : {}),
        };
        room.messages.push(m);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ocs: { data: m } }));
      }
    }
    if (req.method === 'POST' && url.pathname === '/ocs/v2.php/apps/files_sharing/api/v1/shares') {
      const f = new URLSearchParams(body);
      const st = Number(f.get('shareType'));
      state.shareTypes.push(st);
      const room = rooms.get(f.get('shareWith'));
      const file = ncFiles.get(f.get('path'));
      if (st === 10 && room && file) {
        room.messages.push({
          id: ++msgId,
          token: room.token,
          actorType: 'users',
          actorId: 'alice',
          actorDisplayName: 'Alice Cloud',
          timestamp: 1700000400 + msgId,
          messageType: 'comment',
          message: '{file}',
          messageParameters: { file: { type: 'file', id: file.fileId, name: file.name, path: file.name, mimetype: file.mime, size: file.content.length } },
          referenceId: '',
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ocs: { data: { id: 901 } } }));
    }
    if (req.method === 'GET' && url.pathname === '/core/preview') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': tinyPng.length });
      return res.end(tinyPng);
    }
    const davEntry = (p, f) => `<d:response><d:href>/remote.php/dav/files/alice${p === '/' ? '/' : p}</d:href><d:propstat><d:prop><d:displayname>${f.name}</d:displayname><d:resourcetype>${f.isDir ? '<d:collection/>' : ''}</d:resourcetype><d:getcontenttype>${f.isDir ? '' : f.mime}</d:getcontenttype><d:getcontentlength>${f.content.length}</d:getcontentlength><oc:fileid>${f.fileId}</oc:fileid><nc:has-preview>${f.mime === 'image/png' ? 'true' : 'false'}</nc:has-preview></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
    if (req.method === 'PROPFIND' && url.pathname.startsWith('/remote.php/dav/files/alice')) {
      const rel = decodeURIComponent(url.pathname.slice('/remote.php/dav/files/alice'.length)) || '/';
      const xml = rel === '/'
        ? [davEntry('/', { fileId: '1', name: '', isDir: true, mime: '', content: Buffer.alloc(0) }), ...[...ncFiles.entries()].map(([p, f]) => davEntry(p, f))].join('')
        : (ncFiles.has(rel) ? davEntry(rel, ncFiles.get(rel)) : '');
      if (!xml) { res.writeHead(404); return res.end(); }
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${xml}</d:multistatus>`);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/remote.php/dav/files/alice/')) {
      const rel = decodeURIComponent(url.pathname.slice('/remote.php/dav/files/alice'.length));
      const f = ncFiles.get(rel);
      if (!f || f.isDir) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': f.content.length });
      return res.end(f.content);
    }
    res.writeHead(404);
    res.end();
  });

  return {
    pass,
    state,
    pushExternal(text) {
      const m = {
        id: ++msgId,
        token: 'room-eng',
        actorType: 'users',
        actorId: 'carol',
        actorDisplayName: 'Carol External',
        timestamp: 1700000500 + msgId,
        messageType: 'comment',
        message: text,
        messageParameters: {},
        referenceId: '',
      };
      rooms.get('room-eng').messages.push(m);
      return m;
    },
    start: () => new Promise(r => server.listen(0, '127.0.0.1', () => { state.baseUrl = `http://127.0.0.1:${server.address().port}`; r(state.baseUrl); })),
    stop: () => new Promise(r => server.close(r)),
  };
}

function startMockGoogleBrowserServer() {
  const codes = new Map();
  const state = { baseUrl: '', mutationCalls: 0 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, state.baseUrl);
    const body = await readReqBody(req);
    if (req.method === 'GET' && url.pathname === '/oauth/auth') {
      const stateTok = url.searchParams.get('state') || '';
      const codeChallenge = url.searchParams.get('code_challenge') || '';
      const redirectUri = url.searchParams.get('redirect_uri') || '';
      const authCode = 'browser-gd-' + crypto.randomBytes(6).toString('hex');
      codes.set(authCode, { codeChallenge, who: 'alice' });
      const back = `${redirectUri}?code=${encodeURIComponent(authCode)}&state=${encodeURIComponent(stateTok)}`;
      res.writeHead(302, { Location: back });
      return res.end();
    }
    if (url.pathname.startsWith('/drive/') && req.method !== 'GET') {
      state.mutationCalls += 1;
      res.writeHead(403);
      return res.end();
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const f = new URLSearchParams(body);
      const rec = codes.get(f.get('code'));
      if (!rec) { res.writeHead(400); return res.end(); }
      codes.delete(f.get('code'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        access_token: 'gd-browser-access',
        refresh_token: 'gd-browser-refresh',
        expires_in: 3600,
        scope: 'openid email profile https://www.googleapis.com/auth/drive.readonly',
      }));
    }
    if (req.method === 'POST' && url.pathname === '/revoke') { res.writeHead(200); return res.end(); }
    if (req.method === 'GET' && url.pathname === '/userinfo') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ sub: 'g-1', email: 'alice@gmail.test', name: 'Alice Google' }));
    }
    if (req.method === 'GET' && url.pathname === '/drive/v3/files') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        files: [
          { id: 'gd-file-1', name: 'Quarterly_Report.pdf', mimeType: 'application/pdf', size: '20480', modifiedTime: '2026-12-09T10:00:00Z', webViewLink: 'https://drive.google.com/file/d/gd-file-1/view', owners: [{ displayName: 'Alice Google' }] },
        ],
        nextPageToken: '',
      }));
    }
    if (req.method === 'GET' && url.pathname === '/drive/v3/files/gd-file-1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ id: 'gd-file-1', name: 'Quarterly_Report.pdf', mimeType: 'application/pdf', size: '20480', modifiedTime: '2026-12-09T10:00:00Z', webViewLink: 'https://drive.google.com/file/d/gd-file-1/view', owners: [{ displayName: 'Alice Google' }] }));
    }
    res.writeHead(404);
    res.end();
  });
  return {
    state,
    codes,
    start: () => new Promise(r => server.listen(0, '127.0.0.1', () => { state.baseUrl = `http://127.0.0.1:${server.address().port}`; r(state.baseUrl); })),
    stop: () => new Promise(r => server.close(r)),
  };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-browser-integ-'));
const mysql = createTestMysqlDb('bint');
const nc = startMockNextcloudBrowserServer();
const gd = startMockGoogleBrowserServer();
const ncUrl = await nc.start();
const gdUrl = await gd.start();

const password = 'BrowserInteg#2026!';
const app = createApp({
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: '0',
  SMARTTECH_DATA_DIR: dir,
  ...mysql.env,
  SMARTTECH_TEST_ALLOW_LOCAL_INTEGRATIONS: '1',
  NEXTCLOUD_BASE_URL: ncUrl,
  GOOGLE_CLIENT_ID: 'browser-test-client',
  GOOGLE_CLIENT_SECRET: 'browser-test-secret',
  GOOGLE_OAUTH_AUTH_URL: `${gdUrl}/oauth/auth`,
  GOOGLE_OAUTH_TOKEN_URL: `${gdUrl}/token`,
  GOOGLE_OAUTH_REVOKE_URL: `${gdUrl}/revoke`,
  GOOGLE_OAUTH_USERINFO_URL: `${gdUrl}/userinfo`,
  GOOGLE_DRIVE_API_BASE_URL: gdUrl,
  ADMIN_EMAIL: 'sa@example.invalid',
  ADMIN_PASSWORD: password,
  DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
  BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
});
app.db.run('INSERT INTO users(name,email,password_hash,access) VALUES(?,?,?,?)', 'Alice User', 'alice@example.invalid', hashPasswordSync(password), 'employee');
const pid = Number(app.db.run("INSERT INTO projects(name,status,priority,owner_id) VALUES('Main Ops','active','high',2)").lastInsertRowid);
app.db.run("INSERT INTO project_members(project_id,user_id,role) VALUES(?,2,'lead')", pid);
app.db.run("INSERT INTO tasks(project_id,title,status,priority,assignee_id,created_by) VALUES(?,'Existing Task','todo','medium',2,2)", pid);

const addr = await app.start(0, '127.0.0.1');
app.db.run('UPDATE workspace_admin_defaults SET onboarding_enabled = 0 WHERE id = 1');
const origin = `http://127.0.0.1:${addr.port}`;
let browser;
const errors = [];

try {
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}) });
  const iphone = { ...devices['iPhone 13'] }; delete iphone.defaultBrowserType;

  // 1. Desktop flow + PWA service worker & manifest check + outage resilience
  {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'ru-RU' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('desktop pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('desktop console: ' + m.text()); });

    // Avoid external iframe network requests when previewing mock Google Drive file
    await page.route('https://drive.google.com/**', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body>Mock Google Drive Preview</body></html>',
    }));

    await page.goto(origin);
    // Verify PWA manifest & service worker register cleanly
    const pwaInfo = await page.evaluate(async () => {
      const mRes = await fetch('/manifest.webmanifest');
      const manifest = await mRes.json();
      let swState = 'unsupported';
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.register('/sw.js');
        swState = reg.scope;
      }
      return { ok: mRes.ok, display: manifest.display, swState };
    });
    assert.equal(pwaInfo.ok, true);
    assert.equal(pwaInfo.display, 'standalone');
    assert.ok(pwaInfo.swState.startsWith(origin));

    await page.locator('#loginForm input[name=email]').fill('alice@example.invalid');
    await page.locator('#loginPassword').fill(password);
    await page.locator('#loginForm button[type=submit]').click();
    await page.locator('#app').waitFor({ state: 'visible' });
    await page.evaluate(() => { location.hash = 'projects'; });
    await page.locator('#pq').fill('Main');
    await page.locator('#ps').selectOption('active');
    await page.locator('#pp').selectOption('low');
    assert.equal(await page.locator('#view').getByText('Main Ops', { exact: true }).count(), 0);
    await page.locator('#pp').selectOption('high');
    await page.locator('#view').getByText('Main Ops', { exact: true }).first().waitFor();
    assert.equal(await page.locator('#pq').inputValue(), 'Main');
    assert.equal(await page.locator('#ps').inputValue(), 'active');
    await page.evaluate(() => { location.hash = 'board'; });
    await page.locator('#view').getByText('Existing Task', { exact: true }).first().click();
    await page.locator('#btnDuplicateTask').click();
    await page.locator('#draftClList').waitFor({ state: 'attached' });
    assert.equal(await page.locator('#dlgForm [name=title]').inputValue(), 'Existing Task');
    await page.locator('#dlgForm [name=title]').fill('Editable draft');
    page.once('dialog', d => d.accept());
    await page.locator('#fCancel').click();

    // Disconnected chat gate: no local messaging input shown
    await page.locator('#workspaceNav [data-view=chat]').click();
    await page.locator('.chat-gate').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#chatInput').count(), 0, 'must not show local chat when Nextcloud is disconnected');

    // Connect Nextcloud directly from Chat gate via official Nextcloud Login Flow v2 (no manual password form)
    await page.locator('#btnChatConnectNc').click();
    await page.locator('[data-talk-open="room-eng"]').waitFor({ state: 'visible', timeout: 15000 });
    await page.evaluate(() => { location.hash = 'settings/integrations'; });
    await page.waitForFunction(() => document.body.innerText.includes('Talk (v4)'));
    assert.equal(await page.locator('#ncAppPwForm').count(), 0, 'manual Nextcloud password form must not exist');
    assert.equal((await page.content()).includes(nc.pass), false, 'Nextcloud app password never exposed in DOM');

    // Mock Google OAuth round-trip via full-page redirect and callback endpoint
    await Promise.all([
      page.waitForFunction(() => document.body.innerText.includes('alice@gmail.test')),
      page.locator('#btnGdConnect').click(),
    ]);

    // Chat via Nextcloud Talk exclusively: rooms, history, load older, reply, incremental sync, attach NC file
    await page.locator('#workspaceNav [data-view=chat]').click();
    await page.locator('[data-talk-open="room-eng"]').click();
    await page.locator('.chat-msg', { hasText: 'Architecture ready' }).waitFor();
    assert.ok(await page.locator('.chat-msg', { hasText: 'Carol External' }).count() >= 1);

    await page.locator('#btnChatOlder').click();
    await page.locator('.chat-msg', { hasText: 'Earlier kickoff message' }).waitFor();

    await page.locator('.chat-msg', { hasText: 'Check Diagram.png' }).locator('[data-msg-reply]').click();
    await page.locator('#chatInput').fill('Looks solid from SmartTech PM!');
    await page.locator('#btnChatSend').click();
    await page.locator('.chat-msg', { hasText: 'Looks solid from SmartTech PM!' }).waitFor();
    assert.equal(await page.locator('#chatMessages .chat-quote').count(), 1);

    // Push external message in Nextcloud Talk and sync incrementally
    nc.pushExternal('Confirmed from Nextcloud Talk Web');
    await page.locator('#btnSyncThread').click();
    await page.locator('.chat-msg', { hasText: 'Confirmed from Nextcloud Talk Web' }).waitFor();
    assert.equal(await page.locator('.chat-msg', { hasText: 'Confirmed from Nextcloud Talk Web' }).count(), 1);

    // Attach Nextcloud file directly inside Talk composer (shareType=10)
    await page.locator('[data-chat-att="nextcloud"]').click();
    await page.locator('.picker-row', { hasText: 'Roadmap.txt' }).click();
    await page.locator('#btnChatSend').click();
    await page.locator('.chat-att', { hasText: 'Roadmap.txt' }).waitFor();
    assert.deepEqual(nc.state.shareTypes, [10]);

    // Nextcloud Files tab: browse, preview image, share modal
    await page.locator('#workspaceNav [data-view=files]').click();
    await page.locator('[data-file-src="nextcloud"]').click();
    await page.locator('#view td', { hasText: 'Roadmap.txt' }).waitFor();
    await page.locator('[data-nc-prev]').first().click();
    await page.locator('.file-preview-content img').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.file-preview-content img').evaluate(img => img.complete && img.naturalWidth > 0), true);
    await page.locator('.file-preview-dialog').getByRole('button', { name: '\u0417\u0430\u043a\u0440\u044b\u0442\u044c', exact: true }).click();

    // Google Drive tab: read-only badge, preview iframe modal, zero mutations
    await page.locator('[data-file-src="google_drive"]').click();
    await page.locator('#view td', { hasText: 'Quarterly_Report.pdf' }).waitFor();
    await page.locator('[data-gd-prev]').first().click();
    await page.locator('.ext-preview-frame').waitFor({ state: 'visible' });
    await page.locator('#gdPrevClose').click();
    assert.equal(gd.state.mutationCalls, 0);

    // Outage resilience: Nextcloud goes down -> Talk shows error banner, core board & tasks stay working
    nc.state.down = true;
    await page.locator('#workspaceNav [data-view=chat]').click();
    await page.locator('#btnSyncThread').click();
    await page.locator('#chatSyncBanner').waitFor({ state: 'visible' });
    await page.locator('#workspaceNav [data-view=board]').click();
    await page.locator('.task', { hasText: 'Existing Task' }).waitFor();
    nc.state.down = false;

    // Upstream authentication failures must not end the independent SmartTech session.
    await page.route('**/api/v1/integrations/nextcloud/test', route => route.fulfill({
      status: 401, contentType: 'application/json',
      body: JSON.stringify({ error: 'Synthetic Nextcloud authentication failure', code: 'INTEGRATION_REAUTH_REQUIRED' }),
    }));
    const upstreamError = await page.evaluate(async () => {
      try { await api('POST', '/api/integrations/nextcloud/test'); return null; }
      catch (error) { return { status: error.status, code: error.code }; }
    });
    assert.deepEqual(upstreamError, { status: 401, code: 'INTEGRATION_REAUTH_REQUIRED' });
    assert.equal(await page.locator('#app').isVisible(), true, 'Nextcloud authentication failure must preserve the SmartTech session');
    await page.unroute('**/api/v1/integrations/nextcloud/test');
    // Real SmartTech session failures still require sign-in.
    await page.route('**/api/v1/me', route => route.fulfill({
      status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'Session expired' }),
    }));
    await page.evaluate(() => api('GET', '/api/me').catch(() => {}));
    assert.equal(await page.locator('#loginForm').isVisible(), true);

    await context.close();
    console.log('PASS Desktop + PWA integrations, Talk chat, Nextcloud Files, Google Drive read-only preview & outage resilience');
  }

  // 2. Mobile (iPhone 13): responsive layout, dock, settings, files & Talk list/thread switch with zero horizontal overflow
  {
    const context = await browser.newContext({ ...iphone, locale: 'ru-RU' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('iphone pageerror: ' + e.message));
    await page.goto(origin);
    await page.locator('#loginForm input[name=email]').fill('alice@example.invalid');
    await page.locator('#loginPassword').fill(password);
    await page.locator('#loginForm button[type=submit]').click();
    await page.locator('#app').waitFor({ state: 'visible' });
    await page.evaluate(() => { location.hash = 'projects'; });
    await page.locator('#pq').fill('Main');
    await page.locator('#ps').selectOption('active');
    await page.locator('#pp').selectOption('low');
    assert.equal(await page.locator('#view').getByText('Main Ops', { exact: true }).count(), 0);
    await page.locator('#pp').selectOption('high');
    await page.locator('#view').getByText('Main Ops', { exact: true }).first().waitFor();
    assert.equal(await page.locator('#pq').inputValue(), 'Main');
    assert.equal(await page.locator('#ps').inputValue(), 'active');
    await page.evaluate(() => { location.hash = 'board'; });
    await page.locator('#view').getByText('Existing Task', { exact: true }).first().click();
    await page.locator('#btnDuplicateTask').click();
    await page.locator('#draftClList').waitFor({ state: 'attached' });
    assert.equal(await page.locator('#dlgForm [name=title]').inputValue(), 'Existing Task');
    await page.locator('#dlgForm [name=title]').fill('Editable draft');
    page.once('dialog', d => d.accept());
    await page.locator('#fCancel').click();

    const checkNoOverflow = async label => {
      const ov = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(ov <= 1, `${label} horizontal overflow ${ov}px`);
    };

    await page.evaluate(() => { location.hash = 'settings/integrations'; });
    await page.locator('#btnNcDisconnect').waitFor({ state: 'visible' });
    await checkNoOverflow('mobile settings/integrations');

    await page.evaluate(() => { location.hash = 'chat'; });
    await page.locator('[data-talk-open="room-eng"]').waitFor({ state: 'visible' });
    await checkNoOverflow('mobile chat room list');
    await page.locator('[data-talk-open="room-eng"]').click();
    await page.locator('#btnChatBack').waitFor({ state: 'visible' });
    await checkNoOverflow('mobile chat thread');
    await page.locator('#btnChatBack').click();
    await page.locator('[data-talk-open="room-eng"]').waitFor({ state: 'visible' });

    await page.evaluate(() => { location.hash = 'files'; });
    await page.locator('[data-file-src="nextcloud"]').click();
    await page.locator('#view td', { hasText: 'Diagram.png' }).waitFor();
    await checkNoOverflow('mobile nextcloud files');
    await page.locator('[data-file-src="google_drive"]').click();
    await page.locator('#view td', { hasText: 'Quarterly_Report.pdf' }).waitFor();
    await checkNoOverflow('mobile google drive');

    // Disconnect Nextcloud -> #chat must revert to connection screen
    await page.evaluate(() => { location.hash = 'settings/integrations'; });
    page.once('dialog', d => d.accept());
    await page.locator('#btnNcDisconnect').click();
    await page.locator('#ncLoginFlowForm').waitFor({ state: 'visible' });
    await page.evaluate(() => { location.hash = 'chat'; });
    await page.locator('.chat-gate').waitFor({ state: 'visible' });

    await context.close();
    console.log('PASS Mobile iPhone responsive Chat, Nextcloud Files, Google Drive, Integrations & Disconnect');
  }

  assert.deepEqual(errors, []);
} finally {
  await browser?.close().catch(() => {});
  await app.stop();
  mysql.drop();
  await nc.stop();
  await gd.stop();
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { if (process.platform !== 'win32') throw e; }
}
