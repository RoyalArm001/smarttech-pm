'use strict';

(() => {
  const PREDEFINED_TAGS = [
    'contract',
    'commercial_proposal',
    'technical_documentation',
    'invoice',
    'research',
    'drawing',
    'photo',
    'completed_work',
  ];

  const TAG_LABELS = {
    contract: 'Договор',
    commercial_proposal: 'Коммерческое предложение',
    technical_documentation: 'Техническая документация',
    invoice: 'Счёт',
    research: 'Исследование',
    drawing: 'Чертёж',
    photo: 'Фото',
    completed_work: 'Выполненная работа',
  };

  const WF_STATUS_LABEL = {
    assigned: 'Назначена',
    in_progress: 'В работе',
    submitted: 'Отправлена на проверку',
    under_review: 'На проверке',
    revision_required: 'Нужна доработка',
    completed: 'Завершена',
    archived: 'Архивирована',
  };

  const WF_STATUS_CLS = {
    assigned: 'b-mute',
    in_progress: '',
    submitted: 'b-warn',
    under_review: 'b-warn',
    revision_required: 'b-bad',
    completed: 'b-ok',
    archived: 'b-mute',
  };

  const PART_STATUS_LABEL = {
    not_started: 'Не начал',
    in_progress: 'В работе',
    submitted: 'Отправлено',
    revision_required: 'Нужна доработка',
    accepted: 'Принято',
  };

  const PART_STATUS_CLS = {
    not_started: 'b-mute',
    in_progress: '',
    submitted: 'b-warn',
    revision_required: 'b-bad',
    accepted: 'b-ok',
  };

  const CAT_LABEL = {
    reference: 'Материалы задачи',
    result: 'Результаты работы',
    reviewer: 'Файлы проверяющего',
    revision: 'Исправления и версии',
  };

  const ROLE_LABEL = {
    employee: 'Сотрудник',
    manager: 'Менеджер',
    hr: 'HR-менеджер',
    admin: 'Администратор',
    super_admin: 'Супер-администратор',
  };

  const tr = s => (window.AppI18n?.translate ? window.AppI18n.translate(s) : String(s ?? ''));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function translateTag(tag) {
    const key = String(tag || '').trim();
    const ru = TAG_LABELS[key.toLowerCase()];
    return ru ? tr(ru) : key;
  }

  function translateWfStatus(st) {
    return tr(WF_STATUS_LABEL[st] || st || 'Назначена');
  }

  function translatePartStatus(st) {
    return tr(PART_STATUS_LABEL[st] || st || 'Не начал');
  }

  function wfBadge(st) {
    return `<span class="badge ${WF_STATUS_CLS[st] || 'b-mute'}">${esc(translateWfStatus(st))}</span>`;
  }

  function partBadge(st) {
    return `<span class="badge ${PART_STATUS_CLS[st] || 'b-mute'}">${esc(translatePartStatus(st))}</span>`;
  }

  function avatarSmall(u, cls = '') {
    const gender = u?.gender || 'unspecified';
    const defSrc = window.SmartTechCountries?.defaultAvatarUrl ? window.SmartTechCountries.defaultAvatarUrl(gender) : '/avatar-neutral.svg';
    const uid = Number(u?.userId || u?.id || 0);
    const v = Number(u?.avatarVersion || 0);
    if (uid && v) {
      return `<span class="avatar has-photo ${cls}" data-gender="${esc(gender)}"><img src="/api/v1/users/${uid}/avatar?v=${v}" alt="" loading="lazy" decoding="async"></span>`;
    }
    return `<span class="avatar has-default-svg ${cls}"><img class="avatar-svg" src="${esc(defSrc)}" alt="" loading="lazy" decoding="async"></span>`;
  }

  function fmtRemaining(task) {
    if (!task?.due || task.status === 'done' || task.status === 'cancelled' || task.workflowStatus === 'completed' || task.workflowStatus === 'archived') {
      return '';
    }
    const ovMin = Number(task.overdueMinutes || 0);
    if (task.deadlineState === 'overdue' || ovMin > 0) {
      const days = Math.floor(ovMin / 1440);
      if (days >= 1) return `${tr('Просрочено')}: ${days} ${tr('дн.')}`;
      const h = Math.floor(ovMin / 60);
      const m = ovMin % 60;
      if (h > 0 && m > 0) return `${tr('Просрочено')}: ${h} ${tr('ч')} ${m} ${tr('мин')}`;
      if (h > 0) return `${tr('Просрочено')}: ${h} ${tr('ч')}`;
      return `${tr('Просрочено')}: ${Math.max(1, m)} ${tr('мин')}`;
    }
    const hrs = task.hoursLeft;
    if (typeof hrs === 'number' && Number.isFinite(hrs) && hrs >= 0) {
      const totalMin = Math.round(hrs * 60);
      const days = Math.floor(totalMin / 1440);
      const remH = Math.floor((totalMin % 1440) / 60);
      const remM = totalMin % 60;
      if (days >= 1) return `${tr('Осталось')}: ${days} ${tr('дн.')} ${remH} ${tr('ч')}`;
      if (remH >= 1) return `${tr('Осталось')}: ${remH} ${tr('ч')} ${remM} ${tr('мин')}`;
      return `${tr('Осталось')}: ${Math.max(0, remM)} ${tr('мин')}`;
    }
    return '';
  }

  function isReviewerOfTask(task, me) {
    if (!task || !me) return false;
    if (['super_admin', 'admin'].includes(me.access)) return true;
    const uid = Number(me.id);
    return Number(task.reviewerId || 0) === uid
      || Number(task.managerId || 0) === uid
      || Number(task.directorId || 0) === uid
      || Number(task.createdBy || 0) === uid;
  }

  function matchesFilter(task, filterKey, me) {
    if (!filterKey || filterKey === 'all') return true;
    const uid = Number(me?.id || 0);
    const isDone = task.status === 'done' || task.status === 'cancelled' || task.workflowStatus === 'completed' || task.workflowStatus === 'archived' || task.approvalStage === 'approved';
    switch (filterKey) {
      case 'assigned_to_me':
        return !isDone && (Number(task.assigneeId) === uid || (task.coassignees || []).map(Number).includes(uid));
      case 'created_by_me':
        return Number(task.createdBy) === uid;
      case 'in_progress':
        return !isDone && (task.workflowStatus === 'in_progress' || task.status === 'progress' || Number(task.workingCount || 0) > 0);
      case 'awaiting_my_review':
        return !isDone && isReviewerOfTask(task, me) && (
          Number(task.submittedCount || 0) > 0
          || task.workflowStatus === 'submitted'
          || task.workflowStatus === 'under_review'
          || ['manager_review', 'director_review'].includes(task.approvalStage || 'none')
        );
      case 'revision_required':
        return !isDone && (task.workflowStatus === 'revision_required' || Number(task.revisionCount || 0) > 0 || task.approvalStage === 'rejected');
      case 'completed':
        return task.status === 'done' || task.workflowStatus === 'completed' || task.approvalStage === 'approved';
      case 'overdue':
        return !isDone && task.deadlineState === 'overdue';
      default:
        return true;
    }
  }

  function getDashboardCounts(tasks, me) {
    const active = tasks.filter(t => !(t.status === 'done' || t.status === 'cancelled' || t.workflowStatus === 'completed' || t.workflowStatus === 'archived' || t.approvalStage === 'approved'));
    let totalResponsible = 0;
    let notStarted = 0;
    let inProgress = 0;
    let submitted = 0;
    let accepted = 0;
    let revisionRequired = 0;
    let overdue = 0;
    for (const t of active) {
      if (t.deadlineState === 'overdue') overdue++;
      const rCnt = Number(t.responsibleCount || 0);
      if (rCnt > 0) {
        totalResponsible += rCnt;
        const w = Number(t.workingCount || 0);
        const s = Number(t.submittedCount || 0);
        const a = Number(t.acceptedCount || 0);
        const r = Number(t.revisionCount || 0);
        inProgress += w;
        submitted += s;
        accepted += a;
        revisionRequired += r;
        notStarted += Math.max(0, rCnt - w - s - a - r);
      } else {
        if (t.assigneeId) {
          totalResponsible++;
          if (t.workflowStatus === 'in_progress' || t.status === 'progress') inProgress++;
          else if (t.workflowStatus === 'submitted' || t.status === 'review') submitted++;
          else if (t.workflowStatus === 'revision_required') revisionRequired++;
          else notStarted++;
        }
      }
    }
    return {
      activeTasks: active.length,
      totalResponsible,
      notStarted,
      inProgress,
      submitted,
      accepted,
      revisionRequired,
      overdue,
      awaitingMyReview: active.filter(t => matchesFilter(t, 'awaiting_my_review', me)).length,
      assignedToMe: active.filter(t => matchesFilter(t, 'assigned_to_me', me)).length,
      createdByMe: tasks.filter(t => matchesFilter(t, 'created_by_me', me)).length,
      completed: tasks.filter(t => matchesFilter(t, 'completed', me)).length,
    };
  }

  function renderDashboardStrip(tasks, me) {
    const c = getDashboardCounts(tasks, me);
    return `<div class="tw-dash-strip" id="twDashStrip" role="region" aria-label="${esc(tr('Сводка выполнения'))}">
      <div class="tw-dash-stat"><span>${esc(tr('Ответственные'))}</span><b>${c.totalResponsible}</b></div>
      <div class="tw-dash-stat is-mute"><span>${esc(tr('Не начали'))}</span><b>${c.notStarted}</b></div>
      <div class="tw-dash-stat is-info"><span>${esc(tr('В работе'))}</span><b>${c.inProgress}</b></div>
      <div class="tw-dash-stat is-warn"><span>${esc(tr('На проверке'))}</span><b>${c.submitted}</b></div>
      <div class="tw-dash-stat is-ok"><span>${esc(tr('Принято'))}</span><b>${c.accepted}</b></div>
      <div class="tw-dash-stat is-bad"><span>${esc(tr('Доработка'))}</span><b>${c.revisionRequired}</b></div>
      ${c.overdue ? `<div class="tw-dash-stat is-bad"><span>${esc(tr('Просрочено'))}</span><b>${c.overdue}</b></div>` : ''}
    </div>`;
  }

  function renderFilterBar(tasks, activeFilter, me) {
    const c = getDashboardCounts(tasks, me);
    const items = [
      ['all', tr('Все активные'), c.activeTasks],
      ['assigned_to_me', tr('Назначенные мне'), c.assignedToMe],
      ['created_by_me', tr('Созданные мной'), c.createdByMe],
      ['in_progress', tr('В работе'), tasks.filter(t => matchesFilter(t, 'in_progress', me)).length],
      ['awaiting_my_review', tr('Ждут моей проверки'), c.awaitingMyReview],
      ['revision_required', tr('Нужна доработка'), tasks.filter(t => matchesFilter(t, 'revision_required', me)).length],
      ['overdue', tr('Просроченные'), c.overdue],
      ['completed', tr('Завершённые'), c.completed],
    ];
    return `<div class="filters tabs tw-smart-filters" id="twSmartFilters">${items.map(([k, lbl, n]) =>
      `<button type="button" class="btn sm ${(activeFilter || 'all') === k ? 'primary' : ''}" data-tw-filter="${k}">${esc(lbl)} · ${n}</button>`
    ).join('')}</div>`;
  }

  /* ==================== Dedicated Employee Picker Dialog ==================== */
  function openEmployeePicker({
    title = 'Выбрать сотрудника',
    role = 'coassignee', // 'assignee' | 'coassignee' | 'watcher' | 'reviewer'
    multi = false,
    users = [],
    selectedIds = [],
    excludeIds = [],
    onConfirm,
  }) {
    const excl = new Set((excludeIds || []).map(Number));
    const eligible = (users || []).filter(u => u && u.active && !u.deletedAt && u.accountStatus !== 'deleted' && !excl.has(Number(u.id)));
    const sel = new Set((selectedIds || []).map(Number).filter(n => n > 0 && eligible.some(u => Number(u.id) === n)));
    const depts = [...new Set(eligible.map(u => String(u.department || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const rolesAvail = [...new Set(eligible.map(u => String(u.access || 'employee')))];

    const dlg = document.createElement('dialog');
    dlg.className = 'tw-picker-dlg';
    dlg.innerHTML = `<div class="tw-picker-shell">
      <div class="tw-picker-head">
        <h3>${esc(tr(title))}</h3>
        <span class="badge b-mute" id="twPickCnt">${sel.size}</span>
      </div>
      <div class="tw-picker-filters">
        <input type="search" id="twPickQ" placeholder="${esc(tr('Поиск по имени сотрудника…'))}" autocomplete="off">
        <select id="twPickDept" aria-label="${esc(tr('Отдел'))}">
          <option value="">${esc(tr('Все отделы'))}</option>
          ${depts.map(d => `<option value="${esc(d)}">${esc(d)}</option>`).join('')}
        </select>
        <select id="twPickRole" aria-label="${esc(tr('Роль'))}">
          <option value="">${esc(tr('Все роли'))}</option>
          ${rolesAvail.map(r => `<option value="${esc(r)}">${esc(tr(ROLE_LABEL[r] || r))}</option>`).join('')}
        </select>
      </div>
      ${role === 'watcher' ? `<div class="sub tw-picker-hint">${esc(tr('Наблюдатели видят задачу и комментарии, но не учитываются в прогрессе исполнения.'))}</div>` : ''}
      <div class="tw-picker-list" id="twPickList"></div>
      <div class="tw-picker-foot">
        <span class="sub" id="twPickSelText"></span>
        <div class="hdr-actions">
          <button type="button" class="btn" id="twPickCancel">${esc(tr('Отмена'))}</button>
          <button type="button" class="btn primary" id="twPickOk">${esc(tr('Подтвердить'))}</button>
        </div>
      </div>
    </div>`;
    document.body.appendChild(dlg);

    const listEl = dlg.querySelector('#twPickList');
    const qEl = dlg.querySelector('#twPickQ');
    const deptEl = dlg.querySelector('#twPickDept');
    const roleEl = dlg.querySelector('#twPickRole');
    const cntEl = dlg.querySelector('#twPickCnt');
    const selTxt = dlg.querySelector('#twPickSelText');

    const updateCount = () => {
      cntEl.textContent = String(sel.size);
      selTxt.textContent = `${tr('Выбрано')}: ${sel.size}`;
    };

    const renderList = () => {
      const q = qEl.value.trim().toLowerCase();
      const dept = deptEl.value;
      const rFilter = roleEl.value;
      const filtered = eligible.filter(u => {
        if (dept && String(u.department || '').trim() !== dept) return false;
        if (rFilter && String(u.access || '') !== rFilter) return false;
        if (q) {
          const hay = `${u.name || ''} ${u.title || ''} ${u.department || ''} ${u.email || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (!filtered.length) {
        listEl.innerHTML = `<div class="empty small">${esc(tr('Сотрудники не найдены'))}</div>`;
        updateCount();
        return;
      }
      listEl.innerHTML = filtered.map(u => {
        const uid = Number(u.id);
        const checked = sel.has(uid);
        return `<label class="tw-picker-row ${checked ? 'is-selected' : ''}">
          <input type="${multi ? 'checkbox' : 'radio'}" name="twPickItem" value="${uid}" ${checked ? 'checked' : ''}>
          ${avatarSmall(u, 'sm')}
          <span class="tw-picker-info">
            <b>${esc(u.name)}</b>
            <span class="sub">${esc([u.title || u.positionName || '', u.department || '', tr(ROLE_LABEL[u.access] || u.access)].filter(Boolean).join(' · '))}</span>
          </span>
        </label>`;
      }).join('');
      listEl.querySelectorAll('input[name="twPickItem"]').forEach(inp => {
        inp.onchange = () => {
          const uid = Number(inp.value);
          if (multi) {
            if (inp.checked) sel.add(uid);
            else sel.delete(uid);
          } else {
            sel.clear();
            if (inp.checked) sel.add(uid);
          }
          listEl.querySelectorAll('.tw-picker-row').forEach(row => {
            const box = row.querySelector('input');
            row.classList.toggle('is-selected', Boolean(box?.checked));
          });
          updateCount();
        };
      });
      updateCount();
    };

    qEl.oninput = renderList;
    deptEl.onchange = renderList;
    roleEl.onchange = renderList;

    const cleanup = () => {
      try { dlg.close(); } catch { /* ignore */ }
      dlg.remove();
    };
    dlg.addEventListener('close', () => dlg.remove());
    dlg.querySelector('#twPickCancel').onclick = cleanup;
    dlg.querySelector('#twPickOk').onclick = async () => {
      const ids = [...sel];
      cleanup();
      if (typeof onConfirm === 'function') await onConfirm(multi ? ids : (ids[0] || null));
    };

    renderList();
    if (window.SmartTechDialog?.showModal) window.SmartTechDialog.showModal(dlg);
    else dlg.showModal();
    setTimeout(() => qEl.focus(), 20);
  }

  /* ==================== Attachment Metadata Dialog ==================== */
  function openAttachmentMetaDialog({ taskId, item, availableTags, onSaved, api, toast }) {
    const meta = item.meta || {};
    const selectedTags = new Set((meta.tags || []).map(String));
    const allTags = [...new Set([...PREDEFINED_TAGS, ...(availableTags || []), ...selectedTags])];
    const dlg = document.createElement('dialog');
    dlg.className = 'tw-meta-dlg';
    dlg.innerHTML = `<form class="tw-meta-shell" id="twMetaForm">
      <h3>${esc(tr('Описание и теги файла'))}</h3>
      <div class="sub mb-8"><b>${esc(item.name)}</b></div>
      <label>${esc(tr('Название файла (необязательно)'))}
        <input type="text" name="title" maxlength="200" value="${esc(meta.title || '')}" placeholder="${esc(tr('Краткое понятное название'))}">
      </label>
      <label>${esc(tr('Категория'))}
        <select name="category">
          ${Object.entries(CAT_LABEL).map(([k, lbl]) => `<option value="${k}" ${meta.category === k ? 'selected' : ''}>${esc(tr(lbl))}</option>`).join('')}
        </select>
      </label>
      <label>${esc(tr('Краткое описание'))}
        <textarea name="description" rows="2" maxlength="1000" placeholder="${esc(tr('Что содержит этот файл…'))}">${esc(meta.description || '')}</textarea>
      </label>
      <label>${esc(tr('Дополнительный комментарий'))}
        <textarea name="comment" rows="2" maxlength="1000" placeholder="${esc(tr('Замечание или пояснение…'))}">${esc(meta.comment || '')}</textarea>
      </label>
      <div class="tw-tag-editor">
        <div class="sub mb-4">${esc(tr('Теги (необязательно)'))}</div>
        <div class="tw-tag-chips" id="twMetaTagChips"></div>
        <div class="tw-tag-add">
          <input type="text" id="twMetaNewTag" maxlength="32" placeholder="${esc(tr('Добавить свой тег…'))}">
          <button type="button" class="btn sm" id="twMetaAddTagBtn">+ ${esc(tr('Тег'))}</button>
        </div>
      </div>
      <div class="hdr-actions mt-12 tw-end-actions">
        <button type="button" class="btn" id="twMetaCancel">${esc(tr('Отмена'))}</button>
        <button type="submit" class="btn primary" id="twMetaSave">${esc(tr('Сохранить'))}</button>
      </div>
    </form>`;
    document.body.appendChild(dlg);

    const chipsWrap = dlg.querySelector('#twMetaTagChips');
    const renderTags = () => {
      chipsWrap.innerHTML = allTags.map(t => {
        const active = selectedTags.has(t);
        return `<button type="button" class="tw-tag-chip ${active ? 'is-active' : ''}" data-tg="${esc(t)}">${active ? '✓ ' : ''}${esc(translateTag(t))}</button>`;
      }).join('');
      chipsWrap.querySelectorAll('[data-tg]').forEach(btn => {
        btn.onclick = () => {
          const tg = btn.dataset.tg;
          if (selectedTags.has(tg)) selectedTags.delete(tg);
          else if (selectedTags.size < 12) selectedTags.add(tg);
          renderTags();
        };
      });
    };
    const addCustomTag = () => {
      const inp = dlg.querySelector('#twMetaNewTag');
      const val = inp.value.trim().slice(0, 32);
      if (!val) return;
      if (!allTags.some(x => x.toLowerCase() === val.toLowerCase())) allTags.push(val);
      selectedTags.add(val);
      inp.value = '';
      renderTags();
    };
    dlg.querySelector('#twMetaAddTagBtn').onclick = addCustomTag;
    dlg.querySelector('#twMetaNewTag').addEventListener('keydown', ev => {
      if (ev.key === 'Enter') { ev.preventDefault(); addCustomTag(); }
    });
    const cleanup = () => { try { dlg.close(); } catch { /* ignore */ } dlg.remove(); };
    dlg.addEventListener('close', () => dlg.remove());
    dlg.querySelector('#twMetaCancel').onclick = cleanup;
    dlg.querySelector('#twMetaForm').onsubmit = async ev => {
      ev.preventDefault();
      const fd = new FormData(ev.currentTarget);
      const saveBtn = dlg.querySelector('#twMetaSave');
      saveBtn.disabled = true;
      try {
        const res = await api('PUT', `/api/tasks/${taskId}/attachments/meta`, {
          sourceType: item.source || 'direct',
          fileId: item.fileId || undefined,
          linkId: item.linkId || (item.source && item.source !== 'direct' ? item.id : undefined),
          title: String(fd.get('title') || '').trim(),
          description: String(fd.get('description') || '').trim(),
          comment: String(fd.get('comment') || '').trim(),
          category: String(fd.get('category') || 'reference'),
          tags: [...selectedTags],
        });
        toast(tr('Сохранено'));
        cleanup();
        if (typeof onSaved === 'function') await onSaved(res.workspace);
      } catch (err) {
        toast(err.message, true);
        saveBtn.disabled = false;
      }
    };
    renderTags();
    if (window.SmartTechDialog?.showModal) window.SmartTechDialog.showModal(dlg);
    else dlg.showModal();
  }

  /* ==================== Activity Event Formatter ==================== */
  function formatWorkflowEvent(ev) {
    const a = ev.action || '';
    const d = ev.details || {};
    switch (a) {
      case 'lifecycle_auto_started':
      case 'task.auto_started':
        return { title: tr('Работа автоматически начата при открытии задачи'), note: ev.note || '' };
      case 'work_started':
        return { title: tr('Работа начата'), note: ev.note || '' };
      case 'work_submitted':
        return { title: `${tr('Работа отправлена на проверку')}${d.submissionNumber ? ` (#${d.submissionNumber})` : ''}`, note: ev.note || '' };
      case 'work_resubmitted':
        return { title: `${tr('Исправленная работа отправлена на проверку')}${d.submissionNumber ? ` (#${d.submissionNumber})` : ''}`, note: ev.note || '' };
      case 'review_started':
        return { title: tr('Начата проверка работы'), note: ev.note || '' };
      case 'work_accepted':
        return { title: `${tr('Работа принята')}${ev.targetUserName ? ` · ${ev.targetUserName}` : ''}`, note: ev.note || '' };
      case 'revision_requested':
        return { title: `${tr('Запрошена доработка')}${ev.targetUserName ? ` · ${ev.targetUserName}` : ''}`, note: ev.note || '' };
      case 'review_comment':
        return { title: `${tr('Комментарий проверяющего')}${ev.targetUserName ? ` · ${ev.targetUserName}` : ''}`, note: ev.note || '' };
      case 'task_completed':
      case 'task.completed':
        return { title: tr('Задача завершена'), note: ev.note || d.note || '' };
      case 'task_reopened':
      case 'task.reopened':
        return { title: tr('Задача переоткрыта'), note: ev.note || d.note || '' };
      case 'task_archived':
      case 'task.archived':
        return { title: tr('Задача архивирована'), note: ev.note || '' };
      case 'participants_changed':
      case 'task.participants_changed':
        return { title: tr('Состав участников изменён'), note: ev.note || '' };
      case 'attachment_meta_updated':
        return { title: tr('Обновлено описание или теги файла'), note: ev.note || '' };
      case 'task_created':
      case 'task.created':
        return { title: tr('Задача создана'), note: '' };
      case 'status_changed':
        return { title: `${tr('Статус изменён')}: ${translateWfStatus(ev.fromStatus)} → ${translateWfStatus(ev.toStatus)}`, note: ev.note || '' };
      case 'approval_submit_manager':
      case 'task.approval_submit_manager':
        return { title: tr('Отправлено на проверку менеджеру'), note: ev.note || '' };
      case 'approval_manager_approve':
      case 'task.approval_manager_approve':
        return { title: tr('Менеджер проверил заявку'), note: ev.note || '' };
      case 'approval_director_approve':
      case 'task.approval_director_approve':
        return { title: tr('Директор утвердил заявку'), note: ev.note || '' };
      case 'approval_reject':
      case 'task.approval_reject':
        return { title: tr('Возвращено на доработку'), note: ev.note || '' };
      case 'task.detach_attachment':
        return { title: tr('Файл откреплён'), note: d.fileName || '' };
      default:
        return { title: a, note: ev.note || '' };
    }
  }

  /* ==================== Main Role-Based Compact Task Workspace ==================== */
  let activeWsDlg = null;

  async function open(taskId, opts = {}, host = {}) {
    const {
      api, toast, refresh, getState, fmtDateTime, fmtBytes,
      taskDeadlineBadgesHtml, openTaskAttachmentPreview, downloadSharedFile,
      uploadFileStream, openPlatformFilePickerModal, sendDeferredNotification,
      attachMentionAutocomplete, loadComments, duplicateTask,
      safeInternalFileHref, safeExtHref, canPreviewAttachment,
      hasPerm, isAdmin, userOpts, managerOpts, directorOpts,
      getCurrentView, onBoardRefresh,
    } = host;

    if (activeWsDlg) {
      try { activeWsDlg.close(); } catch { /* ignore */ }
      activeWsDlg.remove();
      activeWsDlg = null;
    }

    const dlg = document.createElement('dialog');
    dlg.id = 'taskWsDlg';
    dlg.className = 'tw-ws-dlg';
    dlg.setAttribute('aria-label', tr('Задача'));
    dlg.innerHTML = `<div class="tw-ws-shell"><div class="empty" aria-busy="true">${esc(tr('Загрузка…'))}</div></div>`;
    document.body.appendChild(dlg);
    activeWsDlg = dlg;

    let ws = null;
    let activeTab = opts.submissionId ? 'history' : (opts.tab || 'overview');
    let highlightSubmissionId = opts.submissionId ? Number(opts.submissionId) : null;
    let isFullscreen = false;
    let draftDirty = false;
    let commentDirty = false;
    let draftValue = '';
    let draftSavedBaseline = '';
    let submitInFlight = false;
    let completeInFlight = false;
    let attachFilter = { q: '', tag: '', category: '', uploaderId: '' };
    let selectedSubmitFileIds = new Set();
    let selectedSubmitLinkIds = new Set();
    let editPanelOpen = false;
    let pendingCommentDrive = [];
    let savedCommentText = '';
    let commentMentionCtrl = null;
    let loadedCommentsOnce = false;

    const closeCheck = () => {
      if (draftDirty || commentDirty) {
        return confirm(tr('Есть несохранённые изменения. Закрыть окно без сохранения?'));
      }
      return true;
    };
    dlg.dataset.hasUnsavedGuard = '1';
    dlg.addEventListener('cancel', ev => {
      if (!closeCheck()) ev.preventDefault();
    });
    dlg.addEventListener('close', () => {
      commentMentionCtrl?.destroy?.();
      commentMentionCtrl = null;
      if (activeWsDlg === dlg) activeWsDlg = null;
      dlg.remove();
    });
    const requestClose = () => {
      if (!closeCheck()) return;
      draftDirty = false;
      commentDirty = false;
      try { dlg.close(); } catch { dlg.remove(); }
    };
    // Hook into universal SmartTechDialog close X button
    dlg._twRequestClose = requestClose;

    if (window.SmartTechDialog?.showModal) window.SmartTechDialog.showModal(dlg);
    else dlg.showModal();

    const syncLocalTask = tObj => {
      const S = getState();
      if (!S?.tasks || !tObj) return;
      const idx = S.tasks.findIndex(x => x.id === tObj.id);
      if (idx >= 0) S.tasks[idx] = { ...S.tasks[idx], ...tObj };
      else if (opts.archivedTask && tObj.id) S.tasks = [...S.tasks];
    };

    const reloadWorkspace = async ({ preserveDraft = true } = {}) => {
      const prevDraft = preserveDraft ? draftValue : '';
      const data = await api('GET', `/api/tasks/${taskId}/workspace`);
      ws = data;
      syncLocalTask(data.task);
      const serverDraft = data.myProgress?.draftNote || '';
      if (!preserveDraft || !draftDirty) {
        draftValue = serverDraft;
        draftSavedBaseline = serverDraft;
        draftDirty = false;
      } else {
        draftValue = prevDraft;
      }
      if (activeTab === 'comments') loadedCommentsOnce = false;
      render();
      onBoardRefresh?.();
    };

    const doUploadFiles = async fileList => {
      const files = [...(fileList || [])];
      if (!files.length) return;
      const progWrap = dlg.querySelector('#twUpProg');
      const progBar = dlg.querySelector('#twUpBar');
      const progPct = dlg.querySelector('#twUpPct');
      if (progWrap) progWrap.hidden = false;
      const uploadedNames = [];
      const errs = [];
      try {
        for (let i = 0; i < files.length; i++) {
          try {
            await uploadFileStream(files[i], {
              taskId: ws.task.id,
              projectId: ws.task.projectId,
              onProgress: pct => {
                if (progBar) progBar.value = pct;
                if (progPct) progPct.textContent = files.length > 1 ? `${i + 1}/${files.length} · ${pct}%` : `${pct}%`;
              },
            });
            uploadedNames.push(files[i].name);
          } catch (e) { errs.push(`${files[i].name}: ${e.message}`); }
        }
        if (uploadedNames.length) {
          await sendDeferredNotification(`/api/tasks/${ws.task.id}/attachments/notify`, { fileNames: uploadedNames, count: uploadedNames.length }, 'Не удалось отправить уведомление о вложении');
          toast(uploadedNames.length === 1 ? tr('Файл прикреплён') : `${tr('Прикреплено файлов')}: ${uploadedNames.length}`);
          await reloadWorkspace({ preserveDraft: true });
        }
        if (errs.length) toast(errs[0], true);
      } finally {
        if (progWrap) progWrap.hidden = true;
      }
    };

    const doSubmitWork = async () => {
      if (submitInFlight) return;
      submitInFlight = true;
      const noteText = draftValue.trim();
      const idempotencyKey = `sub-${ws.task.id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      dlg.querySelectorAll('[data-tw-act="submit"]').forEach(b => { b.disabled = true; });
      try {
        const res = await api('POST', `/api/tasks/${ws.task.id}/submit`, {
          note: noteText,
          fileIds: [...selectedSubmitFileIds],
          linkIds: [...selectedSubmitLinkIds],
          idempotencyKey,
        });
        selectedSubmitFileIds.clear();
        selectedSubmitLinkIds.clear();
        draftValue = '';
        draftSavedBaseline = '';
        draftDirty = false;
        ws = res.workspace;
        syncLocalTask(ws.task);
        toast(res.alreadySubmitted ? tr('Работа уже отправлена') : tr('Работа отправлена на проверку'));
        render();
        onBoardRefresh?.();
        refresh?.({ background: true }).catch(() => {});
      } catch (err) {
        toast(err.message, true);
        dlg.querySelectorAll('[data-tw-act="submit"]').forEach(b => { b.disabled = false; });
      } finally {
        submitInFlight = false;
      }
    };

    const doCompleteTask = async () => {
      if (completeInFlight) return;
      completeInFlight = true;
      dlg.querySelectorAll('[data-tw-act="complete"]').forEach(b => { b.disabled = true; });
      try {
        const res = await api('POST', `/api/tasks/${ws.task.id}/complete`, {});
        toast(res.alreadyCompleted ? tr('Задача уже завершена') : tr('Задача завершена и перенесена в архив'));
        await reloadWorkspace({ preserveDraft: true });
        refresh?.({ background: true }).catch(() => {});
      } catch (err) {
        toast(err.message, true);
        dlg.querySelectorAll('[data-tw-act="complete"]').forEach(b => { b.disabled = false; });
      } finally {
        completeInFlight = false;
      }
    };

    const doSaveDraft = async () => {
      try {
        await api('PUT', `/api/tasks/${ws.task.id}/draft`, { draftNote: draftValue });
        draftSavedBaseline = draftValue;
        draftDirty = false;
        toast(tr('Черновик сохранён'));
        const btn = dlg.querySelector('[data-tw-act="save-draft"]');
        if (btn) btn.classList.remove('is-dirty');
      } catch (err) {
        toast(err.message, true);
      }
    };

    const doReview = async (action, targetUserId, submissionId = null) => {
      let note = '';
      if (action === 'request_revision') {
        const r = prompt(tr('Укажите, что нужно исправить:'));
        if (r === null) return;
        note = r.trim();
        if (!note) { toast(tr('Укажите причину возврата на доработку'), true); return; }
      } else if (action === 'comment') {
        const r = prompt(tr('Введите комментарий проверяющего:'));
        if (r === null) return;
        note = r.trim();
        if (!note) return;
      }
      try {
        const res = await api('POST', `/api/tasks/${ws.task.id}/review`, {
          action,
          targetUserId,
          ...(submissionId ? { submissionId } : {}),
          note,
        });
        ws = res.workspace;
        syncLocalTask(ws.task);
        toast(action === 'accept' ? tr('Работа принята') : (action === 'request_revision' ? tr('Запрошена доработка') : tr('Комментарий добавлен')));
        render();
        onBoardRefresh?.();
        refresh?.({ background: true }).catch(() => {});
      } catch (err) {
        toast(err.message, true);
      }
    };

    const openRolePicker = role => {
      const S = getState();
      const users = S?.users || [];
      const applyRole = async (patch, okMsg) => {
        try {
          const res = await api('PUT', `/api/tasks/${ws.task.id}/participants`, patch);
          ws = res.workspace; syncLocalTask(ws.task); render(); onBoardRefresh?.(); toast(tr(okMsg));
        } catch (err) { toast(err.message, true); }
      };
      if (role === 'assignee') {
        openEmployeePicker({
          title: 'Изменить ответственного',
          role: 'assignee',
          multi: false,
          users,
          selectedIds: ws.task.assigneeId ? [ws.task.assigneeId] : [],
          onConfirm: async uid => {
            if (!uid) return;
            await applyRole({ assigneeId: uid }, 'Ответственный обновлён');
          },
        });
      } else if (role === 'reviewer') {
        openEmployeePicker({
          title: 'Выбрать проверяющего',
          role: 'reviewer',
          multi: false,
          users,
          selectedIds: ws.task.reviewerId ? [ws.task.reviewerId] : [],
          onConfirm: async uid => {
            await applyRole({ reviewerId: uid || null }, 'Проверяющий обновлён');
          },
        });
      } else if (role === 'coassignee') {
        openEmployeePicker({
          title: 'Добавить соисполнителей',
          role: 'coassignee',
          multi: true,
          users,
          selectedIds: ws.task.coassignees || [],
          excludeIds: ws.task.assigneeId ? [ws.task.assigneeId] : [],
          onConfirm: async ids => {
            await applyRole({ coassignees: ids }, 'Соисполнители обновлены');
          },
        });
      } else if (role === 'watcher') {
        openEmployeePicker({
          title: 'Добавить наблюдателей',
          role: 'watcher',
          multi: true,
          users,
          selectedIds: ws.task.watchers || [],
          excludeIds: [ws.task.assigneeId, ...(ws.task.coassignees || [])].filter(Boolean),
          onConfirm: async ids => {
            await applyRole({ watchers: ids }, 'Наблюдатели обновлены');
          },
        });
      }
    };

    const renderSummaryStrip = () => {
      const s = ws.progressSummary;
      return `<div class="tw-prog-strip">
        <div class="tw-prog-cell"><span>${esc(tr('Ответственные'))}</span><b>${s.totalResponsible}</b></div>
        <div class="tw-prog-cell is-mute"><span>${esc(tr('Не начали'))}</span><b>${s.notStarted}</b></div>
        <div class="tw-prog-cell is-info"><span>${esc(tr('В работе'))}</span><b>${s.inProgress}</b></div>
        <div class="tw-prog-cell is-warn"><span>${esc(tr('Отправлено'))}</span><b>${s.submitted}</b></div>
        <div class="tw-prog-cell is-ok"><span>${esc(tr('Принято'))}</span><b>${s.accepted}</b></div>
        <div class="tw-prog-cell is-bad"><span>${esc(tr('Доработка'))}</span><b>${s.revisionRequired}</b></div>
      </div>`;
    };

    const renderChecklistBlock = () => {
      const items = ws.checklist || [];
      const total = items.length;
      const done = items.filter(x => x.done).length;
      const canEdit = ws.permissions.canEditTask && !['director_review', 'approved'].includes(ws.task.approvalStage || 'none');
      if (!total && !canEdit) return '';
      return `<section class="tw-card">
        <div class="cl-head">
          <h4>${esc(tr('Чек-лист задачи'))}</h4>
          <span class="badge ${total && done === total ? 'b-ok' : 'b-mute'}">${done} / ${total}</span>
        </div>
        ${items.length ? `<div class="cl-list">${items.map(it => `<div class="cl-item ${it.done ? 'is-done' : ''}">
          <label><input type="checkbox" data-tw-cl-toggle="${it.id}" ${it.done ? 'checked' : ''} ${canEdit ? '' : 'disabled'}><span>${esc(it.title)}</span></label>
          ${canEdit ? `<button type="button" class="link" data-tw-cl-del="${it.id}" title="${esc(tr('Удалить'))}">×</button>` : ''}
        </div>`).join('')}</div>` : `<div class="sub">${esc(tr('Пунктов пока нет'))}</div>`}
        ${canEdit ? `<div class="cl-add mt-4">
          <input id="twClNew" placeholder="${esc(tr('Добавить пункт проверки…'))}" maxlength="500">
          <button type="button" class="btn sm" id="twClAdd">+ ${esc(tr('Пункт'))}</button>
        </div>` : ''}
      </section>`;
    };

    const renderApprovalPipeline = () => {
      const t = ws.task;
      const st = t.approvalStage || 'none';
      if (t.workflowType !== 'ticket' && st === 'none') return '';
      const isMgrActor = ['manager', 'admin', 'super_admin'].includes(getState().me?.access) || Number(t.managerId) === Number(getState().me?.id);
      const isDirActor = isAdmin();
      return `<section class="tw-card tw-approval-card">
        <div class="cl-head"><h4>${esc(tr('Согласование и утверждение'))}</h4><span class="badge ${st === 'approved' ? 'b-ok' : (st === 'rejected' ? 'b-bad' : 'b-warn')}">${esc(tr(st === 'manager_review' ? 'У менеджера' : (st === 'director_review' ? 'У директора' : (st === 'approved' ? 'Утверждено' : (st === 'rejected' ? 'На доработке' : 'Обычная')))))}</span></div>
        ${t.approvalNote ? `<div class="alert-banner ${st === 'rejected' ? 'alert-bad' : 'alert-warn'} mt-4">${esc(t.approvalNote)}</div>` : ''}
        <div class="hdr-actions mt-8">
          ${(st === 'none' || st === 'rejected') && ws.permissions.canEditTask ? `<button type="button" class="btn primary sm" data-tw-appr="submit_manager">${esc(tr('Отправить менеджеру'))}</button>` : ''}
          ${st === 'manager_review' && isMgrActor ? `<button type="button" class="btn primary sm" data-tw-appr="manager_approve">✓ ${esc(tr('Пункты проверены → Директору'))}</button>` : ''}
          ${['director_review', 'manager_review'].includes(st) && isDirActor ? `<button type="button" class="btn primary sm" data-tw-appr="director_approve">✓ ${esc(tr('Утвердить (Директор)'))}</button>` : ''}
          ${['manager_review', 'director_review'].includes(st) && ((st === 'manager_review' && isMgrActor) || (st === 'director_review' && isDirActor)) ? `<button type="button" class="btn sm danger-ghost" data-tw-appr="reject">↩ ${esc(tr('Вернуть на доработку'))}</button>` : ''}
          ${(st === 'rejected' || (st === 'approved' && isDirActor)) && ws.permissions.canEditTask ? `<button type="button" class="btn sm" data-tw-appr="reopen">${esc(tr('Сбросить в черновик'))}</button>` : ''}
        </div>
      </section>`;
    };

    const attachmentKey = it => `${it.source || 'direct'}:${Number(it.fileId || 0)}:${Number(it.linkId || 0)}`;
    const previewLink = it => canPreviewAttachment(it)
      ? `<button type="button" class="link" data-tw-prev="${esc(attachmentKey(it))}">${esc(window.SmartTechFilePreview.label())} · ${esc(it.name)}</button>`
      : esc(it.name);

    const renderOverviewTab = () => {
      const t = ws.task;
      const p = ws.permissions;
      const mp = ws.myProgress;
      const creator = ws.participants.creator;
      const reviewer = ws.participants.reviewer;
      const rem = fmtRemaining(t);
      const refFiles = (ws.attachments.items || []).filter(i => i.meta.category === 'reference');

      const configSection = p.canEditConfig ? `<details class="tw-card tw-adv-details" ${editPanelOpen ? 'open' : ''}>
        <summary>⚙ ${esc(tr('Редактировать параметры задачи'))}</summary>
        <form id="twConfigForm" class="tw-config-grid mt-8">
          <label class="full">${esc(tr('Название'))}<input type="text" name="title" value="${esc(t.title)}" required maxlength="200"></label>
          <label>${esc(tr('Приоритет'))}<select name="priority">${['low', 'medium', 'high', 'critical'].map(k => `<option value="${k}" ${t.priority === k ? 'selected' : ''}>${esc(tr(k === 'low' ? 'Низкий' : (k === 'medium' ? 'Средний' : (k === 'high' ? 'Высокий' : 'Критичный'))))}</option>`).join('')}</select></label>
          <label>${esc(tr('Оценка, ч'))}<input type="number" step="0.5" min="0" name="estimate" value="${t.estimate ?? ''}"></label>
          <label class="full">${esc(tr('Срок (дата и время)'))}<input type="text" name="due" value="${esc(t.due || '')}" placeholder="YYYY-MM-DDTHH:mm"></label>
          <label>${esc(tr('Режим задачи'))}<select name="workflowType"><option value="task" ${t.workflowType === 'task' ? 'selected' : ''}>${esc(tr('Обычная задача'))}</option><option value="ticket" ${t.workflowType === 'ticket' ? 'selected' : ''}>${esc(tr('Заявка (согласование)'))}</option></select></label>
          <label>${esc(tr('Проверяющий менеджер'))}<select name="managerId">${(managerOpts?.(t.managerId) || []).map(o => `<option value="${esc(o.value)}" ${String(t.managerId || '') === String(o.value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select></label>
          <label class="full">${esc(tr('Утверждающий директор'))}<select name="directorId">${(directorOpts?.(t.directorId) || []).map(o => `<option value="${esc(o.value)}" ${String(t.directorId || '') === String(o.value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select></label>
          <label class="full">${esc(tr('Описание'))}<textarea name="description" rows="3" maxlength="10000">${esc(t.description || '')}</textarea></label>
          <label class="full">${esc(tr('Инструкции для исполнителя'))}<textarea name="instructions" rows="3" maxlength="10000">${esc(t.instructions || '')}</textarea></label>
          <div class="full hdr-actions tw-end-actions">
            <button type="submit" class="btn primary sm">${esc(tr('Сохранить изменения'))}</button>
          </div>
        </form>
      </details>` : '';

      const reviewQueueHtml = p.canReview && ws.reviewQueue.length ? `<section class="tw-card tw-review-queue">
        <div class="cl-head"><h4>${esc(tr('Ожидают проверки'))}</h4><span class="badge b-warn">${ws.reviewQueue.length}</span></div>
        ${ws.reviewQueue.map(rq => `<div class="tw-rq-row">
          <div class="tw-rq-head">
            ${avatarSmall(rq, 'sm')}
            <div>
              <b>${esc(rq.name)}</b>${rq.department || rq.title ? ` <span class="sub">· ${esc(rq.department || rq.title)}</span>` : ''}
              <div class="sub">${rq.submittedAt ? `${esc(tr('Отправлено'))}: ${esc(fmtDateTime(rq.submittedAt))}` : ''}</div>
            </div>
            ${partBadge(rq.status)}
          </div>
          ${rq.submissionNote ? `<div class="tw-rq-note">${esc(rq.submissionNote)}</div>` : ''}
          <div class="hdr-actions mt-4">
            <button type="button" class="btn sm primary" data-tw-rev="accept" data-uid="${rq.userId}">✓ ${esc(tr('Принять работу'))}</button>
            <button type="button" class="btn sm danger-ghost" data-tw-rev="request_revision" data-uid="${rq.userId}">↩ ${esc(tr('Запросить доработку'))}</button>
            <button type="button" class="btn sm" data-tw-rev="comment" data-uid="${rq.userId}">💬 ${esc(tr('Комментарий'))}</button>
          </div>
        </div>`).join('')}
      </section>` : '';

      const myExecCard = p.isResponsible && mp ? `<section class="tw-card tw-exec-card">
        <div class="cl-head">
          <h4>${esc(tr('Мой статус и результат работы'))}</h4>
          ${partBadge(mp.status)}
        </div>
        <div class="sub tw-times-row">
          ${mp.startedAt ? `<span>${esc(tr('Начато'))}: <b>${esc(fmtDateTime(mp.startedAt))}</b></span>` : ''}
          ${mp.submittedAt ? `<span>${esc(tr('Отправлено'))}: <b>${esc(fmtDateTime(mp.submittedAt))}</b></span>` : ''}
          ${mp.revisionCount > 0 ? `<span>${esc(tr('Доработок'))}: <b>${mp.revisionCount}</b></span>` : ''}
        </div>
        ${mp.status === 'revision_required' && mp.revisionNote ? `<div class="alert-banner alert-bad mt-8"><b>${esc(tr('Запрошена доработка'))}:</b> ${esc(mp.revisionNote)}</div>` : ''}
        ${mp.status === 'accepted' ? `<div class="alert-banner alert-ok mt-8">✓ ${esc(tr('Ваша работа принята'))}</div>` : ''}
        ${p.canSubmit ? `<div class="tw-result-compose mt-8">
          <textarea id="twDraftNote" rows="3" maxlength="10000" placeholder="${esc(tr('Опишите выполненную работу или итог исследования (можно отправить и без файлов)…'))}">${esc(draftValue)}</textarea>
          <div class="tw-result-actions mt-8">
            <div class="hdr-actions">
              ${p.canStart ? `<button type="button" class="btn sm" data-tw-act="start">▶ ${esc(tr('Начать работу'))}</button>` : ''}
              <button type="button" class="btn sm ${draftDirty ? 'is-dirty' : ''}" data-tw-act="save-draft">💾 ${esc(tr('Сохранить черновик'))}</button>
              ${p.canAttachFiles && hasPerm('files') ? `<button type="button" class="btn sm" data-tw-act="attach-local">📎 ${esc(tr('Прикрепить файлы'))}</button>` : ''}
            </div>
            <button type="button" class="btn primary" data-tw-act="submit">📤 ${esc(mp.status === 'revision_required' ? tr('Отправить исправленную работу') : tr('Отправить работу'))}</button>
          </div>
        </div>` : ''}
      </section>` : '';

      const metaSummary = `<div class="tw-meta-grid">
        <div class="tw-meta-item"><span>${esc(tr('Постановщик'))}</span><div>${creator ? `${avatarSmall(creator, 'xs')} <b>${esc(creator.name)}</b>` : '—'}</div></div>
        <div class="tw-meta-item"><span>${esc(tr('Проверяющий'))}</span><div>${reviewer ? `${avatarSmall(reviewer, 'xs')} <b>${esc(reviewer.name)}</b>` : '—'}</div></div>
        <div class="tw-meta-item"><span>${esc(tr('Срок'))}</span><div>${t.due ? `<b>${esc(t.due.replace('T', ' '))}</b>` : esc(tr('Не указан'))}${rem ? ` <span class="sub">(${esc(rem)})</span>` : ''}</div></div>
        <div class="tw-meta-item"><span>${esc(tr('Оценка'))}</span><div>${t.estimate != null ? `${esc(t.estimate)} ${esc(tr('ч'))}` : '—'}</div></div>
      </div>`;

      return `<div class="tw-overview-stack">
        ${t.workflowStatus === 'completed' || t.status === 'done' ? `<div class="task-done-banner">
          <div>
            <strong>✓ ${esc(tr('Задача завершена'))}</strong>
            ${t.completedAt ? `<div class="sub">${esc(tr('Дата завершения'))}: <b>${esc(fmtDateTime(t.completedAt))}</b>${t.completedByName ? ` · ${esc(tr('Завершил(а)'))}: <b>${esc(t.completedByName)}</b>` : ''}</div>` : ''}
          </div>
          ${p.canReopen ? `<button type="button" class="btn sm" data-tw-act="reopen">↩ ${esc(tr('Переоткрыть задачу'))}</button>` : ''}
        </div>` : ''}
        ${p.canReview ? renderSummaryStrip() : ''}
        ${metaSummary}
        ${t.description ? `<section class="tw-card"><h4>${esc(tr('Описание'))}</h4><div class="tw-prose">${esc(t.description)}</div></section>` : ''}
        ${t.instructions ? `<section class="tw-card tw-instructions"><h4>${esc(tr('Инструкции для исполнителя'))}</h4><div class="tw-prose">${esc(t.instructions)}</div></section>` : ''}
        ${myExecCard}
        ${reviewQueueHtml}
        ${renderApprovalPipeline()}
        ${renderChecklistBlock()}
        ${refFiles.length ? `<section class="tw-card">
          <div class="cl-head"><h4>${esc(tr('Материалы задачи'))}</h4><button type="button" class="link" data-tw-tab="files">${esc(tr('Все файлы'))} (${ws.attachments.totalCount}) →</button></div>
          <div class="tw-mini-files">${refFiles.slice(0, 4).map(it => `<span class="tw-mini-file-chip">📎 ${it.meta.title ? esc(it.meta.title) + " · " : ""}${previewLink(it)}</span>`).join('')}</div>
        </section>` : ''}
        ${configSection}
      </div>`;
    };

    const renderParticipantsTab = () => {
      const p = ws.permissions;
      const creator = ws.participants.creator;
      const reviewer = ws.participants.reviewer;
      const resp = ws.participants.responsible;
      const obs = ws.participants.observers;
      return `<div class="tw-overview-stack">
        ${renderSummaryStrip()}
        <section class="tw-card">
          <div class="cl-head"><h4>${esc(tr('Постановщик и проверяющий'))}</h4>${p.canManageParticipants ? `<button type="button" class="btn sm" data-tw-pick="reviewer">✎ ${esc(tr('Изменить проверяющего'))}</button>` : ''}</div>
          <div class="tw-part-grid">
            <div class="tw-part-row">
              ${avatarSmall(creator, 'sm')}
              <div class="tw-part-info"><b>${esc(creator?.name || '—')}</b><div class="sub">${esc(tr('Постановщик'))}${creator?.department ? ` · ${esc(creator.department)}` : ''}</div></div>
              <span class="badge b-mute">${esc(tr('Автор'))}</span>
            </div>
            <div class="tw-part-row">
              ${avatarSmall(reviewer, 'sm')}
              <div class="tw-part-info"><b>${esc(reviewer?.name || '—')}</b><div class="sub">${esc(tr('Проверяющий'))}${reviewer?.isFallback ? ` (${esc(tr('по умолчанию'))})` : ''}</div></div>
              <span class="badge">${esc(tr('Проверяющий'))}</span>
            </div>
          </div>
        </section>

        <section class="tw-card">
          <div class="cl-head">
            <h4>${esc(tr('Ответственные и соисполнители'))} (${resp.length})</h4>
            ${p.canManageParticipants ? `<div class="hdr-actions">
              <button type="button" class="btn sm" data-tw-pick="assignee">${esc(tr('Изменить ответственного'))}</button>
              <button type="button" class="btn sm" data-tw-pick="coassignee">+ ${esc(tr('Добавить соисполнителя'))}</button>
            </div>` : ''}
          </div>
          ${resp.length ? `<div class="tw-part-list">${resp.map(r => `<div class="tw-part-detail">
            <div class="tw-part-row">
              ${avatarSmall(r, 'sm')}
              <div class="tw-part-info">
                <b>${esc(r.name)}</b>
                <div class="sub">${esc([r.role === 'assignee' ? tr('Ответственный') : tr('Соисполнитель'), r.department, r.title].filter(Boolean).join(' · '))}</div>
                <div class="sub">
                  ${r.startedAt ? `${esc(tr('Начато'))}: ${esc(fmtDateTime(r.startedAt))}` : esc(tr('Ещё не начал'))}
                  ${r.submittedAt ? ` · ${esc(tr('Отправлено'))}: ${esc(fmtDateTime(r.submittedAt))}` : ''}
                  ${r.revisionCount ? ` · ${esc(tr('Доработок'))}: ${r.revisionCount}` : ''}
                </div>
              </div>
              ${partBadge(r.status)}
            </div>
            ${r.submissionNote ? `<div class="tw-sub-snippet"><b>${esc(tr('Результат'))}:</b> ${esc(r.submissionNote)}</div>` : ''}
            ${r.revisionNote ? `<div class="tw-sub-snippet is-rev"><b>${esc(tr('Замечание'))}:</b> ${esc(r.revisionNote)}</div>` : ''}
            ${p.canReview && r.status === 'submitted' ? `<div class="hdr-actions mt-4">
              <button type="button" class="btn sm primary" data-tw-rev="accept" data-uid="${r.userId}">✓ ${esc(tr('Принять работу'))}</button>
              <button type="button" class="btn sm danger-ghost" data-tw-rev="request_revision" data-uid="${r.userId}">↩ ${esc(tr('Запросить доработку'))}</button>
            </div>` : ''}
          </div>`).join('')}</div>` : `<div class="empty small">${esc(tr('Ответственные не назначены'))}</div>`}
        </section>

        <section class="tw-card">
          <div class="cl-head">
            <h4>${esc(tr('Наблюдатели'))} (${obs.length})</h4>
            ${p.canManageParticipants ? `<button type="button" class="btn sm" data-tw-pick="watcher">+ ${esc(tr('Добавить наблюдателя'))}</button>` : ''}
          </div>
          <div class="sub mb-8">${esc(tr('Наблюдатели видят задачу и комментарии, но не учитываются в прогрессе исполнения.'))}</div>
          ${obs.length ? `<div class="tw-obs-chips">${obs.map(o => `<span class="tw-obs-chip">${avatarSmall(o, 'xs')}<span>${esc(o.name)}</span></span>`).join('')}</div>` : `<div class="sub">${esc(tr('Наблюдателей нет'))}</div>`}
        </section>
      </div>`;
    };

    const renderFilesTab = () => {
      const p = ws.permissions;
      const att = ws.attachments;
      const allItems = att.items || [];
      const qLower = attachFilter.q.trim().toLowerCase();
      const tagLower = attachFilter.tag.trim().toLowerCase();
      const catF = attachFilter.category;
      const upF = Number(attachFilter.uploaderId || 0);

      const filteredGroups = (att.groups || []).map(g => {
        if (upF > 0 && Number(g.userId) !== upF) return null;
        const gItems = g.items.filter(it => {
          if (catF && it.meta.category !== catF) return false;
          if (tagLower && !(it.meta.tags || []).some(t => t.toLowerCase() === tagLower)) return false;
          if (qLower) {
            const hay = `${it.name} ${it.meta.title} ${it.meta.description} ${it.meta.comment} ${(it.meta.tags || []).join(' ')} ${it.uploaderName}`.toLowerCase();
            if (!hay.includes(qLower)) return false;
          }
          return true;
        });
        if (!gItems.length) return null;
        return { ...g, items: gItems };
      }).filter(Boolean);

      const uploaders = (att.groups || []).map(g => ({ id: g.userId, name: g.name }));
      const renderFileRow = it => {
        const srcText = it.source === 'nextcloud' ? 'Nextcloud' : (it.source === 'google_drive' ? 'Google Drive' : (it.source === 'platform' ? tr('Платформа') : tr('Файл')));
        const canPrev = canPreviewAttachment(it);
        const safeDl = safeInternalFileHref(it.internalDownloadUrl);
        const canEditMeta = Number(it.uploaderUserId || 0) === Number(getState().me?.id) || p.canReview || p.canEditTask;
        const canDetach = Number(it.attachedBy || it.ownerId || 0) === Number(getState().me?.id) || p.canEditTask || isAdmin();
        const isChecked = it.source === 'direct' ? selectedSubmitFileIds.has(Number(it.fileId || it.id)) : selectedSubmitLinkIds.has(Number(it.linkId || it.id));
        const ncDl = it.source === 'nextcloud' && it.path && !it.internalAvailable
          ? `/api/v1/integrations/nextcloud/files/content?${new URLSearchParams({ path: it.path, ...(it.fileId ? { fileId: String(it.fileId) } : {}), mode: 'download' }).toString()}`
          : '';
        return `<div class="tw-file-row">
          <div class="tw-file-main">
            ${p.canSubmit ? `<input type="checkbox" data-tw-sub-sel="${it.source === 'direct' ? `f:${it.fileId || it.id}` : `l:${it.linkId || it.id}`}" ${isChecked ? 'checked' : ''} title="${esc(tr('Включить в отправку работы'))}">` : ''}
            <div class="tw-file-info">
              <div class="tw-file-title-line">
                <span class="badge b-mute">${esc(srcText)}</span>
                <span class="badge b-info-soft">${esc(tr(CAT_LABEL[it.meta.category] || 'Материалы задачи'))}</span>
                <b>${esc(it.meta.title || it.name)}</b>
                ${it.meta.title ? `<span class="sub">(${esc(it.name)})</span>` : ''}
                ${it.sizeBytes ? `<span class="sub">${esc(fmtBytes(it.sizeBytes))}</span>` : ''}
              </div>
              ${it.meta.description ? `<div class="sub">${esc(it.meta.description)}</div>` : ''}
              ${it.meta.comment ? `<div class="sub tw-file-cmt">💬 ${esc(it.meta.comment)}</div>` : ''}
              ${(it.meta.tags || []).length ? `<div class="tw-tag-row">${it.meta.tags.map(tg => `<span class="tw-tag-pill">${esc(translateTag(tg))}</span>`).join('')}</div>` : ''}
            </div>
          </div>
          <div class="att-actions">
            ${canPrev ? `<button type="button" class="link" data-tw-prev="${esc(attachmentKey(it))}">${esc(window.SmartTechFilePreview.label())}</button>` : ''}
            ${(it.source === 'direct' || it.source === 'platform') ? `<button type="button" class="link" data-tw-dl="${it.fileId}">${esc(tr('Скачать'))}</button>` : ''}
            ${ncDl ? `<a class="link" href="${esc(ncDl)}">${esc(tr('Скачать'))}</a>` : ''}
            ${safeDl ? `<a class="link" href="${esc(safeDl)}" target="_blank" rel="noopener noreferrer">${esc(tr('Открыть'))}</a>` : ''}
            ${canEditMeta ? `<button type="button" class="link" data-tw-meta="${esc(attachmentKey(it))}">🏷 ${esc(tr('Теги'))}</button>` : ''}
            ${canDetach ? `<button type="button" class="link danger-link" data-tw-del="${esc(attachmentKey(it))}">${esc(tr('Открепить'))}</button>` : ''}
          </div>
        </div>`;
      };

      return `<div class="tw-overview-stack">
        ${p.canAttachFiles ? `<section class="tw-card tw-up-card">
          <div class="hdr-actions att-toolbar">
            ${hasPerm('files') ? `<input type="file" id="twFileInp" multiple class="visually-hidden">
            <button type="button" class="btn sm primary" data-tw-act="attach-local">📎 ${esc(tr('Загрузить с устройства'))}</button>
            <button type="button" class="btn sm" data-tw-act="attach-platform">📁 ${esc(tr('С платформы'))}</button>` : ''}
            <button type="button" class="btn sm" id="twNcBtn" hidden>☁ Nextcloud</button>
            <button type="button" class="btn sm gdrive-btn" id="twGdBtn" hidden>${esc(tr('Прикрепить из Google Drive'))}</button>
          </div>
          <div class="sub mt-4">${esc(tr('Описание и теги необязательны — файл загружается сразу.'))}</div>
          <div id="twUpProg" class="upload-bar mt-4" hidden><progress class="pbar" id="twUpBar" max="100" value="0"></progress><span id="twUpPct">0%</span></div>
        </section>` : ''}

        <div class="tw-file-filters">
          <input type="search" id="twAttQ" placeholder="${esc(tr('Поиск по имени, описанию, тегу или сотруднику…'))}" value="${esc(attachFilter.q)}">
          <select id="twAttCat">
            <option value="">${esc(tr('Все категории'))}</option>
            ${Object.entries(CAT_LABEL).map(([k, lbl]) => `<option value="${k}" ${attachFilter.category === k ? 'selected' : ''}>${esc(tr(lbl))}</option>`).join('')}
          </select>
          <select id="twAttTag">
            <option value="">${esc(tr('Все теги'))}</option>
            ${(att.availableTags || PREDEFINED_TAGS).map(tg => `<option value="${esc(tg)}" ${attachFilter.tag === tg ? 'selected' : ''}>${esc(translateTag(tg))}</option>`).join('')}
          </select>
          <select id="twAttUploader">
            <option value="">${esc(tr('Все сотрудники'))}</option>
            ${uploaders.map(u => `<option value="${u.id}" ${String(attachFilter.uploaderId) === String(u.id) ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}
          </select>
        </div>

        ${filteredGroups.length ? filteredGroups.map(g => `<section class="tw-card tw-file-group" data-uploader-id="${g.userId}">
          <div class="tw-fg-head">
            <div class="tw-fg-who">
              ${avatarSmall(g, 'sm')}
              <div>
                <b>${esc(g.name)}</b>${g.department || g.title ? ` <span class="sub">· ${esc(g.department || g.title)}</span>` : ''}
                <div class="sub">${g.fileCount} ${esc(tr('файл.'))}${g.latestSubmissionAt ? ` · ${esc(tr('Отправлено'))}: ${esc(fmtDateTime(g.latestSubmissionAt))}` : ''}</div>
              </div>
            </div>
            <div class="hdr-actions">
              ${g.individualStatus ? partBadge(g.individualStatus) : `<span class="badge b-mute">${esc(tr(g.roleHint === 'reviewer' ? 'Проверяющий' : (g.roleHint === 'creator' ? 'Постановщик' : 'Материалы задачи')))}</span>`}
            </div>
          </div>
          ${g.submissionComment ? `<div class="tw-sub-snippet mb-8">${esc(g.submissionComment)}</div>` : ''}
          <div class="tw-file-list">${g.items.map(renderFileRow).join('')}</div>
        </section>`).join('') : `<div class="empty small">${esc(tr('Прикреплённых файлов нет'))}</div>`}
      </div>`;
    };

    const renderCommentsTab = () => {
      return `<section class="tw-card">
        <div id="cList" class="sub">${esc(tr('Загрузка…'))}</div>
        <div class="c-new mt-8">
          <div class="c-compose">
            <textarea id="cText" placeholder="${esc(tr('Написать комментарий…'))}" maxlength="5000"></textarea>
            <div id="cVoiceHost" class="st-voice-host" hidden></div>
            <div id="cMentionChips" class="composer-chips"></div>
            <div class="sub">${esc(tr('Подсказка: введите @ для упоминания сотрудника'))}</div>
            <div id="cPendingDrive"></div>
            <div class="hdr-actions mt-4">
              <button type="button" class="btn sm st-voice-btn st-voice-pill-btn" id="cVoice"></button>
              <button type="button" class="btn sm gdrive-btn" id="cGoogleDriveBtn">${esc(tr('Прикрепить из Google Drive'))}</button>
              <button type="button" class="btn primary" id="cSend">${esc(tr('Отправить'))}</button>
            </div>
          </div>
        </div>
      </section>`;
    };

    function submissionFiles(submission) {
      const files = new Set(submission.fileIds);
      const links = new Set(submission.linkIds);
      return ws.attachments.items.filter(it =>
        (['direct', 'platform'].includes(it.source) && files.has(Number(it.fileId))) ||
        (it.linkId && links.has(Number(it.linkId)))
      ).map(previewLink).join(' ');
    }

    const renderHistoryTab = () => {
      const subs = ws.submissions || [];
      const acts = ws.activity || [];
      return `<div class="tw-overview-stack">
        ${subs.length ? `<section class="tw-card">
          <h4>${esc(tr('История сдач и доработок'))} (${subs.length})</h4>
          <div class="tw-sub-hist">${subs.map(s => `<div class="tw-sub-card ${highlightSubmissionId === s.id ? 'is-highlighted' : ''}" data-sub-id="${s.id}">
            <div class="tw-fg-head">
              <div class="tw-fg-who">
                ${avatarSmall({ userId: s.userId, avatarVersion: s.userAvatarVersion }, 'xs')}
                <b>${esc(s.userName)} · #${s.submissionNumber}</b>
              </div>
              <div class="hdr-actions">${partBadge(s.status)}<span class="sub">${esc(fmtDateTime(s.submittedAt))}</span></div>
            </div>
            ${s.note ? `<div class="mt-4">${esc(s.note)}</div>` : `<div class="sub mt-4">${esc(tr('Без текстового комментария'))}</div>`}
            <div class="sub mt-4">${esc(tr('Файлов'))}: ${(s.fileIds?.length || 0) + (s.linkIds?.length || 0)}</div>
            <div class="hdr-actions">${submissionFiles(s)}</div>
            ${s.reviewNote ? `<div class="tw-sub-snippet is-rev mt-4"><b>${esc(s.reviewerName || tr('Проверяющий'))}:</b> ${esc(s.reviewNote)}</div>` : ''}
          </div>`).join('')}</div>
        </section>` : ''}
        <section class="tw-card">
          <h4>${esc(tr('История активности'))} (${acts.length})</h4>
          ${acts.length ? `<ol class="disc-history">${acts.map(ev => {
            const info = formatWorkflowEvent(ev);
            return `<li><span class="disc-hist-dot"></span><div><b>${esc(info.title)}</b>
              ${info.note ? `<div class="disc-hist-note">${esc(info.note)}</div>` : ''}
              <div class="sub">${esc(ev.actorName || '—')} · ${esc(fmtDateTime(ev.createdAt))}</div></div></li>`;
          }).join('')}</ol>` : `<div class="sub">${esc(tr('Записей истории пока нет'))}</div>`}
        </section>
      </div>`;
    };

    const render = () => {
      const t = ws.task;
      const p = ws.permissions;
      const shell = dlg.querySelector('.tw-ws-shell');
      const liveCommentInput = shell?.querySelector('#cText');
      if (liveCommentInput) savedCommentText = liveCommentInput.value;
      commentMentionCtrl?.destroy?.();
      commentMentionCtrl = null;
      const rem = fmtRemaining(t);
      const prioText = tr(t.priority === 'low' ? 'Низкий' : (t.priority === 'medium' ? 'Средний' : (t.priority === 'high' ? 'Высокий' : 'Критичный')));
      const prioCls = t.priority === 'critical' ? 'b-bad' : (t.priority === 'high' ? 'b-warn' : (t.priority === 'low' ? 'b-mute' : ''));
      const tabs = [
        ['overview', tr('Обзор'), ''],
        ['participants', tr('Участники'), `${ws.participants.responsible.length + ws.participants.observers.length}`],
        ['files', tr('Файлы и результаты'), `${ws.attachments.totalCount}`],
        ['comments', tr('Комментарии'), `${ws.commentCount || 0}`],
        ['history', tr('История активности'), `${ws.activity.length}`],
      ];

      shell.classList.toggle('is-fullscreen', isFullscreen);
      dlg.classList.toggle('is-fullscreen', isFullscreen);

      let primaryHdrBtn = '';
      if (p.canStart) primaryHdrBtn = `<button type="button" class="btn sm primary" data-tw-act="start">▶ ${esc(tr('Начать работу'))}</button>`;
      else if (p.canSubmit && ws.myProgress?.status !== 'accepted') primaryHdrBtn = `<button type="button" class="btn sm primary" data-tw-act="submit">📤 ${esc(tr('Отправить работу'))}</button>`;
      else if (p.canComplete) primaryHdrBtn = `<button type="button" class="btn sm btn-complete-task" id="btnCompleteTaskNow" data-tw-act="complete">✓ ${esc(tr('Завершить задачу'))}</button>`;

      shell.innerHTML = `
        <header class="tw-ws-head">
          <div class="tw-ws-title-block">
            <div class="tw-ws-crumb">${esc(t.projectName || '')}${t.workflowType === 'ticket' ? ` · <span class="ticket-code">#TK-${t.id}</span>` : ` · #${t.id}`}</div>
            <h2>${esc(t.title)}</h2>
            <div class="tw-ws-badges">
              ${wfBadge(t.workflowStatus)}
              <span class="badge ${prioCls}">${esc(prioText)}</span>
              ${taskDeadlineBadgesHtml(t)}
              ${rem ? `<span class="sub tw-rem-badge">${esc(rem)}</span>` : ''}
            </div>
          </div>
          <div class="tw-ws-head-actions">
            ${primaryHdrBtn}
            <button type="button" class="btn sm icon-btn" data-tw-act="toggle-fs" title="${esc(tr(isFullscreen ? 'Свернуть окно' : 'На весь экран'))}" aria-label="${esc(tr(isFullscreen ? 'Свернуть окно' : 'На весь экран'))}">${isFullscreen ? '⤡' : '⤢'}</button>
          </div>
        </header>
        <nav class="tw-ws-tabs" role="tablist">${tabs.map(([k, lbl, cnt]) =>
          `<button type="button" role="tab" aria-selected="${activeTab === k}" class="tw-tab ${activeTab === k ? 'is-active' : ''}" data-tw-tab="${k}">${esc(lbl)}${cnt !== '' ? ` <span class="badge b-mute">${cnt}</span>` : ''}</button>`
        ).join('')}</nav>
        <div class="tw-ws-body">
          ${activeTab === 'overview' ? renderOverviewTab() : ''}
          ${activeTab === 'participants' ? renderParticipantsTab() : ''}
          ${activeTab === 'files' ? renderFilesTab() : ''}
          ${activeTab === 'comments' ? renderCommentsTab() : ''}
          ${activeTab === 'history' ? renderHistoryTab() : ''}
        </div>
        <footer class="tw-ws-foot">
          <div class="hdr-actions">
            ${p.canComplete ? `<button type="button" class="btn sm btn-complete-task" data-tw-act="complete">✓ ${esc(tr('Завершить задачу'))}</button>` : ''}
            ${p.canArchive ? `<button type="button" class="btn sm" data-tw-act="archive">${esc(tr('Архивировать'))}</button>` : ''}
            ${hasPerm('tasks_manage') ? `<button type="button" class="btn sm" id="btnDuplicateTask" title="${esc(tr('Создать копию этой задачи'))}">⧉ ${esc(tr('Дублировать задачу'))}</button>` : ''}
          </div>
          <div class="hdr-actions">
            ${p.canSubmit ? `<button type="button" class="btn sm" data-tw-act="save-draft">💾 ${esc(tr('Сохранить черновик'))}</button>` : ''}
            <button type="button" class="btn sm" data-tw-act="close">${esc(tr('Закрыть'))}</button>
          </div>
        </footer>`;

      // Bind tabs
      shell.querySelectorAll('[data-tw-tab]').forEach(btn => {
        btn.onclick = () => {
          activeTab = btn.dataset.twTab;
          loadedCommentsOnce = false;
          render();
        };
      });

      // Bind header/footer actions
      shell.querySelectorAll('[data-tw-act]').forEach(btn => {
        btn.onclick = async () => {
          const act = btn.dataset.twAct;
          if (act === 'toggle-fs') {
            isFullscreen = !isFullscreen;
            if (activeTab === 'comments') loadedCommentsOnce = false;
            render();
          }
          else if (act === 'close') requestClose();
          else if (act === 'start') {
            try {
              const res = await api('POST', `/api/tasks/${t.id}/start`, {});
              ws = res.workspace; syncLocalTask(ws.task); render(); onBoardRefresh?.(); toast(tr('Работа начата'));
            } catch (err) { toast(err.message, true); }
          } else if (act === 'save-draft') await doSaveDraft();
          else if (act === 'submit') await doSubmitWork();
          else if (act === 'complete') await doCompleteTask();
          else if (act === 'archive') {
            if (!confirm(tr('Архивировать задачу?'))) return;
            try {
              await api('POST', `/api/tasks/${t.id}/archive`, {});
              toast(tr('Задача архивирована'));
              await reloadWorkspace({ preserveDraft: true });
              refresh?.({ background: true }).catch(() => {});
            } catch (err) { toast(err.message, true); }
          } else if (act === 'reopen') {
            const note = prompt(tr('Укажите причину переоткрытия (необязательно):'));
            if (note === null) return;
            try {
              await api('POST', `/api/tasks/${t.id}/reopen`, { status: 'progress', note: note.trim() });
              toast(tr('Задача переоткрыта'));
              await reloadWorkspace({ preserveDraft: true });
              refresh?.({ background: true }).catch(() => {});
            } catch (err) { toast(err.message, true); }
          } else if (act === 'attach-local') {
            let inp = shell.querySelector('#twFileInp');
            if (!inp) {
              inp = document.createElement('input');
              inp.type = 'file'; inp.multiple = true; inp.className = 'visually-hidden'; inp.id = 'twFileInp';
              inp.onchange = () => doUploadFiles(inp.files);
              shell.appendChild(inp);
            }
            inp.click();
          } else if (act === 'attach-platform') {
            const excl = (ws.attachments.items || []).filter(i => i.source === 'direct' || i.source === 'platform').map(i => Number(i.fileId));
            openPlatformFilePickerModal({
              excludeIds: excl,
              onPick: async chosen => {
                try {
                  await api('POST', `/api/tasks/${t.id}/attachments/platform`, { fileIds: chosen.map(f => f.id), notify: true });
                  toast(tr('Файл прикреплён'));
                  await reloadWorkspace({ preserveDraft: true });
                } catch (err) { toast(err.message, true); }
              },
            });
          }
        };
      });

      shell.querySelector('#btnDuplicateTask')?.addEventListener('click', () => {
        draftDirty = false; commentDirty = false;
        dlg.close();
        duplicateTask(ws.task);
      });

      // Bind draft textarea
      const draftEl = shell.querySelector('#twDraftNote');
      if (draftEl) {
        draftEl.oninput = () => {
          draftValue = draftEl.value;
          draftDirty = draftValue !== draftSavedBaseline;
          shell.querySelectorAll('[data-tw-act="save-draft"]').forEach(b => b.classList.toggle('is-dirty', draftDirty));
        };
      }

      // Bind checklist
      shell.querySelectorAll('[data-tw-cl-toggle]').forEach(cb => {
        cb.onchange = async () => {
          try {
            const res = await api('PUT', `/api/tasks/${t.id}/checklist/${cb.dataset.twClToggle}`, { done: cb.checked });
            ws.checklist = res.items || [];
            ws.task.checklistDone = res.checklistDone; ws.task.checklistTotal = res.checklistTotal;
            syncLocalTask(ws.task); render();
          } catch (err) { toast(err.message, true); cb.checked = !cb.checked; }
        };
      });
      shell.querySelectorAll('[data-tw-cl-del]').forEach(b => {
        b.onclick = async () => {
          try {
            const res = await api('DELETE', `/api/tasks/${t.id}/checklist/${b.dataset.twClDel}`);
            ws.checklist = res.items || [];
            ws.task.checklistDone = res.checklistDone; ws.task.checklistTotal = res.checklistTotal;
            syncLocalTask(ws.task); render();
          } catch (err) { toast(err.message, true); }
        };
      });
      const addCl = async () => {
        const inp = shell.querySelector('#twClNew');
        const txt = inp?.value.trim();
        if (!txt) return;
        try {
          const res = await api('POST', `/api/tasks/${t.id}/checklist`, { title: txt });
          ws.checklist = res.items || [];
          ws.task.checklistDone = res.checklistDone; ws.task.checklistTotal = res.checklistTotal;
          syncLocalTask(ws.task); render();
          shell.querySelector('#twClNew')?.focus();
        } catch (err) { toast(err.message, true); }
      };
      shell.querySelector('#twClAdd')?.addEventListener('click', addCl);
      shell.querySelector('#twClNew')?.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); addCl(); } });

      // Bind approval actions
      shell.querySelectorAll('[data-tw-appr]').forEach(btn => {
        btn.onclick = async () => {
          const action = btn.dataset.twAppr;
          let note = '';
          if (action === 'reject') {
            const r = prompt(tr('Укажите причину возврата на доработку:'));
            if (!r?.trim()) return;
            note = r.trim();
          }
          try {
            await api('POST', `/api/tasks/${t.id}/approval`, { action, ...(note ? { note } : {}), ...(action === 'director_approve' ? { markDone: true } : {}) });
            toast(tr('Статус согласования обновлён'));
            await reloadWorkspace({ preserveDraft: true });
            refresh?.({ background: true }).catch(() => {});
          } catch (err) { toast(err.message, true); }
        };
      });

      // Bind review actions
      shell.querySelectorAll('[data-tw-rev]').forEach(btn => {
        btn.onclick = () => doReview(btn.dataset.twRev, Number(btn.dataset.uid));
      });

      // Bind participant pickers
      shell.querySelectorAll('[data-tw-pick]').forEach(btn => {
        btn.onclick = () => openRolePicker(btn.dataset.twPick);
      });

      // Bind collapsible config form
      const advDetails = shell.querySelector('.tw-adv-details');
      if (advDetails) advDetails.ontoggle = () => { editPanelOpen = advDetails.open; };
      shell.querySelector('#twConfigForm')?.addEventListener('submit', async ev => {
        ev.preventDefault();
        const fd = new FormData(ev.currentTarget);
        try {
          await api('PUT', `/api/tasks/${t.id}`, {
            title: String(fd.get('title') || '').trim(),
            priority: String(fd.get('priority') || 'medium'),
            estimate: fd.get('estimate') === '' ? null : Number(fd.get('estimate')),
            due: String(fd.get('due') || '').trim() || null,
            workflowType: String(fd.get('workflowType') || 'task'),
            managerId: fd.get('managerId') ? Number(fd.get('managerId')) : null,
            directorId: fd.get('directorId') ? Number(fd.get('directorId')) : null,
            description: String(fd.get('description') || ''),
            instructions: String(fd.get('instructions') || ''),
          });
          toast(tr('Сохранено'));
          editPanelOpen = false;
          await reloadWorkspace({ preserveDraft: true });
          refresh?.({ background: true }).catch(() => {});
        } catch (err) { toast(err.message, true); }
      });

      const findAttByKey = k => (ws.attachments.items || []).find(x => attachmentKey(x) === k);
      shell.querySelectorAll('[data-tw-prev]').forEach(b => b.onclick = () => {
        const it = findAttByKey(b.dataset.twPrev);
        if (it) openTaskAttachmentPreview(it);
      });

      // Bind Files tab controls
      const fInp = shell.querySelector('#twFileInp');
      if (fInp) fInp.onchange = () => doUploadFiles(fInp.files);
      if (activeTab === 'files') {
        if (window.SmartTechIntegrations?.getIntegrationAvailability) {
          window.SmartTechIntegrations.getIntegrationAvailability().then(avail => {
            const nc = shell.querySelector('#twNcBtn');
            const gd = shell.querySelector('#twGdBtn');
            if (nc && avail.nextcloudConnected) {
              nc.hidden = false;
              nc.onclick = () => window.SmartTechIntegrations.attachFromNextcloud({
                targetType: 'task', taskId: t.id, projectId: t.projectId, returnView: getCurrentView(),
                onAttached: async att => {
                  if (att?.name) await sendDeferredNotification(`/api/tasks/${t.id}/attachments/notify`, { fileNames: [att.name], count: 1 }, '');
                  await reloadWorkspace({ preserveDraft: true });
                },
              });
            }
            if (gd && avail.googleConfigured) {
              gd.hidden = false;
              gd.onclick = () => window.SmartTechIntegrations.attachFromGoogleDrive({
                targetType: 'task', taskId: t.id, projectId: t.projectId, returnView: getCurrentView(),
                onAttached: async att => {
                  if (att?.name) await sendDeferredNotification(`/api/tasks/${t.id}/attachments/notify`, { fileNames: [att.name], count: 1 }, '');
                  await reloadWorkspace({ preserveDraft: true });
                },
              });
            }
          }).catch(() => {});
        }
        const qEl = shell.querySelector('#twAttQ');
        if (qEl) qEl.oninput = () => { attachFilter.q = qEl.value; const pos = qEl.selectionStart; render(); const nq = dlg.querySelector('#twAttQ'); if (nq) { nq.focus(); try { nq.setSelectionRange(pos, pos); } catch {} } };
        const cEl = shell.querySelector('#twAttCat');
        if (cEl) cEl.onchange = () => { attachFilter.category = cEl.value; render(); };
        const tEl = shell.querySelector('#twAttTag');
        if (tEl) tEl.onchange = () => { attachFilter.tag = tEl.value; render(); };
        const uEl = shell.querySelector('#twAttUploader');
        if (uEl) uEl.onchange = () => { attachFilter.uploaderId = uEl.value; render(); };

        shell.querySelectorAll('[data-tw-sub-sel]').forEach(cb => {
          cb.onchange = () => {
            const [kind, rawId] = cb.dataset.twSubSel.split(':');
            const num = Number(rawId);
            const set = kind === 'f' ? selectedSubmitFileIds : selectedSubmitLinkIds;
            if (cb.checked) set.add(num); else set.delete(num);
          };
        });

        shell.querySelectorAll('[data-tw-dl]').forEach(b => b.onclick = () => downloadSharedFile(Number(b.dataset.twDl)));
        shell.querySelectorAll('[data-tw-meta]').forEach(b => b.onclick = () => {
          const it = findAttByKey(b.dataset.twMeta);
          if (!it) return;
          openAttachmentMetaDialog({
            taskId: t.id, item: it, availableTags: ws.attachments.availableTags,
            api, toast, onSaved: updatedWs => { ws = updatedWs; render(); },
          });
        });
        shell.querySelectorAll('[data-tw-del]').forEach(b => b.onclick = async () => {
          const it = findAttByKey(b.dataset.twDel);
          if (!it || !confirm(tr('Открепить файл от задачи? Исходный файл не будет удалён.'))) return;
          try {
            if (it.source === 'direct') await api('DELETE', `/api/tasks/${t.id}/attachments/file/${it.fileId}`);
            else await api('DELETE', `/api/tasks/${t.id}/attachments/link/${it.linkId || it.id}`);
            toast(tr('Файл откреплён'));
            await reloadWorkspace({ preserveDraft: true });
          } catch (err) { toast(err.message, true); }
        });
      }

      // Bind Comments tab
      if (activeTab === 'comments') {
        const cText = shell.querySelector('#cText');
        const cSend = shell.querySelector('#cSend');
        const cVoiceCtrl = cText
          ? window.SmartTechVoiceInput?.attach?.({
              button: shell.querySelector('#cVoice'),
              textarea: cText,
              statusHost: shell.querySelector('#cVoiceHost'),
              toast,
              compact: false,
            })
          : null;
        if (cText) {
          cText.value = savedCommentText;
          cText.oninput = () => {
            savedCommentText = cText.value;
            commentDirty = Boolean(cText.value.trim() || pendingCommentDrive.length);
          };
          commentMentionCtrl = attachMentionAutocomplete({
            textarea: cText, chipsEl: shell.querySelector('#cMentionChips'),
            getCandidates: () => api('GET', `/api/mentions/candidates?taskId=${t.id}`).catch(() => []),
          });
        }
        const renderPendingGd = () => {
          const wrap = shell.querySelector('#cPendingDrive');
          if (!wrap || !window.SmartTechIntegrations) return;
          wrap.innerHTML = window.SmartTechIntegrations.renderGoogleAttachmentChips(pendingCommentDrive, { draft: true });
          wrap.querySelectorAll('[data-gd-chip-del]').forEach(btn => {
            btn.onclick = () => { pendingCommentDrive.splice(Number(btn.dataset.gdChipDel), 1); commentDirty = Boolean(cText?.value.trim() || pendingCommentDrive.length); renderPendingGd(); };
          });
        };
        renderPendingGd();
        commentDirty = Boolean(savedCommentText.trim() || pendingCommentDrive.length);
        shell.querySelector('#cGoogleDriveBtn')?.addEventListener('click', () => {
          window.SmartTechIntegrations?.pickGoogleDriveFile?.({
            returnView: getCurrentView(),
            onPicked: f => {
              const fid = f?.fileId || f?.id;
              if (fid && !pendingCommentDrive.some(x => (x.fileId || x.id) === fid)) {
                pendingCommentDrive.push({ fileId: fid, name: f.name, mimeType: f.mimeType, sizeBytes: f.sizeBytes, webUrl: f.webUrl || '', previewUrl: f.previewUrl || '' });
                commentDirty = true;
                renderPendingGd();
              }
            },
          });
        });
        if (cSend) {
          cSend.onclick = async () => {
            const raw = cText.value.trim();
            if (!raw && !pendingCommentDrive.length) return;
            cSend.disabled = true;
            try {
              const mIds = commentMentionCtrl?.getMentionIds?.() || [];
              const hasGd = pendingCommentDrive.length > 0;
              const created = await api('POST', `/api/tasks/${t.id}/comments`, {
                body: raw || `Google Drive: ${pendingCommentDrive.map(f => f.name).join(', ').slice(0, 400)}`,
                ...(mIds.length ? { mentionIds: mIds } : {}),
                ...(hasGd ? { deferNotify: true } : {}),
              });
              if (created?.id && hasGd) {
                for (const f of pendingCommentDrive) {
                  await api('POST', '/api/integrations/google/attachments', { fileId: f.fileId || f.id, targetType: 'comment', commentId: created.id });
                }
                await sendDeferredNotification(`/api/tasks/${t.id}/comments/${created.id}/notify`, {}, '');
              }
              cVoiceCtrl?.stop?.();
              cText.value = ''; savedCommentText = ''; commentMentionCtrl?.reset?.(); pendingCommentDrive = []; commentDirty = false;
              renderPendingGd();
              ws.commentCount = Number(ws.commentCount || 0) + 1;
              await loadComments(t.id);
            } catch (err) { toast(err.message, true); }
            finally { cSend.disabled = false; }
          };
        }
        if (!loadedCommentsOnce) {
          loadedCommentsOnce = true;
          loadComments(t.id);
        }
      }

      if (activeTab === 'history' && highlightSubmissionId) {
        setTimeout(() => {
          shell.querySelector(`[data-sub-id="${highlightSubmissionId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 40);
      }
    };

    try {
      // Explicit user-initiated open ONLY: auto-starts responsible employee's assignment once.
      // Creator/admin/observer opens NEVER mutate status on the backend.
      const openRes = await api('POST', `/api/tasks/${taskId}/open`, {});
      if (openRes?.transitioned && openRes.task) {
        syncLocalTask(openRes.task);
      }
      await reloadWorkspace({ preserveDraft: false });
      if (openRes?.transitioned) {
        toast(tr('Статус автоматически переведён в «В работе»'));
        refresh?.({ background: true }).catch(() => {});
      }
    } catch (err) {
      dlg.querySelector('.tw-ws-shell').innerHTML = `<div class="tw-ws-head"><h3>${esc(tr('Ошибка'))}</h3></div><div class="alert-banner alert-bad m-12">${esc(err.message)}</div>`;
      return;
    }
  }

  window.SmartTechTaskWorkspace = {
    open,
    openEmployeePicker,
    getDashboardCounts,
    matchesFilter,
    renderDashboardStrip,
    renderFilterBar,
    translateTag,
    translateWfStatus,
    translatePartStatus,
    wfBadge,
    partBadge,
    PREDEFINED_TAGS,
  };
})();
