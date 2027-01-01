'use strict';
/* Smart Tech — Nextcloud Talk (exclusive chat), Nextcloud Files & read-only Google Drive UI module */
(function initSmartTechIntegrations() {
  let ctx = null;
  let ncFlow = null; // { flowId, loginUrl, baseUrl, expiresAt, returnView, timer }
  let ncAuthWin = null;
  let ncFlowInFlight = false;
  const NC_FLOW_STORAGE_KEY = 'smarttech:nc-login-flow';
  let cachedStatus = null;
  let filesSource = 'internal'; // 'internal' | 'nextcloud' | 'google_drive'
  const ncBrowser = { path: '/', q: '', searchMode: 'browse' };
  const gdBrowser = {
    mode: 'my_drive',
    driveId: '',
    driveName: '',
    drives: [],
    folderId: 'root',
    stack: [{ id: 'root', name: 'Мой диск' }],
    q: '',
    items: [],
    nextPageToken: '',
  };
  let gapiPickerPromise = null;
  let pendingOAuthNotice = null;
  let pendingGoogleConnectCallback = null;
  let oauthListenerAttached = false;

  const chat = {
    filter: 'all', // 'all' | 'direct' | 'group'
    search: '',
    state: null, // response of GET /api/chat/talk/rooms
    activeToken: '',
    messages: [],
    hasMore: false,
    oldestId: null,
    lastGivenId: 0,
    syncError: null,
    replyTo: null, // { id, senderName, body }
    pendingAttachment: null, // { provider, path?, fileId?, name, sizeBytes, mimeType, webUrl }
    pendingClientRef: '',
    syncTimer: null,
    syncDelayMs: 5000,
    syncing: false,
    loadSeq: 0,
  };
  const NC_SYNC_CHANNEL = 'smarttech-nc-sync';
  const NC_UNREAD_TS_KEY = 'smarttech:nc-unread-poll-ts';
  const NC_CHAT_TS_PREFIX = 'smarttech:nc-chat-poll:';
  let ncSyncBus = null;
  let lastUnreadPollMs = 0;
  let unreadPollInFlight = false;

  function getNcPolicy() {
    const p = ctx?.getNextcloudPolicy?.() || cachedStatus?.config?.nextcloudPolicy || null;
    if (p && typeof p === 'object') return p;
    return {
      operatingMode: 'balanced',
      pauseBackground: false,
      suspendAll: false,
      allowInteractive: true,
      allowBackground: true,
      autoConnectEnabled: true,
      unreadPollingEnabled: false,
      talkBackgroundPollingEnabled: false,
      talkPollIntervalSeconds: 20,
      unreadPollIntervalSeconds: 120,
      filesRefreshIntervalSeconds: 60,
    };
  }

  function readSharedTs(key) {
    try { return Number(localStorage.getItem(key) || 0) || 0; } catch { return 0; }
  }
  function writeSharedTs(key, ts) {
    try { localStorage.setItem(key, String(ts)); } catch { /* ignore */ }
  }
  function broadcastNcSync(payload) {
    try { ncSyncBus?.postMessage(payload); } catch { /* ignore */ }
  }

  function safeExternalUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    try {
      const u = new URL(raw.trim());
      if (u.protocol === 'https:') return u.href;
      if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return u.href;
      return '';
    } catch {
      return '';
    }
  }

  function safeInternalFileUrl(raw) {
    const value = String(raw || '').trim();
    return /^\/api\/v1\/files\/\d+\/download(?:\?inline=1)?$/.test(value) ? value : '';
  }

  function safeGooglePreviewUrl(raw) {
    const href = safeExternalUrl(raw);
    if (!href) return '';
    try {
      const host = new URL(href).hostname.toLowerCase();
      if (host === 'drive.google.com' || host === 'docs.google.com') return href;
      return '';
    } catch {
      return '';
    }
  }

  function newClientRef() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function saveNcFlowStorage(flow) {
    try {
      if (!flow?.flowId) return;
      sessionStorage.setItem(NC_FLOW_STORAGE_KEY, JSON.stringify({
        flowId: flow.flowId,
        loginUrl: flow.loginUrl,
        baseUrl: flow.baseUrl,
        expiresAt: flow.expiresAt,
        returnView: flow.returnView || 'chat',
      }));
    } catch { /* storage unavailable */ }
  }

  function clearNcFlowStorage() {
    try { sessionStorage.removeItem(NC_FLOW_STORAGE_KEY); } catch { /* ignore */ }
  }

  function parseUtcTimestampMs(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    const text = String(raw || '').trim();
    if (!text) return NaN;
    const norm = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text)
      ? text.replace(' ', 'T') + 'Z'
      : text;
    return Date.parse(norm);
  }

  function loadNcFlowStorage() {
    try {
      const raw = sessionStorage.getItem(NC_FLOW_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.flowId !== 'string' || !parsed.flowId) {
        clearNcFlowStorage();
        return null;
      }
      if (parsed.expiresAt && parseUtcTimestampMs(parsed.expiresAt) <= Date.now()) {
        clearNcFlowStorage();
        return null;
      }
      return { ...parsed, timer: null };
    } catch {
      clearNcFlowStorage();
      return null;
    }
  }

  function closeNcAuthWindowAndFocus() {
    try {
      if (ncAuthWin && !ncAuthWin.closed) ncAuthWin.close();
    } catch { /* cross-origin / COOP */ }
    ncAuthWin = null;
    try { window.focus(); } catch { /* ignore */ }
  }

  function stopNcFlowPoll() {
    if (ncFlow?.timer) {
      clearTimeout(ncFlow.timer);
      ncFlow.timer = null;
    }
  }

  function stopChatSync() {
    if (chat.syncTimer) {
      clearTimeout(chat.syncTimer);
      chat.syncTimer = null;
    }
    window.SmartTechVoiceInput?.stopAll?.();
  }

  function stopAllTimers({ resetState = false } = {}) {
    stopChatSync();
    if (resetState) {
      stopNcFlowPoll();
      closeNcAuthWindowAndFocus();
      clearNcFlowStorage();
      ncFlow = null;
      ncFlowInFlight = false;
      cachedStatus = null;
      chat.state = null;
      chat.activeToken = '';
      chat.messages = [];
      chat.hasMore = false;
      chat.oldestId = null;
      chat.lastGivenId = 0;
      chat.syncError = null;
      lastUnreadPollMs = 0;
      unreadPollInFlight = false;
      ctx?.setChatThreadOpen?.(false);
      ctx?.onChatUnreadChange?.(0);
      chat.replyTo = null;
      chat.pendingAttachment = null;
      chat.pendingClientRef = '';
      filesSource = 'internal';
      ncBrowser.path = '/';
      ncBrowser.q = '';
      gdBrowser.mode = 'my_drive';
      gdBrowser.driveId = '';
      gdBrowser.driveName = '';
      gdBrowser.drives = [];
      gdBrowser.folderId = 'root';
      gdBrowser.stack = [{ id: 'root', name: 'Мой диск' }];
      gdBrowser.q = '';
      gdBrowser.items = [];
      gdBrowser.nextPageToken = '';
      pendingGoogleConnectCallback = null;
    }
  }

  function pendingNcFlowBannerHtml() {
    if (!ncFlow || !ctx) return '';
    const { esc, tr } = ctx;
    const loginHref = safeExternalUrl(ncFlow.loginUrl);
    return `
      <div class="alert-banner alert-warn mt-12" id="ncPendingBanner">
        <div><b>${tr('Ожидание подтверждения в Nextcloud…')}</b></div>
        <div class="sub">${tr('Завершите вход в открывшейся вкладке Nextcloud. После подтверждения статус обновится автоматически.')}</div>
        <div class="hdr-actions mt-8">
          ${loginHref ? `<a class="btn sm primary" href="${esc(loginHref)}" target="_blank" rel="noopener noreferrer">${tr('Открыть страницу входа')}</a>` : ''}
          <button type="button" class="btn sm" id="btnNcPollNow">${tr('Проверить сейчас')}</button>
          <button type="button" class="btn sm danger-ghost" id="btnNcFlowCancel">${tr('Отмена')}</button>
        </div>
      </div>`;
  }

  function bindPendingNcFlowBanner(rootEl) {
    if (!rootEl) return;
    const pollBtn = rootEl.querySelector('#btnNcPollNow');
    if (pollBtn) pollBtn.onclick = () => pollNcFlowOnce({ manual: true });
    const cancelBtn = rootEl.querySelector('#btnNcFlowCancel');
    if (cancelBtn) cancelBtn.onclick = () => cancelNcFlow();
  }

  async function cancelNcFlow() {
    const fid = ncFlow?.flowId;
    const curView = String(ctx?.getView?.() || 'chat');
    stopNcFlowPoll();
    closeNcAuthWindowAndFocus();
    clearNcFlowStorage();
    ncFlow = null;
    if (fid && ctx) {
      ctx.api('POST', '/api/integrations/nextcloud/login/cancel', { flowId: fid }).catch(() => {});
    }
    if (ctx?.getMe?.()) ctx.go(curView);
  }

  function scheduleNcFlowPoll(delayMs = 2000) {
    if (!ncFlow) return;
    stopNcFlowPoll();
    ncFlow.timer = setTimeout(() => pollNcFlowOnce({ manual: false }), delayMs);
  }

  async function pollNcFlowOnce({ manual = false } = {}) {
    if (!ncFlow || ncFlowInFlight || !ctx?.getMe?.()) return;
    if (ncFlow.expiresAt && parseUtcTimestampMs(ncFlow.expiresAt) <= Date.now()) {
      stopNcFlowPoll();
      closeNcAuthWindowAndFocus();
      clearNcFlowStorage();
      ncFlow = null;
      ctx.toast('Сессия подключения Nextcloud истекла. Начните вход заново.', true);
      ctx.go(String(ctx.getView() || 'chat'));
      return;
    }
    ncFlowInFlight = true;
    const flowId = ncFlow.flowId;
    try {
      const res = await ctx.api('POST', '/api/integrations/nextcloud/login/poll', { flowId });
      if (!ncFlow || ncFlow.flowId !== flowId) return;
      if (res.status === 'connected') {
        const returnView = ncFlow.returnView || String(ctx.getView() || 'chat');
        stopNcFlowPoll();
        ncFlow = null;
        clearNcFlowStorage();
        closeNcAuthWindowAndFocus();
        cachedStatus = null;
        chat.state = null;
        ctx.toast('Nextcloud успешно подключён');
        ctx.go(returnView);
        return;
      }
      if (manual) ctx.toast('Подтверждение в Nextcloud ещё не завершено');
      scheduleNcFlowPoll(2000);
    } catch (err) {
      if (!ncFlow || ncFlow.flowId !== flowId) return;
      stopNcFlowPoll();
      const terminal = err.code === 'FLOW_EXPIRED'
        || err.code === 'NEXTCLOUD_LOGIN_MISMATCH'
        || err.status === 401
        || err.status === 403
        || err.status === 404;
      if (terminal) {
        ncFlow = null;
        clearNcFlowStorage();
        closeNcAuthWindowAndFocus();
        ctx.toast(err.message, true);
        ctx.go(String(ctx.getView() || 'chat'));
      } else {
        if (manual) ctx.toast(err.message, true);
        scheduleNcFlowPoll(3000);
      }
    } finally {
      ncFlowInFlight = false;
    }
  }

  function resumeNcFlowIfPending() {
    if (!ctx?.getMe?.()) return;
    if (!ncFlow) ncFlow = loadNcFlowStorage();
    if (ncFlow) {
      stopNcFlowPoll();
      pollNcFlowOnce({ manual: false });
    }
  }

  async function startNextcloudLoginFlow({ baseUrl = '', returnView = '', triggerBtn = null } = {}) {
    if (!ctx) return;
    const targetReturn = returnView || String(ctx.getView() || 'chat');
    if (triggerBtn) triggerBtn.disabled = true;

    // Open authorization window synchronously inside the user click gesture so browsers allow it,
    // and retain the handle to automatically close it and return focus to SmartTech PM once authorized.
    let authWin = null;
    try {
      authWin = window.open('about:blank', 'smarttech-nextcloud-auth');
      if (authWin && authWin.document) {
        authWin.document.title = 'Nextcloud';
        authWin.document.body.textContent = AppI18n.translate('Переход на страницу авторизации Nextcloud…');
      }
    } catch {
      authWin = null;
    }

    try {
      if (ncFlow?.flowId) {
        const oldId = ncFlow.flowId;
        stopNcFlowPoll();
        ctx.api('POST', '/api/integrations/nextcloud/login/cancel', { flowId: oldId }).catch(() => {});
      }
      const cleanBaseUrl = typeof baseUrl === 'string' ? baseUrl.trim() : '';
      const payload = cleanBaseUrl ? { baseUrl: cleanBaseUrl } : {};
      const started = await ctx.api('POST', '/api/integrations/nextcloud/login/start', payload);
      const loginHref = safeExternalUrl(started.loginUrl);
      if (!loginHref) throw new Error('Некорректный адрес авторизации Nextcloud');

      ncFlow = { ...started, returnView: targetReturn, timer: null };
      saveNcFlowStorage(ncFlow);

      if (authWin && !authWin.closed) {
        ncAuthWin = authWin;
        try {
          authWin.location.replace(loginHref);
          authWin.focus();
        } catch {
          try { authWin.close(); } catch { /* ignore */ }
          ncAuthWin = null;
          location.assign(loginHref);
          return;
        }
      } else {
        ncAuthWin = null;
        location.assign(loginHref);
        return;
      }

      scheduleNcFlowPoll(2000);
      if (String(ctx.getView() || '') === targetReturn) {
        ctx.go(targetReturn);
      }
    } catch (err) {
      try { if (authWin && !authWin.closed) authWin.close(); } catch { /* ignore */ }
      ctx.toast(err.message, true);
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  function formatOAuthNotice(status, reason) {
    if (status === 'connected') return { msg: 'Google Drive успешно подключён', err: false };
    const reasons = {
      denied: 'Доступ к Google Drive отменён пользователем',
      auth_required: 'Войдите в Smart Tech в этом браузере и повторите подключение',
      invalid_state: 'Сессия авторизации Google устарела. Повторите попытку',
      exchange_failed: 'Не удалось завершить обмен токенов Google OAuth',
    };
    return { msg: reasons[reason] || 'Не удалось подключить Google Drive', err: true };
  }

  function consumeUrlOAuthParams() {
    const params = new URLSearchParams(location.search);
    const provider = params.get('integration');
    const status = params.get('status');
    const reason = params.get('reason') || '';
    const isPopup = params.get('popup') === '1';
    if (!provider || !status) return null;
    const msg = { type: 'smarttech:integration-oauth', provider, status, reason };
    const hasOpener = Boolean(window.opener && window.opener !== window);
    if (hasOpener || window.name === 'smarttech-google-oauth' || isPopup) {
      try {
        if (hasOpener) window.opener.postMessage(msg, location.origin);
        if (typeof BroadcastChannel === 'function') {
          const ch = new BroadcastChannel('smarttech-integrations-oauth');
          ch.postMessage(msg);
          ch.close();
        }
        window.close();
        if (hasOpener || isPopup) return null;
      } catch { /* fall through to redirect handling */ }
    }
    params.delete('integration');
    params.delete('status');
    params.delete('reason');
    params.delete('popup');
    const cleanQuery = params.toString();
    const targetHash = location.hash && location.hash !== '#' ? location.hash : '#settings/integrations';
    history.replaceState(null, '', location.pathname + (cleanQuery ? '?' + cleanQuery : '') + targetHash);
    pendingOAuthNotice = formatOAuthNotice(status, reason);
    return pendingOAuthNotice;
  }

  async function startGoogleOAuthFlow({ returnView = '', popup = true, triggerBtn = null, onConnected = null } = {}) {
    if (!ctx) return;
    if (triggerBtn) triggerBtn.disabled = true;
    const targetReturn = String(returnView || ctx.getView() || 'settings/integrations').replace(/^#/, '') || 'settings/integrations';
    let authWin = null;
    if (popup) {
      try {
        authWin = window.open('about:blank', 'smarttech-google-oauth', 'width=540,height=680');
      } catch {
        authWin = null;
      }
    }
    try {
      const res = await ctx.api('POST', '/api/integrations/google/start', {
        returnView: targetReturn,
        popup: Boolean(authWin && !authWin.closed),
      });
      const authHref = safeExternalUrl(res.authUrl);
      if (!authHref) throw new Error('Некорректный адрес Google OAuth');
      if (authWin && !authWin.closed) {
        pendingGoogleConnectCallback = typeof onConnected === 'function' ? onConnected : null;
        try {
          authWin.location.replace(authHref);
          authWin.focus();
          if (triggerBtn) triggerBtn.disabled = false;
          return;
        } catch {
          try { authWin.close(); } catch { /* ignore */ }
        }
      }
      pendingGoogleConnectCallback = null;
      location.assign(authHref);
    } catch (err) {
      try { if (authWin && !authWin.closed) authWin.close(); } catch { /* ignore */ }
      pendingGoogleConnectCallback = null;
      ctx.toast(err.message, true);
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  function flushOAuthNotice() {
    if (!pendingOAuthNotice || !ctx) return;
    const notice = pendingOAuthNotice;
    pendingOAuthNotice = null;
    ctx.toast(notice.msg, notice.err);
  }

  async function fetchStatus(force = false) {
    if (!force && cachedStatus) return cachedStatus;
    cachedStatus = await ctx.api('GET', '/api/integrations');
    return cachedStatus;
  }

  function statusBadge(entry) {
    const st = entry?.status || 'disconnected';
    if (st === 'connected') return ctx.badge('Подключено', 'b-ok');
    if (st === 'needs_reauth') return ctx.badge('Требуется вход', 'b-warn');
    if (st === 'error') return ctx.badge('Ошибка', 'b-bad');
    return ctx.badge('Не подключено', 'b-mute');
  }

  function ensureExtDialog() {
    let dlg = document.getElementById('extDlg');
    let form = document.getElementById('extDlgForm');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'extDlg';
      form = document.createElement('form');
      form.id = 'extDlgForm';
      form.method = 'dialog';
      dlg.appendChild(form);
      document.body.appendChild(dlg);
    }
    return { dlg, form };
  }

  function openSafeDialog(innerHtml, { wide = false } = {}) {
    const { dlg, form } = ensureExtDialog();
    if (!dlg || !form) return null;
    dlg.classList.toggle('dlg-wide', wide);
    form.innerHTML = innerHtml;
    form.onsubmit = e => e.preventDefault();
    dlg.onclose = () => { dlg.classList.remove('dlg-wide'); };
    if (!dlg.open) dlg.showModal();
    if (window.AppI18n?.localize) window.AppI18n.localize(form);
    return { dlg, form };
  }

  function closeDialog() {
    const dlg = document.getElementById('extDlg');
    if (dlg?.open) dlg.close();
  }

  async function openNextcloudPreviewModal({ title, previewUrl, downloadUrl, webUrl, mimeType, item }) {
    // fileId requests a Nextcloud thumbnail. Documents need bounded WebDAV bytes.
    const url = new URL(previewUrl, location.origin);
    if (window.SmartTechFilePreview.kind(mimeType, title) !== 'image') url.searchParams.delete('fileId');
    return window.SmartTechFilePreview.open({ name: title, mimeType, url: url.href, download: downloadUrl, item });
  }

  function openGooglePreviewModal(item) {
    const { esc, tr, fmtBytes } = ctx;
    const internalPreview = safeInternalFileUrl(item.internalPreviewUrl);
    if (internalPreview) return window.SmartTechFilePreview.open({ item, name: item.name, mimeType: item.mimeType, url: internalPreview, download: safeInternalFileUrl(item.internalDownloadUrl) });
    const safePreview = internalPreview || safeGooglePreviewUrl(item.previewUrl);
    const internalDownload = safeInternalFileUrl(item.internalDownloadUrl);
    const safeWeb = internalDownload || safeExternalUrl(item.webUrl);
    const metaLine = [item.mimeType, item.sizeBytes ? fmtBytes(item.sizeBytes) : '', item.ownerName].filter(Boolean).join(' · ');
    const bodyHtml = safePreview
      ? `<div class="ext-preview-stage"><iframe src="${esc(safePreview)}" title="${esc(item.name)}" referrerpolicy="no-referrer" allow="fullscreen" allowfullscreen class="ext-preview-frame"></iframe></div>
         <div class="sub mt-8">${tr('Если браузер ограничивает встроенный предпросмотр Google, нажмите «Открыть у провайдера».')}</div>`
      : `<div class="empty">${tr('Встроенный предпросмотр недоступен для этого объекта. Откройте его напрямую в Google Drive.')}</div>`;
    const opened = openSafeDialog(`
      <h3>${esc(item.name)}</h3>
      <div class="sub mb-8">${esc(metaLine)}</div>
      ${bodyHtml}
      <div class="actions mt-12">
        ${safeWeb ? `<a class="btn sm primary" href="${esc(safeWeb)}" target="_blank" rel="noopener noreferrer">${tr(internalDownload ? 'Скачать из Smart Tech' : 'Открыть у провайдера')}</a>` : ''}
        <button type="button" class="btn sm" id="gdPrevShare">${tr('В Talk')}</button>
        <button type="button" class="btn sm" id="gdPrevClose">${tr('Закрыть')}</button>
      </div>`, { wide: true });
    if (!opened) return;
    opened.form.querySelector('#gdPrevClose').onclick = closeDialog;
    opened.form.querySelector('#gdPrevShare').onclick = () => openShareToTalkModal(item);
  }

  /* ==================== Google Picker Loader (On-Demand, Read-Only) ==================== */
  function loadGooglePickerApi() {
    if (window.google?.picker?.PickerBuilder) return Promise.resolve(window.google.picker);
    if (gapiPickerPromise) return gapiPickerPromise;
    gapiPickerPromise = new Promise((resolve, reject) => {
      const done = () => {
        if (!window.gapi?.load) return reject(new Error('Google Picker API недоступен'));
        window.gapi.load('picker', {
          callback: () => window.google?.picker?.PickerBuilder
            ? resolve(window.google.picker)
            : reject(new Error('Не удалось инициализировать Google Picker')),
          onerror: () => reject(new Error('Ошибка загрузки Google Picker')),
          timeout: 10000,
          ontimeout: () => reject(new Error('Превышено время ожидания Google Picker')),
        });
      };
      if (window.gapi?.load) return done();
      const s = document.createElement('script');
      s.src = 'https://apis.google.com/js/api.js';
      s.async = true;
      s.onload = done;
      s.onerror = () => reject(new Error('Не удалось загрузить скрипт Google Picker (проверьте сеть/CSP)'));
      document.head.appendChild(s);
    }).catch(err => {
      gapiPickerPromise = null;
      throw err;
    });
    return gapiPickerPromise;
  }

  async function launchGooglePicker(onPickedFile) {
    const tokenInfo = await ctx.api('POST', '/api/integrations/google/picker-token', {});
    if (!tokenInfo.pickerEnabled || !tokenInfo.apiKey) {
      const err = new Error('Google Picker недоступен');
      err.code = 'PICKER_DISABLED';
      throw err;
    }
    const pickerNs = await loadGooglePickerApi();

    // Native <dialog>.showModal() sits in the browser top-layer above regular DOM z-index.
    // Temporarily suspend an open #dlg while Google Picker is visible, preserving all DOM/form state.
    const parentDlg = document.getElementById('dlg');
    let suspendedDlg = null;
    let prevDlgOnClose = null;
    if (parentDlg?.open) {
      suspendedDlg = parentDlg;
      prevDlgOnClose = parentDlg.onclose;
      parentDlg.onclose = null;
      parentDlg.close();
    }
    const restoreParentDialog = () => {
      if (!suspendedDlg) return;
      const d = suspendedDlg;
      const oc = prevDlgOnClose;
      suspendedDlg = null;
      prevDlgOnClose = null;
      try {
        if (!d.open) d.showModal();
        d.onclose = oc;
      } catch { /* ignore if detached */ }
    };

    return new Promise((resolve, reject) => {
      try {
        const myDriveView = new pickerNs.DocsView(pickerNs.ViewId.DOCS)
          .setIncludeFolders(true)
          .setSelectFolderEnabled(false);
        if (typeof myDriveView.setLabel === 'function') {
          myDriveView.setLabel(AppI18n.translate('Мой диск'));
        }

        const sharedDrivesView = new pickerNs.DocsView(pickerNs.ViewId.DOCS)
          .setIncludeFolders(true)
          .setSelectFolderEnabled(false);
        if (typeof sharedDrivesView.setEnableDrives === 'function') {
          sharedDrivesView.setEnableDrives(true);
        }
        if (typeof sharedDrivesView.setLabel === 'function') {
          sharedDrivesView.setLabel(AppI18n.translate('Общие диски'));
        }

        const sharedWithMeView = new pickerNs.DocsView(pickerNs.ViewId.DOCS)
          .setIncludeFolders(true)
          .setSelectFolderEnabled(false);
        if (typeof sharedWithMeView.setOwnedByMe === 'function') {
          sharedWithMeView.setOwnedByMe(false);
        }
        if (typeof sharedWithMeView.setLabel === 'function') {
          sharedWithMeView.setLabel(AppI18n.translate('Доступные мне'));
        }

        const builder = new pickerNs.PickerBuilder()
          .addView(myDriveView)
          .addView(sharedDrivesView)
          .addView(sharedWithMeView)
          .setOAuthToken(tokenInfo.accessToken)
          .setDeveloperKey(tokenInfo.apiKey)
          .setOrigin(location.origin)
          .setCallback(async data => {
            if (data.action === pickerNs.Action.CANCEL) {
              restoreParentDialog();
              return resolve(null);
            }
            if (data.action === pickerNs.Action.PICKED && data.docs?.[0]?.id) {
              restoreParentDialog();
              try {
                const verified = await ctx.api('GET', `/api/integrations/google/files/${encodeURIComponent(data.docs[0].id)}`);
                if (onPickedFile) await onPickedFile(verified.file);
                resolve(verified.file);
              } catch (err) {
                ctx.toast(err.message, true);
                reject(err);
              }
            }
          });
        if (pickerNs.Feature?.SUPPORT_DRIVES && typeof builder.enableFeature === 'function') {
          builder.enableFeature(pickerNs.Feature.SUPPORT_DRIVES);
        }
        if (tokenInfo.appId) builder.setAppId(tokenInfo.appId);
        builder.build().setVisible(true);
      } catch (err) {
        restoreParentDialog();
        reject(err);
      }
    });
  }

  function googleDriveFileBadge(mimeType) {
    const m = String(mimeType || '').toLowerCase();
    if (m === 'application/vnd.google-apps.folder') return 'Folder';
    if (m === 'application/vnd.google-apps.document') return 'Docs';
    if (m === 'application/vnd.google-apps.spreadsheet') return 'Sheets';
    if (m === 'application/vnd.google-apps.presentation') return 'Slides';
    if (m === 'application/vnd.google-apps.form') return 'Forms';
    if (m === 'application/pdf') return 'PDF';
    if (m.startsWith('image/')) return 'Image';
    if (m.startsWith('video/')) return 'Video';
    if (m.includes('wordprocessingml') || m.includes('msword')) return 'DOCX';
    if (m.includes('spreadsheetml') || m.includes('excel')) return 'XLSX';
    if (m.includes('presentationml') || m.includes('powerpoint')) return 'PPTX';
    return 'Drive';
  }

  async function pickGoogleDriveFile({ returnView = '', onPicked = null } = {}) {
    if (!ctx) return null;
    let status;
    try {
      status = await fetchStatus();
    } catch (err) {
      ctx.toast(err.message, true);
      return null;
    }
    const cfgInfo = status?.config || {};
    const gd = status?.googleDrive || {};
    if (!cfgInfo.googleConfigured) {
      ctx.toast('Google Drive ещё не настроен администратором системы', true);
      return null;
    }
    if (gd.status !== 'connected') {
      await startGoogleOAuthFlow({
        returnView: returnView || String(ctx.getView() || ''),
        popup: true,
        onConnected: () => {
          pickGoogleDriveFile({ returnView, onPicked });
        },
      });
      return null;
    }
    if (cfgInfo.googlePickerEnabled) {
      try {
        return await launchGooglePicker(onPicked);
      } catch (err) {
        if (err?.code === 'INTEGRATION_REAUTH_REQUIRED' || err?.code === 'INTEGRATION_NOT_CONNECTED') {
          cachedStatus = null;
          await startGoogleOAuthFlow({
            returnView: returnView || String(ctx.getView() || ''),
            popup: true,
            onConnected: () => { pickGoogleDriveFile({ returnView, onPicked }); },
          });
          return null;
        }
        // Gracefully fall back to built-in read-only Drive browser (My Drive + Shared Drives + Shared with me)
      }
    }
    return new Promise(resolve => {
      openAttachPickerModal('google_drive', async file => {
        if (onPicked) await onPicked(file);
        resolve(file);
      }, {
        pickerEnabled: Boolean(cfgInfo.googlePickerEnabled),
        returnView: returnView || String(ctx.getView() || ''),
        onCancel: () => resolve(null),
      });
    });
  }

  async function attachFromGoogleDrive({
    targetType,
    projectId = null,
    taskId = null,
    commentId = null,
    ownerUserId = null,
    docScope = '',
    returnView = '',
    onAttached = null,
  }) {
    return pickGoogleDriveFile({
      returnView: returnView || String(ctx.getView() || ''),
      onPicked: async file => {
        if (!file?.fileId && !file?.id) return;
        const payload = {
          fileId: file.fileId || file.id,
          targetType,
        };
        if (projectId) payload.projectId = Number(projectId);
        if (taskId) payload.taskId = Number(taskId);
        if (commentId) payload.commentId = Number(commentId);
        if (ownerUserId) payload.ownerUserId = Number(ownerUserId);
        if (docScope) payload.docScope = docScope;
        openSafeDialog(`
          <h3>${tr('Сохранение файла')}</h3>
          <div class="upload-bar"><progress class="pbar"></progress><span>${tr('Скачивание и сохранение файла в Smart Tech…')}</span></div>
        `);
        try {
          const res = await ctx.api('POST', '/api/integrations/google/attachments', payload);
          closeDialog();
          ctx.toast(res.alreadyAttached ? 'Файл уже сохранён в Smart Tech PM' : 'Файл сохранён в Smart Tech PM');
          if (onAttached) await onAttached(res.attachment);
        } catch (err) {
          closeDialog();
          ctx.toast(err.message, true);
        }
      },
    });
  }

  async function detachGoogleAttachment(attachmentId) {
    if (!confirm(AppI18n.translate('Убрать ссылку на файл? Файл в Google Drive не будет удалён.'))) return false;
    await ctx.api('DELETE', `/api/integrations/google/attachments/${Number(attachmentId)}`);
    ctx.toast('Ссылка Google Drive удалена');
    return true;
  }

  async function getIntegrationAvailability(force = false) {
    if (!ctx) return { nextcloudConnected: false, googleConfigured: false, googleConnected: false, googlePickerEnabled: false };
    try {
      const status = await fetchStatus(force);
      return {
        nextcloudConnected: status?.nextcloud?.status === 'connected',
        googleConfigured: Boolean(status?.config?.googleConfigured),
        googleConnected: status?.googleDrive?.status === 'connected',
        googlePickerEnabled: Boolean(status?.config?.googlePickerEnabled),
      };
    } catch {
      return { nextcloudConnected: false, googleConfigured: false, googleConnected: false, googlePickerEnabled: false };
    }
  }

  async function pickNextcloudFile({ returnView = '', onPicked = null } = {}) {
    if (!ctx) return null;
    let status;
    try {
      status = await fetchStatus();
    } catch (err) {
      ctx.toast(err.message, true);
      return null;
    }
    const nc = status?.nextcloud || {};
    if (nc.status !== 'connected') {
      ctx.toast('Подключите Nextcloud в Настройках → Интеграции, чтобы выбирать файлы Nextcloud', true);
      return null;
    }
    return new Promise(resolve => {
      openAttachPickerModal('nextcloud', async file => {
        if (onPicked) await onPicked(file);
        resolve(file);
      }, {
        mode: 'attach',
        returnView: returnView || String(ctx.getView() || ''),
        onCancel: () => resolve(null),
      });
    });
  }

  async function attachFromNextcloud({
    targetType,
    projectId = null,
    taskId = null,
    commentId = null,
    ownerUserId = null,
    docScope = '',
    returnView = '',
    onAttached = null,
  }) {
    return pickNextcloudFile({
      returnView: returnView || String(ctx.getView() || ''),
      onPicked: async file => {
        if (!file?.path) return;
        const payload = {
          path: file.path,
          targetType,
        };
        if (projectId) payload.projectId = Number(projectId);
        if (taskId) payload.taskId = Number(taskId);
        if (commentId) payload.commentId = Number(commentId);
        if (ownerUserId) payload.ownerUserId = Number(ownerUserId);
        if (docScope) payload.docScope = docScope;
        openSafeDialog(`
          <h3>${tr('Сохранение файла')}</h3>
          <div class="upload-bar"><progress class="pbar"></progress><span>${tr('Скачивание и сохранение файла в Smart Tech…')}</span></div>
        `);
        try {
          const res = await ctx.api('POST', '/api/integrations/nextcloud/attachments', payload);
          closeDialog();
          ctx.toast(res.alreadyAttached ? 'Файл уже сохранён в Smart Tech PM' : 'Файл сохранён в Smart Tech PM');
          if (onAttached) await onAttached(res.attachment);
        } catch (err) {
          closeDialog();
          ctx.toast(err.message, true);
        }
      },
    });
  }

  async function detachNextcloudAttachment(attachmentId) {
    if (!confirm(AppI18n.translate('Убрать ссылку на файл? Файл в Nextcloud не будет удалён.'))) return false;
    await ctx.api('DELETE', `/api/integrations/nextcloud/attachments/${Number(attachmentId)}`);
    ctx.toast('Ссылка Nextcloud удалена');
    return true;
  }

  function renderGoogleAttachmentRows(attachments, { canDeleteFn = null } = {}) {
    const { esc, tr, fmtBytes } = ctx;
    if (!Array.isArray(attachments) || !attachments.length) return '';
    return attachments.map((att, idx) => {
      const safeWeb = safeInternalFileUrl(att.internalDownloadUrl) || safeExternalUrl(att.webUrl);
      const safePrev = safeInternalFileUrl(att.internalPreviewUrl) || safeGooglePreviewUrl(att.previewUrl);
      const typeLabel = googleDriveFileBadge(att.mimeType);
      const canDel = typeof canDeleteFn === 'function' ? Boolean(canDeleteFn(att)) : false;
      const meta = [
        att.sizeBytes ? fmtBytes(att.sizeBytes) : '',
        att.attachedByName || '',
      ].filter(Boolean).join(' · ');
      return `<div class="comment gd-attach-row">
        <div class="h">
          <span class="gd-attach-main">
            <span class="badge b-ok gd-type-badge">Google Drive · ${esc(typeLabel)}</span>
            ${safeWeb
              ? `<a class="gd-file-link" href="${esc(safeWeb)}" target="_blank" rel="noopener noreferrer">${esc(att.name)}</a>`
              : `<b>${esc(att.name)}</b>`}
          </span>
          <span class="sub">${esc(meta)}</span>
          <span class="gd-attach-actions">
            ${safePrev ? `<button type="button" class="link" data-gd-att-prev="${idx}">${tr('Просмотр')}</button>` : ''}
            ${safeWeb ? `<a class="link" href="${esc(safeWeb)}" target="_blank" rel="noopener noreferrer">${tr('Открыть')}</a>` : ''}
            ${canDel ? `<button type="button" class="link danger-link" data-gd-att-del="${att.id}">${tr('Открепить')}</button>` : ''}
          </span>
        </div>
      </div>`;
    }).join('');
  }

  function bindGoogleAttachmentRows(containerEl, attachments, { onDeleted = null } = {}) {
    if (!containerEl || !Array.isArray(attachments)) return;
    containerEl.querySelectorAll('[data-gd-att-prev]').forEach(btn => {
      btn.onclick = () => {
        const item = attachments[Number(btn.dataset.gdAttPrev)];
        if (item) openGooglePreviewModal(item);
      };
    });
    containerEl.querySelectorAll('[data-gd-att-del]').forEach(btn => {
      btn.onclick = async () => {
        try {
          const ok = await detachGoogleAttachment(Number(btn.dataset.gdAttDel));
          if (ok && onDeleted) await onDeleted();
        } catch (err) {
          ctx.toast(err.message, true);
        }
      };
    });
  }

  function renderGoogleAttachmentChips(attachments, { canDeleteFn = null, draft = false } = {}) {
    const { esc, tr } = ctx;
    if (!Array.isArray(attachments) || !attachments.length) return '';
    return `<div class="gd-chips">${attachments.map((att, idx) => {
      const safeWeb = safeInternalFileUrl(att.internalDownloadUrl) || safeExternalUrl(att.webUrl);
      const safePrev = safeInternalFileUrl(att.internalPreviewUrl) || safeGooglePreviewUrl(att.previewUrl);
      const typeLabel = googleDriveFileBadge(att.mimeType);
      const canDel = draft || (typeof canDeleteFn === 'function' && Boolean(canDeleteFn(att)));
      return `<span class="gd-chip">
        <span class="gd-chip-tag">${esc(typeLabel)}</span>
        ${safeWeb
          ? `<a href="${esc(safeWeb)}" target="_blank" rel="noopener noreferrer" class="gd-chip-name">${esc(att.name)}</a>`
          : `<span class="gd-chip-name">${esc(att.name)}</span>`}
        ${!draft && safePrev ? `<button type="button" class="gd-chip-btn" data-gd-chip-prev="${idx}" title="${tr('Просмотр')}">👁</button>` : ''}
        ${canDel ? `<button type="button" class="gd-chip-btn" data-gd-chip-del="${draft ? idx : att.id}" title="${tr(draft ? 'Убрать' : 'Открепить')}">×</button>` : ''}
      </span>`;
    }).join('')}</div>`;
  }

  function bindGoogleAttachmentChips(containerEl, attachments, { onDeleted = null } = {}) {
    if (!containerEl || !Array.isArray(attachments)) return;
    containerEl.querySelectorAll('[data-gd-chip-prev]').forEach(btn => {
      btn.onclick = () => {
        const item = attachments[Number(btn.dataset.gdChipPrev)];
        if (item) openGooglePreviewModal(item);
      };
    });
    containerEl.querySelectorAll('[data-gd-chip-del]').forEach(btn => {
      btn.onclick = async () => {
        try {
          const ok = await detachGoogleAttachment(Number(btn.dataset.gdChipDel));
          if (ok && onDeleted) await onDeleted();
        } catch (err) {
          ctx.toast(err.message, true);
        }
      };
    });
  }

  /* ==================== 1. Settings -> Integrations ==================== */
  async function renderIntegrationsSettings({ shell, isCurrent }) {
    const { esc, tr } = ctx;
    stopNcFlowPoll();
    shell(`<div class="panel empty" aria-busy="true">${tr('Загрузка…')}</div>`);
    const isSuperAdmin = ctx.getMe?.()?.access === 'super_admin';
    const isAdminOrSuper = isSuperAdmin || ctx.getMe?.()?.access === 'admin';
    const [info, adminGoogleCfg, mcpStatus, mcpAdminOverview] = await Promise.all([
      fetchStatus(true),
      isSuperAdmin ? ctx.api('GET', '/api/admin/integrations/google/config').catch(() => null) : Promise.resolve(null),
      ctx.api('GET', '/api/mcp/status').catch(() => null),
      isAdminOrSuper ? ctx.api('GET', '/api/admin/mcp/overview').catch(() => null) : Promise.resolve(null),
    ]);
    if (!isCurrent()) return;
    const nc = info.nextcloud || {};
    const gd = info.googleDrive || {};
    const cfgInfo = info.config || {};
    const ncConnected = nc.status === 'connected';
    const ncHasRecord = nc.status && nc.status !== 'disconnected';
    const gdHasRecord = gd.status && gd.status !== 'disconnected';
    const caps = nc.capabilities || {};
    const rawDefaultUrl = nc.baseUrl || ncFlow?.baseUrl || cfgInfo.nextcloudDefaultBaseUrl || 'https://smartcloud.royalarm.uk';
    const formatNcDisplayUrl = raw => {
      const s = String(raw || '').trim();
      if (!s) return '';
      return /^https:\/\/smartcloud\.royalarm\.uk\/?$/i.test(s) ? 'https://smartcloud.royalarm.uk/' : s;
    };
    const defaultUrl = formatNcDisplayUrl(rawDefaultUrl);
    const lockedUrl = cfgInfo.nextcloudLockedUrl !== false && Boolean(defaultUrl);
    const pmLogin = cfgInfo.nextcloudLoginName || ctx.getMe?.()?.email || '';

    const capChips = ncHasRecord ? [
      caps.serverVersion ? `Nextcloud ${caps.serverVersion}` : '',
      caps.talkInstalled ? `Talk (${caps.talkRoomApiVersion || 'v4'})` : 'Talk не найден',
      caps.filesEnabled !== false ? 'Files (WebDAV)' : '',
      caps.filesTalkShare ? 'Отправка файлов в Talk' : '',
      caps.talkReplies ? 'Ответы' : '',
      caps.talkReadStatus ? 'Статус прочтения' : '',
    ].filter(Boolean).map(c => `<span class="badge b-mute">${esc(AppI18n.translate(c))}</span>`).join(' ') : '';

    if (!ncFlow) ncFlow = loadNcFlowStorage();
    const pendingFlowHtml = pendingNcFlowBannerHtml();

    const adminGoogleHtml = isSuperAdmin && adminGoogleCfg ? `
      <details class="gd-admin-box mt-12" ${adminGoogleCfg.configured ? '' : 'open'}>
        <summary class="gd-admin-summary">
          <span><b>${tr('Центральная настройка Google OAuth и Google Picker (для всей системы)')}</b></span>
          <span class="gd-admin-badges">
            <span class="badge ${adminGoogleCfg.configured ? 'b-ok' : 'b-warn'}">${tr(adminGoogleCfg.configured ? 'OAuth настроен' : 'Требуется настройка')}</span>
            <span class="badge ${adminGoogleCfg.pickerEnabled ? 'b-ok' : 'b-mute'}">${tr(adminGoogleCfg.pickerEnabled ? 'Google Picker включён' : 'Picker без API Key')}</span>
          </span>
        </summary>
        <div class="sub mt-8">${tr('Настраивается один раз администратором для всей компании. Сотрудникам не нужно создавать API-ключи или Client ID — каждый подключает только свой аккаунт Google. Конфигурация сохраняется в MySQL и переживает обновления, перезапуски и откаты.')}</div>
        <form id="adminGoogleCfgForm" class="profile-fields mt-12" novalidate>
          <label class="full">${tr('Authorized Redirect URI (скопируйте в Google Cloud Console)')}
            <div class="gd-copy-row">
              <input type="text" id="adminGoogleRedirectDisplay" value="${esc(adminGoogleCfg.redirectUri || adminGoogleCfg.defaultRedirectUri || '')}" readonly aria-readonly="true" class="ro-input">
              <button type="button" class="btn sm" id="btnCopyGdRedirect">${tr('Копировать')}</button>
            </div>
          </label>
          <label class="full">Google OAuth Client ID *
            <input type="text" name="clientId" value="${esc(adminGoogleCfg.clientId || '')}" placeholder="1234567890-xxxx.apps.googleusercontent.com" autocomplete="off">
          </label>
          <label class="full">Google OAuth Client Secret ${adminGoogleCfg.hasClientSecret ? `<span class="badge b-ok">${tr('Сохранён (зашифрован)')}</span>` : '*'}
            <input type="password" name="clientSecret" value="" placeholder="${tr(adminGoogleCfg.hasClientSecret ? 'Оставьте пустым, чтобы сохранить текущий секрет' : 'GOCSPX-…')}" autocomplete="new-password">
          </label>
          <label>Google Picker API Key
            <input type="text" name="apiKey" value="${esc(adminGoogleCfg.apiKey || '')}" placeholder="AIzaSy…" autocomplete="off">
          </label>
          <label>Google App ID (Project Number)
            <input type="text" name="appId" value="${esc(adminGoogleCfg.appId || '')}" placeholder="123456789012" autocomplete="off">
          </label>
          <label class="full">${tr('Пользовательский Redirect URI (опционально)')}
            <input type="url" name="redirectUri" value="${esc(adminGoogleCfg.redirectUri && adminGoogleCfg.redirectUri !== adminGoogleCfg.defaultRedirectUri ? adminGoogleCfg.redirectUri : '')}" placeholder="${esc(adminGoogleCfg.defaultRedirectUri || 'https://bebest.am/api/v1/integrations/google/callback')}" autocomplete="off">
          </label>
          <div class="full actions">
            <button type="submit" class="btn primary" id="btnSaveAdminGoogle">${tr('Сохранить для всей системы')}</button>
          </div>
        </form>
      </details>` : '';

    shell(`
      <section class="panel">
        <div class="integ-head">
          <div>
            <h2>Nextcloud (Talk &amp; Files)</h2>
            <div class="sub">${tr('Личное подключение сотрудника через официальный Nextcloud Login Flow v2. Используется как единственный движок чата и доступ к вашим файлам Nextcloud; токены шифруются и изолированы.')}</div>
          </div>
          ${statusBadge(nc)}
        </div>
        ${ncHasRecord ? `
          <div class="ro-grid mt-12">
            <div><span>${tr('Сервер')}</span>${esc(nc.baseUrl || '—')}</div>
            <div><span>${tr('Аккаунт')}</span>${esc(nc.accountName || nc.loginName || '—')}${nc.accountEmail ? ` (${esc(nc.accountEmail)})` : ''}</div>
            <div><span>${tr('Способ входа')}</span>${esc(nc.authType === 'admin_preconfigured'
              ? AppI18n.translate('Предварительно настроено Super Admin')
              : nc.authType === 'app_password'
                ? AppI18n.translate('Пароль приложения')
                : 'Login Flow v2')}</div>
          </div>
          ${capChips ? `<div class="integ-caps mt-12">${capChips}</div>` : ''}
          ${nc.lastError ? `<div class="alert-banner alert-warn mt-12">${esc(nc.lastError)}</div>` : ''}
          <div class="actions mt-12">
            <button type="button" class="btn sm" id="btnNcTest">${tr('Проверить подключение')}</button>
            <button type="button" class="btn sm danger-ghost" id="btnNcDisconnect">${tr('Отключить')}</button>
          </div>` : ''}
        ${!ncConnected ? `
          <form id="ncLoginFlowForm" class="profile-fields mt-12" novalidate>
            <label class="full">${tr('HTTPS-адрес сервера Nextcloud')}
              <input type="url" name="baseUrl" placeholder="https://smartcloud.royalarm.uk/" value="${esc(defaultUrl)}" ${lockedUrl ? 'readonly aria-readonly="true" class="ro-input"' : 'autocomplete="url" required'}>
            </label>
            ${pmLogin ? `
              <label class="full">${tr('Логин Nextcloud (из Smart Tech PM)')}
                <input type="text" value="${esc(pmLogin)}" readonly aria-readonly="true" class="ro-input">
              </label>` : ''}
            <div class="full sub">${tr('Авторизация выполняется через официальный Nextcloud Login Flow v2; после подтверждения вы автоматически вернётесь в Smart Tech PM.')}</div>
            <div class="full actions">
              <button type="submit" class="btn primary" id="btnNcStartFlow">${tr(nc.status === 'needs_reauth' ? 'Подключить заново' : 'Подключить Nextcloud')}</button>
            </div>
          </form>
          ${pendingFlowHtml}
        ` : ''}
      </section>

      <section class="panel">
        <div class="integ-head">
          <div>
            <h2>Google Drive</h2>
            <div class="sub">${tr('Подключите личный аккаунт Google через официальную страницу авторизации. Вы сможете просматривать свой Диск и общие диски компании и прикреплять файлы в задачах, проектах, комментариях и документах как ссылки без копирования.')}</div>
          </div>
          ${statusBadge(gd)}
        </div>
        ${!cfgInfo.googleConfigured && !isSuperAdmin ? `
          <div class="alert-banner alert-warn mt-12">
            ${tr('Интеграция Google Drive ещё не включена администратором системы.')}
          </div>` : ''}
        ${gdHasRecord ? `
          <div class="ro-grid mt-12">
            <div><span>${tr('Аккаунт Google')}</span>${esc(gd.accountName || '—')}</div>
            <div><span>${tr('Эл. почта')}</span>${esc(gd.accountEmail || '—')}</div>
            <div><span>${tr('Общие диски и Мой диск')}</span>${tr('Доступны согласно вашим правам Google')}</div>
          </div>
          <div class="integ-caps mt-12">
            <span class="badge b-ok">${tr('Только чтение')}</span>
            <span class="badge b-mute">${tr('Без изменения прав доступа')}</span>
            ${cfgInfo.googlePickerEnabled ? `<span class="badge b-ok">Google Picker</span>` : ''}
          </div>
          ${gd.lastError ? `<div class="alert-banner alert-warn mt-12">${esc(gd.lastError)}</div>` : ''}
          <div class="actions mt-12">
            <button type="button" class="btn sm" id="btnGdTest">${tr('Проверить подключение')}</button>
            ${gd.status === 'needs_reauth' && cfgInfo.googleConfigured ? `<button type="button" class="btn sm primary" id="btnGdConnect">${tr('Подключить заново')}</button>` : ''}
            <button type="button" class="btn sm danger-ghost" id="btnGdDisconnect">${tr('Отключить')}</button>
          </div>` : (cfgInfo.googleConfigured ? `
          <div class="actions mt-12">
            <button type="button" class="btn primary" id="btnGdConnect">${tr('Подключить Google Drive')}</button>
          </div>` : '')}
        ${adminGoogleHtml}
      </section>
      ${(mcpStatus && (isAdminOrSuper || mcpStatus.effectiveAllowed || (Array.isArray(mcpStatus.connections) && mcpStatus.connections.length > 0))) ? (() => {
        const mcpConns = Array.isArray(mcpStatus.connections) ? mcpStatus.connections : [];
        const fmtDt = v => {
          if (!v) return '—';
          const d = new Date(v);
          return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
        };
        const mcpBadge = !mcpStatus.enabled
          ? `<span class="badge b-mute">${tr('Отключено администратором')}</span>`
          : (mcpConns.length ? `<span class="badge b-ok">${tr('Подключено')} (${mcpConns.length})</span>` : `<span class="badge b-mute">${tr('Не подключено')}</span>`);
        const clientFamilyBadge = c => {
          const fam = c.clientFamily || (c.isVerifiedClaude ? 'claude' : (/\b(gemini|antigravity|google\s*ai|code\s*assist)\b/i.test(`${c.clientName || ''} ${c.label || ''}`) ? 'gemini' : 'other'));
          if (fam === 'gemini') return ' <span class="badge b-ok">Gemini</span>';
          if (fam === 'claude') return ' <span class="badge b-ok">Claude</span>';
          return '';
        };
        const endpointUrl = mcpStatus.endpointUrl || `${location.origin}/mcp`;
        const geminiCliTemplate = JSON.stringify({
          mcpServers: {
            'smarttech-pm': {
              httpUrl: endpointUrl,
              headers: {
                Authorization: 'Bearer YOUR_PERSONAL_MCP_TOKEN',
              },
            },
          },
        }, null, 2);
        const antigravityTemplate = JSON.stringify({
          mcpServers: {
            'smarttech-pm': {
              serverUrl: endpointUrl,
              headers: {
                Authorization: 'Bearer YOUR_PERSONAL_MCP_TOKEN',
              },
            },
          },
        }, null, 2);
        const connRowsHtml = mcpConns.length ? mcpConns.map(c => `
          <div class="card mt-8">
            <div class="integ-head">
              <div>
                <strong>${esc(c.clientName || c.label)}</strong>
                ${clientFamilyBadge(c)}
                ${c.connectionType === 'personal_token' ? ` <span class="badge b-mute">${tr('Персональный токен')}</span>` : ''}
              </div>
              <button type="button" class="btn sm danger-ghost" data-mcp-revoke="${c.id}">${tr('Отключить')}</button>
            </div>
            <div class="ro-grid mt-8">
              <div><span>${tr('Подключённый пользователь')}</span>${esc(c.userName || ctx.getMe?.()?.name || '—')}</div>
              <div><span>${tr('Права доступа (Scopes)')}</span>${esc((c.scopes || []).join(', ') || 'pm.read')}</div>
              <div><span>${tr('Дата подключения')}</span>${esc(fmtDt(c.createdAt))}</div>
              <div><span>${tr('Последний запрос')}</span>${esc(fmtDt(c.lastRequestAt))}</div>
              <div><span>${tr('Срок действия токена')}</span>${esc(fmtDt(c.expiresAt))}</div>
              <div><span>${tr('Всего запросов')}</span>${Number(c.totalRequests || 0)}</div>
            </div>
            ${c.lastError ? `<div class="alert-banner alert-warn mt-8">${esc(c.lastError)}</div>` : ''}
          </div>`).join('') : `<div class="sub mt-8">${tr('Нет активных подключений AI / MCP. Следуйте пошаговой инструкции ниже для подключения Claude AI или Google Gemini (Gemini CLI / Antigravity).')}</div>`;

        const canCreatePersonal = Boolean(mcpStatus.enabled && mcpStatus.personalTokensEnabled && (mcpStatus.effectiveAllowed ?? mcpStatus.roleAllowed));
        const personalTokenHtml = canCreatePersonal ? `
          <details class="gd-admin-box mt-12" id="mcpPersonalTokenDetails" open>
            <summary><strong>${tr('Персональный API-токен MCP (Gemini CLI, Antigravity, Claude Code)')}</strong></summary>
            <form id="mcpPersonalTokenForm" class="mt-8">
              <div class="mcp-preset-row">
                <span class="sub">${tr('Быстрый выбор клиента')}:</span>
                <button type="button" class="btn sm" data-mcp-preset="Gemini CLI">Gemini CLI</button>
                <button type="button" class="btn sm" data-mcp-preset="Antigravity">Antigravity</button>
                <button type="button" class="btn sm" data-mcp-preset="Gemini Code Assist">Gemini Code Assist</button>
                <button type="button" class="btn sm" data-mcp-preset="Claude Code">Claude Code</button>
              </div>
              <div class="row mt-8">
                <label>${tr('Название токена')}<input name="label" id="mcpTokenLabelInput" required maxlength="120" value="Gemini CLI"></label>
                <label>${tr('Срок действия (дней, 1–90)')}<input name="expiresInDays" type="number" min="1" max="90" value="30"></label>
                <label>${tr('Код 2FA (TOTP)')}<input name="totpCode" required maxlength="8" placeholder="000000" inputmode="numeric"></label>
              </div>
              <div class="integ-caps mt-8">
                ${(mcpStatus.allowedScopes || ['pm.read']).map(sc => `<label class="badge b-mute" title="${esc(tr(sc === 'mail.read' ? 'Чтение почты' : (sc === 'mail.send' ? 'Отправка и управление письмами' : sc)))}"><input type="checkbox" name="scopes" value="${esc(sc)}" ${sc === 'pm.read' ? 'checked' : ''}> ${esc(sc)}</label>`).join(' ')}
              </div>
              <div class="actions mt-8">
                <button type="submit" class="btn sm primary">${tr('Создать токен MCP')}</button>
              </div>
              <div id="mcpTokenOnceBox" class="mt-8"></div>
            </form>
          </details>` : (mcpStatus.enabled && (mcpStatus.effectiveAllowed ?? mcpStatus.roleAllowed) && !mcpStatus.personalTokensEnabled ? `
          <div class="alert-banner alert-warn mt-12">
            <div>
              <strong>${tr('Для ручного подключения Gemini (Gemini CLI / Antigravity) требуются персональные токены MCP')}</strong>
              <div class="sub">${tr('Попросите Super Admin включить «Разрешить персональные токены MCP» в разделе «Админ-панель → Claude AI / MCP → Доступ и права».')}</div>
            </div>
            ${isSuperAdmin ? `<button type="button" class="btn sm primary" data-act="nav" data-view="mcp/access">${tr('Открыть настройки MCP')}</button>` : ''}
          </div>` : '');

        const guideHtml = `
          <details class="gd-admin-box mt-12" id="mcpSetupGuideBox" open>
            <summary><strong>${tr('Пошаговая инструкция подключения (Gemini и Claude AI)')}</strong></summary>
            <div class="mcp-guide-tabs mt-8" role="tablist">
              <button type="button" role="tab" aria-selected="true" class="btn sm primary" data-mcp-guide-tab="gemini-cli">Gemini CLI</button>
              <button type="button" role="tab" aria-selected="false" class="btn sm" data-mcp-guide-tab="antigravity">Antigravity / Code Assist</button>
              <button type="button" role="tab" aria-selected="false" class="btn sm" data-mcp-guide-tab="claude">Claude Web / Desktop</button>
              <button type="button" role="tab" aria-selected="false" class="btn sm" data-mcp-guide-tab="gemini-web">Gemini Web</button>
            </div>
            <div class="mcp-guide-panel mt-8" data-mcp-guide-panel="gemini-cli">
              <ol class="mcp-step-list">
                <li><strong>${tr('Шаг 1. Включите 2FA и персональные токены')}</strong> — ${tr('Убедитесь, что у вас включена двухфакторная аутентификация (2FA), а Super Admin разрешил персональные токены MCP.')}</li>
                <li><strong>${tr('Шаг 2. Создайте персональный токен ниже')}</strong> — ${tr('Выберите шаблон «Gemini CLI», укажите нужные права (рекомендуется pm.read) и введите 6-значный код 2FA.')}</li>
                <li><strong>${tr('Шаг 3. Добавьте сервер в файл конфигурации Gemini CLI')}</strong> — ${tr('Откройте файл')} <code>~/.gemini/settings.json</code> ${tr('и вставьте блок ниже (заменив YOUR_PERSONAL_MCP_TOKEN на ваш токен — после создания токена ниже появится готовый JSON с кнопкой копирования).')}</li>
                <li><strong>${tr('Шаг 4. Проверьте подключение')}</strong> — ${tr('Перезапустите Gemini CLI и выполните команду')} <code>/mcp</code>. ${tr('Сервер smarttech-pm появится со всеми доступными вам инструментами.')}</li>
              </ol>
              <pre class="code-box mcp-snippet-box" id="mcpGeminiCliSnippet">${esc(geminiCliTemplate)}</pre>
              <div class="actions mt-8">
                <button type="button" class="btn sm" data-mcp-copy-snippet="mcpGeminiCliSnippet">${tr('Копировать JSON для Gemini CLI')}</button>
              </div>
            </div>
            <div class="mcp-guide-panel mt-8" data-mcp-guide-panel="antigravity" hidden>
              <ol class="mcp-step-list">
                <li><strong>${tr('Шаг 1. Создайте персональный токен MCP')}</strong> — ${tr('В форме ниже выберите «Antigravity» или «Gemini Code Assist» и введите 6-значный код 2FA.')}</li>
                <li><strong>${tr('Шаг 2. Откройте настройки MCP Servers')}</strong> — ${tr('В Antigravity откройте MCP Servers → Manage MCP Servers → View raw config (или настройки MCP в Gemini Code Assist / VS Code).')}</li>
                <li><strong>${tr('Шаг 3. Вставьте JSON-конфигурацию')}</strong> — ${tr('Скопируйте блок ниже и замените YOUR_PERSONAL_MCP_TOKEN на созданный токен (или скопируйте готовый блок сразу после генерации токена).')}</li>
                <li><strong>${tr('Шаг 4. Обновите список MCP-серверов')}</strong> — ${tr('Нажмите Refresh / Reload MCP и попросите Gemini показать ваши проекты или задачи SmartTech PM.')}</li>
              </ol>
              <pre class="code-box mcp-snippet-box" id="mcpAntigravitySnippet">${esc(antigravityTemplate)}</pre>
              <div class="actions mt-8">
                <button type="button" class="btn sm" data-mcp-copy-snippet="mcpAntigravitySnippet">${tr('Копировать JSON для Antigravity')}</button>
              </div>
            </div>
            <div class="mcp-guide-panel mt-8" data-mcp-guide-panel="claude" hidden>
              <ol class="mcp-step-list">
                <li><strong>${tr('Шаг 1. Скопируйте адрес MCP-сервера')}</strong> — <code>${esc(endpointUrl)}</code></li>
                <li><strong>${tr('Шаг 2. Добавьте Custom Connector в Claude')}</strong> — ${tr('Откройте Claude Web или Claude Desktop → Settings → Connectors → Add custom connector и вставьте URL выше.')}</li>
                <li><strong>${tr('Шаг 3. Подтвердите вход с 2FA')}</strong> — ${tr('Claude автоматически откроет страницу OAuth 2.1 SmartTech PM: введите ваш email, пароль и 6-значный код 2FA.')}</li>
                <li><strong>${tr('Шаг 4. Готово')}</strong> — ${tr('Подключение появится в списке активных сессий выше; его можно отозвать в любой момент.')}</li>
              </ol>
            </div>
            <div class="mcp-guide-panel mt-8" data-mcp-guide-panel="gemini-web" hidden>
              <div class="alert-banner alert-warn">
                <strong>${tr('Ограничение веб-версии gemini.google.com')}</strong>
                <div class="sub">${tr('Обычный браузерный чат gemini.google.com пока не поддерживает добавление произвольных внешних MCP-серверов по URL. Для работы Gemini с SmartTech PM используйте вкладки «Gemini CLI» или «Antigravity / Code Assist» выше — они полностью поддерживают удалённый MCP-сервер с 2FA и вашими правами доступа.')}</div>
              </div>
            </div>
          </details>`;

        const adminMcpHtml = isAdminOrSuper && mcpAdminOverview ? (() => {
          const st = mcpAdminOverview.settings || {};
          const allConns = Array.isArray(mcpAdminOverview.connections) ? mcpAdminOverview.connections : [];
          const logs = Array.isArray(mcpAdminOverview.auditLogs) ? mcpAdminOverview.auditLogs : [];
          return `
            <details class="gd-admin-box mt-12">
              <summary><strong>${tr('Управление MCP (Super Admin)')}</strong> · ${allConns.length} ${tr('активных подключений')}</summary>
              ${isSuperAdmin ? `
                <form id="mcpAdminSettingsForm" class="mt-8">
                  <div class="mt-8"><label><input type="checkbox" name="enabled" ${st.enabled ? 'checked' : ''}> ${tr('Включить MCP сервер глобально')}</label></div>
                  <div class="mt-8"><label><input type="checkbox" name="personalTokensEnabled" ${st.personalTokensEnabled ? 'checked' : ''}> ${tr('Разрешить персональные API-токены MCP (Claude Code)')}</label></div>
                  <div class="integ-caps mt-8">
                    <span class="sub">${tr('Разрешённые роли MCP')}:</span>
                    ${['super_admin', 'admin', 'hr', 'manager', 'employee'].map(r => `<label class="badge b-mute"><input type="checkbox" name="allowedRoles" value="${r}" ${(st.allowedRoles || []).includes(r) ? 'checked' : ''}> ${esc(r)}</label>`).join(' ')}
                  </div>
                  <div class="integ-caps mt-8">
                    <span class="sub">${tr('Разрешённые права (Scopes)')}:</span>
                    ${['pm.read', 'pm.write', 'chat.read', 'chat.write', 'mail.read', 'mail.send', 'system.read'].map(sc => `<label class="badge b-mute"><input type="checkbox" name="allowedScopes" value="${sc}" ${(st.allowedScopes || []).includes(sc) ? 'checked' : ''}> ${esc(sc)}</label>`).join(' ')}
                  </div>
                  <div class="row mt-8">
                    <label>${tr('Лимит запросов в минуту')}<input type="number" name="rateLimitPerMin" min="10" max="1200" value="${Number(st.rateLimitPerMin || 120)}"></label>
                  </div>
                  <div class="actions mt-8">
                    <button type="submit" class="btn sm primary">${tr('Сохранить настройки MCP')}</button>
                  </div>
                </form>` : ''}
              <div class="mt-12">
                <strong>${tr('Авторизованные подключения сотрудников')}</strong>
                ${allConns.length ? `<table class="mt-8">
                  <tr><th>${tr('Сотрудник')}</th><th>${tr('Клиент')}</th><th>Scopes</th><th>${tr('Запросов')}</th><th></th></tr>
                  ${allConns.slice(0, 30).map(c => `<tr>
                    <td>${esc(c.userName)} <span class="sub">(${esc(c.userRole)})</span></td>
                    <td>${esc(c.clientName)}</td>
                    <td class="sub">${esc((c.scopes || []).join(', '))}</td>
                    <td>${Number(c.totalRequests || 0)}</td>
                    <td>${isSuperAdmin ? `<button type="button" class="btn sm danger-ghost" data-mcp-revoke="${c.id}">${tr('Отключить')}</button> <button type="button" class="btn sm" data-mcp-revoke-user="${c.userId}">${tr('Отозвать все')}</button>` : ''}</td>
                  </tr>`).join('')}
                </table>` : `<div class="sub mt-8">${tr('Нет активных подключений MCP')}</div>`}
              </div>
              <div class="mt-12">
                <strong>${tr('Журнал MCP')}</strong>
                ${logs.length ? `<table class="mt-8">
                  <tr><th>${tr('Время')}</th><th>${tr('Сотрудник')}</th><th>${tr('Действие')}</th><th>${tr('Статус')}</th></tr>
                  ${logs.slice(0, 20).map(l => `<tr>
                    <td class="sub">${esc(fmtDt(l.createdAt))}</td>
                    <td>${esc(l.userName || '—')}</td>
                    <td><code>${esc(l.action)}</code></td>
                    <td><span class="badge ${l.status === 'success' ? 'b-ok' : 'b-warn'}">${esc(l.status)}</span></td>
                  </tr>`).join('')}
                </table>` : `<div class="sub mt-8">${tr('Записей аудита MCP пока нет')}</div>`}
              </div>
            </details>`;
        })() : '';

        return `
        <section class="panel" id="mcpIntegrationPanel">
          <div class="integ-head">
            <div>
              <h2>${tr('Claude AI & Gemini / MCP')}</h2>
              <div class="sub">${tr('Удалённый MCP-сервер (OAuth 2.1 + персональные токены + обязательная 2FA) для безопасной работы Claude AI и Google Gemini с проектами, задачами, заявками, почтой и Nextcloud в пределах ваших прав.')}</div>
            </div>
            ${mcpBadge}
          </div>
          <div class="ro-grid mt-12">
            <div><span>${tr('Адрес MCP-сервера')}</span><code id="mcpEndpointDisplay">${esc(mcpStatus.endpointUrl || '')}</code></div>
            <div><span>${tr('Двухфакторная аутентификация (2FA)')}</span>${mcpStatus.mfaEnabled ? tr('Включена') : tr('Требуется включить 2FA')}</div>
            <div><span>${tr('Лимит запросов в минуту')}</span>${Number(mcpStatus.rateLimitPerMin || 120)} / мин</div>
          </div>
          <div class="actions mt-8">
            <button type="button" class="btn sm" id="btnCopyMcpUrl">${tr('Скопировать адрес MCP')}</button>
            ${isAdminOrSuper ? `<button type="button" class="btn sm" data-act="nav" data-view="mcp">${tr('Администрирование MCP')}</button>` : ''}
            ${!mcpStatus.mfaEnabled ? `<button type="button" class="btn sm primary" data-act="nav" data-view="settings/security">${tr('Настроить 2FA')}</button>` : ''}
          </div>
          ${connRowsHtml}
          ${guideHtml}
          ${personalTokenHtml}
          ${adminMcpHtml}
        </section>`;
      })() : ''}
      <div id="webmailPersonalSettingsMount"></div>`);

    window.SmartTechWebmail?.mountPersonalSettingsCard?.(
      document.getElementById('webmailPersonalSettingsMount'),
      {
        api: ctx.api,
        toast: ctx.toast,
        esc: ctx.esc,
        tr: ctx.tr,
        go: ctx.go,
        isAdmin: () => ['admin', 'super_admin'].includes(ctx.getMe?.()?.access),
        S: { me: ctx.getMe?.() },
      }
    );

    flushOAuthNotice();

    if (ncFlow && !ncConnected) scheduleNcFlowPoll(1500);

    const startForm = document.getElementById('ncLoginFlowForm');
    if (startForm) {
      startForm.onsubmit = e => {
        e.preventDefault();
        const btn = document.getElementById('btnNcStartFlow');
        startNextcloudLoginFlow({
          baseUrl: startForm.baseUrl.value.trim(),
          returnView: 'settings/integrations',
          triggerBtn: btn,
        });
      };
    }

    bindPendingNcFlowBanner(document.getElementById('view'));

    const ncTest = document.getElementById('btnNcTest');
    if (ncTest) ncTest.onclick = async () => {
      ncTest.disabled = true;
      try {
        await ctx.api('POST', '/api/integrations/nextcloud/test', {});
        cachedStatus = null;
        ctx.toast('Подключение Nextcloud активно');
      } catch (err) {
        cachedStatus = null;
        ctx.toast(err.message, true);
      }
      if (isCurrent()) renderIntegrationsSettings({ shell, isCurrent });
    };

    const ncDisc = document.getElementById('btnNcDisconnect');
    if (ncDisc) ncDisc.onclick = async () => {
      if (!confirm(AppI18n.translate('Отключить ваш аккаунт Nextcloud и удалить сохранённый токен?'))) return;
      try {
        await ctx.api('DELETE', '/api/integrations/nextcloud');
        cachedStatus = null;
        chat.state = null;
        chat.activeToken = '';
        chat.messages = [];
        ctx.toast('Nextcloud отключён');
        renderIntegrationsSettings({ shell, isCurrent });
      } catch (err) { ctx.toast(err.message, true); }
    };

    const gdConnect = document.getElementById('btnGdConnect');
    if (gdConnect) gdConnect.onclick = () => {
      startGoogleOAuthFlow({ returnView: 'settings/integrations', popup: false, triggerBtn: gdConnect });
    };

    const copyRedirectBtn = document.getElementById('btnCopyGdRedirect');
    if (copyRedirectBtn) copyRedirectBtn.onclick = async () => {
      const inp = document.getElementById('adminGoogleRedirectDisplay');
      const val = inp?.value || '';
      if (!val) return;
      try {
        await navigator.clipboard.writeText(val);
        ctx.toast('Redirect URI скопирован');
      } catch {
        inp?.select();
        ctx.toast('Скопируйте адрес из поля вручную');
      }
    };

    const copyMcpBtn = document.getElementById('btnCopyMcpUrl');
    if (copyMcpBtn) copyMcpBtn.onclick = async () => {
      const val = document.getElementById('mcpEndpointDisplay')?.textContent?.trim() || '';
      if (!val) return;
      try {
        await navigator.clipboard.writeText(val);
        ctx.toast('Скопировано');
      } catch { /* ignore */ }
    };

    document.querySelectorAll('[data-mcp-revoke]').forEach(btn => {
      btn.onclick = async () => {
        const cid = Number(btn.getAttribute('data-mcp-revoke'));
        if (!cid || !confirm(AppI18n.translate('Отключить выбранное подключение MCP?'))) return;
        btn.disabled = true;
        try {
          await ctx.api('DELETE', `/api/mcp/connections/${cid}`);
          ctx.toast('Подключение MCP отключено');
          if (isCurrent()) renderIntegrationsSettings({ shell, isCurrent });
        } catch (err) {
          btn.disabled = false;
          ctx.toast(err.message, true);
        }
      };
    });

    document.querySelectorAll('[data-mcp-revoke-user]').forEach(btn => {
      btn.onclick = async () => {
        const uid = Number(btn.getAttribute('data-mcp-revoke-user'));
        if (!uid || !confirm(AppI18n.translate('Отозвать все подключения MCP этого сотрудника?'))) return;
        btn.disabled = true;
        try {
          await ctx.api('POST', `/api/admin/mcp/users/${uid}/revoke-all`, {});
          ctx.toast('Все подключения MCP отозваны');
          if (isCurrent()) renderIntegrationsSettings({ shell, isCurrent });
        } catch (err) {
          btn.disabled = false;
          ctx.toast(err.message, true);
        }
      };
    });

    document.querySelectorAll('[data-mcp-guide-tab]').forEach(btn => {
      btn.onclick = () => {
        const key = btn.getAttribute('data-mcp-guide-tab');
        document.querySelectorAll('[data-mcp-guide-tab]').forEach(b => {
          const active = b.getAttribute('data-mcp-guide-tab') === key;
          b.classList.toggle('primary', active);
          b.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        document.querySelectorAll('[data-mcp-guide-panel]').forEach(p => {
          p.hidden = p.getAttribute('data-mcp-guide-panel') !== key;
        });
      };
    });

    document.querySelectorAll('[data-mcp-copy-snippet]').forEach(btn => {
      btn.onclick = async () => {
        const id = btn.getAttribute('data-mcp-copy-snippet');
        const el = id ? document.getElementById(id) : null;
        const text = el?.textContent || '';
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          ctx.toast('JSON-конфигурация скопирована');
        } catch {
          ctx.toast('Не удалось скопировать JSON', true);
        }
      };
    });

    document.querySelectorAll('[data-mcp-preset]').forEach(btn => {
      btn.onclick = () => {
        const inp = document.getElementById('mcpTokenLabelInput');
        if (inp) inp.value = btn.getAttribute('data-mcp-preset') || 'Gemini CLI';
      };
    });

    const mcpTokenForm = document.getElementById('mcpPersonalTokenForm');
    if (mcpTokenForm) {
      mcpTokenForm.onsubmit = async e => {
        e.preventDefault();
        const fd = new FormData(mcpTokenForm);
        const scopes = fd.getAll('scopes').map(String);
        try {
          const out = await ctx.api('POST', '/api/mcp/personal-tokens', {
            label: String(fd.get('label') || '').trim(),
            expiresInDays: Number(fd.get('expiresInDays') || 30),
            totpCode: String(fd.get('totpCode') || '').trim(),
            scopes,
          });
          const box = document.getElementById('mcpTokenOnceBox');
          const ep = document.getElementById('mcpEndpointDisplay')?.textContent?.trim() || `${location.origin}/mcp`;
          const readyGeminiCli = JSON.stringify({
            mcpServers: {
              'smarttech-pm': {
                httpUrl: ep,
                headers: { Authorization: `Bearer ${out.token}` },
              },
            },
          }, null, 2);
          const readyAntigravity = JSON.stringify({
            mcpServers: {
              'smarttech-pm': {
                serverUrl: ep,
                headers: { Authorization: `Bearer ${out.token}` },
              },
            },
          }, null, 2);
          if (box) {
            box.innerHTML = `<div class="alert-banner alert-warn mcp-token-once">
              <div><strong>${tr('Сохраните токен сейчас — он больше не будет показан:')}</strong></div>
              <code class="mcp-token-raw">${esc(out.token)}</code>
              <div class="actions mt-8">
                <button type="button" class="btn sm primary" id="btnCopyNewMcpToken">${tr('Копировать токен')}</button>
                <button type="button" class="btn sm" id="btnCopyReadyGeminiCli">${tr('Копировать готовый JSON для Gemini CLI')}</button>
                <button type="button" class="btn sm" id="btnCopyReadyAntigravity">${tr('Копировать готовый JSON для Antigravity')}</button>
              </div>
            </div>`;
            const copyVal = async (val, msg) => {
              try {
                await navigator.clipboard.writeText(val);
                ctx.toast(msg);
              } catch {
                ctx.toast('Не удалось скопировать', true);
              }
            };
            const bTok = document.getElementById('btnCopyNewMcpToken');
            if (bTok) bTok.onclick = () => copyVal(out.token, 'Токен MCP скопирован');
            const bGem = document.getElementById('btnCopyReadyGeminiCli');
            if (bGem) bGem.onclick = () => copyVal(readyGeminiCli, 'Готовый JSON для Gemini CLI скопирован');
            const bAg = document.getElementById('btnCopyReadyAntigravity');
            if (bAg) bAg.onclick = () => copyVal(readyAntigravity, 'Готовый JSON для Antigravity скопирован');
          }
          ctx.toast('Персональный токен MCP создан');
        } catch (err) {
          ctx.toast(err.message, true);
        }
      };
    }

    const mcpAdminForm = document.getElementById('mcpAdminSettingsForm');
    if (mcpAdminForm) {
      mcpAdminForm.onsubmit = async e => {
        e.preventDefault();
        const fd = new FormData(mcpAdminForm);
        try {
          await ctx.api('PUT', '/api/admin/mcp/settings', {
            enabled: mcpAdminForm.enabled.checked,
            personalTokensEnabled: mcpAdminForm.personalTokensEnabled.checked,
            allowedRoles: fd.getAll('allowedRoles').map(String),
            allowedScopes: fd.getAll('allowedScopes').map(String),
            rateLimitPerMin: Number(fd.get('rateLimitPerMin') || 120),
          });
          ctx.toast('Настройки MCP сохранены');
          if (isCurrent()) renderIntegrationsSettings({ shell, isCurrent });
        } catch (err) {
          ctx.toast(err.message, true);
        }
      };
    }

    const adminGoogleForm = document.getElementById('adminGoogleCfgForm');
    if (adminGoogleForm) {
      adminGoogleForm.onsubmit = async e => {
        e.preventDefault();
        const saveBtn = document.getElementById('btnSaveAdminGoogle');
        if (saveBtn) saveBtn.disabled = true;
        try {
          const payload = {
            clientId: adminGoogleForm.clientId.value.trim(),
            apiKey: adminGoogleForm.apiKey.value.trim(),
            appId: adminGoogleForm.appId.value.trim(),
            redirectUri: adminGoogleForm.redirectUri.value.trim(),
          };
          const sec = adminGoogleForm.clientSecret.value.trim();
          if (sec) payload.clientSecret = sec;
          await ctx.api('PUT', '/api/admin/integrations/google/config', payload);
          cachedStatus = null;
          ctx.toast('Центральная конфигурация Google сохранена');
          if (isCurrent()) renderIntegrationsSettings({ shell, isCurrent });
        } catch (err) {
          ctx.toast(err.message, true);
          if (saveBtn) saveBtn.disabled = false;
        }
      };
    }

    const gdTest = document.getElementById('btnGdTest');
    if (gdTest) gdTest.onclick = async () => {
      gdTest.disabled = true;
      try {
        await ctx.api('POST', '/api/integrations/google/test', {});
        cachedStatus = null;
        ctx.toast('Подключение Google Drive активно');
      } catch (err) {
        cachedStatus = null;
        ctx.toast(err.message, true);
      }
      if (isCurrent()) renderIntegrationsSettings({ shell, isCurrent });
    };

    const gdDisc = document.getElementById('btnGdDisconnect');
    if (gdDisc) gdDisc.onclick = async () => {
      if (!confirm(AppI18n.translate('Отключить ваш аккаунт Google Drive и отозвать сохранённый токен?'))) return;
      try {
        await ctx.api('DELETE', '/api/integrations/google');
        cachedStatus = null;
        ctx.toast('Google Drive отключён');
        renderIntegrationsSettings({ shell, isCurrent });
      } catch (err) { ctx.toast(err.message, true); }
    };
  }

  /* ==================== 2. Nextcloud Files & Read-Only Google Drive in #files ==================== */
  function filesSourceBarHtml() {
    const { tr } = ctx;
    return `<div class="filters tabs cloud-tabs" role="tablist" aria-label="${tr('Источник файлов')}">
      <button type="button" class="btn sm ${filesSource === 'internal' ? 'primary' : ''}" data-file-src="internal" role="tab" aria-selected="${filesSource === 'internal'}">${tr('Файлы Smart Tech')}</button>
      <button type="button" class="btn sm ${filesSource === 'nextcloud' ? 'primary' : ''}" data-file-src="nextcloud" role="tab" aria-selected="${filesSource === 'nextcloud'}">Nextcloud Files</button>
      <button type="button" class="btn sm ${filesSource === 'google_drive' ? 'primary' : ''}" data-file-src="google_drive" role="tab" aria-selected="${filesSource === 'google_drive'}">Google Drive</button>
    </div>`;
  }

  function bindFilesSourceBar(container, rerenderFiles) {
    container.querySelectorAll('[data-file-src]').forEach(btn => {
      btn.onclick = () => {
        const next = btn.dataset.fileSrc;
        if (next === filesSource) return;
        filesSource = next;
        rerenderFiles();
      };
    });
  }

  function breadcrumbsHtml(normPath) {
    const { esc, tr } = ctx;
    const parts = String(normPath || '/').split('/').filter(Boolean);
    let acc = '';
    const crumbs = [`<button type="button" class="link" data-nc-dir="/">${tr('Корень')}</button>`];
    for (const seg of parts) {
      acc += '/' + seg;
      crumbs.push(`<span class="muted">/</span><button type="button" class="link" data-nc-dir="${esc(acc)}">${esc(seg)}</button>`);
    }
    return `<div class="cloud-crumbs">${crumbs.join(' ')}</div>`;
  }

  async function openShareToTalkModal(file) {
    const { esc, tr, fmtBytes } = ctx;
    const opened = openSafeDialog(`<h3>${tr('Поделиться в Nextcloud Talk')}</h3><div class="empty">${tr('Загрузка чатов…')}</div>`);
    if (!opened) return;
    try {
      const listing = await ctx.api('GET', '/api/chat/talk/rooms');
      if (!listing.connected || !listing.talkInstalled) {
        opened.form.innerHTML = `
          <h3>${tr('Поделиться в Nextcloud Talk')}</h3>
          <div class="empty">${esc(listing.error || AppI18n.translate('Подключите ваш аккаунт Nextcloud в Настройках → Интеграции, чтобы отправлять файлы в Nextcloud Talk.'))}</div>
          <div class="actions mt-12">
            <button type="button" class="btn sm primary" id="shConnect">${tr('Подключить Nextcloud')}</button>
            <button type="button" class="btn sm" id="shClose">${tr('Закрыть')}</button>
          </div>`;
        opened.form.querySelector('#shConnect').onclick = e => {
          closeDialog();
          if (!listing.connected) {
            startNextcloudLoginFlow({ returnView: String(ctx.getView() || 'files'), triggerBtn: e.currentTarget });
          } else {
            ctx.go('settings/integrations');
          }
        };
        opened.form.querySelector('#shClose').onclick = closeDialog;
        return;
      }
      if (!listing.available) {
        opened.form.innerHTML = `
          <h3>${tr('Поделиться в Nextcloud Talk')}</h3>
          <div class="empty">${esc(listing.error || AppI18n.translate('Nextcloud Talk временно недоступен'))}</div>
          <div class="actions mt-12"><button type="button" class="btn sm" id="shClose">${tr('Закрыть')}</button></div>`;
        opened.form.querySelector('#shClose').onclick = closeDialog;
        return;
      }
      const rooms = listing.rooms || [];
      if (!rooms.length) {
        opened.form.innerHTML = `
          <h3>${tr('Поделиться в Nextcloud Talk')}</h3>
          <div class="empty">${tr('В вашем Nextcloud Talk пока нет доступных комнат.')}</div>
          <div class="actions mt-12">
            <button type="button" class="btn sm primary" id="shGoChat">${tr('Открыть чат')}</button>
            <button type="button" class="btn sm" id="shClose">${tr('Закрыть')}</button>
          </div>`;
        opened.form.querySelector('#shGoChat').onclick = () => { closeDialog(); ctx.go('chat'); };
        opened.form.querySelector('#shClose').onclick = closeDialog;
        return;
      }
      const hint = file.provider === 'nextcloud'
        ? AppI18n.translate('Файл передаётся средствами Nextcloud Talk без копирования на сервер Smart Tech и без создания публичной ссылки.')
        : AppI18n.translate('В Nextcloud Talk отправляется существующая ссылка Google Drive. Права доступа файла в Google Drive не изменяются.');
      opened.form.innerHTML = `
        <h3>${tr('Поделиться в Nextcloud Talk')}</h3>
        <div class="cloud-file-pill mb-8">
          <b>${esc(file.name)}</b>
          <span class="sub">${esc(file.provider === 'nextcloud' ? 'Nextcloud Files' : 'Google Drive')}${file.sizeBytes ? ' · ' + esc(fmtBytes(file.sizeBytes)) : ''}</span>
        </div>
        <label>${tr('Комната Nextcloud Talk')}
          <select id="shTarget">${rooms.map(r => `<option value="${esc(r.token)}">${esc(r.title)} (${esc(AppI18n.translate(r.kind === 'direct' ? 'Личный' : 'Группа'))})</option>`).join('')}</select>
        </label>
        <label>${tr('Комментарий (необязательно)')}
          <input type="text" id="shNote" maxlength="500" placeholder="${tr('Короткое пояснение к файлу…')}">
        </label>
        <div class="sub mt-8">${esc(hint)}</div>
        <div class="actions mt-12">
          <button type="button" class="btn sm" id="shClose">${tr('Отмена')}</button>
          <button type="button" class="btn sm primary" id="shSend">${tr('Отправить')}</button>
        </div>`;
      if (window.AppI18n?.localize) window.AppI18n.localize(opened.form);
      opened.form.querySelector('#shClose').onclick = closeDialog;
      opened.form.querySelector('#shSend').onclick = async () => {
        const btn = opened.form.querySelector('#shSend');
        btn.disabled = true;
        try {
          const token = opened.form.querySelector('#shTarget').value;
          const note = opened.form.querySelector('#shNote').value.trim();
          const attachment = file.provider === 'nextcloud'
            ? { provider: 'nextcloud', path: file.path }
            : { provider: 'google_drive', fileId: file.fileId || file.id };
          await ctx.api('POST', `/api/chat/talk/${encodeURIComponent(token)}/messages`, {
            body: note,
            clientRef: newClientRef(),
            attachment,
          });
          closeDialog();
          ctx.toast('Отправлено в Nextcloud Talk');
        } catch (err) {
          ctx.toast(err.message, true);
          btn.disabled = false;
        }
      };
    } catch (err) {
      opened.form.innerHTML = `<h3>${tr('Поделиться в Nextcloud Talk')}</h3><div class="empty">${esc(err.message)}</div><div class="actions mt-12"><button type="button" class="btn sm" id="shClose">${tr('Закрыть')}</button></div>`;
      opened.form.querySelector('#shClose').onclick = closeDialog;
    }
  }

  async function renderExternalFilesTab(rerenderFiles) {
    const viewEl = document.getElementById('view');
    const { esc, tr, fmtBytes, fmtDateTime } = ctx;
    const isCurrent = ctx.beginPageLoad('files');
    ctx.setHeader('Файлы и обмен', `<div class="hdr-actions"><button type="button" class="btn sm" data-act="nav" data-view="settings/integrations">${tr('Настроить интеграции')}</button></div>`);
    viewEl.innerHTML = `${filesSourceBarHtml()}<div class="panel empty" aria-busy="true">${tr('Загрузка…')}</div>`;
    bindFilesSourceBar(viewEl, rerenderFiles);

    if (filesSource === 'nextcloud') {
      try {
        const q = new URLSearchParams({ path: ncBrowser.path });
        if (ncBrowser.q) q.set('q', ncBrowser.q);
        const data = await ctx.api('GET', `/api/integrations/nextcloud/files?${q.toString()}`);
        if (!isCurrent()) return;
        ncBrowser.searchMode = data.searchMode || 'browse';
        const modeNote = ncBrowser.q
          ? `<span class="badge b-mute">${esc(ncBrowser.searchMode === 'webdav_search' ? 'WebDAV SEARCH' : AppI18n.translate('Фильтр папки'))}</span>`
          : '';
        viewEl.innerHTML = `
          ${filesSourceBarHtml()}
          <section class="panel">
            <div class="hdr-actions mb-8">
              <h2>Nextcloud Files</h2>
              ${modeNote}
              <input id="ncSearchInput" class="w-auto" placeholder="${tr('Поиск файлов…')}" value="${esc(ncBrowser.q)}">
              <button type="button" class="btn sm" id="ncSearchBtn">${tr('Найти')}</button>
              ${ncBrowser.q ? `<button type="button" class="btn sm" id="ncClearBtn">×</button>` : ''}
              <button type="button" class="btn sm" id="ncRefreshBtn">${tr('Обновить')}</button>
            </div>
            ${breadcrumbsHtml(data.path || '/')}
            <div class="sub mb-8">${tr('Файлы хранятся в вашем Nextcloud с исходными правами доступа и не дублируются на сервере Smart Tech.')}</div>
            ${data.items.length ? `<table><tr><th>${tr('Файл')}</th><th>${tr('Размер')}</th><th>${tr('Изменён')}</th><th></th></tr>
              ${data.items.map((item, idx) => `<tr>
                <td>${item.isDir
                  ? `<button type="button" class="link" data-nc-dir="${esc(item.path)}">📁 ${esc(item.name)}</button>`
                  : `<b>${esc(item.name)}</b><div class="sub">${esc(item.mimeType)}</div>`}</td>
                <td>${item.isDir ? '—' : esc(fmtBytes(item.sizeBytes))}</td>
                <td class="sub">${item.modifiedAt ? esc(fmtDateTime(item.modifiedAt)) : '—'}</td>
                <td class="row-actions">
                  ${item.isDir
                    ? `<button type="button" class="btn sm" data-nc-dir="${esc(item.path)}">${tr('Открыть')}</button>`
                    : `${(item.canPreviewInline || window.SmartTechFilePreview.kind(item.mimeType, item.name)) ? `<button type="button" class="btn sm" data-nc-prev="${idx}">${tr('Просмотр')}</button>` : ''}
                       ${safeExternalUrl(item.webUrl) ? `<a class="btn sm" href="${esc(safeExternalUrl(item.webUrl))}" target="_blank" rel="noopener noreferrer">${tr('Открыть')}</a>` : ''}
                       <a class="btn sm" href="/api/v1/integrations/nextcloud/files/content?path=${encodeURIComponent(item.path)}&mode=download">${tr('Скачать')}</a>
                       <button type="button" class="btn sm primary" data-nc-share="${idx}">${tr('В Talk')}</button>`}
                </td>
              </tr>`).join('')}
            </table>` : `<div class="empty">${tr('Файлов не найдено')}</div>`}
          </section>`;
        bindFilesSourceBar(viewEl, rerenderFiles);
        viewEl.querySelectorAll('[data-nc-dir]').forEach(b => b.onclick = () => {
          ncBrowser.path = b.dataset.ncDir;
          ncBrowser.q = '';
          renderExternalFilesTab(rerenderFiles);
        });
        const runSearch = () => { ncBrowser.q = viewEl.querySelector('#ncSearchInput').value.trim(); renderExternalFilesTab(rerenderFiles); };
        viewEl.querySelector('#ncSearchBtn').onclick = runSearch;
        viewEl.querySelector('#ncSearchInput').onkeydown = e => { if (e.key === 'Enter') runSearch(); };
        if (viewEl.querySelector('#ncClearBtn')) viewEl.querySelector('#ncClearBtn').onclick = () => { ncBrowser.q = ''; renderExternalFilesTab(rerenderFiles); };
        viewEl.querySelector('#ncRefreshBtn').onclick = async () => {
          const rq = new URLSearchParams({ path: ncBrowser.path, force: '1' });
          if (ncBrowser.q) rq.set('q', ncBrowser.q);
          await ctx.api('GET', `/api/integrations/nextcloud/files?${rq.toString()}`).catch(() => {});
          renderExternalFilesTab(rerenderFiles);
        };
        viewEl.querySelectorAll('[data-nc-prev]').forEach(b => b.onclick = () => {
          const item = data.items[Number(b.dataset.ncPrev)];
          if (!item) return;
          openNextcloudPreviewModal({
            title: item.name, item,
            mimeType: item.mimeType,
            webUrl: item.webUrl,
            previewUrl: `/api/v1/integrations/nextcloud/files/content?path=${encodeURIComponent(item.path)}&mode=preview&fileId=${encodeURIComponent(item.fileId || '')}`,
            downloadUrl: `/api/v1/integrations/nextcloud/files/content?path=${encodeURIComponent(item.path)}&mode=download`,
          });
        });
        viewEl.querySelectorAll('[data-nc-share]').forEach(b => b.onclick = () => {
          const item = data.items[Number(b.dataset.ncShare)];
          if (item) openShareToTalkModal(item);
        });
      } catch (err) {
        if (!isCurrent()) return;
        const needsConnect = err.code === 'INTEGRATION_NOT_CONNECTED' || err.code === 'INTEGRATION_REAUTH_REQUIRED';
        if (!ncFlow) ncFlow = loadNcFlowStorage();
        viewEl.innerHTML = `${filesSourceBarHtml()}<section class="panel"><div class="empty">${esc(err.message)}</div><div class="actions mt-12">${needsConnect
          ? `<button type="button" class="btn sm primary" id="btnFilesConnectNc">${tr(err.code === 'INTEGRATION_REAUTH_REQUIRED' ? 'Подключить заново' : 'Подключить Nextcloud')}</button>`
          : `<button type="button" class="btn sm primary" data-act="nav" data-view="settings/integrations">${tr('Перейти в Настройки → Интеграции')}</button>`}</div>${needsConnect ? pendingNcFlowBannerHtml() : ''}</section>`;
        bindFilesSourceBar(viewEl, rerenderFiles);
        const fConnect = viewEl.querySelector('#btnFilesConnectNc');
        if (fConnect) {
          fConnect.onclick = () => startNextcloudLoginFlow({ returnView: 'files', triggerBtn: fConnect });
        }
        if (needsConnect) {
          bindPendingNcFlowBanner(viewEl);
          if (ncFlow) scheduleNcFlowPoll(1500);
        }
      }
      return;
    }

    // Google Drive tab (strictly read-only: My Drive, Shared Company Drives, Shared with me, Picker, search, preview, open, share)
    try {
      const status = await fetchStatus();
      const pickerEnabled = Boolean(status?.config?.googlePickerEnabled);
      const googleConfigured = Boolean(status?.config?.googleConfigured);
      const gdConn = status?.googleDrive || {};
      if (!googleConfigured) {
        viewEl.innerHTML = `${filesSourceBarHtml()}<section class="panel"><div class="empty">${tr('Интеграция Google Drive ещё не включена администратором системы.')}</div>${ctx.getMe?.()?.access === 'super_admin' ? `<div class="actions mt-12"><button type="button" class="btn sm primary" data-act="nav" data-view="settings/integrations">${tr('Настроить Google Drive')}</button></div>` : ''}</section>`;
        bindFilesSourceBar(viewEl, rerenderFiles);
        return;
      }
      if (gdConn.status !== 'connected') {
        viewEl.innerHTML = `${filesSourceBarHtml()}<section class="panel"><div class="empty">${tr('Подключите ваш аккаунт Google для просмотра личного Диска и общих дисков компании.')}</div><div class="actions mt-12"><button type="button" class="btn sm primary" id="btnFilesConnectGd">${tr(gdConn.status === 'needs_reauth' ? 'Подключить заново' : 'Подключить Google Drive')}</button></div></section>`;
        bindFilesSourceBar(viewEl, rerenderFiles);
        const btn = viewEl.querySelector('#btnFilesConnectGd');
        if (btn) btn.onclick = () => startGoogleOAuthFlow({
          returnView: 'files',
          popup: true,
          triggerBtn: btn,
          onConnected: () => renderExternalFilesTab(rerenderFiles),
        });
        return;
      }

      const showingDrivesRoot = gdBrowser.mode === 'shared_drives' && !gdBrowser.driveId && !gdBrowser.q;
      if (showingDrivesRoot) {
        const dRes = await ctx.api('GET', '/api/integrations/google/drives');
        if (!isCurrent()) return;
        gdBrowser.drives = dRes.drives || [];
        gdBrowser.items = [];
        gdBrowser.nextPageToken = '';
      } else {
        const q = new URLSearchParams({ pageSize: '25', driveMode: gdBrowser.mode });
        if (gdBrowser.driveId) q.set('driveId', gdBrowser.driveId);
        if (gdBrowser.q) q.set('q', gdBrowser.q);
        else if (gdBrowser.folderId) q.set('folderId', gdBrowser.folderId);
        const data = await ctx.api('GET', `/api/integrations/google/files?${q.toString()}`);
        if (!isCurrent()) return;
        gdBrowser.items = data.items || [];
        gdBrowser.nextPageToken = data.nextPageToken || '';
      }

      const drawGd = () => {
        const crumbs = gdBrowser.stack.map((c, i) => `${i > 0 ? '<span class="muted">/</span> ' : ''}<button type="button" class="link" data-gd-crumb="${i}">${esc(i === 0 ? AppI18n.translate(c.name) : c.name)}</button>`).join(' ');
        const modeTabsHtml = `<div class="filters tabs mb-8">
          <button type="button" class="btn sm ${gdBrowser.mode === 'my_drive' ? 'primary' : ''}" data-gd-mode="my_drive">${tr('Мой диск')}</button>
          <button type="button" class="btn sm ${gdBrowser.mode === 'shared_drives' ? 'primary' : ''}" data-gd-mode="shared_drives">${tr('Общие диски')}</button>
          <button type="button" class="btn sm ${gdBrowser.mode === 'shared_with_me' ? 'primary' : ''}" data-gd-mode="shared_with_me">${tr('Доступные мне')}</button>
        </div>`;
        const tableHtml = showingDrivesRoot
          ? (gdBrowser.drives.length
            ? `<table><tr><th>${tr('Общий диск')}</th><th></th></tr>
                ${gdBrowser.drives.map((d, idx) => `<tr>
                  <td><button type="button" class="link" data-gd-drive="${idx}">🏢 ${esc(d.name)}</button></td>
                  <td class="row-actions"><button type="button" class="btn sm" data-gd-drive="${idx}">${tr('Открыть')}</button></td>
                </tr>`).join('')}
              </table>`
            : `<div class="empty">${tr('Общих дисков компании не найдено')}</div>`)
          : (gdBrowser.items.length
            ? `<table><tr><th>${tr('Файл')}</th><th>${tr('Размер')}</th><th>${tr('Изменён')}</th><th></th></tr>
                ${gdBrowser.items.map((item, idx) => `<tr>
                  <td>${item.isDir
                    ? `<button type="button" class="link" data-gd-dir="${idx}">📁 ${esc(item.name)}</button>`
                    : `<b>${esc(item.name)}</b><div class="sub">${esc(googleDriveFileBadge(item.mimeType))} · ${esc(item.mimeType)}</div>`}</td>
                  <td>${item.isDir || !item.sizeBytes ? '—' : esc(fmtBytes(item.sizeBytes))}</td>
                  <td class="sub">${item.modifiedAt ? esc(fmtDateTime(item.modifiedAt)) : '—'}</td>
                  <td class="row-actions">
                    ${item.isDir
                      ? `<button type="button" class="btn sm" data-gd-dir="${idx}">${tr('Открыть')}</button>`
                      : `${safeGooglePreviewUrl(item.previewUrl) ? `<button type="button" class="btn sm" data-gd-prev="${idx}">${tr('Просмотр')}</button>` : ''}
                         ${safeExternalUrl(item.webUrl) ? `<a class="btn sm" href="${esc(safeExternalUrl(item.webUrl))}" target="_blank" rel="noopener noreferrer">${tr('Открыть')}</a>` : ''}
                         <button type="button" class="btn sm primary" data-gd-share="${idx}">${tr('В Talk')}</button>`}
                  </td>
                </tr>`).join('')}
              </table>`
            : `<div class="empty">${tr('Файлов не найдено')}</div>`);

        viewEl.innerHTML = `
          ${filesSourceBarHtml()}
          <section class="panel">
            <div class="hdr-actions mb-8">
              <h2>Google Drive</h2>
              <span class="badge b-ok">${tr('Только чтение')}</span>
              ${pickerEnabled ? `<button type="button" class="btn sm primary" id="gdPickerBtn">${tr('Выбрать в Google Picker')}</button>` : ''}
              <input id="gdSearchInput" class="w-auto" placeholder="${tr('Поиск в Google Drive…')}" value="${esc(gdBrowser.q)}">
              <button type="button" class="btn sm" id="gdSearchBtn">${tr('Найти')}</button>
              ${gdBrowser.q ? `<button type="button" class="btn sm" id="gdClearBtn">×</button>` : ''}
              <button type="button" class="btn sm" id="gdRefreshBtn">${tr('Обновить')}</button>
            </div>
            ${modeTabsHtml}
            ${!gdBrowser.q && !showingDrivesRoot ? `<div class="cloud-crumbs">${crumbs}</div>` : ''}
            <div class="sub mb-8">${tr('Режим только для чтения. Файлы не копируются, не изменяются и их права доступа в Google Drive не меняются.')}</div>
            ${tableHtml}
            ${gdBrowser.nextPageToken ? `<div class="actions mt-12"><button type="button" class="btn sm" id="gdMoreBtn">${tr('Загрузить ещё')}</button></div>` : ''}
          </section>`;
        bindFilesSourceBar(viewEl, rerenderFiles);
        viewEl.querySelectorAll('[data-gd-mode]').forEach(b => b.onclick = () => {
          const nextMode = b.dataset.gdMode;
          gdBrowser.mode = nextMode;
          gdBrowser.driveId = '';
          gdBrowser.driveName = '';
          gdBrowser.q = '';
          if (nextMode === 'my_drive') {
            gdBrowser.folderId = 'root';
            gdBrowser.stack = [{ id: 'root', name: 'Мой диск' }];
          } else if (nextMode === 'shared_drives') {
            gdBrowser.folderId = '';
            gdBrowser.stack = [{ id: '', name: 'Общие диски' }];
          } else {
            gdBrowser.folderId = '';
            gdBrowser.stack = [{ id: '', name: 'Доступные мне' }];
          }
          renderExternalFilesTab(rerenderFiles);
        });
        viewEl.querySelectorAll('[data-gd-drive]').forEach(b => b.onclick = () => {
          const drv = gdBrowser.drives[Number(b.dataset.gdDrive)];
          if (!drv) return;
          gdBrowser.driveId = drv.id;
          gdBrowser.driveName = drv.name;
          gdBrowser.folderId = drv.id;
          gdBrowser.stack = [{ id: '', name: 'Общие диски' }, { id: drv.id, name: drv.name }];
          gdBrowser.q = '';
          renderExternalFilesTab(rerenderFiles);
        });
        if (viewEl.querySelector('#gdPickerBtn')) {
          viewEl.querySelector('#gdPickerBtn').onclick = () => launchGooglePicker(file => openShareToTalkModal(file)).catch(err => ctx.toast(err.message, true));
        }
        const runSearch = () => { gdBrowser.q = viewEl.querySelector('#gdSearchInput').value.trim(); renderExternalFilesTab(rerenderFiles); };
        viewEl.querySelector('#gdSearchBtn').onclick = runSearch;
        viewEl.querySelector('#gdSearchInput').onkeydown = e => { if (e.key === 'Enter') runSearch(); };
        if (viewEl.querySelector('#gdClearBtn')) viewEl.querySelector('#gdClearBtn').onclick = () => { gdBrowser.q = ''; renderExternalFilesTab(rerenderFiles); };
        viewEl.querySelector('#gdRefreshBtn').onclick = async () => {
          if (showingDrivesRoot) {
            await ctx.api('GET', '/api/integrations/google/drives?force=1').catch(() => {});
          } else {
            const rq = new URLSearchParams({ pageSize: '25', force: '1', driveMode: gdBrowser.mode });
            if (gdBrowser.driveId) rq.set('driveId', gdBrowser.driveId);
            if (gdBrowser.q) rq.set('q', gdBrowser.q); else if (gdBrowser.folderId) rq.set('folderId', gdBrowser.folderId);
            await ctx.api('GET', `/api/integrations/google/files?${rq.toString()}`).catch(() => {});
          }
          renderExternalFilesTab(rerenderFiles);
        };
        viewEl.querySelectorAll('[data-gd-crumb]').forEach(b => b.onclick = () => {
          const idx = Number(b.dataset.gdCrumb);
          gdBrowser.stack = gdBrowser.stack.slice(0, idx + 1);
          if (gdBrowser.mode === 'shared_drives' && idx === 0) {
            gdBrowser.driveId = '';
            gdBrowser.driveName = '';
            gdBrowser.folderId = '';
          } else {
            gdBrowser.folderId = gdBrowser.stack[idx].id;
          }
          gdBrowser.q = '';
          renderExternalFilesTab(rerenderFiles);
        });
        viewEl.querySelectorAll('[data-gd-dir]').forEach(b => b.onclick = () => {
          const item = gdBrowser.items[Number(b.dataset.gdDir)];
          if (!item) return;
          gdBrowser.stack.push({ id: item.id, name: item.name });
          gdBrowser.folderId = item.id;
          gdBrowser.q = '';
          renderExternalFilesTab(rerenderFiles);
        });
        viewEl.querySelectorAll('[data-gd-prev]').forEach(b => b.onclick = () => {
          const item = gdBrowser.items[Number(b.dataset.gdPrev)];
          if (item) openGooglePreviewModal(item);
        });
        viewEl.querySelectorAll('[data-gd-share]').forEach(b => b.onclick = () => {
          const item = gdBrowser.items[Number(b.dataset.gdShare)];
          if (item) openShareToTalkModal(item);
        });
        if (viewEl.querySelector('#gdMoreBtn')) {
          viewEl.querySelector('#gdMoreBtn').onclick = async () => {
            const btn = viewEl.querySelector('#gdMoreBtn');
            btn.disabled = true;
            try {
              const mq = new URLSearchParams({ pageSize: '25', pageToken: gdBrowser.nextPageToken, driveMode: gdBrowser.mode });
              if (gdBrowser.driveId) mq.set('driveId', gdBrowser.driveId);
              if (gdBrowser.q) mq.set('q', gdBrowser.q); else if (gdBrowser.folderId) mq.set('folderId', gdBrowser.folderId);
              const more = await ctx.api('GET', `/api/integrations/google/files?${mq.toString()}`);
              if (!isCurrent()) return;
              gdBrowser.items = [...gdBrowser.items, ...(more.items || [])];
              gdBrowser.nextPageToken = more.nextPageToken || '';
              drawGd();
            } catch (err) {
              ctx.toast(err.message, true);
              btn.disabled = false;
            }
          };
        }
      };
      drawGd();
    } catch (err) {
      if (!isCurrent()) return;
      const gdNeedsConnect = err.code === 'INTEGRATION_NOT_CONNECTED' || err.code === 'INTEGRATION_REAUTH_REQUIRED';
      viewEl.innerHTML = `${filesSourceBarHtml()}<section class="panel"><div class="empty">${esc(err.message)}</div><div class="actions mt-12">${gdNeedsConnect
        ? `<button type="button" class="btn sm primary" id="btnFilesConnectGd">${tr(err.code === 'INTEGRATION_REAUTH_REQUIRED' ? 'Подключить заново' : 'Подключить Google Drive')}</button>`
        : `<button type="button" class="btn sm primary" data-act="nav" data-view="settings/integrations">${tr('Перейти в Настройки → Интеграции')}</button>`}</div></section>`;
      bindFilesSourceBar(viewEl, rerenderFiles);
      const btn = viewEl.querySelector('#btnFilesConnectGd');
      if (btn) btn.onclick = () => startGoogleOAuthFlow({
        returnView: 'files',
        popup: true,
        triggerBtn: btn,
        onConnected: () => renderExternalFilesTab(rerenderFiles),
      });
    }
  }

  /* ---- Attachment Picker Dialog (Nextcloud Files & Read-Only Google Drive w/ Shared Drives) ---- */
  async function openAttachPickerModal(provider, onSelect, opts = {}) {
    const { esc, tr, fmtBytes } = ctx;
    if (provider === 'google_picker') {
      try {
        await launchGooglePicker(file => onSelect({
          provider: 'google_drive',
          fileId: file.id,
          name: file.name,
          sizeBytes: file.sizeBytes,
          mimeType: file.mimeType,
          webUrl: file.webUrl,
          previewUrl: file.previewUrl || '',
        }));
      } catch (err) {
        ctx.toast(err.message, true);
      }
      return;
    }
    const label = provider === 'nextcloud' ? 'Nextcloud Files' : 'Google Drive';
    const opened = openSafeDialog(`<h3>${esc(label)}</h3><div class="empty">${tr('Загрузка…')}</div>`, { wide: true });
    if (!opened) return;
    let curPath = '/';
    let curMode = 'my_drive';
    let curDriveId = '';
    let curFolder = 'root';
    let curQuery = '';
    let sharedDrives = [];

    const finishCancel = () => {
      closeDialog();
      if (typeof opts.onCancel === 'function') opts.onCancel();
    };

    let pickerLoadSeq = 0;
    const load = async () => {
      const seq = ++pickerLoadSeq;
      try {
        let items = [];
        let showingDrives = false;
        if (provider === 'nextcloud') {
          const q = new URLSearchParams({ path: curPath });
          if (curQuery) q.set('q', curQuery);
          items = (await ctx.api('GET', `/api/integrations/nextcloud/files?${q.toString()}`)).items || [];
        } else if (curMode === 'shared_drives' && !curDriveId && !curQuery) {
          showingDrives = true;
          sharedDrives = (await ctx.api('GET', '/api/integrations/google/drives')).drives || [];
        } else {
          const q = new URLSearchParams({ pageSize: '25', driveMode: curMode });
          if (curDriveId) q.set('driveId', curDriveId);
          if (curQuery) q.set('q', curQuery);
          else if (curFolder) q.set('folderId', curFolder);
          items = (await ctx.api('GET', `/api/integrations/google/files?${q.toString()}`)).items || [];
        }
        if (seq !== pickerLoadSeq || !opened.dlg?.isConnected) return;
        const footNote = provider === 'nextcloud'
          ? (opts.mode === 'attach'
              ? 'Файл скачивается и сохраняется в хранилище Smart Tech; исходный файл Nextcloud не изменяется.'
              : 'Файл отправляется через Nextcloud Talk без дублирования на сервере Smart Tech.')
          : (opts.mode === 'attach' ? 'Файл скачивается и сохраняется в хранилище Smart Tech; исходный файл Google Drive не изменяется.' : 'Прикрепляется прямая ссылка Google Drive без копирования и изменения прав доступа.');
        const modeBar = provider === 'google_drive' ? `
          <div class="filters tabs mb-8">
            <button type="button" class="btn sm ${curMode === 'my_drive' ? 'primary' : ''}" data-pk-mode="my_drive">${tr('Мой диск')}</button>
            <button type="button" class="btn sm ${curMode === 'shared_drives' ? 'primary' : ''}" data-pk-mode="shared_drives">${tr('Общие диски')}</button>
            <button type="button" class="btn sm ${curMode === 'shared_with_me' ? 'primary' : ''}" data-pk-mode="shared_with_me">${tr('Доступные мне')}</button>
            ${opts.pickerEnabled ? `<button type="button" class="btn sm" id="pkNativePicker">Google Picker</button>` : ''}
          </div>` : '';
        const listHtml = showingDrives
          ? (sharedDrives.length ? sharedDrives.map((d, i) => `
              <button type="button" class="picker-row" data-pk-drive="${i}">
                <span class="picker-name">🏢 ${esc(d.name)}</span>
                <span class="sub">${tr('Общий диск')}</span>
              </button>`).join('') : `<div class="empty">${tr('Общих дисков компании не найдено')}</div>`)
          : (items.length ? items.map((it, i) => `
              <button type="button" class="picker-row" data-pk-idx="${i}">
                <span class="picker-name">${it.isDir ? '📁 ' : '📄 '}${esc(it.name)}</span>
                <span class="sub">${it.isDir ? tr('Папка') : ([provider === 'google_drive' ? googleDriveFileBadge(it.mimeType) : '', it.sizeBytes ? fmtBytes(it.sizeBytes) : ''].filter(Boolean).join(' · '))}</span>
              </button>`).join('') : `<div class="empty">${tr('Файлов не найдено')}</div>`);

        const showUp = (provider === 'nextcloud' && curPath !== '/')
          || (provider === 'google_drive' && (curFolder && curFolder !== 'root' || curDriveId));

        opened.form.innerHTML = `
          <h3>${esc(label)}</h3>
          ${modeBar}
          <div class="hdr-actions mb-8">
            <input id="pkSearch" class="w-auto" placeholder="${tr('Поиск…')}" value="${esc(curQuery)}">
            <button type="button" class="btn sm" id="pkGo">${tr('Найти')}</button>
            ${showUp ? `<button type="button" class="btn sm" id="pkUp">↑ ${tr('Наверх')}</button>` : ''}
          </div>
          <div class="picker-list">${listHtml}</div>
          <div class="sub mt-8">${tr(footNote)}</div>
          <div class="actions mt-12">
            <button type="button" class="btn sm" id="pkClose">${tr('Отмена')}</button>
          </div>`;
        if (window.AppI18n?.localize) window.AppI18n.localize(opened.form);
        opened.form.querySelector('#pkClose').onclick = finishCancel;
        const nativeBtn = opened.form.querySelector('#pkNativePicker');
        if (nativeBtn) {
          nativeBtn.onclick = async () => {
            closeDialog();
            try {
              await launchGooglePicker(file => onSelect({
                provider: 'google_drive',
                fileId: file.id,
                name: file.name,
                sizeBytes: file.sizeBytes,
                mimeType: file.mimeType,
                webUrl: file.webUrl || '',
                previewUrl: file.previewUrl || '',
              }));
            } catch (err) {
              ctx.toast(err.message, true);
              if (typeof opts.onCancel === 'function') opts.onCancel();
            }
          };
        }
        opened.form.querySelectorAll('[data-pk-mode]').forEach(btn => btn.onclick = () => {
          curMode = btn.dataset.pkMode;
          curDriveId = '';
          curFolder = curMode === 'my_drive' ? 'root' : '';
          curQuery = '';
          load();
        });
        opened.form.querySelectorAll('[data-pk-drive]').forEach(btn => btn.onclick = () => {
          const drv = sharedDrives[Number(btn.dataset.pkDrive)];
          if (!drv) return;
          curDriveId = drv.id;
          curFolder = drv.id;
          curQuery = '';
          load();
        });
        const doSearch = () => { curQuery = opened.form.querySelector('#pkSearch').value.trim(); load(); };
        opened.form.querySelector('#pkGo').onclick = doSearch;
        opened.form.querySelector('#pkSearch').onkeydown = e => { if (e.key === 'Enter') doSearch(); };
        const upBtn = opened.form.querySelector('#pkUp');
        if (upBtn) upBtn.onclick = () => {
          if (provider === 'nextcloud') {
            const parts = curPath.split('/').filter(Boolean);
            parts.pop();
            curPath = parts.length ? '/' + parts.join('/') : '/';
          } else if (curMode === 'shared_drives') {
            if (curFolder && curFolder !== curDriveId) curFolder = curDriveId;
            else { curDriveId = ''; curFolder = ''; }
          } else {
            curFolder = curMode === 'my_drive' ? 'root' : '';
          }
          curQuery = '';
          load();
        };
        opened.form.querySelectorAll('[data-pk-idx]').forEach(btn => btn.onclick = () => {
          const it = items[Number(btn.dataset.pkIdx)];
          if (!it) return;
          if (it.isDir) {
            if (provider === 'nextcloud') curPath = it.path;
            else curFolder = it.id;
            curQuery = '';
            return load();
          }
          closeDialog();
          onSelect({
            provider,
            path: it.path,
            fileId: it.fileId || it.id,
            name: it.name,
            sizeBytes: it.sizeBytes,
            mimeType: it.mimeType,
            webUrl: it.webUrl || '',
            previewUrl: it.previewUrl || '',
          });
        });
      } catch (err) {
        const ncNeedsConnect = provider === 'nextcloud' && (err.code === 'INTEGRATION_NOT_CONNECTED' || err.code === 'INTEGRATION_REAUTH_REQUIRED');
        const gdNeedsConnect = provider === 'google_drive' && (err.code === 'INTEGRATION_NOT_CONNECTED' || err.code === 'INTEGRATION_REAUTH_REQUIRED');
        const btnLabel = ncNeedsConnect ? 'Подключить Nextcloud' : (gdNeedsConnect ? 'Подключить Google Drive' : 'Интеграции');
        opened.form.innerHTML = `<h3>${esc(label)}</h3><div class="empty">${esc(err.message)}</div><div class="actions mt-12"><button type="button" class="btn sm primary" id="pkCfg">${tr(btnLabel)}</button><button type="button" class="btn sm" id="pkClose">${tr('Закрыть')}</button></div>`;
        opened.form.querySelector('#pkCfg').onclick = () => {
          closeDialog();
          if (ncNeedsConnect) startNextcloudLoginFlow({ returnView: String(opts.returnView || ctx.getView() || 'chat') });
          else if (gdNeedsConnect) startGoogleOAuthFlow({
            returnView: String(opts.returnView || ctx.getView() || ''),
            popup: true,
            onConnected: () => openAttachPickerModal(provider, onSelect, opts),
          });
          else ctx.go('settings/integrations');
        };
        opened.form.querySelector('#pkClose').onclick = finishCancel;
      }
    };
    load();
  }

  /* ==================== 3. Exclusive Nextcloud Talk Chat View ==================== */
  function isChatActiveView() {
    return Boolean(ctx?.getMe()) && String(ctx.getView() || '').split('/')[0] === 'chat';
  }

  function isSinglePaneChat() {
    return Boolean(window.matchMedia?.('(max-width: 960px)').matches);
  }

  function getUnreadTalkCount() {
    return (chat.state?.rooms || []).reduce((sum, r) => sum + Number(r?.unreadCount || 0), 0);
  }

  function notifyUnreadChanged() {
    try { ctx?.onChatUnreadChange?.(getUnreadTalkCount()); } catch { /* ignore */ }
  }

  async function syncUnreadSummary({ force = false } = {}) {
    if (!ctx?.getMe?.() || !ctx.isOnline() || isChatActiveView() || unreadPollInFlight) return;
    const pol = getNcPolicy();
    if (!force && (!pol.unreadPollingEnabled || !pol.allowBackground || pol.pauseBackground || pol.suspendAll)) return;
    if (pol.suspendAll) return;
    const intervalMs = Math.max(60_000, Number(pol.unreadPollIntervalSeconds || 120) * 1000);
    const now = Date.now();
    const sharedTs = Math.max(lastUnreadPollMs, readSharedTs(NC_UNREAD_TS_KEY));
    if (!force && now - sharedTs < intervalMs) return;
    if (!force && chat.state && (!chat.state.connected || !chat.state.talkInstalled)) return;
    unreadPollInFlight = true;
    lastUnreadPollMs = now;
    writeSharedTs(NC_UNREAD_TS_KEY, now);
    try {
      const qs = force ? '?force=1' : '?source=unread_poll';
      const res = await ctx.api('GET', `/api/chat/talk/rooms${qs}`);
      if (res?.pollingDisabled) return;
      if (res.connected && !res.available && chat.state?.rooms?.length) {
        chat.state = { ...chat.state, available: false, error: res.error, code: res.code };
      } else {
        chat.state = res;
      }
      broadcastNcSync({ type: 'rooms', ts: Date.now(), state: chat.state });
      notifyUnreadChanged();
    } catch { /* non-fatal: never interrupt workspace */ }
    finally { unreadPollInFlight = false; }
  }

  function mergeTalkMessages(existing, incoming) {
    const map = new Map();
    const refs = new Set();
    for (const m of [...existing, ...incoming]) {
      if (!m || !m.id) continue;
      if (m.referenceId) {
        const rk = `${m.roomToken}:${m.referenceId}`;
        if (refs.has(rk) && !map.has(m.id)) continue;
        refs.add(rk);
      }
      map.set(m.id, m);
    }
    return [...map.values()].sort((a, b) => Number(a.id) - Number(b.id));
  }

  function activeRoom() {
    if (!chat.activeToken || !chat.state?.rooms) return null;
    return chat.state.rooms.find(r => r.token === chat.activeToken) || null;
  }

  function scheduleActiveSync(customMs = null) {
    stopChatSync();
    if (!isChatActiveView() || !chat.activeToken || document.visibilityState !== 'visible' || !ctx.isOnline()) return;
    const pol = getNcPolicy();
    if (pol.suspendAll || pol.pauseBackground || pol.operatingMode === 'manual') return;
    const baseMs = Math.max(5_000, Number(pol.talkPollIntervalSeconds || 20) * 1000);
    const delayMs = Math.max(baseMs, Number(customMs || chat.syncDelayMs || baseMs));
    chat.syncTimer = setTimeout(() => {
      const sharedChatTs = readSharedTs(NC_CHAT_TS_PREFIX + chat.activeToken);
      if (Date.now() - sharedChatTs < Math.max(4_000, baseMs - 1500)) {
        scheduleActiveSync(baseMs);
        return;
      }
      syncActiveMessages({ incremental: true }).catch(() => {});
    }, delayMs);
  }

  async function markActiveAsRead() {
    const room = activeRoom();
    if (!room || !room.unreadCount || !chat.messages.length) return;
    const maxId = chat.messages[chat.messages.length - 1]?.id || 0;
    if (!maxId) return;
    try {
      await ctx.api('POST', `/api/chat/talk/${encodeURIComponent(room.token)}/read`, { lastReadMessage: maxId });
      room.unreadCount = 0;
      paintRoomList();
      notifyUnreadChanged();
    } catch { /* non-fatal */ }
  }

  async function syncActiveMessages({ incremental = false, loadOlder = false, force = false } = {}) {
    if (!isChatActiveView() || !chat.activeToken || chat.syncing) return;
    chat.syncing = true;
    const seq = chat.loadSeq;
    const token = chat.activeToken;
    const scrollBox = document.getElementById('chatMessages');
    const wasNearBottom = scrollBox ? (scrollBox.scrollHeight - scrollBox.scrollTop - scrollBox.clientHeight < 72) : true;
    const prevHeight = scrollBox ? scrollBox.scrollHeight : 0;

    try {
      const q = new URLSearchParams({ limit: '40' });
      if (force) q.set('force', '1');
      if (incremental) {
        const since = chat.lastGivenId || chat.messages[chat.messages.length - 1]?.id || 0;
        if (since > 0) q.set('sinceId', String(since));
      } else if (loadOlder && chat.oldestId) {
        q.set('beforeId', String(chat.oldestId));
      }
      const res = await ctx.api('GET', `/api/chat/talk/${encodeURIComponent(token)}/messages?${q.toString()}`);
      if (seq !== chat.loadSeq || !isChatActiveView()) return;
      const prevLen = chat.messages.length;
      chat.messages = (incremental || loadOlder) ? mergeTalkMessages(chat.messages, res.messages || []) : (res.messages || []);
      const addedCount = chat.messages.length - prevLen;
      if (!incremental) {
        chat.hasMore = Boolean(res.hasMore);
        if (res.oldestId) chat.oldestId = res.oldestId;
      }
      if (res.lastGivenId) chat.lastGivenId = Math.max(chat.lastGivenId, res.lastGivenId);
      chat.syncError = null;
      paintMessages();
      const box = document.getElementById('chatMessages');
      if (box) {
        if (loadOlder) box.scrollTop = Math.max(0, box.scrollHeight - prevHeight);
        else if (!incremental || wasNearBottom || addedCount > 0) box.scrollTop = box.scrollHeight;
      }
      const basePollMs = Math.max(5_000, Number(getNcPolicy().talkPollIntervalSeconds || 20) * 1000);
      writeSharedTs(NC_CHAT_TS_PREFIX + token, Date.now());
      if (addedCount > 0) {
        chat.syncDelayMs = basePollMs;
        markActiveAsRead();
        broadcastNcSync({ type: 'messages', token, ts: Date.now(), messages: res.messages || [], lastGivenId: chat.lastGivenId });
      } else if (incremental) {
        chat.syncDelayMs = Math.min(Math.max(60_000, basePollMs * 3), Math.round(Math.max(chat.syncDelayMs, basePollMs) * 1.5));
      } else {
        chat.syncDelayMs = basePollMs;
        markActiveAsRead();
      }
    } catch (err) {
      if (seq !== chat.loadSeq || !isChatActiveView()) return;
      chat.syncError = { code: err.code || 'UPSTREAM_ERROR', message: err.message };
      paintSyncBanner();
      chat.syncDelayMs = Math.min(120_000, Math.max(30_000, chat.syncDelayMs * 2));
    } finally {
      chat.syncing = false;
      scheduleActiveSync();
    }
  }

  function filteredRooms() {
    const rooms = chat.state?.rooms || [];
    const q = chat.search.trim().toLowerCase();
    return rooms
      .filter(r => {
        if (chat.filter === 'direct') return r.kind === 'direct';
        if (chat.filter === 'group') return r.kind !== 'direct';
        return true;
      })
      .filter(r => !q || `${r.title} ${r.lastMessage?.body || ''}`.toLowerCase().includes(q));
  }

  function matchChatUser(actorId, displayName) {
    const users = typeof ctx?.getUsers === 'function' ? (ctx.getUsers() || []) : [];
    const aid = String(actorId || '').trim().toLowerCase();
    const dname = String(displayName || '').trim().toLowerCase();
    return users.find(u => {
      const email = String(u.email || '').trim().toLowerCase();
      const local = email.split('@')[0];
      const uname = String(u.name || '').trim().toLowerCase();
      return (aid && ((email && aid === email) || (local && aid === local)))
        || (dname && uname && dname === uname);
    }) || null;
  }

  function paintRoomList() {
    const el = document.getElementById('chatList');
    if (!el || !chat.state) return;
    const { esc, tr, fmtDateTime } = ctx;
    const items = filteredRooms();
    if (!items.length) {
      el.innerHTML = `<div class="empty">${tr('Чатов пока нет')}</div>`;
      return;
    }
    el.innerHTML = items.map(r => {
      const selected = r.token === chat.activeToken;
      const snippet = r.lastMessage ? `${r.lastMessage.senderName}: ${r.lastMessage.body}` : AppI18n.translate('Нет сообщений');
      const time = r.lastActivityAt ? fmtDateTime(r.lastActivityAt) : '';
      const kindLabel = r.kind === 'direct' ? tr('Личный') : r.kind === 'public' ? tr('Публичный') : tr('Группа');
      const peerUser = r.kind === 'direct' ? matchChatUser('', r.title) : null;
      const peerFlag = peerUser && ctx?.flagHtml ? ctx.flagHtml(peerUser, { size: 12 }) : '';
      const peerAvatar = peerUser && ctx?.avatarHtml ? ctx.avatarHtml(peerUser, 'xs') : '';
      return `<button type="button" class="chat-item ${selected ? 'active' : ''}" data-talk-open="${esc(r.token)}">
        <div class="chat-item-top">
          <b class="chat-item-title chat-room-who">${peerAvatar}<span>${esc(r.title)}</span>${peerFlag}</b>
          ${time ? `<span class="chat-item-time">${esc(time)}</span>` : ''}
        </div>
        <div class="chat-item-mid">
          <span class="chat-item-snippet">${esc(snippet)}</span>
          ${r.unreadCount > 0 ? `<span class="badge b-warn">${r.unreadCount > 99 ? '99+' : r.unreadCount}</span>` : ''}
        </div>
        <div class="chat-item-foot"><span class="chat-src chat-src-talk">${kindLabel}</span></div>
      </button>`;
    }).join('');
    el.querySelectorAll('[data-talk-open]').forEach(btn => btn.onclick = () => openRoom(btn.dataset.talkOpen));
  }

  function paintSyncBanner() {
    const banner = document.getElementById('chatSyncBanner');
    if (!banner) return;
    const { esc, tr } = ctx;
    if (!chat.syncError) {
      banner.hidden = true;
      banner.innerHTML = '';
      return;
    }
    const needsAuth = chat.syncError.code === 'INTEGRATION_REAUTH_REQUIRED' || chat.syncError.code === 'INTEGRATION_NOT_CONNECTED';
    banner.hidden = false;
    banner.innerHTML = `<span>${esc(chat.syncError.message || AppI18n.translate('Nextcloud Talk временно недоступен'))}</span>
      <div class="hdr-actions">
        ${needsAuth
          ? `<button type="button" class="btn sm" id="btnChatReconnectNc">${tr('Подключить Nextcloud')}</button>`
          : `<button type="button" class="btn sm" id="btnChatRetrySync">${tr('Повторить')}</button>`}
      </div>`;
    const rnc = banner.querySelector('#btnChatReconnectNc');
    if (rnc) rnc.onclick = () => startNextcloudLoginFlow({ returnView: 'chat', triggerBtn: rnc });
    const rb = banner.querySelector('#btnChatRetrySync');
    if (rb) rb.onclick = () => { chat.syncDelayMs = 5000; syncActiveMessages({ incremental: chat.messages.length > 0, force: true }); };
  }

  function talkAttachmentHtml(att) {
    const { esc, tr, fmtBytes } = ctx;
    const safeWeb = safeExternalUrl(att.webUrl);
    const hasPath = Boolean(att.remotePath);
    const prevUrl = hasPath ? `/api/v1/integrations/nextcloud/files/content?path=${encodeURIComponent(att.remotePath)}&mode=preview&fileId=${encodeURIComponent(att.remoteFileId || '')}` : '';
    const dlUrl = hasPath ? `/api/v1/integrations/nextcloud/files/content?path=${encodeURIComponent(att.remotePath)}&mode=download` : '';
    return `<div class="chat-att">
      <div class="chat-att-info">
        <b>📎 ${esc(att.fileName)}</b>
        <div class="sub">Nextcloud Files${att.sizeBytes ? ' · ' + esc(fmtBytes(att.sizeBytes)) : ''}</div>
      </div>
      <div class="chat-att-actions">
        ${att.canPreviewInline && prevUrl ? `<button type="button" class="btn sm" data-talk-prev="${esc(prevUrl)}" data-talk-dl="${esc(dlUrl)}" data-talk-web="${esc(safeWeb)}" data-talk-mime="${esc(att.mimeType)}" data-talk-name="${esc(att.fileName)}">${tr('Просмотр')}</button>` : ''}
        ${safeWeb ? `<a class="btn sm" href="${esc(safeWeb)}" target="_blank" rel="noopener noreferrer">${tr('Открыть')}</a>` : ''}
        ${dlUrl ? `<a class="btn sm" href="${esc(dlUrl)}">${tr('Скачать')}</a>` : ''}
      </div>
    </div>`;
  }

  function renderMessageText(text) {
    const { esc } = ctx;
    const parts = String(text || '').split(/(https:\/\/[^\s<>"]+)/g);
    return parts.map((p, i) => {
      if (i % 2 === 1) {
        const safe = safeExternalUrl(p);
        if (safe) return `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${esc(p)}</a>`;
      }
      return esc(p);
    }).join('').replace(/\n/g, '<br>');
  }

  function paintMessages() {
    paintSyncBanner();
    const box = document.getElementById('chatMessages');
    if (!box) return;
    const { esc, tr, fmtDateTime } = ctx;
    const olderBtn = chat.hasMore
      ? `<div class="chat-older"><button type="button" class="btn sm" id="btnChatOlder">${tr('Загрузить ранние сообщения')}</button></div>`
      : '';
    if (!chat.messages.length) {
      box.innerHTML = `${olderBtn}<div class="empty">${tr('Сообщений пока нет. Напишите первым!')}</div>`;
    } else {
      box.innerHTML = olderBtn + chat.messages.map((m, idx) => {
        if (m.messageType === 'system' || m.messageType === 'comment_deleted') {
          return `<div class="chat-sys">${esc(m.senderName)} · ${esc(m.body)} <span class="sub">${esc(fmtDateTime(m.createdAt))}</span></div>`;
        }
        const replyHtml = m.replyTo
          ? `<div class="chat-quote"><b>${esc(m.replyTo.senderName)}</b><span>${esc(m.replyTo.body)}</span></div>`
          : '';
        const attsHtml = (m.attachments || []).map(talkAttachmentHtml).join('');
        const matched = matchChatUser(m.senderActorId, m.senderName);
        const senderAvatar = matched && ctx?.avatarHtml ? ctx.avatarHtml(matched, 'xs') : '';
        const senderFlag = matched && ctx?.flagHtml ? ctx.flagHtml(matched, { size: 12 }) : '';
        return `<article class="chat-msg ${m.isSelf ? 'self' : ''}">
          <div class="chat-msg-head">
            <span class="chat-msg-sender">${senderAvatar}<b>${esc(m.senderName)}</b>${senderFlag}</span>
            <span class="chat-msg-time">${esc(fmtDateTime(m.createdAt))}</span>
            <button type="button" class="link chat-reply-btn" data-msg-reply="${idx}">${tr('Ответить')}</button>
          </div>
          ${replyHtml}
          ${m.body ? `<div class="chat-msg-body">${renderMessageText(m.body)}</div>` : ''}
          ${attsHtml}
        </article>`;
      }).join('');
    }
    const older = box.querySelector('#btnChatOlder');
    if (older) older.onclick = () => syncActiveMessages({ loadOlder: true });
    box.querySelectorAll('[data-msg-reply]').forEach(btn => btn.onclick = () => {
      const m = chat.messages[Number(btn.dataset.msgReply)];
      if (!m) return;
      chat.replyTo = { id: m.id, senderName: m.senderName, body: (m.body || '📎').slice(0, 140) };
      paintComposerMeta();
      document.getElementById('chatInput')?.focus();
    });
    box.querySelectorAll('[data-talk-prev]').forEach(btn => btn.onclick = () => {
      openNextcloudPreviewModal({
        title: btn.dataset.talkName,
        mimeType: btn.dataset.talkMime,
        previewUrl: btn.dataset.talkPrev,
        downloadUrl: btn.dataset.talkDl,
        webUrl: btn.dataset.talkWeb,
      });
    });
  }

  function paintComposerMeta() {
    const meta = document.getElementById('chatComposerMeta');
    if (!meta) return;
    const { esc, fmtBytes } = ctx;
    const parts = [];
    if (chat.replyTo) {
      parts.push(`<div class="chat-meta-pill"><span>↩ <b>${esc(chat.replyTo.senderName)}:</b> ${esc(chat.replyTo.body)}</span><button type="button" class="link" id="btnClearReply">×</button></div>`);
    }
    if (chat.pendingAttachment) {
      const a = chat.pendingAttachment;
      parts.push(`<div class="chat-meta-pill"><span>📎 <b>${esc(a.name)}</b> ${a.sizeBytes ? `<span class="sub">(${esc(fmtBytes(a.sizeBytes))})</span>` : ''}</span><button type="button" class="link" id="btnClearAtt">×</button></div>`);
    }
    meta.innerHTML = parts.join('');
    meta.hidden = !parts.length;
    const cr = meta.querySelector('#btnClearReply');
    if (cr) cr.onclick = () => { chat.replyTo = null; paintComposerMeta(); };
    const ca = meta.querySelector('#btnClearAtt');
    if (ca) ca.onclick = () => { chat.pendingAttachment = null; paintComposerMeta(); };
  }

  function openRoom(token, { updateRoute = true } = {}) {
    stopChatSync();
    chat.loadSeq += 1;
    chat.activeToken = token;
    chat.messages = [];
    chat.hasMore = false;
    chat.oldestId = null;
    chat.lastGivenId = 0;
    chat.syncError = null;
    chat.replyTo = null;
    chat.pendingAttachment = null;
    chat.pendingClientRef = '';
    chat.syncDelayMs = 5000;
    chat.syncing = false;
    if (updateRoute) {
      ctx?.setChatRoute?.(token, { push: isSinglePaneChat() });
    }
    paintChatShell();
    syncActiveMessages({ incremental: false });
  }

  function openNewTalkRoomModal() {
    const { esc, tr } = ctx;
    const ncPeers = chat.state?.colleagues || [];
    const opened = openSafeDialog(`
      <h3>${tr('Новая комната Nextcloud Talk')}</h3>
      <label>${tr('Тип комнаты')}
        <select id="tkType">
          <option value="2">${tr('Групповая комната')}</option>
          <option value="1">${tr('Личная беседа (1 на 1)')}</option>
        </select>
      </label>
      <label id="tkNameWrap">${tr('Название комнаты')}
        <input type="text" id="tkName" maxlength="150" placeholder="${tr('Например: Проект А')}">
      </label>
      <div id="tkInviteWrap" hidden>
        ${ncPeers.length ? `<label>${tr('Сотрудник с подключённым Nextcloud')}
          <select id="tkPeer"><option value="">${tr('— Или введите логин ниже —')}</option>${ncPeers.map(u => `<option value="${u.id}">${esc(u.name)}</option>`).join('')}</select>
        </label>` : ''}
        <label>${tr('Логин пользователя в Nextcloud')}
          <input type="text" id="tkInvite" maxlength="190" autocomplete="off">
        </label>
      </div>
      <div class="actions mt-12">
        <button type="button" class="btn sm" id="tkCancel">${tr('Отмена')}</button>
        <button type="button" class="btn sm primary" id="tkCreate">${tr('Создать')}</button>
      </div>`);
    if (!opened) return;
    const typeSel = opened.form.querySelector('#tkType');
    typeSel.onchange = () => {
      const isDirect = typeSel.value === '1';
      opened.form.querySelector('#tkNameWrap').hidden = isDirect;
      opened.form.querySelector('#tkInviteWrap').hidden = !isDirect;
    };
    opened.form.querySelector('#tkCancel').onclick = closeDialog;
    opened.form.querySelector('#tkCreate').onclick = async () => {
      const btn = opened.form.querySelector('#tkCreate');
      const roomType = Number(typeSel.value);
      const payload = { roomType };
      if (roomType === 2) payload.roomName = opened.form.querySelector('#tkName').value.trim();
      else {
        const peerId = Number(opened.form.querySelector('#tkPeer')?.value || 0);
        const inv = opened.form.querySelector('#tkInvite').value.trim();
        if (peerId) payload.colleagueUserId = peerId;
        if (inv) payload.invite = inv;
      }
      btn.disabled = true;
      try {
        const res = await ctx.api('POST', '/api/chat/talk/rooms', payload);
        closeDialog();
        await reloadRooms({ force: true });
        openRoom(res.room.token);
      } catch (err) {
        ctx.toast(err.message, true);
        btn.disabled = false;
      }
    };
  }

  function paintChatShell() {
    const viewEl = document.getElementById('view');
    const st = chat.state;
    if (!viewEl || !st) return;
    const { esc, tr } = ctx;

    // Exclusive Nextcloud Talk policy: when disconnected, never enable a local fallback chat.
    if (!st.connected || !st.talkInstalled) {
      stopChatSync();
      ctx?.setChatThreadOpen?.(false);
      if (!st.connected && !ncFlow) ncFlow = loadNcFlowStorage();
      const title = !st.connected ? 'Чат работает через Nextcloud Talk' : 'Nextcloud Talk не установлен';
      const detail = st.error || (!st.connected
        ? 'Подключите ваш личный аккаунт Nextcloud, чтобы видеть беседы, группы, вложения и отправлять сообщения. Smart Tech не хранит копии переписки.'
        : 'На подключённом сервере Nextcloud не обнаружено приложение Talk. Обратитесь к администратору Nextcloud.');
      viewEl.innerHTML = `
        <section class="panel chat-gate">
          <h2>${tr(title)}</h2>
          <p class="sub">${esc(AppI18n.translate(detail))}</p>
          <div class="actions">
            ${!st.connected
              ? `${st.status === 'error' ? `<button type="button" class="btn primary" id="btnChatRetryConnect">${tr('Повторить')}</button>` : ''}
                 <button type="button" class="btn ${st.status === 'error' ? '' : 'primary'}" id="btnChatConnectNc">${tr(st.status === 'needs_reauth' ? 'Подключить заново' : 'Подключить Nextcloud')}</button>`
              : `<button type="button" class="btn primary" data-act="nav" data-view="settings/integrations">${tr('Интеграции')}</button>`}
          </div>
          ${!st.connected ? pendingNcFlowBannerHtml() : ''}
        </section>`;
      const chatRetryConnectBtn = viewEl.querySelector('#btnChatRetryConnect');
      if (chatRetryConnectBtn) {
        chatRetryConnectBtn.onclick = () => reloadRooms({ force: true });
      }
      const chatConnectBtn = viewEl.querySelector('#btnChatConnectNc');
      if (chatConnectBtn) {
        chatConnectBtn.onclick = () => startNextcloudLoginFlow({ returnView: 'chat', triggerBtn: chatConnectBtn });
      }
      if (!st.connected) {
        bindPendingNcFlowBanner(viewEl);
        if (ncFlow) scheduleNcFlowPoll(1500);
      }
      return;
    }

    if (!st.available && !(st.rooms || []).length) {
      stopChatSync();
      ctx?.setChatThreadOpen?.(false);
      viewEl.innerHTML = `
        <section class="panel chat-gate">
          <h2>${tr('Nextcloud Talk временно недоступен')}</h2>
          <p class="sub">${esc(st.error || AppI18n.translate('Не удалось связаться с сервером Nextcloud. Остальные разделы Smart Tech работают в обычном режиме.'))}</p>
          <div class="actions">
            <button type="button" class="btn primary" id="btnGateRetry">${tr('Повторить')}</button>
            <button type="button" class="btn" data-act="nav" data-view="settings/integrations">${tr('Интеграции')}</button>
          </div>
        </section>`;
      viewEl.querySelector('#btnGateRetry').onclick = () => reloadRooms({ force: true });
      return;
    }

    const room = activeRoom();
    ctx?.setChatThreadOpen?.(Boolean(room));
    const roomKindLabel = room ? (room.kind === 'direct' ? tr('Личный') : room.kind === 'public' ? tr('Публичный') : tr('Группа')) : '';
    const pickerEnabled = Boolean(cachedStatus?.config?.googlePickerEnabled);
    const gdConnected = cachedStatus?.googleDrive?.status === 'connected';
    const warnStrip = !st.available
      ? `<div class="alert-banner alert-warn chat-side-warn"><span>${esc(st.error || AppI18n.translate('Nextcloud Talk временно недоступен'))}</span><button type="button" class="btn sm" id="btnRetryRooms">${tr('Повторить')}</button></div>`
      : '';

    viewEl.innerHTML = `
      <div class="chat-shell ${room ? 'has-active' : ''}">
        <section class="panel chat-pane-list">
          <div class="chat-list-head">
            <div class="hdr-actions">
              <button type="button" class="btn sm primary" id="btnNewTalk">+ Talk</button>
              <button type="button" class="btn sm" id="btnRefreshChats" title="${tr('Обновить')}">↻</button>
            </div>
            <input id="chatSearch" placeholder="${tr('Поиск чатов…')}" value="${esc(chat.search)}">
            <div class="seg chat-seg" role="group">
              <button type="button" data-chat-filter="all" aria-pressed="${chat.filter === 'all'}">${tr('Все')}</button>
              <button type="button" data-chat-filter="direct" aria-pressed="${chat.filter === 'direct'}">${tr('Личные')}</button>
              <button type="button" data-chat-filter="group" aria-pressed="${chat.filter === 'group'}">${tr('Группы')}</button>
            </div>
            ${warnStrip}
          </div>
          <div class="chat-list" id="chatList"></div>
        </section>
        <section class="panel chat-pane-thread">
          ${room ? `
            <div class="chat-thread-head">
              <button type="button" class="btn sm chat-back-btn" id="btnChatBack" aria-label="${tr('Назад к списку чатов')}">← ${tr('Чаты')}</button>
              <div class="chat-thread-meta">
                ${(() => {
                  const directPeer = room.kind === 'direct' ? matchChatUser('', room.title) : null;
                  const pAv = directPeer && ctx?.avatarHtml ? ctx.avatarHtml(directPeer, 'xs') : '';
                  const pFl = directPeer && ctx?.flagHtml ? ctx.flagHtml(directPeer, { size: 13 }) : '';
                  return `<h2 class="chat-room-who">${pAv}<span>${esc(room.title)}</span>${pFl}</h2>`;
                })()}
                <div class="sub">${roomKindLabel} · Nextcloud Talk</div>
              </div>
              <div class="hdr-actions">
                <button type="button" class="btn sm" id="btnSyncThread" title="${tr('Синхронизировать')}">↻</button>
              </div>
            </div>
            <div class="alert-banner alert-warn chat-sync-banner" id="chatSyncBanner" hidden></div>
            <div class="chat-messages" id="chatMessages"><div class="empty">${tr('Загрузка сообщений…')}</div></div>
            ${room.readOnly ? `<div class="sub chat-readonly-note">${tr('Эта комната открыта только для чтения.')}</div>` : `
              <form class="chat-composer" id="chatComposer" novalidate>
                <div id="chatComposerMeta" class="chat-composer-meta" hidden></div>
                <div id="chatVoiceHost" class="st-voice-host" hidden></div>
                <div class="chat-attach-bar">
                  <button type="button" class="btn sm" data-chat-att="nextcloud">📎 Nextcloud Files</button>
                  ${gdConnected ? `<button type="button" class="btn sm" data-chat-att="${pickerEnabled ? 'google_picker' : 'google_drive'}">📎 ${pickerEnabled ? 'Google Picker' : 'Google Drive'}</button>` : ''}
                  ${gdConnected && pickerEnabled ? `<button type="button" class="btn sm" data-chat-att="google_drive">Drive</button>` : ''}
                </div>
                <div class="chat-input-row">
                  <textarea id="chatInput" rows="1" maxlength="4000" placeholder="${tr('Напишите сообщение…')}"></textarea>
                  <button type="button" class="btn st-voice-btn st-voice-icon-btn" id="btnChatVoice" aria-label="${tr('Голосовой ввод')}" title="${tr('Голосовой ввод (диктовка)')}"></button>
                  <button type="submit" class="btn primary" id="btnChatSend">${tr('Отправить')}</button>
                </div>
              </form>`}
          ` : `<div class="empty chat-placeholder">${tr('Выберите беседу Nextcloud Talk слева или создайте новую.')}</div>`}
        </section>
      </div>`;

    viewEl.querySelector('#btnNewTalk').onclick = openNewTalkRoomModal;
    viewEl.querySelector('#btnRefreshChats').onclick = () => reloadRooms({ force: true });
    const rr = viewEl.querySelector('#btnRetryRooms');
    if (rr) rr.onclick = () => reloadRooms({ force: true });
    viewEl.querySelector('#chatSearch').oninput = e => { chat.search = e.target.value; paintRoomList(); };
    viewEl.querySelectorAll('[data-chat-filter]').forEach(b => b.onclick = () => {
      chat.filter = b.dataset.chatFilter;
      viewEl.querySelectorAll('[data-chat-filter]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      paintRoomList();
    });

    if (room) {
      viewEl.querySelector('#btnChatBack').onclick = () => {
        stopChatSync();
        chat.activeToken = '';
        ctx?.setChatThreadOpen?.(false);
        ctx?.setChatRoute?.('', { push: false });
        paintChatShell();
      };
      viewEl.querySelector('#btnSyncThread').onclick = () => {
        chat.syncDelayMs = 5000;
        syncActiveMessages({ incremental: chat.messages.length > 0, force: true });
      };
      const form = viewEl.querySelector('#chatComposer');
      if (form) {
        viewEl.querySelectorAll('[data-chat-att]').forEach(btn => btn.onclick = () => {
          openAttachPickerModal(btn.dataset.chatAtt, picked => {
            chat.pendingAttachment = picked;
            paintComposerMeta();
          });
        });
        const input = viewEl.querySelector('#chatInput');
        const chatVoiceCtrl = window.SmartTechVoiceInput?.attach?.({
          button: viewEl.querySelector('#btnChatVoice'),
          textarea: input,
          statusHost: viewEl.querySelector('#chatVoiceHost'),
          toast: ctx.toast,
          compact: true,
        });
        const autoSizeInput = () => {
          input.style.height = 'auto';
          input.style.height = `${Math.min(108, Math.max(40, input.scrollHeight))}px`;
        };
        input.addEventListener('input', autoSizeInput);
        input.addEventListener('focus', () => {
          if (window.matchMedia?.('(max-width: 760px)').matches) {
            setTimeout(() => {
              if (window.scrollY > 0) window.scrollTo(0, 0);
              const box = document.getElementById('chatMessages');
              if (box) box.scrollTop = box.scrollHeight;
            }, 180);
          }
        });
        input.onkeydown = e => {
          const isTouchMobile = Boolean(window.matchMedia?.('(max-width: 760px), (pointer: coarse)').matches);
          if (!isTouchMobile && e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            form.requestSubmit();
          }
        };
        form.onsubmit = async e => {
          e.preventDefault();
          const text = input.value.trim();
          const att = chat.pendingAttachment;
          if (!text && !att) return;
          const sendBtn = document.getElementById('btnChatSend');
          sendBtn.disabled = true;
          if (!chat.pendingClientRef) chat.pendingClientRef = newClientRef();
          const payload = { body: text, clientRef: chat.pendingClientRef };
          if (chat.replyTo) payload.replyToId = chat.replyTo.id;
          if (att) {
            payload.attachment = att.provider === 'nextcloud'
              ? { provider: 'nextcloud', path: att.path }
              : { provider: 'google_drive', fileId: att.fileId };
          }
          try {
            const res = await ctx.api('POST', `/api/chat/talk/${encodeURIComponent(room.token)}/messages`, payload);
            chatVoiceCtrl?.stop?.();
            input.value = '';
            input.style.height = '';
            chat.replyTo = null;
            chat.pendingAttachment = null;
            chat.pendingClientRef = '';
            chat.syncDelayMs = 5000;
            paintComposerMeta();
            if (res.message) {
              chat.messages = mergeTalkMessages(chat.messages, [res.message]);
              chat.lastGivenId = Math.max(chat.lastGivenId, Number(res.message.id || 0));
              paintMessages();
              const box = document.getElementById('chatMessages');
              if (box) box.scrollTop = box.scrollHeight;
            } else if (res.sharedAttachment) {
              await syncActiveMessages({ incremental: chat.messages.length > 0, force: true });
            }
            reloadRooms({ force: true, silent: true }).catch(() => {});
          } catch (err) {
            ctx.toast(err.message, true);
          } finally {
            sendBtn.disabled = false;
          }
        };
        paintComposerMeta();
      }
      paintMessages();
    }
    paintRoomList();
  }

  async function reloadRooms({ force = false, silent = false } = {}) {
    const res = await ctx.api('GET', `/api/chat/talk/rooms${force ? '?force=1' : ''}`);
    if (res.connected && !res.available && chat.state?.rooms?.length) {
      chat.state = { ...chat.state, available: false, error: res.error, code: res.code };
    } else {
      chat.state = res;
    }
    notifyUnreadChanged();
    if (Array.isArray(res.newlyUnreadTalk) && res.newlyUnreadTalk.length && ctx.showBrowserNotification) {
      const top = res.newlyUnreadTalk[0];
      if (!(chat.activeToken === top.token && document.visibilityState === 'visible')) {
        ctx.showBrowserNotification(`Nextcloud Talk · ${top.title}`, `${top.senderName}: ${top.body}`, {
          tag: `smarttech-talk-${top.token}`,
          url: `/#chat/${encodeURIComponent(top.token)}`,
        });
      }
    }
    if (isChatActiveView()) {
      if (silent && chat.state.connected && chat.state.talkInstalled) paintRoomList();
      else paintChatShell();
    }
  }

  async function renderChat(requestedToken = '') {
    const isCurrent = ctx.beginPageLoad(ctx.getView());
    stopChatSync();
    ctx.setHeader('Чат', `<div class="hdr-actions"><button type="button" class="btn sm" data-act="nav" data-view="settings/integrations">${ctx.tr('Интеграции')}</button></div>`);

    // Fast path when rooms are already loaded (e.g. mobile back navigation between thread & list).
    if (chat.state && chat.state.connected && chat.state.talkInstalled) {
      if (requestedToken) {
        const exists = (chat.state.rooms || []).some(r => r.token === requestedToken);
        if (exists) {
          if (chat.activeToken !== requestedToken || !document.getElementById('chatMessages')) {
            openRoom(requestedToken, { updateRoute: false });
          } else {
            paintChatShell();
            scheduleActiveSync();
          }
          return;
        }
      } else if (isSinglePaneChat() && chat.activeToken) {
        chat.activeToken = '';
        ctx?.setChatThreadOpen?.(false);
        paintChatShell();
        reloadRooms({ force: false, silent: true }).catch(() => {});
        return;
      } else if (document.querySelector('.chat-shell')) {
        paintChatShell();
        if (chat.activeToken && activeRoom()) scheduleActiveSync();
        reloadRooms({ force: false, silent: true }).catch(() => {});
        return;
      }
    }

    document.getElementById('view').innerHTML = `<div class="panel empty" aria-busy="true">${ctx.tr('Загрузка…')}</div>`;
    try {
      await Promise.all([
        cachedStatus ? Promise.resolve(cachedStatus) : fetchStatus().catch(() => null),
        reloadRooms({ force: false }),
      ]);
      if (!isCurrent()) return;
      if (requestedToken && (chat.state?.rooms || []).some(r => r.token === requestedToken)) {
        openRoom(requestedToken, { updateRoute: false });
        return;
      }
      if (!requestedToken && isSinglePaneChat()) {
        chat.activeToken = '';
      }
      paintChatShell();
      if (chat.activeToken && activeRoom()) syncActiveMessages({ incremental: false });
    } catch (err) {
      if (!isCurrent()) return;
      ctx?.setChatThreadOpen?.(false);
      document.getElementById('view').innerHTML = `<section class="panel"><div class="empty">${ctx.esc(err.message)}</div></section>`;
    }
  }

  function handleVisibilityChange() {
    if (document.visibilityState === 'hidden') {
      stopChatSync();
    } else {
      resumeNcFlowIfPending();
      if (isChatActiveView() && chat.activeToken && ctx.isOnline()) {
        const pol = getNcPolicy();
        if (!pol.suspendAll && !pol.pauseBackground && pol.operatingMode !== 'manual') {
          chat.syncDelayMs = Math.max(5_000, Number(pol.talkPollIntervalSeconds || 20) * 1000);
          syncActiveMessages({ incremental: true });
        }
      }
    }
  }

  window.SmartTechIntegrations = {
    init(helpers) {
      ctx = helpers;
      consumeUrlOAuthParams();
      if (!ncFlow) ncFlow = loadNcFlowStorage();
      if (!oauthListenerAttached) {
        oauthListenerAttached = true;
        const handleOAuthSignal = d => {
          if (!d || d.type !== 'smarttech:integration-oauth') return;
          cachedStatus = null;
          const notice = formatOAuthNotice(d.status, d.reason);
          ctx.toast(notice.msg, notice.err);
          const cb = pendingGoogleConnectCallback;
          pendingGoogleConnectCallback = null;
          if (d.provider === 'google_drive' && d.status === 'connected' && typeof cb === 'function') {
            cb();
            return;
          }
          if (String(ctx.getView() || '').startsWith('settings/integrations')) {
            ctx.go('settings/integrations');
          }
        };
        window.addEventListener('message', event => {
          if (event.origin !== location.origin) return;
          handleOAuthSignal(event.data);
        });
        if (typeof BroadcastChannel === 'function') {
          try {
            const ch = new BroadcastChannel('smarttech-integrations-oauth');
            ch.onmessage = ev => handleOAuthSignal(ev.data);
          } catch { /* ignore */ }
          try {
            ncSyncBus = new BroadcastChannel(NC_SYNC_CHANNEL);
            ncSyncBus.onmessage = ev => {
              const d = ev.data;
              if (!d || typeof d !== 'object') return;
              if (d.type === 'rooms' && d.state) {
                lastUnreadPollMs = Math.max(lastUnreadPollMs, Number(d.ts || Date.now()));
                chat.state = d.state;
                notifyUnreadChanged();
                if (isChatActiveView() && chat.state?.connected) paintRoomList();
              } else if (d.type === 'messages' && d.token && d.token === chat.activeToken && Array.isArray(d.messages) && d.messages.length) {
                chat.messages = mergeTalkMessages(chat.messages, d.messages);
                if (d.lastGivenId) chat.lastGivenId = Math.max(chat.lastGivenId, Number(d.lastGivenId));
                if (isChatActiveView()) paintMessages();
              }
            };
          } catch { /* ignore */ }
        }
        document.addEventListener('visibilitychange', handleVisibilityChange);
        window.addEventListener('focus', resumeNcFlowIfPending);
        window.addEventListener('pageshow', resumeNcFlowIfPending);
      }
    },
    getFilesSource: () => filesSource,
    filesSourceBarHtml,
    bindFilesSourceBar,
    renderExternalFilesTab,
    renderIntegrationsSettings,
    renderChat,
    syncUnreadSummary,
    getUnreadTalkCount,
    startGoogleOAuthFlow,
    getIntegrationAvailability,
    pickNextcloudFile,
    attachFromNextcloud,
    detachNextcloudAttachment,
    openNextcloudPreviewModal,
    openSafeDialog,
    closeDialog,
    pickGoogleDriveFile,
    attachFromGoogleDrive,
    detachGoogleAttachment,
    openGooglePreviewModal,
    googleDriveFileBadge,
    renderGoogleAttachmentRows,
    bindGoogleAttachmentRows,
    renderGoogleAttachmentChips,
    bindGoogleAttachmentChips,
    stopChatSync,
    stopAllTimers,
  };
})();
