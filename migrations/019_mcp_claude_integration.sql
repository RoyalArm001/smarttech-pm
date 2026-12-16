-- SmartTech PM — Migration 019: Remote Claude AI / MCP Server, OAuth 2.1, Personal API Tokens & Source Indicators
-- Additive, idempotent SQLite backup/recovery schema matching MySQL/MariaDB schema 019.

ALTER TABLE tasks ADD COLUMN created_source TEXT NOT NULL DEFAULT 'web';
ALTER TABLE comments ADD COLUMN created_source TEXT NOT NULL DEFAULT 'web';

CREATE TABLE IF NOT EXISTS mcp_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  allowed_roles_json TEXT NOT NULL DEFAULT '["super_admin","admin","manager","employee"]',
  allowed_scopes_json TEXT NOT NULL DEFAULT '["pm.read","pm.write","chat.read"]',
  personal_tokens_enabled INTEGER NOT NULL DEFAULT 0 CHECK (personal_tokens_enabled IN (0, 1)),
  rate_limit_per_min INTEGER NOT NULL DEFAULT 120 CHECK (rate_limit_per_min BETWEEN 10 AND 1200),
  updated_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO mcp_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL DEFAULT '',
  client_uri TEXT NOT NULL DEFAULT '',
  redirect_uris_json TEXT NOT NULL DEFAULT '[]',
  grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
  scope TEXT NOT NULL DEFAULT 'pm.read',
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  client_secret_hash TEXT NOT NULL DEFAULT '',
  is_dynamic INTEGER NOT NULL DEFAULT 1 CHECK (is_dynamic IN (0, 1)),
  is_verified_claude INTEGER NOT NULL DEFAULT 0 CHECK (is_verified_claude IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'pm.read',
  resource TEXT NOT NULL DEFAULT '',
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL DEFAULT 'S256',
  mfa_verified INTEGER NOT NULL DEFAULT 1 CHECK (mfa_verified IN (0, 1)),
  expires_at TEXT NOT NULL,
  consumed_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_mcp_codes_user ON mcp_oauth_codes(user_id, expires_at);

CREATE TABLE IF NOT EXISTS mcp_connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL DEFAULT '',
  connection_type TEXT NOT NULL DEFAULT 'oauth' CHECK (connection_type IN ('oauth', 'personal_token')),
  label TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT 'pm.read',
  resource TEXT NOT NULL DEFAULT '',
  is_verified_claude INTEGER NOT NULL DEFAULT 0 CHECK (is_verified_claude IN (0, 1)),
  token_family_id TEXT NOT NULL DEFAULT '',
  total_requests INTEGER NOT NULL DEFAULT 0,
  last_request_at TEXT DEFAULT NULL,
  last_error TEXT NOT NULL DEFAULT '',
  expires_at TEXT DEFAULT NULL,
  revoked_at TEXT DEFAULT NULL,
  revoked_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  revoked_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_mcp_conn_user ON mcp_connections(user_id, revoked_at, id);
CREATE INDEX IF NOT EXISTS idx_mcp_conn_family ON mcp_connections(token_family_id);

CREATE TABLE IF NOT EXISTS mcp_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id INTEGER NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_type TEXT NOT NULL CHECK (token_type IN ('access', 'refresh', 'personal')),
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL DEFAULT '',
  token_family_id TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT 'pm.read',
  resource TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  rotated_at TEXT DEFAULT NULL,
  revoked_at TEXT DEFAULT NULL,
  last_used_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_mcp_tokens_conn ON mcp_tokens(connection_id, token_type, revoked_at);
CREATE INDEX IF NOT EXISTS idx_mcp_tokens_family ON mcp_tokens(token_family_id, revoked_at);

CREATE TABLE IF NOT EXISTS mcp_idempotency_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  UNIQUE(user_id, tool_name, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_mcp_idem_expires ON mcp_idempotency_keys(expires_at);

CREATE TABLE IF NOT EXISTS mcp_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
