import { RAW_RESPONSE } from '../core/http.mjs';
import { utcNowSql, utcShiftSql } from '../db/db.mjs';
import { isAdminOrAbove, hasPermission } from '../auth/rbac.mjs';
import {
  canUserAccessFile,
  evaluateAndRecordStorageAlerts,
  getDiskAndStorageStats,
  getEffectiveUserQuota,
  getStorageSettings,
  handleStreamingUpload,
  purgeFileRecord,
  runStorageCleanup,
  streamDecryptedFileDownload,
} from './storage.mjs';
import { HttpError, num, oneOf, pickAllowed, rejectUnknownFields, str } from '../core/validation.mjs';

export function registerStorageRoutes(route, db, cfg) {
  const fileRoute = (method, pattern, opts, handler) =>
    route(method, pattern, opts, ctx => {
      if (!hasPermission(ctx.user, 'files')) {
        throw new HttpError(403, 'Раздел «Файлы» отключён для вашей учётной записи');
      }
      return handler(ctx);
    });

  /* ==================== Employee File Management & Transfers ==================== */
  fileRoute('GET', '/api/files', {}, ({ user, url }) => {
    const statusFilter = url.searchParams.get('status') === 'trashed' ? 'trashed' : 'active';
    const folderIdParam = url.searchParams.get('folderId');
    const taskIdParam = url.searchParams.get('taskId');

    const folders = db.all(
      'SELECT id, owner_id AS ownerId, parent_id AS parentId, name, created_at AS createdAt FROM folders WHERE owner_id = ? ORDER BY name',
      user.id
    );

    const ownFiles = db.all(
      `SELECT f.id, f.uuid, f.owner_id AS ownerId, u.name AS ownerName, f.folder_id AS folderId,
              f.task_id AS taskId, f.project_id AS projectId, f.blob_sha256 AS sha256,
              f.original_name AS originalName, f.mime_type AS mimeType, f.ext, f.size_bytes AS sizeBytes,
              f.status, f.trashed_at AS trashedAt, f.expires_at AS expiresAt, f.created_at AS createdAt
       FROM files f JOIN users u ON u.id = f.owner_id
       WHERE f.owner_id = ? AND f.status = ?
       ORDER BY f.id DESC`,
      user.id, statusFilter
    );

    const sharedFiles = statusFilter === 'active'
      ? db.all(
          `SELECT f.id, f.uuid, f.owner_id AS ownerId, u.name AS ownerName, f.folder_id AS folderId,
                  f.task_id AS taskId, f.project_id AS projectId, f.blob_sha256 AS sha256,
                  f.original_name AS originalName, f.mime_type AS mimeType, f.ext, f.size_bytes AS sizeBytes,
                  f.status, f.expires_at AS expiresAt, f.created_at AS createdAt,
                  fs.id AS shareId, fs.permission AS sharePermission, fs.note AS shareNote, fs.expires_at AS shareExpiresAt
           FROM file_shares fs
           JOIN files f ON f.id = fs.file_id
           JOIN users u ON u.id = f.owner_id
           WHERE fs.shared_with = ? AND f.status = 'active'
             AND (fs.expires_at IS NULL OR fs.expires_at >= ?)
           ORDER BY fs.id DESC`,
          user.id, utcNowSql()
        )
      : [];

    let taskFiles = [];
    if (statusFilter === 'active') {
      const candidates = db.all(
        `SELECT f.id, f.uuid, f.owner_id AS ownerId, u.name AS ownerName, f.folder_id AS folderId,
                f.task_id AS taskId, f.project_id AS projectId, f.blob_sha256 AS sha256,
                f.original_name AS originalName, f.mime_type AS mimeType, f.ext, f.size_bytes AS sizeBytes,
                f.status, f.expires_at AS expiresAt, f.created_at AS createdAt
         FROM files f JOIN users u ON u.id = f.owner_id
         WHERE f.task_id IS NOT NULL AND f.status = 'active' AND f.owner_id <> ?
         ORDER BY f.id DESC`,
        user.id
      );
      taskFiles = candidates.filter(f => canUserAccessFile(db, user, f));
    }

    const shareRows = db.all(
      `SELECT fs.id, fs.file_id AS fileId, fs.shared_with AS sharedWith, u.name AS sharedWithName,
              fs.permission, fs.expires_at AS expiresAt
       FROM file_shares fs JOIN users u ON u.id = fs.shared_with
       WHERE fs.shared_by = ?`,
      user.id
    );
    const sharesByFile = new Map();
    for (const sr of shareRows) {
      const list = sharesByFile.get(sr.fileId) || [];
      list.push(sr);
      sharesByFile.set(sr.fileId, list);
    }

    let own = ownFiles.map(f => ({ ...f, shares: sharesByFile.get(f.id) || [] }));
    if (folderIdParam !== null && folderIdParam !== '') {
      const fid = folderIdParam === 'root' ? null : Number(folderIdParam);
      own = own.filter(f => f.folderId === fid);
    }
    if (taskIdParam !== null && taskIdParam !== '') {
      const tid = Number(taskIdParam);
      own = own.filter(f => f.taskId === tid);
      taskFiles = taskFiles.filter(f => f.taskId === tid);
    }

    const quota = getEffectiveUserQuota(db, user.id);
    const disk = getDiskAndStorageStats(db, cfg);

    return {
      folders,
      files: own,
      sharedWithMe: sharedFiles,
      taskFiles,
      quota,
      serverStorage: {
        protectionLevel: disk.protectionLevel,
        usedPct: disk.usedPct,
        availableBytes: disk.availableBytes,
      },
    };
  });

  fileRoute('POST', '/api/folders', {}, ({ user, body }) => {
    const allowed = ['name', 'parentId'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const name = str(clean.name, 'Название папки', { required: true, max: 120 });
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      throw new HttpError(400, 'Недопустимые символы в имени папки');
    }
    const parentId = clean.parentId ? Number(clean.parentId) : null;
    if (parentId !== null) {
      if (!Number.isInteger(parentId) || parentId <= 0) throw new HttpError(400, 'Некорректная родительская папка');
      const p = db.get('SELECT id, owner_id FROM folders WHERE id = ?', parentId);
      if (!p || p.owner_id !== user.id) throw new HttpError(403, 'Родительская папка не найдена или недоступна');
    }
    const dup = db.get(
      'SELECT id FROM folders WHERE owner_id = ? AND COALESCE(parent_id, 0) = COALESCE(?, 0) AND lower(trim(name)) = lower(trim(?))',
      user.id, parentId, name
    );
    if (dup) throw new HttpError(409, 'Папка с таким именем уже существует');
    const r = db.run('INSERT INTO folders (owner_id, parent_id, name) VALUES (?, ?, ?)', user.id, parentId, name);
    return db.get('SELECT id, owner_id AS ownerId, parent_id AS parentId, name, created_at AS createdAt FROM folders WHERE id = ?', Number(r.lastInsertRowid));
  });

  fileRoute('DELETE', '/api/folders/:id', {}, ({ user, params, url }) => {
    const fid = Number(params.id);
    if (!Number.isInteger(fid) || fid <= 0) throw new HttpError(400, 'Некорректный ID папки');
    const f = db.get('SELECT id, owner_id FROM folders WHERE id = ?', fid);
    if (!f) throw new HttpError(404, 'Папка не найдена');
    if (f.owner_id !== user.id && !isAdminOrAbove(user)) throw new HttpError(403, 'Нет прав на удаление папки');
    const force = url.searchParams.get('force') === '1';
    const hasFiles = db.get("SELECT COUNT(*) AS n FROM files WHERE folder_id = ? AND status = 'active'", fid).n;
    const hasKids = db.get('SELECT COUNT(*) AS n FROM folders WHERE parent_id = ?', fid).n;
    if ((hasFiles || hasKids) && !force) {
      throw new HttpError(409, 'Папка не пуста. Переместите файлы или используйте удаление с перемещением в корзину.');
    }
    db.tx(() => {
      db.run("UPDATE files SET folder_id = NULL, status = 'trashed', trashed_at = datetime('now') WHERE folder_id = ? AND status = 'active'", fid);
      db.run('DELETE FROM folders WHERE id = ?', fid);
    });
    return { ok: true };
  });

  fileRoute('POST', '/api/files/upload', { streaming: true }, async ({ req, url, user, ip, userAgent }) => {
    const rawHeaderName = req.headers['x-file-name'] || url.searchParams.get('filename') || '';
    let decodedName = '';
    try { decodedName = decodeURIComponent(String(rawHeaderName)); } catch { decodedName = String(rawHeaderName); }

    const folderHdr = req.headers['x-folder-id'] || url.searchParams.get('folderId');
    const taskHdr = req.headers['x-task-id'] || url.searchParams.get('taskId');
    const projectHdr = req.headers['x-project-id'] || url.searchParams.get('projectId');
    const clHdr = req.headers['content-length'];

    const folderId = folderHdr ? Number(folderHdr) : null;
    const taskId = taskHdr ? Number(taskHdr) : null;
    const projectId = projectHdr ? Number(projectHdr) : null;
    const declaredBytes = clHdr ? Number(clHdr) : null;

    if (folderId !== null && (!Number.isInteger(folderId) || folderId <= 0)) throw new HttpError(400, 'Некорректный folderId');
    if (taskId !== null && (!Number.isInteger(taskId) || taskId <= 0)) throw new HttpError(400, 'Некорректный taskId');
    if (projectId !== null && (!Number.isInteger(projectId) || projectId <= 0)) throw new HttpError(400, 'Некорректный projectId');

    return handleStreamingUpload(db, cfg, req, user, {
      rawFilename: decodedName,
      folderId,
      taskId,
      projectId,
      declaredBytes,
      ip,
      userAgent,
    });
  });

  fileRoute('GET', '/api/files/:id/download', {}, async ({ user, params, url, res, ip, userAgent }) => {
    const fileId = Number(params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) throw new HttpError(400, 'Некорректный ID файла');
    const inline = url.searchParams.get('mode') === 'preview' || url.searchParams.get('inline') === '1';
    await streamDecryptedFileDownload(db, cfg, user, fileId, res, { ip, userAgent, inline });
    return RAW_RESPONSE;
  });

  fileRoute('POST', '/api/files/:id/share', {}, ({ user, params, body, ip, userAgent }) => {
    const fileId = Number(params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) throw new HttpError(400, 'Некорректный ID файла');
    const file = db.get("SELECT id, owner_id AS ownerId, original_name AS originalName, status FROM files WHERE id = ?", fileId);
    if (!file || file.status !== 'active') throw new HttpError(404, 'Файл не найден');
    if (file.ownerId !== user.id && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Делиться файлом может только его владелец или администратор');
    }

    const allowed = ['targetUserId', 'permission', 'expiresDays', 'note'];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const targetUserId = Number(clean.targetUserId);
    if (!Number.isInteger(targetUserId) || targetUserId <= 0 || targetUserId === file.ownerId) {
      throw new HttpError(400, 'Некорректный получатель файла');
    }
    const target = db.get("SELECT id, name, active, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?", targetUserId);
    if (!target || !target.active || target.deleted_at || target.account_status === 'deleted') throw new HttpError(404, 'Получатель не найден или отключён');

    const permission = oneOf(clean.permission, ['view', 'download'], 'download', 'Права доступа');
    const expiresDays = clean.expiresDays !== undefined && clean.expiresDays !== null && clean.expiresDays !== ''
      ? num(clean.expiresDays, 'Срок действия', { min: 1, max: 365 })
      : null;
    const expiresAt = expiresDays ? new Date(Date.now() + expiresDays * 86_400_000).toISOString().slice(0, 19).replace('T', ' ') : null;
    const note = str(clean.note, 'Комментарий', { max: 500 });

    db.run(
      `INSERT INTO file_shares (file_id, shared_by, shared_with, permission, note, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(file_id, shared_with) DO UPDATE SET
         permission=excluded.permission, note=excluded.note, expires_at=excluded.expires_at, shared_by=excluded.shared_by`,
      fileId, user.id, targetUserId, permission, note, expiresAt
    );

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'file.share',
      targetType: 'file',
      targetId: fileId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { targetUserId, permission, expiresAt },
    });

    return { ok: true, fileId, sharedWith: targetUserId, sharedWithName: target.name, permission, expiresAt };
  });

  fileRoute('DELETE', '/api/files/:id/share/:shareId', {}, ({ user, params, ip, userAgent }) => {
    const fileId = Number(params.id);
    const shareId = Number(params.shareId);
    const file = db.get('SELECT id, owner_id AS ownerId FROM files WHERE id = ?', fileId);
    if (!file) throw new HttpError(404, 'Файл не найден');
    if (file.ownerId !== user.id && !isAdminOrAbove(user)) throw new HttpError(403, 'Недостаточно прав');
    db.run('DELETE FROM file_shares WHERE id = ? AND file_id = ?', shareId, fileId);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'file.share_revoked',
      targetType: 'file',
      targetId: fileId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { shareId },
    });
    return { ok: true };
  });

  fileRoute('DELETE', '/api/files/:id', {}, ({ user, params, url, ip, userAgent }) => {
    const fileId = Number(params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) throw new HttpError(400, 'Некорректный ID файла');
    const file = db.get('SELECT id, owner_id AS ownerId, status, original_name AS originalName FROM files WHERE id = ?', fileId);
    if (!file) throw new HttpError(404, 'Файл не найден');
    if (file.ownerId !== user.id && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Удалять файл может только владелец или администратор');
    }

    const permanent = url.searchParams.get('permanent') === '1' || file.status === 'trashed';
    if (permanent) {
      purgeFileRecord(db, cfg, fileId);
    } else {
      db.run("UPDATE files SET status = 'trashed', trashed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?", fileId);
    }

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: permanent ? 'file.delete_permanent' : 'file.trash',
      targetType: 'file',
      targetId: fileId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { originalName: file.originalName },
    });
    return { ok: true, permanent };
  });

  fileRoute('POST', '/api/files/:id/restore', {}, ({ user, params }) => {
    const fileId = Number(params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) throw new HttpError(400, 'Некорректный ID файла');
    const file = db.get('SELECT id, owner_id AS ownerId, status FROM files WHERE id = ?', fileId);
    if (!file) throw new HttpError(404, 'Файл не найден');
    if (file.ownerId !== user.id && !isAdminOrAbove(user)) throw new HttpError(403, 'Нет прав на восстановление');
    db.run("UPDATE files SET status = 'active', trashed_at = NULL, updated_at = datetime('now') WHERE id = ?", fileId);
    return { ok: true };
  });

  /* ==================== Admin & Super Admin Storage Dashboard ==================== */
  route('GET', '/api/admin/storage/dashboard', {}, ({ user }) => {
    if (!isAdminOrAbove(user) && !hasPermission(user, 'storage_view')) {
      throw new HttpError(403, 'Недостаточно прав для просмотра хранилища');
    }
    const disk = evaluateAndRecordStorageAlerts(db, cfg, { autoCleanupOnCritical: false });
    const settings = getStorageSettings(db);

    const users = db.all("SELECT id, name, email, access, active FROM users WHERE deleted_at IS NULL AND COALESCE(account_status, 'active') <> 'deleted' ORDER BY name");
    const perUser = users.map(u => {
      const q = getEffectiveUserQuota(db, u.id);
      return {
        userId: u.id,
        name: u.name,
        email: u.email,
        access: u.access,
        active: Boolean(u.active),
        ...q,
      };
    });

    const statsRange = sinceModifier => {
      const days = Number(String(sinceModifier).match(/-?\d+/)?.[0] || -1);
      const cutoff = utcShiftSql(days * 86_400_000);
      const up = db.get(
        "SELECT COALESCE(SUM(bytes), 0) AS bytes, COUNT(*) AS cnt FROM file_transfer_logs WHERE direction = 'upload' AND status = 'completed' AND created_at >= ?",
        cutoff
      );
      const dn = db.get(
        "SELECT COALESCE(SUM(bytes), 0) AS bytes, COUNT(*) AS cnt FROM file_transfer_logs WHERE direction = 'download' AND status = 'completed' AND created_at >= ?",
        cutoff
      );
      return {
        uploadBytes: up.bytes,
        uploadCount: up.cnt,
        downloadBytes: dn.bytes,
        downloadCount: dn.cnt,
        totalBytes: up.bytes + dn.bytes,
      };
    };

    const alerts = db.all(
      'SELECT id, level, used_pct AS usedPct, message, acknowledged, created_at AS createdAt FROM storage_alerts ORDER BY id DESC LIMIT 20'
    );

    return {
      disk,
      settings: {
        defaultMaxStorageBytes: settings.default_max_storage_bytes,
        defaultMaxFileBytes: settings.default_max_file_bytes,
        defaultDailyUploadBytes: settings.default_daily_upload_bytes,
        defaultDailyDownloadBytes: settings.default_daily_download_bytes,
        defaultAllowedExtensions: settings.default_allowed_extensions,
        defaultRetentionDays: settings.default_retention_days,
        hostingQuotaBytes: settings.hosting_quota_bytes,
        warnPct: settings.warn_pct,
        notifyPct: settings.notify_pct,
        blockUploadPct: settings.block_upload_pct,
        criticalPct: settings.critical_pct,
        maxConcurrentTransfers: settings.max_concurrent_transfers,
        tempTtlHours: settings.temp_ttl_hours,
        trashRetentionDays: settings.trash_retention_days,
        logRetentionDays: settings.log_retention_days,
      },
      perUser,
      transfers: {
        daily: statsRange('-1 day'),
        weekly: statsRange('-7 days'),
        monthly: statsRange('-30 days'),
      },
      alerts,
    };
  });

  route('PUT', '/api/admin/storage/settings', { roles: ['super_admin'] }, ({ user, body, ip, userAgent }) => {
    const allowed = [
      'defaultMaxStorageBytes', 'defaultMaxFileBytes', 'defaultDailyUploadBytes', 'defaultDailyDownloadBytes',
      'defaultAllowedExtensions', 'defaultRetentionDays', 'hostingQuotaBytes',
      'warnPct', 'notifyPct', 'blockUploadPct', 'criticalPct',
      'maxConcurrentTransfers', 'tempTtlHours', 'trashRetentionDays', 'logRetentionDays',
    ];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const cur = getStorageSettings(db);

    const warnPct = clean.warnPct !== undefined ? num(clean.warnPct, 'warnPct', { min: 10, max: 96 }) : cur.warn_pct;
    const notifyPct = clean.notifyPct !== undefined ? num(clean.notifyPct, 'notifyPct', { min: 11, max: 97 }) : cur.notify_pct;
    const blockUploadPct = clean.blockUploadPct !== undefined ? num(clean.blockUploadPct, 'blockUploadPct', { min: 12, max: 98 }) : cur.block_upload_pct;
    const criticalPct = clean.criticalPct !== undefined ? num(clean.criticalPct, 'criticalPct', { min: 13, max: 99 }) : cur.critical_pct;
    if (!(warnPct < notifyPct && notifyPct < blockUploadPct && blockUploadPct < criticalPct)) {
      throw new HttpError(400, 'Пороги должны строго возрастать: warn < notify < blockUpload < critical');
    }

    const next = {
      defaultMaxStorageBytes: clean.defaultMaxStorageBytes !== undefined ? num(clean.defaultMaxStorageBytes, 'defaultMaxStorageBytes', { min: 1024, max: 1e14 }) : cur.default_max_storage_bytes,
      defaultMaxFileBytes: clean.defaultMaxFileBytes !== undefined ? num(clean.defaultMaxFileBytes, 'defaultMaxFileBytes', { min: 1024, max: 1e13 }) : cur.default_max_file_bytes,
      defaultDailyUploadBytes: clean.defaultDailyUploadBytes !== undefined ? num(clean.defaultDailyUploadBytes, 'defaultDailyUploadBytes', { min: 1024, max: 1e14 }) : cur.default_daily_upload_bytes,
      defaultDailyDownloadBytes: clean.defaultDailyDownloadBytes !== undefined ? num(clean.defaultDailyDownloadBytes, 'defaultDailyDownloadBytes', { min: 1024, max: 1e14 }) : cur.default_daily_download_bytes,
      defaultAllowedExtensions: clean.defaultAllowedExtensions !== undefined ? str(clean.defaultAllowedExtensions, 'defaultAllowedExtensions', { required: true, max: 500 }) : cur.default_allowed_extensions,
      defaultRetentionDays: clean.defaultRetentionDays !== undefined ? num(clean.defaultRetentionDays, 'defaultRetentionDays', { min: 0, max: 3650 }) : cur.default_retention_days,
      hostingQuotaBytes: clean.hostingQuotaBytes === null || clean.hostingQuotaBytes === '' ? null
        : clean.hostingQuotaBytes !== undefined ? num(clean.hostingQuotaBytes, 'hostingQuotaBytes', { min: 1024, max: 1e15 }) : cur.hosting_quota_bytes,
      maxConcurrentTransfers: clean.maxConcurrentTransfers !== undefined ? num(clean.maxConcurrentTransfers, 'maxConcurrentTransfers', { min: 1, max: 50 }) : cur.max_concurrent_transfers,
      tempTtlHours: clean.tempTtlHours !== undefined ? num(clean.tempTtlHours, 'tempTtlHours', { min: 1, max: 720 }) : cur.temp_ttl_hours,
      trashRetentionDays: clean.trashRetentionDays !== undefined ? num(clean.trashRetentionDays, 'trashRetentionDays', { min: 1, max: 3650 }) : cur.trash_retention_days,
      logRetentionDays: clean.logRetentionDays !== undefined ? num(clean.logRetentionDays, 'logRetentionDays', { min: 1, max: 3650 }) : cur.log_retention_days,
    };

    db.run(
      `UPDATE storage_settings SET
         default_max_storage_bytes=?, default_max_file_bytes=?, default_daily_upload_bytes=?, default_daily_download_bytes=?,
         default_allowed_extensions=?, default_retention_days=?, hosting_quota_bytes=?,
         warn_pct=?, notify_pct=?, block_upload_pct=?, critical_pct=?,
         max_concurrent_transfers=?, temp_ttl_hours=?, trash_retention_days=?, log_retention_days=?,
         updated_by=?, updated_at=datetime('now')
       WHERE id = 1`,
      next.defaultMaxStorageBytes, next.defaultMaxFileBytes, next.defaultDailyUploadBytes, next.defaultDailyDownloadBytes,
      next.defaultAllowedExtensions, next.defaultRetentionDays, next.hostingQuotaBytes,
      warnPct, notifyPct, blockUploadPct, criticalPct,
      next.maxConcurrentTransfers, next.tempTtlHours, next.trashRetentionDays, next.logRetentionDays,
      user.id
    );

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'storage.settings_updated',
      targetType: 'storage_settings',
      targetId: 1,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { warnPct, notifyPct, blockUploadPct, criticalPct, hostingQuotaBytes: next.hostingQuotaBytes },
    });

    return { ok: true };
  });

  route('GET', '/api/admin/storage/quotas/:userId', { roles: ['super_admin', 'admin'] }, ({ params }) => {
    const uid = Number(params.userId);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID пользователя');
    const target = db.get('SELECT id FROM users WHERE id = ?', uid);
    if (!target) throw new HttpError(404, 'Пользователь не найден');
    const customRow = db.get('SELECT max_storage_bytes FROM user_storage_quotas WHERE user_id = ?', uid);
    return {
      ...getEffectiveUserQuota(db, uid),
      defaultMaxStorageBytes: getStorageSettings(db).default_max_storage_bytes,
      hasCustomMaxStorage: customRow?.max_storage_bytes !== null && customRow?.max_storage_bytes !== undefined,
    };
  });

  route('PUT', '/api/admin/storage/quotas/:userId', { roles: ['super_admin', 'admin'] }, ({ user, params, body, ip, userAgent }) => {
    const uid = Number(params.userId);
    if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'Некорректный ID пользователя');
    const target = db.get("SELECT id, access, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?", uid);
    if (!target) throw new HttpError(404, 'Пользователь не найден');
    if (target.deleted_at || target.account_status === 'deleted') {
      throw new HttpError(409, 'Удалённую учётную запись нельзя изменить', 'USER_DELETED');
    }
    if (target.access === 'super_admin' && user.access !== 'super_admin') {
      throw new HttpError(403, 'Только Super Admin может менять квоту Super Admin');
    }

    const allowed = [
      'maxStorageBytes', 'maxFileBytes', 'dailyUploadBytes', 'dailyDownloadBytes',
      'allowedExtensions', 'canUpload', 'canDownload', 'retentionDays',
    ];
    rejectUnknownFields(body, allowed);
    const clean = pickAllowed(body, allowed);
    const curRow = db.get('SELECT * FROM user_storage_quotas WHERE user_id = ?', uid);

    const optNum = (v, label, min = 1024, max = 1e14) =>
      v === undefined || v === null || v === '' ? null : num(v, label, { min, max });
    const keepOrOptNum = (key, curCol, min = 1024, max = 1e14) =>
      Object.hasOwn(clean, key) ? optNum(clean[key], key, min, max) : (curRow?.[curCol] ?? null);

    const q = {
      maxStorageBytes: keepOrOptNum('maxStorageBytes', 'max_storage_bytes'),
      maxFileBytes: keepOrOptNum('maxFileBytes', 'max_file_bytes'),
      dailyUploadBytes: keepOrOptNum('dailyUploadBytes', 'daily_upload_bytes'),
      dailyDownloadBytes: keepOrOptNum('dailyDownloadBytes', 'daily_download_bytes'),
      allowedExtensions: !Object.hasOwn(clean, 'allowedExtensions')
        ? (curRow?.allowed_extensions ?? null)
        : (clean.allowedExtensions === null || clean.allowedExtensions === ''
            ? null
            : str(clean.allowedExtensions, 'allowedExtensions', { max: 500 })),
      canUpload: Object.hasOwn(clean, 'canUpload') ? (clean.canUpload ? 1 : 0) : (curRow?.can_upload ?? 1),
      canDownload: Object.hasOwn(clean, 'canDownload') ? (clean.canDownload ? 1 : 0) : (curRow?.can_download ?? 1),
      retentionDays: keepOrOptNum('retentionDays', 'retention_days', 0, 3650),
    };

    db.run(
      `INSERT INTO user_storage_quotas (
         user_id, max_storage_bytes, max_file_bytes, daily_upload_bytes, daily_download_bytes,
         allowed_extensions, can_upload, can_download, retention_days, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET
         max_storage_bytes=excluded.max_storage_bytes,
         max_file_bytes=excluded.max_file_bytes,
         daily_upload_bytes=excluded.daily_upload_bytes,
         daily_download_bytes=excluded.daily_download_bytes,
         allowed_extensions=excluded.allowed_extensions,
         can_upload=excluded.can_upload,
         can_download=excluded.can_download,
         retention_days=excluded.retention_days,
         updated_by=excluded.updated_by,
         updated_at=datetime('now')`,
      uid, q.maxStorageBytes, q.maxFileBytes, q.dailyUploadBytes, q.dailyDownloadBytes,
      q.allowedExtensions, q.canUpload, q.canDownload, q.retentionDays, user.id
    );

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'storage.user_quota_updated',
      targetType: 'user',
      targetId: uid,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: q,
    });

    return getEffectiveUserQuota(db, uid);
  });

  route('POST', '/api/admin/storage/cleanup', { roles: ['super_admin'] }, ({ user, ip, userAgent }) => {
    const report = runStorageCleanup(db, cfg, { reason: `manual_by_${user.id}` });
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'storage.manual_cleanup',
      targetType: 'storage',
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: report,
    });
    return report;
  });
}
