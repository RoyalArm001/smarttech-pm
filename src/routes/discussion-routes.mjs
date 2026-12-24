import { utcNowSql } from '../db/db.mjs';
import { canAccessProject, hasPermission, isAdminOrAbove, isMissingSchemaError } from '../auth/rbac.mjs';
import { HttpError, dueDateTimeStr, oneOf, pickAllowed, rejectUnknownFields, str } from '../core/validation.mjs';
import { resolveExplicitAndTextMentions } from './mentions.mjs';

/*
 * Project «Suggestions & Discussions» (schema v013).
 *
 * Access model (enforced on every route, never taken from the client):
 *  - read / create / reply: anyone who can access the project (canAccessProject: admins, the project owner,
 *    project members and task participants);
 *  - manage suggestion statuses, close discussions, convert accepted suggestions to tasks: admins, the project
 *    owner and project members with the `lead` role (conversion additionally needs the `tasks_manage` right).
 * History is append-only: topics and replies are never edited or deleted here, and every status change or
 * conversion is written to project_discussion_events and to the audit log.
 */

export const SUGGESTION_STATUSES = Object.freeze(['pending', 'under_review', 'accepted', 'rejected', 'implemented']);
export const DISCUSSION_STATUSES = Object.freeze(['open', 'closed']);
const KINDS = ['suggestion', 'discussion'];
const MAX_MENTIONS = 20;
const MAX_FILES = 10;

function parseIdArray(value, field, max) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, `Поле «${field}» должно быть списком`);
  const ids = [...new Set(value.map(Number))];
  if (ids.some(n => !Number.isInteger(n) || n <= 0)) throw new HttpError(400, `Некорректный ID в поле «${field}»`);
  if (ids.length > max) throw new HttpError(400, `Не более ${max} элементов в поле «${field}»`);
  return ids;
}

function parseMentions(json) {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.map(Number).filter(n => Number.isInteger(n) && n > 0) : [];
  } catch {
    return [];
  }
}

