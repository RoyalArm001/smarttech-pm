// Pure zero-dependency IMAP4rev1 TCP/TLS client for corporate Webmail.
// Handles literal {N}\r\n framing cleanly in binary buffers, Modified UTF-7 folder names,
// RFC 6154 SPECIAL-USE folder roles, DNS-pinned SSRF checks, and safe bounded fetches.
import net from 'node:net';
import tls from 'node:tls';
import { isPrivateOrReservedIp, resolvePinned } from '../integrations/integrations-net.mjs';
import { HttpError } from '../core/validation.mjs';
import { decodeHeaderWords, parseAddressList } from './webmail-mime.mjs';

const DEFAULT_MAX_RESPONSE_BYTES = 25 * 1024 * 1024; // 25 MiB cap per IMAP command

export function decodeModifiedUtf7(input) {
  const s = String(input || '');
  if (!s.includes('&')) return s;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '&') {
      out += s[i];
      continue;
    }
    const end = s.indexOf('-', i + 1);
    if (end === -1) {
      out += s.slice(i);
      break;
    }
    const token = s.slice(i + 1, end);
    if (token === '') {
      out += '&';
    } else {
      try {
        const b64 = token.replace(/,/g, '/');
        const raw = Buffer.from(b64, 'base64');
        // IMAP Modified UTF-7 is UTF-16BE
        for (let j = 0; j + 1 < raw.length; j += 2) {
          out += String.fromCharCode((raw[j] << 8) | raw[j + 1]);
        }
      } catch {
        out += `&${token}-`;
      }
    }
    i = end;
  }
  return out;
}

export function encodeModifiedUtf7(input) {
  const s = String(input || '');
  let out = '';
  let nonAscii = '';
  const flushNonAscii = () => {
    if (!nonAscii) return;
    const be = Buffer.alloc(nonAscii.length * 2);
    for (let i = 0; i < nonAscii.length; i++) {
      be.writeUInt16BE(nonAscii.charCodeAt(i), i * 2);
    }
    out += `&${be.toString('base64').replace(/=+$/, '').replace(/\//g, ',')}-`;
    nonAscii = '';
  };
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if (code === 0x26) {
      flushNonAscii();
      out += '&-';
    } else if (code >= 0x20 && code <= 0x7e) {
      flushNonAscii();
      out += ch;
    } else {
      nonAscii += ch;
    }
  }
  flushNonAscii();
  return out;
}

