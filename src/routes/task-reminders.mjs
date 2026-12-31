import { utcNowSql } from '../db/db.mjs';
import { renderTaskReminderEmail } from '../core/i18n-server.mjs';
import { isMailConfigured, sendMail } from '../mail/mail.mjs';
import { isMissingSchemaError } from '../auth/rbac.mjs';
import { HttpError } from '../core/validation.mjs';

export const DEFAULT_REMINDER_TIMEZONE = 'Asia/Yerevan';

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  timezone: DEFAULT_REMINDER_TIMEZONE,
  intervalsHours: [48, 24],
  notifyDueToday: true,
  notifyOverdueDaily: true,
  notifyManagerOnDue: true,
  notifyDirectorOnOverdue: true,
  notifyCreatorOnOverdue: true,
  escalationUserIds: [],
  channelInApp: true,
  channelPush: true,
  channelEmail: true,
});

export function isValidTimezone(tz) {
  const clean = String(tz || '').trim();
  if (!clean || clean.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean });
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns local calendar date ('YYYY-MM-DD') and hour/minute in the target timezone (default Asia/Yerevan).
 */
export function getZonedParts(nowMs = Date.now(), timezone = DEFAULT_REMINDER_TIMEZONE) {
  const tz = isValidTimezone(timezone) ? timezone : DEFAULT_REMINDER_TIMEZONE;
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const map = Object.create(null);
  for (const p of fmt.formatToParts(new Date(nowMs))) {
    map[p.type] = p.value;
  }
  const ymd = `${map.year}-${map.month}-${map.day}`;
  const hour = Number(map.hour || 0);
  const minute = Number(map.minute || 0);
  const second = Number(map.second || 0);
  return { ymd, hour, minute, second, timezone: tz };
}

function ymdToEpochDay(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || '').trim());
  if (!m) return null;
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000);
}

