'use strict';
/* Smart Tech PM — Built-in Corporate Webmail Workspace, Personal Settings & Admin Provisioning */
(function initSmartTechWebmail() {
  const state = {
    status: null,
    mailbox: 'INBOX',
    folders: [],
    messages: [],
    total: 0,
    page: 1,
    pageSize: 25,
    q: '',
    selectedUid: null,
    activeMessage: null,
    viewMode: 'html',
    expandedReader: false,
    mobilePane: 'list',
    loadingMsg: false,
    unreadInboxCount: 0,
    connectTab: 'auto', // 'auto' | 'manual'
    lastAuthError: '',
  };

  function clearState() {
    state.status = null;
    state.mailbox = 'INBOX';
    state.folders = [];
    state.messages = [];
    state.total = 0;
    state.page = 1;
    state.q = '';
    state.selectedUid = null;
    state.activeMessage = null;
    state.viewMode = 'html';
    state.expandedReader = false;
    state.mobilePane = 'list';
    state.loadingMsg = false;
    state.unreadInboxCount = 0;
    state.lastAuthError = '';
  }

  function getUnreadCount() {
    return Number(state.unreadInboxCount || 0);
  }

  function fmtShortDate(iso, fmtDateTime) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      const now = new Date();
      if (d.toDateString() === now.toDateString()) {
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
      }
      return d.toLocaleDateString([], { day: '2-digit', month: '2-digit' });
    } catch {
      return fmtDateTime ? fmtDateTime(iso) : String(iso).slice(0, 10);
    }
  }

  function senderLabel(msg) {
    const first = Array.isArray(msg?.from) && msg.from[0];
    if (!first) return '—';
    return first.name || first.address || '—';
  }

  function folderIcon(pathStr) {
    const low = String(pathStr || '').toLowerCase();
    if (low === 'inbox') return '📥';
    if (low.includes('sent')) return '📤';
    if (low.includes('draft')) return '📝';
    if (low.includes('trash')) return '🗑';
    if (low.includes('spam') || low.includes('junk')) return '🛡';
    if (low.includes('archive')) return '🗄';
    return '📁';
  }

  function statusBadgeHtml(acct, esc, tr) {
    if (!acct || !acct.configured) return `<span class="badge b-mute">${esc(tr('Не подключена'))}</span>`;
    if (acct.status === 'connected') return `<span class="badge b-ok">${esc(tr('Подключена'))}</span>`;
    if (acct.status === 'admin_preconfigured') return `<span class="badge b-ok">${esc(tr('Настроена администратором'))}</span>`;
    if (acct.status === 'needs_reauth') return `<span class="badge b-warn">${esc(tr('Требуется обновление пароля'))}</span>`;
    if (acct.status === 'revoked') return `<span class="badge b-mute">${esc(tr('Отключена'))}</span>`;
    return `<span class="badge b-bad">${esc(tr('Ошибка подключения'))}</span>`;
  }

  function toLightSummary(statusResp, override = {}) {
    const acct = statusResp?.account || {};
    const status = override.status ?? (acct.status || 'disconnected');
    const configured = override.configured ?? Boolean(acct.configured);
    const active = override.active ?? (configured && ['connected', 'admin_preconfigured'].includes(status));
    const connected = override.connected ?? (configured && status === 'connected');
    return {
      enabled: statusResp?.enabled !== false,
      autoMode: statusResp?.autoMode || 'auto_and_manual',
      configured,
      active,
      connected,
      status,
      email: acct.email || statusResp?.suggestedEmail || '',
      imapHost: acct.imapHost || statusResp?.defaults?.imapHost || '',
      lastError: override.lastError !== undefined ? override.lastError : (acct.lastError || ''),
      lastCheckedAt: override.lastCheckedAt || acct.lastCheckedAt || null,
      connectedAt: acct.connectedAt || null,
    };
  }

  function notifyMailStatusChange(ctx, statusResp, override = {}) {
    ctx?.onMailStatusChange?.(toLightSummary(statusResp, override));
  }

  function renderStatusStripHtml(statusResp, ctx, { showTest = true, showConfig = false, lastErrorOverride = '' } = {}) {
    const { esc, tr, fmtDateTime } = ctx;
    const acct = statusResp?.account || {};
    const def = statusResp?.defaults || {};
    const errTxt = lastErrorOverride || acct.lastError || '';
    const ready = Boolean(acct.configured && ['connected', 'admin_preconfigured'].includes(acct.status) && !errTxt);
    const toneCls = !acct.configured ? 'is-off' : (ready ? 'is-active' : (acct.status === 'needs_reauth' ? 'is-warn' : 'is-bad'));
    const stateTitle = !acct.configured
      ? tr('Корпоративная почта не подключена')
      : (ready
        ? tr('Корпоративная почта активна')
        : (acct.status === 'needs_reauth' ? tr('Требуется обновление пароля почты') : tr('Проблема подключения к корпоративной почте')));
    const checkedLbl = acct.lastCheckedAt && fmtDateTime ? ` · ${esc(tr('Проверка'))}: ${esc(fmtDateTime(acct.lastCheckedAt))}` : '';
    const hostPort = `${acct.imapHost || def.imapHost || 'mail.smarttechllc.am'}:${Number(acct.imapPort || def.imapPort || 993)}`;
    return `
      <div class="wm-status-strip ${toneCls}" role="status">
        <div class="wm-status-main">
          <span class="wm-status-dot ${toneCls}" aria-hidden="true"></span>
          <div class="wm-status-text">
            <div class="wm-status-title-row">
              <strong>${esc(stateTitle)}</strong>
              ${statusBadgeHtml(errTxt && ready ? { ...acct, status: 'error' } : acct, esc, tr)}
            </div>
            <div class="sub wm-status-meta">
              <span data-no-translate>${esc(acct.email || statusResp?.suggestedEmail || '—')}</span>
              <span data-no-translate> · ${esc(hostPort)}</span>${checkedLbl}
            </div>
            ${errTxt ? `<div class="wm-status-err">${esc(tr(errTxt))}</div>` : ''}
          </div>
        </div>
        <div class="wm-status-actions">
          ${(showTest && acct.configured) ? `<button type="button" class="btn sm" id="wmStripTestBtn">↻ ${esc(tr('Проверить подключение'))}</button>` : ''}
          ${showConfig ? `<button type="button" class="btn sm" id="wmStripCfgBtn">⚙ ${esc(tr('Настройки'))}</button>` : ''}
        </div>
      </div>
    `;
  }

  function renderConnectWizardHtml(statusResp, ctx, { errorBanner = '' } = {}) {
    const { esc, tr } = ctx;
    const def = statusResp?.defaults || {};
    const acct = statusResp?.account || {};
    const autoMode = statusResp?.autoMode || 'auto_only';
    const allowCustomHost = Boolean(statusResp?.allowCustomHost);
    const allowCustomEmail = Boolean(statusResp?.allowCustomEmail);

    let tab = state.connectTab;
    if (autoMode === 'auto_only') tab = 'auto';
    else if (autoMode === 'manual_only') tab = 'manual';

    const emailVal = acct.email || statusResp?.suggestedEmail || '';
    const displayNameVal = acct.displayName || ctx.S?.me?.name || '';
    const imapHostVal = acct.imapHost || def.imapHost || 'mail.smarttechllc.am';
    const imapPortVal = acct.imapPort || def.imapPort || 993;
    const imapSecVal = acct.imapSecurity || def.imapSecurity || 'tls';
    const smtpHostVal = acct.smtpHost || def.smtpHost || 'mail.smarttechllc.am';
    const smtpPortVal = acct.smtpPort || def.smtpPort || 465;
    const smtpSecVal = acct.smtpSecurity || def.smtpSecurity || 'tls';

    const isAdminUser = Boolean(ctx.isAdmin?.());
    const showAutoOnlyNotice = autoMode === 'auto_only' && !isAdminUser;
    const banner = errorBanner || acct.lastError || '';

    return `
      <section class="panel wm-connect-card">
        <div class="wm-connect-head">
          <div>
            <h2><span aria-hidden="true">✉</span> <span>${esc(tr('Подключение корпоративной почты'))}</span></h2>
            <p class="sub">${esc(tr('Работа с корпоративными письмами через защищённый TLS-клиент прямо внутри SmartTech PM.'))}</p>
          </div>
          <div class="hdr-actions">
            ${isAdminUser ? `<button type="button" class="btn sm" data-wm-go="users/mail">✉ ${esc(tr('Почта сотрудников'))}</button>` : ''}
            ${statusBadgeHtml(acct, esc, tr)}
          </div>
        </div>

        ${isAdminUser && autoMode === 'auto_only' ? `
          <div class="alert-banner mt-12">
            <div>${esc(tr('Включён централизованный режим (только админ): сотрудники не могут вводить логин и пароль вручную. Добавляйте и исправляйте ящики всех сотрудников в разделе «Почта сотрудников».'))}</div>
          </div>
        ` : ''}

        ${banner ? `
          <div class="alert-banner alert-warn mt-12">
            <div>${esc(tr(banner))}</div>
            <div class="sub mt-4">${esc(showAutoOnlyNotice ? tr('Доступ и настройки почты управляются администратором. Администратор видит статус вашей почты и может исправить подключение удалённо.') : tr('Вы можете обновить пароль ниже или обратиться к администратору для удалённого восстановления подключения.'))}</div>
          </div>
        ` : ''}

        ${showAutoOnlyNotice ? `
          <div class="wm-server-summary mt-12">
            <div><span class="sub"><span>${esc(tr('Корпоративный Email'))}</span>:</span> <strong data-no-translate>${esc(emailVal || '—')}</strong></div>
            <div><span class="sub">IMAP:</span> <code data-no-translate>${esc(imapHostVal)}:${Number(imapPortVal)} (${esc(String(imapSecVal).toUpperCase())})</code></div>
          </div>
          <div class="alert-banner mt-12">
            <div>${esc(acct.configured
              ? tr('Почтовый ящик настроен администратором, но сейчас требуется проверка или восстановление соединения.')
              : tr('Корпоративная почта ещё не добавлена администратором. Самостоятельный ввод логина и пароля отключён — администратор подключит ваш ящик удалённо.'))}</div>
          </div>
          <div class="actions mt-12">
            <button type="button" class="btn sm" id="wmBtnReloadStatus"><span aria-hidden="true">↻</span> <span>${esc(tr('Обновить статус'))}</span></button>
            <button type="button" class="btn sm" data-wm-go="support"><span aria-hidden="true">💬</span> <span>${esc(tr('Обратиться в поддержку'))}</span></button>
          </div>
        ` : `
          ${autoMode === 'auto_and_manual' ? `
            <div class="wm-mode-tabs mt-12" role="tablist">
              <button type="button" class="btn sm ${tab === 'auto' ? 'primary' : ''}" data-wm-ctab="auto">⚡ ${esc(tr('Автоподключение (сервер компании)'))}</button>
              <button type="button" class="btn sm ${tab === 'manual' ? 'primary' : ''}" data-wm-ctab="manual">⚙ ${esc(tr('Ручная настройка (IMAP/SMTP)'))}</button>
            </div>
          ` : ''}

          <form id="wmConnectForm" class="wm-connect-form mt-12" novalidate>
            <div class="wm-server-summary">
              <div><span class="sub">IMAP:</span> <code data-no-translate>${esc(imapHostVal)}:${Number(imapPortVal)} (${esc(String(imapSecVal).toUpperCase())})</code></div>
              <div><span class="sub">SMTP:</span> <code data-no-translate>${esc(smtpHostVal)}:${Number(smtpPortVal)} (${esc(String(smtpSecVal).toUpperCase())})</code></div>
            </div>

            <div class="fgrid mt-12">
              <label>${esc(tr('Корпоративный Email'))} *
                <input type="email" name="email" value="${esc(emailVal)}" ${allowCustomEmail ? '' : 'readonly aria-readonly="true" class="ro-input"'} required autocomplete="email">
              </label>
              <label>${esc(tr('Отображаемое имя'))}
                <input type="text" name="displayName" value="${esc(displayNameVal)}" maxlength="120" autocomplete="name">
              </label>
              <label class="full">${esc(acct.configured ? tr('Пароль почтового ящика (оставьте пустым, чтобы использовать сохранённый)') : tr('Пароль почтового ящика'))} ${acct.configured ? '' : '*'}
                <input type="password" name="password" value="" placeholder="${esc(tr('Введите пароль от корпоративной почты'))}" autocomplete="current-password">
              </label>

              ${tab === 'manual' ? `
                <label>IMAP ${esc(tr('Сервер'))}
                  <input type="text" name="imapHost" value="${esc(imapHostVal)}" ${allowCustomHost ? '' : 'readonly aria-readonly="true" class="ro-input"'}>
                </label>
                <div class="wm-port-pair">
                  <label>IMAP ${esc(tr('Порт'))}
                    <input type="number" name="imapPort" value="${Number(imapPortVal)}" min="1" max="65535" ${allowCustomHost ? '' : 'readonly aria-readonly="true" class="ro-input"'}>
                  </label>
                  <label>${esc(tr('Защита'))}
                    <select name="imapSecurity" ${allowCustomHost ? '' : 'disabled'}>
                      <option value="tls" ${imapSecVal === 'tls' ? 'selected' : ''}>TLS (993)</option>
                      <option value="starttls" ${imapSecVal === 'starttls' ? 'selected' : ''}>STARTTLS (143)</option>
                    </select>
                  </label>
                </div>
                <label>SMTP ${esc(tr('Сервер'))}
                  <input type="text" name="smtpHost" value="${esc(smtpHostVal)}" ${allowCustomHost ? '' : 'readonly aria-readonly="true" class="ro-input"'}>
                </label>
                <div class="wm-port-pair">
                  <label>SMTP ${esc(tr('Порт'))}
                    <input type="number" name="smtpPort" value="${Number(smtpPortVal)}" min="1" max="65535" ${allowCustomHost ? '' : 'readonly aria-readonly="true" class="ro-input"'}>
                  </label>
                  <label>${esc(tr('Защита'))}
                    <select name="smtpSecurity" ${allowCustomHost ? '' : 'disabled'}>
                      <option value="tls" ${smtpSecVal === 'tls' ? 'selected' : ''}>TLS (465)</option>
                      <option value="starttls" ${smtpSecVal === 'starttls' ? 'selected' : ''}>STARTTLS (587)</option>
                    </select>
                  </label>
                </div>
              ` : ''}
            </div>

            <div class="actions mt-12">
              <button type="button" class="btn" id="wmBtnTestConn">${esc(tr('Проверить соединение'))}</button>
              <button type="submit" class="btn primary" id="wmBtnSaveConn">${esc(tr('Подключить почту'))}</button>
            </div>
            <div id="wmConnectOut" class="mt-8" hidden></div>
          </form>
        `}
      </section>
    `;
  }

  function wireConnectForm(host, statusResp, ctx, { onConnected } = {}) {
    const { api, toast, tr } = ctx;
    const allowCustomHost = Boolean(statusResp?.allowCustomHost);

    host.querySelectorAll('[data-wm-go]').forEach(btn => {
      btn.onclick = () => ctx.go?.(btn.dataset.wmGo);
    });
    host.querySelector('#wmBtnReloadStatus')?.addEventListener('click', () => onConnected?.());

    host.querySelectorAll('[data-wm-ctab]').forEach(btn => {
      btn.onclick = () => {
        state.connectTab = btn.dataset.wmCtab;
        host.innerHTML = renderConnectWizardHtml(statusResp, ctx);
        wireConnectForm(host, statusResp, ctx, { onConnected });
      };
    });

    const form = host.querySelector('#wmConnectForm');
    if (!form) return;

    const collectPayload = () => {
      const payload = {
        displayName: String(form.displayName?.value || '').trim(),
      };
      if (statusResp?.allowCustomEmail && form.email?.value) {
        payload.email = form.email.value.trim();
      }
      const pw = String(form.password?.value || '');
      if (pw) payload.password = pw;
      if (allowCustomHost && form.imapHost) {
        payload.imapHost = form.imapHost.value.trim();
        payload.imapPort = Number(form.imapPort.value) || 993;
        payload.imapSecurity = form.imapSecurity.value;
        payload.smtpHost = form.smtpHost.value.trim();
        payload.smtpPort = Number(form.smtpPort.value) || 465;
        payload.smtpSecurity = form.smtpSecurity.value;
      }
      return payload;
    };

    const showOut = (ok, msg) => {
      const out = host.querySelector('#wmConnectOut');
      if (!out) return;
      out.hidden = false;
      out.className = `alert-banner mt-8 ${ok ? 'alert-ok' : 'alert-bad'}`;
      out.textContent = msg;
    };

    const testBtn = host.querySelector('#wmBtnTestConn');
    if (testBtn) {
      testBtn.onclick = async () => {
        testBtn.disabled = true;
        try {
          const body = collectPayload();
          delete body.displayName;
          await api('POST', '/api/webmail/test', body);
          showOut(true, tr('IMAP и SMTP серверы успешно ответили и приняли авторизацию.'));
        } catch (err) {
          showOut(false, err.message || tr('Ошибка проверки соединения'));
        } finally {
          testBtn.disabled = false;
        }
      };
    }

    form.onsubmit = async ev => {
      ev.preventDefault();
      const saveBtn = host.querySelector('#wmBtnSaveConn');
      saveBtn.disabled = true;
      try {
        const res = await api('POST', '/api/webmail/connect', collectPayload());
        state.lastAuthError = '';
        state.status = { ...(state.status || {}), account: res.account };
        toast(tr('Корпоративная почта подключена'));
        onConnected?.(res);
      } catch (err) {
        showOut(false, err.message || tr('Не удалось подключить почтовый ящик'));
        toast(err.message, true);
      } finally {
        saveBtn.disabled = false;
      }
    };
  }

  function openAccountSettingsModal(statusResp, ctx, { onChanged } = {}) {
    const { api, toast, esc, tr } = ctx;
    const dlg = document.createElement('dialog');
    dlg.className = 'wm-dlg wm-account-dlg';
    const acct = statusResp?.account || {};

    dlg.innerHTML = `
      <div class="wm-modal-form">
        <div id="wmModalAcctHost">${renderConnectWizardHtml(statusResp, ctx)}</div>
        ${acct.configured ? `
          <div class="wm-account-disconnect-row">
            <span class="sub" data-no-translate>${esc(acct.email || '')} · ${esc(acct.authMode || '')}</span>
            <button type="button" class="btn sm danger-outline" id="wmBtnModalDisconnect">${esc(tr('Отключить почтовый ящик'))}</button>
          </div>
        ` : ''}
      </div>
    `;

    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    window.SmartTechDialog?.ensureCloseButton(dlg);

    wireConnectForm(dlg.querySelector('#wmModalAcctHost'), statusResp, ctx, {
      onConnected: () => {
        dlg.close();
        onChanged?.();
      },
    });

    dlg.querySelector('#wmBtnModalDisconnect')?.addEventListener('click', async () => {
      if (!window.confirm(tr('Отключить корпоративную почту и удалить сохранённый пароль из SmartTech PM?'))) return;
      try {
        await api('DELETE', '/api/webmail/disconnect');
        clearState();
        toast(tr('Почтовый ящик отключён'));
        dlg.close();
        onChanged?.();
      } catch (err) {
        toast(err.message, true);
      }
    });

    dlg.showModal();
  }

  async function render(arg, ctx) {
    const { api, toast, esc, tr, setHeader, isCurrent, fmtDateTime } = ctx;
    const viewEl = document.getElementById('view');
    if (!viewEl) return;

    setHeader(tr('Корпоративная почта'));
    viewEl.innerHTML = `<div class="panel empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`;

    let statusResp;
    try {
      statusResp = await api('GET', '/api/webmail/status');
    } catch (err) {
      if (!isCurrent()) return;
      viewEl.innerHTML = `<div class="panel empty">${esc(err.message)}</div>`;
      return;
    }
    if (!isCurrent()) return;
    state.status = statusResp;
    notifyMailStatusChange(ctx, statusResp);

    if (!statusResp.enabled) {
      viewEl.innerHTML = `
        <section class="panel empty">
          <h3>${esc(tr('Корпоративная почта отключена'))}</h3>
          <p class="sub">${esc(tr('Модуль корпоративной почты временно отключён супер-администратором в настройках системы.'))}</p>
        </section>
      `;
      return;
    }

    const acct = statusResp.account || {};
    const ready = acct.configured && ['connected', 'admin_preconfigured'].includes(acct.status);
    if (!ready || state.lastAuthError) {
      viewEl.innerHTML = `${renderStatusStripHtml(statusResp, ctx, { showTest: Boolean(acct.configured), showConfig: false, lastErrorOverride: state.lastAuthError })}<div class="mt-12">${renderConnectWizardHtml(statusResp, ctx, { errorBanner: state.lastAuthError })}</div>`;
      viewEl.querySelector('#wmStripTestBtn')?.addEventListener('click', async () => {
        const b = viewEl.querySelector('#wmStripTestBtn');
        if (b) b.disabled = true;
        try {
          const testRes = await api('POST', '/api/webmail/test', {});
          state.lastAuthError = '';
          state.status = { ...(state.status || {}), account: testRes.account || { ...(state.status?.account || {}), status: 'connected', lastError: '' } };
          notifyMailStatusChange(ctx, state.status, { status: 'connected', active: true, connected: true, lastError: '' });
          toast(tr('Соединение с корпоративной почтой успешно проверено'));
          render(arg, ctx);
        } catch (err) {
          toast(err.message, true);
          notifyMailStatusChange(ctx, state.status, { status: err.status === 401 ? 'needs_reauth' : 'error', active: false, connected: false, lastError: err.message });
        } finally {
          if (b) b.disabled = false;
        }
      });
      wireConnectForm(viewEl, statusResp, ctx, {
        onConnected: res => {
          notifyMailStatusChange(ctx, { ...(state.status || statusResp), account: res?.account || acct }, { status: 'connected', active: true, connected: true, lastError: '' });
          render(arg, ctx);
        },
      });
      return;
    }

    const canEditOwnConn = !(statusResp.autoMode === 'auto_only' && !ctx.isAdmin?.());
    const renderShellHeader = () => {
      setHeader(tr('Корпоративная почта'), `
        <div class="hdr-actions">
          <button type="button" class="btn sm" id="wmBtnRefresh" title="${esc(tr('Обновить письма'))}">↻ ${esc(tr('Обновить'))}</button>
          ${ctx.isAdmin?.() ? `<button type="button" class="btn sm" id="wmBtnAdminDir">✉ ${esc(tr('Почта сотрудников'))}</button>` : ''}
          ${canEditOwnConn ? `<button type="button" class="btn sm" id="wmBtnAcctConfig" title="${esc(tr('Параметры подключения'))}">⚙ ${esc(tr('Подключение'))}</button>` : ''}
          <button type="button" class="btn sm primary" id="wmBtnCompose">+ ${esc(tr('Написать письмо'))}</button>
        </div>
      `);
      document.getElementById('wmBtnRefresh')?.addEventListener('click', () => loadMailboxData(true));
      document.getElementById('wmBtnAdminDir')?.addEventListener('click', () => ctx.go?.('users/mail'));
      document.getElementById('wmBtnAcctConfig')?.addEventListener('click', () => {
        openAccountSettingsModal(state.status, ctx, { onChanged: () => render(arg, ctx) });
      });
      document.getElementById('wmBtnCompose')?.addEventListener('click', () => {
        window.SmartTechWebmailCompose?.openComposeModal({
          mode: 'new',
          myEmail: acct.email || statusResp.suggestedEmail,
          onSent: () => loadMailboxData(true),
        }, ctx);
      });
    };

    const drawWorkspace = () => {
      if (!isCurrent()) return;
      renderShellHeader();
      const totalPages = Math.max(1, Math.ceil((state.total || 0) / state.pageSize));
      const startNum = state.total ? ((state.page - 1) * state.pageSize + 1) : 0;
      const endNum = Math.min(state.total, state.page * state.pageSize);
      const displayFolder = window.SmartTechWebmailViewer?.folderDisplayName || (p => p);

      viewEl.innerHTML = `
        ${renderStatusStripHtml(state.status, ctx, { showTest: true, showConfig: false })}
        <div class="wm-workspace ${state.mobilePane === 'view' && state.selectedUid ? 'is-mobile-view' : ''}">
          <div class="wm-sidebar" role="region" aria-label="${esc(tr('Папки почты'))}">
            <div class="wm-acct-pill">
              <div class="wm-acct-email" data-no-translate title="${esc(acct.email || '')}">${esc(acct.email || '')}</div>
              <div class="sub" data-no-translate>${esc(acct.imapHost || statusResp.defaults?.imapHost || '')}</div>
            </div>
            <nav class="wm-folders" aria-label="${esc(tr('Папки почты'))}">
              ${(state.folders || []).map(f => `
                <button type="button" class="wm-folder-btn ${f.path === state.mailbox ? 'is-active' : ''}" data-wm-folder="${esc(f.path)}">
                  <span>${folderIcon(f.path)}</span>
                  <span class="wm-folder-name">${esc(displayFolder(f.path, tr))}</span>
                  ${Number(f.unseen || 0) > 0 ? `<span class="badge b-ok">${Number(f.unseen)}</span>` : ''}
                </button>
              `).join('')}
            </nav>
          </div>

          <section class="wm-list-pane" aria-label="${esc(tr('Список писем'))}">
            <form class="wm-search-bar" id="wmSearchForm">
              <input type="search" id="wmSearchInput" value="${esc(state.q)}" placeholder="${esc(tr('Поиск по теме или отправителю…'))}">
              <button type="submit" class="btn sm">${esc(tr('Найти'))}</button>
              ${state.q ? `<button type="button" class="btn sm" id="wmBtnClearSearch" title="${esc(tr('Сбросить'))}">×</button>` : ''}
            </form>
            <div class="wm-list-meta sub">
              <span><b>${esc(displayFolder(state.mailbox, tr))}</b> · ${Number(state.total || 0)}</span>
              ${state.total ? `<span>${startNum}–${endNum}</span>` : ''}
            </div>
            <div class="wm-msg-list" id="wmMsgList">
              ${(state.messages || []).length ? state.messages.map(m => `
                <button type="button" class="wm-msg-item ${!m.seen ? 'is-unread' : ''} ${Number(state.selectedUid) === Number(m.uid) ? 'is-selected' : ''}" data-wm-uid="${Number(m.uid)}">
                  <div class="wm-msg-row1">
                    <span class="wm-msg-sender" data-no-translate>${!m.seen ? '<span class="wm-unread-dot" aria-hidden="true"></span>' : ''}${esc(senderLabel(m))}</span>
                    <span class="wm-msg-date">${esc(fmtShortDate(m.dateIso, fmtDateTime))}</span>
                  </div>
                  <div class="wm-msg-row2">
                    <span class="wm-msg-subj" data-no-translate>${esc(m.subject || tr('(без темы)'))}</span>
                    <span class="wm-msg-icons">${m.flagged ? '★' : ''}</span>
                  </div>
                </button>
              `).join('') : `<div class="empty">${esc(tr('В этой папке пока нет писем'))}</div>`}
            </div>
            ${totalPages > 1 ? `
              <div class="wm-pager">
                <button type="button" class="btn sm" id="wmPagePrev" ${state.page <= 1 ? 'disabled' : ''}>←</button>
                <span class="sub">${state.page} / ${totalPages}</span>
                <button type="button" class="btn sm" id="wmPageNext" ${state.page >= totalPages ? 'disabled' : ''}>→</button>
              </div>
            ` : ''}
          </section>

          <section class="wm-view-pane" id="wmViewPane" aria-label="${esc(tr('Содержимое письма'))}"></section>
        </div>
      `;

      viewEl.querySelectorAll('[data-wm-folder]').forEach(btn => {
        btn.onclick = () => {
          state.mailbox = btn.dataset.wmFolder;
          state.page = 1;
          state.selectedUid = null;
          state.activeMessage = null;
          state.mobilePane = 'list';
          loadMailboxData(false);
        };
      });

      viewEl.querySelector('#wmSearchForm').onsubmit = ev => {
        ev.preventDefault();
        state.q = viewEl.querySelector('#wmSearchInput').value.trim();
        state.page = 1;
        loadMailboxData(true);
      };
      viewEl.querySelector('#wmBtnClearSearch')?.addEventListener('click', () => {
        state.q = '';
        state.page = 1;
        loadMailboxData(true);
      });

      viewEl.querySelector('#wmPagePrev')?.addEventListener('click', () => {
        if (state.page > 1) { state.page--; loadMailboxData(false); }
      });
      viewEl.querySelector('#wmPageNext')?.addEventListener('click', () => {
        if (state.page < totalPages) { state.page++; loadMailboxData(false); }
      });

      viewEl.querySelectorAll('[data-wm-uid]').forEach(btn => {
        btn.onclick = () => openMessage(Number(btn.dataset.wmUid), { allowImages: false });
      });

      viewEl.querySelector('#wmStripTestBtn')?.addEventListener('click', async () => {
        const b = viewEl.querySelector('#wmStripTestBtn');
        if (b) b.disabled = true;
        try {
          const testRes = await api('POST', '/api/webmail/test', {});
          state.status = { ...(state.status || {}), account: testRes.account || acct };
          notifyMailStatusChange(ctx, state.status, { status: 'connected', active: true, connected: true, lastError: '' });
          toast(tr('IMAP и SMTP серверы успешно ответили и приняли авторизацию.'));
          drawWorkspace();
        } catch (err) {
          toast(err.message, true);
          notifyMailStatusChange(ctx, state.status, { status: err.status === 401 ? 'needs_reauth' : 'error', active: false, connected: false, lastError: err.message });
          if (err.status === 401) {
            state.lastAuthError = err.message;
            render(arg, ctx);
          }
        } finally {
          if (b) b.disabled = false;
        }
      });

      renderViewerPane();
    };

    const renderViewerPane = () => {
      const host = document.getElementById('wmViewPane');
      if (!host || !window.SmartTechWebmailViewer) return;
      window.SmartTechWebmailViewer.renderMessage(host, {
        message: state.activeMessage,
        mailbox: state.mailbox,
        folders: state.folders,
        viewMode: state.viewMode,
        expanded: state.expandedReader,
        loading: state.loadingMsg,
        ctx,
        onBackMobile: () => {
          state.mobilePane = 'list';
          drawWorkspace();
        },
        onToggleExpand: () => {
          state.expandedReader = !state.expandedReader;
          renderViewerPane();
        },
        onToggleMode: mode => {
          state.viewMode = mode;
          renderViewerPane();
        },
        onReloadImages: msg => openMessage(msg.uid, { allowImages: true, markSeen: false }),
        onReply: msg => window.SmartTechWebmailCompose?.openComposeModal({ mode: 'reply', message: msg, myEmail: acct.email, onSent: () => loadMailboxData(true) }, ctx),
        onReplyAll: msg => window.SmartTechWebmailCompose?.openComposeModal({ mode: 'replyAll', message: msg, myEmail: acct.email, onSent: () => loadMailboxData(true) }, ctx),
        onForward: msg => window.SmartTechWebmailCompose?.openComposeModal({ mode: 'forward', message: msg, myEmail: acct.email, onSent: () => loadMailboxData(true) }, ctx),
        onToggleStar: async msg => {
          try {
            await api('POST', `/api/webmail/messages/${Number(msg.uid)}/flags`, {
              mailbox: state.mailbox,
              flagged: !msg.flagged,
            });
            msg.flagged = !msg.flagged;
            const row = state.messages.find(x => Number(x.uid) === Number(msg.uid));
            if (row) row.flagged = msg.flagged;
            drawWorkspace();
          } catch (err) { toast(err.message, true); }
        },
        onToggleRead: async msg => {
          try {
            await api('POST', `/api/webmail/messages/${Number(msg.uid)}/flags`, {
              mailbox: state.mailbox,
              seen: !msg.seen,
            });
            msg.seen = !msg.seen;
            const row = state.messages.find(x => Number(x.uid) === Number(msg.uid));
            if (row) row.seen = msg.seen;
            drawWorkspace();
          } catch (err) { toast(err.message, true); }
        },
        onMove: async (msg, targetMailbox) => {
          try {
            await api('POST', `/api/webmail/messages/${Number(msg.uid)}/move`, {
              mailbox: state.mailbox,
              targetMailbox,
            });
            toast(tr('Письмо перемещено'));
            state.selectedUid = null;
            state.activeMessage = null;
            state.mobilePane = 'list';
            await loadMailboxData(true);
          } catch (err) { toast(err.message, true); }
        },
        onDelete: async (msg, isTrash) => {
          if (isTrash && !window.confirm(tr('Удалить это письмо безвозвратно?'))) return;
          const trashFolder = (state.folders || []).find(f => /trash|deleted|корзин/i.test(f.path))?.path || '';
          try {
            await api('POST', `/api/webmail/messages/${Number(msg.uid)}/move`, isTrash || !trashFolder
              ? { mailbox: state.mailbox, deletePermanent: true }
              : { mailbox: state.mailbox, targetMailbox: trashFolder });
            toast(isTrash ? tr('Письмо удалено') : tr('Письмо перемещено в корзину'));
            state.selectedUid = null;
            state.activeMessage = null;
            state.mobilePane = 'list';
            await loadMailboxData(true);
          } catch (err) { toast(err.message, true); }
        },
      });
    };

    const openMessage = async (uid, { allowImages = false, markSeen = true } = {}) => {
      state.selectedUid = Number(uid);
      state.mobilePane = 'view';
      state.loadingMsg = true;
      state.viewMode = 'html';
      drawWorkspace();
      try {
        const qs = new URLSearchParams({
          mailbox: state.mailbox,
          markSeen: markSeen ? '1' : '0',
          ...(allowImages ? { allowImages: '1' } : {}),
        }).toString();
        const msg = await api('GET', `/api/webmail/messages/${Number(uid)}?${qs}`);
        if (!isCurrent()) return;
        state.activeMessage = msg;
        state.loadingMsg = false;
        const row = state.messages.find(x => Number(x.uid) === Number(uid));
        if (row && markSeen && !row.seen) {
          row.seen = true;
          const inboxFolder = state.folders.find(f => f.path.toLowerCase() === 'inbox');
          if (inboxFolder && inboxFolder.unseen > 0) inboxFolder.unseen--;
          state.unreadInboxCount = Number(inboxFolder?.unseen || 0);
        }
        drawWorkspace();
      } catch (err) {
        if (!isCurrent()) return;
        state.loadingMsg = false;
        if (err.status === 401) {
          state.lastAuthError = err.message;
          render(arg, ctx);
          return;
        }
        toast(err.message, true);
        drawWorkspace();
      }
    };

    const loadMailboxData = async (refreshFlag = false) => {
      try {
        const qs = new URLSearchParams({
          mailbox: state.mailbox,
          page: String(state.page),
          pageSize: String(state.pageSize),
          ...(state.q ? { q: state.q } : {}),
          ...(refreshFlag ? { refresh: '1' } : {}),
        }).toString();
        const fQs = refreshFlag ? '?refresh=1' : '';
        const [fResp, mResp] = await Promise.all([
          api('GET', `/api/webmail/folders${fQs}`),
          api('GET', `/api/webmail/messages?${qs}`),
        ]);
        if (!isCurrent()) return;
        state.lastAuthError = '';
        notifyMailStatusChange(ctx, state.status, { status: 'connected', active: true, connected: true, lastError: '' });
        state.folders = Array.isArray(fResp?.folders) ? fResp.folders : [];
        const inbox = state.folders.find(f => String(f.path || f.name || '').toLowerCase() === 'inbox');
        state.unreadInboxCount = Number(inbox?.unseen || 0);
        const rawList = Array.isArray(mResp?.messages) ? mResp.messages : (Array.isArray(mResp?.items) ? mResp.items : []);
        state.messages = rawList;
        state.total = Number(mResp?.total || 0);
        drawWorkspace();
      } catch (err) {
        if (!isCurrent()) return;
        const stCode = err.status === 401 ? 'needs_reauth' : 'error';
        notifyMailStatusChange(ctx, state.status, { status: stCode, active: false, connected: false, lastError: err.message });
        if (err.status === 401) {
          state.lastAuthError = err.message;
          render(arg, ctx);
          return;
        }
        toast(err.message, true);
        viewEl.innerHTML = `
          ${renderStatusStripHtml(state.status, ctx, { showTest: false, showConfig: false, lastErrorOverride: err.message })}
          <section class="panel wm-connect-card mt-12">
            <h3>${esc(tr('Не удалось загрузить почтовый ящик'))}</h3>
            <div class="alert-banner alert-bad mt-8">${esc(err.message)}</div>
            <div class="sub mt-8">${esc(tr('Администратор может удалённо проверить и восстановить параметры подключения для вашей учётной записи.'))}</div>
            <div class="actions mt-12">
              <button type="button" class="btn" id="wmErrRetry">↻ ${esc(tr('Повторить'))}</button>
              ${!(statusResp.autoMode === 'auto_only' && !ctx.isAdmin?.()) ? `<button type="button" class="btn primary" id="wmErrSettings">⚙ ${esc(tr('Проверить подключение'))}</button>` : ''}
            </div>
          </section>
        `;
        viewEl.querySelector('#wmErrRetry')?.addEventListener('click', () => loadMailboxData(true));
        viewEl.querySelector('#wmErrSettings')?.addEventListener('click', () => {
          openAccountSettingsModal(state.status, ctx, { onChanged: () => render(arg, ctx) });
        });
      }
    };

    await loadMailboxData(false);
  }

  async function mountPersonalSettingsCard(host, ctx) {
    if (!host) return;
    const { api, toast, esc, tr, go } = ctx;
    host.innerHTML = `<section class="panel"><div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></section>`;
    try {
      const statusResp = await api('GET', '/api/webmail/status');
      const acct = statusResp.account || {};
      const def = statusResp.defaults || {};
      host.innerHTML = `
        <section class="panel">
          <div class="sec-panel-head">
            <div>
              <h2>✉ ${esc(tr('Корпоративная почта (IMAP / SMTP TLS)'))}</h2>
              <p class="sub">${esc(tr('Подключение вашего корпоративного почтового ящика с автоматической или ручной настройкой.'))}</p>
            </div>
            ${statusBadgeHtml(acct, esc, tr)}
          </div>
          <div class="ro-grid mt-12">
            <div><span>${esc(tr('Почтовый адрес'))}</span><span data-no-translate>${esc(acct.email || statusResp.suggestedEmail || '—')}</span></div>
            <div><span>IMAP</span><code data-no-translate>${esc(acct.imapHost || def.imapHost || '—')}:${Number(acct.imapPort || def.imapPort || 993)}</code></div>
            <div><span>SMTP</span><code data-no-translate>${esc(acct.smtpHost || def.smtpHost || '—')}:${Number(acct.smtpPort || def.smtpPort || 465)}</code></div>
            <div><span>${esc(tr('Режим настройки'))}</span><span>${esc(acct.authMode || statusResp.autoMode || 'manual')}</span></div>
          </div>
          ${acct.lastError ? `<div class="alert-banner alert-warn mt-8">${esc(tr(acct.lastError))}</div>` : ''}
          <div class="actions mt-12">
            <button type="button" class="btn sm primary" id="wmSetOpenMail">${esc(tr('Открыть почту'))}</button>
            ${!(statusResp.autoMode === 'auto_only' && !ctx.isAdmin?.()) ? `<button type="button" class="btn sm" id="wmSetConfigMail">${esc(tr(acct.configured ? 'Настройки / сменить пароль' : 'Подключить почту'))}</button>` : ''}
            ${acct.configured ? `<button type="button" class="btn sm" id="wmSetTestMail">${esc(tr('Проверить'))}</button>` : ''}
          </div>
        </section>
      `;
      host.querySelector('#wmSetOpenMail').onclick = () => go('mail');
      host.querySelector('#wmSetConfigMail')?.addEventListener('click', () => {
        openAccountSettingsModal(statusResp, ctx, { onChanged: () => mountPersonalSettingsCard(host, ctx) });
      });
      host.querySelector('#wmSetTestMail')?.addEventListener('click', async () => {
        try {
          await api('POST', '/api/webmail/test', {});
          toast(tr('Соединение с корпоративной почтой успешно проверено'));
          mountPersonalSettingsCard(host, ctx);
        } catch (err) {
          toast(err.message, true);
        }
      });
    } catch (err) {
      host.innerHTML = '';
    }
  }

  function renderRepairStepsHtml(steps, esc, tr) {
    if (!Array.isArray(steps) || !steps.length) return '';
    return `
      <div class="wm-repair-steps mt-8">
        ${steps.map(s => `
          <div class="wm-repair-step ${s.ok ? 'is-ok' : 'is-fail'}">
            <span class="wm-step-mark" aria-hidden="true">${s.ok ? '✓' : '✕'}</span>
            <span class="wm-step-stage" data-no-translate>${esc(s.stage || '')}</span>
            <span class="wm-step-detail">${esc(s.detail || '')}</span>
          </div>
        `).join('')}
      </div>
    `;
  }

  function buildEmployeeMailEditorHtml({ targetUser, account, defaults, canCpanel, canManage }, ctx) {
    const { esc, tr, fmtDateTime } = ctx;
    const row = account || {};
    const sys = defaults || {};
    const imapSec = row.imapSecurity || sys.imapSecurity || 'tls';
    const smtpSec = row.smtpSecurity || sys.smtpSecurity || 'tls';
    const checkedAt = row.lastCheckedAt && fmtDateTime ? fmtDateTime(row.lastCheckedAt) : '';

    return `
      <form class="wm-emp-editor" id="wmAdmEmpForm" novalidate>
        <div class="wm-emp-head">
          <div>
            <b data-no-translate>${esc(targetUser.name || targetUser.pmEmail || targetUser.email || '')}</b>
            ${targetUser.pmEmail || targetUser.email ? `<span class="sub" data-no-translate> · ${esc(targetUser.pmEmail || targetUser.email)}</span>` : ''}
            ${checkedAt ? `<div class="sub">${esc(tr('Последняя проверка'))}: ${esc(checkedAt)}</div>` : ''}
          </div>
          ${statusBadgeHtml(row, esc, tr)}
        </div>
        ${row.lastError ? `<div class="alert-banner alert-warn mt-8">${esc(tr(row.lastError))}</div>` : ''}
        <div class="fgrid mt-12">
          <label class="full">${esc(tr('Почтовый адрес'))} *
            <input type="email" name="email" value="${esc(row.email || targetUser.pmEmail || targetUser.email || '')}" ${canManage ? '' : 'readonly aria-readonly="true" class="ro-input"'} required>
          </label>
          <label class="full">${esc(row.configured ? tr('Пароль почтового ящика (оставьте пустым, чтобы не менять)') : tr('Пароль почтового ящика'))} ${row.configured ? '' : '*'}
            <input type="password" name="password" value="" ${canManage ? '' : 'disabled'} autocomplete="new-password" placeholder="${esc(tr('Пароль от почты на mail.smarttechllc.am'))}">
          </label>
          <label>IMAP ${esc(tr('Сервер'))}
            <input type="text" name="imapHost" value="${esc(row.imapHost || sys.imapHost || 'mail.smarttechllc.am')}" ${canManage ? '' : 'readonly aria-readonly="true"'}>
          </label>
          <div class="wm-port-pair">
            <label>IMAP ${esc(tr('Порт'))}
              <input type="number" name="imapPort" value="${Number(row.imapPort || sys.imapPort || 993)}" ${canManage ? '' : 'readonly aria-readonly="true"'}>
            </label>
            <label>${esc(tr('Защита'))}
              <select name="imapSecurity" ${canManage ? '' : 'disabled'}>
                <option value="tls" ${imapSec === 'tls' ? 'selected' : ''}>TLS (993)</option>
                <option value="starttls" ${imapSec === 'starttls' ? 'selected' : ''}>STARTTLS (143)</option>
              </select>
            </label>
          </div>
          <label>SMTP ${esc(tr('Сервер'))}
            <input type="text" name="smtpHost" value="${esc(row.smtpHost || sys.smtpHost || 'mail.smarttechllc.am')}" ${canManage ? '' : 'readonly aria-readonly="true"'}>
          </label>
          <div class="wm-port-pair">
            <label>SMTP ${esc(tr('Порт'))}
              <input type="number" name="smtpPort" value="${Number(row.smtpPort || sys.smtpPort || 465)}" ${canManage ? '' : 'readonly aria-readonly="true"'}>
            </label>
            <label>${esc(tr('Защита'))}
              <select name="smtpSecurity" ${canManage ? '' : 'disabled'}>
                <option value="tls" ${smtpSec === 'tls' ? 'selected' : ''}>TLS (465)</option>
                <option value="starttls" ${smtpSec === 'starttls' ? 'selected' : ''}>STARTTLS (587)</option>
              </select>
            </label>
          </div>
        </div>
        ${canManage ? `
          <label class="wm-check-row mt-8">
            <input type="checkbox" name="verifyNow" checked>
            <span>${esc(tr('Сразу проверить подключение к IMAP/SMTP'))}</span>
          </label>
          <div class="wm-repair-box mt-12">
            <div class="wm-repair-head">
              <strong>🔧 ${esc(tr('Удалённое исправление и диагностика'))}</strong>
              <span class="sub">${esc(tr('Восстановление соединения сотрудника без его участия'))}</span>
            </div>
            <div class="actions mt-8">
              <button type="button" class="btn sm" id="wmAdmEmpTest" ${row.configured ? '' : 'disabled'}>↻ ${esc(tr('Проверить'))}</button>
              <button type="button" class="btn sm" id="wmAdmEmpAutoFix">🛠 ${esc(tr('Исправить удалённо'))}</button>
              <button type="button" class="btn sm" id="wmAdmEmpSyncDef">${esc(tr('Сбросить на сервер компании'))}</button>
              ${canCpanel ? `<button type="button" class="btn sm" id="wmAdmEmpSyncCp">🔑 ${esc(tr('Синхронизировать пароль с cPanel'))}</button>` : ''}
              ${canCpanel ? `<button type="button" class="btn sm" id="wmAdmEmpCpanel">⚡ ${esc(tr('Создать в cPanel'))}</button>` : ''}
            </div>
            <div id="wmEmpRepairLog" class="mt-8" hidden></div>
          </div>
          <div class="actions mt-12">
            ${row.configured ? `<button type="button" class="btn danger-outline left" id="wmAdmEmpDel">${esc(tr('Отключить'))}</button>` : ''}
            <button type="submit" class="btn primary" id="wmAdmEmpSave">${esc(tr('Сохранить и подключить'))}</button>
          </div>
        ` : `<div class="sub mt-12">${esc(tr('Изменение учётных данных почты этой роли ограничено политикой безопасности.'))}</div>`}
      </form>
    `;
  }

  function wireEmployeeMailEditor(host, targetUser, detailData, ctx, { onUpdated } = {}) {
    const { api, toast, esc, tr } = ctx;
    const uid = Number(targetUser.id);
    const form = host.querySelector('#wmAdmEmpForm');
    if (!form) return;

    const collectFields = () => ({
      email: form.email.value.trim(),
      imapHost: form.imapHost.value.trim(),
      imapPort: Number(form.imapPort.value) || 993,
      imapSecurity: form.imapSecurity?.value || 'tls',
      smtpHost: form.smtpHost.value.trim(),
      smtpPort: Number(form.smtpPort.value) || 465,
      smtpSecurity: form.smtpSecurity?.value || 'tls',
      ...(form.password?.value ? { password: form.password.value } : {}),
    });

    const showRepairResult = (ok, headline, steps = []) => {
      const box = host.querySelector('#wmEmpRepairLog');
      if (!box) return;
      box.hidden = false;
      box.className = `alert-banner mt-8 ${ok ? 'alert-ok' : 'alert-bad'}`;
      box.innerHTML = `<div><b>${esc(headline)}</b></div>${renderRepairStepsHtml(steps, esc, tr)}`;
    };

    const setBusy = busy => {
      form.querySelectorAll('button').forEach(b => { b.disabled = busy; });
      if (!busy && !detailData?.account?.configured) {
        const tBtn = form.querySelector('#wmAdmEmpTest');
        if (tBtn) tBtn.disabled = true;
      }
    };

    form.onsubmit = async ev => {
      ev.preventDefault();
      setBusy(true);
      try {
        const payload = {
          ...collectFields(),
          verifyNow: Boolean(form.verifyNow?.checked),
        };
        const res = await api('PUT', `/api/admin/webmail/users/${uid}`, payload);
        toast(res.verified ? tr('Почта сотрудника настроена и проверена') : tr('Почта сотрудника сохранена (предварительная настройка)'));
        onUpdated?.(res);
      } catch (err) {
        toast(err.message, true);
        showRepairResult(false, err.message || tr('Ошибка подключения'), []);
      } finally {
        setBusy(false);
      }
    };

    const runRepair = async mode => {
      setBusy(true);
      try {
        const res = await api('POST', `/api/admin/webmail/users/${uid}/repair`, {
          mode,
          ...collectFields(),
        });
        if (res.repaired) {
          toast(tr('Подключение сотрудника удалённо восстановлено'));
          showRepairResult(true, tr('Удалённое восстановление выполнено: IMAP и SMTP активны'), res.steps);
          onUpdated?.(res);
        } else {
          const reason = res.reason || tr('Не удалось восстановить соединение автоматически');
          toast(reason, true);
          showRepairResult(false, reason, res.steps);
        }
      } catch (err) {
        toast(err.message, true);
        showRepairResult(false, err.message || tr('Ошибка удалённого исправления'), []);
      } finally {
        setBusy(false);
      }
    };

    form.querySelector('#wmAdmEmpTest')?.addEventListener('click', async () => {
      setBusy(true);
      try {
        const res = await api('POST', `/api/admin/webmail/users/${uid}/test`, {});
        toast(tr('Почта сотрудника проверена: IMAP и SMTP работают'));
        showRepairResult(true, tr('Почта сотрудника проверена: IMAP и SMTP работают'), []);
        onUpdated?.(res);
      } catch (err) {
        toast(err.message, true);
        showRepairResult(false, err.message || tr('Ошибка проверки соединения'), []);
      } finally {
        setBusy(false);
      }
    });

    form.querySelector('#wmAdmEmpAutoFix')?.addEventListener('click', () => runRepair('auto'));
    form.querySelector('#wmAdmEmpSyncDef')?.addEventListener('click', () => runRepair('sync_defaults'));
    form.querySelector('#wmAdmEmpSyncCp')?.addEventListener('click', () => runRepair('cpanel_sync_password'));

    form.querySelector('#wmAdmEmpDel')?.addEventListener('click', async () => {
      if (!window.confirm(tr('Отключить почту этого сотрудника?'))) return;
      setBusy(true);
      try {
        await api('DELETE', `/api/admin/webmail/users/${uid}`);
        toast(tr('Почта сотрудника отключена'));
        onUpdated?.({ disconnected: true });
      } catch (err) {
        toast(err.message, true);
      } finally {
        setBusy(false);
      }
    });

    form.querySelector('#wmAdmEmpCpanel')?.addEventListener('click', async () => {
      setBusy(true);
      try {
        const res = await api('POST', `/api/admin/webmail/users/${uid}/provision`, {
          email: form.email.value.trim(),
          ...(form.password?.value ? { password: form.password.value } : {}),
        });
        toast(tr('Почтовый ящик автоматически создан в cPanel и подключён'));
        onUpdated?.(res);
      } catch (err) {
        toast(err.message, true);
      } finally {
        setBusy(false);
      }
    });
  }

  async function renderEmployeeCardMailTab(host, targetUser, ctx) {
    if (!host || !targetUser) return;
    const { api, esc, tr, isAdmin, canActorManageSecurity } = ctx;
    if (!isAdmin?.()) {
      return mountPersonalSettingsCard(host, ctx);
    }
    host.innerHTML = `<div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`;
    try {
      const data = await api('GET', `/api/admin/webmail/users/${Number(targetUser.id)}`);
      const canManage = !canActorManageSecurity || canActorManageSecurity({ id: Number(targetUser.id), access: data.user?.access || targetUser.access });
      host.innerHTML = buildEmployeeMailEditorHtml({
        targetUser: data.user || targetUser,
        account: data.account,
        defaults: data.defaults,
        canCpanel: Boolean(data.canCpanel),
        canManage,
      }, ctx);
      wireEmployeeMailEditor(host, data.user || targetUser, data, ctx, {
        onUpdated: async () => {
          await renderEmployeeCardMailTab(host, targetUser, ctx);
          ctx.onUpdated?.();
        },
      });
    } catch (err) {
      host.innerHTML = `<div class="alert-banner alert-bad">${esc(err.message)}</div>`;
    }
  }

  function openAdminEmployeeMailModal(targetUser, ctx, { onSaved } = {}) {
    const { api, esc, tr, canActorManageSecurity } = ctx;
    const dlg = document.createElement('dialog');
    dlg.className = 'wm-dlg wm-admin-emp-dlg';
    dlg.innerHTML = `<div class="wm-modal-form"><div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></div>`;
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    window.SmartTechDialog?.ensureCloseButton(dlg);
    dlg.showModal();

    api('GET', `/api/admin/webmail/users/${Number(targetUser.id)}`).then(data => {
      if (!dlg.isConnected) return;
      const canManage = !canActorManageSecurity || canActorManageSecurity({ id: Number(targetUser.id), access: data.user?.access || targetUser.access });
      dlg.innerHTML = `
        <div class="wm-modal-form">
          <h2>✉ ${esc(tr('Корпоративная почта сотрудника'))}</h2>
          <div id="wmAdmModalMount"></div>
        </div>
      `;
      const mount = dlg.querySelector('#wmAdmModalMount');
      mount.innerHTML = buildEmployeeMailEditorHtml({
        targetUser: data.user || targetUser,
        account: data.account,
        defaults: data.defaults,
        canCpanel: Boolean(data.canCpanel),
        canManage,
      }, ctx);
      wireEmployeeMailEditor(mount, data.user || targetUser, data, ctx, {
        onUpdated: res => {
          if (res?.repaired === false) return;
          if (dlg.open) dlg.close();
          onSaved?.();
        },
      });
    }).catch(err => {
      dlg.innerHTML = `<div class="wm-modal-form"><div class="empty">${esc(err.message)}</div></div>`;
    });
  }

  async function renderAdminDirectoryPage(host, ctx) {
    if (!host) return;
    const { api, toast, esc, tr, fmtDateTime, isCurrent, canActorManageSecurity, go } = ctx;
    if (!ctx.isAdmin?.()) {
      host.innerHTML = `<section class="panel empty">${esc(tr('Недостаточно прав доступа'))}</section>`;
      return;
    }

    const dirFilter = { q: '', status: 'all', lastReport: null };

    const paint = data => {
      if (typeof isCurrent === 'function' && !isCurrent()) return;
      const sys = data.settings || {};
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      const activeCnt = accounts.filter(a => a.configured && ['connected', 'admin_preconfigured'].includes(a.status)).length;
      const issueCnt = accounts.filter(a => a.configured && !['connected', 'admin_preconfigured', 'revoked'].includes(a.status)).length;
      const unconfCnt = accounts.filter(a => !a.configured || a.status === 'revoked').length;

      const filtered = accounts.filter(a => {
        const isAct = a.configured && ['connected', 'admin_preconfigured'].includes(a.status);
        const isIss = a.configured && !['connected', 'admin_preconfigured', 'revoked'].includes(a.status);
        if (dirFilter.status === 'active' && !isAct) return false;
        if (dirFilter.status === 'issue' && !isIss) return false;
        if (dirFilter.status === 'unconfigured' && (isAct || isIss)) return false;
        if (dirFilter.q) {
          const hay = `${a.name || ''} ${a.pmEmail || ''} ${a.email || ''} ${a.lastError || ''}`.toLowerCase();
          if (!hay.includes(dirFilter.q.toLowerCase())) return false;
        }
        return true;
      });

      host.innerHTML = `
        <div class="wm-adm-dir-shell" id="wmAdminDirectoryPage">
          <section class="panel wm-adm-dir-kpi-bar">
            <div class="wm-adm-dir-summary">
              <div>
                <h2>✉ ${esc(tr('Управление корпоративной почтой сотрудников'))}</h2>
                <p class="sub">${esc(tr('Назначайте логины и пароли, отслеживайте активность подключения и удалённо исправляйте ошибки.'))} · <code data-no-translate>${esc(sys.imapHost || 'mail.smarttechllc.am')}:${Number(sys.imapPort || 993)} / ${esc(sys.smtpHost || 'mail.smarttechllc.am')}:${Number(sys.smtpPort || 465)}</code></p>
              </div>
              <div class="wm-adm-kpi-pills">
                <button type="button" class="wm-kpi-pill ${dirFilter.status === 'all' ? 'is-selected' : ''}" data-wm-kfilter="all"><span>${esc(tr('Всего'))}</span><b>${accounts.length}</b></button>
                <button type="button" class="wm-kpi-pill tone-ok ${dirFilter.status === 'active' ? 'is-selected' : ''}" data-wm-kfilter="active"><span>${esc(tr('Активны'))}</span><b>${activeCnt}</b></button>
                <button type="button" class="wm-kpi-pill tone-bad ${dirFilter.status === 'issue' ? 'is-selected' : ''}" data-wm-kfilter="issue"><span>${esc(tr('С ошибкой'))}</span><b>${issueCnt}</b></button>
                <button type="button" class="wm-kpi-pill tone-mute ${dirFilter.status === 'unconfigured' ? 'is-selected' : ''}" data-wm-kfilter="unconfigured"><span>${esc(tr('Не настроены'))}</span><b>${unconfCnt}</b></button>
              </div>
            </div>

            <div class="wm-adm-dir-toolbar mt-12">
              <input type="search" id="wmDirSearch" value="${esc(dirFilter.q)}" placeholder="${esc(tr('Поиск по сотруднику, email или ошибке…'))}" aria-label="${esc(tr('Поиск'))}">
              <select id="wmDirStatusSel" aria-label="${esc(tr('Фильтр статуса'))}">
                <option value="all" ${dirFilter.status === 'all' ? 'selected' : ''}>${esc(tr('Все сотрудники'))}</option>
                <option value="active" ${dirFilter.status === 'active' ? 'selected' : ''}>${esc(tr('Активные ящики'))}</option>
                <option value="issue" ${dirFilter.status === 'issue' ? 'selected' : ''}>${esc(tr('Требуют исправления'))}</option>
                <option value="unconfigured" ${dirFilter.status === 'unconfigured' ? 'selected' : ''}>${esc(tr('Не настроены'))}</option>
              </select>
              <div class="hdr-actions">
                <button type="button" class="btn sm" id="wmDirTestAll" ${accounts.some(a => a.configured) ? '' : 'disabled'}>↻ ${esc(tr('Проверить все'))}</button>
                <button type="button" class="btn sm" id="wmDirFixIssues" ${issueCnt > 0 ? '' : 'disabled'}>🛠 ${esc(tr('Исправить проблемные'))}</button>
              </div>
            </div>
          </section>

          ${dirFilter.lastReport ? `
            <section class="panel alert-banner ${dirFilter.lastReport.ok ? 'alert-ok' : 'alert-bad'} mt-12" id="wmDirReportBox">
              <div class="wm-report-head">
                <strong>${esc(dirFilter.lastReport.title)}</strong>
                <button type="button" class="btn sm" id="wmDirCloseReport">×</button>
              </div>
              ${renderRepairStepsHtml(dirFilter.lastReport.steps, esc, tr)}
            </section>
          ` : ''}

          <section class="panel mt-12">
            <div class="table-wrap">
              <table class="wm-adm-dir-table">
                <thead>
                  <tr>
                    <th>${esc(tr('Сотрудник'))}</th>
                    <th>${esc(tr('Статус'))}</th>
                    <th>${esc(tr('Логин / Email почты'))}</th>
                    <th>${esc(tr('Новый пароль'))}</th>
                    <th>${esc(tr('Действия и ремонт'))}</th>
                  </tr>
                </thead>
                <tbody>
                  ${filtered.length ? filtered.map(a => {
                    const editable = !canActorManageSecurity || canActorManageSecurity({ id: a.userId, access: a.access });
                    const rowEmail = a.email || a.pmEmail || '';
                    return `
                      <tr data-wm-row="${Number(a.userId)}">
                        <td>
                          <button type="button" class="link-btn wm-emp-link" data-wm-card="${Number(a.userId)}" data-no-translate>${esc(a.name || a.pmEmail)}</button>
                          <div class="sub" data-no-translate>${esc(a.pmEmail)}${a.lastCheckedAt && fmtDateTime ? ` · ${esc(fmtDateTime(a.lastCheckedAt))}` : ''}</div>
                        </td>
                        <td>
                          ${statusBadgeHtml(a, esc, tr)}
                          ${a.lastError ? `<div class="wm-status-err mt-4">${esc(tr(a.lastError))}</div>` : ''}
                        </td>
                        <td>
                          <input type="email" class="wm-tbl-input" data-wm-email="${Number(a.userId)}" value="${esc(rowEmail)}" ${editable ? '' : 'readonly aria-readonly="true"'} aria-label="Email ${esc(a.name || a.pmEmail)}">
                        </td>
                        <td>
                          <input type="password" class="wm-tbl-input" data-wm-pass="${Number(a.userId)}" value="" placeholder="${esc(a.configured ? tr('•••••••• (сохранён)') : tr('Пароль от почты'))}" ${editable ? '' : 'disabled'} autocomplete="new-password" aria-label="${esc(tr('Пароль'))} ${esc(a.name || a.pmEmail)}">
                        </td>
                        <td>
                          <div class="wm-row-actions">
                            ${editable ? `
                              <button type="button" class="btn sm primary" data-wm-row-save="${Number(a.userId)}">${esc(tr('Сохранить'))}</button>
                              <button type="button" class="btn sm" data-wm-row-test="${Number(a.userId)}" ${a.configured ? '' : 'disabled'}>↻ ${esc(tr('Проверить'))}</button>
                              <button type="button" class="btn sm" data-wm-row-repair="${Number(a.userId)}" title="${esc(tr('Удалённое автоисправление портов, TLS и настроек сервера'))}">🛠 ${esc(tr('Исправить'))}</button>
                              <button type="button" class="btn sm" data-wm-row-adv="${Number(a.userId)}" title="${esc(tr('Расширенные параметры IMAP/SMTP и cPanel'))}" aria-label="${esc(tr('Настройки'))}">⚙</button>
                            ` : `<span class="sub">${esc(tr('Только просмотр'))}</span>`}
                          </div>
                        </td>
                      </tr>
                    `;
                  }).join('') : `<tr><td colspan="5" class="empty">${esc(tr('По заданному фильтру сотрудники не найдены'))}</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      `;

      host.querySelectorAll('[data-wm-kfilter]').forEach(b => {
        b.onclick = () => {
          dirFilter.status = b.dataset.wmKfilter;
          paint(data);
        };
      });
      host.querySelector('#wmDirSearch')?.addEventListener('input', ev => {
        dirFilter.q = ev.target.value;
        paint(data);
        const inp = host.querySelector('#wmDirSearch');
        if (inp) { inp.focus(); inp.setSelectionRange(dirFilter.q.length, dirFilter.q.length); }
      });
      host.querySelector('#wmDirStatusSel')?.addEventListener('change', ev => {
        dirFilter.status = ev.target.value;
        paint(data);
      });
      host.querySelector('#wmDirCloseReport')?.addEventListener('click', () => {
        dirFilter.lastReport = null;
        paint(data);
      });

      host.querySelectorAll('[data-wm-card]').forEach(btn => {
        btn.onclick = () => go?.(`users/${Number(btn.dataset.wmCard)}/mail`);
      });

      const reload = async () => {
        const fresh = await api('GET', '/api/admin/webmail/settings');
        paint(fresh);
      };

      host.querySelectorAll('[data-wm-row-save]').forEach(btn => {
        btn.onclick = async () => {
          const uid = Number(btn.dataset.wmRowSave);
          const emailEl = host.querySelector(`[data-wm-email="${uid}"]`);
          const passEl = host.querySelector(`[data-wm-pass="${uid}"]`);
          const a = accounts.find(x => Number(x.userId) === uid) || {};
          btn.disabled = true;
          try {
            const payload = {
              email: String(emailEl?.value || '').trim(),
              imapHost: a.imapHost || sys.imapHost || 'mail.smarttechllc.am',
              imapPort: Number(a.imapPort || sys.imapPort || 993),
              imapSecurity: a.imapSecurity || sys.imapSecurity || 'tls',
              smtpHost: a.smtpHost || sys.smtpHost || 'mail.smarttechllc.am',
              smtpPort: Number(a.smtpPort || sys.smtpPort || 465),
              smtpSecurity: a.smtpSecurity || sys.smtpSecurity || 'tls',
              verifyNow: Boolean(passEl?.value || a.configured),
            };
            if (passEl?.value) payload.password = passEl.value;
            const res = await api('PUT', `/api/admin/webmail/users/${uid}`, payload);
            toast(res.verified ? tr('Почта сотрудника настроена и проверена') : tr('Почта сотрудника сохранена (предварительная настройка)'));
            dirFilter.lastReport = {
              ok: true,
              title: `${a.name || a.pmEmail}: ${res.verified ? tr('Почта подключена и активна') : tr('Учётные данные сохранены')}`,
              steps: [],
            };
            await reload();
          } catch (err) {
            toast(err.message, true);
            dirFilter.lastReport = { ok: false, title: `${a.name || a.pmEmail}: ${err.message}`, steps: [] };
            await reload().catch(() => {});
          } finally {
            btn.disabled = false;
          }
        };
      });

      host.querySelectorAll('[data-wm-row-test]').forEach(btn => {
        btn.onclick = async () => {
          const uid = Number(btn.dataset.wmRowTest);
          const a = accounts.find(x => Number(x.userId) === uid) || {};
          btn.disabled = true;
          try {
            await api('POST', `/api/admin/webmail/users/${uid}/test`, {});
            toast(tr('Почта сотрудника проверена: IMAP и SMTP работают'));
            dirFilter.lastReport = { ok: true, title: `${a.name || a.pmEmail}: ${tr('IMAP и SMTP активны')}`, steps: [] };
            await reload();
          } catch (err) {
            toast(err.message, true);
            dirFilter.lastReport = { ok: false, title: `${a.name || a.pmEmail}: ${err.message}`, steps: [] };
            await reload().catch(() => {});
          } finally {
            btn.disabled = false;
          }
        };
      });

      host.querySelectorAll('[data-wm-row-repair]').forEach(btn => {
        btn.onclick = async () => {
          const uid = Number(btn.dataset.wmRowRepair);
          const a = accounts.find(x => Number(x.userId) === uid) || {};
          const emailEl = host.querySelector(`[data-wm-email="${uid}"]`);
          const passEl = host.querySelector(`[data-wm-pass="${uid}"]`);
          btn.disabled = true;
          try {
            const res = await api('POST', `/api/admin/webmail/users/${uid}/repair`, {
              mode: 'auto',
              ...(emailEl?.value ? { email: emailEl.value.trim() } : {}),
              ...(passEl?.value ? { password: passEl.value } : {}),
            });
            dirFilter.lastReport = {
              ok: Boolean(res.repaired),
              title: `${a.name || a.pmEmail}: ${res.repaired ? tr('Удалённое восстановление выполнено: IMAP и SMTP активны') : (res.reason || tr('Не удалось восстановить соединение автоматически'))}`,
              steps: res.steps || [],
            };
            toast(res.repaired ? tr('Подключение сотрудника удалённо восстановлено') : (res.reason || tr('Не удалось восстановить соединение автоматически')), !res.repaired);
            await reload();
          } catch (err) {
            toast(err.message, true);
            dirFilter.lastReport = { ok: false, title: `${a.name || a.pmEmail}: ${err.message}`, steps: [] };
            await reload().catch(() => {});
          } finally {
            btn.disabled = false;
          }
        };
      });

      host.querySelectorAll('[data-wm-row-adv]').forEach(btn => {
        btn.onclick = () => {
          const uid = Number(btn.dataset.wmRowAdv);
          const row = accounts.find(x => Number(x.userId) === uid);
          if (!row) return;
          openAdminEmployeeMailModal({ id: row.userId, name: row.name, pmEmail: row.pmEmail, email: row.email, access: row.access }, ctx, {
            onSaved: () => reload(),
          });
        };
      });

      host.querySelector('#wmDirTestAll')?.addEventListener('click', async () => {
        const targets = accounts.filter(a => a.configured && (!canActorManageSecurity || canActorManageSecurity({ id: a.userId, access: a.access })));
        if (!targets.length) return;
        const btn = host.querySelector('#wmDirTestAll');
        btn.disabled = true;
        const steps = [];
        let okN = 0;
        for (const a of targets) {
          try {
            await api('POST', `/api/admin/webmail/users/${Number(a.userId)}/test`, {});
            okN++;
            steps.push({ stage: a.name || a.pmEmail, ok: true, detail: tr('IMAP и SMTP активны') });
          } catch (err) {
            steps.push({ stage: a.name || a.pmEmail, ok: false, detail: err.message });
          }
        }
        dirFilter.lastReport = {
          ok: okN === targets.length,
          title: `${tr('Массовая проверка')}: ${okN} / ${targets.length}`,
          steps,
        };
        toast(dirFilter.lastReport.title, okN < targets.length);
        await reload().catch(() => { btn.disabled = false; });
      });

      host.querySelector('#wmDirFixIssues')?.addEventListener('click', async () => {
        const targets = accounts.filter(a => a.configured && !['connected', 'admin_preconfigured', 'revoked'].includes(a.status) && (!canActorManageSecurity || canActorManageSecurity({ id: a.userId, access: a.access })));
        if (!targets.length) return;
        const btn = host.querySelector('#wmDirFixIssues');
        btn.disabled = true;
        const steps = [];
        let fixedN = 0;
        for (const a of targets) {
          try {
            const res = await api('POST', `/api/admin/webmail/users/${Number(a.userId)}/repair`, { mode: 'auto' });
            if (res.repaired) fixedN++;
            steps.push({
              stage: a.name || a.pmEmail,
              ok: Boolean(res.repaired),
              detail: res.repaired ? tr('Восстановлено автоматически') : (res.reason || tr('Требуется новый пароль')),
            });
          } catch (err) {
            steps.push({ stage: a.name || a.pmEmail, ok: false, detail: err.message });
          }
        }
        dirFilter.lastReport = {
          ok: fixedN === targets.length,
          title: `${tr('Удалённое автоисправление')}: ${fixedN} / ${targets.length}`,
          steps,
        };
        toast(dirFilter.lastReport.title, fixedN < targets.length);
        await reload().catch(() => { btn.disabled = false; });
      });
    };

    host.innerHTML = `<section class="panel"><div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></section>`;
    try {
      const data = await api('GET', '/api/admin/webmail/settings');
      paint(data);
    } catch (err) {
      host.innerHTML = `<section class="panel"><div class="empty">${esc(err.message)}</div></section>`;
    }
  }

  async function mountAdminPanel(host, ctx) {
    if (!host) return;
    const { api, toast, esc, tr, isSuperAdmin, isCurrent, canActorManageSecurity } = ctx;
    if (!ctx.isAdmin?.()) return;
    host.innerHTML = `<section class="panel"><div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></section>`;
    try {
      const data = await api('GET', '/api/admin/webmail/settings');
      if (typeof isCurrent === 'function' && !isCurrent()) return;
      const sys = data.settings || {};
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      const superMode = Boolean(isSuperAdmin?.());

      host.innerHTML = `
        <section class="panel" id="webmailAdminPanel">
          <div class="sec-panel-head">
            <div>
              <h2>✉ ${esc(tr('Корпоративная почта (Webmail IMAP/SMTP TLS)'))}</h2>
              <p class="sub">${esc(tr('Централизованный сервер почты, автоматическое подключение сотрудников и управление ящиками.'))}</p>
            </div>
            <div class="hdr-actions">
              <button type="button" class="btn sm" id="wmAdmOpenUsersDir">✉ ${esc(tr('Почта сотрудников'))}</button>
              ${sys.enabled ? `<span class="badge b-ok">${esc(tr('Включена'))}</span>` : `<span class="badge b-mute">${esc(tr('Выключена'))}</span>`}
            </div>
          </div>

          ${superMode ? `
            <form id="wmAdminSysForm" class="wm-admin-form mt-12" novalidate>
              <div class="fgrid">
                <label class="wm-check-row full">
                  <input type="checkbox" name="enabled" ${sys.enabled ? 'checked' : ''}>
                  <span>${esc(tr('Включить встроенный модуль корпоративной почты'))}</span>
                </label>
                <label>IMAP ${esc(tr('Сервер'))}
                  <input type="text" name="imapHost" value="${esc(sys.imapHost || 'mail.smarttechllc.am')}">
                </label>
                <div class="wm-port-pair">
                  <label>IMAP ${esc(tr('Порт'))}
                    <input type="number" name="imapPort" value="${Number(sys.imapPort || 993)}">
                  </label>
                  <label>${esc(tr('Защита'))}
                    <select name="imapSecurity">
                      <option value="tls" ${sys.imapSecurity === 'tls' ? 'selected' : ''}>TLS (993)</option>
                      <option value="starttls" ${sys.imapSecurity === 'starttls' ? 'selected' : ''}>STARTTLS (143)</option>
                    </select>
                  </label>
                </div>
                <label>SMTP ${esc(tr('Сервер'))}
                  <input type="text" name="smtpHost" value="${esc(sys.smtpHost || 'mail.smarttechllc.am')}">
                </label>
                <div class="wm-port-pair">
                  <label>SMTP ${esc(tr('Порт'))}
                    <input type="number" name="smtpPort" value="${Number(sys.smtpPort || 465)}">
                  </label>
                  <label>${esc(tr('Защита'))}
                    <select name="smtpSecurity">
                      <option value="tls" ${sys.smtpSecurity === 'tls' ? 'selected' : ''}>TLS (465)</option>
                      <option value="starttls" ${sys.smtpSecurity === 'starttls' ? 'selected' : ''}>STARTTLS (587)</option>
                    </select>
                  </label>
                </div>
                <label>${esc(tr('Режим подключения сотрудников'))}
                  <select name="autoMode">
                    <option value="auto_only" ${sys.autoMode === 'auto_only' ? 'selected' : ''}>${esc(tr('Только автоматически (настройка админом)'))}</option>
                    <option value="auto_and_manual" ${sys.autoMode === 'auto_and_manual' ? 'selected' : ''}>${esc(tr('Автоматически и вручную'))}</option>
                    <option value="manual_only" ${sys.autoMode === 'manual_only' ? 'selected' : ''}>${esc(tr('Только вручную сотрудником'))}</option>
                  </select>
                </label>
                <label>${esc(tr('Разрешённые хосты (через запятую)'))}
                  <input type="text" name="allowedHosts" value="${esc((sys.allowedHosts || []).join(', '))}" placeholder="mail.smarttechllc.am">
                </label>
                <label class="wm-check-row">
                  <input type="checkbox" name="allowCustomHost" ${sys.allowCustomHost ? 'checked' : ''}>
                  <span>${esc(tr('Разрешить сотрудникам указывать другой сервер'))}</span>
                </label>
                <label class="wm-check-row">
                  <input type="checkbox" name="allowCustomEmail" ${sys.allowCustomEmail ? 'checked' : ''}>
                  <span>${esc(tr('Разрешить email отличный от логина SmartTech PM'))}</span>
                </label>
                <label>cPanel URL (${esc(tr('опционально для автосоздания'))})
                  <input type="url" name="cpanelUrl" value="${esc(sys.cpanelUrl || '')}" placeholder="https://server.smarttechllc.am:2083">
                </label>
                <label>cPanel User
                  <input type="text" name="cpanelUser" value="${esc(sys.cpanelUser || '')}" placeholder="cpuser">
                </label>
                <label class="full">cPanel API Token ${sys.cpanelTokenConfigured ? `<span class="badge b-ok">${esc(tr('Сохранён (зашифрован)'))}</span>` : ''}
                  <input type="password" name="cpanelToken" value="" placeholder="${esc(sys.cpanelTokenConfigured ? tr('Оставьте пустым, чтобы сохранить текущий токен') : tr('Вставьте API Token из cPanel'))}" autocomplete="new-password">
                </label>
              </div>
              <div class="actions mt-8">
                <button type="submit" class="btn sm primary" id="wmAdminSaveSys">${esc(tr('Сохранить настройки почты'))}</button>
              </div>
            </form>
          ` : `
            <div class="ro-grid mt-12">
              <div><span>IMAP</span><code>${esc(sys.imapHost || '')}:${Number(sys.imapPort || 993)}</code></div>
              <div><span>SMTP</span><code>${esc(sys.smtpHost || '')}:${Number(sys.smtpPort || 465)}</code></div>
              <div><span>${esc(tr('Режим подключения'))}</span><span>${esc(sys.autoMode || '')}</span></div>
            </div>
          `}

          <details class="sec-expand mt-12" id="wmAdminUsersWrap">
            <summary>${esc(tr('Почтовые ящики сотрудников'))} (${accounts.filter(a => a.configured).length} / ${accounts.length})</summary>
            <div class="table-wrap mt-8">
              <table>
                <tr>
                  <th>${esc(tr('Сотрудник'))}</th>
                  <th>Email</th>
                  <th>${esc(tr('Статус'))}</th>
                  <th>${esc(tr('Режим'))}</th>
                  <th></th>
                </tr>
                ${accounts.map(a => `
                  <tr>
                    <td><b data-no-translate>${esc(a.name || a.pmEmail)}</b><div class="sub" data-no-translate>${esc(a.pmEmail)}</div></td>
                    <td data-no-translate>${esc(a.email || a.pmEmail || '—')}</td>
                    <td>${statusBadgeHtml(a, esc, tr)}${a.lastError ? `<div class="sub">${esc(tr(a.lastError))}</div>` : ''}</td>
                    <td>${esc(a.authMode || '—')}</td>
                    <td class="hdr-actions">
                      ${(!canActorManageSecurity || canActorManageSecurity({ id: a.userId, access: a.access }))
                        ? `<button type="button" class="btn sm" data-wm-adm-edit="${Number(a.userId)}">${esc(tr('Настроить'))}</button>
                           <button type="button" class="btn sm" data-wm-adm-test="${Number(a.userId)}" ${a.configured ? '' : 'disabled'}>${esc(tr('Проверить'))}</button>`
                        : ''}
                    </td>
                  </tr>
                `).join('')}
              </table>
            </div>
          </details>
        </section>
      `;

      host.querySelector('#wmAdmOpenUsersDir')?.addEventListener('click', () => ctx.go?.('users/mail'));
      const sysForm = host.querySelector('#wmAdminSysForm');
      if (sysForm) {
        sysForm.onsubmit = async ev => {
          ev.preventDefault();
          const btn = host.querySelector('#wmAdminSaveSys');
          btn.disabled = true;
          try {
            const payload = {
              enabled: Boolean(sysForm.enabled.checked),
              imapHost: sysForm.imapHost.value.trim(),
              imapPort: Number(sysForm.imapPort.value) || 993,
              imapSecurity: sysForm.imapSecurity.value,
              smtpHost: sysForm.smtpHost.value.trim(),
              smtpPort: Number(sysForm.smtpPort.value) || 465,
              smtpSecurity: sysForm.smtpSecurity.value,
              autoMode: sysForm.autoMode.value,
              allowedHosts: sysForm.allowedHosts.value.trim(),
              allowCustomHost: Boolean(sysForm.allowCustomHost.checked),
              allowCustomEmail: Boolean(sysForm.allowCustomEmail.checked),
              cpanelUrl: sysForm.cpanelUrl.value.trim(),
              cpanelUser: sysForm.cpanelUser.value.trim(),
            };
            if (sysForm.cpanelToken.value) payload.cpanelToken = sysForm.cpanelToken.value;
            await api('PUT', '/api/admin/webmail/settings', payload);
            toast(tr('Настройки корпоративной почты сохранены'));
            mountAdminPanel(host, ctx);
          } catch (err) {
            toast(err.message, true);
          } finally {
            btn.disabled = false;
          }
        };
      }

      host.querySelectorAll('[data-wm-adm-edit]').forEach(btn => {
        btn.onclick = () => {
          const row = accounts.find(x => Number(x.userId) === Number(btn.dataset.wmAdmEdit));
          if (!row) return;
          openAdminEmployeeMailModal({ id: row.userId, name: row.name, email: row.pmEmail, access: row.access }, ctx, {
            onSaved: () => mountAdminPanel(host, ctx),
          });
        };
      });

      host.querySelectorAll('[data-wm-adm-test]').forEach(btn => {
        btn.onclick = async () => {
          const uid = Number(btn.dataset.wmAdmTest);
          btn.disabled = true;
          try {
            await api('POST', `/api/admin/webmail/users/${uid}/test`, {});
            toast(tr('Почта сотрудника проверена: IMAP и SMTP работают'));
            mountAdminPanel(host, ctx);
          } catch (err) {
            toast(err.message, true);
          } finally {
            btn.disabled = false;
          }
        };
      });
    } catch (err) {
      host.innerHTML = `<section class="panel"><div class="empty">${esc(err.message)}</div></section>`;
    }
  }

  window.SmartTechWebmail = Object.freeze({
    render,
    clearState,
    getUnreadCount,
    mountPersonalSettingsCard,
    mountAdminPanel,
    openAdminEmployeeMailModal,
    renderEmployeeCardMailTab,
    renderAdminDirectoryPage,
  });
})();
