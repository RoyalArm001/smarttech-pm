# SmartTech PM — Real-Time Employee Presence Monitoring (`v1.10.9`)

## Overview

SmartTech PM `v1.10.9` (Database Schema `022`) extends the existing session tracking and Employee Directory (`src/presence.mjs`, `src/monitoring-and-incidents.mjs`) with a lightweight, Passenger-shared, real-time employee presence monitoring system integrated into **Employee Management** (`#users` / `#team`) and **System Administration → Diagnostics → Employee Presence** (`#system/diagnostics`).

Presence is strictly computed from SmartTech PM's own authenticated sessions and lightweight heartbeats and is **100% independent of Nextcloud, Google Drive, Claude MCP, or any external integration** (generating **0 outbound Nextcloud requests**).

## Presence Statuses

| Status | Meaning |
|---|---|
| `online` | Active authenticated session with a recent heartbeat and user activity within `awayTimeoutSeconds` (default `5 min`). |
| `away` | Connected active session whose inactivity exceeds `awayTimeoutSeconds` or whose active tab is hidden. |
| `offline` | Employee has logged in before, but all sessions have logged out or exceeded `offlineTimeoutSeconds` (default `3 min`) without a heartbeat. |
| `never_logged_in` | Employee account has never signed into SmartTech PM. |

> **Important distinction:** Application presence reflects active authenticated sessions, not necessarily active working time. Both the Employee Directory and Diagnostics UI state this explicitly.

## Lightweight Architecture & Overload Protection

- **Schema `022` (`migrations/022_employee_presence_monitoring.sql`):** Three indexed tables (`presence_settings`, `employee_presence`, `employee_presence_sessions`) preserving all `001..021` migration checksums and 71-table encrypted SQLite backup/restore compatibility.
- **Cross-tab deduplication:** Client heartbeat (`public/app.js`) coordinates across all open tabs via `BroadcastChannel('smarttech-presence-hb')` and `localStorage` leader timestamps so multiple open tabs generate only **1 heartbeat per interval** (`60s` default).
- **Hidden tab / mobile suspension throttling:** Hidden tabs double the heartbeat interval (`120s+`) and report `hidden: true`; returning to visible sends one fresh `active: true` beat.
- **Write bounding & request reuse:** Existing interactive authenticated requests refresh presence via `touchPresenceFromAuth` with a `20s` per-session write throttle (`90%` write reduction under request bursts); `POST /api/presence/heartbeat` is rate-limited to `8 req/min` per session (`429 PRESENCE_RATE_LIMITED`) and validates/clamps all timestamps server-side.
- **Multi-device & multi-worker consistency:** Multiple devices associate with the same employee (`activeSessionsCount`), and shared MySQL/MariaDB state remains consistent across all Passenger workers and across restarts.
- **Zero-keystroke privacy:** Client tracks only passive input timestamps (`pointerdown`, `keydown`, `scroll`, `touchstart`, `focus`) — never recording keystrokes, screenshots, or private employee content. Detailed session/device lists are restricted to `super_admin` / `admin` (or self).
- **Automatic cleanup:** Expired sessions are marked `network_timeout` with inferred disconnect timestamp (`lastHeartbeatAt + offlineTimeoutMs`), and ended sessions older than `historyRetentionDays` are pruned during hourly maintenance.

## Super Admin Controls (`GET/PUT /api/admin/presence/settings`)

| Setting | Default | Allowed Range | Purpose |
|---|---|---|---|
| `enabled` | `true` | boolean | Enable or disable presence tracking globally |
| `heartbeatIntervalSeconds` | `60` | `15–300` | Client heartbeat cadence |
| `awayTimeoutSeconds` | `300` | `60–3600` | Inactivity window before transitioning `online` → `away` |
| `offlineTimeoutSeconds` | `180` | `45–1800` | Missing-heartbeat timeout before transitioning to `offline` |
| `dashboardRefreshSeconds` | `30` | `10–300` | Quiet background refresh cadence for `#users` & Diagnostics Presence tab |
| `historyRetentionDays` | `30` | `1–365` | Retention period for ended presence sessions |
| `visibilityMode` | `all_authenticated` | `all_authenticated` \| `admins_and_managers` \| `admins_only` | Controls who may view basic presence status badges |
