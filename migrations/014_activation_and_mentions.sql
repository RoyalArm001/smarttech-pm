-- 014: Email-based single-use account activation tokens & @mentions in comments (additive, non-destructive).
-- Existing user rows default to account_status='active' so existing employees remain unaffected.

ALTER TABLE users ADD COLUMN account_status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN activated_at TEXT DEFAULT NULL;

ALTER TABLE comments ADD COLUMN mentions_json TEXT DEFAULT NULL;

CREATE TABLE IF NOT EXISTS account_activations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER DEFAULT NULL,
  revoked_at INTEGER DEFAULT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_account_activations_user ON account_activations(user_id);
CREATE INDEX IF NOT EXISTS idx_account_activations_exp ON account_activations(expires_at);
