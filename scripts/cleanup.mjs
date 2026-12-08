import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';
import { runStorageCleanup, evaluateAndRecordStorageAlerts } from '../src/storage.mjs';

const cfg = loadConfig(process.env);
const db = openDatabase(cfg.dbPath);

try {
  const report = runStorageCleanup(db, cfg, { reason: 'cron' });
  const stats = evaluateAndRecordStorageAlerts(db, cfg, { autoCleanupOnCritical: false });
  console.log(JSON.stringify({ ok: true, report, disk: { usedPct: stats.usedPct, protectionLevel: stats.protectionLevel, availableBytes: stats.availableBytes } }, null, 2));
} finally {
  db.close();
}
