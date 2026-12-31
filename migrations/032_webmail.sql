-- Additive migration 032: Built-in Corporate Webmail (IMAP/SMTP TLS + Auto/Manual Accounts)
-- Preserves all historical migrations (001..031) and their checksums untouched.

CREATE TABLE IF NOT EXISTS mail_system_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  imap_host TEXT NOT NULL DEFAULT 'mail.smarttechllc.am',
  imap_port INTEGER NOT NULL DEFAULT 993 CHECK (imap_port BETWEEN 1 AND 65535),
  imap_security TEXT NOT NULL DEFAULT 'tls' CHECK (imap_security IN ('tls', 'starttls', 'plain')),
  smtp_host TEXT NOT NULL DEFAULT 'mail.smarttechllc.am',
  smtp_port INTEGER NOT NULL DEFAULT 465 CHECK (smtp_port BETWEEN 1 AND 65535),
  smtp_security TEXT NOT NULL DEFAULT 'tls' CHECK (smtp_security IN ('tls', 'starttls', 'plain')),
  allowed_hosts TEXT NOT NULL DEFAULT 'mail.smarttechllc.am',
  allow_custom_host INTEGER NOT NULL DEFAULT 0 CHECK (allow_custom_host IN (0, 1)),
  allow_custom_email INTEGER NOT NULL DEFAULT 0 CHECK (allow_custom_email IN (0, 1)),
  auto_mode TEXT NOT NULL DEFAULT 'auto_and_manual' CHECK (auto_mode IN ('auto_and_manual', 'auto_only', 'manual_only')),
  cpanel_url TEXT NOT NULL DEFAULT '',
  cpanel_user TEXT NOT NULL DEFAULT '',
  cpanel_token_enc TEXT DEFAULT NULL,
  updated_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO mail_system_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS user_mail_accounts (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  imap_host TEXT NOT NULL DEFAULT '',
  imap_port INTEGER NOT NULL DEFAULT 993 CHECK (imap_port BETWEEN 1 AND 65535),
  imap_security TEXT NOT NULL DEFAULT 'tls' CHECK (imap_security IN ('tls', 'starttls', 'plain')),
  smtp_host TEXT NOT NULL DEFAULT '',
  smtp_port INTEGER NOT NULL DEFAULT 465 CHECK (smtp_port BETWEEN 1 AND 65535),
  smtp_security TEXT NOT NULL DEFAULT 'tls' CHECK (smtp_security IN ('tls', 'starttls', 'plain')),
  password_enc TEXT DEFAULT NULL,
  auth_mode TEXT NOT NULL DEFAULT 'manual' CHECK (auth_mode IN ('manual', 'admin_preconfigured', 'auto_cpanel')),
  status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'admin_preconfigured', 'needs_reauth', 'error', 'revoked')),
  last_error TEXT NOT NULL DEFAULT '',
  last_checked_at TEXT DEFAULT NULL,
  connected_at TEXT DEFAULT NULL,
  updated_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_uma_status ON user_mail_accounts(status);
