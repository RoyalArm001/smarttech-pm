// Mobile / desktop UI regressions of the v1.4.8 UI audit (opt-in like the other browser tests):
// install Playwright in a test environment and run from the repository root.
// PLAYWRIGHT_MODULE and CHROME_EXECUTABLE can point to an existing test installation.
import '../helpers/isolated-env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createTestMysqlDb } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';
const { chromium, devices } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mobile-ui-'));
const mysql = createTestMysqlDb('bmob');
const password = 'MobileUi#2026!x';
const app = createApp({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', SMARTTECH_DATA_DIR: dir, ...mysql.env, ADMIN_EMAIL: 'super_admin@example.invalid', ADMIN_PASSWORD: password, DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'), AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'), BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
const ids = {};
for (const [role, name] of [['manager', 'Марк Менеджер'], ['employee', 'Ева Сотрудник']]) {
  ids[role] = Number(app.db.run('INSERT INTO users(name,email,password_hash,access) VALUES(?,?,?,?)', name, role + '@example.invalid', hashPasswordSync(password), role).lastInsertRowid);
}
const pid = Number(app.db.run("INSERT INTO projects(name,status,priority,owner_id) VALUES('Очень длинное название проекта для проверки переноса строк','active','high',?)", ids.manager).lastInsertRowid);
for (const r of ['manager', 'employee']) app.db.run('INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)', pid, ids[r], r === 'manager' ? 'lead' : 'member');
for (let i = 1; i <= 6; i++) {
  app.db.run("INSERT INTO tasks(project_id,title,status,priority,assignee_id,due_date,created_by) VALUES(?,?,?,?,?,'2026-12-01',?)", pid, `Задача ${i}`, ['todo', 'progress', 'review'][i % 3], 'medium', ids.manager, ids.manager);
  app.db.run("INSERT INTO work_logs(project_id,user_id,work_date,hours,description,billable) VALUES(?,?,'2026-12-01',2,'Длинное описание выполненной работы для проверки таблицы',1)", pid, ids.employee);
}
// A second project, so the per-project task button can be checked against the other project's tasks.
const pid2 = Number(app.db.run("INSERT INTO projects(name,status,priority,owner_id) VALUES('Другой проект','active','low',?)", ids.manager).lastInsertRowid);
app.db.run('INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)', pid2, ids.manager, 'lead');
app.db.run("INSERT INTO tasks(project_id,title,status,priority,assignee_id,created_by) VALUES(?,'Чужая задача','todo','low',?,?)", pid2, ids.manager, ids.manager);
const addr = await app.start(0, '127.0.0.1');
app.db.run('UPDATE workspace_admin_defaults SET onboarding_enabled = 0 WHERE id = 1');
const origin = 'http://127.0.0.1:' + addr.port;
const errors = [];
let browser;

async function login(page, role) {
  await page.goto(origin);
  await page.locator('#loginForm input[name=email]').fill(role + '@example.invalid');
  await page.locator('#loginPassword').fill(password);
  await page.locator('#loginForm button[type=submit]').click();
  await page.locator('#app').waitFor({ state: 'visible' });
  await page.waitForLoadState('networkidle');
}
async function open(page, view) {
  const base = String(view || '').split('/')[0];
  const expected = base === 'project' ? 'projects' : base;
  await page.evaluate(v => { location.hash = v; }, view);
  await page.waitForFunction(exp => document.querySelector('#app')?.dataset?.view === exp, expected);
  await page.waitForFunction(() => !document.querySelector('#view [aria-busy=true]'));
  await page.waitForLoadState('networkidle');
}
function pngSize(buf) {
  assert.equal(buf.subarray(1, 4).toString(), 'PNG');
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

try {
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}) });
  const iphone = { ...devices['iPhone 13'] }; delete iphone.defaultBrowserType;
  const pixel = { ...devices['Pixel 7'] }; delete pixel.defaultBrowserType;

  // PWA installability on Android and iOS: PNG icons, maskable icon, apple-touch-icon, iOS web-app meta.
  {
    const manifest = await (await fetch(origin + '/manifest.webmanifest')).json();
    const png = manifest.icons.filter(i => i.type === 'image/png');
    for (const [sizes, purpose] of [['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable']]) {
      const icon = png.find(i => i.sizes === sizes && i.purpose === purpose);
      assert.ok(icon, `manifest PNG icon ${sizes} ${purpose}`);
      const res = await fetch(origin + icon.src);
      assert.equal(res.status, 200); assert.equal(res.headers.get('content-type'), 'image/png');
      assert.deepEqual(pngSize(Buffer.from(await res.arrayBuffer())), sizes.split('x').map(Number));
    }
    assert.ok(!manifest.icons.some(i => /any maskable|maskable any/.test(i.purpose || '')), 'no combined "any maskable" purpose');
    const html = await (await fetch(origin + '/')).text();
    assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon.png">/);
    assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/);
    assert.match(html, /viewport-fit=cover/);
    const touch = await fetch(origin + '/apple-touch-icon.png');
    assert.equal(touch.status, 200);
    assert.deepEqual(pngSize(Buffer.from(await touch.arrayBuffer())), [180, 180]);
    console.log('PASS PWA icons and iOS web-app metadata');
  }

  // iPhone: login without page zoom, layout, tables, avatars, read-only task card, resume refresh.
  {
    const context = await browser.newContext({ ...iphone, locale: 'ru-RU' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('iphone: ' + e.message));
    await page.goto(origin);
    const fonts = await page.$$eval('#loginForm input:not([type=checkbox]):not([type=radio])', els => els.filter(e => e.offsetParent).map(e => parseFloat(getComputedStyle(e).fontSize)));
    assert.ok(fonts.length >= 2 && fonts.every(s => s >= 16), 'iOS: login fields >= 16px so Safari does not zoom: ' + fonts);
    assert.equal(await page.locator('#loginForm input[name=email]').getAttribute('autocapitalize'), 'off');
    await login(page, 'employee');

    const cards = await page.$$eval('#view .cards .stat', els => els.slice(0, 2).map(e => { const b = e.getBoundingClientRect(); return { top: Math.round(b.top), w: b.width }; }));
    assert.equal(cards[0].top, cards[1].top, 'stat tiles: two per row on phones');
    assert.ok(cards[0].w < 0.6 * 390);
    for (const view of ['dashboard', 'board', 'mine', 'worklogs', 'files', 'team']) {
      await open(page, view);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 1, `${view}: no horizontal page scroll (${overflow}px)`);
    }
    await open(page, 'worklogs');
    const dateLines = await page.$eval('#view table tr:nth-child(2) td', td => { const r = document.createRange(); r.selectNodeContents(td); return new Set([...r.getClientRects()].map(x => Math.round(x.top))).size; });
    assert.ok(dateLines <= 2, 'worklogs: the date is not broken into one word per line');
    await open(page, 'board');
    // Initials must fit inside the circle (stacked avatars on task cards have a 2px border).
    const avatars = await page.$$eval('.task .avatar', els => els.filter(e => e.offsetParent).map(e => { const r = document.createRange(); r.selectNodeContents(e); const t = r.getBoundingClientRect(), b = e.getBoundingClientRect(), bw = parseFloat(getComputedStyle(e).borderLeftWidth); return Math.max(b.left + bw - t.left, t.right - (b.right - bw)); }));
    assert.ok(avatars.length && avatars.every(d => d <= 0), 'avatar initials fit their circle');

    await open(page, 'files');
    assert.match(await page.locator('#view .stat .l', { hasText: 'Свободно' }).innerText(), /\(100%\)/, 'free space percentage of an empty quota');

    // A task the employee cannot edit opens at its title, not scrolled to the comment box.
    await open(page, 'board');
    await page.locator('.task').first().click();
    await page.locator('#taskWsDlg[open] .tw-ws-body').waitFor();
    await page.waitForTimeout(200);
    const top = await page.evaluate(() => {
      const d = document.querySelector('#taskWsDlg');
      const h = d.querySelector('h2').getBoundingClientRect();
      const b = d.querySelector('.tw-ws-body');
      return { scroll: b ? b.scrollTop : 0, hTop: h.top, dTop: d.getBoundingClientRect().top };
    });
    assert.equal(top.scroll, 0, 'read-only task card starts at the top');
    assert.ok(top.hTop >= top.dTop, 'task title visible');
    await page.evaluate(() => document.querySelector('#taskWsDlg').close());

    // Touch: checkboxes are at least 20px.
    await page.locator('#topActions button.primary').first().click();
    await page.locator('#dlg[open]').waitFor();
    const boxes = await page.$$eval('#dlg input[type=checkbox]', els => els.map(e => e.offsetWidth)); // layout size, not the open animation's transform
    assert.ok(boxes.length && boxes.every(w => w >= 20), 'touch checkboxes >= 20px: ' + boxes);
    await page.evaluate(() => document.querySelector('#dlg').close());
    await page.waitForFunction(() => !document.querySelector('dialog[open]') && document.activeElement?.tagName !== 'INPUT');

    // Returning to the app refreshes state at once (timers are suspended in the background).
    const stateReq = page.waitForRequest(r => new URL(r.url()).pathname === '/api/v1/state', { timeout: 10000 });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await stateReq;

    await context.close();
    console.log('PASS iPhone: login zoom, layout, tables, avatars, task card, resume refresh');
  }

  // Android, Super Admin: admin dock icons are distinct; switching sections never shows the previous page.
  {
    const context = await browser.newContext({ ...pixel, locale: 'ru-RU' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('android: ' + e.message));
    await login(page, 'super_admin');
    await open(page, 'storage');
    const icons = await page.$$eval('#mobileDock button:not(:last-child) svg', els => els.map(e => e.innerHTML));
    assert.equal(new Set(icons).size, icons.length, 'admin dock items have their own icons');
    await open(page, 'setup');
    assert.equal(await page.locator('#btnTestDbConn').count(), 1);
    let release;
    const gate = new Promise(r => { release = r; });
    await page.route('**/api/v1/system', async route => { await gate; await route.continue().catch(() => {}); });
    await page.evaluate(() => { location.hash = 'system'; });
    await page.waitForFunction(() => /Обновления|Updates/.test(document.querySelector('#title').textContent));
    assert.equal(await page.locator('#btnTestDbConn').count(), 0, 'Updates page must not show the setup form while it loads');
    assert.equal(await page.locator('#view [aria-busy=true]').count(), 1);
    release();
    await page.waitForFunction(() => !document.querySelector('#view [aria-busy=true]'));
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.close();
    console.log('PASS Android: admin dock icons, no stale section content');
  }

  // Desktop keeps its layout: stat tiles in one row, sidebar visible, no dock.
  {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'ru-RU' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('desktop: ' + e.message));
    await login(page, 'employee');
    const tops = await page.$$eval('#view .cards .stat', els => new Set(els.map(e => Math.round(e.getBoundingClientRect().top))).size);
    assert.equal(tops, 1, 'desktop: stat tiles in one row');
    assert.equal(await page.locator('#app>aside').isVisible(), true);
    assert.equal(await page.locator('#mobileDock').isVisible(), false);
    await context.close();
    console.log('PASS desktop layout unchanged');
  }

  // Projects list: the «Задачи» button (and the done/total count) opens the board filtered to that project.
  for (const [label, opts] of [['desktop', { viewport: { width: 1366, height: 768 } }], ['iphone', { ...iphone }]]) {
    const context = await browser.newContext({ ...opts, locale: 'ru-RU' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(label + ' projects: ' + e.message));
    await login(page, 'manager');
    await open(page, 'projects');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, label + ': projects page scrolls sideways');
    const row = page.locator('#view tr', { hasText: 'Очень длинное название' });
    // Phones: the button under the project name is on screen without scrolling the table.
    const btn = row.locator('button[data-act="open-board"]:visible', { hasText: 'Задачи' }).first();
    const box = await btn.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= opts.viewport.width, label + ': tasks button on screen');
    await btn.click();
    await page.waitForFunction(() => location.hash === '#board');
    assert.equal(await page.locator('#bp').inputValue(), String(pid));
    const titles = await page.$$eval('#view .task', els => els.map(e => e.textContent));
    assert.equal(titles.length, 6, label + ': only the project tasks are shown');
    assert.ok(titles.every(x => !x.includes('Чужая задача')));
    await open(page, 'projects');
    await page.locator('#view tr', { hasText: 'Другой проект' }).locator('button.link[data-act="open-board"]').click();
    await page.waitForFunction(() => location.hash === '#board');
    assert.equal(await page.locator('#bp').inputValue(), String(pid2));
    assert.equal(await page.locator('#view .task').count(), 1);
    await context.close();
  }
  console.log('PASS projects: task button opens the project tasks');

  assert.deepEqual(errors, []);
  console.log('PASS mobile/desktop UI regressions; no browser exceptions');
} finally { await browser?.close().catch(() => {}); await app.stop(); mysql.drop(); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { if (process.platform !== 'win32') throw e; } }
