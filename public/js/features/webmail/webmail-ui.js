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

  function renderConnectWizardHtml(statusResp, ctx, { errorBanner = '' } = {}) {
    const { esc, tr } = ctx;
    const def = statusResp?.defaults || {};
    const acct = statusResp?.account || {};
    const autoMode = statusResp?.autoMode || 'auto_and_manual';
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

    const showAutoOnlyNotice = autoMode === 'auto_only' && !ctx.isAdmin?.();
    const banner = errorBanner || acct.lastError || '';

    return `
      <section class="panel wm-connect-card">
        <div class="wm-connect-head">
          <div>
            <h2>✉ ${esc(tr('Подключение корпоративной почты'))}</h2>
            <p class="sub">${esc(tr('Работа с корпоративными письмами через защищённый TLS-клиент прямо внутри SmartTech PM.'))}</p>
          </div>
          ${statusBadgeHtml(acct, esc, tr)}
        </div>

        ${banner ? `<div class="alert-banner alert-warn mt-12">${esc(tr(banner))}</div>` : ''}

        ${showAutoOnlyNotice ? `
          <div class="alert-banner mt-12">
            ${esc(tr('Администратор настроил автоматический режим выдачи почтовых ящиков. Обратитесь к администратору для активации вашего ящика или дождитесь завершения настройки.'))}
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
      viewEl.innerHTML = renderConnectWizardHtml(statusResp, ctx, { errorBanner: state.lastAuthError });
      wireConnectForm(viewEl, statusResp, ctx, {
        onConnected: () => render(arg, ctx),
      });
      return;
    }

    const renderShellHeader = () => {
      setHeader(tr('Корпоративная почта'), `
        <div class="hdr-actions">
          <button type="button" class="btn sm" id="wmBtnRefresh" title="${esc(tr('Обновить письма'))}">↻ ${esc(tr('Обновить'))}</button>
          <button type="button" class="btn sm" id="wmBtnAcctConfig" title="${esc(tr('Параметры подключения'))}">⚙ ${esc(tr('Подключение'))}</button>
          <button type="button" class="btn sm primary" id="wmBtnCompose">+ ${esc(tr('Написать письмо'))}</button>
        </div>
      `);
      document.getElementById('wmBtnRefresh')?.addEventListener('click', () => loadMailboxData(true));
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
        state.folders = Array.isArray(fResp?.folders) ? fResp.folders : [];
        const inbox = state.folders.find(f => String(f.path || f.name || '').toLowerCase() === 'inbox');
        state.unreadInboxCount = Number(inbox?.unseen || 0);
        const rawList = Array.isArray(mResp?.messages) ? mResp.messages : (Array.isArray(mResp?.items) ? mResp.items : []);
        state.messages = rawList;
        state.total = Number(mResp?.total || 0);
        drawWorkspace();
      } catch (err) {
        if (!isCurrent()) return;
        if (err.status === 401) {
          state.lastAuthError = err.message;
          render(arg, ctx);
          return;
        }
        toast(err.message, true);
        viewEl.innerHTML = `
          <section class="panel wm-connect-card">
            <h3>${esc(tr('Не удалось загрузить почтовый ящик'))}</h3>
            <div class="alert-banner alert-bad mt-8">${esc(err.message)}</div>
            <div class="actions mt-12">
              <button type="button" class="btn" id="wmErrRetry">↻ ${esc(tr('Повторить'))}</button>
              <button type="button" class="btn primary" id="wmErrSettings">⚙ ${esc(tr('Проверить подключение'))}</button>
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
            <button type="button" class="btn sm" id="wmSetConfigMail">${esc(tr(acct.configured ? 'Настройки / сменить пароль' : 'Подключить почту'))}</button>
            ${acct.configured ? `<button type="button" class="btn sm" id="wmSetTestMail">${esc(tr('Проверить'))}</button>` : ''}
          </div>
        </section>
      `;
      host.querySelector('#wmSetOpenMail').onclick = () => go('mail');
      host.querySelector('#wmSetConfigMail').onclick = () => {
        openAccountSettingsModal(statusResp, ctx, { onChanged: () => mountPersonalSettingsCard(host, ctx) });
      };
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

  function openAdminEmployeeMailModal(targetUser, ctx, { onSaved } = {}) {
    const { api, toast, esc, tr, isSuperAdmin } = ctx;
    const dlg = document.createElement('dialog');
    dlg.className = 'wm-dlg wm-admin-emp-dlg';
    dlg.innerHTML = `<div class="wm-modal-form"><div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></div>`;
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    window.SmartTechDialog?.ensureCloseButton(dlg);
    dlg.showModal();

    api('GET', '/api/admin/webmail/settings').then(data => {
      if (!dlg.isConnected) return;
      const sys = data.settings || {};
      const row = (data.accounts || []).find(a => Number(a.userId) === Number(targetUser.id)) || {};
      const canCpanel = Boolean(isSuperAdmin?.() && sys.cpanelUrl && sys.cpanelUser && sys.cpanelTokenConfigured);
      dlg.innerHTML = `
        <form class="wm-modal-form" id="wmAdmEmpForm" novalidate>
          <h2>✉ ${esc(tr('Корпоративная почта сотрудника'))}</h2>
          <div class="sub mb-8"><b data-no-translate>${esc(targetUser.name || targetUser.email)}</b> · ${statusBadgeHtml(row, esc, tr)}</div>
          <div class="fgrid">
            <label class="full">${esc(tr('Почтовый адрес'))} *
              <input type="email" name="email" value="${esc(row.email || targetUser.email || '')}" required>
            </label>
            <label class="full">${esc(row.configured ? tr('Пароль почтового ящика (оставьте пустым, чтобы не менять)') : tr('Пароль почтового ящика'))} ${row.configured ? '' : '*'}
              <input type="password" name="password" value="" autocomplete="new-password" placeholder="${esc(tr('Пароль от почты на mail.smarttechllc.am'))}">
            </label>
            <label>IMAP ${esc(tr('Сервер'))}
              <input type="text" name="imapHost" value="${esc(row.imapHost || sys.imapHost || 'mail.smarttechllc.am')}">
            </label>
            <label>IMAP ${esc(tr('Порт'))}
              <input type="number" name="imapPort" value="${Number(row.imapPort || sys.imapPort || 993)}">
            </label>
            <label>SMTP ${esc(tr('Сервер'))}
              <input type="text" name="smtpHost" value="${esc(row.smtpHost || sys.smtpHost || 'mail.smarttechllc.am')}">
            </label>
            <label>SMTP ${esc(tr('Порт'))}
              <input type="number" name="smtpPort" value="${Number(row.smtpPort || sys.smtpPort || 465)}">
            </label>
          </div>
          <label class="wm-check-row mt-8">
            <input type="checkbox" name="verifyNow" checked>
            <span>${esc(tr('Сразу проверить подключение к IMAP/SMTP'))}</span>
          </label>
          <div class="actions mt-12">
            ${row.configured ? `<button type="button" class="btn danger-outline left" id="wmAdmEmpDel">${esc(tr('Отключить'))}</button>` : ''}
            ${canCpanel ? `<button type="button" class="btn" id="wmAdmEmpCpanel">⚡ ${esc(tr('Создать в cPanel'))}</button>` : ''}
            <button type="submit" class="btn primary" id="wmAdmEmpSave">${esc(tr('Сохранить и подключить'))}</button>
          </div>
        </form>
      `;
      const form = dlg.querySelector('#wmAdmEmpForm');
      form.onsubmit = async ev => {
        ev.preventDefault();
        const btn = dlg.querySelector('#wmAdmEmpSave');
        btn.disabled = true;
        try {
          const payload = {
            email: form.email.value.trim(),
            imapHost: form.imapHost.value.trim(),
            imapPort: Number(form.imapPort.value) || 993,
            smtpHost: form.smtpHost.value.trim(),
            smtpPort: Number(form.smtpPort.value) || 465,
            verifyNow: Boolean(form.verifyNow.checked),
          };
          if (form.password.value) payload.password = form.password.value;
          const res = await api('PUT', `/api/admin/webmail/users/${Number(targetUser.id)}`, payload);
          toast(res.verified ? tr('Почта сотрудника настроена и проверена') : tr('Почта сотрудника сохранена (предварительная настройка)'));
          dlg.close();
          onSaved?.();
        } catch (err) {
          toast(err.message, true);
        } finally {
          btn.disabled = false;
        }
      };
      dlg.querySelector('#wmAdmEmpDel')?.addEventListener('click', async () => {
        if (!window.confirm(tr('Отключить почту этого сотрудника?'))) return;
        try {
          await api('DELETE', `/api/admin/webmail/users/${Number(targetUser.id)}`);
          toast(tr('Почта сотрудника отключена'));
          dlg.close();
          onSaved?.();
        } catch (err) { toast(err.message, true); }
      });
      dlg.querySelector('#wmAdmEmpCpanel')?.addEventListener('click', async () => {
        const btn = dlg.querySelector('#wmAdmEmpCpanel');
        btn.disabled = true;
        try {
          await api('POST', `/api/admin/webmail/users/${Number(targetUser.id)}/provision`, {
            email: form.email.value.trim(),
            ...(form.password.value ? { password: form.password.value } : {}),
          });
          toast(tr('Почтовый ящик автоматически создан в cPanel и подключён'));
          dlg.close();
          onSaved?.();
        } catch (err) {
          toast(err.message, true);
        } finally {
          btn.disabled = false;
        }
      });
    }).catch(err => {
      dlg.innerHTML = `<div class="wm-modal-form"><div class="empty">${esc(err.message)}</div></div>`;
    });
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
            ${sys.enabled ? `<span class="badge b-ok">${esc(tr('Включена'))}</span>` : `<span class="badge b-mute">${esc(tr('Выключена'))}</span>`}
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
                    <option value="auto_and_manual" ${sys.autoMode === 'auto_and_manual' ? 'selected' : ''}>${esc(tr('Автоматически и вручную'))}</option>
                    <option value="auto_only" ${sys.autoMode === 'auto_only' ? 'selected' : ''}>${esc(tr('Только автоматически (настройка админом)'))}</option>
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
  });
})();
