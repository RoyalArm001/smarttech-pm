import { MYSQL_SCHEMA_VERSION } from '../db/mysql-schema.mjs';

export function healthDiagnostics(db, cfg) {
  const details = {
    ok: false, status: 'unavailable', setupMode: Boolean(cfg.setupMode),
    setupLocked: Boolean(cfg.setupLocked), dbEngine: 'mysql', dbConnected: false,
    version: cfg.appVersion, build: cfg.webBuildId, instance: cfg.releaseInstance,
    schema: MYSQL_SCHEMA_VERSION,
  };
  if (cfg.setupMode) return { ...details, status: 'setup_required' };
  try {
    if (db.get('SELECT 1 AS healthy')?.healthy === 1) {
      return { ...details, ok: true, status: 'healthy', dbConnected: true, dbVersion: db.serverVersion || '' };
    }
  } catch { /* Never copy database error text or connection parameters into HTTP responses. */ }
  return { ...details, status: 'database_unavailable', error: 'DATABASE_UNAVAILABLE' };
}
