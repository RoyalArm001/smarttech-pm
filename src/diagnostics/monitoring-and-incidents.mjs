import crypto from 'node:crypto';
import { utcNowSql, utcShiftSql } from '../db/db.mjs';
import { ensureFreshGoogleConnection, listGoogleFiles } from '../integrations/integrations-google.mjs';
import { fetchNextcloudProfileAndCapabilities, listNextcloudFiles, listTalkRooms } from '../integrations/integrations-nextcloud.mjs';
import { getIntegrationWithSecrets, listPublicIntegrations, updateIntegrationStatus } from '../integrations/integrations-store.mjs';
import { SingleFlight, upstreamHostScheduler } from '../integrations/integrations-net.mjs';
import {
  bindNextcloudControlDb,
  getEffectiveNextcloudPolicy,
  getNextcloudControlSettings,
  getNextcloudRuntimeState,
} from '../integrations/nextcloud-control.mjs';
import { isAdminOrAbove, isMissingSchemaError, hasPermission } from '../auth/rbac.mjs';
import {
  buildPresenceSummary,
  canViewPresenceSessionDetails,
  canViewPresenceStatus,
  computePresenceMapForUsers,
  getPresenceSettings,
  PRESENCE_STATUS,
} from '../routes/presence.mjs';
import { HttpError, rejectUnknownFields, str } from '../core/validation.mjs';

export const INCIDENT_COMPONENTS = Object.freeze([
  'nextcloud', 'nextcloud_files', 'nextcloud_talk', 'google_drive',
  'auth', 'files', 'preview', 'tasks', 'projects', 'notifications', 'api', 'sync', 'system',
]);
export const INCIDENT_SEVERITIES = Object.freeze(['critical', 'high', 'medium', 'low']);
export const INCIDENT_STATUSES = Object.freeze(['new', 'investigating', 'in_progress', 'resolved', 'archived']);
const SEVERITY_RANK = Object.freeze({ low: 1, medium: 2, high: 3, critical: 4 });
const ACTIVE_INCIDENT_STATUSES = new Set(['new', 'investigating', 'in_progress']);
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

const singleFlight = new SingleFlight();

/**
 * Strips credentials, authorization headers, tokens, long secrets, and internal filesystem paths from error text.
 */
