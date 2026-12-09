-- 006: Dual Database Architecture settings & Employee Work Hours (work_logs)

CREATE TABLE IF NOT EXISTS system_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  db_mode TEXT NOT NULL DEFAULT 'sqlite_only' CHECK (db_mode IN ('sqlite_only', 'dual_mysql')),
  mysql_host TEXT NOT NULL DEFAULT '',
  mysql_port INTEGER NOT NULL DEFAULT 3306 CHECK (mysql_port BETWEEN 1 AND 65535),
  mysql_database TEXT NOT NULL DEFAULT '',
  mysql_user TEXT NOT NULL DEFAULT '',
  mysql_password_enc TEXT NOT NULL DEFAULT '',
  mysql_ssl_ca TEXT NOT NULL DEFAULT '',
  mysql_server_version TEXT NOT NULL DEFAULT '',
  mysql_initialized_at TEXT,
  mysql_schema_version TEXT NOT NULL DEFAULT '',
  last_migrated_at TEXT,
  last_migration_summary TEXT NOT NULL DEFAULT '',
  setup_completed_at TEXT,
  setup_locked INTEGER NOT NULL DEFAULT 0 CHECK (setup_locked IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO system_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS work_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_date TEXT NOT NULL CHECK (work_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  hours REAL NOT NULL CHECK (hours > 0 AND hours <= 24),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  billable INTEGER NOT NULL DEFAULT 1 CHECK (billable IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_work_logs_user_date ON work_logs(user_id, work_date);
CREATE INDEX IF NOT EXISTS idx_work_logs_project_date ON work_logs(project_id, work_date);
CREATE INDEX IF NOT EXISTS idx_work_logs_task ON work_logs(task_id);
