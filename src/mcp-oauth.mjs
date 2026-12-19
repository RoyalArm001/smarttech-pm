import crypto from 'node:crypto';
import {
  decryptField,
  DUMMY_PASSWORD_HASH,
  matchTotpStep,
  randomToken,
  randomUuid,
  sha256Hex,
  verifyPassword,
} from './crypto.mjs';
import { mfaSubkey } from './auth.mjs';
import { utcNowSql, utcShiftSql } from './db.mjs';
import { allowLocalIntegrations, safeOutboundRequest } from './integrations-net.mjs';
import { isMissingSchemaError, resolveUserPermissions } from './rbac.mjs';
import { HttpError, rejectUnknownFields, str } from './validation.mjs';

export const MCP_SCOPES = Object.freeze(['pm.read', 'pm.write', 'chat.read']);
export const MCP_ALLOWED_ROLES = Object.freeze(['super_admin', 'admin', 'hr', 'manager', 'employee']);
export const MCP_POLICY_MODES = Object.freeze(['inherit', 'allow', 'deny']);

export const OFFICIAL_CLAUDE_CALLBACK_URIS = Object.freeze([
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.ai/api/auth/callback',
  'https://claude.com/api/mcp/auth_callback',
]);

const ACCESS_TOKEN_TTL_SEC = 3600; // 1 hour
const REFRESH_TOKEN_TTL_DAYS = 90; // up to 90 days
const AUTH_CODE_TTL_SEC = 180; // 3 minutes
const OAUTH_CSRF_COOKIE = 'stpm_mcp_oauth_csrf';

function parseJsonArray(raw, fallback) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw || ''));
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseSqlUtcMs(sqlStr) {
  if (!sqlStr) return 0;
  const s = String(sqlStr).trim();
  const iso = s.includes('T') ? s : s.replace(' ', 'T') + (s.endsWith('Z') ? '' : 'Z');
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function constantTimeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function pkceS256(verifier) {
  return crypto.createHash('sha256').update(String(verifier || ''), 'ascii').digest('base64url');
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function resolveMcpOrigin(cfg, req) {
  if (cfg?.appOrigin) return cfg.appOrigin.replace(/\/+$/, '');
  const proto = req?.socket?.encrypted || String(req?.headers?.['x-forwarded-proto'] || '').toLowerCase() === 'https'
    ? 'https'
    : 'http';
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || 'localhost').split(',')[0].trim();
  return `${proto}://${host}`;
}

export function resolveMcpResource(cfg, req) {
  return `${resolveMcpOrigin(cfg, req)}/mcp`;
}

export function getMcpSettings(db) {
  const defaults = {
    enabled: false,
    allowedRoles: [],
    allowedScopes: [],
    personalTokensEnabled: false,
    rateLimitPerMin: 120,
    updatedBy: null,
    updatedAt: null,
  };
  try {
    const row = db.get('SELECT * FROM mcp_settings WHERE id = 1');
    if (!row) return defaults;
    const rawRoles = JSON.parse(row.allowed_roles_json);
    const rawScopes = JSON.parse(row.allowed_scopes_json);
    if (!Array.isArray(rawRoles) || !Array.isArray(rawScopes) || rawRoles.some(r => !MCP_ALLOWED_ROLES.includes(r)) || rawScopes.some(v => !MCP_SCOPES.includes(v))) return defaults;
    const roles = parseJsonArray(row.allowed_roles_json, defaults.allowedRoles)
      .filter(r => MCP_ALLOWED_ROLES.includes(r));
    const scopes = parseJsonArray(row.allowed_scopes_json, defaults.allowedScopes)
      .filter(s => MCP_SCOPES.includes(s));
    return {
      enabled: Number(row.enabled) === 1,
      allowedRoles: roles,
      allowedScopes: scopes,
      personalTokensEnabled: Number(row.personal_tokens_enabled) === 1,
      rateLimitPerMin: Math.min(1200, Math.max(10, Number(row.rate_limit_per_min) || 120)),
      updatedBy: row.updated_by ? Number(row.updated_by) : null,
      updatedAt: row.updated_at || null,
    };
  } catch {
    return defaults;
  }
}

export function saveMcpSettings(db, user, input = {}) {
  rejectUnknownFields(input || {}, ['enabled', 'allowedRoles', 'allowedScopes', 'personalTokensEnabled', 'rateLimitPerMin']);
  if (user?.access !== 'super_admin') throw new HttpError(403, 'Super Admin required');
  for (const key of ['enabled', 'personalTokensEnabled']) if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new HttpError(400, 'Expected boolean');
  for (const [key, allowed] of [['allowedRoles', MCP_ALLOWED_ROLES], ['allowedScopes', MCP_SCOPES]]) {
    if (input[key] !== undefined && (!Array.isArray(input[key]) || input[key].some(v => !allowed.includes(v)))) throw new HttpError(400, 'Invalid MCP policy');
  }
  const cur = getMcpSettings(db);
  const nextEnabled = input.enabled !== undefined ? (Boolean(input.enabled) ? 1 : 0) : (cur.enabled ? 1 : 0);
  const nextRoles = input.allowedRoles !== undefined
    ? [...new Set((Array.isArray(input.allowedRoles) ? input.allowedRoles : []).filter(r => MCP_ALLOWED_ROLES.includes(r)))]
    : cur.allowedRoles;
  const nextScopes = input.allowedScopes !== undefined
    ? [...new Set((Array.isArray(input.allowedScopes) ? input.allowedScopes : []).filter(s => MCP_SCOPES.includes(s)))]
    : cur.allowedScopes;
  if (!nextScopes.length) {
    throw new HttpError(400, 'Необходимо разрешить хотя бы один scope MCP');
  }
  const nextPersonal = input.personalTokensEnabled !== undefined
    ? (Boolean(input.personalTokensEnabled) ? 1 : 0)
    : (cur.personalTokensEnabled ? 1 : 0);
  const nextRate = input.rateLimitPerMin !== undefined
    ? input.rateLimitPerMin
    : cur.rateLimitPerMin;
  if (!Number.isInteger(nextRate) || nextRate < 10 || nextRate > 1200) {
    throw new HttpError(400, 'Лимит запросов MCP должен быть от 10 до 1200 в минуту');
  }
  const nowSql = utcNowSql();
  db.run('INSERT OR IGNORE INTO mcp_settings (id) VALUES (1)');
  db.run(
    `UPDATE mcp_settings
     SET enabled = ?, allowed_roles_json = ?, allowed_scopes_json = ?,
         personal_tokens_enabled = ?, rate_limit_per_min = ?, updated_by = ?, updated_at = ?
     WHERE id = 1`,
    nextEnabled,
    JSON.stringify(nextRoles),
    JSON.stringify(nextScopes),
    nextPersonal,
    nextRate,
    user?.id || null,
    nowSql
  );
  return getMcpSettings(db);
}

export function buildProtectedResourceMetadata(cfg, req) {
  const origin = resolveMcpOrigin(cfg, req);
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'SmartTech PM MCP Server',
  };
}

export function buildAuthorizationServerMetadata(cfg, req) {
  const origin = resolveMcpOrigin(cfg, req);
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: [...MCP_SCOPES],
    client_id_metadata_document_supported: true,
    service_documentation: `${origin}/#settings/integrations`,
  };
}

export function validateRedirectUri(rawUri) {
  const s = String(rawUri || '').trim();
  if (!s || s.length > 512) throw new HttpError(400, 'Некорректный redirect_uri', 'INVALID_REDIRECT_URI');
  let u;
  try { u = new URL(s); } catch { throw new HttpError(400, 'Некорректный URL redirect_uri', 'INVALID_REDIRECT_URI'); }
  if (u.hash) throw new HttpError(400, 'redirect_uri не должен содержать фрагмент (#)', 'INVALID_REDIRECT_URI');
  if (s.includes('*')) throw new HttpError(400, 'Подстановочные символы в redirect_uri запрещены', 'INVALID_REDIRECT_URI');
  const isLocal = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
  if (u.protocol !== 'https:' && !isLocal) {
    throw new HttpError(400, 'redirect_uri должен использовать HTTPS', 'INVALID_REDIRECT_URI');
  }
  return u.toString();
}

export function isOfficialClaudeRedirectUri(uri) {
  return OFFICIAL_CLAUDE_CALLBACK_URIS.includes(String(uri || '').trim());
}

/**
 * RFC 7591 Dynamic Client Registration for Claude / MCP Inspector / Claude Code.
 */
