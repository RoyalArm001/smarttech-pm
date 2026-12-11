import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadI18n() {
  const mm = () => ({ matches: false });
  const sandbox = {
    window: { matchMedia: mm },
    matchMedia: mm,
    document: {
      title: '',
      documentElement: { dataset: {}, lang: 'ru' },
      querySelectorAll: () => [],
      getElementById: () => null,
      createTreeWalker: () => ({ nextNode: () => null }),
      body: {},
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { language: 'ru' },
    MutationObserver: function MockObserver() {
      return { observe: () => {} };
    },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    NodeFilter: { SHOW_TEXT: 4, FILTER_REJECT: 2, FILTER_ACCEPT: 1 },
  };
  const src = fs.readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');
  vm.runInNewContext(src, sandbox);
  return { src, i18n: sandbox.window.AppI18n };
}

test('EN/AM/RU i18n dictionary has zero duplicate keys and translates UI & dynamic MB/hours strings', () => {
  const { src, i18n } = loadI18n();
  const seen = new Set();
  for (const m of src.matchAll(/^\s+\['((?:\\.|[^'])*)',/gm)) {
    assert.equal(seen.has(m[1]), false, `Duplicate i18n key: ${m[1]}`);
    seen.add(m[1]);
  }

  for (const [sample, expectEn, expectAm] of [
    ['Роль', 'Role', 'Դեր'],
    ['⚙ Админ-панель', '⚙ Admin panel', '⚙ Ադմին վահանակ'],
    ['👥 Сотрудники и доступ', '👥 People and access', '👥 Աշխատակիցներ և հասանելիություն'],
    ['Права', 'Permission', 'Թույլտվություն'],
    ['Быстрая загрузка и передача файлов', 'Fast upload and file transfer', 'Ֆայլերի արագ վերբեռնում և փոխանցում'],
    ['12.5 ч', '12.5 h', '12.5 ժ'],
    ['500.0 МБ', '500.0 MB', '500.0 ՄԲ'],
    ['Использовано из 500.00 МБ', 'Used of 500.00 MB', 'Օգտագործված է 500.00 MB'.replace('MB', 'ՄԲ')],
  ]) {
    i18n.setLanguage('en');
    assert.equal(i18n.translate(sample), expectEn);
    i18n.setLanguage('am');
    assert.equal(i18n.translate(sample), expectAm);
  }
});

test('Matrix animation, PWA manifest/SW, update offer, notifications and easy file transfer assets exist cleanly without inline scripts or styles', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const matrix = fs.readFileSync(new URL('../public/matrix.js', import.meta.url), 'utf8');
  const sw = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');

  assert.match(html, /<canvas id="loginMatrix"[^>]*><\/canvas>/);
  assert.match(html, /<script src="\/matrix\.js" defer><\/script>/);
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /id="updateOfferBanner"/);
  assert.match(html, /id="notifBellBtn"/);
  assert.match(html, /id="topProfilePopover"/);
  assert.match(html, /id="topProfileNotifDot"/);
  assert.doesNotMatch(html, /id="quickDownloadBtn"/);
  assert.match(html, /id="quickNotifBtn"/);
  assert.doesNotMatch(html, /id="mobileAppBtn"/);
  assert.match(html, /id="mobileDock"/);
  assert.match(html, /id="mobileSheet"/);
  assert.match(html, /id="offlineBanner"/);
  assert.doesNotMatch(html, /style="/);
  assert.equal(manifest.display, 'standalone');
  assert.match(sw, /notificationclick/);
  assert.match(matrix, /requestAnimationFrame/);
  assert.match(matrix, /prefers-reduced-motion/);
  assert.match(appJs, /#upDropZone/);
  assert.match(appJs, /#upShareTo/);
  assert.match(appJs, /data-preset-field/);
  assert.doesNotMatch(appJs, /openMobileAppModal|data-act="mobile-app"/);
  assert.match(appJs, /openNotificationsModal/);
  assert.match(appJs, /syncTopBarScrollState/);
  assert.match(appJs, /#mobileSheetNotifBtn/);
  assert.match(appJs, /updateQuickActionIcons/);
  assert.match(appJs, /renderMobileNavigation/);
  assert.match(appJs, /openMobileSheet/);
  assert.match(appJs, /checkUpdateOffer/);
  assert.match(css, /#loginMatrix/);
  assert.match(css, /\.dropzone/);
  assert.match(css, /\.share-chip/);
  assert.match(css, /\.update-offer-banner/);
  assert.match(css, /\.icon-btn/);
  assert.match(css, /\.top-profile-popover/);
  assert.match(css, /\.mnav-notif-btn/);
  assert.match(css, /\.mobile-dock/);
  assert.match(css, /\.mobile-sheet/);
});
