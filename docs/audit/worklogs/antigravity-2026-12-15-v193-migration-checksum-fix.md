# Antigravity Worklog — v1.9.3 Migration `012` Checksum Decoupling & Diagnostics Fix (2026-12-15)

- **Worker identity:** Antigravity (Google DeepMind agent)
- **Base commit:** `151a953efafe911b08ed85a63b8c92ac3b9e0608` (`v1.9.2`, branch `main`)
- **Release version:** `1.9.3` (schema `018`)

## Root Cause Analysis (`v1.8.5` / schema 016 → `v1.9.2` `MIGRATION_CHECKSUM_MISMATCH`)

1. `012_unified_mysql_exclusive.sql` is a virtual entry in `SCHEMA_LEDGER` without a standalone `.sql` file under `migrations/`.
2. Previously, `computeMysqlLedgerChecksum('012', '012_unified_mysql_exclusive.sql')` hashed `UNIFIED_TABLES_DDL.join('\n')`. Because `v1.9.0` appended schema 017/018 tables to `UNIFIED_TABLES_DDL`, the computed digest shifted:
   - `v1.8.2`, `v1.8.3`, `v1.8.4`, `v1.8.5` (independently verified against all Git tags): `38279c987f71f6dec852eecdf201af834a88778a14f72b16a0a5d376d7c9b27c`
   - `v1.9.0`, `v1.9.1`, `v1.9.2` (independently verified against all Git tags): `e7b196d8083434290a01e84b3c6fe645764e61e88c1bd095fcc90291be5488ff`
   - All `.sql` files in `migrations/` across `v1.7.8`–`v1.9.2` were independently checked; no other unrecorded historical checksum divergence exists (`016` from `v1.7.8` was already registered).
3. Additionally, `summarizeSubprocessOutput` in `lib/deployment.mjs` selected the last non-empty stderr line, which for unhandled Node.js exceptions in `scripts/migrate.mjs` was the trailing `Node.js v22.23.5` line instead of the actual error message and `MIGRATION_CHECKSUM_MISMATCH` code.

## Implemented Corrections

- `src/mysql-schema.mjs`:
  - Added `VIRTUAL_MIGRATION_CHECKSUMS` pinning `'012'` permanently to `'e7b196d8083434290a01e84b3c6fe645764e61e88c1bd095fcc90291be5488ff'` (decoupled from mutable `UNIFIED_TABLES_DDL`).
  - Added `'012': new Set(['38279c987f71f6dec852eecdf201af834a88778a14f72b16a0a5d376d7c9b27c'])` to `HISTORICAL_MIGRATION_CHECKSUMS`.
  - Preserved strict `MIGRATION_CHECKSUM_MISMATCH` rejection for any unrecognized/tampered checksum in both `schema_migrations` and `work_schema_migrations`.
- `lib/deployment.mjs` & `scripts/migrate.mjs`:
  - Exported and upgraded `summarizeSubprocessOutput` to extract the real error headline + `[CODE]` while skipping `Node.js vX.Y.Z`, stack frames, and brace/caret noise.
  - Added structured `[MIGRATE_ERROR] [CODE] message` stderr handler in `scripts/migrate.mjs`.
- Tests updated: `tests/external-security.test.mjs`, `tests/database-and-backup.test.mjs`, `tests/mariadb-upgrade-ci.mjs`, `tests/system-admin-center.test.mjs`.
- Metadata bumped: `1.9.2 -> 1.9.3` across `version.json`, `package.json`, `package-lock.json`, `public/manifest.webmanifest`, `README.md`, `docs/AI-PROMPTS.md`.
