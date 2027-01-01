// Load the real application with local static assets and synthetic API responses.
import http from 'node:http';
import { serveStaticFile } from '../../src/core/http.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';

const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await chromium.launch({ headless: true, ...(fs.existsSync(chrome) ? { executablePath: chrome } : {}) });
const server = http.createServer((req, res) => {
  try {
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; img-src 'self' data:; worker-src 'self'");
    serveStaticFile({ publicDir: 'public' }, req, res, new URL(req.url, 'http://localhost'));
  } catch (err) {
    res.writeHead(err.status || 500).end();
  }
});
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const page = await browser.newPage({ viewport: { width: 1350, height: 900 }, hasTouch: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [], requests = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
  const levels = new Map();
  let uid = 1;
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    requests.push(req.postData() || '');
    const config = () => ({ proofLevel: levels.get(uid) || 'medium' });
    if (url.pathname.endsWith('/workspace-config') && req.method() === 'PUT') {
      levels.set(uid, req.postDataJSON().proofLevel);
      return route.fulfill({ json: { workspaceConfig: config() } });
    }
    const me = { id: uid, name: 'Example', access: 'employee', permissions: { dashboard: true },
      workspaceConfig: config(), preferencesStored: true, preferences: { theme: 'dark', language: 'am',
        workspace: {}, dashboard: {}, startView: 'dashboard', accent: 'blue', density: 'comfortable', contentWidth: 'full' } };
    return route.fulfill({ json: url.pathname.endsWith('/state') ?
      { me, users: [me], projects: [], tasks: [], workLogs: [], notifications: [], departments: [], positions: [] } : {} });
  });
  await page.goto(origin + '/#settings/proofreading');
  const box = page.locator('#proofSample');
  const mark = page.locator('.proof-error');
  const menu = page.locator('.proof-menu');
  const level = async name => {
    await page.locator('#proofLevels input[value="' + name + '"]').check();
    await page.waitForFunction(() => !document.querySelector('#proofLevels').disabled);
  };
  const hover = async locator => {
    const rect = await locator.boundingBox();
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  };
  const wait = ms => page.waitForTimeout(ms);
  await box.waitFor();
  assert.ok(await page.locator('input[value=medium]').isChecked());
  await box.fill('Բարեվ,աշխարհ');
  await mark.first().waitFor();
  assert.equal(await box.inputValue(), 'Բարեվ,աշխարհ');
  await hover(mark.first());
  await menu.getByText('Բարև', { exact: true }).waitFor();
  if (process.env.PROOF_PREVIEW) await page.screenshot({ path: process.env.PROOF_PREVIEW });
  await menu.getByText('Բարև', { exact: true }).click();
  assert.equal(await box.inputValue(), 'Բարև,աշխարհ');
  await mark.first().waitFor();
  await hover(mark.first());
  await menu.locator('button').first().click();
  assert.equal(await box.inputValue(), 'Բարև, աշխարհ');
  await box.fill('programmig здарвствуйте կարգավոորումներ');
  for (const word of ['programmig', 'здарвствуйте', 'կարգավոորումներ']) {
    await mark.getByText(word, { exact: true }).or(mark.filter({ hasText: word })).first().waitFor();
  }
  await box.press('Control+Home');
  await box.press('Alt+ArrowDown');
  await menu.locator('button').first().press('Enter');
  assert.ok((await box.inputValue()).startsWith('programming'));
  await box.fill('hello@example.org https://example.org/helo 15.25 v2.5.0 @privte #helo');
  await wait(500);
  assert.equal(await mark.count(), 0);
  await level('high');
  await box.fill('Բարեվ,աշխարհ  խնդրումեմ օգնեք։');
  await page.waitForFunction(() => document.querySelector('#proofSample').value === 'Բարև, աշխարհ խնդրում եմ օգնեք։');
  await box.press('Control+z');
  assert.equal(await box.inputValue(), 'Բարեվ,աշխարհ  խնդրումեմ օգնեք։');
  await box.fill('teh wrold');
  await box.blur();
  assert.equal(await box.inputValue(), 'the world');
  await box.fill('Я знаю что это привте.');
  await wait(450);
  assert.equal(await box.inputValue(), 'Я знаю, что это привет.');
  await box.evaluate(el => {
    el.value = '\n> teh old quote,unchanged';
    el.setSelectionRange(0, 0);
  });
  await box.pressSequentially('teh wrold');
  await wait(450);
  await box.blur();
  assert.equal(await box.inputValue(), 'the world\n> teh old quote,unchanged');
  await page.reload();
  await box.waitFor();
  assert.ok(await page.locator('input[value=high]').isChecked());
  await level('off');
  await box.fill('teh,world ');
  await wait(450);
  assert.equal(await box.inputValue(), 'teh,world ');
  assert.equal(await mark.count(), 0);
  uid = 2;
  await page.reload();
  await box.waitFor();
  assert.ok(await page.locator('input[value=medium]').isChecked());
  await page.setViewportSize({ width: 390, height: 780 });
  await page.evaluate(() => {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = '<input id="wmCompSubject"><input type="password" id="private"><textarea id="wmCompText" rows="3"></textarea>';
    document.body.append(dlg);
    dlg.showModal();
  });
  for (const selector of ['#wmCompSubject', '#wmCompText']) {
    const target = page.locator(selector);
    await target.fill(selector.endsWith('Text') ? 'hello\n'.repeat(9) + 'helo' : 'helo');
    await target.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await mark.last().waitFor();
    const rect = await mark.last().boundingBox();
    await page.touchscreen.tap(rect.x + 6, rect.y + 6);
    await menu.getByText('hello', { exact: true }).tap();
    assert.ok((await target.inputValue()).endsWith('hello'));
  }
  await page.locator('#private').fill('helo');
  await wait(350);
  assert.equal(await mark.count(), 0);
  assert.ok(!requests.some(data => /Բարեվ|helo|programmig|привте/.test(data)));
  assert.deepEqual(errors, []);
  console.log('Proofreading UI, punctuation, dictionaries, corrections, settings, mobile taps and exclusions passed.');
} finally {
  server.close();
  await browser.close();
}
