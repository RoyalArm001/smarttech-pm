# Developer Worklog — Antigravity (`v1.10.8` Automated System Diagnostics, Credential Protection & Self-Healing)

- **Date:** 2026-12-18
- **Worker:** Antigravity (Google DeepMind agent)
- **Workspace / Branch / Base SHA:** `E:\AppS\smarttech-pm\smarttech-pm-server`, branch `main`, base `11e8432` (`v1.10.7`)
- **Target Release:** `v1.10.8` (schema `021`, additive migration preserving all `001..020` checksums)

## 1. Forensic Credential Lifecycle Investigation Findings

1. **CRITICAL — MCP OAuth Password Verification Bypass (`src/mcp-oauth.mjs:580-584`):** `verifyPassword()` returns `{ valid, needsRehash }` (always truthy), but line 584 checked `!passOk` instead of `!passCheck?.valid`. Fixed to check `Boolean(passCheck?.valid)` and wrapped TOTP `decryptField()` at lines 623 & 1186 in safe `try/catch`.
2. **HIGH — Soft-Deleted User Breaks Backups & Updates (`src/sqlite-backup.mjs:1082,1102` vs `src/user-deletion.mjs:676`):** Soft-deleting an employee sets `user_integrations.status = 'revoked'`, which was missing from SQLite backup `CHECK` constraints, causing every `pre_update`/`weekly`/`manual` backup to fail. Added `'revoked'` to both `CHECK` constraints.
3. **HIGH — Apparent Credential Disappearance on Decrypt Failure (`src/integrations-google.mjs:439-449`, `src/integrations-routes.mjs:674,733,1062,1184,2055`):**
   - `ensureFreshGoogleConnection()` ignored `conn.decryptError` and overwrote `user_integrations.status` to `'needs_reauth'`.
   - Nextcloud admin `/verify` returned `409 INTEGRATION_NOT_CONFIGURED` ("Пароль не сохранён"), user `/test` returned `409 INTEGRATION_NOT_CONNECTED`, Talk `/rooms` returned `UPSTREAM_ERROR`, and admin `/self-test` silently reported `ok: true, accountOk: null`.
   - All paths now accurately surface `INTEGRATION_DECRYPT_ERROR` while preserving encrypted ciphertext untouched.
4. **MEDIUM — Credential Clobbering on Admin Edit (`src/integrations-store.mjs:159`, `src/integrations-routes.mjs:1004`, `public/app.js:7290,7585`):**
   - Guarded `upsertIntegration` against clearing existing `access_secret_enc` with `NULL` unless explicitly requested.
   - Preserved existing custom `login_name` when `loginName` is omitted on preconfigured credential save.
   - Added dirty-tracking (`ncPasswordDirty`, `ncLoginDirty`, `loadedNcReady`) in `editUser()` so browser password-manager autofill cannot silently overwrite Nextcloud passwords on unrelated employee edits.
5. **MEDIUM/LOW — Env Consistency & Session Revocation (`app.js:170`, `lib/deployment.mjs:121`, `src/routes.mjs:1506`):**
   - Added `VAPID_|EXPO_` to Passenger `envKeyPattern` in `app.js`.
   - Aligned `lib/deployment.mjs` `loadSharedEnv(ctx)` to clear stale inherited `process.env` keys absent from `shared/.env`.
   - Revoked active MCP connections on self password change (`PUT /api/me/password`).

## 2. Implemented Architecture (`v1.10.8`, Schema `021`)

- **Schema `021`:** `migrations/021_system_diagnostics_and_recovery.sql` (`diagnostic_settings`, `diagnostic_runs`, `update_diagnostic_baselines`, `diagnostic_recovery_actions`), wired into `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`, `src/mysql-migrate.mjs`, `version.json`, and `.github/workflows/ci.yml`.
- **Diagnostics, Self-Healing & Overload Engine (`src/diagnostics.mjs`, `src/diagnostics-routes.mjs`, `scripts/diagnostics.mjs`, `src/app.mjs`, `src/http.mjs`, `src/routes.mjs`):**
  - Stage A local checks (0 outbound requests) + Stage B budgeted external verification (disabled by default, profile-only, `429`-aborting).
  - Pre-update baseline (11 mandatory checks + disk mirror `shared/diagnostics/baseline-<uuid>.json`) & post-update integrity verification (14 checks with `audit_logs` authorized concurrent password change recognition) wired directly into `lib/deployment.mjs`.
  - Bounded idempotent self-healing recovery (`runSafeRecovery`) + 6-tier server overload protection deferring background work under resource pressure.
- **Super Admin Diagnostics UI (`#system/diagnostics`, `public/system-admin.js`, `public/app.js`, `public/app.css`, `public/i18n.js`):**
  - 5 sub-tabs (**System Health**, **Employee Account Diagnostics**, **Integration Diagnostics**, **Update Diagnostics**, **Diagnostic History**) with full HY/RU/EN translations and sanitized JSON report download.
- **Docs:** Created `docs/operations/DIAGNOSTICS-AND-RECOVERY.md`, updated `CHANGELOG.md` and `docs/audit/WORK-REPORT.md`.

## 3. Verification

- `node --test tests/diagnostics-and-recovery.test.mjs`: **7/7 PASS** (15-employee dataset, MCP password fix, revoked SQLite backup CHECK, decrypt errors, Stage A 0-request checks, pre/post-update baselines, concurrent password change, regression rollback signal, low-disk/tamper blocking, bounded self-healing, Stage B budget & 429 abort, RBAC).
- `node --test tests/i18n-ui.test.mjs`: **2/2 PASS** (zero duplicate keys, zero missing translations, zero inline styles/scripts).
- `node tests/browser-system-admin.mjs` (Playwright Chromium): **PASS** (all 5 Diagnostics sub-tabs + Nextcloud Control + Employee Management filters verified in RU/EN/HY, dark/light, desktop/tablet/mobile with zero server/console errors).
- Full build/release & regression suite executed below; live production verification on `https://bebest.am` remains pending deployment after 9/9 GitHub Actions CI passes.
