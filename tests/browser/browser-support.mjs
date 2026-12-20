import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {applySecurityHeaders,serveStaticFile} from '../../src/core/http.mjs';
const cfg={publicDir:path.resolve('public'),corsOrigins:new Set(),integrations:{},authSecret:Buffer.alloc(32,1)};
const server=http.createServer((req,res)=>{
  applySecurityHeaders(cfg,req,res);
  if(req.url==='/fixture'){
    res.setHeader('Content-Type','text/html; charset=utf-8');
    return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="help"><input id="helpSearch"></div><script src="/i18n.js"></script><script src="/support.js"></script>');
  }
  try{serveStaticFile(cfg,req,res,new URL(req.url,'http://localhost'));}catch(e){res.writeHead(e.status||500);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
try{
  const chrome='C:/Program Files/Google/Chrome/Application/chrome.exe';
  browser=await chromium.launch({headless:true,...(fs.existsSync(chrome)?{executablePath:chrome}:{})});
  const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
  for(const lang of ['am','ru','en']){
    await page.setViewportSize(lang==='am'?{width:390,height:700}:{width:1280,height:800});
    await page.goto(`http://127.0.0.1:${server.address().port}/fixture`);
    await page.evaluate(lang=>{
      AppI18n.setLanguage(lang);window.calls=[];window.fail=true;
      window.mockApi=async(method,url,body)=>{calls.push({method,url,body});if(fail)throw Object.assign(new Error('smtp-secret'),{code:'SUPPORT_DELIVERY_FAILED'});return {ok:true,delivery:'accepted',reportId:'fixture'};};
      SmartTechSupport.bind(document.querySelector('#help'),{api:mockApi,user:null});
    },lang);
    assert.equal(await page.locator('[data-support-open]').count(),0,'guests cannot open sender');
    await page.evaluate(()=>SmartTechSupport.bind(document.querySelector('#help'),{api:mockApi,user:{id:9}}));
    await page.locator('[data-support-open]').click();
    await page.locator('button[type=submit]').click();assert.equal(await page.evaluate(()=>calls.length),0,'required fields enforced');
    await page.locator('[name=subject]').fill('Cannot open task');await page.locator('[name=description]').fill('I see an error when opening my task.');
    await page.locator('[name=urgency]').selectOption('urgent');
    await page.locator('summary').click();await page.locator('[name=steps]').fill('Open task 12');await page.locator('[name=context]').fill('Phone, this morning');
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0XcAAAAASUVORK5CYII=','base64');
    await page.locator('[type=file]').setInputFiles({name:'screen.png',mimeType:'image/png',buffer:png});
    await page.locator('.support-image img').waitFor();
    await page.waitForFunction(()=>!document.querySelector('button[type=submit]').disabled);
    await page.locator('.support-image button').click();assert.equal(await page.locator('.support-image').count(),0);
    await page.locator('[type=file]').setInputFiles({name:'screen.png',mimeType:'image/png',buffer:png});
    await page.waitForFunction(()=>!document.querySelector('button[type=submit]').disabled);
    await page.locator('button[type=submit]').click();
    await page.waitForFunction(()=>calls.length===1&&!document.querySelector('button[type=submit]').disabled);
    assert.equal(await page.locator('[name=description]').inputValue(),'I see an error when opening my task.');
    assert.equal(await page.locator('.support-image').count(),1,'failed attempt retains screenshots');
    assert.equal((await page.locator('[role=status]').textContent()).includes('smtp-secret'),false);
    assert.equal(await page.locator('.support-dialog').evaluate(d=>d.scrollWidth<=d.clientWidth),true);
    const sent=await page.evaluate(()=>calls[0]);assert.equal(sent.url,'/api/support/report');assert.equal(sent.body.language,lang);
    assert.equal(sent.body.urgency,'urgent');assert.equal(sent.body.attachments[0].base64,png.toString('base64'));assert.equal('to' in sent.body,false);
    if(lang==='am')await page.screenshot({path:path.join(os.tmpdir(),'smarttech-support-am.png')});
    await page.evaluate(()=>{fail=false;});await page.locator('button[type=submit]').click();
    await page.waitForFunction(()=>calls.length===2&&document.querySelector('button[type=submit]').disabled&&!document.querySelector('.support-dialog .actions button[type=button]').disabled);
    assert.equal(await page.locator('.support-dialog button[type=button]').last().isEnabled(),true);
    await page.evaluate(()=>SmartTechSupport.close());
    assert.equal(await page.locator('.support-dialog').count(),0);
  }
  assert.deepEqual(errors,[]);console.log('PASS: support UI AM/RU/EN, mobile/desktop, guest visibility, validation, image add/remove, failure draft preservation and successful retry. Mock delivery only.');
}finally{await browser?.close();await new Promise(r=>server.close(r));}