function imapAtomOrString(val) {
  const s = String(val ?? '').replace(/[\r\n\0]/g, '');
  const escaped = s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function sanitizeSearchTerm(val) {
  return String(val || '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 180);
}

/** Parses one IMAP response buffer into segments: lines of { text, literals: Buffer[] }. */
function findCompleteLineOrLiteral(buf) {
  const crlf = buf.indexOf(Buffer.from('\r\n'));
  if (crlf === -1) return null;
  return crlf;
}

class ImapConnection {
  constructor(opts) {
    this.host = String(opts.host || '').trim();
    this.port = Number(opts.port) || 993;
    this.security = String(opts.security || 'tls').toLowerCase();
    this.user = String(opts.user || '').replace(/[\r\n\0]/g, '');
    this.password = String(opts.password || '').replace(/[\r\n\0]/g, '');
    this.ca = opts.ca || '';
    this.timeoutMs = Math.max(3000, Number(opts.timeoutMs) || 20_000);
    this.allowLocalInTest = Boolean(opts.allowLocalInTest);
    this.socket = null;
    this.rawBuf = Buffer.alloc(0);
    this.tagSeq = 0;
    this.pending = null;
    this.closed = false;
    this.capabilities = new Set();
    this.maxBytes = opts.maxBytes || DEFAULT_MAX_RESPONSE_BYTES;
    this.accumulatedBytes = 0;
    this.curResponse = { lines: [], literals: [] };
    this.needLiteralBytes = 0;
    this.waitingGreeting = false;
    this.waitingTag = '';
    this.waitingContinuation = false;
  }

  _tlsOptions(pinnedIp, sock = undefined) {
    const o = {
      host: pinnedIp || this.host,
      port: this.port,
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
    };
    if (!net.isIP(this.host)) o.servername = this.host;
    if (this.ca) o.ca = [...tls.rootCertificates, this.ca];
    if (sock) o.socket = sock;
    return o;
  }

  _attach(sock) {
    this.socket = sock;
    sock.setTimeout(this.timeoutMs, () => this._fail(new HttpError(504, 'Превышено время ожидания почтового сервера IMAP', 'IMAP_TIMEOUT')));
    sock.on('data', chunk => this._onData(chunk));
    sock.on('error', err => this._fail(err));
    sock.on('close', () => {
      if (!this.closed) this._fail(new Error('IMAP connection closed unexpectedly'));
    });
  }

  _fail(err) {
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      p.reject(err);
    }
    this.close();
  }

  _onData(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.accumulatedBytes += buf.length;
    if (this.accumulatedBytes > this.maxBytes) {
      this._fail(new HttpError(413, 'Ответ IMAP-сервера превышает допустимый лимит размера', 'IMAP_TOO_LARGE'));
      return;
    }
    this.rawBuf = this.rawBuf.length ? Buffer.concat([this.rawBuf, buf]) : buf;
    this._drain();
  }

  _drain() {
    while (this.rawBuf.length > 0 && this.pending) {
      if (this.needLiteralBytes > 0) {
        if (this.rawBuf.length < this.needLiteralBytes) return;
        const lit = this.rawBuf.subarray(0, this.needLiteralBytes);
        this.rawBuf = this.rawBuf.subarray(this.needLiteralBytes);
        this.needLiteralBytes = 0;
        this.curResponse.literals.push(lit);
        continue;
      }
      const eol = findCompleteLineOrLiteral(this.rawBuf);
      if (eol === -1 || eol === null) return;
      const lineBuf = this.rawBuf.subarray(0, eol);
      this.rawBuf = this.rawBuf.subarray(eol + 2);
      const line = lineBuf.toString('latin1');

      if (this.waitingContinuation && line.startsWith('+')) {
        const p = this.pending;
        this.pending = null;
        this.waitingContinuation = false;
        p.resolve(line);
        return;
      }

      // Check for trailing literal marker {123} or {123+}
      const litM = /\{(\d+)\+?\}$/.exec(line);
      this.curResponse.lines.push(line);
      if (litM) {
        this.needLiteralBytes = Number(litM[1]);
        continue;
      }

      if (this.waitingGreeting && line.startsWith('* ')) {
        if (line.toUpperCase().startsWith('* PREAUTH') || line.toUpperCase().startsWith('* OK')) {
          const capM = /\[CAPABILITY ([^\]]+)\]/i.exec(line);
          if (capM) {
            for (const c of capM[1].split(/\s+/)) this.capabilities.add(c.toUpperCase());
          }
          const p = this.pending;
          this.pending = null;
          this.waitingGreeting = false;
          p.resolve(line);
          return;
        }
        this._fail(new HttpError(502, `IMAP rejected connection: ${line.slice(0, 120)}`, 'IMAP_REJECTED'));
        return;
      }

      if (this.waitingTag && line.startsWith(`${this.waitingTag} `)) {
        const rest = line.slice(this.waitingTag.length + 1).trim();
        const spaceIdx = rest.indexOf(' ');
        const statusWord = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).toUpperCase();
        const msgText = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trim();
        const res = {
          status: statusWord,
          message: msgText,
          lines: this.curResponse.lines,
          literals: this.curResponse.literals,
        };
        this.curResponse = { lines: [], literals: [] };
        this.waitingTag = '';
        const p = this.pending;
        this.pending = null;
        if (statusWord === 'OK') {
          p.resolve(res);
        } else {
          const err = new HttpError(statusWord === 'NO' ? 401 : 502, msgText || `IMAP ${statusWord}`, `IMAP_${statusWord}`);
          p.reject(err);
        }
        return;
      }
    }
  }

  async connect() {
    if (!this.host) throw new HttpError(400, 'IMAP хост не настроен');
    const isLoop = ['127.0.0.1', '::1', 'localhost'].includes(this.host.toLowerCase());
    if (this.security === 'plain' && !(this.allowLocalInTest && isLoop)) {
      throw new HttpError(400, 'Незашифрованный IMAP разрешён только для локального теста; используйте TLS или STARTTLS');
    }
    const pinned = await resolvePinned(
      this.host,
      { isTest: this.allowLocalInTest, integrations: { allowLocalInTest: this.allowLocalInTest } },
      { allowTestLoopback: this.allowLocalInTest }
    );
    const pinnedIp = pinned.address;
    if (isPrivateOrReservedIp(pinnedIp) && !(this.allowLocalInTest && isLoop)) {
      throw new HttpError(403, 'Запрещено подключение к внутреннему адресу IMAP (SSRF)');
    }

    await new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.waitingGreeting = true;
      const onConnectErr = err => this._fail(err);
      if (this.security === 'tls') {
        const sock = tls.connect(this._tlsOptions(pinnedIp), () => { sock.off('error', onConnectErr); });
        sock.once('error', onConnectErr);
        this._attach(sock);
      } else {
        const sock = net.connect({ host: pinnedIp, port: this.port }, () => { sock.off('error', onConnectErr); });
        sock.once('error', onConnectErr);
        this._attach(sock);
      }
    });

    if (this.capabilities.size === 0) {
      await this._refreshCapabilities();
    }
    if (this.security === 'starttls') {
      if (!this.capabilities.has('STARTTLS')) {
        throw new HttpError(502, 'IMAP-сервер не поддерживает STARTTLS', 'IMAP_NO_STARTTLS');
      }
      await this.cmd('STARTTLS');
      await new Promise((resolve, reject) => {
        const plain = this.socket;
        plain.removeAllListeners('data');
        plain.removeAllListeners('close');
        plain.removeAllListeners('error');
        plain.removeAllListeners('timeout');
        plain.setTimeout(0);
        const onErr = err => reject(err);
        const sec = tls.connect(this._tlsOptions(pinnedIp, plain), () => {
          sec.off('error', onErr);
          resolve();
        });
        sec.once('error', onErr);
        this._attach(sec);
      });
      await this._refreshCapabilities();
    }
  }

  async _refreshCapabilities() {
    const res = await this.cmd('CAPABILITY');
    this.capabilities.clear();
    for (const ln of res.lines) {
      if (ln.toUpperCase().startsWith('* CAPABILITY ')) {
        for (const c of ln.slice(13).trim().split(/\s+/)) {
          if (c) this.capabilities.add(c.toUpperCase());
        }
      }
    }
  }

  cmd(commandStr) {
    if (this.closed || !this.socket) return Promise.reject(new Error('IMAP socket is not open'));
    this.accumulatedBytes = 0;
    this.curResponse = { lines: [], literals: [] };
    const tag = `A${String(++this.tagSeq).padStart(4, '0')}`;
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.waitingTag = tag;
      this.socket.write(`${tag} ${commandStr}\r\n`);
    });
  }

  async login() {
    const uBuf = Buffer.from(this.user, 'utf8');
    const pBuf = Buffer.from(this.password, 'utf8');
    const needsLiteral = /[\x00-\x1f\x7f-\xff"\\]/.test(this.user) || /[\x00-\x1f\x7f-\xff"\\]/.test(this.password);
    if (!needsLiteral) {
      try {
        const res = await this.cmd(`LOGIN ${imapAtomOrString(this.user)} ${imapAtomOrString(this.password)}`);
        const capM = /\[CAPABILITY ([^\]]+)\]/i.exec(res.message || '');
        if (capM) {
          this.capabilities.clear();
          for (const c of capM[1].split(/\s+/)) this.capabilities.add(c.toUpperCase());
        }
        return res;
      } catch (err) {
        if (err?.code === 'IMAP_NO') {
          throw new HttpError(401, 'Неверный логин или пароль почтового ящика', 'MAIL_AUTH_FAILED');
        }
        throw err;
      }
    }

    // Literal LOGIN for Unicode passwords / special chars
    const tag = `A${String(++this.tagSeq).padStart(4, '0')}`;
    this.accumulatedBytes = 0;
    this.curResponse = { lines: [], literals: [] };
    try {
      await new Promise((resolve, reject) => {
        this.pending = { resolve, reject };
        this.waitingContinuation = true;
        this.socket.write(`${tag} LOGIN {${uBuf.length}}\r\n`);
      });
      await new Promise((resolve, reject) => {
        this.pending = { resolve, reject };
        this.waitingContinuation = true;
        this.socket.write(Buffer.concat([uBuf, Buffer.from(` {${pBuf.length}}\r\n`)]));
      });
      return await new Promise((resolve, reject) => {
        this.pending = { resolve, reject };
        this.waitingTag = tag;
        this.socket.write(Buffer.concat([pBuf, Buffer.from('\r\n')]));
      });
    } catch (err) {
      if (err?.code === 'IMAP_NO') {
        throw new HttpError(401, 'Неверный логин или пароль почтового ящика', 'MAIL_AUTH_FAILED');
      }
      throw err;
    }
  }

  async appendMessage(mailbox, rawMimeStr, flags = ['\\Seen']) {
    const mboxAtom = imapAtomOrString(encodeModifiedUtf7(mailbox));
    const buf = Buffer.from(String(rawMimeStr || ''), 'utf8');
    const tag = `A${String(++this.tagSeq).padStart(4, '0')}`;
    this.accumulatedBytes = 0;
    this.curResponse = { lines: [], literals: [] };
    await new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.waitingContinuation = true;
      this.socket.write(`${tag} APPEND ${mboxAtom} (${flags.join(' ')}) {${buf.length}}\r\n`);
    });
    return await new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.waitingTag = tag;
      this.socket.write(Buffer.concat([buf, Buffer.from('\r\n')]));
    });
  }

  async logoutAndClose() {
    if (!this.closed && this.socket) {
      try {
        this.pending = null;
        this.socket.write(`A${String(++this.tagSeq).padStart(4, '0')} LOGOUT\r\n`);
      } catch { /* ignore */ }
    }
    this.close();
  }

  close() {
    this.closed = true;
    try { this.socket?.end(); } catch { /* ignore */ }
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.socket = null;
  }
}

