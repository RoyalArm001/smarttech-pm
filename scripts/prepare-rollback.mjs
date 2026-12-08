// Run BEFORE switching the code back to an older release by hand (e.g. `git checkout v1.3.1` when cPanel's
// Application root is the repository checkout). The database itself stays as it is (schema 5 is an additive
// extension that v1.3.1 can use); only v1.3.2-specific state that older code would misinterpret is cleared:
// restricted 2FA-enrolment sessions are revoked. The release worker does the same automatically on rollback.
import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';

const cfg = loadConfig(process.env);
const db = openDatabase(cfg.dbPath);
try {
  const cols = db.all("SELECT name FROM pragma_table_info('sessions')").map(r => r.name);
  const revoked = cols.includes('mfa_restricted')
    ? db.run("UPDATE sessions SET revoked_at = ?, revoked_reason = 'rollback_restricted' WHERE mfa_restricted = 1 AND revoked_at IS NULL", Date.now()).changes
    : 0;
  const schema = db.get('PRAGMA user_version').user_version;
  console.log(JSON.stringify({ ok: true, schema, revokedRestrictedSessions: revoked, note: 'Database kept as is; now switch the code and restart.' }, null, 2));
} finally {
  db.close();
}