export function registerDiscussionRoutes(route, { db, workDb, notify }) {
  const ph = list => list.map(() => '?').join(',');

  function requireSchema(fn) {
    try {
      return fn();
    } catch (err) {
      if (isMissingSchemaError(err)) {
        throw new HttpError(503, 'Раздел «Предложения и обсуждения» станет доступен после обновления схемы базы данных');
      }
      throw err;
    }
  }

  function getProject(projectId) {
    if (!Number.isInteger(projectId) || projectId <= 0) throw new HttpError(400, 'Некорректный ID проекта');
    const p = workDb.get('SELECT id, name, owner_id AS ownerId FROM projects WHERE id = ?', projectId);
    if (!p) throw new HttpError(404, 'Проект не найден');
    return p;
  }

  function assertProjectAccess(user, project, ip, userAgent) {
    if (canAccessProject(workDb, user, project.id)) return;
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'discussion.access_denied',
      targetType: 'project',
      targetId: project.id,
      status: 'denied',
      ipAddress: ip,
      userAgent,
    });
    throw new HttpError(403, 'Нет доступа к обсуждениям этого проекта');
  }

  function canManage(user, project) {
    if (isAdminOrAbove(user)) return true;
    if (project.ownerId === user.id) return true;
    return Boolean(workDb.get(
      "SELECT 1 AS ok FROM project_members WHERE project_id = ? AND user_id = ? AND role = 'lead'",
      project.id, user.id
    ));
  }

  function getDiscussion(id) {
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Некорректный ID обсуждения');
    const d = workDb.get(
      `SELECT d.id, d.project_id AS projectId, d.kind, d.title, d.body, d.status, d.author_id AS authorId,
              d.converted_task_id AS convertedTaskId, d.mentions_json AS mentionsJson, d.reply_count AS replyCount,
              d.last_activity_at AS lastActivityAt, d.created_at AS createdAt, d.updated_at AS updatedAt,
              COALESCE(u.name, '') AS authorName,
              COALESCE(u.gender, 'unspecified') AS authorGender,
              COALESCE(u.nationality, '') AS authorNationality,
              COALESCE(ua.version, 0) AS authorAvatarVersion
       FROM project_discussions d
       LEFT JOIN users u ON u.id = d.author_id
       LEFT JOIN user_avatars ua ON ua.user_id = d.author_id
       WHERE d.id = ?`,
      id
    );
    if (!d) throw new HttpError(404, 'Обсуждение не найдено');
    return d;
  }

  /** Mentioned employees must be active, activated, and able to open the project; others are rejected, not silently dropped. */
  function validateMentions(projectId, ids) {
    if (!ids.length) return [];
    const rows = workDb.all(
      `SELECT id, access, active, deleted_at, COALESCE(account_status, 'active') AS accountStatus FROM users WHERE id IN (${ph(ids)})`,
      ...ids
    );
    const ok = rows.filter(u =>
      Number(u.active) === 1
      && !u.deleted_at
      && u.accountStatus === 'active'
      && canAccessProject(workDb, { id: u.id, access: u.access }, projectId)
    );
    if (ok.length !== ids.length) throw new HttpError(400, 'Упомянуть можно только активных сотрудников с доступом к проекту');
    return ids;
  }

  /** Extracts additional @Name mentions typed directly in discussion/reply text for accessible users. */
  function extractTextMentionsForProject(projectId, text, actorUserId, existingIds = []) {
    const cleanExisting = [...new Set((Array.isArray(existingIds) ? existingIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
    const lowerText = String(text || '').toLowerCase();
    if (!lowerText.includes('@')) return cleanExisting.slice(0, MAX_MENTIONS);
    const rows = workDb.all(
      "SELECT id, name, access FROM users WHERE active = 1 AND deleted_at IS NULL AND COALESCE(account_status, 'active') = 'active'"
    );
    return resolveExplicitAndTextMentions({
      candidates: rows,
      text,
      actorUserId,
      explicitIds: cleanExisting,
      canAccess: u => canAccessProject(workDb, { id: u.id, access: u.access }, projectId),
      allowEmail: false,
      allowFirstName: false,
      max: MAX_MENTIONS,
    });
  }

  /** Only the author's own active uploads can be attached (attaching grants project members read access). */
  function validateFiles(user, ids) {
    if (!ids.length) return [];
    const rows = workDb.all(
      `SELECT id FROM files WHERE id IN (${ph(ids)}) AND owner_id = ? AND status = 'active'`,
      ...ids, user.id
    );
    if (rows.length !== ids.length) throw new HttpError(400, 'Прикрепить можно только собственные загруженные файлы');
    return ids;
  }

  function attachmentsFor(discussionId) {
    return workDb.all(
      `SELECT a.id, a.reply_id AS replyId, a.file_id AS fileId, a.added_by AS addedBy, a.created_at AS createdAt,
              f.original_name AS name, f.mime_type AS mimeType, f.size_bytes AS sizeBytes, f.status
       FROM project_discussion_attachments a JOIN files f ON f.id = a.file_id
       WHERE a.discussion_id = ? ORDER BY a.id`,
      discussionId
    ).map(a => ({ ...a, sizeBytes: Number(a.sizeBytes || 0), available: a.status === 'active' }));
  }

  function participantsOf(discussion) {
    const ids = new Set([discussion.authorId]);
    for (const r of workDb.all('SELECT DISTINCT author_id AS id FROM project_discussion_replies WHERE discussion_id = ?', discussion.id)) {
      ids.add(r.id);
    }
    return [...ids].filter(Boolean);
  }

  function managersOf(project) {
    const ids = new Set([project.ownerId]);
    for (const r of workDb.all("SELECT user_id AS id FROM project_members WHERE project_id = ? AND role = 'lead'", project.id)) {
      ids.add(r.id);
    }
    return [...ids].filter(Boolean);
  }

  function audit(user, action, targetId, ip, userAgent, details) {
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action,
      targetType: 'project_discussion',
      targetId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details,
    });
  }

  const statusLabel = s => ({
    pending: 'Ожидает', under_review: 'На рассмотрении', accepted: 'Принято', rejected: 'Отклонено',
    implemented: 'Реализовано', open: 'Открыто', closed: 'Закрыто',
  }[s] || s);

  route('GET', '/api/projects/:id/discussions', {}, ({ user, params, url, ip, userAgent }) => requireSchema(() => {
    const project = getProject(params.id);
    assertProjectAccess(user, project, ip, userAgent);
    const kind = url.searchParams.get('kind') || '';
    const status = url.searchParams.get('status') || '';
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
    const where = ['d.project_id = ?'];
    const args = [project.id];
    if (kind) {
      if (!KINDS.includes(kind)) throw new HttpError(400, 'Некорректный тип');
      where.push('d.kind = ?');
      args.push(kind);
    }
    if (status) {
      if (![...SUGGESTION_STATUSES, ...DISCUSSION_STATUSES].includes(status)) throw new HttpError(400, 'Некорректный статус');
      where.push('d.status = ?');
      args.push(status);
    }
    if (q) {
      where.push('(d.title LIKE ? OR d.body LIKE ?)');
      const like = `%${q.replace(/[\\%_]/g, c => '\\' + c)}%`;
      args.push(like, like);
    }
    const discussions = workDb.all(
      `SELECT d.id, d.kind, d.title, d.status, d.author_id AS authorId, COALESCE(u.name, '') AS authorName,
              COALESCE(u.gender, 'unspecified') AS authorGender, COALESCE(u.nationality, '') AS authorNationality,
              COALESCE(ua.version, 0) AS authorAvatarVersion,
              d.converted_task_id AS convertedTaskId, d.reply_count AS replyCount,
              d.last_activity_at AS lastActivityAt, d.created_at AS createdAt,
              (SELECT COUNT(*) FROM project_discussion_attachments a WHERE a.discussion_id = d.id) AS attachmentCount
       FROM project_discussions d
       LEFT JOIN users u ON u.id = d.author_id
       LEFT JOIN user_avatars ua ON ua.user_id = d.author_id
       WHERE ${where.join(' AND ')}
       ORDER BY d.last_activity_at DESC, d.id DESC
       LIMIT 300`,
      ...args
    ).map(d => ({ ...d, replyCount: Number(d.replyCount || 0), attachmentCount: Number(d.attachmentCount || 0) }));
    const counts = Object.fromEntries(
      workDb.all('SELECT status, COUNT(*) AS n FROM project_discussions WHERE project_id = ? GROUP BY status', project.id)
        .map(r => [r.status, Number(r.n)])
    );
    return {
      discussions,
      counts,
      canManage: canManage(user, project),
      canConvert: canManage(user, project) && hasPermission(user, 'tasks_manage'),
    };
  }));

  route('POST', '/api/projects/:id/discussions', { maxBodyBytes: 64 * 1024 }, ({ user, params, body, ip, userAgent }) => requireSchema(() => {
    const project = getProject(params.id);
    assertProjectAccess(user, project, ip, userAgent);
    const allowed = ['kind', 'title', 'body', 'mentionIds', 'fileIds'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const kind = oneOf(clean.kind, KINDS, 'suggestion', 'Тип');
    const title = str(clean.title, 'Заголовок', { required: true, min: 3, max: 200 });
    const text = str(clean.body, 'Описание', { required: true, max: 10000 });
    const explicitMentions = validateMentions(project.id, parseIdArray(clean.mentionIds, 'Упоминания', MAX_MENTIONS));
    const mentionIds = extractTextMentionsForProject(project.id, text, user.id, explicitMentions);
    const fileIds = validateFiles(user, parseIdArray(clean.fileIds, 'Файлы', MAX_FILES));
    const status = kind === 'suggestion' ? 'pending' : 'open';
    const nowSql = utcNowSql();
    const newId = workDb.tx(() => {
      const r = workDb.run(
        `INSERT INTO project_discussions (project_id, kind, title, body, status, author_id, mentions_json, reply_count,
                                          last_activity_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        project.id, kind, title, text, status, user.id, JSON.stringify(mentionIds), nowSql, nowSql, nowSql
      );
      const id = Number(r.lastInsertRowid);
      for (const fid of fileIds) {
        workDb.run(
          'INSERT INTO project_discussion_attachments (discussion_id, reply_id, file_id, added_by, created_at) VALUES (?, NULL, ?, ?, ?)',
          id, fid, user.id, nowSql
        );
      }
      workDb.run(
        "INSERT INTO project_discussion_events (discussion_id, actor_id, event, from_status, to_status, note, created_at) VALUES (?, ?, 'created', NULL, ?, '', ?)",
        id, user.id, status, nowSql
      );
      return id;
    });
    audit(user, kind === 'suggestion' ? 'suggestion.create' : 'discussion.create', newId, ip, userAgent, {
      projectId: project.id, files: fileIds.length, mentions: mentionIds.length,
    });
    notify({
      recipientIds: mentionIds,
      type: 'discussion_mention',
      i18n: { key: 'discussion_mention', params: { title, projectName: project.name, actorName: user.name, snippet: project.name } },
      title: `Вас упомянули: ${title}`,
      body: `${user.name} · ${project.name}`,
      projectId: project.id,
      discussionId: newId,
      actorUserId: user.id,
    });
    notify({
      recipientIds: managersOf(project).filter(id => !mentionIds.includes(id)),
      type: 'discussion_new',
      i18n: { key: 'discussion_created', params: { kind, title, projectName: project.name, actorName: user.name } },
      title: `${kind === 'suggestion' ? 'Новое предложение' : 'Новое обсуждение'}: ${title}`,
      body: `${user.name} · ${project.name}`,
      projectId: project.id,
      discussionId: newId,
      actorUserId: user.id,
    });
    return { ok: true, id: newId };
  }));

  route('GET', '/api/discussions/:id', {}, ({ user, params, ip, userAgent }) => requireSchema(() => {
    const d = getDiscussion(params.id);
    const project = getProject(d.projectId);
    assertProjectAccess(user, project, ip, userAgent);
    const replies = workDb.all(
      `SELECT r.id, r.author_id AS authorId, COALESCE(u.name, '') AS authorName,
              COALESCE(u.gender, 'unspecified') AS authorGender, COALESCE(u.nationality, '') AS authorNationality,
              COALESCE(ua.version, 0) AS authorAvatarVersion,
              r.body, r.mentions_json AS mentionsJson,
              r.created_at AS createdAt
       FROM project_discussion_replies r
       LEFT JOIN users u ON u.id = r.author_id
       LEFT JOIN user_avatars ua ON ua.user_id = r.author_id
       WHERE r.discussion_id = ? ORDER BY r.id`,
      d.id
    ).map(({ mentionsJson, ...r }) => ({ ...r, mentionIds: parseMentions(mentionsJson) }));
    const events = workDb.all(
      `SELECT e.id, e.actor_id AS actorId, COALESCE(u.name, '') AS actorName, e.event, e.from_status AS fromStatus,
              e.to_status AS toStatus, e.task_id AS taskId, e.note, e.created_at AS createdAt
       FROM project_discussion_events e LEFT JOIN users u ON u.id = e.actor_id
       WHERE e.discussion_id = ? ORDER BY e.id`,
      d.id
    );
    const { mentionsJson, ...rest } = d;
    const topicMentions = parseMentions(mentionsJson);
    const allMentionIds = [...new Set([...topicMentions, ...replies.flatMap(r => r.mentionIds || [])])];
    const mentionUsers = allMentionIds.length
      ? workDb.all(
          `SELECT u.id, u.name, u.title, u.access, COALESCE(u.gender, 'unspecified') AS gender,
                  COALESCE(u.nationality, '') AS nationality, COALESCE(ua.version, 0) AS avatarVersion
           FROM users u LEFT JOIN user_avatars ua ON ua.user_id = u.id
           WHERE u.id IN (${ph(allMentionIds)})`,
          ...allMentionIds
        ).map(u => ({ ...u, id: Number(u.id), avatarVersion: Number(u.avatarVersion || 0) }))
      : [];
    const manage = canManage(user, project);
    return {
      discussion: { ...rest, replyCount: Number(rest.replyCount || 0), mentionIds: topicMentions },
      replies,
      mentionUsers,
      attachments: attachmentsFor(d.id),
      events,
      canManage: manage,
      canConvert: manage && hasPermission(user, 'tasks_manage'),
    };
  }));

  route('POST', '/api/discussions/:id/replies', { maxBodyBytes: 32 * 1024 }, ({ user, params, body, ip, userAgent }) => requireSchema(() => {
    const d = getDiscussion(params.id);
    const project = getProject(d.projectId);
    assertProjectAccess(user, project, ip, userAgent);
    if (d.kind === 'discussion' && d.status === 'closed') throw new HttpError(409, 'Обсуждение закрыто');
    const allowed = ['body', 'mentionIds', 'fileIds'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const text = str(clean.body, 'Ответ', { required: true, max: 5000 });
    const explicitMentions = validateMentions(project.id, parseIdArray(clean.mentionIds, 'Упоминания', MAX_MENTIONS));
    const mentionIds = extractTextMentionsForProject(project.id, text, user.id, explicitMentions);
    const fileIds = validateFiles(user, parseIdArray(clean.fileIds, 'Файлы', MAX_FILES));
    const nowSql = utcNowSql();
    const replyId = workDb.tx(() => {
      const r = workDb.run(
        'INSERT INTO project_discussion_replies (discussion_id, author_id, body, mentions_json, created_at) VALUES (?, ?, ?, ?, ?)',
        d.id, user.id, text, JSON.stringify(mentionIds), nowSql
      );
      const id = Number(r.lastInsertRowid);
      for (const fid of fileIds) {
        workDb.run(
          'INSERT INTO project_discussion_attachments (discussion_id, reply_id, file_id, added_by, created_at) VALUES (?, ?, ?, ?, ?)',
          d.id, id, fid, user.id, nowSql
        );
      }
      workDb.run(
        'UPDATE project_discussions SET reply_count = reply_count + 1, last_activity_at = ?, updated_at = ? WHERE id = ?',
        nowSql, nowSql, d.id
      );
      return id;
    });
    audit(user, 'discussion.reply', d.id, ip, userAgent, { replyId, files: fileIds.length, mentions: mentionIds.length });
    notify({
      recipientIds: mentionIds,
      type: 'discussion_mention',
      i18n: { key: 'discussion_mention', params: { title: d.title, actorName: user.name, snippet: text } },
      title: `Вас упомянули: ${d.title}`,
      body: `${user.name}: ${text.slice(0, 140)}`,
      projectId: project.id,
      discussionId: d.id,
      actorUserId: user.id,
    });
    notify({
      recipientIds: participantsOf(d).filter(id => !mentionIds.includes(id)),
      type: 'discussion_reply',
      i18n: { key: 'discussion_reply', params: { title: d.title, actorName: user.name, snippet: text } },
      title: `Новый ответ: ${d.title}`,
      body: `${user.name}: ${text.slice(0, 140)}`,
      projectId: project.id,
      discussionId: d.id,
      actorUserId: user.id,
    });
    return { ok: true, id: replyId };
  }));

  route('PUT', '/api/discussions/:id/status', {}, ({ user, params, body, ip, userAgent }) => requireSchema(() => {
    const d = getDiscussion(params.id);
    const project = getProject(d.projectId);
    assertProjectAccess(user, project, ip, userAgent);
    if (!canManage(user, project)) {
      db.appendAuditLog({
        actorUserId: user.id, actorRole: user.access, action: 'discussion.status_denied', targetType: 'project_discussion',
        targetId: d.id, status: 'denied', ipAddress: ip, userAgent,
      });
      throw new HttpError(403, 'Менять статус может только руководитель проекта или администратор');
    }
    const allowed = ['status', 'note'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const list = d.kind === 'suggestion' ? SUGGESTION_STATUSES : DISCUSSION_STATUSES;
    if (!list.includes(clean.status)) throw new HttpError(400, 'Недопустимый статус');
    const note = str(clean.note, 'Комментарий', { max: 1000 });
    if (clean.status === d.status) return { ok: true, status: d.status };
    const nowSql = utcNowSql();
    workDb.tx(() => {
      workDb.run('UPDATE project_discussions SET status = ?, updated_at = ?, last_activity_at = ? WHERE id = ?', clean.status, nowSql, nowSql, d.id);
      workDb.run(
        "INSERT INTO project_discussion_events (discussion_id, actor_id, event, from_status, to_status, note, created_at) VALUES (?, ?, 'status', ?, ?, ?, ?)",
        d.id, user.id, d.status, clean.status, note, nowSql
      );
    });
    audit(user, 'discussion.status', d.id, ip, userAgent, { from: d.status, to: clean.status });
    notify({
      recipientIds: participantsOf(d),
      type: 'suggestion_status',
      i18n: { key: 'discussion_status', params: { title: d.title, status: clean.status, note, actorName: user.name } },
      title: `${d.title}: ${statusLabel(clean.status)}`,
      body: note ? `${user.name}: ${note.slice(0, 140)}` : user.name,
      projectId: project.id,
      discussionId: d.id,
      actorUserId: user.id,
    });
    return { ok: true, status: clean.status };
  }));

  route('POST', '/api/discussions/:id/convert', {}, ({ user, params, body, ip, userAgent }) => requireSchema(() => {
    const d = getDiscussion(params.id);
    const project = getProject(d.projectId);
    assertProjectAccess(user, project, ip, userAgent);
    if (!canManage(user, project) || !hasPermission(user, 'tasks_manage')) {
      throw new HttpError(403, 'Преобразовать предложение в задачу может руководитель проекта с правом создания задач');
    }
    if (d.kind !== 'suggestion') throw new HttpError(400, 'В задачу можно преобразовать только предложение');
    if (d.status !== 'accepted') throw new HttpError(409, 'Сначала примите предложение');
    if (d.convertedTaskId) throw new HttpError(409, 'Предложение уже преобразовано в задачу');
    const allowed = ['title', 'priority', 'assigneeId', 'due'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const title = str(clean.title ?? d.title, 'Название задачи', { required: true, max: 255 });
    const priority = oneOf(clean.priority, ['low', 'medium', 'high', 'critical'], 'medium', 'Приоритет');
    const due = clean.due ? dueDateTimeStr(clean.due, 'Срок') : null;
    let assigneeId = null;
    if (clean.assigneeId !== undefined && clean.assigneeId !== null && clean.assigneeId !== '') {
      assigneeId = Number(clean.assigneeId);
      if (!Number.isInteger(assigneeId) || assigneeId <= 0) throw new HttpError(400, 'Некорректный исполнитель');
      validateMentions(project.id, [assigneeId]);
    }
    const description = `${d.body}\n\n— Из предложения #${d.id} («${d.title}»)`.slice(0, 20000);
    const nowSql = utcNowSql();
    const taskId = workDb.tx(() => {
      const r = workDb.run(
        `INSERT INTO tasks (project_id, title, description, status, priority, assignee_id, due_date, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?)`,
        project.id, title, description, priority, assigneeId, due, user.id, nowSql, nowSql
      );
      const id = Number(r.lastInsertRowid);
      const upd = workDb.run(
        'UPDATE project_discussions SET converted_task_id = ?, updated_at = ?, last_activity_at = ? WHERE id = ? AND converted_task_id IS NULL',
        id, nowSql, nowSql, d.id
      );
      if (!upd.changes) throw new HttpError(409, 'Предложение уже преобразовано в задачу');
      workDb.run(
        "INSERT INTO project_discussion_events (discussion_id, actor_id, event, from_status, to_status, task_id, note, created_at) VALUES (?, ?, 'converted', ?, ?, ?, '', ?)",
        d.id, user.id, d.status, d.status, id, nowSql
      );
      return id;
    });
    audit(user, 'suggestion.convert_to_task', d.id, ip, userAgent, { taskId, projectId: project.id });
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'task.create', targetType: 'task', targetId: taskId,
      status: 'success', ipAddress: ip, userAgent, details: { fromSuggestion: d.id },
    });
    if (assigneeId) {
      notify({
        recipientIds: [assigneeId],
        type: 'task_assigned',
        i18n: { key: 'suggestion_new_task', params: { title, projectName: project.name, actorName: user.name } },
        title: `Новая задача: ${title}`,
        body: `${user.name} · ${project.name}`,
        taskId,
        projectId: project.id,
        actorUserId: user.id,
      });
    }
    notify({
      recipientIds: participantsOf(d).filter(id => id !== assigneeId),
      type: 'suggestion_status',
      i18n: { key: 'suggestion_converted', params: { title: d.title, actorName: user.name } },
      title: `${d.title}: преобразовано в задачу`,
      body: user.name,
      taskId,
      projectId: project.id,
      discussionId: d.id,
      actorUserId: user.id,
    });
    return { ok: true, taskId };
  }));
}
