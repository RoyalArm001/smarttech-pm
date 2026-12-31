import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isUpdatePauseActive } from '../../lib/maintenance.mjs';
import { inspectEnvReadiness, isSubpath, MIGRATIONS_DIR } from '../core/config.mjs';
import { assertPasswordRuntimeCompatibility, decryptField, deriveSubkey, sha256Hex } from '../auth/crypto.mjs';
import { utcNowSql } from '../db/db.mjs';
import { integrationSubkey, updateIntegrationStatus } from '../integrations/integrations-store.mjs';
import { clearNextcloudCapabilitiesCache } from '../integrations/integrations-nextcloud.mjs';
import {
  buildNextcloudDashboardReport,
  getEffectiveNextcloudPolicy,
  getNextcloudControlSettings,
  getNextcloudRuntimeState,
  resetNextcloudRuntimeState,
  saveNextcloudControlSettings,
} from '../integrations/nextcloud-control.mjs';
import {
  recordEmployeeIncident,
  resolveIntegrationIncidents,
  sanitizeErrorMessage,
  verifyEmployeeIntegrationConnection,
} from './monitoring-and-incidents.mjs';
import { ensureSystemSettingsRow, getExpectedMysqlSchemaChecksums, MYSQL_SCHEMA_VERSION } from '../db/mysql-schema.mjs';
import { buildPresenceSummary, getPresenceRuntimeStats } from '../routes/presence.mjs';
import { buildMcpDiagnostics } from '../mcp/mcp-server.mjs';
import { ROLES } from '../auth/rbac.mjs';

const VALID_ROLES = new Set(ROLES);

export const DIAG_STATUS = Object.freeze({
  HEALTHY: 'healthy',
  WARNING: 'warning',
  CRITICAL: 'critical',
  RECOVERY_IN_PROGRESS: 'recovery_in_progress',
  RECOVERED: 'recovered',
  VERIFICATION_PENDING: 'verification_pending',
  EXTERNAL_UNAVAILABLE: 'external_unavailable',
  MANUAL_INTERVENTION_REQUIRED: 'manual_intervention_required',
  NOT_VERIFIED: 'not_verified',
});

export const WORKLOAD_PRIORITY = Object.freeze({
  AUTH_SECURITY: 1,
  INTERACTIVE_EMPLOYEE: 2,
  ESSENTIAL_DB: 3,
  BACKUP_DEPLOYMENT: 4,
  BACKGROUND_INTEGRATION: 5,
  OPTIONAL_DIAGNOSTICS: 6,
});

export const DEFAULT_DIAGNOSTIC_SETTINGS = Object.freeze({
  preUpdateEnabled: true,
  postUpdateEnabled: true,
  scheduledLocalEnabled: true,
  employeeIntegrityEnabled: true,
  externalVerificationEnabled: false, // Conservative default: zero automatic external probing
  autoRecoveryEnabled: true,
  backgroundMonitoringEnabled: true,
  criticalNotificationsEnabled: true,
  pauseBackgroundDiagnostics: false,
  emergencyIntegrationSuspension: false,
  diagnosticIntervalSeconds: 3600,
  maxConcurrentJobs: 2,
  maxRetryAttempts: 2,
  externalRequestBudget: 10,
  historyRetentionDays: 90,
  cpuPressureThresholdPct: 85,
  memoryPressureThresholdPct: 85,
  dbLatencyThresholdMs: 500,
  appLatencyThresholdMs: 1500,
  minFreeDiskMb: 256,
  maxQueueSize: 20,
  updatedBy: null,
  updatedAt: null,
});

export const DIAGNOSTIC_LIMIT_BOUNDS = Object.freeze({
  diagnosticIntervalSeconds: { min: 300, max: 86400 },
  maxConcurrentJobs: { min: 1, max: 8 },
  maxRetryAttempts: { min: 0, max: 5 },
  externalRequestBudget: { min: 1, max: 100 },
  historyRetentionDays: { min: 7, max: 365 },
  cpuPressureThresholdPct: { min: 50, max: 99 },
  memoryPressureThresholdPct: { min: 50, max: 99 },
  dbLatencyThresholdMs: { min: 50, max: 5000 },
  appLatencyThresholdMs: { min: 100, max: 15000 },
  minFreeDiskMb: { min: 64, max: 10240 },
  maxQueueSize: { min: 5, max: 100 },
});

const SUPPORTED_PASSWORD_HASH_RE = /^(\$argon2id\$|scrypt\$|scrypt2\$)/;
const PENDING_HASH_RE = /^!pending:/;
const DELETED_HASH_RE = /^!deleted:/;
const GOOGLE_SYSTEM_AAD = 'system:google_oauth:client_secret';

/* ==================== Live Runtime Telemetry & Overload Guard ==================== */
const runtimeMetrics = {
  startedAtMs: Date.now(),
  latencySamples: [], // rolling last 120 API request durations (ms)
  failedRequestSamples: [], // timestamps (ms) of 5xx responses in last 5 min
  activeJobs: 0,
  queuedJobs: 0,
  activeJobNames: new Set(),
  lastCpuUsage: process.cpuUsage(),
  lastCpuSampleMs: Date.now(),
  lastCpuPct: null,
  backgroundJobStatus: {
    scheduledDiagnostics: { lastRunAt: null, lastStatus: 'idle', nextRunAt: null, consecutiveFailures: 0, throttledCount: 0 },
    monitoringSweep: { lastRunAt: null, lastStatus: 'idle', consecutiveFailures: 0 },
    cleanup: { lastRunAt: null, lastStatus: 'idle' },
  },
  waiters: [],
};

export function recordAppResponseMetric(durationMs, statusCode = 200) {
  const ms = Number(durationMs);
  if (Number.isFinite(ms) && ms >= 0) {
    runtimeMetrics.latencySamples.push(Math.min(60000, Math.round(ms)));
    if (runtimeMetrics.latencySamples.length > 120) runtimeMetrics.latencySamples.shift();
  }
  if (Number(statusCode) >= 500) {
    const now = Date.now();
    runtimeMetrics.failedRequestSamples.push(now);
    const cutoff = now - 5 * 60_000;
    while (runtimeMetrics.failedRequestSamples.length && runtimeMetrics.failedRequestSamples[0] < cutoff) {
      runtimeMetrics.failedRequestSamples.shift();
    }
  }
}

export function updateBackgroundJobTelemetry(name, patch = {}) {
  const cur = runtimeMetrics.backgroundJobStatus[name] || {};
  runtimeMetrics.backgroundJobStatus[name] = { ...cur, ...patch };
}

function sampleProcessCpuPct() {
  try {
    const now = Date.now();
    const elapsedMs = now - runtimeMetrics.lastCpuSampleMs;
    if (elapsedMs < 250 && runtimeMetrics.lastCpuPct !== null) return runtimeMetrics.lastCpuPct;
    const diff = process.cpuUsage(runtimeMetrics.lastCpuUsage);
    runtimeMetrics.lastCpuUsage = process.cpuUsage();
    runtimeMetrics.lastCpuSampleMs = now;
    if (elapsedMs <= 0) return runtimeMetrics.lastCpuPct;
    const cpuMs = (diff.user + diff.system) / 1000;
    const cores = Math.max(1, os.cpus()?.length || 1);
    const pct = Math.min(100, Math.max(0, Math.round((cpuMs / (elapsedMs * cores)) * 1000) / 10));
    runtimeMetrics.lastCpuPct = pct;
    return pct;
  } catch {
    return null;
  }
}

export function resetDiagnosticsRuntimeForTests() {
  runtimeMetrics.latencySamples.length = 0;
  runtimeMetrics.failedRequestSamples.length = 0;
  runtimeMetrics.activeJobs = 0;
  runtimeMetrics.queuedJobs = 0;
  runtimeMetrics.activeJobNames.clear();
  runtimeMetrics.waiters.length = 0;
}

function dbHasTable(db, tableName) {
  if (!db || db.isSetupMemory) return false;
  try {
    if (db.engine === 'mysql') {
      return Boolean(db.get('SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', tableName));
    }
    return Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?", tableName));
  } catch {
    return false;
  }
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw)); } catch { return fallback; }
}

function clampInt(raw, bounds, fallback) {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(bounds.min, Math.min(bounds.max, n));
}

function toBool(v, fallback = false) {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function hmacFingerprint(keyBuf, domain, payload) {
  const key = Buffer.isBuffer(keyBuf) && keyBuf.length ? keyBuf : Buffer.from('smarttech-fallback-no-key', 'utf8');
  return crypto.createHmac('sha256', key).update(`${domain}|${payload}`).digest('hex').slice(0, 32);
}

/**
 * Computes irreversible continuity fingerprints for active encryption/auth keys without exposing key material.
 */
export function computeKeyContinuityFingerprint(cfg) {
  const dataKey = cfg?.dataKey;
  const authSecret = cfg?.authSecret;
  const backupKey = cfg?.backupKey;
  const dataValid = Buffer.isBuffer(dataKey) && dataKey.length >= 32;
  const authValid = Buffer.isBuffer(authSecret) && authSecret.length >= 32;
  const backupValid = Buffer.isBuffer(backupKey) && backupKey.length >= 32;
  const distinct = dataValid && authValid && backupValid
    && !dataKey.equals(authSecret)
    && !dataKey.equals(backupKey)
    && !authSecret.equals(backupKey);
  const dataTag = dataValid ? hmacFingerprint(dataKey, 'key-continuity-data-v1', 'present').slice(0, 16) : 'missing';
  const authTag = authValid ? hmacFingerprint(authSecret, 'key-continuity-auth-v1', 'present').slice(0, 16) : 'missing';
  const backupTag = backupValid ? hmacFingerprint(backupKey, 'key-continuity-backup-v1', 'present').slice(0, 16) : 'missing';
  const composite = `dk:${dataTag}|ak:${authTag}|bk:${backupTag}`;
  return {
    composite,
    dataTag,
    authTag,
    backupTag,
    dataValid,
    authValid,
    backupValid,
    distinct,
    valid: Boolean(dataValid && authValid && backupValid && distinct),
  };
}

export function readAppVersionFromDisk(appRoot = null) {
  try {
    const candidates = [
      appRoot ? path.join(appRoot, 'version.json') : null,
      path.resolve(MIGRATIONS_DIR, '..', 'version.json'),
    ].filter(Boolean);
    for (const file of candidates) {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed?.version) return String(parsed.version);
      }
    }
  } catch { /* ignore */ }
  return '0.0.0';
}

/* ==================== Settings Persistence ==================== */
export function getDiagnosticSettings(db) {
  const base = { ...DEFAULT_DIAGNOSTIC_SETTINGS };
  if (!dbHasTable(db, 'diagnostic_settings')) return base;
  try {
    const row = db.get('SELECT * FROM diagnostic_settings WHERE id = 1');
    if (!row) return base;
    return {
      preUpdateEnabled: Boolean(Number(row.pre_update_enabled ?? 1)),
      postUpdateEnabled: Boolean(Number(row.post_update_enabled ?? 1)),
      scheduledLocalEnabled: Boolean(Number(row.scheduled_local_enabled ?? 1)),
      employeeIntegrityEnabled: Boolean(Number(row.employee_integrity_enabled ?? 1)),
      externalVerificationEnabled: Boolean(Number(row.external_verification_enabled ?? 0)),
      autoRecoveryEnabled: Boolean(Number(row.auto_recovery_enabled ?? 1)),
      backgroundMonitoringEnabled: Boolean(Number(row.background_monitoring_enabled ?? 1)),
      criticalNotificationsEnabled: Boolean(Number(row.critical_notifications_enabled ?? 1)),
      pauseBackgroundDiagnostics: Boolean(Number(row.pause_background_diagnostics ?? 0)),
      emergencyIntegrationSuspension: Boolean(Number(row.emergency_integration_suspension ?? 0)),
      diagnosticIntervalSeconds: clampInt(row.diagnostic_interval_seconds, DIAGNOSTIC_LIMIT_BOUNDS.diagnosticIntervalSeconds, base.diagnosticIntervalSeconds),
      maxConcurrentJobs: clampInt(row.max_concurrent_jobs, DIAGNOSTIC_LIMIT_BOUNDS.maxConcurrentJobs, base.maxConcurrentJobs),
      maxRetryAttempts: clampInt(row.max_retry_attempts, DIAGNOSTIC_LIMIT_BOUNDS.maxRetryAttempts, base.maxRetryAttempts),
      externalRequestBudget: clampInt(row.external_request_budget, DIAGNOSTIC_LIMIT_BOUNDS.externalRequestBudget, base.externalRequestBudget),
      historyRetentionDays: clampInt(row.history_retention_days, DIAGNOSTIC_LIMIT_BOUNDS.historyRetentionDays, base.historyRetentionDays),
      cpuPressureThresholdPct: clampInt(row.cpu_pressure_threshold_pct, DIAGNOSTIC_LIMIT_BOUNDS.cpuPressureThresholdPct, base.cpuPressureThresholdPct),
      memoryPressureThresholdPct: clampInt(row.memory_pressure_threshold_pct, DIAGNOSTIC_LIMIT_BOUNDS.memoryPressureThresholdPct, base.memoryPressureThresholdPct),
      dbLatencyThresholdMs: clampInt(row.db_latency_threshold_ms, DIAGNOSTIC_LIMIT_BOUNDS.dbLatencyThresholdMs, base.dbLatencyThresholdMs),
      appLatencyThresholdMs: clampInt(row.app_latency_threshold_ms, DIAGNOSTIC_LIMIT_BOUNDS.appLatencyThresholdMs, base.appLatencyThresholdMs),
      minFreeDiskMb: clampInt(row.min_free_disk_mb, DIAGNOSTIC_LIMIT_BOUNDS.minFreeDiskMb, base.minFreeDiskMb),
      maxQueueSize: clampInt(row.max_queue_size, DIAGNOSTIC_LIMIT_BOUNDS.maxQueueSize, base.maxQueueSize),
      updatedBy: row.updated_by ? Number(row.updated_by) : null,
      updatedAt: row.updated_at || null,
    };
  } catch {
    return base;
  }
}

export function saveDiagnosticSettings(db, patch = {}, actorUserId = null) {
  const cur = getDiagnosticSettings(db);
  const next = {
    preUpdateEnabled: toBool(patch.preUpdateEnabled, cur.preUpdateEnabled),
    postUpdateEnabled: toBool(patch.postUpdateEnabled, cur.postUpdateEnabled),
    scheduledLocalEnabled: toBool(patch.scheduledLocalEnabled, cur.scheduledLocalEnabled),
    employeeIntegrityEnabled: toBool(patch.employeeIntegrityEnabled, cur.employeeIntegrityEnabled),
    externalVerificationEnabled: toBool(patch.externalVerificationEnabled, cur.externalVerificationEnabled),
    autoRecoveryEnabled: toBool(patch.autoRecoveryEnabled, cur.autoRecoveryEnabled),
    backgroundMonitoringEnabled: toBool(patch.backgroundMonitoringEnabled, cur.backgroundMonitoringEnabled),
    criticalNotificationsEnabled: toBool(patch.criticalNotificationsEnabled, cur.criticalNotificationsEnabled),
    pauseBackgroundDiagnostics: toBool(patch.pauseBackgroundDiagnostics, cur.pauseBackgroundDiagnostics),
    emergencyIntegrationSuspension: toBool(patch.emergencyIntegrationSuspension, cur.emergencyIntegrationSuspension),
    diagnosticIntervalSeconds: patch.diagnosticIntervalSeconds !== undefined
      ? clampInt(patch.diagnosticIntervalSeconds, DIAGNOSTIC_LIMIT_BOUNDS.diagnosticIntervalSeconds, cur.diagnosticIntervalSeconds)
      : cur.diagnosticIntervalSeconds,
    maxConcurrentJobs: patch.maxConcurrentJobs !== undefined
      ? clampInt(patch.maxConcurrentJobs, DIAGNOSTIC_LIMIT_BOUNDS.maxConcurrentJobs, cur.maxConcurrentJobs)
      : cur.maxConcurrentJobs,
    maxRetryAttempts: patch.maxRetryAttempts !== undefined
      ? clampInt(patch.maxRetryAttempts, DIAGNOSTIC_LIMIT_BOUNDS.maxRetryAttempts, cur.maxRetryAttempts)
      : cur.maxRetryAttempts,
    externalRequestBudget: patch.externalRequestBudget !== undefined
      ? clampInt(patch.externalRequestBudget, DIAGNOSTIC_LIMIT_BOUNDS.externalRequestBudget, cur.externalRequestBudget)
      : cur.externalRequestBudget,
    historyRetentionDays: patch.historyRetentionDays !== undefined
      ? clampInt(patch.historyRetentionDays, DIAGNOSTIC_LIMIT_BOUNDS.historyRetentionDays, cur.historyRetentionDays)
      : cur.historyRetentionDays,
    cpuPressureThresholdPct: patch.cpuPressureThresholdPct !== undefined
      ? clampInt(patch.cpuPressureThresholdPct, DIAGNOSTIC_LIMIT_BOUNDS.cpuPressureThresholdPct, cur.cpuPressureThresholdPct)
      : cur.cpuPressureThresholdPct,
    memoryPressureThresholdPct: patch.memoryPressureThresholdPct !== undefined
      ? clampInt(patch.memoryPressureThresholdPct, DIAGNOSTIC_LIMIT_BOUNDS.memoryPressureThresholdPct, cur.memoryPressureThresholdPct)
      : cur.memoryPressureThresholdPct,
    dbLatencyThresholdMs: patch.dbLatencyThresholdMs !== undefined
      ? clampInt(patch.dbLatencyThresholdMs, DIAGNOSTIC_LIMIT_BOUNDS.dbLatencyThresholdMs, cur.dbLatencyThresholdMs)
      : cur.dbLatencyThresholdMs,
    appLatencyThresholdMs: patch.appLatencyThresholdMs !== undefined
      ? clampInt(patch.appLatencyThresholdMs, DIAGNOSTIC_LIMIT_BOUNDS.appLatencyThresholdMs, cur.appLatencyThresholdMs)
      : cur.appLatencyThresholdMs,
    minFreeDiskMb: patch.minFreeDiskMb !== undefined
      ? clampInt(patch.minFreeDiskMb, DIAGNOSTIC_LIMIT_BOUNDS.minFreeDiskMb, cur.minFreeDiskMb)
      : cur.minFreeDiskMb,
    maxQueueSize: patch.maxQueueSize !== undefined
      ? clampInt(patch.maxQueueSize, DIAGNOSTIC_LIMIT_BOUNDS.maxQueueSize, cur.maxQueueSize)
      : cur.maxQueueSize,
  };
  if (dbHasTable(db, 'diagnostic_settings')) {
    const nowSql = utcNowSql();
    db.run(
      `INSERT INTO diagnostic_settings (id) VALUES (1)
       ON DUPLICATE KEY UPDATE id = id`.replace(
        db.engine === 'mysql' ? '__NOOP__' : /INSERT INTO[\s\S]*/,
        'INSERT OR IGNORE INTO diagnostic_settings (id) VALUES (1)'
      )
    );
    db.run(
      `UPDATE diagnostic_settings
       SET pre_update_enabled = ?, post_update_enabled = ?, scheduled_local_enabled = ?,
           employee_integrity_enabled = ?, external_verification_enabled = ?, auto_recovery_enabled = ?,
           background_monitoring_enabled = ?, critical_notifications_enabled = ?,
           pause_background_diagnostics = ?, emergency_integration_suspension = ?,
           diagnostic_interval_seconds = ?, max_concurrent_jobs = ?, max_retry_attempts = ?,
           external_request_budget = ?, history_retention_days = ?,
           cpu_pressure_threshold_pct = ?, memory_pressure_threshold_pct = ?,
           db_latency_threshold_ms = ?, app_latency_threshold_ms = ?,
           min_free_disk_mb = ?, max_queue_size = ?, updated_by = ?, updated_at = ?
       WHERE id = 1`,
      next.preUpdateEnabled ? 1 : 0,
      next.postUpdateEnabled ? 1 : 0,
      next.scheduledLocalEnabled ? 1 : 0,
      next.employeeIntegrityEnabled ? 1 : 0,
      next.externalVerificationEnabled ? 1 : 0,
      next.autoRecoveryEnabled ? 1 : 0,
      next.backgroundMonitoringEnabled ? 1 : 0,
      next.criticalNotificationsEnabled ? 1 : 0,
      next.pauseBackgroundDiagnostics ? 1 : 0,
      next.emergencyIntegrationSuspension ? 1 : 0,
      next.diagnosticIntervalSeconds,
      next.maxConcurrentJobs,
      next.maxRetryAttempts,
      next.externalRequestBudget,
      next.historyRetentionDays,
      next.cpuPressureThresholdPct,
      next.memoryPressureThresholdPct,
      next.dbLatencyThresholdMs,
      next.appLatencyThresholdMs,
      next.minFreeDiskMb,
      next.maxQueueSize,
      actorUserId || null,
      nowSql
    );
  }
  if (patch.emergencyIntegrationSuspension !== undefined && dbHasTable(db, 'nextcloud_control_settings')) {
    try {
      saveNextcloudControlSettings(db, actorUserId ? { id: actorUserId } : null, {
        suspendAll: next.emergencyIntegrationSuspension,
        emergencyReason: next.emergencyIntegrationSuspension ? 'Emergency Integration Suspension via Diagnostics' : '',
      });
    } catch { /* non-fatal sync */ }
  }
  return getDiagnosticSettings(db);
}

