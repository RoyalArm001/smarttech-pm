'use strict';

(() => {
  const SCENIC_BG_IDS = [
    'ararat-dawn',
    'yerevan-horizon',
    'alpine-waves',
    'aurora-ribbons',
    'geometric-glass',
    'nordic-forest',
  ];

  const BUILTIN_BG_LABELS = {
    default: 'По умолчанию',
    'ararat-dawn': 'Рассвет над Араратом',
    'yerevan-horizon': 'Горизонт Еревана',
    'alpine-waves': 'Альпийские волны',
    'aurora-ribbons': 'Ленты сияния',
    'geometric-glass': 'Геометрическое стекло',
    'nordic-forest': 'Северный лес',
    aurora: 'Северное сияние',
    'slate-grid': 'Графитовая сетка',
    'ocean-mist': 'Океанский туман',
    'warm-sand': 'Тёплый песок',
    'forest-soft': 'Мягкий лес',
    'yerevan-dusk': 'Ереванский закат',
    'arctic-glass': 'Арктическое стекло',
  };

  const BG_FIT_OPTIONS = [
    ['cover', 'Заполнение'],
    ['contain', 'Вписать'],
    ['tile', 'Плитка'],
  ];

  const BG_POS_OPTIONS = [
    ['center', 'Центр'],
    ['top', 'Верх'],
    ['bottom', 'Низ'],
    ['left', 'Слева'],
    ['right', 'Справа'],
  ];

  const GRADIENT_LABELS = {
    'indigo-sky': 'Индиго и небо',
    'emerald-teal': 'Изумруд и бирюза',
    'sunset-amber': 'Янтарный закат',
    'midnight-slate': 'Ночной сланец',
    'berry-dawn': 'Ягодный рассвет',
    'steel-blue': 'Стальной синий',
  };

  const SOLID_PRESETS = ['#f4f6fa', '#eef2ff', '#ecfdf5', '#fef9c3', '#fff1f2', '#f1f5f9', '#0f172a', '#111827'];

  const NAV_LABELS = {
    dashboard: 'Обзор',
    projects: 'Проекты',
    board: 'Доска задач',
    mine: 'Мои задачи',
    archive: 'Архив задач',
    worklogs: 'Учёт времени',
    files: 'Файлы',
    chat: 'Чат',
    mail: 'Почта',
    team: 'Команда',
    support: 'Мои обращения',
  };

  const WIDGET_META = {
    stats: { label: 'Показатели', desc: 'Карточки с числом задач и проектов', icon: '📊' },
    my_tasks: { label: 'Мои задачи', desc: 'Назначенные вам активные задачи', icon: '✅' },
    created_by_me: { label: 'Созданные мной', desc: 'Поставленные вами задачи', icon: '📝' },
    awaiting_review: { label: 'Ждут проверки', desc: 'Работы и заявки, ожидающие вашего решения', icon: '👀' },
    overdue_tasks: { label: 'Ближайшие сроки', desc: 'Ближайшие и просроченные дедлайны', icon: '⏰' },
    projects: { label: 'Проекты', desc: 'Таблица проектов с прогрессом', icon: '📁' },
    calendar: { label: 'Календарь', desc: 'Краткая сводка сроков на неделю', icon: '📅' },
    notifications: { label: 'Уведомления', desc: 'Последние события и упоминания', icon: '🔔' },
    team_presence: { label: 'Присутствие команды', desc: 'Загрузка и статусы сотрудников', icon: '👥' },
    recent_files: { label: 'Недавние файлы', desc: 'Ваши последние загруженные файлы', icon: '📎' },
    support_requests: { label: 'Обращения в поддержку', desc: 'Статус ваших заявок в техподдержку', icon: '💬' },
    quick_actions: { label: 'Быстрые действия', desc: 'Частые операции в один клик', icon: '⚡' },
    recent_activity: { label: 'Последняя активность', desc: 'Свежие изменения по задачам', icon: '🕒' },
  };

  const TEMPLATE_META = {
    standard: { label: 'Стандартное рабочее пространство', desc: 'Сбалансированный набор разделов и виджетов для ежедневной работы', icon: '⚖' },
    employee: { label: 'Рабочее место сотрудника', desc: 'Фокус на назначенных задачах, сроках, файлах и сдаче работ', icon: '👤' },
    project_management: { label: 'Управление проектами', desc: 'Фокус на проектах, назначениях, прогрессе и проверке результатов', icon: '📋' },
    management: { label: 'Панель руководителя', desc: 'Активность команды, прогресс проектов, согласования и уведомления', icon: '📈' },
    minimal: { label: 'Минимальное пространство', desc: 'Только самые необходимые разделы и компактное меню', icon: '◻' },
    custom: { label: 'Своя настройка', desc: 'Полностью индивидуальная конфигурация разделов и виджетов', icon: '✨' },
  };

  const SHORTCUT_OPTIONS = [
    ['dashboard', 'Обзор'],
    ['mine', 'Мои задачи'],
    ['board', 'Доска задач'],
    ['projects', 'Проекты'],
    ['files', 'Файлы'],
    ['chat', 'Чат'],
    ['mail', 'Почта'],
    ['support', 'Мои обращения'],
    ['settings/workspace', 'Настройка пространства'],
    ['settings/notifications', 'Уведомления'],
    ['settings/security', 'Безопасность и 2FA'],
    ['action:new-task', '+ Новая задача'],
    ['action:new-ticket', '+ Новая заявка'],
    ['action:new-support', '+ Обращение в поддержку'],
  ];

  const DEFAULT_WS_CONFIG = {
    schemaVersion: 2,
    fontSize: 'normal',
    sidebarMode: 'expanded',
    proofLevel: 'medium',
    template: 'standard',
    background: { type: 'default', value: 'default', brightness: 100, blur: 0, opacity: 100, fit: 'cover', position: 'center', version: 0 },
    navigation: {
      order: Object.keys(NAV_LABELS),
      hidden: [],
      pinned: ['dashboard', 'mine', 'board'],
      favorites: [],
      collapsedGroups: [],
    },
    dashboardLayout: {
      widgets: Object.keys(WIDGET_META).map(id => ({
        id,
        visible: ['stats', 'my_tasks', 'overdue_tasks', 'projects', 'calendar', 'notifications', 'quick_actions'].includes(id),
        size: id === 'stats' ? 'full' : (['my_tasks', 'projects', 'calendar', 'recent_activity'].includes(id) ? 'lg' : 'md'),
      })),
    },
    shortcuts: [],
  };

  const tr = s => (window.AppI18n?.translate ? window.AppI18n.translate(s) : String(s ?? ''));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clone = obj => JSON.parse(JSON.stringify(obj));

  let cachedFeed = null;
  let cachedFeedAt = 0;
  let cachedFeedUserId = 0;

  function clearSessionCache() {
    cachedFeed = null;
    cachedFeedAt = 0;
    cachedFeedUserId = 0;
  }

  function normalizeClientConfig(raw, bgVersion = 0) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = clone(DEFAULT_WS_CONFIG);
    if (['small', 'normal', 'large'].includes(src.fontSize)) out.fontSize = src.fontSize;
    if (['off', 'medium', 'high'].includes(src.proofLevel)) out.proofLevel = src.proofLevel;
    if (['expanded', 'compact'].includes(src.sidebarMode)) out.sidebarMode = src.sidebarMode;
    if (src.template && src.template in TEMPLATE_META) out.template = src.template;
    if (src.background && typeof src.background === 'object') {
      out.background = {
        type: ['default', 'solid', 'gradient', 'builtin', 'custom'].includes(src.background.type) ? src.background.type : 'default',
        value: String(src.background.value || 'default'),
        brightness: Math.max(60, Math.min(140, Number(src.background.brightness ?? 100))),
        blur: Math.max(0, Math.min(16, Number(src.background.blur ?? 0))),
        opacity: Math.max(10, Math.min(100, Number(src.background.opacity ?? 100))),
        fit: ['cover', 'contain', 'tile'].includes(src.background.fit) ? src.background.fit : 'cover',
        position: ['center', 'top', 'bottom', 'left', 'right'].includes(src.background.position) ? src.background.position : 'center',
        version: Number(bgVersion || src.background.version || 0),
      };
    }
    if (src.navigation && typeof src.navigation === 'object') {
      const ord = Array.isArray(src.navigation.order) ? src.navigation.order.filter(x => x in NAV_LABELS) : [];
      out.navigation.order = [...new Set([...ord, ...Object.keys(NAV_LABELS)])];
      out.navigation.hidden = [...new Set((Array.isArray(src.navigation.hidden) ? src.navigation.hidden : []).filter(x => x in NAV_LABELS))];
      out.navigation.pinned = [...new Set((Array.isArray(src.navigation.pinned) ? src.navigation.pinned : []).filter(x => x in NAV_LABELS && !out.navigation.hidden.includes(x)))];
      out.navigation.favorites = Array.isArray(src.navigation.favorites) ? src.navigation.favorites.slice(0, 6) : [];
      out.navigation.collapsedGroups = Array.isArray(src.navigation.collapsedGroups) ? src.navigation.collapsedGroups : [];
    }
    if (Array.isArray(src.dashboardLayout?.widgets) && src.dashboardLayout.widgets.length) {
      const seen = new Set();
      out.dashboardLayout.widgets = [];
      for (const w of src.dashboardLayout.widgets) {
        if (!w || !(w.id in WIDGET_META) || seen.has(w.id)) continue;
        seen.add(w.id);
        out.dashboardLayout.widgets.push({
          id: w.id,
          visible: Boolean(w.visible),
          size: ['sm', 'md', 'lg', 'full'].includes(w.size) ? w.size : 'md',
        });
      }
      for (const id of Object.keys(WIDGET_META)) {
        if (!seen.has(id)) out.dashboardLayout.widgets.push({ id, visible: false, size: 'md' });
      }
    }
    if (Array.isArray(src.shortcuts)) out.shortcuts = src.shortcuts.slice(0, 8);
    return out;
  }

  /** Applies font size, sidebar mode, and background layers safely via data attributes + CSSOM only (CSP style-src 'self'). */
  function applyWorkspacePrefs(rawCfg, bgVersion = 0) {
    const cfg = normalizeClientConfig(rawCfg, bgVersion);
    const root = document.documentElement;
    root.dataset.fontSize = cfg.fontSize;
    root.dataset.wsSidebar = cfg.sidebarMode;
    window.SmartTechProof?.configure(cfg.proofLevel);

    const bg = cfg.background;
    const activeType = (bg.type === 'custom' && Number(bgVersion || bg.version || 0) <= 0) ? 'default' : bg.type;
    root.dataset.wsBgType = activeType;
    if (activeType === 'builtin') {
      root.dataset.wsBgPreset = bg.value in BUILTIN_BG_LABELS ? bg.value : 'default';
    } else if (activeType === 'gradient') {
      root.dataset.wsBgPreset = bg.value in GRADIENT_LABELS ? bg.value : 'indigo-sky';
    } else {
      delete root.dataset.wsBgPreset;
    }

    if (activeType === 'solid' && /^#[0-9a-f]{6}$/i.test(bg.value)) {
      root.style.setProperty('--ws-bg-solid', bg.value);
    } else {
      root.style.removeProperty('--ws-bg-solid');
    }
    if (activeType === 'custom' && Number(bgVersion || bg.version || 0) > 0) {
      root.style.setProperty('--ws-bg-image', `url("/api/me/background?v=${Number(bgVersion || bg.version)}")`);
    } else {
      root.style.removeProperty('--ws-bg-image');
    }
    const bgSize = bg.fit === 'contain' ? 'contain' : (bg.fit === 'tile' ? 'auto' : 'cover');
    const bgRepeat = bg.fit === 'tile' ? 'repeat' : 'no-repeat';
    const isDark = root.dataset.theme === 'dark';
    root.style.setProperty('--ws-bg-size', bgSize);
    root.style.setProperty('--ws-bg-repeat', bgRepeat);
    root.style.setProperty('--ws-bg-pos', bg.position || 'center');
    root.style.setProperty('--ws-bg-brightness', `${bg.brightness}%`);
    root.style.setProperty('--ws-bg-blur', `${bg.blur}px`);
    root.style.setProperty('--ws-bg-opacity', String((bg.opacity / 100).toFixed(2)));
    root.style.setProperty('--ws-bg-scrim', isDark ? '0.44' : '0.36');

    // Keep persistent background layer div right inside body
    let bgLayer = document.getElementById('wsBgLayer');
    if (!bgLayer && document.body) {
      bgLayer = document.createElement('div');
      bgLayer.id = 'wsBgLayer';
      bgLayer.className = 'ws-bg-layer';
      bgLayer.setAttribute('aria-hidden', 'true');
      document.body.prepend(bgLayer);
    }
    try {
      localStorage.setItem('smarttech-fontSize', cfg.fontSize);
      localStorage.setItem('smarttech-wsSidebar', cfg.sidebarMode);
    } catch { /* ignore */ }
  }

  /** Reorders, pins, hides (never hiding settings/help/notifications/security), and renders personal shortcuts strip in sidebar. */
  function applySidebarNav(rawCfg, { canOpenView, onShortcut }) {
    const cfg = normalizeClientConfig(rawCfg);
    const wrap = document.getElementById('workspaceNav');
    if (!wrap) return;
    const order = cfg.navigation.order || Object.keys(NAV_LABELS);
    const hidden = new Set(cfg.navigation.hidden || []);
    const pinned = new Set(cfg.navigation.pinned || []);
    const btns = new Map();
    for (const btn of wrap.querySelectorAll('button[data-view]')) {
      btns.set(btn.dataset.view, btn);
    }
    // Place pinned first (preserving order), then unpinned
    const orderedKeys = [...new Set([...order, ...btns.keys()])];
    const sorted = [
      ...orderedKeys.filter(k => pinned.has(k)),
      ...orderedKeys.filter(k => !pinned.has(k)),
    ];
    for (const k of sorted) {
      const btn = btns.get(k);
      if (!btn) continue;
      wrap.appendChild(btn);
      const allowed = typeof canOpenView === 'function' ? canOpenView(k) : true;
      btn.hidden = !allowed || hidden.has(k);
      const isPin = pinned.has(k);
      btn.classList.toggle('is-pinned', isPin);
      // Use a subtle monochrome pushpin SVG instead of a colored dot so pinned items never look like unread notifications.
      let pinEl = btn.querySelector('.nav-pin-ico');
      if (isPin) {
        if (!pinEl) {
          pinEl = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          pinEl.setAttribute('class', 'ui-ico nav-pin-ico');
          pinEl.setAttribute('viewBox', '0 0 24 24');
          pinEl.setAttribute('fill', 'none');
          pinEl.setAttribute('stroke', 'currentColor');
          pinEl.setAttribute('stroke-width', '1.8');
          pinEl.setAttribute('stroke-linecap', 'round');
          pinEl.setAttribute('stroke-linejoin', 'round');
          pinEl.setAttribute('aria-hidden', 'true');
          pinEl.innerHTML = '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 1 1 0 0 0 1-1V4a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 1 1 0 0 1 1 1z"/>';
          const badgeEl = btn.querySelector('.nav-badge');
          if (badgeEl) btn.insertBefore(pinEl, badgeEl);
          else btn.appendChild(pinEl);
        }
        const lbl = btn.querySelector('.nav-lbl')?.textContent?.trim() || '';
        btn.title = lbl ? `${lbl} · ${tr('Закреплённый раздел')}` : tr('Закреплённый раздел');
      } else if (pinEl) {
        pinEl.remove();
        btn.removeAttribute('title');
      }
    }

    // Personal shortcuts strip right under workspaceNav
    let scWrap = document.getElementById('wsSidebarShortcuts');
    const shortcuts = (cfg.shortcuts || []).filter(sc => {
      if (String(sc.target).startsWith('action:')) return true;
      if (String(sc.target).startsWith('settings/')) return true;
      return typeof canOpenView === 'function' ? canOpenView(sc.target) : true;
    });
    if (!shortcuts.length) {
      if (scWrap) scWrap.remove();
    } else {
      if (!scWrap) {
        scWrap = document.createElement('div');
        scWrap.id = 'wsSidebarShortcuts';
        scWrap.className = 'ws-side-shortcuts';
        wrap.insertAdjacentElement('afterend', scWrap);
      }
      scWrap.innerHTML = `<div class="ws-side-sc-head">${esc(tr('Быстрый доступ'))}</div>` +
        shortcuts.map(sc => `<button type="button" class="ws-side-sc-btn" data-ws-sc="${esc(sc.target)}" title="${esc(sc.label)}"><svg class="ui-ico ws-side-sc-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2l2.7 5.5 6.1.9-4.4 4.3 1 6-5.4-2.8-5.4 2.8 1-6-4.4-4.3 6.1-.9L12 3.2z"/></svg><span class="nav-lbl">${esc(sc.label)}</span></button>`).join('');
      scWrap.querySelectorAll('[data-ws-sc]').forEach(b => {
        b.onclick = () => onShortcut?.(b.dataset.wsSc);
      });
    }

    // Compact sidebar mode honors personal preference when desktop
    const sidebar = document.getElementById('sidebar');
    if (sidebar && window.innerWidth > 900) {
      document.body.classList.toggle('ws-sidebar-compact', cfg.sidebarMode === 'compact');
    } else {
      document.body.classList.remove('ws-sidebar-compact');
    }
  }

  /** Optimizes uploaded background image on client canvas (max 1600px wide, compressed JPEG <= 1.4MB). */
  async function prepareBackgroundImage(file) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
      throw new Error(tr('Поддерживаются только изображения PNG, JPEG или WebP'));
    }
    if (file.size > 15 * 1024 * 1024) {
      throw new Error(tr('Файл слишком большой: максимум 15 МБ'));
    }
    let src;
    try { src = await createImageBitmap(file); } catch {
      src = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error(tr('Не удалось прочитать изображение')));
          img.src = reader.result;
        };
        reader.onerror = () => reject(new Error(tr('Не удалось прочитать изображение')));
        reader.readAsDataURL(file);
      });
    }
    const maxW = 1600;
    const maxH = 1000;
    const ratio = Math.min(1, maxW / src.width, maxH / src.height);
    const width = Math.max(1, Math.round(src.width * ratio));
    const height = Math.max(1, Math.round(src.height * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(src, 0, 0, width, height);
    src.close?.();
    for (const q of [0.82, 0.72, 0.6, 0.5]) {
      const dataUrl = canvas.toDataURL('image/jpeg', q);
      if (dataUrl.length * 0.75 < 1400 * 1024) {
        return { image: dataUrl, width, height };
      }
    }
    throw new Error(tr('Не удалось уменьшить изображение'));
  }

  /* ==================== Personalized Drag-and-Drop Dashboard ==================== */
  async function renderCustomDashboard(container, host) {
    const {
      S, api, toast, hasPerm, isOverdue, who, project, badge, progBar, dueCell, deadlineCell,
      STATUS_P, PSTAT_CLS, PRIO, PRIO_CLS, btnNewTask, setHeader, fmtDateTime, fmtBytes,
      saveWorkspaceConfig,
    } = host;
    const isCurrent = typeof host.isCurrent === 'function' ? host.isCurrent : () => true;
    const cfg = normalizeClientConfig(S.me?.workspaceConfig, S.me?.backgroundVersion);
    const dashPrefs = S.me?.preferences?.dashboard || {};
    const meId = Number(S.me?.id || 0);

    const isWidgetPermitted = id => {
      if (id === 'projects') return hasPerm('projects');
      if (id === 'team_presence') return hasPerm('team');
      if (id === 'recent_files') return hasPerm('files');
      if (id === 'awaiting_review') return ['super_admin', 'admin', 'manager'].includes(S.me?.access);
      if (id === 'created_by_me') return hasPerm('tasks_manage') || ['super_admin', 'admin', 'manager'].includes(S.me?.access);
      return true;
    };
    const isDashPrefEnabled = id => {
      if (id === 'stats' && dashPrefs.stats === false) return false;
      if (id === 'projects' && dashPrefs.projects === false) return false;
      if (id === 'overdue_tasks' && dashPrefs.deadlines === false) return false;
      if (id === 'team_presence' && dashPrefs.team === false) return false;
      return true;
    };

    const visibleWidgets = cfg.dashboardLayout.widgets.filter(w => w.visible && isWidgetPermitted(w.id) && isDashPrefEnabled(w.id));
    setHeader(
      tr('Обзор'),
      `<div class="hdr-actions">
        <button type="button" class="btn" data-act="nav" data-view="settings/workspace" title="${esc(tr('Настройка рабочего пространства'))}">⚙ ${esc(tr('Настроить'))}</button>
        ${hasPerm('tasks_manage') ? btnNewTask : ''}
      </div>`
    );

    if (!visibleWidgets.length) {
      container.innerHTML = `<div class="panel"><div class="empty">${esc(tr('Все виджеты обзора скрыты.'))} <button type="button" class="link" data-act="nav" data-view="settings/workspace">${esc(tr('Настроить обзор'))}</button></div></div>`;
      return;
    }

    const needFeed = visibleWidgets.some(w => ['notifications', 'recent_files', 'support_requests', 'recent_activity'].includes(w.id));
    let feed = cachedFeedUserId === meId ? cachedFeed : null;
    if (needFeed && (cachedFeedUserId !== meId || !cachedFeed || Date.now() - cachedFeedAt > 30_000)) {
      try {
        feed = await api('GET', '/api/workspace/dashboard-feed');
        cachedFeed = feed;
        cachedFeedUserId = meId;
        cachedFeedAt = Date.now();
      } catch { feed = null; }
      if (!isCurrent() || !container.isConnected) return;
    }

    const scope = dashPrefs.mineOnly
      ? S.tasks.filter(t => Number(t.assigneeId) === meId || (t.coassignees || []).includes(meId) || (t.watchers || []).includes(meId))
      : S.tasks;
    const activeTasks = scope.filter(t => t.status !== 'done' && t.status !== 'cancelled');
    const overdue = activeTasks.filter(isOverdue);
    const myTasks = S.tasks.filter(t => t.status !== 'done' && t.status !== 'cancelled' && (Number(t.assigneeId) === meId || (t.coassignees || []).includes(meId)));
    const createdByMe = S.tasks.filter(t => t.status !== 'done' && t.status !== 'cancelled' && Number(t.createdBy) === meId);
    const awaitingRev = S.tasks.filter(t => t.status !== 'done' && t.status !== 'cancelled' && (
      ['manager_review', 'director_review'].includes(t.approvalStage || 'none')
      || Number(t.submittedCount || 0) > 0
      || t.workflowStatus === 'submitted'
    ));
    const doneCnt = scope.filter(t => t.status === 'done').length;
    const rate = scope.length ? Math.round((doneCnt / scope.length) * 100) : 0;

    const renderWidgetBody = id => {
      switch (id) {
        case 'stats':
          return `<div class="cards ws-stat-cards">
            ${hasPerm('projects') ? `<div class="stat"><div class="v">${S.projects.length}</div><div class="l">${esc(tr('Доступных проектов'))}</div></div>
            <div class="stat"><div class="v">${S.projects.filter(p => p.status === 'active').length}</div><div class="l">${esc(tr('Активных проектов'))}</div></div>` : ''}
            <div class="stat"><div class="v">${activeTasks.length}</div><div class="l">${esc(tr('Открытых задач'))}</div></div>
            <div class="stat"><div class="v ${overdue.length ? 'bad' : ''}">${overdue.length}</div><div class="l">${esc(tr('Просрочено'))}</div></div>
            <div class="stat"><div class="v">${rate}%</div><div class="l">${esc(tr('Задач выполнено'))}</div></div>
          </div>`;
        case 'my_tasks':
          return myTasks.length
            ? `<div class="ws-w-list">${myTasks.slice(0, 6).map(t => `<button type="button" class="ws-w-item" data-act="edit-task" data-id="${t.id}">
                <span class="ws-w-main"><b>${esc(t.title)}</b><span class="sub">${esc(project(t.projectId)?.name || '')}</span></span>
                <span class="ws-w-end">${badge(PRIO[t.priority], PRIO_CLS[t.priority])}${t.due ? `<span class="sub">${esc(t.due.replace('T', ' '))}</span>` : ''}</span>
              </button>`).join('')}</div>`
            : `<div class="empty small">${esc(tr('Нет активных назначенных задач'))}</div>`;
        case 'created_by_me':
          return createdByMe.length
            ? `<div class="ws-w-list">${createdByMe.slice(0, 6).map(t => `<button type="button" class="ws-w-item" data-act="edit-task" data-id="${t.id}">
                <span class="ws-w-main"><b>${esc(t.title)}</b><span class="sub">${esc(project(t.projectId)?.name || '')}</span></span>
                <span class="ws-w-end">${badge(t.status === 'review' ? tr('На проверке') : t.status === 'progress' ? tr('В работе') : tr('К выполнению'), t.status === 'review' ? 'b-warn' : '')}</span>
              </button>`).join('')}</div>`
            : `<div class="empty small">${esc(tr('Нет созданных активных задач'))}</div>`;
        case 'awaiting_review':
          return awaitingRev.length
            ? `<div class="ws-w-list">${awaitingRev.slice(0, 6).map(t => `<button type="button" class="ws-w-item" data-act="edit-task" data-id="${t.id}">
                <span class="ws-w-main"><b>${esc(t.title)}</b><span class="sub">${esc(project(t.projectId)?.name || '')}</span></span>
                <span class="badge b-warn">${Number(t.submittedCount || 1)} ${esc(tr('на проверке'))}</span>
              </button>`).join('')}</div>`
            : `<div class="empty small">${esc(tr('Нет работ, ожидающих проверки'))}</div>`;
        case 'overdue_tasks': {
          const list = activeTasks.filter(t => t.due).sort((a, b) => a.due.localeCompare(b.due)).slice(0, 6);
          return list.length
            ? `<table><tr><th>${esc(tr('Задача'))}</th><th class="col-emp">${esc(tr('Исполнитель'))}</th><th>${esc(tr('Срок'))}</th></tr>
              ${list.map(t => `<tr><td><button type="button" class="link" data-act="edit-task" data-id="${t.id}">${esc(t.title)}</button></td><td class="col-emp">${who(t.assigneeId)}</td><td>${dueCell(t)}</td></tr>`).join('')}</table>`
            : `<div class="empty small">${esc(tr('Нет открытых задач со сроками'))}</div>`;
        }
        case 'projects':
          return S.projects.length
            ? `<table><tr><th>${esc(tr('Проект'))}</th><th>${esc(tr('Статус'))}</th><th>${esc(tr('Дедлайн'))}</th><th class="w-180">${esc(tr('Прогресс'))}</th></tr>
              ${S.projects.slice(0, 6).map(p => `<tr><td><button type="button" class="link" data-act="open-project" data-id="${p.id}">${esc(p.name)}</button><div class="sub">${esc(p.client)}</div></td><td>${badge(STATUS_P[p.status], PSTAT_CLS[p.status])}</td><td>${deadlineCell(p)}</td><td>${progBar(host.progress(p.id))}</td></tr>`).join('')}</table>`
            : `<div class="empty small">${esc(tr('Проектов пока нет'))}</div>`;
        case 'calendar': {
          const upcoming = activeTasks.filter(t => t.due).sort((a, b) => a.due.localeCompare(b.due)).slice(0, 6);
          return upcoming.length
            ? `<div class="ws-cal-mini">${upcoming.map(t => `<button type="button" class="ws-cal-row ${isOverdue(t) ? 'is-overdue' : ''}" data-act="edit-task" data-id="${t.id}">
                <span class="ws-cal-dt">${esc(t.due.replace('T', ' '))}</span>
                <span class="ws-cal-t">${esc(t.title)}</span>
              </button>`).join('')}</div>`
            : `<div class="empty small">${esc(tr('Нет ближайших дедлайнов'))}</div>`;
        }
        case 'notifications': {
          const list = feed?.notifications || [];
          return list.length
            ? `<div class="ws-w-list">${list.map(n => `<button type="button" class="ws-w-item ${n.readAt ? '' : 'is-unread'}" data-ws-notif-url="${esc(n.targetUrl || '')}">
                <span class="ws-w-main"><b>${esc(n.title)}</b>${n.body ? `<span class="sub">${esc(n.body.slice(0, 90))}</span>` : ''}</span>
                <span class="sub">${esc(fmtDateTime(n.createdAt))}</span>
              </button>`).join('')}</div>`
            : `<div class="empty small">${esc(tr('Новых уведомлений нет'))}</div>`;
        }
        case 'team_presence': {
          const users = (S.users || []).filter(u => u.active).slice(0, 7);
          return users.length
            ? `<table><tr><th>${esc(tr('Сотрудник'))}</th><th>${esc(tr('Открыто'))}</th><th>${esc(tr('Просрочено'))}</th></tr>
              ${users.map(u => {
                const ts = S.tasks.filter(t => t.status !== 'done' && t.assigneeId === u.id);
                return `<tr><td>${who(u.id)}</td><td>${ts.length}</td><td>${ts.filter(isOverdue).length || '—'}</td></tr>`;
              }).join('')}</table>`
            : `<div class="empty small">${esc(tr('Нет сотрудников'))}</div>`;
        }
        case 'recent_files': {
          const list = feed?.recentFiles || [];
          return list.length
            ? `<div class="ws-w-list">${list.map(f => `<button type="button" class="ws-w-item" data-act="nav" data-view="files">
                <span class="ws-w-main"><b>📎 ${esc(f.name)}</b><span class="sub">${esc(fmtBytes(f.sizeBytes || 0))}</span></span>
                <span class="sub">${esc(fmtDateTime(f.createdAt))}</span>
              </button>`).join('')}</div>`
            : `<div class="empty small">${esc(tr('Загруженных файлов пока нет'))}</div>`;
        }
        case 'support_requests': {
          const list = feed?.supportRequests || [];
          return list.length
            ? `<div class="ws-w-list">${list.map(r => `<button type="button" class="ws-w-item" data-act="nav" data-view="support">
                <span class="ws-w-main"><b>${esc(r.subject)}</b><span class="sub">${esc(fmtDateTime(r.createdAt))}</span></span>
                <span class="badge b-mute">${esc(r.status)}</span>
              </button>`).join('')}</div>`
            : `<div class="empty small">${esc(tr('Обращений в поддержку нет'))}</div>`;
        }
        case 'quick_actions':
          return `<div class="ws-quick-grid">
            ${hasPerm('tasks_manage') ? `<button type="button" class="btn primary sm" data-act="new-task">+ ${esc(tr('Задача'))}</button>` : ''}
            ${hasPerm('tasks_manage') ? `<button type="button" class="btn sm" data-act="new-ticket">+ ${esc(tr('Заявка'))}</button>` : ''}
            <button type="button" class="btn sm" data-act="nav" data-view="mine">✓ ${esc(tr('Мои задачи'))}</button>
            <button type="button" class="btn sm" data-act="nav" data-view="board">📋 ${esc(tr('Доска задач'))}</button>
            ${hasPerm('files') ? `<button type="button" class="btn sm" data-act="nav" data-view="files">📎 ${esc(tr('Файлы'))}</button>` : ''}
            <button type="button" class="btn sm" data-act="nav" data-view="support">💬 ${esc(tr('Поддержка'))}</button>
            <button type="button" class="btn sm" data-act="nav" data-view="settings/workspace">⚙ ${esc(tr('Настройка пространства'))}</button>
          </div>`;
        case 'recent_activity': {
          const list = feed?.recentActivity || [];
          return list.length
            ? `<div class="ws-w-list">${list.map(ev => `<button type="button" class="ws-w-item" data-act="edit-task" data-id="${ev.taskId}">
                <span class="ws-w-main"><b>${esc(ev.taskTitle)}</b><span class="sub">${esc(ev.actorName || '—')} · ${esc(ev.note || ev.eventType)}</span></span>
                <span class="sub">${esc(fmtDateTime(ev.createdAt))}</span>
              </button>`).join('')}</div>`
            : `<div class="empty small">${esc(tr('Последней активности пока нет'))}</div>`;
        }
        default: return '';
      }
    };

    const hiddenWidgets = cfg.dashboardLayout.widgets.filter(w => !w.visible && isWidgetPermitted(w.id));
    container.innerHTML = `
      <div class="ws-dash-grid" id="wsDashGrid">
        ${visibleWidgets.map(w => {
          const meta = WIDGET_META[w.id] || { label: w.id, icon: '•' };
          return `<section class="panel ws-widget ws-size-${w.size}" draggable="true" data-ws-widget="${w.id}">
            <div class="ws-widget-head">
              <h2><span class="ws-drag-handle" aria-hidden="true" title="${esc(tr('Перетащите для изменения порядка'))}">⋮⋮</span> ${meta.icon} ${esc(tr(meta.label))}</h2>
              <div class="ws-widget-tools">
                <button type="button" class="link" data-ws-wmove="up" data-wid="${w.id}" title="${esc(tr('Выше'))}" aria-label="${esc(tr('Выше'))}">↑</button>
                <button type="button" class="link" data-ws-wmove="down" data-wid="${w.id}" title="${esc(tr('Ниже'))}" aria-label="${esc(tr('Ниже'))}">↓</button>
                <button type="button" class="link" data-ws-wsize="${w.id}" title="${esc(tr('Размер'))}" aria-label="${esc(tr('Размер'))}">⤢</button>
                <button type="button" class="link" data-ws-whide="${w.id}" title="${esc(tr('Скрыть виджет'))}" aria-label="${esc(tr('Скрыть виджет'))}">×</button>
              </div>
            </div>
            <div class="ws-widget-body">${renderWidgetBody(w.id)}</div>
          </section>`;
        }).join('')}
      </div>
      ${hiddenWidgets.length ? `<div class="ws-dash-restore">
        <span class="sub">${esc(tr('Скрытые виджеты'))}:</span>
        ${hiddenWidgets.map(w => `<button type="button" class="btn sm" data-ws-wshow="${w.id}">+ ${esc(tr(WIDGET_META[w.id]?.label || w.id))}</button>`).join('')}
      </div>` : ''}`;

    const persistWidgets = async nextWidgets => {
      cfg.dashboardLayout.widgets = nextWidgets;
      if (S.me) S.me.workspaceConfig = clone(cfg);
      try {
        await saveWorkspaceConfig({ dashboardLayout: { widgets: nextWidgets } });
      } catch (err) { toast(err.message, true); }
    };

    const reorderByIds = async (fromId, toId) => {
      if (!fromId || !toId || fromId === toId) return;
      const list = clone(cfg.dashboardLayout.widgets);
      const fi = list.findIndex(x => x.id === fromId);
      const ti = list.findIndex(x => x.id === toId);
      if (fi < 0 || ti < 0) return;
      const [moved] = list.splice(fi, 1);
      list.splice(ti, 0, moved);
      await persistWidgets(list);
      renderCustomDashboard(container, host);
    };

    let dragId = null;
    container.querySelectorAll('[data-ws-widget]').forEach(el => {
      el.addEventListener('dragstart', e => {
        dragId = el.dataset.wsWidget;
        el.classList.add('is-dragging');
        e.dataTransfer?.setData('text/plain', dragId);
      });
      el.addEventListener('dragend', () => el.classList.remove('is-dragging'));
      el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('is-drop-target'); });
      el.addEventListener('dragleave', () => el.classList.remove('is-drop-target'));
      el.addEventListener('drop', async e => {
        e.preventDefault();
        el.classList.remove('is-drop-target');
        const from = dragId || e.dataTransfer?.getData('text/plain');
        await reorderByIds(from, el.dataset.wsWidget);
      });
    });

    container.querySelectorAll('[data-ws-wmove]').forEach(btn => {
      btn.onclick = async () => {
        const wid = btn.dataset.wid;
        const dir = btn.dataset.wsWmove;
        const visIds = visibleWidgets.map(w => w.id);
        const idx = visIds.indexOf(wid);
        const targetId = dir === 'up' ? visIds[idx - 1] : visIds[idx + 1];
        if (targetId) await reorderByIds(wid, targetId);
      };
    });
    container.querySelectorAll('[data-ws-wsize]').forEach(btn => {
      btn.onclick = async () => {
        const wid = btn.dataset.wsWsize;
        const order = ['sm', 'md', 'lg', 'full'];
        const list = clone(cfg.dashboardLayout.widgets);
        const item = list.find(x => x.id === wid);
        if (!item) return;
        item.size = order[(order.indexOf(item.size) + 1) % order.length];
        await persistWidgets(list);
        renderCustomDashboard(container, host);
      };
    });
    container.querySelectorAll('[data-ws-whide]').forEach(btn => {
      btn.onclick = async () => {
        const list = clone(cfg.dashboardLayout.widgets);
        const item = list.find(x => x.id === btn.dataset.wsWhide);
        if (!item) return;
        item.visible = false;
        await persistWidgets(list);
        renderCustomDashboard(container, host);
      };
    });
    container.querySelectorAll('[data-ws-wshow]').forEach(btn => {
      btn.onclick = async () => {
        const list = clone(cfg.dashboardLayout.widgets);
        const item = list.find(x => x.id === btn.dataset.wsWshow);
        if (!item) return;
        item.visible = true;
        await persistWidgets(list);
        renderCustomDashboard(container, host);
      };
    });
    container.querySelectorAll('[data-ws-notif-url]').forEach(btn => {
      btn.onclick = () => {
        const u = btn.dataset.wsNotifUrl;
        if (u && u.startsWith('/#')) location.hash = u.slice(2);
        else document.getElementById('notifBellBtn')?.click();
      };
    });
  }

  /* ==================== Live Mini Workspace Preview (CSP-safe CSSOM) ==================== */
  function bgSummaryLabel(bg) {
    if (!bg || bg.type === 'default') return tr('По умолчанию');
    if (bg.type === 'solid') return `${tr('Сплошной цвет')} (${String(bg.value || '').toUpperCase()})`;
    if (bg.type === 'gradient') return tr(GRADIENT_LABELS[bg.value] || bg.value);
    if (bg.type === 'builtin') return tr(BUILTIN_BG_LABELS[bg.value] || bg.value);
    if (bg.type === 'custom') return tr('Своё изображение');
    return tr('По умолчанию');
  }

  function applyPreviewElement(el, rawBg, { bgVersion = 0 } = {}) {
    if (!el) return;
    const bg = rawBg || DEFAULT_WS_CONFIG.background;
    const ver = Number(bgVersion || bg.version || 0);
    const activeType = (bg.type === 'custom' && ver <= 0) ? 'default' : (bg.type || 'default');
    el.dataset.lpType = activeType;
    if (activeType === 'builtin' || activeType === 'gradient') {
      el.dataset.lpPreset = bg.value || 'default';
    } else {
      delete el.dataset.lpPreset;
    }
    if (activeType === 'solid' && /^#[0-9a-f]{6}$/i.test(bg.value)) {
      el.style.setProperty('--ws-lp-solid', bg.value);
    } else {
      el.style.removeProperty('--ws-lp-solid');
    }
    if (activeType === 'custom' && ver > 0) {
      el.style.setProperty('--ws-lp-image', `url("/api/me/background?v=${ver}")`);
    } else {
      el.style.removeProperty('--ws-lp-image');
    }
    const fit = bg.fit || 'cover';
    el.style.setProperty('--ws-lp-size', fit === 'contain' ? 'contain' : (fit === 'tile' ? 'auto' : 'cover'));
    el.style.setProperty('--ws-lp-repeat', fit === 'tile' ? 'repeat' : 'no-repeat');
    el.style.setProperty('--ws-lp-pos', bg.position || 'center');
    el.style.setProperty('--ws-lp-bright', `${Math.max(60, Math.min(140, Number(bg.brightness ?? 100)))}%`);
    el.style.setProperty('--ws-lp-blur', `${Math.max(0, Math.min(16, Number(bg.blur ?? 0)))}px`);
    el.style.setProperty('--ws-lp-opacity', String((Math.max(10, Math.min(100, Number(bg.opacity ?? 100))) / 100).toFixed(2)));
  }

  function renderMiniWorkspacePreview(wsCfg, { compact = false, userName = '' } = {}) {
    const cfg = normalizeClientConfig(wsCfg, wsCfg?.background?.version || 0);
    const activeType = (cfg.background.type === 'custom' && Number(cfg.background.version || 0) <= 0) ? 'default' : cfg.background.type;
    const presetAttr = (activeType === 'builtin' || activeType === 'gradient') ? ` data-lp-preset="${esc(cfg.background.value)}"` : '';
    const sampleNav = ['dashboard', 'mine', 'board', 'projects'].slice(0, compact ? 3 : 4);
    return `<div class="ws-live-preview${compact ? ' is-compact' : ''}" data-lp-type="${esc(activeType)}"${presetAttr} aria-label="${esc(tr('Предпросмотр рабочего пространства'))}">
      <div class="ws-lp-bg" aria-hidden="true"></div>
      <div class="ws-lp-shell">
        <div class="ws-lp-side">
          <div class="ws-lp-brand">SmartTech</div>
          ${sampleNav.map((k, i) => `<div class="ws-lp-nav-it${i === 0 ? ' is-active' : ''}">${esc(tr(NAV_LABELS[k] || k))}</div>`).join('')}
        </div>
        <div class="ws-lp-main">
          <div class="ws-lp-top">
            <b>${esc(userName || tr('Обзор'))}</b>
            <span class="ws-lp-badge">${esc(tr('Предпросмотр'))}</span>
          </div>
          <div class="ws-lp-cards">
            <div class="ws-lp-card"><b>12</b><span>${esc(tr('Открытых задач'))}</span></div>
            <div class="ws-lp-card"><b>4</b><span>${esc(tr('Проекты'))}</span></div>
            <div class="ws-lp-card"><b>92%</b><span>${esc(tr('Задач выполнено'))}</span></div>
          </div>
          <div class="ws-lp-list">
            <div class="ws-lp-row"><span>${esc(tr('Мои задачи'))}</span><i>14:00</i></div>
          </div>
        </div>
      </div>
    </div>`;
  }

  /* ==================== Reusable Background Studio (Profile → Appearance) ==================== */
  async function renderBackgroundStudio(container, host) {
    const { S, api, toast, applyAllPrefs } = host;
    container.innerHTML = `<div class="panel empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`;
    let data;
    try {
      data = await api('GET', '/api/me/workspace-config');
    } catch (err) {
      container.innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
      return;
    }

    let savedBg = clone(normalizeClientConfig(data.workspaceConfig, data.backgroundVersion).background);
    let draftBg = clone(savedBg);
    let bgVersion = Number(data.backgroundVersion || 0);
    let savedWs = clone(normalizeClientConfig(data.workspaceConfig, bgVersion));
    let previewOn = true;
    let dirty = false;

    const applyToApp = useDraft => {
      const targetBg = useDraft ? draftBg : savedBg;
      const merged = { ...clone(savedWs), background: { ...targetBg, version: bgVersion } };
      applyWorkspacePrefs(merged, bgVersion);
    };

    const paint = () => {
      const allowedBuiltin = Array.isArray(data.builtinBackgrounds) && data.builtinBackgrounds.length
        ? data.builtinBackgrounds
        : Object.keys(BUILTIN_BG_LABELS);
      const scenicList = SCENIC_BG_IDS.filter(id => allowedBuiltin.includes(id));
      const softList = allowedBuiltin.filter(id => id !== 'default' && !SCENIC_BG_IDS.includes(id));
      const hasImageScale = draftBg.type === 'custom' || (draftBg.type === 'builtin' && SCENIC_BG_IDS.includes(draftBg.value));

      container.innerHTML = `
        <section class="panel" id="wsBgStudio">
          <div class="ws-bg-studio-head">
            <div>
              <h2>${esc(tr('Настройка фона'))}</h2>
              <div class="sub">${esc(tr('Фон применяется ко всему рабочему пространству и синхронизируется между устройствами.'))}</div>
            </div>
            <div class="hdr-actions">
              <button type="button" class="btn sm ws-preview-pill" id="wsBgPreviewBtn" aria-pressed="${previewOn}">${previewOn ? '👁 ' : ''}${esc(tr('Предпросмотр'))}</button>
              <button type="button" class="btn sm" id="wsBgResetBtn">${esc(tr('Сбросить фон'))}</button>
              <button type="button" class="btn sm" id="wsBgCancelBtn" ${dirty ? '' : 'disabled'}>${esc(tr('Отмена'))}</button>
              <button type="button" class="btn sm primary" id="wsBgSaveBtn" ${dirty ? '' : 'disabled'}>${esc(tr('Сохранить'))}</button>
            </div>
          </div>

          <div id="wsBgPreviewSlot" class="mb-12">
            ${renderMiniWorkspacePreview({ ...savedWs, background: { ...draftBg, version: bgVersion } }, { userName: S?.me?.name || '' })}
          </div>

          <div class="seg ws-bg-tabs" role="group">
            ${[['default', 'По умолчанию'], ['solid', 'Сплошной цвет'], ['gradient', 'Градиенты'], ['builtin', 'Галерея фонов'], ['custom', 'Своё изображение']].map(([k, lbl]) =>
              `<button type="button" data-ws-bg-tab="${k}" aria-pressed="${draftBg.type === k}">${esc(tr(lbl))}</button>`
            ).join('')}
          </div>

          <div class="ws-bg-options mt-8">
            ${draftBg.type === 'solid' ? `<div class="ws-bg-swatches">
              ${(data.solidPresets || SOLID_PRESETS).map(hex => `<button type="button" class="ws-solid-dot ${draftBg.value === hex ? 'is-active' : ''}" data-ws-solid="${hex}" title="${hex}">${hex.toUpperCase()}</button>`).join('')}
              <input type="color" id="wsBgSolidInp" value="${/^#[0-9a-f]{6}$/i.test(draftBg.value) ? draftBg.value : '#f4f6fa'}" aria-label="${esc(tr('Свой цвет'))}">
            </div>` : ''}
            ${draftBg.type === 'gradient' ? `<div class="ws-bg-grid">
              ${(data.gradientPresets || Object.keys(GRADIENT_LABELS)).map(g => `<button type="button" class="ws-bg-tile ws-grad-${g} ${draftBg.value === g ? 'is-active' : ''}" data-ws-grad="${g}"><span>${esc(tr(GRADIENT_LABELS[g] || g))}</span></button>`).join('')}
            </div>` : ''}
            ${draftBg.type === 'builtin' ? `
              ${scenicList.length ? `<div class="ws-bg-grid mb-8">
                ${scenicList.map(b => `<button type="button" class="ws-bg-tile ws-builtin-${b} ${draftBg.value === b ? 'is-active' : ''}" data-ws-builtin="${b}"><span>${esc(tr(BUILTIN_BG_LABELS[b] || b))}</span></button>`).join('')}
              </div>` : ''}
              ${softList.length ? `<div class="ws-bg-grid">
                ${softList.map(b => `<button type="button" class="ws-bg-tile ws-builtin-${b} ${draftBg.value === b ? 'is-active' : ''}" data-ws-builtin="${b}"><span>${esc(tr(BUILTIN_BG_LABELS[b] || b))}</span></button>`).join('')}
              </div>` : ''}
            ` : ''}
            ${draftBg.type === 'custom' ? `<div class="hdr-actions">
              <label class="btn sm primary" for="wsBgFileInp">${esc(tr(bgVersion ? 'Заменить изображение' : 'Загрузить изображение'))}</label>
              <input type="file" id="wsBgFileInp" accept="image/png,image/jpeg,image/webp" hidden>
              ${bgVersion ? `<button type="button" class="btn sm danger-ghost" id="wsBgRemoveBtn">${esc(tr('Удалить фон'))}</button>` : ''}
              <span class="sub">${esc(tr('PNG, JPEG или WebP · автооптимизация до 1600 px · зашифрованное хранение'))}</span>
            </div>` : ''}
          </div>

          <div class="ws-bg-controls-grid mt-12">
            <label>${esc(tr('Масштабирование'))}
              <select id="wsBgFitSel" ${hasImageScale ? '' : ''}>
                ${BG_FIT_OPTIONS.map(([k, l]) => `<option value="${k}" ${(draftBg.fit || 'cover') === k ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}
              </select>
            </label>
            <label>${esc(tr('Позиция изображения'))}
              <select id="wsBgPosSel">
                ${BG_POS_OPTIONS.map(([k, l]) => `<option value="${k}" ${(draftBg.position || 'center') === k ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}
              </select>
            </label>
          </div>

          <div class="ws-bg-sliders mt-12">
            <label>${esc(tr('Яркость'))}: <b>${draftBg.brightness}%</b>
              <input type="range" id="wsBgBright" min="60" max="140" value="${draftBg.brightness}">
            </label>
            <label>${esc(tr('Размытие'))}: <b>${draftBg.blur}px</b>
              <input type="range" id="wsBgBlur" min="0" max="16" value="${draftBg.blur}">
            </label>
            <label>${esc(tr('Непрозрачность наложения'))}: <b>${draftBg.opacity}%</b>
              <input type="range" id="wsBgOpacity" min="10" max="100" value="${draftBg.opacity}">
            </label>
          </div>
        </section>`;

      const syncPreview = () => {
        applyPreviewElement(container.querySelector('.ws-live-preview'), draftBg, { bgVersion });
        applyToApp(previewOn);
      };
      syncPreview();

      container.querySelector('#wsBgPreviewBtn')?.addEventListener('click', () => {
        previewOn = !previewOn;
        paint();
      });
      container.querySelector('#wsBgCancelBtn')?.addEventListener('click', () => {
        draftBg = clone(savedBg);
        dirty = false;
        previewOn = true;
        applyToApp(false);
        paint();
      });
      container.querySelector('#wsBgResetBtn')?.addEventListener('click', async () => {
        try {
          if (bgVersion > 0) {
            await api('DELETE', '/api/me/background');
            bgVersion = 0;
          }
          const nextBg = { type: 'default', value: 'default', brightness: 100, blur: 0, opacity: 100, fit: 'cover', position: 'center' };
          const r = await api('PUT', '/api/me/workspace-config', { background: nextBg });
          savedWs = clone(r.workspaceConfig);
          savedBg = clone(r.workspaceConfig.background);
          draftBg = clone(savedBg);
          dirty = false;
          if (S?.me) { S.me.workspaceConfig = r.workspaceConfig; S.me.backgroundVersion = 0; }
          applyAllPrefs?.(null, r.workspaceConfig, 0);
          toast(tr('Фон сброшен по умолчанию'));
          paint();
        } catch (err) { toast(err.message, true); }
      });
      container.querySelector('#wsBgSaveBtn')?.addEventListener('click', async () => {
        try {
          const r = await api('PUT', '/api/me/workspace-config', {
            background: {
              type: draftBg.type,
              value: draftBg.value,
              brightness: draftBg.brightness,
              blur: draftBg.blur,
              opacity: draftBg.opacity,
              fit: draftBg.fit || 'cover',
              position: draftBg.position || 'center',
            },
          });
          savedWs = clone(r.workspaceConfig);
          savedBg = clone(r.workspaceConfig.background);
          draftBg = clone(savedBg);
          dirty = false;
          if (S?.me) { S.me.workspaceConfig = r.workspaceConfig; S.me.preferencesStored = true; }
          applyAllPrefs?.(r.preferences, r.workspaceConfig, bgVersion);
          toast(tr('Фон сохранён'));
          paint();
        } catch (err) { toast(err.message, true); }
      });

      container.querySelectorAll('[data-ws-bg-tab]').forEach(b => b.onclick = () => {
        const t = b.dataset.wsBgTab;
        draftBg.type = t;
        if (t === 'default') draftBg.value = 'default';
        else if (t === 'solid' && !/^#[0-9a-f]{6}$/i.test(draftBg.value)) draftBg.value = SOLID_PRESETS[0];
        else if (t === 'gradient' && !(draftBg.value in GRADIENT_LABELS)) draftBg.value = 'indigo-sky';
        else if (t === 'builtin' && !(draftBg.value in BUILTIN_BG_LABELS)) draftBg.value = SCENIC_BG_IDS[0];
        else if (t === 'custom') draftBg.value = 'custom';
        dirty = true;
        previewOn = true;
        paint();
      });
      container.querySelectorAll('[data-ws-solid]').forEach(b => b.onclick = () => {
        draftBg.value = b.dataset.wsSolid; dirty = true; previewOn = true; paint();
      });
      container.querySelector('#wsBgSolidInp')?.addEventListener('input', e => {
        draftBg.value = e.target.value; dirty = true;
        const sv = container.querySelector('#wsBgSaveBtn'), cn = container.querySelector('#wsBgCancelBtn');
        if (sv) sv.disabled = false;
        if (cn) cn.disabled = false;
        syncPreview();
      });
      container.querySelectorAll('[data-ws-grad]').forEach(b => b.onclick = () => {
        draftBg.value = b.dataset.wsGrad; dirty = true; previewOn = true; paint();
      });
      container.querySelectorAll('[data-ws-builtin]').forEach(b => b.onclick = () => {
        draftBg.value = b.dataset.wsBuiltin; dirty = true; previewOn = true; paint();
      });
      container.querySelector('#wsBgFileInp')?.addEventListener('change', async e => {
        const f = e.target.files?.[0];
        e.target.value = '';
        if (!f) return;
        try {
          const payload = await prepareBackgroundImage(f);
          const res = await api('PUT', '/api/me/background', payload);
          bgVersion = Number(res.backgroundVersion || 1);
          savedBg = clone({ ...res.background, version: bgVersion });
          draftBg = clone(savedBg);
          savedWs.background = clone(savedBg);
          dirty = false;
          if (S?.me) { S.me.backgroundVersion = bgVersion; S.me.workspaceConfig = clone(savedWs); }
          applyAllPrefs?.(null, savedWs, bgVersion);
          toast(tr('Фон обновлён'));
          paint();
        } catch (err) { toast(err.message, true); }
      });
      container.querySelector('#wsBgRemoveBtn')?.addEventListener('click', async () => {
        try {
          const res = await api('DELETE', '/api/me/background');
          bgVersion = 0;
          savedBg = clone({ ...res.background, version: 0 });
          draftBg = clone(savedBg);
          savedWs.background = clone(savedBg);
          dirty = false;
          if (S?.me) { S.me.backgroundVersion = 0; S.me.workspaceConfig = clone(savedWs); }
          applyAllPrefs?.(null, savedWs, 0);
          toast(tr('Фон удалён'));
          paint();
        } catch (err) { toast(err.message, true); }
      });
      container.querySelector('#wsBgFitSel')?.addEventListener('change', e => {
        draftBg.fit = e.target.value; dirty = true;
        const sv = container.querySelector('#wsBgSaveBtn'), cn = container.querySelector('#wsBgCancelBtn');
        if (sv) sv.disabled = false;
        if (cn) cn.disabled = false;
        syncPreview();
      });
      container.querySelector('#wsBgPosSel')?.addEventListener('change', e => {
        draftBg.position = e.target.value; dirty = true;
        const sv = container.querySelector('#wsBgSaveBtn'), cn = container.querySelector('#wsBgCancelBtn');
        if (sv) sv.disabled = false;
        if (cn) cn.disabled = false;
        syncPreview();
      });
      ['wsBgBright', 'wsBgBlur', 'wsBgOpacity'].forEach(id => {
        const el = container.querySelector(`#${id}`);
        if (!el) return;
        el.addEventListener('input', () => {
          const key = id === 'wsBgBright' ? 'brightness' : (id === 'wsBgBlur' ? 'blur' : 'opacity');
          draftBg[key] = Number(el.value);
          dirty = true;
          const b = el.closest('label')?.querySelector('b');
          if (b) b.textContent = id === 'wsBgBlur' ? `${el.value}px` : `${el.value}%`;
          const sv = container.querySelector('#wsBgSaveBtn'), cn = container.querySelector('#wsBgCancelBtn');
          if (sv) sv.disabled = false;
          if (cn) cn.disabled = false;
          syncPreview();
        });
      });
    };

    paint();
  }

  /* ==================== Workspace Customization Studio (Settings → Workspace) ==================== */
  async function renderCustomizerStudio(container, host) {
    const { S, api, toast, applyAllPrefs, canOpenView, onRestartOnboarding, onOpenAppearance } = host;
    container.innerHTML = `<div class="panel empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`;
    let data;
    try {
      data = await api('GET', '/api/me/workspace-config');
    } catch (err) {
      container.innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
      return;
    }

    let originalPrefs = clone(data.preferences);
    let originalWs = clone(normalizeClientConfig(data.workspaceConfig, data.backgroundVersion));
    if (host.isCurrent && (!host.isCurrent() || !container.isConnected)) return;
    let draftPrefs = clone(data.preferences);
    let draftWs = clone(originalWs);
    let bgVersion = Number(data.backgroundVersion || 0);
    let history = [];
    let dirty = false;
    let previewOn = true;

    const pushUndo = () => {
      history.push({ prefs: clone(draftPrefs), ws: clone(draftWs) });
      if (history.length > 20) history.shift();
      dirty = true;
    };

    const previewLive = (useDraft = previewOn) => {
      const pTarget = useDraft ? draftPrefs : originalPrefs;
      const wTarget = useDraft ? draftWs : originalWs;
      applyWorkspacePrefs(wTarget, bgVersion);
      if (window.AppI18n) {
        if (window.AppI18n.themeChoice !== pTarget.theme) window.AppI18n.setTheme(pTarget.theme);
        window.AppI18n.setLayout('accent', pTarget.accent);
        window.AppI18n.setLayout('density', pTarget.density);
        window.AppI18n.setLayout('width', pTarget.contentWidth);
      }
      applySidebarNav(wTarget, { canOpenView, onShortcut: host.onShortcut });
    };

    const moveInOrder = (arr, fromId, toId) => {
      if (!fromId || !toId || fromId === toId) return false;
      const fi = arr.indexOf(fromId);
      const ti = arr.indexOf(toId);
      if (fi < 0 || ti < 0) return false;
      const [moved] = arr.splice(fi, 1);
      arr.splice(ti, 0, moved);
      return true;
    };

    const paint = () => {
      const accents = [['blue', 'Синий'], ['violet', 'Фиолетовый'], ['green', 'Зелёный'], ['teal', 'Бирюзовый'], ['orange', 'Оранжевый'], ['rose', 'Малиновый']];
      const allowedNav = (data.availableNavSections || Object.keys(NAV_LABELS)).filter(key => key !== 'mail' || canOpenView('mail'));
      const allowedWidgets = data.availableWidgets || Object.keys(WIDGET_META);
      const visibleNav = draftWs.navigation.order.filter(id => allowedNav.includes(id) && !draftWs.navigation.hidden.includes(id));
      const hiddenNav = draftWs.navigation.order.filter(id => allowedNav.includes(id) && draftWs.navigation.hidden.includes(id));

      container.innerHTML = `
        <div class="ws-studio">
          <div class="ws-studio-sticky">
            <div>
              <h2>${esc(tr('Настройка рабочего пространства'))}</h2>
              <div class="sub">${esc(tr('Перетаскивайте разделы меню и виджеты, чтобы настроить личный интерфейс.'))}</div>
            </div>
            <div class="hdr-actions">
              <button type="button" class="btn sm ws-preview-pill" id="wsPreviewBtn" aria-pressed="${previewOn}">${previewOn ? '👁 ' : ''}${esc(tr('Предпросмотр'))}</button>
              <button type="button" class="btn sm" id="wsUndoBtn" ${history.length ? '' : 'disabled'}>↩ ${esc(tr('Отменить шаг'))}</button>
              <button type="button" class="btn sm" id="wsResetBtn">${esc(tr('Сбросить по умолчанию'))}</button>
              <button type="button" class="btn sm" id="wsCancelBtn" ${dirty ? '' : 'disabled'}>${esc(tr('Отмена'))}</button>
              <button type="button" class="btn sm primary" id="wsSaveBtn" ${dirty ? '' : 'disabled'}>${esc(tr('Сохранить'))}</button>
            </div>
          </div>

          <section class="panel">
            <div class="ws-bg-summary-row">
              <div class="ws-bg-summary-meta">
                <h3>${esc(tr('Фон и предпросмотр'))}</h3>
                <div class="sub">${esc(tr('Текущий фон'))}: <b>${esc(bgSummaryLabel(draftWs.background))}</b></div>
                <div class="hdr-actions mt-4">
                  <button type="button" class="btn sm" id="wsOpenAppearanceBtn">🎨 ${esc(tr('Изменить фон в «Оформлении»'))}</button>
                </div>
              </div>
              ${renderMiniWorkspacePreview({ ...draftWs, background: { ...draftWs.background, version: bgVersion } }, { compact: true, userName: S?.me?.name || '' })}
            </div>
          </section>

          <section class="panel">
            <div class="cl-head"><h3>${esc(tr('Шаблоны рабочего пространства'))}</h3>
              <span class="badge b-mute">${esc(tr('Рекомендуемый'))}: ${esc(tr(TEMPLATE_META[data.recommendedTemplate]?.label || 'Стандартное'))}</span>
            </div>
            <div class="ws-tpl-grid">
              ${(data.templates || []).map(t => {
                const isActive = draftWs.template === t.id;
                const isRec = data.recommendedTemplate === t.id;
                return `<button type="button" class="ws-tpl-card ${isActive ? 'is-active' : ''}" data-ws-tpl="${t.id}">
                  <div class="ws-tpl-top"><span>${TEMPLATE_META[t.id]?.icon || '✨'} <b>${esc(tr(TEMPLATE_META[t.id]?.label || t.label))}</b></span>
                    ${isRec ? `<span class="badge b-ok">${esc(tr('Рекомендуем'))}</span>` : ''}</div>
                  <div class="sub">${esc(tr(TEMPLATE_META[t.id]?.desc || t.description))}</div>
                </button>`;
              }).join('')}
            </div>
          </section>

          <section class="panel">
            <h3>${esc(tr('Тема, акцент, шрифт и плотность'))}</h3>
            <div class="ws-studio-grid">
              <label>${esc(tr('Тема'))}
                <select id="wsThemeSel">
                  <option value="light" ${draftPrefs.theme === 'light' ? 'selected' : ''}>${esc(tr('Светлая'))}</option>
                  <option value="dark" ${draftPrefs.theme === 'dark' ? 'selected' : ''}>${esc(tr('Тёмная'))}</option>
                  <option value="system" ${draftPrefs.theme === 'system' ? 'selected' : ''}>${esc(tr('Как в системе'))}</option>
                </select>
              </label>
              <label>${esc(tr('Размер шрифта'))}
                <select id="wsFontSel">
                  <option value="small" ${draftWs.fontSize === 'small' ? 'selected' : ''}>${esc(tr('Мелкий'))}</option>
                  <option value="normal" ${draftWs.fontSize === 'normal' ? 'selected' : ''}>${esc(tr('Обычный'))}</option>
                  <option value="large" ${draftWs.fontSize === 'large' ? 'selected' : ''}>${esc(tr('Крупный'))}</option>
                </select>
              </label>
              <label>${esc(tr('Плотность'))}
                <select id="wsDensitySel">
                  <option value="comfortable" ${draftPrefs.density === 'comfortable' ? 'selected' : ''}>${esc(tr('Обычная'))}</option>
                  <option value="compact" ${draftPrefs.density === 'compact' ? 'selected' : ''}>${esc(tr('Компактная'))}</option>
                </select>
              </label>
              <label>${esc(tr('Боковое меню'))}
                <select id="wsSidebarSel">
                  <option value="expanded" ${draftWs.sidebarMode === 'expanded' ? 'selected' : ''}>${esc(tr('Развёрнутое'))}</option>
                  <option value="compact" ${draftWs.sidebarMode === 'compact' ? 'selected' : ''}>${esc(tr('Компактное'))}</option>
                </select>
              </label>
              <label>${esc(tr('Стартовая страница'))}
                <select id="wsStartSel">
                  ${allowedNav.filter(v => ['dashboard', 'mine', 'board', 'projects', 'worklogs', 'files'].includes(v)).map(v =>
                    `<option value="${v}" ${draftPrefs.startView === v ? 'selected' : ''}>${esc(tr(NAV_LABELS[v] || v))}</option>`
                  ).join('')}
                </select>
              </label>
              <label>${esc(tr('Акцентный цвет'))}
                <div class="swatches" role="group">
                  ${accents.map(([k, lbl]) => `<button type="button" class="swatch" data-ws-accent="${k}" data-pref="accent" data-value="${k}" aria-pressed="${draftPrefs.accent === k}" title="${esc(tr(lbl))}"></button>`).join('')}
                </div>
              </label>
            </div>
          </section>

          <section class="panel">
            <h3>${esc(tr('Управление навигацией'))}</h3>
            <div class="sub mb-8">${esc(tr('Перетащите разделы, чтобы изменить порядок или скрыть. Настройки, Справка и системные уведомления скрыть нельзя.'))}</div>
            <div class="ws-nav-mgr">
              <div>
                <h4>${esc(tr('Видимые разделы'))} (${visibleNav.length})</h4>
                <div class="ws-nav-list" id="wsVisibleNavList">
                  ${visibleNav.map((id, idx) => {
                    const isPin = draftWs.navigation.pinned.includes(id);
                    return `<div class="ws-nav-row ws-dnd-row" draggable="true" data-ws-ndrag="${id}">
                      <span class="ws-dnd-lead"><span class="ws-dnd-handle" aria-hidden="true" title="${esc(tr('Перетащите для изменения порядка'))}">⋮⋮</span><span>${isPin ? '📌 ' : ''}<b>${esc(tr(NAV_LABELS[id] || id))}</b></span></span>
                      <div class="hdr-actions">
                        <button type="button" class="btn sm" data-ws-npin="${id}" aria-pressed="${isPin}" title="${esc(tr('Закрепить'))}">📌</button>
                        <button type="button" class="btn sm" data-ws-nmove="up" data-nid="${id}" ${idx === 0 ? 'disabled' : ''}>↑</button>
                        <button type="button" class="btn sm" data-ws-nmove="down" data-nid="${id}" ${idx === visibleNav.length - 1 ? 'disabled' : ''}>↓</button>
                        <button type="button" class="btn sm" data-ws-nhide="${id}">${esc(tr('Скрыть'))}</button>
                      </div>
                    </div>`;
                  }).join('')}
                </div>
              </div>
              <div>
                <h4>${esc(tr('Скрытые разделы'))} (${hiddenNav.length})</h4>
                <div class="ws-nav-list" id="wsHiddenNavList">
                  ${hiddenNav.length ? hiddenNav.map(id => `<div class="ws-nav-row ws-dnd-row is-hidden" draggable="true" data-ws-ndrag="${id}">
                    <span class="ws-dnd-lead"><span class="ws-dnd-handle" aria-hidden="true">⋮⋮</span><span>${esc(tr(NAV_LABELS[id] || id))}</span></span>
                    <button type="button" class="btn sm primary" data-ws-nshow="${id}">${esc(tr('Показать'))}</button>
                  </div>`).join('') : `<div class="sub">${esc(tr('Скрытых разделов нет'))}</div>`}
                </div>
              </div>
            </div>
          </section>

          <section class="panel">
            <h3>${esc(tr('Виджеты обзора'))}</h3>
            <div class="sub mb-8">${esc(tr('Перетащите виджеты или используйте стрелки для изменения порядка на главной странице.'))}</div>
            <div class="ws-nav-list" id="wsWidgetDndList">
              ${draftWs.dashboardLayout.widgets.filter(w => allowedWidgets.includes(w.id)).map((w, idx, arr) => `<div class="ws-nav-row ws-dnd-row ${w.visible ? '' : 'is-hidden'}" draggable="true" data-ws-wdrag="${w.id}">
                <div class="ws-dnd-lead">
                  <span class="ws-dnd-handle" aria-hidden="true" title="${esc(tr('Перетащите для изменения порядка'))}">⋮⋮</span>
                  <label class="ws-w-toggle"><input type="checkbox" data-ws-wtog="${w.id}" ${w.visible ? 'checked' : ''}><span><b>${WIDGET_META[w.id]?.icon || ''} ${esc(tr(WIDGET_META[w.id]?.label || w.id))}</b><div class="sub">${esc(tr(WIDGET_META[w.id]?.desc || ''))}</div></span></label>
                </div>
                <div class="hdr-actions">
                  <select data-ws-wsz="${w.id}" aria-label="${esc(tr('Размер'))}">
                    ${[['sm', 'S'], ['md', 'M'], ['lg', 'L'], ['full', 'Full']].map(([k, l]) => `<option value="${k}" ${w.size === k ? 'selected' : ''}>${l}</option>`).join('')}
                  </select>
                  <button type="button" class="btn sm" data-ws-wmv="up" data-wid="${w.id}" ${idx === 0 ? 'disabled' : ''}>↑</button>
                  <button type="button" class="btn sm" data-ws-wmv="down" data-wid="${w.id}" ${idx === arr.length - 1 ? 'disabled' : ''}>↓</button>
                </div>
              </div>`).join('')}
            </div>
          </section>

          <section class="panel">
            <h3>${esc(tr('Личные ярлыки'))} (${draftWs.shortcuts.length}/8)</h3>
            <div class="ws-nav-list mb-8">
              ${draftWs.shortcuts.map((sc, idx) => `<div class="ws-nav-row">
                <span>★ <b>${esc(sc.label)}</b> <span class="sub">· ${esc(sc.target)}</span></span>
                <button type="button" class="btn sm danger-ghost" data-ws-scdel="${idx}">×</button>
              </div>`).join('')}
            </div>
            ${draftWs.shortcuts.length < 8 ? `<div class="ws-sc-add">
              <select id="wsScTarget">${SHORTCUT_OPTIONS.filter(([k]) => k !== 'mail' || canOpenView('mail')).map(([k, l]) => `<option value="${k}">${esc(tr(l))}</option>`).join('')}</select>
              <input id="wsScLabel" maxlength="40" placeholder="${esc(tr('Название ярлыка…'))}">
              <button type="button" class="btn sm primary" id="wsScAddBtn">+ ${esc(tr('Добавить'))}</button>
            </div>` : ''}
          </section>

          <section class="panel">
            <div class="set-row">
              <div class="set-label"><b>${esc(tr('Интерактивное обучение и тур по системе'))}</b><span>${esc(tr('Повторно пройти пошаговое знакомство с возможностями SmartTech PM'))}</span></div>
              <button type="button" class="btn sm" id="wsRestartTourBtn">↺ ${esc(tr('Пройти обучение заново'))}</button>
            </div>
          </section>
        </div>`;

      // Paint compact live workspace preview
      applyPreviewElement(container.querySelector('.ws-live-preview'), draftWs.background, { bgVersion });

      // Bind top controls
      container.querySelector('#wsPreviewBtn')?.addEventListener('click', () => {
        previewOn = !previewOn;
        previewLive(previewOn);
        paint();
      });
      container.querySelector('#wsOpenAppearanceBtn')?.addEventListener('click', () => onOpenAppearance?.());
      container.querySelector('#wsUndoBtn')?.addEventListener('click', () => {
        const prev = history.pop();
        if (!prev) return;
        draftPrefs = prev.prefs;
        draftWs = prev.ws;
        dirty = history.length > 0;
        previewLive();
        paint();
      });
      container.querySelector('#wsCancelBtn')?.addEventListener('click', () => {
        draftPrefs = clone(originalPrefs);
        draftWs = clone(originalWs);
        history = [];
        dirty = false;
        previewOn = true;
        previewLive(false);
        paint();
      });
      container.querySelector('#wsResetBtn')?.addEventListener('click', async () => {
        if (!confirm(tr('Сбросить оформление, меню и виджеты к настройкам по умолчанию для вашей роли?'))) return;
        try {
          const r = await api('POST', '/api/me/preferences/reset', {});
          bgVersion = 0;
          draftPrefs = clone(r.preferences);
          draftWs = clone(r.workspaceConfig);
          history = [];
          dirty = false;
          if (S.me) {
            S.me.preferences = r.preferences;
            S.me.workspaceConfig = r.workspaceConfig;
            S.me.backgroundVersion = 0;
          }
          applyAllPrefs(r.preferences, r.workspaceConfig, 0);
          toast(tr('Настройки сброшены по умолчанию'));
          renderCustomizerStudio(container, host);
        } catch (err) { toast(err.message, true); }
      });
      container.querySelector('#wsSaveBtn')?.addEventListener('click', async ev => {
        const saveBtn = ev.currentTarget;
        if (saveBtn.disabled) return;
        saveBtn.disabled = true;
        try {
          const r = await api('PUT', '/api/me/workspace-config', {
            fontSize: draftWs.fontSize,
            sidebarMode: draftWs.sidebarMode,
            template: draftWs.template,
            background: {
              type: draftWs.background.type,
              value: draftWs.background.value,
              brightness: draftWs.background.brightness,
              blur: draftWs.background.blur,
              opacity: draftWs.background.opacity,
              fit: draftWs.background.fit || 'cover',
              position: draftWs.background.position || 'center',
            },
            navigation: draftWs.navigation,
            dashboardLayout: draftWs.dashboardLayout,
            shortcuts: draftWs.shortcuts,
            preferences: {
              theme: draftPrefs.theme,
              accent: draftPrefs.accent,
              density: draftPrefs.density,
              contentWidth: draftPrefs.contentWidth,
              startView: draftPrefs.startView,
            },
          });
          if (S.me) {
            S.me.preferences = r.preferences;
            S.me.workspaceConfig = r.workspaceConfig;
            S.me.preferencesStored = true;
          }
          originalPrefs = clone(r.preferences);
          originalWs = clone(normalizeClientConfig(r.workspaceConfig, bgVersion));
          history = [];
          dirty = false;
          applyAllPrefs(r.preferences, r.workspaceConfig, bgVersion);
          toast(tr('Настройки рабочего пространства сохранены'));
          paint();
        } catch (err) {
          toast(err.message, true);
          saveBtn.disabled = false;
        }
      });

      // Template cards
      container.querySelectorAll('[data-ws-tpl]').forEach(btn => {
        btn.onclick = () => {
          const tpl = (data.templates || []).find(x => x.id === btn.dataset.wsTpl);
          if (!tpl) return;
          pushUndo();
          draftWs.template = tpl.id;
          draftWs.sidebarMode = tpl.sidebarMode || 'expanded';
          draftPrefs.density = tpl.density || 'comfortable';
          draftPrefs.startView = tpl.startView || 'dashboard';
          if (tpl.id !== 'custom') {
            draftWs.navigation.order = [...(tpl.navOrder || Object.keys(NAV_LABELS))];
            draftWs.navigation.hidden = [...(tpl.navHidden || [])];
            draftWs.navigation.pinned = [...(tpl.navPinned || [])];
            draftWs.dashboardLayout.widgets = clone(tpl.widgets || draftWs.dashboardLayout.widgets);
          }
          previewLive();
          paint();
        };
      });

      // Basic selects
      container.querySelector('#wsThemeSel')?.addEventListener('change', e => { pushUndo(); draftPrefs.theme = e.target.value; previewLive(); paint(); });
      container.querySelector('#wsFontSel')?.addEventListener('change', e => { pushUndo(); draftWs.fontSize = e.target.value; previewLive(); paint(); });
      container.querySelector('#wsDensitySel')?.addEventListener('change', e => { pushUndo(); draftPrefs.density = e.target.value; previewLive(); paint(); });
      container.querySelector('#wsSidebarSel')?.addEventListener('change', e => { pushUndo(); draftWs.sidebarMode = e.target.value; previewLive(); paint(); });
      container.querySelector('#wsStartSel')?.addEventListener('change', e => { pushUndo(); draftPrefs.startView = e.target.value; previewLive(); paint(); });
      container.querySelectorAll('[data-ws-accent]').forEach(b => b.onclick = () => { pushUndo(); draftPrefs.accent = b.dataset.wsAccent; previewLive(); paint(); });

      // Nav drag-and-drop (reorder visible AND drag between visible / hidden!)
      let navDragId = null;
      const visListEl = container.querySelector('#wsVisibleNavList');
      const hidListEl = container.querySelector('#wsHiddenNavList');
      container.querySelectorAll('[data-ws-ndrag]').forEach(row => {
        row.addEventListener('dragstart', e => {
          navDragId = row.dataset.wsNdrag;
          row.classList.add('is-dragging');
          e.dataTransfer?.setData('text/plain', `nav:${navDragId}`);
        });
        row.addEventListener('dragend', () => {
          navDragId = null;
          row.classList.remove('is-dragging');
          visListEl?.classList.remove('is-drop-zone');
          hidListEl?.classList.remove('is-drop-zone');
          container.querySelectorAll('.is-drop-target').forEach(el => el.classList.remove('is-drop-target'));
        });
        row.addEventListener('dragover', e => {
          if (!navDragId) return;
          e.preventDefault();
          row.classList.add('is-drop-target');
        });
        row.addEventListener('dragleave', () => row.classList.remove('is-drop-target'));
        row.addEventListener('drop', e => {
          if (!navDragId) return;
          e.preventDefault();
          e.stopPropagation();
          row.classList.remove('is-drop-target');
          const toId = row.dataset.wsNdrag;
          const rawData = e.dataTransfer?.getData('text/plain') || '';
          const fromId = navDragId || (rawData.startsWith('nav:') ? rawData.slice(4) : '');
          navDragId = null;
          if (!fromId || fromId === toId) return;
          pushUndo();
          const targetHidden = draftWs.navigation.hidden.includes(toId);
          if (targetHidden) {
            if (!draftWs.navigation.hidden.includes(fromId)) draftWs.navigation.hidden.push(fromId);
            draftWs.navigation.pinned = draftWs.navigation.pinned.filter(x => x !== fromId);
          } else {
            draftWs.navigation.hidden = draftWs.navigation.hidden.filter(x => x !== fromId);
          }
          moveInOrder(draftWs.navigation.order, fromId, toId);
          draftWs.template = 'custom';
          previewLive();
          paint();
        });
      });
      if (hidListEl) {
        hidListEl.addEventListener('dragover', e => { if (navDragId) { e.preventDefault(); hidListEl.classList.add('is-drop-zone'); } });
        hidListEl.addEventListener('dragleave', () => hidListEl.classList.remove('is-drop-zone'));
        hidListEl.addEventListener('drop', e => {
          if (!navDragId) return;
          e.preventDefault();
          hidListEl.classList.remove('is-drop-zone');
          const fromId = navDragId;
          navDragId = null;
          if (draftWs.navigation.hidden.includes(fromId)) return;
          pushUndo();
          draftWs.navigation.hidden.push(fromId);
          draftWs.navigation.pinned = draftWs.navigation.pinned.filter(x => x !== fromId);
          draftWs.template = 'custom';
          previewLive();
          paint();
        });
      }
      if (visListEl) {
        visListEl.addEventListener('dragover', e => { if (navDragId) { e.preventDefault(); visListEl.classList.add('is-drop-zone'); } });
        visListEl.addEventListener('dragleave', () => visListEl.classList.remove('is-drop-zone'));
        visListEl.addEventListener('drop', e => {
          if (!navDragId) return;
          e.preventDefault();
          visListEl.classList.remove('is-drop-zone');
          const fromId = navDragId;
          navDragId = null;
          if (!draftWs.navigation.hidden.includes(fromId)) return;
          pushUndo();
          draftWs.navigation.hidden = draftWs.navigation.hidden.filter(x => x !== fromId);
          draftWs.template = 'custom';
          previewLive();
          paint();
        });
      }

      // Nav buttons
      container.querySelectorAll('[data-ws-npin]').forEach(b => b.onclick = () => {
        pushUndo();
        const id = b.dataset.wsNpin;
        const set = new Set(draftWs.navigation.pinned);
        if (set.has(id)) set.delete(id); else set.add(id);
        draftWs.navigation.pinned = [...set];
        draftWs.template = 'custom';
        previewLive(); paint();
      });
      container.querySelectorAll('[data-ws-nmove]').forEach(b => b.onclick = () => {
        const id = b.dataset.nid;
        const vis = [...visibleNav];
        const idx = vis.indexOf(id);
        const swap = b.dataset.wsNmove === 'up' ? vis[idx - 1] : vis[idx + 1];
        if (!swap) return;
        pushUndo();
        const ord = [...draftWs.navigation.order];
        const fi = ord.indexOf(id), ti = ord.indexOf(swap);
        [ord[fi], ord[ti]] = [ord[ti], ord[fi]];
        draftWs.navigation.order = ord;
        draftWs.template = 'custom';
        previewLive(); paint();
      });
      container.querySelectorAll('[data-ws-nhide]').forEach(b => b.onclick = () => {
        pushUndo();
        const id = b.dataset.wsNhide;
        if (!draftWs.navigation.hidden.includes(id)) draftWs.navigation.hidden.push(id);
        draftWs.navigation.pinned = draftWs.navigation.pinned.filter(x => x !== id);
        draftWs.template = 'custom';
        previewLive(); paint();
      });
      container.querySelectorAll('[data-ws-nshow]').forEach(b => b.onclick = () => {
        pushUndo();
        draftWs.navigation.hidden = draftWs.navigation.hidden.filter(x => x !== b.dataset.wsNshow);
        draftWs.template = 'custom';
        previewLive(); paint();
      });

      // Widget drag-and-drop
      let widgetDragId = null;
      container.querySelectorAll('[data-ws-wdrag]').forEach(row => {
        row.addEventListener('dragstart', e => {
          widgetDragId = row.dataset.wsWdrag;
          row.classList.add('is-dragging');
          e.dataTransfer?.setData('text/plain', `wid:${widgetDragId}`);
        });
        row.addEventListener('dragend', () => {
          widgetDragId = null;
          row.classList.remove('is-dragging');
          container.querySelectorAll('.is-drop-target').forEach(el => el.classList.remove('is-drop-target'));
        });
        row.addEventListener('dragover', e => {
          if (!widgetDragId) return;
          e.preventDefault();
          row.classList.add('is-drop-target');
        });
        row.addEventListener('dragleave', () => row.classList.remove('is-drop-target'));
        row.addEventListener('drop', e => {
          if (!widgetDragId) return;
          e.preventDefault();
          row.classList.remove('is-drop-target');
          const toId = row.dataset.wsWdrag;
          const fromId = widgetDragId;
          widgetDragId = null;
          if (!fromId || fromId === toId) return;
          const list = draftWs.dashboardLayout.widgets;
          const fi = list.findIndex(w => w.id === fromId);
          const ti = list.findIndex(w => w.id === toId);
          if (fi < 0 || ti < 0) return;
          pushUndo();
          const [moved] = list.splice(fi, 1);
          list.splice(ti, 0, moved);
          draftWs.template = 'custom';
          paint();
        });
      });

      // Widget controls
      container.querySelectorAll('[data-ws-wtog]').forEach(cb => cb.onchange = () => {
        pushUndo();
        const item = draftWs.dashboardLayout.widgets.find(w => w.id === cb.dataset.wsWtog);
        if (item) item.visible = cb.checked;
        draftWs.template = 'custom';
        paint();
      });
      container.querySelectorAll('[data-ws-wsz]').forEach(sel => sel.onchange = () => {
        pushUndo();
        const item = draftWs.dashboardLayout.widgets.find(w => w.id === sel.dataset.wsWsz);
        if (item) item.size = sel.value;
        draftWs.template = 'custom';
        paint();
      });
      container.querySelectorAll('[data-ws-wmv]').forEach(b => b.onclick = () => {
        const list = draftWs.dashboardLayout.widgets;
        const allowedList = list.filter(w => allowedWidgets.includes(w.id));
        const wid = b.dataset.wid;
        const idx = allowedList.findIndex(w => w.id === wid);
        const swap = b.dataset.wsWmv === 'up' ? allowedList[idx - 1] : allowedList[idx + 1];
        if (!swap) return;
        pushUndo();
        const fi = list.indexOf(allowedList[idx]), ti = list.indexOf(swap);
        [list[fi], list[ti]] = [list[ti], list[fi]];
        draftWs.template = 'custom';
        paint();
      });

      // Shortcuts manager
      container.querySelectorAll('[data-ws-scdel]').forEach(b => b.onclick = () => {
        pushUndo();
        draftWs.shortcuts.splice(Number(b.dataset.wsScdel), 1);
        previewLive(); paint();
      });
      container.querySelector('#wsScAddBtn')?.addEventListener('click', () => {
        const tgt = container.querySelector('#wsScTarget')?.value;
        const lbl = container.querySelector('#wsScLabel')?.value.trim() || tr(SHORTCUT_OPTIONS.find(x => x[0] === tgt)?.[1] || tgt);
        if (!tgt || !lbl) return;
        if (draftWs.shortcuts.some(x => x.target === tgt)) { toast(tr('Этот ярлык уже добавлен'), true); return; }
        pushUndo();
        draftWs.shortcuts.push({ id: `sc-${Date.now()}`, label: lbl.slice(0, 40), target: tgt });
        previewLive(); paint();
      });

      container.querySelector('#wsRestartTourBtn')?.addEventListener('click', () => onRestartOnboarding?.());
    };

    paint();
  }

  // Decorative, device-local preference. No frame callbacks while hidden or disabled.
  const snow = (() => {
    const button = document.getElementById('snowToggle');
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    let key = '', enabled = false, canvas, ctx, frame, previous = 0;
    let width, height, flakes = [];

    function resize() {
      if (!canvas) return;
      width = window.innerWidth;
      height = window.innerHeight;
      const scale = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      const count = Math.min(155, Math.max(28, Math.round(width * height / 11500)));
      flakes = Array.from({ length: count }, (_, index) => {
        const depth = Math.random();
        return {
          x: Math.random() * width, y: Math.random() * height,
          radius: 0.65 + depth * 1.65, speed: 13 + depth * 26,
          phase: Math.random() * 2 * Math.PI, alpha: 0.27 + depth * 0.42,
          crystal: index % 14 === 0,
        };
      });
      draw(0);
    }

    function draw(dt) {
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = ctx.strokeStyle = document.documentElement.dataset.theme === 'dark' ? '#eefaff' : '#609acc';
      ctx.lineCap = 'round';
      for (const f of flakes) {
        f.phase += dt * 0.85;
        f.x += dt * (4 + Math.cos(f.phase) * 12);
        f.y += dt * f.speed;
        if (f.y > height + 8) { f.y = -8; f.x = Math.random() * width; }
        if (f.x > width + 8) f.x = -8;
        if (f.x < -8) f.x = width + 8;
        ctx.globalAlpha = f.alpha * (0.86 + 0.14 * Math.sin(f.phase));
        ctx.beginPath();
        if (f.crystal) {
          ctx.save();
          ctx.translate(f.x, f.y);
          ctx.rotate(f.phase * 0.35);
          for (let arm = 0; arm < 6; arm++) {
            ctx.rotate(Math.PI / 3);
            ctx.moveTo(0, 0); ctx.lineTo(0, 5);
            ctx.moveTo(-1.4, 4); ctx.lineTo(0, 2.8); ctx.lineTo(1.4, 4);
          }
          ctx.stroke();
          ctx.restore();
        } else {
          ctx.arc(f.x, f.y, f.radius, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    function animate(time) {
      const elapsed = time - previous;
      if (elapsed >= 1000 / 32) {
        draw(Math.min(elapsed, 80) / 1000);
        previous = time;
      }
      frame = requestAnimationFrame(animate);
    }

    function sync() {
      cancelAnimationFrame(frame);
      button?.setAttribute('aria-pressed', String(enabled));
      const pref = document.getElementById('snowPreference');
      if (pref) pref.checked = enabled;
      if (!enabled) {
        canvas?.remove();
        canvas = ctx = null;
        flakes = [];
        return;
      }
      if (document.hidden) return;
      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.id = 'winterSnow';
        canvas.setAttribute('aria-hidden', 'true');
        ctx = canvas.getContext('2d');
        if (!ctx) { canvas = null; return; }
        document.getElementById('app').appendChild(canvas);
        resize();
      }
      if (reduced.matches) draw(0);
      else {
        previous = performance.now();
        frame = requestAnimationFrame(animate);
      }
    }

    function set(value) {
      if (!key) return;
      enabled = value;
      try { localStorage.setItem(key, enabled ? '1' : '0'); } catch { /* session only */ }
      sync();
    }

    button?.addEventListener('click', () => set(!enabled));
    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', sync);
    reduced.addEventListener('change', sync);
    new MutationObserver(() => {
      if (canvas && reduced.matches && !document.hidden) draw(0);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return {
      get enabled() { return enabled; },
      set,
      useAccount(id) {
        const next = id ? 'smarttech-snow-' + id : '';
        if (next === key) return;
        key = next;
        enabled = false;
        try { enabled = Boolean(key && localStorage.getItem(key) === '1'); } catch { /* session only */ }
        sync();
      },
    };
  })();

  window.SmartTechWorkspace = {
    snow,
    SCENIC_BG_IDS,
    BUILTIN_BG_LABELS,
    GRADIENT_LABELS,
    SOLID_PRESETS,
    BG_FIT_OPTIONS,
    BG_POS_OPTIONS,
    NAV_LABELS,
    WIDGET_META,
    TEMPLATE_META,
    DEFAULT_WS_CONFIG,
    clearSessionCache,
    normalizeClientConfig,
    applyWorkspacePrefs,
    applyPreviewElement,
    renderMiniWorkspacePreview,
    applySidebarNav,
    prepareBackgroundImage,
    renderCustomDashboard,
    renderBackgroundStudio,
    renderCustomizerStudio,
  };
})();
