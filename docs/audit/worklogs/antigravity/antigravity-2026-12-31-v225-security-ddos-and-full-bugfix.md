# Antigravity Worklog — v2.2.5 Security, DDoS Hardening & Full-Site Bug Remediation (Schema 031)

- **Date:** 2026-12-31
- **Base commit:** `735eee2` (`v2.2.4`) → `d532b82` (`v2.2.5`) → **`v2.2.6`**
- **Version:** `2.2.6` (Schema unchanged at `031`, zero SQL migrations, zero runtime npm dependencies)

## Audit Scope & Implemented Remediation

1. **HTTP Transport, DDoS & Proxy Security (`src/core/app.mjs`, `src/core/config.mjs`, `src/core/http.mjs`, `lib/operations.mjs`, `lib/maintenance.mjs`, `deploy/cpanel-security.htaccess`, `SECURITY.md`, `docs/security/API_SECURITY.md`)**
   - Server socket timeouts (`headersTimeout=15s`, `requestTimeout=120s`, `keepAliveTimeout=5s`, `maxHeadersCount=64`, `maxRequestsPerSocket=1000`, `maxConnections=512`, `setTimeout=30s`) + bounded connection close on stop.
   - `TRUSTED_PROXIES` CIDR/IP `net.BlockList` + opt-in `TRUST_CLOUDFLARE=1`; true-LRU + expired-first eviction in `BoundedRateLimiter` returning `Retry-After`; read-only `checkMaintenanceBlocking()` before unauthenticated write-lease admission; declared `Content-Length` pre-reject + 30s deadline in `readRawBody`; 64-part cap in `parseMultipartSingleFile`.
   - `PATCH` + HTTPS origin downgrade blocking in CORS; bounded `STATIC_FILE_CACHE` preserving `no-store`; `/file-preview.js`, `/office-preview-worker.js`, `/sheetjs.js`, `/pdfjs.js`, `/pdfjs-worker.js`, `/bg-*.svg` in `setupStaticAllow` and `buildHash`.

2. **SSRF, Mail, Integration & Wire Hardening (`src/core/validation.mjs`, `src/integrations/*`, `src/mail/*`, `src/db/mysql-wire.mjs`)**
   - Complete IPv6/IPv4 reserved range blocking across `validation.mjs` and `integrations-net.mjs` (bracketed `[::1]`, NAT64 `64:ff9b::/96` & `64:ff9b:1::/48`, `fec0::/10`, `2002::/16`, `2001::/32`, `100::/64`, `.localhost`).
   - Replaced native `fetch` in `web-push.mjs` delivery/subscription resolution with DNS-pinned `safeOutboundRequest` (`maxRedirects: 0`); prevented upstream `5xx` from resetting circuit breakers (`integrations-net.mjs`, `nextcloud-control.mjs`); fixed `allowedHosts` `Set` check, atomic Nextcloud login consume check, and `provider = 'google_drive'` scoping (`integrations-routes.mjs`); cleaned MIME body parsing and STARTTLS timeout listener cleanup (`mail.mjs`); skipped SNI `servername` on IP literals (`mysql-wire.mjs`).

3. **Auth, MFA, Setup, MCP, Routes & Storage (`src/auth/*`, `src/mcp/*`, `src/routes/*`, `src/storage/storage.mjs`, `src/diagnostics/diagnostics.mjs`, `src/db/backup.mjs`, `lib/deployment.mjs`)**
   - Separated public vs admin password-reset buckets; atomic `FOR UPDATE` + `attempts < 5` in `verifyMfaChallenge`; fixed `confirmMfa` TOTP window collision inside `db.tx` with session/trusted-device/MCP revocation; pruned stale `mcp_oauth_clients`; unified MCP revocation on user deletion, `logout-all`, user updates, and admin session revocation.
   - Blocked MFA-bypass session minting in `/api/setup/recover-access` and `/api/setup/save`, while keeping `allowRestricted` setup continuation compatible with mandatory post-setup MFA enrollment.
   - Fixed MCP RBAC (`hasPermission`, `accessibleProjectIds` normalized to array for all roles, `reviewerId` visibility, `assertActiveManagerAssignee`, approval locks, `update_user` hierarchy & self-demotion guard, fail-closed `getEmployeeMcpPolicy`, `must_change_password` blocking, `parseCookiesSimple` hardening, distributed rate limit `cost`, batch RPC weight).
   - Fixed `storage.mjs` (`withBlobLock` MySQL `GET_LOCK`/`RELEASE_LOCK` for deduplication & purge, chunk-wide NUL scan on `.txt`/`.csv`, `internal_note` support attachments restricted to `super_admin`), `/api/tasks/:id/approval` anti-IDOR + manager validation, `PUT /api/tasks/:id` active approval lock, transactional comments, `/api/tasks/archive` `workflow_status = 'archived'`, `async` `/api/push/subscribe`, `recurring-tasks.mjs` `'ticket'`/`'manager_review'`, `support-routes.mjs` internal note check, `diagnostics.mjs` audit column, `backup.mjs` `pre_restore` preservation, `deployment.mjs` backup kind, and scoped `presence.mjs` queries.

