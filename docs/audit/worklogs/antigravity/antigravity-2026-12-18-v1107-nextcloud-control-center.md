# Developer Worklog — Antigravity (`v1.10.7` Nextcloud Server Overload Prevention, Control Center & Employee Filter UI)

- **Date:** 2026-12-18
- **Worker:** Antigravity (Google DeepMind agent)
- **Workspace / Branch / Base SHA:** `E:\AppS\smarttech-pm\smarttech-pm-server`, branch `main`, base `ca35588` (`v1.10.6`)
- **Target Release:** `v1.10.7` (schema `020`, additive migration preserving all `001..019` checksums)

## 1. Complete Nextcloud Request Audit Findings

Inspected all outbound Nextcloud request sources across backend (`src/integrations-net.mjs`, `src/integrations-nextcloud.mjs`, `src/integrations-routes.mjs`, `src/monitoring-and-incidents.mjs`, `src/mcp-server.mjs`, `src/app.mjs`) and frontend (`public/app.js`, `public/integrations.js`, `public/sw.js`, `public/system-admin.js`):

1. **Continuous Background Unread Talk Polling (Primary Amplification Source):** `public/app.js` called `refresh({ background: true })` every `30s` and on `visibilitychange`/`pageshow`, triggering `SmartTechIntegrations.syncUnreadSummary()` → `GET /api/chat/talk/rooms` every `60s` per open browser tab per employee with no cross-tab coordination, no Super Admin toggle, and only a `5s` per-process `roomsCache`. For 20 employees × 3 open tabs = 60 Nextcloud Talk room queries/min while users were not even in Chat.
2. **Aggressive Active Chat Polling (`5s`–`20s`) & Redundant Open Calls:** `public/integrations.js` polled `/api/chat/talk/:token/messages` every `5s` per tab without cross-tab sharing or server-configured interval, and called both `/api/integrations` and `/api/chat/talk/rooms` on every Chat open.
3. **Multi-Endpoint Scheduled Monitoring Sweeps (`3–4` req/employee):** Every scheduled sweep called `/cloud/user`, `/cloud/capabilities` (with a 32-entry per-worker LRU that thrashed above 32 employees), WebDAV `PROPFIND /remote.php/dav/files/<user>/`, and Talk `/apps/spreed/api/v4/room` for every active employee.
4. **Per-Process In-Memory-Only Throttles & Unbounded Queues:** `upstreamHostScheduler`, `upstreamBreakers`, `UserRateLimiter` (up to `235 req/min` per user per worker!), and caches lived only in per-worker RAM — multiplying traffic by Passenger worker count `P` and losing all cooldowns/circuit state on worker recycles.
5. **Direct Unthrottled Callers:** `src/mcp-server.mjs` called `listTalkRooms`, `fetchTalkMessages`, and `searchNextcloudFiles` directly without route guards. `public/sw.js` does NOT call Nextcloud directly (only checks `/api/v1/client-version` and SW registration).
6. **Root Causes of `INC-BACD4F75` (Talk `REMOTE_ACCESS_REQUIRED`, 2x) & `INC-0C534479` (Files `REMOTE_ACCESS_REQUIRED`, 15x):**
   - Disguised HTTP `403` responses from Nextcloud brute-force protection / WAF / ModSecurity (`Retry-After`, `X-Nextcloud-Bruteforce`, `X-RateLimit-Remaining: 0`, `CF-Mitigated`, brute-force body) were unconditionally classified as `REMOTE_ACCESS_REQUIRED`.
   - Re-saving preconfigured credentials overwrote previously verified Nextcloud `account_id` UID with email `loginName`, causing WebDAV `/remote.php/dav/files/<email>/` to return `403` even while `/cloud/user` accepted email Basic Auth.
   - Scheduled background sweeps repeatedly probed Files/Talk, accumulating 15 recurring `REMOTE_ACCESS_REQUIRED` occurrences on connected accounts.
7. **Employee Management UI Defect:** `public/app.css` rule `.filters input { min-width: min(170px, 100%) }` stretched every `<input type="checkbox">` inside `.emp-dir-filters` to `170px` wide; Role and Unresolved/Resolved Incident filters were missing.

## 2. Implemented Corrections