export function registerOAuthClient(db, body = {}) {
  const clientName = str(body.client_name || 'MCP Client', 'client_name', { required: false, max: 180 }) || 'MCP Client';
  const clientUri = body.client_uri ? str(body.client_uri, 'client_uri', { required: false, max: 500 }) : '';
  if (clientUri) {
    try {
      const cu = new URL(clientUri);
      if (cu.protocol !== 'https:' && cu.hostname !== 'localhost' && cu.hostname !== '127.0.0.1') {
        throw new HttpError(400, 'client_uri должен использовать HTTPS');
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, 'Некорректный client_uri');
    }
  }
  const rawRedirects = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (!rawRedirects.length || rawRedirects.length > 10) {
    throw new HttpError(400, 'Требуется от 1 до 10 redirect_uris', 'INVALID_CLIENT_METADATA');
  }
  const redirectUris = [...new Set(rawRedirects.map(validateRedirectUri))];
  const authMethod = ['none', 'client_secret_post', 'client_secret_basic'].includes(body.token_endpoint_auth_method)
    ? body.token_endpoint_auth_method
    : 'none';
  const reqScopes = parseScopesString(body.scope || MCP_SCOPES.join(' '), MCP_SCOPES);
  const scopeStr = (reqScopes.length ? reqScopes : ['pm.read']).join(' ');
  const isVerifiedClaude = redirectUris.length > 0 && redirectUris.every(isOfficialClaudeRedirectUri) ? 1 : 0;

  const clientId = `mcp_cli_${randomToken(18)}`;
  const rawSecret = authMethod === 'none' ? '' : `mcp_sec_${randomToken(28)}`;
  const secretHash = rawSecret ? sha256Hex(rawSecret) : '';
  const nowSql = utcNowSql();

  db.run(
    `INSERT INTO mcp_oauth_clients (
       client_id, client_name, client_uri, redirect_uris_json, grant_types_json,
       scope, token_endpoint_auth_method, client_secret_hash, is_dynamic, is_verified_claude,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    clientId,
    clientName,
    clientUri,
    JSON.stringify(redirectUris),
    JSON.stringify(['authorization_code', 'refresh_token']),
    scopeStr,
    authMethod,
    secretHash,
    isVerifiedClaude,
    nowSql,
    nowSql
  );

  const out = {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: clientName,
    ...(clientUri ? { client_uri: clientUri } : {}),
    redirect_uris: redirectUris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: authMethod,
    scope: scopeStr,
  };
  if (rawSecret) {
    out.client_secret = rawSecret;
    out.client_secret_expires_at = 0;
  }
  return out;
}

export function getOAuthClient(db, clientId) {
  const cleanId = String(clientId || '').trim();
  if (!cleanId || cleanId.length > 128) return null;
  const row = db.get('SELECT * FROM mcp_oauth_clients WHERE client_id = ?', cleanId);
  if (!row) return null;
  return {
    clientId: row.client_id,
    clientName: row.client_name || 'MCP Client',
    clientUri: row.client_uri || '',
    redirectUris: parseJsonArray(row.redirect_uris_json, []),
    grantTypes: parseJsonArray(row.grant_types_json, ['authorization_code', 'refresh_token']),
    scope: row.scope || 'pm.read',
    tokenEndpointAuthMethod: row.token_endpoint_auth_method || 'none',
    clientSecretHash: row.client_secret_hash || '',
    isVerifiedClaude: Boolean(row.is_verified_claude),
    updatedAt: row.updated_at || '',
  };
}

export function isClientIdMetadataUrl(rawClientId, cfg = null) {
  const s = String(rawClientId || '').trim();
  if (!s || s.length > 128) return false;
  if (!s.startsWith('https://') && !(allowLocalIntegrations(cfg) && s.startsWith('http://'))) return false;
  let u;
  try { u = new URL(s); } catch { return false; }
  if (u.username || u.password || u.hash) return false;
  if (!u.pathname || u.pathname === '/' || u.pathname.includes('..')) return false;
  if (u.protocol !== 'https:' && !(allowLocalIntegrations(cfg) && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) {
    return false;
  }
  return true;
}

/**
 * Resolves an OAuth client from the local DB (RFC 7591 DCR) or via SSRF-protected
 * Client ID Metadata Document (MCP 2025-11-25 / draft-ietf-oauth-client-id-metadata-document).
 */
export async function resolveOAuthClient(db, cfg, clientId) {
  const cleanId = String(clientId || '').trim();
  if (!cleanId || cleanId.length > 128) return null;
  const existing = getOAuthClient(db, cleanId);
  const isCimd = isClientIdMetadataUrl(cleanId, cfg);
  if (existing && !isCimd) return existing;
  if (existing && isCimd) {
    const ageMs = Date.now() - parseSqlUtcMs(existing.updatedAt);
    if (ageMs >= 0 && ageMs < 3600_000) return existing;
  }
  if (!isCimd) return null;

  let res;
  try {
    res = await safeOutboundRequest(cleanId, cfg, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeoutMs: 5_000,
      maxBytes: 32 * 1024,
      skipCircuit: true,
      priority: 'interactive',
    });
  } catch {
    return existing || null;
  }
  if (!res || res.status !== 200) return existing || null;
  let doc;
  try {
    doc = JSON.parse(res.body.toString('utf8'));
  } catch {
    return existing || null;
  }
  if (!doc || typeof doc !== 'object' || String(doc.client_id || '').trim() !== cleanId) {
    return null;
  }
  const authMethod = String(doc.token_endpoint_auth_method || 'none').trim();
  // Per CIMD specification, symmetric shared-secret auth methods MUST NOT be used with public metadata docs.
  if (authMethod !== 'none') return null;
  const rawRedirects = Array.isArray(doc.redirect_uris) ? doc.redirect_uris : [];
  if (!rawRedirects.length || rawRedirects.length > 10) return null;
  let redirectUris;
  try {
    redirectUris = [...new Set(rawRedirects.map(validateRedirectUri))];
  } catch {
    return null;
  }
  const grantTypes = Array.isArray(doc.grant_types) && doc.grant_types.length
    ? doc.grant_types.map(g => String(g || '').trim()).filter(Boolean)
    : ['authorization_code', 'refresh_token'];
  if (!grantTypes.includes('authorization_code')) return null;

  const clientName = String(doc.client_name || new URL(cleanId).hostname || 'MCP Client').trim().slice(0, 180);
  const clientUri = doc.client_uri ? String(doc.client_uri).trim().slice(0, 500) : '';
  const reqScopes = parseScopesString(doc.scope || MCP_SCOPES.join(' '), MCP_SCOPES);
  const scopeStr = (reqScopes.length ? reqScopes : ['pm.read']).join(' ');
  const isVerifiedClaude = redirectUris.length > 0 && redirectUris.every(isOfficialClaudeRedirectUri) ? 1 : 0;
  const nowSql = utcNowSql();

  if (existing) {
    db.run(
      `UPDATE mcp_oauth_clients
       SET client_name = ?, client_uri = ?, redirect_uris_json = ?, grant_types_json = ?,
           scope = ?, token_endpoint_auth_method = 'none', is_verified_claude = ?, updated_at = ?
       WHERE client_id = ?`,
      clientName, clientUri, JSON.stringify(redirectUris), JSON.stringify(grantTypes),
      scopeStr, isVerifiedClaude, nowSql, cleanId
    );
  } else {
    db.run(
      `INSERT INTO mcp_oauth_clients (
         client_id, client_name, client_uri, redirect_uris_json, grant_types_json,
         scope, token_endpoint_auth_method, client_secret_hash, is_dynamic, is_verified_claude,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'none', '', 1, ?, ?, ?)`,
      cleanId, clientName, clientUri, JSON.stringify(redirectUris), JSON.stringify(grantTypes),
      scopeStr, isVerifiedClaude, nowSql, nowSql
    );
  }
  return getOAuthClient(db, cleanId);
}

function normalizeExpectedMcpResource(cfg, req, rawResource) {
  const origin = resolveMcpOrigin(cfg, req).replace(/\/+$/, '');
  const expectedResource = `${origin}/mcp`;
  const supplied = String(rawResource || '').trim().replace(/\/+$/, '');
  if (!supplied) return expectedResource;
  if (supplied === expectedResource || supplied === origin) return expectedResource;
  return null;
}

export function parseScopesString(rawScope, allowedList = MCP_SCOPES) {
  const parts = String(rawScope || '')
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean);
  return [...new Set(parts.filter(s => allowedList.includes(s)))];
}

function parseCookiesSimple(header) {
  const out = Object.create(null);
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function buildOAuthCsrfCookie(cfg, value) {
  const parts = [`${OAUTH_CSRF_COOKIE}=${encodeURIComponent(value)}`, 'Path=/oauth/authorize', 'HttpOnly', 'SameSite=Lax', 'Max-Age=900'];
  if (cfg?.isProduction) parts.push('Secure');
  return parts.join('; ');
}

export async function validateAuthorizeParams(db, cfg, req, params) {
  const settings = getMcpSettings(db);
  if (!settings.enabled) {
    throw new HttpError(503, 'Интеграция MCP отключена администратором', 'MCP_DISABLED');
  }
  const responseType = String(params.response_type || '');
  if (responseType !== 'code') {
    throw new HttpError(400, 'Поддерживается только response_type=code', 'UNSUPPORTED_RESPONSE_TYPE');
  }
  const clientId = String(params.client_id || '').trim();
  const client = await resolveOAuthClient(db, cfg, clientId);
  if (!client) {
    throw new HttpError(400, 'Неизвестный OAuth client_id', 'INVALID_CLIENT');
  }
  const redirectUri = String(params.redirect_uri || '').trim();
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    throw new HttpError(400, 'redirect_uri не совпадает с зарегистрированным адресом клиента', 'INVALID_REDIRECT_URI');
  }
  const codeChallenge = String(params.code_challenge || '').trim();
  const codeChallengeMethod = String(params.code_challenge_method || '').trim();
  if (!codeChallenge || codeChallenge.length < 43 || codeChallenge.length > 128 || codeChallengeMethod !== 'S256') {
    throw new HttpError(400, 'Требуется PKCE с методом S256', 'INVALID_REQUEST');
  }
  const resource = normalizeExpectedMcpResource(cfg, req, params.resource);
  if (!resource) {
    throw new HttpError(400, 'Недопустимый параметр resource для MCP сервера', 'INVALID_TARGET');
  }
  const rawScope = String(params.scope || '').trim();
  const requested = parseScopesString(rawScope || 'pm.read', settings.allowedScopes);
  const availableScopes = MCP_SCOPES.filter(s => settings.allowedScopes.includes(s));
  const defaultScope = availableScopes.includes('pm.read')
    ? ['pm.read']
    : (availableScopes.length ? [availableScopes[0]] : []);
  const effectiveRequested = requested.length ? requested : defaultScope;
  const state = String(params.state || '').slice(0, 512);
  return {
    settings,
    client,
    redirectUri,
    codeChallenge,
    codeChallengeMethod: 'S256',
    resource,
    requestedScopes: effectiveRequested,
    availableScopes,
    rawScope,
    state,
  };
}

function applyOAuthAuthorizeCsp(res, redirectUri) {
  let redirectOrigin = '';
  try {
    redirectOrigin = new URL(redirectUri).origin;
  } catch { /* ignore */ }
  const formAction = redirectOrigin ? `'self' ${redirectOrigin}` : "'self'";
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`
  );
}

