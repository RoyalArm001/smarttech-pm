import { isUpdatePauseActive } from '../../lib/maintenance.mjs';
import { utcNowSql } from '../db/db.mjs';
import { safeOutboundRequest, upstreamBreakers, upstreamHostScheduler, validateIntegrationUrl } from './integrations-net.mjs';
import { isMissingSchemaError } from '../auth/rbac.mjs';
import { HttpError, rejectUnknownFields, str } from '../core/validation.mjs';

export const NEXTCLOUD_OPERATING_MODES = Object.freeze(['manual', 'balanced', 'automatic']);

export const DEFAULT_NEXTCLOUD_CONTROL_SETTINGS = Object.freeze({
  operatingMode: 'balanced',
  pauseBackground: false,
  suspendAll: false,
  emergencyReason: '',
  emergencyUpdatedBy: null,
  emergencyUpdatedAt: null,
  autoConnectEnabled: true,
  autoAuthVerifyEnabled: false,
  backgroundMonitoringEnabled: true,
  autoReconnectEnabled: false,
  filesBackgroundSyncEnabled: false,
  talkBackgroundPollingEnabled: false,
  unreadPollingEnabled: false,
  autoIncidentRecoveryEnabled: true,
  scheduledVerificationEnabled: true,
  globalRpmLimit: 120,
  perUserRpmLimit: 30,
  maxConcurrentRequests: 3,
  monitoringIntervalSeconds: 3600,
  talkPollIntervalSeconds: 20,
  filesRefreshIntervalSeconds: 60,
  requestTimeoutMs: 10000,
  retryIntervalSeconds: 120,
  maxRetryAttempts: 1,
  rateLimitCooldownSeconds: 60,
  circuitBreakerRecoverySeconds: 60,
  highLatencyThresholdMs: 4000,
  updatedBy: null,
  updatedAt: null,
});

export const NEXTCLOUD_LIMIT_BOUNDS = Object.freeze({
  globalRpmLimit: { min: 5, max: 600 },
  perUserRpmLimit: { min: 2, max: 120 },
  maxConcurrentRequests: { min: 1, max: 20 },
  monitoringIntervalSeconds: { min: 300, max: 86400 },
  talkPollIntervalSeconds: { min: 5, max: 300 },
  filesRefreshIntervalSeconds: { min: 15, max: 3600 },
  requestTimeoutMs: { min: 2000, max: 60000 },
  retryIntervalSeconds: { min: 15, max: 86400 },
  maxRetryAttempts: { min: 0, max: 5 },
  rateLimitCooldownSeconds: { min: 10, max: 3600 },
  circuitBreakerRecoverySeconds: { min: 15, max: 3600 },
  highLatencyThresholdMs: { min: 1000, max: 30000 },
});

const MAX_QUEUE_SIZE = 20;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const HIGH_LATENCY_STREAK_THRESHOLD = 2;
const SETTINGS_CACHE_TTL_MS = 5_000;
const HALF_OPEN_PROBE_TIMEOUT_MS = 30_000;

let boundControlDb = null;
let boundControlSharedDir = null;
const settingsCache = new WeakMap(); // db -> { value, expiresAt }
const inFlightReads = new Map(); // dedupeKey -> Promise
const localQueues = new Map(); // origin -> { activeInteractive, activeBackground, interactiveQueue, backgroundQueue }
const localMetricsRuntime = {
  suppressedDuplicatesSession: 0,
  cancelledObsoleteSession: 0,
};

export function bindNextcloudControlDb(db, sharedDir = null) {
  if (db) {
    boundControlDb = db;
    // Prime short settings cache on bind so /api/state maintains constant SQL query count
    try { getNextcloudControlSettings(db, { fresh: true }); } catch { /* ignore pre-schema */ }
  }
  if (sharedDir) boundControlSharedDir = sharedDir;
}

export function getBoundNextcloudControlDb() {
  return boundControlDb;
}

export function resetNextcloudControlRuntime({ clearDbBinding = false } = {}) {
  inFlightReads.clear();
  for (const st of localQueues.values()) {
    for (const w of [...st.interactiveQueue, ...st.backgroundQueue]) {
      try {
        w.reject(new HttpError(503, 'Запрос к Nextcloud отменён', 'UPSTREAM_ABORTED'));
      } catch { /* ignore */ }
    }
  }
  localQueues.clear();
  localMetricsRuntime.suppressedDuplicatesSession = 0;
  localMetricsRuntime.cancelledObsoleteSession = 0;
  if (clearDbBinding) boundControlDb = null;
}

export function invalidateNextcloudSettingsCache(db = boundControlDb) {
  if (db) settingsCache.delete(db);
}

function clampInt(raw, defVal, { min, max }) {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return defVal;
  return Math.min(max, Math.max(min, n));
}

function normalizeOriginKey(rawUrl) {
  if (!rawUrl) return 'default';
  try {
    return new URL(String(rawUrl)).origin.toLowerCase();
  } catch {
    return String(rawUrl).trim().toLowerCase().slice(0, 191) || 'default';
  }
}

function isMysqlDb(db) {
  return Boolean(db && db.engine === 'mysql');
}

function formatUtcBucket(ms, granularity) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  const y = d.getUTCFullYear();
  const m = pad(d.getUTCMonth() + 1);
  const day = pad(d.getUTCDate());
  const hh = pad(d.getUTCHours());
  const mm = granularity === 'hour' ? '00' : pad(d.getUTCMinutes());
  return `${y}-${m}-${day} ${hh}:${mm}:00`;
}

export function getNextcloudControlSettings(db = boundControlDb, { fresh = false, maxAgeMs = SETTINGS_CACHE_TTL_MS } = {}) {
  if (!db) return { ...DEFAULT_NEXTCLOUD_CONTROL_SETTINGS };
  if (!fresh) {
    const cached = settingsCache.get(db);
    if (cached && (Date.now() - cached.fetchedAt) < maxAgeMs) {
      return { ...cached.value };
    }
  }
  try {
    const row = db.get('SELECT * FROM nextcloud_control_settings WHERE id = 1');
    if (!row) {
      const val = { ...DEFAULT_NEXTCLOUD_CONTROL_SETTINGS };
      settingsCache.set(db, { value: val, fetchedAt: Date.now() });
      return { ...val };
    }
    const mode = NEXTCLOUD_OPERATING_MODES.includes(String(row.operating_mode || ''))
      ? String(row.operating_mode)
      : 'balanced';
    const val = {
      operatingMode: mode,
      pauseBackground: Boolean(row.pause_background),
      suspendAll: Boolean(row.suspend_all),
      emergencyReason: String(row.emergency_reason || ''),
      emergencyUpdatedBy: row.emergency_updated_by ? Number(row.emergency_updated_by) : null,
      emergencyUpdatedAt: row.emergency_updated_at || null,
      autoConnectEnabled: Boolean(row.auto_connect_enabled),
      autoAuthVerifyEnabled: Boolean(row.auto_auth_verify_enabled),
      backgroundMonitoringEnabled: Boolean(row.background_monitoring_enabled),
      autoReconnectEnabled: Boolean(row.auto_reconnect_enabled),
      filesBackgroundSyncEnabled: Boolean(row.files_background_sync_enabled),
      talkBackgroundPollingEnabled: Boolean(row.talk_background_polling_enabled),
      unreadPollingEnabled: Boolean(row.unread_polling_enabled),
      autoIncidentRecoveryEnabled: Boolean(row.auto_incident_recovery_enabled),
      scheduledVerificationEnabled: Boolean(row.scheduled_verification_enabled),
      globalRpmLimit: clampInt(row.global_rpm_limit, 120, NEXTCLOUD_LIMIT_BOUNDS.globalRpmLimit),
      perUserRpmLimit: clampInt(row.per_user_rpm_limit, 30, NEXTCLOUD_LIMIT_BOUNDS.perUserRpmLimit),
      maxConcurrentRequests: clampInt(row.max_concurrent_requests, 3, NEXTCLOUD_LIMIT_BOUNDS.maxConcurrentRequests),
      monitoringIntervalSeconds: clampInt(row.monitoring_interval_seconds, 3600, NEXTCLOUD_LIMIT_BOUNDS.monitoringIntervalSeconds),
      talkPollIntervalSeconds: clampInt(row.talk_poll_interval_seconds, 20, NEXTCLOUD_LIMIT_BOUNDS.talkPollIntervalSeconds),
      filesRefreshIntervalSeconds: clampInt(row.files_refresh_interval_seconds, 60, NEXTCLOUD_LIMIT_BOUNDS.filesRefreshIntervalSeconds),
      requestTimeoutMs: clampInt(row.request_timeout_ms, 10000, NEXTCLOUD_LIMIT_BOUNDS.requestTimeoutMs),
      retryIntervalSeconds: clampInt(row.retry_interval_seconds, 120, NEXTCLOUD_LIMIT_BOUNDS.retryIntervalSeconds),
      maxRetryAttempts: clampInt(row.max_retry_attempts, 1, NEXTCLOUD_LIMIT_BOUNDS.maxRetryAttempts),
      rateLimitCooldownSeconds: clampInt(row.rate_limit_cooldown_seconds, 60, NEXTCLOUD_LIMIT_BOUNDS.rateLimitCooldownSeconds),
      circuitBreakerRecoverySeconds: clampInt(row.circuit_breaker_recovery_seconds, 60, NEXTCLOUD_LIMIT_BOUNDS.circuitBreakerRecoverySeconds),
      highLatencyThresholdMs: clampInt(row.high_latency_threshold_ms, 4000, NEXTCLOUD_LIMIT_BOUNDS.highLatencyThresholdMs),
      updatedBy: row.updated_by ? Number(row.updated_by) : null,
      updatedAt: row.updated_at || null,
    };
    settingsCache.set(db, { value: val, fetchedAt: Date.now() });
    return { ...val };
  } catch (err) {
    if (!isMissingSchemaError(err)) {
      return { ...DEFAULT_NEXTCLOUD_CONTROL_SETTINGS };
    }
    return { ...DEFAULT_NEXTCLOUD_CONTROL_SETTINGS };
  }
}

