import { connectMysqlWire } from './mysql-wire.mjs';

/**
 * Connect directly to a MySQL/MariaDB host using the pure-Node v10 wire protocol,
 * verify database access, and return server version + table count without npm deps.
 */
export async function probeMysqlConnection({
  host = '127.0.0.1',
  port = 3306,
  user,
  password = '',
  database,
  caFile = '',
  timeoutMs = 5000,
}) {
  const client = await connectMysqlWire({ host, port, user, password, database, caFile, timeoutMs });
  try {
    const tables = await client.query('SHOW TABLES', timeoutMs);
    return {
      ok: true,
      engine: /mariadb/i.test(client.serverVersion) ? 'mariadb' : 'mysql',
      serverVersion: client.serverVersion,
      database: client.database,
      tableCount: tables.length,
    };
  } finally {
    await client.close();
  }
}
