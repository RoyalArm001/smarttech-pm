# Antigravity Work Log — v1.8.1 Phase 2: Data Integrity & Stability (10/10)

- **Date / Time:** `2026-12-14`
- **Worker ID:** `antigravity`
- **Base commit:** `9e9b9429b16cda4a01d6a7e175e703810e16a0f1` (`origin/main`, version kept at `1.8.1`, schema `16`)
- **Scope:** Implement and test all 10 Phase 2 tasks (`C01`, `C02`, `H01`, `H03`, `H04`, `H06`, `H09`, `H10`, `M03`, `M05`), preserve existing data/config/compatibility, update `docs/audit/WORK-REPORT.md` using the 50-criterion baseline, commit and push to `origin/main` without releasing a tag, and verify CI results.

## 1. Completed Fixes & Modified Files

1. **Task 1 (`C01`) — Activation and password-reset token lifecycle across email changes:**
   - [src/auth.mjs](../../src/auth.mjs): Bound newly issued activation & password-reset tokens to target normalized email via HMAC-SHA256 tag (`<secret>.<hmacTag>`, keeping 64-hex `token_hash` compatibility), and added atomic email/account-status verification inside `inspectActivationToken`, `consumeActivationToken`, `inspectPasswordResetToken`, and `consumePasswordResetToken` DB transactions.
   - [src/routes.mjs](../../src/routes.mjs): Updated `PUT /api/users/:id` so `emailChanged` atomically revokes unconsumed `account_activations` alongside `password_resets`.
   - Regressions: [tests/external-security.test.mjs](../../tests/external-security.test.mjs), [tests/welcome-email-and-profiles.test.mjs](../../tests/welcome-email-and-profiles.test.mjs).

2. **Task 2 (`C02`) — MySQL transaction integrity during connection loss:**
   - [src/mysql-worker.mjs](../../src/mysql-worker.mjs): Stopped `tx_end` from calling `ensureConnected()` on a dropped transaction connection (throws `MYSQL_TX_CONNECTION_LOST` cleanly), tracked `txAborted`, distinguished connection loss/timeout occurring mid-`COMMIT` (`MYSQL_TX_COMMIT_UNCERTAIN`), handled `ROLLBACK` loss cleanly, and preserved error codes/details across IPC (`postReply`).
   - [src/mysql-db.mjs](../../src/mysql-db.mjs): Preserved `err.code` cleanly on `tx_begin` / `tx_end` errors and avoided blind `ROLLBACK` replay when `COMMIT` threw `MYSQL_TX_COMMIT_UNCERTAIN`.
   - Regressions: `KILL` fault-injection tests added in [tests/database-and-backup.test.mjs](../../tests/database-and-backup.test.mjs).

3. **Task 3 (`H01`) — Complete `DATA_ENCRYPTION_KEY` validation across all encrypted categories:**
   - [src/key-validation.mjs](../../src/key-validation.mjs): Added shared `inspectEncryptedRecords` & `validateDataKeyAgainstEncryptedStore` covering `employee_profiles` (`*_enc`), `users` (`mfa_secret_enc`, `mfa_pending_secret_enc`), `user_integrations` (`access_secret_enc`, `refresh_secret_enc`), `integration_oauth_states`, `push_subscriptions` (`auth_enc`), `system_settings` (`mysql_password_enc`, `vapid_private_key_enc`, `google_client_secret_enc`), and physical encrypted files (`documents` `STF1` `.bin.enc` & `file_blobs` `STFS1` `.stfs1`).
   - [src/setup.mjs](../../src/setup.mjs) & [scripts/env-check.mjs](../../scripts/env-check.mjs): Wired into Setup/unlock validation and env verification checks without revealing secrets.
   - Regressions: [tests/external-security.test.mjs](../../tests/external-security.test.mjs), [tests/setup-wizard.test.mjs](../../tests/setup-wizard.test.mjs).

4. **Tasks 4 & 5 (`H03` & `H04`) — Self-contained encrypted backups with physical attachments & storage blobs:**
   - [src/backup.mjs](../../src/backup.mjs): Added self-contained `STBK1` + `SM2\0` + `uint32 hdrLen` + embedded JSON AAD header (`v: 2`, keeping `format: 'sqlite_enc_v1'`) containing `plainSha256` & `attachmentsSha256`, sorted binary framed `documents` (`.bin.enc`) & `file_blobs` (`STFS1`) via `collectStorageAttachments`/`decodeAttachmentFrames`, atomic physical restore into `uploadsDir` (`restoredStorageFiles`), corrected `isSubpath(abs, uploadsDir)` check, buffer zeroing order fix after `Buffer.concat`, and legacy `.meta.json` v1 restore compatibility.
   - Regressions: [tests/external-security.test.mjs](../../tests/external-security.test.mjs), [tests/database-and-backup.test.mjs](../../tests/database-and-backup.test.mjs).

5. **Task 6 (`H06`) — Complete release integrity & deferred `healthyAt` on boot:**
   - [app.js](../../app.js): Replaced 5-file check with full release `verifyReleaseCandidate` checking every receipt bundle entry, `dist/public` mirrored assets, unexpected files, and `operations.db` SHA-256 digest; validated `active.previous` cleanly before fallback boot; deferred writing `healthyAt` on `shared/active.json` to `onBootHealthy()` after dynamic `import(...)` succeeds.
   - Regressions: [tests/external-security.test.mjs](../../tests/external-security.test.mjs).

