'use strict';
/* Smart Tech — интерфейс управления проектами (RBAC, 2FA, CSRF, Encrypted PII) */

const NATIVE_APP_KIND = /BebestPM-Android/i.test(navigator.userAgent || '')
  ? 'android'
  : (/BebestPM-(?:macOS|Linux|Desktop)/i.test(navigator.userAgent || '') ? 'desktop' : '');
if (NATIVE_APP_KIND) {
  document.documentElement.dataset.nativeApp = NATIVE_APP_KIND;
  if (NATIVE_APP_KIND === 'android' && navigator.userAgent.includes('BebestShell/1')) {
    const menu = document.createElement('a');
    menu.id = 'nativeSuiteMenu';
    menu.href = 'bebest-app://menu';
    menu.setAttribute('aria-label', 'Bebest PM / Mail Bebest');
    menu.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/></svg>';
    document.querySelector('#preferences')?.prepend(menu);
  }
}

const STATUS_P = {planning:'Планирование', active:'В работе', hold:'Приостановлен', done:'Завершён'};
const STATUS_T = {todo:'К выполнению', progress:'В работе', review:'На проверке', done:'Готово', cancelled:'Отменена'};
const PRIO = {low:'Низкий', medium:'Средний', high:'Высокий', critical:'Критичный'};
const ACCESS = {
  super_admin:'Супер-администратор',
  admin:'Администратор',
  hr:'HR-менеджер',
  manager:'Менеджер',
  employee:'Сотрудник',
};
const EMP_STATUS = {active:'Активен', on_leave:'В отпуске', terminated:'Уволен'};
const PRIO_CLS = {low:'b-mute', medium:'', high:'b-warn', critical:'b-bad'};
const PSTAT_CLS = {planning:'b-mute', active:'', hold:'b-warn', done:'b-ok'};
const PRIO_ORDER = {critical:0, high:1, medium:2, low:3};
const APPROVAL_STAGE_LABEL = {
  none: 'Обычная',
  manager_review: 'У менеджера',
  director_review: 'У директора',
  approved: 'Утверждено',
  rejected: 'На доработке',
};
const APPROVAL_STAGE_CLS = {
  none: 'b-mute',
  manager_review: 'b-warn',
  director_review: '',
  approved: 'b-ok',
  rejected: 'b-bad',
};

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`; };
const parseDue = s => {
  const raw = String(s || '').trim();
  if (!raw) return null;
  const dt = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(raw);
  if (dt) return { date: dt[1], time: `${dt[2]}:${dt[3]}`, hasTime: true };
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { date: raw, time: '', hasTime: false };
  return null;
};
const fmtDate = s => {
  const p = parseDue(s);
  if (!p) return '—';
  const dStr = new Date(`${p.date}T00:00`).toLocaleDateString(AppI18n.locale, {day:'2-digit', month:'short', year:'numeric'});
  return p.hasTime ? `${dStr}, ${p.time}` : dStr;
};
const fmtDeadline = fmtDate;
const fmtDateTime = s => s ? new Date(String(s).includes('T') ? s : s.replace(' ', 'T') + 'Z').toLocaleString(AppI18n.locale, {day:'2-digit', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23'}) : '';
const getReminderTz = () => S.reminderTimezone || 'Asia/Yerevan';
function nowPartsInTz(tz = getReminderTz()) {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const m = {};
    for (const part of fmt.formatToParts(new Date())) m[part.type] = part.value;
    return { date: `${m.year}-${m.month}-${m.day}`, time: `${m.hour}:${m.minute}` };
  } catch {
    const d = new Date();
    return { date: today(), time: `${pad(d.getHours())}:${pad(d.getMinutes())}` };
  }
}
const initials = n => String(n || '?').split(/\s+/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase();
function fmtBytes(b) {
  const n = Number(b || 0);
  if (n < 1024) return `${n} ${AppI18n.translate('Б')}`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} ${AppI18n.translate('КБ')}`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(2)} ${AppI18n.translate('МБ')}`;
  return `${(n / 1073741824).toFixed(2)} ${AppI18n.translate('ГБ')}`;
}
function fmtMbGb(b) {
  const n = Number(b || 0);
  return `${(n / 1048576).toFixed(1)} ${AppI18n.translate('МБ')} (${(n / 1073741824).toFixed(2)} ${AppI18n.translate('ГБ')})`;
}

function readCookie(name) {
  const hit = document.cookie.split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  return hit ? decodeURIComponent(hit.slice(name.length + 1)) : '';
}

let csrfToken = '';
let pendingChallengeId = null;
let setupStatus = null;
let renderRevision = 0;
// Incremented whenever a session ends; responses of requests sent in an older session are ignored.
let sessionEpoch = 0;

// A late response must never replace a newer page or a signed-out session.
function beginPageLoad(name) {
  const revision = ++renderRevision;
  return () => Boolean(S.me) && view === name && renderRevision === revision;
}

/* ---------- API ---------- */
async function api(method, url, body) {
  const epoch = sessionEpoch;
  const token = csrfToken || readCookie('csrf_token');
  const headers = {'X-Requested-With':'fetch'};
  if (token) headers['X-CSRF-Token'] = token;
  const opt = {method, credentials:'same-origin', headers};
  if (body instanceof FormData) {
    opt.body = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  // A stalled gateway must not leave the inbox loading forever. Never time out or retry a send here.
  if (method === 'GET' && /^\/api\/webmail\/(?:status|folders|messages)(?:\?|$)/.test(url)
      && typeof window.AbortSignal?.timeout === 'function') {
    opt.signal = AbortSignal.timeout(45000);
  } else if (method === 'POST' && /^\/api\/admin\/webmail\/users\/\d+\/discover$/.test(url)
      && typeof window.AbortSignal?.timeout === 'function') {
    opt.signal = AbortSignal.timeout(15000);
  }
  const res = await fetch(url.replace(/^\/api\//, '/api/v1/'), opt);
  let data = null;
  try { data = await res.json(); } catch { /* пустой ответ */ }
  if (data?.code === 'UPDATE_IN_PROGRESS') window.SmartTechMaintenance?.observe(data.maintenance);
  if (res.ok && method === 'POST' && /^\/api\/system\/(sync|install|rollback|recover)$/.test(url)) {
    window.SmartTechMaintenance?.check();
  }
  if (epoch !== sessionEpoch) {
    // Sent by a session that has ended (logout / another user signed in): never apply it.
    const stale = new Error('Сессия истекла, войдите снова');
    stale.stale = true;
    throw stale;
  }
  // External account credentials are independent of the current SmartTech session.
  const integrationAuthFailure = data?.code === 'INTEGRATION_REAUTH_REQUIRED'
    || (data?.code === 'MAIL_AUTH_FAILED' && /^\/api\/(?:admin\/)?webmail\//.test(url));
  if (res.status === 401 && !integrationAuthFailure && url !== '/api/login' && url !== '/api/auth/mfa/verify' && url !== '/api/setup/bootstrap' && url !== '/api/setup/status') {
    showLogin();
    throw new Error('Сессия истекла, войдите снова');
  }
  if (res.status === 403 && data?.code === 'MFA_SETUP_REQUIRED' && !url.startsWith('/api/auth/') && !url.startsWith('/api/setup/')) {
    showMfaEnrollment();
  }
  if (!res.ok) {
    const err = new Error(data?.error || `Ошибка ${res.status}`);
    err.status = res.status;
    err.code = data?.code;
    throw err;
  }
  if (data?.csrfToken) csrfToken = data.csrfToken;
  return data;
}

let toastTimer;
function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = AppI18n.translate(msg); t.className = 'show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.className = '', 3500);
}

/* ---------- Состояние ---------- */
const IS_MAIL_PWA = Boolean(
  document.querySelector('meta[name="app-mode"][content="mail-pwa"]')
  || /^\/mail(?:\/)?$/.test(location.pathname)
);
if (IS_MAIL_PWA) document.documentElement.dataset.appMode = 'mail-pwa';
let S = {me:null, users:[], projects:[], tasks:[]};
let view = location.hash.slice(1) || (IS_MAIL_PWA ? 'mail' : 'dashboard');
let lastWorkspaceView = IS_MAIL_PWA ? 'mail' : 'dashboard';
let lastAdminView = 'admin';
const adminViews = new Set(['admin', 'users', 'worktime', 'problems', 'storage', 'security', 'mcp', 'onboarding', 'setup', 'system']);
const viewPermissions = {dashboard:'dashboard', projects:'projects', project:'projects', board:'board', mine:'board', archive:'board', worklogs:'worklogs', files:'files', team:'team', users:'team', storage:'storage_view', security:'security_view'};
const boardFilter = {project:'', assignee:'', approval:'', q:'', viewMode:'kanban', calMonth:'', smartFilter:'all'};
const projFilter = {status:'', priority:'', q:''};
const archiveFilter = {q:'', employeeId:'', projectId:'', department:'', dateFrom:'', dateTo:'', page:1};

AppI18n.localize(document.body);
AppI18n.updateControls();
const TOPBAR_STORAGE_KEY = 'smarttech-topbar-hidden';
const shownPopupNotifIds = new Set();
let topBarScrollCollapsed = false;
let topProfilePopoverOpen = false;
let notifRingTimer = null;
let lastUnreadCount = null;
let topBarScrollRaf = 0;

function bellSvgMarkup() {
  return '<svg class="ui-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
}

function themeIconSvgMarkup(dark) {
  return dark
    ? '<svg class="ui-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4.5"/><path d="M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6"/></svg>'
    : '<svg class="ui-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a6.8 6.8 0 0 0 11 11z"/></svg>';
}

function langFlagButtonsMarkup(extraCls = '') {
  const cur = AppI18n.language;
  const defs = [
    {
      lang: 'en',
      title: 'English',
      svg: '<svg class="flag-ico" viewBox="0 0 24 18" aria-hidden="true"><rect width="24" height="18" fill="#012169"/><path d="M0 0L24 18M24 0L0 18" stroke="#fff" stroke-width="3.4"/><path d="M0 0L24 18M24 0L0 18" stroke="#C8102E" stroke-width="1.8"/><path d="M12 0V18M0 9H24" stroke="#fff" stroke-width="5.6"/><path d="M12 0V18M0 9H24" stroke="#C8102E" stroke-width="3.2"/></svg>',
    },
    {
      lang: 'am',
      title: 'Հայերեն',
      svg: '<svg class="flag-ico" viewBox="0 0 24 18" aria-hidden="true"><rect width="24" height="6" y="0" fill="#D90012"/><rect width="24" height="6" y="6" fill="#0033A0"/><rect width="24" height="6" y="12" fill="#F2A800"/></svg>',
    },
    {
      lang: 'ru',
      title: 'Русский',
      svg: '<svg class="flag-ico" viewBox="0 0 24 18" aria-hidden="true"><rect width="24" height="6" y="0" fill="#FFFFFF"/><rect width="24" height="6" y="6" fill="#0039A6"/><rect width="24" height="6" y="12" fill="#D52B1E"/></svg>',
    },
  ];
  return `<div class="lang-flags ${extraCls}" role="group" aria-label="${esc(AppI18n.translate('Language'))}">${defs.map(d => {
    const active = cur === d.lang;
    return `<button type="button" class="flag-btn ${active ? 'active' : ''}" data-act="set-lang" data-lang="${d.lang}" aria-pressed="${active}" title="${esc(d.title)}" aria-label="${esc(d.title)}">${d.svg}</button>`;
  }).join('')}</div>`;
}

function isMobileSheetOpen() {
  const sheet = $('#mobileSheet');
  return Boolean(sheet && !sheet.hidden && !sheet.classList.contains('is-closing'));
}

function canCollapseTopBarOnScroll() {
  return Boolean(S.me && !S.setupMode && document.documentElement.dataset.topbar !== 'hidden');
}

function formatNotifCountLabel(n) {
  const cnt = Number(n || 0);
  if (cnt <= 0) return '';
  return cnt > 99 ? '99+' : String(cnt);
}

function syncTopProfileButtonUi() {
  const btn = $('#topProfileBtn');
  const dot = $('#topProfileNotifDot');
  if (!btn || !S.me) return;
  const unreadCount = Number(notifState.unreadCount || 0);
  const unreadText = formatNotifCountLabel(unreadCount);
  const collapsedUnread = topBarScrollCollapsed && unreadCount > 0;
  btn.classList.toggle('has-unread', collapsedUnread);
  if (dot) {
    dot.hidden = !collapsedUnread;
    dot.textContent = unreadText || '0';
  }
  const baseLabel = `${S.me.name} · ${AppI18n.translate('Мой профиль')}`;
  const fullLabel = topBarScrollCollapsed
    ? (unreadCount > 0
      ? `${baseLabel} · ${AppI18n.translate('Уведомления о задачах')}: ${unreadText}`
      : `${baseLabel} · ${AppI18n.translate('Быстрые настройки')}`)
    : baseLabel;
  btn.title = fullLabel;
  btn.setAttribute('aria-label', fullLabel);
  btn.setAttribute('aria-haspopup', topBarScrollCollapsed ? 'true' : 'false');
  btn.setAttribute('aria-expanded', String(Boolean(topBarScrollCollapsed && topProfilePopoverOpen)));
}

function closeTopProfilePopover({ restoreFocus = false } = {}) {
  const pop = $('#topProfilePopover');
  if (!topProfilePopoverOpen && (!pop || pop.hidden)) return;
  topProfilePopoverOpen = false;
  if (pop) pop.hidden = true;
  syncTopProfileButtonUi();
  if (restoreFocus) $('#topProfileBtn')?.focus();
}

function renderTopProfilePopover() {
  const pop = $('#topProfilePopover');
  if (!pop || !S.me) return;
  const unreadCount = Number(notifState.unreadCount || 0);
  const unreadText = formatNotifCountLabel(unreadCount);
  const dark = AppI18n.currentTheme() === 'dark';
  const themeLbl = AppI18n.translate(dark ? 'Switch to day mode' : 'Switch to night mode');
  const notifTitle = AppI18n.translate('Уведомления о задачах');
  const roleLabel = AppI18n.translate(ACCESS[S.me.access] || S.me.access);
  pop.setAttribute('aria-label', AppI18n.translate('Быстрые настройки'));
  pop.innerHTML = `
    <button type="button" class="top-pop-profile" data-act="profile">
      ${avatarHtml(S.me)}
      <span class="top-pop-meta">
        <span class="top-pop-name"><span>${esc(S.me.name)}</span>${flagHtml(S.me, { size: 12 })}</span>
        <span class="top-pop-sub">${esc(roleLabel)} · ${esc(AppI18n.translate('Мой профиль'))}</span>
      </span>
      <svg class="ui-ico top-pop-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
    </button>
    <button type="button" class="top-pop-notif-btn ${unreadCount > 0 ? 'has-unread' : ''}" data-act="notifications" title="${esc(notifTitle)}" aria-label="${esc(unreadCount > 0 ? `${notifTitle} (${unreadText})` : notifTitle)}">
      ${bellSvgMarkup()}
      <span class="top-pop-notif-lbl">${esc(notifTitle)}</span>
      ${unreadCount > 0 ? `<span class="top-pop-notif-badge">${esc(unreadText)}</span>` : ''}
    </button>
    <div class="top-pop-row">
      ${langFlagButtonsMarkup('top-pop-langs')}
      <button type="button" class="top-pop-theme" data-act="toggle-theme" title="${esc(themeLbl)}" aria-label="${esc(themeLbl)}">
        ${themeIconSvgMarkup(dark)}
      </button>
    </div>
    <div class="top-pop-apps-row" aria-label="${esc(AppI18n.translate('Скачать приложение'))}">
      <button type="button" class="top-pop-app-btn is-win" data-app-dl="windows" title="Windows" aria-label="Windows">
        ${appPlatformSvg('windows')}
      </button>
      <button type="button" class="top-pop-app-btn is-mac" data-app-dl="mac" title="macOS" aria-label="macOS">
        ${appPlatformSvg('mac')}
      </button>
      <button type="button" class="top-pop-app-btn is-linux" data-app-dl="linux" title="Linux" aria-label="Linux">
        ${appPlatformSvg('linux')}
      </button>
      <button type="button" class="top-pop-app-btn is-phone" data-app-dl="android" title="Android" aria-label="Android">
        ${appPlatformSvg('android')}
      </button>
    </div>`;
}

function toggleTopProfilePopover(force) {
  const pop = $('#topProfilePopover');
  if (!pop || !S.me || !topBarScrollCollapsed) {
    closeTopProfilePopover();
    return;
  }
  const next = typeof force === 'boolean' ? force : !topProfilePopoverOpen;
  if (!next) {
    closeTopProfilePopover();
    return;
  }
  closeQuickAppsPopover();
  renderTopProfilePopover();
  pop.hidden = false;
  topProfilePopoverOpen = true;
  syncTopProfileButtonUi();
}

function setTopBarScrollCollapsed(collapsed) {
  const next = Boolean(collapsed && canCollapseTopBarOnScroll());
  if (!next && topProfilePopoverOpen) closeTopProfilePopover();
  if (next) closeQuickAppsPopover();
  if (topBarScrollCollapsed === next) return;
  topBarScrollCollapsed = next;
  $('#preferences')?.classList.toggle('is-scroll-collapsed', next);
  syncTopProfileButtonUi();
}

function syncTopBarScrollState() {
  if (!canCollapseTopBarOnScroll()) {
    setTopBarScrollCollapsed(false);
    return;
  }
  const y = window.scrollY ?? document.documentElement.scrollTop ?? document.body.scrollTop ?? 0;
  if (!topBarScrollCollapsed && y > 42) setTopBarScrollCollapsed(true);
  else if (topBarScrollCollapsed && y <= 14) setTopBarScrollCollapsed(false);
}

function scheduleTopBarScrollSync() {
  if (topBarScrollRaf) return;
  topBarScrollRaf = requestAnimationFrame(() => {
    topBarScrollRaf = 0;
    syncTopBarScrollState();
  });
}

function triggerNotifBellRing() {
  const targets = ['#notifBellBtn', '#mobileSheetNotifBtn', topBarScrollCollapsed ? '#topProfileBtn' : null].filter(Boolean);
  for (const sel of targets) {
    const node = $(sel);
    if (!node) continue;
    node.classList.remove('is-ringing');
    void node.offsetWidth;
    node.classList.add('is-ringing');
  }
  clearTimeout(notifRingTimer);
  notifRingTimer = setTimeout(() => {
    for (const sel of ['#notifBellBtn', '#mobileSheetNotifBtn', '#topProfileBtn']) {
      $(sel)?.classList.remove('is-ringing');
    }
  }, 2200);
}

function syncNotificationControlsUi({ ring = false } = {}) {
  const unreadCount = Number(notifState.unreadCount || 0);
  const unreadText = formatNotifCountLabel(unreadCount);
  const notifLabel = AppI18n.translate('Уведомления о задачах');
  const fullAria = unreadCount > 0 ? `${notifLabel} (${unreadText})` : notifLabel;

  const bad = $('#notifBadge');
  if (bad) {
    bad.hidden = unreadCount <= 0;
    bad.textContent = unreadText || '0';
  }
  const bell = $('#notifBellBtn');
  if (bell) {
    bell.classList.toggle('has-unread', unreadCount > 0);
    bell.title = fullAria;
    bell.setAttribute('aria-label', fullAria);
  }

  syncTopProfileButtonUi();
  if (topProfilePopoverOpen) renderTopProfilePopover();
  renderMandatoryNotificationBanner();

  const sheetBell = $('#mobileSheetNotifBtn');
  if (sheetBell) {
    sheetBell.classList.toggle('has-unread', unreadCount > 0);
    sheetBell.title = fullAria;
    sheetBell.setAttribute('aria-label', fullAria);
  }
  const sheetBadge = $('#mobileSheetNotifBadge');
  if (sheetBadge) {
    sheetBadge.hidden = unreadCount <= 0;
    sheetBadge.textContent = unreadText || '0';
  }
  if (ring) triggerNotifBellRing();
}

function syncMobileSheetControlsUi() {
  const sheet = $('#mobileSheet');
  if (!isMobileSheetOpen() || !sheet) return;
  const dark = AppI18n.currentTheme() === 'dark';
  const themeLbl = AppI18n.translate(dark ? 'Switch to day mode' : 'Switch to night mode');
  const themeBtn = $('#mobileSheetThemeBtn');
  if (themeBtn) {
    themeBtn.innerHTML = themeIconSvgMarkup(dark);
    themeBtn.title = themeLbl;
    themeBtn.setAttribute('aria-label', themeLbl);
  }
  syncNotificationControlsUi();
}

function applyTopBarState(hidden, { persist = false } = {}) {
  if (hidden) document.documentElement.dataset.topbar = 'hidden';
  else delete document.documentElement.dataset.topbar;
  if ($('#topBarHideBtn')) $('#topBarHideBtn').setAttribute('aria-expanded', String(!hidden));
  if ($('#topBarShowBtn')) $('#topBarShowBtn').setAttribute('aria-expanded', String(!hidden));
  if (persist) {
    try { localStorage.setItem(TOPBAR_STORAGE_KEY, hidden ? '1' : '0'); } catch { /* ignore */ }
  }
  syncTopBarScrollState();
}
try { applyTopBarState(localStorage.getItem(TOPBAR_STORAGE_KEY) === '1'); } catch { /* ignore */ }
window.addEventListener('scroll', scheduleTopBarScrollSync, { passive: true });
document.addEventListener('pointerdown', e => {
  if (!topProfilePopoverOpen) return;
  const pop = $('#topProfilePopover');
  const btn = $('#topProfileBtn');
  if (!pop?.contains(e.target) && !btn?.contains(e.target)) closeTopProfilePopover();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && topProfilePopoverOpen) {
    e.stopPropagation();
    closeTopProfilePopover({ restoreFocus: true });
  }
  if (e.key === 'Escape' && quickAppsPopoverOpen) {
    e.stopPropagation();
    closeQuickAppsPopover({ restoreFocus: true });
  }
});

const LANG_CYCLE = ['en', 'am', 'ru'];
function selectLanguage(lang) {
  if (!lang || AppI18n.language === lang) return;
  AppI18n.setLanguage(lang);
  syncSidebarTooltips();
  labelMobileTables();
  if (S.me && !S.setupMode) savePrefs({language: lang}).catch(err => toast(err.message, true));
  renderFooters();
  if (S.me) {
    renderMe();
    render();
    if (isMobileSheetOpen()) openMobileSheet({ preserveScroll: true });
  }
  syncNotificationControlsUi();
}
function cycleLanguage() {
  const idx = LANG_CYCLE.indexOf(AppI18n.language);
  selectLanguage(LANG_CYCLE[(idx + 1) % LANG_CYCLE.length]);
}
function toggleAppTheme() {
  const next = AppI18n.currentTheme() === 'dark' ? 'light' : 'dark';
  AppI18n.setTheme(next);
  if (S.me && !S.setupMode) savePrefs({theme: next}).catch(err => toast(err.message, true));
  if (S.me && view.startsWith('settings')) render();
  if (topProfilePopoverOpen) renderTopProfilePopover();
  syncMobileSheetControlsUi();
}
$('#themeToggle').addEventListener('click', toggleAppTheme);

const isSuperAdmin = () => S.me?.access === 'super_admin';
const isAdmin = () => S.me?.access === 'super_admin' || S.me?.access === 'admin';
const isHr = () => S.me?.access === 'super_admin' || S.me?.access === 'hr';
const PERM_DEFS = [
  { key: 'dashboard', label: 'Обзор (главная)' },
  { key: 'board', label: 'Мои задачи и доска' },
  { key: 'worklogs', label: 'Учёт времени' },
  { key: 'files', label: 'Файлы и обмен' },
  { key: 'projects', label: 'Просмотр проектов' },
  { key: 'team', label: 'Команда (сотрудники)' },
  { key: 'tasks_manage', label: 'Создание задач' },
  { key: 'projects_manage', label: 'Управление проектами' },
  { key: 'storage_view', label: 'Хранилище и квоты' },
  { key: 'security_view', label: 'Безопасность и аудит' },
];
const ROLE_DEFAULT_PERMS = {
  super_admin: { dashboard: true, projects: true, board: true, worklogs: true, files: true, team: true, projects_manage: true, tasks_manage: true, storage_view: true, security_view: true },
  admin: { dashboard: true, projects: true, board: true, worklogs: true, files: true, team: true, projects_manage: true, tasks_manage: true, storage_view: true, security_view: true },
  hr: { dashboard: true, projects: true, board: true, worklogs: false, files: true, team: true, projects_manage: false, tasks_manage: false, storage_view: false, security_view: false },
  manager: { dashboard: true, projects: true, board: true, worklogs: true, files: true, team: true, projects_manage: true, tasks_manage: true, storage_view: false, security_view: false },
  employee: { dashboard: true, projects: true, board: true, worklogs: true, files: true, team: true, projects_manage: false, tasks_manage: true, storage_view: false, security_view: false },
};
const hasPerm = k => isSuperAdmin() || Boolean(S.me?.permissions?.[k]);
const canManageUsers = () => ['super_admin', 'admin', 'hr'].includes(S.me?.access);
const canManageTargetSecurity = target => Boolean(isAdmin() && (isSuperAdmin() || (target?.access !== 'super_admin' && (target?.access !== 'admin' || Number(target?.id) === Number(S.me?.id)))));
const isMgr = () => ['super_admin', 'admin', 'manager'].includes(S.me?.access) || hasPerm('projects_manage');
const canEditTask = t => isAdmin() || (S.me?.access === 'manager' && project(t.projectId)?.ownerId === S.me.id) || t.assigneeId === S.me.id || t.createdBy === S.me.id || t.managerId === S.me.id || t.directorId === S.me.id || (t.coassignees || []).includes(S.me.id);
const isParticipant = (t, uid) => t.assigneeId === uid || t.managerId === uid || t.directorId === uid || (t.coassignees || []).includes(uid);
const awaitingMyApproval = t => (
  (t.approvalStage === 'manager_review' && (t.managerId === S.me?.id || ['manager', 'admin', 'super_admin'].includes(S.me?.access)))
  || (t.approvalStage === 'director_review' && (t.directorId === S.me?.id || isAdmin()))
);
const canDeleteTask = t => isAdmin() || (S.me?.access === 'manager' && project(t.projectId)?.ownerId === S.me.id) || t.createdBy === S.me.id;
const isArchivedTask = t => Boolean(t && (t.status === 'done' || t.status === 'cancelled' || t.approvalStage === 'approved'));
const canReopenTask = t => Boolean(t && isArchivedTask(t) && (
  isAdmin()
  || S.me?.access === 'manager'
  || (project(t.projectId)?.ownerId === S.me?.id)
  || (t.managerId === S.me?.id)
));

function allowedRolesForMe() {
  if (S.me?.access === 'super_admin') return ['super_admin', 'admin', 'hr', 'manager', 'employee'];
  if (S.me?.access === 'admin') return ['hr', 'manager', 'employee'];
  if (S.me?.access === 'hr') return ['manager', 'employee'];
  return [];
}

const user = id => S.users.find(x => x.id === id);
const project = id => S.projects.find(x => x.id === id);
const isOverdue = t => {
  if (!t || !t.due || t.status === 'done' || t.status === 'cancelled' || t.approvalStage === 'approved') return false;
  if (t.deadlineState === 'overdue') return true;
  const p = parseDue(t.due);
  if (!p) return false;
  const now = nowPartsInTz();
  if (p.date < now.date) return true;
  if (p.hasTime && p.date === now.date && p.time < now.time) return true;
  return false;
};
function formatOverdueDuration(overdueDays, overdueMinutes) {
  const days = Math.floor(Number(overdueDays || 0));
  if (days >= 1) return `${days} ${AppI18n.translate('дн.')}`;
  const mins = Number(overdueMinutes || 0);
  if (mins > 0) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h > 0 && m > 0) return `${h} ${AppI18n.translate('ч')} ${m} ${AppI18n.translate('мин')}`;
    if (h > 0) return `${h} ${AppI18n.translate('ч')}`;
    return `${m} ${AppI18n.translate('мин')}`;
  }
  return '';
}
function taskDeadlineBadgesHtml(t, { compact = false } = {}) {
  if (!t || !t.due || t.status === 'done' || t.status === 'cancelled' || t.approvalStage === 'approved') return '';
  let state = t.deadlineState;
  let overdueDays = Number(t.overdueDays || 0);
  let overdueMinutes = Number(t.overdueMinutes || 0);
  if (!state || state === 'none') {
    const p = parseDue(t.due);
    const now = nowPartsInTz();
    if (p) {
      if (p.date < now.date || (p.hasTime && p.date === now.date && p.time < now.time)) {
        state = 'overdue';
        const dNow = Date.parse(`${now.date}T${now.time}:00Z`);
        const dDue = Date.parse(`${p.date}T${p.hasTime ? p.time : '23:59'}:00Z`);
        overdueMinutes = Math.max(1, Math.round((dNow - dDue) / 60_000));
        overdueDays = Math.floor(overdueMinutes / 1440);
      } else if (p.date === now.date) {
        state = 'due_today';
      } else {
        const diff = Math.round((Date.parse(`${p.date}T00:00:00Z`) - Date.parse(`${now.date}T00:00:00Z`)) / 86_400_000);
        state = diff <= 2 ? 'approaching' : 'normal';
      }
    }
  }
  const bits = [];
  if (state === 'overdue') {
    const dur = formatOverdueDuration(overdueDays, overdueMinutes);
    const lbl = AppI18n.translate('Просрочена') + (dur ? ` (${dur})` : '');
    bits.push(`<span class="badge b-bad">⚠ ${esc(lbl)}</span>`);
  } else if (state === 'due_today') {
    bits.push(`<span class="badge b-warn">⏰ ${esc(AppI18n.translate('Срок сегодня'))}</span>`);
  } else if (state === 'approaching') {
    bits.push(`<span class="badge b-soon">⏳ ${esc(AppI18n.translate('Скоро срок'))}</span>`);
  }
  if (t.managerNotified) {
    bits.push(`<span class="badge b-esc">👔 ${esc(compact ? AppI18n.translate('Руководитель') : AppI18n.translate('Руководитель уведомлён'))}</span>`);
  }
  if (t.directorNotified) {
    bits.push(`<span class="badge b-bad">🛡 ${esc(compact ? AppI18n.translate('Директор') : AppI18n.translate('Директор уведомлён'))}</span>`);
  }
  return bits.join('');
}
function progress(pid) {
  const ts = S.tasks.filter(t => t.projectId === pid);
  return ts.length ? Math.round(ts.filter(t => t.status === 'done').length / ts.length * 100) : 0;
}

const GENDER_OPTS = [
  { value: 'unspecified', label: 'Не указан' },
  { value: 'male', label: 'Мужской' },
  { value: 'female', label: 'Женский' },
];
const WELCOME_LANG_OPTS = [
  { value: '', label: 'Автоматически (AM / RU / EN)' },
  { value: 'hy', label: 'AM — Армянский' },
  { value: 'ru', label: 'RU — Русский' },
  { value: 'en', label: 'EN — Английский' },
];
const EMAIL_LANG_ITEMS = [
  { value: 'hy', code: 'AM', flagCode: 'AM', label: 'AM — Армянский' },
  { value: 'ru', code: 'RU', flagCode: 'RU', label: 'RU — Русский' },
  { value: 'en', code: 'EN', flagCode: 'GB', label: 'EN — Английский' },
];
const emailDisplayLangCode = lang => {
  const clean = String(lang || '').trim().toLowerCase();
  if (clean === 'hy' || clean === 'am') return 'AM';
  if (clean === 'ru') return 'RU';
  return 'EN';
};
const emailLangFlagCode = lang => {
  const clean = String(lang || '').trim().toLowerCase();
  if (clean === 'hy' || clean === 'am') return 'AM';
  if (clean === 'ru') return 'RU';
  return 'GB';
};
const emailLangBadgeHtml = lang => {
  if (!lang) return '';
  const code = emailDisplayLangCode(lang);
  const svg = window.SmartTechCountries?.flagSvg ? window.SmartTechCountries.flagSvg(emailLangFlagCode(lang), { size: 11 }) : '';
  return `<span class="invite-lang-badge">${svg}<span>${esc(code)}</span></span>`;
};
const normalizeInviteBadgeKey = status => {
  const s = String(status || '').trim().toLowerCase();
  if (s === 'sent') return 'sent';
  if (s === 'failed') return 'failed';
  if (s === 'pending') return 'pending';
  return 'not_sent';
};
const inviteStatusBadgeHtml = (status, errorText = '') => {
  const key = normalizeInviteBadgeKey(status);
  if (key === 'sent') return badge(AppI18n.translate('Отправлено'), 'b-ok');
  if (key === 'failed') return `<span class="badge b-bad"${errorText ? ` title="${esc(errorText)}"` : ''}>${esc(AppI18n.translate('Ошибка отправки'))}</span>`;
  if (key === 'pending') return badge(AppI18n.translate('Ожидает'), 'b-warn');
  const tip = String(status || '') === 'not_configured' ? ` title="SMTP ${esc(AppI18n.translate('не настроен'))}"` : '';
  return `<span class="badge b-mute"${tip}>${esc(AppI18n.translate('Не отправлено'))}</span>`;
};
const countryLabel = code => (code && window.SmartTechCountries?.getCountryName ? window.SmartTechCountries.getCountryName(code) : code || '');
const flagHtml = (u, { size = 14 } = {}) => {
  const code = u?.nationality ? String(u.nationality).trim().toUpperCase() : '';
  if (!code || !window.SmartTechCountries?.flagSvg) return '';
  const svg = window.SmartTechCountries.flagSvg(code, { size });
  return svg ? `<span class="emp-flag" title="${esc(countryLabel(code))}">${svg}</span>` : '';
};
const inviteBadgeHtml = u => {
  if (!u) return '';
  return inviteStatusBadgeHtml(u.inviteStatus, u.inviteError);
};
const canResendUserInvite = u => Boolean(u && u.active && String(u.accountStatus || 'active') === 'pending_activation');
const accountStatusBadgeHtml = u => {
  if (!u) return '';
  if (!u.active) return badge(AppI18n.translate('Отключён'), 'b-mute');
  if (String(u.accountStatus || 'active') === 'pending_activation') {
    return badge(AppI18n.translate('Ожидает активации'), 'b-warn');
  }
  return badge(AppI18n.translate('Активен'), 'b-ok');
};

const who = id => {
  const u = user(id);
  return u ? `<span class="who" title="${esc(u.name)}">${avatarHtml(u)}<span class="who-name" title="${esc(u.name)}">${esc(u.name)}</span>${flagHtml(u)}</span>` : '<span class="muted">—</span>';
};
const whoOrPerson = (id, fallbackName = '') => {
  const u = user(id);
  if (u) return who(id);
  return fallbackName ? `<span class="who" title="${esc(fallbackName)}">${avatarHtml(null)}<span class="who-name" title="${esc(fallbackName)}">${esc(fallbackName)}</span></span>` : '<span class="muted">—</span>';
};
const avatars = (ids = [], max = 4) => {
  if (!ids.length) return '<span class="muted">—</span>';
  const list = ids.map(user).filter(Boolean);
  return `<span class="stack" title="${esc(list.map(u => u.name + (u.nationality ? ` (${countryLabel(u.nationality)})` : '')).join(', '))}">${list.slice(0, max).map(u => avatarHtml(u)).join('')}${list.length > max ? `<span class="avatar more">+${list.length - max}</span>` : ''}</span>`;
};
const badge = (txt, cls = '') => `<span class="badge ${cls}">${esc(txt)}</span>`;
const progBar = v => `<div class="prog"><progress class="pbar" value="${Number(v)}" max="100"></progress><span>${Number(v)}%</span></div>`;
const dueCell = t => {
  if (!t?.due) return '—';
  const badges = taskDeadlineBadgesHtml(t);
  return `<span class="deadline-stack"><span>${esc(fmtDate(t.due))}</span>${badges}</span>`;
};
const deadlineCell = p => p.deadline && p.status !== 'done' && p.deadline < today() ? badge('⚠ ' + fmtDate(p.deadline), 'b-bad') : esc(fmtDate(p.deadline));

const fmtVer = raw => (window.SmartTechVersion?.format ? window.SmartTechVersion.format(raw) : String(raw ?? '').replace(/^v/i, ''));
const fmtVerTag = raw => { const d = fmtVer(raw); return d ? `v${d}` : ''; };
const INITIAL_APP_VERSION = fmtVer(document.querySelector('meta[name="app-version"]')?.content || '');
const INITIAL_APP_BUILD = document.querySelector('meta[name="app-build"]')?.content || '';
const PWA_DRAFTS_KEY = IS_MAIL_PWA ? 'smarttech-mail-pwa-drafts' : 'smarttech-pwa-drafts';
const PWA_DRAFTS_TTL_MS = 120_000;
const PWA_SENSITIVE_FIELD_RE = /pass|secret|token|mfa|totp|code|key|recovery/i;
let appVersionLabel = INITIAL_APP_VERSION;
let availablePwaRelease = null;
let swRegistration = null;
let pendingSwUpdate = null;
let swUpdateReloading = false;
let swUpdateInFlight = false;
let swLastCheckMs = 0;
let swLastToastKey = '';
let pwaComposing = false;
const dirtyPwaFields = new Set();
let swHadController = Boolean('serviceWorker' in navigator && navigator.serviceWorker.controller);

const isWebPushSupported = () => Boolean(
  'serviceWorker' in navigator
  && 'PushManager' in window
  && typeof Notification !== 'undefined'
  && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')
);
const webPushState = {
  supported: isWebPushSupported(),
  vapidEnabled: false,
  subscribed: false,
  count: 0,
  syncing: false,
  lastError: '',
};

function isTrackableDraftField(el) {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.hasAttribute('data-pref') || el.hasAttribute('data-no-draft')) return false;
  if (el.id === 'helpSearch' || el.closest('#maintenanceOverlay')) return false;
  if (el.isContentEditable) return true;
  if (el.disabled || el.readOnly) return false;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName === 'INPUT') {
    const t = String(el.type || 'text').toLowerCase();
    return !['search', 'checkbox', 'radio', 'button', 'submit', 'reset', 'hidden'].includes(t);
  }
  return false;
}

function fieldHasDraftValue(el) {
  if (!el || !el.isConnected) return false;
  if (el.isContentEditable) return Boolean(String(el.textContent || '').trim());
  if (el.type === 'file') return Boolean(el.files && el.files.length > 0);
  return Boolean(String(el.value || '').trim());
}

function pruneDirtyPwaFields() {
  for (const el of [...dirtyPwaFields]) {
    if (!fieldHasDraftValue(el)) dirtyPwaFields.delete(el);
  }
}

function clearDirtyFieldsInside(root) {
  if (!root) return;
  for (const el of [...dirtyPwaFields]) {
    if (!el.isConnected || root.contains(el)) dirtyPwaFields.delete(el);
  }
}

function hasUnsavedPwaWork() {
  pruneDirtyPwaFields();
  if (pwaComposing) return true;
  if (document.querySelector('dialog[open]:not(#maintenanceOverlay)')) return true;
  return dirtyPwaFields.size > 0;
}

function savePwaDrafts() {
  pruneDirtyPwaFields();
  if (!dirtyPwaFields.size) return;
  const entries = [];
  for (const el of dirtyPwaFields) {
    if (el.type === 'password' || el.type === 'file') continue;
    const id = el.id || '';
    const name = el.getAttribute('name') || '';
    if ((!id && !name) || PWA_SENSITIVE_FIELD_RE.test(`${id} ${name}`)) continue;
    const value = el.isContentEditable ? String(el.textContent || '') : String(el.value || '');
    if (!value.trim() || value.length > 20_000) continue;
    entries.push({ id, name, contentEditable: el.isContentEditable, value });
  }
  if (!entries.length) return;
  try {
    sessionStorage.setItem(PWA_DRAFTS_KEY, JSON.stringify({ hash: location.hash || '', ts: Date.now(), entries }));
  } catch { /* ignore storage quota errors */ }
}

function restorePwaDrafts() {
  let payload = null;
  try {
    const raw = sessionStorage.getItem(PWA_DRAFTS_KEY);
    if (!raw) return;
    payload = JSON.parse(raw);
    if (!payload || Date.now() - Number(payload.ts || 0) > PWA_DRAFTS_TTL_MS) {
      sessionStorage.removeItem(PWA_DRAFTS_KEY);
      return;
    }
    if ((payload.hash || '') !== (location.hash || '')) return;
  } catch {
    return;
  }
  let restored = 0;
  for (const item of payload.entries || []) {
    const el = item.id
      ? document.getElementById(item.id)
      : (item.name ? document.querySelector(`[name="${CSS.escape(item.name)}"]`) : null);
    if (!el || !isTrackableDraftField(el) || el.type === 'password' || el.type === 'file') continue;
    if (fieldHasDraftValue(el)) continue;
    if (item.contentEditable && el.isContentEditable) el.textContent = item.value;
    else if ('value' in el) el.value = item.value;
    dirtyPwaFields.add(el);
    restored++;
  }
  if (restored > 0) {
    try { sessionStorage.removeItem(PWA_DRAFTS_KEY); } catch { /* ignore */ }
  }
}
window.SmartTechDrafts = { saveAll: savePwaDrafts, restoreAll: restorePwaDrafts };

document.addEventListener('compositionstart', () => { pwaComposing = true; });
document.addEventListener('compositionend', () => { pwaComposing = false; tryApplyPendingPwaUpdate(); });
document.addEventListener('input', event => {
  const target = event.target;
  if (!isTrackableDraftField(target)) return;
  if (fieldHasDraftValue(target)) dirtyPwaFields.add(target);
  else {
    dirtyPwaFields.delete(target);
    if (pendingSwUpdate) tryApplyPendingPwaUpdate();
  }
});
document.addEventListener('submit', event => {
  clearDirtyFieldsInside(event.target);
  if (pendingSwUpdate) setTimeout(tryApplyPendingPwaUpdate, 400);
}, true);
document.addEventListener('reset', event => {
  clearDirtyFieldsInside(event.target);
  if (pendingSwUpdate) setTimeout(tryApplyPendingPwaUpdate, 150);
}, true);
document.addEventListener('close', event => {
  if (event.target instanceof HTMLDialogElement && event.target.id !== 'maintenanceOverlay') {
    clearDirtyFieldsInside(event.target);
    if (pendingSwUpdate) setTimeout(tryApplyPendingPwaUpdate, 100);
  }
}, true);
window.addEventListener('hashchange', () => {
  pruneDirtyPwaFields();
  if (pendingSwUpdate) setTimeout(tryApplyPendingPwaUpdate, 150);
  setTimeout(restorePwaDrafts, 250);
});

async function performPwaReload(nextBuild, { force = false } = {}) {
  if (swUpdateReloading || window.SmartTechMaintenance?.active) return false;
  const targetKey = String(nextBuild || '');
  const maint = window.SmartTechMaintenance;
  if (targetKey && maint?.canAutoReload && !maint.canAutoReload(targetKey, { force })) return false;
  if (swUpdateInFlight) return false;
  swUpdateInFlight = true;
  try {
    if (maint?.verifyReleaseReady) {
      const expectedBuild = targetKey && !targetKey.includes('.') ? targetKey : '';
      const healthy = await maint.verifyReleaseReady(expectedBuild).catch(() => null);
      if (!healthy) return false;
    }
    swUpdateReloading = true;
    savePwaDrafts();
    if (maint?.freshPage) {
      const launched = await maint.freshPage(targetKey, { force });
      if (!launched) swUpdateReloading = false;
      return launched;
    }
    const url = new URL(location.href);
    url.searchParams.set('_app', targetKey || String(Date.now()));
    location.replace(url.href);
    return true;
  } catch {
    swUpdateReloading = false;
    return false;
  } finally {
    swUpdateInFlight = false;
  }
}

function isReleaseNewer(nextBuild, nextVersion) {
  const cleanBuild = nextBuild && nextBuild !== '__APP_BUILD__' ? String(nextBuild) : '';
  const cleanVer = nextVersion && nextVersion !== '__APP_VERSION__' ? fmtVer(nextVersion) : '';
  const buildChanged = Boolean(cleanBuild && INITIAL_APP_BUILD && cleanBuild !== INITIAL_APP_BUILD);
  const versionChanged = Boolean(cleanVer && INITIAL_APP_VERSION && cleanVer !== INITIAL_APP_VERSION);
  const legacyUpgrade = Boolean(!INITIAL_APP_BUILD && !INITIAL_APP_VERSION && (cleanBuild || cleanVer));
  return { changed: buildChanged || versionChanged || legacyUpgrade, build: cleanBuild, version: cleanVer, key: cleanBuild || cleanVer };
}

function renderPwaClientUpdateBanner() {
  const banner = $('#pwaClientUpdateBanner');
  if (!banner) return;
  if (!availablePwaRelease) {
    banner.hidden = true;
    banner.innerHTML = '';
    return;
  }
  const nextVer = fmtVerTag(availablePwaRelease.version);
  const curVer = fmtVerTag(appVersionLabel);
  const verHint = nextVer && nextVer !== curVer ? ` (${curVer ? `${curVer} → ` : ''}${nextVer})` : (nextVer ? ` (${nextVer})` : '');
  banner.innerHTML = `
    <div>
      <b>${esc(AppI18n.translate('Доступна новая версия приложения'))}${esc(verHint)}</b>
      <span class="sub">· ${esc(AppI18n.translate('Обновите, чтобы загрузить последние исправления.'))}</span>
    </div>
    <div class="hdr-actions">
      <button type="button" class="btn sm primary" id="btnApplyPwaClientUpdate">${esc(AppI18n.translate('Обновить приложение'))}</button>
    </div>`;
  banner.hidden = false;
  const applyBtn = $('#btnApplyPwaClientUpdate');
  if (applyBtn) {
    applyBtn.onclick = () => {
      applyBtn.disabled = true;
      window.SmartTechPwaUpdate?.applyNow?.().catch(() => { applyBtn.disabled = false; });
    };
  }
}

function schedulePwaReload(nextBuild, nextVersion, { force = false } = {}) {
  if (swUpdateReloading || window.SmartTechMaintenance?.active) return false;
  const diff = isReleaseNewer(nextBuild, nextVersion);
  if (!diff.changed) return false;
  availablePwaRelease = { build: diff.build, version: diff.version || appVersionLabel };
  renderPwaClientUpdateBanner();
  if (!force && window.SmartTechMaintenance?.canAutoReload && !window.SmartTechMaintenance.canAutoReload(diff.key)) {
    return false;
  }
  if (!force && hasUnsavedPwaWork()) {
    pendingSwUpdate = { build: diff.build, version: diff.version, key: diff.key };
    if (swLastToastKey !== diff.key) {
      swLastToastKey = diff.key;
      toast('Доступна новая версия — приложение обновится после закрытия окна');
    }
    return true;
  }
  pendingSwUpdate = null;
  performPwaReload(diff.key, { force }).catch(() => {});
  return true;
}

function tryApplyPendingPwaUpdate() {
  if (!pendingSwUpdate || swUpdateReloading || window.SmartTechMaintenance?.active) return;
  if (hasUnsavedPwaWork()) return;
  const target = pendingSwUpdate;
  pendingSwUpdate = null;
  performPwaReload(target.key).catch(() => {});
}

window.SmartTechPwaUpdate = {
  notifyAvailable({ build = '', version = '' } = {}) {
    return schedulePwaReload(build, version);
  },
  applyNow() {
    const target = pendingSwUpdate || availablePwaRelease;
    if (!target) return checkPwaSwUpdate({ force: true });
    return performPwaReload(target.build || target.version, { force: true });
  },
  hasPending: () => Boolean(pendingSwUpdate || availablePwaRelease),
};

async function checkPwaSwUpdate({ force = false, forceCheck = false, forceReload = false } = {}) {
  const bypassThrottle = Boolean(force || forceCheck);
  const bypassDeferral = Boolean(force || forceReload);
  const now = Date.now();
  if (!bypassThrottle && now - swLastCheckMs < 15_000) return Boolean(availablePwaRelease);
  swLastCheckMs = now;
  try {
    if (swRegistration) {
      await swRegistration.update();
      if (swRegistration.waiting && (bypassDeferral || !hasUnsavedPwaWork())) {
        swRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
      }
    }
  } catch { /* ignore transient offline errors */ }
  const health = await loadAppVersion(true, { forceReload: bypassDeferral });
  renderFooters();
  if (bypassDeferral && availablePwaRelease && !swUpdateReloading) {
    await performPwaReload(availablePwaRelease.build || availablePwaRelease.version, { force: true });
  }
  if (bypassThrottle) window.SmartTechMaintenance?.check?.();
  return Boolean(availablePwaRelease || (health && isReleaseNewer(health.revision, health.version).changed));
}

async function handleNotificationNavigation(data) {
  if (!data || typeof data !== 'object') return;
  const nid = Number(data.notificationId || 0);
  const taskId = Number(data.taskId || 0);
  const projectId = Number(data.projectId || 0);
  const discussionId = Number(data.discussionId || 0);
  const fallbackRoute = (typeof data.url === 'string' && /^\/mail#(mail(?:\/[a-z0-9/_-]+)?)$/i.test(data.url))
    ? data.url.slice(6)
    : (typeof data.url === 'string' && /^\/#[a-z0-9/_-]+$/i.test(data.url)
      ? data.url.slice(2)
      : (IS_MAIL_PWA ? 'mail' : 'board'));

  if (!S.me || S.setupMode) {
    const targetRoute = taskId
      ? `task/${taskId}`
      : (projectId && discussionId ? `project/${projectId}/discussions/${discussionId}` : (projectId ? `project/${projectId}` : fallbackRoute));
    view = targetRoute;
    startViewPending = false;
    try { history.replaceState(null, '', location.pathname + location.search + '#' + targetRoute); } catch { /* ignore */ }
    return;
  }

  if (nid > 0) {
    await api('POST', '/api/notifications/read', { id: nid }).catch(() => {});
    syncNotifications({ notify: false }).catch(() => {});
  }
  if ($('#dlg')?.open) $('#dlg').close();

  if (taskId > 0) {
    if (!S.tasks.some(x => x.id === taskId)) {
      await refresh().catch(() => {});
    }
    if (S.tasks.some(x => x.id === taskId)) {
      editTask(taskId);
      if (data.type === 'task_mention' || data.type === 'task_comment') {
        requestAnimationFrame(() => $('#cList')?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }));
      }
      return;
    }
    if (projectId > 0) { go(`project/${projectId}`); return; }
    go('board');
    return;
  }
  if (projectId > 0 && discussionId > 0) {
    if (!project(projectId)) await refresh().catch(() => {});
    go(`project/${projectId}/discussions/${discussionId}`);
    return;
  }
  if (projectId > 0) {
    if (!project(projectId)) await refresh().catch(() => {});
    go(`project/${projectId}`);
    return;
  }
  go(fallbackRoute);
}

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.addEventListener('message', event => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    // Older service workers may still broadcast to every same-origin tab during an update.
    if (event.source?.scriptURL && new URL(event.source.scriptURL).pathname !== (IS_MAIL_PWA ? '/mail-sw.js' : '/sw.js')) return;
    if (msg.type === 'smarttech:sw-waiting' || msg.type === 'smarttech:sw-activated' || msg.type === 'smarttech:sw-version') {
      if (!INITIAL_APP_VERSION && msg.version && msg.version !== '__APP_VERSION__') {
        appVersionLabel = fmtVer(msg.version);
        renderFooters();
      }
      if (msg.type === 'smarttech:sw-waiting' || msg.type === 'smarttech:sw-activated' || isReleaseNewer(msg.build, msg.version).changed) {
        schedulePwaReload(msg.build, msg.version);
      }
      return;
    }
    if (msg.type === 'smarttech:bg-sync' || msg.type === 'smarttech:periodic-sync') {
      checkPwaSwUpdate().catch(() => {});
      if (S.me && !S.setupMode && !hasBlockingUiInteraction()) {
        syncNotifications({ notify: false }).catch(() => {});
      }
      return;
    }
    if (msg.type === 'smarttech:push-received') {
      const nid = Number(msg.notificationId || 0);
      if (nid > 0) shownPopupNotifIds.add(nid);
      if (nid > lastSeenNotifId) {
        lastSeenNotifId = nid;
        if (S.me?.id) localStorage.setItem(lastNotifKey(), String(nid));
      }
      if (S.me && !S.setupMode) syncNotifications({ notify: false, ringOnNew: true }).catch(() => {});
      return;
    }
    if (msg.type === 'smarttech:push-resubscribed') {
      if (S.me && !S.setupMode && msg.subscription?.endpoint && msg.subscription?.keys) {
        api('POST', '/api/push/subscribe', {
          endpoint: msg.subscription.endpoint,
          keys: msg.subscription.keys,
          appVersion: appVersionLabel || undefined,
        }).then(r => {
          webPushState.subscribed = true;
          webPushState.count = Number(r?.count || 1);
          updateQuickActionIcons();
        }).catch(() => {});
      }
      return;
    }
    if (msg.type === 'smarttech:open-notification') {
      handleNotificationNavigation(msg).catch(() => {});
    }
  });

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (swHadController) {
      navigator.serviceWorker.controller?.postMessage({ type: 'GET_VERSION' });
    }
    swHadController = true;
  });

  navigator.serviceWorker.register(IS_MAIL_PWA ? '/mail-sw.js' : '/sw.js', { scope: IS_MAIL_PWA ? '/mail' : '/', updateViaCache: 'none' }).then(reg => {
    swRegistration = reg;
    const handleWaiting = worker => {
      if (!worker) return;
      if (!hasUnsavedPwaWork()) {
        try { worker.postMessage({ type: 'SKIP_WAITING' }); } catch { /* ignore */ }
      } else {
        loadAppVersion(true).catch(() => {});
      }
    };
    if (reg.waiting) handleWaiting(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          handleWaiting(installing);
        }
      });
    });
    reg.update().catch(() => {});
    if ('periodicSync' in reg && navigator.permissions?.query) {
      navigator.permissions.query({ name: 'periodic-background-sync' }).then(st => {
        if (st.state === 'granted') {
          reg.periodicSync.register('smarttech-version-sync', { minInterval: 12 * 3600_000 }).catch(() => {});
        }
      }).catch(() => {});
    }
  }).catch(() => {});
}

let deferredPwaInstallPrompt = null;
const PWA_INSTALL_DISMISSED_KEY = IS_MAIL_PWA ? 'smarttech-mail-pwa-install-dismissed' : 'smarttech-pwa-install-dismissed';
function canInstallPwa() {
  return Boolean(!isStandalonePwa() && (deferredPwaInstallPrompt || isIosSafariPwaCandidate()));
}
// A second launch can reuse an already open window, even when it is in Settings.
if (IS_MAIL_PWA && window.launchQueue?.setConsumer) {
  window.launchQueue.setConsumer(({ targetURL }) => {
    if (!targetURL || hasUnsavedPwaWork()) return;
    const target = new URL(targetURL, location.href);
    if (target.origin !== location.origin || target.pathname !== '/mail') return;
    const compose = target.searchParams.get('compose') === '1';
    if (compose) history.replaceState(null, '', '/mail?compose=1' + location.hash);
    if (S.me && (view !== 'mail' || compose)) go('mail');
  });
}
function consumeAutoComposeQuery() {
  try {
    const qs = new URLSearchParams(location.search);
    if (qs.get('compose') !== '1') return false;
    qs.delete('compose');
    const clean = qs.toString();
    history.replaceState(null, '', location.pathname + (clean ? '?' + clean : '') + location.hash);
    return true;
  } catch {
    return false;
  }
}
function isStandalonePwa() {
  try {
    return Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator?.standalone === true);
  } catch {
    return false;
  }
}
function isIosSafariPwaCandidate() {
  try {
    const ua = navigator.userAgent || '';
    const isIos = /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isSafari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
    return Boolean(isIos && isSafari && !isStandalonePwa());
  } catch {
    return false;
  }
}
async function triggerPwaInstallFlow() {
  const promptEv = deferredPwaInstallPrompt;
  if (promptEv) {
    try {
      await promptEv.prompt();
      const choice = await promptEv.userChoice;
      if (choice?.outcome === 'accepted') {
        try { localStorage.removeItem(PWA_INSTALL_DISMISSED_KEY); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    deferredPwaInstallPrompt = null;
    renderPwaInstallUi();
    if (typeof view === 'string' && view === 'settings' && String(location.hash || '').startsWith('#settings/notifications')) {
      renderSettings('notifications').catch(() => {});
    }
    return;
  }
  if (isIosSafariPwaCandidate()) {
    toast('В Safari нажмите «Поделиться» → «На экран „Домой“»');
    return;
  }
  toast('Можно установить через меню браузера «Установить приложение»');
}
let quickAppsPopoverOpen = false;
let quickAppsCatalog = null;
let quickAppsCatalogLoadedAt = 0;

function closeQuickAppsPopover({ restoreFocus = false } = {}) {
  const pop = $('#quickAppsPopover');
  const btn = $('#quickInstallPwaBtn');
  if (!quickAppsPopoverOpen && (!pop || pop.hidden)) return;
  quickAppsPopoverOpen = false;
  if (pop) pop.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
  if (restoreFocus) btn?.focus();
}

function appPlatformSvg(kind) {
  if (kind === 'windows') {
    return '<svg class="top-apps-svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 4.6 11 3.5v7.8H3V4.6zm9-1.2L21 2v9.3h-9V3.4zM3 12.7h8v7.8l-8-1.1v-6.7zm9 0h9V22l-9-1.3v-8z"/></svg>';
  }
  if (kind === 'mac') {
    return '<svg class="top-apps-svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.4 12.6c0-2.1 1.7-3.2 1.8-3.3-1-1.4-2.5-1.6-3-1.7-1.3-.1-2.5.8-3.1.8s-1.6-.8-2.7-.7c-1.4 0-2.7.8-3.4 2-1.5 2.5-.4 6.2 1 8.2.7 1 1.5 2.1 2.6 2 1 0 1.4-.7 2.7-.7 1.3 0 1.6.7 2.7.7 1.1 0 1.8-1 2.5-2 .8-1.1 1.1-2.2 1.1-2.3-.1-.1-2.2-.9-2.2-3zm-2-6.5c.6-.7 1-1.7.9-2.6-.9 0-1.9.6-2.5 1.3-.5.6-1 1.6-.9 2.5 1 .1 2-.5 2.5-1.2z"/></svg>';
  }
  if (kind === 'linux') {
    return '<svg class="top-apps-svg" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2.4c-2.5 0-4.1 1.9-4.1 4.6 0 1.3.2 2.4-.7 3.6-1.3 1.7-2.2 3.3-2.2 5.1 0 1.7.7 2.9 1.6 3.5l-.6 1.6h4.2l-.3-1.1c.7.2 1.4.3 2.1.3s1.4-.1 2.1-.3l-.3 1.1H18l-.6-1.6c.9-.6 1.6-1.8 1.6-3.5 0-1.8-.9-3.4-2.2-5.1-.9-1.2-.7-2.3-.7-3.6 0-2.7-1.6-4.6-4.1-4.6z"/><circle cx="10.4" cy="6.4" r=".8" fill="var(--panel)"/><circle cx="13.6" cy="6.4" r=".8" fill="var(--panel)"/><path d="M10.1 8c.6.6 3.2.6 3.8 0-.5.9-1.1 1.4-1.9 1.4S10.6 8.9 10.1 8z" fill="#f59e0b"/><ellipse cx="12" cy="14.5" rx="3.3" ry="3.8" fill="var(--panel)" opacity=".92"/></svg>';
  }
  if (kind === 'android') {
    return '<svg class="top-apps-svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7.6 8.2 6.3 5.9a.5.5 0 0 1 .9-.5l1.3 2.3a7.1 7.1 0 0 1 7 0l1.3-2.3a.5.5 0 0 1 .9.5l-1.3 2.3A6 6 0 0 1 19 13.4H5a6 6 0 0 1 2.6-5.2zm2.2 2.4a.8.8 0 1 0 0-1.6.8.8 0 0 0 0 1.6zm4.4 0a.8.8 0 1 0 0-1.6.8.8 0 0 0 0 1.6zM6.5 14.6h11V19a1.8 1.8 0 0 1-1.8 1.8H15v1.9a1 1 0 0 1-2 0v-1.9h-2v1.9a1 1 0 0 1-2 0v-1.9h-.7A1.8 1.8 0 0 1 6.5 19v-4.4z"/></svg>';
  }
  return '<svg class="top-apps-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="14" rx="2.4"/><path d="M8 21h8"/><path d="M12 18v3"/><path d="M12 8v5"/><path d="m9.5 11.5 2.5 2.5 2.5-2.5"/></svg>';
}

function renderQuickAppsPopover() {
  const pop = $('#quickAppsPopover');
  if (!pop || !S.me || NATIVE_APP_KIND) return;

  pop.setAttribute('aria-label', AppI18n.translate('Скачать приложение'));
  pop.innerHTML = `
    <div class="top-apps-os-row" role="group" aria-label="${esc(AppI18n.translate('Скачать приложение'))}">
      <button type="button" class="top-apps-os-btn is-win" data-app-dl="windows" title="Windows" aria-label="Windows">
        ${appPlatformSvg('windows')}
      </button>
      <button type="button" class="top-apps-os-btn is-mac" data-app-dl="mac" title="macOS" aria-label="macOS">
        ${appPlatformSvg('mac')}
      </button>
      <button type="button" class="top-apps-os-btn is-linux" data-app-dl="linux" title="Linux" aria-label="Linux">
        ${appPlatformSvg('linux')}
      </button>
      <button type="button" class="top-apps-os-btn is-phone" data-app-dl="android" title="Android" aria-label="Android">
        ${appPlatformSvg('android')}
      </button>
    </div>`;
}

async function ensureQuickAppsCatalog() {
  if (quickAppsCatalog && (Date.now() - quickAppsCatalogLoadedAt) < 5 * 60_000) return quickAppsCatalog;
  try {
    quickAppsCatalog = await api('GET', '/api/apps/downloads');
    quickAppsCatalogLoadedAt = Date.now();
    if (quickAppsPopoverOpen) renderQuickAppsPopover();
  } catch { /* keep defaults */ }
  return quickAppsCatalog;
}

function triggerFileBrowserDownload(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  if (filename) a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function handleQuickAppDownloadAction(kind) {
  closeQuickAppsPopover();
  closeTopProfilePopover();
  if (kind === 'pwa') {
    await triggerPwaInstallFlow();
    return;
  }
  if (kind === 'mail-pwa') {
    window.location.href = '/mail';
    return;
  }
  const cat = await ensureQuickAppsCatalog();
  if (kind === 'windows') {
    const win = cat?.windows;
    if (win && win.available === false) {
      toast(AppI18n.translate('Установщик Windows пока не загружен'), true);
      return;
    }
    toast(AppI18n.translate('Скачивание Bebest PM для Windows…'));
    triggerFileBrowserDownload(
      win?.downloadUrl || '/api/apps/windows/download',
      win?.filename || 'BebestPM-win.msi'
    );
    return;
  }
  if (kind === 'mac') {
    const mac = cat?.mac;
    if (mac && mac.available === false) {
      toast(AppI18n.translate('Установщик macOS пока не загружен'), true);
      return;
    }
    toast(AppI18n.translate('Скачивание Bebest PM для macOS…'));
    triggerFileBrowserDownload(
      mac?.downloadUrl || '/api/apps/mac/download',
      mac?.filename || 'BebestPM-mac.dmg'
    );
    return;
  }
  if (kind === 'linux') {
    const lin = cat?.linux;
    if (lin && lin.available === false) {
      toast(AppI18n.translate('Установщик Linux пока не загружен'), true);
      return;
    }
    toast(AppI18n.translate('Скачивание Bebest PM для Linux…'));
    triggerFileBrowserDownload(
      lin?.downloadUrl || '/api/apps/linux/download',
      lin?.filename || 'BebestPM-linux.deb'
    );
    return;
  }
  if (kind === 'android') {
    const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
    if (isIos) {
      await triggerPwaInstallFlow();
      return;
    }
    const andr = cat?.android;
    if (andr && andr.available === false) {
      toast(AppI18n.translate('APK-файл пока не загружен'), true);
      return;
    }
    toast(AppI18n.translate('Скачивание Bebest PM для Android…'));
    triggerFileBrowserDownload(andr?.downloadUrl || '/api/apps/android/download', andr?.filename || 'BebestPM.apk');
  }
}

function toggleQuickAppsPopover(force) {
  const pop = $('#quickAppsPopover');
  const btn = $('#quickInstallPwaBtn');
  if (!pop || !S.me || NATIVE_APP_KIND) {
    closeQuickAppsPopover();
    return;
  }
  const next = typeof force === 'boolean' ? force : !quickAppsPopoverOpen;
  if (!next) {
    closeQuickAppsPopover();
    return;
  }
  closeTopProfilePopover();
  renderQuickAppsPopover();
  pop.hidden = false;
  quickAppsPopoverOpen = true;
  if (btn) btn.setAttribute('aria-expanded', 'true');
  ensureQuickAppsCatalog();
}

function renderPwaInstallUi() {
  if (NATIVE_APP_KIND) {
    const topBtn = $('#quickInstallPwaBtn');
    if (topBtn) topBtn.hidden = true;
    closeQuickAppsPopover();
    const banner = $('#pwaInstallBanner');
    if (banner) {
      banner.hidden = true;
      banner.innerHTML = '';
    }
    return;
  }
  const standalone = isStandalonePwa();
  const isMailPwaMode = document.documentElement.dataset.appMode === 'mail-pwa';
  const signedIn = Boolean(S.me && !S.setupMode);
  const canPrompt = Boolean(!standalone && (deferredPwaInstallPrompt || isIosSafariPwaCandidate()));
  const topBtn = $('#quickInstallPwaBtn');
  if (topBtn) topBtn.hidden = isMailPwaMode ? !canPrompt : !signedIn;
  if (topBtn?.hidden) closeQuickAppsPopover();
  const banner = $('#pwaInstallBanner');
  if (!banner) return;
  let dismissed = false;
  try { dismissed = localStorage.getItem(PWA_INSTALL_DISMISSED_KEY) === '1'; } catch { /* ignore */ }
  if (!canPrompt || dismissed || !S.me || S.setupMode) {
    banner.hidden = true;
    banner.innerHTML = '';
    return;
  }
  const iosMode = !deferredPwaInstallPrompt && isIosSafariPwaCandidate();
  banner.innerHTML = `
    <div>
      <b>${esc(AppI18n.translate(IS_MAIL_PWA ? 'Установить приложение Mail Bebest' : 'Установить приложение Smart Tech PM'))}</b>
      <span class="sub">· ${esc(AppI18n.translate(iosMode ? 'В Safari нажмите «Поделиться» → «На экран „Домой“»' : (IS_MAIL_PWA ? 'Отдельная PWA-почта с быстрым входом во входящие и уведомлениями.' : 'Быстрый запуск с рабочего стола или экрана телефона и мгновенные уведомления.')))}</span>
    </div>
    <div class="hdr-actions">
      ${iosMode ? '' : `<button type="button" class="btn sm primary" id="btnBannerInstallPwa">${esc(AppI18n.translate('Установить'))}</button>`}
      <button type="button" class="btn sm" id="btnBannerDismissPwa">${esc(AppI18n.translate('Позже'))}</button>
    </div>`;
  banner.hidden = false;
  const instBtn = $('#btnBannerInstallPwa');
  if (instBtn) instBtn.onclick = () => triggerPwaInstallFlow();
  const dismBtn = $('#btnBannerDismissPwa');
  if (dismBtn) {
    dismBtn.onclick = () => {
      try { localStorage.setItem(PWA_INSTALL_DISMISSED_KEY, '1'); } catch { /* ignore */ }
      banner.hidden = true;
    };
  }
}
$('#quickInstallPwaBtn')?.addEventListener('click', e => {
  e.stopPropagation();
  toggleQuickAppsPopover();
});
document.addEventListener('pointerdown', e => {
  if (!quickAppsPopoverOpen) return;
  const pop = $('#quickAppsPopover');
  const btn = $('#quickInstallPwaBtn');
  if (!pop?.contains(e.target) && !btn?.contains(e.target)) closeQuickAppsPopover();
});
document.addEventListener('click', e => {
  const appBtn = e.target.closest('[data-app-dl]');
  if (!appBtn) return;
  e.preventDefault();
  handleQuickAppDownloadAction(appBtn.dataset.appDl);
});
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  deferredPwaInstallPrompt = event;
  renderPwaInstallUi();
  if (typeof view === 'string' && view === 'settings' && String(location.hash || '').startsWith('#settings/notifications')) {
    renderSettings('notifications').catch(() => {});
  }
});
window.addEventListener('appinstalled', () => {
  deferredPwaInstallPrompt = null;
  try { localStorage.removeItem(PWA_INSTALL_DISMISSED_KEY); } catch { /* ignore */ }
  renderPwaInstallUi();
  toast(IS_MAIL_PWA ? 'Приложение Mail Bebest установлено' : 'Приложение Smart Tech PM установлено');
  if (typeof view === 'string' && view === 'settings' && String(location.hash || '').startsWith('#settings/notifications')) {
    renderSettings('notifications').catch(() => {});
  }
});

let notifState = { notifications: [], unreadCount: 0, preferences: { enabled: true, notifyAssigned: true, notifyUpdated: true, notifyMail: true } };
// Per user: notification ids are global, so a shared key mixed users of one browser.
let lastSeenNotifId = 0;
let notifSessionInitialized = false;
let lastNotifSyncMs = 0;
let lastWebmailBgSyncMs = 0;
let prefsSessionApplied = false; // workspace defaults and start page: once per sign-in
let startViewPending = !location.hash.slice(1); // no deep link: open the user's start page
let prefsWriteSeq = 0;
let renderedBase = ''; // section currently drawn in #view
const lastNotifKey = () => `smarttech-last-notif-id-${S.me?.id || 0}`;
let lastOfferCheckMs = 0;
let dismissedUpdateKey = localStorage.getItem('smarttech-dismissed-update') || '';

const isNotifActivated = () => Boolean(
  S.me?.id
  && localStorage.getItem(`smarttech-notif-activated-${S.me.id}`) === '1'
  && notifState.preferences?.enabled
  && notifState.preferences?.notifyMail !== false
  && (typeof Notification === 'undefined' || Notification.permission === 'granted')
  && (!webPushState.supported || webPushState.subscribed || Number(notifState.pushSubscriptionsCount || 0) > 0)
);

function renderMandatoryNotificationBanner() {
  const banner = $('#notifForceBanner');
  if (!banner) return;
  const activeSession = Boolean(S.me && !S.setupMode && !S.me.mustChangePassword);
  const enforced = activeSession && S.me.forceNotifications === true;
  if (!enforced) {
    banner.hidden = true;
    banner.innerHTML = '';
    return;
  }
  const enabled = notifState.preferences?.enabled !== false;
  const notifyMail = notifState.preferences?.notifyMail !== false;
  const perm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
  const needsPerm = perm === 'default' || perm === 'denied';
  const needsPrefs = !enabled || !notifyMail;
  if (!needsPerm && !needsPrefs) {
    banner.hidden = true;
    banner.innerHTML = '';
    return;
  }
  const tr = s => AppI18n.translate(s);
  if (perm === 'denied') {
    banner.className = 'alert-banner alert-bad update-offer-banner notif-force-banner';
    banner.innerHTML = `
      <div class="notif-force-text">
        <b><span aria-hidden="true">🚫 </span>${esc(tr('Системные уведомления заблокированы в браузере'))}</b>
        <span class="sub"><span aria-hidden="true"> · </span>${esc(tr('Включите их в настройках сайта, чтобы получать уведомления о новых письмах и задачах.'))}</span>
      </div>
      <div class="hdr-actions">
        <button type="button" class="btn sm" id="btnForceUnblockGuide"><span aria-hidden="true">🔧 </span>${esc(tr('Как включить'))}</button>
        <button type="button" class="btn sm primary" id="btnForceEnableNotifs"><span aria-hidden="true">↻ </span>${esc(tr('Проверить'))}</button>
      </div>`;
    banner.hidden = false;
    $('#btnForceUnblockGuide')?.addEventListener('click', () => openNotificationUnblockGuide());
    $('#btnForceEnableNotifs')?.addEventListener('click', () => activateTaskNotifications({ fromPrompt: true }).catch(err => toast(err.message, true)));
    return;
  }

  banner.className = 'alert-banner alert-warn update-offer-banner notif-force-banner';
  banner.innerHTML = `
    <div class="notif-force-text">
      <b><span aria-hidden="true">🔔 </span>${esc(tr('Требуется включить уведомления'))}</b>
      <span class="sub"><span aria-hidden="true"> · </span>${esc(tr('Включите уведомления на компьютере и в приложении, чтобы сразу видеть новые письма и задачи.'))}</span>
    </div>
    <div class="hdr-actions">
      <button type="button" class="btn sm primary" id="btnForceEnableNotifs"><span aria-hidden="true">🔔 </span>${esc(tr('Включить уведомления'))}</button>
    </div>`;
  banner.hidden = false;
  $('#btnForceEnableNotifs')?.addEventListener('click', () => activateTaskNotifications({ fromPrompt: true }).catch(err => toast(err.message, true)));
}

function openNotificationUnblockGuide() {
  const dlg = $('#dlg');
  const f = $('#dlgForm');
  if (!dlg || !f) return;
  const tr = s => AppI18n.translate(s);
  clearDlgGuards(dlg);
  f.innerHTML = `
    <h2>🔔 ${esc(tr('Как разрешить уведомления в браузере'))}</h2>
    <p class="sub">${esc(tr('Для работы уведомлений о входящих письмах и задачах необходимо разрешить уведомления для этого сайта:'))}</p>
    <ol class="notif-guide-steps">
      <li>${esc(tr('Нажмите на значок замка (🔒) или настроек слева от адресной строки браузера.'))}</li>
      <li>${esc(tr('Найдите пункт «Уведомления» и переключите его в положение «Разрешить».'))}</li>
      <li>${esc(tr('Нажмите кнопку «Проверить и включить» ниже.'))}</li>
    </ol>
    <div class="actions mt-12">
      <button type="button" class="btn" id="btnGuideClose">${esc(tr('Закрыть'))}</button>
      <button type="button" class="btn primary" id="btnGuideRecheck">↻ ${esc(tr('Проверить и включить'))}</button>
    </div>`;
  $('#btnGuideClose').onclick = () => dlg.close();
  $('#btnGuideRecheck').onclick = async () => {
    try {
      await activateTaskNotifications({ fromPrompt: true });
      if (typeof Notification === 'undefined' || Notification.permission === 'granted') dlg.close();
    } catch (err) { toast(err.message, true); }
  };
  window.SmartTechDialog?.ensureCloseButton(dlg);
  dlg.showModal();
}

function updateQuickActionIcons() {
  const activeSession = Boolean(S.me && !S.setupMode);
  const nfDone = isNotifActivated();
  if ($('#quickNotifBtn')) $('#quickNotifBtn').hidden = !activeSession || nfDone;
  if ($('#notifBellBtn')) $('#notifBellBtn').hidden = !activeSession;
  if ($('#topBarBrand')) $('#topBarBrand').hidden = !S.me;
  if ($('#topProfileBtn')) $('#topProfileBtn').hidden = !activeSession;
  if ($('#mobileDock')) $('#mobileDock').hidden = !S.me;
  if (!S.me) closeMobileSheet();
  if (!activeSession) { closeTopProfilePopover(); closeQuickAppsPopover(); }
  syncTopBarScrollState();
  renderPwaInstallUi();
  renderPwaClientUpdateBanner();
  renderMandatoryNotificationBanner();
}

function syncOnlineStatus() {
  const banner = $('#offlineBanner');
  if (banner) banner.hidden = navigator.onLine !== false;
  if (navigator.onLine === false && swRegistration && 'sync' in swRegistration) {
    swRegistration.sync.register('smarttech-reconnect-sync').catch(() => {});
  }
}
window.addEventListener('offline', syncOnlineStatus);
window.addEventListener('online', () => {
  syncOnlineStatus();
  checkPwaSwUpdate().catch(() => {});
  if (S.me && !hasBlockingUiInteraction()) refresh({ background: true }).catch(() => {});
});
syncOnlineStatus();

/* ---------- Вход / выход / сброс пароля ---------- */
function showLogin() {
  window.SmartTechSupport?.close();
  closeEmpActionMenu();
  window.SmartTechIntegrations?.stopAllTimers({ resetState: true });
  window.SmartTechWebmail?.clearState?.();
  window.SmartTechProof?.configure(null);
  window.SmartTechWorkspace?.snow?.useAccount(null);
  window.SmartTechSystemAdmin?.stopPolling?.();
  window.SmartTechPresence?.stop?.();
  window.SmartTechWorkspace?.clearSessionCache?.();
  projectMembersCache.clear();
  memberNames.clear();
  mentionUsersCache.clear();
  Object.assign(boardFilter, { project: '', assignee: '', approval: '', q: '', viewMode: 'kanban', calMonth: '', smartFilter: 'all' });
  Object.assign(projFilter, { status: '', priority: '', q: '' });
  Object.assign(archiveFilter, { q: '', employeeId: '', projectId: '', department: '', dateFrom: '', dateTo: '', page: 1 });
  Object.assign(fileFilter, { folderId: '', status: 'active', q: '' });
  storageFilter.q = '';
  const openTwDlg = document.getElementById('taskWsDlg');
  if (openTwDlg) { try { openTwDlg.close(); } catch { openTwDlg.remove(); } }
  const openIemDlg = document.getElementById('inviteEmailDlg');
  if (openIemDlg?.open) { try { openIemDlg.close(); } catch { /* ignore */ } }
  renderRevision++;
  renderedBase = '';
  sessionEpoch++;
  if (S.me) startViewPending = true;
  prefsSessionApplied = false;
  S.me = null;
  notifState = { notifications: [], unreadCount: 0, preferences: { enabled: true, notifyAssigned: true, notifyUpdated: true, notifyMail: true } };
  webPushState.subscribed = false;
  webPushState.count = 0;
  lastSeenNotifId = 0;
  notifSessionInitialized = false;
  lastNotifSyncMs = 0;
  lastWebmailBgSyncMs = 0;
  lastUnreadCount = null;
  shownPopupNotifIds.clear();
  renderMandatoryNotificationBanner();
  closeTopProfilePopover();
  setTopBarScrollCollapsed(false);
  csrfToken = '';
  pendingChallengeId = null;
  $('#mfaStep').hidden = true;
  if ($('#mfaStepLabel')) $('#mfaStepLabel').textContent = 'Код 2FA (TOTP или резервный код)';
  $('#loginForm [name=mfaCode]').value = '';
  const pwInput = $('#loginPassword');
  if (pwInput) pwInput.type = 'password';
  $('#mfaEnroll')?.remove();
  const bootstrapNeeded = Boolean(setupStatus?.setupMode && !setupStatus?.hasUsers);
  const recoverAvailable = Boolean(setupStatus?.setupMode && setupStatus?.hasUsers);
  $('#loginForm').hidden = bootstrapNeeded;
  if ($('#activateAccountForm')) $('#activateAccountForm').hidden = true;
  if ($('#setupBootstrapForm')) $('#setupBootstrapForm').hidden = !bootstrapNeeded;
  if ($('#setupRecoverForm')) $('#setupRecoverForm').hidden = true;
  if ($('#openSetupRecoverBtn')) $('#openSetupRecoverBtn').hidden = !recoverAvailable;
  if ($('#recoverEmailInput') && setupStatus?.defaults?.adminEmail) {
    $('#recoverEmailInput').value = setupStatus.defaults.adminEmail;
  }
  if ($('#setupBanner')) {
    if (setupStatus?.setupMode && setupStatus?.hasUsers && $('#setupBanner')) {
      const pending = [...(setupStatus.placeholderKeys || []), ...(setupStatus.missingKeys || []), ...(setupStatus.invalidKeys || [])];
      $('#setupBanner').innerHTML = `<b>Setup Mode:</b> конфигурация системы требует настройки (${esc(pending.join(', ') || 'отсутствует')}). Войдите с учётной записью Super Admin (или нажмите «Сброс доступа Super Admin по коду настройки» ниже).`;
      $('#setupBanner').hidden = false;
    } else if ($('#setupBanner')) {
      $('#setupBanner').hidden = true;
    }
  }
  $('#app').hidden = true; $('#login').hidden = false;
  if ($('#updateOfferBanner')) $('#updateOfferBanner').hidden = true;
  updateQuickActionIcons();
  if ($('#dlg').open) $('#dlg').close();
  if (!bootstrapNeeded) $('#loginForm [name=email]').focus();
}

$('#togglePwBtn')?.addEventListener('click', () => {
  const pwInput = $('#loginPassword');
  if (!pwInput) return;
  const show = pwInput.type === 'password';
  pwInput.type = show ? 'text' : 'password';
  $('#togglePwBtn').setAttribute('aria-pressed', String(show));
});

// The browser owns consent and storage. Never include an OTP or recovery code.
function offerLoginPassword(result, email, password) {
  if (!result?.ok || result.mfaSetupRequired || result.user?.mustChangePassword) return;
  try {
    if (!window.isSecureContext || !window.PasswordCredential || !navigator.credentials?.store) return;
    const credential = new PasswordCredential({ id: email.trim(), password });
    navigator.credentials.store(credential).catch(() => {});
  } catch { /* A disabled or unavailable password manager must not block login. */ }
}

$('#loginForm').addEventListener('input', e => {
  // An edited account or password needs a new challenge before it can be saved.
  if (pendingChallengeId && ['email', 'password'].includes(e.target.name)) {
    pendingChallengeId = null;
    $('#mfaStep').hidden = true;
    $('#loginForm [name=mfaCode]').value = '';
  }
});

$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector('button[type=submit]');
  if (btn.disabled) return;
  $('#loginError').textContent = ''; btn.disabled = true;
  const email = f.email.value, password = f.password.value;
  f.password.type = 'password';
  $('#togglePwBtn')?.setAttribute('aria-pressed', 'false');
  try {
    let res;
    if (pendingChallengeId) {
      const code = f.mfaCode.value.trim();
      const body = code.length === 6 && /^\d+$/.test(code)
        ? {challengeId: pendingChallengeId, code}
        : {challengeId: pendingChallengeId, recoveryCode: code};
      body.staySignedIn = f.staySignedIn.checked;
      res = await api('POST', '/api/auth/mfa/verify', body);
      pendingChallengeId = null;
      f.mfaCode.value = '';
      $('#mfaStep').hidden = true;
    } else {
      res = await api('POST', '/api/login', {email, password, clientType: 'web', staySignedIn: f.staySignedIn.checked});
      if (res.mfaRequired) {
        if (f.email.value !== email || f.password.value !== password) return;
        pendingChallengeId = res.challengeId;
        if ($('#mfaStepLabel')) {
          $('#mfaStepLabel').textContent = res.setupMfaRecovery
            ? 'Код 2FA (или одноразовый Setup Token при восстановлении)'
            : 'Код 2FA (TOTP или резервный код)';
        }
        $('#mfaStep').hidden = false;
        f.mfaCode.focus();
        toast('Введите код подтверждения');
        return;
      }
    }
    f.hidden = true;
    f.password.value = '';
    f.staySignedIn.checked = false;
    offerLoginPassword(res, email, password);
    if (res.mfaSetupRequired && !setupStatus?.setupMode) return showMfaEnrollment();
    await refresh();
  } catch (err) {
    if (!$('#mfaEnroll')) f.hidden = false;
    $('#loginError').textContent = err.message;
  } finally { btn.disabled = false; }
});

$('#openSetupRecoverBtn')?.addEventListener('click', () => {
  $('#loginForm').hidden = true;
  if ($('#setupRecoverForm')) $('#setupRecoverForm').hidden = false;
  if ($('#setupRecoverError')) $('#setupRecoverError').textContent = '';
  $('#setupRecoverForm [name=setupToken]')?.focus();
});

$('#backToLoginBtn')?.addEventListener('click', () => {
  if ($('#setupRecoverForm')) $('#setupRecoverForm').hidden = true;
  $('#loginForm').hidden = false;
  $('#loginForm [name=email]')?.focus();
});

$('#setupRecoverForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector('button[type=submit]');
  $('#setupRecoverError').textContent = ''; btn.disabled = true;
  try {
    await api('POST', '/api/setup/recover-access', {
      setupToken: f.setupToken.value,
      email: f.email.value,
      newPassword: f.newPassword.value,
    });
    f.newPassword.value = '';
    setupStatus = await api('GET', '/api/setup/status').catch(() => setupStatus);
    view = 'setup';
    await refresh();
  } catch (err) { $('#setupRecoverError').textContent = err.message; }
  finally { btn.disabled = false; }
});

$('#setupBootstrapForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector('button[type=submit]');
  $('#setupBootError').textContent = ''; btn.disabled = true;
  try {
    await api('POST', '/api/setup/bootstrap', {
      setupToken: f.setupToken.value,
      name: f.name.value,
      email: f.email.value,
      password: f.password.value,
    });
    f.password.value = '';
    setupStatus = await api('GET', '/api/setup/status').catch(() => setupStatus);
    view = 'setup';
    await refresh();
  } catch (err) { $('#setupBootError').textContent = err.message; }
  finally { btn.disabled = false; }
});

/* ---------- 2FA: настройка / замена ---------- */
// Шаг 1 требует текущий пароль (и текущий код, если 2FA уже включена). Старая 2FA действует до подтверждения новой.
function renderMfaSetup(box, {replacing = false, onDone} = {}) {
  box.innerHTML = `<div class="hdr-actions mt-12">
      <input type="password" id="mfaSetPw" placeholder="Текущий пароль" autocomplete="current-password">
      ${replacing ? '<input id="mfaSetCode" placeholder="Текущий код 2FA" autocomplete="one-time-code">' : ''}
      <button type="button" class="btn sm primary" id="btnMfaSetGo">${replacing ? 'Создать новый ключ' : 'Продолжить'}</button>
    </div>`;
  $('#btnMfaSetGo').onclick = async () => {
    try {
      const body = {currentPassword: $('#mfaSetPw').value};
      if (replacing) body.code = $('#mfaSetCode').value.trim();
      const s = await api('POST', '/api/auth/mfa/setup', body);
      const qrMarkup = window.SmartTechQR?.renderSvg ? window.SmartTechQR.renderSvg(s.otpauthUri, 'QR-код 2FA') : '';
      box.innerHTML = `<div class="code-box">Добавьте ключ в приложение-аутентификатор (Google Authenticator, Microsoft Authenticator, Aegis…).
          ${qrMarkup ? `<div class="mfa-qr-wrap">${qrMarkup}</div>` : ''}
          <div>Ключ вручную: <code>${esc(s.secret)}</code></div>
          <details class="mt-4"><summary class="sub">otpauth URI</summary><code>${esc(s.otpauthUri)}</code></details>
          <div class="sub mt-4">Действителен до: ${esc(fmtDateTime(s.expiresAt))}</div></div>
        <div class="hdr-actions"><input id="mfaConfirmCode" placeholder="6-значный код из приложения" autocomplete="one-time-code">
          <button type="button" class="btn sm primary" id="btnMfaConfirm">Подтвердить</button></div>`;
      $('#btnMfaConfirm').onclick = async () => {
        try {
          const res = await api('POST', '/api/auth/mfa/confirm', {code: $('#mfaConfirmCode').value.trim()});
          if (S.me) S.me.mfaEnabled = true;
          box.innerHTML = `<div class="code-box">2FA ${replacing ? 'заменена' : 'включена'}. Сохраните резервные коды в надёжном месте — они показываются один раз:<br>${esc(res.recoveryCodes.join('  '))}</div>`;
          onDone?.(res);
        } catch (err) { toast(err.message, true); }
      };
    } catch (err) { toast(err.message, true); }
  };
}

// Привилегированная учётная запись без 2FA получает только ограниченную сессию: доступна лишь настройка 2FA.
async function showMfaEnrollment() {
  if ($('#mfaEnroll')) return;
  S.me = null;
  if ($('#dlg').open) $('#dlg').close();
  $('#app').hidden = true; $('#login').hidden = false;
  $('#loginForm').hidden = true;
  const card = document.createElement('div');
  card.id = 'mfaEnroll';
  card.className = 'login-card';
  card.innerHTML = `<h2>Требуется двухфакторная аутентификация</h2>
    <p class="sub">Для вашей роли 2FA обязательна. Пока она не настроена, доступ к данным закрыт. Сессия ограничена 15 минутами.</p>
    <div id="mfaEnrollBox"></div>
    <div class="hdr-actions mt-12" id="mfaEnrollNext" hidden><button type="button" class="btn primary" id="btnEnrollContinue">Перейти в систему</button></div>
    <div class="login-links"><button type="button" class="link" id="btnEnrollLogout">Выйти</button></div>`;
  $('#login').appendChild(card);
  try {
    const me = await api('GET', '/api/auth/me');
    if (me.csrfToken) csrfToken = me.csrfToken;
    if (!me.mfaSetupRequired) { card.remove(); $('#loginForm').hidden = false; return refresh(); }
    renderMfaSetup($('#mfaEnrollBox'), {
      replacing: Boolean(me.mfaEnabled),
      onDone: () => { $('#mfaEnrollNext').hidden = false; },
    });
  } catch (err) { $('#mfaEnrollBox').textContent = err.message; }
  $('#btnEnrollContinue').onclick = async () => { card.remove(); $('#loginForm').hidden = false; await refresh(); };
  $('#btnEnrollLogout').onclick = async () => { try { await api('POST', '/api/logout'); } catch { /* ignore */ } showLogin(); };
}

/* ---------- Восстановление пароля ---------- */
$('#openForgotBtn').onclick = async () => {
  let emailDelivery = false;
  try { emailDelivery = (await api('GET', '/api/auth/password-reset/status')).emailDelivery; } catch { /* ignore */ }
  if (!emailDelivery) {
    toast('Восстановление пароля по email не настроено. Обратитесь к администратору или HR.', true);
    return;
  }
  openForm({
    title: 'Восстановление пароля',
    fields: [{name:'email', label:'Email учётной записи', type:'email', required:true, full:true, autocomplete:'username'}],
    onSave: async d => {
      const r = await api('POST', '/api/auth/password-reset/request', {email: d.email});
      toast(r.message || 'Если адрес зарегистрирован, письмо отправлено');
    },
  });
};

function openResetForm(token = '') {
  openForm({
    title: 'Установка нового пароля',
    values: {token},
    fields: [
      {name:'token', label:'Одноразовый код сброса из письма', required:true, full:true},
      {name:'newPassword', label:'Новый пароль', type:'password', required:true, full:true, autocomplete:'new-password',
        hint:'Минимум 10 символов и 3 категории (заглавные, строчные, цифры, спецсимволы).'},
      {name:'repeat', label:'Повторите новый пароль', type:'password', required:true, full:true, autocomplete:'new-password'},
    ],
    onSave: async d => {
      if (d.newPassword !== d.repeat) throw new Error('Пароли не совпадают');
      await api('POST', '/api/auth/password-reset/confirm', {token: d.token.trim(), newPassword: d.newPassword});
      toast('Пароль изменён. Все прежние сессии завершены — войдите с новым паролем');
    },
  });
}
$('#openResetBtn').onclick = () => openResetForm();

// Ссылка из письма: /#reset-token=… — токен сразу убирается из адресной строки и истории.
function takeResetTokenFromUrl() {
  const m = /^#reset-token=([^&]+)/.exec(location.hash);
  if (!m) return '';
  history.replaceState(null, '', location.pathname + location.search);
  try { return decodeURIComponent(m[1]); } catch { return ''; }
}
const resetTokenFromUrl = takeResetTokenFromUrl();
if (resetTokenFromUrl) view = 'dashboard';

// Ссылка активации аккаунта: /#activate=… — токен сразу убирается из адресной строки и истории.
function takeActivationTokenFromUrl() {
  const hashMatch = /^#activate(?:-token)?=([^&]+)/.exec(location.hash);
  if (hashMatch) {
    history.replaceState(null, '', location.pathname + location.search);
    try { return decodeURIComponent(hashMatch[1]); } catch { return ''; }
  }
  const qs = new URLSearchParams(location.search);
  const queryTok = qs.get('activate') || qs.get('token');
  if (queryTok && (location.pathname === '/activate' || qs.has('activate'))) {
    qs.delete('activate');
    const cleanSearch = qs.toString() ? `?${qs.toString()}` : '';
    history.replaceState(null, '', '/' + cleanSearch);
    return queryTok;
  }
  return '';
}
const activationTokenFromUrl = takeActivationTokenFromUrl();
if (activationTokenFromUrl) view = 'dashboard';

let activeActivationToken = '';

function wireActivatePasswordToggles() {
  [
    ['#toggleActivatePwBtn', '#activatePasswordInp'],
    ['#toggleActivateConfirmBtn', '#activateConfirmInp'],
  ].forEach(([btnSel, inpSel]) => {
    const btn = $(btnSel);
    if (!btn || btn.dataset.wired) return;
    btn.dataset.wired = '1';
    btn.addEventListener('click', () => {
      const inp = $(inpSel);
      if (!inp) return;
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(show));
    });
  });
}

async function openActivationScreen(rawToken) {
  const form = $('#activateAccountForm');
  if (!form) return;
  wireActivatePasswordToggles();
  activeActivationToken = String(rawToken || '').trim();
  if ($('#dlg')?.open) $('#dlg').close();
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#loginForm').hidden = true;
  if ($('#setupBootstrapForm')) $('#setupBootstrapForm').hidden = true;
  if ($('#setupRecoverForm')) $('#setupRecoverForm').hidden = true;
  form.hidden = false;

  const infoBox = $('#activateAccountInfo');
  const errBox = $('#activateAccountError');
  const submitBtn = $('#activateSubmitBtn');
  const pwInp = $('#activatePasswordInp');
  const confInp = $('#activateConfirmInp');
  const tr = s => AppI18n.translate(s);

  if (errBox) errBox.textContent = '';
  if (pwInp) { pwInp.value = ''; pwInp.type = 'password'; pwInp.disabled = true; }
  if (confInp) { confInp.value = ''; confInp.type = 'password'; confInp.disabled = true; }
  if (submitBtn) submitBtn.disabled = true;
  if (infoBox) {
    infoBox.className = 'alert-banner alert-ok';
    infoBox.textContent = tr('Проверка ссылки активации…');
  }

  try {
    const res = await api('POST', '/api/auth/activate/inspect', { token: activeActivationToken });
    if (infoBox) {
      infoBox.className = 'alert-banner alert-ok';
      infoBox.innerHTML = `${esc(tr('Активация учётной записи для'))} <b>${esc(res.name || '')}</b> (${esc(res.email || '')})`;
    }
    if (pwInp) pwInp.disabled = false;
    if (confInp) confInp.disabled = false;
    if (submitBtn) submitBtn.disabled = false;
    pwInp?.focus();
  } catch (err) {
    if (infoBox) {
      infoBox.className = 'alert-banner alert-bad';
      infoBox.textContent = AppI18n.translate(err.message || 'Ссылка активации недействительна или истекла');
    }
  }
}

$('#backToLoginFromActivateBtn')?.addEventListener('click', () => {
  activeActivationToken = '';
  if ($('#activateAccountForm')) $('#activateAccountForm').hidden = true;
  showLogin();
});

$('#activateAccountForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const tr = s => AppI18n.translate(s);
  const errBox = $('#activateAccountError');
  const submitBtn = $('#activateSubmitBtn');
  const pw = $('#activatePasswordInp')?.value || '';
  const confirmPw = $('#activateConfirmInp')?.value || '';
  if (errBox) errBox.textContent = '';
  if (!activeActivationToken) {
    if (errBox) errBox.textContent = tr('Ссылка активации недействительна или истекла');
    return;
  }
  if (pw !== confirmPw) {
    if (errBox) errBox.textContent = tr('Пароли не совпадают');
    return;
  }
  if (submitBtn) submitBtn.disabled = true;
  try {
    const res = await api('POST', '/api/auth/activate', {
      token: activeActivationToken,
      password: pw,
      confirmPassword: confirmPw,
    });
    activeActivationToken = '';
    if ($('#activatePasswordInp')) $('#activatePasswordInp').value = '';
    if ($('#activateConfirmInp')) $('#activateConfirmInp').value = '';
    if ($('#activateAccountForm')) $('#activateAccountForm').hidden = true;
    showLogin();
    const loginEmail = $('#loginForm [name=email]');
    if (loginEmail && res?.email) loginEmail.value = res.email;
    $('#loginPassword')?.focus();
    toast('Учётная запись активирована! Теперь войдите с новым паролем.');
  } catch (err) {
    if (errBox) errBox.textContent = tr(err.message);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

const BACKGROUND_PRESERVE_DOM_VIEWS = new Set([
  'chat', 'mail', 'users', 'worktime', 'team', 'system', 'setup', 'problems', 'support', 'security', 'mcp', 'storage', 'settings',
]);
function hasBlockingUiInteraction() {
  if (document.querySelector('dialog[open]')) return true;
  if ($('#empActionMenu')) return true;
  if (topProfilePopoverOpen || isMobileSheetOpen()) return true;
  const ae = document.activeElement;
  if (ae && (['INPUT', 'TEXTAREA', 'SELECT'].includes(ae.tagName) || ae.isContentEditable)) return true;
  if (document.querySelector('#view details[open]')) return true;
  return false;
}

async function refresh({ background = false } = {}) {
  const hadMail = canOpenView('mail');
  const previousOwner = S.me?.id;
  const assignedBefore = Boolean(S.me?.webmail?.enabled && S.me.webmail.configured);
  const prevPrefs = S.me?.preferences, seqAtStart = prefsWriteSeq;
  const nextState = await api('GET', '/api/state');
  for (const key of Object.keys(S)) delete S[key];
  Object.assign(S, nextState);
  if (!Array.isArray(S.workLogs)) S.workLogs = [];
  if (S.me?.csrfToken) csrfToken = S.me.csrfToken;
  if (S.me?.id) lastSeenNotifId = Math.max(lastSeenNotifId, Number(localStorage.getItem(lastNotifKey()) || 0));
  $('#login').hidden = true; $('#app').hidden = false;
  await syncPreferencesOnLoad(prevPrefs, seqAtStart);
  renderMe();
  const inSetup = Boolean(S.setupMode);
  updateQuickActionIcons();
  if (!inSetup) {
    window.SmartTechPresence?.start?.();
    syncNotifications({ notify: lastSeenNotifId > 0 }).then(() => {
      if (S.me && !S.setupMode && notifState.preferences?.enabled && webPushState.supported && Notification.permission === 'granted') {
        syncWebPushSubscription({ prompt: false }).catch(() => {});
      }
    }).catch(() => {});
    if (canOpenView('chat')) {
      window.SmartTechIntegrations?.syncUnreadSummary?.().catch(() => {});
    }
    if (isSuperAdmin() && Date.now() - lastOfferCheckMs > 5 * 60_000) {
      lastOfferCheckMs = Date.now();
      checkUpdateOffer().catch(() => {});
    }
  } else {
    if ($('#updateOfferBanner')) $('#updateOfferBanner').hidden = true;
    updateQuickActionIcons();
  }
  const curBase = String(view || '').split('/')[0];
  const skipBackgroundRender = background && (hasBlockingUiInteraction() || BACKGROUND_PRESERVE_DOM_VIEWS.has(curBase));
  const hasMail = canOpenView('mail');
  // /mail itself stays accessible when the last assignment is removed.
  const assignedNow = Boolean(S.me?.webmail?.enabled && S.me.webmail.configured);
  const mailboxChanged = assignedBefore !== assignedNow || previousOwner !== S.me?.id;
  if (mailboxChanged || (hadMail && !hasMail)) window.SmartTechWebmail?.clearState?.();
  if (!skipBackgroundRender || (curBase === 'mail' && (!hasMail || mailboxChanged))) render();
  else if (curBase === 'mail' && assignedNow && !hasBlockingUiInteraction()) {
    await window.SmartTechWebmail?.refreshActiveMailbox?.();
  }
  else if (hadMail !== hasMail) {
    const mailCard = $('#webmailPersonalSettingsMount');
    if (mailCard) window.SmartTechWebmail?.mountPersonalSettingsCard?.(mailCard, { S, esc, tr: s => AppI18n.translate(s), go });
    syncNavigation();
    renderMobileNavigation();
  }
  if (!inSetup && S.me.mustChangePassword) {
    changePassword(true);
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function arrayBuffersEqual(a, b) {
  if (!a || !b) return false;
  const va = a instanceof Uint8Array ? a : new Uint8Array(a);
  const vb = b instanceof Uint8Array ? b : new Uint8Array(b);
  if (va.byteLength !== vb.byteLength) return false;
  for (let i = 0; i < va.byteLength; i++) {
    if (va[i] !== vb[i]) return false;
  }
  return true;
}

async function syncWebPushSubscription({ prompt = false } = {}) {
  if (!S.me || S.setupMode) return { ok: false, reason: 'unauthenticated' };
  webPushState.supported = isWebPushSupported();
  if (!webPushState.supported) {
    webPushState.subscribed = false;
    return { ok: false, reason: 'unsupported' };
  }
  if (webPushState.syncing) return { ok: webPushState.subscribed, reason: 'busy' };
  webPushState.syncing = true;
  webPushState.lastError = '';
  try {
    if (prompt && Notification.permission === 'default') {
      await Notification.requestPermission().catch(() => 'default');
    }
    if (Notification.permission !== 'granted') {
      webPushState.subscribed = false;
      return { ok: false, reason: Notification.permission === 'denied' ? 'denied' : 'default' };
    }
    const vapid = await api('GET', '/api/push/vapid-public-key');
    webPushState.vapidEnabled = Boolean(vapid?.enabled && vapid?.publicKey);
    if (!webPushState.vapidEnabled) {
      webPushState.subscribed = false;
      return { ok: false, reason: 'vapid_disabled' };
    }
    const reg = swRegistration || await navigator.serviceWorker.ready;
    if (!reg?.pushManager) {
      webPushState.subscribed = false;
      return { ok: false, reason: 'unsupported' };
    }
    const expectedKey = urlBase64ToUint8Array(vapid.publicKey);
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options?.applicationServerKey && !arrayBuffersEqual(sub.options.applicationServerKey, expectedKey)) {
      await sub.unsubscribe().catch(() => {});
      sub = null;
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: expectedKey,
      });
    }
    const subJson = sub.toJSON();
    if (!subJson?.endpoint || !subJson?.keys?.p256dh || !subJson?.keys?.auth) {
      throw new Error('Браузер не вернул ключи Web Push подписки');
    }
    const saved = await api('POST', '/api/push/subscribe', {
      endpoint: subJson.endpoint,
      keys: subJson.keys,
      appVersion: appVersionLabel || undefined,
    });
    webPushState.subscribed = true;
    webPushState.count = Number(saved?.count || 1);
    updateQuickActionIcons();
    return { ok: true, count: webPushState.count };
  } catch (err) {
    webPushState.lastError = err?.message || 'Push subscription failed';
    return { ok: false, reason: 'error', error: webPushState.lastError };
  } finally {
    webPushState.syncing = false;
  }
}

async function unsubscribeWebPush({ all = false } = {}) {
  let sub = null;
  try {
    const reg = swRegistration || await navigator.serviceWorker?.getRegistration?.();
    sub = await reg?.pushManager?.getSubscription?.();
  } catch { /* ignore */ }
  const endpoint = sub?.endpoint || '';
  if (S.me && !S.setupMode && (endpoint || all)) {
    await api('POST', '/api/push/unsubscribe', all ? { all: true } : { endpoint }).catch(() => {});
  }
  if (sub) await sub.unsubscribe().catch(() => {});
  webPushState.subscribed = false;
  if (all) webPushState.count = 0;
  updateQuickActionIcons();
}

async function showBrowserNotification(title, body, opts = {}) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const tag = opts.tag || undefined;
  const notifData = {
    url: opts.url || '/#board',
    type: opts.type || '',
    taskId: opts.taskId ?? null,
    projectId: opts.projectId ?? null,
    discussionId: opts.discussionId ?? null,
    notificationId: opts.notificationId ?? null,
  };
  try {
    const reg = swRegistration || await navigator.serviceWorker?.getRegistration?.();
    if (reg?.showNotification) {
      await reg.showNotification(title, {
        body: body || '',
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag,
        renotify: false,
        data: notifData,
      });
      return;
    }
  } catch { /* fallback below */ }
  try {
    const n = new Notification(title, { body: body || '', icon: '/icon-192.png', tag });
    n.onclick = () => { window.focus(); handleNotificationNavigation(notifData).catch(() => {}); };
  } catch { /* ignore */ }
}

async function activateTaskNotifications({ fromPrompt = false } = {}) {
  if (!S.me) return { ok: false };
  const permBefore = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
    await Notification.requestPermission().catch(() => {});
  }
  const res = await api('PUT', '/api/notifications/preferences', {
    enabled: true,
    notifyAssigned: true,
    notifyUpdated: true,
    notifyMail: true,
    mobilePlatform: 'web',
  });
  notifState.preferences = res.preferences;
  localStorage.setItem(`smarttech-notif-activated-${S.me.id}`, '1');
  const pushRes = await syncWebPushSubscription({ prompt: false });
  updateQuickActionIcons();
  if (typeof view === 'string' && view === 'settings' && String(location.hash || '').startsWith('#settings/notifications')) {
    renderSettings('notifications').catch(() => {});
  }
  const permNow = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
  if (typeof Notification !== 'undefined' && permNow !== 'granted') {
    toast('Браузер запретил системные уведомления: разрешите их в настройках сайта. Пока уведомления видны только в приложении.', true);
    if (fromPrompt && permBefore === 'denied') openNotificationUnblockGuide();
    return { ok: false, permission: permNow, preferences: res.preferences, pushRes };
  }
  if (permNow === 'granted' && (fromPrompt || permBefore !== 'granted')) {
    showBrowserNotification(AppI18n.translate('Уведомления включены'), AppI18n.translate('Новые письма и задачи будут приходить мгновенно.'), {
      tag: `smarttech-notif-enabled-${S.me.id}`,
      url: canOpenView('mail') ? '/#mail' : '/#board',
    }).catch(() => {});
  }
  if (pushRes.ok) {
    toast('Push-уведомления на устройстве включены');
  } else {
    toast('Уведомления о задачах и почте включены');
  }
  return { ok: true, permission: permNow, preferences: res.preferences, pushRes };
}

$('#quickNotifBtn')?.addEventListener('click', async () => {
  try { await activateTaskNotifications({ fromPrompt: true }); }
  catch (err) { toast(err.message, true); }
});

async function sendDeferredNotification(url, payload = {}, fallbackMsg = 'Не удалось доставить уведомление') {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await api('POST', url, payload);
    } catch (err) {
      if (attempt === 0) {
        await new Promise(r => setTimeout(r, 800));
        continue;
      }
      toast(`${AppI18n.translate(fallbackMsg)}: ${err.message}`, true);
      return { ok: false, error: err.message };
    }
  }
}

async function syncNotifications({ notify = false, ringOnNew = false } = {}) {
  if (!S.me || S.setupMode) return;
  const epoch = sessionEpoch;
  lastNotifSyncMs = Date.now();
  const isInitialBaseline = !notifSessionInitialized;
  notifSessionInitialized = true;
  try {
    const res = await api('GET', '/api/notifications?limit=30');
    if (epoch !== sessionEpoch || !S.me) return;
    notifState = res;
    if (typeof res.pushSubscriptionsCount === 'number') {
      webPushState.count = res.pushSubscriptionsCount;
    }
    const storedLastId = S.me?.id ? Number(localStorage.getItem(lastNotifKey()) || 0) : 0;
    const prevLastSeen = Math.max(lastSeenNotifId, storedLastId);
    const unreadCount = Number(res.unreadCount || 0);
    const unreadIncreased = lastUnreadCount !== null && unreadCount > lastUnreadCount;
    lastUnreadCount = unreadCount;

    const list = res.notifications || [];
    const maxId = list.reduce((mx, n) => Math.max(mx, Number(n.id || 0)), 0);
    if (maxId > prevLastSeen) {
      lastSeenNotifId = maxId;
      localStorage.setItem(lastNotifKey(), String(maxId));
    }

    let freshArrival = false;
    const canPopup = notify && res.preferences?.enabled && (prevLastSeen > 0 || !isInitialBaseline);
    if (canPopup) {
      const fresh = list.find(n => !n.readAt && Number(n.id) > prevLastSeen && !shownPopupNotifIds.has(Number(n.id)));
      if (fresh) {
        freshArrival = true;
        shownPopupNotifIds.add(Number(fresh.id));
        toast(fresh.title);
        if (!webPushState.subscribed && webPushState.supported && Notification.permission === 'granted') {
          await syncWebPushSubscription({ prompt: false });
        }
        const shouldDesktopNotify = !webPushState.subscribed || !webPushState.vapidEnabled || document.visibilityState === 'visible';
        if (shouldDesktopNotify) {
          const targetUrl = fresh.targetUrl
            || (fresh.type === 'mail_received' || fresh.type === 'mail_received_batch' ? '/#mail'
              : (fresh.taskId ? `/#task/${fresh.taskId}`
                : (fresh.projectId && fresh.discussionId ? `/#project/${fresh.projectId}/discussions/${fresh.discussionId}`
                  : (fresh.projectId ? `/#project/${fresh.projectId}` : '/#board'))));
          showBrowserNotification(AppI18n.translate(fresh.title), fresh.body, {
            tag: `smarttech-notif-${fresh.id}`,
            type: fresh.type || '',
            url: targetUrl,
            taskId: fresh.taskId ?? null,
            projectId: fresh.projectId ?? null,
            discussionId: fresh.discussionId ?? null,
            notificationId: fresh.id,
          });
        }
        if ((fresh.type === 'mail_received' || fresh.type === 'mail_received_batch') && String(view || '').split('/')[0] === 'mail') {
          window.SmartTechWebmail?.refreshActiveMailbox?.();
        }
      }
    }
    syncNotificationControlsUi({ ring: Boolean(ringOnNew || unreadIncreased || freshArrival) });
    updateMailStatusIndicators();
    updateQuickActionIcons();
    renderMobileNavigation();
  } catch { /* ignore when workspace temporarily unavailable */ }
}

async function checkUpdateOffer({ force = false } = {}) {
  const banner = $('#updateOfferBanner');
  if (!banner || !isSuperAdmin() || S.setupMode) return;
  try {
    const offer = await api('GET', force ? '/api/system/offer?force=1' : '/api/system/offer');
    const hasUpdate = Boolean(offer.available || offer.git?.updateAvailable);
    const verKey = offer.latest?.version || offer.git?.remoteSha || '';
    if (!hasUpdate || !verKey || verKey === dismissedUpdateKey) {
      banner.hidden = true;
      return;
    }
    const label = offer.available ? fmtVerTag(offer.latest.version) : `+${offer.git.commitsAhead}`;
    banner.innerHTML = `
      <div>
        <b>${esc(AppI18n.translate('Доступно новое обновление'))}: ${esc(label)}</b>
        <span class="sub">(${esc(AppI18n.translate('Текущая'))}: ${esc(fmtVerTag(offer.current))}) · ${esc(AppI18n.translate('Перед установкой создаётся зашифрованный backup.'))}</span>
      </div>
      <div class="hdr-actions">
        <button type="button" class="btn sm primary" id="btnOfferUpdateNow">Обновить сейчас</button>
        ${offer.autoUpdate?.autoInstall ? '' : '<button type="button" class="btn sm" id="btnOfferAutoEnable">Включить автообновление</button>'}
        <button type="button" class="btn sm" id="btnOfferDismiss">Позже</button>
      </div>`;
    banner.hidden = false;
    $('#btnOfferDismiss').onclick = () => {
      dismissedUpdateKey = verKey;
      localStorage.setItem('smarttech-dismissed-update', verKey);
      banner.hidden = true;
    };
    $('#btnOfferUpdateNow').onclick = async () => {
      const action = offer.git?.available ? 'sync' : 'install';
      try {
        await api('POST', `/api/system/${action}`, {});
        banner.hidden = true;
        toast('Обновление запущено');
        go('system');
      } catch (err) {
        toast(err.message, true);
        go('system');
      }
    };
    if ($('#btnOfferAutoEnable')) {
      $('#btnOfferAutoEnable').onclick = async () => {
        try {
          await api('PUT', '/api/system/settings', {
            enabled: true,
            autoInstall: true,
            syncGit: true,
            selfHeal: true,
            preferredHourLocal: null,
            timezoneOffsetMin: -new Date().getTimezoneOffset(),
          });
          toast('Автообновление включено');
          if (offer.canWorkerUpdate) {
            const action = offer.git?.available ? 'sync' : 'install';
            await api('POST', `/api/system/${action}`, {}).catch(() => {});
          }
          banner.hidden = true;
          go('system');
        } catch (err) { toast(err.message, true); }
      };
    }
  } catch { banner.hidden = true; }
}

function openNotificationsModal() {
  closeTopProfilePopover();
  const dlg = $('#dlg');
  const f = $('#dlgForm');
  clearDlgGuards(dlg);
  const draw = () => {
    const enabled = Boolean(notifState.preferences?.enabled);
    const list = notifState.notifications || [];
    const browserPerm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
    const pushReady = !webPushState.supported || webPushState.subscribed;
    const showStatusCard = !(enabled && (browserPerm === 'granted' || browserPerm === 'unsupported') && pushReady);
    const statusSub = browserPerm === 'denied'
      ? 'Уведомления заблокированы в настройках браузера'
      : (browserPerm === 'granted'
        ? (pushReady ? 'Уведомления браузера разрешены' : 'Нажмите «Включить уведомления», чтобы активировать push на этом устройстве')
        : 'Включите уведомления, чтобы сразу получать назначенные задачи');
    f.innerHTML = `
      <h2>Уведомления о задачах</h2>
      ${showStatusCard ? `<div class="card">
        <div class="notif-head">
          <div>
            <b>Статус уведомлений:</b> ${enabled ? badge('Включены', 'b-ok') : badge('Выключены', 'b-mute')}
            <div class="sub mt-4">${esc(AppI18n.translate(statusSub))}</div>
          </div>
          <div class="hdr-actions">
            <button type="button" class="btn sm ${enabled && pushReady ? '' : 'primary'}" id="btnToggleNotifPref">${enabled && pushReady ? 'Выключить уведомления' : '🔔 Включить уведомления'}</button>
            ${notifState.unreadCount ? '<button type="button" class="btn sm" id="btnReadAllNotif">Прочитать все</button>' : ''}
          </div>
        </div>
      </div>` : ''}
      <div class="notif-list">
        ${list.length ? list.map(n => `
          <div class="notif-item ${n.readAt ? '' : 'unread'}">
            <div class="notif-head">
              <b>${n.readAt ? '' : '● '}${esc(n.title)}</b>
              <span class="sub">${esc(fmtDateTime(n.createdAt))}</span>
            </div>
            ${n.body ? `<div class="sub">${esc(n.body)}</div>` : ''}
            <div class="hdr-actions mt-4">
              <button type="button" class="btn sm" data-open-notification="${n.id}" data-type="${esc(n.type || '')}" data-task-id="${n.taskId || ''}" data-project-id="${n.projectId || ''}" data-discussion-id="${n.discussionId || ''}" data-target-url="${esc(n.targetUrl || '')}">${esc(AppI18n.translate('Открыть'))}</button>
              ${n.readAt ? '' : `<button type="button" class="btn sm" data-read-nid="${n.id}">Прочитано</button>`}
            </div>
          </div>
        `).join('') : '<div class="empty">Пока нет новых уведомлений о задачах</div>'}
      </div>
      <div class="actions mt-12">
        ${!showStatusCard && notifState.unreadCount ? '<button type="button" class="btn sm" id="btnReadAllNotif">Прочитать все</button>' : ''}
        <button type="button" class="btn" id="notifCloseBtn">Закрыть</button>
      </div>`;
    $('#notifCloseBtn').onclick = () => $('#dlg').close();
    if ($('#btnToggleNotifPref')) $('#btnToggleNotifPref').onclick = async () => {
      const next = !(enabled && pushReady);
      try {
        if (next && typeof Notification !== 'undefined' && Notification.permission === 'default') {
          await Notification.requestPermission().catch(() => {});
        }
        const res = await api('PUT', '/api/notifications/preferences', { enabled: next, notifyAssigned: true, notifyUpdated: true, notifyMail: true, mobilePlatform: 'web' });
        notifState.preferences = res.preferences;
        if (S.me?.id) {
          if (next) localStorage.setItem(`smarttech-notif-activated-${S.me.id}`, '1');
          else localStorage.removeItem(`smarttech-notif-activated-${S.me.id}`);
        }
        if (next) await syncWebPushSubscription({ prompt: false }).catch(() => {});
        else await unsubscribeWebPush().catch(() => {});
        updateQuickActionIcons();
        toast(next ? 'Уведомления о задачах включены' : 'Уведомления отключены');
        draw();
      } catch (err) { toast(err.message, true); }
    };
    if ($('#btnReadAllNotif')) {
      $('#btnReadAllNotif').onclick = async () => {
        try {
          await api('POST', '/api/notifications/read-all', {});
          await syncNotifications();
          draw();
        } catch (err) { toast(err.message, true); }
      };
    }
    f.querySelectorAll('[data-read-nid]').forEach(btn => btn.onclick = async () => {
      try {
        await api('POST', '/api/notifications/read', { id: Number(btn.dataset.readNid) });
        await syncNotifications();
        draw();
      } catch (err) { toast(err.message, true); }
    });
    f.querySelectorAll('[data-open-notification]').forEach(btn => btn.onclick = async () => {
      await handleNotificationNavigation({
        notificationId: Number(btn.dataset.openNotification || 0),
        type: btn.dataset.type || '',
        taskId: Number(btn.dataset.taskId || 0),
        projectId: Number(btn.dataset.projectId || 0),
        discussionId: Number(btn.dataset.discussionId || 0),
        url: btn.dataset.targetUrl || '',
      }).catch(err => toast(err.message, true));
    });
  };
  draw();
  $('#dlg').showModal();
  syncNotifications().then(draw).catch(() => {});
}

function dockSvg(inner) {
  return `<svg class="ui-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}
const DOCK_ICONS = {
  overview: '<path d="M4 3v16a1 1 0 0 0 1 1h16M9 15v-4m5 4V5m5 10V8"/>',
  onboarding: '<circle cx="12" cy="12" r="9"/><path d="m16 8-2.5 5.5L8 16l2.5-5.5z"/>',
  pulse: '<path d="M2 12h5l3-8 4 16 3-8h5"/>',
  cloud: '<path d="M6 18a4.5 4.5 0 1 1-.4-9A6 6 0 0 1 17 8a5 5 0 1 1 1 10H6z"/>',
  recovery: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8l-3-3m3 3-3 3"/>',
  logs: '<rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8m-8 4h8m-8 4h4"/>',
  dashboard: '<rect x="3" y="3" width="7" height="10" rx="2"/><rect x="14" y="3" width="7" height="6" rx="2"/><rect x="14" y="13" width="7" height="8" rx="2"/><rect x="3" y="17" width="7" height="4" rx="2"/>',
  projects: '<path d="M3 7a2 2 0 0 1 2-2h4.2l2 2.2H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/><path d="M3 10.5h18"/>',
  board: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 8v8m4-8v5m4-5v3"/>',
  mine: '<rect x="3.5" y="3.5" width="17" height="17" rx="4.5"/><path d="M8.5 12.2l2.5 2.5 4.7-5.1"/>',
  archive: '<rect x="3" y="4" width="18" height="4.5" rx="1.8"/><path d="M4.5 8.5v9.5a2.5 2.5 0 0 0 2.5 2.5h10a2.5 2.5 0 0 0 2.5-2.5V8.5"/><path d="M10 13h4"/>',
  worklogs: '<circle cx="12" cy="14" r="8"/><path d="M10 2h4m-2 0v4m6 2 2-2m-8 8 3-3"/>',
  files: '<path d="M14 3H7.2A2.2 2.2 0 0 0 5 5.2v13.6A2.2 2.2 0 0 0 7.2 21h9.6a2.2 2.2 0 0 0 2.2-2.2V8L14 3z"/><path d="M14 3v4.5a1 1 0 0 0 1 1h4"/><path d="M8.8 13.2h6.4"/><path d="M8.8 16.7h4.2"/>',
  chat: '<path d="M20.5 11.8c0 4.3-3.8 7.7-8.5 7.7-1.4 0-2.7-.3-3.9-.8L3.5 20l1.2-3.9a7.2 7.2 0 0 1-1.2-4.3c0-4.3 3.8-7.8 8.5-7.8s8.5 3.5 8.5 7.8z"/><circle cx="8.8" cy="11.8" r=".8" fill="currentColor" stroke="none"/><circle cx="12" cy="11.8" r=".8" fill="currentColor" stroke="none"/><circle cx="15.2" cy="11.8" r=".8" fill="currentColor" stroke="none"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3.5 7l8.5 6 8.5-6"/>',
  team: '<circle cx="9.2" cy="7.8" r="3.4"/><path d="M3.2 19.6v-1.2a4.2 4.2 0 0 1 4.2-4.2h3.6a4.2 4.2 0 0 1 4.2 4.2v1.2"/><path d="M16.2 6.1a2.9 2.9 0 0 1 0 5.5"/><path d="M18.3 14.4a3.7 3.7 0 0 1 2.5 3.5v1.7"/>',
  admin: '<path d="M12 2.5 20 6v5c0 5.5-4.3 9-8 10.5C8.3 20 4 16.5 4 11V6zM8.6 12l2.3 2.3 4.6-4.8"/>',
  users: '<path d="M15.5 20.5v-1.8a3.7 3.7 0 0 0-3.7-3.7H6.7A3.7 3.7 0 0 0 3 18.7v1.8"/><circle cx="9.2" cy="7.5" r="3.5"/><path d="M19 8v6"/><path d="M16 11h6"/>',
  worktime: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 15"/>',
  storage: '<ellipse cx="12" cy="5.5" rx="8.5" ry="3"/><path d="M3.5 5.5v13c0 1.7 3.8 3 8.5 3s8.5-1.3 8.5-3v-13"/><path d="M3.5 12c0 1.7 3.8 3 8.5 3s8.5-1.3 8.5-3"/>',
  security: '<rect x="4" y="10" width="16" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  mcp: '<rect x="5" y="5" width="14" height="14" rx="3"/><rect x="9" y="9" width="6" height="6" rx="1.5"/><path d="M9 2v3m6-3v3m-6 14v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3"/>',
  setup: '<path d="M3 7h3m5 0h10M3 17h10m5 0h3"/><circle cx="8.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/>',
  system: '<path d="M21 4v6h-6M3 20v-6h6m11.5-4a8.7 8.7 0 0 0-16-2m-1 6a8.7 8.7 0 0 0 16 2"/>',
  support: '<path d="M4.5 13v-1.5a7.5 7.5 0 0 1 15 0V13"/><rect x="3" y="13" width="3.5" height="6" rx="1.6"/><rect x="17.5" y="13" width="3.5" height="6" rx="1.6"/><path d="M19.2 19a3 3 0 0 1-3 2.2H13.5"/>',
  problems: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  notifications: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  backup: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  chevron: '<polyline points="9 18 15 12 9 6"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  switchArea: '<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
  menu: '<rect x="4" y="4" width="6" height="6" rx="2"/><rect x="14" y="4" width="6" height="6" rx="2"/><rect x="4" y="14" width="6" height="6" rx="2"/><rect x="14" y="14" width="6" height="6" rx="2"/>',
  workspace: '<rect x="2.5" y="7" width="19" height="13.5" rx="2.5"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12h18m-9 0v2"/>',
  snow: '<path d="M12 2v20M3.34 7l17.32 10M3.34 17 20.66 7M9 4l3 3 3-3M9 20l3-3 3 3M3.6 10.6l4.1-1.1-1.1-4.1m10.8 13.2-1.1-4.1 4.1-1.1M3.6 13.4l4.1 1.1-1.1 4.1M17.4 5.4l-1.1 4.1 4.1 1.1"/>',
};

// Share the artwork between sidebar, dock and mobile menu.
document.querySelectorAll('#sidebar svg[data-nav-icon]').forEach(icon => {
  icon.innerHTML = DOCK_ICONS[icon.dataset.navIcon];
});

let mobileSheetCloseTimer = null;

function closeMobileSheet({ restoreFocus = false, animate = false } = {}) {
  const sheet = $('#mobileSheet');
  const backdrop = $('#mobileSheetBackdrop');
  if (mobileSheetCloseTimer) {
    clearTimeout(mobileSheetCloseTimer);
    mobileSheetCloseTimer = null;
  }
  const wasOpen = Boolean(sheet && !sheet.hidden);
  $('#mobileMenuBtn')?.setAttribute('aria-expanded', 'false');
  document.body.classList.remove('sheet-open');
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (wasOpen && animate && !reducedMotion) {
    sheet.classList.remove('is-open');
    sheet.classList.add('is-closing');
    backdrop?.classList.remove('is-open');
    backdrop?.classList.add('is-closing');
    mobileSheetCloseTimer = setTimeout(() => {
      mobileSheetCloseTimer = null;
      sheet.hidden = true;
      sheet.classList.remove('is-closing');
      if (backdrop) {
        backdrop.hidden = true;
        backdrop.classList.remove('is-closing');
      }
    }, 210);
  } else {
    if (sheet) {
      sheet.hidden = true;
      sheet.classList.remove('is-open', 'is-closing');
    }
    if (backdrop) {
      backdrop.hidden = true;
      backdrop.classList.remove('is-open', 'is-closing');
    }
  }
  if (wasOpen && restoreFocus) $('#mobileMenuBtn')?.focus();
}
// Escape closes the menu sheet; Tab stays inside it while it is open (aria-modal dialog).
document.addEventListener('keydown', e => {
  const sheet = $('#mobileSheet');
  if (!sheet || sheet.hidden) return;
  if (e.key === 'Escape') { e.preventDefault(); closeMobileSheet({ restoreFocus: true, animate: false }); return; }
  if (e.key !== 'Tab') return;
  const items = [...sheet.querySelectorAll('button:not([disabled]), a[href]')].filter(el => el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (!sheet.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
  else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

function updateChatUnreadIndicators() {
  const unreadTalk = Number(window.SmartTechIntegrations?.getUnreadTalkCount?.() || 0);
  const navBadge = $('#navChatBadge');
  if (navBadge) {
    navBadge.hidden = unreadTalk <= 0;
    navBadge.textContent = unreadTalk > 99 ? '99+' : String(unreadTalk);
  }
  renderMobileNavigation();
  const sheet = $('#mobileSheet');
  if (sheet && !sheet.hidden && !sheet.classList.contains('is-closing')) {
    const chatRow = sheet.querySelector('[data-view="chat"]');
    if (chatRow) {
      let badgeEl = chatRow.querySelector('.mnav-count');
      if (unreadTalk > 0) {
        if (!badgeEl) {
          badgeEl = document.createElement('span');
          badgeEl.className = 'mnav-count mnav-count-accent';
          const chev = chatRow.querySelector('.mnav-chev');
          if (chev) chatRow.insertBefore(badgeEl, chev);
          else chatRow.appendChild(badgeEl);
        }
        badgeEl.textContent = unreadTalk > 99 ? '99+' : String(unreadTalk);
      } else if (badgeEl) {
        badgeEl.remove();
      }
    }
  }
}

function updateMailStatusIndicators() {
  const wm = S.me?.webmail || null;
  const dotEl = $('#navMailStatusDot');
  const mailBtn = document.querySelector('#nav button[data-view="mail"]');
  const mailBadge = $('#navMailBadge');
  if (dotEl && mailBtn) {
    if (!wm || wm.enabled === false || !wm.configured) {
      dotEl.hidden = true;
      dotEl.className = 'wm-nav-status';
      mailBtn.title = AppI18n.translate('Почта');
    } else if (wm.active) {
      dotEl.hidden = false;
      dotEl.className = 'wm-nav-status is-active';
      const emailPart = wm.email ? ` (${wm.email})` : '';
      mailBtn.title = `${AppI18n.translate('Корпоративная почта активна')}${emailPart}`;
    } else {
      dotEl.hidden = false;
      dotEl.className = 'wm-nav-status is-issue';
      const errPart = wm.lastError ? `: ${AppI18n.translate(wm.lastError)}` : '';
      mailBtn.title = `${AppI18n.translate('Проблема подключения к корпоративной почте')}${errPart}`;
    }
  }
  if (mailBadge) {
    const inboxUnseen = Number(window.SmartTechWebmail?.getUnreadCount?.() || 0);
    const notifUnseen = (notifState.notifications || []).filter(n => !n.readAt && (n.type === 'mail_received' || n.type === 'mail_received_batch')).length;
    const count = wm?.configured && wm?.enabled !== false ? Math.max(inboxUnseen, notifUnseen) : 0;
    mailBadge.hidden = count <= 0;
    if (count > 0) mailBadge.textContent = count > 99 ? '99+' : String(count);
  }
}

function renderMobileNavigation() {
  const dock = $('#mobileDock');
  if (!dock || !S.me) return;
  const [base] = view.split('/');
  const curBase = base === 'project' ? 'projects' : base;
  const visibleBtns = [...document.querySelectorAll('#nav button[data-view]')].filter(b => !b.hidden && !b.closest('.nav-group')?.hidden);
  const preferredOrder = ['dashboard', 'mine', 'chat', 'files', 'team', 'projects', 'board'];
  const picked = [];
  for (const key of preferredOrder) {
    const found = visibleBtns.find(b => b.dataset.view === key);
    if (found && picked.length < 4) picked.push(found);
  }
  for (const b of visibleBtns) {
    if (picked.length < 4 && !picked.includes(b)) picked.push(b);
  }
  // The open section is always in the dock, so it has an active item (e.g. the task board).
  const current = visibleBtns.find(b => b.dataset.view === curBase);
  if (current && !picked.includes(current)) picked[picked.length - 1] = current;
  const unreadTalk = Number(window.SmartTechIntegrations?.getUnreadTalkCount?.() || 0);
  const shortLabel = b => {
    const txt = (b.querySelector('.nav-lbl')?.textContent || b.textContent || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
    return AppI18n.translate(txt);
  };
  const itemHtml = picked.map(b => {
    const v = b.dataset.view;
    const lbl = v === 'mine' ? AppI18n.translate('Задачи') : shortLabel(b);
    const active = curBase === v ? 'active' : '';
    const itemBadge = v === 'chat' && unreadTalk > 0
      ? `<span class="dock-badge" aria-hidden="true">${unreadTalk > 99 ? '99+' : unreadTalk}</span>`
      : '';
    return `<button type="button" class="${active}" data-act="nav" data-view="${esc(v)}"><span class="dock-ico">${dockSvg(DOCK_ICONS[v] || DOCK_ICONS.dashboard)}${itemBadge}</span><span>${esc(lbl)}</span></button>`;
  });
  const isSheetOpen = isMobileSheetOpen();
  const menuHtml = `<button type="button" id="mobileMenuBtn" data-act="mobile-menu" aria-haspopup="dialog" aria-controls="mobileSheet" aria-expanded="${isSheetOpen}"><span class="dock-ico">${dockSvg(DOCK_ICONS.menu)}</span><span>${esc(AppI18n.translate('Меню'))}</span></button>`;
  itemHtml.splice(Math.ceil(itemHtml.length / 2), 0, menuHtml);
  dock.innerHTML = itemHtml.join('');
  dock.hidden = false;
}

function openMobileSheet({ preserveScroll = false } = {}) {
  closeTopProfilePopover();
  const sheet = $('#mobileSheet');
  const backdrop = $('#mobileSheetBackdrop');
  if (!sheet || !backdrop || !S.me) return;
  if (mobileSheetCloseTimer) {
    clearTimeout(mobileSheetCloseTimer);
    mobileSheetCloseTimer = null;
  }
  const prevScrollTop = preserveScroll ? (sheet.querySelector('.mnav-body')?.scrollTop || 0) : 0;
  const [base] = view.split('/');
  const curBase = base === 'project' ? 'projects' : base;
  const inAdminArea = adminViews.has(base);

  const myOpenTasks = (S.tasks || []).filter(
    t => !isArchivedTask(t) && (t.assigneeId === S.me.id || (t.coassignees || []).includes(S.me.id))
  ).length;
  const archivedTasksCount = (S.tasks || []).filter(isArchivedTask).length;
  const waitingApproval = (S.tasks || []).filter(t => !isArchivedTask(t) && awaitingMyApproval(t)).length;
  const unreadNotifs = Number(notifState.unreadCount || 0);
  const unreadTalk = Number(window.SmartTechIntegrations?.getUnreadTalkCount?.() || 0);
  const hasUpdateOffer = Boolean($('#updateOfferBanner') && !$('#updateOfferBanner').hidden);

  const navRow = ({ key, label, icon, active = false, act = 'nav', targetView = key, count = 0, countTone = 'mute', dot = false, danger = false }) => {
    const attrs = act === 'nav'
      ? `data-act="nav" data-view="${esc(targetView)}"${active ? ' aria-current="page"' : ''}`
      : `data-act="${esc(act)}"`;
    const badgePart = count > 0
      ? `<span class="mnav-count mnav-count-${countTone}">${count > 99 ? '99+' : count}</span>`
      : (dot ? '<span class="mnav-dot" aria-hidden="true"></span>' : '');
    const cls = ['mnav-item', active ? 'active' : '', danger ? 'mnav-danger' : ''].filter(Boolean).join(' ');
    return `<button type="button" class="${cls}" ${attrs}>
      <span class="mnav-ico">${dockSvg(DOCK_ICONS[icon] || DOCK_ICONS.dashboard)}</span>
      <span class="mnav-label">${esc(AppI18n.translate(label))}</span>
      ${badgePart}
      ${danger ? '' : `<span class="mnav-chev">${dockSvg(DOCK_ICONS.chevron)}</span>`}
    </button>`;
  };

  const sections = [
    {
      title: 'Рабочее пространство',
      items: [
        canOpenView('dashboard') && { key: 'dashboard', label: 'Обзор', icon: 'dashboard', active: curBase === 'dashboard' },
        canOpenView('worklogs') && { key: 'worklogs', label: 'Учёт времени', icon: 'worklogs', active: curBase === 'worklogs' },
        canOpenView('team') && { key: 'team', label: 'Команда', icon: 'team', active: curBase === 'team' },
        canOpenView('support') && { key: 'support', label: 'Мои обращения', icon: 'support', active: curBase === 'support' },
      ].filter(Boolean),
    },
    {
      title: 'Проекты и задачи',
      items: [
        canOpenView('projects') && { key: 'projects', label: 'Проекты', icon: 'projects', active: curBase === 'projects' },
        canOpenView('board') && {
          key: 'board',
          label: 'Доска задач',
          icon: 'board',
          active: curBase === 'board',
          count: waitingApproval,
          countTone: 'accent',
        },
        canOpenView('mine') && {
          key: 'mine',
          label: 'Мои задачи',
          icon: 'mine',
          active: curBase === 'mine',
          count: myOpenTasks,
          countTone: 'mute',
        },
        canOpenView('archive') && {
          key: 'archive',
          label: 'Архив задач',
          icon: 'archive',
          active: curBase === 'archive',
          count: archivedTasksCount,
          countTone: 'mute',
        },
      ].filter(Boolean),
    },
    {
      title: 'Файлы и общение',
      items: [
        canOpenView('files') && { key: 'files', label: 'Файлы', icon: 'files', active: curBase === 'files' },
        canOpenView('chat') && {
          key: 'chat',
          label: 'Чат',
          icon: 'chat',
          active: curBase === 'chat',
          count: unreadTalk,
          countTone: 'accent',
        },
        canOpenView('mail') && {
          key: 'mail',
          label: 'Почта',
          icon: 'mail',
          active: curBase === 'mail',
          count: Number(window.SmartTechWebmail?.getUnreadCount?.() || 0),
          countTone: 'accent',
          dot: Boolean(S.me?.webmail?.configured),
        },
      ].filter(Boolean),
    },
    {
      title: 'Администрирование',
      items: [
        canOpenView('admin') && { key: 'admin', label: 'Админ-панель', icon: 'admin', active: curBase === 'admin' },
        canOpenView('users') && { key: 'users', label: 'Сотрудники и доступ', icon: 'users', active: curBase === 'users' },
        canOpenView('worktime') && { key: 'worktime', label: 'Рабочее время', icon: 'worktime', active: curBase === 'worktime' },
        canOpenView('problems') && { key: 'problems', label: 'Проблемы команды', icon: 'problems', active: curBase === 'problems' },
        canOpenView('storage') && { key: 'storage', label: 'Хранилище', icon: 'storage', active: curBase === 'storage' },
        canOpenView('security') && { key: 'security', label: 'Безопасность', icon: 'security', active: curBase === 'security' },
        canOpenView('mcp') && { key: 'mcp', label: 'Claude AI / MCP', icon: 'mcp', active: curBase === 'mcp' },
        canOpenView('setup') && { key: 'setup', label: 'Настройка системы', icon: 'setup', active: curBase === 'setup' },
        canOpenView('system') && {
          key: 'system',
          label: 'Обновления',
          icon: 'system',
          active: curBase === 'system',
          dot: hasUpdateOffer,
        },
        !S.setupMode && isAdmin() && inAdminArea && {
          key: 'backup',
          label: 'Зашифр. резервная копия',
          icon: 'backup',
          act: 'download-backup',
        },
      ].filter(Boolean),
    },
    {
      title: 'Справка',
      items: [
        { key: 'help', label: 'Справочный центр', icon: 'help', active: curBase === 'help' },
        { key: 'security-info', label: 'Информация о безопасности', icon: 'security', active: curBase === 'security-info' },
      ],
    },
  ].filter(sec => sec.items.length > 0);

  const areaSwitchHtml = !$('#areaSwitcher').hidden ? `
    <div class="mnav-area-bar">
      <span class="mnav-area-current">${esc(AppI18n.translate(inAdminArea ? 'Админ-панель' : 'Рабочее пространство'))}</span>
      <button type="button" class="mnav-area-btn" data-act="switch-area" data-area="${inAdminArea ? 'workspace' : 'admin'}" ${S.setupMode ? 'disabled' : ''}>
        ${dockSvg(DOCK_ICONS.switchArea)}
        <span>${esc(AppI18n.translate(inAdminArea ? 'Рабочее пространство' : 'Админ-панель'))}</span>
      </button>
    </div>` : '';

  const roleLabel = AppI18n.translate(ACCESS[S.me.access] || S.me.access);
  const subInfo = S.me.title || S.me.email || '';
  const dark = AppI18n.currentTheme() === 'dark';
  const themeLbl = AppI18n.translate(dark ? 'Switch to day mode' : 'Switch to night mode');
  const notifLbl = AppI18n.translate('Уведомления о задачах');
  const unreadNotifBadgeText = formatNotifCountLabel(unreadNotifs);
  const controlsBarHtml = `
    <div class="mnav-controls-row">
      ${langFlagButtonsMarkup('mnav-lang-flags')}
      <div class="mnav-controls-actions">
        ${!S.setupMode ? `<button type="button" class="mnav-notif-btn ${unreadNotifs > 0 ? 'has-unread' : ''}" id="mobileSheetNotifBtn" data-act="notifications" title="${esc(unreadNotifs > 0 ? `${notifLbl} (${unreadNotifBadgeText})` : notifLbl)}" aria-label="${esc(unreadNotifs > 0 ? `${notifLbl} (${unreadNotifBadgeText})` : notifLbl)}">
          ${bellSvgMarkup()}
          <span id="mobileSheetNotifBadge" class="mnav-notif-badge" ${unreadNotifs > 0 ? '' : 'hidden'}>${esc(unreadNotifBadgeText || '0')}</span>
        </button>` : ''}
        <button type="button" class="mnav-theme-btn" id="mobileSheetThemeBtn" data-act="toggle-theme" title="${esc(themeLbl)}" aria-label="${esc(themeLbl)}">
          ${themeIconSvgMarkup(dark)}
        </button>
      </div>
    </div>`;

  sheet.innerHTML = `
    <div class="mnav-header">
      <div class="sheet-handle" aria-hidden="true"></div>
      <div class="mnav-profile-row">
        <button type="button" class="mnav-profile-card" data-act="profile">
          <span class="mnav-avatar">${avatarHtml(S.me)}</span>
          <span class="mnav-user-meta">
            <span class="mnav-user-name-row"><span class="mnav-user-name" title="${esc(S.me.name)}">${esc(S.me.name)}</span>${flagHtml(S.me, { size: 13 })}</span>
            <span class="mnav-user-sub">
              <span class="mnav-role-pill">${esc(roleLabel)}</span>
              ${subInfo ? `<span class="mnav-user-detail">${esc(subInfo)}</span>` : ''}
            </span>
          </span>
        </button>
        <button type="button" class="mnav-close-btn" id="mobileSheetClose" aria-label="${esc(AppI18n.translate('Закрыть'))}">${dockSvg(DOCK_ICONS.close)}</button>
      </div>
      ${controlsBarHtml}
      ${areaSwitchHtml}
    </div>
    <div class="mnav-body">
      ${sections.map(sec => `
        <section class="mnav-section" aria-label="${esc(AppI18n.translate(sec.title))}">
          <div class="mnav-section-title">${esc(AppI18n.translate(sec.title))}</div>
          <div class="mnav-group">${sec.items.map(navRow).join('')}</div>
        </section>`).join('')}
    </div>
    <div class="mnav-footer">
      <div class="mnav-footer-head">
        ${canOpenView('settings') ? `<div class="mnav-section-title">${esc(AppI18n.translate('Настройки'))}</div>` : '<span></span>'}
        ${appVersionLabel ? `<span class="mnav-version">${esc(fmtVerTag(appVersionLabel))}</span>` : ''}
      </div>
      <div class="mnav-footer-stack">
        ${canOpenView('settings') ? `${navRow({ key: 'settings', label: 'Настройки', icon: 'settings', active: curBase === 'settings' })}<div class="mnav-footer-divider" aria-hidden="true"></div>` : ''}
        ${navRow({ key: 'logout', label: 'Выйти', icon: 'logout', act: 'logout', danger: true })}
      </div>
    </div>`;

  sheet.setAttribute('aria-label', AppI18n.translate('Меню'));
  backdrop.classList.remove('is-closing');
  sheet.classList.remove('is-closing');
  backdrop.hidden = false;
  sheet.hidden = false;
  document.body.classList.add('sheet-open');
  if (preserveScroll) {
    backdrop.classList.add('is-open');
    sheet.classList.add('is-open');
    const bodyEl = sheet.querySelector('.mnav-body');
    if (bodyEl) bodyEl.scrollTop = prevScrollTop;
  } else {
    requestAnimationFrame(() => {
      backdrop.classList.add('is-open');
      sheet.classList.add('is-open');
    });
  }
  $('#mobileMenuBtn')?.setAttribute('aria-expanded', 'true');
  backdrop.onclick = () => closeMobileSheet({ restoreFocus: true, animate: true });
  $('#mobileSheetClose').onclick = () => closeMobileSheet({ restoreFocus: true, animate: true });
  if (!preserveScroll) $('#mobileSheetClose').focus();
}

/* ---------- Навигация ---------- */
function canOpenView(name) {
  const base = String(name || '').split('?')[0].split('/')[0];
  if (base === 'unavailable') return true;
  if (base === 'help' || base === 'legal' || base === 'security-info') return true; // help & legal: every signed-in user
  if (S.setupMode) return base === 'setup' && isSuperAdmin();
  if (base === 'mail-app-auth') return true;
  if (base === 'settings') return true; // personal settings: every signed-in user
  if (base === 'support') return isAdmin() || ['dashboard', 'projects', 'board', 'mine', 'worklogs', 'files', 'team'].some(hasPerm); // internal support & suggestions when workspace access is enabled
  if (base === 'task') return hasPerm('board') || hasPerm('projects');
  if (base === 'archive') return hasPerm('board') || hasPerm('projects');
  if (base === 'chat') return ['dashboard', 'projects', 'board', 'worklogs', 'files', 'team'].some(hasPerm); // unified Nextcloud Talk chat
  if (base === 'mail') {
    if (IS_MAIL_PWA) return true;
    const mail = S.me?.webmail;
    return Boolean(mail?.enabled && mail.configured && (isAdmin() || ['dashboard', 'projects', 'board', 'worklogs', 'files', 'team'].some(hasPerm)));
  }
  if (base === 'users' && name.split('/')[1] === 'mail') return isSuperAdmin();
  if (base === 'system') {
    const sub = name.split('/')[1] || '';
    if (['backups', 'logs'].includes(sub)) return isAdmin();
    return isSuperAdmin();
  }
  if (base === 'setup') return isSuperAdmin();
  if (base === 'problems') return isAdmin();
  if (base === 'mcp') return isAdmin();
  if (base === 'onboarding') return isSuperAdmin();
  if (base === 'worktime') return isSuperAdmin();
  if (base === 'admin') return ['users', 'worktime', 'problems', 'storage', 'security', 'mcp', 'setup', 'system'].some(canOpenView);
  if (base === 'users') return canManageUsers() && hasPerm('team');
  if (base === 'storage') return isAdmin() || hasPerm('storage_view');
  if (base === 'security') return isAdmin() || hasPerm('security_view');
  return Boolean(viewPermissions[base] && hasPerm(viewPermissions[base]));
}
function navigationFallback() {
  if (S.setupMode && isSuperAdmin()) return 'setup';
  if (IS_MAIL_PWA) return 'mail';
  return ['dashboard', 'mine', 'projects', 'board', 'worklogs', 'files', 'team', 'admin'].find(canOpenView) || 'unavailable';
}
const SIDEBAR_STORAGE_KEY = 'smarttech-sidebar-collapsed';
function syncSidebarTooltips() {
  const collapsed = $('#app')?.dataset.sidebar === 'collapsed';
  const toggleBtn = $('#sidebarToggleBtn');
  if (toggleBtn) {
    const toggleLabel = AppI18n.translate(collapsed ? 'Развернуть меню' : 'Свернуть меню');
    toggleBtn.setAttribute('aria-expanded', String(!collapsed));
    toggleBtn.title = toggleLabel;
    toggleBtn.setAttribute('aria-label', toggleLabel);
  }
  document.querySelectorAll('#sidebar #nav button, #sidebar .area-switcher button, #sidebar .side-btn').forEach(btn => {
    const text = (btn.querySelector('.nav-lbl, .area-lbl')?.textContent || btn.textContent || '').trim();
    if (btn.id === 'backupBtn') {
      btn.title = AppI18n.translate('Скачать зашифрованную резервную копию');
      btn.setAttribute('aria-label', btn.title);
    } else if (collapsed && text) {
      btn.title = text;
      btn.setAttribute('aria-label', text);
    } else {
      btn.removeAttribute('title');
      btn.removeAttribute('aria-label');
    }
  });
  const meEl = $('#me');
  if (meEl) {
    if (collapsed && S.me) {
      meEl.title = `${S.me.name} · ${AppI18n.translate(ACCESS[S.me.access] || S.me.access)}`;
    } else {
      meEl.removeAttribute('title');
    }
  }
}
function applySidebarState(collapsed, { persist = false } = {}) {
  const appEl = $('#app');
  if (!appEl) return;
  if (collapsed) appEl.dataset.sidebar = 'collapsed';
  else delete appEl.dataset.sidebar;
  if (persist) {
    try { localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? '1' : '0'); } catch { /* ignore */ }
  }
  syncSidebarTooltips();
  updateMailStatusIndicators();
}
try { applySidebarState(localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1'); } catch { /* ignore */ }

function syncNavigation() {
  if (!canOpenView(view)) view = navigationFallback();
  const base = String(view || '').split('?')[0].split('/')[0], admin = adminViews.has(base);
  if (admin) lastAdminView = view; else if (base !== 'unavailable') lastWorkspaceView = view;
  if (location.hash.slice(1) !== view) history.replaceState(null, '', location.pathname + location.search + '#' + view);
  $('#app').dataset.area = admin ? 'admin' : 'workspace';
  $('#app').dataset.view = base;
  if (base !== 'chat') delete $('#app').dataset.chatThread;
  $('#areaSwitcher').hidden = !(canOpenView('admin') || S.setupMode && isSuperAdmin());
  $('#areaSwitcher').querySelectorAll('button').forEach(button => {
    button.setAttribute('aria-pressed', String((button.dataset.area === 'admin') === admin));
    button.disabled = button.dataset.area === 'workspace' && Boolean(S.setupMode);
  });
  $('#workspaceNav').hidden = admin;
  $('#adminNav').hidden = !admin;
  const label = admin ? 'Админ-панель' : 'Рабочее пространство';
  $('#areaName').textContent = AppI18n.translate(admin ? label : 'Работа');
  $('#areaContext').textContent = AppI18n.translate(label);
  $('#nav').setAttribute('aria-label', AppI18n.translate(label));
  document.querySelectorAll('#nav button[data-view]').forEach(button => {
    button.hidden = !canOpenView(button.dataset.view);
    const selected = button.dataset.view === (base === 'project' ? 'projects' : base);
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
  });
  $('#backupBtn').hidden = !admin || Boolean(S.setupMode) || !isAdmin();
  if (window.SmartTechWorkspace?.applySidebarNav && S.me) {
    window.SmartTechWorkspace.applySidebarNav(S.me.workspaceConfig, {
      canOpenView,
      onShortcut: target => {
        if (target === 'action:new-task') editTask(null);
        else if (target === 'action:new-ticket') editTask(null, { workflowType: 'ticket' });
        else if (target === 'action:new-support') { go('support'); setTimeout(() => document.querySelector('#supNewBtn, [data-act="new-support"]')?.click(), 120); }
        else go(target);
      },
    });
    const scWrap = document.getElementById('wsSidebarShortcuts');
    if (scWrap) scWrap.hidden = admin;
  }
  const settingsBtn = $('#settingsBtn');
  if (settingsBtn) {
    settingsBtn.hidden = !canOpenView('settings');
    settingsBtn.classList.toggle('active', base === 'settings');
    const helpBtn = $('#helpBtn');
    helpBtn.classList.toggle('active', base === 'help');
    if (base === 'help') helpBtn.setAttribute('aria-current', 'page');
    else helpBtn.removeAttribute('aria-current');
    if (base === 'settings') settingsBtn.setAttribute('aria-current', 'page'); else settingsBtn.removeAttribute('aria-current');
  }
  syncSidebarTooltips();
  updateMailStatusIndicators();
}
function go(v) { closeMobileSheet(); closeTopProfilePopover(); closeQuickAppsPopover(); closeEmpActionMenu(); view = canOpenView(v) ? v : navigationFallback(); if (location.hash.slice(1) !== view) location.hash = view; render(); if (window.scrollY > 0) window.scrollTo(0, 0); syncTopBarScrollState(); }
function onLocationRouteChange() {
  const next = location.hash.slice(1) || navigationFallback();
  if (next !== view) {
    view = next;
    closeMobileSheet();
    render();
    if (window.scrollY > 0) window.scrollTo(0, 0);
    syncTopBarScrollState();
  }
}
window.addEventListener('hashchange', onLocationRouteChange);
window.addEventListener('popstate', onLocationRouteChange);

let labelingMobileTables = false;
function labelMobileTables(root = $('#view')) {
  if (!root || labelingMobileTables) return;
  labelingMobileTables = true;
  try {
    root.querySelectorAll('.panel table').forEach(table => {
      const headerRow = table.querySelector('tr');
      const ths = headerRow ? [...headerRow.querySelectorAll(':scope > th')] : [];
      if (!ths.length) return;
      headerRow.classList.add('m-thead');
      const labels = ths.map(th => AppI18n.translate(th.textContent.trim()));
      table.classList.add('m-cards');
      const empCols = new Set(ths.map((th, i) => th.classList.contains('col-emp') ? i : -1).filter(i => i >= 0));
      table.querySelectorAll('tr').forEach(tr => {
        if (tr === headerRow) return;
        [...tr.querySelectorAll(':scope > td')].forEach((td, i) => {
          if (td.classList.contains('col-emp') || td.querySelector(':scope > .who, :scope > .emp-cell')) {
            empCols.add(i);
            td.classList.add('col-emp');
          }
          const lbl = labels[i] || '';
          const isLead = i === 0 && Boolean(lbl) && Boolean(td.querySelector('.who, button.link, a.link, b'));
          td.classList.toggle('m-lead', isLead);
          td.classList.toggle('m-actions', !lbl);
          if (lbl && !isLead) td.dataset.label = lbl;
          else td.removeAttribute('data-label');
          td.classList.toggle('m-empty', !lbl && !td.textContent.trim() && !td.querySelector('button,a,select,input'));
        });
      });
      empCols.forEach(i => {
        if (ths[i]) ths[i].classList.add('col-emp');
        table.querySelectorAll('tr').forEach(tr => {
          if (tr === headerRow) return;
          const cell = tr.querySelectorAll(':scope > td')[i];
          if (cell) cell.classList.add('col-emp');
        });
      });
    });
  } finally {
    labelingMobileTables = false;
  }
}
if ($('#view') && typeof MutationObserver !== 'undefined') {
  new MutationObserver(() => labelMobileTables()).observe($('#view'), { childList: true, subtree: true });
}

function render() {
  if (!S.me) return;
  renderRevision++;
  syncNavigation();
  const [basePart, arg] = view.split('/');
  const [base, queryPart] = basePart.split('?');
  if (base !== 'chat' && view !== 'settings/integrations') window.SmartTechIntegrations?.stopAllTimers();
  else if (base !== 'chat') window.SmartTechIntegrations?.stopChatSync();
  if (base !== 'system') window.SmartTechSystemAdmin?.stopPolling?.();
  renderMobileNavigation();
  // A new section must not show the previous section's content under its own header while it loads.
  if (base !== renderedBase) {
    renderedBase = base;
    $('#view').innerHTML = `<div class="panel empty" aria-busy="true">${esc(AppI18n.translate('Загрузка…'))}</div>`;
  }
  if (base === 'mail-app-auth') return renderMailAppAuth(queryPart || '');
  if (base === 'admin') return renderAdmin();
  if (base === 'unavailable') {
    setHeader('Рабочее пространство');
    $('#view').innerHTML = '<section class="panel"><p>' + esc(AppI18n.translate('Нет доступных разделов. Обратитесь к администратору.')) + '</p></section>';
    return;
  }
  if (base === 'system') return renderSystem(arg);
  if (base === 'setup') return renderSetup();
  if (INFO_VIEWS.has(base)) return renderInfoView(base, arg);
  if (base === 'project') return renderProject(Number(arg), view.split('/').slice(2));
  if (base === 'task') {
    const [rawTaskId, rawQs] = String(arg || '').split('?');
    const targetTaskId = Number(rawTaskId);
    const subIdParam = Number(new URLSearchParams(rawQs || '').get('submission') || 0) || null;
    const fallback = canOpenView('board') ? 'board' : (canOpenView('mine') ? 'mine' : navigationFallback());
    view = fallback;
    try { history.replaceState(null, '', location.pathname + location.search + '#' + view); } catch { /* ignore */ }
    syncNavigation();
    renderedBase = view.split('/')[0];
    ({ dashboard: renderDashboard, projects: renderProjects, board: renderBoard, mine: renderMine }[renderedBase] || renderDashboard)();
    if (Number.isInteger(targetTaskId) && targetTaskId > 0) {
      if (S.tasks.some(x => x.id === targetTaskId)) editTask(targetTaskId, subIdParam ? { submissionId: subIdParam } : {});
      else toast('Задача не найдена или нет доступа', true);
    }
    return;
  }
  if (base === 'settings') return renderSettings(arg);
  if (base === 'chat' && window.SmartTechIntegrations) {
    let roomToken = '';
    if (arg) { try { roomToken = decodeURIComponent(arg); } catch { roomToken = arg; } }
    return window.SmartTechIntegrations.renderChat(roomToken);
  }
  if (base === 'mail' && window.SmartTechWebmail) {
    return window.SmartTechWebmail.render(arg, {
      api,
      S,
      toast,
      esc,
      tr: text => AppI18n.translate(text),
      isCurrent: beginPageLoad(view),
      editTask,
      go,
      refresh,
      fmtDateTime,
      fmtBytes,
      avatarHtml,
      isAdmin,
      isSuperAdmin,
      canManageUsers,
      canActorManageSecurity: canManageTargetSecurity,
      onMailStatusChange: info => {
        if (S.me) S.me.webmail = info;
        updateMailStatusIndicators();
      },
      setHeader,
      hasPerm,
      openPlatformFilePickerModal,
      isMailPwa: IS_MAIL_PWA,
      canInstallPwa,
      installPwa: triggerPwaInstallFlow,
      consumeAutoCompose: consumeAutoComposeQuery,
    });
  }
  if (base === 'security') return renderSecurity(arg);
  if (base === 'mcp' && window.SmartTechMcpAdmin) {
    return window.SmartTechMcpAdmin.render(arg || 'overview', {
      isCurrentFn: beginPageLoad(view),
    });
  }
  if (base === 'onboarding' && window.SmartTechOnboardingAdmin) {
    return window.SmartTechOnboardingAdmin.renderAdminOnboarding($('#view'), {
      api, toast, fmtDateTime, setHeader,
    });
  }
  if (base === 'worktime' && window.SmartTechWorkTimeAdmin) {
    return window.SmartTechWorkTimeAdmin.render({
      isCurrentFn: beginPageLoad(view),
    });
  }
  if (base === 'support' && window.SmartTechDirectory) {
    return window.SmartTechDirectory.renderSupportWorkspace({
      requestIdParam: arg ? Number(arg) : null,
      isCurrentFn: beginPageLoad(view),
    });
  }
  if (base === 'problems' && window.SmartTechDirectory) {
    return window.SmartTechDirectory.renderProblemsDashboard({
      isCurrentFn: beginPageLoad(view),
    });
  }
  ({dashboard:renderDashboard, projects:renderProjects, board:renderBoard, mine:renderMine, archive:renderArchive, worklogs:renderWorkLogs, files:renderFiles, team:renderTeam, users:renderTeam, storage:renderStorage}[base] || renderDashboard)();
  if (base === 'users' && arg && arg !== 'mail' && window.SmartTechDirectory) {
    const [targetUid, targetTab] = view.split('/').slice(1);
    if (Number(targetUid) > 0) {
      window.SmartTechDirectory.openEmployeeCenterModal(Number(targetUid), { initialTab: targetTab || 'overview' });
    }
  }
}

function renderMailAppAuth(rawQuery = '') {
  const t = s => AppI18n.translate(s);
  setHeader(t('Подключение Mail Bebest'));
  const params = new URLSearchParams(rawQuery || (String(view || '').split('?')[1] || ''));
  const platform = String(params.get('platform') || '').trim().toLowerCase();
  const redirectUri = String(params.get('redirect_uri') || '').trim();
  const codeChallenge = String(params.get('code_challenge') || '').trim();
  const state = String(params.get('state') || '').trim();
  const method = String(params.get('code_challenge_method') || 'S256').trim().toUpperCase();

  const validPlatform = platform === 'windows' || platform === 'android';
  const validRedirect = platform === 'windows'
    ? /^http:\/\/(?:127\.0\.0\.1|\[::1\]):(\d{4,5})\/callback$/.test(redirectUri)
    : (platform === 'android' && redirectUri === 'mailbebest://callback');
  const validPkce = method === 'S256' && /^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) && /^[A-Za-z0-9_-]{16,128}$/.test(state);
  const validRequest = validPlatform && validRedirect && validPkce;
  const platformLabel = platform === 'windows'
    ? 'Mail Bebest Desktop (Windows)'
    : (platform === 'android' ? 'Mail Bebest (Android APK)' : 'Mail Bebest');
  const mailboxHint = S.me?.webmail?.email
    ? `${t('Корпоративная почта')}: ${S.me.webmail.email}`
    : t('После подтверждения приложение автоматически получит вашу корпоративную почту с bebest.am');

  $('#view').innerHTML = `
    <section class="panel mail-app-auth-panel">
      <div class="mail-app-auth-hdr">
        ${avatarHtml(S.me)}
        <div>
          <h2 class="mail-app-auth-title">${esc(t('Вход в Mail Bebest через bebest.am'))}</h2>
          <div class="muted mail-app-auth-sub">${esc(S.me?.name || '')}${S.me?.email ? ` · ${esc(S.me.email)}` : ''}</div>
        </div>
      </div>
      <div class="card mail-app-auth-card">
        <div class="muted mail-app-auth-meta-label">${esc(t('Приложение'))}</div>
        <div class="mail-app-auth-app">${esc(platformLabel)}</div>
        <div class="muted mail-app-auth-hint">${esc(mailboxHint)}</div>
      </div>
      ${validRequest ? `
        <p class="muted mail-app-auth-desc">${esc(t('Нажмите кнопку ниже, чтобы подтвердить безопасный одноразовый вход в приложение Mail Bebest и автоматически загрузить вашу почту.'))}</p>
        <div id="mailAppAuthResult" class="alert-banner alert-ok mail-app-auth-alert" hidden></div>
        <div id="mailAppAuthErr" class="alert-banner alert-bad mail-app-auth-alert" hidden></div>
        <div class="mail-app-auth-actions">
          <button type="button" class="btn primary" id="mailAppAuthApproveBtn">${esc(t('Подключить и вернуться в приложение'))}</button>
          <a class="btn primary" id="mailAppAuthOpenLink" hidden href="#">${esc(t('Открыть Mail Bebest'))}</a>
          <button type="button" class="btn" id="mailAppAuthCancelBtn">${esc(t('Открыть Smart Tech PM'))}</button>
        </div>
      ` : `
        <div class="alert-banner alert-bad">${esc(t('Некорректный или устаревший запрос авторизации приложения Mail Bebest. Откройте вход в приложении и повторите попытку.'))}</div>
        <div class="mail-app-auth-actions mail-app-auth-actions-top"><button type="button" class="btn" id="mailAppAuthCancelBtn">${esc(t('Открыть Smart Tech PM'))}</button></div>
      `}
    </section>
  `;

  $('#mailAppAuthCancelBtn')?.addEventListener('click', () => go(navigationFallback()));
  const approveBtn = $('#mailAppAuthApproveBtn');
  if (approveBtn && validRequest) {
    approveBtn.addEventListener('click', async () => {
      const errBox = $('#mailAppAuthErr');
      const okBox = $('#mailAppAuthResult');
      const openLink = $('#mailAppAuthOpenLink');
      approveBtn.disabled = true;
      if (errBox) { errBox.hidden = true; errBox.textContent = ''; }
      try {
        const res = await api('POST', '/api/auth/mail-app/authorize', {
          platform,
          redirectUri,
          codeChallenge,
          state,
        });
        if (okBox) {
          okBox.hidden = false;
          okBox.textContent = t('Подтверждено! Возвращаемся в приложение Mail Bebest…');
        }
        if (openLink && res?.redirectUrl) {
          openLink.href = res.redirectUrl;
          openLink.hidden = false;
        }
        if (res?.redirectUrl) window.location.assign(res.redirectUrl);
      } catch (err) {
        if (errBox) {
          errBox.hidden = false;
          errBox.textContent = err?.message || t('Не удалось подтвердить вход');
        }
        approveBtn.disabled = false;
      }
    });
  }
}

function renderAdmin() {
  setHeader('Управление системой');
  const cards = [
    ['users', 'users', 'Сотрудники и доступ', 'Учётные записи, роли и HR-профили'],
    ...(isSuperAdmin() ? [['users/mail', 'mail', 'Почта сотрудников', 'Настройка ящиков и проверка подключения']] : []),
    ['worktime', 'worktime', 'Рабочее время на платформе', 'Автоматический учёт времени сотрудников'],
    ['problems', 'problems', 'Проблемы команды', 'Инциденты, интеграции и заявки'],
    ['support', 'support', 'Поддержка сотрудников', 'Обращения и архив заявок'],
    ['storage', 'storage', 'Хранилище', 'Квоты и правила хранения файлов'],
    ['security', 'security', 'Безопасность', '2FA, инциденты безопасности и аудит'],
    ['mcp', 'mcp', 'Claude AI / MCP', 'Глобальный доступ, роли, права сотрудников, диагностика и аудит MCP'],
    ...(isSuperAdmin() ? [['onboarding', 'onboarding', 'Онбординг и шаблоны', 'Шаблоны по ролям, фоны, шаги и статус обучения сотрудников']] : []),
    ...(isAdmin() ? [['settings/notifications', 'notifications', 'Напоминания о сроках', 'Автоматические напоминания, эскалация и каналы']] : []),
    ['system/overview', 'overview', 'Обзор системы', 'Состояние сервера, БД, обновлений, копий и ошибок'],
    ['system/diagnostics', 'pulse', 'Диагностика', 'Здоровье системы, целостность данных, обновления, восстановление и история'],
    ['system/nextcloud', 'cloud', 'Контроль Nextcloud', 'Режимы, лимиты запросов, аварийная пауза и мониторинг нагрузки'],
    ['setup', 'setup', 'БД и конфигурация', 'Подключение MySQL/MariaDB, ключи, SSL, SMTP и интеграции'],
    ['system', 'system', 'Центр обновлений', 'Релизы, прогресс установки и автообновление'],
    ['system/backups', 'backup', 'Резервные копии', 'Проверка и загрузка зашифрованных копий'],
    ['system/recovery', 'recovery', 'Восстановление и откат', 'Защищённый откат релизов и восстановление БД'],
    ['system/logs', 'logs', 'Системные журналы', 'Журналы обновлений, сборки, миграций, БД, сервера и интеграций'],
  ].filter(([name]) => name.startsWith('settings') || name === 'support' || canOpenView(name));
  const tr = text => esc(AppI18n.translate(text));
  $('#view').innerHTML = `<section class="admin-intro"><p>${tr('Для проектов и задач переключитесь в рабочее пространство.')}</p></section>
    <div class="admin-grid">${cards.map(([name, icon, title, text]) => `<button type="button" class="admin-card" data-act="nav" data-view="${name}"><span class="admin-card-icon" aria-hidden="true">${dockSvg(DOCK_ICONS[icon])}</span><span><strong>${tr(title)}</strong><span class="admin-card-description">${tr(text)}</span></span><span class="admin-arrow" aria-hidden="true">${dockSvg(DOCK_ICONS.chevron)}</span></button>`).join('')}</div>`;
}
function setHeader(title, actions = '') { $('#title').textContent = title; $('#topActions').innerHTML = actions + helpButtonHtml(); }
function renderReleaseVersions(info) {
  const versions = new Map();
  const versionPattern = /^\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?$/;
  for (const match of String(info.latest?.notes || '').matchAll(/^##\s+\[?v?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)(?=[\s\]]|$)[^\r\n]*?(\d{4}-\d{2}-\d{2})?\s*$/gm)) {
    versions.set(match[1], match[2] || '');
  }
  for (const value of [info.latest?.version, info.current, info.previous]) {
    const version = String(value || '').replace(/^v/, '');
    if (versionPattern.test(version) && !versions.has(version)) versions.set(version, '');
  }
  if (!versions.size) return '';
  const tr = text => esc(AppI18n.translate(text));
  const releasesUrl = 'https://github.com/RoyalArm001/smarttech-pm/releases';
  return `<div class="release-versions mt-8"><h3>${tr('История версий')}</h3>
    <ul>${[...versions].map(([version, date]) => `<li><a href="${releasesUrl}/tag/v${encodeURIComponent(version)}" target="_blank" rel="noopener noreferrer"><strong>${esc(fmtVerTag(version) || `v${version}`)}</strong>${date ? `<time datetime="${esc(date)}">${esc(date)}</time>` : ''}<span>${tr('Подробнее на GitHub')} ↗</span></a></li>`).join('')}</ul>
    <a class="sub" href="${releasesUrl}" target="_blank" rel="noopener noreferrer">${tr('Все версии на GitHub')} ↗</a></div>`;
}
async function renderSystem(sub = 'updates') {
  if (view.split('/')[0] !== 'system') return;
  const activeTab = ['overview', 'diagnostics', 'nextcloud', 'updates', 'config', 'backups', 'recovery', 'logs'].includes(sub) ? sub : 'updates';
  if (!canOpenView(`system/${activeTab}`)) { go('dashboard'); return; }
  if (window.SmartTechSystemAdmin) {
    return window.SmartTechSystemAdmin.renderCenter({
      activeTab,
      isCurrentFn: beginPageLoad(view),
    });
  }
  const isCurrent = beginPageLoad(view);
  if (!isSuperAdmin()) { go('dashboard'); return; }
  setHeader('Обновления и администрирование');
  try {
    const info = await api('GET', '/api/system');
    if (!isCurrent()) return;
    $('#view').innerHTML = `<section class="panel"><h2>${esc(fmtVerTag(info.current))}</h2></section>`;
  } catch (error) { if (isCurrent()) $('#view').innerHTML = `<div class="panel empty">${esc(error.message)}</div>`; }
}

function renderSmtpAndIntegrationsPanels(info, intDiag) {
  const d = info?.defaults || {};
  const smtp = info?.smtp || {};
  const smtpReady = Boolean(smtp.ready);
  const secLabel = smtp.security === 'tls' ? 'TLS (465)' : smtp.security === 'starttls' ? 'STARTTLS (587)' : (smtp.security || '—');
  const ncDiag = intDiag?.nextcloud || {};
  const gDiag = intDiag?.google || {};
  const ncUsers = Number(ncDiag.connectedUsers || 0);
  const gUsers = Number(gDiag.connectedUsers || 0);
  return `
    <section class="panel" id="smtpAdminPanel">
      <div class="sec-panel-head">
        <div>
          <h2>${tr('Почтовый сервер (SMTP)')}</h2>
          <p class="sub">${tr('Параметры считываются из конфигурации сервера без хранения секретов в базе данных')}</p>
        </div>
        ${smtpReady ? badge(AppI18n.translate('Настроен и готов'), 'b-ok') : badge(AppI18n.translate(smtp.configured ? 'Не завершена настройка' : 'Не настроен'), 'b-warn')}
      </div>
      <div class="ro-grid">
        <div><span>${tr('Сервер SMTP')}</span>${smtp.host ? `<code>${esc(smtp.host)}:${esc(String(smtp.port || 0))}</code>` : '—'}</div>
        <div><span>${tr('Шифрование')}</span>${esc(secLabel)}</div>
        <div><span>${tr('Отправитель (SMTP_FROM_EMAIL)')}</span>${esc(smtp.fromEmail || '—')}</div>
        <div><span>${tr('Имя отправителя')}</span>${esc(smtp.fromName || '—')}</div>
        <div><span>${tr('Логин (SMTP_USER)')}</span>${smtp.userConfigured ? badge(AppI18n.translate('Указан'), 'b-ok') : badge(AppI18n.translate('Не задан'), 'b-mute')}</div>
        <div><span>${tr('Пароль (SMTP_PASSWORD)')}</span>${smtp.passwordConfigured ? badge(AppI18n.translate('Сохранён'), 'b-ok') : badge(AppI18n.translate('Отсутствует'), 'b-warn')}</div>
      </div>
      ${smtp.error ? `<div class="alert-banner alert-warn mt-12">${esc(smtp.error)}</div>` : ''}
      <div class="smtp-test-row">
        <button type="button" class="btn sm" id="btnVerifySmtp">${tr('Проверить SMTP')}</button>
        <input type="email" id="smtpTestEmailInp" value="${esc(S.me?.email || d.adminEmail || '')}" placeholder="admin@bebest.am" autocomplete="email">
        <button type="button" class="btn sm primary" id="btnSendSmtpTest" ${smtpReady ? '' : 'disabled'}>${tr('Отправить тестовое письмо')}</button>
      </div>
      <div id="smtpTestOut" class="mt-8" hidden></div>
    </section>
    <section class="panel" id="integrationsAdminPanel">
      <div class="sec-panel-head">
        <div>
          <h2>${tr('Внешние интеграции и live-диагностика')}</h2>
          <p class="sub">${tr('Проверка подключения к Nextcloud, Google Drive и SMTP без сохранения секретов в ответах API')}</p>
        </div>
        <button type="button" class="btn sm primary" id="btnTestAllIntegrations">${tr('Проверить все интеграции')}</button>
      </div>
      <div class="ro-grid">
        <div><span>${tr('Nextcloud (сервер)')}</span>${ncDiag.defaultBaseUrl ? `<code>${esc(ncDiag.defaultBaseUrl)}</code>` : badge(AppI18n.translate('Не задан'), 'b-mute')}</div>
        <div><span>${tr('Nextcloud (подключения)')}</span>${ncUsers ? badge(`${ncUsers}`, 'b-ok') : badge('0', 'b-mute')}</div>
        <div><span>${tr('Google Drive OAuth')}</span>${gDiag.configured ? badge(AppI18n.translate('Настроен'), 'b-ok') : badge(AppI18n.translate('Не настроен'), 'b-warn')}</div>
        <div><span>${tr('Google Drive (подключения)')}</span>${gUsers ? badge(`${gUsers}`, 'b-ok') : badge('0', 'b-mute')}</div>
      </div>
      <div id="integrationsDiagOut" class="mt-8" hidden></div>
      ${isSuperAdmin() ? `<details class="sec-expand mt-12" id="ncUsersProvisionWrap">
        <summary>${tr('Доступ сотрудников к Nextcloud (предварительная настройка)')}</summary>
        <div class="sec-panel-head mt-8">
          <p class="sub">${tr('Логины и пароли сохраняются в зашифрованном виде даже до снятия ограничений на сервере Nextcloud. После настройки нажмите «Проверить все».')}</p>
          <button type="button" class="btn sm" id="btnVerifyAllNcUsers">${tr('Проверить все')}</button>
        </div>
        <div id="ncAdminUsersList" class="mt-8 sub">${tr('Загрузка…')}</div>
      </details>` : ''}
    </section>
    <div id="webmailAdminPanelMount"></div>`;
}

function bindSmtpAndIntegrationsHandlers({ isCurrent }) {
  if ($('#webmailAdminPanelMount')) {
    window.SmartTechWebmail?.mountAdminPanel?.($('#webmailAdminPanelMount'), {
      api,
      toast,
      esc,
      tr: text => AppI18n.translate(text),
      isAdmin,
      isSuperAdmin,
      isCurrent,
      canActorManageSecurity: canManageTargetSecurity,
      go,
    });
  }
  if ($('#btnTestAllIntegrations')) {
    $('#btnTestAllIntegrations').onclick = async () => {
      const btn = $('#btnTestAllIntegrations');
      const out = $('#integrationsDiagOut');
      btn.disabled = true;
      try {
        const [smtpRes, intRes] = await Promise.all([
          api('GET', '/api/admin/smtp/status?verify=1').catch(err => ({ verified: false, verifyError: err.message })),
          api('POST', '/api/admin/integrations/self-test', { probeRemote: true }).catch(err => ({ ok: false, error: err.message })),
        ]);
        if (!isCurrent() || !out) return;
        const smtpLabel = smtpRes.verified
          ? `${AppI18n.translate('SMTP: OK')} (${smtpRes.smtp?.host || ''})`
          : `${AppI18n.translate('SMTP: ошибка')} (${smtpRes.verifyError || AppI18n.translate('не настроен')})`;
        const nc = intRes.nextcloud || {};
        const ncLabel = !nc.baseUrl
          ? AppI18n.translate('Nextcloud: адрес не задан')
          : nc.reachable
            ? `${AppI18n.translate('Nextcloud: OK')}${nc.version ? ` v${nc.version}` : ''}`
            : `${AppI18n.translate('Nextcloud: ошибка')} (${nc.error ? AppI18n.translate(nc.error) : AppI18n.translate('Сервер недоступен')})`;
        const g = intRes.google || {};
        const gLabel = g.reachable
          ? `${AppI18n.translate('Google OAuth: OK')}${g.configured ? '' : ' (' + AppI18n.translate('OAuth Client не настроен') + ')'}`
          : `${AppI18n.translate('Google OAuth: ошибка')} (${g.error ? AppI18n.translate(g.error) : AppI18n.translate('Сервер недоступен')})`;
        const allOk = Boolean((smtpRes.verified || !smtpRes.smtp?.configured) && intRes.ok);
        out.hidden = false;
        out.className = `alert-banner mt-8 ${allOk ? 'alert-ok' : 'alert-bad'}`;
        out.textContent = [smtpLabel, ncLabel, gLabel].join(' · ');
      } finally {
        btn.disabled = false;
      }
    };
  }
  if (isSuperAdmin() && $('#ncUsersProvisionWrap')) {
    const renderNcBadge = row => {
      if (row.connected) return badge(AppI18n.translate('Подключён'), 'b-ok');
      if (row.configured && row.status === 'needs_reauth') return badge(AppI18n.translate('Требуется вход в Cloud'), 'b-warn');
      if (row.configured) return badge(AppI18n.translate('Отклонён сервером'), 'b-bad');
      return badge(AppI18n.translate('Не задан'), 'b-mute');
    };
    const loadNcUsersList = async () => {
      const box = $('#ncAdminUsersList');
      if (!box) return;
      try {
        const res = await api('GET', '/api/admin/integrations/nextcloud/users');
        if (!isCurrent() || !$('#ncAdminUsersList')) return;
        const rows = Array.isArray(res?.users) ? res.users : [];
        if (!rows.length) {
          box.innerHTML = `<div class="empty">${esc(AppI18n.translate('Нет сотрудников'))}</div>`;
          return;
        }
        box.innerHTML = `<table>
          <tr><th>${esc(AppI18n.translate('Сотрудник'))}</th><th>${esc(AppI18n.translate('Логин Nextcloud'))}</th><th>${esc(AppI18n.translate('Пароль Nextcloud'))}</th><th>${esc(AppI18n.translate('Статус'))}</th><th></th></tr>
          ${rows.map(r => `<tr data-nc-uid="${Number(r.userId)}">
            <td><b>${esc(r.name || r.email)}</b><div class="sub" data-no-translate>${esc(r.email)}</div></td>
            <td><input type="text" class="nc-row-login" value="${esc(r.loginName || r.email || '')}" placeholder="${esc(r.email || '')}" autocomplete="off"></td>
            <td><input type="password" class="nc-row-pass" value="" placeholder="${esc(r.configured ? AppI18n.translate('Пароль сохранён (введите для замены)') : AppI18n.translate('Пароль Nextcloud'))}" autocomplete="new-password"></td>
            <td><div class="nc-row-badge">${renderNcBadge(r)}</div>${r.lastError ? `<div class="sub">${esc(AppI18n.translate(r.lastError))}</div>` : ''}</td>
            <td class="hdr-actions">
              <button type="button" class="btn sm primary" data-nc-save="${Number(r.userId)}">${esc(AppI18n.translate('Сохранить'))}</button>
              <button type="button" class="btn sm" data-nc-verify="${Number(r.userId)}" ${r.configured ? '' : 'disabled'}>${esc(AppI18n.translate('Проверить'))}</button>
            </td>
          </tr>`).join('')}
        </table>`;
        box.querySelectorAll('[data-nc-save]').forEach(btn => {
          btn.onclick = async () => {
            const uid = Number(btn.dataset.ncSave);
            const trEl = btn.closest('tr');
            const loginName = String(trEl?.querySelector('.nc-row-login')?.value || '').trim();
            const password = String(trEl?.querySelector('.nc-row-pass')?.value || '');
            const rowInfo = rows.find(x => Number(x.userId) === uid);
            const loginChanged = Boolean(rowInfo?.configured && loginName && loginName !== String(rowInfo.loginName || rowInfo.email || '').trim());
            if (!password && !loginChanged) { toast('Введите пароль Nextcloud', true); return; }
            btn.disabled = true;
            try {
              const payload = {
                ...(loginName ? { loginName } : {}),
                ...(password ? { password } : {}),
              };
              const resSave = await api('PUT', `/api/admin/integrations/nextcloud/users/${uid}`, payload);
              if (resSave?.connected) toast('Пароль Nextcloud сохранён и подключение активно');
              else toast(`${AppI18n.translate('Пароль сохранён, но требуется проверка Nextcloud')}: ${AppI18n.translate(resSave?.message || 'Сервер недоступен')}`, true);
              await loadNcUsersList();
            } catch (err) { toast(err.message, true); }
            finally { btn.disabled = false; }
          };
        });
        box.querySelectorAll('[data-nc-verify]').forEach(btn => {
          btn.onclick = async () => {
            const uid = Number(btn.dataset.ncVerify);
            btn.disabled = true;
            try {
              const resVer = await api('POST', `/api/admin/integrations/nextcloud/users/${uid}/verify`, {});
              if (resVer?.connected) toast('Подключение Nextcloud активно');
              else toast(resVer?.message || 'Требуется вход в Nextcloud и выдача доступа', true);
              await loadNcUsersList();
            } catch (err) { toast(err.message, true); }
            finally { btn.disabled = false; }
          };
        });
      } catch (err) { box.textContent = err.message; }
    };
    let ncListLoaded = false;
    $('#ncUsersProvisionWrap').addEventListener('toggle', () => {
      if ($('#ncUsersProvisionWrap')?.open && !ncListLoaded) {
        ncListLoaded = true;
        loadNcUsersList();
      }
    });
    if ($('#btnVerifyAllNcUsers')) {
      $('#btnVerifyAllNcUsers').onclick = async () => {
        const btn = $('#btnVerifyAllNcUsers');
        if (!$('#ncUsersProvisionWrap').open) $('#ncUsersProvisionWrap').open = true;
        btn.disabled = true;
        try {
          const list = await api('GET', '/api/admin/integrations/nextcloud/users');
          const configured = (list?.users || []).filter(x => x.configured);
          let okCount = 0;
          let failCount = 0;
          for (const row of configured) {
            try {
              const r = await api('POST', `/api/admin/integrations/nextcloud/users/${row.userId}/verify`, {});
              if (r?.connected) okCount++; else failCount++;
            } catch { failCount++; }
          }
          await loadNcUsersList();
          toast(`${AppI18n.translate('Проверено')}: OK=${okCount}, ${AppI18n.translate('Требуют внимания')}=${failCount}`, failCount > 0);
        } catch (err) { toast(err.message, true); }
        finally { btn.disabled = false; }
      };
    }
  }
  const showSmtpOut = (ok, msg) => {
    const out = $('#smtpTestOut');
    if (!out) return;
    out.hidden = false;
    out.className = `alert-banner mt-8 ${ok ? 'alert-ok' : 'alert-bad'}`;
    out.textContent = msg;
  };
  if ($('#btnVerifySmtp')) {
    $('#btnVerifySmtp').onclick = async () => {
      const btn = $('#btnVerifySmtp');
      btn.disabled = true;
      try {
        const res = await api('GET', '/api/admin/smtp/status?verify=1');
        if (res.verified) showSmtpOut(true, `${AppI18n.translate('Соединение с SMTP успешно установлено')} (${res.smtp?.host}:${res.smtp?.port})`);
        else showSmtpOut(false, res.verifyError || AppI18n.translate('SMTP недоступен'));
      } catch (err) { showSmtpOut(false, err.message); }
      finally { btn.disabled = false; }
    };
  }
  if ($('#btnSendSmtpTest')) {
    $('#btnSendSmtpTest').onclick = async () => {
      const btn = $('#btnSendSmtpTest');
      const to = $('#smtpTestEmailInp')?.value?.trim() || '';
      btn.disabled = true;
      try {
        const res = await api('POST', '/api/admin/smtp/test', { to });
        showSmtpOut(true, `${AppI18n.translate('Тестовое письмо отправлено на')} ${res.to}`);
      } catch (err) { showSmtpOut(false, err.message); }
      finally { btn.disabled = false; }
    };
  }
}

async function renderSetup({ editing = false } = {}) {
  if (view !== 'setup') return;
  const isCurrent = beginPageLoad('setup');
  if (!isSuperAdmin()) { go('dashboard'); return; }
  if (window.SmartTechSystemAdmin) {
    return window.SmartTechSystemAdmin.renderCenter({
      activeTab: 'config',
      isCurrentFn: isCurrent,
      editingConfig: editing,
    });
  }
  await renderSetupWizardForm({ isCurrentFn: isCurrent, editing });
}

async function renderSetupWizardForm({ isCurrentFn, editing = false } = {}) {
  const isCurrent = isCurrentFn || (() => true);
  setHeader('Настройка системы');
  $('#view').innerHTML = `<div class="panel empty" aria-busy="true">${tr('Загрузка…')}</div>`;
  try {
    const info = await api('GET', '/api/setup/config');
    if (!isCurrent()) return;
    setupStatus = info;
    const d = info.defaults || {};
    const dbInfo = info.database || {};
    const enc = info.encryption || {};
    const encRec = enc.encryptedRecords || info.encryptedSummary || {};
    const needKeyConfirm = Boolean(encRec?.any && !info.hasValidDataKey);
    const isInitialSetup = Boolean(info.setupMode || S.setupMode);
    setHeader(
      isInitialSetup ? 'Первичная настройка системы' : 'Редактирование конфигурации системы',
      !isInitialSetup ? `<div class="hdr-actions"><button type="button" class="btn sm" id="btnCancelSysEditTop">${tr('Назад к статусу системы')}</button></div>` : ''
    );

    $('#view').innerHTML = `
      <div class="alert-banner alert-warn">
        ${isInitialSetup
          ? tr('Укажите параметры подключения к MySQL/MariaDB и адрес приложения. После сохранения конфигурация будет закреплена, а SQLite останется только как формат резервных копий.')
          : tr('Вы редактируете закреплённую конфигурацию системы. Существующие данные, пароли и ключи шифрования сохраняются, если соответствующие поля оставлены пустыми.')}
      </div>
      <section class="panel">
        <h2>${tr(isInitialSetup ? 'Подключение MySQL/MariaDB и параметры приложения' : 'Изменение сохранённой конфигурации')}</h2>
        <form id="setupConfigForm" class="fgrid">
          <input type="hidden" name="dbType" value="mysql">
          <label class="full">${tr('Адрес приложения (URL)')} *
            <input type="url" name="appUrl" value="${esc(d.appUrl || 'https://bebest.am')}" placeholder="https://bebest.am" required>
          </label>
          <label>${tr('Эл. почта главного администратора')} *
            <input type="email" name="adminEmail" value="${esc(S.me?.email || d.adminEmail)}" required>
          </label>
          ${isInitialSetup && !info.hasUsers ? `
            <label>${tr('Пароль главного администратора')} *
              <input type="password" name="adminPassword" autocomplete="new-password" placeholder="${tr('Минимум 10 символов')}" required>
            </label>
          ` : `<div></div>`}
          <label>${tr('Хост MySQL')} *
            <input type="text" name="dbHost" value="${esc(d.dbHost || 'localhost')}" placeholder="localhost" required>
          </label>
          <label>${tr('Порт MySQL')} *
            <input type="number" name="dbPort" min="1" max="65535" value="${esc(String(d.dbPort || 3306))}" required>
          </label>
          <label>${tr('Имя базы данных')} *
            <input type="text" name="dbName" value="${esc(d.dbName || '')}" placeholder="smarttech_pm" required>
          </label>
          <label>${tr('Пользователь MySQL')} *
            <input type="text" name="dbUser" value="${esc(d.dbUser || '')}" placeholder="smarttech_user" required>
          </label>
          <label class="full">${tr('Пароль MySQL')} ${dbInfo.hasEncryptedPassword || !isInitialSetup ? badge(AppI18n.translate('Сохранён'), 'b-ok') : ''}
            <input type="password" name="dbPassword" autocomplete="off" placeholder="${tr(isInitialSetup ? 'Введите пароль пользователя MySQL' : 'Оставьте пустым, чтобы сохранить текущий пароль')}">
          </label>
          <label class="full">${tr('Файл сертификата SSL CA (необязательно)')}
            <input type="text" name="dbSslCaFile" value="${esc(d.dbSslCaFile || '')}" placeholder="${tr('Оставьте пустым для локального подключения')}">
          </label>
          <details class="full panel" ${needKeyConfirm ? 'open' : ''}>
            <summary>${tr('Ключи шифрования (хранятся отдельно от базы данных)')}</summary>
            <div class="fgrid mt-12">
              <label class="full">${tr('Ключ шифрования данных')} (DATA_ENCRYPTION_KEY) ${info.hasValidDataKey ? badge(AppI18n.translate('Настроен'), 'b-ok') : badge(AppI18n.translate('Автогенерация'), 'b-warn')}
                <input type="password" name="dataEncryptionKey" autocomplete="off" placeholder="${tr(info.hasValidDataKey ? 'Сохранён действующий ключ (оставьте пустым)' : 'Оставьте пустым для автоматической генерации или вставьте исходный ключ')}">
              </label>
              <label class="full">${tr('Секретный ключ авторизации')} (AUTH_TOKEN_SECRET) ${info.hasValidAuthSecret ? badge(AppI18n.translate('Настроен'), 'b-ok') : badge(AppI18n.translate('Автогенерация'), 'b-warn')}
                <input type="password" name="authTokenSecret" autocomplete="off" placeholder="${tr(info.hasValidAuthSecret ? 'Сохранён действующий ключ (оставьте пустым)' : 'Оставьте пустым для автоматической генерации')}">
              </label>
              <label class="full">${tr('Ключ шифрования резервных копий')} (BACKUP_ENCRYPTION_KEY) ${info.hasValidBackupKey ? badge(AppI18n.translate('Настроен'), 'b-ok') : badge(AppI18n.translate('Автогенерация'), 'b-warn')}
                <input type="password" name="backupEncryptionKey" autocomplete="off" placeholder="${tr(info.hasValidBackupKey ? 'Сохранён действующий ключ (оставьте пустым)' : 'Оставьте пустым для автоматической генерации')}">
              </label>
              ${needKeyConfirm ? `<label class="chk full"><input type="checkbox" name="confirmNewKeysOnEncryptedDb" id="confirmNewKeysChk"><span>${tr('Подтверждаю генерацию новых ключей, если исходный ключ шифрования данных отсутствует')}</span></label>` : ''}
            </div>
          </details>
          ${!isInitialSetup ? `
            <label class="full">${tr('Текущий пароль главного администратора')} *
              <input type="password" name="currentPassword" autocomplete="current-password" placeholder="${tr('Введите текущий пароль для подтверждения изменений')}" required>
            </label>
            <label class="chk full"><input type="checkbox" name="confirmSystemSettingsChange" id="confirmSystemSettingsChangeChk"><span>${tr('Подтверждаю изменение закреплённой конфигурации системы')}</span></label>
          ` : ''}
          <div id="setupTestResult" class="full" hidden></div>
          <div class="actions full">
            ${!isInitialSetup ? `<button type="button" class="btn left" id="btnCancelSysEdit">${tr('Отмена')}</button>` : ''}
            <button type="button" class="btn" id="btnTestDbConn">${tr('Проверить подключение')}</button>
            <button type="submit" class="btn primary" id="btnSaveSetup">${tr(isInitialSetup ? 'Сохранить и активировать' : 'Сохранить изменения')}</button>
          </div>
        </form>
      </section>`;

    const form = $('#setupConfigForm');
    const readPayload = () => ({
      appUrl: form.appUrl.value.trim(),
      adminEmail: form.adminEmail.value.trim(),
      ...(form.adminPassword ? { adminPassword: form.adminPassword.value } : {}),
      dbType: 'mysql',
      dbHost: form.dbHost.value.trim(),
      dbPort: Number(form.dbPort.value || 3306),
      dbName: form.dbName.value.trim(),
      dbUser: form.dbUser.value.trim(),
      dbPassword: form.dbPassword.value,
      dbSslCaFile: form.dbSslCaFile.value.trim(),
      dataEncryptionKey: form.dataEncryptionKey.value.trim(),
      authTokenSecret: form.authTokenSecret.value.trim(),
      backupEncryptionKey: form.backupEncryptionKey.value.trim(),
      confirmNewKeysOnEncryptedDb: Boolean($('#confirmNewKeysChk')?.checked),
      confirmSystemSettingsChange: Boolean($('#confirmSystemSettingsChangeChk')?.checked),
      currentPassword: form.currentPassword ? form.currentPassword.value : '',
    });

    const showBox = (ok, msg) => {
      if (!isCurrent()) return;
      const box = $('#setupTestResult');
      box.hidden = false;
      box.className = `full alert-banner ${ok ? 'alert-ok' : 'alert-bad'}`;
      box.textContent = msg;
    };

    const setBusy = busy => {
      if (!isCurrent()) return;
      for (const id of ['#btnTestDbConn', '#btnSaveSetup', '#btnCancelSysEdit', '#btnCancelSysEditTop']) {
        if ($(id)) $(id).disabled = busy;
      }
    };

    if ($('#btnCancelSysEdit')) $('#btnCancelSysEdit').onclick = () => renderSetup({ editing: false });
    if ($('#btnCancelSysEditTop')) $('#btnCancelSysEditTop').onclick = () => renderSetup({ editing: false });

    $('#btnTestDbConn').onclick = async () => {
      setBusy(true);
      try {
        const res = await api('POST', '/api/setup/test-db', readPayload());
        const ver = res.serverVersion ? ` (${res.serverVersion})` : '';
        showBox(true, `${AppI18n.translate('Подключение к MySQL успешно')}${ver}`);
      } catch (err) {
        showBox(false, err.message);
      } finally { setBusy(false); }
    };

    form.onsubmit = async ev => {
      ev.preventDefault();
      setBusy(true);
      try {
        const payload = readPayload();
        const wasSetup = Boolean(setupStatus?.setupMode);
        const res = await api('POST', '/api/setup/save', payload);
        if (res.csrfToken) csrfToken = res.csrfToken;
        toast('Конфигурация системы сохранена и закреплена');
        if (wasSetup) {
          setTimeout(() => { location.href = '/'; }, 900);
        } else {
          await renderSetup({ editing: false });
        }
      } catch (err) {
        if (err?.code === 'MFA_SETUP_REQUIRED') { location.href = '/'; return; }
        showBox(false, err.message);
        setBusy(false);
      }
    };
  } catch (err) {
    if (isCurrent()) $('#view').innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
  }
}

async function renderWorkLogs() {
  setHeader('Учёт рабочего времени', `<button class="btn primary" id="btnNewWorkLog">+ Записать часы</button>`);
  const logs = Array.isArray(S.workLogs) ? S.workLogs : [];
  const totalHours = logs.reduce((s, w) => s + Number(w.hours || 0), 0);
  const billableHours = logs.filter(w => Number(w.billable)).reduce((s, w) => s + Number(w.hours || 0), 0);
  const myHours = logs.filter(w => w.userId === S.me.id).reduce((s, w) => s + Number(w.hours || 0), 0);

  $('#view').innerHTML = `
    <div class="cards">
      <div class="stat"><div class="v">${totalHours.toFixed(1)} ч</div><div class="l">Всего учтено</div></div>
      <div class="stat"><div class="v">${billableHours.toFixed(1)} ч</div><div class="l">Оплачиваемых (Billable)</div></div>
      <div class="stat"><div class="v">${myHours.toFixed(1)} ч</div><div class="l">Мои часы</div></div>
      <div class="stat"><div class="v">${logs.length}</div><div class="l">Записей</div></div>
    </div>
    <section class="panel">
      <h2>Журнал рабочего времени (${logs.length})</h2>
      ${logs.length ? `<table><tr><th>Дата</th><th class="col-emp">Сотрудник</th><th>Проект / Задача</th><th>Часы</th><th>Описание</th><th></th></tr>
      ${logs.map(w => {
        const p = project(w.projectId);
        const t = S.tasks.find(x => x.id === w.taskId);
        const canDel = w.userId === S.me.id || isAdmin();
        return `<tr>
          <td>${esc(fmtDate(w.workDate))}</td>
          <td class="col-emp">${whoOrPerson(w.userId, w.userName || whoText(w.userId))}</td>
          <td><b>${esc(p?.name || '#' + w.projectId)}</b>${t ? `<div class="sub">${esc(t.title)}</div>` : ''}</td>
          <td><b>${Number(w.hours).toFixed(2)} ч</b> ${Number(w.billable) ? badge('Billable', 'b-ok') : ''}</td>
          <td class="sub">${esc(w.description || '—')}</td>
          <td class="row-actions">${canDel ? `<button class="btn sm danger" data-del-wl="${w.id}">Удалить</button>` : ''}</td>
        </tr>`;
      }).join('')}</table>` : '<div class="empty">Записей рабочего времени пока нет</div>'}
    </section>`;

  const btnNew = $('#btnNewWorkLog');
  if (btnNew) {
    btnNew.hidden = !hasPerm('worklogs') || !S.projects.length;
    btnNew.onclick = () => openForm({
      title: 'Учёт рабочего времени',
      fields: [
        { name: 'projectId', label: 'Проект', type: 'select', required: true, options: S.projects.map(p => ({ value: p.id, label: p.name })) },
        { name: 'taskId', label: 'Задача (необязательно)', type: 'select', options: [{ value: '', label: 'Без привязки к задаче' }, ...S.tasks.map(t => ({ value: t.id, label: t.title }))] },
        { name: 'workDate', label: 'Дата', type: 'date', default: today(), required: true },
        { name: 'hours', label: 'Часы (0.1 - 24)', type: 'number', default: prefs().workspace.worklogHours || 1, required: true },
        { name: 'billable', label: 'Оплачиваемое время', type: 'select', options: [{ value: '1', label: 'Да' }, { value: '0', label: 'Нет' }], default: '1' },
        { name: 'description', label: 'Описание выполненной работы', type: 'textarea', full: true },
      ],
      onSave: d => api('POST', '/api/work-logs', {
        projectId: Number(d.projectId),
        taskId: d.taskId ? Number(d.taskId) : null,
        workDate: d.workDate,
        hours: Number(d.hours),
        billable: Number(d.billable),
        description: d.description,
      }),
    });
  }
  document.querySelectorAll('[data-del-wl]').forEach(b => {
    b.onclick = async () => {
      if (!confirm(AppI18n.translate('Удалить запись рабочего времени?'))) return;
      try { await api('DELETE', `/api/work-logs/${Number(b.dataset.delWl)}`); await refresh(); }
      catch (err) { toast(err.message, true); }
    };
  });
}
const btnNewTask = `<button class="btn primary" data-act="new-task">+ Задача</button><button class="btn" data-act="new-ticket">+ Заявка</button>`;

/* ---------- Обзор ---------- */
function renderDashboard() {
  if (window.SmartTechWorkspace?.renderCustomDashboard && S.me?.workspaceConfig) {
    const isCurrent = beginPageLoad('dashboard');
    window.SmartTechWorkspace.renderCustomDashboard($('#view'), {
      S, api, toast, hasPerm, isOverdue, who, project, badge, progBar, dueCell, deadlineCell, isCurrent,
      STATUS_P, PSTAT_CLS, PRIO, PRIO_CLS, btnNewTask, setHeader, fmtDateTime, fmtBytes, progress,
      saveWorkspaceConfig: async patch => {
        const r = await api('PUT', '/api/me/workspace-config', patch);
        if (S.me) {
          S.me.preferences = r.preferences;
          S.me.workspaceConfig = r.workspaceConfig;
          S.me.preferencesStored = true;
        }
        return r;
      },
    });
    return;
  }
  const dash = prefs().dashboard;
  const customize = `<button class="btn" data-act="nav" data-view="settings/dashboard" title="${esc(AppI18n.translate('Настроить обзор'))}">${esc(AppI18n.translate('⚙ Настроить'))}</button>`;
  setHeader('Обзор', `<div class="hdr-actions">${customize}${hasPerm('tasks_manage') ? btnNewTask : ''}</div>`);
  // "Only my tasks": statistics and deadlines count the tasks I take part in (assignee, co-assignee, watcher).
  const scope = dash.mineOnly ? S.tasks.filter(t => isParticipant(t, S.me.id) || (t.watchers || []).includes(S.me.id)) : S.tasks;
  const open = scope.filter(t => t.status !== 'done');
  const overdue = open.filter(isOverdue);
  const done = scope.length - open.length;
  const rate = scope.length ? Math.round(done / scope.length * 100) : 0;
  const upcoming = open.filter(t => t.due).sort((a, b) => a.due.localeCompare(b.due)).slice(0, 8);
  const activeUsers = S.users.filter(u => u.active);
  const showProj = hasPerm('projects') && dash.projects;
  const showTeam = hasPerm('team') && dash.team;
  const showDeadlines = dash.deadlines;
  const nothing = !dash.stats && !showProj && !showDeadlines && !showTeam;

  $('#view').innerHTML = nothing
    ? `<div class="panel"><div class="empty">${esc(AppI18n.translate('Все блоки обзора скрыты.'))} <button class="link" data-act="nav" data-view="settings/dashboard">${esc(AppI18n.translate('Настроить обзор'))}</button></div></div>`
    : `
    ${dash.stats ? `<div class="cards">
      ${hasPerm('projects') ? `<div class="stat"><div class="v">${S.projects.length}</div><div class="l">Доступных проектов</div></div>
      <div class="stat"><div class="v">${S.projects.filter(p => p.status === 'active').length}</div><div class="l">Активных проектов</div></div>` : ''}
      <div class="stat"><div class="v">${open.length}</div><div class="l">Открытых задач</div></div>
      <div class="stat"><div class="v ${overdue.length ? 'bad' : ''}">${overdue.length}</div><div class="l">Просрочено</div></div>
      <div class="stat"><div class="v">${rate}%</div><div class="l">Задач выполнено</div></div>
    </div>` : ''}
    ${showProj ? `<div class="panel"><h2>Проекты</h2>
      ${S.projects.length ? `<table><tr><th>Проект</th><th>Статус</th><th class="col-emp">Руководитель</th><th>Дедлайн</th><th class="w-180">Прогресс</th></tr>
      ${S.projects.map(p => `<tr>
        <td><button class="link" data-act="open-project" data-id="${p.id}">${esc(p.name)}</button><div class="sub">${esc(p.client)}</div></td>
        <td>${badge(STATUS_P[p.status], PSTAT_CLS[p.status])}</td>
        <td class="col-emp">${who(p.ownerId)}</td><td>${deadlineCell(p)}</td><td>${progBar(progress(p.id))}</td></tr>`).join('')}</table>`
      : '<div class="empty">Проектов пока нет</div>'}
    </div>` : ''}
    <div class="${showTeam && showDeadlines ? 'two' : ''}">
      ${showDeadlines ? `<div class="panel"><h2>Ближайшие сроки</h2>
        ${upcoming.length ? `<table><tr><th>Задача</th><th class="col-emp">Исполнитель</th><th>Срок</th></tr>${upcoming.map(t => `<tr>
          <td><button class="link" data-act="edit-task" data-id="${t.id}">${esc(t.title)}</button><div class="sub">${esc(project(t.projectId)?.name)}</div></td>
          <td class="col-emp">${who(t.assigneeId)}</td><td>${dueCell(t)}</td></tr>`).join('')}</table>`
        : '<div class="empty">Нет открытых задач со сроками</div>'}
      </div>` : ''}
      ${showTeam ? `<div class="panel"><h2>Загрузка команды</h2>
        ${activeUsers.length ? `<table><tr><th class="col-emp">Сотрудник</th><th>Открыто</th><th>Просрочено</th><th>Часы (оценка)</th></tr>
        ${activeUsers.map(u => { const ts = S.tasks.filter(t => t.status !== 'done' && t.assigneeId === u.id);
          return `<tr><td class="col-emp">${who(u.id)}</td><td>${ts.length}</td><td>${ts.filter(isOverdue).length || '—'}</td><td>${ts.reduce((s, t) => s + (+t.estimate || 0), 0)} ч</td></tr>`; }).join('')}</table>`
        : '<div class="empty">Нет сотрудников</div>'}
      </div>` : ''}
    </div>`;
}

/* ---------- Проекты ---------- */
function renderProjects() {
  setHeader('Проекты', hasPerm('projects_manage') ? `<button class="btn primary" data-act="new-project">+ Проект</button>` : '');
  const q = projFilter.q.toLowerCase();
  const list = S.projects.filter(p =>
    (!projFilter.status || p.status === projFilter.status)
    && (!projFilter.priority || p.priority === projFilter.priority)
    && (!q || `${p.name} ${p.client}`.toLowerCase().includes(q))
  );
  $('#view').innerHTML = `
    <div class="filters">
      <input id="pq" placeholder="Поиск по названию или клиенту" value="${esc(projFilter.q)}">
      <select id="ps"><option value="">Все статусы</option>${Object.entries(STATUS_P).map(([k, v]) => `<option value="${k}" ${projFilter.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <select id="pp"><option value="">${esc(AppI18n.translate('Все приоритеты'))}</option>${Object.entries(PRIO).map(([k, v]) => `<option value="${k}" ${projFilter.priority === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
    </div>
    <div class="panel">${list.length ? `<table>
      <tr><th>Проект</th><th>Статус</th><th>Приоритет</th><th class="col-emp">Руководитель</th><th>Сроки</th><th>Бюджет</th><th>Задачи</th><th class="w-150">Прогресс</th><th></th></tr>
      ${list.map(p => {
        const ts = S.tasks.filter(t => t.projectId === p.id);
        const canEditP = isAdmin() || (S.me?.access === 'manager' && p.ownerId === S.me.id);
        // Opens the task board filtered to this project.
        const tasksBtn = canOpenView('board') ? `<button class="btn sm" data-act="open-board" data-id="${p.id}" title="${esc(AppI18n.translate('Открыть задачи проекта'))}">${esc(AppI18n.translate('Задачи'))}</button>` : '';
        return `<tr>
        <td><button class="link" data-act="open-project" data-id="${p.id}">${esc(p.name)}</button><div class="sub">${esc(p.client)}</div>${tasksBtn ? `<div class="only-phone mt-4">${tasksBtn}</div>` : ''}</td>
        <td>${badge(STATUS_P[p.status], PSTAT_CLS[p.status])}</td>
        <td>${badge(PRIO[p.priority], PRIO_CLS[p.priority])}</td>
        <td class="col-emp">${who(p.ownerId)}</td>
        <td class="sub">${esc(fmtDate(p.start))} → ${deadlineCell(p)}</td>
        <td>${p.budget != null ? esc(Number(p.budget).toLocaleString(AppI18n.locale)) + ' $' : '—'}</td>
        <td>${canOpenView('board') ? `<button class="link" data-act="open-board" data-id="${p.id}" title="${esc(AppI18n.translate('Открыть задачи проекта'))}">${ts.filter(t => t.status === 'done').length}/${ts.length}</button>` : `${ts.filter(t => t.status === 'done').length}/${ts.length}`}</td>
        <td>${progBar(progress(p.id))}</td>
        <td class="row-actions">${tasksBtn}<button class="btn sm" data-act="edit-project" data-id="${p.id}">${canEditP ? 'Изменить' : 'Открыть'}</button></td></tr>`; }).join('')}
    </table>` : '<div class="empty">Проекты не найдены</div>'}</div>`;
  bindSearch('#pq', v => projFilter.q = v, renderProjects);
  $('#ps').onchange = e => { projFilter.status = e.target.value; renderProjects(); };
  $('#pp').onchange = e => { projFilter.priority = e.target.value; renderProjects(); };
}

/* ---------- Страница проекта ---------- */
function renderProject(id, rest = []) {
  const p = project(id);
  if (!p) { go('projects'); return; }
  if (rest[0] === 'discussions') { renderProjectDiscussions(p, rest[1] ? Number(rest[1]) : null); return; }
  const canEditP = isAdmin() || (S.me?.access === 'manager' && p.ownerId === S.me.id);
  setHeader(p.name, `<div class="hdr-actions">
    ${canEditP ? `<button class="btn" data-act="edit-project" data-id="${p.id}">Изменить проект</button>` : ''}
    <button class="btn" data-act="open-board" data-id="${p.id}">🗂 На доске</button>
    ${S.me?.access === 'hr' ? '' : `<button class="btn primary" data-act="new-task" data-project="${p.id}">+ Задача в проект</button>`}</div>`);
  const ts = S.tasks.filter(t => t.projectId === p.id);
  const activeTs = ts.filter(t => !isArchivedTask(t));
  const archivedTs = ts.filter(isArchivedTask);
  const open = activeTs;
  const sortT = (a, b) => PRIO_ORDER[a.priority] - PRIO_ORDER[b.priority] || (a.due || '9').localeCompare(b.due || '9');
  const row = t => `<tr>
    <td><button class="link" data-act="edit-task" data-id="${t.id}">${esc(t.title)}</button></td>
    <td class="col-emp">${who(t.assigneeId)}</td><td>${avatars(t.coassignees)}</td><td>${avatars(t.watchers)}</td>
    <td>${badge(PRIO[t.priority], PRIO_CLS[t.priority])}</td><td>${dueCell(t)}</td>
    <td>${t.estimate ? esc(t.estimate) + ' ч' : '—'}</td></tr>`;
  $('#view').innerHTML = `${projectTabs(p, 'overview')}
    <div class="panel proj-info">
      <div class="kv"><span>Статус</span>${badge(STATUS_P[p.status], PSTAT_CLS[p.status])}</div>
      <div class="kv"><span>Приоритет</span>${badge(PRIO[p.priority], PRIO_CLS[p.priority])}</div>
      <div class="kv"><span>Руководитель</span>${who(p.ownerId)}</div>
      <div class="kv"><span>Клиент</span>${esc(p.client || '—')}</div>
      <div class="kv"><span>Сроки</span>${esc(fmtDate(p.start))} → ${deadlineCell(p)}</div>
      <div class="kv"><span>Бюджет</span>${p.budget != null ? esc(Number(p.budget).toLocaleString(AppI18n.locale)) + ' $' : '—'}</div>
      <div class="kv"><span>Папка в облаке</span>${p.cloudFolder ? `<code data-no-translate>${esc(p.cloudFolder)}</code>` : '—'}</div>
      <div class="kv"><span>Задачи</span>${archivedTs.length} из ${ts.length} выполнено${open.filter(isOverdue).length ? ` · ${badge(open.filter(isOverdue).length + ' просрочено', 'b-bad')}` : ''}</div>
      <div class="kv wide"><span>Прогресс</span>${progBar(progress(p.id))}</div>
      ${(() => {
        const participantIds = [...new Set([
          p.ownerId,
          ...ts.flatMap(t => [t.assigneeId, t.managerId, t.directorId, t.createdBy, ...(t.coassignees || []), ...(t.watchers || [])]),
        ].map(Number).filter(uid => uid > 0 && user(uid)))];
        return participantIds.length ? `<div class="kv wide"><span>${esc(AppI18n.translate('Участники проекта'))}</span><div class="proj-participants">${participantIds.map(uid => who(uid)).join('')}</div></div>` : '';
      })()}
      ${p.description ? `<div class="kv wide"><span>Описание</span><div class="desc">${esc(p.description)}</div></div>` : ''}
    </div>
    <div class="panel" id="projDocsPanel">
      <div class="hdr-actions mb-8">
        <h2>Документы и файлы проекта</h2>
        ${S.me?.access === 'hr' ? '' : `<button type="button" class="btn sm gdrive-btn" id="pGoogleDriveBtn">Прикрепить из Google Drive</button>`}
      </div>
      <div id="projDocsList" class="sub">Загрузка…</div>
    </div>
    ${activeTs.length ? Object.entries(STATUS_T).filter(([st]) => st !== 'done').map(([st, label]) => {
      const list = activeTs.filter(t => t.status === st).sort(sortT);
      return list.length ? `<div class="panel"><h2>${label} <span class="muted">${list.length}</span></h2><table>
        <tr><th>Задача</th><th class="col-emp">Исполнитель</th><th>Соисполнители</th><th>Наблюдатели</th><th>Приоритет</th><th>Срок</th><th>Оценка</th></tr>
        ${list.map(row).join('')}</table></div>` : '';
    }).join('') : `<div class="panel empty">${archivedTs.length ? esc(AppI18n.translate('Все задачи проекта завершены и перенесены в архив.')) : esc(AppI18n.translate('В проекте пока нет задач.'))}</div>`}
    ${archivedTs.length ? `<div class="panel archive-link-panel">
      <div><strong>${esc(AppI18n.translate('Архив завершённых задач'))}</strong> <span class="badge b-ok">${archivedTs.length}</span>
      <div class="sub">${esc(AppI18n.translate('Завершённые и утверждённые задачи проекта доступны в архиве с полными вложениями, комментариями и историей.'))}</div></div>
      <button type="button" class="btn sm" data-act="open-project-archive" data-id="${p.id}">${esc(AppI18n.translate('Открыть архив проекта'))} →</button>
    </div>` : ''}`;

  const projectViewKey = `project/${p.id}`;
  const loadProjectDocs = async () => {
    const box = $('#projDocsList');
    if (!box || view !== projectViewKey) return;
    try {
      const [docs, gdRes] = await Promise.all([
        api('GET', `/api/documents?scope=project&projectId=${p.id}`).catch(() => []),
        api('GET', `/api/integrations/google/attachments?targetType=project&projectId=${p.id}`).catch(() => ({ attachments: [] })),
      ]);
      if (view !== projectViewKey) return;
      const gdList = gdRes?.attachments || [];
      const docRows = (docs || []).map(d => `<div class="comment"><div class="h"><b>${esc(d.originalName)}</b>
        <span class="sub">${esc(fmtBytes(d.sizeBytes))}</span>
        <button type="button" class="link" data-dl-proj-doc="${d.id}">скачать</button></div></div>`).join('');
      const gdRows = window.SmartTechIntegrations
        ? window.SmartTechIntegrations.renderGoogleAttachmentRows(gdList, {
            canDeleteFn: att => att.attachedBy === S.me?.id || canEditP,
          })
        : '';
      box.className = '';
      box.innerHTML = (docRows || gdRows) ? `${docRows}${gdRows}` : '<div class="sub">Документов и ссылок Google Drive пока нет</div>';
      box.querySelectorAll('[data-dl-proj-doc]').forEach(b => b.onclick = () => downloadDocument(Number(b.dataset.dlProjDoc)));
      window.SmartTechIntegrations?.bindGoogleAttachmentRows(box, gdList, { onDeleted: loadProjectDocs });
    } catch (err) {
      if (view === projectViewKey) box.textContent = err.message;
    }
  };
  loadProjectDocs();
  const pGdBtn = $('#pGoogleDriveBtn');
  if (pGdBtn && window.SmartTechIntegrations) {
    pGdBtn.onclick = () => window.SmartTechIntegrations.attachFromGoogleDrive({
      targetType: 'project',
      projectId: p.id,
      returnView: projectViewKey,
      onAttached: loadProjectDocs,
    });
  }
}

/* ---------- Справочный центр, правовая информация, безопасность (v1.7.0) ---------- */
const INFO_VIEWS = new Set(['help', 'legal', 'security-info']);
const LEGAL_KINDS = new Set(['privacy', 'terms', 'copyright']);
let helpQuery = '';

async function loadAppVersion(force = false, { forceReload = false } = {}) {
  if (appVersionLabel && !force) return null;
  try {
    const readiness = await fetch('/api/v1/health', { cache: 'no-store', credentials: 'same-origin' });
    if (!readiness.ok || !(await readiness.json()).ok) return null;
    const r = await fetch('/api/v1/client-version', { cache: 'no-store', credentials: 'same-origin' });
    if (r.ok) {
      const h = await r.json();
      if (!h?.revision || !h.version) return null;
      h.build = h.revision;
      if (!INITIAL_APP_VERSION && h.version) appVersionLabel = fmtVer(h.version);
      if (isReleaseNewer(h.build, h.version).changed) {
        schedulePwaReload(String(h.build || ''), String(h.version || ''), { force: forceReload });
      } else {
        availablePwaRelease = null;
        pendingSwUpdate = null;
        renderPwaClientUpdateBanner();
      }
      return h;
    }
  } catch { /* the footer simply omits the version */ }
  return null;
}
function renderFooters() {
  if (!window.SmartTechInfo) return;
  const html = SmartTechInfo.footerHtml({ version: appVersionLabel });
  for (const id of ['appFooter', 'loginFooter']) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
  }
}
renderFooters();
loadAppVersion().then(renderFooters);

const canSeeAdminHelp = () => Boolean(S.me) && (isAdmin() || canOpenView('admin'));
function helpButtonHtml() {
  if (!window.SmartTechInfo || !S.me) return '';
  const base = view.split('/')[0];
  if (INFO_VIEWS.has(base) || base === 'unavailable') return '';
  const label = esc(SmartTechInfo.ui('contextHelp'));
  return `<button type="button" class="btn icon-btn help-ctx" data-info-link="help/${esc(SmartTechInfo.helpTopicFor(view))}" title="${label}" aria-label="${label}">?</button>`;
}

function infoContent(target) {
  const I = window.SmartTechInfo;
  const [base, arg] = String(target || 'help').split('/');
  if (base === 'legal') {
    const kind = LEGAL_KINDS.has(arg) ? arg : 'privacy';
    return { title: I.title(kind), html: I.legalHtml(kind, { version: appVersionLabel }) };
  }
  if (base === 'security-info') return { title: I.title('security'), html: I.securityHtml({ version: appVersionLabel }) };
  return { title: I.title('help'), html: I.renderHelp({ topic: arg || '', query: helpQuery, canSeeAdmin: canSeeAdminHelp() }) };
}

function bindHelpSearch(root, rerender) {
  window.SmartTechSupport?.bind(root, { api, user: S.setupMode ? null : S.me });
  const input = root.querySelector('#helpSearch');
  if (!input) return;
  let timer;
  input.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      helpQuery = input.value;
      const pos = input.selectionStart;
      rerender();
      const el = root.querySelector('#helpSearch');
      if (el) { el.focus(); el.setSelectionRange(pos, pos); }
    }, 150);
  };
}

function renderInfoView(base, arg) {
  if (!window.SmartTechInfo) return;
  const target = arg ? `${base}/${arg}` : base;
  const draw = () => {
    const { title, html } = infoContent(target);
    setHeader(title);
    $('#view').innerHTML = html;
    bindHelpSearch($('#view'), draw);
  };
  draw();
  if (!appVersionLabel) loadAppVersion().then(() => { if (view === target) draw(); });
}

/** Pre-login (or setup) reading of help and legal pages in the dialog. */
function openInfoDialog(target) {
  if (!window.SmartTechInfo) return;
  const dlg = $('#dlg');
  const f = $('#dlgForm');
  clearDlgGuards(dlg);
  let current = target;
  const draw = () => {
    const { title, html } = infoContent(current);
    f.innerHTML = `<h2>${esc(title)}</h2><div class="info-dialog">${html}</div>
      <div class="actions"><button type="button" class="btn" id="infoCloseBtn">${esc(SmartTechInfo.ui('close'))}</button></div>`;
    $('#infoCloseBtn').onclick = () => $('#dlg').close();
    f.onsubmit = e => e.preventDefault();
    f.querySelectorAll('[data-help-topic]').forEach(b => b.onclick = e => {
      e.preventDefault();
      current = b.dataset.helpTopic ? `help/${b.dataset.helpTopic}` : 'help';
      draw();
    });
    f.querySelectorAll('[data-info-link]').forEach(b => b.onclick = e => {
      e.preventDefault();
      e.stopPropagation();
      current = b.dataset.infoLink;
      draw();
    });
    bindHelpSearch(f, draw);
  };
  draw();
  if (!$('#dlg').open) $('#dlg').showModal();
  if (!appVersionLabel) loadAppVersion().then(() => { if ($('#dlg').open) draw(); });
}

document.addEventListener('click', e => {
  const topicBtn = e.target.closest('#view [data-help-topic]');
  if (topicBtn) {
    e.preventDefault();
    go(topicBtn.dataset.helpTopic ? `help/${topicBtn.dataset.helpTopic}` : 'help');
    return;
  }
  const link = e.target.closest('[data-info-link]');
  if (!link || link.closest('#dlgForm .info-dialog, #dlgForm .actions')) return;
  e.preventDefault();
  if (S.me && !$('#app').hidden) {
    if ($('#dlg').open) $('#dlg').close();
    go(link.dataset.infoLink);
  } else {
    openInfoDialog(link.dataset.infoLink);
  }
});

/* ---------- Предложения и обсуждения проекта (v1.7.0) ---------- */
const SUG_STATUS = {pending:'Ожидает', under_review:'На рассмотрении', accepted:'Принято', rejected:'Отклонено', implemented:'Реализовано'};
const DISC_STATUS = {open:'Открыто', closed:'Закрыто'};
const DSTAT_CLS = {pending:'b-mute', under_review:'b-warn', accepted:'', rejected:'b-bad', implemented:'b-ok', open:'', closed:'b-mute'};
const DISC_KIND = {suggestion:'Предложение', discussion:'Обсуждение'};
const discStatusLabel = s => SUG_STATUS[s] || DISC_STATUS[s] || s;
const discFilter = { kind: '', status: '', q: '' };
const projectMembersCache = new Map();
const memberNames = new Map();
const mentionUsersCache = new Map();
function cacheMentionUser(u) {
  if (!u) return;
  const id = Number(u.id || u.userId);
  if (!Number.isInteger(id) || id <= 0) return;
  const prev = mentionUsersCache.get(id) || {};
  mentionUsersCache.set(id, {
    ...prev,
    id,
    name: u.name || prev.name || '',
    title: u.title !== undefined ? u.title : (prev.title || ''),
    access: u.access || prev.access || '',
    email: u.email !== undefined ? u.email : (prev.email || ''),
    gender: u.gender || prev.gender || 'unspecified',
    nationality: u.nationality !== undefined ? u.nationality : (prev.nationality || ''),
    avatarVersion: Number(u.avatarVersion ?? prev.avatarVersion ?? 0),
  });
  if (u.name) memberNames.set(id, u.name);
}
const personName = id => user(id)?.name || mentionUsersCache.get(id)?.name || memberNames.get(id) || '';
const discIco = inner => `<svg class="ui-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const ICO_REPLY = '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>';
const ICO_CLIP = '<path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>';

function projectTabs(p, active) {
  const tab = (key, label, target) => `<button type="button" role="tab" aria-selected="${active === key}" class="${active === key ? 'active' : ''}" data-act="nav" data-view="${target}">${esc(label)}</button>`;
  return `<div class="proj-tabs" role="tablist">${tab('overview', 'Обзор проекта', `project/${p.id}`)}${tab('discussions', 'Предложения и обсуждения', `project/${p.id}/discussions`)}</div>`;
}

async function projectMembers(projectId) {
  if (projectMembersCache.has(projectId)) return projectMembersCache.get(projectId);
  const list = await api('GET', `/api/projects/${projectId}/members`).catch(() => []);
  const all = Array.isArray(list) ? list : [];
  for (const m of all) cacheMentionUser(m);
  const members = all.filter(m => m.userId !== S.me?.id);
  projectMembersCache.set(projectId, members);
  return members;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Plain text -> safe HTML with line breaks and clickable @mentions of resolved employees (single-pass regex avoids nesting). */
function renderMentionBodyHtml(text, mentionIds = [], extraUsers = []) {
  for (const u of extraUsers) cacheMentionUser(u);
  const raw = String(text || '');
  const extraById = new Map();
  const targetsByName = new Map();
  const pushTarget = (id, name) => {
    if (!id || !name) return;
    const key = name.toLowerCase();
    const list = targetsByName.get(key) || [];
    if (!list.some(entry => entry.id === id)) list.push({ id, name });
    targetsByName.set(key, list);
  };
  for (const u of extraUsers) {
    const id = Number(u?.id || u?.userId);
    const name = u?.name || '';
    if (id && name) extraById.set(id, { id, name });
  }
  for (const rawId of mentionIds) {
    const id = Number(rawId);
    const name = extraById.get(id)?.name || personName(id);
    pushTarget(id, name);
  }
  for (const u of extraById.values()) pushTarget(u.id, u.name);
  if (!targetsByName.size) return esc(raw).replace(/\n/g, '<br>');

  const sorted = [...targetsByName.values()]
    .map(list => list[0])
    .sort((a, b) => b.name.length - a.name.length);
  const pattern = sorted.map(x => '@' + escapeRegExp(x.name)).join('|');
  const re = new RegExp(`(${pattern})(?![\\p{L}\\p{N}_])`, 'giu');
  const nameCursor = new Map();
  let out = '';
  let last = 0;
  for (const match of raw.matchAll(re)) {
    const idx = match.index ?? 0;
    const hit = match[0];
    const key = hit.slice(1).toLowerCase();
    const list = targetsByName.get(key) || [];
    const usedIdx = nameCursor.get(key) || 0;
    const entry = list.length ? list[Math.min(usedIdx, list.length - 1)] : null;
    if (entry) nameCursor.set(key, usedIdx + 1);
    out += esc(raw.slice(last, idx)).replace(/\n/g, '<br>');
    if (entry) {
      out += `<button type="button" class="mention mention-tag" data-mention-uid="${entry.id}" data-no-translate>@${esc(entry.name)}</button>`;
    } else {
      out += esc(hit);
    }
    last = idx + hit.length;
  }
  out += esc(raw.slice(last)).replace(/\n/g, '<br>');
  return out;
}

/** Plain text -> safe HTML with line breaks and clickable @mentions of the given employees. */
function discBodyHtml(text, mentionIds = [], extraUsers = []) {
  return renderMentionBodyHtml(text, mentionIds, extraUsers);
}

function openMentionProfileCard(userId) {
  const uid = Number(userId);
  if (!uid) return;
  const u = user(uid) || mentionUsersCache.get(uid);
  if (!u) return;

  let dlgEl = $('#mentionCardDlg');
  if (!dlgEl) {
    dlgEl = document.createElement('dialog');
    dlgEl.id = 'mentionCardDlg';
    dlgEl.className = 'mention-card-dlg';
    document.body.appendChild(dlgEl);
  }
  dlgEl.onclick = ev => { if (ev.target === dlgEl) dlgEl.close(); };

  const tr = s => AppI18n.translate(s);
  const canBoard = canOpenView('board');
  const roleLabel = u.access ? (ACCESS[u.access] || u.access) : '';
  dlgEl.innerHTML = `
    <div class="mc-wrap">
      <div class="mc-head">
        ${avatarHtml(u)}
        <div class="mc-meta">
          <h3 data-no-translate><span>${esc(u.name)}</span>${flagHtml(u, { size: 14 })}</h3>
          ${u.title ? `<div class="sub" data-no-translate>${esc(u.title)}</div>` : ''}
        </div>
      </div>
      <div class="mc-rows">
        ${roleLabel ? `<div class="mc-row"><span>${esc(tr('Роль'))}</span><b>${esc(tr(roleLabel))}</b></div>` : ''}
        ${u.email ? `<div class="mc-row"><span>Email</span><b><a class="link" href="mailto:${esc(u.email)}">${esc(u.email)}</a></b></div>` : ''}
        ${u.nationality ? `<div class="mc-row"><span>${esc(tr('Гражданство / регион'))}</span><span>${flagHtml(u, { size: 13 })} ${esc(countryLabel(u.nationality))}</span></div>` : ''}
      </div>
      <div class="actions">
        ${canBoard ? `<button type="button" class="btn sm primary" id="mcViewTasksBtn">${esc(tr('Задачи сотрудника'))}</button>` : ''}
        <button type="button" class="btn sm" id="mcCloseBtn">${esc(tr('Закрыть'))}</button>
      </div>
    </div>`;

  dlgEl.querySelector('#mcCloseBtn')?.addEventListener('click', () => dlgEl.close());
  dlgEl.querySelector('#mcViewTasksBtn')?.addEventListener('click', () => {
    dlgEl.close();
    if ($('#dlg')?.open) $('#dlg').close();
    boardFilter.assignee = String(uid);
    boardFilter.project = '';
    go('board');
  });
  if (!dlgEl.open) dlgEl.showModal();
}

/**
 * Searchable @mention dropdown helper attached cleanly to any comment/discussion textarea.
 * Supports multiple mentions per comment, keyboard navigation, touch selection, and zero inline HTML styles.
 */
function attachMentionAutocomplete({ textarea, chipsEl = null, getCandidates, onMentionsChange = null, maxMentions = 20 }) {
  if (!textarea) return { getMentionIds: () => [], reset: () => {}, addMention: () => {} };
  const parent = textarea.parentElement;
  let host = parent;
  if (!parent.classList.contains('mention-field')) {
    host = document.createElement('div');
    host.className = 'mention-field';
    parent.insertBefore(host, textarea);
    host.appendChild(textarea);
  }
  const menu = document.createElement('div');
  menu.className = 'mention-menu';
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;
  host.appendChild(menu);

  const selected = new Map();
  let cachedList = null;
  let loadPromise = null;
  let filtered = [];
  let activeIdx = 0;
  let activeMatch = null;
  const tr = s => AppI18n.translate(s);

  const loadCandidates = async () => {
    if (cachedList) return cachedList;
    if (!loadPromise) {
      loadPromise = Promise.resolve()
        .then(() => getCandidates())
        .then(list => {
          const clean = (Array.isArray(list) ? list : []).filter(u => u && u.id && u.name);
          clean.forEach(cacheMentionUser);
          cachedList = clean;
          return clean;
        })
        .catch(() => []);
    }
    return loadPromise;
  };

  const syncFromText = () => {
    const val = textarea.value || '';
    let changed = false;
    const byName = new Map();
    for (const [id, name] of selected.entries()) {
      const key = String(name || '').toLowerCase();
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push({ id, name });
    }
    for (const group of byName.values()) {
      const needle = `@${group[0].name}`;
      const matches = needle.length > 1
        ? val.match(new RegExp(escapeRegExp(needle), 'g'))
        : null;
      const count = matches ? matches.length : 0;
      while (group.length > count) {
        const extra = group.pop();
        selected.delete(extra.id);
        changed = true;
      }
    }
    if (changed) drawChips();
  };

  const drawChips = () => {
    if (chipsEl) {
      chipsEl.innerHTML = [...selected.entries()].map(([id, name]) =>
        `<span class="chip">@<span data-no-translate>${esc(name)}</span><button type="button" class="chip-x" data-rm-mention="${id}" aria-label="${esc(tr('Убрать'))}">×</button></span>`
      ).join('');
      chipsEl.querySelectorAll('[data-rm-mention]').forEach(b => {
        b.onclick = () => {
          selected.delete(Number(b.dataset.rmMention));
          drawChips();
          onMentionsChange?.([...selected.keys()]);
        };
      });
    }
    onMentionsChange?.([...selected.keys()]);
  };

  const closeMenu = () => {
    menu.hidden = true;
    menu.innerHTML = '';
    filtered = [];
    activeMatch = null;
  };

  const chooseCandidate = item => {
    if (!item || !item.id || !item.name) return;
    if (!selected.has(item.id) && selected.size >= maxMentions) {
      toast(`Не более ${maxMentions} упоминаний`, true);
      closeMenu();
      return;
    }
    selected.set(item.id, item.name);
    cacheMentionUser(item);
    const val = textarea.value;
    if (activeMatch) {
      const before = val.slice(0, activeMatch.start);
      const after = val.slice(activeMatch.end);
      const inserted = `@${item.name} `;
      textarea.value = before + inserted + after;
      const nextPos = before.length + inserted.length;
      textarea.focus();
      textarea.setSelectionRange(nextPos, nextPos);
    } else {
      const pos = textarea.selectionStart ?? val.length;
      const ins = (pos > 0 && !/\s$/.test(val.slice(0, pos)) ? ' ' : '') + `@${item.name} `;
      textarea.value = val.slice(0, pos) + ins + val.slice(pos);
      const nextPos = pos + ins.length;
      textarea.focus();
      textarea.setSelectionRange(nextPos, nextPos);
    }
    closeMenu();
    drawChips();
  };

  const renderMenu = () => {
    if (!activeMatch) { closeMenu(); return; }
    if (!filtered.length) {
      menu.innerHTML = `<div class="mention-empty">${esc(tr('Подходящие сотрудники не найдены'))}</div>`;
      menu.hidden = false;
      return;
    }
    if (activeIdx >= filtered.length) activeIdx = 0;
    const nameCounts = new Map();
    for (const u of (cachedList || filtered)) {
      const k = String(u.name || '').trim().toLowerCase();
      nameCounts.set(k, (nameCounts.get(k) || 0) + 1);
    }
    menu.innerHTML = filtered.map((u, idx) => {
      const isDup = (nameCounts.get(String(u.name || '').trim().toLowerCase()) || 0) > 1;
      const subParts = [u.title || '', isDup ? (u.email || `#${u.id}`) : ''].filter(Boolean);
      return `
      <button type="button" class="mention-opt ${idx === activeIdx ? 'is-active' : ''}" role="option" aria-selected="${idx === activeIdx}" data-m-idx="${idx}">
        ${avatarHtml(u, 'xs')}
        <span class="mention-opt-main">
          <b data-no-translate>${esc(u.name)}</b>
          ${subParts.length ? `<small data-no-translate>${esc(subParts.join(' · '))}</small>` : ''}
        </span>
        ${flagHtml(u, { size: 12 })}
      </button>`;
    }).join('');
    menu.hidden = false;
    menu.querySelectorAll('[data-m-idx]').forEach(btn => {
      btn.addEventListener('pointerdown', ev => ev.preventDefault());
      btn.addEventListener('click', ev => {
        ev.preventDefault();
        chooseCandidate(filtered[Number(btn.dataset.mIdx)]);
      });
    });
  };

  const updateTrigger = async () => {
    if (!textarea.isConnected) return;
    syncFromText();
    const pos = textarea.selectionStart ?? 0;
    const beforeCursor = textarea.value.slice(0, pos);
    const m = /(?:^|[\s([{"'«])@([^\n@]{0,40})$/.exec(beforeCursor);
    if (!m) { closeMenu(); return; }
    const query = m[1];
    const start = pos - query.length - 1;
    activeMatch = { start, end: pos, query };
    const list = await loadCandidates();
    if (!textarea.isConnected || !activeMatch) return;
    const ql = query.trim().toLowerCase();
    filtered = list
      .filter(u => !ql || String(u.name).toLowerCase().includes(ql) || String(u.title || '').toLowerCase().includes(ql))
      .slice(0, 12);
    activeIdx = 0;
    renderMenu();
  };

  textarea.addEventListener('input', updateTrigger);
  textarea.addEventListener('click', updateTrigger);
  textarea.addEventListener('keydown', ev => {
    if (menu.hidden) return;
    if (ev.key === 'ArrowDown' && filtered.length) {
      ev.preventDefault();
      activeIdx = (activeIdx + 1) % filtered.length;
      renderMenu();
    } else if (ev.key === 'ArrowUp' && filtered.length) {
      ev.preventDefault();
      activeIdx = (activeIdx - 1 + filtered.length) % filtered.length;
      renderMenu();
    } else if ((ev.key === 'Enter' || ev.key === 'Tab') && filtered.length) {
      ev.preventDefault();
      ev.stopPropagation();
      chooseCandidate(filtered[activeIdx] || filtered[0]);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeMenu();
    }
  });

  const onDocPointer = ev => {
    if (!menu.isConnected) {
      document.removeEventListener('pointerdown', onDocPointer, true);
      return;
    }
    if (!host.contains(ev.target)) closeMenu();
  };
  document.addEventListener('pointerdown', onDocPointer, true);

  return {
    getMentionIds: () => [...selected.keys()],
    addMention(item) {
      if (!item || !item.id || !item.name) return;
      if (!selected.has(item.id) && selected.size >= maxMentions) {
        toast(`Не более ${maxMentions} упоминаний`, true);
        return;
      }
      selected.set(item.id, item.name);
      cacheMentionUser(item);
      if (!textarea.value.includes(`@${item.name}`)) {
        const pos = textarea.selectionStart ?? textarea.value.length;
        const ins = (pos > 0 && !/\s$/.test(textarea.value.slice(0, pos)) ? ' ' : '') + `@${item.name} `;
        textarea.value = textarea.value.slice(0, pos) + ins + textarea.value.slice(pos);
      }
      drawChips();
      textarea.focus();
    },
    reset() {
      selected.clear();
      closeMenu();
      drawChips();
    },
    destroy() {
      document.removeEventListener('pointerdown', onDocPointer, true);
      closeMenu();
    },
  };
}

function attachmentListHtml(list) {
  if (!list.length) return '';
  return `<div class="disc-files">${list.map(a => a.available
    ? `<button type="button" class="disc-file" data-disc-dl="${a.fileId}">${discIco(ICO_CLIP)}<span data-no-translate>${esc(a.name)}</span><span class="sub">${esc(fmtBytes(a.sizeBytes))}</span></button>`
    : `<span class="disc-file disabled">${discIco(ICO_CLIP)}<span data-no-translate>${esc(a.name)}</span><span class="sub">${esc(AppI18n.translate('Файл удалён'))}</span></span>`).join('')}</div>`;
}

/** Text + mentions + attachments editor used for new topics and replies. */
function composerHtml(prefix, { placeholder = 'Текст', rows = 4 } = {}) {
  return `<div class="composer" id="${prefix}Composer">
    <textarea id="${prefix}Body" rows="${rows}" maxlength="10000" placeholder="${esc(AppI18n.translate(placeholder))}"></textarea>
    <div class="st-voice-host" id="${prefix}VoiceHost" hidden></div>
    <div class="composer-tools">
      <select id="${prefix}Mention" aria-label="${esc(AppI18n.translate('Упомянуть сотрудника'))}"><option value="">@ ${esc(AppI18n.translate('Упомянуть сотрудника'))}</option></select>
      <label class="btn sm composer-attach">${discIco(ICO_CLIP)}<span>${esc(AppI18n.translate('Прикрепить файлы'))}</span><input type="file" id="${prefix}Files" multiple hidden></label>
      <button type="button" class="btn sm st-voice-btn st-voice-pill-btn" id="${prefix}Voice"></button>
    </div>
    <div class="composer-chips" id="${prefix}Chips"></div>
  </div>`;
}
function bindComposer(root, prefix, projectId) {
  const state = { mentions: [], files: [] };
  const body = root.querySelector(`#${prefix}Body`);
  const sel = root.querySelector(`#${prefix}Mention`);
  const chips = root.querySelector(`#${prefix}Chips`);
  const fileInput = root.querySelector(`#${prefix}Files`);
  const voiceCtrl = window.SmartTechVoiceInput?.attach?.({
    button: root.querySelector(`#${prefix}Voice`),
    textarea: body,
    statusHost: root.querySelector(`#${prefix}VoiceHost`),
    toast,
    compact: false,
  });
  const drawChips = () => {
    chips.innerHTML = [
      ...state.mentions.map(id => `<span class="chip">@<span data-no-translate>${esc(personName(id) || id)}</span><button type="button" class="chip-x" data-rm-mention="${id}" aria-label="${esc(AppI18n.translate('Убрать'))}">×</button></span>`),
      ...state.files.map((f, i) => `<span class="chip">${discIco(ICO_CLIP)}<span data-no-translate>${esc(f.name)}</span><button type="button" class="chip-x" data-rm-file="${i}" aria-label="${esc(AppI18n.translate('Убрать'))}">×</button></span>`),
    ].join('');
    chips.querySelectorAll('[data-rm-mention]').forEach(b => b.onclick = () => { state.mentions = state.mentions.filter(id => id !== Number(b.dataset.rmMention)); drawChips(); });
    chips.querySelectorAll('[data-rm-file]').forEach(b => b.onclick = () => { state.files.splice(Number(b.dataset.rmFile), 1); drawChips(); });
  };
  projectMembers(projectId).then(members => {
    if (!sel.isConnected) return;
    sel.insertAdjacentHTML('beforeend', members.map(m => `<option value="${m.userId}" data-no-translate>${esc(m.name)}</option>`).join(''));
    sel.disabled = !members.length;
  });
  sel.onchange = () => {
    const id = Number(sel.value);
    sel.value = '';
    if (!id || state.mentions.includes(id)) return;
    if (state.mentions.length >= 20) { toast('Не более 20 упоминаний', true); return; }
    state.mentions.push(id);
    const name = personName(id);
    if (name && !body.value.includes('@' + name)) {
      const pos = body.selectionStart ?? body.value.length;
      const ins = (pos > 0 && !/\s$/.test(body.value.slice(0, pos)) ? ' ' : '') + '@' + name + ' ';
      body.value = body.value.slice(0, pos) + ins + body.value.slice(pos);
    }
    drawChips();
    body.focus();
  };
  fileInput.onchange = () => {
    for (const f of fileInput.files) {
      if (state.files.length >= 10) { toast('Не более 10 файлов в сообщении', true); break; }
      state.files.push(f);
    }
    fileInput.value = '';
    drawChips();
  };
  return {
    body: () => body.value.trim(),
    mentionIds: () => [...state.mentions],
    async uploadFiles(onStatus) {
      const ids = [];
      for (const [i, f] of state.files.entries()) {
        onStatus?.(`${AppI18n.translate('Загрузка файлов')} ${i + 1}/${state.files.length}`);
        const res = await uploadFileStream(f, { projectId });
        if (!res?.id) throw new Error('Ошибка загрузки файла');
        ids.push(Number(res.id));
      }
      return ids;
    },
    reset() { voiceCtrl?.stop?.(); body.value = ''; state.mentions = []; state.files = []; drawChips(); },
  };
}

function openDiscussionForm(p, kind) {
  const dlg = $('#dlg');
  const f = $('#dlgForm');
  clearDlgGuards(dlg);
  const isSug = kind === 'suggestion';
  f.innerHTML = `<h2>${esc(AppI18n.translate(isSug ? 'Новое предложение' : 'Новое обсуждение'))}</h2>
    <div class="fgrid">
      <label class="full">${esc(AppI18n.translate('Заголовок'))} *<input id="ndTitle" maxlength="200" autocomplete="off"></label>
      <div class="full">${composerHtml('nd', { placeholder: isSug ? 'Опишите идею и ожидаемую пользу' : 'Опишите тему обсуждения', rows: 6 })}</div>
    </div>
    <div class="form-error" id="fErr"></div>
    <div class="actions"><button type="button" class="btn" id="fCancel">${esc(AppI18n.translate('Отмена'))}</button>
      <button type="submit" class="btn primary" id="fSave">${esc(AppI18n.translate('Опубликовать'))}</button></div>`;
  const composer = bindComposer(f, 'nd', p.id);
  let saved = false;
  const requestClose = () => {
    const hasText = Boolean($('#ndTitle')?.value.trim() || composer.body().trim());
    if (!saved && hasText && !confirm(AppI18n.translate('Есть несохранённые изменения. Закрыть окно без сохранения?'))) return;
    dlg.close();
  };
  dlg._requestClose = requestClose;
  dlg._onEscapeCancel = ev => { ev.preventDefault(); requestClose(); };
  $('#fCancel').onclick = requestClose;
  f.onsubmit = async e => {
    e.preventDefault();
    const title = $('#ndTitle').value.trim();
    const err = $('#fErr');
    if (title.length < 3) { err.textContent = AppI18n.translate('Заголовок должен содержать не менее 3 символов'); return; }
    if (!composer.body()) { err.textContent = AppI18n.translate('Добавьте описание'); return; }
    const btn = $('#fSave'); btn.disabled = true;
    try {
      const fileIds = await composer.uploadFiles(msg => { err.textContent = msg; });
      err.textContent = '';
      const res = await api('POST', `/api/projects/${p.id}/discussions`, { kind, title, body: composer.body(), mentionIds: composer.mentionIds(), fileIds });
      saved = true;
      dlg.close();
      toast(isSug ? 'Предложение опубликовано' : 'Обсуждение создано');
      go(`project/${p.id}/discussions/${res.id}`);
    } catch (ex) {
      err.textContent = AppI18n.translate(ex.message);
    } finally { btn.disabled = false; }
  };
  SmartTechDialog.ensureCloseButton(dlg);
  dlg.showModal();
  $('#ndTitle').focus();
}

function bindDiscussionHeader(p) {
  $('#topActions').querySelectorAll('[data-disc-new]').forEach(b => b.onclick = () => openDiscussionForm(p, b.dataset.discNew));
}
const discussionHeaderActions = p => `<div class="hdr-actions">
  <button type="button" class="btn" data-disc-new="discussion">+ ${esc(AppI18n.translate('Обсуждение'))}</button>
  <button type="button" class="btn primary" data-disc-new="suggestion">+ ${esc(AppI18n.translate('Предложение'))}</button></div>`;

async function renderProjectDiscussions(p, discussionId) {
  setHeader(p.name, discussionHeaderActions(p));
  bindDiscussionHeader(p);
  if (discussionId) return renderDiscussionDetail(p, discussionId);
  const pageKey = view;
  const alive = beginPageLoad(pageKey);
  const qs = new URLSearchParams();
  if (discFilter.kind) qs.set('kind', discFilter.kind);
  if (discFilter.status) qs.set('status', discFilter.status);
  if (discFilter.q.trim()) qs.set('q', discFilter.q.trim());
  if (!$('#discList')) {
    $('#view').innerHTML = `${projectTabs(p, 'discussions')}<div class="panel empty" aria-busy="true">${esc(AppI18n.translate('Загрузка…'))}</div>`;
  }
  let data;
  try {
    data = await api('GET', `/api/projects/${p.id}/discussions?${qs}`);
  } catch (err) {
    if (alive()) $('#view').innerHTML = `${projectTabs(p, 'discussions')}<div class="panel empty">${esc(AppI18n.translate(err.message))}</div>`;
    return;
  }
  if (!alive()) return;
  const statusOpts = discFilter.kind === 'discussion' ? DISC_STATUS : discFilter.kind === 'suggestion' ? SUG_STATUS : {...SUG_STATUS, ...DISC_STATUS};
  const seg = (k, label) => `<button type="button" aria-pressed="${discFilter.kind === k}" data-disc-kind="${k}">${esc(AppI18n.translate(label))}</button>`;
  const counts = data.counts || {};
  const sugTotal = Object.keys(SUG_STATUS).reduce((n, k) => n + (counts[k] || 0), 0);
  const item = d => `<button type="button" class="disc-item" data-act="nav" data-view="project/${p.id}/discussions/${d.id}">
      <span class="disc-item-head">${badge(DISC_KIND[d.kind], d.kind === 'suggestion' ? 'b-kind-sug' : 'b-kind-disc')} ${badge(discStatusLabel(d.status), DSTAT_CLS[d.status])}${d.convertedTaskId ? ' ' + badge('Задача создана', 'b-ok') : ''}</span>
      <b class="disc-item-title" data-no-translate>${esc(d.title)}</b>
      <span class="disc-item-meta">${(() => {
        const au = user(d.authorId) || (d.authorName ? { id: d.authorId, name: d.authorName, gender: d.authorGender, nationality: d.authorNationality, avatarVersion: d.authorAvatarVersion } : null);
        return au ? `<span class="who" data-no-translate title="${esc(au.name)}">${avatarHtml(au)}<span class="who-name" title="${esc(au.name)}">${esc(au.name)}</span>${flagHtml(au)}</span>` : `<span class="who" data-no-translate>${esc(d.authorName || '—')}</span>`;
      })()}
        <span>${esc(fmtDateTime(d.lastActivityAt || d.createdAt))}</span>
        <span class="disc-count" title="${esc(AppI18n.translate('Ответы'))}">${discIco(ICO_REPLY)}${d.replyCount}</span>
        ${d.attachmentCount ? `<span class="disc-count" title="${esc(AppI18n.translate('Файлы'))}">${discIco(ICO_CLIP)}${d.attachmentCount}</span>` : ''}</span>
    </button>`;
  $('#view').innerHTML = `${projectTabs(p, 'discussions')}
    ${sugTotal ? `<div class="disc-stats">${Object.entries(SUG_STATUS).map(([k, label]) => `<button type="button" class="disc-stat ${discFilter.status === k ? 'active' : ''}" data-disc-status="${k}"><b>${counts[k] || 0}</b><span>${esc(AppI18n.translate(label))}</span></button>`).join('')}</div>` : ''}
    <div class="filters disc-filters">
      <div class="seg" role="group" aria-label="${esc(AppI18n.translate('Тип'))}">${seg('', 'Все')}${seg('suggestion', 'Предложения')}${seg('discussion', 'Обсуждения')}</div>
      <select id="discStatus" aria-label="${esc(AppI18n.translate('Статус'))}"><option value="">${esc(AppI18n.translate('Все статусы'))}</option>${Object.entries(statusOpts).map(([k, v]) => `<option value="${k}" ${discFilter.status === k ? 'selected' : ''}>${esc(AppI18n.translate(v))}</option>`).join('')}</select>
      <input id="discQ" type="search" placeholder="${esc(AppI18n.translate('Поиск по заголовку и тексту'))}" value="${esc(discFilter.q)}" autocomplete="off">
    </div>
    <div class="panel disc-list" id="discList">${data.discussions.length ? data.discussions.map(item).join('')
      : `<div class="empty">${esc(AppI18n.translate(discFilter.kind || discFilter.status || discFilter.q ? 'Ничего не найдено' : 'Пока нет предложений и обсуждений. Поделитесь первой идеей!'))}</div>`}</div>`;
  const rerender = () => renderProjectDiscussions(p);
  $('#view').querySelectorAll('[data-disc-kind]').forEach(b => b.onclick = () => {
    discFilter.kind = b.dataset.discKind;
    if (discFilter.kind === 'discussion' && SUG_STATUS[discFilter.status]) discFilter.status = '';
    if (discFilter.kind === 'suggestion' && DISC_STATUS[discFilter.status]) discFilter.status = '';
    rerender();
  });
  $('#view').querySelectorAll('[data-disc-status]').forEach(b => b.onclick = () => {
    discFilter.status = discFilter.status === b.dataset.discStatus ? '' : b.dataset.discStatus;
    rerender();
  });
  $('#discStatus').onchange = e => { discFilter.status = e.target.value; rerender(); };
  let qTimer;
  $('#discQ').oninput = e => {
    clearTimeout(qTimer);
    qTimer = setTimeout(async () => {
      discFilter.q = e.target.value;
      const pos = e.target.selectionStart;
      await rerender();
      const el = $('#discQ');
      if (el) { el.focus(); el.setSelectionRange(pos, pos); }
    }, 250);
  };
}

async function renderDiscussionDetail(p, discussionId) {
  const pageKey = view;
  const alive = beginPageLoad(pageKey);
  if (!$('#discDetail')) {
    $('#view').innerHTML = `${projectTabs(p, 'discussions')}<div class="panel empty" aria-busy="true">${esc(AppI18n.translate('Загрузка…'))}</div>`;
  }
  let data;
  try {
    await projectMembers(p.id);
    data = await api('GET', `/api/discussions/${discussionId}`);
  } catch (err) {
    if (alive()) $('#view').innerHTML = `${projectTabs(p, 'discussions')}<div class="panel empty">${esc(AppI18n.translate(err.message))}</div>`;
    return;
  }
  if (!alive()) return;
  const d = data.discussion;
  if (d.projectId !== p.id) { go(`project/${d.projectId}/discussions/${d.id}`); return; }
  const topFiles = data.attachments.filter(a => !a.replyId);
  const filesByReply = new Map();
  for (const a of data.attachments) if (a.replyId) filesByReply.set(a.replyId, [...(filesByReply.get(a.replyId) || []), a]);
  const isSug = d.kind === 'suggestion';
  const statuses = isSug ? SUG_STATUS : DISC_STATUS;
  const closed = !isSug && d.status === 'closed';
  const task = d.convertedTaskId ? S.tasks.find(t => t.id === d.convertedTaskId) : null;
  const eventText = e => {
    if (e.event === 'created') return AppI18n.translate(isSug ? 'Предложение создано' : 'Обсуждение создано');
    if (e.event === 'converted') return AppI18n.translate('Преобразовано в задачу');
    return `${AppI18n.translate(discStatusLabel(e.fromStatus))} → ${AppI18n.translate(discStatusLabel(e.toStatus))}`;
  };
  const authorLine = (uid, name, at, extraUser = null) => {
    const au = user(uid) || extraUser || (name ? { id: uid, name } : null);
    return `<span class="who" data-no-translate title="${esc(au?.name || name || '')}">${au ? `${avatarHtml(au)}<span class="who-name" title="${esc(au.name || name)}">${esc(au.name || name)}</span>${flagHtml(au)}` : esc(name || AppI18n.translate('Удалённый пользователь'))}</span><span class="sub">${esc(fmtDateTime(at))}</span>`;
  };
  $('#view').innerHTML = `${projectTabs(p, 'discussions')}
    <div class="disc-detail" id="discDetail">
      <button type="button" class="link disc-back" data-act="nav" data-view="project/${p.id}/discussions">← ${esc(AppI18n.translate('Все предложения и обсуждения'))}</button>
      <article class="panel disc-main">
        <div class="disc-item-head">${badge(DISC_KIND[d.kind], isSug ? 'b-kind-sug' : 'b-kind-disc')} ${badge(discStatusLabel(d.status), DSTAT_CLS[d.status])}</div>
        <h2 class="disc-title" data-no-translate>${esc(d.title)}</h2>
        <div class="disc-author">${authorLine(d.authorId, d.authorName, d.createdAt, { id: d.authorId, name: d.authorName, gender: d.authorGender, nationality: d.authorNationality, avatarVersion: d.authorAvatarVersion })}</div>
        <div class="disc-body" data-no-translate>${discBodyHtml(d.body, d.mentionIds, data.mentionUsers || [])}</div>
        ${attachmentListHtml(topFiles)}
        ${d.convertedTaskId ? `<div class="disc-task">${badge('Задача создана', 'b-ok')} ${task ? `<button type="button" class="link" data-act="edit-task" data-id="${task.id}" data-no-translate>${esc(task.title)}</button>` : `<span class="sub">#${d.convertedTaskId}</span>`}</div>` : ''}
        ${data.canManage ? `<div class="disc-manage">
          <label>${esc(AppI18n.translate('Статус'))}<select id="dStatus">${Object.entries(statuses).map(([k, v]) => `<option value="${k}" ${d.status === k ? 'selected' : ''}>${esc(AppI18n.translate(v))}</option>`).join('')}</select></label>
          <label class="grow">${esc(AppI18n.translate('Комментарий к решению'))}<input id="dStatusNote" maxlength="1000" autocomplete="off"></label>
          <button type="button" class="btn" id="dStatusSave">${esc(AppI18n.translate('Сохранить статус'))}</button>
          ${isSug && data.canConvert && d.status === 'accepted' && !d.convertedTaskId ? `<button type="button" class="btn primary" id="dConvert">${esc(AppI18n.translate('Создать задачу'))}</button>` : ''}
        </div>` : ''}
        ${isSug && data.canManage && !d.convertedTaskId && d.status !== 'accepted' && data.canConvert ? `<div class="hint">${esc(AppI18n.translate('Чтобы создать задачу, сначала примите предложение.'))}</div>` : ''}
      </article>
      <section class="panel">
        <h2>${esc(AppI18n.translate('Ответы'))} <span class="muted">${data.replies.length}</span></h2>
        <div class="disc-replies">${data.replies.length ? data.replies.map(r => `<div class="comment disc-reply">
            <div class="h">${authorLine(r.authorId, r.authorName, r.createdAt)}</div>
            <div class="b" data-no-translate>${discBodyHtml(r.body, r.mentionIds, data.mentionUsers || [])}</div>
            ${attachmentListHtml(filesByReply.get(r.id) || [])}
          </div>`).join('') : `<div class="sub">${esc(AppI18n.translate('Ответов пока нет'))}</div>`}</div>
        ${closed ? `<div class="hint">${esc(AppI18n.translate('Обсуждение закрыто: новые ответы не принимаются.'))}</div>` : `<form id="replyForm" class="disc-reply-form" novalidate>
          ${composerHtml('rp', { placeholder: 'Ваш ответ', rows: 3 })}
          <div class="form-error" id="rpErr"></div>
          <div class="actions"><button type="submit" class="btn primary" id="rpSend">${esc(AppI18n.translate('Ответить'))}</button></div>
        </form>`}
      </section>
      <section class="panel">
        <h2>${esc(AppI18n.translate('История'))}</h2>
        <ol class="disc-history">${data.events.map(e => `<li><span class="disc-hist-dot"></span><div><b>${esc(eventText(e))}</b>
          ${e.note ? `<div class="disc-hist-note" data-no-translate>${esc(e.note)}</div>` : ''}
          <div class="sub"><span data-no-translate>${esc(e.actorName || '—')}</span> · ${esc(fmtDateTime(e.createdAt))}</div></div></li>`).join('')}</ol>
      </section>
    </div>`;
  const rerender = () => renderDiscussionDetail(p, d.id);
  $('#view').querySelectorAll('[data-disc-dl]').forEach(b => b.onclick = () => downloadSharedFile(Number(b.dataset.discDl)));
  if ($('#dStatusSave')) $('#dStatusSave').onclick = async () => {
    const btn = $('#dStatusSave'); btn.disabled = true;
    try {
      await api('PUT', `/api/discussions/${d.id}/status`, { status: $('#dStatus').value, note: $('#dStatusNote').value.trim() });
      toast('Статус обновлён');
      await rerender();
    } catch (err) { toast(err.message, true); btn.disabled = false; }
  };
  if ($('#dConvert')) $('#dConvert').onclick = async () => {
    const members = await projectMembers(p.id);
    const people = [{id: S.me.id, name: S.me.name}, ...members.map(m => ({id: m.userId, name: m.name}))]
      .filter((u, i, arr) => arr.findIndex(x => x.id === u.id) === i);
    const assignees = [{value: '', label: '— Не назначен —'}, ...people.map(u => ({value: u.id, label: u.name}))];
  openForm({
    title: 'Создать задачу из предложения',
    fields: [
      {name: 'title', label: 'Название задачи', required: true, full: true},
      {name: 'priority', label: 'Приоритет', type: 'select', options: opts(PRIO), default: 'medium'},
      {name: 'assigneeId', label: 'Исполнитель', type: 'select', options: assignees},
      {name: 'due', label: 'Срок (дата и время)', type: 'datetime-split', full: true},
    ],
      values: {title: d.title},
      onSave: async v => {
        const res = await api('POST', `/api/discussions/${d.id}/convert`, {
          title: v.title, priority: v.priority, assigneeId: v.assigneeId ? Number(v.assigneeId) : null, due: v.due || null,
        });
        if (res?.taskId) toast('Задача создана');
      },
    });
  };
  const form = $('#replyForm');
  if (form) {
    const composer = bindComposer(form, 'rp', p.id);
    form.onsubmit = async e => {
      e.preventDefault();
      const err = $('#rpErr');
      if (!composer.body()) { err.textContent = AppI18n.translate('Введите текст ответа'); return; }
      const btn = $('#rpSend'); btn.disabled = true;
      try {
        const fileIds = await composer.uploadFiles(msg => { err.textContent = msg; });
        await api('POST', `/api/discussions/${d.id}/replies`, { body: composer.body(), mentionIds: composer.mentionIds(), fileIds });
        composer.reset();
        err.textContent = '';
        await rerender();
      } catch (ex) {
        err.textContent = AppI18n.translate(ex.message);
        btn.disabled = false;
      }
    };
  }
}

function bindSearch(sel, set, rerender, { debounceMs = 0 } = {}) {
  const inp = $(sel);
  if (!inp) return;
  let timer = null;
  inp.oninput = e => {
    set(e.target.value);
    const pos = e.target.selectionStart;
    const run = () => {
      const restore = () => {
        const el = $(sel);
        if (!el || !el.isConnected) return;
        el.focus();
        try { if (pos !== null) el.setSelectionRange(pos, pos); } catch { /* ignore */ }
      };
      const res = rerender();
      if (res && typeof res.then === 'function') res.then(restore, () => {});
      else restore();
    };
    if (debounceMs > 0) {
      clearTimeout(timer);
      timer = setTimeout(run, debounceMs);
    } else {
      run();
    }
  };
}

/* ---------- Доска ---------- */
function approvalBadge(t) {
  const st = t.approvalStage || 'none';
  if (st === 'none') return '';
  return badge(APPROVAL_STAGE_LABEL[st] || st, APPROVAL_STAGE_CLS[st] || '');
}

function taskCard(t) {
  const a = user(t.assigneeId);
  const isTicket = t.workflowType === 'ticket' || (t.approvalStage && t.approvalStage !== 'none');
  const clTot = Number(t.checklistTotal || 0);
  const clDone = Number(t.checklistDone || 0);
  const subCnt = Number(t.submittedCount || 0);
  const revCnt = Number(t.revisionCount || 0);
  const tw = window.SmartTechTaskWorkspace;
  return `<div class="task" data-act="edit-task" data-id="${t.id}" ${canEditTask(t) ? 'draggable="true"' : ''}>
    <div class="p">${isTicket ? `<span class="ticket-code">#TK-${t.id}</span> ` : ''}${esc(project(t.projectId)?.name || '')}</div>
    <div class="t">${esc(t.title)}</div>
    <div class="m">${badge(PRIO[t.priority], PRIO_CLS[t.priority])}
      ${tw && t.workflowStatus && t.workflowStatus !== 'assigned' && t.workflowStatus !== 'in_progress' ? tw.wfBadge(t.workflowStatus) : ''}
      ${subCnt > 0 ? `<span class="badge b-warn">📤 ${subCnt}</span>` : ''}
      ${revCnt > 0 ? `<span class="badge b-bad">↩ ${revCnt}</span>` : ''}
      ${approvalBadge(t)}
      ${clTot ? `<span class="badge ${clDone === clTot ? 'b-ok' : 'b-mute'}">☑ ${clDone}/${clTot}</span>` : ''}
      ${t.due ? `<span>📅 ${esc(fmtDate(t.due))}</span>` : ''}
      ${taskDeadlineBadgesHtml(t, { compact: true })}
      ${t.estimate ? `<span>⏱ ${esc(t.estimate)} ч</span>` : ''}
      ${t.watchers?.length ? `<span title="Наблюдатели: ${esc(t.watchers.map(id => user(id)?.name).filter(Boolean).join(', '))}">👁 ${t.watchers.length}</span>` : ''}
      <span class="stack people" title="${esc(['Исполнитель: ' + (a?.name || 'не назначен'), ...(t.coassignees?.length ? ['Соисполнители: ' + t.coassignees.map(id => user(id)?.name).filter(Boolean).join(', ')] : [])].join('\n'))}">
        ${avatarHtml(a)}${flagHtml(a, { size: 12 })}${t.coassignees?.length ? `<span class="avatar more">+${t.coassignees.length}</span>` : ''}</span></div>
  </div>`;
}

function renderTaskCalendar(list) {
  const nowParts = nowPartsInTz();
  const ym = /^\d{4}-\d{2}$/.test(boardFilter.calMonth) ? boardFilter.calMonth : nowParts.date.slice(0, 7);
  boardFilter.calMonth = ym;
  const [yy, mm] = ym.split('-').map(Number);
  const firstDay = new Date(Date.UTC(yy, mm - 1, 1));
  const startDow = (firstDay.getUTCDay() + 6) % 7; // Mon=0..Sun=6
  const daysInM = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  const monthLabel = new Date(Date.UTC(yy, mm - 1, 15)).toLocaleDateString(AppI18n.locale, { month: 'long', year: 'numeric', timeZone: 'UTC' });

  const byDate = new Map();
  let datedCount = 0;
  for (const t of list) {
    const p = parseDue(t.due);
    if (!p) continue;
    datedCount++;
    if (!byDate.has(p.date)) byDate.set(p.date, []);
    byDate.get(p.date).push({ task: t, due: p });
  }
  for (const arr of byDate.values()) {
    arr.sort((a, b) => (a.due.hasTime ? a.due.time : '99:99').localeCompare(b.due.hasTime ? b.due.time : '99:99') || (PRIO_ORDER[a.task.priority] - PRIO_ORDER[b.task.priority]));
  }
  const totalCells = Math.ceil((startDow + daysInM) / 7) * 7;
  const cells = [];
  for (let i = 0; i < totalCells; i++) {
    const dayNum = i - startDow + 1;
    const dObj = new Date(Date.UTC(yy, mm - 1, dayNum));
    const ymd = `${dObj.getUTCFullYear()}-${pad(dObj.getUTCMonth() + 1)}-${pad(dObj.getUTCDate())}`;
    const inMonth = dayNum >= 1 && dayNum <= daysInM;
    const isToday = ymd === nowParts.date;
    const items = byDate.get(ymd) || [];
    cells.push(`<div class="task-cal-cell ${inMonth ? '' : 'is-out'} ${isToday ? 'is-today' : ''}">
      <div class="task-cal-day"><span>${dObj.getUTCDate()}</span>${items.length ? `<span class="badge b-mute">${items.length}</span>` : ''}</div>
      ${items.map(({ task: t, due }) => `<button type="button" class="task-cal-chip ${isOverdue(t) ? 'is-overdue' : `is-prio-${t.priority}`}" data-act="edit-task" data-id="${t.id}" title="${esc(`${t.title}${due.hasTime ? ` · ${due.time}` : ''}`)}">
        ${due.hasTime ? `<span class="task-cal-chip-time">🕒 ${esc(due.time)}</span>` : ''}
        <span class="task-cal-chip-title">${esc(t.title)}</span>
      </button>`).join('')}
    </div>`);
  }
  const dows = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
  return `<div class="panel">
    <div class="cal-head">
      <div class="hdr-actions">
        <button type="button" class="btn sm" id="calPrevBtn" title="${esc(AppI18n.translate('Предыдущий месяц'))}" aria-label="${esc(AppI18n.translate('Предыдущий месяц'))}">←</button>
        <h2 class="cal-month-title">${esc(monthLabel)}</h2>
        <button type="button" class="btn sm" id="calNextBtn" title="${esc(AppI18n.translate('Следующий месяц'))}" aria-label="${esc(AppI18n.translate('Следующий месяц'))}">→</button>
      </div>
      <button type="button" class="btn sm" id="calTodayBtn">${esc(AppI18n.translate('Сегодня'))}</button>
    </div>
    ${datedCount ? `<div class="task-cal-grid">${dows.map(d => `<div class="task-cal-dow">${esc(AppI18n.translate(d))}</div>`).join('')}${cells.join('')}</div>` : `<div class="empty">${esc(AppI18n.translate('В этом месяце нет задач со сроками'))}</div>`}
  </div>`;
}

function renderBoard() {
  const recBtn = `<button type="button" class="btn" data-act="open-recurring">${esc(AppI18n.translate('Повторяющиеся задачи'))}</button>`;
  setHeader('Доска задач', `<div class="hdr-actions">${recBtn}${hasPerm('tasks_manage') ? btnNewTask : ''}</div>`);
  const tw = window.SmartTechTaskWorkspace;
  const q = boardFilter.q.toLowerCase();
  const scopedAll = S.tasks.filter(t => (!boardFilter.project || String(t.projectId) === boardFilter.project)
    && (!boardFilter.assignee || isParticipant(t, Number(boardFilter.assignee)))
    && (!q || `${t.title} ${t.description} ${t.instructions || ''} #tk-${t.id}`.toLowerCase().includes(q)));
  const baseList = scopedAll.filter(t => !isArchivedTask(t));
  const archivedCount = scopedAll.length - baseList.length;
  const waitCount = baseList.filter(awaitingMyApproval).length;
  if (boardFilter.approval === 'approved') boardFilter.approval = '';
  const smartKey = boardFilter.smartFilter || 'all';
  const list = (smartKey === 'completed' ? scopedAll : baseList).filter(t => {
    if (smartKey !== 'all' && tw?.matchesFilter && !tw.matchesFilter(t, smartKey, S.me)) return false;
    if (!boardFilter.approval) return true;
    if (boardFilter.approval === 'mine_wait') return awaitingMyApproval(t);
    return (t.approvalStage || 'none') === boardFilter.approval;
  });
  const isCal = boardFilter.viewMode === 'calendar';
  $('#view').innerHTML = `
    ${tw?.renderDashboardStrip ? tw.renderDashboardStrip(scopedAll, S.me) : ''}
    <div class="filters">
      <select id="bp"><option value="">Все проекты</option>${S.projects.map(p => `<option value="${p.id}" ${boardFilter.project === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
      <select id="ba"><option value="">Все участники</option>${S.users.map(u => `<option value="${u.id}" ${boardFilter.assignee === String(u.id) ? 'selected' : ''}>${esc(u.name)}${u.active ? '' : ' (отключён)'}</option>`).join('')}</select>
      <input id="bq" placeholder="Поиск задач" value="${esc(boardFilter.q)}">
      <div class="board-view-switch" role="group" aria-label="${esc(AppI18n.translate('Доска задач'))}">
        <button type="button" class="btn sm ${!isCal ? 'primary' : ''}" id="bvKanbanBtn">${esc(AppI18n.translate('Доска'))}</button>
        <button type="button" class="btn sm ${isCal ? 'primary' : ''}" id="bvCalBtn">📅 ${esc(AppI18n.translate('Календарь'))}</button>
      </div>
    </div>
    ${tw?.renderFilterBar ? tw.renderFilterBar(scopedAll, smartKey, S.me) : ''}
    <div class="filters tabs">
      <button type="button" class="btn sm ${boardFilter.approval === '' ? 'primary' : ''}" data-act="board-approval" data-stage="">Активные · ${baseList.length}</button>
      <button type="button" class="btn sm ${boardFilter.approval === 'mine_wait' ? 'primary' : ''}" data-act="board-approval" data-stage="mine_wait">Ждут меня · ${waitCount}</button>
      <button type="button" class="btn sm ${boardFilter.approval === 'manager_review' ? 'primary' : ''}" data-act="board-approval" data-stage="manager_review">У менеджера · ${baseList.filter(t => t.approvalStage === 'manager_review').length}</button>
      <button type="button" class="btn sm ${boardFilter.approval === 'director_review' ? 'primary' : ''}" data-act="board-approval" data-stage="director_review">У директора · ${baseList.filter(t => t.approvalStage === 'director_review').length}</button>
      <button type="button" class="btn sm ${boardFilter.approval === 'rejected' ? 'primary' : ''}" data-act="board-approval" data-stage="rejected">На доработке · ${baseList.filter(t => t.approvalStage === 'rejected').length}</button>
      <button type="button" class="btn sm" data-act="open-archive">${esc(AppI18n.translate('Архив завершённых'))} · ${archivedCount} →</button>
    </div>
    ${isCal ? renderTaskCalendar(list) : `<div class="board">${Object.entries(STATUS_T).filter(([st]) => st !== 'cancelled').map(([st, label]) => {
      const col = st === 'done'
        ? (smartKey === 'completed' ? list.filter(t => t.status === 'done') : [])
        : list.filter(t => t.status === st).sort((a, b) => PRIO_ORDER[a.priority] - PRIO_ORDER[b.priority] || (a.due || '9').localeCompare(b.due || '9'));
      const emptyHint = st === 'done'
        ? esc(AppI18n.translate('Перетащите сюда для завершения и переноса в архив'))
        : esc(AppI18n.translate('Перетащите задачу сюда'));
      return `<div class="col ${st === 'done' ? 'col-archive-drop' : ''}" data-status="${st}"><h3>${label}<span>${st === 'done' ? (smartKey === 'completed' ? col.length : archivedCount) : col.length}</span></h3>
        ${col.map(taskCard).join('') || `<div class="empty small">${emptyHint}${st === 'done' && archivedCount ? `<div class="mt-8"><button type="button" class="link" data-act="open-archive">${esc(AppI18n.translate('Открыть архив'))} (${archivedCount}) →</button></div>` : ''}</div>`}</div>`;
    }).join('')}</div>`}`;
  $('#bp').onchange = e => { boardFilter.project = e.target.value; renderBoard(); };
  $('#ba').onchange = e => { boardFilter.assignee = e.target.value; renderBoard(); };
  document.querySelectorAll('[data-tw-filter]').forEach(btn => btn.onclick = () => {
    boardFilter.smartFilter = btn.dataset.twFilter;
    renderBoard();
  });
  $('#bvKanbanBtn')?.addEventListener('click', () => { boardFilter.viewMode = 'kanban'; renderBoard(); });
  $('#bvCalBtn')?.addEventListener('click', () => { boardFilter.viewMode = 'calendar'; renderBoard(); });
  const shiftCal = delta => {
    const [yy, mm] = (boardFilter.calMonth || nowPartsInTz().date.slice(0, 7)).split('-').map(Number);
    const next = new Date(Date.UTC(yy, mm - 1 + delta, 15));
    boardFilter.calMonth = `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}`;
    renderBoard();
  };
  $('#calPrevBtn')?.addEventListener('click', () => shiftCal(-1));
  $('#calNextBtn')?.addEventListener('click', () => shiftCal(1));
  $('#calTodayBtn')?.addEventListener('click', () => { boardFilter.calMonth = nowPartsInTz().date.slice(0, 7); renderBoard(); });
  bindSearch('#bq', v => boardFilter.q = v, renderBoard);

  document.querySelectorAll('.task[draggable]').forEach(el => {
    el.ondragstart = e => e.dataTransfer.setData('text/plain', el.dataset.id);
  });
  document.querySelectorAll('.col').forEach(col => {
    col.ondragover = e => { e.preventDefault(); col.classList.add('over'); };
    col.ondragleave = () => col.classList.remove('over');
    col.ondrop = async e => {
      e.preventDefault(); col.classList.remove('over');
      const t = S.tasks.find(x => x.id === Number(e.dataTransfer.getData('text/plain')));
      if (!t || t.status === col.dataset.status) return;
      const prev = t.status;
      t.status = col.dataset.status; renderBoard();
      try {
        await api('PUT', `/api/tasks/${t.id}`, {status: t.status});
        if (t.status === 'done') toast('Задача завершена и перенесена в архив');
      }
      catch (err) { t.status = prev; renderBoard(); toast(err.message, true); }
    };
  });
}

/* ---------- Мои задачи ---------- */
const MY_ROLES = {assignee:'Исполнитель', coassignee:'Соисполнитель', reviewer:'Проверяющий', manager:'Менеджер', director:'Директор', watcher:'Наблюдатель', creator:'Автор'};
const mineFilter = {role:''};
function myRoles(t) {
  const me = S.me.id, r = [];
  if (t.assigneeId === me) r.push('assignee');
  if ((t.coassignees || []).includes(me)) r.push('coassignee');
  if (t.reviewerId === me) r.push('reviewer');
  if (t.managerId === me) r.push('manager');
  if (t.directorId === me) r.push('director');
  if ((t.watchers || []).includes(me)) r.push('watcher');
  if (t.createdBy === me) r.push('creator');
  return r;
}
function renderMine() {
  setHeader('Мои задачи', hasPerm('tasks_manage') ? `<div class="hdr-actions">${btnNewTask}</div>` : '');
  const allMineRaw = S.tasks.map(t => ({t, roles: myRoles(t)})).filter(x => x.roles.length);
  const all = allMineRaw.filter(x => !isArchivedTask(x.t));
  const myArchivedCount = allMineRaw.length - all.length;
  const count = role => all.filter(x => x.roles.includes(role)).length;
  const mine = all.filter(x => mineFilter.role ? x.roles.includes(mineFilter.role) : x.roles.some(r => r !== 'creator'))
    .sort((a, b) => (a.t.due || '9').localeCompare(b.t.due || '9'));
  $('#view').innerHTML = `
    <div class="filters tabs">
      <button class="btn ${mineFilter.role === '' ? 'primary' : ''}" data-act="mine-role" data-role="">Участвую</button>
      ${Object.entries(MY_ROLES).map(([k, v]) => `<button class="btn ${mineFilter.role === k ? 'primary' : ''}" data-act="mine-role" data-role="${k}">${v} · ${count(k)}</button>`).join('')}
      <button class="btn" data-act="open-my-archive">${esc(AppI18n.translate('Архив завершённых'))} · ${myArchivedCount} →</button>
    </div>
    <div class="panel">${mine.length ? `<table>
    <tr><th>Задача</th><th>Моя роль</th><th>Статус</th><th class="col-emp">Исполнитель</th><th>Приоритет</th><th>Срок</th></tr>
    ${mine.map(({t, roles}) => `<tr>
      <td><button class="link" data-act="edit-task" data-id="${t.id}">${t.workflowType === 'ticket' ? `<span class="ticket-code">#TK-${t.id}</span> ` : ''}${esc(t.title)}</button><div class="sub">${esc(project(t.projectId)?.name)}${t.approvalStage && t.approvalStage !== 'none' ? ` · ${approvalBadge(t)}` : ''}${t.checklistTotal ? ` · ☑ ${Number(t.checklistDone || 0)}/${Number(t.checklistTotal)}` : ''}</div></td>
      <td>${roles.map(r => badge(MY_ROLES[r], r === 'watcher' || r === 'creator' ? 'b-mute' : '')).join(' ')}</td>
      <td><div class="mine-status-cell"><select class="w-auto" data-status-of="${t.id}" ${canEditTask(t) ? '' : `disabled title="${esc(AppI18n.translate('Наблюдатель не может менять статус'))}"`}>${Object.entries(STATUS_T).map(([k, v]) => `<option value="${k}" ${t.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>${canEditTask(t) && !isArchivedTask(t) && !['manager_review', 'director_review'].includes(t.approvalStage || 'none') ? `<button type="button" class="btn sm btn-quick-done" data-complete-of="${t.id}" title="${esc(AppI18n.translate('Отметить задачу как выполненную и перенести в архив'))}">✓ ${esc(AppI18n.translate('Завершить'))}</button>` : ''}</div></td>
      <td class="col-emp">${who(t.assigneeId)}</td>
      <td>${badge(PRIO[t.priority], PRIO_CLS[t.priority])}</td><td>${dueCell(t)}</td></tr>`).join('')}
  </table>` : `<div class="empty">${myArchivedCount ? esc(AppI18n.translate('Активных задач нет — все завершённые задачи находятся в архиве')) : esc(AppI18n.translate('Задач нет'))}</div>`}</div>`;
  document.querySelectorAll('[data-status-of]').forEach(sel => sel.onchange = async () => {
    try {
      const nextSt = sel.value;
      await api('PUT', `/api/tasks/${sel.dataset.statusOf}`, {status: nextSt});
      await refresh();
      toast(nextSt === 'done'
        ? 'Задача завершена и перенесена в архив'
        : nextSt === 'cancelled'
          ? 'Задача отменена и перенесена в архив'
          : 'Статус обновлён');
    }
    catch (err) { toast(err.message, true); await refresh(); }
  });
  document.querySelectorAll('[data-complete-of]').forEach(btn => btn.onclick = async () => {
    const tid = Number(btn.dataset.completeOf);
    if (!tid || btn.disabled) return;
    btn.disabled = true;
    const prevTxt = btn.textContent;
    btn.textContent = AppI18n.translate('Завершение…');
    try {
      const res = await api('POST', `/api/tasks/${tid}/complete`, {});
      if (res?.task) {
        const idx = S.tasks.findIndex(x => x.id === tid);
        if (idx >= 0) S.tasks[idx] = res.task;
      }
      toast(res?.alreadyCompleted ? 'Задача уже завершена' : 'Задача завершена и перенесена в архив');
      await refresh();
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
      btn.textContent = prevTxt;
    }
  });
}

/* ---------- Архив завершённых задач ---------- */
async function renderArchive() {
  if (view !== 'archive') return;
  const isCurrent = beginPageLoad('archive');
  setHeader('Архив завершённых задач', `<div class="hdr-actions"><button type="button" class="btn sm" id="archRefreshBtn">↻ ${esc(AppI18n.translate('Обновить'))}</button></div>`);
  if (!$('#archTableWrap')) {
    $('#view').innerHTML = `<div class="panel empty" aria-busy="true">${esc(AppI18n.translate('Загрузка архива…'))}</div>`;
  }
  const qs = new URLSearchParams({ page: String(archiveFilter.page || 1), pageSize: '25' });
  if (archiveFilter.q.trim()) qs.set('q', archiveFilter.q.trim());
  if (archiveFilter.employeeId) qs.set('employeeId', archiveFilter.employeeId);
  if (archiveFilter.projectId) qs.set('projectId', archiveFilter.projectId);
  if (archiveFilter.department) qs.set('department', archiveFilter.department);
  if (archiveFilter.dateFrom) qs.set('dateFrom', archiveFilter.dateFrom);
  if (archiveFilter.dateTo) qs.set('dateTo', archiveFilter.dateTo);

  try {
    const data = await api('GET', `/api/tasks/archive?${qs.toString()}`);
    if (!isCurrent()) return;
    const items = data.items || [];
    const stats = data.stats || { total: 0, approved: 0, last30Days: 0 };
    const pg = data.pagination || { page: 1, pageSize: 25, total: items.length, totalPages: 1 };
    const fOpts = data.filters || { projects: [], employees: [], departments: [] };
    const hasActiveFilters = Boolean(archiveFilter.q || archiveFilter.employeeId || archiveFilter.projectId || archiveFilter.department || archiveFilter.dateFrom || archiveFilter.dateTo);
    const startIdx = pg.total ? ((pg.page - 1) * pg.pageSize + 1) : 0;
    const endIdx = Math.min(pg.total, pg.page * pg.pageSize);

    $('#view').innerHTML = `
      <div class="cards archive-kpis">
        <div class="card"><span>${esc(AppI18n.translate('Всего в архиве'))}</span><b>${stats.total}</b></div>
        <div class="card"><span>${esc(AppI18n.translate('Полностью утверждено'))}</span><b>${stats.approved}</b></div>
        <div class="card"><span>${esc(AppI18n.translate('Завершено за 30 дней'))}</span><b>${stats.last30Days}</b></div>
      </div>
      <section class="panel archive-filter-panel">
        <div class="archive-filters">
          <input id="archQ" type="search" placeholder="${esc(AppI18n.translate('Поиск по названию, #TK, проекту…'))}" value="${esc(archiveFilter.q)}">
          <select id="archEmp" aria-label="${esc(AppI18n.translate('Сотрудник'))}">
            <option value="">${esc(AppI18n.translate('Все сотрудники'))}</option>
            ${fOpts.employees.map(u => `<option value="${u.id}" ${archiveFilter.employeeId === String(u.id) ? 'selected' : ''}>${esc(u.name)}${u.active ? '' : ` (${AppI18n.translate('отключён')})`}</option>`).join('')}
          </select>
          <select id="archProj" aria-label="${esc(AppI18n.translate('Проект'))}">
            <option value="">${esc(AppI18n.translate('Все проекты'))}</option>
            ${fOpts.projects.map(p => `<option value="${p.id}" ${archiveFilter.projectId === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
          <select id="archDept" aria-label="${esc(AppI18n.translate('Отдел'))}">
            <option value="">${esc(AppI18n.translate('Все отделы'))}</option>
            ${fOpts.departments.map(d => `<option value="${esc(d)}" ${archiveFilter.department === d ? 'selected' : ''}>${esc(d)}</option>`).join('')}
          </select>
          <label class="arch-date-field"><span>${esc(AppI18n.translate('С даты'))}</span><input id="archFrom" type="date" value="${esc(archiveFilter.dateFrom)}"></label>
          <label class="arch-date-field"><span>${esc(AppI18n.translate('По дату'))}</span><input id="archTo" type="date" value="${esc(archiveFilter.dateTo)}"></label>
          ${hasActiveFilters ? `<button type="button" class="btn sm" id="archReset">${esc(AppI18n.translate('Сбросить'))}</button>` : ''}
        </div>
      </section>
      <section class="panel" id="archTableWrap">
        ${items.length ? `<table>
          <tr>
            <th>${esc(AppI18n.translate('Задача'))}</th>
            <th>${esc(AppI18n.translate('Проект'))}</th>
            <th class="col-emp">${esc(AppI18n.translate('Исполнитель'))}</th>
            <th>${esc(AppI18n.translate('Статус'))}</th>
            <th>${esc(AppI18n.translate('Дата завершения'))}</th>
            <th></th>
          </tr>
          ${items.map((t, idx) => {
            const isApproved = t.approvalStage === 'approved';
            const statusHtml = t.status === 'cancelled'
              ? badge('Отменена', 'b-mute')
              : isApproved
                ? badge('Утверждена', 'b-ok')
                : badge('Завершена', 'b-ok');
            const assigneeUser = user(t.assigneeId);
            const assigneeName = assigneeUser?.name || t.assigneeName || '';
            const assigneeCell = assigneeUser || assigneeName
              ? `<div class="emp-cell">${whoOrPerson(t.assigneeId, assigneeName)}${t.assigneeDepartment ? `<div class="sub emp-sub" title="${esc(t.assigneeDepartment)}">${esc(t.assigneeDepartment)}</div>` : ''}</div>`
              : '<span class="muted">—</span>';
            const metaBits = [
              t.attachmentCount ? `📎 ${t.attachmentCount}` : '',
              t.commentCount ? `💬 ${t.commentCount}` : '',
              t.checklistTotal ? `☑ ${Number(t.checklistDone || 0)}/${Number(t.checklistTotal)}` : '',
            ].filter(Boolean).join(' · ');
            return `<tr>
              <td>
                <button type="button" class="link" data-arch-open="${idx}">${t.workflowType === 'ticket' ? `<span class="ticket-code">#TK-${t.id}</span> ` : ''}${esc(t.title)}</button>
                <div class="sub">${badge(PRIO[t.priority], PRIO_CLS[t.priority])}${metaBits ? ` · ${esc(metaBits)}` : ''}</div>
              </td>
              <td>${t.projectId ? `<button type="button" class="link" data-act="open-project" data-id="${t.projectId}">${esc(t.projectName || '—')}</button>` : '—'}</td>
              <td class="col-emp">${assigneeCell}</td>
              <td>${statusHtml}${t.directorApprovedByName ? `<div class="sub who-text" title="${esc(t.directorApprovedByName)}">${esc(t.directorApprovedByName)}</div>` : ''}</td>
              <td class="sub">${t.completedAt ? esc(fmtDateTime(t.completedAt)) : '—'}</td>
              <td class="row-actions">
                <button type="button" class="btn sm" data-arch-open="${idx}">${esc(AppI18n.translate('Открыть'))}</button>
                ${t.canReopen ? `<button type="button" class="btn sm" data-arch-reopen="${t.id}">↩ ${esc(AppI18n.translate('Переоткрыть'))}</button>` : ''}
              </td>
            </tr>`;
          }).join('')}
        </table>
        <div class="arch-pager">
          <span class="sub">${esc(AppI18n.translate('Показано'))}: ${startIdx}–${endIdx} / ${pg.total}</span>
          <div class="hdr-actions">
            <button type="button" class="btn sm" id="archPrev" ${pg.page <= 1 ? 'disabled' : ''}>← ${esc(AppI18n.translate('Назад'))}</button>
            <span class="sub">${pg.page} / ${pg.totalPages}</span>
            <button type="button" class="btn sm" id="archNext" ${pg.page >= pg.totalPages ? 'disabled' : ''}>${esc(AppI18n.translate('Вперёд'))} →</button>
          </div>
        </div>` : `<div class="empty">${esc(AppI18n.translate(hasActiveFilters ? 'По заданным фильтрам завершённых задач не найдено' : 'Завершённых задач в архиве пока нет'))}</div>`}
      </section>`;

    if ($('#archRefreshBtn')) $('#archRefreshBtn').onclick = () => renderArchive();
    let archTimer;
    const qInput = $('#archQ');
    if (qInput) {
      qInput.oninput = e => {
        archiveFilter.q = e.target.value;
        archiveFilter.page = 1;
        clearTimeout(archTimer);
        archTimer = setTimeout(() => {
          const pos = qInput.selectionStart;
          renderArchive().then(() => {
            const el = $('#archQ');
            if (el) { el.focus(); el.setSelectionRange(pos, pos); }
          });
        }, 240);
      };
    }
    const bindSelectFilter = (sel, key) => {
      const el = $(sel);
      if (el) el.onchange = e => { archiveFilter[key] = e.target.value; archiveFilter.page = 1; renderArchive(); };
    };
    bindSelectFilter('#archEmp', 'employeeId');
    bindSelectFilter('#archProj', 'projectId');
    bindSelectFilter('#archDept', 'department');
    bindSelectFilter('#archFrom', 'dateFrom');
    bindSelectFilter('#archTo', 'dateTo');
    if ($('#archReset')) {
      $('#archReset').onclick = () => {
        Object.assign(archiveFilter, { q: '', employeeId: '', projectId: '', department: '', dateFrom: '', dateTo: '', page: 1 });
        renderArchive();
      };
    }
    if ($('#archPrev')) $('#archPrev').onclick = () => { if (archiveFilter.page > 1) { archiveFilter.page--; renderArchive(); } };
    if ($('#archNext')) $('#archNext').onclick = () => { if (archiveFilter.page < pg.totalPages) { archiveFilter.page++; renderArchive(); } };

    document.querySelectorAll('[data-arch-open]').forEach(btn => {
      btn.onclick = () => {
        const task = items[Number(btn.dataset.archOpen)];
        if (task) editTask(task.id, { fromArchive: true, archivedTask: task });
      };
    });
    document.querySelectorAll('[data-arch-reopen]').forEach(btn => {
      btn.onclick = async () => {
        const tid = Number(btn.dataset.archReopen);
        const note = prompt(AppI18n.translate('Укажите причину переоткрытия (необязательно):'));
        if (note === null) return;
        btn.disabled = true;
        try {
          await api('POST', `/api/tasks/${tid}/reopen`, { status: 'progress', note: note.trim() });
          await refresh();
          toast('Задача переоткрыта и возвращена в активный список');
        } catch (err) {
          toast(err.message, true);
          btn.disabled = false;
        }
      };
    });
  } catch (err) {
    if (isCurrent()) $('#view').innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
  }
}

function closeEmpActionMenu() {
  const menu = $('#empActionMenu');
  if (menu) {
    try { menu._empMenuCleanup?.(); } catch { /* ignore */ }
    menu.remove();
  }
  document.querySelectorAll('[data-act="emp-menu"][aria-expanded="true"], [data-card-menu][aria-expanded="true"]').forEach(b => b.setAttribute('aria-expanded', 'false'));
}

function canDeleteEmployee(targetUser) {
  return Boolean(
    isSuperAdmin()
    && targetUser
    && Number(targetUser.id) > 1
    && Number(targetUser.id) !== Number(S.me?.id)
    && targetUser.access !== 'super_admin'
    && String(targetUser.accountStatus || 'active') !== 'deleted'
  );
}

async function openDeleteEmployeeModal(targetUser) {
  if (!canDeleteEmployee(targetUser)) return;
  const tr = s => AppI18n.translate(s);
  const openSafeDialog = window.SmartTechIntegrations?.openSafeDialog;
  if (!openSafeDialog) return;

  let summary;
  try {
    summary = await api('GET', `/api/users/${targetUser.id}/deletion-summary`);
  } catch (err) {
    toast(err.message, true);
    return;
  }
  if (!summary?.canDelete) {
    toast(summary?.blockReason || tr('Удаление недоступно'), true);
    return;
  }

  const responsibilities = summary.responsibilities || {};
  const requiresReplacement = Boolean(responsibilities.requiresReplacement);
  const replacements = Array.isArray(summary.eligibleReplacements) ? summary.eligibleReplacements : [];
  const opened = window.SmartTechIntegrations?.openSafeDialog?.(`
    <h3>${esc(tr('Удалить сотрудника'))}: ${esc(targetUser.name || targetUser.email || '')}</h3>
    <div class="sub mb-8">${esc(tr('Удаление сотрудника необратимо. Аккаунт будет отключён, сессии отозваны, а история сохранена.'))}</div>
    <div class="panel soft mb-12">
      <div>${esc(tr('Незавершённые задачи'))}: <b>${Number(responsibilities.transferableTasks || 0)}</b></div>
      <div>${esc(tr('Проекты'))}: <b>${Number(responsibilities.transferableProjects || 0)}</b></div>
      <div class="sub">${esc(tr('Завершённые задачи, комментарии, файлы и история сохранятся.'))}</div>
    </div>
    ${requiresReplacement ? `
      <label class="field"><span>${esc(tr('Выберите сотрудника для передачи'))}</span>
        <select id="deleteEmployeeReplacement" ${replacements.length ? '' : 'disabled'}>
          <option value="">${esc(tr('Выберите сотрудника для передачи'))}</option>
          ${replacements.map(r => `<option value="${Number(r.id)}">${esc(r.name || r.email || '')}${r.title ? ` · ${esc(r.title)}` : ''}</option>`).join('')}
        </select>
      </label>
      ${replacements.length ? '' : `<div class="sub danger-link">${esc(tr('Нет подходящего сотрудника для передачи.'))}</div>`}
    ` : ''}
    <div class="actions mt-12">
      <button type="button" class="btn danger" id="deleteEmployeeConfirm" ${requiresReplacement && !replacements.length ? 'disabled' : ''}>🗑 ${esc(tr('Удалить сотрудника'))}</button>
      <button type="button" class="btn" id="deleteEmployeeCancel">${esc(tr('Отмена'))}</button>
    </div>`, { wide: true });
  if (!opened) return;

  opened.form.querySelector('#deleteEmployeeCancel').onclick = () => window.SmartTechIntegrations.closeDialog();
  const confirmBtn = opened.form.querySelector('#deleteEmployeeConfirm');
  confirmBtn.onclick = async () => {
    const replacementSelect = opened.form.querySelector('#deleteEmployeeReplacement');
    const replacementUserId = replacementSelect?.value ? Number(replacementSelect.value) : null;
    if (requiresReplacement && !replacementUserId) {
      toast(tr('Выберите сотрудника для передачи'), true);
      return;
    }
    if (!window.confirm(tr('Подтвердить удаление сотрудника?'))) return;
    confirmBtn.disabled = true;
    try {
      await api('DELETE', `/api/users/${targetUser.id}`, {
        replacementUserId,
        confirm: true,
      });
      window.SmartTechIntegrations.closeDialog();
      await refresh();
      toast(tr('Сотрудник удалён'));
    } catch (err) {
      toast(err.message, true);
      confirmBtn.disabled = false;
    }
  };
}

function openEmpActionMenu(triggerBtn, targetUser) {
  if (!triggerBtn || !targetUser) return;
  const wasOpen = triggerBtn.getAttribute('aria-expanded') === 'true';
  closeEmpActionMenu();
  if (wasOpen) return;

  triggerBtn.setAttribute('aria-expanded', 'true');
  const menu = document.createElement('div');
  menu.id = 'empActionMenu';
  menu.className = 'emp-action-menu';
  menu.setAttribute('role', 'menu');
  const tr = s => AppI18n.translate(s);
  const allowHr = isHr() && (isSuperAdmin() || targetUser.access !== 'super_admin');
  const canDelete = canDeleteEmployee(targetUser);
  const canResend = canResendUserInvite(targetUser);
  menu.innerHTML = `
    ${canDelete ? `<div class="emp-action-divider" aria-hidden="true"></div><button type="button" class="emp-action-item danger" role="menuitem" data-em-act="delete">🗑 <span>${esc(tr('Удалить сотрудника'))}</span></button>` : ''}
    ${canResend ? `<button type="button" class="emp-action-item" role="menuitem" data-em-act="resend">✉ <span>${esc(tr('Отправить приглашение повторно'))}</span></button>` : ''}
    <button type="button" class="emp-action-item" role="menuitem" data-em-act="manage">${canResend ? `⚙ <span>${esc(tr('Предпросмотр и отправка'))}</span>` : `✉ <span>${esc(tr('Управление письмами'))}</span>`}</button>
    <button type="button" class="emp-action-item" role="menuitem" data-em-act="view">👁 <span>${esc(tr('Посмотреть письмо'))}</span></button>
    <button type="button" class="emp-action-item" role="menuitem" data-em-act="history">🕘 <span>${esc(tr('История отправок'))}</span></button>
    <div class="emp-action-divider" aria-hidden="true"></div>
    <button type="button" class="emp-action-item" role="menuitem" data-em-act="edit">✏ <span>${esc(tr('Изменить'))}</span></button>
    ${isSuperAdmin() && (typeof canManageTargetSecurity !== 'function' || canManageTargetSecurity(targetUser)) ? `<button type="button" class="emp-action-item" role="menuitem" data-em-act="mail">📬 <span>${esc(tr('Почтовый ящик'))}</span></button>` : ''}
    ${allowHr ? `<button type="button" class="emp-action-item" role="menuitem" data-em-act="hr">🪪 <span>${esc(tr('HR-профиль'))}</span></button>` : ''}

  `;
  document.body.appendChild(menu);

  const rect = triggerBtn.getBoundingClientRect();
  const mw = menu.offsetWidth || 220;
  const mh = menu.offsetHeight || 190;
  const left = Math.max(8, Math.min(window.innerWidth - mw - 8, rect.right - mw));
  const top = (rect.bottom + 6 + mh <= window.innerHeight - 8)
    ? rect.bottom + 6
    : Math.max(8, rect.top - mh - 6);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;

  const openScrollX = window.scrollX;
  const openScrollY = window.scrollY;
  let scrollRafId = 0;

  const onOutside = ev => {
    if (!menu.isConnected) return cleanup();
    if (!menu.contains(ev.target) && !triggerBtn.contains(ev.target)) closeEmpActionMenu();
  };
  const onKey = ev => {
    if (ev.key === 'Escape') {
      closeEmpActionMenu();
      triggerBtn.focus();
    }
  };
  const onScrollOrResize = event => {
    if (!menu.isConnected) return cleanup();
    if (event.type === 'resize') {
      closeEmpActionMenu();
      return;
    }
    if (event.target instanceof Node && menu.contains(event.target)) return;
    const isDocScroll = event.target === document || event.target === document.documentElement || event.target === document.body || event.target === window;
    if (isDocScroll && Math.abs(window.scrollY - openScrollY) < 4 && Math.abs(window.scrollX - openScrollX) < 4) return;
    closeEmpActionMenu();
  };
  const cleanup = () => {
    if (scrollRafId) { cancelAnimationFrame(scrollRafId); scrollRafId = 0; }
    document.removeEventListener('click', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onScrollOrResize);
    window.removeEventListener('scroll', onScrollOrResize, true);
  };
  menu._empMenuCleanup = cleanup;
  document.addEventListener('click', onOutside, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onScrollOrResize);
  // Defer scroll listener by one frame so an in-flight scrollIntoView triggered just before the click cannot immediately dismiss the newly opened menu.
  scrollRafId = requestAnimationFrame(() => {
    scrollRafId = 0;
    if (!menu.isConnected) return;
    window.addEventListener('scroll', onScrollOrResize, true);
  });

  menu.querySelectorAll('[data-em-act]').forEach(item => {
    item.onclick = () => {
      const actName = item.dataset.emAct;
      closeEmpActionMenu();
      cleanup();
      if (actName === 'resend') openInviteEmailModal(targetUser, { initialTab: 'preview' });
      else if (actName === 'manage') openInviteEmailModal(targetUser, { initialTab: canResend ? 'preview' : 'view' });
      else if (actName === 'view') openInviteEmailModal(targetUser, { initialTab: 'view' });
      else if (actName === 'history') openInviteEmailModal(targetUser, { initialTab: 'history' });
      else if (actName === 'edit') editUser(targetUser.id);
      else if (actName === 'mail') window.SmartTechWebmail?.openAdminEmployeeMailModal?.(targetUser, { api, toast, esc, tr: text => AppI18n.translate(text), isSuperAdmin, isAdmin });
      else if (actName === 'hr') openHrProfile(targetUser.id);
      else if (actName === 'delete') openDeleteEmployeeModal(targetUser);
    };
  });
}

function inviteModeLabel(entry) {
  if (!entry) return 'Активация аккаунта (ссылка 24 ч)';
  if (entry.mode === 'activation_link') return 'Активация аккаунта (ссылка 24 ч)';
  if (entry.action === 'user.welcome_email') return 'Начальное приветственное письмо';
  if (entry.mode === 'access_info' || !entry.resetPassword) return 'Повторная отправка доступа';
  return 'Письмо с временным паролем';
}

function emailPreviewCardHtml(emailObj, { showPlainText = false } = {}) {
  const p = emailObj?.preview;
  if (!p) return `<pre class="code-box">${esc(emailObj?.text || '')}</pre>`;
  if (showPlainText) {
    return `<pre class="code-box mb-0">${esc(emailObj.text || '')}</pre>`;
  }
  const sep = p.language === 'hy' ? '՝' : ':';
  return `
    <div class="iem-email-card" data-no-translate>
      <div class="iem-email-banner">
        <strong>Smart Tech</strong>
        <span>BeBest.am · Workplace Platform</span>
      </div>
      <div class="iem-email-body">
        <p class="iem-email-greeting">${esc(p.greeting)}</p>
        <div>${esc(p.introText)}</div>
        <div class="iem-email-creds">
          <div class="iem-email-creds-title">${esc(p.credsHeading)}</div>
          <div class="iem-creds-row"><span class="iem-creds-lbl">${esc(p.platformLabel)}${sep}</span><span class="iem-creds-val">${esc(p.platformUrl)}</span></div>
          <div class="iem-creds-row"><span class="iem-creds-lbl">${esc(p.loginLabel)}${sep}</span><span class="iem-creds-val">${esc(p.employeeEmail)}</span></div>
          ${p.passwordLabel && p.passwordDisplay ? `<div class="iem-creds-row"><span class="iem-creds-lbl">${esc(p.passwordLabel)}${sep}</span><span class="iem-creds-val">${esc(p.passwordDisplay)}</span></div>` : ''}
        </div>
        ${p.ctaLabel ? `<div class="iem-email-cta-wrap"><span class="iem-email-cta">${esc(p.ctaLabel)}</span></div>` : ''}
        <div class="iem-email-notice">${esc(p.securityNotice)}</div>
        <div>${esc(p.closingWish)}</div>
        <div><span>${esc(p.signOffPrefix)}</span><br><strong>${esc(p.signOffOrg)}</strong></div>
      </div>
      <div class="iem-email-foot">${esc(p.signOffOrg)} · ${esc(p.platformUrl)}</div>
    </div>`;
}

let activeInviteModalSeq = 0;

async function openInviteEmailModal(targetUserOrId, { initialTab = 'view', onUpdated = null } = {}) {
  const uid = typeof targetUserOrId === 'object' ? Number(targetUserOrId.id) : Number(targetUserOrId);
  const initialUser = (typeof targetUserOrId === 'object' ? targetUserOrId : user(uid)) || { id: uid, name: '', email: '' };
  if (!uid) return;
  const modalSeq = ++activeInviteModalSeq;
  let previewReqSeq = 0;

  let dlgEl = $('#inviteEmailDlg');
  if (!dlgEl) {
    dlgEl = document.createElement('dialog');
    dlgEl.id = 'inviteEmailDlg';
    dlgEl.className = 'invite-email-dlg';
    document.body.appendChild(dlgEl);
  }
  dlgEl.onclick = ev => {
    if (ev.target === dlgEl) dlgEl.close();
  };

  const state = {
    tab: ['view', 'preview', 'history'].includes(initialTab) ? initialTab : 'view',
    data: null,
    selectedLang: '',
    previewRes: null,
    selectedHistoryEntry: null,
    plainText: false,
    loadingPreview: false,
    sending: false,
    notice: null,
  };

  const tr = s => AppI18n.translate(s);
  const renderShellLoading = () => {
    dlgEl.innerHTML = `<div class="iem-wrap"><div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div><div class="actions"><button type="button" class="btn" id="iemCloseBtn">${esc(tr('Закрыть'))}</button></div></div>`;
    dlgEl.querySelector('#iemCloseBtn')?.addEventListener('click', () => dlgEl.close());
  };

  renderShellLoading();
  if (!dlgEl.open) dlgEl.showModal();

  const loadHistoryData = async () => {
    const res = await api('GET', `/api/users/${uid}/welcome-email`);
    if (modalSeq !== activeInviteModalSeq || !dlgEl.isConnected) return res;
    state.data = res;
    if (!state.selectedLang) {
      state.selectedLang = res.user?.inviteLang || res.defaultLanguage || 'en';
    }
    if (!state.selectedHistoryEntry) {
      state.selectedHistoryEntry = res.lastEmail || null;
    } else if (state.selectedHistoryEntry.id) {
      state.selectedHistoryEntry = res.history.find(h => h.id === state.selectedHistoryEntry.id) || res.lastEmail || null;
    }
    return res;
  };

  const loadLivePreview = async (lang = state.selectedLang) => {
    const mySeq = ++previewReqSeq;
    state.loadingPreview = true;
    paint();
    try {
      const pvRes = await api('POST', `/api/users/${uid}/welcome-email/preview`, {
        language: lang,
      });
      if (modalSeq !== activeInviteModalSeq || mySeq !== previewReqSeq || !dlgEl.isConnected) return;
      state.previewRes = pvRes;
    } finally {
      if (modalSeq === activeInviteModalSeq && mySeq === previewReqSeq && dlgEl.isConnected) {
        state.loadingPreview = false;
        paint();
      }
    }
  };

  function paint() {
    const d = state.data;
    const u = d?.user || initialUser;
    const canSendInvite = Boolean(u?.active && String(u?.accountStatus || 'active') === 'pending_activation');
    const activeTab = state.tab;
    const hist = d?.history || [];
    const viewEntry = state.selectedHistoryEntry || d?.lastEmail || null;
    const sugLang = d?.defaultLanguage || 'en';

    let bodyHtml = '';
    if (!d) {
      bodyHtml = `<div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`;
    } else if (activeTab === 'view') {
      if (!viewEntry) {
        bodyHtml = `
          <div class="empty">
            <div>${esc(tr('Письма этому сотруднику ещё не отправлялись'))}</div>
            ${canSendInvite ? `<div class="mt-8"><button type="button" class="btn sm primary" id="iemGoPreviewBtn">${esc(tr('Предпросмотр и отправка'))}</button></div>` : ''}
          </div>`;
      } else {
        bodyHtml = `
          <div class="iem-meta-grid">
            <div class="iem-meta-item"><span>${esc(tr('Тема письма'))}</span><b>${esc(viewEntry.subject)}</b></div>
            <div class="iem-meta-item"><span>${esc(tr('Получатель'))}</span><b>${esc(viewEntry.recipient)}</b></div>
            <div class="iem-meta-item"><span>${esc(tr('Язык писем'))}</span><div>${emailLangBadgeHtml(viewEntry.language)}</div></div>
            <div class="iem-meta-item"><span>${esc(tr('Дата отправки'))}</span><b>${esc(viewEntry.ts ? fmtDateTime(viewEntry.ts) : '—')}</b></div>
            <div class="iem-meta-item"><span>${esc(tr('Статус'))}</span><div>${inviteStatusBadgeHtml(viewEntry.status, viewEntry.error)}</div></div>
            <div class="iem-meta-item"><span>${esc(tr('Инициатор'))}</span><b>${esc(viewEntry.actorName || '—')}</b></div>
          </div>
          ${viewEntry.error ? `<div class="alert-banner alert-bad">${esc(viewEntry.error)}</div>` : ''}
          <div class="iem-preview-head">
            <span class="sub">${esc(tr(inviteModeLabel(viewEntry)))}</span>
            <button type="button" class="btn sm" id="iemToggleText">${esc(tr(state.plainText ? 'Форматированный вид' : 'Текстовая версия'))}</button>
          </div>
          ${emailPreviewCardHtml(viewEntry.email, { showPlainText: state.plainText })}`;
      }
    } else if (activeTab === 'preview') {
      const pv = state.previewRes;
      bodyHtml = !canSendInvite
        ? `<div class="alert-banner alert-ok">${esc(tr('Учётная запись уже активирована. Повторная отправка приглашения доступна только до активации аккаунта.'))}${u.activatedAt ? ` (${esc(tr('Дата активации'))}: ${esc(fmtDateTime(u.activatedAt))})` : ''}</div>`
        : `
        <div class="iem-lang-bar">
          <div class="field-label">${esc(tr('Выберите язык письма'))}</div>
          <div class="iem-lang-row">
            ${EMAIL_LANG_ITEMS.map(it => {
              const svg = window.SmartTechCountries?.flagSvg ? window.SmartTechCountries.flagSvg(it.flagCode, { size: 15 }) : '';
              const active = state.selectedLang === it.value;
              const isSug = sugLang === it.value;
              return `<button type="button" class="iem-lang-btn ${active ? 'active' : ''}" data-iem-lang="${esc(it.value)}">
                ${svg}<span>${esc(tr(it.label))}</span>
                ${isSug ? `<span class="nat-iso" title="${esc(tr('Рекомендуется по гражданству'))}">★</span>` : ''}
              </button>`;
            }).join('')}
          </div>
        </div>
        <div class="iem-preview-head">
          <div>
            <b>${esc(tr('Предпросмотр письма'))}</b>
            ${pv?.email?.subject ? `<div class="sub">${esc(tr('Тема письма'))}: <b>${esc(pv.email.subject)}</b> · ${esc(u.email)}</div>` : ''}
          </div>
          <button type="button" class="btn sm" id="iemToggleText">${esc(tr(state.plainText ? 'Форматированный вид' : 'Текстовая версия'))}</button>
        </div>
        ${state.loadingPreview || !pv
          ? `<div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`
          : emailPreviewCardHtml(pv.email, { showPlainText: state.plainText })}
        <div class="alert-banner alert-warn mb-0">${esc(tr('Для сотрудника будет создана новая одноразовая ссылка активации (24 часа). Предыдущие ссылки станут недействительными.'))}</div>
        <div class="iem-send-bar">
          <div class="sub">${esc(tr('Язык писем'))}: <b>${esc(emailDisplayLangCode(state.selectedLang))}</b></div>
          <button type="button" class="btn primary" id="iemSendAccessBtn" ${state.sending || !canSendInvite ? 'disabled' : ''}>✉ ${esc(tr(state.sending ? 'Отправка…' : 'Отправить приглашение повторно'))}</button>
        </div>`;
    } else {
      bodyHtml = hist.length
        ? `<div class="iem-hist-list">${hist.map((entry, idx) => `
            <div class="iem-hist-item">
              <div class="iem-hist-main">
                <div class="iem-hist-top">
                  ${inviteStatusBadgeHtml(entry.status, entry.error)}
                  ${emailLangBadgeHtml(entry.language)}
                  <b>${esc(tr(inviteModeLabel(entry)))}</b>
                </div>
                <div class="sub">${esc(entry.ts ? fmtDateTime(entry.ts) : '—')} · ${esc(entry.recipient)}${entry.actorName ? ` · ${esc(entry.actorName)}` : ''}</div>
                <div class="sub">${esc(entry.subject)}</div>
                ${entry.error ? `<div class="sub bad">${esc(entry.error)}</div>` : ''}
              </div>
              <button type="button" class="btn sm" data-iem-open-hist="${idx}">${esc(tr('Посмотреть письмо'))}</button>
            </div>`).join('')}</div>`
        : `<div class="empty">${esc(tr('История отправок пуста'))}</div>`;
    }

    dlgEl.innerHTML = `
      <div class="iem-wrap">
        <div class="iem-head">
          <div class="iem-user">
            ${avatarHtml(user(uid) || u)}
            <div class="iem-user-meta">
              <h2><span class="who-name" title="${esc(u.name)}">${esc(u.name)}</span>${flagHtml(user(uid) || u, { size: 14 })}</h2>
              <div class="sub">${esc(u.email || '')}</div>
            </div>
          </div>
          <div class="iem-head-right">
            ${accountStatusBadgeHtml(u)}
            ${u.accountStatus === 'pending_activation' ? inviteStatusBadgeHtml(u.inviteStatus, u.inviteError) : ''}
            ${u.inviteLang ? emailLangBadgeHtml(u.inviteLang) : ''}
            <button type="button" class="btn sm" id="iemCloseBtn" aria-label="${esc(tr('Закрыть'))}">✕</button>
          </div>
        </div>
        <div class="filters tabs iem-tabs" role="tablist">
          <button type="button" class="btn sm ${activeTab === 'view' ? 'primary' : ''}" data-iem-tab="view">${esc(tr('Просмотр письма'))}</button>
          ${canSendInvite ? `<button type="button" class="btn sm ${activeTab === 'preview' ? 'primary' : ''}" data-iem-tab="preview">${esc(tr('Предпросмотр и отправка'))}</button>` : ''}
          <button type="button" class="btn sm ${activeTab === 'history' ? 'primary' : ''}" data-iem-tab="history">${esc(tr('История отправок'))}${hist.length ? ` · ${hist.length}` : ''}</button>
        </div>
        <div id="iemStatusOut">${state.notice ? `<div class="alert-banner ${state.notice.ok ? 'alert-ok' : 'alert-bad'}">${esc(state.notice.text)}</div>` : ''}</div>
        ${bodyHtml}
      </div>`;

    dlgEl.querySelector('#iemCloseBtn')?.addEventListener('click', () => dlgEl.close());
    dlgEl.querySelectorAll('[data-iem-tab]').forEach(b => {
      b.onclick = () => {
        state.tab = b.dataset.iemTab;
        state.notice = null;
        if (state.tab === 'preview' && !state.previewRes && !state.loadingPreview) {
          loadLivePreview(state.selectedLang, false).catch(err => {
            state.notice = { ok: false, text: err.message };
            paint();
            toast(err.message, true);
          });
        } else {
          paint();
        }
      };
    });
    dlgEl.querySelector('#iemGoPreviewBtn')?.addEventListener('click', () => {
      state.tab = 'preview';
      loadLivePreview(state.selectedLang, false).catch(err => toast(err.message, true));
    });
    dlgEl.querySelector('#iemToggleText')?.addEventListener('click', () => {
      state.plainText = !state.plainText;
      paint();
    });
    dlgEl.querySelectorAll('[data-iem-lang]').forEach(b => {
      b.onclick = () => {
        const nextLang = b.dataset.iemLang;
        if (!nextLang || nextLang === state.selectedLang) return;
        state.selectedLang = nextLang;
        loadLivePreview(nextLang, false).catch(err => toast(err.message, true));
      };
    });
    dlgEl.querySelectorAll('[data-iem-open-hist]').forEach(b => {
      b.onclick = () => {
        state.selectedHistoryEntry = hist[Number(b.dataset.iemOpenHist)] || null;
        state.tab = 'view';
        paint();
      };
    });

    const handleSend = async () => {
      if (!canSendInvite || state.sending) return;
      state.sending = true;
      state.notice = { ok: true, text: tr('Отправка…') };
      paint();
      try {
        const res = await api('POST', `/api/users/${uid}/welcome-email/send`, {
          language: state.selectedLang,
        });
        await loadHistoryData();
        state.selectedHistoryEntry = state.data?.lastEmail || null;
        await refresh().catch(() => {});
        if (typeof onUpdated === 'function') onUpdated(state.data?.user, res);
        state.notice = { ok: true, text: tr('Ссылка активации отправлена') };
        toast('Ссылка активации отправлена');
        state.tab = 'view';
      } catch (err) {
        await loadHistoryData().catch(() => {});
        await refresh().catch(() => {});
        if (typeof onUpdated === 'function' && state.data?.user) onUpdated(state.data.user, null);
        state.notice = { ok: false, text: err.message };
        toast(err.message, true);
      } finally {
        state.sending = false;
        paint();
      }
    };
    dlgEl.querySelector('#iemSendAccessBtn')?.addEventListener('click', handleSend);
  }

  try {
    await loadHistoryData();
    const canSendOnOpen = Boolean(state.data?.user?.active && String(state.data?.user?.accountStatus || 'active') === 'pending_activation');
    if (state.tab === 'preview' && !canSendOnOpen) state.tab = 'view';
    if (state.tab === 'preview') {
      await loadLivePreview(state.selectedLang);
    } else {
      paint();
    }
  } catch (err) {
    toast(err.message, true);
    dlgEl.close();
  }
}

function openPositionsDirectoryModal({ onUpdated } = {}) {
  const dlg = $('#dlg');
  const form = $('#dlgForm');
  clearDlgGuards(dlg);
  let list = Array.isArray(S.positions) ? [...S.positions] : [];

  const draw = () => {
    form.innerHTML = `
      <h2>${esc(AppI18n.translate('Справочник должностей'))}</h2>
      <p class="sub">${esc(AppI18n.translate('Должности отделены от системных ролей и прав доступа RBAC.'))}</p>
      <div class="inline-pos-box mt-8">
        <input id="newPosNameInp" placeholder="${esc(AppI18n.translate('Название должности'))}" maxlength="120">
        <input id="newPosDeptInp" placeholder="${esc(AppI18n.translate('Отдел'))}" maxlength="120">
        <button type="button" class="btn sm primary" id="btnAddPosRow">+ ${esc(AppI18n.translate('Создать'))}</button>
      </div>
      <div id="posDirList" class="mt-12">
        ${list.length ? list.map(p => `
          <div class="pos-row-grid" data-pos-id="${p.id}">
            <div>
              <input type="text" class="pos-edit-name" value="${esc(p.name)}" maxlength="120" ${p.active ? '' : 'disabled'}>
              <div class="sub mt-4">${p.active ? badge(AppI18n.translate('Активна'), 'b-ok') : badge(AppI18n.translate('Деактивирована'), 'b-mute')}</div>
            </div>
            <div><input type="text" class="pos-edit-dept" value="${esc(p.department || '')}" placeholder="${esc(AppI18n.translate('Отдел'))}" maxlength="120" ${p.active ? '' : 'disabled'}></div>
            <div class="row-actions">
              ${p.active
                ? `<button type="button" class="btn sm" data-pos-save="${p.id}">${esc(AppI18n.translate('Сохранить'))}</button>
                   <button type="button" class="btn sm danger" data-pos-toggle="${p.id}" data-active="0">${esc(AppI18n.translate('Деактивировать'))}</button>`
                : `<button type="button" class="btn sm" data-pos-toggle="${p.id}" data-active="1">${esc(AppI18n.translate('Активировать'))}</button>`}
            </div>
          </div>`).join('') : `<div class="empty small">${esc(AppI18n.translate('Список должностей пуст'))}</div>`}
      </div>
      <div class="form-error" id="posDirErr"></div>
      <div class="actions"><button type="button" class="btn" id="posDirClose">${esc(AppI18n.translate('Закрыть'))}</button></div>`;
    $('#posDirClose').onclick = () => dlg.close();
    $('#btnAddPosRow').onclick = async () => {
      const name = $('#newPosNameInp').value.trim();
      const department = $('#newPosDeptInp').value.trim();
      if (!name) { $('#posDirErr').textContent = AppI18n.translate('Введите название должности'); return; }
      try {
        const res = await api('POST', '/api/positions', { name, department });
        const rows = await api('GET', '/api/positions?includeInactive=1');
        list = rows?.positions || (Array.isArray(rows) ? rows : []);
        S.positions = list;
        toast('Должность создана');
        onUpdated?.(res.position || res, list);
        draw();
      } catch (err) { $('#posDirErr').textContent = AppI18n.translate(err.message); }
    };
    form.querySelectorAll('[data-pos-save]').forEach(btn => btn.onclick = async () => {
      const id = Number(btn.dataset.posSave);
      const row = btn.closest('.pos-row-grid');
      const name = row.querySelector('.pos-edit-name')?.value?.trim() || '';
      const department = row.querySelector('.pos-edit-dept')?.value?.trim() || '';
      if (!name) { $('#posDirErr').textContent = AppI18n.translate('Введите название должности'); return; }
      try {
        const res = await api('PUT', `/api/positions/${id}`, { name, department });
        const rows = await api('GET', '/api/positions?includeInactive=1');
        list = rows?.positions || (Array.isArray(rows) ? rows : []);
        S.positions = list;
        toast('Должность обновлена');
        onUpdated?.(res.position || res, list);
        draw();
      } catch (err) { $('#posDirErr').textContent = AppI18n.translate(err.message); }
    });
    form.querySelectorAll('[data-pos-toggle]').forEach(btn => btn.onclick = async () => {
      const id = Number(btn.dataset.posToggle);
      const nextActive = btn.dataset.active === '1';
      try {
        if (nextActive) await api('PUT', `/api/positions/${id}`, { active: 1 });
        else await api('DELETE', `/api/positions/${id}`);
        const rows = await api('GET', '/api/positions?includeInactive=1');
        list = rows?.positions || (Array.isArray(rows) ? rows : []);
        S.positions = list;
        toast(nextActive ? 'Должность обновлена' : 'Должность деактивирована');
        onUpdated?.(null, list);
        draw();
      } catch (err) { $('#posDirErr').textContent = AppI18n.translate(err.message); }
    });
  };

  draw();
  if (!dlg.open) dlg.showModal();
  api('GET', '/api/positions?includeInactive=1').then(rows => {
    list = rows?.positions || (Array.isArray(rows) ? rows : []);
    S.positions = list;
    draw();
  }).catch(() => {});
}

/* ---------- Команда ---------- */
function renderTeam() {
  closeEmpActionMenu();
  const isCurrent = beginPageLoad(view);
  const managing = view.split('/')[0] === 'users' && canManageUsers();
  const teamSub = view.split('/')[1] || '';
  const isMailSub = managing && teamSub === 'mail' && isSuperAdmin();
  const tr = s => esc(AppI18n.translate(s));
  if (isMailSub && window.SmartTechWebmail?.renderAdminDirectoryPage) {
    setHeader('Почта сотрудников', `
      <div class="hdr-actions">
        <button type="button" class="btn sm" data-act="nav" data-view="users">← ${tr('Сотрудники и доступ')}</button>
        ${isSuperAdmin() ? `<button type="button" class="btn sm" data-act="nav" data-view="system">⚙ ${tr('Настройки почты')}</button>` : ''}
      </div>
    `);
    window.SmartTechWebmail.renderAdminDirectoryPage($('#view'), {
      api,
      S,
      toast,
      esc,
      tr: text => AppI18n.translate(text),
      fmtDateTime,
      isAdmin,
      isSuperAdmin,
      isCurrent,
      canActorManageSecurity: canManageTargetSecurity,
      go,
    });
    return;
  }
  setHeader(managing ? 'Сотрудники и доступ' : 'Команда', managing
    ? `<div class="hdr-actions">${isSuperAdmin() ? `<button type="button" class="btn sm" data-act="nav" data-view="users/mail">✉ ${tr('Почта сотрудников')}</button>` : ''}${isAdmin() ? `<button type="button" class="btn sm" data-act="nav" data-view="problems">${tr('Проблемы сотрудников')}</button><button type="button" class="btn sm" data-act="nav" data-view="support">${tr('Поддержка и архив')}</button>` : ''}<button type="button" class="btn sm" id="btnManageDepartments">${tr('Отделы')}</button><button type="button" class="btn sm" id="btnManagePositions">${tr('Должности')}</button><button class="btn primary" data-act="new-user">+ ${tr('Сотрудник')}</button></div>`
    : '');
  if (window.SmartTechDirectory) {
    $('#view').innerHTML = '<div id="empDirHost"></div>';
    window.SmartTechDirectory.renderDirectory({
      targetEl: $('#empDirHost'),
      managing,
      isCurrentFn: isCurrent,
    });
    return;
  }
  const showEmails = canManageUsers();
  $('#view').innerHTML = `<div class="panel"><table>
    <tr><th class="col-emp">Сотрудник</th><th>Должность</th>${showEmails ? '<th>Email</th>' : ''}<th>Роль</th>${managing ? '<th>Статус / Приглашение</th>' : ''}<th>Ведёт проектов</th><th>Открыто</th><th>Выполнено</th><th></th></tr>
    ${S.users.map(u => {
      const ts = S.tasks.filter(t => t.assigneeId === u.id);
      const canManageThis = managing && (isSuperAdmin() || (u.access !== 'super_admin' && !(S.me.access === 'hr' && u.access === 'admin')));
      const canResend = canManageThis && canResendUserInvite(u);
      const isPendingAct = String(u.accountStatus || 'active') === 'pending_activation';
      const mgr = u.managerId ? user(u.managerId) : null;
      const dir = u.directorId ? user(u.directorId) : null;
      const hierSub = [
        u.department ? u.department : '',
        mgr ? `${AppI18n.translate('Руководитель')}: ${mgr.name}` : '',
        dir ? `${AppI18n.translate('Директор')}: ${dir.name}` : '',
      ].filter(Boolean).join(' · ');
      return `<tr class="${u.active ? '' : 'inactive'}">
      <td class="col-emp"><div class="emp-cell">${who(u.id)}${u.active ? '' : `<div class="sub emp-sub">(${esc(AppI18n.translate('отключён'))})</div>`}</div></td>
      <td><div>${esc(u.title || u.positionName || '—')}</div>${hierSub ? `<div class="sub">${esc(hierSub)}</div>` : ''}</td>
      ${showEmails ? `<td>${u.email ? `<a class="link" href="mailto:${esc(u.email)}">${esc(u.email)}</a>` : '—'}</td>` : ''}
      <td>${badge(ACCESS[u.access] || u.access, u.access === 'super_admin' || u.access === 'admin' ? 'b-warn' : u.access === 'hr' ? '' : 'b-mute')}${u.hasCustomPermissions ? ' ' + badge('Настроенный доступ', 'b-ok') : ''}</td>
      ${managing ? `<td><div class="invite-status-stack">${accountStatusBadgeHtml(u)}${isPendingAct ? `${inviteBadgeHtml(u)}${u.inviteLang ? emailLangBadgeHtml(u.inviteLang) : ''}` : ''}</div>${isPendingAct && u.inviteStatus === 'failed' && u.inviteError ? `<div class="sub">${esc(u.inviteError)}</div>` : ''}</td>` : ''}
      <td>${S.projects.filter(p => p.ownerId === u.id).length}</td>
      <td><button class="link" data-act="user-tasks" data-id="${u.id}">${ts.filter(t => t.status !== 'done' && t.status !== 'cancelled').length}</button></td>
      <td>${ts.filter(t => t.status === 'done').length}</td>
      <td class="row-actions">
        ${canResend ? `<button type="button" class="btn sm" data-act="quick-resend-invite" data-id="${u.id}">✉ ${esc(AppI18n.translate('Повторить приглашение'))}</button>` : ''}
        ${canManageThis ? `<button class="btn sm" data-act="edit-user" data-id="${u.id}">Изменить</button><button type="button" class="btn sm emp-menu-btn" data-act="emp-menu" data-id="${u.id}" aria-haspopup="menu" aria-expanded="false" title="${esc(AppI18n.translate('Действия и письма'))}">⋯</button>` : ''}
      </td></tr>`;
    }).join('')}
  </table></div>`;
  if ($('#btnManagePositions')) {
    $('#btnManagePositions').onclick = () => openPositionsDirectoryModal({ onUpdated: () => refresh() });
  }
}

/* ---------- Безопасность, Аудит и Резервные копии (Admin / Super Admin) ---------- */
const BACKUP_KIND_LABELS = {
  weekly: 'Еженедельная',
  daily: 'Еженедельная',
  pre_update: 'Перед обновлением',
  pre_restore: 'Перед восстановлением',
  pre_migrate: 'Перед миграцией',
  manual: 'Ручная',
};
const SEVERITY_LABELS = {
  critical: 'Критичный',
  high: 'Высокий',
  medium: 'Средний',
  info: 'Информация',
};
const SEVERITY_CLS = {
  critical: 'b-bad',
  high: 'b-warn',
  medium: 'b-mute',
  info: 'b-mute',
};
const auditViewState = { q: '', status: '', severity: '', category: '', incidentsOnly: false, page: 1 };

async function renderDetailedAuditLogs() {
  const isCurrent = beginPageLoad(view);
  setHeader('Подробный журнал аудита', `<div class="hdr-actions"><button type="button" class="btn sm" data-act="nav" data-view="security">← ${tr('Назад к безопасности')}</button></div>`);
  $('#view').innerHTML = `
    <div class="filters">
      <input type="search" id="audQ" placeholder="${tr('Поиск по действию, пользователю, IP…')}" value="${esc(auditViewState.q)}">
      <select id="audCat">
        <option value="">${tr('Все события')}</option>
        <option value="__incidents__" ${auditViewState.incidentsOnly ? 'selected' : ''}>${tr('Только инциденты безопасности')}</option>
        <option value="login_failed" ${auditViewState.category === 'login_failed' ? 'selected' : ''}>${tr('Неудачные попытки входа')}</option>
        <option value="account_lockout" ${auditViewState.category === 'account_lockout' ? 'selected' : ''}>${tr('Блокировки учётных записей')}</option>
        <option value="suspicious_auth" ${auditViewState.category === 'suspicious_auth' ? 'selected' : ''}>${tr('Подозрительная активность')}</option>
        <option value="mfa_failure" ${auditViewState.category === 'mfa_failure' ? 'selected' : ''}>${tr('Ошибки проверки 2FA')}</option>
        <option value="unauthorized_access" ${auditViewState.category === 'unauthorized_access' ? 'selected' : ''}>${tr('Несанкционированный доступ')}</option>
        <option value="security_error" ${auditViewState.category === 'security_error' ? 'selected' : ''}>${tr('Ошибки безопасности')}</option>
      </select>
      <select id="audStatus">
        <option value="">${tr('Все статусы')}</option>
        <option value="success" ${auditViewState.status === 'success' ? 'selected' : ''}>${tr('Успешно')}</option>
        <option value="denied" ${auditViewState.status === 'denied' ? 'selected' : ''}>${tr('Отказано')}</option>
        <option value="failure" ${auditViewState.status === 'failure' ? 'selected' : ''}>${tr('Ошибка')}</option>
      </select>
      <select id="audSev">
        <option value="">${tr('Все уровни')}</option>
        <option value="critical" ${auditViewState.severity === 'critical' ? 'selected' : ''}>${tr('Критичный')}</option>
        <option value="high" ${auditViewState.severity === 'high' ? 'selected' : ''}>${tr('Высокий')}</option>
        <option value="medium" ${auditViewState.severity === 'medium' ? 'selected' : ''}>${tr('Средний')}</option>
        <option value="info" ${auditViewState.severity === 'info' ? 'selected' : ''}>${tr('Информация')}</option>
      </select>
    </div>
    <section class="panel" id="audTablePanel"><div class="empty" aria-busy="true">${tr('Загрузка…')}</div></section>`;

  const loadPage = async () => {
    const panel = $('#audTablePanel');
    if (!panel) return;
    panel.innerHTML = `<div class="empty" aria-busy="true">${tr('Загрузка…')}</div>`;
    const qs = new URLSearchParams({
      paginated: '1',
      page: String(auditViewState.page || 1),
      pageSize: '25',
    });
    if (auditViewState.q.trim()) qs.set('q', auditViewState.q.trim());
    if (auditViewState.status) qs.set('status', auditViewState.status);
    if (auditViewState.severity) qs.set('severity', auditViewState.severity);
    if (auditViewState.incidentsOnly) qs.set('incidentsOnly', '1');
    else if (auditViewState.category) qs.set('category', auditViewState.category);

    try {
      const data = await api('GET', `/api/admin/audit-logs?${qs.toString()}`);
      if (!isCurrent()) return;
      const items = data.items || [];
      const curPage = Number(data.page || 1);
      const totalPages = Number(data.totalPages || 1);
      const total = Number(data.total || 0);
      panel.innerHTML = `
        <div class="sec-panel-head">
          <h2>${tr('Полная история аудита')}</h2>
          <span class="sub">${tr('Всего записей')}: ${total}</span>
        </div>
        ${items.length ? `<table>
          <tr><th>${tr('Дата и время')}</th><th>${tr('Событие')}</th><th class="col-emp">${tr('Пользователь')}</th><th>${tr('Уровень')}</th><th>${tr('Статус')}</th><th>IP</th></tr>
          ${items.map(l => `<tr>
            <td class="sub">${esc(fmtDateTime(l.ts))}</td>
            <td>${l.incidentType ? `<b>${tr(l.incidentType)}</b><div class="sub"><code>${esc(l.action)}</code></div>` : `<code>${esc(l.action)}</code>`}</td>
            <td class="col-emp"><div class="emp-cell">${l.actorName || l.actorUserId ? whoOrPerson(l.actorUserId, l.actorName) : '<span class="muted">—</span>'}${l.actorRole ? `<div class="sub emp-sub">${esc(AppI18n.translate(ACCESS[l.actorRole] || l.actorRole))}</div>` : ''}</div></td>
            <td>${badge(AppI18n.translate(SEVERITY_LABELS[l.severity] || l.severity), SEVERITY_CLS[l.severity] || 'b-mute')}</td>
            <td>${badge(AppI18n.translate(l.status === 'success' ? 'Успешно' : l.status === 'denied' ? 'Отказано' : 'Ошибка'), l.status === 'success' ? 'b-ok' : l.status === 'denied' ? 'b-warn' : 'b-bad')}</td>
            <td class="sub">${esc(l.ipAddress || '—')}</td>
          </tr>`).join('')}
        </table>` : `<div class="empty">${tr('Записи по выбранным фильтрам не найдены')}</div>`}
        <div class="sec-pager">
          <button type="button" class="btn sm" id="audPrev" ${curPage <= 1 ? 'disabled' : ''}>← ${tr('Назад')}</button>
          <span class="sub">${tr('Страница')} ${curPage} / ${totalPages}</span>
          <button type="button" class="btn sm" id="audNext" ${curPage >= totalPages ? 'disabled' : ''}>${tr('Вперёд')} →</button>
        </div>`;
      if ($('#audPrev')) $('#audPrev').onclick = () => { auditViewState.page = Math.max(1, curPage - 1); loadPage(); };
      if ($('#audNext')) $('#audNext').onclick = () => { auditViewState.page = Math.min(totalPages, curPage + 1); loadPage(); };
    } catch (err) {
      if (isCurrent()) panel.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    }
  };

  let audQTimer = null;
  $('#audQ').oninput = e => {
    auditViewState.q = e.target.value;
    auditViewState.page = 1;
    clearTimeout(audQTimer);
    audQTimer = setTimeout(() => { if (isCurrent()) loadPage(); }, 220);
  };
  $('#audCat').onchange = e => {
    const val = e.target.value;
    auditViewState.incidentsOnly = val === '__incidents__';
    auditViewState.category = auditViewState.incidentsOnly ? '' : val;
    auditViewState.page = 1;
    loadPage();
  };
  $('#audStatus').onchange = e => { auditViewState.status = e.target.value; auditViewState.page = 1; loadPage(); };
  $('#audSev').onchange = e => { auditViewState.severity = e.target.value; auditViewState.page = 1; loadPage(); };
  await loadPage();
}

async function renderSecurity(sub) {
  if (view.split('/')[0] !== 'security') return;
  if (!isAdmin() && !hasPerm('security_view')) { go('dashboard'); return; }
  if (sub === 'audit') return renderDetailedAuditLogs();

  const isCurrent = beginPageLoad(view);
  setHeader('Безопасность', isAdmin() ? `
    <div class="hdr-actions">
      <button type="button" class="btn sm" id="secOpenBackups">${tr('Резервные копии')}</button>
      <button type="button" class="btn sm" id="secOpenLogs">${tr('Системные журналы')}</button>
    </div>` : '');
  $('#view').innerHTML = `<div class="panel empty" aria-busy="true">${tr('Загрузка…')}</div>`;

  try {
    const ov = await api('GET', '/api/admin/security/overview');
    if (!isCurrent()) return;

    const incidents = ov.incidents || [];
    const ic = ov.incidentCounts || {};
    const mfa = ov.mfa || {};
    const bk = ov.backups || {};
    const ws = bk.weeklySchedule || {};
    const sys = ov.system || null;

    const statusMeta = ov.status === 'critical'
      ? { label: 'Критическое предупреждение', cls: 'b-bad' }
      : ov.status === 'attention'
        ? { label: 'Требует внимания', cls: 'b-warn' }
        : { label: 'Защищено', cls: 'b-ok' };

    $('#view').innerHTML = `
      <div class="sys-status-grid">
        <section class="panel sys-status-card">
          <div class="sys-card-head">
            <h3>${tr('Статус безопасности системы')}</h3>
            ${badge(AppI18n.translate(statusMeta.label), statusMeta.cls)}
          </div>
          <div class="sys-card-val">${Number(ic.last7Days || 0) === 0 ? tr('Инцидентов нет') : `${tr('Инцидентов за 7 дн.')}: ${Number(ic.last7Days || 0)}`}</div>
          <div class="sub">${tr('Всего записей аудита')}: ${Number(ov.totalAuditRecords || 0)} · ${tr('Цепочка аудита')}: ${ov.auditIntegrity?.healthy === false ? badge(AppI18n.translate('Ошибка'), 'b-bad') : badge(AppI18n.translate('Проверена'), 'b-ok')}</div>
        </section>
        <section class="panel sys-status-card">
          <div class="sys-card-head">
            <h3>${tr('2FA и защита аккаунтов')}</h3>
            ${Number(mfa.privilegedWithoutMfa || 0) === 0
              ? badge(AppI18n.translate('Защищено'), 'b-ok')
              : badge(`${AppI18n.translate('Без 2FA')}: ${Number(mfa.privilegedWithoutMfa)}`, 'b-bad')}
          </div>
          <div class="sys-card-val">2FA: ${Number(mfa.mfaEnabledUsers || 0)} / ${Number(mfa.totalActiveUsers || 0)}</div>
          <div class="sub">${tr('Блокировок входа')}: ${Number(mfa.activeLockouts || 0)} · ${tr('Активных сессий')}: ${Number(mfa.activeSessions || 0)}</div>
        </section>
        <section class="panel sys-status-card">
          <div class="sys-card-head">
            <h3>${tr('Резервное копирование')}</h3>
            ${bk.verifiedCount > 0 && !ws.due
              ? badge(AppI18n.translate('Проверено'), 'b-ok')
              : badge(AppI18n.translate(ws.due ? 'Требуется копия' : 'Копий пока нет'), 'b-warn')}
          </div>
          <div class="sys-card-val">${Number(bk.verifiedCount || 0)} / ${Number(bk.totalCount || 0)} · AES-256-GCM</div>
          <div class="sub">${tr('Последняя успешная')}: <b>${bk.lastSuccessfulAt ? esc(fmtDateTime(bk.lastSuccessfulAt)) : tr('Не создавались')}</b></div>
          ${isAdmin() ? `<div class="mt-8"><button type="button" class="btn sm" id="secGoBackupCenter">${tr('Открыть центр копий')}</button></div>` : ''}
        </section>
      </div>

      <section class="panel">
        <div class="sec-panel-head">
          <div>
            <h2>${tr('Инциденты безопасности')}</h2>
            <p class="sub">${tr('Отображаются только важные события безопасности (неудачные входы, блокировки, ошибки 2FA и несанкционированный доступ).')}</p>
          </div>
          <button type="button" class="btn sm" id="btnDetailedAudit">${tr('Подробный журнал аудита')}</button>
        </div>
        ${incidents.length ? `<table>
          <tr><th>${tr('Дата и время')}</th><th>${tr('Тип инцидента')}</th><th class="col-emp">${tr('Пользователь')}</th><th>${tr('Уровень')}</th><th>IP</th></tr>
          ${incidents.map(l => `<tr>
            <td class="sub">${esc(fmtDateTime(l.ts))}</td>
            <td><b>${tr(l.incidentType || l.action)}</b><div class="sub"><code>${esc(l.action)}</code></div></td>
            <td class="col-emp"><div class="emp-cell">${l.actorName || l.actorUserId ? whoOrPerson(l.actorUserId, l.actorName) : '<span class="muted">—</span>'}${l.actorRole ? `<div class="sub emp-sub">${esc(AppI18n.translate(ACCESS[l.actorRole] || l.actorRole))}</div>` : ''}</div></td>
            <td>${badge(AppI18n.translate(SEVERITY_LABELS[l.severity] || l.severity), SEVERITY_CLS[l.severity] || 'b-mute')}</td>
            <td class="sub">${esc(l.ipAddress || '—')}</td>
          </tr>`).join('')}
        </table>` : `<div class="alert-banner alert-ok mb-0">${tr('Проблем безопасности не обнаружено.')}</div>`}
      </section>

      ${sys ? `
        <details class="panel sec-expand">
          <summary>${tr('Технические сведения безопасности')}</summary>
          <div class="ro-grid mt-12">
            <div><span>Node.js</span>${esc(sys.nodeVersion)}</div>
            <div><span>${tr('Хранилище вне кода')}</span>${badge(AppI18n.translate(sys.storageIsolatedFromAppRoot ? 'Да' : 'Внутри каталога разработки'), sys.storageIsolatedFromAppRoot ? 'b-ok' : 'b-warn')}</div>
            <div><span>MySQL / MariaDB</span>${badge(sys.dbConnected ? `${sys.dbVersion || 'MySQL'} · v${sys.schemaVersion}` : AppI18n.translate('Недоступно'), sys.dbConnected ? 'b-ok' : 'b-bad')}</div>
            <div><span>${tr('Защищённые cookie и HTTPS')}</span>${badge(AppI18n.translate(sys.cookieSecure && sys.httpsRedirect ? 'Активно' : 'Локальный режим'), sys.cookieSecure && sys.httpsRedirect ? 'b-ok' : 'b-mute')}</div>
            <div><span>${tr('Доверенный прокси')}</span>${badge(AppI18n.translate(sys.trustProxy ? 'Включён' : 'Отключён'), sys.trustProxy ? 'b-ok' : 'b-mute')}</div>
            <div><span>${tr('Применено миграций')}</span>${Number(sys.migrationsCount || 0)}</div>
          </div>
        </details>` : ''}`;

    $('#btnDetailedAudit').onclick = () => {
      auditViewState.page = 1;
      go('security/audit');
    };
    if ($('#secOpenBackups')) $('#secOpenBackups').onclick = () => go('system/backups');
    if ($('#secOpenLogs')) $('#secOpenLogs').onclick = () => go('system/logs');
    if ($('#secGoBackupCenter')) $('#secGoBackupCenter').onclick = () => go('system/backups');
  } catch (err) {
    if (isCurrent()) $('#view').innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
  }
}

/* ---------- Файлы сотрудников и обмен ---------- */
const fileFilter = { folderId: '', status: 'active', q: '' };
const storageFilter = { q: '' };
const fmtMb = b => `${(Number(b || 0) / 1048576).toFixed(1)} ${AppI18n.translate('МБ')}`;

function uploadFileStream(file, { folderId = null, taskId = null, projectId = null, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/v1/files/upload');
    xhr.withCredentials = true;
    const token = csrfToken || readCookie('csrf_token');
    xhr.setRequestHeader('X-Requested-With', 'fetch');
    if (token) xhr.setRequestHeader('X-CSRF-Token', token);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    if (folderId) xhr.setRequestHeader('X-Folder-Id', String(folderId));
    if (taskId) xhr.setRequestHeader('X-Task-Id', String(taskId));
    if (projectId) xhr.setRequestHeader('X-Project-Id', String(projectId));

    xhr.upload.onprogress = e => {
      if (e.lengthComputable && onProgress) {
        onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)), e.loaded, e.total);
      }
    };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(100, file.size, file.size);
        resolve(data);
      } else {
        reject(new Error(data?.error || `Ошибка загрузки (${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error('Ошибка сети при передаче файла'));
    xhr.send(file);
  });
}

async function downloadSharedFile(fileId) {
  try {
    const token = csrfToken || readCookie('csrf_token');
    const res = await fetch(`/api/v1/files/${fileId}/download`, {
      credentials: 'same-origin',
      headers: token ? { 'X-CSRF-Token': token } : {},
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      throw new Error(d.error || 'Ошибка скачивания');
    }
    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    const m = /filename="([^"]+)"/.exec(cd);
    const a = document.createElement('a');
    const objUrl = URL.createObjectURL(blob);
    a.href = objUrl;
    a.download = m ? m[1] : `file-${fileId}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
  } catch (err) { toast(err.message, true); }
}

function openShareModal(fileId, fileName) {
  const recipients = S.users.filter(u => u.active && u.id !== S.me.id).map(u => ({ value: u.id, label: u.name }));
  if (!recipients.length) return toast('Нет доступных сотрудников для передачи', true);
  openForm({
    title: `Передать файл: ${fileName}`,
    fields: [
      { name: 'targetUserId', label: 'Сотрудник', type: 'select', required: true, options: recipients },
      { name: 'permission', label: 'Доступ', type: 'select', options: [{ value: 'download', label: 'Скачивание' }, { value: 'view', label: 'Только просмотр в списке' }], default: 'download' },
      { name: 'expiresDays', label: 'Срок доступа (дней, пусто = бессрочно)', type: 'number' },
      { name: 'note', label: 'Комментарий', type: 'textarea', full: true },
    ],
    onSave: d => api('POST', `/api/files/${fileId}/share`, {
      targetUserId: Number(d.targetUserId),
      permission: d.permission,
      expiresDays: d.expiresDays ? Number(d.expiresDays) : null,
      note: d.note,
    }),
  });
}

async function renderFiles() {
  if (view !== 'files') return;
  if (window.SmartTechIntegrations && window.SmartTechIntegrations.getFilesSource() !== 'internal') {
    return window.SmartTechIntegrations.renderExternalFilesTab(renderFiles);
  }
  const isCurrent = beginPageLoad('files');
  setHeader('Файлы и обмен', `<div class="hdr-actions">
    <button class="btn" id="btnNewFolder">+ Папка</button>
    <button class="btn ${fileFilter.status === 'trashed' ? 'primary' : ''}" id="btnToggleTrash">${fileFilter.status === 'trashed' ? 'Активные файлы' : 'Корзина'}</button>
  </div>`);
  $('#view').innerHTML = '<div class="panel">Загрузка файлов…</div>';
  try {
    const q = new URLSearchParams({ status: fileFilter.status });
    if (fileFilter.folderId) q.set('folderId', fileFilter.folderId);
    const [data, gdDocsRes] = await Promise.all([
      api('GET', `/api/files?${q.toString()}`),
      fileFilter.status === 'active'
        ? api('GET', '/api/integrations/google/attachments?targetType=document&docScope=company').catch(() => ({ attachments: [] }))
        : Promise.resolve({ attachments: [] }),
    ]);
    if (!isCurrent()) return;
    const qt = data.quota;
    const srv = data.serverStorage;
    const srvWarn = ['upload_blocked', 'critical'].includes(srv?.protectionLevel)
      ? `<div class="alert-banner alert-warn">${esc(AppI18n.translate('Загрузка временно недоступна. Обратитесь к администратору.'))}</div>`
      : '';

    const taskOpts = S.tasks.map(t => `<option value="${t.id}">${esc(t.title)} (${esc(project(t.projectId)?.name || '')})</option>`).join('');
    const folderOpts = data.folders.map(fl => `<option value="${fl.id}" ${String(fileFilter.folderId) === String(fl.id) ? 'selected' : ''}>📁 ${esc(fl.name)}</option>`).join('');
    const colleagueOpts = S.users.filter(u => u.active && u.id !== S.me.id).map(u => `<option value="${u.id}">${esc(u.name)}</option>`).join('');
    const fq = fileFilter.q.trim().toLowerCase();
    const myFiles = data.files.filter(f => !fq || `${f.originalName} ${f.mimeType || ''}`.toLowerCase().includes(fq));
    const sharedList = data.sharedWithMe.filter(f => !fq || `${f.originalName} ${f.ownerName || ''} ${f.shareNote || ''}`.toLowerCase().includes(fq));
    const gdDocs = (gdDocsRes?.attachments || []).filter(a => !fq || `${a.name} ${a.mimeType || ''} ${a.attachedByName || ''}`.toLowerCase().includes(fq));

    $('#view').innerHTML = `
      ${window.SmartTechIntegrations ? window.SmartTechIntegrations.filesSourceBarHtml() : ''}
      ${srvWarn}
      <div class="panel">
        <h2>Моё дисковое пространство</h2>
        <div class="cards">
          <div class="stat"><div class="v">${esc(fmtBytes(qt.usedBytes))}</div><div class="l">Использовано из ${esc(fmtBytes(qt.maxStorageBytes))}</div><div class="mb-sub">${esc(fmtMb(qt.usedBytes))} / ${esc(fmtMb(qt.maxStorageBytes))}</div></div>
          <div class="stat"><div class="v">${esc(fmtBytes(qt.freeBytes))}</div><div class="l">Свободно (${esc(Math.max(0, Math.round((100 - Number(qt.usedPct || 0)) * 10) / 10))}%)</div><div class="mb-sub">${esc(fmtMb(qt.freeBytes))}</div></div>
          <div class="stat"><div class="v">${esc(fmtBytes(qt.dailyUploadUsed))}</div><div class="l">Загружено сегодня / ${esc(fmtBytes(qt.dailyUploadBytes))}</div></div>
          <div class="stat"><div class="v">${esc(fmtBytes(qt.dailyDownloadUsed))}</div><div class="l">Скачано сегодня / ${esc(fmtBytes(qt.dailyDownloadBytes))}</div></div>
        </div>
        ${progBar(Math.min(100, Math.round(qt.usedPct)))}
        <div class="sub mt-12">Макс. размер файла: ${esc(fmtBytes(qt.maxFileBytes))} · Разрешённые типы: ${esc(qt.allowedExtensions)}</div>
      </div>

      ${fileFilter.status === 'active' ? `<div class="panel">
        <h2>Быстрая загрузка и передача файлов</h2>
        ${!qt.canUpload ? `<div class="alert-banner alert-warn">Загрузка файлов ограничена администратором или достигнут лимит диска.</div>` : ''}
        <div class="filters">
          <select id="upFolder"><option value="">Корневая папка</option>${folderOpts}</select>
          <select id="upTask"><option value="">Без привязки к задаче</option>${taskOpts}</select>
          <select id="upShareTo"><option value="">Не передавать сразу (личный файл)</option>${colleagueOpts}</select>
        </div>
        <div id="upDropZone" class="dropzone ${qt.canUpload ? '' : 'disabled'}" role="region">
          <div class="dz-title">Перетащите файлы сюда или нажмите «Выбрать файлы»</div>
          <div class="dz-sub" id="upSelectedInfo"><span>Поддерживается выбор нескольких файлов</span> · <span>Макс. размер файла:</span> <span>${esc(fmtBytes(qt.maxFileBytes))}</span></div>
          <div class="dz-controls">
            <input type="file" id="upFileInput" class="visually-hidden" multiple ${qt.canUpload ? '' : 'disabled'}>
            <button type="button" class="btn" id="upBrowseBtn" ${qt.canUpload ? '' : 'disabled'}>Выбрать файлы</button>
            <button type="button" class="btn primary" id="upStartBtn" ${qt.canUpload ? '' : 'disabled'}>Загрузить</button>
          </div>
        </div>
        <div id="upProgWrap" class="upload-bar" hidden><progress class="pbar" id="upProgBar" max="100" value="0"></progress><span id="upProgPct">0%</span></div>
        <div id="upProgMeta" class="upload-meta" hidden></div>
      </div>` : ''}

      <div class="panel">
        <div class="hdr-actions mb-8">
          <h2>${fileFilter.status === 'trashed' ? 'Корзина' : 'Мои файлы'} (${myFiles.length})</h2>
          <input id="fileSearch" class="w-auto" placeholder="Поиск по названию файла" value="${esc(fileFilter.q)}">
          <select id="filterFolder" class="w-auto"><option value="">Все папки</option><option value="root" ${fileFilter.folderId === 'root' ? 'selected' : ''}>Только корень</option>${folderOpts}</select>
          ${fileFilter.folderId && fileFilter.folderId !== 'root' ? `<button class="btn sm danger" id="btnDelFolder">Удалить выбранную папку</button>` : ''}
        </div>
        ${myFiles.length ? `<table><tr><th>Файл</th><th>Размер</th><th>Папка / Задача</th><th>Доступ</th><th>Дата</th><th></th></tr>
        ${myFiles.map(f => {
          const fld = data.folders.find(x => x.id === f.folderId);
          const tsk = S.tasks.find(x => x.id === f.taskId);
          const shares = (f.shares || []).map(s => `<span class="share-chip">${esc(s.sharedWithName)} (${esc(AppI18n.translate(s.permission === 'download' ? 'Скачивание' : 'Просмотр'))})${f.status === 'active' ? `<button type="button" data-unshare-f="${f.id}" data-share-id="${s.id}" title="${esc(AppI18n.translate('Отозвать доступ'))}">×</button>` : ''}</span>`).join('');
          return `<tr>
            <td><b>${esc(f.originalName)}</b><div class="sub">${esc(f.mimeType)}</div></td>
            <td>${esc(fmtBytes(f.sizeBytes))}<div class="mb-sub">${esc(fmtMb(f.sizeBytes))}</div></td>
            <td class="sub">${fld ? '📁 ' + esc(fld.name) : '—'}${tsk ? ' · ✅ ' + esc(tsk.title) : ''}</td>
            <td>${shares || '<span class="muted">Личный</span>'}</td>
            <td class="sub">${esc(fmtDateTime(f.createdAt))}</td>
            <td class="row-actions">
              ${f.status === 'active' ? `<button class="btn sm" data-prev-f="${f.id}" data-prev-name="${esc(f.originalName)}" data-prev-mime="${esc(f.mimeType || '')}" data-prev-dl="1">${AppI18n.translate('Просмотр')}</button>` : ''}
              <button class="btn sm" data-dl-f="${f.id}">Скачать</button>
              ${f.status === 'active' ? `<button class="btn sm" data-share-f="${f.id}" data-share-name="${esc(f.originalName)}">Передать</button>` : ''}
              ${f.status === 'trashed' ? `<button class="btn sm" data-restore-f="${f.id}">Восстановить</button>` : ''}
              <button class="btn sm danger" data-del-f="${f.id}" data-perm="${f.status === 'trashed' ? '1' : '0'}">${f.status === 'trashed' ? 'Удалить навсегда' : 'В корзину'}</button>
            </td></tr>`;
        }).join('')}</table>` : '<div class="empty">Файлов нет</div>'}
      </div>

      ${fileFilter.status === 'active' ? `<div class="panel">
        <h2>Переданные мне файлы (${sharedList.length})</h2>
        ${sharedList.length ? `<table><tr><th>Файл</th><th>Размер</th><th class="col-emp">Отправитель</th><th>Права</th><th>Комментарий</th><th></th></tr>
        ${sharedList.map(f => `<tr>
          <td><b>${esc(f.originalName)}</b></td>
          <td>${esc(fmtBytes(f.sizeBytes))}<div class="mb-sub">${esc(fmtMb(f.sizeBytes))}</div></td>
          <td class="col-emp">${whoOrPerson(f.ownerId, f.ownerName)}</td>
          <td>${badge(f.sharePermission === 'download' ? 'Скачивание' : 'Просмотр')}</td>
          <td class="sub">${esc(f.shareNote || '—')}</td>
          <td class="row-actions">
            <button class="btn sm" data-prev-f="${f.id}" data-prev-name="${esc(f.originalName)}" data-prev-mime="${esc(f.mimeType || '')}" data-prev-dl="${f.sharePermission === 'download' ? '1' : '0'}">${AppI18n.translate('Просмотр')}</button>
            ${f.sharePermission === 'download' ? `<button class="btn sm" data-dl-f="${f.id}">Скачать</button>` : ''}
          </td>
        </tr>`).join('')}</table>` : '<div class="empty">Вам пока не передавали файлы</div>'}
      </div>
      <div class="panel" id="companyDriveDocsPanel">
        <div class="hdr-actions mb-8">
          <h2>Документы из Google Drive (${gdDocs.length})</h2>
          <button type="button" class="btn sm primary gdrive-btn" id="docGoogleDriveBtn">Прикрепить из Google Drive</button>
        </div>
        <div class="sub mb-8">Файлы хранятся в Google Drive и прикрепляются как ссылки без копирования и изменения прав доступа.</div>
        <div id="companyDriveDocsList">${gdDocs.length && window.SmartTechIntegrations
          ? window.SmartTechIntegrations.renderGoogleAttachmentRows(gdDocs, {
              canDeleteFn: att => att.attachedBy === S.me?.id || isAdmin(),
            })
          : '<div class="empty">Прикреплённых документов Google Drive пока нет</div>'}</div>
      </div>` : ''}`;

    window.SmartTechIntegrations?.bindFilesSourceBar($('#view'), renderFiles);
    if ($('#companyDriveDocsList') && gdDocs.length) {
      window.SmartTechIntegrations?.bindGoogleAttachmentRows($('#companyDriveDocsList'), gdDocs, { onDeleted: renderFiles });
    }
    if ($('#docGoogleDriveBtn') && window.SmartTechIntegrations) {
      $('#docGoogleDriveBtn').onclick = () => window.SmartTechIntegrations.attachFromGoogleDrive({
        targetType: 'document',
        docScope: 'company',
        returnView: 'files',
        onAttached: renderFiles,
      });
    }
    $('#btnToggleTrash').onclick = () => { fileFilter.status = fileFilter.status === 'trashed' ? 'active' : 'trashed'; renderFiles(); };
    $('#filterFolder').onchange = e => { fileFilter.folderId = e.target.value; renderFiles(); };
    bindSearch('#fileSearch', v => fileFilter.q = v, renderFiles, { debounceMs: 220 });
    $('#btnNewFolder').onclick = () => openForm({
      title: 'Новая папка',
      fields: [
        { name: 'name', label: 'Название папки', required: true, full: true },
        { name: 'parentId', label: 'Внутри папки', type: 'select', options: [{ value: '', label: 'Корень' }, ...data.folders.map(x => ({ value: x.id, label: x.name }))] },
      ],
      onSave: d => api('POST', '/api/folders', { name: d.name, parentId: d.parentId ? Number(d.parentId) : null }).then(() => renderFiles()),
    });
    if ($('#btnDelFolder')) {
      $('#btnDelFolder').onclick = async () => {
        if (!confirm(AppI18n.translate('Удалить папку (файлы внутри будут перенесены в корзину)?'))) return;
        try { await api('DELETE', `/api/folders/${fileFilter.folderId}?force=1`); fileFilter.folderId = ''; renderFiles(); toast('Папка удалена'); }
        catch (err) { toast(err.message, true); }
      };
    }
    if ($('#upStartBtn')) {
      let queuedFiles = [];
      const setQueued = list => {
        queuedFiles = Array.from(list || []);
        const info = $('#upSelectedInfo');
        if (!info) return;
        if (!queuedFiles.length) {
          info.textContent = `${AppI18n.translate('Поддерживается выбор нескольких файлов')} · ${AppI18n.translate('Макс. размер файла:')} ${fmtBytes(qt.maxFileBytes)}`;
        } else {
          const sum = queuedFiles.reduce((acc, f) => acc + f.size, 0);
          info.textContent = `${AppI18n.translate('Выбрано файлов:')} ${queuedFiles.length} (${fmtBytes(sum)} / ${fmtMb(sum)})`;
        }
      };
      const runUpload = async filesList => {
        const files = Array.from(filesList || []);
        if (!files.length) return toast('Выберите файл', true);
        if (!qt.canUpload) return toast('Загрузка файлов ограничена администратором или достигнут лимит диска.', true);
        const totalAll = files.reduce((s, f) => s + f.size, 0) || 1;
        const folderId = $('#upFolder').value ? Number($('#upFolder').value) : null;
        const taskId = $('#upTask').value ? Number($('#upTask').value) : null;
        const shareUserId = $('#upShareTo')?.value ? Number($('#upShareTo').value) : null;
        let doneBytes = 0;
        let dedupCount = 0;
        let sharedCount = 0;
        $('#upStartBtn').disabled = true;
        if ($('#upBrowseBtn')) $('#upBrowseBtn').disabled = true;
        $('#upProgWrap').hidden = false;
        $('#upProgMeta').hidden = false;
        try {
          for (let i = 0; i < files.length; i++) {
            const file = files[i];
            const res = await uploadFileStream(file, {
              folderId,
              taskId,
              onProgress: (_pct, loaded = 0) => {
                const overall = Math.min(100, Math.round(((doneBytes + loaded) / totalAll) * 100));
                $('#upProgBar').value = overall;
                $('#upProgPct').textContent = `${overall}%`;
                $('#upProgMeta').textContent = `${i + 1}/${files.length}: ${file.name} · ${fmtMb(doneBytes + loaded)} / ${fmtMb(totalAll)}`;
              },
            });
            doneBytes += file.size;
            if (res?.deduplicated) dedupCount++;
            if (shareUserId && res?.file?.id) {
              await api('POST', `/api/files/${res.file.id}/share`, { targetUserId: shareUserId, permission: 'download' });
              sharedCount++;
            }
          }
          if (sharedCount) toast('Файлы загружены и переданы сотруднику');
          else if (files.length === 1) toast(dedupCount ? 'Файл загружен (дедупликация SHA-256)' : 'Файл успешно загружен');
          else toast(`Загружено файлов: ${files.length}`);
          renderFiles();
        } catch (err) { toast(err.message, true); }
        finally {
          if ($('#upStartBtn')) $('#upStartBtn').disabled = !qt.canUpload;
          if ($('#upBrowseBtn')) $('#upBrowseBtn').disabled = !qt.canUpload;
          if ($('#upProgWrap')) $('#upProgWrap').hidden = true;
          if ($('#upProgMeta')) $('#upProgMeta').hidden = true;
        }
      };
      $('#upBrowseBtn')?.addEventListener('click', e => {
        e.stopPropagation();
        if (qt.canUpload) $('#upFileInput').click();
      });
      $('#upStartBtn').onclick = e => {
        e.stopPropagation();
        runUpload(queuedFiles.length ? queuedFiles : $('#upFileInput').files);
      };
      $('#upFileInput').onchange = () => setQueued($('#upFileInput').files);
      const dz = $('#upDropZone');
      if (dz && qt.canUpload) {
        dz.onclick = e => {
          if (!e.target.closest('button,select,input')) $('#upFileInput').click();
        };
        dz.ondragover = e => { e.preventDefault(); dz.classList.add('over'); };
        dz.ondragleave = () => dz.classList.remove('over');
        dz.ondrop = e => {
          e.preventDefault();
          dz.classList.remove('over');
          const dropped = e.dataTransfer?.files;
          if (dropped?.length) {
            setQueued(dropped);
            runUpload(dropped);
          }
        };
      }
    }
    document.querySelectorAll('[data-unshare-f]').forEach(b => b.onclick = async () => {
      try {
        await api('DELETE', `/api/files/${b.dataset.unshareF}/share/${b.dataset.shareId}`);
        toast('Доступ отозван');
        renderFiles();
      } catch (err) { toast(err.message, true); }
    });
    document.querySelectorAll('[data-prev-f]').forEach(b => b.onclick = () => openTaskAttachmentPreview({
      source: 'direct',
      fileId: Number(b.dataset.prevF),
      name: b.dataset.prevName || 'file',
      mimeType: b.dataset.prevMime || '',
      allowDownload: b.dataset.prevDl !== '0',
    }));
    document.querySelectorAll('[data-dl-f]').forEach(b => b.onclick = () => downloadSharedFile(Number(b.dataset.dlF)));
    document.querySelectorAll('[data-share-f]').forEach(b => b.onclick = () => openShareModal(Number(b.dataset.shareF), b.dataset.shareName));
    document.querySelectorAll('[data-restore-f]').forEach(b => b.onclick = async () => {
      try { await api('POST', `/api/files/${b.dataset.restoreF}/restore`); toast('Восстановлено'); renderFiles(); }
      catch (err) { toast(err.message, true); }
    });
    document.querySelectorAll('[data-del-f]').forEach(b => b.onclick = async () => {
      const perm = b.dataset.perm === '1';
      if (perm && !confirm(AppI18n.translate('Удалить файл навсегда?'))) return;
      try { await api('DELETE', `/api/files/${b.dataset.delF}${perm ? '?permanent=1' : ''}`); toast(perm ? 'Удалено навсегда' : 'Перемещено в корзину'); renderFiles(); }
      catch (err) { toast(err.message, true); }
    });
  } catch (err) {
    if (isCurrent()) $('#view').innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
  }
}

/* ---------- Управление хранилищем и квотами (Admin / Super Admin) ---------- */
async function renderStorage() {
  if (view !== 'storage') return;
  const isCurrent = beginPageLoad('storage');
  if (!isAdmin() && !hasPerm('storage_view')) { go('dashboard'); return; }
  setHeader('Управление хранилищем', isSuperAdmin() ? `<div class="hdr-actions">
    <button class="btn" id="btnStorageCleanup">Очистить temp / корзину / логи</button>
    <button class="btn primary" id="btnStorageSettings">Настройки лимитов</button>
  </div>` : '');
  $('#view').innerHTML = '<div class="panel">Загрузка статистики хранилища…</div>';
  try {
    const dash = await api('GET', '/api/admin/storage/dashboard');
    if (!isCurrent()) return;
    const d = dash.disk;
    const br = d.breakdown;
    const tr = dash.transfers;
    const lvlCls = d.protectionLevel === 'ok' ? 'b-ok' : ['warning', 'admin_notify'].includes(d.protectionLevel) ? 'b-warn' : 'b-bad';

    $('#view').innerHTML = `
      ${d.protectionLevel !== 'ok' ? `<div class="alert-banner ${['upload_blocked', 'critical'].includes(d.protectionLevel) ? 'alert-bad' : 'alert-warn'}">
        Уровень защиты диска: <b>${esc(d.protectionLevel)}</b> (${esc(d.usedPct)}%) · Пороги: ${d.thresholds.warnPct}% / ${d.thresholds.notifyPct}% / ${d.thresholds.blockUploadPct}% / ${d.thresholds.criticalPct}%
      </div>` : ''}
      <div class="panel">
        <h2>Состояние диска хостинга (${esc(d.quotaSource)}) ${badge(`${d.protectionLevel} · ${d.usedPct}%`, lvlCls)}</h2>
        <div class="cards">
          <div class="stat"><div class="v">${esc(fmtBytes(d.totalBytes))}</div><div class="l">Всего места (${esc(fmtMbGb(d.totalBytes))})</div></div>
          <div class="stat"><div class="v">${esc(fmtBytes(d.usedBytes))}</div><div class="l">Занято (${esc(d.usedPct)}%)</div></div>
          <div class="stat"><div class="v">${esc(fmtBytes(d.availableBytes))}</div><div class="l">Доступно (${esc((100 - d.usedPct).toFixed(2))}%)</div></div>
          <div class="stat"><div class="v">${br.totalFilesCount}</div><div class="l">Всего файлов (${br.uniqueBlobsCount} уник. блоков)</div></div>
        </div>
        ${progBar(Math.min(100, Math.round(d.usedPct)))}
        <div class="cards mt-12">
          <div class="stat"><div class="v">${esc(fmtBytes(br.applicationStorageBytes))}</div><div class="l">Файлы на диске (экономия дедуп.: ${esc(fmtBytes(br.deduplicationSavedBytes))})</div></div>
          <div class="stat"><div class="v">${esc(fmtBytes(br.databaseBytes))}</div><div class="l">База данных</div></div>
          <div class="stat"><div class="v">${esc(fmtBytes(br.backupBytes))}</div><div class="l">Резервные копии</div></div>
          <div class="stat"><div class="v">${esc(fmtBytes(br.logsBytes))}</div><div class="l">Логи</div></div>
          <div class="stat"><div class="v">${esc(fmtBytes(br.tempBytes))}</div><div class="l">Временные файлы</div></div>
        </div>
      </div>

      <div class="panel">
        <h2>Объём передачи файлов (Upload + Download)</h2>
        <div class="cards">
          <div class="stat"><div class="v">${esc(fmtBytes(tr.daily.totalBytes))}</div><div class="l">За сутки (⬆ ${esc(fmtBytes(tr.daily.uploadBytes))} / ⬇ ${esc(fmtBytes(tr.daily.downloadBytes))})</div></div>
          <div class="stat"><div class="v">${esc(fmtBytes(tr.weekly.totalBytes))}</div><div class="l">За неделю (⬆ ${esc(fmtBytes(tr.weekly.uploadBytes))} / ⬇ ${esc(fmtBytes(tr.weekly.downloadBytes))})</div></div>
          <div class="stat"><div class="v">${esc(fmtBytes(tr.monthly.totalBytes))}</div><div class="l">За месяц (⬆ ${esc(fmtBytes(tr.monthly.uploadBytes))} / ⬇ ${esc(fmtBytes(tr.monthly.downloadBytes))})</div></div>
        </div>
      </div>

      <div class="panel">
        <div class="hdr-actions mb-8">
          <h2>Использование пространства по сотрудникам</h2>
          <input id="storageUserSearch" class="w-auto" placeholder="Поиск сотрудника" value="${esc(storageFilter.q)}">
        </div>
        <table><thead><tr><th class="col-emp">Сотрудник</th><th>Использовано</th><th>Лимит</th><th>Занято %</th><th>За сутки (⬆/⬇)</th><th>Права</th><th></th></tr></thead>
        <tbody id="storageUserTbody">
        ${dash.perUser.map(u => `<tr data-storage-search="${esc(`${u.name} ${u.email}`.toLowerCase())}"${storageFilter.q.trim() && !`${u.name} ${u.email}`.toLowerCase().includes(storageFilter.q.trim().toLowerCase()) ? ' hidden' : ''}>
          <td class="col-emp"><div class="emp-cell">${whoOrPerson(u.userId, u.name)}${u.email ? `<div class="sub emp-sub" title="${esc(u.email)}">${esc(u.email)}</div>` : ''}</div></td>
          <td>${esc(fmtBytes(u.usedBytes))}<div class="mb-sub">${esc(fmtMb(u.usedBytes))}</div></td>
          <td>${esc(fmtBytes(u.maxStorageBytes))}<div class="mb-sub">${esc(fmtMb(u.maxStorageBytes))}</div></td>
          <td>${progBar(Math.min(100, Math.round(u.usedPct)))}</td>
          <td class="sub">${esc(fmtBytes(u.dailyUploadUsed))} / ${esc(fmtBytes(u.dailyDownloadUsed))}</td>
          <td>${u.canUpload ? badge('⬆') : badge('⬆ нет', 'b-bad')} ${u.canDownload ? badge('⬇') : badge('⬇ нет', 'b-bad')}</td>
          <td class="row-actions">${isSuperAdmin() || u.access !== 'super_admin' ? `<button class="btn sm" data-edit-quota="${u.userId}">Квота (МБ)</button>` : ''}</td>
        </tr>`).join('')}</tbody></table>
      </div>

      ${dash.alerts.length ? `<div class="panel"><h2>Предупреждения хранилища</h2><table>
        <tr><th>Время</th><th>Уровень</th><th>Заполнение</th><th>Сообщение</th></tr>
        ${dash.alerts.map(a => `<tr><td class="sub">${esc(fmtDateTime(a.createdAt))}</td><td>${badge(a.level, 'b-warn')}</td><td>${esc(a.usedPct)}%</td><td>${esc(a.message)}</td></tr>`).join('')}
      </table></div>` : ''}`;

    const storageSearchEl = $('#storageUserSearch');
    if (storageSearchEl) {
      storageSearchEl.oninput = e => {
        storageFilter.q = e.target.value;
        const q = storageFilter.q.trim().toLowerCase();
        document.querySelectorAll('#storageUserTbody tr[data-storage-search]').forEach(trEl => {
          trEl.hidden = Boolean(q && !trEl.dataset.storageSearch.includes(q));
        });
      };
    }
    const presetChipsHtml = targetField => `<div class="preset-row">${[
      [50, '50 МБ'], [100, '100 МБ'], [250, '250 МБ'], [500, '500 МБ'], [1024, '1 ГБ'], [2048, '2 ГБ'], [5120, '5 ГБ'],
    ].map(([mb, lbl]) => `<button type="button" class="btn sm preset-btn" data-preset-field="${targetField}" data-preset-val="${mb}">${lbl}</button>`).join('')}</div>`;
    const wirePresetButtons = () => {
      document.querySelectorAll('#dlgForm [data-preset-field]').forEach(btn => {
        btn.onclick = () => {
          const inp = $(`#dlgForm [name="${btn.dataset.presetField}"]`);
          if (inp) inp.value = btn.dataset.presetVal;
        };
      });
    };

    if ($('#btnStorageCleanup')) {
      $('#btnStorageCleanup').onclick = async () => {
        try {
          const r = await api('POST', '/api/admin/storage/cleanup', {});
          toast(`Очищено: temp=${r.removedTempFiles}, корзина=${r.removedExpiredTrash}, логи=${r.removedOldLogs}`);
          renderStorage();
        } catch (err) { toast(err.message, true); }
      };
    }
    if ($('#btnStorageSettings')) {
      const s = dash.settings;
      const toMb = b => Math.round(b / 1048576);
      $('#btnStorageSettings').onclick = () => openForm({
        title: 'Глобальные настройки и защита диска (Super Admin)',
        values: {
          defaultMaxStorageMb: toMb(s.defaultMaxStorageBytes),
          defaultMaxFileMb: toMb(s.defaultMaxFileBytes),
          defaultDailyUploadMb: toMb(s.defaultDailyUploadBytes),
          defaultDailyDownloadMb: toMb(s.defaultDailyDownloadBytes),
          hostingQuotaGb: s.hostingQuotaBytes ? (s.hostingQuotaBytes / 1073741824).toFixed(2) : '',
          defaultAllowedExtensions: s.defaultAllowedExtensions,
          defaultRetentionDays: s.defaultRetentionDays,
          warnPct: s.warnPct,
          notifyPct: s.notifyPct,
          blockUploadPct: s.blockUploadPct,
          criticalPct: s.criticalPct,
          maxConcurrentTransfers: s.maxConcurrentTransfers,
          trashRetentionDays: s.trashRetentionDays,
          logRetentionDays: s.logRetentionDays,
        },
        fields: [
          { name: 'defaultMaxStorageMb', label: 'Макс. хранилище сотрудника (МБ)', type: 'number', required: true },
          { name: 'defaultMaxFileMb', label: 'Макс. размер файла (МБ)', type: 'number', required: true },
          { name: 'defaultDailyUploadMb', label: 'Дневной лимит загрузки (МБ)', type: 'number', required: true },
          { name: 'defaultDailyDownloadMb', label: 'Дневной лимит скачивания (МБ)', type: 'number', required: true },
          { name: 'hostingQuotaGb', label: 'Квота хостинга cPanel (ГБ, пусто = авто ОС)', type: 'number' },
          { name: 'maxConcurrentTransfers', label: 'Одновременных загрузок на юзера', type: 'number', required: true },
          { name: 'warnPct', label: 'Порог Warning (%)', type: 'number', required: true },
          { name: 'notifyPct', label: 'Порог Admin Notify (%)', type: 'number', required: true },
          { name: 'blockUploadPct', label: 'Порог Block Uploads (%)', type: 'number', required: true },
          { name: 'criticalPct', label: 'Порог Critical Protection (%)', type: 'number', required: true },
          { name: 'defaultRetentionDays', label: 'Срок хранения файлов (дней, 0=бессрочно)', type: 'number', required: true },
          { name: 'trashRetentionDays', label: 'Хранение в корзине (дней)', type: 'number', required: true },
          { name: 'logRetentionDays', label: 'Хранение старых логов (дней)', type: 'number', required: true },
          { name: 'defaultAllowedExtensions', label: 'Разрешённые расширения', full: true, required: true },
        ],
        onSave: d => api('PUT', '/api/admin/storage/settings', {
          defaultMaxStorageBytes: Number(d.defaultMaxStorageMb) * 1048576,
          defaultMaxFileBytes: Number(d.defaultMaxFileMb) * 1048576,
          defaultDailyUploadBytes: Number(d.defaultDailyUploadMb) * 1048576,
          defaultDailyDownloadBytes: Number(d.defaultDailyDownloadMb) * 1048576,
          hostingQuotaBytes: d.hostingQuotaGb ? Math.round(Number(d.hostingQuotaGb) * 1073741824) : null,
          maxConcurrentTransfers: Number(d.maxConcurrentTransfers),
          warnPct: Number(d.warnPct),
          notifyPct: Number(d.notifyPct),
          blockUploadPct: Number(d.blockUploadPct),
          criticalPct: Number(d.criticalPct),
          defaultRetentionDays: Number(d.defaultRetentionDays),
          trashRetentionDays: Number(d.trashRetentionDays),
          logRetentionDays: Number(d.logRetentionDays),
          defaultAllowedExtensions: d.defaultAllowedExtensions,
        }).then(() => renderStorage()),
        extra: `<div class="sec-block"><div class="field-label">Быстрый выбор лимита хранилища по умолчанию (МБ)</div>${presetChipsHtml('defaultMaxStorageMb')}</div>`,
        afterOpen: wirePresetButtons,
      });
    }
    document.querySelectorAll('[data-edit-quota]').forEach(btn => {
      const uid = Number(btn.dataset.editQuota);
      const u = dash.perUser.find(x => x.userId === uid);
      if (!u) return;
      btn.onclick = () => openForm({
        title: `Квота: ${u.name}`,
        values: {
          maxStorageMb: Math.round(u.maxStorageBytes / 1048576),
          maxFileMb: Math.round(u.maxFileBytes / 1048576),
          dailyUploadMb: Math.round(u.dailyUploadBytes / 1048576),
          dailyDownloadMb: Math.round(u.dailyDownloadBytes / 1048576),
          allowedExtensions: u.allowedExtensions,
          retentionDays: u.retentionDays,
          canUpload: u.canUpload ? '1' : '0',
          canDownload: u.canDownload ? '1' : '0',
        },
        fields: [
          { name: 'maxStorageMb', label: 'Макс. хранилище (МБ)', type: 'number', required: true },
          { name: 'maxFileMb', label: 'Макс. размер файла (МБ)', type: 'number', required: true },
          { name: 'dailyUploadMb', label: 'Дневной лимит Upload (МБ)', type: 'number', required: true },
          { name: 'dailyDownloadMb', label: 'Дневной лимит Download (МБ)', type: 'number', required: true },
          { name: 'canUpload', label: 'Разрешена загрузка', type: 'select', options: [{ value: '1', label: 'Да' }, { value: '0', label: 'Нет' }] },
          { name: 'canDownload', label: 'Разрешено скачивание', type: 'select', options: [{ value: '1', label: 'Да' }, { value: '0', label: 'Нет' }] },
          { name: 'retentionDays', label: 'Срок хранения (дней, 0=бессрочно)', type: 'number', required: true },
          { name: 'allowedExtensions', label: 'Разрешённые типы файлов', full: true, required: true },
        ],
        onSave: d => api('PUT', `/api/admin/storage/quotas/${uid}`, {
          maxStorageBytes: Number(d.maxStorageMb) * 1048576,
          maxFileBytes: Number(d.maxFileMb) * 1048576,
          dailyUploadBytes: Number(d.dailyUploadMb) * 1048576,
          dailyDownloadBytes: Number(d.dailyDownloadMb) * 1048576,
          canUpload: d.canUpload === '1',
          canDownload: d.canDownload === '1',
          retentionDays: Number(d.retentionDays),
          allowedExtensions: d.allowedExtensions,
        }).then(() => renderStorage()),
        extra: `<div class="sec-block"><div class="field-label">Быстрый выбор квоты хранилища (МБ)</div>${presetChipsHtml('maxStorageMb')}</div>`,
        afterOpen: wirePresetButtons,
      });
    });
  } catch (err) {
    if (isCurrent()) $('#view').innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
  }
}

/* ---------- Universal Dialog Close Button (X), Escape & Backdrop Guard ---------- */
const SmartTechDialog = (() => {
  const wired = new WeakSet();
  function shouldEnhance(dlg) {
    return dlg && dlg.tagName === 'DIALOG' && dlg.id !== 'maintenanceOverlay';
  }
  function closeButtonTitle() {
    return window.AppI18n?.translate?.('Закрыть (Esc)') || 'Закрыть (Esc)';
  }
  function closeButtonLabel() {
    return window.AppI18n?.translate?.('Закрыть') || 'Закрыть';
  }
  function requestClose(dlg) {
    if (!dlg) return;
    if (typeof dlg._twRequestClose === 'function') {
      dlg._twRequestClose();
    } else if (typeof dlg._requestClose === 'function') {
      dlg._requestClose();
    } else if (dlg.open) {
      dlg.close();
    }
  }
  function ensureCloseButton(dlg) {
    if (!shouldEnhance(dlg)) return;
    let btn = dlg.querySelector(':scope > .dlg-x-close');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dlg-x-close';
      btn.dataset.dlgX = '1';
      btn.textContent = '×';
      btn.setAttribute('data-no-translate', '');
      btn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        requestClose(dlg);
      });
      dlg.insertBefore(btn, dlg.firstChild);
    }
    btn.title = closeButtonTitle();
    btn.setAttribute('aria-label', closeButtonLabel());
    btn.hidden = Boolean(dlg._hideCloseBtn);
    if (!wired.has(dlg)) {
      wired.add(dlg);
      let downOnBackdrop = false;
      dlg.addEventListener('pointerdown', ev => { downOnBackdrop = ev.target === dlg; });
      dlg.addEventListener('click', ev => {
        if (ev.target === dlg && downOnBackdrop) {
          downOnBackdrop = false;
          requestClose(dlg);
        } else {
          downOnBackdrop = false;
        }
      });
      dlg.addEventListener('cancel', ev => {
        if (typeof dlg._onEscapeCancel === 'function') {
          dlg._onEscapeCancel(ev);
        } else if (typeof dlg._requestClose === 'function') {
          ev.preventDefault();
          dlg._requestClose();
        }
      });
    }
  }
  function scanAll() {
    document.querySelectorAll('dialog').forEach(ensureCloseButton);
  }
  if (document.body) {
    scanAll();
    new MutationObserver(records => {
      for (const r of records) {
        if (r.target?.tagName === 'DIALOG' && shouldEnhance(r.target)) {
          ensureCloseButton(r.target);
        }
        for (const n of r.addedNodes) {
          if (n.nodeType !== Node.ELEMENT_NODE) continue;
          if (n.tagName === 'DIALOG') ensureCloseButton(n);
          n.querySelectorAll?.('dialog')?.forEach(ensureCloseButton);
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  }
  return { ensureCloseButton, requestClose, scanAll };
})();
window.SmartTechDialog = SmartTechDialog;

function clearDlgGuards(dlg = $('#dlg')) {
  if (!dlg) return;
  dlg._requestClose = null;
  dlg._onEscapeCancel = null;
  dlg._hideCloseBtn = false;
  SmartTechDialog.ensureCloseButton(dlg);
}

function openModal(title, bodyHtml = '', footerHtml = '') {
  const dlg = $('#dlg');
  const f = $('#dlgForm');
  if (!dlg || !f) return;
  clearDlgGuards(dlg);
  f.innerHTML = `<h2>${esc(title)}</h2><div class="modal-body">${bodyHtml}</div>
    <div class="actions mt-12">${footerHtml || `<button type="button" class="btn" id="modalCloseBtn">${esc(AppI18n.translate('Закрыть'))}</button>`}</div>`;
  f.onsubmit = ev => ev.preventDefault();
  $('#modalCloseBtn')?.addEventListener('click', () => dlg.close());
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0; f.scrollTop = 0;
  SmartTechDialog.ensureCloseButton(dlg);
}

/* ---------- Формы ---------- */
const opts = obj => Object.entries(obj).map(([value, label]) => ({value, label}));
function userOpts(currentId) {
  return [{value:'', label:'— не назначено —'},
    ...S.users.filter(u => u.active || u.id === currentId).map(u => ({value:u.id, label:u.name + (u.active ? '' : ' (отключён)')}))];
}

function normalizeTime24Input(raw) {
  const digits = String(raw || '').replace(/[^\d]/g, '').slice(0, 4);
  if (!digits) return '';
  if (digits.length <= 2) return digits;
  return `${digits.slice(0, 2)}:${digits.slice(2)}`;
}
function isValidTime24(val) {
  return !val || /^([01]\d|2[0-3]):[0-5]\d$/.test(val);
}

function openForm({title, fields, values = {}, readOnly = false, onSave, onDelete, extra = '', afterOpen, headerHtml = '', successToast = 'Сохранено', isDirtyExtra = null, hideCloseBtn = false}) {
  const f = $('#dlgForm');
  const dlg = $('#dlg');
  clearDlgGuards(dlg);
  dlg._hideCloseBtn = Boolean(hideCloseBtn);
  f.innerHTML = `<h2>${esc(title)}</h2>${headerHtml}<div class="fgrid">${fields.map(fl => {
    const v = values[fl.name] ?? fl.default ?? '';
    const dis = readOnly ? 'disabled' : '';
    let input;
    if (fl.type === 'multi') {
      const sel = (Array.isArray(v) ? v : []).map(String);
      return `<div class="field ${fl.full ? 'full' : ''}"><div class="field-label">${esc(fl.label)} <span class="cnt" data-cnt="${fl.name}">${sel.length || ''}</span></div>
        <div class="multi">${fl.options.map(o => `<label class="chk ${o.avatarUser ? 'chk-user' : ''}"><input type="checkbox" name="${fl.name}" value="${esc(o.value)}" ${sel.includes(String(o.value)) ? 'checked' : ''} ${dis}>${o.avatarUser ? avatarHtml(o.avatarUser, 'xs') : ''}<span class="who-name" title="${esc(o.label)}">${esc(o.label)}</span>${o.avatarUser ? flagHtml(o.avatarUser, { size: 12 }) : ''}</label>`).join('') || '<span class="muted">Нет сотрудников</span>'}</div></div>`;
    }
    if (fl.type === 'nationality') {
      return `<div class="field ${fl.full ? 'full' : ''}"><div class="field-label">${esc(fl.label)}</div><div class="nat-picker-host" data-nat-field="${esc(fl.name)}" data-nat-val="${esc(v)}"></div></div>`;
    }
    if (fl.type === 'datetime-split') {
      const parsed = parseDue(v);
      const dVal = parsed?.date || '';
      const tVal = parsed?.hasTime ? parsed.time : '';
      const tzLbl = getReminderTz();
      const presets = ['09:00', '12:00', '14:00', '16:00', '18:00', '20:00', '23:59'];
      const hours = Array.from({ length: 24 }, (_, i) => pad(i));
      const mins = ['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55'];
      return `<div class="field dt-picker-field ${fl.full ? 'full' : ''}" data-dt-host="${esc(fl.name)}">
        <div class="field-label">${esc(fl.label)}${fl.required ? ' *' : ''}</div>
        <input type="hidden" name="${esc(fl.name)}" value="${esc(parsed ? (parsed.hasTime ? `${dVal}T${tVal}` : dVal) : '')}" data-dt-hidden>
        <div class="dt-picker-row">
          <input type="date" value="${esc(dVal)}" ${dis} data-due-date aria-label="${esc(fl.label)}">
          <input type="text" value="${esc(tVal)}" ${dis} data-due-time inputmode="numeric" maxlength="5" placeholder="HH:mm" autocomplete="off" title="${esc(AppI18n.translate('Формат 24 ч · можно ввести вручную (напр. 16:30)'))}" aria-label="${esc(AppI18n.translate('Время (24 ч)'))}">
          ${readOnly ? '' : `<button type="button" class="btn sm" data-dt-pick title="${esc(AppI18n.translate('Выбрать время'))}" aria-label="${esc(AppI18n.translate('Выбрать время'))}">🕒</button>
          <button type="button" class="btn sm" data-dt-clr-all title="${esc(AppI18n.translate('Очистить срок'))}" aria-label="${esc(AppI18n.translate('Очистить срок'))}" ${dVal || tVal ? '' : 'hidden'}>×</button>`}
        </div>
        <div class="dt-picker-hint">
          <span>${esc(AppI18n.translate('При необходимости укажите точное время (24 ч)'))}</span>
          <span>${esc(AppI18n.translate('Часовой пояс'))}: <b>${esc(tzLbl)}</b></span>
        </div>
        ${readOnly ? '' : `<div class="dt-time-pop" data-dt-pop hidden>
          <div class="dt-pop-title">${esc(AppI18n.translate('Быстрый выбор времени'))} (24h)</div>
          <div class="dt-presets">${presets.map(p => `<button type="button" class="btn sm" data-dt-preset="${p}">${p}</button>`).join('')}</div>
          <div class="dt-hm-grid">
            <div class="dt-hm-col"><div class="dt-pop-title">${esc(AppI18n.translate('Час'))}</div><div class="dt-hm-scroll">${hours.map(h => `<button type="button" class="dt-hm-btn" data-dt-h="${h}">${h}</button>`).join('')}</div></div>
            <div class="dt-hm-col"><div class="dt-pop-title">${esc(AppI18n.translate('Минуты'))}</div><div class="dt-hm-scroll">${mins.map(m => `<button type="button" class="dt-hm-btn" data-dt-m="${m}">${m}</button>`).join('')}</div></div>
          </div>
          <div class="dt-pop-foot">
            <button type="button" class="btn sm" data-dt-pop-clear>${esc(AppI18n.translate('Очистить время'))}</button>
            <button type="button" class="btn sm primary" data-dt-pop-done>${esc(AppI18n.translate('Готово (время)'))}</button>
          </div>
        </div>`}
      </div>`;
    }
    if (fl.type === 'select') {
      const rawSel = `<select name="${fl.name}" ${dis} ${fl.userPreview ? 'data-user-sel="1"' : ''}>${fl.options.map(o => `<option value="${esc(o.value)}" ${String(o.value) === String(v) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
      const withAct = fl.actionBtn ? `<div class="pw-gen-row">${rawSel}<button type="button" class="btn sm" id="${esc(fl.actionBtn.id)}">${esc(AppI18n.translate(fl.actionBtn.label))}</button></div>` : rawSel;
      input = `${withAct}${fl.userPreview ? `<div class="sel-user-preview" data-sel-preview="${esc(fl.name)}"></div>` : ''}${fl.extraHtml || ''}`;
    } else if (fl.type === 'textarea') {
      input = `<textarea name="${fl.name}" ${dis}>${esc(v)}</textarea>`;
    } else {
      const rawInp = `<input type="${fl.type || 'text'}" name="${fl.name}" value="${esc(v)}" ${dis} ${fl.type === 'number' ? `min="${fl.min ?? 0}" step="${fl.step ?? 'any'}"` : ''} ${fl.placeholder ? `placeholder="${esc(fl.placeholder)}"` : ''} ${fl.autocomplete ? `autocomplete="${fl.autocomplete}"` : ''}>`;
      input = fl.actionBtn ? `<div class="pw-gen-row">${rawInp}<button type="button" class="btn sm" id="${esc(fl.actionBtn.id)}">${esc(AppI18n.translate(fl.actionBtn.label))}</button></div>` : rawInp;
    }
    return `<label class="${fl.full ? 'full' : ''}">${esc(fl.label)}${fl.required ? ' *' : ''}${input}</label>${fl.hint ? `<div class="hint full">${esc(fl.hint)}</div>` : ''}`;
  }).join('')}</div>
  <div class="form-error" id="fErr"></div>
  <div class="actions">${onDelete && !readOnly ? '<button type="button" class="btn danger left" id="fDel">Удалить</button>' : ''}
    <button type="button" class="btn" id="fCancel">${readOnly ? 'Закрыть' : 'Отмена'}</button>
    ${readOnly || !onSave ? '' : '<button type="submit" class="btn primary" id="fSave">Сохранить</button>'}</div>${extra}`;

  // Wire 24-hour date+time pickers
  f.querySelectorAll('[data-dt-host]').forEach(host => {
    const hiddenInp = host.querySelector('[data-dt-hidden]');
    const dateInp = host.querySelector('[data-due-date]');
    const timeInp = host.querySelector('[data-due-time]');
    const pickBtn = host.querySelector('[data-dt-pick]');
    const clrTimeBtn = host.querySelector('[data-dt-clr-time]');
    const clrAllBtn = host.querySelector('[data-dt-clr-all]');
    const pop = host.querySelector('[data-dt-pop]');
    let selH = (timeInp?.value || '').split(':')[0] || '18';
    let selM = (timeInp?.value || '').split(':')[1] || '00';

    const syncButtons = () => {
      if (clrTimeBtn) clrTimeBtn.hidden = !timeInp.value.trim();
      if (clrAllBtn) clrAllBtn.hidden = !dateInp.value.trim() && !timeInp.value.trim();
      if (pop) {
        pop.querySelectorAll('[data-dt-h]').forEach(b => b.classList.toggle('active', b.dataset.dtH === selH));
        pop.querySelectorAll('[data-dt-m]').forEach(b => b.classList.toggle('active', b.dataset.dtM === selM));
      }
    };
    const syncHidden = () => {
      const d = dateInp.value.trim();
      const t = timeInp.value.trim();
      if (!d) hiddenInp.value = '';
      else if (t && isValidTime24(t)) hiddenInp.value = `${d}T${t}`;
      else hiddenInp.value = d;
      syncButtons();
    };
    dateInp?.addEventListener('change', syncHidden);
    dateInp?.addEventListener('input', syncHidden);
    timeInp?.addEventListener('input', () => {
      const raw = timeInp.value;
      const formatted = normalizeTime24Input(raw);
      if (formatted !== raw) timeInp.value = formatted;
      if (isValidTime24(formatted) && formatted.length === 5) {
        [selH, selM] = formatted.split(':');
        if (!dateInp.value) dateInp.value = nowPartsInTz().date;
      }
      syncHidden();
    });
    timeInp?.addEventListener('blur', () => {
      const v = timeInp.value.trim();
      if (v && /^\d{1,2}$/.test(v) && Number(v) <= 23) {
        timeInp.value = `${pad(Number(v))}:00`;
        selH = pad(Number(v)); selM = '00';
        if (!dateInp.value) dateInp.value = nowPartsInTz().date;
      } else if (v && /^\d{1,2}:\d$/.test(v)) {
        const [h, m] = v.split(':');
        if (Number(h) <= 23) {
          timeInp.value = `${pad(Number(h))}:0${m}`;
          selH = pad(Number(h)); selM = `0${m}`;
          if (!dateInp.value) dateInp.value = nowPartsInTz().date;
        }
      }
      syncHidden();
    });
    pickBtn?.addEventListener('click', ev => {
      ev.preventDefault();
      if (!pop) return;
      pop.hidden = !pop.hidden;
      syncButtons();
    });
    clrTimeBtn?.addEventListener('click', () => { timeInp.value = ''; syncHidden(); });
    clrAllBtn?.addEventListener('click', () => { dateInp.value = ''; timeInp.value = ''; if (pop) pop.hidden = true; syncHidden(); });
    pop?.querySelectorAll('[data-dt-preset]').forEach(btn => btn.onclick = () => {
      if (!dateInp.value) dateInp.value = nowPartsInTz().date;
      timeInp.value = btn.dataset.dtPreset;
      [selH, selM] = btn.dataset.dtPreset.split(':');
      pop.hidden = true;
      syncHidden();
    });
    pop?.querySelectorAll('[data-dt-h]').forEach(btn => btn.onclick = () => {
      selH = btn.dataset.dtH;
      if (!dateInp.value) dateInp.value = nowPartsInTz().date;
      timeInp.value = `${selH}:${selM}`;
      syncHidden();
    });
    pop?.querySelectorAll('[data-dt-m]').forEach(btn => btn.onclick = () => {
      selM = btn.dataset.dtM;
      if (!dateInp.value) dateInp.value = nowPartsInTz().date;
      timeInp.value = `${selH}:${selM}`;
      syncHidden();
    });
    pop?.querySelector('[data-dt-pop-clear]')?.addEventListener('click', () => { timeInp.value = ''; pop.hidden = true; syncHidden(); });
    pop?.querySelector('[data-dt-pop-done]')?.addEventListener('click', () => {
      if (!dateInp.value) dateInp.value = nowPartsInTz().date;
      if (!timeInp.value) timeInp.value = `${selH}:${selM}`;
      pop.hidden = true;
      syncHidden();
    });
    syncButtons();
  });

  f.querySelectorAll('.nat-picker-host[data-nat-field]').forEach(host => {
    const flName = host.dataset.natField;
    const fl = fields.find(x => x.name === flName);
    window.SmartTechCountries?.mountNationalityPicker(host, {
      name: flName,
      value: host.dataset.natVal || '',
      disabled: readOnly,
      onChange: val => fl?.onNationalityChange?.(val),
    });
  });
  const paintUserSelPreview = sel => {
    const pv = f.querySelector(`[data-sel-preview="${sel.name}"]`);
    if (!pv) return;
    const u = user(Number(sel.value));
    pv.innerHTML = u ? `${avatarHtml(u, 'xs')}<span class="who-name" title="${esc(u.name)}">${esc(u.name)}</span>${flagHtml(u, { size: 13 })}` : '';
  };
  f.querySelectorAll('select[data-user-sel="1"]').forEach(sel => {
    paintUserSelPreview(sel);
    sel.addEventListener('change', () => paintUserSelPreview(sel));
  });

  const serializeForm = () => {
    const fd = new FormData(f);
    const parts = [];
    for (const [k, val] of fd.entries()) parts.push(`${k}=${val instanceof File ? val.name : String(val)}`);
    return parts.sort().join('&');
  };
  let baselineMap = new Map();
  let ignoreDirty = false;
  const formSnapshotMap = () => {
    const fd = new FormData(f);
    const map = new Map();
    for (const [k, val] of fd.entries()) {
      const s = val instanceof File ? val.name : String(val);
      map.set(k, map.has(k) ? `${map.get(k)}\0${s}` : s);
    }
    return map;
  };
  const isDirty = () => {
    if (readOnly || ignoreDirty) return false;
    const cur = formSnapshotMap();
    if (cur.size !== baselineMap.size) return true;
    for (const [k, v] of cur.entries()) {
      if (baselineMap.get(k) !== v) return true;
    }
    const cDraft = String($('#cText')?.value || '').trim();
    if (cDraft) return true;
    return typeof isDirtyExtra === 'function' ? Boolean(isDirtyExtra()) : false;
  };
  const closeClean = () => {
    ignoreDirty = true;
    clearDirtyFieldsInside(dlg);
    dlg.close();
  };
  const requestClose = () => {
    if (isDirty()) {
      if (!confirm(AppI18n.translate('Есть несохранённые изменения. Закрыть окно без сохранения?'))) return;
    }
    closeClean();
  };
  dlg._requestClose = requestClose;
  dlg._onEscapeCancel = ev => {
    ev.preventDefault();
    requestClose();
  };

  const fail = err => { $('#fErr').textContent = AppI18n.translate(err.message); };
  $('#fCancel').onclick = requestClose;
  if (onDelete && !readOnly) $('#fDel').onclick = async () => {
    if (!confirm(AppI18n.translate('Удалить без возможности восстановления?'))) return;
    try { if (await onDelete() === false) return; closeClean(); await refresh(); toast('Удалено'); } catch (err) { fail(err); }
  };
  f.onsubmit = async e => {
    e.preventDefault();
    if (readOnly || !onSave) return;
    // Validate any 24h time inputs before submitting
    for (const host of f.querySelectorAll('[data-dt-host]')) {
      const tVal = host.querySelector('[data-due-time]')?.value.trim() || '';
      const dVal = host.querySelector('[data-due-date]')?.value.trim() || '';
      const hiddenInp = host.querySelector('[data-dt-hidden]');
      if (tVal && !isValidTime24(tVal)) {
        return fail(new Error('Неверный формат времени. Используйте ЧЧ:ММ (00:00–23:59)'));
      }
      if (hiddenInp) hiddenInp.value = dVal ? (tVal ? `${dVal}T${tVal}` : dVal) : '';
    }
    const fd = new FormData(f);
    const data = Object.fromEntries(fd.entries());
    for (const fl of fields) if (fl.type === 'multi') data[fl.name] = fd.getAll(fl.name).map(Number);
    const missing = fields.find(fl => fl.required && !String(data[fl.name] ?? '').trim());
    if (missing) return fail(new Error(`Заполните поле «${missing.label}»`));
    const btn = $('#fSave'); btn.disabled = true;
    try { const saveRes = await onSave(data); closeClean(); await refresh(); if (successToast) toast(typeof successToast === 'function' ? successToast(saveRes) : successToast); }
    catch (err) { fail(err); }
    finally { btn.disabled = false; }
  };
  f.onchange = e => {
    if (e.target.type !== 'checkbox') return;
    const n = f.querySelectorAll(`input[name="${e.target.name}"]:checked`).length;
    const c = f.querySelector(`[data-cnt="${e.target.name}"]`); if (c) c.textContent = n || '';
  };
  SmartTechDialog.ensureCloseButton(dlg);
  dlg.showModal();
  if (!readOnly) f.querySelector('input:not([type="hidden"]),select,textarea')?.focus();
  else {
    const heading = f.querySelector('h2');
    if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  }
  dlg.scrollTop = 0; f.scrollTop = 0;
  afterOpen?.({
    markClean: () => { baselineMap = formSnapshotMap(); },
    patchBaseline: (name, value) => { baselineMap.set(name, String(value ?? '')); },
    closeClean,
  });
  baselineMap = formSnapshotMap();
}

function editProject(id) {
  const p = id ? project(id) : null;
  const canEditP = p ? (isAdmin() || (S.me?.access === 'manager' && p.ownerId === S.me.id)) : isMgr();
  openForm({
    title: p ? (canEditP ? 'Редактировать проект' : 'Проект') : 'Новый проект',
    readOnly: !canEditP,
    values: p || {start: today()},
    fields: [
      {name:'name', label:'Название', required:true, full:true},
      {name:'client', label:'Клиент'},
      ...(isAdmin() ? [{name:'ownerId', label:'Руководитель', type:'select', options:userOpts(p?.ownerId), userPreview:true}] : []),
      {name:'status', label:'Статус', type:'select', options:opts(STATUS_P), default:'planning'},
      {name:'priority', label:'Приоритет', type:'select', options:opts(PRIO), default:'medium'},
      {name:'start', label:'Начало', type:'date'},
      {name:'deadline', label:'Дедлайн', type:'date'},
      {name:'budget', label:'Бюджет, $', type:'number'},
      {name:'cloudFolder', label:'Папка в облаке', placeholder:'/Project/Projects/Bedek', full:true},
      {name:'description', label:'Описание', type:'textarea', full:true},
    ],
    onSave: d => {
      if (d.budget === '') d.budget = null;
      return p ? api('PUT', `/api/projects/${p.id}`, d) : api('POST', '/api/projects', d);
    },
    onDelete: p && canEditP && (async () => {
      const n = S.tasks.filter(t => t.projectId === p.id).length;
      if (n && !confirm(AppI18n.translate(`Вместе с проектом будут удалены задачи (${n}). Продолжить?`))) return false;
      await api('DELETE', `/api/projects/${p.id}`);
      if (boardFilter.project === String(p.id)) boardFilter.project = '';
    }),
  });
}

const peopleOpts = (selected = []) => S.users.filter(u => u.active || selected.includes(u.id))
  .map(u => ({value:u.id, label:u.name + (u.active ? '' : ' (отключён)'), avatarUser: u}));

const managerOpts = (currentId = null) => [{value:'', label:'— Авто / Руководитель проекта —'},
  ...S.users.filter(u => (u.active && ['manager','admin','super_admin'].includes(u.access)) || u.id === currentId)
    .map(u => ({value:u.id, label:`${u.name} (${ACCESS[u.access] || u.access})`}))];
const directorOpts = (currentId = null) => [{value:'', label:'— Авто / Директор (Admin) —'},
  ...S.users.filter(u => (u.active && ['admin','super_admin'].includes(u.access)) || u.id === currentId)
    .map(u => ({value:u.id, label:`${u.name} (${ACCESS[u.access] || u.access})`}))];

const TASK_ACTIVITY_LABELS = {
  'task.created': 'Задача создана',
  'task.completed': 'Задача завершена и перенесена в архив',
  'task.reopened': 'Задача переоткрыта',
  'task.approval_submit_manager': 'Отправлено менеджеру на проверку',
  'task.approval_manager_approve': 'Проверено менеджером → отправлено директору',
  'task.approval_director_approve': 'Утверждено директором',
  'task.approval_reject': 'Возвращено на доработку',
  'task.approval_reopen': 'Согласование сброшено в черновик',
  'task.attach_platform_file': 'Прикреплён файл платформы',
  'task.detach_attachment': 'Файл откреплён от задачи',
  'integration.google_attach': 'Прикреплён файл Google Drive',
  'integration.nextcloud_attach': 'Прикреплён файл Nextcloud',
};

function canPreviewAttachment(item) {
  if (item.internalAvailable && item.internalFileId) return true;
  if (item.source === 'google_drive') return Boolean(item.previewUrl);
  if (item.source === 'nextcloud') return Boolean(item.path || item.previewUrl);
  // Unsupported types get the same dialog with an explanation and permitted download.
  return Boolean(item.file || item.fileId);
}

function safeExtHref(raw) {
  try {
    const u = new URL(String(raw || ''));
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : '';
  } catch { return ''; }
}

function safeInternalFileHref(raw) {
  const value = String(raw || '').trim();
  return /^\/api\/v1\/files\/\d+\/download(?:\?inline=1)?$/.test(value) ? value : '';
}

async function openTaskAttachmentPreview(item) {
  if (!item) return;
  if (item.internalFileId && item.internalAvailable) {
    item = {
      ...item,
      source: 'direct',
      fileId: Number(item.internalFileId),
      previewUrl: item.internalPreviewUrl || '',
      downloadUrl: item.internalDownloadUrl || '',
    };
  }
  if (item.source === 'google_drive' && window.SmartTechIntegrations?.openGooglePreviewModal) {
    window.SmartTechIntegrations.openGooglePreviewModal(item);
    return;
  }
  if (item.source === 'nextcloud' && window.SmartTechIntegrations?.openNextcloudPreviewModal) {
    const qs = new URLSearchParams({ path: item.path || item.previewUrl || '/' });
    if (item.fileId) qs.set('fileId', String(item.fileId));
    window.SmartTechIntegrations.openNextcloudPreviewModal({
      title: item.name, item,
      previewUrl: `/api/v1/integrations/nextcloud/files/content?${qs.toString()}&mode=preview`,
      downloadUrl: `/api/v1/integrations/nextcloud/files/content?${qs.toString()}&mode=download`,
      webUrl: item.webUrl || '',
      mimeType: item.mimeType || '',
    });
    return;
  }
  return window.SmartTechFilePreview.open({
    name: item.name, mimeType: item.mimeType, item,
    file: item.source === 'local' ? item.file : null,
    url: item.fileId ? `/api/v1/files/${Number(item.fileId)}/download?inline=1` : '',
    download: item.fileId && item.allowDownload !== false ? () => downloadSharedFile(Number(item.fileId)) : null,
  });
}

async function openPlatformFilePickerModal({ excludeIds = [], onPick } = {}) {
  if (!window.SmartTechIntegrations?.openSafeDialog) return;
  const excludeSet = new Set((excludeIds || []).map(Number));
  const opened = window.SmartTechIntegrations.openSafeDialog(
    `<h3>${esc(AppI18n.translate('Выбрать файлы платформы'))}</h3><div class="empty">${esc(AppI18n.translate('Загрузка…'))}</div>`,
    { wide: true }
  );
  if (!opened) return;
  try {
    const data = await api('GET', '/api/files?status=active');
    const seen = new Set();
    const pool = [];
    for (const f of [...(data.files || []), ...(data.sharedWithMe || [])]) {
      const id = Number(f.id);
      if (seen.has(id) || excludeSet.has(id)) continue;
      seen.add(id);
      pool.push({
        id,
        fileId: id,
        source: 'platform',
        name: f.originalName,
        originalName: f.originalName,
        mimeType: f.mimeType || 'application/octet-stream',
        sizeBytes: Number(f.sizeBytes || 0),
        ownerName: f.ownerName || '',
        createdAt: f.createdAt,
        allowDownload: f.sharePermission !== 'view',
        shared: f.ownerId !== S.me?.id,
      });
    }
    const selected = new Set();
    let q = '';

    const draw = () => {
      const low = q.trim().toLowerCase();
      const filtered = pool.filter(f => !low || `${f.name} ${f.ownerName} ${f.mimeType}`.toLowerCase().includes(low));
      opened.form.innerHTML = `
        <h3>${esc(AppI18n.translate('Выбрать файлы платформы'))}</h3>
        <div class="sub mb-8">${esc(AppI18n.translate('Файлы прикрепляются как ссылки без дублирования на сервере и с сохранением прав доступа.'))}</div>
        <div class="hdr-actions mb-8">
          <input id="pfPickSearch" class="w-auto" placeholder="${esc(AppI18n.translate('Поиск файлов…'))}" value="${esc(q)}">
          <span class="badge ${selected.size ? 'b-ok' : 'b-mute'}">${esc(AppI18n.translate('Выбрано'))}: ${selected.size}</span>
        </div>
        <div class="picker-list">
          ${filtered.length ? filtered.map(f => `
            <label class="picker-row picker-check-row">
              <input type="checkbox" data-pf-id="${f.id}" ${selected.has(f.id) ? 'checked' : ''}>
              <span class="picker-name">📄 ${esc(f.name)}</span>
              <span class="sub">${esc(fmtBytes(f.sizeBytes))}${f.shared ? ` · ${esc(f.ownerName)}` : ''}</span>
            </label>`).join('') : `<div class="empty">${esc(AppI18n.translate('Подходящих файлов не найдено'))}</div>`}
        </div>
        <div class="actions mt-12">
          <button type="button" class="btn sm" id="pfPickCancel">${esc(AppI18n.translate('Отмена'))}</button>
          <button type="button" class="btn sm primary" id="pfPickConfirm" ${selected.size ? '' : 'disabled'}>${esc(AppI18n.translate('Прикрепить выбранные'))}${selected.size ? ` (${selected.size})` : ''}</button>
        </div>`;
      if (window.AppI18n?.localize) window.AppI18n.localize(opened.form);
      const searchEl = opened.form.querySelector('#pfPickSearch');
      searchEl.oninput = e => {
        q = e.target.value;
        const pos = e.target.selectionStart;
        draw();
        const nextEl = opened.form.querySelector('#pfPickSearch');
        if (nextEl) { nextEl.focus(); nextEl.setSelectionRange(pos, pos); }
      };
      opened.form.querySelectorAll('[data-pf-id]').forEach(cb => {
        cb.onchange = () => {
          const fid = Number(cb.dataset.pfId);
          if (cb.checked) selected.add(fid);
          else selected.delete(fid);
          draw();
        };
      });
      opened.form.querySelector('#pfPickCancel').onclick = () => window.SmartTechIntegrations.closeDialog();
      opened.form.querySelector('#pfPickConfirm').onclick = () => {
        const chosen = pool.filter(f => selected.has(f.id));
        window.SmartTechIntegrations.closeDialog();
        if (chosen.length && typeof onPick === 'function') onPick(chosen);
      };
    };
    draw();
  } catch (err) {
    opened.form.innerHTML = `<h3>${esc(AppI18n.translate('Выбрать файлы платформы'))}</h3>
      <div class="empty">${esc(err.message)}</div>
      <div class="actions mt-12"><button type="button" class="btn sm" id="pfPickCancel">${esc(AppI18n.translate('Закрыть'))}</button></div>`;
    opened.form.querySelector('#pfPickCancel').onclick = () => window.SmartTechIntegrations.closeDialog();
  }
}

function formatActivityLine(ev) {
  const baseLabel = AppI18n.translate(TASK_ACTIVITY_LABELS[ev.action] || ev.action);
  const d = ev.details || {};
  const extraParts = [];
  if (d.fileName) extraParts.push(d.fileName);
  else if (Array.isArray(d.fileNames) && d.fileNames.length) extraParts.push(d.fileNames.slice(0, 3).join(', '));
  if (d.note) extraParts.push(d.note);
  return {
    title: baseLabel,
    note: extraParts.join(' · '),
  };
}

async function duplicateTask(sourceTask) {
  if (!sourceTask?.id) return;
  if (!hasPerm('tasks_manage') || (S.me?.access === 'hr' && !S.me?.hasCustomPermissions)) {
    toast('Нет права создавать задачи', true);
    return;
  }
  try {
    const [checklist, attachments] = await Promise.all([
      api('GET', `/api/tasks/${sourceTask.id}/checklist`),
      api('GET', `/api/tasks/${sourceTask.id}/attachments`),
    ]);
    $('#dlg')?.close();
    editTask(undefined, {
      duplicateSource: sourceTask,
      duplicateChecklist: checklist?.items || [],
      duplicateAttachments: attachments || {},
    });
  } catch (err) {
    toast(err.message, true);
  }
}

function editTask(id, preset = {}) {
  const duplicateSource = preset.duplicateSource || null;
  const existingTask = id ? (S.tasks.find(x => x.id === id) || preset.archivedTask || null) : null;
  if (!existingTask && !duplicateSource && !S.projects.length) { toast(isMgr() ? 'Сначала создайте проект' : 'Пока нет проектов', true); if (isMgr()) go('projects'); return; }
  // Route existing task opens into the compact role-based Task Workspace (auto-starts only for responsible employee on explicit open).
  if (id && existingTask && !duplicateSource && window.SmartTechTaskWorkspace?.open) {
    return window.SmartTechTaskWorkspace.open(id, { ...preset, archivedTask: existingTask }, {
      api,
      toast,
      refresh,
      getState: () => S,
      fmtDateTime,
      fmtBytes,
      taskDeadlineBadgesHtml,
      openTaskAttachmentPreview,
      downloadSharedFile,
      uploadFileStream,
      openPlatformFilePickerModal,
      sendDeferredNotification,
      attachMentionAutocomplete,
      loadComments,
      duplicateTask,
      safeInternalFileHref,
      safeExtHref,
      canPreviewAttachment,
      hasPerm,
      isAdmin,
      userOpts,
      managerOpts,
      directorOpts,
      getCurrentView: () => view,
      onBoardRefresh: () => {
        if (view === 'board') renderBoard();
        else if (view === 'mine') renderMine();
        else if (view === 'dashboard') renderDashboard();
      },
    });
  }
  const t = duplicateSource ? null : existingTask;
  const sourceTask = duplicateSource || t;
  if (id && !t) return;
  const author = t && (user(t.createdBy) || (t.creatorName ? { name: t.creatorName } : null));
  const curProject = view.startsWith('project/') ? view.split('/')[1] : '';
  const duplicateAttachments = preset.duplicateAttachments || {};
  const draftChecklist = Array.isArray(preset.duplicateChecklist)
    ? preset.duplicateChecklist.map(item => String(item?.title || item || '').trim()).filter(Boolean)
    : [];
  const draftLocalFiles = [];
  const draftPlatformFiles = [
    ...(duplicateAttachments.directFiles || []).map(f => ({
      id: Number(f.fileId || f.id),
      name: f.name || f.originalName || 'file',
      mimeType: f.mimeType || 'application/octet-stream',
      sizeBytes: Number(f.sizeBytes || 0),
      source: 'platform',
    })),
    ...(duplicateAttachments.platformLinks || []).map(f => ({
      id: Number(f.fileId || f.id),
      name: f.name || f.originalName || 'file',
      mimeType: f.mimeType || 'application/octet-stream',
      sizeBytes: Number(f.sizeBytes || 0),
      source: 'platform',
    })),
  ].filter(f => Number.isInteger(f.id) && f.id > 0);
  const draftNextcloudFiles = (duplicateAttachments.nextcloud || []).map(f => ({
    source: 'nextcloud',
    provider: 'nextcloud',
    linkId: f.linkId,
    path: f.path || '',
    fileId: f.fileId || '',
    name: f.name || 'file',
    mimeType: f.mimeType || 'application/octet-stream',
    sizeBytes: Number(f.sizeBytes || 0),
    webUrl: f.webUrl || '',
    previewUrl: f.path || '',
  })).filter(f => f.path);
  const draftGoogleFiles = (duplicateAttachments.googleDrive || []).map(f => ({
    source: 'google_drive',
    provider: 'google_drive',
    linkId: f.linkId,
    fileId: f.fileId || f.id,
    name: f.name || 'file',
    mimeType: f.mimeType || 'application/octet-stream',
    sizeBytes: Number(f.sizeBytes || 0),
    webUrl: f.webUrl || '',
    previewUrl: f.previewUrl || '',
  })).filter(f => f.fileId);
  const initType = sourceTask?.workflowType || preset.workflowType || 'task';
  const defaultMgr = sourceTask?.managerId ?? (S.users.find(u => u.active && u.access === 'manager')?.id || '');
  const defaultDir = sourceTask?.directorId ?? '';
  const projectListForField = S.projects.some(p => p.id === sourceTask?.projectId)
    ? S.projects
    : (sourceTask?.projectId ? [...S.projects, { id: sourceTask.projectId, name: sourceTask.projectName || `#${sourceTask.projectId}` }] : S.projects);
  const canAttachFiles = S.me?.access !== 'hr' || Boolean(S.me?.hasCustomPermissions);
  const archivedNow = isArchivedTask(t);
  const canReopenNow = Boolean(t && (t.canReopen ?? canReopenTask(t)));
  const completedStamp = t ? (t.completedAt || t.directorApprovedAt || (t.status === 'done' ? t.updatedAt : '')) : '';
  const completedByLabel = t ? (t.completedByName || user(t.completedBy)?.name || t.directorApprovedByName || user(t.directorApprovedBy)?.name || '') : '';
  const inApprovalReview = Boolean(t && ['manager_review', 'director_review'].includes(t.approvalStage || 'none'));
  const canQuickComplete = Boolean(t && !archivedNow && canEditTask(t) && !inApprovalReview);
  const initChecklistSnap = JSON.stringify(draftChecklist);
  const initPlatformSnap = draftPlatformFiles.map(x => x.id).join(',');

  const buildTaskHeaderHtml = taskObj => {
    if (!taskObj) return '';
    const isArch = isArchivedTask(taskObj);
    const inAppr = ['manager_review', 'director_review'].includes(taskObj.approvalStage || 'none');
    const canComp = !isArch && canEditTask(taskObj) && !inAppr;
    const compAt = taskObj.completedAt || taskObj.directorApprovedAt || (taskObj.status === 'done' ? taskObj.updatedAt : '');
    const compBy = taskObj.completedByName || user(taskObj.completedBy)?.name || taskObj.directorApprovedByName || user(taskObj.directorApprovedBy)?.name || '';
    const statusCls = taskObj.status === 'done' ? 'b-ok' : (taskObj.status === 'cancelled' ? 'b-mute' : (taskObj.status === 'review' ? 'b-warn' : ''));
    const doneBanner = isArch ? `<div class="task-done-banner" id="taskDoneBanner">
      <div>
        <strong>${taskObj.status === 'cancelled' ? esc(AppI18n.translate('Отменена')) : `✓ ${esc(AppI18n.translate('Задача завершена'))}`}</strong>
        ${compAt ? `<div class="sub">${esc(AppI18n.translate('Дата завершения'))}: <b>${esc(fmtDateTime(compAt))}</b>${compBy ? ` · ${esc(AppI18n.translate('Завершил(а)'))}: <b>${esc(compBy)}</b>` : ''}</div>` : ''}
      </div>
      ${(taskObj.canReopen ?? canReopenTask(taskObj)) ? `<button type="button" class="btn sm" id="btnReopenHeaderTask" title="${esc(AppI18n.translate('Переоткрыть задачу'))}">↩ ${esc(AppI18n.translate('Переоткрыть задачу'))}</button>` : ''}
    </div>` : '';
    return `${doneBanner}<div class="task-quick-bar" id="taskQuickBar">
      <div class="task-quick-meta">
        ${badge(STATUS_T[taskObj.status] || taskObj.status, statusCls)}
        ${taskDeadlineBadgesHtml(taskObj)}
        ${Number(taskObj.checklistTotal || 0) ? `<span class="badge ${Number(taskObj.checklistDone || 0) === Number(taskObj.checklistTotal || 0) ? 'b-ok' : 'b-mute'}">☑ ${Number(taskObj.checklistDone || 0)}/${Number(taskObj.checklistTotal || 0)}</span>` : ''}
      </div>
      <div class="task-quick-btns">
        ${canComp ? `<button type="button" class="btn btn-complete-task" id="btnCompleteTaskNow" title="${esc(AppI18n.translate('Отметить задачу как выполненную и перенести в архив'))}">✓ ${esc(AppI18n.translate('Завершить задачу'))}</button>` : ''}
        ${!isArch && inAppr ? `<span class="sub">${esc(AppI18n.translate('Задача находится на согласовании — используйте кнопку этапа согласования ниже'))}</span>` : ''}
        ${hasPerm('tasks_manage') ? `<button type="button" class="btn sm" id="btnDuplicateTask" title="${esc(AppI18n.translate('Создать копию этой задачи'))}">⧉ ${esc(AppI18n.translate('Дублировать задачу'))}</button>` : ''}
      </div>
    </div>`;
  };

  openForm({
    title: duplicateSource
      ? AppI18n.translate('Дублировать задачу')
      : (t
        ? (canEditTask(t) ? `${t.workflowType === 'ticket' ? `#TK-${t.id} ` : ''}Задача` : `${t.workflowType === 'ticket' ? `#TK-${t.id} ` : ''}Задача (только просмотр)`)
        : (initType === 'ticket' ? 'Новая заявка (тикет согласования)' : 'Новая задача')),
    headerHtml: buildTaskHeaderHtml(t),
    readOnly: t ? !canEditTask(t) : false,
    isDirtyExtra: () => {
      if (t) return false;
      if (draftLocalFiles.length > 0 || draftNextcloudFiles.length > 0 || draftGoogleFiles.length > 0) return true;
      if (JSON.stringify(draftChecklist) !== initChecklistSnap) return true;
      if (draftPlatformFiles.map(x => x.id).join(',') !== initPlatformSnap) return true;
      return false;
    },
    values: duplicateSource ? {
      title: sourceTask.title,
      projectId: sourceTask.projectId,
      assigneeId: sourceTask.assigneeId,
      workflowType: initType,
      status: 'todo',
      managerId: sourceTask.managerId || defaultMgr,
      directorId: sourceTask.directorId || '',
      priority: sourceTask.priority,
      due: sourceTask.due || '',
      estimate: sourceTask.estimate ?? '',
      coassignees: sourceTask.coassignees || [],
      watchers: sourceTask.watchers || [],
      description: sourceTask.description || '',
    } : (t || {
      ...(preset.title ? { title: preset.title } : {}),
      ...(preset.description ? { description: preset.description } : {}),
      projectId: preset.projectId || curProject || boardFilter.project || S.projects[0].id,
      assigneeId: boardFilter.assignee || S.me.id,
      workflowType: initType,
      managerId: defaultMgr,
      directorId: defaultDir,
      coassignees: [],
      watchers: [],
    }),
    fields: [
      {name:'title', label:'Название', required:true, full:true},
      {name:'projectId', label:'Проект', type:'select', options:projectListForField.map(p => ({value:p.id, label:p.name}))},
      {name:'workflowType', label:'Режим задачи', type:'select', options:[{value:'task', label:'Обычная задача'}, {value:'ticket', label:'Заявка (согласование)'}], default:initType},
      {name:'assigneeId', label:'Исполнитель (ответственный)', type:'select', options:userOpts(sourceTask?.assigneeId), userPreview:true},
      {name:'status', label:'Статус', type:'select', options:opts(STATUS_T), default:'todo'},
      {name:'priority', label:'Приоритет', type:'select', options:opts(PRIO), default:'medium'},
      {name:'estimate', label:'Оценка, ч', type:'number'},
      {name:'due', label:'Срок (дата и время)', type:'datetime-split', full:true},
      {name:'managerId', label:'Проверяющий менеджер', type:'select', options:managerOpts(sourceTask?.managerId), userPreview:true},
      {name:'directorId', label:'Утверждающий директор', type:'select', options:directorOpts(sourceTask?.directorId), userPreview:true},
      {name:'reviewerId', label:'Проверяющий результата', type:'select', options:managerOpts(sourceTask?.reviewerId), userPreview:true},
      {name:'coassignees', label:'Соисполнители — помогают и могут менять задачу', type:'multi', options:peopleOpts(sourceTask?.coassignees)},
      {name:'watchers', label:'Наблюдатели — видят ход работы и комментируют', type:'multi', options:peopleOpts(sourceTask?.watchers)},
      {name:'description', label:'Описание', type:'textarea', full:true},
      {name:'instructions', label:'Инструкции для исполнителя', type:'textarea', full:true},
    ],
    onSave: async d => {
      if (d.estimate === '') d.estimate = null;
      if (d.managerId === '') d.managerId = null;
      if (d.directorId === '') d.directorId = null;
      if (d.reviewerId === '') d.reviewerId = null;
      if (t) return api('PUT', `/api/tasks/${t.id}`, d);
      if (draftChecklist.length) d.checklist = draftChecklist;
      if ($('#submitOnCreateChk')?.checked) d.submitForApproval = true;
      if (draftPlatformFiles.length) d.existingFileIds = draftPlatformFiles.map(f => f.id);
      if (duplicateSource) {
        d.existingFileIds = draftPlatformFiles.map(f => f.id);
        d.includeExternalLinkIds = [...draftNextcloudFiles, ...draftGoogleFiles].map(f => f.linkId).filter(Boolean);
        d.checklist = draftChecklist;
      }
      const newCloudFiles = [...draftNextcloudFiles, ...draftGoogleFiles].filter(f => !f.linkId);
      const hasDeferred = draftLocalFiles.length > 0 || newCloudFiles.length > 0;
      if (hasDeferred) d.deferAssignNotify = true;

      const created = await api('POST', duplicateSource ? `/api/tasks/${duplicateSource.id}/duplicate` : '/api/tasks', d);
      if (!hasDeferred || !created?.id) return created;

      const errors = [];
      const progWrap = $('#draftUploadProg');
      const progBarEl = $('#draftUploadBar');
      const progPctEl = $('#draftUploadPct');
      if (draftLocalFiles.length && progWrap) progWrap.hidden = false;
      try {
        for (let i = 0; i < draftLocalFiles.length; i++) {
          const entry = draftLocalFiles[i];
          try {
            await uploadFileStream(entry.file, {
              taskId: created.id,
              projectId: created.projectId,
              onProgress: pct => {
                if (progBarEl) progBarEl.value = pct;
                if (progPctEl) progPctEl.textContent = `${i + 1}/${draftLocalFiles.length} · ${pct}%`;
              },
            });
          } catch (err) {
            errors.push(`${entry.name}: ${err.message}`);
          }
        }
        for (const ncFile of draftNextcloudFiles.filter(f => !f.linkId)) {
          try {
            await api('POST', '/api/integrations/nextcloud/attachments', {
              path: ncFile.path,
              targetType: 'task',
              taskId: created.id,
              projectId: created.projectId,
            });
          } catch (err) {
            errors.push(`${ncFile.name}: ${err.message}`);
          }
        }
        for (const gdFile of draftGoogleFiles.filter(f => !f.linkId)) {
          try {
            await api('POST', '/api/integrations/google/attachments', {
              fileId: gdFile.fileId || gdFile.id,
              targetType: 'task',
              taskId: created.id,
              projectId: created.projectId,
            });
          } catch (err) {
            errors.push(`${gdFile.name}: ${err.message}`);
          }
        }
        await sendDeferredNotification(`/api/tasks/${created.id}/notify-assigned`, {}, 'Не удалось отправить уведомление о создании задачи');
      } finally {
        if (progWrap) progWrap.hidden = true;
      }
      if (errors.length) {
        setTimeout(() => toast(`${AppI18n.translate('Задача создана, но не все файлы прикреплены')}: ${errors[0]}`, true), 120);
      }
      return created;
    },
    onDelete: t && canDeleteTask(t) && (() => api('DELETE', `/api/tasks/${t.id}`)),
    extra: t ? `<div class="comments">
      ${archivedNow ? `<div class="archive-task-banner mb-8">
        <div>
          <strong>${esc(AppI18n.translate('Задача в архиве завершённых'))}</strong>
          ${completedStamp ? `<div class="sub">${esc(AppI18n.translate('Дата завершения'))}: ${esc(fmtDateTime(completedStamp))}${completedByLabel ? ` · ${esc(AppI18n.translate('Завершил(а)'))}: ${esc(completedByLabel)}` : ''}</div>` : ''}
        </div>
        ${canReopenNow ? `<button type="button" class="btn sm primary" id="btnReopenArchivedTask">↩ ${esc(AppI18n.translate('Переоткрыть задачу'))}</button>` : ''}
      </div>` : ''}
      <div class="sub mb-8 task-creator-meta"><span>${esc(AppI18n.translate('Создал(а)'))}:</span> ${whoOrPerson(t.createdBy, t.creatorName)} <span>· ${esc(fmtDateTime(t.createdAt))}</span></div>
      <div id="approvalWorkflowPanel" class="approval-box"></div>
      <div id="taskChecklistPanel" class="cl-box"></div>
      <div class="att-box mt-12">
        <div class="cl-head">
          <h3>${esc(AppI18n.translate('Файлы задачи'))}</h3>
          <span id="tFilesCnt" class="badge b-mute">0</span>
        </div>
        <div id="tFiles" class="sub mb-8">${esc(AppI18n.translate('Загрузка…'))}</div>
        ${canAttachFiles ? `<div class="hdr-actions att-toolbar mb-8">
          ${hasPerm('files') ? `<input type="file" id="tFileInp" multiple class="visually-hidden">
          <button type="button" class="btn sm" id="tFileBtn">📎 ${esc(AppI18n.translate('Загрузить с устройства'))}</button>
          <button type="button" class="btn sm" id="tPlatformFileBtn">📁 ${esc(AppI18n.translate('С платформы'))}</button>` : ''}
          <button type="button" class="btn sm" id="tNextcloudBtn" hidden>☁ Nextcloud</button>
          <button type="button" class="btn sm gdrive-btn" id="tGoogleDriveBtn" hidden>${esc(AppI18n.translate('Прикрепить из Google Drive'))}</button>
        </div>` : ''}
        <div id="tUploadProg" class="upload-bar" hidden><progress class="pbar" id="tUploadBar" max="100" value="0"></progress><span id="tUploadPct">0%</span></div>
      </div>
      <details class="task-activity-box mt-12" id="taskActivityDetails" ${archivedNow ? 'open' : ''}>
        <summary><span>${esc(AppI18n.translate('История активности'))}</span><span id="taskActCnt" class="badge b-mute">0</span></summary>
        <div id="taskActivityList" class="task-activity-list sub">${esc(AppI18n.translate('Загрузка…'))}</div>
      </details>
      <h3 class="mt-12">${esc(AppI18n.translate('Комментарии'))}</h3><div id="cList" class="sub">${esc(AppI18n.translate('Загрузка…'))}</div>
      <div class="c-new">
        <div class="c-compose">
          <textarea id="cText" placeholder="${esc(AppI18n.translate('Написать комментарий…'))}" maxlength="5000"></textarea>
          <div id="cVoiceHost" class="st-voice-host" hidden></div>
          <div id="cMentionChips" class="composer-chips"></div>
          <div class="sub">${esc(AppI18n.translate('Подсказка: введите @ для упоминания сотрудника'))}</div>
          <div id="cPendingDrive"></div>
          <div class="hdr-actions mt-4">
            <button type="button" class="btn sm st-voice-btn st-voice-pill-btn" id="cVoice"></button>
            <button type="button" class="btn sm gdrive-btn" id="cGoogleDriveBtn">${esc(AppI18n.translate('Прикрепить из Google Drive'))}</button>
            <button type="button" class="btn primary" id="cSend">${esc(AppI18n.translate('Отправить'))}</button>
          </div>
        </div>
      </div></div>` : `<div class="att-box mt-12" id="draftAttachBox">
      <div class="cl-head">
        <h3>${esc(AppI18n.translate('Файлы и вложения'))}</h3>
        <span id="draftAttCnt" class="badge b-mute">0</span>
      </div>
      <div class="sub mb-8">${esc(AppI18n.translate('Прикрепите файлы сразу при создании задачи — исполнитель получит уведомление вместе со списком вложений.'))}</div>
      ${canAttachFiles ? `<div class="hdr-actions att-toolbar mb-8">
        ${hasPerm('files') ? `<input type="file" id="draftLocalInp" multiple class="visually-hidden">
        <button type="button" class="btn sm" id="btnDraftLocal">📎 ${esc(AppI18n.translate('Загрузить с устройства'))}</button>
        <button type="button" class="btn sm" id="btnDraftPlatform">📁 ${esc(AppI18n.translate('С платформы'))}</button>` : ''}
        <button type="button" class="btn sm" id="btnDraftNextcloud" hidden>☁ Nextcloud</button>
        <button type="button" class="btn sm gdrive-btn" id="btnDraftGDrive" hidden>${esc(AppI18n.translate('Прикрепить из Google Drive'))}</button>
      </div>` : ''}
      <div id="draftAttList" class="att-list"><div class="sub">${esc(AppI18n.translate('Вложения не выбраны'))}</div></div>
      <div id="draftUploadProg" class="upload-bar" hidden><progress class="pbar" id="draftUploadBar" max="100" value="0"></progress><span id="draftUploadPct">0%</span></div>
      </div>
      <div class="cl-box">
      <div class="cl-head"><h3>${esc(AppI18n.translate('Чек-лист (пункты проверки)'))}</h3><span id="draftClCnt" class="badge b-mute">0</span></div>
      <div id="draftClList" class="cl-list"></div>
      <div class="cl-add"><input id="draftClInp" placeholder="${esc(AppI18n.translate('Добавить пункт (напр. Согласовать смету)'))}"><button type="button" class="btn sm" id="draftClAdd">+ ${esc(AppI18n.translate('Пункт'))}</button></div>
      <label class="chk mt-8"><input type="checkbox" id="submitOnCreateChk" ${!duplicateSource && initType === 'ticket' ? 'checked' : ''}><span>${esc(AppI18n.translate('Сразу отправить менеджеру на проверку'))}</span></label>
      </div>`,
    afterOpen: t ? ({ markClean, closeClean } = {}) => {
      let curTask = { ...t };
      let clItems = [];
      let completing = false;
      const syncHeaderBar = () => {
        const oldDone = $('#taskDoneBanner');
        const oldBar = $('#taskQuickBar');
        const tmp = document.createElement('div');
        tmp.innerHTML = buildTaskHeaderHtml(curTask);
        if (oldDone) oldDone.remove();
        if (oldBar) {
          oldBar.replaceWith(...tmp.childNodes);
        }
        wireTaskHeaderButtons();
      };
      const doReopenTask = async triggerBtn => {
        const note = prompt(AppI18n.translate('Укажите причину переоткрытия (необязательно):'));
        if (note === null) return;
        if (triggerBtn) triggerBtn.disabled = true;
        try {
          await api('POST', `/api/tasks/${curTask.id}/reopen`, { status: 'progress', note: note.trim() });
          if (closeClean) closeClean();
          else $('#dlg').close();
          await refresh();
          toast('Задача переоткрыта и возвращена в активный список');
        } catch (err) {
          toast(err.message, true);
          if (triggerBtn) triggerBtn.disabled = false;
        }
      };
      const wireTaskHeaderButtons = () => {
        $('#btnDuplicateTask')?.addEventListener('click', () => duplicateTask(curTask));
        $('#btnReopenHeaderTask')?.addEventListener('click', ev => doReopenTask(ev.currentTarget));
        const compBtn = $('#btnCompleteTaskNow');
        if (compBtn) {
          compBtn.onclick = async () => {
            if (completing || compBtn.disabled) return;
            completing = true;
            compBtn.disabled = true;
            const prevTxt = compBtn.textContent;
            compBtn.textContent = AppI18n.translate('Завершение…');
            try {
              const res = await api('POST', `/api/tasks/${curTask.id}/complete`, {});
              const updated = res?.task || { ...curTask, status: 'done', completedAt: new Date().toISOString(), completedBy: S.me?.id, completedByName: S.me?.name || '' };
              curTask = { ...curTask, ...updated };
              const idx = S.tasks.findIndex(x => x.id === curTask.id);
              if (idx >= 0) S.tasks[idx] = curTask;
              const statusSel = $('#dlgForm select[name="status"]');
              if (statusSel) statusSel.value = 'done';
              markClean?.();
              syncHeaderBar();
              loadTaskActivity();
              toast(res?.alreadyCompleted ? 'Задача уже завершена' : 'Задача завершена и перенесена в архив');
              refresh({ background: true }).catch(() => {});
              // Re-render current board/mine view immediately without requiring a full page reload
              if (view === 'board') renderBoard();
              else if (view === 'mine') renderMine();
              else if (view === 'dashboard') renderDashboard();
            } catch (err) {
              toast(err.message, true);
              compBtn.disabled = false;
              compBtn.textContent = prevTxt;
            } finally {
              completing = false;
            }
          };
        }
      };
      wireTaskHeaderButtons();

      const renderApprovalAndChecklist = () => {
        const st = curTask.approvalStage || 'none';
        const mgrUser = curTask.managerApprovedBy ? user(curTask.managerApprovedBy) : user(curTask.managerId);
        const dirUser = curTask.directorApprovedBy ? user(curTask.directorApprovedBy) : user(curTask.directorId);
        const total = clItems.length;
        const done = clItems.filter(x => x.done).length;
        const isMgrActor = ['manager', 'admin', 'super_admin'].includes(S.me?.access) || curTask.managerId === S.me?.id;
        const isDirActor = isAdmin();
        const lockCl = ['director_review', 'approved'].includes(st) && !isMgrActor;
        const apPanel = $('#approvalWorkflowPanel');
        if (apPanel) {
          apPanel.innerHTML = `
            <div class="approval-head">
              <h3>Согласование и утверждение</h3>
              ${badge(APPROVAL_STAGE_LABEL[st] || st, APPROVAL_STAGE_CLS[st] || '')}
            </div>
            <div class="stepper">
              <div class="step-pill ${st === 'none' || st === 'rejected' ? (st === 'rejected' ? 'rejected' : 'active') : 'done'}">
                <b>1. Заявка</b><span>${esc(user(curTask.createdBy)?.name || curTask.creatorName || '—')}</span>
              </div>
              <div class="step-pill ${st === 'manager_review' ? 'active' : (curTask.managerApprovedAt ? 'done' : '')}">
                <b>2. Менеджер</b><span>${esc(mgrUser?.name || curTask.managerApprovedByName || 'Не выбран')}${curTask.managerApprovedAt ? ` · ✓ ${esc(fmtDateTime(curTask.managerApprovedAt))}` : ''}</span>
              </div>
              <div class="step-pill ${st === 'director_review' ? 'active' : (st === 'approved' ? 'done' : '')}">
                <b>3. Директор</b><span>${esc(dirUser?.name || curTask.directorApprovedByName || 'Директор')}${curTask.directorApprovedAt ? ` · ✓ ${esc(fmtDateTime(curTask.directorApprovedAt))}` : ''}</span>
              </div>
            </div>
            ${curTask.approvalNote ? `<div class="alert-banner ${st === 'rejected' ? 'alert-bad' : 'alert-warn'}">${esc(curTask.approvalNote)}</div>` : ''}
            <div class="hdr-actions mt-8">
              ${(st === 'none' || st === 'rejected') && canEditTask(curTask) ? `<button type="button" class="btn primary sm" id="btnSubmitManager">Отправить менеджеру</button>` : ''}
              ${st === 'manager_review' && isMgrActor ? `<button type="button" class="btn primary sm" id="btnManagerApprove">✓ Пункты проверены → Директору</button>` : ''}
              ${(st === 'director_review' || (st === 'manager_review' && isDirActor)) && isDirActor ? `<button type="button" class="btn primary sm" id="btnDirectorApprove">✓ Утвердить (Директор)</button>` : ''}
              ${['manager_review', 'director_review'].includes(st) && ((st === 'manager_review' && isMgrActor) || (st === 'director_review' && isDirActor)) ? `<button type="button" class="btn sm danger-ghost" id="btnRejectApproval">↩ Вернуть на доработку</button>` : ''}
              ${(st === 'rejected' || (st === 'approved' && isDirActor)) && canEditTask(curTask) ? `<button type="button" class="btn sm" id="btnReopenApproval">Сбросить в черновик</button>` : ''}
            </div>`;
        }

        const clPanel = $('#taskChecklistPanel');
        if (clPanel) {
          clPanel.innerHTML = `
            <div class="cl-head">
              <h3>Чек-лист задачи</h3>
              <span class="badge ${total && done === total ? 'b-ok' : 'b-mute'}">${done} / ${total}</span>
            </div>
            ${total ? progBar(Math.round((done / total) * 100)) : '<div class="sub">Пунктов пока нет — добавьте шаги проверки ниже.</div>'}
            <div class="cl-list">
              ${clItems.map(item => `<div class="cl-item ${item.done ? 'is-done' : ''}">
                <label><input type="checkbox" data-cl-toggle="${item.id}" ${item.done ? 'checked' : ''} ${lockCl || !canEditTask(curTask) ? 'disabled' : ''}><span>${esc(item.title)}</span></label>
                ${item.checkedBy ? `<span class="cl-meta">✓ ${esc(user(item.checkedBy)?.name || '')}</span>` : ''}
                ${!lockCl && canEditTask(curTask) ? `<button type="button" class="link" data-cl-del="${item.id}" title="Удалить">×</button>` : ''}
              </div>`).join('')}
            </div>
            ${!lockCl && canEditTask(curTask) ? `<div class="cl-add">
              <input id="clNewText" placeholder="Добавить пункт проверки…" maxlength="500">
              <button type="button" class="btn sm" id="clAddBtn">+ Пункт</button>
            </div>` : ''}`;
        }

        document.querySelectorAll('#taskChecklistPanel [data-cl-toggle]').forEach(cb => cb.onchange = async () => {
          try {
            const res = await api('PUT', `/api/tasks/${curTask.id}/checklist/${cb.dataset.clToggle}`, { done: cb.checked });
            clItems = res.items || [];
            curTask.checklistTotal = res.checklistTotal;
            curTask.checklistDone = res.checklistDone;
            renderApprovalAndChecklist();
            refresh().catch(() => {});
          } catch (err) { toast(err.message, true); cb.checked = !cb.checked; }
        });
        document.querySelectorAll('#taskChecklistPanel [data-cl-del]').forEach(b => b.onclick = async () => {
          try {
            const res = await api('DELETE', `/api/tasks/${curTask.id}/checklist/${b.dataset.clDel}`);
            clItems = res.items || [];
            curTask.checklistTotal = res.checklistTotal;
            curTask.checklistDone = res.checklistDone;
            renderApprovalAndChecklist();
            refresh().catch(() => {});
          } catch (err) { toast(err.message, true); }
        });
        const addClItem = async () => {
          const inp = $('#clNewText');
          const titleText = inp?.value.trim();
          if (!titleText) return;
          try {
            const res = await api('POST', `/api/tasks/${curTask.id}/checklist`, { title: titleText });
            clItems = res.items || [];
            curTask.checklistTotal = res.checklistTotal;
            curTask.checklistDone = res.checklistDone;
            renderApprovalAndChecklist();
            $('#clNewText')?.focus();
            refresh().catch(() => {});
          } catch (err) { toast(err.message, true); }
        };
        $('#clAddBtn')?.addEventListener('click', addClItem);
        $('#clNewText')?.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); addClItem(); } });

        const runTransition = async (action, extraPayload = {}) => {
          try {
            const mgrSel = $('#dlgForm [name="managerId"]')?.value;
            const dirSel = $('#dlgForm [name="directorId"]')?.value;
            const updated = await api('POST', `/api/tasks/${curTask.id}/approval`, {
              action,
              ...(mgrSel ? { managerId: Number(mgrSel) } : {}),
              ...(dirSel ? { directorId: Number(dirSel) } : {}),
              ...extraPayload,
            });
            curTask = { ...curTask, ...updated };
            renderApprovalAndChecklist();
            loadTaskActivity();
            toast('Статус согласования обновлён');
            refresh().catch(() => {});
          } catch (err) { toast(err.message, true); }
        };
        $('#btnSubmitManager')?.addEventListener('click', () => runTransition('submit_manager'));
        $('#btnManagerApprove')?.addEventListener('click', () => runTransition('manager_approve'));
        $('#btnDirectorApprove')?.addEventListener('click', () => runTransition('director_approve', { markDone: true }));
        $('#btnRejectApproval')?.addEventListener('click', () => {
          const reason = prompt(AppI18n.translate('Укажите причину возврата на доработку:'))?.trim();
          if (reason) runTransition('reject', { note: reason });
        });
        $('#btnReopenApproval')?.addEventListener('click', () => runTransition('reopen'));
      };

      const loadTaskActivity = async () => {
        const listEl = $('#taskActivityList');
        const cntEl = $('#taskActCnt');
        if (!listEl) return;
        try {
          const res = await api('GET', `/api/tasks/${curTask.id}/activity`);
          const items = res?.items || [];
          if (cntEl) cntEl.textContent = String(items.length);
          if (!items.length) {
            listEl.innerHTML = `<div class="sub">${esc(AppI18n.translate('Записей истории пока нет'))}</div>`;
            return;
          }
          listEl.innerHTML = `<ol class="disc-history">${items.map(ev => {
            const info = formatActivityLine(ev);
            return `<li><span class="disc-hist-dot"></span><div><b>${esc(info.title)}</b>
              ${info.note ? `<div class="disc-hist-note">${esc(info.note)}</div>` : ''}
              <div class="sub">${esc(ev.actorName || '—')} · ${esc(fmtDateTime(ev.createdAt))}</div></div></li>`;
          }).join('')}</ol>`;
        } catch (err) {
          listEl.textContent = err.message;
        }
      };

      const reopenBtn = $('#btnReopenArchivedTask');
      if (reopenBtn) {
        reopenBtn.onclick = () => doReopenTask(reopenBtn);
      }

      renderApprovalAndChecklist();
      api('GET', `/api/tasks/${curTask.id}/checklist`).then(res => {
        clItems = res.items || [];
        renderApprovalAndChecklist();
      }).catch(() => {});
      loadTaskActivity();
      loadComments(t.id);

      let currentPlatformIds = [];
      const loadTaskFiles = async () => {
        const box = $('#tFiles');
        if (!box) return;
        try {
          const data = await api('GET', `/api/tasks/${t.id}/attachments`);
          const items = [
            ...(data.directFiles || []),
            ...(data.platformLinks || []),
            ...(data.nextcloud || []),
            ...(data.googleDrive || []),
          ];
          currentPlatformIds = [
            ...(data.directFiles || []).map(f => Number(f.fileId)),
            ...(data.platformLinks || []).map(f => Number(f.fileId)),
          ];
          if ($('#tFilesCnt')) $('#tFilesCnt').textContent = String(items.length);
          if (!items.length) {
            box.className = 'sub mb-8';
            box.innerHTML = esc(AppI18n.translate('Прикреплённых файлов нет'));
            return;
          }
          const srcLabel = item => {
            if (item.source === 'nextcloud') return { text: 'Nextcloud', cls: 'b-warn' };
            if (item.source === 'google_drive') return { text: 'Google Drive', cls: 'b-ok' };
            if (item.source === 'platform') return { text: AppI18n.translate('Платформа'), cls: 'b-mute' };
            return { text: AppI18n.translate('Файл'), cls: '' };
          };
          box.className = 'att-list mb-8';
          box.innerHTML = items.map((item, idx) => {
            const sl = srcLabel(item);
            const canPreview = canPreviewAttachment(item);
            const internalDownload = safeInternalFileHref(item.internalDownloadUrl);
            const safeWeb = internalDownload || safeExtHref(item.webUrl);
            const canDetach = item.attachedBy === S.me?.id || item.ownerId === S.me?.id || canEditTask(curTask) || isAdmin();
            const meta = [item.sizeBytes ? fmtBytes(item.sizeBytes) : '', item.attachedByName || item.ownerName || ''].filter(Boolean).join(' · ');
            const ncDlQs = item.source === 'nextcloud' && item.path && !item.internalAvailable
              ? `/api/v1/integrations/nextcloud/files/content?${new URLSearchParams({ path: item.path, ...(item.fileId ? { fileId: String(item.fileId) } : {}), mode: 'download' }).toString()}`
              : '';
            return `<div class="att-row">
              <div class="att-main">
                <span class="badge ${sl.cls} att-src-badge">${esc(sl.text)}</span>
                <span class="att-info">
                  ${safeWeb ? `<a class="gd-file-link" href="${esc(safeWeb)}" target="_blank" rel="noopener noreferrer">${esc(item.name)}</a>` : `<b>${esc(item.name)}</b>`}
                  ${meta ? `<span class="sub">${esc(meta)}</span>` : ''}
                </span>
              </div>
              <div class="att-actions">
                ${canPreview ? `<button type="button" class="link" data-tatt-prev="${idx}">${esc(window.SmartTechFilePreview.label())}</button>` : ''}
                ${(item.source === 'direct' || item.source === 'platform') ? `<button type="button" class="link" data-tatt-dl="${item.fileId}">${esc(AppI18n.translate('Скачать'))}</button>` : ''}
                ${ncDlQs ? `<a class="link" href="${esc(ncDlQs)}">${esc(AppI18n.translate('Скачать'))}</a>` : ''}
                ${safeWeb ? `<a class="link" href="${esc(safeWeb)}" target="_blank" rel="noopener noreferrer">${esc(AppI18n.translate('Открыть'))}</a>` : ''}
                ${canDetach ? `<button type="button" class="link danger-link" data-tatt-del="${idx}">${esc(AppI18n.translate('Открепить'))}</button>` : ''}
              </div>
            </div>`;
          }).join('');

          box.querySelectorAll('[data-tatt-prev]').forEach(b => b.onclick = () => {
            openTaskAttachmentPreview(items[Number(b.dataset.tattPrev)]);
          });
          box.querySelectorAll('[data-tatt-dl]').forEach(b => b.onclick = () => downloadSharedFile(Number(b.dataset.tattDl)));
          box.querySelectorAll('[data-tatt-del]').forEach(b => b.onclick = async () => {
            const item = items[Number(b.dataset.tattDel)];
            if (!item) return;
            if (!confirm(AppI18n.translate('Открепить файл от задачи? Исходный файл не будет удалён.'))) return;
            try {
              if (item.source === 'direct') {
                await api('DELETE', `/api/tasks/${t.id}/attachments/file/${item.fileId}`);
              } else {
                await api('DELETE', `/api/tasks/${t.id}/attachments/link/${item.linkId || item.id}`);
              }
              toast('Файл откреплён');
              await loadTaskFiles();
              loadTaskActivity();
            } catch (err) { toast(err.message, true); }
          });
        } catch (err) { box.textContent = err.message; }
      };
      loadTaskFiles();

      if (canAttachFiles && window.SmartTechIntegrations?.getIntegrationAvailability) {
        window.SmartTechIntegrations.getIntegrationAvailability().then(avail => {
          const ncBtn = $('#tNextcloudBtn');
          if (ncBtn && avail.nextcloudConnected) ncBtn.hidden = false;
          const gdBtn = $('#tGoogleDriveBtn');
          if (gdBtn && avail.googleConfigured) gdBtn.hidden = false;
        }).catch(() => {});
      }

      const tFileInp = $('#tFileInp');
      const tFileBtn = $('#tFileBtn');
      if (tFileBtn && tFileInp) {
        tFileBtn.onclick = () => tFileInp.click();
        tFileInp.onchange = async () => {
          const files = [...(tFileInp.files || [])];
          if (!files.length) return;
          $('#tUploadProg').hidden = false;
          const uploadedNames = [];
          const errors = [];
          try {
            for (let i = 0; i < files.length; i++) {
              const file = files[i];
              try {
                await uploadFileStream(file, {
                  taskId: t.id,
                  projectId: t.projectId,
                  onProgress: pct => {
                    $('#tUploadBar').value = pct;
                    $('#tUploadPct').textContent = files.length > 1 ? `${i + 1}/${files.length} · ${pct}%` : `${pct}%`;
                  },
                });
                uploadedNames.push(file.name);
              } catch (err) {
                errors.push(`${file.name}: ${err.message}`);
              }
            }
            tFileInp.value = '';
            if (uploadedNames.length) {
              await sendDeferredNotification(`/api/tasks/${t.id}/attachments/notify`, { fileNames: uploadedNames, count: uploadedNames.length }, 'Не удалось отправить уведомление о вложении');
              toast(uploadedNames.length === 1 ? 'Файл прикреплён' : `Прикреплено файлов: ${uploadedNames.length}`);
              await loadTaskFiles();
            }
            if (errors.length) toast(errors[0], true);
          } finally {
            $('#tUploadProg').hidden = true;
          }
        };
      }
      const tPlatBtn = $('#tPlatformFileBtn');
      if (tPlatBtn) {
        tPlatBtn.onclick = () => openPlatformFilePickerModal({
          excludeIds: currentPlatformIds,
          onPick: async chosen => {
            try {
              await api('POST', `/api/tasks/${t.id}/attachments/platform`, {
                fileIds: chosen.map(f => f.id),
                notify: true,
              });
              toast(chosen.length === 1 ? 'Файл прикреплён' : `Прикреплено файлов: ${chosen.length}`);
              await loadTaskFiles();
              loadTaskActivity();
            } catch (err) { toast(err.message, true); }
          },
        });
      }
      const tNcBtn = $('#tNextcloudBtn');
      if (tNcBtn && window.SmartTechIntegrations?.attachFromNextcloud) {
        tNcBtn.onclick = () => window.SmartTechIntegrations.attachFromNextcloud({
          targetType: 'task',
          taskId: t.id,
          projectId: t.projectId,
          returnView: view,
          onAttached: async att => {
            if (att?.name) await sendDeferredNotification(`/api/tasks/${t.id}/attachments/notify`, { fileNames: [att.name], count: 1 }, 'Не удалось отправить уведомление о вложении');
            await loadTaskFiles();
            loadTaskActivity();
          },
        });
      }
      const tGdBtn = $('#tGoogleDriveBtn');
      if (tGdBtn && window.SmartTechIntegrations) {
        tGdBtn.onclick = () => window.SmartTechIntegrations.attachFromGoogleDrive({
          targetType: 'task',
          taskId: t.id,
          projectId: t.projectId,
          returnView: view,
          onAttached: async att => {
            if (att?.name) await sendDeferredNotification(`/api/tasks/${t.id}/attachments/notify`, { fileNames: [att.name], count: 1 }, 'Не удалось отправить уведомление о вложении');
            await loadTaskFiles();
            loadTaskActivity();
          },
        });
      }
      let pendingCommentDrive = [];
      const renderPendingCommentDrive = () => {
        const wrap = $('#cPendingDrive');
        if (!wrap || !window.SmartTechIntegrations) return;
        wrap.innerHTML = window.SmartTechIntegrations.renderGoogleAttachmentChips(pendingCommentDrive, { draft: true });
        wrap.querySelectorAll('[data-gd-chip-del]').forEach(btn => {
          btn.onclick = () => {
            pendingCommentDrive.splice(Number(btn.dataset.gdChipDel), 1);
            renderPendingCommentDrive();
          };
        });
      };
      const cGdBtn = $('#cGoogleDriveBtn');
      if (cGdBtn && window.SmartTechIntegrations) {
        cGdBtn.onclick = () => window.SmartTechIntegrations.pickGoogleDriveFile({
          returnView: view,
          onPicked: file => {
            const fid = file?.fileId || file?.id;
            if (!fid) return;
            if (!pendingCommentDrive.some(x => (x.fileId || x.id) === fid)) {
              pendingCommentDrive.push({
                fileId: fid,
                name: file.name,
                mimeType: file.mimeType,
                sizeBytes: file.sizeBytes,
                webUrl: file.webUrl || '',
                previewUrl: file.previewUrl || '',
              });
            }
            renderPendingCommentDrive();
          },
        });
      }
      const cVoiceCtrl = window.SmartTechVoiceInput?.attach?.({
        button: $('#cVoice'),
        textarea: $('#cText'),
        statusHost: $('#cVoiceHost'),
        toast,
        compact: false,
      });
      const commentMentionCtrl = attachMentionAutocomplete({
        textarea: $('#cText'),
        chipsEl: $('#cMentionChips'),
        getCandidates: () => api('GET', `/api/mentions/candidates?taskId=${t.id}`).catch(() => []),
      });
      $('#cSend').onclick = async () => {
        const rawText = $('#cText').value.trim();
        if (!rawText && !pendingCommentDrive.length) return;
        const bodyText = rawText || `Google Drive: ${pendingCommentDrive.map(f => f.name).join(', ').slice(0, 400)}`;
        $('#cSend').disabled = true;
        try {
          const mentionIds = commentMentionCtrl.getMentionIds();
          const hasDrive = pendingCommentDrive.length > 0;
          const created = await api('POST', `/api/tasks/${t.id}/comments`, {
            body: bodyText,
            ...(mentionIds.length ? { mentionIds } : {}),
            ...(hasDrive ? { deferNotify: true } : {}),
          });
          if (created?.id && hasDrive) {
            for (const f of pendingCommentDrive) {
              await api('POST', '/api/integrations/google/attachments', {
                fileId: f.fileId || f.id,
                targetType: 'comment',
                commentId: created.id,
              });
            }
            await sendDeferredNotification(`/api/tasks/${t.id}/comments/${created.id}/notify`, {}, 'Не удалось отправить уведомление о комментарии');
          }
          cVoiceCtrl?.stop?.();
          $('#cText').value = '';
          commentMentionCtrl.reset();
          pendingCommentDrive = [];
          renderPendingCommentDrive();
          loadComments(t.id);
        } catch (err) {
          toast(err.message, true);
        } finally {
          $('#cSend').disabled = false;
        }
      };
    } : () => {
      const renderDraftAttachments = () => {
        const all = [
          ...draftLocalFiles.map((x, i) => ({ ...x, _kind: 'local', _idx: i })),
          ...draftPlatformFiles.map((x, i) => ({ ...x, _kind: 'platform', _idx: i })),
          ...draftNextcloudFiles.map((x, i) => ({ ...x, _kind: 'nextcloud', _idx: i })),
          ...draftGoogleFiles.map((x, i) => ({ ...x, _kind: 'google_drive', _idx: i })),
        ];
        if ($('#draftAttCnt')) $('#draftAttCnt').textContent = String(all.length);
        const listEl = $('#draftAttList');
        if (!listEl) return;
        if (!all.length) {
          listEl.innerHTML = `<div class="sub">${esc(AppI18n.translate('Вложения не выбраны'))}</div>`;
          return;
        }
        const tagInfo = kind => {
          if (kind === 'local') return { text: AppI18n.translate('Устройство'), cls: '' };
          if (kind === 'platform') return { text: AppI18n.translate('Платформа'), cls: 'b-mute' };
          if (kind === 'nextcloud') return { text: 'Nextcloud', cls: 'b-warn' };
          return { text: 'Google Drive', cls: 'b-ok' };
        };
        listEl.innerHTML = all.map((item, globalIdx) => {
          const ti = tagInfo(item._kind);
          const canPrev = canPreviewAttachment(item);
          return `<div class="att-row">
            <div class="att-main">
              <span class="badge ${ti.cls} att-src-badge">${esc(ti.text)}</span>
              <span class="att-info">
                <b>${esc(item.name)}</b>
                ${item.sizeBytes ? `<span class="sub">${esc(fmtBytes(item.sizeBytes))}</span>` : ''}
              </span>
            </div>
            <div class="att-actions">
              ${canPrev ? `<button type="button" class="link" data-datt-prev="${globalIdx}">${esc(window.SmartTechFilePreview.label())}</button>` : ''}
              <button type="button" class="link danger-link" data-datt-rm="${item._kind}:${item._idx}" title="${esc(AppI18n.translate('Убрать'))}">×</button>
            </div>
          </div>`;
        }).join('');
        listEl.querySelectorAll('[data-datt-prev]').forEach(btn => {
          btn.onclick = () => openTaskAttachmentPreview(all[Number(btn.dataset.dattPrev)]);
        });
        listEl.querySelectorAll('[data-datt-rm]').forEach(btn => {
          btn.onclick = () => {
            const [kind, idxStr] = btn.dataset.dattRm.split(':');
            const idx = Number(idxStr);
            if (kind === 'local') draftLocalFiles.splice(idx, 1);
            else if (kind === 'platform') draftPlatformFiles.splice(idx, 1);
            else if (kind === 'nextcloud') draftNextcloudFiles.splice(idx, 1);
            else if (kind === 'google_drive') draftGoogleFiles.splice(idx, 1);
            renderDraftAttachments();
          };
        });
      };

      if (canAttachFiles && window.SmartTechIntegrations?.getIntegrationAvailability) {
        window.SmartTechIntegrations.getIntegrationAvailability().then(avail => {
          const ncBtn = $('#btnDraftNextcloud');
          if (ncBtn && avail.nextcloudConnected) ncBtn.hidden = false;
          const gdBtn = $('#btnDraftGDrive');
          if (gdBtn && avail.googleConfigured) gdBtn.hidden = false;
        }).catch(() => {});
      }

      const dLocalInp = $('#draftLocalInp');
      const dLocalBtn = $('#btnDraftLocal');
      if (dLocalBtn && dLocalInp) {
        dLocalBtn.onclick = () => dLocalInp.click();
        dLocalInp.onchange = () => {
          const files = [...(dLocalInp.files || [])];
          for (const file of files) {
            const exists = draftLocalFiles.some(x => x.name === file.name && x.sizeBytes === file.size && x.file.lastModified === file.lastModified);
            if (!exists) {
              draftLocalFiles.push({
                source: 'local',
                file,
                name: file.name,
                mimeType: file.type || 'application/octet-stream',
                sizeBytes: file.size,
              });
            }
          }
          dLocalInp.value = '';
          renderDraftAttachments();
        };
      }
      const dPlatBtn = $('#btnDraftPlatform');
      if (dPlatBtn) {
        dPlatBtn.onclick = () => openPlatformFilePickerModal({
          excludeIds: draftPlatformFiles.map(f => f.id),
          onPick: chosen => {
            for (const f of chosen) {
              if (!draftPlatformFiles.some(x => x.id === f.id)) draftPlatformFiles.push(f);
            }
            renderDraftAttachments();
          },
        });
      }
      const dNcBtn = $('#btnDraftNextcloud');
      if (dNcBtn && window.SmartTechIntegrations?.pickNextcloudFile) {
        dNcBtn.onclick = () => window.SmartTechIntegrations.pickNextcloudFile({
          returnView: view,
          onPicked: file => {
            if (!file?.path) return;
            if (!draftNextcloudFiles.some(x => x.path === file.path)) {
              draftNextcloudFiles.push({
                source: 'nextcloud',
                provider: 'nextcloud',
                path: file.path,
                fileId: file.fileId || file.id || '',
                name: file.name,
                mimeType: file.mimeType || 'application/octet-stream',
                sizeBytes: Number(file.sizeBytes || 0),
                webUrl: file.webUrl || '',
                previewUrl: file.path,
              });
            }
            renderDraftAttachments();
          },
        });
      }
      const dGdBtn = $('#btnDraftGDrive');
      if (dGdBtn && window.SmartTechIntegrations?.pickGoogleDriveFile) {
        dGdBtn.onclick = () => window.SmartTechIntegrations.pickGoogleDriveFile({
          returnView: view,
          onPicked: file => {
            const fid = file?.fileId || file?.id;
            if (!fid) return;
            if (!draftGoogleFiles.some(x => (x.fileId || x.id) === fid)) {
              draftGoogleFiles.push({
                source: 'google_drive',
                provider: 'google_drive',
                fileId: fid,
                name: file.name,
                mimeType: file.mimeType || 'application/octet-stream',
                sizeBytes: Number(file.sizeBytes || 0),
                webUrl: file.webUrl || '',
                previewUrl: file.previewUrl || '',
              });
            }
            renderDraftAttachments();
          },
        });
      }

      const renderDraftCl = () => {
        $('#draftClCnt').textContent = String(draftChecklist.length);
        $('#draftClList').innerHTML = draftChecklist.map((text, idx) => `<div class="cl-item"><span>${esc(text)}</span><button type="button" class="link" data-draft-del="${idx}">×</button></div>`).join('');
        document.querySelectorAll('[data-draft-del]').forEach(b => b.onclick = () => {
          draftChecklist.splice(Number(b.dataset.draftDel), 1);
          renderDraftCl();
        });
      };
      const addDraft = () => {
        const inp = $('#draftClInp');
        const txt = inp?.value.trim();
        if (!txt) return;
        draftChecklist.push(txt);
        inp.value = '';
        renderDraftCl();
        inp.focus();
      };
      $('#draftClAdd').onclick = addDraft;
      $('#draftClInp').addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); addDraft(); } });
      renderDraftAttachments();
      renderDraftCl();
    },
  });
}

let commentLoadSeq = 0;

async function loadComments(taskId) {
  const box = $('#cList');
  if (!box) return;
  const seq = ++commentLoadSeq;
  try {
    const list = await api('GET', `/api/tasks/${taskId}/comments`);
    if (seq !== commentLoadSeq || !box.isConnected) return;
    box.className = '';
    box.innerHTML = list.length ? list.map((c, idx) => {
      const cu = user(c.userId) || { id: c.userId, name: c.userName, gender: c.userGender, nationality: c.userNationality, avatarVersion: c.avatarVersion };
      return `<div class="comment" data-comment-idx="${idx}">
      <div class="h"><span class="who" title="${esc(c.userName)}">${avatarHtml(cu)}<b class="who-name" title="${esc(c.userName)}">${esc(c.userName)}</b>${flagHtml(cu)}</span><span>${esc(fmtDateTime(c.createdAt))}</span>
      ${c.userId === S.me.id || isAdmin() ? `<button type="button" class="link" data-act="del-comment" data-id="${c.id}" data-task="${taskId}">удалить</button>` : ''}</div>
      <div class="b" data-no-translate>${renderMentionBodyHtml(c.body, c.mentionIds || [], c.mentionedUsers || [])}</div>
      ${(c.attachments?.length && window.SmartTechIntegrations)
        ? window.SmartTechIntegrations.renderGoogleAttachmentChips(c.attachments, {
            canDeleteFn: att => att.attachedBy === S.me.id || c.userId === S.me.id || isAdmin(),
          })
        : ''}
    </div>`;
    }).join('') : '<div class="sub mb-8">Комментариев пока нет</div>';
    if (window.SmartTechIntegrations) {
      list.forEach((c, idx) => {
        if (!c.attachments?.length) return;
        const rowEl = box.querySelector(`[data-comment-idx="${idx}"]`);
        if (rowEl) {
          window.SmartTechIntegrations.bindGoogleAttachmentChips(rowEl, c.attachments, {
            onDeleted: () => loadComments(taskId),
          });
        }
      });
    }
  } catch (err) { box.textContent = err.message; }
}

function editUser(id) {
  const u = id ? user(id) : null;
  const roleChoices = allowedRolesForMe();
  const roleOpts = roleChoices.map(r => ({value:r, label:ACCESS[r] || r}));
  let customPermDirty = Boolean(u?.hasCustomPermissions);
  let useDefaultPerms = !u?.hasCustomPermissions;
  const initPerms = u?.permissions ? { ...u.permissions } : { ...ROLE_DEFAULT_PERMS.employee };
  const canEditQuota = isAdmin() && (!u || isSuperAdmin() || u.access !== 'super_admin');
  let loadedQuota = null;
  let quotaDirty = false;
  const canGrantPermKey = key => {
    if (isSuperAdmin()) return true;
    if (key === 'security_view' || key === 'storage_view') return S.me?.access === 'admin';
    if (key === 'projects_manage' && S.me?.access === 'hr') return false;
    return hasPerm(key);
  };
  const quotaBlockHtml = canEditQuota ? `
    <div class="sec-block" id="userQuotaPresets">
      <div class="field-label">Быстрый выбор квоты хранилища (МБ)</div>
      <div class="preset-row">
        ${[[50, '50 МБ'], [100, '100 МБ'], [250, '250 МБ'], [500, '500 МБ'], [1024, '1 ГБ'], [2048, '2 ГБ'], [5120, '5 ГБ'], ['', 'По умолчанию']]
          .map(([mb, lbl]) => `<button type="button" class="btn sm preset-btn" data-user-quota-mb="${mb}">${lbl}</button>`).join('')}
      </div>
      <div class="sub" id="userQuotaStatus"></div>
    </div>` : '';
  const permHtml = `
    <div class="sec-block" id="permEditor">
      <div class="field-label">Доступные разделы и действия (индивидуальная настройка)</div>
      <div class="hdr-actions mt-4 mb-8">
        <button type="button" class="btn sm" id="permPresetDefault">По умолчанию для роли</button>
        <button type="button" class="btn sm" id="permPresetRegular">Обычный сотрудник (без проектов и команды)</button>
        <button type="button" class="btn sm" id="permPresetTasksOnly">Только свои задачи</button>
      </div>
      <div class="sub mb-8" id="permModeHint">${useDefaultPerms ? 'Режим: стандартные права роли' : 'Режим: индивидуальные права администратора'}</div>
      <div class="multi">
        ${PERM_DEFS.map(pd => `<label class="chk"><input type="checkbox" data-perm-key="${pd.key}" ${initPerms[pd.key] ? 'checked' : ''} ${canGrantPermKey(pd.key) ? '' : 'disabled'}><span>${esc(pd.label)}</span></label>`).join('')}
      </div>
    </div>`;

  let langManuallyChanged = Boolean(u?.preferredLanguage);
  let draftGender = u?.gender || 'unspecified';
  let draftNat = u?.nationality || '';
  const initialLang = u
    ? (u.preferredLanguage || '')
    : (window.SmartTechCountries?.suggestLanguageForNationality(draftNat) || 'en');

  const previewBannerHtml = `<div class="user-preview-head" id="userModalPreview">
    ${avatarHtml({ id: u?.id || 0, name: u?.name || 'Новый сотрудник', avatarVersion: u?.avatarVersion || 0, gender: draftGender }, '')}
    <div class="user-preview-meta">
      <b id="userModalPreviewName"><span class="who-name" title="${esc(u?.name || AppI18n.translate('Новый сотрудник'))}">${esc(u?.name || AppI18n.translate('Новый сотрудник'))}</span>${flagHtml({ nationality: draftNat }, { size: 14 })}</b>
      <span class="sub" id="userModalPreviewSub">${esc(u?.email || AppI18n.translate('На указанный email будет отправлена одноразовая ссылка для активации и создания пароля (24 часа).'))}</span>
    </div>
  </div>${u ? `<div class="filters tabs mb-8" id="userModalQuickTabs">
    <button type="button" class="btn sm primary">${esc(AppI18n.translate('Профиль и доступ'))}</button>
    <button type="button" class="btn sm" data-uqt="overview">${esc(AppI18n.translate('Проекты и задачи'))}</button>
    ${isAdmin() ? `<button type="button" class="btn sm" data-uqt="support">${esc(AppI18n.translate('Обращения'))}</button>
    <button type="button" class="btn sm" data-uqt="integrations">${esc(AppI18n.translate('Интеграции'))}</button>
    <button type="button" class="btn sm" data-uqt="incidents">${esc(AppI18n.translate('Проблемы и логи'))}</button>` : ''}
    ${hasPerm('hr') || isAdmin() ? `<button type="button" class="btn sm" id="userModalGoHr">${esc(AppI18n.translate('HR-профиль'))}</button>` : ''}
  </div>` : ''}`;

  const renderInviteBoxHtml = target => {
    const isPending = String(target?.accountStatus || 'active') === 'pending_activation';
    const canResend = canResendUserInvite(target);
    const hasEmailRecord = Boolean(target?.inviteSentAt) || ['sent', 'failed', 'pending'].includes(String(target?.inviteStatus || ''));
    return `<div class="invite-box" id="userModalInviteBox">
      <div class="invite-meta">
        <div class="invite-status-stack">${accountStatusBadgeHtml(target)}${isPending ? `${inviteBadgeHtml(target)}${target?.inviteLang ? emailLangBadgeHtml(target.inviteLang) : ''}` : ''}</div>
        <div class="sub">${isPending
          ? `${target?.inviteSentAt ? `${esc(AppI18n.translate('Дата отправки'))}: ${esc(fmtDateTime(target.inviteSentAt))}` : esc(AppI18n.translate('Последнее письмо'))}${target?.inviteError ? ` · ${esc(target.inviteError)}` : ''}`
          : (target?.activatedAt ? `${esc(AppI18n.translate('Дата активации'))}: ${esc(fmtDateTime(target.activatedAt))}` : esc(AppI18n.translate('Сотрудник уже активен')))}</div>
      </div>
      <div class="invite-actions">
        ${canResend ? `<button type="button" class="btn sm primary" id="btnQuickResendInvite">✉ ${esc(AppI18n.translate('Отправить приглашение повторно'))}</button>` : ''}
        ${hasEmailRecord ? `<button type="button" class="btn sm" id="btnQuickViewInvite">👁 ${esc(AppI18n.translate('Посмотреть письмо'))}</button>` : ''}
        <button type="button" class="btn sm ${canResend ? '' : 'primary'}" id="btnManageInviteEmails">✉ ${esc(AppI18n.translate('Управление письмами'))}</button>
      </div>
    </div><div id="userModalInviteOut" class="mt-8"></div>`;
  };
  const inviteSectionHtml = u ? `<div class="sec-block">${renderInviteBoxHtml(u)}</div>` : `<div class="alert-banner alert-ok mt-8 mb-8">${esc(AppI18n.translate('На указанный email будет отправлена одноразовая ссылка для активации и создания пароля (24 часа).'))}</div>`;

  const activePositions = (Array.isArray(S.positions) ? S.positions : []).filter(p => p.active || (u?.positionId && Number(p.id) === Number(u.positionId)));
  const posOpts = [
    { value: '', label: AppI18n.translate('— Не выбрана —') },
    ...activePositions.map(p => ({ value: String(p.id), label: p.department ? `${p.name} (${p.department})` : p.name })),
  ];
  const activeDepts = (Array.isArray(S.departments) ? S.departments : []).filter(d => d.active || (u?.departmentId && Number(d.id) === Number(u.departmentId)));
  const deptOpts = [
    { value: '', label: AppI18n.translate('— Не выбран —') },
    ...activeDepts.map(d => ({ value: String(d.id), label: d.name })),
  ];
  const hierarchyOpts = (curVal, roleLabel = '') => {
    const curId = Number(curVal || 0);
    return [
      { value: '', label: AppI18n.translate('Не назначен') },
      ...S.users.filter(x => (!u || Number(x.id) !== Number(u.id)) && (x.active || Number(x.id) === curId))
        .map(x => ({ value: String(x.id), label: x.title ? `${x.name} · ${x.title}` : x.name })),
    ];
  };
  let loadedNcConfigured = false;
  let loadedNcLogin = '';
  let loadedNcReady = !u;
  let ncPasswordDirty = false;
  let ncLoginDirty = false;
  openForm({
    title: u ? 'Редактировать сотрудника' : 'Новый сотрудник',
    headerHtml: previewBannerHtml,
    values: u
      ? {
          ...u,
          active: u.active ? '1' : '0',
          positionId: u.positionId ? String(u.positionId) : '',
          departmentId: u.departmentId ? String(u.departmentId) : '',
          department: u.department || '',
          managerId: u.managerId ? String(u.managerId) : '',
          directorId: u.directorId ? String(u.directorId) : '',
          gender: draftGender,
          nationality: draftNat,
          preferredLanguage: u.preferredLanguage || '',
        }
      : { access: 'employee', active: '1', positionId: '', departmentId: '', department: '', managerId: '', directorId: '', gender: 'unspecified', nationality: '', preferredLanguage: initialLang },
    successToast: saved => {
      if (saved?.__ncWarning) {
        return saved.__ncWarning;
      }
      if (!u && saved?.welcomeEmail) {
        if (saved.welcomeEmail.delivered) {
          return `${AppI18n.translate('Сотрудник создан')} · ${AppI18n.translate('Ссылка активации отправлена')} (${emailDisplayLangCode(saved.welcomeEmail.lang)})`;
        }
        return `${AppI18n.translate('Сотрудник создан, но приветственное письмо не отправлено')}: ${saved.welcomeEmail.error || ''}`;
      }
      return 'Сохранено';
    },
    fields: [
      {name:'name', label:'Имя и фамилия', required:true, full:true},
      {
        name:'positionId',
        label:'Должность из справочника',
        type:'select',
        options:posOpts,
        actionBtn:{ id:'btnInlineNewPos', label:'+ Новая должность' },
        extraHtml:`<div id="inlineNewPosBox" class="inline-pos-box" hidden>
          <input type="text" id="inlinePosName" placeholder="${esc(AppI18n.translate('Название должности'))}" maxlength="120">
          <input type="text" id="inlinePosDept" placeholder="${esc(AppI18n.translate('Отдел'))}" maxlength="120">
          <button type="button" class="btn sm primary" id="btnSaveInlinePos">${esc(AppI18n.translate('Создать'))}</button>
          <button type="button" class="btn sm" id="btnCancelInlinePos">${esc(AppI18n.translate('Отмена'))}</button>
        </div>`,
      },
      {name:'title', label:'Отображаемая должность'},
      {
        name:'departmentId',
        label:'Отдел из справочника',
        type:'select',
        options:deptOpts,
        actionBtn:{ id:'btnInlineNewDept', label:'+ Новый отдел' },
        extraHtml:`<div id="inlineNewDeptBox" class="inline-pos-box" hidden>
          <input type="text" id="inlineDeptName" placeholder="${esc(AppI18n.translate('Название отдела'))}" maxlength="120">
          <button type="button" class="btn sm primary" id="btnSaveInlineDept">${esc(AppI18n.translate('Создать'))}</button>
          <button type="button" class="btn sm" id="btnCancelInlineDept">${esc(AppI18n.translate('Отмена'))}</button>
        </div>`,
      },
      {name:'department', label:'Отдел / подразделение'},
      {name:'email', label:'Email (логин)', type:'email', required:true, autocomplete:'off'},
      {name:'managerId', label:'Непосредственный руководитель', type:'select', options:hierarchyOpts(u?.managerId), userPreview:true},
      {name:'directorId', label:'Директор / руководитель отдела', type:'select', options:hierarchyOpts(u?.directorId), userPreview:true},
      ...(isSuperAdmin() ? [
        {
          name:'nextcloudLogin',
          label:'Логин Nextcloud',
          type:'text',
          autocomplete:'off',
          placeholder: u?.email || 'По умолчанию совпадает с Email',
          hint:'Если логин в Nextcloud отличается от email, укажите его здесь.',
        },
        {
          name:'nextcloudPassword',
          label:'Пароль Nextcloud',
          type:'password',
          autocomplete:'new-password',
          hint:'Пароль сохраняется в зашифрованном виде даже при отказе Nextcloud. Оставьте пустым, чтобы не менять.',
        },
      ] : []),
      {name:'access', label:'Права', type:'select', options:roleOpts, hint:'Должность не изменяет права доступа и роль RBAC.'},
      ...(u ? [{name:'active', label:'Доступ', type:'select', options:[{value:'1', label:'Активен'}, {value:'0', label:'Отключён'}]}] : []),
      {name:'gender', label:'Пол', type:'select', options:GENDER_OPTS.map(o => ({ value: o.value, label: AppI18n.translate(o.label) }))},
      {name:'nationality', label:'Гражданство / регион', type:'nationality', onNationalityChange: code => {
        draftNat = code;
        const previewNameEl = $('#userModalPreviewName');
        const typedName = $('#dlgForm [name=name]')?.value?.trim() || u?.name || AppI18n.translate('Новый сотрудник');
        if (previewNameEl) previewNameEl.innerHTML = `<span class="who-name" title="${esc(typedName)}">${esc(typedName)}</span>${flagHtml({ nationality: draftNat }, { size: 14 })}`;
        if (!langManuallyChanged && (!u || !u.preferredLanguage)) {
          const sug = window.SmartTechCountries?.suggestLanguageForNationality(code) || 'en';
          const langSel = $('#dlgForm [name=preferredLanguage]');
          if (langSel) langSel.value = sug;
        }
      }},
      {name:'preferredLanguage', label:'Язык писем', type:'select', full:true, options:WELCOME_LANG_OPTS.map(o => ({ value: o.value, label: AppI18n.translate(o.label) })),
        hint: 'Определяет язык приветственного письма (AM, RU или EN). При смене гражданства подбирается автоматически.'},
      ...(canEditQuota ? [{
        name:'maxStorageMb',
        label:'Квота хранилища (МБ)',
        type:'number',
        min:1,
        step:1,
        full:true,
        placeholder:'По умолчанию',
        hint:'Оставьте пустым для лимита по умолчанию. Быстрый выбор ниже.',
      }] : []),
    ],
    onSave: async d => {
      const nextcloudLogin = isSuperAdmin() ? String(d.nextcloudLogin || '').trim() : '';
      const rawNcPass = isSuperAdmin() ? String(d.nextcloudPassword || '') : '';
      const nextcloudPassword = (!u || ncPasswordDirty) ? rawNcPass : '';
      delete d.nextcloudLogin;
      delete d.nextcloudPassword;
      const rawQuotaMb = canEditQuota ? String(d.maxStorageMb ?? '').trim() : '';
      delete d.maxStorageMb;
      let nextQuotaBytes;
      let shouldSaveQuota = false;
      if (canEditQuota) {
        if (rawQuotaMb !== '') {
          const mbNum = Number(rawQuotaMb);
          if (!Number.isFinite(mbNum) || mbNum < 1 || mbNum > 100000000) {
            throw new Error('Укажите квоту хранилища от 1 МБ');
          }
          nextQuotaBytes = Math.round(mbNum * 1048576);
          if (!u || !loadedQuota || !loadedQuota.hasCustomMaxStorage || Math.round(loadedQuota.maxStorageBytes / 1048576) !== Math.round(mbNum)) {
            shouldSaveQuota = true;
          }
        } else if (u && loadedQuota?.hasCustomMaxStorage && quotaDirty) {
          nextQuotaBytes = null;
          shouldSaveQuota = true;
        }
      }
      if (u && !d.password) delete d.password;
      d.positionId = d.positionId ? Number(d.positionId) : null;
      d.departmentId = d.departmentId ? Number(d.departmentId) : null;
      d.managerId = d.managerId ? Number(d.managerId) : null;
      d.directorId = d.directorId ? Number(d.directorId) : null;
      if (d.access === 'super_admin' || useDefaultPerms) {
        d.permissions = null;
      } else {
        const permObj = {};
        document.querySelectorAll('#permEditor [data-perm-key]').forEach(cb => {
          permObj[cb.dataset.permKey] = Boolean(cb.checked);
        });
        d.permissions = permObj;
      }
      const savedUser = await (u ? api('PUT', `/api/users/${u.id}`, d) : api('POST', '/api/users', d));
      const targetUid = savedUser?.id || u?.id;
      const ncLoginChanged = Boolean(u && loadedNcReady && loadedNcConfigured && ncLoginDirty && nextcloudLogin && nextcloudLogin !== loadedNcLogin);
      if (isSuperAdmin() && (nextcloudPassword || ncLoginChanged) && targetUid) {
        const ncRes = await api('PUT', `/api/admin/integrations/nextcloud/users/${targetUid}`, {
          ...(nextcloudLogin ? { loginName: nextcloudLogin } : {}),
          ...(nextcloudPassword ? { password: nextcloudPassword } : {}),
        });
        if (ncRes && ncRes.connected === false && savedUser && typeof savedUser === 'object') {
          savedUser.__ncWarning = `${AppI18n.translate('Пароль сохранён, но требуется проверка Nextcloud')}: ${AppI18n.translate(ncRes.message || 'Сервер недоступен')}`;
        }
      }
      if (shouldSaveQuota && targetUid) {
        await api('PUT', `/api/admin/storage/quotas/${targetUid}`, { maxStorageBytes: nextQuotaBytes });
      }
      return savedUser;
    },
    extra: `${inviteSectionHtml}${quotaBlockHtml}${permHtml}${u && isSuperAdmin() ? `<div class="sec-block hdr-actions">
      <div class="sub" id="nextcloudPasswordStatus">${esc(AppI18n.translate('Проверка сохранённого пароля Nextcloud…'))}</div>
      <button type="button" class="btn sm" id="btnVerifyUserNextcloud" hidden>${esc(AppI18n.translate('Проверить'))}</button>
    </div>` : ''}${u ? `<div class="sec-block">
      <div class="hdr-actions">
        <button type="button" class="btn sm" id="btnUnlockUser">Разблокировать вход</button>
        ${String(u.accountStatus || 'active') === 'active' ? '<button type="button" class="btn sm" id="btnResetToken">Отправить письмо для сброса пароля</button>' : ''}
        ${isAdmin() ? `<button type="button" class="btn sm danger" id="btnRevokeUserSessions">Завершить все сессии</button>` : ''}
        ${isAdmin() ? `<button type="button" class="btn sm danger" id="btnResetUserMfa">Сбросить 2FA</button>` : ''}
      </div>
      <div id="userAdminOut"></div>
    </div>` : ''}`,
    afterOpen: ({ patchBaseline } = {}) => {
      document.querySelectorAll('#userModalQuickTabs [data-uqt]').forEach(btn => {
        btn.onclick = () => {
          const tab = btn.dataset.uqt;
          $('#dlg').close();
          window.SmartTechDirectory?.openEmployeeCenterModal(u.id, { initialTab: tab });
        };
      });
      $('#userModalGoHr')?.addEventListener('click', () => { $('#dlg').close(); openHrProfile(u.id); });
      const posSel = $('#dlgForm [name=positionId]');
      const deptSel = $('#dlgForm [name=departmentId]');
      const titleInp = $('#dlgForm [name=title]');
      const deptInp = $('#dlgForm [name=department]');
      if (deptSel) {
        if (!Array.isArray(S.departments) || !S.departments.length) {
          api('GET', '/api/departments').then(dRes => {
            const rows = dRes?.departments || [];
            S.departments = rows;
            if (!$('#dlg')?.open || !deptSel.isConnected) return;
            const curVal = deptSel.value || (u?.departmentId ? String(u.departmentId) : '');
            const list = rows.filter(d => d.active || (curVal && String(d.id) === String(curVal)));
            deptSel.innerHTML = `<option value="">${esc(AppI18n.translate('— Не выбран —'))}</option>`
              + list.map(d => `<option value="${esc(String(d.id))}">${esc(d.name)}</option>`).join('');
            if (curVal) deptSel.value = String(curVal);
          }).catch(() => {});
        }
        deptSel.addEventListener('change', () => {
          const picked = (S.departments || []).find(d => String(d.id) === String(deptSel.value));
          if (picked && deptInp) {
            deptInp.value = picked.name;
            if (picked.headUserId && !$('#dlgForm [name=directorId]')?.value) {
              const dirSel = $('#dlgForm [name=directorId]');
              if (dirSel) dirSel.value = String(picked.headUserId);
            }
          }
        });
      }
      if ($('#btnInlineNewDept')) {
        $('#btnInlineNewDept').onclick = () => {
          const box = $('#inlineNewDeptBox');
          if (!box) return;
          box.hidden = !box.hidden;
          if (!box.hidden) $('#inlineDeptName')?.focus();
        };
      }
      if ($('#btnCancelInlineDept')) {
        $('#btnCancelInlineDept').onclick = () => { const box = $('#inlineNewDeptBox'); if (box) box.hidden = true; };
      }
      if ($('#btnSaveInlineDept')) {
        $('#btnSaveInlineDept').onclick = async () => {
          const dName = $('#inlineDeptName')?.value?.trim() || '';
          if (!dName) { toast('Введите название отдела', true); return; }
          try {
            const res = await api('POST', '/api/departments', { name: dName });
            const createdDept = res.department || res;
            const dRes = await api('GET', '/api/departments');
            S.departments = dRes?.departments || [];
            if (deptSel && createdDept?.id) {
              const opt = document.createElement('option');
              opt.value = String(createdDept.id);
              opt.textContent = createdDept.name;
              deptSel.appendChild(opt);
              deptSel.value = String(createdDept.id);
            }
            if (deptInp && createdDept?.name) deptInp.value = createdDept.name;
            $('#inlineDeptName').value = '';
            $('#inlineNewDeptBox').hidden = true;
            toast('Отдел создан');
          } catch (err) { toast(err.message, true); }
        };
      }
      if (posSel) {
        if (!Array.isArray(S.positions) || !S.positions.length) {
          api('GET', '/api/positions').then(posRes => {
            const rows = posRes?.positions || (Array.isArray(posRes) ? posRes : []);
            S.positions = rows;
            if (!$('#dlg')?.open || !posSel.isConnected) return;
            const curVal = posSel.value || (u?.positionId ? String(u.positionId) : '');
            const list = rows.filter(p => p.active || (curVal && String(p.id) === String(curVal)));
            posSel.innerHTML = `<option value="">${esc(AppI18n.translate('— Не выбрана —'))}</option>`
              + list.map(p => `<option value="${esc(String(p.id))}">${esc(p.department ? `${p.name} (${p.department})` : p.name)}</option>`).join('');
            if (curVal) posSel.value = String(curVal);
          }).catch(() => {});
        }
        posSel.addEventListener('change', () => {
          const picked = (S.positions || []).find(p => String(p.id) === String(posSel.value));
          if (picked) {
            if (titleInp) titleInp.value = picked.name;
            if (deptInp && picked.department && !deptInp.value.trim()) deptInp.value = picked.department;
          }
        });
      }
      if ($('#btnInlineNewPos')) {
        $('#btnInlineNewPos').onclick = () => {
          const box = $('#inlineNewPosBox');
          if (!box) return;
          box.hidden = !box.hidden;
          if (!box.hidden) $('#inlinePosName')?.focus();
        };
      }
      if ($('#btnCancelInlinePos')) {
        $('#btnCancelInlinePos').onclick = () => { const box = $('#inlineNewPosBox'); if (box) box.hidden = true; };
      }
      if ($('#btnSaveInlinePos')) {
        $('#btnSaveInlinePos').onclick = async () => {
          const pName = $('#inlinePosName')?.value?.trim() || '';
          const pDept = $('#inlinePosDept')?.value?.trim() || deptInp?.value?.trim() || '';
          if (!pName) { toast('Введите название должности', true); return; }
          try {
            const res = await api('POST', '/api/positions', { name: pName, department: pDept });
            const createdPos = res.position || res;
            const posRes = await api('GET', '/api/positions');
            S.positions = posRes?.positions || (Array.isArray(posRes) ? posRes : []);
            if (posSel && createdPos?.id) {
              const opt = document.createElement('option');
              opt.value = String(createdPos.id);
              opt.textContent = createdPos.department ? `${createdPos.name} (${createdPos.department})` : createdPos.name;
              posSel.appendChild(opt);
              posSel.value = String(createdPos.id);
            }
            if (titleInp && createdPos?.name) titleInp.value = createdPos.name;
            if (deptInp && createdPos?.department && !deptInp.value.trim()) deptInp.value = createdPos.department;
            $('#inlinePosName').value = '';
            $('#inlinePosDept').value = '';
            $('#inlineNewPosBox').hidden = true;
            toast('Должность создана');
          } catch (err) { toast(err.message, true); }
        };
      }
      const genderSel = $('#dlgForm [name=gender]');
      const langSel = $('#dlgForm [name=preferredLanguage]');
      const nameInp = $('#dlgForm [name=name]');
      const paintModalPreview = () => {
        const wrap = $('#userModalPreview');
        if (!wrap) return;
        const nVal = nameInp?.value?.trim() || u?.name || AppI18n.translate('Новый сотрудник');
        const gVal = genderSel?.value || draftGender;
        const prevAv = wrap.querySelector('.avatar');
        if (prevAv) prevAv.outerHTML = avatarHtml({ id: u?.id || 0, name: nVal, avatarVersion: u?.avatarVersion || 0, gender: gVal });
        const prevName = $('#userModalPreviewName');
        if (prevName) prevName.innerHTML = `<span class="who-name" title="${esc(nVal)}">${esc(nVal)}</span>${flagHtml({ nationality: draftNat }, { size: 14 })}`;
      };
      genderSel?.addEventListener('change', () => { draftGender = genderSel.value; paintModalPreview(); });
      nameInp?.addEventListener('input', paintModalPreview);
      langSel?.addEventListener('change', () => { langManuallyChanged = true; });
      if (canEditQuota) {
        const qInput = $('#dlgForm [name=maxStorageMb]');
        const qStatus = $('#userQuotaStatus');
        if (qInput) {
          qInput.addEventListener('input', () => { quotaDirty = true; });
        }
        document.querySelectorAll('#userQuotaPresets [data-user-quota-mb]').forEach(btn => {
          btn.onclick = () => {
            if (!qInput) return;
            qInput.value = btn.dataset.userQuotaMb;
            quotaDirty = true;
          };
        });
        if (u) {
          api('GET', `/api/admin/storage/quotas/${u.id}`).then(q => {
            if (!$('#dlg')?.open || !$('#userQuotaPresets')) return;
            loadedQuota = q;
            const curMb = Math.round((q.maxStorageBytes || 0) / 1048576);
            const defMb = Math.round((q.defaultMaxStorageBytes || q.maxStorageBytes || 0) / 1048576);
            if (qInput && !quotaDirty) {
              const nextVal = q.hasCustomMaxStorage ? String(curMb) : '';
              qInput.value = nextVal;
              patchBaseline?.('maxStorageMb', nextVal);
              qInput.placeholder = `${AppI18n.translate('По умолчанию')} (${defMb} ${AppI18n.translate('МБ')})`;
            }
            if (qStatus) {
              qStatus.textContent = `${AppI18n.translate('Текущий лимит:')} ${curMb} ${AppI18n.translate('МБ')} · ${AppI18n.translate('Использовано:')} ${fmtMb(q.usedBytes || 0)}`;
            }
          }).catch(() => {});
        }
      }
      const roleSel = $('#dlgForm [name=access]');
      const setPermCheckboxes = (map, asDefault = false) => {
        useDefaultPerms = asDefault;
        const isSa = roleSel?.value === 'super_admin';
        document.querySelectorAll('#permEditor [data-perm-key]').forEach(cb => {
          const k = cb.dataset.permKey;
          cb.checked = isSa ? true : Boolean(map[k]);
          cb.disabled = isSa || !canGrantPermKey(k);
        });
        const hint = $('#permModeHint');
        if (hint) {
          hint.textContent = isSa
            ? 'Для Super Admin доступны все разделы системы'
            : useDefaultPerms
              ? 'Режим: стандартные права роли'
              : 'Режим: индивидуальные права администратора';
        }
      };
      if (roleSel) {
        setPermCheckboxes(u?.hasCustomPermissions ? initPerms : (ROLE_DEFAULT_PERMS[roleSel.value] || ROLE_DEFAULT_PERMS.employee), !u?.hasCustomPermissions);
        roleSel.addEventListener('change', () => {
          if (!customPermDirty || roleSel.value === 'super_admin') {
            setPermCheckboxes(ROLE_DEFAULT_PERMS[roleSel.value] || ROLE_DEFAULT_PERMS.employee, true);
          }
        });
      }
      document.querySelectorAll('#permEditor [data-perm-key]').forEach(cb => {
        cb.addEventListener('change', () => {
          customPermDirty = true;
          useDefaultPerms = false;
          const hint = $('#permModeHint');
          if (hint) hint.textContent = 'Режим: индивидуальные права администратора';
        });
      });
      $('#permPresetDefault').onclick = () => {
        customPermDirty = false;
        const role = roleSel?.value || 'employee';
        setPermCheckboxes(ROLE_DEFAULT_PERMS[role] || ROLE_DEFAULT_PERMS.employee, true);
      };
      $('#permPresetRegular').onclick = () => {
        customPermDirty = true;
        setPermCheckboxes({
          dashboard: true, board: true, worklogs: true, files: true,
          projects: false, team: false, projects_manage: false, tasks_manage: false, storage_view: false, security_view: false,
        }, false);
      };
      $('#permPresetTasksOnly').onclick = () => {
        customPermDirty = true;
        setPermCheckboxes({
          dashboard: true, board: true, worklogs: false, files: false,
          projects: false, team: false, projects_manage: false, tasks_manage: false, storage_view: false, security_view: false,
        }, false);
      };
      if (!u) return;
      if (isSuperAdmin()) {
        const ncPassInp = $('#dlgForm [name=nextcloudPassword]');
        const ncLoginInp = $('#dlgForm [name=nextcloudLogin]');
        if (ncPassInp) {
          ncPassInp.value = '';
          ncPassInp.addEventListener('input', () => { ncPasswordDirty = true; });
          ncPassInp.addEventListener('paste', () => { ncPasswordDirty = true; });
        }
        if (ncLoginInp) {
          ncLoginInp.addEventListener('input', () => { ncLoginDirty = true; });
        }
        const paintNcModalStatus = status => {
          const out = $('#nextcloudPasswordStatus');
          const verifyBtn = $('#btnVerifyUserNextcloud');
          const loginInp = $('#dlgForm [name=nextcloudLogin]');
          loadedNcConfigured = Boolean(status?.configured);
          loadedNcLogin = String(status?.loginName || '').trim();
          loadedNcReady = true;
          if (loginInp && status?.loginName && !ncLoginDirty) {
            loginInp.value = status.loginName;
            patchBaseline?.('nextcloudLogin', status.loginName);
          }
          if (verifyBtn) verifyBtn.hidden = !status?.configured;
          if (!out) return;
          if (!status?.configured) {
            out.textContent = AppI18n.translate('Пароль Nextcloud ещё не сохранён');
          } else if (status.connected) {
            out.textContent = AppI18n.translate('Пароль Nextcloud сохранён и подключение активно');
          } else if (status.status === 'needs_reauth') {
            out.textContent = `${AppI18n.translate('Пароль сохранён, но Nextcloud требует вход или App Password')}${status.lastError ? ': ' + AppI18n.translate(status.lastError) : ''}`;
          } else {
            out.textContent = `${AppI18n.translate('Пароль сохранён, но требуется проверка Nextcloud')}${status.lastError ? ': ' + AppI18n.translate(status.lastError) : ''}`;
          }
        };
        api('GET', `/api/admin/integrations/nextcloud/users/${u.id}`).then(paintNcModalStatus).catch(() => {
          const out = $('#nextcloudPasswordStatus');
          if (out) out.textContent = AppI18n.translate('Не удалось проверить сохранённый пароль Nextcloud');
        });
        if ($('#btnVerifyUserNextcloud')) {
          $('#btnVerifyUserNextcloud').onclick = async () => {
            const btn = $('#btnVerifyUserNextcloud');
            btn.disabled = true;
            try {
              const ver = await api('POST', `/api/admin/integrations/nextcloud/users/${u.id}/verify`, {});
              paintNcModalStatus({
                configured: true,
                connected: Boolean(ver.connected),
                status: ver.integration?.status || (ver.connected ? 'connected' : 'error'),
                loginName: ver.integration?.loginName || '',
                lastError: ver.message || '',
              });
              if (ver.connected) toast('Подключение Nextcloud активно');
              else toast(ver.message || 'Требуется вход в Nextcloud и выдача доступа', true);
            } catch (err) { toast(err.message, true); }
            finally { btn.disabled = false; }
          };
        }
      }
      const wireInviteBoxButtons = boxTarget => {
        const updateBox = updatedUser => {
          const sec = $('#userModalInviteBox')?.parentElement;
          if (sec && updatedUser) {
            sec.innerHTML = renderInviteBoxHtml(updatedUser);
            wireInviteBoxButtons(updatedUser);
          }
        };
        $('#btnQuickResendInvite')?.addEventListener('click', async () => {
          const btn = $('#btnQuickResendInvite');
          const out = $('#userModalInviteOut');
          if (!btn || !canResendUserInvite(boxTarget)) return;
          const chosenLang = $('#dlgForm [name=preferredLanguage]')?.value || boxTarget.inviteLang || '';
          btn.disabled = true;
          btn.textContent = `✉ ${AppI18n.translate('Отправка…')}`;
          if (out) out.innerHTML = `<div class="alert-banner alert-warn">${esc(AppI18n.translate('Отправка…'))}</div>`;
          try {
            const res = await api('POST', `/api/users/${boxTarget.id}/resend-invite`, chosenLang ? { language: chosenLang } : {});
            await refresh({ background: true }).catch(() => {});
            const freshUser = user(boxTarget.id) || { ...boxTarget, inviteStatus: 'sent', inviteLang: res.lang, inviteSentAt: res.sentAt, inviteError: '' };
            updateBox(freshUser);
            const newOut = $('#userModalInviteOut');
            if (newOut) {
              newOut.innerHTML = `<div class="alert-banner alert-ok">${esc(AppI18n.translate('Ссылка активации отправлена'))} (${esc(emailDisplayLangCode(res.lang))})</div>`;
            }
          } catch (err) {
            await refresh({ background: true }).catch(() => {});
            const freshUser = user(boxTarget.id) || boxTarget;
            updateBox(freshUser);
            const newOut = $('#userModalInviteOut');
            if (newOut) newOut.innerHTML = `<div class="alert-banner alert-bad">${esc(err.message)}</div>`;
          }
        });
        $('#btnManageInviteEmails')?.addEventListener('click', () => {
          openInviteEmailModal(boxTarget, {
            initialTab: canResendUserInvite(boxTarget) ? 'preview' : 'view',
            onUpdated: updatedUser => updateBox(updatedUser),
          });
        });
        $('#btnQuickViewInvite')?.addEventListener('click', () => {
          openInviteEmailModal(boxTarget, {
            initialTab: 'view',
            onUpdated: updatedUser => updateBox(updatedUser),
          });
        });
      };
      wireInviteBoxButtons(u);
      $('#btnUnlockUser').onclick = async () => {
        try { await api('POST', `/api/users/${u.id}/unlock`); toast('Блокировка снята'); }
        catch (err) { toast(err.message, true); }
      };
      if ($('#btnResetToken')) {
        $('#btnResetToken').onclick = async () => {
          try {
            const r = await api('POST', `/api/users/${u.id}/password-reset`);
            // Сам токен никогда не возвращается сервером — он уходит только на email сотрудника.
            $('#userAdminOut').innerHTML = `<div class="code-box">Письмо со ссылкой для сброса отправлено на ${esc(u.email)}.
              Ссылка действительна до ${esc(fmtDateTime(r.expiresAt))}.</div>`;
          } catch (err) { toast(err.message, true); }
        };
      }
      if ($('#btnResetUserMfa')) {
        $('#btnResetUserMfa').onclick = async () => {
          if (!confirm(AppI18n.translate(`Сбросить 2FA для ${u.name}? Все сессии сотрудника будут завершены, при следующем входе 2FA придётся настроить заново.`))) return;
          try { await api('POST', `/api/users/${u.id}/mfa-reset`); toast('2FA сброшена, сессии завершены'); }
          catch (err) { toast(err.message, true); }
        };
      }
      if ($('#btnRevokeUserSessions')) {
        $('#btnRevokeUserSessions').onclick = async () => {
          try { const r = await api('POST', `/api/users/${u.id}/revoke-sessions`); toast(`Отозвано сессий: ${r.revokedCount}`); }
          catch (err) { toast(err.message, true); }
        };
      }
    },
  });
}

async function openHrProfile(userId) {
  try {
    const prof = await api('GET', `/api/employees/${userId}`);
    const hrUser = user(userId) || { id: userId, name: prof.name, gender: prof.gender, nationality: prof.nationality, avatarVersion: 0 };
    const PII_FIELDS = ['phone', 'address', 'nationalId', 'emergencyContact', 'salary', 'hrNotes'];
    const brokenPii = new Set(PII_FIELDS.filter(k => prof[k] === '[DECRYPT_ERROR]'));
    const cleanValues = { ...prof };
    for (const k of brokenPii) cleanValues[k] = '';
    const brokenPh = k => (brokenPii.has(k) ? tr('Не удалось расшифровать — введите новое значение или оставьте пустым') : '');
    openForm({
      title: `HR-профиль: ${prof.name}`,
      headerHtml: `<div class="user-preview-head">${avatarHtml(hrUser)}<div class="user-preview-meta"><b>${esc(prof.name)} ${flagHtml(hrUser, { size: 14 })}</b><span class="sub">${esc(prof.email || '')}</span></div></div>`,
      values: cleanValues,
      fields: [
        {name:'department', label:'Отдел'},
        {name:'hireDate', label:'Дата найма', type:'date'},
        {name:'employmentStatus', label:'Статус', type:'select', options:opts(EMP_STATUS)},
        {name:'phone', label:'Телефон (зашифр.)', placeholder: brokenPh('phone')},
        {name:'address', label:'Адрес (зашифр.)', full:true, placeholder: brokenPh('address')},
        {name:'nationalId', label:'Паспорт / ID (зашифр.)', placeholder: brokenPh('nationalId')},
        {name:'emergencyContact', label:'Экстренный контакт (зашифр.)', placeholder: brokenPh('emergencyContact')},
        {name:'salary', label:'Оклад (зашифр.)', placeholder: brokenPh('salary')},
        {name:'hrNotes', label:'HR-заметки (зашифр.)', type:'textarea', full:true, hint: brokenPh('hrNotes')},
      ],
      onSave: d => {
        const payload = { ...d };
        for (const k of brokenPii) {
          if (!String(payload[k] ?? '').trim()) delete payload[k];
        }
        return api('PUT', `/api/employees/${userId}`, payload);
      },
      extra: `<div class="sec-block"><h3>Документы сотрудника (зашифрованы)</h3><div id="empDocs">Загрузка…</div>
        <div class="hdr-actions mt-12">
          <input type="file" id="hrDocFile">
          <button type="button" class="btn sm" id="hrDocUpload">Загрузить HR-документ</button>
          <button type="button" class="btn sm gdrive-btn" id="hrDocGoogleDriveBtn">Прикрепить из Google Drive</button>
        </div></div>`,
      afterOpen: ({ patchBaseline } = {}) => {
        const loadDocs = async () => {
          const [list, gdRes] = await Promise.all([
            api('GET', `/api/documents?ownerUserId=${userId}`),
            api('GET', `/api/integrations/google/attachments?targetType=document&ownerUserId=${userId}`).catch(() => ({ attachments: [] })),
          ]);
          const gdList = gdRes?.attachments || [];
          const docRows = (list || []).map(d => `<div class="comment"><div class="h"><b>${esc(d.originalName)}</b>
            <span class="sub">${badge(d.scope)} ${Math.round(d.sizeBytes / 1024)} КБ</span>
            <button type="button" class="link" data-dl-doc="${d.id}">скачать</button></div></div>`).join('');
          const gdRows = window.SmartTechIntegrations
            ? window.SmartTechIntegrations.renderGoogleAttachmentRows(gdList, {
                canDeleteFn: att => att.attachedBy === S.me?.id || isAdmin() || S.me?.access === 'hr',
              })
            : '';
          $('#empDocs').innerHTML = (docRows || gdRows) ? `${docRows}${gdRows}` : '<div class="sub">Документов нет</div>';
          document.querySelectorAll('[data-dl-doc]').forEach(b => b.onclick = () => downloadDocument(Number(b.dataset.dlDoc)));
          window.SmartTechIntegrations?.bindGoogleAttachmentRows($('#empDocs'), gdList, { onDeleted: loadDocs });
        };
        loadDocs().catch(e => { $('#empDocs').textContent = e.message; });
        $('#hrDocUpload').onclick = async () => {
          const file = $('#hrDocFile').files?.[0];
          if (!file) return toast('Выберите файл', true);
          const fd = new FormData();
          fd.append('scope', 'employee_hr');
          fd.append('ownerUserId', String(userId));
          fd.append('file', file);
          try { await api('POST', '/api/documents', fd); $('#hrDocFile').value = ''; await loadDocs(); toast('Документ зашифрован и загружен'); }
          catch (err) { toast(err.message, true); }
        };
        const hrGdBtn = $('#hrDocGoogleDriveBtn');
        if (hrGdBtn && window.SmartTechIntegrations) {
          hrGdBtn.onclick = () => window.SmartTechIntegrations.attachFromGoogleDrive({
            targetType: 'document',
            docScope: 'employee_hr',
            ownerUserId: userId,
            returnView: view,
            onAttached: loadDocs,
          });
        }
      },
    });
  } catch (err) { toast(err.message, true); }
}


async function downloadDocument(docId) {
  try {
    const token = csrfToken || readCookie('csrf_token');
    const res = await fetch(`/api/documents/${docId}/download`, {
      credentials: 'same-origin',
      headers: token ? {'X-CSRF-Token': token} : {},
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || 'Ошибка скачивания'); }
    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    const m = /filename="([^"]+)"/.exec(cd);
    const a = document.createElement('a');
    const objUrl = URL.createObjectURL(blob);
    a.href = objUrl;
    a.download = m ? m[1] : `document-${docId}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
  } catch (err) { toast(err.message, true); }
}

async function downloadEncryptedBackup() {
  try {
    const token = csrfToken || readCookie('csrf_token');
    const res = await fetch('/api/admin/backup', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {'X-Requested-With':'fetch', ...(token ? {'X-CSRF-Token': token} : {})},
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || 'Ошибка резервного копирования'); }
    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    const m = /filename="([^"]+)"/.exec(cd);
    const a = document.createElement('a');
    const objUrl = URL.createObjectURL(blob);
    a.href = objUrl;
    a.download = m ? m[1] : 'smarttech-backup.db.gz.enc';
    a.click();
    setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
    toast('Зашифрованная резервная копия скачана');
  } catch (err) { toast(err.message, true); }
}

function changePassword(forced = false) {
  openForm({
    title: forced ? 'Требуется смена временного пароля' : 'Смена пароля',
    fields: [
      {name:'current', label:'Текущий пароль', type:'password', required:true, full:true, autocomplete:'current-password'},
      {name:'next', label:'Новый пароль', type:'password', required:true, full:true, autocomplete:'new-password',
        hint:'Минимум 10 символов и 3 категории (заглавные, строчные, цифры, спецсимволы)'},
      {name:'repeat', label:'Повторите новый пароль', type:'password', required:true, full:true, autocomplete:'new-password'},
    ],
    onSave: async d => {
      if (d.next !== d.repeat) throw new Error('Новые пароли не совпадают');
      await api('PUT', '/api/me/password', {current: d.current, next: d.next});
      S.me.mustChangePassword = false;
    },
  });
}

/* ---------- Личные настройки (v1.5.0) ---------- */
// Everything here changes only the signed-in account (PUT /api/me/...): no role, permission or HR field is editable.
const PREF_DEFAULTS = {
  theme: 'system', accent: 'blue', language: 'ru', density: 'comfortable', contentWidth: 'full', startView: 'dashboard',
  dashboard: {stats: true, projects: true, deadlines: true, team: true, mineOnly: false},
  workspace: {boardAssignee: 'all', projectsStatus: '', worklogHours: 1},
};
const prefs = () => S.me?.preferences || PREF_DEFAULTS;
const PRIVILEGED_MFA_ROLES = ['super_admin', 'admin'];

function applyPreferences(p) {
  if (!p) return;
  if (AppI18n.themeChoice !== p.theme) AppI18n.setTheme(p.theme);
  AppI18n.setLayout('accent', p.accent);
  AppI18n.setLayout('density', p.density);
  AppI18n.setLayout('width', p.contentWidth);
  if (AppI18n.language !== p.language) { AppI18n.setLanguage(p.language); syncSidebarTooltips(); labelMobileTables(); renderMandatoryNotificationBanner(); }
}

/** Called by refresh(): applies the account's settings; workspace defaults and the start page once per sign-in. */
async function syncPreferencesOnLoad(prevPrefs, seqAtStart) {
  if (!S.me || S.setupMode || !S.me.preferences) return;
  // A setting changed while this refresh was in flight must not be reverted by the older server copy.
  if (seqAtStart !== prefsWriteSeq && prevPrefs) S.me.preferences = prevPrefs;
  if (!S.me.preferencesStored && !prefsSessionApplied) {
    // First sign-in after the update: keep what this device already uses and store it for the account.
    const root = document.documentElement.dataset;
    try {
      const r = await api('PUT', '/api/me/preferences', {
        theme: AppI18n.themeChoice, language: AppI18n.language,
        accent: root.accent || 'blue', density: root.density || 'comfortable', contentWidth: root.width || 'full',
      });
      S.me.preferences = r.preferences;
      S.me.preferencesStored = true;
    } catch { /* keep defaults */ }
  }
  applyPreferences(S.me.preferences);
  if (window.SmartTechWorkspace?.applyWorkspacePrefs) {
    window.SmartTechWorkspace.applyWorkspacePrefs(S.me.workspaceConfig, S.me.backgroundVersion);
  }
  if (!prefsSessionApplied) {
    prefsSessionApplied = true;
    const w = S.me.preferences.workspace;
    boardFilter.assignee = w.boardAssignee === 'me' ? String(S.me.id) : '';
    projFilter.status = w.projectsStatus || '';
    if (location.hash.startsWith('#mail-app-auth')) {
      view = location.hash.slice(1);
      startViewPending = false;
    } else if (startViewPending) {
      if (IS_MAIL_PWA && canOpenView('mail')) view = 'mail';
      else if (canOpenView(S.me.preferences.startView)) view = S.me.preferences.startView;
    }
    // Launch interactive onboarding wizard on first login (never interferes with password change / mandatory 2FA).
    if (
      !IS_MAIL_PWA
      && window.SmartTechOnboarding?.openWizard
      && S.me.onboardingEnabled !== false
      && S.me.onboarding?.status === 'not_started'
      && !S.me.mustChangePassword
      && !S.me.mfaSetupRequired
      && !location.hash.slice(1)
    ) {
      setTimeout(() => {
        if (!S.me || S.setupMode) return;
        window.SmartTechOnboarding.openWizard({
          S, api, toast, canOpenView,
          applyAllPrefs: (np, nws, bgv) => {
            applyPreferences(np);
            window.SmartTechWorkspace?.applyWorkspacePrefs(nws, bgv);
            syncNavigation();
            if (view === 'dashboard') renderDashboard();
          },
          onFinish: () => {
            syncNavigation();
            go(canOpenView(S.me.preferences?.startView) ? S.me.preferences.startView : navigationFallback());
          },
        });
      }, 350);
    }
  }
  startViewPending = false;
}

async function savePrefs(patch) {
  prefsWriteSeq++;
  const before = prefs();
  const optimistic = {...before, ...patch, dashboard: {...before.dashboard, ...(patch.dashboard || {})}, workspace: {...before.workspace, ...(patch.workspace || {})}};
  applyPreferences(optimistic);
  if (S.me) S.me.preferences = optimistic;
  try {
    const r = await api('PUT', '/api/me/preferences', patch);
    if (S.me) { S.me.preferences = r.preferences; S.me.preferencesStored = true; }
    applyPreferences(r.preferences);
    return r.preferences;
  } catch (err) {
    if (S.me) S.me.preferences = before;
    applyPreferences(before);
    throw err;
  }
}

/* Profile photo or gender-based local SVG avatar. Photos are served same-origin (CSP img-src 'self'). */
function avatarHtml(u, extraCls = '') {
  const gender = u?.gender || 'unspecified';
  const defSrc = window.SmartTechCountries?.defaultAvatarUrl ? window.SmartTechCountries.defaultAvatarUrl(gender) : '/avatar-neutral.svg';
  if (!u) return `<span class="avatar has-default-svg ${extraCls}"><img class="avatar-svg" src="${defSrc}" alt="" loading="lazy" decoding="async"></span>`;
  const v = Number(u.avatarVersion || 0);
  return v
    ? `<span class="avatar has-photo ${extraCls}" data-gender="${esc(gender)}" data-initials="${esc(initials(u.name))}"><img src="/api/v1/users/${Number(u.id)}/avatar?v=${v}" alt="" loading="lazy" decoding="async"></span>`
    : `<span class="avatar has-default-svg ${extraCls}" data-gender="${esc(gender)}"><img class="avatar-svg" src="${defSrc}" alt="" loading="lazy" decoding="async"></span>`;
}
document.addEventListener('error', e => {
  const img = e.target;
  const box = img instanceof HTMLImageElement ? img.parentElement : null;
  if (!box?.classList.contains('has-photo')) return;
  box.classList.remove('has-photo');
  box.classList.add('has-default-svg');
  const gender = box.dataset.gender || 'unspecified';
  img.className = 'avatar-svg';
  img.src = window.SmartTechCountries?.defaultAvatarUrl ? window.SmartTechCountries.defaultAvatarUrl(gender) : '/avatar-neutral.svg';
}, true);

function setMyAvatarVersion(v) {
  if (!S.me) return;
  S.me.avatarVersion = v;
  const u = S.users.find(x => x.id === S.me.id);
  if (u) u.avatarVersion = v;
  renderMe();
  renderMobileNavigation();
}
function renderMe() {
  if (!S.me) return;
  window.SmartTechProof?.configure(S.me.workspaceConfig?.proofLevel || 'medium');
  window.SmartTechWorkspace?.snow?.useAccount(S.me.id);
  $('#me').innerHTML = `<span class="me-row">${avatarHtml(S.me)}<span><span class="who" title="${esc(S.me.name)}"><span class="who-name" title="${esc(S.me.name)}">${esc(S.me.name)}</span>${flagHtml(S.me, { size: 12 })}</span><small>${esc(ACCESS[S.me.access] || S.me.access)}</small></span></span>`;
  const topWrap = $('#topProfileAvatarWrap');
  if (topWrap) {
    topWrap.innerHTML = avatarHtml(S.me);
  }
  syncTopProfileButtonUi();
  if (topProfilePopoverOpen) renderTopProfilePopover();
  renderMandatoryNotificationBanner();
  syncSidebarTooltips();
  updateMailStatusIndicators();
}

/** Square 256×256 JPEG from the chosen picture (centre crop); never uploads the original file. */
async function prepareAvatar(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('Выберите изображение PNG, JPEG или WebP');
  if (file.size > 15 * 1024 * 1024) throw new Error('Файл слишком большой: максимум 15 МБ');
  let src;
  try { src = await createImageBitmap(file); } catch {
    src = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => { const img = new Image(); img.onload = () => resolve(img); img.onerror = () => reject(new Error('Не удалось прочитать изображение')); img.src = reader.result; };
      reader.onerror = () => reject(new Error('Не удалось прочитать изображение'));
      reader.readAsDataURL(file);
    });
  }
  const w = src.width, h = src.height, side = Math.min(w, h);
  if (!side) throw new Error('Не удалось прочитать изображение');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 256;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 256, 256);
  ctx.drawImage(src, (w - side) / 2, (h - side) / 2, side, side, 0, 0, 256, 256);
  src.close?.();
  for (const q of [0.86, 0.72, 0.6]) {
    const url = canvas.toDataURL('image/jpeg', q);
    if (url.length * 0.75 < 240 * 1024) return url;
  }
  throw new Error('Не удалось уменьшить изображение');
}

const SETTINGS_SECTIONS = [
  ['profile', 'Профиль', '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>'],
  ['security', 'Безопасность и 2FA', '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>'],
  ['appearance', 'Оформление', '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'],
  ['proofreading', 'Проверка текста', '<path d="m3 15 5-12 5 12M5 11h6m1 7 3 3 6-7M17 5h4m-4 4h4"/>'],
  ['interface', 'Язык и макет', '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/>'],
  ['dashboard', 'Обзор', '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>'],
  ['notifications', 'Уведомления', '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>'],
  ['workspace', 'Рабочее пространство', '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>'],
  ['integrations', 'Интеграции', '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'],
];
const tr = text => esc(AppI18n.translate(text));
const setRow = (label, hint, control) => `<div class="set-row"><div class="set-label"><b>${tr(label)}</b>${hint ? `<span>${tr(hint)}</span>` : ''}</div>${control}</div>`;
const segControl = (pref, options, current) => `<div class="seg" role="group">${options.map(([v, label]) =>
  `<button type="button" data-pref="${esc(pref)}" data-value="${esc(v)}" aria-pressed="${String(String(current) === String(v))}">${tr(label)}</button>`).join('')}</div>`;
const switchControl = (pref, checked, label) => `<label class="switch"><input type="checkbox" data-pref="${esc(pref)}" ${checked ? 'checked' : ''} aria-label="${tr(label)}"><span></span></label>`;
const selectControl = (pref, options, current, label) => `<select data-pref="${esc(pref)}" aria-label="${tr(label)}">${options.map(([v, l]) =>
  `<option value="${esc(v)}" ${String(current) === String(v) ? 'selected' : ''}>${tr(l)}</option>`).join('')}</select>`;
const VIEW_LABELS = {dashboard: 'Обзор', mine: 'Мои задачи', board: 'Доска задач', projects: 'Проекты', worklogs: 'Учёт времени', files: 'Файлы', mail: 'Почта'};

async function renderSettings(section) {
  const sec = SETTINGS_SECTIONS.some(([k]) => k === section) ? section : 'profile';
  setHeader('Настройки');
  const isCurrent = beginPageLoad(view);
  const nav = `<nav class="settings-nav" aria-label="${tr('Настройки')}">${SETTINGS_SECTIONS.map(([k, label, icon]) =>
    `<button type="button" data-act="nav" data-view="settings/${k}" ${k === sec ? 'aria-current="page"' : ''}>${dockSvg(icon)}<span>${tr(label)}</span></button>`).join('')}</nav>`;
  const shell = body => {
    $('#view').innerHTML = `<div class="settings-layout">${nav}<div class="settings-section" id="settingsSection">${body}</div></div>`;
    const activeTab = $('#view .settings-nav button[aria-current="page"]');
    if (activeTab?.scrollIntoView) activeTab.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  };
  const p = prefs();
  try {
    if (sec === 'profile') {
      shell(`<div class="panel empty" aria-busy="true">${tr('Загрузка…')}</div>`);
      const prof = await api('GET', '/api/employees/me');
      if (!isCurrent()) return;
      S.me.gender = prof.gender || S.me.gender || 'unspecified';
      S.me.nationality = prof.nationality ?? S.me.nationality ?? '';
      S.me.preferredLanguage = prof.preferredLanguage ?? S.me.preferredLanguage ?? '';
      const hasPhoto = Number(S.me.avatarVersion || 0) > 0;
      const splitFullName = full => {
        const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
        return { firstName: parts[0] || '', lastName: parts.slice(1).join(' ') };
      };
      const { firstName, lastName } = splitFullName(prof.name || S.me.name);
      shell(`
        <section class="panel"><h2>${tr('Профиль')}</h2>
          <div class="profile-head">
            ${avatarHtml(S.me, 'xl')}
            <div class="who-main"><b class="who" title="${esc(S.me.name)}"><span class="who-name" title="${esc(S.me.name)}">${esc(S.me.name)}</span>${flagHtml(S.me, { size: 15 })}</b><span class="sub">${esc(ACCESS[S.me.access] || S.me.access)}${prof.title ? ' · ' + esc(prof.title) : ''}</span></div>
            <div class="hdr-actions">
              <label class="btn sm primary" for="avatarFile">${tr(hasPhoto ? 'Заменить фото' : 'Загрузить фото')}</label>
              <input type="file" id="avatarFile" accept="image/png,image/jpeg,image/webp" hidden>
              ${hasPhoto ? `<button type="button" class="btn sm danger-ghost" id="btnAvatarRemove">${tr('Удалить фото')}</button>` : ''}
            </div>
          </div>
          <p class="sub mt-12">${tr('PNG, JPEG или WebP. Фото обрезается до квадрата и уменьшается до 256×256.')}</p>
          <div class="ro-grid">
            <div><span>${tr('Эл. почта')}</span>${esc(prof.email || '—')}</div>
            <div><span>${tr('Должность')}</span>${esc(prof.title || '—')}</div>
            <div><span>${tr('Роль')}</span>${esc(ACCESS[S.me.access] || S.me.access)}</div>
          </div>
          <p class="sub mt-12">${tr('Должность, роль и права доступа меняет администратор или HR.')}</p>
        </section>
        <section class="panel"><h2>${tr('Личные данные')}</h2>
          <form id="profForm" class="profile-fields" novalidate>
            <label>${tr('Имя')}<input name="firstName" maxlength="60" autocomplete="given-name" value="${esc(firstName)}" required></label>
            <label>${tr('Фамилия')}<input name="lastName" maxlength="60" autocomplete="family-name" value="${esc(lastName)}"></label>
            <label>${tr('Пол')}
              <select name="gender" id="profGenderSel">
                ${GENDER_OPTS.map(o => `<option value="${esc(o.value)}" ${(prof.gender || 'unspecified') === o.value ? 'selected' : ''}>${tr(o.label)}</option>`).join('')}
              </select>
            </label>
            <div class="field">
              <div class="field-label">${tr('Гражданство / регион')}</div>
              <div id="profNatPickerHost"></div>
            </div>
            <label>${tr('Язык писем')}
              <select name="preferredLanguage" id="profLangSel">
                ${WELCOME_LANG_OPTS.map(o => `<option value="${esc(o.value)}" ${(prof.preferredLanguage || '') === o.value ? 'selected' : ''}>${tr(o.label)}</option>`).join('')}
              </select>
            </label>
            <label>${tr('Личный телефон')}<input name="phone" maxlength="60" autocomplete="tel" inputmode="tel" value="${esc(prof.phone === '[DECRYPT_ERROR]' ? '' : (prof.phone || ''))}"${prof.phone === '[DECRYPT_ERROR]' ? ` placeholder="${esc(tr('Не удалось расшифровать — оставьте пустым для сохранения'))}"` : ''}></label>
            <label>${tr('Экстренный контакт')}<input name="emergencyContact" maxlength="200" value="${esc(prof.emergencyContact === '[DECRYPT_ERROR]' ? '' : (prof.emergencyContact || ''))}"${prof.emergencyContact === '[DECRYPT_ERROR]' ? ` placeholder="${esc(tr('Не удалось расшифровать — оставьте пустым для сохранения'))}"` : ''}></label>
            <label class="full">${tr('Адрес проживания')}<input name="address" maxlength="300" autocomplete="street-address" value="${esc(prof.address === '[DECRYPT_ERROR]' ? '' : (prof.address || ''))}"${prof.address === '[DECRYPT_ERROR]' ? ` placeholder="${esc(tr('Не удалось расшифровать — оставьте пустым для сохранения'))}"` : ''}></label>
            <div class="full actions"><span class="settings-saved left" id="profSaved"></span><button type="submit" class="btn primary">${tr('Сохранить')}</button></div>
          </form>
        </section>`);
      let liveGender = prof.gender || 'unspecified';
      let liveNat = prof.nationality || '';
      const paintProfileHead = () => {
        const headAv = document.querySelector('.profile-head .avatar');
        if (headAv) {
          headAv.outerHTML = avatarHtml({ ...S.me, gender: liveGender }, 'xl');
        }
        const headName = document.querySelector('.profile-head .who-main b');
        if (headName) {
          headName.innerHTML = `<span class="who-name" title="${esc(S.me.name)}">${esc(S.me.name)}</span>${flagHtml({ nationality: liveNat }, { size: 15 })}`;
          headName.setAttribute('title', S.me.name);
        }
      };
      $('#profGenderSel')?.addEventListener('change', e => {
        liveGender = e.target.value;
        paintProfileHead();
      });
      let profLangManual = Boolean(prof.preferredLanguage);
      $('#profLangSel')?.addEventListener('change', () => { profLangManual = true; });
      window.SmartTechCountries?.mountNationalityPicker($('#profNatPickerHost'), {
        name: 'nationality',
        value: prof.nationality || '',
        onChange: code => {
          liveNat = code;
          paintProfileHead();
          if (!profLangManual) {
            const sug = window.SmartTechCountries?.suggestLanguageForNationality(code) || 'en';
            const sel = $('#profLangSel');
            if (sel && !prof.preferredLanguage) sel.value = sug;
          }
        },
      });
      $('#avatarFile').onchange = async e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        try {
          const image = await prepareAvatar(file);
          const r = await api('PUT', '/api/me/avatar', {image});
          setMyAvatarVersion(r.avatarVersion);
          toast('Фото профиля обновлено');
          renderSettings('profile');
        } catch (err) { toast(err.message, true); }
      };
      if ($('#btnAvatarRemove')) $('#btnAvatarRemove').onclick = async () => {
        if (!confirm(AppI18n.translate('Удалить фото профиля?'))) return;
        try { await api('DELETE', '/api/me/avatar'); setMyAvatarVersion(0); toast('Фото профиля удалено'); renderSettings('profile'); }
        catch (err) { toast(err.message, true); }
      };
      $('#profForm').onsubmit = async e => {
        e.preventDefault();
        const f = e.target, btn = f.querySelector('button[type=submit]');
        btn.disabled = true;
        try {
          const profPayload = {
            firstName: f.firstName.value.trim(),
            lastName: f.lastName.value.trim(),
            gender: f.gender?.value || 'unspecified',
            nationality: f.nationality?.value || '',
            preferredLanguage: f.preferredLanguage?.value || '',
          };
          if (prof.phone !== '[DECRYPT_ERROR]' || f.phone.value.trim()) profPayload.phone = f.phone.value;
          if (prof.emergencyContact !== '[DECRYPT_ERROR]' || f.emergencyContact.value.trim()) profPayload.emergencyContact = f.emergencyContact.value;
          if (prof.address !== '[DECRYPT_ERROR]' || f.address.value.trim()) profPayload.address = f.address.value;
          const savedProf = await api('PUT', '/api/employees/me', profPayload);
          if (savedProf) {
            if (savedProf.name) S.me.name = savedProf.name;
            S.me.gender = savedProf.gender || 'unspecified';
            S.me.nationality = savedProf.nationality || '';
            S.me.preferredLanguage = savedProf.preferredLanguage || '';
            liveGender = S.me.gender;
            liveNat = S.me.nationality;
            const u = S.users.find(x => x.id === S.me.id);
            if (u) {
              if (savedProf.name) u.name = savedProf.name;
              u.gender = S.me.gender;
              u.nationality = S.me.nationality;
              u.preferredLanguage = S.me.preferredLanguage;
            }
            paintProfileHead();
            const parts = splitFullName(S.me.name);
            f.firstName.value = parts.firstName;
            f.lastName.value = parts.lastName;
            renderMe();
            renderMobileNavigation();
          }
          $('#profSaved').textContent = AppI18n.translate('Сохранено');
          toast('Профиль сохранён');
        } catch (err) { toast(err.message, true); }
        finally { btn.disabled = false; }
      };
      return;
    }

    if (sec === 'security') {
      shell(`<div class="panel empty" aria-busy="true">${tr('Загрузка…')}</div>`);
      const sessions = await api('GET', '/api/auth/sessions');
      if (!isCurrent()) return;
      const mandatory = PRIVILEGED_MFA_ROLES.includes(S.me.access);
      shell(`
        <section class="panel"><h2>${tr('Пароль')}</h2>
          ${setRow('Пароль для входа', 'Минимум 10 символов и 3 категории (заглавные, строчные, цифры, спецсимволы)', `<button type="button" class="btn sm" id="btnSetPassword">${tr('Сменить пароль')}</button>`)}
        </section>
        <section class="panel"><h2>${tr('Двухфакторная аутентификация (2FA / TOTP)')} ${S.me.mfaEnabled ? badge('Включена', 'b-ok') : badge('Выключена', 'b-mute')}</h2>
          <p class="hint">${tr(mandatory
            ? 'Для вашей роли 2FA обязательна. Её можно заменить на новое устройство, но не отключить.'
            : 'Необязательно, но рекомендуется: при входе понадобится код из приложения-аутентификатора (Google Authenticator, Microsoft Authenticator и др.).')}</p>
          <div class="hdr-actions">
            ${S.me.mfaEnabled
              ? `<button type="button" class="btn sm" id="btnMfaReplace">${tr('Заменить устройство 2FA')}</button>
                 ${mandatory ? '' : `<button type="button" class="btn sm danger" id="btnMfaDisable">${tr('Отключить 2FA')}</button>`}`
              : `<button type="button" class="btn sm primary" id="btnMfaSetup">${tr('Включить 2FA')}</button>`}
          </div>
          <div id="mfaBox"></div>
        </section>
        <section class="panel"><h2>${tr('Активные сессии')} (${sessions.length})</h2>
          <div id="sessList">${sessions.map(s => `<div class="comment"><div class="h">
            <b>${esc(String(s.clientType || '').toUpperCase())}${s.current ? ' ' + tr('(текущая)') : ''}</b>
            <span class="sub">${esc(s.ipAddress)} · ${esc(fmtDateTime(new Date(s.lastUsedAt).toISOString()))}</span>
            ${s.current ? '' : `<button type="button" class="link" data-revoke-sess="${esc(s.id)}">${tr('завершить')}</button>`}
          </div></div>`).join('')}</div>
          <button type="button" class="btn sm danger mt-12" id="btnLogoutAll">${tr('Выйти со всех устройств')}</button>
        </section>`);
      $('#btnSetPassword').onclick = () => changePassword();
      if ($('#btnMfaSetup')) $('#btnMfaSetup').onclick = () => renderMfaSetup($('#mfaBox'));
      if ($('#btnMfaReplace')) $('#btnMfaReplace').onclick = () => renderMfaSetup($('#mfaBox'), {replacing: true});
      if ($('#btnMfaDisable')) $('#btnMfaDisable').onclick = () => {
        $('#mfaBox').innerHTML = `<div class="hdr-actions mt-12">
          <input type="password" id="mfaDisPw" placeholder="${tr('Текущий пароль')}" autocomplete="current-password">
          <input id="mfaDisCode" placeholder="${tr('Код 2FA')}" inputmode="numeric" autocomplete="one-time-code">
          <button type="button" class="btn sm danger" id="btnMfaDisGo">${tr('Подтвердить отключение')}</button></div>`;
        $('#btnMfaDisGo').onclick = async () => {
          try {
            await api('POST', '/api/auth/mfa/disable', {currentPassword: $('#mfaDisPw').value, code: $('#mfaDisCode').value.trim()});
            S.me.mfaEnabled = false;
            toast('2FA отключена');
            renderSettings('security');
          } catch (err) { toast(err.message, true); }
        };
      };
      document.querySelectorAll('[data-revoke-sess]').forEach(btn => btn.onclick = async () => {
        try { await api('DELETE', `/api/auth/sessions/${encodeURIComponent(btn.dataset.revokeSess)}`); btn.closest('.comment').remove(); toast('Сессия завершена'); }
        catch (err) { toast(err.message, true); }
      });
      $('#btnLogoutAll').onclick = async () => {
        if (!confirm(AppI18n.translate('Выйти со всех устройств, включая это?'))) return;
        try { await api('POST', '/api/auth/logout-all'); showLogin(); }
        catch (err) { toast(err.message, true); }
      };
      return;
    }

    if (sec === 'appearance') {
      const accents = [['blue', 'Синий'], ['violet', 'Фиолетовый'], ['green', 'Зелёный'], ['teal', 'Бирюзовый'], ['orange', 'Оранжевый'], ['rose', 'Малиновый']];
      shell(`<section class="panel"><h2>${tr('Оформление')}</h2>
        ${setRow('Тема', 'Как в системе — следует светлому или тёмному режиму устройства', segControl('theme', [['light', 'Светлая'], ['dark', 'Тёмная'], ['system', 'Как в системе']], p.theme))}
        ${setRow('Акцентный цвет', 'Кнопки, ссылки и выделение в рабочем пространстве', `<div class="swatches" role="group">${accents.map(([k, label]) =>
          `<button type="button" class="swatch" data-pref="accent" data-value="${k}" aria-pressed="${String(p.accent === k)}" title="${tr(label)}" aria-label="${tr(label)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg></button>`).join('')}</div>`)}
        ${setRow('Плотность', 'Компактная показывает больше строк на экране', segControl('density', [['comfortable', 'Обычная'], ['compact', 'Компактная']], p.density))}
        ${setRow('Зимний режим', 'Лёгкий снег в рабочем пространстве на этом устройстве', `<label class="switch"><input id="snowPreference" type="checkbox" data-no-draft aria-label="${tr('Зимний режим')}" ${window.SmartTechWorkspace?.snow?.enabled ? 'checked' : ''}><span></span></label>`)}
        </section><div id="wsBgStudioHost"></div>`);
      $('#snowPreference').onchange = event => window.SmartTechWorkspace.snow.set(event.target.checked);
      bindSettingsControls(sec);
      if (window.SmartTechWorkspace?.renderBackgroundStudio && $('#wsBgStudioHost')) {
        await window.SmartTechWorkspace.renderBackgroundStudio($('#wsBgStudioHost'), {
          S, api, toast,
          applyAllPrefs: (np, nws, bgv) => {
            if (np) applyPreferences(np);
            window.SmartTechWorkspace.applyWorkspacePrefs(nws, bgv);
          },
        });
      }
      return;
    } else if (sec === 'proofreading') {
      const modes = [
        ['off', 'Отключено', 'Не проверять текст при вводе.'],
        ['medium', 'Средний', 'Наведите курсор на подчёркнутое слово или коснитесь его и выберите замену.'],
        ['high', 'Высокий', 'Исправлять явные ошибки автоматически. В спорных случаях показывать варианты.'],
      ];
      let level = S.me.workspaceConfig?.proofLevel || 'medium';
      shell(`<section class="panel proof-settings">
        <h2>${tr('Проверка текста')}</h2>
        <p class="sub">${tr('Проверка на устройстве для армянского, русского и английского языков.')}</p>
        <fieldset id="proofLevels" aria-label="${tr('Проверка текста')}">
          ${modes.map(([id, label, help]) => `<label><input type="radio" name="proofLevel" value="${id}" ${id === level ? 'checked' : ''}>
            <span><b>${tr(label)}</b><span class="sub">${tr(help)}</span></span></label>`).join('')}
        </fieldset>
        <label for="proofSample">${tr('Попробуйте здесь')}</label>
        <textarea id="proofSample" rows="4" data-no-draft maxlength="2000" placeholder="${tr('Например, «привте,мир»')}"></textarea>
        <p class="sub">${tr('Этот текст не сохраняется. Alt + ↓ открывает подсказку, Ctrl + Z отменяет исправление.')}</p>
      </section>`);
      const levels = $('#proofLevels');
      levels.onchange = async event => {
        levels.disabled = true;
        try {
          const result = await api('PUT', '/api/me/workspace-config', { proofLevel: event.target.value });
          S.me.workspaceConfig = result.workspaceConfig;
          level = result.workspaceConfig.proofLevel;
          window.SmartTechProof.configure(level);
          toast('Настройки сохранены');
        } catch (err) {
          levels.querySelector(`input[value="${level}"]`).checked = true;
          toast(err.message, true);
        } finally { levels.disabled = false; }
      };
      return;
    } else if (sec === 'interface') {
      const starts = Object.keys(VIEW_LABELS).filter(canOpenView).map(v => [v, VIEW_LABELS[v]]);
      shell(`<section class="panel"><h2>${tr('Язык и макет')}</h2>
        ${setRow('Язык интерфейса', '', selectControl('language', [['ru', 'Русский'], ['en', 'English'], ['am', 'Հայերեն']], p.language, 'Язык интерфейса'))}
        ${setRow('Стартовая страница', 'Открывается после входа', selectControl('startView', starts, canOpenView(p.startView) ? p.startView : (starts[0]?.[0] || ''), 'Стартовая страница'))}
        ${setRow('Ширина страницы', 'На широких экранах', segControl('contentWidth', [['full', 'Во всю ширину'], ['centered', 'По центру']], p.contentWidth))}
        </section>`);
    } else if (sec === 'dashboard') {
      const d = p.dashboard;
      shell(`<section class="panel"><h2>${tr('Обзор')}</h2><p class="hint">${tr('Какие блоки показывать на главной странице')}</p>
        ${setRow('Показатели', 'Карточки с числом задач и проектов', switchControl('dashboard.stats', d.stats, 'Показатели'))}
        ${hasPerm('projects') ? setRow('Проекты', 'Таблица проектов с прогрессом', switchControl('dashboard.projects', d.projects, 'Проекты')) : ''}
        ${setRow('Ближайшие сроки', '', switchControl('dashboard.deadlines', d.deadlines, 'Ближайшие сроки'))}
        ${hasPerm('team') ? setRow('Загрузка команды', '', switchControl('dashboard.team', d.team, 'Загрузка команды')) : ''}
        ${setRow('Только мои задачи', 'Показатели и сроки только по задачам, где я участник', switchControl('dashboard.mineOnly', d.mineOnly, 'Только мои задачи'))}
        <div class="actions"><button type="button" class="btn sm" data-act="nav" data-view="dashboard">${tr('Открыть обзор')}</button></div>
        </section>`);
    } else if (sec === 'notifications') {
      shell(`<div class="panel empty" aria-busy="true">${tr('Загрузка…')}</div>`);
      const [, pushStatus] = await Promise.all([
        syncNotifications().catch(() => {}),
        api('GET', '/api/push/status').catch(() => null),
      ]);
      if (!isCurrent()) return;
      const n = notifState.preferences || {};
      const perm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
      webPushState.supported = isWebPushSupported();
      const isIosDevice = /iPad|iPhone|iPod/i.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      const standalone = isStandalonePwa();
      const swSupported = 'serviceWorker' in navigator;
      const swActive = Boolean(swRegistration?.active || navigator.serviceWorker?.controller);
      const swStatusLabel = !swSupported
        ? 'Не поддерживается'
        : swActive
          ? 'Активирован и готов'
          : 'Регистрируется';
      const pwaModeHint = standalone
        ? 'Запущено как установленное приложение (Standalone)'
        : deferredPwaInstallPrompt
          ? 'Готово к установке на рабочий стол или экран телефона'
          : isIosDevice
            ? 'В Safari нажмите «Поделиться» → «На экран „Домой“»'
            : 'Можно установить через меню браузера «Установить приложение»';
      const pwaControl = !standalone && deferredPwaInstallPrompt
        ? `<button type="button" class="btn sm primary" id="btnInstallPwa">${tr('Установить PWA')}</button>`
        : '';
      const mobileRegistered = Boolean(pushStatus?.mobileRegistered);
      const mobilePlat = String(pushStatus?.mobilePlatform || '').toUpperCase();
      const mobilePushHint = mobileRegistered
        ? `${AppI18n.translate('Устройство зарегистрировано')}${mobilePlat ? ` (${mobilePlat})` : ''}`
        : 'Войдите в мобильное приложение Android / iOS, чтобы зарегистрировать устройство';
      const mobilePushControl = mobileRegistered
        ? `<button type="button" class="btn sm" id="btnTestMobilePush">${tr('Проверить мобильный push')}</button>`
        : '';
      const pushHint = !webPushState.supported
        ? (isIosDevice ? 'На iOS добавьте приложение на экран «Домой», чтобы включить push-уведомления' : 'Push API не поддерживается в этом браузере')
        : (perm === 'denied'
          ? 'Заблокированы в настройках браузера'
          : (!n.enabled
            ? 'Включите уведомления о задачах выше'
            : (webPushState.subscribed
              ? 'Подписка активна — уведомления приходят даже при закрытом приложении'
              : 'Подписка на этом устройстве не активирована')));
      const pushControl = (webPushState.supported && perm !== 'denied' && n.enabled)
        ? (webPushState.subscribed
          ? `<div class="hdr-actions"><button type="button" class="btn sm" id="btnTestWebPush">${tr('Проверить push')}</button><button type="button" class="btn sm" id="btnDisableWebPush">${tr('Отключить устройство')}</button></div>`
          : `<button type="button" class="btn sm primary" id="btnEnableWebPush">${tr('Подключить push')}</button>`)
        : '';
      const emailAllowedByAdmin = n.taskReminderEmailAllowed !== false;
      const emailHint = emailAllowedByAdmin
        ? 'Отдельно от уведомлений в приложении: по умолчанию выключено. Включите, если хотите получать напоминания о сроках на почту'
        : 'Отключено администратором для вашего аккаунта';
      const emailControl = `<label class="switch"><input type="checkbox" data-pref="notif.notifyEmail" ${Boolean(n.notifyEmail) && emailAllowedByAdmin ? 'checked' : ''} ${emailAllowedByAdmin ? '' : 'disabled'} aria-label="${tr('Email-напоминания о задачах')}"><span></span></label>`;
      shell(`<section class="panel"><h2>${tr('Уведомления')}</h2>
        ${setRow('Уведомления о задачах', 'В приложении и на телефоне', switchControl('notif.enabled', n.enabled, 'Уведомления о задачах'))}
        ${setRow('Новые назначения', 'Когда мне назначают задачу', switchControl('notif.notifyAssigned', n.notifyAssigned, 'Новые назначения'))}
        ${setRow('Изменения в моих задачах', 'Статус, сроки и комментарии', switchControl('notif.notifyUpdated', n.notifyUpdated, 'Изменения в моих задачах'))}
        ${setRow('Уведомления о новых письмах (Mail → App)', 'Мгновенные уведомления в приложении и на компьютере о входящей почте', switchControl('notif.notifyMail', n.notifyMail !== false, 'Уведомления о новых письмах (Mail → App)'))}
        ${setRow('Email-напоминания о задачах', emailHint, emailControl)}
        ${setRow('Уведомления браузера', perm === 'granted' ? 'Разрешены' : perm === 'denied' ? 'Заблокированы в настройках браузера' : perm === 'unsupported' ? 'Браузер не поддерживает' : 'Не запрошены',
          perm === 'default' ? `<button type="button" class="btn sm" id="btnAskNotifPerm">${tr('Разрешить')}</button>` : '')}
        ${setRow('Push-уведомления на устройстве (PWA)', pushHint, pushControl)}
        ${setRow('Режим PWA (Standalone)', pwaModeHint, pwaControl)}
        ${setRow('Service Worker', swStatusLabel, '')}
        ${setRow('Мобильный Expo Push (Android / iOS)', mobilePushHint, mobilePushControl)}
        ${setRow('Версия приложения (PWA)', appVersionLabel ? (availablePwaRelease?.version && fmtVer(availablePwaRelease.version) !== fmtVer(appVersionLabel) ? `${fmtVerTag(appVersionLabel)} → ${fmtVerTag(availablePwaRelease.version)}` : fmtVerTag(appVersionLabel)) : '—', `<button type="button" class="btn sm" id="btnCheckPwaUpdate">${tr(availablePwaRelease ? 'Обновить сейчас' : 'Проверить обновления')}</button>`)}
        <div class="actions"><button type="button" class="btn sm" data-act="notifications">${tr('Центр уведомлений')}</button></div>
        </section>
        ${isAdmin() ? `<section class="panel" id="reminderAdminPanel">
          <div class="sec-panel-head">
            <div><h2>${tr('Напоминания о сроках и эскалация')}</h2><p class="sub">${tr('Серверный мониторинг сроков задач, часовой пояс Asia/Yerevan и защита от повторов')}</p></div>
            <button type="button" class="btn sm" id="btnRunRemindersNow">${tr('Запустить проверку сейчас')}</button>
          </div>
          <div id="reminderAdminBody" class="mt-8 sub">${tr('Загрузка…')}</div>
        </section>` : ''}`);
      if (isAdmin() && $('#reminderAdminBody')) {
        const loadAdminReminders = async () => {
          const host = $('#reminderAdminBody');
          if (!host) return;
          try {
            const [rSet, rHist, rEmailPrefs] = await Promise.all([
              api('GET', '/api/admin/reminders/settings'),
              api('GET', '/api/admin/reminders/history?limit=20'),
              api('GET', '/api/admin/reminders/email-preferences'),
            ]);
            if (!isCurrent() || !$('#reminderAdminBody')) return;
            const escIds = new Set((rSet.escalationUserIds || []).map(Number));
            const activeStaff = S.users.filter(u => u.active);
            const items = rHist?.items || [];
            host.className = 'mt-8';
            host.innerHTML = `
              <form id="reminderAdminForm">
                <div class="grid2">
                  <label class="chk"><input type="checkbox" id="remEnabled" ${rSet.enabled ? 'checked' : ''}><span>${tr('Автоматические напоминания включены')}</span></label>
                  <label class="chk"><input type="checkbox" id="remDueToday" ${rSet.notifyDueToday ? 'checked' : ''}><span>${tr('Уведомлять в день срока')}</span></label>
                  <label class="chk"><input type="checkbox" id="remOverdueDaily" ${rSet.notifyOverdueDaily ? 'checked' : ''}><span>${tr('Повторять ежедневно при просрочке')}</span></label>
                  <label class="chk"><input type="checkbox" id="remMgrDue" ${rSet.notifyManagerOnDue ? 'checked' : ''}><span>${tr('Уведомлять руководителя в день срока')}</span></label>
                  <label class="chk"><input type="checkbox" id="remDirOverdue" ${rSet.notifyDirectorOnOverdue ? 'checked' : ''}><span>${tr('Уведомлять директора при просрочке')}</span></label>
                  <label class="chk"><input type="checkbox" id="remCreatorOverdue" ${rSet.notifyCreatorOnOverdue ? 'checked' : ''}><span>${tr('Уведомлять автора задачи при просрочке')}</span></label>
                  <div class="field"><label for="remTz">${tr('Часовой пояс (IANA)')}</label><input id="remTz" value="${esc(rSet.timezone || 'Asia/Yerevan')}"></div>
                  <div class="field"><label for="remIntervals">${tr('Интервалы до срока (часы)')}</label><input id="remIntervals" value="${esc((rSet.intervalsHours || [48, 24]).join(', '))}"></div>
                </div>
                <div class="mt-8">
                  <div class="field-label">${tr('Каналы доставки напоминаний')}</div>
                  <div class="hdr-actions mt-4">
                    <label class="chk"><input type="checkbox" id="remChInApp" ${rSet.channelInApp ? 'checked' : ''}><span>${tr('В приложении (In-App)')}</span></label>
                    <label class="chk"><input type="checkbox" id="remChPush" ${rSet.channelPush ? 'checked' : ''}><span>Push (PWA / Mobile)</span></label>
                    <label class="chk"><input type="checkbox" id="remChEmail" ${rSet.channelEmail ? 'checked' : ''}><span>Email</span></label>
                  </div>
                </div>
                <div class="mt-8">
                  <div class="field-label">${tr('Получатели эскалации (при просрочке)')}</div>
                  <div class="multi mt-4" id="remEscUsers">
                    ${activeStaff.map(u => `<label class="chk"><input type="checkbox" value="${u.id}" ${escIds.has(Number(u.id)) ? 'checked' : ''}><span>${esc(u.name)}${u.title ? ` · ${esc(u.title)}` : ''}</span></label>`).join('')}
                  </div>
                </div>
                <div class="mt-8">
                  <div class="field-label">${tr('Разрешение на email-напоминания о задачах')}</div>
                  <div class="sub mt-4">${tr('Если отключить, сотрудник не сможет получать эти письма, даже если включит Email в своих настройках')}</div>
                  <div class="multi mt-4" id="remEmailUsers">
                    ${(rEmailPrefs?.items || []).map(u => `<label class="chk"><input type="checkbox" data-user-id="${u.userId}" data-initial="${u.taskReminderEmailAllowed ? '1' : '0'}" ${u.taskReminderEmailAllowed ? 'checked' : ''}><span>${esc(u.name)}${u.email ? ` · ${esc(u.email)}` : ''} · <span class="sub">${tr(u.notifyEmail ? 'Email: включён пользователем' : 'Email: выключен')}</span></span></label>`).join('')}
                  </div>
                </div>
                <div class="actions mt-12"><button type="submit" class="btn sm primary">${tr('Сохранить настройки напоминаний')}</button></div>
              </form>
              <div class="mt-12">
                <div class="field-label">${tr('Журнал отправленных напоминаний')}</div>
                ${items.length ? `<table class="mt-4">
                  <tr><th>${tr('Дата')}</th><th>${tr('Задача')}</th><th>${tr('Этап')}</th><th>${tr('Получатель')}</th><th>${tr('Роль')}</th><th>${tr('Каналы')}</th></tr>
                  ${items.map(it => `<tr>
                    <td class="sub">${esc(fmtDateTime(it.sentAt))}</td>
                    <td><button type="button" class="link" data-act="edit-task" data-id="${it.taskId}">${esc(it.taskTitle || `#${it.taskId}`)}</button></td>
                    <td><code>${esc(it.stageKey)}</code></td>
                    <td>${esc(it.recipientName || `#${it.recipientUserId}`)}</td>
                    <td>${esc(it.recipientRole)}</td>
                    <td class="sub">${esc((it.channels || []).join(', '))}</td>
                  </tr>`).join('')}
                </table>` : `<div class="sub mt-4">${tr('Напоминания ещё не отправлялись')}</div>`}
              </div>`;
            $('#reminderAdminForm').onsubmit = async ev => {
              ev.preventDefault();
              const submitBtn = ev.currentTarget.querySelector('button[type="submit"]');
              if (submitBtn) submitBtn.disabled = true;
              try {
                const intervalsHours = $('#remIntervals').value.split(/[,;\s]+/).map(Number).filter(n => Number.isFinite(n) && n >= 1 && n <= 720);
                const escalationUserIds = [...document.querySelectorAll('#remEscUsers input:checked')].map(c => Number(c.value)).filter(Boolean);
                const emailPrefInputs = [...document.querySelectorAll('#remEmailUsers input')];
                const changedEmailPrefs = emailPrefInputs
                  .filter(c => c.dataset.initial === undefined || (c.checked ? '1' : '0') !== c.dataset.initial)
                  .map(c => ({ el: c, userId: Number(c.dataset.userId), taskReminderEmailAllowed: c.checked }))
                  .filter(p => p.userId > 0);
                await api('PUT', '/api/admin/reminders/settings', {
                  enabled: $('#remEnabled').checked,
                  timezone: $('#remTz').value.trim() || 'Asia/Yerevan',
                  intervalsHours: intervalsHours.length ? intervalsHours : [48, 24],
                  notifyDueToday: $('#remDueToday').checked,
                  notifyOverdueDaily: $('#remOverdueDaily').checked,
                  notifyManagerOnDue: $('#remMgrDue').checked,
                  notifyDirectorOnOverdue: $('#remDirOverdue').checked,
                  notifyCreatorOnOverdue: $('#remCreatorOverdue').checked,
                  channelInApp: $('#remChInApp').checked,
                  channelPush: $('#remChPush').checked,
                  channelEmail: $('#remChEmail').checked,
                  escalationUserIds,
                });
                if (changedEmailPrefs.length) {
                  await Promise.all(changedEmailPrefs.map(pref =>
                    api('PUT', '/api/admin/reminders/email-preferences', {
                      userId: pref.userId,
                      taskReminderEmailAllowed: pref.taskReminderEmailAllowed,
                    })
                  ));
                  for (const pref of changedEmailPrefs) {
                    pref.el.dataset.initial = pref.taskReminderEmailAllowed ? '1' : '0';
                  }
                }
                toast('Настройки напоминаний сохранены');
              } catch (err) { toast(err.message, true); }
              finally { if (submitBtn) submitBtn.disabled = false; }
            };
          } catch (err) {
            host.textContent = err.message;
          }
        };
        loadAdminReminders();
        $('#btnRunRemindersNow').onclick = async () => {
          const btn = $('#btnRunRemindersNow');
          btn.disabled = true;
          try {
            const st = await api('POST', '/api/admin/reminders/run', {});
            toast(`${AppI18n.translate('Проверка выполнена')}: ${st.sent || 0}`);
            await Promise.all([loadAdminReminders(), refresh(), syncNotifications()]);
          } catch (err) { toast(err.message, true); }
          finally { btn.disabled = false; }
        };
      }
      if ($('#btnInstallPwa')) $('#btnInstallPwa').onclick = async () => {
        const promptEv = deferredPwaInstallPrompt;
        if (!promptEv) return;
        try {
          await promptEv.prompt();
          await promptEv.userChoice;
        } catch { /* ignore */ }
        deferredPwaInstallPrompt = null;
        renderSettings('notifications');
      };
      if ($('#btnTestMobilePush')) $('#btnTestMobilePush').onclick = async () => {
        const btn = $('#btnTestMobilePush');
        btn.disabled = true;
        try {
          const res = await api('POST', '/api/push/mobile/test', {});
          if (res.ok) toast('Тестовый push отправлен на мобильное устройство');
          else toast(res.errors?.[0] ? AppI18n.translate(res.errors[0]) : 'Не удалось доставить мобильный push', true);
        } catch (err) { toast(err.message, true); }
        finally { btn.disabled = false; }
      };
      if ($('#btnAskNotifPerm')) $('#btnAskNotifPerm').onclick = async () => {
        await Notification.requestPermission().catch(() => {});
        if (n.enabled) await syncWebPushSubscription({ prompt: false }).catch(() => {});
        renderSettings('notifications');
      };
      if ($('#btnEnableWebPush')) $('#btnEnableWebPush').onclick = async () => {
        const res = await syncWebPushSubscription({ prompt: true });
        if (res.ok) toast('Push-уведомления на устройстве включены');
        else if (res.reason === 'denied') toast('Браузер запретил системные уведомления: разрешите их в настройках сайта.', true);
        else toast(res.error || 'Не удалось подключить push-уведомления', true);
        renderSettings('notifications');
      };
      if ($('#btnDisableWebPush')) $('#btnDisableWebPush').onclick = async () => {
        await unsubscribeWebPush().catch(() => {});
        toast('Push-уведомления отключены на этом устройстве');
        renderSettings('notifications');
      };
      if ($('#btnTestWebPush')) $('#btnTestWebPush').onclick = async () => {
        const btn = $('#btnTestWebPush');
        btn.disabled = true;
        try {
          const res = await api('POST', '/api/push/test', {});
          if (res.ok) toast('Тестовое push-уведомление отправлено');
          else toast('Не удалось доставить push-уведомление', true);
        } catch (err) { toast(err.message, true); }
        finally { btn.disabled = false; }
      };
      if ($('#btnCheckPwaUpdate')) $('#btnCheckPwaUpdate').onclick = async () => {
        const btn = $('#btnCheckPwaUpdate');
        btn.disabled = true;
        try {
          const changed = await checkPwaSwUpdate({ force: true });
          if (!changed && !swUpdateReloading) toast('Установлена актуальная версия');
        } catch (err) { toast(err.message, true); }
        finally { btn.disabled = false; }
      };
    } else if (sec === 'workspace') {
      const w = p.workspace;
      shell(`<section class="panel"><h2>${tr('Рабочее пространство')}</h2>
        ${canOpenView('board') ? setRow('Доска задач по умолчанию', 'Фильтр при входе', segControl('workspace.boardAssignee', [['all', 'Все задачи'], ['me', 'Только мои']], w.boardAssignee)) : ''}
        ${canOpenView('projects') ? setRow('Проекты по умолчанию', 'Фильтр статуса при входе', selectControl('workspace.projectsStatus', [['', 'Все статусы'], ...Object.entries(STATUS_P)], w.projectsStatus, 'Проекты по умолчанию')) : ''}
        ${canOpenView('worklogs') ? setRow('Часы в новой записи', 'Значение по умолчанию в учёте времени', selectControl('workspace.worklogHours', [[0.5, '0.5 ч'], [1, '1 ч'], [2, '2 ч'], [4, '4 ч'], [8, '8 ч']], w.worklogHours, 'Часы в новой записи')) : ''}
        </section><div id="wsStudioHost"></div>`);
      if (window.SmartTechWorkspace?.renderCustomizerStudio) {
        await window.SmartTechWorkspace.renderCustomizerStudio($('#wsStudioHost'), {
          S, api, toast, canOpenView,
          isCurrent: () => view === 'settings' || String(view || '').startsWith('settings/'),
          applyAllPrefs: (np, nws, bgv) => {
            applyPreferences(np);
            window.SmartTechWorkspace.applyWorkspacePrefs(nws, bgv);
            syncNavigation();
          },
          onOpenAppearance: () => go('settings/appearance'),
          onShortcut: target => {
            if (target === 'action:new-task') editTask(null);
            else if (target === 'action:new-ticket') editTask(null, { workflowType: 'ticket' });
            else if (target === 'action:new-support') go('support');
            else go(target);
          },
          onRestartOnboarding: async () => {
            try { await api('POST', '/api/me/onboarding/restart', {}); } catch {}
            window.SmartTechOnboarding?.openWizard({
              S, api, toast, canOpenView,
              applyAllPrefs: (np, nws, bgv) => {
                applyPreferences(np);
                window.SmartTechWorkspace.applyWorkspacePrefs(nws, bgv);
                syncNavigation();
              },
              onFinish: () => {
                syncNavigation();
                go(canOpenView(S.me.preferences?.startView) ? S.me.preferences.startView : navigationFallback());
              },
            }, { force: true });
          },
        });
      }
      bindSettingsControls(sec);
      return;
    } else if (sec === 'integrations' && window.SmartTechIntegrations) {
      await window.SmartTechIntegrations.renderIntegrationsSettings({ shell, isCurrent });
      return;
    }
    bindSettingsControls(sec);
  } catch (err) {
    if (!isCurrent()) return;
    shell(`<div class="panel"><div class="empty">${esc(err.message)}</div></div>`);
  }
}

function bindSettingsControls(sec) {
  const root = $('#settingsSection');
  if (!root) return;
  const patchFor = (path, value) => {
    const [a, b] = path.split('.');
    return b ? {[a]: {[b]: value}} : {[a]: value};
  };
  const save = async (path, value) => {
    try {
      if (path.startsWith('notif.')) {
        const key = path.slice(6);
        const res = await api('PUT', '/api/notifications/preferences', {[key]: value, mobilePlatform: 'web'});
        notifState.preferences = res.preferences;
        if (S.me?.id && key === 'enabled') {
          if (value) {
            localStorage.setItem(`smarttech-notif-activated-${S.me.id}`, '1');
            await syncWebPushSubscription({ prompt: true }).catch(() => {});
          } else {
            localStorage.removeItem(`smarttech-notif-activated-${S.me.id}`);
            await unsubscribeWebPush().catch(() => {});
          }
        }
        updateQuickActionIcons();
      } else {
        await savePrefs(patchFor(path, value));
        if (path === 'workspace.boardAssignee') boardFilter.assignee = value === 'me' ? String(S.me.id) : '';
        if (path === 'workspace.projectsStatus') projFilter.status = value;
      }
      toast('Настройки сохранены');
    } catch (err) { toast(err.message, true); }
    renderSettings(sec);
  };
  root.querySelectorAll('button[data-pref]').forEach(b => b.onclick = () => save(b.dataset.pref, b.dataset.value));
  root.querySelectorAll('input[type=checkbox][data-pref]').forEach(i => i.onchange = () => save(i.dataset.pref, i.checked));
  root.querySelectorAll('select[data-pref]').forEach(s => s.onchange = () => save(s.dataset.pref, s.dataset.pref === 'workspace.worklogHours' ? Number(s.value) : s.value));
}

/* ---------- Повторяющиеся задачи (v2.1.1) ---------- */
async function openRecurringTasksModal() {
  const FREQ_LABELS = {
    daily: 'Ежедневно',
    weekly: 'Еженедельно',
    monthly: 'Ежемесячно',
    yearly: 'Ежегодно',
  };
  const WEEKDAY_OPTIONS = [
    [1, 'Понедельник'], [2, 'Вторник'], [3, 'Среда'], [4, 'Четверг'],
    [5, 'Пятница'], [6, 'Суббота'], [0, 'Воскресенье'],
  ];
  const todayIso = new Date().toISOString().slice(0, 10);
  const activeUsers = (S.users || []).filter(u => u.active);
  const canCreate = isAdmin() || hasPerm('board') || hasPerm('projects');

  const renderModalBody = async () => {
    const res = await api('GET', '/api/recurring-tasks');
    const items = res?.items || [];
    const listHtml = items.length
      ? items.map(r => {
        const freqTxt = AppI18n.translate(FREQ_LABELS[r.frequency] || r.frequency);
        const detailTxt = r.frequency === 'monthly' && r.dayOfMonth
          ? `${freqTxt} (${r.dayOfMonth})`
          : (r.intervalValue > 1 ? `${freqTxt} ×${r.intervalValue}` : freqTxt);
        return `<div class="comment" data-rec-row="${r.id}">
          <div class="h">
            <b>${esc(r.title)}</b>
            <span class="badge ${r.active ? 'b-ok' : 'b-mute'}">${esc(AppI18n.translate(r.active ? 'Активно' : 'На паузе'))}</span>
            <span class="sub">${esc(r.projectName || project(r.projectId)?.name || '')} · ${esc(detailTxt)}</span>
          </div>
          <div class="sub mt-4">
            ${esc(AppI18n.translate('Следующий запуск'))}: <b>${esc(r.nextRunDate || '—')}</b>
            ${r.assigneeName ? ` · ${esc(r.assigneeName)}` : ''}
            ${r.checklist?.length ? ` · ☑ ${r.checklist.length}` : ''}
            · ${esc(AppI18n.translate('Создано задач'))}: ${Number(r.occurrencesCreated || 0)}
          </div>
          <div class="hdr-actions mt-8">
            <button type="button" class="btn sm" data-rec-run="${r.id}">${esc(AppI18n.translate('Запустить сейчас'))}</button>
            <button type="button" class="btn sm" data-rec-toggle="${r.id}" data-rec-active="${r.active ? '1' : '0'}">${esc(AppI18n.translate(r.active ? 'Приостановить' : 'Возобновить'))}</button>
            <button type="button" class="btn sm danger-ghost" data-rec-del="${r.id}">${esc(AppI18n.translate('Удалить'))}</button>
          </div>
        </div>`;
      }).join('')
      : `<div class="empty">${esc(AppI18n.translate('Повторяющихся задач пока нет'))}</div>`;

    const createFormHtml = canCreate && (S.projects || []).length ? `
      <details class="panel mt-12" ${items.length ? '' : 'open'}>
        <summary><b>${esc(AppI18n.translate('+ Новая повторяющаяся задача'))}</b></summary>
        <form id="recCreateForm" class="mt-8">
          <div class="grid2">
            <label>${esc(AppI18n.translate('Проект'))}
              <select name="projectId" required>${(S.projects || []).map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>
            </label>
            <label>${esc(AppI18n.translate('Название'))}
              <input name="title" required maxlength="240" placeholder="${esc(AppI18n.translate('Например: Ежемесячная сверка актов'))}">
            </label>
            <label>${esc(AppI18n.translate('Периодичность'))}
              <select name="frequency" id="recFreqSel">
                <option value="monthly" selected>${esc(AppI18n.translate('Ежемесячно'))}</option>
                <option value="weekly">${esc(AppI18n.translate('Еженедельно'))}</option>
                <option value="daily">${esc(AppI18n.translate('Ежедневно'))}</option>
                <option value="yearly">${esc(AppI18n.translate('Ежегодно'))}</option>
              </select>
            </label>
            <label>${esc(AppI18n.translate('Интервал повторения'))}
              <input type="number" name="intervalValue" min="1" max="365" value="1">
            </label>
            <label id="recDomWrap">${esc(AppI18n.translate('День месяца (1–31)'))}
              <input type="number" name="dayOfMonth" min="1" max="31" value="${new Date().getDate()}">
            </label>
            <label id="recDowWrap" hidden>${esc(AppI18n.translate('День недели'))}
              <select name="dayOfWeek">${WEEKDAY_OPTIONS.map(([d, l]) => `<option value="${d}">${esc(AppI18n.translate(l))}</option>`).join('')}</select>
            </label>
            <label>${esc(AppI18n.translate('Исполнитель'))}
              <select name="assigneeId"><option value="">${esc(AppI18n.translate('Не назначен'))}</option>${activeUsers.map(u => `<option value="${u.id}">${esc(u.name)}</option>`).join('')}</select>
            </label>
            <label>${esc(AppI18n.translate('Приоритет'))}
              <select name="priority">${Object.entries(PRIO).map(([k, v]) => `<option value="${k}" ${k === 'medium' ? 'selected' : ''}>${esc(AppI18n.translate(v))}</option>`).join('')}</select>
            </label>
            <label>${esc(AppI18n.translate('Дата начала'))}
              <input type="date" name="startDate" value="${todayIso}">
            </label>
            <label>${esc(AppI18n.translate('Смещение срока (дней)'))}
              <input type="number" name="dueOffsetDays" min="0" max="365" value="0">
            </label>
          </div>
          <label class="mt-8">${esc(AppI18n.translate('Описание'))}
            <textarea name="description" rows="2"></textarea>
          </label>
          <label class="mt-8">${esc(AppI18n.translate('Чек-лист шаблона (по одному пункту на строку)'))}
            <textarea name="checklistText" rows="3" placeholder="${esc(AppI18n.translate('Проверить счета\nСогласовать с директором'))}"></textarea>
          </label>
          <label class="chk mt-8"><input type="checkbox" name="createFirstNow"><span>${esc(AppI18n.translate('Создать первую задачу сразу сейчас'))}</span></label>
          <div class="actions mt-12"><button type="submit" class="btn sm primary">${esc(AppI18n.translate('Создать расписание'))}</button></div>
        </form>
      </details>` : '';

    openModal(AppI18n.translate('Повторяющиеся задачи'), `<div id="recListWrap">${listHtml}</div>${createFormHtml}`, '');

    const freqSel = $('#recFreqSel');
    if (freqSel) {
      const syncFreqFields = () => {
        const f = freqSel.value;
        if ($('#recDomWrap')) $('#recDomWrap').hidden = !(f === 'monthly' || f === 'yearly');
        if ($('#recDowWrap')) $('#recDowWrap').hidden = f !== 'weekly';
      };
      freqSel.onchange = syncFreqFields;
      syncFreqFields();
    }

    document.querySelectorAll('[data-rec-run]').forEach(btn => {
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          const r = await api('POST', `/api/recurring-tasks/${Number(btn.dataset.recRun)}/run-now`, {});
          toast(r.created ? 'Задача создана по расписанию' : 'Задача на эту дату уже создана');
          await refresh();
          await renderModalBody();
        } catch (err) { toast(err.message, true); btn.disabled = false; }
      };
    });

    document.querySelectorAll('[data-rec-toggle]').forEach(btn => {
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          const nextActive = btn.dataset.recActive !== '1';
          await api('PUT', `/api/recurring-tasks/${Number(btn.dataset.recToggle)}`, { active: nextActive });
          toast('Расписание обновлено');
          await renderModalBody();
        } catch (err) { toast(err.message, true); btn.disabled = false; }
      };
    });

    document.querySelectorAll('[data-rec-del]').forEach(btn => {
      btn.onclick = async () => {
        if (!confirm(AppI18n.translate('Удалить расписание повторяющейся задачи? Уже созданные задачи сохранятся.'))) return;
        btn.disabled = true;
        try {
          await api('DELETE', `/api/recurring-tasks/${Number(btn.dataset.recDel)}`);
          toast('Расписание удалено');
          await renderModalBody();
        } catch (err) { toast(err.message, true); btn.disabled = false; }
      };
    });

    const form = $('#recCreateForm');
    if (form) {
      form.onsubmit = async ev => {
        ev.preventDefault();
        const fd = new FormData(form);
        const freq = String(fd.get('frequency') || 'monthly');
        const checklist = String(fd.get('checklistText') || '')
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(Boolean);
        const payload = {
          projectId: Number(fd.get('projectId')),
          title: String(fd.get('title') || '').trim(),
          description: String(fd.get('description') || '').trim(),
          priority: String(fd.get('priority') || 'medium'),
          assigneeId: fd.get('assigneeId') ? Number(fd.get('assigneeId')) : null,
          frequency: freq,
          intervalValue: Number(fd.get('intervalValue') || 1),
          dayOfMonth: (freq === 'monthly' || freq === 'yearly') ? Number(fd.get('dayOfMonth') || 1) : null,
          dayOfWeek: freq === 'weekly' ? Number(fd.get('dayOfWeek') || 1) : null,
          startDate: String(fd.get('startDate') || todayIso),
          dueOffsetDays: Number(fd.get('dueOffsetDays') || 0),
          checklist,
          createFirstNow: Boolean(form.querySelector('[name=createFirstNow]')?.checked),
        };
        try {
          await api('POST', '/api/recurring-tasks', payload);
          toast('Повторяющаяся задача создана');
          if (payload.createFirstNow) await refresh();
          await renderModalBody();
        } catch (err) { toast(err.message, true); }
      };
    }
  };

  try {
    await renderModalBody();
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------- Обработка кликов ---------- */
document.addEventListener('click', async e => {
  const mentionTag = e.target.closest('.mention-tag[data-mention-uid]');
  if (mentionTag) {
    e.preventDefault();
    openMentionProfileCard(Number(mentionTag.dataset.mentionUid));
    return;
  }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'mobile-menu') {
    closeTopProfilePopover();
    if ($('#mobileSheet')?.hidden || $('#mobileSheet')?.classList.contains('is-closing')) openMobileSheet();
    else closeMobileSheet({ animate: true });
    return;
  }
  if (act === 'top-profile') {
    closeMobileSheet();
    if ($('#preferences')?.classList.contains('is-scroll-collapsed')) {
      toggleTopProfilePopover();
      return;
    }
    closeTopProfilePopover();
    go('settings/profile');
    return;
  }
  if (act === 'toggle-theme') {
    toggleAppTheme();
    return;
  }
  if (act === 'set-lang') {
    selectLanguage(el.dataset.lang);
    return;
  }
  closeMobileSheet();
  closeTopProfilePopover();
  const id = el.dataset.id ? Number(el.dataset.id) : undefined;
  switch (act) {
    case 'system-action': {
      const action = el.dataset.action;
      if (action === 'logs') { go('system/logs'); break; }
      if (['install', 'rollback', 'sync', 'recover'].includes(action) && !confirm(AppI18n.translate(el.textContent + '?'))) break;
      el.disabled = true;
      try {
        const res = await api('POST', '/api/system/' + action, {});
        if (action === 'check' && res?.checkedInline) {
          if (res.error) toast(AppI18n.translate(res.error), true);
          else if (res.available && res.latest?.version) {
            const verLbl = window.SmartTechVersion?.tag?.(res.latest.version) || ('v' + res.latest.version);
            toast(`${AppI18n.translate('Доступно обновление')}: ${verLbl}`);
          } else {
            toast(AppI18n.translate('Обновлений не найдено: установлена актуальная версия'));
          }
        }
        await renderSystem(view.split('/')[1] || 'updates');
      } catch (err) { toast(err.message, true); el.disabled = false; }
      break;
    }
    case 'toggle-topbar':
      applyTopBarState(document.documentElement.dataset.topbar !== 'hidden', { persist: true });
      break;
    case 'cycle-lang':
      cycleLanguage();
      break;
    case 'toggle-sidebar':
      applySidebarState($('#app')?.dataset.sidebar !== 'collapsed', { persist: true });
      break;
    case 'go-home':
      go(IS_MAIL_PWA ? 'mail' : (canOpenView('dashboard') ? 'dashboard' : navigationFallback()));
      break;
    case 'nav': go(el.dataset.view); break;
    case 'switch-area':
      go(el.dataset.area === 'admin'
        ? (canOpenView(lastAdminView) ? lastAdminView : 'admin')
        : (canOpenView(lastWorkspaceView) ? lastWorkspaceView : navigationFallback()));
      break;
    case 'new-task': editTask(undefined, {projectId: el.dataset.project}); break;
    case 'new-ticket': editTask(undefined, {projectId: el.dataset.project, workflowType: 'ticket'}); break;
    case 'open-recurring': openRecurringTasksModal(); break;
    case 'board-approval': boardFilter.approval = el.dataset.stage || ''; renderBoard(); break;
    case 'open-project': go('project/' + id); break;
    case 'mine-role': mineFilter.role = el.dataset.role; renderMine(); break;
    case 'edit-task': editTask(id); break;
    case 'new-project': editProject(); break;
    case 'edit-project': editProject(id); break;
    case 'open-board': boardFilter.project = String(id); boardFilter.assignee = ''; go('board'); break;
    case 'open-archive':
      Object.assign(archiveFilter, {
        q: boardFilter.q || '',
        projectId: boardFilter.project || '',
        employeeId: boardFilter.assignee || '',
        department: '',
        dateFrom: '',
        dateTo: '',
        page: 1,
      });
      go('archive');
      break;
    case 'open-my-archive':
      Object.assign(archiveFilter, {
        q: '',
        projectId: '',
        employeeId: S.me ? String(S.me.id) : '',
        department: '',
        dateFrom: '',
        dateTo: '',
        page: 1,
      });
      go('archive');
      break;
    case 'open-project-archive':
      Object.assign(archiveFilter, {
        q: '',
        projectId: String(id || ''),
        employeeId: '',
        department: '',
        dateFrom: '',
        dateTo: '',
        page: 1,
      });
      go('archive');
      break;
    case 'user-tasks': boardFilter.assignee = String(id); boardFilter.project = ''; go('board'); break;
    case 'new-user': editUser(); break;
    case 'edit-user': editUser(id); break;
    case 'emp-menu': openEmpActionMenu(el, user(id)); break;
    case 'quick-resend-invite': {
      const targetU = user(id);
      if (!canResendUserInvite(targetU)) break;
      const prevHtml = el.innerHTML;
      el.disabled = true;
      el.textContent = `✉ ${AppI18n.translate('Отправка…')}`;
      try {
        await api('POST', `/api/users/${id}/resend-invite`, targetU.inviteLang ? { language: targetU.inviteLang } : {});
        toast('Ссылка активации отправлена');
        await refresh().catch(() => {});
      } catch (err) {
        toast(err.message, true);
        el.disabled = false;
        el.innerHTML = prevHtml;
        await refresh().catch(() => {});
      }
      break;
    }
    case 'hr-profile': openHrProfile(id); break;
    case 'profile': go('settings/profile'); break;
    case 'notifications': openNotificationsModal(); break;
    case 'password': changePassword(); break;
    case 'download-backup': downloadEncryptedBackup(); break;
    case 'del-comment':
      if (!confirm(AppI18n.translate('Удалить комментарий?'))) return;
      try { await api('DELETE', `/api/comments/${id}`); loadComments(Number(el.dataset.task)); } catch (err) { toast(err.message, true); }
      break;
    case 'logout':
      await unsubscribeWebPush().catch(() => {});
      try { await api('POST', '/api/logout'); } catch { /* всё равно выходим */ }
      showLogin(); break;
  }
});

setInterval(() => {
  const curBase = view.split('/')[0];
  const busy = hasBlockingUiInteraction() || curBase === 'chat' || view === 'settings/integrations';
  if (S.me && !busy && document.visibilityState === 'visible') refresh({ background: true }).catch(() => {});
}, 30000);

setInterval(() => {
  if (!S.me || S.setupMode || document.visibilityState !== 'visible') return;
  const now = Date.now();
  if (S.me.webmail?.active && S.me.mailNotifyEnabled !== false && notifState.preferences?.enabled !== false && notifState.preferences?.notifyMail !== false && (now - lastWebmailBgSyncMs) >= 45_000) {
    lastWebmailBgSyncMs = now;
    api('POST', '/api/webmail/sync-notifications', {})
      .then(res => { if (res?.notified > 0) syncNotifications({ notify: true }); })
      .catch(() => {});
  } else if ((now - lastNotifSyncMs) >= 15_000) {
    syncNotifications({ notify: true }).catch(() => {});
  }
}, 15_000);

setInterval(() => {
  if (document.visibilityState === 'visible') checkPwaSwUpdate().catch(() => {});
}, 5 * 60_000);

// Mobile & installed PWA visualViewport keyboard controller: keeps Chat composer & dialogs
// visible above the on-screen keyboard and eliminates fixed-dock collisions.
(() => {
  const vv = window.visualViewport;
  const isMobileViewport = () => window.matchMedia?.('(max-width: 760px)').matches;
  const isTextField = el => Boolean(el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'file', 'range', 'color'].includes(el.type))));

  function syncMobileViewport() {
    if (!isMobileViewport()) {
      document.documentElement.style.removeProperty('--app-vh');
      delete document.documentElement.dataset.keyboard;
      return;
    }
    const h = vv ? Math.round(vv.height) : window.innerHeight;
    if (h > 180) document.documentElement.style.setProperty('--app-vh', `${h}px`);
    const heightDrop = vv ? (window.innerHeight - vv.height) : 0;
    const kbOpen = heightDrop > 120 || (isTextField(document.activeElement) && document.activeElement?.id === 'chatInput' && heightDrop > 40);
    if (kbOpen) {
      document.documentElement.dataset.keyboard = 'open';
      if ($('#app')?.dataset.view === 'chat') {
        if (window.scrollY > 0) window.scrollTo(0, 0);
        const box = document.getElementById('chatMessages');
        if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 220) {
          requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
        }
      }
    } else {
      delete document.documentElement.dataset.keyboard;
    }
  }

  vv?.addEventListener('resize', syncMobileViewport);
  vv?.addEventListener('scroll', syncMobileViewport);
  window.addEventListener('resize', syncMobileViewport);
  window.addEventListener('orientationchange', () => setTimeout(syncMobileViewport, 120));
  document.addEventListener('focusin', e => {
    if (isMobileViewport() && isTextField(e.target)) setTimeout(syncMobileViewport, 80);
  });
  document.addEventListener('focusout', () => {
    if (isMobileViewport()) setTimeout(syncMobileViewport, 120);
  });
  syncMobileViewport();
})();

// Phones suspend timers in the background: bring tasks, notifications and the session state up to date
// as soon as the app (or an installed PWA, also when restored from the back/forward cache) is shown again.
let lastResumeRefresh = 0;
let lastHiddenAtMs = 0;
function refreshOnResume({ forceUpdate = false } = {}) {
  if (document.visibilityState === 'hidden') {
    lastHiddenAtMs = Date.now();
    return;
  }
  const hiddenDuration = lastHiddenAtMs ? (Date.now() - lastHiddenAtMs) : 0;
  lastHiddenAtMs = 0;
  if (pendingSwUpdate) tryApplyPendingPwaUpdate();
  checkPwaSwUpdate({ forceCheck: forceUpdate || hiddenDuration >= 5000 }).catch(() => {});
  if (!S.me || document.visibilityState !== 'visible' || hasBlockingUiInteraction()) return;
  if (view.split('/')[0] === 'chat') return;
  if (Date.now() - lastResumeRefresh < 15000) return;
  lastResumeRefresh = Date.now();
  refresh({ background: true }).catch(() => {});
}
document.addEventListener('visibilitychange', () => refreshOnResume());
window.addEventListener('focus', () => {
  if (document.visibilityState === 'visible') checkPwaSwUpdate().catch(() => {});
});
window.addEventListener('pageshow', event => {
  checkPwaSwUpdate({ forceCheck: Boolean(event.persisted) }).catch(() => {});
  if (event.persisted) refreshOnResume({ forceUpdate: true });
  setTimeout(restorePwaDrafts, 250);
});

window.SmartTechSystemAdmin?.init({
  api,
  S,
  esc,
  badge,
  setHeader,
  go,
  toast,
  fmtBytes,
  openForm,
  renderReleaseVersions,
  renderSetupWizardForm,
  renderSmtpAndIntegrationsPanels,
  bindSmtpAndIntegrationsHandlers,
  downloadEncryptedBackup,
});
/* ---------- Real-Time Lightweight Presence Heartbeat (Cross-Tab Deduplicated, Zero Keystrokes Logged) ---------- */
const presenceClient = (() => {
  const LS_KEY = 'smarttech-presence-last-hb';
  let timer = null;
  let lastInputMs = Date.now();
  let bc = null;
  let lastPeerHbMs = 0;

  const markInput = () => { lastInputMs = Date.now(); };
  for (const ev of ['pointerdown', 'keydown', 'scroll', 'touchstart', 'focus']) {
    window.addEventListener(ev, markInput, { passive: true, capture: true });
  }
  try {
    if (typeof BroadcastChannel === 'function') {
      bc = new BroadcastChannel('smarttech-presence-hb');
      bc.onmessage = e => {
        if (e?.data?.type === 'hb' && Number(e.data.ts) > lastPeerHbMs) {
          lastPeerHbMs = Number(e.data.ts);
        }
      };
    }
  } catch { /* BroadcastChannel optional */ }

  const getPolicy = () => S.presencePolicy || { enabled: true, heartbeatIntervalSeconds: 60, awayTimeoutSeconds: 300, offlineTimeoutSeconds: 180, dashboardRefreshSeconds: 30 };

  async function sendBeat({ force = false } = {}) {
    if (!S.me || !S.me.id || S.setupMode) return;
    if (navigator.onLine === false) return;
    const pol = getPolicy();
    if (pol.enabled === false) return;
    const intervalMs = Math.max(15, Number(pol.heartbeatIntervalSeconds) || 60) * 1000;
    const now = Date.now();
    const hidden = document.visibilityState === 'hidden';
    const minGap = hidden ? Math.round(intervalMs * 1.8) : Math.round(intervalMs * 0.8);
    let storedTs = lastPeerHbMs;
    try { storedTs = Math.max(storedTs, Number(localStorage.getItem(LS_KEY) || 0)); } catch { /* ignore */ }
    if (!force && (now - storedTs) < minGap) return;

    const idleSeconds = Math.max(0, Math.floor((now - lastInputMs) / 1000));
    const awaySec = Math.max(60, Number(pol.awayTimeoutSeconds) || 300);
    const active = !hidden && idleSeconds < awaySec;
    const clientType = (window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator?.standalone) ? 'pwa' : 'web';
    try {
      try { localStorage.setItem(LS_KEY, String(now)); } catch { /* ignore */ }
      try { bc?.postMessage({ type: 'hb', ts: now }); } catch { /* ignore */ }
      const res = await api('POST', '/api/presence/heartbeat', { active, hidden, idleSeconds, clientType });
      if (res?.policy) S.presencePolicy = res.policy;
      if (res?.updateStatus) window.SmartTechMaintenance?.ingestStatus?.(res.updateStatus);
    } catch { /* non-fatal when offline or rate-limited */ }
  }

  function scheduleNext() {
    if (timer) clearTimeout(timer);
    if (!S.me || !S.me.id || S.setupMode) return;
    const pol = getPolicy();
    if (pol.enabled === false) return;
    const baseMs = Math.max(15, Number(pol.heartbeatIntervalSeconds) || 60) * 1000;
    const delay = document.visibilityState === 'hidden' ? baseMs * 2 : baseMs;
    timer = setTimeout(async () => {
      await sendBeat();
      scheduleNext();
    }, delay);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.me?.id) {
      lastInputMs = Date.now();
      sendBeat({ force: true }).finally(scheduleNext);
    }
  });

  return {
    start() {
      if (!S.me?.id || S.setupMode) return;
      if (!timer) {
        sendBeat({ force: false }).finally(scheduleNext);
      }
    },
    stop() {
      if (timer) { clearTimeout(timer); timer = null; }
    },
  };
})();
window.SmartTechPresence = presenceClient;

window.SmartTechDirectory?.init({
  api,
  S,
  esc,
  tr: text => AppI18n.translate(text),
  toast,
  fmtDateTime,
  avatarHtml,
  flagHtml,
  badge,
  setHeader,
  go,
  refresh,
  ACCESS,
  editUser,
  openEmpActionMenu,
  openPositionsDirectoryModal,
  canManageTargetSecurity,
  dlg: $('#dlg'),
  dlgForm: $('#dlgForm'),
});
window.SmartTechMcpAdmin?.init({
  api,
  esc,
  toast,
  fmtDateTime,
  avatarHtml,
  badge,
  setHeader,
  go,
  getMe: () => S.me,
  dlg: $('#dlg'),
  dlgForm: $('#dlgForm'),
});
window.SmartTechWorkTimeAdmin?.init({
  api,
  esc,
  toast,
  avatarHtml,
  badge,
  setHeader,
  getMe: () => S.me,
  dlg: $('#dlg'),
  dlgForm: $('#dlgForm'),
});
window.SmartTechIntegrations?.init({
  api,
  esc,
  tr,
  toast,
  fmtBytes,
  fmtDateTime,
  avatarHtml,
  flagHtml,
  badge,
  setHeader,
  beginPageLoad,
  go,
  getMe: () => S.me,
  getUsers: () => S.users,
  getNextcloudPolicy: () => S.nextcloudPolicy || null,
  getView: () => view,
  isOnline: () => navigator.onLine !== false,
  openForm,
  showBrowserNotification,
  onChatUnreadChange: updateChatUnreadIndicators,
  setChatThreadOpen: open => {
    const appEl = $('#app');
    if (!appEl) return;
    if (open && view.split('/')[0] === 'chat') appEl.dataset.chatThread = 'open';
    else delete appEl.dataset.chatThread;
  },
  setChatRoute: (token, { push = false } = {}) => {
    const next = token ? `chat/${encodeURIComponent(token)}` : 'chat';
    if (view === next) return;
    view = next;
    try {
      const targetUrl = location.pathname + location.search + '#' + next;
      if (push) history.pushState(null, '', targetUrl);
      else history.replaceState(null, '', targetUrl);
    } catch { /* ignore */ }
  },
});
if (location.hash.slice(1)) view = location.hash.slice(1);

window.addEventListener('hashchange', () => {
  const hashTok = takeActivationTokenFromUrl();
  if (hashTok && !setupStatus?.setupMode) {
    openActivationScreen(hashTok);
  }
});

(async () => {
  try {
    const r = await fetch('/api/v1/setup/status', { credentials: 'same-origin' });
    if (r.ok) setupStatus = await r.json();
  } catch { /* ignore */ }
  if (activationTokenFromUrl && !setupStatus?.setupMode) {
    showLogin();
    openActivationScreen(activationTokenFromUrl);
    return;
  }
  if (resetTokenFromUrl && !setupStatus?.setupMode) {
    showLogin();
    openResetForm(resetTokenFromUrl);
    return;
  }
  refresh().catch(err => {
    if (err?.code === 'MFA_SETUP_REQUIRED') return;
    showLogin();
  });
})();
