-- Additive migration 036: Corporate Mail incoming notifications + mandatory notification enforcement policy
-- Preserves all historical migrations (001..035) and their checksums untouched.

ALTER TABLE notification_preferences ADD COLUMN notify_mail INTEGER NOT NULL DEFAULT 1;

ALTER TABLE mail_system_settings ADD COLUMN mail_notify_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE mail_system_settings ADD COLUMN force_notifications INTEGER NOT NULL DEFAULT 1;

ALTER TABLE user_mail_accounts ADD COLUMN last_notified_uid INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_mail_accounts ADD COLUMN last_inbox_uidnext INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_mail_accounts ADD COLUMN last_inbox_sync_at TEXT DEFAULT NULL;

ALTER TABLE user_mail_extras ADD COLUMN last_notified_uid INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_mail_extras ADD COLUMN last_inbox_uidnext INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_mail_extras ADD COLUMN last_inbox_sync_at TEXT DEFAULT NULL;

CREATE TABLE IF NOT EXISTS notifications_v36 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  task_id INTEGER DEFAULT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id INTEGER DEFAULT NULL REFERENCES projects(id) ON DELETE CASCADE,
  discussion_id INTEGER DEFAULT NULL,
  target_url TEXT NOT NULL DEFAULT '',
  actor_user_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  read_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO notifications_v36 (id, user_id, type, title, body, task_id, project_id, actor_user_id, read_at, created_at)
SELECT id, user_id, type, title, body, task_id, project_id, actor_user_id, read_at, created_at FROM notifications;

DROP TABLE notifications;
ALTER TABLE notifications_v36 RENAME TO notifications;
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id, read_at, id);
