import { isUpdatePauseActive } from '../../lib/maintenance.mjs';
import {
  canAccessProject,
  hasPermission,
  isAdminOrAbove,
  isMissingSchemaError,
} from '../auth/rbac.mjs';
import { utcNowSql } from '../db/db.mjs';
import { HttpError, oneOf, pickAllowed, rejectUnknownFields, str } from '../core/validation.mjs';
import { DEFAULT_REMINDER_TIMEZONE, getZonedParts, isValidTimezone } from './task-reminders.mjs';

export const RECURRENCE_FREQUENCIES = Object.freeze(['daily', 'weekly', 'monthly', 'yearly']);
export const RECURRENCE_PRIORITIES = Object.freeze(['low', 'medium', 'high', 'critical']);
export const RECURRENCE_WORKFLOW_TYPES = Object.freeze(['task', 'request']);

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseYmd(raw) {
  const m = YMD_RE.exec(String(raw || '').trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12) return null;
  const maxD = daysInMonth(y, mo);
  if (d < 1 || d > maxD) return null;
  return { y, m: mo, d };
}

export function formatYmd(y, m, d) {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function daysInMonth(year, month1to12) {
  return new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
}

export function shiftYmdDays(ymd, deltaDays) {
  const p = parseYmd(ymd);
  if (!p) return null;
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d + Math.trunc(Number(deltaDays) || 0)));
  return formatYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function weekdayOfYmd(ymd) {
  const p = parseYmd(ymd);
  if (!p) return 0;
  return new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay(); // 0=Sun..6=Sat
}

function addMonthsClamped(y, m, addMonths, targetDay) {
  const totalMonths = (y * 12 + (m - 1)) + addMonths;
  const ny = Math.floor(totalMonths / 12);
  const nm = (totalMonths % 12) + 1;
  const nd = Math.min(Math.max(1, targetDay), daysInMonth(ny, nm));
  return formatYmd(ny, nm, nd);
}

/**
 * Computes the first occurrence date on or after `anchorYmd` matching the recurrence rule.
 */
export function computeInitialRunDate(rule, anchorYmd) {
  const start = parseYmd(rule.startDate) ? rule.startDate : anchorYmd;
  const baseYmd = start >= anchorYmd ? start : anchorYmd;
  const base = parseYmd(baseYmd);
  if (!base) return anchorYmd;
  const freq = rule.frequency || 'monthly';

  if (freq === 'daily') {
    return baseYmd;
  }
  if (freq === 'weekly') {
    const targetDow = Number.isInteger(rule.dayOfWeek) ? rule.dayOfWeek : weekdayOfYmd(start);
    const curDow = weekdayOfYmd(baseYmd);
    const delta = (targetDow - curDow + 7) % 7;
    return shiftYmdDays(baseYmd, delta);
  }
  if (freq === 'monthly') {
    const startParts = parseYmd(start) || base;
    const targetDay = Number.isInteger(rule.dayOfMonth) ? rule.dayOfMonth : startParts.d;
    const candThisMonth = formatYmd(base.y, base.m, Math.min(targetDay, daysInMonth(base.y, base.m)));
    if (candThisMonth >= baseYmd) return candThisMonth;
    return addMonthsClamped(base.y, base.m, 1, targetDay);
  }
  if (freq === 'yearly') {
    const startParts = parseYmd(start) || base;
    const targetMonth = Number.isInteger(rule.monthOfYear) ? rule.monthOfYear : startParts.m;
    const targetDay = Number.isInteger(rule.dayOfMonth) ? rule.dayOfMonth : startParts.d;
    const candThisYear = formatYmd(base.y, targetMonth, Math.min(targetDay, daysInMonth(base.y, targetMonth)));
    if (candThisYear >= baseYmd) return candThisYear;
    const ny = base.y + 1;
    return formatYmd(ny, targetMonth, Math.min(targetDay, daysInMonth(ny, targetMonth)));
  }
  return baseYmd;
}

/**
 * Computes the next occurrence strictly after `afterYmd` under the recurrence rule.
 */
export function computeNextRunDate(rule, afterYmd) {
  const p = parseYmd(afterYmd);
  if (!p) return null;
  const freq = rule.frequency || 'monthly';
  const interval = Math.max(1, Math.min(365, Math.trunc(Number(rule.intervalValue || 1))));
  const startParts = parseYmd(rule.startDate) || p;

  if (freq === 'daily') {
    return shiftYmdDays(afterYmd, interval);
  }
  if (freq === 'weekly') {
    const targetDow = Number.isInteger(rule.dayOfWeek) ? rule.dayOfWeek : weekdayOfYmd(afterYmd);
    const curDow = weekdayOfYmd(afterYmd);
    const offsetToNextWeek = interval * 7 + (targetDow - curDow);
    const safeDelta = offsetToNextWeek > 0 ? offsetToNextWeek : interval * 7;
    return shiftYmdDays(afterYmd, safeDelta);
  }
  if (freq === 'monthly') {
    const targetDay = Number.isInteger(rule.dayOfMonth) ? rule.dayOfMonth : startParts.d;
    return addMonthsClamped(p.y, p.m, interval, targetDay);
  }
  if (freq === 'yearly') {
    const targetMonth = Number.isInteger(rule.monthOfYear) ? rule.monthOfYear : startParts.m;
    const targetDay = Number.isInteger(rule.dayOfMonth) ? rule.dayOfMonth : startParts.d;
    const ny = p.y + interval;
    return formatYmd(ny, targetMonth, Math.min(targetDay, daysInMonth(ny, targetMonth)));
  }
  return shiftYmdDays(afterYmd, 30);
}

