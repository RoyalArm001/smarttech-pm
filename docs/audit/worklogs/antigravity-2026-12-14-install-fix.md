# Developer Worklog — Antigravity (Critical v1.7.9 -> v1.8.2 Install Fix & Security Hardening)

- **Worker:** Antigravity (Google DeepMind agent)
- **Date:** 2026-12-14
- **Published `v1.8.2` Reference Commit:** `c2bb636037a906c50b584ce1bdaa2b38b4709d45` (published release untouched per instructions)

## Root Causes (`Build or migration subprocess failed (exit 1)`)

1. `src/mysql-schema.mjs` (`verifyAndRecordMysqlLedgerChecksums`): rejected legitimate historical digests from `v1.7.8` `016_internal_attachment_storage.sql` (`1ced16b51a02a02afc12d052ae59bcfb22278c620021f0b8c2258ea36832c8e7`, prior to `cbccf80`), CRLF variants, and `v1.4.0–v1.5.6` `work_schema_migrations` (`*_workspace_baseline.sql`), throwing `MIGRATION_CHECKSUM_MISMATCH` inside `scripts/migrate.mjs` (`exit 1`).
2. `scripts/migrate.mjs` & `src/config.mjs`: `scripts/migrate.mjs` called `loadConfig(process.env)` without `{ lenientSmtp: true }`, and `inspectEnvReadiness` checked placeholder `ADMIN_PASSWORD` without treating `SETUP_COMPLETED` or `.setup-locked` as locked.
3. `lib/deployment.mjs` & `lib/autoupdate.mjs`: `execFileSync(..., { stdio: 'pipe' })` discarded subprocess stdout/stderr behind a generic `'Build or migration subprocess failed (exit 1)'` message, did not isolate `npm_config_cache`, and lacked quarantine against repeated cron retry of the exact same failed `(version, digest)` release.

## Fixes & Verification

- Upgraded `verifyAndRecordMysqlLedgerChecksums` (`src/mysql-schema.mjs`) to accept LF/CRLF digests, known prior historical digests (`016` v1.7.8), and `*_workspace_baseline.sql` rows in `work_schema_migrations` (upgrading them atomically to canonical digests), while still rejecting arbitrary/tampered checksums.
- Updated `scripts/migrate.mjs` (`{ lenientSmtp: true }`) and `src/config.mjs` (`inspectEnvReadiness` lock detection).
- Added `runDeploymentSubprocess`, `redactDeploymentSecrets`, isolated `tmp/npm-cache`, `lastFailure`, and `failedRelease` quarantine (`lib/deployment.mjs`, `lib/autoupdate.mjs`, `lib/operations.mjs`).
- Included local Security Hardening changes (`src/http.mjs`, `public/*`, `deploy/cpanel-security.htaccess`, `lib/release.mjs`, `scripts/build.mjs`, `public/robots.txt`, `public/.well-known/security.txt`).
- Added regression tests in `tests/external-security.test.mjs` and `tests/phase3-stability.test.mjs`.
