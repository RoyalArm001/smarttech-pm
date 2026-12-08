// Smart Tech — сервер управления проектами
// Требуется Node.js 22.13+ (используются встроенные модули, npm install не нужен).
import { migrate, snapshot } from './lib/schema.mjs';
import { openOperations, enqueue, statusOf, compare, stable, version, mobilePolicy } from './lib/operations.mjs';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [NODE_MAJOR, NODE_MINOR] = process.versions.node.split('.').map(Number);
if (NODE_MAJOR < 22 || (NODE_MAJOR === 22 && NODE_MINOR < 13)) {
  console.error(`Нужен Node.js 22.13 или новее, установлен ${process.versions.node}`);
  process.exit(1);
}

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const production = process.env.NODE_ENV === 'production';
const PUBLIC = path.join(ROOT, ...(production ? ['dist','public'] : ['public']));
const origin = production ? new URL(process.env.APP_URL) : null;
if (origin && (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash)) throw new Error('APP_URL must be a dedicated HTTPS origin');
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.DB_PATH || path.join(ROOT, 'data', 'smarttech.db');
if (production && (!path.isAbsolute(DB_PATH) || !process.env.SHARED_DIR || !path.isAbsolute(process.env.SHARED_DIR) || [DB_PATH, process.env.SHARED_DIR].some(p => p === ROOT || p.startsWith(ROOT + path.sep)))) throw new Error('Production needs external DB_PATH and SHARED_DIR');
const ops = openOperations(process.env.SHARED_DIR || path.dirname(DB_PATH));
const superId = Number(process.env.SUPER_ADMIN_ID);
const SECURE_COOKIE = production || process.env.COOKIE_SECURE === '1';   // включить при работе через HTTPS
const TRUST_PROXY = process.env.TRUST_PROXY === '1';       // включить, если сервер стоит за nginx/IIS
const SESSION_DAYS = 30;

const PSTATUS = ['planning', 'active', 'hold', 'done'];
const TSTATUS = ['todo', 'progress', 'review', 'done'];
const PRIO = ['low', 'medium', 'high', 'critical'];
const ACCESS = ['admin', 'manager', 'member'];

/* ================= База данных ================= */
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
if (production && !fs.existsSync(DB_PATH)) throw new Error('Shared database missing; run deploy or restore backup');
migrate(DB_PATH);
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON');

const stmtCache = new Map();
const st = sql => { let s = stmtCache.get(sql); if (!s) { s = db.prepare(sql); stmtCache.set(sql, s); } return s; };
const clean = p => p.map(v => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));
const all = (sql, ...p) => st(sql).all(...clean(p));
const get = (sql, ...p) => st(sql).get(...clean(p));
const run = (sql, ...p) => st(sql).run(...clean(p));
function tx(fn) { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }

const USER_COLS = 'id, name, title, email, access, active';
const PROJECT_COLS = `id, name, client, description, status, priority, start_date AS start, deadline,
  owner_id AS ownerId, budget, created_at AS createdAt, updated_at AS updatedAt`;
const TASK_COLS = `id, project_id AS projectId, title, description, status, priority, assignee_id AS assigneeId,
  due_date AS due, estimate, created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt`;

/* ================= Пароли и сессии ================= */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [, salt, key] = String(stored).split('$');
  if (!salt || !key) return false;
  const k = crypto.scryptSync(String(pw), Buffer.from(salt, 'hex'), 64);
  const expected = Buffer.from(key, 'hex');
  return k.length === expected.length && crypto.timingSafeEqual(k, expected);
}
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex')); // выравнивает время ответа для несуществующих email
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* пропускаем битую cookie */ } }
  }
  return out;
}
const cookie = (value, maxAge) => `sid=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${SECURE_COOKIE ? '; Secure' : ''}`;

