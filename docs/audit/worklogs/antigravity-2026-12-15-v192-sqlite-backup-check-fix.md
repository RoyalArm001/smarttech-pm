# Antigravity Worklog — v1.9.2 SQLite Backup `admin_preconfigured` CHECK & Retained Release Fix (2026-12-15)

- **Worker identity:** Antigravity (Google DeepMind agent)
- **Base commit:** `15172bb4a1c016a64572cd4dcdf1c3d5f11078a2` (`v1.9.1`, branch `main`)
- **Release version:** `1.9.2` (schema `018`)

## Root Cause Analysis (`v1.8.5 -> v1.9.1` production backup/update failure)

1. `migrations/011_user_integrations.sql` originally defined `user_integrations` with:
   - `auth_type CHECK(auth_type IN ('login_flow_v2', 'app_password', 'oauth2'))`
   - `status CHECK(status IN ('connected', 'needs_reauth', 'error'))`
2. In `v1.8.5` (MySQL runtime), `src/integrations-routes.mjs` introduced Super Admin Nextcloud pre-configuration storing `auth_type = 'admin_preconfigured'`, and `v1.9.0` (`migrations/018`) expanded operational integration statuses (`'disconnected'`, `'unknown'`). Live MySQL stores `VARCHAR(40)` without SQLite-style `IN` CHECKs, so production data stored `'admin_preconfigured'` and `'disconnected'` normally.
3. During `pre_update` backup (`exportMysqlToSqliteSnapshot` in `src/sqlite-backup.mjs`), `initSqliteBackupSchema` ran migrations `001..018` inside a fresh SQLite DB and widened `system_settings`, `notifications`, and `backup_history`, **but did not widen `user_integrations`**. Exporting any `user_integrations` row with `'admin_preconfigured'` failed with `CHECK constraint failed: auth_type IN ('login_flow_v2', 'app_password', 'oauth2')`.
4. Separately, audit of `lib/recovery.mjs` + `lib/release.mjs` (`verifyInstalled`) showed that retained `v1.8.3` directories containing `public/robots.txt` / `public/.well-known/security.txt` would trigger `Invalid release file` unless permitted when `requireCurrentManifest === false`, and receipts in `shared/verified/<uuid>.json` were re-downloaded if `release:<id>` wasn't in `operations.db`.

## Implemented Corrections

- `src/sqlite-backup.mjs`: Added explicit rebuild of `user_integrations` inside `initSqliteBackupSchema` after migrations `001..018` complete, supporting `auth_type IN ('login_flow_v2', 'app_password', 'oauth2', 'admin_preconfigured')` and `status IN ('connected', 'disconnected', 'needs_reauth', 'error', 'unknown')` with all 26 schema-18 columns and FK/index integrity intact. Preserved all historical files under `migrations/` completely unmodified.
- `lib/release.mjs` & `lib/recovery.mjs`: Permitted `public/robots.txt` and `public/.well-known/security.txt` only when `requireCurrentManifest === false`, added SHA-256-verified local receipt lookup without redundant network dependency, and added exact modified/missing filenames to integrity errors without deleting retained release folders.
- **Full 40-table Audit:** Audited all 40 live tables between `src/mysql-schema.mjs`, `TABLE_SPECS`, and `initSqliteBackupSchema` across schemas 16, 17, and 18 (`0` missing columns, all active enum/status values verified).
- **Tests Added:**
  - `tests/system-admin-center.test.mjs`: `admin_preconfigured` + `disconnected` + `unknown` SQLite snapshot export/CHECK enforcement test and retained legacy release verification test.
  - `tests/database-and-backup.test.mjs`: Live MySQL 8.4 schema-16 (`v1.8.5`) backup -> direct schema-18 upgrade -> restore round-trip preserving encrypted `admin_preconfigured` Nextcloud credentials, `disconnected` Drive record, support requests, incidents, and notifications.
  - `tests/mariadb-upgrade-ci.mjs`: Live MariaDB 10.11 backup/verify/restore preserving `admin_preconfigured` Nextcloud credentials and schema-18 records.
- **Metadata bumped:** `1.9.1 -> 1.9.2` across `version.json`, `package.json`, `package-lock.json`, `public/manifest.webmanifest`, `README.md`, `docs/AI-PROMPTS.md`, `tests/external-security.test.mjs`, and `tests/system-admin-center.test.mjs` (`v1.9.1` untouched).
