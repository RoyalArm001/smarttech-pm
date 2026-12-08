import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir, hardenFilePermissions } from './config.mjs';
import { decryptBuffer, deriveSubkey, encryptBuffer, sha256Hex } from './crypto.mjs';

const BACKUP_MAGIC = Buffer.from('STBK1', 'ascii');
const BACKUP_AAD = 'smarttech-backup-v1';

function backupSubkey(cfg) {
  return deriveSubkey(cfg.backupKey, 'backup-encryption-v1');
}

function safeTempPath(dir, prefix, ext = '.db') {
  ensurePrivateDir(dir);
  const name = `${prefix}-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  return path.join(dir, name);
}

function cleanupSqliteSidecars(dbPath) {
  for (const suffix of ['-wal', '-shm']) {
    fs.rmSync(dbPath + suffix, { force: true });
  }
}

export function createEncryptedBackup(db, cfg, { kind = 'manual', createdBy = null, verifyAfter = true } = {}) {
  if (!['daily', 'pre_update', 'pre_migrate', 'manual'].includes(kind)) {
    throw new Error(`Invalid backup kind: ${kind}`);
  }
  ensurePrivateDir(cfg.backupsDir);
  const tmpDir = path.join(cfg.backupsDir, '.tmp');
  const tmpDb = safeTempPath(tmpDir, 'snapshot');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupId = `bk-${kind}-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
  const outFile = path.join(cfg.backupsDir, `${backupId}.db.gz.enc`);
  const metaFile = `${outFile}.meta.json`;

  try {
    // 1. Atomic consistent SQLite snapshot (note: tmpDb path is strictly internal UUID-based)
    db.raw.exec(`VACUUM INTO '${tmpDb.replace(/'/g, "''")}'`);

    // 2. Verify snapshot DB integrity before compressing/encrypting
    const snap = new DatabaseSync(tmpDb, { readOnly: true });
    let schemaVersion = '000';
    try {
      const check = snap.prepare('PRAGMA integrity_check').get();
      if (!check || check.integrity_check !== 'ok') {
        throw new Error(`Snapshot integrity_check failed: ${JSON.stringify(check)}`);
      }
      const hasMig = snap.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
      if (hasMig) {
        const row = snap.prepare('SELECT MAX(version) AS v FROM schema_migrations').get();
        schemaVersion = row?.v || '000';
      }
    } finally {
      snap.close();
    }

    const plainBuf = fs.readFileSync(tmpDb);
    const plainSha256 = sha256Hex(plainBuf);
    const compressed = zlib.gzipSync(plainBuf, { level: 9 });
    const { iv, tag, encrypted } = encryptBuffer(compressed, backupSubkey(cfg), BACKUP_AAD);
    const bundle = Buffer.concat([BACKUP_MAGIC, iv, tag, encrypted]);
    const bundleSha256 = sha256Hex(bundle);

    const tmpOut = `${outFile}.tmp`;
    fs.writeFileSync(tmpOut, bundle, { mode: 0o600 });
    fs.renameSync(tmpOut, outFile);
    hardenFilePermissions(outFile);

    const meta = {
      backupId,
      kind,
      createdAt: new Date().toISOString(),
      schemaVersion,
      plainSha256,
      bundleSha256,
      plainBytes: plainBuf.length,
      bundleBytes: bundle.length,
      encrypted: true,
    };
    const tmpMeta = `${metaFile}.tmp`;
    fs.writeFileSync(tmpMeta, JSON.stringify(meta, null, 2), { mode: 0o600 });
    fs.renameSync(tmpMeta, metaFile);
    hardenFilePermissions(metaFile);

    let verified = false;
    let verifiedAt = null;
    if (verifyAfter) {
      const v = verifyEncryptedBackup(outFile, cfg);
      if (!v.ok) throw new Error(`Backup verification failed: ${v.error}`);
      verified = true;
      verifiedAt = new Date().toISOString();
    }

    const hasHistory = Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='backup_history'"));
    if (hasHistory) {
      db.run(
        `INSERT INTO backup_history (backup_id, kind, file_path, sha256, size_bytes, encrypted, verified, schema_version, created_by, verified_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        backupId,
        kind,
        outFile,
        bundleSha256,
        bundle.length,
        verified ? 1 : 0,
        schemaVersion,
        createdBy,
        verifiedAt
      );
    }

    const pruned = applyRetentionPolicy(cfg, kind);

    return {
      backupId,
      kind,
      filePath: outFile,
      metaPath: metaFile,
      sha256: bundleSha256,
      plainSha256,
      sizeBytes: bundle.length,
      schemaVersion,
      verified,
      pruned,
    };
  } finally {
    fs.rmSync(tmpDb, { force: true });
    cleanupSqliteSidecars(tmpDb);
  }
}

export function decryptBackupToBuffer(bundlePath, cfg) {
  const resolved = path.resolve(bundlePath);
  if (!fs.existsSync(resolved)) throw new Error(`Backup file not found: ${resolved}`);
  const bundle = fs.readFileSync(resolved);
  if (bundle.length < BACKUP_MAGIC.length + 12 + 16 + 1) {
    throw new Error('Backup file is truncated or invalid');
  }
  if (!bundle.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    throw new Error('Invalid backup magic header');
  }

  const metaPath = `${resolved}.meta.json`;
  let meta = null;
  if (fs.existsSync(metaPath)) {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (meta.bundleSha256 && sha256Hex(bundle) !== meta.bundleSha256) {
      throw new Error('Backup bundle SHA-256 mismatch (file tampered or corrupted)');
    }
  }

  const ivStart = BACKUP_MAGIC.length;
  const tagStart = ivStart + 12;
  const ctStart = tagStart + 16;
  const iv = bundle.subarray(ivStart, tagStart);
  const tag = bundle.subarray(tagStart, ctStart);
  const ciphertext = bundle.subarray(ctStart);

  const compressed = decryptBuffer(ciphertext, iv, tag, backupSubkey(cfg), BACKUP_AAD);
  const plainBuf = zlib.gunzipSync(compressed);
  if (meta?.plainSha256 && sha256Hex(plainBuf) !== meta.plainSha256) {
    throw new Error('Decrypted SQLite SHA-256 mismatch');
  }
  return { plainBuf, meta };
}

export function verifyEncryptedBackup(bundlePath, cfg, db = null) {
  const tmpDir = path.join(cfg.backupsDir, '.tmp');
  const tmpDb = safeTempPath(tmpDir, 'verify');
  try {
    const { plainBuf, meta } = decryptBackupToBuffer(bundlePath, cfg);
    fs.writeFileSync(tmpDb, plainBuf, { mode: 0o600 });
    const snap = new DatabaseSync(tmpDb, { readOnly: true });
    try {
      const check = snap.prepare('PRAGMA integrity_check').get();
      if (!check || check.integrity_check !== 'ok') {
        return { ok: false, error: `SQLite integrity_check failed: ${JSON.stringify(check)}` };
      }
      const tables = new Set(
        snap.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name)
      );
      for (const required of ['users', 'projects', 'tasks']) {
        if (!tables.has(required)) {
          return { ok: false, error: `Missing core table '${required}' in backup` };
        }
      }
      const userCount = snap.prepare('SELECT COUNT(*) AS n FROM users').get().n;
      const projectCount = snap.prepare('SELECT COUNT(*) AS n FROM projects').get().n;
      const taskCount = snap.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
      if (db && meta?.backupId) {
        const hasHistory = Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='backup_history'"));
        if (hasHistory) {
          db.run(
            "UPDATE backup_history SET verified = 1, verified_at = datetime('now') WHERE backup_id = ?",
            meta.backupId
          );
        }
      }
      return {
        ok: true,
        backupId: meta?.backupId || path.basename(bundlePath),
        schemaVersion: meta?.schemaVersion || 'unknown',
        counts: { users: userCount, projects: projectCount, tasks: taskCount },
      };
    } finally {
      snap.close();
    }
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    fs.rmSync(tmpDb, { force: true });
    cleanupSqliteSidecars(tmpDb);
  }
}

export function applyRetentionPolicy(cfg, kind) {
  const maxDays = kind === 'pre_update'
    ? cfg.backupRetentionPreUpdate
    : kind === 'manual'
      ? cfg.backupRetentionManual
      : cfg.backupRetentionDaily;
  const minKeep = 3;
  if (!fs.existsSync(cfg.backupsDir)) return [];

  const prefix = `bk-${kind}-`;
  const files = fs.readdirSync(cfg.backupsDir)
    .filter(f => f.startsWith(prefix) && f.endsWith('.db.gz.enc'))
    .map(f => {
      const full = path.join(cfg.backupsDir, f);
      const st = fs.statSync(full);
      return { name: f, full, mtimeMs: st.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const cutoffMs = Date.now() - maxDays * 86_400_000;
  const deleted = [];
  for (let i = minKeep; i < files.length; i++) {
    if (files[i].mtimeMs < cutoffMs) {
      fs.rmSync(files[i].full, { force: true });
      fs.rmSync(`${files[i].full}.meta.json`, { force: true });
      deleted.push(files[i].name);
    }
  }
  return deleted;
}

export function listBackupFiles(cfg) {
  if (!fs.existsSync(cfg.backupsDir)) return [];
  return fs.readdirSync(cfg.backupsDir)
    .filter(f => f.endsWith('.db.gz.enc'))
    .map(f => {
      const full = path.join(cfg.backupsDir, f);
      const metaPath = `${full}.meta.json`;
      let meta = {};
      if (fs.existsSync(metaPath)) {
        try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { /* ignore */ }
      }
      const st = fs.statSync(full);
      return {
        fileName: f,
        filePath: full,
        backupId: meta.backupId || f.replace(/\.db\.gz\.enc$/, ''),
        kind: meta.kind || 'unknown',
        createdAt: meta.createdAt || st.mtime.toISOString(),
        schemaVersion: meta.schemaVersion || '',
        sizeBytes: st.size,
        sha256: meta.bundleSha256 || '',
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function restoreEncryptedBackup(bundlePath, cfg, {
  confirm = false,
  preserveNewerEmployees = true,
  forceOverwrite = false,
} = {}) {
  if (!confirm) {
    throw new Error('Restore aborted: explicit confirmation (--confirm) is required.');
  }

  const verification = verifyEncryptedBackup(bundlePath, cfg);
  if (!verification.ok) {
    throw new Error(`Restore aborted: backup verification failed (${verification.error})`);
  }

  const { plainBuf, meta } = decryptBackupToBuffer(bundlePath, cfg);
  const tmpDir = path.join(cfg.backupsDir, '.tmp');
  const tmpRestore = safeTempPath(tmpDir, 'restore');
  let preRestoreBackup = null;
  let preservedEmployees = [];

  try {
    fs.writeFileSync(tmpRestore, plainBuf, { mode: 0o600 });

    if (fs.existsSync(cfg.dbPath)) {
      const liveDb = new DatabaseSync(cfg.dbPath);
      try {
        // Check if live DB has employees created after the backup snapshot
        if (preserveNewerEmployees) {
          const snapDb = new DatabaseSync(tmpRestore, { readOnly: true });
          try {
            const snapMaxUser = snapDb.prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM users').get().maxId;
            const newer = liveDb.prepare('SELECT id, name, email, access, created_at FROM users WHERE id > ?').all(snapMaxUser);
            if (newer.length > 0 && !forceOverwrite) {
              throw new Error(
                `Restore blocked to prevent data loss: live database contains ${newer.length} newer employee record(s) (id > ${snapMaxUser}). Export/migrate them or pass --force-overwrite after taking a backup.`
              );
            }
            preservedEmployees = newer;
          } finally {
            snapDb.close();
          }
        }

        // Take safety pre-restore snapshot of current live DB before overwriting
        const safetyHelpers = {
          raw: liveDb,
          get: (sql, ...p) => liveDb.prepare(sql).get(...p),
          run: (sql, ...p) => liveDb.prepare(sql).run(...p),
        };
        preRestoreBackup = createEncryptedBackup(safetyHelpers, cfg, { kind: 'manual', verifyAfter: true });
      } finally {
        liveDb.close();
      }
    }

    ensurePrivateDir(path.dirname(cfg.dbPath));
    cleanupSqliteSidecars(cfg.dbPath);
    const stagedTarget = `${cfg.dbPath}.restoring`;
    fs.copyFileSync(tmpRestore, stagedTarget);
    fs.renameSync(stagedTarget, cfg.dbPath);
    hardenFilePermissions(cfg.dbPath);

    // Verify restored database opens and passes integrity checks
    const restored = new DatabaseSync(cfg.dbPath, { readOnly: true });
    try {
      const ic = restored.prepare('PRAGMA integrity_check').get();
      if (!ic || ic.integrity_check !== 'ok') {
        throw new Error(`Restored DB integrity check failed: ${JSON.stringify(ic)}`);
      }
    } finally {
      restored.close();
    }

    return {
      ok: true,
      restoredFrom: meta?.backupId || path.basename(bundlePath),
      preRestoreBackupId: preRestoreBackup?.backupId || null,
      newerEmployeesCount: preservedEmployees.length,
      counts: verification.counts,
    };
  } finally {
    fs.rmSync(tmpRestore, { force: true });
  }
}
