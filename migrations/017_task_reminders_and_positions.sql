-- 017: Automatic task deadline reminders/escalation and configurable employee job positions & hierarchy.
-- Additive and non-destructive. Preserves all existing employees, roles, tasks, and historical titles.
-- PRAGMA foreign_keys=OFF

CREATE TABLE IF NOT EXISTS job_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  department TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE users ADD COLUMN position_id INTEGER DEFAULT NULL REFERENCES job_positions(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN department TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN manager_id INTEGER DEFAULT NULL;
ALTER TABLE users ADD COLUMN director_id INTEGER DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_users_position ON users(position_id);
CREATE INDEX IF NOT EXISTS idx_users_manager ON users(manager_id);
CREATE INDEX IF NOT EXISTS idx_users_director ON users(director_id);

-- Allow 'cancelled' status in SQLite tasks table alongside reminder_version while preserving every column, trigger & FK
DROP TRIGGER IF EXISTS trg_task_members_no_assignee_ins;
DROP TRIGGER IF EXISTS trg_tasks_clean_assignee_member;
CREATE TABLE tasks_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) > 0 AND length(title) <= 200),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 10000),
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'progress', 'review', 'done', 'cancelled')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  due_date TEXT CHECK (due_date IS NULL OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  estimate REAL CHECK (estimate IS NULL OR estimate >= 0),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  workflow_type TEXT NOT NULL DEFAULT 'task',
  approval_stage TEXT NOT NULL DEFAULT 'none',
  manager_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  director_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  manager_approved_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  manager_approved_at TEXT DEFAULT NULL,
  director_approved_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  director_approved_at TEXT DEFAULT NULL,
  approval_note TEXT NOT NULL DEFAULT '',
  checklist_total INTEGER NOT NULL DEFAULT 0,
  checklist_done INTEGER NOT NULL DEFAULT 0,
  reminder_version INTEGER NOT NULL DEFAULT 1
);

INSERT INTO tasks_new (
  id, project_id, title, description, status, priority, assignee_id, due_date, estimate, created_by,
  created_at, updated_at, workflow_type, approval_stage, manager_id, director_id,
  manager_approved_by, manager_approved_at, director_approved_by, director_approved_at,
  approval_note, checklist_total, checklist_done, reminder_version
)
SELECT
  id, project_id, title, description, status, priority, assignee_id, due_date, estimate, created_by,
  created_at, updated_at,
  COALESCE(workflow_type, 'task'), COALESCE(approval_stage, 'none'), manager_id, director_id,
  manager_approved_by, manager_approved_at, director_approved_by, director_approved_at,
  COALESCE(approval_note, ''), COALESCE(checklist_total, 0), COALESCE(checklist_done, 0), 1
FROM tasks;

DROP TABLE tasks;
ALTER TABLE tasks_new RENAME TO tasks;

CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status_due ON tasks(status, due_date);
CREATE INDEX IF NOT EXISTS idx_tasks_created_by ON tasks(created_by);
CREATE INDEX IF NOT EXISTS idx_tasks_approval_stage ON tasks(approval_stage, manager_id, director_id);

CREATE TRIGGER trg_task_members_no_assignee_ins
BEFORE INSERT ON task_members
BEGIN
  DELETE FROM task_members WHERE task_id = NEW.task_id AND user_id = NEW.user_id;
  SELECT RAISE(ABORT, 'Assignee cannot also be coassignee or watcher')
  WHERE EXISTS (SELECT 1 FROM tasks WHERE id = NEW.task_id AND assignee_id = NEW.user_id);
END;

CREATE TRIGGER trg_tasks_clean_assignee_member
AFTER UPDATE OF assignee_id ON tasks
WHEN NEW.assignee_id IS NOT NULL
BEGIN
  DELETE FROM task_members WHERE task_id = NEW.id AND user_id = NEW.assignee_id;
END;

ALTER TABLE notification_preferences ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS reminder_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  timezone TEXT NOT NULL DEFAULT 'Asia/Yerevan',
  intervals_hours_json TEXT NOT NULL DEFAULT '[48,24]',
  notify_due_today INTEGER NOT NULL DEFAULT 1 CHECK (notify_due_today IN (0, 1)),
  notify_overdue_daily INTEGER NOT NULL DEFAULT 1 CHECK (notify_overdue_daily IN (0, 1)),
  notify_manager_on_due INTEGER NOT NULL DEFAULT 1 CHECK (notify_manager_on_due IN (0, 1)),
  notify_director_on_overdue INTEGER NOT NULL DEFAULT 1 CHECK (notify_director_on_overdue IN (0, 1)),
  notify_creator_on_overdue INTEGER NOT NULL DEFAULT 1 CHECK (notify_creator_on_overdue IN (0, 1)),
  escalation_user_ids_json TEXT NOT NULL DEFAULT '[]',
  channel_in_app INTEGER NOT NULL DEFAULT 1 CHECK (channel_in_app IN (0, 1)),
  channel_push INTEGER NOT NULL DEFAULT 1 CHECK (channel_push IN (0, 1)),
  channel_email INTEGER NOT NULL DEFAULT 1 CHECK (channel_email IN (0, 1)),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO reminder_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS task_reminder_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  stage_key TEXT NOT NULL,
  due_date TEXT NOT NULL,
  reminder_version INTEGER NOT NULL DEFAULT 1,
  assignee_scope TEXT NOT NULL DEFAULT '',
  recipient_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_role TEXT NOT NULL,
  channels_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'sent',
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(task_id, stage_key, due_date, reminder_version, recipient_user_id, assignee_scope)
);

CREATE INDEX IF NOT EXISTS idx_trl_task ON task_reminder_logs(task_id, sent_at);
CREATE INDEX IF NOT EXISTS idx_trl_recipient ON task_reminder_logs(recipient_user_id, sent_at);
