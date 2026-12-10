'use strict';
/* Smart Tech — Nextcloud Talk (exclusive chat), Nextcloud Files & read-only Google Drive UI module */
(function initSmartTechIntegrations() {
  let ctx = null;
  let ncFlow = null; // { flowId, loginUrl, baseUrl, expiresAt, timer }
  let cachedStatus = null;
  let filesSource = 'internal'; // 'internal' | 'nextcloud' | 'google_drive'
  const ncBrowser = { path: '/', q: '', searchMode: 'browse' };
  const gdBrowser = { folderId: 'root', stack: [{ id: 'root', name: 'Мой диск' }], q: '', items: [], nextPageToken: '' };
  let gapiPickerPromise = null;
  let pendingOAuthNotice = null;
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
  }

  function stopAllTimers({ resetState = false } = {}) {
    stopNcFlowPoll();
    stopChatSync();
    if (resetState) {
      ncFlow = null;
      cachedStatus = null;
      chat.state = null;
      chat.activeToken = '';
      chat.messages = [];
      chat.hasMore = false;
      chat.oldestId = null;
      chat.lastGivenId = 0;
      chat.syncError = null;
      chat.replyTo = null;
      chat.pendingAttachment = null;
      chat.pendingClientRef = '';
      filesSource = 'internal';
      ncBrowser.path = '/';
      ncBrowser.q = '';
      gdBrowser.folderId = 'root';
      gdBrowser.stack = [{ id: 'root', name: 'Мой диск' }];
      gdBrowser.q = '';
      gdBrowser.items = [];
      gdBrowser.nextPageToken = '';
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
    if (!provider || !status) return null;
    const msg = { type: 'smarttech:integration-oauth', provider, status, reason };
    const hasOpener = Boolean(window.opener && window.opener !== window);
    if (hasOpener || window.name === 'smarttech-google-oauth') {
      try {
        if (hasOpener) window.opener.postMessage(msg, location.origin);
        if (typeof BroadcastChannel === 'function') {
          const ch = new BroadcastChannel('smarttech-integrations-oauth');
          ch.postMessage(msg);
          ch.close();
        }
        window.close();
        if (hasOpener) return null;
      } catch { /* fall through to redirect handling */ }
    }
    params.delete('integration');
    params.delete('status');
    params.delete('reason');
    const cleanQuery = params.toString();
    history.replaceState(null, '', location.pathname + (cleanQuery ? '?' + cleanQuery : '') + '#settings/integrations');
    pendingOAuthNotice = formatOAuthNotice(status, reason);
    return pendingOAuthNotice;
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

  function openSafeDialog(innerHtml, { wide = false } = {}) {
    const dlg = document.getElementById('dlg');
    const form = document.getElementById('dlgForm');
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
    const dlg = document.getElementById('dlg');
    if (dlg?.open) dlg.close();
  }

  async function openNextcloudPreviewModal({ title, previewUrl, downloadUrl, webUrl, mimeType }) {
    const { esc, tr } = ctx;
    const safeWeb = safeExternalUrl(webUrl);
    const mime = String(mimeType || '').toLowerCase();
    let bodyHtml = `<div class="empty">${tr('Предпросмотр для этого формата недоступен. Откройте или скачайте файл.')}</div>`;
    if (mime.startsWith('image/')) {
      bodyHtml = `<div class="ext-preview-stage"><img src="${esc(previewUrl)}" alt="${esc(title)}" class="ext-preview-img"></div>`;
    } else if (mime === 'application/pdf') {
      bodyHtml = `<div class="ext-preview-stage"><iframe src="${esc(previewUrl)}" title="${esc(title)}" sandbox="" class="ext-preview-frame"></iframe></div>`;
    } else if (mime === 'text/plain') {
      bodyHtml = `<pre class="ext-preview-text" id="extPreviewText">${tr('Загрузка…')}</pre>`;
    }
    const opened = openSafeDialog(`
      <h3>${esc(title)}</h3>
      <div class="sub mb-8">${esc(mimeType || '')}</div>
      ${bodyHtml}
      <div class="actions mt-12">
        ${safeWeb ? `<a class="btn sm" href="${esc(safeWeb)}" target="_blank" rel="noopener noreferrer">${tr('Открыть у провайдера')}</a>` : ''}
        ${downloadUrl ? `<a class="btn sm primary" href="${esc(downloadUrl)}">${tr('Скачать')}</a>` : ''}
        <button type="button" class="btn sm" id="extPrevClose">${tr('Закрыть')}</button>
      </div>`, { wide: true });
    if (!opened) return;
    opened.form.querySelector('#extPrevClose').onclick = closeDialog;
    if (mime === 'text/plain') {
      try {
        const res = await fetch(previewUrl, { credentials: 'same-origin' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = (await res.text()).slice(0, 65536);
        const pre = opened.form.querySelector('#extPreviewText');
        if (pre) pre.textContent = text;
      } catch (err) {
        const pre = opened.form.querySelector('#extPreviewText');
        if (pre) pre.textContent = err.message;
      }
    }
  }

  function openGooglePreviewModal(item) {
    const { esc, tr, fmtBytes } = ctx;
    const safePreview = safeGooglePreviewUrl(item.previewUrl);
    const safeWeb = safeExternalUrl(item.webUrl);
    const metaLine = [item.mimeType, item.sizeBytes ? fmtBytes(item.sizeBytes) : '', item.ownerName].filter(Boolean).join(' · ');
    const bodyHtml = safePreview
      ? `<div class="ext-preview-stage"><iframe src="${esc(safePreview)}" title="${esc(item.name)}" referrerpolicy="no-referrer" allow="fullscreen" class="ext-preview-frame"></iframe></div>
         <div class="sub mt-8">${tr('Если браузер ограничивает встроенный предпросмотр Google, нажмите «Открыть у провайдера».')}</div>`
      : `<div class="empty">${tr('Встроенный предпросмотр недоступен для этого объекта. Откройте его напрямую в Google Drive.')}</div>`;
    const opened = openSafeDialog(`
      <h3>${esc(item.name)}</h3>
      <div class="sub mb-8">${esc(metaLine)}</div>
      ${bodyHtml}
      <div class="actions mt-12">
        ${safeWeb ? `<a class="btn sm primary" href="${esc(safeWeb)}" target="_blank" rel="noopener noreferrer">${tr('Открыть у провайдера')}</a>` : ''}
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
      throw new Error('Google Picker требует GOOGLE_API_KEY в настройках сервера. Используйте поиск Google Drive ниже.');
    }
    const pickerNs = await loadGooglePickerApi();
    return new Promise((resolve, reject) => {
      try {
        const docsView = new pickerNs.DocsView(pickerNs.ViewId.DOCS)
          .setIncludeFolders(true)
          .setSelectFolderEnabled(false);
        const builder = new pickerNs.PickerBuilder()
          .addView(docsView)
          .setOAuthToken(tokenInfo.accessToken)
          .setDeveloperKey(tokenInfo.apiKey)
          .setOrigin(location.origin)
          .setCallback(async data => {
            if (data.action === pickerNs.Action.CANCEL) return resolve(null);
            if (data.action === pickerNs.Action.PICKED && data.docs?.[0]?.id) {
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
        if (tokenInfo.appId) builder.setAppId(tokenInfo.appId);
        builder.build().setVisible(true);
      } catch (err) {
        reject(err);
      }
    });
  }

  /* ==================== 1. Settings -> Integrations ==================== */
  async function renderIntegrationsSettings({ shell, isCurrent }) {
    const { esc, tr } = ctx;
    stopNcFlowPoll();
    shell(`<div class="panel empty" aria-busy="true">${tr('Загрузка…')}</div>`);
    const info = await fetchStatus(true);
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
    const lockedLogin = cfgInfo.nextcloudLockedLogin !== false && Boolean(pmLogin);

    const capChips = ncHasRecord ? [
      caps.serverVersion ? `Nextcloud ${caps.serverVersion}` : '',
      caps.talkInstalled ? `Talk (${caps.talkRoomApiVersion || 'v4'})` : 'Talk не найден',
      caps.filesEnabled !== false ? 'Files (WebDAV)' : '',
      caps.filesTalkShare ? 'Отправка файлов в Talk' : '',
      caps.talkReplies ? 'Ответы' : '',
      caps.talkReadStatus ? 'Статус прочтения' : '',
    ].filter(Boolean).map(c => `<span class="badge b-mute">${esc(AppI18n.translate(c))}</span>`).join(' ') : '';

    const pendingFlowHtml = ncFlow ? `
      <div class="alert-banner alert-warn mt-12">
        <div><b>${tr('Ожидание подтверждения в Nextcloud…')}</b></div>
        <div class="sub">${tr('Завершите вход в открывшейся вкладке Nextcloud. После подтверждения статус обновится автоматически.')}</div>
        <div class="hdr-actions mt-8">
          <a class="btn sm primary" href="${esc(safeExternalUrl(ncFlow.loginUrl))}" target="_blank" rel="noopener noreferrer">${tr('Открыть страницу входа')}</a>
          <button type="button" class="btn sm" id="btnNcPollNow">${tr('Проверить сейчас')}</button>
          <button type="button" class="btn sm danger-ghost" id="btnNcFlowCancel">${tr('Отмена')}</button>
        </div>
      </div>` : '';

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
            <div><span>${tr('Способ входа')}</span>${esc(nc.authType === 'app_password' ? AppI18n.translate('Пароль приложения') : 'Login Flow v2')}</div>
          </div>
          ${capChips ? `<div class="integ-caps mt-12">${capChips}</div>` : ''}
          ${nc.lastError ? `<div class="alert-banner alert-warn mt-12">${esc(nc.lastError)}</div>` : ''}
          <div class="actions mt-12">
            <button type="button" class="btn sm" id="btnNcTest">${tr('Проверить подключение')}</button>
            <button type="button" class="btn sm danger-ghost" id="btnNcDisconnect">${tr('Отключить')}</button>
          </div>` : ''}
        ${!ncConnected ? `
          ${cfgInfo.nextcloudAllowAppPassword ? `
            <form id="ncAppPwForm" class="profile-fields mt-12" novalidate>
              <label class="full">${tr('HTTPS-адрес сервера Nextcloud')}
                <input type="url" name="baseUrl" placeholder="https://smartcloud.royalarm.uk/" value="${esc(defaultUrl)}" ${lockedUrl ? 'readonly aria-readonly="true" class="ro-input"' : 'autocomplete="url" required'}>
              </label>
              <label>${tr('Логин Nextcloud (из Smart Tech PM)')}
                <input type="text" name="loginName" value="${esc(pmLogin)}" ${lockedLogin ? 'readonly aria-readonly="true" class="ro-input"' : 'autocomplete="off" required'}>
              </label>
              <label>${tr('Пароль Nextcloud')}
                <input type="password" name="appPassword" autocomplete="current-password" placeholder="${tr('Введите пароль Nextcloud')}" required>
              </label>
              <div class="full sub">${tr(lockedUrl && lockedLogin
                ? 'Сервер Nextcloud и логин зафиксированы по вашему аккаунту Smart Tech PM. Введите только пароль Nextcloud и нажмите «Войти».'
                : 'Введите пароль Nextcloud (или пароль приложения) и нажмите «Войти».')}</div>
              <div class="full actions">
                <button type="submit" class="btn primary" id="btnNcAppPwConnect">${tr('Войти')}</button>
              </div>
            </form>` : ''}
          <form id="ncLoginFlowForm" class="integ-flow-row mt-12" novalidate>
            <input type="${lockedUrl ? 'hidden' : 'url'}" name="baseUrl" placeholder="https://smartcloud.royalarm.uk/" value="${esc(defaultUrl)}" ${lockedUrl ? '' : 'autocomplete="url" required'}>
            <button type="submit" class="btn sm" id="btnNcStartFlow">${tr('Войти через Nextcloud')}</button>
            <span class="sub">${tr('Для входа через браузер или при включённой в Nextcloud 2FA')}</span>
          </form>
          ${pendingFlowHtml}
        ` : ''}
      </section>

      <section class="panel">
        <div class="integ-head">
          <div>
            <h2>Google Drive</h2>
            <div class="sub">${tr('Подключение только для чтения через Google OAuth 2.0 (PKCE). Smart Tech не изменяет, не удаляет, не копирует файлы и не меняет права доступа.')}</div>
          </div>
          ${statusBadge(gd)}
        </div>
        ${!cfgInfo.googleConfigured ? `
          <div class="alert-banner alert-warn mt-12">
            ${tr('Google Drive OAuth ещё не настроен на сервере. Администратору нужно указать GOOGLE_CLIENT_ID и GOOGLE_CLIENT_SECRET в .env (и GOOGLE_API_KEY для Google Picker).')}
          </div>` : ''}
        ${gdHasRecord ? `
          <div class="ro-grid mt-12">
            <div><span>${tr('Аккаунт Google')}</span>${esc(gd.accountName || '—')}</div>
            <div><span>${tr('Эл. почта')}</span>${esc(gd.accountEmail || '—')}</div>
            <div><span>Google Picker</span>${esc(AppI18n.translate(cfgInfo.googlePickerEnabled ? 'Включён' : 'Не задан GOOGLE_API_KEY (доступен просмотр и поиск API)'))}</div>
          </div>
          <div class="integ-caps mt-12">
            <span class="badge b-ok">${tr('Только чтение')}</span>
            <span class="badge b-mute">${tr('Без изменения прав доступа')}</span>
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
      </section>`);

    flushOAuthNotice();

    const pollOnce = async ({ manual = false } = {}) => {
      if (!ncFlow || !isCurrent()) return;
      try {
        const res = await ctx.api('POST', '/api/integrations/nextcloud/login/poll', { flowId: ncFlow.flowId });
        if (!isCurrent()) return;
        if (res.status === 'connected') {
          stopNcFlowPoll();
          ncFlow = null;
          cachedStatus = null;
          chat.state = null;
          ctx.toast('Nextcloud успешно подключён');
          return renderIntegrationsSettings({ shell, isCurrent });
        }
        if (manual) ctx.toast('Подтверждение в Nextcloud ещё не завершено');
        stopNcFlowPoll();
        ncFlow.timer = setTimeout(() => pollOnce({ manual: false }), 2500);
      } catch (err) {
        if (!isCurrent()) return;
        stopNcFlowPoll();
        if (err.code === 'FLOW_EXPIRED') ncFlow = null;
        ctx.toast(err.message, true);
        if (err.code === 'FLOW_EXPIRED') renderIntegrationsSettings({ shell, isCurrent });
      }
    };

    if (ncFlow) ncFlow.timer = setTimeout(() => pollOnce({ manual: false }), 2500);

    const startForm = document.getElementById('ncLoginFlowForm');
    if (startForm) {
      startForm.onsubmit = async e => {
        e.preventDefault();
        const btn = document.getElementById('btnNcStartFlow');
        btn.disabled = true;
        try {
          const started = await ctx.api('POST', '/api/integrations/nextcloud/login/start', { baseUrl: startForm.baseUrl.value.trim() });
          if (!isCurrent()) return;
          ncFlow = { ...started, timer: null };
          const loginHref = safeExternalUrl(started.loginUrl);
          if (loginHref) window.open(loginHref, '_blank', 'noopener,noreferrer');
          renderIntegrationsSettings({ shell, isCurrent });
        } catch (err) {
          ctx.toast(err.message, true);
          btn.disabled = false;
        }
      };
    }

    const pollBtn = document.getElementById('btnNcPollNow');
    if (pollBtn) pollBtn.onclick = () => pollOnce({ manual: true });
    const cancelBtn = document.getElementById('btnNcFlowCancel');
    if (cancelBtn) cancelBtn.onclick = async () => {
      const fid = ncFlow?.flowId;
      stopNcFlowPoll();
      ncFlow = null;
      if (fid) ctx.api('POST', '/api/integrations/nextcloud/login/cancel', { flowId: fid }).catch(() => {});
      renderIntegrationsSettings({ shell, isCurrent });
    };

    const appPwForm = document.getElementById('ncAppPwForm');
    if (appPwForm) {
      appPwForm.onsubmit = async e => {
        e.preventDefault();
        const btn = appPwForm.querySelector('button[type=submit]');
        btn.disabled = true;
        try {
          await ctx.api('POST', '/api/integrations/nextcloud/app-password', {
            baseUrl: appPwForm.baseUrl.value.trim(),
            loginName: appPwForm.loginName.value.trim(),
            appPassword: appPwForm.appPassword.value,
          });
          appPwForm.appPassword.value = '';
          cachedStatus = null;
          chat.state = null;
          ctx.toast('Nextcloud успешно подключён');
          renderIntegrationsSettings({ shell, isCurrent });
        } catch (err) {
          ctx.toast(err.message, true);
          btn.disabled = false;
        }
      };
    }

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
    if (gdConnect) gdConnect.onclick = async () => {
      gdConnect.disabled = true;
      try {
        const res = await ctx.api('POST', '/api/integrations/google/start', {});
        const authHref = safeExternalUrl(res.authUrl);
        if (!authHref) throw new Error('Некорректный адрес Google OAuth');
        location.assign(authHref);
      } catch (err) {
        ctx.toast(err.message, true);
        gdConnect.disabled = false;
      }
    };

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
        opened.form.querySelector('#shConnect').onclick = () => { closeDialog(); ctx.go('settings/integrations'); };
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
                    : `${item.canPreviewInline ? `<button type="button" class="btn sm" data-nc-prev="${idx}">${tr('Просмотр')}</button>` : ''}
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
            title: item.name,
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
        viewEl.innerHTML = `${filesSourceBarHtml()}<section class="panel"><div class="empty">${esc(err.message)}</div><div class="actions mt-12"><button type="button" class="btn sm primary" data-act="nav" data-view="settings/integrations">${tr('Перейти в Настройки → Интеграции')}</button></div></section>`;
        bindFilesSourceBar(viewEl, rerenderFiles);
      }
      return;
    }

    // Google Drive tab (strictly read-only: browse, search, preview, open, share existing link to Talk)
    try {
      const status = await fetchStatus();
      const q = new URLSearchParams({ pageSize: '25' });
      if (gdBrowser.q) q.set('q', gdBrowser.q);
      else q.set('folderId', gdBrowser.folderId || 'root');
      const data = await ctx.api('GET', `/api/integrations/google/files?${q.toString()}`);
      if (!isCurrent()) return;
      gdBrowser.items = data.items || [];
      gdBrowser.nextPageToken = data.nextPageToken || '';
      const pickerEnabled = Boolean(status?.config?.googlePickerEnabled);

      const drawGd = () => {
        const crumbs = gdBrowser.stack.map((c, i) => `${i > 0 ? '<span class="muted">/</span> ' : ''}<button type="button" class="link" data-gd-crumb="${i}">${esc(i === 0 ? AppI18n.translate(c.name) : c.name)}</button>`).join(' ');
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
            ${!gdBrowser.q ? `<div class="cloud-crumbs">${crumbs}</div>` : ''}
            <div class="sub mb-8">${tr('Режим только для чтения. Файлы не копируются, не изменяются и их права доступа в Google Drive не меняются.')}</div>
            ${gdBrowser.items.length ? `<table><tr><th>${tr('Файл')}</th><th>${tr('Размер')}</th><th>${tr('Изменён')}</th><th></th></tr>
              ${gdBrowser.items.map((item, idx) => `<tr>
                <td>${item.isDir
                  ? `<button type="button" class="link" data-gd-dir="${idx}">📁 ${esc(item.name)}</button>`
                  : `<b>${esc(item.name)}</b><div class="sub">${esc(item.mimeType)}</div>`}</td>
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
            </table>` : `<div class="empty">${tr('Файлов не найдено')}</div>`}
            ${gdBrowser.nextPageToken ? `<div class="actions mt-12"><button type="button" class="btn sm" id="gdMoreBtn">${tr('Загрузить ещё')}</button></div>` : ''}
          </section>`;
        bindFilesSourceBar(viewEl, rerenderFiles);
        if (viewEl.querySelector('#gdPickerBtn')) {
          viewEl.querySelector('#gdPickerBtn').onclick = () => launchGooglePicker(file => openShareToTalkModal(file)).catch(err => ctx.toast(err.message, true));
        }
        const runSearch = () => { gdBrowser.q = viewEl.querySelector('#gdSearchInput').value.trim(); renderExternalFilesTab(rerenderFiles); };
        viewEl.querySelector('#gdSearchBtn').onclick = runSearch;
        viewEl.querySelector('#gdSearchInput').onkeydown = e => { if (e.key === 'Enter') runSearch(); };
        if (viewEl.querySelector('#gdClearBtn')) viewEl.querySelector('#gdClearBtn').onclick = () => { gdBrowser.q = ''; renderExternalFilesTab(rerenderFiles); };
        viewEl.querySelector('#gdRefreshBtn').onclick = async () => {
          const rq = new URLSearchParams({ pageSize: '25', force: '1' });
          if (gdBrowser.q) rq.set('q', gdBrowser.q); else rq.set('folderId', gdBrowser.folderId || 'root');
          await ctx.api('GET', `/api/integrations/google/files?${rq.toString()}`).catch(() => {});
          renderExternalFilesTab(rerenderFiles);
        };
        viewEl.querySelectorAll('[data-gd-crumb]').forEach(b => b.onclick = () => {
          const idx = Number(b.dataset.gdCrumb);
          gdBrowser.stack = gdBrowser.stack.slice(0, idx + 1);
          gdBrowser.folderId = gdBrowser.stack[idx].id;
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
              const mq = new URLSearchParams({ pageSize: '25', pageToken: gdBrowser.nextPageToken });
              if (gdBrowser.q) mq.set('q', gdBrowser.q); else mq.set('folderId', gdBrowser.folderId || 'root');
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
      viewEl.innerHTML = `${filesSourceBarHtml()}<section class="panel"><div class="empty">${esc(err.message)}</div><div class="actions mt-12"><button type="button" class="btn sm primary" data-act="nav" data-view="settings/integrations">${tr('Перейти в Настройки → Интеграции')}</button></div></section>`;
      bindFilesSourceBar(viewEl, rerenderFiles);
    }
  }

  /* ---- Attachment Picker Dialog for Nextcloud Talk Composer ---- */
  async function openAttachPickerModal(provider, onSelect) {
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
    let curFolder = 'root';
    let curQuery = '';

    const load = async () => {
      try {
        let items = [];
        if (provider === 'nextcloud') {
          const q = new URLSearchParams({ path: curPath });
          if (curQuery) q.set('q', curQuery);
          items = (await ctx.api('GET', `/api/integrations/nextcloud/files?${q.toString()}`)).items || [];
        } else {
          const q = new URLSearchParams({ pageSize: '25' });
          if (curQuery) q.set('q', curQuery); else q.set('folderId', curFolder);
          items = (await ctx.api('GET', `/api/integrations/google/files?${q.toString()}`)).items || [];
        }
        const footNote = provider === 'nextcloud'
          ? 'Файл отправляется через Nextcloud Talk без дублирования на сервере Smart Tech.'
          : 'Отправляется существующая ссылка Google Drive без изменения прав доступа.';
        opened.form.innerHTML = `
          <h3>${esc(label)}</h3>
          <div class="hdr-actions mb-8">
            <input id="pkSearch" class="w-auto" placeholder="${tr('Поиск…')}" value="${esc(curQuery)}">
            <button type="button" class="btn sm" id="pkGo">${tr('Найти')}</button>
            ${(provider === 'nextcloud' && curPath !== '/') ? `<button type="button" class="btn sm" id="pkUp">↑ ${tr('Наверх')}</button>` : ''}
            ${(provider === 'google_drive' && curFolder !== 'root') ? `<button type="button" class="btn sm" id="pkUp">↑ ${tr('Корень')}</button>` : ''}
          </div>
          <div class="picker-list">
            ${items.length ? items.map((it, i) => `
              <button type="button" class="picker-row" data-pk-idx="${i}">
                <span class="picker-name">${it.isDir ? '📁 ' : '📄 '}${esc(it.name)}</span>
                <span class="sub">${it.isDir ? tr('Папка') : (it.sizeBytes ? esc(fmtBytes(it.sizeBytes)) : '')}</span>
              </button>`).join('') : `<div class="empty">${tr('Файлов не найдено')}</div>`}
          </div>
          <div class="sub mt-8">${tr(footNote)}</div>
          <div class="actions mt-12">
            <button type="button" class="btn sm" id="pkClose">${tr('Отмена')}</button>
          </div>`;
        if (window.AppI18n?.localize) window.AppI18n.localize(opened.form);
        opened.form.querySelector('#pkClose').onclick = closeDialog;
        const doSearch = () => { curQuery = opened.form.querySelector('#pkSearch').value.trim(); load(); };
        opened.form.querySelector('#pkGo').onclick = doSearch;
        opened.form.querySelector('#pkSearch').onkeydown = e => { if (e.key === 'Enter') doSearch(); };
        const upBtn = opened.form.querySelector('#pkUp');
        if (upBtn) upBtn.onclick = () => {
          if (provider === 'nextcloud') {
            const parts = curPath.split('/').filter(Boolean);
            parts.pop();
            curPath = parts.length ? '/' + parts.join('/') : '/';
          } else {
            curFolder = 'root';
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
          });
        });
      } catch (err) {
        opened.form.innerHTML = `<h3>${esc(label)}</h3><div class="empty">${esc(err.message)}</div><div class="actions mt-12"><button type="button" class="btn sm primary" id="pkCfg">${tr('Интеграции')}</button><button type="button" class="btn sm" id="pkClose">${tr('Закрыть')}</button></div>`;
        opened.form.querySelector('#pkCfg').onclick = () => { closeDialog(); ctx.go('settings/integrations'); };
        opened.form.querySelector('#pkClose').onclick = closeDialog;
      }
    };
    load();
  }

  /* ==================== 3. Exclusive Nextcloud Talk Chat View ==================== */
  function isChatActiveView() {
    return Boolean(ctx?.getMe()) && String(ctx.getView() || '').split('/')[0] === 'chat';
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
    chat.syncTimer = setTimeout(() => {
      syncActiveMessages({ incremental: true }).catch(() => {});
    }, customMs || chat.syncDelayMs);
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
      if (addedCount > 0) {
        chat.syncDelayMs = 5000;
        markActiveAsRead();
      } else if (incremental) {
        chat.syncDelayMs = Math.min(20_000, Math.round(chat.syncDelayMs * 1.5));
      } else {
        markActiveAsRead();
      }
    } catch (err) {
      if (seq !== chat.loadSeq || !isChatActiveView()) return;
      chat.syncError = { code: err.code || 'UPSTREAM_ERROR', message: err.message };
      paintSyncBanner();
      chat.syncDelayMs = Math.min(60_000, Math.max(15_000, chat.syncDelayMs * 2));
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
      return `<button type="button" class="chat-item ${selected ? 'active' : ''}" data-talk-open="${esc(r.token)}">
        <div class="chat-item-top">
          <b class="chat-item-title">${esc(r.title)}</b>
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
          ? `<button type="button" class="btn sm" data-act="nav" data-view="settings/integrations">${tr('Подключить Nextcloud')}</button>`
          : `<button type="button" class="btn sm" id="btnChatRetrySync">${tr('Повторить')}</button>`}
      </div>`;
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
        return `<article class="chat-msg ${m.isSelf ? 'self' : ''}">
          <div class="chat-msg-head">
            <b>${esc(m.senderName)}</b>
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

  function openRoom(token) {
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
      const title = !st.connected ? 'Чат работает через Nextcloud Talk' : 'Nextcloud Talk не установлен';
      const detail = st.error || (!st.connected
        ? 'Подключите ваш личный аккаунт Nextcloud, чтобы видеть беседы, группы, вложения и отправлять сообщения. Smart Tech не хранит копии переписки.'
        : 'На подключённом сервере Nextcloud не обнаружено приложение Talk. Обратитесь к администратору Nextcloud.');
      viewEl.innerHTML = `
        <section class="panel chat-gate">
          <h2>${tr(title)}</h2>
          <p class="sub">${esc(AppI18n.translate(detail))}</p>
          <div class="actions">
            <button type="button" class="btn primary" data-act="nav" data-view="settings/integrations">${tr(st.status === 'needs_reauth' ? 'Подключить заново' : 'Подключить Nextcloud')}</button>
          </div>
        </section>`;
      return;
    }

    if (!st.available && !(st.rooms || []).length) {
      stopChatSync();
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
              <button type="button" class="btn sm chat-back-btn" id="btnChatBack">← ${tr('Чаты')}</button>
              <div class="chat-thread-meta">
                <h2>${esc(room.title)}</h2>
                <div class="sub">${tr('Nextcloud Talk · все сообщения хранятся в Nextcloud')}</div>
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
                <div class="chat-attach-bar">
                  <button type="button" class="btn sm" data-chat-att="nextcloud">📎 Nextcloud Files</button>
                  ${gdConnected ? `<button type="button" class="btn sm" data-chat-att="${pickerEnabled ? 'google_picker' : 'google_drive'}">📎 ${pickerEnabled ? 'Google Picker' : 'Google Drive'}</button>` : ''}
                  ${gdConnected && pickerEnabled ? `<button type="button" class="btn sm" data-chat-att="google_drive">Drive</button>` : ''}
                </div>
                <div class="chat-input-row">
                  <textarea id="chatInput" rows="2" maxlength="4000" placeholder="${tr('Напишите сообщение…')}"></textarea>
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
        input.onkeydown = e => {
          if (e.key === 'Enter' && !e.shiftKey) {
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
            input.value = '';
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
    if (Array.isArray(res.newlyUnreadTalk) && res.newlyUnreadTalk.length && ctx.showBrowserNotification) {
      const top = res.newlyUnreadTalk[0];
      if (!(chat.activeToken === top.token && document.visibilityState === 'visible')) {
        ctx.showBrowserNotification(`Nextcloud Talk · ${top.title}`, `${top.senderName}: ${top.body}`);
      }
    }
    if (isChatActiveView()) {
      if (silent && chat.state.connected && chat.state.talkInstalled) paintRoomList();
      else paintChatShell();
    }
  }

  async function renderChat() {
    const isCurrent = ctx.beginPageLoad('chat');
    stopChatSync();
    ctx.setHeader('Чат', `<div class="hdr-actions"><button type="button" class="btn sm" data-act="nav" data-view="settings/integrations">${ctx.tr('Интеграции')}</button></div>`);
    document.getElementById('view').innerHTML = `<div class="panel empty" aria-busy="true">${ctx.tr('Загрузка…')}</div>`;
    try {
      await Promise.all([fetchStatus().catch(() => null), reloadRooms({ force: false })]);
      if (!isCurrent()) return;
      paintChatShell();
      if (chat.activeToken && activeRoom()) syncActiveMessages({ incremental: false });
    } catch (err) {
      if (!isCurrent()) return;
      document.getElementById('view').innerHTML = `<section class="panel"><div class="empty">${ctx.esc(err.message)}</div></section>`;
    }
  }

  function handleVisibilityChange() {
    if (document.visibilityState === 'hidden') {
      stopChatSync();
    } else if (isChatActiveView() && chat.activeToken && ctx.isOnline()) {
      chat.syncDelayMs = 5000;
      syncActiveMessages({ incremental: true });
    }
  }

  window.SmartTechIntegrations = {
    init(helpers) {
      ctx = helpers;
      consumeUrlOAuthParams();
      if (!oauthListenerAttached) {
        oauthListenerAttached = true;
        const handleOAuthSignal = d => {
          if (!d || d.type !== 'smarttech:integration-oauth') return;
          cachedStatus = null;
          const notice = formatOAuthNotice(d.status, d.reason);
          ctx.toast(notice.msg, notice.err);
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
        }
        document.addEventListener('visibilitychange', handleVisibilityChange);
      }
    },
    getFilesSource: () => filesSource,
    filesSourceBarHtml,
    bindFilesSourceBar,
    renderExternalFilesTab,
    renderIntegrationsSettings,
    renderChat,
    stopChatSync,
    stopAllTimers,
  };
})();
