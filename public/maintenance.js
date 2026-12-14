'use strict';

(() => {
  const initialBuild = document.querySelector('meta[name="app-build"]')?.content || '';
  const initialVersion = document.querySelector('meta[name="app-version"]')?.content || '';
  const GUARD_KEY = 'smarttech-pwa-reload-guard';
  const GUARD_TTL_MS = 120_000;

  // Remove transient cache-bust query param after a completed PWA/app reload, preserving the route hash and other params.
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

  // Once the target build is actually executing, clear the reload-loop guard so future deployments reload cleanly.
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
  const phases = {
    preparing: 'Приостанавливаем работу и завершаем текущие запросы',
    checking: 'Проверяем обновление',
    backup: 'Создаём резервную копию',
    building: 'Подготавливаем файлы новой версии',
    migrating: 'Обновляем структуру данных',
    restarting: 'Перезапускаем приложение',
    verifying: 'Проверяем готовность системы',
    ready: 'Обновление завершено',
    failed: 'Обновление не завершено. Рабочая версия сохранена.',
    reconnecting: 'Восстанавливаем соединение с сервером',
  };
  const pendingKey = 'smarttech-update-pending';
  let overlay, progress, detail, log, title, noteEl, actionsEl, dismissBtn, busy = false, inFlight = false, reloading = false;
  let lastEvent = '';
  const recordPending = value => { try { if (value) sessionStorage.setItem(pendingKey, '1'); else sessionStorage.removeItem(pendingKey); } catch { /* ignore */ } };
  const closeOverlay = () => {
    busy = false;
    recordPending(false);
    if (overlay?.open) overlay.close();
  };

  function show(status) {
    if (!overlay) {
      overlay = document.createElement('dialog');
      overlay.id = 'maintenanceOverlay';
      overlay.className = 'maintenance-overlay';
      overlay.setAttribute('aria-labelledby', 'maintenanceTitle');
      overlay.setAttribute('aria-describedby', 'maintenanceDetail');
      overlay.innerHTML = '<div class="maintenance-card"><div class="maintenance-orbit" aria-hidden="true"><img src="/logo.svg" alt=""></div><h2 id="maintenanceTitle"></h2><p id="maintenanceDetail" role="status"></p><progress max="100" aria-label="Update progress"></progress><ol class="maintenance-log" aria-live="polite" aria-relevant="additions"></ol><small></small><div class="maintenance-actions" hidden><button type="button" class="btn sm" id="maintenanceDismiss"></button></div></div>';
      overlay.addEventListener('cancel', event => {
        if (!actionsEl?.hidden) closeOverlay();
        else event.preventDefault();
      });
      document.body.append(overlay);
      title = overlay.querySelector('h2'); detail = overlay.querySelector('p');
      progress = overlay.querySelector('progress'); log = overlay.querySelector('ol');
      noteEl = overlay.querySelector('small');
      actionsEl = overlay.querySelector('.maintenance-actions');
      dismissBtn = overlay.querySelector('#maintenanceDismiss');
      if (dismissBtn) {
        dismissBtn.textContent = tr('Закрыть');
        dismissBtn.onclick = closeOverlay;
      }
      noteEl.textContent = tr('После проверки автоматически откроется актуальная версия.');
    }
    const phase = status.phase || 'preparing';
    const isFailed = status.state === 'failed' || phase === 'failed';
    busy = !isFailed;
    recordPending(!isFailed);
    if (!overlay.open) overlay.showModal();
    title.textContent = tr(isFailed ? 'Обновление не выполнено' : 'Обновляем систему');
    if (noteEl) {
      noteEl.textContent = tr(
        isFailed
          ? 'Предыдущая рабочая версия активна и сохранена без перезагрузки.'
          : 'После проверки автоматически откроется актуальная версия.'
      );
    }
    if (actionsEl) actionsEl.hidden = !isFailed;
    progress.value = Number(status.progress) || 0;
    progress.setAttribute('aria-label', tr('Ход обновления'));
    const progressValue = Math.max(0, Math.min(100, Number(status.progress) || 0));
    detail.textContent = `${tr(phases[phase] || phases.preparing)} · ${progressValue}%`;
    progress.setAttribute('aria-valuetext', `${progressValue}%`);
    const eventId = `${status.id || ''}:${phase}`;
    if (eventId !== lastEvent) {
      lastEvent = eventId;
      const item = document.createElement('li');
      const time = new Date().toLocaleTimeString(window.AppI18n?.locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      item.textContent = `${time} · ${tr(phases[phase] || phases.preparing)}`;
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

  async function check() {
    if (inFlight || reloading) return;
    inFlight = true;
    try {
      const response = await fetch('/api/v1/maintenance', { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('Status unavailable');
      const status = await response.json();
      const targetBuild = String(status.build || '');
      const targetVersion = String(status.version || '');
      const targetKey = targetBuild || targetVersion;
      const buildChanged = Boolean(targetBuild && initialBuild && targetBuild !== initialBuild);
      const versionChanged = Boolean(targetVersion && initialVersion && targetVersion !== initialVersion);
      const legacyNoMeta = Boolean(!initialBuild && !initialVersion && targetKey && canAutoReload(targetKey));
      if (status.active || !status.ready) {
        show(!status.ready ? { ...status, phase: 'restarting' } : status);
      } else if (busy) {
        if (status.state === 'failed' || status.phase === 'failed') {
          show({ ...status, state: 'failed', phase: 'failed', progress: 100 });
          return;
        }
        const health = await verifyReleaseReady(targetBuild);
        if (!health) throw new Error('Application not ready');
        if (buildChanged || versionChanged || legacyNoMeta) {
          show({ ...status, phase: 'ready', progress: 100 });
          const reloaded = await freshPage(targetKey, { force: false });
          if (!reloaded) closeOverlay();
        } else {
          closeOverlay();
        }
      } else if (status.state !== 'failed' && (buildChanged || versionChanged || legacyNoMeta)) {
        const health = await verifyReleaseReady(targetBuild);
        if (!health) return;
        if (window.SmartTechPwaUpdate?.notifyAvailable) {
          window.SmartTechPwaUpdate.notifyAvailable({ build: targetBuild, version: targetVersion });
        } else if (!hasBlockingFallbackInput() && canAutoReload(targetKey)) {
          await freshPage(targetKey);
        }
      }
    } catch {
      if (busy) show({ phase: 'reconnecting' });
    } finally { inFlight = false; }
  }

  window.SmartTechMaintenance = {
    check,
    observe: show,
    freshPage,
    verifyReleaseReady,
    canAutoReload,
    clearReloadGuard,
    markReloadAttempt,
    waitForSwActivation,
    get active() { return busy; },
  };
  try { if (sessionStorage.getItem(pendingKey)) show({ phase: 'reconnecting' }); } catch { /* ignore */ }
  setInterval(() => { if (!document.hidden || busy) check(); }, 2000);
  window.addEventListener('online', check);
  window.addEventListener('focus', check);
  window.addEventListener('pageshow', check);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  check();
})();
