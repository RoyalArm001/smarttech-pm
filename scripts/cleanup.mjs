import { ensureWeeklyBackup } from '../src/backup.mjs';
import { loadConfig } from '../src/config.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/mysql-db.mjs';
import { runStorageCleanup, evaluateAndRecordStorageAlerts } from '../src/storage.mjs';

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