export function renderOAuthAuthorizePage({ cfg, res, authParams, errorMessage = '', selectedScopes = null }) {
  const csrfToken = randomToken(24);
  applyOAuthAuthorizeCsp(res, authParams.redirectUri);
  res.setHeader('Set-Cookie', buildOAuthCsrfCookie(cfg, csrfToken));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  const scopeDescs = {
    'pm.read': 'Чтение проектов, задач, заявок, сотрудников, учёта времени и уведомлений / Read projects, tasks, requests, employees & notifications',
    'pm.write': 'Создание и обновление задач, заявок, комментариев и прогресса проектов / Create & update tasks, requests, comments & project progress',
    'chat.read': 'Чтение доступных чатов Nextcloud Talk / Read authorized Nextcloud Talk conversations',
  };
  const selectableScopes = Array.isArray(authParams.availableScopes) && authParams.availableScopes.length
    ? authParams.availableScopes
    : authParams.requestedScopes;
  const preChecked = new Set(
    Array.isArray(selectedScopes) && selectedScopes.length
      ? selectedScopes
      : (selectableScopes.includes('pm.read') ? ['pm.read'] : selectableScopes.slice(0, 1))
  );
  const scopeRows = selectableScopes.map(sc => {
    const checked = preChecked.has(sc) ? 'checked' : '';
    return `<label style="display:flex;gap:10px;align-items:flex-start;padding:10px;border:1px solid #d5dbe5;border-radius:8px;margin-bottom:8px;cursor:pointer">
      <input type="checkbox" name="approved_scopes" value="${escapeHtml(sc)}" ${checked} style="margin-top:3px">
      <span><strong>${escapeHtml(sc)}</strong><br><small style="color:#526075">${escapeHtml(scopeDescs[sc] || sc)}</small></span>
    </label>`;
  }).join('');

  const html = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>SmartTech PM — Авторизация MCP / Claude AI</title>
</head>
<body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f4f6fa;color:#111827;margin:0;padding:24px">
  <main style="max-width:480px;margin:24px auto;background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:24px;box-shadow:0 8px 30px rgba(15,23,42,.07)">
    <h1 style="margin:0 0 8px;font-size:20px">SmartTech PM — Подключение MCP</h1>
    <p style="margin:0 0 16px;color:#475569;font-size:14px">
      Приложение <strong>${escapeHtml(authParams.client.clientName)}</strong>${authParams.client.isVerifiedClaude ? ' (Verified Claude)' : ''} запрашивает доступ к вашему аккаунту SmartTech PM.
      Для подтверждения обязательны пароль и код 2FA (TOTP).
    </p>
    ${errorMessage ? `<div role="alert" style="background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;padding:10px 12px;border-radius:8px;margin-bottom:14px;font-size:14px">${escapeHtml(errorMessage)}</div>` : ''}
    <section aria-label="Настройка 2FA" style="background:#eff6ff;padding:12px;border-radius:8px;margin-bottom:16px;font-size:14px">
      <p style="margin:0 0 10px">Если 2FA уже включена, используйте новый код того же аккаунта SmartTech PM из приложения-аутентификатора. Код, уже использованный для входа, повторно не принимается — дождитесь следующего.</p>
      <a href="/#settings/security" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:10px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none">Настроить 2FA / получить новый QR-код</a>
      <p style="margin:10px 0 0">Откроется SmartTech PM в новой вкладке. Войдите в тот же аккаунт, выберите «Включить 2FA», добавьте новый QR-код в authenticator и подтвердите настройку. Если 2FA уже включена, используйте её текущие коды; замена устройства доступна в настройках. Затем вернитесь в эту вкладку и подтвердите подключение Claude новым кодом. Старые коды отключённой 2FA не подходят.</p>
    </section>
    <form method="POST" action="/oauth/authorize" autocomplete="off">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <input type="hidden" name="response_type" value="code">
      <input type="hidden" name="client_id" value="${escapeHtml(authParams.client.clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(authParams.redirectUri)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(authParams.codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="S256">
      <input type="hidden" name="resource" value="${escapeHtml(authParams.resource)}">
      <input type="hidden" name="scope" value="${escapeHtml(authParams.rawScope || authParams.requestedScopes.join(' '))}">
      <input type="hidden" name="state" value="${escapeHtml(authParams.state)}">

      <div style="margin-bottom:12px">
        <label style="display:block;font-size:13px;font-weight:600;margin-bottom:4px">Email</label>
        <input type="email" name="email" required style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #cbd5e1;border-radius:8px">
      </div>
      <div style="margin-bottom:12px">
        <label style="display:block;font-size:13px;font-weight:600;margin-bottom:4px">Пароль / Password / Գաղտնաբառ</label>
        <input type="password" name="password" required style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #cbd5e1;border-radius:8px">
      </div>
      <div style="margin-bottom:16px">
        <label style="display:block;font-size:13px;font-weight:600;margin-bottom:4px">Код 2FA (TOTP) / 2FA Code</label>
        <input type="text" name="totp_code" inputmode="numeric" pattern="[0-9]{6}" maxlength="8" required placeholder="000000" style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #cbd5e1;border-radius:8px;letter-spacing:2px">
      </div>

      <fieldset style="border:none;padding:0;margin:0 0 16px">
        <legend style="font-size:13px;font-weight:600;margin-bottom:4px">Разрешения / Scopes (по умолчанию отмечено только чтение)</legend>
        <p style="margin:0 0 8px;color:#526075;font-size:12px">Чтобы ИИ мог создавать и редактировать задачи, отметьте <strong>pm.write</strong>. Для чтения Nextcloud Talk отметьте <strong>chat.read</strong>. Фактический доступ также ограничен политикой вашей роли и индивидуальными правами.</p>
        ${scopeRows}
      </fieldset>

      <div style="display:flex;gap:10px">
        <button type="submit" name="decision" value="approve" style="flex:1;padding:11px;border:none;border-radius:8px;background:#2563eb;color:#fff;font-weight:600;cursor:pointer">Разрешить доступ</button>
        <button type="submit" name="decision" value="deny" formnovalidate style="padding:11px 16px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;color:#334155;cursor:pointer">Отклонить</button>
      </div>
    </form>
  </main>
</body>
</html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

export async function handleOAuthAuthorizePost(db, cfg, req, res, body, ip, userAgent) {
  const authParams = await validateAuthorizeParams(db, cfg, req, body);
  applyOAuthAuthorizeCsp(res, authParams.redirectUri);
  const cookies = parseCookiesSimple(req.headers.cookie);
  const cookieCsrf = cookies[OAUTH_CSRF_COOKIE] || '';
  const formCsrf = String(body.csrf_token || '');
  if (!cookieCsrf || !formCsrf || !constantTimeEqual(cookieCsrf, formCsrf)) {
    throw new HttpError(403, 'Недействительный CSRF-токен формы авторизации', 'INVALID_CSRF');
  }

  const decision = String(body.decision || 'approve');
  if (decision === 'deny') {
    const target = new URL(authParams.redirectUri);
    target.searchParams.set('error', 'access_denied');
    if (authParams.state) target.searchParams.set('state', authParams.state);
    res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  const rawApprovedInput = Array.isArray(body.approved_scopes)
    ? body.approved_scopes
    : (body.approved_scopes ? [body.approved_scopes] : []);
  const requestedPreCheck = rawApprovedInput
    .map(s => String(s).trim())
    .filter(s => MCP_SCOPES.includes(s));

  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const totpCode = String(body.totp_code || '').replace(/\s+/g, '');

  const userRow = db.get(
    `SELECT id, name, email, password_hash, access, active, mfa_enabled, mfa_secret_enc,
            mfa_last_used_step, COALESCE(account_status, 'active') AS account_status, deleted_at
     FROM users WHERE lower(email) = ?`,
    email
  );
  const passCheck = userRow
    ? await verifyPassword(password, userRow.password_hash)
    : await verifyPassword(password, DUMMY_PASSWORD_HASH).then(() => ({ valid: false }));
  const passOk = Boolean(passCheck?.valid);

  if (!userRow || !passOk || !userRow.active || userRow.deleted_at || userRow.account_status !== 'active') {
    db.appendAuditLog({
      actorUserId: userRow?.id || null,
      actorRole: userRow?.access || null,
      action: 'mcp.oauth_authorize_denied',
      targetType: 'mcp_oauth_client',
      targetId: authParams.client.clientId,
      status: 'denied',
      ipAddress: ip,
      userAgent,
      details: { reason: 'invalid_credentials' },
    });
    return renderOAuthAuthorizePage({ cfg, res, authParams, selectedScopes: requestedPreCheck, errorMessage: 'Неверный email, пароль или учётная запись отключена' });
  }

  const accessEval = evaluateEmployeeMcpAccess(db, userRow, authParams.settings, { requireMfa: false });
  if (!accessEval.allowed) {
    db.appendAuditLog({
      actorUserId: userRow.id,
      actorRole: userRow.access,
      action: 'mcp.oauth_authorize_denied',
      targetType: 'mcp_oauth_client',
      targetId: authParams.client.clientId,
      status: 'denied',
      ipAddress: ip,
      userAgent,
      details: { reason: accessEval.reason, policyMode: accessEval.policyMode },
    });
    const denyMsg = accessEval.reason === 'individual_access_denied'
      ? 'Индивидуальный доступ MCP для вашего аккаунта отключён администратором'
      : accessEval.reason === 'mcp_globally_disabled'
        ? 'Интеграция Claude AI / MCP отключена администратором'
        : accessEval.reason === 'no_allowed_scopes'
          ? 'Для вашего аккаунта не разрешено ни одного scope MCP'
          : 'Для вашей роли подключение MCP отключено администратором';
    return renderOAuthAuthorizePage({ cfg, res, authParams, errorMessage: denyMsg });
  }

  if (!userRow.mfa_enabled || !userRow.mfa_secret_enc) {
    db.appendAuditLog({
      actorUserId: userRow.id,
      actorRole: userRow.access,
      action: 'mcp.oauth_authorize_denied',
      targetType: 'mcp_oauth_client',
      targetId: authParams.client.clientId,
      status: 'denied',
      ipAddress: ip,
      userAgent,
      details: { reason: 'mfa_required' },
    });
    return renderOAuthAuthorizePage({
      cfg,
      res,
      authParams,
      errorMessage: 'Для подключения MCP обязательна двухфакторная аутентификация (2FA). В этом аккаунте настройка 2FA не завершена. Откройте SmartTech PM → Настройки → Безопасность → Включить 2FA, добавьте аккаунт в приложение-аутентификатор и подтвердите настройку кодом. Затем повторите подключение Claude с новым кодом из приложения. Разрешение администратора не заменяет настройку 2FA.',
    });
  }

  let totpSecret = '';
  try {
    totpSecret = decryptField(userRow.mfa_secret_enc, mfaSubkey(cfg), `user:${userRow.id}`);
  } catch {
    return renderOAuthAuthorizePage({
      cfg,
      res,
      authParams,
      errorMessage: 'Локальная ошибка расшифровки настроек 2FA. Обратитесь к администратору (проверьте ключ шифрования).',
    });
  }
  const matchedStep = matchTotpStep(totpSecret, totpCode);
  if (matchedStep === null || (userRow.mfa_last_used_step !== null && matchedStep <= Number(userRow.mfa_last_used_step))) {
    db.appendAuditLog({
      actorUserId: userRow.id,
      actorRole: userRow.access,
      action: 'mcp.oauth_authorize_denied',
      targetType: 'mcp_oauth_client',
      targetId: authParams.client.clientId,
      status: 'denied',
      ipAddress: ip,
      userAgent,
      details: { reason: 'invalid_totp' },
    });
    return renderOAuthAuthorizePage({ cfg, res, authParams, selectedScopes: requestedPreCheck, errorMessage: 'Неверный или уже использованный код 2FA (TOTP)' });
  }

  db.run('UPDATE users SET mfa_last_used_step = ? WHERE id = ?', matchedStep, userRow.id);

  // Intersect approved scopes with globally selectable and per-employee effective scopes; default to pm.read if permitted.
  // Allows users to explicitly opt into pm.write / chat.read even when the OAuth client omitted them in ?scope=.
  const selectableScopes = Array.isArray(authParams.availableScopes) && authParams.availableScopes.length
    ? authParams.availableScopes
    : authParams.requestedScopes;
  const approved = [...new Set(
    rawApprovedInput
      .map(s => String(s).trim())
      .filter(s => selectableScopes.includes(s) && accessEval.effectiveScopes.includes(s))
  )];
  const finalScopes = approved.length
    ? approved
    : (accessEval.effectiveScopes.includes('pm.read') ? ['pm.read'] : [accessEval.effectiveScopes[0]]);

  const rawCode = randomToken(32);
  const codeHash = sha256Hex(rawCode);
  const nowSql = utcNowSql();
  const expiresSql = utcShiftSql(AUTH_CODE_TTL_SEC * 1000);

  db.run(
    `INSERT INTO mcp_oauth_codes (
       code_hash, client_id, user_id, redirect_uri, scope, resource,
       code_challenge, code_challenge_method, mfa_verified, expires_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'S256', 1, ?, ?)`,
    codeHash,
    authParams.client.clientId,
    userRow.id,
    authParams.redirectUri,
    finalScopes.join(' '),
    authParams.resource,
    authParams.codeChallenge,
    expiresSql,
    nowSql
  );

  db.appendAuditLog({
    actorUserId: userRow.id,
    actorRole: userRow.access,
    action: 'mcp.oauth_code_issued',
    targetType: 'mcp_oauth_client',
    targetId: authParams.client.clientId,
    status: 'success',
    ipAddress: ip,
    userAgent,
    details: { clientName: authParams.client.clientName, scopes: finalScopes, verifiedClaude: authParams.client.isVerifiedClaude },
  });

  const target = new URL(authParams.redirectUri);
  target.searchParams.set('code', rawCode);
  if (authParams.state) target.searchParams.set('state', authParams.state);
  res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
  res.end();
}

function parseBasicClientCredentials(req) {
  const auth = String(req?.headers?.authorization || '');
  if (!auth.startsWith('Basic ')) return null;
  try {
    const dec = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
    const idx = dec.indexOf(':');
    if (idx <= 0) return null;
    return {
      clientId: decodeURIComponent(dec.slice(0, idx)),
      clientSecret: decodeURIComponent(dec.slice(idx + 1)),
    };
  } catch {
    return null;
  }
}

function authenticateOAuthClientCredentials(req, body, client) {
  if (client.tokenEndpointAuthMethod === 'none') return true;
  const basic = parseBasicClientCredentials(req);
  let suppliedSecret = String(body.client_secret || '');
  if (basic) {
    if (basic.clientId !== client.clientId) return false;
    suppliedSecret = basic.clientSecret;
  }
  if (!suppliedSecret || !client.clientSecretHash) return false;
  return constantTimeEqual(sha256Hex(suppliedSecret), client.clientSecretHash);
}

/**
 * OAuth 2.1 Token Endpoint: supports authorization_code (PKCE S256) and refresh_token (with rotation + reuse detection).
 */
export async function handleOAuthToken(db, cfg, req, body = {}, ip = '', userAgent = '') {
  const settings = getMcpSettings(db);
  if (!settings.enabled) {
    throw new HttpError(503, 'Интеграция MCP отключена администратором', 'MCP_DISABLED');
  }
  const grantType = String(body.grant_type || '').trim();
  const nowSql = utcNowSql();
  const nowMs = Date.now();
  const basicAuth = parseBasicClientCredentials(req);

  if (grantType === 'authorization_code') {
    const rawCode = String(body.code || '').trim();
    const clientId = String(body.client_id || basicAuth?.clientId || '').trim();
    const redirectUri = String(body.redirect_uri || '').trim();
    const codeVerifier = String(body.code_verifier || '').trim();
    if (!rawCode || !clientId || !redirectUri || !codeVerifier) {
      throw new HttpError(400, 'Отсутствуют обязательные параметры OAuth token', 'INVALID_REQUEST');
    }
    const client = await resolveOAuthClient(db, cfg, clientId);
    if (!client || !authenticateOAuthClientCredentials(req, body, client)) {
      throw new HttpError(401, 'Неверные учётные данные OAuth клиента', 'INVALID_CLIENT');
    }

    const codeHash = sha256Hex(rawCode);
    const codeRow = db.get('SELECT * FROM mcp_oauth_codes WHERE code_hash = ?', codeHash);
    if (!codeRow) {
      throw new HttpError(400, 'Недействительный код авторизации', 'INVALID_GRANT');
    }
    // Replay detection: revoke active connections for this user+client if an authorization code is replayed!
    if (codeRow.consumed_at) {
      db.run(
        `UPDATE mcp_connections SET revoked_at = ?, revoked_reason = 'auth_code_replay', updated_at = ?
         WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL`,
        nowSql, nowSql, codeRow.user_id, codeRow.client_id
      );
      db.run(
        `UPDATE mcp_tokens SET revoked_at = ?
         WHERE user_id = ? AND connection_id IN (SELECT id FROM mcp_connections WHERE user_id = ? AND client_id = ?) AND revoked_at IS NULL`,
        nowSql, codeRow.user_id, codeRow.user_id, codeRow.client_id
      );
      db.appendAuditLog({
        actorUserId: codeRow.user_id,
        actorRole: null,
        action: 'mcp.auth_code_replay_detected',
        targetType: 'mcp_oauth_client',
        targetId: codeRow.client_id,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(400, 'Код авторизации уже использован', 'INVALID_GRANT');
    }
    if (parseSqlUtcMs(codeRow.expires_at) < nowMs) {
      throw new HttpError(400, 'Срок действия кода авторизации истёк', 'INVALID_GRANT');
    }
    if (codeRow.client_id !== clientId || codeRow.redirect_uri !== redirectUri) {
      throw new HttpError(400, 'Несовпадение клиента или redirect_uri', 'INVALID_GRANT');
    }
    if (body.resource) {
      const normRes = normalizeExpectedMcpResource(cfg, req, body.resource);
      if (!normRes || normRes !== String(codeRow.resource).replace(/\/+$/, '')) {
        throw new HttpError(400, 'Несовпадение resource', 'INVALID_GRANT');
      }
    }
    if (!constantTimeEqual(pkceS256(codeVerifier), codeRow.code_challenge)) {
      throw new HttpError(400, 'Проверка PKCE (code_verifier) не пройдена', 'INVALID_GRANT');
    }

    const user = db.get(
      "SELECT id, access, active, mfa_enabled, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?",
      codeRow.user_id
    );
    const codeAccess = user ? evaluateEmployeeMcpAccess(db, user, settings, { requireMfa: true }) : { allowed: false };
    if (!codeAccess.allowed) {
      throw new HttpError(403, 'Пользователь не имеет права на подключение MCP', 'ACCESS_DENIED');
    }

    const familyId = randomUuid();
    const rawAccess = `stpm_mcpa_${randomToken(32)}`;
    const rawRefresh = `stpm_mcpr_${randomToken(40)}`;
    const accessExpSql = utcShiftSql(ACCESS_TOKEN_TTL_SEC * 1000);
    const refreshExpSql = utcShiftSql(REFRESH_TOKEN_TTL_DAYS * 86_400_000);

    let connectionId = 0;
    db.tx(() => {
      const upd = db.run(
        'UPDATE mcp_oauth_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL',
        nowSql, codeHash
      );
      if (!upd?.changes) throw new HttpError(400, 'Код авторизации уже использован', 'INVALID_GRANT');

      const connRes = db.run(
        `INSERT INTO mcp_connections (
           user_id, client_id, client_name, connection_type, label, scopes, resource,
           is_verified_claude, token_family_id, expires_at, created_at, updated_at
         ) VALUES (?, ?, ?, 'oauth', ?, ?, ?, ?, ?, ?, ?, ?)`,
        user.id,
        client.clientId,
        client.clientName,
        client.clientName,
        codeRow.scope,
        codeRow.resource,
        client.isVerifiedClaude ? 1 : 0,
        familyId,
        refreshExpSql,
        nowSql,
        nowSql
      );
      connectionId = Number(connRes.lastInsertRowid);

      db.run(
        `INSERT INTO mcp_tokens (
           connection_id, user_id, token_type, token_hash, token_prefix, token_family_id,
           scopes, resource, expires_at, created_at
         ) VALUES (?, ?, 'access', ?, ?, ?, ?, ?, ?, ?)`,
        connectionId, user.id, sha256Hex(rawAccess), rawAccess.slice(0, 14), familyId,
        codeRow.scope, codeRow.resource, accessExpSql, nowSql
      );
      db.run(
        `INSERT INTO mcp_tokens (
           connection_id, user_id, token_type, token_hash, token_prefix, token_family_id,
           scopes, resource, expires_at, created_at
         ) VALUES (?, ?, 'refresh', ?, ?, ?, ?, ?, ?, ?)`,
        connectionId, user.id, sha256Hex(rawRefresh), rawRefresh.slice(0, 14), familyId,
        codeRow.scope, codeRow.resource, refreshExpSql, nowSql
      );
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'mcp.connection_created',
      targetType: 'mcp_connection',
      targetId: connectionId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { clientId: client.clientId, clientName: client.clientName, scopes: codeRow.scope.split(' ') },
    });

    return {
      access_token: rawAccess,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: rawRefresh,
      scope: codeRow.scope,
    };
  }

  if (grantType === 'refresh_token') {
    const rawRefresh = String(body.refresh_token || '').trim();
    if (!rawRefresh) throw new HttpError(400, 'Требуется refresh_token', 'INVALID_REQUEST');
    const hash = sha256Hex(rawRefresh);
    const tok = db.get(
      `SELECT t.*, c.client_id AS clientId, c.client_name AS clientName, c.revoked_at AS connRevokedAt
       FROM mcp_tokens t
       JOIN mcp_connections c ON c.id = t.connection_id
       WHERE t.token_hash = ? AND t.token_type = 'refresh'`,
      hash
    );
    if (!tok) throw new HttpError(400, 'Недействительный refresh_token', 'INVALID_GRANT');

    // Refresh token reuse detection: if already rotated or revoked, revoke the ENTIRE family!
    if (tok.rotated_at || tok.revoked_at || tok.connRevokedAt) {
      db.tx(() => {
        db.run(
          `UPDATE mcp_connections SET revoked_at = ?, revoked_reason = 'refresh_token_reuse', updated_at = ?
           WHERE token_family_id = ? AND revoked_at IS NULL`,
          nowSql, nowSql, tok.token_family_id
        );
        db.run(
          'UPDATE mcp_tokens SET revoked_at = ? WHERE token_family_id = ? AND revoked_at IS NULL',
          nowSql, tok.token_family_id
        );
      });
      db.appendAuditLog({
        actorUserId: tok.user_id,
        actorRole: null,
        action: 'mcp.refresh_reuse_detected',
        targetType: 'mcp_connection',
        targetId: tok.connection_id,
        status: 'denied',
        ipAddress: ip,
        userAgent,
        details: { clientId: tok.clientId },
      });
      throw new HttpError(400, 'Обнаружено повторное использование refresh_token; подключение отозвано', 'INVALID_GRANT');
    }
    if (parseSqlUtcMs(tok.expires_at) < nowMs) {
      throw new HttpError(400, 'Срок действия refresh_token истёк', 'INVALID_GRANT');
    }
    const reqClientId = String(body.client_id || basicAuth?.clientId || '').trim();
    if (reqClientId && reqClientId !== tok.clientId) {
      throw new HttpError(400, 'Несовпадение client_id', 'INVALID_GRANT');
    }
    const refreshClient = getOAuthClient(db, tok.clientId);
    if (refreshClient && refreshClient.tokenEndpointAuthMethod !== 'none' && !authenticateOAuthClientCredentials(req, body, refreshClient)) {
      throw new HttpError(401, 'Неверные учётные данные OAuth клиента', 'INVALID_CLIENT');
    }

    const user = db.get(
      "SELECT id, access, active, mfa_enabled, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?",
      tok.user_id
    );
    const refreshAccess = user ? evaluateEmployeeMcpAccess(db, user, settings, { requireMfa: true }) : { allowed: false };
    if (!refreshAccess.allowed) {
      revokeMcpConnection(db, tok.connection_id, null, 'account_disabled_or_role_denied');
      throw new HttpError(403, 'Доступ MCP для аккаунта отозван', 'ACCESS_DENIED');
    }

    const newAccess = `stpm_mcpa_${randomToken(32)}`;
    const newRefresh = `stpm_mcpr_${randomToken(40)}`;
    const accessExpSql = utcShiftSql(ACCESS_TOKEN_TTL_SEC * 1000);
    const refreshExpSql = utcShiftSql(REFRESH_TOKEN_TTL_DAYS * 86_400_000);

    const nextRefreshScopes = parseScopesString(tok.scopes, refreshAccess.effectiveScopes);
    const persistedScopes = (nextRefreshScopes.length ? nextRefreshScopes : [refreshAccess.effectiveScopes[0]]).join(' ');

    db.tx(() => {
      const rot = db.run(
        'UPDATE mcp_tokens SET rotated_at = ?, last_used_at = ? WHERE id = ? AND rotated_at IS NULL AND revoked_at IS NULL',
        nowSql, nowSql, tok.id
      );
      if (!rot?.changes) throw new HttpError(400, 'refresh_token уже использован', 'INVALID_GRANT');
      db.run(
        "UPDATE mcp_tokens SET revoked_at = ? WHERE connection_id = ? AND token_type = 'access' AND revoked_at IS NULL",
        nowSql, tok.connection_id
      );
      db.run(
        `INSERT INTO mcp_tokens (
           connection_id, user_id, token_type, token_hash, token_prefix, token_family_id,
           scopes, resource, expires_at, created_at
         ) VALUES (?, ?, 'access', ?, ?, ?, ?, ?, ?, ?)`,
        tok.connection_id, tok.user_id, sha256Hex(newAccess), newAccess.slice(0, 14), tok.token_family_id,
        persistedScopes, tok.resource, accessExpSql, nowSql
      );
      db.run(
        `INSERT INTO mcp_tokens (
           connection_id, user_id, token_type, token_hash, token_prefix, token_family_id,
           scopes, resource, expires_at, created_at
         ) VALUES (?, ?, 'refresh', ?, ?, ?, ?, ?, ?, ?)`,
        tok.connection_id, tok.user_id, sha256Hex(newRefresh), newRefresh.slice(0, 14), tok.token_family_id,
        persistedScopes, tok.resource, refreshExpSql, nowSql
      );
      db.run(
        'UPDATE mcp_connections SET scopes = ?, expires_at = ?, updated_at = ? WHERE id = ?',
        persistedScopes, refreshExpSql, nowSql, tok.connection_id
      );
    });

    return {
      access_token: newAccess,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: newRefresh,
      scope: persistedScopes,
    };
  }

  throw new HttpError(400, 'Неподдерживаемый grant_type', 'UNSUPPORTED_GRANT_TYPE');
}

export function handleOAuthRevoke(db, body = {}, ip = '', userAgent = '') {
  const raw = String(body.token || '').trim();
  if (!raw) return { ok: true };
  const hash = sha256Hex(raw);
  const tok = db.get('SELECT id, connection_id, user_id FROM mcp_tokens WHERE token_hash = ?', hash);
  if (tok) {
    revokeMcpConnection(db, tok.connection_id, tok.user_id, 'oauth_revoke', ip, userAgent);
  }
  return { ok: true };
}

export function revokeMcpConnection(db, connectionId, actorId = null, reason = 'user_revoked', ip = '', userAgent = '') {
  const nowSql = utcNowSql();
  const conn = db.get('SELECT id, user_id, client_id, client_name FROM mcp_connections WHERE id = ?', connectionId);
  if (!conn) return false;
  db.tx(() => {
    db.run(
      'UPDATE mcp_connections SET revoked_at = COALESCE(revoked_at, ?), revoked_by = ?, revoked_reason = ?, updated_at = ? WHERE id = ?',
      nowSql, actorId || null, String(reason || 'revoked').slice(0, 120), nowSql, connectionId
    );
    db.run(
      'UPDATE mcp_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE connection_id = ?',
      nowSql, connectionId
    );
  });
  try {
    db.appendAuditLog({
      actorUserId: actorId || conn.user_id,
      actorRole: null,
      action: 'mcp.connection_revoked',
      targetType: 'mcp_connection',
      targetId: connectionId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { targetUserId: conn.user_id, clientId: conn.client_id, reason },
    });
  } catch { /* non-fatal */ }
  return true;
}

export function revokeAllUserMcpConnections(db, userId, reason = 'security_change', actorId = null, ip = '', userAgent = '') {
  try {
    const nowSql = utcNowSql();
    const res = db.run(
      `UPDATE mcp_connections
       SET revoked_at = ?, revoked_by = ?, revoked_reason = ?, updated_at = ?
       WHERE user_id = ? AND revoked_at IS NULL`,
      nowSql, actorId || userId, String(reason || 'security_change').slice(0, 120), nowSql, userId
    );
    db.run(
      'UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
      nowSql, userId
    );
    const count = Number(res?.changes || 0);
    if (count > 0) {
      db.appendAuditLog({
        actorUserId: actorId || userId,
        actorRole: null,
        action: 'mcp.user_connections_revoked_all',
        targetType: 'user',
        targetId: userId,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { revokedCount: count, reason },
      });
    }
    return count;
  } catch (err) {
    if (isMissingSchemaError(err)) return 0;
    return 0;
  }
}

/**
 * Distributed per-user rate limit across multiple Passenger workers (default 120 req/min).
 */
export function checkDistributedMcpRateLimit(db, bucketKey, maxPerMin = 120) {
  const windowMs = 60_000;
  const nowMs = Date.now();
  const windowStart = Math.floor(nowMs / windowMs) * windowMs;
  const nowSql = utcNowSql();
  const existing = db.get('SELECT window_start AS windowStart, request_count AS requestCount FROM mcp_rate_limits WHERE bucket_key = ?', bucketKey);
  if (!existing || Number(existing.windowStart) !== windowStart) {
    db.run(
      `INSERT INTO mcp_rate_limits (bucket_key, window_start, request_count, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET window_start = excluded.window_start, request_count = 1, updated_at = excluded.updated_at`,
      bucketKey, windowStart, nowSql
    );
    return { allowed: true, remaining: Math.max(0, maxPerMin - 1), retryAfterSec: 0 };
  }
  const nextCount = Number(existing.requestCount || 0) + 1;
  db.run(
    'UPDATE mcp_rate_limits SET request_count = ?, updated_at = ? WHERE bucket_key = ?',
    nextCount, nowSql, bucketKey
  );
  if (nextCount > maxPerMin) {
    const retryAfterSec = Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000));
    const err = new HttpError(429, `Превышен лимит запросов MCP (${maxPerMin}/мин). Повторите через ${retryAfterSec} сек.`, 'MCP_RATE_LIMIT');
    err.retryAfterSec = retryAfterSec;
    throw err;
  }
  return { allowed: true, remaining: Math.max(0, maxPerMin - nextCount), retryAfterSec: 0 };
}

/**
 * Authenticates an MCP Bearer token (opaque OAuth access token or personal MCP API token).
 * Strictly isolated from web cookies and normal JWT API tokens.
 */
export function authenticateMcpBearer(db, cfg, req) {
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith('Bearer ')) return null;
  const rawToken = auth.slice(7).trim();
  if (!rawToken.startsWith('stpm_mcpa_') && !rawToken.startsWith('stpm_mcpp_')) {
    return null;
  }
  const settings = getMcpSettings(db);
  if (!settings.enabled) {
    throw new HttpError(503, 'Интеграция MCP отключена администратором', 'MCP_DISABLED');
  }
  const hash = sha256Hex(rawToken);
  const row = db.get(
    `SELECT t.id AS tokenId, t.connection_id AS connectionId, t.token_type AS tokenType,
            t.scopes, t.resource, t.expires_at AS tokenExpiresAt, t.revoked_at AS tokenRevokedAt,
            c.client_id AS clientId, c.client_name AS clientName, c.is_verified_claude AS isVerifiedClaude,
            c.revoked_at AS connRevokedAt,
            u.id AS userId, u.name, u.title, u.email, u.access, u.active,
            u.mfa_enabled AS mfaEnabled, u.must_change_password AS mustChangePassword,
            u.permissions_json AS permissionsJson,
            COALESCE(u.account_status, 'active') AS accountStatus, u.deleted_at AS deletedAt
     FROM mcp_tokens t
     JOIN mcp_connections c ON c.id = t.connection_id
     JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ? AND t.token_type IN ('access', 'personal')`,
    hash
  );
  if (!row) return null;
  if (row.tokenRevokedAt || row.connRevokedAt) return null;
  if (parseSqlUtcMs(row.tokenExpiresAt) < Date.now()) return null;
  if (row.tokenType === 'personal' && !settings.personalTokensEnabled) {
    throw new HttpError(403, 'Персональные API-токены MCP отключены администратором', 'MCP_PERSONAL_TOKENS_DISABLED');
  }
  if (!row.active || !row.mfaEnabled || row.deletedAt || row.accountStatus !== 'active') return null;
  const bearerAccess = evaluateEmployeeMcpAccess(db, {
    id: row.userId,
    access: row.access,
    active: row.active,
    mfa_enabled: row.mfaEnabled,
    deleted_at: row.deletedAt,
    account_status: row.accountStatus,
  }, settings, { requireMfa: true });
  if (!bearerAccess.allowed) {
    throw new HttpError(403, 'Доступ MCP для вашей роли или аккаунта отключён', 'MCP_ROLE_FORBIDDEN');
  }

  // Audience / resource validation
  const expectedResource = resolveMcpResource(cfg, req).replace(/\/+$/, '');
  if (row.resource && String(row.resource).replace(/\/+$/, '') !== expectedResource) {
    return null;
  }

  // Enforce distributed 120 req/min rate limit per user
  checkDistributedMcpRateLimit(db, `mcp:u:${row.userId}`, settings.rateLimitPerMin);

  // Intersect granted scopes with currently permitted global & per-employee scopes
  const effectiveScopes = parseScopesString(row.scopes, bearerAccess.effectiveScopes);
  const nowSql = utcNowSql();
  try {
    db.run('UPDATE mcp_tokens SET last_used_at = ? WHERE id = ?', nowSql, row.tokenId);
    db.run(
      'UPDATE mcp_connections SET total_requests = total_requests + 1, last_request_at = ?, updated_at = ? WHERE id = ?',
      nowSql, nowSql, row.connectionId
    );
  } catch { /* non-fatal */ }

  return {
    tokenId: Number(row.tokenId),
    connectionId: Number(row.connectionId),
    tokenType: row.tokenType,
    clientId: row.clientId,
    clientName: row.clientName,
    isVerifiedClaude: Boolean(row.isVerifiedClaude),
    sourceLabel: row.isVerifiedClaude ? 'claude' : 'mcp',
    scopes: new Set(effectiveScopes),
    user: {
      id: Number(row.userId),
      name: row.name,
      title: row.title || '',
      email: row.email,
      access: row.access,
      mfaEnabled: Boolean(row.mfaEnabled),
      mustChangePassword: Boolean(row.mustChangePassword),
      permissions: resolveUserPermissions(row.access, row.permissionsJson || null),
    },
  };
}

export function createPersonalMcpToken(db, cfg, req, user, input = {}, ip = '', userAgent = '') {
  rejectUnknownFields(input || {}, ['label', 'scopes', 'expiresInDays', 'totpCode']);
  const settings = getMcpSettings(db);
  if (!settings.enabled || !settings.personalTokensEnabled) {
    throw new HttpError(403, 'Персональные API-токены MCP отключены администратором', 'MCP_PERSONAL_TOKENS_DISABLED');
  }
  const ptAccess = evaluateEmployeeMcpAccess(db, {
    id: user.id,
    access: user.access,
    active: 1,
    mfa_enabled: 1,
    account_status: 'active',
  }, settings, { requireMfa: false });
  if (!ptAccess.allowed) {
    throw new HttpError(403, 'Для вашего аккаунта или роли не разрешено создавать MCP токены');
  }
  const uRow = db.get('SELECT id, mfa_enabled, mfa_secret_enc, mfa_last_used_step FROM users WHERE id = ?', user.id);
  if (!uRow?.mfa_enabled || !uRow.mfa_secret_enc) {
    throw new HttpError(403, 'Для создания персонального токена MCP обязательна 2FA (TOTP)', 'MFA_REQUIRED');
  }
  const totpCode = String(input.totpCode || '').replace(/\s+/g, '');
  let secret = '';
  try {
    secret = decryptField(uRow.mfa_secret_enc, mfaSubkey(cfg), `user:${user.id}`);
  } catch {
    throw new HttpError(500, 'Локальная ошибка расшифровки настроек 2FA (проверьте ключ шифрования)', 'MFA_DECRYPT_ERROR');
  }
  const step = matchTotpStep(secret, totpCode);
  if (step === null || (uRow.mfa_last_used_step !== null && step <= Number(uRow.mfa_last_used_step))) {
    throw new HttpError(401, 'Неверный или уже использованный код 2FA (TOTP)', 'INVALID_TOTP');
  }
  db.run('UPDATE users SET mfa_last_used_step = ? WHERE id = ?', step, user.id);

  const label = str(input.label || 'Claude Code Token', 'Название токена', { required: true, max: 120 });
  const rawScopes = Array.isArray(input.scopes) ? input.scopes.join(' ') : String(input.scopes || 'pm.read');
  const scopes = parseScopesString(rawScopes, ptAccess.effectiveScopes);
  if (!scopes.length) throw new HttpError(400, 'Укажите хотя бы один допустимый scope');
  const days = Math.trunc(Number(input.expiresInDays || 30));
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    throw new HttpError(400, 'Срок действия токена должен быть от 1 до 90 дней');
  }

  const rawToken = `stpm_mcpp_${randomToken(36)}`;
  const resource = resolveMcpResource(cfg, req);
  const nowSql = utcNowSql();
  const expiresSql = utcShiftSql(days * 86_400_000);
  const familyId = randomUuid();

  let connectionId = 0;
  db.tx(() => {
    const connRes = db.run(
      `INSERT INTO mcp_connections (
         user_id, client_id, client_name, connection_type, label, scopes, resource,
         is_verified_claude, token_family_id, expires_at, created_at, updated_at
       ) VALUES (?, 'personal_token', ?, 'personal_token', ?, ?, ?, 0, ?, ?, ?, ?)`,
      user.id, label, label, scopes.join(' '), resource, familyId, expiresSql, nowSql, nowSql
    );
    connectionId = Number(connRes.lastInsertRowid);
    db.run(
      `INSERT INTO mcp_tokens (
         connection_id, user_id, token_type, token_hash, token_prefix, token_family_id,
         scopes, resource, expires_at, created_at
       ) VALUES (?, ?, 'personal', ?, ?, ?, ?, ?, ?, ?)`,
      connectionId, user.id, sha256Hex(rawToken), rawToken.slice(0, 14), familyId,
      scopes.join(' '), resource, expiresSql, nowSql
    );
  });

  db.appendAuditLog({
    actorUserId: user.id,
    actorRole: user.access,
    action: 'mcp.personal_token_created',
    targetType: 'mcp_connection',
    targetId: connectionId,
    status: 'success',
    ipAddress: ip,
    userAgent,
    details: { label, scopes, expiresInDays: days },
  });

  return {
    id: connectionId,
    label,
    scopes,
    expiresAt: expiresSql,
    tokenPrefix: rawToken.slice(0, 14),
    token: rawToken, // Displayed ONCE only!
  };
}

