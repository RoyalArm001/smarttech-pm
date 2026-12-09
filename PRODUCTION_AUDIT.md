# SmartTech PM — production audit, 2026-12-09

## Root Cause Analysis

The reported incident is Passenger error 82f68870 on https://bebest.am. Public HTTPS probes returned HTTP 500 for both / and /api/v1/health with successful TLS verification. Earlier probes also timed out. The account's error log and filesystem are unavailable from this workspace. Whether the operator has already corrected ENV or active.json remains unverified.

The v1.3.5 execution path confirms that failed first activation called restore(null), which deleted active.json. A subsequent Passenger startup then failed before importing server.mjs. This failure was reproduced with real Apache/mod_passenger in a disposable Linux CI host. After restoring a valid release pointer, / and /api/v1/health returned 200. An unapproved Host returned 421.

Malformed encryption keys and EXISTING_ placeholders stop config loading. A lost environment file could previously trigger fresh keys over retained database files. These are confirmed code defects and match the reported symptoms. The specific stack trace associated with 82f68870 still requires the hosting provider's log.

## Critical Issues

- Initial failed healthcheck could remove the only active pointer. Recovery now preserves the staged pointer and reports the failure.
- Missing ENV on an existing installation could generate replacement keys. Installer now refuses initialization when retained state is detected.
- Configuration mismatch between Selector environment, worker and bootstrap could select different storage paths or domains. Private shared/.env application settings are authoritative and managed DB_PATH must be absolute.

## High Priority Issues

- Release recovery previously lacked verification of installed files. Recovery checks the published digest, exact source and built assets, SQLite integrity, schema compatibility and migration ledger.
- A repaired recognized bootstrap could avoid a restart because its backup list was empty. Repeated deploy now triggers Passenger restart before the healthcheck.
- Foreign-key checks previously ran after migration commit. They now run within the transaction alongside schema version changes.
- Concurrent Passenger initialization now serializes migration work with an OS-released SQLite lock and serializes first-admin creation.
- Existing published releases caused CI publication retries to fail. Retries verify both existing assets against the deterministic build and checksums.

## Medium Priority Issues

- Older documentation contained obsolete domain settings and conflicting application-root guidance. The supported managed root is employees-app.
- Missing npm executables in minimal Cron PATH, invalid keys, missing pointers and file permissions require targeted diagnostics. doctor.sh reports PASS/WARN/FAIL without printing secret values.
- Startup messages previously allowed generated production passwords in logs. A fresh production users table now requires explicit ADMIN_PASSWORD. Production demo seeding is disabled.

## Security Findings

Host allow-list, trusted-proxy processing, secure cookies, JWT/CSRF validation, RBAC and privileged MFA remain enabled and are covered by security tests. Password reset uses the configured application origin. No OAuth callback implementation was found. Secret format validation cannot prove key provenance. env-check.mjs additionally authenticates existing encrypted profile/MFA fields and a supplied encrypted backup. File encryption and backup-key rotation require an isolated rehearsal. The detailed rotation plan covers profile fields, MFA, legacy documents and streaming blobs.

The GitHub repository currently reports public visibility. Existing committed sources and this release must remain free of runtime databases, worker credentials and private files. No production keys were read or published during this audit.

## Architecture Findings

The managed layout uses two distinct code locations. The repository supplies versioned deployment tools. Application Root contains the stable CommonJS bootstrap and points to immutable release directories. shared holds persistent data and ENV. Document Root is a separate Passenger routing directory.

```text
$HOME/repositories/smarttech-pm/       Git checkout, scripts, Cron controller
$HOME/employees-app/
  app.js, package.json, package-lock.json
  active.json
  releases/<uuid>/server.mjs, src/, lib/, migrations/, public/, dist/public/
  shared/.env, worker.env, data/, backups/, uploads/, documents/, logs/
  tmp/restart.txt
$HOME/bebest.am/                      Apache document root, Selector .htaccess
```

A Node application can run directly from a checkout, but this project's managed update/rollback system expects the above separation. Setting Application Root to the repository selects the standalone startup path and bypasses managed activation.

The backend has no external npm runtime dependencies and uses Node's built-in SQLite. An empty or absent node_modules directory after npm install can therefore be expected. Run NPM Install's HTTP availability check still fails whenever Passenger startup, ENV, pointer or database access fails. npm success does not create active.json or repair encryption keys.

Passenger configures autoInstall=false and listens on its passenger socket. A fixed TCP PORT is unnecessary in Selector. The web frontend uses same-origin /api/v1 and mobile uses the selected organization origin.

## Database Findings

The application runtime supports SQLite, WAL and schema migrations through version 5. Creating MySQL in cPanel does not switch the application. DB_HOST/PORT/NAME/USER/PASSWORD are used by the staging transfer tool only.

The offline transfer imports a verified SQLite snapshot into a separate empty MySQL schema ending in _staging and checks counts and typed SHA-256 readback. MySQL 8.4 CI passes. A runtime MySQL adapter, MySQL constraints/triggers/index migration and MariaDB version qualification remain separate work before an application cutover. Production migration was not performed.

Diagnostics use a private stable copy of DB/WAL to avoid creating SHM in the source. A busy snapshot is rejected. Space is required in TMPDIR. Backup and rollback tests preserve post-update employee data, ENV and uploaded files. Restoring an older database requires a separately approved outage and data-loss assessment.

## Deployment Findings and Fixed Issues

