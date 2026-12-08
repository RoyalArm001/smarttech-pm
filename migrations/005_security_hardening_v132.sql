-- 005_security_hardening_v132.sql
-- v1.3.2 Security Hardening. Additive only: no table rebuilds, no data rewrites, no DROP.
-- Releases that support schema 4 keep working on this schema (new columns/tables are ignored by them).

-- MFA: staged re-enrolment (old secret stays active until the new one is confirmed) and TOTP replay protection
ALTER TABLE users ADD COLUMN mfa_pending_secret_enc TEXT;
ALTER TABLE users ADD COLUMN mfa_pending_expires_at INTEGER;
ALTER TABLE users ADD COLUMN mfa_last_used_step INTEGER;

-- Mandatory MFA: restricted sessions that may only complete MFA enrolment
ALTER TABLE sessions ADD COLUMN mfa_restricted INTEGER NOT NULL DEFAULT 0 CHECK (mfa_restricted IN (0, 1));

-- Login protection: devices that already completed a successful login for an account
-- (OWASP "device cookie" pattern: an attacker who knows the email cannot lock the owner out)
CREATE TABLE IF NOT EXISTS trusted_devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trusted_devices_user ON trusted_devices(user_id);
CREATE INDEX IF NOT EXISTS idx_trusted_devices_expires ON trusted_devices(expires_at);

-- Throttling of outgoing security e-mails (suspicious login notices, password reset mails)
CREATE TABLE IF NOT EXISTS security_notifications (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  last_sent_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
);

-- /api/state: covering indexes for the batched visibility queries
CREATE INDEX IF NOT EXISTS idx_project_members_project_user ON project_members(project_id, user_id);
CREATE INDEX IF NOT EXISTS idx_task_members_task ON task_members(task_id);
CREATE INDEX IF NOT EXISTS idx_password_resets_open ON password_resets(user_id, used_at);
