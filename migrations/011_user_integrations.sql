-- 011: Encrypted per-employee external integration credentials (Nextcloud & Google Drive)
-- Control-DB only: SmartTech PM does not maintain a separate chat messaging database
-- (Nextcloud Talk is the sole store for chat messages) and leaves all existing tables untouched.

CREATE TABLE IF NOT EXISTS user_integrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('nextcloud', 'google_drive')),
  base_url TEXT NOT NULL DEFAULT '',
  auth_type TEXT NOT NULL DEFAULT 'oauth2' CHECK(auth_type IN ('login_flow_v2', 'app_password', 'oauth2')),
  account_id TEXT NOT NULL DEFAULT '',
  login_name TEXT NOT NULL DEFAULT '',
  account_email TEXT NOT NULL DEFAULT '',
  account_name TEXT NOT NULL DEFAULT '',
  access_secret_enc TEXT DEFAULT NULL,
  refresh_secret_enc TEXT DEFAULT NULL,
  token_expires_at TEXT DEFAULT NULL,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'connected' CHECK(status IN ('connected', 'needs_reauth', 'error')),
  last_error TEXT NOT NULL DEFAULT '',
  last_checked_at TEXT DEFAULT NULL,
  connected_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_user_integrations_provider_account
  ON user_integrations(provider, base_url, account_id);

-- Short-lived single-use OAuth 2.0 PKCE states and Nextcloud Login Flow v2 poll handles.
CREATE TABLE IF NOT EXISTS integration_oauth_states (
  state_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('nextcloud', 'google_drive')),
  base_url TEXT NOT NULL DEFAULT '',
  redirect_uri TEXT NOT NULL DEFAULT '',
  payload_enc TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_integration_oauth_states_expires
  ON integration_oauth_states(expires_at);
CREATE INDEX IF NOT EXISTS idx_integration_oauth_states_user
  ON integration_oauth_states(user_id, provider);
