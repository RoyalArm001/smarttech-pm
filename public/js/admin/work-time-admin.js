/* Super Admin-Only Platform Working Hours Dashboard (#worktime).
   Reads locally accrued employee_work_time_daily metrics (zero external/Nextcloud requests). */
(() => {
  'use strict';

  let deps = null;
  function ctx() {
    if (!deps) throw new Error('SmartTechWorkTimeAdmin not initialized');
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

  const ROLE_LABELS = {
    super_admin: 'Супер-админ',
    admin: 'Администратор',
    hr: 'HR',
    manager: 'Менеджер',
    employee: 'Сотрудник',
  };

  const PRESENCE_META = {
    online: { label: 'В сети', cls: 'b-ok' },
    away: { label: 'Отошёл', cls: 'b-warn' },
    offline: { label: 'Не в сети', cls: 'b-mute' },
    never_logged_in: { label: 'Не входил', cls: 'b-mute' },
  };

  const uiState = {
    period: 'today',
    dateFrom: '',
    dateTo: '',
    department: 'all',
    role: 'all',
    q: '',
    data: null,
  };

  function fmtDuration(sec) {
    const total = Math.max(0, Math.floor(Number(sec || 0)));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    if (h === 0) return `${m} ${tr('мин')}`;
    return `${h} ${tr('ч')} ${String(m).padStart(2, '0')} ${tr('мин')}`;
  }

  function fmtStamp(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString(window.AppI18n?.locale || undefined, { dateStyle: 'short', timeStyle: 'short' });
  }

  function exportCsv(report) {
    const rows = report?.employees || [];
    const header = ['Name', 'Email', 'Role', 'Department', 'Status', 'Total Hours', 'Active Hours', 'Idle Hours', 'Days Present', 'Sessions', 'First Seen', 'Last Seen'];
    const csvCell = v => {
      const s = String(v ?? '');
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [
      header.join(','),
      ...rows.map(e => [
        e.name, e.email, e.role, e.department, e.presenceStatus,
        e.totalHours, e.activeHours, e.idleHours, e.daysPresent, e.sessionsCount,
        e.firstSeenAt || '', e.lastSeenAt || '',
      ].map(csvCell).join(',')),
    ];
    const blob = new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `smarttech-work-time-${report?.period?.dateFrom || 'today'}-${report?.period?.dateTo || 'today'}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function openEmployeeDetailModal(userId) {
    const { api, dlg, dlgForm, toast } = ctx();
    if (!dlg || !dlgForm) return;
    const qs = new URLSearchParams({ period: uiState.period === 'today' ? '30d' : uiState.period });
    if (uiState.period === 'custom' && uiState.dateFrom && uiState.dateTo) {
      qs.set('dateFrom', uiState.dateFrom);
      qs.set('dateTo', uiState.dateTo);
    }
    let detail;
    try {
      detail = await api('GET', `/api/admin/work-time/${userId}?${qs.toString()}`);
    } catch (err) {
      toast(err?.message || tr('Не удалось загрузить детализацию'), true);
      return;
    }
    const emp = detail.employee || {};
    const daily = detail.daily || [];
    const sessions = detail.sessions || [];
    dlg.classList.add('dlg-wide');
    dlgForm.innerHTML = `
      <h3>${esc(emp.name || emp.email)} — ${esc(tr('Детализация рабочего времени'))}</h3>
      <div class="sub mb-8">${esc(emp.email)} · ${esc(tr(ROLE_LABELS[emp.role] || emp.role))}${emp.department ? ` · ${esc(emp.department)}` : ''}</div>
      <div class="mcp-table-wrap">
        <table>
          <thead>
            <tr>
              <th>${esc(tr('Дата'))}</th>
              <th>${esc(tr('Всего на платформе'))}</th>
              <th>${esc(tr('Активно'))}</th>
              <th>${esc(tr('Неактивно'))}</th>
              <th>${esc(tr('Сессии'))}</th>
              <th>${esc(tr('Первый вход'))}</th>
              <th>${esc(tr('Последняя активность'))}</th>
            </tr>
          </thead>
          <tbody>
            ${daily.length ? daily.map(d => `<tr>
              <td><strong>${esc(d.workDate)}</strong></td>
              <td><strong>${esc(fmtDuration(d.totalSeconds))}</strong></td>
              <td>${esc(fmtDuration(d.activeSeconds))}</td>
              <td class="sub">${esc(fmtDuration(d.idleSeconds))}</td>
              <td>${Number(d.sessionsCount || 0)}</td>
              <td class="sub">${esc(fmtStamp(d.firstSeenAt))}</td>
              <td class="sub">${esc(fmtStamp(d.lastSeenAt))}</td>
            </tr>`).join('') : `<tr><td colspan="7" class="empty">${esc(tr('Нет записей за выбранный период'))}</td></tr>`}
          </tbody>
        </table>
      </div>
      <h4 class="mt-12">${esc(tr('Последние сессии'))} (${sessions.length})</h4>
      <div class="mcp-table-wrap">
        <table>
          <thead>
            <tr>
              <th>${esc(tr('Устройство'))}</th>
              <th>${esc(tr('Старт'))}</th>
              <th>${esc(tr('Окончание'))}</th>
              <th>${esc(tr('Длительность'))}</th>
              <th>${esc(tr('Статус'))}</th>
            </tr>
          </thead>
          <tbody>
            ${sessions.length ? sessions.map(s => `<tr>
              <td>${esc(s.deviceLabel || s.clientType)}</td>
              <td class="sub">${esc(fmtStamp(s.startedAt))}</td>
              <td class="sub">${s.endedAt ? esc(fmtStamp(s.endedAt)) : '—'}</td>
              <td>${esc(fmtDuration(s.durationSeconds))}</td>
              <td>${s.isActive ? badge(tr('Активна'), 'b-ok') : badge(esc(s.endReason || tr('Завершена')), 'b-mute')}</td>
            </tr>`).join('') : `<tr><td colspan="5" class="empty">${esc(tr('Нет данных о сессиях'))}</td></tr>`}
          </tbody>
        </table>
      </div>
      <div class="dlg-actions">
        <button type="button" class="btn primary" id="wtModalCloseBtn">${esc(tr('Закрыть'))}</button>
      </div>
    `;
    dlgForm.onsubmit = ev => { ev.preventDefault(); dlg.close(); };
    dlg.onclose = () => { dlg.classList.remove('dlg-wide'); };
    const closeBtn = dlgForm.querySelector('#wtModalCloseBtn');
    if (closeBtn) closeBtn.onclick = () => dlg.close();
    if (!dlg.open) dlg.showModal();
  }

  async function render({ isCurrentFn } = {}) {
    const { api, setHeader, toast, avatarHtml, getMe } = ctx();
    const isCurrent = typeof isCurrentFn === 'function' ? isCurrentFn : () => true;
    const root = document.getElementById('view');
    if (!root) return;

    if (getMe?.()?.access !== 'super_admin') {
      setHeader(tr('Рабочее время на платформе'));
      root.innerHTML = `<div class="alert-banner alert-bad">${esc(tr('Этот раздел доступен только Super Admin.'))}</div>`;
      return;
    }

    setHeader(
      tr('Рабочее время на платформе'),
      `<button type="button" class="btn sm" id="wtExportCsvBtn">${esc(tr('Экспорт CSV'))}</button> <button type="button" class="btn sm" id="wtRefreshBtn">${esc(tr('Обновить'))}</button>`
    );

    let wtLoadSeq = 0;
    const loadAndPaint = async () => {
      const seq = ++wtLoadSeq;
      const qs = new URLSearchParams({ period: uiState.period });
      if (uiState.period === 'custom' && uiState.dateFrom && uiState.dateTo) {
        qs.set('dateFrom', uiState.dateFrom);
        qs.set('dateTo', uiState.dateTo);
      }
      if (uiState.department && uiState.department !== 'all') qs.set('department', uiState.department);
      if (uiState.role && uiState.role !== 'all') qs.set('role', uiState.role);
      if (uiState.q) qs.set('q', uiState.q);

      let data;
      try {
        data = await api('GET', `/api/admin/work-time?${qs.toString()}`);
      } catch (err) {
        if (seq !== wtLoadSeq || !isCurrent()) return;
        root.innerHTML = `<div class="alert-banner alert-bad">${esc(err?.message || tr('Не удалось загрузить отчёт рабочего времени'))}</div>`;
        return;
      }
      if (seq !== wtLoadSeq || !isCurrent() || !root.isConnected) return;
      uiState.data = data;

      const s = data.summary || {};
      const rows = data.employees || [];
      const depts = data.departments || [];
      const period = data.period || {};

      root.innerHTML = `
        <div class="mcp-admin-shell">
          <div class="alert-banner alert-ok">
            <strong>${esc(tr('Конфиденциальный раздел (только Super Admin)'))}</strong>
            <div class="sub">${esc(tr('Время фиксируется автоматически на основе активных сессий сотрудников на платформе без лишних запросов и без двойного учёта вкладок.'))} (${esc(period.dateFrom || '')} — ${esc(period.dateTo || '')}, ${esc(period.timezone || 'Asia/Yerevan')})</div>
          </div>

          <div class="mcp-kpi-grid">
            <div class="card mcp-kpi">
              <span class="sub">${esc(tr('Всего времени на платформе'))}</span>
              <strong class="mcp-kpi-val">${esc(fmtDuration(s.totalSeconds))}</strong>
              <small class="sub">${Number(s.totalHours || 0)} ${esc(tr('ч'))}</small>
            </div>
            <div class="card mcp-kpi">
              <span class="sub">${esc(tr('Активное / неактивное время'))}</span>
              <strong class="mcp-kpi-val">${esc(fmtDuration(s.activeSeconds))}</strong>
              <small class="sub">${esc(tr('Неактивно'))}: ${esc(fmtDuration(s.idleSeconds))}</small>
            </div>
            <div class="card mcp-kpi">
              <span class="sub">${esc(tr('Работали за период'))}</span>
              <strong class="mcp-kpi-val">${Number(s.employeesWithTime || 0)} / ${Number(s.totalEmployees || 0)}</strong>
              <small class="sub">${esc(tr('Сотрудников'))}</small>
            </div>
            <div class="card mcp-kpi">
              <span class="sub">${esc(tr('Сейчас на платформе'))}</span>
              <strong class="mcp-kpi-val">${Number(s.onlineNow || 0)}</strong>
              <small class="sub">${esc(tr('Отошёл'))}: ${Number(s.awayNow || 0)}</small>
            </div>
          </div>

          <section class="card mcp-card">
            <div class="sys-center-tabs mb-8" role="tablist">
              ${[['today', 'Сегодня'], ['7d', '7 дней'], ['30d', '30 дней'], ['month', 'Этот месяц']].map(([k, lbl]) =>
                `<button type="button" class="btn sm ${uiState.period === k ? 'primary' : ''}" data-wt-period="${k}">${esc(tr(lbl))}</button>`
              ).join('')}
            </div>

            <div class="mcp-filters">
              <label class="mcp-filter-item mcp-filter-search">
                <span>${esc(tr('Поиск'))}</span>
                <input type="search" id="wtSearch" value="${esc(uiState.q)}" placeholder="${esc(tr('Имя или email сотрудника…'))}">
              </label>
              <label class="mcp-filter-item">
                <span>${esc(tr('Отдел'))}</span>
                <select id="wtDept">
                  <option value="all">${esc(tr('Все отделы'))}</option>
                  ${depts.map(d => `<option value="${esc(d)}" ${uiState.department === d ? 'selected' : ''}>${esc(d)}</option>`).join('')}
                </select>
              </label>
              <label class="mcp-filter-item">
                <span>${esc(tr('Роль'))}</span>
                <select id="wtRole">
                  <option value="all">${esc(tr('Все роли'))}</option>
                  ${Object.entries(ROLE_LABELS).map(([k, lbl]) => `<option value="${k}" ${uiState.role === k ? 'selected' : ''}>${esc(tr(lbl))}</option>`).join('')}
                </select>
              </label>
              <label class="mcp-filter-item">
                <span>${esc(tr('Дата с'))}</span>
                <input type="date" id="wtFrom" value="${esc(uiState.dateFrom || period.dateFrom || '')}">
              </label>
              <label class="mcp-filter-item">
                <span>${esc(tr('Дата по'))}</span>
                <input type="date" id="wtTo" value="${esc(uiState.dateTo || period.dateTo || '')}">
              </label>
              <div class="mcp-filter-item">
                <span>&nbsp;</span>
                <button type="button" class="btn sm primary" id="wtApplyRange">${esc(tr('Применить'))}</button>
              </div>
            </div>

            <div class="mcp-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>${esc(tr('Сотрудник'))}</th>
                    <th>${esc(tr('Роль'))}</th>
                    <th>${esc(tr('Статус'))}</th>
                    <th>${esc(tr('Всего на платформе'))}</th>
                    <th>${esc(tr('Активно'))}</th>
                    <th>${esc(tr('Неактивно'))}</th>
                    <th>${esc(tr('Дней / Сессий'))}</th>
                    <th>${esc(tr('Первый вход / Последняя активность'))}</th>
                    <th>${esc(tr('Действия'))}</th>
                  </tr>
                </thead>
                <tbody>
                  ${rows.length ? rows.map(e => {
                    const pm = PRESENCE_META[e.presenceStatus] || PRESENCE_META.offline;
                    return `<tr>
                      <td>
                        <div class="mcp-emp-cell">
                          ${avatarHtml({ id: e.userId, name: e.name, gender: e.gender, avatarVersion: e.avatarVersion })}
                          <div>
                            <strong>${esc(e.name)}</strong>
                            <div class="sub">${esc(e.email)}${e.department ? ` · ${esc(e.department)}` : ''}</div>
                          </div>
                        </div>
                      </td>
                      <td>${badge(tr(ROLE_LABELS[e.role] || e.role), 'b-mute')}</td>
                      <td>${badge(tr(pm.label), pm.cls)}</td>
                      <td><strong>${esc(fmtDuration(e.totalSeconds))}</strong></td>
                      <td>${esc(fmtDuration(e.activeSeconds))}</td>
                      <td class="sub">${esc(fmtDuration(e.idleSeconds))}</td>
                      <td>${Number(e.daysPresent || 0)} / ${Number(e.sessionsCount || 0)}</td>
                      <td class="sub">
                        <div>${esc(fmtStamp(e.firstSeenAt))}</div>
                        <div>${esc(fmtStamp(e.lastSeenAt || e.lastActivityAt))}</div>
                      </td>
                      <td><button type="button" class="btn sm" data-wt-detail="${e.userId}">${esc(tr('По дням'))}</button></td>
                    </tr>`;
                  }).join('') : `<tr><td colspan="9" class="empty">${esc(tr('Нет данных за выбранный период'))}</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      `;

      root.querySelectorAll('[data-wt-period]').forEach(btn => {
        btn.onclick = () => {
          uiState.period = btn.dataset.wtPeriod;
          uiState.dateFrom = '';
          uiState.dateTo = '';
          loadAndPaint();
        };
      });
      const deptSel = root.querySelector('#wtDept');
      if (deptSel) deptSel.onchange = () => { uiState.department = deptSel.value; loadAndPaint(); };
      const roleSel = root.querySelector('#wtRole');
      if (roleSel) roleSel.onchange = () => { uiState.role = roleSel.value; loadAndPaint(); };
      const applyBtn = root.querySelector('#wtApplyRange');
      if (applyBtn) applyBtn.onclick = () => {
        const f = root.querySelector('#wtFrom')?.value || '';
        const t = root.querySelector('#wtTo')?.value || '';
        const s = root.querySelector('#wtSearch')?.value || '';
        uiState.q = s.trim();
        if (f && t) {
          uiState.period = 'custom';
          uiState.dateFrom = f;
          uiState.dateTo = t;
        }
        loadAndPaint();
      };
      const searchEl = root.querySelector('#wtSearch');
      if (searchEl) searchEl.onkeydown = e => {
        if (e.key === 'Enter') {
          uiState.q = searchEl.value.trim();
          loadAndPaint();
        }
      };
      root.querySelectorAll('[data-wt-detail]').forEach(btn => {
        btn.onclick = () => openEmployeeDetailModal(Number(btn.dataset.wtDetail));
      });
    };

    const refBtn = document.getElementById('wtRefreshBtn');
    if (refBtn) refBtn.onclick = () => loadAndPaint();
    const expBtn = document.getElementById('wtExportCsvBtn');
    if (expBtn) expBtn.onclick = () => {
      if (uiState.data) exportCsv(uiState.data);
      else toast(tr('Нет данных для экспорта'), true);
    };

    root.innerHTML = `<div class="card mcp-card"><div class="empty">${esc(tr('Загрузка…'))}</div></div>`;
    await loadAndPaint();
  }

  window.SmartTechWorkTimeAdmin = {
    init(injected) {
      deps = injected;
    },
    render,
  };
})();
