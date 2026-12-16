import './isolated-env.mjs';
// A query that times out must not leave its late reply on the socket for the next query to read
// (isolated temporary MySQL/MariaDB database only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestMysqlDb } from './helpers.mjs';
import { connectMysqlWire } from '../src/mysql-wire.mjs';

test('a timed-out MySQL query closes its connection instead of pairing the late reply with the next query', async () => {
  const db = createTestMysqlDb('wto');
  const opts = { host: db.host, port: db.port, user: db.user, password: db.password, database: db.database };
  const conn = await connectMysqlWire(opts);
  let fresh = null;
  try {
    await assert.rejects(conn.query("SELECT SLEEP(1) AS slept, 'late-reply' AS marker", 200), err => err.code === 'ETIMEDOUT');
    assert.equal(conn.isAlive(), false, 'the out-of-sync connection is closed');
    // Wait until the server has certainly answered the abandoned query.
    await new Promise(resolve => setTimeout(resolve, 1300));
    await assert.rejects(conn.query("SELECT 'next' AS marker", 5000), err => err.code === 'PROTOCOL_CONNECTION_LOST' || err.code === 'ETIMEDOUT');

    fresh = await connectMysqlWire(opts);
    const rows = await fresh.query("SELECT 'next' AS marker", 5000);
    assert.equal(rows[0].marker, 'next');
  } finally {
    await conn.close();
    if (fresh) await fresh.close();
    db.drop();
  }
});
