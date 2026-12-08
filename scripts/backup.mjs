import { createEncryptedBackup } from '../src/backup.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';

const kindArg = process.argv.find(a => a.startsWith('--kind='));
const kind = kindArg ? kindArg.split('=')[1] : 'daily';

const cfg = loadConfig(process.env);
const db = openDatabase(cfg.dbPath);

try {
  const res = createEncryptedBackup(db, cfg, { kind, verifyAfter: true });
  console.log(JSON.stringify({ ok: true, ...res }, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exitCode = 1;
} finally {
  db.close();
}
