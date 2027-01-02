import { version } from '../../lib/operations.mjs';
import { TtlLruCache, validateIntegrationUrl } from './integrations-net.mjs';
import { governedNextcloudRequest } from './nextcloud-control.mjs';
import { HttpError } from '../core/validation.mjs';

const capabilitiesCache = new TtlLruCache(256, 15 * 60_000);
export function clearNextcloudCapabilitiesCache() {
  capabilitiesCache.clear();
}

const USER_AGENT = `SmartTechPM/${version}`;
const ROOM_TOKEN_RE = /^[A-Za-z0-9_-]{2,128}$/;
export const SAFE_INLINE_PREVIEW_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
]);
const RASTER_PREVIEW_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const NOTABLE_TALK_FEATURES = new Set([
  'conversation-v4',
  'chat-v2',
  'chat-replies',
  'chat-read-status',
  'chat-read-marker',
  'chat-reference-id',
  'reactions',
  'delete-messages',
  'edit-messages',
  'rich-object-list-media',
  'mention-flag',
]);

function ncAllowedHosts(cfg) {
  return cfg?.integrations?.nextcloud?.allowedHosts || null;
}

function basicAuthHeader(loginName, appPassword) {
  return 'Basic ' + Buffer.from(`${loginName}:${appPassword}`, 'utf8').toString('base64');
}

function ocsHeaders(conn, extra = {}) {
  return {
    Authorization: basicAuthHeader(conn.loginName, conn.accessSecret),
    'OCS-APIRequest': 'true',
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
    ...extra,
  };
}

function assertValidRoomToken(token) {
  const clean = String(token || '').trim();
  if (!ROOM_TOKEN_RE.test(clean)) {
    throw new HttpError(400, 'Некорректный идентификатор комнаты Nextcloud Talk', 'INVALID_ROOM_TOKEN');
  }
  return clean;
}

export function normalizeNextcloudPath(rawPath) {
  let s = String(rawPath ?? '/').replace(/\\/g, '/').trim();
  if (!s || s === '/') return '/';
  if (s.includes('\0') || s.includes('\r') || s.includes('\n')) {
    throw new HttpError(400, 'Недопустимый путь к файлу Nextcloud', 'INVALID_PATH');
  }
  const parts = s.split('/').filter(Boolean);
  for (const seg of parts) {
    if (seg === '.' || seg === '..') {
      throw new HttpError(400, 'Обход каталогов запрещён', 'PATH_TRAVERSAL');
    }
  }
  return '/' + parts.join('/');
}

function encodeDavPath(normPath) {
  if (normPath === '/') return '/';
  return '/' + normPath.split('/').filter(Boolean).map(seg => encodeURIComponent(seg)).join('/');
}

function davUserSegment(conn) {
  const id = String(conn.accountId || conn.loginName || '').trim();
  if (!id || id.includes('/') || id.includes('\\') || id === '..' || id === '.') {
    throw new HttpError(400, 'Некорректный идентификатор пользователя Nextcloud');
  }
  return encodeURIComponent(id);
}

export function buildNextcloudWebUrl(baseUrl, { fileId = '', filePath = '/', isDir = false } = {}) {
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  if (!cleanBase) return '';
  if (!isDir && /^\d+$/.test(String(fileId || ''))) {
    return `${cleanBase}/f/${fileId}`;
  }
  const norm = normalizeNextcloudPath(filePath);
  if (isDir) return `${cleanBase}/apps/files/?dir=${encodeURIComponent(norm)}`;
  const idx = norm.lastIndexOf('/');
  const dir = idx <= 0 ? '/' : norm.slice(0, idx);
  const name = norm.slice(idx + 1);
  return `${cleanBase}/apps/files/?dir=${encodeURIComponent(dir)}&scrollto=${encodeURIComponent(name)}`;
}

function parseJsonSafe(buf) {
  if (!buf || !buf.length) return null;
  try { return JSON.parse(buf.toString('utf8')); } catch { return null; }
}

function verifiedOcsData(body, kind) {
  const ocs = parseJsonSafe(body)?.ocs;
  const data = ocs?.data;
  const metaOk = !ocs?.meta || (ocs.meta.status === 'ok' && [100, 200].includes(Number(ocs.meta.statuscode)));
  const valid = data && typeof data === 'object' && !Array.isArray(data)
    && (kind === 'profile' ? typeof data.id === 'string' && data.id.trim().length > 0
      : data.capabilities && typeof data.capabilities === 'object' && !Array.isArray(data.capabilities));
  if (!metaOk || !valid) {
    throw new HttpError(502, 'Nextcloud вернул некорректный ответ OCS', 'UPSTREAM_INVALID_RESPONSE');
  }
  return data;
}

function mapNextcloudError(status, retryAfterSec = 0, fallback = 'Ошибка запроса к Nextcloud') {
  if (status === 401) return new HttpError(401, 'Требуется повторная авторизация Nextcloud', 'INTEGRATION_REAUTH_REQUIRED');
  if (status === 403) return new HttpError(403, 'Недостаточно прав в Nextcloud для этого ресурса', 'REMOTE_ACCESS_REQUIRED');
  if (status === 404) return new HttpError(404, 'Ресурс не найден в Nextcloud', 'REMOTE_NOT_FOUND');
  if (status === 429) {
    const err = new HttpError(429, 'Nextcloud ограничил частоту запросов. Повторите позже.', 'UPSTREAM_RATE_LIMIT');
    if (retryAfterSec) err.retryAfterSec = retryAfterSec;
    return err;
  }
  if (status >= 500) return new HttpError(503, 'Сервер Nextcloud временно недоступен', 'UPSTREAM_UNAVAILABLE');
  return new HttpError(502, `${fallback} (HTTP ${status})`, 'UPSTREAM_ERROR');
}

function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decodeXmlEntities(text) {
  return String(text ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, ent) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    const code = ent.startsWith('#x') ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
    if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return '';
    try { return String.fromCodePoint(code); } catch { return ''; }
  });
}

