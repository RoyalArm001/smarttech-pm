import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';

// Code rollback safety guard:
// Ensures rolling back application files NEVER destroys newer employee records in the live database.
const updateIdArg = process.argv.find(a => a.startsWith('--update-id='));
const reasonArg = process.argv.find(a => a.startsWith('--reason='));
const cfg = loadConfig(process.env);
const lockPath = path.join(path.dirname(cfg.dbPath), 'update.lock');
const db = openDatabase(cfg.dbPath);

try {
  let updateId = updateIdArg ? updateIdArg.split('=')[1] : '';
  if (!updateId && fs.existsSync(lockPath)) {
    try { updateId = JSON.parse(fs.readFileSync(lockPath, 'utf8')).updateId || ''; } catch { /* ignore */ }
  }

  const integrity = db.get('PRAGMA integrity_check');
  const userCount = db.get('SELECT COUNT(*) AS n FROM users').n;

  if (updateId) {
    db.run(
      "UPDATE system_updates SET status = 'rolled_back', finished_at = datetime('now'), notes = COALESCE(notes, '') || ? WHERE update_id = ?",
      ` | rollback_reason=${reasonArg ? reasonArg.split('=')[1] : 'code_rollback'}`,
      updateId
    );
  }
  db.appendAuditLog({
    action: 'system.code_rollback_db_preserved',
    targetType: 'update',
    targetId: updateId || 'manual',
    status: 'success',
    details: { userCount, integrity: integrity?.integrity_check },
  });

  console.log(JSON.stringify({
    ok: true,
    updateId: updateId || null,
    dbPreserved: true,
    userCount,
    integrity: integrity?.integrity_check,
  }, null, 2));
} finally {
  db.close();
  fs.rmSync(lockPath, { force: true });
}
