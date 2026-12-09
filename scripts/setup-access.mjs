import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from '../src/crypto.mjs';
import { openDatabase } from '../src/db.mjs';

function parseArgs(argv) {
  let root = process.env.SMARTTECH_ROOT || (process.env.HOME ? path.join(process.env.HOME, 'employees-app') : '');
  let resetPassword = false;
  let email = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--reset-password') resetPassword = true;
    else if (a === '--root' && argv[i + 1]) root = argv[++i];
    else if (a === '--email' && argv[i + 1]) email = argv[++i].trim().toLowerCase();
    else if (!a.startsWith('--') && !root) root = a;
  }
  return { root: path.resolve(root), resetPassword, email };
}

const { root, resetPassword, email } = parseArgs(process.argv.slice(2));
const shared = path.join(root, 'shared');
const dbPath = path.join(shared, 'data', 'smarttech.db');
const setupTokenFile = path.join(shared, '.setup-token');

if (!fs.existsSync(dbPath)) {
  console.error('SQLite control database not found at:', dbPath);
  process.exit(1);
}

const db = openDatabase(dbPath);
try {
  const admins = db.all("SELECT id, name, email, active, mfa_enabled AS mfaEnabled FROM users WHERE access = 'super_admin' ORDER BY id");
  console.log('=== SmartTech PM Setup & Super Admin Access ===');
  console.log('APP_ROOT:', root);
  console.log('SQLite Control DB:', dbPath);
  if (fs.existsSync(setupTokenFile)) {
    // The token is not echoed so it cannot end up in terminal logs; read the file directly when needed.
    const current = fs.readFileSync(setupTokenFile, 'utf8').trim().startsWith('st2_');
    console.log('Setup Token file:', setupTokenFile, current ? '(view it with: cat shared/.setup-token)' : '(legacy token, rotated automatically at the next Setup Mode start)');
  } else {
    console.log('Setup Token: none (generated automatically when Setup Mode is active)');
  }
  console.log('Super Admin accounts:', admins.length ? admins.map(a => `${a.email} (id=${a.id}, active=${a.active}, mfa=${a.mfaEnabled})`).join(', ') : 'none');

  if (resetPassword) {
    const target = email ? admins.find(a => a.email.toLowerCase() === email) : admins[0];
    if (!target) {
      console.error('Matching super_admin account not found in SQLite database.');
      process.exit(1);
    }
    const tempPassword = `St#${crypto.randomBytes(9).toString('base64url')}9A`;
    const pwHash = await hashPassword(tempPassword);
    db.tx(() => {
      db.run(
        "UPDATE users SET password_hash = ?, active = 1, must_change_password = 0, password_changed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
        pwHash, target.id
      );
      db.run('DELETE FROM login_rate_limits');
    });
    db.appendAuditLog({
      actorUserId: target.id,
      actorRole: 'super_admin',
      action: 'system.cli_setup_access_reset',
      targetType: 'user',
      targetId: target.id,
      status: 'success',
      details: { via: 'scripts/setup-access.mjs' },
    });
    console.log('\n=== Temporary Super Admin Login (rotate after setup) ===');
    console.log('Email:   ', target.email);
    console.log('Password:', tempPassword);
    console.log('Rate-limit lockouts cleared.');
  }
} finally {
  db.close();
}
