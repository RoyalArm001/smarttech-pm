-- 029: Intelligent task lifecycle, independent participant progress, submissions & attachment metadata (v2.1.5)
-- Purely additive; preserves all historical migration checksums (001..028), tasks, permissions, deadlines, comments, and attachments.

ALTER TABLE tasks ADD COLUMN instructions TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN workflow_status TEXT NOT NULL DEFAULT 'assigned' CHECK (
  workflow_status IN ('assigned', 'in_progress', 'submitted', 'under_review', 'revision_required', 'completed', 'archived')
);
ALTER TABLE tasks ADD COLUMN reviewer_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN started_at TEXT DEFAULT NULL;
ALTER TABLE tasks ADD COLUMN submitted_at TEXT DEFAULT NULL;
ALTER TABLE tasks ADD COLUMN archived_at TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_tasks_workflow_status ON tasks(workflow_status);
CREATE INDEX IF NOT EXISTS idx_tasks_reviewer ON tasks(reviewer_id);

UPDATE tasks SET workflow_status = CASE
  WHEN status = 'cancelled' THEN 'archived'
  WHEN status = 'done' OR approval_stage = 'approved' THEN 'completed'
  WHEN approval_stage = 'rejected' THEN 'revision_required'
  WHEN status = 'review' OR approval_stage IN ('manager_review', 'director_review') THEN 'under_review'
  WHEN status = 'progress' THEN 'in_progress'
  ELSE 'assigned'
END;

UPDATE tasks SET archived_at = COALESCE(updated_at, datetime('now'))
WHERE status = 'cancelled' AND archived_at IS NULL;

CREATE TABLE IF NOT EXISTS task_participant_progress (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'assignee' CHECK (role IN ('assignee', 'coassignee')),
  status TEXT NOT NULL DEFAULT 'not_started' CHECK (
    status IN ('not_started', 'in_progress', 'submitted', 'revision_required', 'accepted')
  ),
  started_at TEXT DEFAULT NULL,
  submitted_at TEXT DEFAULT NULL,
  reviewed_at TEXT DEFAULT NULL,
  reviewed_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  draft_note TEXT NOT NULL DEFAULT '',
  submission_note TEXT NOT NULL DEFAULT '',
  revision_note TEXT NOT NULL DEFAULT '',
  revision_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (task_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_tpp_user_status ON task_participant_progress(user_id, status);
CREATE INDEX IF NOT EXISTS idx_tpp_task_status ON task_participant_progress(task_id, status);

INSERT OR IGNORE INTO task_participant_progress (task_id, user_id, role, status, started_at, updated_at)
SELECT t.id, t.assignee_id, 'assignee',
       CASE
         WHEN t.status = 'done' OR t.approval_stage = 'approved' THEN 'accepted'
         WHEN t.approval_stage = 'rejected' THEN 'revision_required'
         WHEN t.status = 'review' THEN 'submitted'
         WHEN t.status = 'progress' THEN 'in_progress'
         ELSE 'not_started'
       END,
       CASE WHEN t.status IN ('progress', 'review', 'done') THEN t.updated_at ELSE NULL END,
       COALESCE(t.updated_at, datetime('now'))
FROM tasks t
WHERE t.assignee_id IS NOT NULL;

INSERT OR IGNORE INTO task_participant_progress (task_id, user_id, role, status, started_at, updated_at)
SELECT tm.task_id, tm.user_id, 'coassignee',
       CASE
         WHEN t.status = 'done' OR t.approval_stage = 'approved' THEN 'accepted'
         WHEN t.approval_stage = 'rejected' THEN 'revision_required'
         WHEN t.status = 'review' THEN 'submitted'
         WHEN t.status = 'progress' THEN 'in_progress'
         ELSE 'not_started'
       END,
       CASE WHEN t.status IN ('progress', 'review', 'done') THEN t.updated_at ELSE NULL END,
       COALESCE(t.updated_at, datetime('now'))
FROM task_members tm
JOIN tasks t ON t.id = tm.task_id
WHERE tm.role = 'coassignee' AND tm.user_id <> COALESCE(t.assignee_id, -1);

CREATE TABLE IF NOT EXISTS task_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  submission_number INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (
    status IN ('submitted', 'under_review', 'revision_required', 'accepted')
  ),
  note TEXT NOT NULL DEFAULT '',
  file_ids_json TEXT NOT NULL DEFAULT '[]',
  link_ids_json TEXT NOT NULL DEFAULT '[]',
  reviewer_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  review_note TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT DEFAULT NULL,
  submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at TEXT DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_tsub_task ON task_submissions(task_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_tsub_user ON task_submissions(task_id, user_id, submission_number DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tsub_idempotency ON task_submissions(task_id, user_id, idempotency_key);

CREATE TABLE IF NOT EXISTS task_attachment_meta (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('direct', 'platform', 'nextcloud', 'google_drive')),
  file_id INTEGER DEFAULT NULL,
  link_id INTEGER DEFAULT NULL,
  uploader_user_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  submission_id INTEGER DEFAULT NULL REFERENCES task_submissions(id) ON DELETE SET NULL,
  category TEXT NOT NULL DEFAULT 'reference' CHECK (category IN ('reference', 'result', 'reviewer', 'revision')),
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tatt_meta_task ON task_attachment_meta(task_id, uploader_user_id);
CREATE INDEX IF NOT EXISTS idx_tatt_meta_cat ON task_attachment_meta(task_id, category);
CREATE INDEX IF NOT EXISTS idx_tatt_meta_file ON task_attachment_meta(task_id, source_type, file_id);
CREATE INDEX IF NOT EXISTS idx_tatt_meta_link ON task_attachment_meta(task_id, source_type, link_id);

CREATE TABLE IF NOT EXISTS task_workflow_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  actor_user_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  target_user_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  submission_id INTEGER DEFAULT NULL REFERENCES task_submissions(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  from_status TEXT NOT NULL DEFAULT '',
  to_status TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_twe_task ON task_workflow_events(task_id, id DESC);