const CANONICAL_LEAF_PRIORITY = {
  inbox: ['inbox'],
  sent: ['sent', 'sent items', 'sent messages', 'отправленные'],
  drafts: ['drafts', 'draft', 'черновики'],
  trash: ['trash', 'deleted', 'deleted items', 'deleted messages', 'корзина', 'bin'],
  junk: ['junk', 'spam', 'junk email', 'junk e-mail', 'спам'],
  archive: ['archive', 'archives', 'all mail', 'архив'],
};

const SPECIAL_ATTR_BY_ROLE = {
  sent: '\\SENT',
  drafts: '\\DRAFTS',
  trash: '\\TRASH',
  junk: '\\JUNK',
  archive: '\\ARCHIVE',
};

function hasMatchingSpecialAttr(role, attrs = []) {
  const expected = SPECIAL_ATTR_BY_ROLE[role];
  return Boolean(expected && attrs.some(a => String(a).toUpperCase() === expected));
}

function rankSpecialFolderCandidate(item) {
  const clean = decodeModifiedUtf7(item.id || item.rawName || item.path || '').toLowerCase();
  const leaf = clean.split(/[./]/).pop() || clean;
  const prefList = CANONICAL_LEAF_PRIORITY[item.role] || [];
  const leafIdx = prefList.indexOf(leaf);
  const leafScore = leafIdx === -1 ? 0 : (prefList.length - leafIdx);
  const nestedScore = /^inbox[./]/i.test(clean) ? 0 : 1;
  return [
    Number(item.unseen || 0) > 0 ? 1 : 0,
    Number(item.total || 0) > 0 ? 1 : 0,
    item.hasSpecialAttr ? 1 : 0,
    leafScore,
    nestedScore,
    -clean.length,
  ];
}

function compareSpecialCandidates(a, b) {
  const ra = rankSpecialFolderCandidate(a);
  const rb = rankSpecialFolderCandidate(b);
  for (let i = 0; i < ra.length; i++) {
    if (rb[i] !== ra[i]) return rb[i] - ra[i];
  }
  return String(a.name || a.displayName || '').localeCompare(String(b.name || b.displayName || ''));
}

export function deduplicateImapMailboxes(items) {
  const list = Array.isArray(items) ? items : [];
  const byRole = new Map();
  const custom = [];

  for (const item of list) {
    if (!item || item.role === 'other') {
      custom.push({ ...item, isSecondaryAlias: false });
      continue;
    }
    const group = byRole.get(item.role) || [];
    group.push(item);
    byRole.set(item.role, group);
  }

  const primary = [];
  const nonEmptyAliases = [];
  for (const [, group] of byRole.entries()) {
    group.sort(compareSpecialCandidates);
    const [canonical, ...dups] = group;
    primary.push({ ...canonical, isSecondaryAlias: false });
    for (const dup of dups) {
      if (Number(dup.total || 0) > 0 || Number(dup.unseen || 0) > 0) {
        nonEmptyAliases.push({ ...dup, isSecondaryAlias: true, primaryPath: canonical.path });
      }
    }
  }

  const order = { inbox: 0, sent: 1, drafts: 2, archive: 3, junk: 4, trash: 5, other: 6 };
  const merged = [...primary, ...custom, ...nonEmptyAliases];
  merged.sort((a, b) => {
    const aliasDiff = Number(Boolean(a.isSecondaryAlias)) - Number(Boolean(b.isSecondaryAlias));
    if (aliasDiff !== 0) return aliasDiff;
    return (order[a.role] ?? 9) - (order[b.role] ?? 9) || a.name.localeCompare(b.name);
  });
  return merged;
}

function classifyFolderRole(rawName, attrs = []) {
  const upperAttrs = attrs.map(a => a.toUpperCase());
  if (upperAttrs.includes('\\NOSELECT')) return 'noselect';
  if (upperAttrs.includes('\\SENT')) return 'sent';
  if (upperAttrs.includes('\\DRAFTS')) return 'drafts';
  if (upperAttrs.includes('\\TRASH')) return 'trash';
  if (upperAttrs.includes('\\JUNK')) return 'junk';
  if (upperAttrs.includes('\\ARCHIVE')) return 'archive';

  const clean = decodeModifiedUtf7(rawName).toLowerCase();
  const leaf = clean.split(/[./]/).pop() || clean;
  if (clean === 'inbox') return 'inbox';
  if (['sent', 'sent items', 'sent messages', 'отправленные'].includes(leaf)) return 'sent';
  if (['drafts', 'draft', 'черновики'].includes(leaf)) return 'drafts';
  if (['trash', 'deleted', 'deleted items', 'deleted messages', 'корзина', 'bin'].includes(leaf)) return 'trash';
  if (['junk', 'spam', 'junk e-mail', 'junk email', 'спам'].includes(leaf)) return 'junk';
  if (['archive', 'archives', 'all mail', 'архив'].includes(leaf)) return 'archive';
  return 'other';
}

