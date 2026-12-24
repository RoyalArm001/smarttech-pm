-- Additive migration 030: Personal Workspace Customization & Intelligent User Onboarding
-- Never modifies historical migration checksums (001..029).

CREATE TABLE IF NOT EXISTS user_workspace_backgrounds (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mime TEXT NOT NULL,
  data_b64 TEXT NOT NULL,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS user_onboarding_state (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'not_started' CHECK (status IN ('not_started', 'in_progress', 'completed', 'skipped')),
  current_step INTEGER NOT NULL DEFAULT 1,
  completed_steps_json TEXT NOT NULL DEFAULT '[]',
  skipped_steps_json TEXT NOT NULL DEFAULT '[]',
  seen_tours_json TEXT NOT NULL DEFAULT '[]',
  seen_features_json TEXT NOT NULL DEFAULT '[]',
  recommended_template TEXT NOT NULL DEFAULT 'standard',
  started_at TEXT DEFAULT NULL,
  completed_at TEXT DEFAULT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS workspace_admin_defaults (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  onboarding_enabled INTEGER NOT NULL DEFAULT 1 CHECK (onboarding_enabled IN (0, 1)),
  role_templates_json TEXT NOT NULL DEFAULT '{}',
  default_visible_sections_json TEXT NOT NULL DEFAULT '[]',
  enabled_backgrounds_json TEXT NOT NULL DEFAULT '[]',
  onboarding_steps_json TEXT NOT NULL DEFAULT '[]',
  mandatory_steps_json TEXT NOT NULL DEFAULT '[]',
  feature_hints_version INTEGER NOT NULL DEFAULT 1,
  updated_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO workspace_admin_defaults (id) VALUES (1);

-- Do not ambush existing employees upgrading from v2.1.6 with the new-employee onboarding wizard.
-- Only newly registered employees created after migration 030 start with 'not_started'.
INSERT OR IGNORE INTO user_onboarding_state (user_id, status, current_step, recommended_template)
SELECT id, 'skipped', 1,
  CASE access
    WHEN 'super_admin' THEN 'management'
    WHEN 'admin' THEN 'management'
    WHEN 'manager' THEN 'project_management'
    WHEN 'hr' THEN 'standard'
    ELSE 'employee'
  END
FROM users;
