import { decryptField, deriveSubkey, encryptField } from './crypto.mjs';
import { utcNowSql } from './db.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from './mysql-db.mjs';
import { initializeMysqlWorkspace, migrateSqliteToMysql, MYSQL_WORKSPACE_SCHEMA_VERSION, normalizeMysqlDatetime, upgradeMysqlWorkspace } from './mysql-schema.mjs';
import { HttpError } from './validation.mjs';

const MYSQL_UNAVAILABLE_CODES = new Set([
  'MYSQL_UNAVAILABLE', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ENOTFOUND', 'PROTOCOL_CONNECTION_LOST',
]);

/**
 * The stored (encrypted) MySQL password may only be reused for the same server account. Sending it to a different
 * host, port or user would let anyone who can change these fields capture it (a rogue server can request
 * caching_sha2 full authentication and receive the plaintext). Returns '' when the target differs.
 */
export function savedMysqlPasswordFor(target, saved) {
  if (!saved?.password) return '';
  const host = h => String(h || 'localhost').trim().toLowerCase();
  const sameAccount = host(target?.host) === host(saved.host)
    && Number(target?.port || 3306) === Number(saved.port || 3306)
    && String(target?.user || '').trim() === String(saved.user || '').trim();
  return sameAccount ? String(saved.password) : '';
}

function withPassword(target, password, saved) {
  return { ...target, password: password !== undefined && password !== '' ? String(password) : savedMysqlPasswordFor(target, saved) };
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
  if (!raw) return '';
  if (!raw.startsWith('enc:v1:')) return '';
  return decryptField(raw, mysqlCredSubkey(cfg), 'mysql:cred:1');
}

export class DualDatabaseManager {
  constructor(controlDb, cfg) {
    this.controlDb = controlDb;
    this.cfg = cfg;
    this.mysqlDb = null;
    this.lastError = null;
    this.workspaceSchemaError = null;
    this.workspaceSchemaChecked = false;
    this.lastServerVersion = '';
    this._hasSettingsTable = null;
    this._settingsCache = null;
    this.workDb = this.#createWorkDbProxy();
  }

