# SECURITY AUDIT REPORT — Smart Tech PM

**Auditor Role:** Senior Cybersecurity Engineer, Database Architect & Backend Security Specialist  
**Target Branch:** `security/database-hardening` (compared against `main` @ `3133a30` and parallel Codex branch `release/cpanel-1.1.0` in `../release-1.1`)  
**Audit Frameworks:** OWASP Top 10 (2021), OWASP API Security Top 10 (2023)

> **Status update — v1.3.2.** This report documents the v1.2.0 hardening and is kept for history. The `security/database-hardening` branch was merged long ago, and the current code lives in the repository root (there is no `smarttech-pm-server/` folder). Item 2 of section 4 (password-reset delivery) is **resolved in v1.3.2** by SMTP delivery. The v1.3.2 audit found and fixed new Critical/High issues: MFA setup bypass, RBAC peer escalation, lockout DoS, unenforced mandatory MFA, and trusted-proxy header handling. Those findings, the regression tests and the remaining risks are in **[SECURITY_AUDIT_v1.3.2.md](SECURITY_AUDIT_v1.3.2.md)**, which supersedes the status statements below.

---

## 1. Executive Summary

The baseline `v1.0.0` codebase had critical and high-severity authorization, authentication, database isolation, backup encryption, and API hardening gaps. On `security/database-hardening`, the backend, database schema, migration runner, backup/restore pipeline, and web frontend were redesigned into modular security-hardened components (`src/`, `migrations/`, `scripts/`, `deploy/`, `public/`, `tests/`) while preserving SQLite (`node:sqlite`) and keeping zero external server dependencies.

**Important Honesty Notice:** Parallel work by Codex on `release/cpanel-1.1.0` (`../release-1.1`) has **not yet been merged** into `security/database-hardening`. Unresolved integration gaps in Codex's branch and third-party transitive vulnerabilities in `mobile/node_modules` are explicitly documented in Section 4 so nothing is hidden.

---

## 2. Findings & Remediations (OWASP Top 10 & OWASP API Top 10)

### F-01 [CRITICAL] Broken Object Level Authorization (BOLA / IDOR) & Excessive Data Exposure
- **OWASP:** API1:2023 Broken Object Level Authorization, API3:2023 Broken Object Property Level Authorization
- **Location:** `main/server.mjs` (`GET /api/state` L257–262, `GET/POST /api/tasks/:id/comments` L381–389, `POST /api/tasks` L353)
- **Root Cause:** Any authenticated `member` received all users' emails, all project budgets/clients, and all tasks in `GET /api/state`; any user could read/write comments on any `task_id` or create tasks in arbitrary projects.
- **Fix Applied:** Implemented 5-role RBAC (`super_admin`, `admin`, `hr`, `manager`, `employee`) in `src/rbac.mjs` and scoped queries in `src/routes.mjs`. Employees see only projects/tasks they belong to, peer emails and budgets are masked, comments/tasks enforce `canViewTask`/`canAccessProject`, and `/api/employees/:id` enforces `canViewEmployeeProfile` with audit logging on denied attempts.
- **Verification:** Passed in `tests/security-auth-rbac-api.test.mjs` (Employee 2 blocked `403` on Employee 1 PII, Secret Project comments, Secret Project task creation, and peer document download).

