# Antigravity Worklog — `v2.0.7` Complete MCP Write Toolset

- **Date:** 2026-12-19
- **Release:** `v2.0.7` (Schema unchanged: `024`)
- **Files Changed:**
  - `src/mcp-server.mjs`, `src/mcp-oauth.mjs`, `public/mcp-admin.js`, `public/i18n.js`
  - `tests/mcp-claude-integration.test.mjs`
  - `version.json`, `package.json`, `package-lock.json`, `public/manifest.webmanifest`, `README.md`, `CHANGELOG.md`, `docs/audit/WORK-REPORT.md`

## Added Capabilities (32 MCP Tools Total)
- Move tasks/requests across projects (`projectId` on `update_task` / `update_request`).
- Reviewer/approver/coassignees/watchers/workflowType/approvalNote fields + `update_task_approval` (`submit_manager`, `manager_approve`, `director_approve`, `reject`, `reopen`).
- `upload_file` (up to 5 MiB base64/text, `/mcp` JSON body limit 8 MiB) reusing `handleStreamingUpload` (AES-256-GCM encrypted storage, magic-byte checks, quotas, deduplication).
- `create_time_entry`, `update_time_entry`, `delete_time_entry`.
- `mark_notifications_read` (specific IDs or `all: true`, strictly scoped to connected user).
- `update_user` (strict RBAC hierarchy, last-active-super-admin protection, immediate session/MCP revocation on deactivation, never modifies passwords or 2FA).
