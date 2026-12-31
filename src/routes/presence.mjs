import { readMaintenance } from '../../lib/maintenance.mjs';
import { utcNowSql } from '../db/db.mjs';
import { HttpError, rejectUnknownFields, str } from '../core/validation.mjs';

export const PRESENCE_STATUS = Object.freeze({
  ONLINE: 'online',
  AWAY: 'away',
  OFFLINE: 'offline',
  NEVER_LOGGED_IN: 'never_logged_in',
});

export const PRESENCE_VISIBILITY_MODES = Object.freeze([
  'all_authenticated',
  'admins_and_managers',
  'admins_only',
]);

export const DEFAULT_PRESENCE_SETTINGS = Object.freeze({
  enabled: true,
  heartbeatIntervalSeconds: 60,
  awayTimeoutSeconds: 300,      // 5 minutes of inactivity
  offlineTimeoutSeconds: 180,   // 3 minutes without a heartbeat
  dashboardRefreshSeconds: 30,
  historyRetentionDays: 30,
  visibilityMode: 'all_authenticated',
  updatedBy: null,
  updatedAt: null,
});

export const PRESENCE_LIMIT_BOUNDS = Object.freeze({
  heartbeatIntervalSeconds: { min: 15, max: 300 },
  awayTimeoutSeconds: { min: 60, max: 3600 },
  offlineTimeoutSeconds: { min: 45, max: 1800 },
  dashboardRefreshSeconds: { min: 10, max: 300 },
  historyRetentionDays: { min: 1, max: 365 },
});

const AUTH_WRITE_THROTTLE_MS = 20_000;
const HEARTBEAT_RATE_WINDOW_MS = 60_000;
const HEARTBEAT_RATE_MAX_PER_MIN = 8;

const settingsCache = { db: null, value: null, loadedAt: 0 };
const authTouchThrottle = new Map(); // sessionId -> lastWriteMs
const heartbeatRateMap = new Map();  // sessionId -> timestamps[]
const runtimeStats = {
  heartbeatsReceived: 0,
  heartbeatsRateLimited: 0,
  authWritesThrottled: 0,
  dbWritesPerformed: 0,
  lastCleanupAt: null,
};

export function resetPresenceRuntimeForTests() {
  settingsCache.db = null;
  settingsCache.value = null;
  settingsCache.loadedAt = 0;
  authTouchThrottle.clear();
  heartbeatRateMap.clear();
  runtimeStats.heartbeatsReceived = 0;
  runtimeStats.heartbeatsRateLimited = 0;
  runtimeStats.authWritesThrottled = 0;
  runtimeStats.dbWritesPerformed = 0;
  runtimeStats.lastCleanupAt = null;
}

