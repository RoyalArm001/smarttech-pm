# Antigravity Worklog — v1.9.1 MySQL Backup Streaming & Quarantine Fix (2026-12-15)

- **Worker identity:** Antigravity (Google DeepMind agent)
- **Base commit:** `6d712aee417a4e60ec73e6274cdcdc7b09132d45` (`1.9.0`, branch `main`)
- **Release version:** `1.9.1` (tag `v1.9.1`, schema `018`)

## Root Cause Analysis (`v1.8.5 -> v1.9.0` failure)

- During `v1.8.5 -> v1.9.0` installation on cPanel, the worker entered `backup()` (`pre_update` encrypted MySQL->SQLite snapshot inside `mysqlDb.tx(...)`).
- Unbounded `SELECT ... FROM <table>` exports in `src/sqlite-backup.mjs` coupled with quadratic `Buffer.concat` and the hardcoded 32 MB `MySQL response buffer limit exceeded` socket destruction in `src/mysql-wire.mjs` (plus default 15s query timeout in `src/mysql-db.mjs`) caused `PROTOCOL_CONNECTION_LOST` inside the active MySQL transaction -> `MySQL transaction connection lost; transaction aborted`.
- Once recorded in `failedRelease`, subsequent `runCpanelGitSync` (`sync`) calls skipped `v1.9.0` while logging `"Обновлений нет · Актуальная версия v1.8.5"`.

## Implemented Changes

1. `src/mysql-wire.mjs`: Rewrote `createPacketReader` to parse complete packets eagerly into a FIFO queue (avoiding O(N^2) buffer copies), increased `MAX_WIRE_RESPONSE_BYTES` to `256 * 1024 * 1024` (256 MB), and enabled TCP keepalive (`10s`).
2. `src/mysql-db.mjs`, `lib/deployment.mjs`, `scripts/backup.mjs`, `scripts/migrate.mjs`, `scripts/restore.mjs`: Added configurable `queryTimeoutMs` (default 15s; 120s for maintenance/backup/migration/restore connections).
3. `src/sqlite-backup.mjs`: Replaced unbounded whole-table `SELECT` calls for single-column integer-PK tables inside `exportMysqlToSqliteSnapshot` with keyset-paginated batches (`LIMIT 25` for `documents`/`user_avatars`/`audit_logs`, `LIMIT 250` for other autoInc tables) running within the same `REPEATABLE READ` transaction with 120s query timeout.
4. `lib/autoupdate.mjs`, `lib/git.mjs`, `public/system-admin.js`: Updated `runCpanelGitSync` job message to explicitly display quarantined status (`Релиз vX.Y.Z пропущен (карантин после сбоя)`), added `cacheMs` + in-flight deduplication for `{ fetch: false }` Git checks across `/api/system` & `/api/admin/system/overview`, and parallelized Update Center API fetches.
5. `tests/system-admin-center.test.mjs`, `tests/external-security.test.mjs`: Added 36 MB MySQL wire stream test, 32-row keyset batching test, and quarantine message regression test; updated version strings to `1.9.1`.

## Follow-up Root Cause & Fix — CI #192 (`Access denied (using password: NO)`)

- **Root Cause:** In `src/config.mjs:616`, `cfg.mysqlConfig.password` is intentionally defined with `enumerable: false` so `JSON.stringify` / diagnostics cannot leak database passwords. In commit `7012d20`, 5 sites (`lib/deployment.mjs` lines 72 & 475, `scripts/{backup,migrate,restore}.mjs`) constructed `{ ...cfg.mysqlConfig, queryTimeoutMs: 120000 }`. JavaScript object spread copies only own enumerable properties, silently dropping `password` (`undefined` -> `''`), causing `MySQL/MariaDB authentication failed` / `Access denied (using password: NO)` on all 4 `server` CI jobs (7 MySQL-backed tests per runtime) and `hosting` (`tests/passenger.sh` + `mariadb-upgrade-ci.mjs`).
- **Fix:** Added a second constructor options argument to `MysqlDatabase(config, { auditDb = null, queryTimeoutMs = null } = {})` in `src/mysql-db.mjs`, removed all `{ ...cfg.mysqlConfig }` spreads in `lib/deployment.mjs` and `scripts/{backup,migrate,restore}.mjs` so `cfg.mysqlConfig` is passed directly, added `detachSocket()` to `createPacketReader` before `tls.connect` in `src/mysql-wire.mjs`, and added a mock-wire + static-spread regression test in `tests/system-admin-center.test.mjs` (7/7 PASS locally).
