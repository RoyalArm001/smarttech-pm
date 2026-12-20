import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { insertHashedAuditLog } from '../auth/audit-integrity.mjs';
import { decryptField, deriveSubkey, encryptField, sha256Hex } from '../auth/crypto.mjs';
import { HttpError } from '../core/validation.mjs';

export const MYSQL_UNAVAILABLE_CODES = new Set([
  'MYSQL_UNAVAILABLE',
  'DATABASE_UNAVAILABLE',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'PROTOCOL_CONNECTION_LOST',
]);

export function savedMysqlPasswordFor(target, saved) {
  if (!saved?.password) return '';
  const normHost = h => String(h || 'localhost').trim().toLowerCase();
  const sameAccount = normHost(target?.host) === normHost(saved.host)
    && Number(target?.port || 3306) === Number(saved.port || 3306)
    && String(target?.user || '').trim() === String(saved.user || '').trim();
  return sameAccount ? String(saved.password) : '';
}

function mysqlCredSubkey(cfg) {
  return deriveSubkey(cfg.dataKey, 'mysql-cred-v1');
}

export function encryptMysqlPassword(cfg, plainPassword) {
  const pw = String(plainPassword ?? '');
  if (!pw) return '';
  return encryptField(pw, mysqlCredSubkey(cfg), 'mysql:cred:1');
}

export function decryptMysqlPassword(cfg, encValue) {
  const raw = String(encValue || '');
  if (!raw || !raw.startsWith('enc:v1:')) return '';
  return decryptField(raw, mysqlCredSubkey(cfg), 'mysql:cred:1');
}

export function translateMysqlError(err, actionLabel = 'MySQL/MariaDB') {
  if (err instanceof HttpError) return err;
  const code = String(err?.code || '');
  if (MYSQL_UNAVAILABLE_CODES.has(code)) {
    return new HttpError(
      503,
      `${actionLabel}: сервер MySQL/MariaDB временно недоступен (${err?.message || code}).`,
      'DATABASE_UNAVAILABLE'
    );
  }
  return new HttpError(400, `${actionLabel}: ${err?.message || 'ошибка операции MySQL/MariaDB'}`, code || undefined);
}

export function mysqlIdentifier(value) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(value)) {
    throw new Error('Invalid database identifier');
  }
  return '`' + value + '`';
}

export function escapeMysqlValue(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw new Error('Non-finite number parameter');
    return String(val);
  }
  if (typeof val === 'bigint') return val.toString();
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return "X'" + Buffer.from(val).toString('hex') + "'";
  }
  if (typeof val === 'string') {
    let out = "'";
    for (let i = 0; i < val.length; i++) {
      const ch = val[i];
      if (ch === '\0') out += '\\0';
      else if (ch === '\b') out += '\\b';
      else if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else if (ch === '\x1a') out += '\\Z';
      else if (ch === '\\') out += '\\\\';
      else if (ch === "'") out += "\\'";
      else if (ch === '"') out += '\\"';
      else out += ch;
    }
    return out + "'";
  }
  throw new Error('Unsupported database parameter type');
}

export function bindMysqlParams(sql, params = []) {
  if (!params.length) {
    // Still verify there are no unbound '?' outside quotes
    let pCount = 0;
    scanSql(sql, () => { pCount++; return '?'; });
    if (pCount > 0) throw new Error(`Expected ${pCount} SQL parameters, received 0`);
    return sql;
  }
  let idx = 0;
  const bound = scanSql(sql, () => {
    if (idx >= params.length) throw new Error('Too few SQL parameters supplied');
    return escapeMysqlValue(params[idx++]);
  });
  if (idx !== params.length) throw new Error(`Too many SQL parameters (${params.length} vs ${idx})`);
  return bound;
}