- **Schema `020` (`migrations/020_nextcloud_control_and_telemetry.sql`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`, `version.json`):** Added 4 additive tables (`nextcloud_control_settings`, `nextcloud_runtime_state`, `nextcloud_rate_buckets`, `nextcloud_request_metrics`) in MySQL and SQLite backup/restore without touching `001..019` checksums.
- **Centralized Governor & Telemetry (`src/nextcloud-control.mjs`):** Implemented operating modes (`manual`, `balanced`, `automatic`), 9 independent feature toggles, 12 protection limits, persistent emergency controls (`pauseBackground`, `suspendAll`), distributed global/per-user RPM buckets, bounded priority concurrency queues (`max 20`), in-flight deduplication, shared cooldown/circuit state, single-probe `half_open` recovery, high-latency adaptive background suspension, disguised-`403` brute-force detection, zero-secret minute/hour telemetry rollups, and Super Admin APIs (`/api/admin/nextcloud/control`, `/emergency`, `/runtime/reset`, `/dashboard`, `/api/integrations/nextcloud/client-policy`).
- **Full Caller Integration (`src/integrations-nextcloud.mjs`, `src/integrations-routes.mjs`, `src/monitoring-and-incidents.mjs`, `src/mcp-server.mjs`, `src/routes.mjs`, `src/app.mjs`):** Routed 100% of outbound Nextcloud calls through `governedNextcloudRequest`; raised capabilities cache to 256 entries / 15m TTL; added Talk `v4` → `v1` fallback on `404`/`405`; preserved verified `account_id` on preconfigured save and added one-shot WebDAV email-UID `403` self-heal; made scheduled sweeps profile-only unless Files/Talk background checks are explicitly enabled; wired hourly telemetry pruning.
- **Frontend & UI (`public/integrations.js`, `public/system-admin.js`, `public/app.js`, `public/employee-monitoring.js`, `public/app.css`, `public/i18n.js`):** Added cross-tab `BroadcastChannel` + `localStorage` leader throttling and policy enforcement in `public/integrations.js`; built Super Admin **Nextcloud Control** tab (`#system/nextcloud`) with emergency controls, `1h`/`24h`/`7d`/`30d` SVG charts, KPIs, component/employee tables, mode selector, 9 toggles, and 12 limits; fixed `.filters input` checkbox stretching and upgraded `.emp-dir-filters` with Role, Unresolved Incidents, and Resolved Incidents filters across HY/RU/EN.
- **Documentation (`docs/integrations/NEXTCLOUD-CONTROL.md`, `CHANGELOG.md`, `README.md`, `docs/audit/WORK-REPORT.md`):** Documented all settings, defaults, operating modes, and protections.

## 3. DB / API / Config / Dependency Impact

- **DB:** Additive schema `020` (4 new tables); all historical migration checksums `001..019` preserved; SQLite backup/restore covers all 64 tables.
- **API:** Additive Super Admin endpoints `/api/admin/nextcloud/*`, `/api/integrations/nextcloud/client-policy`, additive `nextcloudPolicy` in `/api/state` & `/api/integrations`, additive `role`/`unresolvedIncidents`/`resolvedIncidents` query params in `/api/employees/directory`. No breaking changes.
- **Dependencies / Config:** Zero new npm dependencies; zero required `.env` changes; conservative defaults automatically applied for existing installations.

## 4. Verification & Residual Risks

- Local verification (Windows, Node `v24.19.0`, isolated MariaDB `11.4.14`, Playwright Chromium):
  - `node --test tests/i18n-ui.test.mjs`: **2 passed / 0 failed**.
  - `node tests/browser-system-admin.mjs`: **PASS** (`#system/nextcloud` Control Center + `#users` Employee Management filter bar verified across RU/EN/HY, dark/light, desktop 1440×900, tablet 820×1024, mobile 390×844).
  - `node tests/browser-integrations.mjs`: **PASS** (`Desktop + PWA` and `Mobile iPhone`).
  - Full `tests/*.test.mjs` suite on isolated MariaDB `11.4.14` (144 initially passing + final 38/38 passing re-run of all 8 affected suites including `nextcloud-control-load.test.mjs`, `nextcloud-monitoring-regression.test.mjs`, `database-and-backup.test.mjs`, `dual-db.test.mjs`, `integrations-and-chat.test.mjs`, `migration-007-to-011.test.mjs`, `security-v132.test.mjs`, `setup-wizard.test.mjs`; 3 POSIX-only skips on Windows).
  - `npm run build` & `npm run release`: PASS (`v1.10.7`, schema `20`, bundle includes `src/nextcloud-control.mjs` and `migrations/020_nextcloud_control_and_telemetry.sql`).
- Live production `https://bebest.am` Nextcloud traffic reduction and live `INC-BACD4F75` / `INC-0C534479` confirmation remain pending deployment of `v1.10.7` after 9/9 GitHub Actions CI passes.
