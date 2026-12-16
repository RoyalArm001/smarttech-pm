# SmartTech PM — MCP Architecture (`v1.10.0`)

## Endpoint & Transport
- **Official Remote MCP Endpoint:** `https://bebest.am/mcp`
- **Transport:** Streamable HTTP (`POST /mcp` JSON-RPC 2.0 single & batch requests; `GET /mcp` returns `405 Allow: POST, DELETE` for stateless Passenger operation; `DELETE /mcp` returns `204`).
- **Protocol Versions:** `2025-06-18`, `2025-03-26`, `2024-11-05`.
- **Stateless Design:** Zero in-memory session state required across Apache Passenger / CloudLinux worker processes. OAuth tokens, idempotency keys (`mcp_idempotency_keys`), and distributed rate limits (`mcp_rate_limits`) are persisted in MySQL/MariaDB (schema `019`).
- **Time & Locale:** ISO 8601 timestamps, `Asia/Yerevan` timezone for deadline/overdue calculations, preserving original Armenian, Russian, and English business data.

## Core Modules
- `src/mcp-oauth.mjs` — OAuth 2.1 Authorization Server, RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, RFC 7591 Dynamic Client Registration, PKCE S256, mandatory password + TOTP 2FA consent, refresh token rotation + reuse detection, personal API tokens, and distributed rate limiting.
- `src/mcp-server.mjs` — Streamable HTTP JSON-RPC 2.0 dispatcher, 18 authorized MCP tools across 3 phases, idempotency & optimistic concurrency protection, and Settings/Super Admin management APIs.
- `migrations/019_mcp_claude_integration.sql` & `src/mysql-schema.mjs` — Additive, non-destructive schema `019` tables included in encrypted SQLite backups (`src/sqlite-backup.mjs`).
- `src/integrations-net.mjs` & `src/monitoring-and-incidents.mjs` — Centralized per-host Nextcloud scheduler, shared HTTP 429/`Retry-After` cooldown with exponential backoff + jitter, interactive priority over background monitoring, and centralized outage incidents.

## Hosting & `www.bebest.am` Redirect
SmartTech PM enforces `308 Permanent Redirect` from `https://www.bebest.am/*` to `https://bebest.am/*` (preserving path and query string) when requests reach the application with `Host: www.bebest.am`. If Apache/cPanel terminates `www.bebest.am` before Passenger, ensure a matching AutoSSL certificate covers both `bebest.am` and `www.bebest.am` and add the following Apache rule in `.htaccess`:

```apache
RewriteEngine On
RewriteCond %{HTTP_HOST} ^www\.bebest\.am$ [NC]
RewriteRule ^(.*)$ https://bebest.am/$1 [R=308,L,QSA]
```
