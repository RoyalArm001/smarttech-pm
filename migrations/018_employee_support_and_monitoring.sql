-- 018: Departments directory, internal employee support requests, integration health monitoring & history, and technical error logs.
-- Additive and non-destructive. Preserves all existing employees, integrations, tasks, files, and historical data.

CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  head_user_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE users ADD COLUMN department_id INTEGER DEFAULT NULL REFERENCES departments(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_users_department_id ON users(department_id);

ALTER TABLE user_integrations ADD COLUMN files_status TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE user_integrations ADD COLUMN talk_status TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE user_integrations ADD COLUMN last_attempt_at TEXT DEFAULT NULL;
ALTER TABLE user_integrations ADD COLUMN last_sync_at TEXT DEFAULT NULL;
ALTER TABLE user_integrations ADD COLUMN error_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_integrations ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_integrations ADD COLUMN next_retry_after TEXT DEFAULT NULL;

CREATE TABLE IF NOT EXISTS integration_monitoring_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  check_interval_seconds INTEGER NOT NULL DEFAULT 300 CHECK (check_interval_seconds BETWEEN 60 AND 86400),
  request_timeout_ms INTEGER NOT NULL DEFAULT 5000 CHECK (request_timeout_ms BETWEEN 1000 AND 30000),
  retry_backoff_seconds INTEGER NOT NULL DEFAULT 120 CHECK (retry_backoff_seconds BETWEEN 30 AND 86400),
  max_retries INTEGER NOT NULL DEFAULT 2 CHECK (max_retries BETWEEN 0 AND 10),
  notify_super_admin_on_failure INTEGER NOT NULL DEFAULT 1 CHECK (notify_super_admin_on_failure IN (0, 1)),
  incident_retention_days INTEGER NOT NULL DEFAULT 90 CHECK (incident_retention_days BETWEEN 7 AND 3650),
  updated_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO integration_monitoring_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS integration_connection_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('nextcloud', 'google_drive')),
  status TEXT NOT NULL CHECK (status IN ('connected', 'disconnected', 'needs_reauth', 'error', 'unknown')),
  files_ok INTEGER DEFAULT NULL,
  talk_ok INTEGER DEFAULT NULL,
  drive_ok INTEGER DEFAULT NULL,
  sanitized_error TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  checked_at TEXT NOT NULL DEFAULT (datetime('now')),
  succeeded_at TEXT DEFAULT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  trigger_source TEXT NOT NULL DEFAULT 'manual'
);

CREATE INDEX IF NOT EXISTS idx_ich_user_provider ON integration_connection_history(user_id, provider, checked_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_ich_checked_at ON integration_connection_history(checked_at);

CREATE TABLE IF NOT EXISTS support_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_code TEXT NOT NULL UNIQUE,
  employee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN (
    'technical_problem', 'system_error', 'nextcloud_problem', 'google_drive_problem',
    'access_permission', 'improvement_suggestion', 'general_request', 'other'
  )),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN (
    'new', 'under_review', 'in_progress', 'waiting_for_info', 'resolved', 'archived'
  )),
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  unread_by_admin INTEGER NOT NULL DEFAULT 1 CHECK (unread_by_admin IN (0, 1)),
  unread_by_employee INTEGER NOT NULL DEFAULT 0 CHECK (unread_by_employee IN (0, 1)),
  read_by_admin_at TEXT DEFAULT NULL,
  read_by_employee_at TEXT DEFAULT NULL,
  resolution_description TEXT NOT NULL DEFAULT '',
  resolved_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TEXT DEFAULT NULL,
  archived_at TEXT DEFAULT NULL,
  converted_task_id INTEGER DEFAULT NULL REFERENCES tasks(id) ON DELETE SET NULL,
  linked_incident_id INTEGER DEFAULT NULL,
  last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sr_employee_status ON support_requests(employee_id, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_sr_status_unread ON support_requests(status, unread_by_admin, id DESC);
CREATE INDEX IF NOT EXISTS idx_sr_category_priority ON support_requests(category, priority);
CREATE INDEX IF NOT EXISTS idx_sr_created ON support_requests(created_at);
CREATE INDEX IF NOT EXISTS idx_sr_resolved ON support_requests(resolved_at);

CREATE TABLE IF NOT EXISTS support_request_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL REFERENCES support_requests(id) ON DELETE CASCADE,
  author_user_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  message_type TEXT NOT NULL DEFAULT 'reply' CHECK (message_type IN ('reply', 'internal_note', 'status_change', 'system')),
  body TEXT NOT NULL DEFAULT '',
  progress_value INTEGER DEFAULT NULL,
  status_value TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_srm_request ON support_request_messages(request_id, id);

CREATE TABLE IF NOT EXISTS support_request_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL REFERENCES support_requests(id) ON DELETE CASCADE,
  message_id INTEGER DEFAULT NULL REFERENCES support_request_messages(id) ON DELETE SET NULL,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  uploaded_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sra_request ON support_request_attachments(request_id, id);
CREATE INDEX IF NOT EXISTS idx_sra_file ON support_request_attachments(file_id);

CREATE TABLE IF NOT EXISTS employee_incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_code TEXT NOT NULL UNIQUE,
  employee_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  component TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  sanitized_message TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  correlation_id TEXT NOT NULL DEFAULT '',
  occurrences INTEGER NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'investigating', 'in_progress', 'resolved', 'archived')),
  dedupe_key TEXT NOT NULL DEFAULT '',
  investigation_notes TEXT NOT NULL DEFAULT '',
  resolution_notes TEXT NOT NULL DEFAULT '',
  resolved_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TEXT DEFAULT NULL,
  converted_task_id INTEGER DEFAULT NULL REFERENCES tasks(id) ON DELETE SET NULL,
  linked_request_id INTEGER DEFAULT NULL REFERENCES support_requests(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ei_emp_status ON employee_incidents(employee_id, status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_ei_severity_status ON employee_incidents(severity, status);
CREATE INDEX IF NOT EXISTS idx_ei_component ON employee_incidents(component, category);
CREATE INDEX IF NOT EXISTS idx_ei_dedupe ON employee_incidents(dedupe_key, status);
CREATE INDEX IF NOT EXISTS idx_ei_last_seen ON employee_incidents(last_seen_at);
