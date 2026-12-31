import { randomBytes, randomUUID } from 'node:crypto';
import { utcNowSql } from '../db/db.mjs';
import { sendMail, isMailConfigured } from '../mail/mail.mjs';
import { isAdminOrAbove, isMissingSchemaError } from '../auth/rbac.mjs';
import { handleStreamingUpload, streamDecryptedFileDownload } from '../storage/storage.mjs';
import { RAW_RESPONSE } from '../core/http.mjs';
import { HttpError, rejectUnknownFields, str } from '../core/validation.mjs';

export const SUPPORT_MAX_IMAGE_BYTES = 1024 * 1024;
export const SUPPORT_CATEGORIES = Object.freeze([
  'technical_problem',
  'system_error',
  'nextcloud_problem',
  'google_drive_problem',
  'access_permission',
  'improvement_suggestion',
  'general_request',
  'other',
]);
export const SUPPORT_PRIORITIES = Object.freeze(['low', 'medium', 'high', 'critical']);
export const SUPPORT_STATUSES = Object.freeze([
  'new',
  'under_review',
  'in_progress',
  'waiting_for_info',
  'resolved',
  'archived',
]);

export function validateSupportReport(body) {
  rejectUnknownFields(body, ['subject', 'description', 'category', 'urgency', 'steps', 'expected', 'context', 'attachments', 'language']);
  const out = {};
  for (const [key, max] of Object.entries({ subject: 120, description: 4000, steps: 2000, expected: 1000, context: 1000 })) {
    out[key] = str(body[key], key, { max, required: ['subject', 'description'].includes(key) });
  }
  if (!['bug', 'question', 'access', 'other'].includes(body.category) || !['normal', 'high', 'urgent'].includes(body.urgency)) {
    throw new HttpError(400, 'Invalid report options', 'SUPPORT_INVALID');
  }
  out.category = body.category;
  out.urgency = body.urgency;
  out.language = ['am', 'ru', 'en'].includes(body.language) ? body.language : 'ru';
  if (!Array.isArray(body.attachments) || body.attachments.length > 3) throw new HttpError(400, 'Invalid attachments', 'SUPPORT_IMAGES');
  out.attachments = body.attachments.map(a => {
    rejectUnknownFields(a, ['name', 'type', 'base64']);
    if (typeof a.base64 !== 'string' || a.base64.length > Math.ceil(SUPPORT_MAX_IMAGE_BYTES / 3) * 4
        || !/^[A-Za-z0-9+/]+={0,2}$/.test(a.base64)) throw new HttpError(400, 'Invalid image', 'SUPPORT_IMAGES');
    const content = Buffer.from(a.base64, 'base64');
    const png = content.length >= 24 && content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const jpeg = content.length >= 4 && content[0] === 255 && content[1] === 216 && content[2] === 255;
    const webp = content.length >= 12 && content.toString('ascii', 0, 4) === 'RIFF' && content.toString('ascii', 8, 12) === 'WEBP';
    if (!content.length || content.length > SUPPORT_MAX_IMAGE_BYTES || content.toString('base64') !== a.base64
        || !((a.type === 'image/png' && png) || (a.type === 'image/jpeg' && jpeg) || (a.type === 'image/webp' && webp))) {
      throw new HttpError(400, 'Invalid image', 'SUPPORT_IMAGES');
    }
    return { filename: str(a.name, 'name', { required: true, max: 150 }), contentType: a.type, content };
  });
  return out;
}

// Reuse the existing shared MySQL rate buckets, isolated from login keys by namespace.
function claimAttempt(db, userId) {
  const now = Date.now();
  const key = `support:${userId}`;
  const windowMs = 10 * 60 * 1000;
  db.tx(() => {
    db.run('INSERT OR IGNORE INTO login_rate_limits (bucket_key, attempts, first_attempt_at, updated_at) VALUES (?, 0, ?, ?)', key, now, now);
    const row = db.get('SELECT attempts, first_attempt_at FROM login_rate_limits WHERE bucket_key = ? FOR UPDATE', key);
    const reset = now - Number(row.first_attempt_at) >= windowMs;
    if (!reset && Number(row.attempts) >= 3) throw new HttpError(429, 'Please retry later', 'SUPPORT_RATE_LIMIT');
    db.run('UPDATE login_rate_limits SET attempts = ?, first_attempt_at = ?, updated_at = ? WHERE bucket_key = ?', reset ? 1 : Number(row.attempts) + 1, reset ? now : row.first_attempt_at, now, key);
  });
}

function getActiveSuperAdminIds(db) {
  return db.all(
    "SELECT id FROM users WHERE access = 'super_admin' AND active = 1 AND deleted_at IS NULL AND COALESCE(account_status, 'active') = 'active' ORDER BY id"
  ).map(r => Number(r.id));
}

