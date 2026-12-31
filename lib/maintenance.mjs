import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  UPDATE_LIFECYCLE_STATES,
  getUpdateAnnouncement,
  isoUtc,
  openOperations,
  version as appVersion,
} from './operations.mjs';

export { UPDATE_LIFECYCLE_STATES };

// Only genuine cutover/migration (`install` >= 70%), active `sync` writes (>= 60%), `rollback`, and `recover` block workspace requests.
// Update download, dependency install, build, and staging verification keep the live app operational (N02).
const blockingCondition = "(action IN ('rollback','recover') OR (action='install' AND progress>=70 AND state IN ('running','done','failed')) OR (action='sync' AND progress>=60 AND state IN ('running','done','failed')))";

const COMPLETED_BANNER_TTL_MS = 10 * 60_000;
const FAILED_BANNER_TTL_MS = 30 * 60_000;

function readSettingSafe(db, key) {
  try {
    return JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? 'null');
  } catch {
    return null;
  }
}

// Public status contains ONLY safe phase identifiers, version numbers and authoritative timestamps —
// NEVER worker logs, paths, credentials, stack traces or raw DB errors.
export function maintenanceStatus(db, nowMs = Date.now()) {
  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const serverTimeUtc = new Date(safeNow).toISOString();

  const job = db.prepare(`SELECT id,action,state,progress,created,finished FROM jobs
    WHERE ${blockingCondition} ORDER BY CASE WHEN state IN ('queued','running') THEN 0 ELSE 1 END, id DESC LIMIT 1`).get();

  const stagingJob = !job || !['queued', 'running'].includes(job.state)
    ? db.prepare("SELECT id,action,state,progress,created,finished FROM jobs WHERE action IN ('install','sync') AND state IN ('queued','running') ORDER BY id DESC LIMIT 1").get()
    : null;

  let ann = null;
  try { ann = getUpdateAnnouncement(db); } catch { ann = null; }
  const latestMeta = readSettingSafe(db, 'latest');

  const pending = Boolean(job && ['queued', 'running'].includes(job.state));
  const progress = job ? Math.max(0, Math.min(100, Number(job.progress) || 0)) : (stagingJob ? Math.max(0, Math.min(100, Number(stagingJob.progress) || 0)) : 0);

  let phase = 'idle';
  if (job) {
    phase = job.state === 'failed' ? 'failed' : !pending ? 'ready'
      : job.state === 'queued' || progress < 10 ? 'preparing'
      : job.action === 'sync' ? 'checking'
      : job.action === 'rollback' || job.action === 'recover' ? 'rollback'
      : progress >= 95 ? 'verifying'
      : progress >= 85 ? 'restarting'
      : progress >= 80 ? 'migrating'
      : progress >= 74 ? 'backup'
      : progress >= 70 ? 'preparing'
      : 'staging';
    // Keep backward-compatible 'backup' for progress 70..74 when no finer progress step was set (e.g. progress=72)
    if (pending && job.action === 'install' && progress >= 70 && progress < 75) phase = 'backup';
    if (pending && job.action === 'install' && progress >= 75 && progress < 85) phase = 'migrating';
    if (pending && job.action === 'install' && progress >= 92) phase = 'verifying';
  }

  let lifecycleState = 'idle';
  let countdownStartsAt = ann?.countdownStartsAt || null;
  let countdownEndsAt = ann?.countdownEndsAt || null;
  let remainingSeconds = null;
  let scheduledFor = ann?.scheduledFor || null;
  let recoveryStatus = ann?.recoveryStatus || 'none';

  if (pending && job) {
    if (job.action === 'rollback' || job.action === 'recover') {
      lifecycleState = 'rollback_in_progress';
      recoveryStatus = 'in_progress';
    } else if (progress >= 96) {
      lifecycleState = 'post_update_diagnostics';
    } else if (progress >= 92) {
      lifecycleState = 'restarting_application';
    } else if (progress >= 85) {
      lifecycleState = progress >= 88 ? 'restarting_application' : 'installing_update';
    } else if (progress >= 75) {
      lifecycleState = 'migrating_database';
    } else if (progress >= 72) {
      lifecycleState = 'creating_backup';
    } else {
      lifecycleState = 'maintenance_mode';
    }
  } else if (ann && (ann.state === 'countdown_active' || ann.state === 'saving_work')) {
    const endMs = countdownEndsAt ? Date.parse(countdownEndsAt) : 0;
    remainingSeconds = endMs ? Math.max(0, Math.ceil((endMs - safeNow) / 1000)) : 0;
    lifecycleState = remainingSeconds <= 10 ? 'saving_work' : 'countdown_active';
  } else if (stagingJob) {
    lifecycleState = 'preparing_update';
  } else if (ann && ann.state === 'rollback_in_progress') {
    lifecycleState = 'rollback_in_progress';
    recoveryStatus = 'in_progress';
  } else if (ann && ann.state === 'previous_version_restored') {
    const updMs = ann.updatedAt ? Date.parse(ann.updatedAt) : 0;
    lifecycleState = (!updMs || (safeNow - updMs) <= FAILED_BANNER_TTL_MS) ? 'previous_version_restored' : 'idle';
    recoveryStatus = 'restored';
  } else if (ann && ann.state === 'update_failed') {
    const updMs = ann.updatedAt ? Date.parse(ann.updatedAt) : 0;
    lifecycleState = (!updMs || (safeNow - updMs) <= FAILED_BANNER_TTL_MS) ? 'update_failed' : 'idle';
  } else if (ann && ann.state === 'update_completed') {
    const compMs = ann.completedAt ? Date.parse(ann.completedAt) : (ann.updatedAt ? Date.parse(ann.updatedAt) : 0);
    lifecycleState = (!compMs || (safeNow - compMs) <= COMPLETED_BANNER_TTL_MS) ? 'update_completed' : 'idle';
  } else if (ann && ann.state === 'update_scheduled') {
    lifecycleState = 'update_scheduled';
  } else if (ann && ann.state === 'new_version_available') {
    lifecycleState = 'new_version_available';
  } else if (job && job.state === 'failed') {
    const finMs = job.finished ? Date.parse(isoUtc(job.finished) || '') : 0;
    const cancelMs = ann?.cancelledAt ? Date.parse(ann.cancelledAt) : 0;
    const withinTtl = !finMs || (safeNow - finMs) <= FAILED_BANNER_TTL_MS;
    const dismissedByCancel = Boolean(cancelMs && (!finMs || cancelMs >= finMs));
    if (withinTtl && !dismissedByCancel) {
      lifecycleState = recoveryStatus === 'restored' ? 'previous_version_restored' : 'update_failed';
    }
  } else if (job && job.state === 'done') {
    const finMs = job.finished ? Date.parse(isoUtc(job.finished) || '') : 0;
    const cancelMs = ann?.cancelledAt ? Date.parse(ann.cancelledAt) : 0;
    const dismissedByCancel = Boolean(cancelMs && (!finMs || cancelMs >= finMs));
    if (finMs && (safeNow - finMs) <= COMPLETED_BANNER_TTL_MS && !dismissedByCancel) {
      lifecycleState = job.action === 'rollback' || job.action === 'recover' ? 'previous_version_restored' : 'update_completed';
    }
  }

  const targetVersion = ann?.targetVersion || latestMeta?.version || null;
  const currentVersion = ann?.currentVersion || appVersion;

  if (!job) {
    return {
      active: false,
      id: stagingJob?.id || ann?.jobId || null,
      state: stagingJob?.state || (lifecycleState === 'idle' ? null : lifecycleState),
      phase: stagingJob ? 'staging' : (lifecycleState === 'idle' ? null : lifecycleState),
      progress,
      lifecycleState,
      targetVersion,
      currentVersion,
      countdownSeconds: ann?.countdownSeconds ?? 30,
      countdownStartsAt,
      countdownEndsAt,
      remainingSeconds,
      scheduledFor,
      postponedCount: ann?.postponedCount || 0,
      postponeReason: ann?.postponeReason || 'none',
      recoveryStatus,
      completedVersion: ann?.completedVersion || null,
      completedAt: ann?.completedAt || null,
      restoredVersion: ann?.restoredVersion || null,
      serverTimeUtc,
    };
  }

  return {
    active: pending,
    id: job.id,
    state: job.state,
    phase,
    progress,
    startedAt: isoUtc(job.created),
    finishedAt: isoUtc(job.finished),
    lifecycleState,
    targetVersion,
    currentVersion,
    countdownSeconds: ann?.countdownSeconds ?? 30,
    countdownStartsAt,
    countdownEndsAt,
    remainingSeconds,
    scheduledFor,
    postponedCount: ann?.postponedCount || 0,
    postponeReason: ann?.postponeReason || 'none',
    recoveryStatus,
    completedVersion: ann?.completedVersion || null,
    completedAt: ann?.completedAt || null,
    restoredVersion: ann?.restoredVersion || null,
    serverTimeUtc,
  };
}

