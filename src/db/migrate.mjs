import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir } from '../core/config.mjs';
import { sha256Hex } from '../auth/crypto.mjs';
import { createEncryptedBackup } from './backup.mjs';

function acquireLock(lockPath, ttlMs = 10 * 60_000) {
  ensurePrivateDir(path.dirname(lockPath));
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    fs.closeSync(fd);
    return () => {
      try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
    };
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    try {
      const stat = fs.statSync(lockPath);
      if (Date.now() - stat.mtimeMs > ttlMs) {
        const owner = JSON.parse(fs.readFileSync(lockPath,'utf8'));
        if (!Number.isSafeInteger(owner.pid) || owner.pid < 1) throw new Error('Unknown migration lock owner');
        try { process.kill(owner.pid,0); throw new Error('Live migration'); }
        catch (probe) { if (probe.code !== 'ESRCH') throw probe; }
        fs.rmSync(lockPath, { force: true });
        return acquireLock(lockPath, ttlMs);
      }
    } catch { /* ignore */ }
    throw new Error(`Migration lock active (${lockPath}). Another migration or update is in progress.`);
  }
}

export function getMigrationFiles(migrationsDir) {
  if (!fs.existsSync(migrationsDir)) return [];
  return fs.readdirSync(migrationsDir)
    .filter(f => /^\d+_[a-zA-Z0-9_]+\.sql$/.test(f))
    .sort()
    .map(file => {
      const fullPath = path.join(migrationsDir, file);
      const sql = fs.readFileSync(fullPath, 'utf8');
      const version = file.split('_')[0];
      return { version, name: file, fullPath, sql, checksum: sha256Hex(sql) };
    });
}

export function runMigrations(db, cfg, { skipBackup = false } = {}) {
  const lockPath = path.join(path.dirname(db.dbPath), 'migration.lock');
  // SQLite releases this OS lock on process exit. Keep the sentinel for older release processes.
  const guard = new DatabaseSync(path.join(path.dirname(db.dbPath),'migration-guard.db'));
  let releaseLock;
  try {
    guard.exec('PRAGMA busy_timeout=30000; BEGIN IMMEDIATE');
    releaseLock = acquireLock(lockPath);
    db.raw.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    const files = getMigrationFiles(cfg.migrationsDir);
    const applied = new Map(db.all('SELECT version, name, checksum FROM schema_migrations ORDER BY version').map(r => [r.version, r]));

    for (const mf of files) {
      const prev = applied.get(mf.version);
      if (prev && prev.checksum !== mf.checksum) {
        throw new Error(`Migration checksum mismatch for ${mf.name}: historical migration files must not be edited after apply.`);
      }
    }

    const pending = files.filter(mf => !applied.has(mf.version));
    if (!pending.length) {
      return { appliedCount: 0, currentVersion: files[files.length - 1]?.version || '000' };
    }

    // Take mandatory pre-migration backup when upgrading an existing non-empty database
    const hasExistingTables = Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'"));
    const userCount = hasExistingTables ? db.get('SELECT COUNT(*) AS n FROM users').n : 0;
    if (!skipBackup && userCount > 0) {
      const bk = createEncryptedBackup(db, cfg, { kind: 'pre_migrate', verifyAfter: true });
      if (!bk.verified) {
        throw new Error('Pre-migration backup verification failed; aborting migration.');
      }
    }

    for (const mf of pending) {
      const disablesFk = mf.sql.includes('foreign_keys=OFF');
      if (disablesFk) {
        db.raw.exec('PRAGMA foreign_keys = OFF;');
      }
      try {
        db.raw.exec('BEGIN IMMEDIATE');
        db.raw.exec(mf.sql);
        db.run('INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)', mf.version, mf.name, mf.checksum);
        if (db.get('PRAGMA foreign_key_check')) throw new Error('Foreign key integrity check failed');
        db.raw.exec('PRAGMA user_version = ' + Number(mf.version));
        db.raw.exec('COMMIT');
        db.clearStmtCache();
      } catch (err) {
        try { db.raw.exec('ROLLBACK'); } catch { /* ignore */ }
        throw new Error(`Migration ${mf.name} failed: ${err.message}`);
      } finally {
        if (disablesFk) {
          db.raw.exec('PRAGMA foreign_keys = ON;');
        }
      }

    }

    return { appliedCount: pending.length, currentVersion: pending[pending.length - 1].version };
  } finally {
    releaseLock?.();
    guard.close();
  }
}
