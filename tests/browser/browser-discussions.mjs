// v1.7.0 browser check (opt-in like the other browser tests): footer & version, Help Center, legal and security
// pages, project Suggestions & Discussions on desktop and iPhone, RU/EN/AM and dark theme.
// PLAYWRIGHT_MODULE and CHROME_EXECUTABLE can point to an existing test installation; SCREENSHOT_DIR keeps screenshots.
import '../helpers/isolated-env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createTestMysqlDb } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { formatDisplayVersion } from '../../lib/versioning.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';
const { chromium, devices } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const version = formatDisplayVersion(JSON.parse(fs.readFileSync(new URL('../../version.json', import.meta.url), 'utf8')).version);
const year = String(new Date().getFullYear());
const shots = process.env.SCREENSHOT_DIR || '';
if (shots) fs.mkdirSync(shots, { recursive: true });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-disc-ui-'));
const mysql = createTestMysqlDb('bdisc');
const password = 'Discuss#2026!x';
const app = createApp({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', SMARTTECH_DATA_DIR: dir, ...mysql.env, ADMIN_EMAIL: 'super_admin@example.invalid', ADMIN_PASSWORD: password, DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'), AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'), BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
const ids = {};
for (const [role, name] of [['manager', 'Mark Manager'], ['employee', 'Eva Employee']]) {
  ids[role] = Number(app.db.run('INSERT INTO users(name,email,password_hash,access) VALUES(?,?,?,?)', name, role + '@example.invalid', hashPasswordSync(password), role).lastInsertRowid);
}
const pid = Number(app.db.run("INSERT INTO projects(name,client,status,priority,owner_id) VALUES('Harbor Platform','ACME','active','high',?)", ids.manager).lastInsertRowid);
app.db.run('INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)', pid, ids.manager, 'lead');
app.db.run('INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)', pid, ids.employee, 'member');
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
  await page.evaluate(v => { location.hash = v; }, view);
  await page.waitForFunction(() => !document.querySelector('#view [aria-busy=true]'));
  await page.waitForLoadState('networkidle');
}
const overflow = page => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const shot = (page, name) => (shots ? page.screenshot({ path: path.join(shots, name + '.png'), fullPage: true }) : null);
const cyrillic = s => /[А-Яа-яЁё]/.test(s);

