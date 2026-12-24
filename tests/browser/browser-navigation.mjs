// Opt-in: install Playwright in a test environment, then run from the repository root.
// PLAYWRIGHT_MODULE and CHROME_EXECUTABLE can point to an existing test installation.
import '../helpers/isolated-env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createTestMysqlDb} from '../helpers/helpers.mjs';
import {createApp} from '../../src/core/app.mjs';
import {hashPasswordSync} from '../../src/auth/crypto.mjs';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
fs.mkdirSync('tmp/ui-audit',{recursive:true});
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'smarttech-desktop-'));
const mysql=createTestMysqlDb('bnav');
const password='LocalBrowser#2026!';
const app=createApp({NODE_ENV:'test',HOST:'127.0.0.1',PORT:'0',SMARTTECH_DATA_DIR:dir,...mysql.env,ADMIN_EMAIL:'super_admin@example.invalid',ADMIN_PASSWORD:password,DATA_ENCRYPTION_KEY:randomBytes(32).toString('hex'),AUTH_TOKEN_SECRET:randomBytes(32).toString('hex'),BACKUP_ENCRYPTION_KEY:randomBytes(32).toString('hex')});
for(const role of ['admin','hr','manager','employee']) app.db.run('INSERT INTO users(name,email,password_hash,access) VALUES(?,?,?,?)',role,role+'@example.invalid',hashPasswordSync(password),role);
const addr=await app.start(0,'127.0.0.1'),origin='http://127.0.0.1:'+addr.port;
app.db.run('UPDATE workspace_admin_defaults SET onboarding_enabled = 0 WHERE id = 1');
let browser;
const errors=[];
try {
 browser=await chromium.launch({headless:true,...(process.env.CHROME_EXECUTABLE?{executablePath:process.env.CHROME_EXECUTABLE}:{})});
 for(const role of ['super_admin','admin','hr','manager','employee']) {
  const context=await browser.newContext({viewport:{width:1366,height:768},locale:'en-US'}),page=await context.newPage();
  page.on('pageerror',e=>errors.push(role+': '+e.message));
  await page.goto(origin);await page.locator('#loginForm input[name=email]').fill(role+'@example.invalid');await page.locator('#loginPassword').fill(password);await page.locator('#loginForm button[type=submit]').click();
  await page.locator('#app').waitFor({state:'visible'});
  assert.equal(await page.locator('#adminNav').isVisible(),false);
  for(const name of ['dashboard','projects','board','mine','worklogs','files','team']) {
   if(!await page.locator('#workspaceNav [data-view='+name+']').isVisible())continue;
   await page.locator('#workspaceNav [data-view='+name+']').click();
   await page.waitForFunction(v=>location.hash==='#'+v,name);
   assert.ok(await page.locator('#title').textContent());
  }
  assert.equal(await page.locator('#topActions [data-act=new-user]').count(),0);
  if(['super_admin','admin','hr'].includes(role)) {
   await page.locator('#areaSwitcher [data-area=admin]').click();await page.locator('.admin-grid').waitFor();
   assert.equal(await page.locator('#workspaceNav').isVisible(),false);
   const navs=await page.locator('#adminNav [data-view]:visible').evaluateAll(nodes=>nodes.map(n=>n.dataset.view));
   for(const nav of navs) {
    await page.locator('#adminNav [data-view='+nav+']').click();
    await page.waitForFunction(v=>location.hash==='#'+v,nav);
    if(nav==='users')assert.equal(await page.locator('#topActions [data-act=new-user]').count(),1);
   }
   await page.locator('#areaSwitcher [data-area=workspace]').click();
   await page.waitForFunction(()=>location.hash==='#team');
   await page.goBack();await page.waitForFunction(()=>document.querySelector('#app').dataset.area==='admin');
  }else {
   assert.equal(await page.locator('#areaSwitcher').isVisible(),false);
   await page.evaluate(()=>location.hash='setup');
   await page.waitForFunction(()=>location.hash==='#dashboard');
  }
  if(role==='super_admin') {
   for(const fail of [false,true]) {
    let release,requested;
    const gate=new Promise(resolve=>release=resolve),started=new Promise(resolve=>requested=resolve);
    await page.route('**/api/v1/files?*',async route=>{
     const response=fail?null:await route.fetch();requested();await gate;
     await route.fulfill(fail?{status:500,contentType:'application/json',body:JSON.stringify({error:'Delayed test error'})}:{response});
    });
    await page.locator('#areaSwitcher [data-area=workspace]').click();
    await page.locator('#workspaceNav [data-view=files]').click();await started;
    await page.locator('#areaSwitcher [data-area=admin]').click();
    await page.locator('#adminNav [data-view=admin]').click();await page.locator('.admin-grid').waitFor();
    const responseArrived=page.waitForResponse(r=>r.url().includes('/api/v1/files?'));
    release();await responseArrived;await page.waitForTimeout(150);
    assert.ok(await page.locator('.admin-grid').isVisible(),'late '+(fail?'error':'success')+' must not replace current page');
    await page.unroute('**/api/v1/files?*');
   }
   console.log('PASS delayed page responses and errors');
   const switcherBox=await page.locator('#languageSwitcher').boundingBox();
   assert.ok(switcherBox.width<46,'stacked language switcher occupies a single compact flag slot');
   for(const language of ['en','am','ru']) {
    for(let step=0;step<3;step++){
     const cur=await page.locator('#languageSwitcher [aria-pressed="true"]').getAttribute('data-lang');
     if(cur===language) break;
     await page.locator('#languageSwitcher .flag-btn.active').click();
    }
    assert.equal(await page.locator('#languageSwitcher [aria-pressed="true"]').getAttribute('data-lang'),language);
    for(const width of [1920,1366,1024,800]) {
     await page.setViewportSize({width,height:768});
     await page.locator('#areaSwitcher [data-area=admin]').click();await page.locator('#adminNav [data-view=admin]').click();
     const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1);
     assert.equal(overflow,false,language+' '+width+' body overflow');
     const bounds=await page.locator('#app>aside').boundingBox();assert.ok(bounds.height<=768);
    }
   }
   await page.setViewportSize({width:1366,height:768});await page.screenshot({path:'tmp/ui-audit/desktop-admin.png',fullPage:true});
   await page.locator('#areaSwitcher [data-area=workspace]').click();await page.locator('#workspaceNav [data-view=dashboard]').click();await page.screenshot({path:'tmp/ui-audit/desktop-workspace.png',fullPage:true});
   await page.setViewportSize({width:390,height:844});await page.locator('#mobileMenuBtn').click();
   await page.locator('#mobileSheet [data-act=switch-area]').click();await page.locator('#mobileMenuBtn').click();
   assert.ok(await page.locator('#mobileSheet [data-view=admin]').isVisible());
   await page.locator('#mobileSheet [data-view=admin]').click();await page.screenshot({path:'tmp/ui-audit/mobile-admin.png',fullPage:true});
   const dock=await page.locator('#mobileDock').boundingBox();assert.ok(dock.height<90,'mobile navigation stays a compact horizontal row');
   const dockItems=await page.locator('#mobileDock button').evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().top));
   assert.ok(dockItems.every(top=>top===dockItems[0]));
   await page.setViewportSize({width:1366,height:768});
   await page.locator('#themeToggle').click();
   await page.waitForTimeout(200);
   await page.screenshot({path:'tmp/ui-audit/desktop-dark.png',fullPage:true});
   await page.setViewportSize({width:1024,height:600});
   await page.locator('#systemNav').focus();await page.keyboard.press('Enter');
   await page.waitForFunction(()=>location.hash==='#system');
   await page.locator('#app>aside [data-act=logout]').scrollIntoViewIfNeeded();
   const logout=await page.locator('#app>aside [data-act=logout]').boundingBox();assert.ok(logout.y>=0 && logout.y+logout.height<=601);
   for(const width of [800,1024]) {
    await page.setViewportSize({width,height:768});
    for(const name of ['dashboard','projects','board','mine','worklogs','files','team','admin','users','storage','security','setup','system']) {
     await page.evaluate(v=>location.hash=v,name);await page.waitForFunction(v=>location.hash==='#'+v,name);await page.waitForTimeout(100);
     assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,width+' '+name+' overflow');
    }
   }
   await page.route('**/api/v1/state',async route=>{const response=await route.fetch();const state=await response.json();await route.fulfill({response,json:{...state,setupMode:true}});});
   await page.reload();await page.locator('#setupConfigForm').waitFor();
   assert.equal(await page.locator('#adminNav [data-view]:visible').count(),1);
   assert.ok(await page.locator('#areaSwitcher [data-area=workspace]').isDisabled());
   await page.unroute('**/api/v1/state');
   await page.reload();await page.locator('#view .panel').first().waitFor();
   await page.evaluate(()=>location.hash='dashboard');await page.waitForFunction(()=>location.hash==='#dashboard');
   console.log('PASS Setup Mode navigation and single-MySQL recovery fixture');
  }
  if(role==='employee') {
   await page.route('**/api/v1/state',async route=>{const response=await route.fetch();const state=await response.json();state.me.permissions={};await route.fulfill({response,json:state});});
   await page.reload();await page.waitForFunction(()=>location.hash==='#unavailable');
   assert.equal(await page.locator('#nav [data-view]:visible').count(),0);
   assert.equal(await page.locator('#areaSwitcher').isVisible(),false);
   console.log('PASS account with no permitted sections');
  }
  console.log('PASS role',role);
  await context.close();
 }
 assert.deepEqual(errors,[]);
 console.log('PASS desktop widths, RU/EN/AM, section switching, browser history, role guards, mobile navigation; no browser exceptions');
} finally {await browser?.close().catch(()=>{});await app.stop();mysql.drop();try{fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}catch(e){if(process.platform!=='win32')throw e;}}