function sessionToken(req) { return /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '')?.[1] || parseCookies(req.headers.cookie).sid || null; }
function currentUser(req) {
  const tok = sessionToken(req);
  if (!tok) return null;
  const row = get(`SELECT u.id, u.name, u.title, u.email, u.access, u.active, s.expires_at AS exp
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`, sha256(tok));
  if (!row || row.exp < Date.now() || !row.active) return null;
  return { id: row.id, name: row.name, title: row.title, email: row.email, access: row.access, superAdmin: row.access === 'admin' && row.id === superId };
}
function createSession(res, userId) {
  const tok = crypto.randomBytes(32).toString('base64url');
  run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', sha256(tok), userId, Date.now() + SESSION_DAYS * 864e5);
  if (res) res.setHeader('Set-Cookie', cookie(tok, SESSION_DAYS * 86400));
  return tok;
}
setInterval(() => run('DELETE FROM sessions WHERE expires_at < ?', Date.now()), 3600e3).unref();

/* Ограничение попыток входа: 10 неудач за 15 минут с одного адреса */
const loginAttempts = new Map();
const WINDOW = 15 * 60e3;
function checkLoginLimit(ip) {
  const a = loginAttempts.get(ip);
  if (a && a.count >= 10 && Date.now() - a.first < WINDOW) throw new HttpError(429, 'Слишком много попыток входа. Попробуйте через 15 минут.');
}
function loginFailed(ip) {
  const now = Date.now();
  let a = loginAttempts.get(ip);
  if (!a || now - a.first > WINDOW) a = { count: 0, first: now };
  a.count++; loginAttempts.set(ip, a);
}

/* ================= Проверка входных данных ================= */
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

function str(v, field, { required = false, max = 200 } = {}) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string' && typeof v !== 'number') throw new HttpError(400, `Поле «${field}» заполнено неверно`);
  v = String(v).trim();
  if (required && !v) throw new HttpError(400, `Поле «${field}» обязательно`);
  if (v.length > max) throw new HttpError(400, `Поле «${field}» длиннее ${max} символов`);
  return v;
}
function oneOf(v, list, def, field) {
  if (v === undefined || v === null || v === '') return def;
  if (!list.includes(v)) throw new HttpError(400, `Недопустимое значение поля «${field}»`);
  return v;
}
function date(v, field) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(v))) throw new HttpError(400, `Поле «${field}»: неверная дата`);
  return v;
}
function num(v, field) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1e12) throw new HttpError(400, `Поле «${field}»: нужно неотрицательное число`);
  return n;
}
function ref(v, table, field, required = false) {
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpError(400, `Поле «${field}» обязательно`);
    return null;
  }
  const id = Number(v);
  if (!Number.isInteger(id) || !get(`SELECT id FROM ${table} WHERE id = ?`, id)) throw new HttpError(400, `Поле «${field}»: запись не найдена`);
  return id;
}
function email(v) {
  const e = str(v, 'Email', { required: true, max: 200 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new HttpError(400, 'Неверный формат email');
  return e;
}
function password(v, field = 'Пароль') {
  if (typeof v !== 'string' || v.length < 8) throw new HttpError(400, `${field}: минимум 8 символов`);
  if (v.length > 200) throw new HttpError(400, `${field}: слишком длинный`);
  return v;
}

/* ================= Маршруты API ================= */
const routes = [];
const RAW = Symbol('raw');
function route(method, pattern, opts, handler) {
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>\\d+)') + '$'), ...opts, handler });
}
const isManager = u => u.access === 'admin' || u.access === 'manager';
// Редактировать задачу могут менеджеры, автор, исполнитель и соисполнители. Наблюдатели только смотрят и комментируют.
const canEditTask = (u, t) => isManager(u) || t.assigneeId === u.id || t.createdBy === u.id || (t.coassignees || []).includes(u.id);
const canDeleteTask = (u, t) => isManager(u) || t.createdBy === u.id;

// --- Вход и профиль ---
function login({ res, body, ip }, mobile = false) {
  checkLoginLimit(ip);
  const e = String(body.email || '').trim().toLowerCase();
  const pw = typeof body.password === 'string' ? body.password : '';
  const u = get('SELECT id, password_hash, active FROM users WHERE email = ?', e);
  const ok = u ? verifyPassword(pw, u.password_hash) : (verifyPassword(pw, DUMMY_HASH), false);
  if (!ok || !u.active) { loginFailed(ip); throw new HttpError(401, 'Неверный email или пароль'); }
  loginAttempts.delete(ip);
  const token = createSession(mobile ? null : res, u.id);
  return mobile ? {token} : {ok:true};
}
route('POST', '/api/login', {public:true}, ctx => login(ctx));
route('POST', '/api/mobile/login', {public:true}, ctx => login(ctx, true));

route('GET', '/api/health', {public:true}, () => ({
  ok: get('SELECT 1 AS healthy').healthy === 1, version, instance: process.env.RELEASE_INSTANCE || 'development'
}));
route('GET', '/api/mobile/version', {public:true}, ({url}) => {
  const platform = url.searchParams.get('platform'), installed = url.searchParams.get('version');
  if (!['android','ios'].includes(platform) || !stable.test(installed || '')) throw new HttpError(400,'Invalid platform or version');
  const policy = mobilePolicy(platform);
  return {...policy, updateAvailable:compare(policy.latest, installed) > 0, required:compare(policy.minimum, installed) > 0};
});
route('GET', '/api/system', {superOnly:true}, () => statusOf(ops));
for (const action of ['check','install','backup','rollback']) {
  route('POST', '/api/system/' + action, {superOnly:true}, ({user, body}) => {
    if (Object.keys(body).length) throw new HttpError(400,'This action takes no arguments');
    if (!process.env.APP_ROOT) throw new HttpError(503,'Deployment worker is not configured');
    try { return {id:enqueue(ops,action,String(user.id))}; }
    catch (e) { if (e.code === 'BUSY') throw new HttpError(409,e.message); throw e; }
  });
}

route('POST', '/api/logout', { public: true }, ({ req, res }) => {
  const tok = sessionToken(req);
  if (tok) run('DELETE FROM sessions WHERE token_hash = ?', sha256(tok));
  res.setHeader('Set-Cookie', cookie('', 0));
  return { ok: true };
});

route('PUT', '/api/me/password', {}, ({ req, user, body }) => {
  const row = get('SELECT password_hash FROM users WHERE id = ?', user.id);
  if (!verifyPassword(String(body.current || ''), row.password_hash)) throw new HttpError(400, 'Текущий пароль указан неверно');
  run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(password(body.next, 'Новый пароль')), user.id);
  run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', user.id, sha256(sessionToken(req)));
  return { ok: true };
});

