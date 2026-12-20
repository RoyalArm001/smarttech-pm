import { diagnosticHealth } from '../helpers/diagnostic-health.mjs';
import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {execFileSync,spawnSync} from 'node:child_process';
import {withSnapshot} from '../../lib/diagnostics.mjs';
import {installation,runWorker} from '../../lib/deployment.mjs';
import {openOperations,save} from '../../lib/operations.mjs';
import {pack} from '../../lib/release.mjs';
import {nextPatchVersion} from '../../lib/versioning.mjs';
import {MysqlDatabase, wrapMysqlHelpers} from '../../src/db/mysql-db.mjs';
import {initializeMysqlSchema} from '../../src/db/mysql-schema.mjs';
import {createEncryptedBackup} from '../../src/db/backup.mjs';
import {loadConfig} from '../../src/core/config.mjs';
import {encryptField} from '../../src/auth/crypto.mjs';
import {piiSubkey} from '../../src/auth/auth.mjs';
import {createTestMysqlDb, root, start} from '../helpers/helpers.mjs';
const key=()=>randomBytes(32).toString('hex');
const temp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'sm-recovery-'));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
test('first health failure, idempotent retry, invalid env and authenticated orphan recovery',async t=>{
  const ctx=installation(temp());
  const mysql=createTestMysqlDb('rec1');
  t.after(()=>{mysql.drop();fs.rmSync(ctx.root,{force:true,recursive:true});});
  const file=path.join(ctx.shared,'.env');
  const env=['APP_URL=https://bebest.am','DB_TYPE=mysql','DB_HOST='+mysql.host,'DB_PORT='+mysql.port,'DB_NAME='+mysql.database,'DB_USER='+mysql.user,'DB_PASSWORD='+mysql.password,'SETUP_LOCKED=1','ADMIN_EMAIL=qa@example.invalid','ADMIN_PASSWORD='+key(),'DATA_ENCRYPTION_KEY='+key(),'AUTH_TOKEN_SECRET='+key(),'BACKUP_ENCRYPTION_KEY='+key()].join('\n');
  fs.writeFileSync(file,env.replace(/DATA_ENCRYPTION_KEY=.+/,'DATA_ENCRYPTION_KEY=EXISTING_'+'x'.repeat(80)));
  const bytes=pack(root),version=JSON.parse(fs.readFileSync(path.join(root,'version.json'))).version;
  const release={version,digest:'sha256:'+sha(bytes)};
  let healthy=false;
  const service={latest:async()=>release,download:async()=>bytes,byVersion:async v=>{assert.equal(v,version);return release;},health:async()=>{if(!healthy)throw Error('Health failure fixture');}};
  // A locked installation must reject lost keys, never reactivate Setup Mode.
  await assert.rejects(runWorker(ctx,service,'deploy'),/SETUP_LOCKED/);
  assert.equal(fs.existsSync(ctx.pointer),false);
  assert.equal(fs.existsSync(ctx.dbPath),false);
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
  const asset=path.join(ctx.releases,id,'dist','public','index.html');
  const original=fs.readFileSync(asset);
  fs.appendFileSync(asset,'modified');
  // Automatic restoration refuses a modified release and never invents a pointer.
  await assert.rejects(runWorker(ctx,service,'install'),/No verified release is compatible[\s\S]*modified/);
  assert.equal(fs.existsSync(ctx.pointer),false);
  await assert.rejects(runWorker(ctx,service,'recover',id),/modified/);
  assert.equal(fs.existsSync(ctx.pointer),false);
  fs.writeFileSync(asset,original);
  const mdb=wrapMysqlHelpers(new MysqlDatabase({host:mysql.host,port:mysql.port,database:mysql.database,user:mysql.user,password:mysql.password}));
  initializeMysqlSchema(mdb,mysql.database);
  mdb.run("INSERT INTO schema_migrations (version, name, checksum) VALUES ('099', 'future', 'x')");
  await assert.rejects(runWorker(ctx,service,'recover',id),/schema/);
  mdb.run("DELETE FROM schema_migrations WHERE version = '099'");
  mdb.close();
  const ops=openOperations(ctx.shared);save(ops,'release:'+id,null);ops.close(); // simulate pre-1.3.6 release
  await runWorker(ctx,service,'recover',id);
  assert.equal(JSON.parse(fs.readFileSync(ctx.pointer)).current,id);
  await assert.rejects(runWorker(ctx,service,'recover',id),/already exists/);
});
function versioned(version) {
  const b=JSON.parse(pack(root));
  for (const name of ['version.json','package.json','package-lock.json']) {
    const data=JSON.parse(Buffer.from(b.files[name],'base64'));
    data.version=version; if (data.packages) data.packages[''].version=version;
    b.files[name]=Buffer.from(JSON.stringify(data)).toString('base64');
  }
  const bytes=Buffer.from(JSON.stringify(b));
  return {bytes,release:{version,digest:'sha256:'+sha(bytes)}};
}
test('lost active.json: app.js serves last healthy release, deploy/update restore it, failed updates keep it',async t=>{
  const ctx=installation(temp());
  const mysql=createTestMysqlDb('rec2');
  let server;
  t.after(async()=>{await server?.stop();mysql.drop();fs.rmSync(ctx.root,{force:true,recursive:true});});
  const envFile=path.join(ctx.shared,'.env');
  const env=['APP_URL=https://bebest.am','TRUST_PROXY=1','DB_TYPE=mysql','DB_HOST='+mysql.host,'DB_PORT='+mysql.port,'DB_NAME='+mysql.database,'DB_USER='+mysql.user,'DB_PASSWORD='+mysql.password,'SETUP_LOCKED=1','ADMIN_EMAIL=qa@example.invalid','ADMIN_PASSWORD='+key(),'DATA_ENCRYPTION_KEY='+key(),'AUTH_TOKEN_SECRET='+key(),'BACKUP_ENCRYPTION_KEY='+key()].join('\n');
  fs.writeFileSync(envFile,env,{mode:0o600});
  const base=JSON.parse(fs.readFileSync(path.join(root,'version.json'))).version;
  const v1=versioned(base),v2=versioned(nextPatchVersion(base));
  const byVer=new Map([[v1.release.version,v1],[v2.release.version,v2]]);
  let latest=v1,failNew=false;
  const versionOf=id=>JSON.parse(fs.readFileSync(path.join(ctx.releases,id,'version.json'))).version;
  const service={latest:async()=>latest.release,download:async r=>byVer.get(r.version).bytes,byVersion:async v=>byVer.get(v).release,
    health:async(c,id)=>{if(failNew && versionOf(id)===v2.release.version)throw Error('Health failure fixture');}};
  const pointer=()=>JSON.parse(fs.readFileSync(ctx.pointer,'utf8'));
  const mirror=()=>JSON.parse(fs.readFileSync(path.join(ctx.shared,'active.json'),'utf8'));
  const events=()=>{const ops=openOperations(ctx.shared);try{return ops.prepare('SELECT message FROM events ORDER BY id').all().map(r=>r.message);}finally{ops.close();}};

  // 1. Fresh install records the last healthy pointer outside the application-root files.
  await runWorker(ctx,service,'deploy');
  const first=pointer().current;
  assert.equal(mirror().current,first);
  assert.equal(mirror().version,base);

  // 2. Reproduce the production incident & similar failures: missing, 0-byte/corrupt, or dangling active.json
  //    (plus missing tmp/logs dirs). app.js still starts the last healthy release from shared/active.json,
  //    and maintenance.mjs (daily-backup / cleanup) also keeps working via shared/active.json.
  for (const badState of ['missing', '', '{broken-json', JSON.stringify({current:'99999999-9999-4999-8999-999999999999'})]) {
    if (badState === 'missing') fs.rmSync(ctx.pointer,{force:true});
    else fs.writeFileSync(ctx.pointer,badState);
    fs.rmSync(path.join(ctx.root,'tmp'),{recursive:true,force:true});
    fs.rmSync(path.join(ctx.shared,'logs'),{recursive:true,force:true});
    server=await start(path.join(ctx.root,'app.js'),{});
    const live=await diagnosticHealth(server.url,ctx,{'X-Forwarded-Proto':'https'});
    assert.equal(live.status,200);
    assert.equal((await live.json()).instance,first);
    await server.stop();server=undefined;
  }
  const maintRes=spawnSync(process.execPath,[path.join(root,'scripts/maintenance.mjs'),'cleanup',ctx.root],{encoding:'utf8'});
  assert.equal(maintRes.status,0,maintRes.stderr);

  // 2b. recover reconciles stale running/queued jobs, archives corrupt active.json, and recovers staged-only verified releases.
  fs.writeFileSync(ctx.pointer,'{corrupt');
  fs.rmSync(path.join(ctx.shared,'active.json'),{force:true});
  const opsStale=openOperations(ctx.shared);
  opsStale.prepare("INSERT INTO jobs(action,actor,state,step) VALUES ('install','crashed-worker','running','Interrupted')").run();
  save(opsStale,'stagedOnly:'+first,true);
  opsStale.close();
  await runWorker(ctx,service,'recover');
  assert.equal(pointer().current,first);
  assert.equal(mirror().current,first);
  assert.ok(fs.readdirSync(path.join(ctx.shared,'backups','bootstrap')).length>=1);

  // 3. deploy.sh restores active.json from the verified release (no manual UUID needed).
  fs.unlinkSync(ctx.pointer);
  await runWorker(ctx,service,'deploy');
  assert.equal(pointer().current,first);
  assert.ok(events().some(m=>m.startsWith('Restored active.json to v'+base)));

  // 4. Both pointer files lost and a corrupted extra release present: update.sh (install) skips the
  //    corrupted directory, restores the verified one and recreates the mirror.
  fs.unlinkSync(ctx.pointer);fs.unlinkSync(path.join(ctx.shared,'active.json'));
  const broken=path.join(ctx.releases,'22222222-2222-4222-8222-222222222222');
  fs.mkdirSync(broken);fs.writeFileSync(path.join(broken,'version.json'),JSON.stringify({version:base}));
  await runWorker(ctx,service,'install');
  assert.equal(pointer().current,first);
  assert.equal(mirror().current,first);
  fs.rmSync(broken,{recursive:true});

  // 5. A failed update restores the previous pointer; active.json and the healthy mirror never point to nothing.
  latest=v2;failNew=true;
  await assert.rejects(runWorker(ctx,service,'deploy'),/previous state restored/);
  assert.equal(pointer().current,first);
  assert.equal(mirror().current,first);

  // 6. Successful update moves both pointers forward and keeps the previous release for rollback.
  failNew=false;
  await runWorker(ctx,service,'deploy');
  const second=pointer();
  assert.equal(versionOf(second.current),v2.release.version);
  assert.equal(second.previous,first);
  assert.equal(mirror().current,second.current);

  // 7. Without a schema-compatible verified release nothing is activated and the database is untouched.
  fs.unlinkSync(ctx.pointer);fs.unlinkSync(path.join(ctx.shared,'active.json'));
  const mdb=wrapMysqlHelpers(new MysqlDatabase({host:mysql.host,port:mysql.port,database:mysql.database,user:mysql.user,password:mysql.password}));
  mdb.run("INSERT INTO schema_migrations (version, name, checksum) VALUES ('099', 'future', 'x')");
  mdb.close();
  await assert.rejects(runWorker(ctx,service,'deploy'),/No verified release is compatible/);
  assert.equal(fs.existsSync(ctx.pointer),false);
  const check=wrapMysqlHelpers(new MysqlDatabase({host:mysql.host,port:mysql.port,database:mysql.database,user:mysql.user,password:mysql.password}));
  assert.equal(Number(check.get('PRAGMA user_version').user_version),99);check.close();
  assert.equal(fs.readFileSync(envFile,'utf8'),env);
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
  const shared=path.join(home,'employees-app','shared');fs.mkdirSync(shared,{recursive:true});
  const file=path.join(shared,'operations.db');fs.writeFileSync(file,'preserve');
  assert.throws(()=>execFileSync('bash',[path.join(root,'scripts/cpanel-install.sh')],{env:{HOME:home,PATH:process.env.PATH},stdio:'pipe'}),/Recover the original/);
  assert.equal(fs.readFileSync(file,'utf8'),'preserve');assert.equal(fs.existsSync(path.join(shared,'.env')),false);
});
test('app.js fails closed with clear Passenger diagnostics when active.json is missing, handles Setup Mode & scrubs selector env',t=>{
  const ctx=installation(temp());
  const mysql=createTestMysqlDb('rec3');
  t.after(()=>{mysql.drop();fs.rmSync(ctx.root,{force:true,recursive:true});});
  const relId='11111111-1111-4111-8111-111111111111';
  const relDir=path.join(ctx.releases,relId);
  fs.mkdirSync(relDir,{recursive:true});
  fs.copyFileSync(path.join(root,'app.js'),path.join(ctx.root,'app.js'));
  fs.writeFileSync(path.join(relDir,'server.mjs'),'throw new Error("should not reach server");');
  fs.writeFileSync(path.join(ctx.shared,'.env'),['APP_URL=https://bebest.am','DB_TYPE=mysql','DB_HOST='+mysql.host,'DB_PORT='+mysql.port,'DB_NAME='+mysql.database,'DB_USER='+mysql.user,'DB_PASSWORD='+mysql.password,'DATA_ENCRYPTION_KEY='+key(),'AUTH_TOKEN_SECRET='+key(),'BACKUP_ENCRYPTION_KEY='+key()].join('\n'));

  const resMissingPtr=spawnSync(process.execPath,[path.join(ctx.root,'app.js')],{encoding:'utf8'});
  assert.notEqual(resMissingPtr.status,0);
  assert.match(resMissingPtr.stderr,/Missing active\.json/);

  fs.writeFileSync(ctx.pointer,JSON.stringify({current:relId,previous:null}));
  fs.writeFileSync(path.join(ctx.shared,'.env'),['APP_URL=https://bebest.am','DB_TYPE=mysql','DATA_ENCRYPTION_KEY='+key(),'AUTH_TOKEN_SECRET='+key(),'BACKUP_ENCRYPTION_KEY='+key()].join('\n'));
  fs.writeFileSync(path.join(relDir,'server.mjs'),'console.log(JSON.stringify({setupMode:process.env.SMARTTECH_SETUP_MODE??null,admin:process.env.ADMIN_PASSWORD??null,hosts:process.env.ALLOWED_HOSTS??null,url:process.env.APP_URL}));');
  const resStaleSelector=spawnSync(process.execPath,[path.join(ctx.root,'app.js')],{
    encoding:'utf8',
    env:{...process.env,ADMIN_PASSWORD:'EXISTING_stale_selector',ALLOWED_HOSTS:'retired.example.invalid',APP_URL:'https://stale.example.invalid'}
  });
  assert.equal(resStaleSelector.status,0,resStaleSelector.stderr);
  assert.deepEqual(JSON.parse(resStaleSelector.stdout.trim()),{setupMode:'1',admin:null,hosts:null,url:'https://bebest.am'});
});
test('env-check.mjs proves keys against MySQL and encrypted SQLite backup without leaking secrets and rejects EXISTING_ placeholders',t=>{
  const ctx=installation(temp());
  const mysql=createTestMysqlDb('rec4');
  t.after(()=>{mysql.drop();fs.rmSync(ctx.root,{force:true,recursive:true});});
  const kData=key(),kAuth=key(),kBackup=key();
  const envStr=['APP_URL=https://bebest.am','TRUST_PROXY=1','CORS_ORIGINS=https://bebest.am','DB_TYPE=mysql','DB_HOST='+mysql.host,'DB_PORT='+mysql.port,'DB_NAME='+mysql.database,'DB_USER='+mysql.user,'DB_PASSWORD='+mysql.password,'DATA_ENCRYPTION_KEY='+kData,'AUTH_TOKEN_SECRET='+kAuth,'BACKUP_ENCRYPTION_KEY='+kBackup].join('\n');
  const candidate=path.join(ctx.shared,'.env.candidate');
  fs.writeFileSync(candidate,envStr,{mode:0o600});
  const cfg=loadConfig({NODE_ENV:'production',SHARED_DIR:ctx.shared,...mysql.env,APP_URL:'https://bebest.am',DATA_ENCRYPTION_KEY:kData,AUTH_TOKEN_SECRET:kAuth,BACKUP_ENCRYPTION_KEY:kBackup});
  const db=wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
  let backupFile;
  try{
    initializeMysqlSchema(db,mysql.database);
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
  fs.writeFileSync(envFile,['APP_URL=https://bebest.am','DB_TYPE=mysql','DB_HOST=127.0.0.1','DB_PORT=3307','DB_NAME=pending','DB_USER=pending','DB_PASSWORD=pending','DATA_ENCRYPTION_KEY=EXISTING_'+kData.slice(9),'AUTH_TOKEN_SECRET='+kAuth,'BACKUP_ENCRYPTION_KEY='+kBackup].join('\n'),{mode:0o600});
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
  assert.match(res.stdout,/WARN Setup Mode \(Pending MySQL or keys\) — DATA_ENCRYPTION_KEY/);
  assert.match(res.stdout,/FAIL HTTP \/api\/v1\/health — status 500/);
  assert.equal(res.stdout.includes(kAuth),false);
  assert.equal(res.stdout.includes(kBackup),false);
  assert.deepEqual(walk(ctx.root),before,'doctor.mjs must remain strictly read-only');
});

test('N01: doctor.mjs verifies dynamic APP_URL via signed /api/v1/internal/health in Setup Mode', t => {
  const ctx = installation(temp());
  t.after(() => fs.rmSync(ctx.root, { force: true, recursive: true }));
  const kAuth = key();
  const relId = randomUUID();
  const relDir = path.join(ctx.releases, relId);
  fs.mkdirSync(path.join(relDir, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(root, 'lib', 'health-protocol.mjs'), path.join(relDir, 'lib', 'health-protocol.mjs'));
  fs.writeFileSync(path.join(relDir, 'server.mjs'), '// test stub\n');
  fs.writeFileSync(path.join(ctx.root, 'active.json'), JSON.stringify({ current: relId }));

  const envFile = path.join(ctx.shared, '.env');
  fs.writeFileSync(envFile, [
    'APP_URL=https://pm.example.test',
    'DB_TYPE=mysql',
    'DB_HOST=',
    'DB_PORT=3307',
    'DB_NAME=',
    'DB_USER=',
    'DB_PASSWORD=',
    'DATA_ENCRYPTION_KEY=' + key(),
    'AUTH_TOKEN_SECRET=' + kAuth,
    'BACKUP_ENCRYPTION_KEY=' + key(),
  ].join('\n'), { mode: 0o600 });
  const ops = openOperations(ctx.shared);
  ops.close();

  const hookDir = temp();
  t.after(() => fs.rmSync(hookDir, { force: true, recursive: true }));
  const mockHook = path.join(hookDir, 'doctor-fetch.mjs');
  fs.writeFileSync(mockHook, `
    import { verifyHealthProbe } from ${JSON.stringify(pathToFileURL(path.join(root, 'lib', 'health-protocol.mjs')).href)};
    import { parseKeyMaterial } from ${JSON.stringify(pathToFileURL(path.join(root, 'src', 'core', 'config.mjs')).href)};
    const authKey = parseKeyMaterial(${JSON.stringify(kAuth)}, 'AUTH_TOKEN_SECRET');
    globalThis.fetch = async (u, init = {}) => {
      const url = new URL(String(u));
      if (url.origin !== 'https://pm.example.test') throw new Error('Unexpected origin: ' + url.origin);
      if (url.pathname === '/api/v1/health') {
        // Public health never exposes instance ID; Setup Mode returns 503
        return new Response(JSON.stringify({ ok: false, status: 'unavailable' }), { status: 503 });
      }
      if (url.pathname === '/api/v1/internal/health') {
        const lowerHeaders = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
        const okSig = verifyHealthProbe(authKey, { method: 'GET', headers: lowerHeaders }, url);
        if (!okSig) return new Response('unauthorized', { status: 401 });
        return new Response(JSON.stringify({ ok: false, status: 'setup_required', setupMode: true, instance: ${JSON.stringify(relId)} }), { status: 503 });
      }
      if (url.pathname === '/') {
        return new Response('', { status: 302, headers: { location: '/setup' } });
      }
      if (url.pathname === '/setup') {
        return new Response('setup page', { status: 200 });
      }
      throw new Error('Unexpected URL: ' + url.href);
    };
  `);

  const res = spawnSync(process.execPath, [path.join(root, 'scripts/doctor.mjs'), ctx.root], {
    encoding: 'utf8',
    env: { ...process.env, SMARTTECH_DOCROOT: path.join(ctx.root, 'docroot'), NODE_OPTIONS: '--import=' + pathToFileURL(mockHook).href },
  });
  assert.match(res.stdout, /PASS TLS \/ HTTP \/api\/v1\/health — trusted TLS, HTTP 503 \(Setup Mode\)/);
  assert.match(res.stdout, /PASS Signed \/api\/v1\/internal\/health — signed probe HTTP 503 \(Setup Mode instance /);
  assert.match(res.stdout, /PASS TLS \/ HTTP \/ — trusted TLS, redirects to \/setup \(HTTP 200\)/);
  assert.doesNotMatch(res.stdout, /FAIL TLS \/ HTTP/);
  assert.doesNotMatch(res.stdout, /FAIL Signed \/api\/v1\/internal\/health/);
});
