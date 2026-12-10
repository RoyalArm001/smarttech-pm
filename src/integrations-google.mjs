import crypto from 'node:crypto';
import { isLoopbackHost } from './config.mjs';
import { randomToken } from './crypto.mjs';
import { utcShiftSql } from './db.mjs';
import { allowLocalIntegrations, safeOutboundRequest } from './integrations-net.mjs';
import { getIntegrationWithSecrets, updateIntegrationStatus, updateIntegrationTokens } from './integrations-store.mjs';
import { HttpError } from './validation.mjs';

const GOOGLE_FILE_ID_RE = /^[A-Za-z0-9_-]{4,200}$/;
const SAFE_GOOGLE_LINK_HOSTS = new Set([
  'drive.google.com',
  'docs.google.com',
  'sheets.google.com',
  'slides.google.com',
  'forms.google.com',
  'www.googleapis.com',
]);
const GOOGLE_FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,webViewLink,iconLink,parents,shared,owners(displayName,emailAddress)';
const DRIVE_PREVIEW_BASES = Object.freeze({
  'application/vnd.google-apps.document': 'https://docs.google.com/document/d/',
  'application/vnd.google-apps.spreadsheet': 'https://docs.google.com/spreadsheets/d/',
  'application/vnd.google-apps.presentation': 'https://docs.google.com/presentation/d/',
});

function allowedGoogleApiHosts(cfg) {
  const hosts = new Set(['accounts.google.com', 'oauth2.googleapis.com', 'www.googleapis.com', 'drive.googleapis.com']);
  if (allowLocalIntegrations(cfg)) {
    for (const raw of [cfg.integrations.google.authUrl, cfg.integrations.google.tokenUrl, cfg.integrations.google.revokeUrl, cfg.integrations.google.userInfoUrl, cfg.integrations.google.apiBaseUrl]) {
      try {
        const h = new URL(raw).hostname.toLowerCase();
        if (isLoopbackHost(h)) hosts.add(h);
      } catch { /* ignore */ }
    }
  }
  return hosts;
}

export function assertGoogleConfigured(cfg) {
  if (!cfg?.integrations?.google?.configured) {
    throw new HttpError(
      503,
      'Google Drive OAuth не настроен администратором (требуются GOOGLE_CLIENT_ID и GOOGLE_CLIENT_SECRET)',
      'INTEGRATION_NOT_CONFIGURED'
    );
  }
}

export function sanitizeGoogleWebUrl(rawUrl, cfg) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    if (allowLocalIntegrations(cfg) && (u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(host)) {
      return u.toString();
    }
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    if (!SAFE_GOOGLE_LINK_HOSTS.has(host)) return '';
    return u.toString();
  } catch {
    return '';
  }
}

export function assertValidGoogleFileId(fileId) {
  const clean = String(fileId || '').trim();
  if (!GOOGLE_FILE_ID_RE.test(clean)) {
    throw new HttpError(400, 'Некорректный идентификатор файла Google Drive', 'INVALID_FILE_ID');
  }
  return clean;
}

function escapeDriveQueryLiteral(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/[\0\r\n]/g, ' ');
}

function parseJsonSafe(buf) {
  if (!buf || !buf.length) return null;
  try { return JSON.parse(buf.toString('utf8')); } catch { return null; }
}

function mapGoogleError(status, retryAfterSec = 0, fallback = 'Ошибка запроса к Google Drive') {
  if (status === 401) return new HttpError(401, 'Требуется повторная авторизация Google Drive', 'INTEGRATION_REAUTH_REQUIRED');
  if (status === 403) return new HttpError(403, 'Нет доступа к этому файлу в Google Drive', 'REMOTE_ACCESS_REQUIRED');
  if (status === 404) return new HttpError(404, 'Файл не найден или недоступен в Google Drive', 'REMOTE_ACCESS_REQUIRED');
  if (status === 429) {
    const err = new HttpError(429, 'Google Drive ограничил частоту запросов. Повторите позже.', 'UPSTREAM_RATE_LIMIT');
    if (retryAfterSec) err.retryAfterSec = retryAfterSec;
    return err;
  }
  if (status >= 500) return new HttpError(503, 'Сервис Google Drive временно недоступен', 'UPSTREAM_UNAVAILABLE');
  return new HttpError(502, `${fallback} (HTTP ${status})`, 'UPSTREAM_ERROR');
}

