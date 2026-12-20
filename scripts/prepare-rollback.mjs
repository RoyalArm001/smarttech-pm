// Run BEFORE switching the code back to an older release by hand. The MySQL database stays as it is;
// only restricted 2FA-enrolment sessions that older code would misinterpret are revoked cleanly.
import { loadConfig } from '../src/core/config.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';

const cfg = loadConfig(process.env);
const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
try {
  const revoked = db.run(
    "UPDATE sessions SET revoked_at = ?, revoked_reason = 'rollback_restricted' WHERE mfa_restricted = 1 AND revoked_at IS NULL",
    Date.now()
  ).changes;
  const schema = Number(db.get('PRAGMA user_version')?.user_version || 0);
  console.log(JSON.stringify({ ok: true, engine: 'mysql', schema, revokedRestrictedSessions: revoked, note: 'Database kept as is; now switch the code and restart.' }, null, 2));
} finally {
  db.close();
}
