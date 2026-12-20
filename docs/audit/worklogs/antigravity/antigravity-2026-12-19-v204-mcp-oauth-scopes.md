# Antigravity Worklog — `v2.0.4` MCP OAuth Scope Selection & Write RBAC Fix

**Date:** 2026-12-19  
**Release:** `v2.0.4` (continuing from `v2.0.3` / `bb79d0d`)  
**Worker:** Antigravity (Google DeepMind agent)

## Root Causes Fixed
1. **OAuth Consent Hiding `pm.write` / `chat.read` (`src/mcp-oauth.mjs`):**
   - `validateAuthorizeParams` collapsed missing `scope` or `scope=claudeai` to `['pm.read']`.
   - `renderOAuthAuthorizePage` only rendered `requestedScopes`, hiding `pm.write` and `chat.read` checkboxes.
   - `handleOAuthAuthorizePost` intersected `approved_scopes` with `requestedScopes`.
   - Fixed to show all `settings.allowedScopes` (`pm.read` pre-checked by default, clear guidance for `pm.write`/`chat.read`), preserve selections on wrong password/2FA retry, enforce strict intersection with `accessEval.effectiveScopes`, and monotonically intersect scopes on `refresh_token` rotation.
2. **MCP Write Tool RBAC Bugs (`src/mcp-server.mjs`):**
   - Fixed `update_project` calling `canEditProject(workDb, user, projectId)` (wrong signature → `403` for everyone including `admin`/`super_admin`).
   - Fixed `create_task` / `create_request` calling `canEditProject(workDb, user, projectId)` and non-existent `'tasks_create'` permission → `'tasks_manage'`.
   - Added `normalizeTaskForRbac()` so `canViewTask` / `canEditTask` receive camelCase fields + `task_members` (`coassignee`/`watcher`).
3. **Regression Coverage (`tests/mcp-claude-integration.test.mjs`):**
   - Added `v2.0.4` end-to-end test covering omitted `scope`, `scope=claudeai`, wrong-2FA checkbox preservation, real `create_task`/`update_task`/`add_task_comment`/`update_project` for `admin` & `manager`, tampered per-employee scope cap blocking, and monotonic refresh-token scope downgrade.