// --- Все данные для интерфейса одним запросом ---
route('GET', '/api/state', {}, ({ user }) => ({
  me: user,
  users: all(`SELECT ${USER_COLS} FROM users ORDER BY active DESC, name`),
  projects: all(`SELECT ${PROJECT_COLS} FROM projects ORDER BY id`),
  tasks: withMembers(all(`SELECT ${TASK_COLS} FROM tasks ORDER BY id`)),
}));

// --- Проекты ---
function projectInput(b) {
  const p = {
    name: str(b.name, 'Название', { required: true }),
    client: str(b.client, 'Клиент'),
    description: str(b.description, 'Описание', { max: 5000 }),
    status: oneOf(b.status, PSTATUS, 'planning', 'Статус'),
    priority: oneOf(b.priority, PRIO, 'medium', 'Приоритет'),
    start: date(b.start, 'Начало'),
    deadline: date(b.deadline, 'Дедлайн'),
    ownerId: ref(b.ownerId, 'users', 'Руководитель'),
    budget: num(b.budget, 'Бюджет'),
  };
  if (p.start && p.deadline && p.deadline < p.start) throw new HttpError(400, 'Дедлайн не может быть раньше даты начала');
  return p;
}
const getProject = id => {
  const p = get(`SELECT ${PROJECT_COLS} FROM projects WHERE id = ?`, id);
  if (!p) throw new HttpError(404, 'Проект не найден');
  return p;
};
route('POST', '/api/projects', { roles: ['admin', 'manager'] }, ({ body }) => {
  const p = projectInput(body);
  const r = run(`INSERT INTO projects (name, client, description, status, priority, start_date, deadline, owner_id, budget)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, p.name, p.client, p.description, p.status, p.priority, p.start, p.deadline, p.ownerId, p.budget);
  return getProject(Number(r.lastInsertRowid));
});
route('PUT', '/api/projects/:id', { roles: ['admin', 'manager'] }, ({ params, body }) => {
  const p = projectInput({ ...getProject(params.id), ...body });
  run(`UPDATE projects SET name=?, client=?, description=?, status=?, priority=?, start_date=?, deadline=?, owner_id=?, budget=?,
    updated_at=datetime('now') WHERE id=?`, p.name, p.client, p.description, p.status, p.priority, p.start, p.deadline, p.ownerId, p.budget, params.id);
  return getProject(params.id);
});
route('DELETE', '/api/projects/:id', { roles: ['admin', 'manager'] }, ({ params }) => {
  if (!run('DELETE FROM projects WHERE id = ?', params.id).changes) throw new HttpError(404, 'Проект не найден');
});

// --- Задачи ---
// Список id сотрудников (соисполнители / наблюдатели)
function idList(v, field) {
  if (v === undefined || v === null || v === '') return [];
  if (!Array.isArray(v) || v.length > 100) throw new HttpError(400, `Поле «${field}» заполнено неверно`);
  const ids = [...new Set(v.map(Number))];
  for (const id of ids) {
    if (!Number.isInteger(id) || !get('SELECT id FROM users WHERE id = ?', id)) throw new HttpError(400, `Поле «${field}»: сотрудник не найден`);
  }
  return ids;
}
function taskInput(b) {
  const t = {
    projectId: ref(b.projectId, 'projects', 'Проект', true),
    title: str(b.title, 'Название', { required: true }),
    description: str(b.description, 'Описание', { max: 10000 }),
    status: oneOf(b.status, TSTATUS, 'todo', 'Статус'),
    priority: oneOf(b.priority, PRIO, 'medium', 'Приоритет'),
    assigneeId: ref(b.assigneeId, 'users', 'Исполнитель'),
    due: date(b.due, 'Срок'),
    estimate: num(b.estimate, 'Оценка'),
    coassignees: idList(b.coassignees, 'Соисполнители'),
    watchers: idList(b.watchers, 'Наблюдатели'),
  };
  // Исполнитель не дублируется в соисполнителях, соисполнитель — в наблюдателях
  t.coassignees = t.coassignees.filter(id => id !== t.assigneeId);
  t.watchers = t.watchers.filter(id => id !== t.assigneeId && !t.coassignees.includes(id));
  return t;
}
function saveMembers(taskId, t) {
  run('DELETE FROM task_members WHERE task_id = ?', taskId);
  for (const id of t.coassignees) run(`INSERT INTO task_members (task_id, user_id, role) VALUES (?, ?, 'coassignee')`, taskId, id);
  for (const id of t.watchers) run(`INSERT INTO task_members (task_id, user_id, role) VALUES (?, ?, 'watcher')`, taskId, id);
}
// Добавляет к задачам списки coassignees и watchers
function withMembers(tasks) {
  if (!tasks.length) return tasks;
  const rows = tasks.length === 1
    ? all('SELECT task_id AS t, user_id AS u, role FROM task_members WHERE task_id = ? ORDER BY rowid', tasks[0].id)
    : all('SELECT task_id AS t, user_id AS u, role FROM task_members ORDER BY rowid');
  const byId = new Map(tasks.map(t => [t.id, Object.assign(t, { coassignees: [], watchers: [] })]));
  for (const r of rows) {
    const t = byId.get(r.t);
    if (t) (r.role === 'coassignee' ? t.coassignees : t.watchers).push(r.u);
  }
  return tasks;
}
const getTask = id => {
  const t = get(`SELECT ${TASK_COLS} FROM tasks WHERE id = ?`, id);
  if (!t) throw new HttpError(404, 'Задача не найдена');
  return withMembers([t])[0];
};
route('POST', '/api/tasks', {}, ({ user, body }) => {
  const t = taskInput(body);
  const id = tx(() => {
    const r = run(`INSERT INTO tasks (project_id, title, description, status, priority, assignee_id, due_date, estimate, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, t.projectId, t.title, t.description, t.status, t.priority, t.assigneeId, t.due, t.estimate, user.id);
    const newId = Number(r.lastInsertRowid);
    saveMembers(newId, t);
    return newId;
  });
  return getTask(id);
});
route('PUT', '/api/tasks/:id', {}, ({ user, params, body }) => {
  const cur = getTask(params.id);
  if (!canEditTask(user, cur)) throw new HttpError(403, 'Изменять задачу могут автор, исполнитель, соисполнители или менеджер');
  const t = taskInput({ ...cur, ...body });
  tx(() => {
    run(`UPDATE tasks SET project_id=?, title=?, description=?, status=?, priority=?, assignee_id=?, due_date=?, estimate=?,
      updated_at=datetime('now') WHERE id=?`, t.projectId, t.title, t.description, t.status, t.priority, t.assigneeId, t.due, t.estimate, params.id);
    saveMembers(params.id, t);
  });
  return getTask(params.id);
});
route('DELETE', '/api/tasks/:id', {}, ({ user, params }) => {
  if (!canDeleteTask(user, getTask(params.id))) throw new HttpError(403, 'Удалять задачу может её автор или менеджер');
  run('DELETE FROM tasks WHERE id = ?', params.id);
});

