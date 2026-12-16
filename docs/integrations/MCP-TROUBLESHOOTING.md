# SmartTech PM — MCP Troubleshooting Guide

## 1. `401 Unauthorized` on `https://bebest.am/mcp`
- Expected for unauthenticated discovery probes: SmartTech PM returns `WWW-Authenticate: Bearer resource_metadata="https://bebest.am/.well-known/oauth-protected-resource"`.
- If a previously connected Claude session returns `401`, check whether the token was revoked in `Settings → Integrations → Claude AI / MCP`, the user's password/2FA was reset, or refresh token reuse detection revoked the token family. Reconnect in Claude.

## 2. `2FA (TOTP) required` during OAuth consent
- Enable 2FA in `Settings → Profile & 2FA` before connecting Claude. MCP OAuth strictly requires both password and a fresh 6-digit TOTP code.

## 3. `429 Rate Limit` on `/mcp`
- Default distributed limit is `120 requests/minute` per user (configurable by Super Admin in `Settings → Integrations → MCP Management`). Respect the `Retry-After` response header.

## 4. Nextcloud `UPSTREAM_RATE_LIMIT` / `UPSTREAM_UNAVAILABLE`
- SmartTech PM uses a centralized per-host request scheduler with shared HTTP `429` + `Retry-After` cooldown and exponential backoff + jitter.
- Temporary Nextcloud `429`/`503` errors never clear saved credentials and never mark accounts as `needs_reauth`. Wait for the cooldown window to expire; connections recover automatically.

## 5. `www.bebest.am` Redirect
- SmartTech PM redirects `https://www.bebest.am/*` with `308 Permanent Redirect` to `https://bebest.am/*`. Ensure cPanel AutoSSL covers both hostnames and configure Claude with the canonical URL `https://bebest.am/mcp`.
