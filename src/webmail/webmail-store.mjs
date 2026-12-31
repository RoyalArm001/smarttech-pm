import crypto from 'node:crypto';
import { decryptField, deriveSubkey, encryptField } from '../auth/crypto.mjs';
import { isLoopbackHost } from '../core/config.mjs';
import { utcNowSql } from '../db/db.mjs';
import { HttpError } from '../core/validation.mjs';
import { isPrivateOrReservedIp, resolvePinned, safeOutboundRequest } from '../integrations/integrations-net.mjs';
import {
  SIGNATURE_LANGS,
  normalizeSignatureTemplates,
  parseAndValidateLogoUpload,
} from './webmail-signature.mjs';

const VALID_SECURITIES = new Set(['tls', 'starttls', 'plain']);
const VALID_AUTO_MODES = new Set(['auto_and_manual', 'auto_only', 'manual_only']);
const MAIL_HOST_RE = /^[a-z0-9.-]{1,180}$/i;

export function webmailSubkey(cfg) {
  return deriveSubkey(cfg.dataKey, 'user-webmail-v1');
}

function mailPasswordAad(userId, accountId) {
  if (accountId) return `webmail:${Number(userId)}:${accountId}:password`;
  return `webmail:${Number(userId)}:password`;
}

function cpanelTokenAad() {
  return 'webmail:system:cpanel_token';
}

export function normalizeMailHostname(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.includes('://')) {
    try { return new URL(s).hostname.toLowerCase(); } catch { return ''; }
  }
  return s.replace(/\/.*$/, '').replace(/:\d+$/, '');
}

export function parseAllowedMailHosts(raw) {
  return [...new Set(
    String(raw || '')
      .split(',')
      .map(normalizeMailHostname)
      .filter(h => h && MAIL_HOST_RE.test(h))
  )];
}

/** Reads centralized Webmail policy merged with env defaults (secrets never leave backend). */
export function getMailSystemSettings(db, cfg) {
  let row = null;
  try {
    row = db.get('SELECT * FROM mail_system_settings WHERE id = 1');
  } catch { row = null; }

  const fallbackHost = normalizeMailHostname(cfg?.mailImapHost || cfg?.smtp?.host || 'mail.smarttechllc.am') || 'mail.smarttechllc.am';
  const imapHost = normalizeMailHostname(row?.imap_host) || fallbackHost;
  const imapPort = Number(row?.imap_port || cfg?.mailImapPort || 993);
  const imapSecurity = VALID_SECURITIES.has(String(row?.imap_security || ''))
    ? String(row.imap_security)
    : (VALID_SECURITIES.has(String(cfg?.mailImapSecurity || '')) ? String(cfg.mailImapSecurity) : 'tls');

  const smtpHost = normalizeMailHostname(row?.smtp_host) || normalizeMailHostname(cfg?.smtp?.host) || imapHost;
  const smtpPort = Number(row?.smtp_port || cfg?.smtp?.port || 465);
  const rawSmtpSec = row?.smtp_security || cfg?.smtp?.security || 'tls';
  const smtpSecurity = VALID_SECURITIES.has(String(rawSmtpSec)) ? String(rawSmtpSec) : 'tls';

  const allowCustomHost = row ? Boolean(Number(row.allow_custom_host)) : false;
  // Legacy self-service settings remain readable on disk but cannot enable credential entry.
  const allowCustomEmail = false;
  const autoMode = 'auto_only';

  let allowedHosts = parseAllowedMailHosts(row?.allowed_hosts || '');
  if (!allowedHosts.length) {
    allowedHosts = [...new Set([imapHost, smtpHost].filter(Boolean))];
  }

  let cpanelUrl = '';
  try {
    if (row?.cpanel_url) cpanelUrl = new URL(row.cpanel_url).origin;
  } catch { cpanelUrl = ''; }

  const signatureEnabled = row && row.signature_enabled !== undefined ? Boolean(Number(row.signature_enabled)) : true;
  const rawSigLang = String(row?.signature_default_lang || '').trim().toLowerCase();
  const signatureDefaultLang = SIGNATURE_LANGS.includes(rawSigLang) ? rawSigLang : 'auto';
  const signatures = normalizeSignatureTemplates(row?.signatures_json);
  const signatureCustomLogo = Boolean(row?.signature_logo_mime && row?.signature_logo_b64);
  const mailNotifyEnabled = row && row.mail_notify_enabled !== undefined ? Boolean(Number(row.mail_notify_enabled)) : true;
  const forceNotifications = row && row.force_notifications !== undefined ? Boolean(Number(row.force_notifications)) : true;

  return {
    enabled: row ? Boolean(Number(row.enabled)) : true,
    imapHost,
    imapPort,
    imapSecurity,
    smtpHost,
    smtpPort,
    smtpSecurity,
    allowedHosts,
    allowCustomHost,
    allowCustomEmail,
    autoMode,
    cpanelUrl,
    cpanelUser: String(row?.cpanel_user || '').trim(),
    cpanelTokenConfigured: Boolean(row?.cpanel_token_enc),
    signatureEnabled,
    signatureDefaultLang,
    signatures,
    signatureCustomLogo,
    mailNotifyEnabled,
    forceNotifications,
    updatedAt: row?.updated_at || null,
  };
}

