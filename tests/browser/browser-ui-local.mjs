// Loopback UI regression: real CSS/i18n/CSP, synthetic files, no database or external accounts.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright';
import { applySecurityHeaders, serveStaticFile } from '../../src/core/http.mjs';

const cfg = { publicDir:path.resolve('public'), corsOrigins:new Set(), integrations:{}, authSecret:Buffer.alloc(32,1) };
const server = http.createServer((req,res) => {
  applySecurityHeaders(cfg,req,res);
  if (req.url === '/fixture') {
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><script src="/i18n.js"></script><script src="/file-preview.js"></script>'); return;
  }
  try { serveStaticFile(cfg,req,res,new URL(req.url,'http://localhost')); }
  catch(e) { res.writeHead(e.status || 500); res.end(); }
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
let browser;
try {
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  browser = await chromium.launch({headless:true,...(fs.existsSync(chrome)?{executablePath:chrome}:{})});
  const page = await browser.newPage({viewport:{width:320,height:568}});
  const errors=[]; page.on('pageerror', e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/fixture`);
  for (const lang of ['ru','en','am']) {
    await page.evaluate(async lang => {
      AppI18n.setLanguage(lang);
      await SmartTechFilePreview.open({name:'Просмотр',file:new File(['Просмотр'],'note.txt',{type:'text/plain'})});
      AppI18n.localize(document.body);
    },lang);
    assert.equal(await page.locator('.file-preview-dialog h3').textContent(),'Просмотр','file name must not be translated');
    assert.equal(await page.locator('pre').textContent(),'Просмотр','file contents must not be translated');
    const zoomName = {ru:'Увеличить',en:'Zoom in',am:'Մեծացնել'}[lang];
    assert.equal(await page.getByRole('button',{name:zoomName,exact:true}).count(),1,'icon has localized accessible name');
    await page.evaluate(()=>document.querySelector('dialog').close());
    assert.equal(await page.evaluate(()=>SmartTechFilePreview.label()),{ru:'Просмотр',en:'Preview',am:'Նախադիտում'}[lang]);
    await page.evaluate(()=>SmartTechFilePreview.open({name:'данные.csv',file:new File(['Просмотр,Արժեք,Total'],'test.csv')}));
    await page.locator('.preview-grid').waitFor({timeout:5000});
    assert.deepEqual(await page.locator('.preview-grid td').allTextContents(),['Просмотр','Արժեք','Total']);
    assert.ok(await page.locator('.file-preview-content').evaluate(el=>el.clientHeight > 0 && el.scrollWidth > el.clientWidth));
    await page.evaluate(()=>document.querySelector('dialog').close());
  }
  await page.evaluate(async()=>{
    AppI18n.setLanguage('am');
    await SmartTechFilePreview.open({name:'long_'.repeat(100)+'.bin',file:new File(['x'],'a.bin',{type:'application/octet-stream'})});
  });
  assert.match(await page.locator('.file-preview-unsupported').textContent(),/նախադիտումը/);
  assert.equal(await page.locator('.file-preview-dialog').evaluate(d=>d.scrollWidth<=d.clientWidth),true,'long file name must wrap');
  await page.setViewportSize({width:640,height:220});
  const close = page.getByRole('button',{name:'Փակել',exact:true});
  assert.equal(await close.evaluate(b=>{const r=b.getBoundingClientRect();return r.top>=0 && r.bottom<=innerHeight;}),true,'close control fits landscape viewport');
  await close.click();
  await page.evaluate(()=>SmartTechFilePreview.open({name:'broken.png',file:new File(['bad image'],'broken.png',{type:'image/png'})}));
  await page.locator('.file-preview-unsupported').waitFor();
  assert.match(await page.locator('.file-preview-unsupported').textContent(),/հնարավոր չեղավ/);
  await page.evaluate(()=>document.querySelector('dialog').close());
  await page.evaluate(()=>SmartTechFilePreview.open({name:'large.txt',file:new File(['x'.repeat(70000)],'large.txt',{type:'text/plain'})}));
  assert.match(await page.locator('[role=status]').textContent(),/64/,'truncated text must be disclosed');
  assert.equal(await page.locator('pre').textContent().then(s=>s.length),65536);
  // The opt-out also applies when MutationObserver receives text nodes directly.
  await page.evaluate(()=>{
    const pre=document.querySelector('pre'); pre.textContent='Просмотр'; pre.title='Просмотр';
    AppI18n.localize(pre.firstChild); AppI18n.localize(document.body);
  });
  assert.equal(await page.locator('pre').textContent(),'Просмотр');
  assert.equal(await page.locator('pre').getAttribute('title'),'Просмотр');
  await page.setViewportSize({width:390,height:700});
  await page.screenshot({path:path.join(os.tmpdir(),'smarttech-ui-local-am.png')});
  assert.deepEqual(errors,[]);
  console.log('PASS: UI regression — RU/EN/AM file data preservation, Armenian fallback, long-name wrap, landscape controls, corrupt-image feedback, truncation notice.');
} finally { await browser?.close(); await new Promise(resolve=>server.close(resolve)); }
