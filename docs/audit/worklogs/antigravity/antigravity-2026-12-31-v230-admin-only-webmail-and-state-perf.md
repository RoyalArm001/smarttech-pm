# Worklog — Antigravity v2.3.0: Admin-Only Webmail Default (`auto_only`, Schema `033`) & `/api/state` Constant Query Fix

- **Date:** 2026-12-31
- **Worker:** Antigravity (Google DeepMind agent)
- **Base commit:** `143af1b7ee14d6b02126e80a035e1b9013a73134` (`v2.2.9`, Schema `032`)
- **Target version:** `2.3.0` (Schema **`033`**)

## Changes Implemented

1. **Zero-N+1 `/api/state` Query Budget Fix:**
   - Replaced separate `getLightWebmailSummary(db, cfg, user.id)` queries in `src/routes/routes.mjs` with single-query `LEFT JOIN user_mail_accounts` + `mail_system_settings` projections (`sql032`, with `sql030` pre-032 fallback) parsed by `buildLightWebmailFromRow(meRow, cfg)` in `src/webmail/webmail-store.mjs`. Keeps `/api/state` strictly at **8 queries** (`security-v132.test.mjs`).

2. **Centralized Admin-Only Corporate Mail Default & Enforcement (Schema `033`):**
   - Created `migrations/033_webmail_admin_managed_default.sql` transitioning untouched/legacy `auto_and_manual` default to **`auto_only`**, preserving `001..032` checksums.
   - Updated `src/db/mysql-schema.mjs` (`MYSQL_SCHEMA_VERSION = '033'`, default `'auto_only'`, `has033` upgrade step), `src/db/sqlite-backup.mjs`, `src/webmail/webmail-store.mjs`, and `version.json` (`target: 33`).
   - Hardened `src/webmail/webmail-routes.mjs` so under `auto_only`, non-admin employees are blocked (`403`) from `POST /connect`, manual override payloads to `POST /test`, and `DELETE/POST /disconnect`, while still able to verify admin-provisioned accounts via empty `{}` `POST /test`.
   - Updated `public/js/features/webmail/webmail-ui.js`, `public/js/core/app.js`, and `public/js/core/i18n.js`: non-admin employees see zero password/login/disconnect UI under `auto_only`, while Admins gain direct shortcuts to `#users/mail` from `#admin`, `#setup`, and `#mail`.

3. **Verification:**
   - Updated schema `033` assertions across `database-and-backup`, `migration-007-to-011`, `setup-wizard`, `mcp-claude-integration`, `security-v132`, and `webmail` tests.
   - Built release bundle (`npm run build && npm run release`), ran full offline test suites (`0` fail) and Playwright Chromium end-to-end verification (`verify-webmail-browser.mjs`, `browser-file-preview.mjs`, `browser-ui-local.mjs`).
