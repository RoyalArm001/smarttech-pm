-- 013: Project suggestions & discussions (additive, non-destructive).
-- The live database is MySQL/MariaDB (tables in src/mysql-schema.mjs). This SQLite form is used only by the
-- encrypted SQLite recovery snapshot (src/sqlite-backup.mjs), so a snapshot carries these rows losslessly.
-- No existing table or row is changed.

CREATE TABLE IF NOT EXISTS project_discussions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'suggestion' CHECK (kind IN ('suggestion', 'discussion')),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'under_review', 'accepted', 'rejected', 'implemented', 'open', 'closed')),
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  converted_task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  mentions_json TEXT DEFAULT '[]',
  reply_count INTEGER NOT NULL DEFAULT 0,
  last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pdis_project ON project_discussions(project_id, last_activity_at);

CREATE TABLE IF NOT EXISTS project_discussion_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discussion_id INTEGER NOT NULL REFERENCES project_discussions(id) ON DELETE CASCADE,
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  mentions_json TEXT DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pdr_discussion ON project_discussion_replies(discussion_id, id);

CREATE TABLE IF NOT EXISTS project_discussion_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discussion_id INTEGER NOT NULL REFERENCES project_discussions(id) ON DELETE CASCADE,
  reply_id INTEGER REFERENCES project_discussion_replies(id) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pda_discussion ON project_discussion_attachments(discussion_id);
CREATE INDEX IF NOT EXISTS idx_pda_file ON project_discussion_attachments(file_id);

-- Status history: who changed what and when (never rewritten).
CREATE TABLE IF NOT EXISTS project_discussion_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discussion_id INTEGER NOT NULL REFERENCES project_discussions(id) ON DELETE CASCADE,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  event TEXT NOT NULL CHECK (event IN ('created', 'status', 'converted')),
  from_status TEXT,
  to_status TEXT,
  task_id INTEGER,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pde_discussion ON project_discussion_events(discussion_id, id);
