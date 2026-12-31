import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir, hardenFilePermissions } from '../core/config.mjs';
import { deriveSubkey, randomUuid, sha256Hex } from '../auth/crypto.mjs';
import { applyRetentionPolicy, listBackupFiles } from '../db/backup.mjs';
import { utcNowSql, utcShiftSql, utcTodayStartSql } from '../db/db.mjs';
import { canAccessDocument } from './files.mjs';
import { canAccessProject, canViewTask, hasPermission, isAdminOrAbove, isMissingSchemaError } from '../auth/rbac.mjs';
import { HttpError } from '../core/validation.mjs';

const STREAM_MAGIC = Buffer.from('STFS1', 'ascii'); // 5 bytes
const CHUNK_SIZE = 64 * 1024; // 64 KiB constant-memory streaming chunk

const HARD_BLOCKED_EXTS = new Set([
  '.html', '.htm', '.xhtml', '.svg', '.xml', '.js', '.mjs', '.cjs', '.ts',
  '.php', '.phtml', '.phar', '.asp', '.aspx', '.jsp', '.cgi', '.pl',
  '.exe', '.dll', '.so', '.dylib', '.bat', '.cmd', '.ps1', '.vbs', '.sh',
  '.py', '.rb', '.jar', '.msi', '.com', '.scr', '.hta',
]);

const MIME_MAP = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip',
};

function blobMasterKey(cfg) {
  return deriveSubkey(cfg.dataKey, 'storage-stream-blob-v1');
}

function deriveChunkKey(masterKey, salt) {
  return Buffer.from(crypto.hkdfSync('sha256', masterKey, salt, Buffer.from('smarttech-stfs1-chunk'), 32));
}

export function sanitizeFileName(raw) {
  const base = path.basename(String(raw || '').replace(/\\/g, '/').replace(/\0/g, '')).trim();
  const safe = base.replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 180);
  if (!safe || safe === '.' || safe === '..') {
    throw new HttpError(400, 'Недопустимое имя файла');
  }
  return safe;
}

export function checkExtensionAndSignature(ext, headBuf, allowedExtList) {
  if (!ext || HARD_BLOCKED_EXTS.has(ext)) {
    throw new HttpError(400, `Запрещённое расширение файла: ${ext || 'без расширения'}`);
  }
  const allowed = new Set(
    String(allowedExtList || '')
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(s => s.startsWith('.') && !HARD_BLOCKED_EXTS.has(s))
  );
  if (!allowed.has(ext)) {
    throw new HttpError(400, `Тип файла ${ext} не разрешён политикой хранения`);
  }

  // Reject executable signatures regardless of extension
  if (headBuf.length >= 2 && headBuf[0] === 0x4d && headBuf[1] === 0x5a) {
    throw new HttpError(400, 'Обнаружена сигнатура исполняемого файла (PE/MZ)');
  }
  if (headBuf.length >= 4 && headBuf.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    throw new HttpError(400, 'Обнаружена сигнатура исполняемого файла (ELF)');
  }

  if (ext === '.pdf' && !headBuf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new HttpError(400, 'Файл не является корректным PDF (magic-bytes)');
  }
  if (ext === '.png' && !headBuf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    throw new HttpError(400, 'Файл не является корректным PNG (magic-bytes)');
  }
  if ((ext === '.jpg' || ext === '.jpeg') && !(headBuf.length >= 3 && headBuf[0] === 0xff && headBuf[1] === 0xd8 && headBuf[2] === 0xff)) {
    throw new HttpError(400, 'Файл не является корректным JPEG (magic-bytes)');
  }
  if (ext === '.webp' && !(headBuf.length >= 12 && headBuf.subarray(0, 4).equals(Buffer.from('RIFF')) && headBuf.subarray(8, 12).equals(Buffer.from('WEBP')))) {
    throw new HttpError(400, 'Файл не является корректным WebP (magic-bytes)');
  }
  if (ext === '.xls' && !headBuf.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'))) {
    throw new HttpError(400, 'Неверная сигнатура XLS');
  }
  if ((ext === '.docx' || ext === '.xlsx' || ext === '.zip')) {
    const zipSig = headBuf.subarray(0, 4);
    const isZip = zipSig.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) || zipSig.equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (!isZip) throw new HttpError(400, `Файл не соответствует ZIP/Office-сигнатуре (${ext})`);
  }
  if ((ext === '.txt' || ext === '.csv') && headBuf.includes(0x00)) {
    throw new HttpError(400, 'Текстовый файл содержит бинарные NUL-байты');
  }
}

export function getStorageSettings(db) {
  return db.get('SELECT * FROM storage_settings WHERE id = 1') || {
    id: 1,
    default_max_storage_bytes: 524288000,
    default_max_file_bytes: 52428800,
    default_daily_upload_bytes: 209715200,
    default_daily_download_bytes: 524288000,
    default_allowed_extensions: '.pdf,.png,.jpg,.jpeg,.webp,.txt,.docx,.xlsx,.csv,.zip',
    default_retention_days: 0,
    hosting_quota_bytes: null,
    warn_pct: 70,
    notify_pct: 80,
    block_upload_pct: 90,
    critical_pct: 95,
    max_concurrent_transfers: 4,
    temp_ttl_hours: 12,
    trash_retention_days: 30,
    log_retention_days: 30,
  };
}