function parseJsonArray(raw) {
  try {
    const arr = JSON.parse(String(raw || '[]'));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function normalizeIdList(raw, fieldName) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, `${fieldName} должен быть массивом`);
  if (raw.length > 50) throw new HttpError(400, `Слишком много элементов в ${fieldName} (максимум 50)`);
  return [...new Set(raw.map(v => Math.trunc(Number(v))).filter(n => Number.isInteger(n) && n > 0))];
}

function normalizeChecklistTemplate(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'Чек-лист шаблона должен быть массивом строк');
  if (raw.length > 50) throw new HttpError(400, 'Максимум 50 пунктов чек-листа в повторяющейся задаче');
  const out = [];
  for (const item of raw) {
    const t = typeof item === 'string' ? item : (item && typeof item === 'object' ? item.title : '');
    const clean = str(t, 'Пункт чек-листа', { required: false, max: 500 });
    if (clean) out.push(clean);
  }
  return out;
}

export function formatRecurringTaskRow(row, projectMap = null, userMap = null) {
  if (!row) return null;
  const projectId = Number(row.project_id ?? row.projectId);
  const assigneeId = row.assignee_id != null ? Number(row.assignee_id) : null;
  const managerId = row.manager_id != null ? Number(row.manager_id) : null;
  const directorId = row.director_id != null ? Number(row.director_id) : null;
  const createdBy = row.created_by != null ? Number(row.created_by) : null;
  return {
    id: Number(row.id),
    projectId,
    projectName: row.projectName || projectMap?.get(projectId)?.name || '',
    title: row.title || '',
    description: row.description || '',
    priority: row.priority || 'medium',
    workflowType: row.workflow_type || 'task',
    assigneeId,
    assigneeName: row.assigneeName || (assigneeId ? userMap?.get(assigneeId)?.name || null : null),
    managerId,
    directorId,
    coassignees: parseJsonArray(row.coassignees_json).map(Number).filter(n => n > 0),
    watchers: parseJsonArray(row.watchers_json).map(Number).filter(n => n > 0),
    checklist: parseJsonArray(row.checklist_json).map(s => String(s || '')).filter(Boolean),
    estimate: row.estimate !== null && row.estimate !== undefined ? Number(row.estimate) : null,
    frequency: row.frequency || 'monthly',
    intervalValue: Number(row.interval_value || 1),
    dayOfMonth: row.day_of_month !== null && row.day_of_month !== undefined ? Number(row.day_of_month) : null,
    dayOfWeek: row.day_of_week !== null && row.day_of_week !== undefined ? Number(row.day_of_week) : null,
    monthOfYear: row.month_of_year !== null && row.month_of_year !== undefined ? Number(row.month_of_year) : null,
    timezone: row.timezone || DEFAULT_REMINDER_TIMEZONE,
    dueOffsetDays: Number(row.due_offset_days || 0),
    startDate: row.start_date || '',
    endDate: row.end_date || null,
    nextRunDate: row.next_run_date || '',
    lastRunDate: row.last_run_date || null,
    lastTaskId: row.last_task_id != null ? Number(row.last_task_id) : null,
    occurrencesCreated: Number(row.occurrences_created || 0),
    active: Boolean(row.active),
    createdBy,
    createdSource: row.created_source || 'web',
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function assertActiveUserOrNull(db, id, label) {
  if (id === null || id === undefined || id === '') return null;
  const uid = Math.trunc(Number(id));
  if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, `Некорректный ID (${label})`);
  const u = db.get("SELECT id FROM users WHERE id = ? AND active = 1 AND deleted_at IS NULL AND COALESCE(account_status, 'active') = 'active'", uid);
  if (!u) throw new HttpError(400, `Активный сотрудник не найден (${label})`);
  return uid;
}

function validateAndNormalizeRule(db, body, { existing = null, nowMs = Date.now() } = {}) {
  const projectIdRaw = body.projectId !== undefined ? body.projectId : existing?.project_id;
  const projectId = Math.trunc(Number(projectIdRaw));
  if (!Number.isInteger(projectId) || projectId <= 0) throw new HttpError(400, 'Укажите корректный projectId');
  const proj = db.get('SELECT id, name, owner_id AS ownerId FROM projects WHERE id = ?', projectId);
  if (!proj) throw new HttpError(404, 'Проект не найден');

  const title = body.title !== undefined
    ? str(body.title, 'Название повторяющейся задачи', { required: true, max: 240 })
    : existing?.title;
  if (!title) throw new HttpError(400, 'Укажите название повторяющейся задачи');

  const description = body.description !== undefined
    ? str(body.description, 'Описание', { required: false, max: 8000 })
    : (existing?.description || '');
  const priority = body.priority !== undefined
    ? oneOf(body.priority, RECURRENCE_PRIORITIES, 'medium', 'Приоритет')
    : (existing?.priority || 'medium');
  const workflowType = body.workflowType !== undefined
    ? oneOf(body.workflowType, RECURRENCE_WORKFLOW_TYPES, 'task', 'Тип задачи')
    : (existing?.workflow_type || 'task');

  const assigneeId = body.assigneeId !== undefined
    ? assertActiveUserOrNull(db, body.assigneeId, 'assigneeId')
    : (existing?.assignee_id != null ? Number(existing.assignee_id) : null);
  const managerId = body.managerId !== undefined
    ? assertActiveUserOrNull(db, body.managerId, 'managerId')
    : (existing?.manager_id != null ? Number(existing.manager_id) : null);
  const directorId = body.directorId !== undefined
    ? assertActiveUserOrNull(db, body.directorId, 'directorId')
    : (existing?.director_id != null ? Number(existing.director_id) : null);

  const coassignees = body.coassignees !== undefined
    ? normalizeIdList(body.coassignees, 'coassignees').filter(id => id !== assigneeId)
    : parseJsonArray(existing?.coassignees_json).map(Number).filter(n => n > 0 && n !== assigneeId);
  const watchers = body.watchers !== undefined
    ? normalizeIdList(body.watchers, 'watchers')
    : parseJsonArray(existing?.watchers_json).map(Number).filter(n => n > 0);
  const checklist = body.checklist !== undefined
    ? normalizeChecklistTemplate(body.checklist)
    : parseJsonArray(existing?.checklist_json).map(s => String(s || '')).filter(Boolean);

  let estimate = existing?.estimate != null ? Number(existing.estimate) : null;
  if (body.estimate !== undefined) {
    if (body.estimate === null || body.estimate === '') estimate = null;
    else {
      const est = Number(body.estimate);
      if (!Number.isFinite(est) || est < 0 || est > 10000) throw new HttpError(400, 'Оценка часов должна быть от 0 до 10000');
      estimate = Math.round(est * 100) / 100;
    }
  }

  const frequency = body.frequency !== undefined
    ? oneOf(body.frequency, RECURRENCE_FREQUENCIES, 'monthly', 'Периодичность')
    : (existing?.frequency || 'monthly');
  const intervalValue = body.intervalValue !== undefined
    ? Math.trunc(Number(body.intervalValue))
    : Number(existing?.interval_value || 1);
  if (!Number.isInteger(intervalValue) || intervalValue < 1 || intervalValue > 365) {
    throw new HttpError(400, 'Интервал повторения должен быть от 1 до 365');
  }

  const timezone = body.timezone !== undefined
    ? (isValidTimezone(body.timezone) ? String(body.timezone).trim() : (() => { throw new HttpError(400, 'Некорректный часовой пояс'); })())
    : (existing?.timezone || DEFAULT_REMINDER_TIMEZONE);
  const todayYmd = getZonedParts(nowMs, timezone).ymd;

  const startDate = body.startDate !== undefined && body.startDate !== ''
    ? String(body.startDate).trim()
    : (existing?.start_date || todayYmd);
  if (!parseYmd(startDate)) throw new HttpError(400, 'Некорректная дата начала (формат YYYY-MM-DD)');

  let endDate = existing?.end_date || null;
  if (body.endDate !== undefined) {
    if (body.endDate === null || body.endDate === '') endDate = null;
    else {
      const cleanEnd = String(body.endDate).trim();
      if (!parseYmd(cleanEnd)) throw new HttpError(400, 'Некорректная дата окончания (формат YYYY-MM-DD)');
      endDate = cleanEnd;
    }
  }
  if (endDate && endDate < startDate) {
    throw new HttpError(400, 'Дата окончания не может быть раньше даты начала');
  }

  const startParts = parseYmd(startDate);
  let dayOfMonth = body.dayOfMonth !== undefined
    ? (body.dayOfMonth === null || body.dayOfMonth === '' ? null : Math.trunc(Number(body.dayOfMonth)))
    : (existing?.day_of_month != null ? Number(existing.day_of_month) : null);
  let dayOfWeek = body.dayOfWeek !== undefined
    ? (body.dayOfWeek === null || body.dayOfWeek === '' ? null : Math.trunc(Number(body.dayOfWeek)))
    : (existing?.day_of_week != null ? Number(existing.day_of_week) : null);
  let monthOfYear = body.monthOfYear !== undefined
    ? (body.monthOfYear === null || body.monthOfYear === '' ? null : Math.trunc(Number(body.monthOfYear)))
    : (existing?.month_of_year != null ? Number(existing.month_of_year) : null);

  if (frequency === 'monthly' || frequency === 'yearly') {
    if (dayOfMonth === null) dayOfMonth = startParts.d;
    if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
      throw new HttpError(400, 'День месяца должен быть от 1 до 31');
    }
  } else {
    dayOfMonth = null;
  }
  if (frequency === 'weekly') {
    if (dayOfWeek === null) dayOfWeek = weekdayOfYmd(startDate);
    if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
      throw new HttpError(400, 'День недели должен быть от 0 (Вс) до 6 (Сб)');
    }
  } else {
    dayOfWeek = null;
  }
  if (frequency === 'yearly') {
    if (monthOfYear === null) monthOfYear = startParts.m;
    if (!Number.isInteger(monthOfYear) || monthOfYear < 1 || monthOfYear > 12) {
      throw new HttpError(400, 'Месяц года должен быть от 1 до 12');
    }
  } else {
    monthOfYear = null;
  }

  const dueOffsetDays = body.dueOffsetDays !== undefined
    ? Math.trunc(Number(body.dueOffsetDays))
    : Number(existing?.due_offset_days || 0);
  if (!Number.isInteger(dueOffsetDays) || dueOffsetDays < 0 || dueOffsetDays > 365) {
    throw new HttpError(400, 'Смещение срока выполнения должно быть от 0 до 365 дней');
  }

  const active = body.active !== undefined ? Boolean(body.active) : (existing ? Boolean(existing.active) : true);
  const scheduleChanged = !existing
    || body.frequency !== undefined
    || body.intervalValue !== undefined
    || body.dayOfMonth !== undefined
    || body.dayOfWeek !== undefined
    || body.monthOfYear !== undefined
    || body.startDate !== undefined
    || body.timezone !== undefined
    || body.nextRunDate !== undefined;

  let nextRunDate;
  if (body.nextRunDate !== undefined && body.nextRunDate !== '') {
    const cleanNext = String(body.nextRunDate).trim();
    if (!parseYmd(cleanNext)) throw new HttpError(400, 'Некорректная дата следующего запуска (формат YYYY-MM-DD)');
    nextRunDate = cleanNext;
  } else if (scheduleChanged) {
    nextRunDate = computeInitialRunDate(
      { frequency, intervalValue, dayOfMonth, dayOfWeek, monthOfYear, startDate },
      startDate >= todayYmd ? startDate : todayYmd
    );
  } else {
    nextRunDate = existing.next_run_date;
  }

  return {
    projectId,
    project: proj,
    title,
    description,
    priority,
    workflowType,
    assigneeId,
    managerId,
    directorId,
    coassignees,
    watchers,
    checklist,
    estimate,
    frequency,
    intervalValue,
    dayOfMonth,
    dayOfWeek,
    monthOfYear,
    timezone,
    dueOffsetDays,
    startDate,
    endDate,
    nextRunDate,
    active,
  };
}

