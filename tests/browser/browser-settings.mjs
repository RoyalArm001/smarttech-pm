// Personal settings (v1.5.0) in a real browser, phone and desktop (opt-in like the other browser tests):
// install Playwright in a test environment and run from the repository root.
// PLAYWRIGHT_MODULE and CHROME_EXECUTABLE can point to an existing test installation.
import '../helpers/isolated-env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createTestMysqlDb } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';
const { chromium, devices } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-settings-ui-'));
const mysql = createTestMysqlDb('bset');
const password = 'SettingsUi#2026!x';
// Production mode: mandatory 2FA policy active (Super Admin / Admin only).
const app = createApp({ NODE_ENV: 'test', REQUIRE_MFA_FOR_PRIVILEGED: '1', HOST: '127.0.0.1', PORT: '0', SMARTTECH_DATA_DIR: dir, ...mysql.env, ADMIN_EMAIL: 'super_admin@example.invalid', ADMIN_PASSWORD: password, DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'), AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'), BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
const ids = {};
for (const [role, name] of [['manager', 'Марк Менеджер'], ['employee', 'Ева Сотрудник'], ['hr', 'Анна Кадры']]) {
  ids[role] = Number(app.db.run('INSERT INTO users(name,email,password_hash,access) VALUES(?,?,?,?)', name, role + '@example.invalid', hashPasswordSync(password), role).lastInsertRowid);
}
const pid = Number(app.db.run("INSERT INTO projects(name,status,priority,owner_id) VALUES('Проект настроек','active','high',?)", ids.manager).lastInsertRowid);
for (const r of ['manager', 'employee']) app.db.run('INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)', pid, ids[r], r === 'manager' ? 'lead' : 'member');
for (let i = 1; i <= 4; i++) {
  app.db.run("INSERT INTO tasks(project_id,title,status,priority,assignee_id,due_date,created_by) VALUES(?,?,?,?,?,'2026-12-20',?)", pid, `Задача ${i}`, 'todo', 'medium', i % 2 ? ids.employee : ids.manager, ids.manager);
}
const addr = await app.start(0, '127.0.0.1');
app.db.run('UPDATE workspace_admin_defaults SET onboarding_enabled = 0 WHERE id = 1');
const origin = 'http://127.0.0.1:' + addr.port;
const errors = [];
let browser;

/** A 320×200 RGB PNG (not square: the browser crops it to 256×256). */
function photo() {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const w = 320, h = 200;
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = x % 256; raw[o + 1] = y; raw[o + 2] = 160; }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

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
const watch = (page, label) => {
  page.on('pageerror', e => errors.push(`${label}: ${e.message}`));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`${label} console: ${m.text()}`); });
};
const noOverflow = async (page, what) => {
  const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(o <= 1, `${what}: page scrolls sideways by ${o}px`);
};
const saved = page => page.waitForResponse(r => r.url().includes('/api/v1/me/preferences') && r.request().method() === 'PUT' && r.ok());