export function saveMailSystemSettings(db, cfg, actor, patch) {
  const cur = getMailSystemSettings(db, cfg);
  const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled;
  const imapHost = normalizeMailHostname(patch.imapHost !== undefined ? patch.imapHost : cur.imapHost);
  if (!imapHost || !MAIL_HOST_RE.test(imapHost)) throw new HttpError(400, 'Некорректный адрес IMAP-сервера');
  const imapPort = patch.imapPort !== undefined ? Number(patch.imapPort) : cur.imapPort;
  if (!Number.isInteger(imapPort) || imapPort < 1 || imapPort > 65535) throw new HttpError(400, 'Некорректный порт IMAP (1–65535)');
  const imapSecurity = String(patch.imapSecurity !== undefined ? patch.imapSecurity : cur.imapSecurity).toLowerCase();
  if (!VALID_SECURITIES.has(imapSecurity)) throw new HttpError(400, 'Некорректный режим защиты IMAP (tls / starttls)');

  const smtpHost = normalizeMailHostname(patch.smtpHost !== undefined ? patch.smtpHost : cur.smtpHost);
  if (!smtpHost || !MAIL_HOST_RE.test(smtpHost)) throw new HttpError(400, 'Некорректный адрес SMTP-сервера');
  const smtpPort = patch.smtpPort !== undefined ? Number(patch.smtpPort) : cur.smtpPort;
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) throw new HttpError(400, 'Некорректный порт SMTP (1–65535)');
  const smtpSecurity = String(patch.smtpSecurity !== undefined ? patch.smtpSecurity : cur.smtpSecurity).toLowerCase();
  if (!VALID_SECURITIES.has(smtpSecurity)) throw new HttpError(400, 'Некорректный режим защиты SMTP (tls / starttls)');

  const allowCustomHost = patch.allowCustomHost !== undefined ? Boolean(patch.allowCustomHost) : cur.allowCustomHost;
  const { allowCustomEmail, autoMode } = cur;
  if (patch.autoMode !== undefined && !VALID_AUTO_MODES.has(String(patch.autoMode))) throw new HttpError(400, 'Некорректный режим подключения почты');

  let allowedList = patch.allowedHosts !== undefined
    ? parseAllowedMailHosts(Array.isArray(patch.allowedHosts) ? patch.allowedHosts.join(',') : patch.allowedHosts)
    : cur.allowedHosts;
  if (!allowedList.includes(imapHost)) allowedList.push(imapHost);
  if (!allowedList.includes(smtpHost)) allowedList.push(smtpHost);
  allowedList = [...new Set(allowedList)];

  let cpanelUrl = cur.cpanelUrl;
  if (patch.cpanelUrl !== undefined) {
    const rawCp = String(patch.cpanelUrl || '').trim();
    if (!rawCp) {
      cpanelUrl = '';
    } else {
      try {
        const u = new URL(rawCp);
        const allowTestHttp = cfg?.integrations?.allowLocalInTest && u.protocol === 'http:' && isLoopbackHost(u.hostname);
        if (u.protocol !== 'https:' && !allowTestHttp) throw new HttpError(400, 'cPanel URL должен использовать HTTPS');
        if (u.username || u.password) throw new HttpError(400, 'Учётные данные в URL запрещены');
        cpanelUrl = u.origin;
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, 'Некорректный URL cPanel');
      }
    }
  }
  const cpanelUser = patch.cpanelUser !== undefined ? String(patch.cpanelUser || '').trim().slice(0, 120) : cur.cpanelUser;

  const existingRow = db.get('SELECT * FROM mail_system_settings WHERE id = 1');
  let nextTokenEnc = existingRow?.cpanel_token_enc || null;
  if (patch.clearCpanelToken === true) {
    nextTokenEnc = null;
  } else if (typeof patch.cpanelToken === 'string' && patch.cpanelToken.trim()) {
    nextTokenEnc = encryptField(patch.cpanelToken.trim(), webmailSubkey(cfg), cpanelTokenAad());
  }

  const signatureEnabled = patch.signatureEnabled !== undefined ? Boolean(patch.signatureEnabled) : cur.signatureEnabled;
  const signatureDefaultLang = patch.signatureDefaultLang !== undefined
    ? String(patch.signatureDefaultLang || '').trim().toLowerCase()
    : cur.signatureDefaultLang;
  if (!SIGNATURE_LANGS.includes(signatureDefaultLang)) {
    throw new HttpError(400, 'Некорректный язык подписи по умолчанию');
  }
  const nextSignatures = patch.signatures !== undefined
    ? normalizeSignatureTemplates(patch.signatures)
    : cur.signatures;
  let nextLogoMime = String(existingRow?.signature_logo_mime || '');
  let nextLogoB64 = existingRow?.signature_logo_b64 || null;
  if (patch.resetSignatureLogo === true) {
    nextLogoMime = '';
    nextLogoB64 = null;
  } else if (typeof patch.signatureLogoBase64 === 'string' && patch.signatureLogoBase64.trim()) {
    const parsedLogo = parseAndValidateLogoUpload(patch.signatureLogoBase64);
    nextLogoMime = parsedLogo.mimeType;
    nextLogoB64 = parsedLogo.base64;
  }

  const mailNotifyEnabled = patch.mailNotifyEnabled !== undefined ? Boolean(patch.mailNotifyEnabled) : cur.mailNotifyEnabled;
  const forceNotifications = patch.forceNotifications !== undefined ? Boolean(patch.forceNotifications) : cur.forceNotifications;

  const nowSql = utcNowSql();
  if (!db.get('SELECT 1 FROM mail_system_settings WHERE id = 1')) {
    db.run('INSERT INTO mail_system_settings (id) VALUES (1)');
  }
  try {
    db.run(
      `UPDATE mail_system_settings
       SET enabled = ?, imap_host = ?, imap_port = ?, imap_security = ?,
           smtp_host = ?, smtp_port = ?, smtp_security = ?,
           allowed_hosts = ?, allow_custom_host = ?, allow_custom_email = ?,
           auto_mode = ?, cpanel_url = ?, cpanel_user = ?, cpanel_token_enc = ?,
           signature_enabled = ?, signature_default_lang = ?, signatures_json = ?,
           signature_logo_mime = ?, signature_logo_b64 = ?,
           mail_notify_enabled = ?, force_notifications = ?,
           updated_by = ?, updated_at = ?
       WHERE id = 1`,
      enabled ? 1 : 0,
      imapHost,
      imapPort,
      imapSecurity,
      smtpHost,
      smtpPort,
      smtpSecurity,
      allowedList.join(','),
      allowCustomHost ? 1 : 0,
      allowCustomEmail ? 1 : 0,
      autoMode,
      cpanelUrl,
      cpanelUser,
      nextTokenEnc,
      signatureEnabled ? 1 : 0,
      signatureDefaultLang,
      JSON.stringify(nextSignatures),
      nextLogoMime,
      nextLogoB64,
      mailNotifyEnabled ? 1 : 0,
      forceNotifications ? 1 : 0,
      actor?.id || null,
      nowSql
    );
  } catch {
    db.run(
      `UPDATE mail_system_settings
       SET enabled = ?, imap_host = ?, imap_port = ?, imap_security = ?,
           smtp_host = ?, smtp_port = ?, smtp_security = ?,
           allowed_hosts = ?, allow_custom_host = ?, allow_custom_email = ?,
           auto_mode = ?, cpanel_url = ?, cpanel_user = ?, cpanel_token_enc = ?,
           updated_by = ?, updated_at = ?
       WHERE id = 1`,
      enabled ? 1 : 0,
      imapHost,
      imapPort,
      imapSecurity,
      smtpHost,
      smtpPort,
      smtpSecurity,
      allowedList.join(','),
      allowCustomHost ? 1 : 0,
      allowCustomEmail ? 1 : 0,
      autoMode,
      cpanelUrl,
      cpanelUser,
      nextTokenEnc,
      actor?.id || null,
      nowSql
    );
  }

  return getMailSystemSettings(db, cfg);
}

