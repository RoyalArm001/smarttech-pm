-- 002_security_and_rbac_hardening.sql
-- Hardens tables with strict CHECK constraints, 5-role RBAC, anti-duplication rules,
-- triggers, indexes, and upgraded session/refresh-token storage.
-- Requires foreign_keys=OFF around rebuild (handled by migrate.mjs before BEGIN).

-- 1. Rebuild users with 5 RBAC roles, lockout fields, MFA columns, and CHECK constraints
CREATE TABLE users_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 200),
  title TEXT NOT NULL DEFAULT '' CHECK (length(title) <= 200),
  email TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(email)) >= 3 AND length(email) <= 200),
  password_hash TEXT NOT NULL CHECK (length(password_hash) >= 20),
  access TEXT NOT NULL DEFAULT 'employee' CHECK (access IN ('super_admin', 'admin', 'hr', 'manager', 'employee')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  failed_login_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_attempts >= 0),
  locked_until INTEGER,
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1)),
  password_changed_at TEXT,
  mfa_enabled INTEGER NOT NULL DEFAULT 0 CHECK (mfa_enabled IN (0, 1)),
  mfa_secret_enc TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO users_new (id, name, title, email, password_hash, access, active, created_at, updated_at)
SELECT
  id,
  CASE WHEN length(trim(name)) > 0 THEN trim(name) ELSE 'User ' || id END,
  COALESCE(title, ''),
  lower(trim(email)),
  password_hash,
  CASE
    WHEN access = 'member' THEN 'employee'
    WHEN access = 'admin'
      AND NOT EXISTS (SELECT 1 FROM users u2 WHERE u2.access = 'super_admin')
      AND id = (SELECT MIN(u3.id) FROM users u3 WHERE u3.access = 'admin' AND u3.active = 1)
      THEN 'super_admin'
    WHEN access IN ('super_admin', 'admin', 'hr', 'manager', 'employee') THEN access
    ELSE 'employee'
  END,
  CASE WHEN active IN (0, 1) THEN active ELSE 1 END,
  COALESCE(created_at, datetime('now')),
  datetime('now')
FROM users;

DROP TABLE users;
ALTER TABLE users_new RENAME TO users;

CREATE INDEX idx_users_access_active ON users(access, active);

-- 2. Rebuild projects with CHECK constraints and unique (name, client) protection
CREATE TABLE projects_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 200),
  client TEXT NOT NULL DEFAULT '' CHECK (length(client) <= 200),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 5000),
  status TEXT NOT NULL DEFAULT 'planning' CHECK (status IN ('planning', 'active', 'hold', 'done')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  start_date TEXT CHECK (start_date IS NULL OR start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  deadline TEXT CHECK (deadline IS NULL OR deadline GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  budget REAL CHECK (budget IS NULL OR budget >= 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (start_date IS NULL OR deadline IS NULL OR deadline >= start_date)
);

INSERT INTO projects_new (id, name, client, description, status, priority, start_date, deadline, owner_id, budget, created_at, updated_at)
SELECT
  id,
  CASE
    WHEN EXISTS (
      SELECT 1 FROM projects p2
      WHERE p2.id < projects.id
        AND lower(trim(p2.name)) = lower(trim(projects.name))
        AND lower(trim(COALESCE(p2.client, ''))) = lower(trim(COALESCE(projects.client, '')))
    ) THEN trim(name) || ' #' || id
    ELSE trim(name)
  END,
  COALESCE(trim(client), ''),
  COALESCE(description, ''),
  CASE WHEN status IN ('planning', 'active', 'hold', 'done') THEN status ELSE 'planning' END,
  CASE WHEN priority IN ('low', 'medium', 'high', 'critical') THEN priority ELSE 'medium' END,
  start_date,
  CASE WHEN start_date IS NOT NULL AND deadline IS NOT NULL AND deadline < start_date THEN start_date ELSE deadline END,
  CASE WHEN owner_id IS NOT NULL AND EXISTS (SELECT 1 FROM users u WHERE u.id = owner_id) THEN owner_id ELSE NULL END,
  CASE WHEN budget IS NOT NULL AND budget < 0 THEN 0 ELSE budget END,
  COALESCE(created_at, datetime('now')),
  COALESCE(updated_at, datetime('now'))
FROM projects;

DROP TABLE projects;
ALTER TABLE projects_new RENAME TO projects;

CREATE UNIQUE INDEX idx_projects_name_client_uniq ON projects(lower(trim(name)), lower(trim(client)));
CREATE INDEX idx_projects_owner ON projects(owner_id);
CREATE INDEX idx_projects_status_deadline ON projects(status, deadline);

-- 3. Rebuild tasks with CHECK constraints and indexes
CREATE TABLE tasks_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) > 0 AND length(title) <= 200),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 10000),
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'progress', 'review', 'done')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  due_date TEXT CHECK (due_date IS NULL OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  estimate REAL CHECK (estimate IS NULL OR estimate >= 0),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO tasks_new (id, project_id, title, description, status, priority, assignee_id, due_date, estimate, created_by, created_at, updated_at)
SELECT
  id,
  project_id,
  trim(title),
  COALESCE(description, ''),
  CASE WHEN status IN ('todo', 'progress', 'review', 'done') THEN status ELSE 'todo' END,
  CASE WHEN priority IN ('low', 'medium', 'high', 'critical') THEN priority ELSE 'medium' END,
  CASE WHEN assignee_id IS NOT NULL AND EXISTS (SELECT 1 FROM users u WHERE u.id = assignee_id) THEN assignee_id ELSE NULL END,
  due_date,
  CASE WHEN estimate IS NOT NULL AND estimate < 0 THEN 0 ELSE estimate END,
  CASE WHEN created_by IS NOT NULL AND EXISTS (SELECT 1 FROM users u WHERE u.id = created_by) THEN created_by ELSE NULL END,
  COALESCE(created_at, datetime('now')),
  COALESCE(updated_at, datetime('now'))
FROM tasks
WHERE EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id);