  hasSettingsTable() {
    if (this._hasSettingsTable === true) return true;
    const exists = Boolean(this.controlDb.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='system_settings'"));
    if (exists) this._hasSettingsTable = true;
    return exists;
  }

  invalidateCache() {
    this._settingsCache = null;
  }

  getSettings() {
    if (this._settingsCache) return this._settingsCache;
    if (!this.hasSettingsTable()) {
      return {
        dbMode: this.cfg.dbType === 'mysql' ? 'dual_mysql' : 'sqlite_only',
        mysqlHost: this.cfg.mysqlConfig?.host || 'localhost',
        mysqlPort: this.cfg.mysqlConfig?.port || 3306,
        mysqlDatabase: this.cfg.mysqlConfig?.database || '',
        mysqlUser: this.cfg.mysqlConfig?.user || '',
        hasEncryptedPassword: false,
        mysqlSslCa: this.cfg.mysqlConfig?.caFile || '',
        mysqlServerVersion: '',
        mysqlInitializedAt: null,
        mysqlSchemaVersion: '',
        lastMigratedAt: null,
        lastMigrationSummary: null,
        setupCompletedAt: null,
        setupLocked: false,
      };
    }
    const row = this.controlDb.get('SELECT * FROM system_settings WHERE id = 1') || {};
    let parsedSummary = null;
    if (row.last_migration_summary) {
      try { parsedSummary = JSON.parse(row.last_migration_summary); } catch { /* ignore */ }
    }
    this._settingsCache = {
      dbMode: row.db_mode || 'sqlite_only',
      mysqlHost: row.mysql_host || this.cfg.mysqlConfig?.host || 'localhost',
      mysqlPort: Number(row.mysql_port) || this.cfg.mysqlConfig?.port || 3306,
      mysqlDatabase: row.mysql_database || this.cfg.mysqlConfig?.database || '',
      mysqlUser: row.mysql_user || this.cfg.mysqlConfig?.user || '',
      hasEncryptedPassword: Boolean(row.mysql_password_enc),
      mysqlSslCa: row.mysql_ssl_ca || this.cfg.mysqlConfig?.caFile || '',
      mysqlServerVersion: row.mysql_server_version || this.lastServerVersion || '',
      mysqlInitializedAt: row.mysql_initialized_at || null,
      mysqlSchemaVersion: row.mysql_schema_version || '',
      lastMigratedAt: row.last_migrated_at || null,
      lastMigrationSummary: parsedSummary,
      setupCompletedAt: row.setup_completed_at || null,
      setupLocked: Boolean(row.setup_locked),
    };
    return this._settingsCache;
  }

  isDualMysqlEnabled() {
    return this.getSettings().dbMode === 'dual_mysql';
  }

  getMysqlConnectionConfig() {
    const s = this.getSettings();
    let password = '';
    if (this.hasSettingsTable()) {
      const row = this.controlDb.get('SELECT mysql_password_enc FROM system_settings WHERE id = 1');
      if (row?.mysql_password_enc) {
        try {
          password = decryptMysqlPassword(this.cfg, row.mysql_password_enc);
        } catch {
          throw new HttpError(503, 'Не удалось расшифровать пароль MySQL/MariaDB. Проверьте DATA_ENCRYPTION_KEY в разделе Система и БД.', 'WORKSPACE_DB_UNAVAILABLE');
        }
      }
    }
    if (!password && this.cfg.mysqlConfig?.password) {
      password = this.cfg.mysqlConfig.password;
    }
    return {
      host: s.mysqlHost || 'localhost',
      port: Number(s.mysqlPort) || 3306,
      database: s.mysqlDatabase,
      user: s.mysqlUser,
      password,
      caFile: s.mysqlSslCa || '',
    };
  }

  saveMysqlSettings({
    dbMode,
    host,
    port,
    database,
    user,
    password,
    caFile = '',
    serverVersion = '',
    setupCompleted = false,
  }) {
    if (!this.hasSettingsTable()) return;
    const prev = this.controlDb.get('SELECT * FROM system_settings WHERE id = 1') || {};
    let passwordEnc = prev.mysql_password_enc || '';
    if (password !== undefined && password !== null && String(password) !== '') {
      passwordEnc = encryptMysqlPassword(this.cfg, String(password));
    }
    const nowSql = utcNowSql();
    this.controlDb.run(
      `INSERT INTO system_settings (
         id, db_mode, mysql_host, mysql_port, mysql_database, mysql_user,
         mysql_password_enc, mysql_ssl_ca, mysql_server_version,
         setup_completed_at, setup_locked, updated_at
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         db_mode = excluded.db_mode,
         mysql_host = excluded.mysql_host,
         mysql_port = excluded.mysql_port,
         mysql_database = excluded.mysql_database,
         mysql_user = excluded.mysql_user,
         mysql_password_enc = excluded.mysql_password_enc,
         mysql_ssl_ca = excluded.mysql_ssl_ca,
         mysql_server_version = COALESCE(NULLIF(excluded.mysql_server_version, ''), system_settings.mysql_server_version),
         setup_completed_at = COALESCE(system_settings.setup_completed_at, excluded.setup_completed_at),
         setup_locked = CASE WHEN excluded.setup_locked = 1 THEN 1 ELSE system_settings.setup_locked END,
         updated_at = excluded.updated_at`,
      dbMode || prev.db_mode || 'sqlite_only',
      String(host ?? prev.mysql_host ?? 'localhost').trim(),
      Number(port || prev.mysql_port || 3306),
      String(database ?? prev.mysql_database ?? '').trim(),
      String(user ?? prev.mysql_user ?? '').trim(),
      passwordEnc,
      String(caFile ?? prev.mysql_ssl_ca ?? '').trim(),
      String(serverVersion || ''),
      setupCompleted ? nowSql : null,
      setupCompleted ? 1 : 0,
      nowSql
    );
    this.invalidateCache();
    this.resetMysqlHandle();
  }

  markSetupLocked() {
    if (!this.hasSettingsTable()) return;
    const nowSql = utcNowSql();
    this.controlDb.run(
      'UPDATE system_settings SET setup_completed_at = COALESCE(setup_completed_at, ?), setup_locked = 1, updated_at = ? WHERE id = 1',
      nowSql,
      nowSql
    );
    this.invalidateCache();
  }

  #translateMysqlError(err, actionLabel) {
    if (err instanceof HttpError) return err;
    const code = String(err?.code || '');
    if (MYSQL_UNAVAILABLE_CODES.has(code)) {
      this.resetMysqlHandle();
      this.lastError = String(err?.message || 'MySQL/MariaDB unavailable');
      return new HttpError(
        503,
        `${actionLabel}: сервер MySQL/MariaDB временно недоступен (${this.lastError}).`,
        'WORKSPACE_DB_UNAVAILABLE'
      );
    }
    return new HttpError(400, `${actionLabel}: ${err?.message || 'ошибка операции MySQL/MariaDB'}`, code || undefined);
  }