### F-02 [CRITICAL] Weak Session Architecture, Missing 2FA, Missing Refresh Rotation & Missing Revocation
- **OWASP:** A07:2021 Identification & Authentication Failures, API2:2023 Broken Authentication
- **Location:** `main/server.mjs` (L115–168, L229–254)
- **Root Cause:** Used `scrypt` instead of Argon2id; static 30-day sessions with no idle timeout, no MFA/2FA, no active session listing/revocation, no mobile Access/Refresh token rotation, in-memory-only IP rate limiting (lost on restart), and no self-service reset token flow.
- **Fix Applied:** Upgraded to native Node 24 **Argon2id** (`m=32768, t=3, p=1`, with transparent legacy `scrypt$` upgrade on login), persistent SQLite rate limits + 5-attempt account lockout (`src/auth.mjs`), RFC 6238 TOTP 2FA + hashed recovery codes, 15-min JWT Access + rotating Refresh Tokens with family reuse detection, session revocation APIs, password complexity enforcement, and `must_change_password` gating.
- **Verification:** Passed in `tests/security-auth-rbac-api.test.mjs` (Argon2id hash & legacy `scrypt$` upgrade, 5-fail `429` lockout + unlock, TOTP/recovery 2FA login, refresh replay revoking family, session revocation, password reset).

### F-03 [HIGH] Unencrypted SQLite Backups & Missing Integrity/Restore Safeguards
- **OWASP:** A02:2021 Cryptographic Failures, A04:2021 Insecure Design
- **Location:** `main/server.mjs` (`GET /api/admin/backup` L432–445); also present in Codex `../release-1.1/lib/schema.mjs` (`snapshot`)
- **Root Cause:** `GET /api/admin/backup` exposed raw unencrypted `.db` files over HTTP `GET` (containing all hashes, session hashes, and data) with SQL string interpolation for the temp path; no automated encrypted backup, integrity test, or rollback protection existed.
- **Fix Applied:** Implemented AES-256-GCM encrypted compressed backups (`STBK1`) with `.meta.json` SHA-256 manifests (`src/backup.mjs`), retention cleanup, `scripts/verify-backup.mjs` (GCM tag + SHA-256 + `PRAGMA integrity_check`), `POST /api/admin/backup` with CSRF, and `scripts/restore.mjs` + `scripts/rollback-guard.mjs` preserving newly created employees.
- **Verification:** Passed in `tests/database-and-backup.test.mjs` and CLI `node scripts/backup.mjs --kind=daily` + `node scripts/verify-backup.mjs --latest` (tampered bundle rejected; newer employees protected on restore/rollback).

### F-04 [HIGH] In-App Storage Coupling & Lack of Schema Migrations
- **OWASP:** A05:2021 Security Misconfiguration
- **Location:** `main/server.mjs` (L21 `DB_PATH`, L34–98 inline DDL)
- **Root Cause:** Database lived inside `smarttech-pm-server/data/`, risking deletion or web exposure during deployments/rollbacks; schema changes were ad-hoc without locks, checksums, or `CHECK` constraints.
- **Fix Applied:** Added fail-closed production check in `src/config.mjs` requiring external `DB_PATH`/`BACKUPS_DIR`/`UPLOADS_DIR`/`LOGS_DIR` and explicit 256-bit keys; implemented versioned migrations (`001`–`003`) in `src/migrate.mjs` with `migration.lock`, checksum verification, pre-migration backup, and `CHECK`/trigger integrity constraints; added `deploy/cpanel-security.htaccess`.
- **Verification:** Passed in `tests/database-and-backup.test.mjs` (legacy `v1.0.0` DB upgraded cleanly; invalid production paths rejected; `node scripts/migrate.mjs` upgraded workspace DB to `003`).

### F-05 [HIGH] Sensitive Employee PII Unencrypted & Lacking Document Upload/Download Controls
- **OWASP:** A02:2021 Cryptographic Failures, A01:2021 Broken Access Control, API8:2023 Security Misconfiguration
- **Location:** New capability required across employee profiles and documents (`src/routes.mjs`, `src/files.mjs`, `migrations/003`)
- **Root Cause:** System lacked encrypted HR PII separation and secure document upload/download controls.
- **Fix Applied:** Added `employee_profiles` encrypting `phone`, `address`, `nationalId`, `emergencyContact`, `salary`, and `hrNotes` with AES-256-GCM + AAD `emp:<id>`; restricted `salary`/`hrNotes` to `hr`/`super_admin`. Implemented `src/files.mjs` encrypting uploads at rest with UUID names outside `public/`, magic-byte + extension validation (blocking `.html`, `.svg`, `.js`, `.exe`, spoofed headers), 10 MiB limit, and sandboxed attachment downloads.
- **Verification:** Passed in `tests/security-auth-rbac-api.test.mjs` (HTML/fake-PDF rejected `400`, multipart PNG & base64 PDF encrypted at rest, IDOR download blocked `403`, decrypted bytes verified).