function scanSql(sql, onPlaceholder) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      out += ch;
      i++;
      while (i < sql.length) {
        const c = sql[i];
        out += c;
        i++;
        if (c === '\\' && q !== '`' && i < sql.length) {
          out += sql[i++];
        } else if (c === q) {
          if (i < sql.length && sql[i] === q) {
            out += sql[i++];
          } else {
            break;
          }
        }
      }
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') out += sql[i++];
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      out += '/*';
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) out += sql[i++];
      if (i < sql.length) { out += '*/'; i += 2; }
      continue;
    }
    if (ch === '?') {
      out += onPlaceholder();
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function mysqlSql(source) {
  let sql = String(source || '').trim().replace(/;$/, '');
  sql = sql.replace(/^INSERT OR IGNORE INTO/i, 'INSERT IGNORE INTO');
  sql = sql.replace(/^INSERT OR REPLACE INTO/i, 'REPLACE INTO');
  sql = sql
    .replace(/ON CONFLICT\s*\([^)]+\)\s*DO UPDATE SET/gi, 'ON DUPLICATE KEY UPDATE')
    .replace(/\bexcluded\.(\w+)/g, 'VALUES($1)')
    .replace(/datetime\('now'\)/gi, "DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')")
    .replace(/datetime\('now',\s*'(-?\d+)\s+(hour|day|minute)s?'\)/gi, (_, n, unit) => `DATE_FORMAT(DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${n} ${unit.toUpperCase()}), '%Y-%m-%d %H:%i:%s')`)
    .replace(/\bMAX\s*\(\s*0\s*,\s*ref_count\s*-\s*1\s*\)/gi, 'GREATEST(0, ref_count - 1)')
    .replace(/\bBEGIN IMMEDIATE\b/gi, 'START TRANSACTION');
  return sql;
}

export class MysqlDatabase {
  constructor(config, { auditDb = null, queryTimeoutMs = null } = {}) {
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.signal = new SharedArrayBuffer(4);
    this.flag = new Int32Array(this.signal);
    this.closed = false;
    this.txDepth = 0;
    this.auditDb = auditDb;
    this.defaultTimeoutMs = Math.max(4000, Number(queryTimeoutMs ?? config.queryTimeoutMs ?? 15000));
    this.config = {
      host: String(config.host || '127.0.0.1').trim(),
      port: Number(config.port) || 3306,
      database: String(config.database || '').trim(),
      user: String(config.user || '').trim(),
      password: String(config.password || ''),
      caFile: config.caFile || '',
      connectTimeoutMs: config.connectTimeoutMs || 6000,
    };
    this.worker = new Worker(new URL('./mysql-worker.mjs', import.meta.url), {
      workerData: { port: port2, signal: this.signal, config: this.config },
      transferList: [port2],
      execArgv: [],
    });
    this.workerError = null;
    this.worker.on('error', err => {
      this.workerError = err;
      Atomics.store(this.flag, 0, 1);
      Atomics.notify(this.flag, 0);
    });
    this.worker.on('exit', code => {
      if (!this.closed && !this.workerError) {
        this.workerError = new Error(`MySQL worker exited unexpectedly (${code})`);
      }
      Atomics.store(this.flag, 0, 1);
      Atomics.notify(this.flag, 0);
    });
    this.worker.unref();
    this.port.unref();

    const verRows = this.query('SELECT VERSION() AS version');
    this.serverVersion = String(verRows[0]?.version || '');
    const isMaria = /mariadb/i.test(this.serverVersion);
    const verMatch = /^(\d+)\.(\d+)\.(\d+)/.exec(this.serverVersion);
    if (verMatch) {
      const major = Number(verMatch[1]);
      const minor = Number(verMatch[2]);
      if (!isMaria && (major < 8 || (major === 8 && minor < 0))) {
        this.close();
        throw Object.assign(new Error('MySQL 8.0+ or MariaDB 10.2+ is required'), { code: 'MYSQL_UNSUPPORTED_VERSION' });
      }
      if (isMaria && (major < 10 || (major === 10 && minor < 2))) {
        this.close();
        throw Object.assign(new Error('MariaDB 10.2+ is required'), { code: 'MYSQL_UNSUPPORTED_VERSION' });
      }
    }
  }

