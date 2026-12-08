# SECURITY CONTRACT — Smart Tech PM (Database, API & Deployment Coordination)

**Branch:** `security/database-hardening`  
**Peer Integration Branch:** `release/cpanel-1.1.0` (Codex Deployment & Mobile System, inspected in sibling worktree `../release-1.1`)  
**Database Engine:** SQLite via Node.js built-in `node:sqlite` (`DatabaseSync`, WAL mode, `foreign_keys = ON`) — preserved without replacement.

> **Status — v1.3.2.** The merge-time notes below about `../release-1.1`, the Codex mobile `{ token }` login and the unencrypted `snapshot()` backups are historical and were implemented in v1.2.0–v1.3.1. The contract still applies with the following v1.3.2 additions:
> - **Schema:** migrations `001`–`005`. `version.json` schema is `{ target: 5, min: 5, max: 5, upgradeFrom: [0, 1, 3, 4], compatibleDowngrade: [4] }`. Migration 005 is additive only, so a code rollback to v1.3.1 (schema 4) is allowed without restoring the database. Before the old release takes over, the worker revokes the new restricted (`mfa_restricted`) sessions, which v1.3.1 does not know about.
> - **Release bundle:** `src/mail.mjs` and `migrations/005_security_hardening_v132.sql` are packed by the existing `lib/release.mjs` patterns and checked in CI. They are deliberately **not** in `required`, so the v1.3.2 worker can still validate and restore the v1.3.1 bundle.
> - **New secrets / settings** (only in `shared/.env`, `0600`): `SMTP_PASSWORD` (secret), `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_FROM`, optional `SMTP_CA_FILE`; `ALLOWED_HOSTS`, `HTTPS_REDIRECT`. `TRUSTED_PROXIES` must contain literal IPs only, and the app refuses to start otherwise. Mandatory 2FA for `super_admin`/`admin`/`hr` is always on in production.
> - **Mobile:** the app sends and stores a trusted-device `deviceToken` (`expo-secure-store`, kept across logouts). It does not store a session when the login answers `mfaSetupRequired`, which happens for privileged users who must enrol 2FA in the web app first.

---

## 1. Directory & Storage Isolation Contract (Production / cPanel)

1. **Code directories (`releases/<uuid>/`) MUST be immutable application bundles.**  
   No database files, uploaded documents, encrypted backups, keys, or runtime logs may live inside the code directory in `NODE_ENV=production`.
2. **External Shared Storage (`SHARED_DIR` / `SMARTTECH_DATA_DIR`):**
   - `DB_PATH` → `<SHARED_DIR>/data/smarttech.db`
   - `BACKUPS_DIR` → `<SHARED_DIR>/backups`
   - `UPLOADS_DIR` → `<SHARED_DIR>/uploads`
   - `LOGS_DIR` → `<SHARED_DIR>/logs`
   - Permissions: directories `0700`, database/key/backup files `0600`.
3. **Fail-Closed Enforcement:**  
   `src/config.mjs` (`loadConfig`) refuses to boot in `NODE_ENV=production` if `DB_PATH`, `BACKUPS_DIR`, `UPLOADS_DIR`, or `LOGS_DIR` resolves inside the code directory (`APP_ROOT`) unless `ALLOW_IN_APP_STORAGE=1` is explicitly set for emergency local debugging.
4. **Public Web Root Protection:**
   - Only `dist/public` (or `public/`) may be served statically by Node or Apache/LiteSpeed Passenger.
   - `deploy/cpanel-security.htaccess` MUST be merged into cPanel Passenger `.htaccess` to block `.*` (`.env*`, `.git`), `data/`, `backups/`, `uploads/`, `logs/`, `src/`, `scripts/`, `migrations/`, `tests/`, and `*.db*`, `*.sqlite*`, `*.sql`, `*.enc`, `*.key`, `*.lock`, `*.log`.

---

## 2. Mandatory Environment Secrets Contract

`shared/.env` (readable only by the app owner `0600`, **never** committed to Git and **never** readable by `scripts/build.mjs` or mobile builds):

| Variable | Requirement | Purpose |
|---|---|---|
| `NODE_ENV` | `production` | Activates fail-closed storage, key, cookie, and HTTPS checks |
| `APP_URL` | `https://...` (strict HTTPS origin) | HTTPS redirect enforcement & CORS origin |
| `DATA_ENCRYPTION_KEY` | Distinct 32-byte hex/base64url secret | HKDF root key for employee PII, MFA TOTP secrets, and encrypted uploaded documents |
| `AUTH_TOKEN_SECRET` | Distinct 32-byte hex/base64url secret | HS256 Access JWT signing and CSRF HMAC binding |
| `BACKUP_ENCRYPTION_KEY` | Distinct 32-byte hex/base64url secret (MUST differ from `DATA_ENCRYPTION_KEY`) | AES-256-GCM encrypted SQLite backups (`STBK1`) |
| `COOKIE_SECURE` | `1` (default in production) | Enforces `Secure` cookies and HSTS |
| `TRUST_PROXY` / `TRUSTED_PROXIES` | `1` behind Passenger/nginx, explicit proxy IP list | Prevents `X-Forwarded-For` IP spoofing |
| `UPDATE_HMAC_SECRET` | Optional 32-byte hex secret | Verifies signed release artifacts in `scripts/pre-update-check.mjs` |

