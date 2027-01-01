'use strict';
/* Smart Tech PM — Built-in Corporate Webmail Compose / Reply / Forward Modal */
(function initSmartTechWebmailCompose() {
  const MAX_ATTACHMENTS = 10;
  const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
  const SIG_LANG_CHOICES = [
    { id: 'auto', labelKey: 'Авто' },
    { id: 'am', raw: 'Հայ' },
    { id: 'ru', raw: 'Рус' },
    { id: 'en', raw: 'Eng' },
    { id: 'none', labelKey: 'Без подписи' },
  ];

  function fmtAddr(a) {
    if (!a) return '';
    const email = String(a.address || '').trim();
    const name = String(a.name || '').trim();
    if (!email) return '';
    return name ? `${name} <${email}>` : email;
  }

  function normEmail(raw) {
    const s = String(raw || '').trim().toLowerCase();
    const m = s.match(/<([^<>@\s]+@[^<>@\s]+)>/);
    return m ? m[1] : s;
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const str = String(reader.result || '');
        const comma = str.indexOf(',');
        resolve(comma >= 0 ? str.slice(comma + 1) : str);
      };
      reader.onerror = () => reject(new Error('File read error'));
      reader.readAsDataURL(file);
    });
  }

  function resolveConcreteSigLang(choice, sigCfg, ctxLang) {
    if (!sigCfg || sigCfg.enabled === false) return 'none';
    if (choice === 'none') return 'none';
    if (['am', 'ru', 'en'].includes(choice)) return choice;
    if (['am', 'ru', 'en'].includes(sigCfg.effectiveLang)) return sigCfg.effectiveLang;
    if (['am', 'ru', 'en'].includes(sigCfg.defaultLang)) return sigCfg.defaultLang;
    const ui = String(ctxLang || '').toLowerCase();
    if (ui === 'hy' || ui === 'am') return 'am';
    if (ui === 'ru' || ui === 'en') return ui;
    return 'am';
  }

  function buildInitialDraft(opts, tr) {
    const { mode = 'new', message: msg = null, myEmail = '' } = opts || {};
    const myNorm = normEmail(myEmail);
    let to = '';
    let cc = '';
    let subject = '';
    let text = '';
    let inReplyTo = '';
    let references = '';

    if (msg && (mode === 'reply' || mode === 'replyAll')) {
      const replyTargets = (Array.isArray(msg.replyTo) && msg.replyTo.length ? msg.replyTo : msg.from) || [];
      to = replyTargets.map(fmtAddr).filter(Boolean).join(', ');
      if (mode === 'replyAll') {
        const seen = new Set(replyTargets.map(a => normEmail(a.address)));
        if (myNorm) seen.add(myNorm);
        const ccList = [];
        for (const a of [...(msg.to || []), ...(msg.cc || [])]) {
          const e = normEmail(a.address);
          if (e && !seen.has(e)) {
            seen.add(e);
            ccList.push(fmtAddr(a));
          }
        }
        cc = ccList.join(', ');
      }
      const rawSubj = String(msg.subject || '').trim();
      subject = rawSubj && !/^re:/i.test(rawSubj) ? `Re: ${rawSubj}` : (rawSubj || 'Re:');
      inReplyTo = String(msg.messageId || '').trim();
      references = [msg.references, msg.messageId].filter(Boolean).join(' ').trim();
      const fromLbl = (msg.from || []).map(fmtAddr).filter(Boolean).join(', ');
      const dateLbl = msg.dateIso ? msg.dateIso.replace('T', ' ').slice(0, 16) : '';
      const quote = String(msg.text || '')
        .split(/\r?\n/)
        .slice(0, 120)
        .map(line => `> ${line}`)
        .join('\n');
      text = `\n\n---\n${dateLbl}${fromLbl ? ` · ${fromLbl}` : ''}:\n${quote}`;
    } else if (msg && mode === 'forward') {
      const rawSubj = String(msg.subject || '').trim();
      subject = rawSubj && !/^fwd?:/i.test(rawSubj) ? `Fwd: ${rawSubj}` : (rawSubj || 'Fwd:');
      const fromLbl = (msg.from || []).map(fmtAddr).filter(Boolean).join(', ');
      const toLbl = (msg.to || []).map(fmtAddr).filter(Boolean).join(', ');
      text = `\n\n---------- ${tr('Пересылаемое сообщение')} ----------\n`
        + `${tr('От')}: ${fromLbl}\n`
        + `${tr('Кому')}: ${toLbl}\n`
        + `${tr('Тема')}: ${rawSubj}\n\n`
        + `${String(msg.text || '').slice(0, 40000)}`;
    }

    return { to, cc, subject, text, inReplyTo, references };
  }

  function renderSignatureCardHtml(sigCfg, langCode, senderEmail, esc, tr) {
    if (!sigCfg || sigCfg.enabled === false || langCode === 'none') {
      return `<div class="sub wm-sig-muted">${esc(tr('Подпись отключена для этого письма'))}</div>`;
    }
    const lang = ['am', 'ru', 'en'].includes(langCode) ? langCode : 'am';
    const previewFields = sigCfg.previews?.[lang]?.fields || {};
    const tpl = sigCfg.templates?.[lang] || {};
    const name = previewFields.name || sigCfg.displayName || '';
    const title = previewFields.title || sigCfg.title || '';
    const dept = previewFields.department || sigCfg.department || '';
    const companyName = previewFields.companyName || tpl.companyName || 'SmartTech LLC';
    const email = previewFields.email || senderEmail || sigCfg.email || '';
    const phone = previewFields.phone || sigCfg.phone || '';
    const phoneLabel = previewFields.phoneLabel || tpl.phoneLabel || 'Tel.';
    const website = previewFields.website || tpl.website || '';
    const address = previewFields.address || tpl.address || '';
    const closing = previewFields.closing || tpl.closing || '';
    const footerNote = previewFields.footerNote || tpl.footerNote || '';
    const logoUrl = sigCfg.logoUrl || '';

    return `
      <div class="wm-sig-preview-card" data-no-translate>
        ${logoUrl ? `<div class="wm-sig-logo-col"><img class="wm-sig-logo" src="${esc(logoUrl)}" alt="SmartTech"></div>` : ''}
        <div class="wm-sig-text-col">
          ${closing ? `<div class="wm-sig-closing">${esc(closing)}</div>` : ''}
          <div class="wm-sig-name-row">
            <b>${esc(name || companyName)}</b>${title ? ` <span class="wm-sig-title">· ${esc(title)}</span>` : ''}
          </div>
          ${(companyName || dept) ? `<div class="wm-sig-company">${esc([dept, companyName].filter(Boolean).join(' · '))}</div>` : ''}
          <div class="wm-sig-meta">
            ${email ? `<span class="wm-sig-email">${esc(email)}</span>` : ''}
            ${phone ? `<span>${esc(`${phoneLabel} ${phone}`.trim())}</span>` : ''}
            ${website ? `<span>${esc(website)}</span>` : ''}
          </div>
          ${address ? `<div class="wm-sig-address">${esc(address)}</div>` : ''}
          ${footerNote ? `<div class="wm-sig-footer">${esc(footerNote)}</div>` : ''}
        </div>
      </div>
    `;
  }

  function openComposeModal(opts, ctx) {
    const { api, toast, esc, tr, fmtBytes, openPlatformFilePickerModal, S } = ctx;
    const init = buildInitialDraft(opts, tr);
    const localFiles = []; // { filename, contentType, sizeBytes, dataBase64 }
    const platformFiles = []; // { id, name, mimeType, sizeBytes }
    let sigCfg = opts?.signature || { enabled: false };
    let selectedSigLang = ['auto', 'am', 'ru', 'en', 'none'].includes(sigCfg.accountLang) ? sigCfg.accountLang : 'auto';
    let showSigPreview = Boolean(sigCfg.enabled !== false && selectedSigLang !== 'none');

    const dlg = document.createElement('dialog');
    dlg.className = 'wm-dlg wm-compose-dlg';

    const totalSize = () => localFiles.reduce((s, f) => s + Number(f.sizeBytes || 0), 0)
      + platformFiles.reduce((s, f) => s + Number(f.sizeBytes || 0), 0);
    const totalCount = () => localFiles.length + platformFiles.length;

    const renderAttSummaryText = () => (totalCount()
      ? `${tr('Общий размер вложений')}: ${fmtBytes(totalSize())} / 12 MB`
      : tr('Нет прикреплённых файлов'));

    const renderAttachmentsHtml = () => {
      if (!totalCount()) return '';
      const items = [
        ...localFiles.map((f, idx) => `
          <span class="wm-compose-chip">
            <span data-no-translate>${esc(f.filename)}</span>
            <span class="sub">${esc(fmtBytes(f.sizeBytes))}</span>
            <button type="button" class="wm-chip-del" data-rm-local="${idx}" title="${esc(tr('Удалить'))}">×</button>
          </span>
        `),
        ...platformFiles.map((f, idx) => `
          <span class="wm-compose-chip is-platform">
            <span>📁 <span data-no-translate>${esc(f.name)}</span></span>
            <span class="sub">${esc(fmtBytes(f.sizeBytes))}</span>
            <button type="button" class="wm-chip-del" data-rm-pm="${idx}" title="${esc(tr('Удалить'))}">×</button>
          </span>
        `),
      ].join('');
      return `<div class="wm-compose-chips">${items}</div>`;
    };

    const heading = opts?.mode === 'reply'
      ? tr('Ответить на письмо')
      : (opts?.mode === 'replyAll'
        ? tr('Ответить всем')
        : (opts?.mode === 'forward' ? tr('Переслать письмо') : tr('Новое письмо')));

    const mySenderEmail = opts?.myEmail || sigCfg?.email || '';

    dlg.innerHTML = `
      <form class="wm-compose-form" id="wmComposeForm" novalidate>
        <div class="wm-compose-header">
          <h2>${esc(heading)}</h2>
          ${mySenderEmail ? `<span class="wm-sender-badge sub" title="${esc(tr('Отправляемый email всегда берётся автоматически из активного почтового ящика.'))}"><span class="wm-inline-dot is-active" aria-hidden="true"></span><span data-no-translate>${esc(mySenderEmail)}</span></span>` : ''}
        </div>
        <div class="wm-compose-body">
          <div class="wm-compose-fields">
            <div class="wm-field-group">
              <div class="wm-field-label-row">
                <label for="wmCompTo">${esc(tr('Кому'))} *</label>
                ${init.cc ? '' : `<button type="button" class="wm-chip-action" id="wmBtnShowCc">+ ${esc(tr('Добавить копию (Cc)'))}</button>`}
              </div>
              <input type="text" id="wmCompTo" value="${esc(init.to)}" placeholder="colleague@smarttechllc.am" autocomplete="off" required>
            </div>
            <div class="wm-field-group" id="wmCompCcWrap" ${init.cc ? '' : 'hidden'}>
              <div class="wm-field-label-row">
                <label for="wmCompCc">${esc(tr('Копия (Cc)'))}</label>
              </div>
              <input type="text" id="wmCompCc" value="${esc(init.cc)}" placeholder="manager@smarttechllc.am" autocomplete="off">
            </div>
            <div class="wm-field-group">
              <div class="wm-field-label-row">
                <label for="wmCompSubject">${esc(tr('Тема'))} *</label>
              </div>
              <input type="text" id="wmCompSubject" value="${esc(init.subject)}" maxlength="300" required>
            </div>
            <div class="wm-field-group">
              <div class="wm-field-label-row">
                <label for="wmCompText">${esc(tr('Сообщение'))} *</label>
                <button type="button" class="wm-chip-action st-voice-btn st-voice-pill-btn" id="wmBtnVoice"></button>
              </div>
              <div id="wmVoiceStatus" class="st-voice-host" hidden></div>
              <textarea id="wmCompText" rows="6" required></textarea>
            </div>
          </div>

          <div class="wm-compose-att-bar">
            <div class="wm-compose-att-top">
              <div class="wm-compose-att-actions">
                <input type="file" id="wmCompFileInput" multiple hidden>
                <button type="button" class="btn sm" id="wmBtnPickLocal">📎 ${esc(tr('Прикрепить с устройства'))}</button>
                ${typeof openPlatformFilePickerModal === 'function' ? `<button type="button" class="btn sm" id="wmBtnPickPm">📁 ${esc(tr('Из файлов PM'))}</button>` : ''}
              </div>
              <span class="sub wm-compose-att-summary" id="wmComposeAttSummary">${esc(renderAttSummaryText())}</span>
            </div>
            <div id="wmComposeAttList" class="mt-8" ${totalCount() ? '' : 'hidden'}>${renderAttachmentsHtml()}</div>
          </div>

          <div class="wm-compose-sig-bar" id="wmComposeSigBar">
            <div class="wm-compose-sig-head">
              <div class="wm-compose-sig-title">
                <b>✒ ${esc(tr('Подпись в письме'))}</b>
                <div class="wm-sig-pills" role="group" aria-label="${esc(tr('Язык подписи'))}">
                  ${SIG_LANG_CHOICES.map(ch => `
                    <button type="button" class="wm-sig-pill ${selectedSigLang === ch.id ? 'is-active' : ''}" data-wm-sig-lang="${ch.id}">
                      ${esc(ch.raw || tr(ch.labelKey))}
                    </button>
                  `).join('')}
                </div>
              </div>
              <div class="wm-compose-sig-actions">
                <button type="button" class="wm-chip-action" id="wmBtnToggleSigPrev">${esc(tr(showSigPreview ? 'Скрыть' : 'Предпросмотр подписи'))}</button>
                ${typeof opts?.onConfigureSignature === 'function' ? `<button type="button" class="wm-chip-action" id="wmBtnEditSigLink">⚙ ${esc(tr('Настроить'))}</button>` : ''}
              </div>
            </div>
            <div id="wmComposeSigPreviewHost" class="mt-8" ${showSigPreview ? '' : 'hidden'}></div>
          </div>
        </div>

        <div class="wm-compose-footer">
          <button type="button" class="btn" id="wmBtnComposeCancel">${esc(tr('Отмена'))}</button>
          <button type="submit" class="btn primary" id="wmBtnComposeSend">✉ ${esc(tr('Отправить письмо'))}</button>
        </div>
      </form>
    `;

    document.body.appendChild(dlg);
    const textEl = dlg.querySelector('#wmCompText');
    textEl.value = init.text;
    const voiceCtrl = window.SmartTechVoiceInput?.attach?.({
      button: dlg.querySelector('#wmBtnVoice'),
      textarea: textEl,
      statusHost: dlg.querySelector('#wmVoiceStatus'),
      toast,
      compact: false,
    });
    if (opts?.mode === 'reply' || opts?.mode === 'replyAll') {
      textEl.setSelectionRange?.(0, 0);
    }

    const syncSignaturePreview = () => {
      const concrete = resolveConcreteSigLang(selectedSigLang, sigCfg, S?.lang);
      dlg.querySelectorAll('[data-wm-sig-lang]').forEach(btn => {
        btn.classList.toggle('is-active', btn.dataset.wmSigLang === selectedSigLang);
      });
      const prevBtn = dlg.querySelector('#wmBtnToggleSigPrev');
      if (prevBtn) prevBtn.textContent = tr(showSigPreview ? 'Скрыть' : 'Предпросмотр подписи');
      const prevHost = dlg.querySelector('#wmComposeSigPreviewHost');
      if (prevHost) {
        prevHost.hidden = !showSigPreview;
        prevHost.innerHTML = showSigPreview
          ? renderSignatureCardHtml(sigCfg, concrete, mySenderEmail, esc, tr)
          : '';
      }
    };
    syncSignaturePreview();

    dlg.querySelectorAll('[data-wm-sig-lang]').forEach(btn => {
      btn.onclick = () => {
        selectedSigLang = btn.dataset.wmSigLang;
        if (selectedSigLang !== 'none') showSigPreview = true;
        syncSignaturePreview();
      };
    });

    dlg.querySelector('#wmBtnToggleSigPrev')?.addEventListener('click', () => {
      showSigPreview = !showSigPreview;
      syncSignaturePreview();
    });

    dlg.querySelector('#wmBtnEditSigLink')?.addEventListener('click', () => {
      opts.onConfigureSignature(nextSig => {
        if (nextSig) {
          sigCfg = nextSig;
          selectedSigLang = nextSig.accountLang || selectedSigLang;
          syncSignaturePreview();
        }
      });
    });

    const syncAttList = () => {
      const sum = dlg.querySelector('#wmComposeAttSummary');
      if (sum) sum.textContent = renderAttSummaryText();
      const box = dlg.querySelector('#wmComposeAttList');
      if (!box) return;
      box.hidden = !totalCount();
      box.innerHTML = renderAttachmentsHtml();
      box.querySelectorAll('[data-rm-local]').forEach(btn => {
        btn.onclick = () => {
          localFiles.splice(Number(btn.dataset.rmLocal), 1);
          syncAttList();
        };
      });
      box.querySelectorAll('[data-rm-pm]').forEach(btn => {
        btn.onclick = () => {
          platformFiles.splice(Number(btn.dataset.rmPm), 1);
          syncAttList();
        };
      });
    };

    const isDirty = () => {
      if (dlg.querySelector('#wmCompTo').value.trim() !== init.to.trim()) return true;
      if ((dlg.querySelector('#wmCompCc')?.value || '').trim() !== init.cc.trim()) return true;
      if (dlg.querySelector('#wmCompSubject').value.trim() !== init.subject.trim()) return true;
      if (textEl.value !== init.text) return true;
      return totalCount() > 0;
    };

    let sending = false;
    dlg._requestClose = () => {
      if (sending) return;
      if (isDirty() && !window.confirm(tr('Закрыть окно и отменить черновик?'))) return;
      dlg.close();
    };
    dlg.addEventListener('close', () => {
      voiceCtrl?.stop?.();
      dlg.remove();
    });
    window.SmartTechDialog?.ensureCloseButton(dlg);

    dlg.querySelector('#wmBtnComposeCancel').onclick = () => dlg._requestClose();
    dlg.querySelector('#wmBtnShowCc')?.addEventListener('click', ev => {
      dlg.querySelector('#wmCompCcWrap').hidden = false;
      ev.currentTarget.remove();
      dlg.querySelector('#wmCompCc')?.focus();
    });

    const fileInput = dlg.querySelector('#wmCompFileInput');
    dlg.querySelector('#wmBtnPickLocal').onclick = () => fileInput.click();
    fileInput.onchange = async () => {
      const picked = Array.from(fileInput.files || []);
      fileInput.value = '';
      for (const file of picked) {
        if (totalCount() >= MAX_ATTACHMENTS) {
          toast(tr('Можно прикрепить не более 10 файлов к одному письму'), true);
          break;
        }
        if (totalSize() + file.size > MAX_TOTAL_BYTES) {
          toast(tr('Суммарный размер вложений не может превышать 12 МБ'), true);
          continue;
        }
        try {
          const dataBase64 = await readFileAsBase64(file);
          localFiles.push({
            filename: file.name || 'attachment',
            contentType: file.type || 'application/octet-stream',
            sizeBytes: file.size,
            dataBase64,
          });
        } catch {
          toast(tr('Не удалось прочитать файл'), true);
        }
      }
      syncAttList();
    };

    dlg.querySelector('#wmBtnPickPm')?.addEventListener('click', () => {
      openPlatformFilePickerModal({
        excludeIds: platformFiles.map(f => f.id),
        onPick: chosen => {
          for (const f of chosen || []) {
            if (totalCount() >= MAX_ATTACHMENTS) {
              toast(tr('Можно прикрепить не более 10 файлов к одному письму'), true);
              break;
            }
            if (totalSize() + Number(f.sizeBytes || 0) > MAX_TOTAL_BYTES) {
              toast(tr('Суммарный размер вложений не может превышать 12 МБ'), true);
              continue;
            }
            platformFiles.push({
              id: Number(f.id || f.fileId),
              name: f.originalName || f.name || 'file',
              mimeType: f.mimeType || 'application/octet-stream',
              sizeBytes: Number(f.sizeBytes || 0),
            });
          }
          syncAttList();
        },
      });
    });

    dlg.querySelector('#wmComposeForm').onsubmit = async ev => {
      ev.preventDefault();
      if (sending) return;
      const to = dlg.querySelector('#wmCompTo').value.trim();
      const cc = (dlg.querySelector('#wmCompCc')?.value || '').trim();
      const subject = dlg.querySelector('#wmCompSubject').value.trim();
      const text = textEl.value;
      if (!to) { toast(tr('Укажите получателя письма'), true); return; }
      if (!subject) { toast(tr('Укажите тему письма'), true); return; }
      if (!text.trim()) { toast(tr('Введите текст письма'), true); return; }

      sending = true;
      const sendBtn = dlg.querySelector('#wmBtnComposeSend');
      const origTxt = sendBtn.textContent;
      sendBtn.disabled = true;
      sendBtn.textContent = tr('Отправка…');
      try {
        const res = await api('POST', '/api/webmail/send', {
          to,
          ...(cc ? { cc } : {}),
          subject,
          text,
          signatureLang: selectedSigLang,
          ...(init.inReplyTo ? { inReplyTo: init.inReplyTo } : {}),
          ...(init.references ? { references: init.references } : {}),
          ...(localFiles.length ? { attachments: localFiles } : {}),
          ...(platformFiles.length ? { fileIds: platformFiles.map(f => f.id) } : {}),
        });
        toast(res?.savedSentCopy
          ? tr('Письмо отправлено и сохранено в «Отправленные»')
          : tr('Письмо отправлено'));
        sending = false;
        dlg.close();
        if (typeof opts?.onSent === 'function') opts.onSent(res);
      } catch (err) {
        sending = false;
        sendBtn.disabled = false;
        sendBtn.textContent = origTxt;
        toast(err.message || tr('Не удалось отправить письмо'), true);
      }
    };

    dlg.showModal();
  }

  window.SmartTechWebmailCompose = Object.freeze({
    openComposeModal,
    renderSignatureCardHtml,
  });
})();