export function getEffectiveNextcloudPolicy(settings) {
  const s = settings || DEFAULT_NEXTCLOUD_CONTROL_SETTINGS;
  const isManual = s.operatingMode === 'manual';
  const suspendedAll = Boolean(s.suspendAll);
  const pausedBg = suspendedAll || Boolean(s.pauseBackground);
  const allowInteractive = !suspendedAll;
  const allowBackground = !pausedBg && !isManual;
  return {
    operatingMode: s.operatingMode,
    allowInteractive,
    allowBackground,
    pauseBackground: Boolean(s.pauseBackground),
    suspendAll: suspendedAll,
    autoConnectEnabled: allowInteractive && !isManual && Boolean(s.autoConnectEnabled),
    autoAuthVerifyEnabled: allowBackground && Boolean(s.autoAuthVerifyEnabled),
    backgroundMonitoringEnabled: allowBackground && Boolean(s.backgroundMonitoringEnabled),
    autoReconnectEnabled: allowBackground && Boolean(s.autoReconnectEnabled),
    filesBackgroundSyncEnabled: allowBackground && Boolean(s.filesBackgroundSyncEnabled),
    talkBackgroundPollingEnabled: allowBackground && Boolean(s.talkBackgroundPollingEnabled),
    unreadPollingEnabled: allowBackground && Boolean(s.unreadPollingEnabled),
    autoIncidentRecoveryEnabled: Boolean(s.autoIncidentRecoveryEnabled),
    scheduledVerificationEnabled: allowBackground && Boolean(s.scheduledVerificationEnabled),
    maxInteractiveConcurrency: s.maxConcurrentRequests,
    maxBackgroundConcurrency: allowBackground ? Math.min(1, s.maxConcurrentRequests) : 0,
    globalRpmLimit: s.globalRpmLimit,
    perUserRpmLimit: s.perUserRpmLimit,
    monitoringIntervalSeconds: s.monitoringIntervalSeconds,
    talkPollIntervalSeconds: s.talkPollIntervalSeconds,
    filesRefreshIntervalSeconds: s.filesRefreshIntervalSeconds,
    requestTimeoutMs: s.requestTimeoutMs,
    retryIntervalSeconds: s.retryIntervalSeconds,
    maxRetryAttempts: s.maxRetryAttempts,
    rateLimitCooldownSeconds: s.rateLimitCooldownSeconds,
    circuitBreakerRecoverySeconds: s.circuitBreakerRecoverySeconds,
    highLatencyThresholdMs: s.highLatencyThresholdMs,
  };
}

export function getClientNextcloudPolicy(db = boundControlDb, { maxAgeMs = 15_000 } = {}) {
  const settings = getNextcloudControlSettings(db, { maxAgeMs });
  const eff = getEffectiveNextcloudPolicy(settings);
  return {
    operatingMode: eff.operatingMode,
    pauseBackground: eff.pauseBackground,
    suspendAll: eff.suspendAll,
    emergencyReason: settings.emergencyReason || '',
    allowInteractive: eff.allowInteractive,
    allowBackground: eff.allowBackground,
    autoConnectEnabled: eff.autoConnectEnabled,
    unreadPollingEnabled: eff.unreadPollingEnabled,
    talkBackgroundPollingEnabled: eff.talkBackgroundPollingEnabled,
    talkPollIntervalSeconds: eff.talkPollIntervalSeconds,
    unreadPollIntervalSeconds: Math.max(120, eff.talkPollIntervalSeconds * 6),
    filesRefreshIntervalSeconds: eff.filesRefreshIntervalSeconds,
  };
}

function getQueueState(origin) {
  let st = localQueues.get(origin);
  if (!st) {
    st = {
      activeInteractive: 0,
      activeBackground: 0,
      interactiveQueue: [],
      backgroundQueue: [],
    };
    localQueues.set(origin, st);
  }
  return st;
}

export function cancelQueuedNextcloudRequests({ origin = '', backgroundOnly = true, reasonCode = 'NEXTCLOUD_BACKGROUND_PAUSED', message = 'Фоновые запросы Nextcloud приостановлены администратором' } = {}) {
  let cancelled = 0;
  const targets = origin ? [[origin, localQueues.get(origin)].filter(Boolean)] : [...localQueues.entries()];
  for (const [, st] of targets) {
    if (!st) continue;
    while (st.backgroundQueue.length > 0) {
      const waiter = st.backgroundQueue.shift();
      cancelled++;
      localMetricsRuntime.cancelledObsoleteSession++;
      waiter.reject(new HttpError(503, message, reasonCode));
    }
    if (!backgroundOnly) {
      while (st.interactiveQueue.length > 0) {
        const waiter = st.interactiveQueue.shift();
        cancelled++;
        localMetricsRuntime.cancelledObsoleteSession++;
        waiter.reject(new HttpError(503, message, reasonCode));
      }
    }
  }
  return cancelled;
}

export function getLiveQueueStats() {
  let activeInteractive = 0;
  let activeBackground = 0;
  let queuedInteractive = 0;
  let queuedBackground = 0;
  for (const st of localQueues.values()) {
    activeInteractive += st.activeInteractive;
    activeBackground += st.activeBackground;
    queuedInteractive += st.interactiveQueue.length;
    queuedBackground += st.backgroundQueue.length;
  }
  return {
    activeRequests: activeInteractive + activeBackground,
    activeInteractive,
    activeBackground,
    queuedRequests: queuedInteractive + queuedBackground,
    queuedInteractive,
    queuedBackground,
    suppressedDuplicatesSession: localMetricsRuntime.suppressedDuplicatesSession,
    cancelledObsoleteSession: localMetricsRuntime.cancelledObsoleteSession,
  };
}

export function saveNextcloudControlSettings(db, user, input = {}) {
  const allowed = [
    'operatingMode',
    'pauseBackground', 'suspendAll', 'emergencyReason',
    'autoConnectEnabled', 'autoAuthVerifyEnabled', 'backgroundMonitoringEnabled',
    'autoReconnectEnabled', 'filesBackgroundSyncEnabled', 'talkBackgroundPollingEnabled',
    'unreadPollingEnabled', 'autoIncidentRecoveryEnabled', 'scheduledVerificationEnabled',
    'globalRpmLimit', 'perUserRpmLimit', 'maxConcurrentRequests',
    'monitoringIntervalSeconds', 'talkPollIntervalSeconds', 'filesRefreshIntervalSeconds',
    'requestTimeoutMs', 'retryIntervalSeconds', 'maxRetryAttempts',
    'rateLimitCooldownSeconds', 'circuitBreakerRecoverySeconds', 'highLatencyThresholdMs',
  ];
  rejectUnknownFields(input || {}, allowed);
  const cur = getNextcloudControlSettings(db, { fresh: true });
  const mode = input.operatingMode !== undefined ? String(input.operatingMode).trim() : cur.operatingMode;
  if (!NEXTCLOUD_OPERATING_MODES.includes(mode)) {
    throw new HttpError(400, 'Недопустимый режим работы Nextcloud (manual, balanced, automatic)');
  }

  const validateBound = (key, label) => {
    const val = input[key] !== undefined ? Math.trunc(Number(input[key])) : cur[key];
    const b = NEXTCLOUD_LIMIT_BOUNDS[key];
    if (!Number.isInteger(val) || val < b.min || val > b.max) {
      throw new HttpError(400, `Параметр «${label}» должен быть от ${b.min} до ${b.max}`);
    }
    return val;
  };

  const next = {
    operatingMode: mode,
    pauseBackground: input.pauseBackground !== undefined ? Boolean(input.pauseBackground) : cur.pauseBackground,
    suspendAll: input.suspendAll !== undefined ? Boolean(input.suspendAll) : cur.suspendAll,
    emergencyReason: input.emergencyReason !== undefined
      ? str(input.emergencyReason, 'Причина аварийного режима', { max: 280 })
      : cur.emergencyReason,
    autoConnectEnabled: input.autoConnectEnabled !== undefined ? Boolean(input.autoConnectEnabled) : cur.autoConnectEnabled,
    autoAuthVerifyEnabled: input.autoAuthVerifyEnabled !== undefined ? Boolean(input.autoAuthVerifyEnabled) : cur.autoAuthVerifyEnabled,
    backgroundMonitoringEnabled: input.backgroundMonitoringEnabled !== undefined ? Boolean(input.backgroundMonitoringEnabled) : cur.backgroundMonitoringEnabled,
    autoReconnectEnabled: input.autoReconnectEnabled !== undefined ? Boolean(input.autoReconnectEnabled) : cur.autoReconnectEnabled,
    filesBackgroundSyncEnabled: input.filesBackgroundSyncEnabled !== undefined ? Boolean(input.filesBackgroundSyncEnabled) : cur.filesBackgroundSyncEnabled,
    talkBackgroundPollingEnabled: input.talkBackgroundPollingEnabled !== undefined ? Boolean(input.talkBackgroundPollingEnabled) : cur.talkBackgroundPollingEnabled,
    unreadPollingEnabled: input.unreadPollingEnabled !== undefined ? Boolean(input.unreadPollingEnabled) : cur.unreadPollingEnabled,
    autoIncidentRecoveryEnabled: input.autoIncidentRecoveryEnabled !== undefined ? Boolean(input.autoIncidentRecoveryEnabled) : cur.autoIncidentRecoveryEnabled,
    scheduledVerificationEnabled: input.scheduledVerificationEnabled !== undefined ? Boolean(input.scheduledVerificationEnabled) : cur.scheduledVerificationEnabled,
    globalRpmLimit: validateBound('globalRpmLimit', 'Глобальный лимит запросов/мин'),
    perUserRpmLimit: validateBound('perUserRpmLimit', 'Лимит запросов на сотрудника/мин'),
    maxConcurrentRequests: validateBound('maxConcurrentRequests', 'Макс. одновременных запросов'),
    monitoringIntervalSeconds: validateBound('monitoringIntervalSeconds', 'Интервал мониторинга (сек)'),
    talkPollIntervalSeconds: validateBound('talkPollIntervalSeconds', 'Интервал опроса Talk (сек)'),
    filesRefreshIntervalSeconds: validateBound('filesRefreshIntervalSeconds', 'Интервал обновления Files (сек)'),
    requestTimeoutMs: validateBound('requestTimeoutMs', 'Таймаут запроса (мс)'),
    retryIntervalSeconds: validateBound('retryIntervalSeconds', 'Интервал повтора (сек)'),
    maxRetryAttempts: validateBound('maxRetryAttempts', 'Макс. число повторов'),
    rateLimitCooldownSeconds: validateBound('rateLimitCooldownSeconds', 'Пауза при 429 rate-limit (сек)'),
    circuitBreakerRecoverySeconds: validateBound('circuitBreakerRecoverySeconds', 'Восстановление circuit breaker (сек)'),
    highLatencyThresholdMs: validateBound('highLatencyThresholdMs', 'Порог высокой задержки (мс)'),
  };
  if (next.perUserRpmLimit > next.globalRpmLimit) {
    next.perUserRpmLimit = next.globalRpmLimit;
  }

  const nowSql = utcNowSql();
  const emergencyChanged = next.pauseBackground !== cur.pauseBackground
    || next.suspendAll !== cur.suspendAll
    || next.emergencyReason !== cur.emergencyReason;
  const emgBy = emergencyChanged ? (user?.id || null) : cur.emergencyUpdatedBy;
  const emgAt = emergencyChanged ? nowSql : cur.emergencyUpdatedAt;

  if (isMysqlDb(db)) {
    db.run('INSERT IGNORE INTO nextcloud_control_settings (id) VALUES (1)');
  } else {
    db.run('INSERT OR IGNORE INTO nextcloud_control_settings (id) VALUES (1)');
  }
  db.run(
    `UPDATE nextcloud_control_settings
     SET operating_mode = ?, pause_background = ?, suspend_all = ?, emergency_reason = ?,
         emergency_updated_by = ?, emergency_updated_at = ?,
         auto_connect_enabled = ?, auto_auth_verify_enabled = ?, background_monitoring_enabled = ?,
         auto_reconnect_enabled = ?, files_background_sync_enabled = ?, talk_background_polling_enabled = ?,
         unread_polling_enabled = ?, auto_incident_recovery_enabled = ?, scheduled_verification_enabled = ?,
         global_rpm_limit = ?, per_user_rpm_limit = ?, max_concurrent_requests = ?,
         monitoring_interval_seconds = ?, talk_poll_interval_seconds = ?, files_refresh_interval_seconds = ?,
         request_timeout_ms = ?, retry_interval_seconds = ?, max_retry_attempts = ?,
         rate_limit_cooldown_seconds = ?, circuit_breaker_recovery_seconds = ?, high_latency_threshold_ms = ?,
         updated_by = ?, updated_at = ?
     WHERE id = 1`,
    next.operatingMode,
    next.pauseBackground ? 1 : 0,
    next.suspendAll ? 1 : 0,
    next.emergencyReason,
    emgBy,
    emgAt,
    next.autoConnectEnabled ? 1 : 0,
    next.autoAuthVerifyEnabled ? 1 : 0,
    next.backgroundMonitoringEnabled ? 1 : 0,
    next.autoReconnectEnabled ? 1 : 0,
    next.filesBackgroundSyncEnabled ? 1 : 0,
    next.talkBackgroundPollingEnabled ? 1 : 0,
    next.unreadPollingEnabled ? 1 : 0,
    next.autoIncidentRecoveryEnabled ? 1 : 0,
    next.scheduledVerificationEnabled ? 1 : 0,
    next.globalRpmLimit,
    next.perUserRpmLimit,
    next.maxConcurrentRequests,
    next.monitoringIntervalSeconds,
    next.talkPollIntervalSeconds,
    next.filesRefreshIntervalSeconds,
    next.requestTimeoutMs,
    next.retryIntervalSeconds,
    next.maxRetryAttempts,
    next.rateLimitCooldownSeconds,
    next.circuitBreakerRecoverySeconds,
    next.highLatencyThresholdMs,
    user?.id || null,
    nowSql
  );

  // Keep legacy integration_monitoring_settings aligned for Monitoring UI / backward compatibility
  try {
    const monEnabled = (!next.pauseBackground && !next.suspendAll && next.operatingMode !== 'manual' && next.backgroundMonitoringEnabled) ? 1 : 0;
    db.run(
      `UPDATE integration_monitoring_settings
       SET enabled = ?, check_interval_seconds = ?, request_timeout_ms = ?, retry_backoff_seconds = ?,
           max_retries = ?, updated_by = ?, updated_at = ?
       WHERE id = 1`,
      monEnabled,
      next.monitoringIntervalSeconds,
      Math.min(30000, next.requestTimeoutMs),
      Math.max(30, next.retryIntervalSeconds),
      next.maxRetryAttempts,
      user?.id || null,
      nowSql
    );
  } catch { /* non-fatal if pre-018 */ }

  invalidateNextcloudSettingsCache(db);
  let cancelledQueued = 0;
  if (next.suspendAll) {
    cancelledQueued = cancelQueuedNextcloudRequests({
      backgroundOnly: false,
      reasonCode: 'NEXTCLOUD_SUSPENDED',
      message: 'Весь трафик Nextcloud временно приостановлен администратором',
    });
  } else if (next.pauseBackground || next.operatingMode === 'manual') {
    cancelledQueued = cancelQueuedNextcloudRequests({
      backgroundOnly: true,
      reasonCode: next.pauseBackground ? 'NEXTCLOUD_BACKGROUND_PAUSED' : 'NEXTCLOUD_MANUAL_MODE',
      message: next.pauseBackground
        ? 'Фоновые запросы Nextcloud приостановлены администратором'
        : 'Nextcloud работает в ручном режиме — фоновые запросы отключены',
    });
  }

  const saved = getNextcloudControlSettings(db, { fresh: true });
  return {
    settings: saved,
    effective: getEffectiveNextcloudPolicy(saved),
    cancelledQueued,
  };
}

