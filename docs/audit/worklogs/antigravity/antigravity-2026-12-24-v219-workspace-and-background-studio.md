# Antigravity Worklog — v2.1.9 Complete Workspace & Background Customization (Schema 031)

- **Date:** 2026-12-24
- **Base commit:** `460207d` (`v2.1.8`)
- **Target version:** `2.1.9` (Schema `031`, additive migration `031_background_file_storage.sql`, historical `001..030` untouched)

## Changes
1. **Encrypted Disk Background Storage (Schema `031`):** `migrations/031_background_file_storage.sql`, `src/db/mysql-schema.mjs`, `src/db/sqlite-backup.mjs`, `src/db/backup.mjs`, `src/routes/routes.mjs`, `src/routes/settings-routes.mjs`, `src/routes/workspace-customization.mjs`.
   - New uploads stored AES-256-GCM encrypted (`SWB1`, `0600`) inside `cfg.uploadsDir/workspace-backgrounds/<uuid>.enc`; `data_b64` empty for new uploads; legacy `data_b64` rows remain readable; replaced/deleted files cleaned up; `.enc` files archived in encrypted backups.
   - Added validated `background.fit` (`cover`/`contain`/`tile`) and `background.position` (`center`/`top`/`bottom`/`left`/`right`).
2. **Scenic SVG Background Gallery:** 6 crisp SVGs in `public/assets/backgrounds/bg-*.svg`, allow-listed in `src/core/http.mjs`, cached in `public/sw.js`, flattened cleanly to `/bg-*.svg` in release bundles.
3. **UI/UX Completion:**
   - `public/js/features/workspace-customizer.js`: shared `renderBackgroundStudio`, `renderMiniWorkspacePreview`, `applyPreviewElement`, HTML5 drag-and-drop for both sidebar nav (including visible ↔ hidden drop zones) and dashboard widgets, explicit Preview/Undo/Cancel/Reset/Save controls.
   - `public/js/core/app.js`: mounted `renderBackgroundStudio` inside `Profile → Appearance` (`settings/appearance`); wired `onOpenAppearance` from `settings/workspace`.
   - `public/js/features/onboarding-tour.js`: upgraded Step 2 (`appearance`) with scenic gallery, upload/replace/remove, `fit`/`position`, brightness/blur/opacity sliders, and live mini workspace preview.
   - `public/styles/app.css`: fixed `.ws-bg-layer` (`z-index: 0`) under `#app` (`position: relative; z-index: 1; background: transparent`), `.area-context` contrast pill badge, compact single-line DnD rows, symmetrical 2×2 onboarding grid, mobile button sizing.
   - `public/js/core/i18n.js`: added 30 HY/RU/EN keys (0 missing, 0 duplicates).
4. **Tests:** Updated schema assertions `030 → 031` across 6 test files; expanded `tests/features/workspace-onboarding.test.mjs` with encrypted disk storage, replacement cleanup, legacy `data_b64` fallback, backup inclusion, `fit`/`position` validation, and 2-employee isolation.

## Local Verification
- `check-ws-i18n.mjs`: Missing count `0`.
- `i18n-ui.test.mjs` & `migration-007-to-011.test.mjs`: `3/3` PASS (`008..031`).
- `verify-everything.mjs`: `151` `.mjs` files OK, bundle `inspect()` OK, `31/31` HTTP static checks OK.
- `workspace-v219-shots.mjs` (live Chrome Playwright): `34/34` PASS (`GET /api/state`: `small=8, big=8`, 6/6 scenic SVGs 200, encrypted disk storage + backup archive verified, real HTML5 DnD on sidebar nav + widgets, persistence across logout/login & server restart, 2-employee isolation, 0 post-login browser errors, 0 external Nextcloud requests, 0px mobile overflow).
