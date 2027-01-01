/* Unified Tabbed System Administration & Update Center:
   System Overview, Update Center, Database & Configuration, Backup Center, Recovery & Rollback, System Logs. */
(() => {
  'use strict';

  let deps = null;
  function ctx() {
    if (!deps) throw new Error('SmartTechSystemAdmin not initialized');
    return deps;
  }

  const tr = s => {
    const raw = String(s ?? '');
    return window.AppI18n ? window.AppI18n.translate(raw) : raw;
  };
  const esc = s => (deps?.esc ? deps.esc(s) : String(s ?? '').replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[m])));
  const badge = (label, cls = '') => (deps?.badge ? deps.badge(label, cls) : `<span class="badge ${cls}">${esc(label)}</span>`);
  const fmtVer = raw => (window.SmartTechVersion?.format ? window.SmartTechVersion.format(raw) : String(raw ?? '').replace(/^v/i, ''));
  const fmtVerTag = raw => { const d = fmtVer(raw); return d ? `v${d}` : '—'; };

  const TABS = [
    { key: 'overview', icon: '📊', label: 'Обзор системы', roles: ['super_admin'] },
    { key: 'diagnostics', icon: '🩺', label: 'Диагностика', roles: ['super_admin'] },
    { key: 'nextcloud', icon: '☁', label: 'Контроль Nextcloud', roles: ['super_admin'] },
    { key: 'updates', icon: '↻', label: 'Центр обновлений', roles: ['super_admin'] },
    { key: 'config', icon: '⚙', label: 'БД и конфигурация', roles: ['super_admin'] },
    { key: 'backups', icon: '💾', label: 'Резервные копии', roles: ['super_admin', 'admin'] },
    { key: 'recovery', icon: '🛡', label: 'Восстановление и откат', roles: ['super_admin'] },
    { key: 'logs', icon: '📜', label: 'Системные журналы', roles: ['super_admin', 'admin'] },
  ];

  const STAGE_LABEL_KEYS = {
    downloading: 'Загрузка релиза',
    verifying: 'Проверка файлов и SHA-256',
    dependencies: 'Установка зависимостей',
    building: 'Сборка приложения',
    backup: 'Резервная копия БД',
    migration: 'Миграция базы данных',
    health: 'Проверка работоспособности',
    completed: 'Завершено',
    unknown: 'Выполнение этапа',
  };

  const FAILURE_ACTION_TEXT = {
    action_check_deps_node: 'Проверьте совместимость версии Node.js и целостность lock-файла зависимостей.',
    action_check_build_logs: 'Откройте системные журналы сборки и исправьте ошибку перед повторной установкой.',
    action_check_db_migration: 'Проверьте доступность MySQL/MariaDB, права пользователя БД и состояние миграций в системных журналах.',
    action_check_backup_storage: 'Проверьте свободное место на диске, права каталога резервных копий и ключ шифрования.',
    action_wait_clean_release: 'Повреждённый или неполный пакет отклонён. Дождитесь публикации корректного релиза и проверьте SHA-256.',
    action_check_health_logs: 'Новый релиз не прошёл проверку работоспособности; изучите журналы запуска и откатов.',
    action_inspect_system_logs: 'Изучите детали в разделе «Системные журналы» перед повторной попыткой.',
  };

  const ROLLBACK_RESULT_TEXT = {
    restored_previous: 'Предыдущая рабочая версия автоматически восстановлена',
    preserved_active: 'Действующая версия и база данных остались нетронутыми',
    manual_check_required: 'Проверьте статус в разделе «Восстановление и откат»',
    none: '—',
  };

  const COMPONENT_LABELS = {
    update: 'Обновления',
    build: 'Сборка',
    migration: 'Миграции',
    backup: 'Резервные копии',
    recovery: 'Восстановление',
    server: 'Сервер',
    database: 'База данных',
    integration: 'Интеграции',
  };

  const LOG_STATUS_META = {
    success: { label: 'Успешно', cls: 'b-ok' },
    warning: { label: 'Предупреждение', cls: 'b-warn' },
    denied: { label: 'Отказано', cls: 'b-warn' },
    failure: { label: 'Ошибка', cls: 'b-bad' },
    error: { label: 'Ошибка', cls: 'b-bad' },
    running: { label: 'Выполняется', cls: 'b-warn' },
    queued: { label: 'В очереди', cls: 'b-mute' },
    info: { label: 'Информация', cls: 'b-mute' },
  };

  const BACKUP_STATUS_META = {
    verified: { label: 'Проверена', cls: 'b-ok' },
    unverified: { label: 'Не проверена', cls: 'b-warn' },
    failed: { label: 'Ошибка', cls: 'b-bad' },
    incomplete: { label: 'Незавершённая', cls: 'b-bad' },
  };

  const BACKUP_KIND_LABELS = {
    weekly: 'Еженедельная',
    daily: 'Еженедельная',
    pre_update: 'Перед обновлением',
    pre_restore: 'Перед восстановлением',
    pre_migrate: 'Перед миграцией',
    manual: 'Ручная',
    partial: 'Незавершённая',
  };

  const logFilter = {
    q: '',
    component: '',
    severity: '',
    status: '',
    operation: '',
    dateFrom: '',
    dateTo: '',
    group: false,
    page: 1,
  };

  let backupFilter = 'all';
  let ncDashboardRange = '24h';

  const NC_COMPONENT_LABELS = {
    auth: 'Авторизация',
    capabilities: 'Capabilities',
    files: 'Nextcloud Files',
    talk_rooms: 'Talk комнаты',
    talk_messages: 'Talk сообщения',
    talk_send: 'Talk отправка',
    talk_read: 'Talk статус прочтения',
    unread_poll: 'Опрос непрочитанных',
    monitoring: 'Фоновый мониторинг',
    admin_probe: 'Проверка админа',
    mcp: 'Claude MCP',
    login_flow: 'Вход Login Flow v2',
    nextcloud: 'Nextcloud',
  };

  function renderNcHistoryChartSvg(series) {
    const list = Array.isArray(series) ? series : [];
    if (!list.length) {
      return `<div class="empty">${esc(tr('За выбранный период исходящих запросов к Nextcloud не зафиксировано'))}</div>`;
    }
    const maxVal = Math.max(1, ...list.map(p => Number(p.totalRequests || 0)));
    const width = Math.max(360, Math.min(960, list.length * 22));
    const height = 140;
    const padB = 22;
    const chartH = height - padB - 10;
    const barSlot = width / list.length;
    const barW = Math.max(4, Math.min(18, barSlot - 3));
    const bars = list.map((p, idx) => {
      const total = Number(p.totalRequests || 0);
      const bg = Number(p.backgroundRequests || 0);
      const inter = Math.max(0, total - bg);
      const interH = Math.round((inter / maxVal) * chartH);
      const bgH = Math.round((bg / maxVal) * chartH);
      const x = Math.round(idx * barSlot + (barSlot - barW) / 2);
      const yInter = chartH + 6 - interH;
      const yBg = yInter - bgH;
      const rl = Number(p.rateLimitedCount || 0);
      const tip = `${p.bucketStart}: ${total} (${tr('Интерактивные')}: ${inter}, ${tr('Фоновые')}: ${bg}, 429: ${rl})`;
      return `<g>
        <title>${esc(tip)}</title>
        ${interH > 0 ? `<rect x="${x}" y="${yInter}" width="${barW}" height="${interH}" rx="2" fill="#2563eb" />` : ''}
        ${bgH > 0 ? `<rect x="${x}" y="${yBg}" width="${barW}" height="${bgH}" rx="2" fill="#f59e0b" />` : ''}
        ${rl > 0 ? `<circle cx="${x + Math.round(barW / 2)}" cy="${Math.max(6, yBg - 4)}" r="3" fill="#dc2626" />` : ''}
      </g>`;
    }).join('');
    const firstLbl = String(list[0]?.bucketStart || '').slice(5, 16);
    const lastLbl = String(list[list.length - 1]?.bucketStart || '').slice(5, 16);
    return `<svg class="nc-chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(tr('График запросов к Nextcloud'))}">
      <line x1="0" y1="${chartH + 6}" x2="${width}" y2="${chartH + 6}" stroke="currentColor" stroke-opacity="0.2" />
      ${bars}
      <text x="2" y="${height - 4}" font-size="10" fill="currentColor" opacity="0.65">${esc(firstLbl)}</text>
      <text x="${width - 2}" y="${height - 4}" text-anchor="end" font-size="10" fill="currentColor" opacity="0.65">${esc(lastLbl)} · max ${maxVal}</text>
    </svg>
    <div class="nc-chart-legend">
      <span><span class="nc-legend-dot is-int"></span>${esc(tr('Интерактивные'))}</span>
      <span><span class="nc-legend-dot is-bg"></span>${esc(tr('Фоновые'))}</span>
      <span><span class="nc-legend-dot is-rl"></span>${esc(tr('Ограничено (429)'))}</span>
    </div>`;
  }

  function stopPolling() {
    if (window.__sysPollTimer) {
      clearTimeout(window.__sysPollTimer);
      window.__sysPollTimer = null;
    }
  }

  function renderUpdateBannerHtml(info) {
    return info?.available
      ? `<div class="alert-banner alert-warn">${esc(tr('Доступно обновление'))}: <b>${esc(fmtVerTag(info.latest?.version))}</b> · ${esc(tr('Рекомендуется установить после проверки совместимости и целостности.'))}</div>`
      : `<div class="alert-banner alert-ok">${esc(tr('Установлена актуальная версия системы'))}: <b>${esc(fmtVerTag(info?.current))}</b></div>`;
  }

  function renderUpdateProgressHtml(pending, stages) {
    if (!pending && !stages.some(st => st.state === 'done' || st.state === 'failed')) return '';
    return `<div class="sys-stages mt-12">
      ${pending ? `<div class="mb-8" role="status"><progress class="pbar" max="100" value="${Number(pending.progress || 0)}"></progress> <span class="sub">${esc(pending.step || '')} (${Number(pending.progress || 0)}%)</span></div>` : ''}
      <div class="sys-stage-list">
        ${stages.map(st => `<div class="sys-stage-item is-${esc(st.state)}">
          <span class="sys-stage-dot" aria-hidden="true"></span>
          <span>${esc(tr(st.label))}</span>
        </div>`).join('')}
      </div>
    </div>`;
  }

  function renderUpdateHistoryHtml(history) {
    const list = Array.isArray(history) ? history : [];
    return list.length ? `<table>
      <tr><th>${esc(tr('Дата и время'))}</th><th>${esc(tr('Операция'))}</th><th class="col-emp">${esc(tr('Инициатор'))}</th><th>${esc(tr('Результат'))}</th></tr>
      ${list.map(j => `<tr>
        <td class="sub">${esc(formatStamp(j.finished || j.created))}</td>
        <td>${esc(j.action)}</td>
        <td class="col-emp">${j.actor ? esc(j.actor) : '<span class="muted">—</span>'}</td>
        <td>${badge(tr(LOG_STATUS_META[j.state]?.label || j.state), LOG_STATUS_META[j.state]?.cls || 'b-mute')} <span class="sub">${esc(j.step || '')}</span></td>
      </tr>`).join('')}
    </table>` : `<div class="empty">${esc(tr('Операции обновления ещё не выполнялись'))}</div>`;
  }

  function formatDuration(secRaw) {
    const s = Math.max(0, Math.floor(Number(secRaw || 0)));
    const days = Math.floor(s / 86400);
    const hrs = Math.floor((s % 86400) / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const parts = [];
    if (days > 0) parts.push(`${days} ${tr('д.')}`);
    if (hrs > 0 || days > 0) parts.push(`${hrs} ${tr('ч.')}`);
    if (mins > 0 || hrs > 0 || days > 0) parts.push(`${mins} ${tr('мин.')}`);
    if (!parts.length) parts.push(`${secs} ${tr('сек.')}`);
    return parts.join(' ');
  }

  function formatStamp(stamp) {
    if (!stamp) return '—';
    const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(stamp) ? `${stamp.replace(' ', 'T')}Z` : stamp);
    if (Number.isNaN(d.getTime())) return String(stamp);
    return d.toLocaleString(window.AppI18n?.locale || undefined, { dateStyle: 'short', timeStyle: 'medium' });
  }

  function visibleTabsForUser(me) {
    const role = me?.access || '';
    return TABS.filter(t => t.roles.includes(role));
  }

  function resolveTabNavHtml(tabs, activeTab) {
    return `<nav class="sys-center-tabs" role="tablist" aria-label="${esc(tr('Разделы администрирования системы'))}">
      ${tabs.map(t => `<button type="button" role="tab" aria-selected="${t.key === activeTab ? 'true' : 'false'}" class="btn sm ${t.key === activeTab ? 'primary' : ''}" data-sys-tab="${t.key}">
        <span aria-hidden="true">${t.icon}</span>
        <span>${esc(tr(t.label))}</span>
      </button>`).join('')}
    </nav>`;
  }

  function wireTabClicks(rootEl, { isCurrent }) {
    const { go } = ctx();
    rootEl.querySelectorAll('[data-sys-tab]').forEach(btn => {
      btn.onclick = () => {
        if (!isCurrent()) return;
        const target = btn.dataset.sysTab;
        if (target === 'config') go('setup');
        else go(`system/${target}`);
      };
    });
  }

  async function renderCenter({ activeTab = 'updates', isCurrentFn, editingConfig = false, silent = false } = {}) {
    stopPolling();
    const {
      api, S, setHeader, go, toast, fmtBytes, openForm,
      renderReleaseVersions, renderSetupWizardForm, renderSmtpAndIntegrationsPanels,
      bindSmtpAndIntegrationsHandlers, downloadEncryptedBackup,
    } = ctx();

    const isCurrent = isCurrentFn || (() => true);
    const tabs = visibleTabsForUser(S.me);
    if (!tabs.length) { go('dashboard'); return; }

    let resolvedTab = tabs.some(t => t.key === activeTab) ? activeTab : tabs[0].key;
    if (!tabs.some(t => t.key === resolvedTab)) { go('dashboard'); return; }

    const isSuper = S.me?.access === 'super_admin';
    if (resolvedTab === 'config' && (S.setupMode || editingConfig)) {
      await renderSetupWizardForm({ isCurrentFn: isCurrent, editing: editingConfig });
      return;
    }

    // Preserve test-expected header on #system ("Обновления..." / "Updates...") while keeping tabbed title clean
    const titleKey = resolvedTab === 'updates'
      ? 'Обновления и администрирование'
      : (resolvedTab === 'config'
        ? 'Настройка системы'
        : 'Администрирование и центр обновлений');
    setHeader(titleKey);
    const viewEl = document.getElementById('view');
    if (!silent) {
      viewEl.innerHTML = `<div class="panel empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`;
    }

    try {
      // Load primary APIs while handling mock environments cleanly
      let sysInfo = null;
      let overview = null;
      let annInfo = null;
      let setupInfo = null;
      let intDiag = null;
      let backupData = null;

      if (resolvedTab === 'updates') {
        // Trigger endpoints in parallel so Playwright mocks on **/api/v1/system capture cleanly while minimizing latency
        [sysInfo, overview, annInfo] = await Promise.all([
          api('GET', '/api/system'),
          api('GET', '/api/admin/system/overview').catch(() => null),
          api('GET', '/api/system/announcement').catch(() => null),
        ]);
      } else if (resolvedTab === 'nextcloud') {
        // Rendered inside dedicated Nextcloud Control Center loader (reads local metrics only, zero Nextcloud calls)
      } else if (resolvedTab === 'config') {
        [setupInfo, intDiag] = await Promise.all([
          api('GET', '/api/setup/config'),
          api('GET', '/api/admin/integrations/diagnostics').catch(() => null),
        ]);
      } else if (resolvedTab === 'backups') {
        backupData = await api('GET', '/api/admin/backups');
      } else if (resolvedTab === 'logs') {
        // Rendered inside logs loader
      } else {
        overview = await api('GET', '/api/admin/system/overview');
      }
      if (!isCurrent()) return;

      const tabsBar = resolveTabNavHtml(tabs, resolvedTab);

      if (resolvedTab === 'overview') {
        const app = overview?.app || {};
        const h = overview?.health || {};
        const upd = overview?.updates || {};
        const bk = overview?.backups?.summary || {};
        const au = upd.autoUpdate || {};
        const errCnt = Number(overview?.unresolvedErrorsCount || 0);

        viewEl.innerHTML = `
          ${tabsBar}
          <div class="sys-status-grid">
            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Текущая версия приложения'))}</h3>
                ${badge(fmtVerTag(app.version), 'b-ok')}
              </div>
              <div class="sys-card-val">Smart Tech PM ${esc(fmtVerTag(app.version))}</div>
              <div class="sub">${esc(tr('Сборка'))}: <code>${esc(app.webBuildId || '—')}</code></div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Последний доступный релиз'))}</h3>
                ${upd.available
                  ? badge(fmtVerTag(upd.latest?.version), 'b-warn')
                  : (upd.latest ? badge(tr('Релиз актуален'), 'b-ok') : badge(tr('Не проверен'), 'b-mute'))}
              </div>
              <div class="sys-card-val">${upd.latest?.version ? esc(fmtVerTag(upd.latest.version)) : esc(tr('Не проверен'))}</div>
              <div class="sub">${esc(tr('Проверка'))}: ${esc(formatStamp(upd.checkedAt))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Состояние сервера'))}</h3>
                ${h.ok ? badge(tr('Работает стабильно'), 'b-ok') : badge(tr('Требует внимания'), 'b-bad')}
              </div>
              <div class="sys-card-val">${esc(h.ok ? tr('Работоспособен') : tr('Недоступно'))}</div>
              <div class="sub">${h.storageIsolated ? esc(tr('Хранилище изолировано от кода')) : esc(tr('Локальное хранилище'))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Подключение к базе данных'))}</h3>
                ${h.dbConnected ? badge(tr('Подключено'), 'b-ok') : badge(tr('Недоступно'), 'b-bad')}
              </div>
              <div class="sys-card-val">${esc(h.dbVersion || 'MySQL / MariaDB')}</div>
              <div class="sub">${h.setupLocked ? esc(tr('Конфигурация закреплена')) : esc(tr('Требуется настройка'))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Версия схемы БД'))}</h3>
                ${badge(`v${h.schemaVersion || '—'}`, h.schemaVersion === h.targetSchemaVersion ? 'b-ok' : 'b-warn')}
              </div>
              <div class="sys-card-val">v${esc(h.schemaVersion || '—')} / v${esc(h.targetSchemaVersion || '—')}</div>
              <div class="sub">${h.lastMigratedAt ? `${esc(tr('Последняя миграция'))}: ${esc(formatStamp(h.lastMigratedAt))}` : esc(tr('Схема соответствует версии кода'))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Среда и время работы'))}</h3>
                ${badge(app.nodeVersion || 'Node.js', 'b-ok')}
              </div>
              <div class="sys-card-val">${esc(formatDuration(app.uptimeSeconds))}</div>
              <div class="sub">Node.js ${esc(app.nodeVersion || '')} · PID ${Number(app.pid || 0)}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Последнее обновление'))}</h3>
                ${upd.lastSuccessfulUpdate ? badge(tr('Успешно'), 'b-ok') : badge(tr('Нет записей'), 'b-mute')}
              </div>
              <div class="sys-card-val">${upd.lastSuccessfulUpdate ? esc(upd.lastSuccessfulUpdate.step || 'OK') : esc(tr('Нет записей'))}</div>
              <div class="sub">${esc(formatStamp(upd.lastSuccessfulUpdate?.finished || upd.lastSuccessfulUpdate?.created))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Последняя проверенная копия'))}</h3>
                ${bk.lastVerified ? badge(tr('Проверена'), 'b-ok') : badge(tr('Копий пока нет'), 'b-warn')}
              </div>
              <div class="sys-card-val">${bk.lastVerified ? esc(fmtBytes(bk.lastVerified.sizeBytes || 0)) : '—'}</div>
              <div class="sub">${esc(formatStamp(bk.lastVerified?.createdAt))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Автообновление'))}</h3>
                ${au.enabled ? badge(tr('Включено'), 'b-ok') : badge(tr('Отключено'), 'b-mute')}
              </div>
              <div class="sys-card-val">${au.autoInstall ? esc(tr('Автоустановка активна')) : esc(tr('Только проверка'))}</div>
              <div class="sub">${esc(tr('Интервал'))}: ${Number(au.intervalMinutes || 60)} ${esc(tr('мин.'))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Нерешённые ошибки системы'))}</h3>
                ${errCnt > 0 ? badge(String(errCnt), 'b-bad') : badge('0', 'b-ok')}
              </div>
              <div class="sys-card-val">${errCnt > 0 ? `${errCnt} ${esc(tr('активных'))}` : esc(tr('Критических сбоев нет'))}</div>
              <div class="mt-8 hdr-actions">
                <button type="button" class="btn sm" data-sys-tab="logs">${esc(tr('Открыть журналы'))}</button>
                ${errCnt > 0 ? `<button type="button" class="btn sm" data-act="nav" data-view="problems">${esc(tr('Проблемы сотрудников'))}</button>` : ''}
              </div>
            </section>
          </div>

          <section class="panel">
            <h2>${esc(tr('Быстрые переходы'))}</h2>
            <div class="hdr-actions mt-8">
              <button type="button" class="btn sm primary" data-sys-tab="updates">${esc(tr('Центр обновлений'))}</button>
              <button type="button" class="btn sm" data-sys-tab="nextcloud">${esc(tr('Контроль Nextcloud'))}</button>
              <button type="button" class="btn sm" data-sys-tab="config">${esc(tr('БД и конфигурация'))}</button>
              <button type="button" class="btn sm" data-sys-tab="backups">${esc(tr('Резервные копии'))}</button>
              <button type="button" class="btn sm" data-sys-tab="logs">${esc(tr('Системные журналы'))}</button>
              <button type="button" class="btn sm" data-sys-tab="recovery">${esc(tr('Восстановление и откат'))}</button>
            </div>
          </section>`;
        wireTabClicks(viewEl, { isCurrent });
        return;
      }

      if (resolvedTab === 'diagnostics') {
        viewEl.innerHTML = `${tabsBar}<div id="diagControlHost"><div class="panel empty" aria-busy="true">${esc(tr('Загрузка диагностики…'))}</div></div>`;
        wireTabClicks(viewEl, { isCurrent });
        const bodyEl = document.getElementById('diagControlHost');
        const DIAG_STATUS_META = {
          healthy: { label: 'В норме', cls: 'b-ok' },
          warning: { label: 'Предупреждение', cls: 'b-warn' },
          critical: { label: 'Критическая ошибка', cls: 'b-bad' },
          recovery_in_progress: { label: 'Идёт восстановление', cls: 'b-warn' },
          recovered: { label: 'Восстановлено', cls: 'b-ok' },
          verification_pending: { label: 'Ожидает проверки', cls: 'b-mute' },
          external_unavailable: { label: 'Внешний сервис недоступен', cls: 'b-warn' },
          manual_intervention_required: { label: 'Требуется вмешательство', cls: 'b-bad' },
          not_verified: { label: 'Не проверено', cls: 'b-mute' },
        };
        const diagBadge = st => {
          const m = DIAG_STATUS_META[st] || DIAG_STATUS_META.not_verified;
          return badge(tr(m.label), m.cls);
        };
        let activeSub = window.__diagSubTab || 'health';
        const subTabs = [
          { key: 'health', label: 'Здоровье системы' },
          { key: 'presence', label: 'Присутствие сотрудников' },
          { key: 'employees', label: 'Учётные записи сотрудников' },
          { key: 'integrations', label: 'Диагностика интеграций' },
          { key: 'updates', label: 'Диагностика обновлений' },
          { key: 'history', label: 'История диагностики' },
        ];
        const empFilter = { search: '', severity: '', problemOnly: false };
        const presFilter = { status: '', q: '' };
        const histFilter = { from: '', to: '', employeeId: '', component: '', severity: '', version: '' };
        let diagPresTimer = null;
        const clearDiagPresTimer = () => { if (diagPresTimer) { clearTimeout(diagPresTimer); diagPresTimer = null; } };

        const renderDiagShell = () => {
          if (!bodyEl) return;
          bodyEl.innerHTML = `<div class="diag-subtabs" role="tablist" aria-label="${esc(tr('Разделы диагностики'))}">
            ${subTabs.map(st => `<button type="button" class="btn sm ${st.key === activeSub ? 'primary' : ''}" data-diag-sub="${esc(st.key)}" role="tab" aria-selected="${st.key === activeSub ? 'true' : 'false'}">${esc(tr(st.label))}</button>`).join('')}
          </div>
          <div id="diagSubBody"><div class="panel empty">${esc(tr('Загрузка диагностики…'))}</div></div>`;
          bodyEl.querySelectorAll('[data-diag-sub]').forEach(btn => {
            btn.onclick = () => {
              clearDiagPresTimer();
              activeSub = btn.dataset.diagSub || 'health';
              window.__diagSubTab = activeSub;
              renderDiagShell();
              loadDiagSub();
            };
          });
        };

        const loadDiagSub = async () => {
          const subEl = bodyEl?.querySelector('#diagSubBody');
          if (!subEl || !isCurrent()) return;
          try {
            if (activeSub === 'health') {
              const ov = await api('GET', '/api/admin/diagnostics/overview');
              if (!isCurrent()) return;
              const sh = ov.systemHealth || {};
              const app = sh.app || {};
              const dbInfo = sh.database || {};
              const res = sh.resources || {};
              const mem = res.memory || {};
              const disk = res.disk || {};
              const cpu = res.cpu || {};
              const lat = res.responseLatency || {};
              const jobs = sh.backgroundJobs || {};
              const out = sh.outboundIntegrations || {};
              const cfgSet = ov.settings || {};
              const ncEm = ov.nextcloudEmergency || {};
              const empSum = ov.employeeSummary || {};

              subEl.innerHTML = `<section class="panel">
                <div class="sys-card-head">
                  <div>
                    <h3>${esc(tr('Сводка состояния системы'))}</h3>
                    <div class="sub">${esc(tr('Данные собраны локально без внешних запросов к Nextcloud'))} · ${esc(formatStamp(sh.collectedAt))}</div>
                  </div>
                  ${diagBadge(ov.overallStatus)}
                </div>
                <div class="diag-actions-bar mt-12">
                  <button type="button" class="btn primary sm" id="btnDiagRunLocal">${esc(tr('Только локальная диагностика'))}</button>
                  <button type="button" class="btn sm" id="btnDiagRunFull">${esc(tr('Полная диагностика'))}</button>
                  <button type="button" class="btn sm" id="btnDiagSafeRecover">${esc(tr('Запустить безопасное восстановление'))}</button>
                  <button type="button" class="btn sm" id="btnDiagViewLastUpd">${esc(tr('Отчёт последнего обновления'))}</button>
                  <button type="button" class="btn sm ${cfgSet.pauseBackgroundDiagnostics ? 'primary' : ''}" id="btnDiagPauseBg">${esc(tr(cfgSet.pauseBackgroundDiagnostics ? 'Возобновить фоновую диагностику' : 'Пауза фоновой диагностики'))}</button>
                  <button type="button" class="btn sm ${ncEm.pauseBackground ? 'primary' : 'warn'}" id="btnDiagPauseNcBg">${esc(tr(ncEm.pauseBackground ? 'Возобновить фон Nextcloud' : 'Пауза всех фоновых запросов Nextcloud'))}</button>
                  <button type="button" class="btn sm danger" id="btnDiagEmergSuspend">${esc(tr(ncEm.suspendAll ? 'Снять аварийную блокировку интеграций' : 'Аварийная приостановка интеграций'))}</button>
                </div>
                <div id="diagActionFeedback" class="mt-8"></div>
              </section>

              <div class="sys-grid mt-12">
                <section class="panel sys-status-card">
                  <div class="sys-card-head"><h4>${esc(tr('Приложение и версия'))}</h4>${badge(app.status === 'operational' ? tr('Работает') : tr('Деградация'), app.status === 'operational' ? 'b-ok' : 'b-bad')}</div>
                  <div class="sys-card-val">${esc(fmtVerTag(app.version))}</div>
                  <div class="sub">Node.js ${esc(app.nodeVersion || '')} · PID ${Number(app.pid || 0)} · ${esc(formatDuration(app.uptimeSeconds))}</div>
                </section>
                <section class="panel sys-status-card">
                  <div class="sys-card-head"><h4>${esc(tr('База данных и схема'))}</h4>${badge(dbInfo.connected ? tr('Подключена') : tr('Недоступна'), dbInfo.connected ? 'b-ok' : 'b-bad')}</div>
                  <div class="sys-card-val">v${esc(dbInfo.schemaVersion || '—')} / v${esc(dbInfo.expectedSchemaVersion || '—')}</div>
                  <div class="sub">${esc(tr('Отклик БД'))}: ${dbInfo.latencyMs !== null && dbInfo.latencyMs !== undefined ? `${Number(dbInfo.latencyMs)} ms` : '—'}</div>
                </section>
                <section class="panel sys-status-card">
                  <div class="sys-card-head"><h4>${esc(tr('Процесс Passenger и CPU'))}</h4>${badge(sh.passenger?.detected ? 'Passenger' : tr('Обычный режим'), sh.passenger?.detected ? 'b-ok' : 'b-mute')}</div>
                  <div class="sys-card-val">${cpu.processPct !== null && cpu.processPct !== undefined ? `${cpu.processPct}%` : esc(tr('Недоступно на хостинге'))}</div>
                  <div class="sub">${cpu.loadAvg ? `Load: ${cpu.loadAvg.join(' / ')}` : esc(tr('Метрики loadavg недоступны в этой среде'))}</div>
                </section>
                <section class="panel sys-status-card">
                  <div class="sys-card-head"><h4>${esc(tr('Память и диск'))}</h4>${badge(sh.resourcePressure?.overloaded ? tr('Высокая нагрузка') : tr('В норме'), sh.resourcePressure?.overloaded ? 'b-warn' : 'b-ok')}</div>
                  <div class="sys-card-val">${Number(mem.rssMb || 0)} MB RSS</div>
                  <div class="sub">${esc(tr('Диск свободно'))}: ${disk.available && disk.freeMb !== null ? `${disk.freeMb} MB` : esc(tr('Недоступно на хостинге'))}</div>
                </section>
                <section class="panel sys-status-card">
                  <div class="sys-card-head"><h4>${esc(tr('Время ответа и очередь'))}</h4>${badge(jobs.queueHealth === 'healthy' ? tr('В норме') : tr('Загружена'), jobs.queueHealth === 'healthy' ? 'b-ok' : 'b-warn')}</div>
                  <div class="sys-card-val">${lat.avgMs !== null && lat.avgMs !== undefined ? `${lat.avgMs} ms` : '—'}</div>
                  <div class="sub">${esc(tr('Задачи'))}: ${Number(jobs.activeCount || 0)}/${Number(jobs.maxConcurrent || 2)} · ${esc(tr('Очередь'))}: ${Number(jobs.queuedCount || 0)}/${Number(jobs.maxQueueSize || 20)}</div>
                </section>
                <section class="panel sys-status-card">
                  <div class="sys-card-head"><h4>${esc(tr('Учётные записи и интеграции'))}</h4>${badge(`${Number(empSum.healthy || 0)}/${Number(empSum.total || 0)}`, Number(empSum.critical || 0) > 0 ? 'b-bad' : 'b-ok')}</div>
                  <div class="sys-card-val">NC: ${Number(empSum.nextcloudDecryptable || 0)}/${Number(empSum.nextcloudConfigured || 0)}</div>
                  <div class="sub">RPM: ${Number(out.requestsLastMinute || 0)} · Circuit: ${esc(out.circuitState || 'closed')}</div>
                </section>
                ${sh.employeePresence ? `<section class="panel sys-status-card">
                  <div class="sys-card-head"><h4>${esc(tr('Присутствие сотрудников'))}</h4>${badge(sh.employeePresence.enabled ? `${Number(sh.employeePresence.online || 0)} ${tr('В сети')}` : tr('Отключено'), sh.employeePresence.enabled ? 'b-ok' : 'b-mute')}</div>
                  <div class="sys-card-val">${Number(sh.employeePresence.online || 0)} / ${Number(sh.employeePresence.total || 0)}</div>
                  <div class="sub">${esc(tr('Отошёл'))}: ${Number(sh.employeePresence.away || 0)} · ${esc(tr('Не в сети'))}: ${Number(sh.employeePresence.offline || 0)} · ${esc(tr('Активных сессий'))}: ${Number(sh.employeePresence.activeSessionsTotal || 0)}</div>
                </section>` : ''}
              </div>

              ${(sh.recentCriticalErrors || []).length ? `<section class="panel mt-12">
                <h4>${esc(tr('Недавние критические ошибки'))}</h4>
                <div class="sys-table-wrap"><table>
                  <tr><th>${esc(tr('Код'))}</th><th>${esc(tr('Компонент'))}</th><th>${esc(tr('Сообщение'))}</th><th>${esc(tr('Повторов'))}</th><th>${esc(tr('Последний раз'))}</th></tr>
                  ${sh.recentCriticalErrors.map(er => `<tr>
                    <td><code>${esc(er.incidentCode || er.errorCode || '')}</code></td>
                    <td>${esc(er.component || '')}</td>
                    <td>${esc(er.message || '')}</td>
                    <td>${Number(er.occurrences || 1)}</td>
                    <td class="sub">${esc(formatStamp(er.lastSeenAt))}</td>
                  </tr>`).join('')}
                </table></div>
              </section>` : ''}

              <details class="panel mt-12" id="diagSettingsPanel">
                <summary><strong>${esc(tr('Настройки автоматизации диагностики и защиты от перегрузки'))}</strong></summary>
                <form id="diagSettingsForm" class="mt-12">
                  <div class="nc-toggles-grid">
                    ${[
                      ['preUpdateEnabled', 'Автоматическая пред-обновительная диагностика'],
                      ['postUpdateEnabled', 'Автоматическая пост-обновительная диагностика'],
                      ['scheduledLocalEnabled', 'Плановая локальная диагностика системы'],
                      ['employeeIntegrityEnabled', 'Проверка целостности учётных записей сотрудников'],
                      ['externalVerificationEnabled', 'Контролируемая внешняя проверка интеграций'],
                      ['autoRecoveryEnabled', 'Автоматическое безопасное восстановление'],
                      ['backgroundMonitoringEnabled', 'Фоновый мониторинг'],
                      ['criticalNotificationsEnabled', 'Уведомления о критических инцидентах'],
                    ].map(([k, lbl]) => `<label class="nc-toggle-item"><input type="checkbox" name="${k}" ${cfgSet[k] ? 'checked' : ''}><span>${esc(tr(lbl))}</span></label>`).join('')}
                  </div>
                  <div class="nc-limits-grid mt-12">
                    ${[
                      ['diagnosticIntervalSeconds', 'Интервал диагностики (сек)', 300, 86400],
                      ['maxConcurrentJobs', 'Макс. одновременных задач диагностики', 1, 8],
                      ['maxRetryAttempts', 'Макс. попыток восстановления', 0, 5],
                      ['externalRequestBudget', 'Бюджет внешних запросов диагностики', 1, 100],
                      ['historyRetentionDays', 'Хранение истории диагностики (дней)', 7, 365],
                      ['cpuPressureThresholdPct', 'Порог нагрузки CPU (%)', 50, 99],
                      ['memoryPressureThresholdPct', 'Порог памяти (%)', 50, 99],
                      ['dbLatencyThresholdMs', 'Порог отклика БД (мс)', 50, 5000],
                      ['appLatencyThresholdMs', 'Порог отклика приложения (мс)', 100, 15000],
                      ['minFreeDiskMb', 'Мин. свободного диска (МБ)', 64, 10240],
                      ['maxQueueSize', 'Макс. размер очереди задач', 5, 100],
                    ].map(([k, lbl, mn, mx]) => `<label class="nc-limit-item"><span>${esc(tr(lbl))}</span><input type="number" name="${k}" min="${mn}" max="${mx}" value="${Number(cfgSet[k] ?? 0)}"></label>`).join('')}
                  </div>
                  <div class="hdr-actions mt-12">
                    <button type="submit" class="btn primary">${esc(tr('Сохранить настройки диагностики'))}</button>
                  </div>
                </form>
              </details>`;

              const runDiagAction = async (payload, msgDone) => {
                const fb = subEl.querySelector('#diagActionFeedback');
                if (fb) fb.innerHTML = `<div class="sub">${esc(tr('Выполнение диагностики…'))}</div>`;
                try {
                  const r = await api('POST', '/api/admin/diagnostics/run', payload);
                  toast(msgDone);
                  if (fb && r?.run) {
                    fb.innerHTML = `<div class="alert-banner ${r.run.overallStatus === 'critical' ? 'alert-bad' : 'alert-ok'}">${diagBadge(r.run.overallStatus)} · ${esc(tr('Проверено'))}: ${Number(r.run.passedCount || 0)} OK / ${Number(r.run.warningCount || 0)} warn / ${Number(r.run.failedCount || 0)} fail · ${Number(r.run.outboundRequestsCount || 0)} ext req (${Number(r.run.durationMs || 0)} ms)</div>`;
                  }
                } catch (err) {
                  toast(err.message, true);
                  if (fb) fb.innerHTML = `<div class="alert-banner alert-bad">${esc(err.message)}</div>`;
                }
              };
              subEl.querySelector('#btnDiagRunLocal').onclick = () => runDiagAction({ mode: 'local', allowExternal: false, autoRecover: false }, tr('Локальная диагностика завершена'));
              subEl.querySelector('#btnDiagRunFull').onclick = () => runDiagAction({ mode: 'full', allowExternal: true, autoRecover: Boolean(cfgSet.autoRecoveryEnabled) }, tr('Полная диагностика завершена'));
              subEl.querySelector('#btnDiagSafeRecover').onclick = async () => {
                try {
                  const r = await api('POST', '/api/admin/diagnostics/recover', {});
                  toast(`${tr('Выполнено действий восстановления')}: ${Number(r?.actions?.length || 0)}`);
                  await loadDiagSub();
                } catch (err) { toast(err.message, true); }
              };
              subEl.querySelector('#btnDiagViewLastUpd').onclick = () => {
                activeSub = 'updates';
                window.__diagSubTab = 'updates';
                renderDiagShell();
                loadDiagSub();
              };
              subEl.querySelector('#btnDiagPauseBg').onclick = async () => {
                try {
                  await api('POST', '/api/admin/diagnostics/pause', { pauseBackgroundDiagnostics: !cfgSet.pauseBackgroundDiagnostics });
                  toast(tr('Настройки паузы обновлены'));
                  await loadDiagSub();
                } catch (err) { toast(err.message, true); }
              };
              subEl.querySelector('#btnDiagPauseNcBg').onclick = async () => {
                try {
                  await api('POST', '/api/admin/diagnostics/pause', { pauseNextcloudBackground: !ncEm.pauseBackground });
                  toast(tr('Настройки паузы обновлены'));
                  await loadDiagSub();
                } catch (err) { toast(err.message, true); }
              };
              subEl.querySelector('#btnDiagEmergSuspend').onclick = async () => {
                try {
                  await api('POST', '/api/admin/diagnostics/pause', { emergencyIntegrationSuspension: !ncEm.suspendAll });
                  toast(tr('Аварийный режим интеграций обновлён'));
                  await loadDiagSub();
                } catch (err) { toast(err.message, true); }
              };
              subEl.querySelector('#diagSettingsForm').onsubmit = async ev => {
                ev.preventDefault();
                const fd = new FormData(ev.currentTarget);
                const payload = {};
                for (const k of ['preUpdateEnabled', 'postUpdateEnabled', 'scheduledLocalEnabled', 'employeeIntegrityEnabled', 'externalVerificationEnabled', 'autoRecoveryEnabled', 'backgroundMonitoringEnabled', 'criticalNotificationsEnabled']) {
                  payload[k] = ev.currentTarget.querySelector(`[name="${k}"]`)?.checked || false;
                }
                for (const k of ['diagnosticIntervalSeconds', 'maxConcurrentJobs', 'maxRetryAttempts', 'externalRequestBudget', 'historyRetentionDays', 'cpuPressureThresholdPct', 'memoryPressureThresholdPct', 'dbLatencyThresholdMs', 'appLatencyThresholdMs', 'minFreeDiskMb', 'maxQueueSize']) {
                  payload[k] = Number(fd.get(k));
                }
                try {
                  await api('PUT', '/api/admin/diagnostics/settings', payload);
                  toast(tr('Настройки диагностики сохранены'));
                  await loadDiagSub();
                } catch (err) { toast(err.message, true); }
              };
            } else if (activeSub === 'presence') {
              clearDiagPresTimer();
              const qs = new URLSearchParams();
              if (presFilter.status) qs.set('status', presFilter.status);
              if (presFilter.q) qs.set('q', presFilter.q);
              const [sumData, cfgData] = await Promise.all([
                api('GET', `/api/presence/summary${qs.toString() ? `?${qs}` : ''}`),
                api('GET', '/api/admin/presence/settings'),
              ]);
              if (!isCurrent()) return;
              const ps = cfgData?.settings || {};
              const emps = sumData?.employees || [];
              const pStatusBadge = st => {
                if (st === 'online') return badge(tr('В сети'), 'b-ok');
                if (st === 'away') return badge(tr('Отошёл'), 'b-warn');
                if (st === 'offline') return badge(tr('Не в сети'), 'b-mute');
                return badge(tr('Ещё не входил'), 'b-mute');
              };
              subEl.innerHTML = `<section class="panel">
                <div class="sys-card-head">
                  <div>
                    <h3>${esc(tr('Мониторинг присутствия сотрудников в реальном времени'))}</h3>
                    <div class="sub">${esc(tr('Присутствие в системе не равно фактическому рабочему времени'))} · ${esc(tr('0 запросов к Nextcloud'))}</div>
                  </div>
                  ${badge(sumData.enabled ? tr('Включено') : tr('Отключено'), sumData.enabled ? 'b-ok' : 'b-mute')}
                </div>
                <div class="emp-pres-kpis mt-12">
                  ${[
                    ['', tr('Всего'), sumData.total, 'tone-all'],
                    ['online', tr('В сети'), sumData.online, 'tone-online'],
                    ['away', tr('Отошёл'), sumData.away, 'tone-away'],
                    ['offline', tr('Не в сети'), sumData.offline, 'tone-offline'],
                    ['never_logged_in', tr('Ещё не входил'), sumData.neverLoggedIn, 'tone-never'],
                  ].map(([val, lbl, cnt, tone]) => `<button type="button" class="emp-pres-kpi ${tone} ${presFilter.status === val ? 'is-active' : ''}" data-diag-pres-st="${esc(val)}"><strong>${Number(cnt || 0)}</strong><span>${esc(lbl)}</span></button>`).join('')}
                </div>
                <div class="diag-filters mt-12">
                  <input type="search" id="diagPresSearch" value="${esc(presFilter.q)}" placeholder="${esc(tr('Поиск'))}…">
                  <span class="sub">${esc(tr('Активных сессий'))}: <strong>${Number(sumData.activeSessionsTotal || 0)}</strong> · ${esc(tr('Обновлено'))}: ${esc(formatStamp(sumData.updatedAt))}</span>
                </div>
                <div class="sys-table-wrap mt-12"><table>
                  <tr>
                    <th>${esc(tr('Сотрудник'))}</th>
                    <th>${esc(tr('Статус'))}</th>
                    <th>${esc(tr('Последний вход'))}</th>
                    <th>${esc(tr('Последняя активность'))}</th>
                    <th>${esc(tr('Сессия / Сессии'))}</th>
                    <th>${esc(tr('Время разрыва связи'))}</th>
                  </tr>
                  ${emps.length ? emps.map(e => `<tr>
                    <td><strong>${esc(e.name)}</strong><div class="sub">${esc(e.title || e.department || e.role)}</div></td>
                    <td>${pStatusBadge(e.presenceStatus)}</td>
                    <td class="sub">${esc(formatStamp(e.lastLoginAt))}</td>
                    <td class="sub">${esc(formatStamp(e.lastActivityAt))}</td>
                    <td class="sub">${e.activeSessionsCount ? `${esc(formatDuration(e.currentSessionDurationSec))} (${Number(e.activeSessionsCount)})` : '0'}${Array.isArray(e.sessions) && e.sessions.length ? `<div class="sub">${esc(e.sessions.map(s => s.deviceLabel).join(', '))}</div>` : ''}</td>
                    <td class="sub">${e.disconnectedAt ? esc(formatStamp(e.disconnectedAt)) : '—'}</td>
                  </tr>`).join('') : `<tr><td colspan="6" class="empty">${esc(tr('Нет записей'))}</td></tr>`}
                </table></div>
              </section>

              <details class="panel mt-12" id="diagPresenceSettingsPanel">
                <summary><strong>${esc(tr('Настройки мониторинга присутствия'))}</strong></summary>
                <form id="diagPresenceSettingsForm" class="mt-12">
                  <div class="nc-toggles-grid">
                    <label class="nc-toggle-item"><input type="checkbox" name="enabled" ${ps.enabled ? 'checked' : ''}><span>${esc(tr('Включить мониторинг присутствия'))}</span></label>
                  </div>
                  <div class="nc-limits-grid mt-12">
                    <label class="nc-limit-item"><span>${esc(tr('Интервал heartbeat (сек)'))}</span><input type="number" name="heartbeatIntervalSeconds" min="15" max="300" value="${Number(ps.heartbeatIntervalSeconds || 60)}"></label>
                    <label class="nc-limit-item"><span>${esc(tr('Таймаут «Отошёл» (сек)'))}</span><input type="number" name="awayTimeoutSeconds" min="60" max="3600" value="${Number(ps.awayTimeoutSeconds || 300)}"></label>
                    <label class="nc-limit-item"><span>${esc(tr('Таймаут «Не в сети» (сек)'))}</span><input type="number" name="offlineTimeoutSeconds" min="45" max="1800" value="${Number(ps.offlineTimeoutSeconds || 180)}"></label>
                    <label class="nc-limit-item"><span>${esc(tr('Обновление панели (сек)'))}</span><input type="number" name="dashboardRefreshSeconds" min="10" max="300" value="${Number(ps.dashboardRefreshSeconds || 30)}"></label>
                    <label class="nc-limit-item"><span>${esc(tr('Хранение истории сессий (дней)'))}</span><input type="number" name="historyRetentionDays" min="1" max="365" value="${Number(ps.historyRetentionDays || 30)}"></label>
                    <label class="nc-limit-item"><span>${esc(tr('Видимость статусов присутствия'))}</span><select name="visibilityMode">
                      <option value="all_authenticated" ${ps.visibilityMode === 'all_authenticated' ? 'selected' : ''}>${esc(tr('Все авторизованные сотрудники'))}</option>
                      <option value="admins_and_managers" ${ps.visibilityMode === 'admins_and_managers' ? 'selected' : ''}>${esc(tr('Администраторы, HR и менеджеры'))}</option>
                      <option value="admins_only" ${ps.visibilityMode === 'admins_only' ? 'selected' : ''}>${esc(tr('Только администраторы'))}</option>
                    </select></label>
                  </div>
                  <div class="hdr-actions mt-12">
                    <button type="submit" class="btn primary">${esc(tr('Сохранить настройки присутствия'))}</button>
                  </div>
                </form>
              </details>`;

              subEl.querySelectorAll('[data-diag-pres-st]').forEach(btn => {
                btn.onclick = () => { presFilter.status = btn.dataset.diagPresSt || ''; loadDiagSub(); };
              });
              subEl.querySelector('#diagPresSearch').onchange = ev => { presFilter.q = ev.target.value.trim(); loadDiagSub(); };
              subEl.querySelector('#diagPresenceSettingsForm').onsubmit = async ev => {
                ev.preventDefault();
                const fd = new FormData(ev.currentTarget);
                try {
                  await api('PUT', '/api/admin/presence/settings', {
                    enabled: ev.currentTarget.querySelector('[name="enabled"]')?.checked || false,
                    heartbeatIntervalSeconds: Number(fd.get('heartbeatIntervalSeconds')),
                    awayTimeoutSeconds: Number(fd.get('awayTimeoutSeconds')),
                    offlineTimeoutSeconds: Number(fd.get('offlineTimeoutSeconds')),
                    dashboardRefreshSeconds: Number(fd.get('dashboardRefreshSeconds')),
                    historyRetentionDays: Number(fd.get('historyRetentionDays')),
                    visibilityMode: String(fd.get('visibilityMode') || 'all_authenticated'),
                  });
                  toast(tr('Настройки присутствия сохранены'));
                  await loadDiagSub();
                } catch (err) { toast(err.message, true); }
              };
              const refMs = Math.max(10, Number(ps.dashboardRefreshSeconds || 30)) * 1000;
              diagPresTimer = setTimeout(() => {
                if (!isCurrent() || activeSub !== 'presence' || !subEl.isConnected) return;
                if (document.visibilityState === 'hidden') return;
                const ae = document.activeElement;
                if (ae && ['INPUT', 'SELECT', 'TEXTAREA'].includes(ae.tagName)) return;
                loadDiagSub();
              }, refMs);
            } else if (activeSub === 'employees') {
              const qs = new URLSearchParams();
              if (empFilter.search) qs.set('search', empFilter.search);
              if (empFilter.severity) qs.set('severity', empFilter.severity);
              if (empFilter.problemOnly) qs.set('problemOnly', '1');
              const data = await api('GET', `/api/admin/diagnostics/employees${qs.toString() ? `?${qs}` : ''}`);
              if (!isCurrent()) return;
              const list = data.employees || [];
              const sum = data.summary || {};
              subEl.innerHTML = `<section class="panel">
                <div class="sys-card-head">
                  <div>
                    <h3>${esc(tr('Диагностика учётных записей сотрудников'))}</h3>
                    <div class="sub">${esc(tr('Локальная проверка целостности и расшифровки без внешних запросов'))}</div>
                  </div>
                  ${diagBadge(data.status)}
                </div>
                <div class="diag-filters mt-12">
                  <input type="search" id="diagEmpSearch" value="${esc(empFilter.search)}" placeholder="${esc(tr('Поиск'))}…">
                  <select id="diagEmpSeverity">
                    <option value="">${esc(tr('Все статусы'))}</option>
                    <option value="healthy" ${empFilter.severity === 'healthy' ? 'selected' : ''}>${esc(tr('В норме'))}</option>
                    <option value="warning" ${empFilter.severity === 'warning' ? 'selected' : ''}>${esc(tr('Предупреждение'))}</option>
                    <option value="critical" ${empFilter.severity === 'critical' ? 'selected' : ''}>${esc(tr('Критическая ошибка'))}</option>
                  </select>
                  <label class="emp-check-pill"><input type="checkbox" id="diagEmpProbOnly" ${empFilter.problemOnly ? 'checked' : ''}><span>${esc(tr('Только с проблемами'))}</span></label>
                  <span class="sub">${esc(tr('Всего'))}: ${Number(sum.total || 0)} · ${esc(tr('В норме'))}: ${Number(sum.healthy || 0)} · ${esc(tr('Ошибки'))}: ${Number(sum.critical || 0)}</span>
                </div>
                <div class="sys-table-wrap mt-12"><table>
                  <tr>
                    <th>${esc(tr('Сотрудник'))}</th>
                    <th>${esc(tr('Статус'))}</th>
                    <th>${esc(tr('Пароль / 2FA'))}</th>
                    <th>Nextcloud</th>
                    <th>Google Drive</th>
                    <th>${esc(tr('Проблемы'))}</th>
                    <th></th>
                  </tr>
                  ${list.length ? list.map(e => `<tr>
                    <td><strong>${esc(e.name)}</strong><div class="sub">${esc(e.email)} · ${esc(e.role)}</div></td>
                    <td>${diagBadge(e.status)}<div class="sub">${esc(e.accountStatus)}</div></td>
                    <td>${badge(e.password?.format || '—', e.password?.valid ? 'b-ok' : 'b-bad')} ${e.mfa?.enabled ? badge(e.mfa.decryptable === false ? '2FA ERR' : '2FA OK', e.mfa.decryptable === false ? 'b-bad' : 'b-ok') : badge('2FA off', 'b-mute')}</td>
                    <td>${e.integrations?.nextcloud?.configured ? badge(e.integrations.nextcloud.decryptable === false ? tr('Ошибка ключа') : e.integrations.nextcloud.status, e.integrations.nextcloud.decryptable === false ? 'b-bad' : (e.integrations.nextcloud.status === 'connected' ? 'b-ok' : 'b-warn')) : badge('—', 'b-mute')}</td>
                    <td>${e.integrations?.googleDrive?.configured ? badge(e.integrations.googleDrive.decryptable === false ? tr('Ошибка ключа') : e.integrations.googleDrive.status, e.integrations.googleDrive.decryptable === false ? 'b-bad' : 'b-ok') : badge('—', 'b-mute')}</td>
                    <td>${e.problems?.length ? e.problems.map(p => `<div class="sub"><code>${esc(p.code)}</code></div>`).join('') : '<span class="muted">—</span>'}</td>
                    <td><button type="button" class="btn sm" data-diag-emp="${Number(e.employeeId)}">${esc(tr('Диагностика'))}</button></td>
                  </tr>`).join('') : `<tr><td colspan="7" class="empty">${esc(tr('Нет записей'))}</td></tr>`}
                </table></div>
              </section>`;
              subEl.querySelector('#diagEmpSearch').onchange = ev => { empFilter.search = ev.target.value.trim(); loadDiagSub(); };
              subEl.querySelector('#diagEmpSeverity').onchange = ev => { empFilter.severity = ev.target.value; loadDiagSub(); };
              subEl.querySelector('#diagEmpProbOnly').onchange = ev => { empFilter.problemOnly = ev.target.checked; loadDiagSub(); };
              subEl.querySelectorAll('[data-diag-emp]').forEach(btn => {
                btn.onclick = async () => {
                  const eid = Number(btn.dataset.diagEmp);
                  btn.disabled = true;
                  try {
                    const r = await api('POST', '/api/admin/diagnostics/run', { mode: 'employee', employeeId: eid, allowExternal: false });
                    toast(`${tr('Диагностика сотрудника завершена')}: ${tr(DIAG_STATUS_META[r?.run?.overallStatus]?.label || r?.run?.overallStatus || '')}`);
                    await loadDiagSub();
                  } catch (err) { toast(err.message, true); }
                  finally { btn.disabled = false; }
                };
              });
            } else if (activeSub === 'integrations') {
              const data = await api('GET', '/api/admin/diagnostics/integrations');
              if (!isCurrent()) return;
              const comps = data.components || {};
              const compLabels = {
                nextcloudAuth: 'Авторизация Nextcloud',
                nextcloudFiles: 'Nextcloud Files',
                nextcloudTalk: 'Nextcloud Talk',
                googleDrive: 'Google Drive',
                claudeMcp: 'Claude MCP',
                oauthConfig: 'Конфигурация OAuth',
                externalAvailability: 'Доступность внешних сервисов',
                rateLimits: 'Лимиты запросов и защита',
                backgroundSync: 'Фоновая синхронизация',
                encryptionIntegrity: 'Целостность шифрования ключей',
              };
              subEl.innerHTML = `<section class="panel">
                <div class="sys-card-head">
                  <div>
                    <h3>${esc(tr('Диагностика интеграций'))}</h3>
                    <div class="sub">${esc(tr('Разделение локальных ошибок конфигурации и сбоев внешних сервисов'))}</div>
                  </div>
                  ${diagBadge(data.status)}
                </div>
                <div class="sys-grid mt-12">
                  ${Object.entries(comps).map(([k, v]) => `<section class="panel sys-status-card">
                    <div class="sys-card-head">
                      <h4>${esc(tr(compLabels[k] || k))}</h4>
                      ${diagBadge(v.status)}
                    </div>
                    <div class="sub mt-4">${v.failureScope === 'local_configuration' ? badge(tr('Локальная конфигурация'), 'b-bad') : (v.failureScope === 'external_service' ? badge(tr('Внешний сервис'), 'b-warn') : badge(tr('Локальная проверка'), 'b-mute'))}</div>
                    <div class="sub mt-8">${Object.entries(v).filter(([fk]) => !['status', 'failureScope'].includes(fk)).slice(0, 5).map(([fk, fv]) => `<div>${esc(fk)}: <strong>${esc(String(fv ?? '—'))}</strong></div>`).join('')}</div>
                    <div class="mt-8"><button type="button" class="btn sm" data-diag-comp="${esc(k)}">${esc(tr('Проверить компонент'))}</button></div>
                  </section>`).join('')}
                </div>
              </section>`;
              subEl.querySelectorAll('[data-diag-comp]').forEach(btn => {
                btn.onclick = async () => {
                  const comp = btn.dataset.diagComp;
                  btn.disabled = true;
                  try {
                    const r = await api('POST', '/api/admin/diagnostics/run', { mode: 'integration', component: comp, allowExternal: false });
                    toast(`${tr(compLabels[comp] || comp)}: ${tr(DIAG_STATUS_META[r?.run?.overallStatus]?.label || r?.run?.overallStatus || '')}`);
                    await loadDiagSub();
                  } catch (err) { toast(err.message, true); }
                  finally { btn.disabled = false; }
                };
              });
            } else if (activeSub === 'updates') {
              const data = await api('GET', '/api/admin/diagnostics/updates?limit=15');
              if (!isCurrent()) return;
              const items = data.items || [];
              const latest = data.latest;
              subEl.innerHTML = `<section class="panel">
                <div class="sys-card-head">
                  <h3>${esc(tr('Диагностика обновлений'))}</h3>
                  ${latest ? diagBadge(latest.status === 'passed' ? 'healthy' : (latest.status === 'failed' || latest.status === 'rolled_back' ? 'critical' : 'warning')) : badge(tr('Нет записей'), 'b-mute')}
                </div>
                ${latest ? `<div class="diag-diff-grid mt-12">
                  <div class="panel"><strong>${esc(tr('Версии и схема'))}</strong><div class="sub mt-4">${esc(fmtVerTag(latest.fromVersion))} → ${esc(fmtVerTag(latest.toVersion))} (schema ${esc(latest.schemaBefore || '—')} → ${esc(latest.schemaAfter || '—')})</div><div class="sub">${esc(tr('Начало'))}: ${esc(formatStamp(latest.startedAt))} · ${esc(tr('Конец'))}: ${esc(formatStamp(latest.finishedAt))}</div></div>
                  <div class="panel"><strong>${esc(tr('Целостность ключей и копии'))}</strong><div class="sub mt-4">${esc(tr('Ключи шифрования'))}: ${latest.comparison?.keyContinuityOk !== false ? badge(tr('Сохранены'), 'b-ok') : badge(tr('Изменены!'), 'b-bad')}</div><div class="sub mt-4">${esc(tr('Резервная копия'))}: ${latest.backupVerified ? badge(tr('Проверена'), 'b-ok') : badge(latest.backupId || '—', 'b-mute')} · ${esc(tr('Откат доступен'))}: ${latest.rollbackAvailable ? tr('Да') : tr('Нет')}</div></div>
                  <div class="panel"><strong>${esc(tr('Сравнение сотрудников и интеграций'))}</strong><div class="sub mt-4">${esc(tr('Сотрудники'))}: ${Number(latest.comparison?.employeeComparison?.before?.total ?? latest.preSnapshot?.employeeCounts?.total ?? 0)} → ${Number(latest.comparison?.employeeComparison?.after?.total ?? latest.postSnapshot?.employeeCounts?.total ?? 0)}</div><div class="sub">Nextcloud: ${Number(latest.comparison?.credentialComparison?.before?.nextcloudDecryptable ?? 0)} → ${Number(latest.comparison?.credentialComparison?.after?.nextcloudDecryptable ?? 0)} · ${esc(tr('Регрессий'))}: ${Number(latest.comparison?.criticalRegressions?.length || 0)}</div></div>
                </div>` : `<div class="empty mt-12">${esc(tr('Записи пред- и пост-обновительной диагностики появятся после следующего обновления'))}</div>`}
                ${items.length ? `<div class="sys-table-wrap mt-12"><table>
                  <tr><th>${esc(tr('Дата'))}</th><th>${esc(tr('Переход'))}</th><th>${esc(tr('Статус'))}</th><th>${esc(tr('Регрессий'))}</th><th>${esc(tr('Отчёт'))}</th></tr>
                  ${items.map(u => `<tr>
                    <td class="sub">${esc(formatStamp(u.startedAt))}</td>
                    <td>${esc(fmtVerTag(u.fromVersion))} → ${esc(fmtVerTag(u.toVersion))}</td>
                    <td>${badge(u.status, u.status === 'passed' ? 'b-ok' : (u.status === 'failed' || u.status === 'rolled_back' ? 'b-bad' : 'b-warn'))}</td>
                    <td>${Number(u.comparison?.criticalRegressions?.length || 0)}</td>
                    <td>${u.postRunUuid ? `<a class="btn sm" href="/api/v1/admin/diagnostics/runs/${encodeURIComponent(u.postRunUuid)}/export" target="_blank" rel="noopener">${esc(tr('Скачать JSON'))}</a>` : '—'}</td>
                  </tr>`).join('')}
                </table></div>` : ''}
              </section>`;
            } else if (activeSub === 'history') {
              const qs = new URLSearchParams();
              for (const [k, v] of Object.entries(histFilter)) {
                if (v) qs.set(k, v);
              }
              const data = await api('GET', `/api/admin/diagnostics/history${qs.toString() ? `?${qs}` : ''}`);
              if (!isCurrent()) return;
              const items = data.items || [];
              subEl.innerHTML = `<section class="panel">
                <h3>${esc(tr('История диагностики'))}</h3>
                <div class="diag-filters mt-12">
                  <input type="date" id="diagHistFrom" value="${esc(histFilter.from)}" aria-label="${esc(tr('Дата с'))}">
                  <input type="date" id="diagHistTo" value="${esc(String(histFilter.to || '').slice(0, 10))}" aria-label="${esc(tr('Дата по'))}">
                  <input type="text" id="diagHistComp" value="${esc(histFilter.component)}" placeholder="${esc(tr('Компонент'))}">
                  <input type="text" id="diagHistVer" value="${esc(histFilter.version)}" placeholder="${esc(tr('Версия'))}">
                  <select id="diagHistSev">
                    <option value="">${esc(tr('Все статусы'))}</option>
                    ${Object.entries(DIAG_STATUS_META).map(([k, m]) => `<option value="${esc(k)}" ${histFilter.severity === k ? 'selected' : ''}>${esc(tr(m.label))}</option>`).join('')}
                  </select>
                  <button type="button" class="btn sm" id="btnDiagHistApply">${esc(tr('Применить'))}</button>
                </div>
                <div class="sys-table-wrap mt-12"><table>
                  <tr>
                    <th>${esc(tr('Дата'))}</th>
                    <th>${esc(tr('Источник'))}</th>
                    <th>${esc(tr('Версия'))}</th>
                    <th>${esc(tr('Статус'))}</th>
                    <th>OK / Warn / Fail</th>
                    <th>${esc(tr('Длительность'))}</th>
                    <th>${esc(tr('Отчёт'))}</th>
                  </tr>
                  ${items.length ? items.map(r => `<tr>
                    <td class="sub">${esc(formatStamp(r.startedAt))}</td>
                    <td>${esc(r.triggerSource)} (${esc(r.runKind)})</td>
                    <td>${esc(fmtVerTag(r.appVersion))}</td>
                    <td>${diagBadge(r.overallStatus)}</td>
                    <td>${Number(r.passedCount || 0)} / ${Number(r.warningCount || 0)} / ${Number(r.failedCount || 0)}</td>
                    <td class="sub">${Number(r.durationMs || 0)} ms</td>
                    <td><a class="btn sm" href="/api/v1/admin/diagnostics/runs/${encodeURIComponent(r.runUuid)}/export" target="_blank" rel="noopener">${esc(tr('Скачать JSON'))}</a></td>
                  </tr>`).join('') : `<tr><td colspan="7" class="empty">${esc(tr('Нет записей'))}</td></tr>`}
                </table></div>
              </section>`;
              subEl.querySelector('#btnDiagHistApply').onclick = () => {
                histFilter.from = subEl.querySelector('#diagHistFrom').value || '';
                histFilter.to = subEl.querySelector('#diagHistTo').value ? `${subEl.querySelector('#diagHistTo').value} 23:59:59` : '';
                histFilter.component = subEl.querySelector('#diagHistComp').value.trim();
                histFilter.version = subEl.querySelector('#diagHistVer').value.trim();
                histFilter.severity = subEl.querySelector('#diagHistSev').value;
                loadDiagSub();
              };
            }
          } catch (err) {
            if (isCurrent()) subEl.innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
          }
        };

        renderDiagShell();
        await loadDiagSub();
        return;
      }

      if (resolvedTab === 'nextcloud') {
        viewEl.innerHTML = `${tabsBar}<div id="ncControlHost"><div class="panel empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></div>`;
        wireTabClicks(viewEl, { isCurrent });

        const loadNcCenter = async () => {
          const host = document.getElementById('ncControlHost');
          if (!host) return;
          try {
            const data = await api('GET', `/api/admin/nextcloud/dashboard?range=${encodeURIComponent(ncDashboardRange)}`);
            if (!isCurrent() || !host.isConnected) return;
            const s = data.settings || {};
            const eff = data.effective || {};
            const live = data.live || {};
            const sum = data.summary || {};
            const rt = data.runtime || {};
            const dist = sum.statusDistribution || {};
            const topComp = sum.topComponent || null;
            const emgClass = s.suspendAll ? 'is-suspended' : (s.pauseBackground ? 'is-paused' : '');
            const emgBadge = s.suspendAll
              ? badge(tr('Весь трафик приостановлен'), 'b-bad')
              : (s.pauseBackground
                ? badge(tr('Фоновые запросы на паузе'), 'b-warn')
                : badge(tr('Защита активна'), 'b-ok'));
            const cbCls = rt.circuitState === 'open' ? 'b-bad' : (rt.circuitState === 'half_open' ? 'b-warn' : 'b-ok');
            const cbLbl = rt.circuitState === 'open'
              ? `${tr('Открыт')} (${rt.circuitRemainingSec}s)`
              : (rt.circuitState === 'half_open' ? tr('Пробное восстановление') : tr('Закрыт'));

            host.innerHTML = `<div class="nc-ctrl-stack">
              <section class="panel nc-emg-panel ${emgClass}">
                <div class="sys-card-head">
                  <div>
                    <h2>${esc(tr('Аварийная защита сервера Nextcloud'))}</h2>
                    <div class="sub">${esc(tr('Мгновенно действует во всех воркерах Passenger и сохраняется после перезапуска без потери учётных данных.'))}</div>
                  </div>
                  ${emgBadge}
                </div>
                <div class="nc-emg-actions">
                  <input type="text" class="nc-emg-reason" id="ncEmgReason" maxlength="280" placeholder="${esc(tr('Причина паузы (необязательно)…'))}" value="${esc(s.emergencyReason || '')}">
                  <button type="button" class="btn sm ${s.pauseBackground ? 'primary' : 'warn'}" id="ncBtnPauseBg">
                    ${esc(s.pauseBackground ? tr('Возобновить фоновые запросы') : tr('Приостановить все фоновые запросы Nextcloud'))}
                  </button>
                  <button type="button" class="btn sm ${s.suspendAll ? 'primary' : 'danger'}" id="ncBtnSuspendAll">
                    ${esc(s.suspendAll ? tr('Возобновить весь трафик Nextcloud') : tr('Приостановить ВЕСЬ трафик Nextcloud'))}
                  </button>
                  ${(rt.cooldownRemainingSec > 0 || rt.circuitState !== 'closed' || rt.adaptiveBgRemainingSec > 0)
                    ? `<button type="button" class="btn sm" id="ncBtnResetRuntime">${esc(tr('Сбросить паузу / circuit breaker'))}</button>`
                    : ''}
                </div>
              </section>

              <section class="panel">
                <div class="sys-card-head">
                  <div>
                    <h2>${esc(tr('Мониторинг исходящих запросов Nextcloud'))}</h2>
                    <div class="sub">${esc(tr('Используются только локальные метрики — эта панель не создаёт дополнительных запросов к Nextcloud.'))}</div>
                  </div>
                  <div class="nc-range-bar">
                    ${['1h', '24h', '7d', '30d'].map(r => `<button type="button" class="btn sm ${ncDashboardRange === r ? 'primary' : ''}" data-nc-range="${r}">${esc(r)}</button>`).join('')}
                    <button type="button" class="btn sm" id="ncRefreshDash">↻ ${esc(tr('Обновить'))}</button>
                  </div>
                </div>
                <div class="nc-kpi-grid mt-12">
                  <div class="nc-kpi-card">
                    <span class="nc-kpi-label">${esc(tr('Запросов в минуту / час'))}</span>
                    <span class="nc-kpi-val">${Number(live.requestsPerMinute || 0)} / ${Number(live.requestsPerHour || 0)}</span>
                    <span class="nc-kpi-sub">${esc(tr('Лимит'))}: ${Number(s.globalRpmLimit || 60)}/min</span>
                  </div>
                  <div class="nc-kpi-card">
                    <span class="nc-kpi-label">${esc(tr('Активные / в очереди'))}</span>
                    <span class="nc-kpi-val">${Number(live.activeRequests || 0)} / ${Number(live.queuedRequests || 0)}</span>
                    <span class="nc-kpi-sub">${esc(tr('Макс. одновременных'))}: ${Number(s.maxConcurrentRequests || 3)}</span>
                  </div>
                  <div class="nc-kpi-card">
                    <span class="nc-kpi-label">${esc(tr('Интерактивные / Фоновые'))}</span>
                    <span class="nc-kpi-val">${Number(sum.interactiveRequests || 0)} / ${Number(sum.backgroundRequests || 0)}</span>
                    <span class="nc-kpi-sub">${esc(tr('Успешно / Ошибки'))}: ${Number(sum.successCount || 0)} / ${Number(sum.failureCount || 0)}</span>
                  </div>
                  <div class="nc-kpi-card">
                    <span class="nc-kpi-label">${esc(tr('Среднее время ответа'))}</span>
                    <span class="nc-kpi-val">${Number(sum.avgResponseMs || 0)} ms</span>
                    <span class="nc-kpi-sub">${esc(tr('Последнее'))}: ${Number(live.lastLatencyMs || 0)} ms</span>
                  </div>
                  <div class="nc-kpi-card">
                    <span class="nc-kpi-label">${esc(tr('Подавлено дубликатов / 429 / Повторов'))}</span>
                    <span class="nc-kpi-val">${Number(sum.suppressedDuplicates || 0)} / ${Number(sum.rateLimitedRequests || 0)} / ${Number(sum.retryAttempts || 0)}</span>
                    <span class="nc-kpi-sub">${esc(tr('Заблокировано локально'))}: ${Number(sum.blockedRequests || 0)}</span>
                  </div>
                  <div class="nc-kpi-card">
                    <span class="nc-kpi-label">${esc(tr('Circuit Breaker / Cooldown'))}</span>
                    <span class="nc-kpi-val">${badge(cbLbl, cbCls)}</span>
                    <span class="nc-kpi-sub">${rt.cooldownRemainingSec > 0 ? `${esc(tr('Пауза'))}: ${rt.cooldownRemainingSec}s` : esc(tr('Ограничений нет'))}</span>
                  </div>
                  <div class="nc-kpi-card">
                    <span class="nc-kpi-label">${esc(tr('Наибольшая нагрузка'))}</span>
                    <span class="nc-kpi-val">${topComp ? esc(tr(NC_COMPONENT_LABELS[topComp.component] || topComp.component)) : '—'}</span>
                    <span class="nc-kpi-sub">${topComp ? `${topComp.totalRequests} ${esc(tr('запросов'))}` : esc(tr('Нет данных'))}</span>
                  </div>
                  <div class="nc-kpi-card">
                    <span class="nc-kpi-label">${esc(tr('Последний успех / сбой'))}</span>
                    <span class="nc-kpi-sub">✓ ${esc(formatStamp(live.lastSuccessAt))}</span>
                    <span class="nc-kpi-sub">✕ ${esc(formatStamp(live.lastFailureAt))} ${live.lastFailureCode ? `(${esc(live.lastFailureCode)})` : ''}</span>
                  </div>
                </div>

                <div class="nc-status-pills">
                  ${badge(`2xx: ${Number(dist['2xx'] || 0)}`, 'b-ok')}
                  ${badge(`3xx: ${Number(dist['3xx'] || 0)}`, 'b-mute')}
                  ${badge(`401: ${Number(dist['401'] || 0)}`, Number(dist['401']) ? 'b-bad' : 'b-mute')}
                  ${badge(`403: ${Number(dist['403'] || 0)}`, Number(dist['403']) ? 'b-warn' : 'b-mute')}
                  ${badge(`404: ${Number(dist['404'] || 0)}`, 'b-mute')}
                  ${badge(`429: ${Number(dist['429'] || 0)}`, Number(dist['429']) ? 'b-bad' : 'b-mute')}
                  ${badge(`5xx: ${Number(dist['5xx'] || 0)}`, Number(dist['5xx']) ? 'b-bad' : 'b-mute')}
                  ${badge(`${tr('Таймаут')}: ${Number(dist.timeout || 0)}`, Number(dist.timeout) ? 'b-warn' : 'b-mute')}
                  ${badge(`${tr('Заблокировано')}: ${Number(dist.blocked || 0)}`, 'b-mute')}
                </div>

                <div class="nc-chart-wrap">${renderNcHistoryChartSvg(data.series)}</div>

                <div class="nc-tables-grid">
                  <div>
                    <h3>${esc(tr('Запросы по компонентам'))}</h3>
                    ${(data.byComponent || []).length ? `<table class="mt-8">
                      <tr><th>${esc(tr('Компонент'))}</th><th>${esc(tr('Всего'))}</th><th>${esc(tr('Интеракт. / Фон'))}</th><th>429 / 403</th><th>${esc(tr('Дубл.'))}</th><th>ms</th></tr>
                      ${data.byComponent.map(c => `<tr>
                        <td>${esc(tr(NC_COMPONENT_LABELS[c.component] || c.component))}</td>
                        <td><b>${c.totalRequests}</b></td>
                        <td>${c.interactiveRequests} / ${c.backgroundRequests}</td>
                        <td>${c.status429} / ${c.status403}</td>
                        <td>${c.dedupedCount}</td>
                        <td>${c.avgLatencyMs}</td>
                      </tr>`).join('')}
                    </table>` : `<div class="empty mt-8">${esc(tr('Нет данных'))}</div>`}
                  </div>
                  <div>
                    <h3>${esc(tr('Запросы по сотрудникам'))}</h3>
                    ${(data.byEmployee || []).length ? `<table class="mt-8">
                      <tr><th>${esc(tr('Сотрудник'))}</th><th>${esc(tr('Всего'))}</th><th>${esc(tr('Интеракт. / Фон'))}</th><th>${esc(tr('Ошибки'))}</th><th>429</th></tr>
                      ${data.byEmployee.map(e => `<tr>
                        <td>${esc(e.employeeName)}</td>
                        <td><b>${e.totalRequests}</b></td>
                        <td>${e.interactiveRequests} / ${e.backgroundRequests}</td>
                        <td>${e.failureCount}</td>
                        <td>${e.rateLimitedCount}</td>
                      </tr>`).join('')}
                    </table>` : `<div class="empty mt-8">${esc(tr('Нет данных'))}</div>`}
                  </div>
                </div>
              </section>

              <form id="ncControlForm" class="panel">
                <h2>${esc(tr('Режим работы и управление функциями Nextcloud'))}</h2>
                <div class="nc-mode-grid">
                  <label class="nc-mode-card ${s.operatingMode === 'manual' ? 'is-selected' : ''}">
                    <span class="nc-mode-head"><input type="radio" name="operatingMode" value="manual" ${s.operatingMode === 'manual' ? 'checked' : ''}><span>${esc(tr('Ручной режим (Manual)'))}</span></span>
                    <span class="sub">${esc(tr('Все фоновые запросы, автопереподключение и фоновая проверка отключены. Подключение только при явном открытии сотрудником.'))}</span>
                  </label>
                  <label class="nc-mode-card ${s.operatingMode === 'balanced' ? 'is-selected' : ''}">
                    <span class="nc-mode-head"><input type="radio" name="operatingMode" value="balanced" ${s.operatingMode === 'balanced' ? 'checked' : ''}><span>${esc(tr('Сбалансированный (Balanced)'))}</span></span>
                    <span class="sub">${esc(tr('Рекомендуется. Строгие лимиты, кэширование, приоритет интерактивных действий и контролируемый мониторинг.'))}</span>
                  </label>
                  <label class="nc-mode-card ${s.operatingMode === 'automatic' ? 'is-selected' : ''}">
                    <span class="nc-mode-head"><input type="radio" name="operatingMode" value="automatic" ${s.operatingMode === 'automatic' ? 'checked' : ''}><span>${esc(tr('Автоматический (Automatic)'))}</span></span>
                    <span class="sub">${esc(tr('Включает выбранные фоновые функции с соблюдением глобальных и пользовательских лимитов и адаптивной защитой.'))}</span>
                  </label>
                </div>

                <h3 class="mt-12">${esc(tr('Независимое управление функциями'))}</h3>
                <div class="nc-toggle-grid">
                  ${[
                    ['autoConnectEnabled', 'Автоматическое подключение Nextcloud'],
                    ['autoAuthVerifyEnabled', 'Автоматическая проверка авторизации'],
                    ['backgroundMonitoringEnabled', 'Фоновый мониторинг'],
                    ['autoReconnectEnabled', 'Автоматическое переподключение'],
                    ['filesBackgroundSyncEnabled', 'Фоновая синхронизация Nextcloud Files'],
                    ['talkBackgroundPollingEnabled', 'Фоновый опрос Nextcloud Talk'],
                    ['unreadPollingEnabled', 'Опрос непрочитанных сообщений'],
                    ['autoIncidentRecoveryEnabled', 'Автоматическое закрытие инцидентов при восстановлении'],
                    ['scheduledVerificationEnabled', 'Плановая проверка подключений сотрудников'],
                  ].map(([key, label]) => `<label class="nc-toggle-item">
                    <input type="checkbox" name="${key}" ${s[key] ? 'checked' : ''}>
                    <span>${esc(tr(label))} ${eff[key] !== Boolean(s[key]) ? `<span class="sub">(${esc(tr('переопределено режимом'))})</span>` : ''}</span>
                  </label>`).join('')}
                </div>

                <h3 class="mt-12">${esc(tr('Лимиты и защита сервера Nextcloud'))}</h3>
                <div class="nc-limit-grid">
                  ${[
                    ['globalRpmLimit', 'Глобальный лимит (запросов/мин)', 5, 600],
                    ['perUserRpmLimit', 'Лимит на сотрудника (запросов/мин)', 2, 120],
                    ['maxConcurrentRequests', 'Макс. одновременных запросов', 1, 20],
                    ['monitoringIntervalSeconds', 'Интервал мониторинга (сек)', 300, 86400],
                    ['talkPollIntervalSeconds', 'Интервал опроса Talk (сек)', 5, 300],
                    ['filesRefreshIntervalSeconds', 'Интервал обновления Files (сек)', 15, 3600],
                    ['requestTimeoutMs', 'Таймаут подключения (мс)', 2000, 60000],
                    ['retryIntervalSeconds', 'Интервал повторной попытки (сек)', 15, 86400],
                    ['maxRetryAttempts', 'Макс. количество повторов', 0, 5],
                    ['rateLimitCooldownSeconds', 'Пауза при rate-limit 429 (сек)', 10, 3600],
                    ['circuitBreakerRecoverySeconds', 'Восстановление circuit breaker (сек)', 15, 3600],
                    ['highLatencyThresholdMs', 'Порог высокой задержки (мс)', 1000, 30000],
                  ].map(([key, label, min, max]) => `<label class="nc-limit-field">
                    <span>${esc(tr(label))}</span>
                    <input type="number" name="${key}" min="${min}" max="${max}" value="${Number(s[key] ?? 0)}" required>
                  </label>`).join('')}
                </div>

                <div class="hdr-actions mt-12">
                  <button type="submit" class="btn primary" id="ncSaveControlBtn">${esc(tr('Сохранить настройки Nextcloud'))}</button>
                </div>
              </form>
            </div>`;

            host.querySelectorAll('[data-nc-range]').forEach(btn => {
              btn.onclick = () => { ncDashboardRange = btn.dataset.ncRange; loadNcCenter(); };
            });
            document.getElementById('ncRefreshDash')?.addEventListener('click', () => loadNcCenter());

            document.getElementById('ncBtnPauseBg')?.addEventListener('click', async () => {
              const nextVal = !s.pauseBackground;
              const reason = document.getElementById('ncEmgReason')?.value?.trim() || '';
              try {
                await api('POST', '/api/admin/nextcloud/emergency', { pauseBackground: nextVal, reason });
                toast(nextVal ? tr('Фоновые запросы Nextcloud приостановлены') : tr('Фоновые запросы Nextcloud возобновлены'));
                await loadNcCenter();
              } catch (err) { toast(err.message, true); }
            });

            document.getElementById('ncBtnSuspendAll')?.addEventListener('click', async () => {
              const nextVal = !s.suspendAll;
              if (nextVal && !confirm(tr('Приостановить ВЕСЬ трафик Nextcloud (включая интерактивные операции Files и Talk)?'))) return;
              const reason = document.getElementById('ncEmgReason')?.value?.trim() || '';
              try {
                await api('POST', '/api/admin/nextcloud/emergency', { suspendAll: nextVal, reason });
                toast(nextVal ? tr('Весь трафик Nextcloud приостановлен') : tr('Трафик Nextcloud возобновлён'));
                await loadNcCenter();
              } catch (err) { toast(err.message, true); }
            });

            document.getElementById('ncBtnResetRuntime')?.addEventListener('click', async () => {
              try {
                await api('POST', '/api/admin/nextcloud/runtime/reset', {});
                toast(tr('Состояние паузы и circuit breaker сброшено'));
                await loadNcCenter();
              } catch (err) { toast(err.message, true); }
            });

            const ctrlForm = document.getElementById('ncControlForm');
            if (ctrlForm) {
              ctrlForm.querySelectorAll('input[name="operatingMode"]').forEach(r => {
                r.onchange = () => {
                  ctrlForm.querySelectorAll('.nc-mode-card').forEach(c => c.classList.remove('is-selected'));
                  r.closest('.nc-mode-card')?.classList.add('is-selected');
                };
              });
              ctrlForm.onsubmit = async ev => {
                ev.preventDefault();
                const fd = new FormData(ctrlForm);
                const payload = {
                  operatingMode: String(fd.get('operatingMode') || 'balanced'),
                  autoConnectEnabled: ctrlForm.querySelector('input[name="autoConnectEnabled"]').checked,
                  autoAuthVerifyEnabled: ctrlForm.querySelector('input[name="autoAuthVerifyEnabled"]').checked,
                  backgroundMonitoringEnabled: ctrlForm.querySelector('input[name="backgroundMonitoringEnabled"]').checked,
                  autoReconnectEnabled: ctrlForm.querySelector('input[name="autoReconnectEnabled"]').checked,
                  filesBackgroundSyncEnabled: ctrlForm.querySelector('input[name="filesBackgroundSyncEnabled"]').checked,
                  talkBackgroundPollingEnabled: ctrlForm.querySelector('input[name="talkBackgroundPollingEnabled"]').checked,
                  unreadPollingEnabled: ctrlForm.querySelector('input[name="unreadPollingEnabled"]').checked,
                  autoIncidentRecoveryEnabled: ctrlForm.querySelector('input[name="autoIncidentRecoveryEnabled"]').checked,
                  scheduledVerificationEnabled: ctrlForm.querySelector('input[name="scheduledVerificationEnabled"]').checked,
                  globalRpmLimit: Number(fd.get('globalRpmLimit')),
                  perUserRpmLimit: Number(fd.get('perUserRpmLimit')),
                  maxConcurrentRequests: Number(fd.get('maxConcurrentRequests')),
                  monitoringIntervalSeconds: Number(fd.get('monitoringIntervalSeconds')),
                  talkPollIntervalSeconds: Number(fd.get('talkPollIntervalSeconds')),
                  filesRefreshIntervalSeconds: Number(fd.get('filesRefreshIntervalSeconds')),
                  requestTimeoutMs: Number(fd.get('requestTimeoutMs')),
                  retryIntervalSeconds: Number(fd.get('retryIntervalSeconds')),
                  maxRetryAttempts: Number(fd.get('maxRetryAttempts')),
                  rateLimitCooldownSeconds: Number(fd.get('rateLimitCooldownSeconds')),
                  circuitBreakerRecoverySeconds: Number(fd.get('circuitBreakerRecoverySeconds')),
                  highLatencyThresholdMs: Number(fd.get('highLatencyThresholdMs')),
                };
                try {
                  await api('PUT', '/api/admin/nextcloud/control', payload);
                  toast(tr('Настройки контроля Nextcloud сохранены'));
                  await loadNcCenter();
                } catch (err) { toast(err.message, true); }
              };
            }
          } catch (err) {
            if (isCurrent()) host.innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
          }
        };

        await loadNcCenter();
        return;
      }

      if (resolvedTab === 'updates') {
        const info = sysInfo || {};
        const upd = overview?.updates || {};
        const pending = (info.history || []).find(job => ['queued', 'running'].includes(job.state));
        const au = info.autoUpdate || upd.autoUpdate || {};
        const git = info.git || upd.git || null;
        const compat = upd.compatibility || {
          nodeActual: overview?.app?.nodeVersion || '',
          nodeRequired: '>=22.0.0',
          nodeCompatible: true,
          schemaCurrent: overview?.health?.schemaVersion || '',
          schemaTarget: overview?.health?.targetSchemaVersion || '',
          sha256: info.latest?.digest || null,
          sha256FormatValid: Boolean(info.latest?.digest && /^sha256:[a-f0-9]{64}$/i.test(String(info.latest.digest))),
        };
        const lastAttempt = upd.lastAttempt || (info.history || [])[0] || null;
        const stages = upd.stageSteps || [];
        const failureDiag = upd.failureDiagnostics || (info.lastFailure ? {
          at: info.lastFailure.at,
          version: info.lastFailure.version,
          affectedStage: 'unknown',
          sanitizedError: info.lastFailure.reason || '',
          rollbackResult: 'preserved_active',
          recommendedAction: 'action_inspect_system_logs',
        } : null);

        const localTzOffsetMin = -new Date().getTimezoneOffset();
        const tzSign = localTzOffsetMin >= 0 ? '+' : '-';
        const absOff = Math.abs(localTzOffsetMin);
        const tzLabel = `${Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local'} (UTC${tzSign}${Math.floor(absOff / 60)}${absOff % 60 ? ':' + String(absOff % 60).padStart(2, '0') : ''})`;
        const hourOpts = [`<option value="">${esc(tr('Любой час'))}</option>`, ...Array.from({ length: 24 }, (_, h) => {
          const hh = String(h).padStart(2, '0') + ':00';
          return `<option value="${h}" ${au.preferredHourLocal === h ? 'selected' : ''}>${hh} — ${String((h + 1) % 24).padStart(2, '0')}:00</option>`;
        })].join('');

        const btn = (action, label, disabled, cls = '') =>
          `<button type="button" class="btn ${cls}" data-act="system-action" data-action="${action}" ${disabled ? 'disabled' : ''}>${esc(tr(label))}</button>`;

        viewEl.innerHTML = `
          ${tabsBar}
          <div id="sysUpdateBanner">${renderUpdateBannerHtml(info)}</div>

          ${failureDiag ? `<section class="panel sys-failure-box" role="alert">
            <div class="sec-panel-head">
              <div>
                <h2>${esc(tr('Предыдущая попытка обновления завершилась сбоем'))}</h2>
                <p class="sub">${esc(formatStamp(failureDiag.at))}${failureDiag.version ? ` · ${esc(fmtVerTag(failureDiag.version))}` : ''}</p>
              </div>
              ${badge(tr(STAGE_LABEL_KEYS[failureDiag.affectedStage] || 'Сбой установки'), 'b-bad')}
            </div>
            <div class="ro-grid mt-8">
              <div><span>${esc(tr('Затронутый этап'))}</span>${esc(tr(STAGE_LABEL_KEYS[failureDiag.affectedStage] || 'Не определён'))}</div>
              <div><span>${esc(tr('Результат защиты / отката'))}</span>${esc(tr(ROLLBACK_RESULT_TEXT[failureDiag.rollbackResult] || failureDiag.rollbackResult))}</div>
              ${failureDiag.failingTable ? `<div><span>${esc(tr('Таблица БД'))}</span><code>${esc(failureDiag.failingTable)}</code></div>` : ''}
              ${failureDiag.failingConstraint ? `<div><span>${esc(tr('Ограничение'))}</span><code>${esc(failureDiag.failingConstraint)}</code></div>` : ''}
            </div>
            <div class="mt-8"><b>${esc(tr('Причина'))}:</b> <span>${esc(failureDiag.sanitizedError || tr('Неизвестная ошибка'))}</span></div>
            <div class="sub mt-4"><b>${esc(tr('Рекомендуемое действие'))}:</b> ${esc(tr(FAILURE_ACTION_TEXT[failureDiag.recommendedAction] || FAILURE_ACTION_TEXT.action_inspect_system_logs))}</div>
            ${failureDiag.stderrTail ? `<details class="mt-8"><summary>${esc(tr('Диагностический фрагмент вывода'))}</summary><pre class="code-box mt-4">${esc(failureDiag.stderrTail)}</pre></details>` : ''}
          </section>` : ''}

          <div class="sys-status-grid">
            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Версии GitHub Releases'))}</h3>
                ${info.available
                  ? badge(tr('Доступно обновление'), 'b-warn')
                  : (info.latest ? badge(tr('Релиз актуален'), 'b-ok') : badge(tr('Нажмите «Проверить»'), 'b-mute'))}
              </div>
              <div class="sys-card-val">${esc(fmtVerTag(info.current))} → ${info.latest?.version ? esc(fmtVerTag(info.latest.version)) : esc(tr('не проверен'))}</div>
              <div class="sub">${esc(tr('Дата выпуска'))}: ${esc(formatStamp(info.latest?.published))} · ${esc(tr('Проверка'))}: ${esc(formatStamp(info.checkedAt))}</div>
              ${(info.remoteCheckError?.message || upd.remoteCheckError?.message) ? `<div class="sub sys-inline-warn mt-4">${esc(tr('Ошибка проверки'))}: ${esc(info.remoteCheckError?.message || upd.remoteCheckError?.message)}</div>` : ''}
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Совместимость и SHA-256'))}</h3>
                ${compat.nodeCompatible !== false ? badge(tr('Совместимо'), 'b-ok') : badge(tr('Требуется проверка'), 'b-bad')}
              </div>
              <div class="sub">Node.js: <b>${esc(compat.nodeActual || '—')}</b> (${esc(compat.nodeRequired || '>=22')}) · ${esc(tr('Схема'))}: <code>v${esc(compat.schemaCurrent || '—')}</code></div>
              <div class="sub mt-4">SHA-256: ${compat.sha256 ? `<code>${esc(String(compat.sha256).slice(0, 26))}…</code> ${badge(compat.sha256FormatValid ? 'OK' : '—', compat.sha256FormatValid ? 'b-ok' : 'b-warn')}` : esc(tr('Ожидается проверка релиза'))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Последняя попытка обновления'))}</h3>
                ${lastAttempt ? badge(tr(LOG_STATUS_META[lastAttempt.state]?.label || lastAttempt.state), LOG_STATUS_META[lastAttempt.state]?.cls || 'b-mute') : badge(tr('Нет записей'), 'b-mute')}
              </div>
              <div class="sys-card-val">${lastAttempt ? esc(lastAttempt.action) : esc(tr('Нет записей'))}</div>
              <div class="sub">${lastAttempt ? `${esc(formatStamp(lastAttempt.finished || lastAttempt.created))}` : ''}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Репозиторий cPanel Git'))}</h3>
                ${git?.available
                  ? (git.fetchError
                    ? badge(tr('Ошибка Git fetch'), 'b-warn')
                    : (git.updateAvailable ? badge(tr('Есть изменения в Git'), 'b-warn') : badge(tr('Git синхронизирован'), 'b-ok')))
                  : badge(tr('Не подключён'), 'b-mute')}
              </div>
              ${git?.available
                ? `<div class="sub">${esc(tr('Ветка'))}: <b>${esc(git.branch || 'main')}</b> · <code>${esc(git.headSha || '—')}</code> → <code>${esc(git.remoteSha || '—')}</code></div>
                   <div class="sub mt-4">${esc(tr('Тег'))}: <b>${esc(git.latestTag || '—')}</b> · ${esc(tr('Коммитов впереди'))}: ${Number(git.commitsAhead || 0)}</div>
                   ${git.fetchError ? `<div class="sub sys-inline-warn mt-4">${esc(tr('Ошибка fetch'))}: ${esc(git.fetchError)}</div>` : ''}`
                : `<div class="sub">${esc(git?.reason || tr('Репозиторий cPanel Git не настроен'))}</div>`}
            </section>
          </div>

          <section class="panel">
            <div class="sec-panel-head">
              <div>
                <h2>${esc(tr('Действия с обновлениями'))}</h2>
                <p class="sub">${esc(tr('Установка выполняется в изолированном каталоге без простоя до момента переключения и автоматической проверки здоровья.'))}</p>
              </div>
            </div>
            <div class="hdr-actions mt-8">
              ${btn('check', 'Проверить обновления', Boolean(pending))}
              ${btn('install', 'Установить обновление', Boolean(pending || !info.available), info.available ? 'primary' : '')}
              ${git?.available ? btn('sync', 'Обновить через cPanel (Git + Релиз)', Boolean(pending), '') : ''}
              <button type="button" class="btn" id="btnToggleReleaseNotes">${esc(tr('Примечания к выпуску'))}</button>
              <button type="button" class="btn" id="btnJumpUpdateHistory">${esc(tr('История обновлений'))}</button>
            </div>

            <div id="sysUpdateProgressWrap">${renderUpdateProgressHtml(pending, stages)}</div>

            <div id="releaseNotesBox" class="mt-12" hidden>
              ${renderReleaseVersions(info)}
              ${info.latest?.notes ? `<pre class="code-box mt-8">${esc(info.latest.notes)}</pre>` : `<div class="sub">${esc(tr('Список изменений появится после проверки релиза на GitHub.'))}</div>`}
            </div>
          </section>

          ${(() => {
            const ann = annInfo?.announcement || info.announcement || {};
            const liveSt = annInfo?.liveStatus || {};
            const conn = annInfo?.connectedEmployees || { online: 0, away: 0, totalConnected: 0, activeSessions: 0, totalEmployees: 0 };
            const lDiag = annInfo?.latestDiagnostic || null;
            const curPhase = liveSt.lifecycleState || ann.state || 'idle';
            const recSt = annInfo?.recoveryStatus || ann.recoveryStatus || 'none';
            const phaseLabels = {
              idle: 'Ожидание',
              new_version_available: 'Доступна новая версия',
              preparing_update: 'Подготовка обновления',
              update_scheduled: 'Обновление запланировано',
              countdown_active: 'Обратный отсчёт до обновления',
              saving_work: 'Сохранение текущей работы перед обновлением',
              maintenance_mode: 'Режим технического обслуживания',
              creating_backup: 'Создание проверенной резервной копии',
              installing_update: 'Установка обновления',
              migrating_database: 'Миграция базы данных',
              restarting_application: 'Перезапуск приложения',
              post_update_diagnostics: 'Выполнение пост-диагностики обновления',
              update_completed: 'Обновление завершено',
              update_failed: 'Сбой обновления. Рабочая версия сохранена.',
              rollback_in_progress: 'Выполняется откат к предыдущей версии',
              previous_version_restored: 'Предыдущая рабочая версия восстановлена',
            };
            const phaseTone = curPhase === 'update_completed' ? 'b-ok'
              : (curPhase === 'update_failed' ? 'b-bad'
                : (curPhase === 'idle' ? 'b-mute' : 'b-warn'));
            const canPostpone = ['countdown_active', 'saving_work', 'update_scheduled'].includes(curPhase);
            const canCancel = curPhase !== 'idle' && !liveSt.active;
            return `<section class="panel" id="sysUpdateAnnPanel">
              <div class="sec-panel-head">
                <div>
                  <h2>${esc(tr('Оповещение сотрудников и управление запуском обновления'))}</h2>
                  <p class="sub">${esc(tr('Единое синхронизированное оповещение с обратным отсчётом для всех подключённых сотрудников, вкладок и PWA.'))}</p>
                </div>
                ${badge(tr(phaseLabels[curPhase] || curPhase), phaseTone)}
              </div>
              <div class="ro-grid mt-8">
                <div><span>${esc(tr('Подключённые сотрудники'))}</span><b>${Number(conn.totalConnected || 0)}</b> (${esc(tr('В сети'))}: ${Number(conn.online || 0)}, ${esc(tr('Отошёл'))}: ${Number(conn.away || 0)} · ${esc(tr('Сессий'))}: ${Number(conn.activeSessions || 0)})</div>
                <div><span>${esc(tr('Текущая фаза обновления'))}</span><b>${esc(tr(phaseLabels[curPhase] || curPhase))}</b>${liveSt.remainingSeconds != null ? ` · ${Number(liveSt.remainingSeconds)} ${esc(tr('сек.'))}` : ''}</div>
                <div><span>${esc(tr('Результаты диагностики'))}</span>${lDiag ? `${badge(tr(lDiag.status === 'passed' ? 'Успешно' : (lDiag.status === 'failed' ? 'Ошибка' : lDiag.status)), lDiag.status === 'passed' ? 'b-ok' : (lDiag.status === 'failed' ? 'b-bad' : 'b-warn'))} <span class="sub">${esc(fmtVerTag(lDiag.fromVersion))} → ${esc(fmtVerTag(lDiag.toVersion))}</span>` : `<span class="sub">${esc(tr('Нет записей'))}</span>`}</div>
                <div><span>${esc(tr('Статус восстановления'))}</span><b>${esc(tr(recSt === 'restored' ? 'Предыдущая рабочая версия восстановлена' : recSt === 'in_progress' ? 'Выполняется откат к предыдущей версии' : recSt === 'preserved' ? 'Рабочая версия сохранена' : 'Штатный режим'))}</b></div>
              </div>
              ${annInfo?.lastFailureReason ? `<div class="sub mt-8"><b>${esc(tr('Последняя причина сбоя'))}:</b> ${esc(annInfo.lastFailureReason)}</div>` : ''}
              <div class="hdr-actions mt-12">
                <button type="button" class="btn sm" id="btnUpdNotifyAll">${esc(tr('Уведомить всех сотрудников'))}</button>
                <button type="button" class="btn sm primary" id="btnUpdStartCountdown">${esc(tr('Запустить обратный отсчёт'))} (${Number(au.countdownSeconds || 30)} ${esc(tr('сек.'))})</button>
                <input type="number" id="updScheduleDelayMin" class="upd-delay-inp" min="1" max="1440" value="15" aria-label="${esc(tr('Задержка планирования (мин.)'))}">
                <button type="button" class="btn sm" id="btnUpdSchedule">${esc(tr('Запланировать обновление'))}</button>
                <button type="button" class="btn sm" id="btnUpdPostpone" ${canPostpone ? '' : 'disabled'}>${esc(tr('Отложить (+60 сек.)'))}</button>
                <button type="button" class="btn sm danger" id="btnUpdCancel" ${canCancel ? '' : 'disabled'}>${esc(tr('Отменить запланированное обновление'))}</button>
              </div>
            </section>`;
          })()}

          <section class="panel">
            <h2>${esc(tr('Настройки автообновления'))}</h2>
            <p class="sub">${esc(tr('Часовой пояс'))}: <b>${esc(tzLabel)}</b> · ${esc(tr('Последняя автопроверка'))}: <b>${esc(formatStamp(au.lastCheckAt))}</b> · ${esc(tr('Последнее автообновление'))}: <b>${esc(formatStamp(au.lastAutoUpdateAt))}</b></p>
            <form id="autoUpdateForm" class="mt-12">
              <div class="grid2">
                <label><input type="checkbox" id="auEnabled" ${au.enabled ? 'checked' : ''}> ${esc(tr('Включить автопроверку обновлений (cPanel Cron)'))}</label>
                <label><input type="checkbox" id="auAutoInstall" ${au.autoInstall ? 'checked' : ''}> ${esc(tr('Автоматически устанавливать обновления в выбранное время'))}</label>
                <label><input type="checkbox" id="auSyncGit" ${au.syncGit !== false ? 'checked' : ''}> ${esc(tr('Синхронизировать Git cPanel при обновлении'))}</label>
                <label><input type="checkbox" id="auSelfHeal" ${au.selfHeal !== false ? 'checked' : ''}> ${esc(tr('Автоматическое самовосстановление при сбое / HTTP 500'))}</label>
                <label><input type="checkbox" id="auAutoAnnounce" ${au.autoAnnounce !== false ? 'checked' : ''}> ${esc(tr('Автоматически оповещать сотрудников об обновлении'))}</label>
                <div class="field"><label for="auCountdownSeconds">${esc(tr('Обратный отсчёт перед обновлением (сек.)'))}</label><input id="auCountdownSeconds" type="number" min="10" max="300" value="${Number(au.countdownSeconds || 30)}"></div>
                <div class="field"><label for="auInterval">${esc(tr('Интервал проверки (мин.)'))}</label><input id="auInterval" type="number" min="5" max="1440" value="${Number(au.intervalMinutes || 60)}"></div>
                <div class="field"><label for="auHour"><span>${esc(tr('Час автоустановки'))}</span> (${esc(tzLabel)})</label><select id="auHour">${hourOpts}</select></div>
              </div>
              <div class="hdr-actions mt-8"><button type="submit" class="btn primary">${esc(tr('Сохранить расписание'))}</button></div>
            </form>
          </section>

          <section class="panel" id="updateHistorySection">
            <div class="sec-panel-head">
              <h2>${esc(tr('История обновлений'))}</h2>
              <button type="button" class="btn sm" data-sys-tab="logs">${esc(tr('Подробный журнал'))}</button>
            </div>
            <div id="sysUpdateHistoryHost">${renderUpdateHistoryHtml(info.history)}</div>
          </section>`;

        wireTabClicks(viewEl, { isCurrent });
        document.getElementById('btnToggleReleaseNotes')?.addEventListener('click', () => {
          const box = document.getElementById('releaseNotesBox');
          if (box) box.hidden = !box.hidden;
        });
        document.getElementById('btnJumpUpdateHistory')?.addEventListener('click', () => {
          document.getElementById('updateHistorySection')?.scrollIntoView({ behavior: 'smooth' });
        });
        const auForm = document.getElementById('autoUpdateForm');
        if (auForm) {
          auForm.onsubmit = async ev => {
            ev.preventDefault();
            try {
              await api('PUT', '/api/system/settings', {
                enabled: document.getElementById('auEnabled').checked,
                autoInstall: document.getElementById('auAutoInstall').checked,
                syncGit: document.getElementById('auSyncGit').checked,
                selfHeal: document.getElementById('auSelfHeal').checked,
                autoAnnounce: document.getElementById('auAutoAnnounce')?.checked !== false,
                countdownSeconds: Number(document.getElementById('auCountdownSeconds')?.value || 30),
                intervalMinutes: Number(document.getElementById('auInterval').value || 60),
                preferredHourLocal: document.getElementById('auHour').value === '' ? null : Number(document.getElementById('auHour').value),
                timezoneOffsetMin: localTzOffsetMin,
              });
              toast('Расписание автообновления сохранено');
              await renderCenter({ activeTab: 'updates', isCurrentFn: isCurrent });
            } catch (err) { toast(err.message, true); }
          };
        }
        const wireAnnAction = (elId, path, payloadFn, okMsg) => {
          document.getElementById(elId)?.addEventListener('click', async () => {
            try {
              const res = await api('POST', path, payloadFn ? payloadFn() : {});
              if (res?.liveStatus) window.SmartTechMaintenance?.ingestStatus?.(res.liveStatus);
              toast(okMsg);
              await renderCenter({ activeTab: 'updates', isCurrentFn: isCurrent, silent: true });
            } catch (err) { toast(err.message, true); }
          });
        };
        wireAnnAction('btnUpdNotifyAll', '/api/system/announcement/notify', () => ({}), 'Оповещение отправлено всем подключённым сотрудникам');
        wireAnnAction('btnUpdStartCountdown', '/api/system/announcement/start-countdown', () => ({
          countdownSeconds: Number(document.getElementById('auCountdownSeconds')?.value || au.countdownSeconds || 30),
        }), 'Обратный отсчёт обновления запущен');
        wireAnnAction('btnUpdSchedule', '/api/system/announcement/schedule', () => ({
          delayMinutes: Math.max(1, Number(document.getElementById('updScheduleDelayMin')?.value || 15)),
          countdownSeconds: Number(document.getElementById('auCountdownSeconds')?.value || au.countdownSeconds || 30),
        }), 'Обновление запланировано');
        wireAnnAction('btnUpdPostpone', '/api/system/announcement/postpone', () => ({ addSeconds: 60 }), 'Обновление отложено на 60 секунд');
        wireAnnAction('btnUpdCancel', '/api/system/announcement/cancel', () => ({}), 'Запланированное обновление отменено');
        const scheduleUpdatesPoll = () => {
          stopPolling();
          window.__sysPollTimer = setTimeout(async () => {
            window.__sysPollTimer = null;
            if (!isCurrent()) return;
            if (document.hidden) {
              scheduleUpdatesPoll();
              return;
            }
            try {
              const [freshSys, freshOverview] = await Promise.all([
                api('GET', '/api/system'),
                api('GET', '/api/admin/system/overview').catch(() => null),
              ]);
              if (!isCurrent()) return;
              const nextInfo = freshSys || {};
              const nextPending = (nextInfo.history || []).find(job => ['queued', 'running'].includes(job.state));
              const nextStages = freshOverview?.updates?.stageSteps || [];
              const bannerEl = document.getElementById('sysUpdateBanner');
              if (bannerEl) bannerEl.innerHTML = renderUpdateBannerHtml(nextInfo);
              const progWrap = document.getElementById('sysUpdateProgressWrap');
              if (progWrap) progWrap.innerHTML = renderUpdateProgressHtml(nextPending, nextStages);
              const histHost = document.getElementById('sysUpdateHistoryHost');
              if (histHost) histHost.innerHTML = renderUpdateHistoryHtml(nextInfo.history);
              const checkBtn = viewEl.querySelector('[data-act="system-action"][data-action="check"]');
              if (checkBtn) checkBtn.disabled = Boolean(nextPending);
              const installBtn = viewEl.querySelector('[data-act="system-action"][data-action="install"]');
              if (installBtn) installBtn.disabled = Boolean(nextPending || !nextInfo.available);
              const syncBtn = viewEl.querySelector('[data-act="system-action"][data-action="sync"]');
              if (syncBtn) syncBtn.disabled = Boolean(nextPending);
              if (nextPending) {
                scheduleUpdatesPoll();
                return;
              }
              stopPolling();
              const formFocused = Boolean(document.activeElement?.closest('#autoUpdateForm'));
              if (!document.querySelector('dialog[open]') && !formFocused) {
                await renderCenter({ activeTab: 'updates', isCurrentFn: isCurrent, silent: true });
              }
            } catch {
              if (isCurrent()) scheduleUpdatesPoll();
            }
          }, 3000);
        };
        stopPolling();
        if (pending) scheduleUpdatesPoll();
        return;
      }

      if (resolvedTab === 'config') {
        const info = setupInfo || {};
        const d = info.defaults || {};
        const dbInfo = info.database || {};
        const enc = info.encryption || {};
        const encRec = enc.encryptedRecords || info.encryptedSummary || {};
        const encCountTotal = Number(encRec.mfaUsers || 0) + Number(encRec.profiles || 0) + Number(encRec.integrations || 0);

        viewEl.innerHTML = `
          ${tabsBar}
          <div class="alert-banner ${dbInfo.connected ? 'alert-ok' : 'alert-bad'}">
            ${dbInfo.connected
              ? esc(tr('Система работает на постоянной базе данных MySQL/MariaDB. Конфигурация сохранена и закреплена; SQLite используется только для зашифрованных резервных копий.'))
              : esc(tr('Нет подключения к базе данных MySQL/MariaDB. Проверьте доступность сервера или измените параметры подключения.'))}
          </div>
          <div id="setupTestResult" hidden></div>

          <section class="panel">
            <div class="sec-panel-head">
              <div>
                <h2>${esc(tr('База данных и безопасность конфигурации'))}</h2>
                <p class="sub">${esc(tr('Конфиденциальные параметры, пароли и ключи шифрования скрыты. Изменение доступно только с подтверждением пароля главного администратора.'))}</p>
              </div>
              <div class="hdr-actions">
                <button type="button" class="btn sm" id="btnTestDbConn">${esc(tr('Проверить подключение'))}</button>
                <button type="button" class="btn sm primary" id="btnEditSysConfig">${esc(tr('Редактировать конфигурацию'))}</button>
              </div>
            </div>

            <div class="ro-grid mt-12">
              <div><span>${esc(tr('Адрес приложения (URL)'))}</span>${esc(d.appUrl || location.origin)}</div>
              <div><span>${esc(tr('Движок базы данных'))}</span>MySQL / MariaDB</div>
              <div><span>${esc(tr('Подключение к БД'))}</span>${dbInfo.connected ? badge(tr('Подключено'), 'b-ok') : badge(tr('Недоступно'), 'b-bad')} ${esc(dbInfo.serverVersion || '')}</div>
              <div><span>${esc(tr('Статус Setup Lock'))}</span>${info.configurationLocked || dbInfo.setupLocked ? badge(tr('Сохранена и закреплена'), 'b-ok') : badge(tr('Открыта'), 'b-warn')}</div>
              <div><span>${esc(tr('Шифрование SSL'))}</span>${d.dbSslCaFile ? badge(tr('SSL CA подключён'), 'b-ok') : badge(tr('Стандартное подключение'), 'b-mute')}</div>
              <div><span>${esc(tr('Шифрование данных'))}</span>${enc.configured ? badge('AES-256-GCM', 'b-ok') : badge(tr('Требует проверки'), 'b-warn')} ${encCountTotal ? `(${encCountTotal})` : ''}</div>
            </div>

            <details class="sec-expand mt-12">
              <summary>${esc(tr('Технические параметры подключения (пароли и ключи скрыты)'))}</summary>
              <div class="ro-grid mt-8">
                <div><span>${esc(tr('Хост MySQL'))}</span><code>${esc(dbInfo.host || d.dbHost || 'localhost')}</code></div>
                <div><span>${esc(tr('Порт MySQL'))}</span><code>${esc(String(dbInfo.port || d.dbPort || 3306))}</code></div>
                <div><span>${esc(tr('Имя базы данных'))}</span><code>${esc(dbInfo.database || d.dbName || '—')}</code></div>
                <div><span>${esc(tr('Пользователь MySQL'))}</span><code>${esc(dbInfo.user || d.dbUser || '—')}</code></div>
                <div><span>${esc(tr('Пароль MySQL'))}</span>${badge(tr('Сохранён и зашифрован'), 'b-ok')}</div>
                <div><span>${esc(tr('Ключ шифрования данных'))}</span>${enc.dataKey ? badge(tr('Настроен'), 'b-ok') : badge(tr('Отсутствует'), 'b-bad')}</div>
                <div><span>${esc(tr('Секретный ключ авторизации'))}</span>${enc.authSecret ? badge(tr('Настроен'), 'b-ok') : badge(tr('Отсутствует'), 'b-bad')}</div>
                <div><span>${esc(tr('Ключ шифрования резервных копий'))}</span>${enc.backupKey ? badge(tr('Настроен'), 'b-ok') : badge(tr('Отсутствует'), 'b-bad')}</div>
              </div>
            </details>
          </section>

          ${renderSmtpAndIntegrationsPanels(info, intDiag)}`;

        wireTabClicks(viewEl, { isCurrent });
        bindSmtpAndIntegrationsHandlers({ isCurrent, isSuperAdmin: isSuper });
        document.getElementById('btnTestDbConn').onclick = async () => {
          const btn = document.getElementById('btnTestDbConn');
          const box = document.getElementById('setupTestResult');
          btn.disabled = true;
          try {
            const res = await api('POST', '/api/setup/test-db', {});
            const ver = res.serverVersion ? ` (${res.serverVersion})` : '';
            box.hidden = false;
            box.className = 'alert-banner alert-ok';
            box.textContent = `${tr('Подключение к MySQL успешно')}${ver}`;
          } catch (err) {
            box.hidden = false;
            box.className = 'alert-banner alert-bad';
            box.textContent = err.message;
          } finally {
            btn.disabled = false;
          }
        };
        document.getElementById('btnEditSysConfig').onclick = () => {
          renderSetupWizardForm({ isCurrentFn: isCurrent, editing: true });
        };
        return;
      }

      if (resolvedTab === 'backups') {
        const sum = backupData?.summary || {};
        const counts = sum.counts || {};
        const entries = Array.isArray(backupData?.entries) ? backupData.entries : [];
        const storage = sum.availableStorage || {};
        const visible = entries.filter(e => backupFilter === 'all' || e.integrityStatus === backupFilter);

        viewEl.innerHTML = `
          ${tabsBar}
          <div class="sys-status-grid">
            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Последняя успешная копия'))}</h3>
                ${sum.lastSuccessful ? badge(tr(BACKUP_KIND_LABELS[sum.lastSuccessful.kind] || sum.lastSuccessful.kind), 'b-ok') : badge(tr('Нет записей'), 'b-warn')}
              </div>
              <div class="sys-card-val">${sum.lastSuccessful ? esc(fmtBytes(sum.lastSuccessful.sizeBytes || 0)) : '—'}</div>
              <div class="sub">${esc(formatStamp(sum.lastSuccessful?.createdAt))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Последняя проверенная копия'))}</h3>
                ${sum.lastVerified ? badge(tr('Проверена'), 'b-ok') : badge(tr('Требует проверки'), 'b-warn')}
              </div>
              <div class="sys-card-val">${sum.lastVerified ? esc(fmtBytes(sum.lastVerified.sizeBytes || 0)) : '—'}</div>
              <div class="sub">${esc(formatStamp(sum.lastVerified?.verifiedAt || sum.lastVerified?.createdAt))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Следующая по расписанию'))}</h3>
                ${sum.weeklyDue ? badge(tr('Требуется копия'), 'b-warn') : badge(tr('По графику'), 'b-ok')}
              </div>
              <div class="sys-card-val">${esc(formatStamp(sum.nextScheduledAt))}</div>
              <div class="sub">${esc(sum.encryptionFormat || 'AES-256-GCM · SQLite')}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Доступное хранилище'))}</h3>
                ${storage.isolatedFromAppRoot ? badge(tr('Изолировано'), 'b-ok') : badge(tr('Локальное хранилище'), 'b-warn')}
              </div>
              <div class="sys-card-val">${storage.freeBytes !== null && storage.freeBytes !== undefined ? esc(fmtBytes(storage.freeBytes)) : esc(tr('Нет данных'))}</div>
              <div class="sub">${esc(tr('Занято копиями'))}: ${esc(fmtBytes(storage.usedByBackupsBytes || 0))}${storage.totalBytes ? ` / ${esc(fmtBytes(storage.totalBytes))}` : ''}</div>
            </section>
          </div>

          <section class="panel">
            <div class="sec-panel-head">
              <div>
                <h2>${esc(tr('Управление резервными копиями'))}</h2>
                <p class="sub">${esc(tr('Проверено'))}: <b>${Number(counts.verified || 0)}</b> · ${esc(tr('Не проверено'))}: <b>${Number(counts.unverified || 0)}</b> · ${esc(tr('С ошибкой'))}: <b>${Number(counts.failed || 0)}</b> · ${esc(tr('Незавершённых'))}: <b>${Number(counts.incomplete || 0)}</b></p>
              </div>
              <div class="hdr-actions">
                <button type="button" class="btn sm primary" id="bkCreateManual">${esc(tr('Создать копию'))}</button>
                <button type="button" class="btn sm" id="bkCreateWeekly">${esc(tr('Создать недельную копию'))}</button>
                <button type="button" class="btn sm" id="bkDownloadLatest">⬇ ${esc(tr('Скачать зашифр. копию'))}</button>
              </div>
            </div>

            <div class="filters tabs mt-12">
              <button type="button" class="btn sm ${backupFilter === 'all' ? 'primary' : ''}" data-bk-filter="all">${esc(tr('Все'))} (${Number(counts.total || 0)})</button>
              <button type="button" class="btn sm ${backupFilter === 'verified' ? 'primary' : ''}" data-bk-filter="verified">${esc(tr('Проверенные'))} (${Number(counts.verified || 0)})</button>
              <button type="button" class="btn sm ${backupFilter === 'unverified' ? 'primary' : ''}" data-bk-filter="unverified">${esc(tr('Не проверенные'))} (${Number(counts.unverified || 0)})</button>
              <button type="button" class="btn sm ${backupFilter === 'failed' ? 'primary' : ''}" data-bk-filter="failed">${esc(tr('С ошибкой'))} (${Number(counts.failed || 0)})</button>
              <button type="button" class="btn sm ${backupFilter === 'incomplete' ? 'primary' : ''}" data-bk-filter="incomplete">${esc(tr('Незавершённые'))} (${Number(counts.incomplete || 0)})</button>
            </div>

            <div class="mt-12">
              ${visible.length ? `<table>
                <tr><th>${esc(tr('Дата и ID'))}</th><th>${esc(tr('Тип'))}</th><th>${esc(tr('Шифрование'))}</th><th>${esc(tr('Целостность'))}</th><th>${esc(tr('Схема'))}</th><th>${esc(tr('Размер'))}</th><th></th></tr>
                ${visible.map(b => {
                  const stMeta = BACKUP_STATUS_META[b.integrityStatus] || BACKUP_STATUS_META.unverified;
                  return `<tr>
                    <td>${esc(formatStamp(b.createdAt))}<div class="sub"><code>${esc(b.backupId)}</code></div></td>
                    <td>${badge(tr(BACKUP_KIND_LABELS[b.kind] || b.kind), b.kind === 'weekly' || b.kind === 'daily' ? 'b-ok' : '')}</td>
                    <td>${b.encrypted ? badge('AES-256-GCM', 'b-ok') : badge(tr('Нет'), 'b-bad')}</td>
                    <td>${badge(tr(stMeta.label), stMeta.cls)}${b.verifiedAt ? `<div class="sub">${esc(formatStamp(b.verifiedAt))}</div>` : ''}</td>
                    <td>${b.schemaVersion !== null && b.schemaVersion !== undefined ? `v${esc(b.schemaVersion)}` : '—'}</td>
                    <td>${esc(fmtBytes(b.sizeBytes || 0))}</td>
                    <td class="row-actions">
                      <button type="button" class="btn sm" data-verify-bk-center="${esc(b.backupId)}" ${b.canVerify ? '' : 'disabled'}>${esc(tr('Проверить'))}</button>
                      <button type="button" class="btn sm" data-dl-bk-center="${esc(b.backupId)}" ${b.canDownload ? '' : 'disabled'}>⬇ ${esc(tr('Скачать'))}</button>
                    </td>
                  </tr>`;
                }).join('')}
              </table>` : `<div class="empty">${esc(tr('Резервные копии по выбранному фильтру отсутствуют'))}</div>`}
            </div>
            ${isSuper ? `<div class="sub mt-12">${esc(tr('Операции восстановления базы данных вынесены в защищённый раздел:'))} <button type="button" class="link" data-sys-tab="recovery">${esc(tr('Восстановление и откат'))}</button></div>` : ''}
          </section>`;

        wireTabClicks(viewEl, { isCurrent });
        viewEl.querySelectorAll('[data-bk-filter]').forEach(btn => {
          btn.onclick = () => {
            backupFilter = btn.dataset.bkFilter;
            renderCenter({ activeTab: 'backups', isCurrentFn: isCurrent });
          };
        });
        document.getElementById('bkCreateManual').onclick = async () => {
          const btn = document.getElementById('bkCreateManual');
          btn.disabled = true;
          try {
            const res = await api('POST', '/api/admin/backups/run', { kind: 'manual' });
            toast(`${tr('Резервная копия создана и проверена')}: ${res.backupId}`);
            renderCenter({ activeTab: 'backups', isCurrentFn: isCurrent });
          } catch (err) { toast(err.message, true); btn.disabled = false; }
        };
        document.getElementById('bkCreateWeekly').onclick = async () => {
          const btn = document.getElementById('bkCreateWeekly');
          btn.disabled = true;
          try {
            const res = await api('POST', '/api/admin/backups/run', { kind: 'weekly' });
            toast(`${tr('Резервная копия создана и проверена')}: ${res.backupId}`);
            renderCenter({ activeTab: 'backups', isCurrentFn: isCurrent });
          } catch (err) { toast(err.message, true); btn.disabled = false; }
        };
        document.getElementById('bkDownloadLatest').onclick = () => downloadEncryptedBackup();
        viewEl.querySelectorAll('[data-verify-bk-center]').forEach(btn => {
          btn.onclick = async () => {
            btn.disabled = true;
            try {
              const r = await api('POST', '/api/admin/backups/verify', { backupId: btn.dataset.verifyBkCenter });
              toast(r.ok ? `${tr('Целостность подтверждена')}: ${r.counts?.users ?? 0}` : `${tr('Ошибка')}: ${r.error}`, !r.ok);
              renderCenter({ activeTab: 'backups', isCurrentFn: isCurrent });
            } catch (err) { toast(err.message, true); btn.disabled = false; }
          };
        });
        viewEl.querySelectorAll('[data-dl-bk-center]').forEach(btn => {
          btn.onclick = async () => {
            const id = btn.dataset.dlBkCenter;
            try {
              const res = await fetch(`/api/v1/admin/backups/${encodeURIComponent(id)}/download`, { credentials: 'same-origin' });
              if (!res.ok) {
                const d = await res.json().catch(() => ({}));
                throw new Error(d.error || tr('Ошибка скачивания'));
              }
              const blob = await res.blob();
              const a = document.createElement('a');
              const objUrl = URL.createObjectURL(blob);
              a.href = objUrl;
              a.download = `${id}.db.gz.enc`;
              a.click();
              setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
            } catch (err) { toast(err.message, true); }
          };
        });
        return;
      }

      if (resolvedTab === 'recovery') {
        const rec = overview?.recovery || {};
        const bkEntries = (overview?.backups?.entries || []).filter(b => b.canVerify);
        const releases = rec.availableReleases || [];
        const hist = rec.recoveryHistory || [];
        const lastAuto = rec.autoRecovery?.lastRecovery || null;

        viewEl.innerHTML = `
          ${tabsBar}
          <div class="alert-banner alert-warn">
            ${esc(tr('Операции в этом разделе изменяют активный релиз или перезаписывают базу данных. Для выполнения требуются права Super Admin, явное подтверждение и ввод действующего пароля.'))}
          </div>

          <div class="sys-status-grid">
            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Активный релиз'))}</h3>
                ${badge(fmtVerTag(rec.activeRelease?.version), 'b-ok')}
              </div>
              <div class="sys-card-val">${rec.activeRelease?.id ? `<code>${esc(String(rec.activeRelease.id).slice(0, 13))}…</code>` : esc(tr('Стандартный каталог'))}</div>
              <div class="sub">${rec.activeRelease?.verified ? esc(tr('Подпись SHA-256 подтверждена')) : esc(tr('Работает из корня приложения'))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Последний рабочий релиз'))}</h3>
                ${rec.lastHealthyRelease ? badge(rec.lastHealthyRelease.version ? fmtVerTag(rec.lastHealthyRelease.version) : '?', 'b-ok') : badge(tr('Нет метки'), 'b-mute')}
              </div>
              <div class="sys-card-val">${rec.lastHealthyRelease?.id ? `<code>${esc(String(rec.lastHealthyRelease.id).slice(0, 13))}…</code>` : '—'}</div>
              <div class="sub">${esc(formatStamp(rec.lastHealthyRelease?.healthyAt))}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Доступный откат'))}</h3>
                ${rec.canRollback ? badge(rec.previousVersion ? fmtVerTag(rec.previousVersion) : '?', 'b-warn') : badge(tr('Недоступно'), 'b-mute')}
              </div>
              <div class="sys-card-val">${rec.previousVersion ? esc(fmtVerTag(rec.previousVersion)) : esc(tr('Нет предыдущей версии'))}</div>
              <div class="sub">${rec.previousReleaseId ? `<code>${esc(String(rec.previousReleaseId).slice(0, 13))}…</code>` : ''}</div>
            </section>

            <section class="panel sys-status-card">
              <div class="sys-card-head">
                <h3>${esc(tr('Автоматическое восстановление'))}</h3>
                ${rec.autoRecovery?.selfHealEnabled ? badge(tr('Активно'), 'b-ok') : badge(tr('Отключено'), 'b-warn')}
              </div>
              <div class="sys-card-val">${lastAuto ? (lastAuto.ok ? esc(lastAuto.kind || tr('Восстановлено')) : esc(tr('Ошибка'))) : esc(tr('Сбоев не зафиксировано'))}</div>
              <div class="sub">${lastAuto ? `${esc(formatStamp(lastAuto.at))} · ${esc(lastAuto.reason || '')}` : esc(tr('Watchdog защищает active.json'))}</div>
            </section>
          </div>

          <section class="panel sys-danger-zone">
            <div class="sec-panel-head">
              <div>
                <h2>${esc(tr('Защищённые операции восстановления и отката'))}</h2>
                <p class="sub">${esc(tr('Перед восстановлением БД автоматически создаётся защитная копия текущего состояния MySQL.'))}</p>
              </div>
            </div>
            <div class="hdr-actions mt-12">
              <button type="button" class="btn danger" id="btnProtectedRollback" ${rec.canRollback ? '' : 'disabled'}>${esc(tr('Откатить к предыдущей версии'))}</button>
              <button type="button" class="btn" id="btnProtectedRecover" ${rec.deploymentManaged ? '' : 'disabled'}>${esc(tr('Восстановить указатель релиза'))}</button>
              <button type="button" class="btn danger" id="btnOpenRestoreWizard" ${bkEntries.length ? '' : 'disabled'}>${esc(tr('Восстановить БД из резервной копии'))}</button>
            </div>
          </section>

          <section class="panel">
            <h2>${esc(tr('Локальные версии и совместимость отката'))}</h2>
            ${releases.length ? `<table>
              <tr><th>${esc(tr('Версия'))}</th><th>UUID</th><th>${esc(tr('Схема'))}</th><th>${esc(tr('Целостность'))}</th><th>${esc(tr('Статус'))}</th></tr>
              ${releases.map(r => `<tr>
                <td><b>${esc(fmtVerTag(r.version))}</b><div class="sub">${esc(formatStamp(r.installedAt))}</div></td>
                <td><code>${esc(r.id)}</code></td>
                <td>v${Number(r.schemaMin || 0)}–v${Number(r.schemaMax || 0)} ${r.compatibleWithCurrentDb ? badge(tr('Совместимо'), 'b-ok') : badge(tr('Несовместимо'), 'b-bad')}</td>
                <td>${r.verifiedReceipt ? badge('SHA-256 OK', 'b-ok') : badge(tr('Не проверено'), 'b-warn')}</td>
                <td>${r.isCurrent ? badge(tr('Активная'), 'b-ok') : (r.isPrevious ? badge(tr('Предыдущая'), 'b-warn') : badge(tr('В архиве'), 'b-mute'))}</td>
              </tr>`).join('')}
            </table>` : `<div class="sub">${esc(tr('Каталог версий cPanel/releases активен только при развёртывании через менеджер релизов.'))}</div>`}
          </section>

          <section class="panel">
            <div class="sec-panel-head">
              <div>
                <h2>${esc(tr('История восстановлений и причины откатов'))}</h2>
                <p class="sub">${esc(tr('Исторические события восстановления (не являются текущими активными ошибками системы).'))}</p>
              </div>
              <span class="sub">${esc(tr('Активных нерешённых сбоев'))}: <b>${Number(overview?.unresolvedErrorsCount || 0)}</b></span>
            </div>
            ${hist.length ? `<table class="mt-8">
              <tr><th>${esc(tr('Дата и время'))}</th><th>${esc(tr('Операция'))}</th><th>${esc(tr('Статус'))}</th><th>${esc(tr('Причина / детали'))}</th></tr>
              ${hist.map(h => `<tr>
                <td class="sub">${esc(formatStamp(h.ts))}</td>
                <td><code>${esc(h.operation)}</code></td>
                <td>${badge(tr(LOG_STATUS_META[h.status]?.label || h.status), LOG_STATUS_META[h.status]?.cls || 'b-mute')}</td>
                <td>${esc(h.reason || '—')}</td>
              </tr>`).join('')}
            </table>` : `<div class="empty mt-8">${esc(tr('Операции восстановления ещё не проводились'))}</div>`}
          </section>`;

        wireTabClicks(viewEl, { isCurrent });
        const confirmDeploymentRecovery = action => {
          const title = action === 'rollback'
            ? tr('Подтверждение отката к предыдущей версии')
            : tr('Подтверждение восстановления указателя релиза');
          openForm({
            title,
            fields: [
              { name: 'currentPassword', label: 'Текущий пароль главного администратора', type: 'password', required: true, full: true, autocomplete: 'current-password' },
              { name: 'confirm', label: 'Подтверждение', type: 'select', options: [{ value: 'yes', label: 'Подтверждаю выполнение операции восстановления' }], default: 'yes', full: true },
            ],
            onSave: async d => {
              const res = await api('POST', `/api/admin/recovery/${action}`, {
                confirm: d.confirm === 'yes',
                currentPassword: d.currentPassword,
              });
              toast(res.ok ? tr('Операция восстановления поставлена в очередь') : tr('Операция выполнена'));
              renderCenter({ activeTab: 'recovery', isCurrentFn: isCurrent });
            },
          });
        };
        document.getElementById('btnProtectedRollback')?.addEventListener('click', () => confirmDeploymentRecovery('rollback'));
        document.getElementById('btnProtectedRecover')?.addEventListener('click', () => confirmDeploymentRecovery('recover'));
        document.getElementById('btnOpenRestoreWizard')?.addEventListener('click', () => {
          if (!bkEntries.length) return;
          openForm({
            title: tr('Восстановление в MySQL из резервной копии'),
            fields: [
              {
                name: 'backupId',
                label: 'Выберите резервную копию SQLite',
                type: 'select',
                options: bkEntries.map(b => ({
                  value: b.backupId,
                  label: `${formatStamp(b.createdAt)} · ${b.kind} · ${b.verified ? 'OK' : 'UNVERIFIED'} (${b.backupId})`,
                })),
                default: bkEntries[0]?.backupId || '',
                full: true,
              },
              { name: 'currentPassword', label: 'Текущий пароль главного администратора', type: 'password', required: true, full: true, autocomplete: 'current-password' },
              { name: 'confirm', label: 'Подтверждение', type: 'select', options: [{ value: 'yes', label: 'Создать защитную копию и восстановить MySQL из SQLite' }], default: 'yes', full: true },
              { name: 'forceOverwrite', label: 'При наличии новых сотрудников', type: 'select', options: [{ value: '0', label: 'Блокировать перезапись (безопасно)' }, { value: '1', label: 'Принудительно перезаписать данные MySQL' }], default: '0', full: true },
            ],
            onSave: async d => {
              const r = await api('POST', '/api/admin/backups/restore', {
                backupId: d.backupId,
                confirm: d.confirm === 'yes',
                forceOverwrite: d.forceOverwrite === '1',
                currentPassword: d.currentPassword,
              });
              toast(`${tr('База данных восстановлена')}: ${d.backupId} (${r.safetyBackupId || 'OK'})`);
              renderCenter({ activeTab: 'recovery', isCurrentFn: isCurrent });
            },
          });
        });
        return;
      }

      if (resolvedTab === 'logs') {
        viewEl.innerHTML = `
          ${tabsBar}
          <section class="panel">
            <div class="sec-panel-head">
              <div>
                <h2>${esc(tr('Системные журналы и диагностика'))}</h2>
                <p class="sub">${esc(tr('Единый журнал обновлений, сборки, миграций, резервного копирования, восстановления, сервера, БД и интеграций.'))}</p>
              </div>
              <label class="chk emp-chk"><input type="checkbox" id="sysLogGroup" ${logFilter.group ? 'checked' : ''}><span>${esc(tr('Группировать повторы'))}</span></label>
            </div>
            <div class="filters mt-12">
              <input type="search" id="sysLogQ" placeholder="${esc(tr('Поиск по тексту, операции, компоненту…'))}" value="${esc(logFilter.q)}">
              <select id="sysLogComp">
                <option value="">${esc(tr('Все компоненты'))}</option>
                ${Object.entries(COMPONENT_LABELS).map(([k, l]) => `<option value="${k}" ${logFilter.component === k ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}
              </select>
              <select id="sysLogSev">
                <option value="">${esc(tr('Любая критичность'))}</option>
                <option value="critical" ${logFilter.severity === 'critical' ? 'selected' : ''}>${esc(tr('Критичный'))}</option>
                <option value="high" ${logFilter.severity === 'high' ? 'selected' : ''}>${esc(tr('Высокий'))}</option>
                <option value="medium" ${logFilter.severity === 'medium' ? 'selected' : ''}>${esc(tr('Средний'))}</option>
                <option value="info" ${logFilter.severity === 'info' ? 'selected' : ''}>${esc(tr('Информация'))}</option>
              </select>
              <select id="sysLogStatus">
                <option value="">${esc(tr('Все статусы'))}</option>
                <option value="success" ${logFilter.status === 'success' ? 'selected' : ''}>${esc(tr('Успешно'))}</option>
                <option value="warning" ${logFilter.status === 'warning' ? 'selected' : ''}>${esc(tr('Предупреждение'))}</option>
                <option value="error" ${logFilter.status === 'error' ? 'selected' : ''}>${esc(tr('Ошибка'))}</option>
                <option value="failure" ${logFilter.status === 'failure' ? 'selected' : ''}>${esc(tr('Сбой'))}</option>
                <option value="denied" ${logFilter.status === 'denied' ? 'selected' : ''}>${esc(tr('Отказано'))}</option>
              </select>
              <input type="text" id="sysLogOp" placeholder="${esc(tr('Операция (напр. install, backup)'))}" value="${esc(logFilter.operation)}">
              <input type="date" id="sysLogFrom" value="${esc(logFilter.dateFrom)}" aria-label="${esc(tr('Дата с'))}">
              <input type="date" id="sysLogTo" value="${esc(logFilter.dateTo)}" aria-label="${esc(tr('Дата по'))}">
              <button type="button" class="btn sm" id="sysLogReset">${esc(tr('Сбросить'))}</button>
            </div>
            <div id="sysLogsListHost" class="mt-12"><div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></div>
          </section>`;
        wireTabClicks(viewEl, { isCurrent });

        let sysLogSeq = 0;
        const loadLogs = async () => {
          const seq = ++sysLogSeq;
          const host = document.getElementById('sysLogsListHost');
          if (!host || !isCurrent()) return;
          const qs = new URLSearchParams({
            page: String(logFilter.page || 1),
            pageSize: '25',
            group: logFilter.group ? '1' : '0',
          });
          if (logFilter.q.trim()) qs.set('q', logFilter.q.trim());
          if (logFilter.component) qs.set('component', logFilter.component);
          if (logFilter.severity) qs.set('severity', logFilter.severity);
          if (logFilter.status) qs.set('status', logFilter.status);
          if (logFilter.operation.trim()) qs.set('operation', logFilter.operation.trim());
          if (logFilter.dateFrom) qs.set('dateFrom', logFilter.dateFrom);
          if (logFilter.dateTo) qs.set('dateTo', logFilter.dateTo);

          try {
            const data = await api('GET', `/api/admin/system/logs?${qs.toString()}`);
            if (seq !== sysLogSeq || !isCurrent() || !host.isConnected) return;
            const items = data.items || [];
            host.innerHTML = `
              ${items.length ? `<div class="inc-list">
                ${items.map(item => {
                  const stMeta = LOG_STATUS_META[item.status] || LOG_STATUS_META.info;
                  const sevCls = item.severity === 'critical' ? 'b-bad' : (item.severity === 'high' ? 'b-warn' : 'b-mute');
                  return `<article class="panel sys-log-entry">
                    <div class="sup-req-head">
                      <div>
                        <span class="badge b-mute">${esc(tr(COMPONENT_LABELS[item.component] || item.component))}</span>
                        <code>${esc(item.operation || '')}</code>
                        ${Number(item.occurrences || 1) > 1 ? badge(`×${Number(item.occurrences)}`, 'b-warn') : ''}
                      </div>
                      <div class="sup-req-badges">
                        ${badge(tr(item.severity === 'critical' ? 'Критичный' : item.severity === 'high' ? 'Высокий' : item.severity === 'medium' ? 'Средний' : 'Информация'), sevCls)}
                        ${badge(tr(stMeta.label), stMeta.cls)}
                      </div>
                    </div>
                    <div class="mt-4">${esc(item.message || '')}</div>
                    <div class="sup-req-meta mt-4">
                      <span>${esc(formatStamp(item.ts))}</span>
                      ${item.actorName ? `<span>${esc(item.actorName)}</span>` : ''}
                      ${item.firstSeenAt && item.firstSeenAt !== item.ts ? `<span>${esc(tr('Первое появление'))}: ${esc(formatStamp(item.firstSeenAt))}</span>` : ''}
                    </div>
                    ${item.details ? `<details class="mt-4"><summary>${esc(tr('Технические детали'))}</summary><pre class="code-box mt-4">${esc(JSON.stringify(item.details, null, 2))}</pre></details>` : ''}
                  </article>`;
                }).join('')}
              </div>` : `<div class="empty">${esc(tr('Записи по выбранным фильтрам не найдены'))}</div>`}
              <div class="sec-pager mt-12">
                <button type="button" class="btn sm" id="sysLogPrev" ${Number(data.page || 1) <= 1 ? 'disabled' : ''}>← ${esc(tr('Назад'))}</button>
                <span class="sub">${esc(tr('Всего записей'))}: <b>${Number(data.total || 0)}</b> · ${esc(tr('Страница'))} ${Number(data.page || 1)} / ${Number(data.totalPages || 1)}</span>
                <button type="button" class="btn sm" id="sysLogNext" ${Number(data.page || 1) >= Number(data.totalPages || 1) ? 'disabled' : ''}>${esc(tr('Вперёд'))} →</button>
              </div>`;

            document.getElementById('sysLogPrev').onclick = () => { logFilter.page = Math.max(1, Number(data.page || 1) - 1); loadLogs(); };
            document.getElementById('sysLogNext').onclick = () => { logFilter.page = Math.min(Number(data.totalPages || 1), Number(data.page || 1) + 1); loadLogs(); };
          } catch (err) {
            if (isCurrent()) host.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
          }
        };

        let timer = null;
        const scheduleReload = () => {
          logFilter.page = 1;
          clearTimeout(timer);
          timer = setTimeout(loadLogs, 200);
        };
        document.getElementById('sysLogQ').oninput = e => { logFilter.q = e.target.value; scheduleReload(); };
        document.getElementById('sysLogOp').oninput = e => { logFilter.operation = e.target.value; scheduleReload(); };
        document.getElementById('sysLogComp').onchange = e => { logFilter.component = e.target.value; logFilter.page = 1; loadLogs(); };
        document.getElementById('sysLogSev').onchange = e => { logFilter.severity = e.target.value; logFilter.page = 1; loadLogs(); };
        document.getElementById('sysLogStatus').onchange = e => { logFilter.status = e.target.value; logFilter.page = 1; loadLogs(); };
        document.getElementById('sysLogFrom').onchange = e => { logFilter.dateFrom = e.target.value; logFilter.page = 1; loadLogs(); };
        document.getElementById('sysLogTo').onchange = e => { logFilter.dateTo = e.target.value; logFilter.page = 1; loadLogs(); };
        document.getElementById('sysLogGroup').onchange = e => { logFilter.group = e.target.checked; logFilter.page = 1; loadLogs(); };
        document.getElementById('sysLogReset').onclick = () => {
          Object.assign(logFilter, { q: '', component: '', severity: '', status: '', operation: '', dateFrom: '', dateTo: '', group: false, page: 1 });
          renderCenter({ activeTab: 'logs', isCurrentFn: isCurrent });
        };

        await loadLogs();
      }
    } catch (error) {
      if (isCurrent()) viewEl.innerHTML = `<div class="panel empty">${esc(error.message)}</div>`;
    }
  }

  window.SmartTechSystemAdmin = {
    init(d) { deps = d; },
    renderCenter,
    stopPolling,
  };
})();
