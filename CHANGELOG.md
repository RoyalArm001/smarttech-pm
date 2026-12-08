# Changelog

## 1.3.1 — 2026-12-08

- Fixed legacy `scrypt$` password hash auto-upgrade on Node.js 22 (`cPanel 22.23.5` and CI `22.13.0`/`22`): `verifyPassword` now flags `scrypt$` for immediate upgrade to hardened `scrypt2$` (`N=32768`) when `crypto.argon2` is unavailable, and to `$argon2id$` on Node 24+.

## 1.3.0 — 2026-12-08

- Added unified Employee File Sharing & Storage Management system (`migrations/004_storage_and_file_sharing.sql`, `src/storage.mjs`, `src/storage-routes.mjs`).
- Added streaming chunked AES-256-GCM encryption (`STFS1`), SHA-256 blob deduplication with safe reference counting, constant-memory upload/download streams, folder organization, task attachments, and live `%` transfer progress in Web and Mobile.
- Added configurable per-user & global storage quotas (max storage, max file size, daily upload/download limits, allowed file types, upload/download permissions, retention period) editable in Admin Panel.
- Added Storage Management Dashboard (hosting total/used/available disk space, DB/backup/logs/temp breakdown, per-employee usage, daily/weekly/monthly transfer volume).
- Added 70% / 80% / 90% / 95% Automatic Disk Protection with cPanel account quota support, atomic concurrent upload reservations, and scheduled cleanup (`scripts/cleanup.mjs`, `scripts/cleanup.sh`) preserving active employee documents.

## 1.2.0 — 2026-12-08

- Merged cPanel/Passenger release management (`app.js`, `lib/`, `scripts/`, `mobile/`, CI) with database and API security hardening (`src/`, `migrations/`).
- Added versioned forward-only SQLite migrations (`001`–`003`), strict `CHECK` constraints, triggers, and encrypted employee PII profiles (`AES-256-GCM`).
- Added 5-role RBAC (`super_admin`, `admin`, `hr`, `manager`, `employee`), anti-IDOR isolation, Argon2id (with Node 22 scrypt2 fallback), TOTP 2FA, rotating refresh tokens, CSRF HMAC protection, and tamper-evident audit logging.
- Added AES-256-GCM encrypted backups (`STBK1`), integrity verification, retention cleanup, and non-destructive rollback guards.
- Fixed cPanel Application Root (`employees-app`), active `package.json` sync for Run NPM Install, subdomain HTTPS (`https://pm.smarttechllc.am`), and first-time installer (`scripts/cpanel-install.sh`).

## 1.1.0 — 2026-12-08

- Added cPanel Passenger startup, production web assets and a shared SQLite data directory.
- Added Super Admin release checks, verified backups, deployment progress, logs, history and rollback.
- Added an isolated Cron deployment worker, SHA-256 verification, atomic activation and schema compatibility checks.
- Added API v1 alongside the existing API, Android and iOS clients, secure mobile sessions and store update checks.

## 1.0.0

Initial web release for projects, tasks, employees, roles, comments and database backups.