export function canManageRecurringTask(db, user, ruleRow) {
  if (!user) return false;
  if (isAdminOrAbove(user)) return true;
  if (Number(ruleRow.created_by) === Number(user.id)) return true;
  const proj = db.get('SELECT owner_id AS ownerId FROM projects WHERE id = ?', Number(ruleRow.project_id));
  if (proj && Number(proj.ownerId) === Number(user.id)) return true;
  return false;
}

export function listRecurringTasksForUser(db, user, { projectId = null, activeOnly = false, frequency = '', search = '' } = {}) {
  try {
    const rows = db.all(
      `SELECT r.*, p.name AS projectName, u.name AS assigneeName
       FROM recurring_tasks r
       LEFT JOIN projects p ON p.id = r.project_id
       LEFT JOIN users u ON u.id = r.assignee_id
       ORDER BY r.active DESC, r.next_run_date ASC, r.id DESC`
    );
    const q = String(search || '').trim().toLowerCase();
    const out = [];
    for (const r of rows) {
      const pid = Number(r.project_id);
      if (projectId && pid !== Number(projectId)) continue;
      if (activeOnly && !r.active) continue;
      if (frequency && r.frequency !== frequency) continue;
      if (!isAdminOrAbove(user) && !canAccessProject(db, user, pid) && Number(r.created_by) !== Number(user.id)) continue;
      if (q && !`${r.title} ${r.description || ''} ${r.projectName || ''} ${r.assigneeName || ''}`.toLowerCase().includes(q)) continue;
      out.push(formatRecurringTaskRow(r));
    }
    return out;
  } catch (err) {
    if (isMissingSchemaError(err)) return [];
    throw err;
  }
}

