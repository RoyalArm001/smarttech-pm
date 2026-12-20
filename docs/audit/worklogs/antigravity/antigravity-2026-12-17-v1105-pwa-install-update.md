# Developer Worklog — Antigravity (`v1.10.5` PWA Install Experience, Manifest Enhancements & Installed App Update Flow)

- **Date:** 2026-12-17
- **Worker:** Antigravity (Google DeepMind agent)
- **Workspace / Branch / Base SHA:** `E:\AppS\smarttech-pm\smarttech-pm-server`, branch `main`, base `98a1a82` (`v1.10.4`)
- **Target Release:** `v1.10.5` (schema `019`, zero DB/API/dependency changes)

## 1. Findings

1. **Why browsers did not prominently offer PWA install:**
   - `public/app.js` called `event.preventDefault()` on `beforeinstallprompt` (suppressing the browser's default install prompt), while `#btnInstallPwa` was only rendered inside **Настройки → Уведомления** (`#settings/notifications`).
   - `public/manifest.webmanifest` lacked `screenshots` (`wide` + `narrow`), required for Chrome's Richer Install UI and flagged as the sole warning in PWABuilder.
2. **Why installed PWA updates could be missed or unclear for regular users:**
   - `controllerchange` → `GET_VERSION` → `smarttech:sw-version` did not invoke `schedulePwaReload` when a new build activated in the background.
   - When auto-reload was deferred by an open modal or unsaved draft, non-super-admin users had no persistent update banner (only a brief toast).
3. **PWABuilder Action Items triaged:**
   - **Applicable & implemented:** `screenshots` (`wide` + `narrow`), `categories`, `prefer_related_applications`, `related_applications`, `display_override`, `lang`, `dir`, `shortcuts`, `launch_handler`, `edge_side_panel`, Service Worker `sync` and `periodicsync`.
   - **Intentionally skipped (N/A for SmartTech PM):** `iarc_rating_id` (Store-only), `scope_extensions` (single origin), `file_handlers`, `protocol_handlers`, `note_taking`, `share_target` (no dedicated share-upload flow), `widgets`, `window-controls-overlay`, `tabbed`.

## 2. Changes Made

- `public/screenshot-wide.png` (`1280×720`) & `public/screenshot-narrow.png` (`540×960`): synthetic branded PWA screenshots (zero PII).
- `public/manifest.webmanifest`: bumped version to `1.10.5` / `v1.10.5`; added `lang`, `dir`, `display_override`, `categories`, `prefer_related_applications: false`, `related_applications: []`, `launch_handler`, `edge_side_panel`, `screenshots`, and 4 `shortcuts` (`/#dashboard`, `/#board`, `/#projects`, `/#chat`).
- `public/sw.js`: added screenshot assets to `SHELL_ASSET_RE`; added safe `sync` (`smarttech-reconnect-sync`) and `periodicsync` (`smarttech-version-sync`) listeners that call `self.registration.update()` and notify clients without caching `/api/` JSON.
- `src/http.mjs`: stamped `webBuildId` cache busting onto manifest `screenshots` and `shortcuts[].icons`, and included both screenshots in `buildHash`.
- `public/index.html`, `public/app.js`, `public/i18n.js`: added top-bar `#quickInstallPwaBtn` (Chrome/Edge/Android + iOS Safari), dismissible workspace `#pwaInstallBanner` (`smarttech-pwa-install-dismissed` in `localStorage`, cleared on `appinstalled`), universal `#pwaClientUpdateBanner` with 1-click "Обновить приложение", fixed `smarttech:sw-version` reload check, safely registered `sync` / `periodicSync`, and added HY/EN/RU translations.
- `version.json`, `package.json`, `package-lock.json`, `README.md`, `CHANGELOG.md`, `scripts/build.mjs`, `.github/workflows/ci.yml`, `tests/system-admin-center.test.mjs`, `tests/browser-pwa.mjs`: bumped release version to `1.10.5`, verified screenshot packaging in build and CI release bundle checks, and extended Playwright R35 PWA verification.
- `docs/audit/WORK-REPORT.md` & `docs/audit/worklogs/antigravity-2026-12-16-auto-update-fix.md`: consolidated `v1.10.4` and `v1.10.5` into the shared audit register and separated worklogs cleanly by release.

## 3. DB / API / Config / Dependency Impact

- None. No migrations, no API contract changes, no config/secret changes, and no dependency changes.

## 4. Verification & Residual Risks

- Local verification executed on Windows / Node `v24.19.0`:
  - `npm run build` & `npm run release`: **PASS** (`Backend checked and production web assets built.`, `Created smarttech-pm.json`, verified `1.10.5` bundle with `127` files including `public/screenshot-wide.png` and `public/screenshot-narrow.png`).
  - `node --test tests/i18n-ui.test.mjs tests/external-security.test.mjs tests/system-admin-center.test.mjs`: **41 passed / 0 failed / 0 skipped**.
  - `node tests/browser-pwa.mjs` (Playwright Chrome + isolated MariaDB `11.4.14` on `127.0.0.1:3319`, cleaned up afterward): **PASS** (`PASS R35 PWA: manifest v1.10.5 standalone, SW activated (1 cache), VAPID push ready, zero page errors`).
- Production HTTPS install prompt behavior on physical Android / iOS / desktop Chrome and a live PWABuilder rescan remain unverified until `v1.10.5` CI passes and the release is deployed to `https://bebest.am`.
- Publication: Authorized by user for `v1.10.5` commit, push, and tag (`main` + `v1.10.5` triggers automatic GitHub Actions CI & GitHub Release publication).
