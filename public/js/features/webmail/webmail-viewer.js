'use strict';
/* Smart Tech PM — Built-in Corporate Webmail Message Viewer & Task Conversion */
(function initSmartTechWebmailViewer() {
  function fmtAddrs(list) {
    if (!Array.isArray(list) || !list.length) return '';
    return list
      .map(item => (item?.name ? `${item.name} <${item.address || ''}>` : String(item?.address || '')))
      .filter(Boolean)
      .join(', ');
  }

  function folderDisplayName(mailbox, tr) {
    const raw = String(mailbox || 'INBOX');
    const low = raw.toLowerCase();
    if (low === 'inbox') return tr('Входящие');
    if (low === 'sent' || low.endsWith('.sent') || low.endsWith('/sent')) return tr('Отправленные');
    if (low === 'drafts' || low.endsWith('.drafts') || low.endsWith('/drafts')) return tr('Черновики');
    if (low === 'trash' || low.endsWith('.trash') || low.endsWith('/trash')) return tr('Корзина');
    if (low === 'junk' || low === 'spam' || low.endsWith('.spam') || low.endsWith('.junk')) return tr('Спам');
    if (low === 'archive' || low.endsWith('.archive') || low.endsWith('/archive')) return tr('Архив');
    return raw;
  }

  function createTaskModal({ msg, mailbox, ctx, onCreated }) {
    const { api, toast, esc, tr, fmtBytes, editTask } = ctx;
    const dlg = document.createElement('dialog');
    dlg.className = 'wm-dlg wm-task-dlg';
    const attachments = Array.isArray(msg.attachments) ? msg.attachments.filter(a => !a.inline || a.filename) : [];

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
    } = opts;
    const { esc, tr, fmtDateTime, fmtBytes, toast, hasPerm, isAdmin } = ctx;

    if (loading) {
      host.innerHTML = `<div class="wm-empty-pane" aria-busy="true">${esc(tr('Загрузка письма…'))}</div>`;
      return;
    }

    if (!msg) {
      host.innerHTML = `
        <div class="wm-empty-pane">
          <div class="wm-empty-icon" aria-hidden="true">✉</div>
          <div class="wm-empty-title">${esc(tr('Выберите письмо для просмотра'))}</div>
          <div class="sub">${esc(tr('Нажмите на любое письмо слева или напишите новое сообщение.'))}</div>
        </div>
      `;
      return;
    }

    const fromStr = fmtAddrs(msg.from) || '—';
    const toStr = fmtAddrs(msg.to) || '—';
    const ccStr = fmtAddrs(msg.cc);
    const canCreateTask = Boolean(hasPerm?.('tasks_manage') || isAdmin?.());
    const moveTargets = (Array.isArray(folders) ? folders : []).filter(f => f && f.path && f.path !== mailbox);
    const isTrash = /trash|корзин/i.test(mailbox);
    const hasHtml = Boolean(msg.hasHtml && msg.htmlUrl);
    const activeMode = hasHtml && viewMode !== 'text' ? 'html' : 'text';
    const atts = Array.isArray(msg.attachments) ? msg.attachments : [];
    const visibleAtts = atts.filter(a => !a.inline || a.filename);
    const canPreview = a => Boolean(window.SmartTechFilePreview?.kind?.(a.mimeType, a.filename));

    host.innerHTML = `
      <div class="wm-reader-wrap ${expanded ? 'is-expanded' : ''}">
        <div class="wm-reader-toolbar">
          <div class="wm-reader-toolbar-left">
            <button type="button" class="btn sm wm-mobile-only" id="wmBtnMobileBack">← ${esc(tr('К списку'))}</button>
            <button type="button" class="btn sm ${msg.flagged ? 'wm-star-on' : ''}" id="wmBtnStar" title="${esc(tr(msg.flagged ? 'Снять отметку' : 'Отметить важным'))}">${msg.flagged ? '★' : '☆'}</button>
            <button type="button" class="btn sm" id="wmBtnToggleSeen" title="${esc(tr(msg.seen ? 'Отметить непрочитанным' : 'Отметить прочитанным'))}">${esc(tr(msg.seen ? 'Непрочитано' : 'Прочитано'))}</button>
            ${moveTargets.length ? `
              <select class="wm-move-select" id="wmMoveSelect" aria-label="${esc(tr('Переместить в папку'))}">
                <option value="">${esc(tr('Переместить в…'))}</option>
                ${moveTargets.map(f => `<option value="${esc(f.path)}">${esc(folderDisplayName(f.path, tr))}</option>`).join('')}
              </select>
            ` : ''}
            <button type="button" class="btn sm danger-outline" id="wmBtnDeleteMsg" title="${esc(tr(isTrash ? 'Удалить навсегда' : 'В корзину'))}">🗑</button>
          </div>
          <div class="wm-reader-toolbar-right">
            <button type="button" class="btn sm" id="wmBtnReply">↩ ${esc(tr('Ответить'))}</button>
            <button type="button" class="btn sm" id="wmBtnReplyAll">↩ ${esc(tr('Ответить всем'))}</button>
            <button type="button" class="btn sm" id="wmBtnForward">↪ ${esc(tr('Переслать'))}</button>
            ${canCreateTask ? `<button type="button" class="btn sm primary" id="wmBtnToTask">+ ${esc(tr('Создать задачу из письма'))}</button>` : ''}
            <button type="button" class="btn sm wm-desktop-only" id="wmBtnExpand" title="${esc(tr(expanded ? 'Обычный вид' : 'На весь экран'))}">${expanded ? '⤡' : '⤢'}</button>
          </div>
        </div>

        <div class="wm-reader-head">
          <h3 class="wm-reader-subject" data-no-translate>${esc(msg.subject || tr('(без темы)'))}</h3>
          <div class="wm-reader-meta-grid">
            <div><span class="sub">${esc(tr('От'))}:</span> <b data-no-translate>${esc(fromStr)}</b></div>
            <div><span class="sub">${esc(tr('Кому'))}:</span> <span data-no-translate>${esc(toStr)}</span></div>
            ${ccStr ? `<div><span class="sub">${esc(tr('Копия'))}:</span> <span data-no-translate>${esc(ccStr)}</span></div>` : ''}
            <div><span class="sub">${esc(tr('Дата'))}:</span> <span>${msg.dateIso ? esc(fmtDateTime(msg.dateIso)) : '—'}</span></div>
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
  });
})();