export function createRecurringTaskRule(db, user, body, { source = 'web', nowMs = Date.now(), notify = null } = {}) {
  if (!isAdminOrAbove(user) && !hasPermission(user, 'board') && !hasPermission(user, 'projects')) {
    throw new HttpError(403, 'Нет прав на создание повторяющихся задач');
  }
  const spec = validateAndNormalizeRule(db, body || {}, { nowMs });
  if (!isAdminOrAbove(user) && !canAccessProject(db, user, spec.projectId)) {
    throw new HttpError(403, 'Нет доступа к указанному проекту');
  }
  const nowSql = utcNowSql();
  const res = db.run(
    `INSERT INTO recurring_tasks (
       project_id, title, description, priority, workflow_type,
       assignee_id, manager_id, director_id, coassignees_json, watchers_json, checklist_json, estimate,
       frequency, interval_value, day_of_month, day_of_week, month_of_year, timezone, due_offset_days,
       start_date, end_date, next_run_date, active, created_by, created_source, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    spec.projectId,
    spec.title,
    spec.description,
    spec.priority,
    spec.workflowType,
    spec.assigneeId,
    spec.managerId,
    spec.directorId,
    JSON.stringify(spec.coassignees),
    JSON.stringify(spec.watchers),
    JSON.stringify(spec.checklist),
    spec.estimate,
    spec.frequency,
    spec.intervalValue,
    spec.dayOfMonth,
    spec.dayOfWeek,
    spec.monthOfYear,
    spec.timezone,
    spec.dueOffsetDays,
    spec.startDate,
    spec.endDate,
    spec.nextRunDate,
    spec.active ? 1 : 0,
    user?.id || null,
    String(source || 'web').slice(0, 32),
    nowSql,
    nowSql
  );
  const newId = Number(res.lastInsertRowid);
  let spawnedTask = null;
  if (body?.createFirstNow && spec.active) {
    const todayYmd = getZonedParts(nowMs, spec.timezone).ymd;
    const occDate = spec.nextRunDate <= todayYmd ? spec.nextRunDate : todayYmd;
    const row = db.get('SELECT * FROM recurring_tasks WHERE id = ?', newId);
    const sp = spawnRecurringTaskOccurrence(db, row, occDate, {
      actorUserId: user?.id || null,
      notify,
      source: String(source || 'web'),
    });
    if (sp.created) spawnedTask = sp.task;
  }
  const saved = db.get(
    `SELECT r.*, p.name AS projectName, u.name AS assigneeName
     FROM recurring_tasks r
     LEFT JOIN projects p ON p.id = r.project_id
     LEFT JOIN users u ON u.id = r.assignee_id
     WHERE r.id = ?`,
    newId
  );
  return { recurringTask: formatRecurringTaskRow(saved), spawnedTask };
}

export function updateRecurringTaskRule(db, user, id, body, { nowMs = Date.now() } = {}) {
  const rid = Math.trunc(Number(id));
  if (!Number.isInteger(rid) || rid <= 0) throw new HttpError(400, 'Некорректный ID повторяющейся задачи');
  const existing = db.get('SELECT * FROM recurring_tasks WHERE id = ?', rid);
  if (!existing) throw new HttpError(404, 'Повторяющаяся задача не найдена');
  if (!canManageRecurringTask(db, user, existing)) {
    throw new HttpError(403, 'Изменять повторяющуюся задачу могут её автор, руководитель проекта или администратор');
  }
  const spec = validateAndNormalizeRule(db, body || {}, { existing, nowMs });
  if (spec.projectId !== Number(existing.project_id) && !isAdminOrAbove(user) && !canAccessProject(db, user, spec.projectId)) {
    throw new HttpError(403, 'Нет доступа к целевому проекту');
  }
  const nowSql = utcNowSql();
  db.run(
    `UPDATE recurring_tasks
     SET project_id = ?, title = ?, description = ?, priority = ?, workflow_type = ?,
         assignee_id = ?, manager_id = ?, director_id = ?, coassignees_json = ?, watchers_json = ?,
         checklist_json = ?, estimate = ?, frequency = ?, interval_value = ?, day_of_month = ?,
         day_of_week = ?, month_of_year = ?, timezone = ?, due_offset_days = ?, start_date = ?,
         end_date = ?, next_run_date = ?, active = ?, updated_at = ?
     WHERE id = ?`,
    spec.projectId,
    spec.title,
    spec.description,
    spec.priority,
    spec.workflowType,
    spec.assigneeId,
    spec.managerId,
    spec.directorId,
    JSON.stringify(spec.coassignees),
    JSON.stringify(spec.watchers),
    JSON.stringify(spec.checklist),
    spec.estimate,
    spec.frequency,
    spec.intervalValue,
    spec.dayOfMonth,
    spec.dayOfWeek,
    spec.monthOfYear,
    spec.timezone,
    spec.dueOffsetDays,
    spec.startDate,
    spec.endDate,
    spec.nextRunDate,
    spec.active ? 1 : 0,
    nowSql,
    rid
  );
  const saved = db.get(
    `SELECT r.*, p.name AS projectName, u.name AS assigneeName
     FROM recurring_tasks r
     LEFT JOIN projects p ON p.id = r.project_id
     LEFT JOIN users u ON u.id = r.assignee_id
     WHERE r.id = ?`,
    rid
  );
  return formatRecurringTaskRow(saved);
}

export function deleteRecurringTaskRule(db, user, id) {
  const rid = Math.trunc(Number(id));
  if (!Number.isInteger(rid) || rid <= 0) throw new HttpError(400, 'Некорректный ID повторяющейся задачи');
  const existing = db.get('SELECT * FROM recurring_tasks WHERE id = ?', rid);
  if (!existing) throw new HttpError(404, 'Повторяющаяся задача не найдена');
  if (!canManageRecurringTask(db, user, existing)) {
    throw new HttpError(403, 'Удалять повторяющуюся задачу могут её автор, руководитель проекта или администратор');
  }
  db.tx(() => {
    db.run('DELETE FROM recurring_task_runs WHERE recurring_task_id = ?', rid);
    db.run('DELETE FROM recurring_tasks WHERE id = ?', rid);
  });
  return { ok: true, deletedId: rid, title: existing.title, projectId: Number(existing.project_id) };
}

/**
 * Atomically spawns one occurrence for `(ruleRow.id, occurrenceDate)` and advances `next_run_date`.
 * Multi-worker safe via UNIQUE(recurring_task_id, occurrence_date) on `recurring_task_runs`.
 */
export function spawnRecurringTaskOccurrence(db, ruleRow, occurrenceDate, {
  actorUserId = null,
  notify = null,
  source = 'recurring',
  advancePastYmd = null,
} = {}) {
  if (!ruleRow) throw new HttpError(404, 'Повторяющаяся задача не найдена');
  const proj = db.get('SELECT id, name FROM projects WHERE id = ?', Number(ruleRow.project_id));
  if (!proj) {
    // Project was removed; deactivate orphan rule cleanly
    db.run('UPDATE recurring_tasks SET active = 0, updated_at = ? WHERE id = ?', utcNowSql(), Number(ruleRow.id));
    return { created: false, skipped: true, reason: 'project_missing' };
  }

  const nowSql = utcNowSql();
  const checklist = parseJsonArray(ruleRow.checklist_json).map(s => String(s || '')).filter(Boolean);
  const coassignees = parseJsonArray(ruleRow.coassignees_json).map(Number).filter(n => n > 0);
  const watchers = parseJsonArray(ruleRow.watchers_json).map(Number).filter(n => n > 0);
  const dueDate = shiftYmdDays(occurrenceDate, Number(ruleRow.due_offset_days || 0)) || occurrenceDate;
  const workflowType = ruleRow.workflow_type === 'request' ? 'request' : 'task';
  const approvalStage = workflowType === 'request' ? 'pending_manager' : 'none';
  const creatorId = actorUserId || (ruleRow.created_by ? Number(ruleRow.created_by) : null);

  let createdTaskId = null;
  let claimed = false;

  db.tx(() => {
    const claimRes = db.run(
      `INSERT OR IGNORE INTO recurring_task_runs (recurring_task_id, occurrence_date, task_id, created_at)
       VALUES (?, ?, NULL, ?)`,
      Number(ruleRow.id),
      occurrenceDate,
      nowSql
    );
    if (Number(claimRes?.changes || 0) === 0) return;
    claimed = true;

    const ins = db.run(
      `INSERT INTO tasks (
         project_id, title, description, status, priority, assignee_id, due_date, estimate, created_by,
         workflow_type, approval_stage, manager_id, director_id, checklist_total, checklist_done,
         created_source, created_at, updated_at
       ) VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      Number(ruleRow.project_id),
      ruleRow.title,
      ruleRow.description || '',
      ruleRow.priority || 'medium',
      ruleRow.assignee_id != null ? Number(ruleRow.assignee_id) : null,
      dueDate,
      ruleRow.estimate != null ? Number(ruleRow.estimate) : null,
      creatorId,
      workflowType,
      approvalStage,
      ruleRow.manager_id != null ? Number(ruleRow.manager_id) : null,
      ruleRow.director_id != null ? Number(ruleRow.director_id) : null,
      checklist.length,
      String(source || 'recurring').slice(0, 32),
      nowSql,
      nowSql
    );
    createdTaskId = Number(ins.lastInsertRowid);

    db.run(
      'UPDATE recurring_task_runs SET task_id = ? WHERE recurring_task_id = ? AND occurrence_date = ?',
      createdTaskId,
      Number(ruleRow.id),
      occurrenceDate
    );

    for (const cid of coassignees) {
      if (cid === Number(ruleRow.assignee_id || 0)) continue;
      try {
        db.run("INSERT OR IGNORE INTO task_members (task_id, user_id, role, created_at) VALUES (?, ?, 'coassignee', ?)", createdTaskId, cid, nowSql);
      } catch { /* ignore inactive/missing user */ }
    }
    for (const wid of watchers) {
      try {
        db.run("INSERT OR IGNORE INTO task_members (task_id, user_id, role, created_at) VALUES (?, ?, 'watcher', ?)", createdTaskId, wid, nowSql);
      } catch { /* ignore */ }
    }
    for (let i = 0; i < checklist.length; i++) {
      db.run(
        'INSERT INTO task_checklist_items (task_id, position, title, done, created_by, created_at) VALUES (?, ?, ?, 0, ?, ?)',
        createdTaskId,
        i + 1,
        checklist[i],
        creatorId,
        nowSql
      );
    }

    const ruleSpec = {
      frequency: ruleRow.frequency,
      intervalValue: Number(ruleRow.interval_value || 1),
      dayOfMonth: ruleRow.day_of_month != null ? Number(ruleRow.day_of_month) : null,
      dayOfWeek: ruleRow.day_of_week != null ? Number(ruleRow.day_of_week) : null,
      monthOfYear: ruleRow.month_of_year != null ? Number(ruleRow.month_of_year) : null,
      startDate: ruleRow.start_date,
    };
    let nextRun = computeNextRunDate(ruleSpec, occurrenceDate);
    if (advancePastYmd) {
      let guard = 0;
      while (nextRun && nextRun <= advancePastYmd && guard++ < 400) {
        nextRun = computeNextRunDate(ruleSpec, nextRun);
      }
    }
    const reachedEnd = Boolean(ruleRow.end_date && nextRun && nextRun > ruleRow.end_date);
    db.run(
      `UPDATE recurring_tasks
       SET last_run_date = ?, last_task_id = ?, occurrences_created = COALESCE(occurrences_created, 0) + 1,
           next_run_date = ?, active = ?, updated_at = ?
       WHERE id = ?`,
      occurrenceDate,
      createdTaskId,
      nextRun || occurrenceDate,
      reachedEnd ? 0 : Number(ruleRow.active ? 1 : 0),
      nowSql,
      Number(ruleRow.id)
    );
    try {
      db.run('UPDATE projects SET updated_at = ? WHERE id = ?', nowSql, Number(ruleRow.project_id));
    } catch { /* non-fatal */ }
  });

  if (!claimed) {
    return { created: false, skipped: true, reason: 'duplicate_occurrence' };
  }

  if (typeof notify === 'function') {
    const recipients = [...new Set([
      ...(ruleRow.assignee_id ? [Number(ruleRow.assignee_id)] : []),
      ...coassignees,
    ])];
    if (recipients.length) {
      try {
        notify({
          recipientIds: recipients,
          type: 'task_assigned',
          title: `Повторяющаяся задача: ${ruleRow.title}`,
          body: `${proj.name}${dueDate ? ` · срок ${dueDate}` : ''}`.slice(0, 240),
          taskId: createdTaskId,
          projectId: Number(ruleRow.project_id),
          url: `/#task/${createdTaskId}`,
        });
      } catch { /* non-fatal */ }
    }
  }

  if (typeof db.appendAuditLog === 'function') {
    db.appendAuditLog({
      actorUserId: actorUserId || null,
      actorRole: actorUserId ? 'user' : 'system',
      action: 'recurring_task.spawned',
      targetType: 'task',
      targetId: String(createdTaskId),
      status: 'success',
      details: {
        recurringTaskId: Number(ruleRow.id),
        occurrenceDate,
        dueDate,
        checklistItems: checklist.length,
      },
    });
  }

  return {
    created: true,
    skipped: false,
    task: {
      id: createdTaskId,
      projectId: Number(ruleRow.project_id),
      title: ruleRow.title,
      dueDate,
      checklistTotal: checklist.length,
      checklistDone: 0,
      occurrenceDate,
    },
  };
}

