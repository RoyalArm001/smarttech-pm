// Personal webmail setup regression, synthetic accounts and intercepted requests only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';

const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await chromium.launch({ headless: true, ...(fs.existsSync(chrome) ? { executablePath: chrome } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 740 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><meta charset="utf-8"><div id="app" data-view="mail"><main><div id="view"></div></main></div>',
  }));
  await page.goto('http://localhost/fixture');
  await page.addStyleTag({ path: 'public/styles/app.css' });
  await page.addScriptTag({ path: 'public/js/core/i18n.js' });
  await page.addScriptTag({ path: 'public/js/features/webmail/webmail-ui.js' });
  await page.evaluate(async () => {
    AppI18n.setLanguage('am');
    AppI18n.setTheme('dark');
    const defaults = {
      imapHost: 'imap.example.org', imapPort: 993, imapSecurity: 'tls',
      smtpHost: 'smtp.example.org', smtpPort: 465, smtpSecurity: 'tls',
    };
    const accounts = [];
    window.requests = [];
    window.admin = true;
    window.ctx = {
      isAdmin: () => admin, isCurrent: () => true, esc: String, tr: AppI18n.translate,
      S: { me: { name: 'Example', id: 1 } }, setHeader() {}, toast() {},
      api: async (method, url, body) => {
        requests.push({ method, url, body });
        if (url.endsWith('/discover')) {
          if (body.email.endsWith('@unknown.test')) throw new Error('Серверы не найдены или не разрешены. Укажите их вручную.');
          return defaults;
        }
        if (url.includes('/connect')) {
          const account = { ...defaults, configured: true, status: 'connected', email: body.email, accountId: accounts.length ? 'second' : '' };
          accounts.push(account);
          return { account };
        }
        if (url.includes('/status')) return {
          enabled: true, autoMode: 'auto_only', defaults, suggestedEmail: 'one@example.org',
          accounts: [...accounts], account: accounts.find(a => a.accountId === (new URL(url, location.href).searchParams.get('accountId') || '')) || {},
        };
        if (url.includes('/folders')) return { folders: [{ path: 'INBOX' }] };
        if (url.includes('/messages')) return { messages: [] };
        return { ok: true };
      },
    };
    await SmartTechWebmail.render('', ctx);
  });
  const form = page.locator('#wmConnectForm');
  const field = name => form.locator(`[name="${name}"]`);
  await form.getByText(/imap.example.org/).waitFor();
  assert.equal(await page.locator('.wm-status-strip').count(), 0);
  assert.equal(await page.locator('.wm-connect-card .badge').count(), 1);
  assert.equal(await field('email').isEditable(), true);
  assert.deepEqual(await page.evaluate(() => requests.at(-1).body), { email: 'one@example.org' });
  await field('password').fill('fixture');
  await form.locator('[data-mail-reveal]').click();
  assert.equal(await field('password').getAttribute('type'), 'text');
  await form.locator('[data-mail-reveal]').click();
  if (process.env.MAIL_PREVIEW) await page.screenshot({ path: process.env.MAIL_PREVIEW + '-desktop.png' });
  await page.setViewportSize({ width: 360, height: 780 });
  await field('email').fill('other@unknown.test');
  await field('imapHost').waitFor();
  assert.equal(await field('autoServer').isChecked(), false);
  assert.equal(await field('password').inputValue(), 'fixture');
  await field('smtpSecurity').selectOption('starttls');
  assert.equal(await field('smtpPort').inputValue(), '587');
  if (process.env.MAIL_PREVIEW) await page.screenshot({ path: process.env.MAIL_PREVIEW + '-mobile.png', fullPage: true });
  assert.ok(await page.locator('.wm-connect-card').evaluate(el => el.scrollWidth <= el.clientWidth));
  await field('email').fill('first@example.org');
  await field('autoServer').check();
  await form.locator('#wmBtnTestConn').click();
  await form.locator('.alert-ok').waitFor();
  assert.equal(await page.evaluate(() => requests.at(-1).body.smtpHost), 'smtp.example.org');
  await form.locator('#wmBtnSaveConn').click();
  await page.locator('[data-wm-add]').click();
  assert.equal(await field('email').inputValue(), '');
  assert.equal(await field('password').inputValue(), '');
  await field('email').fill('another@example.org');
  await field('password').fill('other-fixture');
  await form.locator('#wmBtnSaveConn').click();
  await page.waitForFunction(() => requests.some(r => r.url.includes('/messages?') && r.url.includes('accountId=second')));
  assert.equal(await page.locator('.wm-mail-picker').inputValue(), 'second');
  assert.ok(await page.evaluate(() => requests.some(r => r.url.endsWith('/connect?accountId=new'))));
  await page.evaluate(async () => {
    window.admin = false;
    ctx.api = async () => ({ enabled: true, autoMode: 'auto_only', account: {}, accounts: [] });
    await SmartTechWebmail.render('', ctx);
  });
  assert.equal(await page.locator('input, [data-wm-add]').count(), 0);
  assert.equal(await page.locator('#wmBtnReloadStatus').count(), 1);
  assert.deepEqual(errors, []);
  console.log('Personal mail connection and mailbox switch passed.');
} finally {
  await browser.close();
}
