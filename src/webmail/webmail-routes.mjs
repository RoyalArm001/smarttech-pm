import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { RAW_RESPONSE } from '../core/http.mjs';
import { canActorManageSecurity, hasPermission, isAdminOrAbove, isMissingSchemaError, isSuperAdmin } from '../auth/rbac.mjs';
import { emailStr, HttpError, oneOf, pickAllowed, rejectUnknownFields, str } from '../core/validation.mjs';
import { buildWebmailMessage, sendMailWithSmtp, verifySmtpConnectionWithConfig } from '../mail/mail.mjs';
import { TtlLruCache } from '../integrations/integrations-net.mjs';
import { handleStreamingUpload, streamDecryptedFileDownload } from '../storage/storage.mjs';
import {
  fetchImapRawMessage,
  listImapMailboxes,
  listImapMessages,
  listImapThreads,
  moveOrDeleteImapMessage,
  saveImapDraft,
  saveImapSentCopy,
  setImapMessageFlags,
  testImapConnection,
} from './webmail-imap.mjs';
import { discoverMailServers } from './webmail-discovery.mjs';
import { recordInteractiveInboxBaseline, runWebmailInboxSyncSweep } from './webmail-notify.mjs';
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
  createOrUpdateMailEmailLink,
  deleteMailRow,
  listMailAccounts,
  listMailEmailLinksForProject,
  readMailRow,
  getCompanySharedMailboxCredentials,
  getCompanySharedMailboxPolicy,
  getDecryptedMailCredentials,
  getMailSystemSettings,
  getPublicMailAccount,
  normalizeMailHostname,
  provisionMailboxViaCpanel,
  saveCompanySharedMailbox,
  saveMailSystemSettings,
  saveUserMailAccount,
  syncMailboxPasswordViaCpanel,
  updateCompanySharedMailboxStatus,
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
  const isCompany = accountId === 'company';
  const markStatus = (st, errMsg) => {
    if (isCompany) updateCompanySharedMailboxStatus(db, { status: st, lastError: errMsg });
    else updateMailAccountStatus(db, userId, { status: st, lastError: errMsg }, accountId);
  };
  if (err?.code === 'MAIL_AUTH_FAILED' || /535|authentication failed|invalid credentials/i.test(String(err?.message || ''))) {
    markStatus('needs_reauth', 'Неверный логин или пароль почтового ящика');
    return new HttpError(401, 'Неверный логин или пароль почтового ящика. Обновите данные подключения.', 'MAIL_AUTH_FAILED');
  }
  if (err instanceof HttpError) {
    if (err.status >= 500) markStatus('error', err.message);
    return err;
  }
  const msg = String(err?.message || 'Ошибка соединения с почтовым сервером').slice(0, 220);
  markStatus('error', msg);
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