try {
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}) });
  const iphone = { ...devices['iPhone 13'] }; delete iphone.defaultBrowserType;
  const upload = path.join(dir, 'proposal.txt');
  fs.writeFileSync(upload, 'Attachment for the suggestion\n');
  let did;

  // Login page: footer with the current year, company and installed version; legal pages open in a dialog.
  {
    const context = await browser.newContext({ viewport: { width: 1366, height: 800 }, locale: 'ru-RU' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('login: ' + e.message));
    await page.goto(origin);
    await page.waitForFunction(v => document.querySelector('#loginFooter')?.textContent.includes(v), version);
    const foot = await page.locator('#loginFooter').innerText();
    assert.ok(foot.includes(`© ${year} Smart Tech LLC`), foot);
    await page.locator('#loginFooter [data-info-link="legal/privacy"]').click();
    await page.locator('#dlg[open] .info-dialog h3').first().waitFor();
    assert.equal(await page.locator('#dlgForm h2').innerText(), 'Политика конфиденциальности');
    await page.locator('#dlgForm .info-dialog').evaluate(() => 0);
    await page.locator('#infoCloseBtn').click();
    await page.locator('#loginFooter [data-info-link="help"]').click();
    await page.locator('#dlg[open] .help-card').first().waitFor();
    await page.locator('#dlg .help-card[data-help-topic="security"]').click();
    await page.locator('#dlg .help-article h2').waitFor();
    assert.equal(await page.locator('#dlg .help-article h2').innerText(), 'Безопасность аккаунта');
    assert.equal(await page.locator('#dlg .help-card[data-help-topic="admin"]').count(), 0, 'admin help hidden before sign-in');
    await shot(page, 'login-help-dialog');
    await context.close();
    console.log('PASS login footer, legal and help dialog');
  }

  // Employee on desktop: footer, contextual help, search, role-aware topics, legal & security pages, a new suggestion.
  {
    const context = await browser.newContext({ viewport: { width: 1366, height: 860 }, locale: 'ru-RU' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('desktop: ' + e.message));
    await login(page, 'employee');
    await open(page, 'projects');
    const foot = await page.locator('#appFooter').innerText();
    assert.ok(foot.includes(`© ${year} Smart Tech LLC`) && foot.includes(version), foot);
    await page.locator('#topActions .help-ctx').click();
    await page.waitForFunction(() => location.hash === '#help/projects');
    assert.equal(await page.locator('#view .help-article h2').innerText(), 'Проекты');
    await page.locator('#view [data-help-topic=""]').first().click();
    await page.waitForFunction(() => location.hash === '#help');
    assert.equal(await page.locator('#view .help-card[data-help-topic="admin"]').count(), 0, 'employees do not see admin help');
    await page.locator('#helpSearch').fill('Google');
    await page.waitForFunction(() => [...document.querySelectorAll('#view .help-group .help-card[data-help-topic]')].length <= 4);
    const hits = await page.$$eval('#view .help-card[data-help-topic]', els => els.map(e => e.dataset.helpTopic));
    assert.ok(hits.includes('google-drive'), hits.join(','));
    assert.ok(!hits.includes('approvals'), hits.join(','));
    for (const [link, heading] of [['security-info', 'Информация о безопасности'], ['legal/terms', 'Условия использования'], ['legal/copyright', 'Авторские права']]) {
      await page.locator(`#appFooter [data-info-link="${link}"]`).click();
      await page.waitForFunction(h => document.querySelector('#title')?.textContent === h, heading);
      assert.ok((await page.locator('#view .help-article').innerText()).length > 200);
    }
    assert.ok((await page.locator('#view').innerText()).includes(`© ${year} Smart Tech LLC`));

    // Project tabs and a new suggestion with a mention and an attachment.
    await open(page, `project/${pid}`);
    await page.locator('.proj-tabs button', { hasText: 'Предложения и обсуждения' }).click();
    await page.waitForFunction(p => location.hash === `#project/${p}/discussions`, pid);
    await page.locator('#discList .empty').waitFor();
    await page.locator('#topActions [data-disc-new="suggestion"]').click();
    await page.locator('#ndTitle').fill('Automate the weekly report');
    await page.locator('#ndBody').fill('Generate it from time entries.');
    await page.waitForFunction(() => document.querySelectorAll('#ndMention option').length > 1);
    await page.locator('#ndMention').selectOption(String(ids.manager));
    await page.locator('#ndFiles').setInputFiles(upload);
    assert.equal(await page.locator('#ndChips .chip').count(), 2);
    assert.ok((await page.locator('#ndBody').inputValue()).includes('@Mark Manager'));
    await page.locator('#fSave').click();
    await page.waitForFunction(p => new RegExp(`^#project/${p}/discussions/\\d+$`).test(location.hash), pid);
    did = Number((await page.evaluate(() => location.hash)).split('/').pop());
    await page.locator('#discDetail .disc-title').waitFor();
    assert.equal(await page.locator('#discDetail .disc-title').innerText(), 'Automate the weekly report');
    assert.equal(await page.locator('#discDetail .disc-main .mention').innerText(), '@Mark Manager');
    assert.equal(await page.locator('#discDetail .disc-main .disc-file').count(), 1);
    assert.equal(await page.locator('#dStatus').count(), 0, 'members cannot change the status');
    await page.locator('#rpBody').fill('I can prepare a draft.');
    await page.locator('#rpSend').click();
    await page.waitForFunction(() => document.querySelectorAll('#discDetail .disc-reply').length === 1);
    await shot(page, 'desktop-discussion-detail');
    await context.close();
    console.log('PASS desktop: footer, help, legal, security, new suggestion, reply');
  }

  // Project lead on iPhone: list, accept, convert to a task; no sideways scrolling.
  {
    const context = await browser.newContext({ ...iphone, locale: 'ru-RU' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('iphone: ' + e.message));
    await login(page, 'manager');
    await open(page, `project/${pid}/discussions`);
    await page.locator('#discList .disc-item').first().waitFor();
    assert.ok(await overflow(page) <= 1, 'iphone list overflow');
    assert.deepEqual(await page.$$eval('.proj-tabs button', els => els.filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.textContent)), [], 'project tabs are not clipped');
    assert.equal(await page.locator('.disc-stat.disc-stat b').first().innerText(), '1');
    await shot(page, 'iphone-discussion-list');
    await page.locator('#discList .disc-item').first().click();
    await page.waitForFunction(d => location.hash.endsWith('/discussions/' + d), did);
    await page.locator('#dStatus').waitFor();
    assert.ok(await overflow(page) <= 1, 'iphone detail overflow');
    await page.locator('#dStatus').selectOption('accepted');
    await page.locator('#dStatusNote').fill('Approved');
    await page.locator('#dStatusSave').click();
    await page.locator('#dConvert').waitFor();
    await page.locator('#dConvert').click();
    await page.locator('#dlg[open] input[name=title]').waitFor();
    await page.locator('#dlg select[name=assigneeId]').selectOption(String(ids.employee));
    await page.locator('#fSave').click();
    await page.locator('#discDetail .disc-task .link').waitFor();
    assert.equal(await page.locator('#discDetail .disc-task .link').innerText(), 'Automate the weekly report');
    assert.equal(await page.locator('#dConvert').count(), 0);
    assert.deepEqual(await page.$$eval('.disc-history li b', els => els.map(e => e.textContent.trim())),
      ['Предложение создано', 'Ожидает → Принято', 'Преобразовано в задачу']);
    await shot(page, 'iphone-discussion-converted');
    // The new task is on the project's board.
    await open(page, 'board');
    assert.ok((await page.locator('#view').innerText()).includes('Automate the weekly report'));
    await context.close();
    console.log('PASS iphone: accept and convert suggestion to a task');
  }

  // English and Armenian on a dark-mode device (default theme "system"): new screens contain no Russian interface text.
  for (const lang of ['en', 'am']) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: lang === 'en' ? 'en-US' : 'hy-AM', colorScheme: 'dark' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(lang + ': ' + e.message));
    await login(page, 'manager');
    await page.evaluate(l => selectLanguage(l), lang);
    for (const v of [`project/${pid}/discussions`, `project/${pid}/discussions/${did}`, 'help', 'help/discussions', 'security-info', 'legal/privacy']) {
      await open(page, v);
      await page.waitForTimeout(150);
      const text = `${await page.locator('#title').innerText()}\n${await page.locator('#view').innerText()}\n${await page.locator('#appFooter').innerText()}`;
      const ru = text.split('\n').filter(cyrillic);
      assert.deepEqual(ru, [], `${lang} ${v}: Russian text left: ${ru.join(' | ')}`);
      if (lang === 'am') assert.ok(/[Ա-և]/.test(text), `am ${v}: Armenian text expected`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await open(page, `project/${pid}/discussions/${did}`);
    await shot(page, `${lang}-dark-discussion`);
    await context.close();
    console.log(`PASS ${lang}: translated new screens, dark theme`);
  }

  assert.deepEqual(errors, []);
  console.log('PASS v1.7.0 help, legal, security and project discussions UI; no browser exceptions');
} finally {
  await browser?.close();
  await app.stop();
  mysql.drop();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
