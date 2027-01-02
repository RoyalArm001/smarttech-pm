import '../helpers/isolated-env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { loadConfig } from '../../src/core/config.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import { createRequestHandler } from '../../src/core/http.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';
import { createEncryptedBackup } from '../../src/db/backup.mjs';
import { openOperations, enqueue, save as saveOps } from '../../lib/operations.mjs';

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
rawDb.run('UPDATE workspace_admin_defaults SET onboarding_enabled = 0 WHERE id = 1');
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

  const tabs = ['system/overview', 'system/nextcloud', 'system', 'setup', 'system/backups', 'system/recovery', 'system/logs', 'security'];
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
      const currentTag = 'v' + JSON.parse(fs.readFileSync(path.resolve('version.json'), 'utf8')).version;
      assert.ok(bodyText.includes(currentTag) && !bodyText.includes(currentTag + '.0'), 'System updates view must display two-part ' + currentTag);
      assert.ok(bodyText.includes('v1.8') && !bodyText.includes('v1.8.6'), 'Failure diagnostic must display two-part v1.8');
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
    if (hash === 'system/nextcloud') {
      assert.equal(await page.locator('#ncBtnPauseBg').count(), 1, 'nextcloud tab must show Pause Background emergency control');
      assert.equal(await page.locator('#ncBtnSuspendAll').count(), 1, 'nextcloud tab must show Suspend All emergency control');
      assert.equal(await page.locator('#ncControlForm').count(), 1, 'nextcloud tab must show control form');
      assert.equal(await page.locator('[data-nc-range]').count(), 4, 'nextcloud dashboard must offer 1h/24h/7d/30d ranges');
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

  // Idle #system stability: waiting 6 seconds must produce 0 repeated /api/v1/system polls, 0 aria-busy wipes, and keep Release Notes open.
  await page.evaluate(() => { location.hash = 'system'; });
  await page.locator('#btnToggleReleaseNotes').waitFor();
  await page.waitForFunction(() => !document.querySelector('#view [aria-busy="true"]'));
  await page.locator('#btnToggleReleaseNotes').click();
  assert.equal(await page.locator('#releaseNotesBox').isVisible(), true);
  let idleSysRequests = 0;
  const onIdleReq = req => { if (req.url().includes('/api/v1/system')) idleSysRequests++; };
  page.on('request', onIdleReq);
  await page.evaluate(() => {
    window.__busyFlashes = 0;
    const obs = new MutationObserver(() => {
      if (document.querySelector('#view [aria-busy="true"]')) window.__busyFlashes++;
    });
    obs.observe(document.getElementById('view'), { childList: true, subtree: true });
    window.__idleObs = obs;
  });
  await page.waitForTimeout(5800);
  page.off('request', onIdleReq);
  const idleFlashes = await page.evaluate(() => { window.__idleObs?.disconnect(); return window.__busyFlashes || 0; });
  assert.equal(idleSysRequests, 0, 'Idle #system page must not poll /api/v1/system every few seconds');
  assert.equal(idleFlashes, 0, 'Idle #system page must not flash loading placeholder');
  assert.equal(await page.locator('#releaseNotesBox').isVisible(), true, 'Release notes panel must stay open on idle #system');

  // Active running job on #system: progress patches in-place without flashing loading or clobbering #autoUpdateForm, and stops when leaving #system.
  let pollStep = 0;
  await page.route('**/api/v1/system', async route => {
    pollStep++;
    const progress = Math.min(85, 25 + pollStep * 20);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        current: '1.10.0',
        available: true,
        latest: { version: '1.10.1', published: '2026-12-16T10:00:00Z', digest: 'sha256:' + 'b'.repeat(64) },
        history: [{ id: 99, action: 'install', actor: '1', state: 'running', progress, step: `Step ${progress}%`, created: '2026-12-16T10:01:00Z' }],
      }),
    });
  });
  await page.evaluate(() => { location.hash = 'system/overview'; });
  await page.locator('.sys-center-tabs [data-sys-tab="overview"][aria-selected="true"]').waitFor();
  await page.evaluate(() => { location.hash = 'system'; });
  await page.locator('#sysUpdateProgressWrap progress').waitFor();
  await page.evaluate(() => {
    window.__pollBusyFlashes = 0;
    const obs = new MutationObserver(() => {
      if (document.querySelector('#view > .empty[aria-busy="true"]')) window.__pollBusyFlashes++;
    });
    obs.observe(document.getElementById('view'), { childList: true, subtree: false });
    window.__pollObs = obs;
  });
  await page.locator('#auInterval').fill('42');
  const beforePollCount = pollStep;
  await page.waitForTimeout(3600);
  const pollDelta = pollStep - beforePollCount;
  const pollFlashes = await page.evaluate(() => { window.__pollObs?.disconnect(); return window.__pollBusyFlashes || 0; });
  assert.ok(pollDelta >= 1, 'Pending job on #system must poll in the background');
  assert.equal(pollFlashes, 0, 'Pending job polling must patch in-place without wiping #view');
  assert.equal(await page.locator('#auInterval').inputValue(), '42', 'Background update polling must preserve #autoUpdateForm input');
  await page.unroute('**/api/v1/system');

  // Navigating away to #users must immediately stop system polling and keep #users cards, menus & modals stable across background refresh events.
  await page.evaluate(() => { location.hash = 'users'; });
  await page.locator('.emp-card').first().waitFor();
  await page.waitForFunction(() => !document.querySelector('#view [aria-busy="true"]'));
  let leakedSysReqs = 0;
  const onUsersReq = req => { if (req.url().includes('/api/v1/system')) leakedSysReqs++; };
  page.on('request', onUsersReq);
  await page.locator('[data-card-menu]').first().click();
  await page.locator('#empActionMenu').waitFor({ state: 'visible' });
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  await page.waitForTimeout(400);
  assert.equal(await page.locator('#empActionMenu').isVisible(), true, 'Background refresh must not close open #empActionMenu on #users');
  await page.locator('#empActionMenu [data-em-act="edit"]').click();
  await page.locator('#dlg').waitFor({ state: 'visible' });
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  await page.waitForTimeout(400);
  assert.equal(await page.locator('#dlg').evaluate(d => d.open), true, 'Background refresh must not close open employee edit #dlg');
  await page.locator('#fCancel').click();
  await page.locator('.emp-card [data-card-tab="integrations"]').first().click();
  await page.locator('#empCenterDlg').waitFor({ state: 'visible' });
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  await page.waitForTimeout(400);
  assert.equal(await page.locator('#empCenterDlg').evaluate(d => d.open), true, 'Background refresh must not close #empCenterDlg');
  await page.locator('#empCenterDlg > .dlg-x-close').click();
  await page.waitForTimeout(3200);
  page.off('request', onUsersReq);
  assert.equal(leakedSysReqs, 0, 'System polling timer must be cancelled after navigating to #users');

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
      for (const hash of ['system/overview', 'system/diagnostics', 'system/nextcloud', 'system', 'setup', 'system/backups', 'system/recovery', 'system/logs']) {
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

  // Verify all 5 Diagnostics sub-tabs & operational Local Run action across RU/EN/AM
  await page.setViewportSize({ width: 1366, height: 800 });
  for (const lang of ['ru', 'en', 'am']) {
    await setUiLang(page, lang);
    await page.evaluate(() => { location.hash = 'system/diagnostics'; });
    await page.locator('.diag-subtabs [data-diag-sub="health"]').waitFor();
    for (const [sub, sel] of [
      ['health', '#btnDiagRunLocal'],
      ['presence', '#diagPresSearch'],
      ['employees', '#diagEmpSearch'],
      ['integrations', '[data-diag-comp]'],
      ['updates', '#diagSubBody .sys-card-head'],
      ['history', '#btnDiagHistApply'],
    ]) {
      await page.locator(`.diag-subtabs [data-diag-sub="${sub}"]`).click();
      await page.waitForFunction(k => document.querySelector(`.diag-subtabs [data-diag-sub="${k}"][aria-selected="true"]`), sub);
      await page.locator(sel).first().waitFor();
      const ov = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(ov, false, `Overflow in #system/diagnostics sub=${sub} lang=${lang}`);
    }
  }
  await page.locator('.diag-subtabs [data-diag-sub="health"]').click();
  await page.locator('#btnDiagRunLocal').click();
  await page.locator('#diagActionFeedback .alert-banner').waitFor();

  // v2.0.0 Global Real-Time Update Notification, 30s Countdown, Postpone & Cancel controls on #system
  await page.evaluate(() => { location.hash = 'system'; });
  await page.locator('#sysUpdateAnnPanel').waitFor();
  await page.locator('#btnUpdStartCountdown').click();
  await page.locator('#globalUpdateNotice').waitFor({ state: 'visible' });
  const timerVal = Number(await page.locator('#globalUpdTimer').textContent());
  assert.ok(timerVal >= 1 && timerVal <= 30, `Global update countdown timer must show 1..30s (got ${timerVal})`);
  await page.locator('#btnUpdPostpone').click();
  await page.waitForTimeout(200);
  await page.locator('#btnUpdCancel').click();
  await page.locator('#globalUpdateNotice').waitFor({ state: 'hidden' });
  await page.evaluate(() => window.scrollTo(0, 0));

  // Verify inline remote check button works cleanly without deploymentRoot and topbar SVG download popover works across desktop/mobile & RU/EN/AM
  const chkResp = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/api/v1/system/check') && r.request().method() === 'POST');
  await page.locator('[data-act="system-action"][data-action="check"]').click();
  const checked = await chkResp;
  assert.equal(checked.status(), 200);
  await page.waitForTimeout(200);

  const shotDir = process.env.SCREENSHOT_DIR ? path.resolve(process.env.SCREENSHOT_DIR) : '';
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });
  for (const vp of [{ width: 1366, height: 800, tag: 'desktop' }, { width: 390, height: 844, tag: 'mobile' }]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.evaluate(() => { window.scrollTo(0, 0); window.dispatchEvent(new Event('scroll')); });
    await page.waitForFunction(() => !document.querySelector('#preferences')?.classList.contains('is-scroll-collapsed'));
    await page.waitForTimeout(260);
    await setUiLang(page, 'am');
    await page.locator('#quickInstallPwaBtn').waitFor({ state: 'visible' });
    await page.locator('#quickInstallPwaBtn').click();
    await page.locator('#quickAppsPopover').waitFor({ state: 'visible' });
    await page.waitForTimeout(260);
    const appItems = await page.evaluate(() => {
      const pop = document.querySelector('#quickAppsPopover');
      const r = pop.getBoundingClientRect();
      return {
        text: pop.textContent.replace(/\s+/g, ' ').trim(),
        legacyLabels: pop.querySelectorAll('.top-apps-sub, .top-apps-name, .top-apps-size').length,
        winSvg: Boolean(pop.querySelector('[data-app-dl="windows"] svg.top-apps-svg')),
        macSvg: Boolean(pop.querySelector('[data-app-dl="mac"] svg.top-apps-svg')),
        linuxSvg: Boolean(pop.querySelector('[data-app-dl="linux"] svg.top-apps-svg')),
        phoneSvg: Boolean(pop.querySelector('[data-app-dl="android"] svg.top-apps-svg')),
        leftOk: r.left >= 0,
        rightOk: r.right <= window.innerWidth + 1,
        widthOk: r.width >= 160,
      };
    });
    assert.deepEqual(appItems, {
      text: '',
      legacyLabels: 0,
      winSvg: true,
      macSvg: true,
      linuxSvg: true,
      phoneSvg: true,
      leftOk: true,
      rightOk: true,
      widthOk: true,
    }, `Topbar download popover must render pure Windows/macOS/Linux/Android SVGs without MB/filename text (${vp.tag})`);
    if (shotDir) {
      await page.screenshot({ path: path.join(shotDir, `topbar-apps-${vp.tag}.png`) });
    }
    await page.keyboard.press('Escape');
    await page.locator('#quickAppsPopover').waitFor({ state: 'hidden' });
  }
  await setUiLang(page, 'ru');

  // Employee Management filter bar layout verification across HY / RU / EN and Desktop / Tablet / Mobile
  for (const lang of ['ru', 'en', 'am']) {
    await setUiLang(page, lang);
    for (const vp of [{ width: 1440, height: 900 }, { width: 820, height: 1024 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(vp);
      await page.evaluate(() => { location.hash = 'users'; });
      await page.locator('#empDirFilters').waitFor();
      await page.waitForFunction(() => !document.querySelector('#view [aria-busy="true"]'));
      const metrics = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const boxes = [...document.querySelectorAll('#empDirFilters input[type="checkbox"]')].map(el => el.getBoundingClientRect().width);
        const ids = ['empDirQ', 'empDirPresence', 'empDirRole', 'empDirPos', 'empDirDept', 'empDirAcct', 'empDirInteg', 'empDirInc', 'empDirUnresolvedInc', 'empDirResolvedInc'];
        const missing = ids.filter(id => !document.getElementById(id));
        return { overflow, boxes, missing };
      });
      assert.deepEqual(metrics.missing, [], `Missing employee filter controls in lang=${lang}`);
      assert.equal(metrics.overflow, false, `Employee filters overflow in lang=${lang} ${vp.width}x${vp.height}`);
      assert.ok(metrics.boxes.length >= 5, 'All employee filter checkboxes must render');
      assert.ok(metrics.boxes.every(w => w > 0 && w <= 24), `Employee filter checkboxes must not stretch (got ${JSON.stringify(metrics.boxes)})`);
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

  // Android APK WebView mode: no PWA/download controls, docked topbar flush at top=0, bottom dock flush at bottom
  const apkCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    locale: 'hy-AM',
    userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 BebestPM-Android/2.9 BebestShell/1',
  });
  const apkPage = await apkCtx.newPage();
  apkPage.setDefaultTimeout(15000);
  apkPage.on('pageerror', e => errors.push(`apk-pageerror: ${e.message}`));
  await apkPage.goto(origin);
  await apkPage.locator('#nativeSuiteMenu').waitFor({state:'visible'});
  if (shotDir) await apkPage.screenshot({path:path.join(shotDir,'apk-login.png')});
  await apkPage.locator('#loginForm input[name=email]').fill('employee@example.invalid');
  await apkPage.locator('#loginPassword').fill(pw);
  await apkPage.locator('#loginForm button[type=submit]').click();
  await apkPage.locator('#app').waitFor({ state: 'visible' });
  await apkPage.locator('#mobileDock').waitFor({ state: 'visible' });
  await apkPage.waitForTimeout(260);
  const apkMetrics = await apkPage.evaluate(() => {
    const topbar = document.querySelector('#preferences.top-bar')?.getBoundingClientRect();
    const dock = document.querySelector('#mobileDock')?.getBoundingClientRect();
    const dlBtn = document.querySelector('#quickInstallPwaBtn');
    const banner = document.querySelector('#pwaInstallBanner');
    return {
      nativeAttr: document.documentElement.dataset.nativeApp,
      dlVisible: Boolean(dlBtn && dlBtn.offsetParent !== null && !dlBtn.hidden),
      bannerVisible: Boolean(banner && !banner.hidden && banner.offsetParent !== null),
      topbarTop: topbar ? Math.round(topbar.top) : -1,
      dockBottomGap: dock ? Math.round(window.innerHeight - dock.bottom) : -1,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
  assert.equal(await apkPage.locator('#nativeSuiteMenu').getAttribute('href'), 'bebest-app://menu');
  assert.equal(await apkPage.locator('#topBarBrand').isVisible(), false);
  assert.equal(apkMetrics.nativeAttr, 'android');
  assert.equal(apkMetrics.dlVisible, false, 'APK WebView must hide web download button');
  assert.equal(apkMetrics.bannerVisible, false, 'APK WebView must hide PWA install banner');
  assert.ok(apkMetrics.topbarTop >= 0 && apkMetrics.topbarTop <= 1, `APK topbar should dock at top=0 (got ${apkMetrics.topbarTop})`);
  assert.ok(Math.abs(apkMetrics.dockBottomGap) <= 2, `APK mobileDock should sit flush at bottom (gap=${apkMetrics.dockBottomGap})`);
  assert.equal(apkMetrics.overflow, false, 'APK mobile view should have no horizontal overflow');
  if (shotDir) {
    await apkPage.screenshot({ path: path.join(shotDir, 'apk-webview-after.png') });
  }
  await apkCtx.close();

  assert.deepEqual(errors, []);
  console.log('browser-system-admin PASS');
} finally {
  await browser.close();
  srv.closeAllConnections?.();
  srv.close();
  rawDb.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup lock */ }
}