/* ==================== System Health & Resource Overload Protection ==================== */
function safeDiskUsage(cfg) {
  if (cfg?.simulatedDiskStats) {
    const totalBytes = Number(cfg.simulatedDiskStats.totalBytes);
    const availableBytes = Number(cfg.simulatedDiskStats.availableBytes);
    const usedBytes = Math.max(0, totalBytes - availableBytes);
    return {
      available: true,
      simulated: true,
      totalBytes,
      freeBytes: availableBytes,
      usedBytes,
      usedPct: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : null,
      freeMb: Math.round((availableBytes / (1024 * 1024)) * 10) / 10,
      unavailableReason: null,
    };
  }
  const targetDir = cfg?.backupsDir || cfg?.dataRoot || cfg?.sharedDir || cfg?.appRoot || process.cwd();
  try {
    const probe = fs.existsSync(targetDir) ? targetDir : path.dirname(targetDir);
    if (!fs.existsSync(probe) || typeof fs.statfsSync !== 'function') {
      return { available: false, totalBytes: null, freeBytes: null, usedBytes: null, usedPct: null, freeMb: null, unavailableReason: 'statfs_unavailable' };
    }
    const st = fs.statfsSync(probe);
    const bsize = Number(st.bsize || 0);
    const totalBytes = bsize * Number(st.blocks || 0);
    const freeBytes = bsize * Number(st.bavail ?? st.bfree ?? 0);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    return {
      available: true,
      simulated: false,
      totalBytes,
      freeBytes,
      usedBytes,
      usedPct: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : null,
      freeMb: Math.round((freeBytes / (1024 * 1024)) * 10) / 10,
      quotaBytes: cfg?.hostingDiskQuotaBytes || null,
      unavailableReason: null,
    };
  } catch (err) {
    return { available: false, totalBytes: null, freeBytes: null, usedBytes: null, usedPct: null, freeMb: null, unavailableReason: String(err?.code || 'statfs_error') };
  }
}

export function collectSystemHealth(db, cfg, { settings = null } = {}) {
  const effSettings = settings || getDiagnosticSettings(db);
  const appVersion = readAppVersionFromDisk(cfg?.appRoot);
  const t0 = Date.now();
  let dbConnected = false;
  let dbLatencyMs = null;
  let dbError = '';
  let schemaVersion = '';
  let recentCriticalErrors = [];

  try {
    if (db && !db.isSetupMemory) {
      const ping = db.get('SELECT 1 AS ok');
      dbLatencyMs = Date.now() - t0;
      dbConnected = Number(ping?.ok) === 1;
      try {
        const sRow = db.get('SELECT MAX(CAST(version AS UNSIGNED)) AS v FROM schema_migrations');
        schemaVersion = sRow?.v ? String(sRow.v).padStart(3, '0') : '';
      } catch {
        try {
          const sRow = db.get('SELECT MAX(CAST(version AS INTEGER)) AS v FROM schema_migrations');
          schemaVersion = sRow?.v ? String(sRow.v).padStart(3, '0') : '';
        } catch { /* ignore */ }
      }
      if (dbHasTable(db, 'employee_incidents')) {
        try {
          recentCriticalErrors = db.all(
            `SELECT incident_code AS incidentCode, component, category, severity, error_code AS errorCode,
                    sanitized_message AS message, occurrences, last_seen_at AS lastSeenAt
             FROM employee_incidents
             WHERE status IN ('new', 'investigating', 'in_progress') AND severity IN ('critical', 'high')
             ORDER BY last_seen_at DESC LIMIT 10`
          );
        } catch { /* optional telemetry query never flips dbConnected */ }
      }
    }
  } catch (err) {
    dbConnected = false;
    dbLatencyMs = Date.now() - t0;
    dbError = sanitizeErrorMessage(err?.message || 'Database connectivity failed', 200);
  }

  const mem = process.memoryUsage();
  const totalSysMem = os.totalmem();
  const freeSysMem = os.freemem();
  const sysMemUsedPct = totalSysMem > 0 ? Math.round(((totalSysMem - freeSysMem) / totalSysMem) * 1000) / 10 : null;
  const heapUsedPct = mem.heapTotal > 0 ? Math.round((mem.heapUsed / mem.heapTotal) * 1000) / 10 : null;
  const loadAvg = process.platform === 'win32' ? null : os.loadavg().map(n => Math.round(n * 100) / 100);
  const cpuPct = sampleProcessCpuPct();
  const disk = safeDiskUsage(cfg);

  const avgAppLatencyMs = runtimeMetrics.latencySamples.length
    ? Math.round(runtimeMetrics.latencySamples.reduce((a, b) => a + b, 0) / runtimeMetrics.latencySamples.length)
    : null;
  const p95AppLatencyMs = runtimeMetrics.latencySamples.length
    ? [...runtimeMetrics.latencySamples].sort((a, b) => a - b)[Math.min(runtimeMetrics.latencySamples.length - 1, Math.floor(runtimeMetrics.latencySamples.length * 0.95))]
    : null;

  const ncControl = getNextcloudControlSettings(db);
  const ncRuntime = getNextcloudRuntimeState(db, cfg?.integrations?.nextcloud?.defaultBaseUrl || 'default');
  const ncDash = dbHasTable(db, 'nextcloud_request_metrics')
    ? buildNextcloudDashboardReport(db, { range: '1h', defaultBaseUrl: cfg?.integrations?.nextcloud?.defaultBaseUrl || '' })
    : null;
  const presenceSummary = dbConnected ? buildPresenceSummary(db, { includeEmployees: false }) : null;
  const presenceStats = getPresenceRuntimeStats();

  const isPassenger = Boolean(globalThis.PhusionPassenger || process.env.PASSENGER_APP_ENV || process.env.IN_PASSENGER);
  const pressures = [];
  if (!dbConnected) pressures.push({ metric: 'database', severity: 'critical', reason: dbError || 'database_unreachable' });
  if (dbLatencyMs !== null && dbLatencyMs > effSettings.dbLatencyThresholdMs) {
    pressures.push({ metric: 'db_latency', severity: 'warning', value: dbLatencyMs, threshold: effSettings.dbLatencyThresholdMs });
  }
  if (avgAppLatencyMs !== null && avgAppLatencyMs > effSettings.appLatencyThresholdMs) {
    pressures.push({ metric: 'app_latency', severity: 'warning', value: avgAppLatencyMs, threshold: effSettings.appLatencyThresholdMs });
  }
  if (cpuPct !== null && cpuPct > effSettings.cpuPressureThresholdPct) {
    pressures.push({ metric: 'cpu', severity: 'warning', value: cpuPct, threshold: effSettings.cpuPressureThresholdPct });
  }
  if (sysMemUsedPct !== null && sysMemUsedPct > effSettings.memoryPressureThresholdPct) {
    pressures.push({ metric: 'memory', severity: 'warning', value: sysMemUsedPct, threshold: effSettings.memoryPressureThresholdPct });
  }
  if (disk.available && disk.freeMb !== null && disk.freeMb < effSettings.minFreeDiskMb) {
    pressures.push({
      metric: 'disk_space',
      severity: disk.freeMb < Math.max(64, Math.floor(effSettings.minFreeDiskMb / 2)) ? 'critical' : 'warning',
      value: disk.freeMb,
      threshold: effSettings.minFreeDiskMb,
    });
  }
  if (runtimeMetrics.queuedJobs >= effSettings.maxQueueSize) {
    pressures.push({ metric: 'queue', severity: 'warning', value: runtimeMetrics.queuedJobs, threshold: effSettings.maxQueueSize });
  }
  if (runtimeMetrics.failedRequestSamples.length >= 10) {
    pressures.push({ metric: 'failed_requests', severity: 'warning', value: runtimeMetrics.failedRequestSamples.length, threshold: 10 });
  }

  let status = DIAG_STATUS.HEALTHY;
  if (pressures.some(p => p.severity === 'critical')) status = DIAG_STATUS.CRITICAL;
  else if (pressures.length > 0 || recentCriticalErrors.length > 0) status = DIAG_STATUS.WARNING;

  return {
    status,
    collectedAt: new Date().toISOString(),
    app: {
      status: dbConnected ? 'operational' : 'degraded',
      version: appVersion,
      releaseInstance: cfg?.releaseInstance || 'development',
      nodeVersion: process.version,
      platform: process.platform,
      uptimeSeconds: Math.floor(process.uptime()),
      pid: process.pid,
      setupMode: Boolean(cfg?.setupMode),
    },
    database: {
      connected: dbConnected,
      engine: db?.engine || 'mysql',
      schemaVersion: schemaVersion || MYSQL_SCHEMA_VERSION,
      expectedSchemaVersion: MYSQL_SCHEMA_VERSION,
      schemaUpToDate: !schemaVersion || Number(schemaVersion) >= Number(MYSQL_SCHEMA_VERSION),
      latencyMs: dbLatencyMs,
      error: dbError || null,
    },
    passenger: {
      detected: isPassenger,
      workerPid: process.pid,
      workerStatus: 'running',
      unavailableReason: isPassenger ? null : 'shared_hosting_passenger_metrics_unavailable_outside_passenger',
    },
    resources: {
      cpu: {
        processPct: cpuPct,
        loadAvg,
        cores: os.cpus()?.length || null,
        available: cpuPct !== null || loadAvg !== null,
        unavailableReason: loadAvg === null ? 'os_loadavg_not_supported_on_windows_or_restricted_host' : null,
      },
      memory: {
        rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
        heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
        heapTotalMb: Math.round((mem.heapTotal / (1024 * 1024)) * 10) / 10,
        heapUsedPct,
        systemTotalMb: Math.round(totalSysMem / (1024 * 1024)),
        systemFreeMb: Math.round(freeSysMem / (1024 * 1024)),
        systemUsedPct: sysMemUsedPct,
      },
      disk,
      responseLatency: {
        avgMs: avgAppLatencyMs,
        p95Ms: p95AppLatencyMs,
        samples: runtimeMetrics.latencySamples.length,
        recent5xxCount5m: runtimeMetrics.failedRequestSamples.length,
      },
    },
    backgroundJobs: {
      activeCount: runtimeMetrics.activeJobs,
      queuedCount: runtimeMetrics.queuedJobs,
      maxConcurrent: effSettings.maxConcurrentJobs,
      maxQueueSize: effSettings.maxQueueSize,
      queueHealth: runtimeMetrics.queuedJobs >= effSettings.maxQueueSize ? 'saturated' : (runtimeMetrics.queuedJobs > 0 ? 'busy' : 'healthy'),
      jobs: runtimeMetrics.backgroundJobStatus,
    },
    outboundIntegrations: {
      nextcloudMode: ncControl.operatingMode,
      pauseBackground: Boolean(ncControl.pauseBackground),
      suspendAll: Boolean(ncControl.suspendAll),
      circuitState: ncRuntime.circuitState || 'closed',
      requestsLastMinute: ncDash?.live?.requestsPerMinute ?? 0,
      requestsLastHour: ncDash?.live?.requestsPerHour ?? 0,
      retryCount1h: ncDash?.totals?.retries ?? 0,
      rateLimited1h: ncDash?.totals?.rateLimited ?? 0,
    },
    employeePresence: presenceSummary ? {
      enabled: presenceSummary.enabled,
      total: presenceSummary.total,
      online: presenceSummary.online,
      away: presenceSummary.away,
      offline: presenceSummary.offline,
      neverLoggedIn: presenceSummary.neverLoggedIn,
      activeSessionsTotal: presenceSummary.activeSessionsTotal,
      runtimeStats: presenceStats,
    } : null,
    resourcePressure: {
      overloaded: pressures.length > 0,
      critical: pressures.some(p => p.severity === 'critical'),
      shouldDeferBackground: pressures.length > 0,
      pressures,
    },
    recentCriticalErrors,
  };
}

export function evaluateResourcePressure(db, cfg, priority = WORKLOAD_PRIORITY.OPTIONAL_DIAGNOSTICS) {
  const settings = getDiagnosticSettings(db);
  if (priority >= WORKLOAD_PRIORITY.BACKGROUND_INTEGRATION) {
    const updPause = isUpdatePauseActive(cfg?.sharedDir || cfg?.dataRoot || null);
    if (updPause.paused) {
      return { allowed: false, reason: 'update_countdown_or_maintenance', health: null };
    }
  }
  if (priority >= WORKLOAD_PRIORITY.BACKGROUND_INTEGRATION && settings.pauseBackgroundDiagnostics && priority === WORKLOAD_PRIORITY.OPTIONAL_DIAGNOSTICS) {
    return { allowed: false, reason: 'background_diagnostics_paused', health: null };
  }
  const health = collectSystemHealth(db, cfg, { settings });
  if (priority >= WORKLOAD_PRIORITY.BACKGROUND_INTEGRATION && health.resourcePressure.shouldDeferBackground) {
    return {
      allowed: false,
      reason: `resource_pressure:${health.resourcePressure.pressures.map(p => p.metric).join(',')}`,
      health,
    };
  }
  return { allowed: true, reason: 'ok', health };
}

async function withDiagnosticExecutionSlot(db, label, fn, { priority = WORKLOAD_PRIORITY.OPTIONAL_DIAGNOSTICS } = {}) {
  const settings = getDiagnosticSettings(db);
  if (runtimeMetrics.activeJobs >= settings.maxConcurrentJobs) {
    if (runtimeMetrics.queuedJobs >= settings.maxQueueSize) {
      const err = new Error('Очередь задач диагностики заполнена (защита от перегрузки сервера)');
      err.code = 'DIAGNOSTICS_QUEUE_FULL';
      err.status = 429;
      throw err;
    }
    runtimeMetrics.queuedJobs++;
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = runtimeMetrics.waiters.indexOf(entry);
          if (idx >= 0) runtimeMetrics.waiters.splice(idx, 1);
          const timeoutErr = new Error('Истекло время ожидания слота диагностики');
          timeoutErr.code = 'DIAGNOSTICS_QUEUE_TIMEOUT';
          timeoutErr.status = 503;
          reject(timeoutErr);
        }, 15_000);
        const entry = { priority, resolve: () => { clearTimeout(timer); resolve(); } };
        runtimeMetrics.waiters.push(entry);
        runtimeMetrics.waiters.sort((a, b) => a.priority - b.priority);
      });
    } finally {
      runtimeMetrics.queuedJobs = Math.max(0, runtimeMetrics.queuedJobs - 1);
    }
  }
  runtimeMetrics.activeJobs++;
  runtimeMetrics.activeJobNames.add(label);
  try {
    return await fn();
  } finally {
    runtimeMetrics.activeJobs = Math.max(0, runtimeMetrics.activeJobs - 1);
    runtimeMetrics.activeJobNames.delete(label);
    const next = runtimeMetrics.waiters.shift();
    if (next) next.resolve();
  }
}