function parseListLine(line) {
  const m = /^\*\s+LIST\s+\(([^)]*)\)\s+(?:"([^"]*)"|NIL)\s+(.*)$/i.exec(line);
  if (!m) return null;
  const attrs = m[1].split(/\s+/).filter(Boolean);
  const delim = m[2] ?? '/';
  let namePart = m[3].trim();
  if (namePart.startsWith('"') && namePart.endsWith('"')) {
    namePart = namePart.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return { rawName: namePart, displayName: decodeModifiedUtf7(namePart), delimiter: delim, attrs };
}

function parseImapStatus(lines) {
  for (const ln of lines) {
    const m = /^\*\s+STATUS\s+.+\(([^)]+)\)\s*$/i.exec(ln);
    if (!m) continue;
    const tokens = m[1].trim().split(/\s+/);
    const info = {};
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      info[tokens[i].toUpperCase()] = Number(tokens[i + 1]);
    }
    return {
      total: Number(info.MESSAGES || 0),
      unseen: Number(info.UNSEEN || 0),
      uidNext: Number(info.UIDNEXT || 0),
    };
  }
  return { total: 0, unseen: 0, uidNext: 0 };
}

function parseSearchUids(lines) {
  const uids = [];
  for (const ln of lines || []) {
    if (/^\*\s+SEARCH\b/i.test(ln)) {
      for (const tok of ln.slice(8).trim().split(/\s+/)) {
        const n = Number(tok);
        if (Number.isInteger(n) && n > 0) uids.push(n);
      }
    }
  }
  uids.sort((a, b) => a - b);
  return uids;
}

function parseHeaderFetchResponses(fetchRes, sliceUids) {
  const parsedItems = [];
  let litCursor = 0;
  let currentMsg = null;

  for (const ln of fetchRes.lines || []) {
    const headM = /^\*\s+\d+\s+FETCH\s+\((.*)$/i.exec(ln);
    if (headM) {
      currentMsg = { metaLine: ln, headerBuf: Buffer.alloc(0) };
    } else if (currentMsg) {
      currentMsg.metaLine += ` ${ln}`;
    }
    if (/\{\d+\+?\}$/.test(ln) && litCursor < fetchRes.literals.length) {
      if (currentMsg) currentMsg.headerBuf = fetchRes.literals[litCursor];
      litCursor++;
    }
    if (currentMsg && ln.trimEnd().endsWith(')') && !/\{\d+\+?\}$/.test(ln)) {
      const meta = currentMsg.metaLine;
      const uidM = /\bUID\s+(\d+)/i.exec(meta);
      const uid = uidM ? Number(uidM[1]) : 0;
      const flagsM = /\bFLAGS\s+\(([^)]*)\)/i.exec(meta);
      const flags = flagsM ? flagsM[1].split(/\s+/).filter(Boolean).map(f => f.toLowerCase()) : [];
      const sizeM = /\bRFC822\.SIZE\s+(\d+)/i.exec(meta);
      const sizeBytes = sizeM ? Number(sizeM[1]) : 0;
      const dateM = /\bINTERNALDATE\s+"([^"]+)"/i.exec(meta);
      const hdrs = parseQuotedOrRawHeaderSnippet(currentMsg.headerBuf.toString('latin1'));
      const ctRaw = String(hdrs['content-type'] || '').toLowerCase();
      const hasAttachments = ctRaw.includes('multipart/mixed') || /\("attachment"/i.test(meta);
      const parsedDateMs = hdrs.date ? Date.parse(hdrs.date) : (dateM ? Date.parse(dateM[1]) : NaN);
      const cleanId = v => String(v || '').trim();
      const refs = String(hdrs.references || '')
        .split(/\s+/)
        .map(s => s.trim())
        .filter(s => s.includes('@'));
      parsedItems.push({
        uid,
        seen: flags.includes('\\seen'),
        flagged: flags.includes('\\flagged'),
        answered: flags.includes('\\answered'),
        draft: flags.includes('\\draft'),
        sizeBytes,
        hasAttachments,
        subject: decodeHeaderWords(hdrs.subject || '') || '(без темы)',
        from: parseAddressList(hdrs.from),
        to: parseAddressList(hdrs.to),
        cc: parseAddressList(hdrs.cc),
        dateIso: Number.isFinite(parsedDateMs) ? new Date(parsedDateMs).toISOString() : null,
        messageId: cleanId(hdrs['message-id']),
        inReplyTo: cleanId(hdrs['in-reply-to']),
        references: refs,
      });
      currentMsg = null;
    }
  }

  const byUid = new Map(parsedItems.map(x => [x.uid, x]));
  return sliceUids.map(id => byUid.get(id)).filter(Boolean);
}

function parseQuotedOrRawHeaderSnippet(snippet) {
  const map = Object.create(null);
  const unfolded = String(snippet || '').replace(/\r?\n([ \t]+)/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim().toLowerCase();
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    map[k] = line.slice(idx + 1).trim();
  }
  return map;
}

export async function testImapConnection(connOpts) {
  const client = new ImapConnection(connOpts);
  try {
    await client.connect();
    await client.login();
    const listRes = await client.cmd('LIST "" "*"');
    const stRes = await client.cmd('STATUS "INBOX" (MESSAGES UNSEEN)').catch(() => ({ lines: [] }));
    const st = parseImapStatus(stRes.lines);
    const folderCount = listRes.lines.filter(l => /^\*\s+LIST\s+/i.test(l)).length;
    return { ok: true, inboxTotal: st.total, inboxUnseen: st.unseen, folderCount };
  } finally {
    await client.logoutAndClose();
  }
}

