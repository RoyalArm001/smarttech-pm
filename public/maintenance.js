'use strict';

(() => {
  const initialBuild = document.querySelector('meta[name="app-build"]')?.content || '';
  const initialVersion = document.querySelector('meta[name="app-version"]')?.content || '';
  // Remove transient cache-bust query param after a completed PWA/app reload, preserving the route hash.
  try {
    const curUrl = new URL(location.href);
    if (curUrl.searchParams.has('_app')) {
      curUrl.searchParams.delete('_app');
      history.replaceState(null, '', curUrl.pathname + (curUrl.searchParams.toString() ? '?' + curUrl.searchParams.toString() : '') + curUrl.hash);
    }
  } catch { /* ignore */ }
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
    failed: 'Обновление не завершено. Проверяем доступную версию.',
    reconnecting: 'Восстанавливаем соединение с сервером',
  };
  const key = 'smarttech-update-pending';
  let overlay, progress, detail, log, title, busy = false, inFlight = false, reloading = false;
  let lastEvent = '';
  const recordPending = value => { try { if (value) sessionStorage.setItem(key, '1'); else sessionStorage.removeItem(key); } catch {} };

  function show(status) {
    if (!overlay) {
      overlay = document.createElement('dialog');
      overlay.id = 'maintenanceOverlay';
      overlay.className = 'maintenance-overlay';
      overlay.setAttribute('aria-labelledby', 'maintenanceTitle');
      overlay.setAttribute('aria-describedby', 'maintenanceDetail');
      overlay.innerHTML = '<div class="maintenance-card"><div class="maintenance-orbit" aria-hidden="true"><img src="/logo.svg" alt=""></div><h2 id="maintenanceTitle"></h2><p id="maintenanceDetail" role="status"></p><progress max="100" aria-label="Update progress"></progress><ol class="maintenance-log" aria-live="polite" aria-relevant="additions"></ol><small></small></div>';
      overlay.addEventListener('cancel', event => event.preventDefault());
      document.body.append(overlay);
      title = overlay.querySelector('h2'); detail = overlay.querySelector('p');
      progress = overlay.querySelector('progress'); log = overlay.querySelector('ol');
      overlay.querySelector('small').textContent = tr('После проверки автоматически откроется актуальная версия.');
    }
    busy = true;
    recordPending(true);
    if (!overlay.open) overlay.showModal();
    title.textContent = tr('Обновляем систему');
    progress.value = Number(status.progress) || 0;
    progress.setAttribute('aria-label', tr('Ход обновления'));
    const phase = status.phase || 'preparing';
    const seconds = Math.max(0, Number(status.remainingSeconds) || 0);
    detail.textContent = seconds ? `${tr('Пауза около минуты. Осталось секунд:')} ${seconds}` : tr('Пожалуйста, подождите. Проверяем завершение обновления.');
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

  async function freshPage(build) {
    if (reloading) return;
    reloading = true;
    try {
      if ('caches' in window) {
        const names = await caches.keys().catch(() => []);
        await Promise.all(
          names
            .filter(name => /^(smarttech|smart-tech|workbox|pwa-shell)/i.test(name))
            .map(name => caches.delete(name).catch(() => {}))
        );
      }
      if ('serviceWorker' in navigator) {
        const registration = await navigator.serviceWorker.getRegistration();
        if (registration) {
          await Promise.race([registration.update().catch(() => {}), new Promise(resolve => setTimeout(resolve, 3000))]);
          if (registration.waiting) {
            registration.waiting.postMessage({ type: 'SKIP_WAITING' });
          }
        }
      }
      recordPending(false);
      try { if (build) sessionStorage.setItem('smarttech-reloaded-build', String(build)); } catch { /* ignore */ }
      const url = new URL(location.href);
      url.searchParams.set('_app', build || String(Date.now()));
      location.replace(url.href);
    } catch { reloading = false; }
  }

  async function check() {
    if (inFlight || reloading) return;
    inFlight = true;
    try {
      const response = await fetch('/api/v1/maintenance', { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('Status unavailable');
      const status = await response.json();
      const lastReloadedBuild = (() => { try { return sessionStorage.getItem('smarttech-reloaded-build') || ''; } catch { return ''; } })();
      const buildChanged = Boolean(status.build && initialBuild && status.build !== initialBuild);
      const versionChanged = Boolean(status.version && initialVersion && status.version !== initialVersion);
      const legacyNoMeta = Boolean(!initialBuild && !initialVersion && status.build && lastReloadedBuild !== status.build);
      if (status.active || !status.ready) {
        show(!status.ready ? { ...status, phase: 'restarting' } : status);
      } else if (busy || buildChanged || versionChanged || legacyNoMeta) {
        const health = await fetch('/api/v1/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
        const result = health.ok ? await health.json() : null;
        if (!result?.ok || !['healthy', 'setup_required'].includes(result.status)) throw new Error('Application not ready');
        if (busy) show({ ...status, phase: status.state === 'failed' ? 'failed' : 'ready', progress: 100 });
        await new Promise(resolve => setTimeout(resolve, busy ? 1000 : 250));
        await freshPage(status.build || status.version);
      }
    } catch {
      if (busy) show({ phase: 'reconnecting' });
    } finally { inFlight = false; }
  }

  window.SmartTechMaintenance = { check, observe: show, get active() { return busy; } };
  try { if (sessionStorage.getItem(key)) show({ phase: 'reconnecting' }); } catch {}
  setInterval(check, 2000);
  window.addEventListener('online', check);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  check();
})();