/* ==================== Distributed Runtime State (Cooldown / Circuit / Adaptive Backoff) ==================== */

function ensureRuntimeRow(db, installationKey) {
  if (!db) return;
  try {
    if (isMysqlDb(db)) {
      db.run('INSERT IGNORE INTO nextcloud_runtime_state (installation_key) VALUES (?)', installationKey);
    } else {
      db.run('INSERT OR IGNORE INTO nextcloud_runtime_state (installation_key) VALUES (?)', installationKey);
    }
  } catch { /* ignore if schema missing */ }
}

export function getNextcloudRuntimeState(db = boundControlDb, rawOrigin = '') {
  const key = normalizeOriginKey(rawOrigin);
  const empty = {
    installationKey: key,
    cooldownUntilMs: 0,
    cooldownRemainingSec: 0,
    cooldownReason: '',
    rateLimitHits: 0,
    circuitState: 'closed',
    circuitOpenUntilMs: 0,
    circuitRemainingSec: 0,
    circuitFailures: 0,
    halfOpenProbeInFlight: false,
    halfOpenProbeStartedMs: 0,
    adaptiveBgSuspendedUntilMs: 0,
    adaptiveBgRemainingSec: 0,
    adaptiveReason: '',
    highLatencyStreak: 0,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastFailureCode: '',
    lastLatencyMs: 0,
  };
  if (!db) return empty;
  try {
    const row = rawOrigin
      ? db.get('SELECT * FROM nextcloud_runtime_state WHERE installation_key = ?', key)
      : db.get('SELECT * FROM nextcloud_runtime_state ORDER BY updated_at DESC LIMIT 1');
    if (!row) return empty;
    const now = Date.now();
    const cooldownUntilMs = Number(row.cooldown_until_ms || 0);
    const circuitOpenUntilMs = Number(row.circuit_open_until_ms || 0);
    const adaptiveBgSuspendedUntilMs = Number(row.adaptive_bg_suspended_until_ms || 0);
    let circuitState = String(row.circuit_state || 'closed');
    if (circuitState === 'open' && circuitOpenUntilMs > 0 && now >= circuitOpenUntilMs) {
      circuitState = 'half_open';
    }
    return {
      installationKey: row.installation_key || key,
      cooldownUntilMs,
      cooldownRemainingSec: cooldownUntilMs > now ? Math.max(1, Math.ceil((cooldownUntilMs - now) / 1000)) : 0,
      cooldownReason: cooldownUntilMs > now ? String(row.cooldown_reason || '') : '',
      rateLimitHits: Number(row.rate_limit_hits || 0),
      circuitState,
      circuitOpenUntilMs,
      circuitRemainingSec: circuitOpenUntilMs > now ? Math.max(1, Math.ceil((circuitOpenUntilMs - now) / 1000)) : 0,
      circuitFailures: Number(row.circuit_failures || 0),
      halfOpenProbeInFlight: Boolean(row.half_open_probe_in_flight) && (now - Number(row.half_open_probe_started_ms || 0) < HALF_OPEN_PROBE_TIMEOUT_MS),
      halfOpenProbeStartedMs: Number(row.half_open_probe_started_ms || 0),
      adaptiveBgSuspendedUntilMs,
      adaptiveBgRemainingSec: adaptiveBgSuspendedUntilMs > now ? Math.max(1, Math.ceil((adaptiveBgSuspendedUntilMs - now) / 1000)) : 0,
      adaptiveReason: adaptiveBgSuspendedUntilMs > now ? String(row.adaptive_reason || '') : '',
      highLatencyStreak: Number(row.high_latency_streak || 0),
      lastSuccessAt: row.last_success_at || null,
      lastFailureAt: row.last_failure_at || null,
      lastFailureCode: String(row.last_failure_code || ''),
      lastLatencyMs: Number(row.last_latency_ms || 0),
    };
  } catch {
    return empty;
  }
}

export function resetNextcloudRuntimeState(db = boundControlDb, rawOrigin = '') {
  upstreamBreakers.clear();
  upstreamHostScheduler.clear();
  if (!db) return;
  try {
    const nowSql = utcNowSql();
    if (rawOrigin) {
      const key = normalizeOriginKey(rawOrigin);
      db.run(
        `UPDATE nextcloud_runtime_state
         SET cooldown_until_ms = 0, cooldown_reason = '', rate_limit_hits = 0,
             circuit_state = 'closed', circuit_open_until_ms = 0, circuit_failures = 0,
             half_open_probe_in_flight = 0, half_open_probe_started_ms = 0,
             adaptive_bg_suspended_until_ms = 0, adaptive_reason = '', high_latency_streak = 0,
             updated_at = ?
         WHERE installation_key = ?`,
        nowSql,
        key
      );
    } else {
      db.run(
        `UPDATE nextcloud_runtime_state
         SET cooldown_until_ms = 0, cooldown_reason = '', rate_limit_hits = 0,
             circuit_state = 'closed', circuit_open_until_ms = 0, circuit_failures = 0,
             half_open_probe_in_flight = 0, half_open_probe_started_ms = 0,
             adaptive_bg_suspended_until_ms = 0, adaptive_reason = '', high_latency_streak = 0,
             updated_at = ?`,
        nowSql
      );
    }
  } catch { /* non-fatal */ }
}

function tryClaimHalfOpenProbe(db, installationKey, nowMs) {
  if (!db) return true;
  try {
    ensureRuntimeRow(db, installationKey);
    const staleBefore = nowMs - HALF_OPEN_PROBE_TIMEOUT_MS;
    const res = db.run(
      `UPDATE nextcloud_runtime_state
       SET circuit_state = 'half_open',
           half_open_probe_in_flight = 1,
           half_open_probe_started_ms = ?,
           updated_at = ?
       WHERE installation_key = ?
         AND circuit_open_until_ms <= ?
         AND (half_open_probe_in_flight = 0 OR half_open_probe_started_ms < ?)`,
      nowMs,
      utcNowSql(),
      installationKey,
      nowMs,
      staleBefore
    );
    return Number(res?.changes || 0) === 1;
  } catch {
    return true;
  }
}

