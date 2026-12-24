# Antigravity Worklog — 2026-12-24 (`v2.1.7` Personal Workspace Customization & Intelligent User Onboarding)

- **Worker:** Antigravity (Google DeepMind agent)
- **Branch / Base:** `main` at `2e7a5ad` (`v2.1.6`) → **`v2.1.7`** (Schema **`030`**)
- **Scope:** Implement comprehensive per-employee personal workspace customization (backgrounds, themes, accents, font size, density, sidebar mode, 6 role-recommended templates, drag-and-drop 13-widget dashboard, navigation ordering/pinning/hiding/shortcuts), 7-step new employee onboarding wizard, reusable spotlight guided tour engine, and Super Admin onboarding & defaults management.
- **Changes:**
  - `migrations/030_workspace_customization_and_onboarding.sql`, `src/db/mysql-schema.mjs`, `src/db/sqlite-backup.mjs`: Additive Schema `030` adding `user_workspace_backgrounds`, `user_onboarding_state`, `workspace_admin_defaults` (historical `001..029` untouched).
  - `src/routes/settings-routes.mjs`, `src/routes/workspace-customization.mjs`, `src/routes/routes.mjs`, `src/diagnostics/diagnostics.mjs`: Versioned `workspaceConfig` (`schemaVersion: 2`) preserving exact `/api/me/preferences` contract, strict allow-list validation, private PNG/JPEG/WebP background endpoints (SVG rejected), onboarding lifecycle endpoints, lightweight dashboard feed (zero Nextcloud calls), Super Admin onboarding defaults (never overwriting personal prefs), explicitly confirmed workspace reset, `diagnoseWorkspaceCustomizationLocal(db)`, constant `GET /api/state` SQL count (`8`).
  - `public/js/features/workspace-customizer.js`, `public/js/features/onboarding-tour.js`, `public/js/admin/onboarding-admin.js`, `public/js/core/app.js`, `public/styles/app.css`, `public/js/core/i18n.js`, `public/index.html`, `public/sw.js`, `src/core/http.mjs`: Complete customization studio, CSP-safe background layer with readability scrim, drag-and-drop + accessible 13-widget dashboard, sidebar reordering/pinning/hiding/shortcuts, 7-step onboarding wizard (never interferes with password change/mandatory 2FA), spotlight guided tour, Super Admin panel (`#onboarding`), and 182 new HY/RU/EN translation keys (0 duplicates).
  - `tests/features/workspace-onboarding.test.mjs`, `tests/features/i18n-ui.test.mjs`, and schema `030` updates across 6 existing test files.
- **Verification (local):**
  - 17/17 API workflow & security checks PASS (`GET /api/state`: `small=8, big=8`).
  - Live Playwright Chrome E2E & 8 visual screenshots (`ws-01`..`ws-08`): **0 console/page errors, 0px mobile overflow**, role badge translation + 3×2 admin grid polishes applied after inspection.
  - `tests/features/i18n-ui.test.mjs`: **2/2 PASS**; SQLite migrations (`v1.0.0→030`, `007→030`, `005→030`): **PASS**.
  - `verify-everything.mjs` build/release/unpack verification run before commit.
- **Database/API/Config Impact:** Additive Schema `030`; new endpoints under `/api/me/*`, `/api/workspace/dashboard-feed`, `/api/admin/onboarding*`; zero extra Nextcloud requests; zero new npm dependencies.