export function parseDeadlineParts(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const dtMatch = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(s);
  if (dtMatch) {
    const day = ymdToEpochDay(dtMatch[1]);
    const hour = Number(dtMatch[2]);
    const minute = Number(dtMatch[3]);
    if (day === null || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return { ymd: dtMatch[1], hour, minute, hasTime: true, timeText: `${dtMatch[2]}:${dtMatch[3]}` };
  }
  const dMatch = /^(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (dMatch && ymdToEpochDay(dMatch[1]) !== null) {
    return { ymd: dMatch[1], hour: 23, minute: 59, hasTime: false, timeText: '' };
  }
  return null;
}

export function formatDeadlineDisplay(raw) {
  const p = parseDeadlineParts(raw);
  if (!p) return String(raw || '').trim();
  return p.hasTime ? `${p.ymd} ${p.timeText}` : p.ymd;
}

/**
 * Evaluates a task's deadline window in the configured timezone (default Asia/Yerevan).
 * - Legacy date-only deadlines (`YYYY-MM-DD`): end-of-day behavior preserved.
 * - Date + 24h time deadlines (`YYYY-MM-DDTHH:mm`): exact minute-level overdue & hours-left calculation.
 */
export function evaluateDeadlineWindow(dueDate, nowMs = Date.now(), timezone = DEFAULT_REMINDER_TIMEZONE) {
  const due = parseDeadlineParts(dueDate);
  if (!due) return { state: 'none', overdueDays: 0, overdueMinutes: 0, hoursLeft: null, todayYmd: '', hasTime: false };
  const dueDay = ymdToEpochDay(due.ymd);
  const parts = getZonedParts(nowMs, timezone);
  const todayDay = ymdToEpochDay(parts.ymd);
  const diffDays = dueDay - todayDay;
  if (due.hasTime) {
    const nowTotalMin = todayDay * 1440 + parts.hour * 60 + parts.minute;
    const dueTotalMin = dueDay * 1440 + due.hour * 60 + due.minute;
    const diffMinutes = dueTotalMin - nowTotalMin;
    if (diffMinutes < 0) {
      const overdueMinutes = Math.abs(diffMinutes);
      return {
        state: 'overdue',
        overdueDays: Math.floor(overdueMinutes / 1440),
        overdueMinutes,
        hoursLeft: diffMinutes / 60,
        todayYmd: parts.ymd,
        hasTime: true,
      };
    }
    const hoursLeft = diffMinutes / 60;
    if (diffDays === 0) {
      return { state: 'due_today', overdueDays: 0, overdueMinutes: 0, hoursLeft, todayYmd: parts.ymd, hasTime: true };
    }
    return {
      state: hoursLeft <= 48 ? 'approaching' : 'normal',
      overdueDays: 0,
      overdueMinutes: 0,
      hoursLeft,
      todayYmd: parts.ymd,
      hasTime: true,
    };
  }
  if (diffDays < 0) {
    return { state: 'overdue', overdueDays: Math.abs(diffDays), overdueMinutes: Math.abs(diffDays) * 1440, hoursLeft: diffDays * 24, todayYmd: parts.ymd, hasTime: false };
  }
  if (diffDays === 0) {
    return { state: 'due_today', overdueDays: 0, overdueMinutes: 0, hoursLeft: 0, todayYmd: parts.ymd, hasTime: false };
  }
  // Exact remaining hours to the start of due_date (00:00 in configured timezone):
  // 2 days ahead -> 24..48h left (`48h` window); 1 day ahead -> 0..24h left (`24h` window).
  const hoursLeft = Math.max(0, (diffDays * 24) - (parts.hour + parts.minute / 60));
  return {
    state: diffDays <= 2 ? 'approaching' : 'normal',
    overdueDays: 0,
    overdueMinutes: 0,
    hoursLeft,
    todayYmd: parts.ymd,
    hasTime: false,
  };
}

function safeParseJsonArray(raw, fallback) {
  try {
    const parsed = JSON.parse(String(raw || ''));
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function getReminderSettings(db) {
  try {
    const r = db.get('SELECT * FROM reminder_settings WHERE id = 1');
    if (!r) return { ...DEFAULT_SETTINGS };
    const intervals = [...new Set(
      safeParseJsonArray(r.intervals_hours_json, DEFAULT_SETTINGS.intervalsHours)
        .map(Number)
        .filter(n => Number.isInteger(n) && n >= 1 && n <= 720)
    )].sort((a, b) => b - a);
    const escalationUserIds = [...new Set(
      safeParseJsonArray(r.escalation_user_ids_json, [])
        .map(Number)
        .filter(n => Number.isInteger(n) && n > 0)
    )];
    return {
      enabled: Boolean(r.enabled),
      timezone: isValidTimezone(r.timezone) ? r.timezone : DEFAULT_REMINDER_TIMEZONE,
      intervalsHours: intervals.length ? intervals : [48, 24],
      notifyDueToday: Boolean(r.notify_due_today),
      notifyOverdueDaily: Boolean(r.notify_overdue_daily),
      notifyManagerOnDue: Boolean(r.notify_manager_on_due),
      notifyDirectorOnOverdue: Boolean(r.notify_director_on_overdue),
      notifyCreatorOnOverdue: Boolean(r.notify_creator_on_overdue),
      escalationUserIds,
      channelInApp: Boolean(r.channel_in_app),
      channelPush: Boolean(r.channel_push),
      channelEmail: Boolean(r.channel_email),
      updatedBy: r.updated_by ? Number(r.updated_by) : null,
      updatedAt: r.updated_at || null,
    };
  } catch (err) {
    if (isMissingSchemaError(err)) return { ...DEFAULT_SETTINGS };
    throw err;
  }
}

export function updateReminderSettings(db, patch = {}, actorUserId = null) {
  const cur = getReminderSettings(db);
  const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled;
  const timezone = patch.timezone !== undefined
    ? (isValidTimezone(patch.timezone) ? String(patch.timezone).trim() : (() => { throw new HttpError(400, 'Некорректный часовой пояс (например Asia/Yerevan)'); })())
    : cur.timezone;
  const intervalsHours = patch.intervalsHours !== undefined
    ? [...new Set((Array.isArray(patch.intervalsHours) ? patch.intervalsHours : []).map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 720))].sort((a, b) => b - a)
    : cur.intervalsHours;
  const escalationUserIds = patch.escalationUserIds !== undefined
    ? [...new Set((Array.isArray(patch.escalationUserIds) ? patch.escalationUserIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))]
    : cur.escalationUserIds;

  const next = {
    enabled,
    timezone,
    intervalsHours: intervalsHours.length ? intervalsHours : [48, 24],
    notifyDueToday: patch.notifyDueToday !== undefined ? Boolean(patch.notifyDueToday) : cur.notifyDueToday,
    notifyOverdueDaily: patch.notifyOverdueDaily !== undefined ? Boolean(patch.notifyOverdueDaily) : cur.notifyOverdueDaily,
    notifyManagerOnDue: patch.notifyManagerOnDue !== undefined ? Boolean(patch.notifyManagerOnDue) : cur.notifyManagerOnDue,
    notifyDirectorOnOverdue: patch.notifyDirectorOnOverdue !== undefined ? Boolean(patch.notifyDirectorOnOverdue) : cur.notifyDirectorOnOverdue,
    notifyCreatorOnOverdue: patch.notifyCreatorOnOverdue !== undefined ? Boolean(patch.notifyCreatorOnOverdue) : cur.notifyCreatorOnOverdue,
    escalationUserIds,
    channelInApp: patch.channelInApp !== undefined ? Boolean(patch.channelInApp) : cur.channelInApp,
    channelPush: patch.channelPush !== undefined ? Boolean(patch.channelPush) : cur.channelPush,
    channelEmail: patch.channelEmail !== undefined ? Boolean(patch.channelEmail) : cur.channelEmail,
  };

  const nowSql = utcNowSql();
  db.run(
    `INSERT INTO reminder_settings (
       id, enabled, timezone, intervals_hours_json, notify_due_today, notify_overdue_daily,
       notify_manager_on_due, notify_director_on_overdue, notify_creator_on_overdue,
       escalation_user_ids_json, channel_in_app, channel_push, channel_email, updated_by, updated_at
     ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       enabled = excluded.enabled,
       timezone = excluded.timezone,
       intervals_hours_json = excluded.intervals_hours_json,
       notify_due_today = excluded.notify_due_today,
       notify_overdue_daily = excluded.notify_overdue_daily,
       notify_manager_on_due = excluded.notify_manager_on_due,
       notify_director_on_overdue = excluded.notify_director_on_overdue,
       notify_creator_on_overdue = excluded.notify_creator_on_overdue,
       escalation_user_ids_json = excluded.escalation_user_ids_json,
       channel_in_app = excluded.channel_in_app,
       channel_push = excluded.channel_push,
       channel_email = excluded.channel_email,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    next.enabled ? 1 : 0,
    next.timezone,
    JSON.stringify(next.intervalsHours),
    next.notifyDueToday ? 1 : 0,
    next.notifyOverdueDaily ? 1 : 0,
    next.notifyManagerOnDue ? 1 : 0,
    next.notifyDirectorOnOverdue ? 1 : 0,
    next.notifyCreatorOnOverdue ? 1 : 0,
    JSON.stringify(next.escalationUserIds),
    next.channelInApp ? 1 : 0,
    next.channelPush ? 1 : 0,
    next.channelEmail ? 1 : 0,
    actorUserId,
    nowSql
  );
  return getReminderSettings(db);
}

export function bumpTaskReminderVersion(db, taskId) {
  try {
    db.run('UPDATE tasks SET reminder_version = COALESCE(reminder_version, 1) + 1 WHERE id = ?', taskId);
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
  }
}

export function summarizeTaskReminderStatus(db, tasks, { nowMs = Date.now(), timezone = DEFAULT_REMINDER_TIMEZONE } = {}) {
  const byTask = new Map();
  if (!Array.isArray(tasks) || !tasks.length) return byTask;
  const ids = tasks.map(t => Number(t.id)).filter(n => Number.isInteger(n) && n > 0);
  if (!ids.length) return byTask;

  const ph = ids.map(() => '?').join(',');
  try {
    const rows = db.all(
      `SELECT l.task_id AS taskId, l.recipient_role AS recipientRole, l.due_date AS dueDate, l.reminder_version AS reminderVersion, COUNT(*) AS cnt
       FROM task_reminder_logs l
       WHERE l.task_id IN (${ph})
       GROUP BY l.task_id, l.recipient_role, l.due_date, l.reminder_version`,
      ...ids
    );
    for (const r of rows) {
      const tid = Number(r.taskId);
      if (!byTask.has(tid)) byTask.set(tid, []);
      byTask.get(tid).push(r);
    }
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
  }

  const out = new Map();
  for (const t of tasks) {
    const tid = Number(t.id);
    const doneOrCancelled = t.status === 'done' || t.status === 'cancelled' || t.approvalStage === 'approved';
    const win = doneOrCancelled || !t.due
      ? { state: 'none', overdueDays: 0, overdueMinutes: 0 }
      : evaluateDeadlineWindow(t.due, nowMs, timezone);
    const curVer = Number(t.reminderVersion || 1);
    const logs = (byTask.get(tid) || []).filter(r => String(r.dueDate || '') === String(t.due || '') && Number(r.reminderVersion || 1) === curVer);
    const managerNotified = logs.some(r => r.recipientRole === 'manager');
    const directorNotified = logs.some(r => r.recipientRole === 'director' || r.recipientRole === 'escalation');
    out.set(tid, {
      deadlineState: win.state,
      overdueDays: win.overdueDays,
      overdueMinutes: win.overdueMinutes || 0,
      managerNotified,
      directorNotified,
    });
  }
  return out;
}

function claimReminderDelivery(db, {
  taskId,
  stageKey,
  dueDate,
  reminderVersion,
  assigneeScope,
  recipientUserId,
  recipientRole,
  channels,
}) {
  const nowSql = utcNowSql();
  const res = db.run(
    `INSERT OR IGNORE INTO task_reminder_logs (
       task_id, stage_key, due_date, reminder_version, assignee_scope,
       recipient_user_id, recipient_role, channels_json, status, sent_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?)`,
    taskId,
    stageKey,
    dueDate,
    Number(reminderVersion || 1),
    assigneeScope,
    recipientUserId,
    recipientRole,
    JSON.stringify(channels),
    nowSql
  );
  return Number(res?.changes || 0) > 0;
}

/**
 * Persistent task deadline monitor. Safe against duplicate execution across restarts and concurrent workers.
 */
export async function runTaskRemindersSweep(db, cfg, {
  nowMs = Date.now(),
  sendNotification = null,
  sendEmail = sendMail,
} = {}) {
  const stats = { checked: 0, sent: 0, skippedDuplicates: 0, emailsSent: 0, errors: [] };
  let settings;
  try {
    settings = getReminderSettings(db);
  } catch (err) {
    if (isMissingSchemaError(err)) return stats;
    throw err;
  }
  if (!settings.enabled) return stats;

  let tasks;
  let memberRows = [];
  let users = [];
  try {
    tasks = db.all(
      `SELECT t.id, t.project_id AS projectId, p.name AS projectName, t.title, t.status, t.priority,
              t.assignee_id AS assigneeId, t.due_date AS dueDate, t.created_by AS createdBy,
              t.approval_stage AS approvalStage, t.manager_id AS taskManagerId, t.director_id AS taskDirectorId,
              COALESCE(t.reminder_version, 1) AS reminderVersion
       FROM tasks t
       LEFT JOIN projects p ON p.id = t.project_id
       WHERE t.due_date IS NOT NULL AND t.due_date <> ''
         AND COALESCE(t.status, 'todo') NOT IN ('done', 'cancelled')
         AND COALESCE(t.workflow_status, 'assigned') <> 'archived'
         AND COALESCE(t.approval_stage, 'none') <> 'approved'`
    );
    if (!tasks.length) return stats;
    const taskIds = tasks.map(t => Number(t.id));
    const ph = taskIds.map(() => '?').join(',');
    memberRows = db.all(
      `SELECT task_id AS taskId, user_id AS userId, role FROM task_members WHERE task_id IN (${ph}) AND role = 'coassignee'`,
      ...taskIds
    );
    users = db.all(
      `SELECT u.id, u.name, u.email, u.access, u.active,
              COALESCE(u.preferred_language, '') AS preferredLanguage,
              COALESCE(u.nationality, '') AS nationality,
              u.manager_id AS managerId, u.director_id AS directorId,
              np.enabled AS notifEnabled, np.notify_email AS notifyEmail,
              np.task_reminder_email_allowed AS taskReminderEmailAllowed
       FROM users u
       LEFT JOIN notification_preferences np ON np.user_id = u.id
       WHERE u.active = 1 AND u.deleted_at IS NULL AND COALESCE(u.account_status, 'active') = 'active'`
    );
  } catch (err) {
    if (isMissingSchemaError(err)) return stats;
    throw err;
  }

  const userMap = new Map(users.map(u => [Number(u.id), u]));
  const coByTask = new Map();
  for (const m of memberRows) {
    const tid = Number(m.taskId);
    if (!coByTask.has(tid)) coByTask.set(tid, []);
    coByTask.get(tid).push(Number(m.userId));
  }

  const canSendEmail = Boolean(settings.channelEmail && isMailConfigured(cfg));
  const baseAppUrl = String(cfg?.appOrigin || cfg?.appUrl || '').replace(/\/+$/, '');

  for (const t of tasks) {
    stats.checked++;
    const win = evaluateDeadlineWindow(t.dueDate, nowMs, settings.timezone);
    if (win.state === 'none') continue;

    const assigneeIds = [...new Set([
      ...(t.assigneeId ? [Number(t.assigneeId)] : []),
      ...(coByTask.get(Number(t.id)) || []),
    ])].filter(uid => userMap.has(uid)).sort((a, b) => a - b);

    const assigneeScope = assigneeIds.join(',');
    const responsibleNames = assigneeIds.map(uid => userMap.get(uid)?.name || '').filter(Boolean).join(', ');
    const taskUrl = baseAppUrl ? `${baseAppUrl}/#task/${t.id}` : `/#task/${t.id}`;

    // Determine (stageKey, recipientUserId, recipientRole, notifKey, auditAction, hoursBefore) tuples to emit.
    const dispatches = [];

    if (win.state === 'approaching' || win.state === 'normal') {
      // Find the tightest matching configured advance interval (e.g. [48, 24])
      const sorted = [...settings.intervalsHours].sort((a, b) => a - b); // ascending: [24, 48]
      const matched = sorted.find(h => win.hoursLeft !== null && win.hoursLeft <= h);
      if (matched) {
        const stageKey = `before_${matched}h`;
        for (const uid of assigneeIds) {
          dispatches.push({
            stageKey,
            recipientUserId: uid,
            recipientRole: uid === Number(t.assigneeId) ? 'assignee' : 'coassignee',
            notifKey: 'task_reminder_before',
            auditAction: 'task.reminder_sent',
            hoursBefore: matched,
          });
        }
      }
    } else if (win.state === 'due_today' && settings.notifyDueToday) {
      for (const uid of assigneeIds) {
        dispatches.push({
          stageKey: 'due_today',
          recipientUserId: uid,
          recipientRole: uid === Number(t.assigneeId) ? 'assignee' : 'coassignee',
          notifKey: 'task_reminder_due_today',
          auditAction: 'task.reminder_sent',
          hoursBefore: 0,
        });
      }
      if (settings.notifyManagerOnDue) {
        const mgrIds = new Set();
        for (const uid of assigneeIds) {
          const emp = userMap.get(uid);
          if (emp?.managerId && userMap.has(Number(emp.managerId))) mgrIds.add(Number(emp.managerId));
        }
        if (t.taskManagerId && userMap.has(Number(t.taskManagerId))) mgrIds.add(Number(t.taskManagerId));
        for (const mid of mgrIds) {
          if (assigneeIds.includes(mid)) continue;
          dispatches.push({
            stageKey: 'due_today',
            recipientUserId: mid,
            recipientRole: 'manager',
            notifKey: 'task_reminder_manager_due',
            auditAction: 'task.escalated_manager',
            hoursBefore: 0,
          });
        }
      }
    } else if (win.state === 'overdue') {
      if (settings.notifyOverdueDaily) {
        const dailyKey = `overdue_daily:${win.todayYmd}`;
        for (const uid of assigneeIds) {
          dispatches.push({
            stageKey: dailyKey,
            recipientUserId: uid,
            recipientRole: uid === Number(t.assigneeId) ? 'assignee' : 'coassignee',
            notifKey: 'task_reminder_overdue_employee',
            auditAction: 'task.reminder_sent',
            hoursBefore: 0,
          });
        }
      }
      if (settings.notifyDirectorOnOverdue) {
        const dirIds = new Set(settings.escalationUserIds.filter(uid => userMap.has(uid)));
        for (const uid of assigneeIds) {
          const emp = userMap.get(uid);
          if (emp?.directorId && userMap.has(Number(emp.directorId))) dirIds.add(Number(emp.directorId));
        }
        if (t.taskDirectorId && userMap.has(Number(t.taskDirectorId))) dirIds.add(Number(t.taskDirectorId));
        for (const did of dirIds) {
          dispatches.push({
            stageKey: 'overdue_expired',
            recipientUserId: did,
            recipientRole: 'director',
            notifKey: 'task_reminder_overdue_director',
            auditAction: 'task.escalated_director',
            hoursBefore: 0,
          });
        }
      }
      if (settings.notifyCreatorOnOverdue && t.createdBy && userMap.has(Number(t.createdBy))) {
        const cid = Number(t.createdBy);
        if (!dispatches.some(d => d.recipientUserId === cid && d.stageKey === 'overdue_expired')) {
          dispatches.push({
            stageKey: 'overdue_expired',
            recipientUserId: cid,
            recipientRole: 'creator',
            notifKey: 'task_reminder_overdue_creator',
            auditAction: 'task.escalated_director',
            hoursBefore: 0,
          });
        }
      }
    }

    for (const d of dispatches) {
      const recipient = userMap.get(d.recipientUserId);
      if (!recipient) continue;
      const channels = [];
      if (settings.channelInApp) channels.push('in_app');
      if (settings.channelPush) channels.push('push');
      const emailAllowedByAdmin = recipient.taskReminderEmailAllowed === null
        || recipient.taskReminderEmailAllowed === undefined
        || Boolean(recipient.taskReminderEmailAllowed);
      // Task deadline emails are strictly opt-in per user (separate from in-app/push notifications).
      const wantsEmail = canSendEmail && emailAllowedByAdmin && Boolean(recipient.email) && Boolean(recipient.notifyEmail);
      if (wantsEmail) channels.push('email');
      if (!channels.length) continue;

      const claimed = claimReminderDelivery(db, {
        taskId: Number(t.id),
        stageKey: d.stageKey,
        dueDate: t.dueDate,
        reminderVersion: t.reminderVersion,
        assigneeScope,
        recipientUserId: d.recipientUserId,
        recipientRole: d.recipientRole,
        channels,
      });
      if (!claimed) {
        stats.skippedDuplicates++;
        continue;
      }

      if ((settings.channelInApp || settings.channelPush) && typeof sendNotification === 'function') {
        const displayDue = formatDeadlineDisplay(t.dueDate);
        sendNotification({
          recipientIds: [d.recipientUserId],
          type: win.state === 'overdue' ? 'task_overdue' : 'task_reminder',
          i18n: {
            key: d.notifKey,
            params: {
              title: t.title,
              projectName: t.projectName || '',
              responsibleNames,
              dueDate: displayDue,
              overdueDays: win.overdueDays,
              overdueMinutes: win.overdueMinutes || 0,
              hoursBefore: d.hoursBefore,
            },
          },
          title: t.title,
          taskId: Number(t.id),
          projectId: Number(t.projectId),
          url: `/#task/${t.id}`,
          allowDuplicate: true,
          deliverInApp: settings.channelInApp,
          deliverPush: settings.channelPush,
        });
      }

      if (wantsEmail && typeof sendEmail === 'function') {
        try {
          const lang = recipient.preferredLanguage || recipient.nationality || 'ru';
          const mail = renderTaskReminderEmail(lang, {
            notificationKey: d.notifKey,
            title: t.title,
            projectName: t.projectName || '',
            responsibleNames,
            dueDate: formatDeadlineDisplay(t.dueDate),
            overdueDays: win.overdueDays,
            hoursBefore: d.hoursBefore,
            taskUrl,
          });
          await sendEmail(cfg, { to: recipient.email, subject: mail.subject, text: mail.text });
          stats.emailsSent++;
        } catch (err) {
          stats.errors.push(`email:${d.recipientUserId}:${String(err?.message || 'failed').slice(0, 80)}`);
        }
      }

      if (typeof db.appendAuditLog === 'function') {
        db.appendAuditLog({
          actorUserId: null,
          actorRole: 'system',
          action: d.auditAction,
          targetType: 'task',
          targetId: String(t.id),
          status: 'success',
          details: {
            stageKey: d.stageKey,
            dueDate: t.dueDate,
            recipientUserId: d.recipientUserId,
            recipientRole: d.recipientRole,
            overdueDays: win.overdueDays,
            channels,
          },
        });
      }
      stats.sent++;
    }
  }
  return stats;
}
