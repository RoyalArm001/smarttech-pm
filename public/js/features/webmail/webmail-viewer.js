'use strict';
/* Smart Tech PM — Built-in Corporate Webmail Message Viewer & Task Conversion */
(function initSmartTechWebmailViewer() {
  const AVATAR_TONES = 6;

  function fmtAddrs(list) {
    if (!Array.isArray(list) || !list.length) return '';
    return list
      .map(item => (item?.name ? `${item.name} <${item.address || ''}>` : String(item?.address || '')))
      .filter(Boolean)
      .join(', ');
  }

  function senderMeta(list, fallbackText = '?') {
    const first = Array.isArray(list) && list[0] ? list[0] : {};
    const name = String(first.name || '').trim();
    const address = String(first.address || '').trim();
    const label = name || address || String(fallbackText || '?');
    const cleanWords = label.replace(/<[^>]*>/g, '').trim().split(/[\s._@-]+/).filter(Boolean);
    let initials = '';
    if (cleanWords.length >= 2) {
      initials = `${cleanWords[0][0] || ''}${cleanWords[1][0] || ''}`;
    } else if (cleanWords.length === 1) {
      initials = cleanWords[0].slice(0, 2);
    }
    initials = (initials || '?').toUpperCase();
    let hash = 0;
    const seed = address || name || initials;
    for (let i = 0; i < seed.length; i++) {
      hash = ((hash * 31) + seed.charCodeAt(i)) | 0;
    }
    const toneClass = `tone-${Math.abs(hash) % AVATAR_TONES}`;
    return { name: name || address || '—', address, label, initials, toneClass };
  }

  function canonicalFolderRole(folderOrPath) {
    if (folderOrPath && typeof folderOrPath === 'object' && folderOrPath.role) {
      const r = String(folderOrPath.role).toLowerCase();
      if (['inbox', 'sent', 'drafts', 'trash', 'junk', 'archive', 'other'].includes(r)) {
        return r;
      }
    }
    const raw = String(folderOrPath && typeof folderOrPath === 'object' ? (folderOrPath.path || '') : (folderOrPath || 'INBOX'));
    const low = raw.toLowerCase();
    if (low === 'inbox') return 'inbox';
    if (low === 'sent' || low.startsWith('sent.') || low.endsWith('.sent') || low.endsWith('/sent') || low.includes('sent items') || low.includes('sent messages')) return 'sent';
    if (low === 'drafts' || low.endsWith('.drafts') || low.endsWith('/drafts') || low.includes('draft')) return 'drafts';
    if (low === 'trash' || low.endsWith('.trash') || low.endsWith('/trash') || low.includes('deleted') || low === 'bin') return 'trash';
    if (low === 'junk' || low === 'spam' || low.endsWith('.spam') || low.endsWith('.junk') || low.includes('junk email')) return 'junk';
    if (low === 'archive' || low === 'archives' || low.endsWith('.archive') || low.endsWith('/archive') || low.endsWith('.archives') || low.endsWith('/archives')) return 'archive';
    return 'other';
  }

  function folderBaseLabel(role, rawPath, tr) {
    if (role === 'inbox') return tr('Входящие');
    if (role === 'sent') return tr('Отправленные');
    if (role === 'drafts') return tr('Черновики');
    if (role === 'trash') return tr('Корзина');
    if (role === 'junk') return tr('Спам');
    if (role === 'archive') return tr('Архив писем');
    return String(rawPath || 'INBOX');
  }

  function shortMailboxSuffix(rawPath) {
    const raw = String(rawPath || '').trim();
    const stripped = raw.replace(/^INBOX[./]/i, '').trim();
    return stripped || raw;
  }

  function folderDisplayName(folderOrPath, tr, allFolders = []) {
    const raw = String(folderOrPath && typeof folderOrPath === 'object' ? (folderOrPath.path || folderOrPath.name || 'INBOX') : (folderOrPath || 'INBOX'));
    const role = canonicalFolderRole(folderOrPath);
    const baseLabel = folderBaseLabel(role, raw, tr);

    if (role === 'other' || !Array.isArray(allFolders) || allFolders.length < 2) {
      return baseLabel;
    }
    if (folderOrPath && typeof folderOrPath === 'object' && folderOrPath.isSecondaryAlias) {
      const suffix = shortMailboxSuffix(raw);
      return suffix && suffix.toLowerCase() !== baseLabel.toLowerCase() ? `${baseLabel} · ${suffix}` : `${baseLabel} · ${raw}`;
    }

    const peers = allFolders.filter(item => canonicalFolderRole(item) === role);
    if (peers.length <= 1) return baseLabel;

    // Pick a single canonical primary folder per role (shortest non-nested path first)
    const ranked = [...peers].sort((a, b) => {
      const aSec = Number(Boolean(typeof a === 'object' && a.isSecondaryAlias));
      const bSec = Number(Boolean(typeof b === 'object' && b.isSecondaryAlias));
      if (aSec !== bSec) return aSec - bSec;
      const pa = String(typeof a === 'object' ? (a.path || '') : a);
      const pb = String(typeof b === 'object' ? (b.path || '') : b);
      const aNested = /^inbox[./]/i.test(pa) ? 1 : 0;
      const bNested = /^inbox[./]/i.test(pb) ? 1 : 0;
      if (aNested !== bNested) return aNested - bNested;
      return pa.length - pb.length;
    });
    const primaryPath = String(typeof ranked[0] === 'object' ? (ranked[0].path || '') : ranked[0]);
    if (raw === primaryPath) return baseLabel;

    const suffix = shortMailboxSuffix(raw);
    return suffix && suffix.toLowerCase() !== baseLabel.toLowerCase() ? `${baseLabel} · ${suffix}` : `${baseLabel} · ${raw}`;
  }

  function createTaskModal({ msg, mailbox, ctx, onCreated }) {
    const { api, toast, esc, tr, fmtBytes, editTask } = ctx;
    const dlg = document.createElement('dialog');
    dlg.className = 'wm-dlg wm-task-dlg';
    const attachments = Array.isArray(msg.attachments) ? msg.attachments.filter(a => !a.inline) : [];

    dlg.innerHTML = `
      <form class="wm-modal-form" novalidate>
        <h2>${esc(tr('Создать задачу из письма'))}</h2>
        <div class="sub wm-task-sub">${esc(tr('Тема и текст письма будут перенесены в форму новой задачи. Выбранные вложения сохранятся в защищённое хранилище SmartTech PM.'))}</div>
        <div class="wm-task-preview">
          <div><b>${esc(msg.subject || tr('(без темы)'))}</b></div>
          <div class="sub">${esc(tr('От'))}: ${esc(fmtAddrs(msg.from) || '—')}</div>
        </div>
        ${attachments.length ? `
          <div class="wm-task-att-head">${esc(tr('Вложения для переноса в задачу'))}</div>
          <div class="wm-task-att-list">
            ${attachments.map(a => `
              <label class="wm-check-row">
                <input type="checkbox" name="wmTaskAtt" value="${Number(a.index)}" checked>
                <span class="wm-check-name" data-no-translate>${esc(a.filename || 'file')}</span>
                <span class="sub">${esc(fmtBytes(a.sizeBytes || 0))}</span>
              </label>
            `).join('')}
          </div>
        ` : `<div class="sub mt-8">${esc(tr('В письме нет вложений.'))}</div>`}
        <div class="actions mt-12">
          <button type="button" class="btn" data-wm-cancel>${esc(tr('Отмена'))}</button>
          <button type="submit" class="btn primary" id="wmCreateTaskConfirm">${esc(tr('Продолжить к задаче'))}</button>
        </div>
      </form>
    `;

    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    window.SmartTechDialog?.ensureCloseButton(dlg);
    dlg.querySelector('[data-wm-cancel]').onclick = () => dlg.close();

    const form = dlg.querySelector('form');
    let busy = false;
    form.onsubmit = async ev => {
      ev.preventDefault();
      if (busy) return;
      busy = true;
      const btn = dlg.querySelector('#wmCreateTaskConfirm');
      const origLabel = btn.textContent;
      btn.disabled = true;
      btn.textContent = tr('Подготовка…');
      try {
        const attachmentIndexes = Array.from(dlg.querySelectorAll('input[name="wmTaskAtt"]:checked'))
          .map(el => Number(el.value))
          .filter(n => Number.isInteger(n) && n >= 0);
        const res = await api('POST', `/api/webmail/messages/${Number(msg.uid)}/prepare-task`, {
          mailbox,
          attachmentIndexes,
        });
        dlg.close();
        if (typeof onCreated === 'function') onCreated(res);
        editTask(null, {
          title: res.title || msg.subject || tr('Задача из письма'),
          description: res.description || msg.text || '',
          duplicateAttachments: {
            directFiles: Array.isArray(res.files) ? res.files : [],
          },
        });
      } catch (err) {
        toast(err.message || tr('Не удалось подготовить задачу'), true);
        busy = false;
        btn.disabled = false;
        btn.textContent = origLabel;
      }
    };

    dlg.showModal();
  }

  function svgIcon(name) {
    const common = 'width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
    if (name === 'reply') return `<svg ${common}><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>`;
    if (name === 'replyAll') return `<svg ${common}><polyline points="7 14 2 9 7 4"/><polyline points="12 14 7 9 12 4"/><path d="M22 20v-7a4 4 0 0 0-4-4H7"/></svg>`;
    if (name === 'forward') return `<svg ${common}><polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 0 1 4-4h12"/></svg>`;
    if (name === 'trash') return `<svg ${common}><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
    if (name === 'starFill') return `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
    if (name === 'star') return `<svg ${common}><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
    if (name === 'expand') return `<svg ${common}><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>`;
    if (name === 'collapse') return `<svg ${common}><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>`;
    if (name === 'task') return `<svg ${common}><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 12l2 2 4-4"/></svg>`;
    if (name === 'mailHero') return `<svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3.5 7l8.5 6 8.5-6"/></svg>`;
    return '';
  }

  function renderMessage(host, opts) {
    const {
      message: msg,
      mailbox,
      folders = [],
      viewMode = 'html',
      expanded = false,
      loading = false,
      ctx,
      onReply,
      onReplyAll,
      onForward,
      onToggleStar,
      onToggleRead,
      onMove,
      onDelete,
      onReloadImages,
      onToggleMode,
      onToggleExpand,
      onBackMobile,
      onComposeNew,
    } = opts;
    const { esc, tr, fmtDateTime, fmtBytes, toast, hasPerm, isAdmin } = ctx;

    if (loading) {
      host.innerHTML = `<div class="wm-empty-pane" aria-busy="true">${esc(tr('Загрузка письма…'))}</div>`;
      return;
    }

    if (!msg) {
      host.innerHTML = `
        <div class="wm-empty-pane">
          <div class="wm-empty-icon">${svgIcon('mailHero')}</div>
          <div class="wm-empty-title">${esc(tr('Выберите письмо для просмотра'))}</div>
          <div class="sub">${esc(tr('Нажмите на любое письмо слева или напишите новое сообщение.'))}</div>
          ${typeof onComposeNew === 'function' ? `<button type="button" class="btn sm primary mt-8" id="wmEmptyComposeBtn">+ ${esc(tr('Написать письмо'))}</button>` : ''}
        </div>
      `;
      host.querySelector('#wmEmptyComposeBtn')?.addEventListener('click', () => onComposeNew());
      return;
    }

    const fromMeta = senderMeta(msg.from);
    const fromStr = fmtAddrs(msg.from) || '—';
    const toStr = fmtAddrs(msg.to) || '—';
    const ccStr = fmtAddrs(msg.cc);
    const canCreateTask = Boolean(hasPerm?.('tasks_manage') || isAdmin?.());
    const moveTargets = (Array.isArray(folders) ? folders : []).filter(f => f && f.path && f.path !== mailbox);
    const isTrash = /trash|deleted|корзин/i.test(mailbox);
    const hasHtml = Boolean(msg.hasHtml && msg.htmlUrl);
    const activeMode = hasHtml && viewMode !== 'text' ? 'html' : 'text';
    const atts = Array.isArray(msg.attachments) ? msg.attachments : [];
    // Hide inline CID signature logos from the attachment chips bar — they render inside the email HTML body.
    const visibleAtts = atts.filter(a => !a.inline);
    const canPreview = a => Boolean(window.SmartTechFilePreview?.kind?.(a.mimeType, a.filename));

    host.innerHTML = `
      <div class="wm-reader-wrap ${expanded ? 'is-expanded' : ''}">
        <div class="wm-reader-toolbar">
          <div class="wm-reader-toolbar-left">
            <button type="button" class="btn sm wm-mobile-only" id="wmBtnMobileBack">← ${esc(tr('К списку'))}</button>
            <button type="button" class="btn sm wm-ico-btn ${msg.flagged ? 'wm-star-on' : ''}" id="wmBtnStar" title="${esc(tr(msg.flagged ? 'Снять отметку' : 'Отметить важным'))}" aria-label="${esc(tr(msg.flagged ? 'Снять отметку' : 'Отметить важным'))}">${svgIcon(msg.flagged ? 'starFill' : 'star')}</button>
            <button type="button" class="btn sm" id="wmBtnToggleSeen" title="${esc(tr(msg.seen ? 'Отметить непрочитанным' : 'Отметить прочитанным'))}">${esc(tr(msg.seen ? 'Непрочитано' : 'Прочитано'))}</button>
            ${moveTargets.length ? `
              <select class="wm-move-select" id="wmMoveSelect" aria-label="${esc(tr('Переместить в папку'))}">
                <option value="">${esc(tr('Переместить в…'))}</option>
                ${moveTargets.map(f => `<option value="${esc(f.path)}">${esc(folderDisplayName(f, tr, folders))}</option>`).join('')}
              </select>
            ` : ''}
            <button type="button" class="btn sm wm-ico-btn danger-outline" id="wmBtnDeleteMsg" title="${esc(tr(isTrash ? 'Удалить навсегда' : 'В корзину'))}" aria-label="${esc(tr(isTrash ? 'Удалить навсегда' : 'В корзину'))}">${svgIcon('trash')}</button>
          </div>
          <div class="wm-reader-toolbar-right">
            <button type="button" class="btn sm" id="wmBtnReply">${svgIcon('reply')} <span>${esc(tr('Ответить'))}</span></button>
            <button type="button" class="btn sm" id="wmBtnReplyAll">${svgIcon('replyAll')} <span>${esc(tr('Ответить всем'))}</span></button>
            <button type="button" class="btn sm" id="wmBtnForward">${svgIcon('forward')} <span>${esc(tr('Переслать'))}</span></button>
            ${canCreateTask ? `<button type="button" class="btn sm primary" id="wmBtnToTask">${svgIcon('task')} <span>${esc(tr('Создать задачу из письма'))}</span></button>` : ''}
            <button type="button" class="btn sm wm-ico-btn wm-desktop-only" id="wmBtnExpand" title="${esc(tr(expanded ? 'Обычный вид' : 'На весь экран'))}" aria-label="${esc(tr(expanded ? 'Обычный вид' : 'На весь экран'))}">${svgIcon(expanded ? 'collapse' : 'expand')}</button>
          </div>
        </div>

        <div class="wm-reader-head">
          <h3 class="wm-reader-subject" data-no-translate>${esc(msg.subject || tr('(без темы)'))}</h3>
          <div class="wm-reader-sender-row">
            <span class="wm-avatar ${fromMeta.toneClass}" aria-hidden="true">${esc(fromMeta.initials)}</span>
            <div class="wm-reader-sender-main">
              <div class="wm-reader-from-line">
                <b data-no-translate>${esc(fromStr)}</b>
                <span class="wm-reader-date sub">${msg.dateIso ? esc(fmtDateTime(msg.dateIso)) : '—'}</span>
              </div>
              <div class="wm-reader-addr-line sub">
                <span>${esc(tr('Кому'))}:</span> <span data-no-translate>${esc(toStr)}</span>
                ${ccStr ? ` · <span>${esc(tr('Копия'))}:</span> <span data-no-translate>${esc(ccStr)}</span>` : ''}
              </div>
            </div>
          </div>
        </div>

        ${(Number(msg.blockedImages || 0) > 0 || (hasHtml && msg.text)) ? `
          <div class="wm-reader-banners">
            ${Number(msg.blockedImages || 0) > 0 ? `
              <div class="wm-info-bar">
                <span>🖼 ${esc(tr('Внешние изображения скрыты в целях безопасности'))} (${Number(msg.blockedImages)})</span>
                <button type="button" class="btn sm" id="wmBtnShowImages">${esc(tr('Показать изображения'))}</button>
              </div>
            ` : ''}
            ${hasHtml && msg.text ? `
              <div class="wm-mode-switch" role="group" aria-label="${esc(tr('Формат просмотра'))}">
                <button type="button" class="btn sm ${activeMode === 'html' ? 'primary' : ''}" data-wm-mode="html">HTML</button>
                <button type="button" class="btn sm ${activeMode === 'text' ? 'primary' : ''}" data-wm-mode="text">${esc(tr('Текст'))}</button>
              </div>
            ` : ''}
          </div>
        ` : ''}

        ${visibleAtts.length ? `
          <div class="wm-att-box">
            <div class="wm-att-title">📎 ${esc(tr('Вложения'))} (${visibleAtts.length})</div>
            <div class="wm-att-chips">
              ${visibleAtts.map(a => `
                <div class="wm-att-chip">
                  <div class="wm-att-info">
                    <span class="wm-att-name" data-no-translate title="${esc(a.filename)}">${esc(a.filename)}</span>
                    <span class="sub">${esc(fmtBytes(a.sizeBytes || 0))}</span>
                  </div>
                  <div class="wm-att-actions">
                    ${canPreview(a) ? `<button type="button" class="btn sm" data-wm-att-preview="${Number(a.index)}">${esc(tr('Просмотр'))}</button>` : ''}
                    <a class="btn sm" href="${esc(a.downloadUrl)}" download rel="noopener">${esc(tr('Скачать'))}</a>
                  </div>
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}

        <div class="wm-reader-body">
          ${activeMode === 'html'
            ? `<div class="wm-iframe-shell">
                 <div class="wm-iframe-loading" id="wmIframeLoading">${esc(tr('Отрисовка письма…'))}</div>
                 <iframe class="wm-iframe" id="wmBodyFrame" sandbox="" referrerpolicy="no-referrer" title="${esc(msg.subject || tr('Текст письма'))}" src="${esc(msg.htmlUrl)}"></iframe>
               </div>`
            : `<pre class="wm-plain-body" data-no-translate>${esc(msg.text || tr('(Пустое сообщение)'))}</pre>`
          }
        </div>
      </div>
    `;

    const frame = host.querySelector('#wmBodyFrame');
    if (frame) {
      frame.addEventListener('load', () => {
        const loader = host.querySelector('#wmIframeLoading');
        if (loader) loader.hidden = true;
      });
    }

    host.querySelector('#wmBtnMobileBack')?.addEventListener('click', () => onBackMobile?.());
    host.querySelector('#wmBtnStar')?.addEventListener('click', () => onToggleStar?.(msg));
    host.querySelector('#wmBtnToggleSeen')?.addEventListener('click', () => onToggleRead?.(msg));
    host.querySelector('#wmBtnDeleteMsg')?.addEventListener('click', () => onDelete?.(msg, isTrash));
    host.querySelector('#wmBtnReply')?.addEventListener('click', () => onReply?.(msg));
    host.querySelector('#wmBtnReplyAll')?.addEventListener('click', () => onReplyAll?.(msg));
    host.querySelector('#wmBtnForward')?.addEventListener('click', () => onForward?.(msg));
    host.querySelector('#wmBtnShowImages')?.addEventListener('click', () => onReloadImages?.(msg));
    host.querySelector('#wmBtnExpand')?.addEventListener('click', () => onToggleExpand?.());

    const moveSel = host.querySelector('#wmMoveSelect');
    if (moveSel) {
      moveSel.onchange = () => {
        const target = moveSel.value;
        if (target) onMove?.(msg, target);
      };
    }

    host.querySelectorAll('[data-wm-mode]').forEach(btn => {
      btn.addEventListener('click', () => onToggleMode?.(btn.dataset.wmMode));
    });

    host.querySelectorAll('[data-wm-att-preview]').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.wmAttPreview);
        const att = visibleAtts.find(a => Number(a.index) === idx);
        if (!att) return;
        if (!window.SmartTechFilePreview?.open) {
          toast(tr('Просмотрщик файлов недоступен'), true);
          return;
        }
        window.SmartTechFilePreview.open({
          name: att.filename,
          url: `${att.downloadUrl}&inline=1`,
          downloadUrl: att.downloadUrl,
          sizeBytes: att.sizeBytes,
          mimeType: att.mimeType,
        });
      });
    });

    host.querySelector('#wmBtnToTask')?.addEventListener('click', () => {
      createTaskModal({ msg, mailbox, ctx });
    });
  }

  window.SmartTechWebmailViewer = Object.freeze({
    renderMessage,
    openCreateTaskModal: createTaskModal,
    folderDisplayName,
    fmtAddrs,
    senderMeta,
  });
})();