export function getEffectiveUserQuota(db, userId) {
  const s = getStorageSettings(db);
  const uq = db.get('SELECT * FROM user_storage_quotas WHERE user_id = ?', userId);
  const now = Date.now();

  const usedBytes = db.get(
    "SELECT COALESCE(SUM(size_bytes), 0) AS n FROM files WHERE owner_id = ? AND status IN ('active', 'trashed')",
    userId
  ).n;
  const reservedBytes = db.get(
    'SELECT COALESCE(SUM(reserved_bytes), 0) AS n FROM upload_reservations WHERE user_id = ? AND expires_at > ?',
    userId, now
  ).n;
  const activeTransfers = db.get(
    'SELECT COUNT(*) AS n FROM upload_reservations WHERE user_id = ? AND expires_at > ?',
    userId, now
  ).n;

  const todayStart = utcTodayStartSql();
  const dailyUploadUsed = db.get(
    "SELECT COALESCE(SUM(bytes), 0) AS n FROM file_transfer_logs WHERE user_id = ? AND direction = 'upload' AND status = 'completed' AND created_at >= ?",
    userId, todayStart
  ).n;
  const dailyDownloadUsed = db.get(
    "SELECT COALESCE(SUM(bytes), 0) AS n FROM file_transfer_logs WHERE user_id = ? AND direction = 'download' AND status = 'completed' AND created_at >= ?",
    userId, todayStart
  ).n;

  const maxStorageBytes = uq?.max_storage_bytes ?? s.default_max_storage_bytes;
  const maxFileBytes = uq?.max_file_bytes ?? s.default_max_file_bytes;
  const dailyUploadBytes = uq?.daily_upload_bytes ?? s.default_daily_upload_bytes;
  const dailyDownloadBytes = uq?.daily_download_bytes ?? s.default_daily_download_bytes;
  const allowedExtensions = uq?.allowed_extensions ?? s.default_allowed_extensions;
  const retentionDays = uq?.retention_days ?? s.default_retention_days;
  const canUpload = uq ? Boolean(uq.can_upload) : true;
  const canDownload = uq ? Boolean(uq.can_download) : true;

  const effectiveUsed = usedBytes + reservedBytes;
  const freeBytes = Math.max(0, maxStorageBytes - effectiveUsed);
  const usedPct = maxStorageBytes > 0 ? Number(((effectiveUsed / maxStorageBytes) * 100).toFixed(2)) : 0;

  return {
    userId,
    maxStorageBytes,
    maxFileBytes,
    dailyUploadBytes,
    dailyDownloadBytes,
    allowedExtensions,
    retentionDays,
    canUpload,
    canDownload,
    usedBytes,
    reservedBytes,
    freeBytes,
    usedPct,
    dailyUploadUsed,
    dailyUploadRemaining: Math.max(0, dailyUploadBytes - dailyUploadUsed - reservedBytes),
    dailyDownloadUsed,
    dailyDownloadRemaining: Math.max(0, dailyDownloadBytes - dailyDownloadUsed),
    activeTransfers,
    maxConcurrentTransfers: s.max_concurrent_transfers,
  };
}

