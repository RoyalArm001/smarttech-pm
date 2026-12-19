CREATE TABLE IF NOT EXISTS mcp_employee_permissions (
 user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
 policy_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (policy_mode IN ('inherit','allow','deny')),
 allowed_scopes_json TEXT,
 updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
 updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