try {
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}) });
  const iphone = { ...devices['iPhone 13'] }; delete iphone.defaultBrowserType;

  // Phone: no forced 2FA for an employee, all settings sections, photo upload/removal, settings take effect at once.
  {
    const context = await browser.newContext({ ...iphone, locale: 'ru-RU', colorScheme: 'light' });
    const page = await context.newPage();
    watch(page, 'iphone');
    await login(page, 'employee');
    assert.equal(await page.locator('#mfaEnroll').count(), 0, 'employee is not sent to 2FA enrolment');

    await page.locator('#mobileMenuBtn').click();
    await page.locator('#mobileSheet [data-view="settings"]').click();
    await page.waitForFunction(() => location.hash === '#settings' && document.querySelector('.profile-head'));
    await page.waitForLoadState('networkidle');
    assert.equal(await page.locator('#title').innerText(), 'Настройки');
    await noOverflow(page, 'settings/profile');
    // Sections are a horizontal strip on phones, each reachable.
    const navBox = await page.locator('.settings-nav').boundingBox();
    assert.ok(navBox.height < 70, `settings menu is one row on phones (${navBox.height}px)`);

    // Profile photo: upload (cropped to 256×256 in the browser), shown in the menu avatar, then removed.
    await page.locator('#avatarFile').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: photo() });
    await page.waitForFunction(() => document.querySelector('.profile-head .avatar.has-photo img')?.complete);
    const nat = await page.locator('.profile-head .avatar img').evaluate(i => [i.naturalWidth, i.naturalHeight]);
    assert.deepEqual(nat, [256, 256]);
    assert.equal(await page.locator('#me .avatar.has-photo img').count(), 1, 'sidebar/me avatar uses the photo');
    page.once('dialog', d => d.accept());
    await page.locator('#btnAvatarRemove').click();
    await page.waitForFunction(() => !document.querySelector('.profile-head .avatar.has-photo'));
    assert.match(await page.locator('.profile-head .avatar img.avatar-svg').getAttribute('src') || '', /\/avatar-neutral\.svg$/);
    assert.equal(await page.locator('#me .avatar.has-photo').count(), 0, 'sidebar/me avatar reverts after photo removal');

    // Employee can edit first/last name, gender/language and contact details; title/role/employment status remain read-only.
    await page.locator('#profForm input[name=firstName]').fill('Анна');
    await page.locator('#profForm input[name=lastName]').fill('Смирнова');
    await page.locator('#profForm input[name=phone]').fill('+374 10 123456');
    await page.locator('#profForm button[type=submit]').click();
    await page.waitForFunction(() => document.querySelector('#profSaved')?.textContent.trim());
    assert.equal(await page.locator('.profile-head .who-main b').innerText(), 'Анна Смирнова');
    assert.match(await page.locator('.profile-head .avatar img.avatar-svg').getAttribute('src') || '', /\/avatar-neutral\.svg$/);
    assert.equal(await page.locator('#profForm input[name=title], #profForm input[name=access], #profForm select[name=access], #profForm select[name=employmentStatus]').count(), 0);

    // Security: 2FA is optional for an employee (turn on, no "mandatory" text), password change and sessions.
    await open(page, 'settings/security');
    assert.equal(await page.locator('#btnMfaSetup').count(), 1);
    assert.doesNotMatch(await page.locator('#settingsSection').innerText(), /обязательна/);
    assert.equal(await page.locator('#btnSetPassword').count(), 1);
    assert.ok(await page.locator('#sessList .comment').count() >= 1);
    await noOverflow(page, 'settings/security');

    // Appearance: theme, accent and density apply immediately.
    await open(page, 'settings/appearance');
    let wait = saved(page);
    await page.locator('[data-pref=theme][data-value=dark]').click();
    await wait;
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    wait = saved(page);
    await page.locator('[data-pref=accent][data-value=teal]').click();
    await wait;
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()), '#0d9488');
    wait = saved(page);
    await page.locator('[data-pref=density][data-value=compact]').click();
    await wait;
    assert.equal(await page.evaluate(() => document.documentElement.dataset.density), 'compact');
    await noOverflow(page, 'settings/appearance');

    // Dashboard customization.
    await open(page, 'settings/dashboard');
    wait = saved(page);
    await page.locator('input[data-pref="dashboard.stats"]').setChecked(false, { force: true });
    await wait;
    await open(page, 'dashboard');
    await page.locator('#view .panel h2', { hasText: 'Ближайшие сроки' }).waitFor();
    assert.equal(await page.locator('#view .cards').count(), 0, 'statistics hidden');
    assert.ok(await page.locator('#view .panel h2', { hasText: 'Ближайшие сроки' }).count());

    // Workspace and layout preferences.
    await open(page, 'settings/workspace');
    wait = saved(page);
    await page.locator('[data-pref="workspace.boardAssignee"][data-value=me]').click();
    await wait;
    await open(page, 'settings/interface');
    wait = saved(page);
    await page.locator('select[data-pref=startView]').selectOption('mine');
    await wait;
    await noOverflow(page, 'settings/interface');

    // Notifications preference goes to the existing notification settings.
    await open(page, 'settings/notifications');
    const notifSave = page.waitForResponse(r => r.url().includes('/api/v1/notifications/preferences') && r.ok());
    await page.locator('input[data-pref="notif.notifyUpdated"]').setChecked(false, { force: true });
    await notifSave;

    // Language last (the rest of the checks read Russian labels).
    await open(page, 'settings/interface');
    wait = saved(page);
    await page.locator('select[data-pref=language]').selectOption('en');
    await wait;
    await page.waitForFunction(() => document.querySelector('#title').textContent === 'Settings');
    await context.close();
  }

  // Desktop, another device and a fresh session: everything above is restored from the account.
  {
    const context = await browser.newContext({ viewport: { width: 1366, height: 850 }, locale: 'ru-RU', colorScheme: 'light' });
    const page = await context.newPage();
    watch(page, 'desktop');
    await login(page, 'employee');
    await page.waitForFunction(() => location.hash === '#mine');
    assert.ok((await page.locator('#me').innerText()).includes('Анна Смирнова'), 'updated full name persists on desktop');
    const root = await page.evaluate(() => ({ ...document.documentElement.dataset, lang: document.documentElement.lang }));
    assert.equal(root.theme, 'dark');
    assert.equal(root.accent, 'teal');
    assert.equal(root.density, 'compact');
    assert.equal(root.lang, 'en');
    assert.equal(await page.locator('#languageSwitcher [data-lang="en"]').getAttribute('aria-pressed'), 'true');
    await open(page, 'board');
    assert.equal(await page.locator('#ba').inputValue(), String(ids.employee), 'board opens filtered to my tasks');
    await open(page, 'settings/notifications');
    assert.equal(await page.locator('input[data-pref="notif.notifyUpdated"]').isChecked(), false);
    // Desktop layout: vertical section menu beside the content, sidebar button marked active.
    const nav = await page.locator('.settings-nav').boundingBox();
    const sec = await page.locator('#settingsSection').boundingBox();
    assert.ok(nav.x + nav.width <= sec.x && nav.height > 200, 'section menu is a sidebar column on desktop');
    assert.equal(await page.locator('#settingsBtn').getAttribute('aria-current'), 'page');
    // "System" theme follows the device.
    await open(page, 'settings/appearance');
    const w = saved(page);
    await page.locator('[data-pref=theme][data-value=system]').click();
    await w;
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    // The quick theme button in the toolbar stores the choice for the account as well.
    const q = saved(page);
    await page.locator('#themeToggle').click();
    await q;
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
    await context.close();
  }

  // HR: no forced enrolment any more; Super Admin still must enrol.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ru-RU' });
    const page = await context.newPage();
    watch(page, 'hr');
    await login(page, 'hr');
    assert.equal(await page.locator('#mfaEnroll').count(), 0, 'HR is not sent to 2FA enrolment');
    await open(page, 'settings/security');
    assert.equal(await page.locator('#btnMfaSetup').count(), 1);
    await context.close();

    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ru-RU' });
    const sa = await ctx2.newPage();
    await sa.goto(origin);
    await sa.locator('#loginForm input[name=email]').fill('super_admin@example.invalid');
    await sa.locator('#loginPassword').fill(password);
    await sa.locator('#loginForm button[type=submit]').click();
    await sa.locator('#mfaEnroll').waitFor({ state: 'visible' });
    await ctx2.close();
  }

  assert.deepEqual(errors, []);
  console.log('PASS personal settings: voluntary 2FA, profile photo, theme/accent/density/language/layout, dashboard, notifications, workspace; persisted across devices; phone and desktop');
} finally {
  await browser?.close().catch(() => {});
  await app.stop();
  mysql.drop();
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { if (process.platform !== 'win32') throw e; }
}
