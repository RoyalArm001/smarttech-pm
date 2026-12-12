import { parseCookies } from './auth.mjs';
import { randomToken, sha256Hex } from './crypto.mjs';
import { canAccessDocument, canDeleteDocument, canUploadDocument } from './files.mjs';
import { getRequestHost, isHttpsRequest, RAW_RESPONSE } from './http.mjs';
import {
  assertGoogleConfigured,
  assertValidGoogleFileId,
  buildGoogleAuthUrl,
  createPkcePair,
  downloadGoogleFile,
  ensureFreshGoogleConnection,
  exchangeGoogleCode,
  fetchGoogleUserInfo,
  getGoogleFileMetadata,
  getPublicAdminGoogleConfig,
  hydrateCentralGoogleConfig,
  listGoogleFiles,
  listGoogleSharedDrives,
  revokeGoogleToken,
  sanitizeGoogleWebUrl,
  saveCentralGoogleConfig,
} from './integrations-google.mjs';
import {
  sanitizeContentDispositionFilename,
  SingleFlight,
  TtlLruCache,
  UserRateLimiter,
  validateIntegrationUrl,
} from './integrations-net.mjs';
import {
  createNextcloudScopedShare,
  createTalkRoom,
  fetchNextcloudProfileAndCapabilities,
  fetchTalkMessages,
  listNextcloudFiles,
  listTalkRooms,
  markTalkRead,
  normalizeNextcloudPath,
  openNextcloudFileStream,
  pollNextcloudLoginFlow,
  revokeNextcloudAppPassword,
  searchNextcloudFiles,
  sendTalkMessage,
  startNextcloudLoginFlow,
  statNextcloudFile,
} from './integrations-nextcloud.mjs';
import {
  consumeGoogleFlowByBindCookie,
  createFlowState,
  deleteFlowState,
  deleteIntegration,
  findConnectedNextcloudAccountsForUsers,
  findLocalUsersByNextcloudAccount,
  getIntegrationWithSecrets,
  listPublicIntegrations,
  readFlowState,
  updateIntegrationStatus,
  upsertIntegration,
} from './integrations-store.mjs';
import {
  canAccessProject,
  canEditProject,
  canEditTask,
  canViewTask,
  hasPermission,
  isAdminOrAbove,
  isMissingSchemaError,
} from './rbac.mjs';
import { handleStreamingUpload } from './storage.mjs';
import { HttpError, rejectUnknownFields, str } from './validation.mjs';

function wrapSchemaGuard(fn) {
  return async ctx => {
    try {
      return await fn(ctx);
    } catch (err) {
      if (isMissingSchemaError(err)) {
        throw new HttpError(503, 'Таблицы подключений интеграций ещё не инициализированы. Выполните миграцию БД (011).', 'SCHEMA_UPGRADE_REQUIRED');
      }
      throw err;
    }
  };
}

