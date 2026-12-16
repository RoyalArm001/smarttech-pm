# SmartTech PM — MCP Security Model (`v1.10.0`)

## OAuth 2.1 & Mandatory 2FA
- **PKCE S256 Only:** `code_challenge_method=S256` is mandatory (`plain` and implicit grants are rejected).
- **Mandatory Password + TOTP 2FA:** Initial OAuth authorization (`POST /oauth/authorize`) and personal API token creation (`POST /api/mcp/personal-tokens`) both require verified TOTP 2FA (`mfa_last_used_step` replay protection). Accounts without 2FA enabled cannot authorize MCP.
- **Strict Redirect URI Validation:** Official Claude callbacks (`https://claude.ai/api/mcp/auth_callback`, `https://claude.ai/api/auth/callback`, `https://claude.com/api/mcp/auth_callback`) are verified and marked `is_verified_claude = 1`. Wildcards, fragments, and non-HTTPS remote URIs are rejected.
- **Token Hygiene:** Access tokens (`stpm_mcpa_*`, 1h TTL), refresh tokens (`stpm_mcpr_*`, 90d TTL), and optional personal tokens (`stpm_mcpp_*`, 1–90d TTL) are stored exclusively as SHA-256 hashes. Raw secrets are never logged or returned after issuance.
- **Replay & Reuse Detection:**
  - Replaying a consumed authorization code immediately revokes active connections for that `(user, client)`.
  - Reusing a rotated refresh token immediately revokes the entire `token_family_id`.
- **Audience & Session Isolation:** MCP Bearer tokens are strictly scoped to `resource = https://bebest.am/mcp` and are rejected by unrelated `/api/*` endpoints. Web cookies are never accepted by `/mcp`.

## Authorization, RBAC & Data Protection
- **Least Privilege Scopes:** `pm.read` (default consent), `pm.write`, `chat.read`. Administrative, user-deletion, password, and system-config tools are never exposed via MCP.
- **Per-Request Re-Verification:** Every `/mcp` call rechecks `mcp_settings.enabled`, user `active` / `account_status`, allowed roles, allowed scopes, project membership (`canAccessProject`, `canEditProject`), and task permissions (`canViewTask`, `canEditTask`).
- **Security-Change Invalidation:** Password resets, MFA resets, account deactivation, and Super Admin `revoke-all` immediately invalidate all MCP tokens for the user.
- **Prompt Injection Defense:** Chat messages, task descriptions, comments, and file metadata are explicitly marked as untrusted user data, never executable MCP instructions.
- **Rate Limiting & Input Bounds:** Distributed 120 req/min per-user limit (`429` + `Retry-After`), titles capped at 200 chars, descriptions/comments at 5000 chars, no PII (addresses, phones, emergency contacts, credentials) exposed via `list_users`.