/* ==================== Stage A: Local Employee & Integration Integrity (ZERO external requests) ==================== */
export function diagnoseEmployeeLocal(db, cfg, userRowOrId) {
  const row = typeof userRowOrId === 'object' && userRowOrId !== null
    ? userRowOrId
    : db.get(
      `SELECT id, name, email, access, active, COALESCE(account_status, 'active') AS account_status,
              password_hash, mfa_enabled, mfa_secret_enc, deleted_at, updated_at, password_changed_at,
              permissions_json, department, title
       FROM users WHERE id = ?`,
      Number(userRowOrId)
    );
  if (!row) {
    return {
      exists: false,
      employeeId: Number(userRowOrId) || null,
      status: DIAG_STATUS.CRITICAL,
      problems: [{ code: 'ACCOUNT_NOT_FOUND', severity: 'critical', component: 'employee_account', message: 'Учётная запись сотрудника не найдена' }],
    };
  }

  const userId = Number(row.id);
  const accountStatus = String(row.account_status || (row.deleted_at ? 'deleted' : 'active'));
  const isDeleted = Boolean(row.deleted_at) || accountStatus === 'deleted';
  const isPending = accountStatus === 'pending_activation';
  const problems = [];

  // 1. Role & permissions integrity
  const roleValid = VALID_ROLES.has(String(row.access || ''));
  if (!roleValid) {
    problems.push({ code: 'INVALID_ROLE', severity: 'critical', component: 'permissions', message: `Недопустимая роль RBAC: ${String(row.access || '')}` });
  }
  let permissionsValid = true;
  if (row.permissions_json) {
    try {
      const parsed = JSON.parse(row.permissions_json);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) permissionsValid = false;
    } catch {
      permissionsValid = false;
    }
  }
  if (!permissionsValid) {
    problems.push({ code: 'CORRUPT_PERMISSIONS_JSON', severity: 'warning', component: 'permissions', message: 'Некорректный JSON индивидуальных прав сотрудника' });
  }

  // 2. Password hash presence & supported format (NEVER inspect/expose raw hash!)
  const pwHash = String(row.password_hash || '');
  let passwordFormat = 'missing';
  let passwordValid = false;
  if (!pwHash) {
    passwordFormat = 'missing';
    if (!isDeleted) {
      problems.push({ code: 'PASSWORD_HASH_MISSING', severity: 'critical', component: 'auth', message: 'Отсутствует хэш пароля сотрудника' });
    }
  } else if (SUPPORTED_PASSWORD_HASH_RE.test(pwHash)) {
    passwordFormat = pwHash.startsWith('$argon2id$') ? 'argon2id' : (pwHash.startsWith('scrypt2$') ? 'scrypt2' : 'scrypt');
    passwordValid = true;
  } else if (PENDING_HASH_RE.test(pwHash)) {
    passwordFormat = 'pending_sentinel';
    passwordValid = isPending;
    if (!isPending && !isDeleted) {
      problems.push({ code: 'ACTIVE_USER_PENDING_HASH', severity: 'critical', component: 'auth', message: 'Активный сотрудник имеет незавершённый маркер пароля активации' });
    }
  } else if (DELETED_HASH_RE.test(pwHash)) {
    passwordFormat = 'deleted_sentinel';
    passwordValid = isDeleted;
    if (!isDeleted) {
      problems.push({ code: 'ACTIVE_USER_DELETED_HASH', severity: 'critical', component: 'auth', message: 'Активный сотрудник имеет маркер удалённого пароля' });
    }
  } else {
    passwordFormat = 'unsupported';
    if (!isDeleted) {
      problems.push({ code: 'UNSUPPORTED_PASSWORD_HASH', severity: 'critical', component: 'auth', message: 'Неподдерживаемый формат хэша пароля' });
    }
  }

  // 3. Two-factor authentication (2FA) integrity
  const mfaEnabled = Boolean(Number(row.mfa_enabled));
  let mfaStatus = mfaEnabled ? 'healthy' : 'disabled';
  let mfaDecryptable = null;
  if (mfaEnabled) {
    if (!row.mfa_secret_enc) {
      mfaStatus = 'critical';
      mfaDecryptable = false;
      problems.push({ code: 'MFA_SECRET_MISSING', severity: 'critical', component: 'mfa', message: '2FA включена, но зашифрованный секрет TOTP отсутствует' });
    } else if (cfg?.dataKey) {
      try {
        const dec = decryptField(row.mfa_secret_enc, deriveSubkey(cfg.dataKey, 'mfa-totp-secret-v1'), `user:${userId}`);
        mfaDecryptable = Boolean(dec && dec.length >= 10);
        if (!mfaDecryptable) {
          mfaStatus = 'critical';
          problems.push({ code: 'MFA_SECRET_INVALID', severity: 'critical', component: 'mfa', message: 'Расшифрованный секрет 2FA пуст или повреждён' });
        }
      } catch {
        mfaStatus = 'critical';
        mfaDecryptable = false;
        problems.push({ code: 'MFA_DECRYPT_ERROR', severity: 'critical', component: 'mfa', message: 'Ошибка расшифровки 2FA секрета (проверьте DATA_ENCRYPTION_KEY)' });
      }
    }
  }

  // 4. Employee profile integrity
  let profileExists = false;
  if (dbHasTable(db, 'employee_profiles')) {
    try {
      const prof = db.get('SELECT user_id FROM employee_profiles WHERE user_id = ?', userId);
      profileExists = Boolean(prof);
    } catch { /* ignore */ }
  }

  // 5. Integrations (Nextcloud & Google Drive) — local DB + local AES-GCM decryptability check ONLY (0 outbound requests!)
  const intRows = dbHasTable(db, 'user_integrations')
    ? db.all(
      `SELECT provider, base_url, auth_type, account_id, login_name, account_email,
              access_secret_enc, refresh_secret_enc, status, files_status, talk_status,
              last_error, last_checked_at, last_sync_at, connected_at, updated_at
       FROM user_integrations WHERE user_id = ?`,
      userId
    )
    : [];
  const intByProvider = new Map(intRows.map(r => [r.provider, r]));
  const intKey = cfg?.dataKey ? integrationSubkey(cfg) : null;

  const inspectProvider = provider => {
    const rec = intByProvider.get(provider);
    if (!rec) {
      return {
        configured: false,
        hasSecret: false,
        decryptable: null,
        hasRefreshToken: false,
        refreshDecryptable: null,
        status: 'not_configured',
        authType: '',
        loginName: '',
        accountId: '',
        baseUrl: '',
        filesStatus: 'unknown',
        talkStatus: 'unknown',
        lastSyncAt: null,
        lastCheckedAt: null,
        lastError: '',
      };
    }
    const hasSecret = Boolean(rec.access_secret_enc);
    const hasRefresh = Boolean(rec.refresh_secret_enc);
    let decryptable = null;
    let refreshDecryptable = null;
    if (hasSecret && intKey) {
      try {
        const plain = decryptField(rec.access_secret_enc, intKey, `integration:${userId}:${provider}:access`);
        decryptable = Boolean(plain);
      } catch {
        decryptable = false;
        problems.push({
          code: 'INTEGRATION_DECRYPT_ERROR',
          severity: 'critical',
          component: provider,
          message: `Локальная ошибка расшифровки учётных данных ${provider === 'nextcloud' ? 'Nextcloud' : 'Google Drive'} (проверьте ключ шифрования)`,
        });
      }
    }
    if (hasRefresh && intKey) {
      try {
        const rPlain = decryptField(rec.refresh_secret_enc, intKey, `integration:${userId}:${provider}:refresh`);
        refreshDecryptable = Boolean(rPlain);
      } catch {
        refreshDecryptable = false;
        problems.push({
          code: 'INTEGRATION_REFRESH_DECRYPT_ERROR',
          severity: 'critical',
          component: provider,
          message: `Локальная ошибка расшифровки refresh-токена ${provider}`,
        });
      }
    }
    if (!isDeleted && rec.status === 'connected' && !hasSecret) {
      problems.push({
        code: 'INTEGRATION_SECRET_MISSING',
        severity: 'critical',
        component: provider,
        message: `Запись ${provider} отмечена как подключённая, но зашифрованный секрет отсутствует`,
      });
    }
    if (!isDeleted && rec.status === 'needs_reauth') {
      problems.push({
        code: 'INTEGRATION_REAUTH_REQUIRED',
        severity: 'warning',
        component: provider,
        message: `${provider === 'nextcloud' ? 'Nextcloud' : 'Google Drive'} требует повторной авторизации`,
      });
    }
    return {
      configured: hasSecret || rec.status === 'connected',
      hasSecret,
      decryptable,
      hasRefreshToken: hasRefresh,
      refreshDecryptable,
      status: rec.status || 'unknown',
      authType: rec.auth_type || '',
      loginName: rec.login_name || '',
      accountId: rec.account_id || '',
      accountEmail: rec.account_email || '',
      baseUrl: rec.base_url || '',
      filesStatus: rec.files_status || 'unknown',
      talkStatus: rec.talk_status || 'unknown',
      lastSyncAt: rec.last_sync_at || null,
      lastCheckedAt: rec.last_checked_at || null,
      lastError: sanitizeErrorMessage(rec.last_error || '', 180),
    };
  };

  const nextcloud = inspectProvider('nextcloud');
  const googleDrive = inspectProvider('google_drive');

  // 6. MCP associations count
  let mcpConnections = 0;
  let mcpActiveTokens = 0;
  if (dbHasTable(db, 'mcp_connections')) {
    try {
      mcpConnections = Number(db.get('SELECT COUNT(*) AS n FROM mcp_connections WHERE user_id = ? AND revoked_at IS NULL', userId)?.n || 0);
    } catch { /* ignore */ }
  }
  if (dbHasTable(db, 'mcp_tokens')) {
    try {
      mcpActiveTokens = Number(db.get('SELECT COUNT(*) AS n FROM mcp_tokens WHERE user_id = ? AND revoked_at IS NULL', userId)?.n || 0);
    } catch { /* ignore */ }
  }

  // Protected non-reversible integrity fingerprints for baseline comparison (NEVER includes plaintext or raw hash)
  const ncRaw = intByProvider.get('nextcloud');
  const gdRaw = intByProvider.get('google_drive');
  const integrityFingerprints = {
    passwordHashFp: hmacFingerprint(cfg?.dataKey, `emp:${userId}:pw`, pwHash),
    roleAccessFp: hmacFingerprint(cfg?.dataKey, `emp:${userId}:role`, `${row.access}|${row.active}|${accountStatus}|${row.permissions_json || ''}`),
    mfaFp: hmacFingerprint(cfg?.dataKey, `emp:${userId}:mfa`, `${mfaEnabled ? 1 : 0}|${row.mfa_secret_enc || ''}`),
    nextcloudSecretFp: ncRaw?.access_secret_enc ? hmacFingerprint(cfg?.dataKey, `emp:${userId}:nc`, `${ncRaw.login_name || ''}|${ncRaw.access_secret_enc}`) : null,
    googleSecretFp: gdRaw?.access_secret_enc ? hmacFingerprint(cfg?.dataKey, `emp:${userId}:gd`, `${gdRaw.access_secret_enc}|${gdRaw.refresh_secret_enc || ''}`) : null,
  };

  let status = DIAG_STATUS.HEALTHY;
  if (problems.some(p => p.severity === 'critical')) status = DIAG_STATUS.CRITICAL;
  else if (problems.length > 0) status = DIAG_STATUS.WARNING;

  return {
    exists: true,
    employeeId: userId,
    name: row.name || '',
    email: row.email || '',
    role: row.access || '',
    department: row.department || '',
    title: row.title || '',
    active: Boolean(Number(row.active)),
    accountStatus,
    status,
    roleValid,
    permissionsValid,
    password: {
      present: Boolean(pwHash),
      format: passwordFormat,
      valid: passwordValid,
      changedAt: row.password_changed_at || null,
    },
    mfa: {
      enabled: mfaEnabled,
      status: mfaStatus,
      decryptable: mfaDecryptable,
    },
    profile: {
      present: profileExists,
    },
    integrations: {
      nextcloud,
      googleDrive,
      mcp: { connections: mcpConnections, activeTokens: mcpActiveTokens },
    },
    lastSuccessfulConnection: nextcloud.lastSyncAt || googleDrive.lastSyncAt || null,
    lastVerifiedStatus: nextcloud.configured ? nextcloud.status : (googleDrive.configured ? googleDrive.status : 'not_configured'),
    problems,
    integrityFingerprints,
  };
}

export function diagnoseAllEmployeesLocal(db, cfg, { includeDeleted = false } = {}) {
  const where = includeDeleted ? '' : "WHERE deleted_at IS NULL AND COALESCE(account_status, 'active') <> 'deleted'";
  const users = db.all(
    `SELECT id, name, email, access, active, COALESCE(account_status, 'active') AS account_status,
            password_hash, mfa_enabled, mfa_secret_enc, deleted_at, updated_at, password_changed_at,
            permissions_json, department, title
     FROM users ${where}
     ORDER BY id ASC`
  );
  const employees = users.map(u => diagnoseEmployeeLocal(db, cfg, u));
  const summary = {
    total: employees.length,
    active: employees.filter(e => e.active && e.accountStatus === 'active').length,
    pending: employees.filter(e => e.accountStatus === 'pending_activation').length,
    healthy: employees.filter(e => e.status === DIAG_STATUS.HEALTHY).length,
    warning: employees.filter(e => e.status === DIAG_STATUS.WARNING).length,
    critical: employees.filter(e => e.status === DIAG_STATUS.CRITICAL).length,
    mfaEnabled: employees.filter(e => e.mfa.enabled).length,
    mfaBroken: employees.filter(e => e.mfa.enabled && e.mfa.decryptable === false).length,
    nextcloudConfigured: employees.filter(e => e.integrations.nextcloud.configured).length,
    nextcloudDecryptable: employees.filter(e => e.integrations.nextcloud.decryptable === true).length,
    nextcloudDecryptErrors: employees.filter(e => e.integrations.nextcloud.decryptable === false).length,
    googleConfigured: employees.filter(e => e.integrations.googleDrive.configured).length,
    googleDecryptable: employees.filter(e => e.integrations.googleDrive.decryptable === true).length,
    googleDecryptErrors: employees.filter(e => e.integrations.googleDrive.decryptable === false).length,
    passwordIssues: employees.filter(e => !e.password.valid).length,
  };
  let status = DIAG_STATUS.HEALTHY;
  if (summary.critical > 0) status = DIAG_STATUS.CRITICAL;
  else if (summary.warning > 0) status = DIAG_STATUS.WARNING;
  return { status, summary, employees };
}