export function registerWebmailRoutes(rawRoute, { db, workDb, cfg, notify }) {
  const effectiveDb = workDb || db;
  const route = (method, pattern, opts, handler) => rawRoute(method, pattern, opts, wrapSchemaGuard(ctx => {
    const requested = ctx.url?.searchParams.get('accountId') ?? '';
    const createExtra = requested === 'new' && (
      (method === 'PUT' && pattern === '/api/admin/webmail/users/:id') ||
      (method === 'POST' && pattern === '/api/admin/webmail/users/:id/provision')
    );
    if (requested && requested !== 'company' && !createExtra && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requested)) {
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
    const accountRow = accountId === 'company'
      ? (() => {
          const p = getCompanySharedMailboxPolicy(db, cfg);
          return p ? { email: p.email, display_name: p.displayName, signature_lang: 'auto', signature_phone: '', signature_title: '' } : null;
        })()
      : readMailRow(db, uid, accountId);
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

  const setupName = 'BebestPM-win.msi';
  const localWinFile = name => (!cfg.isProduction && cfg.appRoot ? path.join(cfg.appRoot, 'dist', 'windows', name) : '');
  const hasLocalSetup = () => {
    const p = localWinFile(setupName);
    if (!p || cfg.mailWindowsReleased) return false;
    try { return fs.statSync(p).isFile(); } catch { return false; }
  };

  route('GET', '/api/webmail/windows/download', {}, async ({ user, url, res }) => {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    const settings = getMailSystemSettings(db, cfg);
    const primary = getPublicMailAccount(db, user.id, settings);
    if (!settings.enabled || !listMailAccounts(db, user.id, settings, primary).some(a => a.configured)) {
      throw new HttpError(403, 'Нет доступа к корпоративной почте');
    }
    const targetName = setupName;
    const localTarget = localWinFile(targetName);
    const hasLocalTarget = Boolean(localTarget && !cfg.mailWindowsReleased && (() => {
      try { return fs.statSync(localTarget).isFile(); } catch { return false; }
    })());
    res.setHeader('Cache-Control', 'private, no-store');
    if (hasLocalTarget) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${targetName}"`,
        'Content-Length': fs.statSync(localTarget).size,
        'X-Content-Type-Options': 'nosniff',
      });
      await pipeline(fs.createReadStream(localTarget), res);
    } else if (cfg.mailWindowsReleased) {
      res.writeHead(302, {
        Location: `https://github.com/RoyalArm001/smarttech-pm/releases/download/mail-windows/${targetName}`,
        'Referrer-Policy': 'no-referrer',
      });
      res.end();
    } else {
      throw new HttpError(404, 'Установщик пока недоступен');
    }
    return RAW_RESPONSE;
  });

  route('GET', '/api/webmail/status', {}, ({ accountId, user }) => {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    const settings = getMailSystemSettings(db, cfg);
    const account = getPublicMailAccount(db, user.id, settings, accountId);
    const accounts = listMailAccounts(db, user.id, settings, account).filter(a => a.configured);
    return {
      enabled: settings.enabled,
      windowsDownload: Boolean(settings.enabled && accounts.length && (cfg.mailWindowsReleased || hasLocalSetup())),
      autoMode: 'auto_only',
      allowCustomHost: false,
      allowCustomEmail: false,
      mailNotifyEnabled: settings.mailNotifyEnabled,
      forceNotifications: settings.forceNotifications,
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
      accounts,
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

  // Credential changes go through the super-admin user editor, including for the administrator's own mailbox.
  // Older clients may still expose the personal setup wizard.
  const managedOnly = () => {
    throw new HttpError(403, 'Подключение почтового ящика выполняется администратором', 'MAIL_ADMIN_MANAGED');
  };
  route('POST', '/api/webmail/connect', {}, managedOnly);
  route('POST', '/api/webmail/disconnect', {}, managedOnly);
  route('DELETE', '/api/webmail/disconnect', {}, managedOnly);

  route('POST', '/api/webmail/test', { maxBodyBytes: 16 * 1024 }, async ({ accountId, user, body }) => {
    if (body && Object.keys(body).length) return managedOnly();
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    try {
      const imapRes = await testImapConnection(creds.imap);
      const smtpRes = await verifySmtpConnectionWithConfig(creds.smtp);
      updateMailAccountStatus(db, user.id, { status: 'connected', lastError: '', touchChecked: true }, accountId);
      return { ok: true, imap: imapRes, smtp: smtpRes, account: getPublicMailAccount(db, user.id, settings, accountId) };
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  });

  route('GET', '/api/webmail/contacts', {}, ({ user }) => {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    const settings = getMailSystemSettings(db, cfg);
    if (!settings.enabled) throw new HttpError(503, 'Корпоративная почта отключена администратором', 'MAIL_DISABLED');

    const contactsByEmail = new Map();
    const putContact = row => {
      const email = String(row?.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) return;
      const uid = Number(row?.userId || 0) || null;
      const existing = contactsByEmail.get(email);
      const next = {
        userId: uid,
        name: String(row?.name || '').trim() || email.split('@')[0],
        email,
        roleTitle: String(row?.roleTitle || '').trim(),
        department: String(row?.department || '').trim(),
        source: row?.source === 'mailbox' ? 'mailbox' : 'corporate',
        isSelf: Boolean(uid && uid === Number(user.id)),
      };
      if (!existing) {
        contactsByEmail.set(email, next);
        return;
      }
      contactsByEmail.set(email, {
        userId: existing.userId || next.userId,
        name: (next.source === 'mailbox' && next.name.length >= existing.name.length) ? next.name : (existing.name || next.name),
        email,
        roleTitle: existing.roleTitle || next.roleTitle,
        department: existing.department || next.department,
        source: existing.source === 'mailbox' || next.source === 'mailbox' ? 'mailbox' : 'corporate',
        isSelf: existing.isSelf || next.isSelf,
      });
    };

    const queries = [
      {
        sql: `SELECT uma.user_id AS userId, uma.email AS email,
                     COALESCE(NULLIF(uma.display_name, ''), u.name, '') AS name,
                     COALESCE(NULLIF(jp.name, ''), u.title, '') AS roleTitle,
                     COALESCE(NULLIF(d.name, ''), u.department, '') AS department,
                     'mailbox' AS source
              FROM user_mail_accounts uma
              JOIN users u ON u.id = uma.user_id
              LEFT JOIN job_positions jp ON jp.id = u.position_id
              LEFT JOIN departments d ON d.id = u.department_id
              WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active'
                AND COALESCE(uma.status, 'connected') <> 'revoked'`,
        fallback: `SELECT uma.user_id AS userId, uma.email AS email,
                          COALESCE(NULLIF(uma.display_name, ''), u.name, '') AS name,
                          COALESCE(u.title, '') AS roleTitle, '' AS department, 'mailbox' AS source
                   FROM user_mail_accounts uma
                   JOIN users u ON u.id = uma.user_id
                   WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(uma.status, 'connected') <> 'revoked'`,
      },
      {
        sql: `SELECT ume.user_id AS userId, ume.email AS email,
                     COALESCE(NULLIF(ume.display_name, ''), u.name, '') AS name,
                     COALESCE(NULLIF(jp.name, ''), u.title, '') AS roleTitle,
                     COALESCE(NULLIF(d.name, ''), u.department, '') AS department,
                     'mailbox' AS source
              FROM user_mail_extras ume
              JOIN users u ON u.id = ume.user_id
              LEFT JOIN job_positions jp ON jp.id = u.position_id
              LEFT JOIN departments d ON d.id = u.department_id
              WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active'
                AND COALESCE(ume.status, 'connected') <> 'revoked'`,
        fallback: `SELECT ume.user_id AS userId, ume.email AS email,
                          COALESCE(NULLIF(ume.display_name, ''), u.name, '') AS name,
                          COALESCE(u.title, '') AS roleTitle, '' AS department, 'mailbox' AS source
                   FROM user_mail_extras ume
                   JOIN users u ON u.id = ume.user_id
                   WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(ume.status, 'connected') <> 'revoked'`,
      },
      {
        sql: `SELECT u.id AS userId, u.email AS email, u.name AS name,
                     COALESCE(NULLIF(jp.name, ''), u.title, '') AS roleTitle,
                     COALESCE(NULLIF(d.name, ''), u.department, '') AS department,
                     'corporate' AS source
              FROM users u
              LEFT JOIN job_positions jp ON jp.id = u.position_id
              LEFT JOIN departments d ON d.id = u.department_id
              WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active'`,
        fallback: `SELECT u.id AS userId, u.email AS email, u.name AS name,
                          COALESCE(u.title, '') AS roleTitle, '' AS department, 'corporate' AS source
                   FROM users u
                   WHERE u.active = 1 AND u.deleted_at IS NULL`,
      },
    ];

    for (const q of queries) {
      let rows = [];
      try {
        rows = db.all(q.sql);
      } catch {
        try { rows = db.all(q.fallback); } catch { rows = []; }
      }
      for (const r of rows) putContact(r);
    }

    const contacts = [...contactsByEmail.values()].sort((a, b) =>
      String(a.name || a.email).localeCompare(String(b.name || b.email), 'hy')
    );
    return { contacts, total: contacts.length };
  });

  /* ==================== Folders, Messages & Reading ==================== */

  async function requireReadyCredentials(user, settings, accountId) {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    if (accountId === 'company') {
      const creds = getCompanySharedMailboxCredentials(db, cfg);
      await assertAllowedMailHost(creds.imap.host, settings, cfg, { enforceAllowList: false });
      await assertAllowedMailHost(creds.smtp.host, settings, cfg, { enforceAllowList: false });
      return creds;
    }
    if (!settings.enabled) throw new HttpError(503, 'Корпоративная почта отключена администратором', 'MAIL_DISABLED');
    const creds = getDecryptedMailCredentials(db, cfg, user, settings, accountId);
    await assertAllowedMailHost(creds.imap.host, settings, cfg);
    await assertAllowedMailHost(creds.smtp.host, settings, cfg);
    return creds;
  }

  function markConnectedStatus(creds, userId, accountId) {
    if (creds.row?.status === 'connected') return;
    if (accountId === 'company') updateCompanySharedMailboxStatus(db, { status: 'connected', lastError: '', touchChecked: true });
    else updateMailAccountStatus(db, userId, { status: 'connected', lastError: '', touchChecked: true }, accountId);
  }

  route('GET', '/api/webmail/folders', {}, folders);
  async function folders({ accountId, user, url }) {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    const forceRefresh = url.searchParams.get('refresh') === '1';
    const cacheKey = `${accountId === 'company' ? 'company' : user.id}:${accountId}:folders`;
    if (!forceRefresh) {
      const hit = foldersCache.get(cacheKey);
      if (hit) return { folders: hit, email: creds.email };
    }
    try {
      const folders = await listImapMailboxes(creds.imap);
      markConnectedStatus(creds, user.id, accountId);
      foldersCache.set(cacheKey, folders);
      return { folders, email: creds.email };
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  }

  route('GET', '/api/webmail/messages', {}, messages);
  async function messages({ accountId, user, url, interactive = true }) {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    const mailbox = String(url.searchParams.get('mailbox') || 'INBOX').replace(/[\r\n\0]/g, '').trim().slice(0, 120) || 'INBOX';
    const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
    const pageSize = Math.min(50, Math.max(5, Number.parseInt(url.searchParams.get('pageSize') || '25', 10) || 25));
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 160);
    const refresh = url.searchParams.get('refresh') === '1';

    const cacheKey = `${accountId === 'company' ? 'company' : user.id}:${accountId}:list:${mailbox}:${page}:${pageSize}:${q}`;
    if (!refresh) {
      const hit = msgListCache.get(cacheKey);
      if (hit) {
        if (interactive && accountId !== 'company' && mailbox.toUpperCase() === 'INBOX' && !q && page === 1) {
          recordInteractiveInboxBaseline(db, user.id, accountId, hit.messages);
        }
        return hit;
      }
    }
    try {
      const data = await listImapMessages(creds.imap, { mailbox, page, pageSize, query: q });
      markConnectedStatus(creds, user.id, accountId);
      if (interactive && accountId !== 'company' && mailbox.toUpperCase() === 'INBOX' && !q && page === 1) {
        recordInteractiveInboxBaseline(db, user.id, accountId, data.messages);
      }
      msgListCache.set(cacheKey, data);
      return data;
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  }

  async function listThreads({ accountId, user, mailbox = 'INBOX', limit = 40, query = '', unansweredOnly = false, minWaitingWorkingDays = 0, timeZone = 'Asia/Yerevan' }) {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    try {
      const data = await listImapThreads(creds.imap, {
        mailbox: String(mailbox || 'INBOX').replace(/[\r\n\0]/g, '').trim().slice(0, 120) || 'INBOX',
        ownEmail: creds.email,
        limit,
        query,
        unansweredOnly: Boolean(unansweredOnly),
        minWaitingWorkingDays: Number(minWaitingWorkingDays || 0),
        timeZone: timeZone || 'Asia/Yerevan',
      });
      markConnectedStatus(creds, user.id, accountId);
      return { ...data, email: creds.email };
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  }

  route('POST', '/api/webmail/sync-notifications', {}, async ({ user }) => {
    const settings = getMailSystemSettings(db, cfg);
    if (!settings.enabled || !settings.mailNotifyEnabled || !canUseWebmail(user)) {
      return { ok: true, checked: 0, notified: 0, skipped: 'disabled' };
    }
    if (typeof notify !== 'function') {
      return { ok: true, checked: 0, notified: 0, skipped: 'no_notifier' };
    }
    const res = await runWebmailInboxSyncSweep(db, cfg, {
      sendNotification: notify,
      userId: user.id,
      cooldownMs: 15_000,
    });
    return { ok: true, ...res };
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

  route('GET', '/api/webmail/messages/:uid', {}, readMessage);
  async function readMessage({ accountId, user, params, url }) {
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
  }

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

  route('GET', '/api/webmail/contacts', {}, ({ user }) => {
    if (!canUseWebmail(user)) throw new HttpError(403, 'Нет доступа к корпоративной почте');
    const settings = getMailSystemSettings(db, cfg);
    if (!settings.enabled) throw new HttpError(503, 'Корпоративная почта отключена администратором', 'MAIL_DISABLED');

    const contactsByEmail = new Map();
    const putContact = row => {
      const email = String(row?.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) return;
      const uid = Number(row?.userId || 0) || null;
      const existing = contactsByEmail.get(email);
      const next = {
        userId: uid,
        name: String(row?.name || '').trim() || email.split('@')[0],
        email,
        roleTitle: String(row?.roleTitle || '').trim(),
        department: String(row?.department || '').trim(),
        source: row?.source === 'mailbox' ? 'mailbox' : 'corporate',
        isSelf: Boolean(uid && uid === Number(user.id)),
      };
      if (!existing) {
        contactsByEmail.set(email, next);
        return;
      }
      contactsByEmail.set(email, {
        userId: existing.userId || next.userId,
        name: (next.source === 'mailbox' && next.name.length >= existing.name.length) ? next.name : (existing.name || next.name),
        email,
        roleTitle: existing.roleTitle || next.roleTitle,
        department: existing.department || next.department,
        source: existing.source === 'mailbox' || next.source === 'mailbox' ? 'mailbox' : 'corporate',
        isSelf: existing.isSelf || next.isSelf,
      });
    };

    const queries = [
      {
        sql: `SELECT uma.user_id AS userId, uma.email AS email,
                     COALESCE(NULLIF(uma.display_name, ''), u.name, '') AS name,
                     COALESCE(NULLIF(jp.name, ''), u.title, '') AS roleTitle,
                     COALESCE(NULLIF(d.name, ''), u.department, '') AS department,
                     'mailbox' AS source
              FROM user_mail_accounts uma
              JOIN users u ON u.id = uma.user_id
              LEFT JOIN job_positions jp ON jp.id = u.position_id
              LEFT JOIN departments d ON d.id = u.department_id
              WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active'
                AND COALESCE(uma.status, 'connected') <> 'revoked'`,
        fallback: `SELECT uma.user_id AS userId, uma.email AS email,
                          COALESCE(NULLIF(uma.display_name, ''), u.name, '') AS name,
                          COALESCE(u.title, '') AS roleTitle, '' AS department, 'mailbox' AS source
                   FROM user_mail_accounts uma
                   JOIN users u ON u.id = uma.user_id
                   WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(uma.status, 'connected') <> 'revoked'`,
      },
      {
        sql: `SELECT ume.user_id AS userId, ume.email AS email,
                     COALESCE(NULLIF(ume.display_name, ''), u.name, '') AS name,
                     COALESCE(NULLIF(jp.name, ''), u.title, '') AS roleTitle,
                     COALESCE(NULLIF(d.name, ''), u.department, '') AS department,
                     'mailbox' AS source
              FROM user_mail_extras ume
              JOIN users u ON u.id = ume.user_id
              LEFT JOIN job_positions jp ON jp.id = u.position_id
              LEFT JOIN departments d ON d.id = u.department_id
              WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active'
                AND COALESCE(ume.status, 'connected') <> 'revoked'`,
        fallback: `SELECT ume.user_id AS userId, ume.email AS email,
                          COALESCE(NULLIF(ume.display_name, ''), u.name, '') AS name,
                          COALESCE(u.title, '') AS roleTitle, '' AS department, 'mailbox' AS source
                   FROM user_mail_extras ume
                   JOIN users u ON u.id = ume.user_id
                   WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(ume.status, 'connected') <> 'revoked'`,
      },
      {
        sql: `SELECT u.id AS userId, u.email AS email, u.name AS name,
                     COALESCE(NULLIF(jp.name, ''), u.title, '') AS roleTitle,
                     COALESCE(NULLIF(d.name, ''), u.department, '') AS department,
                     'corporate' AS source
              FROM users u
              LEFT JOIN job_positions jp ON jp.id = u.position_id
              LEFT JOIN departments d ON d.id = u.department_id
              WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active'`,
        fallback: `SELECT u.id AS userId, u.email AS email, u.name AS name,
                          COALESCE(u.title, '') AS roleTitle, '' AS department, 'corporate' AS source
                   FROM users u
                   WHERE u.active = 1 AND u.deleted_at IS NULL`,
      },
    ];

    for (const q of queries) {
      let rows = [];
      try {
        rows = db.all(q.sql);
      } catch {
        try { rows = db.all(q.fallback); } catch { rows = []; }
      }
      for (const r of rows) putContact(r);
    }

    const contacts = [...contactsByEmail.values()].sort((a, b) =>
      String(a.name || a.email).localeCompare(String(b.name || b.email), 'hy')
    );
    return { contacts, total: contacts.length };
  });

  route('GET', '/api/webmail/messages/:uid/attachments/:idx/download', {}, async ({ accountId, user, params, url, res }) => {
    const inline = url.searchParams.get('inline') === '1' || url.searchParams.get('mode') === 'preview';
    const att = await readAttachment({ accountId, user, params, url });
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
  });

  async function readAttachment({ accountId, user, params, url }) {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    const mailbox = String(url.searchParams.get('mailbox') || 'INBOX').replace(/[\r\n\0]/g, '').trim().slice(0, 120) || 'INBOX';
    const uid = Number(params.uid);
    const idx = Number(params.idx);
    if (!Number.isInteger(idx) || idx < 0) throw new HttpError(400, 'Некорректный индекс вложения');
    try {
      const rec = await loadParsedMessageCached(user, settings, creds, mailbox, uid, { markSeen: false, allowImages: false });
      const att = rec.parsed.attachments.find(a => a.index === idx);
      if (!att) throw new HttpError(404, 'Вложение не найдено');
      return att;
    } catch (err) {
      throw mapMailError(db, user.id, err, accountId);
    }
  }

  route('POST', '/api/webmail/messages/:uid/flags', { maxBodyBytes: 4 * 1024 }, setFlags);
  async function setFlags({ accountId, user, params, body }) {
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
  }

  route('POST', '/api/webmail/messages/:uid/move', { maxBodyBytes: 4 * 1024 }, moveMessage);
  async function moveMessage({ accountId, user, params, body }) {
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
  }

  /* ==================== Send Email & Convert to Task ==================== */

  route('POST', '/api/webmail/send', { maxBodyBytes: 20 * 1024 * 1024 }, send);
  async function send({ accountId, user, body, ip, userAgent, expectedSender }) {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    if (expectedSender && creds.email !== expectedSender) throw new HttpError(409, 'Mailbox changed', 'MAIL_ACCOUNT_MISSING');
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
      targetType: accountId === 'company' ? 'company_mailbox' : 'user',
      targetId: accountId === 'company' ? 'company' : String(user.id),
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { recipients: sendRes.recipients.length, attachmentCount: attachments.length, savedSentCopy: sentCopy.saved },
    });

    return { ok: true, messageId: sendRes.messageId, recipients: sendRes.recipients, savedSentCopy: sentCopy.saved };
  }

  async function createDraft({ accountId, user, body, ip, userAgent }) {
    const settings = getMailSystemSettings(db, cfg);
    const creds = await requireReadyCredentials(user, settings, accountId);
    rejectUnknownFields(body || {}, ['to', 'cc', 'subject', 'text', 'inReplyTo', 'references', 'signatureLang', 'mailbox']);
    const to = body?.to ? str(body.to, 'Кому', { max: 1000 }) : '';
    const cc = body?.cc ? str(body.cc, 'Копия (Cc)', { max: 1000 }) : '';
    const subject = str(body?.subject, 'Тема', { required: true, max: 300 });
    const text = str(body?.text, 'Текст черновика', { required: true, max: 100_000 });
    const inReplyTo = body?.inReplyTo ? String(body.inReplyTo).replace(/[\r\n]/g, '').trim().slice(0, 300) : '';
    const references = body?.references ? String(body.references).replace(/[\r\n]/g, '').trim().slice(0, 1000) : '';
    const signatureLang = body?.signatureLang ? String(body.signatureLang).trim().toLowerCase() : 'none';
    const mailbox = body?.mailbox ? String(body.mailbox).replace(/[\r\n\0]/g, '').trim().slice(0, 120) : '';

    const sigCtx = loadUserSignatureContext(user.id, accountId);
    const logoAsset = signatureLang !== 'none' ? getActiveCompanyLogoAsset(sigCtx.sysRow, cfg) : null;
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

    const mime = buildWebmailMessage({
      from: creds.smtp.from,
      to,
      cc,
      subject,
      text: outbound.text,
      html: outbound.html,
      inlineImages: outbound.inlineImages,
      inReplyTo,
      references,
      allowEmptyRecipients: true,
    });
    const draftRes = await saveImapDraft(creds.imap, mime.raw, { mailbox });
    markConnectedStatus(creds, user.id, accountId);
    clearUserMailCaches(user.id);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.draft_created',
      targetType: accountId === 'company' ? 'company_mailbox' : 'user',
      targetId: accountId === 'company' ? 'company' : String(user.id),
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { mailbox: draftRes.mailbox, subject },
    });
    return { ok: true, saved: true, mailbox: draftRes.mailbox, messageId: mime.messageId, recipients: mime.recipients };
  }

  route('POST', '/api/webmail/messages/:uid/prepare-task', { maxBodyBytes: 8 * 1024 }, prepareTask);
  async function prepareTask({ accountId, user, params, body, ip, userAgent }) {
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
  }

  /* ==================== Super Admin / Admin Mail Policy & Auto-Provisioning ==================== */

  route('GET', '/api/admin/webmail/settings', { roles: ['super_admin'] }, () => {
    const settings = getMailSystemSettings(db, cfg);
    const allUsers = db.all(
      `SELECT u.id, u.name, u.email, u.access, u.active, u.deleted_at,
              COALESCE(u.account_status, 'active') AS accountStatus
       FROM users u
       WHERE u.deleted_at IS NULL
       ORDER BY u.active DESC, u.id ASC`
    );
    let notifMap = new Map();
    try {
      const nRows = db.all(
        `SELECT u.id AS userId,
                COALESCE(np.enabled, 1) AS notifEnabled,
                COALESCE(np.notify_mail, 1) AS notifyMail,
                (np.mobile_push_token IS NOT NULL AND np.mobile_push_token <> '') AS mobilePush,
                (SELECT COUNT(*) FROM push_subscriptions ps WHERE ps.user_id = u.id) AS webPushCount
         FROM users u
         LEFT JOIN notification_preferences np ON np.user_id = u.id
         WHERE u.deleted_at IS NULL`
      );
      notifMap = new Map(nRows.map(r => [Number(r.userId), {
        enabled: Boolean(r.notifEnabled),
        notifyMail: Boolean(r.notifyMail),
        mobileRegistered: Boolean(r.mobilePush),
        webPushCount: Number(r.webPushCount || 0),
      }]));
    } catch { notifMap = new Map(); }
    const accounts = [];
    for (const u of allUsers) {
      const acct = getPublicMailAccount(db, u.id, settings);
      accounts.push({
        userId: Number(u.id),
        name: u.name,
        pmEmail: u.email,
        access: u.access,
        active: Boolean(u.active),
        accountStatus: u.accountStatus,
        notifStatus: notifMap.get(Number(u.id)) || { enabled: true, notifyMail: true, mobileRegistered: false, webPushCount: 0 },
        ...acct,
      });
    }
    const logoUrl = `/api/v1/webmail/signature/logo?v=${settings.signatureCustomLogo ? 'custom' : 'default'}`;
    const companyMailbox = getCompanySharedMailboxPolicy(db, cfg);
    return {
      settings: { ...settings, signatureLogoUrl: logoUrl },
      companyMailbox,
      accounts,
    };
  });

  route('GET', '/api/admin/webmail/company-mailbox', { roles: ['super_admin'] }, () => {
    return { companyMailbox: getCompanySharedMailboxPolicy(db, cfg) };
  });

  route('PUT', '/api/admin/webmail/company-mailbox', { roles: ['super_admin'], maxBodyBytes: 16 * 1024 }, async ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, [
      'enabled', 'email', 'displayName', 'username', 'password', 'clearPassword',
      'imapHost', 'imapPort', 'imapSecurity',
      'smtpHost', 'smtpPort', 'smtpSecurity',
      'mcpSendEnabled', 'mcpAllowPersonalMailboxes', 'verifyNow',
    ]);
    const saved = saveCompanySharedMailbox(db, cfg, user, body || {});
    const sys = getMailSystemSettings(db, cfg);
    await assertAllowedMailHost(saved.imapHost, sys, cfg, { enforceAllowList: false });
    await assertAllowedMailHost(saved.smtpHost, sys, cfg, { enforceAllowList: false });

    let verified = false;
    let verificationError = '';
    if (saved.enabled && saved.hasPassword && body?.verifyNow !== false) {
      const creds = getCompanySharedMailboxCredentials(db, cfg);
      try {
        await testImapConnection(creds.imap);
        await verifySmtpConnectionWithConfig(creds.smtp);
        updateCompanySharedMailboxStatus(db, { status: 'connected', lastError: '', touchChecked: true });
        verified = true;
      } catch (err) {
        verificationError = String(err?.message || 'Ошибка проверки общего почтового ящика').slice(0, 220);
        updateCompanySharedMailboxStatus(db, { status: 'error', lastError: verificationError, touchChecked: true });
        throw new HttpError(422, `Не удалось подключить общий ящик компании: ${verificationError}`, 'COMPANY_MAILBOX_VERIFY_FAILED');
      }
    }

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.company_mailbox_updated',
      targetType: 'system',
      targetId: 'company_shared_mailbox',
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        enabled: saved.enabled,
        email: saved.email,
        mcpSendEnabled: saved.mcpSendEnabled,
        mcpAllowPersonalMailboxes: saved.mcpAllowPersonalMailboxes,
        verified,
      },
    });
    return { ok: true, verified, companyMailbox: getCompanySharedMailboxPolicy(db, cfg) };
  });

  route('POST', '/api/admin/webmail/company-mailbox/test', { roles: ['super_admin'] }, async ({ user, ip, userAgent }) => {
    const sys = getMailSystemSettings(db, cfg);
    const creds = getCompanySharedMailboxCredentials(db, cfg);
    await assertAllowedMailHost(creds.imap.host, sys, cfg, { enforceAllowList: false });
    await assertAllowedMailHost(creds.smtp.host, sys, cfg, { enforceAllowList: false });
    try {
      const imapRes = await testImapConnection(creds.imap);
      const smtpRes = await verifySmtpConnectionWithConfig(creds.smtp);
      updateCompanySharedMailboxStatus(db, { status: 'connected', lastError: '', touchChecked: true });
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'webmail.company_mailbox_tested',
        targetType: 'system',
        targetId: 'company_shared_mailbox',
        status: 'success',
        ipAddress: ip,
        userAgent,
      });
      return { ok: true, imap: imapRes, smtp: smtpRes, companyMailbox: getCompanySharedMailboxPolicy(db, cfg) };
    } catch (err) {
      throw mapMailError(db, user.id, err, 'company');
    }
  });

  route('DELETE', '/api/admin/webmail/company-mailbox', { roles: ['super_admin'] }, ({ user, ip, userAgent }) => {
    const updated = saveCompanySharedMailbox(db, cfg, user, {
      enabled: false,
      clearPassword: true,
      mcpSendEnabled: false,
      status: 'disconnected',
      lastError: '',
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'webmail.company_mailbox_deleted',
      targetType: 'system',
      targetId: 'company_shared_mailbox',
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return { ok: true, companyMailbox: updated };
  });

  // Separate explicit approval. Discovery itself never edits the organization's host list.
  route('POST', '/api/admin/webmail/settings/allow-servers', { roles: ['super_admin'], maxBodyBytes: 1024 }, async ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['hosts']);
    const hosts = body?.hosts;
    if (!Array.isArray(hosts) || hosts.length < 1 || hosts.length > 2 ||
        hosts.some(h => typeof h !== 'string' || !h || normalizeMailHostname(h) !== h)) {
      throw new HttpError(400, 'Укажите серверы IMAP и SMTP');
    }
    const settings = getMailSystemSettings(db, cfg);
    for (const host of hosts) await assertAllowedMailHost(host, settings, cfg, { enforceAllowList: false });
    const current = getMailSystemSettings(db, cfg);
    const additions = [...new Set(hosts)].filter(h => !current.allowedHosts.includes(h));
    if (additions.length) {
      saveMailSystemSettings(db, cfg, user, { allowedHosts: [...current.allowedHosts, ...additions] });
      db.appendAuditLog({
        actorUserId: user.id, actorRole: user.access, action: 'webmail.servers_approved',
        targetType: 'system', targetId: 'webmail', status: 'success', ipAddress: ip, userAgent,
        details: { hosts: additions },
      });
    }
    return { ok: true };
  });

  route('PUT', '/api/admin/webmail/settings', { roles: ['super_admin'], maxBodyBytes: 1024 * 1024 }, async ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, [
      'enabled', 'imapHost', 'imapPort', 'imapSecurity',
      'smtpHost', 'smtpPort', 'smtpSecurity',
      'allowedHosts', 'allowCustomHost', 'allowCustomEmail',
      'autoMode', 'cpanelUrl', 'cpanelUser', 'cpanelToken', 'clearCpanelToken',
      'signatureEnabled', 'signatureDefaultLang', 'signatures', 'signatureLogoBase64', 'resetSignatureLogo',
      'mailNotifyEnabled', 'forceNotifications',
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

  route('POST', '/api/admin/webmail/users/:id/discover', { roles: ['super_admin'], maxBodyBytes: 1024 }, async ({ user, params, body }) => {
    const uid = Number(params.id);
    const target = db.get('SELECT id, access, deleted_at FROM users WHERE id = ?', uid);
    if (!target || target.deleted_at) throw new HttpError(404, 'Сотрудник не найден');
    if (uid !== user.id && !canActorManageSecurity(user, target)) throw new HttpError(403, 'Недостаточно прав для настройки почты этого сотрудника');
    rejectUnknownFields(body || {}, ['email']);
    const email = emailStr(body?.email);
    const domain = email.split('@')[1];
    // Reuse a verified setup only when all connected mailboxes for this exact
    // domain agree. Select server fields only, never user names or secrets.
    const suffix = '%@' + domain;
    const profiles = db.all(`
      SELECT imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security
      FROM user_mail_accounts WHERE status = 'connected' AND LOWER(email) LIKE ?
      UNION
      SELECT imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security
      FROM user_mail_extras WHERE status = 'connected' AND LOWER(email) LIKE ?
      LIMIT 2`, suffix, suffix);
    const profile = profiles.length === 1 ? profiles[0] : null;
    const savedProfile = profile && {
      imapHost: profile.imap_host, imapPort: Number(profile.imap_port), imapSecurity: profile.imap_security,
      smtpHost: profile.smtp_host, smtpPort: Number(profile.smtp_port), smtpSecurity: profile.smtp_security,
    };
    return discoverMailServers(email, getMailSystemSettings(db, cfg), cfg, { suggestApproval: true, savedProfile });
  });

  route('PUT', '/api/admin/webmail/users/:id', { roles: ['super_admin'], maxBodyBytes: 16 * 1024 }, async ({ accountId, createExtra, user, params, body, ip, userAgent }) => {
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

  route('POST', '/api/admin/webmail/users/:id/test', { roles: ['super_admin'] }, async ({ accountId, user, params }) => {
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

  route('GET', '/api/admin/webmail/users/:id', { roles: ['super_admin'] }, ({ accountId, user, params }) => {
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

  route('POST', '/api/admin/webmail/users/:id/repair', { roles: ['super_admin'], maxBodyBytes: 16 * 1024 }, async ({ accountId, user, params, body, ip, userAgent }) => {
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

  route('DELETE', '/api/admin/webmail/users/:id', { roles: ['super_admin'] }, ({ accountId, user, params, ip, userAgent }) => {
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
  // Both the web client and MCP use these operations, including all ownership,
  // host, TLS, signature, attachment and cache checks. Never expose credentials.
  return Object.freeze({
    accounts(user) {
      if (!canUseWebmail(user)) return [];
      const settings = getMailSystemSettings(db, cfg);
      if (!settings.enabled) return [];
      const primary = getPublicMailAccount(db, user.id, settings);
      return listMailAccounts(db, user.id, settings, primary)
        .filter(a => a.configured)
        .map(a => ({
          accountId: a.accountId || 'primary',
          email: a.email,
          displayName: a.displayName || '',
          status: a.status,
          isPrimary: !a.accountId || a.accountId === 'primary',
          lastCheckedAt: a.lastCheckedAt || null,
        }));
    },
    folders, messages, listThreads, readMessage, readAttachment, createDraft, setFlags, moveMessage, send, prepareTask,
    companyPolicy() {
      return getCompanySharedMailboxPolicy(db, cfg);
    },
    linkEmail(params) {
      return createOrUpdateMailEmailLink(effectiveDb, params);
    },
    listProjectEmails(projectId, opts) {
      return listMailEmailLinksForProject(effectiveDb, projectId, opts);
    },
  });
}