export function readMaintenance(shared, nowMs = Date.now()) {
  const serverTimeUtc = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()).toISOString();
  if (!shared) {
    return {
      active: false,
      id: null,
      lifecycleState: 'idle',
      targetVersion: null,
      currentVersion: appVersion,
      countdownSeconds: 30,
      countdownStartsAt: null,
      countdownEndsAt: null,
      remainingSeconds: null,
      scheduledFor: null,
      postponedCount: 0,
      postponeReason: 'none',
      recoveryStatus: 'none',
      completedVersion: null,
      completedAt: null,
      restoredVersion: null,
      serverTimeUtc,
    };
  }
  const file = path.join(shared, 'operations.db');
  if (!fs.existsSync(file)) {
    return {
      active: false,
      id: null,
      lifecycleState: 'idle',
      targetVersion: null,
      currentVersion: appVersion,
      countdownSeconds: 30,
      countdownStartsAt: null,
      countdownEndsAt: null,
      remainingSeconds: null,
      scheduledFor: null,
      postponedCount: 0,
      postponeReason: 'none',
      recoveryStatus: 'none',
      completedVersion: null,
      completedAt: null,
      restoredVersion: null,
      serverTimeUtc,
    };
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=1000');
    return maintenanceStatus(db, nowMs);
  } finally {
    db.close();
  }
}