/**
 * Periodic server-side sweep: spawns due recurring task occurrences safely across restarts & workers.
 * Zero Nextcloud requests; automatically pauses during update maintenance windows.
 */
export async function runRecurringTasksSweep(db, cfg, { nowMs = Date.now(), sendNotification = null } = {}) {
  const stats = { checked: 0, created: 0, skippedDuplicates: 0, errors: [] };
  if (!db || db.isSetupMemory) return stats;
  try {
    if (isUpdatePauseActive(cfg?.sharedDir || cfg?.dataRoot || null)?.paused) return stats;
  } catch { /* non-fatal */ }

  let rules = [];
  try {
    rules = db.all('SELECT * FROM recurring_tasks WHERE active = 1 ORDER BY next_run_date ASC, id ASC');
  } catch (err) {
    if (isMissingSchemaError(err)) return stats;
    throw err;
  }

  for (const r of rules) {
    stats.checked++;
    try {
      const tz = isValidTimezone(r.timezone) ? r.timezone : DEFAULT_REMINDER_TIMEZONE;
      const todayYmd = getZonedParts(nowMs, tz).ymd;
      if (!r.next_run_date || r.next_run_date > todayYmd) continue;
      if (r.end_date && r.next_run_date > r.end_date) {
        db.run('UPDATE recurring_tasks SET active = 0, updated_at = ? WHERE id = ?', utcNowSql(), Number(r.id));
        continue;
      }
      const res = spawnRecurringTaskOccurrence(db, r, r.next_run_date, {
        actorUserId: null,
        notify: sendNotification,
        source: 'recurring',
        advancePastYmd: todayYmd,
      });
      if (res.created) stats.created++;
      else if (res.skipped) stats.skippedDuplicates++;
    } catch (err) {
      stats.errors.push(`rule:${r.id}:${String(err?.message || 'failed').slice(0, 80)}`);
    }
  }
  return stats;
}

