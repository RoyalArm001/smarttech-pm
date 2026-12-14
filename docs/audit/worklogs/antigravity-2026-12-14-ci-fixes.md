# SmartTech PM — Antigravity CI Fix Log (2026-12-14)

- **Worker:** Antigravity
- **Branch:** `main`
- **Base commit:** `4e005dd0e0507039ee9ccefae8158ad6bb3b8415`
- **Authorized scope:** Fix remaining GitHub Actions CI failures after `4e005dd` without weakening security guards or tests.

## Root causes identified from run `49221862435`

1. **`tests/dual-db.test.mjs:436-441`:** Asserted internal diagnostic fields (`error: 'DATABASE_UNAVAILABLE'`, `dbEngine`, `dbConnected`) on public `GET /api/v1/health`, which since `1764ff6` intentionally returns minimal `{ ok: false, status: 'unavailable' }` while full diagnostics move to signed `GET /api/v1/internal/health`.
2. **`scripts/doctor.mjs:20-55`:** Set `setupModeDetected = true` before `loadConfig(..., { allowSetupMode: true })` validated `.setup-locked`, and `check()` discarded the thrown `SETUP_LOCKED` error message, causing `doctor.mjs` to omit `SETUP_LOCKED` from `FAIL ENV` and falsely print `PASS MySQL/MariaDB live DB — Setup Mode`.
3. **Observed transient Node 24 failure in `49221862435`:** `tests/storage-and-files.test.mjs:284` returned HTTP `503` on Node 24 (`server (24)`), while passing on `server (22)`, `server (22.13.0)`, `server (22.23.5)` and prior Node 24 runs (`49120982809`, `49221229241`).

## Changes made

- `tests/dual-db.test.mjs`: Imported `diagnosticHealth` from `./diagnostic-health.mjs`; verified public `/api/v1/health` returns `503` with `{ ok: false, status: 'unavailable' }` and signed `/api/v1/internal/health` returns `503` with `DATABASE_UNAVAILABLE`, `dbEngine: 'mysql'`, `dbConnected: false`.
- `scripts/doctor.mjs`: Moved `setupModeDetected = true` after `loadConfig(..., { allowSetupMode: true })` succeeds, and surfaced `SETUP_LOCKED — ` in `check()` when an error matches `\bSETUP_LOCKED\b` (without exposing secret values).

## Run `49227787814` findings (`ac45da6`)

- Passed: `server (22)` (77/77), `server (22.13.0)` (77/77), `server (24)` (77/77), `browser`, `hosting`, `mobile`, `mysql-staging`.
- Failed: `server (22.23.5)` (76/77) at `tests/security-v132.test.mjs:694` (`POST /api/users` returned `503 DATABASE_UNAVAILABLE` mid-test despite healthy `mysqld`).
- Root cause found in `src/mysql-worker.mjs:35-39`: `tx_begin` set `inTransaction = true` before `ensureConnected()`/`START TRANSACTION` succeeded and lacked dropped-socket reconnect handling prior to transaction start (unlike regular non-transactional queries). Extracted `executeSingleQuery(sql, timeoutMs, allowReconnect)` so initial `tx_begin` can reconnect cleanly before any transactional statement runs, while active transactions still never reconnect or replay writes.

## Verification

- Local: `node --check src/mysql-worker.mjs`, `node --check scripts/doctor.mjs`, `node --check tests/dual-db.test.mjs`, `npm run build`, `npm run release`, `tests/recovery.test.mjs` (`doctor.mjs` read-only test), non-MySQL unit tests (`17 passed, 2 skipped, 2 MYSQL_UNAVAILABLE`), plus isolated `SETUP_LOCKED` `doctor.mjs` smoke check (exit 1, prints `FAIL ENV — SETUP_LOCKED`).
- Database/schema/config/dependencies: None changed.
- CI push & monitoring: Pending next GitHub Actions run.
