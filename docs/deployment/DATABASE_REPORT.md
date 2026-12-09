# DATABASE REPORT — Smart Tech PM

**Branch:** `security/database-hardening`  
**Database Engine:** SQLite (`node:sqlite` `DatabaseSync`), WAL mode, `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`, `PRAGMA synchronous = FULL`, `PRAGMA secure_delete = ON`, `PRAGMA trusted_schema = OFF`.  
**Technology Decision:** SQLite is retained per requirement ("no database technology replacement without confirmation").

---

## 1. Initial Architecture Audit Findings (`v1.0.0`)

1. **No Migration System:** `server.mjs` ran `CREATE TABLE IF NOT EXISTS` inline at startup with no version tracking, checksum validation, locks, or pre-migration snapshots.
2. **In-App Storage Exposure Risk:** `DB_PATH` defaulted inside the application root (`smarttech-pm-server/data/smarttech.db`).
3. **Missing Integrity Constraints:**
   - `users.access` had no `CHECK` constraint (and only 3 legacy roles: `admin`, `manager`, `member`).
   - `projects` allowed `deadline < start_date`, negative `budget`, invalid enums, and duplicate `(name, client)` projects.
   - `tasks` allowed negative `estimate` and invalid enums.
   - `task_members` used `PRIMARY KEY (task_id, user_id, role)`, permitting one user to hold conflicting `coassignee` and `watcher` roles simultaneously and duplicate `tasks.assignee_id`.
   - `comments` allowed blank/whitespace-only bodies.
4. **Missing Security Tables & Columns:** No account lockout columns, no MFA/TOTP storage, no session metadata/refresh-token rotation/revocation columns, no password reset tokens, no encrypted employee PII profile table, no secure document metadata table, and no immutable audit log table.

---

## 2. Implemented Schema & Versioned Migrations

Migrations reside in `migrations/` and execute atomically via `src/migrate.mjs` (`scripts/migrate.mjs`) with an exclusive `migration.lock`, SHA-256 checksum drift detection, `PRAGMA foreign_key_check`, and automatic verified `pre_migrate` encrypted backup on existing non-empty databases.

| Version | File | Summary |
|---|---|---|
| `001` | `migrations/001_initial_schema.sql` | Baseline schema compatible with `v1.0.0` (`users`, `sessions`, `projects`, `tasks`, `comments`, `task_members`) |
| `002` | `migrations/002_security_and_rbac_hardening.sql` | Upgrades `users` to 5 RBAC roles (`super_admin`, `admin`, `hr`, `manager`, `employee`; migrates legacy `member` → `employee` and earliest active `admin` → `super_admin`), adds `CHECK` constraints, unique `(name, client)` index on `projects`, `task_members` anti-duplication triggers, and upgraded `sessions` with `id`, `token_family`, `refresh_token_hash`, `prev_refresh_hash`, `revoked_at`, IP/UA |
| `003` | `migrations/003_pii_documents_mfa_audit.sql` | Adds `employee_profiles` (AES-256-GCM encrypted PII), `project_members`, `documents`, `mfa_recovery_codes`, `mfa_challenges`, `password_resets`, `login_rate_limits`, tamper-evident append-only `audit_logs` (protected by `BEFORE UPDATE`/`BEFORE DELETE` abort triggers), `backup_history`, and `system_updates` |

`PRAGMA user_version` is also synchronized to `3` upon completion for compatibility with Codex's deployment checks.

---

## 3. Tables, Relations, Indexes & Constraints Summary

