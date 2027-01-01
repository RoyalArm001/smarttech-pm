'use strict';

(() => {
  const fmtVer = raw => (window.SmartTechVersion?.format ? window.SmartTechVersion.format(raw) : String(raw ?? '').replace(/^v/i, ''));
  const fmtTag = raw => { const d = fmtVer(raw); return d ? `v${d}` : ''; };
  const initialBuild = document.querySelector('meta[name="app-build"]')?.content || '';
  const initialVersion = fmtVer(document.querySelector('meta[name="app-version"]')?.content || '');
  const GUARD_KEY = 'smarttech-pwa-reload-guard';
  const GUARD_TTL_MS = 120_000;
  const POLL_TS_KEY = 'smarttech-maint-poll-ts';
  const POLL_DATA_KEY = 'smarttech-maint-poll-data';
  const DISMISS_KEY = 'smarttech-upd-notice-dismissed';
  const IDLE_POLL_MS = 15_000;
  const ACTIVE_POLL_MS = 3_000;

  // Remove transient cache-bust query param after a completed PWA/app reload, preserving route hash & params.
  try {
    const curUrl = new URL(location.href);
    if (curUrl.searchParams.has('_app')) {
      curUrl.searchParams.delete('_app');
      history.replaceState(null, '', curUrl.pathname + (curUrl.searchParams.toString() ? '?' + curUrl.searchParams.toString() : '') + curUrl.hash);
    }
  } catch { /* ignore */ }

  function readReloadGuard() {
    try {
      const raw = sessionStorage.getItem(GUARD_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      if (Date.now() - Number(parsed.ts || 0) > GUARD_TTL_MS) {
        sessionStorage.removeItem(GUARD_KEY);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function clearReloadGuard() {
    try {
      sessionStorage.removeItem(GUARD_KEY);
      sessionStorage.removeItem('smarttech-reloaded-build');
      sessionStorage.removeItem('smarttech-sw-reloaded-build');
    } catch { /* ignore */ }
  }

  (() => {
    const guard = readReloadGuard();
    if (guard && ((initialBuild && guard.build === initialBuild) || (!initialBuild && initialVersion && guard.build === initialVersion))) {
      clearReloadGuard();
    }
  })();

  function canAutoReload(targetKey, { force = false } = {}) {
    if (force) return true;
    const key = String(targetKey || '');
    if (!key) return false;
    const guard = readReloadGuard();
    if (!guard || guard.build !== key) return true;
    return Number(guard.count || 0) < 1;
  }

  function markReloadAttempt(targetKey) {
    const key = String(targetKey || Date.now());
    try {
      const prev = readReloadGuard();
      const count = prev && prev.build === key ? Number(prev.count || 0) + 1 : 1;
      sessionStorage.setItem(GUARD_KEY, JSON.stringify({ build: key, count, ts: Date.now() }));
    } catch { /* ignore */ }
  }

  /**
   * Controlled randomized reload delay (1.5s .. 6.0s) so simultaneous employee sessions
   * do not overwhelm the server with a thundering-herd reload stampede after an update.
   */
  function computeReloadJitterMs(minMs = 1500, maxMs = 6000) {
    const lo = Math.max(0, Number(minMs) || 0);
    const hi = Math.max(lo, Number(maxMs) || lo);
    return lo + Math.floor(Math.random() * (hi - lo + 1));
  }

  async function waitForSwActivation(registration, timeoutMs = 2500) {
    if (!registration || !('serviceWorker' in navigator)) return;
    const waiting = registration.waiting || (registration.installing?.state === 'installed' ? registration.installing : null);
    if (!waiting) return;
    await new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        navigator.serviceWorker.removeEventListener('controllerchange', finish);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      navigator.serviceWorker.addEventListener('controllerchange', finish);
      try { waiting.postMessage({ type: 'SKIP_WAITING' }); } catch { finish(); }
    });
  }

  async function verifyReleaseReady(expectedBuild = '') {
    const readiness = await fetch('/api/v1/health', { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(5000) });
    if (!readiness.ok || !(await readiness.json()).ok) return null;
    const health = await fetch('/api/v1/client-version', { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(5000) });
    if (!health.ok) return null;
    const result = await health.json();
    if (!result?.revision || !result.version) return null;
    result.build = result.revision;
    if (expectedBuild && result.build && String(result.build) !== String(expectedBuild)) return null;
    return result;
  }

  function hasBlockingFallbackInput() {
    if (document.querySelector('dialog[open]:not(#maintenanceOverlay)')) return true;
    const active = document.activeElement;
    if (!active) return false;
    if (active.isContentEditable && String(active.textContent || '').trim()) return true;
    if (active.tagName === 'TEXTAREA' && String(active.value || '').trim()) return true;
    if (active.tagName === 'INPUT' && !['search', 'checkbox', 'radio', 'button', 'submit', 'reset', 'hidden'].includes(active.type) && String(active.value || '').trim()) {
      return true;
    }
    return false;
  }

  const tr = text => window.AppI18n?.translate(text) || text;
  const esc = text => String(text ?? '').replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[m]));

  // All 15 synchronized lifecycle labels + legacy maintenance phase labels
  const lifecycleLabels = {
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

  const phases = {
    preparing: 'Приостанавливаем работу и завершаем текущие запросы',
    checking: 'Проверяем обновление',
    backup: 'Создаём резервную копию',
    building: 'Подготавливаем файлы новой версии',
    staging: 'Подготавливаем файлы новой версии',
    migrating: 'Обновляем структуру данных',
    restarting: 'Перезапускаем приложение',
    verifying: 'Выполняем пост-диагностику обновления',
    rollback: 'Выполняется откат к предыдущей версии',
    ready: 'Обновление завершено',
    failed: 'Обновление не завершено. Рабочая версия сохранена.',
    reconnecting: 'Восстанавливаем соединение с сервером',
  };

  const pendingKey = 'smarttech-update-pending';
  let overlay, progress, detail, log, title, versionLine, noteEl, actionsEl, dismissBtn;
  let noticeEl = null;
  let countdownTickTimer = null;
  let pollTimer = null;
  let jitterReloadTimer = null;
  let busy = false;
  let inFlight = false;
  let reloading = false;
  let draftsSavedForCountdown = false;
  let lastEvent = '';
  let lastStatus = null;
  let serverTimeOffsetMs = 0;

  let bc = null;
  try {
    if (typeof BroadcastChannel === 'function') {
      bc = new BroadcastChannel('smarttech-maint-state');
      bc.onmessage = ev => {
        if (ev?.data?.type === 'status' && ev.data.status) {
          applyStatus(ev.data.status, { fromPeer: true });
        }
      };
    }
  } catch { /* optional */ }

  const recordPending = value => {
    try {
      if (value) sessionStorage.setItem(pendingKey, '1');
      else sessionStorage.removeItem(pendingKey);
    } catch { /* ignore */ }
  };

  const closeOverlay = () => {
    busy = false;
    recordPending(false);
    if (overlay?.open) overlay.close();
  };

  function getDismissedSignature() {
    try { return sessionStorage.getItem(DISMISS_KEY) || ''; } catch { return ''; }
  }

  function setDismissedSignature(sig) {
    try {
      if (sig) sessionStorage.setItem(DISMISS_KEY, sig);
      else sessionStorage.removeItem(DISMISS_KEY);
    } catch { /* ignore */ }
  }

  function hideGlobalNotice() {
    if (countdownTickTimer) {
      clearInterval(countdownTickTimer);
      countdownTickTimer = null;
    }
    if (noticeEl) noticeEl.hidden = true;
    draftsSavedForCountdown = false;
  }

  function ensureGlobalNotice() {
    if (noticeEl && noticeEl.isConnected) return noticeEl;
    noticeEl = document.createElement('section');
    noticeEl.id = 'globalUpdateNotice';
    noticeEl.className = 'global-upd-notice';
    noticeEl.setAttribute('role', 'status');
    noticeEl.setAttribute('aria-live', 'polite');
    noticeEl.hidden = true;
    document.body.append(noticeEl);
    return noticeEl;
  }

  function computeLocalRemainingSeconds(status) {
    if (status?.countdownEndsAt) {
      const endMs = Date.parse(status.countdownEndsAt);
      if (Number.isFinite(endMs)) {
        return Math.max(0, Math.ceil((endMs - (Date.now() + serverTimeOffsetMs)) / 1000));
      }
    }
    return Number.isFinite(Number(status?.remainingSeconds)) ? Math.max(0, Math.round(Number(status.remainingSeconds))) : 0;
  }

  let lastPollAttemptMs = 0;

  function renderGlobalNotice(status) {
    const ls = String(status?.lifecycleState || 'idle');
    const appEl = typeof document.getElementById === 'function' ? document.getElementById('app') : null;
    const isAuthenticatedUi = Boolean(appEl && !appEl.hidden);
    const showableStates = new Set([
      'new_version_available',
      'preparing_update',
      'update_scheduled',
      'countdown_active',
      'saving_work',
      'update_completed',
      'update_failed',
      'previous_version_restored',
    ]);
    if (!showableStates.has(ls) || status.active || !isAuthenticatedUi) {
      hideGlobalNotice();
      return;
    }
    const targetVer = status.completedVersion || status.targetVersion || status.version || '';
    const sig = `${ls}:${targetVer}:${status.scheduledFor || ''}:${status.completedAt || ''}`;
    const dismissible = !['countdown_active', 'saving_work'].includes(ls);
    if (dismissible && getDismissedSignature() === sig) {
      hideGlobalNotice();
      return;
    }

    const box = ensureGlobalNotice();
    box.hidden = false;
    box.dataset.state = ls;
    box.className = `global-upd-notice is-${ls.replace(/_/g, '-')}`;

    const verBadge = targetVer ? `<span class="global-upd-ver">${esc(tr('Версия'))}: <b>${esc(fmtTag(targetVer))}</b></span>` : '';
    let headline = tr('SmartTech PM — Обновление системы');
    let bodyHtml = '';
    let extraHtml = '';

    if (ls === 'countdown_active' || ls === 'saving_work') {
      if (!draftsSavedForCountdown) {
        draftsSavedForCountdown = true;
        try { window.SmartTechDrafts?.saveAll?.(); } catch { /* ignore */ }
      }
      const rem = computeLocalRemainingSeconds(status);
      const totalSec = Math.max(10, Number(status.countdownSeconds) || 30);
      const pct = Math.max(0, Math.min(100, Math.round(((totalSec - rem) / totalSec) * 100)));
      const postponeNote = status.postponeReason === 'active_operations'
        ? `<div class="global-upd-sub">${esc(tr('Установка временно отложена до завершения активных операций.'))}</div>`
        : (status.postponedCount > 0 ? `<div class="global-upd-sub">${esc(tr('Обновление было отложено администратором.'))}</div>` : '');
      bodyHtml = `
        <div class="global-upd-line">${esc(tr('Новая версия готова к установке.'))} ${verBadge}</div>
        <div class="global-upd-countdown">
          <span>${esc(tr('Обновление системы начнётся через'))}</span>
          <strong class="global-upd-timer" id="globalUpdTimer">${rem}</strong>
          <span>${esc(tr('сек.'))}</span>
        </div>
        <div class="global-upd-warn">${esc(tr('Пожалуйста, сохраните текущую работу.'))}</div>
        ${postponeNote}
        <progress class="global-upd-bar" id="globalUpdBar" max="100" value="${pct}" aria-label="${esc(tr('Обратный отсчёт до обновления'))}"></progress>
      `;
      if (!countdownTickTimer) {
        countdownTickTimer = setInterval(() => {
          if (!lastStatus || !['countdown_active', 'saving_work'].includes(String(lastStatus.lifecycleState || ''))) {
            clearInterval(countdownTickTimer);
            countdownTickTimer = null;
            return;
          }
          const left = computeLocalRemainingSeconds(lastStatus);
          const tot = Math.max(10, Number(lastStatus.countdownSeconds) || 30);
          const tEl = document.getElementById('globalUpdTimer');
          if (tEl) tEl.textContent = String(left);
          const bEl = document.getElementById('globalUpdBar');
          if (bEl) bEl.value = Math.max(0, Math.min(100, Math.round(((tot - left) / tot) * 100)));
          if (left <= 10 && box.dataset.state !== 'saving_work') {
            box.dataset.state = 'saving_work';
            box.className = 'global-upd-notice is-saving-work';
            try { window.SmartTechDrafts?.saveAll?.(); } catch { /* ignore */ }
          }
          if (left === 0) check({ force: true }).catch(() => {});
        }, 1000);
      }
    } else {
      if (countdownTickTimer) {
        clearInterval(countdownTickTimer);
        countdownTickTimer = null;
      }
      if (ls === 'new_version_available') {
        bodyHtml = `<div class="global-upd-line">${esc(tr('Новая версия готова к установке.'))} ${verBadge}</div>
          <div class="global-upd-sub">${esc(tr('Пожалуйста, сохраните текущую работу.'))}</div>`;
      } else if (ls === 'update_scheduled') {
        const when = status.scheduledFor ? new Date(status.scheduledFor).toLocaleString(window.AppI18n?.locale || undefined, { dateStyle: 'short', timeStyle: 'short' }) : '';
        bodyHtml = `<div class="global-upd-line">${esc(tr('Обновление запланировано'))}${when ? `: <b>${esc(when)}</b>` : ''}. ${verBadge}</div>
          <div class="global-upd-sub">${esc(tr('Пожалуйста, сохраните текущую работу.'))}</div>`;
      } else if (ls === 'preparing_update') {
        bodyHtml = `<div class="global-upd-line">${esc(tr('Подготовка обновления'))} ${verBadge}</div>
          <div class="global-upd-sub">${esc(tr('Работа системы продолжается; перед установкой появится обратный отсчёт.'))}</div>`;
      } else if (ls === 'update_completed') {
        headline = tr('Обновление завершено');
        const newVer = status.completedVersion || status.version || targetVer;
        bodyHtml = `<div class="global-upd-line">${esc(tr('Установлена новая версия'))}: <b>${esc(fmtTag(newVer))}</b></div>
          <div class="global-upd-sub">${esc(tr('Активы приложения будут безопасно обновлены без потери сессии.'))}</div>`;
        extraHtml = `<button type="button" class="btn sm primary" id="globalUpdRefreshNow">${esc(tr('Обновить сейчас'))}</button>`;
      } else if (ls === 'previous_version_restored') {
        headline = tr('Предыдущая рабочая версия восстановлена');
        const restVer = status.restoredVersion || status.currentVersion || initialVersion;
        bodyHtml = `<div class="global-upd-line">${esc(tr('Обновление не выполнено.'))} ${restVer ? `${esc(tr('Активная версия'))}: <b>${esc(fmtTag(restVer))}</b>` : ''}</div>
          <div class="global-upd-sub">${esc(tr('Учётные записи и данные сотрудников сохранены.'))}</div>`;
      } else if (ls === 'update_failed') {
        headline = tr('Обновление не выполнено');
        bodyHtml = `<div class="global-upd-line">${esc(tr('Предыдущая рабочая версия активна и сохранена без перезагрузки.'))}</div>`;
      }
    }

    box.innerHTML = `<div class="global-upd-inner">
      <div class="global-upd-head">
        <strong>${esc(headline)}</strong>
        <span class="global-upd-stage">${esc(tr(lifecycleLabels[ls] || ls))}</span>
      </div>
      <div class="global-upd-body">${bodyHtml}</div>
      ${(dismissible || extraHtml) ? `<div class="global-upd-actions">
        ${extraHtml}
        ${dismissible ? `<button type="button" class="btn sm" id="globalUpdDismiss">${esc(tr('Скрыть'))}</button>` : ''}
      </div>` : ''}
    </div>`;

    const dismissEl = box.querySelector('#globalUpdDismiss');
    if (dismissEl) {
      dismissEl.onclick = () => {
        setDismissedSignature(sig);
        hideGlobalNotice();
      };
    }
    const refreshBtn = box.querySelector('#globalUpdRefreshNow');
    if (refreshBtn) {
      refreshBtn.onclick = () => {
        try { window.SmartTechDrafts?.saveAll?.(); } catch { /* ignore */ }
        freshPage(status.build || status.completedVersion || status.version || Date.now(), { force: true });
      };
    }
  }

  function show(status) {
    hideGlobalNotice();
    if (!overlay) {
      overlay = document.createElement('dialog');
      overlay.id = 'maintenanceOverlay';
      overlay.className = 'maintenance-overlay';
      overlay.setAttribute('aria-labelledby', 'maintenanceTitle');
      overlay.setAttribute('aria-describedby', 'maintenanceDetail');
      overlay.innerHTML = '<div class="maintenance-card"><div class="maintenance-orbit" aria-hidden="true"><img src="/logo.svg" alt=""></div><h2 id="maintenanceTitle"></h2><div id="maintenanceVersion" class="sub"></div><p id="maintenanceDetail" role="status"></p><progress max="100" aria-label="Update progress"></progress><ol class="maintenance-log" aria-live="polite" aria-relevant="additions"></ol><small></small><div class="maintenance-actions" hidden><button type="button" class="btn sm" id="maintenanceDismiss"></button></div></div>';
      overlay.addEventListener('cancel', event => {
        if (!actionsEl?.hidden) closeOverlay();
        else event.preventDefault();
      });
      document.body.append(overlay);
      title = overlay.querySelector('h2');
      versionLine = overlay.querySelector('#maintenanceVersion');
      detail = overlay.querySelector('p');
      progress = overlay.querySelector('progress');
      log = overlay.querySelector('ol');
      noteEl = overlay.querySelector('small');
      actionsEl = overlay.querySelector('.maintenance-actions');
      dismissBtn = overlay.querySelector('#maintenanceDismiss');
      if (dismissBtn) {
        dismissBtn.textContent = tr('Закрыть');
        dismissBtn.onclick = closeOverlay;
      }
      noteEl.textContent = tr('После проверки автоматически откроется актуальная версия.');
    }
    const ls = String(status.lifecycleState || '');
    const phase = status.phase || 'preparing';
    const isRollback = ls === 'rollback_in_progress' || phase === 'rollback';
    const isRestored = ls === 'previous_version_restored';
    const isFailed = status.state === 'failed' || phase === 'failed' || ls === 'update_failed' || isRestored;
    busy = !isFailed;
    recordPending(!isFailed);
    if (!overlay.open) overlay.showModal();
    title.textContent = tr(
      isRestored ? 'Предыдущая рабочая версия восстановлена'
        : isRollback ? 'Выполняется откат к предыдущей версии'
          : isFailed ? 'Обновление не выполнено'
            : 'Обновляем систему'
    );
    if (versionLine) {
      const targetV = fmtTag(status.targetVersion);
      const curV = fmtTag(status.currentVersion || status.version);
      const parts = [];
      if (curV && targetV && curV !== targetV) parts.push(`${curV} → ${targetV}`);
      else if (targetV || curV) parts.push(targetV || curV);
      if (status.recoveryStatus && status.recoveryStatus !== 'none') {
        parts.push(`${tr('Восстановление')}: ${tr(status.recoveryStatus === 'restored' ? 'Предыдущая рабочая версия восстановлена' : status.recoveryStatus === 'in_progress' ? 'Выполняется откат к предыдущей версии' : 'Рабочая версия сохранена')}`);
      }
      versionLine.textContent = parts.join(' · ');
    }
    if (noteEl) {
      noteEl.textContent = tr(
        isFailed
          ? 'Предыдущая рабочая версия активна и сохранена без перезагрузки.'
          : 'После проверки автоматически откроется актуальная версия.'
      );
    }
    if (actionsEl) actionsEl.hidden = !isFailed;
    const progressValue = Math.max(0, Math.min(100, Number(status.progress) || 0));
    progress.value = progressValue;
    progress.setAttribute('aria-label', tr('Ход обновления'));
    const labelText = lifecycleLabels[ls] || phases[phase] || phases.preparing;
    detail.textContent = `${tr(labelText)} · ${progressValue}%`;
    progress.setAttribute('aria-valuetext', `${progressValue}%`);
    const eventId = `${status.id || ''}:${ls || phase}`;
    if (eventId !== lastEvent) {
      lastEvent = eventId;
      const item = document.createElement('li');
      const time = new Date().toLocaleTimeString(window.AppI18n?.locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      item.textContent = `${time} · ${tr(labelText)}`;
      log.append(item);
      while (log.children.length > 8) log.firstElementChild.remove();
      log.scrollTop = log.scrollHeight;
    }
  }

  async function freshPage(build, { force = false } = {}) {
    const targetKey = String(build || '');
    if (reloading) return false;
    if (targetKey && !canAutoReload(targetKey, { force })) return false;
    reloading = true;
    try {
      try { window.SmartTechDrafts?.saveAll?.(); } catch { /* ignore */ }
      if ('serviceWorker' in navigator) {
        const registration = await navigator.serviceWorker.getRegistration();
        if (registration) {
          registration.update().catch(() => {});
          await waitForSwActivation(registration, 2500);
          try { navigator.serviceWorker.controller?.postMessage({ type: 'PURGE_OLD_CACHES' }); } catch { /* ignore */ }
        }
      } else if ('caches' in window) {
        const names = await caches.keys().catch(() => []);
        await Promise.all(
          names
            .filter(name => /^(smarttech|smart-tech|workbox|pwa-shell)/i.test(name))
            .map(name => caches.delete(name).catch(() => {}))
        );
      }
      recordPending(false);
      markReloadAttempt(targetKey || Date.now());
      const url = new URL(location.href);
      url.searchParams.set('_app', targetKey || String(Date.now()));
      location.replace(url.href);
      return true;
    } catch {
      reloading = false;
      return false;
    }
  }

  function scheduleJitteredReload(targetKey, status) {
    if (reloading || jitterReloadTimer) return;
    if (!canAutoReload(targetKey, { force: false })) return;
    const delayMs = computeReloadJitterMs(1500, 6000);
    renderGlobalNotice({ ...status, lifecycleState: 'update_completed' });
    jitterReloadTimer = setTimeout(async () => {
      jitterReloadTimer = null;
      if (hasBlockingFallbackInput()) {
        // Never discard unsaved employee work; keep the "Refresh now" notice visible instead.
        return;
      }
      await freshPage(targetKey, { force: false });
    }, delayMs);
  }

  function nextPollDelayMs(status) {
    const ls = String(status?.lifecycleState || 'idle');
    const isUrgent = Boolean(
      busy
      || status?.active
      || ['countdown_active', 'saving_work', 'maintenance_mode', 'creating_backup', 'installing_update', 'migrating_database', 'restarting_application', 'post_update_diagnostics', 'rollback_in_progress', 'preparing_update'].includes(ls)
    );
    if (document.hidden && !busy) return IDLE_POLL_MS * 2;
    return isUrgent ? ACTIVE_POLL_MS : IDLE_POLL_MS;
  }

  function applyStatus(status, { fromPeer = false } = {}) {
    if (!status || typeof status !== 'object') return;
    lastStatus = status;
    if (status.serverTimeUtc) {
      const srvMs = Date.parse(status.serverTimeUtc);
      if (Number.isFinite(srvMs)) serverTimeOffsetMs = srvMs - Date.now();
    }
    const targetBuild = String(status.build || '');
    const targetVersion = fmtVer(status.version || '');
    const targetKey = targetBuild || targetVersion;
    const buildChanged = Boolean(targetBuild && initialBuild && targetBuild !== initialBuild);
    const versionChanged = Boolean(targetVersion && initialVersion && targetVersion !== initialVersion);
    const legacyNoMeta = Boolean(!initialBuild && !initialVersion && targetKey && canAutoReload(targetKey));

    const finishBroadcast = () => {
      if (!fromPeer) {
        try { bc?.postMessage({ type: 'status', status }); } catch { /* ignore */ }
        try {
          localStorage.setItem(POLL_TS_KEY, String(Date.now()));
          localStorage.setItem(POLL_DATA_KEY, JSON.stringify(status));
        } catch { /* ignore */ }
      }
    };

    if (status.active || status.ready === false) {
      show(status.ready === false ? { ...status, phase: 'restarting', lifecycleState: status.lifecycleState || 'restarting_application' } : status);
      finishBroadcast();
      return;
    }
    if (busy) {
      const ls = String(status.lifecycleState || '');
      if (status.state === 'failed' || status.phase === 'failed' || ls === 'update_failed' || ls === 'previous_version_restored') {
        show({ ...status, state: 'failed', phase: 'failed', progress: 100 });
        finishBroadcast();
        return;
      }
      return (async () => {
        const health = await verifyReleaseReady(targetBuild);
        if (!health) throw new Error('Application not ready');
        if (buildChanged || versionChanged || legacyNoMeta) {
          show({ ...status, phase: 'ready', lifecycleState: 'update_completed', progress: 100 });
          const delayMs = computeReloadJitterMs(800, 3500);
          await new Promise(r => setTimeout(r, delayMs));
          const reloaded = await freshPage(targetKey, { force: false });
          if (!reloaded) closeOverlay();
        } else {
          closeOverlay();
        }
        finishBroadcast();
      })();
    }
    if (status.state !== 'failed' && status.lifecycleState !== 'update_failed' && status.lifecycleState !== 'previous_version_restored' && (buildChanged || versionChanged || legacyNoMeta)) {
      return (async () => {
        const health = await verifyReleaseReady(targetBuild);
        if (!health) return;
        if (window.SmartTechPwaUpdate?.notifyAvailable) {
          window.SmartTechPwaUpdate.notifyAvailable({ build: targetBuild, version: targetVersion });
        }
        if (!hasBlockingFallbackInput() && canAutoReload(targetKey)) {
          scheduleJitteredReload(targetKey, { ...status, completedVersion: targetVersion || status.completedVersion });
        } else {
          renderGlobalNotice({ ...status, lifecycleState: 'update_completed', completedVersion: targetVersion || status.completedVersion });
        }
        finishBroadcast();
      })();
    }
    renderGlobalNotice(status);
    finishBroadcast();
  }

  async function check({ force = false } = {}) {
    if (inFlight || reloading) return;
    const minGap = Math.max(1500, Math.round(nextPollDelayMs(lastStatus) * 0.7));
    if (!force && !busy) {
      const dueMs = nextPollDelayMs(lastStatus);
      if (lastPollAttemptMs && (Date.now() - lastPollAttemptMs) < dueMs) return;
      try {
        const lastTs = Number(localStorage.getItem(POLL_TS_KEY) || 0);
        if (lastTs && (Date.now() - lastTs) < minGap) {
          lastPollAttemptMs = Date.now();
          const cached = JSON.parse(localStorage.getItem(POLL_DATA_KEY) || 'null');
          if (cached) {
            const p = applyStatus(cached, { fromPeer: true });
            if (p && typeof p.then === 'function') await p;
          }
          return;
        }
      } catch { /* ignore */ }
    }
    inFlight = true;
    lastPollAttemptMs = Date.now();
    try {
      const response = await fetch('/api/v1/maintenance', { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('Status unavailable');
      const status = await response.json();
      const pending = applyStatus(status, { fromPeer: false });
      if (pending && typeof pending.then === 'function') await pending;
    } catch {
      if (busy) show({ phase: 'reconnecting', lifecycleState: 'restarting_application' });
    } finally {
      inFlight = false;
    }
  }

  function ingestStatus(status) {
    if (!status || typeof status !== 'object') return;
    const p = applyStatus(status, { fromPeer: false });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  }

  window.SmartTechMaintenance = {
    check,
    observe: show,
    ingestStatus,
    getLastStatus: () => lastStatus,
    computeReloadJitterMs,
    freshPage,
    verifyReleaseReady,
    canAutoReload,
    clearReloadGuard,
    markReloadAttempt,
    waitForSwActivation,
    get active() { return busy; },
  };

  try { if (sessionStorage.getItem(pendingKey)) show({ phase: 'reconnecting', lifecycleState: 'restarting_application' }); } catch { /* ignore */ }
  pollTimer = setInterval(() => {
    if (document.hidden && !busy) {
      if (Date.now() - lastPollAttemptMs >= IDLE_POLL_MS * 2) check();
      return;
    }
    check();
  }, ACTIVE_POLL_MS);
  if (typeof pollTimer?.unref === 'function') pollTimer.unref();
  window.addEventListener('online', () => check({ force: true }));
  window.addEventListener('focus', () => check());
  window.addEventListener('pageshow', () => check({ force: true }));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  check({ force: true });
})();