function releaseHalfOpenProbe(db, installationKey) {
  if (!db) return;
  try {
    db.run(
      'UPDATE nextcloud_runtime_state SET half_open_probe_in_flight = 0, half_open_probe_started_ms = 0 WHERE installation_key = ?',
      installationKey
    );
  } catch { /* non-fatal */ }
}

function recordRuntimeSuccess(db, installationKey, durationMs, settings) {
  if (!db) return;
  const nowMs = Date.now();
  const nowSql = utcNowSql();
  const isSlow = durationMs >= settings.highLatencyThresholdMs;
  try {
    ensureRuntimeRow(db, installationKey);
    const cur = getNextcloudRuntimeState(db, installationKey);
    const nextSlowStreak = isSlow ? (cur.highLatencyStreak + 1) : 0;
    let adaptiveUntil = cur.adaptiveBgSuspendedUntilMs > nowMs ? cur.adaptiveBgSuspendedUntilMs : 0;
    let adaptiveReason = cur.adaptiveReason || '';
    if (nextSlowStreak >= HIGH_LATENCY_STREAK_THRESHOLD) {
      adaptiveUntil = Math.max(adaptiveUntil, nowMs + settings.rateLimitCooldownSeconds * 1000);
      adaptiveReason = 'high_latency';
      cancelQueuedNextcloudRequests({
        origin: installationKey,
        backgroundOnly: true,
        reasonCode: 'NEXTCLOUD_ADAPTIVE_BACKOFF',
        message: 'Фоновые запросы Nextcloud временно приостановлены из-за высокой задержки сервера',
      });
    }
    db.run(
      `UPDATE nextcloud_runtime_state
       SET cooldown_until_ms = CASE WHEN cooldown_until_ms <= ? THEN 0 ELSE cooldown_until_ms END,
           cooldown_reason = CASE WHEN cooldown_until_ms <= ? THEN '' ELSE cooldown_reason END,
           rate_limit_hits = CASE WHEN cooldown_until_ms <= ? THEN 0 ELSE rate_limit_hits END,
           circuit_state = 'closed',
           circuit_open_until_ms = 0,
           circuit_failures = 0,
           half_open_probe_in_flight = 0,
           half_open_probe_started_ms = 0,
           adaptive_bg_suspended_until_ms = ?,
           adaptive_reason = ?,
           high_latency_streak = ?,
           last_success_at = ?,
           last_latency_ms = ?,
           updated_at = ?
       WHERE installation_key = ?`,
      nowMs, nowMs, nowMs,
      adaptiveUntil, adaptiveReason, nextSlowStreak,
      nowSql, Math.max(0, Math.round(durationMs)), nowSql,
      installationKey
    );
  } catch { /* non-fatal */ }
}

function recordRuntimeRateLimit(db, installationKey, retryAfterSec, settings, { baseBackoffSec = undefined, jitterRatio = 0.2 } = {}) {
  const nowMs = Date.now();
  const nowSql = utcNowSql();
  const effectiveBase = Number.isFinite(Number(baseBackoffSec)) && Number(baseBackoffSec) > 0
    ? Number(baseBackoffSec)
    : settings.rateLimitCooldownSeconds;
  let finalRetrySec = Math.max(1, Number(retryAfterSec) || effectiveBase);
  try {
    if (db) {
      ensureRuntimeRow(db, installationKey);
      const cur = getNextcloudRuntimeState(db, installationKey);
      const nextHits = Math.min(10, cur.rateLimitHits + 1);
      const expSec = Math.min(3600, effectiveBase * Math.pow(2, Math.min(4, Math.max(0, nextHits - 1))));
      const effectiveSec = Math.max(Number(retryAfterSec) || 0, expSec);
      const jitterSec = jitterRatio > 0 ? Math.floor(Math.random() * Math.max(1, effectiveSec * jitterRatio)) : 0;
      const delaySec = Math.min(3600, effectiveSec + jitterSec);
      const untilMs = Math.max(cur.cooldownUntilMs, nowMs + delaySec * 1000);
      finalRetrySec = Math.max(1, Math.ceil((untilMs - nowMs) / 1000));
      db.run(
        `UPDATE nextcloud_runtime_state
         SET cooldown_until_ms = ?,
             cooldown_reason = 'rate_limit',
             rate_limit_hits = ?,
             half_open_probe_in_flight = 0,
             half_open_probe_started_ms = 0,
             adaptive_bg_suspended_until_ms = ?,
             adaptive_reason = 'rate_limit',
             last_failure_at = ?,
             last_failure_code = 'UPSTREAM_RATE_LIMIT',
             updated_at = ?
         WHERE installation_key = ?`,
        untilMs,
        nextHits,
        Math.max(cur.adaptiveBgSuspendedUntilMs, untilMs),
        nowSql,
        nowSql,
        installationKey
      );
    }
  } catch { /* non-fatal */ }
  cancelQueuedNextcloudRequests({
    origin: installationKey,
    backgroundOnly: true,
    reasonCode: 'UPSTREAM_RATE_LIMIT',
    message: 'Nextcloud ограничил частоту запросов. Фоновые операции приостановлены.',
  });
  return finalRetrySec;
}

function recordRuntimeUpstreamFailure(db, installationKey, code, settings, { isHalfOpenProbe = false, isBg = false } = {}) {
  const nowMs = Date.now();
  const nowSql = utcNowSql();
  const threshold = isBg ? 4 : CIRCUIT_FAILURE_THRESHOLD;
  try {
    if (!db) return;
    ensureRuntimeRow(db, installationKey);
    const cur = getNextcloudRuntimeState(db, installationKey);
    const nextFailures = cur.circuitFailures + 1;
    const reachedThreshold = isHalfOpenProbe || nextFailures >= threshold;
    // Isolate background 503s from interactive circuit breaker: background failures suspend background
    // traffic once threshold is reached, while interactive failures open the shared circuit breaker.
    const shouldOpenSharedCircuit = !isBg && reachedThreshold;
    const openUntilMs = shouldOpenSharedCircuit
      ? nowMs + settings.circuitBreakerRecoverySeconds * 1000
      : cur.circuitOpenUntilMs;
    const bgSuspendUntilMs = reachedThreshold
      ? Math.max(cur.adaptiveBgSuspendedUntilMs, nowMs + settings.rateLimitCooldownSeconds * 1000)
      : cur.adaptiveBgSuspendedUntilMs;
    db.run(
      `UPDATE nextcloud_runtime_state
       SET circuit_state = ?,
           circuit_open_until_ms = ?,
           circuit_failures = ?,
           half_open_probe_in_flight = 0,
           half_open_probe_started_ms = 0,
           adaptive_bg_suspended_until_ms = ?,
           adaptive_reason = ?,
           last_failure_at = ?,
           last_failure_code = ?,
           updated_at = ?
       WHERE installation_key = ?`,
      shouldOpenSharedCircuit ? 'open' : cur.circuitState,
      openUntilMs,
      nextFailures,
      bgSuspendUntilMs,
      reachedThreshold ? (code || 'upstream_outage') : cur.adaptiveReason,
      nowSql,
      String(code || 'UPSTREAM_UNAVAILABLE').slice(0, 64),
      nowSql,
      installationKey
    );
    if (reachedThreshold) {
      cancelQueuedNextcloudRequests({
        origin: installationKey,
        backgroundOnly: true,
        reasonCode: shouldOpenSharedCircuit ? 'UPSTREAM_CIRCUIT_OPEN' : 'NEXTCLOUD_ADAPTIVE_BACKOFF',
        message: 'Сервер Nextcloud временно перегружен. Фоновые запросы приостановлены.',
      });
    }
  } catch { /* non-fatal */ }
}

/* ==================== Distributed Global & Per-User RPM Rate Buckets ==================== */

function consumeDistributedRateBucket(db, bucketKey, windowStart, maxCount) {
  if (!db) return { allowed: true, count: 1, retryAfterSec: 0 };
  const nowSql = utcNowSql();
  try {
    if (isMysqlDb(db)) {
      db.run(
        `INSERT INTO nextcloud_rate_buckets (bucket_key, window_start, request_count, updated_at)
         VALUES (?, ?, 1, ?)
         ON DUPLICATE KEY UPDATE
           request_count = IF(window_start = VALUES(window_start), request_count + 1, 1),
           window_start = VALUES(window_start),
           updated_at = VALUES(updated_at)`,
        bucketKey,
        windowStart,
        nowSql
      );
    } else {
      db.run(
        `INSERT INTO nextcloud_rate_buckets (bucket_key, window_start, request_count, updated_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET
           request_count = CASE WHEN nextcloud_rate_buckets.window_start = excluded.window_start THEN nextcloud_rate_buckets.request_count + 1 ELSE 1 END,
           window_start = excluded.window_start,
           updated_at = excluded.updated_at`,
        bucketKey,
        windowStart,
        nowSql
      );
    }
    const row = db.get('SELECT window_start AS ws, request_count AS cnt FROM nextcloud_rate_buckets WHERE bucket_key = ?', bucketKey);
    const cnt = Number(row?.cnt || 1);
    const retryAfterSec = Math.max(1, Math.ceil(((windowStart + 60_000) - Date.now()) / 1000));
    return { allowed: cnt <= maxCount, count: cnt, retryAfterSec };
  } catch (err) {
    if (isMissingSchemaError(err)) return { allowed: true, count: 1, retryAfterSec: 0 };
    return { allowed: true, count: 1, retryAfterSec: 0 };
  }
}

/* ==================== Sanitized Telemetry Recording ==================== */