/** Validates hostname against SSRF and centralized policy allow-list before opening IMAP/SMTP connections. */
export async function assertAllowedMailHost(host, settings, cfg, { enforceAllowList = true } = {}) {
  const clean = normalizeMailHostname(host);
  if (!clean || !MAIL_HOST_RE.test(clean)) {
    throw new HttpError(400, 'Некорректное доменное имя почтового сервера');
  }
  const allowLocalTest = Boolean(cfg?.integrations?.allowLocalInTest || cfg?.isTest);
  if (!allowLocalTest && isPrivateOrReservedIp(clean) && netIsIp(clean)) {
    throw new HttpError(403, 'Внутренние адреса почтового сервера запрещены (SSRF)');
  }
  if (enforceAllowList && !settings.allowCustomHost) {
    const allowed = new Set(settings.allowedHosts || []);
    if (!allowed.has(clean)) {
      throw new HttpError(403, `Почтовый сервер ${clean} не разрешён политикой организации`);
    }
  }
  const pinned = await resolvePinned(clean, cfg, { allowTestLoopback: allowLocalTest });
  const pinnedIp = pinned.address;
  if (isPrivateOrReservedIp(pinnedIp) && !(allowLocalTest && isLoopbackHost(clean))) {
    throw new HttpError(403, 'Почтовый сервер указывает на запрещённый внутренний IP-адрес (SSRF)');
  }
  return { host: clean, pinnedIp };
}