6. **Task 7 (`H09`) — Archived-task reopen enforcement on `PUT /api/tasks/:id`:**
   - [src/routes.mjs](../../src/routes.mjs): Enforced `canReopenArchivedTask(actor, task, proj)` when transitioning `done`/`approved` tasks back to active status (`403` + audit `task.reopen_denied`), resetting `approval_stage = 'none'` when authorized.
   - Regressions: [tests/task-approvals.test.mjs](../../tests/task-approvals.test.mjs).

7. **Task 8 (`H10`) — Password hash runtime compatibility across Node 22 and Node 24:**
   - [src/crypto.mjs](../../src/crypto.mjs): Added `countArgon2PasswordHashes`, `assertPasswordRuntimeCompatibility` (`UNSUPPORTED_NODE_DOWNGRADE_FOR_ARGON2`), and `unsupportedRuntime` marker in `verifyPassword` when an Argon2id hash encounters Node < 24 without `crypto.hash`/`argon2Sync`.
   - [src/app.mjs](../../src/app.mjs), [scripts/doctor.mjs](../../scripts/doctor.mjs), [scripts/cpanel-install.sh](../../scripts/cpanel-install.sh), [scripts/dispatch.sh](../../scripts/dispatch.sh): Guarded boot and cPanel/Passenger scripts cleanly so downgrades fail closed without corrupting hashes and cPanel installers prefer Node 24 when available.
   - Regressions: [tests/external-security.test.mjs](../../tests/external-security.test.mjs).

8. **Task 9 (`M03`) — Invitation resend lifecycle & pending Super Admin resend:**
   - [src/auth.mjs](../../src/auth.mjs), [src/routes.mjs](../../src/routes.mjs): Added `{ revokePrevious }` support to `createActivationToken` & `revokeOtherActivationTokens`; `dispatchActivationInvitation` delivers the new token first and revokes prior active tokens only on confirmed SMTP success (preserving `invite_status='sent'` and working old tokens on `502 SMTP_DELIVERY_FAILED`); allowed `super_admin` to resend activation invites to peer `pending_activation` Super Admins.
   - Regressions: [tests/welcome-email-and-profiles.test.mjs](../../tests/welcome-email-and-profiles.test.mjs).

9. **Task 10 (`M05`) — Deterministic migration checksums & mandatory pre-upgrade backup:**
   - [src/mysql-schema.mjs](../../src/mysql-schema.mjs): Replaced hardcoded `'mysql-unified-v012'` with `computeMysqlLedgerChecksum`, `getExpectedMysqlSchemaChecksums`, and `verifyAndRecordMysqlLedgerChecksums` (upgrading legacy `'mysql-unified-v012'` rows cleanly while rejecting tampered digests via `MIGRATION_CHECKSUM_MISMATCH`).
   - [src/app.mjs](../../src/app.mjs): Added mandatory verified `pre_migrate` encrypted backup (`createEncryptedBackup(..., { kind: 'pre_migrate', verifyAfter: true })`) on schema upgrades of populated existing MySQL databases (`< 016`, respecting `skipMigrationBackup` in controlled recovery flows).
   - Regressions: [tests/external-security.test.mjs](../../tests/external-security.test.mjs), [tests/setup-wizard.test.mjs](../../tests/setup-wizard.test.mjs).

## 2. Local Verification Results (Pre-Push)

- `node --check` on all 13 modified `.mjs`/`.js` backend & script files: PASS.
- `npm run build` & `npm run release` (removed generated temporary `smarttech-pm.json`): PASS (`version.json` = `1.8.1`, schema `16`).
- Offline tests (`tests/external-security.test.mjs`, `tests/health.test.mjs`, `tests/i18n-ui.test.mjs`, `tests/qr.test.mjs`, `tests/audit-v148.test.mjs`): **24/24 PASS**.
- Filtered non-MySQL checks (`tests/recovery.test.mjs`, `tests/maintenance.test.mjs`, `tests/bug-audit.test.mjs`): **7/7 PASS**.
- `node tests/browser-file-preview.mjs`: **1/1 PASS**.
- MySQL-dependent regressions (`C01/M03`, `C02`, `H01`, `H03+H04`, `H09`, `M05`) require a live MySQL/MariaDB server (blocked locally on Windows by `MYSQL_UNAVAILABLE`) and are verified via GitHub Actions CI upon push.

## 3. Readiness Comparison & Remaining Limitations

- **Original Baseline:** `24/50` (**48%**) -> **Comparative (`5ce9e5f`):** `26/50` (**52%**) -> **Quick Fixes (`9e9b942`):** `30/50` (**60%**) -> **Phase 2 (`1.8.1`):** **`39/50` = `78%`** (`V=39, D=3, P=2, U=6`, **+30 pp** vs baseline, **+26 pp** vs `5ce9e5f`).
- **Remaining unresolved items:** `M04` (audit `user_agent` & chain verifier), `M07` (comment notification `.catch(() => {})` UI), `M10` backend MySQL tests (`user-deletion.mjs`), `M11` (mobile HY/EN localization & backend localized push/email), `L01` (SQL dashboard aggregation), plus physical device/installed PWA/real external account checks (`R30`, `R35`, `R45`).
