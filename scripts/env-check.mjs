import fs from 'node:fs';
import path from 'node:path';
import {parseEnv} from 'node:util';
import {inspectEnvReadiness, loadConfig} from '../src/config.mjs';
import {withSnapshot} from '../lib/diagnostics.mjs';
import {decryptField} from '../src/crypto.mjs';
import {mfaSubkey,piiSubkey} from '../src/auth.mjs';
import {decryptBackupToBuffer} from '../src/backup.mjs';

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
      const cfg = loadConfig({...env, NODE_ENV:'production', SHARED_DIR:shared, DB_PATH:env.DB_PATH || path.join(shared,'data','smarttech.db')}, { allowSetupMode: true });
      const items = [...readiness.placeholderKeys, ...readiness.missingKeys, ...readiness.invalidKeys];
      console.log('WARN SETUP_MODE active — configure System & Database Setup in Admin Panel (/setup). Pending: ' + (items.join(', ') || 'shared/.env missing') + (cfg.appOrigin ? ' [' + cfg.appOrigin + ']' : ''));
      process.exit(0);
    }
  }
  if (!fs.existsSync(file)) throw Error('Missing candidate env file: ' + file);
  for(const [name,value] of Object.entries(env)) if(/^(EXISTING_|REPLACE_|CHANGE_ME|YOUR_)/i.test(value))throw Error('Placeholder in '+name);
  const cfg=loadConfig({...env,NODE_ENV:'production',SHARED_DIR:shared,DB_PATH:env.DB_PATH || path.join(shared,'data','smarttech.db')});
  if(cfg.appOrigin!=='https://bebest.am' || !cfg.cookieSecure)throw Error('Check APP_URL and COOKIE_SECURE');
  if(fs.existsSync(cfg.dbPath)) {
    const authenticated=withSnapshot(cfg.dbPath,db=>{
      let count=0;
      for(const [table,column,id,key,prefix,suffix] of [
        ['employee_profiles','phone_enc','user_id',piiSubkey(cfg),'emp:',''],
        ['employee_profiles','address_enc','user_id',piiSubkey(cfg),'emp:',''],
        ['employee_profiles','emergency_contact_enc','user_id',piiSubkey(cfg),'emp:',''],
        ['users','mfa_secret_enc','id',mfaSubkey(cfg),'user:',''],
        ['users','mfa_pending_secret_enc','id',mfaSubkey(cfg),'user:',':pending'],
      ]) {
        if (!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table,column))continue;
        for(const row of db.prepare('SELECT '+id+' AS id, '+column+' AS value FROM '+table+' WHERE '+column+" LIKE 'enc:v1:%'").iterate()) {
          decryptField(row.value,key,prefix+row.id+suffix);count++;
        }
      }
      return count;
    });
    console.log(authenticated?'PASS DATA_ENCRYPTION_KEY authenticated existing encrypted fields':'WARN No encrypted profile/MFA fields to prove key identity. Verify an existing encrypted document on an isolated restore.');
  } else console.log('WARN No database at configured DB_PATH; verify the original path before activation.');
  if(backup) {
    const {plainBuf}=decryptBackupToBuffer(backup,cfg);
    if (plainBuf.subarray(0,16).toString()!=='SQLite format 3\0')throw Error('Unexpected backup format');
    plainBuf.fill(0);
    console.log('PASS BACKUP_ENCRYPTION_KEY authenticated the supplied SQLite backup');
  } else console.log('WARN Backup key not checked against an archive. Supply a known encrypted backup.');
  console.log('PASS Config validation. Verify AUTH_TOKEN_SECRET provenance against the original private backup.');
} catch(error) {
  const field=String(error.message).match(/\b[A-Z][A-Z0-9_]{2,}\b/)?.[0];
  console.error('FAIL configuration or cryptographic proof'+(field?' ('+field+')':'')+'. Check private backup provenance, file permissions and format.');
  process.exitCode=1;
}
