import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';
import { runMigrations } from '../src/migrate.mjs';

const args = new Set(process.argv.slice(2));
const cfg = loadConfig(process.env);
const db = openDatabase(cfg.dbPath);

try {
  const res = runMigrations(db, cfg, { skipBackup: args.has('--skip-backup') });
  console.log(JSON.stringify({ ok: true, ...res }, null, 2));
} finally {
  db.close();
}