### F-06 [HIGH] Mass Assignment & Prototype Pollution Exposure
- **OWASP:** API3:2023, A03:2021 Injection
- **Location:** `main/server.mjs` (L292 `{ ...getProject(...), ...body }`, L367 `{ ...cur, ...body }`, L411 `{ ...cur, ...body }`)
- **Root Cause:** Blindly spreading request `body` into domain objects before validation.
- **Fix Applied:** Implemented `rejectUnknownFields` and `pickAllowed` in `src/validation.mjs` rejecting `__proto__`, `constructor`, `prototype`, and unpermitted properties across all write endpoints.
- **Verification:** Passed in `tests/security-auth-rbac-api.test.mjs` (`PUT /api/employees/me` with `access`/`salary`/`__proto__` returned `400`).

### F-07 [MEDIUM] Broken Function-Level Authorization (Manager/Admin Boundary & CSRF on GET Backup)
- **OWASP:** API5:2023 Broken Function Level Authorization, A01:2021
- **Location:** `main/server.mjs` (L297 any manager could delete any project; L399–429 flat `admin`; L432 `GET /api/admin/backup`)
- **Root Cause:** No separation between `super_admin`, `admin`, and `hr`; managers could modify/delete projects owned by other managers; backup download used `GET`.
- **Fix Applied:** Enforced `super_admin` boundary in `src/rbac.mjs` (`admin`/`hr` cannot alter `super_admin` or escalate to it), restricted `manager` edits/deletes to `ownerId === user.id`, and moved backup download to `POST /api/admin/backup` with HMAC CSRF token + `Origin` check.
- **Verification:** Passed in `tests/security-auth-rbac-api.test.mjs` (Admin modifying Super Admin `403`, Manager 2 editing Manager 1 project `403`, missing CSRF `403`).

### F-08 [MEDIUM] Missing Strict Security Headers, CSP `'unsafe-inline'`, Unbounded Rate Map & Symlink/Static Path Hardening
- **OWASP:** A05:2021 Security Misconfiguration, A01:2021
- **Location:** `main/server.mjs` (L157 unbounded `loginAttempts`, L473 naive `X-Forwarded-For`, L497 static check without `realpathSync`, L506 `style-src 'unsafe-inline'`)
- **Root Cause:** Missing HSTS/X-Frame-Options/CORS allowlist, unconditional proxy header trust, no symlink realpath verification, and inline CSS attributes.
- **Fix Applied:** Hardened `src/http.mjs` (removed `'unsafe-inline'` by refactoring `public/app.js` to CSS classes + `<progress>`, added `X-Frame-Options: DENY`, `Permissions-Policy`, `COOP`/`CORP`, HSTS, strict `CORS_ORIGINS`, `TRUSTED_PROXIES` IP check, `fs.realpathSync` containment + explicit dotfile/internal path block, and `BoundedRateLimiter`).
- **Verification:** Passed in `tests/security-auth-rbac-api.test.mjs` (traversal paths `/.env`, `/.git/config`, `/data/smarttech.db`, `/%2e%2e/server.mjs` blocked; bad `Origin` returned `403`; static scan of `public/app.js` & `public/index.html` found 0 inline attributes).