- **`users`**: `email UNIQUE COLLATE NOCASE`, `CHECK (access IN ('super_admin','admin','hr','manager','employee'))`, `CHECK (active IN (0,1))`, `failed_login_attempts >= 0`, `locked_until`, `must_change_password`, `mfa_enabled`, `mfa_secret_enc`. Index: `idx_users_access_active(access, active)`.
- **`employee_profiles`**: 1:1 `user_id PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE`, `CHECK (employment_status IN ('active','on_leave','terminated'))`, date format check on `hire_date`, AES-256-GCM encrypted fields (`phone_enc`, `address_enc`, `national_id_enc`, `emergency_contact_enc`, `salary_enc`, `hr_notes_enc`) bound with AAD `emp:<user_id>`.
- **`sessions`**: `id PRIMARY KEY`, `token_hash UNIQUE`, `refresh_token_hash UNIQUE`, `prev_refresh_hash`, `user_id REFERENCES users(id) ON DELETE CASCADE`, `client_type IN ('web','mobile','api')`. Indexes: `idx_sessions_user`, `idx_sessions_family`, `idx_sessions_expires`.
- **`projects`**: `owner_id REFERENCES users(id) ON DELETE SET NULL`, `CHECK` on `status`, `priority`, `budget >= 0`, `deadline >= start_date`, date `GLOB` checks. Indexes: `idx_projects_name_client_uniq` (case/trim insensitive uniqueness), `idx_projects_owner`, `idx_projects_status_deadline`.
- **`project_members`**: `PRIMARY KEY (project_id, user_id)`, FK `ON DELETE CASCADE`, `idx_project_members_user`.
- **`tasks`**: `project_id REFERENCES projects(id) ON DELETE CASCADE`, `assignee_id REFERENCES users(id) ON DELETE SET NULL`, `created_by REFERENCES users(id) ON DELETE SET NULL`, `CHECK` on `status`, `priority`, `estimate >= 0`. Indexes: `idx_tasks_project`, `idx_tasks_assignee`, `idx_tasks_status_due`, `idx_tasks_created_by`.
- **`task_members`**: `PRIMARY KEY (task_id, user_id)`, `CHECK (role IN ('coassignee','watcher'))`. Triggers `trg_task_members_no_assignee_ins` and `trg_tasks_clean_assignee_member` guarantee an assignee never duplicates as co-assignee or watcher.
- **`comments`**: `task_id` & `user_id` FKs, `CHECK (length(trim(body)) > 0 AND length(body) <= 5000)`.
- **`documents`**: `uuid UNIQUE`, `stored_name UNIQUE`, `scope IN ('employee_hr','employee_self','project','task')`, `size_bytes CHECK (>0 AND <=10485760)`, `sha256`, `encrypted IN (0,1)`.
- **`audit_logs`**: Hash-chained (`prev_hash`, `entry_hash`) with triggers `trg_audit_logs_immutable_upd` and `trg_audit_logs_immutable_del` blocking modifications and deletions.
- **`backup_history` & `system_updates`**: Tracks backup checksums/verification and update lifecycle states.

---

## 4. Production Isolation & Verification Results

- **Production Guard (`src/config.mjs`):** Rejects startup in `NODE_ENV=production` if `DB_PATH`, `BACKUPS_DIR`, `UPLOADS_DIR`, or `LOGS_DIR` resides inside `APP_ROOT`, or if `DATA_ENCRYPTION_KEY`, `AUTH_TOKEN_SECRET`, or `BACKUP_ENCRYPTION_KEY` is missing or weak.
- **Least-Privilege DB Access:** SQLite file/directory modes set to `0700`/`0600` on POSIX, and Node queries restrict table names via an explicit `VALID_TABLES` allowlist (`src/db.mjs`). On Windows NTFS, explicit folder ACLs for the Node service account must be applied at deployment time.
- **Verified Legacy Migration & Constraint Tests (`tests/database-and-backup.test.mjs`):**
  - Migrated a real `v1.0.0` database (`scrypt` hashes, legacy `admin` & `member`, existing project & task) cleanly to `v003` with pre-migration encrypted backup generated automatically.
  - Verified runtime `node scripts/migrate.mjs` on the workspace's `v1.0.0` `data/smarttech.db` → `{ ok: true, appliedCount: 3, currentVersion: "003" }`.
  - Verified rejection of invalid roles, negative budget, duplicate project `(name, client)`, duplicate/conflicting `task_members`, blank comments, and `audit_logs` `UPDATE`/`DELETE` attempts.
