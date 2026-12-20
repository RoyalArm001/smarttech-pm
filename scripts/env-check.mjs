import fs from 'node:fs';
import path from 'node:path';
import {parseEnv} from 'node:util';
import { inspectEnvReadiness, loadConfig } from '../src/core/config.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';
import { validateDataKeyAgainstEncryptedStore } from '../src/auth/key-validation.mjs';
import { decryptBackupToBuffer } from '../src/db/backup.mjs';

try {
  const args = process.argv.slice(2);
  const allowSetup = args.includes('--setup-ok');
  const positional = args.filter(a => a !== '--setup-ok');
  const [root, fileArg, backup] = positional;
  if (!root) throw Error('Provide APP_ROOT and candidate env file, or use --setup-ok');
  const shared = path.resolve(root, 'shared');
  const file = fileArg || path.join(shared, '.env');
  const env = fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) : {};
  if (allowSetup) {
    const readiness = inspectEnvReadiness(env, shared);
    if (readiness.needsSetup) {
      const cfg = loadConfig({...env, NODE_ENV:'production', SHARED_DIR:shared}, { allowSetupMode: true });
      const items = [...readiness.placeholderKeys, ...readiness.missingKeys, ...readiness.invalidKeys];
      console.log('WARN SETUP_MODE active — configure System & MySQL Setup in Admin Panel (/setup). Pending: ' + (items.join(', ') || 'shared/.env missing') + (cfg.appOrigin ? ' [' + cfg.appOrigin + ']' : ''));
      process.exit(0);
    }
  }
  if (!fs.existsSync(file)) throw Error('Missing candidate env file: ' + file);
  for(const [name,value] of Object.entries(env)) if(/^(EXISTING_|REPLACE_|CHANGE_ME|YOUR_)/i.test(value))throw Error('Placeholder in '+name);
  const cfg=loadConfig({...env,NODE_ENV:'production',SHARED_DIR:shared});
  if(cfg.appOrigin!=='https://bebest.am' || !cfg.cookieSecure)throw Error('Check APP_URL and COOKIE_SECURE');
  if(cfg.mysqlConfig?.database && cfg.mysqlConfig?.user) {
    const db=wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
    let validation;
    try {
      validation = validateDataKeyAgainstEncryptedStore(db, cfg, { sampleOnly: false, checkFilesDisk: true });
    } catch (err) {
      throw new Error('DATA_ENCRYPTION_KEY verification failed: ' + err.message);
    } finally { db.close(); }
    console.log(validation.checked ? 'PASS DATA_ENCRYPTION_KEY authenticated existing encrypted MySQL fields (' + validation.categories.join(', ') + ')' : 'WARN No encrypted records or files to prove key identity. Verify an existing encrypted SQLite backup.');
  } else console.log('WARN MySQL database not yet configured.');
  if(backup) {
    const {plainBuf}=decryptBackupToBuffer(backup,cfg);
    if (plainBuf.subarray(0,16).toString()!=='SQLite format 3\0')throw Error('Unexpected backup format');
    plainBuf.fill(0);
    console.log('PASS BACKUP_ENCRYPTION_KEY authenticated the supplied SQLite recovery backup');
  } else console.log('WARN Backup key not checked against an archive. Supply a known encrypted backup.');
  console.log('PASS Config validation. Verify AUTH_TOKEN_SECRET provenance against the original private backup.');
} catch(error) {
  const field=String(error.message).match(/\b[A-Z][A-Z0-9_]{2,}\b/)?.[0];
  console.error('FAIL configuration or cryptographic proof'+(field?' ('+field+')':'')+'. Check private backup provenance, file permissions and format.');
  process.exitCode=1;
}
