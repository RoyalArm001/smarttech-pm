import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir, hardenFilePermissions } from './config.mjs';
import { sha256Hex } from './crypto.mjs';

const VALID_TABLES = new Set(['users', 'projects', 'tasks', 'comments', 'work_logs', 'sessions', 'documents', 'files', 'folders']);

export function utcNowSql() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

export function utcShiftSql(deltaMs) {
  return new Date(Date.now() + Number(deltaMs || 0)).toISOString().slice(0, 19).replace('T', ' ');
}

export function utcTodayStartSql() {
  return `${new Date().toISOString().slice(0, 10)} 00:00:00`;
}

export function openDatabase(dbPath) {
  ensurePrivateDir(path.dirname(dbPath));
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous = FULL;
    PRAGMA secure_delete = ON;
    PRAGMA trusted_schema = OFF;
  `);
  hardenFilePermissions(dbPath);
  return createDbHelpers(db, dbPath);
}

export function createDbHelpers(db, dbPath) {
  const stmtCache = new Map();
  const st = sql => {
    let s = stmtCache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      stmtCache.set(sql, s);
    }
    return s;
  };
  const clean = params => params.map(v => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));
  const all = (sql, ...params) => st(sql).all(...clean(params));
  const get = (sql, ...params) => st(sql).get(...clean(params));
  const run = (sql, ...params) => st(sql).run(...clean(params));

  let txDepth = 0;
  function tx(fn) {
    if (txDepth === 0) {
      db.exec('BEGIN IMMEDIATE');
      txDepth = 1;
      try {
        const result = fn();
        db.exec('COMMIT');
        txDepth = 0;
        return result;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
        txDepth = 0;
        throw err;
      }
    }
    const sp = `st_sp_${txDepth++}`;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      txDepth--;
      return result;
    } catch (err) {
      try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}`); } catch { /* ignore */ }
      txDepth--;
      throw err;
    }
  }

  function recordExists(table, id) {
    if (!VALID_TABLES.has(table)) throw new Error(`Disallowed table lookup: ${table}`);
    if (!Number.isInteger(id) || id <= 0) return false;
    return Boolean(get(`SELECT id FROM ${table} WHERE id = ?`, id));
  }

  function clearStmtCache() {
    stmtCache.clear();
  }

  function appendAuditLog({
    actorUserId = null,
    actorRole = null,
    action,
    targetType = null,
    targetId = null,
    status = 'success',
    ipAddress = '',
    userAgent = '',
    details = null,
  }) {
    try {
      const hasTable = get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='audit_logs'");
      if (!hasTable) return;
      const last = get('SELECT entry_hash FROM audit_logs ORDER BY id DESC LIMIT 1');
      const prevHash = last?.entry_hash || 'GENESIS';
      const ts = new Date().toISOString();
      const detailsJson = details ? JSON.stringify(details) : null;
      const payload = JSON.stringify([
        prevHash,
        ts,
        actorUserId,
        actorRole,
        action,
        targetType,
        targetId == null ? null : String(targetId),
        status,
        ipAddress || '',
        detailsJson,
      ]);
      const entryHash = sha256Hex(payload);
      run(
        `INSERT INTO audit_logs (ts, actor_user_id, actor_role, action, target_type, target_id, status, ip_address, user_agent, details_json, prev_hash, entry_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ts,
        actorUserId,
        actorRole,
        action,
        targetType,
        targetId == null ? null : String(targetId),
        status,
        String(ipAddress || '').slice(0, 100),
        String(userAgent || '').slice(0, 250),
        detailsJson,
        prevHash,
        entryHash
      );
    } catch (err) {
      // Avoid masking auth/API outcome if audit write hits contention, but log to stderr
      console.error('[AUDIT_LOG_ERROR]', err.message);
    }
  }

  function close() {
    stmtCache.clear();
    if (fs.existsSync(dbPath)) hardenFilePermissions(dbPath);
    db.close();
  }

  return {
    engine: 'sqlite',
    raw: db,
    dbPath,
    all,
    get,
    run,
    tx,
    recordExists,
    clearStmtCache,
    appendAuditLog,
    close,
  };
}
