import { restoreEncryptedBackup } from '../src/db/backup.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { initializeMysqlSchema } from '../src/db/mysql-schema.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';

const args = process.argv.slice(2);
const backupPath = args.find(a => !a.startsWith('--'));
const confirm = args.includes('--confirm');
const forceOverwrite = args.includes('--force-overwrite');

if (!backupPath) {
  console.error('Usage: node scripts/restore.mjs <backup.db.gz.enc> --confirm [--force-overwrite]');
  process.exit(1);
}

const cfg = loadConfig(process.env);
const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig, { queryTimeoutMs: 120000 }));
initializeMysqlSchema(db, cfg.mysqlConfig.database);
try {
  const res = restoreEncryptedBackup(backupPath, cfg, {
    liveDb: db,
    confirm,
    preserveNewerEmployees: !forceOverwrite,
    forceOverwrite,
  });
  console.log(JSON.stringify(res, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exitCode = 1;
} finally {
  db.close();
}
