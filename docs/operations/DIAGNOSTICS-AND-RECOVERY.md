# SmartTech PM — Automated System Diagnostics, Credential Protection & Self-Healing Infrastructure (`v1.10.8`)

## Overview

SmartTech PM `v1.10.8` (Database Schema `021`) adds an automated diagnostics, cryptographic credential integrity, pre/post-update regression guard, bounded self-healing, and server overload protection layer backed by four purely additive tables (`diagnostic_settings`, `diagnostic_runs`, `update_diagnostic_baselines`, `diagnostic_recovery_actions`). All historical migration checksums (`001..020`) and encrypted SQLite backup/restore compatibility across all 68 tables are preserved.

## Super Admin Diagnostics Center (`#system/diagnostics`)

Accessible exclusively to `super_admin` under **Admin Panel → System Administration → Diagnostics** (`#system/diagnostics`) in Armenian, Russian, and English:

1. **System Health** — live application status & version, database connectivity & schema version, Node.js runtime, Passenger worker status, CPU/memory/disk usage (explicitly labeling metrics unavailable under shared hosting), response latency (avg/p95 + 5xx count), background jobs, queue health, recent critical errors, operational actions, and Automation & Overload Protection Controls.
2. **Employee Account Diagnostics** — Stage A local verification for every employee (**zero external requests**): account existence & activation, RBAC role & permissions JSON integrity, password hash presence & supported format (`argon2id` / `scrypt2` / `scrypt` — never recovering plaintext or resetting passwords), 2FA TOTP decryptability, profile integrity, Nextcloud & Google Drive credential presence and AES-256-GCM decryptability, MCP connections/tokens, last successful connection, and detected problems.
3. **Integration Diagnostics** — independent local diagnostics for Nextcloud Auth, Nextcloud Files, Nextcloud Talk, Google Drive, Claude MCP, OAuth configuration, external service availability, request rate limits, circuit breaker status, background synchronization, and credential encryption integrity, clearly distinguishing **local configuration/decryption errors** from **external service failures**.
4. **Update Diagnostics** — previous vs current version, timestamps, pre-update vs post-update status, migration & encrypted backup verification, encryption key continuity fingerprint comparison, employee & integration credential integrity comparison (recognizing authorized concurrent password changes via `audit_logs`), configuration changes, detected regressions, automatic recovery actions, rollback availability, and sanitized JSON download.
5. **Diagnostic History** — persistent filterable history (date range, employee, component, severity, application version) with one-click sanitized JSON export (`GET /api/admin/diagnostics/runs/:uuid/export`).

## Update Execution Pipeline (`lib/deployment.mjs` + `scripts/diagnostics.mjs`)

Every release installation executes in strict sequence:

`Pre-update diagnostics` → `Verified encrypted backup` (attached to baseline) → `Release verification` → `Database migration` → `Application activation & Passenger restart` → `Signed health check` → `Post-update diagnostics` → `Final verification`.

- **Pre-update blocking:** Deployment is blocked before cutover if DB connectivity fails, free disk space is below `minFreeDiskMb`, persistent `.env` config or encryption keys are invalid/colliding, password runtime compatibility fails, or historical migration checksums do not match.
- **Post-update regression guard:** Compares live post-update state against the pre-update cryptographic baseline (`update_diagnostic_baselines` + disk mirror `shared/diagnostics/baseline-<uuid>.json`). Detects encryption key changes, missing employee accounts, unauthorized password hash changes (automatically excusing authorized concurrent password changes recorded in `audit_logs`), lost/undecryptable Nextcloud or Google Drive credentials, and broken 2FA.
- **Safe rollback policy:** Critical local data/credential integrity regressions automatically halt background automation, preserve diagnostic evidence, and trigger safe application rollback to the previous release without wiping legitimate database changes. External service unavailability (e.g., Nextcloud offline or in cooldown) **never** triggers an unnecessary database or application rollback.

## Safe Two-Stage External Verification

- **Stage A (Local Integrity):** Runs locally against MySQL/MariaDB and AES-256-GCM subkeys — **0 outbound Nextcloud/Google HTTP requests**.
- **Stage B (Controlled External Verification):** Disabled by default (`externalVerificationEnabled: false`). When enabled or explicitly invoked, enforces `externalRequestBudget`, reuses recent successful syncs, skips confirmed `needs_reauth` and `decrypt_error` accounts, routes all calls through `governedNextcloudRequest` (shared RPM, deduplication, `Retry-After`, backoff, circuit breaker), probes profile-only by default, and aborts immediately upon `429`/`502`/`503`/`504`/timeout/circuit-open.