// --- Комментарии к задачам ---
route('GET', '/api/tasks/:id/comments', {}, ({ params }) => {
  getTask(params.id);
  return all(`SELECT c.id, c.user_id AS userId, COALESCE(u.name, 'Удалённый пользователь') AS userName, c.body, c.created_at AS createdAt
    FROM comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.task_id = ? ORDER BY c.id`, params.id);
});
route('POST', '/api/tasks/:id/comments', {}, ({ user, params, body }) => {
  getTask(params.id);
  run('INSERT INTO comments (task_id, user_id, body) VALUES (?, ?, ?)', params.id, user.id, str(body.body, 'Комментарий', { required: true, max: 5000 }));
});
route('DELETE', '/api/comments/:id', {}, ({ user, params }) => {
  const c = get('SELECT user_id AS userId FROM comments WHERE id = ?', params.id);
  if (!c) throw new HttpError(404, 'Комментарий не найден');
  if (c.userId !== user.id && user.access !== 'admin') throw new HttpError(403, 'Можно удалять только свои комментарии');
  run('DELETE FROM comments WHERE id = ?', params.id);
});

// --- Сотрудники (только администратор) ---
const activeAdmins = exceptId => get(`SELECT COUNT(*) AS n FROM users WHERE access='admin' AND active=1 AND id<>?`, exceptId).n;
route('POST', '/api/users', { roles: ['admin'] }, ({ body }) => {
  const u = {
    name: str(body.name, 'Имя', { required: true }), title: str(body.title, 'Должность'), email: email(body.email),
    access: oneOf(body.access, ACCESS, 'member', 'Права'), pw: password(body.password),
  };
  if (get('SELECT id FROM users WHERE email = ?', u.email)) throw new HttpError(409, 'Сотрудник с таким email уже есть');
  const r = run('INSERT INTO users (name, title, email, password_hash, access) VALUES (?, ?, ?, ?, ?)', u.name, u.title, u.email, hashPassword(u.pw), u.access);
  return get(`SELECT ${USER_COLS} FROM users WHERE id = ?`, Number(r.lastInsertRowid));
});
route('PUT', '/api/users/:id', { roles: ['admin'] }, ({ user, params, body }) => {
  const cur = get(`SELECT ${USER_COLS} FROM users WHERE id = ?`, params.id);
  if (!cur) throw new HttpError(404, 'Сотрудник не найден');
  if (cur.id === superId && !user.superAdmin) throw new HttpError(403, '???? ??????? ???????');
  const b = { ...cur, ...body };
  const u = {
    name: str(b.name, 'Имя', { required: true }), title: str(b.title, 'Должность'), email: email(b.email),
    access: oneOf(b.access, ACCESS, 'member', 'Права'), active: Number(b.active) ? 1 : 0,
  };
  if (get('SELECT id FROM users WHERE email = ? AND id <> ?', u.email, params.id)) throw new HttpError(409, 'Сотрудник с таким email уже есть');
  const losesAdmin = cur.access === 'admin' && cur.active && (u.access !== 'admin' || !u.active);
  if (losesAdmin && params.id === user.id) throw new HttpError(400, 'Нельзя снять права администратора или отключить самого себя');
  if (losesAdmin && !activeAdmins(params.id)) throw new HttpError(400, 'Должен остаться хотя бы один активный администратор');
  tx(() => {
    run('UPDATE users SET name=?, title=?, email=?, access=?, active=? WHERE id=?', u.name, u.title, u.email, u.access, u.active, params.id);
    if (body.password) {
      run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(password(body.password)), params.id);
      if (params.id !== user.id) run('DELETE FROM sessions WHERE user_id = ?', params.id);
    }
    if (!u.active) run('DELETE FROM sessions WHERE user_id = ?', params.id);
  });
  return get(`SELECT ${USER_COLS} FROM users WHERE id = ?`, params.id);
});

