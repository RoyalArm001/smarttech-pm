import {
  canAccessProject,
  canEditTask,
  canViewTask,
  isAdminOrAbove,
  isMissingSchemaError,
} from '../auth/rbac.mjs';
import { utcNowSql } from '../db/db.mjs';
import { HttpError, oneOf, pickAllowed, rejectUnknownFields, str } from '../core/validation.mjs';
import { DEFAULT_REMINDER_TIMEZONE, evaluateDeadlineWindow } from './task-reminders.mjs';

export const TASK_WORKFLOW_STATUSES = Object.freeze([
  'assigned',
  'in_progress',
  'submitted',
  'under_review',
  'revision_required',
  'completed',
  'archived',
]);

export const PARTICIPANT_STATUSES = Object.freeze([
  'not_started',
  'in_progress',
  'submitted',
  'revision_required',
  'accepted',
]);

export const ATTACHMENT_CATEGORIES = Object.freeze([
  'reference',
  'result',
  'reviewer',
  'revision',
]);

export const PREDEFINED_ATTACHMENT_TAGS = Object.freeze([
  'contract',
  'commercial_proposal',
  'technical_documentation',
  'invoice',
  'research',
  'drawing',
  'photo',
  'completed_work',
]);

const REVIEW_ACTIONS = ['start_review', 'accept', 'request_revision', 'comment'];
const SOURCE_TYPES = ['direct', 'platform', 'nextcloud', 'google_drive'];

export function deriveWorkflowStatus(task) {
  if (!task) return 'assigned';
  const raw = String(task.workflowStatus || '').trim();
  if (raw && TASK_WORKFLOW_STATUSES.includes(raw)) {
    if (task.status === 'cancelled' && raw !== 'archived') return 'archived';
    if (task.status === 'done' && !['completed', 'archived'].includes(raw)) return 'completed';
    return raw;
  }
  if (task.status === 'cancelled') return 'archived';
  if (task.status === 'done' || task.approvalStage === 'approved') return 'completed';
  if (task.approvalStage === 'rejected') return 'revision_required';
  if (task.status === 'review' || ['manager_review', 'director_review'].includes(task.approvalStage || 'none')) {
    return 'under_review';
  }
  if (task.status === 'progress') return 'in_progress';
  return 'assigned';
}

export function mapWorkflowToLegacyStatus(workflowStatus) {
  switch (workflowStatus) {
    case 'assigned': return 'todo';
    case 'in_progress': return 'progress';
    case 'submitted': return 'review';
    case 'under_review': return 'review';
    case 'revision_required': return 'progress';
    case 'completed': return 'done';
    case 'archived': return 'cancelled';
    default: return 'todo';
  }
}

