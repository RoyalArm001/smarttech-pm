import { workerData } from 'node:worker_threads';
import { connectMysqlWire } from './mysql-wire.mjs';

const { port, signal, config } = workerData;
const flag = new Int32Array(signal);
let client = null;
let inTransaction = false;
let txAborted = false;

async function closeDeadClient() {
  if (client) {
    try { await client.close(); } catch { /* ignore */ }
    client = null;
  }
}

async function ensureConnected() {
  if (client && client.isAlive()) return client;
  await closeDeadClient();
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

const isDropError = err => err?.code === 'PROTOCOL_CONNECTION_LOST' || err?.code === 'ECONNRESET' || err?.code === 'EPIPE';

async function executeSingleQuery(sql, timeoutMs, allowReconnect) {
  if (inTransaction) {
    if (txAborted || !client || !client.isAlive()) {
      txAborted = true;
      await closeDeadClient();
      throw Object.assign(new Error('MySQL transaction connection lost; transaction aborted'), { code: 'MYSQL_TX_CONNECTION_LOST' });
    }
    try {
      return await client.query(sql, timeoutMs);
    } catch (err) {
      if (isDropError(err)) {
        txAborted = true;
        await closeDeadClient();
        throw Object.assign(new Error('MySQL transaction connection lost; transaction aborted'), { code: 'MYSQL_TX_CONNECTION_LOST' });
      }
      throw err;
    }
  }
  let conn = await ensureConnected();
  try {
    return await conn.query(sql, timeoutMs);
  } catch (err) {
    if (!isDropError(err) || !allowReconnect) throw err;
    await closeDeadClient();
    conn = await ensureConnected();
    return await conn.query(sql, timeoutMs);
  }
}

port.on('message', async ({ operation, sql, timeoutMs = 15000 }) => {
  let response;
  try {
    if (operation === 'close') {
      await closeDeadClient();
      inTransaction = false;
      txAborted = false;
      response = { value: null };
    } else if (operation === 'tx_begin') {
      if (inTransaction) {
        throw Object.assign(new Error('MySQL transaction already active in worker'), { code: 'MYSQL_TX_ACTIVE' });
      }
      txAborted = false;
      const rows = await executeSingleQuery(sql || 'START TRANSACTION', timeoutMs, true);
      inTransaction = true;
      response = { value: rows };
    } else if (operation === 'tx_end') {
      const isCommit = /^\s*COMMIT\b/i.test(String(sql || ''));
      if (!client || !client.isAlive() || txAborted) {
        await closeDeadClient();
        inTransaction = false;
        txAborted = false;
        if (isCommit) {
          throw Object.assign(new Error('MySQL connection lost before COMMIT; transaction rolled back'), { code: 'MYSQL_TX_CONNECTION_LOST' });
        }
        response = { value: [] };
      } else {
        try {
          const rows = await client.query(sql, timeoutMs);
          response = { value: rows };
        } catch (err) {
          const droppedOrTimedOut = isDropError(err) || /timeout|timed out|closed connection/i.test(String(err?.message));
          if (droppedOrTimedOut) {
            await closeDeadClient();
            if (isCommit) {
              throw Object.assign(
                new Error('MySQL connection lost during COMMIT; commit outcome is uncertain'),
                { code: 'MYSQL_TX_COMMIT_UNCERTAIN' }
              );
            }
            response = { value: [] };
          } else {
            throw err;
          }
        } finally {
          inTransaction = false;
          txAborted = false;
        }
      }
    } else {
      const rows = await executeSingleQuery(sql, timeoutMs, !inTransaction);
      const plain = rows.map(r => ({ ...r }));
      response = {
        value: plain,
        meta: { affectedRows: rows.affectedRows || 0, insertId: rows.insertId || 0 },
      };
    }
  } catch (error) {
    const unavailableCodes = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH', 'PROTOCOL_CONNECTION_LOST']);
    const isTxLoss = error?.code === 'MYSQL_TX_CONNECTION_LOST' || error?.code === 'MYSQL_TX_COMMIT_UNCERTAIN';
    const isUnavailable = !isTxLoss && (unavailableCodes.has(error?.code) || /timeout|timed out|closed connection/i.test(String(error?.message)));
    response = {
      error: {
        code: isTxLoss ? error.code : (isUnavailable ? 'MYSQL_UNAVAILABLE' : (error?.code || 'MYSQL_QUERY_ERROR')),
        errno: error?.errno || 0,
        sqlState: error?.sqlState || '',
        message: isTxLoss
          ? String(error.message).slice(0, 240)
          : isUnavailable
            ? 'MySQL/MariaDB server is unavailable'
            : (error?.code === 'ER_ACCESS_DENIED_ERROR' ? 'MySQL/MariaDB authentication failed' : String(error?.message || 'MySQL error').slice(0, 240)),
      },
    };
  }
  port.postMessage(response);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
