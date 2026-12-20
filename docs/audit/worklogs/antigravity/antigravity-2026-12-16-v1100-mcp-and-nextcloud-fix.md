# Antigravity Worklog — `v1.10.0` Claude AI MCP Integration & Nextcloud Monitoring Fix

**Date:** 2026-12-16  
**Baseline:** `v1.9.3` (`af69702`), Schema `018` → Target `v1.10.0`, Schema `019`

## 1. Critical Nextcloud Integration Monitoring Regression
- **Root Causes Confirmed:**
  1. `runIntegrationMonitoringSweep` ran every 60s across Passenger workers with no cross-process lock (`GET_LOCK`), no per-host concurrency control, and no shared HTTP `429` / `Retry-After` gate, bursting 4 requests per employee to the same Nextcloud origin.
  2. Temporary `429`/`503`/`UPSTREAM_CIRCUIT_OPEN` failures overwrote Profile/Files/Talk statuses and generated individual per-employee critical incidents instead of a single centralized system incident.
  3. `verifyNow: false` saved `status = 'needs_reauth'`, blocking employees from immediate interactive login/Files/Talk.
- **Fixes Applied:** `src/integrations-net.mjs`, `src/integrations-nextcloud.mjs`, `src/integrations-store.mjs`, `src/integrations-routes.mjs`, `src/monitoring-and-incidents.mjs`, `public/employee-monitoring.js`, `public/i18n.js`.
- **Verification:** `tests/nextcloud-monitoring-regression.test.mjs` (16 simultaneous employee accounts) — PASS.

## 2. Complete Claude AI / MCP Server (`https://bebest.am/mcp`)
- **Additive Schema `019`:** `migrations/019_mcp_claude_integration.sql`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs` (7 MCP tables + `created_source` on `tasks` and `comments`, zero historical migrations touched).
- **OAuth 2.1 + Mandatory 2FA:** `src/mcp-oauth.mjs` (RFC 9728, RFC 8414, RFC 7591, PKCE S256, password + TOTP 2FA consent, 1h access tokens, 90d rotating refresh tokens with reuse detection, SHA-256 hash-only storage, personal tokens for Claude Code, distributed 120 req/min rate limit, revocation on password/MFA reset in `src/auth.mjs`).
- **Streamable HTTP MCP Server & 18 Tools:** `src/mcp-server.mjs`, `src/http.mjs`, `src/routes.mjs` (Phase 1 read-only: 9 tools; Phase 2 write with idempotency & optimistic concurrency: 6 tools; Phase 3 Nextcloud Talk/Files: 3 tools; permanent `308` redirect `www.bebest.am` → `bebest.am`).
- **UI & Docs:** `public/integrations.js`, `public/i18n.js`, `docs/integrations/{MCP-ARCHITECTURE,MCP-SECURITY,CLAUDE-SETUP,MCP-TOOLS,MCP-TROUBLESHOOTING}.md`.
- **Verification:** `tests/mcp-claude-integration.test.mjs` — PASS; `tests/i18n-ui.test.mjs` — 2/2 PASS.
