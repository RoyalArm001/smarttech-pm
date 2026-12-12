-- 015: Soft deletion metadata for employee accounts (additive, non-destructive).
-- Preserves original employee records, historical authorship, and UNIQUE(email) safety via original_email.

ALTER TABLE users ADD COLUMN deleted_at TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN deleted_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN original_email TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_users_deleted_at ON users(deleted_at);
CREATE INDEX IF NOT EXISTS idx_users_account_status ON users(account_status);