function readXmlTag(block, localName) {
  const re = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${localName}>`, 'i');
  const m = re.exec(block);
  return m ? decodeXmlEntities(m[1]).trim() : '';
}

function safeDecodePathSegments(rawHrefPath) {
  return rawHrefPath
    .split('/')
    .filter(Boolean)
    .map(seg => {
      try { return decodeURIComponent(seg); } catch { return seg; }
    });
}

/**
 * Minimal XXE-safe WebDAV multistatus parser (rejects DTD/ENTITY declarations outright).
 */
export function parseDavMultistatus(xmlText, { baseUrl, davRootPath }) {
  if (typeof xmlText !== 'string' || !xmlText) return [];
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xmlText)) {
    throw new HttpError(502, 'Небезопасный XML-ответ WebDAV отклонён', 'UNSAFE_XML');
  }
  const rootSegs = safeDecodePathSegments(davRootPath);
  const items = [];
  const respRe = /<(?:[A-Za-z0-9_-]+:)?response(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?response>/gi;
  let match;
  while ((match = respRe.exec(xmlText)) !== null) {
    const block = match[1];
    const hrefRaw = readXmlTag(block, 'href');
    if (!hrefRaw) continue;
    let hrefPathname = hrefRaw;
    if (/^https?:\/\//i.test(hrefRaw)) {
      try { hrefPathname = new URL(hrefRaw).pathname; } catch { continue; }
    }
    const segs = safeDecodePathSegments(hrefPathname);
    let prefixMatched = segs.length >= rootSegs.length;
    for (let i = 0; prefixMatched && i < rootSegs.length; i++) {
      if (segs[i] !== rootSegs[i]) prefixMatched = false;
    }
    if (!prefixMatched) continue;
    const relSegs = segs.slice(rootSegs.length);
    if (relSegs.some(s => s === '.' || s === '..' || s.includes('\0'))) continue;
    const relPath = relSegs.length ? '/' + relSegs.join('/') : '/';

    // Pick the <propstat> carrying HTTP 200 OK
    const propstatRe = /<(?:[A-Za-z0-9_-]+:)?propstat(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?propstat>/gi;
    let okProp = '';
    let ps;
    while ((ps = propstatRe.exec(block)) !== null) {
      const statusText = readXmlTag(ps[1], 'status');
      if (/\b200\b/.test(statusText)) {
        okProp = ps[1];
        break;
      }
    }
    if (!okProp) continue;
    const resTypeMatch = /<(?:[A-Za-z0-9_-]+:)?resourcetype(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?resourcetype>/i.exec(okProp);
    const isDir = Boolean(resTypeMatch && /<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(resTypeMatch[1]));
    const displayName = readXmlTag(okProp, 'displayname') || relSegs[relSegs.length - 1] || '/';
    const sizeRaw = readXmlTag(okProp, isDir ? 'size' : 'getcontentlength') || readXmlTag(okProp, 'size');
    const sizeBytes = Number.isFinite(Number(sizeRaw)) && Number(sizeRaw) >= 0 ? Number(sizeRaw) : 0;
    const mimeType = isDir
      ? 'inode/directory'
      : (readXmlTag(okProp, 'getcontenttype').split(';')[0].trim() || 'application/octet-stream');
    const modifiedRaw = readXmlTag(okProp, 'getlastmodified');
    const modifiedTs = modifiedRaw ? Date.parse(modifiedRaw) : NaN;
    const modifiedBy = readXmlTag(okProp, 'last-modified-by')
      || readXmlTag(okProp, 'owner-display-name')
      || readXmlTag(okProp, 'owner-id')
      || null;
    const etag = readXmlTag(okProp, 'getetag').replace(/^W\//, '').replace(/^"|"$/g, '');
    const fileId = readXmlTag(okProp, 'fileid') || readXmlTag(okProp, 'id');
    const permissions = readXmlTag(okProp, 'permissions');
    const hasPreview = readXmlTag(okProp, 'has-preview').toLowerCase() === 'true' || RASTER_PREVIEW_MIMES.has(mimeType);
    items.push({
      provider: 'nextcloud',
      id: fileId || relPath,
      fileId,
      path: relPath,
      name: displayName,
      type: isDir ? 'folder' : 'file',
      isDir,
      mimeType,
      sizeBytes,
      modifiedAt: Number.isNaN(modifiedTs) ? null : new Date(modifiedTs).toISOString(),
      modifiedBy,
      etag,
      permissions,
      hasPreview: !isDir && (hasPreview || SAFE_INLINE_PREVIEW_MIMES.has(mimeType)),
      canPreviewInline: !isDir && SAFE_INLINE_PREVIEW_MIMES.has(mimeType),
      webUrl: buildNextcloudWebUrl(baseUrl, { fileId, filePath: relPath, isDir }),
    });
  }
  return items;
}

/* ================= Authentication (Official Login Flow v2 & App Password) ================= */
export async function startNextcloudLoginFlow(rawBaseUrl, cfg, { db, employeeId = 0 } = {}) {
  const base = validateIntegrationUrl(rawBaseUrl, cfg, { allowedHosts: ncAllowedHosts(cfg), asBaseUrl: true });
  const endpoint = `${base.normalized}/index.php/login/v2`;
  const res = await governedNextcloudRequest(endpoint, cfg, {
    method: 'POST',
    headers: { 'User-Agent': USER_AGENT, 'OCS-APIRequest': 'true', Accept: 'application/json' },
    allowedHosts: ncAllowedHosts(cfg),
    timeoutMs: 12_000,
    maxBytes: 64 * 1024,
    priority: 'interactive',
    component: 'login_flow',
    employeeId,
    db,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Nextcloud не поддержал Login Flow v2');
  }
  const json = parseJsonSafe(res.body);
  const loginUrlRaw = json?.login;
  const pollEndpointRaw = json?.poll?.endpoint;
  const pollToken = json?.poll?.token;
  if (typeof loginUrlRaw !== 'string' || typeof pollEndpointRaw !== 'string' || typeof pollToken !== 'string' || pollToken.length < 8) {
    throw new HttpError(502, 'Некорректный ответ Nextcloud Login Flow v2', 'UPSTREAM_INVALID_RESPONSE');
  }
  const loginChecked = validateIntegrationUrl(loginUrlRaw, cfg, { allowedHosts: ncAllowedHosts(cfg) });
  const pollChecked = validateIntegrationUrl(pollEndpointRaw, cfg, { allowedHosts: ncAllowedHosts(cfg) });
  if (loginChecked.origin !== base.origin || pollChecked.origin !== base.origin) {
    throw new HttpError(400, 'Ответ Nextcloud указывает на другой домен (SSRF)', 'SSRF_BLOCKED');
  }
  return {
    baseUrl: base.normalized,
    loginUrl: loginChecked.normalized,
    pollEndpoint: pollChecked.normalized,
    pollToken,
  };
}

export async function pollNextcloudLoginFlow({ baseUrl, pollEndpoint, pollToken }, cfg, { db, employeeId = 0 } = {}) {
  const base = validateIntegrationUrl(baseUrl, cfg, { allowedHosts: ncAllowedHosts(cfg), asBaseUrl: true });
  const pollChecked = validateIntegrationUrl(pollEndpoint, cfg, { allowedHosts: ncAllowedHosts(cfg) });
  if (pollChecked.origin !== base.origin) {
    throw new HttpError(400, 'Несовпадение домена Nextcloud Login Flow v2', 'SSRF_BLOCKED');
  }
  const body = new URLSearchParams({ token: pollToken }).toString();
  const res = await governedNextcloudRequest(pollChecked.normalized, cfg, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body),
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    },
    body,
    allowedHosts: ncAllowedHosts(cfg),
    timeoutMs: 10_000,
    maxBytes: 64 * 1024,
    skipCircuit: true,
    priority: 'interactive',
    component: 'login_flow',
    employeeId,
    db,
  });
  if (res.status === 404) return { pending: true };
  if (res.status < 200 || res.status >= 300) {
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Не удалось завершить вход Nextcloud');
  }
  const json = parseJsonSafe(res.body);
  if (typeof json?.server !== 'string' || typeof json?.loginName !== 'string' || typeof json?.appPassword !== 'string') {
    throw new HttpError(502, 'Неполные данные авторизации от Nextcloud', 'UPSTREAM_INVALID_RESPONSE');
  }
  const serverChecked = validateIntegrationUrl(json.server, cfg, { allowedHosts: ncAllowedHosts(cfg), asBaseUrl: true });
  if (serverChecked.origin !== base.origin) {
    throw new HttpError(400, 'Nextcloud вернул неожиданный адрес сервера', 'SSRF_BLOCKED');
  }
  const out = { pending: false, baseUrl: serverChecked.normalized, loginName: json.loginName.trim() };
  Object.defineProperty(out, 'appPassword', { value: json.appPassword, enumerable: false });
  return out;
}

export async function fetchNextcloudProfileAndCapabilities(
  { baseUrl, loginName, appPassword },
  cfg,
  { priority = 'interactive', useCapabilitiesCache = true, db, employeeId = 0, component = '' } = {}
) {
  const base = validateIntegrationUrl(baseUrl, cfg, { allowedHosts: ncAllowedHosts(cfg), asBaseUrl: true });
  const conn = { baseUrl: base.normalized, loginName, accessSecret: appPassword };
  const timeoutMs = Number(cfg?.integrations?.requestTimeoutMs) || undefined;
  const authComp = component || (priority === 'background' ? 'monitoring' : 'auth');
  const capComp = component || 'capabilities';
  // Capabilities can differ by user/group and by installations hosted under different paths.
  const capabilitiesKey = JSON.stringify([base.normalized, String(loginName)]);
  let capJson = useCapabilitiesCache ? capabilitiesCache.get(capabilitiesKey) : null;
  let userRes;
  let capRes = null;

  if (priority === 'background') {
    // Sequential in background mode so a single employee never bursts 2 parallel requests
    // and never calls /capabilities if /user fails or triggers rate limiting.
    userRes = await governedNextcloudRequest(`${base.normalized}/ocs/v2.php/cloud/user?format=json`, cfg, {
      method: 'GET',
      headers: ocsHeaders(conn),
      allowedHosts: ncAllowedHosts(cfg),
      timeoutMs,
      maxBytes: 256 * 1024,
      priority: 'background',
      component: authComp,
      employeeId,
      dedupeKey: `user:${capabilitiesKey}`,
      db,
    });
    if (userRes.status < 200 || userRes.status >= 300) {
      throw mapNextcloudError(userRes.status, userRes.retryAfterSec, 'Не удалось проверить аккаунт Nextcloud');
    }
    if (!capJson) {
      capRes = await governedNextcloudRequest(`${base.normalized}/ocs/v2.php/cloud/capabilities?format=json`, cfg, {
        method: 'GET',
        headers: ocsHeaders(conn),
        allowedHosts: ncAllowedHosts(cfg),
        timeoutMs,
        maxBytes: 1024 * 1024,
        priority: 'background',
        component: capComp,
        employeeId,
        dedupeKey: `caps:${capabilitiesKey}`,
        db,
      });
      if (capRes.status < 200 || capRes.status >= 300) {
        throw mapNextcloudError(capRes.status, capRes.retryAfterSec, 'Не удалось получить возможности Nextcloud');
      }
      capJson = verifiedOcsData(capRes.body, 'capabilities');
      capabilitiesCache.set(capabilitiesKey, capJson);
    }
  } else {
    const reqs = [
      governedNextcloudRequest(`${base.normalized}/ocs/v2.php/cloud/user?format=json`, cfg, {
        method: 'GET',
        headers: ocsHeaders(conn),
        allowedHosts: ncAllowedHosts(cfg),
        timeoutMs,
        maxBytes: 256 * 1024,
        priority: 'interactive',
        component: authComp,
        employeeId,
        retryable: true,
        dedupeKey: `user:${capabilitiesKey}`,
        db,
      }),
    ];
    if (!capJson) {
      reqs.push(
        governedNextcloudRequest(`${base.normalized}/ocs/v2.php/cloud/capabilities?format=json`, cfg, {
          method: 'GET',
          headers: ocsHeaders(conn),
          allowedHosts: ncAllowedHosts(cfg),
          timeoutMs,
          maxBytes: 1024 * 1024,
          priority: 'interactive',
          component: capComp,
          employeeId,
          retryable: true,
          dedupeKey: `caps:${capabilitiesKey}`,
          db,
        })
      );
    }
    const results = await Promise.all(reqs);
    userRes = results[0];
    capRes = results[1] || null;
    if (userRes.status < 200 || userRes.status >= 300) {
      throw mapNextcloudError(userRes.status, userRes.retryAfterSec, 'Не удалось проверить аккаунт Nextcloud');
    }
    if (capRes) {
      if (capRes.status < 200 || capRes.status >= 300) {
        throw mapNextcloudError(capRes.status, capRes.retryAfterSec, 'Не удалось получить возможности Nextcloud');
      }
      capJson = verifiedOcsData(capRes.body, 'capabilities');
      capabilitiesCache.set(capabilitiesKey, capJson);
    }
  }
  const userJson = verifiedOcsData(userRes.body, 'profile');
  const caps = capJson.capabilities || {};
  const spreed = caps.spreed && typeof caps.spreed === 'object' ? caps.spreed : null;
  const rawFeatures = Array.isArray(spreed?.features) ? spreed.features.map(String) : [];
  const talkInstalled = Boolean(spreed);
  const talkRoomApiVersion = rawFeatures.includes('conversation-v4') ? 'v4' : 'v1';
  const filesSharingApi = Boolean(caps.files_sharing?.api_enabled);
  return {
    baseUrl: base.normalized,
    accountId: String(userJson.id || loginName).trim(),
    loginName: String(loginName).trim(),
    accountName: String(userJson['display-name'] || userJson.displayname || userJson.id || loginName).trim().slice(0, 180),
    accountEmail: String(userJson.email || '').trim().toLowerCase().slice(0, 190),
    capabilities: {
      serverVersion: String(capJson.version?.string || '').slice(0, 40),
      talkInstalled,
      talkRoomApiVersion,
      talkFeatures: rawFeatures.filter(f => NOTABLE_TALK_FEATURES.has(f)),
      talkReplies: talkInstalled && (rawFeatures.length === 0 || rawFeatures.includes('chat-replies') || rawFeatures.includes('chat-v2')),
      talkReadStatus: talkInstalled && rawFeatures.includes('chat-read-status'),
      talkReferenceId: talkInstalled && (rawFeatures.length === 0 || rawFeatures.includes('chat-reference-id') || rawFeatures.includes('chat-v2')),
      filesEnabled: caps.files !== false,
      filesSharingApi,
      filesTalkShare: talkInstalled && filesSharingApi,
    },
  };
}

export async function revokeNextcloudAppPassword(conn, cfg, { db, employeeId = 0 } = {}) {
  if (!conn?.baseUrl || !conn?.loginName || !conn?.accessSecret) return;
  try {
    await governedNextcloudRequest(`${conn.baseUrl}/ocs/v2.php/core/apppassword?format=json`, cfg, {
      method: 'DELETE',
      headers: ocsHeaders(conn),
      allowedHosts: ncAllowedHosts(cfg),
      timeoutMs: 5_000,
      maxBytes: 32 * 1024,
      skipCircuit: true,
      priority: 'interactive',
      component: 'auth',
      employeeId: employeeId || conn.userId || 0,
      db,
    });
  } catch { /* best-effort upstream revocation; local deletion always proceeds */ }
}

/* ================= Nextcloud Talk OCS API ================= */
const ROOM_TYPE_MAP = { 1: 'direct', 2: 'group', 3: 'public', 4: 'changelog' };

function expandTalkMessageText(template, params) {
  const raw = String(template ?? '');
  if (!params || typeof params !== 'object') return raw;
  return raw.replace(/\{([A-Za-z0-9_-]+)\}/g, (whole, key) => {
    const entry = params[key];
    if (entry && typeof entry.name === 'string' && entry.name.trim()) return entry.name;
    return whole;
  });
}

function extractTalkAttachments(params, baseUrl) {
  if (!params || typeof params !== 'object') return [];
  const out = [];
  for (const entry of Object.values(params)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type !== 'file') continue;
    const rawPath = entry.path ? `/${String(entry.path).replace(/^\/+/, '')}` : '';
    let normPath = '';
    if (rawPath) {
      try { normPath = normalizeNextcloudPath(rawPath); } catch { normPath = ''; }
    }
    const fileId = String(entry.id || '');
    const mimeType = String(entry.mimetype || 'application/octet-stream').split(';')[0].trim();
    const sizeBytes = Number.isFinite(Number(entry.size)) && Number(entry.size) >= 0 ? Number(entry.size) : 0;
    const webUrl = (typeof entry.link === 'string' && entry.link.startsWith(baseUrl + '/'))
      ? entry.link
      : (normPath || fileId ? buildNextcloudWebUrl(baseUrl, { fileId, filePath: normPath || '/' }) : '');
    out.push({
      provider: 'nextcloud',
      remoteOrigin: baseUrl,
      remoteFileId: fileId,
      remotePath: normPath,
      fileName: String(entry.name || 'file').slice(0, 255),
      mimeType,
      sizeBytes,
      canPreviewInline: SAFE_INLINE_PREVIEW_MIMES.has(mimeType),
      webUrl,
    });
  }
  return out;
}

export function normalizeTalkMessage(raw, baseUrl, viewerAccountId) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const tsSec = Number(raw.timestamp || 0);
  const createdAt = tsSec > 0 ? new Date(tsSec * 1000).toISOString() : new Date().toISOString();
  const params = raw.messageParameters && typeof raw.messageParameters === 'object' ? raw.messageParameters : {};
  const parent = raw.parent && typeof raw.parent === 'object' ? {
    id: String(raw.parent.id || ''),
    source: 'nextcloud_talk',
    senderName: String(raw.parent.actorDisplayName || raw.parent.actorId || 'Nextcloud'),
    body: expandTalkMessageText(raw.parent.message, raw.parent.messageParameters).slice(0, 240),
  } : null;
  const actorId = String(raw.actorId || '');
  const actorType = String(raw.actorType || 'users');
  return {
    key: `talk:${id}`,
    id,
    remoteMessageId: id,
    source: 'nextcloud_talk',
    roomToken: String(raw.token || ''),
    senderActorType: actorType,
    senderActorId: actorId,
    senderName: String(raw.actorDisplayName || actorId || 'Nextcloud'),
    isSelf: actorType === 'users' && Boolean(viewerAccountId) && actorId === viewerAccountId,
    messageType: String(raw.messageType || 'comment'),
    body: expandTalkMessageText(raw.message, params),
    attachments: extractTalkAttachments(params, baseUrl),
    replyTo: parent,
    referenceId: String(raw.referenceId || ''),
    createdAt,
    timestampMs: tsSec > 0 ? tsSec * 1000 : Date.parse(createdAt),
  };
}

function talkRoomApiVersion(conn) {
  return conn?.capabilities?.talkRoomApiVersion === 'v1' ? 'v1' : 'v4';
}

export async function listTalkRooms(conn, cfg, { etag = '', priority = 'interactive', db, employeeId = 0, component = 'talk_rooms' } = {}) {
  let apiVer = talkRoomApiVersion(conn);
  const headers = ocsHeaders(conn);
  if (etag) headers['If-None-Match'] = etag;
  const timeoutMs = Number(cfg?.integrations?.requestTimeoutMs) || undefined;
  const empId = employeeId || conn.userId || 0;
  let res = await governedNextcloudRequest(`${conn.baseUrl}/ocs/v2.php/apps/spreed/api/${apiVer}/room?format=json`, cfg, {
    method: 'GET',
    headers,
    allowedHosts: ncAllowedHosts(cfg),
    timeoutMs,
    maxBytes: 2 * 1024 * 1024,
    priority,
    component,
    employeeId: empId,
    retryable: true,
    dedupeKey: `talk-rooms:${conn.baseUrl}:${conn.loginName}:${apiVer}:${etag}`,
    db,
  });
  if (apiVer === 'v4' && (res.status === 404 || res.status === 405)) {
    apiVer = 'v1';
    res = await governedNextcloudRequest(`${conn.baseUrl}/ocs/v2.php/apps/spreed/api/v1/room?format=json`, cfg, {
      method: 'GET',
      headers,
      allowedHosts: ncAllowedHosts(cfg),
      timeoutMs,
      maxBytes: 2 * 1024 * 1024,
      priority,
      component,
      employeeId: empId,
      retryable: true,
      dedupeKey: `talk-rooms:${conn.baseUrl}:${conn.loginName}:v1:${etag}`,
      db,
    });
  }
  if (res.status === 304) return { notModified: true, etag, rooms: [] };
  if (res.status < 200 || res.status >= 300) {
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Не удалось загрузить чаты Nextcloud Talk');
  }
  const rows = parseJsonSafe(res.body)?.ocs?.data;
  if (!Array.isArray(rows)) {
    throw new HttpError(502, 'Некорректный список комнат Nextcloud Talk', 'UPSTREAM_INVALID_RESPONSE');
  }
  const rooms = rows
    .filter(r => r && ROOM_TOKEN_RE.test(String(r.token || '')))
    .map(r => {
      const lastMsg = r.lastMessage ? normalizeTalkMessage(r.lastMessage, conn.baseUrl, conn.accountId) : null;
      const lastActSec = Number(r.lastActivity || 0);
      return {
        provider: 'nextcloud_talk',
        remoteOrigin: conn.baseUrl,
        token: String(r.token),
        kind: ROOM_TYPE_MAP[Number(r.type)] || 'group',
        roomType: Number(r.type) || 2,
        title: String(r.displayName || r.name || r.token).slice(0, 191),
        description: String(r.description || '').slice(0, 300),
        unreadCount: Math.max(0, Number(r.unreadMessages || 0)),
        unreadMention: Boolean(r.unreadMention),
        lastReadMessage: Number(r.lastReadMessage || 0),
        lastCommonReadMessage: Number(r.lastCommonReadMessage || 0),
        readOnly: Number(r.readOnly || 0) !== 0,
        lastActivityAt: lastActSec > 0 ? new Date(lastActSec * 1000).toISOString() : (lastMsg?.createdAt || null),
        lastMessage: lastMsg ? {
          id: lastMsg.id,
          senderName: lastMsg.senderName,
          body: lastMsg.body.slice(0, 160),
          createdAt: lastMsg.createdAt,
        } : null,
      };
    })
    .sort((a, b) => Date.parse(b.lastActivityAt || 0) - Date.parse(a.lastActivityAt || 0));
  return {
    notModified: false,
    etag: String(res.headers.etag || ''),
    rooms,
  };
}

export async function createTalkRoom(conn, cfg, { roomType = 2, invite = '', roomName = '', db, employeeId = 0 }) {
  const apiVer = talkRoomApiVersion(conn);
  const typeNum = roomType === 1 ? 1 : 2;
  const payload = { roomType: typeNum };
  if (invite) payload.invite = String(invite).trim();
  if (roomName) payload.roomName = String(roomName).trim().slice(0, 150);
  const body = JSON.stringify(payload);
  const res = await governedNextcloudRequest(`${conn.baseUrl}/ocs/v2.php/apps/spreed/api/${apiVer}/room?format=json`, cfg, {
    method: 'POST',
    headers: ocsHeaders(conn, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
    body,
    allowedHosts: ncAllowedHosts(cfg),
    maxBytes: 256 * 1024,
    priority: 'interactive',
    component: 'talk_send',
    employeeId: employeeId || conn.userId || 0,
    db,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Не удалось создать комнату Nextcloud Talk');
  }
  const r = parseJsonSafe(res.body)?.ocs?.data;
  if (!r || !ROOM_TOKEN_RE.test(String(r.token || ''))) {
    throw new HttpError(502, 'Некорректный ответ создания комнаты Nextcloud Talk', 'UPSTREAM_INVALID_RESPONSE');
  }
  return {
    token: String(r.token),
    kind: ROOM_TYPE_MAP[Number(r.type)] || 'group',
    title: String(r.displayName || r.name || roomName || r.token).slice(0, 191),
  };
}

export async function fetchTalkMessages(conn, cfg, {
  token,
  lookIntoFuture = false,
  limit = 40,
  lastKnownMessageId = 0,
  setReadMarker = false,
  priority = 'interactive',
  db,
  employeeId = 0,
  component = 'talk_messages',
}) {
  const cleanToken = assertValidRoomToken(token);
  const boundedLimit = Math.max(1, Math.min(100, Number(limit) || 40));
  const q = new URLSearchParams({
    format: 'json',
    lookIntoFuture: lookIntoFuture ? '1' : '0',
    limit: String(boundedLimit),
    setReadMarker: setReadMarker ? '1' : '0',
    includeLastKnown: '0',
    timeout: '0',
  });
  if (Number.isSafeInteger(Number(lastKnownMessageId)) && Number(lastKnownMessageId) > 0) {
    q.set('lastKnownMessageId', String(Number(lastKnownMessageId)));
  }
  const res = await governedNextcloudRequest(
    `${conn.baseUrl}/ocs/v2.php/apps/spreed/api/v1/chat/${encodeURIComponent(cleanToken)}?${q.toString()}`,
    cfg,
    {
      method: 'GET',
      headers: ocsHeaders(conn),
      allowedHosts: ncAllowedHosts(cfg),
      maxBytes: 2 * 1024 * 1024,
      priority,
      component,
      employeeId: employeeId || conn.userId || 0,
      retryable: true,
      dedupeKey: `talk-msg:${conn.baseUrl}:${conn.loginName}:${cleanToken}:${q.toString()}`,
      db,
    }
  );
  const headerLastGiven = Number(res.headers['x-chat-last-given'] || 0) || 0;
  const headerCommonRead = Number(res.headers['x-chat-last-common-read'] || 0) || 0;
  if (res.status === 304) {
    return {
      messages: [],
      notModified: true,
      hasMore: false,
      lastGivenId: headerLastGiven || Number(lastKnownMessageId || 0),
      lastCommonReadId: headerCommonRead,
    };
  }
  if (res.status < 200 || res.status >= 300) {
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Не удалось синхронизировать сообщения Nextcloud Talk');
  }
  const rawList = parseJsonSafe(res.body)?.ocs?.data;
  if (!Array.isArray(rawList)) {
    throw new HttpError(502, 'Некорректный ответ сообщений Nextcloud Talk', 'UPSTREAM_INVALID_RESPONSE');
  }
  const messages = rawList
    .map(m => normalizeTalkMessage(m, conn.baseUrl, conn.accountId))
    .filter(Boolean)
    .sort((a, b) => a.id - b.id);
  const maxId = messages.length ? messages[messages.length - 1].id : 0;
  const minId = messages.length ? messages[0].id : 0;
  return {
    messages,
    notModified: false,
    hasMore: !lookIntoFuture && messages.length >= boundedLimit,
    oldestId: minId || null,
    newestId: maxId || null,
    lastGivenId: Math.max(headerLastGiven, maxId),
    lastCommonReadId: headerCommonRead,
  };
}

export async function sendTalkMessage(conn, cfg, { token, message, replyTo = null, referenceId = '', db, employeeId = 0 }) {
  const cleanToken = assertValidRoomToken(token);
  const payload = { message: String(message || '') };
  if (Number.isSafeInteger(Number(replyTo)) && Number(replyTo) > 0) {
    payload.replyTo = Number(replyTo);
  }
  if (referenceId) {
    payload.referenceId = String(referenceId).slice(0, 64);
  }
  const body = JSON.stringify(payload);
  const res = await governedNextcloudRequest(
    `${conn.baseUrl}/ocs/v2.php/apps/spreed/api/v1/chat/${encodeURIComponent(cleanToken)}?format=json`,
    cfg,
    {
      method: 'POST',
      headers: ocsHeaders(conn, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
      body,
      allowedHosts: ncAllowedHosts(cfg),
      maxBytes: 256 * 1024,
      priority: 'interactive',
      component: 'talk_send',
      employeeId: employeeId || conn.userId || 0,
      db,
    }
  );
  if (res.status < 200 || res.status >= 300) {
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Не удалось отправить сообщение в Nextcloud Talk');
  }
  const raw = parseJsonSafe(res.body)?.ocs?.data;
  return normalizeTalkMessage(raw, conn.baseUrl, conn.accountId);
}

export async function markTalkRead(conn, cfg, { token, lastReadMessage, db, employeeId = 0 }) {
  const cleanToken = assertValidRoomToken(token);
  const body = JSON.stringify({ lastReadMessage: Number(lastReadMessage) || 0 });
  const res = await governedNextcloudRequest(
    `${conn.baseUrl}/ocs/v2.php/apps/spreed/api/v1/chat/${encodeURIComponent(cleanToken)}/read?format=json`,
    cfg,
    {
      method: 'POST',
      headers: ocsHeaders(conn, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
      body,
      allowedHosts: ncAllowedHosts(cfg),
      maxBytes: 64 * 1024,
      priority: 'interactive',
      component: 'talk_read',
      employeeId: employeeId || conn.userId || 0,
      db,
    }
  );
  if (res.status === 404 || res.status === 405 || res.status === 501) {
    return { supported: false };
  }
  if (res.status < 200 || res.status >= 300) {
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Не удалось обновить статус прочтения в Talk');
  }
  return { supported: true };
}

/* ================= Nextcloud Files (WebDAV & Scoped OCS Share) ================= */
const PROPFIND_BODY = `<?xml version="1.0" encoding="UTF-8"?>
<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
  <d:prop>
    <d:displayname/>
    <d:getcontentlength/>
    <d:getcontenttype/>
    <d:getlastmodified/>
    <d:getetag/>
    <d:resourcetype/>
    <oc:id/>
    <oc:fileid/>
    <oc:permissions/>
    <oc:size/>
    <oc:owner-display-name/>
    <oc:owner-id/>
    <nc:last-modified-by/>
    <nc:has-preview/>
  </d:prop>
</d:propfind>`;

function buildDavRootPath(conn) {
  const basePath = new URL(conn.baseUrl).pathname.replace(/\/+$/, '');
  return `${basePath}/remote.php/dav/files/${davUserSegment(conn)}`;
}

export async function listNextcloudFiles(conn, cfg, rawPath = '/', { priority = 'interactive', db, employeeId = 0, component = 'files' } = {}) {
  const normPath = normalizeNextcloudPath(rawPath);
  const davRootPath = buildDavRootPath(conn);
  const targetUrl = `${new URL(conn.baseUrl).origin}${davRootPath}${encodeDavPath(normPath)}`;
  const timeoutMs = Number(cfg?.integrations?.requestTimeoutMs) || undefined;
  const res = await governedNextcloudRequest(targetUrl, cfg, {
    method: 'PROPFIND',
    headers: {
      Authorization: basicAuthHeader(conn.loginName, conn.accessSecret),
      Depth: '1',
      'Content-Type': 'application/xml; charset=utf-8',
      'Content-Length': Buffer.byteLength(PROPFIND_BODY),
      'User-Agent': USER_AGENT,
    },
    body: PROPFIND_BODY,
    allowedHosts: ncAllowedHosts(cfg),
    timeoutMs,
    maxBytes: 2 * 1024 * 1024,
    priority,
    component,
    employeeId: employeeId || conn.userId || 0,
    retryable: true,
    dedupeKey: `dav-list:${targetUrl}:${conn.loginName}`,
    db,
  });
  if (res.status !== 207 && (res.status < 200 || res.status >= 300)) {
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Не удалось открыть папку Nextcloud Files');
  }
  const all = parseDavMultistatus(res.body.toString('utf8'), { baseUrl: conn.baseUrl, davRootPath });
  const items = all
    .filter(item => item.path !== normPath)
    .sort((a, b) => (Number(b.isDir) - Number(a.isDir)) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { path: normPath, items };
}

export async function statNextcloudFile(conn, cfg, rawPath, { db, employeeId = 0, component = 'files' } = {}) {
  const normPath = normalizeNextcloudPath(rawPath);
  if (normPath === '/') throw new HttpError(400, 'Укажите путь к файлу Nextcloud');
  const davRootPath = buildDavRootPath(conn);
  const targetUrl = `${new URL(conn.baseUrl).origin}${davRootPath}${encodeDavPath(normPath)}`;
  const res = await governedNextcloudRequest(targetUrl, cfg, {
    method: 'PROPFIND',
    headers: {
      Authorization: basicAuthHeader(conn.loginName, conn.accessSecret),
      Depth: '0',
      'Content-Type': 'application/xml; charset=utf-8',
      'Content-Length': Buffer.byteLength(PROPFIND_BODY),
      'User-Agent': USER_AGENT,
    },
    body: PROPFIND_BODY,
    allowedHosts: ncAllowedHosts(cfg),
    maxBytes: 128 * 1024,
    priority: 'interactive',
    component,
    employeeId: employeeId || conn.userId || 0,
    retryable: true,
    dedupeKey: `dav-stat:${targetUrl}:${conn.loginName}`,
    db,
  });
  if (res.status !== 207 && (res.status < 200 || res.status >= 300)) {
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Файл недоступен в Nextcloud');
  }
  const all = parseDavMultistatus(res.body.toString('utf8'), { baseUrl: conn.baseUrl, davRootPath });
  if (!all.length) throw new HttpError(404, 'Файл не найден в Nextcloud', 'REMOTE_NOT_FOUND');
  return all[0];
}

async function walkNextcloudTree(conn, cfg, {
  folderPath = '/',
  maxDepth = 5,
  maxFolders = 60,
  db,
  employeeId = 0,
  component = 'files',
} = {}) {
  const startPath = normalizeNextcloudPath(folderPath);
  const visited = new Set([startPath]);
  const queue = [{ path: startPath, depth: 0 }];
  const allItems = [];
  let visitedFolders = 0;
  let truncated = false;

  while (queue.length > 0) {
    if (visitedFolders >= maxFolders) {
      truncated = true;
      break;
    }
    const current = queue.shift();
    visitedFolders += 1;
    const listed = await listNextcloudFiles(conn, cfg, current.path, { db, employeeId, component });
    for (const item of listed.items) {
      allItems.push(item);
      if (item.isDir && current.depth + 1 < maxDepth && !visited.has(item.path)) {
        visited.add(item.path);
        queue.push({ path: item.path, depth: current.depth + 1 });
      }
    }
  }
  return { items: allItems, visitedFolders, truncated };
}

export async function searchNextcloudFiles(conn, cfg, { query, folderPath = '/', limit = 40, recursive = true, db, employeeId = 0, component = 'files' }) {
  const needle = String(query || '').trim();
  const normFolder = normalizeNextcloudPath(folderPath);
  if (!needle) {
    const listed = await listNextcloudFiles(conn, cfg, normFolder, { db, employeeId, component });
    return { ...listed, searchMode: 'browse' };
  }
  const needleNorm = needle.normalize('NFC').toLocaleLowerCase();
  const davRootPath = buildDavRootPath(conn);
  const scopeHref = `/files/${davUserSegment(conn)}${normFolder === '/' ? '' : encodeDavPath(normFolder)}`;
  const boundedLimit = Math.max(1, Math.min(50, Number(limit) || 40));
  const escapedPattern = escapeXml(`%${needle.replace(/[\\%_]/g, m => '\\' + m)}%`);
  const searchXml = `<?xml version="1.0" encoding="UTF-8"?>
<d:searchrequest xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
  <d:basicsearch>
    <d:select>
      <d:prop>
        <d:displayname/>
        <d:getcontentlength/>
        <d:getcontenttype/>
        <d:getlastmodified/>
        <d:getetag/>
        <d:resourcetype/>
        <oc:id/>
        <oc:fileid/>
        <oc:permissions/>
        <oc:size/>
        <oc:owner-display-name/>
        <oc:owner-id/>
        <nc:last-modified-by/>
        <nc:has-preview/>
      </d:prop>
    </d:select>
    <d:from>
      <d:scope>
        <d:href>${escapeXml(scopeHref)}</d:href>
        <d:depth>infinity</d:depth>
      </d:scope>
    </d:from>
    <d:where>
      <d:like>
        <d:prop><d:displayname/></d:prop>
        <d:literal>${escapedPattern}</d:literal>
      </d:like>
    </d:where>
    <d:limit><d:nresults>${boundedLimit}</d:nresults></d:limit>
  </d:basicsearch>
</d:searchrequest>`;
  const basePath = new URL(conn.baseUrl).pathname.replace(/\/+$/, '');
  const searchUrl = `${new URL(conn.baseUrl).origin}${basePath}/remote.php/dav/`;
  const res = await governedNextcloudRequest(searchUrl, cfg, {
    method: 'SEARCH',
    headers: {
      Authorization: basicAuthHeader(conn.loginName, conn.accessSecret),
      'Content-Type': 'text/xml; charset=utf-8',
      'Content-Length': Buffer.byteLength(searchXml),
      'User-Agent': USER_AGENT,
    },
    body: searchXml,
    allowedHosts: ncAllowedHosts(cfg),
    maxBytes: 2 * 1024 * 1024,
    priority: 'interactive',
    component,
    employeeId: employeeId || conn.userId || 0,
    retryable: true,
    dedupeKey: `dav-search:${searchUrl}:${conn.loginName}:${scopeHref}:${needle}:${boundedLimit}`,
    db,
  });
  const filterByUnicodeNeedle = itemsList => itemsList.filter(item => {
    if (item.path === normFolder) return false;
    const nameMatch = String(item.name || '').normalize('NFC').toLocaleLowerCase().includes(needleNorm);
    const pathMatch = String(item.path || '').normalize('NFC').toLocaleLowerCase().includes(needleNorm);
    return nameMatch || pathMatch;
  });
  if (res.status === 207) {
    const webdavItems = parseDavMultistatus(res.body.toString('utf8'), { baseUrl: conn.baseUrl, davRootPath })
      .filter(item => item.path !== normFolder);
    if (webdavItems.length > 0 || !recursive) {
      return { path: normFolder, items: webdavItems.slice(0, boundedLimit), searchMode: 'webdav_search' };
    }
    // WebDAV SEARCH can miss non-ASCII case folding (Russian / Armenian) or folder displaynames on some servers:
    // perform a bounded recursive PROPFIND sweep inside the authorized folder.
    const walked = await walkNextcloudTree(conn, cfg, {
      folderPath: normFolder,
      maxDepth: 5,
      maxFolders: 40,
      db,
      employeeId,
      component,
    });
    return {
      path: normFolder,
      items: filterByUnicodeNeedle(walked.items).slice(0, boundedLimit),
      searchMode: 'webdav_search',
    };
  }
  if ([400, 404, 405, 501].includes(res.status)) {
    const walked = await walkNextcloudTree(conn, cfg, {
      folderPath: normFolder,
      maxDepth: recursive ? 5 : 1,
      maxFolders: recursive ? 40 : 1,
      db,
      employeeId,
      component,
    });
    return {
      path: normFolder,
      items: filterByUnicodeNeedle(walked.items).slice(0, boundedLimit),
      searchMode: 'folder_filter',
    };
  }
  throw mapNextcloudError(res.status, res.retryAfterSec, 'Не удалось выполнить поиск в Nextcloud Files');
}

export async function listRecentNextcloudFiles(conn, cfg, {
  folderPath = '/',
  since,
  limit = 100,
  maxDepth = 6,
  maxFolders = 80,
  includeFolders = true,
  db,
  employeeId = 0,
  component = 'files',
} = {}) {
  const normFolder = normalizeNextcloudPath(folderPath);
  const sinceRaw = String(since || '').trim();
  const sinceMs = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(sinceRaw) ? `${sinceRaw}T00:00:00.000Z` : sinceRaw);
  if (!sinceRaw || !Number.isFinite(sinceMs)) {
    throw new HttpError(400, 'Укажите корректную дату/время `since` (ISO-8601 или YYYY-MM-DD)', 'INVALID_DATE');
  }
  const walked = await walkNextcloudTree(conn, cfg, {
    folderPath: normFolder,
    maxDepth: Math.max(1, Math.min(10, Number(maxDepth) || 6)),
    maxFolders: Math.max(1, Math.min(200, Number(maxFolders) || 80)),
    db,
    employeeId,
    component,
  });
  const boundedLimit = Math.max(1, Math.min(200, Number(limit) || 100));
  const items = walked.items
    .filter(item => {
      if (!includeFolders && item.isDir) return false;
      const mTs = item.modifiedAt ? Date.parse(item.modifiedAt) : NaN;
      return Number.isFinite(mTs) && mTs >= sinceMs;
    })
    .sort((a, b) => Date.parse(b.modifiedAt || 0) - Date.parse(a.modifiedAt || 0))
    .slice(0, boundedLimit);
  return {
    path: normFolder,
    since: new Date(sinceMs).toISOString(),
    visitedFolders: walked.visitedFolders,
    truncated: walked.truncated,
    items,
  };
}

export async function downloadNextcloudFileBuffer(conn, cfg, {
  filePath,
  maxBytes = 20 * 1024 * 1024,
  db,
  employeeId = 0,
  component = 'files',
} = {}) {
  const normPath = normalizeNextcloudPath(filePath);
  if (normPath === '/') throw new HttpError(400, 'Укажите путь к файлу Nextcloud');
  const stat = await statNextcloudFile(conn, cfg, normPath, { db, employeeId, component });
  if (stat.isDir) {
    throw new HttpError(400, 'Указанный путь является папкой; для просмотра содержимого используйте list_folder.', 'IS_DIRECTORY');
  }
  if (Number(stat.sizeBytes || 0) > maxBytes) {
    throw new HttpError(413, `Файл слишком велик для чтения (${stat.sizeBytes} байт; лимит ${maxBytes} байт).`, 'FILE_TOO_LARGE');
  }
  const davRootPath = buildDavRootPath(conn);
  const targetUrl = `${new URL(conn.baseUrl).origin}${davRootPath}${encodeDavPath(normPath)}`;
  const res = await governedNextcloudRequest(targetUrl, cfg, {
    method: 'GET',
    headers: { Authorization: basicAuthHeader(conn.loginName, conn.accessSecret), 'User-Agent': USER_AGENT },
    allowedHosts: ncAllowedHosts(cfg),
    maxBytes,
    timeoutMs: 30_000,
    priority: 'interactive',
    component,
    retryable: true,
    employeeId: employeeId || conn.userId || 0,
    db,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Не удалось прочитать файл из Nextcloud');
  }
  const headerCt = String(res.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
  return {
    stat: {
      ...stat,
      mimeType: stat.mimeType && stat.mimeType !== 'application/octet-stream' ? stat.mimeType : (headerCt || 'application/octet-stream'),
    },
    buffer: Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body || ''),
  };
}

const PREVIEW_FALLBACK_MAX_BYTES = 15 * 1024 * 1024;

/**
 * Opens a zero-buffer pass-through stream authenticated strictly with the caller's own Nextcloud credentials.
 * Uses Nextcloud's /core/preview thumbnail generator first for previews and caps WebDAV preview fallbacks at 15 MB
 * so SmartTech PM server bandwidth/RAM stays minimal.
 */
export async function openNextcloudFileStream(conn, cfg, { filePath, mode = 'download', fileId = '', db, employeeId = 0, component = 'files' }) {
  const normPath = normalizeNextcloudPath(filePath);
  if (normPath === '/') throw new HttpError(400, 'Укажите путь к файлу');
  const fileName = normPath.split('/').pop() || 'file';
  const empId = employeeId || conn.userId || 0;
  if (mode === 'preview' && /^\d+$/.test(String(fileId || ''))) {
    const previewUrl = `${conn.baseUrl}/core/preview?fileId=${encodeURIComponent(String(fileId))}&x=1024&y=1024&a=true`;
    const previewRes = await governedNextcloudRequest(previewUrl, cfg, {
      method: 'GET',
      headers: { Authorization: basicAuthHeader(conn.loginName, conn.accessSecret), 'User-Agent': USER_AGENT },
      allowedHosts: ncAllowedHosts(cfg),
      stream: true,
      timeoutMs: 20_000,
      priority: 'interactive',
      component,
      employeeId: empId,
      db,
    });
    const ct = String(previewRes.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (previewRes.status === 200 && RASTER_PREVIEW_MIMES.has(ct)) {
      return {
        stream: previewRes.stream,
        destroy: previewRes.destroy,
        contentType: ct,
        contentLength: previewRes.headers['content-length'] || null,
        fileName,
        inline: true,
      };
    }
    previewRes.destroy();
  }
  const davRootPath = buildDavRootPath(conn);
  const targetUrl = `${new URL(conn.baseUrl).origin}${davRootPath}${encodeDavPath(normPath)}`;
  const res = await governedNextcloudRequest(targetUrl, cfg, {
    method: 'GET',
    headers: { Authorization: basicAuthHeader(conn.loginName, conn.accessSecret), 'User-Agent': USER_AGENT },
    allowedHosts: ncAllowedHosts(cfg),
    stream: true,
    timeoutMs: 60_000,
    priority: 'interactive',
    component,
    employeeId: empId,
    db,
  });
  if (res.status < 200 || res.status >= 300) {
    res.destroy();
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Не удалось получить файл из Nextcloud');
  }
  const rawCt = String(res.headers['content-type'] || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const contentLengthHeader = Number(res.headers['content-length'] || 0);
  if (mode === 'preview' && contentLengthHeader > PREVIEW_FALLBACK_MAX_BYTES) {
    res.destroy();
    throw new HttpError(413, 'Файл слишком велик для встроенного предпросмотра (>15 МБ); откройте его напрямую в Nextcloud.', 'PREVIEW_TOO_LARGE');
  }
  const inline = mode === 'preview' && SAFE_INLINE_PREVIEW_MIMES.has(rawCt);
  return {
    stream: res.stream,
    destroy: res.destroy,
    contentType: rawCt || 'application/octet-stream',
    contentLength: res.headers['content-length'] || null,
    maxStreamBytes: mode === 'preview' ? PREVIEW_FALLBACK_MAX_BYTES : null,
    fileName,
    inline,
  };
}

/**
 * Shares an existing Nextcloud file directly into an authorized Nextcloud Talk room via OCS Sharing API
 * without copying file bytes or changing public/user file-sharing ACLs.
 * Only shareType=10 (Talk conversation share) is permitted; shareType=3 (public link) and others are blocked.
 */
export async function createNextcloudScopedShare(conn, cfg, { filePath, shareType, shareWith, talkMetaData = null, db, employeeId = 0 }) {
  if (shareType !== 10) {
    throw new HttpError(400, 'Разрешена только отправка файла в комнату Nextcloud Talk (shareType=10); публичные ссылки и изменение общих прав запрещены', 'PUBLIC_SHARE_FORBIDDEN');
  }
  const normPath = normalizeNextcloudPath(filePath);
  if (normPath === '/') throw new HttpError(400, 'Укажите путь к файлу Nextcloud');
  const target = assertValidRoomToken(shareWith);
  const form = new URLSearchParams({
    path: normPath,
    shareType: '10',
    shareWith: target,
    permissions: '1', // read-only inside Talk conversation
  });
  if (talkMetaData && typeof talkMetaData === 'object') {
    form.set('talkMetaData', JSON.stringify(talkMetaData));
  }
  const body = form.toString();
  const res = await governedNextcloudRequest(`${conn.baseUrl}/ocs/v2.php/apps/files_sharing/api/v1/shares?format=json`, cfg, {
    method: 'POST',
    headers: ocsHeaders(conn, {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body),
    }),
    body,
    allowedHosts: ncAllowedHosts(cfg),
    maxBytes: 256 * 1024,
    priority: 'interactive',
    component: 'files',
    employeeId: employeeId || conn.userId || 0,
    db,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapNextcloudError(res.status, res.retryAfterSec, 'Не удалось поделиться файлом в Nextcloud');
  }
  const data = parseJsonSafe(res.body)?.ocs?.data || {};
  return { shareId: String(data.id || ''), path: normPath, shareType };
}
