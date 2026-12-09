// Browser regressions for the v1.4.6 QA report (QA-05..QA-08, QA-14..QA-17).
// Opt-in like tests/browser-navigation.mjs: needs Playwright (PLAYWRIGHT_MODULE / CHROME_EXECUTABLE).
import './isolated-env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createApp } from '../src/app.mjs';
import { hashPasswordSync } from '../src/crypto.mjs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-regress-'));
const password = 'LocalBrowser#2026!';
const app = createApp({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', SMARTTECH_DATA_DIR: dir, ADMIN_EMAIL: 'super_admin@example.invalid', ADMIN_PASSWORD: password, DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'), AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'), BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
for (const role of ['admin', 'employee']) app.db.run('INSERT INTO users(name,email,password_hash,access) VALUES(?,?,?,?)', role, role + '@example.invalid', hashPasswordSync(password), role);
const empId = app.db.get("SELECT id FROM users WHERE access='employee'").id;
app.db.run("INSERT INTO notifications (user_id, type, title, body, created_at) VALUES (?, 'task_assigned', 'Назначена задача: QA', '', datetime('now'))", empId);
const addr = await app.start(0, '127.0.0.1');
const origin = 'http://127.0.0.1:' + addr.port;
let browser;
const errors = [];

async function login(page, role) {
  await page.locator('#loginForm input[name=email]').fill(role + '@example.invalid');
  await page.locator('#loginPassword').fill(password);
  await page.locator('#loginForm button[type=submit]').click();
  await page.locator('#app').waitFor({ state: 'visible' });
}
async function logout(page) {
  await page.evaluate(() => document.querySelector('#app>aside [data-act=logout]').click());
  await page.locator('#login').waitFor({ state: 'visible' });
}

try {
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}) });

  // QA-05: a late 401 of a request sent by an ended session must not sign out the next user.
  {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('QA-05: ' + e.message));
    await page.goto(origin);
    await login(page, 'super_admin');
    let release, requested;
    const gate = new Promise(r => { release = r; }), started = new Promise(r => { requested = r; });
    let held = false;
    // Only the first request (sent by the session that is about to end) is held and answered with 401.
    await page.route('**/api/v1/files?*', async route => { if (held) return route.continue(); held = true; requested(); await gate; await route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Требуется вход"}' }); });
    await page.evaluate(() => { location.hash = 'files'; });
    await started;
    await logout(page);
    await login(page, 'employee');
    const late = page.waitForResponse(r => r.url().includes('/api/v1/files?') && r.status() === 401);
    release(); await late; await page.waitForTimeout(300);
    assert.equal(await page.locator('#app').isVisible(), true, 'QA-05: the new session stays signed in');
    assert.equal(await page.locator('#login').isVisible(), false);
    await page.unroute('**/api/v1/files?*');
    // A genuine 401 of the current session still returns to the login screen.
    await page.route('**/api/v1/state', route => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"x"}' }));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.locator('#login').waitFor({ state: 'visible' });
    await context.close();
    console.log('PASS QA-05 stale 401 of an ended session is ignored');
  }

  // QA-06 / QA-17: denied notification permission is reported honestly; the bell stays reachable.
  {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    await context.addInitScript(() => {
      let perm = 'default';
      window.Notification = class { static get permission() { return perm; } static requestPermission() { perm = 'denied'; return Promise.resolve('denied'); } };
    });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('QA-06: ' + e.message));
    await page.goto(origin);
    await login(page, 'employee');
    assert.equal(await page.locator('#notifBellBtn').isVisible(), true, 'QA-17: bell visible without unread notifications');
    await page.locator('#quickNotifBtn').click();
    await page.waitForFunction(() => /запретил|blocked|արգել/i.test(document.querySelector('#toast').textContent));
    assert.equal(await page.locator('#toast').evaluate(el => el.classList.contains('err')), true, 'QA-06: shown as a warning');
    assert.equal(await page.locator('#quickNotifBtn').isVisible(), true, 'QA-06: not presented as activated');
    await context.close();
    console.log('PASS QA-06/QA-17 notification permission states');
  }

  // QA-07: clicking "install" / a download link is not an installation.
  {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('QA-07: ' + e.message));
    await page.goto(origin);
    await login(page, 'employee');
    await page.locator('#quickDownloadBtn').click();
    await page.locator('#btnPwaInstall').click();
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => localStorage.getItem('smarttech-app-downloaded')), null, 'QA-07: no install flag without installation');
    await page.evaluate(() => document.querySelector('#dlg').open && document.querySelector('#dlg').close());
    assert.equal(await page.locator('#quickDownloadBtn').isVisible(), true);
    // Dismissed prompt: still not installed. Accepted prompt / appinstalled: installed.
    for (const outcome of ['dismissed', 'accepted']) {
      await page.evaluate(o => {
        const e = new Event('beforeinstallprompt', { cancelable: true });
        e.prompt = () => {}; e.userChoice = Promise.resolve({ outcome: o });
        window.dispatchEvent(e);
      }, outcome);
      await page.locator('#quickDownloadBtn').click();
      if (outcome === 'accepted') await page.waitForFunction(() => localStorage.getItem('smarttech-app-downloaded') === '1', null, { timeout: 15000 });
      else await page.waitForTimeout(300);
      await page.evaluate(() => document.querySelector('#dlg').open && document.querySelector('#dlg').close());
      assert.equal(await page.evaluate(() => localStorage.getItem('smarttech-app-downloaded')), outcome === 'accepted' ? '1' : null, 'QA-07 ' + outcome);
    }
    assert.equal(await page.locator('#quickDownloadBtn').isVisible(), false);
    // A later install offer from the browser means the app is not installed any more.
    await page.evaluate(() => { const e = new Event('beforeinstallprompt', { cancelable: true }); e.prompt = () => {}; e.userChoice = new Promise(() => {}); window.dispatchEvent(e); });
    assert.equal(await page.locator('#quickDownloadBtn').isVisible(), true);
    await context.close();
    console.log('PASS QA-07 install state follows the browser');
  }

  // QA-08 / QA-15: mobile menu sheet keyboard access, dock active item, backup only in Admin.
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('QA-08: ' + e.message));
    await page.goto(origin);
    await login(page, 'super_admin');
    await page.evaluate(() => { location.hash = 'board'; });
    await page.waitForFunction(() => document.querySelector('#mobileDock [data-view=board]'));
    assert.equal(await page.locator('#mobileDock [data-view=board]').getAttribute('class'), 'active', 'QA-15: open section active in dock');
    const menu = page.locator('#mobileMenuBtn');
    assert.equal(await menu.getAttribute('aria-expanded'), 'false');
    await menu.click();
    assert.equal(await page.locator('#mobileMenuBtn').getAttribute('aria-expanded'), 'true');
    assert.equal(await page.evaluate(() => document.querySelector('#mobileSheet').contains(document.activeElement)), true, 'QA-08: focus moves into the sheet');
    assert.equal(await page.locator('#mobileSheet [data-act=download-backup]').count(), 0, 'QA-15: backup only in Admin area');
    for (let i = 0; i < 25; i++) await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.querySelector('#mobileSheet').contains(document.activeElement)), true, 'QA-08: Tab stays in the sheet');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#mobileSheet').isVisible(), false, 'QA-08: Escape closes the sheet');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'mobileMenuBtn', 'QA-08: focus returns to the menu button');
    await page.evaluate(() => { location.hash = 'admin'; });
    await page.locator('.admin-grid').waitFor();
    await page.locator('#mobileMenuBtn').click();
    assert.equal(await page.locator('#mobileSheet [data-act=download-backup]').count(), 1);
    await context.close();
    console.log('PASS QA-08/QA-15 mobile menu sheet and dock');
  }

  // QA-14: no Russian leftovers on Files and Updates pages in EN / AM.
  {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push('QA-14: ' + e.message));
    // Render every optional block of the Updates page (Git checkout, recovery, failed backup),
    // whatever this machine's checkout looks like: production and CI show them.
    await page.route('**/api/v1/system', async route => {
      // The Updates page polls; a request still in flight when the context closes must not crash the run.
      let response, info;
      try { response = await route.fetch(); info = await response.json(); } catch { return route.abort().catch(() => {}); }
      await route.fulfill({ response, json: {
        ...info,
        latest: { version: '9.9.9', published: '2026-12-09T08:00:00Z', notes: 'notes' }, available: true, checkedAt: '2026-12-09T09:00:00Z',
        git: { available: true, branch: 'main', detached: true, headSha: 'abc1234', remoteSha: 'def5678', latestTag: 'v1.4.7', commitsAhead: 2, remoteHeadAt: '2026-12-09T09:00:00Z', remoteHeadMessage: 'Release', updateAvailable: true, dirty: true, fetchError: '' },
        backup: { at: '2026-12-09T09:00:00Z', encrypted: true, filename: 'b.enc', status: 'failed', failedAt: '2026-12-09T10:00:00Z' },
        previous: 'r-1', recovery: { at: '2026-12-09T09:00:00Z', ok: true, kind: 'restart', reason: 'health' },
      } });
    });
    await page.goto(origin);
    await login(page, 'super_admin');
    for (const language of ['en', 'am']) {
      await page.locator('#languageSelect').selectOption(language);
      for (const view of ['files', 'system']) {
        const loaded = page.waitForResponse(r => new URL(r.url()).pathname.startsWith(view === 'system' ? '/api/v1/system' : '/api/v1/files'));
        await page.evaluate(v => { location.hash = v; }, view);
        await loaded;
        await page.waitForLoadState('networkidle');
        // The page renders, then the DOM translator runs: wait for the final state instead of a fixed delay.
        const russianLeft = async () => {
          const text = await page.locator('main').innerText();
          return [...new Set(text.match(/[А-Яа-яЁё][А-Яа-яЁё ,.:«»()-]{3,}/g) || [])].map(s => s.trim());
        };
        let russian = await russianLeft();
        for (let i = 0; russian.length && i < 40; i++) { await page.waitForTimeout(100); russian = await russianLeft(); }
        assert.deepEqual(russian, [], `QA-14 ${language} ${view}`);
      }
    }
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.close();
    console.log('PASS QA-14 EN/AM translations on Files and Updates');
  }

  // QA-16: the last seen notification id is kept per user.
  {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const page = await context.newPage();
    await page.goto(origin);
    await login(page, 'employee');
    await page.waitForFunction(() => Object.keys(localStorage).some(k => k.startsWith('smarttech-last-notif-id')), null, { timeout: 15000 });
    const keys = await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('smarttech-last-notif-id')));
    assert.deepEqual(keys, ['smarttech-last-notif-id-' + empId], 'QA-16: marker is stored per user, no shared key');
    await context.close();
    console.log('PASS QA-16 per-user notification marker (user ' + empId + ')');
  }

  assert.deepEqual(errors, []);
  console.log('PASS browser regressions for QA-05..QA-08, QA-14..QA-17; no browser exceptions');
} finally { await browser?.close(); await app.stop(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
