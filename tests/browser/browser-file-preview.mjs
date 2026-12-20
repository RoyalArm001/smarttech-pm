// Uses an existing Playwright installation/browser. No database, external service or production access.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { applySecurityHeaders, serveStaticFile } from '../../src/core/http.mjs';

function pdfFixture() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream='BT /F1 24 Tf 30 300 Td (Preview regression) Tj ET';
  objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  let result='%PDF-1.4\n', offsets=[0];
  objects.forEach((obj,i)=>{offsets.push(Buffer.byteLength(result));result+=`${i+1} 0 obj\n${obj}\nendobj\n`;});
  const xref=Buffer.byteLength(result);
  result+=`xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  result+=offsets.slice(1).map(n=>`${String(n).padStart(10,'0')} 00000 n \n`).join('');
  return Buffer.from(result+`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
}
const bytes=pdfFixture();
const cfg={publicDir:path.resolve('public'),corsOrigins:new Set(),integrations:{},authSecret:Buffer.alloc(32,1)};
const server=http.createServer((req,res)=>{
  applySecurityHeaders(cfg,req,res);
  if(req.url==='/api/fixture') {
    res.writeHead(200,{'Content-Type':'application/pdf','Content-Disposition':'attachment','X-Frame-Options':'DENY'});res.end(bytes);return;
  }
  if(req.url==='/harness') {res.setHeader('Content-Type','text/html');res.end('<link rel="stylesheet" href="/app.css"><script src="/file-preview.js"></script>');return;}
  try{serveStaticFile(cfg,req,res,new URL(req.url,'http://localhost'));}catch(e){res.writeHead(e.status||500);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let browser;
try {
  const installed='C:/Program Files/Google/Chrome/Application/chrome.exe';
  browser=await chromium.launch({headless:true,...(fs.existsSync(installed)?{executablePath:installed}:{})});
  const page=await browser.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  let downloads=0;page.on('download',()=>downloads++);
  await page.goto(`http://127.0.0.1:${server.address().port}/harness`);
  await page.evaluate(()=>SmartTechFilePreview.open({name:'fixture.pdf',url:'/api/fixture'}));
  await page.waitForFunction(()=>document.querySelector('canvas') && document.querySelector('[role=status]').textContent==='');
  assert.equal(await page.locator('iframe').count(),0);
  assert.equal(await page.locator('canvas').getAttribute('aria-label'),'1 / 2');
  const pixels=await page.locator('canvas').evaluate(c=>Array.from(c.getContext('2d').getImageData(0,0,c.width,c.height).data).some((x,i)=>i%4!==3 && x<100));
  assert.equal(pixels,true,'PDF contains visibly rendered text');
  await page.getByRole('button',{name:'Следующая страница',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('canvas')?.getAttribute('aria-label')==='2 / 2');
  const before=await page.locator('canvas').getAttribute('width');
  await page.getByRole('button',{name:'Увеличить',exact:true}).click();
  await page.waitForFunction(w=>document.querySelector('canvas')?.width>Number(w),before);
  await page.setViewportSize({width:390,height:700});
  await page.getByRole('button',{name:'Полноэкранный просмотр',exact:true}).click();
  assert.equal(await page.locator('.file-preview-expanded').count(),1);
  await page.getByRole('button',{name:'Закрыть',exact:true}).click();
  await page.evaluate(data=>SmartTechFilePreview.open({name:'local.pdf',file:new File([new Uint8Array(data)],'local.pdf',{type:'application/pdf'})}),[...bytes]);
  await page.waitForFunction(()=>document.querySelector('canvas') && document.querySelector('[role=status]').textContent==='');
  await page.getByRole('button',{name:'Закрыть',exact:true}).click();
  await page.evaluate(()=>SmartTechFilePreview.open({name:'unsafe.html',file:new File(['<script>window.injected=true</script>'],'unsafe.html',{type:'text/html'})}));
  assert.equal(await page.locator('pre').textContent(),'<script>window.injected=true</script>');
  assert.equal(await page.evaluate(()=>window.injected),undefined);
  await page.getByRole('button',{name:'Закрыть',exact:true}).click();
  await page.evaluate(()=>SmartTechFilePreview.open({name:'pixel.png',file:new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0XcAAAAASUVORK5CYII='),c=>c.charCodeAt(0))],'pixel.png',{type:'image/png'})}));
  await page.waitForFunction(()=>document.querySelector('.file-preview-content img')?.naturalWidth===1);
  await page.getByRole('button',{name:'Закрыть',exact:true}).click();
  // Missing MIME fallback by extension (.png with type:'') + responsive fit
  await page.evaluate(()=>SmartTechFilePreview.open({name:'no-mime.png',mimeType:'',file:new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0XcAAAAASUVORK5CYII='),c=>c.charCodeAt(0))],'no-mime.png',{type:''})}));
  await page.waitForFunction(()=>document.querySelector('.file-preview-content img')?.naturalWidth===1);
  await page.getByRole('button',{name:'Закрыть',exact:true}).click();
  // Unsupported format displays fallback card + download action without error
  let fallbackDownloadTriggered = false;
  await page.exposeFunction('__markFallbackDownload', () => { fallbackDownloadTriggered = true; });
  await page.evaluate(()=>SmartTechFilePreview.open({name:'report.docx',file:new File([new Uint8Array([0x50,0x4b,0x03,0x04])],'report.docx',{type:''}),download:()=>window.__markFallbackDownload()}));
  await page.waitForFunction(()=>Boolean(document.querySelector('.file-preview-unsupported')));
  await page.locator('.file-preview-unsupported button').click();
  assert.equal(fallbackDownloadTriggered, true);
  await page.getByRole('button',{name:'Закрыть',exact:true}).click();
  // Exercise the actual menu functions with controlled roles; no backend writes.
  const app=fs.readFileSync('public/js/core/app.js','utf8');
  const funcs=app.slice(app.indexOf('function closeEmpActionMenu()'),app.indexOf('function inviteModeLabel('));
  await page.setViewportSize({width:640,height:220});
  await page.reload(); // Finish preview/fullscreen lifecycle before the independent menu fixture.
  await page.evaluate(source=>{
    Object.assign(window,{$:s=>document.querySelector(s),S:{me:{id:1}},
      AppI18n:{translate:s=>s},esc:s=>s,isSuperAdmin:()=>window.testSuper,
      isHr:()=>true,canResendUserInvite:()=>true,testSuper:true});
    (0,eval)(source);
    const b=document.createElement('button');b.id='employee-trigger';document.body.append(b);
  },funcs);
  await page.evaluate(()=>openEmpActionMenu(document.querySelector('#employee-trigger'),{id:2,access:'employee'}));
  await page.locator('[data-em-act="delete"]').waitFor({state:'visible'});
  assert.equal(await page.locator('[data-em-act="delete"]').evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight),true);
  assert.equal(await page.locator('#empActionMenu').evaluate(e=>e.scrollHeight>e.clientHeight),true);
  await page.locator('#empActionMenu').evaluate(e=>{e.scrollTop=30;e.dispatchEvent(new Event('scroll'));});
  assert.equal(await page.locator('#empActionMenu').count(),1);
  await page.evaluate(()=>window.dispatchEvent(new Event('resize')));
  assert.equal(await page.locator('#empActionMenu').count(),0);
  assert.deepEqual(await page.evaluate(()=>[
    canDeleteEmployee({id:1,access:'employee'}),canDeleteEmployee({id:3,access:'super_admin'}),
    canDeleteEmployee({id:2,access:'employee',accountStatus:'deleted'}),
    (S.me.id=2,canDeleteEmployee({id:2,access:'employee'})),
    (testSuper=false,canDeleteEmployee({id:3,access:'employee'}))]),[false,false,false,false,false]);
  assert.equal(downloads,0);
  assert.deepEqual(errors,[]);
  console.log('PASS: one browser regression scenario: saved/local PDF pixels, navigation, zoom, expanded/mobile view, escaped text, local image, employee menu scrolling/resize/role protections; zero required downloads or page errors.');
} finally {await browser?.close();await new Promise(r=>server.close(r));}
