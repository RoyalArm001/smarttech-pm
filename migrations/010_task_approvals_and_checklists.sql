-- 010: Office ticketing, task checklists, and two-stage approval pipeline (Manager -> Director)
ALTER TABLE tasks ADD COLUMN workflow_type TEXT NOT NULL DEFAULT 'task';
ALTER TABLE tasks ADD COLUMN approval_stage TEXT NOT NULL DEFAULT 'none';
ALTER TABLE tasks ADD COLUMN manager_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN director_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN manager_approved_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN manager_approved_at TEXT DEFAULT NULL;
ALTER TABLE tasks ADD COLUMN director_approved_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN director_approved_at TEXT DEFAULT NULL;
ALTER TABLE tasks ADD COLUMN approval_note TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN checklist_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN checklist_done INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_tasks_approval_stage ON tasks(approval_stage, manager_id, director_id);

CREATE TABLE IF NOT EXISTS task_checklist_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  checked_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  checked_at TEXT DEFAULT NULL,
  created_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_task_checklist_task ON task_checklist_items(task_id, position, id);