export function detectMcpClientFamily(clientName = '', label = '', isVerifiedClaude = false) {
  if (isVerifiedClaude) return 'claude';
  const hay = `${clientName || ''} ${label || ''}`.toLowerCase();
  if (/\b(gemini|antigravity|google\s*ai|code\s*assist)\b/.test(hay)) return 'gemini';
  if (/\bclaude\b/.test(hay)) return 'claude';
  return 'other';
}

export function listMcpConnections(db, { userId = null, includeRevoked = false } = {}) {
  try {
    const where = [];
    const args = [];
    if (userId) { where.push('c.user_id = ?'); args.push(userId); }
    if (!includeRevoked) where.push('c.revoked_at IS NULL');
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db.all(
      `SELECT c.id, c.user_id AS userId, u.name AS userName, u.email AS userEmail, u.access AS userRole,
              c.client_id AS clientId, c.client_name AS clientName, c.connection_type AS connectionType,
              c.label, c.scopes, c.resource, c.is_verified_claude AS isVerifiedClaude,
              c.total_requests AS totalRequests, c.last_request_at AS lastRequestAt,
              c.last_error AS lastError, c.expires_at AS expiresAt,
              c.revoked_at AS revokedAt, c.revoked_reason AS revokedReason,
              c.created_at AS createdAt
       FROM mcp_connections c
       JOIN users u ON u.id = c.user_id
       ${whereSql}
       ORDER BY c.revoked_at IS NOT NULL ASC, c.id DESC
       LIMIT 200`,
      ...args
    );
    return rows.map(r => {
      const isVerifiedClaude = Boolean(r.isVerifiedClaude);
      const clientName = r.clientName || r.label || 'MCP Client';
      const label = r.label || r.clientName || '';
      return {
        id: Number(r.id),
        userId: Number(r.userId),
        userName: r.userName || '',
        userEmail: r.userEmail || '',
        userRole: r.userRole || '',
        clientId: r.clientId,
        clientName,
        clientFamily: detectMcpClientFamily(clientName, label, isVerifiedClaude),
        connectionType: r.connectionType || 'oauth',
        label,
        scopes: parseScopesString(r.scopes, MCP_SCOPES),
        isVerifiedClaude,
        status: r.revokedAt ? 'revoked' : (r.expiresAt && parseSqlUtcMs(r.expiresAt) < Date.now() ? 'expired' : 'connected'),
        totalRequests: Number(r.totalRequests || 0),
        lastRequestAt: r.lastRequestAt || null,
        lastError: r.lastError || '',
        expiresAt: r.expiresAt || null,
        revokedAt: r.revokedAt || null,
        revokedReason: r.revokedReason || '',
        createdAt: r.createdAt || null,
      };
    });
  } catch (err) {
    if (isMissingSchemaError(err)) return [];
    throw err;
  }
}

