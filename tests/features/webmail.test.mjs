import '../helpers/isolated-env.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { once } from 'node:events';
import test from 'node:test';

import { makeSelfSignedCert } from '../helpers/tls-fixture.mjs';
import { startFakeSmtp } from '../helpers/smtp-fake.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';
import { validateDataKeyAgainstEncryptedStore, inspectEncryptedRecords } from '../../src/auth/key-validation.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { createRequestHandler } from '../../src/core/http.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { runMigrations } from '../../src/db/migrate.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import { verifySmtpConnection, sendMailWithSmtp } from '../../src/mail/mail.mjs';
import { decodeModifiedUtf7, encodeModifiedUtf7, deduplicateImapMailboxes } from '../../src/webmail/webmail-imap.mjs';
import { parseMimeMessage, sanitizeEmailHtml } from '../../src/webmail/webmail-mime.mjs';
import { assertAllowedMailHost } from '../../src/webmail/webmail-store.mjs';

function makeTinyPng() {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = buf => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.from([0, 20, 130, 210]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Minimal RFC 3501/9051 IMAPS mock server for testing pure-TLS IMAP logic. */
async function startFakeImaps({ cert, key, validUsers, initialMailboxes }) {
  const sockets = new Set();
  const mailboxes = new Map();
  for (const [name, list] of Object.entries(initialMailboxes || {})) {
    mailboxes.set(name, list.map(item => ({ ...item, flags: new Set(item.flags || []) })));
  }

  function unquoteImap(token) {
    const s = String(token || '').trim();
    if (s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/\\(.)/g, '$1');
    return s;
  }

  const server = tls.createServer({ key, cert }, socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});

    let rawBuf = Buffer.alloc(0);
    let authedUser = '';
    let selectedBox = 'INBOX';
    let appendPending = null; // { tag, mailbox, flags, expectedBytes, chunks, collected }

    const writeStr = s => socket.write(s);
    writeStr('* OK SmartTech Fake IMAPS ready\r\n');

    const handleCommand = line => {
      const m = /^(\S+)\s+(.+)$/.exec(line);
      if (!m) {
        writeStr('* BAD Syntax\r\n');
        return;
      }
      const tag = m[1];
      const rest = m[2].trim();
      const upper = rest.toUpperCase();

      if (upper === 'CAPABILITY') {
        writeStr('* CAPABILITY IMAP4rev1 AUTH=PLAIN MOVE UIDPLUS\r\n');
        writeStr(`${tag} OK CAPABILITY completed\r\n`);
        return;
      }
      if (upper.startsWith('LOGIN ')) {
        const args = rest.slice(6).match(/"(?:\\.|[^"])*"|\S+/g) || [];
        const user = unquoteImap(args[0] || '').toLowerCase();
        const pass = unquoteImap(args[1] || '');
        if (validUsers[user] && validUsers[user] === pass) {
          authedUser = user;
          writeStr(`${tag} OK LOGIN completed\r\n`);
        } else {
          writeStr(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
        }
        return;
      }
      if (upper === 'LOGOUT') {
        writeStr('* BYE Logging out\r\n');
        writeStr(`${tag} OK LOGOUT completed\r\n`);
        socket.end();
        return;
      }
      if (!authedUser) {
        writeStr(`${tag} NO Authenticate first\r\n`);
        return;
      }
      if (upper.startsWith('LIST ')) {
        for (const name of mailboxes.keys()) {
          writeStr(`* LIST () "/" "${name}"\r\n`);
        }
        writeStr(`${tag} OK LIST completed\r\n`);
        return;
      }
      if (upper.startsWith('STATUS ')) {
        const args = rest.slice(7).match(/"(?:\\.|[^"])*"|\S+/g) || [];
        const box = unquoteImap(args[0] || 'INBOX');
        const list = mailboxes.get(box) || [];
        const unseen = list.filter(x => !x.flags.has('\\Seen')).length;
        const uidNext = list.reduce((mx, x) => Math.max(mx, Number(x.uid || 0)), 0) + 1;
        writeStr(`* STATUS "${box}" (MESSAGES ${list.length} UNSEEN ${unseen} UIDNEXT ${uidNext})\r\n`);
        writeStr(`${tag} OK STATUS completed\r\n`);
        return;
      }
      if (upper.startsWith('SELECT ') || upper.startsWith('EXAMINE ')) {
        const arg = rest.replace(/^(SELECT|EXAMINE)\s+/i, '').trim();
        selectedBox = unquoteImap(arg) || 'INBOX';
        const list = mailboxes.get(selectedBox) || [];
        writeStr(`* ${list.length} EXISTS\r\n`);
        writeStr(`* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n`);
        writeStr(`${tag} OK [READ-WRITE] SELECT completed\r\n`);
        return;
      }
      if (upper.startsWith('UID SEARCH ')) {
        let list = mailboxes.get(selectedBox) || [];
        if (/\bUNSEEN\b/.test(upper)) list = list.filter(x => !x.flags.has('\\Seen'));
        const uidRangeM = /\bUID\s+(\d+):(\*|\d+)\b/i.exec(rest);
        if (uidRangeM) {
          const minUid = Number(uidRangeM[1]);
          const maxUid = uidRangeM[2] === '*' ? Infinity : Number(uidRangeM[2]);
          list = list.filter(x => Number(x.uid) >= minUid && Number(x.uid) <= maxUid);
        }
        const qMatch = /"((?:\\.|[^"])*)"/i.exec(rest);
        const needle = qMatch ? qMatch[1].toLowerCase() : '';
        const uids = list
          .filter(x => !needle || x.raw.toString('utf8').toLowerCase().includes(needle))
          .map(x => x.uid);
        writeStr(`* SEARCH${uids.length ? ' ' + uids.join(' ') : ''}\r\n`);
        writeStr(`${tag} OK UID SEARCH completed\r\n`);
        return;
      }
      if (upper.startsWith('UID FETCH ')) {
        const bodyMatch = /^UID FETCH\s+(\S+)\s+\((.+)\)$/i.exec(rest);
        if (!bodyMatch) {
          writeStr(`${tag} BAD Bad UID FETCH\r\n`);
          return;
        }
        const seqSpec = bodyMatch[1];
        const attrs = bodyMatch[2].toUpperCase();
        const wanted = new Set(seqSpec.split(',').map(Number).filter(Boolean));
        const list = (mailboxes.get(selectedBox) || []).filter(x => wanted.has(x.uid));
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          if (attrs.includes('BODY[]') && !attrs.includes('BODY.PEEK')) {
            item.flags.add('\\Seen');
          }
          const flagsStr = [...item.flags].join(' ');
          if (attrs.includes('BODY.PEEK[HEADER.FIELDS')) {
            const rawStr = item.raw.toString('utf8');
            const hdrEnd = rawStr.indexOf('\r\n\r\n');
            const hdrBuf = Buffer.from((hdrEnd >= 0 ? rawStr.slice(0, hdrEnd + 2) : rawStr) + '\r\n', 'utf8');
            writeStr(`* ${i + 1} FETCH (UID ${item.uid} FLAGS (${flagsStr}) RFC822.SIZE ${item.raw.length} INTERNALDATE "${item.date}" BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID)] {${hdrBuf.length}}\r\n`);
            socket.write(hdrBuf);
            writeStr(`)\r\n`);
          } else {
            writeStr(`* ${i + 1} FETCH (UID ${item.uid} FLAGS (${flagsStr}) INTERNALDATE "${item.date}" BODY[] {${item.raw.length}}\r\n`);
            socket.write(item.raw);
            writeStr(`)\r\n`);
          }
        }
        writeStr(`${tag} OK UID FETCH completed\r\n`);
        return;
      }
      if (upper.startsWith('UID STORE ')) {
        const sm = /^UID STORE\s+(\d+)\s+([+-]FLAGS(?:\.SILENT)?)\s+\(([^)]*)\)/i.exec(rest);
        if (sm) {
          const uid = Number(sm[1]);
          const op = sm[2].startsWith('-') ? '-' : '+';
          const fl = sm[3].split(/\s+/).filter(Boolean);
          const item = (mailboxes.get(selectedBox) || []).find(x => x.uid === uid);
          if (item) {
            for (const f of fl) {
              if (op === '+') item.flags.add(f);
              else item.flags.delete(f);
            }
          }
        }
        writeStr(`${tag} OK UID STORE completed\r\n`);
        return;
      }
      if (upper.startsWith('UID MOVE ') || upper.startsWith('UID COPY ')) {
        const cm = /^UID (?:MOVE|COPY)\s+(\d+)\s+(.+)$/i.exec(rest);
        if (cm) {
          const uid = Number(cm[1]);
          const target = unquoteImap(cm[2]);
          const srcList = mailboxes.get(selectedBox) || [];
          const idx = srcList.findIndex(x => x.uid === uid);
          if (idx >= 0) {
            const copy = { ...srcList[idx], uid: Date.now() % 100000, flags: new Set(srcList[idx].flags) };
            if (!mailboxes.has(target)) mailboxes.set(target, []);
            mailboxes.get(target).push(copy);
            if (upper.startsWith('UID MOVE ')) srcList.splice(idx, 1);
          }
        }
        writeStr(`${tag} OK UID MOVE/COPY completed\r\n`);
        return;
      }
      if (upper === 'EXPUNGE' || upper === 'CLOSE') {
        const list = mailboxes.get(selectedBox) || [];
        mailboxes.set(selectedBox, list.filter(x => !x.flags.has('\\Deleted')));
        writeStr(`${tag} OK ${upper} completed\r\n`);
        return;
      }
      if (upper.startsWith('APPEND ')) {
        const am = /^APPEND\s+(\S+)\s+(?:\(([^)]*)\)\s+)?\{(\d+)\}$/i.exec(rest);
        if (!am) {
          writeStr(`${tag} BAD Bad APPEND\r\n`);
          return;
        }
        appendPending = {
          tag,
          mailbox: unquoteImap(am[1]),
          flags: am[2] ? am[2].split(/\s+/).filter(Boolean) : ['\\Seen'],
          expectedBytes: Number(am[3]),
          chunks: [],
          collected: 0,
        };
        writeStr('+ Ready for literal data\r\n');
        return;
      }
      writeStr(`${tag} BAD Unsupported command\r\n`);
    };

    socket.on('data', chunk => {
      rawBuf = Buffer.concat([rawBuf, Buffer.from(chunk)]);
      while (rawBuf.length > 0) {
        if (appendPending) {
          const need = appendPending.expectedBytes - appendPending.collected;
          if (rawBuf.length < need) {
            appendPending.chunks.push(rawBuf);
            appendPending.collected += rawBuf.length;
            rawBuf = Buffer.alloc(0);
            break;
          }
          appendPending.chunks.push(rawBuf.subarray(0, need));
          rawBuf = rawBuf.subarray(need);
          const idx = rawBuf.indexOf('\r\n');
          if (idx === -1) break;
          rawBuf = rawBuf.subarray(idx + 2);
          const fullMsg = Buffer.concat(appendPending.chunks);
          if (!mailboxes.has(appendPending.mailbox)) mailboxes.set(appendPending.mailbox, []);
          mailboxes.get(appendPending.mailbox).push({
            uid: 500 + mailboxes.get(appendPending.mailbox).length,
            flags: new Set(appendPending.flags),
            date: '31-Dec-2026 12:00:00 +0000',
            raw: fullMsg,
          });
          const doneTag = appendPending.tag;
          appendPending = null;
          writeStr(`${doneTag} OK APPEND completed\r\n`);
          continue;
        }
        const nl = rawBuf.indexOf('\r\n');
        if (nl === -1) break;
        const line = rawBuf.subarray(0, nl).toString('utf8');
        rawBuf = rawBuf.subarray(nl + 2);
        if (line) handleCommand(line);
      }
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    mailboxes,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise(r => server.close(r));
    },
  };
}

