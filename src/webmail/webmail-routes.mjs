import crypto from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { RAW_RESPONSE } from '../core/http.mjs';
import { canActorManageSecurity, hasPermission, isAdminOrAbove, isMissingSchemaError, isSuperAdmin } from '../auth/rbac.mjs';
import { emailStr, HttpError, oneOf, pickAllowed, rejectUnknownFields, str } from '../core/validation.mjs';
import { sendMailWithSmtp, verifySmtpConnectionWithConfig } from '../mail/mail.mjs';
import { TtlLruCache } from '../integrations/integrations-net.mjs';
import { handleStreamingUpload, streamDecryptedFileDownload } from '../storage/storage.mjs';
import {
  fetchImapRawMessage,
  listImapMailboxes,
  listImapMessages,
  moveOrDeleteImapMessage,
  saveImapSentCopy,
  setImapMessageFlags,
  testImapConnection,
} from './webmail-imap.mjs';
import { discoverMailServers } from './webmail-discovery.mjs';
import { parseMimeMessage } from './webmail-mime.mjs';
import {
  CONCRETE_SIG_LANGS,
  SIGNATURE_LANGS,
  buildOutboundMailBodies,
  buildSignatureData,
  getActiveCompanyLogoAsset,
  resolveSignatureLang,
} from './webmail-signature.mjs';
import {
  assertAllowedMailHost,
  assertUniqueMailAddress,
  deleteMailRow,
  listMailAccounts,
  readMailRow,
  getDecryptedMailCredentials,
  getMailSystemSettings,
  getPublicMailAccount,
  normalizeMailHostname,
  provisionMailboxViaCpanel,
  saveMailSystemSettings,
  saveUserMailAccount,
  syncMailboxPasswordViaCpanel,
  updateMailAccountStatus,
} from './webmail-store.mjs';

const SAFE_PREVIEW_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/csv',
]);

function requireSameMailTarget(row, email, imapHost, smtpHost) {
  if (row.email.toLowerCase() !== email.toLowerCase() || row.imap_host !== imapHost || row.smtp_host !== smtpHost) {
    throw new HttpError(400, 'При смене адреса или сервера введите пароль заново', 'MAIL_PASSWORD_REQUIRED');
  }
}

function canUseWebmail(user) {
  if (!user) return false;
  if (isAdminOrAbove(user)) return true;
  return ['dashboard', 'projects', 'board', 'worklogs', 'files', 'team'].some(k => hasPermission(user, k));
}

function wrapSchemaGuard(fn) {
  return async ctx => {
    try {
      return await fn(ctx);
    } catch (err) {
      if (isMissingSchemaError(err)) {
        throw new HttpError(503, 'Таблицы модуля корпоративной почты не инициализированы. Выполните миграцию БД (035).', 'SCHEMA_UPGRADE_REQUIRED');
      }
      throw err;
    }
  };
}

function mapMailError(db, userId, err, accountId) {
  if (err?.code === 'MAIL_AUTH_FAILED' || /535|authentication failed|invalid credentials/i.test(String(err?.message || ''))) {
    updateMailAccountStatus(db, userId, { status: 'needs_reauth', lastError: 'Неверный логин или пароль почтового ящика' }, accountId);
    return new HttpError(401, 'Неверный логин или пароль почтового ящика. Обновите данные подключения.', 'MAIL_AUTH_FAILED');
  }
  if (err instanceof HttpError) {
    if (err.status >= 500) updateMailAccountStatus(db, userId, { status: 'error', lastError: err.message }, accountId);
    return err;
  }
  const msg = String(err?.message || 'Ошибка соединения с почтовым сервером').slice(0, 220);
  updateMailAccountStatus(db, userId, { status: 'error', lastError: msg }, accountId);
  return new HttpError(502, `Ошибка почтового сервера: ${msg}`, 'MAIL_UPSTREAM_ERROR');
}

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function readStoredFileAsAttachment(db, cfg, user, fileId, ip, userAgent) {
  let headersSent = {};
  const chunks = [];
  let totalBytes = 0;
  const maxAttBytes = 12 * 1024 * 1024;
  const collectorRes = {
    writeHead(status, hdrs = {}) {
      headersSent = hdrs;
      const len = Number(hdrs['Content-Length'] || 0);
      if (len > maxAttBytes) throw new HttpError(413, 'Файл слишком большой для отправки по почте (макс. 12 МБ)');
    },
    setHeader() {},
    write(chunk) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += b.length;
      if (totalBytes > maxAttBytes) throw new HttpError(413, 'Файл слишком большой для отправки по почте (макс. 12 МБ)');
      chunks.push(b);
      return true;
    },
    end(chunk) {
      if (chunk) this.write(chunk);
    },
  };
  await streamDecryptedFileDownload(db, cfg, user, fileId, collectorRes, { ip, userAgent, inline: false });
  const disp = String(headersSent['Content-Disposition'] || '');
  const m = /filename\*=UTF-8''([^;]+)/i.exec(disp) || /filename="([^"]+)"/i.exec(disp);
  let filename = `file-${fileId}`;
  if (m) {
    try { filename = decodeURIComponent(m[1]); } catch { filename = m[1]; }
  }
  return {
    filename: filename.slice(0, 180),
    contentType: String(headersSent['Content-Type'] || 'application/octet-stream').split(';')[0].trim(),
    content: Buffer.concat(chunks),
  };
}

