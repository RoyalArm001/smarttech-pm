import crypto from 'node:crypto';
import fs from 'node:fs';
import { MYSQL_SCHEMA_VERSION } from './mysql-schema.mjs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir, hardenFilePermissions } from './config.mjs';
import { decryptBuffer, encryptBuffer, sha256Hex } from './crypto.mjs';
import { utcNowSql } from './db.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from './mysql-db.mjs';
import { restoreSqliteSnapshotIntoMysql } from './mysql-migrate.mjs';
import { exportMysqlToSqliteSnapshot } from './sqlite-backup.mjs';

const BACKUP_MAGIC = Buffer.from('STBK1', 'ascii'); // 5 bytes
export const WEEKLY_BACKUP_INTERVAL_MS = 7 * 86_400_000;
export const WEEKLY_RETENTION_MS = 28 * 86_400_000;
export const WEEKLY_MIN_KEEP = 4;

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function isBackupValidFormat(filePath) {
  return fs.existsSync(filePath) && fs.statSync(filePath).size > 33;
}

function readMeta(metaPath) {
  if (!fs.existsSync(metaPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Exports the live database (MySQL primary, via temporary standalone SQLite `smarttech.db`) into a
 * gzip-compressed AES-256-GCM encrypted backup archive (`<id>.db.gz.enc` + `<id>.meta.json`).
 * Verifies the archive before recording it as verified or running retention pruning.
 */
export function createEncryptedBackup(db, cfg, { kind = 'manual', createdBy = null, verifyAfter = true } = {}) {
  ensurePrivateDir(cfg.backupsDir);
  const tmpDir = path.join(cfg.backupsDir, '.tmp');
  ensurePrivateDir(tmpDir);

  const backupId = `smarttech-${kind}-${stamp()}-${crypto.randomBytes(3).toString('hex')}`;
  const tmpDb = path.join(tmpDir, `${backupId}.smarttech.db`);
  const tmpEnc = path.join(tmpDir, `${backupId}.db.gz.enc`);
  const finalEnc = path.join(cfg.backupsDir, `${backupId}.db.gz.enc`);
  const metaPath = path.join(cfg.backupsDir, `${backupId}.meta.json`);

  let plainBuf = null;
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
    const compressed = zlib.gzipSync(plainBuf, { level: 9 });
    const aad = `${backupId}|v${schemaVersion}|${sourceEngine}`;
    const { iv, tag, encrypted } = encryptBuffer(compressed, cfg.backupKey, aad);
    const out = Buffer.concat([BACKUP_MAGIC, iv, tag, encrypted]);

    fs.writeFileSync(tmpEnc, out, { mode: 0o600 });
    fs.renameSync(tmpEnc, finalEnc);
    hardenFilePermissions(finalEnc);

    const encSha = sha256Hex(out);
    const plainSha = sha256Hex(plainBuf);
    const meta = {
      backupId,
      kind,
      format: 'sqlite_enc_v1',
      sourceEngine,
      sqliteEntryName: 'smarttech.db',
      schemaVersion,
      createdAt: new Date().toISOString(),
      createdBy,
      backupId,
      kind,
      format: 'sqlite_enc_v1',
      filePath: finalEnc,
      sha256: encSha,
      plainSha256: plainSha,
      sizeBytes: out.length,
      plainSizeBytes: plainBuf.length,
      aad,
      verified: false,
      ...(tableCounts ? { tableCounts } : {}),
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
    };
  } finally {
    if (plainBuf) plainBuf.fill(0);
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
  const meta = readMeta(metaPath);
  if (meta.sha256 && sha256Hex(raw) !== meta.sha256) {
    throw new Error('Нарушена контрольная сумма SHA-256 архива резервной копии');
  }
  const iv = raw.subarray(5, 17);
  const tag = raw.subarray(17, 33);
  const ciphertext = raw.subarray(33);
  const aad = meta.aad || '';
  const compressed = decryptBuffer(ciphertext, iv, tag, cfg.backupKey, aad);
  const plainBuf = zlib.gunzipSync(compressed);
  if (meta.plainSha256 && sha256Hex(plainBuf) !== meta.plainSha256) {
    plainBuf.fill(0);
    throw new Error('Нарушена контрольная сумма расшифрованной SQLite БД (plainSha256 mismatch)');
  }
  return { plainBuf, meta, metaPath, rawSha256: sha256Hex(raw) };
}

export function verifyEncryptedBackup(encPath, cfg, db = null) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-verify-'));
  const probeDbPath = path.join(scratch, 'smarttech.db');
  let plainBuf = null;
  try {
    const dec = decryptBackupToBuffer(encPath, cfg);
    plainBuf = dec.plainBuf;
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
    };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    if (plainBuf) plainBuf.fill(0);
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
  let ownedMysql = null;
  let snapDb = null;

  try {
    const dec = decryptBackupToBuffer(encPath, cfg);
    plainBuf = dec.plainBuf;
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
    const hasUsers = Boolean(
      mysqlDb.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'users'")
    );
    if (hasUsers && cfg.backupKey) {
      const safety = createEncryptedBackup(mysqlDb, cfg, { kind: 'pre_restore', verifyAfter: true });
      preRestoreBackup = safety.filePath;
      safetyBackupId = safety.backupId;
    }

    const restoreRes = restoreSqliteSnapshotIntoMysql(snapDb, mysqlDb, {
      preserveNewerEmployees,
      forceOverwrite,
    });

    return {
      ok: true,
      restoredFrom: meta.backupId || path.basename(encPath),
      safetyBackup: preRestoreBackup,
      safetyBackupId,
      schemaVersion: restoreRes.schemaVersion,
      serverVersion: restoreRes.serverVersion,
      usersCount: restoreRes.usersCount,
      counts: restoreRes.counts,
    };
  } finally {
    try { snapDb?.close(); } catch { /* ignore */ }
    if (ownedMysql) ownedMysql.close();
    if (plainBuf) plainBuf.fill(0);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
