-- 016: Preserve a local SmartTech PM file copy for external attachments.
-- Additive and non-destructive. Existing external links remain valid.

CREATE TABLE IF NOT EXISTS external_file_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL DEFAULT 'google_drive',
  remote_file_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  web_url TEXT NOT NULL,
  preview_url TEXT NOT NULL DEFAULT '',
  target_type TEXT NOT NULL,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  comment_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  doc_scope TEXT NOT NULL DEFAULT '',
  attached_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE external_file_links ADD COLUMN internal_file_id INTEGER DEFAULT NULL REFERENCES files(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_efl_internal_file ON external_file_links(internal_file_id);