function sanitizeFileIdList(db, user, rawIds) {
  if (!Array.isArray(rawIds) || !rawIds.length) return [];
  const ids = [...new Set(rawIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (ids.length > 10) throw new HttpError(400, 'Не более 10 вложений за один раз');
  if (!ids.length) return [];
  const ph = ids.map(() => '?').join(',');
  const rows = db.all(
    `SELECT id, owner_id AS ownerId, status FROM files WHERE id IN (${ph}) AND status = 'active'`,
    ...ids
  );
  if (rows.length !== ids.length) {
    throw new HttpError(404, 'Одно или несколько вложений не найдены');
  }
  for (const r of rows) {
    if (Number(r.ownerId) !== user.id && user.access !== 'super_admin') {
      throw new HttpError(403, 'Нельзя прикрепить чужой файл к обращению');
    }
  }
  return ids;
}

function formatSupportRequestSummary(r) {
  return {
    id: Number(r.id),
    requestCode: r.requestCode,
    employeeId: Number(r.employeeId),
    employeeName: r.employeeName || '',
    employeeEmail: r.employeeEmail || '',
    employeeAvatarVersion: Number(r.employeeAvatarVersion || 0),
    employeeGender: r.employeeGender || 'unspecified',
    employeeNationality: r.employeeNationality || '',
    employeeDepartment: r.employeeDepartment || '',
    employeeTitle: r.employeeTitle || '',
    subject: r.subject,
    description: r.description,
    category: r.category,
    priority: r.priority,
    status: r.status,
    progress: Number(r.progress || 0),
    unreadByAdmin: Boolean(r.unreadByAdmin),
    unreadByEmployee: Boolean(r.unreadByEmployee),
    readByAdminAt: r.readByAdminAt || null,
    readByEmployeeAt: r.readByEmployeeAt || null,
    resolutionDescription: r.resolutionDescription || '',
    resolvedBy: r.resolvedBy ? Number(r.resolvedBy) : null,
    resolvedByName: r.resolvedByName || '',
    resolvedAt: r.resolvedAt || null,
    archivedAt: r.archivedAt || null,
    convertedTaskId: r.convertedTaskId ? Number(r.convertedTaskId) : null,
    linkedIncidentId: r.linkedIncidentId ? Number(r.linkedIncidentId) : null,
    attachmentCount: Number(r.attachmentCount || 0),
    messageCount: Number(r.messageCount || 0),
    lastActivityAt: r.lastActivityAt || r.createdAt,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export function registerSupportRoutes(route, { db, cfg, deliver = sendMail, mailReady = isMailConfigured }) {

  /* ==================== Legacy Quick Email Report (Preserved) ==================== */
  route('POST', '/api/support/report', { maxBodyBytes: 5 * 1024 * 1024 }, async ({ user, body }) => {
    if (!user || !user.id) throw new HttpError(401, 'Authentication required');
    const report = validateSupportReport(body);
    if (!mailReady(cfg)) throw new HttpError(503, 'Support mail is unavailable', 'SUPPORT_UNAVAILABLE');
    const recipients = db.all("SELECT id, email FROM users WHERE access = 'super_admin' AND active = 1 AND COALESCE(account_status, 'active') = 'active' AND deleted_at IS NULL ORDER BY id");
    if (!recipients.length) throw new HttpError(503, 'Support mail is unavailable', 'SUPPORT_UNAVAILABLE');
    claimAttempt(db, user.id);
    const reportId = randomUUID();
    const labels = {
      am: ['Օգնություն', 'Ուղարկող', 'Տեսակ', 'Հրատապություն', 'Թեմա', 'Նկարագրություն', 'Խնդիրը կրկնելու քայլերը', 'Սպասվող արդյունք', 'Երբ և որտեղ նկատվեց / համատեքստ', 'Նկարներ', 'Ուղարկման ժամանակ'],
      ru: ['Поддержка', 'Отправитель', 'Тип', 'Срочность', 'Тема', 'Описание', 'Шаги воспроизведения', 'Ожидаемый результат', 'Когда и где замечено / контекст', 'Изображения', 'Время отправки'],
      en: ['Support', 'From', 'Category', 'Priority', 'Subject', 'Description', 'Steps to reproduce', 'Expected result', 'When and where noticed / context', 'Images', 'Submitted'],
    }[report.language];
    const values = {
      am: { bug: 'Սխալ', question: 'Հարց', access: 'Հասանելիության խնդիր', other: 'Այլ', normal: 'Սովորական', high: 'Բարձր', urgent: 'Հրատապ' },
      ru: { bug: 'Ошибка', question: 'Вопрос', access: 'Доступ', other: 'Другое', normal: 'Обычная', high: 'Высокая', urgent: 'Срочно' },
      en: { bug: 'Bug', question: 'Question', access: 'Access issue', other: 'Other', normal: 'Normal', high: 'High', urgent: 'Urgent' },
    }[report.language];
    const text = [
      `SmartTech PM ${labels[0]} #${reportId}`,
      `${labels[1]}: ${user.name || ''} <${user.email || ''}> (ID ${user.id})`,
      `${labels[2]}: ${values[report.category]}`,
      `${labels[3]}: ${values[report.urgency]}`,
      `${labels[4]}: ${report.subject}`,
      `${labels[5]}:\n${report.description}`,
      `${labels[6]}:\n${report.steps || '-'}`,
      `${labels[7]}:\n${report.expected || '-'}`,
      `${labels[8]}:\n${report.context || '-'}`,
      `${labels[9]}: ${report.attachments.length}`,
      `${labels[10]}: ${new Date().toISOString()}`,
    ].join('\n\n');
    let accepted = 0;
    for (const recipient of recipients) {
      try {
        await deliver(cfg, { to: recipient.email, subject: `[${labels[0]} / ${values[report.urgency]}] ${report.subject}`, text, attachments: report.attachments });
        accepted++;
      } catch { /* Never return SMTP credentials, server errors or recipient addresses. */ }
    }
    if (!accepted) throw new HttpError(502, 'Support mail was not accepted', 'SUPPORT_DELIVERY_FAILED');
    return { ok: true, reportId, delivery: accepted === recipients.length ? 'accepted' : 'partial' };
  });
}

export function registerInternalSupportRoutes(route, { db, workDb, cfg, notify = null }) {
  const effectiveDb = workDb || db;

  /* ==================== Support Encrypted Attachments ==================== */
  route('POST', '/api/support/attachments/upload', { streaming: true }, async ({ req, url, user, ip, userAgent }) => {
    const rawHeaderName = req.headers['x-file-name'] || url.searchParams.get('filename') || '';
    let decodedName = '';
    try { decodedName = decodeURIComponent(String(rawHeaderName)); } catch { decodedName = String(rawHeaderName); }
    const clHdr = req.headers['content-length'];
    const declaredBytes = clHdr ? Number(clHdr) : null;
    return handleStreamingUpload(effectiveDb, cfg, req, user, {
      rawFilename: decodedName,
      folderId: null,
      taskId: null,
      projectId: null,
      declaredBytes,
      ip,
      userAgent,
    });
  });

  route('GET', '/api/support/attachments/:fileId/download', {}, async ({ user, params, url, res, ip, userAgent }) => {
    const fileId = Number(params.fileId);
    if (!Number.isInteger(fileId) || fileId <= 0) throw new HttpError(400, 'Некорректный ID файла');
    const att = effectiveDb.get(
      `SELECT sr.employee_id AS employeeId, COALESCE(m.message_type, '') AS messageType
       FROM support_request_attachments sra
       JOIN support_requests sr ON sr.id = sra.request_id
       LEFT JOIN support_request_messages m ON m.id = sra.message_id
       WHERE sra.file_id = ? LIMIT 1`,
      fileId
    );
    if (!att) throw new HttpError(404, 'Вложение обращения не найдено');
    if (att.messageType === 'internal_note' && user.access !== 'super_admin') {
      throw new HttpError(403, 'Внутреннее вложение доступно только Super Admin');
    }
    if (!isAdminOrAbove(user) && Number(att.employeeId) !== user.id) {
      throw new HttpError(403, 'Нет доступа к вложению этого обращения');
    }
    const inline = url.searchParams.get('mode') === 'preview' || url.searchParams.get('inline') === '1';
    await streamDecryptedFileDownload(effectiveDb, cfg, user, fileId, res, { ip, userAgent, inline });
    return RAW_RESPONSE;
  });

  /* ==================== Create Support Request (Any Employee) ==================== */
  route('POST', '/api/support/requests', { statusCode: 201, maxBodyBytes: 32 * 1024 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body || {}, ['subject', 'description', 'category', 'priority', 'fileIds', 'linkedIncidentId']);
    const subject = str(body?.subject, 'Тема обращения', { required: true, min: 2, max: 200 }).trim();
    const description = str(body?.description, 'Описание проблемы', { required: true, min: 3, max: 8000 }).trim();
    const category = SUPPORT_CATEGORIES.includes(body?.category) ? body.category : '';
    if (!category) throw new HttpError(400, 'Выберите корректную категорию обращения', 'SUPPORT_INVALID_CATEGORY');
    const priority = body?.priority === undefined ? 'medium' : (SUPPORT_PRIORITIES.includes(body.priority) ? body.priority : '');
    if (!priority) throw new HttpError(400, 'Выберите корректный приоритет', 'SUPPORT_INVALID_PRIORITY');

    const fileIds = sanitizeFileIdList(effectiveDb, user, body?.fileIds || []);
    let linkedIncidentId = null;
    if (body?.linkedIncidentId !== undefined && body.linkedIncidentId !== null && body.linkedIncidentId !== '') {
      const iid = Number(body.linkedIncidentId);
      const inc = effectiveDb.get('SELECT id, employee_id AS employeeId FROM employee_incidents WHERE id = ?', iid);
      if (!inc) throw new HttpError(404, 'Инцидент не найден');
      if (user.access !== 'super_admin' && Number(inc.employeeId) !== user.id) {
        throw new HttpError(403, 'Нет доступа к указанному инциденту');
      }
      linkedIncidentId = iid;
    }

    const requestCode = `SUP-${randomBytes(3).toString('hex').toUpperCase()}`;
    const nowSql = utcNowSql();

    const createdId = effectiveDb.tx(() => {
      const ins = effectiveDb.run(
        `INSERT INTO support_requests (
           request_code, employee_id, subject, description, category, priority,
           status, progress, unread_by_admin, unread_by_employee, resolution_description,
           linked_incident_id, last_activity_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'new', 0, 1, 0, '', ?, ?, ?, ?)`,
        requestCode, user.id, subject, description, category, priority,
        linkedIncidentId, nowSql, nowSql, nowSql
      );
      const rid = Number(ins.lastInsertRowid);
      for (const fid of fileIds) {
        effectiveDb.run(
          'INSERT INTO support_request_attachments (request_id, message_id, file_id, uploaded_by, created_at) VALUES (?, NULL, ?, ?, ?)',
          rid, fid, user.id, nowSql
        );
      }
      if (linkedIncidentId) {
        effectiveDb.run('UPDATE employee_incidents SET linked_request_id = ?, updated_at = ? WHERE id = ?', rid, nowSql, linkedIncidentId);
      }
      return rid;
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'support.request_create',
      targetType: 'support_request',
      targetId: createdId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { requestCode, category, priority, attachmentCount: fileIds.length },
    });

    if (typeof notify === 'function') {
      const saIds = getActiveSuperAdminIds(effectiveDb);
      if (saIds.length) {
        notify({
          recipientIds: saIds,
          type: 'support_new_request',
          i18n: {
            key: 'support_new_request',
            params: {
              requestCode,
              subject,
              employeeName: user.name,
              category,
              priority,
            },
          },
          actorUserId: user.id,
          url: `/#support/${createdId}`,
          allowDuplicate: false,
        });
      }
    }

    const row = effectiveDb.get(
      `SELECT sr.id, sr.request_code AS requestCode, sr.employee_id AS employeeId,
              u.name AS employeeName, u.email AS employeeEmail, COALESCE(ua.version, 0) AS employeeAvatarVersion,
              COALESCE(u.gender, 'unspecified') AS employeeGender, COALESCE(u.nationality, '') AS employeeNationality,
              COALESCE(NULLIF(d.name, ''), u.department, '') AS employeeDepartment, COALESCE(u.title, '') AS employeeTitle,
              sr.subject, sr.description, sr.category, sr.priority, sr.status, sr.progress,
              sr.unread_by_admin AS unreadByAdmin, sr.unread_by_employee AS unreadByEmployee,
              sr.read_by_admin_at AS readByAdminAt, sr.read_by_employee_at AS readByEmployeeAt,
              sr.resolution_description AS resolutionDescription, sr.resolved_by AS resolvedBy,
              '' AS resolvedByName, sr.resolved_at AS resolvedAt, sr.archived_at AS archivedAt,
              sr.converted_task_id AS convertedTaskId, sr.linked_incident_id AS linkedIncidentId,
              (SELECT COUNT(*) FROM support_request_attachments sra WHERE sra.request_id = sr.id) AS attachmentCount,
              0 AS messageCount,
              sr.last_activity_at AS lastActivityAt, sr.created_at AS createdAt, sr.updated_at AS updatedAt
       FROM support_requests sr
       JOIN users u ON u.id = sr.employee_id
       LEFT JOIN departments d ON d.id = u.department_id
       LEFT JOIN user_avatars ua ON ua.user_id = u.id
       WHERE sr.id = ?`,
      createdId
    );
    return { ok: true, request: formatSupportRequestSummary(row) };
  });

  /* ==================== List Support Requests & Archive ==================== */
  route('GET', '/api/support/requests', {}, ({ user, url }) => {
    const canViewAll = isAdminOrAbove(user);
    const reqEmpParam = url.searchParams.get('employeeId');
    const requestedEmployeeId = reqEmpParam ? Number(reqEmpParam) : null;
    if (!canViewAll && requestedEmployeeId && requestedEmployeeId !== user.id) {
      throw new HttpError(403, 'Нет доступа к обращениям других сотрудников');
    }

    const scope = String(url.searchParams.get('scope') || 'all').trim().toLowerCase(); // active | archive | all | mine
    const effectiveEmployeeId = canViewAll
      ? (scope === 'mine' ? user.id : requestedEmployeeId)
      : user.id;

    const department = String(url.searchParams.get('department') || '').trim().toLowerCase();
    const category = String(url.searchParams.get('category') || '').trim();
    const priority = String(url.searchParams.get('priority') || '').trim();
    const status = String(url.searchParams.get('status') || '').trim();
    const resolvedBy = Number(url.searchParams.get('resolvedBy') || 0) || null;
    const createdFrom = String(url.searchParams.get('createdFrom') || '').trim();
    const createdTo = String(url.searchParams.get('createdTo') || '').trim();
    const resolvedFrom = String(url.searchParams.get('resolvedFrom') || '').trim();
    const resolvedTo = String(url.searchParams.get('resolvedTo') || '').trim();
    const unreadOnly = url.searchParams.get('unreadOnly') === '1';
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const page = Math.max(1, Math.trunc(Number(url.searchParams.get('page')) || 1));
    const pageSize = Math.min(100, Math.max(5, Math.trunc(Number(url.searchParams.get('pageSize')) || 25)));

    const where = ['1=1'];
    const args = [];
    if (effectiveEmployeeId) { where.push('sr.employee_id = ?'); args.push(effectiveEmployeeId); }
    if (scope === 'active') where.push("sr.status IN ('new', 'under_review', 'in_progress', 'waiting_for_info')");
    else if (scope === 'archive') where.push("sr.status IN ('resolved', 'archived')");
    if (department) { where.push("lower(COALESCE(NULLIF(d.name, ''), u.department, '')) = ?"); args.push(department); }
    if (SUPPORT_CATEGORIES.includes(category)) { where.push('sr.category = ?'); args.push(category); }
    if (SUPPORT_PRIORITIES.includes(priority)) { where.push('sr.priority = ?'); args.push(priority); }
    if (SUPPORT_STATUSES.includes(status)) { where.push('sr.status = ?'); args.push(status); }
    if (resolvedBy) { where.push('sr.resolved_by = ?'); args.push(resolvedBy); }
    if (/^\d{4}-\d{2}-\d{2}/.test(createdFrom)) { where.push('sr.created_at >= ?'); args.push(`${createdFrom.slice(0, 10)} 00:00:00`); }
    if (/^\d{4}-\d{2}-\d{2}/.test(createdTo)) { where.push('sr.created_at <= ?'); args.push(`${createdTo.slice(0, 10)} 23:59:59`); }
    if (/^\d{4}-\d{2}-\d{2}/.test(resolvedFrom)) { where.push('sr.resolved_at >= ?'); args.push(`${resolvedFrom.slice(0, 10)} 00:00:00`); }
    if (/^\d{4}-\d{2}-\d{2}/.test(resolvedTo)) { where.push('sr.resolved_at <= ?'); args.push(`${resolvedTo.slice(0, 10)} 23:59:59`); }
    if (unreadOnly) {
      where.push(canViewAll && !effectiveEmployeeId ? 'sr.unread_by_admin = 1' : (effectiveEmployeeId === user.id && !canViewAll ? 'sr.unread_by_employee = 1' : 'sr.unread_by_admin = 1'));
    }
    if (q) {
      const like = `%${q}%`;
      where.push("(lower(sr.request_code) LIKE ? OR lower(sr.subject) LIKE ? OR lower(sr.description) LIKE ? OR lower(u.name) LIKE ?)");
      args.push(like, like, like, like);
    }

    let items = [];
    let total = 0;
    let totalPages = 1;
    let safePage = 1;
    let unreadCount = 0;
    let unresolvedCount = 0;

    try {
      total = Number(effectiveDb.get(
        `SELECT COUNT(*) AS n
         FROM support_requests sr
         JOIN users u ON u.id = sr.employee_id
         LEFT JOIN departments d ON d.id = u.department_id
         WHERE ${where.join(' AND ')}`,
        ...args
      )?.n || 0);
      totalPages = Math.max(1, Math.ceil(total / pageSize));
      safePage = Math.min(page, totalPages);
      const offset = (safePage - 1) * pageSize;

      const rows = effectiveDb.all(
        `SELECT sr.id, sr.request_code AS requestCode, sr.employee_id AS employeeId,
                u.name AS employeeName,
                CASE WHEN ? = 1 OR u.id = ? THEN u.email ELSE '' END AS employeeEmail,
                COALESCE(ua.version, 0) AS employeeAvatarVersion,
                COALESCE(u.gender, 'unspecified') AS employeeGender,
                COALESCE(u.nationality, '') AS employeeNationality,
                COALESCE(NULLIF(d.name, ''), u.department, '') AS employeeDepartment,
                COALESCE(u.title, '') AS employeeTitle,
                sr.subject, sr.description, sr.category, sr.priority, sr.status, sr.progress,
                sr.unread_by_admin AS unreadByAdmin, sr.unread_by_employee AS unreadByEmployee,
                sr.read_by_admin_at AS readByAdminAt, sr.read_by_employee_at AS readByEmployeeAt,
                sr.resolution_description AS resolutionDescription, sr.resolved_by AS resolvedBy,
                COALESCE(ru.name, '') AS resolvedByName, sr.resolved_at AS resolvedAt, sr.archived_at AS archivedAt,
                sr.converted_task_id AS convertedTaskId, sr.linked_incident_id AS linkedIncidentId,
                (SELECT COUNT(*) FROM support_request_attachments sra WHERE sra.request_id = sr.id) AS attachmentCount,
                (SELECT COUNT(*) FROM support_request_messages srm WHERE srm.request_id = sr.id${user.access === 'super_admin' ? '' : " AND srm.message_type <> 'internal_note'"}) AS messageCount,
                sr.last_activity_at AS lastActivityAt, sr.created_at AS createdAt, sr.updated_at AS updatedAt
         FROM support_requests sr
         JOIN users u ON u.id = sr.employee_id
         LEFT JOIN departments d ON d.id = u.department_id
         LEFT JOIN user_avatars ua ON ua.user_id = u.id
         LEFT JOIN users ru ON ru.id = sr.resolved_by
         WHERE ${where.join(' AND ')}
         ORDER BY sr.unread_by_admin DESC, sr.last_activity_at DESC, sr.id DESC
         LIMIT ${pageSize} OFFSET ${offset}`,
        canViewAll ? 1 : 0,
        user.id,
        ...args
      );
      items = rows.map(formatSupportRequestSummary);

      const counterRow = canViewAll && scope !== 'mine'
        ? effectiveDb.get(
            `SELECT COALESCE(SUM(CASE WHEN unread_by_admin = 1 THEN 1 ELSE 0 END), 0) AS unread,
                    COALESCE(SUM(CASE WHEN status NOT IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS unresolved
             FROM support_requests`
          )
        : effectiveDb.get(
            `SELECT COALESCE(SUM(CASE WHEN unread_by_employee = 1 THEN 1 ELSE 0 END), 0) AS unread,
                    COALESCE(SUM(CASE WHEN status NOT IN ('resolved', 'archived') THEN 1 ELSE 0 END), 0) AS unresolved
             FROM support_requests WHERE employee_id = ?`,
            user.id
          );
      unreadCount = Number(counterRow?.unread || 0);
      unresolvedCount = Number(counterRow?.unresolved || 0);
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    return {
      items,
      total,
      page: safePage,
      pageSize,
      totalPages,
      unreadCount,
      unresolvedCount,
      roleCapabilities: {
        canManage: user.access === 'super_admin',
        canRespondAsAdmin: user.access === 'super_admin',
        readOnly: user.access === 'admin',
      },
    };
  });

  /* ==================== Get Single Support Request (Marks Read Without Resolving) ==================== */
  route('GET', '/api/support/requests/:id', {}, ({ user, params }) => {
    const rid = Number(params.id);
    if (!Number.isInteger(rid) || rid <= 0) throw new HttpError(400, 'Некорректный ID обращения');
    const canViewAll = isAdminOrAbove(user);
    const reqRow = effectiveDb.get(
      `SELECT sr.id, sr.request_code AS requestCode, sr.employee_id AS employeeId,
              u.name AS employeeName,
              CASE WHEN ? = 1 OR u.id = ? THEN u.email ELSE '' END AS employeeEmail,
              COALESCE(ua.version, 0) AS employeeAvatarVersion,
              COALESCE(u.gender, 'unspecified') AS employeeGender,
              COALESCE(u.nationality, '') AS employeeNationality,
              COALESCE(NULLIF(d.name, ''), u.department, '') AS employeeDepartment,
              COALESCE(u.title, '') AS employeeTitle,
              sr.subject, sr.description, sr.category, sr.priority, sr.status, sr.progress,
              sr.unread_by_admin AS unreadByAdmin, sr.unread_by_employee AS unreadByEmployee,
              sr.read_by_admin_at AS readByAdminAt, sr.read_by_employee_at AS readByEmployeeAt,
              sr.resolution_description AS resolutionDescription, sr.resolved_by AS resolvedBy,
              COALESCE(ru.name, '') AS resolvedByName, sr.resolved_at AS resolvedAt, sr.archived_at AS archivedAt,
              sr.converted_task_id AS convertedTaskId, sr.linked_incident_id AS linkedIncidentId,
              sr.last_activity_at AS lastActivityAt, sr.created_at AS createdAt, sr.updated_at AS updatedAt
       FROM support_requests sr
       JOIN users u ON u.id = sr.employee_id
       LEFT JOIN departments d ON d.id = u.department_id
       LEFT JOIN user_avatars ua ON ua.user_id = u.id
       LEFT JOIN users ru ON ru.id = sr.resolved_by
       WHERE sr.id = ?`,
      canViewAll ? 1 : 0, user.id, rid
    );
    if (!reqRow) throw new HttpError(404, 'Обращение не найдено');
    if (!canViewAll && Number(reqRow.employeeId) !== user.id) {
      throw new HttpError(403, 'Нет доступа к этому обращению');
    }

    const nowSql = utcNowSql();
    // Super Admin opening marks read ONLY (never marks resolved). Admin read-only view leaves unread_by_admin intact!
    if (user.access === 'super_admin' && reqRow.unreadByAdmin) {
      effectiveDb.run(
        'UPDATE support_requests SET unread_by_admin = 0, read_by_admin_at = COALESCE(read_by_admin_at, ?) WHERE id = ?',
        nowSql, rid
      );
      reqRow.unreadByAdmin = 0;
      reqRow.readByAdminAt = reqRow.readByAdminAt || nowSql;
    }
    if (Number(reqRow.employeeId) === user.id && reqRow.unreadByEmployee) {
      effectiveDb.run(
        'UPDATE support_requests SET unread_by_employee = 0, read_by_employee_at = COALESCE(read_by_employee_at, ?) WHERE id = ?',
        nowSql, rid
      );
      reqRow.unreadByEmployee = 0;
      reqRow.readByEmployeeAt = reqRow.readByEmployeeAt || nowSql;
    }

    const messages = effectiveDb.all(
      `SELECT m.id, m.request_id AS requestId, m.author_user_id AS authorUserId,
              COALESCE(u.name, '') AS authorName, COALESCE(u.access, '') AS authorRole,
              COALESCE(ua.version, 0) AS authorAvatarVersion, COALESCE(u.gender, 'unspecified') AS authorGender,
              m.message_type AS messageType, m.body, m.progress_value AS progressValue,
              m.status_value AS statusValue, m.created_at AS createdAt
       FROM support_request_messages m
       LEFT JOIN users u ON u.id = m.author_user_id
       LEFT JOIN user_avatars ua ON ua.user_id = u.id
       WHERE m.request_id = ?${user.access === 'super_admin' ? '' : " AND m.message_type <> 'internal_note'"}
       ORDER BY m.id ASC`,
      rid
    ).map(m => ({
      ...m,
      id: Number(m.id),
      authorUserId: m.authorUserId ? Number(m.authorUserId) : null,
      authorAvatarVersion: Number(m.authorAvatarVersion || 0),
    }));

    const attachments = effectiveDb.all(
      `SELECT sra.id AS attId, sra.message_id AS messageId, sra.file_id AS fileId,
              f.original_name AS originalName, f.mime_type AS mimeType, f.size_bytes AS sizeBytes,
              sra.uploaded_by AS uploadedBy, COALESCE(u.name, '') AS uploadedByName, sra.created_at AS createdAt
       FROM support_request_attachments sra
       JOIN files f ON f.id = sra.file_id
       LEFT JOIN support_request_messages m ON m.id = sra.message_id
       LEFT JOIN users u ON u.id = sra.uploaded_by
       WHERE sra.request_id = ? AND f.status = 'active'${user.access === 'super_admin' ? '' : " AND (sra.message_id IS NULL OR COALESCE(m.message_type, '') <> 'internal_note')"}
       ORDER BY sra.id ASC`,
      rid
    ).map(a => ({
      ...a,
      attId: Number(a.attId),
      messageId: a.messageId ? Number(a.messageId) : null,
      fileId: Number(a.fileId),
      sizeBytes: Number(a.sizeBytes || 0),
      downloadUrl: `/api/v1/support/attachments/${a.fileId}/download`,
      previewUrl: `/api/v1/support/attachments/${a.fileId}/download?inline=1`,
    }));

    let linkedIncident = null;
    if (reqRow.linkedIncidentId) {
      linkedIncident = effectiveDb.get(
        `SELECT id, incident_code AS incidentCode, component, category, severity, status, sanitized_message AS sanitizedMessage, last_seen_at AS lastSeenAt
         FROM employee_incidents WHERE id = ?`,
        reqRow.linkedIncidentId
      ) || null;
    }

    let convertedTask = null;
    if (reqRow.convertedTaskId) {
      convertedTask = effectiveDb.get(
        `SELECT t.id, t.title, t.status, t.priority, t.project_id AS projectId, COALESCE(p.name, '') AS projectName
         FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?`,
        reqRow.convertedTaskId
      ) || null;
    }

    return {
      request: formatSupportRequestSummary({ ...reqRow, attachmentCount: attachments.length, messageCount: messages.length }),
      messages,
      attachments,
      linkedIncident,
      convertedTask,
      roleCapabilities: {
        canManage: user.access === 'super_admin',
        canReply: user.access === 'super_admin' || Number(reqRow.employeeId) === user.id,
        readOnly: user.access === 'admin',
      },
    };
  });

  /* ==================== Reply or Add Administrative Investigation Note ==================== */
  route('POST', '/api/support/requests/:id/messages', { statusCode: 201, maxBodyBytes: 16 * 1024 }, ({ user, params, body, ip, userAgent }) => {
    const rid = Number(params.id);
    if (!Number.isInteger(rid) || rid <= 0) throw new HttpError(400, 'Некорректный ID обращения');
    rejectUnknownFields(body || {}, ['body', 'messageType', 'fileIds']);

    const reqRow = effectiveDb.get('SELECT * FROM support_requests WHERE id = ?', rid);
    if (!reqRow) throw new HttpError(404, 'Обращение не найдено');

    const isSA = user.access === 'super_admin';
    const isOwner = Number(reqRow.employee_id) === user.id;
    // Regular Admin has strictly read-only access to support requests!
    if (!isSA && !isOwner) {
      throw new HttpError(403, 'Недостаточно прав для ответа на обращение');
    }

    const msgType = body?.messageType === 'internal_note' ? 'internal_note' : 'reply';
    if (msgType === 'internal_note' && !isSA) {
      throw new HttpError(403, 'Только Super Admin может добавлять внутренние заметки расследования');
    }

    const msgBody = str(body?.body || '', 'Сообщение', { required: false, max: 6000 }).trim();
    const fileIds = sanitizeFileIdList(effectiveDb, user, body?.fileIds || []);
    if (!msgBody && !fileIds.length) {
      throw new HttpError(400, 'Введите текст сообщения или прикрепите файл');
    }

    const nowSql = utcNowSql();
    const msgId = effectiveDb.tx(() => {
      const ins = effectiveDb.run(
        `INSERT INTO support_request_messages (request_id, author_user_id, message_type, body, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        rid, user.id, msgType, msgBody, nowSql
      );
      const mid = Number(ins.lastInsertRowid);
      for (const fid of fileIds) {
        effectiveDb.run(
          'INSERT INTO support_request_attachments (request_id, message_id, file_id, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?)',
          rid, mid, fid, user.id, nowSql
        );
      }
      if (msgType !== 'internal_note') {
        if (isSA) {
          effectiveDb.run(
            'UPDATE support_requests SET unread_by_employee = 1, unread_by_admin = 0, last_activity_at = ?, updated_at = ? WHERE id = ?',
            nowSql, nowSql, rid
          );
        } else {
          // Employee reply marks unread for Super Admin & moves waiting_for_info back to under_review
          effectiveDb.run(
            `UPDATE support_requests
             SET unread_by_admin = 1,
                 status = CASE WHEN status = 'waiting_for_info' THEN 'under_review' ELSE status END,
                 last_activity_at = ?, updated_at = ?
             WHERE id = ?`,
            nowSql, nowSql, rid
          );
        }
      }
      return mid;
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: msgType === 'internal_note' ? 'support.internal_note' : 'support.reply',
      targetType: 'support_request',
      targetId: rid,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { requestCode: reqRow.request_code, attachmentCount: fileIds.length },
    });

    if (msgType !== 'internal_note' && typeof notify === 'function') {
      const recipients = isSA
        ? [Number(reqRow.employee_id)]
        : getActiveSuperAdminIds(effectiveDb);
      if (recipients.length) {
        notify({
          recipientIds: recipients,
          type: 'support_reply',
          i18n: {
            key: 'support_reply',
            params: {
              requestCode: reqRow.request_code,
              subject: reqRow.subject,
              actorName: user.name,
              snippet: msgBody.slice(0, 140),
            },
          },
          actorUserId: user.id,
          url: `/#support/${rid}`,
          allowDuplicate: false,
        });
      }
    }

    return { ok: true, id: msgId, requestId: rid };
  });

  /* ==================== Super Admin Manage / Progress / Resolve / Archive / Reopen ==================== */
  route('PUT', '/api/support/requests/:id', { roles: ['super_admin'], maxBodyBytes: 16 * 1024 }, ({ user, params, body, ip, userAgent }) => {
    const rid = Number(params.id);
    if (!Number.isInteger(rid) || rid <= 0) throw new HttpError(400, 'Некорректный ID обращения');
    rejectUnknownFields(body || {}, ['priority', 'status', 'progress', 'resolutionDescription', 'linkedIncidentId', 'reopen']);

    const cur = effectiveDb.get('SELECT * FROM support_requests WHERE id = ?', rid);
    if (!cur) throw new HttpError(404, 'Обращение не найдено');

    let nextPriority = cur.priority;
    if (body?.priority !== undefined) {
      if (!SUPPORT_PRIORITIES.includes(body.priority)) throw new HttpError(400, 'Некорректный приоритет');
      nextPriority = body.priority;
    }

    let nextProgress = Number(cur.progress || 0);
    if (body?.progress !== undefined) {
      const pVal = Math.trunc(Number(body.progress));
      if (!Number.isInteger(pVal) || pVal < 0 || pVal > 100) {
        throw new HttpError(400, 'Прогресс выполнения должен быть от 0 до 100%');
      }
      nextProgress = pVal;
    }

    let nextStatus = cur.status;
    if (body?.status !== undefined) {
      if (!SUPPORT_STATUSES.includes(body.status)) throw new HttpError(400, 'Некорректный статус обращения');
      nextStatus = body.status;
    }

    const resDesc = body?.resolutionDescription !== undefined
      ? str(body.resolutionDescription, 'Описание решения', { max: 4000 }).trim()
      : String(cur.resolution_description || '').trim();

    if (body?.reopen) {
      nextStatus = ['new', 'under_review', 'in_progress', 'waiting_for_info'].includes(nextStatus) ? nextStatus : 'in_progress';
      if (nextProgress >= 100) nextProgress = 75;
    } else if (nextProgress === 100 || nextStatus === 'resolved') {
      if (!resDesc) {
        throw new HttpError(400, 'При достижении 100% обязательно укажите описание решения', 'RESOLUTION_REQUIRED');
      }
      nextProgress = 100;
      nextStatus = 'resolved';
    } else if (nextStatus === 'archived' && !resDesc && cur.status !== 'resolved' && cur.status !== 'archived') {
      throw new HttpError(400, 'Перед архивацией укажите описание решения', 'RESOLUTION_REQUIRED');
    }

    let linkedIncidentId = cur.linked_incident_id;
    if (body?.linkedIncidentId !== undefined) {
      if (body.linkedIncidentId === null || body.linkedIncidentId === '') linkedIncidentId = null;
      else {
        const iid = Number(body.linkedIncidentId);
        const inc = effectiveDb.get('SELECT id FROM employee_incidents WHERE id = ?', iid);
        if (!inc) throw new HttpError(404, 'Инцидент не найден');
        linkedIncidentId = iid;
      }
    }

    const nowSql = utcNowSql();
    const becameResolved = nextStatus === 'resolved' && cur.status !== 'resolved';
    const isCompletedState = nextStatus === 'resolved' || nextStatus === 'archived';
    const resolvedBy = isCompletedState ? (cur.resolved_by || user.id) : null;
    const resolvedAt = isCompletedState ? (cur.resolved_at || nowSql) : null;
    const archivedAt = isCompletedState ? (cur.archived_at || nowSql) : null;

    effectiveDb.tx(() => {
      effectiveDb.run(
        `UPDATE support_requests
         SET priority = ?, status = ?, progress = ?,
             resolution_description = ?, resolved_by = ?, resolved_at = ?, archived_at = ?,
             linked_incident_id = ?, unread_by_admin = 0,
             unread_by_employee = CASE WHEN ? = 1 OR ? <> ? OR ? <> ? THEN 1 ELSE unread_by_employee END,
             last_activity_at = ?, updated_at = ?
         WHERE id = ?`,
        nextPriority,
        nextStatus,
        nextProgress,
        resDesc,
        resolvedBy,
        resolvedAt,
        archivedAt,
        linkedIncidentId,
        becameResolved ? 1 : 0,
        nextStatus, cur.status,
        nextProgress, Number(cur.progress || 0),
        nowSql,
        nowSql,
        rid
      );
      if (linkedIncidentId) {
        effectiveDb.run('UPDATE employee_incidents SET linked_request_id = ?, updated_at = ? WHERE id = ?', rid, nowSql, linkedIncidentId);
      }
      if (nextStatus !== cur.status || nextProgress !== Number(cur.progress || 0)) {
        const changeText = becameResolved
          ? `Выполнено на 100%. Решение: ${resDesc}`
          : (body?.reopen ? `Обращение открыто повторно (${nextProgress}%)` : `Статус: ${nextStatus} · Прогресс: ${nextProgress}%`);
        effectiveDb.run(
          `INSERT INTO support_request_messages (request_id, author_user_id, message_type, body, progress_value, status_value, created_at)
           VALUES (?, ?, 'status_change', ?, ?, ?, ?)`,
          rid, user.id, changeText, nextProgress, nextStatus, nowSql
        );
      }
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: becameResolved ? 'support.request_resolve' : (body?.reopen ? 'support.request_reopen' : 'support.request_update'),
      targetType: 'support_request',
      targetId: rid,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { requestCode: cur.request_code, fromStatus: cur.status, toStatus: nextStatus, progress: nextProgress },
    });

    if (becameResolved && typeof notify === 'function') {
      notify({
        recipientIds: [Number(cur.employee_id)],
        type: 'support_resolved',
        i18n: {
          key: 'support_resolved',
          params: {
            requestCode: cur.request_code,
            subject: cur.subject,
            actorName: user.name,
            resolutionDescription: resDesc.slice(0, 180),
          },
        },
        actorUserId: user.id,
        url: `/#support/${rid}`,
        allowDuplicate: false,
      });
    } else if (body?.reopen && typeof notify === 'function') {
      notify({
        recipientIds: [Number(cur.employee_id)],
        type: 'support_reply',
        i18n: {
          key: 'support_reply',
          params: {
            requestCode: cur.request_code,
            subject: cur.subject,
            actorName: user.name,
            snippet: `${nextStatus} (${nextProgress}%)`,
          },
        },
        actorUserId: user.id,
        url: `/#support/${rid}`,
        allowDuplicate: false,
      });
    }

    const updated = effectiveDb.get(
      `SELECT sr.id, sr.request_code AS requestCode, sr.employee_id AS employeeId,
              u.name AS employeeName, u.email AS employeeEmail, COALESCE(ua.version, 0) AS employeeAvatarVersion,
              COALESCE(u.gender, 'unspecified') AS employeeGender, COALESCE(u.nationality, '') AS employeeNationality,
              COALESCE(NULLIF(d.name, ''), u.department, '') AS employeeDepartment, COALESCE(u.title, '') AS employeeTitle,
              sr.subject, sr.description, sr.category, sr.priority, sr.status, sr.progress,
              sr.unread_by_admin AS unreadByAdmin, sr.unread_by_employee AS unreadByEmployee,
              sr.read_by_admin_at AS readByAdminAt, sr.read_by_employee_at AS readByEmployeeAt,
              sr.resolution_description AS resolutionDescription, sr.resolved_by AS resolvedBy,
              COALESCE(ru.name, '') AS resolvedByName, sr.resolved_at AS resolvedAt, sr.archived_at AS archivedAt,
              sr.converted_task_id AS convertedTaskId, sr.linked_incident_id AS linkedIncidentId,
              (SELECT COUNT(*) FROM support_request_attachments sra WHERE sra.request_id = sr.id) AS attachmentCount,
              (SELECT COUNT(*) FROM support_request_messages srm WHERE srm.request_id = sr.id) AS messageCount,
              sr.last_activity_at AS lastActivityAt, sr.created_at AS createdAt, sr.updated_at AS updatedAt
       FROM support_requests sr
       JOIN users u ON u.id = sr.employee_id
       LEFT JOIN departments d ON d.id = u.department_id
       LEFT JOIN user_avatars ua ON ua.user_id = u.id
       LEFT JOIN users ru ON ru.id = sr.resolved_by
       WHERE sr.id = ?`,
      rid
    );
    return { ok: true, request: formatSupportRequestSummary(updated) };
  });

  /* ==================== Convert Support Request into Regular Task (Super Admin Only) ==================== */
  route('POST', '/api/support/requests/:id/convert-to-task', { roles: ['super_admin'], statusCode: 201, maxBodyBytes: 8 * 1024 }, ({ user, params, body, ip, userAgent }) => {
    const rid = Number(params.id);
    if (!Number.isInteger(rid) || rid <= 0) throw new HttpError(400, 'Некорректный ID обращения');
    rejectUnknownFields(body || {}, ['projectId', 'assigneeId', 'priority', 'due', 'title']);

    const reqRow = effectiveDb.get(
      `SELECT sr.*, u.name AS employeeName FROM support_requests sr JOIN users u ON u.id = sr.employee_id WHERE sr.id = ?`,
      rid
    );
    if (!reqRow) throw new HttpError(404, 'Обращение не найдено');

    let projectId = body?.projectId ? Number(body.projectId) : null;
    if (!projectId) {
      const p = effectiveDb.get("SELECT id FROM projects WHERE status <> 'done' ORDER BY id ASC LIMIT 1")
        || effectiveDb.get('SELECT id FROM projects ORDER BY id ASC LIMIT 1');
      if (!p) throw new HttpError(400, 'Создайте хотя бы один проект перед преобразованием в задачу');
      projectId = Number(p.id);
    } else {
      const p = effectiveDb.get('SELECT id FROM projects WHERE id = ?', projectId);
      if (!p) throw new HttpError(404, 'Проект не найден');
    }

    const assigneeId = body?.assigneeId ? Number(body.assigneeId) : user.id;
    const priority = SUPPORT_PRIORITIES.includes(body?.priority) ? body.priority : reqRow.priority;
    const title = str(body?.title || `[${reqRow.request_code}] ${reqRow.subject}`, 'title', { required: true, max: 200 });
    const due = body?.due && /^\d{4}-\d{2}-\d{2}$/.test(String(body.due)) ? String(body.due) : null;
    const desc = [
      `Обращение в поддержку: ${reqRow.request_code}`,
      `Сотрудник: ${reqRow.employeeName}`,
      `Категория: ${reqRow.category}`,
      '',
      reqRow.description,
    ].join('\n').slice(0, 9500);
    const nowSql = utcNowSql();

    const taskId = effectiveDb.tx(() => {
      const ins = effectiveDb.run(
        `INSERT INTO tasks (project_id, title, description, status, priority, assignee_id, due_date, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?)`,
        projectId, title, desc, priority, assigneeId, due, user.id, nowSql, nowSql
      );
      const tid = Number(ins.lastInsertRowid);
      const atts = effectiveDb.all(
        `SELECT f.id, f.original_name AS originalName, f.mime_type AS mimeType, f.size_bytes AS sizeBytes
         FROM support_request_attachments sra JOIN files f ON f.id = sra.file_id
         WHERE sra.request_id = ? AND f.status = 'active'`,
        rid
      );
      for (const a of atts) {
        try {
          effectiveDb.run(
            `INSERT INTO external_file_links (
               provider, remote_file_id, file_name, mime_type, size_bytes, web_url, preview_url,
               target_type, project_id, task_id, attached_by, internal_file_id, created_at
             ) VALUES ('platform', ?, ?, ?, ?, ?, ?, 'task', ?, ?, ?, ?, ?)`,
            String(a.id), a.originalName, a.mimeType, Number(a.sizeBytes || 0),
            `/api/v1/files/${a.id}/download`, `/api/v1/files/${a.id}/download?inline=1`,
            projectId, tid, user.id, a.id, nowSql
          );
        } catch { /* ignore if external_file_links unavailable in minimal test db */ }
      }
      effectiveDb.run(
        "UPDATE support_requests SET converted_task_id = ?, status = CASE WHEN status = 'new' THEN 'in_progress' ELSE status END, last_activity_at = ?, updated_at = ? WHERE id = ?",
        tid, nowSql, nowSql, rid
      );
      effectiveDb.run(
        `INSERT INTO support_request_messages (request_id, author_user_id, message_type, body, created_at)
         VALUES (?, ?, 'status_change', ?, ?)`,
        rid, user.id, `Создана задача #${tid}: ${title}`, nowSql
      );
      return tid;
    });

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'support.convert_to_task',
      targetType: 'task',
      targetId: taskId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { requestId: rid, requestCode: reqRow.request_code, projectId },
    });

    return { ok: true, taskId, requestId: rid };
  });
}
