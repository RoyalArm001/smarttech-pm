# Antigravity Worklog — 2026-12-22 (`v2.1.1` MCP Task Checklists & Recurring Tasks Engine, Schema `027`)

- **Worker:** Antigravity (Google DeepMind agent)
- **Branch / Base:** `main` at `f5fa679` (`v2.1.0`)
- **Scope:** Implement full task checklist CRUD/toggle in MCP Server + full-stack recurring tasks engine (DB Schema `027`, background scheduler, REST API, Web UI in HY/RU/EN, and 5 MCP tools).
- **Changes:**
  - `migrations/027_recurring_tasks.sql`, `src/db/mysql-schema.mjs`, `src/db/sqlite-backup.mjs`: Additive Schema `027` (`recurring_tasks` + `recurring_task_runs` with `UNIQUE(recurring_task_id, occurrence_date)`), MySQL DDL, and encrypted SQLite backup/restore specs.
  - `src/routes/recurring-tasks.mjs`: Calendar engine (`daily`, `weekly`, `monthly` day clamping across short months & leap years, `yearly`), atomic multi-worker occurrence spawning with checklist template cloning, `runRecurringTasksSweep` (pauses during update windows, 0 Nextcloud calls), and REST routes (`GET/POST /api/recurring-tasks`, `PUT/DELETE /api/recurring-tasks/:id`, `POST /api/recurring-tasks/:id/run-now`), mounted in `src/routes/routes.mjs` and scheduled in `src/core/app.mjs`.
  - `src/mcp/mcp-server.mjs`: Added 9 new tools (**48 total**): `list_task_checklist`, `add_task_checklist_item`, `update_task_checklist_item`, `delete_task_checklist_item`, `list_recurring_tasks`, `create_recurring_task`, `update_recurring_task`, `delete_recurring_task`, `run_recurring_task_now`; extended `get_task` with full `checklist[]` array and `create_task`/`create_request` with optional `checklist[]`.
  - `public/js/core/app.js`, `public/js/core/i18n.js`: Added **«Повторяющиеся задачи» / «Կրկնվող առաջադրանքներ» / «Recurring tasks»** management modal on `#board` with HY/RU/EN translations.
  - `tests/`: Added comprehensive `v2.1.1` test in `tests/integrations/mcp-claude-integration.test.mjs`, updated schema `027` & tool count assertions across migration/backup/wizard/mariadb tests.
- **Verification:**
  - Local non-MySQL regression suites: **63/63 PASS** (including full `v2.1.1` MCP checklist CRUD/toggle + recurring tasks calendar/dedup/sweep/REST test, all 9 MCP integration tests, diagnostics, presence, i18n zero-duplicate check, Nextcloud overload protection, external security, and SQLite migrations). Caught and fixed a real bug where `runRecurringTasksSweep` treated `isUpdatePauseActive(...)`'s `{ paused: false }` object as truthy instead of checking `?.paused`.
  - `verify-everything.mjs` & `verify-org.mjs`: **147 `.mjs` files (0 broken imports)**, `npm run build` + `npm run release` (`smarttech-pm.json` `v2.1.1`, 144 files), unpacked bundle (**83 `.mjs` files**, 0 broken imports, live ESM imports PASS), **31/31 HTTP static URLs 200 OK** (`public/` + `dist/public/`), **64 test `.mjs` files** 0 broken imports, **0 broken markdown links**.
  - MySQL/MariaDB live tests (`mysql-staging`, `server (22/22.13/22.23/24)`, `browser`, `hosting`, `mobile`, `publish`) will execute in GitHub Actions CI upon push.
  - Changes are prepared locally (`main`, base `f5fa679`) — awaiting user confirmation before commit, push, CI verification, and publishing `v2.1.1`.
