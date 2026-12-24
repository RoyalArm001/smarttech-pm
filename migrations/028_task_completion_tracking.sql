-- 028: Explicit task completion tracking & 24-hour deadline time support (v2.1.2)
-- foreign_keys=OFF
-- Purely additive; preserves all historical migration checksums (001..027) and existing due_date records.
-- Rebuilds SQLite `tasks` table to relax legacy date-only GLOB CHECK so both YYYY-MM-DD (10 chars) and
-- YYYY-MM-DDTHH:mm (16 chars, 24-hour clock) deadlines are accepted alongside MySQL VARCHAR(20), and adds
-- nullable completed_at / completed_by columns.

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
  due_date TEXT CHECK (
    due_date IS NULL
    OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]'
  ),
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
  reminder_version INTEGER NOT NULL DEFAULT 1,
  created_source TEXT NOT NULL DEFAULT 'web',
  completed_at TEXT DEFAULT NULL,
  completed_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL
);

INSERT INTO tasks_new (
  id, project_id, title, description, status, priority, assignee_id, due_date, estimate, created_by,
  created_at, updated_at, workflow_type, approval_stage, manager_id, director_id,
  manager_approved_by, manager_approved_at, director_approved_by, director_approved_at,
  approval_note, checklist_total, checklist_done, reminder_version, created_source,
  completed_at, completed_by
)
SELECT
  id, project_id, title, description, status, priority, assignee_id, due_date, estimate, created_by,
  created_at, updated_at,
  COALESCE(workflow_type, 'task'), COALESCE(approval_stage, 'none'), manager_id, director_id,
  manager_approved_by, manager_approved_at, director_approved_by, director_approved_at,
  COALESCE(approval_note, ''), COALESCE(checklist_total, 0), COALESCE(checklist_done, 0),
  COALESCE(reminder_version, 1), COALESCE(created_source, 'web'),
  CASE WHEN status = 'done' THEN COALESCE(director_approved_at, updated_at) ELSE NULL END,
  CASE WHEN status = 'done' THEN director_approved_by ELSE NULL END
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
