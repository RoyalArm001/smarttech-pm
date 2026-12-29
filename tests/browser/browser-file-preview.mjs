// Uses an existing Playwright installation/browser. No database, external service or production access.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { applySecurityHeaders, serveStaticFile } from '../../src/core/http.mjs';

import XLSX from '../../public/js/vendor/sheetjs.js';

const wb = XLSX.utils.book_new();
const first = XLSX.utils.aoa_to_sheet([['Հաշիվ', 0.25, '<img src=x>'], ...Array.from({length:65}, (_,i)=>[i+1])]);
first.B1.z = '0%';
first.D1 = { t:'n', v:42, f:'40+2' };
first['!ref'] = 'A1:D66';
XLSX.utils.book_append_sheet(wb, first, 'Ամփոփում');
XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Итог', 78]]), 'Итог');
const excel = bookType => XLSX.write(wb, {type:'buffer', bookType, compression:true});
const workbook = excel('xlsx');
const doc = XLSX.CFB.utils.cfb_new();
XLSX.CFB.utils.cfb_add(doc,'word/document.xml',Buffer.from('<w:document xmlns:w="urn:test"><w:body><w:p><w:r><w:t>Note &amp; &lt;script&gt;</w:t></w:r></w:p></w:body></w:document>'));
const docx = XLSX.CFB.write(doc, {fileType:'zip', type:'buffer', compression:true});
let remoteReads = 0;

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
  if(req.url==='/api/v1/files/10/download?inline=1' || req.url==='/api/v1/integrations/nextcloud/files/content?path=%2Ftest.xlsx&mode=preview') {
    if(req.url.includes('nextcloud')) remoteReads++;
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment'});res.end(workbook);return;
  }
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
  // Exercise real attachment routing with synthetic local, stored and provider bytes.
  const core = fs.readFileSync('public/js/core/app.js','utf8');
  const providers = fs.readFileSync('public/js/features/integrations.js','utf8');
  await page.evaluate(source => {
    (0,eval)(source);
    window.SmartTechIntegrations = { openNextcloudPreviewModal };
    const input = document.createElement('textarea');
    input.id = 'unsaved';
    input.value = 'draft';
    document.body.append(input);
  }, core.slice(core.indexOf('function canPreviewAttachment('),core.indexOf('async function openPlatformFilePickerModal(')) +
    providers.slice(providers.indexOf('async function openNextcloudPreviewModal('),providers.indexOf('function openGooglePreviewModal(')));
  const closeFile = async () => {
    await page.locator('.file-preview-dialog').getByRole('button',{name:'Закрыть',exact:true}).click();
    await page.locator('.file-preview-dialog').waitFor({state:'detached'});
    assert.equal(await page.locator('#unsaved').inputValue(),'draft');
  };
  const local = (name, data) => page.evaluate(({name, data}) => {
    const file = new File([new Uint8Array(data)], name);
    return openTaskAttachmentPreview({source:'local',name,file});
  },{name,data:[...data]});
  const grid = page.locator('.preview-grid');
  async function verifyGrid() {
    await page.locator('.preview-grid,.file-preview-unsupported').waitFor({timeout:10000});
    assert.equal(await grid.count(),1,await page.locator('.file-preview-dialog').innerText());
    assert.deepEqual(await grid.locator('tbody tr').first().locator('td').allTextContents(),['Հաշիվ','25%','<img src=x>','42']);
    assert.equal(await grid.locator('img').count(),0);
    assert.equal(await grid.locator('tbody tr').count(),50);
    await page.getByRole('button',{name:'Следующая страница',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('.preview-grid tbody th')?.textContent==='51');
    await page.locator('.file-preview-toolbar select[aria-label="Лист"]').selectOption('1');
    await page.waitForFunction(()=>document.querySelector('.preview-grid td')?.textContent==='Итог');
    assert.equal(await grid.locator('td').last().textContent(),'78');
    // Verify zoom controls & bottom worksheet tabs are present and functional for Excel files.
    assert.equal(await page.locator('.xlsx-sheet-tab').count(), 2);
    assert.equal(await page.getByRole('button',{name:'По ширине',exact:true}).isVisible(), true);
    assert.equal(await page.getByRole('button',{name:'По размеру окна',exact:true}).isVisible(), true);
    assert.equal(await page.getByRole('button',{name:'Сбросить масштаб',exact:true}).isVisible(), true);
    await closeFile();
  }
  await local('local.xlsx',workbook);
  await verifyGrid();
  await page.setViewportSize({width:1280,height:800});
  await local('local.xls',excel('xls'));
  await verifyGrid();
  await local('note.docx',docx);
  assert.equal(await page.locator('.file-preview-content pre').textContent({timeout:5000}),'Note & <script>');
  await closeFile();
  await local('data.csv',Buffer.from('id;name;value\r\n001;"A;B";=1+2'));
  await grid.waitFor({timeout:5000});
  assert.deepEqual(await grid.locator('tbody tr').last().locator('td').allTextContents(),['001','A;B','=1+2']);
  await closeFile();
  for (const item of [
    { source:'platform',fileId:10 },
    { source:'nextcloud',fileId:'72',path:'/test.xlsx' },
    { source:'nextcloud',internalAvailable:true,internalFileId:10 },
  ]) {
    await page.evaluate(item=>openTaskAttachmentPreview({...item,name:'test.XLSX'}),item);
    await verifyGrid();
  }
  assert.equal(remoteReads,1);
  const bomb = Buffer.from(workbook);
  bomb.writeUInt32LE(30*1024*1024,bomb.indexOf(Buffer.from('504b0102','hex'))+24);
  for (const data of [bomb,workbook.subarray(0,128)]) {
    await local('bad.xlsx',data);
    await page.locator('.file-preview-unsupported').waitFor({timeout:10000});
    await closeFile();
  }
  await page.evaluate(()=>SmartTechFilePreview.open({name:'big.xlsx',item:{sizeBytes:16000000}}));
  assert.match(await page.locator('.file-preview-unsupported').textContent(),/15/);
  await closeFile();
  for (const type of ['image/jpeg','image/webp']) {
    await page.evaluate(async type=>{
      const c=document.createElement('canvas'); c.width=12;
      const file=await new Promise(resolve=>c.toBlob(resolve,type));
      await SmartTechFilePreview.open({name:'image',file});
    },type);
    await page.waitForFunction(()=>document.querySelector('.file-preview-content img')?.naturalWidth===12);
    await closeFile();
  }
  await page.addScriptTag({url:'/task-workspace.js'});
  await page.evaluate(async () => {
    const item = { source:'direct', fileId:10, name:'report.xlsx', uploaderName:'Example', createdAt:'2026-01-01',
      meta:{category:'reference', description:'Q4', tags:['invoice']} };
    const ws = { task:{id:1,title:'Fixture'}, participants:{responsible:[],observers:[]}, activity:[],
      permissions:{isResponsible:true,canSubmit:true}, myProgress:{status:'in_progress'},
      attachments:{items:[item],groups:[{name:'Example',userId:2,items:[item]}],totalCount:1},
      submissions:[{id:3,userId:2,userName:'Example',fileIds:[10,99],submissionNumber:1}] };
    window.calls = [];
    const host = { api:async (method,url)=>{calls.push(url);return ws;}, getState:()=>({me:{id:1}}),
      hasPerm:()=>false, isAdmin:()=>false, fmtDateTime:String, fmtBytes:String,
      taskDeadlineBadgesHtml:()=>'', openTaskAttachmentPreview, canPreviewAttachment, safeInternalFileHref };
    window.reviewFixture = () => {
      ws.permissions = {canReview:true};
      return SmartTechTaskWorkspace.open(1,{submissionId:3},host);
    };
    await SmartTechTaskWorkspace.open(1,{},host);
  });
  assert.equal(await page.locator('#twDraftNote').count(),1,await page.locator('#taskWsDlg').innerText());
  await page.fill('#twDraftNote','unsaved task');
  await page.click('[data-tw-prev]');
  assert.match(await page.locator('.file-preview-details').textContent(),/Example.*Q4.*invoice/);
  await verifyGrid();
  assert.equal(await page.inputValue('#twDraftNote'),'unsaved task');
  await page.click('nav [data-tw-tab="files"]');
  await page.click('[data-tw-prev]');
  await verifyGrid();
  assert.equal(await page.evaluate(()=>calls.length),2);
  await page.evaluate(()=>reviewFixture());
  assert.equal(await page.locator('[data-sub-id="3"] [data-tw-prev]').count(),1);
  await page.click('[data-tw-prev]');
  await verifyGrid();
  assert.equal(await page.evaluate(()=>calls.length),4);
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
  console.log('PASS: task drafts/history, multi-sheet XLSX/XLS, CSV, DOCX, Nextcloud, size and corruption guards, saved/local PDF pixels, navigation, zoom, expanded/mobile view, escaped text, local image, employee menu scrolling/resize/role protections; zero required downloads or page errors.');
} finally {await browser?.close();await new Promise(r=>server.close(r));}
