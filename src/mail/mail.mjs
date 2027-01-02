// Minimal dependency-free SMTP client for security mail (password reset, suspicious login notices).
// Works with the cPanel/Exim submission service: implicit TLS (465) or mandatory STARTTLS (587).
// Certificate verification is always on; plaintext is allowed only to a local MTA on loopback.
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { resolveLiveSmtpConfig } from '../core/config.mjs';

export class MailNotConfiguredError extends Error {
  constructor() {
    super('SMTP is not configured');
    this.code = 'SMTP_NOT_CONFIGURED';
  }
}

export function isMailConfigured(cfg) {
  const eff = resolveLiveSmtpConfig(cfg);
  return Boolean(eff?.smtp?.host && eff?.smtp?.configured !== false);
}

/** Returns safe, secret-free SMTP status summary for Super Admin diagnostics. */
export function getSmtpStatusSummary(cfg) {
  const s = resolveLiveSmtpConfig(cfg)?.smtp;
  if (!s || !s.host) {
    return {
      configured: false,
      ready: false,
      host: '',
      port: 0,
      security: '',
      userConfigured: false,
      passwordConfigured: false,
      fromEmail: '',
      fromName: '',
      error: 'SMTP_HOST not configured',
    };
  }
  return {
    configured: true,
    ready: Boolean(s.configured !== false && s.fromEmail !== ''),
    host: s.host,
    port: Number(s.port || 0),
    security: s.security || '',
    userConfigured: Boolean(s.user),
    passwordConfigured: Boolean(s.password),
    fromEmail: s.fromEmail || extractAddress(s.from),
    fromName: s.fromName || '',
    error: s.error || '',
  };
}

export function extractAddress(from) {
  const m = /<([^>]+)>\s*$/.exec(String(from || ''));
  return (m ? m[1] : String(from || '')).trim();
}

