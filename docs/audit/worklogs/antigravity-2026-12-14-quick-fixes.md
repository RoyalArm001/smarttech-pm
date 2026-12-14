# Antigravity Work Log — v1.8.1 Quick Fixes (12/12)

- **Date / Time:** `2026-12-14`
- **Worker ID:** `antigravity`
- **Base commit:** `5ce9e5f42204a84853cfcaf9ee8191ec1b5e8f53` (`origin/main`, version kept at `1.8.1`, schema `16`)
- **Scope:** Execute the 12 assigned quick-fix tasks (`H08`, `H02`, `H05`, `N01`–`N05`, `M06`, `M08`, `L02`), add regression tests, preserve existing data/config/credits, update audit reports, commit and push to `origin/main` without releasing a tag.

## 1. Completed Fixes & Modified Files

1. **Task 1 (`H08`) — Resilient startup on invalid optional SMTP configuration:**
   - [src/config.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/config.mjs): Added `lenientSmtp` option to `loadConfig` (`allowSetupMode` default preserved for strict validation), caught missing/unreadable `SMTP_CA_FILE` errors in `lenient` mode, and surfaced `SMTP_USER must be set when SMTP_PASSWORD is provided` cleanly as `smtp.error`.
   - [src/app.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/app.mjs): Updated `createApp` to pass `lenientSmtp: !strictSmtp` and emit a sanitized warning without exposing secrets when optional SMTP fails validation.
   - Regressions: [tests/external-security.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/external-security.test.mjs), [tests/welcome-email-and-profiles.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/welcome-email-and-profiles.test.mjs).

