import { createEncryptedBackup } from '../src/db/backup.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';
import { initializeMysqlSchema, MYSQL_SCHEMA_VERSION } from '../src/db/mysql-schema.mjs';

const args = new Set(process.argv.slice(2));
const cfg = loadConfig(process.env, { lenientSmtp: true });
const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig, { queryTimeoutMs: 120000 }));

try {
  let backup = null;
  if (!args.has('--skip-backup')) {
    backup = createEncryptedBackup(db, cfg, { kind: 'pre_migrate', verifyAfter: true });
  }
  const res = initializeMysqlSchema(db, cfg.mysqlConfig.database);
  console.log(JSON.stringify({
    ok: true,
    engine: 'mysql',
    currentVersion: Number(MYSQL_SCHEMA_VERSION),
    backup: backup ? backup.backupId : null,
    ...res,
  }, null, 2));
} catch (err) {
  const codeTag = err?.code ? ` [${err.code}]` : '';
  console.error(`[MIGRATE_ERROR]${codeTag} ${err?.message || String(err)}`);
  process.exitCode = 1;
} finally {
  db.close();
}