  query(sql, params = [], operation = 'query', timeoutMs = this.defaultTimeoutMs) {
    if (this.closed) {
      throw Object.assign(new Error('MySQL connection is closed'), { code: 'MYSQL_UNAVAILABLE' });
    }
    const finalSql = params.length ? bindMysqlParams(sql, params) : sql;
    Atomics.store(this.flag, 0, 0);
    this.port.postMessage({ operation, sql: finalSql, timeoutMs });
    const deadline = Date.now() + timeoutMs + 2000;
    while (Atomics.load(this.flag, 0) === 0 && !this.workerError) {
      const rem = deadline - Date.now();
      if (rem <= 0 || Atomics.wait(this.flag, 0, 0, rem) === 'timed-out') {
        if (Atomics.load(this.flag, 0) !== 0 || this.workerError) break;
        this.close();
        throw Object.assign(new Error('MySQL operation timed out'), { code: 'MYSQL_UNAVAILABLE' });
      }
    }
    if (this.workerError) {
      const msg = this.workerError.message || 'MySQL worker failed';
      this.close();
      throw Object.assign(new Error(msg), { code: 'MYSQL_UNAVAILABLE' });
    }
    let result = receiveMessageOnPort(this.port)?.message;
    if (!result && !this.workerError) {
      const pause = new Int32Array(new SharedArrayBuffer(4));
      for (let spin = 0; spin < 20 && !result && !this.workerError; spin++) {
        Atomics.wait(pause, 0, 0, 5);
        result = receiveMessageOnPort(this.port)?.message;
      }
    }
    if (!result) {
      throw Object.assign(new Error(this.workerError?.message || 'MySQL worker returned no result'), { code: 'MYSQL_UNAVAILABLE' });
    }
    if (result.error) {
      const err = new Error(result.error.message || `MySQL ${result.error.code}`);
      err.code = result.error.code;
      err.errno = result.error.errno;
      err.sqlState = result.error.sqlState;
      throw err;
    }
    const rows = result.value || [];
    if (result.meta) {
      rows.affectedRows = result.meta.affectedRows;
      rows.insertId = result.meta.insertId;
    }
    return rows;
  }

  execute(sql, params = []) {
    const text = String(sql || '').trim().replace(/;$/, '');
    if (/^PRAGMA (quick_check|integrity_check)$/i.test(text)) {
      const key = text.split(/\s+/)[1];
      const tables = this.query("SELECT TABLE_NAME AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'");
      for (const { name } of tables) {
        const chk = this.query('CHECK TABLE ' + mysqlIdentifier(name));
        if (!chk.some(r => String(r.Msg_type).toLowerCase() === 'status' && String(r.Msg_text).toUpperCase() === 'OK')) {
          return [{ [key]: 'failed' }];
        }
      }
      return [{ [key]: 'ok' }];
    }
    if (/^PRAGMA foreign_key_check$/i.test(text)) {
      return this.foreignKeyErrors();
    }
    if (/^PRAGMA user_version$/i.test(text)) {
      const hasMain = this.query("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'schema_migrations'");
      const hasWork = this.query("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'work_schema_migrations'");
      let maxV = 0;
      if (hasMain.length) {
        const r = this.query('SELECT COALESCE(MAX(CAST(version AS UNSIGNED)), 0) AS v FROM schema_migrations');
        maxV = Math.max(maxV, Number(r[0]?.v || 0));
      }
      if (hasWork.length) {
        const r = this.query('SELECT COALESCE(MAX(CAST(version AS UNSIGNED)), 0) AS v FROM work_schema_migrations');
        maxV = Math.max(maxV, Number(r[0]?.v || 0));
      }
      return [{ user_version: maxV }];
    }
    const master = /^(SELECT (?:1|name)) FROM sqlite_master WHERE type='table'(?: AND name=(\?|'[a-zA-Z0-9_]+'))?$/i.exec(text);
    if (master) {
      const base = master[1].replace(/name$/, 'TABLE_NAME AS name') + " FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'";
      return master[2] ? this.query(base + ' AND table_name = ' + master[2], params) : this.query(base, params);
    }
    const translated = mysqlSql(text);
    return this.query(translated, params);
  }

  foreignKeyErrors() {
    const keys = this.query(
      'SELECT TABLE_NAME AS t, COLUMN_NAME AS c, REFERENCED_TABLE_NAME AS rt, REFERENCED_COLUMN_NAME AS rc '
      + 'FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL'
    );
    const errors = [];
    for (const k of keys) {
      const bad = this.query(
        `SELECT 1 FROM ${mysqlIdentifier(k.t)} c LEFT JOIN ${mysqlIdentifier(k.rt)} p ON c.${mysqlIdentifier(k.c)} = p.${mysqlIdentifier(k.rc)} `
        + `WHERE c.${mysqlIdentifier(k.c)} IS NOT NULL AND p.${mysqlIdentifier(k.rc)} IS NULL LIMIT 1`
      );
      if (bad.length) errors.push({ table: k.t });
    }
    return errors;
  }