const pauseCache = new Map();
const PAUSE_CACHE_TTL_MS = 2000;

/**
 * Lightweight 2s-cached check used by background workers (Nextcloud polling, scheduled Diagnostics)
 * to pause non-essential background traffic during active update countdown or maintenance cutover.
 */
export function isUpdatePauseActive(shared) {
  if (!shared) return { paused: false, lifecycleState: 'idle' };
  const now = Date.now();
  const cached = pauseCache.get(shared);
  if (cached && (now - cached.at) < PAUSE_CACHE_TTL_MS) return cached.val;
  let val = { paused: false, lifecycleState: 'idle' };
  try {
    const st = readMaintenance(shared, now);
    const paused = Boolean(
      st.active
      || st.lifecycleState === 'countdown_active'
      || st.lifecycleState === 'saving_work'
      || st.lifecycleState === 'maintenance_mode'
      || st.lifecycleState === 'creating_backup'
      || st.lifecycleState === 'installing_update'
      || st.lifecycleState === 'migrating_database'
      || st.lifecycleState === 'restarting_application'
      || st.lifecycleState === 'post_update_diagnostics'
      || st.lifecycleState === 'rollback_in_progress'
    );
    val = {
      paused,
      countdownActive: st.lifecycleState === 'countdown_active' || st.lifecycleState === 'saving_work',
      maintenanceActive: Boolean(st.active),
      lifecycleState: st.lifecycleState || 'idle',
      targetVersion: st.targetVersion || null,
      remainingSeconds: st.remainingSeconds,
    };
  } catch { /* non-fatal */ }
  pauseCache.set(shared, { at: now, val });
  return val;
}

export function clearUpdatePauseCache(shared = null) {
  if (shared) pauseCache.delete(shared);
  else pauseCache.clear();
}

export function countActiveRequests(db) {
  let active = 0;
  for (const row of db.prepare('SELECT id,pid FROM web_requests').all()) {
    try {
      process.kill(row.pid, 0);
      active++;
    } catch (error) {
      if (error.code === 'ESRCH') db.prepare('DELETE FROM web_requests WHERE id=?').run(row.id);
      else active++;
    }
  }
  return active;
}

// Read-only fast status check avoiding write transactions during pre-auth/unauthenticated floods.
export function checkMaintenanceBlocking(shared, nowMs = Date.now()) {
  if (!shared) return { active: false };
  const file = path.join(shared, 'operations.db');
  if (!fs.existsSync(file)) return { active: false };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=500');
    const hasJobs = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get());
    if (!hasJobs) return { active: false };
    return maintenanceStatus(db, nowMs);
  } catch {
    return { active: false };
  } finally {
    db.close();
  }
}

// Admission and request registration share one transaction with the deployment queue.
// A worker cannot miss a request which entered just before the pause was enabled.
export function admitRequest(shared) {
  const db = openOperations(shared);
  const id = randomUUID();
  try {
    db.exec('BEGIN IMMEDIATE');
    const status = maintenanceStatus(db);
    if (!status.active) db.prepare('INSERT INTO web_requests(id,pid) VALUES(?,?)').run(id, process.pid);
    db.exec('COMMIT');
    return {
      status,
      release: status.active ? null : () => {
        const end = openOperations(shared);
        try { end.prepare('DELETE FROM web_requests WHERE id=?').run(id); }
        finally { end.close(); }
      },
    };
  } finally {
    db.close();
  }
}

export async function drainRequests(db, { noticeMs = 2500, timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  // Give open tabs a polling interval to display the pause before modifying files.
  if (noticeMs) await new Promise(resolve => setTimeout(resolve, noticeMs));
  while (true) {
    if (countActiveRequests(db) === 0) return;
    if (Date.now() >= deadline) throw new Error('Update cancelled: active requests have not finished; try again after uploads complete');
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}
