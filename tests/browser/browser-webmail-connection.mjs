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
    serveStaticFile({ publicDir: 'public' }, req, res, new URL(req.url, 'http://localhost'));
  } catch (err) {
    res.writeHead(err.status || 500).end();
  }
});
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const page = await browser.newPage({ viewport: { width: 1350, height: 800 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const requests = [];
  const defaults = {
    imapHost: 'imap.example.org', imapPort: 993, imapSecurity: 'tls',
    smtpHost: 'smtp.example.org', smtpPort: 465, smtpSecurity: 'tls',
  };
  const primary = { ...defaults, configured: true, status: 'connected', email: 'one@example.org', accountId: '' };
  const extra = { ...primary, email: 'two@example.org', accountId: 'second' };
  let accounts = [];
  let enabled = true;
  let authFailure = false;
  const employee = { id: 2, name: 'Example', email: primary.email, access: 'employee', permissions: { dashboard: true } };
  await page.route('**/*', async route => {
    const req = route.request();
    const { pathname, searchParams, origin: host } = new URL(req.url());
    if (host !== origin) return route.abort();
    if (!pathname.startsWith('/api/')) return route.continue();
    const path = pathname.replace(/^\/api\/(v1\/)?/, '/');
    const id = searchParams.get('accountId') || '';
    requests.push({ path, id });
    const account = accounts.find(a => a.accountId === id) || {};
    const ok = json => route.fulfill({ json });
    if (path === '/state') return ok({
      me: { ...employee, webmail: { enabled, configured: accounts.length > 0, email: accounts[0]?.email } },
      users: [employee], projects: [], tasks: [], workLogs: [], notifications: [], departments: [], positions: [],
    });
    if (path === '/webmail/status' && id && !account.configured) {
      return route.fulfill({ status: 404, json: { code: 'MAIL_ACCOUNT_MISSING' } });
    }
    if (path === '/webmail/status') return ok({ enabled, account, accounts, autoMode: 'auto_and_manual', defaults });
    if (path === '/webmail/folders') return ok({
      folders: [
        { path: 'INBOX', name: 'INBOX', role: 'inbox', total: 1, unseen: 1 },
        { path: 'Sent', name: 'Sent', role: 'sent', total: 0, unseen: 0 },
        { path: 'Archive', name: 'Archive', role: 'archive', total: 0, unseen: 0 },
        { path: 'INBOX.Archive', name: 'INBOX.Archive', role: 'archive', total: 0, unseen: 0 },
        { path: 'INBOX.Junk', name: 'INBOX.Junk', role: 'junk', hasSpecialAttr: true, total: 0, unseen: 0 },
        { path: 'Junk', name: 'Junk', role: 'junk', total: 0, unseen: 0 },
        { path: 'spam', name: 'spam', role: 'junk', total: 0, unseen: 0 },
        { path: 'Trash', name: 'Trash', role: 'trash', total: 0, unseen: 0 },
      ],
    });
    if (path === '/webmail/messages') {
      if (authFailure) return route.fulfill({ status: 401, json: { code: 'MAIL_AUTH_FAILED', error: 'Mail authentication failed' } });
      return ok({ messages: [] });
    }
    if (path === '/admin/webmail/users/2') return ok({ user: employee, defaults, accounts: [primary], account: primary });
    if (path.endsWith('/discover')) {
      requests.at(-1).body = req.postDataJSON();
      return ok(defaults);
    }
    return ok({});
  });
  const nav = page.locator('#nav [data-view="mail"]');
  const forbidden = page.locator('#view input[type=password], .wm-dlg input[type=password], #wmConnectForm, [data-wm-add], #wmSetConfig');
  const refreshState = () => page.evaluate(() => refresh({ background: true }));
  await page.goto(origin + '/#mail');
  await page.waitForFunction(() => location.hash === '#dashboard' && !document.querySelector('#app').hidden);
  assert.equal(await nav.isVisible(), false);
  assert.equal(requests.some(r => r.path.startsWith('/webmail/')), false);
  await page.setViewportSize({ width: 375, height: 800 });
  await page.locator('#mobileMenuBtn').click();
  assert.equal(await page.locator('#mobileSheet [data-view="mail"], #mobileDock [data-view="mail"]').count(), 0);
  await page.evaluate(() => closeMobileSheet());
  accounts = [primary, extra];
  await refreshState();
  await page.locator('#mobileMenuBtn').click();
  await page.locator('#mobileSheet [data-view="mail"]').waitFor();
  await page.evaluate(() => closeMobileSheet());
  await page.setViewportSize({ width: 1350, height: 800 });
  await nav.click();
  await page.locator('.wm-workspace').waitFor();
  assert.equal(await forbidden.count(), 0);
  // Duplicate Spam/Archive folders collapse to 1 each, and folder panel closes/reopens via X / Open buttons
  assert.equal(await page.locator('[data-wm-folder]').count(), 5);
  await page.locator('#wmBtnCloseFolders').click();
  await page.locator('.wm-workspace.is-folders-collapsed').waitFor();
  assert.equal(await page.locator('.wm-sidebar').isVisible(), false);
  await page.locator('#wmBtnOpenFolders').click();
  await page.locator('.wm-sidebar').waitFor({ state: 'visible' });
  await page.locator('.wm-mail-picker').selectOption('second');
  await page.locator('.wm-workspace').waitFor();
  assert.ok(requests.some(r => r.path === '/webmail/messages' && r.id === 'second'));
  await refreshState();
  await page.locator('.wm-workspace').waitFor();
  assert.equal(await page.locator('.wm-mail-picker').inputValue(), 'second');
  await page.locator('#wmBtnSettings').click();
  await page.locator('[data-wm-stab="connection"]').click();
  assert.equal(await forbidden.count(), 0);
  assert.equal(await page.locator('[data-wm-stab="employees"]').count(), 0);
  await page.evaluate(() => document.querySelector('.wm-settings-dlg').close());
  accounts = [primary];
  await refreshState();
  await page.locator('.wm-workspace').waitFor();
  assert.equal(requests.filter(r => r.path === '/webmail/messages').at(-1).id, '');
  accounts = [extra];
  await refreshState();
  await page.locator('.wm-workspace').waitFor();
  assert.equal(requests.filter(r => r.path === '/webmail/messages').at(-1).id, 'second');
  authFailure = true;
  await page.locator('#wmBtnRefresh').click();
  await page.locator('#wmStripTestBtn').waitFor();
  assert.equal(await page.locator('#login').isVisible(), false);
  assert.equal(await forbidden.count(), 0);
  authFailure = false;
  await page.locator('#wmStripTestBtn').click();
  await page.locator('.wm-workspace').waitFor();
  accounts = [];
  await refreshState();
  assert.equal(await nav.isVisible(), false);
  assert.equal(new URL(page.url()).hash, '#dashboard');
  assert.equal(await page.locator('.wm-workspace').count(), 0);
  accounts = [{ ...primary, status: 'needs_reauth' }, extra];
  await refreshState();
  await nav.click();
  await page.locator('.wm-workspace').waitFor();
  assert.equal(await page.locator('.wm-mail-picker').inputValue(), 'second');
  enabled = false;
  accounts = [primary];
  await refreshState();
  assert.equal(await nav.isVisible(), false);
  assert.ok(!requests.some(r => /\/webmail\/(connect|disconnect|discover)$/.test(r.path)));

  // Only the super admin editor may show credentials or discover a server.
  const editor = role => page.evaluate(async access => {
    S.me.access = access;
    const ctx = { api, esc, tr: s => AppI18n.translate(s), isSuperAdmin, isAdmin, toast, S };
    await SmartTechWebmail.renderEmployeeCardMailTab(document.querySelector('#view'), { id: 2 }, ctx);
    return canOpenView('users/mail');
  }, role);
  assert.equal(await editor('admin'), false);
  assert.equal(await forbidden.count(), 0);
  assert.equal(await editor('super_admin'), true);
  await page.locator('[data-add-mail]').click();
  const form = page.locator('#wmAdmEmpForm');
  assert.equal(await form.locator('[name=password]').inputValue(), '');
  await form.locator('[name=email]').fill(extra.email);
  await form.getByText(/imap.example.org/).waitFor();
  assert.deepEqual(requests.find(r => r.path.endsWith('/discover')).body, { email: extra.email });
  assert.deepEqual(errors, []);
  console.log('Managed Mail navigation, inboxes, recovery and super admin editor passed.');
} finally {
  server.close();
  await browser.close();
}