  prepare(sql) {
    const cleanParams = args => args.map(v => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));
    return {
      all: (...p) => this.execute(sql, cleanParams(p)),
      get: (...p) => this.execute(sql, cleanParams(p))[0],
      iterate: (...p) => this.execute(sql, cleanParams(p))[Symbol.iterator](),
      run: (...p) => {
        const res = this.execute(sql, cleanParams(p));
        return { changes: Number(res.affectedRows || 0), lastInsertRowid: Number(res.insertId || 0) };
      },
    };
  }

  exec(sql) {
    return this.execute(sql);
  }

  ping() {
    this.query('SELECT 1 AS ok', [], 'query', 4000);
    return true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      Atomics.store(this.flag, 0, 0);
      this.port.postMessage({ operation: 'close', sql: '', timeoutMs: 2000 });
      Atomics.wait(this.flag, 0, 0, 1500);
    } catch { /* ignore */ }
    try { this.port.close(); } catch { /* ignore */ }
    try { this.worker.terminate(); } catch { /* ignore */ }
  }
}

export function wrapMysqlHelpers(mysqlDb, controlDb = null) {
  const validTables = new Set([
    'users', 'projects', 'tasks', 'comments', 'work_logs', 'sessions', 'documents', 'files', 'folders',
    'employee_profiles', 'task_checklist_items', 'user_integrations', 'backup_history', 'system_updates', 'notifications',
  ]);
  const all = (sql, ...params) => mysqlDb.prepare(sql).all(...params);
  const get = (sql, ...params) => mysqlDb.prepare(sql).get(...params);
  const run = (sql, ...params) => mysqlDb.prepare(sql).run(...params);

  function tx(fn) {
    if (mysqlDb.txDepth === 0) {
      mysqlDb.query('START TRANSACTION', [], 'tx_begin');
      mysqlDb.txDepth = 1;
      try {
        const res = fn();
        mysqlDb.query('COMMIT', [], 'tx_end');
        mysqlDb.txDepth = 0;
        return res;
      } catch (err) {
        if (err?.code !== 'MYSQL_TX_COMMIT_UNCERTAIN') {
          try { mysqlDb.query('ROLLBACK', [], 'tx_end'); } catch { /* ignore */ }
        }
        mysqlDb.txDepth = 0;
        throw err;
      }
    }
    const sp = `st_sp_${mysqlDb.txDepth++}`;
    mysqlDb.query(`SAVEPOINT ${sp}`);
    try {
      const res = fn();
      mysqlDb.query(`RELEASE SAVEPOINT ${sp}`);
      mysqlDb.txDepth--;
      return res;
    } catch (err) {
      try { mysqlDb.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch { /* ignore */ }
      mysqlDb.txDepth--;
      throw err;
    }
  }

  function recordExists(table, id) {
    if (!validTables.has(table)) throw new Error(`Disallowed table lookup: ${table}`);
    if (!Number.isInteger(id) || id <= 0) return false;
    return Boolean(get(`SELECT id FROM ${mysqlIdentifier(table)} WHERE id = ?`, id));
  }

  const auditHealth = { failedCount: 0, lastErrorAt: null, lastErrorMessage: '', lastAction: '' };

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
    throwOnError = false,
  }) {
    if (controlDb?.appendAuditLog) return controlDb.appendAuditLog({
      actorUserId, actorRole, action, targetType, targetId, status, ipAddress, userAgent, details, throwOnError,
    });
    try {
      return tx(() => {
        const hasTable = get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'audit_logs'");
        if (!hasTable) return null;
        return insertHashedAuditLog(
          { engine: 'mysql', get, run },
          { actorUserId, actorRole, action, targetType, targetId, status, ipAddress, userAgent, details },
          { lockForUpdate: true, ipMax: 128, uaMax: 512 }
        );
      });
    } catch (err) {
      if (MYSQL_UNAVAILABLE_CODES.has(err?.code)) throw err;
      auditHealth.failedCount++;
      auditHealth.lastErrorAt = new Date().toISOString();
      auditHealth.lastErrorMessage = String(err?.message || 'Audit write failed').slice(0, 200);
      auditHealth.lastAction = String(action || '');
      console.error('[AUDIT_LOG_ERROR]', err.message);
      if (throwOnError) throw err;
      return null;
    }
  }

  return {
    engine: 'mysql',
    raw: mysqlDb,
    dbPath: controlDb?.dbPath || '',
    all,
    get,
    run,
    tx,
    recordExists,
    ping: () => mysqlDb.ping(),
    clearStmtCache: () => {},
    appendAuditLog,
    getAuditHealth: () => (controlDb?.getAuditHealth ? controlDb.getAuditHealth() : { ...auditHealth }),
    close: () => mysqlDb.close(),
  };
}