function buildSampleMimeEmail() {
  const pngB64 = makeTinyPng().toString('base64');
  const txtB64 = Buffer.from('Contract Draft Armenia & SmartTech PM', 'utf8').toString('base64');
  const rawSubject = '=?UTF-8?B?' + Buffer.from('Коммерческое предложение — SmartTech PM', 'utf8').toString('base64') + '?=';
  const rawFrom = '=?UTF-8?B?' + Buffer.from('Арам Клиент', 'utf8').toString('base64') + '?= <client@example.org>';
  return Buffer.from([
    `From: ${rawFrom}`,
    'To: alice@mail.smarttechllc.am',
    'Cc: lead@mail.smarttechllc.am',
    `Subject: ${rawSubject}`,
    'Message-ID: <msg-101@example.org>',
    'Date: Thu, 31 Dec 2026 10:15:00 +0400',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="MIX_BND"',
    '',
    '--MIX_BND',
    'Content-Type: multipart/related; boundary="REL_BND"',
    '',
    '--REL_BND',
    'Content-Type: multipart/alternative; boundary="ALT_BND"',
    '',
    '--ALT_BND',
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '=D0=9F=D1=80=D0=B8=D0=B2=D0=B5=D1=82! Check the attached quote.',
    '',
    '--ALT_BND',
    'Content-Type: text/html; charset="utf-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    '<div><h2>Commercial Proposal</h2><img src="cid:logo-1"><img src="https://tracker.evil.example/open.gif"><script>alert(1)</script><a href="javascript:alert(2)" onclick="steal()">Bad Link</a><p>Approved amount: 250,000 AMD</p></div>',
    '',
    '--ALT_BND--',
    '--REL_BND',
    'Content-Type: image/png; name="logo.png"',
    'Content-Disposition: inline; filename="logo.png"',
    'Content-ID: <logo-1>',
    'Content-Transfer-Encoding: base64',
    '',
    pngB64,
    '',
    '--REL_BND--',
    '--MIX_BND',
    'Content-Type: application/pdf; name="proposal.pdf"',
    'Content-Disposition: attachment; filename="proposal.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('%PDF-1.4\n%sample', 'utf8').toString('base64'),
    '',
    '--MIX_BND',
    'Content-Type: text/plain; name="notes.txt"',
    'Content-Disposition: attachment; filename="notes.txt"',
    'Content-Transfer-Encoding: base64',
    '',
    txtB64,
    '',
    '--MIX_BND--',
    '',
  ].join('\r\n'), 'utf8');
}

test('Webmail MIME decoder, Modified UTF-7, and HTML sanitizer enforce strong XSS & tracker blocking', () => {
  for (const label of ['Отправленные', 'Входящие', 'Трак', 'Փոստ']) {
    const encoded = encodeModifiedUtf7(label);
    assert.equal(decodeModifiedUtf7(encoded), label);
  }

  const raw = buildSampleMimeEmail();
  const safe = parseMimeMessage(raw, { allowExternalImages: false });
  assert.equal(safe.subject, 'Коммерческое предложение — SmartTech PM');
  assert.equal(safe.from[0].name, 'Арам Клиент');
  assert.equal(safe.from[0].address, 'client@example.org');
  assert.match(safe.text, /Привет! Check the attached quote/);
  assert.equal(safe.blockedImages, 1);
  assert.ok(safe.html.includes('data:image/png;base64,'));
  assert.ok(!safe.html.includes('tracker.evil.example'));
  assert.ok(!safe.html.includes('<script'));
  assert.ok(!safe.html.includes('javascript:'));
  assert.ok(!safe.html.includes('onclick='));

  const withRemote = sanitizeEmailHtml(
    '<p onclick="x()">Hi</p><img src="https://cdn.example/banner.jpg"><iframe src="https://evil.test"></iframe>',
    { allowExternalImages: true }
  );
  assert.equal(withRemote.blockedImages, 0);
  assert.ok(withRemote.html.includes('https://cdn.example/banner.jpg'));
  assert.ok(!withRemote.html.includes('<iframe'));
  assert.ok(!withRemote.html.includes('onclick'));
});

