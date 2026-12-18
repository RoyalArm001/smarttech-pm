-- Migration 021: Automated System Diagnostics, Pre/Post-Update Baselines, Self-Healing & Resource Protection (v1.10.8)
-- Purely additive; preserves all historical migration checksums (001..020) and encrypted backup/restore compatibility.

CREATE TABLE IF NOT EXISTS diagnostic_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  pre_update_enabled INTEGER NOT NULL DEFAULT 1,
  post_update_enabled INTEGER NOT NULL DEFAULT 1,
  scheduled_local_enabled INTEGER NOT NULL DEFAULT 1,
  employee_integrity_enabled INTEGER NOT NULL DEFAULT 1,
  external_verification_enabled INTEGER NOT NULL DEFAULT 0,
  auto_recovery_enabled INTEGER NOT NULL DEFAULT 1,
  background_monitoring_enabled INTEGER NOT NULL DEFAULT 1,
  critical_notifications_enabled INTEGER NOT NULL DEFAULT 1,
  pause_background_diagnostics INTEGER NOT NULL DEFAULT 0,
  emergency_integration_suspension INTEGER NOT NULL DEFAULT 0,
  diagnostic_interval_seconds INTEGER NOT NULL DEFAULT 3600,
  max_concurrent_jobs INTEGER NOT NULL DEFAULT 2,
  max_retry_attempts INTEGER NOT NULL DEFAULT 2,
  external_request_budget INTEGER NOT NULL DEFAULT 10,
  history_retention_days INTEGER NOT NULL DEFAULT 90,
  cpu_pressure_threshold_pct INTEGER NOT NULL DEFAULT 85,
  memory_pressure_threshold_pct INTEGER NOT NULL DEFAULT 85,
  db_latency_threshold_ms INTEGER NOT NULL DEFAULT 500,
  app_latency_threshold_ms INTEGER NOT NULL DEFAULT 1500,
  min_free_disk_mb INTEGER NOT NULL DEFAULT 256,
  max_queue_size INTEGER NOT NULL DEFAULT 20,
  updated_by INTEGER DEFAULT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO diagnostic_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS diagnostic_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_uuid TEXT NOT NULL UNIQUE,
  run_kind TEXT NOT NULL DEFAULT 'local',
  trigger_source TEXT NOT NULL DEFAULT 'manual',
  app_version TEXT NOT NULL DEFAULT '',
  schema_version TEXT NOT NULL DEFAULT '',
  overall_status TEXT NOT NULL DEFAULT 'not_verified',
  target_employee_id INTEGER DEFAULT NULL,
  target_component TEXT NOT NULL DEFAULT '',
  checked_components_json TEXT NOT NULL DEFAULT '[]',
  passed_count INTEGER NOT NULL DEFAULT 0,
  warning_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  recovery_count INTEGER NOT NULL DEFAULT 0,
  outbound_requests_count INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT DEFAULT NULL,
  created_by INTEGER DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_diag_runs_started ON diagnostic_runs(started_at);
CREATE INDEX IF NOT EXISTS idx_diag_runs_kind_started ON diagnostic_runs(run_kind, started_at);
CREATE INDEX IF NOT EXISTS idx_diag_runs_status ON diagnostic_runs(overall_status, started_at);
CREATE INDEX IF NOT EXISTS idx_diag_runs_version ON diagnostic_runs(app_version);
CREATE INDEX IF NOT EXISTS idx_diag_runs_employee ON diagnostic_runs(target_employee_id);

CREATE TABLE IF NOT EXISTS update_diagnostic_baselines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  baseline_uuid TEXT NOT NULL UNIQUE,
  job_id INTEGER DEFAULT NULL,
  from_version TEXT NOT NULL DEFAULT '',
  to_version TEXT NOT NULL DEFAULT '',
  schema_before TEXT NOT NULL DEFAULT '',
  schema_after TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pre_only',
  key_fingerprint_before TEXT NOT NULL DEFAULT '',
  key_fingerprint_after TEXT NOT NULL DEFAULT '',
  backup_id TEXT NOT NULL DEFAULT '',
  backup_verified INTEGER NOT NULL DEFAULT 0,
  pre_run_uuid TEXT NOT NULL DEFAULT '',
  post_run_uuid TEXT NOT NULL DEFAULT '',
  pre_snapshot_json TEXT NOT NULL DEFAULT '{}',
  post_snapshot_json TEXT NOT NULL DEFAULT '{}',
  comparison_json TEXT NOT NULL DEFAULT '{}',
  rollback_available INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_update_diag_created ON update_diagnostic_baselines(created_at);
CREATE INDEX IF NOT EXISTS idx_update_diag_status ON update_diagnostic_baselines(status, created_at);

CREATE TABLE IF NOT EXISTS diagnostic_recovery_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action_uuid TEXT NOT NULL UNIQUE,
  run_uuid TEXT NOT NULL DEFAULT '',
  action_type TEXT NOT NULL DEFAULT '',
  target_component TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  idempotency_key TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_diag_recovery_run ON diagnostic_recovery_actions(run_uuid);
CREATE INDEX IF NOT EXISTS idx_diag_recovery_created ON diagnostic_recovery_actions(created_at);
CREATE INDEX IF NOT EXISTS idx_diag_recovery_idem ON diagnostic_recovery_actions(idempotency_key);
