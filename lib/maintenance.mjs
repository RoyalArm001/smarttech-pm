import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openOperations, isoUtc } from './operations.mjs';

// Only genuine cutover/migration (`install` >= 70%), active `sync` writes (>= 60%), `rollback`, and `recover` block workspace requests.
// Update download, dependency install, build, and staging verification keep the live app operational (N02).
const blockingCondition = "(action IN ('rollback','recover') OR (action='install' AND progress>=70 AND state IN ('running','done','failed')) OR (action='sync' AND progress>=60 AND state IN ('running','done','failed')))";

// Public status contains only safe phase identifiers, never worker logs, paths or errors.
export function maintenanceStatus(db) {
  const job = db.prepare(`SELECT id,action,state,progress,created,finished FROM jobs
    WHERE ${blockingCondition} ORDER BY CASE WHEN state IN ('queued','running') THEN 0 ELSE 1 END, id DESC LIMIT 1`).get();
  if (!job) return { active: false, id: null };
  const pending = ['queued', 'running'].includes(job.state);
  const progress = Math.max(0, Math.min(100, Number(job.progress) || 0));
  const phase = job.state === 'failed' ? 'failed' : !pending ? 'ready'
    : job.state === 'queued' || progress < 10 ? 'preparing'
    : job.action === 'sync' ? 'checking'
    : progress >= 92 ? 'verifying' : progress >= 85 ? 'restarting'
    : progress >= 75 ? 'migrating' : progress >= 70 ? 'backup'
    : 'staging';
  return { active: pending, id: job.id, state: job.state, phase, progress,
    startedAt: isoUtc(job.created), finishedAt: isoUtc(job.finished) };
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
