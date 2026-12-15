# Antigravity Worklog — Employee Directory Cards, Internal Support, Integration Monitoring & Centralized Problems Dashboard (2026-12-15)

- **Worker identity:** Antigravity (Google DeepMind agent)
- **Base commit:** `ed4587d36ef0fea7a31bd01f7087bcff5cb32c75` (`1.8.5`, branch `main`)
- **Schema:** Updated to `018` / `18` (`version.json` keeps version `1.8.5` until release approval after full CI).

## Implemented Changes

1. **Migration & Schema `018` (`migrations/018_employee_support_and_monitoring.sql`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`, `src/mysql-migrate.mjs`, `src/user-deletion.mjs`, `version.json`):**
   - Added `departments`, `users.department_id`, `integration_monitoring_settings`, `integration_connection_history`, `support_requests`, `support_request_messages`, `support_request_attachments`, `employee_incidents`, and live health/backoff columns on `user_integrations` (`files_status`, `talk_status`, `last_attempt_at`, `last_sync_at`, `error_count`, `consecutive_failures`, `next_retry_after`).
   - Added all new tables/columns to `TABLE_SPECS` and `sql018` backup/recovery specs cleanly, preserving existing employees, files, and historical data on soft deletion (`user-deletion.mjs` clears/transfers `departments.head_user_id` while leaving `support_requests` & `employee_incidents` intact).

2. **Departments Directory & Reporting Hierarchy Extension (`src/positions.mjs`, `src/routes.mjs`):**
   - Added `resolveDepartmentForUser` and `registerDepartmentRoutes` (`GET/POST/PUT/DELETE /api/departments`), syncing `users.department` cleanly on department updates and supporting department creation/selection directly from Employee Directory & `editUser`.
   - Kept positions & departments completely separate from RBAC permissions (`access`, `permissions_json`).

3. **Internal Support Requests & Archive (`src/support-routes.mjs`, `src/storage.mjs`, `src/i18n-server.mjs`):**
   - Preserved `POST /api/support/report` cleanly and added `registerInternalSupportRoutes`:
     - `POST/GET /api/support/requests`, `GET/PUT /api/support/requests/:id`, `POST /api/support/requests/:id/messages`, `POST /api/support/requests/:id/convert-to-task`, `POST /api/support/attachments/upload`, `GET /api/support/attachments/:fileId/download`.
   - Enforced strict RBAC: `super_admin` full workflow management & internal notes; `admin` strictly read-only (`403` on writes, internal notes stripped, does not silence Super Admin unread indicator); `employee` strictly own requests (`403` on peers).
   - Opening a request as `super_admin` clears `unread_by_admin` without resolving; setting `progress = 100` enforces non-empty `resolutionDescription` (`400 RESOLUTION_REQUIRED`), auto-resolves/archives with timestamp & responsible resolver, preserves conversation/attachments, and notifies employee immediately via localized HY/RU/EN notifications.

4. **Integration Health Monitoring, Sanitized Error Logs & Centralized Dashboard (`src/monitoring-and-incidents.mjs`, `src/http.mjs`, `src/integrations-routes.mjs`, `src/app.mjs`, `public/file-preview.js`):**
   - Added real connection probing (`verifyEmployeeIntegrationConnection` for Nextcloud Profile/WebDAV Files/Talk and Google Drive), retry backoff, connection history logging, Super Admin alerts on new failures, auto-resolve ONLY after confirmed live verification succeeds, and employee recovery alerts.
   - Added automatic sanitized technical incident capture (`sanitizeErrorMessage`, deduplicated `employee_incidents`, retention cleanup `cleanupExpiredIncidents`), `POST /api/incidents/client-report` (hooked in `file-preview.js`), centralized `GET /api/admin/problems/dashboard`, and paginated `GET /api/employees/directory` + lazy-loaded `GET /api/employees/:id/overview`.

5. **Responsive Employee Cards, Support & Problems UI + HY/RU/EN Parity (`public/employee-monitoring.js`, `public/app.js`, `public/app.css`, `public/index.html`, `public/sw.js`, `public/i18n.js`, `scripts/build.mjs`):**
   - Replaced default employee table with responsive card grid featuring rounded avatar, account activation ring/status (`active`/`inactive`/`pending_activation`), separate real-time online/offline session presence, nationality flag, job position, department/role badges, and independent interactive icon buttons for support unread/unresolved counts, technical incidents, Nextcloud status, Google Drive status, edit (`data-act="edit-user"`), and action menu.
   - Added `#support` ("My Requests" / Archive / Detail / Convert to task), `#problems` (Centralized Employee Problems Dashboard + Monitoring Settings), inline & modal Departments directory, and complete HY/RU/EN dictionary coverage (`tests/i18n-ui.test.mjs`).

6. **CI & Browser Regression Remediation (`public/app.js`, `tests/database-and-backup.test.mjs`, `tests/security-v132.test.mjs`, `tests/setup-wizard.test.mjs`, `tests/mysql-dual-ci.mjs`, `tests/mariadb-upgrade-ci.mjs`):**
   - Reset `window.scrollTo(0, 0)` and synced top-bar collapse state inside `go()` / `onLocationRouteChange()` in `public/app.js` so switching views from taller admin/directory views (e.g., 1024px `#admin` after adding the 2 new admin cards) does not leave `#preferences` collapsed over `#languageSwitcher`.
   - Updated schema version expectations from `'017'` / `17` / `appliedCount: 16` to `'018'` / `18` / `appliedCount: 17` across the 5 migration/MySQL/MariaDB CI test suites.
   - Local verification: `npm run build` PASS, `npm run release` PASS, 45/45 offline unit tests PASS, `browser-ui-local.mjs` PASS, `browser-support.mjs` PASS, SQLite migration tests in `database-and-backup.test.mjs` and `security-v132.test.mjs` (2/2 PASS), and full 5-role Chrome Playwright navigation verification PASS.
