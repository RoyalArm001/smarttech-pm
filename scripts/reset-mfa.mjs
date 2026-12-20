// Break-glass 2FA reset for server operators (shell access to the hosting account is required).
// Use it only when an account — typically the only Super Admin — has lost both its authenticator and its
// recovery codes. In the web UI a peer cannot reset another Super Admin's 2FA by design.
//
//   node scripts/reset-mfa.mjs --email=user@example.com            (dry run: shows what would change)
//   node scripts/reset-mfa.mjs --email=user@example.com --confirm  (resets 2FA, revokes all sessions)
//
// Run with the production environment loaded (see docs/deployment/CPANEL_INSTALLATION.md, "Database Migration and Backup"):
// set -a; source shared/.env; set +a. In production the user must enrol 2FA again at the next sign-in.
import { loadConfig } from '../src/core/config.mjs';
import { resetUserMfa } from '../src/auth/auth.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';

const args = process.argv.slice(2);
const email = String(args.find(a => a.startsWith('--email='))?.slice(8) || '').trim().toLowerCase();
const confirm = args.includes('--confirm');
if (!email) {
  console.error('Usage: node scripts/reset-mfa.mjs --email=user@example.com [--confirm]');
  process.exit(2);
}

const cfg = loadConfig(process.env);
const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
try {
  const user = db.get('SELECT id, email, access, active, mfa_enabled AS mfaEnabled FROM users WHERE lower(email) = ?', email);
  if (!user) {
    console.error('No account with this e-mail.');
    process.exitCode = 1;
  } else if (!confirm) {
    console.log(JSON.stringify({ dryRun: true, user: { id: user.id, email: user.email, access: user.access, active: Boolean(user.active), mfaEnabled: Boolean(user.mfaEnabled) }, wouldDo: ['disable 2FA and delete its secret', 'delete recovery codes', 'revoke all sessions', 'forget trusted devices'] }, null, 2));
    console.log('Nothing changed. Re-run with --confirm to apply.');
  } else {
    resetUserMfa(db, null, user.id, 'cli', 'scripts/reset-mfa.mjs');
    console.log(JSON.stringify({ ok: true, user: { id: user.id, email: user.email, access: user.access }, mfaEnabled: false }, null, 2));
  }
} finally {
  db.close();
}