4. **Frontend UI, State Isolation & PWA (`public/js/**`, `public/sw.js`)**
   - `app.js`: cleared caches/filters/dialogs in `showLogin()`; deferred `URL.revokeObjectURL`; self-cleaned `attachMentionAutocomplete` pointer listener; async-safe/debounced `bindSearch` + local storage user row filtering; diff-only reminder email preference PUTs; async sequence guards on `loadComments` & `openInviteEmailModal`.
   - `workspace-customizer.js`: user-scoped `cachedFeed` + `clearSessionCache()`, async stale-route guard, `#wsSaveBtn` double-submit lock + baseline update, `dragend` cleanup.
   - `task-workspace.js`: preserved typed `#cText` draft and reloaded `#cList` comments cleanly across Fullscreen toggles & workspace reloads.
   - `onboarding-tour.js` resize cleanup, `onboarding-admin.js` checkbox dedup, `system-admin.js` `<input type="date">` value fix + delayed backup blob revoke + `sysLogSeq`, `employee-monitoring.js` `tabLoadSeq` + safe attachment href, `work-time-admin.js` `wtLoadSeq`, `integrations.js` `pickerLoadSeq` + dead code removal, `countries-flags.js` escaped `cls`, `sw.js` offline-only `/index.html` fallback.

## Local Verification Results
- `npm run build` + `verify-everything.mjs`: PASS (`153` `.mjs` files checked, `162`-file release bundle inspected & unpacked, `public/` & `dist/public/` served 31 URLs HTTP 200).
- All 17 non-MySQL `.test.mjs` suites passed (`security-v225.test.mjs` `8/8`, `mcp-claude-integration.test.mjs` `9/9`, plus 15 standalone security/deployment/migration/integration/feature suites `97` assertions total). Note: live MySQL suites (`dual-db`, `setup-wizard`, `maintenance` HTTP, `permissions`, etc.) were not run on local Windows due to absent local MySQL server and are verified on GitHub Actions CI (`mysql-staging` + 4 `server` jobs + `hosting` + `browser` + `mobile` + `publish`).
- Playwright local Chromium suites: `browser-ui-local.mjs` PASS, `browser-file-preview.mjs` PASS, `verify-v225-browser.mjs` PASS (`0` page errors, `0px` mobile overflow).

## `v2.2.6` Follow-Up Fix
- **CI findings on `v2.2.5` (`d532b82`):** `hosting` failed because Apache rejects `LimitRequestFields`, `LimitRequestFieldSize`, and `RequestReadTimeout` inside `.htaccess`, and `security-v132.test.mjs:620` failed (`3 !== 2`) because `clearLoginProtection()` wiped `reset:pub:` after `consumePasswordResetToken`. (`mobile`, `browser`, `mysql-staging`, and all remaining 189 server tests including live MySQL tests passed.)
- **Fixed:** Preserved `LimitRequestBody 67108864` in `deploy/cpanel-security.htaccess` and moved server-only directives into documented `<VirtualHost>` comments; kept `reset:pub:` / `reset:admin:` intact inside `clearLoginProtection()` in `src/auth/auth.mjs`; added `.htaccess` assertion in `tests/security/security-v225.test.mjs`; bumped to **`v2.2.6`**.