export async function listImapMailboxes(connOpts) {
  const client = new ImapConnection(connOpts);
  try {
    await client.connect();
    await client.login();
    const res = await client.cmd('LIST "" "*"');
    const rawFolders = res.lines.map(parseListLine).filter(Boolean);
    const out = [];
    for (const f of rawFolders) {
      const role = classifyFolderRole(f.rawName, f.attrs);
      if (role === 'noselect') continue;
      let status = { total: 0, unseen: 0 };
      try {
        const stRes = await client.cmd(`STATUS ${imapAtomOrString(f.rawName)} (MESSAGES UNSEEN)`);
        status = parseImapStatus(stRes.lines);
      } catch { /* some virtual folders deny STATUS */ }
      out.push({
        id: f.rawName,
        path: f.displayName,
        name: f.displayName,
        displayName: f.displayName,
        role,
        hasSpecialAttr: hasMatchingSpecialAttr(role, f.attrs),
        total: status.total,
        unseen: status.unseen,
      });
    }
    return deduplicateImapMailboxes(out);
  } finally {
    await client.logoutAndClose();
  }
}

export async function listImapMessages(connOpts, { mailbox = 'INBOX', page = 1, pageSize = 25, query = '' } = {}) {
  const client = new ImapConnection(connOpts);
  try {
    await client.connect();
    await client.login();
    const mbox = encodeModifiedUtf7(mailbox || 'INBOX');
    await client.cmd(`EXAMINE ${imapAtomOrString(mbox)}`);

    const q = sanitizeSearchTerm(query);
    let searchCmd = 'UID SEARCH ALL';
    if (q) {
      const qAtom = imapAtomOrString(q);
      searchCmd = /[^\x20-\x7e]/.test(q)
        ? `UID SEARCH CHARSET UTF-8 OR OR SUBJECT ${qAtom} FROM ${qAtom} BODY ${qAtom}`
        : `UID SEARCH OR OR SUBJECT ${qAtom} FROM ${qAtom} BODY ${qAtom}`;
    }
    let searchRes;
    try {
      searchRes = await client.cmd(searchCmd);
    } catch {
      searchRes = await client.cmd(q ? `UID SEARCH SUBJECT ${imapAtomOrString(q)}` : 'UID SEARCH ALL');
    }

    const uids = parseSearchUids(searchRes.lines);

    const total = uids.length;
    const safePageSize = Math.min(50, Math.max(5, Math.trunc(Number(pageSize) || 25)));
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const safePage = Math.min(totalPages, Math.max(1, Math.trunc(Number(page) || 1)));

    const endOffset = total - (safePage - 1) * safePageSize;
    const startOffset = Math.max(0, endOffset - safePageSize);
    const sliceUids = uids.slice(startOffset, endOffset).reverse();
    if (!sliceUids.length) {
      return { mailbox, page: safePage, pageSize: safePageSize, total, totalPages, items: [], messages: [] };
    }

    const fetchRes = await client.cmd(
      `UID FETCH ${sliceUids.join(',')} (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE)] BODYSTRUCTURE)`
    );

    const ordered = parseHeaderFetchResponses(fetchRes, sliceUids);
    return { mailbox, page: safePage, pageSize: safePageSize, total, totalPages, items: ordered, messages: ordered };
  } finally {
    await client.logoutAndClose();
  }
}

/**
 * Lightweight IMAP probe detecting newly arrived unread emails in INBOX without marking anything as \Seen.
 * Uses STATUS UIDNEXT fast-path when unchanged and only fetches header snippets on new arrivals.
 */
export async function checkImapInboxNewMail(connOpts, { lastNotifiedUid = 0, lastUidNext = 0, maxItems = 3 } = {}) {
  const prevUid = Math.max(0, Math.trunc(Number(lastNotifiedUid) || 0));
  const prevUidNext = Math.max(0, Math.trunc(Number(lastUidNext) || 0));
  const cap = Math.min(10, Math.max(1, Math.trunc(Number(maxItems) || 3)));
  const client = new ImapConnection(connOpts);
  try {
    await client.connect();
    await client.login();
    const stRes = await client.cmd('STATUS "INBOX" (MESSAGES UNSEEN UIDNEXT)').catch(() => ({ lines: [] }));
    const st = parseImapStatus(stRes.lines);
    if (prevUid > 0 && prevUidNext > 0 && st.uidNext > 0 && st.uidNext <= prevUidNext) {
      return {
        initialized: true,
        seeded: false,
        hasNew: false,
        highestUid: prevUid,
        uidNext: st.uidNext,
        unseen: st.unseen,
        total: st.total,
        totalNewCount: 0,
        newMessages: [],
      };
    }

    await client.cmd('EXAMINE "INBOX"');
    const allRes = await client.cmd('UID SEARCH ALL');
    const allUids = parseSearchUids(allRes.lines);
    const highestUid = allUids.length ? allUids[allUids.length - 1] : 0;

    if (prevUid === 0) {
      return {
        initialized: false,
        seeded: true,
        hasNew: false,
        highestUid,
        uidNext: st.uidNext || (highestUid ? highestUid + 1 : 0),
        unseen: st.unseen,
        total: st.total,
        totalNewCount: 0,
        newMessages: [],
      };
    }

    if (highestUid <= prevUid) {
      return {
        initialized: true,
        seeded: false,
        hasNew: false,
        highestUid: prevUid,
        uidNext: st.uidNext || prevUidNext,
        unseen: st.unseen,
        total: st.total,
        totalNewCount: 0,
        newMessages: [],
      };
    }

    const unseenRes = await client.cmd(`UID SEARCH UNSEEN UID ${prevUid + 1}:*`).catch(() => ({ lines: [] }));
    const newUnseenUids = parseSearchUids(unseenRes.lines).filter(u => u > prevUid);
    if (!newUnseenUids.length) {
      return {
        initialized: true,
        seeded: false,
        hasNew: false,
        highestUid,
        uidNext: st.uidNext || (highestUid + 1),
        unseen: st.unseen,
        total: st.total,
        totalNewCount: 0,
        newMessages: [],
      };
    }

    const sliceUids = newUnseenUids.slice(-cap).reverse();
    const fetchRes = await client.cmd(
      `UID FETCH ${sliceUids.join(',')} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)])`
    );
    const parsed = parseHeaderFetchResponses(fetchRes, sliceUids).map(m => {
      const firstFrom = Array.isArray(m.from) && m.from[0] ? m.from[0] : {};
      return {
        uid: m.uid,
        senderName: String(firstFrom.name || firstFrom.address || '').trim(),
        senderEmail: String(firstFrom.address || '').trim(),
        subject: m.subject || '',
        dateIso: m.dateIso || null,
        messageId: m.messageId || '',
      };
    });

    return {
      initialized: true,
      seeded: false,
      hasNew: parsed.length > 0,
      highestUid,
      uidNext: st.uidNext || (highestUid + 1),
      unseen: st.unseen,
      total: st.total,
      totalNewCount: newUnseenUids.length,
      newMessages: parsed,
    };
  } finally {
    await client.logoutAndClose();
  }
}

