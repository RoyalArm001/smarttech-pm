import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  HISTORICAL_STABLE_RE,
  SUPPORTED_VERSION_RE,
  VERSIONING_POLICY,
  assertValidReleaseVersion,
  compareVersions,
  formatDisplayTag,
  formatDisplayVersion,
  isPolicyCompliantVersion,
  isSupportedReleaseVersion,
  isTwoPartPolicyVersion,
  nextMajorVersion,
  nextMinorVersion,
  nextPatchVersion,
  nextReleaseVersion,
  parseVersion,
  toTechnicalVersion,
} from './versioning.mjs';

export const manifest = JSON.parse(fs.readFileSync(new URL('../version.json', import.meta.url)));
export const version = manifest.version;
export const stable = SUPPORTED_VERSION_RE;
export {
  HISTORICAL_STABLE_RE,
  SUPPORTED_VERSION_RE,
  VERSIONING_POLICY,
  assertValidReleaseVersion,
  compareVersions,
  formatDisplayTag,
  formatDisplayVersion,
  isPolicyCompliantVersion,
  isSupportedReleaseVersion,
  isTwoPartPolicyVersion,
  nextMajorVersion,
  nextMinorVersion,
  nextPatchVersion,
  nextReleaseVersion,
  parseVersion,
  toTechnicalVersion,
};
export function compare(a, b) {
  if (!stable.test(a) || !stable.test(b)) throw new Error('Invalid stable version');
  return compareVersions(a, b);
}
export function mobilePolicy(platform) {
  const policy = manifest.mobile[platform];
  const raw = process.env[platform.toUpperCase() + '_STORE_URL'];
  const allowed = platform === 'android' ? 'play.google.com' : 'apps.apple.com';
  const url = raw ? new URL(raw) : null;
  if (url && (url.protocol !== 'https:' || url.hostname !== allowed || url.username || url.password)) throw new Error('Invalid store URL');
  return {...policy, storeUrl:url?.href || null};
}
export function openOperations(shared) {
  fs.mkdirSync(shared, {recursive:true, mode:0o700});
  const db = new DatabaseSync(path.join(shared, 'operations.db'));
  db.exec('PRAGMA busy_timeout=5000');
  const initialized = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_requests'").get());
  if (!initialized) {
    db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY, action TEXT NOT NULL, actor TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', step TEXT NOT NULL DEFAULT 'Queued', progress INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, finished TEXT, prior TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS one_job ON jobs ((1)) WHERE state IN ('queued','running');
    CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, job INTEGER, at TEXT DEFAULT CURRENT_TIMESTAMP, message TEXT);
    CREATE INDEX IF NOT EXISTS event_job ON events(job,id);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS web_requests (id TEXT PRIMARY KEY, pid INTEGER NOT NULL);`);
  }
  return db;
}
export function enqueue(db, action, actor) {
  if (!['check','install','backup','rollback','sync','recover'].includes(action)) throw new Error('Unknown deployment action');
  try { return Number(db.prepare('INSERT INTO jobs(action,actor) VALUES(?,?)').run(action,actor).lastInsertRowid); }
  catch (error) { if (error.errcode === 2067) throw Object.assign(new Error('Another deployment action is pending'),{code:'BUSY'}); throw error; }
}
export function setting(db,key) {
  return JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? 'null');
}
export function save(db,key,value) {
  db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key, JSON.stringify(value));
}
export const DEFAULT_AUTO_UPDATE = {
  enabled: true,
  autoInstall: false,
  intervalMinutes: 60,
  preferredHourLocal: 3,
  timezoneOffsetMin: 240,
  windowMinutes: 60,
  selfHeal: true,
  syncGit: true,
  countdownSeconds: 30,
  autoAnnounce: true,
  lastCheckAt: null,
  lastAutoUpdateAt: null,
};

export function isoUtc(stamp) {
  if (!stamp) return null;
  const s = String(stamp).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)) {
    const parsed = new Date(s.replace(' ', 'T') + 'Z');
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function getAutoUpdateSettings(db) {
  const raw = setting(db, 'autoUpdate') || {};
  const interval = Number(raw.intervalMinutes);
  const hourRaw = raw.preferredHourLocal;
  const hour = hourRaw === null || hourRaw === '' || hourRaw === undefined ? null : Number(hourRaw);
  const tzOffset = Number(raw.timezoneOffsetMin);
  const win = Number(raw.windowMinutes);
  const countdown = Number(raw.countdownSeconds);
  return {
    enabled: raw.enabled === undefined ? DEFAULT_AUTO_UPDATE.enabled : Boolean(raw.enabled),
    autoInstall: Boolean(raw.autoInstall),
    intervalMinutes: Number.isFinite(interval) ? Math.min(1440, Math.max(5, Math.round(interval))) : DEFAULT_AUTO_UPDATE.intervalMinutes,
    preferredHourLocal: hour !== null && Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : (hour === null ? null : DEFAULT_AUTO_UPDATE.preferredHourLocal),
    timezoneOffsetMin: Number.isFinite(tzOffset) ? Math.min(840, Math.max(-720, Math.round(tzOffset))) : DEFAULT_AUTO_UPDATE.timezoneOffsetMin,
    windowMinutes: Number.isFinite(win) ? Math.min(360, Math.max(15, Math.round(win))) : DEFAULT_AUTO_UPDATE.windowMinutes,
    selfHeal: raw.selfHeal !== false,
    syncGit: raw.syncGit !== false,
    countdownSeconds: Number.isFinite(countdown) ? Math.min(300, Math.max(10, Math.round(countdown))) : DEFAULT_AUTO_UPDATE.countdownSeconds,
    autoAnnounce: raw.autoAnnounce !== false,
    lastCheckAt: isoUtc(raw.lastCheckAt),
    lastAutoUpdateAt: isoUtc(raw.lastAutoUpdateAt),
  };
}

export function saveAutoUpdateSettings(db, patch = {}) {
  const current = getAutoUpdateSettings(db);
  const next = { ...current };
  if ('enabled' in patch) next.enabled = Boolean(patch.enabled);
  if ('autoInstall' in patch) next.autoInstall = Boolean(patch.autoInstall);
  if ('selfHeal' in patch) next.selfHeal = Boolean(patch.selfHeal);
  if ('syncGit' in patch) next.syncGit = Boolean(patch.syncGit);
  if ('intervalMinutes' in patch) {
    const v = Number(patch.intervalMinutes);
    if (!Number.isFinite(v) || v < 5 || v > 1440) throw new Error('Interval must be 5..1440 minutes');
    next.intervalMinutes = Math.round(v);
  }
  if ('preferredHourLocal' in patch) {
    if (patch.preferredHourLocal === null || patch.preferredHourLocal === '') {
      next.preferredHourLocal = null;
    } else {
      const h = Number(patch.preferredHourLocal);
      if (!Number.isInteger(h) || h < 0 || h > 23) throw new Error('Preferred update hour must be 0..23');
      next.preferredHourLocal = h;
    }
  }
  if ('timezoneOffsetMin' in patch) {
    const tz = Number(patch.timezoneOffsetMin);
    if (!Number.isFinite(tz) || tz < -720 || tz > 840) throw new Error('Invalid timezone offset');
    next.timezoneOffsetMin = Math.round(tz);
  }
  if ('windowMinutes' in patch) {
    const w = Number(patch.windowMinutes);
    if (!Number.isFinite(w) || w < 15 || w > 360) throw new Error('Window must be 15..360 minutes');
    next.windowMinutes = Math.round(w);
  }
  if ('countdownSeconds' in patch) {
    const c = Number(patch.countdownSeconds);
    if (!Number.isFinite(c) || c < 10 || c > 300) throw new Error('Countdown must be 10..300 seconds');
    next.countdownSeconds = Math.round(c);
  }
  if ('autoAnnounce' in patch) next.autoAnnounce = Boolean(patch.autoAnnounce);
  if ('lastCheckAt' in patch) next.lastCheckAt = isoUtc(patch.lastCheckAt);
  if ('lastAutoUpdateAt' in patch) next.lastAutoUpdateAt = isoUtc(patch.lastAutoUpdateAt);
  save(db, 'autoUpdate', next);
  return getAutoUpdateSettings(db);
}

export const UPDATE_LIFECYCLE_STATES = Object.freeze([
  'idle',
  'new_version_available',
  'preparing_update',
  'update_scheduled',
  'countdown_active',
  'saving_work',
  'maintenance_mode',
  'creating_backup',
  'installing_update',
  'migrating_database',
  'restarting_application',
  'post_update_diagnostics',
  'update_completed',
  'update_failed',
  'rollback_in_progress',
  'previous_version_restored',
]);

const VALID_ANNOUNCEMENT_STATES = new Set(UPDATE_LIFECYCLE_STATES);
const VALID_RECOVERY_STATES = new Set(['none', 'in_progress', 'restored', 'preserved', 'failed']);
const VALID_POSTPONE_REASONS = new Set(['none', 'admin_postponed', 'active_operations', 'safety_check']);

export function getUpdateAnnouncement(db) {
  const raw = setting(db, 'updateAnnouncement');
  const autoCfg = getAutoUpdateSettings(db);
  if (!raw || typeof raw !== 'object') {
    return {
      state: 'idle',
      targetVersion: null,
      currentVersion: version,
      countdownSeconds: autoCfg.countdownSeconds,
      autoAnnounce: autoCfg.autoAnnounce,
      announcedAt: null,
      scheduledFor: null,
      countdownStartsAt: null,
      countdownEndsAt: null,
      postponedCount: 0,
      postponeReason: 'none',
      completedVersion: null,
      completedAt: null,
      rollbackFromVersion: null,
      restoredVersion: null,
      recoveryStatus: 'none',
      sanitizedFailureReason: null,
      cancelledAt: null,
      updatedBy: null,
      updatedAt: null,
      jobId: null,
    };
  }
  const st = VALID_ANNOUNCEMENT_STATES.has(raw.state) ? raw.state : 'idle';
  const rec = VALID_RECOVERY_STATES.has(raw.recoveryStatus) ? raw.recoveryStatus : 'none';
  const pReason = VALID_POSTPONE_REASONS.has(raw.postponeReason) ? raw.postponeReason : 'none';
  const cd = Number(raw.countdownSeconds);
  return {
    state: st,
    targetVersion: typeof raw.targetVersion === 'string' && stable.test(raw.targetVersion) ? raw.targetVersion : null,
    currentVersion: typeof raw.currentVersion === 'string' && stable.test(raw.currentVersion) ? raw.currentVersion : version,
    countdownSeconds: Number.isFinite(cd) ? Math.min(300, Math.max(10, Math.round(cd))) : autoCfg.countdownSeconds,
    autoAnnounce: raw.autoAnnounce === undefined ? autoCfg.autoAnnounce : Boolean(raw.autoAnnounce),
    announcedAt: isoUtc(raw.announcedAt),
    scheduledFor: isoUtc(raw.scheduledFor),
    countdownStartsAt: isoUtc(raw.countdownStartsAt),
    countdownEndsAt: isoUtc(raw.countdownEndsAt),
    postponedCount: Math.max(0, Math.trunc(Number(raw.postponedCount) || 0)),
    postponeReason: pReason,
    completedVersion: typeof raw.completedVersion === 'string' && stable.test(raw.completedVersion) ? raw.completedVersion : null,
    completedAt: isoUtc(raw.completedAt),
    rollbackFromVersion: typeof raw.rollbackFromVersion === 'string' && stable.test(raw.rollbackFromVersion) ? raw.rollbackFromVersion : null,
    restoredVersion: typeof raw.restoredVersion === 'string' && stable.test(raw.restoredVersion) ? raw.restoredVersion : null,
    recoveryStatus: rec,
    sanitizedFailureReason: typeof raw.sanitizedFailureReason === 'string' ? raw.sanitizedFailureReason.slice(0, 300) : null,
    cancelledAt: isoUtc(raw.cancelledAt),
    updatedBy: raw.updatedBy ? String(raw.updatedBy).slice(0, 64) : null,
    updatedAt: isoUtc(raw.updatedAt),
    jobId: Number.isInteger(Number(raw.jobId)) && Number(raw.jobId) > 0 ? Number(raw.jobId) : null,
  };
}

export function saveUpdateAnnouncement(db, patch = {}) {
  const cur = getUpdateAnnouncement(db);
  const next = { ...cur };
  if ('state' in patch) {
    if (!VALID_ANNOUNCEMENT_STATES.has(patch.state)) throw new Error(`Invalid update lifecycle state: ${patch.state}`);
    next.state = patch.state;
  }
  if ('targetVersion' in patch) {
    if (patch.targetVersion === null || patch.targetVersion === '') next.targetVersion = null;
    else {
      const clean = String(patch.targetVersion).replace(/^v/i, '').trim();
      if (!stable.test(clean)) throw new Error('Invalid targetVersion');
      next.targetVersion = clean;
    }
  }
  if ('currentVersion' in patch && patch.currentVersion) {
    const clean = String(patch.currentVersion).replace(/^v/i, '').trim();
    if (stable.test(clean)) next.currentVersion = clean;
  }
  if ('countdownSeconds' in patch) {
    const c = Number(patch.countdownSeconds);
    if (!Number.isFinite(c) || c < 10 || c > 300) throw new Error('Countdown must be 10..300 seconds');
    next.countdownSeconds = Math.round(c);
  }
  if ('autoAnnounce' in patch) next.autoAnnounce = Boolean(patch.autoAnnounce);
  for (const tsKey of ['announcedAt', 'scheduledFor', 'countdownStartsAt', 'countdownEndsAt', 'completedAt', 'cancelledAt']) {
    if (tsKey in patch) next[tsKey] = patch[tsKey] ? isoUtc(patch[tsKey]) : null;
  }
  if ('postponedCount' in patch) next.postponedCount = Math.max(0, Math.trunc(Number(patch.postponedCount) || 0));
  if ('postponeReason' in patch) next.postponeReason = VALID_POSTPONE_REASONS.has(patch.postponeReason) ? patch.postponeReason : 'none';
  if ('completedVersion' in patch) {
    const clean = patch.completedVersion ? String(patch.completedVersion).replace(/^v/i, '').trim() : null;
    next.completedVersion = clean && stable.test(clean) ? clean : null;
  }
  if ('rollbackFromVersion' in patch) {
    const clean = patch.rollbackFromVersion ? String(patch.rollbackFromVersion).replace(/^v/i, '').trim() : null;
    next.rollbackFromVersion = clean && stable.test(clean) ? clean : null;
  }
  if ('restoredVersion' in patch) {
    const clean = patch.restoredVersion ? String(patch.restoredVersion).replace(/^v/i, '').trim() : null;
    next.restoredVersion = clean && stable.test(clean) ? clean : null;
  }
  if ('recoveryStatus' in patch) next.recoveryStatus = VALID_RECOVERY_STATES.has(patch.recoveryStatus) ? patch.recoveryStatus : 'none';
  if ('sanitizedFailureReason' in patch) {
    next.sanitizedFailureReason = patch.sanitizedFailureReason ? String(patch.sanitizedFailureReason).slice(0, 300) : null;
  }
  if ('updatedBy' in patch) next.updatedBy = patch.updatedBy ? String(patch.updatedBy).slice(0, 64) : null;
  if ('jobId' in patch) next.jobId = Number.isInteger(Number(patch.jobId)) && Number(patch.jobId) > 0 ? Number(patch.jobId) : null;
  next.updatedAt = new Date().toISOString();
  save(db, 'updateAnnouncement', next);
  return getUpdateAnnouncement(db);
}

export function autoUpdateScheduleDue(autoCfg, now = new Date()) {
  if (!autoCfg?.enabled) return { checkDue: false, installDue: false };
  const nowMs = now.getTime();
  const lastCheckMs = autoCfg.lastCheckAt ? Date.parse(autoCfg.lastCheckAt) : 0;
  const checkDue = !lastCheckMs || (nowMs - lastCheckMs) >= autoCfg.intervalMinutes * 60_000;

  let installDue = false;
  if (autoCfg.autoInstall) {
    const lastInstallMs = autoCfg.lastAutoUpdateAt ? Date.parse(autoCfg.lastAutoUpdateAt) : 0;
    const cooledDown = !lastInstallMs || (nowMs - lastInstallMs) >= 12 * 3600_000;
    if (cooledDown) {
      if (autoCfg.preferredHourLocal === null) {
        installDue = true;
      } else {
        const localDate = new Date(nowMs + autoCfg.timezoneOffsetMin * 60_000);
        const curMin = localDate.getUTCHours() * 60 + localDate.getUTCMinutes();
        const startMin = autoCfg.preferredHourLocal * 60;
        const delta = (curMin - startMin + 1440) % 1440;
        if (delta < autoCfg.windowMinutes) installDue = true;
      }
    }
  }
  return { checkDue, installDue };
}

export function statusOf(db) {
  const rawLatest = setting(db, 'latest');
  const latest = rawLatest
    ? {
      ...rawLatest,
      published: isoUtc(rawLatest.published) || rawLatest.published || null,
      checkedAt: isoUtc(rawLatest.checkedAt) || null,
    }
    : null;
  const rawBackup = setting(db, 'backup');
  const backup = rawBackup
    ? {
      ...rawBackup,
      at: isoUtc(rawBackup.at) || rawBackup.at || null,
      failedAt: isoUtc(rawBackup.failedAt) || rawBackup.failedAt || null,
    }
    : null;
  const rawGit = setting(db, 'git');
  const git = rawGit
    ? {
      ...rawGit,
      checkedAt: isoUtc(rawGit.checkedAt) || null,
      remoteHeadAt: isoUtc(rawGit.remoteHeadAt) || null,
    }
    : null;
  const rawRecovery = setting(db, 'recovery');
  const recovery = rawRecovery
    ? { ...rawRecovery, at: isoUtc(rawRecovery.at) || rawRecovery.at || null }
    : null;
  const autoUpdate = getAutoUpdateSettings(db);
  const checkedAt = isoUtc(latest?.checkedAt || setting(db, 'checkedAt') || autoUpdate.lastCheckAt);
  const history = db.prepare('SELECT id,action,actor,state,progress,step,created,finished FROM jobs ORDER BY id DESC LIMIT 30').all()
    .map(j => ({ ...j, created: isoUtc(j.created) || j.created, finished: isoUtc(j.finished) || j.finished }));
  const logs = db.prepare('SELECT job,at,message FROM events ORDER BY id DESC LIMIT 100').all()
    .map(e => ({ ...e, at: isoUtc(e.at) || e.at }));
  const announcement = getUpdateAnnouncement(db);
  return {
    current: version,
    versionPolicy: VERSIONING_POLICY,
    serverTimeUtc: new Date().toISOString(),
    latest,
    checkedAt,
    available: !!latest && compare(latest.version, version) > 0,
    announcement,
    git,
    autoUpdate,
    recovery,
    backup,
    failedRelease: setting(db, 'failedRelease'),
    lastFailure: setting(db, 'lastFailure'),
    previous: setting(db, 'previous'),
    history,
    logs,
  };
}
