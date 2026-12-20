import path from 'node:path';
import fs from 'node:fs';
import { ensurePrivateDir, hardenFilePermissions } from '../core/config.mjs';
import { decryptBuffer, deriveSubkey, encryptBuffer, randomUuid, sha256Hex } from '../auth/crypto.mjs';
import { canAccessProject, canEditEmployeeHrFields, canViewEmployeeProfile, canViewSensitiveHrFields, canViewTask } from '../auth/rbac.mjs';
import { HttpError } from '../core/validation.mjs';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB

const ALLOWED_TYPES = new Map([
  ['.pdf', { mime: 'application/pdf', check: buf => buf.subarray(0, 5).equals(Buffer.from('%PDF-')) }],
  ['.png', { mime: 'image/png', check: buf => buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) }],
  ['.jpg', { mime: 'image/jpeg', check: buf => buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff }],
  ['.jpeg', { mime: 'image/jpeg', check: buf => buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff }],
  ['.webp', {
    mime: 'image/webp',
    check: buf => buf.length >= 12
      && buf.subarray(0, 4).equals(Buffer.from('RIFF'))
      && buf.subarray(8, 12).equals(Buffer.from('WEBP')),
  }],
  ['.txt', {
    mime: 'text/plain; charset=utf-8',
    check: buf => !buf.includes(0x00),
  }],
  ['.docx', {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    check: buf => buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])),
  }],
  ['.xlsx', {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    check: buf => buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])),
  }],
]);

function fileSubkey(cfg) {
  return deriveSubkey(cfg.dataKey, 'document-encryption-v1');
}

export function sanitizeOriginalFilename(rawName) {
  const base = path.basename(String(rawName || '').replace(/\\/g, '/').replace(/\0/g, '')).trim();
  const safe = base.replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 180);
  if (!safe || safe === '.' || safe === '..') {
    throw new HttpError(400, 'Недопустимое имя файла');
  }
  return safe;
}

export function validateFilePayload(rawName, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new HttpError(400, 'Файл пуст');
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new HttpError(413, `Файл превышает максимальный размер (${MAX_UPLOAD_BYTES / (1024 * 1024)} МБ)`);
  }
  const safeName = sanitizeOriginalFilename(rawName);
  const ext = path.extname(safeName).toLowerCase();
  const spec = ALLOWED_TYPES.get(ext);
  if (!spec) {
    throw new HttpError(400, `Запрещённый тип файла (${ext || 'без расширения'}). Разрешены: pdf, png, jpg, webp, txt, docx, xlsx`);
  }
  if (!spec.check(buffer)) {
    throw new HttpError(400, 'Содержимое файла не соответствует заявленному типу (magic-bytes проверка не пройдена)');
  }
  return { safeName, ext, mimeType: spec.mime };
}

/**
 * HR-side management of an employee's documents follows the HR profile rules: HR never manages a Super Admin's
 * records, and nobody but a Super Admin manages their own HR (employee_hr) records.
 */
function hrMayManageEmployee(db, actor, ownerUserId) {
  if (!canEditEmployeeHrFields(actor) || !ownerUserId) return false;
  if (actor.access === 'super_admin') return true;
  const owner = db.get('SELECT access FROM users WHERE id = ?', ownerUserId);
  return Boolean(owner) && owner.access !== 'super_admin';
}

export function canUploadDocument(db, actor, { scope, ownerUserId, projectId, taskId }) {
  if (!actor) return false;
  if (scope === 'employee_hr') {
    if (ownerUserId === actor.id && actor.access !== 'super_admin') return false;
    return hrMayManageEmployee(db, actor, ownerUserId);
  }
  if (scope === 'employee_self') {
    return Boolean(ownerUserId) && (ownerUserId === actor.id || hrMayManageEmployee(db, actor, ownerUserId));
  }
  if (scope === 'project') {
    return Boolean(projectId) && canAccessProject(db, actor, projectId);
  }
  if (scope === 'task') {
    if (!taskId) return false;
    const t = db.get('SELECT id, project_id AS projectId, assignee_id AS assigneeId, created_by AS createdBy FROM tasks WHERE id = ?', taskId);
    if (!t) throw new HttpError(404, 'Задача не найдена');
    return canViewTask(db, actor, t) && actor.access !== 'hr';
  }
  return false;
}

export function canAccessDocument(db, actor, doc) {
  if (!actor || !doc) return false;
  if (doc.scope === 'employee_hr') {
    return canViewSensitiveHrFields(actor);
  }
  if (doc.scope === 'employee_self') {
    return doc.ownerUserId === actor.id || canViewEmployeeProfile(actor, doc.ownerUserId);
  }
  if (doc.scope === 'project') {
    return canAccessProject(db, actor, doc.projectId);
  }
  if (doc.scope === 'task') {
    const t = db.get('SELECT id, project_id AS projectId, assignee_id AS assigneeId, created_by AS createdBy FROM tasks WHERE id = ?', doc.taskId);
    return t ? canViewTask(db, actor, t) : false;
  }
  return false;
}

export function canDeleteDocument(db, actor, doc) {
  if (!actor || !doc) return false;
  if (actor.access === 'super_admin' || actor.access === 'admin') return true;
  if (doc.scope === 'employee_hr') return actor.access === 'hr' && doc.ownerUserId !== actor.id && hrMayManageEmployee(db, actor, doc.ownerUserId);
  if (doc.scope === 'employee_self') return doc.ownerUserId === actor.id || (actor.access === 'hr' && hrMayManageEmployee(db, actor, doc.ownerUserId));
  return doc.uploadedBy === actor.id;
}