export async function fetchImapRawMessage(connOpts, { mailbox = 'INBOX', uid, markSeen = false } = {}) {
  const safeUid = Number(uid);
  if (!Number.isInteger(safeUid) || safeUid <= 0) throw new HttpError(400, 'Некорректный UID письма');
  const client = new ImapConnection(connOpts);
  try {
    await client.connect();
    await client.login();
    const mbox = encodeModifiedUtf7(mailbox || 'INBOX');
    if (markSeen) await client.cmd(`SELECT ${imapAtomOrString(mbox)}`);
    else await client.cmd(`EXAMINE ${imapAtomOrString(mbox)}`);

    const res = await client.cmd(`UID FETCH ${safeUid} (UID FLAGS INTERNALDATE BODY.PEEK[])`);
    if (!res.literals.length) throw new HttpError(404, 'Письмо не найдено');
    const meta = res.lines.join(' ');
    const flagsM = /\bFLAGS\s+\(([^)]*)\)/i.exec(meta);
    const flags = flagsM ? flagsM[1].split(/\s+/).filter(Boolean).map(f => f.toLowerCase()) : [];

    if (markSeen && !flags.includes('\\seen')) {
      try {
        await client.cmd(`UID STORE ${safeUid} +FLAGS.SILENT (\\Seen)`);
        flags.push('\\seen');
      } catch { /* non-fatal on read-only mailbox */ }
    }
    return {
      uid: safeUid,
      seen: flags.includes('\\seen'),
      flagged: flags.includes('\\flagged'),
      answered: flags.includes('\\answered'),
      rawBuffer: res.literals[0],
    };
  } finally {
    await client.logoutAndClose();
  }
}

export async function setImapMessageFlags(connOpts, { mailbox = 'INBOX', uid, seen, flagged } = {}) {
  const safeUid = Number(uid);
  if (!Number.isInteger(safeUid) || safeUid <= 0) throw new HttpError(400, 'Некорректный UID письма');
  const client = new ImapConnection(connOpts);
  try {
    await client.connect();
    await client.login();
    await client.cmd(`SELECT ${imapAtomOrString(encodeModifiedUtf7(mailbox || 'INBOX'))}`);
    if (typeof seen === 'boolean') {
      await client.cmd(`UID STORE ${safeUid} ${seen ? '+FLAGS.SILENT' : '-FLAGS.SILENT'} (\\Seen)`);
    }
    if (typeof flagged === 'boolean') {
      await client.cmd(`UID STORE ${safeUid} ${flagged ? '+FLAGS.SILENT' : '-FLAGS.SILENT'} (\\Flagged)`);
    }
    return { ok: true };
  } finally {
    await client.logoutAndClose();
  }
}

export async function moveOrDeleteImapMessage(connOpts, { mailbox = 'INBOX', uid, targetMailbox = '', expunge = false } = {}) {
  const safeUid = Number(uid);
  if (!Number.isInteger(safeUid) || safeUid <= 0) throw new HttpError(400, 'Некорректный UID письма');
  const client = new ImapConnection(connOpts);
  try {
    await client.connect();
    await client.login();
    const srcMbox = encodeModifiedUtf7(mailbox || 'INBOX');
    await client.cmd(`SELECT ${imapAtomOrString(srcMbox)}`);
    if (targetMailbox && targetMailbox !== mailbox) {
      const dstMbox = encodeModifiedUtf7(targetMailbox);
      if (client.capabilities.has('MOVE')) {
        await client.cmd(`UID MOVE ${safeUid} ${imapAtomOrString(dstMbox)}`);
      } else {
        await client.cmd(`UID COPY ${safeUid} ${imapAtomOrString(dstMbox)}`);
        await client.cmd(`UID STORE ${safeUid} +FLAGS.SILENT (\\Deleted)`);
        await client.cmd(client.capabilities.has('UIDPLUS') ? `UID EXPUNGE ${safeUid}` : 'EXPUNGE');
      }
      return { ok: true, movedTo: targetMailbox };
    }
    if (expunge) {
      await client.cmd(`UID STORE ${safeUid} +FLAGS.SILENT (\\Deleted)`);
      await client.cmd(client.capabilities.has('UIDPLUS') ? `UID EXPUNGE ${safeUid}` : 'EXPUNGE');
    }
    return { ok: true };
  } finally {
    await client.logoutAndClose();
  }
}

export async function saveImapSentCopy(connOpts, rawMimeStr) {
  const client = new ImapConnection(connOpts);
  try {
    await client.connect();
    await client.login();
    const res = await client.cmd('LIST "" "*"');
    const candidates = res.lines
      .map(parseListLine)
      .filter(Boolean)
      .map(f => ({
        ...f,
        role: classifyFolderRole(f.rawName, f.attrs),
        hasSpecialAttr: hasMatchingSpecialAttr('sent', f.attrs),
        total: 0,
        unseen: 0,
      }))
      .filter(f => f.role === 'sent');
    candidates.sort(compareSpecialCandidates);
    const sent = candidates[0];
    if (!sent) return { saved: false };
    await client.appendMessage(sent.displayName, rawMimeStr, ['\\Seen']);
    return { saved: true, mailbox: sent.displayName };
  } catch {
    return { saved: false };
  } finally {
    await client.logoutAndClose();
  }
}