export function getEmployeeMcpPolicy(db, userId) {
  try {
    const row = db.get(
      'SELECT enabled, policy_mode AS policyMode, allowed_scopes_json AS allowedScopesJson, updated_by AS updatedBy, updated_at AS updatedAt FROM mcp_employee_permissions WHERE user_id = ?',
      userId
    );
    if (!row) {
      return { exists: false, enabled: true, policyMode: 'inherit', allowedScopes: null, updatedBy: null, updatedAt: null, dbError: false };
    }
    let policyMode = MCP_POLICY_MODES.includes(row.policyMode) ? row.policyMode : (Number(row.enabled) === 1 ? 'allow' : 'deny');
    if (policyMode === 'inherit' && Number(row.enabled) === 0 && !row.policyMode) policyMode = 'deny';
    let allowedScopes = null;
    if (row.allowedScopesJson) {
      try {
        const parsed = JSON.parse(row.allowedScopesJson);
        if (Array.isArray(parsed)) {
          const clean = [...new Set(parsed.filter(s => MCP_SCOPES.includes(s)))];
          if (clean.length) allowedScopes = clean;
        }
      } catch { /* corrupt scopes JSON fails closed below if needed */ }
    }
    return {
      exists: true,
      enabled: policyMode !== 'deny',
      policyMode,
      allowedScopes,
      updatedBy: row.updatedBy ? Number(row.updatedBy) : null,
      updatedAt: row.updatedAt || null,
      dbError: false,
    };
  } catch (err) {
    // Fallback for pre-023 or legacy column layout; fail closed on DB error!
    try {
      const legacy = db.get('SELECT enabled FROM mcp_employee_permissions WHERE user_id = ?', userId);
      if (!legacy) return { exists: false, enabled: true, policyMode: 'inherit', allowedScopes: null, updatedBy: null, updatedAt: null, dbError: false };
      const isOn = Number(legacy.enabled) === 1;
      return { exists: true, enabled: isOn, policyMode: isOn ? 'allow' : 'deny', allowedScopes: null, updatedBy: null, updatedAt: null, dbError: false };
    } catch {
      return { exists: false, enabled: false, policyMode: 'deny', allowedScopes: [], updatedBy: null, updatedAt: null, dbError: true };
    }
  }
}

