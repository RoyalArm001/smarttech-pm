# Antigravity Worklog — 2026-12-20 (`v2.0.9` Opt-In Task Reminder Emails & Admin Override, Schema `026`)

- **Worker:** Antigravity (Google DeepMind agent)
- **Base commit:** `760f96f` (`v2.0.8`) + preserved concurrent Schema `026` (`task_reminder_email_allowed`) draft
- **Problem:** Employees received automatic task deadline reminder emails (e.g. `Հիշեցում (24 ժամ)`) without opting in because `notification_preferences.notify_email` defaulted to `1` (`true`) and `runTaskRemindersSweep` treated `NULL`/`undefined` as `true`.
- **Changes:**
  - `migrations/026_admin_task_reminder_email_control.sql`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`: Schema `026` adds `task_reminder_email_allowed` (admin override), changes `notify_email` default to `0`, and performs a one-time reset (`UPDATE notification_preferences SET notify_email = 0`) on upgrade from `< 026` to `026` (guarded by `schema_migrations` version `'026'` so subsequent user opt-ins persist across restarts/upgrades). Also fixed `ensureSystemSettingsRow` `INSERT OR IGNORE` vs `INSERT IGNORE` dialect handling.
  - `src/task-reminders.mjs`: `wantsEmail` now requires `Boolean(recipient.notifyEmail)` strictly (`null`/`0` sends zero emails while keeping in-app/push notifications unaffected) AND `emailAllowedByAdmin`.
  - `src/routes.mjs`: `getNotifPrefs` and `GET /api/push/status` default `notifyEmail: false`, expose `taskReminderEmailAllowed`; `GET/PUT /api/admin/reminders/email-preferences` expose user opt-in status and explicitly insert `notify_email = 0` on new rows.
  - `public/app.js`, `public/i18n.js`: User Settings → Notifications (`#settings/notifications`) shows clear opt-in toggle **«Email-напоминания о задачах» / «Առաջադրանքների Email հիշեցումներ» / «Task reminder emails»** using `Boolean(n.notifyEmail)` (OFF by default, separate from in-app notifications, disabled with clear notice if admin blocked).
  - `tests/task-reminders-and-positions.test.mjs`, `tests/migration-007-to-011.test.mjs`, `tests/mariadb-upgrade-ci.mjs`: Added full opt-in/opt-out/separation/admin-override regression coverage and updated schema `026` assertions.
- **Verification:** `task-reminders-and-positions.test.mjs`, `migration-007-to-011.test.mjs`, `i18n-ui.test.mjs`, `diagnostics-and-recovery.test.mjs`, `mcp-claude-integration.test.mjs`, `npm run build`, `npm run release`, and 9/9 GitHub Actions CI for `v2.0.9`.
