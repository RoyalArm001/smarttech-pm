// Standalone PWA installability, Service Worker caching policy & Push readiness regression (R35).
import '../helpers/isolated-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createApp } from '../../src/core/app.mjs';
import { formatDisplayVersion } from '../../lib/versioning.mjs';
import { createTestMysqlDb } from '../helpers/helpers.mjs';

const { chromium, devices } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-pwa-'));
const mysql = createTestMysqlDb('pwa');
const password = 'PwaStrong#User2026!';
const versionPkg = formatDisplayVersion(JSON.parse(fs.readFileSync(path.resolve('version.json'), 'utf8')).version);

const app = createApp({
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: '0',
  APP_URL: 'https://bebest.am',
  SMARTTECH_DATA_DIR: dir,
  ...mysql.env,
  ADMIN_EMAIL: 'pwa-admin@example.invalid',
  ADMIN_PASSWORD: password,
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'),
  BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
}, { skipMigrationBackup: true });

await app.start(0, '127.0.0.1');
app.db.run('UPDATE workspace_admin_defaults SET onboarding_enabled = 0 WHERE id = 1');
const origin = `http://127.0.0.1:${app.server.address().port}`;
const errors = [];
let browser;

try {
  const installed = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  browser = await chromium.launch({ headless: true, ...(fs.existsSync(installed) ? { executablePath: installed } : {}) });

  const ctx = await browser.newContext({ ...devices['iPhone 13'] });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));

  await page.goto(origin, { waitUntil: 'networkidle' });

  // 1. Verify dynamically stamped manifest.webmanifest
  const manifestCheck = await page.evaluate(async expectedVer => {
    const res = await fetch('/manifest.webmanifest');
    const json = await res.json();
    return { status: res.status, ct: res.headers.get('content-type') || '', json, expectedVer };
  }, versionPkg);
  assert.equal(manifestCheck.status, 200);
  assert.equal(manifestCheck.json.display, 'standalone');
  assert.equal(manifestCheck.json.start_url, '/');
  assert.equal(manifestCheck.json.version, versionPkg);
  assert.equal(manifestCheck.json.lang, 'ru');
  assert.equal(manifestCheck.json.dir, 'ltr');
  assert.equal(manifestCheck.json.prefer_related_applications, false);
  assert.ok(Array.isArray(manifestCheck.json.categories) && manifestCheck.json.categories.includes('productivity'));
  assert.ok(Array.isArray(manifestCheck.json.display_override) && manifestCheck.json.display_override.includes('standalone'));
  assert.ok(Array.isArray(manifestCheck.json.shortcuts) && manifestCheck.json.shortcuts.length >= 3);
  assert.ok(Array.isArray(manifestCheck.json.screenshots) && manifestCheck.json.screenshots.some(s => s.form_factor === 'wide') && manifestCheck.json.screenshots.some(s => s.form_factor === 'narrow'));
  assert.equal(manifestCheck.json.launch_handler?.client_mode?.[0], 'focus-existing');
  assert.ok(manifestCheck.json.icons.some(i => i.sizes === '192x192'));
  assert.ok(manifestCheck.json.icons.some(i => i.sizes === '512x512'));
  for (const shot of manifestCheck.json.screenshots) {
    const shotRes = await page.evaluate(async u => {
      const r = await fetch(u);
      return { status: r.status, ct: r.headers.get('content-type') || '', size: (await r.arrayBuffer()).byteLength };
    }, shot.src);
    assert.equal(shotRes.status, 200, `Screenshot ${shot.src} must return HTTP 200`);
    assert.ok(shotRes.ct.includes('image/png'), `Screenshot ${shot.src} must be image/png`);
    assert.ok(shotRes.size > 1024, `Screenshot ${shot.src} must be non-empty PNG`);
  }

  // 2. Verify Service Worker registration, activation & cache security (no /api/ responses cached)
  const swCheck = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return { supported: false };
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const ready = await navigator.serviceWorker.ready;
    const keys = await caches.keys();
    let apiCached = false;
    for (const k of keys) {
      const c = await caches.open(k);
      const reqs = await c.keys();
      if (reqs.some(r => new URL(r.url).pathname.startsWith('/api/'))) apiCached = true;
    }
    return {
      supported: true,
      scope: new URL(reg.scope).pathname,
      activeState: ready.active?.state || null,
      cacheKeys: keys,
      apiCached,
    };
  });
  assert.equal(swCheck.supported, true);
  assert.equal(swCheck.scope, '/');
  assert.equal(swCheck.activeState, 'activated');
  assert.ok(swCheck.cacheKeys.length >= 1, 'SW must populate versioned shell cache');
  assert.equal(swCheck.apiCached, false, 'SW must never cache API JSON responses');

  for (const asset of ['/office-preview-worker.js','/sheetjs.js']) {
    assert.ok(await page.evaluate(async url => !!(await caches.match(url)), asset), asset);
  }
  await page.evaluate(()=>SmartTechFilePreview.open({name:'pwa.csv',file:new File(['mobile,42'],'pwa.csv')}));
  await page.locator('.preview-grid').waitFor({timeout:5000});
  assert.deepEqual(await page.locator('.preview-grid td').allTextContents(),['mobile','42']);
  await page.evaluate(()=>document.querySelector('.file-preview-dialog').close());

  // 3. Sign in inside mobile viewport and verify responsive standalone layout & notification/VAPID readiness
  await page.locator('#loginForm input[name=email]').fill('pwa-admin@example.invalid');
  await page.locator('#loginPassword').fill(password);
  await page.locator('#loginForm button[type=submit]').click();
  await page.locator('#app').waitFor({ state: 'visible' });
  await page.waitForLoadState('networkidle');

  const pwaState = await page.evaluate(async () => {
    const vapidRes = await fetch('/api/v1/push/vapid-public-key', { headers: { 'X-Requested-With': 'fetch' } });
    const vapid = await vapidRes.json();
    const docOverflow = document.documentElement.scrollWidth <= window.innerWidth + 1;
    const notifBtnVisible = Boolean(document.querySelector('#notifBellBtn') || document.querySelector('#mobileSheetNotifBtn'));
    return { vapidStatus: vapidRes.status, publicKeyLen: String(vapid.publicKey || '').length, docOverflow, notifBtnVisible };
  });
  assert.equal(pwaState.vapidStatus, 200);
  assert.ok(pwaState.publicKeyLen > 20);
  assert.equal(pwaState.docOverflow, true, 'Mobile/PWA viewport must not overflow horizontally');
  assert.equal(pwaState.notifBtnVisible, true);
  assert.deepEqual(errors, []);

  console.log(`PASS R35 PWA: manifest v${versionPkg} standalone, SW ${swCheck.activeState} (${swCheck.cacheKeys.length} cache), VAPID push ready, zero page errors`);
  await ctx.close();
} finally {
  await browser?.close();
  await app.stop().catch(() => {});
  mysql.drop();
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
}