## Automated Self-Healing & Bounds

Every automated recovery action is auditable (`diagnostic_recovery_actions` + `audit_logs`), bounded by `maxRetryAttempts` (default `2`), and idempotent (`idempotency_key`):

- Restores missing non-sensitive singleton config rows (`system_settings`, `nextcloud_control_settings`, `diagnostic_settings`).
- Reconciles misclassified `decrypt_error` records (`needs_reauth` → `error`, preserving encrypted ciphertext untouched) and expired temporary `rate_limited`/`temporarily_unavailable` statuses when cooldowns have cleared.
- Rebuilds stale capabilities caches and resolves open `system_diagnostics` incidents only after verified healthy state.
- Resets expired open circuit breakers for controlled single-probe recovery.
- On critical data regressions, halts background diagnostics and Nextcloud background traffic (`halt_automated_processes`) and notifies Super Admin.
- **Strict safety invariants:** Never resets employee passwords, never replaces encryption keys, never deletes employee accounts, and never blindly restores a production database.

## Server Overload Protection & Default Automation Settings

Six workload priority levels protect interactive usage under load (`1: auth_security`, `2: interactive_employee`, `3: essential_db`, `4: backup_deployment`, `5: background_integration`, `6: optional_diagnostics`). When CPU, memory, DB latency, app latency, free disk space, or queue depth exceed thresholds, Priorities 5–6 are automatically deferred while Priorities 1–4 remain uninterrupted.

| Setting | Default | Range | Purpose |
|---|---|---|---|
| `preUpdateEnabled` / `postUpdateEnabled` | `true` / `true` | boolean | Mandatory pre/post-update baseline & regression checks |
| `scheduledLocalEnabled` / `employeeIntegrityEnabled` | `true` / `true` | boolean | Periodic Stage A local checks (0 outbound requests) |
| `externalVerificationEnabled` | `false` | boolean | Conservative default preventing unrequested external probing |
| `autoRecoveryEnabled` | `true` | boolean | Safe bounded non-destructive self-healing |
| `diagnosticIntervalSeconds` | `3600` | `300–86400` | Hourly local diagnostics cadence |
| `maxConcurrentJobs` / `maxQueueSize` | `2` / `20` | `1–8` / `5–100` | Bounded execution concurrency & queue cap |
| `maxRetryAttempts` | `2` | `0–5` | Prevents infinite recovery retry loops |
| `externalRequestBudget` | `10` | `1–100` | Max accounts per controlled Stage B batch |
| `historyRetentionDays` | `90` | `7–365` | Automatic pruning of non-update diagnostic runs |
| `cpuPressureThresholdPct` / `memoryPressureThresholdPct` | `85%` / `85%` | `50–99` | Resource pressure deferral threshold |
| `dbLatencyThresholdMs` / `appLatencyThresholdMs` | `500 ms` / `1500 ms` | `50–5000` / `100–15000` | Latency-based background throttling |
| `minFreeDiskMb` | `256 MB` | `64–10240` | Pre-update safety gate & disk pressure threshold |

## Credential Lifecycle Protections Hardened in `v1.10.8`

- **MCP OAuth password verification fix (`src/mcp-oauth.mjs`):** Fixed `verifyPassword()` object-truthiness check (`passOk?.valid`) and added `try/catch` around 2FA secret decryption.
- **Soft-deleted employee backup compatibility (`src/sqlite-backup.mjs`):** Added `'revoked'` to `user_integrations.status` and `integration_connection_history.status` SQLite `CHECK` constraints so soft-deleted employees never block encrypted backups or updates.
- **Accurate local decryption reporting (`src/integrations-google.mjs`, `src/integrations-routes.mjs`):** Stopped Google refresh from overwriting `decryptError` to `needs_reauth`, and stopped Nextcloud `/verify`, `/test`, `/self-test`, and Talk `/rooms` from misreporting local decryption failures as missing/disconnected credentials.
- **Non-destructive credential saves (`src/integrations-store.mjs`, `src/integrations-routes.mjs`, `public/app.js`):** Guarded `upsertIntegration` against clearing existing `access_secret_enc` with `NULL`, preserved existing custom `login_name` when omitted, and prevented browser password-manager autofill in `editUser()` from silently overwriting Nextcloud passwords.
- **Consistent Passenger & worker `.env` loading (`app.js`, `lib/deployment.mjs`):** Preserved `VAPID_*`/`EXPO_*` variables on Passenger boot and stripped stale inherited `process.env` keys in `loadSharedEnv(ctx)`.