export function registerRecurringTaskRoutes(route, { db, workDb, audit, sendTaskNotifications }) {
  const allowedFields = [
    'projectId', 'title', 'description', 'priority', 'workflowType',
    'assigneeId', 'managerId', 'directorId', 'coassignees', 'watchers', 'checklist', 'estimate',
    'frequency', 'intervalValue', 'dayOfMonth', 'dayOfWeek', 'monthOfYear', 'timezone',
    'dueOffsetDays', 'startDate', 'endDate', 'nextRunDate', 'active', 'createFirstNow',
  ];

  route('GET', '/api/recurring-tasks', {}, ({ user, url }) => {
    const pid = url?.searchParams?.get('projectId');
    const activeOnly = url?.searchParams?.get('activeOnly') === '1' || url?.searchParams?.get('activeOnly') === 'true';
    const frequency = String(url?.searchParams?.get('frequency') || '').trim();
    const search = String(url?.searchParams?.get('q') || '').trim();
    const items = listRecurringTasksForUser(workDb, user, {
      projectId: pid ? Number(pid) : null,
      activeOnly,
      frequency,
      search,
    });
    return { items };
  });

  route('POST', '/api/recurring-tasks', {}, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, allowedFields);
    const clean = pickAllowed(body || {}, allowedFields);
    const { recurringTask, spawnedTask } = createRecurringTaskRule(workDb, user, clean, {
      source: 'web',
      notify: sendTaskNotifications,
    });
    audit?.(user, 'recurring_task.created', 'recurring_task', String(recurringTask.id), 'success', ip, userAgent, {
      projectId: recurringTask.projectId,
      frequency: recurringTask.frequency,
      intervalValue: recurringTask.intervalValue,
      nextRunDate: recurringTask.nextRunDate,
    });
    return { ok: true, recurringTask, spawnedTask };
  });

  route('PUT', '/api/recurring-tasks/:id', {}, ({ user, params, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, allowedFields);
    const clean = pickAllowed(body || {}, allowedFields);
    const recurringTask = updateRecurringTaskRule(workDb, user, Number(params.id), clean);
    audit?.(user, 'recurring_task.updated', 'recurring_task', String(recurringTask.id), 'success', ip, userAgent, {
      frequency: recurringTask.frequency,
      active: recurringTask.active,
      nextRunDate: recurringTask.nextRunDate,
    });
    return { ok: true, recurringTask };
  });

  route('DELETE', '/api/recurring-tasks/:id', {}, ({ user, params, ip, userAgent }) => {
    const out = deleteRecurringTaskRule(workDb, user, Number(params.id));
    audit?.(user, 'recurring_task.deleted', 'recurring_task', String(out.deletedId), 'success', ip, userAgent, {
      projectId: out.projectId,
      title: out.title,
    });
    return out;
  });

  route('POST', '/api/recurring-tasks/:id/run-now', {}, ({ user, params, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['occurrenceDate']);
    const rid = Math.trunc(Number(params.id));
    if (!Number.isInteger(rid) || rid <= 0) throw new HttpError(400, 'Некорректный ID повторяющейся задачи');
    const rule = workDb.get('SELECT * FROM recurring_tasks WHERE id = ?', rid);
    if (!rule) throw new HttpError(404, 'Повторяющаяся задача не найдена');
    if (!canManageRecurringTask(workDb, user, rule)) {
      throw new HttpError(403, 'Запускать повторяющуюся задачу могут её автор, руководитель проекта или администратор');
    }
    const occDate = body?.occurrenceDate ? String(body.occurrenceDate).trim() : (rule.next_run_date || getZonedParts(Date.now(), rule.timezone).ymd);
    if (!parseYmd(occDate)) throw new HttpError(400, 'Некорректная дата occurrenceDate (YYYY-MM-DD)');
    const res = spawnRecurringTaskOccurrence(workDb, rule, occDate, {
      actorUserId: user.id,
      notify: sendTaskNotifications,
      source: 'web',
    });
    const updated = workDb.get(
      `SELECT r.*, p.name AS projectName, u.name AS assigneeName
       FROM recurring_tasks r
       LEFT JOIN projects p ON p.id = r.project_id
       LEFT JOIN users u ON u.id = r.assignee_id
       WHERE r.id = ?`,
      rid
    );
    audit?.(user, 'recurring_task.manual_run', 'recurring_task', String(rid), 'success', ip, userAgent, {
      occurrenceDate: occDate,
      created: res.created,
      taskId: res.task?.id || null,
    });
    return { ok: true, ...res, recurringTask: formatRecurringTaskRow(updated) };
  });
}