export function createPkcePair() {
  const codeVerifier = randomToken(48);
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function buildGoogleAuthUrl(cfg, { state, codeChallenge, redirectUri }) {
  assertGoogleConfigured(cfg);
  const g = cfg.integrations.google;
  const u = new URL(g.authUrl);
  u.searchParams.set('client_id', g.clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', g.scopes.join(' '));
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('include_granted_scopes', 'true');
  u.searchParams.set('prompt', 'consent select_account');
  return u.toString();
}

export async function exchangeGoogleCode(cfg, { code, codeVerifier, redirectUri }) {
  assertGoogleConfigured(cfg);
  const g = cfg.integrations.google;
  const form = new URLSearchParams({
    code: String(code),
    client_id: g.clientId,
    client_secret: g.clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: codeVerifier,
  }).toString();
  const res = await safeOutboundRequest(g.tokenUrl, cfg, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(form),
      Accept: 'application/json',
    },
    body: form,
    allowedHosts: allowedGoogleApiHosts(cfg),
    maxBytes: 64 * 1024,
  });
  const json = parseJsonSafe(res.body);
  if (res.status < 200 || res.status >= 300 || typeof json?.access_token !== 'string') {
    throw new HttpError(400, 'Не удалось обменять код авторизации Google OAuth', 'OAUTH_EXCHANGE_FAILED');
  }
  const expiresIn = Math.max(60, Number(json.expires_in) || 3600);
  const out = {
    tokenExpiresAt: utcShiftSql(expiresIn * 1000),
    scopes: String(json.scope || '').split(/\s+/).filter(Boolean),
  };
  Object.defineProperty(out, 'accessToken', { value: json.access_token, enumerable: false });
  Object.defineProperty(out, 'refreshToken', { value: typeof json.refresh_token === 'string' ? json.refresh_token : '', enumerable: false });
  return out;
}

export async function fetchGoogleUserInfo(accessToken, cfg) {
  const res = await safeOutboundRequest(cfg.integrations.google.userInfoUrl, cfg, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    allowedHosts: allowedGoogleApiHosts(cfg),
    maxBytes: 64 * 1024,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapGoogleError(res.status, res.retryAfterSec, 'Не удалось получить профиль Google');
  }
  const json = parseJsonSafe(res.body) || {};
  return {
    accountId: String(json.sub || '').trim().slice(0, 180),
    accountEmail: String(json.email || '').trim().toLowerCase().slice(0, 190),
    accountName: String(json.name || json.email || 'Google Drive').trim().slice(0, 180),
  };
}

/**
 * Returns a valid Google Drive OAuth access token strictly for `userId`, refreshing once via single-flight if expired.
 */
export async function ensureFreshGoogleConnection(db, cfg, userId, singleFlight, { forceRefresh = false } = {}) {
  assertGoogleConfigured(cfg);
  const conn = getIntegrationWithSecrets(db, cfg, userId, 'google_drive');
  if (!conn) {
    throw new HttpError(409, 'Подключите личный Google Drive в Настройках → Интеграции', 'INTEGRATION_NOT_CONNECTED');
  }
  const expMs = conn.tokenExpiresAt ? Date.parse(conn.tokenExpiresAt.replace(' ', 'T') + 'Z') : 0;
  const fresh = !forceRefresh && conn.status === 'connected' && conn.accessSecret && (!expMs || expMs - Date.now() > 60_000);
  if (fresh) return conn;
  if (!conn.refreshSecret) {
    updateIntegrationStatus(db, userId, 'google_drive', 'needs_reauth', 'Срок действия токена Google истёк; выполните повторный вход.');
    throw new HttpError(401, 'Срок действия токена Google Drive истёк. Подключите аккаунт повторно.', 'INTEGRATION_REAUTH_REQUIRED');
  }
  return singleFlight.run(`google-refresh:${userId}`, async () => {
    const latest = getIntegrationWithSecrets(db, cfg, userId, 'google_drive');
    if (!latest) throw new HttpError(409, 'Google Drive отключён', 'INTEGRATION_NOT_CONNECTED');
    const latestExp = latest.tokenExpiresAt ? Date.parse(latest.tokenExpiresAt.replace(' ', 'T') + 'Z') : 0;
    if (!forceRefresh && latest.status === 'connected' && latest.accessSecret && latestExp - Date.now() > 60_000) {
      return latest;
    }
    const g = cfg.integrations.google;
    const form = new URLSearchParams({
      client_id: g.clientId,
      client_secret: g.clientSecret,
      refresh_token: latest.refreshSecret,
      grant_type: 'refresh_token',
    }).toString();
    const res = await safeOutboundRequest(g.tokenUrl, cfg, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(form),
        Accept: 'application/json',
      },
      body: form,
      allowedHosts: allowedGoogleApiHosts(cfg),
      maxBytes: 64 * 1024,
    });
    const json = parseJsonSafe(res.body);
    if (res.status === 400 || res.status === 401 || json?.error === 'invalid_grant') {
      updateIntegrationStatus(db, userId, 'google_drive', 'needs_reauth', 'Доступ Google Drive отозван; подключите аккаунт снова.');
      throw new HttpError(401, 'Доступ Google Drive истёк или отозван. Подключите аккаунт повторно.', 'INTEGRATION_REAUTH_REQUIRED');
    }
    if (res.status < 200 || res.status >= 300 || typeof json?.access_token !== 'string') {
      throw mapGoogleError(res.status, res.retryAfterSec, 'Не удалось обновить токен Google Drive');
    }
    const expiresIn = Math.max(60, Number(json.expires_in) || 3600);
    const tokenExpiresAt = utcShiftSql(expiresIn * 1000);
    const scopes = json.scope ? String(json.scope).split(/\s+/).filter(Boolean) : null;
    updateIntegrationTokens(db, cfg, userId, 'google_drive', {
      accessSecret: json.access_token,
      refreshSecret: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null,
      tokenExpiresAt,
      scopes,
    });
    return getIntegrationWithSecrets(db, cfg, userId, 'google_drive');
  });
}

