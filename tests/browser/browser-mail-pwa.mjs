// Standalone Mail Bebest PWA (/mail) installability, Service Worker isolation, SVG branding & direct-to-mail routing verification.
import '../helpers/isolated-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { makeSelfSignedCert } from '../helpers/tls-fixture.mjs';
import { createApp } from '../../src/core/app.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { createRequestHandler } from '../../src/core/http.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import { saveMailSystemSettings, saveUserMailAccount } from '../../src/webmail/webmail-store.mjs';
import { createTestMysqlDb } from '../helpers/helpers.mjs';

const { chromium, devices } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function startFakeImaps({ cert, key, mailboxEmail, mailboxPass }) {
  const rawEmail = Buffer.from([
    'From: Client <client@example.org>',
    `To: ${mailboxEmail}`,
    'Subject: Mail Bebest Standalone Check',
    'Message-ID: <mail-pwa-101@example.org>',
    'Date: Thu, 31 Dec 2026 11:30:00 +0400',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="utf-8"',
    '',
    'Hello from Mail Bebest standalone PWA!',
  ].join('\r\n'));

  const server = tls.createServer({ key, cert }, socket => {
    socket.on('error', () => {});
    let rawBuf = Buffer.alloc(0);
    let authed = false;
    socket.write('* OK Mock IMAPS Ready\r\n');
    const handle = line => {
      const m = /^(\S+)\s+(.+)$/.exec(line);
      if (!m) return;
      const [, tag, rest] = m;
      const upper = rest.trim().toUpperCase();
      if (upper === 'CAPABILITY') {
        socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK CAPABILITY\r\n`);
      } else if (upper.startsWith('LOGIN ')) {
        authed = true;
        socket.write(`${tag} OK LOGIN (${mailboxEmail})\r\n`);
      } else if (!authed) {
        socket.write(`${tag} NO Auth required\r\n`);
      } else if (upper.startsWith('LIST ')) {
        socket.write(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\Sent) "/" "Sent"\r\n${tag} OK LIST\r\n`);
      } else if (upper.startsWith('STATUS ')) {
        const box = /"INBOX"/i.test(rest) ? 'INBOX' : 'Sent';
        const cnt = box === 'INBOX' ? 1 : 0;
        socket.write(`* STATUS "${box}" (MESSAGES ${cnt} UNSEEN ${cnt})\r\n${tag} OK STATUS\r\n`);
      } else if (upper.startsWith('EXAMINE ') || upper.startsWith('SELECT ')) {
        socket.write(`* 1 EXISTS\r\n* 1 RECENT\r\n* OK [UIDVALIDITY 1] Ok\r\n${tag} OK [READ-ONLY] Selected\r\n`);
      } else if (upper.startsWith('UID SEARCH ')) {
        socket.write(`* SEARCH 101\r\n${tag} OK SEARCH\r\n`);
      } else if (upper.startsWith('UID FETCH ')) {
        if (/BODY\.PEEK\[HEADER/i.test(upper)) {
          const hdr = Buffer.from([
            'From: Client <client@example.org>',
            `To: ${mailboxEmail}`,
            'Subject: Mail Bebest Standalone Check',
            'Date: Thu, 31 Dec 2026 11:30:00 +0400',
            'Message-ID: <mail-pwa-101@example.org>',
            '',
            '',
          ].join('\r\n'));
          socket.write(`* 1 FETCH (UID 101 FLAGS () RFC822.SIZE ${rawEmail.length} INTERNALDATE "31-Dec-2026 07:30:00 +0000" BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE)] {${hdr.length}}\r\n`);
          socket.write(hdr);
          socket.write(`\r\n)\r\n${tag} OK FETCH\r\n`);
        } else {
          socket.write(`* 1 FETCH (UID 101 FLAGS (\\Seen) BODY[] {${rawEmail.length}}\r\n`);
          socket.write(rawEmail);
          socket.write(`\r\n)\r\n${tag} OK FETCH\r\n`);
        }
      } else if (upper === 'LOGOUT') {
        socket.write(`* BYE\r\n${tag} OK LOGOUT\r\n`);
        socket.end();
      } else {
        socket.write(`${tag} OK noop\r\n`);
      }
    };
    socket.on('data', chunk => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      while (true) {
        const idx = rawBuf.indexOf('\r\n');
        if (idx === -1) break;
        const line = rawBuf.subarray(0, idx).toString('utf8');
        rawBuf = rawBuf.subarray(idx + 2);
        handle(line);
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => new Promise(r => server.close(r)) };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-mail-pwa-'));
const password = 'MailPwaStrong#2026!';
const versionPkg = JSON.parse(fs.readFileSync(path.resolve('version.json'), 'utf8')).version;
const { key: keyPath, cert: certPath } = makeSelfSignedCert(dir);
const cert = fs.readFileSync(certPath, 'utf8');
const key = fs.readFileSync(keyPath, 'utf8');
const imaps = await startFakeImaps({ cert, key, mailboxEmail: 'admin@mail.smarttechllc.am', mailboxPass: 'BoxPass#2026' });

let mysql = null;
let app = null;
try {
  mysql = createTestMysqlDb('mail_pwa');
  app = createApp({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    APP_URL: 'https://bebest.am',
    SMARTTECH_DATA_DIR: dir,
    ...mysql.env,
    ALLOW_LOCAL_INTEGRATIONS: '1',
    ADMIN_EMAIL: 'mailpwa-admin@example.invalid',
    ADMIN_PASSWORD: password,
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  }, { skipMigrationBackup: true });
  app.cfg.integrations.allowLocalInTest = true;
  app.cfg.mailCa = cert;
  await app.start(0, '127.0.0.1');
} catch (err) {
  if (err?.code !== 'MYSQL_UNAVAILABLE' || process.env.CI) throw err;
  try { mysql?.drop(); } catch {}
  mysql = { drop: () => {} };
  const rawDb = openDatabase(path.join(dir, 'mail_pwa.sqlite'));
  initSqliteBackupSchema(rawDb.raw);
  const fakeDb = Object.assign(Object.create(rawDb), {
    isConnected: () => true, isSetupMemory: false, serverVersion: '10.11.6-MariaDB-test', ping: () => true,
  });
  const cfg = loadConfig({
    NODE_ENV: 'test',
    APP_URL: 'https://bebest.am',
    HOST: '127.0.0.1',
    PORT: '0',
    SMARTTECH_DATA_DIR: dir,
    SHARED_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_NAME: 'mail_pwa',
    DB_USER: 'root',
    DB_PASSWORD: 'pw',
    SETUP_LOCKED: '1',
    ALLOW_LOCAL_INTEGRATIONS: '1',
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  });
  cfg.integrations.allowLocalInTest = true;
  cfg.mailCa = cert;
  fakeDb.run(
    "INSERT INTO users(name,email,password_hash,access,account_status,must_change_password) VALUES('Mail Admin','mailpwa-admin@example.invalid',?,'super_admin','active',0)",
    hashPasswordSync(password)
  );
  const routes = createRoutes(fakeDb, cfg);
  const handler = createRequestHandler({ db: fakeDb, cfg, routes });
  const srv = http.createServer((req, res) => handler(req, res));
  app = {
    db: fakeDb,
    cfg,
    server: srv,
    start: async (p, h) => { srv.listen(p, h); await once(srv, 'listening'); return srv.address(); },
    stop: async () => { srv.closeAllConnections?.(); await new Promise(r => srv.close(r)); fakeDb.close(); },
  };
  await app.start(0, '127.0.0.1');
}
app.db.run('UPDATE workspace_admin_defaults SET onboarding_enabled = 0 WHERE id = 1');

const adminRow = app.db.get("SELECT id FROM users WHERE email = 'mailpwa-admin@example.invalid'");
// Preferences say startView = 'board', so /mail MUST still open directly to Mail!
app.db.run('DELETE FROM user_preferences WHERE user_id = ?', adminRow.id);
app.db.run(
  'INSERT INTO user_preferences (user_id, prefs_json) VALUES (?, ?)',
  adminRow.id,
  JSON.stringify({ theme: 'dark', language: 'am', startView: 'board' })
);
const settings = saveMailSystemSettings(app.db, app.cfg, { id: adminRow.id, access: 'super_admin' }, {
  enabled: true,
  imapHost: '127.0.0.1',
  imapPort: imaps.port,
  imapSecurity: 'tls',
  smtpHost: '127.0.0.1',
  smtpPort: 465,
  smtpSecurity: 'tls',
  allowedHosts: '127.0.0.1,localhost',
});
saveUserMailAccount(app.db, app.cfg, {
  userId: adminRow.id,
  actorId: adminRow.id,
  email: 'admin@mail.smarttechllc.am',
  displayName: 'Mail Bebest Admin',
  imapHost: '127.0.0.1',
  imapPort: imaps.port,
  imapSecurity: 'tls',
  smtpHost: '127.0.0.1',
  smtpPort: 465,
  smtpSecurity: 'tls',
  password: 'BoxPass#2026',
  authMode: 'admin_preconfigured',
  status: 'connected',
  lastError: '',
});

const origin = `http://127.0.0.1:${app.server.address().port}`;
const shotDir = process.env.WEBMAIL_PWA_SHOT_DIR || '';
const errors = [];
let browser, deskCtx;

try {
  const installed = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const launchOptions = { headless: true, ...(fs.existsSync(installed) ? { executablePath: installed } : {}) };

  // Use the desktop app's real bearer login and token rotation against the isolated server.
  const installer = origin + '/api/v1/webmail/windows/download';
  assert.equal((await fetch(installer, { redirect: 'manual' })).status, 401);
  async function desktopPost(route, data) {
    const response = await fetch(origin + '/api/v1/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify(data),
    });
    assert.equal(response.status, 200, route);
    return response.json();
  }
  const desktop = await desktopPost('mobile/login', { email: 'mailpwa-admin@example.invalid', password });
  const renewed = await desktopPost('auth/refresh', { refreshToken: desktop.refreshToken });
  const auth = { Authorization: 'Bearer ' + renewed.accessToken, 'X-Requested-With': 'fetch' };
  const status = await fetch(origin + '/api/v1/webmail/status', { headers: auth });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).accounts[0].email, 'admin@mail.smarttechllc.am');
  const releasedBefore = app.cfg.mailWindowsReleased;
  app.cfg.mailWindowsReleased = true;
  const released = await fetch(installer, { headers: auth, redirect: 'manual' });
  assert.equal(released.status, 302);
  assert.equal(released.headers.get('location'), 'https://github.com/RoyalArm001/smarttech-pm/releases/download/mail-windows/BebestPM-win.msi');
  app.cfg.mailWindowsReleased = releasedBefore;
  assert.equal((await fetch(origin + '/api/v1/logout', { method: 'POST', headers: auth })).status, 200);

  // 1. Desktop verification of /mail HTML, manifest, SW, SVG branding & login/inbox direct launch
  // Chrome disables app installation in incognito. Use a fresh, temporary normal profile.
  deskCtx = await chromium.launchPersistentContext('', { ...launchOptions, viewport: { width: 1280, height: 800 } });
  const deskPage = await deskCtx.newPage();
  await deskPage.addInitScript(() => {
    Object.defineProperty(window, 'launchQueue', {
      value: { setConsumer: fn => { window.simulateMailLaunch = fn; } },
    });
  });
  deskPage.on('pageerror', e => errors.push(`desktop: ${e.message}`));

  await deskPage.goto(`${origin}/mail`, { waitUntil: 'networkidle' });

  const metaCheck = await deskPage.evaluate(async () => {
    const manifestHref = document.querySelector('link[rel="manifest"]')?.getAttribute('href') || '';
    const iconHref = document.querySelector('link[rel="icon"]')?.getAttribute('href') || '';
    const appleHref = document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href') || '';
    const appleTitle = document.querySelector('meta[name="apple-mobile-web-app-title"]')?.getAttribute('content') || '';
    const appMode = document.querySelector('meta[name="app-mode"]')?.getAttribute('content') || '';
    const hasInlineStyle = Boolean(document.querySelector('[style]'));
    const mRes = await fetch('/mail-manifest.webmanifest');
    const manifest = await mRes.json();
    const iconStatuses = [];
    for (const ic of manifest.icons || []) {
      const ir = await fetch(ic.src);
      iconStatuses.push({ src: ic.src, status: ir.status, ct: ir.headers.get('content-type') || '', bytes: (await ir.arrayBuffer()).byteLength });
    }
    return {
      title: document.title,
      manifestHref,
      iconHref,
      appleHref,
      appleTitle,
      appMode,
      hasInlineStyle,
      mStatus: mRes.status,
      manifest,
      iconStatuses,
    };
  });

  assert.match(metaCheck.title, /Mail Bebest/);
  assert.ok(metaCheck.manifestHref.startsWith('/mail-manifest.webmanifest'));
  assert.equal(metaCheck.iconHref, '/mail-logo.svg');
  assert.equal(metaCheck.appleHref, '/mail-apple-touch-icon.png');
  assert.equal(metaCheck.appleTitle, 'Mail Bebest');
  assert.equal(metaCheck.appMode, 'mail-pwa');
  assert.equal(metaCheck.hasInlineStyle, false);
  assert.equal(metaCheck.mStatus, 200);
  assert.equal(metaCheck.manifest.name, 'Mail Bebest');
  assert.equal(metaCheck.manifest.short_name, 'Mail Bebest');
  assert.equal(metaCheck.manifest.id, '/mail');
  assert.equal(metaCheck.manifest.scope, '/mail');
  assert.equal(metaCheck.manifest.start_url, '/mail');
  assert.equal(metaCheck.manifest.display, 'standalone');
  assert.equal(metaCheck.manifest.version, versionPkg);
  assert.equal(metaCheck.manifest.version_name, `v${versionPkg}`);
  const loginFooterText = await deskPage.locator('#loginFooter').innerText();
  assert.ok(loginFooterText.includes(versionPkg) && !loginFooterText.includes(`${versionPkg}.0`), `Login footer mismatch: ${loginFooterText}`);
  assert.ok(metaCheck.manifest.icons.some(i => i.type === 'image/svg+xml' && i.src.includes('/mail-logo.svg')));
  assert.ok(metaCheck.manifest.icons.some(i => i.sizes === '192x192' && i.src.includes('/mail-icon-192.png')));
  assert.ok(metaCheck.manifest.icons.some(i => i.sizes === '512x512' && i.purpose === 'any' && i.src.includes('/mail-icon-512.png')));
  assert.ok(metaCheck.manifest.icons.some(i => i.sizes === '512x512' && i.purpose === 'maskable' && i.src.includes('/mail-icon-maskable-512.png')));
  for (const ic of metaCheck.iconStatuses) {
    assert.equal(ic.status, 200, `Icon ${ic.src} failed`);
    assert.ok(ic.bytes > 200, `Icon ${ic.src} empty`);
  }

  // Service worker /mail-sw.js scoped exclusively to /mail
  const swInfo = await deskPage.evaluate(async () => {
    const reg = await navigator.serviceWorker.register('/mail-sw.js', { scope: '/mail' });
    const ready = await navigator.serviceWorker.ready;
    const keys = await caches.keys();
    return {
      scope: new URL(reg.scope).pathname,
      state: ready.active?.state || null,
      hasMailCache: keys.some(k => k.startsWith('mail-bebest-shell-')),
    };
  });
  assert.equal(swInfo.scope, '/mail');
  assert.equal(swInfo.state, 'activated');
  assert.equal(swInfo.hasMailCache, true);
  const cdp = await deskCtx.newCDPSession(deskPage);
  const install = await cdp.send('Page.getInstallabilityErrors');
  assert.deepEqual(install.installabilityErrors, []);
  await cdp.detach();

  if (shotDir) {
    await deskPage.screenshot({ path: path.join(shotDir, 'wm-32-mail-bebest-login.png') });
  }

  // Sign in and verify it opens directly into #mail despite startView='board'
  await deskPage.locator('#loginForm input[name=email]').fill('mailpwa-admin@example.invalid');
  await deskPage.locator('#loginPassword').fill(password);
  const rememberLogin = deskPage.locator('#staySignedIn');
  assert.equal(await rememberLogin.isChecked(), false);
  await rememberLogin.check();
  await deskPage.locator('#loginForm button[type=submit]').click();
  await deskPage.locator('.wm-workspace').waitFor({ state: 'visible', timeout: 8000 });
  const rememberedSid = (await deskPage.context().cookies(origin)).find(cookie => cookie.name === 'sid');
  assert.ok(rememberedSid?.httpOnly && rememberedSid.value.startsWith('r1.') && rememberedSid.expires > Date.now() / 1000 + 4 * 86400);
  await deskPage.locator('.wm-msg-item').first().waitFor({ state: 'visible', timeout: 8000 });

  const setup = path.join(app.cfg.appRoot, 'dist', 'windows', 'BebestPM-win.msi');
  if (process.env.WINDOWS_INSTALLER_TEST === '1') {
    assert.equal(await deskPage.locator('#pwaInstallBanner').isVisible(), false);
    assert.equal(await deskPage.locator('#quickInstallPwaBtn').isVisible(), false);
    const [download] = await Promise.all([
      deskPage.waitForEvent('download', { timeout: 12000 }),
      deskPage.locator('.wm-windows a').click({ timeout: 6000 }),
    ]);
    assert.equal(download.suggestedFilename(), path.basename(setup));
    const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    assert.equal(digest(await download.path()), digest(setup));
    await download.delete();
    const apk = path.join(app.cfg.appRoot, 'dist', 'android', 'BebestPM.apk');
    for (const [kind, target] of [['windows', setup], ['android', apk]]) {
      const response = await deskPage.request.get(origin + '/api/v1/apps/' + kind + '/download');
      assert.equal(response.status(), 200);
      assert.equal(createHash('sha256').update(await response.body()).digest('hex'), digest(target));
      await response.dispose();
    }
    console.log('Bebest PM Windows and Android downloads verified (SHA-256)');
  } else if (!fs.existsSync(setup) && !app.cfg.mailWindowsReleased) {
    assert.equal(await deskPage.locator('.wm-windows').count(), 0);
  }

  const authedDesk = await deskPage.evaluate(() => ({
    hash: location.hash,
    title: document.title,
    topLogo: document.querySelector('#topBarBrand img')?.getAttribute('src') || '',
    topText: document.querySelector('#topBarBrand span')?.textContent || '',
    hasOpenPmJump: Boolean(document.querySelector('.wm-pm-jump')),
    msgText: document.querySelector('.wm-msg-subj')?.textContent || '',
    footerText: document.querySelector('#appFooter')?.innerText || '',
    footerVisible: Boolean(document.querySelector('#appFooter')?.offsetParent),
  }));
  assert.equal(authedDesk.hash, '#mail');
  assert.match(authedDesk.title, /Mail Bebest/);
  assert.equal(authedDesk.topLogo, '/mail-logo.svg');
  assert.equal(authedDesk.topText, 'Mail Bebest');
  assert.equal(authedDesk.hasOpenPmJump, true);
  assert.match(authedDesk.msgText, /Mail Bebest Standalone Check/);
  assert.equal(authedDesk.footerVisible, true, 'Mail Bebest desktop must display footer version');
  assert.ok(authedDesk.footerText.includes(versionPkg) && !authedDesk.footerText.includes(`${versionPkg}.0`), authedDesk.footerText);

  // Verify Mail Settings modal displays current two-part version badge
  await deskPage.locator('#wmBtnSettings').click();
  const mailSetVer = await deskPage.locator('.wm-settings-ver').innerText();
  assert.equal(mailSetVer.trim(), `v${versionPkg}`);
  await deskPage.locator('.wm-settings-dlg .dlg-x-close').click();

  // Verify two-part version across Settings PWA row, SmartTechVersion formatter, Update notification & Admin Updates (2.5.2 -> 2.5 display)
  const uiVerCheck = await deskPage.evaluate(() => ({
    f252: window.SmartTechVersion.format('2.5.2'),
    f260: window.SmartTechVersion.format('2.6.0'),
    f300: window.SmartTechVersion.format('3.0.0'),
    footer252: window.SmartTechInfo.footerHtml({ version: '2.5.2' }),
  }));
  assert.deepEqual(
    [uiVerCheck.f252, uiVerCheck.f260, uiVerCheck.f300],
    ['2.5', '2.6', '3.0'],
  );
  assert.ok(uiVerCheck.footer252.includes('2.5') && !uiVerCheck.footer252.includes('2.5.2'));

  await deskPage.evaluate(version => {
    window.SmartTechMaintenance.ingestStatus({
      active: false,
      lifecycleState: 'countdown_active',
      version,
      targetVersion: '2.5.2',
      countdownSeconds: 30,
      countdownEndsAt: new Date(Date.now() + 25000).toISOString(),
    });
  }, versionPkg);
  const noticeVer = await deskPage.locator('#globalUpdateNotice .global-upd-ver').innerText();
  assert.ok(noticeVer.includes('v2.5') && !noticeVer.includes('2.5.2'), noticeVer);
  await deskPage.evaluate(version => window.SmartTechMaintenance.ingestStatus({ active: false, lifecycleState: 'idle', version }), versionPkg);

  await deskPage.evaluate(() => {
    window.SmartTechMaintenance.observe({
      active: false,
      state: 'failed',
      lifecycleState: 'previous_version_restored',
      currentVersion: '2.5.2',
      targetVersion: '2.6',
      restoredVersion: '2.5.2',
    });
  });
  const modalVer = await deskPage.locator('#maintenanceVersion').innerText();
  assert.ok(modalVer.includes('v2.5 → v2.6') && !modalVer.includes('2.5.2') && !modalVer.includes('2.6.0'), modalVer);
  await deskPage.locator('#maintenanceDismiss').click();

  await deskPage.evaluate(() => { location.hash = 'settings/notifications'; });
  await deskPage.locator('#view').getByText(`v${versionPkg}`, { exact: false }).first().waitFor({ timeout: 5000 });
  const settingsText = await deskPage.locator('#view').innerText();
  assert.ok(settingsText.includes(`v${versionPkg}`) && !settingsText.includes(`${versionPkg}.0`), settingsText);
  await deskPage.evaluate(() => { location.hash = 'mail'; });
  await deskPage.locator('.wm-workspace').waitFor({ state: 'visible', timeout: 8000 });

  // Real periodic refresh path, with the same mailbox selected and an email open.
  await deskPage.locator('.wm-msg-item').first().click();
  await deskPage.locator('#wmViewPane').getByText('Mail Bebest Standalone Check', { exact: true }).first().waitFor({ timeout: 6000 });
  const steady = await deskPage.evaluate(async () => {
    const shell = document.querySelector('.wm-workspace');
    const reader = document.querySelector('#wmViewPane');
    const first = reader.firstElementChild;
    const sync = () => refresh({ background: true });
    await sync();
    await Promise.all([sync(), sync()]);
    return [shell.isConnected, reader.isConnected, first?.isConnected];
  });
  assert.deepEqual(steady, [true, true, true]);

  // Language toggle keeps Mail Bebest branding in title
  await deskPage.evaluate(() => window.AppI18n?.setLanguage('en'));
  assert.match(await deskPage.evaluate(() => document.title), /Mail Bebest/);
  await deskPage.evaluate(() => window.AppI18n?.setLanguage('am'));
  assert.match(await deskPage.evaluate(() => document.title), /Mail Bebest/);

  // Clicking top logo stays on #mail inside Mail Bebest PWA
  await deskPage.locator('#sidebarBrandBtn').click();
  await deskPage.waitForTimeout(200);
  assert.equal(await deskPage.evaluate(() => location.hash), '#mail');

  if (shotDir) {
    await deskPage.screenshot({ path: path.join(shotDir, 'wm-33-mail-bebest-desktop.png') });
  }

  // The installed app can reuse a window that was left on another page.
  await deskPage.evaluate(() => { location.hash = 'settings'; });
  await deskPage.waitForFunction(() => !document.querySelector('.wm-workspace'));
  await deskPage.evaluate(() => window.simulateMailLaunch({ targetURL: location.origin + '/mail' }));
  await deskPage.locator('.wm-workspace').waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await deskPage.evaluate(() => location.hash), '#mail');

  // Shortcut ?compose=1#mail auto-opens Compose dialog cleanly
  await deskPage.goto(`${origin}/mail?compose=1#mail`, { waitUntil: 'networkidle' });
  await deskPage.locator('#wmCompText').waitFor({ state: 'visible', timeout: 8000 });
  await deskPage.locator('#wmComposeForm').waitFor({ state: 'visible' });
  await deskPage.locator('#wmCompText').fill('Preserve the active draft');
  await deskPage.evaluate(() => window.simulateMailLaunch({ targetURL: location.origin + '/mail?compose=1' }));
  assert.equal(await deskPage.locator('#wmCompText').inputValue(), 'Preserve the active draft');
  await deskPage.evaluate(() => document.querySelector('dialog.wm-dlg')?.close());

  // 2. Main Smart Tech PM /#mail shows quick-launch Mail Bebest link button
  await deskPage.goto(`${origin}/#mail`, { waitUntil: 'networkidle' });
  await deskPage.locator('#wmBtnOpenMailApp').waitFor({ state: 'visible', timeout: 8000 });
  const openMail = deskPage.locator('#wmBtnOpenMailApp');
  assert.equal(await openMail.getAttribute('href'), '/mail');
  await deskPage.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  const [mailWindow] = await Promise.all([deskCtx.waitForEvent('page'), openMail.click()]);
  await mailWindow.locator('.wm-workspace').waitFor({ state: 'visible', timeout: 8000 });
  const inspectApp = page => page.evaluate(async () => {
    const manifest = await (await fetch(document.querySelector('link[rel=manifest]').href)).json();
    const ready = await navigator.serviceWorker.ready;
    return [manifest.id, manifest.start_url, new URL(ready.scope).pathname, new URL(ready.active.scriptURL).pathname];
  });
  assert.deepEqual(await inspectApp(deskPage), ['/', '/', '/', '/sw.js']);
  assert.deepEqual(await inspectApp(mailWindow), ['/mail', '/mail', '/mail', '/mail-sw.js']);
  assert.equal(await deskPage.evaluate(() => location.pathname), '/');
  const check = await deskCtx.newCDPSession(mailWindow);
  assert.deepEqual((await check.send('Page.getInstallabilityErrors')).installabilityErrors, []);
  await check.detach();
  if (process.env.MAIL_IDLE_CHECK) {
    const reader = await mailWindow.locator('#wmViewPane').elementHandle();
    await mailWindow.waitForTimeout(33000);
    assert.ok(await reader.evaluate(el => el.isConnected), 'Scheduled refresh removed the reader');
  }
  await mailWindow.close();
  await deskCtx.close();
  deskCtx = null;
  browser = await chromium.launch(launchOptions);

  // 3. Mobile viewport verification on /mail
  const mobCtx = await browser.newContext({ ...devices['iPhone 13'] });
  const mobPage = await mobCtx.newPage();
  mobPage.on('pageerror', e => errors.push(`mobile: ${e.message}`));
  await mobPage.goto(`${origin}/mail`, { waitUntil: 'networkidle' });
  await mobPage.locator('#loginForm input[name=email]').fill('mailpwa-admin@example.invalid');
  await mobPage.locator('#loginPassword').fill(password);
  await mobPage.locator('#loginForm button[type=submit]').click();
  await mobPage.locator('.wm-workspace').waitFor({ state: 'visible', timeout: 8000 });
  await mobPage.locator('.wm-msg-item').first().waitFor({ state: 'visible', timeout: 8000 });
  await mobPage.locator('#mobileDock').waitFor({ state: 'visible' });
  await mobPage.evaluate(() => document.fonts.ready);
  if (shotDir) {
    await mobPage.screenshot({ path: path.join(shotDir, 'wm-34-mail-bebest-mobile.png') });
  }
  const mobCheck = await mobPage.evaluate(() => ({
    hash: location.hash,
    overflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
    hasMailList: Boolean(document.querySelector('.wm-msg-list')),
    firstMailVisible: document.querySelector('.wm-msg-item').getBoundingClientRect().bottom <=
      document.querySelector('#mobileDock').getBoundingClientRect().top,
    accessibleActions: [...document.querySelectorAll('.wm-actions .btn')].every(el => el.getAttribute('aria-label')),
  }));
  assert.equal(mobCheck.hash, '#mail');
  assert.equal(mobCheck.overflow, true);
  assert.equal(mobCheck.hasMailList, true);
  assert.equal(mobCheck.accessibleActions, true);
  assert.equal(mobCheck.firstMailVisible, true, 'First message should fit above the dock at mobile width');
  await mobCtx.close();

  // 4. Desktop/Android 1-click browser sign-in flow (/#mail-app-auth?...) preserves route across login & returns PKCE code
  let cbCaptured = null;
  const cbSrv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/callback') {
      cbCaptured = { code: u.searchParams.get('code') || '', state: u.searchParams.get('state') || '' };
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><h2>Mail Bebest Connected</h2></body></html>');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  cbSrv.listen(0, '127.0.0.1');
  await once(cbSrv, 'listening');
  const cbRedirect = `http://127.0.0.1:${cbSrv.address().port}/callback`;
  const appVerifier = randomBytes(48).toString('base64url');
  const appChallenge = createHash('sha256').update(appVerifier, 'ascii').digest('base64url');
  const appState = randomBytes(24).toString('base64url');

  const authCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const authPage = await authCtx.newPage();
  authPage.on('pageerror', e => errors.push(`app-auth: ${e.message}`));
  await authPage.goto(
    `${origin}/#mail-app-auth?platform=windows&redirect_uri=${encodeURIComponent(cbRedirect)}&code_challenge=${encodeURIComponent(appChallenge)}&code_challenge_method=S256&state=${encodeURIComponent(appState)}`,
    { waitUntil: 'networkidle' }
  );
  await authPage.locator('#loginForm input[name=email]').fill('mailpwa-admin@example.invalid');
  await authPage.locator('#loginPassword').fill(password);
  await authPage.locator('#loginForm button[type=submit]').click();
  await authPage.locator('#mailAppAuthApproveBtn').waitFor({ state: 'visible', timeout: 8000 });
  if (shotDir) {
    await authPage.screenshot({ path: path.join(shotDir, 'wm-35-mail-app-auth.png') });
  }
  await Promise.all([
    authPage.waitForURL(u => u.href.startsWith(cbRedirect), { timeout: 8000 }),
    authPage.locator('#mailAppAuthApproveBtn').click(),
  ]);
  assert.ok(cbCaptured?.code && cbCaptured.state === appState, 'Expected loopback callback with matching state & code');
  const exchanged = await desktopPost('auth/mail-app/exchange', {
    platform: 'windows',
    code: cbCaptured.code,
    redirectUri: cbRedirect,
    codeVerifier: appVerifier,
  });
  assert.ok(exchanged.accessToken && exchanged.refreshToken);
  const boxCheck = await fetch(origin + '/api/v1/webmail/status', {
    headers: { Authorization: 'Bearer ' + exchanged.accessToken, 'X-Requested-With': 'fetch' },
  });
  assert.equal((await boxCheck.json()).accounts[0].email, 'admin@mail.smarttechllc.am');
  await authCtx.close();
  await new Promise(r => cbSrv.close(r));

  assert.deepEqual(errors, []);
  console.log(`PASS Mail Bebest PWA (/mail): manifest v${versionPkg}, SVG logo + PNG icons, scoped /mail-sw.js, direct inbox launch, #mail-app-auth PKCE handoff & desktop/mobile verified.`);
} finally {
  await deskCtx?.close();
  await browser?.close();
  await app.stop().catch(() => {});
  await imaps.close().catch(() => {});
  mysql.drop();
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
}