function dirSizeBytes(targetDir, { excludeNames = new Set() } = {}) {
  if (!fs.existsSync(targetDir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (excludeNames.has(entry.name)) continue;
    const full = path.join(targetDir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(full, { excludeNames });
    else if (entry.isFile()) {
      try { total += fs.statSync(full).size; } catch { /* ignore */ }
    }
  }
  return total;
}

export function parseLinuxQuotaOutput(output) {
  const tokens = String(output || '').trim().split(/\s+/);
  for (let i = 0; i <= tokens.length - 4; i++) {
    if (!tokens[i].startsWith('/')) continue;
    const rawBlocks = tokens[i + 1];
    const softKb = Number(tokens[i + 2]);
    const hardKb = Number(tokens[i + 3]);
    const overQuota = rawBlocks.endsWith('*');
    const blocksKb = Number(overQuota ? rawBlocks.slice(0, -1) : rawBlocks);
    if (Number.isFinite(blocksKb) && blocksKb >= 0 && Number.isFinite(softKb) && Number.isFinite(hardKb)) {
      const limitKb = softKb > 0 ? softKb : hardKb;
      if (limitKb > 0) {
        return {
          usedBytes: Math.round(blocksKb * 1024),
          limitBytes: Math.round(limitKb * 1024),
          overQuota,
        };
      }
    }
  }
  return null;
}

function readLinuxUserQuota(targetDir, cfg) {
  if (cfg.isTest || cfg.simulatedDiskStats || process.platform !== 'linux') return null;
  for (const args of [['-w', '-f', targetDir], ['-w'], []]) {
    let raw = '';
    try {
      raw = execFileSync('quota', args, { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (err) {
      // `quota` exits with code 1 when the user exceeds soft quota while still printing usage to stdout
      if (err?.status === 1 && err.stdout) raw = String(err.stdout);
      else continue;
    }
    const parsed = parseLinuxQuotaOutput(raw);
    if (parsed) return parsed;
  }
  return null;
}

export function getDiskAndStorageStats(db, cfg) {
  const s = getStorageSettings(db);
  ensurePrivateDir(cfg.uploadsDir);
  ensurePrivateDir(cfg.backupsDir);
  ensurePrivateDir(cfg.logsDir);

  let fsTotal = 0;
  let fsAvail = 0;
  if (cfg.simulatedDiskStats) {
    fsTotal = Number(cfg.simulatedDiskStats.totalBytes);
    fsAvail = Number(cfg.simulatedDiskStats.availableBytes);
  } else {
    const st = fs.statfsSync(cfg.uploadsDir);
    fsTotal = Number(st.bsize) * Number(st.blocks);
    fsAvail = Number(st.bsize) * Number(st.bavail);
  }
  const fsUsed = Math.max(0, fsTotal - fsAvail);

  const blobsBytes = dirSizeBytes(path.join(cfg.uploadsDir, 'blobs'));
  const legacyDocsBytes = dirSizeBytes(cfg.uploadsDir, { excludeNames: new Set(['blobs', '.tmp']) });
  const appStorageBytes = blobsBytes + legacyDocsBytes;

  let databaseBytes = 0;
  const opsDbPath = path.join(cfg.sharedDir || cfg.dataRoot, 'operations.db');
  if (fs.existsSync(opsDbPath)) {
    try { databaseBytes += fs.statSync(opsDbPath).size; } catch { /* ignore */ }
  }
  if (db.engine === 'mysql') {
    try {
      const mSize = db.get('SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS n FROM information_schema.tables WHERE table_schema = DATABASE()');
      databaseBytes += Number(mSize?.n || 0);
    } catch { /* ignore */ }
  }
  const backupBytes = dirSizeBytes(cfg.backupsDir, { excludeNames: new Set(['.tmp']) });
  const logsBytes = dirSizeBytes(cfg.logsDir);
  const tempBytes = dirSizeBytes(path.join(cfg.uploadsDir, '.tmp')) + dirSizeBytes(path.join(cfg.backupsDir, '.tmp'));

  const hostingQuota = s.hosting_quota_bytes || cfg.hostingDiskQuotaBytes || null;
  const appFootprint = appStorageBytes + databaseBytes + backupBytes + logsBytes + tempBytes;
  const linuxQuota = hostingQuota ? null : readLinuxUserQuota(cfg.uploadsDir, cfg);

  let totalBytes = fsTotal;
  let availableBytes = fsAvail;
  let usedBytes = fsUsed;
  let quotaSource = 'filesystem_statfs';

  if (hostingQuota) {
    totalBytes = Math.min(fsTotal, hostingQuota);
    const quotaAvail = Math.max(0, hostingQuota - appFootprint);
    availableBytes = Math.min(fsAvail, quotaAvail);
    usedBytes = Math.max(0, totalBytes - availableBytes);
    quotaSource = 'cpanel_hosting_quota';
  } else if (linuxQuota) {
    totalBytes = Math.min(fsTotal, linuxQuota.limitBytes);
    usedBytes = Math.min(totalBytes, linuxQuota.usedBytes);
    availableBytes = Math.min(fsAvail, Math.max(0, linuxQuota.limitBytes - linuxQuota.usedBytes));
    quotaSource = 'cpanel_linux_quota';
  }

  const usedPct = totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(2)) : 0;
  let protectionLevel = 'ok';
  if (usedPct >= s.critical_pct) protectionLevel = 'critical';
  else if (usedPct >= s.block_upload_pct) protectionLevel = 'upload_blocked';
  else if (usedPct >= s.notify_pct) protectionLevel = 'admin_notify';
  else if (usedPct >= s.warn_pct) protectionLevel = 'warning';

  const logicalFilesBytes = db.get("SELECT COALESCE(SUM(size_bytes), 0) AS n FROM files WHERE status IN ('active','trashed')").n;
  const totalFilesCount = db.get("SELECT COUNT(*) AS n FROM files WHERE status IN ('active','trashed')").n;
  const uniqueBlobsCount = db.get('SELECT COUNT(*) AS n FROM file_blobs WHERE ref_count > 0').n;

  return {
    totalBytes,
    usedBytes,
    availableBytes,
    usedPct,
    quotaSource,
    hostingQuotaBytes: hostingQuota,
    protectionLevel,
    thresholds: {
      warnPct: s.warn_pct,
      notifyPct: s.notify_pct,
      blockUploadPct: s.block_upload_pct,
      criticalPct: s.critical_pct,
    },
    breakdown: {
      applicationStorageBytes: appStorageBytes,
      logicalFilesBytes,
      deduplicationSavedBytes: Math.max(0, logicalFilesBytes - blobsBytes),
      databaseBytes,
      backupBytes,
      logsBytes,
      tempBytes,
      totalFilesCount,
      uniqueBlobsCount,
    },
  };
}

export function evaluateAndRecordStorageAlerts(db, cfg, { autoCleanupOnCritical = true } = {}) {
  const stats = getDiskAndStorageStats(db, cfg);
  if (stats.protectionLevel !== 'ok') {
    const recent = db.get(
      'SELECT id FROM storage_alerts WHERE level = ? AND created_at > ?',
      stats.protectionLevel, utcShiftSql(-3600_000)
    );
    if (!recent) {
      const msgs = {
        warning: `Storage usage reached ${stats.usedPct}% (warning threshold ${stats.thresholds.warnPct}%)`,
        admin_notify: `Admin Alert: storage usage reached ${stats.usedPct}% (threshold ${stats.thresholds.notifyPct}%)`,
        upload_blocked: `Upload Protection Active: storage usage ${stats.usedPct}% >= ${stats.thresholds.blockUploadPct}%`,
        critical: `CRITICAL STORAGE PROTECTION: usage ${stats.usedPct}% >= ${stats.thresholds.criticalPct}%`,
      };
      db.run(
        'INSERT INTO storage_alerts (level, used_pct, message) VALUES (?, ?, ?)',
        stats.protectionLevel,
        stats.usedPct,
        msgs[stats.protectionLevel]
      );
      if (stats.protectionLevel === 'admin_notify' || stats.protectionLevel === 'critical' || stats.protectionLevel === 'upload_blocked') {
        db.appendAuditLog({
          action: `storage.alert_${stats.protectionLevel}`,
          targetType: 'storage',
          status: 'success',
          details: { usedPct: stats.usedPct, availableBytes: stats.availableBytes },
        });
      }
    }
    if (autoCleanupOnCritical && stats.protectionLevel === 'critical') {
      runStorageCleanup(db, cfg, { reason: 'critical_protection' });
    }
  }
  return stats;
}

/* ================= Automatic Cleanup (Never Deletes Active Unexpired Files!) ================= */
export function runStorageCleanup(db, cfg, { reason = 'scheduled' } = {}) {
  const s = getStorageSettings(db);
  const now = Date.now();
  const report = {
    reason,
    removedTempFiles: 0,
    removedReservations: 0,
    removedExpiredShares: 0,
    removedExpiredTrash: 0,
    removedExpiredTempFiles: 0,
    removedOldLogs: 0,
    removedOldBackups: 0,
    freedBlobFiles: 0,
  };

  // 1. Expired upload reservations & temp files
  const staleRes = db.all('SELECT reservation_id, temp_path FROM upload_reservations WHERE expires_at <= ?', now);
  for (const r of staleRes) {
    if (r.temp_path && fs.existsSync(r.temp_path)) {
      fs.rmSync(r.temp_path, { force: true });
      report.removedTempFiles++;
    }
    db.run('DELETE FROM upload_reservations WHERE reservation_id = ?', r.reservation_id);
    report.removedReservations++;
  }

  // Sweep orphaned .tmp files older than temp_ttl_hours
  const tempCutoffMs = now - s.temp_ttl_hours * 3600_000;
  for (const tmpDir of [path.join(cfg.uploadsDir, '.tmp'), path.join(cfg.backupsDir, '.tmp')]) {
    if (!fs.existsSync(tmpDir)) continue;
    for (const f of fs.readdirSync(tmpDir)) {
      const full = path.join(tmpDir, f);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs < tempCutoffMs) {
          fs.rmSync(full, { force: true });
          report.removedTempFiles++;
        }
      } catch { /* ignore */ }
    }
  }

  // 2. Expired shared links/permissions
  const nowSql = utcNowSql();
  report.removedExpiredShares = db.run(
    'DELETE FROM file_shares WHERE expires_at IS NOT NULL AND expires_at < ?',
    nowSql
  ).changes;

  // 3. Expired Trash files AND explicitly-timed expired retention files (NEVER active files with expires_at IS NULL!)
  const trashCutSql = utcShiftSql(-s.trash_retention_days * 86_400_000);
  const toPurge = db.all(
    `SELECT id, blob_sha256 FROM files
     WHERE (status = 'trashed' AND trashed_at IS NOT NULL AND trashed_at < ?)
        OR (expires_at IS NOT NULL AND expires_at < ?)`,
    trashCutSql, nowSql
  );
  for (const f of toPurge) {
    purgeFileRecord(db, cfg, f.id, { report });
    report.removedExpiredTrash++;
  }

  // 4. Old log files in LOGS_DIR older than log_retention_days
  const logCutoffMs = now - s.log_retention_days * 86_400_000;
  if (fs.existsSync(cfg.logsDir)) {
    for (const f of fs.readdirSync(cfg.logsDir)) {
      const full = path.join(cfg.logsDir, f);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && /\.(log|txt)(\.\d+)?$/i.test(f) && st.mtimeMs < logCutoffMs) {
          fs.rmSync(full, { force: true });
          report.removedOldLogs++;
        }
      } catch { /* ignore */ }
    }
  }

  // 5. Old backups per retention policy (only prunes expired archives when verified replacement exists)
  const existingBackups = listBackupFiles(cfg);
  for (const kind of ['weekly', 'daily', 'pre_update', 'pre_migrate', 'pre_restore', 'manual']) {
    const hasVerifiedReplacement = existingBackups.some(b =>
      (b.kind === kind || (kind === 'weekly' && b.kind === 'daily')) && b.verified === true
    );
    report.removedOldBackups += applyRetentionPolicy(cfg, kind, {
      db,
      replacementVerified: hasVerifiedReplacement,
    }).deleted.length;
  }

  db.appendAuditLog({
    action: 'storage.cleanup',
    targetType: 'storage',
    status: 'success',
    details: report,
  });

  return report;
}

