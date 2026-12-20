import { TEST_MYSQL_ADMIN } from './isolated-env.mjs';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { MysqlDatabase, mysqlIdentifier, wrapMysqlHelpers } from '../../src/db/mysql-db.mjs';
import { initializeMysqlSchema } from '../../src/db/mysql-schema.mjs';
import { hashPasswordSync } from '../../src/auth/crypto.mjs';

export { TEST_MYSQL_ADMIN };
export const root = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Sets a password and marks a newly invited test user active cleanly in isolated test databases
 * (matching the v1.7.7 passwordless POST /api/users + activation flow without bypassing prod API guards).
 */
export function setTestUserPassword(dbOrMysql, userIdOrEmail, password, { mustChangePassword = false } = {}) {
  const hash = hashPasswordSync(password);
  const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const isId = typeof userIdOrEmail === 'number' || /^\d+$/.test(String(userIdOrEmail));
  const where = isId ? 'id = ?' : 'email = ?';
  const param = isId ? Number(userIdOrEmail) : String(userIdOrEmail).trim().toLowerCase();
  const apply = db => db.run(
    `UPDATE users SET password_hash = ?, account_status = 'active', activated_at = COALESCE(activated_at, ?), must_change_password = ? WHERE ${where}`,
    hash,
    nowSql,
    mustChangePassword ? 1 : 0,
    param
  );
  if (typeof dbOrMysql?.run === 'function') return apply(dbOrMysql);
  const db = wrapMysqlHelpers(new MysqlDatabase({
    host: dbOrMysql.host,
    port: dbOrMysql.port,
    database: dbOrMysql.database,
    user: dbOrMysql.user,
    password: dbOrMysql.password,
  }));
  try {
    return apply(db);
  } finally {
    db.close();
  }
}

export function createTestMysqlDb(prefix = 't') {
  const safePrefix = String(prefix || 't').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 16) || 't';
  const dbName = `sm_${safePrefix}_${process.pid}_${randomBytes(3).toString('hex')}`;
  const admin = new MysqlDatabase({
    host: TEST_MYSQL_ADMIN.host,
    port: TEST_MYSQL_ADMIN.port,
    database: 'information_schema',
    user: TEST_MYSQL_ADMIN.user,
    password: TEST_MYSQL_ADMIN.password,
  });
  try {
    admin.query(`CREATE DATABASE ${mysqlIdentifier(dbName)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } finally {
    admin.close();
  }
  return {
    host: TEST_MYSQL_ADMIN.host,
    port: TEST_MYSQL_ADMIN.port,
    database: dbName,
    user: TEST_MYSQL_ADMIN.user,
    password: TEST_MYSQL_ADMIN.password,
    env: {
      DB_TYPE: 'mysql',
      DB_HOST: TEST_MYSQL_ADMIN.host,
      DB_PORT: String(TEST_MYSQL_ADMIN.port),
      DB_NAME: dbName,
      DB_USER: TEST_MYSQL_ADMIN.user,
      DB_PASSWORD: TEST_MYSQL_ADMIN.password,
      SETUP_LOCKED: '1',
    },
    drop() {
      const cleanupConn = new MysqlDatabase({
        host: TEST_MYSQL_ADMIN.host,
        port: TEST_MYSQL_ADMIN.port,
        database: 'information_schema',
        user: TEST_MYSQL_ADMIN.user,
        password: TEST_MYSQL_ADMIN.password,
      });
      try {
        cleanupConn.query(`DROP DATABASE IF EXISTS ${mysqlIdentifier(dbName)}`);
      } finally {
        cleanupConn.close();
      }
    },
  };
}

export function openTestMysqlDb({ initializeSchema = true, prefix = 't' } = {}) {
  const mysql = createTestMysqlDb(prefix);
  const db = wrapMysqlHelpers(new MysqlDatabase({
    host: mysql.host,
    port: mysql.port,
    database: mysql.database,
    user: mysql.user,
    password: mysql.password,
  }));
  if (initializeSchema) initializeMysqlSchema(db, mysql.database);
  return {
    db,
    mysql,
    cleanup() {
      try { db.close(); } catch { /* ignore */ }
      try { mysql.drop(); } catch { /* ignore */ }
    },
  };
}

export async function start(file, env) {
  const proc = spawn(process.execPath, [file], { cwd: root, env: { ...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { proc.kill(); reject(new Error('Server startup timed out: ' + output)); }, 25000);
    proc.stdout.on('data', chunk => { output += chunk; const match = /Smart Tech PM listening (\d+)/.exec(output); if (match) { clearTimeout(timer); resolve('http://127.0.0.1:' + match[1]); } });
    proc.stderr.on('data', chunk => { output += chunk; });
    proc.once('exit', code => { clearTimeout(timer); reject(new Error('Server exited ' + code + ': ' + output)); });
  });
  return { url: await ready, async stop() { if (proc.exitCode === null && proc.signalCode === null) { const done = once(proc, 'exit'); proc.kill(); await done; } } };
}