2. **Task 2 (`H02`) — Protect PII columns against `[DECRYPT_ERROR]` overwrite:**
   - [src/routes.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs): Added `resolveEncryptedProfileField` helper on `PUT /api/employees/me` and `PUT /api/employees/:id` rejecting literal `'[DECRYPT_ERROR]'` (`400`) and preserving original encrypted ciphertext when unreadable sibling fields are omitted.
   - [public/app.js](file:///e:/AppS/smarttech-pm/smarttech-pm-server/public/app.js): Updated `openHrProfile` and `#profForm` to clear `'[DECRYPT_ERROR]'` display values, display recovery placeholders/hints, and omit untouched unreadable fields on save.
   - Regressions: [tests/welcome-email-and-profiles.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/welcome-email-and-profiles.test.mjs).

3. **Task 3 (`H05`) — Positive `verified === true` backup acceptance:**
   - [src/backup.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/backup.mjs), [src/storage.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/storage.mjs), [src/routes.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs): Changed `verified !== false` checks to `verified === true` for weekly scheduling, retention replacement/slot counting (`minKeep`), cleanup, and admin backup summaries while preserving existing unverified/legacy archive files on disk.
   - Regressions: [tests/external-security.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/external-security.test.mjs), [tests/database-and-backup.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/database-and-backup.test.mjs).

4. **Task 4 (`N01`) — Repair `scripts/doctor.mjs` health probe protocol:**
   - [scripts/doctor.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/scripts/doctor.mjs): Resolved target origin dynamically from `APP_URL`/`cfg.appOrigin`, avoided strict failure on optional invalid SMTP during `doctor`, accepted public `/api/v1/health` `{ ok }` without leaked `instance`, and added signed `/api/v1/internal/health` inspection via `healthProbeRequest` & `isHealthyRelease` (including Setup Mode `503 setup_required`).
   - Regressions: [tests/recovery.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/recovery.test.mjs).

5. **Task 5 (`N02`) — Eliminate maintenance `503` downtime when no update exists:**
   - [lib/maintenance.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/lib/maintenance.mjs): Restricted `'sync'` maintenance lock to active mutation (`state='running' AND progress>=60`).
   - [lib/autoupdate.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/lib/autoupdate.mjs): `runCpanelGitSync` inspects Git & GitHub Releases before calling `drainRequests` and skips `drainRequests`/`restart.txt` when up to date.
   - [lib/deployment.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/lib/deployment.mjs): Deferred `drainRequests(db)` inside `'install'` until after version check, staging download, asset verification, and schema check.
   - [src/routes.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs): `POST /api/system/install` returns `noUpdateAvailable` cleanly without queuing a maintenance job when an active pointer is already current.
   - Limitation note: Once a genuine `'install'` job is explicitly enqueued via `opsMod.enqueue(db, 'install')`, `maintenanceStatus` remains `active` across staging build as asserted by `tests/maintenance.test.mjs`.
   - Regressions: [tests/external-security.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/external-security.test.mjs), [tests/autoupdate.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/autoupdate.test.mjs).

6. **Task 6 (`N03`) — Skip automatic rollback during Setup Mode:**
   - [lib/autoupdate.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/lib/autoupdate.mjs): Updated `quickHealthProbe` to recognize `setup_required`/`setupMode` on `503` and updated `runHealthWatchdogWithSelfHeal` to return `SETUP_REQUIRED` (`skippedRollback: true`) without modifying `active.json`.
   - Regressions: [tests/external-security.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/external-security.test.mjs), [tests/autoupdate.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/autoupdate.test.mjs).

7. **Task 7 (`N04`) — Remove duplicate `POST /api/tasks/:id/duplicate` route:**
   - [src/routes.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs): Removed unreachable second `POST /api/tasks/:id/duplicate` handler (`L2776-2976`) and carried forward `deleted_at IS NULL` filtering on the active canonical route.
   - Regressions: [tests/external-security.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/external-security.test.mjs), [tests/api.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/api.test.mjs).

8. **Task 8 (`N05` UI) — Failed update screen & reload guard:**
   - [public/maintenance.js](file:///e:/AppS/smarttech-pm/smarttech-pm-server/public/maintenance.js): Prevented `freshPage(..., { force: true })` when `status.state === 'failed'` or when neither build nor version changed; added `#maintenanceDismiss` close control keeping the live working release running cleanly.
   - Regressions: [tests/external-security.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/external-security.test.mjs).

9. **Task 9 (`N05` CI) — Execute preview browser tests in GitHub Actions:**
   - [.github/workflows/ci.yml](file:///e:/AppS/smarttech-pm/smarttech-pm-server/.github/workflows/ci.yml): Added `node tests/browser-file-preview.mjs` under the `browser` job.
   - Regression assertion: [tests/external-security.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/external-security.test.mjs).

10. **Task 10 (`M06`) — Multi-project discussion attachment access:**
    - [src/storage.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/storage.mjs): Replaced `LIMIT 1` lookup in `canUserAccessFile` with `db.all(...)` iterating all distinct linked discussion projects.
    - Regressions: [tests/external-security.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/external-security.test.mjs), [tests/project-discussions.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/project-discussions.test.mjs).

11. **Task 11 (`M08`) — Homonym-safe explicit mention resolution:**
    - [src/mentions.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/mentions.mjs): Created shared `resolveExplicitAndTextMentions` helper consuming one `@FullName` per selected ID and suppressing duplicate-name implicit matches.
    - [src/routes.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs), [src/discussion-routes.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/discussion-routes.mjs): Migrated both task and discussion mention resolution to `resolveExplicitAndTextMentions`.
    - [public/app.js](file:///e:/AppS/smarttech-pm/smarttech-pm-server/public/app.js): Updated `renderMentionBodyHtml` (per-name ordered cursor mapping repeated mentions to distinct IDs), `syncFromText` (occurrence counting), and `renderMenu` (email/ID sub-label when duplicate names appear).
    - Regressions: [tests/external-security.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/external-security.test.mjs), [tests/project-discussions.test.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/project-discussions.test.mjs).

12. **Task 12 (`L02`) — Align documentation with `1.8.1` state:**
    - [README.md](file:///e:/AppS/smarttech-pm/smarttech-pm-server/README.md), [CHANGELOG.md](file:///e:/AppS/smarttech-pm/smarttech-pm-server/CHANGELOG.md), [docs/AI-PROMPTS.md](file:///e:/AppS/smarttech-pm/smarttech-pm-server/docs/AI-PROMPTS.md): Updated versions (`1.8.1` baseline, `v1.7.9` latest published tag), documented quick fixes, removed unsupported `v1.7.9` fullscreen claim, and preserved all existing AI credits/logos and human contributors.

## 2. Verification Summary

- `npm run build`: PASS (`Backend checked and production web assets built`)
- `npm run release`: PASS (`Created smarttech-pm.json`)
- Offline & local verification suites (Windows local environment without MySQL server):
  - `node --test tests/external-security.test.mjs tests/health.test.mjs tests/i18n-ui.test.mjs tests/qr.test.mjs tests/audit-v148.test.mjs`: `18/18` PASS
  - `node --test --test-name-pattern='doctor\.mjs' tests/recovery.test.mjs`: `2/2` PASS
  - `node --test --test-name-pattern='(maintenance closes|workers drain)' tests/maintenance.test.mjs`: `2/2` PASS
  - `node --test --test-name-pattern='stored MySQL password|Git fast-forward sync|Setup Token' tests/bug-audit.test.mjs`: `3/3` PASS
  - `node tests/browser-file-preview.mjs`: `1/1` PASS
- Full MySQL-backed server/browser/hosting/staging/mobile test verification runs on GitHub Actions upon pushing to `origin/main`.
