# Antigravity Worklog — v2.8 Release, MCP Cloud/Mail & Multi-OS / Android V2.9 UI

- **Date:** 2027-01-02
- **Worker:** Antigravity (alongside concurrent Codex work in `desktop/windows/`, `mobile/mail-android/`, `resources/`, `src/auth/`)
- **Release:** `2.7 -> 2.8` (`2.8.0` technical SemVer), Schema `037`

## Summary of Implemented & Verified Changes

1. **Claude AI MCP Nextcloud & Shared Company Mailbox (`037_mcp_cloud_folder_and_shared_mail.sql`, `src/mcp/`):**
   - Improved Nextcloud transient error diagnostics (`UPSTREAM_UNAVAILABLE`) and updated `search_files` with `includeNextcloud=true` to fail loudly on upstream unavailability and search cloud folders in Armenian/Russian/Latin.
   - Added read-only object-scoped cloud tools (`list_folder`, `read_file` for `.xlsx`/`.docx`/text `.pdf` + scanned binary files, `list_recent_files`) and project `nextcloudFolder` association (`get_project` / `list_projects`).
   - Connected shared company mailboxes to MCP (thread/reply SLA tracking, attachments, draft creation, project/task linking, send disabled by default, personal mailboxes excluded by default, audit log entries).
2. **4-OS App Ecosystem & Pure OS SVG Download UI (`desktop/{mac,linux}`, `mobile/mail-android`, `src/routes/routes.mjs`, `public/js/core/app.js`, `public/styles/app.css`, `.github/workflows/{app-mac,app-linux,mail-android}.yml`):**
   - Created native macOS (`Cocoa + WKWebView`) and Linux (`GTK3 + WebKit2GTK`) desktop targets alongside Windows (`V2.8`) and Android (`V2.9`), added `/api/apps/{mac,linux}/download`, and converted `#quickAppsPopover` and `.top-pop-apps-row` into clean OS SVG buttons (`Windows`, `macOS`, `Linux`, `Android`) without MB sizes or filename strings.
3. **Android APK V2.9 Layout & Automatic Background Updates (`mobile/mail-android/src/com/royalarm/mailbebest/{PmActivity,MailActivity,SuiteActivity,ApkUpdater}.java`, `public/js/core/app.js`, `public/styles/app.css`):**
   - Preserved Codex's replacement of the separate top switcher pill bar with `#nativeSuiteMenu`, suppressed `fallbackMenu` launch flicker, aligned `#preferences.top-bar` flush up (`--topbar-offset: 52px`) and `#mobileDock` flush to the bottom edge, and hid web/PWA installers inside native shells.
   - Updated `ApkUpdater.java` to allow background checks on any network (`NETWORK_TYPE_ANY`), default `auto` install consent to `true` (enabling silent `UPDATE_PACKAGES_WITHOUT_USER_ACTION` on Android 12+ once unknown-sources permission is granted once), clean upgraded pref flags, and style the update banner cleanly.
4. **Verification:**
   - Local `npm run build`, `npm run release`, `mobile/mail-android/{test,build,verify-apk}.ps1` (`V2.9`, SHA-256 `9346A786226DC92375A174461FB25FB508A8251739E04FE27E7AE957E60F548F`), Android `lint.bat` (`0 errors`), SQLite feature/security/database/deployment/integration suites, and Playwright SQLite browser suites verified after final edits. Real macOS/Linux builds and physical Android OTA swaps run in CI / device testing.