function netIsIp(s) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(s) || s.includes(':');
}

// The original single-account row remains the default for legacy clients.
function mailScope(userId, accountId) {
  return accountId
    ? { table: 'user_mail_extras', where: 'user_id = ? AND account_id = ?', args: [userId, accountId] }
    : { table: 'user_mail_accounts', where: 'user_id = ?', args: [userId] };
}

export function readMailRow(db, userId, accountId) {
  const { table, where, args } = mailScope(userId, accountId);
  const row = db.get(`SELECT * FROM ${table} WHERE ${where}`, ...args);
  if (accountId && !row) throw new HttpError(404, 'Почтовый ящик не найден', 'MAIL_ACCOUNT_MISSING');
  return row;
}

export function deleteMailRow(db, userId, accountId) {
  const { table, where, args } = mailScope(userId, accountId);
  db.run(`DELETE FROM ${table} WHERE ${where}`, ...args);
}

export function listMailAccounts(db, userId, settings, selected) {
  const primary = selected.accountId ? getPublicMailAccount(db, userId, settings) : selected;
  const others = db.all('SELECT * FROM user_mail_extras WHERE user_id = ? ORDER BY email', userId);
  return [primary, ...others.map(row => publicAccount(row, settings))].filter(a => a.email);
}

export function getPublicMailAccount(db, userId, settings, accountId) {
  return publicAccount(readMailRow(db, userId, accountId), settings);
}

