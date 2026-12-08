import { restoreEncryptedBackup } from '../src/backup.mjs';
import { loadConfig } from '../src/config.mjs';

const args = process.argv.slice(2);
const backupPath = args.find(a => !a.startsWith('--'));
const confirm = args.includes('--confirm');
const forceOverwrite = args.includes('--force-overwrite');

if (!backupPath) {
  console.error('Usage: node scripts/restore.mjs <backup.db.gz.enc> --confirm [--force-overwrite]');
  process.exit(1);
}

const cfg = loadConfig(process.env);
try {
  const res = restoreEncryptedBackup(backupPath, cfg, {
    confirm,
    preserveNewerEmployees: !forceOverwrite,
    forceOverwrite,
  });
  console.log(JSON.stringify(res, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
}
