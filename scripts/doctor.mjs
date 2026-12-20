import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {parseEnv} from 'node:util';
import {fileURLToPath} from 'node:url';
import {inspectEnvReadiness, loadConfig} from '../src/core/config.mjs';
import {assertPasswordRuntimeCompatibility} from '../src/auth/crypto.mjs';
import {MysqlDatabase, wrapMysqlHelpers} from '../src/db/mysql-db.mjs';
import {githubSource} from '../lib/release.mjs';
import {evaluateHealthResponse,healthProbeRequest} from '../lib/health-protocol.mjs';
import {releaseId,verifyInstalled} from '../lib/recovery.mjs';
import {withSnapshot} from '../lib/diagnostics.mjs';
const root=path.resolve(process.argv[2]), shared=path.join(root,'shared'), releases=path.join(root,'releases');
const repo=fileURLToPath(new URL('../',import.meta.url));
let origin=process.env.SMARTTECH_ORIGIN || process.env.APP_URL || 'https://bebest.am';
let failures=0;
function report(level,title,details) {
  if (level==='FAIL') failures++;
  console.log(level+' '+title+' — '+details);
}
async function check(title,fn,remedy,level='FAIL') {
  try { report('PASS',title,await fn()); } catch (err) {
    const lockedPrefix = /\bSETUP_LOCKED\b/.test(String(err?.message || '')) ? 'SETUP_LOCKED — ' : '';
    report(level,title,lockedPrefix+remedy);
  }
}
const readEnv=p=>parseEnv(fs.readFileSync(p,'utf8'));
const readJson=p=>JSON.parse(fs.readFileSync(p,'utf8'));
await check('Node.js',async()=>{await import('node:sqlite'); return process.version+' '+process.execPath;},'Select Node 22.13+ with node:sqlite.');
await check('npm',()=>execFileSync('npm',['--version'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim(),'Activate the Selector environment.','WARN');
await check('CloudLinux runtime',()=>{fs.accessSync(fs.readFileSync(path.join(shared,'node.path'),'utf8').trim(),fs.constants.X_OK);return 'node.path executable';},'Check Selector Node and shared/node.path.','WARN');
const docroot=process.env.SMARTTECH_DOCROOT || path.join(os.homedir(),'bebest.am');
await check('Passenger mapping',()=>{
  const text=fs.readFileSync(path.join(docroot,'.htaccess'),'utf8');
  if (!text.includes(root) || /PassengerStartupFile\s+(?!["']?app\.js\b)/i.test(text)) throw Error();
  return 'application root found in vhost directives; confirm base URI / in Selector';
},'Verify account vhost/Selector app root, Node binary, URI / and app.js. Directives can be provider-managed.','WARN');
await check('Startup file',()=>{const file=path.join(root,'app.js');execFileSync(process.execPath,['--check',file],{stdio:'pipe'});if(!fs.readFileSync(file,'utf8').includes('active.json'))throw Error();return 'CommonJS bootstrap and syntax';},'Restore the SmartTech app.js from the reviewed checkout.');
let config={},cfg,setupModeDetected=false;
const envPath=path.join(shared,'.env');
if (!fs.existsSync(envPath)) {
  setupModeDetected=true;
  cfg=loadConfig({NODE_ENV:'production',SHARED_DIR:shared,APP_URL:origin},{allowSetupMode:true,lenientSmtp:true});
  origin=cfg.appOrigin || origin;
  report('WARN','ENV (Setup Mode)','shared/.env missing — complete System & MySQL Setup in Admin Panel (/setup) after deploy.');
} else {
  await check('ENV',()=>{
    config=readEnv(envPath);
    const readiness=inspectEnvReadiness(config,shared);
    if(readiness.needsSetup) {
      cfg=loadConfig({...config,NODE_ENV:'production',SHARED_DIR:shared},{allowSetupMode:true,lenientSmtp:true});
      origin=cfg.appOrigin || origin;
      setupModeDetected=true;
      const details=[...readiness.placeholderKeys,...readiness.missingKeys,...readiness.invalidKeys].filter(k=>/^[A-Z_0-9]+$/.test(k)).join(', ');
      report('WARN','Setup Mode (Pending MySQL or keys)',details || 'configuration incomplete — open /setup after deploy');
      return 'Setup Mode active ('+(details || 'incomplete .env')+')';
    }
    cfg=loadConfig({...config,NODE_ENV:'production',SHARED_DIR:shared},{lenientSmtp:true});
    origin=cfg.appOrigin || origin;
    if(!cfg.appOrigin || (cfg.appOrigin.startsWith('https://') && !cfg.cookieSecure))throw Error();
    return 'production origin, MySQL configuration, keys and cookies validated';
  },'Recover original key material, check APP_URL, DB_* and secure cookies. Run env-check.mjs for details.');
}
await check('Permissions',()=>{
  if(fs.existsSync(envPath) && process.platform!=='win32' && (fs.statSync(envPath).mode & 0o077))throw Error();
  for (const dir of [shared,releases,path.join(root,'tmp'),cfg?.backupsDir || path.join(shared,'backups')]) fs.accessSync(dir,fs.constants.R_OK|fs.constants.W_OK|fs.constants.X_OK);
  return 'account can access required directories';
},'Use private .env (0600), check account ownership and write/search permissions.');
let active;
await check('Active release',()=>{
  const parsed=readJson(path.join(root,'active.json'));
  if(!parsed || !releaseId.test(parsed.current))throw Error();
  if(!fs.existsSync(path.join(releases,parsed.current,'server.mjs')))throw Error();
  active=parsed.current;
  return active;
},'Missing, corrupted, or dangling active.json. Run: SMARTTECH_ROOT='+root+' bash scripts/recover.sh (auto-selects a verified, schema-compatible release).');
await check('Last healthy pointer',()=>{const m=readJson(path.join(shared,'active.json'));if(!releaseId.test(m.current))throw Error();if(active && m.current!==active)report('WARN','Pointer mismatch','active.json differs from the last healthy release '+m.current);return 'v'+m.version+' '+m.current+' healthy at '+m.healthyAt;},'shared/active.json is created after the next successful health check (v1.3.9+).','WARN');
let schema;
await check('MySQL/MariaDB live DB',()=>{
  if(setupModeDetected) { schema=0; return 'Setup Mode (MySQL pending /setup)'; }
  const db=wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
  try{
    if(db.get('SELECT 1 AS ok')?.ok!==1)throw Error();
    const row=db.get('SELECT MAX(CAST(version AS UNSIGNED)) AS v FROM schema_migrations');
    schema=Number(row?.v || 0);
    assertPasswordRuntimeCompatibility(db);
    return 'connected ('+(db.serverVersion || 'mysql')+'), schema '+schema;
  } finally { db.close(); }
},'Check MySQL host, database, credentials and connectivity in shared/.env.');
const settings=new Map();
await check('Deployment history',()=>withSnapshot(path.join(shared,'operations.db'),db=>{
  for(const row of db.prepare("SELECT key,value FROM settings WHERE key LIKE 'release:%'").all()) settings.set(row.key,JSON.parse(row.value));
  return db.prepare('SELECT id,state FROM jobs ORDER BY id DESC LIMIT 5').all().map(j=>j.id+' '+(['running','queued','failed','done'].includes(j.state)?j.state:'unknown')).join(', ') || 'empty';
}),'Inspect the account deployment journal.','WARN');
const receiptDb={prepare:()=>({get:key=>settings.has(key)?{value:JSON.stringify(settings.get(key))}:undefined})};
const workerFile=path.join(shared,'worker.env');
let worker={};
let source=null;
await check('Release source',()=>{
  if(fs.existsSync(workerFile))worker=readEnv(workerFile);
  source=githubSource(worker.GITHUB_REPOSITORY || 'RoyalArm001/smarttech-pm',worker.GITHUB_TOKEN);
  return 'worker configuration read';
},'Check worker.env repository and permissions.');
let candidates=[];
try {candidates=fs.readdirSync(releases).filter(id=>releaseId.test(id));} catch {}
if(active && !candidates.includes(active))report('FAIL','Installed active release','No matching release directory; run recover.sh to select a verified candidate.');
for(const id of candidates) await check('Release '+id,async()=>{
  if(!source) throw Error();
  const m=await verifyInstalled({shared,releases},id,source,receiptDb);
  if(!setupModeDetected && (schema===undefined || !(schema>=m.schema.min && schema<=m.schema.max))) throw Error();
  return 'v'+m.version+' SHA-256, exact source/build files and '+(setupModeDetected ? 'Setup Mode prerequisites' : 'schema')+' verified';
},'Check release asset access, retained files and schema before recovery.');
await check('Git',()=>{const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',stdio:'pipe'}).trim();return (git('branch','--show-current') || 'detached tag/commit')+' '+git('rev-parse','--short','HEAD');},'Check the repository checkout.','WARN');
await check('Disk',()=>{const s=fs.statfsSync(root);if(s.bavail===0)throw Error();return Math.floor(s.bavail*s.bsize/1048576)+' MiB available (check hosting account quota separately)';},'Free space or increase quota.');
await check('Backups',()=>{const n=fs.readdirSync(cfg?.backupsDir || path.join(shared,'backups')).filter(f=>f.endsWith('.db.gz.enc')).length;if(!n)throw Error();return n+' encrypted backup(s); verify with the original key';},'Locate an off-host verified backup.','WARN');
const logs=[path.join(root,'stderr.log'),path.join(docroot,'error_log'),path.join(root,'logs','error.log'),path.join(shared,'logs','passenger.log')];
await check('Startup errors / Passenger logs',()=>{
  const p=logs.find(f=>fs.statSync(f,{throwIfNoEntry:false})?.isFile());if(!p)throw Error();
  const fd=fs.openSync(p,'r');const buf=Buffer.alloc(65536);
  try{fs.readSync(fd,buf,0,buf.length,Math.max(0,fs.fstatSync(fd).size-buf.length));}finally{fs.closeSync(fd);}
  if(/could not be started|missing active.json|ENOENT|must be at least 32 bytes/i.test(buf.toString()))report('WARN','Startup error signature','Check the latest event time in the private Passenger log.');
  return 'readable '+path.basename(p)+'; raw log content suppressed';
},'Use cPanel Metrics > Errors or request the Passenger app startup error from the host.','WARN');
let healthBody=null;
await check('TLS / HTTP /api/v1/health',async()=>{
  const response=await fetch(origin+'/api/v1/health',{redirect:'error',signal:AbortSignal.timeout(12000)});
  if(response.status!==200 && !(setupModeDetected && response.status===503)){
    report('FAIL','HTTP /api/v1/health','status '+response.status);throw Error();
  }
  healthBody=await response.json();
  if(setupModeDetected && response.status===503) {
    if(healthBody?.status!=='unavailable' && healthBody?.setupMode!==true) throw Error();
    return 'trusted TLS, HTTP 503 (Setup Mode)';
  }
  if(!healthBody?.ok) throw Error();
  return 'trusted TLS, HTTP 200';
},'Verify AutoSSL, vhost, proxy headers and the Passenger process.');
await check('Signed /api/v1/internal/health',async()=>{
  if(!active) throw Error();
  const probe=healthProbeRequest({shared,releases},active,origin,{...config,SHARED_DIR:shared});
  const response=await fetch(probe.url,{headers:probe.headers,redirect:'error',signal:AbortSignal.timeout(12000)});
  let internalBody=null;
  try { internalBody=await response.json(); } catch {}
  const verdict=evaluateHealthResponse(response.status,internalBody,{
    instance:active,
    secure:probe.secure,
    allowSetupMode:setupModeDetected,
    initialSetup:setupModeDetected,
  });
  if(verdict.provisioning || (setupModeDetected && verdict.setupRequired)) {
    return (probe.secure ? 'signed ' : '')+'probe HTTP 503 (Setup Mode instance '+active+')';
  }
  if(!verdict.ready){report('FAIL','HTTP '+probe.url.pathname,'status '+response.status+' ('+verdict.reason+')');throw Error();}
  return (probe.secure ? 'signed ' : '')+'probe verified instance '+active+' (v'+(verdict.version || '?')+')';
},'Verify AUTH_TOKEN_SECRET / setup key, active release and MySQL health on /api/v1/internal/health.');
await check('TLS / HTTP /',async()=>{
  const response=await fetch(origin+'/',{redirect:'manual',signal:AbortSignal.timeout(12000)});
  if((setupModeDetected || healthBody?.setupMode) && response.status===302 && response.headers.get('location')==='/setup') {
    const setupRes=await fetch(origin+'/setup',{redirect:'error',signal:AbortSignal.timeout(12000)});
    if(setupRes.status!==200){report('FAIL','HTTP /setup','status '+setupRes.status);throw Error();}
    await setupRes.body?.cancel();
    return 'trusted TLS, redirects to /setup (HTTP 200)';
  }
  if(response.status!==200){report('FAIL','HTTP /','status '+response.status);throw Error();}
  await response.body?.cancel();
  return 'trusted TLS, HTTP 200';
},'Verify AutoSSL, vhost, proxy headers and the Passenger process.');
process.exitCode=failures?1:0;