function publicAccount(row, settings) {
  if (!row) {
    return {
      configured: false,
      connected: false,
      status: 'not_connected',
      authMode: 'manual',
      email: '',
      displayName: '',
      imapHost: settings.imapHost,
      imapPort: settings.imapPort,
      imapSecurity: settings.imapSecurity,
      smtpHost: settings.smtpHost,
      smtpPort: settings.smtpPort,
      smtpSecurity: settings.smtpSecurity,
      hasPassword: false,
      lastError: '',
      lastCheckedAt: null,
      connectedAt: null,
      signatureLang: 'auto',
      signaturePhone: '',
      signatureTitle: '',
    };
  }
  return {
    accountId: row.account_id || '',
    configured: row.status !== 'revoked' && Boolean(row.password_enc),
    connected: row.status === 'connected',
    readyForAutoConnect: ['connected', 'admin_preconfigured'].includes(row.status) && Boolean(row.password_enc),
    status: row.status,
    authMode: row.auth_mode || 'manual',
    email: row.email || '',
    displayName: row.display_name || '',
    imapHost: row.imap_host || settings.imapHost,
    imapPort: Number(row.imap_port || settings.imapPort),
    imapSecurity: row.imap_security || settings.imapSecurity,
    smtpHost: row.smtp_host || settings.smtpHost,
    smtpPort: Number(row.smtp_port || settings.smtpPort),
    smtpSecurity: row.smtp_security || settings.smtpSecurity,
    hasPassword: Boolean(row.password_enc),
    lastError: row.last_error || '',
    lastCheckedAt: row.last_checked_at || null,
    connectedAt: row.connected_at || null,
    signatureLang: SIGNATURE_LANGS.includes(String(row.signature_lang || '')) ? String(row.signature_lang) : 'auto',
    signaturePhone: row.signature_phone || '',
    signatureTitle: row.signature_title || '',
  };
}

export function getDecryptedMailCredentials(db, cfg, user, settings, accountId) {
  const row = readMailRow(db, user.id, accountId);
  if (!row || row.status === 'revoked' || !row.password_enc) {
    throw new HttpError(400, 'Корпоративная почта ещё не подключена', 'MAIL_NOT_CONNECTED');
  }
  let password = '';
  try {
    password = decryptField(row.password_enc, webmailSubkey(cfg), mailPasswordAad(user.id, accountId));
  } catch {
    throw new HttpError(500, 'Не удалось расшифровать сохранённый пароль почты. Проверьте DATA_ENCRYPTION_KEY или переподключите ящик.', 'MAIL_DECRYPT_ERROR');
  }
  if (!password) {
    throw new HttpError(400, 'Пароль почтового ящика не задан', 'MAIL_NOT_CONNECTED');
  }
  const email = String(row.email || user.email || '').trim();
  const displayName = String(row.display_name || user.name || '').trim();
  const allowLocalInTest = Boolean(cfg?.integrations?.allowLocalInTest || cfg?.isTest);

  return {
    row,
    email,
    displayName,
    password,
    imap: {
      host: row.imap_host || settings.imapHost,
      port: Number(row.imap_port || settings.imapPort),
      security: row.imap_security || settings.imapSecurity,
      user: email,
      password,
      ca: cfg?.mailCa || cfg?.smtp?.ca || '',
      allowLocalInTest,
    },
    smtp: {
      host: row.smtp_host || settings.smtpHost,
      port: Number(row.smtp_port || settings.smtpPort),
      security: row.smtp_security || settings.smtpSecurity,
      user: email,
      password,
      from: displayName ? `${displayName} <${email}>` : `<${email}>`,
      ca: cfg?.mailCa || cfg?.smtp?.ca || '',
      timeoutMs: 20_000,
    },
  };
}

