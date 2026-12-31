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
  const page = await browser.newPage({ viewport: { width: 1350, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && /svg|path|viewBox/i.test(m.text())) errors.push(m.text()); });
  let userId = 1;
  let language = 'am';
  await page.route('**/*', async route => {
    const { pathname, origin: host } = new URL(route.request().url());
    if (host !== origin) return route.abort();
    if (!pathname.startsWith('/api/')) return route.continue();
    const me = { id: userId, name: 'Smart Tech', access: 'super_admin', nationality: 'AM',
      webmail: { enabled: true, configured: true }, preferencesStored: true, preferences: { theme: 'dark', language, workspace: {}, dashboard: {}, startView: 'dashboard', accent: 'blue', density: 'comfortable', contentWidth: 'full' } };
    return route.fulfill({ json: pathname.endsWith('/state') ?
      { me, users: [me], projects: [], tasks: [], workLogs: [], notifications: [], departments: [], positions: [] } : {} });
  });
  const preview = async label => {
    if (process.env.SIDEBAR_PREVIEW) await page.locator('#sidebar').screenshot({ path: process.env.SIDEBAR_PREVIEW + '-' + label + '.png' });
  };
  const btn = page.locator('#snowToggle');
  const snow = page.locator('#winterSnow');
  await page.goto(origin + '/#admin');
  await btn.waitFor();
  await page.evaluate(() => { AppI18n.setLanguage('am'); AppI18n.setTheme('dark'); });
  await preview('admin');
  assert.equal(await snow.count(), 0);
  assert.equal(await btn.getAttribute('aria-label'), 'Ձմեռային ռեժիմ');
  await btn.click();
  await snow.waitFor();
  const snapshot = () => snow.evaluate(el => el.toDataURL());
  if (process.env.SIDEBAR_PREVIEW) {
    await page.waitForTimeout(540);
    await page.screenshot({ path: process.env.SIDEBAR_PREVIEW + '-winter.png' });
  }
  assert.equal(await page.locator('.admin-card-icon svg:empty').count(), 0);
  assert.equal(await page.locator('.admin-card-icon svg').count(), await page.locator('.admin-card').count());
  const first = await snapshot();
  await page.waitForTimeout(180);
  assert.notEqual(await snapshot(), first);
  assert.equal(await snow.evaluate(el => getComputedStyle(el).pointerEvents), 'none');
  await page.reload();
  await snow.waitFor();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForTimeout(100);
  const still = await snapshot();
  await page.waitForTimeout(180);
  assert.equal(await snapshot(), still);
  await page.evaluate(() => go('settings/appearance'));
  const pref = page.locator('#snowPreference');
  assert.equal(await pref.isChecked(), true);
  await pref.uncheck();
  assert.equal(await snow.count(), 0);
  assert.equal(await btn.getAttribute('aria-pressed'), 'false');
  await btn.click();
  assert.equal(await pref.isChecked(), true);
  await preview('workspace');
  for (language of ['am','ru','en']) {
    await page.evaluate(lang => AppI18n.setLanguage(lang), language);
    for (const [width,height] of [[1350,900],[950,715],[780,575]]) {
      await page.setViewportSize({ width, height });
      for (const view of ['admin','dashboard']) {
        await page.evaluate(v => go(v), view);
        const issues = await page.locator('#sidebar').evaluate(side => {
          const badges = [...side.querySelectorAll('button')].filter(b => b.offsetWidth);
          return badges.filter(b => {
            const icon = b.querySelector('svg[data-nav-icon]');
            const label = b.querySelector('.nav-lbl, .area-lbl');
            return b.scrollWidth > b.clientWidth + 1 || (icon && (!icon.childElementCount || icon.getBBox().width < 12 ||
              icon.getBoundingClientRect().width < 16 || getComputedStyle(icon).stroke === 'none')) ||
              (label && label.scrollWidth > label.clientWidth + 1);
          }).map(el => el.textContent.trim() || el.id);
        });
        assert.deepEqual(issues, [], language + ' ' + width + ' ' + view + ' ' + issues.join(','));
      }
    }
  }
  await page.setViewportSize({width:1350,height:900});
  await page.evaluate(() => { AppI18n.setLanguage('am'); AppI18n.setTheme('light'); go('admin'); });
  await preview('light');
  await page.locator('#sidebarToggleBtn').click();
  await preview('collapsed');
  assert.equal(await page.locator('#sidebarToggleBtn').getAttribute('aria-expanded'), 'false');
  assert.ok(await page.locator('#adminNav button[data-view=users]').getAttribute('aria-label'));
  await page.locator('#sidebarToggleBtn').click();
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(() => go('settings/appearance'));
  assert.equal(await pref.isChecked(), true);
  await pref.uncheck();
  assert.equal(await snow.count(), 0);
  await pref.check();
  userId = 2;
  await page.reload();
  await pref.waitFor();
  assert.equal(await pref.isChecked(), false);
  assert.equal(await snow.count(), 0);
  assert.deepEqual(errors, []);
  console.log('Sidebar, SVGs, localization, winter mode, reduced motion and account isolation passed.');
} finally {
  server.close();
  await browser.close();
}
