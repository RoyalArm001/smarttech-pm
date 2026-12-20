-- 026: Task reminder emails become strictly user opt-in (default OFF, separate from in-app/push notifications)
-- and administrators can also restrict task deadline emails per employee.
ALTER TABLE notification_preferences ADD COLUMN task_reminder_email_allowed INTEGER NOT NULL DEFAULT 1;
UPDATE notification_preferences SET notify_email = 0;
