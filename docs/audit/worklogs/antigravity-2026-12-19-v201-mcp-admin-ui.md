# Antigravity Worklog — `v2.0.1` Claude AI / MCP Administration Center & Fail-Closed Permissions

**Date:** 2026-12-19  
**Release:** `v2.0.1` (Schema `023`, continuing Codex handoff commit `4a8828a`)  
**Worker:** Antigravity (Google DeepMind agent)

## Scope Completed
1. **Codex Handoff Integration & Backend Completion (`migrations/023_mcp_employee_permissions.sql`, `src/mcp-oauth.mjs`, `src/mcp-server.mjs`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`, `src/diagnostics.mjs`):**
   - Preserved Codex's `4a8828a` commit and extended `mcp_employee_permissions` with `policy_mode` (`inherit` / `allow` / `deny`) and `allowed_scopes_json` (per-employee scope cap).
   - Added `hr` to `MCP_ALLOWED_ROLES` and implemented fail-closed `evaluateEmployeeMcpAccess` so Super Admin can authorize an individual employee (`policy_mode = 'allow'`) without escalating their role or exposing MCP to other employees, while keeping global kill switch, active account check, mandatory 2FA, global scope ceiling, and resource RBAC strictly enforced.
   - Added `buildMcpDiagnostics` (8 local checks, 0 Nextcloud requests), integrated into `diagnoseIntegrationsLocal` (`components.claudeMcp`), added `GET /api/admin/mcp/audit` with automatic redaction, fixed `audit_logs.ts` timestamp column queries, and joined `user_avatars` for employee photos.
2. **Dedicated Claude AI / MCP Admin Interface (`public/mcp-admin.js`, `public/index.html`, `public/app.js`, `public/app.css`, `public/i18n.js`, `public/sw.js`, `src/http.mjs`, `lib/release.mjs`):**
   - Added `#mcp` in exact Admin Panel sidebar order (`Admin Panel → People and access → Employee problems → Storage → Security → Claude AI / MCP → System Setup → Updates`) and mobile navigation.
   - Built all 5 functional tabs: **Overview**, **Access & Permissions**, **Employee Connections**, **Diagnostics** (with interactive Employee Access Troubleshooter and 1-click read-only individual allow), and **Activity & Audit Logs**.
   - Added complete HY / RU / EN translations (zero duplicate keys), dark/light responsive styles, confirmation dialogs, read-only mode for `admin`, and zero unnecessary Nextcloud requests.
3. **Verification & Release Preparation:**
   - Expanded `tests/mcp-claude-integration.test.mjs` (3/3 PASS) and created Playwright real-Chromium suite `tests/browser-mcp-admin.mjs` covering all 5 tabs, HY/RU/EN, dark/light themes, desktop/tablet/mobile viewports, live resolution of `Для вашей роли подключение MCP отключено администратором`, RBAC, zero Nextcloud traffic, and screenshot capture.
   - Updated version metadata to `2.0.1` (three-digit `0..9` policy), schema `023` compatibility in `version.json`, `CHANGELOG.md`, `docs/audit/WORK-REPORT.md`, and `docs/integrations/MCP-TROUBLESHOOTING.md`.
