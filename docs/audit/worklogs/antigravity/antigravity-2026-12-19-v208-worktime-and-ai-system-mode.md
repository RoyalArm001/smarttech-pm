# Antigravity Worklog — `v2.0.8` Super Admin Platform Work-Time Tracking & AI System Mode

- **Date:** 2026-12-19
- **Release:** `v2.0.8` (Schema `025`, additive migration `migrations/025_employee_work_time_tracking.sql`)
- **Files Changed:**
  - `migrations/025_employee_work_time_tracking.sql`
  - `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`
  - `src/presence.mjs`, `public/work-time-admin.js`
  - `src/mcp-oauth.mjs`, `src/mcp-server.mjs`
  - `public/index.html`, `public/sw.js`, `src/http.mjs`, `lib/release.mjs`, `public/app.js`, `public/mcp-admin.js`, `public/integrations.js`, `public/i18n.js`
  - `tests/mcp-claude-integration.test.mjs`, `tests/database-and-backup.test.mjs`, `tests/migration-007-to-011.test.mjs`, `tests/security-v132.test.mjs`, `tests/setup-wizard.test.mjs`, `tests/mariadb-upgrade-ci.mjs`
  - `version.json`, `package.json`, `package-lock.json`, `public/manifest.webmanifest`, `README.md`, `CHANGELOG.md`, `docs/audit/WORK-REPORT.md`

## Key Security Boundaries
- Platform work-time tracking (`#worktime`, `/api/admin/work-time*`, `get_employee_work_time_report`, and `workTimeToday` in `list_system_users_and_activity`) is strictly **`super_admin` ONLY**.
- `system.read` MCP scope is restricted to `admin` and `super_admin` server-side; `update_system_problem` requires BOTH `system.read` and `pm.write`.
- All diagnostic/audit/problem payloads pass through `sanitizeReportObject` — zero secrets exposed and zero outbound Nextcloud requests.
