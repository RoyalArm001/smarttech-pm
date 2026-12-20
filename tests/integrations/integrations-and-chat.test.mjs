import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { createNextcloudScopedShare, normalizeNextcloudPath, parseDavMultistatus } from '../../src/integrations/integrations-nextcloud.mjs';
import { upstreamBreakers, validateIntegrationUrl } from '../../src/integrations/integrations-net.mjs';

function makeEnv(rootDir, extra = {}) {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    SMARTTECH_DATA_DIR: rootDir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3307',
    DB_NAME: 'smarttech_cfg_only',
    DB_USER: 'root',
    DB_PASSWORD: 'test-config-password',
    BACKUPS_DIR: path.join(rootDir, 'backups'),
    UPLOADS_DIR: path.join(rootDir, 'uploads'),
    LOGS_DIR: path.join(rootDir, 'logs'),
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: 'admin@test.local',
    ADMIN_PASSWORD: 'AdminPassword!2026',
    COOKIE_SECURE: '0',
    ...extra,
  };
}

function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function createMockNextcloud() {
  const users = {
    alice: { id: 'alice', displayName: 'Alice Cloud', email: 'alice@test.local', password: 'nc-app-alice-secret-password' },
    bob: { id: 'bob', displayName: 'Bob Cloud', email: 'bob@test.local', password: 'nc-app-bob-secret-password' },
  };
  const files = {
    alice: new Map([
      ['/SecretPlan.pdf', { fileId: '101', name: 'SecretPlan.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-1.4 alice-secret'), etag: 'e101' }],
      ['/diagram.png', { fileId: '102', name: 'diagram.png', mime: 'image/png', content: Buffer.from('PNGDATA'), etag: 'e102' }],
      ['/unsafe.html', { fileId: '103', name: 'unsafe.html', mime: 'text/html', content: Buffer.from('<script>alert(1)</script>'), etag: 'e103' }],
      ['/Projects', { fileId: '100', name: 'Projects', isDir: true, mime: 'inode/directory', content: Buffer.alloc(0), etag: 'e100' }],
    ]),
    bob: new Map([
      ['/bob-note.txt', { fileId: '201', name: 'bob-note.txt', mime: 'text/plain', content: Buffer.from('hello from bob'), etag: 'e201' }],
    ]),
  };
  let nextMsgId = 100;
  const rooms = new Map([
    ['room-eng', {
      token: 'room-eng',
      type: 2,
      displayName: 'Engineering',
      members: new Set(['alice', 'bob']),
      unread: { alice: 1, bob: 0 },
      lastRead: { alice: 99, bob: 100 },
      messages: [
        { id: 98, token: 'room-eng', actorType: 'users', actorId: 'carol', actorDisplayName: 'Carol External', timestamp: 1700000100, messageType: 'comment', message: 'Older design note', messageParameters: {}, referenceId: '' },
        { id: 99, token: 'room-eng', actorType: 'users', actorId: 'alice', actorDisplayName: 'Alice Cloud', timestamp: 1700000200, messageType: 'comment', message: 'Ready for review', messageParameters: {}, referenceId: '' },
        { id: 100, token: 'room-eng', actorType: 'users', actorId: 'carol', actorDisplayName: 'Carol External', timestamp: 1700000300, messageType: 'comment', message: 'Please check {file}', messageParameters: { file: { type: 'file', id: '101', name: 'SecretPlan.pdf', path: 'SecretPlan.pdf', mimetype: 'application/pdf', size: 21 } }, referenceId: '' },
      ],
    }],
    ['room-alice-only', {
      token: 'room-alice-only',
      type: 1,
      displayName: 'Alice Private Note',
      members: new Set(['alice']),
      unread: { alice: 0 },
      lastRead: { alice: 0 },
      messages: [],
    }],
  ]);

  const flows = new Map();
  const state = {
    down: false,
    disableSearch: false,
    roomsEtag: '"rooms-v1"',
    requests: 0,
    room304Hits: 0,
    revokedUsers: [],
    shareCalls: [],
    readCalls: [],
    postedMessages: 0,
    baseUrl: '',
  };

  function authUser(req) {
    const h = String(req.headers.authorization || '');
    if (!h.startsWith('Basic ')) return null;
    const [u, p] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
    const low = String(u || '').trim().toLowerCase();
    const found = users[low] || Object.values(users).find(rec => rec.email.toLowerCase() === low);
    return found && found.password === p ? found : null;
  }

  function davEntryXml(userId, p, f) {
    const href = `/remote.php/dav/files/${encodeURIComponent(userId)}${p === '/' ? '/' : p.split('/').map(encodeURIComponent).join('/')}`;
    return `<d:response>
      <d:href>${href}</d:href>
      <d:propstat>
        <d:prop>
          <d:displayname>${f.name}</d:displayname>
          <d:resourcetype>${f.isDir ? '<d:collection/>' : ''}</d:resourcetype>
          <d:getcontenttype>${f.isDir ? '' : f.mime}</d:getcontenttype>
          <d:getcontentlength>${f.content.length}</d:getcontentlength>
          <d:getetag>"${f.etag}"</d:getetag>
          <d:getlastmodified>Wed, 09 Dec 2026 10:00:00 GMT</d:getlastmodified>
          <oc:fileid>${f.fileId}</oc:fileid>
          <oc:permissions>RGDNVW</oc:permissions>
          <nc:has-preview>${f.mime === 'image/png' ? 'true' : 'false'}</nc:has-preview>
        </d:prop>
        <d:status>HTTP/1.1 200 OK</d:status>
      </d:propstat>
    </d:response>`;
  }

  const server = http.createServer(async (req, res) => {
    state.requests += 1;
    if (state.down) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'maintenance' }));
    }
    const url = new URL(req.url, state.baseUrl);
    const body = await readBody(req);

    if (req.method === 'POST' && url.pathname === '/index.php/login/v2') {
      const token = 'poll-' + crypto.randomBytes(12).toString('hex');
      flows.set(token, { approved: false, userId: 'alice' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        poll: { token, endpoint: `${state.baseUrl}/login/v2/poll` },
        login: `${state.baseUrl}/login/v2/flow/${token}`,
      }));
    }
    if (req.method === 'POST' && url.pathname === '/login/v2/poll') {
      const token = new URLSearchParams(body).get('token');
      const flow = flows.get(token);
      if (!flow || !flow.approved) {
        res.writeHead(404);
        return res.end();
      }
      flows.delete(token);
      const u = users[flow.userId];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ server: state.baseUrl, loginName: u.id, appPassword: u.password }));
    }

    const u = authUser(req);
    if (!u) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ocs: { meta: { statuscode: 401 } } }));
    }

    if (req.method === 'GET' && url.pathname === '/ocs/v2.php/cloud/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ocs: { data: { id: u.id, 'display-name': u.displayName, email: u.email } } }));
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
      state.revokedUsers.push(u.id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ocs: { data: [] } }));
    }
    if (req.method === 'GET' && url.pathname === '/ocs/v2.php/apps/spreed/api/v4/room') {
      if (req.headers['if-none-match'] === `${state.roomsEtag}-${u.id}`) {
        state.room304Hits += 1;
        res.writeHead(304);
        return res.end();
      }
      const list = [...rooms.values()].filter(r => r.members.has(u.id)).map(r => ({
        token: r.token,
        type: r.type,
        displayName: r.displayName,
        unreadMessages: r.unread[u.id] || 0,
        lastReadMessage: r.lastRead[u.id] || 0,
        lastCommonReadMessage: 99,
        lastActivity: r.messages.length ? r.messages[r.messages.length - 1].timestamp : 1700000000,
        lastMessage: r.messages.length ? r.messages[r.messages.length - 1] : null,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: `${state.roomsEtag}-${u.id}` });
      return res.end(JSON.stringify({ ocs: { data: list } }));
    }
    if (req.method === 'POST' && url.pathname === '/ocs/v2.php/apps/spreed/api/v4/room') {
      const p = JSON.parse(body || '{}');
      const token = 'room-' + (rooms.size + 1);
      const members = new Set([u.id]);
      if (p.invite && users[p.invite]) members.add(p.invite);
      rooms.set(token, { token, type: p.roomType || 2, displayName: p.roomName || p.invite || token, members, unread: {}, lastRead: {}, messages: [] });
      state.roomsEtag = `"rooms-v${Date.now()}"`;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ocs: { data: { token, type: p.roomType || 2, displayName: p.roomName || token } } }));
    }
    const chatMatch = /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/chat\/([^/]+)(\/read)?$/.exec(url.pathname);
    if (chatMatch) {
      const token = decodeURIComponent(chatMatch[1]);
      const room = rooms.get(token);
      if (!room || !room.members.has(u.id)) {
        res.writeHead(404);
        return res.end();
      }
      if (chatMatch[2] === '/read' && req.method === 'POST') {
        const p = JSON.parse(body || '{}');
        room.lastRead[u.id] = p.lastReadMessage;
        room.unread[u.id] = 0;
        state.readCalls.push({ userId: u.id, token, lastReadMessage: p.lastReadMessage });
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
          res.writeHead(304, { 'X-Chat-Last-Given': String(lastKnown || maxId), 'X-Chat-Last-Common-Read': '99' });
          return res.end();
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Chat-Last-Given': String(maxId), 'X-Chat-Last-Common-Read': '99' });
        return res.end(JSON.stringify({ ocs: { data: slice } }));
      }
      if (req.method === 'POST') {
        const p = JSON.parse(body || '{}');
        state.postedMessages += 1;
        const parent = p.replyTo ? room.messages.find(m => m.id === Number(p.replyTo)) : null;
        const msg = {
          id: ++nextMsgId,
          token,
          actorType: 'users',
          actorId: u.id,
          actorDisplayName: u.displayName,
          timestamp: 1700000400 + nextMsgId,
          messageType: 'comment',
          message: p.message || '',
          messageParameters: {},
          referenceId: p.referenceId || '',
          ...(parent ? { parent } : {}),
        };
        room.messages.push(msg);
        state.roomsEtag = `"rooms-v${nextMsgId}"`;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ocs: { data: msg } }));
      }
    }
    if (req.method === 'POST' && url.pathname === '/ocs/v2.php/apps/files_sharing/api/v1/shares') {
      const f = new URLSearchParams(body);
      const shareType = Number(f.get('shareType'));
      const sharePath = f.get('path');
      const shareWith = f.get('shareWith');
      state.shareCalls.push({ by: u.id, shareType, path: sharePath, shareWith, permissions: Number(f.get('permissions')) });
      if (shareType === 10 && rooms.has(shareWith)) {
        const src = files[u.id]?.get(sharePath);
        if (src) {
          rooms.get(shareWith).messages.push({
            id: ++nextMsgId,
            token: shareWith,
            actorType: 'users',
            actorId: u.id,
            actorDisplayName: u.displayName,
            timestamp: 1700000400 + nextMsgId,
            messageType: 'comment',
            message: '{file}',
            messageParameters: { file: { type: 'file', id: src.fileId, name: src.name, path: src.name, mimetype: src.mime, size: src.content.length } },
            referenceId: '',
          });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ocs: { data: { id: 777 } } }));
    }
    if (req.method === 'SEARCH' && url.pathname === '/remote.php/dav/') {
      if (state.disableSearch) { res.writeHead(405); return res.end(); }
      const m = /<d:literal>%([^<]+)%<\/d:literal>/i.exec(body);
      const needle = (m ? m[1] : '').toLowerCase();
      const map = files[u.id] || new Map();
      const entries = [...map.entries()].filter(([, f]) => f.name.toLowerCase().includes(needle)).map(([p, f]) => davEntryXml(u.id, p, f));
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${entries.join('')}</d:multistatus>`);
    }
    const davPrefix = `/remote.php/dav/files/${encodeURIComponent(u.id)}`;
    if (url.pathname.startsWith(davPrefix)) {
      const rel = decodeURIComponent(url.pathname.slice(davPrefix.length)) || '/';
      const map = files[u.id] || new Map();
      if (req.method === 'PROPFIND') {
        const depth = req.headers.depth || '1';
        if (rel === '/') {
          const entries = [davEntryXml(u.id, '/', { fileId: '1', name: '', isDir: true, mime: '', content: Buffer.alloc(0), etag: 'root' })];
          if (depth !== '0') for (const [p, f] of map.entries()) entries.push(davEntryXml(u.id, p, f));
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
          return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${entries.join('')}</d:multistatus>`);
        }
        const entry = map.get(rel);
        if (!entry) { res.writeHead(404); return res.end(); }
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${davEntryXml(u.id, rel, entry)}</d:multistatus>`);
      }
      if (req.method === 'GET') {
        const entry = map.get(rel);
        if (!entry || entry.isDir) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': entry.mime, 'Content-Length': entry.content.length });
        return res.end(entry.content);
      }
    }
    res.writeHead(404);
    res.end();
  });

  return {
    state,
    flows,
    pushExternalMessage(token, actorId, actorDisplayName, text) {
      const msg = {
        id: ++nextMsgId,
        token,
        actorType: 'users',
        actorId,
        actorDisplayName,
        timestamp: 1700000500 + nextMsgId,
        messageType: 'comment',
        message: text,
        messageParameters: {},
        referenceId: '',
      };
      rooms.get(token).messages.push(msg);
      return msg;
    },
    approveAllFlows(userId = 'alice') {
      for (const f of flows.values()) {
        f.approved = true;
        f.userId = userId;
      }
    },
    async start() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      state.baseUrl = `http://127.0.0.1:${server.address().port}`;
      return state.baseUrl;
    },
    async stop() {
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function createMockGoogle() {
  const codes = new Map();
  const state = {
    refreshCalls: 0,
    revokedTokens: [],
    lastQuery: '',
    mutationCalls: 0,
    mediaDownloadCalls: 0,
    baseUrl: '',
  };
  const tokens = { 'alice-access-v1': 'alice', 'alice-access-v2': 'alice', 'bob-access-v1': 'bob' };
  const profiles = {
    alice: { sub: 'g-alice-1', email: 'alice@gmail.example', name: 'Alice Google' },
    bob: { sub: 'g-bob-2', email: 'bob@gmail.example', name: 'Bob Google' },
  };
  const files = [
    {
      id: 'gfile_budget_2026',
      name: "Q4 Budget 'Final'.xlsx",
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size: '4096',
      modifiedTime: '2026-12-09T09:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/gfile_budget_2026/view',
      owners: [{ displayName: 'Alice Google', emailAddress: 'alice@gmail.example' }],
      allowedUsers: new Set(['alice']),
    },
    {
      id: 'gdoc_spec_2026',
      name: 'Architecture Spec',
      mimeType: 'application/vnd.google-apps.document',
      modifiedTime: '2026-12-09T10:00:00Z',
      webViewLink: 'https://docs.google.com/document/d/gdoc_spec_2026/edit',
      owners: [{ displayName: 'Alice Google', emailAddress: 'alice@gmail.example' }],
      allowedUsers: new Set(['alice']),
    },
  ];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, state.baseUrl);
    const body = await readBody(req);
    if (url.pathname.startsWith('/drive/') && req.method !== 'GET') {
      state.mutationCalls += 1;
      res.writeHead(403);
      return res.end();
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const f = new URLSearchParams(body);
      const gt = f.get('grant_type');
      if (gt === 'authorization_code') {
        const rec = codes.get(f.get('code'));
        if (!rec) { res.writeHead(400); return res.end(JSON.stringify({ error: 'invalid_grant' })); }
        const expected = crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url');
        if (expected !== rec.codeChallenge) { res.writeHead(400); return res.end(JSON.stringify({ error: 'invalid_grant' })); }
        codes.delete(f.get('code'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          access_token: `${rec.who}-access-v1`,
          refresh_token: `${rec.who}-refresh-secret`,
          expires_in: 3600,
          scope: 'openid email profile https://www.googleapis.com/auth/drive.readonly',
        }));
      }
      if (gt === 'refresh_token') {
        state.refreshCalls += 1;
        await new Promise(r => setTimeout(r, 25));
        if (f.get('refresh_token') === 'alice-refresh-secret') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ access_token: 'alice-access-v2', expires_in: 3600 }));
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid_grant' }));
      }
    }
    if (req.method === 'POST' && url.pathname === '/revoke') {
      state.revokedTokens.push(new URLSearchParams(body).get('token'));
      res.writeHead(200);
      return res.end();
    }
    const auth = String(req.headers.authorization || '');
    const who = auth.startsWith('Bearer ') ? tokens[auth.slice(7)] : null;
    if (!who) { res.writeHead(401); return res.end(); }
    if (req.method === 'GET' && url.pathname === '/userinfo') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(profiles[who]));
    }
    if (req.method === 'GET' && url.pathname === '/drive/v3/drives') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        drives: who === 'alice' ? [{ id: 'shared_drv_company', name: 'SmartTech Shared Drive' }] : [],
        nextPageToken: '',
      }));
    }
    if (req.method === 'GET' && url.pathname === '/drive/v3/files') {
      state.lastQuery = url.searchParams.get('q') || '';
      const visible = files.filter(f => f.allowedUsers.has(who)).map(({ allowedUsers, ...pub }) => pub);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ files: visible, nextPageToken: '' }));
    }
    const fm = /^\/drive\/v3\/files\/([^/]+)(\/export)?$/.exec(url.pathname);
    if (req.method === 'GET' && fm) {
      const found = files.find(f => f.id === decodeURIComponent(fm[1]));
      if (!found || !found.allowedUsers.has(who)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'not_found' }));
      }
      if (url.searchParams.get('alt') === 'media' || fm[2]) {
        state.mediaDownloadCalls++;
        const bytes = fm[2] ? Buffer.from('%PDF-1.4 fixture') : Buffer.from('PK\x03\x04spreadsheet fixture');
        res.writeHead(200, { 'Content-Type': fm[2] ? 'application/pdf' : found.mimeType, 'Content-Length': bytes.length });
        return res.end(bytes);
      }
      const { allowedUsers, ...pub } = found;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(pub));
    }
    res.writeHead(404);
    res.end();
  });

  return {
    state,
    registerCode(code, codeChallenge, who) {
      codes.set(code, { codeChallenge, who });
    },
    async start() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      state.baseUrl = `http://127.0.0.1:${server.address().port}`;
      return state.baseUrl;
    },
    async stop() {
      await new Promise(resolve => server.close(resolve));
    },
  };
}

class SessionClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookies = new Map();
    this.csrf = '';
  }

  async req(method, urlPath, body) {
    const headers = { 'X-Requested-With': 'fetch' };
    const ch = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    if (ch) headers.Cookie = ch;
    if (this.csrf && method !== 'GET') headers['X-CSRF-Token'] = this.csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(this.baseUrl + urlPath, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const [pair] = sc.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    if (this.cookies.has('csrf_token')) this.csrf = decodeURIComponent(this.cookies.get('csrf_token'));
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    if (json?.csrfToken) this.csrf = json.csrfToken;
    return { status: res.status, headers: res.headers, text, json };
  }
}

test('SSRF guard, traversal, XXE, read-only Drive scopes, and Talk-only share restriction', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-cfg-'));
  try {
    const prodCfg = { isTest: false, integrations: { allowLocalInTest: false } };
    for (const bad of [
      'http://cloud.example.com',
      'https://localhost',
      'https://127.0.0.1',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5',
      'https://172.16.10.2',
      'https://192.168.1.1',
      'https://[::1]',
      'https://[::ffff:127.0.0.1]',
      'https://metadata.google.internal',
      'https://intranet.local',
      'https://user:pass@cloud.example.com',
    ]) {
      assert.throws(() => validateIntegrationUrl(bad, prodCfg), /SSRF|HTTPS|Учётные данные|запрещены/, `Must reject ${bad}`);
    }
    const allowSet = new Set(['cloud.bebest.am']);
    assert.throws(() => validateIntegrationUrl('https://evil.example.com', prodCfg, { allowedHosts: allowSet }), /не разрешён/);
    assert.throws(() => normalizeNextcloudPath('/a/../secret'), /запрещён/);
    assert.throws(() => normalizeNextcloudPath('/bad\0name'), /Недопустимый/);
    assert.throws(
      () => parseDavMultistatus('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><d:multistatus/>', { baseUrl: 'https://cloud.bebest.am', davRootPath: '/remote.php/dav/files/alice' }),
      /XML/
    );

    // Nextcloud sharing strictly allows only shareType=10 (Talk conversation share); public & ACL-mutating types blocked
    for (const forbiddenType of [0, 1, 3, 4, 6]) {
      await assert.rejects(
        () => createNextcloudScopedShare({ baseUrl: 'https://cloud.bebest.am', loginName: 'alice', accessSecret: 'x' }, prodCfg, { filePath: '/a.pdf', shareType: forbiddenType, shareWith: 'room1' }),
        err => err.code === 'PUBLIC_SHARE_FORBIDDEN'
      );
    }

    // Default production config sets locked https://smartcloud.royalarm.uk and PM login lock
    const defProd = loadConfig(makeEnv(dir, {
      NODE_ENV: 'production',
      APP_URL: 'https://bebest.am',
      SMARTTECH_DATA_DIR: path.join(dir, 'prod-ext'),
    }));
    assert.equal(defProd.integrations.nextcloud.defaultBaseUrl, 'https://smartcloud.royalarm.uk');
    assert.equal(defProd.integrations.nextcloud.lockBaseUrl, true);
    assert.equal(defProd.integrations.nextcloud.lockLoginName, true);
    assert.ok(defProd.integrations.nextcloud.allowedHosts.has('smartcloud.royalarm.uk'));

    // Write scopes for Google Drive are strictly stripped/rejected in config loader
    const cfg = loadConfig(makeEnv(dir, {
      GOOGLE_DRIVE_SCOPES: 'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/drive.file',
    }));
    assert.ok(cfg.integrations.google.scopes.includes('https://www.googleapis.com/auth/drive.readonly'));
    assert.ok(!cfg.integrations.google.scopes.includes('https://www.googleapis.com/auth/drive'));
    assert.ok(!cfg.integrations.google.scopes.includes('https://www.googleapis.com/auth/drive.file'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Exclusive Nextcloud Talk, Nextcloud Files, and read-only Google Drive integration', async () => {
  upstreamBreakers.clear();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-integ-'));
  const mysql = createTestMysqlDb('integ');
  const nc = createMockNextcloud();
  const gd = createMockGoogle();
  const ncUrl = await nc.start();
  const gdUrl = await gd.start();

  const app = createApp(makeEnv(dir, {
    ...mysql.env,
    SMARTTECH_TEST_ALLOW_LOCAL_INTEGRATIONS: '1',
    NEXTCLOUD_BASE_URL: ncUrl,
    GOOGLE_CLIENT_ID: 'test-google-client-id',
    GOOGLE_CLIENT_SECRET: 'test-google-client-secret-never-leak',
    GOOGLE_API_KEY: 'test-google-picker-api-key',
    GOOGLE_APP_ID: '1234567890',
    GOOGLE_OAUTH_AUTH_URL: `${gdUrl}/oauth/auth`,
    GOOGLE_OAUTH_TOKEN_URL: `${gdUrl}/token`,
    GOOGLE_OAUTH_REVOKE_URL: `${gdUrl}/revoke`,
    GOOGLE_OAUTH_USERINFO_URL: `${gdUrl}/userinfo`,
    GOOGLE_DRIVE_API_BASE_URL: gdUrl,
  }), { skipMigrationBackup: true });

  const addr = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 0. Zero separate local chat tables created; existing comments table preserved intact in MySQL
    const chatTables = app.db.all(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name LIKE 'chat_%'"
    );
    assert.equal(chatTables.length, 0, 'SmartTech PM must not create a separate chat database');
    assert.ok(
      app.db.get("SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'comments'"),
      'historical task comments table remains intact'
    );

    const admin = new SessionClient(base);
    assert.equal((await admin.req('POST', '/api/v1/login', { email: 'admin@test.local', password: 'AdminPassword!2026' })).status, 200);
    const stRes = await admin.req('GET', '/api/v1/integrations');
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.config.nextcloudLockedUrl, true);
    assert.equal(stRes.json.config.nextcloudLockedLogin, true);
    assert.equal(stRes.json.config.nextcloudLoginName, 'admin@test.local');
    assert.equal(stRes.json.config.googleReadOnly, true);
    assert.ok(stRes.headers.get('content-security-policy').includes('https://apis.google.com'));
    assert.ok(stRes.headers.get('content-security-policy').includes('https://drive.google.com'));
    assert.ok(!stRes.text.includes('test-google-client-secret-never-leak'));

    // Removed local chat endpoints do not exist (exclusive Nextcloud Talk backend)
    assert.equal((await admin.req('GET', '/api/v1/chat/conversations')).status, 404);
    assert.equal((await admin.req('POST', '/api/v1/chat/conversations', { kind: 'group', title: 'Local' })).status, 404);

    // Seed a historical project, task & comment to prove existing PM discussions stay intact
    const pRes = await admin.req('POST', '/api/v1/projects', { name: 'Core PM', client: 'Internal', status: 'active' });
    const tRes = await admin.req('POST', '/api/v1/tasks', { projectId: pRes.json.id, title: 'Keep history', status: 'todo' });
    assert.equal((await admin.req('POST', `/api/v1/tasks/${tRes.json.id}/comments`, { body: 'Legacy task note' })).status, 200);

    const mkUser = async (name, email) => {
      const r = await admin.req('POST', '/api/v1/users', { name, email, title: 'Engineer', access: 'employee' });
      assert.equal(r.status, 200, r.text);
      setTestUserPassword(app.db, r.json.id, 'EmpPassword!2026');
      const c = new SessionClient(base);
      assert.equal((await c.req('POST', '/api/v1/login', { email, password: 'EmpPassword!2026' })).status, 200);
      return { id: r.json.id, client: c };
    };
    const alice = await mkUser('Alice PM', 'alice@test.local');
    const bob = await mkUser('Bob PM', 'bob@test.local');

    // Disconnected user gets connect prompt state and cannot send chat locally
    const discRooms = await alice.client.req('GET', '/api/v1/chat/talk/rooms');
    assert.equal(discRooms.status, 200);
    assert.equal(discRooms.json.connected, false);
    assert.equal(discRooms.json.code, 'INTEGRATION_NOT_CONNECTED');
    assert.deepEqual(discRooms.json.rooms, []);
    assert.equal((await alice.client.req('POST', '/api/v1/chat/talk/room-eng/messages', { body: 'hi' })).status, 409);

    // Locked URL and locked PM login cannot be bypassed by client tampering
    const lockedUrlStart = await alice.client.req('POST', '/api/v1/integrations/nextcloud/login/start', { baseUrl: 'https://evil.example.com' });
    assert.equal(lockedUrlStart.status, 403);
    assert.equal(lockedUrlStart.json.code, 'NEXTCLOUD_URL_LOCKED');

    // 1. Alice connects Nextcloud via official Login Flow v2 (default locked server when baseUrl omitted)
    const started = await alice.client.req('POST', '/api/v1/integrations/nextcloud/login/start', {});
    assert.equal(started.status, 200, started.text);
    assert.equal((await bob.client.req('POST', '/api/v1/integrations/nextcloud/login/poll', { flowId: started.json.flowId })).status, 404);
    assert.equal((await alice.client.req('POST', '/api/v1/integrations/nextcloud/login/poll', { flowId: started.json.flowId })).json.status, 'pending');
    // Mismatched Login Flow v2 user cannot bind Alice's PM account to Bob's Nextcloud account
    const bobFlowStart = await bob.client.req('POST', '/api/v1/integrations/nextcloud/login/start', { baseUrl: ncUrl });
    nc.approveAllFlows();
    const bobMismatch = await bob.client.req('POST', '/api/v1/integrations/nextcloud/login/poll', { flowId: bobFlowStart.json.flowId });
    assert.equal(bobMismatch.status, 403);
    assert.equal(bobMismatch.json.code, 'NEXTCLOUD_LOGIN_MISMATCH');

    const doneNc = await alice.client.req('POST', '/api/v1/integrations/nextcloud/login/poll', { flowId: started.json.flowId });
    assert.equal(doneNc.status, 200);
    assert.equal(doneNc.json.status, 'connected');
    assert.equal(doneNc.json.integration.capabilities.talkRoomApiVersion, 'v4');
    assert.ok(!doneNc.text.includes('nc-app-alice-secret-password'));

    // Encrypted at rest with per-user AAD (copying ciphertext to Bob fails decryption)
    const rawNc = app.db.get("SELECT access_secret_enc FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", alice.id);
    assert.ok(rawNc.access_secret_enc.startsWith('enc:v1:'));
    app.db.run(
      "INSERT INTO user_integrations (user_id, provider, base_url, auth_type, account_id, login_name, access_secret_enc, status) VALUES (?, 'nextcloud', ?, 'login_flow_v2', 'alice', 'alice', ?, 'connected')",
      bob.id, ncUrl, rawNc.access_secret_enc
    );
    assert.equal((await bob.client.req('GET', '/api/v1/integrations/nextcloud/files')).status, 409);
    app.db.run("DELETE FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", bob.id);

    // Manual Nextcloud password login endpoint is permanently removed; only official Login Flow v2 is supported
    assert.equal(stRes.json.config.nextcloudAllowAppPassword, false);
    const removedAppPw = await bob.client.req('POST', '/api/v1/integrations/nextcloud/app-password', {
      appPassword: 'nc-app-bob-secret-password',
    });
    assert.equal(removedAppPw.status, 404);

    // Super Admin can preconfigure a Nextcloud password for an employee.
    // The password is validated immediately, encrypted at rest and never returned.
    const preconfigured = await admin.req('PUT', `/api/v1/admin/integrations/nextcloud/users/${bob.id}`, {
      password: 'nc-app-bob-secret-password',
    });
    assert.equal(preconfigured.status, 200, preconfigured.text);
    assert.equal(preconfigured.json.ok, true);
    assert.equal(preconfigured.json.integration.authType, 'admin_preconfigured');
    assert.equal(preconfigured.json.integration.connected, true);
    assert.equal(preconfigured.text.includes('nc-app-bob-secret-password'), false);

    const preconfiguredStatus = await admin.req('GET', `/api/v1/admin/integrations/nextcloud/users/${bob.id}`);
    assert.equal(preconfiguredStatus.status, 200);
    assert.equal(preconfiguredStatus.json.configured, true);
    assert.equal(preconfiguredStatus.json.connected, true);
    assert.equal(preconfiguredStatus.json.authType, 'admin_preconfigured');
    assert.equal(preconfiguredStatus.text.includes('nc-app-bob-secret-password'), false);

    const bobPreconfigured = await bob.client.req('GET', '/api/v1/integrations');
    assert.equal(bobPreconfigured.status, 200);
    assert.equal(bobPreconfigured.json.nextcloud.connected, true);
    assert.equal(bobPreconfigured.json.nextcloud.authType, 'admin_preconfigured');

    const employeeDenied = await bob.client.req('PUT', `/api/v1/admin/integrations/nextcloud/users/${alice.id}`, {
      password: 'nc-app-alice-secret-password',
    });
    assert.equal(employeeDenied.status, 403);
    assert.equal((await bob.client.req('GET', `/api/v1/admin/integrations/nextcloud/users/${alice.id}`)).status, 403);

    const rawBobNc = app.db.get(
      "SELECT access_secret_enc FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'",
      bob.id
    );
    assert.ok(rawBobNc.access_secret_enc.startsWith('enc:v1:'));
    assert.equal(rawBobNc.access_secret_enc.includes('nc-app-bob-secret-password'), false);

    // Disconnecting a Super Admin-preconfigured account must not revoke the employee's Nextcloud password.
    assert.equal((await bob.client.req('DELETE', '/api/v1/integrations/nextcloud')).status, 200);
    assert.equal(nc.state.revokedUsers.includes('bob'), false);

    // Bob connects independently via official Nextcloud Login Flow v2; admin stays disconnected
    const bobFlow2 = await bob.client.req('POST', '/api/v1/integrations/nextcloud/login/start', {});
    assert.equal(bobFlow2.status, 200, bobFlow2.text);
    nc.approveAllFlows('bob');
    const bobDone = await bob.client.req('POST', '/api/v1/integrations/nextcloud/login/poll', { flowId: bobFlow2.json.flowId });
    assert.equal(bobDone.status, 200, bobDone.text);
    assert.equal(bobDone.json.status, 'connected');
    assert.equal((await admin.req('GET', '/api/v1/integrations')).json.nextcloud.connected, false);
    assert.equal((await bob.client.req('GET', '/api/v1/chat/talk/room-alice-only/messages')).status, 404);

    // 2. Exclusive Nextcloud Talk: rooms, ETag 304, pagination, reply, dedup, incremental sync, read marker, room creation
    const rooms1 = await alice.client.req('GET', '/api/v1/chat/talk/rooms');
    assert.equal(rooms1.status, 200);
    assert.equal(rooms1.json.connected, true);
    assert.equal(rooms1.json.available, true);
    assert.equal(rooms1.json.rooms.length, 2);
    assert.equal(rooms1.json.colleagues.length, 1);
    const roomsForced = await alice.client.req('GET', '/api/v1/chat/talk/rooms?force=1');
    assert.equal(roomsForced.json.rooms.length, 2);
    assert.equal(nc.state.room304Hits, 1, 'forced room refresh leverages upstream ETag 304');

    const pageInit = await alice.client.req('GET', '/api/v1/chat/talk/room-eng/messages?limit=2');
    assert.deepEqual(pageInit.json.messages.map(m => m.id), [99, 100]);
    assert.equal(pageInit.json.hasMore, true);
    assert.equal(pageInit.json.messages[1].senderName, 'Carol External');
    assert.equal(pageInit.json.messages[1].attachments[0].fileName, 'SecretPlan.pdf');

    const pageOlder = await alice.client.req('GET', '/api/v1/chat/talk/room-eng/messages?limit=2&beforeId=99');
    assert.deepEqual(pageOlder.json.messages.map(m => m.id), [98]);

    const s1 = await alice.client.req('POST', '/api/v1/chat/talk/room-eng/messages', { body: 'Looks great!', replyToId: 100, clientRef: 'retry-1' });
    const s2 = await alice.client.req('POST', '/api/v1/chat/talk/room-eng/messages', { body: 'Looks great!', replyToId: 100, clientRef: 'retry-1' });
    assert.equal(s1.status, 201);
    assert.equal(s2.json.deduplicated, true);
    assert.equal(nc.state.postedMessages, 1);
    assert.equal(s1.json.message.replyTo.id, '100');

    const ext = nc.pushExternalMessage('room-eng', 'carol', 'Carol External', 'Message from Talk app');
    const delta = await alice.client.req('GET', `/api/v1/chat/talk/room-eng/messages?sinceId=${s1.json.message.id}`);
    assert.equal(delta.json.messages.length, 1);
    assert.equal(delta.json.messages[0].id, ext.id);
    assert.equal(delta.json.messages[0].senderName, 'Carol External');

    assert.equal((await alice.client.req('POST', '/api/v1/chat/talk/room-eng/read', { lastReadMessage: ext.id })).status, 200);
    assert.equal(nc.state.readCalls.at(-1).lastReadMessage, ext.id);
    assert.equal((await alice.client.req('POST', '/api/v1/chat/talk/rooms', { roomType: 2, roomName: 'Launch Ops' })).status, 201);

    // 3. Nextcloud Files: browse, WebDAV SEARCH + fallback, preview XSS lock, zero disk duplication, Talk shareType=10
    const ncList = await alice.client.req('GET', '/api/v1/integrations/nextcloud/files?path=/');
    assert.ok(ncList.json.items.some(i => i.name === 'SecretPlan.pdf'));
    assert.equal((await alice.client.req('GET', '/api/v1/integrations/nextcloud/files?path=/&q=Secret')).json.searchMode, 'webdav_search');
    nc.state.disableSearch = true;
    const ncFallback = await alice.client.req('GET', '/api/v1/integrations/nextcloud/files?path=/&q=diagram&force=1');
    assert.equal(ncFallback.json.searchMode, 'folder_filter');
    assert.equal(ncFallback.json.items[0].name, 'diagram.png');
    nc.state.disableSearch = false;

    const htmlPrev = await alice.client.req('GET', '/api/v1/integrations/nextcloud/files/content?path=/unsafe.html&mode=preview');
    assert.ok(htmlPrev.headers.get('content-disposition').startsWith('attachment;'));
    assert.equal(htmlPrev.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    const pngPrev = await alice.client.req('GET', '/api/v1/integrations/nextcloud/files/content?path=/diagram.png&mode=preview');
    assert.ok(pngPrev.headers.get('content-disposition').startsWith('inline;'));
    const pdfPrev = await alice.client.req('GET', '/api/v1/integrations/nextcloud/files/content?path=/SecretPlan.pdf&mode=preview');
    assert.ok(pdfPrev.headers.get('content-disposition').startsWith('inline;'));
    assert.equal(pdfPrev.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'self'");
    assert.equal(pdfPrev.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(fs.existsSync(path.join(dir, 'uploads')), false);

    // Bob cannot read Alice's Nextcloud file via SmartTech PM
    assert.equal((await bob.client.req('GET', '/api/v1/integrations/nextcloud/files/content?path=/SecretPlan.pdf')).status, 404);

    // Sharing Nextcloud file into Talk uses strictly shareType=10
    assert.equal((await alice.client.req('POST', '/api/v1/chat/talk/room-eng/messages', {
      body: 'Spec attached',
      attachment: { provider: 'nextcloud', path: '/SecretPlan.pdf' },
    })).status, 201);
    assert.deepEqual(nc.state.shareCalls.map(c => c.shareType), [10]);

    // 4. Google Drive (strictly read-only): OAuth 2.0 + PKCE, CSRF & replay defense, single-flight refresh, preview URLs, link share to Talk
    const gStart = await alice.client.req('POST', '/api/v1/integrations/google/start', {});
    const gAuthUrl = new URL(gStart.json.authUrl);
    assert.equal(gAuthUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(gAuthUrl.searchParams.get('scope').includes('drive.readonly'));
    const gState = gAuthUrl.searchParams.get('state');
    gd.registerCode('code-alice-1', gAuthUrl.searchParams.get('code_challenge'), 'alice');

    // Cross-account callback rejected & replay rejected
    assert.ok((await bob.client.req('GET', `/api/v1/integrations/google/callback?code=code-alice-1&state=${encodeURIComponent(gState)}`)).headers.get('location').includes('reason=invalid_state'));
    assert.ok((await alice.client.req('GET', `/api/v1/integrations/google/callback?code=code-alice-1&state=${encodeURIComponent(gState)}`)).headers.get('location').includes('status=connected'));
    assert.ok((await alice.client.req('GET', `/api/v1/integrations/google/callback?code=code-alice-1&state=${encodeURIComponent(gState)}`)).headers.get('location').includes('reason=invalid_state'));

    // Bob connects his own Google account
    const bgStart = await bob.client.req('POST', '/api/v1/integrations/google/start', {});
    const bgUrl = new URL(bgStart.json.authUrl);
    gd.registerCode('code-bob-1', bgUrl.searchParams.get('code_challenge'), 'bob');
    assert.ok((await bob.client.req('GET', `/api/v1/integrations/google/callback?code=code-bob-1&state=${encodeURIComponent(bgUrl.searchParams.get('state'))}`)).headers.get('location').includes('status=connected'));

    // Single-flight refresh & query escaping & previewUrl mapping
    app.db.run("UPDATE user_integrations SET token_expires_at = '2020-01-01 00:00:00' WHERE user_id = ? AND provider = 'google_drive'", alice.id);
    const [gf1, gf2] = await Promise.all([
      alice.client.req('GET', '/api/v1/integrations/google/files?q=Budget%27s'),
      alice.client.req('GET', '/api/v1/integrations/google/files?q=Budget%27s&force=1'),
    ]);
    assert.equal(gf1.status, 200);
    assert.equal(gf2.status, 200);
    assert.equal(gd.state.refreshCalls, 1);
    assert.ok(gd.state.lastQuery.includes("Budget\\'s"));
    assert.equal(gf1.json.items[0].previewUrl, 'https://drive.google.com/file/d/gfile_budget_2026/preview');
    assert.equal(gf1.json.items[1].previewUrl, 'https://docs.google.com/document/d/gdoc_spec_2026/preview');
    assert.equal(gf1.json.items[0].readOnly, true);

    // No server-side Google file download/copy endpoint
    assert.equal((await alice.client.req('GET', '/api/v1/integrations/google/files/gfile_budget_2026/download')).status, 404);

    // Picker token contains short-lived access token only
    const pkTok = await alice.client.req('POST', '/api/v1/integrations/google/picker-token', {});
    assert.equal(pkTok.json.accessToken, 'alice-access-v2');
    assert.equal(pkTok.json.refreshToken, undefined);
    assert.ok(!pkTok.text.includes('refresh-secret') && !pkTok.text.includes('client-secret'));

    // Alice can share her existing Google Drive link into Talk; Bob cannot share Alice's unauthorized fileId
    const gdShare = await alice.client.req('POST', '/api/v1/chat/talk/room-eng/messages', {
      body: 'Please review budget',
      attachment: { provider: 'google_drive', fileId: 'gfile_budget_2026' },
    });
    assert.equal(gdShare.status, 201);
    assert.ok(gdShare.json.message.body.includes('https://drive.google.com/file/d/gfile_budget_2026/view'));
    assert.equal((await bob.client.req('POST', '/api/v1/chat/talk/room-eng/messages', {
      body: 'Attempt unauthorized ref',
      attachment: { provider: 'google_drive', fileId: 'gfile_budget_2026' },
    })).status, 404);
    assert.equal(gd.state.mutationCalls, 0, 'zero Google Drive write/permission mutations allowed');
    assert.equal(gd.state.mediaDownloadCalls, 0, 'zero server-side Google Drive media copying allowed');

    // 4b. Central Super Admin Google OAuth/Picker config (persisted encrypted in MySQL), Shared Drives & stored attachments
    assert.equal((await alice.client.req('GET', '/api/v1/admin/integrations/google/config')).status, 403);
    const gAdminCfg = await admin.req('GET', '/api/v1/admin/integrations/google/config');
    assert.equal(gAdminCfg.status, 200);
    assert.equal(gAdminCfg.json.configured, true);
    assert.ok(!gAdminCfg.text.includes('test-google-client-secret-never-leak'));
    const gSavedCfg = await admin.req('PUT', '/api/v1/admin/integrations/google/config', {
      clientId: 'test-google-client-id',
      apiKey: 'test-google-picker-api-key',
      appId: '123456789012',
    });
    assert.equal(gSavedCfg.status, 200, gSavedCfg.text);
    assert.equal(gSavedCfg.json.configured, true);
    assert.equal(gSavedCfg.json.pickerEnabled, true);
    const rawSysGoogle = app.db.get('SELECT google_client_id, google_client_secret_enc FROM system_settings WHERE id = 1');
    assert.equal(rawSysGoogle.google_client_id, 'test-google-client-id');
    assert.ok(String(rawSysGoogle.google_client_secret_enc || '').startsWith('enc:v1:'));

    const sharedDrives = await alice.client.req('GET', '/api/v1/integrations/google/drives');
    assert.equal(sharedDrives.status, 200);
    assert.equal(sharedDrives.json.drives.length, 1);
    assert.equal(sharedDrives.json.drives[0].id, 'shared_drv_company');

    // Attach Google Drive references to project, task, comment, and company documents (RBAC enforced, internal copies)
    app.db.run("INSERT IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", pRes.json.id, alice.id);
    const attProj = await alice.client.req('POST', '/api/v1/integrations/google/attachments', {
      fileId: 'gfile_budget_2026',
      targetType: 'project',
      projectId: pRes.json.id,
    });
    assert.equal(attProj.status, 200, attProj.text);
    assert.equal(attProj.json.attachment.webUrl, 'https://drive.google.com/file/d/gfile_budget_2026/view');
    const attTask = await alice.client.req('POST', '/api/v1/integrations/google/attachments', {
      fileId: 'gdoc_spec_2026',
      targetType: 'task',
      taskId: tRes.json.id,
    });
    assert.equal(attTask.status, 200, attTask.text);
    const cRes = await alice.client.req('POST', `/api/v1/tasks/${tRes.json.id}/comments`, { body: 'With Drive spec' });
    assert.equal(cRes.status, 200);
    const attComment = await alice.client.req('POST', '/api/v1/integrations/google/attachments', {
      fileId: 'gdoc_spec_2026',
      targetType: 'comment',
      commentId: cRes.json.id,
    });
    assert.equal(attComment.status, 200, attComment.text);
    const commentsWithDrive = await alice.client.req('GET', `/api/v1/tasks/${tRes.json.id}/comments`);
    assert.equal(commentsWithDrive.status, 200);
    assert.equal(commentsWithDrive.json.find(c => c.id === cRes.json.id).attachments[0].fileId, 'gdoc_spec_2026');
    const attDoc = await alice.client.req('POST', '/api/v1/integrations/google/attachments', {
      fileId: 'gfile_budget_2026',
      targetType: 'document',
      docScope: 'company',
    });
    assert.equal(attDoc.status, 200, attDoc.text);
    // Bob cannot read Alice's non-member project attachments or delete Alice's attachment
    assert.equal((await bob.client.req('GET', `/api/v1/integrations/google/attachments?targetType=project&projectId=${pRes.json.id}`)).json.attachments.length, 0);
    assert.equal((await bob.client.req('DELETE', `/api/v1/integrations/google/attachments/${attProj.json.attachment.id}`)).status, 403);
    assert.equal((await alice.client.req('DELETE', `/api/v1/integrations/google/attachments/${attDoc.json.attachment.id}`)).status, 200);
    assert.equal(gd.state.mutationCalls, 0);
    assert.equal(gd.state.mediaDownloadCalls, 4);
    const local = await alice.client.req('GET', attTask.json.attachment.internalDownloadUrl);
    assert.equal(local.status, 200);
    assert.equal(local.text, '%PDF-1.4 fixture');
    assert.equal((await bob.client.req('GET', attProj.json.attachment.internalDownloadUrl)).status, 403);
    const ncCopy = await alice.client.req('POST', '/api/v1/integrations/nextcloud/attachments', {
      path: '/SecretPlan.pdf', targetType: 'task', taskId: tRes.json.id,
    });
    assert.equal(ncCopy.status, 200, ncCopy.text);
    assert.equal((await alice.client.req('GET', ncCopy.json.attachment.internalDownloadUrl)).text, '%PDF-1.4 alice-secret');
    const repeated = await alice.client.req('POST', '/api/v1/integrations/nextcloud/attachments', {
      path: '/SecretPlan.pdf', targetType: 'task', taskId: tRes.json.id,
    });
    assert.equal(repeated.json.attachment.internalFileId, ncCopy.json.attachment.internalFileId);
    const finished = await admin.req('PUT', '/api/v1/tasks/' + tRes.json.id, { status: 'done' });
    assert.equal(finished.status, 200, finished.text);
    const cloned = await admin.req('POST', '/api/v1/tasks/' + tRes.json.id + '/duplicate', {
      title: 'Edited copy', assigneeId: alice.id, checklist: ['Fresh item'],
    });
    assert.equal(cloned.status, 200, cloned.text);
    assert.notEqual(cloned.json.id, tRes.json.id);
    assert.equal(cloned.json.title, 'Edited copy');
    assert.equal(cloned.json.assigneeId, alice.id);
    assert.equal(cloned.json.status, 'todo');
    assert.equal(cloned.json.approvalStage, 'none');
    assert.equal(cloned.json.checklistDone, 0);
    assert.equal(app.db.get('SELECT status FROM tasks WHERE id=?', tRes.json.id).status, 'done');
    const clonedAtt = await admin.req('GET', '/api/v1/tasks/' + cloned.json.id + '/attachments');
    assert.equal(clonedAtt.json.nextcloud[0].internalFileId, ncCopy.json.attachment.internalFileId);
    assert.equal(clonedAtt.json.googleDrive[0].internalFileId, attTask.json.attachment.internalFileId);

    // 5. Zero idle background polling & Nextcloud outage does not interrupt main SmartTech PM app
    const beforeIdle = nc.state.requests;
    await new Promise(r => setTimeout(r, 150));
    assert.equal(nc.state.requests, beforeIdle);

    nc.state.down = true;
    const outRooms = await alice.client.req('GET', '/api/v1/chat/talk/rooms?force=1');
    assert.equal(outRooms.status, 200);
    assert.equal(outRooms.json.connected, true);
    assert.equal(outRooms.json.available, false);
    // Main app state and historical task comments stay completely operational
    assert.equal((await admin.req('GET', '/api/v1/state')).status, 200);
    const comments = await admin.req('GET', `/api/v1/tasks/${tRes.json.id}/comments`);
    assert.equal(comments.status, 200);
    assert.equal(comments.json[0].body, 'Legacy task note');

    // Disconnect revokes upstream tokens and clears encrypted rows
    nc.state.down = false;
    upstreamBreakers.clear();
    assert.equal((await alice.client.req('DELETE', '/api/v1/integrations/nextcloud')).status, 200);
    assert.ok(nc.state.revokedUsers.includes('alice'));
    assert.equal((await alice.client.req('DELETE', '/api/v1/integrations/google')).status, 200);
    assert.ok(gd.state.revokedTokens.includes('alice-refresh-secret'));
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM user_integrations WHERE user_id = ?', alice.id).n, 0);
  } finally {
    upstreamBreakers.clear();
    await app.stop();
    mysql.drop();
    await nc.stop();
    await gd.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
