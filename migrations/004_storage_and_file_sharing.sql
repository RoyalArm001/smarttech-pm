-- 004_storage_and_file_sharing.sql
-- Employee file sharing, folders, task attachments, SHA-256 blob deduplication with ref counting,
-- per-user & global quotas, concurrent upload reservations, transfer volume tracking, and storage alerts.

CREATE TABLE IF NOT EXISTS storage_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  default_max_storage_bytes INTEGER NOT NULL DEFAULT 524288000 CHECK (default_max_storage_bytes > 0),
  default_max_file_bytes INTEGER NOT NULL DEFAULT 52428800 CHECK (default_max_file_bytes > 0),
  default_daily_upload_bytes INTEGER NOT NULL DEFAULT 209715200 CHECK (default_daily_upload_bytes > 0),
  default_daily_download_bytes INTEGER NOT NULL DEFAULT 524288000 CHECK (default_daily_download_bytes > 0),
  default_allowed_extensions TEXT NOT NULL DEFAULT '.pdf,.png,.jpg,.jpeg,.webp,.txt,.docx,.xlsx,.csv,.zip',
  default_retention_days INTEGER NOT NULL DEFAULT 0 CHECK (default_retention_days >= 0),
  hosting_quota_bytes INTEGER CHECK (hosting_quota_bytes IS NULL OR hosting_quota_bytes > 0),
  warn_pct INTEGER NOT NULL DEFAULT 70 CHECK (warn_pct >= 10 AND warn_pct < notify_pct),
  notify_pct INTEGER NOT NULL DEFAULT 80 CHECK (notify_pct > warn_pct AND notify_pct < block_upload_pct),
  block_upload_pct INTEGER NOT NULL DEFAULT 90 CHECK (block_upload_pct > notify_pct AND block_upload_pct < critical_pct),
  critical_pct INTEGER NOT NULL DEFAULT 95 CHECK (critical_pct > block_upload_pct AND critical_pct <= 99),
  max_concurrent_transfers INTEGER NOT NULL DEFAULT 4 CHECK (max_concurrent_transfers >= 1 AND max_concurrent_transfers <= 50),
  temp_ttl_hours INTEGER NOT NULL DEFAULT 12 CHECK (temp_ttl_hours >= 1 AND temp_ttl_hours <= 720),
  trash_retention_days INTEGER NOT NULL DEFAULT 30 CHECK (trash_retention_days >= 1 AND trash_retention_days <= 3650),
  log_retention_days INTEGER NOT NULL DEFAULT 30 CHECK (log_retention_days >= 1 AND log_retention_days <= 3650),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO storage_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS user_storage_quotas (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  max_storage_bytes INTEGER CHECK (max_storage_bytes IS NULL OR max_storage_bytes > 0),
  max_file_bytes INTEGER CHECK (max_file_bytes IS NULL OR max_file_bytes > 0),
  daily_upload_bytes INTEGER CHECK (daily_upload_bytes IS NULL OR daily_upload_bytes > 0),
  daily_download_bytes INTEGER CHECK (daily_download_bytes IS NULL OR daily_download_bytes > 0),
  allowed_extensions TEXT,
  can_upload INTEGER NOT NULL DEFAULT 1 CHECK (can_upload IN (0, 1)),
  can_download INTEGER NOT NULL DEFAULT 1 CHECK (can_download IN (0, 1)),
  retention_days INTEGER CHECK (retention_days IS NULL OR retention_days >= 0),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 120),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_unique_name
  ON folders(owner_id, COALESCE(parent_id, 0), lower(trim(name)));
CREATE INDEX IF NOT EXISTS idx_folders_owner ON folders(owner_id);

CREATE TABLE IF NOT EXISTS file_blobs (
  sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64),
  stored_name TEXT NOT NULL UNIQUE,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  encrypted_bytes INTEGER NOT NULL CHECK (encrypted_bytes > 0),
  ref_count INTEGER NOT NULL DEFAULT 0 CHECK (ref_count >= 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid TEXT NOT NULL UNIQUE,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
  task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  blob_sha256 TEXT NOT NULL REFERENCES file_blobs(sha256),
  original_name TEXT NOT NULL CHECK (length(trim(original_name)) > 0 AND length(original_name) <= 255),
  mime_type TEXT NOT NULL,
  ext TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'trashed')),
  trashed_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_files_owner_status ON files(owner_id, status);
CREATE INDEX IF NOT EXISTS idx_files_folder ON files(folder_id);
CREATE INDEX IF NOT EXISTS idx_files_task ON files(task_id);
CREATE INDEX IF NOT EXISTS idx_files_blob ON files(blob_sha256);
CREATE INDEX IF NOT EXISTS idx_files_expires ON files(expires_at);

CREATE TABLE IF NOT EXISTS file_shares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  shared_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shared_with INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission TEXT NOT NULL DEFAULT 'download' CHECK (permission IN ('view', 'download')),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_file_shares_uniq ON file_shares(file_id, shared_with);
CREATE INDEX IF NOT EXISTS idx_file_shares_target ON file_shares(shared_with);

CREATE TABLE IF NOT EXISTS file_transfer_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  direction TEXT NOT NULL CHECK (direction IN ('upload', 'download')),
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  status TEXT NOT NULL CHECK (status IN ('started', 'completed', 'failed', 'blocked')),
  error_reason TEXT,
  ip_address TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_transfer_user_dir_ts ON file_transfer_logs(user_id, direction, created_at);
CREATE INDEX IF NOT EXISTS idx_transfer_ts ON file_transfer_logs(created_at);

CREATE TABLE IF NOT EXISTS upload_reservations (
  reservation_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes >= 0),
  temp_path TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_upload_res_user ON upload_reservations(user_id, expires_at);

CREATE TABLE IF NOT EXISTS storage_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL CHECK (level IN ('ok', 'warning', 'admin_notify', 'upload_blocked', 'critical')),
  used_pct REAL NOT NULL,
  message TEXT NOT NULL,
  acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
