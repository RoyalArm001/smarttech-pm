import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {start,root} from './helpers.mjs';
import {call,organization} from '../mobile/api.mjs';

test('web, mobile API v1, roles, backups and SPA',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'smarttech-api-'));
  const pw=randomUUID(),email='first@example.invalid';
  const server=await start(path.join(root,'app.js'),{DB_PATH:path.join(dir,'main.db'),SHARED_DIR:dir,APP_ROOT:dir,SUPER_ADMIN_ID:'1',ADMIN_EMAIL:email,ADMIN_PASSWORD:pw});
  t.after(async()=>{await server.stop();fs.rmSync(dir,{recursive:true,force:true});});
  function request(route,method='GET',body,cookie) {
    return fetch(server.url+route,{method,headers:{'X-Requested-With':'fetch','Content-Type':'application/json',...(cookie?{cookie}:{})},body:body?JSON.stringify(body):undefined});
  }
  assert.equal((await request('/api/v1/health')).status,200);
  assert.equal((await request('/api/v1/state')).status,401);
  assert.equal((await request('/api/v2/state')).status,404);
  assert.equal((await request('/api/v1/login','POST',{email,password:'incorrect'})).status,401);
  assert.equal((await fetch(server.url+'/api/login',{method:'POST'})).status,403);
  const login=await request('/api/login','POST',{email,password:pw});
  assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const legacy=await (await request('/api/state','GET',null,cookie)).json();
  assert.equal(legacy.me.superAdmin,true);
  assert.deepEqual(legacy,await (await request('/api/v1/state','GET',null,cookie)).json());
  const project=await (await request('/api/projects','POST',{name:'Persistence'},cookie)).json();
  const task=await (await request('/api/v1/tasks','POST',{projectId:project.id,title:'Shared task'},cookie)).json();
  const {token}=await call(server.url,'mobile/login',{method:'POST',body:{email,password:pw}});
  assert.equal((await call(server.url,'state',{token})).tasks[0].id,task.id);
  await call(server.url,'tasks/'+task.id,{method:'PUT',token,body:{status:'done'}});
  assert.equal((await (await request('/api/state','GET',null,cookie)).json()).tasks[0].status,'done');
  for (const platform of ['ios','android']) {
    assert.equal((await call(server.url,'mobile/version?platform='+platform+'&version=1.0.0')).updateAvailable,false);
    const old=await call(server.url,'mobile/version?platform='+platform+'&version=0.9.0');
    assert.equal(old.required,true); assert.equal(old.updateAvailable,true);
  }
  assert.throws(()=>organization('http://example.invalid'));
  assert.equal((await request('/api/v1/mobile/version?platform=ios&version=01.0.0')).status,400);
  for(const access of ['admin','manager','member']) {
    const user={name:access,access,email:access+'@example.invalid',password:pw};
    assert.equal((await request('/api/users','POST',user,cookie)).status,200);
    const other=(await request('/api/login','POST',user)).headers.get('set-cookie').split(';')[0];
    assert.equal((await request('/api/system','GET',null,other)).status,403);
    for(const action of ['check','backup','install','rollback']) assert.equal((await request('/api/system/'+action,'POST',{},other)).status,403);
    assert.equal((await request('/api/users/1','PUT',{password:pw},other)).status,403);
  }
  assert.equal((await request('/api/system/install','POST',{command:'example'},cookie)).status,400);
  assert.equal((await request('/api/system/arbitrary','POST',{},cookie)).status,404);
  assert.equal((await request('/api/system/backup','POST',{},cookie)).status,200);
  assert.equal((await request('/api/system/check','POST',{},cookie)).status,409);
  const backup=await request('/api/admin/backup','GET',null,cookie);
  const file=path.join(dir,'download.db');
  fs.writeFileSync(file,Buffer.from(await backup.arrayBuffer()));
  const db=new DatabaseSync(file,{readOnly:true}); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n,4); db.close();
  await call(server.url,'logout',{token,method:'POST'});
  await assert.rejects(call(server.url,'state',{token}),e=>e.status===401);
  assert.match(await (await fetch(server.url+'/projects/1',{headers:{Accept:'text/html'}})).text(),/loginForm/);
  assert.equal((await request('/.env')).status,404); assert.equal((await request('/missing.js')).status,404);
});
