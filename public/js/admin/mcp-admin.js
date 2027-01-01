/* Dedicated Claude AI / MCP Administration Center:
   Overview, Access & Permissions, Employee Connections, Diagnostics, Activity & Audit Logs. */
(() => {
  'use strict';

  let deps = null;
  function ctx() {
    if (!deps) throw new Error('SmartTechMcpAdmin not initialized');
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

  const TABS = [
    { key: 'overview', icon: '📊', label: 'Обзор' },
    { key: 'access', icon: '🔐', label: 'Доступ и права' },
    { key: 'employees', icon: '👥', label: 'Подключения сотрудников' },
    { key: 'diagnostics', icon: '🩺', label: 'Диагностика' },
    { key: 'logs', icon: '📜', label: 'Журнал и аудит' },
  ];

  const ROLE_LABELS = {
    super_admin: 'Супер-админ',
    admin: 'Администратор',
    hr: 'HR',
    manager: 'Менеджер',
    employee: 'Сотрудник',
  };

  const SCOPE_META = {
    'pm.read': {
      title: 'Чтение проектов и задач',
      desc: 'Безопасный доступ только для чтения: проекты, задачи, комментарии, учёт времени и команда.',
      recommended: true,
    },
    'pm.write': {
      title: 'Полная запись в SmartTech PM (по вашим правам)',
      desc: 'Проекты, задачи (включая перенос и согласования), заявки, комментарии, удаление, загрузка файлов, учёт времени, отметка уведомлений и изменение сотрудников.',
      recommended: false,
    },
    'chat.read': {
      title: 'Чтение чатов Nextcloud Talk',
      desc: 'Чтение доступных сотруднику комнат и сообщений Talk при настроенной интеграции Nextcloud.',
      recommended: false,
    },
    'chat.write': {
      title: 'Отправка сообщений в Nextcloud Talk',
      desc: 'Отправка сообщений и создание комнат Nextcloud Talk от имени подключённого сотрудника.',
      recommended: false,
    },
    'mail.read': {
      title: 'Чтение почты',
      desc: 'Искать и читать письма и текстовые вложения только в ящиках сотрудника.',
      recommended: false,
    },
    'mail.send': {
      title: 'Отправка и управление письмами',
      desc: 'Отправлять письма от имени сотрудника, в том числе внешним получателям, ставить отметки и перемещать письма.',
      recommended: false,
    },
    'system.read': {
      title: 'Системный режим (Admin / Super Admin)',
      desc: 'Просмотр обновлений, диагностики, багов, проблем сотрудников, пользователей и аудита. Учёт рабочего времени на платформе доступен только Super Admin.',
      recommended: false,
    },
  };

  const AUDIT_ACTION_LABELS = {
    'mcp.oauth_authorized': 'OAuth-авторизация подтверждена',
    'mcp.oauth_authorize_denied': 'Отказ в OAuth-авторизации',
    'mcp.oauth_token_issued': 'Выдан OAuth-токен',
    'mcp.auth_code_replay_detected': 'Повторное использование OAuth-кода',
    'mcp.refresh_reuse_detected': 'Повторное использование Refresh-токена',
    'mcp.personal_token_created': 'Создан персональный токен MCP',
    'mcp.connection_revoked': 'Подключение MCP отозвано',
    'mcp.user_connections_revoked_all': 'Отозваны все подключения сотрудника',
    'mcp.settings_updated': 'Обновлены настройки MCP',
    'mcp.employee_permission_updated': 'Изменён индивидуальный доступ MCP',
    'mcp.department_permission_updated': 'Изменён доступ MCP для отдела',
    'mcp.tool_call': 'Вызов инструмента MCP',
  };

  const AUDIT_STATUS_META = {
    success: { label: 'Успешно', cls: 'b-ok' },
    denied: { label: 'Отказано', cls: 'b-warn' },
    failure: { label: 'Ошибка', cls: 'b-bad' },
    error: { label: 'Ошибка', cls: 'b-bad' },
  };

  const DIAG_STATUS_META = {
    healthy: { label: 'Норма', cls: 'b-ok' },
    info: { label: 'Информация', cls: 'b-mute' },
    warning: { label: 'Внимание', cls: 'b-warn' },
    critical: { label: 'Критично', cls: 'b-bad' },
  };

  const uiState = {
    overview: null,
    activeTab: 'overview',
    empFilters: {
      q: '',
      role: 'all',
      department: 'all',
      permission: 'all',
      connection: 'all',
      mfa: 'all',
    },
    showRevokedConnections: true,
    selectedTroubleshootUserId: '',
    auditFilters: {
      dateFrom: '',
      dateTo: '',
      userId: '',
      eventType: '',
      status: '',
      q: '',
    },
    auditData: null,
    loadingAudit: false,
  };

  function isSuperAdmin() {
    return ctx().getMe?.()?.access === 'super_admin';
  }

  function formatStamp(iso) {
    if (!iso) return '—';
    const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(iso) ? `${iso.replace(' ', 'T')}Z` : iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString(window.AppI18n?.locale || undefined, { dateStyle: 'short', timeStyle: 'short' });
  }

  function roleLabel(role) {
    return tr(ROLE_LABELS[role] || role || 'Сотрудник');
  }

  function policyModeMeta(emp) {
    if (emp.policyMode === 'allow') return { label: 'Разрешено индивидуально', cls: 'b-ok' };
    if (emp.policyMode === 'deny') return { label: 'Запрещено индивидуально', cls: 'b-bad' };
    if (emp.departmentPolicyMode === 'allow') return { label: 'Разрешено отделом', cls: 'b-ok' };
    if (emp.departmentPolicyMode === 'deny') return { label: 'Запрещено отделом', cls: 'b-bad' };
    return { label: 'По роли', cls: 'b-mute' };
  }

  function effectiveAccessMeta(emp) {
    if (emp.effectiveReason === 'ok') return { label: 'Готов к подключению', cls: 'b-ok' };
    if (emp.effectiveReason === 'mfa_required') return { label: 'Требуется 2FA', cls: 'b-warn' };
    if (emp.effectiveReason === 'mcp_globally_disabled') return { label: 'MCP отключён глобально', cls: 'b-bad' };
    if (emp.effectiveReason === 'individual_access_denied') return { label: 'Индивидуальный запрет', cls: 'b-bad' };
    if (emp.effectiveReason === 'department_access_denied') return { label: 'Доступ отдела запрещён', cls: 'b-bad' };
    if (emp.effectiveReason === 'role_not_permitted') return { label: 'Роль не разрешена', cls: 'b-warn' };
    if (emp.effectiveReason === 'no_allowed_scopes') return { label: 'Нет доступных областей', cls: 'b-warn' };
    if (emp.effectiveReason === 'account_inactive') return { label: 'Аккаунт неактивен', cls: 'b-mute' };
    return { label: emp.effectiveAllowed ? 'Разрешён' : 'Отключён', cls: emp.effectiveAllowed ? 'b-ok' : 'b-mute' };
  }

  function connectionStatusMeta(status) {
    if (status === 'connected') return { label: 'Подключён', cls: 'b-ok' };
    if (status === 'expired') return { label: 'Истекло', cls: 'b-warn' };
    if (status === 'revoked') return { label: 'Отозвано', cls: 'b-bad' };
    return { label: 'Не подключён', cls: 'b-mute' };
  }

  async function copyText(text) {
    const val = String(text || '');
    if (!val) return false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(val);
        return true;
      }
    } catch { /* fallback below */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = val;
      ta.setAttribute('readonly', '');
      ta.className = 'sr-only';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function openConfirmDialog({ title, message, confirmLabel, danger = false, onConfirm }) {
    const { dlg, dlgForm } = ctx();
    if (!dlg || !dlgForm) return;
    dlgForm.innerHTML = `
      <h3>${esc(tr(title))}</h3>
      <p class="mcp-modal-text">${esc(tr(message))}</p>
      <div class="dlg-actions">
        <button type="button" class="btn" id="mcpConfirmCancel">${esc(tr('Отмена'))}</button>
        <button type="submit" class="btn ${danger ? 'danger' : 'primary'}" id="mcpConfirmSubmit">${esc(tr(confirmLabel))}</button>
      </div>
    `;
    dlgForm.onsubmit = async ev => {
      ev.preventDefault();
      const submitBtn = dlgForm.querySelector('#mcpConfirmSubmit');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await onConfirm();
        dlg.close();
      } catch (err) {
        ctx().toast(err?.message || tr('Не удалось выполнить операцию'), true);
        if (submitBtn) submitBtn.disabled = false;
      }
    };
    const cancelBtn = dlgForm.querySelector('#mcpConfirmCancel');
    if (cancelBtn) cancelBtn.onclick = () => dlg.close();
    if (!dlg.open) dlg.showModal();
  }

  function openEmployeeAccessModal(emp, overview, onSaved) {
    const { dlg, dlgForm, api, toast } = ctx();
    if (!dlg || !dlgForm || !isSuperAdmin()) return;
    const globalScopes = Array.isArray(overview?.settings?.allowedScopes) ? overview.settings.allowedScopes : ['pm.read'];
    const currentPolicy = emp.policyMode || 'inherit';
    const selectedScopes = Array.isArray(emp.allowedScopes) && emp.allowedScopes.length
      ? emp.allowedScopes
      : ['pm.read'];

    dlgForm.innerHTML = `
      <h3>${esc(tr('Управление доступом Claude AI / MCP'))}</h3>
      <div class="mcp-modal-emp">
        ${ctx().avatarHtml({ id: emp.userId, name: emp.name, gender: emp.gender, avatarVersion: emp.avatarVersion })}
        <div>
          <strong>${esc(emp.name)}</strong>
          <div class="sub">${esc(emp.email)} · ${esc(roleLabel(emp.role))}</div>
        </div>
      </div>
      <div class="alert-banner alert-ok mcp-modal-note">
        ${esc(tr('Индивидуальная политика не изменяет роль сотрудника в SmartTech PM и не открывает MCP другим сотрудникам. Обязательная 2FA сохраняется всегда.'))}
      </div>
      ${!emp.mfaEnabled ? `<div class="alert-banner alert-warn mcp-modal-note">${esc(tr('У сотрудника не включена 2FA. Даже после разрешения доступа он сможет подключить Claude AI только после настройки двухфакторной аутентификации.'))}</div>` : ''}
      <fieldset class="mcp-fieldset">
        <legend>${esc(tr('Политика доступа сотрудника'))}</legend>
        <label class="mcp-radio-row">
          <input type="radio" name="policyMode" value="inherit" ${currentPolicy === 'inherit' ? 'checked' : ''}>
          <span>
            <strong>${esc(tr('По правилам роли'))}</strong>
            <small class="sub">${emp.roleAllowed ? esc(tr('Текущая роль разрешена глобальной политикой')) : esc(tr('Текущая роль не включена в глобальный список ролей'))}</small>
          </span>
        </label>
        <label class="mcp-radio-row">
          <input type="radio" name="policyMode" value="allow" ${currentPolicy === 'allow' ? 'checked' : ''}>
          <span>
            <strong>${esc(tr('Разрешить индивидуально'))}</strong>
            <small class="sub">${esc(tr('Открывает подключение MCP только для этого сотрудника без смены его роли'))}</small>
          </span>
        </label>
        <label class="mcp-radio-row">
          <input type="radio" name="policyMode" value="deny" ${currentPolicy === 'deny' ? 'checked' : ''}>
          <span>
            <strong>${esc(tr('Запретить индивидуально'))}</strong>
            <small class="sub">${esc(tr('Блокирует доступ MCP и немедленно отзывает все активные токены сотрудника'))}</small>
          </span>
        </label>
      </fieldset>
      <fieldset class="mcp-fieldset" id="mcpEmpScopesBox">
        <legend>${esc(tr('Разрешённые области (scopes) для сотрудника'))}</legend>
        <label class="mcp-check-row">
          <input type="checkbox" name="useCustomScopes" id="mcpUseCustomScopes" ${Array.isArray(emp.allowedScopes) && emp.allowedScopes.length ? 'checked' : ''}>
          <span>${esc(tr('Ограничить индивидуальный набор областей (по умолчанию — только чтение pm.read для индивидуального разрешения)'))}</span>
        </label>
        <div class="mcp-modal-scopes" id="mcpEmpScopesList">
          ${(overview?.availableScopes || ['pm.read', 'pm.write', 'chat.read', 'chat.write', 'mail.read', 'mail.send', 'system.read']).map(sc => {
            const globalAllowed = globalScopes.includes(sc);
            const checked = selectedScopes.includes(sc) && globalAllowed;
            const meta = SCOPE_META[sc] || { title: sc, desc: '' };
            return `<label class="mcp-check-row ${globalAllowed ? '' : 'is-disabled'}">
              <input type="checkbox" name="empScope" value="${esc(sc)}" ${checked ? 'checked' : ''} ${globalAllowed ? '' : 'disabled'}>
              <span>
                <strong><code>${esc(sc)}</code> — ${esc(tr(meta.title))}</strong>
                ${!globalAllowed ? `<small class="sub">(${esc(tr('отключено в глобальных настройках'))})</small>` : ''}
              </span>
            </label>`;
          }).join('')}
        </div>
      </fieldset>
      <div class="dlg-actions">
        <button type="button" class="btn" id="mcpEmpModalCancel">${esc(tr('Отмена'))}</button>
        <button type="submit" class="btn primary" id="mcpEmpModalSave">${esc(tr('Сохранить права'))}</button>
      </div>
    `;

    const syncScopeControls = () => {
      const mode = dlgForm.querySelector('input[name="policyMode"]:checked')?.value || 'inherit';
      const customChk = dlgForm.querySelector('#mcpUseCustomScopes');
      const scopesBox = dlgForm.querySelector('#mcpEmpScopesBox');
      const scopeInputs = [...dlgForm.querySelectorAll('input[name="empScope"]')];
      if (scopesBox) scopesBox.hidden = mode === 'deny';
      if (mode === 'allow' && customChk && !customChk.dataset.touched && !Array.isArray(emp.allowedScopes)) {
        customChk.checked = true;
      }
      const useCustom = Boolean(customChk?.checked);
      scopeInputs.forEach(inp => {
        const globalAllowed = globalScopes.includes(inp.value);
        inp.disabled = !globalAllowed || !useCustom;
      });
    };

    dlgForm.querySelectorAll('input[name="policyMode"]').forEach(r => {
      r.onchange = syncScopeControls;
    });
    const customChkEl = dlgForm.querySelector('#mcpUseCustomScopes');
    if (customChkEl) {
      customChkEl.onchange = () => {
        customChkEl.dataset.touched = '1';
        syncScopeControls();
      };
    }
    syncScopeControls();

    const cancelBtn = dlgForm.querySelector('#mcpEmpModalCancel');
    if (cancelBtn) cancelBtn.onclick = () => dlg.close();

    dlgForm.onsubmit = async ev => {
      ev.preventDefault();
      const mode = dlgForm.querySelector('input[name="policyMode"]:checked')?.value || 'inherit';
      const useCustom = Boolean(dlgForm.querySelector('#mcpUseCustomScopes')?.checked);
      const chosenScopes = [...dlgForm.querySelectorAll('input[name="empScope"]:checked')].map(i => i.value);
      if (mode !== 'deny' && useCustom && !chosenScopes.length) {
        toast(tr('Выберите хотя бы одну область доступа (рекомендуется pm.read)'), true);
        return;
      }
      const saveBtn = dlgForm.querySelector('#mcpEmpModalSave');
      if (saveBtn) saveBtn.disabled = true;
      try {
        await api('PUT', `/api/admin/mcp/users/${emp.userId}/permission`, {
          policyMode: mode,
          allowedScopes: mode === 'deny' ? null : (useCustom ? chosenScopes : null),
        });
        toast(tr('Индивидуальные права MCP обновлены'), false);
        dlg.close();
        await onSaved();
      } catch (err) {
        toast(err?.message || tr('Не удалось обновить права MCP'), true);
        if (saveBtn) saveBtn.disabled = false;
      }
    };

    if (!dlg.open) dlg.showModal();
  }

  function openDepartmentAccessModal(dept, overview, onSaved) {
    const { dlg, dlgForm, api, toast } = ctx();
    if (!dlg || !dlgForm || !isSuperAdmin()) return;
    const globalScopes = Array.isArray(overview?.settings?.allowedScopes) ? overview.settings.allowedScopes : ['pm.read'];
    const currentPolicy = dept.policyMode || 'inherit';
    const selectedScopes = Array.isArray(dept.allowedScopes) && dept.allowedScopes.length
      ? dept.allowedScopes
      : ['pm.read'];

    dlgForm.innerHTML = `
      <h3>${esc(tr('Доступ к Claude AI / MCP для отдела'))}</h3>
      <div class="mcp-modal-emp">
        <div>
          <strong>${esc(dept.name)}</strong>
          <div class="sub">${esc(tr('Активных сотрудников'))}: ${Number(dept.employeeCount || 0)} · ${esc(tr('Подключено'))}: ${Number(dept.connectedCount || 0)}</div>
        </div>
      </div>
      <div class="alert-banner alert-ok mcp-modal-note">
        ${esc(tr('Политика отдела применяется ко всем сотрудникам отдела без изменения их ролей. При включении раздел AI-интеграции автоматически появится в их настройках. Обязательная 2FA сохраняется всегда.'))}
      </div>
      <fieldset class="mcp-fieldset">
        <legend>${esc(tr('Политика доступа отдела'))}</legend>
        <label class="mcp-radio-row">
          <input type="radio" name="policyMode" value="inherit" ${currentPolicy === 'inherit' ? 'checked' : ''}>
          <span>
            <strong>${esc(tr('По правилам роли'))}</strong>
            <small class="sub">${esc(tr('Используются глобальные правила ролей'))}</small>
          </span>
        </label>
        <label class="mcp-radio-row">
          <input type="radio" name="policyMode" value="allow" ${currentPolicy === 'allow' ? 'checked' : ''}>
          <span>
            <strong>${esc(tr('Разрешить отделу'))}</strong>
            <small class="sub">${esc(tr('Открывает подключение MCP всем сотрудникам этого отдела без смены их ролей'))}</small>
          </span>
        </label>
        <label class="mcp-radio-row">
          <input type="radio" name="policyMode" value="deny" ${currentPolicy === 'deny' ? 'checked' : ''}>
          <span>
            <strong>${esc(tr('Запретить отделу'))}</strong>
            <small class="sub">${esc(tr('Блокирует MCP для отдела и отзывает активные токены его сотрудников (если нет индивидуального разрешения)'))}</small>
          </span>
        </label>
      </fieldset>
      <fieldset class="mcp-fieldset" id="mcpDeptScopesBox">
        <legend>${esc(tr('Разрешённые области (scopes) для отдела'))}</legend>
        <label class="mcp-check-row">
          <input type="checkbox" name="useCustomScopes" id="mcpDeptUseCustomScopes" ${Array.isArray(dept.allowedScopes) && dept.allowedScopes.length ? 'checked' : ''}>
          <span>${esc(tr('Ограничить набор областей для этого отдела (иначе действуют глобальные области)'))}</span>
        </label>
        <div class="mcp-modal-scopes">
          ${(overview?.availableScopes || ['pm.read', 'pm.write', 'chat.read', 'chat.write', 'mail.read', 'mail.send', 'system.read']).map(sc => {
            const globalAllowed = globalScopes.includes(sc);
            const checked = selectedScopes.includes(sc) && globalAllowed;
            const meta = SCOPE_META[sc] || { title: sc, desc: '' };
            return `<label class="mcp-check-row ${globalAllowed ? '' : 'is-disabled'}">
              <input type="checkbox" name="deptScope" value="${esc(sc)}" ${checked ? 'checked' : ''} ${globalAllowed ? '' : 'disabled'}>
              <span>
                <strong><code>${esc(sc)}</code> — ${esc(tr(meta.title))}</strong>
                ${!globalAllowed ? `<small class="sub">(${esc(tr('отключено в глобальных настройках'))})</small>` : ''}
              </span>
            </label>`;
          }).join('')}
        </div>
      </fieldset>
      <div class="dlg-actions">
        <button type="button" class="btn" id="mcpDeptModalCancel">${esc(tr('Отмена'))}</button>
        <button type="submit" class="btn primary" id="mcpDeptModalSave">${esc(tr('Сохранить права'))}</button>
      </div>
    `;

    const syncScopeControls = () => {
      const mode = dlgForm.querySelector('input[name="policyMode"]:checked')?.value || 'inherit';
      const customChk = dlgForm.querySelector('#mcpDeptUseCustomScopes');
      const scopesBox = dlgForm.querySelector('#mcpDeptScopesBox');
      const scopeInputs = [...dlgForm.querySelectorAll('input[name="deptScope"]')];
      if (scopesBox) scopesBox.hidden = mode === 'deny';
      const useCustom = Boolean(customChk?.checked);
      scopeInputs.forEach(inp => {
        const globalAllowed = globalScopes.includes(inp.value);
        inp.disabled = !globalAllowed || !useCustom;
      });
    };

    dlgForm.querySelectorAll('input[name="policyMode"]').forEach(r => { r.onchange = syncScopeControls; });
    const customChkEl = dlgForm.querySelector('#mcpDeptUseCustomScopes');
    if (customChkEl) customChkEl.onchange = syncScopeControls;
    syncScopeControls();

    const cancelBtn = dlgForm.querySelector('#mcpDeptModalCancel');
    if (cancelBtn) cancelBtn.onclick = () => dlg.close();

    dlgForm.onsubmit = async ev => {
      ev.preventDefault();
      const mode = dlgForm.querySelector('input[name="policyMode"]:checked')?.value || 'inherit';
      const useCustom = Boolean(dlgForm.querySelector('#mcpDeptUseCustomScopes')?.checked);
      const chosenScopes = [...dlgForm.querySelectorAll('input[name="deptScope"]:checked')].map(i => i.value);
      if (mode !== 'deny' && useCustom && !chosenScopes.length) {
        toast(tr('Выберите хотя бы одну область доступа (рекомендуется pm.read)'), true);
        return;
      }
      const saveBtn = dlgForm.querySelector('#mcpDeptModalSave');
      if (saveBtn) saveBtn.disabled = true;
      try {
        await api('PUT', `/api/admin/mcp/departments/${dept.departmentId}/permission`, {
          policyMode: mode,
          allowedScopes: mode === 'deny' ? null : (useCustom ? chosenScopes : null),
        });
        toast(tr('Права MCP отдела обновлены'), false);
        dlg.close();
        await onSaved();
      } catch (err) {
        toast(err?.message || tr('Не удалось обновить права MCP отдела'), true);
        if (saveBtn) saveBtn.disabled = false;
      }
    };

    if (!dlg.open) dlg.showModal();
  }

  function renderTabsHtml(activeTab) {
    return `<nav class="sys-center-tabs mcp-tabs" role="tablist" aria-label="${esc(tr('Разделы управления Claude AI / MCP'))}">
      ${TABS.map(t => `<button type="button" role="tab" aria-selected="${t.key === activeTab ? 'true' : 'false'}" class="btn sm ${t.key === activeTab ? 'primary' : ''}" data-mcp-tab="${esc(t.key)}">
        <span aria-hidden="true">${t.icon}</span>
        <span>${esc(tr(t.label))}</span>
      </button>`).join('')}
    </nav>`;
  }

  function clientBadgeHtml(conn) {
    const fam = conn?.clientFamily || (conn?.isVerifiedClaude ? 'claude' : (/\b(gemini|antigravity|google\s*ai|code\s*assist)\b/i.test(`${conn?.clientName || ''} ${conn?.label || ''}`) ? 'gemini' : 'other'));
    if (fam === 'gemini') return ` ${badge('Gemini', 'b-ok')}`;
    if (fam === 'claude') return ` ${badge('Claude', 'b-ok')}`;
    return '';
  }

  function renderOverviewTab(data) {
    const settings = data.settings || {};
    const stats = data.stats || {};
    const oauth = data.oauthStatus || {};
    const diag = data.diagnostics || {};
    const diagMeta = DIAG_STATUS_META[diag.overallStatus] || DIAG_STATUS_META.healthy;
    const activeConnections = (data.connections || []).filter(c => c.status === 'connected').slice(0, 8);
    const endpointUrl = data.endpointUrl || `${location.origin}/mcp`;
    const geminiCliSnippet = JSON.stringify({
      mcpServers: {
        'smarttech-pm': {
          httpUrl: endpointUrl,
          headers: { Authorization: 'Bearer YOUR_PERSONAL_MCP_TOKEN' },
        },
      },
    }, null, 2);
    const antigravitySnippet = JSON.stringify({
      mcpServers: {
        'smarttech-pm': {
          serverUrl: endpointUrl,
          headers: { Authorization: 'Bearer YOUR_PERSONAL_MCP_TOKEN' },
        },
      },
    }, null, 2);

    return `
      <div class="mcp-status-banner alert-banner ${settings.enabled ? 'alert-ok' : 'alert-warn'}">
        <div class="mcp-banner-main">
          <strong>${settings.enabled ? esc(tr('Сервер Claude AI / MCP активен')) : esc(tr('Интеграция Claude AI / MCP глобально отключена'))}</strong>
          <span class="sub">${settings.enabled
            ? esc(tr('Протокол MCP 2025-11-25 · OAuth 2.1 + PKCE · Обязательная 2FA для всех подключений'))
            : esc(tr('Новые подключения и активные токены заблокированы до включения Super Admin.'))}</span>
        </div>
        <div class="mcp-banner-actions">
          ${badge(tr(diagMeta.label), diagMeta.cls)}
          <button type="button" class="btn sm" data-mcp-jump="diagnostics">${esc(tr('Открыть диагностику'))}</button>
        </div>
      </div>

      <section class="card mcp-card">
        <div class="mcp-card-head">
          <div>
            <h3>${esc(tr('URL коннектора Claude AI & Gemini / MCP'))}</h3>
            <p class="sub">${esc(tr('Используйте этот адрес при подключении Claude (Custom Connector OAuth 2.1) или Google Gemini (Gemini CLI / Antigravity / Code Assist).'))}</p>
          </div>
          <div class="mcp-status-pills">
            ${badge(settings.enabled ? tr('Глобально включён') : tr('Глобально отключён'), settings.enabled ? 'b-ok' : 'b-bad')}
            ${badge(oauth.httpsOrigin ? 'HTTPS' : 'HTTP (dev)', oauth.httpsOrigin ? 'b-ok' : 'b-warn')}
          </div>
        </div>
        <div class="mcp-url-row">
          <input type="text" class="mcp-url-input" id="mcpConnectorUrl" value="${esc(data.endpointUrl || '')}" readonly aria-label="${esc(tr('URL коннектора MCP'))}">
          <button type="button" class="btn primary" id="mcpCopyUrlBtn">${esc(tr('Копировать URL'))}</button>
        </div>
        <div class="mcp-oauth-grid">
          <div class="mcp-oauth-item">
            <span class="sub">${esc(tr('Конфигурация OAuth 2.1'))}</span>
            <strong>${oauth.configured ? badge(tr('Настроена'), 'b-ok') : badge(tr('Требует проверки'), 'b-bad')}</strong>
          </div>
          <div class="mcp-oauth-item">
            <span class="sub">${esc(tr('Обязательная 2FA'))}</span>
            <strong>${badge(tr('Принудительно включена'), 'b-ok')}</strong>
          </div>
          <div class="mcp-oauth-item">
            <span class="sub">${esc(tr('OAuth-клиенты (DCR / CIMD)'))}</span>
            <strong>${Number(oauth.oauthClientsCount || 0)}</strong>
          </div>
          <div class="mcp-oauth-item">
            <span class="sub">${esc(tr('Лимит запросов'))}</span>
            <strong>${Number(settings.rateLimitPerMin || 60)} <span>${esc(tr('запр./мин'))}</span></strong>
          </div>
          <div class="mcp-oauth-item">
            <span class="sub">${esc(tr('Разрешённые области'))}</span>
            <div class="mcp-scope-badges">${(settings.allowedScopes || []).map(sc => badge(sc, sc === 'pm.write' ? 'b-warn' : 'b-ok')).join('') || badge('—', 'b-mute')}</div>
          </div>
          <div class="mcp-oauth-item">
            <span class="sub">${esc(tr('Персональные токены'))}</span>
            <strong>${settings.personalTokensEnabled ? badge(tr('Разрешены'), 'b-ok') : badge(tr('Отключены'), 'b-mute')}</strong>
          </div>
        </div>
      </section>

      <div class="mcp-kpi-grid">
        <div class="card mcp-kpi">
          <span class="sub">${esc(tr('Подключённые сотрудники'))}</span>
          <strong class="mcp-kpi-val">${Number(stats.connectedEmployees || 0)}</strong>
          <small class="sub"><span>${esc(tr('Готовы к подключению'))}</span>: ${Number(stats.readyEmployees || 0)} / ${Number(stats.totalEmployees || 0)}</small>
        </div>
        <div class="card mcp-kpi">
          <span class="sub">${esc(tr('Активные подключения'))}</span>
          <strong class="mcp-kpi-val">${Number(stats.activeConnections || 0)}</strong>
          <small class="sub"><span>${esc(tr('Отозвано'))}</span>: ${Number(stats.revokedConnections || 0)} · <span>${esc(tr('Истекло'))}</span>: ${Number(stats.expiredConnections || 0)}</small>
        </div>
        <div class="card mcp-kpi">
          <span class="sub">${esc(tr('Ошибки авторизации'))}</span>
          <strong class="mcp-kpi-val ${Number(stats.authFailures24h || 0) > 0 ? 'is-warn' : ''}">${Number(stats.authFailuresTotal || 0)}</strong>
          <small class="sub"><span>${esc(tr('За последние 24 часа'))}</span>: ${Number(stats.authFailures24h || 0)}</small>
        </div>
        <div class="card mcp-kpi">
          <span class="sub">${esc(tr('Всего запросов MCP'))}</span>
          <strong class="mcp-kpi-val">${Number(stats.totalRequests || 0)}</strong>
          <small class="sub">${esc(tr('Только локальные счётчики БД'))}</small>
        </div>
      </div>

      <section class="card mcp-card">
        <div class="mcp-card-head">
          <div>
            <h3>${esc(tr('Активные подключения Claude AI'))}</h3>
            <p class="sub">${esc(tr('Текущие активные OAuth-сессии и персональные токены сотрудников.'))}</p>
          </div>
          <button type="button" class="btn sm" data-mcp-jump="employees">${esc(tr('Все сотрудники и подключения'))}</button>
        </div>
        ${activeConnections.length ? `
          <div class="mcp-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>${esc(tr('Сотрудник'))}</th>
                  <th>${esc(tr('Клиент / тип'))}</th>
                  <th>${esc(tr('Области доступа'))}</th>
                  <th>${esc(tr('Запросы'))}</th>
                  <th>${esc(tr('Последняя активность'))}</th>
                </tr>
              </thead>
              <tbody>
                ${activeConnections.map(c => `<tr>
                  <td><strong>${esc(c.userName || `#${c.userId}`)}</strong><div class="sub">${esc(c.userEmail || '')}</div></td>
                  <td>${esc(c.clientName || 'MCP')}${clientBadgeHtml(c)}<div class="sub">${esc(c.connectionType === 'personal_token' ? tr('Персональный токен') : 'OAuth 2.1')}</div></td>
                  <td><div class="mcp-scope-badges">${(c.scopes || []).map(sc => badge(sc, sc === 'pm.write' ? 'b-warn' : 'b-ok')).join('') || '—'}</div></td>
                  <td>${Number(c.totalRequests || 0)}</td>
                  <td class="sub">${esc(formatStamp(c.lastRequestAt || c.createdAt))}</td>
                </tr>`).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty">${esc(tr('Активных подключений MCP пока нет. Сотрудники с разрешённым доступом и включённой 2FA могут подключить Claude AI или Google Gemini по инструкции ниже.'))}</div>`}
      </section>

      <section class="card mcp-card" id="mcpAdminGuideCard">
        <div class="mcp-card-head">
          <div>
            <h3>${esc(tr('Пошаговое подключение Google Gemini и Claude AI'))}</h3>
            <p class="sub">${esc(tr('Claude подключается автоматически через OAuth 2.1, а Google Gemini (Gemini CLI / Antigravity / Code Assist) — вручную с помощью персонального токена MCP и 2FA.'))}</p>
          </div>
          <div class="mcp-banner-actions">
            ${!settings.personalTokensEnabled ? `<button type="button" class="btn sm primary" data-mcp-jump="access">${esc(tr('Включить персональные токены'))}</button>` : badge(tr('Токены для Gemini разрешены'), 'b-ok')}
            <button type="button" class="btn sm" data-act="nav" data-view="settings/integrations">${esc(tr('Создать свой токен MCP'))}</button>
          </div>
        </div>
        <div class="mcp-guide-tabs" role="tablist">
          <button type="button" role="tab" aria-selected="true" class="btn sm primary" data-mcp-admin-guide="gemini-cli">Gemini CLI</button>
          <button type="button" role="tab" aria-selected="false" class="btn sm" data-mcp-admin-guide="antigravity">Antigravity / Code Assist</button>
          <button type="button" role="tab" aria-selected="false" class="btn sm" data-mcp-admin-guide="claude">Claude Web / Desktop</button>
          <button type="button" role="tab" aria-selected="false" class="btn sm" data-mcp-admin-guide="gemini-web">Gemini Web</button>
        </div>
        <div class="mcp-guide-panel" data-mcp-admin-guide-panel="gemini-cli">
          <ol class="mcp-step-list">
            <li><strong>${esc(tr('Шаг 1. Включите персональные токены MCP'))}</strong> — ${esc(tr('На вкладке «Доступ и права» включите «Разрешить персональные токены MCP» и сохраните политику.'))}</li>
            <li><strong>${esc(tr('Шаг 2. Создайте токен с 2FA'))}</strong> — ${esc(tr('Откройте «Настройки → Интеграции → Claude AI & Gemini / MCP», выберите шаблон «Gemini CLI» и подтвердите 6-значным кодом 2FA.'))}</li>
            <li><strong>${esc(tr('Шаг 3. Вставьте конфигурацию в ~/.gemini/settings.json'))}</strong> — ${esc(tr('Подставьте выданный токен вместо YOUR_PERSONAL_MCP_TOKEN (или скопируйте готовый JSON сразу после создания токена).'))}</li>
            <li><strong>${esc(tr('Шаг 4. Перезапустите Gemini CLI и введите /mcp'))}</strong> — ${esc(tr('Проверьте, что сервер smarttech-pm подключён и отображает инструменты SmartTech PM.'))}</li>
          </ol>
          <pre class="code-box mcp-snippet-box" id="mcpAdminGeminiCliSnippet">${esc(geminiCliSnippet)}</pre>
          <div class="mcp-form-actions">
            <button type="button" class="btn sm" data-mcp-admin-copy="mcpAdminGeminiCliSnippet">${esc(tr('Копировать JSON для Gemini CLI'))}</button>
          </div>
        </div>
        <div class="mcp-guide-panel" data-mcp-admin-guide-panel="antigravity" hidden>
          <ol class="mcp-step-list">
            <li><strong>${esc(tr('Шаг 1. Создайте персональный токен MCP'))}</strong> — ${esc(tr('В «Настройки → Интеграции» выберите шаблон «Antigravity» или «Gemini Code Assist» и введите 6-значный код 2FA.'))}</li>
            <li><strong>${esc(tr('Шаг 2. Откройте файл конфигурации MCP в IDE'))}</strong> — ${esc(tr('В Antigravity: MCP Servers → Manage MCP Servers → View raw config (или настройки MCP в Gemini Code Assist).'))}</li>
            <li><strong>${esc(tr('Шаг 3. Вставьте JSON и обновите MCP-серверы'))}</strong> — ${esc(tr('Замените YOUR_PERSONAL_MCP_TOKEN на ваш токен и нажмите Refresh / Reload.'))}</li>
          </ol>
          <pre class="code-box mcp-snippet-box" id="mcpAdminAntigravitySnippet">${esc(antigravitySnippet)}</pre>
          <div class="mcp-form-actions">
            <button type="button" class="btn sm" data-mcp-admin-copy="mcpAdminAntigravitySnippet">${esc(tr('Копировать JSON для Antigravity'))}</button>
          </div>
        </div>
        <div class="mcp-guide-panel" data-mcp-admin-guide-panel="claude" hidden>
          <ol class="mcp-step-list">
            <li><strong>${esc(tr('Шаг 1. Скопируйте URL коннектора выше'))}</strong> — <code>${esc(endpointUrl)}</code></li>
            <li><strong>${esc(tr('Шаг 2. Добавьте Custom Connector в Claude Web / Desktop'))}</strong> — ${esc(tr('Claude автоматически выполнит OAuth 2.1 Discovery и откроет окно входа SmartTech PM с обязательной 2FA.'))}</li>
          </ol>
        </div>
        <div class="mcp-guide-panel" data-mcp-admin-guide-panel="gemini-web" hidden>
          <div class="alert-banner alert-warn">
            <strong>${esc(tr('Ограничение веб-версии gemini.google.com'))}</strong>
            <div class="sub">${esc(tr('Обычный браузерный чат gemini.google.com пока не поддерживает подключение произвольных внешних MCP-серверов. Для работы Gemini с SmartTech PM используйте Gemini CLI, Antigravity или Gemini Code Assist (вкладки выше).'))}</div>
          </div>
        </div>
      </section>
    `;
  }

  function renderAccessTab(data) {
    const settings = data.settings || {};
    const canEdit = isSuperAdmin();
    const roles = data.availableRoles || ['super_admin', 'admin', 'hr', 'manager', 'employee'];
    const scopes = data.availableScopes || ['pm.read', 'pm.write', 'chat.read', 'chat.write', 'mail.read', 'mail.send', 'system.read'];
    const allowedRoles = new Set(settings.allowedRoles || []);
    const allowedScopes = new Set(settings.allowedScopes || ['pm.read']);
    const departments = Array.isArray(data.departments) ? data.departments : [];
    const overrides = (data.employees || []).filter(e => e.policyMode !== 'inherit' || (Array.isArray(e.allowedScopes) && e.allowedScopes.length));

    return `
      ${!canEdit ? `<div class="alert-banner alert-warn">${esc(tr('Режим только чтения: изменение глобальных политик и индивидуальных разрешений MCP доступно только Super Admin.'))}</div>` : ''}
      <form id="mcpAccessForm" class="card mcp-card">
        <div class="mcp-card-head">
          <div>
            <h3>${esc(tr('Глобальная политика доступа Claude AI / MCP'))}</h3>
            <p class="sub">${esc(tr('Все ограничения применяются на стороне сервера и сохраняются в базе данных между перезапусками.'))}</p>
          </div>
          ${settings.updatedAt ? `<span class="sub">${esc(tr('Обновлено'))}: ${esc(formatStamp(settings.updatedAt))}</span>` : ''}
        </div>

        <div class="mcp-policy-block">
          <label class="mcp-switch-row">
            <input type="checkbox" name="enabled" id="mcpGlobalEnabled" ${settings.enabled ? 'checked' : ''} ${canEdit ? '' : 'disabled'}>
            <span>
              <strong>${esc(tr('Включить сервер Claude AI / MCP глобально'))}</strong>
              <small class="sub">${esc(tr('При выключении все OAuth-авторизации и действующие токены MCP немедленно отклоняются сервером.'))}</small>
            </span>
          </label>
        </div>

        <div class="mcp-policy-block">
          <h4>${esc(tr('Разрешённые роли сотрудников'))}</h4>
          <p class="sub">${esc(tr('Сотрудники выбранных ролей получают доступ к MCP по умолчанию (при наличии 2FA). Отдельного сотрудника из невыбранной роли можно авторизовать индивидуально во вкладке «Подключения сотрудников».'))}</p>
          <div class="mcp-role-grid">
            ${roles.map(r => `<label class="mcp-check-card">
              <input type="checkbox" name="allowedRoles" value="${esc(r)}" ${allowedRoles.has(r) ? 'checked' : ''} ${canEdit ? '' : 'disabled'}>
              <span>
                <strong>${esc(roleLabel(r))}</strong>
                <small class="sub"><code>${esc(r)}</code></small>
              </span>
            </label>`).join('')}
          </div>
        </div>

        <div class="mcp-policy-block">
          <h4>${esc(tr('Разрешённые области доступа (Scopes)'))}</h4>
          <p class="sub">${esc(tr('Рекомендуемая конфигурация по умолчанию — только чтение (pm.read). Включайте pm.write и chat.read только при необходимости.'))}</p>
          <div class="mcp-scope-grid">
            ${scopes.map(sc => {
              const meta = SCOPE_META[sc] || { title: sc, desc: '' };
              return `<label class="mcp-check-card ${meta.recommended ? 'is-recommended' : ''}">
                <input type="checkbox" name="allowedScopes" value="${esc(sc)}" ${allowedScopes.has(sc) ? 'checked' : ''} ${canEdit ? '' : 'disabled'}>
                <span>
                  <strong><code>${esc(sc)}</code> · ${esc(tr(meta.title))} ${meta.recommended ? badge(tr('По умолчанию'), 'b-ok') : ''}</strong>
                  <small class="sub">${esc(tr(meta.desc))}</small>
                </span>
              </label>`;
            }).join('')}
          </div>
        </div>

        <div class="mcp-policy-block mcp-policy-split">
          <label class="mcp-switch-row">
            <input type="checkbox" name="personalTokensEnabled" ${settings.personalTokensEnabled ? 'checked' : ''} ${canEdit ? '' : 'disabled'}>
            <span>
              <strong>${esc(tr('Разрешить персональные токены MCP'))}</strong>
              <small class="sub">${esc(tr('Позволяет авторизованным сотрудникам создавать личные токены для CLI / локальных MCP-клиентов (также требуют 2FA).'))}</small>
            </span>
          </label>
          <label class="mcp-rate-field">
            <span>${esc(tr('Лимит запросов MCP на сотрудника (в минуту)'))}</span>
            <input type="number" name="rateLimitPerMin" min="10" max="1200" step="5" value="${Number(settings.rateLimitPerMin || 60)}" ${canEdit ? '' : 'disabled'}>
            <small class="sub">${esc(tr('Допустимый диапазон: от 10 до 1200 запросов в минуту.'))}</small>
          </label>
        </div>

        ${canEdit ? `<div class="mcp-form-actions">
          <button type="submit" class="btn primary" id="mcpSaveSettingsBtn">${esc(tr('Сохранить политику MCP'))}</button>
          <button type="button" class="btn" id="mcpResetSettingsBtn">${esc(tr('Сбросить несохранённые изменения'))}</button>
        </div>` : ''}
      </form>

      <section class="card mcp-card" id="mcpDepartmentsAccessCard">
        <div class="mcp-card-head">
          <div>
            <h3>${esc(tr('Доступ по отделам'))} (${departments.length})</h3>
            <p class="sub">${esc(tr('Откройте AI-интеграцию нужному отделу (например, IT, HR, Продажи) — у сотрудников этого отдела автоматически появится раздел Claude AI & Gemini / MCP в настройках.'))}</p>
          </div>
        </div>
        ${departments.length ? `
          <div class="mcp-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>${esc(tr('Отдел'))}</th>
                  <th>${esc(tr('Сотрудников'))}</th>
                  <th>${esc(tr('Политика отдела'))}</th>
                  <th>${esc(tr('Эффективные области'))}</th>
                  ${canEdit ? `<th>${esc(tr('Действия'))}</th>` : ''}
                </tr>
              </thead>
              <tbody>
                ${departments.map(d => {
                  const dMeta = d.policyMode === 'allow'
                    ? { label: 'Разрешено отделу', cls: 'b-ok' }
                    : (d.policyMode === 'deny' ? { label: 'Запрещено отделу', cls: 'b-bad' } : { label: 'По роли', cls: 'b-mute' });
                  return `<tr data-mcp-dept-row="${d.departmentId}">
                    <td><strong>${esc(d.name)}</strong>${d.description ? `<div class="sub">${esc(d.description)}</div>` : ''}</td>
                    <td>${Number(d.employeeCount || 0)} <span class="sub">(${esc(tr('подкл.'))}: ${Number(d.connectedCount || 0)})</span></td>
                    <td>${badge(tr(dMeta.label), dMeta.cls)}</td>
                    <td><div class="mcp-scope-badges">${(d.effectiveScopes || []).map(sc => badge(sc, sc === 'pm.write' || sc === 'chat.write' || sc === 'mail.send' ? 'b-warn' : 'b-ok')).join('') || '<span class="muted">—</span>'}</div></td>
                    ${canEdit ? `<td><button type="button" class="btn sm" data-mcp-edit-dept="${d.departmentId}">${esc(tr('Настроить'))}</button></td>` : ''}
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty">${esc(tr('Отделы пока не созданы. Создайте отделы в разделе «Люди и доступ».'))}</div>`}
      </section>

      <section class="card mcp-card">
        <div class="mcp-card-head">
          <div>
            <h3>${esc(tr('Индивидуальные исключения сотрудников'))} (${overrides.length})</h3>
            <p class="sub">${esc(tr('Сотрудники с индивидуальным разрешением, запретом или персональным ограничением областей доступа.'))}</p>
          </div>
          <button type="button" class="btn sm" data-mcp-jump="employees">${esc(tr('Управлять сотрудниками'))}</button>
        </div>
        ${overrides.length ? `
          <div class="mcp-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>${esc(tr('Сотрудник'))}</th>
                  <th>${esc(tr('Роль'))}</th>
                  <th>${esc(tr('Индивидуальная политика'))}</th>
                  <th>${esc(tr('Эффективные области'))}</th>
                  ${canEdit ? `<th>${esc(tr('Действия'))}</th>` : ''}
                </tr>
              </thead>
              <tbody>
                ${overrides.map(e => {
                  const pm = policyModeMeta(e);
                  return `<tr>
                    <td><div class="mcp-emp-cell">${ctx().avatarHtml({ id: e.userId, name: e.name, gender: e.gender, avatarVersion: e.avatarVersion })}<div><strong>${esc(e.name)}</strong><div class="sub">${esc(e.email)}</div></div></div></td>
                    <td>${badge(roleLabel(e.role), 'b-mute')}</td>
                    <td>${badge(tr(pm.label), pm.cls)}</td>
                    <td><div class="mcp-scope-badges">${(e.effectiveScopes || []).map(sc => badge(sc, sc === 'pm.write' ? 'b-warn' : 'b-ok')).join('') || '<span class="muted">—</span>'}</div></td>
                    ${canEdit ? `<td><button type="button" class="btn sm" data-mcp-edit-emp="${e.userId}">${esc(tr('Настроить'))}</button></td>` : ''}
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty">${esc(tr('Индивидуальных исключений нет — для всех сотрудников действуют правила их ролей.'))}</div>`}
      </section>
    `;
  }

  function filterEmployees(employees) {
    const f = uiState.empFilters;
    const q = String(f.q || '').trim().toLowerCase();
    return (employees || []).filter(e => {
      if (q && !`${e.name} ${e.email} ${e.role} ${e.department || ''}`.toLowerCase().includes(q)) return false;
      if (f.role !== 'all' && e.role !== f.role) return false;
      if (f.department !== 'all' && String(e.department || '') !== f.department) return false;
      if (f.connection !== 'all' && e.connectionStatus !== f.connection) return false;
      if (f.mfa === 'enabled' && !e.mfaEnabled) return false;
      if (f.mfa === 'disabled' && e.mfaEnabled) return false;
      if (f.permission === 'ready' && !e.effectiveReady) return false;
      if (f.permission === 'allowed_no_2fa' && e.effectiveReason !== 'mfa_required') return false;
      if (f.permission === 'role_denied' && e.effectiveReason !== 'role_not_permitted') return false;
      if (f.permission === 'individually_allowed' && e.policyMode !== 'allow') return false;
      if (f.permission === 'individually_denied' && e.policyMode !== 'deny') return false;
      return true;
    });
  }

  function renderEmployeesTab(data) {
    const canEdit = isSuperAdmin();
    const f = uiState.empFilters;
    const allEmployees = data.employees || [];
    const filtered = filterEmployees(allEmployees);
    const roles = data.availableRoles || ['super_admin', 'admin', 'hr', 'manager', 'employee'];
    const deptNames = [...new Set([
      ...(data.departments || []).map(d => d.name),
      ...allEmployees.map(e => e.department).filter(Boolean),
    ])].sort((a, b) => a.localeCompare(b));
    const connections = (data.connections || []).filter(c => uiState.showRevokedConnections || c.status !== 'revoked');

    return `
      <section class="card mcp-card">
        <div class="mcp-card-head">
          <div>
            <h3>${esc(tr('Сотрудники и статус подключений MCP'))} (${filtered.length} / ${allEmployees.length})</h3>
            <p class="sub">${esc(tr('Управляйте индивидуальным доступом и отзывайте подключения без изменения системной роли сотрудника и без отключения 2FA.'))}</p>
          </div>
        </div>

        <div class="mcp-filters">
          <label class="mcp-filter-item mcp-filter-search">
            <span>${esc(tr('Поиск'))}</span>
            <input type="search" id="mcpEmpSearch" value="${esc(f.q)}" placeholder="${esc(tr('Имя или email сотрудника…'))}">
          </label>
          <label class="mcp-filter-item">
            <span>${esc(tr('Роль'))}</span>
            <select id="mcpEmpRoleFilter">
              <option value="all">${esc(tr('Все роли'))}</option>
              ${roles.map(r => `<option value="${esc(r)}" ${f.role === r ? 'selected' : ''}>${esc(roleLabel(r))}</option>`).join('')}
            </select>
          </label>
          <label class="mcp-filter-item">
            <span>${esc(tr('Отдел'))}</span>
            <select id="mcpEmpDeptFilter">
              <option value="all">${esc(tr('Все отделы'))}</option>
              ${deptNames.map(d => `<option value="${esc(d)}" ${f.department === d ? 'selected' : ''}>${esc(d)}</option>`).join('')}
            </select>
          </label>
          <label class="mcp-filter-item">
            <span>${esc(tr('Доступ MCP'))}</span>
            <select id="mcpEmpPermFilter">
              <option value="all" ${f.permission === 'all' ? 'selected' : ''}>${esc(tr('Любой статус доступа'))}</option>
              <option value="ready" ${f.permission === 'ready' ? 'selected' : ''}>${esc(tr('Готов к подключению'))}</option>
              <option value="allowed_no_2fa" ${f.permission === 'allowed_no_2fa' ? 'selected' : ''}>${esc(tr('Требуется 2FA'))}</option>
              <option value="role_denied" ${f.permission === 'role_denied' ? 'selected' : ''}>${esc(tr('Роль не разрешена'))}</option>
              <option value="individually_allowed" ${f.permission === 'individually_allowed' ? 'selected' : ''}>${esc(tr('Разрешено индивидуально'))}</option>
              <option value="individually_denied" ${f.permission === 'individually_denied' ? 'selected' : ''}>${esc(tr('Запрещено индивидуально'))}</option>
            </select>
          </label>
          <label class="mcp-filter-item">
            <span>${esc(tr('Подключение'))}</span>
            <select id="mcpEmpConnFilter">
              <option value="all" ${f.connection === 'all' ? 'selected' : ''}>${esc(tr('Любое подключение'))}</option>
              <option value="connected" ${f.connection === 'connected' ? 'selected' : ''}>${esc(tr('Подключён'))}</option>
              <option value="expired" ${f.connection === 'expired' ? 'selected' : ''}>${esc(tr('Истекло'))}</option>
              <option value="revoked" ${f.connection === 'revoked' ? 'selected' : ''}>${esc(tr('Отозвано'))}</option>
              <option value="not_connected" ${f.connection === 'not_connected' ? 'selected' : ''}>${esc(tr('Не подключён'))}</option>
            </select>
          </label>
          <label class="mcp-filter-item">
            <span>${esc(tr('Статус 2FA'))}</span>
            <select id="mcpEmpMfaFilter">
              <option value="all" ${f.mfa === 'all' ? 'selected' : ''}>${esc(tr('Любой статус 2FA'))}</option>
              <option value="enabled" ${f.mfa === 'enabled' ? 'selected' : ''}>${esc(tr('2FA включена'))}</option>
              <option value="disabled" ${f.mfa === 'disabled' ? 'selected' : ''}>${esc(tr('2FA не настроена'))}</option>
            </select>
          </label>
        </div>

        ${filtered.length ? `
          <div class="mcp-table-wrap">
            <table class="mcp-emp-table">
              <thead>
                <tr>
                  <th>${esc(tr('Сотрудник'))}</th>
                  <th>${esc(tr('Роль'))}</th>
                  <th>${esc(tr('Доступ MCP'))}</th>
                  <th>${esc(tr('Подключение'))}</th>
                  <th>${esc(tr('2FA'))}</th>
                  <th>${esc(tr('Выданные области'))}</th>
                  <th>${esc(tr('Последнее подключение / активность'))}</th>
                  ${canEdit ? `<th>${esc(tr('Управление'))}</th>` : ''}
                </tr>
              </thead>
              <tbody>
                ${filtered.map(e => {
                  const pm = policyModeMeta(e);
                  const eff = effectiveAccessMeta(e);
                  const cm = connectionStatusMeta(e.connectionStatus);
                  return `<tr data-mcp-emp-row="${e.userId}">
                    <td>
                      <div class="mcp-emp-cell">
                        ${ctx().avatarHtml({ id: e.userId, name: e.name, gender: e.gender, avatarVersion: e.avatarVersion })}
                        <div>
                          <strong>${esc(e.name)}</strong>
                          <div class="sub">${esc(e.email)}${e.department ? ` · ${esc(e.department)}` : ''}</div>
                        </div>
                      </div>
                    </td>
                    <td>${badge(roleLabel(e.role), 'b-mute')}</td>
                    <td>
                      <div class="mcp-stack-badges">
                        ${badge(tr(eff.label), eff.cls)}
                        ${badge(tr(pm.label), pm.cls)}
                      </div>
                    </td>
                    <td>
                      <div class="mcp-stack-badges">
                        ${badge(tr(cm.label), cm.cls)}
                        ${e.activeConnectionsCount > 0 ? `<small class="sub">${esc(tr('Активных'))}: ${e.activeConnectionsCount}</small>` : ''}
                      </div>
                    </td>
                    <td>${badge(e.mfaEnabled ? tr('Включена') : tr('Не настроена'), e.mfaEnabled ? 'b-ok' : 'b-warn')}</td>
                    <td>
                      <div class="mcp-scope-badges">
                        ${(e.grantedScopes?.length ? e.grantedScopes : []).map(sc => badge(sc, sc === 'pm.write' ? 'b-warn' : 'b-ok')).join('') || '<span class="muted">—</span>'}
                      </div>
                    </td>
                    <td class="sub">
                      <div>${esc(tr('Подкл.'))}: ${esc(formatStamp(e.lastConnectedAt))}</div>
                      <div>${esc(tr('Активн.'))}: ${esc(formatStamp(e.lastActivityAt))}</div>
                    </td>
                    ${canEdit ? `<td>
                      <div class="mcp-row-actions">
                        <button type="button" class="btn sm" data-mcp-edit-emp="${e.userId}">${esc(tr('Настроить'))}</button>
                        ${e.activeConnectionsCount > 0 ? `<button type="button" class="btn sm danger-ghost" data-mcp-revoke-user="${e.userId}">${esc(tr('Отозвать'))}</button>` : ''}
                      </div>
                    </td>` : ''}
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty">${esc(tr('Нет сотрудников, соответствующих выбранным фильтрам.'))}</div>`}
      </section>

      <section class="card mcp-card">
        <div class="mcp-card-head">
          <div>
            <h3>${esc(tr('Сессии и токены подключений'))} (${connections.length})</h3>
            <p class="sub">${esc(tr('Детальный список OAuth-подключений и персональных токенов с возможностью точечного отзыва.'))}</p>
          </div>
          <label class="mcp-check-inline">
            <input type="checkbox" id="mcpShowRevokedChk" ${uiState.showRevokedConnections ? 'checked' : ''}>
            <span>${esc(tr('Показывать отозванные'))}</span>
          </label>
        </div>
        ${connections.length ? `
          <div class="mcp-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>${esc(tr('Сотрудник'))}</th>
                  <th>${esc(tr('Клиент / тип'))}</th>
                  <th>${esc(tr('Статус'))}</th>
                  <th>${esc(tr('Области доступа'))}</th>
                  <th>${esc(tr('Создано'))}</th>
                  <th>${esc(tr('Последний запрос'))}</th>
                  <th>${esc(tr('Запросы'))}</th>
                  ${canEdit ? `<th>${esc(tr('Действия'))}</th>` : ''}
                </tr>
              </thead>
              <tbody>
                ${connections.map(c => {
                  const cm = connectionStatusMeta(c.status);
                  return `<tr>
                    <td><strong>${esc(c.userName || `#${c.userId}`)}</strong><div class="sub">${esc(c.userEmail || '')}</div></td>
                    <td>${esc(c.clientName || 'MCP')}${clientBadgeHtml(c)}<div class="sub">${esc(c.connectionType === 'personal_token' ? tr('Персональный токен') : 'OAuth 2.1')}</div></td>
                    <td>${badge(tr(cm.label), cm.cls)}${c.revokedReason ? `<div class="sub">${esc(c.revokedReason)}</div>` : ''}</td>
                    <td><div class="mcp-scope-badges">${(c.scopes || []).map(sc => badge(sc, sc === 'pm.write' ? 'b-warn' : 'b-ok')).join('') || '—'}</div></td>
                    <td class="sub">${esc(formatStamp(c.createdAt))}</td>
                    <td class="sub">${esc(formatStamp(c.lastRequestAt))}</td>
                    <td>${Number(c.totalRequests || 0)}</td>
                    ${canEdit ? `<td>${c.status !== 'revoked' ? `<button type="button" class="btn sm danger-ghost" data-mcp-revoke-conn="${c.id}">${esc(tr('Отозвать'))}</button>` : '<span class="muted">—</span>'}</td>` : ''}
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty">${esc(tr('Зарегистрированных подключений MCP нет.'))}</div>`}
      </section>
    `;
  }

  function renderTroubleshooterResult(emp, data) {
    if (!emp) {
      return `<div class="empty">${esc(tr('Выберите сотрудника, чтобы проверить причину возможного отказа в авторизации Claude AI / MCP.'))}</div>`;
    }
    const canEdit = isSuperAdmin();
    const settings = data.settings || {};
    const issues = [];
    if (!settings.enabled) {
      issues.push({
        cls: 'alert-bad',
        title: tr('MCP глобально отключён администратором'),
        desc: tr('Включите интеграцию во вкладке «Доступ и права», чтобы разрешить подключения.'),
      });
    }
    if (!emp.active || emp.accountStatus !== 'active') {
      issues.push({
        cls: 'alert-bad',
        title: tr('Учётная запись сотрудника неактивна'),
        desc: tr('Активируйте аккаунт сотрудника в разделе «Сотрудники и доступ».'),
      });
    }
    if (emp.effectiveReason === 'role_not_permitted') {
      issues.push({
        cls: 'alert-warn',
        title: tr('Для вашей роли подключение MCP отключено администратором'),
        desc: tr('Роль сотрудника не включена в глобальный список ролей MCP. Вы можете выдать индивидуальное разрешение (только чтение pm.read) без изменения его роли и без открытия MCP другим сотрудникам.'),
        canQuickAllow: canEdit && settings.enabled && emp.active && emp.accountStatus === 'active',
      });
    }
    if (emp.effectiveReason === 'individual_access_denied') {
      issues.push({
        cls: 'alert-bad',
        title: tr('Индивидуальный доступ MCP запрещён администратором'),
        desc: tr('Для этого сотрудника установлено индивидуальное правило «Запретить». Измените его в карточке прав сотрудника.'),
        canEditPolicy: canEdit,
      });
    }
    if (!emp.mfaEnabled) {
      issues.push({
        cls: 'alert-warn',
        title: tr('Не настроена обязательная 2FA'),
        desc: tr('Сотрудник должен включить двухфакторную аутентификацию (TOTP) в личных настройках безопасности SmartTech PM.'),
      });
    }
    if (!data.oauthStatus?.configured) {
      issues.push({
        cls: 'alert-bad',
        title: tr('Некорректная конфигурация OAuth / шифрования'),
        desc: tr('Проверьте APP_ORIGIN (HTTPS) и ключ шифрования DATA_ENCRYPTION_KEY в разделе «Настройка системы».'),
      });
    }

    if (!issues.length) {
      return `<div class="alert-banner alert-ok">
        <div>
          <strong>${esc(emp.name)} — ${esc(tr('Готов к подключению Claude AI / MCP'))}</strong>
          <div class="sub">${esc(tr('Доступные области'))}: ${(emp.effectiveScopes || []).map(sc => `<code>${esc(sc)}</code>`).join(', ') || '—'} · ${esc(tr('Лимит'))}: ${Number(settings.rateLimitPerMin || 60)} ${esc(tr('запр./мин'))}</div>
        </div>
      </div>`;
    }

    return `<div class="mcp-trouble-list">
      ${issues.map(iss => `<div class="alert-banner ${iss.cls} mcp-trouble-item">
        <div>
          <strong>${esc(iss.title)}</strong>
          <div class="sub">${esc(iss.desc)}</div>
        </div>
        <div class="mcp-trouble-actions">
          ${iss.canQuickAllow ? `<button type="button" class="btn sm primary" id="mcpQuickAllowBtn" data-user-id="${emp.userId}">${esc(tr('Разрешить индивидуально (pm.read)'))}</button>` : ''}
          ${iss.canEditPolicy ? `<button type="button" class="btn sm" data-mcp-edit-emp="${emp.userId}">${esc(tr('Изменить политику'))}</button>` : ''}
        </div>
      </div>`).join('')}
    </div>`;
  }

  function formatDiagnosticCheck(chk) {
    const m = chk.metrics || {};
    switch (chk.code) {
      case 'mcp_globally_disabled':
        return {
          title: tr('Глобальный статус Claude AI / MCP'),
          detail: m.enabled
            ? tr('Интеграция MCP включена на уровне системы.')
            : tr('Интеграция MCP глобально отключена администратором. Все попытки подключения будут отклонены.'),
          remediation: m.enabled ? '' : tr('Включите «Глобальный доступ MCP» на вкладке «Доступ и права».'),
        };
      case 'role_not_permitted': {
        const allowed = (m.allowedRoles || []).map(roleLabel).join(', ');
        const excluded = (m.excludedRoles || []).map(roleLabel).join(', ');
        return {
          title: tr('Права ролей MCP'),
          detail: !(m.allowedRoles || []).length
            ? tr('Ни одна роль не выбрана в глобальной политике; подключаться могут только сотрудники с индивидуальным разрешением.')
            : (excluded
              ? `${tr('Разрешённые роли')}: ${allowed}. ${tr('Ограничены по роли')}: ${excluded} (${Number(m.roleBlockedActiveUsers || 0)} · ${tr('Индивидуально разрешено')}: ${Number(m.individualAllowedUsers || 0)}).`
              : tr('Все роли приложения допущены к подключению MCP.')),
          remediation: excluded
            ? tr('Чтобы подключить конкретного сотрудника без изменения его роли и без открытия доступа всей роли, выдайте ему индивидуальное разрешение на вкладке «Подключения сотрудников».')
            : '',
        };
      }
      case 'individual_access_denied':
        return {
          title: tr('Индивидуальные ограничения сотрудников'),
          detail: Number(m.individualDeniedUsers || 0) > 0
            ? `${tr('Индивидуальный доступ MCP явно запрещён для сотрудников')}: ${Number(m.individualDeniedUsers || 0)}.`
            : tr('Нет сотрудников с индивидуальным запретом MCP.'),
          remediation: Number(m.individualDeniedUsers || 0) > 0
            ? tr('При необходимости измените индивидуальный статус сотрудника на вкладке «Подключения сотрудников».')
            : '',
        };
      case 'missing_2fa':
        return {
          title: tr('Обязательная 2FA (TOTP) для MCP'),
          detail: Number(m.authorizedMissingMfa || 0) > 0
            ? `${tr('Допущенные сотрудники без 2FA')}: ${Number(m.authorizedMissingMfa || 0)} / ${Number(m.authorizedReadyUsers || 0) + Number(m.authorizedMissingMfa || 0)}.`
            : `${tr('Все допущенные к MCP сотрудники имеют активную 2FA')}: ${Number(m.authorizedReadyUsers || 0)}.`,
          remediation: Number(m.authorizedMissingMfa || 0) > 0
            ? tr('Сотруднику необходимо включить 2FA в разделе «Настройки → Безопасность» (отключение 2FA для MCP запрещено политикой безопасности).')
            : '',
        };
      case 'oauth_configuration':
        return {
          title: tr('Конфигурация OAuth 2.1 и Discovery'),
          detail: m.oauthConfigured
            ? `${tr('OAuth 2.1 Discovery и PKCE S256 готовы')}: ${m.origin || ''}/mcp · ${tr('OAuth-клиенты')}: ${Number(m.oauthClientsCount || 0)} (Claude: ${Number(m.verifiedClaudeClients || 0)}).`
            : tr('Не настроен корректный HTTPS APP_URL или ключ шифрования DATA_ENCRYPTION_KEY.'),
          remediation: m.oauthConfigured ? '' : tr('Проверьте APP_URL (HTTPS) и DATA_ENCRYPTION_KEY в разделе «Настройка системы».'),
        };
      case 'expired_or_revoked_connections':
        return {
          title: tr('Истёкшие и отозванные подключения'),
          detail: `${tr('Активных')}: ${Number(m.active || 0)} · ${tr('Истекло')}: ${Number(m.expired || 0)} · ${tr('Отозвано')}: ${Number(m.revoked || 0)}.`,
          remediation: (Number(m.expired || 0) + Number(m.revoked || 0)) > 0
            ? tr('Отозванные и истёкшие токены не восстанавливаются автоматически; для повторного входа сотрудник должен заново авторизоваться в Claude.')
            : '',
        };
      case 'rate_limit_restrictions':
        return {
          title: tr('Лимиты частоты запросов MCP'),
          detail: (Number(m.rateLimitedBuckets || 0) > 0 || Number(m.rateLimitEvents24h || 0) > 0)
            ? `${tr('Зафиксированы срабатывания лимита')}: ${Number(m.rateLimitPerMin || 60)} ${tr('запр./мин')} · 24h: ${Number(m.rateLimitEvents24h || 0)}.`
            : `${tr('Лимит запросов')}: ${Number(m.rateLimitPerMin || 60)} ${tr('запр./мин')}. ${tr('Превышений не зафиксировано.')}`,
          remediation: (Number(m.rateLimitedBuckets || 0) > 0 || Number(m.rateLimitEvents24h || 0) > 0)
            ? tr('При необходимости скорректируйте лимит (10–1200 запр./мин) на вкладке «Доступ и права».')
            : '',
        };
      case 'database_configuration':
        return {
          title: tr('Схема и доступность таблиц MCP в БД'),
          detail: (!m.dbReadable || (m.missingTables || []).length > 0)
            ? `${tr('Отсутствуют таблицы MCP в БД')}: ${(m.missingTables || []).join(', ') || 'DB error'}.`
            : `${tr('Все таблицы MCP присутствуют и доступны')}: ${Number(m.totalTables || 7)}.`,
          remediation: (!m.dbReadable || (m.missingTables || []).length > 0)
            ? tr('Выполните миграцию базы данных (scripts/migrate.mjs) или проверьте подключение MySQL/MariaDB.')
            : '',
        };
      default:
        return {
          title: tr(chk.title || chk.code),
          detail: tr(chk.detail || ''),
          remediation: tr(chk.remediation || ''),
        };
    }
  }

  function renderDiagnosticsTab(data) {
    const diag = data.diagnostics || {};
    const checks = Array.isArray(diag.checks) ? diag.checks : [];
    const overallStatus = diag.overallStatus || 'healthy';
    const overallMeta = DIAG_STATUS_META[overallStatus] || DIAG_STATUS_META.healthy;
    const employees = data.employees || [];
    const selectedEmp = employees.find(e => String(e.userId) === String(uiState.selectedTroubleshootUserId))
      || employees.find(e => e.effectiveReason === 'role_not_permitted')
      || employees[0]
      || null;
    if (selectedEmp && !uiState.selectedTroubleshootUserId) {
      uiState.selectedTroubleshootUserId = String(selectedEmp.userId);
    }

    return `
      <div class="mcp-status-banner alert-banner ${overallStatus === 'critical' ? 'alert-bad' : (overallStatus === 'warning' ? 'alert-warn' : 'alert-ok')}">
        <div class="mcp-banner-main">
          <strong>${esc(tr('Диагностика Claude AI / MCP'))}: ${esc(tr(overallMeta.label))}</strong>
          <span class="sub">${esc(tr('Все проверки выполняются локально по базе данных и конфигурации — 0 внешних запросов к Nextcloud.'))}</span>
        </div>
        <div class="mcp-banner-actions">
          ${isSuperAdmin() ? `<button type="button" class="btn sm" data-act="nav" data-view="system/diagnostics">${esc(tr('Общая диагностика системы'))}</button>` : ''}
          <button type="button" class="btn sm primary" id="mcpRefreshDiagBtn">${esc(tr('Обновить диагностику'))}</button>
        </div>
      </div>

      <section class="card mcp-card">
        <div class="mcp-card-head">
          <div>
            <h3>${esc(tr('Проверка доступа конкретного сотрудника'))}</h3>
            <p class="sub">${esc(tr('Быстрая диагностика и устранение ошибки «Для вашей роли подключение MCP отключено администратором» без терминала и без смены роли.'))}</p>
          </div>
        </div>
        <div class="mcp-troubleshooter">
          <label class="mcp-filter-item">
            <span>${esc(tr('Выберите сотрудника'))}</span>
            <select id="mcpTroubleshootSelect">
              ${employees.map(e => `<option value="${e.userId}" ${String(e.userId) === String(uiState.selectedTroubleshootUserId) ? 'selected' : ''}>${esc(e.name)} (${esc(e.email)}) — ${esc(roleLabel(e.role))}</option>`).join('')}
            </select>
          </label>
          <div id="mcpTroubleshootOutput">
            ${renderTroubleshooterResult(selectedEmp, data)}
          </div>
        </div>
      </section>

      <div class="mcp-diag-grid">
        ${checks.map(chk => {
          const meta = DIAG_STATUS_META[chk.status] || DIAG_STATUS_META.healthy;
          const localized = formatDiagnosticCheck(chk);
          const jumpTarget = ['mcp_globally_disabled', 'role_not_permitted', 'rate_limit_restrictions'].includes(chk.code)
            ? 'access'
            : (['individual_access_denied', 'missing_2fa', 'expired_or_revoked_connections'].includes(chk.code) ? 'employees' : '');
          return `<article class="card mcp-diag-card is-${esc(chk.status || 'healthy')}" data-mcp-diag-key="${esc(chk.code)}">
            <div class="mcp-diag-head">
              <strong>${esc(localized.title)}</strong>
              ${badge(tr(meta.label), meta.cls)}
            </div>
            <p class="mcp-diag-summary">${esc(localized.detail)}</p>
            ${localized.remediation ? `<p class="sub mcp-diag-rec">${esc(localized.remediation)}</p>` : ''}
            ${jumpTarget ? `<div class="mcp-diag-foot"><button type="button" class="btn sm" data-mcp-jump="${jumpTarget}">${esc(jumpTarget === 'access' ? tr('Открыть «Доступ и права»') : tr('Открыть «Подключения сотрудников»'))}</button></div>` : ''}
          </article>`;
        }).join('')}
      </div>
    `;
  }

  function formatAuditDetails(details) {
    if (!details || typeof details !== 'object') return '—';
    const entries = Object.entries(details).filter(([, v]) => v !== null && v !== undefined && v !== '');
    if (!entries.length) return '—';
    return entries.slice(0, 6).map(([k, v]) => {
      const val = Array.isArray(v) ? v.join(', ') : (typeof v === 'object' ? JSON.stringify(v) : String(v));
      return `${k}: ${val}`;
    }).join(' · ');
  }

  function renderLogsTab(data) {
    const f = uiState.auditFilters;
    const employees = data.employees || [];
    const audit = uiState.auditData || { items: [], counters: {} };
    const counters = audit.counters || {};
    const items = Array.isArray(audit.items) ? audit.items : [];

    return `
      <div class="mcp-kpi-grid mcp-audit-stats">
        <div class="card mcp-kpi">
          <span class="sub">${esc(tr('Найдено событий'))}</span>
          <strong class="mcp-kpi-val">${Number(counters.totalEvents || 0)}</strong>
        </div>
        <div class="card mcp-kpi">
          <span class="sub">${esc(tr('Успешные подключения'))}</span>
          <strong class="mcp-kpi-val">${Number(counters.successfulConnections || 0)}</strong>
        </div>
        <div class="card mcp-kpi">
          <span class="sub">${esc(tr('Ошибки авторизации'))}</span>
          <strong class="mcp-kpi-val ${Number(counters.failedAuthorizations || 0) > 0 ? 'is-warn' : ''}">${Number(counters.failedAuthorizations || 0)}</strong>
        </div>
        <div class="card mcp-kpi">
          <span class="sub">${esc(tr('Изменения прав и отзывы'))}</span>
          <strong class="mcp-kpi-val">${Number(counters.permissionChanges || 0) + Number(counters.revocations || 0)}</strong>
          <small class="sub">${esc(tr('Права'))}: ${Number(counters.permissionChanges || 0)} · ${esc(tr('Отзывы'))}: ${Number(counters.revocations || 0)}</small>
        </div>
      </div>

      <section class="card mcp-card">
        <div class="mcp-card-head">
          <div>
            <h3>${esc(tr('Журнал активности и аудита MCP'))}</h3>
            <p class="sub">${esc(tr('Все секреты, токены доступа и пароли автоматически исключаются из записей журнала.'))}</p>
          </div>
        </div>

        <form id="mcpAuditFilterForm" class="mcp-filters">
          <label class="mcp-filter-item">
            <span>${esc(tr('Дата с'))}</span>
            <input type="date" name="dateFrom" value="${esc(f.dateFrom)}">
          </label>
          <label class="mcp-filter-item">
            <span>${esc(tr('Дата по'))}</span>
            <input type="date" name="dateTo" value="${esc(f.dateTo)}">
          </label>
          <label class="mcp-filter-item">
            <span>${esc(tr('Сотрудник'))}</span>
            <select name="userId">
              <option value="">${esc(tr('Все сотрудники'))}</option>
              ${employees.map(e => `<option value="${e.userId}" ${String(f.userId) === String(e.userId) ? 'selected' : ''}>${esc(e.name)} (${esc(e.email)})</option>`).join('')}
            </select>
          </label>
          <label class="mcp-filter-item">
            <span>${esc(tr('Тип события'))}</span>
            <select name="eventType">
              <option value="" ${!f.eventType ? 'selected' : ''}>${esc(tr('Все события MCP'))}</option>
              <option value="connections" ${f.eventType === 'connections' ? 'selected' : ''}>${esc(tr('Успешные подключения'))}</option>
              <option value="auth_failures" ${f.eventType === 'auth_failures' ? 'selected' : ''}>${esc(tr('Ошибки авторизации'))}</option>
              <option value="permissions" ${f.eventType === 'permissions' ? 'selected' : ''}>${esc(tr('Изменения прав и политик'))}</option>
              <option value="revocations" ${f.eventType === 'revocations' ? 'selected' : ''}>${esc(tr('Отзывы подключений'))}</option>
              <option value="tool_calls" ${f.eventType === 'tool_calls' ? 'selected' : ''}>${esc(tr('Вызовы инструментов MCP'))}</option>
            </select>
          </label>
          <label class="mcp-filter-item">
            <span>${esc(tr('Статус'))}</span>
            <select name="status">
              <option value="" ${!f.status ? 'selected' : ''}>${esc(tr('Все статусы'))}</option>
              <option value="success" ${f.status === 'success' ? 'selected' : ''}>${esc(tr('Успешно'))}</option>
              <option value="denied" ${f.status === 'denied' ? 'selected' : ''}>${esc(tr('Отказано'))}</option>
              <option value="failure" ${f.status === 'failure' ? 'selected' : ''}>${esc(tr('Ошибка'))}</option>
            </select>
          </label>
          <label class="mcp-filter-item mcp-filter-search">
            <span>${esc(tr('Поиск'))}</span>
            <input type="search" name="q" value="${esc(f.q)}" placeholder="${esc(tr('Событие, сотрудник или детали…'))}">
          </label>
          <div class="mcp-filter-actions">
            <button type="submit" class="btn sm primary" ${uiState.loadingAudit ? 'disabled' : ''}>${esc(tr('Применить'))}</button>
            <button type="button" class="btn sm" id="mcpAuditResetBtn">${esc(tr('Сбросить'))}</button>
          </div>
        </form>

        ${uiState.loadingAudit ? `<div class="empty">${esc(tr('Загрузка журнала аудита MCP…'))}</div>` : (
          items.length ? `
            <div class="mcp-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>${esc(tr('Дата и время'))}</th>
                    <th>${esc(tr('Сотрудник'))}</th>
                    <th>${esc(tr('Событие'))}</th>
                    <th>${esc(tr('Статус'))}</th>
                    <th>${esc(tr('Детали'))}</th>
                  </tr>
                </thead>
                <tbody>
                  ${items.map(it => {
                    const sm = AUDIT_STATUS_META[it.status] || { label: it.status || '—', cls: 'b-mute' };
                    return `<tr>
                      <td class="sub">${esc(formatStamp(it.createdAt))}</td>
                      <td>${it.userName ? `<strong>${esc(it.userName)}</strong><div class="sub">${esc(it.userEmail || '')}</div>` : '<span class="muted">—</span>'}</td>
                      <td><strong>${esc(tr(AUDIT_ACTION_LABELS[it.action] || it.action))}</strong><div class="sub"><code>${esc(it.action)}</code></div></td>
                      <td>${badge(tr(sm.label), sm.cls)}</td>
                      <td class="sub mcp-audit-details">${esc(formatAuditDetails(it.details))}</td>
                    </tr>`;
                  }).join('')}
                </tbody>
              </table>
            </div>
          ` : `<div class="empty">${esc(tr('Событий аудита MCP по выбранным фильтрам не найдено.'))}</div>`
        )}
      </section>
    `;
  }

  async function fetchAuditLogs() {
    const f = uiState.auditFilters;
    const qs = new URLSearchParams();
    if (f.dateFrom) qs.set('dateFrom', f.dateFrom);
    if (f.dateTo) qs.set('dateTo', f.dateTo);
    if (f.userId) qs.set('userId', f.userId);
    if (f.eventType) qs.set('eventType', f.eventType);
    if (f.status) qs.set('status', f.status);
    if (f.q) qs.set('q', f.q);
    qs.set('limit', '120');
    uiState.loadingAudit = true;
    try {
      uiState.auditData = await ctx().api('GET', `/api/admin/mcp/audit?${qs.toString()}`);
    } finally {
      uiState.loadingAudit = false;
    }
  }

  async function render(subTab, { isCurrentFn } = {}) {
    const { api, setHeader, go, toast } = ctx();
    const isCurrent = typeof isCurrentFn === 'function' ? isCurrentFn : () => true;
    const validTab = TABS.some(t => t.key === subTab) ? subTab : 'overview';
    uiState.activeTab = validTab;

    setHeader(tr('Claude AI / MCP'), `<button type="button" class="btn sm" id="mcpHeaderRefreshBtn">${esc(tr('Обновить'))}</button>`);
    const root = document.getElementById('view');
    if (!root) return;
    root.innerHTML = `<div class="mcp-admin-shell">${renderTabsHtml(validTab)}<div class="card mcp-card"><div class="empty">${esc(tr('Загрузка данных Claude AI / MCP…'))}</div></div></div>`;

    const paint = async ({ reloadOverview = false, reloadAudit = false } = {}) => {
      try {
        if (reloadOverview || !uiState.overview) {
          uiState.overview = await api('GET', '/api/admin/mcp/overview?includeRevoked=1');
        }
        if (validTab === 'logs' && (reloadAudit || !uiState.auditData)) {
          await fetchAuditLogs();
        }
      } catch (err) {
        if (!isCurrent()) return;
        root.innerHTML = `<div class="mcp-admin-shell">${renderTabsHtml(validTab)}<div class="alert-banner alert-bad">${esc(err?.message || tr('Не удалось загрузить панель управления Claude AI / MCP'))}</div></div>`;
        wireCommon(root, paint, isCurrent, go);
        return;
      }
      if (!isCurrent()) return;

      const data = uiState.overview;
      let bodyHtml = '';
      if (validTab === 'overview') bodyHtml = renderOverviewTab(data);
      else if (validTab === 'access') bodyHtml = renderAccessTab(data);
      else if (validTab === 'employees') bodyHtml = renderEmployeesTab(data);
      else if (validTab === 'diagnostics') bodyHtml = renderDiagnosticsTab(data);
      else if (validTab === 'logs') bodyHtml = renderLogsTab(data);

      root.innerHTML = `<div class="mcp-admin-shell" data-mcp-active-tab="${esc(validTab)}">${renderTabsHtml(validTab)}${bodyHtml}</div>`;
      wireCommon(root, paint, isCurrent, go);
      wireTabHandlers(root, data, validTab, paint, toast);
    };

    const headerRefreshBtn = document.getElementById('mcpHeaderRefreshBtn');
    if (headerRefreshBtn) {
      headerRefreshBtn.onclick = () => paint({ reloadOverview: true, reloadAudit: validTab === 'logs' });
    }

    await paint({ reloadOverview: true, reloadAudit: validTab === 'logs' });
  }

  function wireCommon(root, paint, isCurrent, go) {
    root.querySelectorAll('[data-mcp-tab]').forEach(btn => {
      btn.onclick = () => {
        if (!isCurrent()) return;
        const tab = btn.dataset.mcpTab;
        go(tab === 'overview' ? 'mcp' : `mcp/${tab}`);
      };
    });
    root.querySelectorAll('[data-mcp-jump]').forEach(btn => {
      btn.onclick = () => {
        if (!isCurrent()) return;
        const tab = btn.dataset.mcpJump;
        go(tab === 'overview' ? 'mcp' : `mcp/${tab}`);
      };
    });
  }

  function wireTabHandlers(root, data, validTab, paint, toast) {
    const { api } = ctx();

    // Overview: Copy URL + Admin Guide tabs & JSON copy
    const copyBtn = root.querySelector('#mcpCopyUrlBtn');
    if (copyBtn) {
      copyBtn.onclick = async () => {
        const ok = await copyText(data.endpointUrl);
        toast(ok ? tr('URL коннектора MCP скопирован') : tr('Не удалось скопировать URL'), !ok);
      };
    }
    root.querySelectorAll('[data-mcp-admin-guide]').forEach(btn => {
      btn.onclick = () => {
        const key = btn.getAttribute('data-mcp-admin-guide');
        root.querySelectorAll('[data-mcp-admin-guide]').forEach(b => {
          const active = b.getAttribute('data-mcp-admin-guide') === key;
          b.classList.toggle('primary', active);
          b.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        root.querySelectorAll('[data-mcp-admin-guide-panel]').forEach(p => {
          p.hidden = p.getAttribute('data-mcp-admin-guide-panel') !== key;
        });
      };
    });
    root.querySelectorAll('[data-mcp-admin-copy]').forEach(btn => {
      btn.onclick = async () => {
        const id = btn.getAttribute('data-mcp-admin-copy');
        const el = id ? root.querySelector(`#${id}`) : null;
        const ok = await copyText(el?.textContent || '');
        toast(ok ? tr('JSON-конфигурация скопирована') : tr('Не удалось скопировать JSON'), !ok);
      };
    });

    // Access & Permissions form
    const accessForm = root.querySelector('#mcpAccessForm');
    if (accessForm && isSuperAdmin()) {
      const resetBtn = root.querySelector('#mcpResetSettingsBtn');
      if (resetBtn) resetBtn.onclick = () => paint({ reloadOverview: false });

      accessForm.onsubmit = async ev => {
        ev.preventDefault();
        const enabled = Boolean(accessForm.querySelector('input[name="enabled"]')?.checked);
        const allowedRoles = [...accessForm.querySelectorAll('input[name="allowedRoles"]:checked')].map(i => i.value);
        const allowedScopes = [...accessForm.querySelectorAll('input[name="allowedScopes"]:checked')].map(i => i.value);
        const personalTokensEnabled = Boolean(accessForm.querySelector('input[name="personalTokensEnabled"]')?.checked);
        const rateLimitPerMin = Math.trunc(Number(accessForm.querySelector('input[name="rateLimitPerMin"]')?.value || 60));

        if (!allowedScopes.length) {
          toast(tr('Выберите хотя бы одну область доступа (рекомендуется pm.read)'), true);
          return;
        }
        if (!Number.isInteger(rateLimitPerMin) || rateLimitPerMin < 10 || rateLimitPerMin > 1200) {
          toast(tr('Лимит запросов должен быть от 10 до 1200 запросов в минуту'), true);
          return;
        }

        const performSave = async () => {
          const saveBtn = accessForm.querySelector('#mcpSaveSettingsBtn');
          if (saveBtn) saveBtn.disabled = true;
          try {
            await api('PUT', '/api/admin/mcp/settings', {
              enabled,
              allowedRoles,
              allowedScopes,
              personalTokensEnabled,
              rateLimitPerMin,
            });
            toast(tr('Политика Claude AI / MCP сохранена'), false);
            await paint({ reloadOverview: true });
          } catch (err) {
            toast(err?.message || tr('Не удалось сохранить политику MCP'), true);
            if (saveBtn) saveBtn.disabled = false;
          }
        };

        if (!enabled && data.settings?.enabled) {
          openConfirmDialog({
            title: 'Отключить Claude AI / MCP глобально?',
            message: 'Все новые и действующие подключения MCP будут немедленно заблокированы до повторного включения.',
            confirmLabel: 'Отключить MCP',
            danger: true,
            onConfirm: performSave,
          });
          return;
        }
        await performSave();
      };
    }

    // Department edit permission buttons (Access tab)
    root.querySelectorAll('[data-mcp-edit-dept]').forEach(btn => {
      btn.onclick = () => {
        const did = Number(btn.dataset.mcpEditDept);
        const dept = (data.departments || []).find(d => d.departmentId === did);
        if (!dept) return;
        openDepartmentAccessModal(dept, data, () => paint({ reloadOverview: true }));
      };
    });

    // Employee edit permission buttons (Access overrides table, Employees table, Diagnostics)
    root.querySelectorAll('[data-mcp-edit-emp]').forEach(btn => {
      btn.onclick = () => {
        const uid = Number(btn.dataset.mcpEditEmp);
        const emp = (data.employees || []).find(e => e.userId === uid);
        if (!emp) return;
        openEmployeeAccessModal(emp, data, () => paint({ reloadOverview: true }));
      };
    });

    // Revoke all connections for a user
    root.querySelectorAll('[data-mcp-revoke-user]').forEach(btn => {
      btn.onclick = () => {
        const uid = Number(btn.dataset.mcpRevokeUser);
        const emp = (data.employees || []).find(e => e.userId === uid);
        if (!emp) return;
        openConfirmDialog({
          title: 'Отозвать все подключения MCP сотрудника?',
          message: `${emp.name}: ${tr('Все активные OAuth-токены и персональные токены сотрудника будут немедленно аннулированы. Для продолжения работы потребуется повторное подключение.')}`,
          confirmLabel: 'Отозвать подключения',
          danger: true,
          onConfirm: async () => {
            await api('POST', `/api/admin/mcp/users/${uid}/revoke-all`, {});
            toast(tr('Активные подключения MCP отозваны'), false);
            await paint({ reloadOverview: true });
          },
        });
      };
    });

    // Revoke single connection
    root.querySelectorAll('[data-mcp-revoke-conn]').forEach(btn => {
      btn.onclick = () => {
        const cid = Number(btn.dataset.mcpRevokeConn);
        openConfirmDialog({
          title: 'Отозвать подключение MCP?',
          message: 'Выбранный OAuth-токен или персональный токен перестанет работать немедленно. Пользователю потребуется повторная авторизация.',
          confirmLabel: 'Отозвать',
          danger: true,
          onConfirm: async () => {
            await api('DELETE', `/api/mcp/connections/${cid}`);
            toast(tr('Подключение MCP отозвано'), false);
            await paint({ reloadOverview: true });
          },
        });
      };
    });

    // Employees filters
    if (validTab === 'employees') {
      const searchEl = root.querySelector('#mcpEmpSearch');
      const roleEl = root.querySelector('#mcpEmpRoleFilter');
      const deptEl = root.querySelector('#mcpEmpDeptFilter');
      const permEl = root.querySelector('#mcpEmpPermFilter');
      const connEl = root.querySelector('#mcpEmpConnFilter');
      const mfaEl = root.querySelector('#mcpEmpMfaFilter');
      const revokedChk = root.querySelector('#mcpShowRevokedChk');

      if (searchEl) {
        searchEl.oninput = () => {
          uiState.empFilters.q = searchEl.value;
          const pos = searchEl.selectionStart || searchEl.value.length;
          paint({ reloadOverview: false }).then(() => {
            const nextInput = root.querySelector('#mcpEmpSearch');
            if (nextInput) {
              nextInput.focus();
              try { nextInput.setSelectionRange(pos, pos); } catch { /* ignore */ }
            }
          });
        };
      }
      if (roleEl) roleEl.onchange = () => { uiState.empFilters.role = roleEl.value; paint({ reloadOverview: false }); };
      if (deptEl) deptEl.onchange = () => { uiState.empFilters.department = deptEl.value; paint({ reloadOverview: false }); };
      if (permEl) permEl.onchange = () => { uiState.empFilters.permission = permEl.value; paint({ reloadOverview: false }); };
      if (connEl) connEl.onchange = () => { uiState.empFilters.connection = connEl.value; paint({ reloadOverview: false }); };
      if (mfaEl) mfaEl.onchange = () => { uiState.empFilters.mfa = mfaEl.value; paint({ reloadOverview: false }); };
      if (revokedChk) revokedChk.onchange = () => { uiState.showRevokedConnections = revokedChk.checked; paint({ reloadOverview: false }); };
    }

    // Diagnostics tab
    if (validTab === 'diagnostics') {
      const refreshBtn = root.querySelector('#mcpRefreshDiagBtn');
      if (refreshBtn) refreshBtn.onclick = () => paint({ reloadOverview: true });

      const sel = root.querySelector('#mcpTroubleshootSelect');
      const out = root.querySelector('#mcpTroubleshootOutput');
      const wireQuickAllow = () => {
        const qaBtn = root.querySelector('#mcpQuickAllowBtn');
        if (qaBtn && isSuperAdmin()) {
          qaBtn.onclick = () => {
            const uid = Number(qaBtn.dataset.userId);
            const emp = (data.employees || []).find(e => e.userId === uid);
            if (!emp) return;
            openConfirmDialog({
              title: 'Выдать индивидуальный доступ MCP (только чтение)?',
              message: `${emp.name}: ${tr('Сотруднику будет разрешено подключение Claude AI / MCP с областью только чтения (pm.read) без изменения его роли и без открытия доступа другим сотрудникам.')}`,
              confirmLabel: 'Разрешить индивидуально',
              onConfirm: async () => {
                await api('PUT', `/api/admin/mcp/users/${uid}/permission`, {
                  policyMode: 'allow',
                  allowedScopes: ['pm.read'],
                });
                toast(tr('Индивидуальный доступ MCP (pm.read) выдан'), false);
                await paint({ reloadOverview: true });
              },
            });
          };
        }
        root.querySelectorAll('#mcpTroubleshootOutput [data-mcp-edit-emp]').forEach(btn => {
          btn.onclick = () => {
            const uid = Number(btn.dataset.mcpEditEmp);
            const emp = (data.employees || []).find(e => e.userId === uid);
            if (emp) openEmployeeAccessModal(emp, data, () => paint({ reloadOverview: true }));
          };
        });
      };

      if (sel && out) {
        sel.onchange = () => {
          uiState.selectedTroubleshootUserId = sel.value;
          const emp = (data.employees || []).find(e => String(e.userId) === String(sel.value));
          out.innerHTML = renderTroubleshooterResult(emp, data);
          wireQuickAllow();
        };
      }
      wireQuickAllow();
    }

    // Audit Logs tab
    if (validTab === 'logs') {
      const form = root.querySelector('#mcpAuditFilterForm');
      const resetBtn = root.querySelector('#mcpAuditResetBtn');
      if (form) {
        form.onsubmit = async ev => {
          ev.preventDefault();
          const fd = new FormData(form);
          uiState.auditFilters = {
            dateFrom: String(fd.get('dateFrom') || ''),
            dateTo: String(fd.get('dateTo') || ''),
            userId: String(fd.get('userId') || ''),
            eventType: String(fd.get('eventType') || ''),
            status: String(fd.get('status') || ''),
            q: String(fd.get('q') || '').trim(),
          };
          await paint({ reloadOverview: false, reloadAudit: true });
        };
      }
      if (resetBtn) {
        resetBtn.onclick = async () => {
          uiState.auditFilters = { dateFrom: '', dateTo: '', userId: '', eventType: '', status: '', q: '' };
          await paint({ reloadOverview: false, reloadAudit: true });
        };
      }
    }
  }

  window.SmartTechMcpAdmin = {
    init(injected) {
      deps = injected;
    },
    render,
  };
})();