export function registerWebmailRoutes(rawRoute, { db, workDb, cfg }) {
  const effectiveDb = workDb || db;
  const route = (method, pattern, opts, handler) => rawRoute(method, pattern, opts, wrapSchemaGuard(ctx => {
    const requested = ctx.url?.searchParams.get('accountId') ?? '';
    const createExtra = requested === 'new' && (
      (method === 'PUT' && pattern === '/api/admin/webmail/users/:id') ||
      (method === 'POST' && pattern === '/api/admin/webmail/users/:id/provision')
    );
    if (requested && !createExtra && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requested)) {
      throw new HttpError(400, 'Некорректный ID почтового ящика');
    }
    return handler({ ...ctx, accountId: createExtra ? crypto.randomUUID() : requested, createExtra });
  }));

  // Lightweight bounded LRU metadata caches per user (zero persistent mail body storage in SQL)
  const foldersCache = new TtlLruCache(64, 15_000);
  const msgListCache = new TtlLruCache(96, 10_000);
  const parsedMsgCache = new TtlLruCache(64, 30_000);

  const clearUserMailCaches = userId => {
    const prefix = `${userId}:`;
    foldersCache.deletePrefix(prefix);
    for (const cache of [msgListCache, parsedMsgCache]) {
      cache.deletePrefix(prefix);
    }
  };

  /* ==================== Personal Account & Status ==================== */

  function loadUserSignatureContext(uid, accountId) {
    let userRow = null;
    try {
      userRow = db.get(
        `SELECT u.id, u.name, u.title, u.email,
                COALESCE(NULLIF(jp.name, ''), u.title, '') AS positionName,
                COALESCE(NULLIF(d.name, ''), u.department, '') AS department
         FROM users u
         LEFT JOIN job_positions jp ON jp.id = u.position_id
         LEFT JOIN departments d ON d.id = u.department_id
         WHERE u.id = ?`,
        uid
      );
    } catch {
      userRow = db.get(
        "SELECT id, name, title, email, '' AS positionName, '' AS department FROM users WHERE id = ?",
        uid
      );
    }
    let preferredLanguage = '';
    try {
      const prefRow = db.get('SELECT prefs_json FROM user_preferences WHERE user_id = ?', uid);
      if (prefRow?.prefs_json) {
        const parsedPrefs = JSON.parse(prefRow.prefs_json);
        if (parsedPrefs && typeof parsedPrefs.language === 'string') {
          preferredLanguage = parsedPrefs.language.trim();
        }
      }
    } catch { preferredLanguage = ''; }
    if (userRow) userRow = { ...userRow, preferredLanguage };
    const accountRow = readMailRow(db, uid, accountId);
    let sysRow = null;
    try {
      sysRow = db.get('SELECT signature_logo_mime, signature_logo_b64 FROM mail_system_settings WHERE id = 1');
    } catch { sysRow = null; }
    return { userRow, accountRow, sysRow };
  }

  function buildSignaturePayloadForUser(uid, settings, accountId) {
    const { userRow, accountRow, sysRow } = loadUserSignatureContext(uid, accountId);
    const logoAsset = getActiveCompanyLogoAsset(sysRow, cfg);
    const hasLogo = Boolean(logoAsset?.buffer?.length);
    const logoUrl = `/api/v1/webmail/signature/logo?v=${crypto.createHash('sha1').update(logoAsset.buffer || '').digest('hex').slice(0, 10)}`;
    const previews = {};
    for (const lang of CONCRETE_SIG_LANGS) {
      const built = buildSignatureData({ userRow, accountRow, settings, lang, logoSrc: hasLogo ? logoUrl : '' });
      previews[lang] = { fields: built.fields, text: built.text };
    }
    const acctLang = SIGNATURE_LANGS.includes(String(accountRow?.signature_lang || '')) ? String(accountRow.signature_lang) : 'auto';
    const effectiveLang = resolveSignatureLang(
      acctLang === 'auto' ? '' : acctLang,
      accountRow?.signature_lang,
      settings.signatureDefaultLang,
      userRow?.preferredLanguage
    );
    return {
      enabled: Boolean(settings.signatureEnabled),
      defaultLang: settings.signatureDefaultLang || 'auto',
      accountLang: acctLang,
      effectiveLang,
      phone: accountRow?.signature_phone || '',
      title: accountRow?.signature_title || userRow?.positionName || userRow?.title || '',
      department: userRow?.department || '',
      displayName: accountRow?.display_name || userRow?.name || '',
      email: accountRow?.email || userRow?.email || '',
      hasLogo,
      isDefaultLogo: Boolean(logoAsset?.isDefault !== false),
      logoUrl: hasLogo ? logoUrl : '',
      templates: settings.signatures,
      previews,
    };
  }

  route('GET', '/api/webmail/status', {}, ({ accountId, user }) => {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    const settings = getMailSystemSettings(db, cfg);
    const account = getPublicMailAccount(db, user.id, settings, accountId);
    return {
      enabled: settings.enabled,
      autoMode: settings.autoMode,
      allowCustomHost: settings.allowCustomHost,
      allowCustomEmail: settings.allowCustomEmail,
      suggestedEmail: user.email || '',
      defaults: {
        imapHost: settings.imapHost,
        imapPort: settings.imapPort,
        imapSecurity: settings.imapSecurity,
        smtpHost: settings.smtpHost,
        smtpPort: settings.smtpPort,
        smtpSecurity: settings.smtpSecurity,
        allowedHosts: settings.allowedHosts,
      },
      account,
      accounts: listMailAccounts(db, user.id, settings, account).filter(a => a.configured),
      signature: buildSignaturePayloadForUser(user.id, settings, accountId),
    };
  });

  route('GET', '/api/webmail/signature', {}, ({ accountId, user }) => {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    const settings = getMailSystemSettings(db, cfg);
    return buildSignaturePayloadForUser(user.id, settings, accountId);
  });

  route('PUT', '/api/webmail/signature', { maxBodyBytes: 8 * 1024 }, ({ accountId, user, body, ip, userAgent }) => {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    rejectUnknownFields(body || {}, ['signatureLang', 'signaturePhone']);
    const existing = readMailRow(db, user.id, accountId);
    if (!existing) {
      throw new HttpError(400, 'Почтовый ящик ещё не настроен для этой учётной записи');
    }
    const settings = getMailSystemSettings(db, cfg);
    const nextLang = body?.signatureLang !== undefined
      ? oneOf(body.signatureLang, SIGNATURE_LANGS, existing.signature_lang || 'auto', 'Язык подписи')
      : (existing.signature_lang || 'auto');
    const nextPhone = body?.signaturePhone !== undefined
      ? str(body.signaturePhone, 'Телефон для подписи', { required: false, max: 64 }).trim()
      : (existing.signature_phone || '');

    saveUserMailAccount(db, cfg, {
      accountId,
      userId: user.id,
      actorId: user.id,
      email: existing.email || user.email,
      displayName: existing.display_name || user.name || '',
      imapHost: existing.imap_host || settings.imapHost,
      imapPort: Number(existing.imap_port || settings.imapPort),
      imapSecurity: existing.imap_security || settings.imapSecurity,
      smtpHost: existing.smtp_host || settings.smtpHost,
      smtpPort: Number(existing.smtp_port || settings.smtpPort),
      smtpSecurity: existing.smtp_security || settings.smtpSecurity,
      authMode: existing.auth_mode || 'admin_preconfigured',
      status: existing.status,
      lastError: existing.last_error || '',
      signatureLang: nextLang,
      signaturePhone: nextPhone,
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.signature_updated',
      targetType: 'user',
      targetId: String(user.id),
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { signatureLang: nextLang },
    });
    return buildSignaturePayloadForUser(user.id, settings, accountId);
  });

  route('GET', '/api/webmail/signature/logo', {}, ({ user, res }) => {
    if (!canUseWebmail(user) && !isAdminOrAbove(user)) throw new HttpError(403, 'Нет доступа');
    let sysRow = null;
    try {
      sysRow = db.get('SELECT signature_logo_mime, signature_logo_b64 FROM mail_system_settings WHERE id = 1');
    } catch { sysRow = null; }
    const logoAsset = getActiveCompanyLogoAsset(sysRow, cfg);
    if (!logoAsset?.buffer?.length) {
      throw new HttpError(404, 'Логотип компании не найден');
    }
    res.writeHead(200, {
      'Content-Type': logoAsset.mimeType || 'image/png',
      'Content-Length': String(logoAsset.buffer.length),
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(logoAsset.buffer);
    return RAW_RESPONSE;
  });

  async function resolveSubmittedConnection(user, body, settings, existingRow = null) {
    const rawEmail = body?.email !== undefined ? str(body.email, 'Email', { required: false, max: 180 }).trim() : '';
    const assignedEmail = existingRow?.account_id ? existingRow.email : user.email;
    const email = !settings.allowCustomEmail && assignedEmail
      ? String(assignedEmail).trim().toLowerCase()
      : emailStr(rawEmail || existingRow?.email || user.email);

    const displayName = body?.displayName !== undefined
      ? str(body.displayName, 'Отображаемое имя', { max: 120 }).trim()
      : (existingRow?.display_name || user.name || '');

    const imapHost = settings.allowCustomHost && body?.imapHost
      ? normalizeMailHostname(body.imapHost)
      : (existingRow?.imap_host || settings.imapHost);
    const smtpHost = settings.allowCustomHost && body?.smtpHost
      ? normalizeMailHostname(body.smtpHost)
      : (existingRow?.smtp_host || settings.smtpHost || imapHost);

    const imapPort = body?.imapPort !== undefined && settings.allowCustomHost
      ? Number(body.imapPort)
      : Number(existingRow?.imap_port || settings.imapPort || 993);
    const smtpPort = body?.smtpPort !== undefined && settings.allowCustomHost
      ? Number(body.smtpPort)
      : Number(existingRow?.smtp_port || settings.smtpPort || 465);

    const imapSecurity = body?.imapSecurity !== undefined && settings.allowCustomHost
      ? oneOf(body.imapSecurity, ['tls', 'starttls', 'plain'], settings.imapSecurity, 'Защита IMAP')
      : (existingRow?.imap_security || settings.imapSecurity || 'tls');
    const smtpSecurity = body?.smtpSecurity !== undefined && settings.allowCustomHost
      ? oneOf(body.smtpSecurity, ['tls', 'starttls', 'plain'], settings.smtpSecurity, 'Защита SMTP')
      : (existingRow?.smtp_security || settings.smtpSecurity || 'tls');

    await assertAllowedMailHost(imapHost, settings, cfg);
    await assertAllowedMailHost(smtpHost, settings, cfg);

    return {
      email,
      displayName,
      imapHost,
      imapPort,
      imapSecurity,
      smtpHost,
      smtpPort,
      smtpSecurity,
    };
  }

  route('POST', '/api/webmail/connect', { maxBodyBytes: 16 * 1024 }, async ({ accountId, user, body, ip, userAgent }) => {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    const settings = getMailSystemSettings(db, cfg);
    if (!settings.enabled) throw new HttpError(503, 'Корпоративная почта отключена администратором', 'MAIL_DISABLED');
    if (settings.autoMode === 'auto_only' && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Подключение почтового ящика выполняется администратором');
    }

    rejectUnknownFields(body || {}, ['email', 'displayName', 'password', 'imapHost', 'imapPort', 'imapSecurity', 'smtpHost', 'smtpPort', 'smtpSecurity']);
    const existingRow = readMailRow(db, user.id, accountId);
    const params = await resolveSubmittedConnection(user, body, settings, existingRow);

    let password = typeof body?.password === 'string' ? body.password : '';
    if (!password && existingRow?.password_enc) {
      requireSameMailTarget(existingRow, params.email, params.imapHost, params.smtpHost);
      password = getDecryptedMailCredentials(db, cfg, user, settings, accountId).password;
    }
    if (!password) {
      throw new HttpError(400, 'Введите пароль почтового ящика');
    }

    const allowLocalInTest = Boolean(cfg?.integrations?.allowLocalInTest || cfg?.isTest);
    try {
      await testImapConnection({
        host: params.imapHost,
        port: params.imapPort,
        security: params.imapSecurity,
        user: params.email,
        password,
        ca: cfg?.mailCa || cfg?.smtp?.ca || '',
        allowLocalInTest,
      });
      await verifySmtpConnectionWithConfig({
        host: params.smtpHost,
        port: params.smtpPort,
        security: params.smtpSecurity,
        user: params.email,
        password,
        from: params.email,
        ca: cfg?.mailCa || cfg?.smtp?.ca || '',
      });
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }

    saveUserMailAccount(db, cfg, {
      accountId,
      userId: user.id,
      actorId: user.id,
      ...params,
      password,
      authMode: 'manual',
      status: 'connected',
      lastError: '',
      touchConnected: true,
      touchChecked: true,
    });
    clearUserMailCaches(user.id);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.connected',
      targetType: 'user',
      targetId: String(user.id),
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { imapHost: params.imapHost, smtpHost: params.smtpHost, authMode: 'manual' },
    });

    return { ok: true, account: getPublicMailAccount(db, user.id, settings, accountId) };
  });

  route('POST', '/api/webmail/test', { maxBodyBytes: 16 * 1024 }, async ({ accountId, user, body }) => {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    const settings = getMailSystemSettings(db, cfg);
    if (!settings.enabled) throw new HttpError(503, 'Корпоративная почта отключена администратором', 'MAIL_DISABLED');
    rejectUnknownFields(body || {}, ['email', 'password', 'imapHost', 'imapPort', 'imapSecurity', 'smtpHost', 'smtpPort', 'smtpSecurity']);
    const hasManualOverride = Boolean(body && Object.keys(body).length > 0);
    if (settings.autoMode === 'auto_only' && hasManualOverride && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Подключение почтового ящика выполняется администратором');
    }

    let creds;
    if (body && typeof body.password === 'string' && body.password.length > 0) {
      const existingRow = readMailRow(db, user.id, accountId);
      const params = await resolveSubmittedConnection(user, body, settings, existingRow);
      creds = {
        imap: {
          host: params.imapHost, port: params.imapPort, security: params.imapSecurity,
          user: params.email, password: body.password, ca: cfg?.mailCa || cfg?.smtp?.ca || '',
          allowLocalInTest: Boolean(cfg?.integrations?.allowLocalInTest || cfg?.isTest),
        },
        smtp: {
          host: params.smtpHost, port: params.smtpPort, security: params.smtpSecurity,
          user: params.email, password: body.password, from: params.email, ca: cfg?.mailCa || cfg?.smtp?.ca || '',
        },
      };
    } else {
      creds = getDecryptedMailCredentials(db, cfg, user, settings, accountId);
      await assertAllowedMailHost(creds.imap.host, settings, cfg);
      await assertAllowedMailHost(creds.smtp.host, settings, cfg);
    }

    try {
      const imapRes = await testImapConnection(creds.imap);
      const smtpRes = await verifySmtpConnectionWithConfig(creds.smtp);
      if (readMailRow(db, user.id, accountId)) {
        updateMailAccountStatus(db, user.id, { status: 'connected', lastError: '', touchChecked: true }, accountId);
      }
      return { ok: true, imap: imapRes, smtp: smtpRes };
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  });

  const disconnectHandler = ({ accountId, user, ip, userAgent }) => {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    const settings = getMailSystemSettings(db, cfg);
    if (settings.autoMode === 'auto_only' && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Управление почтовым ящиком выполняется только администратором');
    }
    const existing = readMailRow(db, user.id, accountId);
    if (existing) {
      saveUserMailAccount(db, cfg, {
        accountId,
        userId: user.id,
        actorId: user.id,
        email: existing.email || user.email || '',
        displayName: existing.display_name || user.name || '',
        imapHost: existing.imap_host || settings.imapHost,
        imapPort: Number(existing.imap_port || settings.imapPort),
        imapSecurity: existing.imap_security || settings.imapSecurity,
        smtpHost: existing.smtp_host || settings.smtpHost,
        smtpPort: Number(existing.smtp_port || settings.smtpPort),
        smtpSecurity: existing.smtp_security || settings.smtpSecurity,
        password: '',
        authMode: 'manual',
        status: 'revoked',
        lastError: '',
        touchChecked: true,
      });
    }
    clearUserMailCaches(user.id);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.disconnected',
      targetType: 'user',
      targetId: String(user.id),
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return { ok: true };
  };
  route('POST', '/api/webmail/disconnect', {}, disconnectHandler);
  route('DELETE', '/api/webmail/disconnect', {}, disconnectHandler);

  /* ==================== Folders, Messages & Reading ==================== */

  async function requireReadyCredentials(user, settings, accountId) {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    if (!settings.enabled) throw new HttpError(503, 'Корпоративная почта отключена администратором', 'MAIL_DISABLED');
    const creds = getDecryptedMailCredentials(db, cfg, user, settings, accountId);
    await assertAllowedMailHost(creds.imap.host, settings, cfg);
    await assertAllowedMailHost(creds.smtp.host, settings, cfg);
    return creds;
  }

  route('GET', '/api/webmail/folders', {}, async ({ accountId, user, url }) => {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    const forceRefresh = url.searchParams.get('refresh') === '1';
    const cacheKey = `${user.id}:${accountId}:folders`;
    if (!forceRefresh) {
      const hit = foldersCache.get(cacheKey);
      if (hit) return { folders: hit, email: creds.email };
    }
    try {
      const folders = await listImapMailboxes(creds.imap);
      if (creds.row.status !== 'connected') {
        updateMailAccountStatus(db, user.id, { status: 'connected', lastError: '', touchChecked: true }, accountId);
      }
      foldersCache.set(cacheKey, folders);
      return { folders, email: creds.email };
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  });

  route('GET', '/api/webmail/messages', {}, async ({ accountId, user, url }) => {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    const mailbox = String(url.searchParams.get('mailbox') || 'INBOX').replace(/[\r\n\0]/g, '').trim().slice(0, 120) || 'INBOX';
    const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
    const pageSize = Math.min(50, Math.max(5, Number.parseInt(url.searchParams.get('pageSize') || '25', 10) || 25));
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 160);
    const refresh = url.searchParams.get('refresh') === '1';

    const cacheKey = `${user.id}:${accountId}:list:${mailbox}:${page}:${pageSize}:${q}`;
    if (!refresh) {
      const hit = msgListCache.get(cacheKey);
      if (hit) return hit;
    }
    try {
      const data = await listImapMessages(creds.imap, { mailbox, page, pageSize, query: q });
      if (creds.row.status !== 'connected') {
        updateMailAccountStatus(db, user.id, { status: 'connected', lastError: '', touchChecked: true }, accountId);
      }
      msgListCache.set(cacheKey, data);
      return data;
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  });

  async function loadParsedMessageCached(user, settings, creds, mailbox, uid, { markSeen = false, allowImages = false } = {}) {
    const accountId = creds.row.account_id || '';
    const cacheKey = `${user.id}:${accountId}:msg:${mailbox}:${uid}:${allowImages ? 'img' : 'noimg'}`;
    if (!markSeen) {
      const hit = parsedMsgCache.get(cacheKey);
      if (hit) return hit;
    }
    const raw = await fetchImapRawMessage(creds.imap, { mailbox, uid, markSeen });
    const parsed = parseMimeMessage(raw.rawBuffer, { allowExternalImages: allowImages });
    const record = { ...raw, parsed };
    // Never keep massive raw buffers long-term in LRU memory beyond 30s TTL
    parsedMsgCache.set(cacheKey, record);
    if (markSeen) {
      msgListCache.deletePrefix(`${user.id}:${accountId}:list:${mailbox}:`);
      foldersCache.map.delete(`${user.id}:${accountId}:folders`);
    }
    return record;
  }

  route('GET', '/api/webmail/messages/:uid', {}, async ({ accountId, user, params, url }) => {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    const mailbox = String(url.searchParams.get('mailbox') || 'INBOX').replace(/[\r\n\0]/g, '').trim().slice(0, 120) || 'INBOX';
    const uid = Number(params.uid);
    const markSeen = url.searchParams.get('markSeen') !== '0';
    const allowImages = url.searchParams.get('allowImages') === '1';
    try {
      const rec = await loadParsedMessageCached(user, settings, creds, mailbox, uid, { markSeen, allowImages });
      const p = rec.parsed;
      const qs = new URLSearchParams({ mailbox, ...(accountId ? { accountId } : {}), ...(allowImages ? { allowImages: '1' } : {}) }).toString();
      return {
        uid: rec.uid,
        mailbox,
        seen: rec.seen,
        flagged: rec.flagged,
        answered: rec.answered,
        messageId: p.messageId,
        inReplyTo: p.inReplyTo,
        references: p.references,
        subject: p.subject || '(без темы)',
        from: p.from,
        to: p.to,
        cc: p.cc,
        replyTo: p.replyTo,
        dateIso: p.dateIso,
        text: p.text,
        hasHtml: Boolean(p.html),
        blockedImages: Number(p.blockedImages || 0),
        htmlUrl: p.html ? `/api/v1/webmail/messages/${rec.uid}/html?${qs}` : '',
        attachments: p.attachments.map(a => ({
          index: a.index,
          filename: a.filename,
          mimeType: a.mimeType,
          sizeBytes: a.sizeBytes,
          inline: a.inline,
          downloadUrl: `/api/v1/webmail/messages/${rec.uid}/attachments/${a.index}/download?${qs}`,
        })),
      };
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  });

  route('GET', '/api/webmail/messages/:uid/html', {}, async ({ accountId, user, params, url, res }) => {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    const mailbox = String(url.searchParams.get('mailbox') || 'INBOX').replace(/[\r\n\0]/g, '').trim().slice(0, 120) || 'INBOX';
    const uid = Number(params.uid);
    const allowImages = url.searchParams.get('allowImages') === '1';
    try {
      const rec = await loadParsedMessageCached(user, settings, creds, mailbox, uid, { markSeen: false, allowImages });
      const innerHtml = rec.parsed.html || `<pre style="white-space:pre-wrap;font-family:system-ui,sans-serif">${escHtml(rec.parsed.text || '')}</pre>`;
      const doc = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:14px 16px;background:#ffffff;color:#111827;font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;overflow-wrap:anywhere;}img{max-width:100%;height:auto;}table{max-width:100%;}pre{white-space:pre-wrap;overflow-x:auto;}a{color:#2563eb;}blockquote{margin:8px 0;padding-left:12px;border-left:3px solid #cbd5e1;color:#475569;}</style></head><body>${innerHtml}</body></html>`;
      const buf = Buffer.from(doc, 'utf8');
      const csp = allowImages
        ? "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
        : "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
      res.removeHeader?.('X-Frame-Options');
      res.removeHeader?.('Content-Security-Policy');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(buf.length),
        'Content-Security-Policy': csp,
        'X-Frame-Options': 'SAMEORIGIN',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end(buf);
      return RAW_RESPONSE;
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  });

  route('GET', '/api/webmail/messages/:uid/attachments/:idx/download', {}, async ({ accountId, user, params, url, res }) => {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    const mailbox = String(url.searchParams.get('mailbox') || 'INBOX').replace(/[\r\n\0]/g, '').trim().slice(0, 120) || 'INBOX';
    const uid = Number(params.uid);
    const idx = Number(params.idx);
    if (!Number.isInteger(idx) || idx < 0) throw new HttpError(400, 'Некорректный индекс вложения');
    const inline = url.searchParams.get('inline') === '1' || url.searchParams.get('mode') === 'preview';
    try {
      const rec = await loadParsedMessageCached(user, settings, creds, mailbox, uid, { markSeen: false, allowImages: false });
      const att = rec.parsed.attachments.find(a => a.index === idx);
      if (!att) throw new HttpError(404, 'Вложение не найдено');

      const baseMime = String(att.mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      const allowInline = inline && SAFE_PREVIEW_MIMES.has(baseMime);
      const asciiName = att.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      const utf8Name = encodeURIComponent(att.filename);
      const disp = allowInline ? 'inline' : 'attachment';

      res.removeHeader?.('X-Frame-Options');
      res.removeHeader?.('Content-Security-Policy');
      res.writeHead(200, {
        'Content-Type': baseMime || 'application/octet-stream',
        'Content-Length': String(att.content.length),
        'Content-Disposition': `${disp}; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`,
        'Content-Security-Policy': allowInline ? "default-src 'none'; frame-ancestors 'self'" : "default-src 'none'; sandbox",
        'X-Frame-Options': allowInline ? 'SAMEORIGIN' : 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end(att.content);
      return RAW_RESPONSE;
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  });

  route('POST', '/api/webmail/messages/:uid/flags', { maxBodyBytes: 4 * 1024 }, async ({ accountId, user, params, body }) => {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    rejectUnknownFields(body || {}, ['mailbox', 'seen', 'flagged']);
    const mailbox = String(body?.mailbox || 'INBOX').replace(/[\r\n\0]/g, '').trim().slice(0, 120) || 'INBOX';
    const uid = Number(params.uid);
    try {
      await setImapMessageFlags(creds.imap, {
        mailbox,
        uid,
        seen: typeof body?.seen === 'boolean' ? body.seen : undefined,
        flagged: typeof body?.flagged === 'boolean' ? body.flagged : undefined,
      });
      clearUserMailCaches(user.id);
      return { ok: true };
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  });

  route('POST', '/api/webmail/messages/:uid/move', { maxBodyBytes: 4 * 1024 }, async ({ accountId, user, params, body }) => {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    rejectUnknownFields(body || {}, ['mailbox', 'targetMailbox', 'deletePermanent']);
    const mailbox = String(body?.mailbox || 'INBOX').replace(/[\r\n\0]/g, '').trim().slice(0, 120) || 'INBOX';
    const targetMailbox = body?.targetMailbox ? String(body.targetMailbox).replace(/[\r\n\0]/g, '').trim().slice(0, 120) : '';
    const deletePermanent = Boolean(body?.deletePermanent);
    const uid = Number(params.uid);
    if (!targetMailbox && !deletePermanent) throw new HttpError(400, 'Укажите папку назначения или удаление');
    try {
      const out = await moveOrDeleteImapMessage(creds.imap, {
        mailbox,
        uid,
        targetMailbox,
        expunge: deletePermanent,
      });
      clearUserMailCaches(user.id);
      return out;
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  });

  /* ==================== Send Email & Convert to Task ==================== */

  route('POST', '/api/webmail/send', { maxBodyBytes: 20 * 1024 * 1024 }, async ({ accountId, user, body, ip, userAgent }) => {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    rejectUnknownFields(body || {}, ['to', 'cc', 'subject', 'text', 'signatureLang', 'inReplyTo', 'references', 'attachments', 'fileIds']);

    const to = str(body?.to, 'Кому', { required: true, max: 1500 });
    const cc = body?.cc ? str(body.cc, 'Копия', { max: 1500 }) : '';
    const subject = str(body?.subject, 'Тема', { required: true, min: 1, max: 300 });
    const text = str(body?.text, 'Текст письма', { required: true, min: 1, max: 100_000 });
    const signatureLang = body?.signatureLang !== undefined
      ? oneOf(body.signatureLang, SIGNATURE_LANGS, 'auto', 'Язык подписи')
      : undefined;
    const inReplyTo = body?.inReplyTo ? str(body.inReplyTo, 'In-Reply-To', { max: 255 }) : '';
    const references = body?.references ? str(body.references, 'References', { max: 1000 }) : '';

    const rawAttachments = Array.isArray(body?.attachments) ? body.attachments : [];
    const fileIds = Array.isArray(body?.fileIds) ? body.fileIds.map(Number).filter(n => Number.isInteger(n) && n > 0) : [];
    if (rawAttachments.length + fileIds.length > 10) {
      throw new HttpError(400, 'Можно прикрепить не более 10 файлов к одному письму');
    }

    const attachments = [];
    let totalAttBytes = 0;
    for (const a of rawAttachments) {
      const b64 = String(a?.dataBase64 || '').replace(/\s+/g, '');
      const buf = Buffer.from(b64, 'base64');
      if (!buf.length) continue;
      totalAttBytes += buf.length;
      if (totalAttBytes > 12 * 1024 * 1024) {
        throw new HttpError(413, 'Суммарный размер вложений не может превышать 12 МБ');
      }
      attachments.push({
        filename: String(a?.filename || 'attachment').slice(0, 180),
        contentType: String(a?.contentType || 'application/octet-stream').slice(0, 120),
        content: buf,
      });
    }
    for (const fid of fileIds) {
      const fAtt = await readStoredFileAsAttachment(effectiveDb, cfg, user, fid, ip, userAgent);
      totalAttBytes += fAtt.content.length;
      if (totalAttBytes > 12 * 1024 * 1024) {
        throw new HttpError(413, 'Суммарный размер вложений не может превышать 12 МБ');
      }
      attachments.push(fAtt);
    }

    const sigCtx = loadUserSignatureContext(user.id, accountId);
    const logoAsset = getActiveCompanyLogoAsset(sigCtx.sysRow, cfg);
    const outbound = buildOutboundMailBodies({
      plainTextBody: text,
      userRow: sigCtx.userRow || user,
      accountRow: { ...(sigCtx.accountRow || {}), email: creds.email, display_name: creds.displayName },
      settings,
      signatureLang,
      uiLang: sigCtx.userRow?.preferredLanguage || '',
      logoBuffer: logoAsset?.buffer,
      logoMime: logoAsset?.mimeType,
      hasLogo: Boolean(logoAsset?.buffer?.length),
    });

    let sendRes;
    try {
      sendRes = await sendMailWithSmtp(creds.smtp, {
        to,
        cc,
        subject,
        text: outbound.text,
        html: outbound.html,
        inlineImages: outbound.inlineImages,
        inReplyTo,
        references,
        attachments,
      });
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }

    const sentCopy = await saveImapSentCopy(creds.imap, sendRes.rawMessage).catch(() => ({ saved: false }));
    clearUserMailCaches(user.id);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.sent',
      targetType: 'user',
      targetId: String(user.id),
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { recipients: sendRes.recipients.length, attachmentCount: attachments.length, savedSentCopy: sentCopy.saved },
    });

    return { ok: true, messageId: sendRes.messageId, recipients: sendRes.recipients, savedSentCopy: sentCopy.saved };
  });

  route('POST', '/api/webmail/messages/:uid/prepare-task', { maxBodyBytes: 8 * 1024 }, async ({ accountId, user, params, body, ip, userAgent }) => {
    if (!hasPermission(user, 'tasks_manage') && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Нет прав на создание задач');
    }
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    rejectUnknownFields(body || {}, ['mailbox', 'attachmentIndexes']);
    const mailbox = String(body?.mailbox || 'INBOX').replace(/[\r\n\0]/g, '').trim().slice(0, 120) || 'INBOX';
    const uid = Number(params.uid);
    const idxs = Array.isArray(body?.attachmentIndexes)
      ? body.attachmentIndexes.map(Number).filter(n => Number.isInteger(n) && n >= 0).slice(0, 10)
      : [];

    let rec;
    try {
      rec = await loadParsedMessageCached(user, settings, creds, mailbox, uid, { markSeen: false, allowImages: false });
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }

    const p = rec.parsed;
    const savedFiles = [];
    for (const i of idxs) {
      const att = p.attachments.find(a => a.index === i);
      if (!att || !att.content.length) continue;
      const stream = Readable.from([att.content]);
      const stored = await handleStreamingUpload(effectiveDb, cfg, stream, user, {
        rawFilename: att.filename,
        declaredBytes: att.content.length,
        mimeTypeOverride: att.mimeType,
        ip,
        userAgent,
      });
      savedFiles.push(stored);
    }

    const fromStr = (p.from || []).map(x => (x.name ? `${x.name} <${x.address}>` : x.address)).join(', ');
    const headerNote = [
      fromStr ? `От: ${fromStr}` : '',
      p.dateIso ? `Дата: ${p.dateIso.replace('T', ' ').slice(0, 19)} UTC` : '',
    ].filter(Boolean).join(' · ');
    const description = [headerNote, p.text || ''].filter(Boolean).join('\n\n').slice(0, 9500);

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.prepare_task',
      targetType: 'user',
      targetId: String(user.id),
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { uid, importedAttachments: savedFiles.length },
    });

    return {
      title: String(p.subject || 'Задача из письма').slice(0, 180),
      description,
      fileIds: savedFiles.map(f => f.id),
      files: savedFiles,
    };
  });

  /* ==================== Super Admin / Admin Mail Policy & Auto-Provisioning ==================== */

  route('GET', '/api/admin/webmail/settings', { roles: ['super_admin', 'admin'] }, ({ user }) => {
    const settings = getMailSystemSettings(db, cfg);
    const allUsers = db.all(
      `SELECT u.id, u.name, u.email, u.access, u.active, u.deleted_at,
              COALESCE(u.account_status, 'active') AS accountStatus
       FROM users u
       WHERE u.deleted_at IS NULL
       ORDER BY u.active DESC, u.id ASC`
    );
    const accounts = [];
    for (const u of allUsers) {
      if (!isSuperAdmin(user) && u.access === 'super_admin') continue;
      const acct = getPublicMailAccount(db, u.id, settings);
      accounts.push({
        userId: Number(u.id),
        name: u.name,
        pmEmail: u.email,
        access: u.access,
        active: Boolean(u.active),
        accountStatus: u.accountStatus,
        ...acct,
      });
    }
    const logoUrl = `/api/v1/webmail/signature/logo?v=${settings.signatureCustomLogo ? 'custom' : 'default'}`;
    return {
      settings: isSuperAdmin(user)
        ? { ...settings, signatureLogoUrl: logoUrl }
        : {
            enabled: settings.enabled,
            imapHost: settings.imapHost,
            imapPort: settings.imapPort,
            imapSecurity: settings.imapSecurity,
            smtpHost: settings.smtpHost,
            smtpPort: settings.smtpPort,
            smtpSecurity: settings.smtpSecurity,
            autoMode: settings.autoMode,
            allowCustomHost: settings.allowCustomHost,
            allowCustomEmail: settings.allowCustomEmail,
            cpanelTokenConfigured: false,
            signatureEnabled: settings.signatureEnabled,
            signatureDefaultLang: settings.signatureDefaultLang,
            signatures: settings.signatures,
            signatureCustomLogo: settings.signatureCustomLogo,
            signatureLogoUrl: logoUrl,
          },
      accounts,
    };
  });

  route('PUT', '/api/admin/webmail/settings', { roles: ['super_admin'], maxBodyBytes: 1024 * 1024 }, async ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, [
      'enabled', 'imapHost', 'imapPort', 'imapSecurity',
      'smtpHost', 'smtpPort', 'smtpSecurity',
      'allowedHosts', 'allowCustomHost', 'allowCustomEmail',
      'autoMode', 'cpanelUrl', 'cpanelUser', 'cpanelToken', 'clearCpanelToken',
      'signatureEnabled', 'signatureDefaultLang', 'signatures', 'signatureLogoBase64', 'resetSignatureLogo',
    ]);
    const updated = saveMailSystemSettings(db, cfg, user, body || {});
    await assertAllowedMailHost(updated.imapHost, updated, cfg, { enforceAllowList: false });
    await assertAllowedMailHost(updated.smtpHost, updated, cfg, { enforceAllowList: false });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.system_updated',
      targetType: 'system',
      targetId: 'webmail',
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        enabled: updated.enabled,
        imapHost: updated.imapHost,
        smtpHost: updated.smtpHost,
        autoMode: updated.autoMode,
      },
    });
    return { ok: true, settings: updated };
  });

  route('POST', '/api/admin/webmail/users/:id/discover', { roles: ['super_admin', 'admin'], maxBodyBytes: 1024 }, async ({ user, params, body }) => {
    const uid = Number(params.id);
    const target = db.get('SELECT id, access, deleted_at FROM users WHERE id = ?', uid);
    if (!target || target.deleted_at) throw new HttpError(404, 'Сотрудник не найден');
    if (uid !== user.id && !canActorManageSecurity(user, target)) throw new HttpError(403, 'Недостаточно прав для настройки почты этого сотрудника');
    rejectUnknownFields(body || {}, ['email']);
    return discoverMailServers(body?.email, getMailSystemSettings(db, cfg), cfg);
  });

  route('PUT', '/api/admin/webmail/users/:id', { roles: ['super_admin', 'admin'], maxBodyBytes: 16 * 1024 }, async ({ accountId, createExtra, user, params, body, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    const target = db.get("SELECT id, name, email, access, active, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?", uid);
    if (!target || target.deleted_at) throw new HttpError(404, 'Сотрудник не найден');
    if (uid !== user.id && !canActorManageSecurity(user, target)) {
      throw new HttpError(403, 'Недостаточно прав для настройки почты этого сотрудника');
    }

    rejectUnknownFields(body || {}, ['email', 'displayName', 'password', 'imapHost', 'imapPort', 'imapSecurity', 'smtpHost', 'smtpPort', 'smtpSecurity', 'verifyNow', 'signatureLang', 'signaturePhone', 'signatureTitle']);
    const settings = getMailSystemSettings(db, cfg);
    const existingRow = createExtra ? null : readMailRow(db, uid, accountId);
    const email = emailStr(body?.email || existingRow?.email || target.email);
    assertUniqueMailAddress(db, uid, email, accountId);
    const displayName = body?.displayName !== undefined
      ? str(body.displayName, 'Отображаемое имя', { max: 120 }).trim()
      : (existingRow?.display_name || target.name || '');
    const signatureLang = body?.signatureLang !== undefined
      ? oneOf(body.signatureLang, SIGNATURE_LANGS, existingRow?.signature_lang || 'auto', 'Язык подписи')
      : existingRow?.signature_lang;
    const signaturePhone = body?.signaturePhone !== undefined
      ? str(body.signaturePhone, 'Телефон для подписи', { required: false, max: 64 }).trim()
      : existingRow?.signature_phone;
    const signatureTitle = body?.signatureTitle !== undefined
      ? str(body.signatureTitle, 'Должность для подписи', { required: false, max: 120 }).trim()
      : existingRow?.signature_title;

    const imapHost = normalizeMailHostname(body?.imapHost || existingRow?.imap_host || settings.imapHost);
    const smtpHost = normalizeMailHostname(body?.smtpHost || existingRow?.smtp_host || settings.smtpHost || imapHost);
    const imapPort = Number(body?.imapPort || existingRow?.imap_port || settings.imapPort || 993);
    const smtpPort = Number(body?.smtpPort || existingRow?.smtp_port || settings.smtpPort || 465);
    const imapSecurity = oneOf(body?.imapSecurity || existingRow?.imap_security || settings.imapSecurity, ['tls', 'starttls', 'plain'], settings.imapSecurity, 'Защита IMAP');
    const smtpSecurity = oneOf(body?.smtpSecurity || existingRow?.smtp_security || settings.smtpSecurity, ['tls', 'starttls', 'plain'], settings.smtpSecurity, 'Защита SMTP');

    await assertAllowedMailHost(imapHost, settings, cfg, { enforceAllowList: !isSuperAdmin(user) });
    await assertAllowedMailHost(smtpHost, settings, cfg, { enforceAllowList: !isSuperAdmin(user) });

    let password = typeof body?.password === 'string' ? body.password : '';
    if (!password && existingRow?.password_enc) {
      requireSameMailTarget(existingRow, email, imapHost, smtpHost);
      password = getDecryptedMailCredentials(db, cfg, target, settings, accountId).password;
    }
    if (!password) throw new HttpError(400, 'Укажите пароль почтового ящика сотрудника');

    let status = 'admin_preconfigured';
    let lastError = '';
    let verified = false;
    if (body?.verifyNow !== false) {
      const allowLocalInTest = Boolean(cfg?.integrations?.allowLocalInTest || cfg?.isTest);
      try {
        await testImapConnection({
          host: imapHost, port: imapPort, security: imapSecurity,
          user: email, password, ca: cfg?.mailCa || cfg?.smtp?.ca || '', allowLocalInTest,
        });
        await verifySmtpConnectionWithConfig({
          host: smtpHost, port: smtpPort, security: smtpSecurity,
          user: email, password, from: email, ca: cfg?.mailCa || cfg?.smtp?.ca || '',
        });
        status = 'connected';
        verified = true;
      } catch (err) {
        // Do not replace working credentials on a failed explicit connection attempt.
        if (body?.verifyNow === true) {
          throw new HttpError(422, 'Проверка не пройдена. Проверьте пароль и серверы. Изменения не сохранены.', 'MAIL_VERIFY_FAILED');
        }
        lastError = String(err?.message || 'Проверка не пройдена').slice(0, 220);
      }
    }

    saveUserMailAccount(db, cfg, {
      accountId, createExtra,
      userId: uid,
      actorId: user.id,
      email,
      displayName,
      imapHost,
      imapPort,
      imapSecurity,
      smtpHost,
      smtpPort,
      smtpSecurity,
      password,
      authMode: 'admin_preconfigured',
      status,
      lastError,
      touchConnected: verified,
      touchChecked: body?.verifyNow !== false,
      signatureLang,
      signaturePhone,
      signatureTitle,
    });
    clearUserMailCaches(uid);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.admin_preconfigured',
      targetType: 'user',
      targetId: String(uid),
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { imapHost, verified },
    });

    return { ok: true, verified, account: getPublicMailAccount(db, uid, settings, accountId) };
  });

  route('POST', '/api/admin/webmail/users/:id/provision', { roles: ['super_admin'], maxBodyBytes: 8 * 1024 }, async ({ accountId, createExtra, user, params, body, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    const target = db.get('SELECT id, name, email, active, deleted_at FROM users WHERE id = ?', uid);
    if (!target || target.deleted_at) throw new HttpError(404, 'Сотрудник не найден');
    rejectUnknownFields(body || {}, ['email', 'password', 'quotaMb']);

    const settings = getMailSystemSettings(db, cfg);
    if (accountId && !createExtra) readMailRow(db, uid, accountId);
    const email = emailStr(body?.email || target.email);
    assertUniqueMailAddress(db, uid, email, accountId);
    const password = typeof body?.password === 'string' && body.password.trim().length >= 8
      ? body.password.trim()
      : `${crypto.randomBytes(12).toString('base64url')}!A9`;

    await provisionMailboxViaCpanel(db, cfg, {
      email,
      password,
      quotaMb: body?.quotaMb,
    });

    saveUserMailAccount(db, cfg, {
      accountId, createExtra,
      userId: uid,
      actorId: user.id,
      email,
      displayName: target.name || '',
      imapHost: settings.imapHost,
      imapPort: settings.imapPort,
      imapSecurity: settings.imapSecurity,
      smtpHost: settings.smtpHost,
      smtpPort: settings.smtpPort,
      smtpSecurity: settings.smtpSecurity,
      password,
      authMode: 'auto_cpanel',
      status: 'admin_preconfigured',
      lastError: '',
      touchConnected: true,
      touchChecked: true,
    });
    clearUserMailCaches(uid);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.cpanel_provisioned',
      targetType: 'user',
      targetId: String(uid),
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { domain: email.split('@')[1] || '' },
    });

    return { ok: true, account: getPublicMailAccount(db, uid, settings, accountId) };
  });

  route('POST', '/api/admin/webmail/users/:id/test', { roles: ['super_admin', 'admin'] }, async ({ accountId, user, params }) => {
    const uid = Number(params.id);
    const target = db.get('SELECT id, name, email, access, deleted_at FROM users WHERE id = ?', uid);
    if (!target || target.deleted_at) throw new HttpError(404, 'Сотрудник не найден');
    if (uid !== user.id && !canActorManageSecurity(user, target)) {
      throw new HttpError(403, 'Недостаточно прав для проверки почты этого сотрудника');
    }
    const settings = getMailSystemSettings(db, cfg);
    const creds = getDecryptedMailCredentials(db, cfg, target, settings, accountId);
    await assertAllowedMailHost(creds.imap.host, settings, cfg, { enforceAllowList: !isSuperAdmin(user) });
    await assertAllowedMailHost(creds.smtp.host, settings, cfg, { enforceAllowList: !isSuperAdmin(user) });
    try {
      const imapRes = await testImapConnection(creds.imap);
      const smtpRes = await verifySmtpConnectionWithConfig(creds.smtp);
      updateMailAccountStatus(db, uid, { status: 'connected', lastError: '', touchChecked: true }, accountId);
      return { ok: true, imap: imapRes, smtp: smtpRes, account: getPublicMailAccount(db, uid, settings, accountId) };
    } catch (err) {
      throw mapMailError(db, uid, err, accountId);
    }
  });

  route('GET', '/api/admin/webmail/users/:id', { roles: ['super_admin', 'admin'] }, ({ accountId, user, params }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    const target = db.get("SELECT id, name, email, access, active, deleted_at, COALESCE(account_status, 'active') AS accountStatus FROM users WHERE id = ?", uid);
    if (!target || target.deleted_at) throw new HttpError(404, 'Сотрудник не найден');
    if (uid !== user.id && !canActorManageSecurity(user, target)) {
      throw new HttpError(403, 'Недостаточно прав для просмотра почты этого сотрудника');
    }
    const settings = getMailSystemSettings(db, cfg);
    const account = getPublicMailAccount(db, uid, settings, accountId);
    return {
      user: {
        id: Number(target.id),
        name: target.name || '',
        pmEmail: target.email || '',
        access: target.access,
        active: Boolean(target.active),
        accountStatus: target.accountStatus,
      },
      account,
      accounts: listMailAccounts(db, uid, settings, account),
      defaults: {
        imapHost: settings.imapHost,
        imapPort: settings.imapPort,
        imapSecurity: settings.imapSecurity,
        smtpHost: settings.smtpHost,
        smtpPort: settings.smtpPort,
        smtpSecurity: settings.smtpSecurity,
      },
      canCpanel: Boolean(isSuperAdmin(user) && settings.cpanelUrl && settings.cpanelUser && settings.cpanelTokenConfigured),
      signature: buildSignaturePayloadForUser(uid, settings, accountId),
    };
  });

  route('POST', '/api/admin/webmail/users/:id/repair', { roles: ['super_admin', 'admin'], maxBodyBytes: 16 * 1024 }, async ({ accountId, user, params, body, ip, userAgent }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    const target = db.get('SELECT id, name, email, access, active, deleted_at FROM users WHERE id = ?', uid);
    if (!target || target.deleted_at) throw new HttpError(404, 'Сотрудник не найден');
    if (uid !== user.id && !canActorManageSecurity(user, target)) {
      throw new HttpError(403, 'Недостаточно прав для диагностики почты этого сотрудника');
    }
    rejectUnknownFields(body || {}, ['mode', 'email', 'password', 'imapHost', 'imapPort', 'imapSecurity', 'smtpHost', 'smtpPort', 'smtpSecurity']);

    const settings = getMailSystemSettings(db, cfg);
    const existingRow = readMailRow(db, uid, accountId);
    const mode = oneOf(body?.mode, ['auto', 'sync_defaults', 'cpanel_sync_password'], 'auto', 'Режим восстановления');
    const steps = [];
    const email = emailStr(body?.email || existingRow?.email || target.email);
    assertUniqueMailAddress(db, uid, email, accountId);
    const displayName = existingRow?.display_name || target.name || '';
    let password = typeof body?.password === 'string' && body.password.length > 0 ? body.password : '';
    if (!password && existingRow?.password_enc) {
      requireSameMailTarget(existingRow, email, normalizeMailHostname(body.imapHost || existingRow.imap_host), normalizeMailHostname(body.smtpHost || existingRow.smtp_host));
      try {
        password = getDecryptedMailCredentials(db, cfg, target, settings, accountId).password;
        steps.push({ stage: 'decrypt', ok: true, detail: 'Пароль почты расшифрован из хранилища' });
      } catch (decErr) {
        steps.push({ stage: 'decrypt', ok: false, detail: decErr.message });
      }
    }
    if (!password) {
      updateMailAccountStatus(db, uid, { status: 'needs_reauth', lastError: 'Не задан пароль почтового ящика', touchChecked: true }, accountId);
      return {
        ok: false,
        repaired: false,
        errorCode: 'PASSWORD_REQUIRED',
        reason: 'Укажите новый пароль почтового ящика для удалённого восстановления',
        steps,
        account: getPublicMailAccount(db, uid, settings, accountId),
      };
    }

    if (mode === 'cpanel_sync_password') {
      if (!isSuperAdmin(user)) throw new HttpError(403, 'Синхронизация пароля через cPanel доступна только Super Admin');
      try {
        await syncMailboxPasswordViaCpanel(db, cfg, { email, password });
        steps.push({ stage: 'cpanel', ok: true, detail: `Пароль ящика ${email} обновлён на сервере через cPanel UAPI` });
      } catch (cpErr) {
        steps.push({ stage: 'cpanel', ok: false, detail: cpErr.message });
        updateMailAccountStatus(db, uid, { status: 'error', lastError: cpErr.message, touchChecked: true }, accountId);
        return {
          ok: false,
          repaired: false,
          errorCode: cpErr.code || 'CPANEL_SYNC_FAILED',
          reason: cpErr.message,
          steps,
          account: getPublicMailAccount(db, uid, settings, accountId),
        };
      }
    }

    const allowLocalInTest = Boolean(cfg?.integrations?.allowLocalInTest || cfg?.isTest);
    const curImapHost = normalizeMailHostname(body?.imapHost || existingRow?.imap_host || settings.imapHost);
    const curSmtpHost = normalizeMailHostname(body?.smtpHost || existingRow?.smtp_host || settings.smtpHost || curImapHost);
    const curImapPort = Number(body?.imapPort || existingRow?.imap_port || settings.imapPort || 993);
    const curSmtpPort = Number(body?.smtpPort || existingRow?.smtp_port || settings.smtpPort || 465);
    const curImapSec = oneOf(body?.imapSecurity || existingRow?.imap_security || settings.imapSecurity, ['tls', 'starttls', 'plain'], settings.imapSecurity, 'Защита IMAP');
    const curSmtpSec = oneOf(body?.smtpSecurity || existingRow?.smtp_security || settings.smtpSecurity, ['tls', 'starttls', 'plain'], settings.smtpSecurity, 'Защита SMTP');

    const candidatePairs = [];
    const pushPair = (ih, ipPort, isec, sh, spPort, ssec, label) => {
      if (!ih || !sh) return;
      const key = `${ih}:${ipPort}:${isec}|${sh}:${spPort}:${ssec}`;
      if (!candidatePairs.some(x => x.key === key)) {
        candidatePairs.push({ key, imapHost: ih, imapPort: ipPort, imapSecurity: isec, smtpHost: sh, smtpPort: spPort, smtpSecurity: ssec, label });
      }
    };

    if (mode !== 'sync_defaults') {
      pushPair(curImapHost, curImapPort, curImapSec, curSmtpHost, curSmtpPort, curSmtpSec, 'Текущие параметры ящика');
    }
    // Only an explicit reset can send another provider's credentials to the company server.
    if (mode === 'sync_defaults' || (curImapHost === settings.imapHost && curSmtpHost === settings.smtpHost)) {
      pushPair(settings.imapHost, settings.imapPort, settings.imapSecurity, settings.smtpHost, settings.smtpPort, settings.smtpSecurity, 'Системные параметры по умолчанию');
    }
    const ih = mode === 'sync_defaults' ? settings.imapHost : curImapHost;
    const sh = mode === 'sync_defaults' ? settings.smtpHost : curSmtpHost;
    pushPair(ih, 993, 'tls', sh, 465, 'tls', 'Стандартный TLS (993 / 465)');
    pushPair(ih, 993, 'tls', sh, 587, 'starttls', 'TLS / STARTTLS (993 / 587)');
    pushPair(ih, 143, 'starttls', sh, 587, 'starttls', 'Резервный STARTTLS (143 / 587)');

    let winning = null;
    let lastFailReason = '';
    let lastFailCode = 'MAIL_UPSTREAM_ERROR';
    for (const cand of candidatePairs) {
      try {
        await assertAllowedMailHost(cand.imapHost, settings, cfg, { enforceAllowList: !isSuperAdmin(user) });
        await assertAllowedMailHost(cand.smtpHost, settings, cfg, { enforceAllowList: !isSuperAdmin(user) });
        await testImapConnection({
          host: cand.imapHost, port: cand.imapPort, security: cand.imapSecurity,
          user: email, password, ca: cfg?.mailCa || cfg?.smtp?.ca || '', allowLocalInTest,
        });
        await verifySmtpConnectionWithConfig({
          host: cand.smtpHost, port: cand.smtpPort, security: cand.smtpSecurity,
          user: email, password, from: email, ca: cfg?.mailCa || cfg?.smtp?.ca || '',
        });
        steps.push({ stage: 'probe', ok: true, detail: `${cand.label}: IMAP ${cand.imapHost}:${cand.imapPort} (${cand.imapSecurity}) + SMTP ${cand.smtpHost}:${cand.smtpPort} (${cand.smtpSecurity}) — OK` });
        winning = cand;
        break;
      } catch (err) {
        const msg = String(err?.message || 'Ошибка соединения').slice(0, 180);
        lastFailReason = msg;
        const isAuthFail = err?.code === 'MAIL_AUTH_FAILED' || /535|authentication failed|invalid credentials/i.test(msg);
        lastFailCode = isAuthFail ? 'MAIL_AUTH_FAILED' : (err?.code || 'MAIL_UPSTREAM_ERROR');
        steps.push({ stage: 'probe', ok: false, detail: `${cand.label} (${cand.imapHost}:${cand.imapPort}/${cand.smtpHost}:${cand.smtpPort}): ${msg}` });
        if (isAuthFail) break;
      }
    }

    if (!winning) {
      const nextStatus = lastFailCode === 'MAIL_AUTH_FAILED' ? 'needs_reauth' : 'error';
      updateMailAccountStatus(db, uid, { status: nextStatus, lastError: lastFailReason, touchChecked: true }, accountId);
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'webmail.admin_repair_failed',
        targetType: 'user',
        targetId: String(uid),
        status: 'failure',
        ipAddress: ip,
        userAgent,
        details: { mode, reason: lastFailReason, errorCode: lastFailCode },
      });
      return {
        ok: false,
        repaired: false,
        errorCode: lastFailCode,
        reason: lastFailReason,
        steps,
        account: getPublicMailAccount(db, uid, settings, accountId),
      };
    }

    saveUserMailAccount(db, cfg, {
      accountId,
      userId: uid,
      actorId: user.id,
      email,
      displayName,
      imapHost: winning.imapHost,
      imapPort: winning.imapPort,
      imapSecurity: winning.imapSecurity,
      smtpHost: winning.smtpHost,
      smtpPort: winning.smtpPort,
      smtpSecurity: winning.smtpSecurity,
      password,
      authMode: existingRow?.auth_mode === 'auto_cpanel' ? 'auto_cpanel' : 'admin_preconfigured',
      status: 'connected',
      lastError: '',
      touchConnected: true,
      touchChecked: true,
    });
    clearUserMailCaches(uid);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.admin_repaired',
      targetType: 'user',
      targetId: String(uid),
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { mode, imapHost: winning.imapHost, imapPort: winning.imapPort, smtpHost: winning.smtpHost, smtpPort: winning.smtpPort },
    });

    return {
      ok: true,
      repaired: true,
      mode,
      steps,
      account: getPublicMailAccount(db, uid, settings, accountId),
    };
  });

  route('DELETE', '/api/admin/webmail/users/:id', { roles: ['super_admin', 'admin'] }, ({ accountId, user, params, ip, userAgent }) => {
    const uid = Number(params.id);
    const target = db.get('SELECT id, access, deleted_at FROM users WHERE id = ?', uid);
    if (!target || target.deleted_at) throw new HttpError(404, 'Сотрудник не найден');
    if (uid !== user.id && !canActorManageSecurity(user, target)) {
      throw new HttpError(403, 'Недостаточно прав для отключения почты этого сотрудника');
    }
    deleteMailRow(db, uid, accountId);
    clearUserMailCaches(uid);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.admin_disconnected',
      targetType: 'user',
      targetId: String(uid),
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return { ok: true };
  });
}