function writeMetricBucket(db, granularity, bucketStart, installationKey, component, triggerMode, employeeId, deltas) {
  if (!db) return;
  const cols = [
    deltas.totalRequests || 0,
    deltas.successCount || 0,
    deltas.failureCount || 0,
    deltas.status2xx || 0,
    deltas.status3xx || 0,
    deltas.status401 || 0,
    deltas.status403 || 0,
    deltas.status404 || 0,
    deltas.status429 || 0,
    deltas.status5xx || 0,
    deltas.timeoutCount || 0,
    deltas.dedupedCount || 0,
    deltas.rateLimitedCount || 0,
    deltas.retryCount || 0,
    deltas.blockedCount || 0,
    deltas.totalLatencyMs || 0,
    deltas.latencySamples || 0,
  ];
  try {
    if (isMysqlDb(db)) {
      db.run(
        `INSERT INTO nextcloud_request_metrics (
           bucket_granularity, bucket_start, installation_key, component, trigger_mode, employee_id,
           total_requests, success_count, failure_count,
           status_2xx, status_3xx, status_401, status_403, status_404, status_429, status_5xx,
           timeout_count, deduped_count, rate_limited_count, retry_count, blocked_count,
           total_latency_ms, latency_samples
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           total_requests = total_requests + VALUES(total_requests),
           success_count = success_count + VALUES(success_count),
           failure_count = failure_count + VALUES(failure_count),
           status_2xx = status_2xx + VALUES(status_2xx),
           status_3xx = status_3xx + VALUES(status_3xx),
           status_401 = status_401 + VALUES(status_401),
           status_403 = status_403 + VALUES(status_403),
           status_404 = status_404 + VALUES(status_404),
           status_429 = status_429 + VALUES(status_429),
           status_5xx = status_5xx + VALUES(status_5xx),
           timeout_count = timeout_count + VALUES(timeout_count),
           deduped_count = deduped_count + VALUES(deduped_count),
           rate_limited_count = rate_limited_count + VALUES(rate_limited_count),
           retry_count = retry_count + VALUES(retry_count),
           blocked_count = blocked_count + VALUES(blocked_count),
           total_latency_ms = total_latency_ms + VALUES(total_latency_ms),
           latency_samples = latency_samples + VALUES(latency_samples)`,
        granularity, bucketStart, installationKey, component, triggerMode, employeeId,
        ...cols
      );
    } else {
      db.run(
        `INSERT INTO nextcloud_request_metrics (
           bucket_granularity, bucket_start, installation_key, component, trigger_mode, employee_id,
           total_requests, success_count, failure_count,
           status_2xx, status_3xx, status_401, status_403, status_404, status_429, status_5xx,
           timeout_count, deduped_count, rate_limited_count, retry_count, blocked_count,
           total_latency_ms, latency_samples
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bucket_granularity, bucket_start, installation_key, component, trigger_mode, employee_id)
         DO UPDATE SET
           total_requests = total_requests + excluded.total_requests,
           success_count = success_count + excluded.success_count,
           failure_count = failure_count + excluded.failure_count,
           status_2xx = status_2xx + excluded.status_2xx,
           status_3xx = status_3xx + excluded.status_3xx,
           status_401 = status_401 + excluded.status_401,
           status_403 = status_403 + excluded.status_403,
           status_404 = status_404 + excluded.status_404,
           status_429 = status_429 + excluded.status_429,
           status_5xx = status_5xx + excluded.status_5xx,
           timeout_count = timeout_count + excluded.timeout_count,
           deduped_count = deduped_count + excluded.deduped_count,
           rate_limited_count = rate_limited_count + excluded.rate_limited_count,
           retry_count = retry_count + excluded.retry_count,
           blocked_count = blocked_count + excluded.blocked_count,
           total_latency_ms = total_latency_ms + excluded.total_latency_ms,
           latency_samples = latency_samples + excluded.latency_samples`,
        granularity, bucketStart, installationKey, component, triggerMode, employeeId,
        ...cols
      );
    }
  } catch { /* never let telemetry failures disrupt employee workflows */ }
}

export function recordNextcloudMetric(db, {
  installationKey = 'default',
  component = 'nextcloud',
  triggerMode = 'interactive',
  employeeId = 0,
  nowMs = Date.now(),
  ...deltas
}) {
  if (!db) return;
  const cleanOrigin = normalizeOriginKey(installationKey);
  const cleanComp = String(component || 'nextcloud').trim().slice(0, 48) || 'nextcloud';
  const cleanTrigger = triggerMode === 'background' ? 'background' : 'interactive';
  const cleanEmp = Number.isInteger(Number(employeeId)) && Number(employeeId) > 0 ? Number(employeeId) : 0;
  writeMetricBucket(db, 'minute', formatUtcBucket(nowMs, 'minute'), cleanOrigin, cleanComp, cleanTrigger, cleanEmp, deltas);
  writeMetricBucket(db, 'hour', formatUtcBucket(nowMs, 'hour'), cleanOrigin, cleanComp, cleanTrigger, cleanEmp, deltas);
}

/* ==================== HTTP 403 Brute-Force / Rate-Limit Classification ==================== */

export function isRateLimitOrWaf403(res) {
  if (!res || res.status !== 403) return false;
  const h = res.headers || {};
  if (h['retry-after']) return true;
  if (h['x-nextcloud-bruteforce'] || h['oc-bruteforce']) return true;
  if (h['x-ratelimit-remaining'] === '0' || h['oc-ratelimit-remaining'] === '0') return true;
  if (h['cf-mitigated']) return true;
  if (res.body && Buffer.isBuffer(res.body) && res.body.length > 0) {
    const sample = res.body.subarray(0, 2048).toString('utf8').toLowerCase();
    if (
      sample.includes('brute force')
      || sample.includes('bruteforce')
      || sample.includes('too many requests')
      || sample.includes('rate limit')
      || sample.includes('ratelimit')
      || sample.includes('mod_security')
      || sample.includes('modsecurity')
      || sample.includes('"statuscode":429')
      || sample.includes('"statuscode": 429')
    ) {
      return true;
    }
  }
  return false;
}

/* ==================== Priority Bounded Queue Acquisition ==================== */

function drainOriginQueue(origin, maxInteractive, maxBackground) {
  const st = localQueues.get(origin);
  if (!st) return;
  while (st.interactiveQueue.length > 0 && st.activeInteractive < maxInteractive) {
    const next = st.interactiveQueue.shift();
    if (next.aborted) continue;
    st.activeInteractive++;
    next.resolve(makeQueueReleaser(origin, 'interactive', maxInteractive, maxBackground));
  }
  while (st.backgroundQueue.length > 0 && st.interactiveQueue.length === 0 && st.activeBackground < maxBackground) {
    const next = st.backgroundQueue.shift();
    if (next.aborted) continue;
    st.activeBackground++;
    next.resolve(makeQueueReleaser(origin, 'background', maxInteractive, maxBackground));
  }
}

function makeQueueReleaser(origin, priority, maxInteractive, maxBackground) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const st = localQueues.get(origin);
    if (!st) return;
    if (priority === 'background') st.activeBackground = Math.max(0, st.activeBackground - 1);
    else st.activeInteractive = Math.max(0, st.activeInteractive - 1);
    drainOriginQueue(origin, maxInteractive, maxBackground);
  };
}

