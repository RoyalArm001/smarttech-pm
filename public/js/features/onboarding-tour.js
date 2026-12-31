'use strict';

(() => {
  const tr = s => (window.AppI18n?.translate ? window.AppI18n.translate(s) : String(s ?? ''));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let activeTourEl = null;
  let activeTourCleanup = null;
  let activeWizardDlg = null;

  function buildPlatformTourSteps({ canOpenView, isReviewer }) {
    const raw = [
      { id: 'mine', selector: '[data-view="mine"]', title: 'Мои задачи', body: 'Здесь собраны все задачи, в которых вы назначены исполнителем, соисполнителем или наблюдателем.', perm: () => canOpenView('mine') },
      { id: 'board', selector: '[data-view="board"]', title: 'Доска задач и выполнение', body: 'Нажмите на задачу, чтобы открыть компактное рабочее окно: при первом открытии задача автоматически перейдёт в статус «В работе».', perm: () => canOpenView('board') },
      { id: 'files_tags', selector: '[data-view="files"]', title: 'Файлы и необязательные теги', body: 'Загружайте файлы с устройства или платформы и добавляйте необязательные описания и теги. В задачах файлы группируются по сотрудникам.', perm: () => canOpenView('files') },
      { id: 'submit_work', selector: '#topActions', title: 'Отправка работы и комментарии', body: 'Оставьте комментарий, прикрепите результаты и нажмите «Отправить работу», чтобы уведомить проверяющего.', perm: () => true },
      ...(isReviewer ? [{ id: 'review', selector: '[data-view="board"]', title: 'Проверка результатов', body: 'Как руководитель или проверяющий, вы можете принимать работы, запрашивать доработку и завершать задачи.', perm: () => canOpenView('board') }] : []),
      { id: 'projects', selector: '[data-view="projects"]', title: 'Проекты', body: 'Просматривайте доступные проекты, сроки, участников и общий прогресс.', perm: () => canOpenView('projects') },
      { id: 'notifications', selector: '#notifBellBtn', title: 'Уведомления', body: 'Здесь появляются назначения задач, сдачи работ, комментарии и запросы на доработку. Нажмите, чтобы перейти прямо к задаче.', perm: () => true },
      { id: 'chat', selector: '[data-view="chat"]', title: 'Чат и Nextcloud', body: 'Общайтесь с командой и подключайте файлы Nextcloud через раздел «Чат» или «Интеграции».', perm: () => canOpenView('chat') },
      { id: 'support', selector: '[data-view="support"]', title: 'Техническая поддержка', body: 'Если возник вопрос или ошибка, отправьте обращение в службу поддержки прямо из системы.', perm: () => true },
      { id: 'settings', selector: '#settingsBtn', title: 'Личный профиль и настройки', body: 'Меняйте язык, тему, фон, виджеты, уведомления, 2FA и перезапускайте обучение в любой момент.', perm: () => true },
    ];
    return raw.filter(s => s.perm());
  }

  /** Reusable Spotlight Guided Tour highlighting actual visible interface elements. */
  function startTour(tourId, steps, { api, onComplete, onPause, onSkip } = {}) {
    stopTour();
    const list = (steps || []).filter(s => {
      const el = document.querySelector(s.selector);
      return Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    });
    if (!list.length) {
      onComplete?.(tourId);
      return;
    }

    let idx = 0;
    const overlay = document.createElement('div');
    overlay.className = 'ob-tour-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'false');
    overlay.innerHTML = `
      <div class="ob-tour-ring" aria-hidden="true"></div>
      <div class="ob-tour-card">
        <div class="ob-tour-head">
          <span class="badge b-mute" id="obTourProg">1 / ${list.length}</span>
          <button type="button" class="link" id="obTourSkip">${esc(tr('Пропустить'))}</button>
        </div>
        <h4 id="obTourTitle"></h4>
        <p id="obTourBody"></p>
        <div class="ob-tour-bar"><span id="obTourBarFill"></span></div>
        <div class="ob-tour-foot">
          <button type="button" class="btn sm" id="obTourPause">${esc(tr('Пауза'))}</button>
          <div class="hdr-actions">
            <button type="button" class="btn sm" id="obTourBack">${esc(tr('Назад'))}</button>
            <button type="button" class="btn sm primary" id="obTourNext">${esc(tr('Далее'))}</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    activeTourEl = overlay;

    const ring = overlay.querySelector('.ob-tour-ring');
    const card = overlay.querySelector('.ob-tour-card');

    const positionStep = () => {
      const st = list[idx];
      const target = document.querySelector(st.selector);
      overlay.querySelector('#obTourProg').textContent = `${idx + 1} / ${list.length}`;
      overlay.querySelector('#obTourTitle').textContent = tr(st.title);
      overlay.querySelector('#obTourBody').textContent = tr(st.body);
      overlay.querySelector('#obTourBarFill').style.width = `${Math.round(((idx + 1) / list.length) * 100)}%`;
      overlay.querySelector('#obTourBack').disabled = idx === 0;
      overlay.querySelector('#obTourNext').textContent = idx === list.length - 1 ? tr('Завершить') : tr('Далее');

      if (!target) return;
      try { target.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch {}
      const r = target.getBoundingClientRect();
      const pad = 6;
      ring.style.left = `${Math.max(4, r.left - pad)}px`;
      ring.style.top = `${Math.max(4, r.top - pad)}px`;
      ring.style.width = `${Math.max(24, r.width + pad * 2)}px`;
      ring.style.height = `${Math.max(24, r.height + pad * 2)}px`;

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const cw = Math.min(340, vw - 24);
      card.style.width = `${cw}px`;
      const placeBelow = r.bottom + 210 < vh;
      const top = placeBelow ? Math.min(vh - 190, r.bottom + 14) : Math.max(12, r.top - 185);
      const left = Math.max(12, Math.min(vw - cw - 12, r.left));
      card.style.top = `${top}px`;
      card.style.left = `${left}px`;
    };

    const finish = async kind => {
      window.removeEventListener('resize', positionStep);
      stopTour();
      if (kind === 'complete') {
        if (api && tourId) {
          api('PUT', '/api/me/onboarding', { seenTours: [tourId] }).catch(() => {});
        }
        onComplete?.(tourId);
      } else if (kind === 'pause') {
        onPause?.(tourId, idx);
      } else {
        onSkip?.(tourId);
      }
    };

    overlay.querySelector('#obTourBack').onclick = () => { if (idx > 0) { idx--; positionStep(); } };
    overlay.querySelector('#obTourNext').onclick = () => {
      if (idx < list.length - 1) { idx++; positionStep(); }
      else finish('complete');
    };
    overlay.querySelector('#obTourSkip').onclick = () => finish('skip');
    overlay.querySelector('#obTourPause').onclick = () => finish('pause');
    window.addEventListener('resize', positionStep);
    activeTourCleanup = () => window.removeEventListener('resize', positionStep);
    positionStep();
  }

  function stopTour() {
    if (activeTourCleanup) {
      activeTourCleanup();
      activeTourCleanup = null;
    }
    if (activeTourEl) {
      activeTourEl.remove();
      activeTourEl = null;
    }
  }

  /** Optional contextual first-visit module tip (never repeats once dismissed; never restarts full onboarding). */
  function maybeShowModuleHint(moduleKey, { selector, title, body, seenTours = [], api }) {
    if (!moduleKey || seenTours.includes(`hint:${moduleKey}`)) return;
    if (activeWizardDlg || activeTourEl) return;
    const el = document.querySelector(selector);
    if (!el || !el.getClientRects().length) return;
    const hintKey = `hint:${moduleKey}`;
    seenTours.push(hintKey);
    const toast = document.createElement('div');
    toast.className = 'ob-hint-toast';
    toast.innerHTML = `<div class="ob-hint-head"><b>💡 ${esc(tr(title))}</b><button type="button" class="link" aria-label="${esc(tr('Закрыть'))}">×</button></div>
      <div class="sub">${esc(tr(body))}</div>`;
    document.body.appendChild(toast);
    const close = () => {
      toast.remove();
      api?.('PUT', '/api/me/onboarding', { seenTours: [hintKey] }).catch(() => {});
    };
    toast.querySelector('button').onclick = close;
    setTimeout(() => { if (toast.isConnected) close(); }, 9000);
  }

  /* ==================== 7-Step New Employee Onboarding Wizard ==================== */
  async function openWizard(host, { startStep = 1, force = false } = {}) {
    const { S, api, toast, applyAllPrefs, canOpenView, onFinish } = host;
    if (!S?.me || S.setupMode) return;
    // Never interfere with mandatory password changes or mandatory 2FA setup!
    if (S.me.mustChangePassword || S.me.mfaSetupRequired) return;

    let data;
    try {
      data = await api('GET', '/api/me/workspace-config');
    } catch { return; }

    if (!force && data.onboardingEnabled === false) return;
    if (!force && ['completed', 'skipped'].includes(data.onboarding?.status)) return;

    if (activeWizardDlg) {
      try { activeWizardDlg.close(); } catch {}
      activeWizardDlg.remove();
      activeWizardDlg = null;
    }

    const wsUtil = window.SmartTechWorkspace;
    let draftPrefs = JSON.parse(JSON.stringify(data.preferences));
    let draftWs = JSON.parse(JSON.stringify(data.workspaceConfig));
    const recommended = data.recommendedTemplate || 'employee';
    const enabledSteps = Array.isArray(data.enabledSteps) && data.enabledSteps.length
      ? data.enabledSteps
      : ['welcome', 'appearance', 'template', 'navigation', 'dashboard', 'tour', 'complete'];
    const mandatory = new Set(data.mandatorySteps || ['welcome']);

    const ALL_STEPS = ['welcome', 'appearance', 'template', 'navigation', 'dashboard', 'tour', 'complete'];
    const activeSteps = ALL_STEPS.filter(s => enabledSteps.includes(s));
    let stepIdx = Math.max(0, Math.min(activeSteps.length - 1, startStep - 1));
    const completed = new Set(data.onboarding?.completedSteps || []);
    const skipped = new Set(data.onboarding?.skippedSteps || []);

    const dlg = document.createElement('dialog');
    dlg.id = 'obWizardDlg';
    dlg.className = 'ob-wizard-dlg';
    dlg.setAttribute('aria-label', tr('Знакомство с SmartTech PM'));
    document.body.appendChild(dlg);
    activeWizardDlg = dlg;

    const persistStep = async (status = 'in_progress') => {
      try {
        await api('PUT', '/api/me/onboarding', {
          status,
          currentStep: stepIdx + 1,
          completedSteps: [...completed],
          skippedSteps: [...skipped],
          recommendedTemplate: recommended,
        });
        if (S.me?.onboarding) {
          S.me.onboarding.status = status;
          S.me.onboarding.currentStep = stepIdx + 1;
        }
      } catch { /* ignore transient */ }
    };

    const savePrefsDraft = async () => {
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
          language: draftPrefs.language,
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
        S.me.backgroundVersion = Number(data.backgroundVersion || 0);
      }
      applyAllPrefs(r.preferences, r.workspaceConfig, Number(data.backgroundVersion || 0));
    };

    const closeWizard = async (mode = 'pause') => {
      if (mode === 'skip') {
        await persistStep('skipped');
        toast(tr('Настройку можно продолжить в разделе «Настройки → Рабочее пространство»'));
      } else if (mode === 'pause') {
        await persistStep('in_progress');
      }
      try { dlg.close(); } catch {}
      dlg.remove();
      if (activeWizardDlg === dlg) activeWizardDlg = null;
    };

    dlg._twRequestClose = () => closeWizard('pause');
    dlg.addEventListener('cancel', ev => {
      ev.preventDefault();
      closeWizard('pause');
    });

    const renderStep = () => {
      const stepKey = activeSteps[stepIdx];
      const allowedNav = data.availableNavSections || Object.keys(wsUtil?.NAV_LABELS || {});
      const allowedWidgets = data.availableWidgets || Object.keys(wsUtil?.WIDGET_META || {});
      const pct = Math.round(((stepIdx + 1) / activeSteps.length) * 100);
      const isMandatory = mandatory.has(stepKey);

      let bodyHtml = '';
      if (stepKey === 'welcome') {
        const ROLE_LBL = { employee: 'Сотрудник', manager: 'Менеджер', hr: 'HR-менеджер', admin: 'Администратор', super_admin: 'Супер-администратор' };
        bodyHtml = `<div class="ob-welcome">
          <div class="ob-hero-icon" aria-hidden="true">👋</div>
          <h2>${esc(tr('Добро пожаловать в SmartTech PM'))}, ${esc(S.me.name)}!</h2>
          <p class="sub">${esc(tr('За пару минут настроим язык, оформление, меню и обзор именно под вашу работу. Все параметры можно изменить позже в личных настройках.'))}</p>
          <div class="ob-pill-row">
            <span class="badge b-mute">${esc(tr('Роль'))}: ${esc(tr(ROLE_LBL[S.me.access] || S.me.access))}</span>
            <span class="badge b-ok">${esc(tr('Рекомендуемый шаблон'))}: ${esc(tr(wsUtil?.TEMPLATE_META[recommended]?.label || recommended))}</span>
          </div>
        </div>`;
      } else if (stepKey === 'appearance') {
        const scenicIds = (wsUtil?.SCENIC_BG_IDS || ['ararat-dawn', 'yerevan-horizon', 'alpine-waves', 'aurora-ribbons', 'geometric-glass', 'nordic-forest'])
          .filter(id => (data.builtinBackgrounds || []).includes(id));
        const allBgs = ['default', ...scenicIds, ...(data.builtinBackgrounds || []).filter(id => id !== 'default' && !scenicIds.includes(id)).slice(0, 4)];
        const bgVer = Number(data.backgroundVersion || 0);
        const fits = wsUtil?.BG_FIT_OPTIONS || [['cover', 'Заполнение'], ['contain', 'Вписать'], ['tile', 'Плитка']];
        const poss = wsUtil?.BG_POS_OPTIONS || [['center', 'Центр'], ['top', 'Верх'], ['bottom', 'Низ'], ['left', 'Слева'], ['right', 'Справа']];
        bodyHtml = `<div class="ob-step-stack">
          <h3>${esc(tr('Язык и оформление'))}</h3>
          <div class="ws-studio-grid">
            <label>${esc(tr('Язык интерфейса'))}
              <select id="obLangSel">
                <option value="am" ${draftPrefs.language === 'am' ? 'selected' : ''}>Հայերեն</option>
                <option value="ru" ${draftPrefs.language === 'ru' ? 'selected' : ''}>Русский</option>
                <option value="en" ${draftPrefs.language === 'en' ? 'selected' : ''}>English</option>
              </select>
            </label>
            <label>${esc(tr('Тема'))}
              <select id="obThemeSel">
                <option value="light" ${draftPrefs.theme === 'light' ? 'selected' : ''}>${esc(tr('Светлая'))}</option>
                <option value="dark" ${draftPrefs.theme === 'dark' ? 'selected' : ''}>${esc(tr('Тёмная'))}</option>
                <option value="system" ${draftPrefs.theme === 'system' ? 'selected' : ''}>${esc(tr('Как в системе'))}</option>
              </select>
            </label>
            <label>${esc(tr('Плотность'))}
              <select id="obDensSel">
                <option value="comfortable" ${draftPrefs.density === 'comfortable' ? 'selected' : ''}>${esc(tr('Обычная'))}</option>
                <option value="compact" ${draftPrefs.density === 'compact' ? 'selected' : ''}>${esc(tr('Компактная'))}</option>
              </select>
            </label>
            <label>${esc(tr('Размер шрифта'))}
              <select id="obFontSel">
                <option value="small" ${draftWs.fontSize === 'small' ? 'selected' : ''}>${esc(tr('Мелкий'))}</option>
                <option value="normal" ${draftWs.fontSize === 'normal' ? 'selected' : ''}>${esc(tr('Обычный'))}</option>
                <option value="large" ${draftWs.fontSize === 'large' ? 'selected' : ''}>${esc(tr('Крупный'))}</option>
              </select>
            </label>
          </div>
          ${wsUtil?.renderMiniWorkspacePreview ? wsUtil.renderMiniWorkspacePreview(draftWs, { bgVersion: bgVer, userName: S.me.name }) : ''}
          <div class="hdr-actions mt-4">
            <span class="sub"><b>${esc(tr('Фон приложения'))}</b></span>
            <label class="btn sm" for="obBgFileInp">${esc(tr(bgVer ? 'Заменить изображение' : 'Загрузить изображение'))}</label>
            <input type="file" id="obBgFileInp" accept="image/png,image/jpeg,image/webp" hidden>
            ${bgVer ? `<button type="button" class="btn sm danger-ghost" id="obBgRemoveBtn">${esc(tr('Удалить фон'))}</button>` : ''}
          </div>
          <div class="ws-bg-grid">
            ${allBgs.map(b => `<button type="button" class="ws-bg-tile ws-builtin-${b} ${(draftWs.background.type === 'builtin' && draftWs.background.value === b) || (b === 'default' && draftWs.background.type === 'default') ? 'is-active' : ''}" data-ob-bg="${b}"><span>${esc(tr(wsUtil?.BUILTIN_BG_LABELS[b] || b))}</span></button>`).join('')}
          </div>
          <div class="ws-bg-controls-grid">
            <label>${esc(tr('Масштабирование'))}
              <select id="obBgFitSel">
                ${fits.map(([k, l]) => `<option value="${k}" ${(draftWs.background.fit || 'cover') === k ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}
              </select>
            </label>
            <label>${esc(tr('Позиция изображения'))}
              <select id="obBgPosSel">
                ${poss.map(([k, l]) => `<option value="${k}" ${(draftWs.background.position || 'center') === k ? 'selected' : ''}>${esc(tr(l))}</option>`).join('')}
              </select>
            </label>
          </div>
          <div class="ws-bg-sliders">
            <label>${esc(tr('Яркость'))}: <b>${draftWs.background.brightness}%</b>
              <input type="range" id="obBgBright" min="60" max="140" value="${draftWs.background.brightness}">
            </label>
            <label>${esc(tr('Размытие'))}: <b>${draftWs.background.blur}px</b>
              <input type="range" id="obBgBlur" min="0" max="16" value="${draftWs.background.blur}">
            </label>
            <label>${esc(tr('Непрозрачность наложения'))}: <b>${draftWs.background.opacity}%</b>
              <input type="range" id="obBgOpacity" min="10" max="100" value="${draftWs.background.opacity}">
            </label>
          </div>
        </div>`;
      } else if (stepKey === 'template') {
        bodyHtml = `<div class="ob-step-stack">
          <h3>${esc(tr('Выберите шаблон рабочего пространства'))}</h3>
          <div class="ws-tpl-grid">
            ${(data.templates || []).map(t => `<button type="button" class="ws-tpl-card ${draftWs.template === t.id ? 'is-active' : ''}" data-ob-tpl="${t.id}">
              <div class="ws-tpl-top"><span>${wsUtil?.TEMPLATE_META[t.id]?.icon || '✨'} <b>${esc(tr(wsUtil?.TEMPLATE_META[t.id]?.label || t.label))}</b></span>
                ${t.id === recommended ? `<span class="badge b-ok">${esc(tr('Рекомендуем'))}</span>` : ''}</div>
              <div class="sub">${esc(tr(wsUtil?.TEMPLATE_META[t.id]?.desc || t.description))}</div>
            </button>`).join('')}
          </div>
        </div>`;
      } else if (stepKey === 'navigation') {
        bodyHtml = `<div class="ob-step-stack">
          <h3>${esc(tr('Личная навигация'))}</h3>
          <div class="sub">${esc(tr('Отметьте разделы, которые хотите видеть в боковом меню. Скрытые всегда можно вернуть в настройках.'))}</div>
          <div class="ob-check-grid">
            ${allowedNav.map(id => {
              const vis = !draftWs.navigation.hidden.includes(id);
              return `<label class="ob-check-card"><input type="checkbox" data-ob-nav="${id}" ${vis ? 'checked' : ''}><span><b>${esc(tr(wsUtil?.NAV_LABELS[id] || id))}</b></span></label>`;
            }).join('')}
          </div>
        </div>`;
      } else if (stepKey === 'dashboard') {
        bodyHtml = `<div class="ob-step-stack">
          <h3>${esc(tr('Виджеты на главной странице'))}</h3>
          <div class="sub">${esc(tr('Выберите блоки для вашего обзора — позже их можно переставлять перетаскиванием.'))}</div>
          <div class="ob-check-grid">
            ${draftWs.dashboardLayout.widgets.filter(w => allowedWidgets.includes(w.id)).map(w =>
              `<label class="ob-check-card"><input type="checkbox" data-ob-wid="${w.id}" ${w.visible ? 'checked' : ''}><span><b>${wsUtil?.WIDGET_META[w.id]?.icon || ''} ${esc(tr(wsUtil?.WIDGET_META[w.id]?.label || w.id))}</b><div class="sub">${esc(tr(wsUtil?.WIDGET_META[w.id]?.desc || ''))}</div></span></label>`
            ).join('')}
          </div>
        </div>`;
      } else if (stepKey === 'tour') {
        const steps = buildPlatformTourSteps({ canOpenView, isReviewer: ['super_admin', 'admin', 'manager'].includes(S.me.access) });
        bodyHtml = `<div class="ob-welcome">
          <div class="ob-hero-icon" aria-hidden="true">🧭</div>
          <h3>${esc(tr('Интерактивное знакомство с интерфейсом'))}</h3>
          <p class="sub">${esc(tr('Короткий тур покажет реальные элементы интерфейса, доступные именно вашей роли'))} (${steps.length}).</p>
          <button type="button" class="btn primary mt-8" id="obLaunchTourBtn">▶ ${esc(tr('Начать интерактивный тур'))}</button>
        </div>`;
      } else if (stepKey === 'complete') {
        const visNavCnt = allowedNav.filter(id => !draftWs.navigation.hidden.includes(id)).length;
        const visWidCnt = draftWs.dashboardLayout.widgets.filter(w => allowedWidgets.includes(w.id) && w.visible).length;
        bodyHtml = `<div class="ob-welcome">
          <div class="ob-hero-icon" aria-hidden="true">🎉</div>
          <h3>${esc(tr('Ваше рабочее пространство готово!'))}</h3>
          <div class="ob-summary-grid">
            <div class="tw-meta-item"><span>${esc(tr('Шаблон'))}</span><b>${esc(tr(wsUtil?.TEMPLATE_META[draftWs.template]?.label || draftWs.template))}</b></div>
            <div class="tw-meta-item"><span>${esc(tr('Язык / Тема'))}</span><b>${draftPrefs.language.toUpperCase()} · ${esc(tr(draftPrefs.theme === 'dark' ? 'Тёмная' : draftPrefs.theme === 'light' ? 'Светлая' : 'Как в системе'))}</b></div>
            <div class="tw-meta-item"><span>${esc(tr('Разделы меню'))}</span><b>${visNavCnt}</b></div>
            <div class="tw-meta-item"><span>${esc(tr('Виджеты обзора'))}</span><b>${visWidCnt}</b></div>
          </div>
        </div>`;
      }

      dlg.innerHTML = `<div class="ob-wiz-shell">
        <div class="ob-wiz-head">
          <div>
            <div class="sub">${esc(tr('Настройка рабочего места'))} · ${stepIdx + 1} / ${activeSteps.length}</div>
            <div class="ob-wiz-bar"><span></span></div>
          </div>
        </div>
        <div class="ob-wiz-body">${bodyHtml}</div>
        <div class="ob-wiz-foot">
          <div class="hdr-actions">
            ${!isMandatory ? `<button type="button" class="btn sm" id="obSkipAllBtn">${esc(tr('Пропустить'))}</button>` : ''}
            <button type="button" class="btn sm" id="obPauseBtn">${esc(tr('Продолжить позже'))}</button>
          </div>
          <div class="hdr-actions">
            <button type="button" class="btn sm" id="obPrevBtn" ${stepIdx === 0 ? 'disabled' : ''}>← ${esc(tr('Назад'))}</button>
            <button type="button" class="btn primary" id="obNextBtn">${stepKey === 'complete' ? esc(tr('Сохранить и начать работу')) : `${esc(tr('Далее'))} →`}</button>
          </div>
        </div>
      </div>`;

      // Bind dynamic step width cleanly without inline style violation fallback
      const barFill = dlg.querySelector('.ob-wiz-bar > span');
      if (barFill) { barFill.removeAttribute('style'); barFill.style.width = `${pct}%`; }

      // Bind step inputs
      const syncObPreview = () => {
        wsUtil?.applyWorkspacePrefs(draftWs, Number(data.backgroundVersion || 0));
        const pvEl = dlg.querySelector('.ws-live-preview');
        if (pvEl) wsUtil?.applyPreviewElement?.(pvEl, draftWs.background, { bgVersion: Number(data.backgroundVersion || 0) });
      };
      syncObPreview();

      dlg.querySelector('#obLangSel')?.addEventListener('change', e => {
        draftPrefs.language = e.target.value;
        window.AppI18n?.setLanguage(e.target.value);
        renderStep();
      });
      dlg.querySelector('#obThemeSel')?.addEventListener('change', e => {
        draftPrefs.theme = e.target.value;
        window.AppI18n?.setTheme(e.target.value);
        syncObPreview();
      });
      dlg.querySelector('#obDensSel')?.addEventListener('change', e => {
        draftPrefs.density = e.target.value;
        window.AppI18n?.setLayout('density', e.target.value);
      });
      dlg.querySelector('#obFontSel')?.addEventListener('change', e => {
        draftWs.fontSize = e.target.value;
        syncObPreview();
      });
      dlg.querySelectorAll('[data-ob-bg]').forEach(b => b.onclick = () => {
        const bg = b.dataset.obBg;
        draftWs.background.type = bg === 'default' ? 'default' : 'builtin';
        draftWs.background.value = bg;
        syncObPreview();
        renderStep();
      });
      dlg.querySelector('#obBgFileInp')?.addEventListener('change', async e => {
        const f = e.target.files?.[0];
        e.target.value = '';
        if (!f || !wsUtil?.prepareBackgroundImage) return;
        try {
          const payload = await wsUtil.prepareBackgroundImage(f);
          const res = await api('PUT', '/api/me/background', payload);
          data.backgroundVersion = Number(res.backgroundVersion || 1);
          draftWs.background = { ...draftWs.background, ...res.background, version: data.backgroundVersion };
          if (S.me) { S.me.backgroundVersion = data.backgroundVersion; S.me.workspaceConfig = JSON.parse(JSON.stringify(draftWs)); }
          toast(tr('Фон обновлён'));
          renderStep();
        } catch (err) { toast(err.message, true); }
      });
      dlg.querySelector('#obBgRemoveBtn')?.addEventListener('click', async () => {
        try {
          const res = await api('DELETE', '/api/me/background');
          data.backgroundVersion = 0;
          draftWs.background = { ...draftWs.background, ...res.background, version: 0 };
          if (S.me) { S.me.backgroundVersion = 0; S.me.workspaceConfig = JSON.parse(JSON.stringify(draftWs)); }
          toast(tr('Фон удалён'));
          renderStep();
        } catch (err) { toast(err.message, true); }
      });
      dlg.querySelector('#obBgFitSel')?.addEventListener('change', e => {
        draftWs.background.fit = e.target.value;
        syncObPreview();
      });
      dlg.querySelector('#obBgPosSel')?.addEventListener('change', e => {
        draftWs.background.position = e.target.value;
        syncObPreview();
      });
      ['obBgBright', 'obBgBlur', 'obBgOpacity'].forEach(id => {
        const el = dlg.querySelector(`#${id}`);
        if (!el) return;
        el.addEventListener('input', () => {
          const key = id === 'obBgBright' ? 'brightness' : (id === 'obBgBlur' ? 'blur' : 'opacity');
          draftWs.background[key] = Number(el.value);
          const b = el.closest('label')?.querySelector('b');
          if (b) b.textContent = id === 'obBgBlur' ? `${el.value}px` : `${el.value}%`;
          syncObPreview();
        });
      });
      dlg.querySelectorAll('[data-ob-tpl]').forEach(b => b.onclick = () => {
        const tpl = (data.templates || []).find(x => x.id === b.dataset.obTpl);
        if (!tpl) return;
        draftWs.template = tpl.id;
        draftWs.sidebarMode = tpl.sidebarMode || 'expanded';
        draftPrefs.density = tpl.density || 'comfortable';
        draftPrefs.startView = tpl.startView || 'dashboard';
        if (tpl.id !== 'custom') {
          draftWs.navigation.order = [...(tpl.navOrder || allowedNav)];
          draftWs.navigation.hidden = [...(tpl.navHidden || [])];
          draftWs.navigation.pinned = [...(tpl.navPinned || [])];
          draftWs.dashboardLayout.widgets = JSON.parse(JSON.stringify(tpl.widgets || draftWs.dashboardLayout.widgets));
        }
        renderStep();
      });
      dlg.querySelectorAll('[data-ob-nav]').forEach(cb => cb.onchange = () => {
        const id = cb.dataset.obNav;
        if (cb.checked) draftWs.navigation.hidden = draftWs.navigation.hidden.filter(x => x !== id);
        else if (!draftWs.navigation.hidden.includes(id)) draftWs.navigation.hidden.push(id);
      });
      dlg.querySelectorAll('[data-ob-wid]').forEach(cb => cb.onchange = () => {
        const item = draftWs.dashboardLayout.widgets.find(w => w.id === cb.dataset.obWid);
        if (item) item.visible = cb.checked;
      });
      dlg.querySelector('#obLaunchTourBtn')?.addEventListener('click', async () => {
        await savePrefsDraft().catch(() => {});
        try { dlg.close(); } catch {}
        const steps = buildPlatformTourSteps({ canOpenView, isReviewer: ['super_admin', 'admin', 'manager'].includes(S.me.access) });
        startTour('onboarding_main_tour', steps, {
          api,
          onComplete: () => {
            completed.add('tour');
            stepIdx = Math.min(activeSteps.length - 1, stepIdx + 1);
            if (window.SmartTechDialog?.showModal) window.SmartTechDialog.showModal(dlg);
            else dlg.showModal();
            renderStep();
          },
          onSkip: () => {
            skipped.add('tour');
            stepIdx = Math.min(activeSteps.length - 1, stepIdx + 1);
            if (window.SmartTechDialog?.showModal) window.SmartTechDialog.showModal(dlg);
            else dlg.showModal();
            renderStep();
          },
          onPause: () => {
            persistStep('in_progress');
            dlg.remove();
            if (activeWizardDlg === dlg) activeWizardDlg = null;
          },
        });
      });

      dlg.querySelector('#obPauseBtn')?.addEventListener('click', () => closeWizard('pause'));
      dlg.querySelector('#obSkipAllBtn')?.addEventListener('click', () => closeWizard('skip'));
      dlg.querySelector('#obPrevBtn')?.addEventListener('click', () => {
        if (stepIdx > 0) { stepIdx--; renderStep(); persistStep('in_progress'); }
      });
      dlg.querySelector('#obNextBtn')?.addEventListener('click', async () => {
        completed.add(stepKey);
        if (stepKey === 'complete') {
          try {
            await savePrefsDraft();
            await persistStep('completed');
            try { dlg.close(); } catch {}
            dlg.remove();
            if (activeWizardDlg === dlg) activeWizardDlg = null;
            toast(tr('Рабочее пространство настроено!'));
            onFinish?.(draftPrefs, draftWs);
          } catch (err) { toast(err.message, true); }
        } else {
          stepIdx = Math.min(activeSteps.length - 1, stepIdx + 1);
          renderStep();
          persistStep('in_progress');
        }
      });
    };

    renderStep();
    if (window.SmartTechDialog?.showModal) window.SmartTechDialog.showModal(dlg);
    else dlg.showModal();
    persistStep('in_progress');
  }

  window.SmartTechOnboarding = {
    openWizard,
    startTour,
    stopTour,
    maybeShowModuleHint,
    buildPlatformTourSteps,
  };
})();