export function saveEncryptedDocument(db, cfg, actor, {
  filename,
  buffer,
  scope,
  ownerUserId = null,
  projectId = null,
  taskId = null,
}) {
  if (!['employee_hr', 'employee_self', 'project', 'task'].includes(scope)) {
    throw new HttpError(400, 'Недопустимая область документа');
  }
  if (!canUploadDocument(db, actor, { scope, ownerUserId, projectId, taskId })) {
    throw new HttpError(403, 'Недостаточно прав для загрузки документа в этот раздел');
  }
  if (ownerUserId && !db.recordExists('users', ownerUserId)) {
    throw new HttpError(400, 'Сотрудник не найден');
  }
  if (projectId && !db.recordExists('projects', projectId)) {
    throw new HttpError(400, 'Проект не найден');
  }
  if (taskId && !db.recordExists('tasks', taskId)) {
    throw new HttpError(400, 'Задача не найдена');
  }

  const { safeName, mimeType } = validateFilePayload(filename, buffer);
  const docUuid = randomUuid();
  const storedName = `${docUuid}.bin.enc`;
  const sha = sha256Hex(buffer);

  ensurePrivateDir(cfg.uploadsDir);
  const targetPath = path.resolve(cfg.uploadsDir, storedName);
  if (!targetPath.startsWith(path.resolve(cfg.uploadsDir) + path.sep)) {
    throw new HttpError(400, 'Недопустимый путь хранения');
  }

  const { iv, tag, encrypted } = encryptBuffer(buffer, fileSubkey(cfg), docUuid);
  const packed = Buffer.concat([Buffer.from('STF1', 'ascii'), iv, tag, encrypted]);
  const tmpPath = `${targetPath}.tmp`;
  fs.writeFileSync(tmpPath, packed, { mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);
  hardenFilePermissions(targetPath);

  const r = db.run(
    `INSERT INTO documents (uuid, scope, owner_user_id, project_id, task_id, uploaded_by, original_name, stored_name, mime_type, size_bytes, sha256, encrypted)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    docUuid,
    scope,
    ownerUserId,
    projectId,
    taskId,
    actor.id,
    safeName,
    storedName,
    mimeType,
    buffer.length,
    sha
  );

  return db.get(
    `SELECT id, uuid, scope, owner_user_id AS ownerUserId, project_id AS projectId, task_id AS taskId,
            uploaded_by AS uploadedBy, original_name AS originalName, mime_type AS mimeType,
            size_bytes AS sizeBytes, sha256, created_at AS createdAt
     FROM documents WHERE id = ?`,
    Number(r.lastInsertRowid)
  );
}

export function readDecryptedDocument(db, cfg, actor, docId) {
  const doc = db.get(
    `SELECT id, uuid, scope, owner_user_id AS ownerUserId, project_id AS projectId, task_id AS taskId,
            uploaded_by AS uploadedBy, original_name AS originalName, stored_name AS storedName,
            mime_type AS mimeType, size_bytes AS sizeBytes, sha256, encrypted
     FROM documents WHERE id = ?`,
    docId
  );
  if (!doc) throw new HttpError(404, 'Документ не найден');
  if (!canAccessDocument(db, actor, doc)) {
    throw new HttpError(403, 'Нет доступа к документу');
  }

  const uploadsRoot = path.resolve(cfg.uploadsDir);
  const filePath = path.resolve(uploadsRoot, path.basename(doc.storedName));
  if (!filePath.startsWith(uploadsRoot + path.sep) || !fs.existsSync(filePath)) {
    throw new HttpError(404, 'Файл документа отсутствует на диске');
  }

  const packed = fs.readFileSync(filePath);
  let plain;
  if (doc.encrypted) {
    if (packed.length < 4 + 12 + 16 + 1 || !packed.subarray(0, 4).equals(Buffer.from('STF1', 'ascii'))) {
      throw new HttpError(500, 'Повреждён заголовок зашифрованного файла');
    }
    const iv = packed.subarray(4, 16);
    const tag = packed.subarray(16, 32);
    const ct = packed.subarray(32);
    plain = decryptBuffer(ct, iv, tag, fileSubkey(cfg), doc.uuid);
  } else {
    plain = packed;
  }

  if (sha256Hex(plain) !== doc.sha256) {
    throw new HttpError(500, 'Нарушена целостность файла (SHA-256 mismatch)');
  }
  return { doc, buffer: plain };
}

export function deleteStoredDocument(db, cfg, actor, docId) {
  const doc = db.get(
    `SELECT id, scope, owner_user_id AS ownerUserId, project_id AS projectId, task_id AS taskId,
            uploaded_by AS uploadedBy, stored_name AS storedName, original_name AS originalName
     FROM documents WHERE id = ?`,
    docId
  );
  if (!doc) throw new HttpError(404, 'Документ не найден');
  if (!canDeleteDocument(db, actor, doc)) {
    throw new HttpError(403, 'Недостаточно прав для удаления документа');
  }
  db.run('DELETE FROM documents WHERE id = ?', docId);
  const uploadsRoot = path.resolve(cfg.uploadsDir);
  const filePath = path.resolve(uploadsRoot, path.basename(doc.storedName));
  if (filePath.startsWith(uploadsRoot + path.sep)) {
    fs.rmSync(filePath, { force: true });
  }
  return doc;
}