The installer, worker, activation, healthcheck, backup, rollback, migration and recovery paths were exercised with temporary account layouts. The installer test runs twice and verifies the same ENV and pointer. Missing ENV with retained state is rejected before network access. A failed first healthcheck retains its pointer. A missing pointer can be restored only from an authenticated, schema-compatible candidate. Modified or missing release files are rejected. A trusted original release backup is required to restore damaged code before activation.

Root bootstrap files are copied atomically. Historical release assets remain available. SQLite jobs and worker locks prevent concurrent deployment actions. Shared data is external to release directories.

## Changed Files

- Runtime and schema handling — app.js, src/app.mjs, src/config.mjs, src/db.mjs, src/migrate.mjs.
- Release management — lib/deployment.mjs, lib/release.mjs, lib/recovery.mjs, lib/diagnostics.mjs.
- Operations — scripts/cpanel-install.sh, dispatch.sh, worker.mjs, doctor.sh, doctor.mjs, recover.sh, env-check.mjs, sqlite-to-mysql.py.
- Validation — tests/recovery.test.mjs, installer.test.mjs, passenger.sh, mysql-staging.py, security-v132.test.mjs and .github/workflows/ci.yml.
- Versioning and guidance — package.json, package-lock.json, version.json, .env.example, CHANGELOG.md, README.md, CPANEL_INSTALLATION.md, DEPLOYMENT.md, DEPLOYMENT_REPORT.md, SECURITY.md, SECURITY_REPORT.md and PRODUCTION_RECOVERY.md.

## Test Results

The Linux CI matrix on Node 22.13.0, 22.23.5, latest 22 and 24 passed backend/API/security/database/backup/deployment tests for the recovery implementation. Real Apache/Passenger returned the expected 500 with a missing pointer, 200 after valid activation and 421 for an unapproved Host. Android/iOS production bundle export and MySQL staging verification passed. Windows skips the Linux shell integration cases; those run in Linux CI. Final patch results and publication are linked in the release's GitHub Actions run.

Physical mobile devices, CloudLinux's proprietary Selector healthcheck implementation, production login/MFA, original production key authenticity, filesystem ownership and the 82f68870 log remain unverified.

## Final cPanel Configuration

| Field | Value |
|---|---|
| Node.js Version | 22.23.5, with node:sqlite |
| Application Mode | Production |
| Application Root | employees-app relative to account home |
| Application URL | https://bebest.am |
| Application URI | / |
| Application Startup File | app.js |
| Document Root | $HOME/bebest.am |
| Passenger Log File | $HOME/employees-app/shared/logs/passenger.log if the host exposes this field |
| ENV file | $HOME/employees-app/shared/.env |
| Database | $HOME/employees-app/shared/data/smarttech.db, or its original absolute DB_PATH |

Configure Passenger Log File using the absolute /home/ACCOUNT/... path in Selector. If that option is unavailable, use cPanel Metrics/Errors and request the app-specific Passenger startup entry from the provider. The program cannot assume that merely creating a file will redirect Apache/Passenger logs.

Set NODE_ENV=production in Selector. APP_URL=https://bebest.am, TRUST_PROXY=1, correct TRUSTED_PROXIES, COOKIE_SECURE=1, CORS_ORIGINS=https://bebest.am and the three original secrets belong in shared/.env. For a genuinely fresh database set ADMIN_EMAIL and ADMIN_PASSWORD. APP_ROOT, SHARED_DIR and RELEASE_INSTANCE are supplied by the bootstrap. Avoid duplicating application settings in Selector. .env.example documents optional SMTP, storage, retention and store settings.

The host must provide a writable local filesystem with SQLite locking, outbound HTTPS and a functioning Passenger restart. Root privileges, Docker and PM2 are unnecessary on cPanel. CI uses an isolated Apache host to test compatibility.

## Production Recovery Commands

Run this read-only check first from a checkout containing v1.3.12 tools.

```bash
SMARTTECH_ROOT="$HOME/employees-app" SMARTTECH_DOCROOT="$HOME/bebest.am" bash "$HOME/repositories/smarttech-pm/scripts/doctor.sh"
```

The complete install command below is for an approved fresh installation or an existing installation with validated keys and a valid active pointer. It activates the latest published stable release and verifies HTTPS. Current incident recovery requires the key and candidate checks in PRODUCTION_RECOVERY.md first.

```bash
SMARTTECH_ROOT="$HOME/employees-app" SMARTTECH_REPO="$HOME/repositories/smarttech-pm" SMARTTECH_DOCROOT="$HOME/bebest.am" APP_URL="https://bebest.am" bash "$HOME/repositories/smarttech-pm/scripts/cpanel-install.sh"
```

Use the v1.3.12 checkout before invoking these commands. Activate the Selector environment if discovery cannot find Node. The recovery guide supplies a separate checkout command, offline candidate ENV verification and recover.sh UUID selection.

## Rollback Instructions

Use rollback.sh only with a verified previous release and compatible live schema. The worker verifies the retained files before switching the pointer, preserves current data and checks the restored process identity. If the schema or keys cannot be verified, restore a complete known-good generation in an isolated location and obtain data-owner approval before switching. Detailed commands and secret-rotation procedure are in [PRODUCTION_RECOVERY.md](PRODUCTION_RECOVERY.md).

## Remaining Issues and Final Production Readiness Status

The fixes are testable and publishable. Production recovery is not confirmed. The last direct checks returned 500 for both required URLs. Error 82f68870 must be correlated with the hosting log; an error identifier alone does not identify a cause. A read-only SSH alias or doctor output is required to determine whether the reported ENV and pointer problems still exist. Production deployment requires separate authorization. Acceptance also requires successful real login/MFA, data and document checks and a repeated update under the actual hosting account.