function acquireGovernedSlot(origin, { priority = 'interactive', maxInteractive = 3, maxBackground = 1, signal = null } = {}) {
  const isBg = priority === 'background';
  const st = getQueueState(origin);
  const maxI = Math.max(1, Number(maxInteractive) || 3);
  const maxB = Math.max(0, Number(maxBackground) ?? 1);
  if (signal?.aborted) {
    return Promise.reject(new HttpError(503, 'Запрос к Nextcloud отменён', 'UPSTREAM_ABORTED'));
  }
  if (!isBg && st.activeInteractive < maxI) {
    st.activeInteractive++;
    return Promise.resolve(makeQueueReleaser(origin, 'interactive', maxI, maxB));
  }
  if (isBg && maxB > 0 && st.activeBackground < maxB && st.interactiveQueue.length === 0) {
    st.activeBackground++;
    return Promise.resolve(makeQueueReleaser(origin, 'background', maxI, maxB));
  }
  const totalQueued = st.interactiveQueue.length + st.backgroundQueue.length;
  if (totalQueued >= MAX_QUEUE_SIZE || (isBg && maxB === 0)) {
    return Promise.reject(new HttpError(503, 'Очередь запросов к Nextcloud переполнена. Повторите позже.', 'UPSTREAM_QUEUE_FULL'));
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, aborted: false };
    if (signal) {
      const onAbort = () => {
        waiter.aborted = true;
        localMetricsRuntime.cancelledObsoleteSession++;
        const q = isBg ? st.backgroundQueue : st.interactiveQueue;
        const idx = q.indexOf(waiter);
        if (idx !== -1) q.splice(idx, 1);
        reject(new HttpError(503, 'Запрос к Nextcloud отменён', 'UPSTREAM_ABORTED'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const origResolve = waiter.resolve;
      waiter.resolve = rel => {
        signal.removeEventListener('abort', onAbort);
        origResolve(rel);
      };
    }
    if (isBg) st.backgroundQueue.push(waiter);
    else st.interactiveQueue.push(waiter);
  });
}

function delayBrief(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

/* ==================== Centralized Governed Nextcloud Outbound Request ==================== */

export async function governedNextcloudRequest(rawUrl, cfg, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = undefined,
  maxBytes = undefined,
  allowedHosts = null,
  stream = false,
  skipCircuit = false,
  priority = 'interactive',
  db = undefined,
  component = 'nextcloud',
  employeeId = 0,
  dedupeKey = '',
  retryable = false,
  signal = null,
} = {}) {
  const activeDb = db !== undefined ? db : boundControlDb;
  const isBg = priority === 'background';
  const triggerMode = isBg ? 'background' : 'interactive';
  const parsed = validateIntegrationUrl(rawUrl, cfg, { allowedHosts });
  const origin = parsed.origin.toLowerCase();

  const settings = getNextcloudControlSettings(activeDb);
  const policy = getEffectiveNextcloudPolicy(settings);

  // 1. Emergency & operating-mode gate
  if (!policy.allowInteractive) {
    recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId, blockedCount: 1 });
    throw new HttpError(
      503,
      settings.emergencyReason
        ? `Трафик Nextcloud приостановлен администратором: ${settings.emergencyReason}`
        : 'Весь трафик Nextcloud временно приостановлен администратором',
      'NEXTCLOUD_SUSPENDED'
    );
  }
  if (isBg && boundControlSharedDir) {
    const updPause = isUpdatePauseActive(boundControlSharedDir);
    if (updPause.paused) {
      recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId, blockedCount: 1 });
      throw new HttpError(
        503,
        'Фоновые запросы Nextcloud временно приостановлены на время обновления системы',
        'UPDATE_COUNTDOWN_PAUSED'
      );
    }
  }
  if (isBg && !policy.allowBackground) {
    recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId, blockedCount: 1 });
    const code = policy.pauseBackground ? 'NEXTCLOUD_BACKGROUND_PAUSED' : 'NEXTCLOUD_MANUAL_MODE';
    const msg = policy.pauseBackground
      ? 'Фоновые запросы Nextcloud приостановлены администратором'
      : 'Nextcloud работает в ручном режиме — фоновые запросы отключены';
    throw new HttpError(503, msg, code);
  }

  // 2. Request deduplication for identical in-flight read operations
  const cleanDedupeKey = !stream && dedupeKey ? `${origin}|${triggerMode}|${dedupeKey}` : '';
  if (cleanDedupeKey && inFlightReads.has(cleanDedupeKey)) {
    localMetricsRuntime.suppressedDuplicatesSession++;
    recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId, dedupedCount: 1 });
    return inFlightReads.get(cleanDedupeKey);
  }

  const runAttempt = async (attemptIdx) => {
    const nowMs = Date.now();
    // 3. Distributed cooldown, adaptive backoff & circuit breaker check
    const rt = getNextcloudRuntimeState(activeDb, origin);
    let claimedHalfOpen = false;
    if (!skipCircuit) {
      if (rt.cooldownRemainingSec > 0) {
        recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId, rateLimitedCount: 1, blockedCount: 1 });
        const err = new HttpError(429, 'Nextcloud ограничил частоту запросов. Повторите позже.', 'UPSTREAM_RATE_LIMIT');
        err.retryAfterSec = rt.cooldownRemainingSec;
        throw err;
      }
      if (isBg && rt.adaptiveBgRemainingSec > 0) {
        recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId, blockedCount: 1 });
        const err = new HttpError(503, 'Фоновые запросы Nextcloud временно снижены защитой от перегрузки.', 'NEXTCLOUD_ADAPTIVE_BACKOFF');
        err.retryAfterSec = rt.adaptiveBgRemainingSec;
        throw err;
      }
      if (rt.circuitState === 'open' && rt.circuitRemainingSec > 0) {
        recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId, blockedCount: 1 });
        const err = new HttpError(503, 'Защитная пауза подключений к Nextcloud (circuit breaker). Повторите позже.', 'UPSTREAM_CIRCUIT_OPEN');
        err.retryAfterSec = rt.circuitRemainingSec;
        throw err;
      }
      if (rt.circuitState === 'half_open') {
        if (isBg) {
          recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId, blockedCount: 1 });
          const err = new HttpError(503, 'Ожидается контрольная проверка восстановления Nextcloud.', 'UPSTREAM_CIRCUIT_OPEN');
          err.retryAfterSec = Math.max(5, settings.circuitBreakerRecoverySeconds);
          throw err;
        }
        claimedHalfOpen = tryClaimHalfOpenProbe(activeDb, origin, nowMs);
        if (!claimedHalfOpen) {
          recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId, blockedCount: 1 });
          const err = new HttpError(503, 'Выполняется контрольная проверка восстановления Nextcloud. Повторите позже.', 'UPSTREAM_CIRCUIT_OPEN');
          err.retryAfterSec = 10;
          throw err;
        }
      }
    }

    // 4. Distributed Global RPM & Per-User RPM limits (shared across all Passenger workers)
    const minuteStart = Math.floor(nowMs / 60_000) * 60_000;
    const globalCheck = consumeDistributedRateBucket(activeDb, `g:${origin}`, minuteStart, policy.globalRpmLimit);
    if (!globalCheck.allowed) {
      if (claimedHalfOpen) releaseHalfOpenProbe(activeDb, origin);
      recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId, rateLimitedCount: 1, blockedCount: 1 });
      const err = new HttpError(429, 'Достигнут глобальный лимит запросов к Nextcloud. Повторите позже.', 'UPSTREAM_RATE_LIMIT');
      err.retryAfterSec = globalCheck.retryAfterSec;
      err._localBudgetExceeded = true;
      throw err;
    }
    const empId = Number.isInteger(Number(employeeId)) && Number(employeeId) > 0 ? Number(employeeId) : 0;
    if (empId > 0) {
      const userCheck = consumeDistributedRateBucket(activeDb, `u:${origin}:${empId}`, minuteStart, policy.perUserRpmLimit);
      if (!userCheck.allowed) {
        if (claimedHalfOpen) releaseHalfOpenProbe(activeDb, origin);
        recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId: empId, rateLimitedCount: 1, blockedCount: 1 });
        const err = new HttpError(429, 'Достигнут лимит запросов сотрудника к Nextcloud. Повторите позже.', 'UPSTREAM_RATE_LIMIT');
        err.retryAfterSec = userCheck.retryAfterSec;
        err._localBudgetExceeded = true;
        throw err;
      }
    }

    // 5. Controlled concurrency with interactive priority & bounded queue
    let releaseSlot;
    try {
      releaseSlot = await acquireGovernedSlot(origin, {
        priority,
        maxInteractive: policy.maxInteractiveConcurrency,
        maxBackground: policy.maxBackgroundConcurrency,
        signal,
      });
    } catch (qErr) {
      if (claimedHalfOpen) releaseHalfOpenProbe(activeDb, origin);
      recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId: empId, blockedCount: 1 });
      throw qErr;
    }

    let handoffStreamRelease = false;
    const effectiveTimeoutMs = stream
      ? Math.max(settings.requestTimeoutMs, Number(timeoutMs) || 20_000)
      : (timeoutMs !== undefined ? Math.min(Number(timeoutMs), settings.requestTimeoutMs) : settings.requestTimeoutMs);
    const effectiveCfg = {
      ...cfg,
      integrations: {
        ...(cfg?.integrations || {}),
        hostMaxInteractiveConcurrency: policy.maxInteractiveConcurrency,
        hostMaxBackgroundConcurrency: Math.max(1, policy.maxBackgroundConcurrency || 1),
        rateLimitBaseBackoffSec: cfg?.integrations?.rateLimitBaseBackoffSec ?? settings.rateLimitCooldownSeconds,
      },
    };
    const startedMs = Date.now();
    try {
      const res = await safeOutboundRequest(rawUrl, effectiveCfg, {
        method,
        headers,
        body,
        timeoutMs: effectiveTimeoutMs,
        maxBytes,
        allowedHosts,
        stream,
        skipCircuit: skipCircuit || !isBg, // Interactive calls use distributed DB circuit state; background calls keep separate bg: cooldown scheduling.
        priority,
      });
      const durationMs = Math.max(0, Date.now() - startedMs);
      const disguised429 = isRateLimitOrWaf403(res);
      const status = disguised429 ? 429 : Number(res.status || 0);
      if (disguised429) {
        res.status = 429;
        res._disguised403RateLimit = true;
      }

      const metricDelta = {
        totalRequests: 1,
        retryCount: attemptIdx > 0 ? 1 : 0,
        totalLatencyMs: durationMs,
        latencySamples: 1,
      };
      if (status >= 200 && status < 300) { metricDelta.successCount = 1; metricDelta.status2xx = 1; }
      else if (status >= 300 && status < 400) { metricDelta.successCount = 1; metricDelta.status3xx = 1; }
      else if (status === 401) { metricDelta.failureCount = 1; metricDelta.status401 = 1; }
      else if (status === 403) { metricDelta.failureCount = 1; metricDelta.status403 = 1; }
      else if (status === 404) { metricDelta.failureCount = 1; metricDelta.status404 = 1; }
      else if (status === 429) { metricDelta.failureCount = 1; metricDelta.status429 = 1; metricDelta.rateLimitedCount = 1; }
      else if (status >= 500) { metricDelta.failureCount = 1; metricDelta.status5xx = 1; }
      else { metricDelta.failureCount = 1; }
      recordNextcloudMetric(activeDb, { installationKey: origin, component, triggerMode, employeeId: empId, ...metricDelta });

      if (status === 429) {
        const retrySec = recordRuntimeRateLimit(activeDb, origin, res.retryAfterSec, settings, {
          baseBackoffSec: cfg?.integrations?.rateLimitBaseBackoffSec,
          jitterRatio: cfg?.integrations?.rateLimitJitterRatio ?? 0.2,
        });
        res.retryAfterSec = retrySec;
        upstreamHostScheduler.recordRateLimit(origin, retrySec, {
          baseBackoffSec: retrySec,
          jitterRatio: 0,
        });
      } else if (status === 502 || status === 503 || status === 504) {
        recordRuntimeUpstreamFailure(activeDb, origin, `HTTP_${status}`, settings, { isHalfOpenProbe: claimedHalfOpen, isBg });
      } else if (status >= 500) {
        recordRuntimeUpstreamFailure(activeDb, origin, `HTTP_${status}`, settings, { isHalfOpenProbe: claimedHalfOpen, isBg });
      } else {
        recordRuntimeSuccess(activeDb, origin, durationMs, settings);
      }

      if (stream && res.stream) {
        handoffStreamRelease = true;
        const origDestroy = res.destroy;
        const onDone = () => releaseSlot();
        res.stream.once('end', onDone);
        res.stream.once('close', onDone);
        res.stream.once('error', onDone);
        res.destroy = () => {
          onDone();
          origDestroy();
        };
      }
      return res;
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedMs);
      const isCircuitOpenErr = err?.code === 'UPSTREAM_CIRCUIT_OPEN';
      const isTimeout = err?.code === 'UPSTREAM_TIMEOUT' || Number(err?.status) === 504;
      const isRl = err?.code === 'UPSTREAM_RATE_LIMIT' || Number(err?.status) === 429;
      const is5xx = !isCircuitOpenErr && (
        [502, 503, 504].includes(Number(err?.status))
        || ['UPSTREAM_UNREACHABLE', 'UPSTREAM_DNS_ERROR', 'UPSTREAM_UNAVAILABLE'].includes(err?.code)
      );
      recordNextcloudMetric(activeDb, {
        installationKey: origin,
        component,
        triggerMode,
        employeeId: empId,
        totalRequests: 1,
        failureCount: 1,
        timeoutCount: isTimeout ? 1 : 0,
        rateLimitedCount: isRl ? 1 : 0,
        status429: isRl ? 1 : 0,
        status5xx: is5xx ? 1 : 0,
        retryCount: attemptIdx > 0 ? 1 : 0,
        totalLatencyMs: durationMs,
        latencySamples: 1,
      });
      if (isRl) {
        recordRuntimeRateLimit(activeDb, origin, err?.retryAfterSec || 0, settings, {
          baseBackoffSec: cfg?.integrations?.rateLimitBaseBackoffSec,
          jitterRatio: cfg?.integrations?.rateLimitJitterRatio ?? 0.2,
        });
      } else if (isTimeout || is5xx) {
        recordRuntimeUpstreamFailure(activeDb, origin, err?.code || 'UPSTREAM_ERROR', settings, { isHalfOpenProbe: claimedHalfOpen, isBg });
      } else if (claimedHalfOpen) {
        releaseHalfOpenProbe(activeDb, origin);
      }
      throw err;
    } finally {
      if (!handoffStreamRelease) releaseSlot();
    }
  };

  const executeWithBoundedRetries = async () => {
    const maxRetries = (retryable && !isBg && !stream) ? Math.min(2, settings.maxRetryAttempts) : 0;
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await runAttempt(attempt);
        if (attempt < maxRetries && [502, 503, 504].includes(res.status)) {
          await delayBrief(Math.min(1500, 250 * Math.pow(2, attempt)));
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        const canRetry = attempt < maxRetries
          && !err?._localBudgetExceeded
          && ['UPSTREAM_TIMEOUT', 'UPSTREAM_UNREACHABLE', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_DNS_ERROR'].includes(err?.code);
        if (!canRetry) throw err;
        await delayBrief(Math.min(1500, 250 * Math.pow(2, attempt)));
      }
    }
    throw lastErr;
  };

  if (cleanDedupeKey) {
    const promise = executeWithBoundedRetries().finally(() => {
      if (inFlightReads.get(cleanDedupeKey) === promise) inFlightReads.delete(cleanDedupeKey);
    });
    inFlightReads.set(cleanDedupeKey, promise);
    return promise;
  }
  return executeWithBoundedRetries();
}

