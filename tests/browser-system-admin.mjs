import './isolated-env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';
import { initSqliteBackupSchema } from '../src/sqlite-backup.mjs';
import { createRoutes } from '../src/routes.mjs';
import { createRequestHandler } from '../src/http.mjs';
import { hashPasswordSync } from '../src/crypto.mjs';
import { createEncryptedBackup } from '../src/backup.mjs';
import { openOperations, enqueue, save as saveOps } from '../lib/operations.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-chrome-s23-'));
const cfg = loadConfig({
  NODE_ENV: 'test',
  SMARTTECH_DATA_DIR: dir,
  SHARED_DIR: dir,
  DB_TYPE: 'mysql',
  DB_HOST: '127.0.0.1',
  DB_NAME: 'test_sysadmin_ui',
  DB_USER: 'root',
  DB_PASSWORD: 'TopSecretDbPassword!',
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'),
  BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  REQUIRE_MFA_FOR_PRIVILEGED: '0',
});
const rawDb = openDatabase(path.join(dir, 't.db'));
initSqliteBackupSchema(rawDb.raw);
const db = Object.assign(Object.create(rawDb), {
  isConnected: () => true,
  isSetupMemory: false,
  serverVersion: '10.11.6-MariaDB-test',
  ping: () => true,
});

const pw = 'LocalBrowser#2026!';
const saId = Number(db.run(
  "INSERT INTO users(name,email,password_hash,access,preferred_language) VALUES('Boss','super_admin@example.invalid',?,'super_admin','ru')",
  hashPasswordSync(pw)
).lastInsertRowid);
db.run(
  "INSERT INTO users(name,email,password_hash,access,preferred_language) VALUES('AdminUser','admin@example.invalid',?,'admin','en')",
  hashPasswordSync(pw)
);
db.run(
  "INSERT INTO users(name,email,password_hash,access,preferred_language) VALUES('EmpUser','employee@example.invalid',?,'employee','am')",
  hashPasswordSync(pw)
);

createEncryptedBackup(db, cfg, { kind: 'weekly', createdBy: saId, notes: 'UI test weekly backup' });
db.appendAuditLog({
  actorUserId: saId,
  actorRole: 'super_admin',
  action: 'backup.verify',
  status: 'failure',
  targetType: 'backup',
  targetId: 'demo-bk',
  details: { smtpPass: 'SecretShouldNotAppear', error: 'Sample verification warning' },
});
const opsDb = openOperations(cfg.sharedDir);
try {
  const jid = enqueue(opsDb, 'install', String(saId));
  opsDb.prepare('UPDATE jobs SET state = ?, progress = ?, step = ?, finished = CURRENT_TIMESTAMP WHERE id = ?').run('failed', 80, 'Migration failed', jid);
  saveOps(opsDb, 'lastFailure', {
    at: '2026-12-15T11:00:00.000Z',
    version: '1.8.6',
    subprocess: 'scripts/migrate.mjs',
    reason: 'Sample migration failure; DB_PASSWORD=HiddenPass999',
  });
} finally {
  opsDb.close();
}