export function getPresenceRuntimeStats() {
  return { ...runtimeStats };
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

function clampInt(raw, bounds, fallback) {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(bounds.min, Math.min(bounds.max, n));
}

function toBool(v, fallback) {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function sanitizeDeviceLabel(userAgent = '', clientType = 'web') {
  const ua = String(userAgent || '');
  const ct = ['web', 'pwa', 'mobile'].includes(String(clientType)) ? String(clientType) : 'web';
  let os = 'Desktop';
  if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/android/i.test(ua)) os = 'Android';
  else if (/mac os x|macintosh/i.test(ua)) os = 'macOS';
  else if (/windows/i.test(ua)) os = 'Windows';
  else if (/linux/i.test(ua)) os = 'Linux';

  let br = ct === 'mobile' ? 'Mobile App' : (ct === 'pwa' ? 'PWA' : 'Browser');
  if (/edg\//i.test(ua)) br = 'Edge';
  else if (/opr\/|opera/i.test(ua)) br = 'Opera';
  else if (/firefox\//i.test(ua)) br = 'Firefox';
  else if (/chrome\/|crios\//i.test(ua)) br = 'Chrome';
  else if (/safari\//i.test(ua)) br = 'Safari';

  return `${os} · ${br}`.slice(0, 64);
}

function upsertSql(db, mysqlSql, sqliteSql, ...params) {
  return db.run(db.engine === 'mysql' ? mysqlSql : sqliteSql, ...params);
}

/* ==================== Settings & Caching ==================== */
export function bindPresenceDb(db) {
  settingsCache.db = db || null;
  settingsCache.value = null;
  settingsCache.loadedAt = 0;
  if (db) {
    try { getPresenceSettings(db, { fresh: true }); } catch { /* pre-022 schema */ }
  }
}

export function getPresenceSettings(db, { fresh = false, maxAgeMs = 15_000 } = {}) {
  const now = Date.now();
  if (!fresh && settingsCache.value && settingsCache.db === db && (now - settingsCache.loadedAt) < maxAgeMs) {
    return settingsCache.value;
  }
  const base = { ...DEFAULT_PRESENCE_SETTINGS };
  if (!db || db.isSetupMemory) return base;
  try {
    const row = db.get('SELECT * FROM presence_settings WHERE id = 1');
    if (row) {
      const vis = PRESENCE_VISIBILITY_MODES.includes(String(row.visibility_mode || ''))
        ? String(row.visibility_mode)
        : base.visibilityMode;
      const parsed = {
        enabled: Boolean(Number(row.enabled ?? 1)),
        heartbeatIntervalSeconds: clampInt(row.heartbeat_interval_seconds, PRESENCE_LIMIT_BOUNDS.heartbeatIntervalSeconds, base.heartbeatIntervalSeconds),
        awayTimeoutSeconds: clampInt(row.away_timeout_seconds, PRESENCE_LIMIT_BOUNDS.awayTimeoutSeconds, base.awayTimeoutSeconds),
        offlineTimeoutSeconds: clampInt(row.offline_timeout_seconds, PRESENCE_LIMIT_BOUNDS.offlineTimeoutSeconds, base.offlineTimeoutSeconds),
        dashboardRefreshSeconds: clampInt(row.dashboard_refresh_seconds, PRESENCE_LIMIT_BOUNDS.dashboardRefreshSeconds, base.dashboardRefreshSeconds),
        historyRetentionDays: clampInt(row.history_retention_days, PRESENCE_LIMIT_BOUNDS.historyRetentionDays, base.historyRetentionDays),
        visibilityMode: vis,
        updatedBy: row.updated_by ? Number(row.updated_by) : null,
        updatedAt: row.updated_at || null,
      };
      settingsCache.db = db;
      settingsCache.value = parsed;
      settingsCache.loadedAt = now;
      return parsed;
    }
  } catch { /* pre-022 schema */ }
  settingsCache.db = db;
  settingsCache.value = base;
  settingsCache.loadedAt = now;
  return base;
}

export function getClientPresencePolicy(db) {
  const s = getPresenceSettings(db, { maxAgeMs: 15_000 });
  return {
    enabled: s.enabled,
    heartbeatIntervalSeconds: s.heartbeatIntervalSeconds,
    awayTimeoutSeconds: s.awayTimeoutSeconds,
    offlineTimeoutSeconds: s.offlineTimeoutSeconds,
    dashboardRefreshSeconds: s.dashboardRefreshSeconds,
    visibilityMode: s.visibilityMode,
  };
}

export function savePresenceSettings(db, patch = {}, actorUserId = null) {
  const cur = getPresenceSettings(db, { fresh: true });
  const vis = patch.visibilityMode !== undefined
    ? (PRESENCE_VISIBILITY_MODES.includes(String(patch.visibilityMode)) ? String(patch.visibilityMode) : cur.visibilityMode)
    : cur.visibilityMode;
  const next = {
    enabled: toBool(patch.enabled, cur.enabled),
    heartbeatIntervalSeconds: patch.heartbeatIntervalSeconds !== undefined
      ? clampInt(patch.heartbeatIntervalSeconds, PRESENCE_LIMIT_BOUNDS.heartbeatIntervalSeconds, cur.heartbeatIntervalSeconds)
      : cur.heartbeatIntervalSeconds,
    awayTimeoutSeconds: patch.awayTimeoutSeconds !== undefined
      ? clampInt(patch.awayTimeoutSeconds, PRESENCE_LIMIT_BOUNDS.awayTimeoutSeconds, cur.awayTimeoutSeconds)
      : cur.awayTimeoutSeconds,
    offlineTimeoutSeconds: patch.offlineTimeoutSeconds !== undefined
      ? clampInt(patch.offlineTimeoutSeconds, PRESENCE_LIMIT_BOUNDS.offlineTimeoutSeconds, cur.offlineTimeoutSeconds)
      : cur.offlineTimeoutSeconds,
    dashboardRefreshSeconds: patch.dashboardRefreshSeconds !== undefined
      ? clampInt(patch.dashboardRefreshSeconds, PRESENCE_LIMIT_BOUNDS.dashboardRefreshSeconds, cur.dashboardRefreshSeconds)
      : cur.dashboardRefreshSeconds,
    historyRetentionDays: patch.historyRetentionDays !== undefined
      ? clampInt(patch.historyRetentionDays, PRESENCE_LIMIT_BOUNDS.historyRetentionDays, cur.historyRetentionDays)
      : cur.historyRetentionDays,
    visibilityMode: vis,
  };
  if (dbHasTable(db, 'presence_settings')) {
    const nowSql = utcNowSql();
    db.run(db.engine === 'mysql' ? 'INSERT IGNORE INTO presence_settings (id) VALUES (1)' : 'INSERT OR IGNORE INTO presence_settings (id) VALUES (1)');
    db.run(
      `UPDATE presence_settings
       SET enabled = ?, heartbeat_interval_seconds = ?, away_timeout_seconds = ?,
           offline_timeout_seconds = ?, dashboard_refresh_seconds = ?,
           history_retention_days = ?, visibility_mode = ?, updated_by = ?, updated_at = ?
       WHERE id = 1`,
      next.enabled ? 1 : 0,
      next.heartbeatIntervalSeconds,
      next.awayTimeoutSeconds,
      next.offlineTimeoutSeconds,
      next.dashboardRefreshSeconds,
      next.historyRetentionDays,
      next.visibilityMode,
      actorUserId || null,
      nowSql
    );
  }
  return getPresenceSettings(db, { fresh: true });
}

/* ==================== Visibility & Privacy Guards ==================== */
export function canViewPresenceStatus(viewer, settings) {
  if (!viewer) return false;
  const role = String(viewer.access || '');
  if (role === 'super_admin' || role === 'admin') return true;
  const mode = settings?.visibilityMode || 'all_authenticated';
  if (mode === 'admins_only') return false;
  if (mode === 'admins_and_managers') return role === 'manager' || role === 'hr';
  return true;
}

export function canViewPresenceSessionDetails(viewer, targetUserId = null) {
  if (!viewer) return false;
  const role = String(viewer.access || '');
  if (role === 'super_admin' || role === 'admin') return true;
  if (targetUserId && Number(viewer.id) === Number(targetUserId)) return true;
  return false;
}

/* ==================== Platform Work-Time Accrual (Super Admin Only) ==================== */
const WORK_TIME_TZ = 'Asia/Yerevan';

export function toYerevanDateStr(ms = Date.now()) {
  const d = new Date(Number(ms) || Date.now());
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: WORK_TIME_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function shiftYerevanDate(dateStr, deltaDays) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

/**
 * Accrues bounded elapsed time since the user's previous heartbeat into employee_work_time_daily.
 * - Multi-tab / multi-device heartbeats only advance once (prevRow.last_heartbeat_at is per-user).
 * - Gaps exceeding offlineTimeoutSeconds are never added (prevents overnight sleep inflation).
 */
export function accrueWorkTimeDelta(db, { userId, nowMs = Date.now(), isAway = false, isNewLogin = false, prevRow = null }) {
  if (!db || db.isSetupMemory || !userId) return 0;
  const uid = Number(userId);
  const workDate = toYerevanDateStr(nowMs);
  const nowSql = utcNowSql();
  try {
    const prev = prevRow || db.get(
      'SELECT last_heartbeat_at, last_activity_at, disconnected_at FROM employee_presence WHERE user_id = ?',
      uid
    );
    const settings = getPresenceSettings(db);
    const maxDeltaSec = Math.max(60, Number(settings.offlineTimeoutSeconds || 180));
    const prevHb = Number(prev?.last_heartbeat_at || 0);
    const wasConnected = prevHb > 0 && !prev?.disconnected_at && nowMs > prevHb;
    const rawDeltaSec = wasConnected ? Math.floor((nowMs - prevHb) / 1000) : 0;

    if (rawDeltaSec > 0 && rawDeltaSec <= maxDeltaSec) {
      const activeAdd = isAway ? 0 : rawDeltaSec;
      const idleAdd = isAway ? rawDeltaSec : 0;
      const sessionAdd = isNewLogin ? 1 : 0;
      upsertSql(
        db,
        `INSERT INTO employee_work_time_daily (user_id, work_date, active_seconds, idle_seconds, total_seconds, sessions_count, first_seen_at, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           active_seconds = active_seconds + VALUES(active_seconds),
           idle_seconds = idle_seconds + VALUES(idle_seconds),
           total_seconds = total_seconds + VALUES(total_seconds),
           sessions_count = sessions_count + VALUES(sessions_count),
           first_seen_at = LEAST(COALESCE(first_seen_at, VALUES(first_seen_at)), VALUES(first_seen_at)),
           last_seen_at = GREATEST(COALESCE(last_seen_at, 0), VALUES(last_seen_at)),
           updated_at = VALUES(updated_at)`,
        `INSERT INTO employee_work_time_daily (user_id, work_date, active_seconds, idle_seconds, total_seconds, sessions_count, first_seen_at, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, work_date) DO UPDATE SET
           active_seconds = active_seconds + excluded.active_seconds,
           idle_seconds = idle_seconds + excluded.idle_seconds,
           total_seconds = total_seconds + excluded.total_seconds,
           sessions_count = sessions_count + excluded.sessions_count,
           first_seen_at = MIN(COALESCE(first_seen_at, excluded.first_seen_at), excluded.first_seen_at),
           last_seen_at = MAX(COALESCE(last_seen_at, 0), excluded.last_seen_at),
           updated_at = excluded.updated_at`,
        uid, workDate, activeAdd, idleAdd, rawDeltaSec, sessionAdd, nowMs, nowMs, nowSql
      );
      return rawDeltaSec;
    }

    if (isNewLogin || !wasConnected || rawDeltaSec > maxDeltaSec) {
      const sessionAdd = (isNewLogin || rawDeltaSec > maxDeltaSec || !wasConnected) ? 1 : 0;
      upsertSql(
        db,
        `INSERT INTO employee_work_time_daily (user_id, work_date, active_seconds, idle_seconds, total_seconds, sessions_count, first_seen_at, last_seen_at, updated_at)
         VALUES (?, ?, 0, 0, 0, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           sessions_count = sessions_count + VALUES(sessions_count),
           first_seen_at = LEAST(COALESCE(first_seen_at, VALUES(first_seen_at)), VALUES(first_seen_at)),
           last_seen_at = GREATEST(COALESCE(last_seen_at, 0), VALUES(last_seen_at)),
           updated_at = VALUES(updated_at)`,
        `INSERT INTO employee_work_time_daily (user_id, work_date, active_seconds, idle_seconds, total_seconds, sessions_count, first_seen_at, last_seen_at, updated_at)
         VALUES (?, ?, 0, 0, 0, ?, ?, ?, ?)
         ON CONFLICT(user_id, work_date) DO UPDATE SET
           sessions_count = sessions_count + excluded.sessions_count,
           first_seen_at = MIN(COALESCE(first_seen_at, excluded.first_seen_at), excluded.first_seen_at),
           last_seen_at = MAX(COALESCE(last_seen_at, 0), excluded.last_seen_at),
           updated_at = excluded.updated_at`,
        uid, workDate, sessionAdd, nowMs, nowMs, nowSql
      );
    }
    return 0;
  } catch {
    return 0; // non-fatal on pre-025 schema
  }
}

/* ==================== Lightweight Session & Heartbeat Writes ==================== */
export function recordPresenceLogin(db, { userId, sessionId, clientType = 'web', userAgent = '', nowMs = Date.now() }) {
  if (!db || db.isSetupMemory || !userId || !sessionId) return;
  const uid = Number(userId);
  const nowSql = utcNowSql();
  const deviceLabel = sanitizeDeviceLabel(userAgent, clientType);
  const ct = ['web', 'pwa', 'mobile'].includes(String(clientType)) ? String(clientType) : 'web';
  try {
    const prevEmp = db.get('SELECT last_heartbeat_at, last_activity_at, disconnected_at FROM employee_presence WHERE user_id = ?', uid);
    accrueWorkTimeDelta(db, { userId: uid, nowMs, isAway: false, isNewLogin: true, prevRow: prevEmp });
    upsertSql(
      db,
      `INSERT INTO employee_presence (user_id, last_login_at, last_heartbeat_at, last_activity_at, last_online_at, disconnected_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)
       ON DUPLICATE KEY UPDATE
         last_login_at = VALUES(last_login_at),
         last_heartbeat_at = VALUES(last_heartbeat_at),
         last_activity_at = VALUES(last_activity_at),
         last_online_at = VALUES(last_online_at),
         disconnected_at = NULL,
         updated_at = VALUES(updated_at)`,
      `INSERT INTO employee_presence (user_id, last_login_at, last_heartbeat_at, last_activity_at, last_online_at, disconnected_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         last_login_at = excluded.last_login_at,
         last_heartbeat_at = excluded.last_heartbeat_at,
         last_activity_at = excluded.last_activity_at,
         last_online_at = excluded.last_online_at,
         disconnected_at = NULL,
         updated_at = excluded.updated_at`,
      uid, nowMs, nowMs, nowMs, nowMs, nowSql
    );
    upsertSql(
      db,
      `INSERT INTO employee_presence_sessions (session_id, user_id, client_type, device_label, started_at, last_heartbeat_at, last_activity_at, is_away, ended_at, end_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, '')
       ON DUPLICATE KEY UPDATE
         last_heartbeat_at = VALUES(last_heartbeat_at),
         last_activity_at = VALUES(last_activity_at),
         is_away = 0,
         ended_at = NULL,
         end_reason = ''`,
      `INSERT INTO employee_presence_sessions (session_id, user_id, client_type, device_label, started_at, last_heartbeat_at, last_activity_at, is_away, ended_at, end_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, '')
       ON CONFLICT(session_id) DO UPDATE SET
         last_heartbeat_at = excluded.last_heartbeat_at,
         last_activity_at = excluded.last_activity_at,
         is_away = 0,
         ended_at = NULL,
         end_reason = ''`,
      String(sessionId), uid, ct, deviceLabel, nowMs, nowMs, nowMs
    );
    authTouchThrottle.set(String(sessionId), nowMs);
    runtimeStats.dbWritesPerformed++;
  } catch { /* non-fatal on pre-022 schema */ }
}

/**
 * Reuses existing authenticated API requests to refresh presence with write throttling (>= 20s)
 * so high request frequency never causes database write amplification.
 */
export function touchPresenceFromAuth(db, { userId, sessionId, clientType = 'web', userAgent = '', isInteractive = true, nowMs = Date.now() }) {
  if (!db || db.isSetupMemory || !userId || !sessionId) return false;
  const settings = getPresenceSettings(db);
  if (!settings.enabled) return false;

  const sid = String(sessionId);
  const prevWrite = authTouchThrottle.get(sid) || 0;
  if (nowMs - prevWrite < AUTH_WRITE_THROTTLE_MS) {
    runtimeStats.authWritesThrottled++;
    return false;
  }
  if (authTouchThrottle.size > 4000) authTouchThrottle.clear();
  authTouchThrottle.set(sid, nowMs);

  const uid = Number(userId);
  const nowSql = utcNowSql();
  const deviceLabel = sanitizeDeviceLabel(userAgent, clientType);
  const ct = ['web', 'pwa', 'mobile'].includes(String(clientType)) ? String(clientType) : 'web';
  try {
    const prevEmp = db.get('SELECT last_heartbeat_at, last_activity_at, disconnected_at FROM employee_presence WHERE user_id = ?', uid);
    accrueWorkTimeDelta(db, { userId: uid, nowMs, isAway: !isInteractive, isNewLogin: false, prevRow: prevEmp });
    if (isInteractive) {
      upsertSql(
        db,
        `INSERT INTO employee_presence (user_id, last_login_at, last_heartbeat_at, last_activity_at, last_online_at, disconnected_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)
         ON DUPLICATE KEY UPDATE
           last_login_at = COALESCE(last_login_at, VALUES(last_login_at)),
           last_heartbeat_at = GREATEST(COALESCE(last_heartbeat_at, 0), VALUES(last_heartbeat_at)),
           last_activity_at = GREATEST(COALESCE(last_activity_at, 0), VALUES(last_activity_at)),
           last_online_at = GREATEST(COALESCE(last_online_at, 0), VALUES(last_online_at)),
           disconnected_at = NULL,
           updated_at = VALUES(updated_at)`,
        `INSERT INTO employee_presence (user_id, last_login_at, last_heartbeat_at, last_activity_at, last_online_at, disconnected_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           last_login_at = COALESCE(last_login_at, excluded.last_login_at),
           last_heartbeat_at = MAX(COALESCE(last_heartbeat_at, 0), excluded.last_heartbeat_at),
           last_activity_at = MAX(COALESCE(last_activity_at, 0), excluded.last_activity_at),
           last_online_at = MAX(COALESCE(last_online_at, 0), excluded.last_online_at),
           disconnected_at = NULL,
           updated_at = excluded.updated_at`,
        uid, nowMs, nowMs, nowMs, nowMs, nowSql
      );
      upsertSql(
        db,
        `INSERT INTO employee_presence_sessions (session_id, user_id, client_type, device_label, started_at, last_heartbeat_at, last_activity_at, is_away, ended_at, end_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, '')
         ON DUPLICATE KEY UPDATE
           last_heartbeat_at = VALUES(last_heartbeat_at),
           last_activity_at = VALUES(last_activity_at),
           is_away = 0,
           ended_at = NULL,
           end_reason = ''`,
        `INSERT INTO employee_presence_sessions (session_id, user_id, client_type, device_label, started_at, last_heartbeat_at, last_activity_at, is_away, ended_at, end_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, '')
         ON CONFLICT(session_id) DO UPDATE SET
           last_heartbeat_at = excluded.last_heartbeat_at,
           last_activity_at = excluded.last_activity_at,
           is_away = 0,
           ended_at = NULL,
           end_reason = ''`,
        sid, uid, ct, deviceLabel, nowMs, nowMs, nowMs
      );
    } else {
      // Passive request only updates heartbeat without resetting inactivity timer
      db.run(
        'UPDATE employee_presence_sessions SET last_heartbeat_at = ? WHERE session_id = ? AND ended_at IS NULL',
        nowMs, sid
      );
      db.run(
        'UPDATE employee_presence SET last_heartbeat_at = ?, updated_at = ? WHERE user_id = ?',
        nowMs, nowSql, uid
      );
    }
    runtimeStats.dbWritesPerformed++;
    return true;
  } catch {
    return false;
  }
}

function checkHeartbeatRateLimit(sessionId, nowMs) {
  const sid = String(sessionId);
  if (heartbeatRateMap.size > 5000) heartbeatRateMap.clear();
  const arr = heartbeatRateMap.get(sid) || [];
  const cutoff = nowMs - HEARTBEAT_RATE_WINDOW_MS;
  while (arr.length && arr[0] < cutoff) arr.shift();
  if (arr.length >= HEARTBEAT_RATE_MAX_PER_MIN) {
    heartbeatRateMap.set(sid, arr);
    runtimeStats.heartbeatsRateLimited++;
    return false;
  }
  arr.push(nowMs);
  heartbeatRateMap.set(sid, arr);
  return true;
}

export function recordPresenceHeartbeat(db, {
  userId,
  sessionId,
  active = true,
  hidden = false,
  idleSeconds = 0,
  clientType = 'web',
  userAgent = '',
  nowMs = Date.now(),
}) {
  runtimeStats.heartbeatsReceived++;
  const settings = getPresenceSettings(db);
  if (!settings.enabled) {
    return { ok: true, enabled: false, status: PRESENCE_STATUS.OFFLINE, policy: getClientPresencePolicy(db) };
  }
  if (!checkHeartbeatRateLimit(sessionId, nowMs)) {
    throw new HttpError(429, 'Слишком частые запросы присутствия', 'PRESENCE_RATE_LIMITED');
  }

  const uid = Number(userId);
  const sid = String(sessionId);
  const clampedIdleSec = Math.max(0, Math.min(86_400, Math.floor(Number(idleSeconds) || 0)));
  // Server-side authoritative timestamp calculation (never trusts future/skewed client clocks)
  const inferredActivityMs = active && !hidden
    ? nowMs - (clampedIdleSec * 1000)
    : nowMs - Math.max(clampedIdleSec, settings.awayTimeoutSeconds + 1) * 1000;
  const isAway = Boolean(hidden || !active || (clampedIdleSec >= settings.awayTimeoutSeconds));
  const nowSql = utcNowSql();
  const deviceLabel = sanitizeDeviceLabel(userAgent, clientType);
  const ct = ['web', 'pwa', 'mobile'].includes(String(clientType)) ? String(clientType) : 'web';

  try {
    const existingSess = db.get('SELECT started_at, last_activity_at FROM employee_presence_sessions WHERE session_id = ?', sid);
    const effectiveActMs = active && !hidden
      ? Math.max(Number(existingSess?.last_activity_at || 0), inferredActivityMs)
      : (existingSess?.last_activity_at ? Math.min(Number(existingSess.last_activity_at), nowMs - clampedIdleSec * 1000) : inferredActivityMs);

    upsertSql(
      db,
      `INSERT INTO employee_presence_sessions (session_id, user_id, client_type, device_label, started_at, last_heartbeat_at, last_activity_at, is_away, ended_at, end_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '')
       ON DUPLICATE KEY UPDATE
         client_type = VALUES(client_type),
         device_label = VALUES(device_label),
         last_heartbeat_at = VALUES(last_heartbeat_at),
         last_activity_at = VALUES(last_activity_at),
         is_away = VALUES(is_away),
         ended_at = NULL,
         end_reason = ''`,
      `INSERT INTO employee_presence_sessions (session_id, user_id, client_type, device_label, started_at, last_heartbeat_at, last_activity_at, is_away, ended_at, end_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '')
       ON CONFLICT(session_id) DO UPDATE SET
         client_type = excluded.client_type,
         device_label = excluded.device_label,
         last_heartbeat_at = excluded.last_heartbeat_at,
         last_activity_at = excluded.last_activity_at,
         is_away = excluded.is_away,
         ended_at = NULL,
         end_reason = ''`,
      sid, uid, ct, deviceLabel, Number(existingSess?.started_at || nowMs), nowMs, effectiveActMs, isAway ? 1 : 0
    );

    const existingEmp = db.get('SELECT last_login_at, last_heartbeat_at, last_activity_at, last_online_at, disconnected_at FROM employee_presence WHERE user_id = ?', uid);
    accrueWorkTimeDelta(db, { userId: uid, nowMs, isAway, isNewLogin: false, prevRow: existingEmp });
    const nextEmpAct = active && !hidden
      ? Math.max(Number(existingEmp?.last_activity_at || 0), effectiveActMs)
      : (Number(existingEmp?.last_activity_at || 0) || effectiveActMs);
    const nextLastOnline = !isAway ? nowMs : (Number(existingEmp?.last_online_at || 0) || null);

    upsertSql(
      db,
      `INSERT INTO employee_presence (user_id, last_login_at, last_heartbeat_at, last_activity_at, last_online_at, disconnected_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)
       ON DUPLICATE KEY UPDATE
         last_login_at = COALESCE(last_login_at, VALUES(last_login_at)),
         last_heartbeat_at = VALUES(last_heartbeat_at),
         last_activity_at = VALUES(last_activity_at),
         last_online_at = COALESCE(VALUES(last_online_at), last_online_at),
         disconnected_at = NULL,
         updated_at = VALUES(updated_at)`,
      `INSERT INTO employee_presence (user_id, last_login_at, last_heartbeat_at, last_activity_at, last_online_at, disconnected_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         last_login_at = COALESCE(last_login_at, excluded.last_login_at),
         last_heartbeat_at = excluded.last_heartbeat_at,
         last_activity_at = excluded.last_activity_at,
         last_online_at = COALESCE(excluded.last_online_at, last_online_at),
         disconnected_at = NULL,
         updated_at = excluded.updated_at`,
      uid, Number(existingEmp?.last_login_at || nowMs), nowMs, nextEmpAct, nextLastOnline, nowSql
    );
    authTouchThrottle.set(sid, nowMs);
    runtimeStats.dbWritesPerformed++;
  } catch { /* non-fatal on pre-022 schema */ }

  return {
    ok: true,
    enabled: true,
    status: isAway ? PRESENCE_STATUS.AWAY : PRESENCE_STATUS.ONLINE,
    serverTime: new Date(nowMs).toISOString(),
    policy: getClientPresencePolicy(db),
  };
}

export function markPresenceSessionEnded(db, { sessionId = null, userId = null, reason = 'logout', nowMs = Date.now() }) {
  if (!db || db.isSetupMemory) return;
  const nowSql = utcNowSql();
  const cleanReason = String(reason || 'logout').slice(0, 40);
  try {
    if (sessionId) {
      db.run(
        'UPDATE employee_presence_sessions SET ended_at = ?, end_reason = ? WHERE session_id = ? AND ended_at IS NULL',
        nowMs, cleanReason, String(sessionId)
      );
      authTouchThrottle.delete(String(sessionId));
    } else if (userId) {
      db.run(
        'UPDATE employee_presence_sessions SET ended_at = ?, end_reason = ? WHERE user_id = ? AND ended_at IS NULL',
        nowMs, cleanReason, Number(userId)
      );
    }
    const targetUid = userId ? Number(userId) : (sessionId ? Number(db.get('SELECT user_id FROM employee_presence_sessions WHERE session_id = ?', String(sessionId))?.user_id || 0) : 0);
    if (targetUid > 0) {
      const settings = getPresenceSettings(db);
      const cutoff = nowMs - settings.offlineTimeoutSeconds * 1000;
      const stillActive = Number(db.get(
        'SELECT COUNT(*) AS n FROM employee_presence_sessions WHERE user_id = ? AND ended_at IS NULL AND last_heartbeat_at >= ?',
        targetUid, cutoff
      )?.n || 0);
      if (stillActive === 0) {
        const prevEmp = db.get('SELECT last_heartbeat_at, last_activity_at, disconnected_at FROM employee_presence WHERE user_id = ?', targetUid);
        accrueWorkTimeDelta(db, { userId: targetUid, nowMs, isAway: false, isNewLogin: false, prevRow: prevEmp });
        upsertSql(
          db,
          `INSERT INTO employee_presence (user_id, disconnected_at, updated_at)
           VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE disconnected_at = VALUES(disconnected_at), updated_at = VALUES(updated_at)`,
          `INSERT INTO employee_presence (user_id, disconnected_at, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET disconnected_at = excluded.disconnected_at, updated_at = excluded.updated_at`,
          targetUid, nowMs, nowSql
        );
      }
    }
    runtimeStats.dbWritesPerformed++;
  } catch { /* non-fatal on pre-022 */ }
}

/* ==================== Authoritative Read & Summary Computation ==================== */
function isoOrNull(ms) {
  const n = Number(ms || 0);
  return n > 0 ? new Date(n).toISOString() : null;
}

/**
 * Computes consistent 4-state presence (`online`, `away`, `offline`, `never_logged_in`)
 * across all Passenger workers for a list of user IDs in O(1) batched queries (zero N+1, zero Nextcloud calls).
 */
export function computePresenceMapForUsers(db, userIds = [], { nowMs = Date.now(), includeSessions = false, settings = null } = {}) {
  const map = new Map();
  const effSettings = settings || getPresenceSettings(db);
  const offlineMs = effSettings.offlineTimeoutSeconds * 1000;
  const awayMs = effSettings.awayTimeoutSeconds * 1000;
  const cleanIds = [...new Set(userIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];

  const emptyEntry = () => ({
    presenceStatus: PRESENCE_STATUS.NEVER_LOGGED_IN,
    onlineStatus: PRESENCE_STATUS.OFFLINE, // backward-compatible ('online' | 'away' | 'offline')
    lastLoginAt: null,
    lastActivityAt: null,
    lastOnlineAt: null,
    lastSeenAt: null,
    currentSessionDurationSec: 0,
    activeSessionsCount: 0,
    disconnectedAt: null,
    ...(includeSessions ? { sessions: [] } : {}),
  });

  if (!cleanIds.length || !db || db.isSetupMemory) return map;
  for (const id of cleanIds) map.set(id, emptyEntry());

  const empRowsByUid = new Map();
  const activeSessByUid = new Map();
  const authSessFallbackByUid = new Map();

  try {
    const uidPh = cleanIds.map(() => '?').join(',');
    if (dbHasTable(db, 'employee_presence')) {
      for (const r of db.all(
        `SELECT user_id, last_login_at, last_heartbeat_at, last_activity_at, last_online_at, disconnected_at FROM employee_presence WHERE user_id IN (${uidPh})`,
        ...cleanIds
      )) {
        empRowsByUid.set(Number(r.user_id), r);
      }
    }
    if (dbHasTable(db, 'employee_presence_sessions')) {
      const cutoff = nowMs - offlineMs;
      for (const s of db.all(
        `SELECT session_id, user_id, client_type, device_label, started_at, last_heartbeat_at, last_activity_at, is_away
         FROM employee_presence_sessions
         WHERE user_id IN (${uidPh}) AND ended_at IS NULL AND last_heartbeat_at >= ?
         ORDER BY last_heartbeat_at DESC`,
        ...cleanIds, cutoff
      )) {
        const uid = Number(s.user_id);
        if (!activeSessByUid.has(uid)) activeSessByUid.set(uid, []);
        activeSessByUid.get(uid).push(s);
      }
    }
  } catch { /* fallback below */ }

  // Seamless compatibility with existing sessions table (pre-upgrade or non-heartbeat sessions)
  try {
    const uidPh = cleanIds.map(() => '?').join(',');
    for (const s of db.all(
      `SELECT user_id AS userId,
              MAX(created_at) AS maxCreatedAt,
              MAX(last_used_at) AS maxLastUsedAt,
              MAX(CASE WHEN revoked_at IS NULL AND expires_at > ? THEN last_used_at ELSE 0 END) AS activeLastUsedAt,
              MIN(CASE WHEN revoked_at IS NULL AND expires_at > ? AND last_used_at >= ? THEN created_at ELSE NULL END) AS activeStartedAt,
              SUM(CASE WHEN revoked_at IS NULL AND expires_at > ? AND last_used_at >= ? THEN 1 ELSE 0 END) AS activeCount,
              MAX(revoked_at) AS maxRevokedAt
       FROM sessions
       WHERE user_id IN (${uidPh})
       GROUP BY user_id`,
      nowMs, nowMs, nowMs - offlineMs, nowMs, nowMs - offlineMs, ...cleanIds
    )) {
      authSessFallbackByUid.set(Number(s.userId), s);
    }
  } catch { /* sessions missing in partial mock */ }

  for (const uid of cleanIds) {
    const ep = empRowsByUid.get(uid) || null;
    const pSessions = activeSessByUid.get(uid) || [];
    const authFb = authSessFallbackByUid.get(uid) || null;

    const lastLoginMs = Math.max(Number(ep?.last_login_at || 0), Number(authFb?.maxCreatedAt || 0));
    const lastHbMs = Math.max(
      Number(ep?.last_heartbeat_at || 0),
      ...pSessions.map(s => Number(s.last_heartbeat_at || 0)),
      Number(authFb?.maxLastUsedAt || 0)
    );
    const lastActMs = Math.max(
      Number(ep?.last_activity_at || 0),
      ...pSessions.map(s => Number(s.last_activity_at || 0)),
      Number(authFb?.maxLastUsedAt || 0)
    );
    const lastOnlineMs = Math.max(Number(ep?.last_online_at || 0), Number(authFb?.activeLastUsedAt || 0));

    // Determine live sessions: prefer employee_presence_sessions, fall back to active sessions table rows when untouched by heartbeat yet
    let activeCount = pSessions.length;
    let hasOnlineSession = false;
    let earliestStartMs = 0;

    if (pSessions.length > 0) {
      for (const s of pSessions) {
        const sAct = Number(s.last_activity_at || 0);
        const sAway = Boolean(Number(s.is_away)) || (nowMs - sAct > awayMs);
        if (!sAway) hasOnlineSession = true;
        const st = Number(s.started_at || 0);
        if (st > 0 && (!earliestStartMs || st < earliestStartMs)) earliestStartMs = st;
      }
    } else if (Number(authFb?.activeCount || 0) > 0 && Number(ep?.disconnected_at || 0) < Number(authFb?.activeLastUsedAt || 0)) {
      activeCount = Number(authFb.activeCount);
      const aLast = Number(authFb.activeLastUsedAt || 0);
      hasOnlineSession = (nowMs - aLast) <= awayMs;
      earliestStartMs = Number(authFb.activeStartedAt || aLast || 0);
    }

    let status = PRESENCE_STATUS.NEVER_LOGGED_IN;
    let disconnectedMs = Number(ep?.disconnected_at || 0);

    if (!effSettings.enabled) {
      status = (lastLoginMs > 0 || lastHbMs > 0) ? PRESENCE_STATUS.OFFLINE : PRESENCE_STATUS.NEVER_LOGGED_IN;
      activeCount = 0;
    } else if (activeCount > 0) {
      status = hasOnlineSession ? PRESENCE_STATUS.ONLINE : PRESENCE_STATUS.AWAY;
      disconnectedMs = 0;
    } else if (lastLoginMs > 0 || lastHbMs > 0) {
      status = PRESENCE_STATUS.OFFLINE;
      if (!disconnectedMs) {
        const revMs = Number(authFb?.maxRevokedAt || 0);
        if (revMs > 0 && revMs >= lastHbMs) {
          disconnectedMs = revMs;
        } else if (lastHbMs > 0) {
          disconnectedMs = Math.min(nowMs, lastHbMs + offlineMs);
        }
      }
    }

    const currentSessionDurationSec = (status === PRESENCE_STATUS.ONLINE || status === PRESENCE_STATUS.AWAY) && earliestStartMs > 0
      ? Math.max(0, Math.floor((nowMs - earliestStartMs) / 1000))
      : 0;

    const entry = {
      presenceStatus: status,
      onlineStatus: status === PRESENCE_STATUS.NEVER_LOGGED_IN ? PRESENCE_STATUS.OFFLINE : status,
      lastLoginAt: isoOrNull(lastLoginMs),
      lastActivityAt: isoOrNull(lastActMs),
      lastOnlineAt: isoOrNull(status === PRESENCE_STATUS.ONLINE ? nowMs : (lastOnlineMs || lastActMs)),
      lastSeenAt: isoOrNull(lastHbMs || lastActMs || lastLoginMs),
      currentSessionDurationSec,
      activeSessionsCount: activeCount,
      disconnectedAt: status === PRESENCE_STATUS.OFFLINE ? isoOrNull(disconnectedMs) : null,
    };

    if (includeSessions) {
      entry.sessions = pSessions.map(s => {
        const sAct = Number(s.last_activity_at || 0);
        const sAway = Boolean(Number(s.is_away)) || (nowMs - sAct > awayMs);
        return {
          clientType: s.client_type || 'web',
          deviceLabel: s.device_label || 'Browser',
          startedAt: isoOrNull(s.started_at),
          lastHeartbeatAt: isoOrNull(s.last_heartbeat_at),
          lastActivityAt: isoOrNull(s.last_activity_at),
          durationSec: Math.max(0, Math.floor((nowMs - Number(s.started_at || nowMs)) / 1000)),
          status: sAway ? PRESENCE_STATUS.AWAY : PRESENCE_STATUS.ONLINE,
        };
      });
    }

    map.set(uid, entry);
  }

  return map;
}

export function buildPresenceSummary(db, { nowMs = Date.now(), settings = null, includeEmployees = false, includeSessions = false, filters = {} } = {}) {
  const effSettings = settings || getPresenceSettings(db);
  if (!db || db.isSetupMemory) {
    return {
      enabled: effSettings.enabled,
      total: 0,
      online: 0,
      away: 0,
      offline: 0,
      neverLoggedIn: 0,
      activeSessionsTotal: 0,
      updatedAt: new Date(nowMs).toISOString(),
      ...(includeEmployees ? { employees: [] } : {}),
    };
  }
  const users = db.all(
    `SELECT id, name, email, title, department, access, active,
            COALESCE(account_status, 'active') AS accountStatus
     FROM users
     WHERE deleted_at IS NULL AND COALESCE(account_status, 'active') <> 'deleted'
     ORDER BY active DESC, name ASC`
  );
  const pMap = computePresenceMapForUsers(db, users.map(u => u.id), { nowMs, includeSessions, settings: effSettings });
  let online = 0;
  let away = 0;
  let offline = 0;
  let neverLoggedIn = 0;
  let activeSessionsTotal = 0;
  const rows = [];

  for (const u of users) {
    const p = pMap.get(Number(u.id));
    if (p.presenceStatus === PRESENCE_STATUS.ONLINE) online++;
    else if (p.presenceStatus === PRESENCE_STATUS.AWAY) away++;
    else if (p.presenceStatus === PRESENCE_STATUS.OFFLINE) offline++;
    else neverLoggedIn++;
    activeSessionsTotal += Number(p.activeSessionsCount || 0);

    if (includeEmployees) {
      rows.push({
        id: Number(u.id),
        name: u.name || '',
        email: includeSessions ? (u.email || '') : undefined,
        title: u.title || '',
        department: u.department || '',
        role: u.access || 'employee',
        active: Boolean(Number(u.active)),
        accountStatus: u.accountStatus || 'active',
        ...p,
      });
    }
  }

  let filtered = rows;
  if (includeEmployees) {
    const st = String(filters.status || '').trim().toLowerCase();
    const q = String(filters.q || '').trim().toLowerCase();
    const dept = String(filters.department || '').trim().toLowerCase();
    const role = String(filters.role || '').trim().toLowerCase();
    if (st && Object.values(PRESENCE_STATUS).includes(st)) {
      filtered = filtered.filter(r => r.presenceStatus === st);
    }
    if (q) {
      filtered = filtered.filter(r =>
        r.name.toLowerCase().includes(q)
        || r.title.toLowerCase().includes(q)
        || r.department.toLowerCase().includes(q)
      );
    }
    if (dept) filtered = filtered.filter(r => r.department.toLowerCase() === dept);
    if (role) filtered = filtered.filter(r => r.role === role);
  }

  return {
    enabled: effSettings.enabled,
    total: users.length,
    online,
    away,
    offline,
    neverLoggedIn,
    activeSessionsTotal,
    updatedAt: new Date(nowMs).toISOString(),
    policy: getClientPresencePolicy(db),
    ...(includeEmployees ? { employees: filtered } : {}),
  };
}

export function cleanupExpiredPresence(db, { nowMs = Date.now() } = {}) {
  if (!db || db.isSetupMemory || !dbHasTable(db, 'employee_presence_sessions')) {
    return { expiredMarked: 0, prunedSessions: 0 };
  }
  const settings = getPresenceSettings(db);
  const offlineMs = settings.offlineTimeoutSeconds * 1000;
  const expiredCutoff = nowMs - offlineMs;
  const retentionCutoff = nowMs - settings.historyRetentionDays * 86_400_000;
  let expiredMarked = 0;
  let prunedSessions = 0;

  try {
    const stale = db.all(
      'SELECT session_id, user_id, last_heartbeat_at FROM employee_presence_sessions WHERE ended_at IS NULL AND last_heartbeat_at < ?',
      expiredCutoff
    );
    if (stale.length) {
      const nowSql = utcNowSql();
      for (const s of stale) {
        const discMs = Math.min(nowMs, Number(s.last_heartbeat_at || 0) + offlineMs);
        db.run(
          "UPDATE employee_presence_sessions SET ended_at = ?, end_reason = 'network_timeout' WHERE session_id = ? AND ended_at IS NULL",
          discMs, s.session_id
        );
        expiredMarked++;
        const stillLive = Number(db.get(
          'SELECT COUNT(*) AS n FROM employee_presence_sessions WHERE user_id = ? AND ended_at IS NULL AND last_heartbeat_at >= ?',
          Number(s.user_id), expiredCutoff
        )?.n || 0);
        if (stillLive === 0) {
          db.run(
            'UPDATE employee_presence SET disconnected_at = COALESCE(disconnected_at, ?), updated_at = ? WHERE user_id = ?',
            discMs, nowSql, Number(s.user_id)
          );
        }
      }
    }
    const pruned = db.run(
      'DELETE FROM employee_presence_sessions WHERE ended_at IS NOT NULL AND ended_at < ?',
      retentionCutoff
    );
    prunedSessions = Number(pruned?.changes || 0);
    runtimeStats.lastCleanupAt = new Date(nowMs).toISOString();
  } catch { /* non-fatal */ }

  return { expiredMarked, prunedSessions };
}

/* ==================== Super Admin Work-Time Report Builders ==================== */
function resolveWorkTimeRange({ period = 'today', dateFrom = '', dateTo = '' } = {}) {
  const today = toYerevanDateStr();
  const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
  let from = today;
  let to = today;
  let key = String(period || 'today');
  if (isDate(dateFrom) && isDate(dateTo)) {
    from = dateFrom <= dateTo ? dateFrom : dateTo;
    to = dateFrom <= dateTo ? dateTo : dateFrom;
    key = 'custom';
  } else if (key === '7d') {
    from = shiftYerevanDate(today, -6);
  } else if (key === '30d') {
    from = shiftYerevanDate(today, -29);
  } else if (key === 'month') {
    from = `${today.slice(0, 7)}-01`;
  } else {
    key = 'today';
  }
  const diffDays = Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
  if (diffDays > 366) {
    from = shiftYerevanDate(to, -365);
  }
  return { key, dateFrom: from, dateTo: to, timezone: WORK_TIME_TZ };
}

export function buildEmployeeWorkTimeReport(db, {
  period = 'today',
  dateFrom = '',
  dateTo = '',
  department = '',
  role = '',
  q = '',
  userId = null,
} = {}) {
  const range = resolveWorkTimeRange({ period, dateFrom, dateTo });
  const hasAvatars = dbHasTable(db, 'user_avatars');
  const hasDepts = dbHasTable(db, 'departments');
  const hasWorkTime = dbHasTable(db, 'employee_work_time_daily');
  const deptSelect = hasDepts
    ? "u.department_id AS departmentId, COALESCE(NULLIF(d.name, ''), u.department, '') AS department"
    : "NULL AS departmentId, '' AS department";
  const deptJoin = hasDepts ? 'LEFT JOIN departments d ON d.id = u.department_id' : '';
  const avatarSelect = hasAvatars ? 'COALESCE(ua.version, 0) AS avatarVersion' : '0 AS avatarVersion';
  const avatarJoin = hasAvatars ? 'LEFT JOIN user_avatars ua ON ua.user_id = u.id' : '';

  const users = db.all(
    `SELECT u.id, u.name, u.email, u.access AS role, u.active, u.gender,
            ${deptSelect}, ${avatarSelect}
     FROM users u
     ${deptJoin}
     ${avatarJoin}
     WHERE u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active'
     ORDER BY u.name ASC`
  );

  const presSummary = buildPresenceSummary(db, { includeEmployees: true, includeSessions: false });
  const presById = new Map((presSummary.employees || []).map(e => [Number(e.userId), e]));

  let aggRows = [];
  let dailyRows = [];
  if (hasWorkTime) {
    try {
      const uidFilter = userId && Number.isInteger(Number(userId)) && Number(userId) > 0 ? Number(userId) : null;
      const where = ['work_date >= ?', 'work_date <= ?'];
      const params = [range.dateFrom, range.dateTo];
      if (uidFilter) { where.push('user_id = ?'); params.push(uidFilter); }
      aggRows = db.all(
        `SELECT user_id AS userId,
                COALESCE(SUM(active_seconds), 0) AS activeSeconds,
                COALESCE(SUM(idle_seconds), 0) AS idleSeconds,
                COALESCE(SUM(total_seconds), 0) AS totalSeconds,
                COALESCE(SUM(sessions_count), 0) AS sessionsCount,
                COUNT(*) AS daysPresent,
                MIN(first_seen_at) AS firstSeenAt,
                MAX(last_seen_at) AS lastSeenAt
         FROM employee_work_time_daily
         WHERE ${where.join(' AND ')}
         GROUP BY user_id`,
        ...params
      );
      dailyRows = db.all(
        `SELECT work_date AS workDate,
                COALESCE(SUM(active_seconds), 0) AS activeSeconds,
                COALESCE(SUM(idle_seconds), 0) AS idleSeconds,
                COALESCE(SUM(total_seconds), 0) AS totalSeconds,
                COUNT(*) AS employeesCount
         FROM employee_work_time_daily
         WHERE ${where.join(' AND ')}
         GROUP BY work_date
         ORDER BY work_date ASC`,
        ...params
      );
    } catch { /* ignore */ }
  }
  const aggById = new Map(aggRows.map(r => [Number(r.userId), r]));
  const deptSet = new Set();
  const qLower = String(q || '').trim().toLowerCase();
  const deptFilter = String(department || '').trim().toLowerCase();
  const roleFilter = String(role || '').trim();
  const uidTarget = userId && Number.isInteger(Number(userId)) && Number(userId) > 0 ? Number(userId) : null;

  const employees = [];
  for (const u of users) {
    const uid = Number(u.id);
    if (uidTarget && uid !== uidTarget) continue;
    const deptName = String(u.department || '').trim();
    if (deptName) deptSet.add(deptName);
    if (roleFilter && roleFilter !== 'all' && u.role !== roleFilter) continue;
    if (deptFilter && deptFilter !== 'all' && deptName.toLowerCase() !== deptFilter) continue;
    if (qLower && !`${u.name} ${u.email} ${u.role} ${deptName}`.toLowerCase().includes(qLower)) continue;
    const a = aggById.get(uid) || {};
    const p = presById.get(uid) || {};
    const activeSeconds = Number(a.activeSeconds || 0);
    const idleSeconds = Number(a.idleSeconds || 0);
    const totalSeconds = Number(a.totalSeconds || 0);
    employees.push({
      userId: uid,
      name: u.name || '',
      email: u.email || '',
      role: u.role || 'employee',
      department: deptName,
      gender: u.gender || '',
      avatarVersion: Number(u.avatarVersion || 0),
      presenceStatus: p.status || PRESENCE_STATUS.OFFLINE,
      activeSeconds,
      idleSeconds,
      totalSeconds,
      totalHours: Math.round((totalSeconds / 3600) * 100) / 100,
      activeHours: Math.round((activeSeconds / 3600) * 100) / 100,
      idleHours: Math.round((idleSeconds / 3600) * 100) / 100,
      daysPresent: Number(a.daysPresent || 0),
      sessionsCount: Number(a.sessionsCount || 0),
      firstSeenAt: isoOrNull(a.firstSeenAt),
      lastSeenAt: isoOrNull(a.lastSeenAt),
      lastLoginAt: p.lastLoginAt || null,
      lastActivityAt: p.lastActivityAt || null,
    });
  }
  employees.sort((a, b) => (b.totalSeconds - a.totalSeconds) || a.name.localeCompare(b.name));

  const totalSeconds = employees.reduce((s, e) => s + e.totalSeconds, 0);
  const activeSeconds = employees.reduce((s, e) => s + e.activeSeconds, 0);
  const idleSeconds = employees.reduce((s, e) => s + e.idleSeconds, 0);

  return {
    period: range,
    summary: {
      totalEmployees: employees.length,
      employeesWithTime: employees.filter(e => e.totalSeconds > 0).length,
      totalSeconds,
      activeSeconds,
      idleSeconds,
      totalHours: Math.round((totalSeconds / 3600) * 100) / 100,
      onlineNow: employees.filter(e => e.presenceStatus === PRESENCE_STATUS.ONLINE).length,
      awayNow: employees.filter(e => e.presenceStatus === PRESENCE_STATUS.AWAY).length,
    },
    departments: [...deptSet].sort((a, b) => a.localeCompare(b)),
    employees,
    dailyTotals: dailyRows.map(r => ({
      workDate: r.workDate,
      activeSeconds: Number(r.activeSeconds || 0),
      idleSeconds: Number(r.idleSeconds || 0),
      totalSeconds: Number(r.totalSeconds || 0),
      totalHours: Math.round((Number(r.totalSeconds || 0) / 3600) * 100) / 100,
      employeesCount: Number(r.employeesCount || 0),
    })),
  };
}

export function getEmployeeWorkTimeDetail(db, userId, { period = '30d', dateFrom = '', dateTo = '' } = {}) {
  const uid = Math.trunc(Number(userId));
  if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID сотрудника');
  const u = db.get('SELECT id, name, email, access AS role, department FROM users WHERE id = ? AND deleted_at IS NULL', uid);
  if (!u) throw new HttpError(404, 'Сотрудник не найден');
  const range = resolveWorkTimeRange({ period, dateFrom, dateTo });
  let daily = [];
  if (dbHasTable(db, 'employee_work_time_daily')) {
    daily = db.all(
      `SELECT work_date AS workDate, active_seconds AS activeSeconds, idle_seconds AS idleSeconds,
              total_seconds AS totalSeconds, sessions_count AS sessionsCount,
              first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt
       FROM employee_work_time_daily
       WHERE user_id = ? AND work_date >= ? AND work_date <= ?
       ORDER BY work_date DESC`,
      uid, range.dateFrom, range.dateTo
    ).map(r => ({
      workDate: r.workDate,
      activeSeconds: Number(r.activeSeconds || 0),
      idleSeconds: Number(r.idleSeconds || 0),
      totalSeconds: Number(r.totalSeconds || 0),
      totalHours: Math.round((Number(r.totalSeconds || 0) / 3600) * 100) / 100,
      sessionsCount: Number(r.sessionsCount || 0),
      firstSeenAt: isoOrNull(r.firstSeenAt),
      lastSeenAt: isoOrNull(r.lastSeenAt),
    }));
  }
  let sessions = [];
  if (dbHasTable(db, 'employee_presence_sessions')) {
    try {
      sessions = db.all(
        `SELECT session_id AS sessionId, client_type AS clientType, device_label AS deviceLabel,
                started_at AS startedAt, last_heartbeat_at AS lastHeartbeatAt,
                ended_at AS endedAt, end_reason AS endReason, is_away AS isAway
         FROM employee_presence_sessions
         WHERE user_id = ?
         ORDER BY started_at DESC LIMIT 30`,
        uid
      ).map(s => {
        const start = Number(s.startedAt || 0);
        const end = Number(s.endedAt || s.lastHeartbeatAt || start);
        return {
          clientType: s.clientType || 'web',
          deviceLabel: s.deviceLabel || '',
          startedAt: isoOrNull(start),
          endedAt: s.endedAt ? isoOrNull(s.endedAt) : null,
          lastHeartbeatAt: isoOrNull(s.lastHeartbeatAt),
          durationSeconds: Math.max(0, Math.floor((end - start) / 1000)),
          endReason: s.endReason || '',
          isActive: !s.endedAt,
        };
      });
    } catch { sessions = []; }
  }
  return {
    period: range,
    employee: { userId: Number(u.id), name: u.name || '', email: u.email || '', role: u.role || 'employee', department: u.department || '' },
    daily,
    sessions,
  };
}

/* ==================== HTTP Routes ==================== */
export function registerPresenceRoutes(route, { db, cfg = null, audit }) {
  route('GET', '/api/presence/policy', { allowWhenMustChangePassword: true, allowRestricted: true }, () => {
    return { policy: getClientPresencePolicy(db) };
  });

  route('POST', '/api/presence/heartbeat', { allowWhenMustChangePassword: true, allowRestricted: true, maxBodyBytes: 2048 }, ({ auth, user, body, req }) => {
    rejectUnknownFields(body || {}, ['active', 'hidden', 'idleSeconds', 'clientType']);
    const clientType = str(body?.clientType || (auth?.authType === 'bearer' ? 'mobile' : 'web'), 'clientType', { required: false, max: 16 });
    const result = recordPresenceHeartbeat(db, {
      userId: user.id,
      sessionId: auth?.sessionId || `u-${user.id}`,
      active: body?.active !== false,
      hidden: Boolean(body?.hidden),
      idleSeconds: Number(body?.idleSeconds || 0),
      clientType,
      userAgent: req?.headers?.['user-agent'] || '',
    });
    const sharedDir = cfg?.sharedDir || cfg?.dataRoot || null;
    if (sharedDir) {
      try {
        const maint = readMaintenance(sharedDir);
        if (maint && (maint.active || (maint.lifecycleState && maint.lifecycleState !== 'idle'))) {
          result.updateStatus = maint;
        }
      } catch { /* non-fatal */ }
    }
    return result;
  });

  route('GET', '/api/presence/summary', {}, ({ user, url, query }) => {
    const settings = getPresenceSettings(db);
    if (!canViewPresenceStatus(user, settings)) {
      throw new HttpError(403, 'Просмотр статусов присутствия ограничен настройками администратора', 'PRESENCE_VISIBILITY_RESTRICTED');
    }
    const q = k => String(url?.searchParams?.get(k) ?? query?.[k] ?? '').trim();
    const includeSessions = canViewPresenceSessionDetails(user);
    return buildPresenceSummary(db, {
      settings,
      includeEmployees: true,
      includeSessions,
      filters: {
        status: q('status'),
        q: q('q'),
        department: q('department'),
        role: q('role'),
      },
    });
  });

  route('GET', '/api/admin/presence/settings', { roles: ['super_admin'] }, () => {
    return {
      settings: getPresenceSettings(db, { fresh: true }),
      stats: getPresenceRuntimeStats(),
    };
  });

  route('PUT', '/api/admin/presence/settings', { roles: ['super_admin'], maxBodyBytes: 4096 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, [
      'enabled', 'heartbeatIntervalSeconds', 'awayTimeoutSeconds',
      'offlineTimeoutSeconds', 'dashboardRefreshSeconds',
      'historyRetentionDays', 'visibilityMode',
    ]);
    const saved = savePresenceSettings(db, body || {}, user.id);
    audit(user, 'presence.settings_updated', 'system', 'presence', 'success', ip, userAgent, {
      enabled: saved.enabled,
      heartbeatIntervalSeconds: saved.heartbeatIntervalSeconds,
      awayTimeoutSeconds: saved.awayTimeoutSeconds,
      offlineTimeoutSeconds: saved.offlineTimeoutSeconds,
      dashboardRefreshSeconds: saved.dashboardRefreshSeconds,
      historyRetentionDays: saved.historyRetentionDays,
      visibilityMode: saved.visibilityMode,
    });
    return { ok: true, settings: saved };
  });

  // Strictly Super Admin ONLY: automatic platform working-hours tracking
  route('GET', '/api/admin/work-time', { roles: ['super_admin'] }, ({ url }) => {
    const q = k => String(url?.searchParams?.get(k) || '').trim();
    return buildEmployeeWorkTimeReport(db, {
      period: q('period') || 'today',
      dateFrom: q('dateFrom'),
      dateTo: q('dateTo'),
      department: q('department'),
      role: q('role'),
      q: q('q'),
    });
  });

  route('GET', '/api/admin/work-time/:userId', { roles: ['super_admin'] }, ({ params, url }) => {
    const q = k => String(url?.searchParams?.get(k) || '').trim();
    return getEmployeeWorkTimeDetail(db, Number(params.userId), {
      period: q('period') || '30d',
      dateFrom: q('dateFrom'),
      dateTo: q('dateTo'),
    });
  });
}
