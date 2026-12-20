import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/core/config.mjs';
import { utcNowSql } from '../src/db/db.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';

// Code rollback safety guard:
// Ensures rolling back application files NEVER destroys newer employee records in the live MySQL database.
const updateIdArg = process.argv.find(a => a.startsWith('--update-id='));
const reasonArg = process.argv.find(a => a.startsWith('--reason='));
const cfg = loadConfig(process.env);
const lockPath = path.join(cfg.sharedDir || cfg.dataRoot, 'update.lock');
const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));

try {
  let updateId = updateIdArg ? updateIdArg.split('=')[1] : '';
  if (!updateId && fs.existsSync(lockPath)) {
    try { updateId = JSON.parse(fs.readFileSync(lockPath, 'utf8')).updateId || ''; } catch { /* ignore */ }
  }

  const healthy = db.get('SELECT 1 AS ok')?.ok === 1;
  const userCount = Number(db.get('SELECT COUNT(*) AS n FROM users').n || 0);

  if (updateId) {
    db.run(
      "UPDATE system_updates SET status = 'rolled_back', finished_at = ?, notes = CONCAT(COALESCE(notes, ''), ?) WHERE update_id = ?",
      utcNowSql(),
      ` | rollback_reason=${reasonArg ? reasonArg.split('=')[1] : 'code_rollback'}`,
      updateId
    );
  }
  db.appendAuditLog({
    action: 'system.code_rollback_db_preserved',
    targetType: 'update',
    targetId: updateId || 'manual',
    status: 'success',
    details: { userCount, integrity: healthy ? 'ok' : 'error' },
  });

  console.log(JSON.stringify({
    ok: true,
    updateId: updateId || null,
    dbPreserved: true,
    userCount,
    integrity: healthy ? 'ok' : 'error',
  }, null, 2));
} finally {
  db.close();
  fs.rmSync(lockPath, { force: true });
}