/* ==================== Dashboard Telemetry Aggregation (100% Local DB, ZERO Nextcloud Requests) ==================== */

const RANGE_SPECS = Object.freeze({
  '1h': { granularity: 'minute', windowMs: 60 * 60_000, bucketMs: 60_000, points: 60 },
  '24h': { granularity: 'hour', windowMs: 24 * 3600_000, bucketMs: 3600_000, points: 24 },
  '7d': { granularity: 'hour', windowMs: 7 * 24 * 3600_000, bucketMs: 3600_000, points: 168 },
  '30d': { granularity: 'hour', windowMs: 30 * 24 * 3600_000, bucketMs: 3600_000, points: 720 },
});

export function buildNextcloudDashboardReport(db, { range = '24h', defaultBaseUrl = '' } = {}) {
  const cleanRange = Object.hasOwn(RANGE_SPECS, range) ? range : '24h';
  const spec = RANGE_SPECS[cleanRange];
  const nowMs = Date.now();
  const settings = getNextcloudControlSettings(db, { fresh: true });
  const effective = getEffectiveNextcloudPolicy(settings);
  const runtime = getNextcloudRuntimeState(db, defaultBaseUrl);
  const liveQueues = getLiveQueueStats();

  const sinceRangeSql = formatUtcBucket(nowMs - spec.windowMs, spec.granularity);
  const since1mSql = formatUtcBucket(nowMs - 60_000, 'minute');
  const since1hSql = formatUtcBucket(nowMs - 3600_000, 'minute');

  const safeQuery = (fn, fallback) => {
    try { return fn(); } catch { return fallback; }
  };

  const live1m = safeQuery(() => db.get(
    `SELECT COALESCE(SUM(total_requests), 0) AS total,
            COALESCE(SUM(deduped_count), 0) AS deduped,
            COALESCE(SUM(rate_limited_count), 0) AS rateLimited
     FROM nextcloud_request_metrics
     WHERE bucket_granularity = 'minute' AND bucket_start >= ?`,
    since1mSql
  ), { total: 0, deduped: 0, rateLimited: 0 });

  const live1h = safeQuery(() => db.get(
    `SELECT COALESCE(SUM(total_requests), 0) AS total,
            COALESCE(SUM(success_count), 0) AS success,
            COALESCE(SUM(failure_count), 0) AS failure,
            COALESCE(SUM(deduped_count), 0) AS deduped,
            COALESCE(SUM(rate_limited_count), 0) AS rateLimited,
            COALESCE(SUM(retry_count), 0) AS retries,
            COALESCE(SUM(blocked_count), 0) AS blocked,
            COALESCE(SUM(total_latency_ms), 0) AS totalLatencyMs,
            COALESCE(SUM(latency_samples), 0) AS latencySamples
     FROM nextcloud_request_metrics
     WHERE bucket_granularity = 'minute' AND bucket_start >= ?`,
    since1hSql
  ), {});

  const totals = safeQuery(() => db.get(
    `SELECT COALESCE(SUM(total_requests), 0) AS totalRequests,
            COALESCE(SUM(success_count), 0) AS successCount,
            COALESCE(SUM(failure_count), 0) AS failureCount,
            COALESCE(SUM(CASE WHEN trigger_mode = 'interactive' THEN total_requests ELSE 0 END), 0) AS interactiveRequests,
            COALESCE(SUM(CASE WHEN trigger_mode = 'background' THEN total_requests ELSE 0 END), 0) AS backgroundRequests,
            COALESCE(SUM(status_2xx), 0) AS status2xx,
            COALESCE(SUM(status_3xx), 0) AS status3xx,
            COALESCE(SUM(status_401), 0) AS status401,
            COALESCE(SUM(status_403), 0) AS status403,
            COALESCE(SUM(status_404), 0) AS status404,
            COALESCE(SUM(status_429), 0) AS status429,
            COALESCE(SUM(status_5xx), 0) AS status5xx,
            COALESCE(SUM(timeout_count), 0) AS timeoutCount,
            COALESCE(SUM(deduped_count), 0) AS dedupedCount,
            COALESCE(SUM(rate_limited_count), 0) AS rateLimitedCount,
            COALESCE(SUM(retry_count), 0) AS retryCount,
            COALESCE(SUM(blocked_count), 0) AS blockedCount,
            COALESCE(SUM(total_latency_ms), 0) AS totalLatencyMs,
            COALESCE(SUM(latency_samples), 0) AS latencySamples
     FROM nextcloud_request_metrics
     WHERE bucket_granularity = ? AND bucket_start >= ?`,
    spec.granularity,
    sinceRangeSql
  ), {});

  const byComponent = safeQuery(() => db.all(
    `SELECT component,
            COALESCE(SUM(total_requests), 0) AS totalRequests,
            COALESCE(SUM(CASE WHEN trigger_mode = 'interactive' THEN total_requests ELSE 0 END), 0) AS interactiveRequests,
            COALESCE(SUM(CASE WHEN trigger_mode = 'background' THEN total_requests ELSE 0 END), 0) AS backgroundRequests,
            COALESCE(SUM(success_count), 0) AS successCount,
            COALESCE(SUM(failure_count), 0) AS failureCount,
            COALESCE(SUM(status_429), 0) AS status429,
            COALESCE(SUM(status_403), 0) AS status403,
            COALESCE(SUM(deduped_count), 0) AS dedupedCount,
            COALESCE(SUM(blocked_count), 0) AS blockedCount,
            COALESCE(SUM(total_latency_ms), 0) AS totalLatencyMs,
            COALESCE(SUM(latency_samples), 0) AS latencySamples
     FROM nextcloud_request_metrics
     WHERE bucket_granularity = ? AND bucket_start >= ?
     GROUP BY component
     ORDER BY totalRequests DESC, component ASC`,
    spec.granularity,
    sinceRangeSql
  ), []).map(r => ({
    component: r.component,
    totalRequests: Number(r.totalRequests || 0),
    interactiveRequests: Number(r.interactiveRequests || 0),
    backgroundRequests: Number(r.backgroundRequests || 0),
    successCount: Number(r.successCount || 0),
    failureCount: Number(r.failureCount || 0),
    status429: Number(r.status429 || 0),
    status403: Number(r.status403 || 0),
    dedupedCount: Number(r.dedupedCount || 0),
    blockedCount: Number(r.blockedCount || 0),
    avgLatencyMs: Number(r.latencySamples || 0) > 0 ? Math.round(Number(r.totalLatencyMs || 0) / Number(r.latencySamples)) : 0,
  }));

  const byEmployee = safeQuery(() => db.all(
    `SELECT m.employee_id AS employeeId,
            COALESCE(u.name, '') AS employeeName,
            COALESCE(SUM(m.total_requests), 0) AS totalRequests,
            COALESCE(SUM(CASE WHEN m.trigger_mode = 'interactive' THEN m.total_requests ELSE 0 END), 0) AS interactiveRequests,
            COALESCE(SUM(CASE WHEN m.trigger_mode = 'background' THEN m.total_requests ELSE 0 END), 0) AS backgroundRequests,
            COALESCE(SUM(m.success_count), 0) AS successCount,
            COALESCE(SUM(m.failure_count), 0) AS failureCount,
            COALESCE(SUM(m.rate_limited_count), 0) AS rateLimitedCount,
            COALESCE(SUM(m.deduped_count), 0) AS dedupedCount
     FROM nextcloud_request_metrics m
     LEFT JOIN users u ON u.id = m.employee_id
     WHERE m.bucket_granularity = ? AND m.bucket_start >= ?
     GROUP BY m.employee_id, u.name
     ORDER BY totalRequests DESC
     LIMIT 30`,
    spec.granularity,
    sinceRangeSql
  ), []).map(r => ({
    employeeId: Number(r.employeeId || 0),
    employeeName: Number(r.employeeId || 0) > 0 ? (r.employeeName || `ID #${r.employeeId}`) : 'System / Background',
    totalRequests: Number(r.totalRequests || 0),
    interactiveRequests: Number(r.interactiveRequests || 0),
    backgroundRequests: Number(r.backgroundRequests || 0),
    successCount: Number(r.successCount || 0),
    failureCount: Number(r.failureCount || 0),
    rateLimitedCount: Number(r.rateLimitedCount || 0),
    dedupedCount: Number(r.dedupedCount || 0),
  }));

  const rawSeries = safeQuery(() => db.all(
    `SELECT bucket_start AS bucketStart,
            COALESCE(SUM(total_requests), 0) AS totalRequests,
            COALESCE(SUM(CASE WHEN trigger_mode = 'interactive' THEN total_requests ELSE 0 END), 0) AS interactiveRequests,
            COALESCE(SUM(CASE WHEN trigger_mode = 'background' THEN total_requests ELSE 0 END), 0) AS backgroundRequests,
            COALESCE(SUM(success_count), 0) AS successCount,
            COALESCE(SUM(failure_count), 0) AS failureCount,
            COALESCE(SUM(rate_limited_count), 0) AS rateLimitedCount,
            COALESCE(SUM(deduped_count), 0) AS dedupedCount,
            COALESCE(SUM(total_latency_ms), 0) AS totalLatencyMs,
            COALESCE(SUM(latency_samples), 0) AS latencySamples
     FROM nextcloud_request_metrics
     WHERE bucket_granularity = ? AND bucket_start >= ?
     GROUP BY bucket_start
     ORDER BY bucket_start ASC`,
    spec.granularity,
    sinceRangeSql
  ), []);

  // Aggregate 7d / 30d hourly rows into clean chart points (max ~30-42 bars) for crisp visualization
  let series = rawSeries.map(r => ({
    bucketStart: String(r.bucketStart || ''),
    totalRequests: Number(r.totalRequests || 0),
    interactiveRequests: Number(r.interactiveRequests || 0),
    backgroundRequests: Number(r.backgroundRequests || 0),
    successCount: Number(r.successCount || 0),
    failureCount: Number(r.failureCount || 0),
    rateLimitedCount: Number(r.rateLimitedCount || 0),
    dedupedCount: Number(r.dedupedCount || 0),
    avgLatencyMs: Number(r.latencySamples || 0) > 0 ? Math.round(Number(r.totalLatencyMs || 0) / Number(r.latencySamples)) : 0,
  }));
  if (cleanRange === '30d' && series.length > 35) {
    const byDay = new Map();
    for (const p of series) {
      const day = p.bucketStart.slice(0, 10);
      const acc = byDay.get(day) || { bucketStart: day, totalRequests: 0, interactiveRequests: 0, backgroundRequests: 0, successCount: 0, failureCount: 0, rateLimitedCount: 0, dedupedCount: 0, _latSum: 0, _latCnt: 0 };
      acc.totalRequests += p.totalRequests;
      acc.interactiveRequests += p.interactiveRequests;
      acc.backgroundRequests += p.backgroundRequests;
      acc.successCount += p.successCount;
      acc.failureCount += p.failureCount;
      acc.rateLimitedCount += p.rateLimitedCount;
      acc.dedupedCount += p.dedupedCount;
      if (p.avgLatencyMs > 0) { acc._latSum += p.avgLatencyMs; acc._latCnt++; }
      byDay.set(day, acc);
    }
    series = [...byDay.values()].map(a => ({
      bucketStart: a.bucketStart,
      totalRequests: a.totalRequests,
      interactiveRequests: a.interactiveRequests,
      backgroundRequests: a.backgroundRequests,
      successCount: a.successCount,
      failureCount: a.failureCount,
      rateLimitedCount: a.rateLimitedCount,
      dedupedCount: a.dedupedCount,
      avgLatencyMs: a._latCnt > 0 ? Math.round(a._latSum / a._latCnt) : 0,
    }));
  }

  const accountsSummary = safeQuery(() => db.get(
    `SELECT COUNT(*) AS totalConfigured,
            COALESCE(SUM(CASE WHEN status = 'connected' THEN 1 ELSE 0 END), 0) AS connected,
            COALESCE(SUM(CASE WHEN status = 'needs_reauth' THEN 1 ELSE 0 END), 0) AS needsReauth,
            COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS errorCount,
            COALESCE(SUM(CASE WHEN files_status = 'connected' THEN 1 ELSE 0 END), 0) AS filesConnected,
            COALESCE(SUM(CASE WHEN talk_status = 'connected' THEN 1 ELSE 0 END), 0) AS talkConnected
     FROM user_integrations
     WHERE provider = 'nextcloud' AND access_secret_enc IS NOT NULL AND access_secret_enc != ''`
  ), {});

  const latencySamples = Number(totals.latencySamples || 0);
  const avgResponseMs = latencySamples > 0 ? Math.round(Number(totals.totalLatencyMs || 0) / latencySamples) : 0;
  const topComponent = byComponent.length > 0 ? byComponent[0] : null;

  return {
    range: cleanRange,
    generatedAt: new Date(nowMs).toISOString(),
    settings,
    effective,
    runtime,
    live: {
      requestsPerMinute: Number(live1m?.total || 0),
      requestsPerHour: Number(live1h?.total || 0),
      activeRequests: liveQueues.activeRequests,
      activeInteractive: liveQueues.activeInteractive,
      activeBackground: liveQueues.activeBackground,
      queuedRequests: liveQueues.queuedRequests,
      queuedInteractive: liveQueues.queuedInteractive,
      queuedBackground: liveQueues.queuedBackground,
      circuitState: runtime.circuitState,
      cooldownRemainingSec: runtime.cooldownRemainingSec,
      adaptiveBgRemainingSec: runtime.adaptiveBgRemainingSec,
      lastSuccessAt: runtime.lastSuccessAt,
      lastFailureAt: runtime.lastFailureAt,
      lastFailureCode: runtime.lastFailureCode,
      lastLatencyMs: runtime.lastLatencyMs,
    },
    summary: {
      totalRequests: Number(totals.totalRequests || 0),
      interactiveRequests: Number(totals.interactiveRequests || 0),
      backgroundRequests: Number(totals.backgroundRequests || 0),
      successCount: Number(totals.successCount || 0),
      failureCount: Number(totals.failureCount || 0),
      avgResponseMs,
      suppressedDuplicates: Number(totals.dedupedCount || 0),
      rateLimitedRequests: Number(totals.rateLimitedCount || 0),
      retryAttempts: Number(totals.retryCount || 0),
      blockedRequests: Number(totals.blockedCount || 0),
      statusDistribution: {
        '2xx': Number(totals.status2xx || 0),
        '3xx': Number(totals.status3xx || 0),
        '401': Number(totals.status401 || 0),
        '403': Number(totals.status403 || 0),
        '404': Number(totals.status404 || 0),
        '429': Number(totals.status429 || 0),
        '5xx': Number(totals.status5xx || 0),
        timeout: Number(totals.timeoutCount || 0),
        blocked: Number(totals.blockedCount || 0),
      },
      topComponent,
    },
    accounts: {
      totalConfigured: Number(accountsSummary?.totalConfigured || 0),
      connected: Number(accountsSummary?.connected || 0),
      needsReauth: Number(accountsSummary?.needsReauth || 0),
      errorCount: Number(accountsSummary?.errorCount || 0),
      filesConnected: Number(accountsSummary?.filesConnected || 0),
      talkConnected: Number(accountsSummary?.talkConnected || 0),
    },
    byComponent,
    byEmployee,
    series,
  };
}