function withBlobLock(db, sha256, fn) {
  if (db?.engine !== 'mysql' || !sha256) return fn();
  const lockName = `st_blob_${String(sha256).slice(0, 48)}`;
  const res = db.get('SELECT GET_LOCK(?, 10) AS acquired', lockName);
  if (!res || Number(res.acquired) !== 1) {
    throw new HttpError(503, 'Хранилище временно занято, повторите попытку');
  }
  try {
    return fn();
  } finally {
    try { db.get('SELECT RELEASE_LOCK(?) AS released', lockName); } catch { /* ignore release failure */ }
  }
}

export function purgeFileRecord(db, cfg, fileId, { report = null } = {}) {
  const initial = db.get('SELECT id, blob_sha256 FROM files WHERE id = ?', fileId);
  if (!initial) return;
  let orphanStored = null;
  withBlobLock(db, initial.blob_sha256, () => {
    db.tx(() => {
      const file = db.get('SELECT id, blob_sha256 FROM files WHERE id = ?', fileId);
      if (!file) return;
      try {
        db.run("DELETE FROM external_file_links WHERE provider = 'platform' AND remote_file_id = ?", String(fileId));
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
      }
      db.run('DELETE FROM files WHERE id = ?', fileId);
      db.run('UPDATE file_blobs SET ref_count = CASE WHEN ref_count > 1 THEN ref_count - 1 ELSE 0 END WHERE sha256 = ?', file.blob_sha256);
      const blob = db.get('SELECT sha256, stored_name, ref_count FROM file_blobs WHERE sha256 = ?', file.blob_sha256);
      if (blob && blob.ref_count <= 0) {
        db.run('DELETE FROM file_blobs WHERE sha256 = ?', blob.sha256);
        orphanStored = blob.stored_name;
      }
    });
    if (orphanStored) {
      const blobsRoot = path.resolve(cfg.uploadsDir, 'blobs');
      const target = path.resolve(cfg.uploadsDir, orphanStored);
      if (target.startsWith(blobsRoot + path.sep)) {
        fs.rmSync(target, { force: true });
        if (report) report.freedBlobFiles++;
      }
    }
  });
}