export function diagnoseIntegrationsLocal(db, cfg, { employeeDiag = null } = {}) {
  const emp = employeeDiag || diagnoseAllEmployeesLocal(db, cfg);
  const ncControl = getNextcloudControlSettings(db);
  const ncPolicy = getEffectiveNextcloudPolicy(ncControl);
  const ncBaseUrl = cfg?.integrations?.nextcloud?.defaultBaseUrl || '';
  const ncRuntime = getNextcloudRuntimeState(db, ncBaseUrl || 'default');
  const ncDash = dbHasTable(db, 'nextcloud_request_metrics')
    ? buildNextcloudDashboardReport(db, { range: '1h', defaultBaseUrl: ncBaseUrl })
    : null;
  const keyFp = computeKeyContinuityFingerprint(cfg);

  const ncConnectedCount = emp.employees.filter(e => e.integrations.nextcloud.status === 'connected').length;
  const ncFilesBroken = emp.employees.filter(e => e.integrations.nextcloud.configured && e.integrations.nextcloud.filesStatus === 'error').length;
  const ncTalkBroken = emp.employees.filter(e => e.integrations.nextcloud.configured && e.integrations.nextcloud.talkStatus === 'error').length;
  const ncNeedsReauth = emp.employees.filter(e => e.integrations.nextcloud.status === 'needs_reauth').length;
  const nowMs = Date.now();
  const inCooldown = Number(ncRuntime.cooldownUntilMs || 0) > nowMs;
  const circuitOpen = ncRuntime.circuitState === 'open' && Number(ncRuntime.circuitOpenUntilMs || 0) > nowMs;
  const externalDown = inCooldown || circuitOpen || ncControl.suspendAll;

  // Check system_settings.google_client_secret_enc decryptability locally
  let googleSystemSecretStatus = 'not_stored';
  let googleSystemDecryptError = false;
  if (dbHasTable(db, 'system_settings') && cfg?.dataKey) {
    try {
      const sRow = db.get('SELECT google_client_id, google_client_secret_enc FROM system_settings WHERE id = 1');
      if (sRow?.google_client_secret_enc) {
        try {
          const dec = decryptField(String(sRow.google_client_secret_enc), deriveSubkey(cfg.dataKey, 'system-google-oauth-v1'), GOOGLE_SYSTEM_AAD);
          googleSystemSecretStatus = dec ? 'decryptable' : 'empty';
        } catch {
          googleSystemSecretStatus = 'decrypt_error';
          googleSystemDecryptError = true;
        }
      }
    } catch { /* ignore */ }
  }

  let mcpEnabled = false;
  let mcpClientsCount = 0;
  let mcpConnectionsCount = 0;
  let mcpTokensCount = 0;
  if (dbHasTable(db, 'mcp_settings')) {
    try {
      const ms = db.get('SELECT enabled, rate_limit_per_min FROM mcp_settings WHERE id = 1');
      mcpEnabled = Boolean(Number(ms?.enabled ?? 0));
    } catch { /* ignore */ }
  }
  if (dbHasTable(db, 'mcp_oauth_clients')) {
    try { mcpClientsCount = Number(db.get('SELECT COUNT(*) AS n FROM mcp_oauth_clients')?.n || 0); } catch { /* ignore */ }
  }
  if (dbHasTable(db, 'mcp_connections')) {
    try { mcpConnectionsCount = Number(db.get('SELECT COUNT(*) AS n FROM mcp_connections WHERE revoked_at IS NULL')?.n || 0); } catch { /* ignore */ }
  }
  if (dbHasTable(db, 'mcp_tokens')) {
    try { mcpTokensCount = Number(db.get('SELECT COUNT(*) AS n FROM mcp_tokens WHERE revoked_at IS NULL')?.n || 0); } catch { /* ignore */ }
  }

  const components = {
    nextcloudAuth: {
      status: emp.summary.nextcloudDecryptErrors > 0
        ? DIAG_STATUS.CRITICAL
        : (externalDown ? DIAG_STATUS.EXTERNAL_UNAVAILABLE : (ncNeedsReauth > 0 ? DIAG_STATUS.WARNING : DIAG_STATUS.HEALTHY)),
      failureScope: emp.summary.nextcloudDecryptErrors > 0 ? 'local_configuration' : (externalDown ? 'external_service' : 'none'),
      configuredAccounts: emp.summary.nextcloudConfigured,
      connectedAccounts: ncConnectedCount,
      decryptableAccounts: emp.summary.nextcloudDecryptable,
      decryptErrors: emp.summary.nextcloudDecryptErrors,
      needsReauthAccounts: ncNeedsReauth,
      baseUrl: ncBaseUrl,
    },
    nextcloudFiles: {
      status: emp.summary.nextcloudDecryptErrors > 0
        ? DIAG_STATUS.CRITICAL
        : (externalDown ? DIAG_STATUS.EXTERNAL_UNAVAILABLE : (ncFilesBroken > 0 ? DIAG_STATUS.WARNING : DIAG_STATUS.HEALTHY)),
      failureScope: emp.summary.nextcloudDecryptErrors > 0 ? 'local_configuration' : (externalDown ? 'external_service' : 'none'),
      errorAccounts: ncFilesBroken,
      backgroundSyncEnabled: ncPolicy.filesBackgroundSyncEnabled,
      refreshIntervalSeconds: ncPolicy.filesRefreshIntervalSeconds,
    },
    nextcloudTalk: {
      status: emp.summary.nextcloudDecryptErrors > 0
        ? DIAG_STATUS.CRITICAL
        : (externalDown ? DIAG_STATUS.EXTERNAL_UNAVAILABLE : (ncTalkBroken > 0 ? DIAG_STATUS.WARNING : DIAG_STATUS.HEALTHY)),
      failureScope: emp.summary.nextcloudDecryptErrors > 0 ? 'local_configuration' : (externalDown ? 'external_service' : 'none'),
      errorAccounts: ncTalkBroken,
      backgroundPollingEnabled: ncPolicy.talkBackgroundPollingEnabled,
      unreadPollingEnabled: ncPolicy.unreadPollingEnabled,
      pollIntervalSeconds: ncPolicy.talkPollIntervalSeconds,
    },
    googleDrive: {
      status: (emp.summary.googleDecryptErrors > 0 || googleSystemDecryptError)
        ? DIAG_STATUS.CRITICAL
        : (cfg?.integrations?.google?.configured ? DIAG_STATUS.HEALTHY : DIAG_STATUS.NOT_VERIFIED),
      failureScope: (emp.summary.googleDecryptErrors > 0 || googleSystemDecryptError) ? 'local_configuration' : 'none',
      configured: Boolean(cfg?.integrations?.google?.configured),
      pickerEnabled: Boolean(cfg?.integrations?.google?.pickerEnabled),
      systemSecretStatus: googleSystemSecretStatus,
      configuredAccounts: emp.summary.googleConfigured,
      decryptErrors: emp.summary.googleDecryptErrors,
    },
    claudeMcp: (() => {
      const mcpDiag = buildMcpDiagnostics(db, cfg);
      const hasCritical = mcpDiag.checks.some(c => c.status === 'critical');
      const hasOperationalWarning = mcpDiag.checks.some(c =>
        c.status === 'warning' && ['oauth_configuration', 'rate_limit_restrictions'].includes(c.code)
      );
      return {
        status: hasCritical
          ? DIAG_STATUS.CRITICAL
          : (hasOperationalWarning ? DIAG_STATUS.WARNING : (mcpEnabled ? DIAG_STATUS.HEALTHY : DIAG_STATUS.NOT_VERIFIED)),
        failureScope: hasCritical ? 'local_configuration' : 'none',
        enabled: mcpEnabled,
        oauthClients: mcpClientsCount,
        activeConnections: mcpConnectionsCount,
        activeTokens: mcpTokensCount,
        checksCount: mcpDiag.checks.length,
        warningChecks: mcpDiag.checks.filter(c => c.status === 'warning' || c.status === 'critical').map(c => c.code),
        summary: mcpDiag.summary,
      };
    })(),
    oauthConfig: {
      status: googleSystemDecryptError ? DIAG_STATUS.CRITICAL : DIAG_STATUS.HEALTHY,
      failureScope: googleSystemDecryptError ? 'local_configuration' : 'none',
      appOrigin: cfg?.appOrigin || '',
      googleRedirectConfigured: Boolean(cfg?.integrations?.google?.redirectUri),
      mcpOauthEnabled: mcpEnabled,
    },
    externalAvailability: {
      status: ncControl.suspendAll
        ? DIAG_STATUS.MANUAL_INTERVENTION_REQUIRED
        : (circuitOpen || inCooldown ? DIAG_STATUS.EXTERNAL_UNAVAILABLE : DIAG_STATUS.HEALTHY),
      failureScope: ncControl.suspendAll ? 'local_configuration' : (circuitOpen || inCooldown ? 'external_service' : 'none'),
      suspendedAll: Boolean(ncControl.suspendAll),
      backgroundPaused: Boolean(ncControl.pauseBackground),
      inCooldown,
      cooldownRemainingSec: inCooldown ? Math.ceil((Number(ncRuntime.cooldownUntilMs) - nowMs) / 1000) : 0,
      circuitState: ncRuntime.circuitState || 'closed',
      lastSuccessAt: ncRuntime.lastSuccessAt || null,
      lastFailureAt: ncRuntime.lastFailureAt || null,
      lastFailureReason: sanitizeErrorMessage(ncRuntime.lastFailureReason || '', 180),
    },
    rateLimits: {
      status: (ncDash?.totals?.rateLimited || 0) > 0 ? DIAG_STATUS.WARNING : DIAG_STATUS.HEALTHY,
      operatingMode: ncControl.operatingMode,
      globalRpmLimit: ncControl.globalRpmLimit,
      perUserRpmLimit: ncControl.perUserRpmLimit,
      maxConcurrentRequests: ncControl.maxConcurrentRequests,
      requestsLastMinute: ncDash?.live?.requestsPerMinute ?? 0,
      requestsLastHour: ncDash?.live?.requestsPerHour ?? 0,
      rateLimited1h: ncDash?.totals?.rateLimited ?? 0,
      suppressedDuplicates1h: ncDash?.totals?.suppressedDuplicates ?? 0,
    },
    backgroundSync: {
      status: ncControl.pauseBackground ? DIAG_STATUS.WARNING : DIAG_STATUS.HEALTHY,
      backgroundMonitoringEnabled: ncPolicy.backgroundMonitoringEnabled,
      scheduledVerificationEnabled: ncPolicy.scheduledVerificationEnabled,
      monitoringIntervalSeconds: ncPolicy.monitoringIntervalSeconds,
      paused: Boolean(ncControl.pauseBackground),
    },
    encryptionIntegrity: {
      status: (!keyFp.valid || emp.summary.nextcloudDecryptErrors > 0 || emp.summary.googleDecryptErrors > 0 || emp.summary.mfaBroken > 0 || googleSystemDecryptError)
        ? DIAG_STATUS.CRITICAL
        : DIAG_STATUS.HEALTHY,
      failureScope: (!keyFp.valid || emp.summary.nextcloudDecryptErrors > 0 || emp.summary.googleDecryptErrors > 0 || emp.summary.mfaBroken > 0 || googleSystemDecryptError)
        ? 'local_configuration'
        : 'none',
      keysValid: keyFp.valid,
      keysDistinct: keyFp.distinct,
      keyFingerprint: keyFp.composite,
      mfaDecryptErrors: emp.summary.mfaBroken,
      nextcloudDecryptErrors: emp.summary.nextcloudDecryptErrors,
      googleDecryptErrors: emp.summary.googleDecryptErrors,
      systemGoogleSecretDecryptError: googleSystemDecryptError,
    },
  };

  const statuses = Object.values(components).map(c => c.status);
  let overall = DIAG_STATUS.HEALTHY;
  if (statuses.includes(DIAG_STATUS.CRITICAL)) overall = DIAG_STATUS.CRITICAL;
  else if (statuses.includes(DIAG_STATUS.MANUAL_INTERVENTION_REQUIRED)) overall = DIAG_STATUS.MANUAL_INTERVENTION_REQUIRED;
  else if (statuses.includes(DIAG_STATUS.EXTERNAL_UNAVAILABLE)) overall = DIAG_STATUS.EXTERNAL_UNAVAILABLE;
  else if (statuses.includes(DIAG_STATUS.WARNING)) overall = DIAG_STATUS.WARNING;

  return { status: overall, components };
}

/* ==================== Historical Migration Checksum Integrity ==================== */
export function verifyHistoricalMigrationChecksumsLocal(db, migrationsDir = MIGRATIONS_DIR) {
  const result = { ok: true, checkedCount: 0, mismatches: [], missingFromDb: [], currentSchema: '' };
  if (!db || db.isSetupMemory || !dbHasTable(db, 'schema_migrations')) {
    return { ...result, ok: false, mismatches: [{ version: '000', reason: 'schema_migrations_missing' }] };
  }
  const expected = getExpectedMysqlSchemaChecksums(migrationsDir);
  const rows = db.all('SELECT version, name, checksum FROM schema_migrations ORDER BY version ASC');
  const byVer = new Map(rows.map(r => [String(r.version), r]));
  let maxVer = 0;
  for (const r of rows) {
    const n = Number(r.version);
    if (Number.isFinite(n) && n > maxVer) maxVer = n;
    const exp = expected.get(String(r.version));
    if (!exp) continue;
    result.checkedCount++;
    const cur = String(r.checksum || '');
    if (cur && cur !== 'mysql-unified-v012' && !exp.accepted.has(cur)) {
      result.ok = false;
      result.mismatches.push({ version: String(r.version), name: String(r.name || exp.name), reason: 'checksum_mismatch' });
    }
  }
  result.currentSchema = maxVer > 0 ? String(maxVer).padStart(3, '0') : '';
  for (const [ver, exp] of expected.entries()) {
    if (Number(ver) <= maxVer && !byVer.has(ver)) {
      result.missingFromDb.push({ version: ver, name: exp.name });
    }
  }
  return result;
}

