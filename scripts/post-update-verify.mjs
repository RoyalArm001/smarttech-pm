import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/core/config.mjs';
import { utcNowSql } from '../src/db/db.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';
import { initializeMysqlSchema, MYSQL_SCHEMA_VERSION } from '../src/db/mysql-schema.mjs';

const updateIdArg = process.argv.find(a => a.startsWith('--update-id='));
const cfg = loadConfig(process.env);
const lockPath = path.join(cfg.sharedDir || cfg.dataRoot, 'update.lock');
const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));

try {
  let updateId = updateIdArg ? updateIdArg.split('=')[1] : '';
  if (!updateId && fs.existsSync(lockPath)) {
    try { updateId = JSON.parse(fs.readFileSync(lockPath, 'utf8')).updateId || ''; } catch { /* ignore */ }
  }

  const mig = initializeMysqlSchema(db, cfg.mysqlConfig.database);
  const ping = db.get('SELECT 1 AS healthy');

  if (ping?.healthy !== 1) {
    if (updateId) {
      db.run("UPDATE system_updates SET status = 'failed', finished_at = ? WHERE update_id = ?", utcNowSql(), updateId);
    }
    throw new Error('Post-update MySQL connectivity check failed');
  }

  if (updateId) {
    db.run(
      "UPDATE system_updates SET status = 'completed', finished_at = ? WHERE update_id = ?",
      utcNowSql(),
      updateId
    );
  }
  db.appendAuditLog({
    action: 'system.post_update_verified',
    targetType: 'update',
    targetId: updateId || 'manual',
    status: 'success',
    details: { schemaVersion: Number(MYSQL_SCHEMA_VERSION), tablesCount: mig.tablesCount },
  });

  console.log(JSON.stringify({
    ok: true,
    updateId: updateId || null,
    engine: 'mysql',
    schemaVersion: Number(MYSQL_SCHEMA_VERSION),
    tablesCount: mig.tablesCount,
    integrity: 'ok',
  }, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exitCode = 1;
} finally {
  db.close();
  fs.rmSync(lockPath, { force: true });
}