export function sanitizeErrorMessage(raw, maxLen = 600) {
  let s = String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return 'Неизвестная ошибка';
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]');
  s = s.replace(/(authorization|cookie|set-cookie|x-csrf-token)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
  s = s.replace(/(password|passwd|pass|secret|token|api_?key|access_token|refresh_token|app_password|private_key)\s*[:=]\s*["']?[^\s"'&;]+["']?/gi, '$1=[REDACTED]');
  s = s.replace(/https?:\/\/[^/\s@]+:[^/\s@]+@/gi, 'https://[REDACTED]@');
  s = s.replace(/[A-Za-z]:\\(?:Users|home|var|tmp|srv|app|AppS)[^\s"']+/g, '[PATH]');
  s = s.replace(/\/(?:home|var|tmp|etc|opt|srv|usr)\/[^\s"']+/g, '[PATH]');
  s = s.replace(/\b[0-9a-f]{48,}\b/gi, '[HEX_REDACTED]');
  return s.slice(0, maxLen);
}

export function getIntegrationMonitoringSettings(db) {
  const defaults = {
    enabled: true,
    checkIntervalSeconds: 3600,
    requestTimeoutMs: 5000,
    retryBackoffSeconds: 120,
    maxRetries: 2,
    notifySuperAdminOnFailure: true,
    incidentRetentionDays: 90,
    updatedBy: null,
    updatedAt: null,
  };
  try {
    const row = db.get('SELECT * FROM integration_monitoring_settings WHERE id = 1');
    if (!row) return defaults;
    let rawInterval = Number(row.check_interval_seconds) || 3600;
    // Safely upgrade untouched migration-018 default (300s) to the safer 3600s default
    // without touching any administrator-customized interval (updated_by IS NOT NULL).
    if (!row.updated_by && rawInterval === 300) {
      rawInterval = 3600;
      try {
        db.run('UPDATE integration_monitoring_settings SET check_interval_seconds = 3600 WHERE id = 1 AND updated_by IS NULL AND check_interval_seconds = 300');
      } catch { /* read-only or non-fatal */ }
    }
    return {
      enabled: Boolean(row.enabled),
      checkIntervalSeconds: Math.min(86400, Math.max(60, rawInterval)),
      requestTimeoutMs: Math.min(30000, Math.max(1000, Number(row.request_timeout_ms) || 5000)),
      retryBackoffSeconds: Math.min(86400, Math.max(30, Number(row.retry_backoff_seconds) || 120)),
      maxRetries: Math.min(10, Math.max(0, Number(row.max_retries ?? 2))),
      notifySuperAdminOnFailure: row.notify_super_admin_on_failure === undefined ? true : Boolean(row.notify_super_admin_on_failure),
      incidentRetentionDays: Math.min(3650, Math.max(7, Number(row.incident_retention_days) || 90)),
      updatedBy: row.updated_by ? Number(row.updated_by) : null,
      updatedAt: row.updated_at || null,
    };
  } catch {
    return defaults;
  }
}

export function saveIntegrationMonitoringSettings(db, user, input = {}) {
  const allowed = [
    'enabled', 'checkIntervalSeconds', 'requestTimeoutMs', 'retryBackoffSeconds',
    'maxRetries', 'notifySuperAdminOnFailure', 'incidentRetentionDays',
  ];
  rejectUnknownFields(input || {}, allowed);
  const cur = getIntegrationMonitoringSettings(db);
  const next = {
    enabled: input.enabled !== undefined ? (Boolean(input.enabled) ? 1 : 0) : (cur.enabled ? 1 : 0),
    checkIntervalSeconds: input.checkIntervalSeconds !== undefined
      ? Math.trunc(Number(input.checkIntervalSeconds))
      : cur.checkIntervalSeconds,
    requestTimeoutMs: input.requestTimeoutMs !== undefined
      ? Math.trunc(Number(input.requestTimeoutMs))
      : cur.requestTimeoutMs,
    retryBackoffSeconds: input.retryBackoffSeconds !== undefined
      ? Math.trunc(Number(input.retryBackoffSeconds))
      : cur.retryBackoffSeconds,
    maxRetries: input.maxRetries !== undefined
      ? Math.trunc(Number(input.maxRetries))
      : cur.maxRetries,
    notifySuperAdminOnFailure: input.notifySuperAdminOnFailure !== undefined
      ? (Boolean(input.notifySuperAdminOnFailure) ? 1 : 0)
      : (cur.notifySuperAdminOnFailure ? 1 : 0),
    incidentRetentionDays: input.incidentRetentionDays !== undefined
      ? Math.trunc(Number(input.incidentRetentionDays))
      : cur.incidentRetentionDays,
  };
  if (!Number.isInteger(next.checkIntervalSeconds) || next.checkIntervalSeconds < 60 || next.checkIntervalSeconds > 86400) {
    throw new HttpError(400, 'Интервал проверки интеграций должен быть от 60 до 86400 сек.');
  }
  if (!Number.isInteger(next.requestTimeoutMs) || next.requestTimeoutMs < 1000 || next.requestTimeoutMs > 30000) {
    throw new HttpError(400, 'Таймаут запроса должен быть от 1000 до 30000 мс');
  }
  if (!Number.isInteger(next.retryBackoffSeconds) || next.retryBackoffSeconds < 30 || next.retryBackoffSeconds > 86400) {
    throw new HttpError(400, 'Задержка повторной попытки должна быть от 30 до 86400 сек.');
  }
  if (!Number.isInteger(next.maxRetries) || next.maxRetries < 0 || next.maxRetries > 10) {
    throw new HttpError(400, 'Количество повторов должно быть от 0 до 10');
  }
  if (!Number.isInteger(next.incidentRetentionDays) || next.incidentRetentionDays < 7 || next.incidentRetentionDays > 3650) {
    throw new HttpError(400, 'Срок хранения журналов должен быть от 7 до 3650 дней');
  }
  const nowSql = utcNowSql();
  db.run(
    `INSERT OR IGNORE INTO integration_monitoring_settings (id) VALUES (1)`
  );
  db.run(
    `UPDATE integration_monitoring_settings
     SET enabled = ?, check_interval_seconds = ?, request_timeout_ms = ?, retry_backoff_seconds = ?,
         max_retries = ?, notify_super_admin_on_failure = ?, incident_retention_days = ?,
         updated_by = ?, updated_at = ?
     WHERE id = 1`,
    next.enabled,
    next.checkIntervalSeconds,
    next.requestTimeoutMs,
    next.retryBackoffSeconds,
    next.maxRetries,
    next.notifySuperAdminOnFailure,
    next.incidentRetentionDays,
    user?.id || null,
    nowSql
  );
  return getIntegrationMonitoringSettings(db);
}

/**
 * Records or deduplicates a sanitized employee technical error incident.
 * Never throws upstream so failed diagnostic writes cannot break employee workflows.
 */
export function recordEmployeeIncident(db, {
  employeeId = null,
  component = 'system',
  category = 'application_error',
  severity = 'medium',
  message = '',
  errorCode = '',
  correlationId = '',
  nowSql = utcNowSql(),
} = {}) {
  try {
    const cleanComponent = INCIDENT_COMPONENTS.includes(component) ? component : 'system';
    const cleanCategory = String(category || 'application_error').trim().slice(0, 48) || 'application_error';
    const cleanSeverity = INCIDENT_SEVERITIES.includes(severity) ? severity : 'medium';
    const cleanMsg = sanitizeErrorMessage(message, 1000);
    let cleanCode = String(errorCode || '').trim().slice(0, 64);
    let finalMsg = cleanMsg;
    // Consistency invariant: a temporary system-level upstream incident (rate limit, outage,
    // timeout, circuit breaker) MUST NEVER carry INTEGRATION_REAUTH_REQUIRED.
    if (['rate_limited', 'upstream_outage', 'upstream_timeout', 'circuit_breaker_open'].includes(cleanCategory)) {
      if (!cleanCode || cleanCode === 'INTEGRATION_REAUTH_REQUIRED' || cleanCode === 'NEXTCLOUD_CLOUD_APPROVAL_REQUIRED') {
        cleanCode = cleanCategory === 'rate_limited'
          ? 'UPSTREAM_RATE_LIMIT'
          : (cleanCategory === 'upstream_timeout'
            ? 'UPSTREAM_TIMEOUT'
            : (cleanCategory === 'circuit_breaker_open' ? 'UPSTREAM_CIRCUIT_OPEN' : 'UPSTREAM_UNAVAILABLE'));
      }
      if (/повторн\S*\s+авториз|reauth/i.test(finalMsg)) {
        finalMsg = cleanCategory === 'rate_limited'
          ? 'Nextcloud ограничил частоту запросов. Повторите позже.'
          : (cleanCategory === 'upstream_timeout'
            ? 'Превышено время ожидания ответа от сервера Nextcloud'
            : (cleanCategory === 'circuit_breaker_open'
              ? 'Защитная пауза подключений к Nextcloud (circuit breaker). Повторите позже.'
              : 'Сервер Nextcloud временно недоступен'));
      }
    }
    const cleanCorr = String(correlationId || crypto.randomBytes(6).toString('hex')).trim().slice(0, 64);
    const empId = Number.isInteger(Number(employeeId)) && Number(employeeId) > 0 ? Number(employeeId) : null;
    const msgBasis = finalMsg.replace(/\b\d+\b/g, '#').slice(0, 200);
    const dedupeKey = crypto
      .createHash('sha256')
      .update(`${empId || 0}|${cleanComponent}|${cleanCategory}|${cleanCode}|${msgBasis}`)
      .digest('hex')
      .slice(0, 48);

    const existing = db.get(
      `SELECT id, incident_code AS incidentCode, severity, occurrences
       FROM employee_incidents
       WHERE dedupe_key = ? AND status IN ('new', 'investigating', 'in_progress')
       ORDER BY id DESC LIMIT 1`,
      dedupeKey
    );

    if (existing) {
      const nextSev = SEVERITY_RANK[cleanSeverity] > SEVERITY_RANK[existing.severity]
        ? cleanSeverity
        : existing.severity;
      db.run(
        `UPDATE employee_incidents
         SET occurrences = occurrences + 1,
             severity = ?,
             sanitized_message = ?,
             correlation_id = ?,
             last_seen_at = ?,
             updated_at = ?
         WHERE id = ?`,
        nextSev,
        finalMsg,
        cleanCorr,
        nowSql,
        nowSql,
        existing.id
      );
      return {
        id: Number(existing.id),
        incidentCode: existing.incidentCode,
        deduplicated: true,
        occurrences: Number(existing.occurrences || 1) + 1,
      };
    }

    const code = `INC-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const res = db.run(
      `INSERT INTO employee_incidents (
         incident_code, employee_id, component, category, severity, sanitized_message,
         error_code, correlation_id, occurrences, first_seen_at, last_seen_at,
         status, dedupe_key, investigation_notes, resolution_notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'new', ?, '', '', ?, ?)`,
      code,
      empId,
      cleanComponent,
      cleanCategory,
      cleanSeverity,
      finalMsg,
      cleanCode,
      cleanCorr,
      nowSql,
      nowSql,
      dedupeKey,
      nowSql,
      nowSql
    );
    return {
      id: Number(res.lastInsertRowid),
      incidentCode: code,
      deduplicated: false,
      occurrences: 1,
    };
  } catch {
    return null;
  }
}

/**
 * Auto-resolves open integration incidents once live authentication or service connectivity is confirmed.
 * Never throws upstream so diagnostic updates cannot disrupt interactive logins or probes.
 */
export function resolveIntegrationIncidents(db, {
  employeeId = null,
  provider = 'nextcloud',
  scope = 'all',
  reason = 'Подключение восстановлено и подтверждено',
  nowSql = utcNowSql(),
} = {}) {
  try {
    let resolvedEmployee = 0;
    let resolvedShared = 0;
    const empId = Number(employeeId);
    if (Number.isInteger(empId) && empId > 0) {
      if (scope === 'auth') {
        const comps = provider === 'nextcloud' ? ['nextcloud'] : ['google_drive'];
        const ph = comps.map(() => '?').join(',');
        resolvedEmployee = Number(db.run(
          `UPDATE employee_incidents
           SET status = 'resolved',
               resolution_notes = CASE WHEN COALESCE(resolution_notes, '') = '' THEN ? ELSE resolution_notes END,
               resolved_at = ?,
               updated_at = ?
           WHERE employee_id = ?
             AND component IN (${ph})
             AND (
               category IN ('auth_expired', 'auth_failed', 'credential_decryption_error', 'connection_error')
               OR error_code IN ('INTEGRATION_REAUTH_REQUIRED', 'NEXTCLOUD_CLOUD_APPROVAL_REQUIRED', 'NEXTCLOUD_LOGIN_MISMATCH', 'INTEGRATION_DECRYPT_ERROR')
             )
             AND status IN ('new', 'investigating', 'in_progress')`,
          reason, nowSql, nowSql, empId, ...comps
        )?.changes || 0);
      } else {
        const comps = scope === 'files'
          ? ['nextcloud_files']
          : (scope === 'talk'
            ? ['nextcloud_talk']
            : (provider === 'nextcloud' ? ['nextcloud', 'nextcloud_files', 'nextcloud_talk'] : ['google_drive']));
        const ph = comps.map(() => '?').join(',');
        resolvedEmployee = Number(db.run(
          `UPDATE employee_incidents
           SET status = 'resolved',
               resolution_notes = CASE WHEN COALESCE(resolution_notes, '') = '' THEN ? ELSE resolution_notes END,
               resolved_at = ?,
               updated_at = ?
           WHERE employee_id = ?
             AND component IN (${ph})
             AND status IN ('new', 'investigating', 'in_progress')`,
          reason, nowSql, nowSql, empId, ...comps
        )?.changes || 0);
      }
    }
    if (provider === 'nextcloud' && scope === 'all') {
      resolvedShared = Number(db.run(
        `UPDATE employee_incidents
         SET status = 'resolved',
             resolution_notes = CASE WHEN COALESCE(resolution_notes, '') = '' THEN ? ELSE resolution_notes END,
             resolved_at = ?,
             updated_at = ?
         WHERE employee_id IS NULL AND component = 'nextcloud'
           AND category IN ('rate_limited', 'upstream_outage', 'upstream_timeout', 'circuit_breaker_open')
           AND status IN ('new', 'investigating', 'in_progress')`,
        'Восстановление сервера Nextcloud подтверждено проверкой подключения',
        nowSql, nowSql
      )?.changes || 0);
    }
    return { resolvedEmployee, resolvedShared };
  } catch {
    return { resolvedEmployee: 0, resolvedShared: 0 };
  }
}

/**
 * Purges expired resolved/archived technical incidents & old connection history according to retention policy.
 */
export function cleanupExpiredIncidents(db) {
  try {
    const settings = getIntegrationMonitoringSettings(db);
    const cutoffSql = new Date(Date.now() - settings.incidentRetentionDays * 86_400_000)
      .toISOString().slice(0, 19).replace('T', ' ');
    const incRes = db.run(
      `DELETE FROM employee_incidents
       WHERE status IN ('resolved', 'archived') AND last_seen_at < ?`,
      cutoffSql
    );
    const histRes = db.run(
      `DELETE FROM integration_connection_history WHERE checked_at < ?`,
      cutoffSql
    );
    return {
      deletedIncidents: Number(incRes?.changes || 0),
      deletedHistory: Number(histRes?.changes || 0),
    };
  } catch {
    return { deletedIncidents: 0, deletedHistory: 0 };
  }
}

export function normalizeExternalStatus(row) {
  if (!row) return 'disconnected';
  const raw = String(row.status || '').trim().toLowerCase();
  if (raw === 'connected') {
    if (!row.lastCheckedAt && !row.last_checked_at) return 'unknown';
    return 'connected';
  }
  if (['needs_reauth', 'error', 'disconnected', 'unknown'].includes(raw)) return raw;
  return 'unknown';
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

export function isTemporaryUpstreamError(err) {
  const st = Number(err?.status || 0);
  const code = String(err?.code || '');
  return st === 429 || st === 502 || st === 503 || st === 504 || TEMPORARY_UPSTREAM_CODES.has(code);
}

/**
 * Authoritative Nextcloud/upstream error classifier separating:
 * - HTTP 401 -> auth_expired (INTEGRATION_REAUTH_REQUIRED)
 * - HTTP 403 -> access_denied (REMOTE_ACCESS_REQUIRED, NOT auth expiry)
 * - HTTP 429 -> rate_limited (UPSTREAM_RATE_LIMIT, temporary system-level)
 * - HTTP 502/503 -> upstream_outage (UPSTREAM_UNAVAILABLE, temporary system-level)
 * - Timeout (504/UPSTREAM_TIMEOUT) -> upstream_timeout (temporary system-level)
 * - Circuit breaker (UPSTREAM_CIRCUIT_OPEN) -> circuit_breaker_open (temporary system-level)
 * - Decryption failure -> credential_decryption_error (local configuration error)
 */
export function classifyNextcloudError(err) {
  const st = Number(err?.status || 0);
  const rawCode = String(err?.code || '').trim();
  const retryAfterSec = Math.max(0, Number(err?.retryAfterSec || 0));

  if (rawCode === 'INTEGRATION_DECRYPT_ERROR') {
    return {
      kind: 'decrypt_error',
      temporary: false,
      isAuth: false,
      isRateLimit: false,
      isSystemScoped: false,
      errorCode: 'INTEGRATION_DECRYPT_ERROR',
      category: 'credential_decryption_error',
      severity: 'high',
      serviceStatus: 'error',
      defaultMessage: 'Локальная ошибка расшифровки учётных данных интеграции (проверьте ключ шифрования).',
      retryAfterSec: 0,
    };
  }
  if (st === 429 || rawCode === 'UPSTREAM_RATE_LIMIT') {
    return {
      kind: 'rate_limit',
      temporary: true,
      isAuth: false,
      isRateLimit: true,
      isSystemScoped: true,
      errorCode: 'UPSTREAM_RATE_LIMIT',
      category: 'rate_limited',
      severity: 'medium',
      serviceStatus: 'rate_limited',
      defaultMessage: 'Nextcloud ограничил частоту запросов. Повторите позже.',
      retryAfterSec,
    };
  }
  if (rawCode === 'UPSTREAM_CIRCUIT_OPEN') {
    return {
      kind: 'circuit_open',
      temporary: true,
      isAuth: false,
      isRateLimit: false,
      isSystemScoped: true,
      errorCode: 'UPSTREAM_CIRCUIT_OPEN',
      category: 'circuit_breaker_open',
      severity: 'medium',
      serviceStatus: 'temporarily_unavailable',
      defaultMessage: 'Защитная пауза подключений к Nextcloud (circuit breaker). Повторите позже.',
      retryAfterSec,
    };
  }
  if (st === 504 || rawCode === 'UPSTREAM_TIMEOUT') {
    return {
      kind: 'timeout',
      temporary: true,
      isAuth: false,
      isRateLimit: false,
      isSystemScoped: true,
      errorCode: 'UPSTREAM_TIMEOUT',
      category: 'upstream_timeout',
      severity: 'medium',
      serviceStatus: 'temporarily_unavailable',
      defaultMessage: 'Превышено время ожидания ответа от сервера Nextcloud',
      retryAfterSec,
    };
  }
  if (st === 502 || st === 503 || TEMPORARY_UPSTREAM_CODES.has(rawCode)) {
    return {
      kind: 'upstream_unavailable',
      temporary: true,
      isAuth: false,
      isRateLimit: false,
      isSystemScoped: true,
      errorCode: rawCode && TEMPORARY_UPSTREAM_CODES.has(rawCode) ? rawCode : 'UPSTREAM_UNAVAILABLE',
      category: 'upstream_outage',
      severity: 'high',
      serviceStatus: 'temporarily_unavailable',
      defaultMessage: 'Сервер Nextcloud временно недоступен',
      retryAfterSec,
    };
  }
  if (st === 403 || rawCode === 'REMOTE_ACCESS_REQUIRED') {
    return {
      kind: 'access_denied',
      temporary: false,
      isAuth: false,
      isRateLimit: false,
      isSystemScoped: false,
      errorCode: rawCode || 'REMOTE_ACCESS_REQUIRED',
      category: 'access_denied',
      severity: 'medium',
      serviceStatus: 'available',
      defaultMessage: 'Недостаточно прав в Nextcloud для этого ресурса',
      retryAfterSec: 0,
    };
  }
  if (st === 401 || rawCode === 'INTEGRATION_REAUTH_REQUIRED' || rawCode === 'NEXTCLOUD_CLOUD_APPROVAL_REQUIRED' || rawCode === 'NEXTCLOUD_LOGIN_MISMATCH') {
    return {
      kind: 'auth_failed',
      temporary: false,
      isAuth: true,
      isRateLimit: false,
      isSystemScoped: false,
      errorCode: rawCode || 'INTEGRATION_REAUTH_REQUIRED',
      category: 'auth_expired',
      severity: 'high',
      serviceStatus: 'available',
      defaultMessage: 'Требуется повторная авторизация Nextcloud',
      retryAfterSec: 0,
    };
  }
  return {
    kind: 'other',
    temporary: false,
    isAuth: false,
    isRateLimit: false,
    isSystemScoped: false,
    errorCode: rawCode || (st ? `HTTP_${st}` : 'NEXTCLOUD_CHECK_FAILED'),
    category: 'connection_error',
    severity: 'medium',
    serviceStatus: 'error',
    defaultMessage: 'Ошибка подключения к Nextcloud',
    retryAfterSec: 0,
  };
}

function isAuthError(err) {
  return classifyNextcloudError(err).isAuth;
}

function safeParseJsonObj(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return { ...raw };
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function extractOriginSafe(rawUrl) {
  if (!rawUrl) return '';
  try { return new URL(String(rawUrl)).origin; } catch { return ''; }
}

function delayMs(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

function getSuperAdminIds(db) {
  try {
    return db.all(
      "SELECT id FROM users WHERE access = 'super_admin' AND active = 1 AND deleted_at IS NULL AND COALESCE(account_status, 'active') = 'active' ORDER BY id"
    ).map(r => Number(r.id));
  } catch {
    return [];
  }
}

/**
 * Verifies a single employee's Nextcloud or Google Drive integration against the real upstream provider,
 * records history, updates status counters/backoff, auto-resolves incidents upon verified recovery,
 * and alerts Super Admins on newly detected failures.
 */
export async function verifyEmployeeIntegrationConnection({
  db,
  cfg,
  userId,
  provider,
  triggerSource = 'manual',
  notify = null,
  isReconnect = false,
  ncProbes = null,
  gdProbes = null,
}) {
  if (!['nextcloud', 'google_drive'].includes(provider)) {
    throw new HttpError(400, 'Неподдерживаемый провайдер интеграции');
  }
  const settings = getIntegrationMonitoringSettings(db);
  const probeCfg = {
    ...cfg,
    integrations: {
      ...(cfg?.integrations || {}),
      requestTimeoutMs: settings.requestTimeoutMs,
    },
  };
  const startedMs = Date.now();
  const nowSql = utcNowSql();

  const targetUser = db.get(
    "SELECT id, name, email, active, deleted_at, COALESCE(account_status, 'active') AS accountStatus FROM users WHERE id = ?",
    userId
  );
  if (!targetUser || targetUser.deleted_at || targetUser.accountStatus === 'deleted') {
    throw new HttpError(404, 'Сотрудник не найден');
  }

  let existingMeta = null;
  try {
    existingMeta = db.get(
      `SELECT status, files_status AS filesStatus, talk_status AS talkStatus,
              capabilities_json AS capabilitiesJson, base_url AS baseUrl,
              error_count AS errorCount, consecutive_failures AS consecutiveFailures,
              last_error AS lastError, last_checked_at AS lastCheckedAt,
              last_sync_at AS lastSyncAt
       FROM user_integrations WHERE user_id = ? AND provider = ?`,
      userId,
      provider
    );
  } catch {
    existingMeta = db.get(
      'SELECT status, capabilities_json AS capabilitiesJson, base_url AS baseUrl, last_error AS lastError, last_checked_at AS lastCheckedAt FROM user_integrations WHERE user_id = ? AND provider = ?',
      userId,
      provider
    );
  }
  const prevStatus = existingMeta?.status || 'disconnected';
  const existingCaps = safeParseJsonObj(existingMeta?.capabilitiesJson);

  const conn = getIntegrationWithSecrets(db, cfg, userId, provider);
  if (conn?.decryptError) {
    const errMsg = sanitizeErrorMessage(conn.lastError || 'Локальная ошибка расшифровки учётных данных интеграции', 300);
    recordEmployeeIncident(db, {
      employeeId: userId,
      component: provider,
      category: 'credential_decryption_error',
      severity: 'high',
      message: errMsg,
      errorCode: 'INTEGRATION_DECRYPT_ERROR',
      nowSql,
    });
    return {
      ok: false,
      provider,
      userId,
      status: 'error',
      dbStatus: 'error',
      authStatus: 'decrypt_error',
      serviceStatus: 'error',
      profileStatus: 'error',
      filesStatus: 'error',
      talkStatus: 'error',
      temporary: false,
      retryAfterSec: 0,
      lastError: errMsg,
      errorCode: 'INTEGRATION_DECRYPT_ERROR',
      checkedAt: nowSql,
      durationMs: Math.max(0, Date.now() - startedMs),
    };
  }
  if (!conn || (!conn.accessSecret && !conn.refreshSecret)) {
    return {
      ok: false,
      provider,
      userId,
      status: existingMeta?.status === 'needs_reauth' ? 'needs_reauth' : 'disconnected',
      authStatus: existingMeta?.status === 'needs_reauth' ? 'needs_reauth' : 'disconnected',
      serviceStatus: 'unknown',
      profileStatus: 'disconnected',
      filesStatus: 'disconnected',
      talkStatus: 'disconnected',
      lastError: existingMeta?.lastError || 'Интеграция не подключена',
      checkedAt: existingMeta?.lastCheckedAt || null,
      durationMs: 0,
    };
  }

  const ncProfileFn = ncProbes?.fetchProfile || fetchNextcloudProfileAndCapabilities;
  const ncFilesFn = ncProbes?.listFiles || listNextcloudFiles;
  const ncTalkFn = ncProbes?.listTalkRooms || listTalkRooms;
  const gdEnsureFn = gdProbes?.ensureFresh || ensureFreshGoogleConnection;
  const gdFilesFn = gdProbes?.listFiles || listGoogleFiles;
  const requestPriority = (triggerSource === 'manual' || isReconnect) ? 'interactive' : 'background';

  let nextStatus = 'connected';
  let profileStatus = 'unknown';
  let filesStatus = existingMeta?.filesStatus || 'unknown';
  let talkStatus = existingMeta?.talkStatus || 'unknown';
  let authStatus = prevStatus === 'needs_reauth' ? 'needs_reauth' : 'valid';
  let serviceStatus = 'available';
  let temporaryOutage = false;
  let isRateLimited = false;
  let retryAfterSec = 0;
  let driveOk = null;
  let filesOk = null;
  let talkOk = null;
  let sanitizedErr = '';
  let errorCode = '';
  let temporaryFailure = null;
  let profileFailure = null;
  let filesFailure = null;
  let talkFailure = null;
  let updatedCaps = { ...existingCaps };

  if (provider === 'nextcloud') {
    const ncSettings = getNextcloudControlSettings(db);
    const ncPolicy = getEffectiveNextcloudPolicy(ncSettings);
    const isScheduledTrigger = triggerSource === 'scheduled' || triggerSource === 'diagnostics_stage_b';
    if (!ncPolicy.allowInteractive) {
      return {
        ok: false,
        provider,
        userId,
        status: prevStatus,
        dbStatus: prevStatus,
        authStatus,
        serviceStatus: 'temporarily_unavailable',
        profileStatus: prevStatus,
        filesStatus,
        talkStatus,
        temporary: true,
        retryAfterSec: 0,
        lastError: 'Трафик Nextcloud приостановлен администратором',
        errorCode: 'NEXTCLOUD_SUSPENDED',
        checkedAt: nowSql,
        durationMs: 0,
      };
    }
    const targetBaseUrl = conn.baseUrl || cfg.integrations?.nextcloud?.defaultBaseUrl || '';
    const hostOrigin = extractOriginSafe(targetBaseUrl);
    const shouldProbeFiles = !isScheduledTrigger || ncPolicy.filesBackgroundSyncEnabled;
    const shouldProbeTalk = !isScheduledTrigger || ncPolicy.talkBackgroundPollingEnabled;
    try {
      const profile = await ncProfileFn({
        baseUrl: targetBaseUrl,
        loginName: conn.loginName || conn.accountId || targetUser.email,
        appPassword: conn.accessSecret,
      }, probeCfg, { priority: requestPriority, db, employeeId: userId, component: isScheduledTrigger ? 'monitoring' : 'auth' });

      profileStatus = 'connected';
      authStatus = 'valid';
      serviceStatus = 'available';

      const liveConn = {
        ...conn,
        baseUrl: profile.baseUrl || targetBaseUrl,
        accountId: profile.accountId || conn.accountId,
        loginName: profile.loginName || conn.loginName,
        capabilities: profile.capabilities || conn.capabilities || {},
      };
      updatedCaps = { ...existingCaps, ...(profile.capabilities || {}) };

      // Verify Nextcloud Files WebDAV endpoint independently when interactive or explicitly enabled for background.
      // Because /ocs/v2.php/cloud/user JUST verified valid credentials, a Files-only failure
      // MUST NEVER invalidate authStatus or downgrade the entire Nextcloud connection to needs_reauth.
      if (shouldProbeFiles) {
        try {
          await ncFilesFn(liveConn, probeCfg, '/', { priority: requestPriority, db, employeeId: userId, component: isScheduledTrigger ? 'monitoring' : 'files' });
          filesOk = 1;
          filesStatus = 'connected';
        } catch (filesErr) {
          filesOk = 0;
          const fCls = classifyNextcloudError(filesErr);
          const fMsg = sanitizeErrorMessage(filesErr?.message || fCls.defaultMessage || 'Nextcloud Files error', 300);
          if (fCls.temporary) {
            temporaryOutage = true;
            isRateLimited = isRateLimited || fCls.isRateLimit;
            retryAfterSec = Math.max(retryAfterSec, fCls.retryAfterSec);
            serviceStatus = isRateLimited ? 'rate_limited' : 'temporarily_unavailable';
            filesStatus = serviceStatus;
            if (!temporaryFailure || fCls.isRateLimit) {
              temporaryFailure = { ...fCls, message: fMsg };
            }
          } else {
            filesStatus = 'error';
            filesFailure = {
              ...fCls,
              category: fCls.kind === 'access_denied' ? 'access_denied' : (fCls.isAuth ? 'access_denied' : fCls.category),
              errorCode: fCls.isAuth ? 'REMOTE_ACCESS_REQUIRED' : fCls.errorCode,
              severity: 'medium',
              message: fCls.isAuth ? 'Ошибка доступа к Nextcloud Files (учётная запись подключена)' : fMsg,
            };
          }
          sanitizedErr = fMsg;
          errorCode = fCls.errorCode;
        }
      }

      // Verify Nextcloud Talk endpoint independently if Talk is installed and enabled for this trigger
      if (liveConn.capabilities?.talkInstalled && shouldProbeTalk) {
        const hostCoolingNow = hostOrigin && (upstreamHostScheduler.isHostCoolingDown(hostOrigin) || getNextcloudRuntimeState(db, hostOrigin).cooldownRemainingSec > 0);
        if (temporaryOutage && hostCoolingNow) {
          talkStatus = existingMeta?.talkStatus && existingMeta.talkStatus !== 'needs_reauth'
            ? existingMeta.talkStatus
            : serviceStatus;
        } else {
          try {
            await ncTalkFn(liveConn, probeCfg, { priority: requestPriority, db, employeeId: userId, component: isScheduledTrigger ? 'monitoring' : 'talk_rooms' });
            talkOk = 1;
            talkStatus = 'connected';
          } catch (talkErr) {
            talkOk = 0;
            const tCls = classifyNextcloudError(talkErr);
            const tMsg = sanitizeErrorMessage(talkErr?.message || tCls.defaultMessage || 'Nextcloud Talk error', 300);
            if (tCls.temporary) {
              temporaryOutage = true;
              isRateLimited = isRateLimited || tCls.isRateLimit;
              retryAfterSec = Math.max(retryAfterSec, tCls.retryAfterSec);
              serviceStatus = isRateLimited ? 'rate_limited' : 'temporarily_unavailable';
              talkStatus = serviceStatus;
              if (!temporaryFailure || tCls.isRateLimit) {
                temporaryFailure = { ...tCls, message: tMsg };
              }
            } else {
              talkStatus = 'error';
              talkFailure = {
                ...tCls,
                category: tCls.kind === 'access_denied' ? 'access_denied' : (tCls.isAuth ? 'access_denied' : tCls.category),
                errorCode: tCls.isAuth ? 'REMOTE_ACCESS_REQUIRED' : tCls.errorCode,
                severity: 'medium',
                message: tCls.isAuth ? 'Ошибка доступа к Nextcloud Talk (учётная запись подключена)' : tMsg,
              };
            }
            if (!sanitizedErr) {
              sanitizedErr = tMsg;
              errorCode = tCls.errorCode;
            }
          }
        }
      } else if (!liveConn.capabilities?.talkInstalled) {
        talkOk = null;
        talkStatus = 'disconnected';
      }

      // Profile authentication succeeded: preserve overall status = 'connected' even if Files or Talk
      // had a temporary outage or sub-service permission restriction (independent health statuses).
      nextStatus = 'connected';

      // Refresh account/capabilities metadata without mutating encrypted password
      try {
        db.run(
          `UPDATE user_integrations
           SET account_id = ?, account_name = ?, account_email = ?
           WHERE user_id = ? AND provider = 'nextcloud'`,
          profile.accountId || conn.accountId || '',
          profile.accountName || conn.accountName || '',
          profile.accountEmail || conn.accountEmail || '',
          userId
        );
      } catch { /* non-fatal */ }
    } catch (err) {
      const pCls = classifyNextcloudError(err);
      const pMsg = sanitizeErrorMessage(err?.message || pCls.defaultMessage, 300);
      if (pCls.temporary) {
        temporaryOutage = true;
        isRateLimited = pCls.isRateLimit;
        retryAfterSec = pCls.retryAfterSec;
        serviceStatus = pCls.serviceStatus;
        temporaryFailure = { ...pCls, message: pMsg };
        // Separate authentication status from temporary service availability:
        // NEVER classify 429 / 503 / timeout / circuit-open as expired credentials!
        authStatus = prevStatus === 'needs_reauth' ? 'needs_reauth' : 'valid';
        profileStatus = serviceStatus;
        filesStatus = existingMeta?.filesStatus && existingMeta.filesStatus !== 'needs_reauth'
          ? existingMeta.filesStatus
          : serviceStatus;
        talkStatus = existingMeta?.talkStatus && existingMeta.talkStatus !== 'needs_reauth'
          ? existingMeta.talkStatus
          : serviceStatus;
        // Isolate monitoring from authentication: NEVER disconnect or overwrite a working
        // employee connection to 'error' or 'needs_reauth' on temporary 429/503/timeout outages!
        nextStatus = prevStatus === 'connected'
          ? 'connected'
          : (prevStatus === 'needs_reauth' ? 'needs_reauth' : 'error');
      } else if (pCls.isAuth) {
        authStatus = 'needs_reauth';
        serviceStatus = 'available';
        profileStatus = 'needs_reauth';
        filesStatus = 'needs_reauth';
        talkStatus = 'needs_reauth';
        filesOk = 0;
        talkOk = 0;
        nextStatus = 'needs_reauth';
        profileFailure = { ...pCls, message: pMsg };
      } else if (pCls.kind === 'access_denied') {
        // HTTP 403 is access restriction / insufficient permissions, NOT invalid credentials!
        authStatus = prevStatus === 'needs_reauth' ? 'needs_reauth' : 'valid';
        serviceStatus = 'available';
        profileStatus = 'error';
        filesStatus = existingMeta?.filesStatus || 'error';
        talkStatus = existingMeta?.talkStatus || 'error';
        nextStatus = prevStatus === 'connected' ? 'connected' : 'error';
        profileFailure = { ...pCls, message: pMsg };
      } else {
        serviceStatus = 'error';
        profileStatus = 'error';
        filesStatus = 'error';
        talkStatus = 'error';
        filesOk = 0;
        talkOk = 0;
        nextStatus = 'error';
        profileFailure = { ...pCls, message: pMsg };
      }
      sanitizedErr = pMsg;
      errorCode = pCls.errorCode;
    }
  } else {
    // Google Drive live probe + OAuth refresh
    try {
      const freshConn = await gdEnsureFn(db, probeCfg, userId, singleFlight, { forceRefresh: Boolean(isReconnect) });
      await gdFilesFn(freshConn.accessSecret, probeCfg, { pageSize: 1 });
      nextStatus = 'connected';
      profileStatus = 'connected';
      authStatus = 'valid';
      serviceStatus = 'available';
      driveOk = 1;
      filesStatus = 'connected';
      talkStatus = 'disconnected';
    } catch (err) {
      if (isTemporaryUpstreamError(err)) {
        temporaryOutage = true;
        isRateLimited = Number(err?.status) === 429 || err?.code === 'UPSTREAM_RATE_LIMIT';
        retryAfterSec = Number(err?.retryAfterSec || 0);
        serviceStatus = isRateLimited ? 'rate_limited' : 'temporarily_unavailable';
        authStatus = prevStatus === 'needs_reauth' ? 'needs_reauth' : 'valid';
        profileStatus = serviceStatus;
        filesStatus = serviceStatus;
        nextStatus = prevStatus === 'connected'
          ? 'connected'
          : (prevStatus === 'needs_reauth' ? 'needs_reauth' : 'error');
      } else if (isAuthError(err)) {
        authStatus = 'needs_reauth';
        profileStatus = 'needs_reauth';
        filesStatus = 'needs_reauth';
        nextStatus = 'needs_reauth';
      } else {
        serviceStatus = 'error';
        profileStatus = 'error';
        filesStatus = 'error';
        nextStatus = 'error';
      }
      driveOk = 0;
      talkStatus = 'disconnected';
      sanitizedErr = sanitizeErrorMessage(err?.message || 'Ошибка подключения к Google Drive', 300);
      errorCode = String(err?.code || 'GOOGLE_DRIVE_CHECK_FAILED');
    }
  }

  const checkSucceeded = nextStatus === 'connected'
    && !temporaryOutage
    && !profileFailure
    && !filesFailure
    && !talkFailure
    && profileStatus !== 'error'
    && filesStatus !== 'error'
    && talkStatus !== 'error';
  updatedCaps._monitoring = {
    profileStatus,
    authStatus,
    serviceStatus,
    temporary: temporaryOutage,
    errorCode: checkSucceeded ? '' : errorCode,
    retryAfterSec: temporaryOutage ? retryAfterSec : 0,
    checkedAt: nowSql,
  };

  const durationMs = Math.max(0, Date.now() - startedMs);
  const prevErrorCount = Number(existingMeta?.errorCount || 0);
  const prevConsec = Number(existingMeta?.consecutiveFailures || 0);
  const nextConsec = checkSucceeded ? 0 : (prevConsec + 1);
  const nextErrorCount = checkSucceeded ? prevErrorCount : (prevErrorCount + 1);
  const baseBackoffSec = checkSucceeded
    ? 0
    : Math.max(
        retryAfterSec,
        Math.min(86400, settings.retryBackoffSeconds * Math.pow(2, Math.min(4, Math.max(0, nextConsec - 1))))
      );
  // Add up to 20% jitter to avoid thundering-herd retries across employees.
  const backoffDelaySec = baseBackoffSec > 0
    ? Math.min(86400, baseBackoffSec + Math.floor(Math.random() * Math.max(1, Math.round(baseBackoffSec * 0.2))))
    : 0;
  const nextRetrySql = backoffDelaySec > 0 ? utcShiftSql(backoffDelaySec * 1000) : null;

  try {
    db.run(
      `UPDATE user_integrations
       SET status = ?,
           files_status = ?,
           talk_status = ?,
           capabilities_json = ?,
           last_error = ?,
           last_checked_at = ?,
           last_attempt_at = ?,
           last_sync_at = COALESCE(?, last_sync_at),
           connected_at = CASE WHEN ? = 'connected' THEN COALESCE(connected_at, ?) ELSE connected_at END,
           error_count = ?,
           consecutive_failures = ?,
           next_retry_after = ?,
           updated_at = ?
       WHERE user_id = ? AND provider = ?`,
      nextStatus,
      filesStatus,
      talkStatus,
      JSON.stringify(updatedCaps),
      checkSucceeded ? '' : sanitizedErr,
      nowSql,
      nowSql,
      checkSucceeded ? nowSql : null,
      nextStatus,
      nowSql,
      nextErrorCount,
      nextConsec,
      nextRetrySql,
      nowSql,
      userId,
      provider
    );
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
    updateIntegrationStatus(db, userId, provider, nextStatus, checkSucceeded ? '' : sanitizedErr);
  }

  const historyStatus = temporaryOutage ? serviceStatus : nextStatus;
  try {
    db.run(
      `INSERT INTO integration_connection_history (
         user_id, provider, status, files_ok, talk_ok, drive_ok,
         sanitized_error, error_code, checked_at, succeeded_at, duration_ms, trigger_source
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      userId,
      provider,
      historyStatus,
      filesOk,
      talkOk,
      driveOk,
      sanitizedErr,
      errorCode,
      nowSql,
      checkSucceeded ? nowSql : null,
      durationMs,
      String(triggerSource || 'manual').slice(0, 32)
    );
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
  }

  // Record incident & send notifications cleanly without spamming
  const comp = provider === 'nextcloud'
    ? (filesOk === 0 && talkOk !== 0 ? 'nextcloud_files' : (talkOk === 0 && filesOk !== 0 ? 'nextcloud_talk' : 'nextcloud'))
    : 'google_drive';

  if (checkSucceeded) {
    // Only mark open integration incidents resolved AFTER live verification passed!
    const { resolvedEmployee: resolvedCount, resolvedShared } = resolveIntegrationIncidents(db, {
      employeeId: userId,
      provider,
      scope: 'all',
      reason: 'Восстановление подтверждено проверкой подключения',
      nowSql,
    });
    if ((prevStatus === 'error' || prevStatus === 'needs_reauth' || resolvedCount > 0 || resolvedShared > 0) && typeof notify === 'function') {
      notify({
        recipientIds: [userId],
        type: 'integration_recovered',
        i18n: {
          key: 'integration_recovered',
          params: {
            provider,
            providerLabel: provider === 'nextcloud' ? 'Nextcloud' : 'Google Drive',
            employeeName: targetUser.name,
          },
        },
        url: '/#settings/integrations',
        allowDuplicate: false,
      });
    }
  } else if (provider === 'nextcloud') {
    // Even if Files or Talk had an independent issue, once profile authentication succeeded,
    // stale auth_expired / INTEGRATION_REAUTH_REQUIRED incidents must be resolved immediately.
    if (profileStatus === 'connected') {
      resolveIntegrationIncidents(db, {
        employeeId: userId,
        provider: 'nextcloud',
        scope: 'auth',
        reason: 'Авторизация Nextcloud подтверждена проверкой подключения',
        nowSql,
      });
      if (filesStatus === 'connected') {
        resolveIntegrationIncidents(db, {
          employeeId: userId,
          provider: 'nextcloud',
          scope: 'files',
          reason: 'Подключение к Nextcloud Файлам подтверждено',
          nowSql,
        });
      }
      if (talkStatus === 'connected') {
        resolveIntegrationIncidents(db, {
          employeeId: userId,
          provider: 'nextcloud',
          scope: 'talk',
          reason: 'Подключение к Nextcloud Talk подтверждено',
          nowSql,
        });
      }
    }
    // 1. Record temporary shared upstream failures strictly with their own classified code & message
    //    (NEVER mixing in Files/Talk errors or INTEGRATION_REAUTH_REQUIRED).
    if (temporaryOutage && temporaryFailure) {
      const sharedInc = recordEmployeeIncident(db, {
        employeeId: null,
        component: 'nextcloud',
        category: temporaryFailure.category,
        severity: temporaryFailure.severity,
        message: temporaryFailure.message || temporaryFailure.defaultMessage,
        errorCode: temporaryFailure.errorCode,
        nowSql,
      });
      if (settings.notifySuperAdminOnFailure && sharedInc && !sharedInc.deduplicated && typeof notify === 'function') {
        const saIds = getSuperAdminIds(db);
        if (saIds.length) {
          notify({
            recipientIds: saIds,
            type: 'integration_failure',
            i18n: {
              key: 'integration_failure',
              params: {
                provider,
                providerLabel: 'Nextcloud',
                employeeName: 'Nextcloud Server',
                error: temporaryFailure.message || temporaryFailure.errorCode,
              },
            },
            url: '/#problems',
            allowDuplicate: false,
          });
        }
      }
    }
    // 2. Record non-temporary employee-level failures independently per component (profile / files / talk)
    if (profileFailure) {
      recordEmployeeIncident(db, {
        employeeId: userId,
        component: 'nextcloud',
        category: profileFailure.category,
        severity: profileFailure.severity,
        message: profileFailure.message || profileFailure.defaultMessage,
        errorCode: profileFailure.errorCode,
        nowSql,
      });
      if (settings.notifySuperAdminOnFailure && (prevStatus === 'connected' || prevConsec === 1) && typeof notify === 'function') {
        const saIds = getSuperAdminIds(db);
        if (saIds.length) {
          notify({
            recipientIds: saIds,
            type: 'integration_failure',
            i18n: {
              key: 'integration_failure',
              params: {
                provider,
                providerLabel: 'Nextcloud',
                employeeName: targetUser.name,
                error: profileFailure.message || profileFailure.errorCode,
              },
            },
            url: `/#users/${userId}/integrations`,
            allowDuplicate: false,
          });
        }
      }
    }
    if (filesFailure) {
      recordEmployeeIncident(db, {
        employeeId: userId,
        component: 'nextcloud_files',
        category: filesFailure.category,
        severity: filesFailure.severity,
        message: filesFailure.message || filesFailure.defaultMessage,
        errorCode: filesFailure.errorCode,
        nowSql,
      });
    }
    if (talkFailure) {
      recordEmployeeIncident(db, {
        employeeId: userId,
        component: 'nextcloud_talk',
        category: talkFailure.category,
        severity: talkFailure.severity,
        message: talkFailure.message || talkFailure.defaultMessage,
        errorCode: talkFailure.errorCode,
        nowSql,
      });
    }
  } else {
    recordEmployeeIncident(db, {
      employeeId: userId,
      component: comp,
      category: nextStatus === 'needs_reauth' ? 'auth_expired' : 'connection_error',
      severity: nextStatus === 'needs_reauth' ? 'high' : 'medium',
      message: sanitizedErr || `${provider} ${nextStatus}`,
      errorCode,
      nowSql,
    });
    if (settings.notifySuperAdminOnFailure && (prevStatus === 'connected' || prevConsec === 1) && typeof notify === 'function') {
      const saIds = getSuperAdminIds(db);
      if (saIds.length) {
        notify({
          recipientIds: saIds,
          type: 'integration_failure',
          i18n: {
            key: 'integration_failure',
            params: {
              provider,
              providerLabel: 'Google Drive',
              employeeName: targetUser.name,
              error: sanitizedErr || errorCode || nextStatus,
            },
          },
          url: `/#users/${userId}/integrations`,
          allowDuplicate: false,
        });
      }
    }
  }

  return {
    ok: checkSucceeded,
    provider,
    userId,
    status: temporaryOutage ? serviceStatus : nextStatus,
    dbStatus: nextStatus,
    authStatus,
    serviceStatus,
    profileStatus,
    filesStatus,
    talkStatus,
    temporary: temporaryOutage,
    retryAfterSec,
    lastError: checkSucceeded ? '' : sanitizedErr,
    errorCode,
    checkedAt: nowSql,
    durationMs,
    consecutiveFailures: nextConsec,
    nextRetryAfter: nextRetrySql,
  };
}

let sweepInProgress = false;
const SWEEP_LOCK_NAME = 'stpm_integration_monitoring_sweep';

function tryAcquireCrossProcessSweepLock(db) {
  if (!db || db.engine !== 'mysql') return { acquired: true, isMysqlLock: false };
  try {
    const row = db.get('SELECT GET_LOCK(?, 0) AS locked', SWEEP_LOCK_NAME);
    return { acquired: Number(row?.locked) === 1, isMysqlLock: true };
  } catch {
    return { acquired: true, isMysqlLock: false };
  }
}

function releaseCrossProcessSweepLock(db, lockInfo) {
  if (!lockInfo?.isMysqlLock || !db) return;
  try {
    db.get('SELECT RELEASE_LOCK(?) AS released', SWEEP_LOCK_NAME);
  } catch { /* non-fatal */ }
}

/**
 * Background sweep over active employees with configured integrations:
 * - Prevents overlapping sweeps within the process AND across Passenger workers (MySQL GET_LOCK).
 * - Respects centralized per-host rate limits & circuit-breaker cooldowns, suspending remaining
 *   background checks for any cooling-down host immediately.
 * - Spaces requests with jitter so sweeps never burst Nextcloud.
 */
export async function runIntegrationMonitoringSweep(db, cfg, {
  notify = null,
  force = false,
  ncProbes = null,
  gdProbes = null,
} = {}) {
  const settings = getIntegrationMonitoringSettings(db);
  if (!settings.enabled && !force) {
    return { checked: 0, connected: 0, failed: 0, skipped: 0, deferred: 0, suspendedHosts: [], lockedByOtherProcess: false };
  }
  if (sweepInProgress) {
    return { checked: 0, connected: 0, failed: 0, skipped: 0, deferred: 0, suspendedHosts: [], lockedByOtherProcess: true };
  }

  const lockInfo = tryAcquireCrossProcessSweepLock(db);
  if (!lockInfo.acquired) {
    return { checked: 0, connected: 0, failed: 0, skipped: 0, deferred: 0, suspendedHosts: [], lockedByOtherProcess: true };
  }

  sweepInProgress = true;
  const summary = {
    checked: 0,
    connected: 0,
    failed: 0,
    skipped: 0,
    deferred: 0,
    suspendedHosts: [],
    lockedByOtherProcess: false,
  };
  const suspendedSet = new Set();

  try {
    let rows = [];
    try {
      rows = db.all(
        `SELECT ui.user_id AS userId, ui.provider, ui.base_url AS baseUrl,
                ui.status,
                ui.last_checked_at AS lastCheckedAt,
                ui.next_retry_after AS nextRetryAfter,
                ui.consecutive_failures AS consecutiveFailures
         FROM user_integrations ui
         JOIN users u ON u.id = ui.user_id
         WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active'
           AND ui.access_secret_enc IS NOT NULL AND ui.access_secret_enc != ''
         ORDER BY ui.last_checked_at ASC, ui.user_id ASC
         LIMIT 60`
      );
    } catch (err) {
      if (isMissingSchemaError(err)) return summary;
      return summary;
    }

    const ncSettings = getNextcloudControlSettings(db);
    const ncPolicy = getEffectiveNextcloudPolicy(ncSettings);
    const nowMs = Date.now();
    const minIntervalMs = settings.checkIntervalSeconds * 1000;
    const ncMinIntervalMs = Math.max(minIntervalMs, ncSettings.monitoringIntervalSeconds * 1000);
    const baseSpacingMs = cfg?.integrations?.backgroundSpacingMs !== undefined
      ? Math.max(0, Number(cfg.integrations.backgroundSpacingMs))
      : (cfg?.isTest ? 0 : 250);
    const checkedByHost = new Map();

    for (const r of rows) {
      if (r.provider === 'nextcloud') {
        if (!ncPolicy.allowInteractive) {
          summary.skipped++;
          continue;
        }
        if (!force && (!ncPolicy.allowBackground || !ncPolicy.backgroundMonitoringEnabled || !ncPolicy.scheduledVerificationEnabled)) {
          summary.skipped++;
          continue;
        }
      }
      const hostOrigin = r.provider === 'nextcloud'
        ? extractOriginSafe(r.baseUrl || cfg?.integrations?.nextcloud?.defaultBaseUrl)
        : '';

      // Immediately defer remaining background checks for any host in 429, circuit-breaker, or adaptive cooldown.
      const rtState = hostOrigin ? getNextcloudRuntimeState(db, hostOrigin) : null;
      const distCooling = Boolean(rtState && (
        rtState.cooldownRemainingSec > 0
        || rtState.circuitState === 'open'
        || (!force && rtState.adaptiveBgRemainingSec > 0)
      ));
      if (hostOrigin && (suspendedSet.has(hostOrigin) || upstreamHostScheduler.isHostCoolingDown(hostOrigin) || distCooling)) {
        suspendedSet.add(hostOrigin);
        summary.deferred++;
        continue;
      }

      if (!force) {
        // Prevent repeated authentication attempts against Nextcloud/Google for accounts already
        // confirmed as needs_reauth (avoids Nextcloud brute-force 429 affecting all employees).
        if (r.status === 'needs_reauth') {
          summary.skipped++;
          continue;
        }
        if (r.nextRetryAfter) {
          const retryMs = Date.parse(String(r.nextRetryAfter).replace(' ', 'T') + 'Z');
          if (!Number.isNaN(retryMs) && retryMs > nowMs) {
            summary.skipped++;
            continue;
          }
        }
        if (r.lastCheckedAt) {
          const lastMs = Date.parse(String(r.lastCheckedAt).replace(' ', 'T') + 'Z');
          const effectiveInterval = r.provider === 'nextcloud' ? ncMinIntervalMs : minIntervalMs;
          if (!Number.isNaN(lastMs) && (nowMs - lastMs) < effectiveInterval) {
            summary.skipped++;
            continue;
          }
        }
      }

      // Apply bounded jittered spacing between consecutive checks to the same host.
      if (hostOrigin && baseSpacingMs > 0 && (checkedByHost.get(hostOrigin) || 0) > 0) {
        const jitter = Math.floor(Math.random() * Math.max(1, Math.round(baseSpacingMs * 0.4)));
        await delayMs(baseSpacingMs + jitter);
        if (upstreamHostScheduler.isHostCoolingDown(hostOrigin)) {
          suspendedSet.add(hostOrigin);
          summary.deferred++;
          continue;
        }
      }

      try {
        const res = await verifyEmployeeIntegrationConnection({
          db,
          cfg,
          userId: Number(r.userId),
          provider: r.provider,
          triggerSource: force ? 'manual_sweep' : 'scheduled',
          notify,
          ncProbes,
          gdProbes,
        });
        summary.checked++;
        if (hostOrigin) checkedByHost.set(hostOrigin, (checkedByHost.get(hostOrigin) || 0) + 1);
        if (res.ok) {
          summary.connected++;
        } else {
          summary.failed++;
          if (hostOrigin && (res.temporary || upstreamHostScheduler.isHostCoolingDown(hostOrigin))) {
            suspendedSet.add(hostOrigin);
          }
        }
      } catch {
        summary.failed++;
        if (hostOrigin && upstreamHostScheduler.isHostCoolingDown(hostOrigin)) {
          suspendedSet.add(hostOrigin);
        }
      }
    }
    summary.suspendedHosts = [...suspendedSet];
    return summary;
  } finally {
    sweepInProgress = false;
    releaseCrossProcessSweepLock(db, lockInfo);
  }
}

function formatIncidentRow(r, { simplified = false } = {}) {
  if (!r) return null;
  const base = {
    id: Number(r.id),
    incidentCode: r.incidentCode,
    employeeId: r.employeeId ? Number(r.employeeId) : null,
    employeeName: r.employeeName || '',
    employeeAvatarVersion: Number(r.employeeAvatarVersion || 0),
    employeeGender: r.employeeGender || 'unspecified',
    employeeDepartment: r.employeeDepartment || '',
    component: r.component,
    category: r.category,
    severity: r.severity,
    sanitizedMessage: r.sanitizedMessage || '',
    errorCode: r.errorCode || '',
    occurrences: Number(r.occurrences || 1),
    firstSeenAt: r.firstSeenAt,
    lastSeenAt: r.lastSeenAt,
    status: r.status,
    resolutionNotes: r.resolutionNotes || '',
    resolvedAt: r.resolvedAt || null,
    linkedRequestId: r.linkedRequestId ? Number(r.linkedRequestId) : null,
    convertedTaskId: r.convertedTaskId ? Number(r.convertedTaskId) : null,
  };
  if (simplified) return base;
  return {
    ...base,
    correlationId: r.correlationId || '',
    investigationNotes: r.investigationNotes || '',
    resolvedBy: r.resolvedBy ? Number(r.resolvedBy) : null,
    resolvedByName: r.resolvedByName || '',
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function buildIntegrationSnapshotForUser(db, userId) {
  let rows = [];
  try {
    rows = db.all(
      `SELECT provider, base_url, auth_type, account_id, login_name, account_email, account_name,
              capabilities_json, status, files_status, talk_status, last_error, last_checked_at,
              last_attempt_at, last_sync_at, error_count, consecutive_failures, next_retry_after,
              connected_at, updated_at,
              CASE WHEN access_secret_enc IS NOT NULL AND access_secret_enc != '' THEN 1 ELSE 0 END AS has_creds
       FROM user_integrations WHERE user_id = ?`,
      userId
    );
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
    const pub = listPublicIntegrations(db, userId);
    rows = Object.values(pub).map(p => ({ ...p, has_creds: p.connected ? 1 : 0 }));
  }

  const byProv = new Map(rows.map(r => [r.provider, r]));
  const shape = (provider) => {
    const r = byProv.get(provider);
    if (!r) {
      return {
        provider,
        status: 'disconnected',
        authStatus: 'disconnected',
        serviceStatus: 'unknown',
        profileStatus: 'disconnected',
        connected: false,
        accountIdentifier: '',
        filesStatus: 'disconnected',
        talkStatus: provider === 'nextcloud' ? 'disconnected' : 'none',
        lastSuccessAt: null,
        lastAttemptAt: null,
        lastSyncAt: null,
        lastCheckedAt: null,
        lastError: '',
        errorCount: 0,
        hasCredentials: false,
      };
    }
    const caps = safeParseJsonObj(r.capabilities_json || r.capabilities);
    const mon = caps._monitoring && typeof caps._monitoring === 'object' ? caps._monitoring : null;
    const baseStatus = r.has_creds
      ? normalizeExternalStatus(r)
      : (r.status === 'needs_reauth' ? 'needs_reauth' : 'disconnected');
    const isTemp = Boolean(mon?.temporary) && baseStatus !== 'needs_reauth' && baseStatus !== 'disconnected';
    const effectiveStatus = isTemp
      ? (mon.serviceStatus || 'temporarily_unavailable')
      : baseStatus;
    const authStatus = mon?.authStatus
      || (baseStatus === 'needs_reauth' ? 'needs_reauth' : (r.has_creds ? 'valid' : 'disconnected'));
    const serviceStatus = mon?.serviceStatus
      || (baseStatus === 'connected' ? 'available' : (baseStatus === 'error' ? 'error' : 'unknown'));
    const profileStatus = mon?.profileStatus
      || (baseStatus === 'connected' ? 'connected' : effectiveStatus);
    return {
      provider,
      status: effectiveStatus,
      authStatus,
      serviceStatus,
      profileStatus,
      connected: baseStatus === 'connected',
      baseUrl: r.base_url || r.baseUrl || '',
      accountIdentifier: r.login_name || r.loginName || r.account_email || r.accountEmail || r.account_id || r.accountId || '',
      accountName: r.account_name || r.accountName || '',
      filesStatus: r.files_status || (baseStatus === 'connected' ? 'connected' : effectiveStatus),
      talkStatus: provider === 'nextcloud' ? (r.talk_status || (baseStatus === 'connected' ? 'connected' : effectiveStatus)) : 'none',
      lastSuccessAt: r.last_sync_at || r.connected_at || r.connectedAt || null,
      lastAttemptAt: r.last_attempt_at || r.last_checked_at || r.lastCheckedAt || null,
      lastSyncAt: r.last_sync_at || null,
      lastCheckedAt: r.last_checked_at || r.lastCheckedAt || null,
      lastError: sanitizeErrorMessage(r.last_error || r.lastError || '', 300),
      errorCount: Number(r.error_count || 0),
      consecutiveFailures: Number(r.consecutive_failures || 0),
      nextRetryAfter: r.next_retry_after || null,
      hasCredentials: Boolean(r.has_creds),
    };
  };

  let history = [];
  try {
    history = db.all(
      `SELECT id, provider, status, files_ok AS filesOk, talk_ok AS talkOk, drive_ok AS driveOk,
              sanitized_error AS sanitizedError, error_code AS errorCode, checked_at AS checkedAt,
              succeeded_at AS succeededAt, duration_ms AS durationMs, trigger_source AS triggerSource
       FROM integration_connection_history
       WHERE user_id = ?
       ORDER BY checked_at DESC, id DESC LIMIT 30`,
      userId
    ).map(h => ({
      ...h,
      id: Number(h.id),
      filesOk: h.filesOk === null ? null : Boolean(h.filesOk),
      talkOk: h.talkOk === null ? null : Boolean(h.talkOk),
      driveOk: h.driveOk === null ? null : Boolean(h.driveOk),
      durationMs: Number(h.durationMs || 0),
    }));
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
  }

  return {
    nextcloud: shape('nextcloud'),
    googleDrive: shape('google_drive'),
    history,
  };
}

export function registerMonitoringAndIncidentRoutes(route, { db, workDb, cfg, notify }) {
  bindNextcloudControlDb(db);
  function canReadEmployeeAdminDetails(actor, targetId) {
    if (actor.id === targetId) return true;
    return isAdminOrAbove(actor) || actor.access === 'hr';
  }

  /* ==================== Employee Directory Cards & Filters (Paginated) ==================== */
  route('GET', '/api/employees/directory', {}, ({ user, url }) => {
    const canManage = isAdminOrAbove(user) || user.access === 'hr';
    const allowTeam = canManage || hasPermission(user, 'team');
    if (!allowTeam) {
      throw new HttpError(403, 'Недостаточно прав для просмотра каталога сотрудников');
    }
    const canSeeSupportAndIncidents = isAdminOrAbove(user);
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const roleFilter = String(url.searchParams.get('role') || '').trim().toLowerCase();
    const positionId = Number(url.searchParams.get('positionId') || 0) || null;
    const departmentFilter = String(url.searchParams.get('department') || '').trim().toLowerCase();
    const departmentId = Number(url.searchParams.get('departmentId') || 0) || null;
    const accountStatusFilter = String(url.searchParams.get('accountStatus') || '').trim().toLowerCase();
    const presenceStatusFilter = String(url.searchParams.get('presenceStatus') || '').trim().toLowerCase();
    const integrationStatusFilter = String(url.searchParams.get('integrationStatus') || '').trim().toLowerCase();
    const filterUnread = url.searchParams.get('unreadSupport') === '1';
    const filterUnresolved = url.searchParams.get('unresolvedSupport') === '1';
    const filterIncidents = url.searchParams.get('hasIncidents') === '1';
    const filterUnresolvedIncidents = url.searchParams.get('unresolvedIncidents') === '1';
    const filterResolvedIncidents = url.searchParams.get('resolvedIncidents') === '1';
    const page = Math.max(1, Math.trunc(Number(url.searchParams.get('page')) || 1));
    const pageSize = Math.min(100, Math.max(6, Math.trunc(Number(url.searchParams.get('pageSize')) || 24)));

    const where = ["u.deleted_at IS NULL", "COALESCE(u.account_status, 'active') <> 'deleted'"];
    const args = [];
    if (['super_admin', 'admin', 'hr', 'manager', 'employee'].includes(roleFilter)) {
      where.push('u.access = ?');
      args.push(roleFilter);
    }
    if (positionId) { where.push('u.position_id = ?'); args.push(positionId); }
    if (departmentId) { where.push('u.department_id = ?'); args.push(departmentId); }
    if (departmentFilter) { where.push("lower(COALESCE(NULLIF(d.name, ''), u.department, '')) = ?"); args.push(departmentFilter); }
    if (['active', 'inactive', 'pending_activation'].includes(accountStatusFilter)) {
      if (accountStatusFilter === 'inactive') where.push("(u.active = 0 OR COALESCE(u.account_status, 'active') = 'inactive')");
      else if (accountStatusFilter === 'pending_activation') where.push("COALESCE(u.account_status, 'active') = 'pending_activation'");
      else where.push("u.active = 1 AND COALESCE(u.account_status, 'active') = 'active'");
    }
    if (q) {
      where.push("(lower(u.name) LIKE ? OR lower(COALESCE(u.title, '')) LIKE ? OR lower(COALESCE(jp.name, '')) LIKE ? OR lower(COALESCE(NULLIF(d.name, ''), u.department, '')) LIKE ? OR lower(COALESCE(u.email, '')) LIKE ?)");
      const like = `%${q}%`;
      args.push(like, like, like, like, like);
    }

    let users = [];
    try {
      users = workDb.all(
        `SELECT u.id, u.name, u.title, u.email, u.access, u.active,
                COALESCE(u.gender, 'unspecified') AS gender,
                COALESCE(u.nationality, '') AS nationality,
                COALESCE(u.preferred_language, '') AS preferredLanguage,
                COALESCE(u.account_status, 'active') AS accountStatus,
                u.activated_at AS activatedAt,
                COALESCE(u.invite_status, '') AS inviteStatus,
                COALESCE(u.invite_lang, '') AS inviteLang,
                u.invite_sent_at AS inviteSentAt,
                COALESCE(u.invite_error, '') AS inviteError,
                u.position_id AS positionId, COALESCE(jp.name, '') AS positionName,
                u.department_id AS departmentId,
                COALESCE(NULLIF(d.name, ''), u.department, '') AS department,
                u.manager_id AS managerId, u.director_id AS directorId,
                COALESCE(ua.version, 0) AS avatarVersion
         FROM users u
         LEFT JOIN job_positions jp ON jp.id = u.position_id
         LEFT JOIN departments d ON d.id = u.department_id
         LEFT JOIN user_avatars ua ON ua.user_id = u.id
         WHERE ${where.join(' AND ')}
         ORDER BY u.active DESC, u.name ASC`,
        ...args
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      users = workDb.all(
        `SELECT u.id, u.name, u.title, u.email, u.access, u.active,
                'unspecified' AS gender,
                '' AS nationality,
                COALESCE(u.account_status, 'active') AS accountStatus,
                u.position_id AS positionId, COALESCE(u.department, '') AS department,
                u.manager_id AS managerId, u.director_id AS directorId,
                COALESCE(ua.version, 0) AS avatarVersion
         FROM users u LEFT JOIN user_avatars ua ON ua.user_id = u.id
         WHERE u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') <> 'deleted'
         ORDER BY u.active DESC, u.name ASC`
      );
    }

    const nowMs = Date.now();
    const presenceSettings = getPresenceSettings(db);
    const canSeePresence = canViewPresenceStatus(user, presenceSettings);
    const canSeeSessionDetails = canViewPresenceSessionDetails(user);
    const presenceByUid = canSeePresence
      ? computePresenceMapForUsers(db, users.map(u => u.id), { nowMs, includeSessions: false, settings: presenceSettings })
      : new Map();
    const presenceSummary = canSeePresence
      ? buildPresenceSummary(db, { nowMs, settings: presenceSettings, includeEmployees: false })
      : null;

    const supportCountsByUid = new Map();
    const incidentCountsByUid = new Map();
    const intByUid = new Map();

    if (canSeeSupportAndIncidents || users.length) {
      if (canSeeSupportAndIncidents) {
        try {
          for (const sr of workDb.all(
            `SELECT employee_id AS employeeId,
                    COALESCE(SUM(CASE WHEN unread_by_admin = 1 THEN 1 ELSE 0 END), 0) AS unreadCount,
                    COALESCE(SUM(CASE WHEN status NOT IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS unresolvedCount
             FROM support_requests
             GROUP BY employee_id`
          )) {
            supportCountsByUid.set(Number(sr.employeeId), {
              unread: Number(sr.unreadCount || 0),
              unresolved: Number(sr.unresolvedCount || 0),
            });
          }
        } catch (err) {
          if (!isMissingSchemaError(err)) throw err;
        }
        try {
          for (const ir of workDb.all(
            `SELECT employee_id AS employeeId,
                    COALESCE(SUM(CASE WHEN status NOT IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS unresolvedCount,
                    COALESCE(SUM(CASE WHEN status IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS resolvedCount,
                    COALESCE(SUM(CASE WHEN severity = 'critical' AND status NOT IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS criticalCount
             FROM employee_incidents
             WHERE employee_id IS NOT NULL
             GROUP BY employee_id`
          )) {
            incidentCountsByUid.set(Number(ir.employeeId), {
              unresolved: Number(ir.unresolvedCount || 0),
              resolved: Number(ir.resolvedCount || 0),
              critical: Number(ir.criticalCount || 0),
            });
          }
        } catch (err) {
          if (!isMissingSchemaError(err)) throw err;
        }
        try {
          for (const ir of db.all(
            `SELECT user_id AS userId, provider, status, files_status AS filesStatus, talk_status AS talkStatus,
                    capabilities_json AS capabilitiesJson,
                    last_checked_at AS lastCheckedAt, last_error AS lastError, error_count AS errorCount,
                    CASE WHEN access_secret_enc IS NOT NULL AND access_secret_enc != '' THEN 1 ELSE 0 END AS hasCreds
             FROM user_integrations`
          )) {
            const uid = Number(ir.userId);
            if (!intByUid.has(uid)) intByUid.set(uid, {});
            const caps = safeParseJsonObj(ir.capabilitiesJson);
            const mon = caps._monitoring && typeof caps._monitoring === 'object' ? caps._monitoring : null;
            const baseStatus = ir.hasCreds ? normalizeExternalStatus(ir) : (ir.status === 'needs_reauth' ? 'needs_reauth' : 'disconnected');
            const isTemp = Boolean(mon?.temporary) && baseStatus !== 'needs_reauth' && baseStatus !== 'disconnected';
            const effectiveStatus = isTemp ? (mon.serviceStatus || 'temporarily_unavailable') : baseStatus;
            intByUid.get(uid)[ir.provider] = {
              status: effectiveStatus,
              authStatus: mon?.authStatus || (baseStatus === 'needs_reauth' ? 'needs_reauth' : (ir.hasCreds ? 'valid' : 'disconnected')),
              serviceStatus: mon?.serviceStatus || (baseStatus === 'connected' ? 'available' : (baseStatus === 'error' ? 'error' : 'unknown')),
              profileStatus: mon?.profileStatus || (baseStatus === 'connected' ? 'connected' : effectiveStatus),
              filesStatus: ir.filesStatus || 'unknown',
              talkStatus: ir.talkStatus || 'unknown',
              lastCheckedAt: ir.lastCheckedAt || null,
              errorCount: Number(ir.errorCount || 0),
            };
          }
        } catch { /* fallback if pre-018 */ }
        try {
          for (const mr of db.all(
            `SELECT user_id AS userId, email, status, last_error AS lastError, last_checked_at AS lastCheckedAt,
                    CASE WHEN password_enc IS NOT NULL AND password_enc != '' THEN 1 ELSE 0 END AS hasCreds
             FROM user_mail_accounts`
          )) {
            const uid = Number(mr.userId);
            if (!intByUid.has(uid)) intByUid.set(uid, {});
            const rawSt = String(mr.status || '');
            const normSt = !mr.hasCreds || rawSt === 'revoked'
              ? 'disconnected'
              : (['connected', 'admin_preconfigured'].includes(rawSt)
                ? 'connected'
                : (rawSt === 'needs_reauth' ? 'needs_reauth' : 'error'));
            intByUid.get(uid).webmail = {
              status: normSt,
              rawStatus: rawSt,
              email: mr.email || '',
              lastError: mr.lastError || '',
              lastCheckedAt: mr.lastCheckedAt || null,
            };
          }
        } catch { /* fallback if pre-032 */ }
      }
    }

    const enriched = users.map(u => {
      const uid = Number(u.id);
      const acctState = String(u.accountStatus || 'active') === 'pending_activation'
        ? 'pending_activation'
        : (Number(u.active) === 1 ? 'active' : 'inactive');
      const pres = presenceByUid.get(uid) || {
        presenceStatus: PRESENCE_STATUS.NEVER_LOGGED_IN,
        onlineStatus: 'offline',
        lastLoginAt: null,
        lastActivityAt: null,
        lastOnlineAt: null,
        lastSeenAt: null,
        currentSessionDurationSec: 0,
        activeSessionsCount: 0,
        disconnectedAt: null,
      };
      const sup = supportCountsByUid.get(uid) || { unread: 0, unresolved: 0 };
      const inc = incidentCountsByUid.get(uid) || { unresolved: 0, critical: 0 };
      const ints = intByUid.get(uid) || {};
      const nc = ints.nextcloud || { status: 'disconnected', filesStatus: 'disconnected', talkStatus: 'disconnected' };
      const gd = ints.google_drive || { status: 'disconnected' };
      const wm = ints.webmail || { status: 'disconnected', rawStatus: 'not_connected', email: '', lastError: '', lastCheckedAt: null };
      return {
        id: uid,
        name: u.name,
        title: u.title || u.positionName || '',
        positionId: u.positionId ? Number(u.positionId) : null,
        positionName: u.positionName || '',
        departmentId: u.departmentId ? Number(u.departmentId) : null,
        department: u.department || '',
        managerId: u.managerId ? Number(u.managerId) : null,
        directorId: u.directorId ? Number(u.directorId) : null,
        email: canManage || uid === user.id ? (u.email || '') : null,
        access: u.access,
        active: Number(u.active) === 1,
        accountStatus: acctState,
        activatedAt: u.activatedAt || null,
        inviteStatus: canManage ? (u.inviteStatus || '') : undefined,
        inviteLang: canManage ? (u.inviteLang || '') : undefined,
        inviteSentAt: canManage ? (u.inviteSentAt || null) : undefined,
        inviteError: canManage ? (u.inviteError || '') : undefined,
        avatarVersion: Number(u.avatarVersion || 0),
        gender: u.gender || 'unspecified',
        nationality: u.nationality || '',
        preferredLanguage: canManage || uid === user.id ? (u.preferredLanguage || '') : '',
        onlineStatus: canSeePresence ? (acctState === 'active' ? pres.onlineStatus : 'offline') : 'offline',
        presenceStatus: canSeePresence ? (acctState === 'active' ? pres.presenceStatus : (pres.lastLoginAt ? 'offline' : 'never_logged_in')) : null,
        lastSeenAt: canSeePresence ? pres.lastSeenAt : null,
        lastLoginAt: canSeePresence && canSeeSessionDetails ? pres.lastLoginAt : null,
        lastActivityAt: canSeePresence ? pres.lastActivityAt : null,
        lastOnlineAt: canSeePresence ? pres.lastOnlineAt : null,
        currentSessionDurationSec: canSeePresence && canSeeSessionDetails ? pres.currentSessionDurationSec : 0,
        activeSessionsCount: canSeePresence && canSeeSessionDetails ? pres.activeSessionsCount : 0,
        disconnectedAt: canSeePresence && canSeeSessionDetails ? pres.disconnectedAt : null,
        unreadSupportCount: canSeeSupportAndIncidents ? sup.unread : 0,
        unresolvedSupportCount: canSeeSupportAndIncidents ? sup.unresolved : 0,
        unresolvedIncidentCount: canSeeSupportAndIncidents ? inc.unresolved : 0,
        resolvedIncidentCount: canSeeSupportAndIncidents ? (inc.resolved || 0) : 0,
        criticalIncidentCount: canSeeSupportAndIncidents ? inc.critical : 0,
        nextcloud: canSeeSupportAndIncidents ? nc : null,
        googleDrive: canSeeSupportAndIncidents ? gd : null,
        webmail: canSeeSupportAndIncidents ? wm : null,
      };
    }).filter(card => {
      if (filterUnread && card.unreadSupportCount <= 0) return false;
      if (filterUnresolved && card.unresolvedSupportCount <= 0) return false;
      if (filterIncidents && card.unresolvedIncidentCount <= 0) return false;
      if (filterUnresolvedIncidents && card.unresolvedIncidentCount <= 0) return false;
      if (filterResolvedIncidents && card.resolvedIncidentCount <= 0) return false;
      if (presenceStatusFilter && canSeePresence && Object.values(PRESENCE_STATUS).includes(presenceStatusFilter)) {
        if (card.presenceStatus !== presenceStatusFilter) return false;
      }
      if (integrationStatusFilter && canSeeSupportAndIncidents) {
        const statuses = [card.nextcloud?.status, card.googleDrive?.status, card.webmail?.status];
        if (!statuses.includes(integrationStatusFilter)) return false;
      }
      return true;
    });

    const total = enriched.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const items = enriched.slice((safePage - 1) * pageSize, safePage * pageSize);

    return {
      items,
      total,
      page: safePage,
      pageSize,
      totalPages,
      presenceSummary,
    };
  });

  /* ==================== Lazy-Loaded Employee Card Details ==================== */
  route('GET', '/api/employees/:id/overview', {}, ({ user, params }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    if (!canReadEmployeeAdminDetails(user, uid)) {
      throw new HttpError(403, 'Недостаточно прав для просмотра данных сотрудника');
    }
    let target = null;
    try {
      target = workDb.get(
        `SELECT u.id, u.name, u.title, u.email, u.access, u.active,
                COALESCE(u.account_status, 'active') AS accountStatus,
                COALESCE(u.gender, 'unspecified') AS gender,
                COALESCE(u.nationality, '') AS nationality,
                u.position_id AS positionId, COALESCE(jp.name, '') AS positionName,
                u.department_id AS departmentId, COALESCE(NULLIF(d.name, ''), u.department, '') AS department,
                u.manager_id AS managerId, u.director_id AS directorId,
                COALESCE(ua.version, 0) AS avatarVersion
         FROM users u
         LEFT JOIN job_positions jp ON jp.id = u.position_id
         LEFT JOIN departments d ON d.id = u.department_id
         LEFT JOIN user_avatars ua ON ua.user_id = u.id
         WHERE u.id = ?`,
        uid
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      target = workDb.get(
        `SELECT u.id, u.name, u.title, u.email, u.access, u.active,
                COALESCE(u.account_status, 'active') AS accountStatus,
                'unspecified' AS gender,
                '' AS nationality,
                u.position_id AS positionId, '' AS positionName,
                u.department_id AS departmentId, COALESCE(u.department, '') AS department,
                u.manager_id AS managerId, u.director_id AS directorId,
                COALESCE(ua.version, 0) AS avatarVersion
         FROM users u
         LEFT JOIN user_avatars ua ON ua.user_id = u.id
         WHERE u.id = ?`,
        uid
      );
    }
    if (!target) throw new HttpError(404, 'Сотрудник не найден');

    const nowMs = Date.now();
    const presenceSettings = getPresenceSettings(db);
    const canSeePresence = canViewPresenceStatus(user, presenceSettings);
    const canSeeSessions = canViewPresenceSessionDetails(user, uid);
    const pMap = canSeePresence
      ? computePresenceMapForUsers(db, [uid], { nowMs, includeSessions: canSeeSessions, settings: presenceSettings })
      : new Map();
    const presence = pMap.get(uid) || {
      presenceStatus: PRESENCE_STATUS.NEVER_LOGGED_IN,
      onlineStatus: 'offline',
      lastLoginAt: null,
      lastActivityAt: null,
      lastOnlineAt: null,
      lastSeenAt: null,
      currentSessionDurationSec: 0,
      activeSessionsCount: 0,
      disconnectedAt: null,
    };

    const canSeeSupportAndTech = isAdminOrAbove(user) || user.id === uid;
    const integrations = canSeeSupportAndTech ? buildIntegrationSnapshotForUser(db, uid) : null;

    let supportSummary = { unread: 0, unresolved: 0, total: 0 };
    if (canSeeSupportAndTech) {
      try {
        const sRow = workDb.get(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN unread_by_admin = 1 THEN 1 ELSE 0 END), 0) AS unread,
                  COALESCE(SUM(CASE WHEN status NOT IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS unresolved
           FROM support_requests WHERE employee_id = ?`,
          uid
        );
        if (sRow) {
          supportSummary = {
            total: Number(sRow.total || 0),
            unread: Number(sRow.unread || 0),
            unresolved: Number(sRow.unresolved || 0),
          };
        }
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
      }
    }

    let incidentSummary = { total: 0, unresolved: 0, critical: 0 };
    if (canSeeSupportAndTech) {
      try {
        const iRow = workDb.get(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN status NOT IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS unresolved,
                  COALESCE(SUM(CASE WHEN severity = 'critical' AND status NOT IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS critical
           FROM employee_incidents WHERE employee_id = ?`,
          uid
        );
        if (iRow) {
          incidentSummary = {
            total: Number(iRow.total || 0),
            unresolved: Number(iRow.unresolved || 0),
            critical: Number(iRow.critical || 0),
          };
        }
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
      }
    }

    const projects = workDb.all(
      `SELECT DISTINCT p.id, p.name, p.status, p.priority, p.deadline
       FROM projects p
       LEFT JOIN project_members pm ON pm.project_id = p.id
       WHERE p.owner_id = ? OR pm.user_id = ?
       ORDER BY p.id DESC LIMIT 50`,
      uid, uid
    );
    const tasks = workDb.all(
      `SELECT DISTINCT t.id, t.project_id AS projectId, p.name AS projectName, t.title, t.status, t.priority, t.due_date AS due
       FROM tasks t
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN task_members tm ON tm.task_id = t.id
       WHERE t.assignee_id = ? OR tm.user_id = ?
       ORDER BY t.id DESC LIMIT 50`,
      uid, uid
    );

    return {
      user: { ...target, id: Number(target.id), avatarVersion: Number(target.avatarVersion || 0) },
      presence,
      integrations,
      supportSummary,
      incidentSummary,
      projects,
      tasks,
    };
  });

  /* ==================== Employee Integration Monitoring & Probes ==================== */
  route('GET', '/api/employees/:id/integrations', {}, ({ user, params }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    if (user.id !== uid && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Недостаточно прав для просмотра интеграций сотрудника');
    }
    const target = workDb.get('SELECT id, name FROM users WHERE id = ?', uid);
    if (!target) throw new HttpError(404, 'Сотрудник не найден');
    return {
      userId: uid,
      userName: target.name,
      ...buildIntegrationSnapshotForUser(db, uid),
    };
  });

  route('POST', '/api/employees/:id/integrations/:provider/test', { maxBodyBytes: 4 * 1024 }, async ({ user, params, ip, userAgent }) => {
    const uid = Number(params.id);
    const provider = String(params.provider || '').trim().toLowerCase();
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    if (!['nextcloud', 'google_drive'].includes(provider)) throw new HttpError(400, 'Неподдерживаемый провайдер');
    // Super Admin can test anyone; employees can test their own; regular Admin is read-only!
    if (user.access !== 'super_admin' && user.id !== uid) {
      throw new HttpError(403, 'Только Super Admin или владелец аккаунта может запускать проверку подключения');
    }
    const res = await verifyEmployeeIntegrationConnection({
      db,
      cfg,
      userId: uid,
      provider,
      triggerSource: 'manual',
      notify,
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'integration.test_connection',
      targetType: 'user_integration',
      targetId: uid,
      status: res.ok ? 'success' : 'failure',
      ipAddress: ip,
      userAgent,
      details: { targetUserId: uid, provider, resultStatus: res.status },
    });
    return { ...res, snapshot: buildIntegrationSnapshotForUser(db, uid) };
  });

  route('POST', '/api/employees/:id/integrations/:provider/reconnect', { maxBodyBytes: 4 * 1024 }, async ({ user, params, ip, userAgent }) => {
    const uid = Number(params.id);
    const provider = String(params.provider || '').trim().toLowerCase();
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    if (!['nextcloud', 'google_drive'].includes(provider)) throw new HttpError(400, 'Неподдерживаемый провайдер');
    if (user.access !== 'super_admin' && user.id !== uid) {
      throw new HttpError(403, 'Только Super Admin или владелец аккаунта может переподключить интеграцию');
    }
    const res = await verifyEmployeeIntegrationConnection({
      db,
      cfg,
      userId: uid,
      provider,
      triggerSource: 'reconnect',
      isReconnect: true,
      notify,
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'integration.reconnect',
      targetType: 'user_integration',
      targetId: uid,
      status: res.ok ? 'success' : 'failure',
      ipAddress: ip,
      userAgent,
      details: { targetUserId: uid, provider, resultStatus: res.status },
    });
    return { ...res, snapshot: buildIntegrationSnapshotForUser(db, uid) };
  });

  /* ==================== Technical Problems & Employee Incidents ==================== */
  route('GET', '/api/employees/:id/incidents', {}, ({ user, params, url }) => {
    const uid = Number(params.id);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
    if (user.id !== uid && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Недостаточно прав для просмотра технических инцидентов');
    }
    const simplified = user.access !== 'super_admin' && user.access !== 'admin';
    const statusFilter = String(url.searchParams.get('status') || '').trim();
    const where = ['ei.employee_id = ?'];
    const args = [uid];
    if (statusFilter === 'active') { where.push("ei.status IN ('new', 'investigating', 'in_progress')"); }
    else if (INCIDENT_STATUSES.includes(statusFilter)) { where.push('ei.status = ?'); args.push(statusFilter); }
    const rows = workDb.all(
      `SELECT ei.id, ei.incident_code AS incidentCode, ei.employee_id AS employeeId,
              u.name AS employeeName, COALESCE(ua.version, 0) AS employeeAvatarVersion,
              COALESCE(u.gender, 'unspecified') AS employeeGender,
              COALESCE(NULLIF(d.name, ''), u.department, '') AS employeeDepartment,
              ei.component, ei.category, ei.severity, ei.sanitized_message AS sanitizedMessage,
              ei.error_code AS errorCode, ei.correlation_id AS correlationId, ei.occurrences,
              ei.first_seen_at AS firstSeenAt, ei.last_seen_at AS lastSeenAt, ei.status,
              ei.investigation_notes AS investigationNotes, ei.resolution_notes AS resolutionNotes,
              ei.resolved_by AS resolvedBy, ru.name AS resolvedByName, ei.resolved_at AS resolvedAt,
              ei.converted_task_id AS convertedTaskId, ei.linked_request_id AS linkedRequestId,
              ei.created_at AS createdAt, ei.updated_at AS updatedAt
       FROM employee_incidents ei
       LEFT JOIN users u ON u.id = ei.employee_id
       LEFT JOIN departments d ON d.id = u.department_id
       LEFT JOIN user_avatars ua ON ua.user_id = u.id
       LEFT JOIN users ru ON ru.id = ei.resolved_by
       WHERE ${where.join(' AND ')}
       ORDER BY ei.last_seen_at DESC, ei.id DESC
       LIMIT 200`,
      ...args
    );
    return {
      incidents: rows.map(r => formatIncidentRow(r, { simplified: simplified || user.access === 'admin' ? simplified : false }))
        .map(item => (user.access === 'admin' ? { ...item, investigationNotes: '' } : item)),
    };
  });

  route('POST', '/api/incidents/client-report', { maxBodyBytes: 8 * 1024 }, ({ user, body }) => {
    rejectUnknownFields(body || {}, ['component', 'category', 'severity', 'message', 'errorCode']);
    const component = INCIDENT_COMPONENTS.includes(body?.component) ? body.component : 'preview';
    const category = str(body?.category || 'client_error', 'category', { max: 48 });
    const severity = ['low', 'medium', 'high'].includes(body?.severity) ? body.severity : 'medium';
    const message = str(body?.message, 'message', { required: true, max: 600 });
    const errorCode = str(body?.errorCode || '', 'errorCode', { max: 64 });
    const res = recordEmployeeIncident(workDb, {
      employeeId: user.id,
      component,
      category,
      severity,
      message,
      errorCode,
    });
    return { ok: true, incident: res };
  });

  route('GET', '/api/incidents', { roles: ['super_admin', 'admin'] }, ({ user, url }) => {
    const employeeId = Number(url.searchParams.get('employeeId') || 0) || null;
    const positionId = Number(url.searchParams.get('positionId') || 0) || null;
    const department = String(url.searchParams.get('department') || '').trim().toLowerCase();
    const component = String(url.searchParams.get('component') || '').trim();
    const category = String(url.searchParams.get('category') || '').trim();
    const severity = String(url.searchParams.get('severity') || '').trim();
    const status = String(url.searchParams.get('status') || '').trim();
    const dateFrom = String(url.searchParams.get('dateFrom') || '').trim();
    const dateTo = String(url.searchParams.get('dateTo') || '').trim();
    const page = Math.max(1, Math.trunc(Number(url.searchParams.get('page')) || 1));
    const pageSize = Math.min(100, Math.max(10, Math.trunc(Number(url.searchParams.get('pageSize')) || 30)));

    const where = ['1=1'];
    const args = [];
    if (employeeId) { where.push('ei.employee_id = ?'); args.push(employeeId); }
    if (positionId) { where.push('u.position_id = ?'); args.push(positionId); }
    if (department) { where.push("lower(COALESCE(NULLIF(d.name, ''), u.department, '')) = ?"); args.push(department); }
    if (component) { where.push('ei.component = ?'); args.push(component); }
    if (category) { where.push('ei.category = ?'); args.push(category); }
    if (INCIDENT_SEVERITIES.includes(severity)) { where.push('ei.severity = ?'); args.push(severity); }
    if (status === 'active') { where.push("ei.status IN ('new', 'investigating', 'in_progress')"); }
    else if (INCIDENT_STATUSES.includes(status)) { where.push('ei.status = ?'); args.push(status); }
    if (/^\d{4}-\d{2}-\d{2}/.test(dateFrom)) { where.push('ei.last_seen_at >= ?'); args.push(`${dateFrom.slice(0, 10)} 00:00:00`); }
    if (/^\d{4}-\d{2}-\d{2}/.test(dateTo)) { where.push('ei.last_seen_at <= ?'); args.push(`${dateTo.slice(0, 10)} 23:59:59`); }

    const total = Number(workDb.get(
      `SELECT COUNT(*) AS n
       FROM employee_incidents ei
       LEFT JOIN users u ON u.id = ei.employee_id
       LEFT JOIN departments d ON d.id = u.department_id
       WHERE ${where.join(' AND ')}`,
      ...args
    )?.n || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * pageSize;

    const rows = workDb.all(
      `SELECT ei.id, ei.incident_code AS incidentCode, ei.employee_id AS employeeId,
              u.name AS employeeName, COALESCE(ua.version, 0) AS employeeAvatarVersion,
              COALESCE(u.gender, 'unspecified') AS employeeGender,
              COALESCE(NULLIF(d.name, ''), u.department, '') AS employeeDepartment,
              ei.component, ei.category, ei.severity, ei.sanitized_message AS sanitizedMessage,
              ei.error_code AS errorCode, ei.correlation_id AS correlationId, ei.occurrences,
              ei.first_seen_at AS firstSeenAt, ei.last_seen_at AS lastSeenAt, ei.status,
              ei.investigation_notes AS investigationNotes, ei.resolution_notes AS resolutionNotes,
              ei.resolved_by AS resolvedBy, ru.name AS resolvedByName, ei.resolved_at AS resolvedAt,
              ei.converted_task_id AS convertedTaskId, ei.linked_request_id AS linkedRequestId,
              ei.created_at AS createdAt, ei.updated_at AS updatedAt
       FROM employee_incidents ei
       LEFT JOIN users u ON u.id = ei.employee_id
       LEFT JOIN departments d ON d.id = u.department_id
       LEFT JOIN user_avatars ua ON ua.user_id = u.id
       LEFT JOIN users ru ON ru.id = ei.resolved_by
       WHERE ${where.join(' AND ')}
       ORDER BY ei.last_seen_at DESC, ei.id DESC
       LIMIT ${pageSize} OFFSET ${offset}`,
      ...args
    );
    return {
      items: rows.map(r => {
        const item = formatIncidentRow(r, { simplified: false });
        if (user.access === 'admin') item.investigationNotes = '';
        return item;
      }),
      total,
      page: safePage,
      pageSize,
      totalPages,
    };
  });

  route('PATCH', '/api/incidents/:id', { roles: ['super_admin'], maxBodyBytes: 8 * 1024 }, ({ user, params, body, ip, userAgent }) => {
    const id = Number(params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Некорректный ID инцидента');
    rejectUnknownFields(body || {}, ['status', 'severity', 'investigationNotes', 'resolutionNotes', 'linkedRequestId']);
    const cur = workDb.get('SELECT * FROM employee_incidents WHERE id = ?', id);
    if (!cur) throw new HttpError(404, 'Инцидент не найден');

    const nextStatus = body?.status !== undefined ? String(body.status) : cur.status;
    if (!INCIDENT_STATUSES.includes(nextStatus)) throw new HttpError(400, 'Некорректный статус инцидента');
    const nextSev = body?.severity !== undefined ? String(body.severity) : cur.severity;
    if (!INCIDENT_SEVERITIES.includes(nextSev)) throw new HttpError(400, 'Некорректная критичность');

    const invNotes = body?.investigationNotes !== undefined
      ? str(body.investigationNotes, 'Заметки расследования', { max: 4000 })
      : (cur.investigation_notes || '');
    const resNotes = body?.resolutionNotes !== undefined
      ? str(body.resolutionNotes, 'Описание решения', { max: 4000 })
      : (cur.resolution_notes || '');
    if (nextStatus === 'resolved' && !resNotes.trim()) {
      throw new HttpError(400, 'Укажите описание решения перед закрытием инцидента', 'RESOLUTION_REQUIRED');
    }

    let linkedReqId = cur.linked_request_id;
    if (body?.linkedRequestId !== undefined) {
      if (body.linkedRequestId === null || body.linkedRequestId === '') linkedReqId = null;
      else {
        const rid = Number(body.linkedRequestId);
        const reqRow = workDb.get('SELECT id FROM support_requests WHERE id = ?', rid);
        if (!reqRow) throw new HttpError(404, 'Обращение в поддержку не найдено');
        linkedReqId = rid;
      }
    }

    const nowSql = utcNowSql();
    const isResolvedNow = (nextStatus === 'resolved' || nextStatus === 'archived');
    workDb.run(
      `UPDATE employee_incidents
       SET status = ?, severity = ?, investigation_notes = ?, resolution_notes = ?,
           linked_request_id = ?,
           resolved_by = CASE WHEN ? = 1 THEN COALESCE(resolved_by, ?) ELSE NULL END,
           resolved_at = CASE WHEN ? = 1 THEN COALESCE(resolved_at, ?) ELSE NULL END,
           updated_at = ?
       WHERE id = ?`,
      nextStatus, nextSev, invNotes, resNotes, linkedReqId,
      isResolvedNow ? 1 : 0, user.id,
      isResolvedNow ? 1 : 0, nowSql,
      nowSql, id
    );
    if (linkedReqId) {
      workDb.run('UPDATE support_requests SET linked_incident_id = ?, updated_at = ? WHERE id = ?', id, nowSql, linkedReqId);
    }

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: `incident.${nextStatus}`,
      targetType: 'employee_incident',
      targetId: id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { incidentCode: cur.incident_code, status: nextStatus, severity: nextSev },
    });

    if (nextStatus === 'resolved' && cur.status !== 'resolved' && cur.employee_id && typeof notify === 'function') {
      notify({
        recipientIds: [Number(cur.employee_id)],
        type: 'incident_resolved',
        title: `Инцидент ${cur.incident_code} решён`,
        body: resNotes.slice(0, 240),
        actorUserId: user.id,
        url: '/#support',
      });
    }

    const updated = workDb.get(
      `SELECT ei.id, ei.incident_code AS incidentCode, ei.employee_id AS employeeId,
              u.name AS employeeName, ei.component, ei.category, ei.severity,
              ei.sanitized_message AS sanitizedMessage, ei.error_code AS errorCode,
              ei.correlation_id AS correlationId, ei.occurrences, ei.first_seen_at AS firstSeenAt,
              ei.last_seen_at AS lastSeenAt, ei.status, ei.investigation_notes AS investigationNotes,
              ei.resolution_notes AS resolutionNotes, ei.resolved_by AS resolvedBy, ru.name AS resolvedByName,
              ei.resolved_at AS resolvedAt, ei.converted_task_id AS convertedTaskId,
              ei.linked_request_id AS linkedRequestId, ei.created_at AS createdAt, ei.updated_at AS updatedAt
       FROM employee_incidents ei
       LEFT JOIN users u ON u.id = ei.employee_id
       LEFT JOIN users ru ON ru.id = ei.resolved_by
       WHERE ei.id = ?`,
      id
    );
    return { ok: true, incident: formatIncidentRow(updated) };
  });

  route('POST', '/api/incidents/:id/create-task', { roles: ['super_admin'], statusCode: 201, maxBodyBytes: 8 * 1024 }, ({ user, params, body, ip, userAgent }) => {
    const id = Number(params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Некорректный ID инцидента');
    rejectUnknownFields(body || {}, ['projectId', 'assigneeId', 'priority', 'due', 'title']);
    const inc = workDb.get('SELECT * FROM employee_incidents WHERE id = ?', id);
    if (!inc) throw new HttpError(404, 'Инцидент не найден');

    let projectId = body?.projectId ? Number(body.projectId) : null;
    if (!projectId) {
      const p = workDb.get("SELECT id FROM projects WHERE status <> 'done' ORDER BY id ASC LIMIT 1")
        || workDb.get('SELECT id FROM projects ORDER BY id ASC LIMIT 1');
      if (!p) throw new HttpError(400, 'Создайте хотя бы один проект перед созданием задачи');
      projectId = Number(p.id);
    } else {
      const p = workDb.get('SELECT id FROM projects WHERE id = ?', projectId);
      if (!p) throw new HttpError(404, 'Проект не найден');
    }

    const assigneeId = body?.assigneeId ? Number(body.assigneeId) : user.id;
    const priority = ['low', 'medium', 'high', 'critical'].includes(body?.priority)
      ? body.priority
      : inc.severity;
    const title = str(body?.title || `[${inc.incident_code}] ${inc.component}: ${inc.sanitized_message}`, 'title', { required: true, max: 200 });
    const description = [
      `Инцидент: ${inc.incident_code}`,
      `Компонент: ${inc.component} (${inc.category})`,
      inc.error_code ? `Код ошибки: ${inc.error_code}` : '',
      `Повторений: ${inc.occurrences}`,
      '',
      inc.sanitized_message,
      inc.investigation_notes ? `\nЗаметки: ${inc.investigation_notes}` : '',
    ].filter(Boolean).join('\n').slice(0, 9500);
    const due = body?.due && /^\d{4}-\d{2}-\d{2}$/.test(String(body.due)) ? String(body.due) : null;
    const nowSql = utcNowSql();

    const taskId = workDb.tx(() => {
      const ins = workDb.run(
        `INSERT INTO tasks (project_id, title, description, status, priority, assignee_id, due_date, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?)`,
        projectId, title, description, priority, assigneeId, due, user.id, nowSql, nowSql
      );
      const tid = Number(ins.lastInsertRowid);
      workDb.run('UPDATE employee_incidents SET converted_task_id = ?, updated_at = ? WHERE id = ?', tid, nowSql, id);
      return tid;
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'incident.create_task',
      targetType: 'task',
      targetId: taskId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { incidentId: id, incidentCode: inc.incident_code, projectId },
    });

    return { ok: true, taskId, incidentId: id };
  });

  /* ==================== Centralized Employee Problems Dashboard ==================== */
  route('GET', '/api/admin/problems/dashboard', { roles: ['super_admin', 'admin'] }, ({ user, url }) => {
    const employeeId = Number(url.searchParams.get('employeeId') || 0) || null;
    const positionId = Number(url.searchParams.get('positionId') || 0) || null;
    const department = String(url.searchParams.get('department') || '').trim().toLowerCase();
    const integration = String(url.searchParams.get('integration') || '').trim().toLowerCase();
    const component = String(url.searchParams.get('component') || '').trim();
    const category = String(url.searchParams.get('category') || '').trim();
    const severity = String(url.searchParams.get('severity') || '').trim();
    const status = String(url.searchParams.get('status') || '').trim();
    const dateFrom = String(url.searchParams.get('dateFrom') || '').trim();
    const dateTo = String(url.searchParams.get('dateTo') || '').trim();

    const uCounts = workDb.get(
      `SELECT COUNT(*) AS totalEmployees,
              COALESCE(SUM(CASE WHEN active = 1 AND COALESCE(account_status, 'active') = 'active' THEN 1 ELSE 0 END), 0) AS activeAccounts,
              COALESCE(SUM(CASE WHEN active = 0 OR COALESCE(account_status, 'active') = 'inactive' THEN 1 ELSE 0 END), 0) AS inactiveAccounts,
              COALESCE(SUM(CASE WHEN COALESCE(account_status, 'active') = 'pending_activation' THEN 1 ELSE 0 END), 0) AS pendingActivation
       FROM users
       WHERE deleted_at IS NULL AND COALESCE(account_status, 'active') <> 'deleted'`
    ) || {};

    const intStats = {
      nextcloudConnected: 0,
      nextcloudProblems: 0,
      googleDriveConnected: 0,
      googleDriveProblems: 0,
    };
    try {
      for (const r of db.all(
        `SELECT ui.provider, ui.status, ui.last_checked_at AS lastCheckedAt,
                CASE WHEN ui.access_secret_enc IS NOT NULL AND ui.access_secret_enc != '' THEN 1 ELSE 0 END AS hasCreds
         FROM user_integrations ui
         JOIN users u ON u.id = ui.user_id
         WHERE u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') <> 'deleted'`
      )) {
        const eff = r.hasCreds ? normalizeExternalStatus(r) : (r.status === 'needs_reauth' ? 'needs_reauth' : 'disconnected');
        if (r.provider === 'nextcloud') {
          if (eff === 'connected') intStats.nextcloudConnected++;
          else if (eff === 'error' || eff === 'needs_reauth') intStats.nextcloudProblems++;
        } else if (r.provider === 'google_drive') {
          if (eff === 'connected') intStats.googleDriveConnected++;
          else if (eff === 'error' || eff === 'needs_reauth') intStats.googleDriveProblems++;
        }
      }
    } catch { /* ignore */ }

    const reqStats = workDb.get(
      `SELECT COALESCE(SUM(CASE WHEN unread_by_admin = 1 THEN 1 ELSE 0 END), 0) AS unreadRequests,
              COALESCE(SUM(CASE WHEN status NOT IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS unresolvedRequests
       FROM support_requests`
    ) || {};

    const incStats = workDb.get(
      `SELECT COALESCE(SUM(CASE WHEN severity = 'critical' AND status NOT IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS criticalIncidents,
              COALESCE(SUM(CASE WHEN occurrences > 1 AND status NOT IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS recurringIncidents,
              COALESCE(SUM(CASE WHEN status IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS resolvedArchivedIncidents
       FROM employee_incidents`
    ) || {};

    const where = ['1=1'];
    const args = [];
    if (employeeId) { where.push('ei.employee_id = ?'); args.push(employeeId); }
    if (positionId) { where.push('u.position_id = ?'); args.push(positionId); }
    if (department) { where.push("lower(COALESCE(NULLIF(d.name, ''), u.department, '')) = ?"); args.push(department); }
    if (integration === 'nextcloud') { where.push("ei.component IN ('nextcloud', 'nextcloud_files', 'nextcloud_talk')"); }
    else if (integration === 'google_drive') { where.push("ei.component = 'google_drive'"); }
    if (INCIDENT_COMPONENTS.includes(component)) { where.push('ei.component = ?'); args.push(component); }
    if (category) { where.push('ei.category = ?'); args.push(category); }
    if (INCIDENT_SEVERITIES.includes(severity)) { where.push('ei.severity = ?'); args.push(severity); }
    if (status === 'active') { where.push("ei.status IN ('new', 'investigating', 'in_progress')"); }
    else if (INCIDENT_STATUSES.includes(status)) { where.push('ei.status = ?'); args.push(status); }
    if (/^\d{4}-\d{2}-\d{2}/.test(dateFrom)) { where.push('ei.last_seen_at >= ?'); args.push(`${dateFrom.slice(0, 10)} 00:00:00`); }
    if (/^\d{4}-\d{2}-\d{2}/.test(dateTo)) { where.push('ei.last_seen_at <= ?'); args.push(`${dateTo.slice(0, 10)} 23:59:59`); }

    const incidents = workDb.all(
      `SELECT ei.id, ei.incident_code AS incidentCode, ei.employee_id AS employeeId,
              u.name AS employeeName, COALESCE(ua.version, 0) AS employeeAvatarVersion,
              COALESCE(u.gender, 'unspecified') AS employeeGender,
              COALESCE(NULLIF(d.name, ''), u.department, '') AS employeeDepartment,
              ei.component, ei.category, ei.severity, ei.sanitized_message AS sanitizedMessage,
              ei.error_code AS errorCode, ei.correlation_id AS correlationId, ei.occurrences,
              ei.first_seen_at AS firstSeenAt, ei.last_seen_at AS lastSeenAt, ei.status,
              ei.investigation_notes AS investigationNotes, ei.resolution_notes AS resolutionNotes,
              ei.resolved_by AS resolvedBy, ru.name AS resolvedByName, ei.resolved_at AS resolvedAt,
              ei.converted_task_id AS convertedTaskId, ei.linked_request_id AS linkedRequestId,
              ei.created_at AS createdAt, ei.updated_at AS updatedAt
       FROM employee_incidents ei
       LEFT JOIN users u ON u.id = ei.employee_id
       LEFT JOIN departments d ON d.id = u.department_id
       LEFT JOIN user_avatars ua ON ua.user_id = u.id
       LEFT JOIN users ru ON ru.id = ei.resolved_by
       WHERE ${where.join(' AND ')}
       ORDER BY ei.last_seen_at DESC, ei.id DESC
       LIMIT 100`,
      ...args
    ).map(r => {
      const item = formatIncidentRow(r, { simplified: false });
      if (user.access === 'admin') item.investigationNotes = '';
      return item;
    });

    const reqWhere = ['1=1'];
    const reqArgs = [];
    if (employeeId) { reqWhere.push('sr.employee_id = ?'); reqArgs.push(employeeId); }
    if (positionId) { reqWhere.push('u.position_id = ?'); reqArgs.push(positionId); }
    if (department) { reqWhere.push("lower(COALESCE(NULLIF(d.name, ''), u.department, '')) = ?"); reqArgs.push(department); }
    if (/^\d{4}-\d{2}-\d{2}/.test(dateFrom)) { reqWhere.push('sr.created_at >= ?'); reqArgs.push(`${dateFrom.slice(0, 10)} 00:00:00`); }
    if (/^\d{4}-\d{2}-\d{2}/.test(dateTo)) { reqWhere.push('sr.created_at <= ?'); reqArgs.push(`${dateTo.slice(0, 10)} 23:59:59`); }

    const recentRequests = workDb.all(
      `SELECT sr.id, sr.request_code AS requestCode, sr.employee_id AS employeeId,
              u.name AS employeeName, sr.subject, sr.category, sr.priority, sr.status,
              sr.progress, sr.unread_by_admin AS unreadByAdmin, sr.created_at AS createdAt
       FROM support_requests sr
       JOIN users u ON u.id = sr.employee_id
       LEFT JOIN departments d ON d.id = u.department_id
       WHERE ${reqWhere.join(' AND ')}
       ORDER BY sr.unread_by_admin DESC, sr.id DESC
       LIMIT 50`,
      ...reqArgs
    ).map(r => ({
      ...r,
      id: Number(r.id),
      employeeId: Number(r.employeeId),
      progress: Number(r.progress || 0),
      unreadByAdmin: Boolean(r.unreadByAdmin),
    }));

    return {
      stats: {
        totalEmployees: Number(uCounts.totalEmployees || 0),
        activeAccounts: Number(uCounts.activeAccounts || 0),
        inactiveAccounts: Number(uCounts.inactiveAccounts || 0),
        pendingActivation: Number(uCounts.pendingActivation || 0),
        nextcloudConnected: intStats.nextcloudConnected,
        nextcloudProblems: intStats.nextcloudProblems,
        googleDriveConnected: intStats.googleDriveConnected,
        googleDriveProblems: intStats.googleDriveProblems,
        unreadRequests: Number(reqStats.unreadRequests || 0),
        unresolvedRequests: Number(reqStats.unresolvedRequests || 0),
        criticalIncidents: Number(incStats.criticalIncidents || 0),
        recurringIncidents: Number(incStats.recurringIncidents || 0),
        resolvedArchivedIncidents: Number(incStats.resolvedArchivedIncidents || 0),
      },
      incidents,
      recentRequests,
      monitoringSettings: getIntegrationMonitoringSettings(db),
    };
  });

  /* ==================== Monitoring Settings & Sweep Triggers ==================== */
  route('GET', '/api/admin/integrations/monitoring', { roles: ['super_admin', 'admin'] }, () => {
    return { ok: true, settings: getIntegrationMonitoringSettings(db) };
  });

  route('PUT', '/api/admin/integrations/monitoring', { roles: ['super_admin'], maxBodyBytes: 4 * 1024 }, ({ user, body, ip, userAgent }) => {
    const settings = saveIntegrationMonitoringSettings(db, user, body);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'integration.monitoring_settings_updated',
      targetType: 'integration_monitoring_settings',
      targetId: 1,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: settings,
    });
    return { ok: true, settings };
  });

  route('POST', '/api/admin/integrations/monitoring/run', { roles: ['super_admin'], maxBodyBytes: 4 * 1024 }, async ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['force']);
    const stats = await runIntegrationMonitoringSweep(db, cfg, { notify, force: Boolean(body?.force !== false) });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'integration.monitoring_sweep',
      targetType: 'integration_monitoring_settings',
      targetId: 1,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: stats,
    });
    return { ok: true, stats };
  });
}
