# SmartTech PM — Nextcloud Server Overload Prevention & Control Center (`v1.10.7`)

## Overview

SmartTech PM routes all outbound Nextcloud HTTP/WebDAV/OCS requests (`auth`, `capabilities`, `files`, `talk_rooms`, `talk_messages`, `talk_send`, `talk_read`, `unread_poll`, `monitoring`, `admin_probe`, `mcp`, `login_flow`) through a single centralized governor (`src/nextcloud-control.mjs`) backed by MySQL/MariaDB schema `020` (`nextcloud_control_settings`, `nextcloud_runtime_state`, `nextcloud_rate_buckets`, `nextcloud_request_metrics`).

All policies, emergency pauses, rate limits, cooldowns, circuit breaker states, and request telemetry are persisted in the database, shared across all Apache / Phusion Passenger worker processes, and take effect without redeployment.

## Super Admin Control Center (`#system/nextcloud`)

Accessible exclusively to `super_admin` under **Admin Panel → System Administration → Nextcloud Control** (`#system/nextcloud`).

- `GET /api/admin/nextcloud/control` — inspect current settings, effective policy, and runtime state.
- `PUT /api/admin/nextcloud/control` — update operating mode, feature toggles, and protection limits.
- `POST /api/admin/nextcloud/emergency` — activate or clear emergency pauses (`pauseBackground`, `suspendAll`, `reason`).
- `POST /api/admin/nextcloud/runtime/reset` — reset shared cooldown / circuit breaker / adaptive backoff state.
- `GET /api/admin/nextcloud/dashboard?range=1h|24h|7d|30d` — read local telemetry metrics (**zero outbound Nextcloud requests**).
- `GET /api/integrations/nextcloud/client-policy` — non-sensitive polling policy delivered to web/PWA clients (also embedded in `GET /api/state`).

## Operating Modes

| Mode | Behavior |
|---|---|
| `manual` | Disables all background requests, automatic connection/reconnection, unread polling, and scheduled monitoring. Connects only when an employee explicitly opens Nextcloud functionality. |
| `balanced` *(default)* | Conservative default for existing installations. Enforces global/per-user RPM budgets, caches capabilities (15m) and directory/room views, prioritizes interactive user actions, disables unread polling and background WebDAV/Talk sweeps by default, and limits scheduled sweeps to profile checks. |
| `automatic` | Enables explicitly configured background toggles while strictly enforcing global/per-user RPM limits, distributed concurrency caps, cross-process locking, and adaptive overload protection. |

## Emergency Protection Controls

1. **Pause All Nextcloud Background Requests (`pauseBackground`)**: Immediately stops all new background traffic, scheduled monitoring, automatic auth/reconnect attempts, and background Files/Talk/unread polling; cancels queued background jobs; preserves all employee credentials, interactive Nextcloud access, and all non-Nextcloud SmartTech PM features.
2. **Suspend All Nextcloud Traffic (`suspendAll`)**: Separate explicit Super Admin switch that halts both background and interactive Nextcloud traffic during a serious upstream outage. Persists across application restarts and across all Passenger workers without modifying or deleting credentials.

## Feature Toggles & Conservative Defaults

| Setting | Default (`balanced`) | Purpose |
|---|---|---|
| `autoConnectEnabled` | `true` | Allow on-demand hydration of admin-preconfigured credentials when an employee opens Nextcloud (disabled in `manual` mode). |
| `autoAuthVerifyEnabled` | `false` | Background authentication re-verification outside scheduled monitoring. |
| `backgroundMonitoringEnabled` | `true` | Controlled hourly scheduled health sweep (disabled in `manual` mode). |
| `autoReconnectEnabled` | `false` | Prevent automatic reconnection loops for disconnected or `needs_reauth` accounts. |
| `filesBackgroundSyncEnabled` | `false` | Prevent background WebDAV `PROPFIND` probes during scheduled monitoring sweeps. |
| `talkBackgroundPollingEnabled` | `false` | Prevent background Talk room probes during scheduled monitoring sweeps. |
| `unreadPollingEnabled` | `false` | Disables automatic background unread Talk polling across dashboard/board tabs (biggest amplification source). When enabled, uses cross-tab `BroadcastChannel` + `localStorage` leader throttling. |
| `autoIncidentRecoveryEnabled` | `true` | Passive auto-resolution of open incidents upon verified live success (zero extra requests). |
| `scheduledVerificationEnabled` | `true` | Scheduled employee verification honoring `monitoringIntervalSeconds` and global budgets. |

## Configurable Limits & Protection Budgets

| Setting | Default | Allowed Range | Justification |
|---|---|---|---|
| `globalRpmLimit` | `120` | `5–600` | Distributed per-installation requests/min cap across all Passenger workers; prevents multi-user/multi-worker floods while supporting interactive bursts and manual checks. |
| `perUserRpmLimit` | `30` | `2–120` | Distributed per-employee requests/min cap; supports active interactive Files/Talk sessions while stopping any tab/retry loop from consuming global quota. |
| `maxConcurrentRequests` | `3` | `1–20` | Bounds simultaneous in-flight Nextcloud requests; interactive prioritized over background (background capped at 1). |
| `monitoringIntervalSeconds` | `3600` | `300–86400` | Conservative hourly check interval. |
| `talkPollIntervalSeconds` | `20` | `5–300` | Active Chat room sync interval (with exponential idle backoff up to 3x and cross-tab coordination). |
| `filesRefreshIntervalSeconds` | `60` | `15–3600` | Server-side Files directory cache TTL. |
| `requestTimeoutMs` | `10000` | `2000–60000` | Bounded request timeout preventing stuck Passenger workers. |
| `retryIntervalSeconds` | `120` | `15–86400` | Minimum backoff between error retries. |
| `maxRetryAttempts` | `1` | `0–5` | Strictly bounded interactive transient retries (never retried on 429/401/403 or background sweeps). |
| `rateLimitCooldownSeconds` | `60` | `10–3600` | Shared installation cooldown on HTTP 429 or brute-force/WAF 403 (honors `Retry-After` + exponential backoff + jitter). |
| `circuitBreakerRecoverySeconds` | `60` | `15–3600` | Circuit breaker open duration before allowing a single controlled `half_open` recovery probe across all workers. |
| `highLatencyThresholdMs` | `4000` | `1000–30000` | Suspends background traffic after 2 consecutive slow responses before Nextcloud becomes unresponsive. |

## Adaptive Protection & Incident Accuracy

- HTTP `429`, `502`, `503`, `504`, timeouts, connection failures, and sustained high latency automatically suspend background traffic and activate shared cooldown / circuit breaker state in `nextcloud_runtime_state`.
- HTTP `403` responses containing rate-limit, brute-force, or WAF throttling headers/signals (`Retry-After`, `X-Nextcloud-Bruteforce`, `X-RateLimit-Remaining: 0`, `CF-Mitigated`, brute-force/ModSecurity body) are classified as temporary `UPSTREAM_RATE_LIMIT` (`429`) rather than `REMOTE_ACCESS_REQUIRED`.
- Preconfigured credential updates preserve verified Nextcloud `account_id` UIDs, and stale email-as-UID WebDAV `403` responses self-heal once via `/ocs/v2.php/cloud/user`.
- Telemetry records aggregate counts and latency only — passwords, app passwords, tokens, Authorization headers, and file/message contents are never logged.
