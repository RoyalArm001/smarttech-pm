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
    listFilter: 'all', // 'all' | 'unread' | 'starred'
    selectedUid: null,
    activeMessage: null,
    viewMode: 'html',
    expandedReader: false,
    mobilePane: 'list',
    foldersCollapsed: false,
    extraFoldersOpen: false,
    _prefLoadedForUser: null,
    loadingMsg: false,
    unreadInboxCount: 0,
    lastAuthError: '',
  };

  function collapsedPrefKey(userId) {
    return `smarttech_wm_folders_collapsed_${Number(userId || 0) || 'default'}`;
  }

  function readCollapsedPref(userId) {
    try { return window.localStorage?.getItem(collapsedPrefKey(userId)) === '1'; } catch { return false; }
  }

  function writeCollapsedPref(userId, collapsed) {
    try {
      if (collapsed) window.localStorage?.setItem(collapsedPrefKey(userId), '1');
      else window.localStorage?.removeItem(collapsedPrefKey(userId));
    } catch { /* ignore storage limits */ }
  }

  function partitionFolders(rawFolders, activeMailbox) {
    const list = Array.isArray(rawFolders) ? rawFolders : [];
    const specialRoles = new Set(['inbox', 'sent', 'drafts', 'archive', 'junk', 'trash']);
    const canonicalLeafPref = {
      inbox: ['inbox'],
      sent: ['sent', 'sent items', 'sent messages', 'отправленные'],
      drafts: ['drafts', 'draft', 'черновики'],
      trash: ['trash', 'deleted', 'deleted items', 'deleted messages', 'корзина', 'bin'],
      junk: ['junk', 'spam', 'junk email', 'junk e-mail', 'спам'],
      archive: ['archive', 'archives', 'all mail', 'архив'],
    };
    const roleGroups = new Map();
    const custom = [];

    for (const f of list) {
      const role = String(f?.role || 'other').toLowerCase();
      if (!specialRoles.has(role)) {
        custom.push(f);
        continue;
      }
      const arr = roleGroups.get(role) || [];
      arr.push(f);
      roleGroups.set(role, arr);
    }

    const score = f => {
      const path = String(f?.path || f?.name || '').toLowerCase();
      const leaf = path.split(/[./]/).pop() || path;
      const pref = canonicalLeafPref[String(f?.role || '').toLowerCase()] || [];
      const leafIdx = pref.indexOf(leaf);
      return [
        f?.isSecondaryAlias ? 0 : 1,
        Number(f?.unseen || 0) > 0 ? 1 : 0,
        Number(f?.total || 0) > 0 ? 1 : 0,
        f?.hasSpecialAttr ? 1 : 0,
        leafIdx === -1 ? 0 : (pref.length - leafIdx),
        /^inbox[./]/i.test(path) ? 0 : 1,
        -path.length,
      ];
    };

    const primary = [];
    const extraAliases = [];
    for (const [, arr] of roleGroups.entries()) {
      arr.sort((a, b) => {
        const sa = score(a);
        const sb = score(b);
        for (let i = 0; i < sa.length; i++) {
          if (sb[i] !== sa[i]) return sb[i] - sa[i];
        }
        return String(a.path || '').localeCompare(String(b.path || ''));
      });
      primary.push(arr[0]);
      for (let i = 1; i < arr.length; i++) {
        const dup = arr[i];
        const hasMail = Number(dup.total || 0) > 0 || Number(dup.unseen || 0) > 0 || dup.path === activeMailbox;
        if (hasMail) extraAliases.push({ ...dup, isSecondaryAlias: true });
      }
    }

    const order = { inbox: 0, sent: 1, drafts: 2, archive: 3, junk: 4, trash: 5, other: 6 };
    primary.push(...custom);
    primary.sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9) || String(a.path || '').localeCompare(String(b.path || '')));
    return { primary, extraAliases, visibleFolders: [...primary, ...extraAliases] };
  }

  function clearState() {
    state.status = null;
    state.mailbox = 'INBOX';
    state.folders = [];
    state.messages = [];
    state.total = 0;
    state.page = 1;
    state.q = '';
    state.listFilter = 'all';
    state.selectedUid = null;
    state.activeMessage = null;
    state.viewMode = 'html';
    state.expandedReader = false;
    state.mobilePane = 'list';
    state.foldersCollapsed = false;
    state.extraFoldersOpen = false;
    state._prefLoadedForUser = null;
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

  function folderSvg(folderOrPath) {
    const role = String(folderOrPath && typeof folderOrPath === 'object' ? (folderOrPath.role || '') : '').toLowerCase();
    const low = String(folderOrPath && typeof folderOrPath === 'object' ? (folderOrPath.path || '') : (folderOrPath || '')).toLowerCase();
    const r = role || (
      low === 'inbox' ? 'inbox'
        : (low.includes('sent') ? 'sent'
          : (low.includes('draft') ? 'drafts'
            : ((low.includes('trash') || low.includes('deleted') || low === 'bin') ? 'trash'
              : ((low.includes('spam') || low.includes('junk')) ? 'junk'
                : (low.includes('archive') ? 'archive' : 'other')))))
    );
    const common = 'width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
    if (r === 'inbox') return `<svg ${common}><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>`;
    if (r === 'sent') return `<svg ${common}><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`;
    if (r === 'drafts') return `<svg ${common}><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
    if (r === 'trash') return `<svg ${common}><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>`;
    if (r === 'junk') return `<svg ${common}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`;
    if (r === 'archive') return `<svg ${common}><rect x="2" y="4" width="20" height="5" rx="1"/><path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9"/><path d="M10 13h4"/></svg>`;
    return `<svg ${common}><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
  }

  function avatarForMsg(msg) {
    if (window.SmartTechWebmailViewer?.senderMeta) {
      return window.SmartTechWebmailViewer.senderMeta(msg?.from);
    }
    const lbl = senderLabel(msg);
    const ch = (lbl || '?').trim().slice(0, 2).toUpperCase() || '?';
    return { initials: ch, toneClass: 'tone-0', label: lbl };
  }

  function renderSigCard(sigCfg, langCode, senderEmail, esc, tr) {
    if (window.SmartTechWebmailCompose?.renderSignatureCardHtml) {
      return window.SmartTechWebmailCompose.renderSignatureCardHtml(sigCfg, langCode, senderEmail, esc, tr);
    }
    return '';
  }

  function readLogoFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('File read error'));
      reader.readAsDataURL(file);
    });
  }

  const SIG_LANG_TABS = [
    { id: 'am', label: 'Հայերեն (AM)' },
    { id: 'ru', label: 'Русский (RU)' },
    { id: 'en', label: 'English (EN)' },
  ];

  function mountPersonalSignaturePane(host, statusResp, ctx, { showTitle = true, onUpdated, onCancel, onJumpStudio } = {}) {
    const { api, toast, esc, tr, isSuperAdmin } = ctx;
    const acct = statusResp?.account || {};
    const initialSig = statusResp?.signature || { enabled: false };
    let activeLangTab = ['am', 'ru', 'en'].includes(initialSig.effectiveLang) ? initialSig.effectiveLang : 'am';
    let selectedAccountLang = initialSig.accountLang || 'auto';
    let currentPhone = initialSig.phone || '';
    const senderEmail = acct.email || initialSig.email || '';

    const paintPane = sig => {
      const previewSig = {
        ...sig,
        phone: currentPhone,
        email: senderEmail || sig.email || '',
        previews: {
          ...(sig.previews || {}),
          [activeLangTab]: {
            ...(sig.previews?.[activeLangTab] || {}),
            fields: {
              ...(sig.previews?.[activeLangTab]?.fields || {}),
              phone: currentPhone,
              email: senderEmail || sig.email || '',
            },
          },
        },
      };

      host.innerHTML = `
        <form id="wmSigEmpForm" novalidate>
          ${showTitle ? `<h2>✒ ${esc(tr('Подпись в письме'))}</h2>` : ''}
          <p class="sub">${esc(tr('В вашей подписи отображается корпоративный адрес отправки и выбранный язык.'))}</p>

          <div class="wm-sig-origin-banner mt-8">
            <span class="wm-inline-dot is-active" aria-hidden="true"></span>
            <span>${esc(tr('Отправка выполняется с адреса'))}:</span>
            <code data-no-translate>${esc(senderEmail || '—')}</code>
          </div>

          <div class="fgrid mt-12">
            <label>${esc(tr('Язык подписи по умолчанию'))}
              <select id="wmSigLangSelect" name="signatureLang">
                <option value="auto" ${selectedAccountLang === 'auto' ? 'selected' : ''}>${esc(tr('Как в профиле / интерфейсе'))}</option>
                <option value="am" ${selectedAccountLang === 'am' ? 'selected' : ''}>Հայերեն (AM)</option>
                <option value="ru" ${selectedAccountLang === 'ru' ? 'selected' : ''}>Русский (RU)</option>
                <option value="en" ${selectedAccountLang === 'en' ? 'selected' : ''}>English (EN)</option>
                <option value="none" ${selectedAccountLang === 'none' ? 'selected' : ''}>${esc(tr('Без подписи'))}</option>
              </select>
            </label>
            <label>${esc(tr('Телефон в подписи'))}
              <input type="text" id="wmSigPhoneInput" name="signaturePhone" value="${esc(currentPhone)}" maxlength="64" placeholder="+374 00 000000">
            </label>
          </div>

          <div class="wm-sig-preview-wrap mt-12">
            <div class="wm-sig-preview-head">
              <b>${esc(tr('Предпросмотр подписи'))}</b>
              <div class="wm-sig-pills" role="tablist">
                ${SIG_LANG_TABS.map(t => `
                  <button type="button" class="wm-sig-pill ${activeLangTab === t.id ? 'is-active' : ''}" data-wm-prev-tab="${t.id}">
                    ${esc(t.label)}
                  </button>
                `).join('')}
              </div>
            </div>
            <div id="wmSigLiveCardHost" class="mt-8">${renderSigCard(previewSig, activeLangTab, senderEmail, esc, tr)}</div>
          </div>

          <div class="actions mt-12">
            ${(isSuperAdmin?.() && typeof onJumpStudio === 'function') ? `<button type="button" class="btn sm left" id="wmSigJumpStudio">⚙ ${esc(tr('Шаблон подписи'))}</button>` : ''}
            ${typeof onCancel === 'function' ? `<button type="button" class="btn" id="wmSigCancel">${esc(tr('Отмена'))}</button>` : ''}
            <button type="submit" class="btn primary" id="wmSigSave">${esc(tr('Сохранить подпись'))}</button>
          </div>
        </form>
      `;

      host.querySelectorAll('[data-wm-prev-tab]').forEach(btn => {
        btn.onclick = () => {
          activeLangTab = btn.dataset.wmPrevTab;
          paintPane(sig);
        };
      });

      const phoneEl = host.querySelector('#wmSigPhoneInput');
      const langSel = host.querySelector('#wmSigLangSelect');
      const refreshLiveCard = () => {
        currentPhone = phoneEl?.value || '';
        selectedAccountLang = langSel?.value || 'auto';
        if (['am', 'ru', 'en'].includes(selectedAccountLang)) {
          activeLangTab = selectedAccountLang;
          host.querySelectorAll('[data-wm-prev-tab]').forEach(b => b.classList.toggle('is-active', b.dataset.wmPrevTab === activeLangTab));
        }
        const hostEl = host.querySelector('#wmSigLiveCardHost');
        if (hostEl) {
          const updatedPrev = {
            ...sig,
            phone: currentPhone,
            email: senderEmail || sig.email || '',
            previews: {
              ...(sig.previews || {}),
              [activeLangTab]: {
                ...(sig.previews?.[activeLangTab] || {}),
                fields: {
                  ...(sig.previews?.[activeLangTab]?.fields || {}),
                  phone: currentPhone,
                  email: senderEmail || sig.email || '',
                },
              },
            },
          };
          hostEl.innerHTML = renderSigCard(updatedPrev, activeLangTab, senderEmail, esc, tr);
        }
      };

      phoneEl?.addEventListener('input', refreshLiveCard);
      langSel?.addEventListener('change', refreshLiveCard);
      host.querySelector('#wmSigCancel')?.addEventListener('click', () => onCancel?.());
      host.querySelector('#wmSigJumpStudio')?.addEventListener('click', () => onJumpStudio?.());

      host.querySelector('#wmSigEmpForm').onsubmit = async ev => {
        ev.preventDefault();
        const saveBtn = host.querySelector('#wmSigSave');
        saveBtn.disabled = true;
        try {
          const nextSig = await api('PUT', '/api/webmail/signature', {
            signatureLang: langSel?.value || 'auto',
            signaturePhone: (phoneEl?.value || '').trim(),
          });
          toast(tr('Подпись обновлена'));
          onUpdated?.(nextSig);
        } catch (err) {
          toast(err.message, true);
        } finally {
          saveBtn.disabled = false;
        }
      };
    };

    paintPane(initialSig);
  }

  function openSignatureModal(statusResp, ctx, { onUpdated } = {}) {
    const dlg = document.createElement('dialog');
    dlg.className = 'wm-dlg wm-sig-dlg';
    dlg.innerHTML = '<div class="wm-modal-form" id="wmSigStandaloneHost"></div>';
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    window.SmartTechDialog?.ensureCloseButton(dlg);
    mountPersonalSignaturePane(dlg.querySelector('#wmSigStandaloneHost'), statusResp, ctx, {
      showTitle: true,
      onCancel: () => dlg.close(),
      onUpdated: nextSig => {
        dlg.close();
        onUpdated?.(nextSig);
      },
      onJumpStudio: () => {
        dlg.close();
        openAdminSignatureTemplateModal(ctx, {
          onSaved: async () => {
            const fresh = await ctx.api('GET', '/api/webmail/signature').catch(() => null);
            if (fresh) onUpdated?.(fresh);
          },
        });
      },
    });
    dlg.showModal();
  }

  function buildSignatureStudioHtml(sys, ctx, studioState) {
    const { esc, tr } = ctx;
    const t = studioState.activeLang;
    const curTpl = studioState.templates[t] || {};
    const previewLogoUrl = studioState.pendingLogoDataUrl || (studioState.resetLogo ? '/api/v1/webmail/signature/logo?v=default' : (sys.signatureLogoUrl || '/api/v1/webmail/signature/logo'));
    const customFlag = Boolean((sys.signatureCustomLogo && !studioState.resetLogo) || studioState.pendingLogoDataUrl);

    const sampleSig = {
      enabled: studioState.enabled,
      displayName: ctx.S?.me?.name || 'SmartTech Employee',
      title: 'Project Manager',
      email: ctx.S?.me?.email || 'employee@smarttechllc.am',
      phone: '+374 10 000000',
      logoUrl: previewLogoUrl,
      templates: studioState.templates,
    };

    return `
      <div class="wm-sig-studio" id="wmSigStudioBox">
        <div class="sec-panel-head">
          <div>
            <h3>✒ ${esc(tr('Корпоративная подпись и логотип'))}</h3>
            <p class="sub">${esc(tr('Отправляемый email всегда берётся автоматически из активного почтового ящика.'))}</p>
          </div>
          <span class="badge ${studioState.enabled ? 'b-ok' : 'b-mute'}">${esc(tr(studioState.enabled ? 'Активна' : 'Отключена'))}</span>
        </div>

        <div class="fgrid mt-12">
          <label class="wm-check-row">
            <input type="checkbox" id="wmStuEnabled" ${studioState.enabled ? 'checked' : ''}>
            <span>${esc(tr('Включить корпоративную подпись для исходящих писем'))}</span>
          </label>
          <label>${esc(tr('Язык подписи по умолчанию'))}
            <select id="wmStuDefaultLang">
              <option value="auto" ${studioState.defaultLang === 'auto' ? 'selected' : ''}>${esc(tr('Как в профиле / интерфейсе'))}</option>
              <option value="am" ${studioState.defaultLang === 'am' ? 'selected' : ''}>Հայերեն (AM)</option>
              <option value="ru" ${studioState.defaultLang === 'ru' ? 'selected' : ''}>Русский (RU)</option>
              <option value="en" ${studioState.defaultLang === 'en' ? 'selected' : ''}>English (EN)</option>
              <option value="none" ${studioState.defaultLang === 'none' ? 'selected' : ''}>${esc(tr('Без подписи'))}</option>
            </select>
          </label>
        </div>

        <div class="wm-sig-logo-studio mt-12">
          <div class="wm-sig-logo-preview-box">
            <img class="wm-sig-logo-thumb" id="wmStuLogoImg" src="${esc(previewLogoUrl)}" alt="SmartTech Logo">
          </div>
          <div class="wm-sig-logo-controls">
            <div class="wm-sig-logo-meta">
              <span class="badge ${customFlag ? 'b-warn' : 'b-ok'}" id="wmStuLogoKind">${esc(tr(customFlag ? 'Пользовательский логотип' : 'Стандартный логотип SmartTech'))}</span>
              <span class="sub">PNG / JPEG / WebP · max 512 KB</span>
            </div>
            <div class="hdr-actions mt-8">
              <input type="file" id="wmStuLogoFile" accept="image/png,image/jpeg,image/webp" hidden>
              <button type="button" class="btn sm" id="wmStuLogoPick">🖼 ${esc(tr('Загрузить логотип (PNG/JPEG/WebP)'))}</button>
              <button type="button" class="btn sm" id="wmStuLogoReset">${esc(tr('Сбросить к логотипу SmartTech'))}</button>
            </div>
          </div>
        </div>

        <div class="wm-sig-tabs mt-12" role="tablist">
          ${SIG_LANG_TABS.map(tab => `
            <button type="button" class="wm-sig-pill ${t === tab.id ? 'is-active' : ''}" data-wm-stu-lang="${tab.id}">
              ${esc(tab.label)}
            </button>
          `).join('')}
        </div>

        <div class="fgrid mt-8" id="wmStuTplFields">
          <label>${esc(tr('Прощальная фраза'))}
            <input type="text" data-wm-tpl="closing" value="${esc(curTpl.closing || '')}" maxlength="120">
          </label>
          <label>${esc(tr('Название компании'))}
            <input type="text" data-wm-tpl="companyName" value="${esc(curTpl.companyName || '')}" maxlength="120">
          </label>
          <label>${esc(tr('Веб-сайт'))}
            <input type="text" data-wm-tpl="website" value="${esc(curTpl.website || '')}" maxlength="120">
          </label>
          <label>${esc(tr('Подпись телефона'))}
            <input type="text" data-wm-tpl="phoneLabel" value="${esc(curTpl.phoneLabel || '')}" maxlength="32">
          </label>
          <label class="full">${esc(tr('Адрес'))}
            <input type="text" data-wm-tpl="address" value="${esc(curTpl.address || '')}" maxlength="200">
          </label>
          <label class="full">${esc(tr('Нижняя сноска'))}
            <input type="text" data-wm-tpl="footerNote" value="${esc(curTpl.footerNote || '')}" maxlength="180">
          </label>
        </div>

        <div class="wm-sig-preview-wrap mt-12">
          <div class="sub wm-sig-prev-lbl">${esc(tr('Предпросмотр подписи'))} (${esc(t.toUpperCase())})</div>
          <div id="wmStuLivePreview">${renderSigCard(sampleSig, t, sampleSig.email, esc, tr)}</div>
        </div>
      </div>
    `;
  }

  function wireSignatureStudio(container, sys, ctx, studioState, { onRepaint, onSaved } = {}) {
    const { api, toast, esc, tr, S } = ctx;
    const repaint = () => {
      container.innerHTML = buildSignatureStudioHtml(sys, ctx, studioState);
      wireSignatureStudio(container, sys, ctx, studioState, { onRepaint, onSaved });
      onRepaint?.();
    };

    const syncLive = () => {
      const t = studioState.activeLang;
      const previewLogoUrl = studioState.pendingLogoDataUrl || (studioState.resetLogo ? '/api/v1/webmail/signature/logo?v=default' : (sys.signatureLogoUrl || '/api/v1/webmail/signature/logo'));
      const sampleSig = {
        enabled: studioState.enabled,
        displayName: S?.me?.name || 'SmartTech Employee',
        title: 'Project Manager',
        email: S?.me?.email || 'employee@smarttechllc.am',
        phone: '+374 10 000000',
        logoUrl: previewLogoUrl,
        templates: studioState.templates,
      };
      const prevEl = container.querySelector('#wmStuLivePreview');
      if (prevEl) prevEl.innerHTML = renderSigCard(sampleSig, t, sampleSig.email, esc, tr);
    };

    container.querySelector('#wmStuEnabled')?.addEventListener('change', ev => {
      studioState.enabled = Boolean(ev.target.checked);
      syncLive();
    });
    container.querySelector('#wmStuDefaultLang')?.addEventListener('change', ev => {
      studioState.defaultLang = ev.target.value;
    });

    container.querySelectorAll('[data-wm-stu-lang]').forEach(btn => {
      btn.onclick = () => {
        studioState.activeLang = btn.dataset.wmStuLang;
        repaint();
      };
    });

    container.querySelectorAll('[data-wm-tpl]').forEach(inp => {
      inp.addEventListener('input', () => {
        const key = inp.dataset.wmTpl;
        studioState.templates[studioState.activeLang] = {
          ...(studioState.templates[studioState.activeLang] || {}),
          [key]: inp.value,
        };
        syncLive();
      });
    });

    const logoInput = container.querySelector('#wmStuLogoFile');
    container.querySelector('#wmStuLogoPick')?.addEventListener('click', () => logoInput?.click());
    logoInput?.addEventListener('change', async () => {
      const file = logoInput.files?.[0];
      logoInput.value = '';
      if (!file) return;
      if (file.size > 512 * 1024) {
        toast(tr('Максимальный размер логотипа — 512 КБ'), true);
        return;
      }
      try {
        studioState.pendingLogoDataUrl = await readLogoFileAsBase64(file);
        studioState.resetLogo = false;
        repaint();
      } catch {
        toast(tr('Не удалось прочитать файл'), true);
      }
    });

    container.querySelector('#wmStuLogoReset')?.addEventListener('click', () => {
      studioState.pendingLogoDataUrl = '';
      studioState.resetLogo = true;
      repaint();
    });

    studioState.buildSavePayload = () => ({
      signatureEnabled: studioState.enabled,
      signatureDefaultLang: studioState.defaultLang,
      signatures: studioState.templates,
      ...(studioState.pendingLogoDataUrl ? { signatureLogoBase64: studioState.pendingLogoDataUrl } : {}),
      ...(studioState.resetLogo ? { resetSignatureLogo: true } : {}),
    });
  }

  function createStudioState(sys) {
    const tpls = sys?.signatures || {};
    return {
      enabled: sys?.signatureEnabled !== false,
      defaultLang: sys?.signatureDefaultLang || 'auto',
      activeLang: 'am',
      templates: {
        am: { ...(tpls.am || {}) },
        ru: { ...(tpls.ru || {}) },
        en: { ...(tpls.en || {}) },
      },
      pendingLogoDataUrl: '',
      resetLogo: false,
      buildSavePayload: null,
    };
  }

  async function openAdminSignatureTemplateModal(ctx, { onSaved } = {}) {
    const { api, toast, esc, tr } = ctx;
    const dlg = document.createElement('dialog');
    dlg.className = 'wm-dlg wm-sig-studio-dlg';
    dlg.innerHTML = `<div class="wm-modal-form"><div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></div>`;
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    window.SmartTechDialog?.ensureCloseButton(dlg);
    dlg.showModal();

    try {
      const data = await api('GET', '/api/admin/webmail/settings');
      if (!dlg.isConnected) return;
      const sys = data.settings || {};
      const studioState = createStudioState(sys);
      dlg.innerHTML = `
        <form class="wm-modal-form" id="wmAdminSigModalForm" novalidate>
          <div id="wmAdminSigModalBody"></div>
          <div class="actions mt-12">
            <button type="button" class="btn" id="wmAdminSigCancel">${esc(tr('Отмена'))}</button>
            <button type="submit" class="btn primary" id="wmAdminSigSave">${esc(tr('Сохранить шаблон подписи'))}</button>
          </div>
        </form>
      `;
      const bodyHost = dlg.querySelector('#wmAdminSigModalBody');
      bodyHost.innerHTML = buildSignatureStudioHtml(sys, ctx, studioState);
      wireSignatureStudio(bodyHost, sys, ctx, studioState, {});
      dlg.querySelector('#wmAdminSigCancel').onclick = () => dlg.close();
      dlg.querySelector('#wmAdminSigModalForm').onsubmit = async ev => {
        ev.preventDefault();
        const btn = dlg.querySelector('#wmAdminSigSave');
        btn.disabled = true;
        try {
          await api('PUT', '/api/admin/webmail/settings', studioState.buildSavePayload());
          toast(tr('Корпоративная подпись сохранена'));
          dlg.close();
          onSaved?.();
        } catch (err) {
          toast(err.message, true);
          btn.disabled = false;
        }
      };
    } catch (err) {
      dlg.innerHTML = `<div class="wm-modal-form"><div class="empty">${esc(err.message)}</div></div>`;
    }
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
      autoMode: 'auto_only',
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

  function wireServerDiscovery(form, { api, tr }, discoveryUrl, { account, defaults }) {
    if (!form.imapHost) return { ready: () => true, values: () => ({}) };
    const auto = form.autoServer;
    const servers = form.querySelector('[data-mail-servers]');
    const hint = form.querySelector('[data-mail-hint]');
    const fields = ['imapHost', 'imapPort', 'imapSecurity', 'smtpHost', 'smtpPort', 'smtpSecurity'];
    const email = () => form.email.value.trim().toLowerCase();
    let timer;
    let revision = 0;
    let pending;
    const saved = account?.configured && account.imapHost && account.smtpHost;
    const retry = form.querySelector('[data-mail-retry]');
    const company = form.querySelector('[data-mail-company]');
    const approve = form.querySelector('[data-mail-approve]');
    let approval = [];
    let detectedEmail = '';
    const valid = address => form.email.checkValidity() && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address);
    const fill = result => {
      for (const field of fields) form[field].value = result[field];
    };
    const preview = result => {
      hint.replaceChildren(...['imap', 'smtp'].map(kind => {
        const item = document.createElement('span');
        item.setAttribute('data-no-translate', '');
        item.textContent = `${kind.toUpperCase()} · ${result[kind + 'Host']}:${result[kind + 'Port']} · ${result[kind + 'Security'].toUpperCase()}`;
        return item;
      }));
    };
    const showFailure = err => {
      hint.textContent = tr(err.code === 'MAIL_DISCOVERY_FAILED' || err.name === 'TimeoutError'
        ? 'Не удалось определить серверы. Проверьте адрес или повторите поиск.' : err.message);
      retry.hidden = false;
      company.hidden = !(defaults?.imapHost && defaults?.smtpHost);
    };
    const discover = async () => {
      const address = email();
      if (!auto.checked || (address && detectedEmail === address)) return true;
      if (approval.length) return false;
      if (pending) return pending;
      clearTimeout(timer);
      if (!valid(address)) {
        hint.textContent = tr('Укажите полный адрес почты');
        return false;
      }
      const current = revision;
      retry.hidden = company.hidden = approve.hidden = true;
      hint.textContent = tr('Поиск серверов…');
      pending = (async () => {
        try {
          const result = await api('POST', discoveryUrl, { email: address });
          if (!form.isConnected || current !== revision || address !== email()) return false;
          fill(result);
          preview(result);
          if (result.needsApproval?.length) {
            approval = result.needsApproval;
            approve.hidden = false;
            const note = document.createElement('div');
            note.textContent = tr('Серверы найдены. Для подключения добавьте их в список разрешённых серверов организации.');
            hint.append(note);
            approve.textContent = tr('Разрешить для организации') + ' · ' + approval.join(', ');
            return false;
          }
          detectedEmail = address;
          return true;
        } catch (err) {
          if (current === revision && address === email() && form.isConnected) showFailure(err);
          return false;
        } finally {
          if (current === revision) pending = null;
        }
      })();
      return pending;
    };
    const refreshDetection = (force = false) => {
      revision++;
      pending = null;
      approval = [];
      detectedEmail = '';
      clearTimeout(timer);
      servers.hidden = auto.checked;
      hint.textContent = '';
      retry.hidden = company.hidden = approve.hidden = true;
      if (!auto.checked) return;
      // Do not replace a working custom server when editing the signature or password.
      if (!force && saved && email() === account.email.toLowerCase() &&
          ['connected', 'admin_preconfigured'].includes(account.status)) {
        fill(account);
        preview(account);
        detectedEmail = email();
        retry.hidden = false;
        return;
      }
      if (valid(email())) {
        timer = setTimeout(() => { if (form.isConnected) discover(); }, force ? 0 : 400);
      }
    };
    auto.onchange = () => refreshDetection(true);
    form.email.oninput = () => {
      // Never inherit detected hosts from another email address.
      if (auto.checked) form.imapHost.value = form.smtpHost.value = '';
      refreshDetection();
    };
    retry.onclick = () => refreshDetection(true);
    company.onclick = () => {
      fill(defaults);
      auto.checked = false;
      refreshDetection();
    };
    approve.onclick = async () => {
      if (!approval.length || approve.disabled) return;
      const current = revision;
      approve.disabled = true;
      try {
        await api('POST', '/api/admin/webmail/settings/allow-servers', { hosts: approval });
        if (current === revision && form.isConnected) refreshDetection(true);
      } catch (err) {
        if (current === revision && form.isConnected) hint.textContent = tr(err.message);
      } finally { approve.disabled = false; }
    };
    refreshDetection();

    for (const port of [form.imapPort, form.smtpPort]) {
      port.min = '1';
      port.max = '65535';
      port.required = true;
    }
    for (const kind of ['imap', 'smtp']) {
      form[kind + 'Security'].onchange = event => {
        const tls = event.target.value === 'tls';
        form[kind + 'Port'].value = kind === 'imap' ? (tls ? 993 : 143) : (tls ? 465 : 587);
      };
    }
    return {
      ready: discover,
      values: () => ({
        imapHost: form.imapHost.value.trim(),
        imapPort: Number(form.imapPort.value),
        imapSecurity: form.imapSecurity.value,
        smtpHost: form.smtpHost.value.trim(),
        smtpPort: Number(form.smtpPort.value),
        smtpSecurity: form.smtpSecurity.value,
      }),
    };
  }

  function openMailSettingsModal(statusResp, ctx, { initialTab = 'signature', onUpdated } = {}) {
    const { api, toast, esc, tr, isSuperAdmin, go } = ctx;
    const acct = statusResp?.account || {};
    const def = statusResp?.defaults || {};
    const tabs = [
      { id: 'signature', label: `✒ ${tr('Подпись')}` },
      { id: 'connection', label: `⚙ ${tr('Подключение и ящики')}` },
      ...(isSuperAdmin?.() ? [{ id: 'employees', label: `✉ ${tr('Почта сотрудников')}` }] : []),
      ...(isSuperAdmin?.() ? [{ id: 'template', label: `🎨 ${tr('Шаблон и логотип')}` }] : []),
    ];
    let activeTab = tabs.some(t => t.id === initialTab) ? initialTab : 'signature';

    const dlg = document.createElement('dialog');
    dlg.className = 'wm-dlg wm-settings-dlg';
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    window.SmartTechDialog?.ensureCloseButton(dlg);

    const paintTabContent = async () => {
      const host = dlg.querySelector('#wmSettingsBody');
      if (!host) return;
      dlg.querySelectorAll('[data-wm-stab]').forEach(b => b.classList.toggle('is-active', b.dataset.wmStab === activeTab));

      if (activeTab === 'signature') {
        mountPersonalSignaturePane(host, statusResp, ctx, {
          showTitle: false,
          onCancel: () => dlg.close(),
          onUpdated: nextSig => {
            statusResp.signature = nextSig;
            dlg.close();
            onUpdated?.(nextSig);
          },
          onJumpStudio: isSuperAdmin?.() ? () => {
            activeTab = 'template';
            paintTabContent();
          } : null,
        });
        return;
      }

      if (activeTab === 'connection') {
        host.innerHTML = `
          <div class="wm-settings-ro-box">
            <div class="sec-panel-head">
              <div>
                <b>${esc(tr('Подключение корпоративной почты'))}</b>
                <p class="sub">${esc(tr('Режим подключения задаётся администратором. Ниже показаны текущие параметры вашей учётной записи.'))}</p>
              </div>
              ${statusBadgeHtml(acct, esc, tr)}
            </div>
            <div class="ro-grid mt-12">
              <div><span>${esc(tr('Почтовый адрес'))}</span><span data-no-translate>${esc(acct.email || statusResp?.suggestedEmail || '—')}</span></div>
              <div><span>IMAP</span><code data-no-translate>${esc(acct.imapHost || def.imapHost || '—')}:${Number(acct.imapPort || def.imapPort || 993)}</code></div>
              <div><span>SMTP</span><code data-no-translate>${esc(acct.smtpHost || def.smtpHost || '—')}:${Number(acct.smtpPort || def.smtpPort || 465)}</code></div>
            </div>
            <div class="actions mt-12">
              <button type="button" class="btn sm primary" id="wmSetRoTest">↻ ${esc(tr('Проверить подключение'))}</button>
            </div>
          </div>
        `;
        host.querySelector('#wmSetRoTest')?.addEventListener('click', async ev => {
          const b = ev.currentTarget;
          b.disabled = true;
          try {
            await api('POST', '/api/webmail/test', {});
            toast(tr('IMAP и SMTP серверы успешно ответили и приняли авторизацию.'));
          } catch (err) {
            toast(err.message, true);
          } finally {
            b.disabled = false;
          }
        });
        return;
      }

      if (activeTab === 'employees') {
        host.innerHTML = `<div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`;
        try {
          const data = await api('GET', '/api/admin/webmail/settings');
          if (!dlg.isConnected || activeTab !== 'employees') return;
          const sys = data.settings || {};
          const accts = Array.isArray(data.accounts) ? data.accounts : [];
          const actCnt = accts.filter(a => a.configured && ['connected', 'admin_preconfigured'].includes(a.status)).length;
          const issCnt = accts.filter(a => a.configured && !['connected', 'admin_preconfigured', 'revoked'].includes(a.status)).length;
          const unCnt = accts.filter(a => !a.configured || a.status === 'revoked').length;
          host.innerHTML = `
            <div class="wm-settings-dir-box">
              <b>✉ ${esc(tr('Управление корпоративной почтой сотрудников'))}</b>
              <p class="sub mt-4">${esc(tr('Централизованное управление корпоративными ящиками и удалённое исправление ошибок сотрудников.'))}</p>
              <div class="wm-kpi-mini-row mt-12">
                <div class="wm-kpi-mini"><span>${esc(tr('Всего'))}</span><b>${accts.length}</b></div>
                <div class="wm-kpi-mini tone-ok"><span>${esc(tr('Активны'))}</span><b>${actCnt}</b></div>
                <div class="wm-kpi-mini tone-bad"><span>${esc(tr('С ошибкой'))}</span><b>${issCnt}</b></div>
                <div class="wm-kpi-mini"><span>${esc(tr('Не настроены'))}</span><b>${unCnt}</b></div>
              </div>
              <div class="ro-grid mt-12">
                <div><span>IMAP</span><code data-no-translate>${esc(sys.imapHost || '')}:${Number(sys.imapPort || 993)}</code></div>
                <div><span>SMTP</span><code data-no-translate>${esc(sys.smtpHost || '')}:${Number(sys.smtpPort || 465)}</code></div>
                <div><span>${esc(tr('Режим подключения'))}</span><span>${esc(sys.autoMode || '')}</span></div>
              </div>
              <div class="actions mt-12">
                <button type="button" class="btn primary" id="wmSetGoUsersMail">✉ ${esc(tr('Открыть управление почтой сотрудников'))}</button>
              </div>
            </div>
          `;
          host.querySelector('#wmSetGoUsersMail')?.addEventListener('click', () => {
            dlg.close();
            go?.('users/mail');
          });
        } catch (err) {
          host.innerHTML = `<div class="alert-banner alert-bad">${esc(err.message)}</div>`;
        }
        return;
      }

      if (activeTab === 'template') {
        host.innerHTML = `<div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`;
        try {
          const data = await api('GET', '/api/admin/webmail/settings');
          if (!dlg.isConnected || activeTab !== 'template') return;
          const sys = data.settings || {};
          const studioState = createStudioState(sys);
          host.innerHTML = `
            <form id="wmSetTplForm" novalidate>
              <div id="wmSetTplBody"></div>
              <div class="actions mt-12">
                <button type="button" class="btn" id="wmSetTplCancel">${esc(tr('Отмена'))}</button>
                <button type="submit" class="btn primary" id="wmSetTplSave">${esc(tr('Сохранить шаблон подписи'))}</button>
              </div>
            </form>
          `;
          const tplBody = host.querySelector('#wmSetTplBody');
          tplBody.innerHTML = buildSignatureStudioHtml(sys, ctx, studioState);
          wireSignatureStudio(tplBody, sys, ctx, studioState, {});
          host.querySelector('#wmSetTplCancel').onclick = () => dlg.close();
          host.querySelector('#wmSetTplForm').onsubmit = async ev => {
            ev.preventDefault();
            const btn = host.querySelector('#wmSetTplSave');
            btn.disabled = true;
            try {
              await api('PUT', '/api/admin/webmail/settings', studioState.buildSavePayload());
              toast(tr('Корпоративная подпись сохранена'));
              const fresh = await api('GET', '/api/webmail/signature').catch(() => null);
              if (fresh) {
                statusResp.signature = fresh;
                onUpdated?.(fresh);
              }
              dlg.close();
            } catch (err) {
              toast(err.message, true);
              btn.disabled = false;
            }
          };
        } catch (err) {
          host.innerHTML = `<div class="alert-banner alert-bad">${esc(err.message)}</div>`;
        }
      }
    };

    const appVerTag = window.SmartTechVersion?.tag(document.querySelector('meta[name="app-version"]')?.content || '') || '';
    dlg.innerHTML = `
      <div class="wm-modal-form">
        <div class="wm-settings-head">
          <h2>⚙ ${esc(tr('Настройки почты'))}</h2>
          <div class="wm-settings-head-badges">
            ${appVerTag ? `<span class="badge b-mute wm-settings-ver">${esc(appVerTag)}</span>` : ''}
            ${acct.email ? `<span class="wm-sender-badge sub"><span class="wm-inline-dot ${acct.configured ? 'is-active' : ''}"></span><span data-no-translate>${esc(acct.email)}</span></span>` : ''}
          </div>
        </div>
        <div class="wm-settings-tabs mt-8" role="tablist">
          ${tabs.map(t => `<button type="button" class="wm-settings-tab ${activeTab === t.id ? 'is-active' : ''}" data-wm-stab="${t.id}">${esc(t.label)}</button>`).join('')}
        </div>
        <div id="wmSettingsBody" class="wm-settings-body mt-12"></div>
      </div>
    `;

    dlg.querySelectorAll('[data-wm-stab]').forEach(btn => {
      btn.onclick = () => {
        activeTab = btn.dataset.wmStab;
        paintTabContent();
      };
    });

    paintTabContent();
    dlg.showModal();
  }

  function withAccount(url, accountId) {
    if (!accountId || /[?&]accountId=/.test(url)) return url;
    return url + (url.includes('?') ? '&' : '?') + 'accountId=' + encodeURIComponent(accountId);
  }

  let renderVersion = 0;
  let activeRefreshInboxFn = null;

  async function render(arg, baseCtx, selectedId, attempted = new Set()) {
    let routeAccountId;
    if (arg) {
      try { routeAccountId = decodeURIComponent(String(arg)); } catch { routeAccountId = String(arg); }
    }
    // A background refresh must not switch the reader or sender back to the primary mailbox.
    const accountId = selectedId ?? routeAccountId ?? state.status?.account?.accountId ?? '';
    const version = ++renderVersion;
    activeRefreshInboxFn = null;
    attempted.add(accountId);
    if ((state.status?.account?.accountId || '') !== accountId) clearState();
    const ctx = {
      ...baseCtx,
      isCurrent: () => version === renderVersion && baseCtx.isCurrent(),
      api: (method, url, body) => baseCtx.api(method, url.startsWith('/api/webmail/') ? withAccount(url, accountId) : url, body),
    };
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
      if (accountId && err.status === 404 && !attempted.has('')) {
        clearState();
        if (routeAccountId && baseCtx.go) {
          // Drop a deleted bookmarked account instead of decoding the same hash forever.
          history.replaceState(null, '', location.pathname + location.search + '#mail');
          return baseCtx.go('mail');
        }
        return render(undefined, baseCtx, '', attempted);
      }
      const reason = err.name === 'TimeoutError' ? tr('Не удалось загрузить почтовый ящик') : err.message;
      viewEl.innerHTML = `<div class="panel empty">${esc(reason)}
        <button type="button" class="btn sm" id="wmStatusRetry">${esc(tr('Повторить'))}</button></div>`;
      viewEl.querySelector('#wmStatusRetry').onclick = () => render(arg, baseCtx, accountId);
      return;
    }
    if (!isCurrent()) return;
    if (state.status?.account?.email && (state.status.account.email !== statusResp.account?.email ||
        state.status.account.imapHost !== statusResp.account?.imapHost)) clearState();
    const offerWindows = !document.documentElement.dataset.nativeApp && statusResp.windowsDownload && /^Win/i.test(navigator.userAgentData?.platform || navigator.platform);
    const acct = statusResp.account || {};
    const currentUserId = Number(baseCtx?.getMe?.()?.id || acct.userId || 0) || 0;
    if (state._prefLoadedForUser !== currentUserId) {
      state.foldersCollapsed = readCollapsedPref(currentUserId);
      state._prefLoadedForUser = currentUserId;
    }
    if (state.status?.account?.status === 'needs_reauth' && acct.status !== 'needs_reauth') state.lastAuthError = '';
    state.status = statusResp;
    const accounts = (statusResp.accounts || []).filter(a => a.configured);
    const ready = a => ['connected', 'admin_preconfigured'].includes(a.status);
    if (statusResp.enabled && (!acct.configured || (selectedId == null && !ready(acct)))) {
      const remaining = accounts.filter(a => !attempted.has(a.accountId || ''));
      const fallback = remaining.find(ready) || (!acct.configured && remaining[0]);
      if (fallback) return render(arg, baseCtx, fallback.accountId, attempted);
    }
    notifyMailStatusChange(ctx, statusResp);

    if (!statusResp.enabled || !acct.configured) {
      clearState();
      if (baseCtx.isMailPwa) {
        setHeader(tr('Mail Bebest — Корпоративная почта'), `<div class="hdr-actions"><a class="btn sm" href="/">↗ ${esc(tr('Открыть Smart Tech PM'))}</a></div>`);
        viewEl.innerHTML = `
          <section class="panel wm-connect-card">
            <div class="hdr-actions">
              <img src="/mail-logo.svg" alt="" class="wm-pwa-hero-ico" aria-hidden="true">
              <div>
                <h3>Mail Bebest</h3>
                <p class="sub">${esc(tr('Корпоративная почта пока не подключена для этой учётной записи. Обратитесь к администратору или откройте Smart Tech PM.'))}</p>
              </div>
            </div>
            <div class="actions mt-12">
              <a class="btn primary" href="/">↗ ${esc(tr('Открыть Smart Tech PM'))}</a>
            </div>
          </section>`;
        return;
      }
      ctx.go?.('dashboard');
      return;
    }
    const picker = accounts.length > 1
      ? `<select class="wm-mail-picker" data-no-translate aria-label="${esc(tr('Почтовый ящик'))}">${accounts.map(a =>
        `<option value="${esc(a.accountId)}" ${a.accountId === accountId ? 'selected' : ''}>${esc(a.email)}</option>`
      ).join('')}</select>` : '';
    const wirePicker = () => viewEl.querySelector('.wm-mail-picker')?.addEventListener('change', event => {
      render(arg, baseCtx, event.target.value);
    });
    if (!ready(acct) || state.lastAuthError) {
      // An admin can repair or remove a mailbox while this panel is open. Check
      // the stored status only; never retry an unchanged failing login in a loop.
      activeRefreshInboxFn = async () => {
        if (!isCurrent()) return;
        try {
          const next = await api('GET', '/api/webmail/status');
          if (!isCurrent()) return;
          if (!next.enabled || !next.account?.configured || next.account.email !== acct.email ||
              (ready(next.account) && (!ready(acct) || next.account.connectedAt !== acct.connectedAt))) {
            clearState();
            return render(arg, baseCtx, accountId);
          }
        } catch (err) {
          if (isCurrent() && (err.status === 404 || err.status === 403)) {
            clearState();
            return render(arg, baseCtx, accountId);
          }
        }
      };
      viewEl.innerHTML = `
        <section class="panel wm-connect-card">
          ${picker}
          <h3>${esc(tr('Не удалось загрузить почтовый ящик'))}</h3>
          <p class="sub">${esc(tr('Администратор может удалённо проверить и восстановить параметры подключения для вашей учётной записи.'))}</p>
          <div class="actions">
            <button type="button" class="btn" data-mail-support>${esc(tr('Обратиться в поддержку'))}</button>
            <button type="button" class="btn primary" id="wmStripTestBtn">${esc(tr('Повторить'))}</button>
          </div>
        </section>`;
      wirePicker();
      viewEl.querySelector('[data-mail-support]').onclick = () => ctx.go?.('support');
      viewEl.querySelector('#wmStripTestBtn').onclick = async event => {
        const btn = event.currentTarget;
        btn.disabled = true;
        try {
          await api('POST', '/api/webmail/test', {});
          if (!isCurrent()) return;
          state.lastAuthError = '';
          render(arg, baseCtx, accountId);
        } catch (err) {
          if (isCurrent()) toast(tr('Не удалось загрузить почтовый ящик'), true);
        } finally {
          btn.disabled = false;
        }
      };
      return;
    }

    const openSettings = (initialTab = 'signature') => {
      openMailSettingsModal(state.status, ctx, {
        initialTab,
        onUpdated: nextSig => {
          state.status = { ...(state.status || {}), signature: nextSig };
          drawWorkspace();
        },
      });
    };
    const openCompose = (composeOpts = {}) => {
      window.SmartTechWebmailCompose?.openComposeModal({
        mode: 'new',
        myEmail: acct.email || statusResp.suggestedEmail,
        signature: state.status?.signature,
        onConfigureSignature: onUpdated => {
          openMailSettingsModal(state.status, ctx, {
            initialTab: 'signature',
            onUpdated: nextSig => {
              state.status = { ...(state.status || {}), signature: nextSig };
              onUpdated?.(nextSig);
              drawWorkspace();
            },
          });
        },
        onSent: () => loadMailboxData(true),
        ...composeOpts,
      }, ctx);
    };

    const renderShellHeader = () => {
      const glyph = path => `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${path}"/></svg>`;
      const action = (id, label, title, path, primary = false) => `<button type="button" class="btn sm${primary ? ' primary' : ''}" id="${id}" title="${esc(tr(title))}" aria-label="${esc(tr(title))}">${glyph(path)}<span>${esc(tr(label))}</span></button>`;
      const install = !document.documentElement.dataset.nativeApp && !offerWindows && baseCtx.isMailPwa && baseCtx.canInstallPwa?.()
        ? action('wmBtnInstallPwa', 'Установить Mail Bebest', 'Установить Mail Bebest', 'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4') : '';
      const isWinBrowser = /^Win/i.test(navigator.userAgentData?.platform || navigator.platform || '');
      const desktopJump = !document.documentElement.dataset.nativeApp && isWinBrowser && !baseCtx.isMailPwa
        ? `<a class="btn sm" id="wmBtnOpenDesktopApp" href="mailbebest://open" title="${esc(tr('Открыть в программе Mail Bebest (Windows)'))}" aria-label="${esc(tr('Открыть в программе Mail Bebest (Windows)'))}">${glyph('M4 5h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm5 14h6m-3-3v3')}<span>${esc(tr('Открыть в программе'))}</span></a>` : '';
      const pwaAction = document.documentElement.dataset.nativeApp ? '' : baseCtx.isMailPwa
        ? `<a class="btn sm wm-pm-jump" href="/" target="_blank" rel="noopener" title="${esc(tr('Открыть Smart Tech PM'))}" aria-label="${esc(tr('Открыть Smart Tech PM'))}">${glyph('M14 4h6v6m0-6L10 14m0-9H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5')}<span>Smart Tech PM</span></a>`
        : `<a class="btn sm" id="wmBtnOpenMailApp" href="/mail" target="_blank" rel="noopener" title="${esc(tr('Открыть отдельное приложение Mail Bebest (PWA)'))}"><img src="/mail-logo.svg" alt="" class="wm-pwa-ico" aria-hidden="true"><span>Mail Bebest</span></a>`;
      setHeader(baseCtx.isMailPwa ? 'Mail Bebest' : tr('Корпоративная почта'), `
        <div class="hdr-actions wm-actions">
          ${install}${desktopJump}${pwaAction}
          ${action('wmBtnRefresh', 'Обновить', 'Обновить письма', 'M20 10a8 8 0 1 0-1 7M20 4v6h-6')}
          ${action('wmBtnSettings', 'Настройки', 'Настройки почты', 'M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0m6 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0')}
          ${action('wmBtnCompose', 'Написать письмо', 'Написать письмо', 'm16 4 4 4M4 20l4-1L21 6l-4-4L4 15z', true)}
        </div>
      `);
      document.getElementById('wmBtnInstallPwa')?.addEventListener('click', () => baseCtx.installPwa?.());
      document.getElementById('wmBtnRefresh')?.addEventListener('click', () => loadMailboxData(true));
      document.getElementById('wmBtnSettings')?.addEventListener('click', () => openSettings('signature'));
      document.getElementById('wmBtnCompose')?.addEventListener('click', () => openCompose({ mode: 'new' }));
    };

    const drawWorkspace = (background = false) => {
      if (!isCurrent()) return;
      const patch = background && viewEl.querySelector('.wm-workspace');
      if (!patch) renderShellHeader();
      const totalPages = Math.max(1, Math.ceil((state.total || 0) / state.pageSize));
      const startNum = state.total ? ((state.page - 1) * state.pageSize + 1) : 0;
      const endNum = Math.min(state.total, state.page * state.pageSize);
      const displayFolder = window.SmartTechWebmailViewer?.folderDisplayName || (f => (typeof f === 'object' ? f.path : f));
      const { primary: primaryFolders, extraAliases, visibleFolders } = partitionFolders(state.folders, state.mailbox);
      const activeFolderObj = visibleFolders.find(f => f.path === state.mailbox) || state.mailbox;
      const activeUnseen = typeof activeFolderObj === 'object' ? Number(activeFolderObj.unseen || 0) : 0;
      const extraHasActive = extraAliases.some(f => f.path === state.mailbox);
      const showExtraFolders = state.extraFoldersOpen || extraHasActive;

      const rawMsgs = Array.isArray(state.messages) ? state.messages : [];
      const shownMsgs = rawMsgs.filter(m => {
        if (state.listFilter === 'unread') return !m.seen;
        if (state.listFilter === 'starred') return Boolean(m.flagged);
        return true;
      });
      const unreadLoaded = rawMsgs.filter(m => !m.seen).length;
      const starredLoaded = rawMsgs.filter(m => m.flagged).length;

      const markup = `
        <div class="wm-workspace ${state.mobilePane === 'view' && state.selectedUid ? 'is-mobile-view' : ''} ${state.foldersCollapsed ? 'is-folders-collapsed' : ''}">
          <div class="wm-sidebar" role="region" aria-label="${esc(tr('Папки почты'))}">
            <div class="wm-acct-pill">
              <div class="wm-acct-top">
                <span class="wm-inline-dot is-active" title="${esc(tr('Корпоративная почта активна'))}" aria-hidden="true"></span>
                ${picker || `<div class="wm-acct-email" data-no-translate title="${esc(acct.email || '')}">${esc(acct.email || '')}</div>`}
                <button type="button" class="wm-rail-icon-btn" id="wmRailTestBtn" title="${esc(tr('Проверить подключение'))}" aria-label="${esc(tr('Проверить подключение'))}">↻</button>
                <button type="button" class="wm-rail-icon-btn wm-rail-close-btn" id="wmBtnCloseFolders" title="${esc(tr('Скрыть панель папок'))}" aria-label="${esc(tr('Скрыть панель папок'))}" aria-expanded="true">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              </div>
              <div class="wm-acct-host sub" data-no-translate>${esc(acct.imapHost || statusResp.defaults?.imapHost || '')}</div>
              <button type="button" class="btn primary wm-rail-compose" id="wmRailCompose">+ ${esc(tr('Написать письмо'))}</button>
            </div>
            <nav class="wm-folders" aria-label="${esc(tr('Папки почты'))}">
              ${primaryFolders.map(f => `
                <button type="button" class="wm-folder-btn ${f.path === state.mailbox ? 'is-active' : ''}" data-wm-folder="${esc(f.path)}">
                  <span class="wm-folder-ico">${folderSvg(f)}</span>
                  <span class="wm-folder-name">${esc(displayFolder(f, tr, primaryFolders))}</span>
                  ${Number(f.unseen || 0) > 0 ? `<span class="wm-folder-count">${Number(f.unseen)}</span>` : ''}
                </button>
              `).join('')}
              ${extraAliases.length ? `
                <button type="button" class="wm-extra-folders-toggle" id="wmExtraFoldersToggle" aria-expanded="${showExtraFolders ? 'true' : 'false'}">
                  <span aria-hidden="true">${showExtraFolders ? '▾' : '▸'}</span>
                  <span>${esc(tr('Доп. папки'))} (${extraAliases.length})</span>
                </button>
                ${showExtraFolders ? extraAliases.map(f => `
                  <button type="button" class="wm-folder-btn wm-folder-sub ${f.path === state.mailbox ? 'is-active' : ''}" data-wm-folder="${esc(f.path)}">
                    <span class="wm-folder-ico">${folderSvg(f)}</span>
                    <span class="wm-folder-name">${esc(displayFolder(f, tr, visibleFolders))}</span>
                    <span class="wm-folder-count wm-folder-count-muted">${Number(f.unseen || f.total || 0)}</span>
                  </button>
                `).join('') : ''}
              ` : ''}
            </nav>
            ${offerWindows ? `
              <div class="wm-sidebar-foot wm-windows">
                <a href="/api/v1/webmail/windows/download" download="BebestPM-win.msi" title="Windows" aria-label="Windows" referrerpolicy="no-referrer">
                  <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M1 1h8.25v8.25H1zM10.75 1H19v8.25h-8.25zM1 10.75h8.25V19H1zM10.75 10.75H19V19h-8.25z"/></svg>
                </a>
              </div>` : ''}
          </div>

          <section class="wm-list-pane" aria-label="${esc(tr('Список писем'))}">
            ${state.foldersCollapsed ? `
              <div class="wm-collapsed-bar">
                <button type="button" class="wm-open-folders-btn" id="wmBtnOpenFolders" title="${esc(tr('Показать панель папок'))}" aria-expanded="false">
                  <span class="wm-folder-ico">${folderSvg(activeFolderObj)}</span>
                  <span class="wm-open-folders-lbl">${esc(tr('Папки'))}: <b>${esc(displayFolder(activeFolderObj, tr, primaryFolders))}</b></span>
                  ${activeUnseen > 0 ? `<span class="wm-folder-count">${activeUnseen}</span>` : ''}
                  <span class="wm-open-chev" aria-hidden="true">›</span>
                </button>
              </div>
            ` : ''}
            <form class="wm-search-bar" id="wmSearchForm">
              <input type="search" id="wmSearchInput" value="${esc(state.q)}" placeholder="${esc(tr('Поиск по теме или отправителю…'))}">
              <button type="submit" class="btn sm">${esc(tr('Найти'))}</button>
              ${state.q ? `<button type="button" class="btn sm" id="wmBtnClearSearch" title="${esc(tr('Сбросить'))}">×</button>` : ''}
            </form>
            <div class="wm-list-filters" role="tablist" aria-label="${esc(tr('Фильтр'))}">
              <button type="button" class="wm-filter-tab ${state.listFilter === 'all' ? 'is-active' : ''}" data-wm-lfilter="all">${esc(tr('Все'))}</button>
              <button type="button" class="wm-filter-tab ${state.listFilter === 'unread' ? 'is-active' : ''}" data-wm-lfilter="unread">${esc(tr('Непрочитанные'))}${unreadLoaded ? ` (${unreadLoaded})` : ''}</button>
              <button type="button" class="wm-filter-tab ${state.listFilter === 'starred' ? 'is-active' : ''}" data-wm-lfilter="starred">★ ${esc(tr('Важные'))}${starredLoaded ? ` (${starredLoaded})` : ''}</button>
            </div>
            <div class="wm-list-meta sub">
              <span><b>${esc(displayFolder(activeFolderObj, tr, state.folders))}</b> · ${Number(state.total || 0)}</span>
              ${state.total ? `<span>${startNum}–${endNum}</span>` : ''}
            </div>
            <div class="wm-msg-list" id="wmMsgList">
              ${shownMsgs.length ? shownMsgs.map(m => {
                const av = avatarForMsg(m);
                return `
                  <button type="button" class="wm-msg-item ${!m.seen ? 'is-unread' : ''} ${Number(state.selectedUid) === Number(m.uid) ? 'is-selected' : ''}" data-wm-uid="${Number(m.uid)}">
                    <span class="wm-avatar sm ${av.toneClass}" aria-hidden="true">${esc(av.initials)}</span>
                    <div class="wm-msg-content">
                      <div class="wm-msg-row1">
                        <span class="wm-msg-sender" data-no-translate>${esc(av.label)}</span>
                        <span class="wm-msg-date">${esc(fmtShortDate(m.dateIso, fmtDateTime))}</span>
                      </div>
                      <div class="wm-msg-row2">
                        <span class="wm-msg-subj" data-no-translate>${esc(m.subject || tr('(без темы)'))}</span>
                        <span class="wm-msg-badges">
                          ${m.hasAttachments ? `<span class="wm-msg-clip" title="${esc(tr('Вложения'))}" aria-label="${esc(tr('Вложения'))}">📎</span>` : ''}
                          ${m.flagged ? '<span class="wm-msg-star" aria-hidden="true">★</span>' : ''}
                        </span>
                      </div>
                    </div>
                  </button>
                `;
              }).join('') : `
                <div class="empty">
                  <div>${esc(tr(state.listFilter === 'unread' ? 'Нет непрочитанных писем' : (state.listFilter === 'starred' ? 'Нет отмеченных писем' : 'В этой папке пока нет писем')))}</div>
                  ${state.listFilter !== 'all' ? `<button type="button" class="btn sm mt-8" id="wmBtnFilterReset">${esc(tr('Показать всё'))}</button>` : ''}
                </div>
              `}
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

      if (patch) {
        // Keep the document, reader iframe and its scroll position alive as new mail arrives.
        const tpl = document.createElement('template');
        tpl.innerHTML = markup;
        const listTop = patch.querySelector('#wmMsgList').scrollTop;
        const search = patch.querySelector('#wmSearchInput').value;
        for (const selector of ['.wm-sidebar', '.wm-list-pane']) {
          patch.querySelector(selector).replaceWith(tpl.content.querySelector(selector));
        }
        patch.querySelector('#wmMsgList').scrollTop = listTop;
        patch.querySelector('#wmSearchInput').value = search;
      } else viewEl.innerHTML = markup;
      wirePicker();
      viewEl.querySelector('#wmRailCompose')?.addEventListener('click', () => openCompose({ mode: 'new' }));
      viewEl.querySelector('#wmBtnCloseFolders')?.addEventListener('click', () => {
        state.foldersCollapsed = true;
        writeCollapsedPref(currentUserId, true);
        drawWorkspace();
        viewEl.querySelector('#wmBtnOpenFolders')?.focus();
      });
      viewEl.querySelector('#wmBtnOpenFolders')?.addEventListener('click', () => {
        state.foldersCollapsed = false;
        writeCollapsedPref(currentUserId, false);
        drawWorkspace();
        viewEl.querySelector('#wmBtnCloseFolders')?.focus();
      });
      viewEl.querySelector('#wmExtraFoldersToggle')?.addEventListener('click', () => {
        state.extraFoldersOpen = !showExtraFolders;
        drawWorkspace();
      });

      viewEl.querySelectorAll('[data-wm-lfilter]').forEach(btn => {
        btn.onclick = () => {
          state.listFilter = btn.dataset.wmLfilter;
          drawWorkspace();
        };
      });
      viewEl.querySelector('#wmBtnFilterReset')?.addEventListener('click', () => {
        state.listFilter = 'all';
        drawWorkspace();
      });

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

      viewEl.querySelector('#wmRailTestBtn')?.addEventListener('click', async () => {
        const b = viewEl.querySelector('#wmRailTestBtn');
        if (b) b.disabled = true;
        try {
          const testRes = await api('POST', '/api/webmail/test', {});
          if (!isCurrent()) return;
          state.status = { ...(state.status || {}), account: testRes.account || acct };
          notifyMailStatusChange(ctx, state.status, { status: 'connected', active: true, connected: true, lastError: '' });
          toast(tr('IMAP и SMTP серверы успешно ответили и приняли авторизацию.'));
          drawWorkspace();
        } catch (err) {
          toast(err.message, true);
          notifyMailStatusChange(ctx, state.status, { status: err.status === 401 ? 'needs_reauth' : 'error', active: false, connected: false, lastError: err.message });
          if (err.status === 401) {
            state.lastAuthError = err.message;
            render(arg, baseCtx, accountId);
          }
        } finally {
          if (b) b.disabled = false;
        }
      });

      if (!patch) renderViewerPane();
    };

    const renderViewerPane = () => {
      const host = document.getElementById('wmViewPane');
      if (!host || !window.SmartTechWebmailViewer) return;
      const { visibleFolders } = partitionFolders(state.folders, state.mailbox);
      window.SmartTechWebmailViewer.renderMessage(host, {
        message: state.activeMessage,
        mailbox: state.mailbox,
        folders: visibleFolders,
        viewMode: state.viewMode,
        expanded: state.expandedReader,
        loading: state.loadingMsg,
        ctx,
        onComposeNew: () => openCompose({ mode: 'new' }),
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
        onReply: msg => openCompose({ mode: 'reply', message: msg }),
        onReplyAll: msg => openCompose({ mode: 'replyAll', message: msg }),
        onForward: msg => openCompose({ mode: 'forward', message: msg }),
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
          render(arg, baseCtx, accountId);
          return;
        }
        toast(err.message, true);
        drawWorkspace();
      }
    };

    let pending = false, sequence = 0;
    const loadMailboxData = async (refreshFlag = false, background = false) => {
      if (background && (pending || state.loadingMsg)) return;
      const request = ++sequence;
      pending = true;
      const current = () => isCurrent() && request === sequence;
      let checkingStatus = background;
      try {
        if (background) {
          const latest = await api('GET', '/api/webmail/status');
          if (!current()) return;
          checkingStatus = false;
          const identities = rows => JSON.stringify(rows.filter(a => a.configured).map(a => [a.accountId, a.email]));
          if (!latest.enabled || !latest.account?.configured || !ready(latest.account)
              || latest.account.email !== acct.email || latest.account.imapHost !== acct.imapHost
              || identities(latest.accounts || []) !== identities(accounts)) {
            return render(arg, baseCtx, accountId);
          }
          state.status = latest;
        }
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
        if (!current()) return;
        const folders = Array.isArray(fResp?.folders) ? fResp.folders : [];
        const rawList = Array.isArray(mResp?.messages) ? mResp.messages : (Array.isArray(mResp?.items) ? mResp.items : []);
        const total = Number(mResp?.total || 0);
        if (background && (state.loadingMsg || viewEl.contains(document.activeElement) &&
            document.activeElement.matches('input,select,textarea'))) return;
        if (background && viewEl.querySelector('.wm-workspace') && state.total === total
            && JSON.stringify(state.folders) === JSON.stringify(folders)
            && JSON.stringify(state.messages) === JSON.stringify(rawList)) return;
        state.lastAuthError = '';
        state.folders = folders;
        const inbox = state.folders.find(f => String(f.path || f.name || '').toLowerCase() === 'inbox');
        state.unreadInboxCount = Number(inbox?.unseen || 0);
        state.messages = rawList;
        state.total = total;
        notifyMailStatusChange(ctx, state.status, { status: 'connected', active: true, connected: true, lastError: '' });
        drawWorkspace(background);
      } catch (err) {
        if (!current()) return;
        if (background) {
          if (checkingStatus && err.status === 404 && accountId) {
            clearState();
            if (routeAccountId) return baseCtx.go('mail');
            return render(undefined, baseCtx, '', new Set([accountId]));
          }
          if (err.status === 403) {
            clearState();
            return render(arg, baseCtx, accountId);
          }
          // A transient sync failure must not replace an open message with an error panel.
          if (err.status !== 401) return;
        }
        const stCode = err.status === 401 ? 'needs_reauth' : 'error';
        notifyMailStatusChange(ctx, state.status, { status: stCode, active: false, connected: false, lastError: err.message });
        if (err.status === 401) {
          state.lastAuthError = err.message;
          render(arg, baseCtx, accountId);
          return;
        }
        toast(err.message, true);
        viewEl.innerHTML = `
          <section class="panel wm-connect-card">
            ${picker}
            <h3>${esc(tr('Не удалось загрузить почтовый ящик'))}</h3>
            <div class="alert-banner alert-bad mt-8">${esc(err.message)}</div>
            <div class="sub mt-8">${esc(tr('Администратор может удалённо проверить и восстановить параметры подключения для вашей учётной записи.'))}</div>
            <div class="actions mt-12">
              <button type="button" class="btn" id="wmErrRetry">↻ ${esc(tr('Повторить'))}</button>
            </div>
          </section>
        `;
        wirePicker();
        viewEl.querySelector('#wmErrRetry')?.addEventListener('click', () => loadMailboxData(true));
      } finally {
        if (request === sequence) pending = false;
      }
    };

    activeRefreshInboxFn = () => {
      if (isCurrent()) return loadMailboxData(false, true);
    };
    await loadMailboxData(false);
    if (isCurrent() && baseCtx.consumeAutoCompose?.()) {
      openCompose({ mode: 'new' });
    }
  }

  function mountPersonalSettingsCard(host, ctx) {
    if (!host) return;
    const mail = ctx.S?.me?.webmail;
    if (!mail?.enabled || !mail.configured) {
      host.replaceChildren();
      return;
    }
    const { esc, tr, go } = ctx;
    host.innerHTML = `
      <section class="panel">
        <div class="sec-panel-head">
          <div>
            <h2>${esc(tr('Корпоративная почта'))}</h2>
            <p class="sub" data-no-translate>${esc(mail.email || '')}</p>
          </div>
          <div class="hdr-actions">
            <a class="btn sm" href="/mail" title="${esc(tr('Открыть отдельное приложение Mail Bebest (PWA)'))}"><img src="/mail-logo.svg" alt="" class="wm-pwa-ico" aria-hidden="true"><span>Mail Bebest</span></a>
            <button type="button" class="btn sm primary" id="wmSetOpenMail">${esc(tr('Открыть почту'))}</button>
          </div>
        </div>
      </section>`;
    host.querySelector('#wmSetOpenMail').onclick = () => go('mail');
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

  function mountEmployeeMailEditor(host, targetUser, data, canManage, ctx, onUpdated, selected = '') {
    const { esc, tr } = ctx;
    const accounts = data.accounts || (data.account?.email ? [data.account] : []);
    const draw = id => {
      const adding = id === 'new';
      const account = adding ? {} : accounts.find(a => (a.accountId || '') === id) || data.account;
      const options = data.account?.email ? accounts : [data.account || {}, ...accounts];
      host.innerHTML = buildEmployeeMailEditorHtml({
        targetUser, account, defaults: data.defaults, canCpanel: data.canCpanel, canManage, adding,
      }, ctx);
      const form = host.querySelector('#wmAdmEmpForm');
      if (accounts.length) {
        form.querySelector('.wm-emp-head').insertAdjacentHTML('afterend', `
          <div class="wm-mail-accounts mt-12">
            <select class="wm-mail-picker" data-no-translate aria-label="${esc(tr('Почтовый ящик'))}">
              ${options.map(a => `<option value="${esc(a.accountId || '')}" ${(a.accountId || '') === id ? 'selected' : ''}>${esc(a.email || tr('Основной ящик'))}</option>`).join('')}
              ${adding ? `<option selected value="new">${esc(tr('Новый ящик'))}</option>` : ''}
            </select>
            ${canManage ? `<button type="button" class="btn sm" data-add-mail>${adding ? esc(tr('Отмена')) : '+ ' + esc(tr('Добавить ящик'))}</button>` : ''}
          </div>`);
        form.querySelector('.wm-mail-picker').onchange = e => draw(e.target.value);
        form.querySelector('[data-add-mail]')?.addEventListener('click', () => draw(adding ? '' : 'new'));
      }
      if (canManage) wireEmployeeMailEditor(host, targetUser, { ...data, account, adding }, ctx, { onUpdated });
    };
    draw(selected);
  }

  function buildEmployeeMailEditorHtml({ targetUser, account, defaults, canCpanel, canManage, adding }, ctx) {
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
            <input type="email" name="email" autocomplete="off" value="${esc(adding ? '' : row.email || targetUser.pmEmail || targetUser.email || '')}" ${canManage ? '' : 'readonly aria-readonly="true" class="ro-input"'} required>
          </label>
          <label class="full">${esc(row.configured ? tr('Пароль почтового ящика (оставьте пустым, чтобы не менять)') : tr('Пароль почтового ящика'))} ${row.configured ? '' : '*'}
            <input type="password" name="password" value="" ${canManage ? '' : 'disabled'} autocomplete="new-password" placeholder="${esc(tr('Пароль почтового ящика'))}">
          </label>
          <div class="full wm-discovery">
            <label class="wm-check-row">
              <input type="checkbox" name="autoServer" ${canManage ? 'checked' : ''} ${canManage ? '' : 'disabled'}>
              <span>${esc(tr('Определять серверы по адресу почты'))}</span>
            </label>
            <div class="sub" role="status" aria-live="polite" data-mail-hint></div>
            <div class="wm-detect-actions">
              <button type="button" class="btn sm" data-mail-retry hidden>${esc(tr('Повторить поиск'))}</button>
              <button type="button" class="btn sm" data-mail-company hidden>${esc(tr('Использовать серверы организации'))}</button>
              <button type="button" class="btn sm" data-mail-approve hidden></button>
            </div>
          </div>
        </div>
        <div class="fgrid mt-8" data-mail-servers>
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
        <details class="wm-mail-signature mt-12">
          <summary>${esc(tr('Подпись в письме'))}</summary>
          <div class="fgrid mt-8">
          <label>${esc(tr('Должность в подписи'))}
            <input type="text" name="signatureTitle" value="${esc(row.signatureTitle || targetUser.positionName || targetUser.title || '')}" ${canManage ? '' : 'readonly aria-readonly="true"'} maxlength="120" placeholder="${esc(targetUser.positionName || targetUser.title || 'Project Manager')}">
          </label>
          <div class="wm-port-pair">
            <label>${esc(tr('Телефон в подписи'))}
              <input type="text" name="signaturePhone" value="${esc(row.signaturePhone || '')}" ${canManage ? '' : 'readonly aria-readonly="true"'} maxlength="64" placeholder="+374 00 000000">
            </label>
            <label>${esc(tr('Язык подписи'))}
              <select name="signatureLang" ${canManage ? '' : 'disabled'}>
                <option value="auto" ${(row.signatureLang || 'auto') === 'auto' ? 'selected' : ''}>${esc(tr('Авто'))}</option>
                <option value="am" ${row.signatureLang === 'am' ? 'selected' : ''}>Հայերեն (AM)</option>
                <option value="ru" ${row.signatureLang === 'ru' ? 'selected' : ''}>Русский (RU)</option>
                <option value="en" ${row.signatureLang === 'en' ? 'selected' : ''}>English (EN)</option>
                <option value="none" ${row.signatureLang === 'none' ? 'selected' : ''}>${esc(tr('Без подписи'))}</option>
              </select>
            </label>
          </div>
          </div>
        </details>
        ${canManage ? `
          <label class="wm-check-row mt-8">
            <input type="checkbox" name="verifyNow" checked>
            <span>${esc(tr('Сразу проверить подключение к IMAP/SMTP'))}</span>
          </label>
          <div class="wm-repair-box mt-12" ${!row.configured && !canCpanel ? 'hidden' : ''}>
            <div class="wm-repair-head">
              <strong>🔧 ${esc(tr('Удалённое исправление и диагностика'))}</strong>
              <span class="sub">${esc(tr('Восстановление соединения сотрудника без его участия'))}</span>
            </div>
            <div class="actions mt-8">
              ${row.configured ? `<button type="button" class="btn sm" id="wmAdmEmpTest">↻ ${esc(tr('Проверить'))}</button>
              <button type="button" class="btn sm" id="wmAdmEmpAutoFix">🛠 ${esc(tr('Исправить удалённо'))}</button>
              <button type="button" class="btn sm" id="wmAdmEmpSyncDef">${esc(tr('Сбросить на сервер компании'))}</button>
              ${canCpanel ? `<button type="button" class="btn sm" id="wmAdmEmpSyncCp">🔑 ${esc(tr('Синхронизировать пароль с cPanel'))}</button>` : ''}
              ` : ''}
              ${canCpanel ? `<button type="button" class="btn sm" id="wmAdmEmpCpanel">⚡ ${esc(tr('Создать в cPanel'))}</button>` : ''}
            </div>
          </div>
          <div id="wmEmpRepairLog" class="mt-8" hidden></div>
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

    const accountId = detailData.adding ? 'new' : detailData.account?.accountId || '';
    const endpoint = (suffix = '') => withAccount(`/api/admin/webmail/users/${uid}${suffix}`, accountId);
    const discovery = wireServerDiscovery(form, ctx, `/api/admin/webmail/users/${uid}/discover`, detailData);
    form.password.required = !detailData.account?.configured;
    form.verifyNow.onchange = () => {
      form.querySelector('#wmAdmEmpSave').textContent = tr(form.verifyNow.checked ? 'Сохранить и подключить' : 'Сохранить');
    };

    const collectFields = (includeSignature = false) => ({
      email: form.email.value.trim(),
      ...discovery.values(),
      ...(includeSignature && form.signatureTitle ? { signatureTitle: form.signatureTitle.value.trim() } : {}),
      ...(includeSignature && form.signaturePhone ? { signaturePhone: form.signaturePhone.value.trim() } : {}),
      ...(includeSignature && form.signatureLang ? { signatureLang: form.signatureLang.value } : {}),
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
      form.querySelectorAll('button, .wm-mail-picker, [name=autoServer], [name=email]').forEach(b => { b.disabled = busy; });
    };

    const notifyDiscoveryBlock = () => {
      const approveBtn = form.querySelector('[data-mail-approve]');
      if (approveBtn && !approveBtn.hidden) {
        toast(tr('Серверы найдены. Для подключения добавьте их в список разрешённых серверов организации.'), true);
        approveBtn.focus?.();
        return;
      }
      const hintText = form.querySelector('[data-mail-hint]')?.textContent?.trim();
      toast(hintText || tr('Не удалось определить серверы. Проверьте адрес или повторите поиск.'), true);
    };

    form.onsubmit = async ev => {
      ev.preventDefault();
      if (!form.reportValidity()) return;
      setBusy(true);
      try {
        if (!await discovery.ready()) {
          if (form.isConnected) notifyDiscoveryBlock();
          return;
        }
        if (!form.isConnected) return;
        if (!form.imapHost.value.trim() || !form.smtpHost.value.trim()) {
          toast(tr('Укажите серверы IMAP и SMTP'), true);
          return;
        }
        const payload = {
          ...collectFields(true),
          verifyNow: Boolean(form.verifyNow?.checked),
        };
        const res = await api('PUT', endpoint(), payload);
        if (!res.verified && payload.verifyNow) toast(tr(res.account?.lastError || 'Ошибка подключения'), true);
        else toast(res.verified ? tr('Почта сотрудника настроена и проверена') : tr('Почта сотрудника сохранена (предварительная настройка)'));
        onUpdated?.(res);
      } catch (err) {
        toast(tr(err.message), true);
        showRepairResult(false, tr(err.message || 'Ошибка подключения'), []);
      } finally {
        setBusy(false);
      }
    };

    const runRepair = async mode => {
      setBusy(true);
      try {
        if (mode === 'auto' && !await discovery.ready()) {
          if (form.isConnected) notifyDiscoveryBlock();
          return;
        }
        const res = await api('POST', endpoint('/repair'), { mode, ...collectFields() });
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
        const res = await api('POST', endpoint('/test'), {});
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
      if (!window.confirm(`${tr('Отключить')} ${detailData.account.email}?`)) return;
      setBusy(true);
      try {
        await api('DELETE', endpoint());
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
        const res = await api('POST', endpoint('/provision'), {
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

  async function renderEmployeeCardMailTab(host, targetUser, ctx, selected = '') {
    if (!host || !targetUser) return;
    const { api, esc, tr, canActorManageSecurity } = ctx;
    if (!ctx.isSuperAdmin?.()) { host.replaceChildren(); return; }
    host.innerHTML = `<div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div>`;
    try {
      const data = await api('GET', `/api/admin/webmail/users/${Number(targetUser.id)}`);
      const canManage = !canActorManageSecurity || canActorManageSecurity({ id: Number(targetUser.id), access: data.user?.access || targetUser.access });
      mountEmployeeMailEditor(host, data.user || targetUser, data, canManage, ctx, async res => {
        await renderEmployeeCardMailTab(host, targetUser, ctx, res?.account?.accountId || '');
        ctx.onUpdated?.();
      }, selected);
    } catch (err) {
      host.innerHTML = `<div class="alert-banner alert-bad">${esc(err.message)}</div>`;
    }
  }

  function openAdminEmployeeMailModal(targetUser, ctx, { onSaved } = {}) {
    if (!ctx.isSuperAdmin?.()) return;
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
      mountEmployeeMailEditor(mount, data.user || targetUser, data, canManage, ctx, () => {
        if (dlg.open) dlg.close();
        onSaved?.();
      });
    }).catch(err => {
      dlg.innerHTML = `<div class="wm-modal-form"><div class="empty">${esc(err.message)}</div></div>`;
    });
  }

  async function renderAdminDirectoryPage(host, ctx) {
    if (!host) return;
    const { api, toast, esc, tr, fmtDateTime, isCurrent, canActorManageSecurity, go, isSuperAdmin } = ctx;
    if (!ctx.isSuperAdmin?.()) {
      host.innerHTML = `<section class="panel empty">${esc(tr('Недостаточно прав доступа'))}</section>`;
      return;
    }

    const dirFilter = { q: '', status: 'all', lastReport: null };

    const notifBadgeHtml = ns => {
      if (!ns) return '';
      if (!ns.enabled || ns.notifyMail === false) {
        return `<span class="badge b-mute">${esc(tr('Уведомления выкл.'))}</span>`;
      }
      if (Number(ns.webPushCount || 0) > 0 || ns.mobileRegistered) {
        return `<span class="badge b-ok">🔔 ${esc(tr('Push активен'))}</span>`;
      }
      return `<span class="badge b-warn">🔔 ${esc(tr('В приложении'))}</span>`;
    };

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
                ${isSuperAdmin?.() ? `<button type="button" class="btn sm" id="wmDirSigStudioBtn">✒ ${esc(tr('Шаблон подписи'))}</button>` : ''}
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
                          ${a.notifStatus ? `<div class="mt-4">${notifBadgeHtml(a.notifStatus)}</div>` : ''}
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

      host.querySelector('#wmDirSigStudioBtn')?.addEventListener('click', () => {
        openAdminSignatureTemplateModal(ctx, { onSaved: () => reload() });
      });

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
    if (!ctx.isSuperAdmin?.()) return;
    host.innerHTML = `<section class="panel"><div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></section>`;
    try {
      const data = await api('GET', '/api/admin/webmail/settings');
      if (typeof isCurrent === 'function' && !isCurrent()) return;
      const sys = data.settings || {};
      const companyMailbox = data.companyMailbox || {};
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      const superMode = Boolean(isSuperAdmin?.());
      const studioState = createStudioState(sys);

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
                <label class="wm-check-row full">
                  <input type="checkbox" name="mailNotifyEnabled" ${sys.mailNotifyEnabled !== false ? 'checked' : ''}>
                  <span>${esc(tr('Отправлять уведомления о новой почте в приложение и на компьютер (Mail → App)'))}</span>
                </label>
                <label class="wm-check-row full">
                  <input type="checkbox" name="forceNotifications" ${sys.forceNotifications !== false ? 'checked' : ''}>
                  <span>${esc(tr('Требовать включение уведомлений у всех сотрудников'))}</span>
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
                <label>${esc(tr('Разрешённые хосты (через запятую)'))}
                  <input type="text" name="allowedHosts" value="${esc((sys.allowedHosts || []).join(', '))}" placeholder="mail.smarttechllc.am">
                </label>
                <label class="wm-check-row">
                  <input type="checkbox" name="allowCustomHost" ${sys.allowCustomHost ? 'checked' : ''}>
                  <span>${esc(tr('Разрешить серверы вне списка для настройки почты'))}</span>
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

              <div id="wmAdminSigStudioMount" class="wm-sig-studio-wrap mt-12"></div>

              <div class="actions mt-12">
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

          <details class="sec-expand mt-12" id="wmAdminCompanyBoxWrap" ${superMode ? '' : 'hidden'}>
            <summary>🤖 ${esc(tr('Общий почтовый ящик компании для MCP / Claude'))} ${companyMailbox.configured ? `<span class="badge b-ok">${esc(companyMailbox.email)}</span>` : `<span class="badge b-mute">${esc(tr('Не настроен'))}</span>`}</summary>
            ${superMode ? `
              <form id="wmAdminCompanyBoxForm" class="wm-admin-form mt-8" novalidate>
                <div class="fgrid">
                  <label class="wm-check-row full">
                    <input type="checkbox" name="enabled" ${companyMailbox.enabled ? 'checked' : ''}>
                    <span>${esc(tr('Подключить общий почтовый ящик компании к MCP (чтение цепочек, вложений и черновики)'))}</span>
                  </label>
                  <label>Email ${esc(tr('общего ящика'))}
                    <input type="email" name="email" value="${esc(companyMailbox.email || '')}" placeholder="info@smarttechllc.am">
                  </label>
                  <label>${esc(tr('Логин IMAP/SMTP (если отличается от Email)'))}
                    <input type="text" name="username" value="${esc(companyMailbox.username || '')}" placeholder="info@smarttechllc.am">
                  </label>
                  <label>${esc(tr('Отображаемое имя'))}
                    <input type="text" name="displayName" value="${esc(companyMailbox.displayName || 'SmartTech Company Mail')}">
                  </label>
                  <label>${esc(tr('Отдельный пароль приложения'))} ${companyMailbox.hasPassword ? `<span class="badge b-ok">${esc(tr('Сохранён (зашифрован)'))}</span>` : ''}
                    <input type="password" name="password" value="" placeholder="${esc(companyMailbox.hasPassword ? tr('Оставьте пустым, чтобы сохранить текущий пароль') : tr('Введите отдельный пароль приложения'))}" autocomplete="new-password">
                  </label>
                  <label>IMAP ${esc(tr('Сервер'))}
                    <input type="text" name="imapHost" value="${esc(companyMailbox.imapHost || sys.imapHost || 'mail.smarttechllc.am')}">
                  </label>
                  <div class="wm-port-pair">
                    <label>IMAP ${esc(tr('Порт'))}
                      <input type="number" name="imapPort" value="${Number(companyMailbox.imapPort || sys.imapPort || 993)}">
                    </label>
                    <label>${esc(tr('Защита'))}
                      <select name="imapSecurity">
                        <option value="tls" ${companyMailbox.imapSecurity === 'tls' ? 'selected' : ''}>TLS (993)</option>
                        <option value="starttls" ${companyMailbox.imapSecurity === 'starttls' ? 'selected' : ''}>STARTTLS (143)</option>
                      </select>
                    </label>
                  </div>
                  <label>SMTP ${esc(tr('Сервер'))}
                    <input type="text" name="smtpHost" value="${esc(companyMailbox.smtpHost || sys.smtpHost || 'mail.smarttechllc.am')}">
                  </label>
                  <div class="wm-port-pair">
                    <label>SMTP ${esc(tr('Порт'))}
                      <input type="number" name="smtpPort" value="${Number(companyMailbox.smtpPort || sys.smtpPort || 465)}">
                    </label>
                    <label>${esc(tr('Защита'))}
                      <select name="smtpSecurity">
                        <option value="tls" ${companyMailbox.smtpSecurity === 'tls' ? 'selected' : ''}>TLS (465)</option>
                        <option value="starttls" ${companyMailbox.smtpSecurity === 'starttls' ? 'selected' : ''}>STARTTLS (587)</option>
                      </select>
                    </label>
                  </div>
                  <label class="wm-check-row full">
                    <input type="checkbox" name="mcpSendEnabled" ${companyMailbox.mcpSendEnabled ? 'checked' : ''}>
                    <span>${esc(tr('Разрешить отправку писем через MCP (по умолчанию выключено)'))}</span>
                  </label>
                  <label class="wm-check-row full">
                    <input type="checkbox" name="mcpAllowPersonalMailboxes" ${companyMailbox.mcpAllowPersonalMailboxes ? 'checked' : ''}>
                    <span>${esc(tr('Разрешить подключение личных ящиков сотрудников в MCP (не рекомендуется; по умолчанию отключено)'))}</span>
                  </label>
                </div>
                <div class="actions mt-8">
                  <button type="submit" class="btn sm primary" id="wmAdminSaveCompanyBox">${esc(tr('Сохранить общий ящик'))}</button>
                  <button type="button" class="btn sm" id="wmAdminTestCompanyBox" ${companyMailbox.hasPassword ? '' : 'disabled'}>${esc(tr('Проверить'))}</button>
                </div>
              </form>
            ` : ''}
          </details>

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
      const sigMount = host.querySelector('#wmAdminSigStudioMount');
      if (sigMount) {
        sigMount.innerHTML = buildSignatureStudioHtml(sys, ctx, studioState);
        wireSignatureStudio(sigMount, sys, ctx, studioState, {});
      }
      const sysForm = host.querySelector('#wmAdminSysForm');
      if (sysForm) {
        sysForm.onsubmit = async ev => {
          ev.preventDefault();
          const btn = host.querySelector('#wmAdminSaveSys');
          btn.disabled = true;
          try {
            const payload = {
              enabled: Boolean(sysForm.enabled.checked),
              mailNotifyEnabled: Boolean(sysForm.mailNotifyEnabled?.checked),
              forceNotifications: Boolean(sysForm.forceNotifications?.checked),
              imapHost: sysForm.imapHost.value.trim(),
              imapPort: Number(sysForm.imapPort.value) || 993,
              imapSecurity: sysForm.imapSecurity.value,
              smtpHost: sysForm.smtpHost.value.trim(),
              smtpPort: Number(sysForm.smtpPort.value) || 465,
              smtpSecurity: sysForm.smtpSecurity.value,
              autoMode: 'auto_only',
              allowedHosts: sysForm.allowedHosts.value.trim(),
              allowCustomHost: Boolean(sysForm.allowCustomHost.checked),
              allowCustomEmail: false,
              cpanelUrl: sysForm.cpanelUrl.value.trim(),
              cpanelUser: sysForm.cpanelUser.value.trim(),
              ...(typeof studioState.buildSavePayload === 'function' ? studioState.buildSavePayload() : {}),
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

      const compForm = host.querySelector('#wmAdminCompanyBoxForm');
      if (compForm) {
        compForm.onsubmit = async ev => {
          ev.preventDefault();
          const btn = host.querySelector('#wmAdminSaveCompanyBox');
          btn.disabled = true;
          try {
            const payload = {
              enabled: Boolean(compForm.enabled.checked),
              email: compForm.email.value.trim(),
              username: compForm.username.value.trim(),
              displayName: compForm.displayName.value.trim(),
              imapHost: compForm.imapHost.value.trim(),
              imapPort: Number(compForm.imapPort.value) || 993,
              imapSecurity: compForm.imapSecurity.value,
              smtpHost: compForm.smtpHost.value.trim(),
              smtpPort: Number(compForm.smtpPort.value) || 465,
              smtpSecurity: compForm.smtpSecurity.value,
              mcpSendEnabled: Boolean(compForm.mcpSendEnabled.checked),
              mcpAllowPersonalMailboxes: Boolean(compForm.mcpAllowPersonalMailboxes.checked),
              verifyNow: Boolean(compForm.enabled.checked),
            };
            if (compForm.password.value) payload.password = compForm.password.value;
            await api('PUT', '/api/admin/webmail/company-mailbox', payload);
            toast(tr('Настройки общего почтового ящика компании сохранены'));
            mountAdminPanel(host, ctx);
          } catch (err) {
            toast(err.message, true);
          } finally {
            btn.disabled = false;
          }
        };
        host.querySelector('#wmAdminTestCompanyBox')?.addEventListener('click', async ev => {
          const b = ev.currentTarget;
          b.disabled = true;
          try {
            await api('POST', '/api/admin/webmail/company-mailbox/test', {});
            toast(tr('Общий почтовый ящик компании проверен: IMAP и SMTP работают'));
            mountAdminPanel(host, ctx);
          } catch (err) {
            toast(err.message, true);
          } finally {
            b.disabled = false;
          }
        });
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
    clearState: () => { renderVersion++; activeRefreshInboxFn = null; clearState(); },
    refreshActiveMailbox: () => activeRefreshInboxFn?.(),
    getUnreadCount,
    mountPersonalSettingsCard,
    mountAdminPanel,
    openAdminEmployeeMailModal,
    openMailSettingsModal,
    openSignatureModal,
    openAdminSignatureTemplateModal,
    renderEmployeeCardMailTab,
    renderAdminDirectoryPage,
  });
})();
