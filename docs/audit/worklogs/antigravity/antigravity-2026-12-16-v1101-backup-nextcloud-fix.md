# Developer Worklog — Antigravity (`v1.10.1` Production Backup `CHECK` Fix, 60-Table Schema Audit, Nextcloud `v1.8.5` Restoration & Admin UI Stability)

- **Date:** 2026-12-16
- **Worker:** Antigravity (Google DeepMind agent)
- **Baseline:** `v1.10.0` (commit `90d7ea4`, schema `019`)
- **Target Release:** `v1.10.1` (schema `019`, no destructive DB changes, no historical migration edits)

## 1. Root Cause of `v1.10.0` Production Update Failure (`2026-12-16 16:52:46`)

- **Reported Error:** `CHECK constraint failed: status IN ('success', 'denied', 'failure')`
- **Failing Operation:** Pre-update encrypted SQLite snapshot export (`exportMysqlToSqliteSnapshot` in `src/sqlite-backup.mjs`).
- **Failing Table & Constraint:** `audit_logs` — `CHECK (status IN ('success', 'denied', 'failure'))` defined in historical migration `migrations/003_pii_documents_mfa_audit.sql:99`.
- **Origin of Incompatible Rows:**
  - `src/monitoring-and-incidents.mjs` (lines 1534 & 1565: `integration.test_connection`, `integration.reconnect`) wrote `status: 'warning'` to MySQL `audit_logs` (where `status VARCHAR(32)` had no `CHECK` constraint).
  - `src/integrations-routes.mjs` (pre-`v1.10.1` `integration.nextcloud_admin_preconfigured`) also wrote `status: 'warning'`.
  - Audited `src/mcp-oauth.mjs` and `src/mcp-server.mjs`: all MCP/OAuth audit calls exclusively use `'success'`, `'denied'`, and `'failure'`.
- **Why Historical Rows Must Be Preserved Verbatim:** `audit_logs` rows are cryptographically linked via SHA-256 `entry_hash` chains (`src/audit-integrity.mjs`). Mutating or discarding `'warning'` rows would break chain integrity.

## 2. Complete 60-Table MySQL vs SQLite Compatibility Audit

Audited all **60** live tables across `src/mysql-schema.mjs` (`UNIFIED_TABLES_DDL`), `TABLE_SPECS`, and `initSqliteBackupSchema` (`src/sqlite-backup.mjs`):

- **Column parity:** `60/60` tables matched with **0 missing or extra columns**.
- **Historical migration integrity:** Verified `migrations/001..019` across published tags `v1.8.5`, `v1.9.0`, `v1.9.1`, `v1.9.2`, `v1.9.3`, and `v1.10.0` — **0 modified historical migrations**.
- **Additional `CHECK` incompatibilities discovered and fixed proactively in `initSqliteBackupSchema`:**
  1. `audit_logs.status`: widened post-migration to `CHECK (status IN ('success', 'denied', 'failure', 'warning', 'error', 'info'))` while recreating all 3 indexes and both append-only immutability triggers (`trg_audit_logs_immutable_upd`, `trg_audit_logs_immutable_del`).
  2. `user_integrations.status` & `integration_connection_history.status`: widened post-migration to include `'rate_limited'` and `'temporarily_unavailable'` alongside `'connected'`, `'disconnected'`, `'needs_reauth'`, `'error'`, and `'unknown'`, preserving all indexes and `admin_preconfigured` `auth_type` support.
  3. `documents.size_bytes`: widened post-migration from legacy `size_bytes <= 10485760` to `CHECK (size_bytes > 0)` to match MySQL `BIGINT` storage for >10 MB documents.
- **Writer Normalization:** Updated `src/monitoring-and-incidents.mjs` (lines 1534, 1565) and `src/integrations-routes.mjs` to emit `'failure'` instead of `'warning'` for new audit entries.
- **Diagnostics:** Enhanced `exportMysqlToSqliteSnapshot` (`src/sqlite-backup.mjs`), `lib/deployment.mjs`, `src/system-admin-routes.mjs`, `public/system-admin.js`, and `public/i18n.js` to report sanitized `phase = 'backup'`, `failingTable`, and `failingConstraint` on backup export failure.

## 3. Nextcloud `v1.8.5` Restoration & Monitoring Isolation

Compared `git show v1.8.5:...` against `v1.10.0` across all Nextcloud files (`src/integrations-net.mjs`, `src/integrations-nextcloud.mjs`, `src/integrations-routes.mjs`, `src/integrations-store.mjs`, `src/monitoring-and-incidents.mjs`):

