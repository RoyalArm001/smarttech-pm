import { listBackupFiles, verifyEncryptedBackup } from '../src/backup.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';

const cfg = loadConfig(process.env);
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

const db = openDatabase(cfg.dbPath);
try {
  const result = verifyEncryptedBackup(target, cfg, db);
  console.log(JSON.stringify({ file: target, ...result }, null, 2));
  if (!result.ok) process.exitCode = 1;
} finally {
  db.close();
}