const ADDRESS_RE = /^[^\s<>@"(),;:\\[\]]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

function encodeHeaderWord(value) {
  const s = String(value).replace(/[\r\n]+/g, ' ');
  return /[^\x20-\x7e]/.test(s) ? `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=` : s;
}

function formatFrom(from) {
  const addr = extractAddress(from);
  const m = /^(.*)<[^>]+>\s*$/.exec(String(from));
  const name = m ? m[1].trim().replace(/^"|"$/g, '').replace(/[\r\n]+/g, ' ') : '';
  if (!name) return `<${addr}>`;
  if (/[^\x20-\x7e]/.test(name)) return `${encodeHeaderWord(name)} <${addr}>`;
  // RFC 5322: quote display-name when containing specials like | , . : ; ( )
  const formattedName = /[^A-Za-z0-9 !#$%&'*+\-/=?^_`{}~]/.test(name)
    ? `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : name;
  return `${formattedName} <${addr}>`;
}

function encodeBase64Body(content) {
  return Buffer.from(String(content).replace(/\r?\n/g, '\r\n'), 'utf8')
    .toString('base64')
    .replace(/.{1,76}/g, '$&\r\n');
}

export function buildMessage({ from, to, subject, text, html = '', date = new Date(), attachments = [] }) {
  const domain = extractAddress(from).split('@')[1] || 'localhost';
  const headers = [
    `From: ${formatFrom(from)}`,
    `To: <${to}>`,
    `Subject: ${encodeHeaderWord(subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
  ];
  if (attachments.length) {
    const boundary = `----=_Mixed_${crypto.randomBytes(12).toString('hex')}`;
    const bodyPart = html
      ? (() => {
          const altB = `----=_Part_${crypto.randomBytes(12).toString('hex')}`;
          return [
            `Content-Type: multipart/alternative; boundary="${altB}"`,
            '',
            `--${altB}`,
            'Content-Type: text/plain; charset=UTF-8',
            'Content-Transfer-Encoding: base64',
            '',
            encodeBase64Body(text),
            `--${altB}`,
            'Content-Type: text/html; charset=UTF-8',
            'Content-Transfer-Encoding: base64',
            '',
            encodeBase64Body(html),
            `--${altB}--`,
            '',
          ].join('\r\n');
        })()
      : [
          'Content-Type: text/plain; charset=UTF-8',
          'Content-Transfer-Encoding: base64',
          '',
          encodeBase64Body(text),
        ].join('\r\n');
    const parts = [bodyPart];
    for (const attachment of attachments) {
      if (!Buffer.isBuffer(attachment.content) || !/^image\/(png|jpeg|webp)$/.test(attachment.contentType)) {
        throw new Error('Invalid mail attachment');
      }
      const name = encodeURIComponent(String(attachment.filename || 'image').replace(/[\r\n]/g, '').slice(0,150)).replace(/'/g,'%27');
      parts.push([
        `Content-Type: ${attachment.contentType}`,
        `Content-Disposition: attachment; filename*=UTF-8''${name}`,
        'Content-Transfer-Encoding: base64', '',
        attachment.content.toString('base64').replace(/.{1,76}/g, '$&\r\n'),
      ].join('\r\n'));
    }
    return [...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`, '',
      ...parts.flatMap(part => [`--${boundary}`, part]), `--${boundary}--`, ''].join('\r\n');
  }
  if (!html) {
    return [
      ...headers,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      encodeBase64Body(text),
    ].join('\r\n');
  }
  const boundary = `----=_Part_${crypto.randomBytes(12).toString('hex')}`;
  return [
    ...headers,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encodeBase64Body(text),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encodeBase64Body(html),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

const WEBMAIL_BLOCKED_EXTS = new Set([
  '.html', '.htm', '.xhtml', '.svg', '.js', '.mjs', '.cjs', '.php', '.phtml',
  '.exe', '.dll', '.so', '.dylib', '.bat', '.cmd', '.ps1', '.vbs', '.sh',
  '.py', '.jar', '.msi', '.com', '.scr', '.hta',
]);

function normalizeRcptList(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[,;]+/);
  const out = [];
  for (const item of list) {
    const addr = extractAddress(String(item || '')).trim();
    if (!addr) continue;
    if (!ADDRESS_RE.test(addr)) throw new Error(`Invalid recipient address: ${addr}`);
    if (!out.includes(addr)) out.push(addr);
  }
  return out;
}

/** Builds a corporate Webmail MIME message (supports To/Cc lists, inline CID images, In-Reply-To/References threading, and file attachments). */
export function buildWebmailMessage({
  from,
  to,
  cc = '',
  subject = '',
  text = '',
  html = '',
  inlineImages = [],
  inReplyTo = '',
  references = '',
  date = new Date(),
  attachments = [],
  allowEmptyRecipients = false,
}) {
  const toList = normalizeRcptList(to);
  const ccList = normalizeRcptList(cc);
  const allRcpts = [...new Set([...toList, ...ccList])];
  if (!allRcpts.length && !allowEmptyRecipients) throw new Error('At least one valid recipient is required');
  if (allRcpts.length > 50) throw new Error('Too many recipients');

  const senderAddr = extractAddress(from);
  const domain = senderAddr.split('@')[1] || 'localhost';
  const msgId = `<${crypto.randomUUID()}@${domain}>`;
  const cleanHeaderToken = v => String(v || '').replace(/[\r\n]+/g, ' ').trim();
  const headers = [
    `From: ${formatFrom(from)}`,
    ...(toList.length ? [`To: ${toList.map(a => `<${a}>`).join(', ')}`] : []),
    ...(ccList.length ? [`Cc: ${ccList.map(a => `<${a}>`).join(', ')}`] : []),
    `Subject: ${encodeHeaderWord(subject || '(без темы)')}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: ${msgId}`,
    ...(cleanHeaderToken(inReplyTo) ? [`In-Reply-To: ${cleanHeaderToken(inReplyTo)}`] : []),
    ...(cleanHeaderToken(references) ? [`References: ${cleanHeaderToken(references)}`] : []),
    'MIME-Version: 1.0',
  ];

  const altPart = html
    ? (() => {
        const altB = `----=_Alt_${crypto.randomBytes(12).toString('hex')}`;
        return [
          `Content-Type: multipart/alternative; boundary="${altB}"`,
          '',
          `--${altB}`,
          'Content-Type: text/plain; charset=UTF-8',
          'Content-Transfer-Encoding: base64',
          '',
          encodeBase64Body(text),
          `--${altB}`,
          'Content-Type: text/html; charset=UTF-8',
          'Content-Transfer-Encoding: base64',
          '',
          encodeBase64Body(html),
          `--${altB}--`,
          '',
        ].join('\r\n');
      })()
    : [
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: base64',
        '',
        encodeBase64Body(text),
      ].join('\r\n');

  const validInline = (Array.isArray(inlineImages) ? inlineImages : [])
    .filter(img => img && Buffer.isBuffer(img.content) && img.content.length > 0 && img.cid);

  const bodyPart = (html && validInline.length)
    ? (() => {
        const relB = `----=_Rel_${crypto.randomBytes(12).toString('hex')}`;
        const relParts = [altPart];
        for (const img of validInline) {
          const cidClean = String(img.cid).replace(/[<>\r\n\s]/g, '');
          const ctype = String(img.contentType || 'image/png').replace(/[\r\n;]/g, '').trim() || 'image/png';
          relParts.push([
            `Content-Type: ${ctype}`,
            `Content-ID: <${cidClean}>`,
            'Content-Disposition: inline',
            'Content-Transfer-Encoding: base64',
            '',
            img.content.toString('base64').replace(/.{1,76}/g, '$&\r\n'),
          ].join('\r\n'));
        }
        return [
          `Content-Type: multipart/related; boundary="${relB}"`,
          '',
          ...relParts.flatMap(p => [`--${relB}`, p]),
          `--${relB}--`,
          '',
        ].join('\r\n');
      })()
    : altPart;

  if (!attachments.length) {
    return {
      recipients: allRcpts,
      messageId: msgId,
      raw: [...headers, bodyPart].join('\r\n'),
    };
  }

  const boundary = `----=_Mixed_${crypto.randomBytes(12).toString('hex')}`;
  const parts = [bodyPart];
  for (const att of attachments) {
    if (!Buffer.isBuffer(att?.content)) throw new Error('Invalid attachment buffer');
    const cleanName = String(att.filename || 'attachment').replace(/[\r\n\0/\\]/g, '_').slice(0, 180) || 'attachment';
    const dotIdx = cleanName.lastIndexOf('.');
    const ext = dotIdx >= 0 ? cleanName.slice(dotIdx).toLowerCase() : '';
    if (ext && WEBMAIL_BLOCKED_EXTS.has(ext)) {
      throw new Error(`Blocked attachment extension: ${ext}`);
    }
    const ctype = String(att.contentType || 'application/octet-stream').replace(/[\r\n;]/g, '').trim() || 'application/octet-stream';
    const encName = encodeURIComponent(cleanName).replace(/'/g, '%27');
    parts.push([
      `Content-Type: ${ctype}`,
      `Content-Disposition: attachment; filename*=UTF-8''${encName}`,
      'Content-Transfer-Encoding: base64',
      '',
      att.content.toString('base64').replace(/.{1,76}/g, '$&\r\n'),
    ].join('\r\n'));
  }

  return {
    recipients: allRcpts,
    messageId: msgId,
    raw: [...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`, '', ...parts.flatMap(p => [`--${boundary}`, p]), `--${boundary}--`, ''].join('\r\n'),
  };
}

/** TLS options used for both implicit TLS and STARTTLS. Exported for regression tests. */
export function tlsOptionsFor(smtp, socket = undefined) {
  const opts = {
    host: smtp.host,
    port: smtp.port,
    minVersion: 'TLSv1.2',
    rejectUnauthorized: true,
  };
  if (!net.isIP(smtp.host)) opts.servername = smtp.host;
  if (smtp.ca) opts.ca = [...tls.rootCertificates, smtp.ca];
  if (socket) opts.socket = socket;
  return opts;
}

class SmtpConnection {
  constructor(smtp) {
    this.smtp = smtp;
    this.socket = null;
    this.buffer = '';
    this.waiter = null;
    this.failure = null;
  }

  attach(socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.setTimeout(this.smtp.timeoutMs, () => socket.destroy(new Error('SMTP timeout')));
    socket.on('data', chunk => {
      this.buffer += chunk;
      if (this.buffer.length > 64 * 1024) socket.destroy(new Error('SMTP reply too large'));
      this.flush();
    });
    socket.on('error', err => this.fail(err));
    socket.on('close', () => this.fail(new Error('SMTP connection closed')));
  }

  fail(err) {
    if (!this.failure) this.failure = err;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(this.failure);
    }
  }

  flush() {
    if (!this.waiter) return;
    const lines = this.buffer.split(/\r?\n/);
    for (let i = 0; i < lines.length - 1; i++) {
      if (/^\d{3} /.test(lines[i]) || /^\d{3}$/.test(lines[i])) {
        const replyLines = lines.slice(0, i + 1);
        this.buffer = lines.slice(i + 1).join('\r\n');
        const w = this.waiter;
        this.waiter = null;
        w.resolve({ code: Number(replyLines[i].slice(0, 3)), text: replyLines.join('\n') });
        return;
      }
    }
  }

  read() {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.flush();
    });
  }

  async expect(codes, label) {
    const reply = await this.read();
    const ok = Array.isArray(codes) ? codes.includes(reply.code) : reply.code === codes;
    if (!ok) {
      const err = new Error(`SMTP ${label} rejected: ${reply.code} ${reply.text.split('\n').pop().slice(4, 160)}`);
      err.smtpCode = reply.code;
      throw err;
    }
    return reply;
  }

  async cmd(line, codes, label = line.split(' ')[0]) {
    if (this.failure) throw this.failure;
    this.socket.write(line + '\r\n');
    return this.expect(codes, label);
  }

  open() {
    return new Promise((resolve, reject) => {
      const onError = err => reject(err);
      const sock = this.smtp.security === 'tls'
        ? tls.connect(tlsOptionsFor(this.smtp), () => { sock.off('error', onError); resolve(); })
        : net.connect({ host: this.smtp.host, port: this.smtp.port }, () => { sock.off('error', onError); resolve(); });
      sock.once('error', onError);
      this.attach(sock);
    });
  }

  upgrade() {
    return new Promise((resolve, reject) => {
      const plain = this.socket;
      plain.removeAllListeners('data');
      plain.removeAllListeners('close');
      plain.removeAllListeners('error');
      plain.removeAllListeners('timeout');
      plain.setTimeout(0);
      this.buffer = '';
      const secure = tls.connect(tlsOptionsFor(this.smtp, plain), () => { secure.off('error', onError); resolve(); });
      const onError = err => reject(err);
      secure.once('error', onError);
      this.attach(secure);
    });
  }

  close() {
    try { this.socket?.end(); } catch { /* ignore */ }
    try { this.socket?.destroy(); } catch { /* ignore */ }
  }
}

async function openAuthenticatedSmtp(conn, smtp) {
  const helo = (os.hostname() || 'localhost').replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';
  await conn.open();
  await conn.expect(220, 'greeting');
  let ehlo = await conn.cmd(`EHLO ${helo}`, 250, 'EHLO');
  if (smtp.security === 'starttls') {
    if (!/[\s-]STARTTLS\b/i.test(ehlo.text)) {
      throw new Error('SMTP server does not offer STARTTLS; refusing to send credentials or mail in plaintext');
    }
    await conn.cmd('STARTTLS', 220, 'STARTTLS');
    await conn.upgrade();
    ehlo = await conn.cmd(`EHLO ${helo}`, 250, 'EHLO');
  }
  if (smtp.user) {
    if (!smtp.password) throw new Error('SMTP_PASSWORD is not configured');
    const authLines = [...ehlo.text.matchAll(/^250[\s-]AUTH[ =](.*)$/gim)].map(m => m[1] || '').join(' ').toUpperCase();
    const supportsPlain = /\bPLAIN\b/.test(authLines);
    const supportsLogin = /\bLOGIN\b/.test(authLines);
    const runAuthLogin = async () => {
      await conn.cmd('AUTH LOGIN', 334, 'AUTH');
      await conn.cmd(Buffer.from(smtp.user, 'utf8').toString('base64'), 334, 'AUTH');
      await conn.cmd(Buffer.from(smtp.password, 'utf8').toString('base64'), 235, 'AUTH');
    };
    if (supportsPlain) {
      const token = Buffer.from(`\0${smtp.user}\0${smtp.password}`, 'utf8').toString('base64');
      try {
        const authRes = await conn.cmd(`AUTH PLAIN ${token}`, [235, 334], 'AUTH');
        if (authRes.code === 334) {
          await conn.cmd(token, 235, 'AUTH');
        }
      } catch (plainErr) {
        if (supportsLogin && plainErr?.smtpCode !== 535) {
          await runAuthLogin();
        } else {
          throw plainErr;
        }
      }
    } else if (supportsLogin) {
      await runAuthLogin();
    } else {
      throw new Error('SMTP server offers no supported AUTH mechanism (PLAIN/LOGIN)');
    }
  }
}

function withSmtpDefaults(smtp, defaultTimeoutMs = 15_000) {
  if (!smtp || typeof smtp !== 'object') return smtp;
  const out = { timeoutMs: defaultTimeoutMs, ...smtp };
  if (smtp.password !== undefined) {
    Object.defineProperty(out, 'password', {
      value: smtp.password,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** Tests SMTP connectivity, TLS/STARTTLS handshake, and authentication using an explicit SMTP settings object. */
export async function verifySmtpConnectionWithConfig(smtp) {
  if (!smtp?.host || smtp.configured === false) {
    throw new MailNotConfiguredError();
  }
  const conn = new SmtpConnection(withSmtpDefaults(smtp, 15_000));
  try {
    await openAuthenticatedSmtp(conn, conn.smtp);
    await conn.cmd('NOOP', 250, 'NOOP');
    try { conn.socket.write('QUIT\r\n'); } catch { /* ignore */ }
    return { ok: true, host: smtp.host, port: Number(smtp.port), security: smtp.security };
  } finally {
    conn.close();
  }
}

/** Tests SMTP connectivity, TLS/STARTTLS handshake, and authentication without sending email. */
export async function verifySmtpConnection(cfg) {
  const smtp = resolveLiveSmtpConfig(cfg)?.smtp;
  return verifySmtpConnectionWithConfig(smtp);
}

/** Sends a prebuilt corporate email using explicit per-user SMTP credentials and returns the raw RFC 5322 message. */
export async function sendMailWithSmtp(smtp, payload) {
  if (!smtp?.host || smtp.configured === false) throw new MailNotConfiguredError();
  const sender = extractAddress(smtp.from || smtp.user);
  if (!ADDRESS_RE.test(sender)) throw new Error('Invalid sender address');
  const built = buildWebmailMessage({ from: smtp.from || `<${sender}>`, ...payload });
  const conn = new SmtpConnection(withSmtpDefaults(smtp, 25_000));
  try {
    await openAuthenticatedSmtp(conn, conn.smtp);
    await conn.cmd(`MAIL FROM:<${sender}>`, 250, 'MAIL FROM');
    for (const rcpt of built.recipients) {
      await conn.cmd(`RCPT TO:<${rcpt}>`, [250, 251], 'RCPT TO');
    }
    await conn.cmd('DATA', 354, 'DATA');
    const stuffed = built.raw.replace(/(^|\r\n)\./g, '$1..');
    await conn.cmd(`${stuffed}\r\n.`, 250, 'message');
    try { conn.socket.write('QUIT\r\n'); } catch { /* ignore */ }
    return { ok: true, messageId: built.messageId, rawMessage: built.raw, recipients: built.recipients };
  } finally {
    conn.close();
  }
}

/**
 * Sends one email message (plain text or multipart HTML+text). Resolves on "250 queued".
 * Never logs or returns credentials or message bodies.
 */
export async function sendMail(cfg, { to, subject, text, html = '', attachments = [] }) {
  const smtp = resolveLiveSmtpConfig(cfg)?.smtp;
  if (!smtp?.host || smtp.configured === false) throw new MailNotConfiguredError();
  const rcpt = String(to || '').trim();
  if (!ADDRESS_RE.test(rcpt)) throw new Error('Invalid recipient address');
  const sender = extractAddress(smtp.from);

  const conn = new SmtpConnection(smtp);
  try {
    await openAuthenticatedSmtp(conn, smtp);
    await conn.cmd(`MAIL FROM:<${sender}>`, 250, 'MAIL FROM');
    await conn.cmd(`RCPT TO:<${rcpt}>`, [250, 251], 'RCPT TO');
    await conn.cmd('DATA', 354, 'DATA');
    const msg = buildMessage({ from: smtp.from, to: rcpt, subject, text, html, attachments })
      .replace(/(^|\r\n)\./g, '$1..');
    await conn.cmd(`${msg}\r\n.`, 250, 'message');
    try { conn.socket.write('QUIT\r\n'); } catch { /* ignore */ }
    return { ok: true };
  } finally {
    conn.close();
  }
}
