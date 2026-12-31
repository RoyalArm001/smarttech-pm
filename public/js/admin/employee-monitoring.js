/* Employee card directory, departments/positions hierarchy, internal support requests & archive,
   integration health monitoring, technical incident logs & centralized problems dashboard. */
(() => {
  'use strict';

  const CATEGORY_DEFS = [
    ['technical_problem', 'Техническая проблема'],
    ['system_error', 'Системная ошибка'],
    ['nextcloud_problem', 'Проблема с Nextcloud'],
    ['google_drive_problem', 'Проблема с Google Drive'],
    ['access_permission', 'Проблема с доступом / правами'],
    ['improvement_suggestion', 'Предложение по улучшению'],
    ['general_request', 'Общий запрос'],
    ['other', 'Другое'],
  ];

  const PRIORITY_DEFS = [
    ['low', 'Низкий'],
    ['medium', 'Средний'],
    ['high', 'Высокий'],
    ['critical', 'Критичный'],
  ];

  const REQ_STATUS_DEFS = [
    ['new', 'Новое'],
    ['under_review', 'На рассмотрении'],
    ['in_progress', 'В работе'],
    ['waiting_for_info', 'Ожидает информации'],
    ['resolved', 'Решено'],
    ['archived', 'В архиве'],
  ];

  const INC_STATUS_DEFS = [
    ['new', 'Новый'],
    ['investigating', 'Расследуется'],
    ['in_progress', 'В работе'],
    ['resolved', 'Решён'],
    ['archived', 'Архив'],
  ];

  const INC_COMP_DEFS = [
    ['nextcloud', 'Nextcloud'],
    ['nextcloud_files', 'Nextcloud Файлы'],
    ['nextcloud_talk', 'Nextcloud Talk'],
    ['google_drive', 'Google Drive'],
    ['auth', 'Вход и сессии'],
    ['files', 'Файлы'],
    ['preview', 'Предпросмотр'],
    ['tasks', 'Задачи'],
    ['projects', 'Проекты'],
    ['notifications', 'Уведомления'],
    ['api', 'API'],
    ['sync', 'Синхронизация'],
    ['system', 'Система'],
  ];

  const INC_CAT_DEFS = [
    ['auth_expired', 'Истекла авторизация'],
    ['auth_failed', 'Ошибка входа'],
    ['session_error', 'Ошибка сессии'],
    ['connection_error', 'Ошибка подключения'],
    ['integration_error', 'Ошибка интеграции'],
    ['upload_failed', 'Ошибка загрузки файла'],
    ['download_failed', 'Ошибка скачивания файла'],
    ['preview_error', 'Ошибка предпросмотра'],
    ['notification_failed', 'Ошибка уведомлений'],
    ['storage_full', 'Недостаточно места'],
    ['sync_error', 'Ошибка синхронизации'],
    ['rate_limited', 'Ограничение частоты запросов'],
    ['upstream_outage', 'Недоступность внешнего сервиса'],
    ['upstream_timeout', 'Таймаут внешнего сервиса'],
    ['circuit_breaker_open', 'Защитная пауза подключений'],
    ['access_denied', 'Недостаточно прав доступа'],
    ['credential_decryption_error', 'Ошибка расшифровки учётных данных'],
    ['server_error', 'Ошибка сервера'],
    ['client_error', 'Ошибка клиента'],
    ['application_error', 'Ошибка приложения'],
  ];

  const LABEL_MAPS = {
    category: Object.fromEntries(CATEGORY_DEFS),
    priority: Object.fromEntries(PRIORITY_DEFS),
    reqStatus: Object.fromEntries(REQ_STATUS_DEFS),
    incStatus: Object.fromEntries(INC_STATUS_DEFS),
    incComp: Object.fromEntries(INC_COMP_DEFS),
    incCat: Object.fromEntries(INC_CAT_DEFS),
  };

  let deps = null;
  function ctx() {
    if (!deps) throw new Error('SmartTechDirectory not initialized');
    return deps;
  }

  const tr = s => {
    const raw = String(s ?? '');
    return window.AppI18n ? window.AppI18n.translate(raw) : raw;
  };
  const esc = s => (deps?.esc ? deps.esc(s) : String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])));

  function integrationTone(status) {
    if (status === 'connected') return 'ok';
    if (status === 'needs_reauth' || status === 'rate_limited' || status === 'temporarily_unavailable') return 'warn';
    if (status === 'error') return 'bad';
    if (status === 'disconnected') return 'off';
    return 'unknown';
  }

  function integrationLabel(status) {
    if (status === 'connected') return tr('Подключено и работает');
    if (status === 'needs_reauth') return tr('Требуется повторный вход');
    if (status === 'rate_limited') return tr('Ограничение частоты запросов');
    if (status === 'temporarily_unavailable') return tr('Временно недоступен');
    if (status === 'error') return tr('Ошибка подключения');
    if (status === 'disconnected') return tr('Не подключено');
    return tr('Не проверено');
  }

  function authStatusLabel(status) {
    if (status === 'valid') return tr('Учётные данные действительны');
    if (status === 'needs_reauth') return tr('Требуется повторный вход');
    if (status === 'disconnected') return tr('Не подключено');
    return tr('Не проверено');
  }

  function statusBadgeClass(kind, value) {
    if (kind === 'reqStatus') {
      if (value === 'resolved' || value === 'archived') return 'b-ok';
      if (value === 'in_progress' || value === 'under_review') return 'b-warn';
      if (value === 'waiting_for_info') return 'b-bad';
      return 'b-mute';
    }
    if (kind === 'priority' || kind === 'severity') {
      if (value === 'critical' || value === 'high') return 'b-bad';
      if (value === 'medium') return 'b-warn';
      return 'b-mute';
    }
    if (kind === 'incStatus') {
      if (value === 'resolved' || value === 'archived') return 'b-ok';
      if (value === 'investigating' || value === 'in_progress') return 'b-warn';
      return 'b-bad';
    }
    return 'b-mute';
  }

  function progressBarHtml(val) {
    const pct = Math.max(0, Math.min(100, Math.trunc(Number(val || 0))));
    const tone = pct >= 100 ? 'is-complete' : (pct >= 50 ? 'is-mid' : '');
    return `<div class="st-prog">
      <progress class="st-prog-bar ${tone}" max="100" value="${pct}" aria-label="${pct}%"></progress>
      <span class="st-prog-lbl">${pct}%</span>
    </div>`;
  }

  /* ==================== Employee Directory Card Grid ==================== */
  const dirState = {
    q: '',
    role: '',
    positionId: '',
    department: '',
    accountStatus: '',
    presenceStatus: '',
    integrationStatus: '',
    unreadSupport: false,
    unresolvedSupport: false,
    hasIncidents: false,
    unresolvedIncidents: false,
    resolvedIncidents: false,
    page: 1,
    pageSize: 24,
  };

  let searchTimer = null;
  let dirRefreshTimer = null;

  function formatDurationShort(secRaw) {
    const s = Math.max(0, Math.floor(Number(secRaw || 0)));
    if (!s) return '—';
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    if (hrs > 0) return `${hrs} ${tr('ч.')} ${mins} ${tr('мин.')}`;
    if (mins > 0) return `${mins} ${tr('мин.')}`;
    return `${secs} ${tr('сек.')}`;
  }

  function presenceMeta(statusRaw) {
    const st = String(statusRaw || 'never_logged_in');
    if (st === 'online') return { cls: 'is-online', label: tr('В сети'), badgeCls: 'b-ok' };
    if (st === 'away') return { cls: 'is-away', label: tr('Отошёл'), badgeCls: 'b-warn' };
    if (st === 'offline') return { cls: 'is-offline', label: tr('Не в сети'), badgeCls: 'b-mute' };
    return { cls: 'is-never', label: tr('Ещё не входил'), badgeCls: 'b-mute' };
  }

  async function renderDirectory({ targetEl, managing, isCurrentFn }) {
    if (dirRefreshTimer) { clearTimeout(dirRefreshTimer); dirRefreshTimer = null; }
    const { api, S, avatarHtml, flagHtml, editUser, openEmpActionMenu, openPositionsDirectoryModal, refresh } = ctx();
    const isAdminOrSuper = ['super_admin', 'admin'].includes(S.me?.access);
    const isCurrent = isCurrentFn || (() => true);
    const roleOptions = [
      ['super_admin', ctx().ACCESS?.super_admin || 'Супер-админ'],
      ['admin', ctx().ACCESS?.admin || 'Администратор'],
      ['hr', ctx().ACCESS?.hr || 'HR'],
      ['manager', ctx().ACCESS?.manager || 'Менеджер'],
      ['employee', ctx().ACCESS?.employee || 'Сотрудник'],
    ];

    targetEl.innerHTML = `<div class="emp-dir-shell">
      <div id="empPresenceSummary" class="emp-presence-bar" hidden></div>
      <div class="emp-dir-filters" id="empDirFilters">
        <div class="emp-filter-controls">
          <input type="search" id="empDirQ" placeholder="${esc(tr('Поиск по имени, должности, отделу…'))}" value="${esc(dirState.q)}" aria-label="${esc(tr('Поиск'))}">
          <select id="empDirPresence" aria-label="${esc(tr('Статус присутствия'))}">
            <option value="">${esc(tr('Все статусы присутствия'))}</option>
            <option value="online" ${dirState.presenceStatus === 'online' ? 'selected' : ''}>${esc(tr('В сети'))}</option>
            <option value="away" ${dirState.presenceStatus === 'away' ? 'selected' : ''}>${esc(tr('Отошёл'))}</option>
            <option value="offline" ${dirState.presenceStatus === 'offline' ? 'selected' : ''}>${esc(tr('Не в сети'))}</option>
            <option value="never_logged_in" ${dirState.presenceStatus === 'never_logged_in' ? 'selected' : ''}>${esc(tr('Ещё не входил'))}</option>
          </select>
          <select id="empDirRole" aria-label="${esc(tr('Роль'))}">
            <option value="">${esc(tr('Все роли'))}</option>
            ${roleOptions.map(([val, lbl]) => `<option value="${val}" ${dirState.role === val ? 'selected' : ''}>${esc(tr(lbl))}</option>`).join('')}
          </select>
          <select id="empDirPos" aria-label="${esc(tr('Должность'))}">
            <option value="">${esc(tr('Все должности'))}</option>
            ${(S.positions || []).map(p => `<option value="${p.id}" ${String(dirState.positionId) === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
          <select id="empDirDept" aria-label="${esc(tr('Отдел'))}">
            <option value="">${esc(tr('Все отделы'))}</option>
            ${[...new Set([
              ...(S.departments || []).map(d => d.name),
              ...(S.users || []).map(u => u.department).filter(Boolean),
            ])].sort().map(d => `<option value="${esc(d.toLowerCase())}" ${dirState.department === d.toLowerCase() ? 'selected' : ''}>${esc(d)}</option>`).join('')}
          </select>
          <select id="empDirAcct" aria-label="${esc(tr('Статус аккаунта'))}">
            <option value="">${esc(tr('Все статусы аккаунта'))}</option>
            <option value="active" ${dirState.accountStatus === 'active' ? 'selected' : ''}>${esc(tr('Активный аккаунт'))}</option>
            <option value="pending_activation" ${dirState.accountStatus === 'pending_activation' ? 'selected' : ''}>${esc(tr('Ожидает активации'))}</option>
            <option value="inactive" ${dirState.accountStatus === 'inactive' ? 'selected' : ''}>${esc(tr('Отключён'))}</option>
          </select>
          ${isAdminOrSuper ? `
            <select id="empDirInteg" aria-label="${esc(tr('Статус интеграций'))}">
              <option value="">${esc(tr('Все интеграции'))}</option>
              <option value="connected" ${dirState.integrationStatus === 'connected' ? 'selected' : ''}>${esc(tr('Подключено и работает'))}</option>
              <option value="needs_reauth" ${dirState.integrationStatus === 'needs_reauth' ? 'selected' : ''}>${esc(tr('Требуется повторный вход'))}</option>
              <option value="error" ${dirState.integrationStatus === 'error' ? 'selected' : ''}>${esc(tr('Ошибка подключения'))}</option>
              <option value="disconnected" ${dirState.integrationStatus === 'disconnected' ? 'selected' : ''}>${esc(tr('Не подключено'))}</option>
            </select>
          ` : ''}
        </div>
        ${isAdminOrSuper ? `
          <div class="emp-filter-checks" role="group" aria-label="${esc(tr('Фильтры проблем и обращений'))}">
            <label class="emp-chk"><input type="checkbox" id="empDirInc" ${dirState.hasIncidents ? 'checked' : ''}><span>${esc(tr('Технические ошибки'))}</span></label>
            <label class="emp-chk"><input type="checkbox" id="empDirUnresolvedInc" ${dirState.unresolvedIncidents ? 'checked' : ''}><span>${esc(tr('Нерешённые инциденты'))}</span></label>
            <label class="emp-chk"><input type="checkbox" id="empDirResolvedInc" ${dirState.resolvedIncidents ? 'checked' : ''}><span>${esc(tr('Решённые инциденты'))}</span></label>
            <label class="emp-chk"><input type="checkbox" id="empDirUnread" ${dirState.unreadSupport ? 'checked' : ''}><span>${esc(tr('Непрочитанные заявки'))}</span></label>
            <label class="emp-chk"><input type="checkbox" id="empDirUnresolved" ${dirState.unresolvedSupport ? 'checked' : ''}><span>${esc(tr('Нерешённые заявки'))}</span></label>
          </div>
        ` : ''}
      </div>
      <div id="empCardsGridWrap"><div class="panel empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></div>
    </div>`;

    let loadSeq = 0;

    const loadCards = async () => {
      const wrap = document.getElementById('empCardsGridWrap');
      if (!wrap) return;
      const seq = ++loadSeq;
      wrap.setAttribute('aria-busy', 'true');
      const params = new URLSearchParams({
        page: String(dirState.page),
        pageSize: String(dirState.pageSize),
      });
      if (dirState.q) params.set('q', dirState.q);
      if (dirState.role) params.set('role', dirState.role);
      if (dirState.positionId) params.set('positionId', dirState.positionId);
      if (dirState.department) params.set('department', dirState.department);
      if (dirState.accountStatus) params.set('accountStatus', dirState.accountStatus);
      if (dirState.presenceStatus) params.set('presenceStatus', dirState.presenceStatus);
      if (dirState.integrationStatus) params.set('integrationStatus', dirState.integrationStatus);
      if (dirState.unreadSupport) params.set('unreadSupport', '1');
      if (dirState.unresolvedSupport) params.set('unresolvedSupport', '1');
      if (dirState.hasIncidents) params.set('hasIncidents', '1');
      if (dirState.unresolvedIncidents) params.set('unresolvedIncidents', '1');
      if (dirState.resolvedIncidents) params.set('resolvedIncidents', '1');

      try {
        const [dirRes, deptRes, posRes] = await Promise.all([
          api('GET', `/api/employees/directory?${params.toString()}`),
          (!S.departments ? api('GET', '/api/departments').catch(() => ({ departments: [] })) : Promise.resolve(null)),
          (!S.positions ? api('GET', '/api/positions').catch(() => ({ positions: [] })) : Promise.resolve(null)),
        ]);
        if (!isCurrent() || !wrap.isConnected || seq !== loadSeq) return;
        wrap.removeAttribute('aria-busy');
        if (deptRes?.departments) S.departments = deptRes.departments;
        if (posRes?.positions) S.positions = posRes.positions;
        const posEl = document.getElementById('empDirPos');
        if (posEl && posEl.options.length <= 1 && (S.positions || []).length) {
          posEl.innerHTML = `<option value="">${esc(tr('Все должности'))}</option>`
            + (S.positions || []).map(p => `<option value="${p.id}" ${String(dirState.positionId) === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
          if (dirState.positionId) posEl.value = String(dirState.positionId);
        }
        const deptEl = document.getElementById('empDirDept');
        if (deptEl && deptEl.options.length <= 1) {
          const depts = [...new Set([
            ...(S.departments || []).map(d => d.name),
            ...(S.users || []).map(u => u.department).filter(Boolean),
          ])].sort();
          if (depts.length) {
            deptEl.innerHTML = `<option value="">${esc(tr('Все отделы'))}</option>`
              + depts.map(d => `<option value="${esc(d.toLowerCase())}" ${dirState.department === d.toLowerCase() ? 'selected' : ''}>${esc(d)}</option>`).join('');
            if (dirState.department) deptEl.value = dirState.department;
          }
        }

        const ps = dirRes?.presenceSummary || null;
        const presBarEl = document.getElementById('empPresenceSummary');
        if (presBarEl) {
          if (ps && ps.enabled !== false) {
            presBarEl.hidden = false;
            const kpis = [
              ['', tr('Всего'), ps.total, 'tone-all'],
              ['online', tr('В сети'), ps.online, 'tone-online'],
              ['away', tr('Отошёл'), ps.away, 'tone-away'],
              ['offline', tr('Не в сети'), ps.offline, 'tone-offline'],
              ['never_logged_in', tr('Ещё не входил'), ps.neverLoggedIn, 'tone-never'],
            ];
            presBarEl.innerHTML = `<div class="emp-pres-kpis">
              ${kpis.map(([val, lbl, cnt, tone]) => `<button type="button" class="emp-pres-kpi ${tone} ${dirState.presenceStatus === val ? 'is-active' : ''}" data-pres-filter="${esc(val)}"><strong>${Number(cnt || 0)}</strong><span>${esc(lbl)}</span></button>`).join('')}
            </div>
            <div class="pres-note sub">${esc(tr('Присутствие в системе не равно фактическому рабочему времени'))}</div>`;
            presBarEl.querySelectorAll('[data-pres-filter]').forEach(btn => {
              btn.onclick = () => {
                dirState.presenceStatus = btn.dataset.presFilter || '';
                const pSel = document.getElementById('empDirPresence');
                if (pSel) pSel.value = dirState.presenceStatus;
                dirState.page = 1;
                loadCards();
              };
            });
          } else {
            presBarEl.hidden = true;
          }
        }

        const items = dirRes?.items || [];
        if (!items.length) {
          wrap.innerHTML = `<div class="panel empty">${esc(tr('Сотрудники не найдены'))}</div>`;
          return;
        }

        const cardsHtml = items.map(u => {
          const canManageThis = managing && (S.me?.access === 'super_admin' || (u.access !== 'super_admin' && !(S.me?.access === 'hr' && u.access === 'admin')));
          const acctTone = u.accountStatus === 'pending_activation' ? 'pending' : (u.active ? 'active' : 'inactive');
          const acctTitle = u.accountStatus === 'pending_activation'
            ? tr('Ожидает активации')
            : (u.active ? tr('Активный аккаунт') : tr('Аккаунт отключён'));
          const pStatus = u.presenceStatus || (u.onlineStatus === 'online' ? 'online' : 'offline');
          const pMeta = presenceMeta(pStatus);
          const pTitleParts = [pMeta.label];
          if (u.lastActivityAt) pTitleParts.push(`${tr('Последняя активность')}: ${ctx().fmtDateTime(u.lastActivityAt)}`);
          else if (u.lastSeenAt) pTitleParts.push(ctx().fmtDateTime(u.lastSeenAt));
          if (u.activeSessionsCount > 0) pTitleParts.push(`${tr('Сессий')}: ${u.activeSessionsCount}`);
          const ncSt = u.nextcloud?.status || 'disconnected';
          const gdSt = u.googleDrive?.status || 'disconnected';
          const wmSt = u.webmail?.status || 'disconnected';
          const hasUnresolved = Number(u.unresolvedSupportCount || 0) > 0;
          const hasUnread = Number(u.unreadSupportCount || 0) > 0;
          const hasInc = Number(u.unresolvedIncidentCount || 0) > 0;
          const roleLbl = tr(ctx().ACCESS[u.access] || u.access);

          return `<article class="emp-card ${u.active ? '' : 'is-inactive'} ${hasUnresolved ? 'has-unresolved' : ''}" data-emp-card="${u.id}" tabindex="0" role="button" aria-label="${esc(u.name)}">
            <div class="emp-card-top">
              <span class="emp-acct-pill is-${acctTone}" title="${esc(acctTitle)}">
                <span class="emp-acct-dot" aria-hidden="true"></span>
                <span>${esc(acctTitle)}</span>
              </span>
              ${u.presenceStatus !== null ? `<span class="emp-presence ${pMeta.cls}" title="${esc(pTitleParts.join(' · '))}">
                <span class="emp-presence-dot" aria-hidden="true"></span>
                <span>${esc(pMeta.label)}</span>
              </span>` : ''}
            </div>
            <div class="emp-card-avatar-wrap">
              ${avatarHtml(u, 'xl')}
              <span class="emp-acct-ring is-${acctTone}" aria-hidden="true"></span>
            </div>
            <div class="emp-card-identity">
              <h3 class="emp-card-name">
                <span class="who-name" title="${esc(u.name)}">${esc(u.name)}</span>
                ${flagHtml(u, { size: 15 })}
              </h3>
              <div class="emp-card-title" title="${esc(u.title || u.positionName || '')}">${esc(u.title || u.positionName || tr('Должность не указана'))}</div>
              <div class="emp-card-sub">
                ${u.department ? `<span class="badge b-mute">${esc(u.department)}</span>` : ''}
                <span class="badge ${u.access === 'super_admin' || u.access === 'admin' ? 'b-warn' : 'b-mute'}">${esc(roleLbl)}</span>
              </div>
            </div>
            ${isAdminOrSuper ? `
              <div class="emp-card-icons">
                <button type="button" class="emp-ico-btn ${hasUnread ? 'is-alert' : (hasUnresolved ? 'is-warn' : '')}" data-card-tab="support" data-emp-id="${u.id}" title="${esc(tr('Обращения сотрудника'))}" aria-label="${esc(tr('Обращения сотрудника'))}">
                  <svg class="ui-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
                  ${hasUnread ? `<span class="emp-ico-count">${u.unreadSupportCount}</span>` : (hasUnresolved ? `<span class="emp-ico-count is-soft">${u.unresolvedSupportCount}</span>` : '')}
                </button>
                <button type="button" class="emp-ico-btn ${hasInc ? 'is-bad' : ''}" data-card-tab="incidents" data-emp-id="${u.id}" title="${esc(tr('Проблемы и ошибки сотрудника'))}" aria-label="${esc(tr('Проблемы и ошибки сотрудника'))}">
                  <svg class="ui-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
                  ${hasInc ? `<span class="emp-ico-count is-bad">${u.unresolvedIncidentCount}</span>` : ''}
                </button>
                <button type="button" class="emp-ico-btn emp-int-pill tone-${integrationTone(ncSt)}" data-card-tab="integrations" data-emp-id="${u.id}" title="Nextcloud: ${esc(integrationLabel(ncSt))}" aria-label="Nextcloud: ${esc(integrationLabel(ncSt))}">
                  <span class="emp-int-dot" aria-hidden="true"></span><span>NC</span>
                </button>
                <button type="button" class="emp-ico-btn emp-int-pill tone-${integrationTone(gdSt)}" data-card-tab="integrations" data-emp-id="${u.id}" title="Google Drive: ${esc(integrationLabel(gdSt))}" aria-label="Google Drive: ${esc(integrationLabel(gdSt))}">
                  <span class="emp-int-dot" aria-hidden="true"></span><span>GD</span>
                </button>
                ${S.me?.access === 'super_admin' ? `<button type="button" class="emp-ico-btn emp-int-pill tone-${integrationTone(wmSt)}" data-card-tab="mail" data-emp-id="${u.id}" title="${esc(tr('Почта'))}: ${esc(integrationLabel(wmSt))}" aria-label="${esc(tr('Почта'))}: ${esc(integrationLabel(wmSt))}">
                  <span class="emp-int-dot" aria-hidden="true"></span><span>Mail</span>
                </button>` : ''}
                ${canManageThis ? `<button type="button" class="emp-ico-btn" data-act="edit-user" data-id="${u.id}" title="${esc(tr('Изменить'))}" aria-label="${esc(tr('Изменить'))}">✎</button><button type="button" class="emp-ico-btn" data-card-menu="${u.id}" title="${esc(tr('Действия и письма'))}" aria-label="${esc(tr('Действия и письма'))}">⋯</button>` : ''}
              </div>
            ` : `
              <div class="emp-card-icons">
                <button type="button" class="emp-ico-btn" data-card-tab="overview" data-emp-id="${u.id}">${esc(tr('Задачи и проекты'))}</button>
                ${canManageThis ? `<button type="button" class="emp-ico-btn" data-act="edit-user" data-id="${u.id}" title="${esc(tr('Изменить'))}" aria-label="${esc(tr('Изменить'))}">✎</button><button type="button" class="emp-ico-btn" data-card-menu="${u.id}" title="${esc(tr('Действия и письма'))}" aria-label="${esc(tr('Действия и письма'))}">⋯</button>` : ''}
              </div>
            `}
          </article>`;
        }).join('');

        wrap.innerHTML = `<div class="emp-card-grid">${cardsHtml}</div>
          <div class="emp-pagination">
            <span class="sub">${esc(tr('Всего сотрудников'))}: <b>${dirRes.total}</b> · ${esc(tr('Страница'))} ${dirRes.page} / ${dirRes.totalPages}</span>
            <div class="hdr-actions">
              <button type="button" class="btn sm" id="empPagePrev" ${dirRes.page <= 1 ? 'disabled' : ''}>← ${esc(tr('Назад'))}</button>
              <button type="button" class="btn sm" id="empPageNext" ${dirRes.page >= dirRes.totalPages ? 'disabled' : ''}>${esc(tr('Вперёд'))} →</button>
            </div>
          </div>`;

        wrap.querySelectorAll('[data-emp-card]').forEach(card => {
          const uid = Number(card.dataset.empCard);
          const openPrimary = () => {
            const targetUser = (S.users || []).find(x => Number(x.id) === uid) || items.find(x => Number(x.id) === uid);
            const canEdit = managing && (S.me?.access === 'super_admin' || (targetUser?.access !== 'super_admin' && !(S.me?.access === 'hr' && targetUser?.access === 'admin')));
            if (canEdit) editUser(uid);
            else openEmployeeCenterModal(uid, { initialTab: 'overview' });
          };
          card.onclick = ev => {
            if (ev.target.closest('[data-card-tab],[data-card-menu],[data-act="edit-user"]')) return;
            openPrimary();
          };
          card.onkeydown = ev => {
            if (ev.target !== card) return;
            if (ev.key === 'Enter' || ev.key === ' ') {
              ev.preventDefault();
              openPrimary();
            }
          };
        });

        wrap.querySelectorAll('[data-card-tab]').forEach(btn => {
          btn.onclick = ev => {
            ev.stopPropagation();
            const uid = Number(btn.dataset.empId);
            openEmployeeCenterModal(uid, { initialTab: btn.dataset.cardTab });
          };
        });

        wrap.querySelectorAll('[data-card-menu]').forEach(btn => {
          btn.onclick = ev => {
            ev.stopPropagation();
            const uid = Number(btn.dataset.cardMenu);
            const u = (S.users || []).find(x => Number(x.id) === uid) || items.find(x => Number(x.id) === uid);
            if (u) openEmpActionMenu(btn, u);
          };
        });

        const prevBtn = document.getElementById('empPagePrev');
        const nextBtn = document.getElementById('empPageNext');
        if (prevBtn) prevBtn.onclick = () => { dirState.page = Math.max(1, dirState.page - 1); loadCards(); };
        if (nextBtn) nextBtn.onclick = () => { dirState.page += 1; loadCards(); };

        // Quiet real-time presence refresh without full page reload or disrupting open modals/menus/inputs
        const refSec = Math.max(10, Number(ps?.policy?.dashboardRefreshSeconds || S.presencePolicy?.dashboardRefreshSeconds || 30));
        const scheduleDirRefresh = () => {
          if (dirRefreshTimer) clearTimeout(dirRefreshTimer);
          dirRefreshTimer = setTimeout(() => {
            if (!isCurrent() || !wrap.isConnected) return;
            const ae = document.activeElement;
            const busy = document.visibilityState === 'hidden'
              || Boolean(document.querySelector('dialog[open]'))
              || Boolean(document.getElementById('empActionMenu'))
              || Boolean(ae && ['INPUT', 'SELECT', 'TEXTAREA'].includes(ae.tagName));
            if (busy) {
              scheduleDirRefresh();
              return;
            }
            loadCards();
          }, refSec * 1000);
        };
        scheduleDirRefresh();
      } catch (err) {
        if (seq === loadSeq) wrap.removeAttribute('aria-busy');
        if (isCurrent() && seq === loadSeq) wrap.innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
      }
    };

    const rebind = () => { dirState.page = 1; loadCards(); };
    const qInp = document.getElementById('empDirQ');
    if (qInp) {
      qInp.oninput = () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { dirState.q = qInp.value.trim(); rebind(); }, 220);
      };
    }
    const roleSel = document.getElementById('empDirRole');
    if (roleSel) roleSel.onchange = () => { dirState.role = roleSel.value; rebind(); };
    const presSel = document.getElementById('empDirPresence');
    if (presSel) presSel.onchange = () => { dirState.presenceStatus = presSel.value; rebind(); };
    const posSel = document.getElementById('empDirPos');
    if (posSel) posSel.onchange = () => { dirState.positionId = posSel.value; rebind(); };
    const deptSel = document.getElementById('empDirDept');
    if (deptSel) deptSel.onchange = () => { dirState.department = deptSel.value; rebind(); };
    const acctSel = document.getElementById('empDirAcct');
    if (acctSel) acctSel.onchange = () => { dirState.accountStatus = acctSel.value; rebind(); };
    const intSel = document.getElementById('empDirInteg');
    if (intSel) intSel.onchange = () => { dirState.integrationStatus = intSel.value; rebind(); };
    const unChk = document.getElementById('empDirUnread');
    if (unChk) unChk.onchange = () => { dirState.unreadSupport = unChk.checked; rebind(); };
    const urChk = document.getElementById('empDirUnresolved');
    if (urChk) urChk.onchange = () => { dirState.unresolvedSupport = urChk.checked; rebind(); };
    const incChk = document.getElementById('empDirInc');
    if (incChk) incChk.onchange = () => { dirState.hasIncidents = incChk.checked; rebind(); };
    const unIncChk = document.getElementById('empDirUnresolvedInc');
    if (unIncChk) unIncChk.onchange = () => { dirState.unresolvedIncidents = unIncChk.checked; rebind(); };
    const resIncChk = document.getElementById('empDirResolvedInc');
    if (resIncChk) resIncChk.onchange = () => { dirState.resolvedIncidents = resIncChk.checked; rebind(); };

    if (document.getElementById('btnManagePositions')) {
      document.getElementById('btnManagePositions').onclick = () => openPositionsDirectoryModal({ onUpdated: () => refresh() });
    }
    if (document.getElementById('btnManageDepartments')) {
      document.getElementById('btnManageDepartments').onclick = () => openDepartmentsDirectoryModal({ onUpdated: () => refresh() });
    }

    await loadCards();
  }

  /* ==================== Employee Info Tabs Modal (Support / Integrations / Incidents / Overview) ==================== */
  async function openEmployeeCenterModal(userId, { initialTab = 'overview' } = {}) {
    const { api, S, avatarHtml, flagHtml, fmtDateTime, toast, editUser, go } = ctx();
    let dlg = document.getElementById('empCenterDlg');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'empCenterDlg';
      dlg.className = 'emp-center-dlg';
      document.body.appendChild(dlg);
    }
    dlg.onclick = ev => { if (ev.target === dlg) dlg.close(); };

    const isSA = S.me?.access === 'super_admin';
    const isAdminUser = isSA || S.me?.access === 'admin';
    const canEditGeneral = ['super_admin', 'admin', 'hr'].includes(S.me?.access);
    const state = {
      tab: initialTab === 'mail' && !isSA ? 'overview' : initialTab || 'overview',
      overview: null,
      integrations: null,
      supportItems: [],
      incidents: [],
      busy: false,
    };

    const paint = () => {
      const ov = state.overview;
      const u = ov?.user || (S.users || []).find(x => Number(x.id) === userId) || { id: userId, name: `#${userId}`, avatarVersion: 0 };
      const pres = ov?.presence || {};
      const acctTone = u.accountStatus === 'pending_activation' ? 'pending' : (u.active ? 'active' : 'inactive');
      const tabs = [
        ['overview', tr('Обзор')],
        ...(isAdminUser || S.me?.id === userId ? [
          ['support', `${tr('Обращения в поддержку')}${ov?.supportSummary?.unresolved ? ` (${ov.supportSummary.unresolved})` : ''}`],
          ['archive', tr('Архив обращений')],
          ['integrations', tr('Статус интеграций')],
          ...(isSA ? [['mail', tr('Почта')]] : []),
          ['incidents', `${tr('Проблемы и логи')}${ov?.incidentSummary?.unresolved ? ` (${ov.incidentSummary.unresolved})` : ''}`],
        ] : []),
      ];

      let bodyHtml = `<div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`;

      if (ov && state.tab === 'overview') {
        const mgr = u.managerId ? (S.users || []).find(x => Number(x.id) === Number(u.managerId)) : null;
        const dir = u.directorId ? (S.users || []).find(x => Number(x.id) === Number(u.directorId)) : null;
        const pMeta = presenceMeta(pres.presenceStatus || pres.onlineStatus);
        bodyHtml = `
          <div class="ro-grid mt-12">
            <div><span>${esc(tr('Должность'))}</span>${esc(u.title || u.positionName || '—')}</div>
            <div><span>${esc(tr('Отдел'))}</span>${esc(u.department || '—')}</div>
            <div><span>${esc(tr('Непосредственный руководитель'))}</span>${esc(mgr?.name || '—')}</div>
            <div><span>${esc(tr('Директор / руководитель отдела'))}</span>${esc(dir?.name || '—')}</div>
            <div><span>${esc(tr('Статус присутствия'))}</span><span class="emp-presence ${pMeta.cls}"><span class="emp-presence-dot" aria-hidden="true"></span><span>${esc(pMeta.label)}</span></span></div>
            <div><span>${esc(tr('Последний вход'))}</span>${pres.lastLoginAt ? esc(fmtDateTime(pres.lastLoginAt)) : '—'}</div>
            <div><span>${esc(tr('Последняя активность'))}</span>${pres.lastActivityAt ? esc(fmtDateTime(pres.lastActivityAt)) : '—'}</div>
            <div><span>${esc(tr('Последний раз в сети'))}</span>${pres.lastOnlineAt ? esc(fmtDateTime(pres.lastOnlineAt)) : '—'}</div>
            <div><span>${esc(tr('Длительность текущей сессии'))}</span>${esc(formatDurationShort(pres.currentSessionDurationSec))}</div>
            <div><span>${esc(tr('Активных сессий'))}</span>${Number(pres.activeSessionsCount || 0)}</div>
            ${pres.disconnectedAt ? `<div><span>${esc(tr('Время разрыва связи'))}</span>${esc(fmtDateTime(pres.disconnectedAt))}</div>` : ''}
            <div><span>${esc(tr('Email'))}</span>${esc(u.email || '—')}</div>
          </div>
          <p class="sub mt-8">${esc(tr('Присутствие в системе не равно фактическому рабочему времени'))}</p>
          ${Array.isArray(pres.sessions) && pres.sessions.length ? `<div class="sec-block">
            <h4>${esc(tr('Активные устройства и сессии'))}</h4>
            <div class="emp-mini-list mt-4">
              ${pres.sessions.map(s => `<div class="emp-mini-row"><span><strong>${esc(s.deviceLabel)}</strong> · <span class="sub">${esc(s.clientType)}</span></span><span class="badge ${s.status === 'online' ? 'b-ok' : 'b-warn'}">${esc(presenceMeta(s.status).label)} · ${esc(formatDurationShort(s.durationSec))}</span></div>`).join('')}
            </div>
          </div>` : ''}
          <div class="sec-block">
            <h3>${esc(tr('Назначенные проекты и задачи'))}</h3>
            <p class="sub">${esc(tr('Проекты'))}: <b>${(ov.projects || []).length}</b> · ${esc(tr('Задачи'))}: <b>${(ov.tasks || []).length}</b></p>
            <div class="emp-mini-list mt-8">
              ${(ov.tasks || []).slice(0, 12).map(t => `<button type="button" class="emp-mini-row" data-jump-task="${t.id}">
                <span><b>${esc(t.title)}</b><span class="sub"> · ${esc(t.projectName || '')}</span></span>
                <span class="badge b-mute">${esc(t.status)}${t.due ? ` · ${esc(t.due)}` : ''}</span>
              </button>`).join('') || `<div class="sub">${esc(tr('Нет назначенных задач'))}</div>`}
            </div>
          </div>`;
      } else if (state.tab === 'support' || state.tab === 'archive') {
        const rows = state.supportItems.filter(r => state.tab === 'archive'
          ? ['resolved', 'archived'].includes(r.status)
          : !['resolved', 'archived'].includes(r.status));
        bodyHtml = rows.length ? `<div class="sup-list mt-12">${rows.map(r => renderRequestCardHtml(r)).join('')}</div>`
          : `<div class="empty mt-12">${esc(tr(state.tab === 'archive' ? 'Архив обращений пуст' : 'Активных обращений нет'))}</div>`;
      } else if (state.tab === 'integrations' && state.integrations) {
        const nc = state.integrations.nextcloud || {};
        const gd = state.integrations.googleDrive || {};
        const hist = state.integrations.history || [];
        const canTrigger = isSA || S.me?.id === userId;
        const intCard = (label, item, provKey) => `
          <div class="card int-status-card">
            <div class="int-status-head">
              <b>${esc(label)}</b>
              <span class="emp-int-pill tone-${integrationTone(item.status)}"><span class="emp-int-dot"></span>${esc(integrationLabel(item.status))}</span>
            </div>
            <div class="ro-grid mt-8">
              <div><span>${esc(tr('Учётная запись'))}</span>${esc(item.accountIdentifier || '—')}</div>
              <div><span>${esc(tr('Авторизация'))}</span>${esc(authStatusLabel(item.authStatus))}</div>
              <div><span>${esc(tr('Профиль'))}</span>${esc(integrationLabel(item.profileStatus || item.status))}</div>
              <div><span>${esc(tr('Файлы'))}</span>${esc(integrationLabel(item.filesStatus))}</div>
              ${provKey === 'nextcloud' ? `<div><span>Nextcloud Talk</span>${esc(integrationLabel(item.talkStatus))}</div>` : ''}
              <div><span>${esc(tr('Последний успех'))}</span>${esc(item.lastSuccessAt ? fmtDateTime(item.lastSuccessAt) : '—')}</div>
              <div><span>${esc(tr('Последняя попытка'))}</span>${esc(item.lastAttemptAt ? fmtDateTime(item.lastAttemptAt) : '—')}</div>
              <div><span>${esc(tr('Последняя синхронизация'))}</span>${esc(item.lastSyncAt ? fmtDateTime(item.lastSyncAt) : '—')}</div>
              <div><span>${esc(tr('Последняя проверка'))}</span>${esc(item.lastCheckedAt ? fmtDateTime(item.lastCheckedAt) : '—')}</div>
              <div><span>${esc(tr('Ошибок'))}</span>${Number(item.errorCount || 0)}</div>
            </div>
            ${item.lastError ? `<div class="alert-banner alert-bad mt-8">${esc(item.lastError)}</div>` : ''}
            ${canTrigger ? `<div class="hdr-actions mt-8">
              <button type="button" class="btn sm" data-int-test="${provKey}" ${state.busy ? 'disabled' : ''}>${esc(tr('Проверить подключение'))}</button>
              <button type="button" class="btn sm primary" data-int-reconn="${provKey}" ${state.busy ? 'disabled' : ''}>${esc(tr('Переподключить'))}</button>
            </div>` : ''}
          </div>`;

        bodyHtml = `
          <div class="grid2 mt-12">
            ${intCard('Nextcloud (Files & Talk)', nc, 'nextcloud')}
            ${intCard('Google Drive', gd, 'google_drive')}
          </div>
          <div class="sec-block">
            <h3>${esc(tr('История проверок подключений'))}</h3>
            ${hist.length ? `<table>
              <tr><th>${esc(tr('Время'))}</th><th>${esc(tr('Интеграция'))}</th><th>${esc(tr('Статус'))}</th><th>${esc(tr('Ошибка'))}</th></tr>
              ${hist.slice(0, 15).map(h => `<tr>
                <td class="sub">${esc(fmtDateTime(h.checkedAt))}</td>
                <td>${esc(h.provider)} <span class="sub">(${esc(h.triggerSource)})</span></td>
                <td><span class="emp-int-pill tone-${integrationTone(h.status)}">${esc(integrationLabel(h.status))}</span></td>
                <td class="sub">${esc(h.sanitizedError || '—')}</td>
              </tr>`).join('')}
            </table>` : `<div class="sub">${esc(tr('История проверок пока пуста'))}</div>`}
          </div>`;
      } else if (state.tab === 'incidents') {
        const activeIncs = state.incidents.filter(i => !['resolved', 'archived'].includes(i.status));
        const closedIncs = state.incidents.filter(i => ['resolved', 'archived'].includes(i.status));
        const activeHtml = activeIncs.length
          ? `<div class="inc-list mt-12">${activeIncs.map(inc => renderIncidentRowHtml(inc, { canEdit: isSA })).join('')}</div>`
          : `<div class="empty mt-12">${esc(tr('Активных технических проблем нет'))}</div>`;
        const closedHtml = closedIncs.length
          ? `<details class="sec-expand mt-12"><summary>${esc(tr('Решённые и в архиве'))} (${closedIncs.length})</summary><div class="inc-list mt-8">${closedIncs.map(inc => renderIncidentRowHtml(inc, { canEdit: isSA })).join('')}</div></details>`
          : '';
        bodyHtml = `${activeHtml}${closedHtml}`;
      } else if (state.tab === 'mail' && isSA) {
        bodyHtml = '<div id="ecMailTabMount" class="mt-12"></div>';
      }

      dlg.innerHTML = `<div class="emp-center-wrap">
        <div class="iem-head">
          <div class="iem-user">
            ${avatarHtml(u)}
            <div class="iem-user-meta">
              <h2>${esc(u.name)} ${flagHtml(u, { size: 14 })}</h2>
              <div class="sub">${esc(u.title || u.positionName || '')}${u.department ? ` · ${esc(u.department)}` : ''}</div>
            </div>
          </div>
          <div class="iem-head-right">
            <span class="emp-acct-pill is-${acctTone}"><span class="emp-acct-dot"></span>${esc(tr(u.active ? 'Активен' : 'Отключён'))}</span>
            ${canEditGeneral && S.me?.id !== userId ? `<button type="button" class="btn sm" id="ecOpenEditBtn">${esc(tr('Редактировать профиль'))}</button>` : ''}
          </div>
        </div>
        <div class="filters tabs mt-8" role="tablist">
          ${tabs.map(([k, lbl]) => `<button type="button" class="btn sm ${state.tab === k ? 'primary' : ''}" data-ec-tab="${k}">${esc(lbl)}</button>`).join('')}
        </div>
        <div id="ecBody">${bodyHtml}</div>
      </div>`;

      dlg.querySelector('#ecOpenEditBtn')?.addEventListener('click', () => { dlg.close(); editUser(userId); });
      dlg.querySelectorAll('[data-ec-tab]').forEach(b => {
        b.onclick = () => { state.tab = b.dataset.ecTab; loadTabData(); };
      });
      dlg.querySelectorAll('[data-jump-task]').forEach(b => {
        b.onclick = () => { dlg.close(); go(`task/${b.dataset.jumpTask}`); };
      });
      dlg.querySelectorAll('[data-open-req]').forEach(b => {
        b.onclick = () => { dlg.close(); go(`support/${b.dataset.openReq}`); };
      });
      dlg.querySelectorAll('[data-int-test],[data-int-reconn]').forEach(b => {
        b.onclick = async () => {
          const prov = b.dataset.intTest || b.dataset.intReconn;
          const act = b.dataset.intTest ? 'test' : 'reconnect';
          state.busy = true;
          paint();
          try {
            const res = await api('POST', `/api/employees/${userId}/integrations/${prov}/${act}`);
            state.integrations = res.snapshot || state.integrations;
            state.overview = await api('GET', `/api/employees/${userId}/overview`).catch(() => state.overview);
            toast(res.ok ? 'Подключение проверено: работает' : (res.lastError || 'Обнаружена ошибка подключения'), !res.ok);
          } catch (err) { toast(err.message, true); }
          finally { state.busy = false; paint(); }
        };
      });
      bindIncidentActions(dlg, () => loadTabData(), state.incidents);
      if (state.tab === 'mail' && isSA) {
        const mailMount = dlg.querySelector('#ecMailTabMount');
        if (mailMount && window.SmartTechWebmail?.renderEmployeeCardMailTab) {
          window.SmartTechWebmail.renderEmployeeCardMailTab(mailMount, u, {
            api,
            S,
            toast,
            esc,
            tr,
            fmtDateTime: ctx().fmtDateTime,
            isAdmin: () => isAdminUser,
            isSuperAdmin: () => isSA,
            canActorManageSecurity: ctx().canManageTargetSecurity,
            go: ctx().go,
            onUpdated: () => {
              state.overview = null;
              ctx().refresh?.();
            },
          });
        }
      }
    };

    let tabLoadSeq = 0;
    const loadTabData = async () => {
      const seq = ++tabLoadSeq;
      paint();
      try {
        if (!state.overview) state.overview = await api('GET', `/api/employees/${userId}/overview`);
        if (seq !== tabLoadSeq || !dlg.isConnected) return;
        if ((state.tab === 'integrations') && (isAdminUser || S.me?.id === userId)) {
          state.integrations = await api('GET', `/api/employees/${userId}/integrations`);
        }
        if (seq !== tabLoadSeq || !dlg.isConnected) return;
        if ((state.tab === 'support' || state.tab === 'archive') && (isAdminUser || S.me?.id === userId)) {
          const res = await api('GET', `/api/support/requests?employeeId=${userId}&pageSize=50`);
          if (seq !== tabLoadSeq || !dlg.isConnected) return;
          state.supportItems = res?.items || [];
        }
        if (state.tab === 'incidents' && (isAdminUser || S.me?.id === userId)) {
          const res = await api('GET', `/api/employees/${userId}/incidents`);
          if (seq !== tabLoadSeq || !dlg.isConnected) return;
          state.incidents = res?.incidents || [];
        }
      } catch (err) {
        if (seq === tabLoadSeq && dlg.isConnected) toast(err.message, true);
      }
      if (seq === tabLoadSeq && dlg.isConnected) paint();
    };

    if (!dlg.open) dlg.showModal();
    await loadTabData();
  }

  /* ==================== Departments Directory Modal ==================== */
  function openDepartmentsDirectoryModal({ onUpdated } = {}) {
    const { api, S, dlg, dlgForm, toast } = ctx();
    let list = Array.isArray(S.departments) ? [...S.departments] : [];
    const usersList = (S.users || []).filter(u => u.active);

    const headSelectHtml = curHead => `
      <select class="dept-edit-head" aria-label="${esc(tr('Директор / руководитель отдела'))}">
        <option value="">${esc(tr('Не назначен'))}</option>
        ${usersList.map(u => `<option value="${u.id}" ${Number(curHead || 0) === Number(u.id) ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}
      </select>`;

    const draw = () => {
      dlgForm.innerHTML = `
        <h2>${esc(tr('Справочник отделов'))}</h2>
        <p class="sub">${esc(tr('Настройка отделов и руководителей подразделений.'))}</p>
        <div class="inline-pos-box mt-8">
          <input id="newDeptNameInp" placeholder="${esc(tr('Название отдела'))}" maxlength="120">
          <select id="newDeptHeadSel" aria-label="${esc(tr('Руководитель отдела'))}">
            <option value="">${esc(tr('Руководитель отдела (необязательно)'))}</option>
            ${usersList.map(u => `<option value="${u.id}">${esc(u.name)}</option>`).join('')}
          </select>
          <button type="button" class="btn sm primary" id="btnAddDeptRow">+ ${esc(tr('Создать'))}</button>
        </div>
        <div id="deptDirList" class="mt-12">
          ${list.length ? list.map(d => `
            <div class="pos-row-grid" data-dept-id="${d.id}">
              <div>
                <input type="text" class="dept-edit-name" value="${esc(d.name)}" maxlength="120" ${d.active ? '' : 'disabled'}>
                <div class="sub mt-4">${d.active ? `<span class="badge b-ok">${esc(tr('Активен'))}</span>` : `<span class="badge b-mute">${esc(tr('Деактивирован'))}</span>`} · ${Number(d.userCount || 0)}</div>
              </div>
              <div>${headSelectHtml(d.headUserId)}</div>
              <div class="row-actions">
                ${d.active
                  ? `<button type="button" class="btn sm" data-dept-save="${d.id}">${esc(tr('Сохранить'))}</button>
                     <button type="button" class="btn sm danger" data-dept-toggle="${d.id}" data-active="0">${esc(tr('Деактивировать'))}</button>`
                  : `<button type="button" class="btn sm" data-dept-toggle="${d.id}" data-active="1">${esc(tr('Активировать'))}</button>`}
              </div>
            </div>`).join('') : `<div class="empty small">${esc(tr('Список отделов пуст'))}</div>`}
        </div>
        <div class="form-error" id="deptDirErr"></div>
        <div class="actions"><button type="button" class="btn" id="deptDirClose">${esc(tr('Закрыть'))}</button></div>`;

      document.getElementById('deptDirClose').onclick = () => dlg.close();
      document.getElementById('btnAddDeptRow').onclick = async () => {
        const name = document.getElementById('newDeptNameInp').value.trim();
        const headVal = document.getElementById('newDeptHeadSel').value;
        if (!name) { document.getElementById('deptDirErr').textContent = tr('Введите название отдела'); return; }
        try {
          const res = await api('POST', '/api/departments', { name, headUserId: headVal ? Number(headVal) : null });
          const allRes = await api('GET', '/api/departments?includeInactive=1');
          list = allRes.departments || [];
          S.departments = list;
          toast('Отдел создан');
          onUpdated?.(res.department, list);
          draw();
        } catch (err) { document.getElementById('deptDirErr').textContent = tr(err.message); }
      };
      dlgForm.querySelectorAll('[data-dept-save]').forEach(btn => btn.onclick = async () => {
        const id = Number(btn.dataset.deptSave);
        const row = btn.closest('[data-dept-id]');
        const name = row.querySelector('.dept-edit-name')?.value?.trim() || '';
        const headVal = row.querySelector('.dept-edit-head')?.value || '';
        if (!name) { document.getElementById('deptDirErr').textContent = tr('Введите название отдела'); return; }
        try {
          const res = await api('PUT', `/api/departments/${id}`, { name, headUserId: headVal ? Number(headVal) : null });
          const allRes = await api('GET', '/api/departments?includeInactive=1');
          list = allRes.departments || [];
          S.departments = list;
          toast('Отдел обновлён');
          onUpdated?.(res.department, list);
          draw();
        } catch (err) { document.getElementById('deptDirErr').textContent = tr(err.message); }
      });
      dlgForm.querySelectorAll('[data-dept-toggle]').forEach(btn => btn.onclick = async () => {
        const id = Number(btn.dataset.deptToggle);
        const nextActive = btn.dataset.active === '1';
        try {
          if (nextActive) await api('PUT', `/api/departments/${id}`, { active: 1 });
          else await api('DELETE', `/api/departments/${id}`);
          const allRes = await api('GET', '/api/departments?includeInactive=1');
          list = allRes.departments || [];
          S.departments = list;
          toast(nextActive ? 'Отдел обновлён' : 'Отдел деактивирован');
          onUpdated?.(null, list);
          draw();
        } catch (err) { document.getElementById('deptDirErr').textContent = tr(err.message); }
      });
    };

    draw();
    if (!dlg.open) dlg.showModal();
    api('GET', '/api/departments?includeInactive=1').then(res => {
      list = res.departments || [];
      S.departments = list;
      draw();
    }).catch(() => {});
  }

  /* ==================== Shared Cards / Incident Row Renderers ==================== */
  function renderRequestCardHtml(r) {
    const catLbl = tr(LABEL_MAPS.category[r.category] || r.category);
    const prioLbl = tr(LABEL_MAPS.priority[r.priority] || r.priority);
    const stLbl = tr(LABEL_MAPS.reqStatus[r.status] || r.status);
    return `<button type="button" class="sup-req-card ${r.unreadByAdmin || r.unreadByEmployee ? 'is-unread' : ''}" data-open-req="${r.id}">
      <div class="sup-req-head">
        <div>
          <span class="sub"><b>${esc(r.requestCode)}</b> · ${esc(r.employeeName || '')}</span>
          <h4>${esc(r.subject)}</h4>
        </div>
        <div class="sup-req-badges">
          <span class="badge ${statusBadgeClass('priority', r.priority)}">${esc(prioLbl)}</span>
          <span class="badge ${statusBadgeClass('reqStatus', r.status)}">${esc(stLbl)}</span>
        </div>
      </div>
      <div class="sup-req-meta">
        <span>${esc(catLbl)}</span>
        <span>${esc(ctx().fmtDateTime(r.createdAt))}</span>
        ${r.attachmentCount ? `<span>📎 ${Number(r.attachmentCount)}</span>` : ''}
      </div>
      ${progressBarHtml(r.progress)}
    </button>`;
  }

  function renderIncidentRowHtml(inc, { canEdit = false } = {}) {
    const compLbl = tr(LABEL_MAPS.incComp[inc.component] || inc.component);
    const catLbl = inc.category ? tr(LABEL_MAPS.incCat[inc.category] || inc.category) : '';
    return `<div class="card inc-card" data-inc-id="${inc.id}">
      <div class="sup-req-head">
        <div>
          <span class="sub"><b>${esc(inc.incidentCode)}</b> · <span class="badge ${inc.employeeId ? 'b-mute' : 'b-warn'}">${esc(tr(inc.employeeId ? 'Сотрудник' : 'Системный'))}</span> · ${esc(compLbl)}${catLbl ? ` · ${esc(catLbl)}` : ''} · ${esc(inc.employeeName || tr('Система'))}</span>
          <div class="mt-4">${esc(inc.sanitizedMessage)}</div>
        </div>
        <div class="sup-req-badges">
          <span class="badge ${statusBadgeClass('severity', inc.severity)}">${esc(tr(LABEL_MAPS.priority[inc.severity] || inc.severity))}</span>
          <span class="badge ${statusBadgeClass('incStatus', inc.status)}">${esc(tr(LABEL_MAPS.incStatus[inc.status] || inc.status))}</span>
          <span class="badge b-mute">×${Number(inc.occurrences || 1)}</span>
        </div>
      </div>
      <div class="sub mt-4">
        ${inc.errorCode ? `<code>${esc(inc.errorCode)}</code> · ` : ''}
        ${inc.correlationId ? `<span>Correlation: <code>${esc(inc.correlationId)}</code> · </span>` : ''}
        <span>${esc(tr('Первое событие'))}: ${esc(ctx().fmtDateTime(inc.firstSeenAt))}</span> ·
        <span>${esc(tr('Последнее событие'))}: ${esc(ctx().fmtDateTime(inc.lastSeenAt))}</span>
      </div>
      ${inc.resolutionNotes ? `<div class="alert-banner alert-ok mt-8"><b>${esc(tr('Решение'))}:</b> ${esc(inc.resolutionNotes)}</div>` : ''}
      ${inc.investigationNotes ? `<div class="sub mt-4"><b>${esc(tr('Заметки расследования'))}:</b> ${esc(inc.investigationNotes)}</div>` : ''}
      ${(canEdit || inc.linkedRequestId) ? `<div class="hdr-actions mt-8">
        ${canEdit ? `<button type="button" class="btn sm" data-inc-edit="${inc.id}">${esc(tr('Расследование и статус'))}</button>` : ''}
        ${canEdit ? (!inc.convertedTaskId ? `<button type="button" class="btn sm" data-inc-task="${inc.id}">${esc(tr('Создать задачу'))}</button>` : `<span class="badge b-ok">${esc(tr('Задача'))} #${inc.convertedTaskId}</span>`) : ''}
        ${inc.linkedRequestId ? `<button type="button" class="btn sm" data-open-req="${inc.linkedRequestId}">${esc(tr('Обращение'))} #${inc.linkedRequestId}</button>` : ''}
      </div>` : ''}
    </div>`;
  }

  function bindIncidentActions(rootEl, onUpdated, incidentsList = []) {
    const { api, dlg, dlgForm, toast } = ctx();
    rootEl.querySelectorAll('[data-inc-edit]').forEach(btn => {
      btn.onclick = () => {
        const incId = Number(btn.dataset.incEdit);
        const inc = (incidentsList || []).find(x => Number(x.id) === incId) || null;
        const curStatus = inc?.status || 'new';
        const curSev = inc?.severity || 'medium';
        const curReqId = inc?.linkedRequestId ? String(inc.linkedRequestId) : '';
        dlgForm.innerHTML = `
          <h2>${esc(tr('Управление инцидентом'))} #${incId}</h2>
          <label>${esc(tr('Статус'))}
            <select id="incEditStatus">${INC_STATUS_DEFS.map(([v, l]) => `<option value="${v}" ${v === curStatus ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}</select>
          </label>
          <label>${esc(tr('Критичность'))}
            <select id="incEditSev">${PRIORITY_DEFS.map(([v, l]) => `<option value="${v}" ${v === curSev ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}</select>
          </label>
          <label>${esc(tr('Связанное обращение в поддержку'))}
            <select id="incEditReqId">
              <option value="">${esc(tr('Не связано'))}</option>
              ${curReqId ? `<option value="${esc(curReqId)}" selected>#${esc(curReqId)}</option>` : ''}
            </select>
          </label>
          <label>${esc(tr('Заметки расследования (только Super Admin)'))}
            <textarea id="incEditNotes" rows="3" maxlength="4000">${esc(inc?.investigationNotes || '')}</textarea>
          </label>
          <label>${esc(tr('Описание решения'))}
            <textarea id="incEditRes" rows="3" maxlength="4000">${esc(inc?.resolutionNotes || '')}</textarea>
          </label>
          <div class="form-error" id="incEditErr"></div>
          <div class="actions">
            <button type="button" class="btn" id="incEditCancel">${esc(tr('Отмена'))}</button>
            <button type="submit" class="btn primary">${esc(tr('Сохранить'))}</button>
          </div>`;
        dlg.showModal();
        const reqSel = document.getElementById('incEditReqId');
        const reqQuery = inc?.employeeId ? `employeeId=${inc.employeeId}&pageSize=50` : 'pageSize=50';
        api('GET', `/api/support/requests?${reqQuery}`).then(res => {
          if (!reqSel || !dlg.open) return;
          const items = res?.items || [];
          const picked = reqSel.value || curReqId;
          const opts = [`<option value="">${esc(tr('Не связано'))}</option>`];
          let matched = false;
          for (const r of items) {
            const rid = String(r.id);
            if (rid === picked) matched = true;
            opts.push(`<option value="${rid}" ${rid === picked ? 'selected' : ''}>${esc(r.requestCode)} — ${esc(r.subject)}</option>`);
          }
          if (picked && !matched) {
            opts.push(`<option value="${esc(picked)}" selected>#${esc(picked)}</option>`);
          }
          reqSel.innerHTML = opts.join('');
        }).catch(() => {});
        document.getElementById('incEditCancel').onclick = () => dlg.close();
        dlgForm.onsubmit = async ev => {
          ev.preventDefault();
          try {
            const reqVal = document.getElementById('incEditReqId').value;
            await api('PATCH', `/api/incidents/${incId}`, {
              status: document.getElementById('incEditStatus').value,
              severity: document.getElementById('incEditSev').value,
              linkedRequestId: reqVal ? Number(reqVal) : null,
              investigationNotes: document.getElementById('incEditNotes').value,
              resolutionNotes: document.getElementById('incEditRes').value,
            });
            dlg.close();
            toast('Инцидент обновлён');
            onUpdated?.();
          } catch (err) { document.getElementById('incEditErr').textContent = tr(err.message); }
        };
      };
    });

    rootEl.querySelectorAll('[data-inc-task]').forEach(btn => {
      btn.onclick = async () => {
        const incId = Number(btn.dataset.incTask);
        try {
          const res = await api('POST', `/api/incidents/${incId}/create-task`, {});
          toast(`${tr('Задача создана')} #${res.taskId}`);
          onUpdated?.();
        } catch (err) { toast(err.message, true); }
      };
    });
  }

  /* ==================== Upload encrypted support attachment ==================== */
  async function uploadSupportFiles(filesList) {
    const uploaded = [];
    const csrf = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || '';
    for (const file of filesList) {
      const headers = {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name),
      };
      if (csrf) headers['X-CSRF-Token'] = decodeURIComponent(csrf);
      const res = await fetch('/api/v1/support/attachments/upload', {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      uploaded.push(data);
    }
    return uploaded;
  }

  /* ==================== Support Workspace (#support / #support/<id>) ==================== */
  const supState = {
    tab: 'active', // active | create | archive | incidents | all
    q: '',
    employeeId: '',
    department: '',
    category: '',
    priority: '',
    status: '',
    resolvedBy: '',
    createdFrom: '',
    createdTo: '',
    resolvedFrom: '',
    resolvedTo: '',
    page: 1,
    selectedId: null,
  };

  async function renderSupportWorkspace({ requestIdParam = null, isCurrentFn }) {
    const { api, S, setHeader, avatarHtml, fmtDateTime, toast, go } = ctx();
    const isSA = S.me?.access === 'super_admin';
    const isAdminUser = isSA || S.me?.access === 'admin';
    const isCurrent = isCurrentFn || (() => true);
    if (requestIdParam) supState.selectedId = Number(requestIdParam);
    if (isAdminUser && supState.tab === 'active' && !requestIdParam) supState.tab = 'all';

    setHeader(isAdminUser ? 'Поддержка сотрудников и архив' : 'Мои обращения');

    const tabs = [
      ...(isAdminUser ? [['all', 'Все обращения']] : []),
      ['active', 'Активные обращения'],
      ['create', '+ Новое обращение'],
      ['archive', 'Архив обращений'],
      ['incidents', 'Технические проблемы'],
    ];

    document.getElementById('view').innerHTML = `<div class="sup-shell">
      <div class="filters tabs" id="supTabs">
        ${tabs.map(([k, l]) => `<button type="button" class="btn sm ${supState.tab === k ? 'primary' : ''}" data-sup-tab="${k}">${esc(tr(l))}</button>`).join('')}
      </div>
      <div id="supMainArea"><div class="panel empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></div>
    </div>`;

    document.querySelectorAll('#supTabs [data-sup-tab]').forEach(btn => {
      btn.onclick = () => {
        supState.tab = btn.dataset.supTab;
        supState.selectedId = null;
        supState.page = 1;
        renderSupportWorkspace({ isCurrentFn });
      };
    });

    const area = document.getElementById('supMainArea');
    if (supState.selectedId) {
      await renderRequestDetailView(area, supState.selectedId, { isCurrent });
      return;
    }

    if (supState.tab === 'create') {
      const pendingFiles = [];
      area.innerHTML = `<section class="panel sup-create-panel">
        <h2>${esc(tr('Создать обращение в поддержку Super Admin'))}</h2>
        <form id="supCreateForm" class="sup-form">
          <div class="grid2">
            <label>${esc(tr('Тема'))}<input name="subject" required maxlength="200" placeholder="${esc(tr('Кратко опишите проблему или предложение'))}"></label>
            <label>${esc(tr('Категория'))}
              <select name="category">${CATEGORY_DEFS.map(([v, l]) => `<option value="${v}">${esc(tr(l))}</option>`).join('')}</select>
            </label>
            <label>${esc(tr('Приоритет'))}
              <select name="priority">${PRIORITY_DEFS.map(([v, l]) => `<option value="${v}" ${v === 'medium' ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}</select>
            </label>
          </div>
          <label>${esc(tr('Описание'))}
            <textarea name="description" rows="5" required maxlength="8000" placeholder="${esc(tr('Опишите ситуацию, шаги и ожидаемый результат'))}"></textarea>
          </label>
          <div class="sec-block">
            <div class="field-label">${esc(tr('Скриншоты и файлы'))}</div>
            <input type="file" id="supCreateFiles" multiple>
            <div id="supCreateAttList" class="sub mt-4"></div>
          </div>
          <div class="actions">
            <button type="submit" class="btn primary" id="supCreateSubmit">${esc(tr('Отправить обращение'))}</button>
          </div>
        </form>
      </section>`;

      const filesInp = document.getElementById('supCreateFiles');
      const attOut = document.getElementById('supCreateAttList');
      filesInp.onchange = async () => {
        const picked = [...(filesInp.files || [])];
        filesInp.value = '';
        if (!picked.length) return;
        try {
          attOut.textContent = tr('Загрузка вложений…');
          const res = await uploadSupportFiles(picked);
          res.forEach(f => pendingFiles.push(f));
          attOut.textContent = pendingFiles.map(f => f.originalName || `#${f.id}`).join(', ');
        } catch (err) {
          attOut.textContent = tr(err.message);
          toast(err.message, true);
        }
      };

      document.getElementById('supCreateForm').onsubmit = async ev => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const submitBtn = document.getElementById('supCreateSubmit');
        submitBtn.disabled = true;
        try {
          const res = await api('POST', '/api/support/requests', {
            subject: String(fd.get('subject') || '').trim(),
            category: String(fd.get('category') || 'other'),
            priority: String(fd.get('priority') || 'medium'),
            description: String(fd.get('description') || '').trim(),
            fileIds: pendingFiles.map(f => Number(f.id)).filter(Boolean),
          });
          toast('Обращение отправлено Super Admin');
          supState.tab = 'active';
          supState.selectedId = res.request?.id || null;
          await renderSupportWorkspace({ isCurrentFn });
        } catch (err) { toast(err.message, true); submitBtn.disabled = false; }
      };
      return;
    }

    if (supState.tab === 'incidents') {
      try {
        const res = await api('GET', `/api/employees/${S.me.id}/incidents`);
        if (!isCurrent()) return;
        const rows = res.incidents || [];
        area.innerHTML = rows.length
          ? `<div class="inc-list">${rows.map(i => renderIncidentRowHtml(i, { canEdit: isSA })).join('')}</div>`
          : `<div class="panel empty">${esc(tr('Технических проблем не зафиксировано'))}</div>`;
        bindIncidentActions(area, () => renderSupportWorkspace({ isCurrentFn }), rows);
        area.querySelectorAll('[data-open-req]').forEach(b => {
          b.onclick = () => {
            supState.selectedId = Number(b.dataset.openReq);
            go(`support/${b.dataset.openReq}`);
          };
        });
      } catch (err) { area.innerHTML = `<div class="panel empty">${esc(err.message)}</div>`; }
      return;
    }

    const filterHtml = `<div class="filters sup-filters">
      <input type="search" id="supQ" placeholder="${esc(tr('Поиск по коду, теме, сотруднику…'))}" value="${esc(supState.q)}">
      ${isAdminUser ? `<select id="supEmpSel"><option value="">${esc(tr('Все сотрудники'))}</option>${(S.users || []).map(u => `<option value="${u.id}" ${String(supState.employeeId) === String(u.id) ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select>
      <select id="supDeptSel"><option value="">${esc(tr('Все отделы'))}</option>${[...new Set((S.users || []).map(u => u.department).filter(Boolean))].sort().map(d => `<option value="${esc(d.toLowerCase())}" ${supState.department === d.toLowerCase() ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select>` : ''}
      <select id="supCatSel"><option value="">${esc(tr('Все категории'))}</option>${CATEGORY_DEFS.map(([v, l]) => `<option value="${v}" ${supState.category === v ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}</select>
      <select id="supPrioSel"><option value="">${esc(tr('Все приоритеты'))}</option>${PRIORITY_DEFS.map(([v, l]) => `<option value="${v}" ${supState.priority === v ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}</select>
      <select id="supStatusSel"><option value="">${esc(tr('Все статусы'))}</option>${REQ_STATUS_DEFS.map(([v, l]) => `<option value="${v}" ${supState.status === v ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}</select>
      ${isAdminUser && supState.tab === 'archive' ? `<select id="supResBySel"><option value="">${esc(tr('Любой ответственный'))}</option>${(S.users || []).filter(u => u.access === 'super_admin').map(u => `<option value="${u.id}" ${String(supState.resolvedBy) === String(u.id) ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select>` : ''}
      <input type="date" id="supDateFrom" value="${esc(supState.createdFrom)}" title="${esc(tr('Дата создания от'))}">
      <input type="date" id="supDateTo" value="${esc(supState.createdTo)}" title="${esc(tr('Дата создания до'))}">
    </div>`;

    const params = new URLSearchParams({
      scope: supState.tab === 'archive' ? 'archive' : (supState.tab === 'active' ? 'active' : 'all'),
      page: String(supState.page),
      pageSize: '25',
    });
    if (supState.q) params.set('q', supState.q);
    if (supState.employeeId) params.set('employeeId', supState.employeeId);
    if (supState.department) params.set('department', supState.department);
    if (supState.category) params.set('category', supState.category);
    if (supState.priority) params.set('priority', supState.priority);
    if (supState.status) params.set('status', supState.status);
    if (supState.resolvedBy) params.set('resolvedBy', supState.resolvedBy);
    if (supState.createdFrom) params.set('createdFrom', supState.createdFrom);
    if (supState.createdTo) params.set('createdTo', supState.createdTo);

    try {
      const res = await api('GET', `/api/support/requests?${params.toString()}`);
      if (!isCurrent()) return;
      const items = res.items || [];
      const banner = S.me?.access === 'admin'
        ? `<div class="alert-banner alert-warn mb-8">${esc(tr('Режим только чтения: просматривать можно, изменять и отвечать может только Super Admin.'))}</div>`
        : '';
      const counters = `<div class="sup-counter-bar mb-8">
        <span class="badge b-warn">${esc(tr('Непрочитанных'))}: <b>${Number(res.unreadCount || 0)}</b></span>
        <span class="badge b-mute">${esc(tr('Нерешённых'))}: <b>${Number(res.unresolvedCount || 0)}</b></span>
        <span class="sub">${esc(tr('Всего найдено'))}: ${Number(res.total || 0)}</span>
      </div>`;

      area.innerHTML = `${banner}${counters}${filterHtml}
        ${items.length ? `<div class="sup-list">${items.map(r => renderRequestCardHtml(r)).join('')}</div>` : `<div class="panel empty">${esc(tr('Обращения не найдены'))}</div>`}
        <div class="emp-pagination mt-8">
          <span></span>
          <div class="hdr-actions">
            <button type="button" class="btn sm" id="supPrev" ${res.page <= 1 ? 'disabled' : ''}>← ${esc(tr('Назад'))}</button>
            <span class="sub">${res.page} / ${res.totalPages}</span>
            <button type="button" class="btn sm" id="supNext" ${res.page >= res.totalPages ? 'disabled' : ''}>${esc(tr('Вперёд'))} →</button>
          </div>
        </div>`;

      area.querySelectorAll('[data-open-req]').forEach(card => {
        card.onclick = () => {
          supState.selectedId = Number(card.dataset.openReq);
          renderSupportWorkspace({ isCurrentFn });
        };
      });

      const reload = () => { supState.page = 1; renderSupportWorkspace({ isCurrentFn }); };
      document.getElementById('supQ').onchange = e => { supState.q = e.target.value.trim(); reload(); };
      document.getElementById('supEmpSel')?.addEventListener('change', e => { supState.employeeId = e.target.value; reload(); });
      document.getElementById('supDeptSel')?.addEventListener('change', e => { supState.department = e.target.value; reload(); });
      document.getElementById('supCatSel').onchange = e => { supState.category = e.target.value; reload(); };
      document.getElementById('supPrioSel').onchange = e => { supState.priority = e.target.value; reload(); };
      document.getElementById('supStatusSel').onchange = e => { supState.status = e.target.value; reload(); };
      document.getElementById('supResBySel')?.addEventListener('change', e => { supState.resolvedBy = e.target.value; reload(); });
      document.getElementById('supDateFrom').onchange = e => { supState.createdFrom = e.target.value; reload(); };
      document.getElementById('supDateTo').onchange = e => { supState.createdTo = e.target.value; reload(); };
      document.getElementById('supPrev').onclick = () => { supState.page = Math.max(1, supState.page - 1); renderSupportWorkspace({ isCurrentFn }); };
      document.getElementById('supNext').onclick = () => { supState.page += 1; renderSupportWorkspace({ isCurrentFn }); };
    } catch (err) {
      if (isCurrent()) area.innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
    }
  }

  async function renderRequestDetailView(container, reqId, { isCurrent }) {
    const { api, S, avatarHtml, flagHtml, fmtDateTime, toast, go } = ctx();
    try {
      const data = await api('GET', `/api/support/requests/${reqId}`);
      if (!isCurrent()) return;
      const r = data.request;
      const caps = data.roleCapabilities || {};
      const msgs = data.messages || [];
      const atts = data.attachments || [];
      const isDone = ['resolved', 'archived'].includes(r.status);

      container.innerHTML = `<section class="panel sup-detail">
        <div class="sup-detail-top">
          <button type="button" class="btn sm" id="supBackBtn">← ${esc(tr('Назад к списку'))}</button>
          <div class="sup-req-badges">
            <span class="badge b-mute">${esc(r.requestCode)}</span>
            <span class="badge ${statusBadgeClass('priority', r.priority)}">${esc(tr(LABEL_MAPS.priority[r.priority] || r.priority))}</span>
            <span class="badge ${statusBadgeClass('reqStatus', r.status)}">${esc(tr(LABEL_MAPS.reqStatus[r.status] || r.status))}</span>
          </div>
        </div>
        <div class="user-preview-head mt-12">
          ${avatarHtml({ id: r.employeeId, name: r.employeeName, avatarVersion: r.employeeAvatarVersion, gender: r.employeeGender })}
          <div class="user-preview-meta">
            <b>${esc(r.employeeName)} ${flagHtml({ nationality: r.employeeNationality }, { size: 14 })}</b>
            <span class="sub">${esc(r.employeeTitle || '')}${r.employeeDepartment ? ` · ${esc(r.employeeDepartment)}` : ''} · ${esc(fmtDateTime(r.createdAt))}</span>
          </div>
        </div>
        <h2 class="mt-12">${esc(r.subject)}</h2>
        <p class="sub">${esc(tr(LABEL_MAPS.category[r.category] || r.category))}</p>
        <div class="mt-8">${progressBarHtml(r.progress)}</div>
        <div class="sup-desc-box mt-12">${esc(r.description)}</div>

        ${isDone && r.resolutionDescription ? `<div class="alert-banner alert-ok mt-12">
          <b>${esc(tr('Решение'))} (100%):</b> ${esc(r.resolutionDescription)}
          <div class="sub mt-4">${esc(tr('Ответственный'))}: ${esc(r.resolvedByName || 'Super Admin')} · ${esc(fmtDateTime(r.resolvedAt))}</div>
        </div>` : ''}

        ${data.convertedTask ? `<div class="alert-banner alert-ok mt-8">${esc(tr('Создана задача'))}: <button type="button" class="link" id="supJumpTaskBtn">#${data.convertedTask.id} ${esc(data.convertedTask.title)}</button></div>` : ''}

        ${atts.length ? `<div class="sec-block">
          <h3>${esc(tr('Скриншоты и файлы'))}</h3>
          <div class="sup-att-list">${atts.map(a => `<div class="sup-att-item">
            <span>📎 ${esc(a.originalName)} (${Math.max(1, Math.round(a.sizeBytes / 1024))} ${esc(tr('КБ'))})</span>
            <div class="hdr-actions">
              <button type="button" class="btn sm" data-sup-prev="${a.fileId}" data-name="${esc(a.originalName)}" data-mime="${esc(a.mimeType)}">${esc(tr('Просмотр'))}</button>
              <a class="btn sm" href="${esc(/^\/api\/v1\/(?:support\/attachments|files)\/\d+\/download/.test(String(a.downloadUrl || '').trim()) ? String(a.downloadUrl).trim() : '#')}" download="${esc(a.originalName)}">${esc(tr('Скачать'))}</a>
            </div>
          </div>`).join('')}</div>
        </div>` : ''}

        ${caps.canManage ? `<div class="sec-block sup-manage-box">
          <h3>${esc(tr('Управление обращением (Super Admin)'))}</h3>
          <div class="grid2 mt-8">
            <label>${esc(tr('Статус'))}
              <select id="supMgrStatus">${REQ_STATUS_DEFS.map(([v, l]) => `<option value="${v}" ${r.status === v ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}</select>
            </label>
            <label>${esc(tr('Приоритет'))}
              <select id="supMgrPrio">${PRIORITY_DEFS.map(([v, l]) => `<option value="${v}" ${r.priority === v ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}</select>
            </label>
            <label>${esc(tr('Прогресс выполнения (%)'))}
              <input type="number" id="supMgrProg" min="0" max="100" step="5" value="${Number(r.progress || 0)}">
            </label>
          </div>
          <label class="mt-8">${esc(tr('Описание выполненного решения (обязательно при 100%)'))}
            <textarea id="supMgrResolution" rows="3" maxlength="4000">${esc(r.resolutionDescription || '')}</textarea>
          </label>
          <div class="hdr-actions mt-8">
            <button type="button" class="btn primary" id="supMgrSaveBtn">${esc(tr('Сохранить изменения'))}</button>
            ${isDone ? `<button type="button" class="btn" id="supMgrReopenBtn">${esc(tr('Открыть повторно'))}</button>` : ''}
            ${!r.convertedTaskId ? `<button type="button" class="btn" id="supMgrConvertBtn">${esc(tr('Преобразовать в задачу'))}</button>` : ''}
          </div>
        </div>` : ''}

        <div class="sec-block">
          <h3>${esc(tr('История переписки и действий'))}</h3>
          <div class="sup-thread">
            ${msgs.map(m => `<div class="comment ${m.messageType === 'internal_note' ? 'is-internal' : (m.messageType === 'status_change' ? 'is-system' : '')}">
              <div class="h">
                <b>${esc(m.authorName || tr('Система'))}</b>
                ${m.messageType === 'internal_note' ? `<span class="badge b-warn">${esc(tr('Внутренняя заметка'))}</span>` : ''}
                <span class="sub">${esc(fmtDateTime(m.createdAt))}</span>
              </div>
              <div class="mt-4">${esc(m.body)}</div>
            </div>`).join('') || `<div class="sub">${esc(tr('Сообщений пока нет'))}</div>`}
          </div>
        </div>

        ${caps.canReply ? `<form id="supReplyForm" class="sec-block">
          <h3>${esc(tr('Ответить по обращению'))}</h3>
          <textarea id="supReplyBody" rows="3" maxlength="6000" placeholder="${esc(tr('Напишите ответ или уточнение…'))}"></textarea>
          <div class="hdr-actions mt-8">
            ${caps.canManage ? `<select id="supReplyType" aria-label="${esc(tr('Тип сообщения'))}">
              <option value="reply">${esc(tr('Ответ сотруднику'))}</option>
              <option value="internal_note">${esc(tr('Внутренняя заметка расследования'))}</option>
            </select>` : ''}
            <input type="file" id="supReplyFiles" multiple>
            <button type="submit" class="btn primary">${esc(tr('Отправить'))}</button>
          </div>
          <div id="supReplyAttOut" class="sub mt-4"></div>
        </form>` : ''}
      </section>`;

      document.getElementById('supBackBtn').onclick = () => { supState.selectedId = null; renderSupportWorkspace({ isCurrentFn: () => isCurrent() }); };
      document.getElementById('supJumpTaskBtn')?.addEventListener('click', () => go(`task/${r.convertedTaskId}`));
      container.querySelectorAll('[data-sup-prev]').forEach(btn => {
        btn.onclick = () => window.SmartTechFilePreview?.open({
          name: btn.dataset.name,
          mimeType: btn.dataset.mime,
          url: `/api/v1/support/attachments/${btn.dataset.supPrev}/download`,
          download: `/api/v1/support/attachments/${btn.dataset.supPrev}/download`,
        });
      });

      if (caps.canManage) {
        document.getElementById('supMgrSaveBtn').onclick = async () => {
          try {
            await api('PUT', `/api/support/requests/${r.id}`, {
              status: document.getElementById('supMgrStatus').value,
              priority: document.getElementById('supMgrPrio').value,
              progress: Number(document.getElementById('supMgrProg').value || 0),
              resolutionDescription: document.getElementById('supMgrResolution').value.trim(),
            });
            toast('Обращение обновлено');
            await renderRequestDetailView(container, r.id, { isCurrent });
          } catch (err) { toast(err.message, true); }
        };
        document.getElementById('supMgrReopenBtn')?.addEventListener('click', async () => {
          try {
            await api('PUT', `/api/support/requests/${r.id}`, { reopen: true });
            toast('Обращение открыто повторно');
            await renderRequestDetailView(container, r.id, { isCurrent });
          } catch (err) { toast(err.message, true); }
        });
        document.getElementById('supMgrConvertBtn')?.addEventListener('click', async () => {
          try {
            const conv = await api('POST', `/api/support/requests/${r.id}/convert-to-task`, {});
            toast(`${tr('Задача создана')} #${conv.taskId}`);
            await renderRequestDetailView(container, r.id, { isCurrent });
          } catch (err) { toast(err.message, true); }
        });
      }

      if (caps.canReply) {
        const replyFiles = [];
        document.getElementById('supReplyFiles').onchange = async e => {
          const picked = [...(e.target.files || [])];
          e.target.value = '';
          if (!picked.length) return;
          try {
            const res = await uploadSupportFiles(picked);
            res.forEach(f => replyFiles.push(f));
            document.getElementById('supReplyAttOut').textContent = replyFiles.map(f => f.originalName || `#${f.id}`).join(', ');
          } catch (err) { toast(err.message, true); }
        };
        document.getElementById('supReplyForm').onsubmit = async ev => {
          ev.preventDefault();
          const bodyVal = document.getElementById('supReplyBody').value.trim();
          const typeVal = document.getElementById('supReplyType')?.value || 'reply';
          try {
            await api('POST', `/api/support/requests/${r.id}/messages`, {
              body: bodyVal,
              messageType: typeVal,
              fileIds: replyFiles.map(f => Number(f.id)).filter(Boolean),
            });
            toast('Сообщение добавлено');
            await renderRequestDetailView(container, r.id, { isCurrent });
          } catch (err) { toast(err.message, true); }
        };
      }
    } catch (err) {
      container.innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
    }
  }

  /* ==================== Centralized Employee Problems Dashboard (#problems) ==================== */
  const dashFilter = {
    employeeId: '',
    positionId: '',
    department: '',
    integration: '',
    category: '',
    severity: '',
    status: 'active',
    dateFrom: '',
    dateTo: '',
  };

  async function renderProblemsDashboard({ isCurrentFn }) {
    const { api, S, setHeader, toast, go } = ctx();
    const isSA = S.me?.access === 'super_admin';
    const isCurrent = isCurrentFn || (() => true);
    setHeader('Панель проблем сотрудников и интеграций');

    const params = new URLSearchParams();
    Object.entries(dashFilter).forEach(([k, v]) => { if (v) params.set(k, v); });

    try {
      const data = await api('GET', `/api/admin/problems/dashboard?${params.toString()}`);
      if (!isCurrent()) return;
      const st = data.stats || {};
      const ms = data.monitoringSettings || {};

      const kpiCard = (label, val, cls = '', onClickFilter = null) =>
        `<button type="button" class="card prob-kpi ${cls}" ${onClickFilter ? `data-kpi-filter="${esc(JSON.stringify(onClickFilter))}"` : ''}>
          <span class="sub">${esc(tr(label))}</span>
          <strong>${Number(val || 0)}</strong>
        </button>`;

      document.getElementById('view').innerHTML = `
        <div class="prob-kpi-grid">
          ${kpiCard('Всего сотрудников', st.totalEmployees, '')}
          ${kpiCard('Активных аккаунтов', st.activeAccounts, 'is-ok')}
          ${kpiCard('Отключённых аккаунтов', st.inactiveAccounts, '')}
          ${kpiCard('Ожидают активации', st.pendingActivation, 'is-warn')}
          ${kpiCard('Подключены к Nextcloud', st.nextcloudConnected, 'is-ok')}
          ${kpiCard('Проблемы Nextcloud', st.nextcloudProblems, st.nextcloudProblems ? 'is-bad' : '', { integration: 'nextcloud' })}
          ${kpiCard('Подключены к Google Drive', st.googleDriveConnected, 'is-ok')}
          ${kpiCard('Проблемы Google Drive', st.googleDriveProblems, st.googleDriveProblems ? 'is-bad' : '', { integration: 'google_drive' })}
          ${kpiCard('Непрочитанных заявок', st.unreadRequests, st.unreadRequests ? 'is-warn' : '')}
          ${kpiCard('Нерешённых заявок', st.unresolvedRequests, st.unresolvedRequests ? 'is-warn' : '')}
          ${kpiCard('Критичных инцидентов', st.criticalIncidents, st.criticalIncidents ? 'is-bad' : '', { severity: 'critical' })}
          ${kpiCard('Повторяющихся проблем', st.recurringIncidents, st.recurringIncidents ? 'is-warn' : '')}
          ${kpiCard('Решённых и в архиве', st.resolvedArchivedIncidents, 'is-ok', { status: 'resolved' })}
        </div>

        <section class="panel mt-12">
          <div class="filters">
            <select id="pdEmp"><option value="">${esc(tr('Все сотрудники'))}</option>${(S.users || []).map(u => `<option value="${u.id}" ${String(dashFilter.employeeId) === String(u.id) ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select>
            <select id="pdPos"><option value="">${esc(tr('Все должности'))}</option>${(S.positions || []).map(p => `<option value="${p.id}" ${String(dashFilter.positionId) === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
            <select id="pdDept"><option value="">${esc(tr('Все отделы'))}</option>${[...new Set((S.users || []).map(u => u.department).filter(Boolean))].sort().map(d => `<option value="${esc(d.toLowerCase())}" ${dashFilter.department === d.toLowerCase() ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select>
            <select id="pdInteg">
              <option value="">${esc(tr('Все интеграции'))}</option>
              <option value="nextcloud" ${dashFilter.integration === 'nextcloud' ? 'selected' : ''}>Nextcloud</option>
              <option value="google_drive" ${dashFilter.integration === 'google_drive' ? 'selected' : ''}>Google Drive</option>
            </select>
            <select id="pdCat"><option value="">${esc(tr('Все типы ошибок'))}</option>${INC_CAT_DEFS.map(([v, l]) => `<option value="${v}" ${dashFilter.category === v ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}</select>
            <select id="pdSev"><option value="">${esc(tr('Любая критичность'))}</option>${PRIORITY_DEFS.map(([v, l]) => `<option value="${v}" ${dashFilter.severity === v ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}</select>
            <select id="pdStatus">
              <option value="active" ${dashFilter.status === 'active' ? 'selected' : ''}>${esc(tr('Активные (нерешённые)'))}</option>
              <option value="" ${dashFilter.status === '' ? 'selected' : ''}>${esc(tr('Все статусы (включая решённые)'))}</option>
              ${INC_STATUS_DEFS.map(([v, l]) => `<option value="${v}" ${dashFilter.status === v ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}
            </select>
            <input type="date" id="pdFrom" value="${esc(dashFilter.dateFrom)}">
            <input type="date" id="pdTo" value="${esc(dashFilter.dateTo)}">
            <button type="button" class="btn sm" id="pdResetBtn">${esc(tr('Сбросить'))}</button>
          </div>

          <h2 class="mt-12">${esc(tr('Технические проблемы и инциденты'))}</h2>
          <div class="inc-list mt-8">
            ${(data.incidents || []).map(inc => renderIncidentRowHtml(inc, { canEdit: isSA })).join('') || `<div class="empty">${esc(tr('Инцидентов по выбранным фильтрам нет'))}</div>`}
          </div>
        </section>

        <section class="panel mt-12">
          <h2>${esc(tr('Последние обращения сотрудников'))}</h2>
          <div class="sup-list mt-8">
            ${(data.recentRequests || []).map(r => renderRequestCardHtml(r)).join('') || `<div class="sub">${esc(tr('Обращений нет'))}</div>`}
          </div>
        </section>

        ${isSA ? `<section class="panel mt-12">
          <div class="sup-detail-top">
            <h2>${esc(tr('Мониторинг интеграций и хранение логов'))}</h2>
            <button type="button" class="btn sm primary" id="pdRunMonitorBtn">${esc(tr('Проверить подключения сейчас'))}</button>
          </div>
          <form id="pdMonitorForm" class="grid2 mt-8">
            <label><input type="checkbox" id="pdMonEnabled" ${ms.enabled ? 'checked' : ''}> ${esc(tr('Фоновый мониторинг Nextcloud и Google Drive'))}</label>
            <label><input type="checkbox" id="pdMonNotify" ${ms.notifySuperAdminOnFailure ? 'checked' : ''}> ${esc(tr('Уведомлять Super Admin о сбоях'))}</label>
            <label>${esc(tr('Интервал проверки (сек.)'))}<input type="number" id="pdMonInt" min="60" max="86400" value="${Number(ms.checkIntervalSeconds || 3600)}"></label>
            <label>${esc(tr('Таймаут запроса (мс)'))}<input type="number" id="pdMonTimeout" min="1000" max="30000" value="${Number(ms.requestTimeoutMs || 5000)}"></label>
            <label>${esc(tr('Задержка повтора (сек.)'))}<input type="number" id="pdMonBackoff" min="30" max="86400" value="${Number(ms.retryBackoffSeconds || 120)}"></label>
            <label>${esc(tr('Хранение решённых логов (дней)'))}<input type="number" id="pdMonRet" min="7" max="3650" value="${Number(ms.incidentRetentionDays || 90)}"></label>
            <div class="actions"><button type="submit" class="btn primary">${esc(tr('Сохранить настройки мониторинга'))}</button></div>
          </form>
        </section>` : ''}`;

      const reload = () => renderProblemsDashboard({ isCurrentFn });
      document.getElementById('pdEmp').onchange = e => { dashFilter.employeeId = e.target.value; reload(); };
      document.getElementById('pdPos').onchange = e => { dashFilter.positionId = e.target.value; reload(); };
      document.getElementById('pdDept').onchange = e => { dashFilter.department = e.target.value; reload(); };
      document.getElementById('pdInteg').onchange = e => { dashFilter.integration = e.target.value; reload(); };
      document.getElementById('pdCat').onchange = e => { dashFilter.category = e.target.value; reload(); };
      document.getElementById('pdSev').onchange = e => { dashFilter.severity = e.target.value; reload(); };
      document.getElementById('pdStatus').onchange = e => { dashFilter.status = e.target.value; reload(); };
      document.getElementById('pdFrom').onchange = e => { dashFilter.dateFrom = e.target.value; reload(); };
      document.getElementById('pdTo').onchange = e => { dashFilter.dateTo = e.target.value; reload(); };
      document.getElementById('pdResetBtn').onclick = () => {
        Object.keys(dashFilter).forEach(k => { dashFilter[k] = k === 'status' ? 'active' : ''; });
        reload();
      };
      document.querySelectorAll('[data-kpi-filter]').forEach(btn => {
        btn.onclick = () => {
          try {
            Object.assign(dashFilter, JSON.parse(btn.dataset.kpiFilter));
            reload();
          } catch { /* ignore */ }
        };
      });
      document.querySelectorAll('[data-open-req]').forEach(card => {
        card.onclick = () => go(`support/${card.dataset.openReq}`);
      });
      bindIncidentActions(document.getElementById('view'), reload, data.incidents || []);

      if (isSA) {
        document.getElementById('pdRunMonitorBtn').onclick = async () => {
          try {
            const res = await api('POST', '/api/admin/integrations/monitoring/run', { force: true });
            toast(`${tr('Проверено')}: ${res.stats?.checked || 0}`);
            reload();
          } catch (err) { toast(err.message, true); }
        };
        document.getElementById('pdMonitorForm').onsubmit = async ev => {
          ev.preventDefault();
          try {
            await api('PUT', '/api/admin/integrations/monitoring', {
              enabled: document.getElementById('pdMonEnabled').checked,
              notifySuperAdminOnFailure: document.getElementById('pdMonNotify').checked,
              checkIntervalSeconds: Number(document.getElementById('pdMonInt').value || 3600),
              requestTimeoutMs: Number(document.getElementById('pdMonTimeout').value || 5000),
              retryBackoffSeconds: Number(document.getElementById('pdMonBackoff').value || 120),
              incidentRetentionDays: Number(document.getElementById('pdMonRet').value || 90),
            });
            toast('Настройки мониторинга сохранены');
          } catch (err) { toast(err.message, true); }
        };
      }
    } catch (err) {
      if (isCurrent()) document.getElementById('view').innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
    }
  }

  window.SmartTechDirectory = {
    init(d) { deps = d; },
    renderDirectory,
    openEmployeeCenterModal,
    openDepartmentsDirectoryModal,
    renderSupportWorkspace,
    renderProblemsDashboard,
  };
})();
