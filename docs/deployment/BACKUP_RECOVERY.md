# BACKUP & RECOVERY — Smart Tech PM

**Implementation Modules:** `src/backup.mjs`, `scripts/backup.mjs`, `scripts/verify-backup.mjs`, `scripts/restore.mjs`, `scripts/pre-update-check.mjs`, `scripts/post-update-verify.mjs`, `scripts/rollback-guard.mjs`.

---

## 1. Encrypted Backup Format & Security Controls

All backups created by the hardened system are compressed (`gzip`, level 9) and encrypted with **AES-256-GCM** using a HKDF subkey derived from `BACKUP_ENCRYPTION_KEY` (which must be separate from `DATA_ENCRYPTION_KEY` in production):

- **Binary Bundle (`<backupId>.db.gz.enc`):**
  - `5 bytes`: Magic header `STBK1`
  - `12 bytes`: Random CSPRNG IV
  - `16 bytes`: GCM authentication tag (AAD = `smarttech-backup-v1`)
  - `N bytes`: AES-256-GCM ciphertext of gzipped SQLite snapshot
- **Manifest Sidecar (`<backupId>.db.gz.enc.meta.json`):**
  - Records `backupId`, `kind` (`daily`, `pre_update`, `pre_migrate`, `manual`), `createdAt`, `schemaVersion`, `plainSha256`, `bundleSha256`, `plainBytes`, `bundleBytes`, `encrypted: true`.
- **Scope — SQLite control database only:** these bundles contain `smarttech.db` (Super Admin, authentication, sessions, MFA, system settings, audit and update state). When the MySQL/MariaDB workspace is enabled, the workspace tables (employees, projects, tasks, comments, work logs, files metadata, notifications) live in MySQL and are **not** included. Keep MySQL protected with the hosting provider's database backups (cPanel → Backup / JetBackup, or `mysqldump --single-transaction`) on a schedule at least as frequent as `backup:daily`, and take one manually before each update. Encrypted file blobs in `UPLOADS_DIR` (default `shared/uploads`) are also outside the SQLite bundle and must be covered by the hosting file backup.
- **Snapshot Atomicity:** Snapshots are created via `VACUUM INTO` into an internal UUID-named temp path under `BACKUPS_DIR/.tmp`, checked immediately via `PRAGMA integrity_check`, packaged atomically via `.tmp` + `rename`, and tracked in `backup_history`.

---

## 2. Backup Types, Scheduling & Retention Policy

| Kind | Trigger | Retention Env Var (Default) | Minimum Retained |
|---|---|---|---|
| `daily` | Cron (`npm run backup:daily` / `node scripts/backup.mjs --kind=daily`) | `BACKUP_RETENTION_DAILY` (`14` days) | 3 backups |
| `pre_update` | Mandatory before updates (`scripts/pre-update-check.mjs`) | `BACKUP_RETENTION_PRE_UPDATE` (`30` days) | 3 backups |
| `pre_migrate` | Automatic before pending DB migrations (`src/migrate.mjs`) | `BACKUP_RETENTION_DAILY` (`14` days) | 3 backups |
| `manual` | CLI (`npm run backup`) or Admin/Super Admin API (`POST /api/admin/backup` / `backups/run`) | `BACKUP_RETENTION_MANUAL` (`14` days) | 3 backups |

**cPanel / Linux Cron Example (Daily 02:30):**
```cron
30 2 * * * SMARTTECH_DATA_DIR=/home/USER/apps/smarttech-pm/shared /usr/bin/node /home/USER/apps/smarttech-pm/current/scripts/backup.mjs --kind=daily >> /home/USER/apps/smarttech-pm/shared/logs/backup.log 2>&1
```
*(Ensure `.env` / `BACKUP_ENCRYPTION_KEY` is loaded safely in cron wrapper without world-readable permissions.)*

---

## 3. Backup Integrity Verification

`node scripts/verify-backup.mjs --latest` (or `<path-to-bundle>`) performs end-to-end verification:
1. Checks `.meta.json` `bundleSha256` against the on-disk encrypted file.
2. Decrypts AES-256-GCM (authenticating tag; any 1-bit modification aborts immediately) and gunzips.
3. Checks `plainSha256` against decrypted SQLite bytes.
4. Opens the decrypted SQLite file read-only and executes `PRAGMA integrity_check` (`=== 'ok'`) and checks presence and row counts of `users`, `projects`, `tasks`, and `schema_migrations`.
5. Updates `backup_history.verified = 1` when linked to a live database.

---

## 4. Pre-Update Gate & Safe Rollback Policy

- **Pre-Update Enforcement:** `scripts/pre-update-check.mjs` acquires `update.lock`, verifies Super Admin authorization and artifact integrity, runs a mandatory `pre_update` encrypted backup + verification, and **exits non-zero** if backup creation or verification fails — blocking the update from proceeding.
- **Code Rollback Data Protection (`scripts/rollback-guard.mjs`):**
  - Application code rollbacks **do NOT** overwrite or restore the live database to the pre-update snapshot.
  - All migrations are forward-only and additive/compatible so rolling back code preserves newly created employees, HR profiles, projects, tasks, and documents.
- **Disaster Restore (`scripts/restore.mjs`):**
  - Requires explicit `--confirm`.
  - Verifies target backup integrity **before** touching the live DB.
  - Compares live `users` IDs against the snapshot; if newer employee records exist (`id > snapMaxUser`), restore **refuses destructive overwrite** unless `--force-overwrite` is explicitly passed.
  - Always creates a safety backup of the current live DB before swapping `cfg.dbPath` atomically.

---

## 5. Executed Recovery & Verification Test Results

All backup & recovery assertions were executed via `node --test tests/database-and-backup.test.mjs` and CLI commands:
- **Encrypted Storage Check:** Confirmed raw `.db.gz.enc` bundle contains `STBK1` header and contains neither `SQLite format 3` nor plaintext user emails.
- **Tamper Detection:** Flipping 1 byte in `.db.gz.enc` caused `verifyEncryptedBackup` to fail (`false`).
- **Newer-Employee Protection:** Confirmed `restoreEncryptedBackup` refused to overwrite a live DB containing a newly added employee (`New Hire`) without `forceOverwrite: true`, and `scripts/rollback-guard.mjs` preserved `userCount: 2`.
- **Full Disaster Recovery:** Executed `restoreEncryptedBackup` with `confirm: true, forceOverwrite: true`, verifying `preRestoreBackupId` creation and exact restored counts (`users: 1`).
- **Live CLI Verification:** `node scripts/backup.mjs --kind=daily` and `node scripts/verify-backup.mjs --latest` passed on local workspace database (`verified: true`, `integrity_check: ok`).