export function cleanupNextcloudTelemetry(db = boundControlDb) {
  if (!db) return { deletedMinute: 0, deletedHour: 0, deletedBuckets: 0 };
  const nowMs = Date.now();
  try {
    const minCutoff = formatUtcBucket(nowMs - 48 * 3600_000, 'minute');
    const hourCutoff = formatUtcBucket(nowMs - 35 * 24 * 3600_000, 'hour');
    const bucketCutoff = nowMs - 10 * 60_000;
    const r1 = db.run("DELETE FROM nextcloud_request_metrics WHERE bucket_granularity = 'minute' AND bucket_start < ?", minCutoff);
    const r2 = db.run("DELETE FROM nextcloud_request_metrics WHERE bucket_granularity = 'hour' AND bucket_start < ?", hourCutoff);
    const r3 = db.run('DELETE FROM nextcloud_rate_buckets WHERE window_start < ?', bucketCutoff);
    return {
      deletedMinute: Number(r1?.changes || 0),
      deletedHour: Number(r2?.changes || 0),
      deletedBuckets: Number(r3?.changes || 0),
    };
  } catch {
    return { deletedMinute: 0, deletedHour: 0, deletedBuckets: 0 };
  }
}

/* ==================== Super Admin Nextcloud Control Center & Client Policy Routes ==================== */

export function registerNextcloudControlRoutes(route, { db, cfg }) {
  bindNextcloudControlDb(db, cfg?.sharedDir || cfg?.dataRoot || null);

  route('GET', '/api/integrations/nextcloud/client-policy', {}, () => {
    return { ok: true, policy: getClientNextcloudPolicy(db) };
  });

  route('GET', '/api/admin/nextcloud/control', { roles: ['super_admin'] }, () => {
    const settings = getNextcloudControlSettings(db, { fresh: true });
    return {
      ok: true,
      settings,
      effective: getEffectiveNextcloudPolicy(settings),
      runtime: getNextcloudRuntimeState(db, cfg?.integrations?.nextcloud?.defaultBaseUrl || ''),
      live: getLiveQueueStats(),
      bounds: NEXTCLOUD_LIMIT_BOUNDS,
      defaults: DEFAULT_NEXTCLOUD_CONTROL_SETTINGS,
    };
  });

  route('PUT', '/api/admin/nextcloud/control', { roles: ['super_admin'], maxBodyBytes: 16 * 1024 }, ({ user, body, ip, userAgent }) => {
    const res = saveNextcloudControlSettings(db, user, body || {});
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'system.nextcloud_control_updated',
      targetType: 'nextcloud_control_settings',
      targetId: 1,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        operatingMode: res.settings.operatingMode,
        pauseBackground: res.settings.pauseBackground,
        suspendAll: res.settings.suspendAll,
        globalRpmLimit: res.settings.globalRpmLimit,
        perUserRpmLimit: res.settings.perUserRpmLimit,
        maxConcurrentRequests: res.settings.maxConcurrentRequests,
        cancelledQueued: res.cancelledQueued,
      },
    });
    return { ok: true, ...res };
  });

  route('POST', '/api/admin/nextcloud/emergency', { roles: ['super_admin'], maxBodyBytes: 8 * 1024 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['pauseBackground', 'suspendAll', 'reason']);
    const patch = {};
    if (body?.pauseBackground !== undefined) patch.pauseBackground = Boolean(body.pauseBackground);
    if (body?.suspendAll !== undefined) patch.suspendAll = Boolean(body.suspendAll);
    if (body?.reason !== undefined) patch.emergencyReason = str(body.reason, 'Причина', { max: 280 });
    const res = saveNextcloudControlSettings(db, user, patch);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: res.settings.suspendAll
        ? 'system.nextcloud_emergency_suspend_all'
        : (res.settings.pauseBackground ? 'system.nextcloud_emergency_pause_background' : 'system.nextcloud_emergency_resumed'),
      targetType: 'nextcloud_control_settings',
      targetId: 1,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: {
        pauseBackground: res.settings.pauseBackground,
        suspendAll: res.settings.suspendAll,
        reason: res.settings.emergencyReason,
        cancelledQueued: res.cancelledQueued,
      },
    });
    return { ok: true, ...res };
  });

  route('POST', '/api/admin/nextcloud/runtime/reset', { roles: ['super_admin'], maxBodyBytes: 4 * 1024 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['installationKey']);
    const key = body?.installationKey ? str(body.installationKey, 'installationKey', { max: 191 }) : '';
    resetNextcloudRuntimeState(db, key);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'system.nextcloud_runtime_reset',
      targetType: 'nextcloud_runtime_state',
      targetId: key || 'all',
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return {
      ok: true,
      runtime: getNextcloudRuntimeState(db, cfg?.integrations?.nextcloud?.defaultBaseUrl || ''),
    };
  });

  route('GET', '/api/admin/nextcloud/dashboard', { roles: ['super_admin'] }, ({ url }) => {
    const range = String(url.searchParams.get('range') || '24h').trim();
    return {
      ok: true,
      ...buildNextcloudDashboardReport(db, {
        range,
        defaultBaseUrl: cfg?.integrations?.nextcloud?.defaultBaseUrl || '',
      }),
    };
  });
}
