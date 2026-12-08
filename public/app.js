'use strict';
/* Smart Tech — интерфейс управления проектами (работает через API сервера) */

const STATUS_P = {planning:'Планирование', active:'В работе', hold:'Приостановлен', done:'Завершён'};
const STATUS_T = {todo:'К выполнению', progress:'В работе', review:'На проверке', done:'Готово'};
const PRIO = {low:'Низкий', medium:'Средний', high:'Высокий', critical:'Критичный'};
const ACCESS = {admin:'Администратор', manager:'Менеджер', member:'Сотрудник'};
const PRIO_CLS = {low:'b-mute', medium:'', high:'b-warn', critical:'b-bad'};
const PSTAT_CLS = {planning:'b-mute', active:'', hold:'b-warn', done:'b-ok'};
const PRIO_ORDER = {critical:0, high:1, medium:2, low:3};

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`; };
const fmtDate = s => s ? new Date(s + 'T00:00').toLocaleDateString('ru-RU', {day:'2-digit', month:'short', year:'numeric'}) : '—';
const fmtDateTime = s => s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString('ru-RU', {day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit'}) : '';
const initials = n => String(n || '?').split(/\s+/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase();

/* ---------- API ---------- */
async function api(method, url, body) {
  const opt = {method, credentials:'same-origin', headers:{'X-Requested-With':'fetch'}};
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  const res = await fetch(url.replace(/^\/api\//, '/api/v1/'), opt);
  let data = null;
  try { data = await res.json(); } catch { /* пустой ответ */ }
  if (res.status === 401 && url !== '/api/login') { showLogin(); throw new Error('Сессия истекла, войдите снова'); }
  if (!res.ok) throw new Error(data?.error || `Ошибка ${res.status}`);
  return data;
}

let toastTimer;
function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.className = '', 3500);
}

/* ---------- Состояние ---------- */
let S = {me:null, users:[], projects:[], tasks:[]};
let view = location.hash.slice(1) || 'dashboard';
const boardFilter = {project:'', assignee:'', q:''};
const projFilter = {status:'', q:''};

const isAdmin = () => S.me?.access === 'admin';
const isMgr = () => S.me?.access === 'admin' || S.me?.access === 'manager';
const canEditTask = t => isMgr() || t.assigneeId === S.me.id || t.createdBy === S.me.id || (t.coassignees || []).includes(S.me.id);
const isParticipant = (t, uid) => t.assigneeId === uid || (t.coassignees || []).includes(uid);
const canDeleteTask = t => isMgr() || t.createdBy === S.me.id;

const user = id => S.users.find(x => x.id === id);
const project = id => S.projects.find(x => x.id === id);
const isOverdue = t => t.due && t.status !== 'done' && t.due < today();
function progress(pid) {
  const ts = S.tasks.filter(t => t.projectId === pid);
  return ts.length ? Math.round(ts.filter(t => t.status === 'done').length / ts.length * 100) : 0;
}

const who = id => { const u = user(id); return u ? `<span class="who"><span class="avatar">${esc(initials(u.name))}</span>${esc(u.name)}</span>` : '<span class="muted">—</span>'; };
// Набор аватарок (соисполнители, наблюдатели) с именами во всплывающей подсказке
const avatars = (ids = [], max = 4) => {
  if (!ids.length) return '<span class="muted">—</span>';
  const list = ids.map(user).filter(Boolean);
  return `<span class="stack" title="${esc(list.map(u => u.name).join(', '))}">${list.slice(0, max).map(u => `<span class="avatar">${esc(initials(u.name))}</span>`).join('')}${list.length > max ? `<span class="avatar more">+${list.length - max}</span>` : ''}</span>`;
};
const badge = (txt, cls = '') => `<span class="badge ${cls}">${esc(txt)}</span>`;
const progBar = v => `<div class="prog"><div class="bar"><i style="width:${Number(v)}%"></i></div><span>${Number(v)}%</span></div>`;
const dueCell = t => isOverdue(t) ? badge('⚠ ' + fmtDate(t.due), 'b-bad') : esc(fmtDate(t.due));
const deadlineCell = p => p.deadline && p.status !== 'done' && p.deadline < today() ? badge('⚠ ' + fmtDate(p.deadline), 'b-bad') : esc(fmtDate(p.deadline));

/* ---------- Вход / выход ---------- */
function showLogin() {
  S.me = null;
  $('#app').hidden = true; $('#login').hidden = false;
  if ($('#dlg').open) $('#dlg').close();
  $('#loginForm [name=email]').focus();
}
$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector('button');
  $('#loginError').textContent = ''; btn.disabled = true;
  try {
    await api('POST', '/api/login', {email: f.email.value, password: f.password.value});
    f.password.value = '';
    await refresh();
  } catch (err) { $('#loginError').textContent = err.message; }
  finally { btn.disabled = false; }
});

async function refresh() {
  S = await api('GET', '/api/state');
  $('#login').hidden = true; $('#app').hidden = false;
  $('#me').innerHTML = `${esc(S.me.name)}<small>${esc(ACCESS[S.me.access])}</small>`;
  $('#systemNav').hidden = !S.me.superAdmin;
  $('#backupBtn').hidden = !isAdmin();
  render();
}

/* ---------- Навигация ---------- */
function go(v) { view = v; if (location.hash.slice(1) !== v) location.hash = v; render(); }
window.addEventListener('hashchange', () => { const v = location.hash.slice(1); if (v && v !== view) { view = v; render(); } });

function render() {
  if (!S.me) return;
  const [base, arg] = view.split('/');
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('active', b.dataset.view === (base === 'project' ? 'projects' : base)));
  if (base === 'system' && S.me.superAdmin) return renderSystem();
  if (base === 'project') return renderProject(Number(arg));
  ({dashboard:renderDashboard, projects:renderProjects, board:renderBoard, mine:renderMine, team:renderTeam}[base] || renderDashboard)();
}
function setHeader(title, actions = '') { $('#title').textContent = title; $('#topActions').innerHTML = actions; }
async function renderSystem() {
  setHeader('Обновления системы');
  try {
    const info = await api('GET','/api/system');
    if (view !== 'system' || !S.me?.superAdmin) return;
    const pending = info.history.find(job => ['queued','running'].includes(job.state));
    const when = stamp => stamp ? esc(new Date(stamp.includes('T') ? stamp : stamp.replace(' ','T')+'Z').toLocaleString('ru-RU')) : '—';
    const button = (action,label,disabled) => `<button class="btn" data-act="system-action" data-action="${action}" ${disabled?'disabled':''}>${label}</button>`;
    const logsOpen = document.getElementById('systemLogs')?.open;
    $('#view').innerHTML = `<section class="panel"><h2>Версии</h2>
      <p>Установлена <b>${esc(info.current)}</b> · Последний выпуск <b>${esc(info.latest?.version || 'не проверен')}</b> · ${when(info.latest?.published)}</p>
      <p>${info.available ? 'Доступно обновление' : info.latest ? 'Новых версий нет' : 'Проверьте доступные обновления'}</p>
      <pre>${esc(info.latest?.notes || '')}</pre>
      <p>Проверенная копия базы: ${when(info.backup?.at)} ${info.backup?.status==='failed' ? '· Последняя попытка не удалась: '+when(info.backup.failedAt) : ''}</p>
      <p>Версия для отката: ${esc(info.previous || '—')}</p>
      ${button('check','Проверить обновления',pending)} ${button('install','Установить обновление',pending || !info.available)}
      ${button('backup','Создать копию',pending)} ${button('rollback','Откатить версию',pending || !info.previous)} ${button('logs','Посмотреть журнал',false)}
      ${pending ? `<p role="status"><progress max="100" value="${Number(pending.progress)}"></progress> ${esc(pending.step)}</p>` : ''}</section>
      <section class="panel"><h2>История</h2><table><tr><th>Дата UTC</th><th>Операция</th><th>Инициатор</th><th>Результат</th></tr>
      ${info.history.map(j=>`<tr><td>${esc(j.created)}</td><td>${esc(j.action)}</td><td>${esc(j.actor)}</td><td>${esc(j.state)} · ${esc(j.step)}</td></tr>`).join('')}</table></section>
      <details class="panel" id="systemLogs" ${logsOpen?'open':''}><summary>Журнал обновлений (UTC)</summary><pre>${info.logs.map(e=>esc(e.at+' #'+e.job+' '+e.message)).join('\n')}</pre></details>`;
  } catch (error) { if (view==='system') $('#view').textContent=error.message; }
}
setInterval(() => { if (view==='system' && S.me?.superAdmin && !document.hidden) renderSystem(); }, 5000);
const btnNewTask = `<button class="btn primary" data-act="new-task">+ Задача</button>`;

/* ---------- Обзор ---------- */
function renderDashboard() {
  setHeader('Обзор', btnNewTask);
  const open = S.tasks.filter(t => t.status !== 'done');
  const overdue = open.filter(isOverdue);
  const done = S.tasks.length - open.length;
  const rate = S.tasks.length ? Math.round(done / S.tasks.length * 100) : 0;
  const upcoming = open.filter(t => t.due).sort((a, b) => a.due.localeCompare(b.due)).slice(0, 8);
  const activeUsers = S.users.filter(u => u.active);

  $('#view').innerHTML = `
    <div class="cards">
      <div class="stat"><div class="v">${S.projects.length}</div><div class="l">Всего проектов</div></div>
      <div class="stat"><div class="v">${S.projects.filter(p => p.status === 'active').length}</div><div class="l">Активных проектов</div></div>
      <div class="stat"><div class="v">${open.length}</div><div class="l">Открытых задач</div></div>
      <div class="stat"><div class="v ${overdue.length ? 'bad' : ''}">${overdue.length}</div><div class="l">Просрочено</div></div>
      <div class="stat"><div class="v">${rate}%</div><div class="l">Задач выполнено</div></div>
    </div>
    <div class="panel"><h2>Проекты</h2>
      ${S.projects.length ? `<table><tr><th>Проект</th><th>Статус</th><th>Руководитель</th><th>Дедлайн</th><th style="width:180px">Прогресс</th></tr>
      ${S.projects.map(p => `<tr>
        <td><button class="link" data-act="open-project" data-id="${p.id}">${esc(p.name)}</button><div class="sub">${esc(p.client)}</div></td>
        <td>${badge(STATUS_P[p.status], PSTAT_CLS[p.status])}</td>
        <td>${who(p.ownerId)}</td><td>${deadlineCell(p)}</td><td>${progBar(progress(p.id))}</td></tr>`).join('')}</table>`
      : '<div class="empty">Проектов пока нет</div>'}
    </div>
    <div class="two">
      <div class="panel"><h2>Ближайшие сроки</h2>
        ${upcoming.length ? `<table>${upcoming.map(t => `<tr>
          <td><button class="link" data-act="edit-task" data-id="${t.id}">${esc(t.title)}</button><div class="sub">${esc(project(t.projectId)?.name)}</div></td>
          <td>${who(t.assigneeId)}</td><td>${dueCell(t)}</td></tr>`).join('')}</table>`
        : '<div class="empty">Нет открытых задач со сроками</div>'}
      </div>
      <div class="panel"><h2>Загрузка команды</h2>
        ${activeUsers.length ? `<table><tr><th>Сотрудник</th><th>Открыто</th><th>Просрочено</th><th>Часы (оценка)</th></tr>
        ${activeUsers.map(u => { const ts = open.filter(t => t.assigneeId === u.id);
          return `<tr><td>${who(u.id)}</td><td>${ts.length}</td><td>${ts.filter(isOverdue).length || '—'}</td><td>${ts.reduce((s, t) => s + (+t.estimate || 0), 0)} ч</td></tr>`; }).join('')}</table>`
        : '<div class="empty">Нет сотрудников</div>'}
      </div>
    </div>`;
}

/* ---------- Проекты ---------- */
function renderProjects() {
  setHeader('Проекты', isMgr() ? `<button class="btn primary" data-act="new-project">+ Проект</button>` : '');
  const q = projFilter.q.toLowerCase();
  const list = S.projects.filter(p => (!projFilter.status || p.status === projFilter.status) && (!q || `${p.name} ${p.client}`.toLowerCase().includes(q)));
  $('#view').innerHTML = `
    <div class="filters">
      <input id="pq" placeholder="Поиск по названию или клиенту" value="${esc(projFilter.q)}">
      <select id="ps"><option value="">Все статусы</option>${Object.entries(STATUS_P).map(([k, v]) => `<option value="${k}" ${projFilter.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
    </div>
    <div class="panel">${list.length ? `<table>
      <tr><th>Проект</th><th>Статус</th><th>Приоритет</th><th>Руководитель</th><th>Сроки</th><th>Бюджет</th><th>Задачи</th><th style="width:150px">Прогресс</th><th></th></tr>
      ${list.map(p => { const ts = S.tasks.filter(t => t.projectId === p.id); return `<tr>
        <td><button class="link" data-act="open-project" data-id="${p.id}">${esc(p.name)}</button><div class="sub">${esc(p.client)}</div></td>
        <td>${badge(STATUS_P[p.status], PSTAT_CLS[p.status])}</td>
        <td>${badge(PRIO[p.priority], PRIO_CLS[p.priority])}</td>
        <td>${who(p.ownerId)}</td>
        <td class="sub">${esc(fmtDate(p.start))} → ${deadlineCell(p)}</td>
        <td>${p.budget != null ? esc(Number(p.budget).toLocaleString('ru-RU')) + ' $' : '—'}</td>
        <td>${ts.filter(t => t.status === 'done').length}/${ts.length}</td>
        <td>${progBar(progress(p.id))}</td>
        <td class="row-actions"><button class="btn sm" data-act="edit-project" data-id="${p.id}">${isMgr() ? 'Изменить' : 'Открыть'}</button></td></tr>`; }).join('')}
    </table>` : '<div class="empty">Проекты не найдены</div>'}</div>`;
  bindSearch('#pq', v => projFilter.q = v, renderProjects);
  $('#ps').onchange = e => { projFilter.status = e.target.value; renderProjects(); };
}

/* ---------- Страница проекта ---------- */
function renderProject(id) {
  const p = project(id);
  if (!p) { go('projects'); return; }
  setHeader(p.name, `<div class="hdr-actions">
    ${isMgr() ? `<button class="btn" data-act="edit-project" data-id="${p.id}">Изменить проект</button>` : ''}
    <button class="btn" data-act="open-board" data-id="${p.id}">🗂 На доске</button>
    <button class="btn primary" data-act="new-task" data-project="${p.id}">+ Задача в проект</button></div>`);
  const ts = S.tasks.filter(t => t.projectId === p.id);
  const open = ts.filter(t => t.status !== 'done');
  const sortT = (a, b) => PRIO_ORDER[a.priority] - PRIO_ORDER[b.priority] || (a.due || '9').localeCompare(b.due || '9');
  const row = t => `<tr>
    <td><button class="link" data-act="edit-task" data-id="${t.id}">${esc(t.title)}</button></td>
    <td>${who(t.assigneeId)}</td><td>${avatars(t.coassignees)}</td><td>${avatars(t.watchers)}</td>
    <td>${badge(PRIO[t.priority], PRIO_CLS[t.priority])}</td><td>${dueCell(t)}</td>
    <td>${t.estimate ? esc(t.estimate) + ' ч' : '—'}</td></tr>`;
  $('#view').innerHTML = `
    <div class="panel proj-info">
      <div class="kv"><span>Статус</span>${badge(STATUS_P[p.status], PSTAT_CLS[p.status])}</div>
      <div class="kv"><span>Приоритет</span>${badge(PRIO[p.priority], PRIO_CLS[p.priority])}</div>
      <div class="kv"><span>Руководитель</span>${who(p.ownerId)}</div>
      <div class="kv"><span>Клиент</span>${esc(p.client || '—')}</div>
      <div class="kv"><span>Сроки</span>${esc(fmtDate(p.start))} → ${deadlineCell(p)}</div>
      <div class="kv"><span>Бюджет</span>${p.budget != null ? esc(Number(p.budget).toLocaleString('ru-RU')) + ' $' : '—'}</div>
      <div class="kv"><span>Задачи</span>${ts.length - open.length} из ${ts.length} выполнено${open.filter(isOverdue).length ? ` · ${badge(open.filter(isOverdue).length + ' просрочено', 'b-bad')}` : ''}</div>
      <div class="kv wide"><span>Прогресс</span>${progBar(progress(p.id))}</div>
      ${p.description ? `<div class="kv wide"><span>Описание</span><div class="desc">${esc(p.description)}</div></div>` : ''}
    </div>
    ${ts.length ? Object.entries(STATUS_T).map(([st, label]) => {
      const list = ts.filter(t => t.status === st).sort(sortT);
      return list.length ? `<div class="panel"><h2>${label} <span class="muted">${list.length}</span></h2><table>
        <tr><th>Задача</th><th>Исполнитель</th><th>Соисполнители</th><th>Наблюдатели</th><th>Приоритет</th><th>Срок</th><th>Оценка</th></tr>
        ${list.map(row).join('')}</table></div>` : '';
    }).join('') : `<div class="panel empty">В проекте пока нет задач.<br><br><button class="btn primary" data-act="new-task" data-project="${p.id}">+ Добавить первую задачу</button></div>`}`;
}

function bindSearch(sel, set, rerender) {
  $(sel).oninput = e => {
    set(e.target.value);
    const pos = e.target.selectionStart;
    rerender();
    const el = $(sel); el.focus(); el.setSelectionRange(pos, pos);
  };
}

/* ---------- Доска ---------- */
function taskCard(t) {
  const a = user(t.assigneeId);
  return `<div class="task" data-act="edit-task" data-id="${t.id}" ${canEditTask(t) ? 'draggable="true"' : ''}>
    <div class="p">${esc(project(t.projectId)?.name || '')}</div>
    <div class="t">${esc(t.title)}</div>
    <div class="m">${badge(PRIO[t.priority], PRIO_CLS[t.priority])}
      ${t.due ? (isOverdue(t) ? badge('⚠ ' + fmtDate(t.due), 'b-bad') : `<span>📅 ${esc(fmtDate(t.due))}</span>`) : ''}
      ${t.estimate ? `<span>⏱ ${esc(t.estimate)} ч</span>` : ''}
      ${t.watchers?.length ? `<span title="Наблюдатели: ${esc(t.watchers.map(id => user(id)?.name).filter(Boolean).join(', '))}">👁 ${t.watchers.length}</span>` : ''}
      <span class="stack people" title="${esc(['Исполнитель: ' + (a?.name || 'не назначен'), ...(t.coassignees?.length ? ['Соисполнители: ' + t.coassignees.map(id => user(id)?.name).filter(Boolean).join(', ')] : [])].join('\n'))}">
        <span class="avatar">${esc(a ? initials(a.name) : '?')}</span>${t.coassignees?.length ? `<span class="avatar more">+${t.coassignees.length}</span>` : ''}</span></div>
  </div>`;
}

function renderBoard() {
  setHeader('Доска задач', btnNewTask);
  const q = boardFilter.q.toLowerCase();
  const list = S.tasks.filter(t => (!boardFilter.project || String(t.projectId) === boardFilter.project)
    && (!boardFilter.assignee || isParticipant(t, Number(boardFilter.assignee)))
    && (!q || `${t.title} ${t.description}`.toLowerCase().includes(q)));
  $('#view').innerHTML = `
    <div class="filters">
      <select id="bp"><option value="">Все проекты</option>${S.projects.map(p => `<option value="${p.id}" ${boardFilter.project === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
      <select id="ba"><option value="">Все участники</option>${S.users.map(u => `<option value="${u.id}" ${boardFilter.assignee === String(u.id) ? 'selected' : ''}>${esc(u.name)}${u.active ? '' : ' (отключён)'}</option>`).join('')}</select>
      <input id="bq" placeholder="Поиск задач" value="${esc(boardFilter.q)}">
    </div>
    <div class="board">${Object.entries(STATUS_T).map(([st, label]) => {
      const col = list.filter(t => t.status === st).sort((a, b) => PRIO_ORDER[a.priority] - PRIO_ORDER[b.priority] || (a.due || '9').localeCompare(b.due || '9'));
      return `<div class="col" data-status="${st}"><h3>${label}<span>${col.length}</span></h3>
        ${col.map(taskCard).join('') || '<div class="empty small">Перетащите задачу сюда</div>'}</div>`;
    }).join('')}</div>`;
  $('#bp').onchange = e => { boardFilter.project = e.target.value; renderBoard(); };
  $('#ba').onchange = e => { boardFilter.assignee = e.target.value; renderBoard(); };
  bindSearch('#bq', v => boardFilter.q = v, renderBoard);

  document.querySelectorAll('.task[draggable]').forEach(el => {
    el.ondragstart = e => e.dataTransfer.setData('text/plain', el.dataset.id);
  });
  document.querySelectorAll('.col').forEach(col => {
    col.ondragover = e => { e.preventDefault(); col.classList.add('over'); };
    col.ondragleave = () => col.classList.remove('over');
    col.ondrop = async e => {
      e.preventDefault(); col.classList.remove('over');
      const t = S.tasks.find(x => x.id === Number(e.dataTransfer.getData('text/plain')));
      if (!t || t.status === col.dataset.status) return;
      const prev = t.status;
      t.status = col.dataset.status; renderBoard();           // сразу показываем, потом сохраняем
      try { await api('PUT', `/api/tasks/${t.id}`, {status: t.status}); }
      catch (err) { t.status = prev; renderBoard(); toast(err.message, true); }
    };
  });
}

/* ---------- Мои задачи ---------- */
const MY_ROLES = {assignee:'Исполнитель', coassignee:'Соисполнитель', watcher:'Наблюдатель', creator:'Автор'};
const mineFilter = {role:''};
function myRoles(t) {
  const me = S.me.id, r = [];
  if (t.assigneeId === me) r.push('assignee');
  if ((t.coassignees || []).includes(me)) r.push('coassignee');
  if ((t.watchers || []).includes(me)) r.push('watcher');
  if (t.createdBy === me) r.push('creator');
  return r;
}
function renderMine() {
  setHeader('Мои задачи', btnNewTask);
  const all = S.tasks.map(t => ({t, roles: myRoles(t)})).filter(x => x.roles.length);
  const count = role => all.filter(x => x.roles.includes(role)).length;
  const mine = all.filter(x => mineFilter.role ? x.roles.includes(mineFilter.role) : x.roles.some(r => r !== 'creator'))
    .sort((a, b) => (a.t.status === 'done') - (b.t.status === 'done') || (a.t.due || '9').localeCompare(b.t.due || '9'));
  $('#view').innerHTML = `
    <div class="filters tabs">
      <button class="btn ${mineFilter.role === '' ? 'primary' : ''}" data-act="mine-role" data-role="">Участвую</button>
      ${Object.entries(MY_ROLES).map(([k, v]) => `<button class="btn ${mineFilter.role === k ? 'primary' : ''}" data-act="mine-role" data-role="${k}">${v} · ${count(k)}</button>`).join('')}
    </div>
    <div class="panel">${mine.length ? `<table>
    <tr><th>Задача</th><th>Моя роль</th><th>Статус</th><th>Исполнитель</th><th>Приоритет</th><th>Срок</th></tr>
    ${mine.map(({t, roles}) => `<tr>
      <td><button class="link" data-act="edit-task" data-id="${t.id}">${esc(t.title)}</button><div class="sub">${esc(project(t.projectId)?.name)}</div></td>
      <td>${roles.map(r => badge(MY_ROLES[r], r === 'watcher' || r === 'creator' ? 'b-mute' : '')).join(' ')}</td>
      <td><select data-status-of="${t.id}" style="width:auto" ${canEditTask(t) ? '' : 'disabled title="Наблюдатель не может менять статус"'}>${Object.entries(STATUS_T).map(([k, v]) => `<option value="${k}" ${t.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select></td>
      <td>${who(t.assigneeId)}</td>
      <td>${badge(PRIO[t.priority], PRIO_CLS[t.priority])}</td><td>${dueCell(t)}</td></tr>`).join('')}
  </table>` : '<div class="empty">Задач нет</div>'}</div>`;
  document.querySelectorAll('[data-status-of]').forEach(sel => sel.onchange = async () => {
    try { await api('PUT', `/api/tasks/${sel.dataset.statusOf}`, {status: sel.value}); await refresh(); toast('Статус обновлён'); }
    catch (err) { toast(err.message, true); await refresh(); }
  });
}

/* ---------- Команда ---------- */
function renderTeam() {
  setHeader('Команда', isAdmin() ? `<button class="btn primary" data-act="new-user">+ Сотрудник</button>` : '');
  $('#view').innerHTML = `<div class="panel"><table>
    <tr><th>Сотрудник</th><th>Должность</th><th>Email</th><th>Права</th><th>Ведёт проектов</th><th>Открыто</th><th>Выполнено</th><th></th></tr>
    ${S.users.map(u => { const ts = S.tasks.filter(t => t.assigneeId === u.id); return `<tr class="${u.active ? '' : 'inactive'}">
      <td>${who(u.id)}${u.active ? '' : ' <span class="sub">(отключён)</span>'}</td><td>${esc(u.title)}</td>
      <td><a class="link" href="mailto:${esc(u.email)}">${esc(u.email)}</a></td>
      <td>${badge(ACCESS[u.access], u.access === 'admin' ? 'b-warn' : u.access === 'manager' ? '' : 'b-mute')}</td>
      <td>${S.projects.filter(p => p.ownerId === u.id).length}</td>
      <td><button class="link" data-act="user-tasks" data-id="${u.id}">${ts.filter(t => t.status !== 'done').length}</button></td>
      <td>${ts.filter(t => t.status === 'done').length}</td>
      <td class="row-actions">${isAdmin() ? `<button class="btn sm" data-act="edit-user" data-id="${u.id}">Изменить</button>` : ''}</td></tr>`; }).join('')}
  </table></div>`;
}

/* ---------- Формы ---------- */
const opts = obj => Object.entries(obj).map(([value, label]) => ({value, label}));
function userOpts(currentId) {
  return [{value:'', label:'— не назначено —'},
    ...S.users.filter(u => u.active || u.id === currentId).map(u => ({value:u.id, label:u.name + (u.active ? '' : ' (отключён)')}))];
}

function openForm({title, fields, values = {}, readOnly = false, onSave, onDelete, extra = '', afterOpen}) {
  const f = $('#dlgForm');
  f.innerHTML = `<h2>${esc(title)}</h2><div class="fgrid">${fields.map(fl => {
    const v = values[fl.name] ?? fl.default ?? '';
    const dis = readOnly ? 'disabled' : '';
    let input;
    if (fl.type === 'multi') {
      // Выбор нескольких сотрудников галочками
      const sel = (Array.isArray(v) ? v : []).map(String);
      return `<div class="field ${fl.full ? 'full' : ''}"><div class="field-label">${esc(fl.label)} <span class="cnt" data-cnt="${fl.name}">${sel.length || ''}</span></div>
        <div class="multi">${fl.options.map(o => `<label class="chk"><input type="checkbox" name="${fl.name}" value="${esc(o.value)}" ${sel.includes(String(o.value)) ? 'checked' : ''} ${dis}><span>${esc(o.label)}</span></label>`).join('') || '<span class="muted">Нет сотрудников</span>'}</div></div>`;
    }
    if (fl.type === 'select') input = `<select name="${fl.name}" ${dis}>${fl.options.map(o => `<option value="${esc(o.value)}" ${String(o.value) === String(v) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
    else if (fl.type === 'textarea') input = `<textarea name="${fl.name}" ${dis}>${esc(v)}</textarea>`;
    else input = `<input type="${fl.type || 'text'}" name="${fl.name}" value="${esc(v)}" ${dis} ${fl.type === 'number' ? 'min="0" step="any"' : ''} ${fl.autocomplete ? `autocomplete="${fl.autocomplete}"` : ''}>`;
    return `<label class="${fl.full ? 'full' : ''}">${esc(fl.label)}${fl.required ? ' *' : ''}${input}</label>${fl.hint ? `<div class="hint full">${esc(fl.hint)}</div>` : ''}`;
  }).join('')}</div>
  <div class="form-error" id="fErr"></div>
  <div class="actions">${onDelete && !readOnly ? '<button type="button" class="btn danger left" id="fDel">Удалить</button>' : ''}
    <button type="button" class="btn" id="fCancel">${readOnly ? 'Закрыть' : 'Отмена'}</button>
    ${readOnly ? '' : '<button type="submit" class="btn primary" id="fSave">Сохранить</button>'}</div>${extra}`;
  const dlg = $('#dlg');
  const fail = err => { $('#fErr').textContent = err.message; };
  $('#fCancel').onclick = () => dlg.close();
  if (onDelete && !readOnly) $('#fDel').onclick = async () => {
    if (!confirm('Удалить без возможности восстановления?')) return;
    try { if (await onDelete() === false) return; dlg.close(); await refresh(); toast('Удалено'); } catch (err) { fail(err); }
  };
  f.onsubmit = async e => {
    e.preventDefault();
    if (readOnly) return;
    const fd = new FormData(f);
    const data = Object.fromEntries(fd.entries());
    for (const fl of fields) if (fl.type === 'multi') data[fl.name] = fd.getAll(fl.name).map(Number);
    const missing = fields.find(fl => fl.required && !String(data[fl.name] ?? '').trim());
    if (missing) return fail(new Error(`Заполните поле «${missing.label}»`));
    const btn = $('#fSave'); btn.disabled = true;
    try { await onSave(data); dlg.close(); await refresh(); toast('Сохранено'); }
    catch (err) { fail(err); }
    finally { btn.disabled = false; }
  };
  f.onchange = e => {
    if (e.target.type !== 'checkbox') return;
    const n = f.querySelectorAll(`input[name="${e.target.name}"]:checked`).length;
    const c = f.querySelector(`[data-cnt="${e.target.name}"]`); if (c) c.textContent = n || '';
  };
  dlg.showModal();
  if (!readOnly) f.querySelector('input,select,textarea')?.focus();
  afterOpen?.();
}

function editProject(id) {
  const p = id ? project(id) : null;
  openForm({
    title: p ? (isMgr() ? 'Редактировать проект' : 'Проект') : 'Новый проект',
    readOnly: !isMgr(),
    values: p || {start: today()},
    fields: [
      {name:'name', label:'Название', required:true, full:true},
      {name:'client', label:'Клиент'},
      {name:'ownerId', label:'Руководитель', type:'select', options:userOpts(p?.ownerId)},
      {name:'status', label:'Статус', type:'select', options:opts(STATUS_P), default:'planning'},
      {name:'priority', label:'Приоритет', type:'select', options:opts(PRIO), default:'medium'},
      {name:'start', label:'Начало', type:'date'},
      {name:'deadline', label:'Дедлайн', type:'date'},
      {name:'budget', label:'Бюджет, $', type:'number'},
      {name:'description', label:'Описание', type:'textarea', full:true},
    ],
    onSave: d => p ? api('PUT', `/api/projects/${p.id}`, d) : api('POST', '/api/projects', d),
    onDelete: p && (async () => {
      const n = S.tasks.filter(t => t.projectId === p.id).length;
      if (n && !confirm(`Вместе с проектом будут удалены задачи (${n}). Продолжить?`)) return false;
      await api('DELETE', `/api/projects/${p.id}`);
      if (boardFilter.project === String(p.id)) boardFilter.project = '';
    }),
  });
}

// Сотрудники для списков соисполнителей / наблюдателей: активные + уже выбранные отключённые
const peopleOpts = (selected = []) => S.users.filter(u => u.active || selected.includes(u.id))
  .map(u => ({value:u.id, label:u.name + (u.active ? '' : ' (отключён)')}));

function editTask(id, preset = {}) {
  if (!S.projects.length) { toast(isMgr() ? 'Сначала создайте проект' : 'Пока нет проектов', true); if (isMgr()) go('projects'); return; }
  const t = id ? S.tasks.find(x => x.id === id) : null;
  if (id && !t) return;
  const author = t && user(t.createdBy);
  const curProject = view.startsWith('project/') ? view.split('/')[1] : '';
  openForm({
    title: t ? (canEditTask(t) ? 'Задача' : 'Задача (только просмотр)') : 'Новая задача',
    readOnly: t ? !canEditTask(t) : false,
    values: t || {projectId: preset.projectId || curProject || boardFilter.project || S.projects[0].id,
      assigneeId: boardFilter.assignee || S.me.id, coassignees: [], watchers: []},
    fields: [
      {name:'title', label:'Название', required:true, full:true},
      {name:'projectId', label:'Проект', type:'select', options:S.projects.map(p => ({value:p.id, label:p.name}))},
      {name:'assigneeId', label:'Исполнитель (ответственный)', type:'select', options:userOpts(t?.assigneeId)},
      {name:'status', label:'Статус', type:'select', options:opts(STATUS_T), default:'todo'},
      {name:'priority', label:'Приоритет', type:'select', options:opts(PRIO), default:'medium'},
      {name:'due', label:'Срок', type:'date'},
      {name:'estimate', label:'Оценка, ч', type:'number'},
      {name:'coassignees', label:'Соисполнители — помогают и могут менять задачу', type:'multi', options:peopleOpts(t?.coassignees)},
      {name:'watchers', label:'Наблюдатели — видят ход работы и комментируют', type:'multi', options:peopleOpts(t?.watchers)},
      {name:'description', label:'Описание', type:'textarea', full:true},
    ],
    onSave: d => t ? api('PUT', `/api/tasks/${t.id}`, d) : api('POST', '/api/tasks', d),
    onDelete: t && canDeleteTask(t) && (() => api('DELETE', `/api/tasks/${t.id}`)),
    extra: t ? `<div class="comments">
      <div class="sub" style="margin-bottom:8px">Создал(а): ${esc(author?.name || '—')} · ${esc(fmtDateTime(t.createdAt))}</div>
      <h3>Комментарии</h3><div id="cList" class="sub">Загрузка…</div>
      <div class="c-new"><textarea id="cText" placeholder="Написать комментарий…" maxlength="5000"></textarea>
      <button type="button" class="btn" id="cSend">Отправить</button></div></div>` : '',
    afterOpen: t ? () => {
      loadComments(t.id);
      $('#cSend').onclick = async () => {
        const text = $('#cText').value.trim();
        if (!text) return;
        try { await api('POST', `/api/tasks/${t.id}/comments`, {body: text}); $('#cText').value = ''; loadComments(t.id); }
        catch (err) { toast(err.message, true); }
      };
    } : null,
  });
}

async function loadComments(taskId) {
  const box = $('#cList');
  try {
    const list = await api('GET', `/api/tasks/${taskId}/comments`);
    box.className = '';
    box.innerHTML = list.length ? list.map(c => `<div class="comment">
      <div class="h"><b>${esc(c.userName)}</b><span>${esc(fmtDateTime(c.createdAt))}</span>
      ${c.userId === S.me.id || isAdmin() ? `<button type="button" class="link" data-act="del-comment" data-id="${c.id}" data-task="${taskId}">удалить</button>` : ''}</div>
      <div class="b">${esc(c.body)}</div></div>`).join('') : '<div class="sub" style="margin-bottom:8px">Комментариев пока нет</div>';
  } catch (err) { box.textContent = err.message; }
}

function editUser(id) {
  const u = id ? user(id) : null;
  openForm({
    title: u ? 'Редактировать сотрудника' : 'Новый сотрудник',
    values: u ? {...u, active: u.active ? '1' : '0'} : {access:'member', active:'1'},
    fields: [
      {name:'name', label:'Имя и фамилия', required:true, full:true},
      {name:'title', label:'Должность'},
      {name:'email', label:'Email (логин)', type:'email', required:true, autocomplete:'off'},
      {name:'access', label:'Права', type:'select', options:opts(ACCESS)},
      ...(u ? [{name:'active', label:'Доступ', type:'select', options:[{value:'1', label:'Активен'}, {value:'0', label:'Отключён'}]}] : []),
      {name:'password', label: u ? 'Новый пароль' : 'Пароль', type:'password', required:!u, full:true, autocomplete:'new-password',
        hint: u ? 'Оставьте пустым, чтобы не менять. Минимум 8 символов.' : 'Минимум 8 символов. Передайте его сотруднику, он сможет сменить пароль сам.'},
    ],
    onSave: d => {
      if (u && !d.password) delete d.password;
      return u ? api('PUT', `/api/users/${u.id}`, d) : api('POST', '/api/users', d);
    },
  });
}

function changePassword() {
  openForm({
    title: 'Смена пароля',
    fields: [
      {name:'current', label:'Текущий пароль', type:'password', required:true, full:true, autocomplete:'current-password'},
      {name:'next', label:'Новый пароль', type:'password', required:true, full:true, autocomplete:'new-password', hint:'Минимум 8 символов'},
      {name:'repeat', label:'Повторите новый пароль', type:'password', required:true, full:true, autocomplete:'new-password'},
    ],
    onSave: d => {
      if (d.next !== d.repeat) throw new Error('Новые пароли не совпадают');
      return api('PUT', '/api/me/password', {current: d.current, next: d.next});
    },
  });
}

/* ---------- Обработка кликов ---------- */
document.addEventListener('click', async e => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const id = el.dataset.id ? Number(el.dataset.id) : undefined;
  switch (el.dataset.act) {
    case 'system-action': {
      const action = el.dataset.action;
      if (action === 'logs') { document.getElementById('systemLogs').open = true; document.getElementById('systemLogs').scrollIntoView(); break; }
      if (['install','rollback'].includes(action) && !confirm(el.textContent + '?')) break;
      el.disabled = true;
      try { await api('POST', '/api/system/' + action, {}); await renderSystem(); }
      catch (err) { toast(err.message,true); el.disabled = false; }
      break;
    }
    case 'nav': go(el.dataset.view); break;
    case 'new-task': editTask(undefined, {projectId: el.dataset.project}); break;
    case 'open-project': go('project/' + id); break;
    case 'mine-role': mineFilter.role = el.dataset.role; renderMine(); break;
    case 'edit-task': editTask(id); break;
    case 'new-project': editProject(); break;
    case 'edit-project': editProject(id); break;
    case 'open-board': boardFilter.project = String(id); boardFilter.assignee = ''; go('board'); break;
    case 'user-tasks': boardFilter.assignee = String(id); boardFilter.project = ''; go('board'); break;
    case 'new-user': editUser(); break;
    case 'edit-user': editUser(id); break;
    case 'password': changePassword(); break;
    case 'del-comment':
      if (!confirm('Удалить комментарий?')) return;
      try { await api('DELETE', `/api/comments/${id}`); loadComments(Number(el.dataset.task)); } catch (err) { toast(err.message, true); }
      break;
    case 'logout':
      try { await api('POST', '/api/logout'); } catch { /* всё равно выходим */ }
      showLogin(); break;
  }
});

/* Подтягиваем изменения коллег каждые 30 секунд, если пользователь сейчас ничего не редактирует */
setInterval(() => {
  const busy = $('#dlg').open || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
  if (S.me && !busy && document.visibilityState === 'visible') refresh().catch(() => {});
}, 30000);

refresh().catch(() => showLogin());
