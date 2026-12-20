import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSupportReport,registerSupportRoutes } from '../../src/routes/support-routes.mjs';
import { buildMessage } from '../../src/mail/mail.mjs';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0XcAAAAASUVORK5CYII=','base64');
const body=()=>({subject:'Help',description:'Cannot open a task',category:'bug',urgency:'high',steps:'Open task',expected:'Task appears',context:'Mobile',attachments:[{name:'screen.png',type:'image/png',base64:png.toString('base64')}]});
function fixture(deliver,recipients=[{id:1,email:'sa@example.test'}],ready=true){
  let handler,attempts=0,first=Date.now();
  const db={all(sql){assert.match(sql,/access = 'super_admin'/);assert.match(sql,/active = 1/);assert.match(sql,/deleted_at IS NULL/);return recipients;},tx:fn=>fn(),
    get:()=>({attempts,first_attempt_at:first}),run(sql,...args){if(sql.startsWith('UPDATE')){attempts=args[0];first=args[1];}}};
  registerSupportRoutes((method,url,opts,h)=>{assert.equal(method,'POST');assert.equal(opts.public,undefined);assert.equal(opts.maxBodyBytes,5*1024*1024);handler=h;},{db,cfg:{},deliver,mailReady:()=>ready});
  return data=>handler({user:{id:9,name:'Employee',email:'employee@example.test'},body:data});
}
test('support validates fields, image bytes/count/size and rejects recipient override',()=>{
  assert.deepEqual(validateSupportReport(body()).attachments[0].content,png);
  assert.throws(()=>validateSupportReport({...body(),to:'manager@example.test'}));
  assert.throws(()=>validateSupportReport({...body(),urgency:'anything'}));
  assert.throws(()=>validateSupportReport({...body(),attachments:Array(4).fill(body().attachments[0])}));
  assert.throws(()=>validateSupportReport({...body(),attachments:[{name:'bad.png',type:'image/png',base64:Buffer.from('not an image').toString('base64')}]}));
  assert.throws(()=>validateSupportReport({...body(),attachments:[{name:'big.png',type:'image/png',base64:Buffer.alloc(1024*1024+1).toString('base64')}]}));
});
test('support addresses only server-selected recipients, preserves binary attachment and limits attempts',async()=>{
  const sent=[];const send=fixture(async(cfg,msg)=>sent.push(msg));
  const result=await send(body());assert.equal(result.delivery,'accepted');
  assert.equal(sent[0].to,'sa@example.test');assert.deepEqual(sent[0].attachments[0].content,png);
  assert.match(sent[0].text,/employee@example.test/);assert.equal(JSON.stringify(result).includes('@'),false);
  await send(body());await send(body());await assert.rejects(send(body()),e=>e.status===429);assert.equal(sent.length,3);
});
test('support fails honestly without SMTP/recipient and reports partial acceptance without SMTP details',async()=>{
  await assert.rejects(fixture(async()=>{},[],true)(body()),e=>e.code==='SUPPORT_UNAVAILABLE');
  await assert.rejects(fixture(async()=>{},undefined,false)(body()),e=>e.status===503);
  await assert.rejects(fixture(async()=>{throw Error('private SMTP configuration');})(body()),e=>e.code==='SUPPORT_DELIVERY_FAILED'&&!e.message.includes('private'));
  const send=fixture(async(cfg,msg)=>{if(msg.to==='failed@example.test')throw Error('private');},[{email:'sa@example.test'},{email:'failed@example.test'}]);
  assert.equal((await send(body())).delivery,'partial');
});
test('mail MIME preserves image bytes and separates optional HTML body safely',()=>{
  const msg=buildMessage({from:'SmartTech <app@example.test>',to:'sa@example.test',subject:'Report',text:'Description',html:'<p>Description</p>',attachments:validateSupportReport(body()).attachments});
  assert.match(msg,/multipart\/mixed/);assert.match(msg,/multipart\/alternative/);assert.match(msg,/Content-Type: image\/png/);
  assert.match(msg,/filename\*=UTF-8''screen.png/);
  assert.ok(msg.replace(/\r\n/g,'').includes(png.toString('base64')));
});
