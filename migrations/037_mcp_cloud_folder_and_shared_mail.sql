-- 037: Link PM projects to Nextcloud cloud folders, dedicated shared company mailbox for MCP (send OFF & personal mail excluded by default), and email-to-project/task links.

ALTER TABLE projects ADD COLUMN cloud_folder TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS company_shared_mailbox (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  email TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  imap_host TEXT NOT NULL DEFAULT '',
  imap_port INTEGER NOT NULL DEFAULT 993,
  imap_security TEXT NOT NULL DEFAULT 'tls',
  smtp_host TEXT NOT NULL DEFAULT '',
  smtp_port INTEGER NOT NULL DEFAULT 465,
  smtp_security TEXT NOT NULL DEFAULT 'tls',
  username TEXT NOT NULL DEFAULT '',
  password_enc TEXT,
  mcp_send_enabled INTEGER NOT NULL DEFAULT 0,
  mcp_allow_personal_mailboxes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'disconnected',
  last_error TEXT NOT NULL DEFAULT '',
  last_checked_at TEXT,
  connected_at TEXT,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO company_shared_mailbox (id) VALUES (1);

CREATE TABLE IF NOT EXISTS mail_email_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mailbox_email TEXT NOT NULL DEFAULT '',
  mailbox_folder TEXT NOT NULL DEFAULT 'INBOX',
  uid INTEGER NOT NULL DEFAULT 0,
  message_id TEXT NOT NULL DEFAULT '',
  thread_key TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  from_address TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  email_date TEXT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_mel_project ON mail_email_links(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mel_task ON mail_email_links(task_id);
CREATE INDEX IF NOT EXISTS idx_mel_message ON mail_email_links(message_id, thread_key);