export function evaluateEmployeeMcpAccess(db, userRow, settingsInput = null, { requireMfa = false } = {}) {
  const settings = settingsInput || getMcpSettings(db);
  const policy = getEmployeeMcpPolicy(db, userRow?.id);
  const roleAllowed = Boolean(userRow?.access && settings.allowedRoles.includes(userRow.access));
  const effectiveScopes = policy.allowedScopes
    ? settings.allowedScopes.filter(s => policy.allowedScopes.includes(s))
    : [...settings.allowedScopes];

  const base = {
    policyMode: policy.policyMode,
    employeeEnabled: policy.enabled,
    roleAllowed,
    allowedScopes: policy.allowedScopes,
    effectiveScopes,
    mfaEnabled: Boolean(userRow?.mfa_enabled ?? userRow?.mfaEnabled),
  };

  if (policy.dbError) return { ...base, allowed: false, reason: 'db_error' };
  if (!settings.enabled) return { ...base, allowed: false, reason: 'mcp_globally_disabled' };
  if (!userRow || !userRow.active || userRow.deleted_at || (userRow.account_status && userRow.account_status !== 'active')) {
    return { ...base, allowed: false, reason: 'account_inactive' };
  }
  if (policy.policyMode === 'deny') return { ...base, allowed: false, reason: 'individual_access_denied' };
  if (policy.policyMode === 'inherit' && !roleAllowed) return { ...base, allowed: false, reason: 'role_not_permitted' };
  if (!effectiveScopes.length) return { ...base, allowed: false, reason: 'no_allowed_scopes' };
  if (requireMfa && !base.mfaEnabled) return { ...base, allowed: false, reason: 'mfa_required' };
  return { ...base, allowed: true, reason: 'ok' };
}

