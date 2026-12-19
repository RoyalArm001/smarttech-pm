# SmartTech PM v2.0.0 — Release Versioning Policy & Global Real-Time Update Notifications

## 1. Three-Digit Release Versioning Policy (`v2.0.0+`)

Starting with **v2.0.0**, SmartTech PM uses a strict three-digit versioning policy where **minor** and **patch** components range from `0` to `9` (`lib/versioning.mjs`):

| Current | Next Patch | Next Minor | Next Major |
|---|---|---|---|
| `v2.0.0` | `v2.0.1` | `v2.1.0` | `v3.0.0` |
| `v2.0.8` | `v2.0.9` | `v2.1.0` | `v3.0.0` |
| `v2.0.9` | `v2.1.0` | `v2.1.0` | `v3.0.0` |
| `v2.1.9` | `v2.2.0` | `v2.2.0` | `v3.0.0` |
| `v2.9.8` | `v2.9.9` | `v3.0.0` | `v3.0.0` |
| `v2.9.9` | `v3.0.0` | `v3.0.0` | `v3.0.0` |

- Historical releases (`v0.x`, `v1.x`, including `v1.8.5` and `v1.10.0`..`v1.10.9`) remain 100% supported for parsing, comparison, migration verification, backup validation, and upgrades to `v2.0.0`.
- `scripts/package.mjs` and `lib/release.mjs` enforce policy compliance for all new `v2.0.0+` release bundles and GitHub release tags.

---

## 2. Synchronized 15-State Update Lifecycle

The persistent server-side state in `shared/operations.db` (`settings.updateAnnouncement` + `jobs`) is shared across all Passenger workers and drives both the public sanitized `GET /api/v1/maintenance` endpoint and the Super Admin Update Center:

1. `new_version_available` — Verified release detected and announced globally.
2. `preparing_update` — Isolated staging download, SHA-256 verification, dependency install & asset build (application stays 100% live).
3. `update_scheduled` — Super Admin scheduled rollout for a future timestamp.
4. `countdown_active` — Authoritative 30→0s countdown (`countdownEndsAt`, `serverTimeUtc`) visible to every connected employee.
5. `saving_work` — Final 10 seconds before maintenance cutover; unsaved drafts are saved locally and background jobs pause.
6. `maintenance_mode` — Controlled cutover starts; non-essential writes return HTTP 503 (`UPDATE_IN_PROGRESS`).
7. `creating_backup` — Verified encrypted MySQL → SQLite backup before migration.
8. `installing_update` — Staged release activation and bootstrap sync.
9. `migrating_database` — Transactional MySQL schema migration.
10. `restarting_application` — Passenger restart (`tmp/restart.txt`) and live HTTPS health check.
11. `post_update_diagnostics` — Mandatory post-update integrity verification against pre-update baseline.
12. `update_completed` — Verified completion; employees see the new version and perform a jittered asset & Service Worker refresh.
13. `update_failed` — Installation failed prior to activation; current working version and credentials remain untouched.
14. `rollback_in_progress` — Automatic or manual rollback restoring previous verified release.
15. `previous_version_restored` — Previous verified release restored and operational.

---

## 3. Employee Work Protection & Lightweight Architecture

- **Zero per-second polling:** Countdowns are computed locally in the browser from the authoritative server timestamp (`countdownEndsAt` + `serverTimeOffsetMs`).
- **Cross-tab deduplication:** `BroadcastChannel('smarttech-maint-state')` + `localStorage` ensures $N$ open browser tabs share a single poll (`15s` idle, `3s` during active countdown/maintenance).
- **Presence heartbeat piggyback:** Active non-idle update status is piggybacked onto existing `POST /api/v1/presence/heartbeat` responses (zero extra HTTP requests).
- **Draft preservation:** When `countdown_active` / `saving_work` begins, `window.SmartTechDrafts.saveAll()` automatically persists unsaved form drafts in `sessionStorage` and restores them after reload.
- **Active operation postponement:** At T=0, if active HTTP/DB requests (`web_requests`) are still running, `lib/deployment.mjs` safely postpones cutover (+15s, up to 3 times) and informs employees instead of interrupting transactions.
- **Background pause:** During countdown and maintenance, `isUpdatePauseActive()` pauses non-essential background Nextcloud requests (`503 UPDATE_COUNTDOWN_PAUSED`) and scheduled Diagnostics runs — generating **0 outbound Nextcloud requests**.
- **Jittered refresh:** Upon verified `update_completed`, clients wait a controlled randomized delay (`1.5s..6.0s`) before activating the new Service Worker, purging obsolete caches, and reloading — preserving valid employee sessions and route hashes while preventing thundering-herd reload spikes.

---

## 4. Super Admin Update Center Controls (`#system`)

All endpoints require `super_admin` role, CSRF validation, strict field allow-lists, and audit logging:

- `GET /api/v1/system/announcement` — Current announcement, 15-state live status, connected employee counts (`online`, `away`, `activeSessions` from `src/presence.mjs`), latest pre/post-update diagnostic status, recovery status, and sanitized failure reason.
- `POST /api/v1/system/announcement/notify` — Broadcast `new_version_available` to all connected employees.
- `POST /api/v1/system/announcement/schedule` — Schedule update (`delayMinutes` or `scheduledFor`, `countdownSeconds`).
- `POST /api/v1/system/announcement/start-countdown` — Start synchronized countdown (`countdownSeconds`, default `30`, range `10..300`).
- `POST /api/v1/system/announcement/postpone` — Postpone active countdown or scheduled update (`addSeconds`, default `60`).
- `POST /api/v1/system/announcement/cancel` — Cancel scheduled update or active countdown before maintenance cutover.
- `PUT /api/v1/system/settings` — Configure `countdownSeconds` (10–300, default `30`) and `autoAnnounce` (default `true`).