test('Webmail full backend workflow: migration 035, TLS IMAPS/SMTPS, managed mailboxes, attachments, task import, cPanel UAPI & isolation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-webmail-'));
  const tlsDir = path.join(dir, 'tls');
  fs.mkdirSync(tlsDir, { recursive: true });
  const { key: keyPath, cert: certPath } = makeSelfSignedCert(tlsDir);
  const key = fs.readFileSync(keyPath, 'utf8');
  const cert = fs.readFileSync(certPath, 'utf8');

  const dbPath = path.join(dir, 'webmail.db');
  const dataKey = crypto.randomBytes(32).toString('hex');
  const authSecret = crypto.randomBytes(32).toString('hex');
  const backupKey = crypto.randomBytes(32).toString('hex');

  fs.writeFileSync(path.join(dir, '.env'), 'NODE_ENV=test\n', 'utf8');
  const cfg = loadConfig({
    NODE_ENV: 'test',
    DB_PATH: dbPath,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3306',
    DB_NAME: 'webmail_test',
    DB_USER: 'root',
    DB_PASSWORD: 'test-db-password',
    SETUP_LOCKED: '1',
    SHARED_DIR: dir,
    APP_URL: 'https://bebest.am',
    DATA_ENCRYPTION_KEY: dataKey,
    AUTH_TOKEN_SECRET: authSecret,
    BACKUP_ENCRYPTION_KEY: backupKey,
    SMARTTECH_TEST_ALLOW_LOCAL_INTEGRATIONS: '1',
    SMTP_CA_FILE: certPath,
  });

  const db = openDatabase(dbPath);
  const migRes = runMigrations(db, cfg, { skipBackup: true });
  assert.equal(migRes.currentVersion, '037');

  const cyrFolder = encodeModifiedUtf7('Архив-Тест');
  const imaps = await startFakeImaps({
    cert,
    key,
    validUsers: {
      'alice@mail.smarttechllc.am': 'AliceMail#2026!',
      'bob@mail.smarttechllc.am': 'BobMail#2026!',
    },
    initialMailboxes: {
      INBOX: [{
        uid: 101,
        flags: [],
        date: '31-Dec-2026 06:15:00 +0000',
        raw: buildSampleMimeEmail(),
      }],
      Sent: [],
      'INBOX.Archive': [],
      Archive: [],
      'INBOX.Junk': [],
      Junk: [],
      spam: [],
      Trash: [],
      [cyrFolder]: [],
    },
  });
  const smtps = await startFakeSmtp({
    implicitTls: { key, cert },
    requireAuth: true,
  });

  // Mock cPanel UAPI server
  const cpanelCalls = [];
  const cpServer = http.createServer((req, res) => {
    cpanelCalls.push({ url: req.url, auth: req.headers.authorization || '' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 1, errors: null, data: { ok: true } }));
  });
  cpServer.listen(0, '127.0.0.1');
  await once(cpServer, 'listening');
  const cpUrl = `http://127.0.0.1:${cpServer.address().port}`;

  // Seed users + permissions directly for full HTTP router testing
  const pw = 'TestPass#2026!';
  const pwHash = hashPasswordSync(pw);
  db.run(
    "INSERT INTO users (id, name, title, email, password_hash, access, account_status, must_change_password) VALUES (1, 'Super Admin', 'CEO', 'admin@mail.smarttechllc.am', ?, 'super_admin', 'active', 0)",
    pwHash
  );
  db.run(
    "INSERT INTO users (id, name, title, email, password_hash, access, permissions_json, account_status, must_change_password) VALUES (2, 'Alice', 'PM', 'alice@mail.smarttechllc.am', ?, 'employee', ?, 'active', 0)",
    pwHash,
    JSON.stringify(['dashboard', 'projects', 'board', 'files', 'tasks_manage'])
  );
  db.run(
    "INSERT INTO users (id, name, title, email, password_hash, access, account_status, must_change_password) VALUES (3, 'Bob', 'Dev', 'bob@mail.smarttechllc.am', ?, 'employee', 'active', 0)",
    pwHash
  );

  db.run(
    "INSERT INTO users (id, name, title, email, password_hash, access, account_status, must_change_password) VALUES (4, 'Manager', 'Dev', 'manager@mail.smarttechllc.am', ?, 'admin', 'active', 0)",
    pwHash
  );

  const routes = createRoutes(db, cfg);
  const handler = createRequestHandler({ db, cfg, routes });
  const srv = http.createServer((req, res) => handler(req, res));
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  t.after(async () => {
    srv.closeAllConnections?.();
    cpServer.closeAllConnections?.();
    await new Promise(r => srv.close(r));
    await imaps.close();
    await smtps.close();
    await new Promise(r => cpServer.close(r));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function apiReq(routePath, method = 'GET', body = undefined, { cookie = '', csrf = '' } = {}) {
    const headers = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https', 'X-Requested-With': 'fetch' };
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const ct = r.headers.get('content-type') || '';
    const text = await r.text();
    return {
      status: r.status,
      headers: r.headers,
      json: ct.includes('application/json') ? JSON.parse(text) : null,
      text,
    };
  }

  async function loginAs(email) {
    const r = await apiReq('/api/v1/login', 'POST', { email, password: pw });
    assert.equal(r.status, 200, r.text);
    const cookie = r.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
    return { cookie, csrf: r.json.csrfToken };
  }

  const adminSess = await loginAs('admin@mail.smarttechllc.am');
  const aliceSess = await loginAs('alice@mail.smarttechllc.am');
  const bobSess = await loginAs('bob@mail.smarttechllc.am');

  const manager = await loginAs('manager@mail.smarttechllc.am');
  assert.equal((await apiReq('/api/v1/admin/webmail/settings', 'GET', undefined, manager)).status, 403);
  assert.equal((await apiReq('/api/v1/admin/webmail/users/2', 'PUT', { password: 'blocked' }, manager)).status, 403);
  assert.equal((await apiReq('/api/v1/state', 'GET', undefined, bobSess)).json.me.webmail.configured, false);

  // 1. SSRF check blocks private metadata IPs
  await assert.rejects(
    () => assertAllowedMailHost('169.254.169.254', { allowCustomHost: true, allowedHosts: [] }, { isTest: false, integrations: {} }),
    err => err?.status === 403
  );

  // 2. Employee cannot read/write Admin webmail system settings
  assert.equal((await apiReq('/api/v1/admin/webmail/settings', 'GET', undefined, aliceSess)).status, 403);

  // 2b. Default out-of-the-box policy (Migration 033) is auto_only: employees CANNOT manually enter credentials or disconnect
  const initAliceSt = await apiReq('/api/v1/webmail/status', 'GET', undefined, aliceSess);
  assert.equal(initAliceSt.status, 200);
  assert.equal(initAliceSt.json.autoMode, 'auto_only');
  const blockedDisconnect = await apiReq('/api/v1/webmail/disconnect', 'DELETE', undefined, bobSess);
  assert.equal(blockedDisconnect.status, 403);

  // 3. Super Admin configures localhost TLS IMAPS/SMTPS + cPanel UAPI (simulate legacy manual settings)
  const sysSave = await apiReq('/api/v1/admin/webmail/settings', 'PUT', {
    enabled: true,
    imapHost: '127.0.0.1',
    imapPort: imaps.port,
    imapSecurity: 'tls',
    smtpHost: '127.0.0.1',
    smtpPort: smtps.port,
    smtpSecurity: 'tls',
    allowedHosts: '127.0.0.1,localhost,mail.smarttechllc.am',
    autoMode: 'auto_and_manual',
    cpanelUrl: cpUrl,
    cpanelUser: 'cpadmin',
    cpanelToken: 'CPANEL_SECRET_API_TOKEN_999',
  }, adminSess);
  assert.equal(sysSave.status, 200, sysSave.text);
  assert.equal(sysSave.json.settings.cpanelTokenConfigured, true);
  assert.ok(!sysSave.text.includes('CPANEL_SECRET_API_TOKEN_999'));

  // 4. Admin pre-configures Alice automatically -> Alice logs in already connected!
  // First verify non-admin still blocked on disconnect under auto_only even with configured box, while empty-body /test works!
  await apiReq('/api/v1/admin/webmail/settings', 'PUT', {
    enabled: true, imapHost: '127.0.0.1', imapPort: imaps.port, imapSecurity: 'tls',
    smtpHost: '127.0.0.1', smtpPort: smtps.port, smtpSecurity: 'tls',
    allowedHosts: '127.0.0.1,localhost,mail.smarttechllc.am', autoMode: 'auto_only',
  }, adminSess);
  const preAlice = await apiReq('/api/v1/admin/webmail/users/2', 'PUT', {
    email: 'alice@mail.smarttechllc.am',
    password: 'AliceMail#2026!',
    verifyNow: true,
  }, adminSess);
  assert.equal(preAlice.status, 200, preAlice.text);
  assert.equal(preAlice.json.verified, true, preAlice.text);
  assert.equal((await apiReq('/api/v1/webmail/test', 'POST', {}, aliceSess)).status, 200);
  assert.equal((await apiReq('/api/v1/webmail/disconnect', 'DELETE', undefined, aliceSess)).status, 403);
  // Only the super admin can discover servers in the employee editor.
  const discoverForAlice = '/api/v1/admin/webmail/users/2/discover';
  const lookup = { email: 'inbox@127.0.0.1' };
  assert.equal((await apiReq(discoverForAlice, 'POST', lookup, aliceSess)).status, 403);
  assert.equal((await apiReq(discoverForAlice, 'POST', { ...lookup, password: 'not-accepted' }, adminSess)).status, 400);
  const discovery = await apiReq(discoverForAlice, 'POST', lookup, adminSess);
  assert.equal(discovery.status, 200, discovery.text);
  assert.deepEqual(discovery.json, {
    imapHost: '127.0.0.1', imapPort: imaps.port, imapSecurity: 'tls',
    smtpHost: '127.0.0.1', smtpPort: smtps.port, smtpSecurity: 'tls',
  });
  // Another address on the same domain reuses only the verified connection fields.
  const reused = await apiReq(discoverForAlice, 'POST', { email: 'another@mail.smarttechllc.am' }, adminSess);
  assert.equal(reused.status, 200);
  assert.deepEqual(reused.json, discovery.json);
  const allowUrl = '/api/v1/admin/webmail/settings/allow-servers';
  assert.equal((await apiReq(allowUrl, 'POST', { hosts: ['localhost'] }, aliceSess)).status, 403);
  assert.equal((await apiReq(allowUrl, 'POST', { hosts: ['*'] }, adminSess)).status, 400);
  assert.equal((await apiReq(allowUrl, 'POST', { hosts: ['localhost'], password: 'blocked' }, adminSess)).status, 400);
  db.run("UPDATE mail_system_settings SET allowed_hosts = '127.0.0.1,mail.smarttechllc.am' WHERE id = 1");
  assert.equal((await apiReq(allowUrl, 'POST', { hosts: ['localhost'] }, adminSess)).status, 200);
  const policy = db.get('SELECT allowed_hosts, allow_custom_host FROM mail_system_settings WHERE id = 1');
  assert.deepEqual(policy.allowed_hosts.split(',').map(s => s.trim()).sort(), ['127.0.0.1', 'localhost', 'mail.smarttechllc.am']);
  assert.equal(Number(policy.allow_custom_host), 0);
  // Legacy settings must never re-enable self-service.
  assert.equal(sysSave.json.settings.autoMode, 'auto_only');
  db.run("UPDATE mail_system_settings SET auto_mode = 'auto_and_manual', allow_custom_email = 1 WHERE id = 1");

  const stAlice = await apiReq('/api/v1/webmail/status', 'GET', undefined, aliceSess);
  assert.equal(stAlice.status, 200);
  assert.equal(stAlice.json.account.readyForAutoConnect, true);
  assert.equal(stAlice.json.allowCustomEmail, false);

  // 5. Alice lists folders (verifies UTF-7 Cyrillic decoding + unseen count) and messages
  const foldersRes = await apiReq('/api/v1/webmail/folders', 'GET', undefined, aliceSess);
  assert.equal(foldersRes.status, 200, foldersRes.text);
  const inboxFolder = foldersRes.json.folders.find(f => f.path === 'INBOX');
  assert.equal(inboxFolder.unseen, 1);
  assert.ok(foldersRes.json.folders.some(f => f.displayName === 'Архив-Тест'));
  assert.equal(foldersRes.json.folders.filter(f => f.role === 'junk').length, 1, 'Empty duplicate Spam/Junk folders must be deduplicated');
  assert.equal(foldersRes.json.folders.filter(f => f.role === 'archive').length, 1, 'Empty duplicate Archive folders must be deduplicated');

  // Verify non-empty secondary special-role alias is kept cleanly as isSecondaryAlias while empty aliases are suppressed
  const dedupedMixed = deduplicateImapMailboxes([
    { id: 'INBOX', path: 'INBOX', name: 'INBOX', displayName: 'INBOX', role: 'inbox', total: 1, unseen: 0 },
    { id: 'INBOX.Junk', path: 'INBOX.Junk', name: 'INBOX.Junk', displayName: 'INBOX.Junk', role: 'junk', hasSpecialAttr: true, total: 3, unseen: 1 },
    { id: 'Junk', path: 'Junk', name: 'Junk', displayName: 'Junk', role: 'junk', hasSpecialAttr: false, total: 0, unseen: 0 },
    { id: 'spam', path: 'spam', name: 'spam', displayName: 'spam', role: 'junk', hasSpecialAttr: false, total: 2, unseen: 0 },
  ]);
  assert.equal(dedupedMixed.filter(f => f.role === 'junk' && !f.isSecondaryAlias).length, 1);
  assert.equal(dedupedMixed.find(f => f.role === 'junk' && !f.isSecondaryAlias).path, 'INBOX.Junk');
  assert.equal(dedupedMixed.find(f => f.path === 'spam')?.isSecondaryAlias, true);
  assert.equal(dedupedMixed.some(f => f.path === 'Junk'), false);

  const listRes = await apiReq('/api/v1/webmail/messages?mailbox=INBOX&page=1', 'GET', undefined, aliceSess);
  assert.equal(listRes.status, 200, listRes.text);
  assert.equal(listRes.json.total, 1);
  assert.equal(listRes.json.messages[0].subject, 'Коммерческое предложение — SmartTech PM');

  // 6. Alice reads message 101 + sandboxed HTML response security headers + inline vs attachment download
  const msgRes = await apiReq('/api/v1/webmail/messages/101?mailbox=INBOX', 'GET', undefined, aliceSess);
  assert.equal(msgRes.status, 200, msgRes.text);
  assert.equal(msgRes.json.hasHtml, true);
  assert.equal(msgRes.json.blockedImages, 1);
  assert.ok(msgRes.json.attachments.some(a => a.filename === 'proposal.pdf'));

  const htmlRes = await apiReq(msgRes.json.htmlUrl, 'GET', undefined, aliceSess);
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(htmlRes.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.ok(!htmlRes.text.includes('<script'));

  const pdfAtt = msgRes.json.attachments.find(a => a.filename === 'proposal.pdf');
  const dlInline = await apiReq(`${pdfAtt.downloadUrl}&inline=1`, 'GET', undefined, aliceSess);
  assert.equal(dlInline.status, 200);
  assert.match(dlInline.headers.get('content-disposition'), /^inline;/);

  // 7. Alice converts email + proposal.pdf to a PM task draft -> stored encrypted in file_blobs
  const prepRes = await apiReq('/api/v1/webmail/messages/101/prepare-task', 'POST', {
    mailbox: 'INBOX',
    attachmentIndexes: [pdfAtt.index],
  }, aliceSess);
  assert.equal(prepRes.status, 200, prepRes.text);
  assert.equal(prepRes.json.files.length, 1);
  assert.equal(prepRes.json.files[0].originalName, 'proposal.pdf');
  // Bob cannot download Alice's newly imported email file or access Alice's mail
  assert.equal((await apiReq(`/api/v1/files/${prepRes.json.files[0].id}/download`, 'GET', undefined, bobSess)).status, 403);
  assert.equal((await apiReq('/api/v1/webmail/messages?mailbox=INBOX', 'GET', undefined, bobSess)).status, 400);

  // 8. Alice sends reply via SMTPS -> verify delivered AND APPENDed to IMAP Sent with default SmartTech signature + CID logo
  const sendRes = await apiReq('/api/v1/webmail/send', 'POST', {
    to: 'client@example.org',
    subject: 'Re: Коммерческое предложение',
    text: 'Thank you! Task created in SmartTech PM.',
    inReplyTo: '<msg-101@example.org>',
    fileIds: [prepRes.json.files[0].id],
  }, aliceSess);
  assert.equal(sendRes.status, 200, sendRes.text);
  assert.equal(sendRes.json.savedSentCopy, true);
  assert.equal(smtps.messages.length, 1);
  assert.equal(imaps.mailboxes.get('Sent').length, 1);
  const sentParsed1 = parseMimeMessage(imaps.mailboxes.get('Sent')[0].raw, { allowExternalImages: false });
  assert.ok(!sentParsed1.html.includes('cid:') && sentParsed1.html.includes('data:image/png;base64,'), 'Sent CID logo resolves cleanly as inline data PNG');
  assert.ok(sentParsed1.html.includes('alice@mail.smarttechllc.am'), 'Signature dynamically injects active sending email');
  assert.ok(sentParsed1.attachments.some(a => a.inline === true && a.mimeType === 'image/png'), 'CID image marked inline=true');
  assert.ok(sentParsed1.attachments.some(a => !a.inline && a.filename === 'proposal.pdf'), 'Attached PDF kept non-inline');

  // 9. Only the employee editor may set credentials, even under a legacy manual policy.
  const bobBox = '/api/v1/admin/webmail/users/3';
  const bobData = { email: 'bob@mail.smarttechllc.am', password: 'BobMail#2026!', verifyNow: true };
  assert.equal(stAlice.json.autoMode, 'auto_only');
  assert.equal((await apiReq('/api/v1/webmail/test', 'POST', bobData, bobSess)).status, 403);
  assert.equal((await apiReq('/api/v1/webmail/connect', 'POST', bobData, bobSess)).status, 403);
  const invalid = await apiReq(bobBox, 'PUT', { ...bobData, password: 'WrongPassword1!', verifyNow: false }, adminSess);
  assert.equal(invalid.status, 200, invalid.text);
  const badTest = await apiReq('/api/v1/webmail/test', 'POST', {}, bobSess);
  assert.equal(badTest.status, 401, badTest.text);
  assert.equal(badTest.json.code, 'MAIL_AUTH_FAILED');
  const bobConn = await apiReq(bobBox, 'PUT', bobData, adminSess);
  assert.equal(bobConn.status, 200, bobConn.text);
  assert.equal(bobConn.json.account.connected, true);

  // 10. Verify encrypted store & DATA_ENCRYPTION_KEY validation cover mail tables cleanly
  const inv = inspectEncryptedRecords(db, cfg);
  assert.equal(inv.mailSystem, 1);
  assert.equal(inv.mailAccounts, 2);
  const keyCheck = validateDataKeyAgainstEncryptedStore(db, cfg, { sampleOnly: false, checkFilesDisk: false });
  assert.ok(keyCheck.categories.includes('mail_system_settings.cpanel_token_enc'));
  assert.ok(keyCheck.categories.includes('user_mail_accounts.password_enc'));

  // 11. Super Admin auto-provisions Bob via cPanel UAPI mock
  const provRes = await apiReq('/api/v1/admin/webmail/users/3/provision', 'POST', {
    email: 'bob@mail.smarttechllc.am',
    quotaMb: 2048,
  }, adminSess);
  assert.equal(provRes.status, 200, provRes.text);
  assert.equal(provRes.json.account.authMode, 'auto_cpanel');
  assert.equal(cpanelCalls.length, 1);
  assert.equal(cpanelCalls[0].auth, 'cpanel cpadmin:CPANEL_SECRET_API_TOKEN_999');

  // 11b. Lightweight /api/state me.webmail + /api/employees/directory + per-user admin detail + remote repair & RBAC
  const aliceState = await apiReq('/api/v1/state', 'GET', undefined, aliceSess);
  assert.equal(aliceState.status, 200, aliceState.text);
  assert.equal(aliceState.json.me?.webmail?.configured, true);
  assert.equal(aliceState.json.me?.webmail?.active, true);
  assert.equal(aliceState.json.me?.webmail?.status, 'connected');
  assert.equal(aliceState.json.me?.webmail?.email, 'alice@mail.smarttechllc.am');

  const dirRes = await apiReq('/api/v1/employees/directory?integrationStatus=connected', 'GET', undefined, adminSess);
  assert.equal(dirRes.status, 200, dirRes.text);
  const aliceDirCard = (dirRes.json.items || []).find(u => Number(u.id) === 2);
  assert.ok(aliceDirCard);
  assert.equal(aliceDirCard.webmail?.status, 'connected');
  assert.equal(aliceDirCard.webmail?.email, 'alice@mail.smarttechllc.am');

  // Employee blocked from admin per-user webmail inspection & remote repair
  assert.equal((await apiReq('/api/v1/admin/webmail/users/2', 'GET', undefined, aliceSess)).status, 403);
  assert.equal((await apiReq('/api/v1/admin/webmail/users/2/repair', 'POST', { mode: 'auto' }, aliceSess)).status, 403);

  const admDetailRes = await apiReq('/api/v1/admin/webmail/users/2', 'GET', undefined, adminSess);
  assert.equal(admDetailRes.status, 200, admDetailRes.text);
  assert.equal(admDetailRes.json.account?.email, 'alice@mail.smarttechllc.am');
  assert.equal(admDetailRes.json.canCpanel, true);

  // Break Alice's stored port/status in DB, verify /api/state reports inactive, then remotely auto-repair
  db.run("UPDATE user_mail_accounts SET imap_port = 14399, smtp_port = 58799, status = 'error', last_error = 'Simulated connection timeout' WHERE user_id = 2");
  const brokenState = await apiReq('/api/v1/state', 'GET', undefined, aliceSess);
  assert.equal(brokenState.json.me?.webmail?.active, false);
  assert.equal(brokenState.json.me?.webmail?.status, 'error');
  assert.equal(brokenState.json.me?.webmail?.lastError, 'Simulated connection timeout');

  const autoRepairRes = await apiReq('/api/v1/admin/webmail/users/2/repair', 'POST', { mode: 'auto' }, adminSess);
  assert.equal(autoRepairRes.status, 200, autoRepairRes.text);
  assert.equal(autoRepairRes.json.repaired, true);
  assert.equal(autoRepairRes.json.account?.status, 'connected');
  assert.equal(autoRepairRes.json.account?.lastError, '');
  assert.ok(Array.isArray(autoRepairRes.json.steps) && autoRepairRes.json.steps.some(s => s.stage === 'probe' && s.ok));

  // Wrong password in remote repair reports MAIL_AUTH_FAILED cleanly & updates needs_reauth
  const badRepairRes = await apiReq('/api/v1/admin/webmail/users/2/repair', 'POST', {
    mode: 'auto',
    password: 'DefinitelyWrongPassword!',
  }, adminSess);
  assert.equal(badRepairRes.status, 200, badRepairRes.text);
  assert.equal(badRepairRes.json.repaired, false);
  assert.equal(badRepairRes.json.errorCode, 'MAIL_AUTH_FAILED');
  assert.equal(badRepairRes.json.account?.status, 'needs_reauth');

  // Admin syncs/restores valid password via cpanel_sync_password -> calls passwd_pop & restores active status
  const cpSyncRes = await apiReq('/api/v1/admin/webmail/users/2/repair', 'POST', {
    mode: 'cpanel_sync_password',
    password: 'AliceMail#2026!',
  }, adminSess);
  assert.equal(cpSyncRes.status, 200, cpSyncRes.text);
  assert.equal(cpSyncRes.json.repaired, true);
  assert.equal(cpSyncRes.json.account?.status, 'connected');
  assert.ok(cpanelCalls.some(c => c.url.includes('/execute/Email/passwd_pop')));
  assert.ok(cpSyncRes.json.steps.some(s => s.stage === 'cpanel' && s.ok));

  const healedState = await apiReq('/api/v1/state', 'GET', undefined, aliceSess);
  assert.equal(healedState.json.me?.webmail?.active, true);

  // 11c. 3-Language Corporate Signature & Default SmartTech Logo System
  const diskLogoPath = path.resolve(process.cwd(), 'public/assets/icons/mail-company-logo.png');
  const diskLogoBytes = fs.readFileSync(diskLogoPath);
  assert.ok(diskLogoBytes.length > 5000);

  const logoResp = await fetch(`${baseUrl}/api/v1/webmail/signature/logo`, {
    headers: { Host: 'bebest.am', 'X-Forwarded-Proto': 'https', Cookie: aliceSess.cookie },
  });
  assert.equal(logoResp.status, 200);
  assert.equal(logoResp.headers.get('content-type'), 'image/png');
  assert.equal(logoResp.headers.get('x-content-type-options'), 'nosniff');
  const fetchedLogoBuf = Buffer.from(await logoResp.arrayBuffer());
  assert.equal(Buffer.compare(fetchedLogoBuf, diskLogoBytes), 0, 'Default signature logo serves exact SmartTech PNG');

  const sigGet1 = await apiReq('/api/v1/webmail/signature', 'GET', undefined, aliceSess);
  assert.equal(sigGet1.status, 200, sigGet1.text);
  assert.equal(sigGet1.json.enabled, true);
  assert.equal(sigGet1.json.isDefaultLogo, true);
  assert.equal(sigGet1.json.email, 'alice@mail.smarttechllc.am');
  assert.equal(sigGet1.json.previews?.am?.fields?.companyName, 'Սմարթ Տեխ ՍՊԸ');
  assert.equal(sigGet1.json.previews?.ru?.fields?.companyName, 'ООО «Смарт Тех»');
  assert.equal(sigGet1.json.previews?.ru?.fields?.email, 'alice@mail.smarttechllc.am');
  assert.ok(sigGet1.json.previews?.en?.fields?.closing?.includes('Best regards'));

  // Employee cannot spoof sending email or modify templates on PUT /api/webmail/signature
  const spoofSig = await apiReq('/api/v1/webmail/signature', 'PUT', { email: 'ceo@smarttechllc.am' }, aliceSess);
  assert.equal(spoofSig.status, 400);
  assert.equal((await apiReq('/api/v1/admin/webmail/settings', 'PUT', { signatureEnabled: false }, aliceSess)).status, 403);

  // Employee updates preferred signature language + phone -> preserved & reflected in all language previews
  const sigPut = await apiReq('/api/v1/webmail/signature', 'PUT', {
    signatureLang: 'en',
    signaturePhone: '+374 77 998877',
  }, aliceSess);
  assert.equal(sigPut.status, 200, sigPut.text);
  assert.equal(sigPut.json.accountLang, 'en');
  assert.equal(sigPut.json.phone, '+374 77 998877');
  assert.ok(sigPut.json.previews.am.text.includes('+374 77 998877'));

  // Send with explicit 'ru' vs 'none' signatureLang
  const sendRu = await apiReq('/api/v1/webmail/send', 'POST', {
    to: 'client@example.org',
    subject: 'Signature RU Check',
    text: 'Проверка русской подписи.',
    signatureLang: 'ru',
  }, aliceSess);
  assert.equal(sendRu.status, 200, sendRu.text);
  const ruRawBuf = imaps.mailboxes.get('Sent')[1].raw;
  const ruRaw = ruRawBuf.toString('utf8');
  assert.ok(ruRaw.includes('Content-ID: <smarttech-logo@smarttechllc.am>'));
  const ruParsed = parseMimeMessage(ruRawBuf, { allowExternalImages: false });
  assert.ok(ruParsed.html.includes('data:image/png;base64,'));
  assert.ok(ruParsed.html.includes('alice@mail.smarttechllc.am'));
  assert.ok(ruParsed.text.includes('С уважением'));

  const sendNone = await apiReq('/api/v1/webmail/send', 'POST', {
    to: 'client@example.org',
    subject: 'Signature None Check',
    text: 'Plain email without signature.',
    signatureLang: 'none',
  }, aliceSess);
  assert.equal(sendNone.status, 200, sendNone.text);
  const noneRaw = imaps.mailboxes.get('Sent')[2].raw.toString('utf8');
  assert.equal(noneRaw.includes('smarttech-logo@smarttechllc.am'), false);
  assert.equal(parseMimeMessage(imaps.mailboxes.get('Sent')[2].raw).html.includes('ООО «Смарт Тех»'), false);

  // Super Admin customizes 3-language signature templates, sets employee title, uploads & validates custom logo, then resets to SmartTech default
  const badLogoRes = await apiReq('/api/v1/admin/webmail/settings', 'PUT', {
    signatureLogoBase64: 'data:image/png;base64,' + Buffer.from('not-a-real-png').toString('base64'),
  }, adminSess);
  assert.equal(badLogoRes.status, 400);

  const customPngB64 = makeTinyPng().toString('base64');
  const updTplRes = await apiReq('/api/v1/admin/webmail/settings', 'PUT', {
    signatureEnabled: true,
    signatureDefaultLang: 'am',
    signatureLogoBase64: `data:image/png;base64,${customPngB64}`,
    signatures: {
      am: { closing: 'Հարգանքներով,', companyName: 'SmartTech Engineering', website: 'https://smarttechllc.am', address: 'Երևան, Հայաստան', phoneLabel: 'Հեռ.', footerNote: 'Պաշտոնական նամակ' },
      ru: { closing: 'С наилучшими пожеланиями,', companyName: 'SmartTech Engineering', website: 'https://smarttechllc.am', address: 'Ереван, Армения', phoneLabel: 'Тел.', footerNote: 'Официальная переписка' },
      en: { closing: 'Warm regards,', companyName: 'SmartTech Engineering', website: 'https://smarttechllc.am', address: 'Yerevan, Armenia', phoneLabel: 'Tel.', footerNote: 'Official correspondence' },
    },
  }, adminSess);
  assert.equal(updTplRes.status, 200, updTplRes.text);
  assert.equal(updTplRes.json.settings.signatureCustomLogo, true);

  const aliceTitleSave = await apiReq('/api/v1/admin/webmail/users/2', 'PUT', {
    email: 'alice@mail.smarttechllc.am',
    signatureTitle: 'Lead Project Architect',
    verifyNow: true,
  }, adminSess);
  assert.equal(aliceTitleSave.status, 200, aliceTitleSave.text);

  const customLogoFetch = await fetch(`${baseUrl}/api/v1/webmail/signature/logo`, {
    headers: { Host: 'bebest.am', 'X-Forwarded-Proto': 'https', Cookie: aliceSess.cookie },
  });
  assert.equal(customLogoFetch.status, 200);
  const customLogoBuf = Buffer.from(await customLogoFetch.arrayBuffer());
  assert.equal(Buffer.compare(customLogoBuf, makeTinyPng()), 0);

  const sigGetCustom = await apiReq('/api/v1/webmail/signature', 'GET', undefined, aliceSess);
  assert.equal(sigGetCustom.status, 200);
  assert.equal(sigGetCustom.json.isDefaultLogo, false);
  assert.equal(sigGetCustom.json.title, 'Lead Project Architect');
  assert.equal(sigGetCustom.json.previews.ru.fields.companyName, 'SmartTech Engineering');

  const resetLogoRes = await apiReq('/api/v1/admin/webmail/settings', 'PUT', {
    resetSignatureLogo: true,
  }, adminSess);
  assert.equal(resetLogoRes.status, 200);
  assert.equal(resetLogoRes.json.settings.signatureCustomLogo, false);

  // A second inbox with the same UID must never share the first account's message cache.
  const secondRaw = Buffer.from(buildSampleMimeEmail().toString('utf8').replace('Commercial Proposal', 'Secondary Inbox'));
  const secondary = await startFakeImaps({
    cert, key,
    validUsers: { 'second@example.org': 'SecondBox#Test' },
    initialMailboxes: {
      INBOX: [{ uid: 101, flags: [], date: '31-Dec-2026 06:15:00 +0000', raw: secondRaw }],
      Sent: [], Extra: [],
    },
  });
  t.after(() => secondary.close());
  const adminBox = '/api/v1/admin/webmail/users/2';
  const second = { email: 'second@example.org', password: 'SecondBox#Test', imapPort: secondary.port };
  const added = await apiReq(adminBox + '?accountId=new', 'PUT', second, adminSess);
  assert.equal(added.status, 200, added.text);
  assert.equal(added.json.verified, true, added.text);
  const id = added.json.account.accountId;
  assert.match(id, /^[a-f0-9-]{36}$/);
  const query = '?accountId=' + id;
  const summary = await apiReq('/api/v1/webmail/status' + query, 'GET', undefined, aliceSess);
  assert.equal(summary.json.accounts.length, 2);
  assert.equal(summary.json.account.email, second.email);
  assert.equal(summary.json.signature.email, second.email);
  assert.ok(!summary.text.includes(second.password) && !summary.text.includes('enc:v1:'));
  assert.equal((await apiReq(adminBox + '?accountId=new', 'PUT', second, adminSess)).status, 409);
  assert.equal((await apiReq(adminBox + '?accountId=new', 'PUT', { email: 'third@example.org' }, adminSess)).status, 400);
  assert.equal((await apiReq(adminBox + query, 'PUT', { email: 'third@example.org' }, adminSess)).status, 400);
  assert.ok(inspectEncryptedRecords(db, cfg).mailAccounts >= 2);
  assert.ok(validateDataKeyAgainstEncryptedStore(db, cfg).categories.includes('user_mail_extras.password_enc'));
  const failedSave = await apiReq(adminBox + query, 'PUT', { password: 'incorrect', verifyNow: true }, adminSess);
  assert.equal(failedSave.status, 422, failedSave.text);
  assert.equal((await apiReq(adminBox + '/test' + query, 'POST', {}, adminSess)).status, 200);
  assert.equal((await apiReq('/api/v1/webmail/status' + query, 'GET', undefined, bobSess)).status, 404);
  assert.equal((await apiReq('/api/v1/webmail/status?accountId=bad', 'GET', undefined, aliceSess)).status, 400);
  assert.equal((await apiReq('/api/v1/webmail/messages/101' + query, 'GET', undefined, bobSess)).status, 404);
  assert.equal((await apiReq(adminBox + '/discover', 'POST', { email: second.email }, aliceSess)).status, 403);
  assert.equal((await apiReq(adminBox + '/discover', 'POST', second, adminSess)).status, 400);
  const extraFolders = await apiReq('/api/v1/webmail/folders' + query, 'GET', undefined, aliceSess);
  assert.ok(extraFolders.json.folders.some(f => f.path === 'Extra'));
  const mainHtml = await apiReq(msgRes.json.htmlUrl, 'GET', undefined, aliceSess);
  assert.match(mainHtml.text, /Commercial Proposal/);
  const extraMsg = await apiReq('/api/v1/webmail/messages/101' + query, 'GET', undefined, aliceSess);
  assert.equal(extraMsg.status, 200, extraMsg.text);
  assert.ok(extraMsg.json.htmlUrl.includes(id));
  assert.match((await apiReq(extraMsg.json.htmlUrl, 'GET', undefined, aliceSess)).text, /Secondary Inbox/);
  assert.match((await apiReq(msgRes.json.htmlUrl, 'GET', undefined, aliceSess)).text, /Commercial Proposal/);
  assert.ok(extraMsg.json.attachments[0].downloadUrl.includes(id));
  assert.equal((await apiReq(extraMsg.json.htmlUrl, 'GET', undefined, bobSess)).status, 404);
  assert.equal((await apiReq(extraMsg.json.attachments[0].downloadUrl, 'GET', undefined, aliceSess)).status, 200);
  const sentExtra = await apiReq('/api/v1/webmail/send' + query, 'POST', {
    to: 'client@example.org', subject: 'Secondary', text: 'Sent from second mailbox',
  }, aliceSess);
  assert.equal(sentExtra.status, 200, sentExtra.text);
  assert.equal(secondary.mailboxes.get('Sent').length, 1);
  assert.match(smtps.messages.at(-1).from, /second@example.org/);

  // Claude/MCP uses real HTTP and the same loopback TLS fixtures as the browser.
  db.run("UPDATE mcp_settings SET enabled = 1, allowed_roles_json = ?, allowed_scopes_json = ? WHERE id = 1",
    JSON.stringify(['employee']), JSON.stringify(['pm.read', 'pm.write', 'mail.read', 'mail.send']));
  function mailClient(uid, scopes) {
    const token = 'stpm_mcpa_' + crypto.randomBytes(36).toString('base64url');
    db.run('UPDATE users SET mfa_enabled = 1 WHERE id = ?', uid);
    db.run("INSERT INTO mcp_connections(user_id,client_id,scopes) VALUES (?, 'test', ?)", uid, scopes);
    const connection = db.get('SELECT max(id) AS id FROM mcp_connections').id;
    db.run("INSERT INTO mcp_tokens(connection_id,user_id,token_type,token_hash,scopes,expires_at) VALUES (?,?,'access',?,?,datetime('now','+1 hour'))",
      connection, uid, crypto.createHash('sha256').update(token).digest('hex'), scopes);
    return async (name, args = {}, id = 1) => {
      const rpc = name ? { method: 'tools/call', params: { name, arguments: args } } : { method: 'tools/list' };
      const response = await fetch(baseUrl + '/mcp', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
        body: JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), ...rpc }),
      });
      if (id === null) return response.status;
      const json = await response.json();
      assert.equal(response.status, 200, JSON.stringify(json));
      assert.ok(json.result, JSON.stringify(json));
      return json.result;
    };
  }
  const pm = mailClient(2, 'pm.read pm.write');
  const reader = mailClient(2, 'mail.read');
  const readerPlusPm = mailClient(2, 'mail.read pm.write');
  const sender = mailClient(2, 'mail.send');
  const fullMail = mailClient(2, 'mail.read mail.send pm.write');
  const other = mailClient(3, 'mail.read mail.send');
  // Default security policy excludes personal employee mailboxes & disables send_email
  assert.ok(!(await reader()).tools.some(t => t.name === 'send_email'));
  assert.equal((await reader('list_mailboxes')).isError, true);
  assert.equal((await sender('send_email', {
    accountId: 'primary', from: 'alice@mail.smarttechllc.am', to: 'bob@mail.smarttechllc.am',
    subject: 'Blocked default', text: 'Should fail', confirmed: true, idempotencyKey: 'blocked-default-1',
  })).isError, true);

  // Explicit Super Admin opt-in for legacy personal-mailbox regression suite
  db.run('UPDATE company_shared_mailbox SET mcp_allow_personal_mailboxes = 1, mcp_send_enabled = 1 WHERE id = 1');

  assert.ok(!(await pm()).tools.some(tool => tool.name === 'list_mailboxes'));
  assert.equal((await pm('list_mailboxes')).isError, true);
  assert.deepEqual((await reader()).tools.map(t => t.name), [
    'list_mailboxes', 'list_mail_folders', 'list_emails', 'list_email_threads',
    'get_email', 'read_email_attachment', 'create_email_draft',
  ]);
  assert.deepEqual((await sender()).tools.map(t => t.name), [
    'list_mailboxes', 'send_email', 'set_email_flags', 'move_email',
  ]);
  assert.ok((await readerPlusPm()).tools.some(t => t.name === 'import_email_to_task_draft'));
  assert.ok((await readerPlusPm()).tools.some(t => t.name === 'link_email_to_project'));
  const mine = await reader('list_mailboxes');
  assert.equal(mine.structuredContent.accounts.length, 2);
  assert.ok(!JSON.stringify(mine).includes(second.password));
  assert.equal((await other('get_email', { accountId: id, uid: 101 })).isError, true);
  assert.equal((await sender('get_email', { accountId: id, uid: 101 })).isError, true);
  const folders = await reader('list_mail_folders', { accountId: 'primary' });
  assert.equal(folders.isError, false, JSON.stringify(folders.content));
  const emails = await reader('list_emails', { accountId: id, mailbox: 'INBOX', query: 'Secondary' });
  assert.equal(emails.isError, false, JSON.stringify(emails.content));
  const mail = await reader('get_email', { accountId: id, uid: 101 });
  assert.equal(mail.isError, false, JSON.stringify(mail.content));
  assert.equal(mail.structuredContent.subject, extraMsg.json.subject);
  assert.ok(!JSON.stringify(mail).includes('downloadUrl'));
  // Attachment reading: binary returns metadata cleanly, text returns readable content
  const mcpPdfAtt = mail.structuredContent.attachments.find(a => a.filename === 'proposal.pdf');
  const mcpTxtAtt = mail.structuredContent.attachments.find(a => a.filename === 'notes.txt');
  assert.ok(mcpPdfAtt && mcpTxtAtt);
  const pdfRead = await reader('read_email_attachment', { accountId: id, uid: 101, attachmentIndex: mcpPdfAtt.index });
  assert.equal(pdfRead.isError, false, JSON.stringify(pdfRead.content));
  assert.equal(pdfRead.structuredContent.isText, false);
  const txtRead = await reader('read_email_attachment', { accountId: id, uid: 101, attachmentIndex: mcpTxtAtt.index });
  assert.equal(txtRead.isError, false, JSON.stringify(txtRead.content));
  assert.equal(txtRead.structuredContent.isText, true);
  assert.ok(txtRead.structuredContent.text.length > 0);
  assert.equal((await sender('read_email_attachment', { accountId: id, uid: 101, attachmentIndex: mcpTxtAtt.index })).isError, true);

  // Import email + attachment to PM task draft (requires both mail.read and pm.write + tasks_manage)
  db.run("UPDATE users SET permissions_json = ? WHERE id = 2", JSON.stringify({ tasks_manage: true }));
  assert.equal((await reader('import_email_to_task_draft', {
    accountId: id, uid: 101, attachmentIndexes: [mcpTxtAtt.index], idempotencyKey: 'imp-deny-1',
  })).isError, true);
  const draftRes = await readerPlusPm('import_email_to_task_draft', {
    accountId: id, uid: 101, attachmentIndexes: [mcpTxtAtt.index], idempotencyKey: 'imp-ok-0001',
  });
  assert.equal(draftRes.isError, false, JSON.stringify(draftRes.content));
  assert.equal(draftRes.structuredContent.fileIds.length, 1);
  assert.deepEqual((await fullMail('import_email_to_task_draft', {
    accountId: id, uid: 101, attachmentIndexes: [mcpTxtAtt.index], idempotencyKey: 'imp-ok-0001',
  })).structuredContent.fileIds, draftRes.structuredContent.fileIds);

  // Sending with fileIds, references, signatureLang, plus strict RBAC & idempotency
  const outgoing = { accountId: id, from: second.email, to: 'fixture@example.org', subject: 'MCP fixture',
    text: 'Only local SMTP', inReplyTo: '<orig-1@example.org>', references: '<root@example.org> <orig-1@example.org>',
    signatureLang: 'en', fileIds: draftRes.structuredContent.fileIds,
    confirmed: true, idempotencyKey: 'test-send-0001' };
  const before = smtps.messages.length;
  assert.equal((await reader('send_email', outgoing)).isError, true);
  assert.equal((await other('send_email', outgoing)).isError, true);
  assert.equal(await sender('send_email', outgoing, null), 202);
  assert.equal((await sender('send_email', { ...outgoing, to: 'user@example.org <other@example.org>' })).isError, true);
  assert.equal((await sender('send_email', { ...outgoing, confirmed: false })).isError, true);
  assert.equal((await sender('send_email', { ...outgoing, from: 'other@example.org' })).isError, true);
  assert.equal((await sender('send_email', { ...outgoing, password: 'forbidden' })).isError, true);
  assert.equal(smtps.messages.length, before);
  const sent = await sender('send_email', outgoing);
  assert.equal(sent.isError, false, JSON.stringify(sent.content));
  assert.equal(sent.structuredContent.ok, true);
  assert.equal(sent.structuredContent.savedSentCopy, true);
  assert.deepEqual((await sender('send_email', outgoing)).structuredContent, sent.structuredContent);
  assert.equal((await sender('send_email', { ...outgoing, text: 'Changed' })).isError, true);
  assert.equal(smtps.messages.length, before + 1);
  assert.match(smtps.messages.at(-1).from, /second@example.org/);
  assert.match(smtps.messages.at(-1).data, /In-Reply-To: <orig-1@example\.org>/);

  // Set flags & move_email via MCP
  assert.equal((await reader('set_email_flags', { accountId: id, uid: 101, seen: true })).isError, true);
  assert.equal((await sender('set_email_flags', { accountId: id, uid: 101 })).isError, true);
  const flaggedRes = await sender('set_email_flags', { accountId: id, uid: 101, seen: true, flagged: true });
  assert.equal(flaggedRes.isError, false, JSON.stringify(flaggedRes.content));
  assert.equal(secondary.mailboxes.get('INBOX').find(m => m.uid === 101)?.flags.has('\\Flagged'), true);

  assert.equal((await sender('move_email', {
    accountId: id, mailbox: 'INBOX', uid: 101, targetMailbox: 'Extra', confirmed: false, idempotencyKey: 'mv-0001-bad',
  })).isError, true);
  assert.equal((await sender('move_email', {
    accountId: id, mailbox: 'INBOX', uid: 101, targetMailbox: 'INBOX', confirmed: true, idempotencyKey: 'mv-0002-same',
  })).isError, true);
  const movedRes = await sender('move_email', {
    accountId: id, mailbox: 'INBOX', uid: 101, targetMailbox: 'Extra', confirmed: true, idempotencyKey: 'mv-0003-extra',
  });
  assert.equal(movedRes.isError, false, JSON.stringify(movedRes.content));
  assert.equal(movedRes.structuredContent.movedTo, 'Extra');
  assert.equal(secondary.mailboxes.get('INBOX').length, 0);
  assert.equal(secondary.mailboxes.get('Extra').length, 1);
  // Restore back to INBOX and reset permissions before deleting test extra box
  const movedUid = secondary.mailboxes.get('Extra')[0].uid;
  assert.equal((await sender('move_email', {
    accountId: id, mailbox: 'Extra', uid: movedUid, targetMailbox: 'INBOX', confirmed: true, idempotencyKey: 'mv-0004-back',
  })).isError, false);
  assert.equal(secondary.mailboxes.get('INBOX').length, 1);
  db.run('UPDATE users SET mfa_enabled = 0, permissions_json = ? WHERE id IN (2,3)', '{}');
  assert.equal((await apiReq(adminBox + query, 'DELETE', undefined, adminSess)).status, 200);
  assert.equal((await apiReq('/api/v1/webmail/status' + query, 'GET', undefined, aliceSess)).status, 404);
  assert.equal((await apiReq(adminBox, 'GET', undefined, adminSess)).json.account.email, 'alice@mail.smarttechllc.am');
  assert.equal((await apiReq(adminBox + '?accountId=new', 'PUT', { ...second, verifyNow: false }, adminSess)).status, 200);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM user_mail_extras WHERE user_id = 2').n, 1);

  // Super admins also use the employee editor for their own mailbox.
  assert.equal((await apiReq('/api/v1/webmail/connect', 'POST', second, adminSess)).status, 403);
  assert.equal((await apiReq('/api/v1/webmail/disconnect', 'POST', {}, adminSess)).status, 403);

  // 12. Flagging & moving messages (including to Cyrillic IMAP folder)
  const flagRes = await apiReq('/api/v1/webmail/messages/101/flags', 'POST', {
    mailbox: 'INBOX',
    flagged: true,
    seen: true,
  }, aliceSess);
  assert.equal(flagRes.status, 200, flagRes.text);
  assert.equal(imaps.mailboxes.get('INBOX')[0].flags.has('\\Flagged'), true);

  const moveRes = await apiReq('/api/v1/webmail/messages/101/move', 'POST', {
    mailbox: 'INBOX',
    targetMailbox: 'Архив-Тест',
  }, aliceSess);
  assert.equal(moveRes.status, 200, moveRes.text);
  assert.equal(imaps.mailboxes.get('INBOX').length, 0);
  assert.equal(imaps.mailboxes.get(cyrFolder).length, 1);

  // 13. Only removal of the last assigned account hides Mail.
  assert.equal((await apiReq('/api/v1/webmail/disconnect', 'DELETE', undefined, bobSess)).status, 403);
  const bobExtra = await apiReq(bobBox + '?accountId=new', 'PUT', second, adminSess);
  assert.equal(bobExtra.status, 200, bobExtra.text);
  const extraQuery = '?accountId=' + bobExtra.json.account.accountId;
  assert.equal((await apiReq(bobBox, 'DELETE', undefined, adminSess)).status, 200);
  const extraOnly = (await apiReq('/api/v1/state', 'GET', undefined, bobSess)).json.me.webmail;
  assert.equal(extraOnly.configured, true);
  assert.equal(extraOnly.email, second.email);
  assert.equal((await apiReq('/api/v1/webmail/folders' + extraQuery, 'GET', undefined, bobSess)).status, 200);
  assert.equal((await apiReq(bobBox + extraQuery, 'DELETE', undefined, manager)).status, 403);
  assert.equal((await apiReq(bobBox + extraQuery, 'DELETE', undefined, adminSess)).status, 200);
  assert.equal((await apiReq('/api/v1/state', 'GET', undefined, bobSess)).json.me.webmail.configured, false);

  // 13b. Corporate DB Contacts Directory returns all active employee & mailbox emails without secrets
  const contactsDirRes = await apiReq('/api/v1/webmail/contacts', 'GET', undefined, aliceSess);
  assert.equal(contactsDirRes.status, 200, contactsDirRes.text);
  const emailsInDir = contactsDirRes.json.contacts.map(c => c.email);
  assert.ok(emailsInDir.includes('alice@mail.smarttechllc.am'), 'Must include primary corporate mailbox');
  assert.ok(emailsInDir.includes('bob@mail.smarttechllc.am'), 'Must include active colleagues');
  assert.ok(!contactsDirRes.text.includes('AliceMail#2026!') && !contactsDirRes.text.includes('password_enc'), 'Never leak credentials');

  // 14. Soft-deleting employee revokes & wipes corporate mail credentials
  db.run('CREATE TABLE IF NOT EXISTS push_subscriptions (user_id INTEGER)');
  const delAlice = await apiReq('/api/v1/users/2', 'DELETE', { confirm: true }, adminSess);
  assert.equal(delAlice.status, 200, delAlice.text);
  const aliceAfter = db.get('SELECT status, password_enc, last_error FROM user_mail_accounts WHERE user_id = 2');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM user_mail_extras WHERE user_id = 2').n, 0);
  assert.equal(aliceAfter.status, 'revoked');
  assert.equal(aliceAfter.password_enc, null);
  assert.equal(aliceAfter.last_error, 'user_deleted');
  const dirAfterDel = await apiReq('/api/v1/webmail/contacts', 'GET', undefined, bobSess);
  assert.equal(dirAfterDel.status, 200);
  assert.equal(dirAfterDel.json.contacts.some(c => c.email === 'alice@mail.smarttechllc.am'), false, 'Deleted employee removed from DB contacts');

  // 15. verifySmtpConnection & sendMailWithSmtp preserve non-enumerable cfg.smtp.password from loadConfig()
  const smtpCfg = loadConfig({
    NODE_ENV: 'test',
    DB_PATH: dbPath,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3306',
    DB_NAME: 'webmail_test',
    DB_USER: 'root',
    DB_PASSWORD: 'test-db-password',
    SETUP_LOCKED: '1',
    SHARED_DIR: dir,
    APP_URL: 'https://bebest.am',
    DATA_ENCRYPTION_KEY: dataKey,
    AUTH_TOKEN_SECRET: authSecret,
    BACKUP_ENCRYPTION_KEY: backupKey,
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtps.port),
    SMTP_SECURE: 'true',
    SMTP_USER: 'alice@mail.smarttechllc.am',
    SMTP_PASSWORD: 'AliceSmtpSecret#2026!',
    SMTP_FROM_EMAIL: 'alice@mail.smarttechllc.am',
    SMTP_CA_FILE: certPath,
  });
  assert.equal(Object.getOwnPropertyDescriptor(smtpCfg.smtp, 'password').enumerable, false);
  const smtpVer = await verifySmtpConnection(smtpCfg);
  assert.equal(smtpVer.ok, true);
  const smtpSendNonEnum = await sendMailWithSmtp(smtpCfg.smtp, {
    to: 'bob@mail.smarttechllc.am',
    subject: 'Non-enum password preservation test',
    text: 'Body verified',
  });
  assert.equal(smtpSendNonEnum.ok, true);
});

