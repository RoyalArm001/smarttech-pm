import { parseCookies } from '../auth/auth.mjs';
import { randomToken, sha256Hex } from '../auth/crypto.mjs';
import { canAccessDocument, canDeleteDocument, canUploadDocument } from '../storage/files.mjs';
import { getRequestHost, isHttpsRequest, RAW_RESPONSE } from '../core/http.mjs';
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
  safeOutboundRequest,
  sanitizeContentDispositionFilename,
  SingleFlight,
  TtlLruCache,
  upstreamHostScheduler,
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
} from '../auth/rbac.mjs';
import { handleStreamingUpload } from '../storage/storage.mjs';
import { HttpError, rejectUnknownFields, str } from '../core/validation.mjs';
import { classifyNextcloudError, recordEmployeeIncident, resolveIntegrationIncidents } from '../diagnostics/monitoring-and-incidents.mjs';
import {
  bindNextcloudControlDb,
  getClientNextcloudPolicy,
  getEffectiveNextcloudPolicy,
  getNextcloudControlSettings,
  governedNextcloudRequest,
} from './nextcloud-control.mjs';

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
    'Content-Security-Policy': inline
      ? "default-src 'none'; frame-ancestors 'self'"
      : "default-src 'none'; sandbox",
    'X-Frame-Options': inline ? 'SAMEORIGIN' : 'DENY',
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
  bindNextcloudControlDb(db);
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

  const TEMPORARY_UPSTREAM_CODES = new Set([
    'UPSTREAM_RATE_LIMIT',
    'UPSTREAM_CIRCUIT_OPEN',
    'UPSTREAM_UNAVAILABLE',
    'UPSTREAM_TIMEOUT',
    'UPSTREAM_UNREACHABLE',
    'UPSTREAM_DNS_ERROR',
    'UPSTREAM_QUEUE_FULL',
    'UPSTREAM_ABORTED',
    'NEXTCLOUD_SUSPENDED',
    'NEXTCLOUD_BACKGROUND_PAUSED',
    'NEXTCLOUD_MANUAL_MODE',
    'NEXTCLOUD_ADAPTIVE_BACKOFF',
  ]);

  function isTemporaryUpstreamErr(err) {
    const st = Number(err?.status || 0);
    const code = String(err?.code || '');
    return st === 429 || st === 502 || st === 503 || st === 504 || TEMPORARY_UPSTREAM_CODES.has(code);
  }

  async function ensureAutoConnectedNextcloud(userOrId, { force = false, background = false } = {}) {
    const userObj = typeof userOrId === 'object' && userOrId ? userOrId : null;
    const userId = userObj ? Number(userObj.id) : Number(userOrId);
    if (!Number.isInteger(userId) || userId <= 0) return null;

    let conn = getIntegrationWithSecrets(db, cfg, userId, 'nextcloud');
    if (!conn || conn.decryptError || conn.authType !== 'admin_preconfigured' || !conn.accessSecret) {
      return conn;
    }

    const ncSettings = getNextcloudControlSettings(db);
    const ncPolicy = getEffectiveNextcloudPolicy(ncSettings);
    if (!ncPolicy.allowInteractive) return conn;
    if (background && !ncPolicy.allowBackground) return conn;
    if (!force && !ncPolicy.autoConnectEnabled) return conn;
    if (background && !force && (conn.status === 'error' || conn.status === 'needs_reauth') && !ncPolicy.autoReconnectEnabled) {
      return conn;
    }

    const needsHydration = conn.status !== 'connected'
      || !conn.lastCheckedAt
      || conn.capabilities?.talkInstalled === undefined;
    if (!needsHydration) return conn;

    let targetBaseUrl = '';
    try {
      targetBaseUrl = conn.baseUrl || resolveNextcloudBaseUrl();
    } catch {
      return conn;
    }
    if (!targetBaseUrl) return conn;

    let hostCooling = false;
    try {
      hostCooling = upstreamHostScheduler.isHostCoolingDown(new URL(targetBaseUrl).origin, { priority: background ? 'background' : 'interactive' });
    } catch { /* ignore */ }
    if (hostCooling) return conn;

    const checkedStr = String(conn.lastCheckedAt || '').trim();
    const checkedMs = checkedStr
      ? Date.parse(checkedStr.includes('T') ? checkedStr : checkedStr.replace(' ', 'T') + 'Z')
      : 0;
    const elapsedMs = checkedMs > 0 ? (Date.now() - checkedMs) : Infinity;

    let cooldownOk = false;
    if (force || !conn.lastCheckedAt || conn.status === 'connected') {
      cooldownOk = true;
    } else if (conn.status === 'error') {
      cooldownOk = elapsedMs > Math.max(15_000, ncSettings.retryIntervalSeconds * 1000);
    } else if (conn.status === 'needs_reauth') {
      // Prevent repeated authentication attempts every minute that trigger Nextcloud brute-force 429;
      // only retry automatically after a 60-minute cooldown (or on explicit force / credential update).
      cooldownOk = elapsedMs > 3600_000;
    }
    if (!cooldownOk) return conn;

    const resolvedConn = await singleFlight.run(`nc-auto-connect:${userId}`, async () => {
      // Re-check inside singleFlight in case another concurrent request just connected it.
      const fresh = getIntegrationWithSecrets(db, cfg, userId, 'nextcloud');
      if (!fresh || fresh.authType !== 'admin_preconfigured' || !fresh.accessSecret) {
        return fresh;
      }
      const stillNeeds = fresh.status !== 'connected'
        || !fresh.lastCheckedAt
        || fresh.capabilities?.talkInstalled === undefined;
      if (!stillNeeds) {
        return fresh;
      }

      let fallbackEmail = String(userObj?.email || fresh.accountEmail || '').trim().toLowerCase();
      if (!fallbackEmail) {
        try {
          fallbackEmail = String(db.get('SELECT email FROM users WHERE id = ?', userId)?.email || '').trim().toLowerCase();
        } catch { /* ignore */ }
      }
      const effLogin = String(fresh.loginName || fallbackEmail).trim();
      if (!effLogin) return fresh;

      try {
        const profile = await fetchNextcloudProfileAndCapabilities({
          baseUrl: targetBaseUrl,
          loginName: effLogin,
          appPassword: fresh.accessSecret,
        }, cfg, { priority: background ? 'background' : 'interactive', useCapabilitiesCache: !force, db, employeeId: userId, component: 'auth' });
        upsertIntegration(db, cfg, {
          userId,
          provider: 'nextcloud',
          baseUrl: profile.baseUrl,
          authType: 'admin_preconfigured',
          accountId: profile.accountId,
          loginName: profile.loginName,
          accountEmail: profile.accountEmail || fallbackEmail,
          accountName: profile.accountName,
          accessSecret: fresh.accessSecret,
          capabilities: profile.capabilities,
          status: 'connected',
          lastError: '',
        });
        clearUserCaches(userId);
        if (ncPolicy.autoIncidentRecoveryEnabled) {
          resolveIntegrationIncidents(workDb || db, {
            employeeId: userId,
            provider: 'nextcloud',
            scope: 'auth',
            reason: 'Автоматическое подключение Nextcloud выполнено успешно',
          });
        }
        return getIntegrationWithSecrets(db, cfg, userId, 'nextcloud');
      } catch (autoErr) {
        const temporary = isTemporaryUpstreamErr(autoErr);
        const isAuth = !temporary && autoErr?.code === 'INTEGRATION_REAUTH_REQUIRED';
        const nextStatus = isAuth
          ? 'needs_reauth'
          : (temporary && fresh.status === 'connected' ? 'connected' : 'error');
        const msg = isAuth
          ? 'Войдите в Nextcloud и выдайте доступ (или проверьте App Password)'
          : String(autoErr?.message || 'Nextcloud временно недоступен').slice(0, 280);
        try { updateIntegrationStatus(db, userId, 'nextcloud', nextStatus, msg); } catch { /* ignore */ }
        return getIntegrationWithSecrets(db, cfg, userId, 'nextcloud');
      }
    });

    return resolvedConn || getIntegrationWithSecrets(db, cfg, userId, 'nextcloud');
  }

  async function requireNextcloudConn(userOrId, { requireTalk = false } = {}) {
    const conn = await ensureAutoConnectedNextcloud(userOrId);
    if (conn?.decryptError) {
      throw new HttpError(409, 'Локальная ошибка расшифровки учётных данных Nextcloud (проверьте ключ шифрования)', 'INTEGRATION_DECRYPT_ERROR');
    }
    if (!conn || !conn.accessSecret) {
      throw new HttpError(409, 'Подключите личный аккаунт Nextcloud в Настройках → Интеграции', 'INTEGRATION_NOT_CONNECTED');
    }
    if (conn.status === 'needs_reauth') {
      const e = new HttpError(401, 'Требуется повторная авторизация Nextcloud в Настройках → Интеграции', 'INTEGRATION_REAUTH_REQUIRED');
      e._localNeedsReauth = true;
      throw e;
    }
    if (requireTalk && conn.capabilities?.talkInstalled === false) {
      throw new HttpError(501, 'На подключённом сервере Nextcloud приложение Talk не установлено', 'TALK_NOT_SUPPORTED');
    }
    return conn;
  }

  async function withNextcloudGuard(userId, fn, component = 'nextcloud') {
    const ncPolicy = getEffectiveNextcloudPolicy(getNextcloudControlSettings(db));
    try {
      const result = await fn();
      // Only real upstream calls reach this guard; route response caches return before it.
      // Resolve each time: monitoring or another Passenger worker can open incidents meanwhile.
      if (ncPolicy.autoIncidentRecoveryEnabled) {
        resolveIntegrationIncidents(workDb || db, {
          employeeId: userId, provider: 'nextcloud', scope: 'auth', reason: 'Подключение Nextcloud активно',
        });
        if (component === 'nextcloud_files' || component === 'nextcloud_talk') {
          resolveIntegrationIncidents(workDb || db, {
            employeeId: userId, provider: 'nextcloud',
            scope: component === 'nextcloud_files' ? 'files' : 'talk', reason: 'Подключение Nextcloud активно',
          });
        }
      }
      return result;
    } catch (err) {
      // Do not spam duplicate incidents when requireNextcloudConn or local emergency controls rejected locally.
      if (err?._localNeedsReauth) throw err;
      if (['NEXTCLOUD_SUSPENDED', 'NEXTCLOUD_BACKGROUND_PAUSED', 'NEXTCLOUD_MANUAL_MODE', 'NEXTCLOUD_ADAPTIVE_BACKOFF', 'UPSTREAM_QUEUE_FULL'].includes(String(err?.code || ''))) {
        throw err;
      }
      const cls = classifyNextcloudError(err);
      const subAuthAsAccess = cls.isAuth && (component === 'nextcloud_files' || component === 'nextcloud_talk');
      if (subAuthAsAccess) {
        err = new HttpError(403, 'Недостаточно прав в Nextcloud для этого ресурса', 'REMOTE_ACCESS_REQUIRED');
      }
      if (cls.isAuth && component === 'nextcloud') {
        try { updateIntegrationStatus(db, userId, 'nextcloud', 'needs_reauth', err.message); } catch { /* ignore */ }
      }
      if (cls.temporary) {
        recordEmployeeIncident(workDb || db, {
          employeeId: null,
          component: 'nextcloud',
          category: cls.category,
          severity: cls.severity,
          message: err?.message || cls.defaultMessage,
          errorCode: cls.errorCode,
        });
      } else {
        recordEmployeeIncident(workDb || db, {
          employeeId: userId,
          component,
          category: subAuthAsAccess ? 'access_denied' : cls.category,
          severity: subAuthAsAccess ? 'medium' : cls.severity,
          message: err?.message || cls.defaultMessage,
          errorCode: subAuthAsAccess ? 'REMOTE_ACCESS_REQUIRED' : cls.errorCode,
        });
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
      recordEmployeeIncident(workDb || db, {
        employeeId: userId,
        component: 'google_drive',
        category: err?.code === 'INTEGRATION_REAUTH_REQUIRED' ? 'auth_expired' : 'integration_error',
        severity: err?.code === 'INTEGRATION_REAUTH_REQUIRED' ? 'high' : 'medium',
        message: err?.message || 'Ошибка Google Drive',
        errorCode: err?.code || String(err?.status || ''),
      });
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

  async function fetchCachedTalkRooms(userId, conn, { force = false, priority = 'interactive', component = 'talk_rooms' } = {}) {
    const ncSettings = getNextcloudControlSettings(db);
    const cacheTtlMs = Math.max(10_000, ncSettings.talkPollIntervalSeconds * 1000);
    const cacheKey = `u:${userId}:rooms:${conn.baseUrl}`;
    const cached = roomsCache.get(cacheKey);
    if (!force && cached) return cached.rooms;
    return singleFlight.run(cacheKey, async () => {
      const res = await withNextcloudGuard(userId, () => listTalkRooms(conn, cfg, {
        etag: cached?.etag || '',
        priority,
        db,
        employeeId: userId,
        component,
      }), 'nextcloud_talk');
      if (res.notModified && cached) {
        roomsCache.set(cacheKey, cached, cacheTtlMs);
        return cached.rooms;
      }
      roomsCache.set(cacheKey, { rooms: res.rooms, etag: res.etag || '' }, cacheTtlMs);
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

  route('GET', '/api/integrations', {}, async ({ user }) => {
    syncCentralGoogleConfig();
    await ensureAutoConnectedNextcloud(user);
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
        nextcloudPolicy: getClientNextcloudPolicy(db),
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

  function readIntegrationDiagnosticsSummary(req, user) {
    syncCentralGoogleConfig();
    let fallbackUri = '';
    try {
      const proto = isHttpsRequest(cfg, req) ? 'https' : 'http';
      const host = getRequestHost(cfg, req);
      if (host) fallbackUri = `${proto}://${host}/api/v1/integrations/google/callback`;
    } catch { /* ignore */ }
    const googleAdmin = getPublicAdminGoogleConfig(db, cfg, fallbackUri);
    const counts = {
      nextcloud: { connected: 0, error: 0 },
      google_drive: { connected: 0, error: 0 },
    };
    try {
      for (const row of db.all('SELECT provider, status, COUNT(*) AS cnt FROM user_integrations GROUP BY provider, status')) {
        const bucket = counts[row.provider];
        if (!bucket) continue;
        const n = Number(row.cnt || 0);
        if (row.status === 'connected') bucket.connected += n;
        else bucket.error += n;
      }
    } catch { /* ignore if schema incomplete */ }
    const myInt = listPublicIntegrations(db, user.id);
    const ncCfg = cfg.integrations?.nextcloud || {};
    return {
      google: {
        configured: Boolean(googleAdmin.configured),
        pickerEnabled: Boolean(googleAdmin.pickerEnabled),
        source: googleAdmin.source || 'none',
        redirectUri: googleAdmin.redirectUri || '',
        connectedUsers: counts.google_drive.connected,
        errorUsers: counts.google_drive.error,
        adminAccount: myInt.google_drive || null,
      },
      nextcloud: {
        defaultBaseUrl: ncCfg.defaultBaseUrl || '',
        allowedHosts: ncCfg.allowedHosts instanceof Set ? [...ncCfg.allowedHosts] : (Array.isArray(ncCfg.allowedHosts) ? ncCfg.allowedHosts : []),
        lockLoginName: Boolean(ncCfg.lockLoginName),
        lockBaseUrl: Boolean(ncCfg.lockBaseUrl),
        connectedUsers: counts.nextcloud.connected,
        errorUsers: counts.nextcloud.error,
        adminAccount: myInt.nextcloud || null,
      },
    };
  }

  route('GET', '/api/admin/integrations/diagnostics', { roles: ['super_admin', 'admin'] }, ({ req, user }) =>
    readIntegrationDiagnosticsSummary(req, user));

  route('POST', '/api/admin/integrations/self-test', { roles: ['super_admin', 'admin'], maxBodyBytes: 8 * 1024 }, async ({ req, user, body, ip, userAgent }) => {
    authLimiter.check(`admin-integ-test:${user.id}`);
    rejectUnknownFields(body || {}, ['nextcloudUrl', 'probeRemote']);
    const probeRemote = body?.probeRemote !== false;
    const summary = readIntegrationDiagnosticsSummary(req, user);
    const rawAllowed = cfg.integrations.nextcloud.allowedHosts;
    const ncAllowedHosts = rawAllowed?.size
      ? new Set(rawAllowed)
      : (rawAllowed?.length ? new Set(rawAllowed) : null);

    // 1. Nextcloud live server & admin-account probe
    const nextcloud = {
      configured: Boolean(summary.nextcloud.defaultBaseUrl || summary.nextcloud.allowedHosts.length || summary.nextcloud.adminAccount),
      baseUrl: '',
      reachable: null,
      installed: null,
      version: '',
      accountOk: null,
      talkInstalled: null,
      error: '',
    };
    try {
      const requestedNc = str(body?.nextcloudUrl || '', 'Nextcloud URL', { max: 255 });
      const ncUrl = requestedNc
        ? resolveNextcloudBaseUrl(requestedNc)
        : (summary.nextcloud.adminAccount?.baseUrl || summary.nextcloud.defaultBaseUrl || '');
      if (ncUrl) {
        nextcloud.baseUrl = ncUrl;
        if (probeRemote) {
          const stRes = await governedNextcloudRequest(`${ncUrl}/status.php`, cfg, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            allowedHosts: ncAllowedHosts,
            timeoutMs: 6000,
            maxBytes: 128 * 1024,
            priority: 'interactive',
            component: 'admin_probe',
            employeeId: user.id,
            db,
          });
          nextcloud.reachable = stRes.status >= 200 && stRes.status < 400;
          if (stRes.status === 200) {
            const stData = JSON.parse(stRes.body.toString('utf8') || '{}');
            nextcloud.installed = Boolean(stData.installed);
            nextcloud.version = String(stData.versionstring || stData.version || '').slice(0, 48);
          } else {
            nextcloud.error = `HTTP ${stRes.status}`;
          }
          const ncConn = getIntegrationWithSecrets(db, cfg, user.id, 'nextcloud');
          if (ncConn?.decryptError) {
            nextcloud.accountOk = false;
            nextcloud.decryptError = true;
            nextcloud.errorCode = 'INTEGRATION_DECRYPT_ERROR';
            nextcloud.error = ncConn.lastError || 'Локальная ошибка расшифровки учётных данных Nextcloud';
          } else if (ncConn?.accessSecret) {
            try {
              const prof = await fetchNextcloudProfileAndCapabilities({
                baseUrl: ncConn.baseUrl,
                loginName: ncConn.loginName,
                appPassword: ncConn.accessSecret,
              }, cfg, { db, employeeId: user.id, component: 'admin_probe' });
              updateIntegrationStatus(db, user.id, 'nextcloud', 'connected', '', prof.capabilities);
              resolveIntegrationIncidents(workDb || db, {
                employeeId: user.id,
                provider: 'nextcloud',
                scope: 'auth',
                reason: 'Подключение Nextcloud подтверждено проверкой',
              });
              nextcloud.accountOk = true;
              nextcloud.talkInstalled = Boolean(prof.capabilities?.talkInstalled);
            } catch (accErr) {
              nextcloud.accountOk = false;
              nextcloud.error = String(accErr?.message || 'Nextcloud account check failed').slice(0, 200);
            }
          }
        }
      }
    } catch (err) {
      nextcloud.reachable = false;
      nextcloud.error = String(err?.message || 'Nextcloud check failed').slice(0, 200);
    }

    // 2. Google OAuth discovery & Drive user-account probe
    const google = {
      configured: summary.google.configured,
      pickerEnabled: summary.google.pickerEnabled,
      reachable: null,
      accountOk: null,
      accountEmail: summary.google.adminAccount?.accountEmail || '',
      error: '',
    };
    try {
      if (probeRemote) {
        const discUrl = String(
          cfg.integrations.google?.oauthDiscoveryUrl
          || process.env.GOOGLE_OAUTH_DISCOVERY_URL
          || 'https://accounts.google.com/.well-known/openid-configuration'
        );
        const gRes = await safeOutboundRequest(discUrl, cfg, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          timeoutMs: 6000,
          maxBytes: 256 * 1024,
        });
        if (gRes.status === 200) {
          const disc = JSON.parse(gRes.body.toString('utf8') || '{}');
          google.reachable = Boolean(disc.authorization_endpoint && disc.token_endpoint);
          if (!google.reachable) google.error = 'Invalid OAuth discovery metadata';
        } else {
          google.reachable = false;
          google.error = `HTTP ${gRes.status}`;
        }
        const gConn = getIntegrationWithSecrets(db, cfg, user.id, 'google_drive');
        if (gConn?.decryptError) {
          google.accountOk = false;
          google.decryptError = true;
          google.errorCode = 'INTEGRATION_DECRYPT_ERROR';
          google.error = gConn.lastError || 'Локальная ошибка расшифровки учётных данных Google Drive';
        } else if (gConn?.accessSecret) {
          try {
            const profile = await withGoogleCall(user.id, c => fetchGoogleUserInfo(c.accessSecret, cfg));
            updateIntegrationStatus(db, user.id, 'google_drive', 'connected', '');
            resolveIntegrationIncidents(workDb || db, {
              employeeId: user.id,
              provider: 'google_drive',
              scope: 'all',
              reason: 'Подключение Google Drive подтверждено проверкой',
            });
            google.accountOk = true;
            google.accountEmail = profile?.email || google.accountEmail;
          } catch (accErr) {
            google.accountOk = false;
            google.error = String(accErr?.message || 'Google account check failed').slice(0, 200);
          }
        }
      }
    } catch (err) {
      google.reachable = false;
      google.error = String(err?.message || 'Google OAuth check failed').slice(0, 200);
    }

    const ok = Boolean(
      (!nextcloud.baseUrl || nextcloud.reachable !== false)
      && (!google.configured || google.reachable !== false)
      && nextcloud.accountOk !== false
      && google.accountOk !== false
    );
    audit(user, 'system.integrations_self_test', 'integration', 'diagnostics', ok ? 'success' : 'failure', ip, userAgent, {
      ncConfigured: nextcloud.configured,
      ncReachable: nextcloud.reachable,
      googleConfigured: google.configured,
      googleReachable: google.reachable,
    });
    return {
      ok,
      checkedAt: new Date().toISOString(),
      nextcloud,
      google,
      summary,
    };
  });

  async function applyPreconfiguredNextcloudCheck({
    userId,
    targetEmail,
    baseUrl,
    loginName,
    password,
    enforceEmailMatch = false,
  }) {
    const cleanEmail = String(targetEmail || '').trim().toLowerCase();
    const cleanLogin = String(loginName || cleanEmail).trim();
    const prevRow = db.get(
      "SELECT status, account_id, last_sync_at, last_checked_at, capabilities_json FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'",
      userId
    );
    const wasPreviouslyConnected = Boolean(
      prevRow?.status === 'connected' && (prevRow?.last_sync_at || prevRow?.last_checked_at)
    );
    // Preserve previously verified Nextcloud UID (account_id) instead of overwriting it with email loginName
    // (prevents WebDAV 403 REMOTE_ACCESS_REQUIRED on /remote.php/dav/files/<uid>/ during transient errors).
    const preservedAccountId = String(prevRow?.account_id || '').trim() || cleanLogin;
    // 1. Always persist encrypted credentials BEFORE attempting live verification,
    // so temporary upstream errors can never lose saved credentials or metadata.
    const persisted = upsertIntegration(db, cfg, {
      userId,
      provider: 'nextcloud',
      baseUrl,
      authType: 'admin_preconfigured',
      accountId: preservedAccountId,
      loginName: cleanLogin,
      accountEmail: cleanEmail,
      accountName: '',
      accessSecret: password,
      preserveMetadataIfEmpty: true,
      capabilities: {},
      status: 'connected',
      lastError: '',
      lastCheckedAt: null,
    });
    try {
      const profile = await fetchNextcloudProfileAndCapabilities({
        baseUrl,
        loginName: cleanLogin,
        appPassword: password,
      }, cfg, { priority: 'interactive', db, employeeId: userId, component: 'auth' });
      if (enforceEmailMatch && cfg.integrations.nextcloud.lockLoginName) {
        const matched = [profile.loginName, profile.accountId, profile.accountEmail]
          .map(v => String(v || '').trim().toLowerCase())
          .filter(Boolean)
          .includes(cleanLogin.toLowerCase());
        if (!matched) {
          throw new HttpError(
            403,
            'Аккаунт Nextcloud должен совпадать с логином сотрудника Smart Tech PM',
            'NEXTCLOUD_LOGIN_MISMATCH'
          );
        }
      }
      const saved = upsertIntegration(db, cfg, {
        userId,
        provider: 'nextcloud',
        baseUrl: profile.baseUrl,
        authType: 'admin_preconfigured',
        accountId: profile.accountId,
        loginName: profile.loginName,
        accountEmail: profile.accountEmail || cleanEmail,
        accountName: profile.accountName,
        accessSecret: password,
        capabilities: profile.capabilities,
        status: 'connected',
        lastError: '',
      });
      resolveIntegrationIncidents(workDb || db, {
        employeeId: userId,
        provider: 'nextcloud',
        scope: 'auth',
        reason: 'Подключение Nextcloud подтверждено',
      });
      return {
        ok: true,
        connected: true,
        needsCloudApproval: false,
        temporary: false,
        reasonCode: '',
        message: '',
        integration: saved,
      };
    } catch (err) {
      const temporary = isTemporaryUpstreamErr(err);
      const reasonCode = String(err?.code || 'UPSTREAM_ERROR');
      const needsCloudApproval = !temporary && (reasonCode === 'INTEGRATION_REAUTH_REQUIRED' || reasonCode === 'NEXTCLOUD_LOGIN_MISMATCH');
      // Preserve 'connected' for already-verified employees during temporary upstream 429/503/timeout
      // outages without falsely promoting never-verified or previously-reauth accounts to 'connected'.
      const keepConnected = temporary && wasPreviouslyConnected;
      const nextStatus = needsCloudApproval ? 'needs_reauth' : (keepConnected ? 'connected' : 'error');
      const message = String(err?.message || 'Не удалось проверить подключение Nextcloud').slice(0, 280);
      if (temporary) {
        const isRl = Number(err?.status) === 429 || reasonCode === 'UPSTREAM_RATE_LIMIT';
        let capsObj = {};
        try {
          const existingRow = db.get("SELECT capabilities_json FROM user_integrations WHERE user_id = ? AND provider = 'nextcloud'", userId);
          capsObj = JSON.parse(existingRow?.capabilities_json || prevRow?.capabilities_json || '{}') || {};
        } catch { capsObj = {}; }
        capsObj._monitoring = {
          ...(capsObj._monitoring || {}),
          authStatus: keepConnected ? 'valid' : (prevRow?.status === 'needs_reauth' ? 'unknown' : 'valid'),
          serviceStatus: isRl ? 'rate_limited' : 'temporarily_unavailable',
          temporary: true,
          errorCode: reasonCode,
          retryAfterSec: Number(err?.retryAfterSec || 0),
          checkedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
        };
        try { updateIntegrationStatus(db, userId, 'nextcloud', nextStatus, message, capsObj); } catch { /* ignore */ }
      } else {
        // Update status without destroying previously discovered capabilities/accountName or encrypted credentials.
        try { updateIntegrationStatus(db, userId, 'nextcloud', nextStatus, message); } catch { /* ignore */ }
      }
      const saved = listPublicIntegrations(db, userId).nextcloud || persisted;
      return {
        ok: true,
        connected: false,
        needsCloudApproval,
        temporary,
        retryAfterSec: Number(err?.retryAfterSec || 0),
        reasonCode,
        message,
        integration: saved,
      };
    }
  }

  route('GET', '/api/admin/integrations/nextcloud/users', { roles: ['super_admin'] }, () => {
    const users = workDb.all(
      `SELECT id, name, email, access, active, COALESCE(account_status, 'active') AS accountStatus
       FROM users
       WHERE deleted_at IS NULL
       ORDER BY name, id`
    );
    const ncRows = db.all(
      `SELECT user_id, status, auth_type, base_url, login_name, account_name, account_email, last_error, last_checked_at,
              CASE WHEN access_secret_enc IS NOT NULL AND access_secret_enc != '' THEN 1 ELSE 0 END AS has_password
       FROM user_integrations
       WHERE provider = 'nextcloud'`
    );
    const byUid = new Map(ncRows.map(r => [Number(r.user_id), r]));
    return {
      defaultBaseUrl: cfg.integrations.nextcloud.defaultBaseUrl || '',
      users: users.map(u => {
        const nc = byUid.get(Number(u.id));
        return {
          userId: Number(u.id),
          name: u.name || '',
          email: u.email || '',
          access: u.access || 'employee',
          active: Boolean(u.active),
          accountStatus: u.accountStatus || 'active',
          configured: Boolean(nc?.has_password),
          connected: Boolean(nc?.has_password && nc.status === 'connected' && nc.last_checked_at),
          status: nc?.status || 'disconnected',
          authType: nc?.auth_type || '',
          baseUrl: nc?.base_url || '',
          loginName: nc?.login_name || '',
          lastError: nc?.last_error || '',
          lastCheckedAt: nc?.last_checked_at || null,
        };
      }),
    };
  });

  route('GET', '/api/admin/integrations/nextcloud/users/:id', { roles: ['super_admin'] }, ({ params }) => {
    const userId = Number(params.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      throw new HttpError(400, 'Некорректный сотрудник');
    }
    const target = db.get('SELECT id, email FROM users WHERE id = ?', userId);
    if (!target) {
      throw new HttpError(404, 'Сотрудник не найден');
    }
    const row = db.get(
      `SELECT status, auth_type, base_url, login_name, account_name, account_email, last_error, last_checked_at,
              CASE WHEN access_secret_enc IS NOT NULL AND access_secret_enc != '' THEN 1 ELSE 0 END AS has_password
       FROM user_integrations
       WHERE user_id = ? AND provider = 'nextcloud'`,
      userId
    );
    return {
      userId,
      configured: Boolean(row?.has_password),
      connected: Boolean(row?.has_password && row.status === 'connected' && row.last_checked_at),
      status: row?.status || 'disconnected',
      authType: row?.auth_type || '',
      baseUrl: row?.base_url || '',
      loginName: row?.login_name || '',
      accountName: row?.account_name || '',
      accountEmail: row?.account_email || '',
      lastError: row?.last_error || '',
      lastCheckedAt: row?.last_checked_at || null,
    };
  });

  route('PUT', '/api/admin/integrations/nextcloud/users/:id', { roles: ['super_admin'], maxBodyBytes: 8 * 1024 }, async ({ user, params, body, ip, userAgent }) => {
    authLimiter.check(`nc-admin-set:${user.id}`);
    rejectUnknownFields(body || {}, ['loginName', 'password', 'verifyNow']);
    const userId = Number(params.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      throw new HttpError(400, 'Некорректный сотрудник');
    }
    const target = db.get('SELECT id, email FROM users WHERE id = ?', userId);
    if (!target) {
      throw new HttpError(404, 'Сотрудник не найден');
    }
    const existingNc = getIntegrationWithSecrets(db, cfg, userId, 'nextcloud');
    const rawPassword = body?.password;
    let password = '';
    if (rawPassword !== undefined && rawPassword !== null && rawPassword !== '') {
      if (typeof rawPassword !== 'string') {
        throw new HttpError(400, 'Поле «Nextcloud password» заполнено неверно');
      }
      password = rawPassword.replace(/\0/g, '');
      if (password.length > 512) {
        throw new HttpError(400, 'Поле «Nextcloud password» длиннее 512 символов');
      }
    } else if (existingNc && !existingNc.decryptError && existingNc.accessSecret) {
      password = existingNc.accessSecret;
    } else {
      throw new HttpError(400, 'Поле «Nextcloud password» обязательно');
    }
    const targetEmail = String(target.email || '').trim().toLowerCase();
    const customLogin = str(body?.loginName || '', 'Nextcloud login', { max: 190 }).trim();
    const existingLogin = String(existingNc?.loginName || '').trim();
    const effectiveLogin = customLogin || existingLogin || targetEmail;
    if (!effectiveLogin) {
      throw new HttpError(409, 'У сотрудника отсутствует логин или email для входа в Nextcloud');
    }
    const baseUrl = resolveNextcloudBaseUrl(existingNc?.baseUrl || '');
    let result;
    if (body?.verifyNow === false) {
      const saved = upsertIntegration(db, cfg, {
        userId,
        provider: 'nextcloud',
        baseUrl,
        authType: 'admin_preconfigured',
        accountId: String(existingNc?.accountId || '').trim() || effectiveLogin,
        loginName: effectiveLogin,
        accountEmail: targetEmail,
        accountName: '',
        accessSecret: password,
        preserveMetadataIfEmpty: true,
        capabilities: {},
        status: 'connected',
        lastError: '',
        lastCheckedAt: null,
      });
      result = { ok: true, connected: false, needsCloudApproval: false, reasonCode: 'PENDING_VERIFY', message: 'Ожидает проверки подключения Nextcloud', integration: saved };
    } else {
      result = await applyPreconfiguredNextcloudCheck({
        userId,
        targetEmail,
        baseUrl,
        loginName: effectiveLogin,
        password,
        enforceEmailMatch: !customLogin,
      });
    }
    clearUserCaches(userId);
    audit(user, 'system.nextcloud_user_credentials_updated', 'integration', 'nextcloud', result.connected ? 'success' : 'failure', ip, userAgent, {
      targetUserId: userId,
      baseUrl,
      loginName: effectiveLogin,
      connected: result.connected,
      reasonCode: result.reasonCode || '',
    });
    return result;
  });

  route('POST', '/api/admin/integrations/nextcloud/users/:id/verify', { roles: ['super_admin'], maxBodyBytes: 4 * 1024 }, async ({ user, params, body, ip, userAgent }) => {
    authLimiter.check(`nc-admin-verify:${user.id}`);
    rejectUnknownFields(body || {}, []);
    const userId = Number(params.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      throw new HttpError(400, 'Некорректный сотрудник');
    }
    const target = db.get('SELECT id, email FROM users WHERE id = ?', userId);
    if (!target) {
      throw new HttpError(404, 'Сотрудник не найден');
    }
    const conn = getIntegrationWithSecrets(db, cfg, userId, 'nextcloud');
    if (conn?.decryptError) {
      throw new HttpError(409, conn.lastError || 'Локальная ошибка расшифровки учётных данных Nextcloud (проверьте ключ шифрования)', 'INTEGRATION_DECRYPT_ERROR');
    }
    if (!conn || !conn.accessSecret) {
      throw new HttpError(409, 'Пароль Nextcloud для сотрудника не сохранён', 'INTEGRATION_NOT_CONFIGURED');
    }
    const targetEmail = String(target.email || '').trim().toLowerCase();
    const effectiveLogin = String(conn.loginName || targetEmail).trim();
    const baseUrl = conn.baseUrl || resolveNextcloudBaseUrl();
    const result = await applyPreconfiguredNextcloudCheck({
      userId,
      targetEmail,
      baseUrl,
      loginName: effectiveLogin,
      password: conn.accessSecret,
      enforceEmailMatch: false,
    });
    clearUserCaches(userId);
    audit(user, 'system.nextcloud_user_credentials_verified', 'integration', 'nextcloud', result.connected ? 'success' : 'failure', ip, userAgent, {
      targetUserId: userId,
      baseUrl,
      loginName: effectiveLogin,
      connected: result.connected,
      reasonCode: result.reasonCode || '',
    });
    return result;
  });

  route('POST', '/api/integrations/nextcloud/login/start', { maxBodyBytes: 8 * 1024 }, async ({ user, body, ip, userAgent }) => {
    authLimiter.check(`nc-auth:${user.id}`);
    rejectUnknownFields(body, ['baseUrl']);
    const rawUrl = resolveNextcloudBaseUrl(body.baseUrl);
    const started = await startNextcloudLoginFlow(rawUrl, cfg, { db, employeeId: user.id });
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
    }, cfg, { db, employeeId: user.id });
    if (polled.pending) return { status: 'pending' };
    const consumedState = readFlowState(db, cfg, { token: flowId, userId: user.id, provider: 'nextcloud', consume: true });
    if (!consumedState) {
      throw new HttpError(409, 'Сессия подключения Nextcloud уже завершена другим запросом.', 'FLOW_ALREADY_CONSUMED');
    }
    const profile = await fetchNextcloudProfileAndCapabilities({
      baseUrl: polled.baseUrl,
      loginName: polled.loginName,
      appPassword: polled.appPassword,
    }, cfg, { db, employeeId: user.id, component: 'auth' });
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
    resolveIntegrationIncidents(workDb || db, {
      employeeId: user.id,
      provider: 'nextcloud',
      scope: 'auth',
      reason: 'Вход в Nextcloud выполнен успешно',
    });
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
    if (conn?.decryptError) {
      throw new HttpError(409, conn.lastError || 'Локальная ошибка расшифровки учётных данных Nextcloud (проверьте ключ шифрования)', 'INTEGRATION_DECRYPT_ERROR');
    }
    if (!conn || !conn.accessSecret) {
      throw new HttpError(409, 'Nextcloud не подключён', 'INTEGRATION_NOT_CONNECTED');
    }
    try {
      const profile = await fetchNextcloudProfileAndCapabilities({
        baseUrl: conn.baseUrl,
        loginName: conn.loginName,
        appPassword: conn.accessSecret,
      }, cfg, { priority: 'interactive', useCapabilitiesCache: false, db, employeeId: user.id, component: 'auth' });
      updateIntegrationStatus(db, user.id, 'nextcloud', 'connected', '', profile.capabilities);
      clearUserCaches(user.id);
      resolveIntegrationIncidents(workDb || db, {
        employeeId: user.id,
        provider: 'nextcloud',
        scope: 'auth',
        reason: 'Подключение Nextcloud подтверждено',
      });
      return { ok: true, integration: listPublicIntegrations(db, user.id).nextcloud };
    } catch (err) {
      const cls = classifyNextcloudError(err);
      if (cls.temporary) {
        const keepStatus = conn.status === 'connected' ? 'connected' : 'error';
        const capsObj = {
          ...(conn.capabilities || {}),
          _monitoring: {
            ...(conn.capabilities?._monitoring || {}),
            authStatus: conn.status === 'needs_reauth' ? 'needs_reauth' : 'valid',
            serviceStatus: cls.serviceStatus,
            temporary: true,
            errorCode: cls.errorCode,
            retryAfterSec: cls.retryAfterSec,
            checkedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
          },
        };
        updateIntegrationStatus(db, user.id, 'nextcloud', keepStatus, err.message, capsObj);
      } else {
        const nextStatus = cls.isAuth ? 'needs_reauth' : (cls.kind === 'access_denied' && conn.status === 'connected' ? 'connected' : 'error');
        updateIntegrationStatus(db, user.id, 'nextcloud', nextStatus, err.message);
      }
      throw err;
    }
  });

  route('DELETE', '/api/integrations/nextcloud', {}, async ({ user, ip, userAgent }) => {
    const conn = getIntegrationWithSecrets(db, cfg, user.id, 'nextcloud');
    if (conn && conn.authType !== 'admin_preconfigured') {
      await revokeNextcloudAppPassword(conn, cfg, { db, employeeId: user.id });
    }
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
      resolveIntegrationIncidents(workDb || db, {
        employeeId: targetUser.id,
        provider: 'google_drive',
        scope: 'all',
        reason: 'Подключение Google Drive выполнено успешно',
      });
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
      resolveIntegrationIncidents(workDb || db, {
        employeeId: user.id,
        provider: 'google_drive',
        scope: 'all',
        reason: 'Подключение Google Drive подтверждено',
      });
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
    const ncSettings = getNextcloudControlSettings(db);
    const filesCacheTtlMs = Math.max(15_000, ncSettings.filesRefreshIntervalSeconds * 1000);
    let conn = await requireNextcloudConn(user);
    const normPath = normalizeNextcloudPath(url.searchParams.get('path') || '/');
    const query = str(url.searchParams.get('q') || '', 'Поиск', { max: 120 });
    const force = url.searchParams.get('force') === '1';
    const cacheKey = `u:${user.id}:nc-files:${conn.baseUrl}:${normPath}:${query}`;
    if (!force) {
      const hit = metaCache.get(cacheKey);
      if (hit) return hit;
    }
    const fetchFilesWithUidHeal = async () => {
      const invoke = c => (query
        ? searchNextcloudFiles(c, cfg, { query, folderPath: normPath, db, employeeId: user.id })
        : listNextcloudFiles(c, cfg, normPath, { db, employeeId: user.id }).then(r => ({ ...r, searchMode: 'browse' })));
      try {
        return await invoke(conn);
      } catch (err) {
        // Self-heal stale email-as-UID WebDAV 403 once by fetching the authoritative Nextcloud UID from /cloud/user.
        if (err?.code === 'REMOTE_ACCESS_REQUIRED' && conn.accountId && conn.loginName && conn.accountId === conn.loginName && conn.loginName.includes('@')) {
          try {
            const prof = await fetchNextcloudProfileAndCapabilities({
              baseUrl: conn.baseUrl,
              loginName: conn.loginName,
              appPassword: conn.accessSecret,
            }, cfg, { priority: 'interactive', useCapabilitiesCache: true, db, employeeId: user.id, component: 'auth' });
            if (prof.accountId && prof.accountId !== conn.accountId) {
              db.run("UPDATE user_integrations SET account_id = ? WHERE user_id = ? AND provider = 'nextcloud'", prof.accountId, user.id);
              conn = { ...conn, accountId: prof.accountId };
              return await invoke(conn);
            }
          } catch { /* fall through to original error */ }
        }
        throw err;
      }
    };
    const result = await singleFlight.run(cacheKey, () =>
      withNextcloudGuard(user.id, fetchFilesWithUidHeal, 'nextcloud_files')
    );
    return metaCache.set(cacheKey, { ...result, baseUrl: conn.baseUrl }, filesCacheTtlMs);
  });

  route('GET', '/api/integrations/nextcloud/files/content', {}, async ({ res, user, url, ip, userAgent }) => {
    filesLimiter.check(`nc-file-dl:${user.id}`);
    const conn = await requireNextcloudConn(user);
    const filePath = normalizeNextcloudPath(url.searchParams.get('path') || '');
    const mode = url.searchParams.get('mode') === 'preview' ? 'preview' : 'download';
    const fileId = str(url.searchParams.get('fileId') || '', 'fileId', { max: 80 });
    const up = await withNextcloudGuard(user.id, () => openNextcloudFileStream(conn, cfg, { filePath, mode, fileId, db, employeeId: user.id }), 'nextcloud_files');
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

  async function storeCloudAttachment({ user, provider, remoteId, targetType, projectId, taskId,
    commentId, ownerUserId, docScope, webUrl, previewUrl, name, openDownload, ip, userAgent }) {
    const match = [provider, remoteId, targetType, projectId, taskId, commentId, ownerUserId, docScope];
    const findLink = (lock = false) => workDb.get(
      `SELECT * FROM external_file_links WHERE provider = ? AND remote_file_id = ?
       AND target_type = ? AND project_id <=> ? AND task_id <=> ? AND comment_id <=> ?
       AND owner_user_id <=> ? AND doc_scope = ? AND (provider <> 'nextcloud' OR web_url = ?) LIMIT 1${lock ? ' FOR UPDATE' : ''}`, ...match, webUrl
    );
    const format = row => ({
      ...formatExternalFileLink(row),
      ...(provider === 'nextcloud' ? { path: row.preview_url } : {}),
    });
    const existing = findLink();
    if (existing?.internal_file_id) return { attachment: format(existing), alreadyAttached: true };
    const download = await openDownload();
    let concurrent;
    let storedLink;
    try {
      await handleStreamingUpload(workDb, cfg, download.stream, user, {
        rawFilename: download.exportedPdf && !/\.pdf$/i.test(name) ? name + '.pdf' : name,
        declaredBytes: Number(download.contentLength) || null,
        ip, userAgent,
        onStored(file) {
          // A locking read in the file transaction serializes competing imports of this target.
          const prior = findLink(true);
          if (prior?.internal_file_id) {
            concurrent = prior;
            throw new Error('Attachment already stored');
          }
          if (prior) {
            workDb.run('UPDATE external_file_links SET internal_file_id=?, file_name=?, mime_type=?, size_bytes=? WHERE id=?',
              file.id, file.name, file.mimeType, file.sizeBytes, prior.id);
          } else {
            workDb.run(`INSERT INTO external_file_links (provider, remote_file_id, target_type, project_id, task_id,
              comment_id, owner_user_id, doc_scope, web_url, preview_url, file_name, mime_type, size_bytes, internal_file_id, attached_by)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              ...match, webUrl, previewUrl, file.name, file.mimeType, file.sizeBytes, file.id, user.id);
          }
          storedLink = findLink(true);
        },
      });
    } catch (err) {
      if (concurrent) return { attachment: format(concurrent), alreadyAttached: true };
      throw err;
    } finally {
      download.destroy?.();
    }
    return { attachment: format(storedLink), alreadyAttached: Boolean(existing), imported: true };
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
    const result = await storeCloudAttachment({
      provider: 'google_drive', user, targetType, projectId, taskId, commentId, ownerUserId, docScope, ip, userAgent,
      remoteId: meta.fileId, name: meta.name, webUrl: safeWebUrl, previewUrl: safePreviewUrl,
      openDownload: () => withGoogleCall(user.id, conn => downloadGoogleFile(conn.accessSecret, cfg, fileId, { mimeType: meta.mimeType })),
    });
    if (result.imported) audit(user, 'integration.google_attach', targetType, String(commentId || taskId || projectId || ownerUserId || result.attachment.id), 'success', ip, userAgent, {
      fileId: meta.fileId,
      fileName: meta.name,
      docScope,
      internalFileId: result.attachment.internalFileId,
    });
    return result;
  });

  route('DELETE', '/api/integrations/google/attachments/:id', {}, ({ user, params, ip, userAgent }) => {
    const id = parseOptionalPositiveId(params.id, 'id');
    const row = workDb.get("SELECT * FROM external_file_links WHERE id = ? AND provider = 'google_drive'", id);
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
    const conn = await requireNextcloudConn(user);
    const meta = await withNextcloudGuard(user.id, () => statNextcloudFile(conn, cfg, normPath, { db, employeeId: user.id }), 'nextcloud_files');
    if (meta.isDir) {
      throw new HttpError(400, 'Нельзя прикрепить папку — выберите конкретный файл');
    }
    const remoteFileId = String(meta.fileId || meta.path || normPath).slice(0, 255);
    const safeWebUrl = String(meta.webUrl || '').slice(0, 1000);
    const storedPath = String(meta.path || normPath).slice(0, 1000);

    const result = await storeCloudAttachment({
      provider: 'nextcloud', user, targetType, projectId, taskId, commentId, ownerUserId, docScope, ip, userAgent,
      remoteId: remoteFileId, name: meta.name, webUrl: safeWebUrl, previewUrl: storedPath,
      openDownload: () => withNextcloudGuard(user.id, () => openNextcloudFileStream(conn, cfg, { filePath: storedPath, mode: 'download', fileId: remoteFileId, db, employeeId: user.id }), 'nextcloud_files'),
    });
    if (result.imported) audit(user, 'integration.nextcloud_attach', targetType, String(commentId || taskId || projectId || ownerUserId || result.attachment.id), 'success', ip, userAgent, {
      fileId: remoteFileId,
      fileName: result.attachment.name,
      path: storedPath,
      docScope,
      internalFileId: result.attachment.internalFileId,
    });
    return result;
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
    const source = String(url.searchParams.get('source') || '').trim().toLowerCase();
    const isUnreadPoll = source === 'unread_poll';
    const ncPolicy = getEffectiveNextcloudPolicy(getNextcloudControlSettings(db));
    if (isUnreadPoll && (!ncPolicy.allowBackground || !ncPolicy.unreadPollingEnabled)) {
      return {
        connected: false,
        available: false,
        pollingDisabled: true,
        status: 'paused',
        baseUrl: '',
        talkInstalled: false,
        capabilities: {},
        code: '',
        error: '',
        retryAfterSec: 0,
        rooms: [],
        newlyUnreadTalk: [],
        colleagues: [],
      };
    }
    if (!ncPolicy.allowInteractive) {
      return {
        connected: false,
        available: false,
        status: 'suspended',
        baseUrl: '',
        talkInstalled: false,
        capabilities: {},
        code: 'NEXTCLOUD_SUSPENDED',
        error: 'Весь трафик Nextcloud временно приостановлен администратором',
        retryAfterSec: 0,
        rooms: [],
        newlyUnreadTalk: [],
        colleagues: [],
      };
    }
    let ncConn = await ensureAutoConnectedNextcloud(user, { force, background: isUnreadPoll });
    const baseState = {
      connected: Boolean(ncConn && ncConn.status === 'connected'),
      available: false,
      status: ncConn?.status || 'disconnected',
      baseUrl: ncConn?.baseUrl || '',
      talkInstalled: Boolean(ncConn?.capabilities?.talkInstalled),
      capabilities: ncConn?.capabilities || {},
      code: !ncConn
        ? 'INTEGRATION_NOT_CONNECTED'
        : (ncConn.decryptError
          ? 'INTEGRATION_DECRYPT_ERROR'
          : (ncConn.status === 'needs_reauth' ? 'INTEGRATION_REAUTH_REQUIRED' : (ncConn.status === 'error' ? 'UPSTREAM_ERROR' : ''))),
      error: !ncConn
        ? ''
        : (ncConn.status === 'needs_reauth'
          ? (ncConn.lastError || 'Войдите в Nextcloud и выдайте доступ (или проверьте App Password)')
          : (ncConn.status === 'error' ? (ncConn.lastError || 'Nextcloud временно недоступен') : '')),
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
      const rooms = await fetchCachedTalkRooms(user.id, ncConn, {
        force,
        priority: isUnreadPoll ? 'background' : 'interactive',
        component: isUnreadPoll ? 'unread_poll' : 'talk_rooms',
      });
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
    const conn = await requireNextcloudConn(user, { requireTalk: true });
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
    const created = await withNextcloudGuard(user.id, () => createTalkRoom(conn, cfg, { roomType, invite, roomName, db, employeeId: user.id }), 'nextcloud_talk');
    roomsCache.deletePrefix(`u:${user.id}:`);
    audit(user, 'chat.talk_room_create', 'nextcloud_talk', created.token, 'success', ip, userAgent, { roomType });
    return { room: created };
  });

  route('GET', '/api/chat/talk/:token/messages', {}, async ({ user, params, url }) => {
    talkSyncLimiter.check(`talk-sync:${user.id}`);
    const conn = await requireNextcloudConn(user, { requireTalk: true });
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
          fetchTalkMessages(conn, cfg, { token, lookIntoFuture, limit, lastKnownMessageId: cursor, setReadMarker: false, db, employeeId: user.id }),
        'nextcloud_talk')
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
    const conn = await requireNextcloudConn(user, { requireTalk: true });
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
        const stat = await withNextcloudGuard(user.id, () => statNextcloudFile(conn, cfg, normPath, { db, employeeId: user.id }), 'nextcloud_files');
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
            db,
            employeeId: user.id,
          }),
        'nextcloud_files');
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
        sendTalkMessage(conn, cfg, { token: roomToken, message: messageToSend, replyTo: replyTo || null, referenceId, db, employeeId: user.id }),
      'nextcloud_talk');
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
    const conn = await requireNextcloudConn(user, { requireTalk: true });
    const token = str(params.token, 'token', { required: true, max: 128 });
    const lastReadMessage = Number(body.lastReadMessage || 0);
    if (!Number.isSafeInteger(lastReadMessage) || lastReadMessage <= 0) {
      throw new HttpError(400, 'Укажите корректный ID сообщения');
    }
    const result = await withNextcloudGuard(user.id, () => markTalkRead(conn, cfg, { token, lastReadMessage, db, employeeId: user.id }), 'nextcloud_talk');
    const nk = `u:${user.id}:notif:${conn.baseUrl}:${token}`;
    notifiedIdCache.set(nk, Math.max(Number(notifiedIdCache.get(nk) || 0), lastReadMessage));
    roomsCache.deletePrefix(`u:${user.id}:rooms:`);
    return { ok: true, ...result };
  });

  return { clearUserCaches };
}
