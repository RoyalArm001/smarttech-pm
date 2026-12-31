import crypto from 'node:crypto';
import fs from 'node:fs';
import { MYSQL_SCHEMA_VERSION } from './mysql-schema.mjs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir, hardenFilePermissions, isSubpath } from '../core/config.mjs';
import { decryptBuffer, encryptBuffer, sha256Hex } from '../auth/crypto.mjs';
import { utcNowSql } from './db.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from './mysql-db.mjs';
import { restoreSqliteSnapshotIntoMysql } from './mysql-migrate.mjs';
import { exportMysqlToSqliteSnapshot } from './sqlite-backup.mjs';

const BACKUP_MAGIC = Buffer.from('STBK1', 'ascii'); // 5 bytes
const BUNDLE_MAGIC = Buffer.from('SM2\0', 'ascii'); // 4 bytes: self-contained authenticated bundle header
export const WEEKLY_BACKUP_INTERVAL_MS = 7 * 86_400_000;
export const WEEKLY_RETENTION_MS = 28 * 86_400_000;
export const WEEKLY_MIN_KEEP = 4;

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function isBackupValidFormat(filePath) {
  return fs.existsSync(filePath) && fs.statSync(filePath).size > 33;
}

export function readBackupDiskStatus(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return { exists: false, completeHeader: false };
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 33) return { exists: true, completeHeader: false, sizeBytes: st.size };
    const fd = fs.openSync(filePath, 'r');
    try {
      const head = Buffer.alloc(13);
      const readBytes = fs.readSync(fd, head, 0, 13, 0);
      if (readBytes < 13 || !head.subarray(0, 5).equals(BACKUP_MAGIC)) {
        return { exists: true, completeHeader: false, sizeBytes: st.size };
      }
      if (head.subarray(5, 9).equals(BUNDLE_MAGIC)) {
        const hdrLen = head.readUInt32BE(9);
        if (hdrLen < 2 || hdrLen > 1048576 || 13 + hdrLen + 28 >= st.size) {
          return { exists: true, completeHeader: false, sizeBytes: st.size };
        }
      }
      return { exists: true, completeHeader: true, sizeBytes: st.size };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { exists: false, completeHeader: false };
  }
}

