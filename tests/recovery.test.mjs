import './isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {execFileSync,spawnSync} from 'node:child_process';
import {withSnapshot} from '../lib/diagnostics.mjs';
import {installation,runWorker} from '../lib/deployment.mjs';
import {openOperations,save} from '../lib/operations.mjs';
import {pack} from '../lib/release.mjs';
import {openDatabase} from '../src/db.mjs';
import {runMigrations} from '../src/migrate.mjs';
import {createEncryptedBackup} from '../src/backup.mjs';
import {loadConfig} from '../src/config.mjs';
import {encryptField} from '../src/crypto.mjs';
import {piiSubkey} from '../src/auth.mjs';
import {root} from './helpers.mjs';
const key=()=>randomBytes(32).toString('hex');
const temp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'sm-recovery-'));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
test('first health failure, idempotent retry, invalid env and authenticated orphan recovery',async t=>{
  const ctx=installation(temp());t.after(()=>fs.rmSync(ctx.root,{force:true,recursive:true}));
  const dbPath=path.join(ctx.shared,'data','configured.db');
  const file=path.join(ctx.shared,'.env');
  const env=['APP_URL=https://bebest.am','DB_PATH='+dbPath,'ADMIN_EMAIL=qa@example.invalid','ADMIN_PASSWORD='+key(),'DATA_ENCRYPTION_KEY='+key(),'AUTH_TOKEN_SECRET='+key(),'BACKUP_ENCRYPTION_KEY='+key()].join('\n');
  fs.writeFileSync(file,env.replace(/DATA_ENCRYPTION_KEY=.+/,'DATA_ENCRYPTION_KEY=EXISTING_'+'x'.repeat(80)));
  const bytes=pack(root),version=JSON.parse(fs.readFileSync(path.join(root,'version.json'))).version;
  const release={version,digest:'sha256:'+sha(bytes)};
  let healthy=false;
  const service={latest:async()=>release,download:async()=>bytes,byVersion:async v=>{assert.equal(v,version);return release;},health:async()=>{if(!healthy)throw Error('Health failure fixture');}};
  await assert.rejects(runWorker(ctx,service,'deploy'),/placeholder/);
  assert.equal(fs.existsSync(dbPath),false);
  fs.writeFileSync(file,env);
  await assert.rejects(runWorker(ctx,service,'deploy'),/retained staged pointer/);
  const pointer=fs.readFileSync(ctx.pointer);
  const id=JSON.parse(pointer).current;
  healthy=true;
  fs.writeFileSync(path.join(ctx.root,'app.js'), '// Stable CommonJS startup file for cPanel Application Manager\nthrow Error("outdated bootstrap");');
  const restart=path.join(ctx.root,'tmp','restart.txt');
  fs.rmSync(restart,{force:true});
  await runWorker(ctx,service,'deploy');
  assert.ok(fs.existsSync(restart),'idempotent deployment must restart a repaired known bootstrap');
  assert.deepEqual(fs.readFileSync(path.join(ctx.root,'app.js')),fs.readFileSync(path.join(ctx.releases,id,'app.js')));
  assert.deepEqual(fs.readFileSync(ctx.pointer),pointer);
  assert.equal(fs.readFileSync(file,'utf8'),env);
  assert.equal(fs.existsSync(ctx.dbPath),false);
  fs.unlinkSync(ctx.pointer);
  await assert.rejects(runWorker(ctx,service,'install'),/Missing active pointer/);
  const asset=path.join(ctx.releases,id,'dist','public','index.html');
  const original=fs.readFileSync(asset);
  fs.appendFileSync(asset,'modified');
  await assert.rejects(runWorker(ctx,service,'recover',id),/modified/);
  assert.equal(fs.existsSync(ctx.pointer),false);
  fs.writeFileSync(asset,original);
  const db=new DatabaseSync(dbPath);
  db.exec('PRAGMA user_version=99');
  await assert.rejects(runWorker(ctx,service,'recover',id),/schema/);
  db.exec('PRAGMA user_version=5');db.close();
  const ops=openOperations(ctx.shared);save(ops,'release:'+id,null);ops.close(); // simulate pre-1.3.6 release
  await runWorker(ctx,service,'recover',id);
  assert.equal(JSON.parse(fs.readFileSync(ctx.pointer)).current,id);
  await assert.rejects(runWorker(ctx,service,'recover',id),/already exists/);
});
test('diagnostics include committed WAL rows without writing the source files',t=>{
  const dir=temp();t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const file=path.join(dir,'test.db'),db=new DatabaseSync(file);
  try{
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE probe(id INTEGER); INSERT INTO probe VALUES(41)");
    const state=()=>Object.fromEntries(fs.readdirSync(dir).map(n=>[n,sha(fs.readFileSync(path.join(dir,n)))]));
    const before=state();
    assert.equal(withSnapshot(file,s=>s.prepare('SELECT id FROM probe').get().id),41);
    assert.deepEqual(state(),before);
  } finally{db.close();}
});
test('installer refuses a lost .env before network or secret generation', {skip:process.platform==='win32'},t=>{
  const home=temp();t.after(()=>fs.rmSync(home,{force:true,recursive:true}));
  const data=path.join(home,'employees-app','shared','data');fs.mkdirSync(data,{recursive:true});
  const file=path.join(data,'smarttech.db');fs.writeFileSync(file,'preserve');
  assert.throws(()=>execFileSync('bash',[path.join(root,'scripts/cpanel-install.sh')],{env:{HOME:home,PATH:process.env.PATH},stdio:'pipe'}),/Recover the original/);
  assert.equal(fs.readFileSync(file,'utf8'),'preserve');assert.equal(fs.existsSync(path.join(data,'..','.env')),false);
});
test('app.js fails closed with clear Passenger diagnostics when active.json, DB_PATH or keys are invalid',t=>{
  const ctx=installation(temp());t.after(()=>fs.rmSync(ctx.root,{force:true,recursive:true}));
  const relId='11111111-1111-4111-8111-111111111111';
  const relDir=path.join(ctx.releases,relId);
  fs.mkdirSync(relDir,{recursive:true});
  fs.copyFileSync(path.join(root,'app.js'),path.join(ctx.root,'app.js'));
  fs.writeFileSync(path.join(relDir,'server.mjs'),'throw new Error("should not reach server");');
  fs.writeFileSync(path.join(ctx.shared,'.env'),['APP_URL=https://bebest.am','DB_PATH='+ctx.dbPath,'DATA_ENCRYPTION_KEY='+key(),'AUTH_TOKEN_SECRET='+key(),'BACKUP_ENCRYPTION_KEY='+key()].join('\n'));
  fs.writeFileSync(ctx.dbPath,'');

  const resMissingPtr=spawnSync(process.execPath,[path.join(ctx.root,'app.js')],{encoding:'utf8'});
  assert.notEqual(resMissingPtr.status,0);
  assert.match(resMissingPtr.stderr,/Missing active\.json/);

  fs.writeFileSync(ctx.pointer,JSON.stringify({current:relId,previous:null}));
  fs.rmSync(ctx.dbPath);
  const resMissingDb=spawnSync(process.execPath,[path.join(ctx.root,'app.js')],{encoding:'utf8'});
  assert.notEqual(resMissingDb.status,0);
  assert.match(resMissingDb.stderr,/Configured production database is missing/);

  fs.writeFileSync(ctx.dbPath,'');
  fs.writeFileSync(path.join(relDir,'server.mjs'),'console.log(JSON.stringify({admin:process.env.ADMIN_PASSWORD??null,hosts:process.env.ALLOWED_HOSTS??null,url:process.env.APP_URL}));');
  const resStaleSelector=spawnSync(process.execPath,[path.join(ctx.root,'app.js')],{
    encoding:'utf8',
    env:{...process.env,ADMIN_PASSWORD:'EXISTING_stale_selector',ALLOWED_HOSTS:'retired.example.invalid',APP_URL:'https://stale.example.invalid'}
  });
  assert.equal(resStaleSelector.status,0,resStaleSelector.stderr);
  assert.deepEqual(JSON.parse(resStaleSelector.stdout.trim()),{admin:null,hosts:null,url:'https://bebest.am'});
});
test('env-check.mjs proves keys offline without leaking secrets and rejects EXISTING_ placeholders',t=>{
  const ctx=installation(temp());t.after(()=>fs.rmSync(ctx.root,{force:true,recursive:true}));
  const kData=key(),kAuth=key(),kBackup=key();
  const envStr=['APP_URL=https://bebest.am','TRUST_PROXY=1','CORS_ORIGINS=https://bebest.am','DB_PATH='+ctx.dbPath,'DATA_ENCRYPTION_KEY='+kData,'AUTH_TOKEN_SECRET='+kAuth,'BACKUP_ENCRYPTION_KEY='+kBackup].join('\n');
  const candidate=path.join(ctx.shared,'.env.candidate');
  fs.writeFileSync(candidate,envStr,{mode:0o600});
  const cfg=loadConfig({NODE_ENV:'production',SHARED_DIR:ctx.shared,DB_PATH:ctx.dbPath,APP_URL:'https://bebest.am',DATA_ENCRYPTION_KEY:kData,AUTH_TOKEN_SECRET:kAuth,BACKUP_ENCRYPTION_KEY:kBackup});
  const db=openDatabase(ctx.dbPath);
  let backupFile;
  try{
    runMigrations(db,cfg,{skipBackup:true});
    db.run("INSERT INTO users (name,email,password_hash,access) VALUES ('Ops','ops@bebest.am','scrypt2$0000000000000000$0000000000000000','admin')");
    db.run("INSERT INTO employee_profiles (user_id,phone_enc,employment_status) VALUES (1,?,'active')",encryptField('+37491000001',piiSubkey(cfg),'emp:1'));
    backupFile=createEncryptedBackup(db,cfg,{kind:'manual',verifyAfter:true}).filePath;
  } finally{db.close();}

  const ok=spawnSync(process.execPath,[path.join(root,'scripts/env-check.mjs'),ctx.root,candidate,backupFile],{encoding:'utf8'});
  assert.equal(ok.status,0,ok.stderr);
  assert.match(ok.stdout,/PASS DATA_ENCRYPTION_KEY/);
  assert.match(ok.stdout,/PASS BACKUP_ENCRYPTION_KEY/);
  assert.equal(ok.stdout.includes(kData),false);
  assert.equal(ok.stdout.includes(kAuth),false);
  assert.equal(ok.stdout.includes(kBackup),false);

  const bad=path.join(ctx.shared,'.env.bad');
  fs.writeFileSync(bad,envStr.replace(kData,'EXISTING_'+kData.slice(9)));
  const failPlaceholder=spawnSync(process.execPath,[path.join(root,'scripts/env-check.mjs'),ctx.root,bad,backupFile],{encoding:'utf8'});
  assert.notEqual(failPlaceholder.status,0);
  assert.match(failPlaceholder.stderr,/DATA_ENCRYPTION_KEY/);
  assert.equal(failPlaceholder.stderr.includes(kData.slice(9)),false);
});
test('doctor.mjs runs strictly read-only, reports missing active.json & placeholders without leaking secrets',t=>{
  const ctx=installation(temp());t.after(()=>fs.rmSync(ctx.root,{force:true,recursive:true}));
  const kData=key(),kAuth=key(),kBackup=key();
  const envFile=path.join(ctx.shared,'.env');
  fs.writeFileSync(envFile,['APP_URL=https://bebest.am','DB_PATH='+ctx.dbPath,'DATA_ENCRYPTION_KEY=EXISTING_'+kData.slice(9),'AUTH_TOKEN_SECRET='+kAuth,'BACKUP_ENCRYPTION_KEY='+kBackup].join('\n'),{mode:0o600});
  const db=openDatabase(ctx.dbPath);db.raw.exec('CREATE TABLE t(x INT); INSERT INTO t VALUES(1);');db.close();
  const ops=openOperations(ctx.shared);ops.close();
  const hookDir=temp();t.after(()=>fs.rmSync(hookDir,{force:true,recursive:true}));
  const offlineHook=path.join(hookDir,'offline-fetch.mjs');
  fs.writeFileSync(offlineHook,`globalThis.fetch = async (u) => { if (String(u).includes('/api/v1/health') || String(u).startsWith('https://bebest.am/')) return new Response('500 Simulated offline Passenger error', { status: 500 }); throw new Error('Network disabled in test'); };`);

  const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).map(e=>{
    const p=path.join(dir,e.name);
    return e.isDirectory()?[e.name,walk(p)]:[e.name,sha(fs.readFileSync(p))];
  });
  const before=walk(ctx.root);
  const res=spawnSync(process.execPath,[path.join(root,'scripts/doctor.mjs'),ctx.root],{
    encoding:'utf8',
    env:{...process.env,SMARTTECH_DOCROOT:path.join(ctx.root,'docroot'),NODE_OPTIONS:'--import='+pathToFileURL(offlineHook).href},
  });
  assert.equal(res.status,1);
  assert.match(res.stdout,/FAIL Active release/);
  assert.match(res.stdout,/FAIL Placeholder settings — DATA_ENCRYPTION_KEY/);
  assert.match(res.stdout,/FAIL HTTP \/api\/v1\/health — status 500/);
  assert.equal(res.stdout.includes(kAuth),false);
  assert.equal(res.stdout.includes(kBackup),false);
  assert.deepEqual(walk(ctx.root),before,'doctor.mjs must remain strictly read-only');
});
