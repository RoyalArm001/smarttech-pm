-- 027: Recurring tasks schedules & atomic occurrence deduplication log (v2.1.1)
-- Purely additive; preserves all historical migration checksums (001..026) and encrypted SQLite backup/restore compatibility.

CREATE TABLE IF NOT EXISTS recurring_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  workflow_type TEXT NOT NULL DEFAULT 'task' CHECK (workflow_type IN ('task', 'request')),
  assignee_id INTEGER,
  manager_id INTEGER,
  director_id INTEGER,
  coassignees_json TEXT NOT NULL DEFAULT '[]',
  watchers_json TEXT NOT NULL DEFAULT '[]',
  checklist_json TEXT NOT NULL DEFAULT '[]',
  estimate REAL,
  frequency TEXT NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('daily', 'weekly', 'monthly', 'yearly')),
  interval_value INTEGER NOT NULL DEFAULT 1 CHECK (interval_value >= 1 AND interval_value <= 365),
  day_of_month INTEGER,
  day_of_week INTEGER,
  month_of_year INTEGER,
  timezone TEXT NOT NULL DEFAULT 'Asia/Yerevan',
  due_offset_days INTEGER NOT NULL DEFAULT 0,
  start_date TEXT NOT NULL,
  end_date TEXT,
  next_run_date TEXT NOT NULL,
  last_run_date TEXT,
  last_task_id INTEGER,
  occurrences_created INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by INTEGER,
  created_source TEXT NOT NULL DEFAULT 'web',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_recurring_tasks_due ON recurring_tasks(active, next_run_date);
CREATE INDEX IF NOT EXISTS idx_recurring_tasks_project ON recurring_tasks(project_id, active);

CREATE TABLE IF NOT EXISTS recurring_task_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recurring_task_id INTEGER NOT NULL,
  occurrence_date TEXT NOT NULL,
  task_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(recurring_task_id, occurrence_date)
);

CREATE INDEX IF NOT EXISTS idx_recurring_runs_rule ON recurring_task_runs(recurring_task_id, occurrence_date);