/**
 * Resiliency manager for a MySQL-exclusive live application database.
 * Never falls back to SQLite when MySQL is unavailable; reconnects automatically once reachable,
 * or throws HTTP 503 DATABASE_UNAVAILABLE while disconnected.
 */
export function createLiveMysqlDb(cfg, { ensureSchemaFn = null } = {}) {
  let active = null;
  let schemaReady = false;
  let lastError = null;
  let serverVersion = '';

  function resetHandle() {
    schemaReady = false;
    if (active) {
      try { active.close(); } catch { /* ignore */ }
      active = null;
    }
  }

  function getMysqlCfg() {
    const mc = cfg.mysqlConfig || {};
    if (!mc.host || !mc.database || !mc.user) {
      throw new HttpError(503, 'Подключение к MySQL/MariaDB не настроено в shared/.env', 'DATABASE_UNAVAILABLE');
    }
    return {
      host: mc.host,
      port: Number(mc.port) || 3306,
      database: mc.database,
      user: mc.user,
      password: mc.password || '',
      caFile: mc.caFile || '',
    };
  }

  function connect({ initializeSchema = true } = {}) {
    if (active && !active.raw.closed) {
      if (initializeSchema && !schemaReady && ensureSchemaFn) {
        ensureSchemaFn(active);
        schemaReady = true;
      }
      return active;
    }
    const connCfg = getMysqlCfg();
    const raw = new MysqlDatabase(connCfg);
    const wrapped = wrapMysqlHelpers(raw);
    serverVersion = raw.serverVersion || '';
    if (initializeSchema && ensureSchemaFn) {
      try {
        ensureSchemaFn(wrapped);
        schemaReady = true;
      } catch (err) {
        wrapped.close();
        throw err;
      }
    }
    active = wrapped;
    lastError = null;
    return active;
  }

  function execCall(fn) {
    try {
      const db = connect({ initializeSchema: true });
      return fn(db);
    } catch (err) {
      const code = String(err?.code || '');
      if (MYSQL_UNAVAILABLE_CODES.has(code) || code === 'DATABASE_UNAVAILABLE') {
        lastError = String(err?.message || 'MySQL/MariaDB unavailable');
        resetHandle();
        if (err instanceof HttpError) throw err;
        throw new HttpError(503, 'База данных MySQL/MariaDB недоступна. Приложение не использует резервную SQLite БД.', 'DATABASE_UNAVAILABLE');
      }
      throw err;
    }
  }

  return {
    engine: 'mysql',
    get serverVersion() { return serverVersion; },
    get lastError() { return lastError; },
    get raw() { return connect({ initializeSchema: false }).raw; },
    isConnected() {
      try {
        const db = connect({ initializeSchema: false });
        db.ping();
        return true;
      } catch (err) {
        if (MYSQL_UNAVAILABLE_CODES.has(err?.code) || err?.code === 'DATABASE_UNAVAILABLE') {
          lastError = String(err?.message || 'MySQL/MariaDB unavailable');
          resetHandle();
          return false;
        }
        lastError = String(err?.message || 'MySQL error');
        return false;
      }
    },
    connect,
    resetHandle,
    all: (sql, ...params) => execCall(d => d.all(sql, ...params)),
    get: (sql, ...params) => execCall(d => d.get(sql, ...params)),
    run: (sql, ...params) => execCall(d => d.run(sql, ...params)),
    tx: fn => execCall(d => d.tx(fn)),
    recordExists: (table, id) => execCall(d => d.recordExists(table, id)),
    ping: () => execCall(d => d.ping()),
    clearStmtCache: () => {},
    appendAuditLog: details => execCall(d => d.appendAuditLog(details)),
    getAuditHealth: () => (active?.getAuditHealth ? active.getAuditHealth() : { failedCount: 0, lastErrorAt: null, lastErrorMessage: '', lastAction: '' }),
    close() {
      resetHandle();
    },
  };
}