export async function saveImapDraft(connOpts, rawMimeStr, { mailbox = '' } = {}) {
  const client = new ImapConnection(connOpts);
  try {
    await client.connect();
    await client.login();
    let targetDraftBox = String(mailbox || '').trim();
    if (!targetDraftBox) {
      const res = await client.cmd('LIST "" "*"');
      const candidates = res.lines
        .map(parseListLine)
        .filter(Boolean)
        .map(f => ({
          ...f,
          role: classifyFolderRole(f.rawName, f.attrs),
          hasSpecialAttr: hasMatchingSpecialAttr('drafts', f.attrs),
          total: 0,
          unseen: 0,
        }))
        .filter(f => f.role === 'drafts');
      candidates.sort(compareSpecialCandidates);
      targetDraftBox = candidates[0]?.displayName || 'Drafts';
    }
    try {
      await client.appendMessage(targetDraftBox, rawMimeStr, ['\\Draft', '\\Seen']);
    } catch (err) {
      // Create Drafts folder on IMAP servers that do not pre-provision it
      if (/TRYCREATE|NONEXISTENT|doesn't exist|no such mailbox/i.test(String(err?.message || ''))) {
        await client.cmd(`CREATE ${imapAtomOrString(encodeModifiedUtf7(targetDraftBox))}`).catch(() => {});
        await client.appendMessage(targetDraftBox, rawMimeStr, ['\\Draft', '\\Seen']);
      } else {
        throw err;
      }
    }
    return { saved: true, mailbox: targetDraftBox };
  } finally {
    await client.logoutAndClose();
  }
}

function normalizeThreadSubject(raw) {
  let s = String(raw || '').trim();
  for (let i = 0; i < 6; i++) {
    const next = s.replace(/^(?:re|fwd?|aw|sv|ответ|пересл)\s*(?:\[\d+\])?\s*:\s*/i, '').trim();
    if (next === s) break;
    s = next;
  }
  return s.toLowerCase();
}

export function countWorkingHoursMs(startMs, endMs, timeZone = 'Asia/Yerevan') {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'Asia/Yerevan',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Yerevan',
      weekday: 'short',
      hour12: false,
    });
  }
  // Sample hour slices accurately while skipping Sat/Sun in target business timezone (capped for safety at 90 days)
  const MAX_WINDOW_MS = 90 * 24 * 3600_000;
  const clampedStart = Math.max(startMs, endMs - MAX_WINDOW_MS);
  const STEP_MS = 30 * 60_000;
  let workingMs = 0;
  for (let t = clampedStart; t < endMs; t += STEP_MS) {
    const sliceEnd = Math.min(endMs, t + STEP_MS);
    const mid = t + Math.floor((sliceEnd - t) / 2);
    const wd = formatter.formatToParts(new Date(mid)).find(p => p.type === 'weekday')?.value || '';
    if (wd !== 'Sat' && wd !== 'Sun') {
      workingMs += (sliceEnd - t);
    }
  }
  return workingMs;
}

