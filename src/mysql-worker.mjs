import { workerData } from 'node:worker_threads';
import { connectMysqlWire } from './mysql-wire.mjs';

const { port, signal, config } = workerData;
const flag = new Int32Array(signal);
let client = null;
let inTransaction = false;

async function ensureConnected() {
  if (client && client.isAlive()) return client;
  if (client) {
    try { await client.close(); } catch { /* ignore */ }
    client = null;
  }
  client = await connectMysqlWire({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    caFile: config.caFile || '',
    timeoutMs: config.connectTimeoutMs || 6000,
  });
  return client;
}

port.on('message', async ({ operation, sql, timeoutMs = 15000 }) => {
  let response;
  try {
    if (operation === 'close') {
      if (client) await client.close();
      client = null;
      inTransaction = false;
      response = { value: null };
    } else if (operation === 'tx_begin') {
      inTransaction = true;
      const conn = await ensureConnected();
      const rows = await conn.query(sql || 'START TRANSACTION', timeoutMs);
      response = { value: rows };
    } else if (operation === 'tx_end') {
      const conn = client && client.isAlive() ? client : await ensureConnected();
      try {
        const rows = await conn.query(sql, timeoutMs);
        response = { value: rows };
      } finally {
        inTransaction = false;
      }
    } else {
      let conn = await ensureConnected();
      try {
        const rows = await conn.query(sql, timeoutMs);
        const plain = rows.map(r => ({ ...r }));
        response = {
          value: plain,
          meta: { affectedRows: rows.affectedRows || 0, insertId: rows.insertId || 0 },
        };
      } catch (err) {
        const dropped = err.code === 'PROTOCOL_CONNECTION_LOST' || err.code === 'ECONNRESET' || err.code === 'EPIPE';
        if (dropped && !inTransaction) {
          if (client) {
            try { await client.close(); } catch { /* ignore */ }
            client = null;
          }
          conn = await ensureConnected();
          const rows = await conn.query(sql, timeoutMs);
          const plain = rows.map(r => ({ ...r }));
          response = {
            value: plain,
            meta: { affectedRows: rows.affectedRows || 0, insertId: rows.insertId || 0 },
          };
        } else {
          throw err;
        }
      }
    }
  } catch (error) {
    if (process.env.SMARTTECH_MYSQL_DEBUG) console.error('[MYSQL-DEBUG worker]', JSON.stringify({ operation, code: error.code, errno: error.errno, message: String(error.message).slice(0, 300), sql: String(sql).slice(0, 100), inTransaction, alive: Boolean(client && client.isAlive()) }));
    if (inTransaction && !['tx_end'].includes(operation)) {
      // keep error propagating cleanly
    }
    const unavailableCodes = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH', 'PROTOCOL_CONNECTION_LOST']);
    const isUnavailable = unavailableCodes.has(error.code) || /timeout|timed out|closed connection/i.test(String(error.message));
    response = {
      error: {
        code: isUnavailable ? 'MYSQL_UNAVAILABLE' : (error.code || 'MYSQL_QUERY_ERROR'),
        errno: error.errno || 0,
        sqlState: error.sqlState || '',
        message: isUnavailable
          ? 'MySQL/MariaDB server is unavailable'
          : (error.code === 'ER_ACCESS_DENIED_ERROR' ? 'MySQL/MariaDB authentication failed' : String(error.message || 'MySQL error').slice(0, 240)),
      },
    };
  }
  port.postMessage(response);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
