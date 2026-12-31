'use strict';

(() => {
  const tr = s => (window.AppI18n?.translate ? window.AppI18n.translate(s) : String(s ?? ''));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const STATUS_META = {
    completed: { label: 'Завершил', cls: 'b-ok' },
    in_progress: { label: 'В процессе', cls: 'b-warn' },
    skipped: { label: 'Пропустил', cls: 'b-mute' },
    not_started: { label: 'Не начинал', cls: 'b-bad' },
  };

  const ROLE_LABELS = {
    employee: 'Сотрудник',
    manager: 'Менеджер',
    hr: 'HR-менеджер',
    admin: 'Администратор',
    super_admin: 'Супер-администратор',
  };

  const STEP_LABELS = {
    welcome: 'Приветствие',
    appearance: 'Язык и оформление',
    template: 'Выбор шаблона',
    navigation: 'Навигация',
    dashboard: 'Виджеты обзора',
    tour: 'Интерактивный тур',
    complete: 'Завершение',
  };

  async function renderAdminOnboarding(container, { api, toast, fmtDateTime, setHeader }) {
    setHeader(tr('Онбординг и шаблоны по умолчанию'));
    container.innerHTML = `<div class="panel empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`;
    let data;
    try {
      data = await api('GET', '/api/admin/onboarding');
    } catch (err) {
      container.innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
      return;
    }

    const d = data.defaults;
    const s = data.summary;
    const wsUtil = window.SmartTechWorkspace;

    container.innerHTML = `
      <div class="tw-dash-strip">
        <div class="tw-dash-stat"><span>${esc(tr('Всего сотрудников'))}</span><b>${s.total}</b></div>
        <div class="tw-dash-stat is-ok"><span>${esc(tr('Завершили'))}</span><b>${s.completed}</b></div>
        <div class="tw-dash-stat is-warn"><span>${esc(tr('В процессе'))}</span><b>${s.inProgress}</b></div>
        <div class="tw-dash-stat is-mute"><span>${esc(tr('Пропустили'))}</span><b>${s.skipped}</b></div>
        <div class="tw-dash-stat is-bad"><span>${esc(tr('Не начинали'))}</span><b>${s.notStarted}</b></div>
      </div>

      <section class="panel">
        <div class="cl-head">
          <h2>${esc(tr('Политика онбординга и шаблоны по ролям'))}</h2>
          <span class="sub">${esc(tr('Не перезаписывает личные настройки действующих сотрудников.'))}</span>
        </div>
        <form id="obAdminForm" class="ws-admin-form">
          <label class="ob-switch-row">
            <input type="checkbox" name="onboardingEnabled" ${d.onboardingEnabled ? 'checked' : ''}>
            <span><b>${esc(tr('Включить онбординг для новых сотрудников'))}</b></span>
          </label>
          <div class="ws-studio-grid mt-8">
            ${Object.entries(ROLE_LABELS).map(([role, lbl]) => `
              <label>${esc(tr(lbl))}
                <select name="tpl_${role}">
                  ${(data.templates || []).map(t => `<option value="${t.id}" ${d.roleTemplates[role] === t.id ? 'selected' : ''}>${esc(tr(wsUtil?.TEMPLATE_META[t.id]?.label || t.label))}</option>`).join('')}
                </select>
              </label>`).join('')}
            <label>${esc(tr('Версия подсказок новых функций'))}
              <input type="number" name="featureHintsVersion" min="1" max="9999" value="${d.featureHintsVersion}">
            </label>
          </div>
          <div class="mt-12">
            <div class="sub mb-4"><b>${esc(tr('Разделы, видимые по умолчанию'))}</b></div>
            <div class="ob-chip-checks">
              ${(data.navSections || []).map(sec => `<label class="ob-chip-check"><input type="checkbox" name="defSec" value="${sec}" ${d.defaultVisibleSections.includes(sec) ? 'checked' : ''}><span>${esc(tr(wsUtil?.NAV_LABELS[sec] || sec))}</span></label>`).join('')}
            </div>
          </div>
          <div class="mt-12">
            <div class="sub mb-4"><b>${esc(tr('Встроенные фоны'))}</b></div>
            <div class="ob-chip-checks">
              ${(data.builtinBackgrounds || []).map(bg => `<label class="ob-chip-check"><input type="checkbox" name="defBg" value="${bg}" ${d.enabledBackgrounds.includes(bg) ? 'checked' : ''} ${bg === 'default' ? 'disabled checked' : ''}><span>${esc(tr(wsUtil?.BUILTIN_BG_LABELS[bg] || bg))}</span></label>`).join('')}
            </div>
          </div>
          <div class="mt-12">
            <div class="sub mb-4"><b>${esc(tr('Шаги онбординга (включён / обязателен)'))}</b></div>
            <div class="ws-nav-list">
              ${(data.onboardingSteps || []).map(st => {
                const locked = st === 'welcome' || st === 'complete';
                return `<div class="ws-nav-row">
                  <label class="ws-w-toggle"><input type="checkbox" name="enStep" value="${st}" ${d.enabledSteps.includes(st) ? 'checked' : ''} ${locked ? 'disabled checked' : ''}><span><b>${esc(tr(STEP_LABELS[st] || st))}</b></span></label>
                  <label class="ws-w-toggle"><input type="checkbox" name="mandStep" value="${st}" ${d.mandatorySteps.includes(st) ? 'checked' : ''} ${st === 'welcome' ? 'checked' : ''}><span class="sub">${esc(tr('Обязательный'))}</span></label>
                </div>`;
              }).join('')}
            </div>
          </div>
          <div class="hdr-actions mt-12 tw-end-actions">
            <button type="submit" class="btn primary">${esc(tr('Сохранить настройки по умолчанию'))}</button>
          </div>
        </form>
      </section>

      <section class="panel">
        <h2>${esc(tr('Статус онбординга сотрудников'))}</h2>
        <table>
          <tr>
            <th>${esc(tr('Сотрудник'))}</th>
            <th>${esc(tr('Роль'))}</th>
            <th>${esc(tr('Статус'))}</th>
            <th>${esc(tr('Шаблон'))}</th>
            <th>${esc(tr('Обновлено'))}</th>
            <th>${esc(tr('Действия'))}</th>
          </tr>
          ${(data.users || []).map(u => {
            const st = STATUS_META[u.onboardingStatus] || STATUS_META.not_started;
            return `<tr>
              <td><b>${esc(u.name)}</b><div class="sub">${esc(u.email)}${u.department ? ` · ${esc(u.department)}` : ''}</div></td>
              <td>${esc(tr(ROLE_LABELS[u.access] || u.access))}</td>
              <td><span class="badge ${st.cls}">${esc(tr(st.label))}</span>${u.onboardingStatus === 'in_progress' ? ` <span class="sub">(${u.currentStep}/7)</span>` : ''}</td>
              <td class="sub">${esc(tr(wsUtil?.TEMPLATE_META[u.recommendedTemplate]?.label || u.recommendedTemplate))}</td>
              <td class="sub">${u.completedAt ? esc(fmtDateTime(u.completedAt)) : (u.updatedAt ? esc(fmtDateTime(u.updatedAt)) : '—')}</td>
              <td>
                <div class="hdr-actions">
                  <button type="button" class="btn sm" data-ob-adm-restart="${u.id}">↺ ${esc(tr('Перезапустить онбординг'))}</button>
                  <button type="button" class="btn sm danger-ghost" data-ob-adm-reset="${u.id}">${esc(tr('Сбросить макет'))}</button>
                </div>
              </td>
            </tr>`;
          }).join('')}
        </table>
      </section>`;

    container.querySelector('#obAdminForm')?.addEventListener('submit', async ev => {
      ev.preventDefault();
      const f = ev.currentTarget;
      const roleTemplates = {};
      for (const r of Object.keys(ROLE_LABELS)) roleTemplates[r] = f.querySelector(`[name="tpl_${r}"]`)?.value || 'standard';
      const defaultVisibleSections = [...new Set([...f.querySelectorAll('[name="defSec"]:checked')].map(el => el.value))];
      const enabledBackgrounds = [...new Set(['default', ...[...f.querySelectorAll('[name="defBg"]:checked')].map(el => el.value)])];
      const enabledSteps = [...new Set(['welcome', ...[...f.querySelectorAll('[name="enStep"]:checked')].map(el => el.value), 'complete'])];
      const mandatorySteps = [...new Set([...f.querySelectorAll('[name="mandStep"]:checked')].map(el => el.value))];
      try {
        await api('PUT', '/api/admin/onboarding/defaults', {
          onboardingEnabled: Boolean(f.querySelector('[name="onboardingEnabled"]').checked),
          roleTemplates,
          defaultVisibleSections,
          enabledBackgrounds,
          enabledSteps,
          mandatorySteps,
          featureHintsVersion: Number(f.querySelector('[name="featureHintsVersion"]').value || 1),
        });
        toast(tr('Настройки онбординга сохранены'));
        renderAdminOnboarding(container, { api, toast, fmtDateTime, setHeader });
      } catch (err) { toast(err.message, true); }
    });

    container.querySelectorAll('[data-ob-adm-restart]').forEach(btn => {
      btn.onclick = async () => {
        try {
          await api('POST', `/api/admin/onboarding/users/${btn.dataset.obAdmRestart}/restart`, {});
          toast(tr('Онбординг перезапущен'));
          renderAdminOnboarding(container, { api, toast, fmtDateTime, setHeader });
        } catch (err) { toast(err.message, true); }
      };
    });

    container.querySelectorAll('[data-ob-adm-reset]').forEach(btn => {
      btn.onclick = async () => {
        if (!confirm(tr('Сбросить личные настройки рабочего пространства этого сотрудника к шаблону по умолчанию?'))) return;
        try {
          await api('POST', `/api/admin/onboarding/users/${btn.dataset.obAdmReset}/reset-workspace`, { confirm: true });
          toast(tr('Рабочее пространство сотрудника сброшено'));
          renderAdminOnboarding(container, { api, toast, fmtDateTime, setHeader });
        } catch (err) { toast(err.message, true); }
      };
    });
  }

  window.SmartTechOnboardingAdmin = {
    renderAdminOnboarding,
  };
})();