export async function revokeGoogleToken(conn, cfg) {
  const token = conn?.refreshSecret || conn?.accessSecret;
  if (!token) return;
  try {
    const body = new URLSearchParams({ token }).toString();
    await safeOutboundRequest(cfg.integrations.google.revokeUrl, cfg, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
      body,
      allowedHosts: allowedGoogleApiHosts(cfg),
      timeoutMs: 5_000,
      maxBytes: 16 * 1024,
      skipCircuit: true,
    });
  } catch { /* best-effort revocation; local credentials are always removed */ }
}

function normalizeGoogleFile(raw, cfg) {
  const id = String(raw.id || '');
  const mimeType = String(raw.mimeType || 'application/octet-stream');
  const isDir = mimeType === 'application/vnd.google-apps.folder';
  const webViewLink = sanitizeGoogleWebUrl(raw.webViewLink, cfg)
    || (GOOGLE_FILE_ID_RE.test(id)
      ? (isDir ? `https://drive.google.com/drive/folders/${encodeURIComponent(id)}` : `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`)
      : '');
  const previewBase = DRIVE_PREVIEW_BASES[mimeType] || 'https://drive.google.com/file/d/';
  const previewUrl = !isDir && GOOGLE_FILE_ID_RE.test(id)
    ? sanitizeGoogleWebUrl(`${previewBase}${encodeURIComponent(id)}/preview`, cfg)
    : '';
  return {
    provider: 'google_drive',
    id,
    fileId: id,
    name: String(raw.name || 'file').slice(0, 255),
    mimeType,
    isDir,
    sizeBytes: Number.isFinite(Number(raw.size)) && Number(raw.size) >= 0 ? Number(raw.size) : 0,
    modifiedAt: raw.modifiedTime || null,
    webUrl: webViewLink,
    previewUrl,
    readOnly: true,
    shared: Boolean(raw.shared),
    ownerName: raw.owners?.[0]?.displayName || raw.owners?.[0]?.emailAddress || '',
  };
}

export async function listGoogleFiles(accessToken, cfg, { query = '', folderId = '', pageToken = '', pageSize = 25 } = {}) {
  const clauses = ['trashed = false'];
  const cleanQuery = String(query || '').trim();
  if (cleanQuery) {
    clauses.push(`name contains '${escapeDriveQueryLiteral(cleanQuery.slice(0, 120))}'`);
  } else if (folderId) {
    const cleanFolder = folderId === 'root' ? 'root' : assertValidGoogleFileId(folderId);
    clauses.push(`'${escapeDriveQueryLiteral(cleanFolder)}' in parents`);
  }
  const params = new URLSearchParams({
    q: clauses.join(' and '),
    pageSize: String(Math.max(1, Math.min(50, Number(pageSize) || 25))),
    orderBy: 'folder,modifiedTime desc,name',
    fields: `nextPageToken,files(${GOOGLE_FILE_FIELDS})`,
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  if (pageToken) params.set('pageToken', String(pageToken).slice(0, 500));
  const url = `${cfg.integrations.google.apiBaseUrl}/drive/v3/files?${params.toString()}`;
  const res = await safeOutboundRequest(url, cfg, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    allowedHosts: allowedGoogleApiHosts(cfg),
    maxBytes: 1024 * 1024,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapGoogleError(res.status, res.retryAfterSec, 'Не удалось получить список файлов Google Drive');
  }
  const json = parseJsonSafe(res.body) || {};
  return {
    folderId: folderId || (cleanQuery ? '' : 'root'),
    nextPageToken: typeof json.nextPageToken === 'string' ? json.nextPageToken : '',
    items: Array.isArray(json.files) ? json.files.map(f => normalizeGoogleFile(f, cfg)) : [],
  };
}

export async function getGoogleFileMetadata(accessToken, cfg, fileId) {
  const cleanId = assertValidGoogleFileId(fileId);
  const params = new URLSearchParams({
    fields: GOOGLE_FILE_FIELDS,
    supportsAllDrives: 'true',
  });
  const url = `${cfg.integrations.google.apiBaseUrl}/drive/v3/files/${encodeURIComponent(cleanId)}?${params.toString()}`;
  const res = await safeOutboundRequest(url, cfg, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    allowedHosts: allowedGoogleApiHosts(cfg),
    maxBytes: 128 * 1024,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapGoogleError(res.status, res.retryAfterSec, 'Не удалось проверить файл Google Drive');
  }
  const json = parseJsonSafe(res.body);
  if (!json?.id) throw new HttpError(404, 'Файл не найден в Google Drive', 'REMOTE_ACCESS_REQUIRED');
  return normalizeGoogleFile(json, cfg);
}