export function saveUserMailAccount(db, cfg, {
  userId, accountId, createExtra = false,
  actorId,
  email,
  displayName,
  imapHost,
  imapPort,
  imapSecurity,
  smtpHost,
  smtpPort,
  smtpSecurity,
  password = undefined,
  authMode = 'manual',
  status = 'connected',
  lastError = '',
  touchConnected = false,
  touchChecked = false,
  signatureLang = undefined,
  signaturePhone = undefined,
  signatureTitle = undefined,
}) {
  const { table, where, args } = mailScope(userId, accountId);
  const existing = createExtra ? null : readMailRow(db, userId, accountId);
  if (!existing || existing.email.toLowerCase() !== email.toLowerCase()) {
    assertUniqueMailAddress(db, userId, email, accountId);
  }
  let nextPwEnc = existing?.password_enc || null;
  if (typeof password === 'string' && password.length > 0) {
    nextPwEnc = encryptField(password, webmailSubkey(cfg), mailPasswordAad(userId, accountId));
  } else if (status === 'revoked') {
    nextPwEnc = null;
  }

  const nextSigLang = signatureLang !== undefined && SIGNATURE_LANGS.includes(String(signatureLang))
    ? String(signatureLang)
    : (existing?.signature_lang || 'auto');
  const nextSigPhone = signaturePhone !== undefined
    ? String(signaturePhone || '').trim().slice(0, 64)
    : (existing?.signature_phone || '');
  const nextSigTitle = signatureTitle !== undefined
    ? String(signatureTitle || '').trim().slice(0, 120)
    : (existing?.signature_title || '');

  const nowSql = utcNowSql();
  const nextCheckedAt = touchChecked ? nowSql : (existing?.last_checked_at || null);
  const nextConnectedAt = touchConnected ? nowSql : (existing?.connected_at || null);

  const values = {
    email, display_name: displayName,
    imap_host: imapHost, imap_port: imapPort, imap_security: imapSecurity,
    smtp_host: smtpHost, smtp_port: smtpPort, smtp_security: smtpSecurity,
    password_enc: nextPwEnc, auth_mode: authMode, status,
    last_error: String(lastError || '').slice(0, 240), last_checked_at: nextCheckedAt,
    connected_at: nextConnectedAt, signature_lang: nextSigLang,
    signature_phone: nextSigPhone, signature_title: nextSigTitle,
    updated_by: actorId || userId, updated_at: nowSql,
  };
  if (existing) {
    const assignments = Object.keys(values).map(k => `${k} = ?`).join(', ');
    db.run(`UPDATE ${table} SET ${assignments} WHERE ${where}`, ...Object.values(values), ...args);
  } else {
    const row = { user_id: userId, ...(accountId ? { account_id: accountId } : {}), ...values };
    const columns = Object.keys(row);
    db.run(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, ...Object.values(row));
  }
}

export function assertUniqueMailAddress(db, userId, email, accountId) {
  if ((accountId && db.get('SELECT 1 FROM user_mail_accounts WHERE user_id = ? AND LOWER(email) = ?', userId, email.toLowerCase()))
    || db.get('SELECT 1 FROM user_mail_extras WHERE user_id = ? AND LOWER(email) = ? AND account_id <> ?', userId, email.toLowerCase(), accountId || '')) {
    throw new HttpError(409, 'Этот адрес уже добавлен', 'MAIL_ADDRESS_EXISTS');
  }
}