1. **Restored fast `v1.8.5` connection & auto-connect behavior:**
   - Default `useCapabilitiesCache = true` (10-min per-origin cache in `src/integrations-nextcloud.mjs`).
   - Centralized `ensureAutoConnectedNextcloud(userOrId, { force })` wired across `GET /api/integrations`, `GET /api/chat/talk/rooms`, and all 7 `requireNextcloudConn` Files/Talk/WebDAV endpoints.
   - Case-preserving custom Nextcloud login names (`public/app.js` + `src/integrations-routes.mjs`) and immediate `last_sync_at` synchronization via `syncMonitoringConnectedFields` (`src/integrations-store.mjs`).
2. **Strict Monitoring Isolation from Authentication:**
   - Raised default monitoring interval from `300s` to **`3600s`** (`src/monitoring-and-incidents.mjs`, `public/employee-monitoring.js`), auto-upgrading untouched default rows (`updated_by IS NULL AND check_interval_seconds = 300`) while preserving admin-customized intervals.
   - Separated background circuit breaker key (`bg:${origin}`) from interactive circuit breaker key (`${origin}`) in `src/integrations-net.mjs` so background monitoring 503s/timeouts NEVER open the interactive breaker or block employee login, Files, or Talk.
   - Prevented temporary upstream `429`/`503`/timeout errors and partial Talk-only failures from downgrading already-connected employees (`status = 'connected'`, `last_sync_at`, encrypted `access_secret_enc`) to `'error'` or `'needs_reauth'`, while still refusing to falsely promote never-verified `'needs_reauth'` accounts to `'connected'`.
   - Kept independent Profile/Files/Talk statuses, centralized shared outage incident grouping, and automatic incident resolution on verified recovery.

## 4. Admin Panel `#users` & `#system` Continuous Loading / Modal-Closing Fix

- `public/system-admin.js`: Exported `stopPolling()`, added `silent` mode, replaced destructive full `#view` re-renders during update polling with in-place DOM patching (`#sysUpdateBanner`, `#sysUpdateProgressWrap`, `#sysUpdateHistoryHost`) active only while an update job is `running`/`queued`.
- `public/app.js`: Removed obsolete 5-second `renderSystem()` interval, invoked `SmartTechSystemAdmin?.stopPolling?.()` on route changes and logout, added `hasBlockingUiInteraction()` and `{ background: true }` refresh handling so open dialogs/action menus/forms are never closed mid-interaction.
- `public/employee-monitoring.js`, `src/http.mjs`: Added `loadSeq` race guard in `renderDirectory` and included `employee-monitoring.js` & `system-admin.js` in static build hash calculation.

## 5. Modified Files

- `src/sqlite-backup.mjs`
- `src/monitoring-and-incidents.mjs`
- `src/integrations-net.mjs`
- `src/integrations-nextcloud.mjs`
- `src/integrations-routes.mjs`
- `src/integrations-store.mjs`
- `src/system-admin-routes.mjs`
- `src/http.mjs`
- `lib/deployment.mjs`
- `public/app.js`
- `public/system-admin.js`
- `public/employee-monitoring.js`
- `public/i18n.js`
- `package.json`, `package-lock.json`, `version.json`, `README.md`, `CHANGELOG.md`
- `tests/system-admin-center.test.mjs`, `tests/nextcloud-monitoring-regression.test.mjs`, `tests/browser-system-admin.mjs`, `tests/mariadb-upgrade-ci.mjs`
- `docs/audit/WORK-REPORT.md`, `docs/audit/worklogs/antigravity-2026-12-16-v1101-backup-nextcloud-fix.md`

## 6. Verification Scope & Limitations

- Local offline unit/regression tests, `npm run build`, and real Chromium Playwright browser suites run locally.
- Full MySQL 8.4, MariaDB 10.11 direct upgrade (`v1.7.9`/`v1.8.5` -> `v1.10.1` with 15 `admin_preconfigured` Nextcloud users, historical `'warning'`/`'error'`/`'info'` hash-chained `audit_logs`, `rate_limited` history, `mcp_oauth_clients`, encrypted backup/restore), Apache/Passenger hosting, Expo mobile bundle, and release publishing run on GitHub Actions (`9/9` required).
- Live production (`https://bebest.am`) and real corporate Nextcloud server remain untouched and must be verified by the administrator after installing `v1.10.1` via Update Center.