test('Webmail Mail -> App notifications: silent initial baseline, arriving mail alert, deduplication, notifyMail opt-out & forceNotifications policy', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-webmail-notif-'));
  const tlsDir = path.join(dir, 'tls');
  fs.mkdirSync(tlsDir, { recursive: true });
  const { key: keyPath, cert: certPath } = makeSelfSignedCert(tlsDir);
  const key = fs.readFileSync(keyPath, 'utf8');
  const cert = fs.readFileSync(certPath, 'utf8');

  const rawHistorical = Buffer.from([
    'From: "Legacy Client" <legacy@example.org>',
    'To: alice@mail.smarttechllc.am',
    'Subject: Historical Unread Mail',
    'Message-ID: <legacy-101@example.org>',
    'Date: Wed, 30 Dec 2026 08:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Old message present before activation.',
  ].join('\r\n'), 'utf8');

  const imaps = await startFakeImaps({
    cert,
    key,
    validUsers: { 'alice@mail.smarttechllc.am': 'AliceSecret#2026!' },
    initialMailboxes: {
      INBOX: [{ uid: 101, flags: [], date: '30-Dec-2026 08:00:00 +0000', raw: rawHistorical }],
      Sent: [],
    },
  });
  const smtps = await startFakeSmtp({ implicitTls: { key, cert }, requireAuth: false });

  const dbPath = path.join(dir, 'webmail-notif.db');
  fs.writeFileSync(path.join(dir, '.env'), 'NODE_ENV=test\n', 'utf8');
  const cfg = loadConfig({
    NODE_ENV: 'test',
    DB_PATH: dbPath,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3306',
    DB_NAME: 'webmail_notif_test',
    DB_USER: 'root',
    DB_PASSWORD: 'test-db-password',
    SETUP_LOCKED: '1',
    SHARED_DIR: dir,
    APP_URL: 'https://bebest.am',
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    SMARTTECH_TEST_ALLOW_LOCAL_INTEGRATIONS: '1',
    SMTP_CA_FILE: certPath,
  });

  const db = openDatabase(dbPath);
  const migRes = runMigrations(db, cfg, { skipBackup: true });
  assert.equal(migRes.currentVersion, '037');

  const pw = 'TestPass#2026!';
  const pwHash = hashPasswordSync(pw);
  db.run(
    "INSERT INTO users (id, name, title, email, password_hash, access, account_status, must_change_password) VALUES (1, 'Super Admin', 'CEO', 'admin@mail.smarttechllc.am', ?, 'super_admin', 'active', 0)",
    pwHash
  );
  db.run(
    "INSERT INTO users (id, name, title, email, password_hash, access, account_status, must_change_password) VALUES (2, 'Alice', 'PM', 'alice@mail.smarttechllc.am', ?, 'employee', 'active', 0)",
    pwHash
  );

  const routes = createRoutes(db, cfg);
  const handler = createRequestHandler({ db, cfg, routes });
  const srv = http.createServer((req, res) => handler(req, res));
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
    await imaps.close();
    await smtps.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function apiReq(routePath, method = 'GET', body = undefined, { cookie = '', csrf = '' } = {}) {
    const headers = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https', 'X-Requested-With': 'fetch' };
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const ct = r.headers.get('content-type') || '';
    const text = await r.text();
    return {
      status: r.status,
      headers: r.headers,
      json: ct.includes('application/json') ? JSON.parse(text) : null,
      text,
    };
  }

  async function loginAs(email) {
    const r = await apiReq('/api/v1/login', 'POST', { email, password: pw });
    assert.equal(r.status, 200, r.text);
    const cookie = r.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
    return { cookie, csrf: r.json.csrfToken };
  }

  const adminSess = await loginAs('admin@mail.smarttechllc.am');
  const aliceSess = await loginAs('alice@mail.smarttechllc.am');

  // 1. Default system flags expose forceNotifications=true & mailNotifyEnabled=true
  const state1 = await apiReq('/api/v1/state', 'GET', undefined, aliceSess);
  assert.equal(state1.status, 200);
  assert.equal(state1.json.me.forceNotifications, true);
  assert.equal(state1.json.me.mailNotifyEnabled, true);

  // Admin configures IMAPS policy & provisions Alice's mailbox via IMAPS
  const sysSave = await apiReq('/api/v1/admin/webmail/settings', 'PUT', {
    enabled: true,
    imapHost: '127.0.0.1',
    imapPort: imaps.port,
    imapSecurity: 'tls',
    smtpHost: '127.0.0.1',
    smtpPort: smtps.port,
    smtpSecurity: 'tls',
    allowedHosts: '127.0.0.1,localhost,mail.smarttechllc.am',
    allowCustomHost: true,
  }, adminSess);
  assert.equal(sysSave.status, 200, sysSave.text);

  const prov = await apiReq('/api/v1/admin/webmail/users/2', 'PUT', {
    email: 'alice@mail.smarttechllc.am',
    password: 'AliceSecret#2026!',
    imapHost: '127.0.0.1',
    imapPort: imaps.port,
    smtpHost: '127.0.0.1',
    smtpPort: smtps.port,
    verifyNow: true,
  }, adminSess);
  assert.equal(prov.status, 200, prov.text);
  assert.equal(prov.json.verified, true, prov.text);

  // 2. First inbox check seeds historical UID 101 silently with 0 notifications and preserves \Seen
  const sync1 = await apiReq('/api/v1/webmail/sync-notifications', 'POST', {}, aliceSess);
  assert.equal(sync1.status, 200, sync1.text);
  assert.equal(sync1.json.seeded, 1, sync1.text);
  assert.equal(sync1.json.notified, 0);
  assert.equal(db.get('SELECT last_notified_uid FROM user_mail_accounts WHERE user_id = 2').last_notified_uid, 101);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = 2').n, 0);
  assert.equal(imaps.mailboxes.get('INBOX')[0].flags.has('\\Seen'), false);

  // 3. New unread incoming email (UID 102) triggers mail_received notification targeting /#mail
  const makeMail = (uid, from, subject) => ({
    uid,
    flags: new Set(),
    date: '31-Dec-2026 10:00:00 +0000',
    raw: Buffer.from([
      `From: ${from}`,
      'To: alice@mail.smarttechllc.am',
      `Subject: ${subject}`,
      `Message-ID: <msg-${uid}@example.org>`,
      'Date: Thu, 31 Dec 2026 10:00:00 +0000',
      'Content-Type: text/plain; charset=utf-8',
      '',
      `Body for ${subject}`,
    ].join('\r\n'), 'utf8'),
  });
  imaps.mailboxes.get('INBOX').push(makeMail(102, '"Partner Co" <partner@example.org>', 'Urgent Invoice #102'));

  // Cooldown prevents flooding IMAP immediately after baseline check
  const syncCool = await apiReq('/api/v1/webmail/sync-notifications', 'POST', {}, aliceSess);
  assert.equal(syncCool.status, 200);
  assert.equal(syncCool.json.checked, 0);

  // Age sync timestamp past 15s cooldown -> notification fires targeting /#mail without setting \Seen
  db.run("UPDATE user_mail_accounts SET last_inbox_sync_at = datetime('now', '-60 seconds') WHERE user_id = 2");
  const sync2 = await apiReq('/api/v1/webmail/sync-notifications', 'POST', {}, aliceSess);
  assert.equal(sync2.status, 200, sync2.text);
  assert.equal(sync2.json.notified, 1, `${sync2.text} | dbNotifs=${JSON.stringify(db.all('SELECT * FROM notifications'))}`);
  const notifRow = db.get("SELECT * FROM notifications WHERE user_id = 2 AND type = 'mail_received' ORDER BY id DESC LIMIT 1");
  assert.ok(notifRow);
  assert.equal(notifRow.target_url, '/#mail');
  assert.match(notifRow.body, /Urgent Invoice #102/);
  // Must stay unread (\Seen NOT added) in IMAP
  assert.equal(imaps.mailboxes.get('INBOX').find(m => m.uid === 102).flags.has('\\Seen'), false);

  // Repeat force check never double-notifies because last_notified_uid already claimed 102
  const syncDup = await routes.runWebmailInboxSyncSweep({ force: true, userId: 2 });
  assert.equal(syncDup.notified, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM notifications WHERE user_id = 2 AND type = 'mail_received'").n, 1);

  // 4. Interactive INBOX view updates baseline so viewed messages (UID 103) are not re-notified by sweep
  imaps.mailboxes.get('INBOX').push(makeMail(103, '"Team Lead" <lead@example.org>', 'Viewed Live #103'));
  const msgList = await apiReq('/api/v1/webmail/messages?mailbox=INBOX&page=1', 'GET', undefined, aliceSess);
  assert.equal(msgList.status, 200, msgList.text);
  assert.equal(db.get('SELECT last_notified_uid FROM user_mail_accounts WHERE user_id = 2').last_notified_uid, 103);
  const syncAfterView = await routes.runWebmailInboxSyncSweep({ force: true, userId: 2 });
  assert.equal(syncAfterView.notified, 0);

  // 5. Preference opt-out (notifyMail = false) suppresses Mail -> App notifications while preserving tasks
  const prefOff = await apiReq('/api/v1/notifications/preferences', 'PUT', {
    enabled: true,
    notifyMail: false,
  }, aliceSess);
  assert.equal(prefOff.status, 200, prefOff.text);
  assert.equal(prefOff.json.preferences.notifyMail, false);
  const pushSt = await apiReq('/api/v1/push/status', 'GET', undefined, aliceSess);
  assert.equal(pushSt.json.notifyMail, false);

  imaps.mailboxes.get('INBOX').push(makeMail(104, '"Noisy List" <news@example.org>', 'Suppressed #104'));
  db.run("UPDATE user_mail_accounts SET last_inbox_sync_at = datetime('now', '-60 seconds') WHERE user_id = 2");
  const syncOptOut = await apiReq('/api/v1/webmail/sync-notifications', 'POST', {}, aliceSess);
  assert.equal(syncOptOut.status, 200);
  assert.equal(syncOptOut.json.notified, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM notifications WHERE user_id = 2 AND type = 'mail_received'").n, 1);

  // Re-enable notifyMail and verify UID 105 notifies via background employee_presence sweep (no userId arg!)
  assert.equal((await apiReq('/api/v1/notifications/preferences', 'PUT', { enabled: true, notifyMail: true }, aliceSess)).status, 200);
  db.run(
    "INSERT OR REPLACE INTO employee_presence (user_id, last_login_at, last_heartbeat_at, last_activity_at, last_online_at, disconnected_at) VALUES (2, ?, ?, ?, ?, NULL)",
    Date.now(), Date.now(), Date.now(), Date.now()
  );
  imaps.mailboxes.get('INBOX').push(makeMail(105, '"Client X" <x@example.org>', 'Re-enabled #105'));
  const bgSweep = await routes.runWebmailInboxSyncSweep({ force: true });
  // Both unseen mails since last_notified_uid=103 (104 & 105) coalesce into one batch notification row
  assert.equal(bgSweep.notified, 2);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM notifications WHERE user_id = 2 AND type = 'mail_received'").n, 2);

  // 6. Admin settings expose per-employee readiness and can disable mailNotifyEnabled & forceNotifications
  const adminList = await apiReq('/api/v1/admin/webmail/settings', 'GET', undefined, adminSess);
  assert.equal(adminList.status, 200);
  const aliceAdminEntry = adminList.json.accounts.find(u => Number(u.userId || u.id) === 2);
  assert.ok(aliceAdminEntry?.notifStatus, adminList.text);
  assert.equal(aliceAdminEntry.notifStatus.enabled, true);
  assert.equal(aliceAdminEntry.notifStatus.notifyMail, true);
  assert.equal(aliceAdminEntry.notifStatus.mobileRegistered, false);
  assert.equal(aliceAdminEntry.notifStatus.webPushCount, 0);

  const adminToggleOff = await apiReq('/api/v1/admin/webmail/settings', 'PUT', {
    mailNotifyEnabled: false,
    forceNotifications: false,
  }, adminSess);
  assert.equal(adminToggleOff.status, 200);
  assert.equal(adminToggleOff.json.settings.mailNotifyEnabled, false);
  assert.equal(adminToggleOff.json.settings.forceNotifications, false);

  const stateAfterOff = await apiReq('/api/v1/state', 'GET', undefined, aliceSess);
  assert.equal(stateAfterOff.json.me.forceNotifications, false);
  assert.equal(stateAfterOff.json.me.mailNotifyEnabled, false);

  imaps.mailboxes.get('INBOX').push(makeMail(106, '"Paused" <p@example.org>', 'Paused Global #106'));
  const syncDisabled = await apiReq('/api/v1/webmail/sync-notifications', 'POST', {}, aliceSess);
  assert.equal(syncDisabled.json.skipped, 'disabled');
  assert.equal(syncDisabled.json.notified, 0);
});

test('Shared company mailbox for MCP: threads with reply detection, working-day SLA filter, draft creation, XLSX attachment extraction, project linking, send OFF & personal mailboxes excluded by default', async t => {
  const { createRequire } = await import('node:module');
  const XLSX = createRequire(import.meta.url)('../../public/js/vendor/sheetjs.js');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-shared-mail-'));
  const tlsDir = path.join(dir, 'tls');
  fs.mkdirSync(tlsDir, { recursive: true });
  const { key: keyPath, cert: certPath } = makeSelfSignedCert(tlsDir);
  const key = fs.readFileSync(keyPath, 'utf8');
  const cert = fs.readFileSync(certPath, 'utf8');

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['Документ', 'Дата', 'Сумма AMD'],
    ['Акт сдачи-приёмки №14', '2026-12-28', 1850000],
  ]), 'Смета');
  const xlsxB64 = Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })).toString('base64').replace(/.{1,76}/g, '$&\r\n');

  const clientNoReplyDate = new Date(Date.now() - 4 * 24 * 3600_000).toUTCString();
  const clientRepliedDate = new Date(Date.now() - 4 * 24 * 3600_000).toUTCString();
  const replySentDate = new Date(Date.now() - 3 * 24 * 3600_000).toUTCString();

  const boundary = '----=_PartSharedAct_1234';
  const rawUnansweredClient = Buffer.from([
    'From: "Заказчик Бедек" <client@bedek.am>',
    'To: info@smarttechllc.am',
    'Subject: =?UTF-8?B?' + Buffer.from('Бедек Давиташен — Акт №14', 'utf8').toString('base64') + '?=',
    'Message-ID: <client-unanswered-101@bedek.am>',
    `Date: ${clientNoReplyDate}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Добрый день! Просим проверить акт выполненных работ во вложении.',
    `--${boundary}`,
    'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; name="act14.xlsx"',
    'Content-Disposition: attachment; filename="act14.xlsx"',
    'Content-Transfer-Encoding: base64',
    '',
    xlsxB64,
    `--${boundary}--`,
  ].join('\r\n'), 'utf8');

  const rawRepliedClient = Buffer.from([
    'From: "Client Two" <partner@example.org>',
    'To: info@smarttechllc.am',
    'Subject: Commercial Proposal Check',
    'Message-ID: <client-replied-102@example.org>',
    `Date: ${clientRepliedDate}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Please confirm estimate.',
  ].join('\r\n'), 'utf8');

  const rawSentReply = Buffer.from([
    'From: "SmartTech Info" <info@smarttechllc.am>',
    'To: partner@example.org',
    'Subject: Re: Commercial Proposal Check',
    'Message-ID: <company-reply-201@smarttechllc.am>',
    'In-Reply-To: <client-replied-102@example.org>',
    'References: <client-replied-102@example.org>',
    `Date: ${replySentDate}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Confirmed, sent revised schedule.',
  ].join('\r\n'), 'utf8');

  const imaps = await startFakeImaps({
    cert,
    key,
    validUsers: {
      'info@smarttechllc.am': 'CompanyAppSecret#2026!',
      'alice@mail.smarttechllc.am': 'AlicePersonalSecret#2026!',
    },
    initialMailboxes: {
      INBOX: [
        { uid: 101, flags: [], date: '28-Dec-2026 09:00:00 +0000', raw: rawUnansweredClient },
        { uid: 102, flags: [], date: '28-Dec-2026 10:00:00 +0000', raw: rawRepliedClient },
      ],
      Sent: [
        { uid: 201, flags: ['\\Seen'], date: '29-Dec-2026 10:00:00 +0000', raw: rawSentReply },
      ],
      Drafts: [],
    },
  });
  const smtps = await startFakeSmtp({ implicitTls: { key, cert }, requireAuth: false });

  const dbPath = path.join(dir, 'shared-mail.db');
  fs.writeFileSync(path.join(dir, '.env'), 'NODE_ENV=test\n', 'utf8');
  const cfg = loadConfig({
    NODE_ENV: 'test',
    DB_PATH: dbPath,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3306',
    DB_NAME: 'shared_mail_test',
    DB_USER: 'root',
    DB_PASSWORD: 'test-db-password',
    SETUP_LOCKED: '1',
    SHARED_DIR: dir,
    APP_URL: 'https://bebest.am',
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    SMARTTECH_TEST_ALLOW_LOCAL_INTEGRATIONS: '1',
    SMTP_CA_FILE: certPath,
  });

  const db = openDatabase(dbPath);
  const migRes = runMigrations(db, cfg, { skipBackup: true });
  assert.equal(migRes.currentVersion, '037');

  const pw = 'TestPass#2026!';
  const pwHash = hashPasswordSync(pw);
  db.run(
    "INSERT INTO users (id, name, title, email, password_hash, access, account_status, must_change_password, mfa_enabled) VALUES (1, 'Super Admin', 'CEO', 'admin@smarttechllc.am', ?, 'super_admin', 'active', 0, 0)",
    pwHash
  );
  db.run(
    "INSERT INTO users (id, name, title, email, password_hash, access, account_status, must_change_password, mfa_enabled) VALUES (2, 'Alice PM', 'PM', 'alice@mail.smarttechllc.am', ?, 'manager', 'active', 0, 0)",
    pwHash
  );
  db.run(
    "INSERT INTO projects (id, name, client, status, owner_id, cloud_folder) VALUES (1, 'Бедек Давиташен', 'Bedek LLC', 'active', 2, '/Project/Projects/Bedek')"
  );
  db.run("INSERT INTO project_members (project_id, user_id, role) VALUES (1, 2, 'lead')");
  db.run(
    "INSERT INTO tasks (id, project_id, title, status, priority, assignee_id, created_by) VALUES (1, 1, 'Проверка акта №14', 'progress', 'high', 2, 1)"
  );

  const routes = createRoutes(db, cfg);
  const handler = createRequestHandler({ db, cfg, routes });
  const srv = http.createServer((req, res) => handler(req, res));
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
    await imaps.close();
    await smtps.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function apiReq(routePath, method = 'GET', body = undefined, sess = {}) {
    const headers = { Host: 'bebest.am', 'X-Forwarded-Proto': 'https', 'X-Requested-With': 'fetch' };
    if (sess.cookie) headers.Cookie = sess.cookie;
    if (sess.csrf) headers['X-CSRF-Token'] = sess.csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, headers: r.headers, text, json: ct.includes('application/json') ? JSON.parse(text) : null };
  }

  async function loginAs(email) {
    const r = await apiReq('/api/v1/login', 'POST', { email, password: pw });
    assert.equal(r.status, 200, r.text);
    const cookie = r.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
    return { cookie, csrf: r.json.csrfToken };
  }

  const adminSess = await loginAs('admin@smarttechllc.am');
  const aliceSess = await loginAs('alice@mail.smarttechllc.am');
  db.run('UPDATE users SET mfa_enabled = 1 WHERE id IN (1, 2)');

  // Personal mailbox configured for Alice must NOT leak into MCP when shared company policy is active
  await apiReq('/api/v1/admin/webmail/settings', 'PUT', {
    enabled: true, imapHost: '127.0.0.1', imapPort: imaps.port, imapSecurity: 'tls',
    smtpHost: '127.0.0.1', smtpPort: smtps.port, smtpSecurity: 'tls', allowedHosts: '127.0.0.1,mail.smarttechllc.am',
  }, adminSess);
  await apiReq('/api/v1/admin/webmail/users/2', 'PUT', {
    email: 'alice@mail.smarttechllc.am', password: 'AlicePersonalSecret#2026!', verifyNow: true,
  }, adminSess);

  // Only Super Admin configures Shared Company Mailbox with separate app password; mcpSendEnabled defaults to FALSE
  assert.equal((await apiReq('/api/v1/admin/webmail/company-mailbox', 'PUT', {
    enabled: true, email: 'info@smarttechllc.am', password: 'CompanyAppSecret#2026!',
  }, aliceSess)).status, 403);

  const compSave = await apiReq('/api/v1/admin/webmail/company-mailbox', 'PUT', {
    enabled: true,
    email: 'info@smarttechllc.am',
    displayName: 'SmartTech Info Desk',
    username: 'info@smarttechllc.am',
    password: 'CompanyAppSecret#2026!',
    imapHost: '127.0.0.1',
    imapPort: imaps.port,
    imapSecurity: 'tls',
    smtpHost: '127.0.0.1',
    smtpPort: smtps.port,
    smtpSecurity: 'tls',
    verifyNow: true,
  }, adminSess);
  assert.equal(compSave.status, 200, compSave.text);
  assert.equal(compSave.json.verified, true);
  assert.equal(compSave.json.companyMailbox.mcpSendEnabled, false, 'MCP sending must be OFF by default');
  assert.equal(compSave.json.companyMailbox.mcpAllowPersonalMailboxes, false, 'Personal mailboxes must be excluded by default');
  assert.ok(!compSave.text.includes('CompanyAppSecret#2026!'), 'Password must never appear in HTTP response');

  db.run("UPDATE mcp_settings SET enabled = 1, allowed_roles_json = ?, allowed_scopes_json = ? WHERE id = 1",
    JSON.stringify(['super_admin', 'manager', 'employee']),
    JSON.stringify(['pm.read', 'pm.write', 'mail.read', 'mail.send'])
  );

  const tok = 'stpm_mcpa_' + crypto.randomBytes(36).toString('base64url');
  db.run("INSERT INTO mcp_connections(user_id, client_id, scopes) VALUES (2, 'claude', 'pm.read pm.write mail.read mail.send')");
  const cid = db.get('SELECT max(id) AS id FROM mcp_connections').id;
  db.run("INSERT INTO mcp_tokens(connection_id, user_id, token_type, token_hash, scopes, expires_at) VALUES (?, 2, 'access', ?, 'pm.read pm.write mail.read mail.send', datetime('now','+1 hour'))",
    cid, crypto.createHash('sha256').update(tok).digest('hex'));

  async function mcpCall(name, args = {}) {
    const rpc = name ? { method: 'tools/call', params: { name, arguments: args } } : { method: 'tools/list' };
    const r = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...rpc }),
    });
    const j = await r.json();
    assert.equal(r.status, 200, JSON.stringify(j));
    return j.result;
  }

  // 1. tools/list excludes send_email by default; list_mailboxes returns ONLY shared company mailbox
  const listedTools = (await mcpCall(null)).tools.map(x => x.name);
  assert.equal(listedTools.includes('send_email'), false, 'send_email must be hidden when disabled by default');
  assert.ok(listedTools.includes('list_email_threads'));
  assert.ok(listedTools.includes('create_email_draft'));
  assert.ok(listedTools.includes('link_email_to_project'));

  const mboxes = await mcpCall('list_mailboxes');
  assert.equal(mboxes.isError, false, JSON.stringify(mboxes));
  assert.equal(mboxes.structuredContent.accounts.length, 1);
  assert.equal(mboxes.structuredContent.accounts[0].accountId, 'company');
  assert.equal(mboxes.structuredContent.accounts[0].email, 'info@smarttechllc.am');
  assert.equal((await mcpCall('list_emails', { accountId: 'primary' })).isError, true, 'Personal mailbox access must be rejected');

  // 2. Thread analysis accurately detects answered vs unanswered > 1 working day
  const allThreads = await mcpCall('list_email_threads', { accountId: 'company' });
  assert.equal(allThreads.isError, false, JSON.stringify(allThreads));
  assert.equal(allThreads.structuredContent.items.length, 2);
  const answeredThread = allThreads.structuredContent.items.find(x => x.messageId === '<client-replied-102@example.org>');
  const pendingThread = allThreads.structuredContent.items.find(x => x.messageId === '<client-unanswered-101@bedek.am>');
  assert.ok(answeredThread && pendingThread);
  assert.equal(answeredThread.answered, true);
  assert.equal(answeredThread.awaitingReply, false);
  assert.equal(pendingThread.answered, false);
  assert.equal(pendingThread.awaitingReply, true);
  assert.ok(pendingThread.unansweredWorkingDays >= 1);

  const overdueThreads = await mcpCall('list_email_threads', { accountId: 'company', unansweredOnly: true, minWorkingDays: 1 });
  assert.equal(overdueThreads.structuredContent.items.length, 1);
  assert.equal(overdueThreads.structuredContent.items[0].senderEmail, 'client@bedek.am');

  // 3. Extract XLSX attachment from shared company email
  const attXlsx = await mcpCall('read_email_attachment', { accountId: 'company', uid: 101, attachmentIndex: 0 });
  assert.equal(attXlsx.isError, false, JSON.stringify(attXlsx));
  assert.equal(attXlsx.structuredContent.kind, 'spreadsheet');
  assert.match(attXlsx.structuredContent.text, /1850000/);

  // 4. Create draft in Drafts folder without sending externally via SMTP
  const beforeSmtpCount = smtps.messages.length;
  const draftRes = await mcpCall('create_email_draft', {
    accountId: 'company',
    to: 'client@bedek.am',
    subject: 'Re: Бедек Давиташен — Акт №14',
    text: 'Добрый день! Акт №14 проверен, сумма 1 850 000 AMD подтверждена.',
    inReplyTo: '<client-unanswered-101@bedek.am>',
    idempotencyKey: 'draft-bedek-101',
  });
  assert.equal(draftRes.isError, false, JSON.stringify(draftRes));
  assert.equal(draftRes.structuredContent.saved, true);
  assert.equal(smtps.messages.length, beforeSmtpCount, 'Draft creation must never send SMTP');
  assert.equal(imaps.mailboxes.get('Drafts').length, 1);
  assert.equal(imaps.mailboxes.get('Drafts')[0].flags.has('\\Draft'), true);

  // 5. Link email to project and task, verify visible in get_project, get_task, and list_project_emails
  const linkRes = await mcpCall('link_email_to_project', {
    accountId: 'company',
    mailbox: 'INBOX',
    uid: 101,
    projectId: 1,
    taskId: 1,
    note: 'Акт №14 по объекту Бедек Давиташен',
  });
  assert.equal(linkRes.isError, false, JSON.stringify(linkRes));
  const projGot = await mcpCall('get_project', { projectId: 1 });
  assert.equal(projGot.structuredContent.cloudFolder, '/Project/Projects/Bedek');
  assert.equal(projGot.structuredContent.linkedEmails.length, 1);
  assert.equal(projGot.structuredContent.linkedEmails[0].fromAddress, 'client@bedek.am');
  const taskGot = await mcpCall('get_task', { taskId: 1 });
  assert.equal(taskGot.structuredContent.linkedEmails.length, 1);

  // 6. Calling send_email when mcpSendEnabled=false fails cleanly; enabling unlocks company send ONLY
  const sendBlocked = await mcpCall('send_email', {
    accountId: 'company', from: 'info@smarttechllc.am', to: 'client@bedek.am',
    subject: 'Test', text: 'Should be blocked', confirmed: true, idempotencyKey: 'send-blocked-1',
  });
  assert.equal(sendBlocked.isError, true);
  assert.match(sendBlocked.content[0].text, /MAIL_SEND_DISABLED/);

  await apiReq('/api/v1/admin/webmail/company-mailbox', 'PUT', { mcpSendEnabled: true }, adminSess);
  assert.ok((await mcpCall(null)).tools.some(x => x.name === 'send_email'));
  const sentCompany = await mcpCall('send_email', {
    accountId: 'company', from: 'info@smarttechllc.am', to: 'client@bedek.am',
    subject: 'Re: Акт №14', text: 'Confirmed by company.', confirmed: true, idempotencyKey: 'send-company-ok-1',
  });
  assert.equal(sentCompany.isError, false, JSON.stringify(sentCompany));
  assert.equal(smtps.messages.length, beforeSmtpCount + 1);

  // 7. Audit log records MCP calls cleanly and never leaks app password
  const audits = db.all("SELECT action, details_json FROM audit_logs WHERE action LIKE 'mcp.tool.%' OR action LIKE 'webmail.company%'");
  assert.ok(audits.some(a => a.action === 'mcp.tool.list_email_threads'));
  assert.ok(audits.some(a => a.action === 'mcp.tool.create_email_draft'));
  assert.ok(audits.some(a => a.action === 'mcp.tool.link_email_to_project'));
  assert.ok(!JSON.stringify(audits).includes('CompanyAppSecret#2026!'));
});
