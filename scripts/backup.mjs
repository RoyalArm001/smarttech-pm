import { applyRetentionPolicy, createEncryptedBackup } from '../src/db/backup.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';

const kindArg = process.argv.find(a => a.startsWith('--kind='));
const rawKind = kindArg ? kindArg.split('=')[1] : 'weekly';
const kind = rawKind === 'daily' ? 'weekly' : rawKind;

const cfg = loadConfig(process.env, { lenientSmtp: true });
const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig, { queryTimeoutMs: 120000 }));

try {
  const res = createEncryptedBackup(db, cfg, { kind, verifyAfter: true });
  let pruned = null;
  if (kind === 'weekly' && res.verified) {
    pruned = applyRetentionPolicy(cfg, kind, { db, replacementVerified: true, replacementBackupId: res.backupId }).deleted;
  }
  console.log(JSON.stringify({ ok: true, ...res, pruned }, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, phase: 'backup', error: err.message,
    table: err.table || null, constraint: err.constraint || null }));
  process.exitCode = 1;
} finally {
  db.close();
}
