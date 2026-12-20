# Developer Worklog — Antigravity (`v1.10.2` Critical Claude Custom Connector & MCP `2025-11-25` Compatibility Fix)

- **Date:** 2026-12-16
- **Worker:** Antigravity (Google DeepMind agent)
- **Baseline:** `v1.10.1` (commit `4d06123`, schema `019`)
- **Target Release:** `v1.10.2` (schema `019`, no DB schema changes, all security/MFA/RBAC/Nextcloud `v1.8.5` behavior preserved)

## 1. Confirmed Root Causes of Claude Connector Rejection (`ofid_4ef367a0d4d509aa`)

1. **Production was not yet running `v1.10.x`:** `v1.10.0` installation failed on `2026-12-16 16:52:46` with `audit_logs` CHECK constraint failure (permanently resolved in `v1.10.1`). Prior versions (`v1.8.5`–`v1.9.3`) have no `/mcp` or `/.well-known/oauth-*` routes and return `403`/`404`.
2. **Apache/cPanel `.htaccess` blocked `/.well-known/oauth-*` with `403`:** `deploy/cpanel-security.htaccess` only exempted `acme-challenge` and `security.txt` before `RewriteRule "(^|/)\." - [F,L]`.
3. **False `client_id_metadata_document_supported: true` advertisement (`src/mcp-oauth.mjs`):** Server advertised CIMD support without implementing CIMD resolution in `getOAuthClient`, breaking MCP `2025-11-25` clients that prefer CIMD over DCR.
4. **Unauthenticated `GET`/`HEAD`/`DELETE` `/mcp` returned `405`/`204` without `WWW-Authenticate` (`src/mcp-server.mjs`):** Claude / MCP clients probing `GET` or `HEAD` `/mcp` did not receive `401` + RFC 9728 `WWW-Authenticate`.
5. **CORS Preflight `403` & `Cross-Origin-Resource-Policy: same-origin` (`src/http.mjs`):** `OPTIONS` and cross-origin requests from `https://claude.ai`, `https://claude.com`, and MCP Inspector were rejected with `403` before reaching `handleMcpProtocolHttp`.
6. **Chrome CSP `form-action 'self'` blocked OAuth `302` callback redirect (`src/mcp-oauth.mjs`):** Submitting `POST /oauth/authorize` redirects to `https://claude.ai/api/mcp/auth_callback`, which Chrome blocks under `form-action 'self'`, and `style-src 'self'` stripped inline styles.
7. **`client_secret_basic` token exchange failed when `body.client_id` was omitted (`src/mcp-oauth.mjs`):** `handleOAuthToken` required `body.client_id` before parsing `Authorization: Basic`.
8. **Missing `2025-11-25` protocol negotiation, `/.well-known/openid-configuration`, `HEAD` probes, and origin-level `resource` normalization.**

## 2. Implemented Corrections

- `deploy/cpanel-security.htaccess`: Permitted `oauth-protected-resource(?:/mcp)?`, `oauth-authorization-server(?:/mcp)?`, and `openid-configuration` under `/.well-known/` while preserving dotfile denial.
- `src/http.mjs`: Added cookie-free MCP/OAuth CORS handling (`OPTIONS -> 204`, `Access-Control-Expose-Headers: WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id`, `Cross-Origin-Resource-Policy: cross-origin`) and routed `/.well-known/oauth-authorization-server/mcp` & `/.well-known/openid-configuration`.
- `src/mcp-oauth.mjs`: Implemented SSRF-hardened `resolveOAuthClient` (CIMD via `safeOutboundRequest`), `applyOAuthAuthorizeCsp`, `parseBasicClientCredentials`, origin-level `resource` normalization, and confidential client verification on refresh grants.
- `src/mcp-server.mjs`: Added `2025-11-25` protocol support, `MCP-Protocol-Version` headers, `HEAD` discovery responses, and auth-first `401` + RFC 9728 `WWW-Authenticate` on `GET`/`HEAD`/`DELETE`/`POST` `/mcp`.
- `tests/mcp-claude-integration.test.mjs` & `tests/passenger.sh`: Added full unit/integration tests and real Apache + Phusion Passenger + `.htaccess` MCP verification.

## 3. Live Environment Verification Limitations

- Direct probes from the local workstation to `bebest.am` (`2.56.204.8`) succeeded on ICMP (`97ms`) but received TCP `ECONNREFUSED` on ports `443` and `80` (likely local IP/firewall restriction or server maintenance), and Chrome remote debugging (`DevToolsActivePort`) was not enabled in the user's browser.
- Therefore, live production `https://bebest.am/mcp` and live Claude web connector verification could NOT be performed directly from this environment and MUST be executed after updating `bebest.am` to `v1.10.2` and syncing `.htaccess`.