/* ================= Streaming Encrypted Upload & Download ================= */
export async function handleStreamingUpload(db, cfg, req, user, {
  rawFilename,
  folderId = null,
  taskId = null,
  projectId = null,
  declaredBytes = null,
  onStored = null,
  mimeTypeOverride = '',
  ip = '',
  userAgent = '',
}) {
  const safeName = sanitizeFileName(rawFilename);
  const ext = path.extname(safeName).toLowerCase();
  const s = getStorageSettings(db);
  const quota = getEffectiveUserQuota(db, user.id);

  if (!quota.canUpload) {
    throw new HttpError(403, 'Загрузка файлов запрещена для вашей учётной записи');
  }
  if (!ext || HARD_BLOCKED_EXTS.has(ext)) {
    throw new HttpError(400, `Запрещённое расширение файла: ${ext || 'без расширения'}`);
  }
  const allowedSet = new Set(
    String(quota.allowedExtensions || '')
      .split(',')
      .map(x => x.trim().toLowerCase())
      .filter(Boolean)
  );
  if (!allowedSet.has(ext)) {
    throw new HttpError(400, `Тип файла ${ext} не разрешён политикой квоты`);
  }

  if (folderId !== null) {
    const folder = db.get('SELECT id, owner_id FROM folders WHERE id = ?', folderId);
    if (!folder) throw new HttpError(404, 'Папка не найдена');
    if (folder.owner_id !== user.id && !isAdminOrAbove(user)) {
      throw new HttpError(403, 'Нет доступа к указанной папке');
    }
  }

  let resolvedProjectId = projectId;
  if (taskId !== null) {
    const task = db.get('SELECT id, project_id AS projectId, assignee_id AS assigneeId, created_by AS createdBy FROM tasks WHERE id = ?', taskId);
    if (!task) throw new HttpError(404, 'Задача не найдена');
    if (!canViewTask(db, user, task)) throw new HttpError(403, 'Нет доступа к задаче для прикрепления файла');
    resolvedProjectId = task.projectId;
  } else if (resolvedProjectId !== null) {
    if (!canAccessProject(db, user, resolvedProjectId)) {
      throw new HttpError(403, 'Нет доступа к проекту');
    }
  }

  // Check disk space & reserve concurrent quota atomically BEFORE streaming bytes
  const disk = evaluateAndRecordStorageAlerts(db, cfg, { autoCleanupOnCritical: true });
  if (disk.protectionLevel === 'upload_blocked' || disk.protectionLevel === 'critical') {
    db.run(
      "INSERT INTO file_transfer_logs (user_id, direction, bytes, status, error_reason, ip_address) VALUES (?, 'upload', ?, 'blocked', 'disk_protection', ?)",
      user.id, declaredBytes || 0, ip
    );
    throw new HttpError(507, `Загрузка временно заблокирована защитой диска (${disk.usedPct}%)`);
  }

  const expectedSize = Number.isFinite(declaredBytes) && declaredBytes > 0 ? declaredBytes : 0;
  if (expectedSize > quota.maxFileBytes) {
    throw new HttpError(413, `Размер файла превышает лимит (${Math.round(quota.maxFileBytes / 1048576)} МБ)`);
  }
  if (expectedSize > disk.availableBytes) {
    throw new HttpError(507, 'Недостаточно свободного места на диске хостинга');
  }

  const tmpDir = path.join(cfg.uploadsDir, '.tmp');
  const blobsDir = path.join(cfg.uploadsDir, 'blobs');
  ensurePrivateDir(tmpDir);
  ensurePrivateDir(blobsDir);

  const reservationId = randomUuid();
  const tmpPath = path.join(tmpDir, `${reservationId}.part`);
  const now = Date.now();

  db.tx(() => {
    // Re-read inside serialized IMMEDIATE transaction to stop concurrent quota races
    const freshQuota = getEffectiveUserQuota(db, user.id);
    if (freshQuota.activeTransfers >= freshQuota.maxConcurrentTransfers) {
      throw new HttpError(429, `Превышен лимит одновременных загрузок (${freshQuota.maxConcurrentTransfers})`);
    }
    const reserveBytes = expectedSize || Math.min(freshQuota.maxFileBytes, freshQuota.freeBytes);
    if (expectedSize > freshQuota.freeBytes) {
      throw new HttpError(413, 'Превышена квота дискового пространства пользователя');
    }
    if (expectedSize > freshQuota.dailyUploadRemaining) {
      throw new HttpError(429, 'Превышен дневной лимит загрузки (Daily Upload Limit)');
    }
    if (freshQuota.freeBytes <= 0 || freshQuota.dailyUploadRemaining <= 0) {
      throw new HttpError(413, 'Квота пользователя или дневной лимит исчерпаны');
    }
    db.run(
      'INSERT INTO upload_reservations (reservation_id, user_id, reserved_bytes, temp_path, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      reservationId, user.id, reserveBytes, tmpPath, now + s.temp_ttl_hours * 3600_000, now
    );
  });

  const blobSalt = crypto.randomBytes(16);
  const chunkKey = deriveChunkKey(blobMasterKey(cfg), blobSalt);
  const hasher = crypto.createHash('sha256');
  const outFd = fs.openSync(tmpPath, 'wx', 0o600);

  let totalPlainBytes = 0;
  let totalEncryptedBytes = 0;
  let headBuf = Buffer.alloc(0);
  let headerChecked = false;
  let chunkIndex = 0;
  let pendingPlain = Buffer.alloc(0);

  const writeAll = buf => {
    fs.writeSync(outFd, buf, 0, buf.length);
    totalEncryptedBytes += buf.length;
  };

  const flushChunk = (plainChunk, isFinal) => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', chunkKey, iv);
    cipher.setAAD(Buffer.from(`c:${chunkIndex}:${isFinal ? 1 : 0}`));
    const enc = plainChunk.length ? Buffer.concat([cipher.update(plainChunk), cipher.final()]) : cipher.final();
    const tag = cipher.getAuthTag();
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeUInt32BE(plainChunk.length, 0);
    writeAll(Buffer.concat([lenBuf, iv, tag, enc]));
    chunkIndex++;
  };

  try {
    writeAll(Buffer.concat([STREAM_MAGIC, blobSalt]));

    const maxAllowedStream = Math.min(quota.maxFileBytes, quota.freeBytes, quota.dailyUploadRemaining, disk.availableBytes);

    for await (const rawChunk of req) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (!buf.length) continue;

      totalPlainBytes += buf.length;
      if (totalPlainBytes > maxAllowedStream) {
        throw new HttpError(413, 'Превышен допустимый размер файла или квота пользователя/диска');
      }

      if ((ext === '.txt' || ext === '.csv') && buf.includes(0x00)) {
        throw new HttpError(400, 'Текстовый файл содержит бинарные NUL-байты');
      }

      if (headBuf.length < 64) {
        headBuf = Buffer.concat([headBuf, buf.subarray(0, 64 - headBuf.length)]);
        if (!headerChecked && headBuf.length >= 12) {
          checkExtensionAndSignature(ext, headBuf, quota.allowedExtensions);
          headerChecked = true;
        }
      }

      hasher.update(buf);
      pendingPlain = pendingPlain.length ? Buffer.concat([pendingPlain, buf]) : buf;
      while (pendingPlain.length >= CHUNK_SIZE) {
        flushChunk(pendingPlain.subarray(0, CHUNK_SIZE), false);
        pendingPlain = pendingPlain.subarray(CHUNK_SIZE);
      }
    }

    if (totalPlainBytes === 0) {
      throw new HttpError(400, 'Файл пуст');
    }
    if (!headerChecked) {
      checkExtensionAndSignature(ext, headBuf, quota.allowedExtensions);
    }

    if (pendingPlain.length > 0) {
      flushChunk(pendingPlain, false);
    }
    // Final zero-length authenticated EOF chunk to prevent truncation tampering
    flushChunk(Buffer.alloc(0), true);
    fs.closeSync(outFd);
    hardenFilePermissions(tmpPath);

    const sha256 = hasher.digest('hex');
    const storedName = `blobs/${sha256}.stfs`;
    const blobFullPath = path.join(blobsDir, `${sha256}.stfs`);
    const fileUuid = randomUuid();
    const mimeType = String(mimeTypeOverride || MIME_MAP[ext] || 'application/octet-stream').slice(0, 191);
    const expiresAt = quota.retentionDays > 0
      ? new Date(Date.now() + quota.retentionDays * 86_400_000).toISOString().slice(0, 19).replace('T', ' ')
      : null;

    let deduplicated = false;
    let fileId;

    withBlobLock(db, sha256, () => {
      db.tx(() => {
        db.run('DELETE FROM upload_reservations WHERE reservation_id = ?', reservationId);

        // Final atomic quota + disk protection re-check before committing metadata
        const finalQuota = getEffectiveUserQuota(db, user.id);
        if (totalPlainBytes > finalQuota.freeBytes) {
          throw new HttpError(413, 'Превышена квота дискового пространства пользователя');
        }
        if (totalPlainBytes > finalQuota.dailyUploadRemaining) {
          throw new HttpError(429, 'Превышен дневной лимит загрузки');
        }
        const freshDisk = getDiskAndStorageStats(db, cfg);
        if (freshDisk.protectionLevel === 'upload_blocked' || freshDisk.protectionLevel === 'critical' || totalPlainBytes > freshDisk.availableBytes) {
          throw new HttpError(507, 'Недостаточно свободного места на диске');
        }

        const existingBlob = db.get('SELECT sha256 FROM file_blobs WHERE sha256 = ?', sha256);
        if (existingBlob && fs.existsSync(blobFullPath)) {
          db.run('UPDATE file_blobs SET ref_count = ref_count + 1 WHERE sha256 = ?', sha256);
          deduplicated = true;
        } else {
          if (existingBlob) {
            db.run('UPDATE file_blobs SET ref_count = ref_count + 1, encrypted_bytes = ? WHERE sha256 = ?', totalEncryptedBytes, sha256);
          } else {
            db.run(
              'INSERT INTO file_blobs (sha256, stored_name, size_bytes, encrypted_bytes, ref_count) VALUES (?, ?, ?, ?, 1)',
              sha256, storedName, totalPlainBytes, totalEncryptedBytes
            );
          }
        }

        const ins = db.run(
          `INSERT INTO files (uuid, owner_id, folder_id, task_id, project_id, blob_sha256, original_name, mime_type, ext, size_bytes, status, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
          fileUuid, user.id, folderId, taskId, resolvedProjectId, sha256, safeName, mimeType, ext, totalPlainBytes, expiresAt
        );
        fileId = Number(ins.lastInsertRowid);
        onStored?.({ id: fileId, sizeBytes: totalPlainBytes, mimeType, name: safeName });

        db.run(
          "INSERT INTO file_transfer_logs (user_id, file_id, direction, bytes, status, ip_address) VALUES (?, ?, 'upload', ?, 'completed', ?)",
          user.id, fileId, totalPlainBytes, ip
        );
        if (!deduplicated) {
          fs.renameSync(tmpPath, blobFullPath);
          hardenFilePermissions(blobFullPath);
        }
      });
    });

    if (deduplicated) {
      fs.rmSync(tmpPath, { force: true });
    }

    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'file.upload',
      targetType: 'file',
      targetId: fileId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { sizeBytes: totalPlainBytes, sha256, deduplicated, taskId, folderId },
    });

    return {
      ...db.get(
        `SELECT id, uuid, owner_id AS ownerId, folder_id AS folderId, task_id AS taskId, project_id AS projectId,
                blob_sha256 AS sha256, original_name AS originalName, mime_type AS mimeType, ext, size_bytes AS sizeBytes,
                status, expires_at AS expiresAt, created_at AS createdAt
         FROM files WHERE id = ?`,
        fileId
      ),
      deduplicated,
    };
  } catch (err) {
    try { fs.closeSync(outFd); } catch { /* already closed */ }
    fs.rmSync(tmpPath, { force: true });
    try {
      db.run('DELETE FROM upload_reservations WHERE reservation_id = ?', reservationId);
      db.run(
        "INSERT INTO file_transfer_logs (user_id, direction, bytes, status, error_reason, ip_address) VALUES (?, 'upload', ?, 'failed', ?, ?)",
        user.id, totalPlainBytes, String(err.message || 'upload_error').slice(0, 200), ip
      );
    } catch { /* ignore logging failure */ }
    throw err;
  }
}

export function canUserAccessFile(db, user, file, { requireDownload = false } = {}) {
  if (!user || !file) return false;
  if (user.access === 'super_admin') return true;
  if (file.ownerId === user.id) return true;
  try {
    const internalNoteAtt = db.get(
      `SELECT m.message_type AS messageType
       FROM support_request_attachments sra
       JOIN support_request_messages m ON m.id = sra.message_id
       WHERE sra.file_id = ? AND m.message_type = 'internal_note' LIMIT 1`,
      file.id
    );
    if (internalNoteAtt) return false;
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
  }
  if (isAdminOrAbove(user)) return true;
  if (file.status !== 'active') return false;

  const share = db.get(
    'SELECT permission FROM file_shares WHERE file_id = ? AND shared_with = ? AND (expires_at IS NULL OR expires_at >= ?)',
    file.id, user.id, utcNowSql()
  );
  if (share) {
    if (requireDownload && share.permission !== 'download') return false;
    return true;
  }
  try {
    const internalLinks = db.all(
      `SELECT target_type AS targetType, project_id AS projectId, task_id AS taskId,
              comment_id AS commentId, owner_user_id AS ownerUserId, doc_scope AS docScope
       FROM external_file_links
       WHERE (internal_file_id = ? AND provider IN ('nextcloud','google_drive'))
          OR (provider = 'platform' AND remote_file_id = ?)`,
      file.id, String(file.id)
    );
    for (const internalLink of internalLinks) {
      if (internalLink.targetType === 'task' || internalLink.targetType === 'comment') {
        const task = internalLink.taskId
          ? db.get(
              'SELECT id, project_id AS projectId, assignee_id AS assigneeId, created_by AS createdBy, manager_id AS managerId, director_id AS directorId FROM tasks WHERE id = ?',
              internalLink.taskId
            )
          : null;
        if (task && canViewTask(db, user, task)) return true;
      } else if (internalLink.targetType === 'project') {
        if (internalLink.projectId && canAccessProject(db, user, internalLink.projectId)) return true;
      } else if (internalLink.targetType === 'document') {
        if (internalLink.docScope === 'company' && hasPermission(user, 'files')) return true;
        if (internalLink.docScope && internalLink.docScope !== 'company') {
          if (canAccessDocument(db, user, {
            scope: internalLink.docScope,
            ownerUserId: internalLink.ownerUserId,
            projectId: internalLink.projectId,
            taskId: internalLink.taskId,
          })) return true;
        }
      }
    }
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
  }
  if (file.taskId) {
    const task = db.get(
      'SELECT id, project_id AS projectId, assignee_id AS assigneeId, created_by AS createdBy, manager_id AS managerId, director_id AS directorId FROM tasks WHERE id = ?',
      file.taskId
    );
    if (task && canViewTask(db, user, task)) return true;
  }
  // Platform files attached as task references via external_file_links (zero blob duplication)
  try {
    const linkedTasks = db.all(
      `SELECT t.id, t.project_id AS projectId, t.assignee_id AS assigneeId, t.created_by AS createdBy,
              t.manager_id AS managerId, t.director_id AS directorId
       FROM external_file_links l
       JOIN tasks t ON t.id = l.task_id
       WHERE l.provider = 'platform' AND l.target_type = 'task' AND l.remote_file_id = ?`,
      String(file.id)
    );
    for (const task of linkedTasks) {
      if (canViewTask(db, user, task)) return true;
    }
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
  }
  // v013: a file attached to a project suggestion/discussion is readable by everyone who can open any linked project.
  try {
    const atts = db.all(
      `SELECT DISTINCT d.project_id AS projectId FROM project_discussion_attachments a
       JOIN project_discussions d ON d.id = a.discussion_id
       WHERE a.file_id = ?`,
      file.id
    );
    for (const att of atts) {
      if (canAccessProject(db, user, att.projectId)) return true;
    }
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
  }
  // v018: a file attached to a support request is readable by the request owner (and super_admin / admins for public replies).
  try {
    const sAtt = db.get(
      `SELECT sr.employee_id AS employeeId
       FROM support_request_attachments sra
       JOIN support_requests sr ON sr.id = sra.request_id
       LEFT JOIN support_request_messages m ON m.id = sra.message_id
       WHERE sra.file_id = ? AND COALESCE(m.message_type, '') <> 'internal_note' LIMIT 1`,
      file.id
    );
    if (sAtt && Number(sAtt.employeeId) === user.id) return true;
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
  }
  return false;
}

function readExactSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const n = fs.readSync(fd, buf, offset, buf.length - offset, null);
    if (n === 0) break;
    offset += n;
  }
  return offset;
}

const SAFE_INLINE_PREVIEW_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/json',
]);

export async function streamDecryptedFileDownload(db, cfg, user, fileId, res, { ip = '', userAgent = '', inline = false } = {}) {
  const file = db.get(
    `SELECT f.id, f.uuid, f.owner_id AS ownerId, f.task_id AS taskId, f.project_id AS projectId,
            f.blob_sha256 AS sha256, f.original_name AS originalName, f.mime_type AS mimeType,
            f.size_bytes AS sizeBytes, f.status, fb.stored_name AS storedName
     FROM files f JOIN file_blobs fb ON fb.sha256 = f.blob_sha256
     WHERE f.id = ?`,
    fileId
  );
  if (!file) throw new HttpError(404, 'Файл не найден');
  const allowInline = Boolean(inline) && SAFE_INLINE_PREVIEW_MIMES.has(String(file.mimeType || '').split(';')[0].trim().toLowerCase());
  if (!canUserAccessFile(db, user, file, { requireDownload: !allowInline })) {
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'file.download_denied',
      targetType: 'file',
      targetId: fileId,
      status: 'denied',
      ipAddress: ip,
      userAgent,
    });
    throw new HttpError(403, 'Нет доступа к этому файлу');
  }

  if (inline && file.sizeBytes > 15 * 1024 * 1024) throw new HttpError(413, 'Файл превышает лимит просмотра (15 МБ).');
  const quota = getEffectiveUserQuota(db, user.id);
  if (!quota.canDownload) {
    throw new HttpError(403, 'Скачивание файлов запрещено для вашей учётной записи');
  }
  if (file.sizeBytes > quota.dailyDownloadRemaining) {
    db.run(
      "INSERT INTO file_transfer_logs (user_id, file_id, direction, bytes, status, error_reason, ip_address) VALUES (?, ?, 'download', ?, 'blocked', 'daily_download_limit', ?)",
      user.id, fileId, file.sizeBytes, ip
    );
    throw new HttpError(429, 'Превышен дневной лимит скачивания (Daily Download Limit)');
  }

  const blobsRoot = path.resolve(cfg.uploadsDir, 'blobs');
  const fullPath = path.resolve(cfg.uploadsDir, file.storedName);
  if (!fullPath.startsWith(blobsRoot + path.sep) || !fs.existsSync(fullPath)) {
    throw new HttpError(404, 'Физический объект файла отсутствует на диске');
  }

  const fd = fs.openSync(fullPath, 'r');
  try {
    const header = Buffer.allocUnsafe(STREAM_MAGIC.length + 16);
    const hRead = readExactSync(fd, header);
    if (hRead !== header.length || !header.subarray(0, STREAM_MAGIC.length).equals(STREAM_MAGIC)) {
      throw new HttpError(500, 'Повреждён заголовок файла');
    }
    const blobSalt = header.subarray(STREAM_MAGIC.length);
    const chunkKey = deriveChunkKey(blobMasterKey(cfg), blobSalt);

    const asciiFallback = file.originalName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    const utf8Name = encodeURIComponent(file.originalName);
    const dispType = allowInline ? 'inline' : 'attachment';
    const previewCsp = allowInline
      ? "default-src 'none'; frame-ancestors 'self'"
      : "default-src 'none'; sandbox";
    res.writeHead(200, {
      'Content-Type': file.mimeType,
      'Content-Length': file.sizeBytes,
      'Content-Disposition': `${dispType}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Name}`,
      'Content-Security-Policy': previewCsp,
      'X-Frame-Options': allowInline ? 'SAMEORIGIN' : 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });

    const lenBuf = Buffer.allocUnsafe(4);
    let chunkIndex = 0;
    let seenEof = false;

    while (true) {
      const lr = readExactSync(fd, lenBuf);
      if (lr === 0) break;
      if (lr !== 4) throw new HttpError(500, 'Неожиданный конец зашифрованного потока');
      const plainLen = lenBuf.readUInt32BE(0);
      if (plainLen > CHUNK_SIZE) throw new HttpError(500, 'Некорректный размер блока');

      const frame = Buffer.allocUnsafe(12 + 16 + plainLen);
      const fr = readExactSync(fd, frame);
      if (fr !== frame.length) throw new HttpError(500, 'Повреждён блок файла');

      const iv = frame.subarray(0, 12);
      const tag = frame.subarray(12, 28);
      const ct = frame.subarray(28);
      const isFinal = plainLen === 0;
      const decipher = crypto.createDecipheriv('aes-256-gcm', chunkKey, iv);
      decipher.setAAD(Buffer.from(`c:${chunkIndex}:${isFinal ? 1 : 0}`));
      decipher.setAuthTag(tag);
      const plain = ct.length ? Buffer.concat([decipher.update(ct), decipher.final()]) : decipher.final();
      chunkIndex++;

      if (isFinal) {
        seenEof = true;
        break;
      }
      if (!res.write(plain)) {
        await new Promise(resolve => res.once('drain', resolve));
      }
    }

    if (!seenEof) {
      throw new HttpError(500, 'Нарушена целостность файла (отсутствует EOF-метка)');
    }
    res.end();

    db.run(
      "INSERT INTO file_transfer_logs (user_id, file_id, direction, bytes, status, ip_address) VALUES (?, ?, 'download', ?, 'completed', ?)",
      user.id, fileId, file.sizeBytes, ip
    );
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'file.download',
      targetType: 'file',
      targetId: fileId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { sizeBytes: file.sizeBytes },
    });
  } finally {
    fs.closeSync(fd);
  }
}