  openTempMysql(overrideCfg = null) {
    const connCfg = overrideCfg || this.getMysqlConnectionConfig();
    if (!connCfg.database || !connCfg.user) {
      throw new HttpError(400, 'Укажите DB_NAME и DB_USER для подключения к MySQL/MariaDB');
    }
    try {
      const raw = new MysqlDatabase(connCfg, { auditDb: this.controlDb });
      return wrapMysqlHelpers(raw, this.controlDb);
    } catch (err) {
      throw this.#translateMysqlError(err, 'Ошибка подключения к MySQL/MariaDB');
    }
  }

  getActiveMysqlDb() {
    if (this.mysqlDb && !this.mysqlDb.raw.closed) return this.mysqlDb;
    const connCfg = this.getMysqlConnectionConfig();
    if (!connCfg.database || !connCfg.user) {
      this.lastError = 'MySQL/MariaDB не настроена (отсутствует имя базы или пользователь)';
      throw new HttpError(503, this.lastError, 'WORKSPACE_DB_UNAVAILABLE');
    }
    try {
      const raw = new MysqlDatabase(connCfg, { auditDb: this.controlDb });
      this.mysqlDb = wrapMysqlHelpers(raw, this.controlDb);
      this.lastError = null;
      this.lastServerVersion = raw.serverVersion || '';
      if (!this.workspaceSchemaChecked) {
        try {
          const upgraded = upgradeMysqlWorkspace(this.mysqlDb);
          this.workspaceSchemaChecked = true;
          this.workspaceSchemaError = null;
          const curVer = this.getSettings().mysqlSchemaVersion;
          const targetVer = upgraded || MYSQL_WORKSPACE_SCHEMA_VERSION;
          if (this.hasSettingsTable() && (upgraded || curVer !== targetVer)) {
            this.controlDb.run('UPDATE system_settings SET mysql_schema_version = ?, updated_at = ? WHERE id = 1', targetVer, utcNowSql());
            this.invalidateCache();
          }
        } catch (err) {
          this.workspaceSchemaError = String(err?.message || err).slice(0, 240);
          console.warn('[workspace] MySQL schema upgrade failed:', this.workspaceSchemaError);
        }
      }
      return this.mysqlDb;
    } catch (err) {
      this.lastError = String(err.message || 'MySQL/MariaDB connection failed');
      throw new HttpError(
        503,
        'Рабочая база данных MySQL/MariaDB недоступна. Вход Super Admin и системные настройки работают через локальную SQLite БД.',
        'WORKSPACE_DB_UNAVAILABLE'
      );
    }
  }

