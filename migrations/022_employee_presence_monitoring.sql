-- Migration 022: Real-Time Employee Presence Monitoring (v1.10.9)
-- Purely additive; preserves all historical migration checksums (001..021) and encrypted SQLite backup/restore compatibility.

CREATE TABLE IF NOT EXISTS presence_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1,
  heartbeat_interval_seconds INTEGER NOT NULL DEFAULT 60,
  away_timeout_seconds INTEGER NOT NULL DEFAULT 300,
  offline_timeout_seconds INTEGER NOT NULL DEFAULT 180,
  dashboard_refresh_seconds INTEGER NOT NULL DEFAULT 30,
  history_retention_days INTEGER NOT NULL DEFAULT 30,
  visibility_mode TEXT NOT NULL DEFAULT 'all_authenticated',
  updated_by INTEGER DEFAULT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO presence_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS employee_presence (
  user_id INTEGER PRIMARY KEY,
  last_login_at INTEGER DEFAULT NULL,
  last_heartbeat_at INTEGER DEFAULT NULL,
  last_activity_at INTEGER DEFAULT NULL,
  last_online_at INTEGER DEFAULT NULL,
  disconnected_at INTEGER DEFAULT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_emp_presence_hb ON employee_presence(last_heartbeat_at);
CREATE INDEX IF NOT EXISTS idx_emp_presence_act ON employee_presence(last_activity_at);
CREATE INDEX IF NOT EXISTS idx_emp_presence_login ON employee_presence(last_login_at);

CREATE TABLE IF NOT EXISTS employee_presence_sessions (
  session_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'web',
  device_label TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  last_heartbeat_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  is_away INTEGER NOT NULL DEFAULT 0,
  ended_at INTEGER DEFAULT NULL,
  end_reason TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_emp_pres_sess_user ON employee_presence_sessions(user_id, ended_at, last_heartbeat_at);
CREATE INDEX IF NOT EXISTS idx_emp_pres_sess_active ON employee_presence_sessions(ended_at, last_heartbeat_at);
