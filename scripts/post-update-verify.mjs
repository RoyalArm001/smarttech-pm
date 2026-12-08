import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';
import { runMigrations } from '../src/migrate.mjs';

const updateIdArg = process.argv.find(a => a.startsWith('--update-id='));
const cfg = loadConfig(process.env);
const lockPath = path.join(path.dirname(cfg.dbPath), 'update.lock');
const db = openDatabase(cfg.dbPath);

try {
  let updateId = updateIdArg ? updateIdArg.split('=')[1] : '';
  if (!updateId && fs.existsSync(lockPath)) {
    try { updateId = JSON.parse(fs.readFileSync(lockPath, 'utf8')).updateId || ''; } catch { /* ignore */ }
  }

  const mig = runMigrations(db, cfg, { skipBackup: false });
  const integrity = db.get('PRAGMA integrity_check');
  const fkCheck = db.all('PRAGMA foreign_key_check');

  if (integrity?.integrity_check !== 'ok' || fkCheck.length > 0) {
    if (updateId) {
      db.run("UPDATE system_updates SET status = 'failed', finished_at = datetime('now') WHERE update_id = ?", updateId);
    }
    throw new Error('Post-update DB integrity/FK check failed');
  }

  if (updateId) {
    db.run(
      "UPDATE system_updates SET status = 'completed', finished_at = datetime('now') WHERE update_id = ?",
      updateId
    );
  }
  db.appendAuditLog({
    action: 'system.post_update_verified',
    targetType: 'update',
    targetId: updateId || 'manual',
    status: 'success',
    details: { schemaVersion: mig.currentVersion, appliedCount: mig.appliedCount },
  });

  console.log(JSON.stringify({
    ok: true,
    updateId: updateId || null,
    schemaVersion: mig.currentVersion,
    appliedMigrations: mig.appliedCount,
    integrity: integrity.integrity_check,
  }, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exitCode = 1;
} finally {
  db.close();
  fs.rmSync(lockPath, { force: true });
}
