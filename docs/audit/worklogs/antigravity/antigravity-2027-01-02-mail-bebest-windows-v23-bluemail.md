## 2027-01-02 | Antigravity | Mail Bebest Windows V2.3 (BlueMail Suite, Program Files MSI, AES-256-GCM Vault & DB Contacts)

- **Base Commit:** `1f67d4d` (`main`, `v2.6`, Schema `036`, API `1`).
- **Objective:** Deliver full BlueMail-style desktop workflows inside `MailBebest` Windows `V2.3` (`2.3.0`) installed in `Program Files` via `.msi` with per-user AES-256-GCM + DPAPI encrypted offline working storage, auto-synced corporate DB contacts, integrated Bebest PM + Calendar + Tasks views, and auto-update push via `mail-win-v2.3`.

### Changes Implemented
1. **Backend & Web (`src/webmail/webmail-routes.mjs`, `src/routes/routes.mjs`, `public/js/core/app.js`, `public/js/features/webmail/webmail-ui.js`, `public/js/core/i18n.js`):**
   - Added `GET /api/webmail/contacts` returning active employees and configured `user_mail_accounts` / `user_mail_extras` corporate email addresses from the database (zero credentials exposed).
   - Extended `/api/apps/downloads` and `/api/apps/windows/download?format=msi` with `MailBebest-win.msi` (`Program Files\Mail Bebest`) resolution locally and from GitHub `mail-windows` release; preferred `.msi` in `#quickAppsPopover` Windows download; added `mailbebest://open` launch link in web `#mail` toolbar on Windows.
2. **Windows Desktop V2.3 (`desktop/windows/`):**
   - **`MailBebest.csproj` & `Program.cs`:** Bumped to `2.3.0` (`V2.3`); added per-user `HKCU\Software\Classes\mailbebest` URI handler (`mailbebest://open`, `mailbebest://compose?...`), `--pm` launch mode, single-instance named pipe command forwarding, and `Smart Tech PM.lnk` Start Menu companion shortcut without requiring writes to `Program Files`.
   - **`LocalInbox.cs` & `DesktopOptions.cs`:** Upgraded `Work\` vault to DPAPI-sealed **AES-256-GCM** encryption (`"AESG"` envelope, strict per-user NTFS ACL, reparse-point guard), multi-folder message persistence, encrypted attachment cache (`.attbin`), correspondents + DB `contacts.bin`, offline `pm_cache.bin`, configurable sync periods (`2w`, `1m`, `3m`, `all`), and optional PBKDF2-SHA256 Passcode Lock Screen.
   - **`MainWindow.xaml`, `MainWindow.xaml.cs`, `MainWindow.BlueMail.cs`, `BlueMailHelpers.cs`, `SettingsWindow.cs`, `MailApi.cs`, `Composer.cs`:** Implemented splash startup card, passcode lock screen, BlueMail 4-column rail (`Mail`, `Calendar`, `Contacts`, `Tasks`, `Bebest PM`), People/Services/Unread/Starred message filters, bottom Sync Period banner, `+ Task in PM` reader action, Contact Picker in Composer, and 10-section BlueMail Settings window.
3. **Verification & Release:**
   - Verified `MailBebest.exe --test` (`Smoke.cs`), Velopack `.msi` + `Setup.exe` `build.ps1`, backend `webmail.test.mjs`, `system-admin-center.test.mjs`, `i18n-ui.test.mjs`, and Playwright `browser-system-admin.mjs` + `browser-webmail-connection.mjs`.
   - Committed and pushed `main` and tag `mail-win-v2.3` to `origin`.
4. **Two-Part `v2.6` CI & Passenger Boot Fix (`app.js`, `scripts/build.mjs`, `scripts/package.mjs`, `tests/deployment/v2-versioning-and-update-notifications.test.mjs`):**
   - Root cause of `v2.6` CI `hosting` / `server` failures: `app.js` (`verifyReleaseCandidate` `semverRe`) still required 3-part versions and rejected two-part `2.6`, while `scripts/build.mjs` had `requireV2Policy: true` which rejected historical `1.6.0`/`1.6.1` fixtures run inside `lib/deployment.mjs`.
   - Updated `app.js` `semverRe` to accept both 2-part and 3-part release versions, moved `requireV2Policy: true` to `scripts/package.mjs` (`assertValidReleaseVersion(manifest.version)` retained in `scripts/build.mjs`), added regression assertions booting `app.js` on `2.6` and building `1.6.0`, and verified before pushing to `main`.
