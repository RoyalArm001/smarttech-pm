import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openOperations, isoUtc } from './operations.mjs';

const actions = "('install','sync','rollback','recover')";
export const MAINTENANCE_MIN_MS = 60_000;

// Public status contains only safe phase identifiers, never worker logs, paths or errors.
export function maintenanceStatus(db, now = Date.now()) {
  const job = db.prepare(`SELECT id,action,state,progress,created,finished FROM jobs
    WHERE action IN ${actions} ORDER BY CASE WHEN state IN ('queued','running') THEN 0 ELSE 1 END, id DESC LIMIT 1`).get();
  if (!job) return { active: false, id: null };
  const started = Date.parse(isoUtc(job.created));
  const finished = Date.parse(isoUtc(job.finished));
  const holdUntil = Math.max(started + MAINTENANCE_MIN_MS, Number.isFinite(finished) ? finished + 5000 : 0);
  const pending = ['queued', 'running'].includes(job.state);
  const progress = Math.max(0, Math.min(100, Number(job.progress) || 0));
  const phase = job.state === 'failed' ? 'failed' : !pending ? 'ready'
    : job.state === 'queued' || progress < 10 ? 'preparing'
    : job.action === 'sync' ? 'checking'
    : progress >= 92 ? 'verifying' : progress >= 85 ? 'restarting'
    : progress >= 72 ? 'migrating' : progress >= 45 ? 'building'
    : progress >= 30 ? 'backup' : 'checking';
  return { active: pending || now < holdUntil, id: job.id, state: job.state, phase, progress,
    startedAt: isoUtc(job.created), holdUntil: new Date(holdUntil).toISOString(),
    remainingSeconds: Math.max(0, Math.ceil((holdUntil - now) / 1000)) };
}

export function readMaintenance(shared) {
  const file = path.join(shared, 'operations.db');
  if (!fs.existsSync(file)) return { active: false, id: null };
  const db = new DatabaseSync(file, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=1000'); return maintenanceStatus(db); }
  finally { db.close(); }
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
    return { status, release: status.active ? null : () => {
      const end = openOperations(shared);
      try { end.prepare('DELETE FROM web_requests WHERE id=?').run(id); }
      finally { end.close(); }
    } };
  } finally { db.close(); }
}

export async function drainRequests(db, { noticeMs = 2500, timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  // Give open tabs a polling interval to display the pause before modifying files.
  if (noticeMs) await new Promise(resolve => setTimeout(resolve, noticeMs));
  while (true) {
    for (const row of db.prepare('SELECT id,pid FROM web_requests').all()) {
      try { process.kill(row.pid, 0); }
      catch (error) { if (error.code === 'ESRCH') db.prepare('DELETE FROM web_requests WHERE id=?').run(row.id); }
    }
    if (!db.prepare('SELECT 1 FROM web_requests LIMIT 1').get()) return;
    if (Date.now() >= deadline) throw new Error('Update cancelled: active requests have not finished; try again after uploads complete');
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}