export async function listImapThreads(connOpts, {
  mailbox = 'INBOX',
  ownEmail = '',
  limit = 40,
  scanLimit = 150,
  query = '',
  unansweredOnly = false,
  minWaitingWorkingDays = 0,
  timeZone = 'Asia/Yerevan',
  nowMs = Date.now(),
} = {}) {
  const client = new ImapConnection(connOpts);
  try {
    await client.connect();
    await client.login();

    const listRes = await client.cmd('LIST "" "*"');
    const rawFolders = listRes.lines.map(parseListLine).filter(Boolean).map(f => ({
      ...f,
      role: classifyFolderRole(f.rawName, f.attrs),
      hasSpecialAttr: hasMatchingSpecialAttr(classifyFolderRole(f.rawName, f.attrs), f.attrs),
      total: 0,
      unseen: 0,
    }));
    const sentCandidates = rawFolders.filter(f => f.role === 'sent');
    sentCandidates.sort(compareSpecialCandidates);
    const sentMailbox = sentCandidates[0]?.displayName || '';

    async function fetchBoxHeaders(boxName, { searchQuery = '', maxItems = 150, roleLabel = 'inbox' }) {
      const encoded = encodeModifiedUtf7(boxName);
      await client.cmd(`EXAMINE ${imapAtomOrString(encoded)}`);
      const q = sanitizeSearchTerm(searchQuery);
      let searchCmd = 'UID SEARCH ALL';
      if (q) {
        const qAtom = imapAtomOrString(q);
        searchCmd = /[^\x20-\x7e]/.test(q)
          ? `UID SEARCH CHARSET UTF-8 OR OR SUBJECT ${qAtom} FROM ${qAtom} BODY ${qAtom}`
          : `UID SEARCH OR OR SUBJECT ${qAtom} FROM ${qAtom} BODY ${qAtom}`;
      }
      let searchRes;
      try {
        searchRes = await client.cmd(searchCmd);
      } catch {
        searchRes = await client.cmd(q ? `UID SEARCH SUBJECT ${imapAtomOrString(q)}` : 'UID SEARCH ALL');
      }
      const uids = parseSearchUids(searchRes.lines);
      const sliceUids = uids.slice(-Math.min(200, Math.max(20, maxItems))).reverse();
      if (!sliceUids.length) return [];
      const fetchRes = await client.cmd(
        `UID FETCH ${sliceUids.join(',')} (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE)] BODYSTRUCTURE)`
      );
      return parseHeaderFetchResponses(fetchRes, sliceUids).map(m => ({ ...m, mailbox: boxName, folderRole: roleLabel }));
    }

    const cleanOwnEmail = String(ownEmail || connOpts.user || '').trim().toLowerCase();
    const inboxMsgs = await fetchBoxHeaders(mailbox || 'INBOX', {
      searchQuery: query,
      maxItems: scanLimit,
      roleLabel: 'inbox',
    });
    let sentMsgs = [];
    if (sentMailbox && sentMailbox.toLowerCase() !== String(mailbox || 'INBOX').toLowerCase()) {
      sentMsgs = await fetchBoxHeaders(sentMailbox, {
        searchQuery: '',
        maxItems: scanLimit,
        roleLabel: 'sent',
      }).catch(() => []);
    }

    const allMsgs = [...inboxMsgs, ...sentMsgs];
    const msgByMsgId = new Map();
    for (const m of allMsgs) {
      if (m.messageId) msgByMsgId.set(m.messageId.toLowerCase(), m);
    }

    // Union-Find over Message-ID links, falling back to normalized subject
    const parent = new Map();
    const find = k => {
      if (!parent.has(k)) parent.set(k, k);
      let p = parent.get(k);
      if (p !== k) {
        p = find(p);
        parent.set(k, p);
      }
      return p;
    };
    const unite = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    };

    const msgKey = m => (m.messageId ? `mid:${m.messageId.toLowerCase()}` : `box:${m.mailbox}:${m.uid}`);
    const subjBucketKey = m => `subj:${normalizeThreadSubject(m.subject) || '(empty)'}`;

    for (const m of allMsgs) {
      const mk = msgKey(m);
      find(mk);
      const links = [m.inReplyTo, ...(Array.isArray(m.references) ? m.references : [])].filter(Boolean);
      for (const ref of links) {
        unite(mk, `mid:${ref.toLowerCase()}`);
      }
      const nSubj = normalizeThreadSubject(m.subject);
      if (nSubj && nSubj !== '(без темы)') {
        unite(mk, subjBucketKey(m));
      }
    }

    const threadMap = new Map();
    for (const m of allMsgs) {
      const root = find(msgKey(m));
      if (!threadMap.has(root)) threadMap.set(root, []);
      threadMap.get(root).push(m);
    }

    const threads = [];
    for (const [rootKey, msgs] of threadMap.entries()) {
      // Only include threads that contain at least one message from the target mailbox (unless query is empty & user asked Sent?)
      const hasPrimaryBoxMsg = msgs.some(m => m.folderRole === 'inbox');
      if (!hasPrimaryBoxMsg) continue;

      const sorted = msgs.slice().sort((a, b) => Date.parse(a.dateIso || 0) - Date.parse(b.dateIso || 0));
      const enriched = sorted.map(m => {
        const fromAddrs = (m.from || []).map(x => String(x.address || '').toLowerCase()).filter(Boolean);
        const isOutgoing = m.folderRole === 'sent' || (cleanOwnEmail && fromAddrs.includes(cleanOwnEmail));
        return {
          ...m,
          direction: isOutgoing ? 'outgoing' : 'incoming',
        };
      });

      const incoming = enriched.filter(m => m.direction === 'incoming');
      const outgoing = enriched.filter(m => m.direction === 'outgoing');
      const latest = enriched[enriched.length - 1];
      const latestIncoming = incoming.length ? incoming[incoming.length - 1] : null;
      const latestOutgoing = outgoing.length ? outgoing[outgoing.length - 1] : null;

      const latestIncTs = latestIncoming?.dateIso ? Date.parse(latestIncoming.dateIso) : NaN;
      const latestOutTs = latestOutgoing?.dateIso ? Date.parse(latestOutgoing.dateIso) : NaN;
      const flaggedAnswered = Boolean(latestIncoming?.answered || msgs.some(m => m.answered));
      const repliedAfterLatestIncoming = Number.isFinite(latestOutTs)
        && (!Number.isFinite(latestIncTs) || latestOutTs >= latestIncTs);
      const answered = flaggedAnswered || repliedAfterLatestIncoming;
      const awaitingReply = Boolean(latestIncoming) && !answered && latest.direction === 'incoming';

      let unansweredWorkingDays = 0;
      let calendarHoursWaiting = 0;
      if (awaitingReply && Number.isFinite(latestIncTs) && nowMs > latestIncTs) {
        calendarHoursWaiting = Number(((nowMs - latestIncTs) / 3_600_000).toFixed(2));
        unansweredWorkingDays = Number((countWorkingHoursMs(latestIncTs, nowMs, timeZone) / 86_400_000).toFixed(2));
      }

      const displayIncoming = latestIncoming || latest;
      const senderEntry = displayIncoming?.from?.[0] || latest?.from?.[0] || { name: '', address: '' };
      threads.push({
        threadKey: rootKey,
        subject: displayIncoming?.subject || latest?.subject || '(без темы)',
        date: latest?.dateIso || null,
        latestDateIso: latest?.dateIso || null,
        firstDateIso: enriched[0]?.dateIso || null,
        sender: senderEntry,
        senderEmail: senderEntry.address || '',
        senderName: senderEntry.name || senderEntry.address || '',
        messageCount: enriched.length,
        incomingCount: incoming.length,
        outgoingCount: outgoing.length,
        answered,
        hasReply: answered,
        awaitingReply,
        repliedAt: repliedAfterLatestIncoming && latestOutgoing ? latestOutgoing.dateIso : null,
        unansweredWorkingDays,
        calendarHoursWaiting,
        latestUid: displayIncoming?.uid || latest?.uid,
        latestMailbox: displayIncoming?.mailbox || latest?.mailbox || mailbox,
        messageId: displayIncoming?.messageId || latest?.messageId || '',
        hasAttachments: enriched.some(m => m.hasAttachments),
        unread: enriched.some(m => m.direction === 'incoming' && !m.seen),
        messages: enriched.slice(-10).map(m => ({
          uid: m.uid,
          mailbox: m.mailbox,
          direction: m.direction,
          from: m.from,
          to: m.to,
          subject: m.subject,
          dateIso: m.dateIso,
          seen: m.seen,
          answered: m.answered,
          hasAttachments: m.hasAttachments,
          messageId: m.messageId,
        })),
      });
    }

    const minWd = Math.max(0, Number(minWaitingWorkingDays) || 0);
    const filtered = threads.filter(th => {
      if (unansweredOnly && !th.awaitingReply) return false;
      if (minWd > 0 && th.unansweredWorkingDays < minWd) return false;
      return true;
    });
    filtered.sort((a, b) => Date.parse(b.latestDateIso || 0) - Date.parse(a.latestDateIso || 0));

    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 40)));
    return {
      mailbox: mailbox || 'INBOX',
      sentMailbox: sentMailbox || null,
      totalThreads: filtered.length,
      unansweredCount: filtered.filter(t => t.awaitingReply).length,
      items: filtered.slice(0, boundedLimit),
    };
  } finally {
    await client.logoutAndClose();
  }
}
