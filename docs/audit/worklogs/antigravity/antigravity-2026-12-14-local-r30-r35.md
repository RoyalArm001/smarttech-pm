# Worklog — Antigravity Local R30 & R35 Implementation (2026-12-14)

- **Scope:** Local implementation of R30 (live integration diagnostics & self-test) and R35 (standalone PWA install/readiness UX & Expo mobile push test dispatch + localization), kept strictly uncommitted/unpushed per user instruction (`version.json` remains at `1.8.4` pending final `v2` tag selection).
- **Coexistence:** Preserved concurrent local UI/file-preview fixes in `public/app.css`, `public/file-preview.js`, `public/i18n.js`, `tests/browser-file-preview.mjs`, `tests/browser-ui-local.mjs`, and `docs/audit/worklogs/codex-2026-12-14-local-ui.md`.

## Implemented Changes

1. **R30 — Integration Diagnostics & Live Self-Test (`src/integrations-routes.mjs`)**
   - Added `GET /api/admin/integrations/diagnostics` (`roles: ['super_admin', 'admin']`) via `readIntegrationDiagnosticsSummary`.
   - Added `POST /api/admin/integrations/self-test` (`roles: ['super_admin', 'admin']`) using `safeOutboundRequest` (SSRF-safe live Nextcloud `/status.php` & authenticated probe + Google OAuth OpenID discovery & profile probe, zero secret exposure, audit-logged as `system.integrations_self_test`).

2. **R35 — Expo Push Dispatch & Server Localization (`src/routes.mjs`, `src/i18n-server.mjs`)**
   - Added `'push_test'` template in `hy`, `ru`, and `en` to `renderServerNotification` in `src/i18n-server.mjs`.
   - Extracted shared `dispatchExpoPushBatch(expoBatch, expoTokenUsers)` in `src/routes.mjs` (reused by `sendTaskNotifications`, prunes `DeviceNotRegistered` tokens) and added `GET /api/push/status` and `POST /api/push/mobile/test`.

3. **R30 & R35 — Web UI & Translations (`public/app.js`, `public/i18n.js`)**
   - Added `beforeinstallprompt`, `appinstalled`, and `isStandalonePwa()` helpers in `public/app.js`.
   - Added `#integrationsAdminPanel` and `#btnTestAllIntegrations` in `renderSetup`.
   - Added `PWA Mode (Standalone)` (`#btnInstallPwa`), `Service Worker` status, and `Mobile Expo Push` (`#btnTestMobilePush`) rows in `renderSettings('notifications')`.
   - Added 30 HY/EN/RU translation entries in `public/i18n.js`.

4. **R35 — Mobile Client (`mobile/App.js`, `mobile/i18n.mjs`)**
   - Added platform indicator (`Platform.OS`) and one-tap Test Push button calling `push/mobile/test` in `mobile/App.js`.
   - Added `pushTestBtn`, `pushTestOk`, and `pushTestFail` in `hy`, `ru`, and `en` in `mobile/i18n.mjs`.

5. **Regression Tests (`tests/external-security.test.mjs`)**
   - Added `R30` and `R35` automated regression tests covering diagnostics, SSRF-safe self-test, `/api/push/status`, `/api/push/mobile/test`, `DeviceNotRegistered` cleanup, and web/mobile wiring.

6. **2026-12-15 — Translation Fixes & Nextcloud Pre-Setup Hardening (`public/i18n.js`, `public/app.js`, `public/integrations.js`, `public/support.js`, `src/integrations-routes.mjs`, `tests/i18n-ui.test.mjs`, `.github/workflows/ci.yml`)**
   - Fixed the duplicate/broken `['Բ', 'B', 'Բ']` byte-unit key and consolidated trimmed duplicates in `public/i18n.js`.
   - Added ~80 missing `hy`/`ru`/`en` dictionary entries covering Delete Employee, `H02` decrypt placeholders, Admin/System/Security panels, `maintenance.js` failed-update messages, `integrations.js` Talk/Drive strings, `'unreachable'`, and push errors; polished Armenian copy in `public/support.js` and `public/i18n.js`.
   - Strengthened `tests/i18n-ui.test.mjs` to check zero duplicate keys after `.trim()` and ensure zero `tr(...)` / `AppI18n.translate(...)` keys are missing from `public/i18n.js`.
   - Extended Super Admin Nextcloud pre-configuration (`src/integrations-routes.mjs`, `public/app.js`, `public/integrations.js`) so optional `loginName` and encrypted passwords can be saved both when creating and editing employees (and managed in bulk from System Setup) even if Nextcloud currently rejects/throttles requests, added `GET /api/admin/integrations/nextcloud/users` and `POST /api/admin/integrations/nextcloud/users/:id/verify`, and added automatic connection verification when opening Nextcloud Talk (`GET /api/chat/talk/rooms`).
   - Added `tests/browser-ui-local.mjs` and `tests/browser-support.mjs` to `.github/workflows/ci.yml` (`browser` job) and added Nextcloud pre-setup regression coverage to `tests/external-security.test.mjs`.

## Git & Release Policy

- **Target branch:** `main` (`origin/main`), preserving `v1.8.4` and all concurrent contributor work (`Codex`, `Copilot`) without creating a premature release tag prior to CI verification and user confirmation of the `v2` tag.