export function updateMailAccountStatus(db, userId, { status, lastError = '', touchChecked = true }, accountId) {
  const { table, where, args } = mailScope(userId, accountId);
  const nowSql = utcNowSql();
  db.run(
    `UPDATE ${table} SET status = ?, last_error = ?, ${touchChecked ? 'last_checked_at = ?, ' : ''}updated_at = ? WHERE ${where}`,
    status, String(lastError || '').slice(0, 240), ...(touchChecked ? [nowSql] : []), nowSql, ...args
  );
}

// Both placeholders are the signed-in user. Keep /state to one joined row even with many mailboxes.
export const MAILBOX_SUMMARY_SQL = `
  SELECT user_id, email, imap_host, status, last_error, last_checked_at, connected_at, 1 AS has_pw
  FROM (
    SELECT user_id, email, imap_host, status, last_error, last_checked_at, connected_at, 0 AS is_extra
    FROM user_mail_accounts
    WHERE user_id = ? AND status <> 'revoked' AND password_enc IS NOT NULL AND password_enc <> ''
    UNION ALL
    SELECT user_id, email, imap_host, status, last_error, last_checked_at, connected_at, 1 AS is_extra
    FROM user_mail_extras
    WHERE user_id = ? AND status <> 'revoked' AND password_enc IS NOT NULL AND password_enc <> ''
  ) AS assigned_mail
  ORDER BY CASE WHEN status IN ('connected', 'admin_preconfigured') THEN 0 ELSE 1 END, is_extra, email
  LIMIT 1`;

export function buildLightWebmailFromRow(row, cfg) {
  if (!row || !('wm_enabled' in row)) {
    return {
      enabled: false,
      autoMode: 'auto_only',
      configured: false,
      active: false,
      connected: false,
      mailNotifyEnabled: true,
      forceNotifications: true,
      status: 'not_connected',
      email: '',
      imapHost: '',
      lastError: '',
      lastCheckedAt: null,
      connectedAt: null,
    };
  }
  const enabled = row.wm_enabled === null || row.wm_enabled === undefined ? true : Boolean(Number(row.wm_enabled));
  const mailNotifyEnabled = row.wm_mail_notify === null || row.wm_mail_notify === undefined ? true : Boolean(Number(row.wm_mail_notify));
  const forceNotifications = row.wm_force_notif === null || row.wm_force_notif === undefined ? true : Boolean(Number(row.wm_force_notif));
  const defHost = normalizeMailHostname(row.wm_def_host)
    || normalizeMailHostname(cfg?.mailImapHost || cfg?.smtp?.host || 'mail.smarttechllc.am')
    || 'mail.smarttechllc.am';
  const rawStatus = row.wm_status || 'not_connected';
  const configured = Boolean(Number(row.wm_has_pw || 0) && rawStatus !== 'revoked');
  const active = configured && ['connected', 'admin_preconfigured'].includes(rawStatus);
  return {
    enabled,
    autoMode: 'auto_only',
    configured,
    active,
    connected: configured && rawStatus === 'connected',
    mailNotifyEnabled,
    forceNotifications,
    status: rawStatus,
    email: row.wm_email || '',
    imapHost: row.wm_host || defHost,
    lastError: row.wm_last_error || '',
    lastCheckedAt: row.wm_checked_at || null,
    connectedAt: row.wm_connected_at || null,
  };
}

export function getLightWebmailSummary(db, cfg, userId) {
  try {
    const settings = getMailSystemSettings(db, cfg);
    const row = db.get(MAILBOX_SUMMARY_SQL, userId, userId);
    const rawStatus = row?.status || 'not_connected';
    const configured = Boolean(row && row.has_pw && rawStatus !== 'revoked');
    const active = configured && ['connected', 'admin_preconfigured'].includes(rawStatus);
    return {
      enabled: settings.enabled,
      autoMode: 'auto_only',
      configured,
      active,
      connected: configured && rawStatus === 'connected',
      mailNotifyEnabled: settings.mailNotifyEnabled,
      forceNotifications: settings.forceNotifications,
      status: rawStatus,
      email: row?.email || '',
      imapHost: row?.imap_host || settings.imapHost,
      lastError: row?.last_error || '',
      lastCheckedAt: row?.last_checked_at || null,
      connectedAt: row?.connected_at || null,
    };
  } catch {
    return {
      enabled: false,
      autoMode: 'auto_only',
      configured: false,
      active: false,
      connected: false,
      mailNotifyEnabled: false,
      forceNotifications: true,
      status: 'not_connected',
      email: '',
      imapHost: '',
      lastError: '',
      lastCheckedAt: null,
      connectedAt: null,
    };
  }
}

