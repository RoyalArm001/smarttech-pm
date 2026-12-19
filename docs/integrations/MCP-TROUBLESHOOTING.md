# SmartTech PM — MCP Troubleshooting Guide

## 1. `401 Unauthorized` on `https://bebest.am/mcp`
- Expected for unauthenticated discovery probes: SmartTech PM returns `WWW-Authenticate: Bearer resource_metadata="https://bebest.am/.well-known/oauth-protected-resource"`.
- If a previously connected Claude session returns `401`, check whether the token was revoked in `Settings → Integrations → Claude AI / MCP`, the user's password/2FA was reset, or refresh token reuse detection revoked the token family. Reconnect in Claude.

## 2. `2FA (TOTP) required` during OAuth consent
- Enable 2FA for the same SmartTech account in `Settings → Security → Enable 2FA` (`/#settings/security`). Add the displayed account to an authenticator and complete enrollment by confirming its code. Merely scanning the QR code or granting MCP permission in the admin page does not finish enrollment. Then retry Claude authorization with a fresh 6-digit authenticator code; a code already used for sign-in cannot be reused.
- The enrollment-required message means the account has no enabled, stored MFA configuration; it differs from the invalid/already-used-code message. If Settings shows 2FA enabled, verify that the SmartTech account and server match the OAuth page and ask the administrator to inspect MCP Diagnostics for that account. Never share passwords, QR secrets or recovery codes.

## 3. `429 Rate Limit` on `/mcp`
- Default distributed limit is `120 requests/minute` per user (configurable by Super Admin in `Settings → Integrations → MCP Management`). Respect the `Retry-After` response header.

## 4. Nextcloud `UPSTREAM_RATE_LIMIT` / `UPSTREAM_UNAVAILABLE`
- SmartTech PM uses a centralized per-host request scheduler with shared HTTP `429` + `Retry-After` cooldown and exponential backoff + jitter.
- Temporary Nextcloud `429`/`503` errors never clear saved credentials and never mark accounts as `needs_reauth`. Wait for the cooldown window to expire; connections recover automatically.

## 5. `www.bebest.am` Redirect
- SmartTech PM redirects `https://www.bebest.am/*` with `308 Permanent Redirect` to `https://bebest.am/*`. Ensure cPanel AutoSSL covers both hostnames and configure Claude with the canonical URL `https://bebest.am/mcp`.

## 6. `Для вашей роли подключение MCP отключено администратором` (Role Not Permitted)
- **Cause:** The employee's SmartTech PM role (for example `employee`, `manager`, or `hr`) is not enabled in the global MCP allowed roles list (`mcp_settings.allowed_roles_json`), and the employee does not have an individual `allow` override.
- **Resolution via UI (no Terminal, no DB edits, no role escalation, 2FA stays mandatory):**
  1. Sign in as **Super Admin** and open **Admin Panel → Claude AI / MCP** (`#mcp`).
  2. Open **Diagnostics** (`#mcp/diagnostics`), select the employee in **Employee access troubleshooter**, and click **Allow individually (pm.read)** — OR open **Employee Connections** (`#mcp/employees`), click **Access** on the employee row, choose **Allow individually**, and select the permitted scopes (`pm.read` recommended by default).
  3. To enable an entire role (including `hr`), open **Access & Permissions** (`#mcp/access`) and enable that role in **Allowed employee roles**.
  4. Verify the employee has enabled **2FA (TOTP)** in `Settings → Security` — mandatory 2FA is never bypassed by individual permissions.

## 7. Dedicated Claude AI / MCP Administration Center (`#mcp`, v2.0.1+)
- **Overview (`#mcp/overview`):** Live MCP status, Connector URL with copy button, OAuth 2.1 status, connected employees, active/expired/revoked connections, authorization failures, and real request counts.
- **Access & Permissions (`#mcp/access`):** Global kill switch, allowed roles (`super_admin`, `admin`, `hr`, `manager`, `employee`), scopes (`pm.read` default read-only, `pm.write`, `chat.read`), personal tokens toggle, per-user rate limits (`10..1200` req/min), and individual override list.
- **Employee Connections (`#mcp/employees`):** Searchable/filterable table of all employees with avatar, role, policy/effective access status, connection status, 2FA status, granted scopes, last connection/activity, individual policy editor, and revocation controls.
- **Diagnostics (`#mcp/diagnostics`):** 8 local diagnostic checks (0 outbound Nextcloud requests) integrated with **System Administration → Diagnostics** plus the interactive per-employee troubleshooter.
- **Activity & Audit Logs (`#mcp/logs`):** Filterable MCP audit log viewer (date range, employee, event type, status, keyword) with automatic secret/token redaction.

## 8. Claude / MCP Connected Only With `pm.read` (Cannot Create or Edit Tasks)
- **Cause:** Prior to `v2.0.4`, if the OAuth client omitted `?scope=` or sent only `scope=claudeai` / `scope=pm.read`, the consent page hid `pm.write` and `chat.read`. Additionally, `pm.write` is unchecked by default on the consent page for read-only safety.
- **Resolution (`v2.0.4+`):**
  1. Ensure **Admin Panel → Claude AI / MCP → Access & Permissions** has `pm.write` (and `chat.read` if needed) enabled globally and no individual `pm.read`-only override restricts your account.
  2. Disconnect and reconnect the SmartTech PM connector in Claude.
  3. On the SmartTech PM OAuth consent screen, explicitly check **`pm.write`** (and **`chat.read`** if needed), enter your password and a fresh 6-digit 2FA code, and click **Approve**.
