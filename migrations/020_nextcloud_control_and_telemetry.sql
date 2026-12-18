-- SmartTech PM — Migration 020: Centralized Nextcloud Control Center, Distributed Governor State & Request Telemetry
-- Additive, idempotent SQLite backup/recovery schema matching MySQL/MariaDB schema 020.

CREATE TABLE IF NOT EXISTS nextcloud_control_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  operating_mode TEXT NOT NULL DEFAULT 'balanced' CHECK (operating_mode IN ('manual', 'balanced', 'automatic')),
  pause_background INTEGER NOT NULL DEFAULT 0 CHECK (pause_background IN (0, 1)),
  suspend_all INTEGER NOT NULL DEFAULT 0 CHECK (suspend_all IN (0, 1)),
  emergency_reason TEXT NOT NULL DEFAULT '',
  emergency_updated_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  emergency_updated_at TEXT DEFAULT NULL,
  auto_connect_enabled INTEGER NOT NULL DEFAULT 1 CHECK (auto_connect_enabled IN (0, 1)),
  auto_auth_verify_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auto_auth_verify_enabled IN (0, 1)),
  background_monitoring_enabled INTEGER NOT NULL DEFAULT 1 CHECK (background_monitoring_enabled IN (0, 1)),
  auto_reconnect_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auto_reconnect_enabled IN (0, 1)),
  files_background_sync_enabled INTEGER NOT NULL DEFAULT 0 CHECK (files_background_sync_enabled IN (0, 1)),
  talk_background_polling_enabled INTEGER NOT NULL DEFAULT 0 CHECK (talk_background_polling_enabled IN (0, 1)),
  unread_polling_enabled INTEGER NOT NULL DEFAULT 0 CHECK (unread_polling_enabled IN (0, 1)),
  auto_incident_recovery_enabled INTEGER NOT NULL DEFAULT 1 CHECK (auto_incident_recovery_enabled IN (0, 1)),
  scheduled_verification_enabled INTEGER NOT NULL DEFAULT 1 CHECK (scheduled_verification_enabled IN (0, 1)),
  global_rpm_limit INTEGER NOT NULL DEFAULT 120 CHECK (global_rpm_limit BETWEEN 5 AND 600),
  per_user_rpm_limit INTEGER NOT NULL DEFAULT 30 CHECK (per_user_rpm_limit BETWEEN 2 AND 120),
  max_concurrent_requests INTEGER NOT NULL DEFAULT 3 CHECK (max_concurrent_requests BETWEEN 1 AND 20),
  monitoring_interval_seconds INTEGER NOT NULL DEFAULT 3600 CHECK (monitoring_interval_seconds BETWEEN 300 AND 86400),
  talk_poll_interval_seconds INTEGER NOT NULL DEFAULT 20 CHECK (talk_poll_interval_seconds BETWEEN 5 AND 300),
  files_refresh_interval_seconds INTEGER NOT NULL DEFAULT 60 CHECK (files_refresh_interval_seconds BETWEEN 15 AND 3600),
  request_timeout_ms INTEGER NOT NULL DEFAULT 10000 CHECK (request_timeout_ms BETWEEN 2000 AND 60000),
  retry_interval_seconds INTEGER NOT NULL DEFAULT 120 CHECK (retry_interval_seconds BETWEEN 15 AND 86400),
  max_retry_attempts INTEGER NOT NULL DEFAULT 1 CHECK (max_retry_attempts BETWEEN 0 AND 5),
  rate_limit_cooldown_seconds INTEGER NOT NULL DEFAULT 60 CHECK (rate_limit_cooldown_seconds BETWEEN 10 AND 3600),
  circuit_breaker_recovery_seconds INTEGER NOT NULL DEFAULT 60 CHECK (circuit_breaker_recovery_seconds BETWEEN 15 AND 3600),
  high_latency_threshold_ms INTEGER NOT NULL DEFAULT 4000 CHECK (high_latency_threshold_ms BETWEEN 1000 AND 30000),
  updated_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO nextcloud_control_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS nextcloud_runtime_state (
  installation_key TEXT PRIMARY KEY,
  cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
  cooldown_reason TEXT NOT NULL DEFAULT '',
  rate_limit_hits INTEGER NOT NULL DEFAULT 0,
  circuit_state TEXT NOT NULL DEFAULT 'closed' CHECK (circuit_state IN ('closed', 'open', 'half_open')),
  circuit_open_until_ms INTEGER NOT NULL DEFAULT 0,
  circuit_failures INTEGER NOT NULL DEFAULT 0,
  half_open_probe_in_flight INTEGER NOT NULL DEFAULT 0 CHECK (half_open_probe_in_flight IN (0, 1)),
  half_open_probe_started_ms INTEGER NOT NULL DEFAULT 0,
  adaptive_bg_suspended_until_ms INTEGER NOT NULL DEFAULT 0,
  adaptive_reason TEXT NOT NULL DEFAULT '',
  high_latency_streak INTEGER NOT NULL DEFAULT 0,
  last_success_at TEXT DEFAULT NULL,
  last_failure_at TEXT DEFAULT NULL,
  last_failure_code TEXT NOT NULL DEFAULT '',
  last_latency_ms INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS nextcloud_rate_buckets (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_nc_rate_window ON nextcloud_rate_buckets(window_start);

CREATE TABLE IF NOT EXISTS nextcloud_request_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket_granularity TEXT NOT NULL DEFAULT 'minute' CHECK (bucket_granularity IN ('minute', 'hour')),
  bucket_start TEXT NOT NULL,
  installation_key TEXT NOT NULL DEFAULT '',
  component TEXT NOT NULL DEFAULT 'nextcloud',
  trigger_mode TEXT NOT NULL DEFAULT 'interactive' CHECK (trigger_mode IN ('interactive', 'background')),
  employee_id INTEGER NOT NULL DEFAULT 0,
  total_requests INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  status_2xx INTEGER NOT NULL DEFAULT 0,
  status_3xx INTEGER NOT NULL DEFAULT 0,
  status_401 INTEGER NOT NULL DEFAULT 0,
  status_403 INTEGER NOT NULL DEFAULT 0,
  status_404 INTEGER NOT NULL DEFAULT 0,
  status_429 INTEGER NOT NULL DEFAULT 0,
  status_5xx INTEGER NOT NULL DEFAULT 0,
  timeout_count INTEGER NOT NULL DEFAULT 0,
  deduped_count INTEGER NOT NULL DEFAULT 0,
  rate_limited_count INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  blocked_count INTEGER NOT NULL DEFAULT 0,
  total_latency_ms INTEGER NOT NULL DEFAULT 0,
  latency_samples INTEGER NOT NULL DEFAULT 0,
  UNIQUE(bucket_granularity, bucket_start, installation_key, component, trigger_mode, employee_id)
);

CREATE INDEX IF NOT EXISTS idx_nc_metric_time ON nextcloud_request_metrics(bucket_granularity, bucket_start);
CREATE INDEX IF NOT EXISTS idx_nc_metric_comp ON nextcloud_request_metrics(bucket_granularity, component, bucket_start);
CREATE INDEX IF NOT EXISTS idx_nc_metric_emp ON nextcloud_request_metrics(bucket_granularity, employee_id, bucket_start);