> **Critical Codex Coordination Fix Required on Merge:**  
> In `../release-1.1/lib/deployment.mjs` (`build()`), strip `DATA_ENCRYPTION_KEY`, `AUTH_TOKEN_SECRET`, `BACKUP_ENCRYPTION_KEY`, and `UPDATE_HMAC_SECRET` alongside `GITHUB_TOKEN` and `ADMIN_PASSWORD` before running `npm ci` or `scripts/build.mjs`.

---

## 3. Release Packaging & Update Pipeline Contract

When merging `security/database-hardening` with `release/cpanel-1.1.0`:

1. **Release Bundle Inclusion (`lib/release.mjs`):**  
   `lib/release.mjs` (`allowed()` and `required`) MUST include:
   - `src/*.mjs` (`src/app.mjs`, `src/auth.mjs`, `src/backup.mjs`, `src/config.mjs`, `src/crypto.mjs`, `src/db.mjs`, `src/files.mjs`, `src/http.mjs`, `src/migrate.mjs`, `src/rbac.mjs`, `src/routes.mjs`, `src/validation.mjs`)
   - `migrations/*.sql` (`001_initial_schema.sql`, `002_security_and_rbac_hardening.sql`, `003_pii_documents_mfa_audit.sql`)
   - `deploy/cpanel-security.htaccess`
   Without updating `lib/release.mjs`, Codex's `scripts/package.mjs` omits `src/` and `migrations/`.
2. **Schema Version Synchronization (`version.json` & `lib/schema.mjs`):**
   - `src/migrate.mjs` sets `PRAGMA user_version` equal to the latest applied migration integer (`3` for `003_pii_documents_mfa_audit.sql`) while recording checksums in `schema_migrations`.
   - Codex's `lib/deployment.mjs` MUST invoke `node scripts/migrate.mjs` (instead of `lib/schema.mjs` which only supports `user_version <= 1`), and `version.json` MUST be updated to `"schema": { "min": 3, "target": 3, "max": 3 }` on the integrated release.
3. **Mandatory Pre-Update Sequence (No Backup = No Update):**
   - Acquire exclusive `update.lock` (`scripts/pre-update-check.mjs` or `worker-lock.db`).
   - Verify Super Admin authorization (`--authorized-by` active `super_admin` or `POST /api/v1/system/:action` authenticated with `access === 'super_admin'`).
   - Verify GitHub release digest (`sha256:...` via fine-grained read-only `GITHUB_TOKEN`, `Contents: read` only) and optional `UPDATE_HMAC_SECRET` signature.
   - Create and **verify** an encrypted `pre_update` backup (`scripts/backup.mjs --kind=pre_update` / `createEncryptedBackup`). If backup or `PRAGMA integrity_check` fails, **ABORT deployment**.
   - Apply forward-only migrations (`scripts/migrate.mjs`) and run `scripts/post-update-verify.mjs`.
4. **Encrypted Backups Only:**  
   `lib/deployment.mjs` `backup()` currently writes unencrypted `.db` files via `lib/schema.mjs` `snapshot()`. On merge, replace `snapshot()` with `createEncryptedBackup(db, cfg, { kind: 'pre_update', verifyAfter: true })` so backups in `shared/backups/` are always AES-256-GCM encrypted (`STBK1`) with `.meta.json` SHA-256 manifests and retention enforcement.
5. **Rollback Preservation Guarantee:**
   - Rolling back application code (`scripts/rollback.sh` / `scripts/rollback-guard.mjs`) switches the `active.json` release pointer back and verifies live DB integrity **without restoring pre-update DB snapshots automatically**.
   - Newly created employee accounts, HR profiles, documents, tasks, and comments created after an update MUST remain intact across code rollbacks.
   - Database-level restoration (`scripts/restore.mjs <file> --confirm`) is strictly a manual Super Admin disaster-recovery action and refuses to overwrite newer employee records unless `--force-overwrite` is explicitly supplied.
6. **Zero Arbitrary Terminal Execution from Web UI:**
   - Web routes (`src/routes.mjs`) MUST NEVER spawn shells or run arbitrary commands.
   - `POST /api/v1/system/{check,install,backup,rollback}` (Super Admin only) may only enqueue fixed allowlisted actions into `operations.db` for out-of-band CLI/cron execution by `scripts/worker.mjs`.

---

## 4. Mobile Application Contract (`mobile/`)

1. **Zero Server/DB Secrets in Mobile:** Mobile builds MUST NOT embed `DB_PATH`, DB credentials, `DATA_ENCRYPTION_KEY`, `AUTH_TOKEN_SECRET`, `BACKUP_ENCRYPTION_KEY`, or `GITHUB_TOKEN`.
2. **HTTPS Only & Secure Storage:** All calls require `https://` (`mobile/api.mjs`), and tokens are stored in OS Keychain / Keystore via `expo-secure-store` (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`).
3. **Auth Protocol Alignment Needed on Merge:**  
   `security/database-hardening` upgrades mobile login (`POST /api/v1/login` with `{ clientType: "mobile" }`) to short-lived JWT Access Tokens (`900s`) + rotating Refresh Tokens (`POST /api/v1/auth/refresh`) + 2FA challenge (`POST /api/v1/auth/mfa/verify`). Before deploying the mobile update, update Codex's `mobile/App.js` (which currently calls `/api/v1/mobile/login` expecting `{ token }`) to handle `mfaRequired`, `accessToken`, and `refreshToken` rotation.