function readMeta(metaPath) {
  if (!fs.existsSync(metaPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return {};
  }
}

function dbHasTable(db, name) {
  try {
    if (db.engine === 'mysql') {
      return Boolean(db.get('SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', name));
    }
    return Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?", name));
  } catch {
    return false;
  }
}

function collectStorageAttachments(db, cfg) {
  const uploadsDir = cfg?.uploadsDir || (cfg?.dataRoot ? path.join(cfg.dataRoot, 'uploads') : null);
  if (!uploadsDir || !fs.existsSync(uploadsDir)) {
    return { archiveBuf: Buffer.alloc(0), count: 0, missingStorageFiles: [] };
  }
  const seen = new Set();
  const entries = [];
  const missingStorageFiles = [];
  const toPosix = s => String(s || '').replace(/\\/g, '/').replace(/^\/+/, '');

  const tryAdd = (kind, rawRel, extra = {}) => {
    const relPath = toPosix(rawRel);
    if (!relPath || seen.has(relPath)) return;
    const abs = path.resolve(uploadsDir, relPath);
    if (!isSubpath(abs, uploadsDir)) return;
    seen.add(relPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      missingStorageFiles.push(relPath);
      return;
    }
    const data = fs.readFileSync(abs);
    entries.push({
      kind,
      relPath,
      ...extra,
      blobSha256: sha256Hex(data),
      sizeBytes: data.length,
      data,
    });
  };

  if (dbHasTable(db, 'documents')) {
    for (const row of db.all('SELECT id, uuid, stored_name AS storedName FROM documents ORDER BY id ASC')) {
      tryAdd('document', row.storedName, { id: row.id, uuid: row.uuid });
    }
  }
  if (dbHasTable(db, 'file_blobs') && dbHasTable(db, 'files')) {
    for (const row of db.all(
      `SELECT DISTINCT fb.stored_name AS storedName, fb.sha256
       FROM file_blobs fb
       JOIN files f ON f.blob_sha256 = fb.sha256
       WHERE f.status = 'active'
       ORDER BY fb.stored_name ASC`
    )) {
      tryAdd('file_blob', row.storedName, { sha256: row.sha256 });
    }
  }
  if (dbHasTable(db, 'user_workspace_backgrounds')) {
    try {
      for (const row of db.all('SELECT user_id AS userId, storage_key AS storageKey FROM user_workspace_backgrounds WHERE storage_key IS NOT NULL AND storage_key <> \'\' ORDER BY user_id ASC')) {
        if (/^[0-9a-f-]{36}\.enc$/i.test(String(row.storageKey))) {
          tryAdd('workspace_background', `workspace-backgrounds/${row.storageKey}`, { userId: row.userId });
        }
      }
    } catch { /* pre-031 backup compatibility */ }
  }

  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const frames = [];
  for (const e of entries) {
    const { data, ...entryMeta } = e;
    const metaBuf = Buffer.from(JSON.stringify(entryMeta), 'utf8');
    const hdrLen = Buffer.allocUnsafe(4);
    hdrLen.writeUInt32BE(metaBuf.length, 0);
    const dataLen = Buffer.allocUnsafe(4);
    dataLen.writeUInt32BE(data.length, 0);
    frames.push(hdrLen, metaBuf, dataLen, data);
  }
  const archiveBuf = frames.length ? Buffer.concat(frames) : Buffer.alloc(0);
  for (const e of entries) e.data.fill(0);
  return { archiveBuf, count: entries.length, missingStorageFiles };
}

function decodeAttachmentFrames(attachmentBuf) {
  const entries = [];
  let offset = 0;
  while (offset < attachmentBuf.length) {
    if (offset + 4 > attachmentBuf.length) throw new Error('Truncated attachment bundle header length');
    const metaLen = attachmentBuf.readUInt32BE(offset);
    offset += 4;
    if (metaLen < 2 || metaLen > 65536 || offset + metaLen + 4 > attachmentBuf.length) {
      throw new Error('Corrupt attachment frame metadata');
    }
    const entryMeta = JSON.parse(attachmentBuf.subarray(offset, offset + metaLen).toString('utf8'));
    offset += metaLen;
    const dataLen = attachmentBuf.readUInt32BE(offset);
    offset += 4;
    if (dataLen < 0 || offset + dataLen > attachmentBuf.length) {
      throw new Error('Corrupt attachment frame payload length');
    }
    const relPath = String(entryMeta?.relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!relPath || relPath.includes('..') || path.isAbsolute(relPath)) {
      throw new Error(`Unsafe attachment path in backup: ${relPath}`);
    }
    const data = Buffer.from(attachmentBuf.subarray(offset, offset + dataLen));
    offset += dataLen;
    if (!entryMeta.blobSha256 || sha256Hex(data) !== entryMeta.blobSha256) {
      data.fill(0);
      throw new Error(`Нарушена контрольная сумма вложенного файла в архиве (${relPath})`);
    }
    entries.push({ ...entryMeta, relPath, data });
  }
  return entries;
}

/**
 * Exports the live database (MySQL primary, via temporary standalone SQLite `smarttech.db`) AND all active
 * encrypted storage attachments into a self-contained gzip-compressed AES-256-GCM bundle (`<id>.db.gz.enc`).
 * Embedded JSON metadata is authenticated as GCM AAD so downloaded `.db.gz.enc` artifacts recover standalone.
 */
export function createEncryptedBackup(db, cfg, { kind = 'manual', createdBy = null, verifyAfter = true, includeStorage = true } = {}) {
  ensurePrivateDir(cfg.backupsDir);
  const tmpDir = path.join(cfg.backupsDir, '.tmp');
  ensurePrivateDir(tmpDir);

  const backupId = `smarttech-${kind}-${stamp()}-${crypto.randomBytes(3).toString('hex')}`;
  const tmpDb = path.join(tmpDir, `${backupId}.smarttech.db`);
  const tmpEnc = path.join(tmpDir, `${backupId}.db.gz.enc`);
  const finalEnc = path.join(cfg.backupsDir, `${backupId}.db.gz.enc`);
  const metaPath = path.join(cfg.backupsDir, `${backupId}.meta.json`);

  let plainBuf = null;
  let attachmentArchiveBuf = Buffer.alloc(0);
  let schemaVersion = Number(MYSQL_SCHEMA_VERSION);
  let tableCounts = null;
  const sourceEngine = db.engine === 'mysql' ? 'mysql' : 'sqlite';

  try {
    if (db.engine === 'mysql') {
      const snapRes = exportMysqlToSqliteSnapshot(db, tmpDb);
      schemaVersion = Number(MYSQL_SCHEMA_VERSION);
      tableCounts = snapRes.tableCounts;
    } else {
      // Explicit SQLite snapshot path (used by migration-007-to-011 pre-upgrade snapshots only)
      db.raw.exec(`VACUUM INTO '${tmpDb.replace(/'/g, "''")}'`);
      const snap = new DatabaseSync(tmpDb, { readOnly: true });
      try {
        const check = snap.prepare('PRAGMA integrity_check').get();
        if (check?.integrity_check !== 'ok') {
          throw new Error(`Snapshot SQLite integrity_check failed: ${check?.integrity_check}`);
        }
        schemaVersion = snap.prepare('PRAGMA user_version').get().user_version || 0;
      } finally {
        snap.close();
      }
    }

    plainBuf = fs.readFileSync(tmpDb);
    const attBundle = includeStorage
      ? collectStorageAttachments(db, cfg)
      : { archiveBuf: Buffer.alloc(0), count: 0, missingStorageFiles: [] };
    attachmentArchiveBuf = attBundle.archiveBuf;

    const combinedPlain = Buffer.concat([plainBuf, attachmentArchiveBuf]);
    const compressed = zlib.gzipSync(combinedPlain, { level: 9 });
    combinedPlain.fill(0);

    const createdAt = new Date().toISOString();
    const plainSha = sha256Hex(plainBuf);
    const attachmentsSha = sha256Hex(attachmentArchiveBuf);
    const embeddedHeader = {
      v: 2,
      backupId,
      kind,
      format: 'sqlite_enc_v1',
      selfContained: true,
      sourceEngine,
      sqliteEntryName: 'smarttech.db',
      schemaVersion,
      createdAt,
      sqliteBytes: plainBuf.length,
      plainSha256: plainSha,
      attachmentsCount: attBundle.count,
      attachmentsBytes: attachmentArchiveBuf.length,
      attachmentsSha256: attachmentsSha,
      ...(attBundle.missingStorageFiles.length ? { missingStorageFiles: attBundle.missingStorageFiles } : {}),
      ...(tableCounts ? { tableCounts } : {}),
    };
    const headerBuf = Buffer.from(JSON.stringify(embeddedHeader), 'utf8');
    const headerLenBuf = Buffer.allocUnsafe(4);
    headerLenBuf.writeUInt32BE(headerBuf.length, 0);

    // Embedded metadata bytes act as GCM AAD so downloaded `.db.gz.enc` works without any sidecar `.meta.json`.
    const { iv, tag, encrypted } = encryptBuffer(compressed, cfg.backupKey, headerBuf);
    const out = Buffer.concat([BACKUP_MAGIC, BUNDLE_MAGIC, headerLenBuf, headerBuf, iv, tag, encrypted]);

    fs.writeFileSync(tmpEnc, out, { mode: 0o600 });
    fs.renameSync(tmpEnc, finalEnc);
    hardenFilePermissions(finalEnc);

    const encSha = sha256Hex(out);
    const meta = {
      ...embeddedHeader,
      createdBy,
      filePath: finalEnc,
      sha256: encSha,
      sizeBytes: out.length,
      plainSizeBytes: plainBuf.length,
      verified: false,
    };
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), { mode: 0o600 });
    hardenFilePermissions(metaPath);

    let verified = false;
    if (verifyAfter) {
      const ver = verifyEncryptedBackup(finalEnc, cfg);
      if (!ver.ok) {
        fs.rmSync(finalEnc, { force: true });
        fs.rmSync(metaPath, { force: true });
        throw new Error(`Post-backup verification failed: ${ver.error}`);
      }
      verified = true;
      meta.verified = true;
      meta.verifiedAt = new Date().toISOString();
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), { mode: 0o600 });
      hardenFilePermissions(metaPath);
    }

    const nowSql = utcNowSql();
    const hasHistory = db.engine === 'mysql'
      ? Boolean(db.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'backup_history'"))
      : Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='backup_history'"));
    if (hasHistory) {
      if (db.engine === 'mysql') {
        db.run(
          `INSERT INTO backup_history (backup_id, kind, file_path, sha256, size_bytes, encrypted, verified, schema_version, created_by, created_at, verified_at, format, notes)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'sqlite_enc_v1', ?)`,
          backupId, kind, finalEnc, encSha, out.length, verified ? 1 : 0, String(schemaVersion), createdBy, nowSql, verified ? nowSql : null, `engine=${sourceEngine}`
        );
      } else {
        db.run(
          `INSERT INTO backup_history (backup_id, kind, file_path, sha256, size_bytes, encrypted, verified, schema_version, created_by, created_at, verified_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
          backupId, kind, finalEnc, encSha, out.length, verified ? 1 : 0, String(schemaVersion), createdBy, nowSql, verified ? nowSql : null
        );
      }
    }

    // Prune expired backups ONLY AFTER the replacement backup succeeded and passed verification.
    if (verified) {
      applyRetentionPolicy(cfg, kind, {
        db,
        replacementVerified: true,
        replacementBackupId: backupId,
      });
    }

    return {
      backupId,
      kind,
      format: 'sqlite_enc_v1',
      filePath: finalEnc,
      metaPath,
      sha256: encSha,
      plainSha256: plainSha,
      sizeBytes: out.length,
      schemaVersion,
      verified,
      sourceEngine,
      attachmentsCount: attBundle.count,
      selfContained: true,
    };
  } finally {
    if (plainBuf) plainBuf.fill(0);
    if (attachmentArchiveBuf) attachmentArchiveBuf.fill(0);
    fs.rmSync(tmpDb, { force: true });
    fs.rmSync(tmpEnc, { force: true });
  }
}

export function decryptBackupToBuffer(encPath, cfg) {
  const abs = path.resolve(encPath);
  const raw = fs.readFileSync(abs);
  if (raw.length < 34 || !raw.subarray(0, 5).equals(BACKUP_MAGIC)) {
    throw new Error('Неверный формат зашифрованной резервной копии');
  }
  const metaPath = abs.replace(/\.db\.gz\.enc$/, '.meta.json');
  const sidecarMeta = readMeta(metaPath);
  const rawSha = sha256Hex(raw);
  if (sidecarMeta.sha256 && rawSha !== sidecarMeta.sha256) {
    throw new Error('Нарушена контрольная сумма SHA-256 архива резервной копии');
  }

  // Self-contained v2 bundle (`STBK1` + `SM2\0` + uint32 hdrLen + embedded AAD header JSON + iv + tag + ciphertext)
  if (raw.length > 41 && raw.subarray(5, 9).equals(BUNDLE_MAGIC)) {
    const hdrLen = raw.readUInt32BE(9);
    if (hdrLen < 2 || hdrLen > 1048576 || 13 + hdrLen + 28 >= raw.length) {
      throw new Error('Повреждён заголовок автономной резервной копии');
    }
    const headerBuf = raw.subarray(13, 13 + hdrLen);
    let embeddedHeader;
    try {
      embeddedHeader = JSON.parse(headerBuf.toString('utf8'));
    } catch {
      throw new Error('Некорректный JSON заголовка резервной копии');
    }
    const ivStart = 13 + hdrLen;
    const iv = raw.subarray(ivStart, ivStart + 12);
    const tag = raw.subarray(ivStart + 12, ivStart + 28);
    const ciphertext = raw.subarray(ivStart + 28);
    const compressed = decryptBuffer(ciphertext, iv, tag, cfg.backupKey, headerBuf);
    const combinedPlain = zlib.gunzipSync(compressed);
    const sqliteBytes = Number(embeddedHeader.sqliteBytes);
    if (!Number.isInteger(sqliteBytes) || sqliteBytes < 16 || sqliteBytes > combinedPlain.length) {
      combinedPlain.fill(0);
      throw new Error('Некорректный размер SQLite внутри резервной копии');
    }
    const plainBuf = Buffer.from(combinedPlain.subarray(0, sqliteBytes));
    const attachmentRaw = Buffer.from(combinedPlain.subarray(sqliteBytes));
    const attHashActual = sha256Hex(attachmentRaw);
    combinedPlain.fill(0);

    if (embeddedHeader.plainSha256 && sha256Hex(plainBuf) !== embeddedHeader.plainSha256) {
      plainBuf.fill(0);
      attachmentRaw.fill(0);
      throw new Error('Нарушена контрольная сумма расшифрованной SQLite БД (plainSha256 mismatch)');
    }
    if (embeddedHeader.attachmentsBytes !== undefined && attachmentRaw.length !== Number(embeddedHeader.attachmentsBytes)) {
      plainBuf.fill(0);
      attachmentRaw.fill(0);
      throw new Error('Нарушен размер секции вложенных файлов в резервной копии');
    }
    if (embeddedHeader.attachmentsSha256 && attHashActual !== embeddedHeader.attachmentsSha256) {
      plainBuf.fill(0);
      attachmentRaw.fill(0);
      throw new Error('Нарушена контрольная сумма секции вложенных файлов (attachmentsSha256 mismatch)');
    }
    let attachments;
    try {
      attachments = decodeAttachmentFrames(attachmentRaw);
    } finally {
      attachmentRaw.fill(0);
    }
    if (embeddedHeader.attachmentsCount !== undefined && attachments.length !== Number(embeddedHeader.attachmentsCount)) {
      for (const a of attachments) a.data.fill(0);
      plainBuf.fill(0);
      throw new Error('Количество вложенных файлов не совпадает с заголовком архива');
    }
    const mergedMeta = { ...embeddedHeader, ...sidecarMeta };
    return { plainBuf, attachments, embeddedHeader, meta: mergedMeta, metaPath, rawSha256: rawSha };
  }

  // Legacy v1 format fallback (uses sidecar `.meta.json` AAD if present)
  const iv = raw.subarray(5, 17);
  const tag = raw.subarray(17, 33);
  const ciphertext = raw.subarray(33);
  const aad = sidecarMeta.aad || '';
  const compressed = decryptBuffer(ciphertext, iv, tag, cfg.backupKey, aad);
  const plainBuf = zlib.gunzipSync(compressed);
  if (sidecarMeta.plainSha256 && sha256Hex(plainBuf) !== sidecarMeta.plainSha256) {
    plainBuf.fill(0);
    throw new Error('Нарушена контрольная сумма расшифрованной SQLite БД (plainSha256 mismatch)');
  }
  return { plainBuf, attachments: [], embeddedHeader: null, meta: sidecarMeta, metaPath, rawSha256: rawSha };
}

export function verifyEncryptedBackup(encPath, cfg, db = null) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-verify-'));
  const probeDbPath = path.join(scratch, 'smarttech.db');
  let plainBuf = null;
  let decAttachments = [];
  try {
    const dec = decryptBackupToBuffer(encPath, cfg);
    plainBuf = dec.plainBuf;
    decAttachments = dec.attachments || [];
    const { meta } = dec;
    if (!plainBuf.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) {
      return { ok: false, error: 'Расшифрованный файл не является SQLite БД' };
    }
    fs.writeFileSync(probeDbPath, plainBuf, { mode: 0o600 });
    const snap = new DatabaseSync(probeDbPath, { readOnly: true });
    let counts = {};
    let schemaVersion = 0;
    let tableList = [];
    try {
      const check = snap.prepare('PRAGMA integrity_check').get();
      if (check?.integrity_check !== 'ok') {
        return { ok: false, error: `PRAGMA integrity_check=${check?.integrity_check}` };
      }
      const fkErrs = snap.prepare('PRAGMA foreign_key_check').all();
      if (fkErrs.length > 0) {
        return { ok: false, error: `PRAGMA foreign_key_check failed on ${fkErrs[0].table}` };
      }
      schemaVersion = snap.prepare('PRAGMA user_version').get().user_version || 0;
      tableList = snap.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map(r => r.name);
      const countTbl = name => (tableList.includes(name) ? Number(snap.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get()?.n || 0) : 0);
      counts = {
        users: countTbl('users'),
        projects: countTbl('projects'),
        tasks: countTbl('tasks'),
        work_logs: countTbl('work_logs'),
        audit_logs: countTbl('audit_logs'),
        files: countTbl('files'),
        documents: countTbl('documents'),
      };
      if (meta.tableCounts) {
        for (const [t, exp] of Object.entries(meta.tableCounts)) {
          if (tableList.includes(t) && countTbl(t) !== Number(exp)) {
            return { ok: false, error: `Row count mismatch for ${t}: expected ${exp}` };
          }
        }
      }
    } finally {
      snap.close();
    }

    if (db && meta.backupId) {
      const hasHistory = db.engine === 'mysql'
        ? Boolean(db.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'backup_history'"))
        : Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='backup_history'"));
      if (hasHistory) {
        db.run(
          'UPDATE backup_history SET verified = 1, verified_at = ? WHERE backup_id = ?',
          utcNowSql(), meta.backupId
        );
      }
    }

    return {
      ok: true,
      backupId: meta.backupId || path.basename(encPath, '.db.gz.enc'),
      kind: meta.kind || 'unknown',
      sourceEngine: meta.sourceEngine || 'mysql',
      schemaVersion: meta.schemaVersion || schemaVersion,
      sqliteSchemaVersion: schemaVersion,
      tables: tableList.length,
      counts,
      attachmentsCount: decAttachments.length,
      selfContained: Boolean(dec.embeddedHeader),
    };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    if (plainBuf) plainBuf.fill(0);
    for (const a of decAttachments) a.data?.fill?.(0);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export function listBackupFiles(cfg) {
  ensurePrivateDir(cfg.backupsDir);
  return fs.readdirSync(cfg.backupsDir)
    .filter(f => f.endsWith('.db.gz.enc'))
    .map(f => {
      const filePath = path.join(cfg.backupsDir, f);
      const st = fs.statSync(filePath);
      const meta = readMeta(filePath.replace(/\.db\.gz\.enc$/, '.meta.json'));
      const inferredKind = f.includes('-pre_update-')
        ? 'pre_update'
        : f.includes('-weekly-')
          ? 'weekly'
          : f.includes('-daily-')
            ? 'daily'
            : f.includes('-pre_migrate-')
              ? 'pre_migrate'
              : f.includes('-pre_restore-')
                ? 'pre_restore'
                : 'manual';
      return {
        fileName: f,
        filePath,
        backupId: meta.backupId || f.replace(/\.db\.gz\.enc$/, ''),
        kind: meta.kind || inferredKind,
        format: meta.format || 'sqlite_enc_v1',
        sourceEngine: meta.sourceEngine || 'mysql',
        createdAt: meta.createdAt || st.mtime.toISOString(),
        mtimeMs: meta.createdAt ? (Date.parse(meta.createdAt) || st.mtimeMs) : st.mtimeMs,
        schemaVersion: meta.schemaVersion ?? null,
        verified: meta.verified !== undefined ? Boolean(meta.verified) : null,
        sizeBytes: st.size,
        sha256: meta.sha256 || null,
      };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Checks whether an automatic 7-day weekly backup is due.
 */
export function shouldCreateWeeklyBackup(cfg, nowMs = Date.now()) {
  const weekly = listBackupFiles(cfg).filter(b => (b.kind === 'weekly' || b.kind === 'daily') && b.verified === true);
  if (!weekly.length) {
    return {
      needed: true,
      due: true,
      lastBackupAt: null,
      lastVerifiedAt: null,
      nextScheduledAt: new Date(nowMs).toISOString(),
      ageDays: null,
      latestCount: 0,
      intervalDays: 7,
      retentionWeeks: 4,
    };
  }
  const latest = weekly[0];
  const ageMs = Math.max(0, nowMs - latest.mtimeMs);
  const due = ageMs >= WEEKLY_BACKUP_INTERVAL_MS;
  return {
    needed: due,
    due,
    lastBackupAt: latest.createdAt,
    lastVerifiedAt: latest.createdAt,
    nextScheduledAt: new Date(latest.mtimeMs + WEEKLY_BACKUP_INTERVAL_MS).toISOString(),
    ageDays: Number((ageMs / 86_400_000).toFixed(2)),
    latestCount: weekly.length,
    intervalDays: 7,
    retentionWeeks: 4,
  };
}

/**
 * Creates a weekly SQLite recovery backup if 7+ days have elapsed since the latest verified weekly backup.
 */
export function ensureWeeklyBackup(db, cfg, { createdBy = null, force = false, nowMs = Date.now() } = {}) {
  const status = shouldCreateWeeklyBackup(cfg, nowMs);
  if (!force && !status.needed) {
    return { ok: true, created: false, skipped: true, ...status };
  }
  const bk = createEncryptedBackup(db, cfg, { kind: 'weekly', createdBy, verifyAfter: true });
  return { ok: true, created: true, skipped: false, backup: bk, ...bk };
}

function getLatestCompletedUpdateInfo(db, cfg) {
  if (db) {
    try {
      const hasTbl = db.engine === 'mysql'
        ? Boolean(db.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'system_updates'"))
        : Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='system_updates'"));
      if (hasTbl) {
        const row = db.get(
          "SELECT update_id, backup_id, started_at, finished_at FROM system_updates WHERE status = 'completed' ORDER BY id DESC LIMIT 1"
        );
        if (row) {
          return {
            backupId: row.backup_id || null,
            completedMs: Date.parse(row.finished_at || row.started_at || '') || 0,
          };
        }
      }
    } catch { /* fallback below */ }
  }
  const sharedDir = cfg.sharedDir || cfg.dataRoot;
  const opsPath = sharedDir ? path.join(sharedDir, 'operations.db') : '';
  if (opsPath && fs.existsSync(opsPath)) {
    try {
      const ops = new DatabaseSync(opsPath, { readOnly: true });
      try {
        const row = ops.prepare("SELECT finished, created FROM jobs WHERE action IN ('install', 'deploy') AND state = 'done' ORDER BY id DESC LIMIT 1").get();
        if (row) {
          return {
            backupId: null,
            completedMs: Date.parse(String(row.finished || row.created || '').replace(' ', 'T') + (String(row.finished || '').includes('Z') ? '' : 'Z')) || 0,
          };
        }
      } finally {
        ops.close();
      }
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * Deletes expired backups ONLY AFTER a replacement backup has been successfully created and verified.
 * - `weekly` / `daily`: 28-day (4-week) retention preserving at least the latest 4 verified weekly backups.
 * - `pre_update`: preserved until at least the next successful update completes (plus minimum 2 backups).
 * - `manual` / `pre_migrate` / `pre_restore`: preserves minimum 4 copies / 28 days.
 */
export function applyRetentionPolicy(
  cfgArg,
  kindArg = 'weekly',
  optsArg = {}
) {
  let cfg = cfgArg;
  let kind = kindArg;
  let opts = optsArg;
  // Support callers passing (db, cfg, opts) as well as canonical (cfg, kind, opts)
  if (cfgArg && !cfgArg.backupsDir && typeof kindArg === 'object' && kindArg?.backupsDir) {
    cfg = kindArg;
    opts = { db: cfgArg, ...(optsArg && typeof optsArg === 'object' ? optsArg : {}) };
    kind = opts.kind || 'weekly';
  }
  const { db = null, replacementVerified = false, replacementBackupId = null, nowMs = Date.now() } = opts || {};
  if (!replacementVerified) {
    return { deleted: [], count: 0, kind };
  }

  const all = listBackupFiles(cfg);
  const removed = [];

  if (kind === 'weekly' || kind === 'daily') {
    const periodic = all.filter(b => b.kind === 'weekly' || b.kind === 'daily');
    const maxAgeMs = Math.max(7, Number(cfg.backupRetentionWeeklyDays || 28)) * 86_400_000;
    const minKeep = Math.max(WEEKLY_MIN_KEEP, Number(cfg.backupRetentionWeeklyCount || WEEKLY_MIN_KEEP));
    // Require positive verification (verified === true); null/missing never counts as verified.
    const hasVerifiedReplacement = replacementBackupId
      ? periodic.some(b => b.backupId === replacementBackupId && b.verified === true)
      : periodic.some(b => b.verified === true);
    if (!hasVerifiedReplacement) return { deleted: [], count: 0, kind };

    const victims = [];
    let verifiedSeen = 0;
    for (const item of periodic) {
      if (item.verified !== true) continue;
      verifiedSeen += 1;
      if (verifiedSeen <= minKeep) continue;
      if (item.backupId === replacementBackupId) continue;
      if (nowMs - item.mtimeMs > maxAgeMs) {
        victims.push(item);
      }
    }
    for (const v of victims) {
      fs.rmSync(v.filePath, { force: true });
      fs.rmSync(v.filePath.replace(/\.db\.gz\.enc$/, '.meta.json'), { force: true });
      removed.push(v.fileName);
    }
    return { deleted: removed, count: removed.length, kind };
  }

  if (kind === 'pre_update') {
    const preUpdates = all.filter(b => b.kind === 'pre_update');
    const hasVerifiedPreUpdate = replacementBackupId
      ? preUpdates.some(b => b.backupId === replacementBackupId && b.verified === true)
      : preUpdates.some(b => b.verified === true);
    if (!hasVerifiedPreUpdate) return { deleted: [], count: 0, kind };
    const minKeep = Math.max(2, Number(cfg.backupRetentionPreUpdate || 4));
    const latestCompleted = getLatestCompletedUpdateInfo(db, cfg);
    let verifiedSeen = 0;
    for (const item of preUpdates) {
      if (item.verified !== true) continue;
      verifiedSeen += 1;
      if (verifiedSeen <= minKeep) continue;
      if (item.backupId === replacementBackupId) continue;
      if (latestCompleted?.backupId && item.backupId === latestCompleted.backupId) continue;
      // Never delete a pre-update backup unless a successful update completed strictly after it
      if (!latestCompleted || latestCompleted.completedMs <= item.mtimeMs) continue;
      fs.rmSync(item.filePath, { force: true });
      fs.rmSync(item.filePath.replace(/\.db\.gz\.enc$/, '.meta.json'), { force: true });
      removed.push(item.fileName);
    }
    return { deleted: removed, count: removed.length, kind };
  }

  const sameKind = all.filter(b => b.kind === kind);
  const hasVerifiedSameKind = replacementBackupId
    ? sameKind.some(b => b.backupId === replacementBackupId && b.verified === true)
    : sameKind.some(b => b.verified === true);
  if (!hasVerifiedSameKind) return { deleted: [], count: 0, kind };
  const keepCount = Math.max(4, Number(cfg.backupRetentionManual || 14));
  const maxAgeMs = 28 * 86_400_000;
  let verifiedSeen = 0;
  for (const item of sameKind) {
    if (item.verified !== true) continue;
    verifiedSeen += 1;
    if (verifiedSeen <= keepCount) continue;
    if (item.backupId === replacementBackupId) continue;
    if (nowMs - item.mtimeMs > maxAgeMs) {
      fs.rmSync(item.filePath, { force: true });
      fs.rmSync(item.filePath.replace(/\.db\.gz\.enc$/, '.meta.json'), { force: true });
      removed.push(item.fileName);
    }
  }
  return { deleted: removed, count: removed.length, kind };
}

/**
 * Decrypts, verifies, and restores a `.db.gz.enc` recovery archive back into live MySQL/MariaDB.
 * Creates and verifies a `pre_restore` safety backup of live MySQL BEFORE applying changes.
 * Refuses to overwrite newer employees unless `forceOverwrite: true` is explicitly passed.
 */
export function restoreEncryptedBackup(
  encPath,
  cfg,
  { db = null, liveDb = null, confirm = false, preserveNewerEmployees = true, forceOverwrite = false, legacySqliteTarget = false } = {}
) {
  if (!confirm) {
    throw new Error('Восстановление требует явного подтверждения (--confirm)');
  }

  const ver = verifyEncryptedBackup(encPath, cfg);
  if (!ver.ok) {
    throw new Error(`Восстановление отклонено: резервная копия не прошла проверку (${ver.error})`);
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-restore-'));
  const restoredSqlitePath = path.join(scratch, 'smarttech.db');
  let plainBuf = null;
  let decAttachments = [];
  let ownedMysql = null;
  let snapDb = null;

  try {
    const dec = decryptBackupToBuffer(encPath, cfg);
    plainBuf = dec.plainBuf;
    decAttachments = dec.attachments || [];
    const { meta } = dec;

    fs.writeFileSync(restoredSqlitePath, plainBuf, { mode: 0o600 });
    snapDb = new DatabaseSync(restoredSqlitePath, { readOnly: true });
    const ic = snapDb.prepare('PRAGMA integrity_check').get();
    if (ic?.integrity_check !== 'ok') {
      throw new Error(`Restored SQLite snapshot failed integrity_check: ${ic?.integrity_check}`);
    }
    if (legacySqliteTarget) {
      snapDb.close();
      snapDb = null;
    }

    // Explicit legacy SQLite target override ONLY (e.g., low-level v7->v11 migration unit tests)
    if (legacySqliteTarget) {
      const targetPath = path.resolve(cfg.dbPath);
      const targetDir = path.dirname(targetPath);
      ensurePrivateDir(targetDir);
      let safetyPath = null;
      if (fs.existsSync(targetPath)) {
        safetyPath = path.join(cfg.backupsDir, `pre-restore-safety-${stamp()}.db`);
        fs.copyFileSync(targetPath, safetyPath);
        hardenFilePermissions(safetyPath);
      }
      const staged = path.join(targetDir, `.restore-${process.pid}.db`);
      fs.writeFileSync(staged, plainBuf, { mode: 0o600 });
      fs.rmSync(`${targetPath}-wal`, { force: true });
      fs.rmSync(`${targetPath}-shm`, { force: true });
      fs.renameSync(staged, targetPath);
      hardenFilePermissions(targetPath);
      return {
        ok: true,
        restoredFrom: meta.backupId || path.basename(encPath),
        safetyBackup: safetyPath,
        usersCount: ver.counts?.users || 0,
      };
    }

    // Standard MySQL-exclusive live restoration
    let mysqlDb = liveDb || db;
    if (!mysqlDb || mysqlDb.engine !== 'mysql') {
      if (!cfg.mysqlConfig?.database || !cfg.mysqlConfig?.user) {
        snapDb.close();
        throw new Error('Для восстановления в MySQL/MariaDB настройте DB_HOST, DB_NAME, DB_USER, DB_PASSWORD');
      }
      ownedMysql = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
      mysqlDb = ownedMysql;
    }

    let preRestoreBackup = null;
    let safetyBackupId = null;
    let safetyMeta = null;
    const hasUsers = Boolean(
      mysqlDb.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'users'")
    );
    if (hasUsers && cfg.backupKey) {
      const safety = createEncryptedBackup(mysqlDb, cfg, { kind: 'pre_restore', verifyAfter: true });
      preRestoreBackup = safety.filePath;
      safetyBackupId = safety.backupId;
      safetyMeta = safety;
    }

    const restoreRes = restoreSqliteSnapshotIntoMysql(snapDb, mysqlDb, {
      preserveNewerEmployees,
      forceOverwrite,
    });

    // Preserve the newly created pre_restore safety backup row after backup_history was restored from snapshot.
    if (safetyMeta && safetyBackupId) {
      try {
        const hasHistory = Boolean(mysqlDb.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'backup_history'"));
        if (hasHistory) {
          const nowSql = utcNowSql();
          mysqlDb.run(
            `INSERT IGNORE INTO backup_history (backup_id, kind, file_path, sha256, size_bytes, encrypted, verified, schema_version, created_by, created_at, verified_at, format, notes)
             VALUES (?, 'pre_restore', ?, ?, ?, 1, ?, ?, NULL, ?, ?, ?, 'safety backup before restore')`,
            safetyMeta.backupId, safetyMeta.filePath, safetyMeta.sha256, safetyMeta.sizeBytes, safetyMeta.verified ? 1 : 0, String(safetyMeta.schemaVersion || MYSQL_SCHEMA_VERSION), nowSql, safetyMeta.verified ? nowSql : null, safetyMeta.format || 'sqlite_enc_v1'
          );
        }
      } catch { /* non-fatal on pre-021 tables */ }
    }

    // H04: Atomically restore backed-up encrypted attachment & document storage files onto target uploadsDir.
    let restoredStorageFiles = 0;
    if (decAttachments.length > 0) {
      const targetUploadsDir = cfg?.uploadsDir || (cfg?.dataRoot ? path.join(cfg.dataRoot, 'uploads') : null);
      if (!targetUploadsDir) {
        throw new Error('uploadsDir не настроен для восстановления вложенных файлов');
      }
      ensurePrivateDir(targetUploadsDir);
      for (const att of decAttachments) {
        const dest = path.resolve(targetUploadsDir, att.relPath);
        if (!isSubpath(dest, targetUploadsDir)) {
          throw new Error(`Недопустимый путь восстановления вложения: ${att.relPath}`);
        }
        ensurePrivateDir(path.dirname(dest));
        const stagePath = `${dest}.restore-${crypto.randomBytes(4).toString('hex')}.tmp`;
        fs.writeFileSync(stagePath, att.data, { mode: 0o600 });
        if (sha256Hex(fs.readFileSync(stagePath)) !== att.blobSha256) {
          fs.rmSync(stagePath, { force: true });
          throw new Error(`Ошибка проверки целостности восстановленного файла: ${att.relPath}`);
        }
        fs.renameSync(stagePath, dest);
        hardenFilePermissions(dest);
        restoredStorageFiles++;
      }
    }

    return {
      ok: true,
      restoredFrom: meta.backupId || path.basename(encPath),
      safetyBackup: preRestoreBackup,
      safetyBackupId,
      schemaVersion: restoreRes.schemaVersion,
      serverVersion: restoreRes.serverVersion,
      usersCount: restoreRes.usersCount,
      counts: restoreRes.counts,
      restoredStorageFiles,
    };
  } finally {
    try { snapDb?.close(); } catch { /* ignore */ }
    if (ownedMysql) ownedMysql.close();
    if (plainBuf) plainBuf.fill(0);
    for (const a of decAttachments) a.data?.fill?.(0);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
