# Antigravity Worklog — `v2.0.6` Full MCP CRUD + Talk Write, Department AI Access Control (Schema `024`) & Conditional User AI Visibility

- **Date:** 2026-12-19
- **Release:** `v2.0.6` (Schema `024`, additive migration `migrations/024_mcp_department_permissions.sql`)
- **Files Changed:**
  - `migrations/024_mcp_department_permissions.sql`
  - `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`
  - `src/mcp-oauth.mjs`, `src/mcp-server.mjs`
  - `public/integrations.js`, `public/mcp-admin.js`, `public/i18n.js`
  - `tests/mcp-claude-integration.test.mjs`, `tests/database-and-backup.test.mjs`, `tests/migration-007-to-011.test.mjs`, `tests/security-v132.test.mjs`, `tests/setup-wizard.test.mjs`, `tests/mariadb-upgrade-ci.mjs`
  - `version.json`, `package.json`, `package-lock.json`, `public/manifest.webmanifest`, `README.md`, `CHANGELOG.md`, `docs/audit/WORK-REPORT.md`

## Why AI Chat Could Not Create/Edit/Delete Everything Before
- MCP previously had 18 tools with **zero delete tools**, no `create_project`, and no Nextcloud Talk write tools (`chat.write` scope did not exist).

## Implemented Changes
- **Full MCP CRUD & Talk Write (25 tools):** Added `create_project`, `delete_project`, `delete_task`, `delete_request`, `delete_task_comment` (`pm.write`) and `send_chat_message`, `create_chat_room` (`chat.write`). Enforces exact SmartTech PM RBAC (`projects_manage`, `canDeleteProject`, `canDeleteTask`, author/admin comment delete).
- **Per-Department AI Access Control (Schema `024`):** Added `mcp_department_permissions`, MySQL DDL, SQLite encrypted backup/restore, `PUT /api/admin/mcp/departments/:id/permission`, precedence `global > active > individual > department > role`, immediate token revocation on department deny, **«Доступ по отделам»** card/modal in `#mcp/access`, department filter/display in `#mcp/employees`, and HY/RU/EN translations.
- **Conditional User AI Integration Visibility:** `public/integrations.js` now displays **Claude AI & Gemini / MCP** only when `effectiveAllowed === true`, user is `admin`/`super_admin`, or user has active connections. Opening access for a department, role, or employee makes the AI integration section appear automatically.
