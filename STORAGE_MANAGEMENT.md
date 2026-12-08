# STORAGE MANAGEMENT — SmartTech PM (`1.3.0`)

**Implementation Modules:** `migrations/004_storage_and_file_sharing.sql`, `src/storage.mjs`, `src/storage-routes.mjs`, `scripts/cleanup.mjs`, `scripts/cleanup.sh`, `public/app.js`, `mobile/App.js`.

---

## 1. Architecture Overview & Database Engine Note

- **Physical Storage Location:** All uploaded files are stored outside `public_html` and outside the Node.js release code directory under `UPLOADS_DIR/blobs/<sha256>.stfs` (`/home/mdvovqwqjkwglcdq/employees-app/shared/uploads/blobs/...` in cPanel production). Temporary chunks stream through `UPLOADS_DIR/.tmp/`.
- **Git / Update / Rollback Safety:** Because `UPLOADS_DIR` lives inside `SHARED_DIR` (`employees-app/shared/uploads`), GitHub deployments, code upgrades, and rollbacks (`active.json` pointer switches) never touch, overwrite, or delete employee files.
- **Database Engine Transparency (SQLite vs MySQL/MariaDB):**
  - The current SmartTech PM codebase stores metadata, ownership, quotas, shares, transfer logs, and alerts in **SQLite** (`node:sqlite`, zero external dependencies) via `migrations/004_storage_and_file_sharing.sql` so existing production/v1.0/v1.1/v1.2 data upgrades seamlessly without loss.
  - Binary files are **never** stored inside the database (`BLOB` columns are not used); only metadata, SHA-256 references, sizes, and ACLs live in SQL.
  - If an explicit migration to **MySQL/MariaDB** (`mysql2`) is approved in a future release, the exact same 9 relational tables (`storage_settings`, `user_storage_quotas`, `folders`, `file_blobs`, `files`, `file_shares`, `file_transfer_logs`, `upload_reservations`, `storage_alerts`) translate 1:1 to `InnoDB` with separate `smarttech_runtime` and `smarttech_migrator` privileges.

---

## 2. Streaming Encryption, Deduplication & Performance

- **Constant-Memory Streaming (`STFS1`):**
  - Uploads stream directly from HTTP `req` in **64 KiB chunks** without buffering entire files in RAM.
  - Each 64 KiB chunk is encrypted with **AES-256-GCM** using a per-blob HKDF key derived from `DATA_ENCRYPTION_KEY`, with chunk-index + EOF AAD preventing block reordering or truncation.
  - Downloads stream and authenticate chunk-by-chunk straight into HTTP `res` with stream backpressure (`drain`).
- **SHA-256 Deduplication & Reference Counting:**
  - Plaintext `sha256` is computed on the fly while streaming.
  - If `file_blobs` already holds the same `sha256` on disk, `ref_count` is atomically incremented (`ref_count + 1`) and the temp upload is discarded—avoiding duplicate disk usage.
  - Permanent deletion (or expired trash cleanup) decrements `ref_count` inside a serialized transaction and unlinks the physical `.stfs` blob only when `ref_count <= 0`.

---

## 3. Employee File Management & API (`Web` & `Mobile` `/api/v1/*`)

| Feature | Endpoint | Notes |
|---|---|---|
| List files, folders, shares, task attachments & personal quota | `GET /api/files` | Filters: `status=active\|trashed`, `folderId`, `taskId` |
| Create / Delete folder | `POST /api/folders`, `DELETE /api/folders/:id` | Prevents duplicate folder names & path traversal |
| Streaming upload (with live `%` progress via `XHR`) | `POST /api/files/upload` | Headers: `X-File-Name`, `X-Folder-Id`, `X-Task-Id`, `Content-Length` |
| Streaming decrypted download | `GET /api/files/:id/download` | Enforces owner/share/task ACL, `can_download`, daily download quota, `sandbox` CSP |
| Share / transfer file to colleague | `POST /api/files/:id/share`, `DELETE /api/files/:id/share/:shareId` | Supports `permission: view \| download`, optional `expiresDays` & `note` |
| Move to Trash / Restore / Permanent Delete | `DELETE /api/files/:id`, `POST /api/files/:id/restore` | `?permanent=1` purges and updates `file_blobs.ref_count` |

