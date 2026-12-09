import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';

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
  constructor(config, { auditDb = null } = {}) {
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.signal = new SharedArrayBuffer(4);
    this.flag = new Int32Array(this.signal);
    this.closed = false;
    this.txDepth = 0;
    this.auditDb = auditDb;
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
    });
    this.worker.on('error', () => { /* synchronous RPC tracks worker state */ });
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

  query(sql, params = [], operation = 'query', timeoutMs = 15000) {
    if (this.closed) {
      throw Object.assign(new Error('MySQL connection is closed'), { code: 'MYSQL_UNAVAILABLE' });
    }
    const finalSql = params.length ? bindMysqlParams(sql, params) : sql;
    Atomics.store(this.flag, 0, 0);
    this.port.postMessage({ operation, sql: finalSql, timeoutMs });
    if (Atomics.wait(this.flag, 0, 0, timeoutMs + 2000) === 'timed-out') {
      this.close();
      throw Object.assign(new Error('MySQL operation timed out'), { code: 'MYSQL_UNAVAILABLE' });
    }
    const result = receiveMessageOnPort(this.port)?.message;
    if (!result) {
      throw Object.assign(new Error('MySQL worker returned no result'), { code: 'MYSQL_UNAVAILABLE' });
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
      const exists = this.query("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'work_schema_migrations'");
      if (!exists.length) return [{ user_version: 0 }];
      const r = this.query('SELECT COALESCE(MAX(CAST(version AS UNSIGNED)), 0) AS v FROM work_schema_migrations');
      return [{ user_version: Number(r[0]?.v || 0) }];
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
  const validTables = new Set(['users', 'projects', 'tasks', 'comments', 'work_logs', 'sessions', 'documents', 'files', 'folders']);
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
        try { mysqlDb.query('ROLLBACK', [], 'tx_end'); } catch { /* ignore */ }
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
    appendAuditLog: details => controlDb?.appendAuditLog?.(details),
    close: () => mysqlDb.close(),
  };
}
