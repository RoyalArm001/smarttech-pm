import fs from 'node:fs';
import { loadConfig } from '../src/core/config.mjs';
import { createEncryptedBackup } from '../src/db/backup.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';
import { migrateSqliteToMysql } from '../src/db/mysql-migrate.mjs';

function parseArgs(argv) {
  let sqlitePath = '';
  let dryRun = false;
  let confirm = false;
  let skipBackup = false;
  let conflictMode = 'fail';
  let jsonOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') dryRun = true;
    else if (a === '--confirm') confirm = true;
    else if (a === '--skip-backup') skipBackup = true;
    else if (a === '--json') jsonOnly = true;
    else if (a.startsWith('--sqlite=')) sqlitePath = a.slice(9);
    else if (a === '--sqlite' && argv[i + 1]) sqlitePath = argv[++i];
    else if (a.startsWith('--conflict-mode=')) conflictMode = a.slice(16);
    else if (!a.startsWith('--') && !sqlitePath) sqlitePath = a;
  }
  return { sqlitePath, dryRun, confirm, skipBackup, conflictMode, jsonOnly };
}

const args = parseArgs(process.argv.slice(2));
const cfg = loadConfig(process.env, { allowSetupMode: true });
const sourcePath = args.sqlitePath || cfg.dbPath;

if (!sourcePath || !fs.existsSync(sourcePath)) {
  console.error(JSON.stringify({ ok: false, error: `SQLite file not found: ${sourcePath}` }));
  process.exit(2);
}

if (!cfg.mysqlConfig?.database || !cfg.mysqlConfig?.user) {
  console.error(JSON.stringify({ ok: false, error: 'Configure DB_HOST, DB_NAME, DB_USER, DB_PASSWORD in environment before migrating.' }));
  process.exit(2);
}

if (!args.dryRun && !args.confirm) {
  args.dryRun = true;
}

const rawMysql = new MysqlDatabase(cfg.mysqlConfig);
const mysqlDb = wrapMysqlHelpers(rawMysql);

try {
  let preBackup = null;
  if (!args.dryRun && !args.skipBackup) {
    const hasUsers = Boolean(mysqlDb.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'users'"));
    if (hasUsers && cfg.backupKey) {
      const bk = createEncryptedBackup(mysqlDb, cfg, { kind: 'pre_migrate', verifyAfter: true });
      preBackup = { backupId: bk.backupId, sha256: bk.sha256, verified: bk.verified };
    }
  }
  const result = migrateSqliteToMysql(sourcePath, mysqlDb, cfg, {
    dryRun: args.dryRun,
    conflictMode: args.conflictMode,
  });
  console.log(JSON.stringify({ ...result, preBackup }, null, 2));
  if (!result.ok) process.exitCode = 1;
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message, code: err.code || undefined }, null, 2));
  process.exitCode = 1;
} finally {
  mysqlDb.close();
}
