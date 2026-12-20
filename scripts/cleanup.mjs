import { ensureWeeklyBackup } from '../src/db/backup.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';
import { runStorageCleanup, evaluateAndRecordStorageAlerts } from '../src/storage/storage.mjs';

const cfg = loadConfig(process.env);
const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));

try {
  const weekly = ensureWeeklyBackup(db, cfg);
  const report = runStorageCleanup(db, cfg, { reason: 'cron' });
  const stats = evaluateAndRecordStorageAlerts(db, cfg, { autoCleanupOnCritical: false });
  console.log(JSON.stringify({ ok: true, weekly, report, disk: { usedPct: stats.usedPct, protectionLevel: stats.protectionLevel, availableBytes: stats.availableBytes } }, null, 2));
} finally {
  db.close();
}