---

## 4. User Quotas & Super Admin Dynamic Configuration

All quotas and limits are stored in `storage_settings` and `user_storage_quotas` and can be updated from the Admin Panel (`💾 Хранилище`) without modifying code:

- **Per-User & Default Settings (`PUT /api/admin/storage/quotas/:userId`, `PUT /api/admin/storage/settings`):**
  - Maximum Storage per User (`default_max_storage_bytes` = 500 MB default)
  - Maximum File Size (`default_max_file_bytes` = 50 MB default)
  - Daily Upload Limit (`default_daily_upload_bytes` = 200 MB default)
  - Daily Download Limit (`default_daily_download_bytes` = 500 MB default)
  - Allowed File Types (`default_allowed_extensions` = `.pdf,.png,.jpg,.jpeg,.webp,.txt,.docx,.xlsx,.csv,.zip`)
  - Upload/Download Permissions (`can_upload`, `can_download`)
  - File Retention Period (`retention_days`, default `0` = never expire active documents)
  - Concurrent Transfer Cap (`max_concurrent_transfers`, default `4` per user)

---

## 5. Server Disk Protection & Concurrent Upload Reservations

1. **cPanel Hosting Quota Awareness:** `getDiskAndStorageStats` combines OS filesystem stats (`fs.statfsSync`) with the configured cPanel account quota (`storage_settings.hosting_quota_bytes` or `HOSTING_DISK_QUOTA_BYTES` env), taking `min(fsAvailable, hostingQuota - appFootprint)`.
2. **Protection Thresholds (Configurable by Super Admin):**
   - **70% (`warn_pct`)**: Warning alert logged to `storage_alerts` & displayed in UI.
   - **80% (`notify_pct`)**: Admin notification alert + `audit_logs` entry.
   - **90% (`block_upload_pct`)**: **Blocks all new uploads (`507 Insufficient Storage`)** before streaming writes.
   - **95% (`critical_pct`)**: **Critical Storage Protection** — blocks uploads and triggers automatic safe cleanup of `.tmp`, stale reservations, and expired trash.
3. **Concurrent Upload Race Prevention:** Before streaming begins, `upload_reservations` reserves bytes atomically inside `BEGIN IMMEDIATE` so simultaneous uploads cannot bypass user quotas, daily limits, or disk free space.

---

## 6. Automatic Cleanup & Cron Schedule

`scripts/cleanup.mjs` (invoked by `scripts/cleanup.sh` via cPanel Cron or `POST /api/admin/storage/cleanup` by Super Admin) safely cleans:
- Expired `.tmp` upload/backup files (`> temp_ttl_hours`, default `12h`)
- Failed/expired `upload_reservations`
- Expired `file_shares` (`expires_at < datetime('now')`)
- Expired Trash items (`status = 'trashed'` older than `trash_retention_days`, default `30d`) and explicitly retention-timed files (`expires_at IS NOT NULL AND expires_at < datetime('now')`)
- Old log files (`> log_retention_days`, default `30d`)
- Old backups per retention policy (always keeping at least 3 newest backups)

> **Active Employee Guarantee:** Active files (`status = 'active'`, `expires_at IS NULL`) are **never** removed by automatic cleanup.

---

## 7. Security Controls

- All dangerous executable/script extensions (`.html`, `.htm`, `.svg`, `.js`, `.mjs`, `.php`, `.exe`, `.bat`, `.ps1`, `.sh`, `.py`, `.jar`, etc.) are hard-blocked regardless of Admin config.
- Every upload verifies both extension and file header magic-bytes (`%PDF-`, PNG, JPEG, WebP, ZIP/Office `PK`, PE/ELF rejection, no NUL bytes in text/CSV).
- Downloads enforce `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`.
- All `upload`, `download`, `share`, `trash`, `delete`, `cleanup`, and quota/settings changes are recorded in tamper-evident `audit_logs`.