export function employeeMcpAllowed(db, userId) {
  const policy = getEmployeeMcpPolicy(db, userId);
  return !policy.dbError && policy.policyMode !== 'deny';
}

export function saveEmployeeMcpPermission(db, actor, userId, input, ip = '', userAgent = '') {
  if (actor?.access !== 'super_admin') throw new HttpError(403, 'Super Admin required');
  rejectUnknownFields(input || {}, ['enabled', 'policyMode', 'allowedScopes']);
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new HttpError(400, 'Invalid employee permission');
  const hasEnabled = input?.enabled !== undefined;
  const hasPolicyMode = input?.policyMode !== undefined;
  if (!hasEnabled && !hasPolicyMode && input?.allowedScopes === undefined) {
    throw new HttpError(400, 'Invalid employee permission');
  }
  if (hasEnabled && typeof input.enabled !== 'boolean') throw new HttpError(400, 'Invalid employee permission');
  if (hasPolicyMode && !MCP_POLICY_MODES.includes(input.policyMode)) throw new HttpError(400, 'Invalid policyMode');

  let nextScopesJson = undefined;
  if (input?.allowedScopes !== undefined) {
    if (input.allowedScopes === null) {
      nextScopesJson = null;
    } else if (!Array.isArray(input.allowedScopes) || !input.allowedScopes.length || input.allowedScopes.some(s => !MCP_SCOPES.includes(s))) {
      throw new HttpError(400, 'Invalid employee MCP scopes');
    } else {
      nextScopesJson = JSON.stringify([...new Set(input.allowedScopes)]);
    }
  }

  const targetUser = db.get("SELECT id, access, active, COALESCE(account_status, 'active') AS account_status, deleted_at FROM users WHERE id = ? AND deleted_at IS NULL", userId);
  if (!targetUser) throw new HttpError(404, 'Employee not found');

  const curPolicy = getEmployeeMcpPolicy(db, userId);
  const nextPolicyMode = hasPolicyMode
    ? input.policyMode
    : (hasEnabled ? (input.enabled ? 'allow' : 'deny') : curPolicy.policyMode);
  const nextEnabledBit = nextPolicyMode === 'deny' ? 0 : 1;
  const finalScopesJson = nextScopesJson !== undefined
    ? nextScopesJson
    : (curPolicy.allowedScopes ? JSON.stringify(curPolicy.allowedScopes) : null);

  const settings = getMcpSettings(db);
  const willBeDenied = nextPolicyMode === 'deny' || (nextPolicyMode === 'inherit' && !settings.allowedRoles.includes(targetUser.access));
  const nowSql = utcNowSql();

  db.tx(() => {
    db.run('INSERT OR IGNORE INTO mcp_employee_permissions (user_id, enabled, policy_mode) VALUES (?, 0, ?)', userId, 'inherit');
    db.run(
      'UPDATE mcp_employee_permissions SET enabled = ?, policy_mode = ?, allowed_scopes_json = ?, updated_by = ?, updated_at = ? WHERE user_id = ?',
      nextEnabledBit, nextPolicyMode, finalScopesJson, actor.id, nowSql, userId
    );
    if (willBeDenied) {
      db.run(
        "UPDATE mcp_connections SET revoked_at = ?, revoked_by = ?, revoked_reason = 'employee_permission_revoked', updated_at = ? WHERE user_id = ? AND revoked_at IS NULL",
        nowSql, actor.id, nowSql, userId
      );
      db.run('UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', nowSql, userId);
    }
    db.appendAuditLog({
      actorUserId: actor.id,
      actorRole: actor.access,
      action: 'mcp.employee_permission_updated',
      targetType: 'user',
      targetId: String(userId),
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        enabled: nextEnabledBit === 1,
        policyMode: nextPolicyMode,
        allowedScopes: finalScopesJson ? JSON.parse(finalScopesJson) : null,
        revokedExisting: willBeDenied,
      },
    });
  });

  return {
    userId,
    enabled: nextEnabledBit === 1,
    policyMode: nextPolicyMode,
    allowedScopes: finalScopesJson ? JSON.parse(finalScopesJson) : null,
  };
}