function safeJsonArray(raw) {
  try {
    const parsed = JSON.parse(String(raw || '[]'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function normalizeAttachmentTags(raw) {
  if (raw === undefined || raw === null) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(',');
  const seen = new Set();
  const out = [];
  for (const entry of arr) {
    const clean = String(entry || '').replace(/[\r\n\t\x00-\x1f]/g, ' ').trim().slice(0, 32);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

export function computeProgressSummary(participants = []) {
  const summary = {
    totalResponsible: 0,
    notStarted: 0,
    inProgress: 0,
    submitted: 0,
    accepted: 0,
    revisionRequired: 0,
  };
  for (const p of participants) {
    if (p.role !== 'assignee' && p.role !== 'coassignee') continue;
    summary.totalResponsible++;
    switch (p.status) {
      case 'in_progress': summary.inProgress++; break;
      case 'submitted': summary.submitted++; break;
      case 'accepted': summary.accepted++; break;
      case 'revision_required': summary.revisionRequired++; break;
      default: summary.notStarted++; break;
    }
  }
  return summary;
}

function computeAggregateWorkflowStatus(task, summary) {
  if (task.status === 'cancelled' || task.workflowStatus === 'archived') return 'archived';
  if (task.status === 'done' || task.approvalStage === 'approved') return 'completed';
  if (['manager_review', 'director_review'].includes(task.approvalStage || 'none')) return 'under_review';
  if (task.approvalStage === 'rejected') return 'revision_required';
  if (summary.totalResponsible === 0) return deriveWorkflowStatus(task);
  if (summary.revisionRequired > 0) return 'revision_required';
  if (summary.accepted === summary.totalResponsible) return 'under_review';
  if (summary.submitted > 0 && summary.notStarted === 0 && summary.inProgress === 0) return 'submitted';
  if (summary.submitted > 0 || summary.inProgress > 0 || summary.accepted > 0) return 'in_progress';
  return 'assigned';
}

function isResponsibleUser(task, userId) {
  if (!task || !userId) return false;
  return Number(task.assigneeId) === Number(userId) || (task.coassignees || []).map(Number).includes(Number(userId));
}

function getEffectiveReviewerId(task) {
  if (task.reviewerId) return Number(task.reviewerId);
  if (task.managerId) return Number(task.managerId);
  if (task.createdBy) return Number(task.createdBy);
  return null;
}

function canReviewTask(workDb, user, task) {
  if (!user || !task) return false;
  if (isAdminOrAbove(user)) return true;
  const uid = Number(user.id);
  if (Number(task.reviewerId || 0) === uid) return true;
  if (Number(task.managerId || 0) === uid) return true;
  if (Number(task.directorId || 0) === uid) return true;
  if (Number(task.createdBy || 0) === uid) return true;
  if (user.access === 'manager' && canAccessProject(workDb, user, task.projectId)) return true;
  return false;
}

function canManageParticipants(workDb, user, task) {
  if (!user || !task) return false;
  if (isAdminOrAbove(user)) return true;
  const uid = Number(user.id);
  if (Number(task.createdBy || 0) === uid) return true;
  if (Number(task.reviewerId || 0) === uid) return true;
  if (user.access === 'manager' && canAccessProject(workDb, user, task.projectId)) return true;
  return false;
}

function canEditConfig(workDb, user, task) {
  if (!user || !task) return false;
  if (isAdminOrAbove(user)) return true;
  const uid = Number(user.id);
  if (Number(task.createdBy || 0) === uid) return true;
  if (user.access === 'manager' && canAccessProject(workDb, user, task.projectId)) return true;
  return false;
}

function inPlaceholders(list) {
  return list.map(() => '?').join(',');
}

export function registerTaskWorkflowRoutes(route, ctx) {
  const {
    db,
    workDb,
    getTaskOrThrow,
    listTaskAttachments,
    listTaskChecklist,
    sendTaskNotifications,
    saveTaskMembers,
    bumpTaskReminderVersion,
  } = ctx;

  function recordWorkflowEvent({
    taskId,
    actorUserId = null,
    targetUserId = null,
    submissionId = null,
    eventType,
    fromStatus = '',
    toStatus = '',
    note = '',
    details = {},
    nowSql = utcNowSql(),
  }) {
    try {
      workDb.run(
        `INSERT INTO task_workflow_events (
           task_id, actor_user_id, target_user_id, submission_id,
           event_type, from_status, to_status, note, details_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        taskId,
        actorUserId || null,
        targetUserId || null,
        submissionId || null,
        String(eventType || 'updated').slice(0, 48),
        String(fromStatus || '').slice(0, 32),
        String(toStatus || '').slice(0, 32),
        String(note || '').slice(0, 2000),
        JSON.stringify(details || {}),
        nowSql
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
  }

  function fetchUserMap(userIds = []) {
    const ids = [...new Set(userIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
    const map = new Map();
    if (!ids.length) return map;
    const ph = inPlaceholders(ids);
    let rows = [];
    try {
      rows = workDb.all(
        `SELECT u.id, u.name, u.title, u.access, u.active,
                COALESCE(NULLIF(d.name, ''), u.department, '') AS department,
                COALESCE(ua.version, 0) AS avatarVersion
         FROM users u
         LEFT JOIN departments d ON d.id = u.department_id
         LEFT JOIN user_avatars ua ON ua.user_id = u.id
         WHERE u.id IN (${ph})`,
        ...ids
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      rows = workDb.all(
        `SELECT u.id, u.name, u.title, u.access, u.active, COALESCE(u.department, '') AS department
         FROM users u WHERE u.id IN (${ph})`,
        ...ids
      );
    }
    for (const r of rows) {
      map.set(Number(r.id), {
        id: Number(r.id),
        name: r.name,
        title: r.title || '',
        department: r.department || '',
        access: r.access || 'employee',
        active: Boolean(r.active),
        avatarVersion: Number(r.avatarVersion || 0),
      });
    }
    return map;
  }

  function defaultParticipantStatusForTask(task) {
    if (task.status === 'done' || task.approvalStage === 'approved') return 'accepted';
    if (task.approvalStage === 'rejected') return 'revision_required';
    if (task.status === 'review') return 'submitted';
    if (task.status === 'progress') return 'in_progress';
    return 'not_started';
  }

  /**
   * Ensures every responsible employee (`assignee` + `coassignee`, NEVER `watcher`) has a row
   * in `task_participant_progress`. Safe & idempotent for legacy pre-029 tasks.
   */
  function syncParticipantProgressRows(task, { removeNonResponsible = false } = {}) {
    const expected = new Map();
    if (task.assigneeId) expected.set(Number(task.assigneeId), 'assignee');
    for (const cid of (task.coassignees || [])) {
      const n = Number(cid);
      if (n > 0 && !expected.has(n)) expected.set(n, 'coassignee');
    }
    const nowSql = utcNowSql();
    const defStatus = defaultParticipantStatusForTask(task);
    try {
      const existing = workDb.all('SELECT * FROM task_participant_progress WHERE task_id = ?', task.id);
      const existingMap = new Map(existing.map(r => [Number(r.user_id), r]));
      for (const [uid, role] of expected.entries()) {
        const cur = existingMap.get(uid);
        if (!cur) {
          workDb.run(
            `INSERT INTO task_participant_progress (task_id, user_id, role, status, started_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            task.id,
            uid,
            role,
            defStatus,
            ['in_progress', 'submitted', 'accepted'].includes(defStatus) ? (task.startedAt || task.updatedAt || nowSql) : null,
            nowSql
          );
        } else if (cur.role !== role) {
          workDb.run(
            'UPDATE task_participant_progress SET role = ?, updated_at = ? WHERE task_id = ? AND user_id = ?',
            role, nowSql, task.id, uid
          );
        }
      }
      if (removeNonResponsible) {
        for (const r of existing) {
          const uid = Number(r.user_id);
          if (!expected.has(uid)) {
            workDb.run('DELETE FROM task_participant_progress WHERE task_id = ? AND user_id = ?', task.id, uid);
          }
        }
      }
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
  }

  function loadParticipantRows(task, currentUserId, canSeeDraftForAll = false) {
    let rows = [];
    try {
      rows = workDb.all('SELECT * FROM task_participant_progress WHERE task_id = ?', task.id);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    const rowMap = new Map(rows.map(r => [Number(r.user_id), r]));
    const orderedIds = [];
    if (task.assigneeId) orderedIds.push({ userId: Number(task.assigneeId), role: 'assignee' });
    for (const cid of (task.coassignees || [])) {
      const n = Number(cid);
      if (n > 0 && !orderedIds.some(x => x.userId === n)) {
        orderedIds.push({ userId: n, role: 'coassignee' });
      }
    }
    const allUserIds = [
      ...orderedIds.map(x => x.userId),
      ...rows.map(r => Number(r.reviewed_by || 0)),
      ...(task.watchers || []).map(Number),
      Number(task.createdBy || 0),
      Number(task.reviewerId || 0),
      Number(task.managerId || 0),
      Number(task.directorId || 0),
    ];
    const userMap = fetchUserMap(allUserIds);

    const subCountMap = new Map();
    try {
      for (const s of workDb.all('SELECT user_id AS uid, COUNT(*) AS n FROM task_submissions WHERE task_id = ? GROUP BY user_id', task.id)) {
        if (s.uid) subCountMap.set(Number(s.uid), Number(s.n || 0));
      }
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    const responsible = orderedIds.map(({ userId, role }) => {
      const r = rowMap.get(userId);
      const u = userMap.get(userId) || { id: userId, name: `ID ${userId}`, title: '', department: '', access: 'employee', active: false, avatarVersion: 0 };
      const status = r?.status || defaultParticipantStatusForTask(task);
      const revBy = r?.reviewed_by ? Number(r.reviewed_by) : null;
      return {
        userId,
        role,
        name: u.name,
        title: u.title,
        department: u.department,
        access: u.access,
        active: u.active,
        avatarVersion: u.avatarVersion,
        status,
        startedAt: r?.started_at || null,
        submittedAt: r?.submitted_at || null,
        reviewedAt: r?.reviewed_at || null,
        reviewedBy: revBy,
        reviewedByName: revBy ? (userMap.get(revBy)?.name || '') : '',
        draftNote: (Number(currentUserId) === userId || canSeeDraftForAll) ? (Number(currentUserId) === userId ? (r?.draft_note || '') : '') : '',
        submissionNote: r?.submission_note || '',
        revisionNote: r?.revision_note || '',
        revisionCount: Number(r?.revision_count || 0),
        submissionsCount: subCountMap.get(userId) || 0,
        updatedAt: r?.updated_at || null,
      };
    });

    const observers = (task.watchers || [])
      .map(Number)
      .filter(n => n > 0 && !orderedIds.some(x => x.userId === n))
      .map(userId => {
        const u = userMap.get(userId) || { id: userId, name: `ID ${userId}`, title: '', department: '', access: 'employee', active: false, avatarVersion: 0 };
        return {
          userId,
          role: 'watcher',
          name: u.name,
          title: u.title,
          department: u.department,
          access: u.access,
          active: u.active,
          avatarVersion: u.avatarVersion,
        };
      });

    return { responsible, observers, userMap };
  }

  function loadAttachmentMetaRows(taskId) {
    try {
      return workDb.all('SELECT * FROM task_attachment_meta WHERE task_id = ? ORDER BY id DESC', taskId);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      return [];
    }
  }

  function buildEnrichedAttachments(task, responsibleList, userMap, { q = '', tag = '', category = '', uploaderId = 0 } = {}) {
    const raw = listTaskAttachments(task.id);
    const flat = [
      ...(raw.directFiles || []),
      ...(raw.platformLinks || []),
      ...(raw.nextcloud || []),
      ...(raw.googleDrive || []),
    ];
    const metaRows = loadAttachmentMetaRows(task.id);
    const metaByKey = new Map();
    const customTags = new Set(PREDEFINED_ATTACHMENT_TAGS);
    for (const m of metaRows) {
      const key = m.source_type === 'direct'
        ? `direct:${Number(m.file_id || 0)}`
        : (m.link_id ? `${m.source_type}:link:${Number(m.link_id)}` : `${m.source_type}:file:${Number(m.file_id || 0)}`);
      if (!metaByKey.has(key)) metaByKey.set(key, m);
      for (const tg of safeJsonArray(m.tags_json)) {
        if (tg) customTags.add(String(tg));
      }
    }

    const extraUserIds = flat
      .map(it => Number(it.attachedBy || it.ownerId || 0))
      .filter(n => n > 0 && !userMap.has(n));
    if (extraUserIds.length) {
      for (const [uid, info] of fetchUserMap(extraUserIds).entries()) {
        userMap.set(uid, info);
      }
    }

    const statusByUser = new Map(responsibleList.map(r => [Number(r.userId), r]));
    const reviewerIds = new Set([Number(task.reviewerId || 0), Number(task.managerId || 0), Number(task.directorId || 0)].filter(Boolean));
    const creatorId = Number(task.createdBy || 0);

    const enriched = flat.map(item => {
      const src = item.source || 'direct';
      const key = src === 'direct'
        ? `direct:${Number(item.fileId || item.id || 0)}`
        : (item.linkId ? `${src}:link:${Number(item.linkId)}` : `${src}:file:${Number(item.fileId || item.id || 0)}`);
      const m = metaByKey.get(key) || null;
      const upId = Number(m?.uploader_user_id || item.attachedBy || item.ownerId || 0);
      const u = upId ? userMap.get(upId) : null;
      const pInfo = upId ? statusByUser.get(upId) : null;
      let inferredCat = 'reference';
      if (m?.category && ATTACHMENT_CATEGORIES.includes(m.category)) {
        inferredCat = m.category;
      } else if (pInfo && pInfo.status !== 'not_started') {
        inferredCat = 'result';
      } else if (upId && upId === creatorId && !pInfo) {
        inferredCat = 'reference';
      } else if (upId && reviewerIds.has(upId) && !pInfo) {
        inferredCat = 'reviewer';
      }
      const tags = m ? normalizeAttachmentTags(safeJsonArray(m.tags_json)) : [];
      return {
        ...item,
        uploaderUserId: upId || null,
        uploaderName: u?.name || item.attachedByName || item.ownerName || (upId ? `ID ${upId}` : '—'),
        uploaderAvatarVersion: u?.avatarVersion || 0,
        meta: {
          id: m ? Number(m.id) : null,
          title: m?.title || '',
          description: m?.description || '',
          tags,
          comment: m?.comment || '',
          category: inferredCat,
          submissionId: m?.submission_id ? Number(m.submission_id) : null,
          updatedAt: m?.updated_at || null,
        },
      };
    });

    const qLower = String(q || '').trim().toLowerCase();
    const tagLower = String(tag || '').trim().toLowerCase();
    const catFilter = String(category || '').trim().toLowerCase();
    const upFilter = Number(uploaderId || 0);

    const filtered = enriched.filter(it => {
      if (upFilter > 0 && Number(it.uploaderUserId || 0) !== upFilter) return false;
      if (catFilter && ATTACHMENT_CATEGORIES.includes(catFilter) && it.meta.category !== catFilter) return false;
      if (tagLower && !it.meta.tags.some(t => t.toLowerCase() === tagLower)) return false;
      if (qLower) {
        const hay = `${it.name} ${it.meta.title} ${it.meta.description} ${it.meta.comment} ${it.meta.tags.join(' ')} ${it.uploaderName}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    // Group strictly by uploader EMPLOYEE ID (never name!)
    const groupMap = new Map();
    for (const it of filtered) {
      const gid = String(it.uploaderUserId || 0);
      if (!groupMap.has(gid)) {
        const pInfo = it.uploaderUserId ? statusByUser.get(it.uploaderUserId) : null;
        const u = it.uploaderUserId ? userMap.get(it.uploaderUserId) : null;
        let roleHint = 'reference';
        if (pInfo) roleHint = pInfo.role;
        else if (it.uploaderUserId === creatorId) roleHint = 'creator';
        else if (reviewerIds.has(it.uploaderUserId)) roleHint = 'reviewer';
        else if ((task.watchers || []).map(Number).includes(it.uploaderUserId)) roleHint = 'watcher';
        groupMap.set(gid, {
          userId: it.uploaderUserId || 0,
          name: it.uploaderName,
          title: u?.title || '',
          department: u?.department || '',
          avatarVersion: it.uploaderAvatarVersion || 0,
          roleHint,
          individualStatus: pInfo?.status || null,
          latestSubmissionAt: pInfo?.submittedAt || null,
          submissionComment: pInfo?.submissionNote || '',
          fileCount: 0,
          sections: { reference: [], result: [], reviewer: [], revision: [] },
          items: [],
        });
      }
      const g = groupMap.get(gid);
      g.fileCount++;
      g.items.push(it);
      const secKey = g.sections[it.meta.category] ? it.meta.category : 'reference';
      g.sections[secKey].push(it);
    }

    const groups = [...groupMap.values()].sort((a, b) => {
      const order = { assignee: 0, coassignee: 1, reviewer: 2, creator: 3, reference: 4, watcher: 5 };
      const diff = (order[a.roleHint] ?? 9) - (order[b.roleHint] ?? 9);
      if (diff !== 0) return diff;
      return a.userId - b.userId;
    });

    return {
      totalCount: enriched.length,
      filteredCount: filtered.length,
      items: filtered,
      groups,
      reference: filtered.filter(i => i.meta.category === 'reference'),
      reviewerFiles: filtered.filter(i => i.meta.category === 'reviewer'),
      availableTags: [...customTags],
    };
  }

  function loadSubmissions(taskId, userMap) {
    let rows = [];
    try {
      rows = workDb.all('SELECT * FROM task_submissions WHERE task_id = ? ORDER BY id DESC', taskId);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    const extraIds = [];
    for (const r of rows) {
      if (r.user_id && !userMap.has(Number(r.user_id))) extraIds.push(Number(r.user_id));
      if (r.reviewer_id && !userMap.has(Number(r.reviewer_id))) extraIds.push(Number(r.reviewer_id));
    }
    if (extraIds.length) {
      for (const [uid, info] of fetchUserMap(extraIds).entries()) userMap.set(uid, info);
    }
    return rows.map(r => {
      const uid = r.user_id ? Number(r.user_id) : null;
      const revId = r.reviewer_id ? Number(r.reviewer_id) : null;
      const u = uid ? userMap.get(uid) : null;
      const rev = revId ? userMap.get(revId) : null;
      return {
        id: Number(r.id),
        taskId: Number(r.task_id),
        userId: uid,
        userName: u?.name || (uid ? `ID ${uid}` : '—'),
        userAvatarVersion: u?.avatarVersion || 0,
        submissionNumber: Number(r.submission_number || 1),
        status: r.status || 'submitted',
        note: r.note || '',
        fileIds: safeJsonArray(r.file_ids_json).map(Number).filter(Boolean),
        linkIds: safeJsonArray(r.link_ids_json).map(Number).filter(Boolean),
        reviewerId: revId,
        reviewerName: rev?.name || '',
        reviewNote: r.review_note || '',
        submittedAt: r.submitted_at,
        reviewedAt: r.reviewed_at || null,
      };
    });
  }

  function loadWorkflowActivity(task, userMap) {
    let wfRows = [];
    try {
      wfRows = workDb.all('SELECT * FROM task_workflow_events WHERE task_id = ? ORDER BY id DESC LIMIT 120', task.id);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    let auditRows = [];
    try {
      auditRows = db.all(
        `SELECT id, ts, actor_user_id AS actorUserId, action, details_json AS detailsJson
         FROM audit_logs
         WHERE target_type = 'task' AND target_id = ?
         ORDER BY id DESC LIMIT 80`,
        String(task.id)
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    const extraIds = [
      ...wfRows.flatMap(r => [Number(r.actor_user_id || 0), Number(r.target_user_id || 0)]),
      ...auditRows.map(r => Number(r.actorUserId || 0)),
    ].filter(n => n > 0 && !userMap.has(n));
    if (extraIds.length) {
      for (const [uid, info] of fetchUserMap(extraIds).entries()) userMap.set(uid, info);
    }

    const items = wfRows.map(r => {
      let details = {};
      try { details = r.details_json ? JSON.parse(r.details_json) : {}; } catch { details = {}; }
      const aid = r.actor_user_id ? Number(r.actor_user_id) : null;
      const tid = r.target_user_id ? Number(r.target_user_id) : null;
      return {
        id: `wf:${r.id}`,
        source: 'workflow',
        action: r.event_type,
        actorId: aid,
        actorName: aid ? (userMap.get(aid)?.name || `ID ${aid}`) : 'Система',
        targetUserId: tid,
        targetUserName: tid ? (userMap.get(tid)?.name || `ID ${tid}`) : '',
        submissionId: r.submission_id ? Number(r.submission_id) : null,
        fromStatus: r.from_status || '',
        toStatus: r.to_status || '',
        note: r.note || '',
        createdAt: r.created_at,
        details,
      };
    });

    const wfCovered = new Set([
      'task.auto_started', 'task.work_submitted', 'task.work_accepted', 'task.revision_requested',
      'task.review_comment', 'task.completed', 'task.reopened', 'task.archived',
    ]);
    for (const r of auditRows) {
      if (/_idor_denied$/i.test(String(r.action || '')) || /_denied$/i.test(String(r.action || ''))) continue;
      if (wfCovered.has(r.action) && wfRows.length > 0) continue;
      let details = {};
      try { details = r.detailsJson ? JSON.parse(r.detailsJson) : {}; } catch { details = {}; }
      const aid = r.actorUserId ? Number(r.actorUserId) : null;
      items.push({
        id: `aud:${r.id}`,
        source: 'audit',
        action: r.action,
        actorId: aid,
        actorName: aid ? (userMap.get(aid)?.name || `ID ${aid}`) : 'Система',
        targetUserId: null,
        targetUserName: '',
        submissionId: null,
        fromStatus: details.fromStatus || details.fromStage || '',
        toStatus: details.toStatus || details.toStage || '',
        note: details.note || '',
        createdAt: r.ts,
        details,
      });
    }

    if (task.createdAt && !items.some(e => e.action === 'task.created' || e.action === 'task_created')) {
      items.push({
        id: 'init:created',
        source: 'audit',
        action: 'task.created',
        actorId: task.createdBy,
        actorName: task.createdBy ? (userMap.get(Number(task.createdBy))?.name || '—') : '—',
        targetUserId: null,
        targetUserName: '',
        submissionId: null,
        fromStatus: '',
        toStatus: 'assigned',
        note: '',
        createdAt: task.createdAt,
        details: {},
      });
    }

    items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || String(b.id).localeCompare(String(a.id)));
    return items;
  }

  function updateTaskWorkflowStatus(task, nextWorkflowStatus, { syncLegacy = true, nowSql = utcNowSql(), markStarted = false, markSubmitted = false, markArchived = false } = {}) {
    const legacy = syncLegacy ? mapWorkflowToLegacyStatus(nextWorkflowStatus) : task.status;
    try {
      workDb.run(
        `UPDATE tasks SET
           workflow_status = ?,
           status = ?,
           started_at = CASE WHEN ? = 1 THEN COALESCE(started_at, ?) ELSE started_at END,
           submitted_at = CASE WHEN ? = 1 THEN ? ELSE submitted_at END,
           archived_at = CASE WHEN ? = 1 THEN ? ELSE archived_at END,
           updated_at = ?
         WHERE id = ?`,
        nextWorkflowStatus,
        legacy,
        markStarted ? 1 : 0, nowSql,
        markSubmitted ? 1 : 0, nowSql,
        markArchived ? 1 : 0, nowSql,
        nowSql,
        task.id
      );
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
      if (syncLegacy) {
        workDb.run('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?', legacy, nowSql, task.id);
      }
    }
    return { workflowStatus: nextWorkflowStatus, status: legacy };
  }

  function buildWorkspacePayload(user, task, filter = {}) {
    syncParticipantProgressRows(task, { removeNonResponsible: false });
    const canSeeAll = canReviewTask(workDb, user, task);
    const { responsible, observers, userMap } = loadParticipantRows(task, user.id, canSeeAll);
    const summary = computeProgressSummary(responsible);
    const attachments = buildEnrichedAttachments(task, responsible, userMap, filter);
    const submissions = loadSubmissions(task.id, userMap);
    const activity = loadWorkflowActivity(task, userMap);
    const checklist = listTaskChecklist(task.id);
    const proj = workDb.get('SELECT id, name, owner_id AS ownerId FROM projects WHERE id = ?', task.projectId);
    let commentCount = 0;
    try {
      commentCount = Number(workDb.get('SELECT COUNT(*) AS n FROM comments WHERE task_id = ?', task.id)?.n || 0);
    } catch { /* ignore */ }

    const remTzRow = (() => {
      try { return workDb.get('SELECT timezone FROM reminder_settings WHERE id = 1'); } catch { return null; }
    })();
    const reminderTimezone = remTzRow?.timezone || DEFAULT_REMINDER_TIMEZONE;
    const deadlineWin = task.due && !['done', 'cancelled'].includes(task.status) && task.approvalStage !== 'approved'
      ? evaluateDeadlineWindow(task.due, Date.now(), reminderTimezone)
      : { state: 'none', overdueDays: 0, overdueMinutes: 0, hoursLeft: null, hasTime: false };

    const myProgress = responsible.find(p => Number(p.userId) === Number(user.id)) || null;
    const isResp = Boolean(myProgress);
    const isObs = observers.some(o => Number(o.userId) === Number(user.id)) && !isResp && !canSeeAll;
    const wfStatus = deriveWorkflowStatus(task);
    const effectiveReviewerId = getEffectiveReviewerId(task);
    const creatorInfo = task.createdBy ? (userMap.get(Number(task.createdBy)) || { id: Number(task.createdBy), name: `ID ${task.createdBy}`, avatarVersion: 0 }) : null;
    const reviewerInfo = effectiveReviewerId ? (userMap.get(effectiveReviewerId) || { id: effectiveReviewerId, name: `ID ${effectiveReviewerId}`, avatarVersion: 0 }) : null;

    const isArchived = task.status === 'done' || task.status === 'cancelled' || task.approvalStage === 'approved' || wfStatus === 'archived';
    const inApproval = ['manager_review', 'director_review'].includes(task.approvalStage || 'none');

    let myRole = 'viewer';
    if (myProgress?.role === 'assignee') myRole = 'assignee';
    else if (myProgress?.role === 'coassignee') myRole = 'coassignee';
    else if (canSeeAll && Number(task.createdBy) === Number(user.id)) myRole = 'creator';
    else if (canSeeAll) myRole = 'reviewer';
    else if (isObs) myRole = 'observer';

    return {
      task: {
        ...task,
        workflowStatus: wfStatus,
        projectName: proj?.name || '',
        instructions: task.instructions || '',
        reviewerId: task.reviewerId || null,
        effectiveReviewerId,
        deadlineState: deadlineWin.state,
        overdueDays: deadlineWin.overdueDays,
        overdueMinutes: deadlineWin.overdueMinutes || 0,
        hoursLeft: deadlineWin.hoursLeft,
        reminderTimezone,
      },
      permissions: {
        myRole,
        isResponsible: isResp,
        isObserver: isObs,
        canEditTask: canEditTask(workDb, user, task),
        canEditConfig: canEditConfig(workDb, user, task),
        canManageParticipants: canManageParticipants(workDb, user, task),
        canReview: canSeeAll,
        canSubmit: isResp && !isArchived,
        canStart: isResp && !isArchived && myProgress?.status === 'not_started',
        canComplete: canEditTask(workDb, user, task) && !isArchived && !inApproval,
        canArchive: canEditConfig(workDb, user, task) && wfStatus !== 'archived',
        canReopen: isArchived && (isAdminOrAbove(user) || (user.access === 'manager' && canAccessProject(workDb, user, task.projectId)) || Number(proj?.ownerId || 0) === Number(user.id) || Number(task.createdBy || 0) === Number(user.id)),
        canAttachFiles: user.access !== 'hr' || Boolean(user.hasCustomPermissions),
        inApprovalStage: inApproval,
      },
      myProgress,
      participants: {
        creator: creatorInfo,
        reviewer: reviewerInfo ? { ...reviewerInfo, isFallback: !task.reviewerId } : null,
        responsible,
        observers,
      },
      progressSummary: summary,
      reviewQueue: responsible.filter(p => p.status === 'submitted'),
      submissions,
      attachments,
      checklist,
      commentCount,
      activity,
      predefinedTags: PREDEFINED_ATTACHMENT_TAGS,
    };
  }

  function transitionResponsibleToInProgress(task, user, { trigger = 'auto_open', ip = '', userAgent = '' } = {}) {
    if (!isResponsibleUser(task, user.id)) {
      return { transitioned: false, reason: 'not_responsible' };
    }
    if (['done', 'cancelled'].includes(task.status) || task.approvalStage === 'approved') {
      return { transitioned: false, reason: 'terminal_task' };
    }
    syncParticipantProgressRows(task, { removeNonResponsible: false });
    let row = null;
    try {
      row = workDb.get('SELECT * FROM task_participant_progress WHERE task_id = ? AND user_id = ?', task.id, user.id);
    } catch (err) {
      if (isMissingSchemaError(err)) return { transitioned: false, reason: 'schema_missing' };
      throw err;
    }
    if (!row) return { transitioned: false, reason: 'no_row' };
    const allowFrom = trigger === 'manual_start' ? ['not_started', 'revision_required'] : ['not_started'];
    if (!allowFrom.includes(row.status)) {
      return { transitioned: false, reason: 'already_started', status: row.status };
    }

    const nowSql = utcNowSql();
    const prevPartStatus = row.status;
    const prevWf = deriveWorkflowStatus(task);
    workDb.run(
      `UPDATE task_participant_progress
       SET status = 'in_progress', started_at = COALESCE(started_at, ?), updated_at = ?
       WHERE task_id = ? AND user_id = ?`,
      nowSql, nowSql, task.id, user.id
    );
    if (prevWf === 'assigned' || (trigger === 'manual_start' && prevWf === 'revision_required' && task.status !== 'review')) {
      updateTaskWorkflowStatus(task, 'in_progress', {
        syncLegacy: task.status === 'todo',
        nowSql,
        markStarted: true,
      });
    } else if (!task.startedAt) {
      try {
        workDb.run('UPDATE tasks SET started_at = COALESCE(started_at, ?) WHERE id = ?', nowSql, task.id);
      } catch { /* ignore */ }
    }
    const eventType = trigger === 'auto_open' ? 'lifecycle_auto_started' : 'work_started';
    recordWorkflowEvent({
      taskId: task.id,
      actorUserId: user.id,
      targetUserId: user.id,
      eventType,
      fromStatus: prevPartStatus,
      toStatus: 'in_progress',
      details: { trigger, taskFromWorkflow: prevWf },
      nowSql,
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'task.auto_started',
      targetType: 'task',
      targetId: task.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { trigger, fromStatus: prevPartStatus, toStatus: 'in_progress' },
    });
    return { transitioned: true, fromStatus: prevPartStatus, toStatus: 'in_progress', startedAt: row.started_at || nowSql };
  }

  /* ==================== Routes ==================== */

  route('GET', '/api/tasks/:id/workspace', {}, ({ user, params, url, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task_workspace.read_idor_denied',
        targetType: 'task',
        targetId: params.id,
        status: 'denied',
        ipAddress: ip,
        userAgent,
      });
      throw new HttpError(403, 'Нет доступа к этой задаче');
    }
    return buildWorkspacePayload(user, task, {
      q: url.searchParams.get('attQ') || '',
      tag: url.searchParams.get('attTag') || '',
      category: url.searchParams.get('attCategory') || '',
      uploaderId: Number(url.searchParams.get('attUploaderId') || 0),
    });
  });

  route('POST', '/api/tasks/:id/open', {}, ({ user, params, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      throw new HttpError(403, 'Нет доступа к этой задаче');
    }
    // Only an explicit intentional open by the responsible employee transitions their assignment to In Progress.
    // Creator, admin, reviewer, and observer opens NEVER mutate status.
    const res = transitionResponsibleToInProgress(task, user, { trigger: 'auto_open', ip, userAgent });
    const freshTask = res.transitioned ? getTaskOrThrow(task.id) : task;
    return {
      ok: true,
      transitioned: res.transitioned,
      reason: res.reason || '',
      task: freshTask,
    };
  });

  route('POST', '/api/tasks/:id/start', {}, ({ user, params, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      throw new HttpError(403, 'Нет доступа к этой задаче');
    }
    if (!isResponsibleUser(task, user.id)) {
      throw new HttpError(403, 'Начать работу может только назначенный ответственный или соисполнитель');
    }
    const res = transitionResponsibleToInProgress(task, user, { trigger: 'manual_start', ip, userAgent });
    const fresh = getTaskOrThrow(task.id);
    return { ok: true, transitioned: res.transitioned, workspace: buildWorkspacePayload(user, fresh) };
  });

  route('PUT', '/api/tasks/:id/draft', {}, ({ user, params, body }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      throw new HttpError(403, 'Нет доступа к этой задаче');
    }
    if (!isResponsibleUser(task, user.id)) {
      throw new HttpError(403, 'Сохранять черновик результата может только ответственный или соисполнитель');
    }
    rejectUnknownFields(body || {}, ['draftNote']);
    const draftNote = str(body?.draftNote ?? '', 'Черновик результата', { max: 10000 });
    syncParticipantProgressRows(task, { removeNonResponsible: false });
    const nowSql = utcNowSql();
    workDb.run(
      'UPDATE task_participant_progress SET draft_note = ?, updated_at = ? WHERE task_id = ? AND user_id = ?',
      draftNote, nowSql, task.id, user.id
    );
    return { ok: true, draftNote, updatedAt: nowSql };
  });

  route('POST', '/api/tasks/:id/submit', {}, ({ user, params, body, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      throw new HttpError(403, 'Нет доступа к этой задаче');
    }
    if (!isResponsibleUser(task, user.id)) {
      throw new HttpError(403, 'Отправлять работу на проверку может только ответственный или соисполнитель');
    }
    if (['done', 'cancelled'].includes(task.status) || task.approvalStage === 'approved') {
      throw new HttpError(409, 'Задача уже завершена или архивирована');
    }
    const allowed = ['note', 'fileIds', 'linkIds', 'idempotencyKey'];
    rejectUnknownFields(body || {}, allowed);
    const clean = pickAllowed(body || {}, allowed);
    const note = clean.note !== undefined ? str(clean.note, 'Комментарий к сдаче работы', { max: 10000 }) : '';
    const idempotencyKey = clean.idempotencyKey
      ? String(clean.idempotencyKey).trim().slice(0, 128)
      : null;

    syncParticipantProgressRows(task, { removeNonResponsible: false });

    if (idempotencyKey) {
      const existingSub = workDb.get(
        'SELECT * FROM task_submissions WHERE task_id = ? AND user_id = ? AND idempotency_key = ? LIMIT 1',
        task.id, user.id, idempotencyKey
      );
      if (existingSub) {
        return {
          ok: true,
          alreadySubmitted: true,
          submissionId: Number(existingSub.id),
          workspace: buildWorkspacePayload(user, getTaskOrThrow(task.id)),
        };
      }
    }

    // Also guard against accidental rapid double-click (identical note within 3 seconds while already submitted)
    const curProg = workDb.get('SELECT * FROM task_participant_progress WHERE task_id = ? AND user_id = ?', task.id, user.id);
    const prevStatus = curProg?.status || 'not_started';
    const isResubmit = prevStatus === 'revision_required' || Number(curProg?.revision_count || 0) > 0;
    const nowSql = utcNowSql();

    // Resolve valid attached fileIds / linkIds belonging strictly to THIS task (never duplicating files!)
    const taskAtts = listTaskAttachments(task.id);
    const validFileIds = new Set([
      ...(taskAtts.directFiles || []).map(f => Number(f.fileId || f.id)),
      ...(taskAtts.platformLinks || []).map(f => Number(f.fileId || 0)),
    ].filter(n => n > 0));
    const validLinkIds = new Set([
      ...(taskAtts.platformLinks || []).map(l => Number(l.linkId || l.id)),
      ...(taskAtts.nextcloud || []).map(l => Number(l.linkId || l.id)),
      ...(taskAtts.googleDrive || []).map(l => Number(l.linkId || l.id)),
    ].filter(n => n > 0));

    const fileIds = Array.isArray(clean.fileIds)
      ? [...new Set(clean.fileIds.map(Number).filter(n => validFileIds.has(n)))]
      : [];
    const linkIds = Array.isArray(clean.linkIds)
      ? [...new Set(clean.linkIds.map(Number).filter(n => validLinkIds.has(n)))]
      : [];

    const maxRow = workDb.get(
      'SELECT COALESCE(MAX(submission_number), 0) AS maxNum FROM task_submissions WHERE task_id = ? AND user_id = ?',
      task.id, user.id
    );
    const subNum = Number(maxRow?.maxNum || 0) + 1;
    const effectiveReviewerId = getEffectiveReviewerId(task);

    const ins = workDb.run(
      `INSERT INTO task_submissions (
         task_id, user_id, submission_number, status, note,
         file_ids_json, link_ids_json, reviewer_id, idempotency_key, submitted_at
       ) VALUES (?, ?, ?, 'submitted', ?, ?, ?, ?, ?, ?)`,
      task.id, user.id, subNum, note,
      JSON.stringify(fileIds), JSON.stringify(linkIds),
      effectiveReviewerId, idempotencyKey || null, nowSql
    );
    const submissionId = Number(ins.lastInsertRowid || 0);

    // Tag selected attachments with submission_id & category without duplicating physical files
    for (const fid of fileIds) {
      const existingMeta = workDb.get(
        "SELECT id FROM task_attachment_meta WHERE task_id = ? AND source_type IN ('direct', 'platform') AND file_id = ? LIMIT 1",
        task.id, fid
      );
      const cat = isResubmit ? 'revision' : 'result';
      if (existingMeta) {
        workDb.run(
          'UPDATE task_attachment_meta SET submission_id = ?, category = ?, updated_at = ? WHERE id = ?',
          submissionId, cat, nowSql, existingMeta.id
        );
      } else {
        const isDirect = (taskAtts.directFiles || []).some(f => Number(f.fileId || f.id) === fid);
        workDb.run(
          `INSERT INTO task_attachment_meta (task_id, source_type, file_id, uploader_user_id, submission_id, category, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          task.id, isDirect ? 'direct' : 'platform', fid, user.id, submissionId, cat, nowSql, nowSql
        );
      }
    }
    for (const lid of linkIds) {
      const existingMeta = workDb.get(
        'SELECT id FROM task_attachment_meta WHERE task_id = ? AND link_id = ? LIMIT 1',
        task.id, lid
      );
      const cat = isResubmit ? 'revision' : 'result';
      if (existingMeta) {
        workDb.run(
          'UPDATE task_attachment_meta SET submission_id = ?, category = ?, updated_at = ? WHERE id = ?',
          submissionId, cat, nowSql, existingMeta.id
        );
      } else {
        const matchLink = [...(taskAtts.platformLinks || []), ...(taskAtts.nextcloud || []), ...(taskAtts.googleDrive || [])]
          .find(l => Number(l.linkId || l.id) === lid);
        if (matchLink) {
          workDb.run(
            `INSERT INTO task_attachment_meta (task_id, source_type, link_id, uploader_user_id, submission_id, category, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            task.id, matchLink.source || 'platform', lid, user.id, submissionId, cat, nowSql, nowSql
          );
        }
      }
    }

    // Update ONLY this employee's progress row — never affect another employee or auto-complete the task!
    workDb.run(
      `UPDATE task_participant_progress
       SET status = 'submitted',
           started_at = COALESCE(started_at, ?),
           submitted_at = ?,
           submission_note = ?,
           draft_note = '',
           updated_at = ?
       WHERE task_id = ? AND user_id = ?`,
      nowSql, nowSql, note, nowSql, task.id, user.id
    );

    const { responsible } = loadParticipantRows(task, user.id, false);
    const summary = computeProgressSummary(responsible);
    const nextWf = computeAggregateWorkflowStatus(task, summary);
    const allSubmittedOrAccepted = summary.totalResponsible > 0 && summary.notStarted === 0 && summary.inProgress === 0 && summary.revisionRequired === 0;
    updateTaskWorkflowStatus(task, nextWf, {
      syncLegacy: allSubmittedOrAccepted && !['done', 'cancelled'].includes(task.status),
      nowSql,
      markSubmitted: true,
    });

    recordWorkflowEvent({
      taskId: task.id,
      actorUserId: user.id,
      targetUserId: effectiveReviewerId,
      submissionId,
      eventType: isResubmit ? 'work_resubmitted' : 'work_submitted',
      fromStatus: prevStatus,
      toStatus: 'submitted',
      note,
      details: { submissionNumber: subNum, fileCount: fileIds.length + linkIds.length },
      nowSql,
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'task.work_submitted',
      targetType: 'task',
      targetId: task.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { submissionId, submissionNumber: subNum, isResubmit, fileCount: fileIds.length + linkIds.length },
    });

    const proj = workDb.get('SELECT name FROM projects WHERE id = ?', task.projectId);
    const recipients = [effectiveReviewerId, task.createdBy, task.managerId].filter(Boolean);
    sendTaskNotifications({
      recipientIds: recipients,
      type: 'task_updated',
      i18n: {
        key: isResubmit ? 'task_resubmitted' : 'task_submitted',
        params: { title: task.title, projectName: proj?.name || '', actorName: user.name, note, attCount: fileIds.length + linkIds.length },
      },
      title: isResubmit ? `Исправленная работа отправлена: ${task.title}` : `Работа отправлена на проверку: ${task.title}`,
      body: `${proj?.name || ''} · ${user.name}${note ? ` · ${note.slice(0, 140)}` : ''}`.trim(),
      taskId: task.id,
      projectId: task.projectId,
      url: `/#task/${task.id}?submission=${submissionId}`,
      actorUserId: user.id,
    });

    return {
      ok: true,
      alreadySubmitted: false,
      submissionId,
      workspace: buildWorkspacePayload(user, getTaskOrThrow(task.id)),
    };
  });

  route('POST', '/api/tasks/:id/review', {}, ({ user, params, body, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) {
      throw new HttpError(403, 'Нет доступа к этой задаче');
    }
    if (!canReviewTask(workDb, user, task)) {
      throw new HttpError(403, 'Проверять работу могут автор задачи, проверяющий, менеджер или администратор');
    }
    const allowed = ['action', 'targetUserId', 'submissionId', 'note'];
    rejectUnknownFields(body || {}, allowed);
    const clean = pickAllowed(body || {}, allowed);
    const action = oneOf(clean.action, REVIEW_ACTIONS, '', 'Действие проверки');
    if (!action) throw new HttpError(400, 'Укажите корректное действие проверки');
    const note = clean.note !== undefined ? str(clean.note, 'Комментарий проверяющего', { max: 4000 }) : '';

    syncParticipantProgressRows(task, { removeNonResponsible: false });

    const targetUserId = clean.targetUserId ? Number(clean.targetUserId) : Number(task.assigneeId || 0);
    if (!Number.isInteger(targetUserId) || targetUserId <= 0 || !isResponsibleUser(task, targetUserId)) {
      throw new HttpError(400, 'Укажите корректного ответственного участника задачи');
    }
    if (action === 'request_revision' && !note) {
      throw new HttpError(400, 'Укажите, что нужно исправить при запросе доработки');
    }
    if (action === 'comment' && !note) {
      throw new HttpError(400, 'Введите текст комментария проверяющего');
    }

    const progRow = workDb.get('SELECT * FROM task_participant_progress WHERE task_id = ? AND user_id = ?', task.id, targetUserId);
    const prevStatus = progRow?.status || 'not_started';
    let subRow = null;
    if (clean.submissionId) {
      subRow = workDb.get('SELECT * FROM task_submissions WHERE id = ? AND task_id = ? AND user_id = ?', Number(clean.submissionId), task.id, targetUserId);
    } else {
      subRow = workDb.get('SELECT * FROM task_submissions WHERE task_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1', task.id, targetUserId);
    }
    const nowSql = utcNowSql();
    const proj = workDb.get('SELECT name FROM projects WHERE id = ?', task.projectId);

    if (action === 'start_review') {
      if (subRow && subRow.status === 'submitted') {
        workDb.run("UPDATE task_submissions SET status = 'under_review', reviewer_id = ? WHERE id = ?", user.id, subRow.id);
      }
      updateTaskWorkflowStatus(task, 'under_review', { syncLegacy: false, nowSql });
      recordWorkflowEvent({
        taskId: task.id,
        actorUserId: user.id,
        targetUserId,
        submissionId: subRow ? Number(subRow.id) : null,
        eventType: 'review_started',
        fromStatus: deriveWorkflowStatus(task),
        toStatus: 'under_review',
        note,
        nowSql,
      });
    } else if (action === 'accept') {
      workDb.run(
        `UPDATE task_participant_progress
         SET status = 'accepted', reviewed_at = ?, reviewed_by = ?, revision_note = '', updated_at = ?
         WHERE task_id = ? AND user_id = ?`,
        nowSql, user.id, nowSql, task.id, targetUserId
      );
      if (subRow) {
        workDb.run(
          "UPDATE task_submissions SET status = 'accepted', reviewer_id = ?, review_note = ?, reviewed_at = ? WHERE id = ?",
          user.id, note, nowSql, subRow.id
        );
      }
      const { responsible } = loadParticipantRows(task, user.id, true);
      const summary = computeProgressSummary(responsible);
      const nextWf = computeAggregateWorkflowStatus(task, summary);
      updateTaskWorkflowStatus(task, nextWf, { syncLegacy: false, nowSql });
      recordWorkflowEvent({
        taskId: task.id,
        actorUserId: user.id,
        targetUserId,
        submissionId: subRow ? Number(subRow.id) : null,
        eventType: 'work_accepted',
        fromStatus: prevStatus,
        toStatus: 'accepted',
        note,
        nowSql,
      });
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task.work_accepted',
        targetType: 'task',
        targetId: task.id,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { targetUserId, submissionId: subRow ? Number(subRow.id) : null },
      });
      sendTaskNotifications({
        recipientIds: [targetUserId],
        type: 'task_updated',
        i18n: {
          key: 'task_work_accepted',
          params: { title: task.title, projectName: proj?.name || '', actorName: user.name, note },
        },
        title: `Ваша работа принята: ${task.title}`,
        body: `${proj?.name || ''} · ${user.name}${note ? ` · ${note.slice(0, 140)}` : ''}`.trim(),
        taskId: task.id,
        projectId: task.projectId,
        url: subRow ? `/#task/${task.id}?submission=${subRow.id}` : `/#task/${task.id}`,
        actorUserId: user.id,
      });
    } else if (action === 'request_revision') {
      const nextRevCount = Number(progRow?.revision_count || 0) + 1;
      workDb.run(
        `UPDATE task_participant_progress
         SET status = 'revision_required', reviewed_at = ?, reviewed_by = ?, revision_note = ?, revision_count = ?, updated_at = ?
         WHERE task_id = ? AND user_id = ?`,
        nowSql, user.id, note, nextRevCount, nowSql, task.id, targetUserId
      );
      if (subRow) {
        workDb.run(
          "UPDATE task_submissions SET status = 'revision_required', reviewer_id = ?, review_note = ?, reviewed_at = ? WHERE id = ?",
          user.id, note, nowSql, subRow.id
        );
      }
      updateTaskWorkflowStatus(task, 'revision_required', {
        syncLegacy: task.status === 'review',
        nowSql,
      });
      recordWorkflowEvent({
        taskId: task.id,
        actorUserId: user.id,
        targetUserId,
        submissionId: subRow ? Number(subRow.id) : null,
        eventType: 'revision_requested',
        fromStatus: prevStatus,
        toStatus: 'revision_required',
        note,
        details: { revisionCount: nextRevCount },
        nowSql,
      });
      db.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.access,
        action: 'task.revision_requested',
        targetType: 'task',
        targetId: task.id,
        status: 'success',
        ipAddress: ip,
        userAgent,
        details: { targetUserId, submissionId: subRow ? Number(subRow.id) : null, revisionCount: nextRevCount },
      });
      sendTaskNotifications({
        recipientIds: [targetUserId],
        type: 'task_updated',
        i18n: {
          key: 'task_revision_requested',
          params: { title: task.title, actorName: user.name, note },
        },
        title: `Запрошена доработка: ${task.title}`,
        body: `${user.name}: ${note.slice(0, 180)}`,
        taskId: task.id,
        projectId: task.projectId,
        url: subRow ? `/#task/${task.id}?submission=${subRow.id}` : `/#task/${task.id}`,
        actorUserId: user.id,
      });
    } else if (action === 'comment') {
      recordWorkflowEvent({
        taskId: task.id,
        actorUserId: user.id,
        targetUserId,
        submissionId: subRow ? Number(subRow.id) : null,
        eventType: 'review_comment',
        fromStatus: prevStatus,
        toStatus: prevStatus,
        note,
        nowSql,
      });
      sendTaskNotifications({
        recipientIds: [targetUserId],
        type: 'task_updated',
        i18n: {
          key: 'task_review_comment',
          params: { title: task.title, actorName: user.name, note },
        },
        title: `Комментарий проверяющего: ${task.title}`,
        body: `${user.name}: ${note.slice(0, 180)}`,
        taskId: task.id,
        projectId: task.projectId,
        url: subRow ? `/#task/${task.id}?submission=${subRow.id}` : `/#task/${task.id}`,
        actorUserId: user.id,
      });
    }

    return { ok: true, workspace: buildWorkspacePayload(user, getTaskOrThrow(task.id)) };
  });

  route('POST', '/api/tasks/:id/archive', {}, ({ user, params, body, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) throw new HttpError(403, 'Нет доступа к этой задаче');
    if (!canEditConfig(workDb, user, task)) {
      throw new HttpError(403, 'Архивировать задачу могут автор, руководитель проекта или администратор');
    }
    const note = body?.note ? str(body.note, 'Примечание', { max: 500 }) : '';
    const nowSql = utcNowSql();
    const prevWf = deriveWorkflowStatus(task);
    workDb.run(
      `UPDATE tasks SET workflow_status = 'archived', archived_at = ?, updated_at = ? WHERE id = ?`,
      nowSql, nowSql, task.id
    );
    recordWorkflowEvent({
      taskId: task.id,
      actorUserId: user.id,
      eventType: 'task_archived',
      fromStatus: prevWf,
      toStatus: 'archived',
      note,
      nowSql,
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'task.archived',
      targetType: 'task',
      targetId: task.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { fromWorkflow: prevWf },
    });
    const proj = workDb.get('SELECT name FROM projects WHERE id = ?', task.projectId);
    sendTaskNotifications({
      recipientIds: [task.assigneeId, ...(task.coassignees || []), ...(task.watchers || [])].filter(Boolean),
      type: 'task_updated',
      i18n: { key: 'task_archived', params: { title: task.title, projectName: proj?.name || '', actorName: user.name } },
      title: `Задача архивирована: ${task.title}`,
      body: `${proj?.name || ''} · ${user.name}`.trim(),
      taskId: task.id,
      projectId: task.projectId,
      actorUserId: user.id,
    });
    return { ok: true, task: getTaskOrThrow(task.id) };
  });

  route('PUT', '/api/tasks/:id/attachments/meta', {}, ({ user, params, body }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) throw new HttpError(403, 'Нет доступа к этой задаче');
    const allowed = ['sourceType', 'fileId', 'linkId', 'title', 'description', 'tags', 'comment', 'category'];
    rejectUnknownFields(body || {}, allowed);
    const clean = pickAllowed(body || {}, allowed);
    const sourceType = oneOf(clean.sourceType, SOURCE_TYPES, '', 'Тип источника файла');
    if (!sourceType) throw new HttpError(400, 'Укажите корректный sourceType');

    const fileId = clean.fileId ? Number(clean.fileId) : null;
    const linkId = clean.linkId ? Number(clean.linkId) : null;
    if (!fileId && !linkId) throw new HttpError(400, 'Укажите fileId или linkId');

    const taskAtts = listTaskAttachments(task.id);
    let targetAtt = null;
    if (sourceType === 'direct') {
      targetAtt = (taskAtts.directFiles || []).find(f => Number(f.fileId || f.id) === fileId);
    } else if (sourceType === 'platform') {
      targetAtt = (taskAtts.platformLinks || []).find(l => (linkId && Number(l.linkId || l.id) === linkId) || (fileId && Number(l.fileId) === fileId));
    } else if (sourceType === 'nextcloud') {
      targetAtt = (taskAtts.nextcloud || []).find(l => Number(l.linkId || l.id) === linkId);
    } else if (sourceType === 'google_drive') {
      targetAtt = (taskAtts.googleDrive || []).find(l => Number(l.linkId || l.id) === linkId);
    }
    if (!targetAtt) throw new HttpError(404, 'Вложение задачи не найдено');

    const uploaderId = Number(targetAtt.attachedBy || targetAtt.ownerId || 0);
    const allowedEdit = uploaderId === Number(user.id) || canReviewTask(workDb, user, task) || canEditTask(workDb, user, task);
    if (!allowedEdit) {
      throw new HttpError(403, 'Нет прав изменять описание или теги этого файла');
    }

    const title = clean.title !== undefined ? str(clean.title, 'Название файла', { max: 200 }) : undefined;
    const description = clean.description !== undefined ? str(clean.description, 'Описание файла', { max: 1000 }) : undefined;
    const comment = clean.comment !== undefined ? str(clean.comment, 'Комментарий к файлу', { max: 1000 }) : undefined;
    const tags = clean.tags !== undefined ? normalizeAttachmentTags(clean.tags) : undefined;
    const category = clean.category !== undefined ? oneOf(clean.category, ATTACHMENT_CATEGORIES, '', 'Категория') : undefined;
    if (clean.category !== undefined && !category) throw new HttpError(400, 'Некорректная категория вложения');

    const resolvedFileId = sourceType === 'direct' ? Number(targetAtt.fileId || targetAtt.id) : (targetAtt.fileId ? Number(targetAtt.fileId) : null);
    const resolvedLinkId = sourceType === 'direct' ? null : Number(targetAtt.linkId || targetAtt.id);
    const nowSql = utcNowSql();

    const existing = resolvedLinkId
      ? workDb.get('SELECT * FROM task_attachment_meta WHERE task_id = ? AND source_type = ? AND link_id = ? LIMIT 1', task.id, sourceType, resolvedLinkId)
      : workDb.get('SELECT * FROM task_attachment_meta WHERE task_id = ? AND source_type = ? AND file_id = ? LIMIT 1', task.id, sourceType, resolvedFileId);

    const nextTitle = title !== undefined ? title : (existing?.title || '');
    const nextDesc = description !== undefined ? description : (existing?.description || '');
    const nextComment = comment !== undefined ? comment : (existing?.comment || '');
    const nextTags = tags !== undefined ? tags : safeJsonArray(existing?.tags_json);
    const nextCat = category !== undefined ? category : (existing?.category || (isResponsibleUser(task, uploaderId) ? 'result' : 'reference'));

    if (existing) {
      workDb.run(
        `UPDATE task_attachment_meta
         SET title = ?, description = ?, tags_json = ?, comment = ?, category = ?, updated_at = ?
         WHERE id = ?`,
        nextTitle, nextDesc, JSON.stringify(nextTags), nextComment, nextCat, nowSql, existing.id
      );
    } else {
      workDb.run(
        `INSERT INTO task_attachment_meta (
           task_id, source_type, file_id, link_id, uploader_user_id,
           category, title, description, tags_json, comment, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        task.id, sourceType, resolvedFileId, resolvedLinkId, uploaderId || user.id,
        nextCat, nextTitle, nextDesc, JSON.stringify(nextTags), nextComment, nowSql, nowSql
      );
    }
    recordWorkflowEvent({
      taskId: task.id,
      actorUserId: user.id,
      eventType: 'attachment_meta_updated',
      note: nextTitle || targetAtt.name || '',
      details: { sourceType, fileId: resolvedFileId, linkId: resolvedLinkId, category: nextCat, tags: nextTags },
      nowSql,
    });
    return {
      ok: true,
      meta: {
        title: nextTitle,
        description: nextDesc,
        tags: nextTags,
        comment: nextComment,
        category: nextCat,
        updatedAt: nowSql,
      },
      workspace: buildWorkspacePayload(user, task),
    };
  });

  route('PUT', '/api/tasks/:id/participants', {}, ({ user, params, body, ip, userAgent }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) throw new HttpError(403, 'Нет доступа к этой задаче');
    if (!canManageParticipants(workDb, user, task)) {
      throw new HttpError(403, 'Управлять участниками могут автор задачи, проверяющий, руководитель проекта или администратор');
    }
    const allowed = ['assigneeId', 'coassignees', 'watchers', 'reviewerId'];
    rejectUnknownFields(body || {}, allowed);
    const clean = pickAllowed(body || {}, allowed);

    const nextAssigneeId = clean.assigneeId !== undefined ? (clean.assigneeId ? Number(clean.assigneeId) : null) : task.assigneeId;
    const nextReviewerId = clean.reviewerId !== undefined ? (clean.reviewerId ? Number(clean.reviewerId) : null) : (task.reviewerId || null);
    let nextCo = clean.coassignees !== undefined
      ? [...new Set((Array.isArray(clean.coassignees) ? clean.coassignees : []).map(Number).filter(n => Number.isInteger(n) && n > 0))]
      : [...(task.coassignees || [])];
    let nextWa = clean.watchers !== undefined
      ? [...new Set((Array.isArray(clean.watchers) ? clean.watchers : []).map(Number).filter(n => Number.isInteger(n) && n > 0))]
      : [...(task.watchers || [])];

    // Enforce exclusivity: assignee cannot also be coassignee or watcher; coassignee takes precedence over watcher
    nextCo = nextCo.filter(id => id !== nextAssigneeId);
    nextWa = nextWa.filter(id => id !== nextAssigneeId && !nextCo.includes(id));

    const prevAll = new Set([task.assigneeId, task.reviewerId, ...(task.coassignees || []), ...(task.watchers || [])].filter(Boolean).map(Number));
    const checkIds = [...new Set([nextAssigneeId, nextReviewerId, ...nextCo, ...nextWa].filter(Boolean))];
    if (checkIds.length) {
      const ph = inPlaceholders(checkIds);
      const uRows = workDb.all(
        `SELECT id, active, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id IN (${ph})`,
        ...checkIds
      );
      const validSet = new Set(uRows.map(r => Number(r.id)));
      for (const id of checkIds) {
        if (!validSet.has(id)) throw new HttpError(400, `Сотрудник #${id} не найден`);
        const row = uRows.find(r => Number(r.id) === id);
        if ((row.deleted_at || row.account_status === 'deleted') && !prevAll.has(id)) {
          throw new HttpError(400, 'Нельзя назначить удалённого сотрудника');
        }
        if (!row.active && !prevAll.has(id)) {
          throw new HttpError(400, 'Нельзя назначить отключённого сотрудника');
        }
      }
    }

    const nowSql = utcNowSql();
    workDb.tx(() => {
      workDb.run(
        'UPDATE tasks SET assignee_id = ?, reviewer_id = ?, updated_at = ? WHERE id = ?',
        nextAssigneeId, nextReviewerId, nowSql, task.id
      );
      saveTaskMembers(task.id, { coassignees: nextCo, watchers: nextWa });
      const freshForSync = { ...task, assigneeId: nextAssigneeId, reviewerId: nextReviewerId, coassignees: nextCo, watchers: nextWa };
      syncParticipantProgressRows(freshForSync, { removeNonResponsible: true });
      bumpTaskReminderVersion(workDb, task.id);
    });

    const newlyAdded = checkIds.filter(id => !prevAll.has(id));
    recordWorkflowEvent({
      taskId: task.id,
      actorUserId: user.id,
      eventType: 'participants_changed',
      details: {
        assigneeId: nextAssigneeId,
        reviewerId: nextReviewerId,
        coassignees: nextCo,
        watchers: nextWa,
        addedIds: newlyAdded,
      },
      nowSql,
    });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'task.participants_changed',
      targetType: 'task',
      targetId: task.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { assigneeId: nextAssigneeId, reviewerId: nextReviewerId, coassignees: nextCo, watchers: nextWa },
    });

    if (newlyAdded.length) {
      const proj = workDb.get('SELECT name FROM projects WHERE id = ?', task.projectId);
      sendTaskNotifications({
        recipientIds: newlyAdded,
        type: 'task_assigned',
        i18n: { key: 'task_assigned', params: { title: task.title, projectName: proj?.name || '', actorName: user.name } },
        title: `Назначена задача: ${task.title}`,
        body: `${proj?.name || ''} · ${user.name}`.trim(),
        taskId: task.id,
        projectId: task.projectId,
        actorUserId: user.id,
      });
    }

    return { ok: true, workspace: buildWorkspacePayload(user, getTaskOrThrow(task.id)) };
  });

  route('GET', '/api/tasks/:id/submissions', {}, ({ user, params, url }) => {
    const task = getTaskOrThrow(params.id);
    if (!canViewTask(workDb, user, task)) throw new HttpError(403, 'Нет доступа к этой задаче');
    const uid = Number(url.searchParams.get('userId') || 0);
    const { userMap } = loadParticipantRows(task, user.id, canReviewTask(workDb, user, task));
    const list = loadSubmissions(task.id, userMap);
    return { items: uid > 0 ? list.filter(s => s.userId === uid) : list };
  });

  return {
    syncParticipantProgressRows,
    recordWorkflowEvent,
    deriveWorkflowStatus,
  };
}