DROP TABLE tasks;
ALTER TABLE tasks_new RENAME TO tasks;

CREATE INDEX idx_tasks_project ON tasks(project_id);
CREATE INDEX idx_tasks_assignee ON tasks(assignee_id);
CREATE INDEX idx_tasks_status_due ON tasks(status, due_date);
CREATE INDEX idx_tasks_created_by ON tasks(created_by);

-- 4. Rebuild task_members: one role per (task_id, user_id), never duplicate assignee
CREATE TABLE task_members_new (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('coassignee', 'watcher')),
  PRIMARY KEY (task_id, user_id)
);

INSERT OR IGNORE INTO task_members_new (task_id, user_id, role)
SELECT tm.task_id, tm.user_id, tm.role
FROM task_members tm
JOIN tasks t ON t.id = tm.task_id
JOIN users u ON u.id = tm.user_id
WHERE tm.role IN ('coassignee', 'watcher')
  AND (t.assignee_id IS NULL OR t.assignee_id <> tm.user_id)
ORDER BY CASE WHEN tm.role = 'coassignee' THEN 0 ELSE 1 END;

DROP TABLE task_members;
ALTER TABLE task_members_new RENAME TO task_members;
CREATE INDEX idx_task_members_user ON task_members(user_id);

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

-- 5. Rebuild comments with non-empty body CHECK
CREATE TABLE comments_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body TEXT NOT NULL CHECK (length(trim(body)) > 0 AND length(body) <= 5000),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO comments_new (id, task_id, user_id, body, created_at)
SELECT
  id,
  task_id,
  CASE WHEN user_id IS NOT NULL AND EXISTS (SELECT 1 FROM users u WHERE u.id = user_id) THEN user_id ELSE NULL END,
  trim(body),
  COALESCE(created_at, datetime('now'))
FROM comments
WHERE length(trim(body)) > 0
  AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_id);

DROP TABLE comments;
ALTER TABLE comments_new RENAME TO comments;
CREATE INDEX idx_comments_task ON comments(task_id);

-- 6. Rebuild sessions to support session revocation, idle expiry, and rotating refresh tokens
CREATE TABLE sessions_new (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_family TEXT NOT NULL,
  refresh_token_hash TEXT UNIQUE,
  prev_refresh_hash TEXT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_type TEXT NOT NULL DEFAULT 'web' CHECK (client_type IN ('web', 'mobile', 'api')),
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  refresh_expires_at INTEGER,
  revoked_at INTEGER,
  revoked_reason TEXT
);

INSERT INTO sessions_new (
  id, token_hash, token_family, user_id, client_type, created_at, last_used_at, expires_at
)
SELECT
  lower(hex(randomblob(16))),
  token_hash,
  lower(hex(randomblob(16))),
  user_id,
  'web',
  CAST(strftime('%s', 'now') AS INTEGER) * 1000,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000,
  expires_at
FROM sessions
WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = user_id);

DROP TABLE sessions;
ALTER TABLE sessions_new RENAME TO sessions;
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_family ON sessions(token_family);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);