  getWorkDb() {
    if (!this.isDualMysqlEnabled()) return this.controlDb;
    return this.getActiveMysqlDb();
  }

  probeWorkspaceNonFatal() {
    const s = this.getSettings();
    if (!s.mysqlDatabase || !s.mysqlUser) {
      return {
        mode: s.dbMode,
        configured: false,
        connected: false,
        initialized: Boolean(s.mysqlInitializedAt),
        error: null,
      };
    }
    if (!this.isDualMysqlEnabled()) {
      return {
        mode: s.dbMode,
        configured: true,
        connected: Boolean(this.mysqlDb && !this.mysqlDb.raw.closed),
        initialized: Boolean(s.mysqlInitializedAt),
        error: null,
      };
    }
    try {
      const wdb = this.getActiveMysqlDb();
      wdb.ping();
      return {
        mode: s.dbMode,
        configured: true,
        connected: true,
        initialized: Boolean(s.mysqlInitializedAt),
        serverVersion: wdb.raw.serverVersion || s.mysqlServerVersion || '',
        schemaError: this.workspaceSchemaError || null,
        error: null,
      };
    } catch (err) {
      return {
        mode: s.dbMode,
        configured: true,
        connected: false,
        initialized: Boolean(s.mysqlInitializedAt),
        error: this.lastError || err.message,
      };
    }
  }

  initializeMysql({ host, port, database, user, password, caFile } = {}) {
    const useOverride = Boolean(host || database || user);
    const prev = this.getMysqlConnectionConfig();
    const effective = useOverride
      ? withPassword({
          host: String(host || prev.host || 'localhost').trim(),
          port: Number(port || prev.port || 3306),
          database: String(database || prev.database || '').trim(),
          user: String(user || prev.user || '').trim(),
          caFile: String(caFile ?? prev.caFile ?? '').trim(),
        }, password, prev)
      : prev;

    const wdb = this.openTempMysql(effective);
    try {
      const res = initializeMysqlWorkspace(wdb, effective.database);
      this.saveMysqlSettings({
        dbMode: this.getSettings().dbMode,
        host: effective.host,
        port: effective.port,
        database: effective.database,
        user: effective.user,
        password: effective.password,
        caFile: effective.caFile,
        serverVersion: res.serverVersion,
      });
      const nowSql = utcNowSql();
      if (this.hasSettingsTable()) {
        this.controlDb.run(
          'UPDATE system_settings SET mysql_initialized_at = COALESCE(mysql_initialized_at, ?), mysql_schema_version = ?, mysql_server_version = ?, updated_at = ? WHERE id = 1',
          nowSql,
          res.schemaVersion,
          res.serverVersion || '',
          nowSql
        );
        this.invalidateCache();
      }
      this.lastError = null;
      this.lastServerVersion = res.serverVersion || '';
      return res;
    } catch (err) {
      throw this.#translateMysqlError(err, 'Ошибка инициализации MySQL/MariaDB');
    } finally {
      wdb.close();
    }
  }

  migrateDataAndActivate({ host, port, database, user, password, caFile, activate = true } = {}) {
    const useOverride = Boolean(host || database || user);
    const prev = this.getMysqlConnectionConfig();
    const effective = useOverride
      ? withPassword({
          host: String(host || prev.host || 'localhost').trim(),
          port: Number(port || prev.port || 3306),
          database: String(database || prev.database || '').trim(),
          user: String(user || prev.user || '').trim(),
          caFile: String(caFile ?? prev.caFile ?? '').trim(),
        }, password, prev)
      : prev;

    const wdb = this.openTempMysql(effective);
    try {
      const res = migrateSqliteToMysql(this.controlDb, wdb, this.cfg);
      this.saveMysqlSettings({
        dbMode: activate ? 'dual_mysql' : this.getSettings().dbMode,
        host: effective.host,
        port: effective.port,
        database: effective.database,
        user: effective.user,
        password: effective.password,
        caFile: effective.caFile,
        serverVersion: res.serverVersion,
        setupCompleted: activate,
      });
      this.lastError = null;
      this.lastServerVersion = res.serverVersion || '';
      return { ...res, dbMode: activate ? 'dual_mysql' : this.getSettings().dbMode };
    } catch (err) {
      throw this.#translateMysqlError(err, 'Ошибка миграции данных в MySQL/MariaDB');
    } finally {
      wdb.close();
    }
  }