### F-09 [LOW] Missing Outbound SSRF Guard Helper & SQL `VACUUM INTO` Interpolation
- **OWASP:** A10:2021 Server-Side Request Forgery (SSRF)
- **Location:** `src/validation.mjs`, `src/backup.mjs`
- **Root Cause:** No reusable SSRF validator existed for future outbound webhooks/URLs.
- **Fix Applied:** Added `assertSafeOutboundUrl` blocking non-HTTPS, credentials-in-URL, localhost, `.local`/`.internal`, RFC1918, loopback, and cloud metadata (`169.254.169.254`). Backup snapshots use strictly internal UUID-derived paths inside `BACKUPS_DIR/.tmp`.
- **Verification:** Passed unit assertions in `tests/security-auth-rbac-api.test.mjs`.

---

## 3. Dependency, Secret & Static Scan Verification

- **Server Dependencies (`package.json`):** Zero third-party dependencies (`node_modules` not used by server) → **0 known third-party server CVEs**.
- **Mobile Dependencies (`mobile/package.json`, audited via `npm audit --prefix mobile`):** **6 vulnerabilities (3 moderate, 3 high)** reported in Expo CLI/tooling transitive packages:
  - `glob <=14.0.5` (moderate)
  - `minimatch 7.0.0 - 11.0.7` (moderate, via `@expo/fingerprint` → `expo`)
  - `zod <4.6.6` (high, via `@expo/cli` → `expo`)
  - Note: Fixing via `npm audit fix --force` warns of breaking downgrade (`expo@52.0.49`). These dependencies reside in Codex's `mobile/` workspace and are build-time/CLI tooling packages, left unmodified and reported openly.
- **Static Secret & Dangerous Pattern Scan:** Scanned all 26 server source files (`src/`, `scripts/*.mjs`, `migrations/`, `public/`, `server.mjs`) for `child_process`, `eval`, `new Function`, private key headers, AWS/GitHub tokens, and inline DOM handlers → **0 hits**. (Note: `scripts/worker.mjs` and `lib/deployment.mjs` in Codex's branch legitimately use `execFileSync` with `shell: false` for CLI deployment.)
- **Automated Test Execution (`node --test tests/*.test.mjs`):** **4/4 test suites passed, 0 failed, 0 skipped** after final edits.

---

## 4. Open / Unresolved Items Requiring Action Before Production Go-Live

1. **[HIGH — Pending Merge from `security/database-hardening` into `main`]:** Codex's `origin/main` (`45ba1d4`) was merged cleanly into `security/database-hardening` and all integration gaps (`lib/release.mjs`, `lib/deployment.mjs` encrypted backups & schema v3 migrations, `scripts/dispatch.sh` `employees-app` root, `package.json` sync, `mobile/App.js` JWT/2FA/refresh) have been fixed on `security/database-hardening`. Until `security/database-hardening` is merged into `main` and released as `v1.2.0`, `origin/main` (`v1.1.0`) remains unhardened.
2. **[RESOLVED in v1.3.2 — Password Reset Delivery Channel]:** `src/mail.mjs` now delivers reset links by SMTP with verified TLS. No endpoint returns reset tokens any more. Historical text: because no SMTP/email server integration exists in the zero-dependency architecture, self-service `POST /api/auth/password-reset/request` generates a token in SQLite without emailing it; admins/HR generate and hand off single-use reset tokens via `POST /api/users/:id/password-reset` until a verified mail transport is integrated.
3. **[MEDIUM — Production Infrastructure Provisioning]:** TLS certificates (`pm.smarttechllc.am`), cPanel Application URL update (`smarttechllc.am/pm` → `pm.smarttechllc.am`), SSH Deploy Key (`github-smarttech-pm`), `shared/.env` & `shared/worker.env` secrets, and Cron jobs must be configured on the target cPanel server using `scripts/cpanel-install.sh` and `CPANEL_INSTALLATION.md`.
4. **[LOW — Mobile Expo Audit]:** 6 transitive vulnerabilities in `mobile/node_modules` (`glob`, `minimatch`, `zod` under `expo` 56) remain open until upstream Expo SDK releases patched transitive versions.