function sanitizeReturnView(raw) {
  const clean = String(raw || '').trim().replace(/^#/, '');
  if (!clean || clean.length > 80) return 'settings/integrations';
  return /^[a-z0-9/_-]+$/i.test(clean) ? clean : 'settings/integrations';
}

function integrationRedirectLocation(params, hash = 'settings/integrations') {
  const qs = new URLSearchParams(params).toString();
  return `/?${qs}#${sanitizeReturnView(hash)}`;
}

function pipeUpstreamStream(res, up, { inline = false, cacheControl = 'no-store' } = {}) {
  const dispType = inline ? 'inline' : 'attachment';
  const headers = {
    'Content-Type': up.contentType || 'application/octet-stream',
    'Content-Disposition': `${dispType}; ${sanitizeContentDispositionFilename(up.fileName)}`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': cacheControl,
  };
  if (up.contentLength && /^\d+$/.test(String(up.contentLength))) {
    headers['Content-Length'] = String(up.contentLength);
  }
  res.writeHead(200, headers);
  const cleanup = () => up.destroy();
  res.once('close', () => {
    if (!res.writableFinished) cleanup();
  });
  up.stream.once('error', () => {
    cleanup();
    if (!res.writableEnded) {
      try { res.destroy(); } catch { /* ignore */ }
    }
  });
  if (up.maxStreamBytes) {
    let seen = 0;
    up.stream.on('data', chunk => {
      seen += chunk.length;
      if (seen > up.maxStreamBytes) {
        cleanup();
        if (!res.writableEnded) {
          try { res.destroy(); } catch { /* ignore */ }
        }
      }
    });
  }
  up.stream.pipe(res);
  return RAW_RESPONSE;
}

function makeReferenceId(userId, scopeKey, clientRef) {
  const clean = String(clientRef || '').trim();
  if (!clean) return '';
  return sha256Hex(`st-talk-ref:${userId}:${scopeKey}:${clean}`).slice(0, 48);
}

/**
 * Registers per-employee account connection endpoints (Nextcloud & read-only Google Drive),
 * Nextcloud Files WebDAV proxy endpoints, read-only Google Drive metadata/browse endpoints,
 * and exclusive Nextcloud Talk chat endpoints (SmartTech PM stores zero chat messages or cursors in SQL).
 */
export function registerIntegrationRoutes(rawRoute, { db, workDb, cfg }) {
  const route = (method, pattern, opts, handler) => rawRoute(method, pattern, opts, wrapSchemaGuard(handler));

  // Minimal bounded in-memory caches (no database tables for chat state or remote files)
  const metaCache = new TtlLruCache(96, 10_000);
  const roomsCache = new TtlLruCache(64, 5_000);
  const talkPageCache = new TtlLruCache(64, 4_000);
  const notifiedIdCache = new TtlLruCache(256, 6 * 3600_000);
  const sentRefCache = new TtlLruCache(500, 5 * 60_000);
  const singleFlight = new SingleFlight();

  // Per-user rate limiters protecting both cPanel workers and upstream API quotas
  const authLimiter = new UserRateLimiter(15 * 60_000, 30);
  const pollFlowLimiter = new UserRateLimiter(60_000, 40);
  const filesLimiter = new UserRateLimiter(60_000, 60);
  const talkRoomsLimiter = new UserRateLimiter(60_000, 40);
  const talkSyncLimiter = new UserRateLimiter(60_000, 90);
  const talkSendLimiter = new UserRateLimiter(60_000, 45);

  function clearUserCaches(userId) {
    const prefix = `u:${userId}:`;
    metaCache.deletePrefix(prefix);
    roomsCache.deletePrefix(prefix);
    talkPageCache.deletePrefix(prefix);
    notifiedIdCache.deletePrefix(prefix);
    sentRefCache.deletePrefix(prefix);
  }

  function requireNextcloudConn(userId, { requireTalk = false } = {}) {
    const conn = getIntegrationWithSecrets(db, cfg, userId, 'nextcloud');
    if (!conn || !conn.accessSecret) {
      throw new HttpError(409, 'Подключите личный аккаунт Nextcloud в Настройках → Интеграции', 'INTEGRATION_NOT_CONNECTED');
    }
    if (conn.status === 'needs_reauth') {
      throw new HttpError(401, 'Требуется повторная авторизация Nextcloud в Настройках → Интеграции', 'INTEGRATION_REAUTH_REQUIRED');
    }
    if (requireTalk && conn.capabilities?.talkInstalled === false) {
      throw new HttpError(501, 'На подключённом сервере Nextcloud приложение Talk не установлено', 'TALK_NOT_SUPPORTED');
    }
    return conn;
  }

  async function withNextcloudGuard(userId, fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError && err.code === 'INTEGRATION_REAUTH_REQUIRED') {
        try { updateIntegrationStatus(db, userId, 'nextcloud', 'needs_reauth', err.message); } catch { /* ignore */ }
      }
      throw err;
    }
  }

  let lastCentralGoogleSyncAt = 0;
  function syncCentralGoogleConfig(force = false) {
    const now = Date.now();
    if (!force && cfg.integrations.google.configured && now - lastCentralGoogleSyncAt < 10_000) return;
    lastCentralGoogleSyncAt = now;
    hydrateCentralGoogleConfig(db, cfg);
  }

  async function withGoogleCall(userId, fn) {
    syncCentralGoogleConfig();
    let conn = await ensureFreshGoogleConnection(db, cfg, userId, singleFlight);
    try {
      return await fn(conn);
    } catch (err) {
      if (err instanceof HttpError && err.code === 'INTEGRATION_REAUTH_REQUIRED' && conn.refreshSecret) {
        conn = await ensureFreshGoogleConnection(db, cfg, userId, singleFlight, { forceRefresh: true });
        return await fn(conn);
      }
      if (err instanceof HttpError && err.code === 'INTEGRATION_REAUTH_REQUIRED') {
        try { updateIntegrationStatus(db, userId, 'google_drive', 'needs_reauth', err.message); } catch { /* ignore */ }
      }
      throw err;
    }
  }

  function resolveGoogleRedirectUri(req) {
    if (cfg.integrations.google.redirectUri) return cfg.integrations.google.redirectUri;
    if (cfg.isProduction) {
      throw new HttpError(503, 'Не задан APP_URL или GOOGLE_REDIRECT_URI для Google OAuth', 'INTEGRATION_NOT_CONFIGURED');
    }
    const proto = isHttpsRequest(cfg, req) ? 'https' : 'http';
    const host = getRequestHost(cfg, req);
    if (!host) throw new HttpError(400, 'Не удалось определить адрес callback для Google OAuth');
    return `${proto}://${host}/api/v1/integrations/google/callback`;
  }

  function audit(user, action, targetType, targetId, status, ip, userAgent, details = null) {
    db.appendAuditLog({
      actorUserId: user?.id ?? null,
      actorRole: user?.access ?? null,
      action,
      targetType,
      targetId,
      status,
      ipAddress: ip,
      userAgent,
      details,
    });
  }

  function decorateTalkMessagesWithLocalUsers(baseUrl, messages) {
    if (!messages.length) return messages;
    const actorIds = messages.filter(m => m.senderActorType === 'users').map(m => m.senderActorId);
    const localMap = findLocalUsersByNextcloudAccount(db, baseUrl, actorIds);
    return messages.map(m => {
      const local = m.senderActorType === 'users' ? localMap.get(m.senderActorId) : null;
      return local ? { ...m, localUserId: local.id } : m;
    });
  }

  async function fetchCachedTalkRooms(userId, conn, { force = false } = {}) {
    const cacheKey = `u:${userId}:rooms:${conn.baseUrl}`;
    const cached = roomsCache.get(cacheKey);
    if (!force && cached) return cached.rooms;
    return singleFlight.run(cacheKey, async () => {
      const res = await withNextcloudGuard(userId, () => listTalkRooms(conn, cfg, { etag: cached?.etag || '' }));
      if (res.notModified && cached) {
        roomsCache.set(cacheKey, cached);
        return cached.rooms;
      }
      roomsCache.set(cacheKey, { rooms: res.rooms, etag: res.etag || '' });
      return res.rooms;
    });
  }

  /* ==================== 1. Employee Account Connections ==================== */

  function resolveNextcloudBaseUrl(rawInput) {
    const nc = cfg.integrations.nextcloud;
    if (nc.lockBaseUrl && nc.defaultBaseUrl) {
      if (rawInput !== undefined && String(rawInput).trim() !== '') {
        let parsed;
        try {
          parsed = validateIntegrationUrl(rawInput, cfg, { allowedHosts: null, asBaseUrl: true });
        } catch {
          throw new HttpError(403, 'Адрес сервера Nextcloud зафиксирован администратором', 'NEXTCLOUD_URL_LOCKED');
        }
        if (parsed.normalized !== nc.defaultBaseUrl) {
          throw new HttpError(403, 'Адрес сервера Nextcloud зафиксирован администратором', 'NEXTCLOUD_URL_LOCKED');
        }
      }
      return nc.defaultBaseUrl;
    }
    return str(rawInput || nc.defaultBaseUrl, 'Адрес Nextcloud', { required: true, max: 300 });
  }

  route('GET', '/api/integrations', {}, ({ user }) => {
    syncCentralGoogleConfig();
    const map = listPublicIntegrations(db, user.id);
    const nc = cfg.integrations.nextcloud;
    const g = cfg.integrations.google;
    return {
      nextcloud: map.nextcloud || { provider: 'nextcloud', connected: false, status: 'disconnected' },
      googleDrive: map.google_drive || { provider: 'google_drive', connected: false, status: 'disconnected' },
      config: {
        nextcloudDefaultBaseUrl: nc.defaultBaseUrl,
        nextcloudLockedUrl: Boolean(nc.lockBaseUrl && nc.defaultBaseUrl),
        nextcloudLockedLogin: Boolean(nc.lockLoginName),
        nextcloudLoginName: String(user.email || '').trim().toLowerCase(),
        nextcloudAllowedHosts: [...nc.allowedHosts],
        nextcloudAllowAppPassword: false,
        googleConfigured: g.configured,
        googlePickerEnabled: g.pickerEnabled,
        googleClientId: g.configured ? g.clientId : '',
        googleAppId: g.pickerEnabled ? g.appId : '',
        googleScopes: g.scopes,
        googleReadOnly: true,
      },
    };
  });

  /* ---- Central Google OAuth & Picker Config (Super Admin only, configured once for entire system) ---- */

  route('GET', '/api/admin/integrations/google/config', { roles: ['super_admin'] }, ({ req }) => {
    let fallbackUri = '';
    try {
      const proto = isHttpsRequest(cfg, req) ? 'https' : 'http';
      const host = getRequestHost(cfg, req);
      if (host) fallbackUri = `${proto}://${host}/api/v1/integrations/google/callback`;
    } catch { /* ignore */ }
    return getPublicAdminGoogleConfig(db, cfg, fallbackUri);
  });

  route('PUT', '/api/admin/integrations/google/config', { roles: ['super_admin'], maxBodyBytes: 16 * 1024 }, ({ req, user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['clientId', 'clientSecret', 'clearClientSecret', 'apiKey', 'appId', 'redirectUri']);
    let fallbackUri = '';
    try {
      const proto = isHttpsRequest(cfg, req) ? 'https' : 'http';
      const host = getRequestHost(cfg, req);
      if (host) fallbackUri = `${proto}://${host}/api/v1/integrations/google/callback`;
    } catch { /* ignore */ }
    const saved = saveCentralGoogleConfig(db, cfg, body || {}, fallbackUri);
    lastCentralGoogleSyncAt = Date.now();
    audit(user, 'system.google_oauth_config_updated', 'integration', 'google_drive', 'success', ip, userAgent, {
      configured: saved.configured,
      pickerEnabled: saved.pickerEnabled,
      source: saved.source,
      envSynced: Boolean(saved.envSynced),
    });
    return saved;
  });

  route('POST', '/api/integrations/nextcloud/login/start', { maxBodyBytes: 8 * 1024 }, async ({ user, body, ip, userAgent }) => {
    authLimiter.check(`nc-auth:${user.id}`);
    rejectUnknownFields(body, ['baseUrl']);
    const rawUrl = resolveNextcloudBaseUrl(body.baseUrl);
    const started = await startNextcloudLoginFlow(rawUrl, cfg);
    const state = createFlowState(db, cfg, {
      userId: user.id,
      provider: 'nextcloud',
      baseUrl: started.baseUrl,
      payload: { pollEndpoint: started.pollEndpoint, pollToken: started.pollToken },
      ttlMs: 20 * 60_000,
    });
    audit(user, 'integration.nextcloud_login_start', 'integration', 'nextcloud', 'success', ip, userAgent, { baseUrl: started.baseUrl });
    return {
      flowId: state.token,
      baseUrl: started.baseUrl,
      loginUrl: started.loginUrl,
      expiresAt: state.expiresAt,
    };
  });

  route('POST', '/api/integrations/nextcloud/login/poll', { maxBodyBytes: 8 * 1024 }, async ({ user, body, ip, userAgent }) => {
    pollFlowLimiter.check(`nc-poll:${user.id}`);
    rejectUnknownFields(body, ['flowId']);
    const flowId = str(body.flowId, 'flowId', { required: true, min: 16, max: 200 });
    const state = readFlowState(db, cfg, { token: flowId, userId: user.id, provider: 'nextcloud', consume: false });
    if (!state) {
      throw new HttpError(404, 'Сессия подключения Nextcloud истекла. Начните вход заново.', 'FLOW_EXPIRED');
    }
    const polled = await pollNextcloudLoginFlow({
      baseUrl: state.baseUrl,
      pollEndpoint: state.payload.pollEndpoint,
      pollToken: state.payload.pollToken,
    }, cfg);
    if (polled.pending) return { status: 'pending' };
    readFlowState(db, cfg, { token: flowId, userId: user.id, provider: 'nextcloud', consume: true });
    const profile = await fetchNextcloudProfileAndCapabilities({
      baseUrl: polled.baseUrl,
      loginName: polled.loginName,
      appPassword: polled.appPassword,
    }, cfg);
    if (cfg.integrations.nextcloud.lockLoginName) {
      const pmLogin = String(user.email || '').trim().toLowerCase();
      const matched = [profile.loginName, profile.accountId, profile.accountEmail]
        .map(v => String(v || '').trim().toLowerCase())
        .filter(Boolean)
        .includes(pmLogin);
      if (!matched) {
        await revokeNextcloudAppPassword(
          { baseUrl: profile.baseUrl, loginName: profile.loginName, accessSecret: polled.appPassword },
          cfg
        );
        throw new HttpError(
          403,
          'Аккаунт Nextcloud должен совпадать с вашим логином Smart Tech PM',
          'NEXTCLOUD_LOGIN_MISMATCH'
        );
      }
    }
    const saved = upsertIntegration(db, cfg, {
      userId: user.id,
      provider: 'nextcloud',
      baseUrl: profile.baseUrl,
      authType: 'login_flow_v2',
      accountId: profile.accountId,
      loginName: profile.loginName,
      accountEmail: profile.accountEmail,
      accountName: profile.accountName,
      accessSecret: polled.appPassword,
      capabilities: profile.capabilities,
      status: 'connected',
    });
    clearUserCaches(user.id);
    audit(user, 'integration.connected', 'integration', 'nextcloud', 'success', ip, userAgent, {
      baseUrl: profile.baseUrl,
      authType: 'login_flow_v2',
      talkInstalled: profile.capabilities.talkInstalled,
    });
    return { status: 'connected', integration: saved };
  });

  route('POST', '/api/integrations/nextcloud/login/cancel', { maxBodyBytes: 4 * 1024 }, ({ user, body }) => {
    rejectUnknownFields(body, ['flowId']);
    const flowId = str(body.flowId, 'flowId', { required: false, max: 200 });
    if (flowId) deleteFlowState(db, flowId, user.id, 'nextcloud');
    return { ok: true };
  });

  route('POST', '/api/integrations/nextcloud/test', {}, async ({ user }) => {
    authLimiter.check(`nc-test:${user.id}`);
    const conn = getIntegrationWithSecrets(db, cfg, user.id, 'nextcloud');
    if (!conn || !conn.accessSecret) {
      throw new HttpError(409, 'Nextcloud не подключён', 'INTEGRATION_NOT_CONNECTED');
    }
    try {
      const profile = await fetchNextcloudProfileAndCapabilities({
        baseUrl: conn.baseUrl,
        loginName: conn.loginName,
        appPassword: conn.accessSecret,
      }, cfg);
      updateIntegrationStatus(db, user.id, 'nextcloud', 'connected', '', profile.capabilities);
      clearUserCaches(user.id);
      return { ok: true, integration: listPublicIntegrations(db, user.id).nextcloud };
    } catch (err) {
      const nextStatus = err instanceof HttpError && err.code === 'INTEGRATION_REAUTH_REQUIRED' ? 'needs_reauth' : 'error';
      updateIntegrationStatus(db, user.id, 'nextcloud', nextStatus, err.message);
      throw err;
    }
  });

  route('DELETE', '/api/integrations/nextcloud', {}, async ({ user, ip, userAgent }) => {
    const conn = getIntegrationWithSecrets(db, cfg, user.id, 'nextcloud');
    if (conn) await revokeNextcloudAppPassword(conn, cfg);
    deleteIntegration(db, user.id, 'nextcloud');
    clearUserCaches(user.id);
    audit(user, 'integration.disconnected', 'integration', 'nextcloud', 'success', ip, userAgent);
    return { ok: true };
  });

  /* ---- Google Drive OAuth 2.0 (Authorization Code + PKCE S256, Read-Only) ---- */

  const GOOGLE_BIND_COOKIE = 'st_gauth';
  const buildGoogleBindCookie = (val, maxAgeSec) => {
    const sec = cfg.cookieSecure ? '; Secure' : '';
    return `${GOOGLE_BIND_COOKIE}=${val}; Path=/api/v1/integrations/google/callback; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${sec}`;
  };

  route('POST', '/api/integrations/google/start', { maxBodyBytes: 8 * 1024 }, ({ req, res, user, body, ip, userAgent }) => {
    authLimiter.check(`g-auth:${user.id}`);
    syncCentralGoogleConfig();
    assertGoogleConfigured(cfg);
    rejectUnknownFields(body || {}, ['returnView', 'popup']);
    const returnView = sanitizeReturnView(body?.returnView);
    const popup = Boolean(body?.popup);
    const redirectUri = resolveGoogleRedirectUri(req);
    const { codeVerifier, codeChallenge } = createPkcePair();
    const bindToken = randomToken(24);
    const state = createFlowState(db, cfg, {
      userId: user.id,
      provider: 'google_drive',
      redirectUri,
      payload: { codeVerifier, bindHash: sha256Hex(bindToken), returnView, popup },
      ttlMs: 10 * 60_000,
    });
    res.setHeader('Set-Cookie', buildGoogleBindCookie(bindToken, 600));
    const authUrl = buildGoogleAuthUrl(cfg, { state: state.token, codeChallenge, redirectUri });
    audit(user, 'integration.google_oauth_start', 'integration', 'google_drive', 'success', ip, userAgent);
    return { authUrl, expiresAt: state.expiresAt };
  });

  route('GET', '/api/integrations/google/callback', { public: true }, async ({ req, res, url, auth, ip, userAgent }) => {
    syncCentralGoogleConfig();
    let returnView = 'settings/integrations';
    let isPopup = false;
    const finish = (status, reason = '') => {
      const qParams = { integration: 'google_drive', status };
      if (reason) qParams.reason = reason;
      if (isPopup) qParams.popup = '1';
      const location = integrationRedirectLocation(qParams, returnView);
      res.writeHead(302, {
        Location: location,
        'Set-Cookie': buildGoogleBindCookie('', 0),
        'Cache-Control': 'no-store',
        'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      });
      res.end();
      return RAW_RESPONSE;
    };
    const oauthErr = url.searchParams.get('error');
    const stateToken = url.searchParams.get('state') || '';
    const code = url.searchParams.get('code') || '';
    const cookies = parseCookies(req.headers.cookie);
    const bindToken = cookies[GOOGLE_BIND_COOKIE] || '';
    if (auth?.restricted) return finish('error', 'auth_required');
    if (oauthErr) {
      let deniedFlow = null;
      if (auth?.user) deniedFlow = readFlowState(db, cfg, { token: stateToken, userId: auth.user.id, provider: 'google_drive', consume: true });
      else if (bindToken) deniedFlow = consumeGoogleFlowByBindCookie(db, cfg, { token: stateToken, bindToken });
      if (deniedFlow?.payload?.returnView) returnView = sanitizeReturnView(deniedFlow.payload.returnView);
      if (deniedFlow?.payload?.popup) isPopup = true;
      audit(auth?.user || null, 'integration.google_oauth_denied', 'integration', 'google_drive', 'denied', ip, userAgent, { error: oauthErr.slice(0, 80) });
      return finish('error', 'denied');
    }
    if (!code || !stateToken) return finish('error', 'invalid_callback');

    let flow = null;
    let targetUser = auth?.user || null;
    if (targetUser) {
      // Authenticated session present: strictly enforce same-user ownership of the state token.
      flow = readFlowState(db, cfg, { token: stateToken, userId: targetUser.id, provider: 'google_drive', consume: true });
    } else if (bindToken) {
      // Top-level cross-site Google redirect may withhold SameSite=Strict `sid`; verify short-lived HttpOnly SameSite=Lax bind cookie.
      flow = consumeGoogleFlowByBindCookie(db, cfg, { token: stateToken, bindToken });
      if (flow) {
        const u = db.get("SELECT id, access, active, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?", flow.userId);
        if (!u || !u.active || u.deleted_at || u.account_status !== 'active') flow = null;
        else targetUser = u;
      }
    } else {
      return finish('error', 'auth_required');
    }

    if (!flow || !targetUser) {
      audit(targetUser, 'integration.google_oauth_state_invalid', 'integration', 'google_drive', 'denied', ip, userAgent);
      return finish('error', 'invalid_state');
    }
    if (flow.payload?.returnView) returnView = sanitizeReturnView(flow.payload.returnView);
    if (flow.payload?.popup) isPopup = true;
    try {
      const exchanged = await exchangeGoogleCode(cfg, {
        code,
        codeVerifier: flow.payload.codeVerifier,
        redirectUri: flow.redirectUri,
      });
      const profile = await fetchGoogleUserInfo(exchanged.accessToken, cfg);
      const scopes = exchanged.scopes.length ? exchanged.scopes : cfg.integrations.google.scopes;
      upsertIntegration(db, cfg, {
        userId: targetUser.id,
        provider: 'google_drive',
        baseUrl: cfg.integrations.google.apiBaseUrl,
        authType: 'oauth2',
        accountId: profile.accountId,
        accountEmail: profile.accountEmail,
        accountName: profile.accountName,
        accessSecret: exchanged.accessToken,
        refreshSecret: exchanged.refreshToken,
        preserveRefreshIfEmpty: true,
        tokenExpiresAt: exchanged.tokenExpiresAt,
        scopes,
        capabilities: {
          pickerEnabled: cfg.integrations.google.pickerEnabled,
          readOnly: true,
        },
        status: 'connected',
      });
      clearUserCaches(targetUser.id);
      audit(targetUser, 'integration.connected', 'integration', 'google_drive', 'success', ip, userAgent, {
        accountEmail: profile.accountEmail,
      });
      return finish('connected');
    } catch {
      audit(targetUser, 'integration.google_oauth_failed', 'integration', 'google_drive', 'failure', ip, userAgent);
      return finish('error', 'exchange_failed');
    }
  });

  route('POST', '/api/integrations/google/picker-token', {}, async ({ user }) => {
    filesLimiter.check(`g-picker:${user.id}`);
    syncCentralGoogleConfig();
    const conn = await ensureFreshGoogleConnection(db, cfg, user.id, singleFlight);
    const g = cfg.integrations.google;
    return {
      accessToken: conn.accessSecret,
      expiresAt: conn.tokenExpiresAt,
      pickerEnabled: g.pickerEnabled,
      apiKey: g.pickerEnabled ? g.apiKey : '',
      appId: g.pickerEnabled ? g.appId : '',
      clientId: g.clientId,
      scopes: conn.scopes,
    };
  });

  route('POST', '/api/integrations/google/test', {}, async ({ user }) => {
    authLimiter.check(`g-test:${user.id}`);
    try {
      const profile = await withGoogleCall(user.id, conn => fetchGoogleUserInfo(conn.accessSecret, cfg));
      updateIntegrationStatus(db, user.id, 'google_drive', 'connected', '');
      return { ok: true, profile, integration: listPublicIntegrations(db, user.id).google_drive };
    } catch (err) {
      const nextStatus = err instanceof HttpError && err.code === 'INTEGRATION_REAUTH_REQUIRED' ? 'needs_reauth' : 'error';
      updateIntegrationStatus(db, user.id, 'google_drive', nextStatus, err.message);
      throw err;
    }
  });

  route('DELETE', '/api/integrations/google', {}, async ({ user, ip, userAgent }) => {
    const conn = getIntegrationWithSecrets(db, cfg, user.id, 'google_drive');
    if (conn) await revokeGoogleToken(conn, cfg);
    deleteIntegration(db, user.id, 'google_drive');
    clearUserCaches(user.id);
    audit(user, 'integration.disconnected', 'integration', 'google_drive', 'success', ip, userAgent);
    return { ok: true };
  });

  /* ==================== 2. Nextcloud Files & Read-Only Google Drive ==================== */

  route('GET', '/api/integrations/nextcloud/files', {}, async ({ user, url }) => {
    filesLimiter.check(`nc-files:${user.id}`);
    const conn = requireNextcloudConn(user.id);
    const normPath = normalizeNextcloudPath(url.searchParams.get('path') || '/');
    const query = str(url.searchParams.get('q') || '', 'Поиск', { max: 120 });
    const force = url.searchParams.get('force') === '1';
    const cacheKey = `u:${user.id}:nc-files:${conn.baseUrl}:${normPath}:${query}`;
    if (!force) {
      const hit = metaCache.get(cacheKey);
      if (hit) return hit;
    }
    const result = await singleFlight.run(cacheKey, () =>
      withNextcloudGuard(user.id, () =>
        query
          ? searchNextcloudFiles(conn, cfg, { query, folderPath: normPath })
          : listNextcloudFiles(conn, cfg, normPath).then(r => ({ ...r, searchMode: 'browse' }))
      )
    );
    return metaCache.set(cacheKey, { ...result, baseUrl: conn.baseUrl });
  });

  route('GET', '/api/integrations/nextcloud/files/content', {}, async ({ res, user, url, ip, userAgent }) => {
    filesLimiter.check(`nc-file-dl:${user.id}`);
    const conn = requireNextcloudConn(user.id);
    const filePath = normalizeNextcloudPath(url.searchParams.get('path') || '');
    const mode = url.searchParams.get('mode') === 'preview' ? 'preview' : 'download';
    const fileId = str(url.searchParams.get('fileId') || '', 'fileId', { max: 80 });
    const up = await withNextcloudGuard(user.id, () => openNextcloudFileStream(conn, cfg, { filePath, mode, fileId }));
    audit(user, `integration.nextcloud_file_${mode}`, 'nextcloud_file', filePath, 'success', ip, userAgent);
    return pipeUpstreamStream(res, up, { inline: up.inline, cacheControl: up.inline ? 'private, max-age=60' : 'no-store' });
  });

  route('GET', '/api/integrations/google/drives', {}, async ({ user, url }) => {
    filesLimiter.check(`g-drives:${user.id}`);
    const pageToken = str(url.searchParams.get('pageToken') || '', 'pageToken', { max: 500 });
    const pageSize = Number(url.searchParams.get('pageSize') || 50);
    const force = url.searchParams.get('force') === '1';
    const cacheKey = `u:${user.id}:g-drives:${pageToken}:${pageSize}`;
    if (!force) {
      const hit = metaCache.get(cacheKey);
      if (hit) return hit;
    }
    const result = await singleFlight.run(cacheKey, () =>
      withGoogleCall(user.id, conn => listGoogleSharedDrives(conn.accessSecret, cfg, { pageToken, pageSize }))
    );
    return metaCache.set(cacheKey, result);
  });

  route('GET', '/api/integrations/google/files', {}, async ({ user, url }) => {
    filesLimiter.check(`g-files:${user.id}`);
    const query = str(url.searchParams.get('q') || '', 'Поиск', { max: 120 });
    const folderId = str(url.searchParams.get('folderId') || '', 'folderId', { max: 200 });
    const driveMode = str(url.searchParams.get('driveMode') || 'my_drive', 'driveMode', { max: 32 });
    const driveId = str(url.searchParams.get('driveId') || '', 'driveId', { max: 200 });
    const pageToken = str(url.searchParams.get('pageToken') || '', 'pageToken', { max: 500 });
    const pageSize = Number(url.searchParams.get('pageSize') || 25);
    const force = url.searchParams.get('force') === '1';
    const cacheKey = `u:${user.id}:g-files:${driveMode}:${driveId}:${folderId}:${query}:${pageToken}:${pageSize}`;
    if (!force) {
      const hit = metaCache.get(cacheKey);
      if (hit) return hit;
    }
    const result = await singleFlight.run(cacheKey, () =>
      withGoogleCall(user.id, conn => listGoogleFiles(conn.accessSecret, cfg, {
        query,
        folderId,
        driveMode,
        driveId,
        pageToken,
        pageSize,
      }))
    );
    return metaCache.set(cacheKey, result);
  });

  route('GET', '/api/integrations/google/files/:id', {}, async ({ user, params }) => {
    filesLimiter.check(`g-meta:${user.id}`);
    const fileId = assertValidGoogleFileId(params.id);
    const file = await withGoogleCall(user.id, conn => getGoogleFileMetadata(conn.accessSecret, cfg, fileId));
    return { file };
  });

  /* ---- Google Drive Reference-Only Attachments (Tasks, Projects, Comments, Documents) ---- */

  const VALID_ATTACHMENT_TARGETS = new Set(['task', 'project', 'comment', 'document']);
  const VALID_DOC_SCOPES = new Set(['company', 'employee_self', 'employee_hr', 'project', 'task']);

  function parseOptionalPositiveId(raw, label) {
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Некорректный идентификатор (${label})`);
    return n;
  }

  function loadTaskForAttachmentRbac(taskId) {
    const t = workDb.get(
      `SELECT id, project_id AS projectId, assignee_id AS assigneeId, created_by AS createdBy,
              manager_id AS managerId, director_id AS directorId
       FROM tasks WHERE id = ?`,
      taskId
    );
    if (!t) return null;
    const members = workDb.all('SELECT user_id AS userId, role FROM task_members WHERE task_id = ?', taskId);
    t.coassignees = members.filter(m => m.role === 'coassignee').map(m => Number(m.userId));
    t.watchers = members.filter(m => m.role === 'watcher').map(m => Number(m.userId));
    return t;
  }

  function formatExternalFileLink(row) {
    return {
      id: Number(row.id),
      provider: row.provider || 'google_drive',
      fileId: row.remote_file_id,
      name: row.file_name,
      mimeType: row.mime_type || 'application/octet-stream',
      sizeBytes: Number(row.size_bytes || 0),
      webUrl: row.web_url,
      previewUrl: row.preview_url || '',
      targetType: row.target_type,
      projectId: row.project_id ? Number(row.project_id) : null,
      taskId: row.task_id ? Number(row.task_id) : null,
      commentId: row.comment_id ? Number(row.comment_id) : null,
      ownerUserId: row.owner_user_id ? Number(row.owner_user_id) : null,
      docScope: row.doc_scope || '',
      attachedBy: row.attached_by ? Number(row.attached_by) : null,
      attachedByName: row.attached_by_name || '',
      createdAt: row.created_at,
      internalFileId: row.internal_file_id ? Number(row.internal_file_id) : null,
      internalDownloadUrl: row.internal_file_id ? `/api/v1/files/${Number(row.internal_file_id)}/download` : '',
      internalPreviewUrl: row.internal_file_id ? `/api/v1/files/${Number(row.internal_file_id)}/download?inline=1` : '',
      readOnly: true,
    };
  }

  async function importExternalFileToStorage({
    user,
    stream,
    destroy,
    rawFilename,
    declaredBytes,
    mimeType,
    taskId,
    projectId,
    ip,
    userAgent,
  }) {
    try {
      const uploaded = await handleStreamingUpload(workDb, cfg, stream, user, {
        rawFilename: String(rawFilename || 'file').trim() || 'file',
        taskId,
        projectId,
        declaredBytes,
        mimeTypeOverride: mimeType,
        ip,
        userAgent,
      });
      if (!uploaded?.id || !uploaded?.sha256) {
        throw new HttpError(500, 'Внутреннее сохранение файла не подтверждено');
      }
      return uploaded;
    } finally {
      try { destroy?.(); } catch { /* stream already closed */ }
    }
  }

  function canReadExternalLink(user, row) {
    if (row.target_type === 'task' || row.target_type === 'comment') {
      const task = row.task_id ? loadTaskForAttachmentRbac(Number(row.task_id)) : null;
      return Boolean(task && canViewTask(workDb, user, task));
    }
    if (row.target_type === 'project') {
      return Boolean(row.project_id && canAccessProject(workDb, user, Number(row.project_id)));
    }
    if (row.target_type === 'document') {
      const scope = row.doc_scope || 'company';
      if (scope === 'company') return hasPermission(user, 'files');
      return canAccessDocument(workDb, user, {
        scope,
        ownerUserId: row.owner_user_id ? Number(row.owner_user_id) : null,
        projectId: row.project_id ? Number(row.project_id) : null,
        taskId: row.task_id ? Number(row.task_id) : null,
      });
    }
    return false;
  }

  route('GET', '/api/integrations/google/attachments', {}, ({ user, url }) => {
    const targetType = str(url.searchParams.get('targetType') || '', 'targetType', { max: 32 });
    const docScope = str(url.searchParams.get('docScope') || '', 'docScope', { max: 32 });
    const taskId = parseOptionalPositiveId(url.searchParams.get('taskId'), 'taskId');
    const projectId = parseOptionalPositiveId(url.searchParams.get('projectId'), 'projectId');
    const commentId = parseOptionalPositiveId(url.searchParams.get('commentId'), 'commentId');
    const ownerUserId = parseOptionalPositiveId(url.searchParams.get('ownerUserId'), 'ownerUserId');

    if (targetType && !VALID_ATTACHMENT_TARGETS.has(targetType)) {
      throw new HttpError(400, 'Некорректный тип привязки вложения');
    }
    if (docScope && !VALID_DOC_SCOPES.has(docScope)) {
      throw new HttpError(400, 'Некорректная область документа');
    }

    const where = ["l.provider = 'google_drive'"];
    const args = [];
    if (targetType) { where.push('l.target_type = ?'); args.push(targetType); }
    if (docScope) { where.push('l.doc_scope = ?'); args.push(docScope); }
    if (taskId) { where.push('l.task_id = ?'); args.push(taskId); }
    if (projectId) { where.push('l.project_id = ?'); args.push(projectId); }
    if (commentId) { where.push('l.comment_id = ?'); args.push(commentId); }
    if (ownerUserId) { where.push('l.owner_user_id = ?'); args.push(ownerUserId); }

    const rows = workDb.all(
      `SELECT l.id, l.provider, l.remote_file_id, l.file_name, l.mime_type, l.size_bytes,
              l.web_url, l.preview_url, l.internal_file_id, l.target_type, l.project_id, l.task_id, l.comment_id,
              l.owner_user_id, l.doc_scope, l.attached_by, l.created_at,
              COALESCE(u.name, '') AS attached_by_name
       FROM external_file_links l
       LEFT JOIN users u ON u.id = l.attached_by
       WHERE ${where.join(' AND ')}
       ORDER BY l.id DESC
       LIMIT 200`,
      ...args
    );
    return {
      attachments: rows.filter(r => canReadExternalLink(user, r)).map(formatExternalFileLink),
    };
  });

  route('POST', '/api/integrations/google/attachments', { maxBodyBytes: 16 * 1024 }, async ({ user, body, ip, userAgent }) => {
    filesLimiter.check(`g-attach:${user.id}`);
    rejectUnknownFields(body || {}, ['fileId', 'targetType', 'projectId', 'taskId', 'commentId', 'ownerUserId', 'docScope']);
    const fileId = assertValidGoogleFileId(body?.fileId);
    const targetType = str(body?.targetType, 'targetType', { required: true, max: 32 });
    if (!VALID_ATTACHMENT_TARGETS.has(targetType)) {
      throw new HttpError(400, 'Неподдерживаемый тип объекта для прикрепления');
    }

    let projectId = parseOptionalPositiveId(body?.projectId, 'projectId');
    let taskId = parseOptionalPositiveId(body?.taskId, 'taskId');
    let commentId = parseOptionalPositiveId(body?.commentId, 'commentId');
    let ownerUserId = parseOptionalPositiveId(body?.ownerUserId, 'ownerUserId');
    let docScope = str(body?.docScope || '', 'docScope', { max: 32 });

    if (targetType === 'task') {
      if (!taskId) throw new HttpError(400, 'Укажите ID задачи');
      const task = loadTaskForAttachmentRbac(taskId);
      if (!task) throw new HttpError(404, 'Задача не найдена');
      if (!canViewTask(workDb, user, task) || (user.access === 'hr' && !user.hasCustomPermissions)) {
        throw new HttpError(403, 'Нет прав прикреплять файлы к этой задаче');
      }
      projectId = Number(task.projectId);
      commentId = null;
      ownerUserId = null;
      docScope = '';
    } else if (targetType === 'project') {
      if (!projectId) throw new HttpError(400, 'Укажите ID проекта');
      const proj = workDb.get('SELECT id FROM projects WHERE id = ?', projectId);
      if (!proj) throw new HttpError(404, 'Проект не найден');
      if (!canAccessProject(workDb, user, projectId) || (user.access === 'hr' && !user.hasCustomPermissions)) {
        throw new HttpError(403, 'Нет прав прикреплять файлы к этому проекту');
      }
      taskId = null;
      commentId = null;
      ownerUserId = null;
      docScope = '';
    } else if (targetType === 'comment') {
      if (!commentId) throw new HttpError(400, 'Укажите ID комментария');
      const cm = workDb.get('SELECT id, task_id AS taskId, user_id AS userId FROM comments WHERE id = ?', commentId);
      if (!cm) throw new HttpError(404, 'Комментарий не найден');
      const task = loadTaskForAttachmentRbac(Number(cm.taskId));
      if (!task || !canViewTask(workDb, user, task)) {
        throw new HttpError(403, 'Нет доступа к комментарию задачи');
      }
      if (Number(cm.userId) !== user.id && !isAdminOrAbove(user)) {
        throw new HttpError(403, 'Можно прикреплять файлы только к собственному комментарию');
      }
      taskId = Number(task.id);
      projectId = Number(task.projectId);
      ownerUserId = null;
      docScope = '';
    } else if (targetType === 'document') {
      if (!docScope) {
        if (ownerUserId) docScope = 'employee_self';
        else if (taskId) docScope = 'task';
        else if (projectId) docScope = 'project';
        else docScope = 'company';
      }
      if (!VALID_DOC_SCOPES.has(docScope)) {
        throw new HttpError(400, 'Недопустимая область документа');
      }
      if (docScope === 'company') {
        if (!hasPermission(user, 'files')) {
          throw new HttpError(403, 'Нет прав доступа к разделу файлов и документов');
        }
        projectId = null;
        taskId = null;
        commentId = null;
        ownerUserId = null;
      } else {
        if (!canUploadDocument(workDb, user, { scope: docScope, ownerUserId, projectId, taskId })) {
          throw new HttpError(403, 'Нет прав прикреплять документ в указанном разделе');
        }
        commentId = null;
      }
    }

    // Authoritative read-only metadata check against the employee's connected Google Drive account,
    // followed by automatic encrypted storage in SmartTech PM (`files` + `uploads/blobs/`).
    const meta = await withGoogleCall(user.id, conn => getGoogleFileMetadata(conn.accessSecret, cfg, fileId));
    const safeWebUrl = sanitizeGoogleWebUrl(meta.webUrl, cfg);
    if (!safeWebUrl) {
      throw new HttpError(400, 'Некорректная ссылка файла Google Drive');
    }
    const safePreviewUrl = meta.previewUrl ? sanitizeGoogleWebUrl(meta.previewUrl, cfg) : '';

    // Avoid duplicate reference rows for the exact same file on the same target
    const existing = workDb.get(
      `SELECT l.id, l.provider, l.remote_file_id, l.file_name, l.mime_type, l.size_bytes,
              l.web_url, l.preview_url, l.internal_file_id, l.target_type, l.project_id, l.task_id, l.comment_id,
              l.owner_user_id, l.doc_scope, l.attached_by, l.created_at,
              COALESCE(u.name, '') AS attached_by_name
       FROM external_file_links l
       LEFT JOIN users u ON u.id = l.attached_by
       WHERE l.provider = 'google_drive'
         AND l.remote_file_id = ?
         AND l.target_type = ?
         AND l.project_id <=> ?
         AND l.task_id <=> ?
         AND l.comment_id <=> ?
         AND l.owner_user_id <=> ?
         AND l.doc_scope = ?
       LIMIT 1`,
      meta.fileId,
      targetType,
      projectId,
      taskId,
      commentId,
      ownerUserId,
      docScope
    );
    let importedFile = null;
    if (existing?.internal_file_id) {
      return { attachment: formatExternalFileLink(existing), alreadyAttached: true };
    }
    const download = await withGoogleCall(user.id, conn =>
      downloadGoogleFile(conn.accessSecret, cfg, fileId, { mimeType: meta.mimeType })
    );
    const rawFilename = download.exportedPdf
      ? (/\.pdf$/i.test(meta.name) ? meta.name : `${meta.name}.pdf`)
      : meta.name;
    importedFile = await importExternalFileToStorage({
      user,
      stream: download.stream,
      destroy: download.destroy,
      rawFilename,
      declaredBytes: Number(download.contentLength || meta.sizeBytes || 0) || null,
      mimeType: download.contentType,
      taskId,
      projectId,
      ip,
      userAgent,
    });
    const storedSizeBytes = Number(meta.sizeBytes || importedFile.sizeBytes || 0);
    if (existing) {
      workDb.run(
        'UPDATE external_file_links SET internal_file_id = ?, size_bytes = CASE WHEN size_bytes <= 0 THEN ? ELSE size_bytes END WHERE id = ?',
        importedFile.id, storedSizeBytes, existing.id
      );
      const updated = workDb.get(
        `SELECT l.id, l.provider, l.remote_file_id, l.file_name, l.mime_type, l.size_bytes,
                l.web_url, l.preview_url, l.internal_file_id, l.target_type, l.project_id, l.task_id, l.comment_id,
                l.owner_user_id, l.doc_scope, l.attached_by, l.created_at,
                COALESCE(u.name, '') AS attached_by_name
         FROM external_file_links l
         LEFT JOIN users u ON u.id = l.attached_by
         WHERE l.id = ?`,
        existing.id
      );
      return { attachment: formatExternalFileLink(updated), alreadyAttached: true, imported: true };
    }

    const r = workDb.run(
      `INSERT INTO external_file_links (
         provider, remote_file_id, file_name, mime_type, size_bytes, web_url, preview_url,
         internal_file_id, target_type, project_id, task_id, comment_id, owner_user_id, doc_scope, attached_by
       ) VALUES ('google_drive', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      meta.fileId,
      meta.name,
      meta.mimeType || 'application/octet-stream',
      storedSizeBytes,
      safeWebUrl,
      safePreviewUrl,
      importedFile.id,
      targetType,
      projectId,
      taskId,
      commentId,
      ownerUserId,
      docScope,
      user.id
    );
    const createdId = Number(r.lastInsertRowid);
    const createdRow = workDb.get(
      `SELECT l.id, l.provider, l.remote_file_id, l.file_name, l.mime_type, l.size_bytes,
              l.web_url, l.preview_url, l.internal_file_id, l.target_type, l.project_id, l.task_id, l.comment_id,
              l.owner_user_id, l.doc_scope, l.attached_by, l.created_at,
              COALESCE(u.name, '') AS attached_by_name
       FROM external_file_links l
       LEFT JOIN users u ON u.id = l.attached_by
       WHERE l.id = ?`,
      createdId
    );
    audit(user, 'integration.google_attach', targetType, String(commentId || taskId || projectId || ownerUserId || createdId), 'success', ip, userAgent, {
      fileId: meta.fileId,
      fileName: meta.name,
      docScope,
      internalFileId: importedFile.id,
      sha256: importedFile.sha256,
      deduplicated: importedFile.deduplicated,
    });
    return { attachment: formatExternalFileLink(createdRow), alreadyAttached: false };
  });

  route('DELETE', '/api/integrations/google/attachments/:id', {}, ({ user, params, ip, userAgent }) => {
    const id = parseOptionalPositiveId(params.id, 'id');
    const row = workDb.get('SELECT * FROM external_file_links WHERE id = ?', id);
    if (!row) throw new HttpError(404, 'Ссылка на файл не найдена');

    let allowed = Number(row.attached_by) === user.id || isAdminOrAbove(user);
    if (!allowed && row.target_type === 'task' && row.task_id) {
      const t = loadTaskForAttachmentRbac(Number(row.task_id));
      allowed = Boolean(t && canEditTask(workDb, user, t));
    } else if (!allowed && row.target_type === 'project' && row.project_id) {
      const p = workDb.get('SELECT id, owner_id AS ownerId FROM projects WHERE id = ?', row.project_id);
      allowed = Boolean(p && canEditProject(user, p));
    } else if (!allowed && row.target_type === 'document' && row.doc_scope && row.doc_scope !== 'company') {
      allowed = canDeleteDocument(workDb, user, {
        scope: row.doc_scope,
        ownerUserId: row.owner_user_id ? Number(row.owner_user_id) : null,
        projectId: row.project_id ? Number(row.project_id) : null,
        taskId: row.task_id ? Number(row.task_id) : null,
        uploadedBy: row.attached_by ? Number(row.attached_by) : null,
      });
    }
    if (!allowed) {
      throw new HttpError(403, 'Нет прав удалить ссылку на файл Google Drive');
    }

    // Deletes ONLY the SmartTech PM reference row; never modifies or deletes the file in Google Drive.
    workDb.run('DELETE FROM external_file_links WHERE id = ?', id);
    audit(user, 'integration.google_detach', row.target_type, String(row.id), 'success', ip, userAgent, {
      fileId: row.remote_file_id,
      fileName: row.file_name,
    });
    return { ok: true };
  });

  /* ---- Nextcloud Files Reference-Only Attachments (Tasks, Projects, Comments, Documents) ---- */

  route('GET', '/api/integrations/nextcloud/attachments', {}, ({ user, url }) => {
    const targetType = str(url.searchParams.get('targetType') || '', 'targetType', { max: 32 });
    const docScope = str(url.searchParams.get('docScope') || '', 'docScope', { max: 32 });
    const taskId = parseOptionalPositiveId(url.searchParams.get('taskId'), 'taskId');
    const projectId = parseOptionalPositiveId(url.searchParams.get('projectId'), 'projectId');
    const commentId = parseOptionalPositiveId(url.searchParams.get('commentId'), 'commentId');
    const ownerUserId = parseOptionalPositiveId(url.searchParams.get('ownerUserId'), 'ownerUserId');

    if (targetType && !VALID_ATTACHMENT_TARGETS.has(targetType)) {
      throw new HttpError(400, 'Некорректный тип привязки вложения');
    }
    if (docScope && !VALID_DOC_SCOPES.has(docScope)) {
      throw new HttpError(400, 'Некорректная область документа');
    }

    const where = ["l.provider = 'nextcloud'"];
    const args = [];
    if (targetType) { where.push('l.target_type = ?'); args.push(targetType); }
    if (docScope) { where.push('l.doc_scope = ?'); args.push(docScope); }
    if (taskId) { where.push('l.task_id = ?'); args.push(taskId); }
    if (projectId) { where.push('l.project_id = ?'); args.push(projectId); }
    if (commentId) { where.push('l.comment_id = ?'); args.push(commentId); }
    if (ownerUserId) { where.push('l.owner_user_id = ?'); args.push(ownerUserId); }

    const rows = workDb.all(
      `SELECT l.id, l.provider, l.remote_file_id, l.file_name, l.mime_type, l.size_bytes,
              l.web_url, l.preview_url, l.internal_file_id, l.target_type, l.project_id, l.task_id, l.comment_id,
              l.owner_user_id, l.doc_scope, l.attached_by, l.created_at,
              COALESCE(u.name, '') AS attached_by_name
       FROM external_file_links l
       LEFT JOIN users u ON u.id = l.attached_by
       WHERE ${where.join(' AND ')}
       ORDER BY l.id DESC
       LIMIT 200`,
      ...args
    );
    return {
      attachments: rows.filter(r => canReadExternalLink(user, r)).map(r => ({
        ...formatExternalFileLink(r),
        path: r.preview_url || '',
      })),
    };
  });

  route('POST', '/api/integrations/nextcloud/attachments', { maxBodyBytes: 16 * 1024 }, async ({ user, body, ip, userAgent }) => {
    filesLimiter.check(`nc-attach:${user.id}`);
    rejectUnknownFields(body || {}, ['path', 'targetType', 'projectId', 'taskId', 'commentId', 'ownerUserId', 'docScope']);
    const normPath = normalizeNextcloudPath(body?.path || '');
    if (normPath === '/') throw new HttpError(400, 'Укажите файл Nextcloud для прикрепления');
    const targetType = str(body?.targetType, 'targetType', { required: true, max: 32 });
    if (!VALID_ATTACHMENT_TARGETS.has(targetType)) {
      throw new HttpError(400, 'Неподдерживаемый тип объекта для прикрепления');
    }

    let projectId = parseOptionalPositiveId(body?.projectId, 'projectId');
    let taskId = parseOptionalPositiveId(body?.taskId, 'taskId');
    let commentId = parseOptionalPositiveId(body?.commentId, 'commentId');
    let ownerUserId = parseOptionalPositiveId(body?.ownerUserId, 'ownerUserId');
    let docScope = str(body?.docScope || '', 'docScope', { max: 32 });

    if (targetType === 'task') {
      if (!taskId) throw new HttpError(400, 'Укажите ID задачи');
      const task = loadTaskForAttachmentRbac(taskId);
      if (!task) throw new HttpError(404, 'Задача не найдена');
      if (!canViewTask(workDb, user, task) || (user.access === 'hr' && !user.hasCustomPermissions)) {
        throw new HttpError(403, 'Нет прав прикреплять файлы к этой задаче');
      }
      projectId = Number(task.projectId);
      commentId = null;
      ownerUserId = null;
      docScope = '';
    } else if (targetType === 'project') {
      if (!projectId) throw new HttpError(400, 'Укажите ID проекта');
      const proj = workDb.get('SELECT id FROM projects WHERE id = ?', projectId);
      if (!proj) throw new HttpError(404, 'Проект не найден');
      if (!canAccessProject(workDb, user, projectId) || (user.access === 'hr' && !user.hasCustomPermissions)) {
        throw new HttpError(403, 'Нет прав прикреплять файлы к этому проекту');
      }
      taskId = null;
      commentId = null;
      ownerUserId = null;
      docScope = '';
    } else if (targetType === 'comment') {
      if (!commentId) throw new HttpError(400, 'Укажите ID комментария');
      const cm = workDb.get('SELECT id, task_id AS taskId, user_id AS userId FROM comments WHERE id = ?', commentId);
      if (!cm) throw new HttpError(404, 'Комментарий не найден');
      const task = loadTaskForAttachmentRbac(Number(cm.taskId));
      if (!task || !canViewTask(workDb, user, task)) {
        throw new HttpError(403, 'Нет доступа к комментарию задачи');
      }
      if (Number(cm.userId) !== user.id && !isAdminOrAbove(user)) {
        throw new HttpError(403, 'Можно прикреплять файлы только к собственному комментарию');
      }
      taskId = Number(task.id);
      projectId = Number(task.projectId);
      ownerUserId = null;
      docScope = '';
    } else if (targetType === 'document') {
      if (!docScope) {
        if (ownerUserId) docScope = 'employee_self';
        else if (taskId) docScope = 'task';
        else if (projectId) docScope = 'project';
        else docScope = 'company';
      }
      if (!VALID_DOC_SCOPES.has(docScope)) {
        throw new HttpError(400, 'Недопустимая область документа');
      }
      if (docScope === 'company') {
        if (!hasPermission(user, 'files')) {
          throw new HttpError(403, 'Нет прав доступа к разделу файлов и документов');
        }
        projectId = null;
        taskId = null;
        commentId = null;
        ownerUserId = null;
      } else {
        if (!canUploadDocument(workDb, user, { scope: docScope, ownerUserId, projectId, taskId })) {
          throw new HttpError(403, 'Нет прав прикреплять документ в указанном разделе');
        }
        commentId = null;
      }
    }

    // Authoritative read-only WebDAV stat against the employee's connected Nextcloud account,
    // followed by automatic encrypted storage in SmartTech PM (`files` + `uploads/blobs/`).
    const conn = requireNextcloudConn(user.id);
    const meta = await withNextcloudGuard(user.id, () => statNextcloudFile(conn, cfg, normPath));
    if (meta.isDir) {
      throw new HttpError(400, 'Нельзя прикрепить папку — выберите конкретный файл');
    }
    const remoteFileId = String(meta.fileId || meta.path || normPath).slice(0, 255);
    const safeWebUrl = String(meta.webUrl || '').slice(0, 1000);
    const storedPath = String(meta.path || normPath).slice(0, 1000);

    const existing = workDb.get(
      `SELECT l.id, l.provider, l.remote_file_id, l.file_name, l.mime_type, l.size_bytes,
              l.web_url, l.preview_url, l.internal_file_id, l.target_type, l.project_id, l.task_id, l.comment_id,
              l.owner_user_id, l.doc_scope, l.attached_by, l.created_at,
              COALESCE(u.name, '') AS attached_by_name
       FROM external_file_links l
       LEFT JOIN users u ON u.id = l.attached_by
       WHERE l.provider = 'nextcloud'
         AND l.remote_file_id = ?
         AND l.target_type = ?
         AND l.project_id <=> ?
         AND l.task_id <=> ?
         AND l.comment_id <=> ?
         AND l.owner_user_id <=> ?
         AND l.doc_scope = ?
       LIMIT 1`,
      remoteFileId,
      targetType,
      projectId,
      taskId,
      commentId,
      ownerUserId,
      docScope
    );
    let importedFile = null;
    if (existing?.internal_file_id) {
      return { attachment: { ...formatExternalFileLink(existing), path: existing.preview_url || storedPath }, alreadyAttached: true };
    }
    const download = await withNextcloudGuard(user.id, () =>
      openNextcloudFileStream(conn, cfg, {
        filePath: storedPath,
        mode: 'download',
        fileId: remoteFileId,
      })
    );
    importedFile = await importExternalFileToStorage({
      user,
      stream: download.stream,
      destroy: download.destroy,
      rawFilename: String(meta.name || storedPath.split('/').pop() || 'file').slice(0, 255),
      declaredBytes: Number(download.contentLength || meta.sizeBytes || 0) || null,
      mimeType: download.contentType,
      taskId,
      projectId,
      ip,
      userAgent,
    });
    const storedSizeBytes = Number(meta.sizeBytes || importedFile.sizeBytes || 0);
    if (existing) {
      workDb.run(
        'UPDATE external_file_links SET internal_file_id = ?, size_bytes = CASE WHEN size_bytes <= 0 THEN ? ELSE size_bytes END WHERE id = ?',
        importedFile.id, storedSizeBytes, existing.id
      );
      const updated = workDb.get(
        `SELECT l.id, l.provider, l.remote_file_id, l.file_name, l.mime_type, l.size_bytes,
                l.web_url, l.preview_url, l.internal_file_id, l.target_type, l.project_id, l.task_id, l.comment_id,
                l.owner_user_id, l.doc_scope, l.attached_by, l.created_at,
                COALESCE(u.name, '') AS attached_by_name
         FROM external_file_links l
         LEFT JOIN users u ON u.id = l.attached_by
         WHERE l.id = ?`,
        existing.id
      );
      return {
        attachment: { ...formatExternalFileLink(updated), path: updated.preview_url || storedPath },
        alreadyAttached: true,
        imported: true,
      };
    }

    const r = workDb.run(
      `INSERT INTO external_file_links (
         provider, remote_file_id, file_name, mime_type, size_bytes, web_url, preview_url,
         internal_file_id, target_type, project_id, task_id, comment_id, owner_user_id, doc_scope, attached_by
       ) VALUES ('nextcloud', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      remoteFileId,
      String(meta.name || storedPath.split('/').pop() || 'file').slice(0, 255),
      String(meta.mimeType || 'application/octet-stream').slice(0, 120),
      storedSizeBytes,
      safeWebUrl,
      storedPath,
      importedFile.id,
      targetType,
      projectId,
      taskId,
      commentId,
      ownerUserId,
      docScope,
      user.id
    );
    const createdId = Number(r.lastInsertRowid);
    const createdRow = workDb.get(
      `SELECT l.id, l.provider, l.remote_file_id, l.file_name, l.mime_type, l.size_bytes,
              l.web_url, l.preview_url, l.internal_file_id, l.target_type, l.project_id, l.task_id, l.comment_id,
              l.owner_user_id, l.doc_scope, l.attached_by, l.created_at,
              COALESCE(u.name, '') AS attached_by_name
       FROM external_file_links l
       LEFT JOIN users u ON u.id = l.attached_by
       WHERE l.id = ?`,
      createdId
    );
    audit(user, 'integration.nextcloud_attach', targetType, String(commentId || taskId || projectId || ownerUserId || createdId), 'success', ip, userAgent, {
      fileId: remoteFileId,
      fileName: createdRow.file_name,
      path: storedPath,
      docScope,
      internalFileId: importedFile.id,
      sha256: importedFile.sha256,
      deduplicated: importedFile.deduplicated,
    });
    return { attachment: { ...formatExternalFileLink(createdRow), path: createdRow.preview_url || storedPath }, alreadyAttached: false };
  });

  route('DELETE', '/api/integrations/nextcloud/attachments/:id', {}, ({ user, params, ip, userAgent }) => {
    const id = parseOptionalPositiveId(params.id, 'id');
    const row = workDb.get("SELECT * FROM external_file_links WHERE id = ? AND provider = 'nextcloud'", id);
    if (!row) throw new HttpError(404, 'Ссылка на файл Nextcloud не найдена');

    let allowed = Number(row.attached_by) === user.id || isAdminOrAbove(user);
    if (!allowed && row.target_type === 'task' && row.task_id) {
      const t = loadTaskForAttachmentRbac(Number(row.task_id));
      allowed = Boolean(t && canEditTask(workDb, user, t));
    } else if (!allowed && row.target_type === 'project' && row.project_id) {
      const p = workDb.get('SELECT id, owner_id AS ownerId FROM projects WHERE id = ?', row.project_id);
      allowed = Boolean(p && canEditProject(user, p));
    } else if (!allowed && row.target_type === 'document' && row.doc_scope && row.doc_scope !== 'company') {
      allowed = canDeleteDocument(workDb, user, {
        scope: row.doc_scope,
        ownerUserId: row.owner_user_id ? Number(row.owner_user_id) : null,
        projectId: row.project_id ? Number(row.project_id) : null,
        taskId: row.task_id ? Number(row.task_id) : null,
        uploadedBy: row.attached_by ? Number(row.attached_by) : null,
      });
    }
    if (!allowed) {
      throw new HttpError(403, 'Нет прав удалить ссылку на файл Nextcloud');
    }

    workDb.run('DELETE FROM external_file_links WHERE id = ?', id);
    audit(user, 'integration.nextcloud_detach', row.target_type, String(row.id), 'success', ip, userAgent, {
      fileId: row.remote_file_id,
      fileName: row.file_name,
    });
    return { ok: true };
  });

  /* ==================== 3. Exclusive Nextcloud Talk Chat ==================== */

  route('GET', '/api/chat/talk/rooms', {}, async ({ user, url }) => {
    const force = url.searchParams.get('force') === '1';
    const ncConn = getIntegrationWithSecrets(db, cfg, user.id, 'nextcloud');
    const baseState = {
      connected: Boolean(ncConn && ncConn.status === 'connected'),
      available: false,
      status: ncConn?.status || 'disconnected',
      baseUrl: ncConn?.baseUrl || '',
      talkInstalled: Boolean(ncConn?.capabilities?.talkInstalled),
      capabilities: ncConn?.capabilities || {},
      code: !ncConn ? 'INTEGRATION_NOT_CONNECTED' : (ncConn.status === 'needs_reauth' ? 'INTEGRATION_REAUTH_REQUIRED' : ''),
      error: ncConn?.status === 'needs_reauth' ? (ncConn.lastError || 'Требуется повторная авторизация Nextcloud') : '',
      retryAfterSec: 0,
      rooms: [],
      newlyUnreadTalk: [],
      colleagues: [],
    };
    if (!baseState.connected) return baseState;
    if (ncConn.capabilities?.talkInstalled === false) {
      baseState.code = 'TALK_NOT_SUPPORTED';
      baseState.error = 'На подключённом сервере Nextcloud приложение Talk не установлено';
      return baseState;
    }
    try {
      talkRoomsLimiter.check(`talk-rooms:${user.id}`);
      const rooms = await fetchCachedTalkRooms(user.id, ncConn, { force });
      const newlyUnreadTalk = [];
      for (const room of rooms) {
        const lmId = Number(room.lastMessage?.id || 0);
        if (lmId <= 0) continue;
        const nk = `u:${user.id}:notif:${room.remoteOrigin}:${room.token}`;
        const prevNotified = Number(notifiedIdCache.get(nk) || 0);
        if (prevNotified > 0 && lmId > prevNotified && room.unreadCount > 0) {
          newlyUnreadTalk.push({
            token: room.token,
            title: room.title,
            unreadCount: room.unreadCount,
            senderName: room.lastMessage.senderName,
            body: room.lastMessage.body,
          });
        }
        notifiedIdCache.set(nk, Math.max(prevNotified, lmId));
      }
      let colleagues = [];
      try {
        const activeRows = workDb.all("SELECT id, name, title FROM users WHERE active = 1 AND deleted_at IS NULL AND COALESCE(account_status, 'active') = 'active' AND id != ? ORDER BY name", user.id);
        const sameServerIds = new Set(
          findConnectedNextcloudAccountsForUsers(db, ncConn.baseUrl, activeRows.map(u => u.id)).map(r => r.userId)
        );
        colleagues = activeRows.filter(u => sameServerIds.has(u.id));
      } catch { /* non-fatal if workspace DB is unavailable */ }
      return {
        ...baseState,
        available: true,
        rooms,
        newlyUnreadTalk,
        colleagues,
      };
    } catch (err) {
      baseState.available = false;
      baseState.code = err instanceof HttpError ? (err.code || 'UPSTREAM_ERROR') : 'UPSTREAM_ERROR';
      baseState.error = err.message || 'Nextcloud Talk временно недоступен';
      baseState.retryAfterSec = (err instanceof HttpError && err.retryAfterSec) ? err.retryAfterSec : 0;
      return baseState;
    }
  });

  route('POST', '/api/chat/talk/rooms', { statusCode: 201, maxBodyBytes: 8 * 1024 }, async ({ user, body, ip, userAgent }) => {
    talkSendLimiter.check(`talk-create:${user.id}`);
    rejectUnknownFields(body, ['roomType', 'roomName', 'invite', 'colleagueUserId']);
    const conn = requireNextcloudConn(user.id, { requireTalk: true });
    const roomType = Number(body.roomType) === 1 ? 1 : 2;
    let invite = str(body.invite || '', 'Пользователь Nextcloud', { max: 190 });
    if (!invite && body.colleagueUserId) {
      const targetId = Number(body.colleagueUserId);
      const linked = findConnectedNextcloudAccountsForUsers(db, conn.baseUrl, [targetId]);
      if (!linked.length) {
        throw new HttpError(400, 'Выбранный сотрудник ещё не подключил этот сервер Nextcloud', 'RECIPIENT_NOT_CONNECTED');
      }
      invite = linked[0].accountId;
    }
    const roomName = str(body.roomName || '', 'Название комнаты', { required: roomType === 2, max: 150 });
    if (roomType === 1 && !invite) {
      throw new HttpError(400, 'Укажите логин Nextcloud или сотрудника с подключённым Nextcloud');
    }
    const created = await withNextcloudGuard(user.id, () => createTalkRoom(conn, cfg, { roomType, invite, roomName }));
    roomsCache.deletePrefix(`u:${user.id}:`);
    audit(user, 'chat.talk_room_create', 'nextcloud_talk', created.token, 'success', ip, userAgent, { roomType });
    return { room: created };
  });

  route('GET', '/api/chat/talk/:token/messages', {}, async ({ user, params, url }) => {
    talkSyncLimiter.check(`talk-sync:${user.id}`);
    const conn = requireNextcloudConn(user.id, { requireTalk: true });
    const token = str(params.token, 'token', { required: true, max: 128 });
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || 40)));
    const beforeId = Number(url.searchParams.get('beforeId') || 0);
    const sinceId = Number(url.searchParams.get('sinceId') || 0);
    const lookIntoFuture = sinceId > 0;
    const cursor = lookIntoFuture ? sinceId : beforeId;
    const force = url.searchParams.get('force') === '1';
    const cacheKey = `u:${user.id}:talk:${conn.baseUrl}:${token}:${lookIntoFuture ? 'f' : 'b'}:${cursor}:${limit}`;
    const res = (!force && !lookIntoFuture && talkPageCache.get(cacheKey))
      || await singleFlight.run(cacheKey, () =>
        withNextcloudGuard(user.id, () =>
          fetchTalkMessages(conn, cfg, { token, lookIntoFuture, limit, lastKnownMessageId: cursor, setReadMarker: false })
        )
      );
    if (!lookIntoFuture) talkPageCache.set(cacheKey, res);
    const messages = decorateTalkMessagesWithLocalUsers(conn.baseUrl, res.messages);
    if (res.newestId > 0) {
      const nk = `u:${user.id}:notif:${conn.baseUrl}:${token}`;
      notifiedIdCache.set(nk, Math.max(Number(notifiedIdCache.get(nk) || 0), res.newestId));
    }
    return {
      roomToken: token,
      incremental: lookIntoFuture,
      notModified: res.notModified,
      hasMore: res.hasMore,
      oldestId: res.oldestId || null,
      newestId: res.newestId || null,
      lastGivenId: res.lastGivenId || 0,
      lastCommonReadId: res.lastCommonReadId || 0,
      primaryStorage: 'nextcloud_talk',
      messages,
    };
  });

  route('POST', '/api/chat/talk/:token/messages', { statusCode: 201, maxBodyBytes: 32 * 1024 }, async ({ user, params, body, ip, userAgent }) => {
    talkSendLimiter.check(`talk-send:${user.id}`);
    rejectUnknownFields(body, ['body', 'replyToId', 'clientRef', 'attachment']);
    const conn = requireNextcloudConn(user.id, { requireTalk: true });
    const roomToken = str(params.token, 'token', { required: true, max: 128 });
    const text = str(body.body || '', 'Сообщение', { max: 4000 });
    const clientRef = str(body.clientRef || '', 'clientRef', { max: 96 });
    const replyTo = Number(body.replyToId || 0);
    const attachment = body.attachment && typeof body.attachment === 'object' && !Array.isArray(body.attachment)
      ? body.attachment
      : null;
    if (!text && !attachment) throw new HttpError(400, 'Введите текст сообщения или выберите файл');

    const referenceId = makeReferenceId(user.id, `${conn.baseUrl}|${roomToken}`, clientRef);
    const dedupKey = referenceId ? `u:${user.id}:ref:${conn.baseUrl}:${roomToken}:${referenceId}` : '';
    if (dedupKey) {
      const prev = sentRefCache.get(dedupKey);
      if (prev) return { deduplicated: true, ...prev };
    }

    let sharedAttachment = null;
    let messageToSend = text;

    if (attachment) {
      rejectUnknownFields(attachment, ['provider', 'path', 'fileId']);
      if (attachment.provider === 'nextcloud') {
        const normPath = normalizeNextcloudPath(attachment.path || '');
        const stat = await withNextcloudGuard(user.id, () => statNextcloudFile(conn, cfg, normPath));
        if (stat.isDir) throw new HttpError(400, 'Выберите файл, а не папку');
        const talkMetaData = { messageType: 'comment' };
        if (text) talkMetaData.caption = text.slice(0, 1000);
        if (replyTo > 0) talkMetaData.replyTo = replyTo;
        if (referenceId) talkMetaData.referenceId = referenceId;
        sharedAttachment = await withNextcloudGuard(user.id, () =>
          createNextcloudScopedShare(conn, cfg, {
            filePath: stat.path,
            shareType: 10, // official Nextcloud Talk conversation share; preserves original ACLs & forbids public links
            shareWith: roomToken,
            talkMetaData,
          })
        );
        audit(user, 'chat.talk_file_shared', 'nextcloud_talk', roomToken, 'success', ip, userAgent, { provider: 'nextcloud' });
        messageToSend = '';
        if (text && conn.capabilities?.serverVersion && Number(conn.capabilities.serverVersion.split('.')[0]) < 27) {
          messageToSend = text;
        }
      } else if (attachment.provider === 'google_drive') {
        const fileId = assertValidGoogleFileId(attachment.fileId || '');
        const meta = await withGoogleCall(user.id, gConn => getGoogleFileMetadata(gConn.accessSecret, cfg, fileId));
        if (meta.isDir) throw new HttpError(400, 'Выберите файл, а не папку');
        const safeLink = sanitizeGoogleWebUrl(meta.webUrl, cfg);
        const refLine = `📎 ${meta.name} (Google Drive)\n${safeLink}`;
        messageToSend = text ? `${text}\n\n${refLine}` : refLine;
        audit(user, 'chat.talk_file_shared', 'nextcloud_talk', roomToken, 'success', ip, userAgent, { provider: 'google_drive' });
      } else {
        throw new HttpError(400, 'Поддерживаются только файлы Nextcloud Files и существующие ссылки Google Drive');
      }
    }

    let message = null;
    if (messageToSend) {
      message = await withNextcloudGuard(user.id, () =>
        sendTalkMessage(conn, cfg, { token: roomToken, message: messageToSend, replyTo: replyTo || null, referenceId })
      );
      if (message) {
        [message] = decorateTalkMessagesWithLocalUsers(conn.baseUrl, [message]);
        const nk = `u:${user.id}:notif:${conn.baseUrl}:${roomToken}`;
        notifiedIdCache.set(nk, Math.max(Number(notifiedIdCache.get(nk) || 0), message.id));
      }
    }
    talkPageCache.deletePrefix(`u:${user.id}:talk:${conn.baseUrl}:${roomToken}:`);
    roomsCache.deletePrefix(`u:${user.id}:rooms:`);
    const result = { message, sharedAttachment, primaryStorage: 'nextcloud_talk' };
    if (dedupKey) sentRefCache.set(dedupKey, result);
    return result;
  });

  route('POST', '/api/chat/talk/:token/read', { maxBodyBytes: 4 * 1024 }, async ({ user, params, body }) => {
    rejectUnknownFields(body, ['lastReadMessage']);
    const conn = requireNextcloudConn(user.id, { requireTalk: true });
    const token = str(params.token, 'token', { required: true, max: 128 });
    const lastReadMessage = Number(body.lastReadMessage || 0);
    if (!Number.isSafeInteger(lastReadMessage) || lastReadMessage <= 0) {
      throw new HttpError(400, 'Укажите корректный ID сообщения');
    }
    const result = await withNextcloudGuard(user.id, () => markTalkRead(conn, cfg, { token, lastReadMessage }));
    const nk = `u:${user.id}:notif:${conn.baseUrl}:${token}`;
    notifiedIdCache.set(nk, Math.max(Number(notifiedIdCache.get(nk) || 0), lastReadMessage));
    roomsCache.deletePrefix(`u:${user.id}:rooms:`);
    return { ok: true, ...result };
  });

  return { clearUserCaches };
}