const routes = createRoutes(db, cfg, {});
const srv = http.createServer(createRequestHandler({ db, cfg, routes }));
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${srv.address().port}`;
const winChrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const chromeExec = process.env.CHROME_EXECUTABLE || (fs.existsSync(winChrome) ? winChrome : undefined);
const browser = await chromium.launch({ headless: true, ...(chromeExec ? { executablePath: chromeExec } : {}) });
const errors = [];
const RUSSIAN_CHUNK_RE = /[А-Яа-яЁё][А-Яа-яЁё ,.:«»()-]{3,}/g;

async function setUiLang(page, lang) {
  for (let i = 0; i < 4; i++) {
    const cur = await page.locator('#languageSwitcher [aria-pressed="true"]').getAttribute('data-lang');
    if (cur === lang) return;
    await page.locator('#languageSwitcher .flag-btn.active').click();
    await page.waitForTimeout(80);
  }
  assert.equal(await page.locator('#languageSwitcher [aria-pressed="true"]').getAttribute('data-lang'), lang);
}

try {
  const saCtx = await browser.newContext({ viewport: { width: 1366, height: 800 }, locale: 'en-US' });
  const page = await saCtx.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(`sa-pageerror: ${e.message}`));
  await page.goto(origin);
  await page.locator('#loginForm input[name=email]').fill('super_admin@example.invalid');
  await page.locator('#loginPassword').fill(pw);
  await page.locator('#loginForm button[type=submit]').click();
  await page.locator('#app').waitFor({ state: 'visible' });

  await page.locator('#areaSwitcher [data-area=admin]').click();
  await page.locator('.admin-grid').waitFor();

  const tabs = ['system/overview', 'system', 'setup', 'system/backups', 'system/recovery', 'system/logs', 'security'];
  for (const hash of tabs) {
    await page.evaluate(v => { location.hash = v; }, hash);
    await page.waitForFunction(v => location.hash === `#${v}`, hash);
    if (hash.startsWith('system')) {
      const tabKey = hash.split('/')[1] || 'updates';
      await page.locator(`.sys-center-tabs [data-sys-tab="${tabKey}"][aria-selected="true"]`).waitFor();
    } else if (hash === 'setup') {
      await page.locator('.sys-center-tabs [data-sys-tab="config"][aria-selected="true"]').waitFor();
    } else {
      await page.locator('.sys-status-grid').first().waitFor();
    }
    await page.waitForFunction(() => !document.querySelector('#view [aria-busy="true"]'));
    await page.waitForTimeout(80);
    if (hash === 'setup') {
      assert.equal(await page.locator('#btnTestDbConn').count(), 1, 'setup must show #btnTestDbConn');
      assert.equal(await page.locator('#btnEditSysConfig').count(), 1, 'setup must show #btnEditSysConfig');
      const bodyText = await page.locator('#view').textContent();
      assert.doesNotMatch(bodyText, /TopSecretDbPassword!/);
      assert.doesNotMatch(bodyText, /HiddenPass999/);
    }
    if (hash === 'system') {
      assert.equal(await page.locator('#btnTestDbConn').count(), 0, 'system must not show #btnTestDbConn');
      assert.equal(await page.locator('.sys-failure-box').count(), 1, 'system must show failure diagnostic card');
      assert.equal(await page.locator('.sys-stage-item').count(), 8, 'system must show 8 stage steps');
      const bodyText = await page.locator('#view').textContent();
      assert.doesNotMatch(bodyText, /HiddenPass999/);
    }
    if (hash === 'system/backups') {
      assert.equal(await page.locator('[data-restore-bk]').count(), 0, 'backups tab must not render destructive DB restore buttons');
      assert.equal(await page.locator('#bkCreateManual').count(), 1);
      assert.ok(await page.locator('[data-dl-bk-center]').count() >= 1);
    }
    if (hash === 'system/recovery') {
      assert.equal(await page.locator('.sys-danger-zone').count(), 1);
      assert.equal(await page.locator('#btnProtectedRollback').count(), 1);
      assert.equal(await page.locator('#btnOpenRestoreWizard').count(), 1);
    }
    if (hash === 'system/logs') {
      assert.equal(await page.locator('#sysLogGroup').count(), 1);
      assert.ok(await page.locator('.sys-log-entry').count() >= 1);
      const bodyText = await page.locator('#view').textContent();
      assert.doesNotMatch(bodyText, /SecretShouldNotAppear/);
    }
  }

  // Interactive DB config edit toggle
  await page.evaluate(() => { location.hash = 'setup'; });
  await page.locator('#btnEditSysConfig').click();
  await page.locator('#setupConfigForm').waitFor();
  await page.locator('#btnCancelSysEdit').click();
  await page.locator('#btnEditSysConfig').waitFor();

  // Check zero Russian leftovers in EN and AM across ALL 6 tabs + admin + security
  for (const lang of ['en', 'am']) {
    await setUiLang(page, lang);
    for (const hash of ['admin', ...tabs]) {
      await page.evaluate(v => { location.hash = v; }, hash);
      await page.waitForFunction(v => location.hash === `#${v}`, hash);
      if (hash.startsWith('system')) {
        const tabKey = hash.split('/')[1] || 'updates';
        await page.locator(`.sys-center-tabs [data-sys-tab="${tabKey}"][aria-selected="true"]`).waitFor();
      } else if (hash === 'setup') {
        await page.locator('.sys-center-tabs [data-sys-tab="config"][aria-selected="true"]').waitFor();
      }
      await page.waitForFunction(() => !document.querySelector('#view [aria-busy="true"]'));
      await page.waitForTimeout(80);
      const text = await page.locator('main').innerText();
      const hits = [...text.matchAll(RUSSIAN_CHUNK_RE)].map(m => m[0].trim());
      assert.deepEqual(hits, [], `Russian text leaked in lang=${lang} view=${hash}: ${JSON.stringify(hits)}`);
    }
  }

  // Dark + light modes & zero horizontal overflow across desktop/tablet/mobile
  await setUiLang(page, 'ru');
  for (const [theme, vps] of [
    ['dark', [{ width: 1366, height: 800 }, { width: 390, height: 844 }]],
    ['light', [{ width: 1024, height: 768 }, { width: 800, height: 768 }, { width: 390, height: 844 }]],
  ]) {
    await page.locator('#themeToggle').click();
    await page.waitForTimeout(60);
    for (const vp of vps) {
      await page.setViewportSize(vp);
      for (const hash of ['system/overview', 'system', 'setup', 'system/backups', 'system/recovery', 'system/logs']) {
        await page.evaluate(v => { location.hash = v; }, hash);
        await page.waitForFunction(v => location.hash === `#${v}`, hash);
        const tabKey = hash === 'setup' ? 'config' : (hash.split('/')[1] || 'updates');
        await page.locator(`.sys-center-tabs [data-sys-tab="${tabKey}"][aria-selected="true"]`).waitFor();
        await page.waitForFunction(() => !document.querySelector('#view [aria-busy="true"]'));
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        assert.equal(overflow, false, `Overflow in theme=${theme} ${vp.width}x${vp.height} #${hash}`);
      }
    }
  }
  await saCtx.close();

  // Regular Admin RBAC: backups & logs accessible, overview/recovery/setup redirected
  const admCtx = await browser.newContext({ viewport: { width: 1366, height: 800 }, locale: 'en-US' });
  const aPage = await admCtx.newPage();
  aPage.setDefaultTimeout(15000);
  aPage.on('pageerror', e => errors.push(`admin-pageerror: ${e.message}`));
  await aPage.goto(origin);
  await aPage.locator('#loginForm input[name=email]').fill('admin@example.invalid');
  await aPage.locator('#loginPassword').fill(pw);
  await aPage.locator('#loginForm button[type=submit]').click();
  await aPage.locator('#app').waitFor({ state: 'visible' });

  await aPage.evaluate(() => { location.hash = 'system/backups'; });
  await aPage.locator('#bkCreateManual').waitFor();
  await aPage.evaluate(() => { location.hash = 'system/logs'; });
  await aPage.locator('.sys-log-entry').first().waitFor();
  await aPage.evaluate(() => { location.hash = 'system/recovery'; });
  await aPage.waitForFunction(() => location.hash !== '#system/recovery');
  await aPage.evaluate(() => { location.hash = 'setup'; });
  await aPage.waitForFunction(() => location.hash !== '#setup');
  await admCtx.close();

  assert.deepEqual(errors, []);
  console.log('browser-system-admin PASS');
} finally {
  await browser.close();
  srv.closeAllConnections?.();
  srv.close();
  rawDb.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup lock */ }
}