function getCpanelConfigOrThrow(db, cfg, email) {
  const settings = getMailSystemSettings(db, cfg);
  if (!settings.cpanelUrl || !settings.cpanelUser || !settings.cpanelTokenConfigured) {
    throw new HttpError(400, 'Автосоздание через cPanel UAPI не настроено в системных параметрах почты');
  }
  const sysRow = db.get('SELECT cpanel_token_enc FROM mail_system_settings WHERE id = 1');
  let cpanelToken = '';
  try {
    cpanelToken = decryptField(sysRow.cpanel_token_enc, webmailSubkey(cfg), cpanelTokenAad());
  } catch {
    throw new HttpError(500, 'Не удалось расшифровать токен cPanel UAPI');
  }
  const atIdx = String(email || '').lastIndexOf('@');
  if (atIdx <= 0) throw new HttpError(400, 'Некорректный email почтового ящика');
  return {
    settings,
    cpanelToken,
    localPart: email.slice(0, atIdx),
    domainPart: email.slice(atIdx + 1),
  };
}

async function callCpanelMailUapi(cfg, cp, endpoint, queryParams, errLabel) {
  const qs = new URLSearchParams(queryParams);
  const res = await safeOutboundRequest(`${cp.settings.cpanelUrl}/execute/Email/${endpoint}?${qs.toString()}`, cfg, {
    method: 'GET',
    headers: {
      Authorization: `cpanel ${cp.cpanelUser || cp.settings.cpanelUser}:${cp.cpanelToken}`,
      Accept: 'application/json',
    },
    maxRedirects: 0,
    timeoutMs: 15_000,
    maxBytes: 128 * 1024,
    skipCircuit: true,
    priority: 'interactive',
  });
  let parsed = null;
  try { parsed = JSON.parse(res.body.toString('utf8')); } catch { parsed = null; }
  if (!res || res.status >= 400 || !parsed || Number(parsed.status) !== 1) {
    const errTxt = Array.isArray(parsed?.errors) && parsed.errors.length
      ? String(parsed.errors[0]).slice(0, 180)
      : `HTTP ${res?.status || 502}`;
    throw new HttpError(502, `${errLabel}: ${errTxt}`, 'CPANEL_PROVISION_FAILED');
  }
  return parsed;
}

/** Creates a cPanel mailbox via UAPI (/execute/Email/add_pop) when Super Admin configured cPanel credentials. */
export async function provisionMailboxViaCpanel(db, cfg, { email, password, quotaMb = 1024 }) {
  const cp = getCpanelConfigOrThrow(db, cfg, email);
  await callCpanelMailUapi(cfg, cp, 'add_pop', {
    email: cp.localPart,
    domain: cp.domainPart,
    password,
    quota: String(Math.min(50_000, Math.max(50, Math.trunc(Number(quotaMb) || 1024)))),
  }, 'cPanel UAPI ошибка создания ящика');
  return { ok: true, email };
}

/** Remotely updates a mailbox password in cPanel UAPI (/execute/Email/passwd_pop) for recovery/resync. */
export async function syncMailboxPasswordViaCpanel(db, cfg, { email, password }) {
  const cp = getCpanelConfigOrThrow(db, cfg, email);
  await callCpanelMailUapi(cfg, cp, 'passwd_pop', {
    email: cp.localPart,
    domain: cp.domainPart,
    password,
  }, 'cPanel UAPI ошибка смены пароля');
  return { ok: true, email };
}
