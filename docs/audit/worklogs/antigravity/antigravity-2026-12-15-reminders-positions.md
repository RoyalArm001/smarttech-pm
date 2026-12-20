# Antigravity Worklog — Task Reminders, Escalation & Employee Positions (2026-12-15)

- **Worker identity:** Antigravity (Google DeepMind agent)
- **Base commit:** `8e241c8408b02c996f8e4c38e26dc141904f9f48` (`v1.8.5`, branch `main`)
- **Version:** `1.8.5` (schema updated to `017` / `17`; no release tag published prior to CI verification)

## Implemented Changes

1. **Migration & Schema `017` (`migrations/017_task_reminders_and_positions.sql`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`, `version.json`):**
   - Added `job_positions` (`id, name, department, active, created_by, created_at, updated_at`) and employee hierarchy/position columns on `users` (`position_id, department, manager_id, director_id`).
   - Added `tasks.reminder_version` (`DEFAULT 1`), `notification_preferences.notify_email` (`DEFAULT 1`), `reminder_settings`, and `task_reminder_logs` with `UNIQUE(task_id, stage_key, due_date, reminder_version, recipient_user_id, assignee_scope)` for atomic duplicate prevention.
   - Added `'cancelled'` to SQLite `tasks.status` `CHECK` constraint cleanly (recreating `trg_task_members_no_assignee_ins` and `trg_tasks_clean_assignee_member`) alongside `src/routes.mjs` `TSTATUS` and `mobile/App.js` `STATUS_KEYS`.

2. **Server-Side Persistent Deadline Monitor (`src/task-reminders.mjs`, `src/app.mjs`, `src/i18n-server.mjs`, `src/routes.mjs`):**
   - Scheduled `runTaskRemindersSweep` in `src/app.mjs` (`20s` startup delay, `300_000 ms` interval, `.unref()`, cleared in `stop()`).
   - Evaluates deadline windows in configurable IANA timezone (`DEFAULT_REMINDER_TIMEZONE = 'Asia/Yerevan'`):
     - Configurable advance intervals (`48h` / `24h` default) to assignee & coassignees.
     - Due date (`due_today`) to assignees and direct manager (`task.escalated_manager`).
     - Overdue (`overdue`) to director (`director_id` / escalation list) and task creator (`task.escalated_director`), plus daily overdue reminders to assignees until `'done'`, `'cancelled'`, or `'approved'`.
   - Deduplicates across restarts via `INSERT OR IGNORE INTO task_reminder_logs` (`mysqlSql` -> `INSERT IGNORE INTO`), honors independent `channelInApp`, `channelPush`, and `channelEmail` flags plus user `notifyEmail`, bumps `tasks.reminder_version` on deadline/assignee/reopen mutations (`PUT /api/tasks/:id`, `POST /api/tasks/:id/reopen`), and appends audit logs (`task.reminder_sent`, `task.escalated_manager`, `task.escalated_director`, `task.reminders_recalculated`).
   - Added localized `hy`/`ru`/`en` server notifications and email bodies (`renderServerNotification`, `renderTaskReminderEmail`) containing task title, project name, responsible assignees, due date, overdue duration, and direct task link (`/#task/<id>`).
   - Added admin endpoints `GET/PUT /api/admin/reminders/settings`, `GET /api/admin/reminders/history`, and `POST /api/admin/reminders/run`.

3. **Employee Job Positions & Reporting Hierarchy (`src/positions.mjs`, `src/routes.mjs`, `src/user-deletion.mjs`):**
   - Implemented `GET/POST/PUT/DELETE /api/positions` (`registerPositionRoutes`), `resolvePositionForUser`, and `validateHierarchyLinks`.
   - Kept job positions and reporting hierarchy strictly separate from RBAC roles and `permissions_json`.
   - Prevented self-management and multi-hop circular hierarchies (`400 HIERARCHY_CYCLE`), preserved historical titles on soft-deleted employees (`user-deletion.mjs` transfers/clears `manager_id` and `director_id`), and synced active employees' titles on position updates.

4. **Frontend, Mobile & Complete HY/RU/EN Translations (`public/app.js`, `public/app.css`, `public/i18n.js`, `mobile/App.js`, `mobile/i18n.mjs`):**
   - Added visual deadline/escalation indicators (`Скоро срок`, `Срок сегодня`, `Просрочена`, `Руководитель уведомлён`, `Директор уведомлён`) in board cards, task modal, dashboard, project view, My Tasks, and React Native mobile app.
   - Added Positions Directory modal (`openPositionsDirectoryModal`), inline position creation in `editUser`, department, manager/director hierarchy selectors, personal Email notification switch, and Admin Reminder Settings + History panel in `#settings/notifications`.

## Local Verification (Windows, MySQL Unavailable Locally)

- `node --test tests/task-reminders-and-positions.test.mjs tests/i18n-ui.test.mjs`: **5/5 PASS** (`0` fail, `0` skipped — 3 suites covering 48h/24h/due_today/overdue schedules, `Asia/Yerevan` boundary, multi-assignee, channel toggles, restart deduplication, `done`/`cancelled` stop, deadline/assignee recalculation, position CRUD, RBAC isolation, circular hierarchy rejection, soft-delete historical preservation, mobile i18n parity, and 2 suites covering `public/i18n.js` duplicate/missing keys & assets).
- `npm run build`: **PASS** (`Backend checked and production web assets built.`).
- `npm --prefix mobile run build`: **PASS** (`Android 633 modules`, `iOS 634 modules`, `dist` exported).
- `npm run release`: **PASS** (`Created smarttech-pm.json`).
- Note: MySQL-backed suites (`tests/mysql-dual-ci.mjs`, `tests/user-deletion.test.mjs`, `tests/deployment.test.mjs`, `tests/setup-wizard.test.mjs`, `tests/recovery.test.mjs`) require live MySQL/MariaDB and Playwright/Apache Linux CI runners and are deferred to GitHub Actions on `push` to `origin/main` (without creating a release tag).
