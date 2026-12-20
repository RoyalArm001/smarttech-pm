import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {openTestMysqlDb} from '../helpers/helpers.mjs';
import {registerSupportRoutes} from '../../src/routes/support-routes.mjs';

test('support selects only active Super Admin mailboxes and enforces shared MySQL throttle',async t=>{
  const fixture=openTestMysqlDb({prefix:'support'});t.after(()=>fixture.cleanup());const db=fixture.db;
  for(const [name,role,active,status] of [['sa','super_admin',1,'active'],['admin','admin',1,'active'],['employee','employee',1,'active'],['disabled','super_admin',0,'active'],['pending','super_admin',1,'pending_activation']]){
    db.run('INSERT INTO users (name,email,password_hash,access,active,account_status) VALUES (?,?,?,?,?,?)',name,`${name}@example.test`,'fixture-only',role,active,status);
  }
  const user=db.get("SELECT id,name,email FROM users WHERE name='employee'");
  let handler;const deliveries=[];
  registerSupportRoutes((m,p,o,h)=>{handler=h;},{db,cfg:{},mailReady:()=>true,deliver:async(cfg,msg)=>deliveries.push(msg)});
  const body={subject:'Help',description:'Test',category:'question',urgency:'normal',attachments:[]};
  await assert.rejects(handler({user:null,body}),e=>e.status===401);
  for(let i=0;i<3;i++)assert.equal((await handler({user,body})).delivery,'accepted');
  assert.deepEqual(deliveries.map(x=>x.to),Array(3).fill('sa@example.test'));
  await assert.rejects(handler({user,body}),e=>e.status===429);
  assert.equal(db.get('SELECT attempts FROM login_rate_limits WHERE bucket_key = ?',`support:${user.id}`).attempts,3);
});
