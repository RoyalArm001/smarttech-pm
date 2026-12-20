import { listBackupFiles, verifyEncryptedBackup } from '../src/db/backup.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';

const cfg = loadConfig(process.env, { allowSetupMode: true });
const args = process.argv.slice(2);
const fileArg = args.find(a => !a.startsWith('--'));
const useLatest = args.includes('--latest') || !fileArg;

let target = fileArg;
if (useLatest) {
  const list = listBackupFiles(cfg);
  if (!list.length) {
    console.error(JSON.stringify({ ok: false, error: 'No backup files found' }));
    process.exit(1);
  }
  target = list[0].filePath;
}

let db = null;
if (!cfg.setupMode && cfg.mysqlConfig?.database && cfg.mysqlConfig?.user) {
  db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
}
try {
  const result = verifyEncryptedBackup(target, cfg, db);
  console.log(JSON.stringify({ file: target, ...result }, null, 2));
  if (!result.ok) process.exitCode = 1;
} finally {
  if (db) db.close();
}
