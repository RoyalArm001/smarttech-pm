-- 008: Employee task notifications and notification preferences (web, PWA & mobile)
CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1,
  notify_assigned INTEGER NOT NULL DEFAULT 1,
  notify_updated INTEGER NOT NULL DEFAULT 1,
  mobile_push_token TEXT DEFAULT NULL,
  mobile_platform TEXT DEFAULT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK(type IN ('task_assigned','task_updated','task_comment')),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  task_id INTEGER DEFAULT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id INTEGER DEFAULT NULL REFERENCES projects(id) ON DELETE CASCADE,
  actor_user_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  read_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id, read_at, id);