/* ==================== Stage B: Controlled External Verification ==================== */
export async function runControlledExternalVerification(db, cfg, {
  employeeIds = null,
  component = 'nextcloud',
  force = false,
  settings = null,
} = {}) {
  const effSettings = settings || getDiagnosticSettings(db);
  const ncControl = getNextcloudControlSettings(db);
  if (effSettings.emergencyIntegrationSuspension || ncControl.suspendAll) {
    return {
      status: DIAG_STATUS.MANUAL_INTERVENTION_REQUIRED,
      skipped: true,
      reason: 'emergency_integration_suspension_active',
      outboundRequests: 0,
      checked: [],
    };
  }
  if (!force && (effSettings.pauseBackgroundDiagnostics || ncControl.pauseBackground || !effSettings.externalVerificationEnabled)) {
    return {
      status: DIAG_STATUS.VERIFICATION_PENDING,
      skipped: true,
      reason: !effSettings.externalVerificationEnabled ? 'external_verification_disabled' : 'background_paused',
      outboundRequests: 0,
      checked: [],
    };
  }

  const ncRuntime = getNextcloudRuntimeState(db, cfg?.integrations?.nextcloud?.defaultBaseUrl || 'default');
  const nowMs = Date.now();
  if (Number(ncRuntime.cooldownUntilMs || 0) > nowMs || (ncRuntime.circuitState === 'open' && Number(ncRuntime.circuitOpenUntilMs || 0) > nowMs)) {
    return {
      status: DIAG_STATUS.EXTERNAL_UNAVAILABLE,
      skipped: true,
      reason: 'upstream_cooldown_or_circuit_open',
      outboundRequests: 0,
      checked: [],
    };
  }

  const budget = Math.max(1, effSettings.externalRequestBudget);
  const ncPolicy = getEffectiveNextcloudPolicy(ncControl);
  const reuseWindowMs = Math.max(300, ncPolicy.monitoringIntervalSeconds) * 1000;

  let candidates = [];
  if (Array.isArray(employeeIds) && employeeIds.length) {
    const placeholders = employeeIds.map(() => '?').join(',');
    candidates = db.all(
      `SELECT ui.user_id, ui.status, ui.last_sync_at, ui.last_checked_at
       FROM user_integrations ui
       JOIN users u ON u.id = ui.user_id
       WHERE ui.provider = 'nextcloud' AND ui.user_id IN (${placeholders})
         AND u.deleted_at IS NULL AND u.active = 1
       ORDER BY ui.user_id ASC`,
      ...employeeIds.map(Number)
    );
  } else {
    candidates = db.all(
      `SELECT ui.user_id, ui.status, ui.last_sync_at, ui.last_checked_at
       FROM user_integrations ui
       JOIN users u ON u.id = ui.user_id
       WHERE ui.provider = 'nextcloud' AND u.deleted_at IS NULL AND u.active = 1
       ORDER BY COALESCE(ui.last_checked_at, '1970-01-01') ASC
       LIMIT ?`,
      budget
    );
  }

  const checked = [];
  let outboundRequests = 0;
  let abortedForUpstream = false;
  let upstreamReason = '';

  for (const row of candidates) {
    if (outboundRequests >= budget) break;
    const uid = Number(row.user_id);
    // Never repeatedly verify accounts with confirmed authentication failures unless explicit single-employee manual force
    if (!force && row.status === 'needs_reauth') {
      checked.push({ employeeId: uid, status: DIAG_STATUS.WARNING, reused: false, skipped: 'confirmed_needs_reauth' });
      continue;
    }
    // Reuse recent successful verification results when appropriate
    const lastSyncMs = row.last_sync_at ? Date.parse(String(row.last_sync_at).replace(' ', 'T') + 'Z') : 0;
    if (!force && row.status === 'connected' && lastSyncMs && (nowMs - lastSyncMs) < reuseWindowMs) {
      checked.push({ employeeId: uid, status: DIAG_STATUS.HEALTHY, reused: true, lastSyncAt: row.last_sync_at });
      continue;
    }

    // Local decryptability check first so decrypt errors NEVER hit Nextcloud
    const localEmp = diagnoseEmployeeLocal(db, cfg, uid);
    if (localEmp.integrations.nextcloud.decryptable === false) {
      checked.push({ employeeId: uid, status: DIAG_STATUS.CRITICAL, reused: false, errorCode: 'INTEGRATION_DECRYPT_ERROR' });
      continue;
    }

    outboundRequests++;
    const res = await verifyEmployeeIntegrationConnection({
      db,
      cfg,
      userId: uid,
      provider: component === 'google_drive' ? 'google_drive' : 'nextcloud',
      triggerSource: 'diagnostics_stage_b',
    });
    if (res?.temporary || ['UPSTREAM_RATE_LIMIT', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_TIMEOUT', 'UPSTREAM_CIRCUIT_OPEN'].includes(res?.errorCode)) {
      abortedForUpstream = true;
      upstreamReason = res.errorCode || 'upstream_unstable';
      checked.push({ employeeId: uid, status: DIAG_STATUS.EXTERNAL_UNAVAILABLE, errorCode: res.errorCode, temporary: true });
      break; // Immediate suspension when upstream instability is detected
    }
    checked.push({
      employeeId: uid,
      status: res?.ok ? DIAG_STATUS.HEALTHY : (res?.errorCode === 'INTEGRATION_DECRYPT_ERROR' ? DIAG_STATUS.CRITICAL : DIAG_STATUS.WARNING),
      errorCode: res?.errorCode || null,
    });
  }

  let status = DIAG_STATUS.HEALTHY;
  if (abortedForUpstream) status = DIAG_STATUS.EXTERNAL_UNAVAILABLE;
  else if (checked.some(c => c.status === DIAG_STATUS.CRITICAL)) status = DIAG_STATUS.CRITICAL;
  else if (checked.some(c => c.status === DIAG_STATUS.WARNING)) status = DIAG_STATUS.WARNING;

  return {
    status,
    skipped: false,
    abortedForUpstream,
    reason: upstreamReason || 'completed',
    outboundRequests,
    budget,
    checked,
  };
}

/* ==================== Safe, Auditable, Bounded, Idempotent Recovery Engine ==================== */
function recordRecoveryAction(db, {
  runUuid = '',
  actionType,
  targetComponent,
  targetId = '',
  status,
  attemptCount = 1,
  maxAttempts = 2,
  idempotencyKey = '',
  details = {},
}) {
  const actionUuid = crypto.randomUUID();
  const nowSql = utcNowSql();
  const sanitizedDetails = sanitizeReportObject(details);
  if (dbHasTable(db, 'diagnostic_recovery_actions')) {
    try {
      db.run(
        `INSERT INTO diagnostic_recovery_actions (
           action_uuid, run_uuid, action_type, target_component, target_id, status,
           attempt_count, max_attempts, idempotency_key, details_json, created_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        actionUuid,
        String(runUuid || ''),
        String(actionType || ''),
        String(targetComponent || ''),
        String(targetId || '').slice(0, 128),
        String(status || 'recovered'),
        Number(attemptCount || 1),
        Number(maxAttempts || 2),
        String(idempotencyKey || '').slice(0, 128),
        JSON.stringify(sanitizedDetails || {}),
        nowSql,
        nowSql
      );
    } catch { /* non-fatal on pre-021 */ }
  }
  return {
    actionUuid,
    actionType,
    targetComponent,
    targetId,
    status,
    attemptCount,
    maxAttempts,
    idempotencyKey,
    details: sanitizedDetails,
    at: nowSql,
  };
}

function countRecentRecoveryAttempts(db, idempotencyKey) {
  if (!idempotencyKey || !dbHasTable(db, 'diagnostic_recovery_actions')) return 0;
  try {
    const row = db.get(
      'SELECT COUNT(*) AS n FROM diagnostic_recovery_actions WHERE idempotency_key = ?',
      String(idempotencyKey)
    );
    return Number(row?.n || 0);
  } catch {
    return 0;
  }
}

export function runSafeRecovery(db, cfg, {
  runUuid = '',
  actorUserId = null,
  employeeDiag = null,
  integrationDiag = null,
  criticalDataRegression = false,
  regressionReason = '',
} = {}) {
  const settings = getDiagnosticSettings(db);
  const actions = [];
  const maxAttempts = Math.max(1, settings.maxRetryAttempts);
  const dayBucket = new Date().toISOString().slice(0, 10);

  // Critical data integrity regressions: NEVER auto-reset passwords/keys or wipe DB — HALT automation & preserve evidence!
  if (criticalDataRegression) {
    const idem = `halt_automated:${dayBucket}:${sha256Hex(regressionReason || 'critical').slice(0, 12)}`;
    try {
      saveDiagnosticSettings(db, { pauseBackgroundDiagnostics: true }, actorUserId);
      if (dbHasTable(db, 'nextcloud_control_settings')) {
        saveNextcloudControlSettings(db, actorUserId ? { id: actorUserId } : null, {
          pauseBackground: true,
          emergencyReason: `Auto-halted after critical diagnostic regression: ${sanitizeErrorMessage(regressionReason, 120)}`,
        });
      }
      actions.push(recordRecoveryAction(db, {
        runUuid,
        actionType: 'halt_automated_processes',
        targetComponent: 'system',
        status: DIAG_STATUS.MANUAL_INTERVENTION_REQUIRED,
        attemptCount: 1,
        maxAttempts,
        idempotencyKey: idem,
        details: { reason: sanitizeErrorMessage(regressionReason, 200), pausedBackgroundDiagnostics: true, pausedNextcloudBackground: true },
      }));
    } catch { /* non-fatal */ }
    return actions;
  }

  if (!settings.autoRecoveryEnabled) return actions;

  // 1. Restore missing singleton non-sensitive config baseline rows
  const singletonTables = [
    ['system_settings', () => ensureSystemSettingsRow(db)],
    ['nextcloud_control_settings', () => {
      if (!dbHasTable(db, 'nextcloud_control_settings')) return false;
      const ex = db.get('SELECT id FROM nextcloud_control_settings WHERE id = 1');
      if (ex) return false;
      db.run(db.engine === 'mysql' ? 'INSERT IGNORE INTO nextcloud_control_settings (id) VALUES (1)' : 'INSERT OR IGNORE INTO nextcloud_control_settings (id) VALUES (1)');
      return true;
    }],
    ['diagnostic_settings', () => {
      if (!dbHasTable(db, 'diagnostic_settings')) return false;
      const ex = db.get('SELECT id FROM diagnostic_settings WHERE id = 1');
      if (ex) return false;
      db.run(db.engine === 'mysql' ? 'INSERT IGNORE INTO diagnostic_settings (id) VALUES (1)' : 'INSERT OR IGNORE INTO diagnostic_settings (id) VALUES (1)');
      return true;
    }],
  ];
  for (const [tbl, ensureFn] of singletonTables) {
    try {
      if (ensureFn()) {
        actions.push(recordRecoveryAction(db, {
          runUuid,
          actionType: 'restore_config_baseline',
          targetComponent: tbl,
          targetId: '1',
          status: DIAG_STATUS.RECOVERED,
          attemptCount: 1,
          maxAttempts,
          idempotencyKey: `restore_baseline:${tbl}:${dayBucket}`,
          details: { restoredSingletonRow: true },
        }));
      }
    } catch { /* ignore */ }
  }

  // 2. Reconcile inconsistent integration status records (strictly non-destructive: NEVER wipes encrypted secrets!)
  const emp = employeeDiag || diagnoseAllEmployeesLocal(db, cfg);
  for (const e of emp.employees) {
    for (const [provKey, provName] of [['nextcloud', 'nextcloud'], ['googleDrive', 'google_drive']]) {
      const info = e.integrations[provKey];
      if (!info?.configured) continue;
      // Case A: Decrypt failure mislabeled as needs_reauth -> restore accurate local error classification without touching ciphertext
      if (info.decryptable === false && info.status === 'needs_reauth') {
        const idem = `reconcile_decrypt:${e.employeeId}:${provName}:${dayBucket}`;
        const prevAttempts = countRecentRecoveryAttempts(db, idem);
        if (prevAttempts < maxAttempts) {
          updateIntegrationStatus(db, e.employeeId, provName, 'error', 'Локальная ошибка расшифровки учётных данных интеграции (проверьте ключ шифрования).');
          actions.push(recordRecoveryAction(db, {
            runUuid,
            actionType: 'reconcile_integration_status',
            targetComponent: provName,
            targetId: String(e.employeeId),
            status: DIAG_STATUS.MANUAL_INTERVENTION_REQUIRED,
            attemptCount: prevAttempts + 1,
            maxAttempts,
            idempotencyKey: idem,
            details: { previousStatus: 'needs_reauth', newStatus: 'error', reason: 'decrypt_error_misclassified', ciphertextPreserved: true },
          }));
        }
      }
      // Case B: Encrypted secret is valid & decryptable, recent successful sync exists, status stuck on temporary 'rate_limited'/'temporarily_unavailable' while cooldown expired
      if (info.decryptable === true && ['rate_limited', 'temporarily_unavailable'].includes(info.status)) {
        const ncRt = provName === 'nextcloud' ? getNextcloudRuntimeState(db, info.baseUrl || cfg?.integrations?.nextcloud?.defaultBaseUrl || 'default') : null;
        const cooldownCleared = !ncRt || (Number(ncRt.cooldownUntilMs || 0) <= Date.now() && ncRt.circuitState !== 'open');
        if (cooldownCleared && info.lastSyncAt) {
          const idem = `reconcile_temp:${e.employeeId}:${provName}:${dayBucket}`;
          const prevAttempts = countRecentRecoveryAttempts(db, idem);
          if (prevAttempts < maxAttempts) {
            updateIntegrationStatus(db, e.employeeId, provName, 'connected', '');
            actions.push(recordRecoveryAction(db, {
              runUuid,
              actionType: 'reconcile_integration_status',
              targetComponent: provName,
              targetId: String(e.employeeId),
              status: DIAG_STATUS.RECOVERED,
              attemptCount: prevAttempts + 1,
              maxAttempts,
              idempotencyKey: idem,
              details: { previousStatus: info.status, newStatus: 'connected', reason: 'temporary_cooldown_cleared' },
            }));
          }
        }
      }
    }
  }

  // 3. Rebuild stale caches when integration diagnostics detected transient recovery
  if (integrationDiag?.components?.externalAvailability?.status === DIAG_STATUS.HEALTHY) {
    try {
      clearNextcloudCapabilitiesCache();
    } catch { /* ignore */ }
  }

  // 4. Resolve open diagnostic / temporary integration incidents ONLY after verified healthy state
  if (emp.summary.nextcloudDecryptErrors === 0 && emp.summary.googleDecryptErrors === 0 && emp.summary.mfaBroken === 0 && emp.summary.passwordIssues === 0) {
    try {
      if (dbHasTable(db, 'employee_incidents')) {
        const openDiag = db.all(
          `SELECT id, incident_code FROM employee_incidents
           WHERE component = 'system_diagnostics' AND status IN ('new', 'investigating', 'in_progress')`
        );
        if (openDiag.length > 0) {
          const nowSql = utcNowSql();
          db.run(
            `UPDATE employee_incidents
             SET status = 'resolved', resolved_at = ?, resolution_notes = 'Автоматически закрыто после подтверждённого восстановления диагностики'
             WHERE component = 'system_diagnostics' AND status IN ('new', 'investigating', 'in_progress')`,
            nowSql
          );
          actions.push(recordRecoveryAction(db, {
            runUuid,
            actionType: 'resolve_recovered_incidents',
            targetComponent: 'system_diagnostics',
            targetId: String(openDiag.length),
            status: DIAG_STATUS.RECOVERED,
            attemptCount: 1,
            maxAttempts,
            idempotencyKey: `resolve_diag_incidents:${dayBucket}:${openDiag.length}`,
            details: { resolvedCount: openDiag.length },
          }));
        }
      }
    } catch { /* non-fatal */ }
  }

  // 5. Recover expired circuit breaker stuck in open state past recovery window (transition safely to clean state)
  try {
    const baseUrl = cfg?.integrations?.nextcloud?.defaultBaseUrl || 'default';
    const rt = getNextcloudRuntimeState(db, baseUrl);
    if (rt.circuitState === 'open' && Number(rt.circuitOpenUntilMs || 0) > 0 && Number(rt.circuitOpenUntilMs) < Date.now() - 300_000) {
      const idem = `reset_expired_circuit:${dayBucket}:${Math.floor(Date.now() / 600_000)}`;
      const prevAttempts = countRecentRecoveryAttempts(db, idem);
      if (prevAttempts < maxAttempts) {
        resetNextcloudRuntimeState(db, baseUrl);
        actions.push(recordRecoveryAction(db, {
          runUuid,
          actionType: 'controlled_probe',
          targetComponent: 'nextcloud',
          targetId: baseUrl,
          status: DIAG_STATUS.RECOVERED,
          attemptCount: prevAttempts + 1,
          maxAttempts,
          idempotencyKey: idem,
          details: { action: 'expired_circuit_reset_for_controlled_recovery' },
        }));
      }
    }
  } catch { /* non-fatal */ }

  // 6. Audit every recovery action
  if (actions.length && typeof db.appendAuditLog === 'function') {
    try {
      db.appendAuditLog({
        actorUserId: actorUserId || null,
        actorRole: actorUserId ? 'super_admin' : 'system',
        action: 'diagnostics.auto_recovery',
        targetType: 'system',
        targetId: runUuid || 'diagnostics',
        status: 'success',
        details: { actionCount: actions.length, types: actions.map(a => a.actionType) },
      });
    } catch { /* non-fatal */ }
  }

  return actions;
}

/* ==================== Sanitization & Persistent Diagnostic Reports ==================== */
export function sanitizeReportObject(obj, depth = 0) {
  if (depth > 8 || obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') return sanitizeErrorMessage(obj, 400);
  if (typeof obj === 'number' || typeof obj === 'boolean') return obj;
  if (Array.isArray(obj)) return obj.slice(0, 200).map(v => sanitizeReportObject(v, depth + 1));
  if (typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (/(password_hash|access_secret|refresh_secret|mfa_secret|client_secret|private_key|authorization|cookie|plaintext|raw_token|data_encryption_key|backup_encryption_key|auth_token_secret)/i.test(k)) {
        continue;
      }
      out[k] = sanitizeReportObject(v, depth + 1);
    }
    return out;
  }
  return null;
}

function saveDiagnosticRun(db, run) {
  if (!dbHasTable(db, 'diagnostic_runs')) return run;
  const sanitizedSummary = sanitizeReportObject(run.summary || {});
  try {
    db.run(
      `INSERT INTO diagnostic_runs (
         run_uuid, run_kind, trigger_source, app_version, schema_version, overall_status,
         target_employee_id, target_component, checked_components_json,
         passed_count, warning_count, failed_count, recovery_count, outbound_requests_count,
         duration_ms, summary_json, started_at, finished_at, created_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      run.runUuid,
      run.runKind,
      run.triggerSource,
      run.appVersion || '',
      run.schemaVersion || '',
      run.overallStatus,
      run.targetEmployeeId || null,
      run.targetComponent || '',
      JSON.stringify(run.checkedComponents || []),
      Number(run.passedCount || 0),
      Number(run.warningCount || 0),
      Number(run.failedCount || 0),
      Number(run.recoveryCount || 0),
      Number(run.outboundRequestsCount || 0),
      Number(run.durationMs || 0),
      JSON.stringify(sanitizedSummary),
      run.startedAt,
      run.finishedAt,
      run.createdBy || null
    );
  } catch { /* non-fatal on pre-021 */ }
  return run;
}

function recordDiagnosticIncidentIfNeeded(db, overallStatus, remainingProblems = [], triggerSource = 'manual') {
  if (!dbHasTable(db, 'employee_incidents')) return;
  const criticalProblems = remainingProblems.filter(p => p.severity === 'critical');
  if (!criticalProblems.length && overallStatus !== DIAG_STATUS.CRITICAL) return;
  try {
    const first = criticalProblems[0] || remainingProblems[0];
    recordEmployeeIncident(db, {
      employeeId: first?.employeeId || null,
      component: 'system_diagnostics',
      category: first?.code === 'INTEGRATION_DECRYPT_ERROR' || first?.code === 'MFA_DECRYPT_ERROR'
        ? 'credential_decryption_error'
        : 'system_integrity',
      severity: 'critical',
      errorCode: String(first?.code || 'DIAGNOSTIC_CRITICAL_FAILURE').slice(0, 64),
      message: first?.message || `Критическая проблема системной диагностики (${triggerSource})`,
      source: `diagnostics:${triggerSource}`,
    });
  } catch { /* non-fatal */ }
}

/* ==================== Full / Local / Scoped Diagnostic Orchestrator ==================== */
export function diagnoseTaskWorkflowIntegrityLocal(db) {
  const issues = [];
  if (!db || db.isSetupMemory) return { status: DIAG_STATUS.HEALTHY, checked: false, issues };
  const hasTasks = dbHasTable(db, 'tasks');
  const hasProgress = dbHasTable(db, 'task_participant_progress');
  const hasSubs = dbHasTable(db, 'task_submissions');
  const hasMeta = dbHasTable(db, 'task_attachment_meta');
  const hasEvents = dbHasTable(db, 'task_workflow_events');
  if (!hasTasks || !hasProgress) {
    return { status: DIAG_STATUS.HEALTHY, checked: false, issues };
  }
  const add = (code, severity, message, count = 0) => {
    issues.push({ code, severity, component: 'task_workflow', message, count });
  };
  try {
    const badTaskWf = db.get(
      `SELECT COUNT(*) AS n FROM tasks
       WHERE workflow_status IS NOT NULL
         AND workflow_status NOT IN ('assigned', 'in_progress', 'submitted', 'under_review', 'revision_required', 'completed', 'archived')`
    );
    if (Number(badTaskWf?.n || 0) > 0) {
      add('TASK_INVALID_WORKFLOW_STATUS', 'warning', `Найдено задач с некорректным workflow_status: ${badTaskWf.n}`, Number(badTaskWf.n));
    }
    const mismatchDone = db.get(
      `SELECT COUNT(*) AS n FROM tasks
       WHERE status = 'done' AND workflow_status NOT IN ('completed', 'archived')`
    );
    if (Number(mismatchDone?.n || 0) > 0) {
      add('TASK_TERMINAL_WORKFLOW_MISMATCH', 'warning', `Найдено завершённых задач с несоответствующим workflow_status: ${mismatchDone.n}`, Number(mismatchDone.n));
    }
    const orphanProgress = db.get(
      'SELECT COUNT(*) AS n FROM task_participant_progress tpp WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = tpp.task_id)'
    );
    if (Number(orphanProgress?.n || 0) > 0) {
      add('TASK_PROGRESS_ORPHAN_TASK', 'critical', `Найдены осиротевшие записи прогресса задач: ${orphanProgress.n}`, Number(orphanProgress.n));
    }
    const badProgStatus = db.get(
      `SELECT COUNT(*) AS n FROM task_participant_progress
       WHERE status NOT IN ('not_started', 'in_progress', 'submitted', 'revision_required', 'accepted')
          OR role NOT IN ('assignee', 'coassignee')`
    );
    if (Number(badProgStatus?.n || 0) > 0) {
      add('TASK_PROGRESS_INVALID_STATE', 'warning', `Найдены записи прогресса с некорректным статусом или ролью: ${badProgStatus.n}`, Number(badProgStatus.n));
    }
    const watcherInProgress = db.get(
      `SELECT COUNT(*) AS n FROM task_participant_progress tpp
       JOIN task_members tm ON tm.task_id = tpp.task_id AND tm.user_id = tpp.user_id AND tm.role = 'watcher'
       WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = tpp.task_id AND t.assignee_id = tpp.user_id)`
    );
    if (Number(watcherInProgress?.n || 0) > 0) {
      add('TASK_OBSERVER_IN_PROGRESS', 'warning', `Найдены наблюдатели в таблице прогресса исполнения: ${watcherInProgress.n}`, Number(watcherInProgress.n));
    }
    if (hasSubs) {
      const orphanSubs = db.get(
        'SELECT COUNT(*) AS n FROM task_submissions ts WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = ts.task_id)'
      );
      if (Number(orphanSubs?.n || 0) > 0) {
        add('TASK_SUBMISSION_ORPHAN_TASK', 'warning', `Найдены осиротевшие сдачи работ: ${orphanSubs.n}`, Number(orphanSubs.n));
      }
    }
    if (hasMeta) {
      const orphanMeta = db.get(
        'SELECT COUNT(*) AS n FROM task_attachment_meta tam WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = tam.task_id)'
      );
      if (Number(orphanMeta?.n || 0) > 0) {
        add('TASK_ATTACHMENT_META_ORPHAN', 'warning', `Найдены осиротевшие метаданные вложений: ${orphanMeta.n}`, Number(orphanMeta.n));
      }
    }
    if (hasEvents) {
      const orphanEv = db.get(
        'SELECT COUNT(*) AS n FROM task_workflow_events twe WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = twe.task_id)'
      );
      if (Number(orphanEv?.n || 0) > 0) {
        add('TASK_WORKFLOW_EVENT_ORPHAN', 'warning', `Найдены осиротевшие события workflow задач: ${orphanEv.n}`, Number(orphanEv.n));
      }
    }
  } catch (err) {
    add('TASK_WORKFLOW_DIAG_ERROR', 'warning', `Проверка целостности workflow задач пропущена: ${sanitizeErrorMessage(err?.message || '')}`);
  }
  const hasCritical = issues.some(i => i.severity === 'critical');
  const status = hasCritical ? DIAG_STATUS.CRITICAL : (issues.length ? DIAG_STATUS.WARNING : DIAG_STATUS.HEALTHY);
  return { status, checked: true, issues };
}

export function diagnoseWorkspaceCustomizationLocal(db) {
  const issues = [];
  if (!db || db.isSetupMemory) return { status: DIAG_STATUS.HEALTHY, checked: false, issues };
  const hasPrefs = dbHasTable(db, 'user_preferences');
  const hasOnb = dbHasTable(db, 'user_onboarding_state');
  const hasBg = dbHasTable(db, 'user_workspace_backgrounds');
  if (!hasPrefs && !hasOnb && !hasBg) return { status: DIAG_STATUS.HEALTHY, checked: false, issues };
  const add = (code, severity, message, count = 0) => {
    issues.push({ code, severity, component: 'workspace_customization', message, count });
  };
  try {
    if (hasPrefs) {
      const rows = db.all('SELECT user_id, prefs_json FROM user_preferences');
      let badJson = 0;
      for (const r of rows) {
        try {
          const parsed = JSON.parse(String(r.prefs_json || '{}'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) badJson++;
        } catch { badJson++; }
      }
      if (badJson > 0) add('WORKSPACE_PREFS_BAD_JSON', 'warning', `Найдены повреждённые JSON-настройки рабочего пространства: ${badJson}`, badJson);
    }
    if (hasOnb) {
      const orphanOnb = db.get('SELECT COUNT(*) AS n FROM user_onboarding_state o WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = o.user_id)');
      if (Number(orphanOnb?.n || 0) > 0) add('WORKSPACE_ONBOARDING_ORPHAN', 'warning', `Осиротевшие записи онбординга: ${orphanOnb.n}`, Number(orphanOnb.n));
      const badSt = db.get("SELECT COUNT(*) AS n FROM user_onboarding_state WHERE status NOT IN ('not_started', 'in_progress', 'completed', 'skipped')");
      if (Number(badSt?.n || 0) > 0) add('WORKSPACE_ONBOARDING_BAD_STATUS', 'warning', `Некорректные статусы онбординга: ${badSt.n}`, Number(badSt.n));
    }
    if (hasBg) {
      const orphanBg = db.get('SELECT COUNT(*) AS n FROM user_workspace_backgrounds b WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = b.user_id)');
      if (Number(orphanBg?.n || 0) > 0) add('WORKSPACE_BG_ORPHAN', 'warning', `Осиротевшие фоновые изображения: ${orphanBg.n}`, Number(orphanBg.n));
      const badMime = db.get("SELECT COUNT(*) AS n FROM user_workspace_backgrounds WHERE mime NOT IN ('image/png', 'image/jpeg', 'image/webp')");
      if (Number(badMime?.n || 0) > 0) add('WORKSPACE_BG_INVALID_MIME', 'critical', `Недопустимый MIME-тип фонового изображения: ${badMime.n}`, Number(badMime.n));
    }
  } catch (err) {
    add('WORKSPACE_DIAG_ERROR', 'warning', `Проверка настроек рабочего пространства пропущена: ${sanitizeErrorMessage(err?.message || '')}`);
  }
  const hasCritical = issues.some(i => i.severity === 'critical');
  const status = hasCritical ? DIAG_STATUS.CRITICAL : (issues.length ? DIAG_STATUS.WARNING : DIAG_STATUS.HEALTHY);
  return { status, checked: true, issues };
}

export async function runDiagnosticSuite(db, cfg, {
  mode = 'local', // 'local' | 'full' | 'employee' | 'integration'
  triggerSource = 'manual',
  employeeId = null,
  component = '',
  allowExternal = false,
  autoRecover = false,
  actorUserId = null,
} = {}) {
  const settings = getDiagnosticSettings(db);
  const priority = triggerSource === 'pre_update' || triggerSource === 'post_update'
    ? WORKLOAD_PRIORITY.BACKUP_DEPLOYMENT
    : WORKLOAD_PRIORITY.OPTIONAL_DIAGNOSTICS;

  if (triggerSource === 'scheduled') {
    const pressure = evaluateResourcePressure(db, cfg, WORKLOAD_PRIORITY.OPTIONAL_DIAGNOSTICS);
    if (!pressure.allowed) {
      updateBackgroundJobTelemetry('scheduledDiagnostics', {
        lastStatus: 'deferred',
        throttledCount: (runtimeMetrics.backgroundJobStatus.scheduledDiagnostics.throttledCount || 0) + 1,
        lastReason: pressure.reason,
      });
      return {
        deferred: true,
        reason: pressure.reason,
        overallStatus: DIAG_STATUS.VERIFICATION_PENDING,
      };
    }
  }

  return withDiagnosticExecutionSlot(db, `diag:${mode}:${triggerSource}`, async () => {
    const startedMs = Date.now();
    const startedAt = utcNowSql();
    const runUuid = crypto.randomUUID();
    const appVersion = readAppVersionFromDisk(cfg?.appRoot);
    const checkedComponents = [];
    let passedCount = 0;
    let warningCount = 0;
    let failedCount = 0;
    let outboundRequestsCount = 0;
    const remainingProblems = [];

    const countStatus = st => {
      if (st === DIAG_STATUS.HEALTHY || st === DIAG_STATUS.RECOVERED) passedCount++;
      else if (st === DIAG_STATUS.CRITICAL || st === DIAG_STATUS.MANUAL_INTERVENTION_REQUIRED) failedCount++;
      else if (st === DIAG_STATUS.WARNING || st === DIAG_STATUS.EXTERNAL_UNAVAILABLE) warningCount++;
    };

    let systemHealth = null;
    let employeeDiag = null;
    let integrationDiag = null;
    let externalDiag = null;
    let migrationDiag = null;
    let recoveryActions = [];

    if (mode === 'employee' && employeeId) {
      checkedComponents.push('employee_account');
      const one = diagnoseEmployeeLocal(db, cfg, employeeId);
      employeeDiag = { status: one.status, summary: { total: one.exists ? 1 : 0 }, employees: [one] };
      countStatus(one.status);
      for (const p of one.problems || []) remainingProblems.push({ ...p, employeeId: one.employeeId });
      if (allowExternal && one.exists && one.integrations?.nextcloud?.configured) {
        checkedComponents.push('external_verification');
        externalDiag = await runControlledExternalVerification(db, cfg, { employeeIds: [employeeId], force: true, settings });
        outboundRequestsCount += externalDiag.outboundRequests || 0;
        countStatus(externalDiag.status);
      }
    } else if (mode === 'integration') {
      checkedComponents.push('integrations');
      employeeDiag = diagnoseAllEmployeesLocal(db, cfg);
      integrationDiag = diagnoseIntegrationsLocal(db, cfg, { employeeDiag });
      for (const [k, compObj] of Object.entries(integrationDiag.components)) {
        if (!component || component === k || (component === 'nextcloud' && k.startsWith('nextcloud'))) {
          checkedComponents.push(k);
          countStatus(compObj.status);
          if (compObj.status === DIAG_STATUS.CRITICAL) {
            remainingProblems.push({ code: `${k.toUpperCase()}_CRITICAL`, severity: 'critical', component: k, message: `Критическое состояние компонента ${k}` });
          }
        }
      }
      if (allowExternal && (!component || component.startsWith('nextcloud'))) {
        checkedComponents.push('external_verification');
        externalDiag = await runControlledExternalVerification(db, cfg, { component: component || 'nextcloud', force: triggerSource === 'manual', settings });
        outboundRequestsCount += externalDiag.outboundRequests || 0;
        countStatus(externalDiag.status);
      }
    } else {
      // 'local' or 'full'
      checkedComponents.push('system_health', 'migrations', 'employee_accounts', 'integrations');
      systemHealth = collectSystemHealth(db, cfg, { settings });
      countStatus(systemHealth.status);
      for (const pr of systemHealth.resourcePressure.pressures) {
        remainingProblems.push({ code: `RESOURCE_${pr.metric.toUpperCase()}`, severity: pr.severity, component: 'system_health', message: `Нагрузка ресурса ${pr.metric}: ${pr.value ?? pr.reason}` });
      }

      migrationDiag = verifyHistoricalMigrationChecksumsLocal(db);
      countStatus(migrationDiag.ok ? DIAG_STATUS.HEALTHY : DIAG_STATUS.CRITICAL);
      if (!migrationDiag.ok) {
        remainingProblems.push({ code: 'MIGRATION_CHECKSUM_MISMATCH', severity: 'critical', component: 'migrations', message: 'Обнаружено несоответствие контрольных сумм исторических миграций' });
      }

      employeeDiag = diagnoseAllEmployeesLocal(db, cfg);
      countStatus(employeeDiag.status);
      for (const e of employeeDiag.employees) {
        for (const p of e.problems) remainingProblems.push({ ...p, employeeId: e.employeeId });
      }

      integrationDiag = diagnoseIntegrationsLocal(db, cfg, { employeeDiag });
      for (const [k, compObj] of Object.entries(integrationDiag.components)) {
        countStatus(compObj.status);
        if (compObj.status === DIAG_STATUS.CRITICAL) {
          remainingProblems.push({ code: `${k.toUpperCase()}_CRITICAL`, severity: 'critical', component: k, message: `Критическая проблема интеграции: ${k}` });
        }
      }

      const taskWfDiag = diagnoseTaskWorkflowIntegrityLocal(db);
      if (taskWfDiag.checked) {
        checkedComponents.push('task_workflow');
        countStatus(taskWfDiag.status);
        for (const p of taskWfDiag.issues) remainingProblems.push(p);
      }

      const wsCustDiag = diagnoseWorkspaceCustomizationLocal(db);
      if (wsCustDiag.checked) {
        checkedComponents.push('workspace_customization');
        countStatus(wsCustDiag.status);
        for (const p of wsCustDiag.issues) remainingProblems.push(p);
      }

      if (mode === 'full' && (allowExternal || settings.externalVerificationEnabled)) {
        checkedComponents.push('external_verification');
        externalDiag = await runControlledExternalVerification(db, cfg, { force: false, settings });
        outboundRequestsCount += externalDiag.outboundRequests || 0;
        countStatus(externalDiag.status);
      }
    }

    if (autoRecover && settings.autoRecoveryEnabled) {
      recoveryActions = runSafeRecovery(db, cfg, {
        runUuid,
        actorUserId,
        employeeDiag,
        integrationDiag,
      });
    }

    let overallStatus = DIAG_STATUS.HEALTHY;
    if (failedCount > 0) overallStatus = DIAG_STATUS.CRITICAL;
    else if (externalDiag?.status === DIAG_STATUS.EXTERNAL_UNAVAILABLE && warningCount === 1) overallStatus = DIAG_STATUS.EXTERNAL_UNAVAILABLE;
    else if (warningCount > 0) overallStatus = DIAG_STATUS.WARNING;
    else if (recoveryActions.some(a => a.status === DIAG_STATUS.RECOVERED)) overallStatus = DIAG_STATUS.RECOVERED;

    if (settings.criticalNotificationsEnabled) {
      recordDiagnosticIncidentIfNeeded(db, overallStatus, remainingProblems, triggerSource);
    }

    const finishedAt = utcNowSql();
    const durationMs = Date.now() - startedMs;
    const run = saveDiagnosticRun(db, {
      runUuid,
      runKind: mode,
      triggerSource,
      appVersion,
      schemaVersion: systemHealth?.database?.schemaVersion || MYSQL_SCHEMA_VERSION,
      overallStatus,
      targetEmployeeId: employeeId ? Number(employeeId) : null,
      targetComponent: component || '',
      checkedComponents,
      passedCount,
      warningCount,
      failedCount,
      recoveryCount: recoveryActions.length,
      outboundRequestsCount,
      durationMs,
      startedAt,
      finishedAt,
      createdBy: actorUserId || null,
      summary: {
        systemHealth: systemHealth ? {
          status: systemHealth.status,
          app: systemHealth.app,
          database: systemHealth.database,
          resources: systemHealth.resources,
          resourcePressure: systemHealth.resourcePressure,
          outboundIntegrations: systemHealth.outboundIntegrations,
        } : null,
        migrations: migrationDiag,
        employeesSummary: employeeDiag?.summary || null,
        integrations: integrationDiag?.components || null,
        externalVerification: externalDiag,
        recoveryActions,
        remainingProblems: remainingProblems.slice(0, 100),
      },
    });

    if (triggerSource === 'scheduled') {
      updateBackgroundJobTelemetry('scheduledDiagnostics', {
        lastRunAt: new Date().toISOString(),
        lastStatus: overallStatus,
        consecutiveFailures: overallStatus === DIAG_STATUS.CRITICAL ? (runtimeMetrics.backgroundJobStatus.scheduledDiagnostics.consecutiveFailures + 1) : 0,
      });
    }

    return run;
  }, { priority });
}

/* ==================== Automated Pre-Update & Post-Update Diagnostics ==================== */
function baselineFilePath(cfg, baselineUuid) {
  const dir = path.join(cfg?.sharedDir || cfg?.dataRoot || os.tmpdir(), 'diagnostics');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `baseline-${baselineUuid}.json`);
}

function writeBaselineMirror(cfg, baselineObj) {
  try {
    const file = baselineFilePath(cfg, baselineObj.baselineUuid);
    const tmp = `${file}.${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(sanitizeReportObject(baselineObj), null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    const latestFile = path.join(path.dirname(file), 'latest-baseline.json');
    fs.writeFileSync(latestFile, JSON.stringify({ baselineUuid: baselineObj.baselineUuid, updatedAt: new Date().toISOString() }), { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

function readBaselineMirror(cfg, baselineUuid) {
  try {
    const file = baselineFilePath(cfg, baselineUuid);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function captureSystemConfigFingerprint(db, cfg) {
  let sysRow = null;
  let ncRow = null;
  if (dbHasTable(db, 'system_settings')) {
    try {
      sysRow = db.get('SELECT db_mode, mysql_host, mysql_port, mysql_database, setup_locked, google_client_id, google_redirect_uri FROM system_settings WHERE id = 1');
    } catch { /* ignore */ }
  }
  if (dbHasTable(db, 'nextcloud_control_settings')) {
    try {
      ncRow = db.get('SELECT operating_mode, pause_background, suspend_all, global_rpm_limit, per_user_rpm_limit FROM nextcloud_control_settings WHERE id = 1');
    } catch { /* ignore */ }
  }
  const payload = JSON.stringify({
    appOrigin: cfg?.appOrigin || '',
    nextcloudBaseUrl: cfg?.integrations?.nextcloud?.defaultBaseUrl || '',
    sysRow: sysRow || null,
    ncRow: ncRow || null,
  });
  return {
    configFp: sha256Hex(payload).slice(0, 24),
    nextcloudControl: ncRow || null,
  };
}

/**
 * Automated Pre-Update Diagnostics (Section 4):
 * Runs 11 mandatory checks locally (0 external requests), computes cryptographic integrity baselines,
 * blocks deployment if mandatory safety checks fail.
 */
export function capturePreUpdateBaseline(db, cfg, {
  fromVersion = '',
  toVersion = '',
  jobId = null,
  backupId = '',
  backupVerified = false,
  actorUserId = null,
} = {}) {
  const startedMs = Date.now();
  const startedAt = utcNowSql();
  const baselineUuid = crypto.randomUUID();
  const preRunUuid = crypto.randomUUID();
  const settings = getDiagnosticSettings(db);
  const blockingErrors = [];
  const warnings = [];

  // 1 & 2. Database connectivity, integrity & disk resources
  const health = collectSystemHealth(db, cfg, { settings });
  if (!health.database.connected) {
    blockingErrors.push({ code: 'DB_UNAVAILABLE', message: health.database.error || 'База данных недоступна перед обновлением' });
  }
  if (health.resources.disk.available && health.resources.disk.freeMb !== null && health.resources.disk.freeMb < settings.minFreeDiskMb) {
    blockingErrors.push({ code: 'INSUFFICIENT_DISK_SPACE', message: `Недостаточно свободного места на диске: ${health.resources.disk.freeMb} МБ (требуется >= ${settings.minFreeDiskMb} МБ)` });
  }

  // 3. Persistent configuration check
  const envReadiness = inspectEnvReadiness(process.env, cfg?.sharedDir || null);
  if (cfg?.isProduction && (envReadiness.missingKeys.length || envReadiness.placeholderKeys.length || envReadiness.invalidKeys.length)) {
    blockingErrors.push({ code: 'INVALID_PERSISTENT_CONFIG', message: 'Повреждена или неполна постоянная конфигурация (.env)' });
  }

  // 4. Encryption key continuity & password runtime compatibility
  const keyFp = computeKeyContinuityFingerprint(cfg);
  if (!keyFp.valid) {
    blockingErrors.push({ code: 'ENCRYPTION_KEY_INVALID', message: 'Отсутствуют, недействительны или совпадают ключи шифрования' });
  }
  if (health.database.connected) {
    try {
      assertPasswordRuntimeCompatibility(db);
    } catch (err) {
      blockingErrors.push({ code: 'PASSWORD_RUNTIME_INCOMPATIBLE', message: sanitizeErrorMessage(err?.message || 'Password runtime incompatible', 220) });
    }
  }

  // 5, 6, 7, 8. Employee accounts, integration counts, local decryptability, protected integrity fingerprints (0 outbound requests!)
  const empDiag = health.database.connected ? diagnoseAllEmployeesLocal(db, cfg, { includeDeleted: false }) : { status: DIAG_STATUS.CRITICAL, summary: {}, employees: [] };
  const intDiag = health.database.connected ? diagnoseIntegrationsLocal(db, cfg, { employeeDiag: empDiag }) : { status: DIAG_STATUS.CRITICAL, components: {} };
  if (empDiag.summary.nextcloudDecryptErrors > 0 || empDiag.summary.googleDecryptErrors > 0 || empDiag.summary.mfaBroken > 0) {
    warnings.push({
      code: 'PREEXISTING_DECRYPT_ERRORS',
      message: `Обнаружены существующие ошибки расшифровки до обновления (NC: ${empDiag.summary.nextcloudDecryptErrors}, Google: ${empDiag.summary.googleDecryptErrors}, 2FA: ${empDiag.summary.mfaBroken})`,
    });
  }

  // 9. Historical migration checksums
  const migDiag = health.database.connected ? verifyHistoricalMigrationChecksumsLocal(db) : { ok: false, mismatches: [{ reason: 'db_unreachable' }], currentSchema: '' };
  if (!migDiag.ok) {
    blockingErrors.push({ code: 'MIGRATION_CHECKSUM_MISMATCH', message: 'Нарушены контрольные суммы исторических миграций базы данных' });
  }

  const configSnap = health.database.connected ? captureSystemConfigFingerprint(db, cfg) : { configFp: '' };
  const employeeFingerprints = {};
  for (const e of empDiag.employees) {
    employeeFingerprints[String(e.employeeId)] = {
      email: e.email,
      role: e.role,
      active: e.active,
      accountStatus: e.accountStatus,
      passwordValid: e.password.valid,
      mfaEnabled: e.mfa.enabled,
      mfaDecryptable: e.mfa.decryptable,
      nextcloudConfigured: e.integrations.nextcloud.configured,
      nextcloudDecryptable: e.integrations.nextcloud.decryptable,
      googleConfigured: e.integrations.googleDrive.configured,
      googleDecryptable: e.integrations.googleDrive.decryptable,
      fingerprints: e.integrityFingerprints,
    };
  }

  const preSnapshot = {
    capturedAt: startedAt,
    appVersion: fromVersion || health.app.version,
    schemaVersion: migDiag.currentSchema || health.database.schemaVersion,
    keyFingerprint: keyFp.composite,
    configFingerprint: configSnap.configFp,
    nextcloudControl: configSnap.nextcloudControl,
    diskFreeMb: health.resources.disk.freeMb,
    employeeCounts: {
      total: empDiag.summary.total || 0,
      active: empDiag.summary.active || 0,
      pending: empDiag.summary.pending || 0,
      mfaEnabled: empDiag.summary.mfaEnabled || 0,
      passwordIssues: empDiag.summary.passwordIssues || 0,
    },
    integrationCounts: {
      nextcloudConfigured: empDiag.summary.nextcloudConfigured || 0,
      nextcloudDecryptable: empDiag.summary.nextcloudDecryptable || 0,
      nextcloudDecryptErrors: empDiag.summary.nextcloudDecryptErrors || 0,
      googleConfigured: empDiag.summary.googleConfigured || 0,
      googleDecryptable: empDiag.summary.googleDecryptable || 0,
      googleDecryptErrors: empDiag.summary.googleDecryptErrors || 0,
      mcpClients: intDiag.components?.claudeMcp?.oauthClients || 0,
      mcpConnections: intDiag.components?.claudeMcp?.activeConnections || 0,
      mcpTokens: intDiag.components?.claudeMcp?.activeTokens || 0,
    },
    migrationsChecked: migDiag.checkedCount || 0,
    employeeFingerprints,
    blockingErrors,
    warnings,
  };

  const blocked = blockingErrors.length > 0;
  const overallStatus = blocked ? DIAG_STATUS.CRITICAL : (warnings.length ? DIAG_STATUS.WARNING : DIAG_STATUS.HEALTHY);
  const finishedAt = utcNowSql();

  saveDiagnosticRun(db, {
    runUuid: preRunUuid,
    runKind: 'pre_update',
    triggerSource: 'pre_update',
    appVersion: fromVersion || health.app.version,
    schemaVersion: preSnapshot.schemaVersion,
    overallStatus,
    checkedComponents: ['database', 'disk', 'config', 'encryption_keys', 'employees', 'integrations', 'migrations'],
    passedCount: 7 - blockingErrors.length,
    warningCount: warnings.length,
    failedCount: blockingErrors.length,
    recoveryCount: 0,
    outboundRequestsCount: 0,
    durationMs: Date.now() - startedMs,
    startedAt,
    finishedAt,
    createdBy: actorUserId || null,
    summary: { baselineUuid, fromVersion, toVersion, blocked, blockingErrors, warnings, employeeCounts: preSnapshot.employeeCounts, integrationCounts: preSnapshot.integrationCounts },
  });

  if (dbHasTable(db, 'update_diagnostic_baselines')) {
    try {
      db.run(
        `INSERT INTO update_diagnostic_baselines (
           baseline_uuid, job_id, from_version, to_version, schema_before, schema_after, status,
           key_fingerprint_before, key_fingerprint_after, backup_id, backup_verified,
           pre_run_uuid, post_run_uuid, pre_snapshot_json, post_snapshot_json, comparison_json,
           rollback_available, started_at, created_at
         ) VALUES (?, ?, ?, ?, ?, '', ?, ?, '', ?, ?, ?, '', ?, '{}', '{}', 0, ?, ?)`,
        baselineUuid,
        jobId || null,
        fromVersion || health.app.version,
        toVersion || '',
        preSnapshot.schemaVersion,
        blocked ? 'failed' : 'pre_only',
        keyFp.composite,
        backupId || '',
        backupVerified ? 1 : 0,
        preRunUuid,
        JSON.stringify(sanitizeReportObject(preSnapshot)),
        startedAt,
        startedAt
      );
    } catch { /* non-fatal on pre-021 */ }
  }

  const baselineRecord = {
    baselineUuid,
    jobId: jobId || null,
    fromVersion: fromVersion || health.app.version,
    toVersion: toVersion || '',
    schemaBefore: preSnapshot.schemaVersion,
    keyFingerprintBefore: keyFp.composite,
    backupId: backupId || '',
    backupVerified: Boolean(backupVerified),
    preRunUuid,
    startedAt,
    blocked,
    overallStatus,
    blockingErrors,
    warnings,
    preSnapshot,
  };
  writeBaselineMirror(cfg, baselineRecord);
  return baselineRecord;
}

export function attachBackupToBaseline(db, cfg, baselineUuid, { backupId = '', verified = false } = {}) {
  if (!baselineUuid) return;
  if (dbHasTable(db, 'update_diagnostic_baselines')) {
    try {
      db.run(
        'UPDATE update_diagnostic_baselines SET backup_id = ?, backup_verified = ? WHERE baseline_uuid = ?',
        String(backupId || ''),
        verified ? 1 : 0,
        String(baselineUuid)
      );
    } catch { /* ignore */ }
  }
  const mirror = readBaselineMirror(cfg, baselineUuid);
  if (mirror) {
    mirror.backupId = String(backupId || '');
    mirror.backupVerified = Boolean(verified);
    writeBaselineMirror(cfg, mirror);
  }
}

function findAuthorizedConcurrentPasswordChanges(db, sinceSql) {
  const changedIds = new Set();
  if (!sinceSql || !dbHasTable(db, 'audit_logs')) return changedIds;
  try {
    const rows = db.all(
      `SELECT target_id, actor_user_id, action FROM audit_logs
       WHERE status = 'success' AND ts >= ?
         AND action IN ('auth.password_changed', 'auth.password_reset', 'auth.password_reset_completed', 'auth.account_activated', 'user.update', 'user.password_reset')`,
      sinceSql
    );
    for (const r of rows) {
      if (r.target_id && /^\d+$/.test(String(r.target_id))) changedIds.add(String(r.target_id));
      if (r.action === 'auth.password_changed' && r.actor_user_id) changedIds.add(String(r.actor_user_id));
    }
  } catch { /* ignore */ }
  return changedIds;
}

/**
 * Automated Post-Update Diagnostics (Section 5):
 * Compares post-update state against pre-update baseline, distinguishes legitimate concurrent
 * password changes from unauthorized regressions, isolates external unavailability from local regressions,
 * runs safe bounded recovery when appropriate, and signals rollback on critical local integrity loss.
 */
export function verifyPostUpdateBaseline(db, cfg, {
  baselineUuid = '',
  toVersion = '',
  expectedSchema = null,
  rollbackAvailable = false,
  actorUserId = null,
} = {}) {
  const startedMs = Date.now();
  const postRunUuid = crypto.randomUUID();
  const settings = getDiagnosticSettings(db);

  // Load baseline from DB or disk mirror (essential when upgrading from pre-021 schema!)
  let dbBaseline = null;
  if (baselineUuid && dbHasTable(db, 'update_diagnostic_baselines')) {
    try {
      dbBaseline = db.get('SELECT * FROM update_diagnostic_baselines WHERE baseline_uuid = ?', baselineUuid);
    } catch { /* ignore */ }
  }
  const mirror = baselineUuid ? readBaselineMirror(cfg, baselineUuid) : null;
  const preSnapshot = dbBaseline
    ? safeJsonParse(dbBaseline.pre_snapshot_json, mirror?.preSnapshot || {})
    : (mirror?.preSnapshot || {});
  const fromVersion = dbBaseline?.from_version || mirror?.fromVersion || preSnapshot.appVersion || '';
  const schemaBefore = dbBaseline?.schema_before || mirror?.schemaBefore || preSnapshot.schemaVersion || '';
  const keyFpBefore = dbBaseline?.key_fingerprint_before || mirror?.keyFingerprintBefore || preSnapshot.keyFingerprint || '';
  const baselineStartedAt = dbBaseline?.started_at || mirror?.startedAt || preSnapshot.capturedAt || utcNowSql();
  const backupId = dbBaseline?.backup_id || mirror?.backupId || '';
  const backupVerified = Boolean(Number(dbBaseline?.backup_verified ?? (mirror?.backupVerified ? 1 : 0)));

  const health = collectSystemHealth(db, cfg, { settings });
  const keyFpAfter = computeKeyContinuityFingerprint(cfg);
  const migDiag = health.database.connected ? verifyHistoricalMigrationChecksumsLocal(db) : { ok: false, currentSchema: '' };
  const empDiag = health.database.connected ? diagnoseAllEmployeesLocal(db, cfg, { includeDeleted: false }) : { status: DIAG_STATUS.CRITICAL, summary: {}, employees: [] };
  const intDiag = health.database.connected ? diagnoseIntegrationsLocal(db, cfg, { employeeDiag: empDiag }) : { status: DIAG_STATUS.CRITICAL, components: {} };
  const configAfter = health.database.connected ? captureSystemConfigFingerprint(db, cfg) : { configFp: '' };

  const criticalRegressions = [];
  const warnings = [];
  const concurrentAuthorizedChanges = [];
  const configChanges = [];

  // 1. Database connectivity & schema migration completion
  if (!health.database.connected) {
    criticalRegressions.push({ code: 'POST_UPDATE_DB_UNAVAILABLE', severity: 'critical', message: 'База данных недоступна после обновления' });
  }
  const targetSchema = expectedSchema ? Number(expectedSchema) : Number(MYSQL_SCHEMA_VERSION);
  if (health.database.connected && Number(migDiag.currentSchema || 0) < targetSchema) {
    criticalRegressions.push({ code: 'SCHEMA_MIGRATION_INCOMPLETE', severity: 'critical', message: `Схема БД (${migDiag.currentSchema}) не достигла целевой версии ${targetSchema}` });
  }
  if (health.database.connected && !migDiag.ok) {
    criticalRegressions.push({ code: 'MIGRATION_CHECKSUM_MISMATCH', severity: 'critical', message: 'Нарушены контрольные суммы миграций после обновления' });
  }

  // 2. Application version consistency
  const activeVersion = health.app.version;
  if (toVersion && activeVersion && activeVersion !== toVersion) {
    criticalRegressions.push({ code: 'VERSION_MISMATCH', severity: 'critical', message: `Активная версия (${activeVersion}) не совпадает с целевой (${toVersion})` });
  }

  // 3. Encryption key continuity
  if (!keyFpAfter.valid) {
    criticalRegressions.push({ code: 'ENCRYPTION_KEYS_INVALID', severity: 'critical', message: 'Ключи шифрования недействительны после обновления' });
  } else if (keyFpBefore && keyFpAfter.composite !== keyFpBefore) {
    criticalRegressions.push({ code: 'ENCRYPTION_KEY_CHANGED', severity: 'critical', message: 'Обнаружено изменение ключей шифрования после обновления!' });
  }

  // 4. Employee & credential integrity comparison against pre-update baseline
  const authorizedPwUsers = findAuthorizedConcurrentPasswordChanges(db, baselineStartedAt);
  const postById = new Map(empDiag.employees.map(e => [String(e.employeeId), e]));
  const preEmps = preSnapshot.employeeFingerprints || {};

  let missingEmployees = 0;
  let unexpectedPasswordChanges = 0;
  let lostNextcloudCreds = 0;
  let brokenNextcloudDecrypt = 0;
  let lostGoogleCreds = 0;
  let brokenGoogleDecrypt = 0;
  let brokenMfaCount = 0;
  let roleRegressions = 0;

  for (const [idStr, preE] of Object.entries(preEmps)) {
    const postE = postById.get(idStr);
    if (!postE) {
      // Check if legitimately soft-deleted during update window via audit_logs
      let softDeleted = false;
      try {
        const row = db.get('SELECT deleted_at FROM users WHERE id = ?', Number(idStr));
        softDeleted = Boolean(row?.deleted_at);
      } catch { /* ignore */ }
      if (!softDeleted) {
        missingEmployees++;
        criticalRegressions.push({ code: 'EMPLOYEE_MISSING_POST_UPDATE', severity: 'critical', employeeId: Number(idStr), message: `Учётная запись сотрудника #${idStr} исчезла после обновления` });
      }
      continue;
    }

    // Password hash continuity (respecting authorized concurrent password changes!)
    if (preE.fingerprints?.passwordHashFp && postE.integrityFingerprints.passwordHashFp !== preE.fingerprints.passwordHashFp) {
      const pwChangedAfterBaseline = postE.password.changedAt && String(postE.password.changedAt) >= String(baselineStartedAt);
      if (authorizedPwUsers.has(idStr) || pwChangedAfterBaseline) {
        concurrentAuthorizedChanges.push({ employeeId: Number(idStr), type: 'authorized_password_change' });
      } else {
        unexpectedPasswordChanges++;
        criticalRegressions.push({ code: 'UNEXPECTED_PASSWORD_HASH_CHANGE', severity: 'critical', employeeId: Number(idStr), message: `Несанкционированное изменение хэша пароля сотрудника #${idStr}` });
      }
    }
    if (preE.passwordValid && !postE.password.valid) {
      criticalRegressions.push({ code: 'PASSWORD_HASH_CORRUPTED', severity: 'critical', employeeId: Number(idStr), message: `Повреждён хэш пароля сотрудника #${idStr}` });
    }

    // Role & permissions integrity
    if (preE.role && postE.role !== preE.role) {
      roleRegressions++;
      warnings.push({ code: 'EMPLOYEE_ROLE_CHANGED', severity: 'warning', employeeId: Number(idStr), message: `Изменилась роль сотрудника #${idStr} (${preE.role} → ${postE.role})` });
    }

    // 2FA decryptability continuity
    if (preE.mfaEnabled && preE.mfaDecryptable && (!postE.mfa.enabled || postE.mfa.decryptable === false)) {
      brokenMfaCount++;
      criticalRegressions.push({ code: 'MFA_INTEGRITY_LOST', severity: 'critical', employeeId: Number(idStr), message: `Повреждена конфигурация 2FA сотрудника #${idStr}` });
    }

    // Nextcloud encrypted credential continuity
    if (preE.nextcloudConfigured) {
      if (!postE.integrations.nextcloud.configured || !postE.integrations.nextcloud.hasSecret) {
        lostNextcloudCreds++;
        criticalRegressions.push({ code: 'NEXTCLOUD_CREDENTIAL_LOST', severity: 'critical', employeeId: Number(idStr), message: `Утеряны сохранённые учётные данные Nextcloud сотрудника #${idStr}` });
      } else if (preE.nextcloudDecryptable === true && postE.integrations.nextcloud.decryptable === false) {
        brokenNextcloudDecrypt++;
        criticalRegressions.push({ code: 'NEXTCLOUD_CREDENTIAL_UNDECRYPTABLE', severity: 'critical', employeeId: Number(idStr), message: `Учётные данные Nextcloud сотрудника #${idStr} перестали расшифровываться` });
      }
    }

    // Google Drive encrypted credential continuity
    if (preE.googleConfigured) {
      if (!postE.integrations.googleDrive.configured || !postE.integrations.googleDrive.hasSecret) {
        lostGoogleCreds++;
        criticalRegressions.push({ code: 'GOOGLE_CREDENTIAL_LOST', severity: 'critical', employeeId: Number(idStr), message: `Утеряны сохранённые учётные данные Google Drive сотрудника #${idStr}` });
      } else if (preE.googleDecryptable === true && postE.integrations.googleDrive.decryptable === false) {
        brokenGoogleDecrypt++;
        criticalRegressions.push({ code: 'GOOGLE_CREDENTIAL_UNDECRYPTABLE', severity: 'critical', employeeId: Number(idStr), message: `Учётные данные Google Drive сотрудника #${idStr} перестали расшифровываться` });
      }
    }
  }

  // 5. Nextcloud request protection & config continuity
  if (preSnapshot.configFingerprint && configAfter.configFp && preSnapshot.configFingerprint !== configAfter.configFp) {
    configChanges.push({ field: 'system_or_nextcloud_config', before: preSnapshot.configFingerprint, after: configAfter.configFp });
  }
  const ncCtrl = getNextcloudControlSettings(db);
  if (!ncCtrl || ncCtrl.globalRpmLimit <= 0 || ncCtrl.perUserRpmLimit <= 0) {
    warnings.push({ code: 'NEXTCLOUD_PROTECTION_DEGRADED', severity: 'warning', message: 'Настройки защиты запросов Nextcloud требуют проверки' });
  }

  // External service unavailability is NEVER a local regression and MUST NOT trigger rollback!
  const externalUnavailable = intDiag.components?.externalAvailability?.status === DIAG_STATUS.EXTERNAL_UNAVAILABLE;
  if (externalUnavailable) {
    warnings.push({ code: 'EXTERNAL_SERVICE_UNAVAILABLE', severity: 'warning', message: 'Внешний сервис Nextcloud временно недоступен; локальные данные и учётные данные целы (откат не требуется)' });
  }

  // Run safe recovery: if critical local regressions detected, halt automated processes & preserve evidence!
  const hasCriticalLocalRegression = criticalRegressions.length > 0;
  const recoveryActions = runSafeRecovery(db, cfg, {
    runUuid: postRunUuid,
    actorUserId,
    employeeDiag: empDiag,
    integrationDiag: intDiag,
    criticalDataRegression: hasCriticalLocalRegression,
    regressionReason: criticalRegressions.map(r => r.code).join(', '),
  });

  const shouldRollback = hasCriticalLocalRegression && rollbackAvailable;
  const baselineStatus = hasCriticalLocalRegression ? 'failed' : (warnings.length ? 'warning' : 'passed');
  const overallStatus = hasCriticalLocalRegression
    ? DIAG_STATUS.CRITICAL
    : (externalUnavailable ? DIAG_STATUS.EXTERNAL_UNAVAILABLE : (warnings.length ? DIAG_STATUS.WARNING : DIAG_STATUS.HEALTHY));

  const postSnapshot = {
    capturedAt: utcNowSql(),
    appVersion: activeVersion,
    schemaVersion: migDiag.currentSchema || health.database.schemaVersion,
    keyFingerprint: keyFpAfter.composite,
    configFingerprint: configAfter.configFp,
    employeeCounts: {
      total: empDiag.summary.total || 0,
      active: empDiag.summary.active || 0,
      pending: empDiag.summary.pending || 0,
      mfaEnabled: empDiag.summary.mfaEnabled || 0,
      passwordIssues: empDiag.summary.passwordIssues || 0,
    },
    integrationCounts: {
      nextcloudConfigured: empDiag.summary.nextcloudConfigured || 0,
      nextcloudDecryptable: empDiag.summary.nextcloudDecryptable || 0,
      nextcloudDecryptErrors: empDiag.summary.nextcloudDecryptErrors || 0,
      googleConfigured: empDiag.summary.googleConfigured || 0,
      googleDecryptable: empDiag.summary.googleDecryptable || 0,
      googleDecryptErrors: empDiag.summary.googleDecryptErrors || 0,
      mcpClients: intDiag.components?.claudeMcp?.oauthClients || 0,
      mcpConnections: intDiag.components?.claudeMcp?.activeConnections || 0,
      mcpTokens: intDiag.components?.claudeMcp?.activeTokens || 0,
    },
    nextcloudProtectionActive: Boolean(ncCtrl && ncCtrl.globalRpmLimit > 0),
  };

  const comparison = {
    passed: !hasCriticalLocalRegression,
    shouldRollback,
    externalUnavailableOnly: !hasCriticalLocalRegression && externalUnavailable,
    keyContinuityOk: !keyFpBefore || keyFpAfter.composite === keyFpBefore,
    schemaMigrated: Number(postSnapshot.schemaVersion || 0) >= targetSchema,
    employeeComparison: {
      before: preSnapshot.employeeCounts || {},
      after: postSnapshot.employeeCounts,
      missingEmployees,
      unexpectedPasswordChanges,
      concurrentAuthorizedChanges,
      roleRegressions,
      brokenMfaCount,
    },
    credentialComparison: {
      before: preSnapshot.integrationCounts || {},
      after: postSnapshot.integrationCounts,
      lostNextcloudCreds,
      brokenNextcloudDecrypt,
      lostGoogleCreds,
      brokenGoogleDecrypt,
    },
    configChanges,
    criticalRegressions,
    warnings,
    recoveryActions,
  };

  const finishedAt = utcNowSql();
  saveDiagnosticRun(db, {
    runUuid: postRunUuid,
    runKind: 'post_update',
    triggerSource: 'post_update',
    appVersion: activeVersion,
    schemaVersion: postSnapshot.schemaVersion,
    overallStatus,
    checkedComponents: ['app_availability', 'database', 'migrations', 'encryption_keys', 'employees', 'credentials', 'integrations', 'nextcloud_protection'],
    passedCount: Math.max(0, 8 - criticalRegressions.length),
    warningCount: warnings.length,
    failedCount: criticalRegressions.length,
    recoveryCount: recoveryActions.length,
    outboundRequestsCount: 0,
    durationMs: Date.now() - startedMs,
    startedAt: baselineStartedAt,
    finishedAt,
    createdBy: actorUserId || null,
    summary: { baselineUuid, fromVersion, toVersion: toVersion || activeVersion, comparison },
  });

  if (settings.criticalNotificationsEnabled && hasCriticalLocalRegression) {
    recordDiagnosticIncidentIfNeeded(db, overallStatus, criticalRegressions, 'post_update');
  }

  // Upsert baseline record into update_diagnostic_baselines (handles pre-021 -> 021 upgrade cleanly!)
  if (dbHasTable(db, 'update_diagnostic_baselines')) {
    const finalUuid = baselineUuid || crypto.randomUUID();
    try {
      const exists = db.get('SELECT id FROM update_diagnostic_baselines WHERE baseline_uuid = ?', finalUuid);
      if (exists) {
        db.run(
          `UPDATE update_diagnostic_baselines
           SET to_version = ?, schema_after = ?, status = ?, key_fingerprint_after = ?,
               backup_id = CASE WHEN backup_id = '' THEN ? ELSE backup_id END,
               backup_verified = CASE WHEN backup_verified = 0 THEN ? ELSE backup_verified END,
               post_run_uuid = ?, post_snapshot_json = ?, comparison_json = ?,
               rollback_available = ?, finished_at = ?
           WHERE baseline_uuid = ?`,
          toVersion || activeVersion,
          postSnapshot.schemaVersion,
          baselineStatus,
          keyFpAfter.composite,
          backupId,
          backupVerified ? 1 : 0,
          postRunUuid,
          JSON.stringify(sanitizeReportObject(postSnapshot)),
          JSON.stringify(sanitizeReportObject(comparison)),
          rollbackAvailable ? 1 : 0,
          finishedAt,
          finalUuid
        );
      } else {
        db.run(
          `INSERT INTO update_diagnostic_baselines (
             baseline_uuid, job_id, from_version, to_version, schema_before, schema_after, status,
             key_fingerprint_before, key_fingerprint_after, backup_id, backup_verified,
             pre_run_uuid, post_run_uuid, pre_snapshot_json, post_snapshot_json, comparison_json,
             rollback_available, started_at, finished_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          finalUuid,
          mirror?.jobId || null,
          fromVersion,
          toVersion || activeVersion,
          schemaBefore,
          postSnapshot.schemaVersion,
          baselineStatus,
          keyFpBefore,
          keyFpAfter.composite,
          backupId,
          backupVerified ? 1 : 0,
          mirror?.preRunUuid || '',
          postRunUuid,
          JSON.stringify(sanitizeReportObject(preSnapshot)),
          JSON.stringify(sanitizeReportObject(postSnapshot)),
          JSON.stringify(sanitizeReportObject(comparison)),
          rollbackAvailable ? 1 : 0,
          baselineStartedAt,
          finishedAt,
          finishedAt
        );
      }
    } catch { /* non-fatal */ }
  }

  return {
    ok: !hasCriticalLocalRegression,
    baselineUuid: baselineUuid || '',
    postRunUuid,
    status: baselineStatus,
    overallStatus,
    shouldRollback,
    fromVersion,
    toVersion: toVersion || activeVersion,
    schemaBefore,
    schemaAfter: postSnapshot.schemaVersion,
    backupId,
    backupVerified,
    comparison,
    postSnapshot,
  };
}

export function markBaselineRolledBack(db, baselineUuid, reason = '') {
  if (!baselineUuid || !dbHasTable(db, 'update_diagnostic_baselines')) return;
  try {
    const row = db.get('SELECT comparison_json FROM update_diagnostic_baselines WHERE baseline_uuid = ?', baselineUuid);
    const comp = safeJsonParse(row?.comparison_json, {});
    comp.rolledBackAt = new Date().toISOString();
    comp.rollbackReason = sanitizeErrorMessage(reason, 240);
    db.run(
      "UPDATE update_diagnostic_baselines SET status = 'rolled_back', comparison_json = ?, finished_at = ? WHERE baseline_uuid = ?",
      JSON.stringify(sanitizeReportObject(comp)),
      utcNowSql(),
      baselineUuid
    );
  } catch { /* ignore */ }
}

/* ==================== History & Update Baseline Queries ==================== */
export function listUpdateDiagnosticBaselines(db, { limit = 20 } = {}) {
  if (!dbHasTable(db, 'update_diagnostic_baselines')) return [];
  const lim = Math.max(1, Math.min(100, Number(limit) || 20));
  const rows = db.all(
    `SELECT baseline_uuid AS baselineUuid, job_id AS jobId, from_version AS fromVersion, to_version AS toVersion,
            schema_before AS schemaBefore, schema_after AS schemaAfter, status,
            key_fingerprint_before AS keyFingerprintBefore, key_fingerprint_after AS keyFingerprintAfter,
            backup_id AS backupId, backup_verified AS backupVerified, pre_run_uuid AS preRunUuid, post_run_uuid AS postRunUuid,
            pre_snapshot_json AS preSnapshotJson, post_snapshot_json AS postSnapshotJson, comparison_json AS comparisonJson,
            rollback_available AS rollbackAvailable, started_at AS startedAt, finished_at AS finishedAt, created_at AS createdAt
     FROM update_diagnostic_baselines
     ORDER BY id DESC LIMIT ?`,
    lim
  );
  return rows.map(r => ({
    ...r,
    backupVerified: Boolean(Number(r.backupVerified)),
    rollbackAvailable: Boolean(Number(r.rollbackAvailable)),
    preSnapshot: safeJsonParse(r.preSnapshotJson, {}),
    postSnapshot: safeJsonParse(r.postSnapshotJson, {}),
    comparison: safeJsonParse(r.comparisonJson, {}),
    preSnapshotJson: undefined,
    postSnapshotJson: undefined,
    comparisonJson: undefined,
  }));
}

export function listDiagnosticHistory(db, filters = {}) {
  if (!dbHasTable(db, 'diagnostic_runs')) return { items: [], total: 0 };
  const where = [];
  const params = [];
  if (filters.from) {
    where.push('started_at >= ?');
    params.push(String(filters.from).slice(0, 19).replace('T', ' '));
  }
  if (filters.to) {
    where.push('started_at <= ?');
    params.push(String(filters.to).slice(0, 19).replace('T', ' '));
  }
  if (filters.employeeId && Number.isInteger(Number(filters.employeeId))) {
    where.push('target_employee_id = ?');
    params.push(Number(filters.employeeId));
  }
  if (filters.component) {
    where.push('(target_component = ? OR checked_components_json LIKE ?)');
    params.push(String(filters.component), `%${String(filters.component).replace(/[%_]/g, '')}%`);
  }
  if (filters.severity) {
    where.push('overall_status = ?');
    params.push(String(filters.severity));
  }
  if (filters.version) {
    where.push('app_version = ?');
    params.push(String(filters.version));
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(200, Number(filters.limit) || 50));
  const total = Number(db.get(`SELECT COUNT(*) AS n FROM diagnostic_runs ${whereSql}`, ...params)?.n || 0);
  const rows = db.all(
    `SELECT run_uuid AS runUuid, run_kind AS runKind, trigger_source AS triggerSource,
            app_version AS appVersion, schema_version AS schemaVersion, overall_status AS overallStatus,
            target_employee_id AS targetEmployeeId, target_component AS targetComponent,
            checked_components_json AS checkedComponentsJson, passed_count AS passedCount,
            warning_count AS warningCount, failed_count AS failedCount, recovery_count AS recoveryCount,
            outbound_requests_count AS outboundRequestsCount, duration_ms AS durationMs,
            summary_json AS summaryJson, started_at AS startedAt, finished_at AS finishedAt, created_by AS createdBy
     FROM diagnostic_runs ${whereSql}
     ORDER BY id DESC LIMIT ?`,
    ...params,
    limit
  );
  return {
    total,
    items: rows.map(r => {
      const summary = safeJsonParse(r.summaryJson, {});
      return {
        runUuid: r.runUuid,
        runKind: r.runKind,
        triggerSource: r.triggerSource,
        appVersion: r.appVersion,
        schemaVersion: r.schemaVersion,
        overallStatus: r.overallStatus,
        targetEmployeeId: r.targetEmployeeId,
        targetComponent: r.targetComponent,
        checkedComponents: safeJsonParse(r.checkedComponentsJson, []),
        passedCount: Number(r.passedCount || 0),
        warningCount: Number(r.warningCount || 0),
        failedCount: Number(r.failedCount || 0),
        recoveryCount: Number(r.recoveryCount || 0),
        outboundRequestsCount: Number(r.outboundRequestsCount || 0),
        durationMs: Number(r.durationMs || 0),
        recoveryActionsCount: Array.isArray(summary.recoveryActions) ? summary.recoveryActions.length : Number(r.recoveryCount || 0),
        remainingProblemsCount: Array.isArray(summary.remainingProblems) ? summary.remainingProblems.length : 0,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        createdBy: r.createdBy,
      };
    }),
  };
}

export function getDiagnosticRunDetail(db, runUuid) {
  if (!dbHasTable(db, 'diagnostic_runs')) return null;
  const r = db.get(
    `SELECT run_uuid AS runUuid, run_kind AS runKind, trigger_source AS triggerSource,
            app_version AS appVersion, schema_version AS schemaVersion, overall_status AS overallStatus,
            target_employee_id AS targetEmployeeId, target_component AS targetComponent,
            checked_components_json AS checkedComponentsJson, passed_count AS passedCount,
            warning_count AS warningCount, failed_count AS failedCount, recovery_count AS recoveryCount,
            outbound_requests_count AS outboundRequestsCount, duration_ms AS durationMs,
            summary_json AS summaryJson, started_at AS startedAt, finished_at AS finishedAt, created_by AS createdBy
     FROM diagnostic_runs WHERE run_uuid = ?`,
    String(runUuid || '')
  );
  if (!r) return null;
  const actions = dbHasTable(db, 'diagnostic_recovery_actions')
    ? db.all(
      `SELECT action_uuid AS actionUuid, action_type AS actionType, target_component AS targetComponent,
              target_id AS targetId, status, attempt_count AS attemptCount, max_attempts AS maxAttempts,
              details_json AS detailsJson, created_at AS createdAt, finished_at AS finishedAt
       FROM diagnostic_recovery_actions WHERE run_uuid = ? ORDER BY id ASC`,
      r.runUuid
    ).map(a => ({ ...a, details: safeJsonParse(a.detailsJson, {}), detailsJson: undefined }))
    : [];
  return sanitizeReportObject({
    runUuid: r.runUuid,
    runKind: r.runKind,
    triggerSource: r.triggerSource,
    appVersion: r.appVersion,
    schemaVersion: r.schemaVersion,
    overallStatus: r.overallStatus,
    targetEmployeeId: r.targetEmployeeId,
    targetComponent: r.targetComponent,
    checkedComponents: safeJsonParse(r.checkedComponentsJson, []),
    passedCount: Number(r.passedCount || 0),
    warningCount: Number(r.warningCount || 0),
    failedCount: Number(r.failedCount || 0),
    recoveryCount: Number(r.recoveryCount || 0),
    outboundRequestsCount: Number(r.outboundRequestsCount || 0),
    durationMs: Number(r.durationMs || 0),
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    summary: safeJsonParse(r.summaryJson, {}),
    recoveryActions: actions,
  });
}

export function cleanupDiagnosticHistory(db) {
  const settings = getDiagnosticSettings(db);
  const cutoffIso = new Date(Date.now() - settings.historyRetentionDays * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  let prunedRuns = 0;
  let prunedActions = 0;
  try {
    if (dbHasTable(db, 'diagnostic_runs')) {
      const r = db.run("DELETE FROM diagnostic_runs WHERE started_at < ? AND run_kind NOT IN ('pre_update', 'post_update')", cutoffIso);
      prunedRuns = Number(r?.changes || 0);
    }
    if (dbHasTable(db, 'diagnostic_recovery_actions')) {
      const a = db.run('DELETE FROM diagnostic_recovery_actions WHERE created_at < ?', cutoffIso);
      prunedActions = Number(a?.changes || 0);
    }
  } catch { /* non-fatal */ }
  return { prunedRuns, prunedActions, retentionDays: settings.historyRetentionDays };
}