// --- Резервная копия базы (только администратор) ---
route('GET', '/api/admin/backup', { roles: ['admin'] }, ({ res }) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'smarttech-backup-'));
  const tmp = path.join(directory,'snapshot.db');
  try {
    snapshot(DB_PATH,tmp);
    const buf = fs.readFileSync(tmp);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="smarttech-backup-${new Date().toISOString().slice(0, 10)}.db"`,
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  } finally { fs.rmSync(directory, {recursive:true,force:true}); }
  return RAW;
});

/* ================= HTTP-сервер ================= */
function sendJson(res, status, obj) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 1e6) { reject(new HttpError(413, 'Слишком большой запрос')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw 0;
        resolve(v);
      } catch { reject(new HttpError(400, 'Неверный JSON')); }
    });
    req.on('error', reject);
  });
}
function clientIp(req) {
  if (TRUST_PROXY && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress || '';
}

async function handleApi(req, res, url) {
  const r = routes.find(x => x.method === req.method && x.re.test(url.pathname));
  if (!r) throw new HttpError(404, 'Не найдено');
  const params = Object.fromEntries(Object.entries(url.pathname.match(r.re).groups || {}).map(([k, v]) => [k, Number(v)]));
  // Защита от CSRF: изменяющие запросы должны идти из нашего интерфейса (нестандартный заголовок не отправить с чужого сайта без CORS)
  if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'fetch') throw new HttpError(403, 'Запрос отклонён');
  const user = currentUser(req);
  if (!r.public && !user) throw new HttpError(401, 'Требуется вход');
  if (r.superOnly && !user?.superAdmin) throw new HttpError(403, '?????? ??????????????????');
  if (r.roles && !r.roles.includes(user.access)) throw new HttpError(403, 'Недостаточно прав');
  const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : {};
  const out = await r.handler({ req, res, user, params, body, url, ip: clientIp(req) });
  if (out !== RAW) sendJson(res, 200, out ?? { ok: true });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Метод не поддерживается');
  let p;
  try { p = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'Неверный адрес'); }
  if (p === '/' || (!p.split('/').some(part => part.includes('.')) && req.headers.accept?.includes('text/html'))) p = '/index.html';
  const file = path.resolve(PUBLIC, '.' + p);
  if (!file.startsWith(PUBLIC + path.sep)) throw new HttpError(404, 'Не найдено');
  let buf;
  try { buf = fs.readFileSync(file); } catch { throw new HttpError(404, 'Не найдено'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : buf);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  try {
    const url = new URL(req.url, 'http://localhost');
    if (production) {
      res.setHeader('Strict-Transport-Security','max-age=31536000');
      if (!(req.socket.encrypted || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https'))) {
        res.writeHead(308, {Location: origin.origin + url.pathname + url.search}); return res.end();
      }
    }
    url.pathname = url.pathname.replace(/^\/api\/v1(?=\/|$)/, '/api');
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else serveStatic(req, res, url);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    sendJson(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : err.message });
  }
});

/* ================= Первый запуск ================= */
if (!get('SELECT COUNT(*) AS n FROM users').n) {
  const adminEmail = (process.env.ADMIN_EMAIL || 'admin@smarttech.local').toLowerCase();
  const generated = !process.env.ADMIN_PASSWORD;
  if (production && (generated || !process.env.ADMIN_EMAIL)) throw new Error('Set initial ADMIN_EMAIL and ADMIN_PASSWORD');
  if (production) password(process.env.ADMIN_PASSWORD);
  const pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
  run('INSERT INTO users (name, title, email, password_hash, access) VALUES (?, ?, ?, ?, ?)', 'Администратор', 'Администратор системы', adminEmail, hashPassword(pw), 'admin');
  console.log('\n=== Создан администратор ===');
  console.log(`Email:  ${adminEmail}`);
  console.log(generated ? `Пароль: ${pw}\n(сохраните его и смените после первого входа)` : 'Пароль: из переменной ADMIN_PASSWORD');
  console.log('============================\n');
}

if (process.argv.includes('--demo') && !get('SELECT COUNT(*) AS n FROM projects').n) {
  const demoPw = crypto.randomBytes(6).toString('base64url');
  const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
  tx(() => {
    const ppl = [
      ['Арам Петросян', 'Руководитель проектов', 'aram', 'manager'],
      ['Анна Саргсян', 'Frontend-разработчик', 'anna', 'member'],
      ['Давид Акопян', 'Backend-разработчик', 'david', 'member'],
      ['Мариам Григорян', 'QA-инженер', 'mariam', 'member'],
      ['Левон Манукян', 'UI/UX-дизайнер', 'levon', 'member'],
    ].map(([n, t, e, a]) => {
      const ex = get('SELECT id FROM users WHERE email = ?', `${e}@smarttech.local`);
      return ex ? ex.id : Number(run('INSERT INTO users (name, title, email, password_hash, access) VALUES (?, ?, ?, ?, ?)', n, t, `${e}@smarttech.local`, hashPassword(demoPw), a).lastInsertRowid);
    });
    const proj = [
      ['CRM для клиента', 'Внутренний', 'Система учёта клиентов и сделок', 'active', 'high', -30, 25, 0, 12000],
      ['Мобильное приложение доставки', 'ООО «Экспресс»', 'iOS/Android приложение', 'active', 'critical', -14, 10, 0, 25000],
      ['Редизайн корпоративного сайта', 'Smart Tech', 'Новый дизайн и CMS', 'planning', 'medium', 5, 60, 4, 5000],
    ].map(([n, c, d, s, p, a, b, o, bud]) => Number(run(`INSERT INTO projects (name, client, description, status, priority, start_date, deadline, owner_id, budget)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, n, c, d, s, p, day(a), day(b), ppl[o], bud).lastInsertRowid));
    [
      [0, 'Спроектировать схему БД', 'done', 2, 'high', -20, 16], [0, 'API для клиентов и сделок', 'progress', 2, 'high', 5, 24],
      [0, 'Экран списка клиентов', 'progress', 1, 'medium', 7, 12], [0, 'Тест-план для CRM', 'todo', 3, 'medium', 15, 8],
      [1, 'Макеты основных экранов', 'done', 4, 'high', -7, 20], [1, 'Авторизация по SMS', 'review', 2, 'critical', -1, 10],
      [1, 'Трекинг курьера на карте', 'todo', 1, 'high', 6, 30], [1, 'Регрессионное тестирование', 'todo', 3, 'medium', 9, 12],
      [2, 'Сбор требований', 'todo', 0, 'medium', 8, 6], [2, 'Moodboard и стиль', 'todo', 4, 'low', 14, 8],
    ].forEach(([p, t, s, a, pr, d, e]) => run(`INSERT INTO tasks (project_id, title, status, assignee_id, priority, due_date, estimate, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, proj[p], t, s, ppl[a], pr, day(d), e, ppl[0]));
    const tm = (title, who, role) => run(`INSERT OR IGNORE INTO task_members (task_id, user_id, role)
      VALUES ((SELECT MAX(id) FROM tasks WHERE title = ?), ?, ?)`, title, ppl[who], role);
    tm('API для клиентов и сделок', 1, 'coassignee'); tm('API для клиентов и сделок', 0, 'watcher');
    tm('Трекинг курьера на карте', 2, 'coassignee'); tm('Трекинг курьера на карте', 0, 'watcher'); tm('Трекинг курьера на карте', 3, 'watcher');
    tm('Авторизация по SMS', 3, 'coassignee');
  });
  console.log(`Демо-данные добавлены. Демо-сотрудники (aram@, anna@, david@, mariam@, levon@smarttech.local), пароль: ${demoPw}\n`);
}

if (typeof PhusionPassenger !== 'undefined') server.listen('passenger');
else server.listen(PORT, HOST, () => console.log('Smart Tech PM listening', server.address().port));