  /**
   * Synchronizes an auth user row from local control SQLite to MySQL workspace `users`
   * (without copying password hashes or MFA secrets).
   */
  syncUserToWorkDb(controlUserId, { passwordSync = false } = {}) {
    if (!this.isDualMysqlEnabled()) return;
    const row = this.controlDb.get(
      'SELECT id, name, title, email, access, active, must_change_password, permissions_json, created_at, updated_at FROM users WHERE id = ?',
      controlUserId
    );
    if (!row) return;
    const wdb = this.getActiveMysqlDb();
    wdb.run(
      `INSERT INTO users (id, name, title, email, password_hash, access, active, must_change_password, permissions_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, '!auth-in-control-db', ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         name = VALUES(name),
         title = VALUES(title),
         email = VALUES(email),
         access = VALUES(access),
         active = VALUES(active),
         must_change_password = VALUES(must_change_password),
         permissions_json = VALUES(permissions_json),
         updated_at = VALUES(updated_at)`,
      row.id,
      row.name,
      row.title ?? '',
      row.email,
      row.access,
      row.active ?? 1,
      passwordSync ? (row.must_change_password ?? 0) : (row.must_change_password ?? 0),
      row.permissions_json ?? null,
      normalizeMysqlDatetime(row.created_at),
      normalizeMysqlDatetime(row.updated_at)
    );
  }

  resetMysqlHandle() {
    this.workspaceSchemaChecked = false;
    this.workspaceSchemaError = null;
    if (this.mysqlDb) {
      try { this.mysqlDb.close(); } catch { /* ignore */ }
      this.mysqlDb = null;
    }
  }

  close() {
    this.resetMysqlHandle();
  }

  #wrapCall(fn) {
    try {
      return fn(this.getWorkDb());
    } catch (err) {
      if (MYSQL_UNAVAILABLE_CODES.has(err.code)) {
        this.resetMysqlHandle();
        this.lastError = String(err.message || 'MySQL/MariaDB unavailable');
        throw new HttpError(
          503,
          'Рабочая база данных MySQL/MariaDB недоступна. Вход Super Admin и системные настройки работают через локальную SQLite БД.',
          'WORKSPACE_DB_UNAVAILABLE'
        );
      }
      throw err;
    }
  }

  #createWorkDbProxy() {
    const mgr = this;
    return {
      get engine() { return mgr.isDualMysqlEnabled() ? 'mysql' : 'sqlite'; },
      get dbPath() { return mgr.controlDb.dbPath; },
      get raw() { return mgr.getWorkDb().raw; },
      all(sql, ...params) { return mgr.#wrapCall(d => d.all(sql, ...params)); },
      get(sql, ...params) { return mgr.#wrapCall(d => d.get(sql, ...params)); },
      run(sql, ...params) { return mgr.#wrapCall(d => d.run(sql, ...params)); },
      tx(fn) { return mgr.#wrapCall(d => d.tx(fn)); },
      recordExists(table, id) { return mgr.#wrapCall(d => d.recordExists(table, id)); },
      clearStmtCache() { return mgr.isDualMysqlEnabled() ? undefined : mgr.controlDb.clearStmtCache(); },
      appendAuditLog(details) { return mgr.controlDb.appendAuditLog(details); },
      ping() { return mgr.isDualMysqlEnabled() ? mgr.getActiveMysqlDb().ping() : true; },
      close() { return mgr.close(); },
    };
  }
}
