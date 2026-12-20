# Antigravity Worklog — `v2.0.5` MCP OAuth Session Auto-Detection & Inline 2FA QR Enrollment

- **Date:** 2026-12-19
- **Release:** `v2.0.5` (Schema unchanged: `023`)
- **Files Changed:**
  - `src/mcp-oauth.mjs`
  - `src/mcp-server.mjs`
  - `tests/mcp-claude-integration.test.mjs`
  - `version.json`, `package.json`, `package-lock.json`, `public/manifest.webmanifest`, `README.md`, `CHANGELOG.md`, `docs/audit/WORK-REPORT.md`

## Problem Reported
Screenshot of `/oauth/authorize` (`it@smarttechllc.am`) showed:
1. Red error `Для вашей роли подключение MCP отключено администратором` (admin needs to enable role or grant individual `Allow` in `#mcp/employees`, and upgrade server past `v2.0.3` / `v2.0.4`).
2. Large unconditional blue 2FA/QR setup box displayed right underneath even when 2FA was already configured, plus `/oauth/authorize` always forced re-typing email, password, and a new 6-digit TOTP code — causing same-30s replay rejections when the user had just logged into SmartTech PM.

## Changes Implemented
- Reused `authenticateRequest` (`sid` cookie only) on `GET` and `POST /oauth/authorize` (`auth_mode="session"`) so non-restricted 2FA-verified browser sessions authorize MCP with 1 click and zero re-entry of password or TOTP code, plus `?switch_account=1`.
- Immediately displays blocked-role/individual-deny error on `GET /oauth/authorize` without any QR box or approve button.
- Removed the unconditional blue QR setup box from the initial credentials form and never shows QR setup when `mfa_enabled = 1`.
- For permitted accounts without 2FA (`mfa_enabled = 0`), stages `mfa_pending_secret_enc` (10-min TTL, reusing unexpired pending secret so retries never invalidate a scanned QR) and renders an inline `<svg class="mfa-qr">` using `public/qr.js` + manual Base32 secret + 6-digit confirmation input (`auth_mode="inline_mfa_confirm"` with HMAC-signed `mfa_enroll_token` bound to `userId`, `clientId`, and `codeChallenge`). Confirming atomically activates 2FA (`utcNowSql()`) and issues the OAuth 2.1 code in one step.
- Preserved Codex's `9c3d9fb` assertions (`Настройки → Безопасность → Включить 2FA`, `подтвердите настройку кодом`, `href="/#settings/security" target="_blank" rel="noopener noreferrer"`).
- Distinguished missing TOTP, replayed same-30s TOTP, and invalid TOTP errors on `auth_mode="credentials"`.

## Security Guarantees
- Zero DB schema changes (stays `023`).
- `auth_mode="session"` strictly rejected if `sessionRestricted === true`, session missing/expired, or `mfa_enabled !== 1`.
- Inline QR never sets `mfa_enabled = 1` before valid TOTP verification.
- Strict CSP (`default-src 'none'; style-src 'unsafe-inline'`) preserved; pure inline `<svg>` with zero external QR services and zero Nextcloud requests.
