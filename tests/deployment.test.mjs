import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {installation,runWorker} from '../lib/deployment.mjs';
import {enqueue,openOperations,statusOf} from '../lib/operations.mjs';
import {migrate,snapshot} from '../lib/schema.mjs';
import {inspect,pack} from '../lib/release.mjs';
import {root,start} from './helpers.mjs';

function fixture(version, change=()=>{}) {
  const bundle=JSON.parse(pack(root));
  for(const name of ['version.json','package.json','package-lock.json']) {
    const data=JSON.parse(Buffer.from(bundle.files[name],'base64'));
    data.version=version;
    if (name==='version.json') change(data);
    if (data.packages) data.packages[''].version=version;
    bundle.files[name]=Buffer.from(JSON.stringify(data)).toString('base64');
  }
  const bytes=Buffer.from(JSON.stringify(bundle));
  return {bytes,version,digest:'sha256:'+createHash('sha256').update(bytes).digest('hex')};
}

test('deploy, verified backups, upgrade, crash recovery, rollback and persistent state',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'smarttech-worker-'));
  const ctx=installation(dir);
  fs.copyFileSync(path.join(root,'app.js'),path.join(dir,'app.js'));
  const db=openOperations(ctx.shared);
  let server;
  t.after(async()=>{await server?.stop();db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const envText='APP_URL=https://example.invalid\nTRUST_PROXY=1\nSUPER_ADMIN_ID=1\nADMIN_EMAIL=first@example.invalid\nADMIN_PASSWORD='+randomUUID()+'\n';
  fs.writeFileSync(path.join(ctx.shared,'.env'),envText);
  for(const name of ['documents','uploads']) fs.writeFileSync(path.join(ctx.shared,name,'example.txt'),'preserve');
  let release=fixture('1.1.0'),failNext=false;
  const services={
    latest:async()=>({version:release.version,digest:release.digest,published:'2026-01-01',notes:'Test fixture',asset:42}),
    download:async()=>release.bytes,
    health:async(ctx,id)=>{
      await server?.stop();
      server=await start(path.join(dir,'app.js'),{});
      if(failNext){failNext=false;throw new Error('Simulated unhealthy deployment');}
      const response=await fetch(server.url+'/api/v1/health',{headers:{'X-Forwarded-Proto':'https'}});
      const result=await response.json();
      assert.equal(response.status,200);assert.equal(result.instance,id);assert.equal(result.ok,true);
    }
  };
  // A v1 database had no user_version. Preserve existing employee IDs through migration.
  migrate(ctx.dbPath);
  let data=new DatabaseSync(ctx.dbPath);
  data.exec("PRAGMA user_version=0; INSERT INTO users(name,email,password_hash,access) VALUES ('Existing','old@example.invalid','unused','admin')");
  data.close();
  await runWorker(ctx,services,'deploy');
  const pointer=()=>JSON.parse(fs.readFileSync(ctx.pointer));
  const original=pointer().current;
  const headers={'X-Forwarded-Proto':'https'};
  assert.equal((await fetch(server.url+'/app.js',{headers})).status,200);
  const redirect=await fetch(server.url+'/projects',{redirect:'manual'});
  assert.equal(redirect.status,308);
  assert.equal(redirect.headers.get('location'),'https://example.invalid/projects');
  await runWorker(ctx,services,'deploy'); assert.equal(pointer().current,original);
  await runWorker(ctx,services,'backup');
  const verified=statusOf(db).backup;
  const copy=new DatabaseSync(path.join(ctx.shared,'backups',verified.filename),{readOnly:true});
  assert.equal(copy.prepare('SELECT name FROM users').get().name,'Existing');copy.close();
  assert.throws(()=>snapshot(ctx.dbPath,path.join(ctx.shared,'backups',verified.filename)));
  release=fixture('1.2.0');
  await assert.rejects(runWorker(ctx,services,'install'),/review/);
  await runWorker(ctx,services,'check');enqueue(db,'install','1');
  assert.throws(()=>enqueue(db,'rollback','1'),e=>e.code==='BUSY');
  await runWorker(ctx,services);
  const upgrade=pointer().current;assert.notEqual(upgrade,original);
  assert.equal(pointer().previous,original);
  data=new DatabaseSync(ctx.dbPath);data.exec("UPDATE users SET title='After update'");data.close();
  await runWorker(ctx,services,'rollback');
  assert.equal(pointer().current,original);
  data=new DatabaseSync(ctx.dbPath);assert.equal(data.prepare('SELECT title FROM users').get().title,'After update');data.close();
  release=fixture('1.3.0');await runWorker(ctx,services,'check');failNext=true;
  await assert.rejects(runWorker(ctx,services,'install'),/previous state restored/);
  assert.equal(pointer().current,original);
  release=fixture('1.4.0',m=>{m.schema={min:1,max:2,target:2};});
  await runWorker(ctx,services,'check');
  await assert.rejects(runWorker(ctx,services,'install'),/prevent safe rollback/);
  assert.equal(pointer().current,original);
  const bad=fixture('1.5.0');release={...bad,digest:'sha256:'+'0'.repeat(64)};
  await runWorker(ctx,services,'check');
  await assert.rejects(runWorker(ctx,services,'install'),/SHA-256 mismatch/);
  const id=enqueue(db,'install','1');
  db.prepare("UPDATE jobs SET state='running',prior=? WHERE id=?").run(JSON.stringify(pointer()),id);
  fs.writeFileSync(ctx.pointer,JSON.stringify({current:upgrade,previous:original}));
  await runWorker(ctx,services);
  assert.equal(pointer().current,original);assert.equal(statusOf(db).history[0].state,'failed');
  const held=new DatabaseSync(path.join(ctx.shared,'worker-lock.db'));held.exec('BEGIN IMMEDIATE');
  enqueue(db,'backup','1');
  try { await runWorker(ctx,services);assert.equal(statusOf(db).history[0].state,'queued'); }
  finally {held.close();}
  await runWorker(ctx,services);
  assert.equal(statusOf(db).history[0].state,'done');assert.ok(statusOf(db).logs.length);
  for (const name of ['documents','uploads']) assert.equal(fs.readFileSync(path.join(ctx.shared,name,'example.txt'),'utf8'),'preserve');
  assert.equal(fs.readFileSync(path.join(ctx.shared,'.env'),'utf8'),envText);
});
test('rejects malformed deployment packages',()=>{
  const r=fixture('1.1.0');const bundle=JSON.parse(r.bytes);
  bundle.files['../shared/.env']='QQ==';
  const bytes=Buffer.from(JSON.stringify(bundle)),digest='sha256:'+createHash('sha256').update(bytes).digest('hex');
  assert.throws(()=>inspect(bytes,{...r,digest}),/Invalid release file/);
});
