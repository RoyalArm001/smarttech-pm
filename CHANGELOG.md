# Changelog

## 2.8 — 2027-01-02

**Bebest PM with Mail Bebest, Claude MCP Cloud & Shared Mail, Multi-OS Apps & Android V2.9 (Schema `037`)**

- **Claude MCP Nextcloud Resilience, Cloud Document Reader & Shared Company Mailbox (`migrations/037_mcp_cloud_folder_and_shared_mail.sql`, `src/integrations/integrations-nextcloud.mjs`, `src/integrations/nextcloud-control.mjs`, `src/mcp/cloud-document-reader.mjs`, `src/mcp/mcp-server.mjs`, `src/webmail/webmail-store.mjs`, `src/routes/routes.mjs`):**
  - Hardened Nextcloud connection reliability (`list_chats` / `search_files`): `search_files` with `includeNextcloud=true` returns explicit `UPSTREAM_UNAVAILABLE` / circuit-breaker diagnostics instead of silent empty lists and searches Nextcloud folders alongside files (Armenian/Russian/Latin).
  - Added read-only object-scoped cloud tools (`list_folder`, `read_file` extracting structured text/tables from `.xlsx`/`.docx`/text-based `.pdf` and returning raw file bytes/base64 for scanned PDFs/images, and `list_recent_files`) plus per-project `nextcloudFolder` linking surfaced in `get_project` and `list_projects`.
  - Connected shared corporate company mailboxes to MCP (read-only thread tracking with reply/working-day SLA filtering, message & attachment reading, draft creation, project/task linking, send disabled by default, personal mailboxes excluded by default, and full MCP audit logging).
- **Android APK V2.9 Unified Shell, Notifications, Native Languages & Automatic Background Updates (`mobile/mail-android/`, `resources/native-ui.json`, `public/js/core/app.js`, `public/styles/app.css`, `.github/workflows/mail-android.yml`):**
  - Removed the separate top switcher pill bar + duplicate bell in `SuiteActivity` / `PmActivity`, replaced it with a compact `#nativeSuiteMenu` top-bar trigger (`bebest-app://menu`), prevented fallback button flash during load, flushed `#preferences.top-bar` cleanly to top and tightened `#mobileDock` flush to the bottom edge.
  - Added Android system notification alerts (`AppAlerts`, `AlertJob`, `POST_NOTIFICATIONS`), 3-language native HY/RU/EN localization (`resources/native-ui.json`), and upgraded `ApkUpdater` for automatic background updates across Wi-Fi and cellular networks (`NETWORK_TYPE_ANY`, `auto = true` default, `UPDATE_PACKAGES_WITHOUT_USER_ACTION` on Android 12+ with pinned v2/v3 signing certificate and SHA-256 verification).
- **4-OS App Ecosystem & Pure OS SVG Downloads (`desktop/windows/` V2.8, `desktop/mac/` V2.8, `desktop/linux/` V2.8, `mobile/mail-android/` V2.9, `.github/workflows/{mail-windows,app-mac,app-linux,mail-android}.yml`, `src/routes/routes.mjs`, `public/js/core/app.js`, `public/styles/app.css`):**
  - Added native macOS (`Cocoa + WKWebView`, `BebestPM-mac.dmg` / `.zip`) and Linux (`GTK3 + WebKit2GTK`, `BebestPM-linux.deb` / `.tar.gz`) client wrappers alongside hardened Windows MSI signing/verification (`desktop/windows/` V2.8) and `/api/apps/{windows,mac,linux,android}/download`.
  - Redesigned `#quickAppsPopover` and `.top-pop-apps-row` to show clean OS SVG buttons (`Windows`, `macOS`, `Linux`, `Android`) without filenames or MB sizes, and preserved `staySignedIn` 14-day refresh handling in `src/auth/auth.mjs`.

## 2.7 — 2027-01-02

**Bebest PM with Mail Bebest for Windows and Android (Schema `036`)**

- Open the full Bebest PM workspace and switch to Mail Bebest within the same installation. PM needs an internet connection. The first Mail sign-in may ask you to confirm access.
- Download [Windows x64 MSI](https://github.com/RoyalArm001/smarttech-pm/releases/download/mail-windows/BebestPM-win.msi) or [Android 8+ APK](https://github.com/RoyalArm001/smarttech-pm/releases/download/mail-android/MailBebest-V2.7.apk). Windows requires administrator approval and Edge WebView2 Runtime. The MSI is unsigned.
- Existing Mail clients keep their package IDs and update channels. Android uses the original signing certificate. Check for updates and confirm installation when prompted.
- Server API and database schema are unchanged.

## 2.6 — 2027-01-01

**Two-Part Release Versioning & Automatic Mail Server Discovery Improvements (Schema `036`)**

- **Unified Two-Part Versioning (`app.js`, `lib/versioning.mjs`, `lib/operations.mjs`, `lib/release.mjs`, `scripts/build.mjs`, `scripts/package.mjs`, `version.json`, `package.json`, `package-lock.json`, `public/manifest.webmanifest`, `public/mail-manifest.webmanifest`, `.github/workflows/ci.yml`):**
  - Transitioned public Smart Tech PM & Mail Bebest release numbering from 3-part to two-part `MAJOR.MINOR` (`2.6 → 2.7 → 2.8 → 2.9 → 3.0`, keeping `minor` in `0..9`) while retaining `technicalVersion` (`2.6.0`) strictly for npm SemVer metadata (`package.json`, `package-lock.json`), enabling two-part `version.json` validation inside the Passenger root entrypoint `app.js` and enforcing `requireV2Policy` during release packaging (`scripts/package.mjs`) without breaking legacy `1.x` deployment build fixtures (`scripts/build.mjs`).
  - Added single-source `formatDisplayVersion` / `formatDisplayTag` (`2.5.2 → 2.5`, `2.6.0 → 2.6`, `3.0.0 → 3.0`) across `Smart Tech PM` and `Mail Bebest` footers, Settings, Admin Update Center, update notifications, diagnostics, and both PWA manifests/service workers while preserving full numeric comparison (`2.5.1 < 2.5.2 < 2.6`), rollback/backup compatibility, and existing DB schema (`36`), API (`1`), and frozen `v2.5.2` release artifacts.
- **Automatic Mail Server Discovery Hardening & Dual Client Sign-In (`src/webmail/webmail-discovery.mjs`, `src/webmail/webmail-routes.mjs`, `src/auth/auth.mjs`, `src/routes/routes.mjs`, `desktop/windows/` V2.2, `mobile/mail-android/` V2.2):**
  - Kept automatic server discovery enabled by default (`autoServer`), expanded provider/MX recognition (`yandex`, `mail.ru`, `zoho`, `live/msn`, plus Google Workspace / Microsoft 365 / Yandex 360 cloud MX aliases without trusting arbitrary MX hosts), increased DNS retry tolerance, and surfaced explicit toast/focus guidance when administrator server approval or address verification is required before saving.
  - Added `POST /api/auth/mail-app/{authorize,exchange}` PKCE `S256` handoff (`#mail-app-auth`) and direct TLS IMAP/SMTP + BlueMail notifications setup wizard (`Direct Push`, `Frequent Fetch`, `Manual`) in Mail Bebest Windows V2.2 and Android V2.2.
- **Remote Update Checking Reliability & Top-Bar Platform Download Popover (`lib/release.mjs`, `src/routes/routes.mjs`, `src/routes/system-admin-routes.mjs`, `public/index.html`, `public/js/admin/system-admin.js`, `public/js/core/app.js`, `public/js/core/i18n.js`, `public/styles/app.css`):**
  - Fixed `POST /api/system/check` failing with HTTP 503 on standalone/cPanel checkouts without `deploymentRoot`, prevented orphaned `queued`/`running` jobs (>15 min) from locking Update Center in permanent `409 BUSY`, parallelized Git fetch + GitHub Releases lookup with sanitized `remoteCheckError` & `git.fetchError` reporting, and updated `githubSource.latest()` to ignore non-PM companion release tags while keeping `v*` validation fail-closed.
  - Added authenticated `GET /api/apps/downloads`, `/api/apps/windows/download`, and `/api/apps/android/download` endpoints (streaming local installers or redirecting securely to verified GitHub Release assets) and replaced the single PWA button in `#topBarCollapsibles` with the `#quickAppsPopover` menu featuring custom Windows (`.msi` PerMachine `Program Files` default + `.exe` fallback), Phone (`Android APK`), and PWA SVG download options across RU/EN/AM, light/dark themes, and mobile/desktop viewports.
- **Mail Bebest Windows V2.3 BlueMail Suite, `Program Files` MSI, Encrypted Offline Vault & DB Contacts (`desktop/windows/`, `src/webmail/webmail-routes.mjs`, `public/js/features/webmail/webmail-ui.js`):**
  - Added `GET /api/webmail/contacts` reading all active corporate employees and configured mailbox addresses from the database (without exposing secrets), plus Windows protocol link `mailbebest://open` inside webmail `#mail`.
  - Upgraded `MailBebest` Windows (`2.3.0`, tag `mail-win-v2.3`) for `Program Files\Mail Bebest` (`PerMachine` `.msi`) isolation with DPAPI + **AES-256-GCM** encrypted per-user `Work\` storage (all folders, 4 MB bodies, offline attachments, contacts, PM deadlines cache, PBKDF2-SHA256 optional App Lock PIN), BlueMail 4-column UI (`Mail`, `Calendar`, `Contacts`, `Tasks`, `Bebest PM` integrated launcher with `--pm` & `mailbebest://` protocol handler), People/Services/Unread/Starred filters, Sync Period selector, and 10-section BlueMail `SettingsWindow`.
- **Mail Bebest Windows V2.4 Fluent UI/UX Redesign (`desktop/windows/`, tag `mail-win-v2.4`):**
  - Redesigned the Windows desktop suite (`2.4.0`) with Modern Fluent Light & Dark design tokens (`HeaderBg`, `AccentBrush`, `AccentHoverBrush`, `AccentSoftBrush`, `ScrollThumbBrush`), sleek custom ScrollBars, rounded TextBox/PasswordBox/ComboBox/ListBoxItem controls, widened `84px` left navigation rail with active soft-accent highlight, folder unread count badges (`BadgeVisibility`), email preview snippets (`PreviewText`/`PreviewVisibility`) + context menu, themed Reader card with sender copy button (`CopySenderEmailClick`) and live dynamic-resource attachment/link pills, Contact row quick Email/Task buttons + large colored avatar card, Calendar urgency date cards, Tasks priority color stripe & status pills, Bebest PM 4-KPI dashboard cards + project `ProgressBar` widgets, top-bar PIN lock shortcut, floating Toast feedback pill, and consistent control styling across `SettingsWindow` and `Composer`.
  - Fixed `Account.ToString()` / `Accounts` ComboBox display (`DisplayMemberPath` with `ControlTemplate` binding) and dynamic theme switching on message attachments/links (`SetResourceReference`), verified via headless `MailBebest.exe --test` (`Smoke.cs`), dark/light screenshot inspection, and Velopack `PerMachine` `.msi` / `Setup.exe` packaging.

## 2.5.2 — 2027-01-01

**Stable inbox refresh and independent Mail Bebest windows (Schema `036`)**

- Background updates keep the open email, search text and list position in place. Temporary connection failures leave the current message visible.
- Opening a link to a removed mailbox now falls back to an available mailbox. A stalled initial inbox request offers a retry after 45 seconds in browsers that support request timeouts.
- Mail Bebest and Smart Tech PM open in separate windows or tabs. Each app handles its own update messages, notifications and draft recovery.
- No database migration or API changes are required.

## 2.5.1 — 2027-01-01

**Voice-to-Text Dictation, Standalone Mail Bebest PWA, Full Claude MCP Mail Suite & On-Device Proofreading (Schema `036`)**

- **Voice-to-Text Dictation Across All Messaging & Comment Inputs (`public/js/features/voice-input.js`, `public/js/features/integrations.js`, `public/js/features/webmail/webmail-compose.js`, `public/js/core/app.js`, `public/js/features/task-workspace.js`, `public/index.html`, `public/styles/app.css`, `public/sw.js`, `src/core/http.mjs`):**
  - Added reusable `window.SmartTechVoiceInput` controller using native Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`) with live `.st-voice-bar` interim preview, deduplicated continuous phrase commitment, cursor-preserving text insertion dispatching standard `input`/`change` events, instant `hy-AM` / `ru-RU` / `en-US` language switcher pills, automatic stop on send/close/navigation, and localized HY/RU/EN microphone error feedback across `#chat`, `#mail` Compose, Project Discussions/Suggestions, and Task Comments.
- **Dedicated Mail Bebest Standalone PWA (`/mail`, `public/assets/icons/mail-logo.svg`, `public/assets/icons/mail-icon-*.png`, `public/mail-manifest.webmanifest`, `public/mail-sw.js`, `src/core/http.mjs`, `public/js/core/app.js`, `public/js/features/webmail/webmail-ui.js`, `public/js/core/i18n.js`):**
  - Designed custom vector **Mail Bebest** SVG logo and raster PNG app icons (`192x192`, `512x512`, `maskable 512x512`, Apple Touch `180x180`).
  - Added independent `/mail` PWA entry reusing the single HTML shell cleanly via `src/core/http.mjs` (`meta[name="app-mode"][content="mail-pwa"]`, `/mail-manifest.webmanifest` with `id: "/mail"`, `scope: "/mail"`, `start_url: "/mail"`, and scoped `/mail-sw.js` with isolated `mail-bebest-shell-` cache and mail push click routing), landing directly on Corporate Mail (`#mail`) after login while preserving all themes, HY/RU/EN localization (`document.title` branded `Mail Bebest`), voice dictation, compose shortcuts (`?compose=1`), and one-click links between SmartTech PM and Mail Bebest.
- **Full Claude AI / MCP Corporate Mail Suite (`src/mcp/mcp-server.mjs`, `src/mcp/mcp-oauth.mjs`, `src/webmail/webmail-routes.mjs`, `src/routes/routes.mjs`, `public/js/admin/mcp-admin.js`, `public/js/features/integrations.js`, `tests/features/webmail.test.mjs`):**
  - Exposed shared `registerWebmailRoutes` operations (`accounts`, `folders`, `messages`, `readMessage`, `readAttachment`, `setFlags`, `moveMessage`, `send`, `prepareTask`) to MCP under strict `mail.read` / `mail.send` (and dual `mail.read` + `pm.write`) scopes, explicit confirmation/idempotency keys, SSRF/host guards, and zero credential/diagnostic exposure.
  - Added `list_mailboxes`, `list_mail_folders`, `list_emails`, `get_email`, `read_email_attachment` (safe UTF-8 extraction for text formats & clean binary metadata), `send_email` (with `references`, `signatureLang`, and authorized PM `fileIds`), `set_email_flags` (seen/flagged), `move_email` (folder move without permanent expunge), and `import_email_to_task_draft`.
- **On-Device Multilingual Proofreading, i18n Completeness & CI Hardening (Concurrent Merge + Verification):**
  - Preserved concurrent on-device Armenian/Russian/English spell & punctuation checking (`public/js/features/proofreading.js`, `proof-worker.js`, `proof-{hy,en,ru}.js`, `tools/build-proof-dictionaries.mjs`, `src/routes/{settings-routes,workspace-customization}.mjs`, `public/js/features/workspace-customizer.js`, `tests/browser/browser-proofreading.mjs`, `tests/features/workspace-onboarding.test.mjs`), adding lossless `deflate-raw` dictionary compression (`DecompressionStream` inside `proof-worker.js`) so `smarttech-pm.json` stays comfortably below `16 MiB` (`15,737,200` bytes) for seamless `v2.5.0 -> v2.5.1` auto-updates, while raising `lib/release.mjs` `maxAssetBytes` to `64 MiB` (`64 * 1024 * 1024`) with cross-platform `githubSource` bundle-size verification in `tests/deployment/v2-versioning-and-update-notifications.test.mjs`.
  - Restored dropped mail directory translations and added missing `work-time-admin.js` translation keys in `public/js/core/i18n.js` (`0` missing keys across all `public/js/` modules), allowed `/mail-*` icons in `public/sw.js` `SHELL_ASSET_RE`, and extended `.github/workflows/ci.yml` + `tests/ci/passenger.sh` to verify `/mail` PWA, webmail UI, sidebar/snow, and proofreading end-to-end.

## 2.5.0 — 2027-01-01

**Mobile `#chat`/`#mail` Fixed-Viewport Flex Layout & Banner Compacting (`v2.4.9` CI Follow-Up, Schema `036`)**

- **`public/styles/app.css`:**
  - Added `main > #notifForceBanner` to `flex: 0 0 auto` so fixed-height flex views (`#chat`, `#mail`) never compress the notification banner across adjacent elements.
  - Compacted `.notif-force-banner` inside mobile `#chat` and `#mail` views (`flex-wrap: nowrap`, single-line header action) and hid `#appFooter` in mobile `#app[data-view="chat"]` (consistent with `#app[data-view="mail"]`), restoring full clickable room list height (`browser-integrations.mjs` iPhone 13 Talk click check).

## 2.4.9 — 2027-01-01

**Mobile Fixed-Dock Scroll-Clearance Fix (`v2.4.8` CI Follow-Up, Schema `036`)**

- **`public/styles/app.css`:** Added `scroll-padding-top` / `scroll-padding-bottom` on `html` and `scroll-margin-top` / `scroll-margin-bottom: calc(var(--dock-height) + 32px + env(safe-area-inset-bottom))` inside `@media (max-width:760px)`, ensuring controls scrolled into view on mobile viewports (such as `#settings/notifications` toggles beneath `#notifForceBanner`) always clear the fixed `.mobile-dock` instead of sitting underneath it (`browser-settings.mjs` iPhone 13 toggle check).

## 2.4.8 — 2027-01-01

**Corporate Mail-to-App/Desktop/Push Notifications & Mandatory Notification Enforcement (Schema `036`)**

- **Database Schema `036` (`migrations/036_webmail_notifications.sql`, `src/db/mysql-schema.mjs`, `src/db/sqlite-backup.mjs`):**
  - Added `notification_preferences.notify_mail` (`DEFAULT 1`), `mail_system_settings.mail_notify_enabled` (`DEFAULT 1`), `mail_system_settings.force_notifications` (`DEFAULT 1`), and `last_notified_uid`, `last_inbox_uidnext`, `last_inbox_sync_at` on `user_mail_accounts` & `user_mail_extras`.
  - Upgraded SQLite `notifications` table structure in `036` with `discussion_id` and `target_url` without restricting notification `type` values, preserving existing notification rows identically to MariaDB.
- **Lightweight Mail -> App / Computer / Push Notification Engine (`src/webmail/webmail-imap.mjs`, `src/webmail/webmail-notify.mjs`, `src/webmail/webmail-routes.mjs`, `src/core/app.mjs`, `src/core/i18n-server.mjs`, `src/routes/routes.mjs`):**
  - Added `checkImapInboxNewMail` using `STATUS (MESSAGES UNSEEN UIDNEXT)` fast-path + read-only `EXAMINE` + `BODY.PEEK[HEADER.FIELDS ...]` so checking incoming mail never marks messages `\Seen`, never floods IMAP, and silently seeds historical `last_notified_uid` on initial setup without flooding legacy inbox mail.
  - Added atomic `WHERE COALESCE(last_notified_uid, 0) < ?` claiming in `runWebmailInboxSyncSweep`, coalescing single (`mail_received`) and multi-message (`mail_received_batch`) arrivals across HY/RU/EN in-app bell alerts, visible computer desktop notifications, PWA Web Push, and Expo Mobile Push with direct deep links to `#mail` / `#mail/<accountId>`.
  - Added `POST /api/webmail/sync-notifications`, interactive INBOX baseline tracking (`recordInteractiveInboxBaseline`), per-employee `notifyMail` preference (`#settings/notifications` & `PUT /api/notifications/preferences`), and background 60s presence-aware monitoring sweep.
- **Mandatory Notification Activation Enforcement (`public/index.html`, `public/js/core/app.js`, `public/styles/app.css`, `public/js/core/i18n.js`, `public/js/features/webmail/webmail-ui.js`):**
  - Added non-dismissible `#notifForceBanner` across desktop & mobile requiring every employee (when `forceNotifications` is active) to allow browser/desktop and app/mail notifications, with one-click activation and a 3-step `openNotificationUnblockGuide()` modal when blocked (`denied`).
  - Added instant `renderMandatoryNotificationBanner()` updates on HY/RU/EN language switches, fixed initial desktop popup delivery (`notifSessionInitialized`), `#navMailBadge` unread counter sync, per-employee `notifStatus` readiness badges in `#users/mail`, and admin switches (`mailNotifyEnabled`, `forceNotifications`) in `#setup`.

## 2.4.7 — 2026-12-31

**Fixed-Window Minute-Boundary Stability Guard (`v2.4.6` CI Follow-Up, Schema `035`)**

- **`tests/integrations/nextcloud-control-load.test.mjs`:** Added a pre-burst UTC minute-boundary margin check before the `20`-request distributed `globalRpmLimit = 8` test so rapid bursts cannot straddle `:59s -> :00s` UTC and double-count across two fixed `60s` buckets on CI runners (`v2.4.6` tag `server (22.23.5)` hit `13 !== 8` across `:00.000Z`).

## 2.4.6 — 2026-12-31

**Webmail Compose Modal Visual & Ergonomic Polish (Schema `035`)**

- **`public/js/features/webmail/webmail-compose.js`, `public/styles/app.css`:**
  - Redesigned `#wmComposeForm` inside `.wm-compose-dlg` into an edge-to-edge sticky header (`.wm-compose-header` aligned cleanly with `.dlg-x-close` and `.wm-sender-badge.is-active`), compact scrollable body (`.wm-compose-body`), and sticky action footer (`.wm-compose-footer`), eliminating redundant outer dialog padding (`padding: 0`) and unnecessary vertical scrolling.
  - Replaced legacy underlined `.link-btn` links (`+ Add Cc`, `Hide`, `Configure`) with subtle inline `.wm-chip-action` pills, aligned `+ Cc` directly on the `To *` label row, unified attachment controls & status on one horizontal row, tightened `.wm-compose-sig-head` so HY/RU/EN signature controls stay on a single line, and refined Dark/Light contrast on the SmartTech signature preview card.

## 2.4.5 — 2026-12-31

**Deduplicated Special IMAP Folders & Closable Folder Panel (Schema `035`)**

- **Deduplicate Special IMAP Folders (`src/webmail/webmail-imap.mjs`, `public/js/features/webmail/webmail-{ui,viewer}.js`):**
  - Added canonical ranking (`rankSpecialFolderCandidate`, `deduplicateImapMailboxes`) across special roles (`inbox`, `sent`, `drafts`, `archive`, `junk`, `trash`) preferring non-empty folders, matching RFC 6154 `\SpecialUse` flags, and standard folder names while also improving Sent copy folder selection (`saveImapSentCopy`).
  - Automatically hides empty duplicate folders (`spam`, `INBOX.Junk`, `INBOX.Archive` when `total === 0 && unseen === 0`) so users never see multiple Spam or Archive folders; non-empty secondary aliases remain accessible cleanly inside a collapsible **`Доп. папки`** section.
- **Closable / Collapsible Mail Folder Panel (`public/js/features/webmail/webmail-ui.js`, `public/styles/app.css`, `public/js/core/i18n.js`):**
  - Added a visible close **`×`** button (`#wmBtnCloseFolders`) in the folder rail header to hide the left folder pane on desktop, tablet, and mobile (`is-folders-collapsed`, per-user `localStorage` persistence), expanding the email list and reader width and providing a crisp one-click reopen bar (`#wmBtnOpenFolders`).
  - Added regression assertions across `tests/features/webmail.test.mjs` and `tests/browser/browser-webmail-connection.mjs`.

## 2.4.4 — 2026-12-31

**`openEmpActionMenu` Isolated-Slice Guard Fix, Sidebar UI Refresh & Winter Mode (Schema `035`)**

- **`public/js/core/app.js`:** Restored the `typeof canManageTargetSecurity !== 'function'` safety guard inside `openEmpActionMenu()` alongside `isSuperAdmin()`, resolving the `ReferenceError: canManageTargetSecurity is not defined` failure in `tests/browser/browser-file-preview.mjs`.
- **Sidebar SVGs, Winter Mode & Consolidated Webmail Settings (`public/index.html`, `public/js/core/app.js`, `public/js/core/i18n.js`, `public/js/features/workspace-customizer.js`, `public/styles/app.css`, `tests/browser/browser-sidebar-snow.mjs`):** Preserved concurrent sidebar SVG refinements, admin icon parity, optional per-browser winter snow toggle (`#snowToggle`), and unified `#mail` header **`⚙ Настройки`** modal (`v2.4.3`).

## 2.4.3 — 2026-12-31

**Clean Mail Header, Unified Settings Modal & Super-Admin Managed Mailbox Access (Schema `035`)**

- **Unified Settings & Clean Workspace (`public/js/features/webmail/webmail-ui.js`, `public/styles/app.css`, `public/js/core/i18n.js`):**
  - Removed all scattered settings-related controls (`✒ Подпись`, `✉ Почта сотрудников`, `⚙ Подключение`) from the `#mail` header bar and folder rail footer, consolidating them inside a single tabbed **`⚙ Настройки`** (`openMailSettingsModal`) dialog (`Подпись`, `Подключение и ящики`, `Почта сотрудников`, `Шаблон и логотип`).
- **Managed Mailboxes & Access Control (`src/webmail/webmail-{routes,store}.mjs`, `src/routes/routes.mjs`, `public/index.html`, `public/js/core/app.js`, `public/js/admin/employee-monitoring.js`, `public/js/features/workspace-customizer.js`, `tests/features/webmail.test.mjs`, `tests/browser/browser-webmail-connection.mjs`):**
  - Restricted self-service credential entry globally (`auto_only`), hid unassigned Mail navigation entries cleanly until Super Admin assigns a mailbox (`#users/mail`), kept Mail credential/server management scoped strictly to `super_admin`, and aligned `webmail.test.mjs` + `browser-webmail-connection.mjs` cleanly for full CI verification.

## 2.4.2 — 2026-12-31

**Unified Webmail Settings Modal & Clean Header Bar (`v2.4.1` UX Follow-Up, Schema `035`)**

- **`public/js/features/webmail/webmail-ui.js`, `public/styles/app.css`, `public/js/core/i18n.js`:**
  - Removed all scattered settings/configuration buttons from the Corporate Mail top header (`✒ Подпись`, `✉ Почта сотрудников`, `⚙ Подключение`) and the bottom folder rail signature button, replacing them with a single unified **`⚙ Настройки`** (`#wmBtnSettings`) button alongside `↻ Обновить` and `+ Написать письмо`.
  - Added tabbed **`openMailSettingsModal()`** consolidating **`✒ Подпись`** (3-language preview & phone/language selection), **`⚙ Подключение и ящики`** (connection parameters, multi-mailbox add/disconnect or read-only check under `auto_only`), **`✉ Почта сотрудников`** (admin KPI overview + one-click link to `#users/mail`), and **`🎨 Шаблон и логотип`** (Super Admin 3-language corporate signature & SmartTech logo studio).

## 2.4.1 — 2026-12-31

**Idempotent `upgradeMysqlSchema` `has033` Guard (`v2.4.0` Follow-Up, Schema `035`)**

- **`src/db/mysql-schema.mjs`:** Added missing `Boolean(currentMain) ||` guard to `has033` inside `upgradeMysqlSchema()` (matching `has026`, `has029`, and `has030`), preventing the `033` `auto_mode` backfill check from returning non-null on subsequent idempotent passes once schema advances past `033` (`tests/database/dual-db.test.mjs`).

## 2.4.0 — 2026-12-31

**Outlook / BlueMail Webmail Workspace Redesign, Duplicate IMAP Folder Fix, 3-Language Corporate Signatures & Multi-Mailbox Auto-Discovery (Schema `035`: `034` + `035`)**

- **Outlook / BlueMail Workspace & Maximized Screen Area (`public/js/features/webmail/webmail-{ui,viewer}.js`, `public/styles/app.css`, `public/js/core/i18n.js`):**
  - Removed the redundant `.wm-status-strip` status banner above the active mail workspace and moved live connection status (`.wm-inline-dot.is-active` + test button) cleanly into the folder rail header alongside `+ Написать письмо`.
  - Enabled full-viewport flex layout (`#app[data-view="mail"]:has(.wm-workspace)`) matching Outlook/BlueMail density so the folder rail, message list, and HTML reading iframe fill the available workspace area cleanly without top/bottom clipping or wasted margin.
  - Replaced emoji folder icons with clean SVG vector icons, added quick filter pills (`Все` / `Непрочитанные` / `★`), sender initial avatar badges (`tone-0..5`), unread indicator bars, attachment clip icons, and CSP-safe command toolbar buttons (fixing desktop `.wm-mobile-only` specificity so mobile back button stays hidden on desktop).
  - Fixed real IMAP folder translation & duplication: `folderDisplayName()` now uses `'Архив писем'` (`Archive` / `'Արխիվ'`) instead of `'Арխիվ'` -> `'Պատմություն'`, and deterministically disambiguates multiple IMAP folders sharing a canonical role (`Archive` vs `Archive · INBOX.Archive`, `Spam` vs `Spam · spam`) so two folders never show identical labels.
- **3-Language Corporate Email Signatures & Default SmartTech Company Logo (`migrations/034_webmail_signatures.sql`, `public/assets/icons/mail-company-logo.png`, `src/webmail/{webmail-signature,webmail-store,webmail-routes}.mjs`, `src/mail/mail.mjs`, `src/db/{mysql-schema,sqlite-backup}.mjs`, `public/js/features/webmail/{webmail-compose,webmail-ui}.js`):**
  - Additive Migration **`034`** (preserving `001..033` untouched) storing corporate signature enablement, default language (`auto | am | ru | en | none`), editable AM/RU/EN templates, custom PNG/JPEG/WebP logo bytes (`<= 512 KB`, magic-byte validated), and per-employee `signature_lang`, `signature_phone`, and `signature_title`.
  - Bundled SmartTech's official logo (`public/assets/icons/mail-company-logo.png`, 31,905 B) as the default logo across all corporate mail accounts (`GET /api/webmail/signature/logo` + RFC `multipart/related` `cid:smarttech-logo@smarttechllc.am` inline attachment on outbound HTML emails).
  - Every signature dynamically injects the active sending mailbox address (`account.email`), ensuring emails sent from any primary or secondary account carry that exact sender address without spoofing (`rejectUnknownFields` enforced on `PUT /api/webmail/signature`).
  - Added Super Admin **Corporate Signature Studio** inside System Settings (`#setup`) and as a quick-access modal **`✒ Шаблон подписи`** inside **`#users/mail`**, per-employee signature fields (`signatureTitle`, `signaturePhone`, `signatureLang`) in the remote mail editor, personal **`✒ Подпись`** viewer/editor modal, live AM/RU/EN/None switcher & preview inside Compose, and automatic suppression of inline CID images from the attachment download chips bar (`!a.inline`).
- **Multi-Mailbox Management & Automatic Mail Server Discovery (`migrations/035_webmail_extra_accounts.sql`, `src/webmail/webmail-discovery.mjs`, `src/auth/{key-validation,user-deletion}.mjs`, `tests/features/webmail-discovery.test.mjs`):**
  - Additive Migration **`035`** adding `user_mail_extras` (`account_id`, unique `(user_id, email)`) so admins can assign multiple corporate/additional mailboxes per employee (`accountId` scoping across Webmail & Admin endpoints, key validation & cleanup on user deletion) and automatically discover IMAP/SMTP host/port/TLS via company policy, provider presets, and DNS SRV (`POST /api/admin/webmail/users/:id/discover`).

## 2.3.1 — 2026-12-31

**Setup Panel `#users/mail` Navigation Prop & Mobile UI CI Race Guard (`v2.3.0` Follow-Up, Schema `033`)**

- **`public/js/core/app.js`:** Passed `go` callback to `SmartTechWebmail.mountAdminPanel()` inside `bindSmtpAndIntegrationsHandlers()` so clicking **`Почта сотрудников`** inside **System Setup (`#setup`)** directly navigates to `#users/mail`.
- **`tests/browser/browser-mobile-ui.mjs`:** Eliminated async `hashchange` timing races in `open(page, view)` by awaiting `#app[data-view]` update before checking `aria-busy`/`networkidle`, and ensured `<dialog>` closure settles cleanly before dispatching `visibilitychange` (keeping `main` and release CI green deterministically).

## 2.3.0 — 2026-12-31

**Centralized Admin-Only Corporate Mail Mode Default, Strict Credential Lock & Zero-N+1 `/api/state` (Schema `033`)**

- **Additive Migration `033` & Centralized Default (`migrations/033_webmail_admin_managed_default.sql`, `src/db/{mysql-schema,sqlite-backup}.mjs`, `src/webmail/webmail-{store,routes}.mjs`, `version.json`):**
  - Advanced schema to **`033`** (preserving `001..032` untouched) switching default `mail_system_settings.auto_mode` to **`auto_only`** so employees cannot enter or overwrite mail credentials manually; only Super Admin / Admin add and repair employee mailboxes remotely.
  - Enforced backend `auto_only` guards on `POST /api/webmail/connect`, `POST /api/webmail/test` (blocking credential/host override payloads from non-admins while keeping empty-body self-checks), and `DELETE`/`POST /api/webmail/disconnect` (blocking non-admin mailbox removal).
- **Employee Read-Only Mail Status & Admin One-Click Access (`public/js/features/webmail/webmail-ui.js`, `public/js/core/{app,i18n}.js`):**
  - Removed password/credential inputs, `⚙ Подключение` settings button, and `Настройки / сменить пароль` buttons for non-admin employees whenever `auto_only` is active — displaying read-only live status (`Активна` / `Не настроена` / `Ошибка`), `↻ Обновить статус` / `↻ Проверить`, and remote repair guidance.
  - Added **`Почта сотрудников` (`#users/mail`)** quick card in `#admin`, quick action button in `#setup` & `#mail` admin views, and 8 new HY/RU/EN translation tuples (`0` duplicate keys).
- **Zero-N+1 `/api/state` Performance Fix (`src/routes/routes.mjs`, `src/webmail/webmail-store.mjs`):**
  - Moved `me.webmail` data loading directly into the single main `userSql` `LEFT JOIN user_mail_accounts` query via `buildLightWebmailFromRow()`, keeping `/api/state` strictly at **8 constant SQL queries** (`security-v132.test.mjs`).

## 2.2.9 — 2026-12-31

**Employee Mail Directory (`#users/mail`), Live Mail Status Indicators & Remote Connection Repair (Schema `032`)**

- **Admin Employee Mail Directory & Remote Repair (`src/webmail/webmail-{store,routes}.mjs`, `public/js/features/webmail/webmail-ui.js`, `public/js/core/app.js`):**
  - Added dedicated **`#users/mail` («Почта сотрудников»)** management subpage accessible directly from **Users (`#users`)** for Super Admin / Admin (`canActorManageSecurity`-enforced), with live KPI filters (`Всего`, `Активны`, `С ошибкой`, `Не настроены`), search, inline per-employee corporate email & password assignment/update, individual & bulk live verification (`Проверить все`), and 1-click **Remote Auto-Repair (`Исправить`)** / **`Исправить проблемные`**.
  - Added **`GET /api/admin/webmail/users/:id`** and **`POST /api/admin/webmail/users/:id/repair`** (`mode: 'auto' | 'sync_defaults' | 'cpanel_sync_password'`) enabling administrators to remotely diagnose, recover mismatched IMAP/SMTP host/port/TLS (`993/465` TLS ↔ `143/587` STARTTLS) configurations, optionally sync mailbox passwords via cPanel UAPI `/execute/Email/passwd_pop`, persist healed credentials (`status = 'connected'`), clear user caches, and record `webmail.admin_repaired` / `webmail.admin_repair_failed` audit events with step-by-step trace output.
- **Employee Card `Почта` Tab & Directory Pill (`src/diagnostics/monitoring-and-incidents.mjs`, `public/js/admin/employee-monitoring.js`, `public/styles/app.css`):**
  - Exposed lightweight `webmail` integration status on `GET /api/employees/directory` (supporting `?integrationStatus=...` filtering) and added a crisp **`Mail` status pill** on employee cards plus a dedicated **`Почта`** tab inside `openEmployeeCenterModal` (`#users/<id>/mail`) sharing the unified `buildEmployeeMailEditorHtml` / `wireEmployeeMailEditor` component with full remote diagnostics & repair.
  - Fixed `dialog.emp-center-dlg` background/text CSS variables (`--panel`/`--text`) and added missing-column `users` schema fallbacks (`gender`/`nationality`) in `GET /api/employees/directory` & `GET /api/employees/:id/overview`.
- **Zero-Polling Employee Live Mail Status (`src/routes/routes.mjs`, `public/index.html`, `public/js/core/{app,i18n}.js`, `public/js/features/webmail/webmail-ui.js`):**
  - Added lightweight `me.webmail` summary inside `GET /api/state` (`getLightWebmailSummary`: `active`, `connected`, `status`, `email`, `lastError`) without opening IMAP connections on page load.
  - Added a live green/red status indicator dot (`#navMailStatusDot`) on the sidebar **`Почта`** button (expanded & collapsed rail) and top **`wm-status-strip`** inside `#mail` with 1-click connection test and instant reflection of remote admin fixes; added 46 new HY/RU/EN translation tuples (`0` duplicate keys added).

## 2.2.8 — 2026-12-31

**Webmail Release CI & SMTP Non-Enumerable Password Fix (`v2.2.7` Follow-Up, Schema `032`)**

- **`src/mail/mail.mjs`:** Added `withSmtpDefaults()` inside `verifySmtpConnectionWithConfig()` and `sendMailWithSmtp()` so non-enumerable `cfg.smtp.password` (`enumerable: false` set by `loadConfig()`) is preserved instead of dropped by object spread (`welcome-email-and-profiles.test.mjs`).
- **`public/js/core/app.js`:** Guarded `openEmpActionMenu()` with `typeof canManageTargetSecurity === 'function'` so isolated Playwright menu harness evaluation (`tests/browser/browser-file-preview.mjs`) runs cleanly without global scope assumptions.
- **`tests/ci/mariadb-upgrade-ci.mjs`:** Replaced hardcoded post-upgrade schema assertion `31` with dynamic `Number(targetMeta.schema?.target || 32)` for Schema `032`.
- **`tests/features/webmail.test.mjs`:** Added explicit non-enumerable `cfg.smtp.password` verification covering `verifySmtpConnection(cfg)` and `sendMailWithSmtp(cfg.smtp, ...)`.

## 2.2.7 — 2026-12-31

**Built-In Corporate Webmail (`IMAP 993 / SMTP 465` TLS, Auto & Manual Setup, Task Conversion & cPanel Auto-Provisioning, Schema `032`)**

- **Zero-Dependency Backend Modules (`src/webmail/webmail-{mime,imap,store,routes}.mjs`, `src/mail/mail.mjs`, `src/routes/routes.mjs`, `src/core/{config,http}.mjs`):**
  - Implemented pure `node:tls`/`node:net` IMAP4rev1 (`webmail-imap.mjs`) supporting implicit TLS (`993`), `STARTTLS`, literal `{N}` framing, Modified UTF-7 folder names (`INBOX`, `Sent`, `Drafts`, `Trash`, Cyrillic/Armenian folders), `SPECIAL-USE` classification, `UID SEARCH`, bounded paginated headers (`<= 50`), on-demand message fetches (`25 MiB` cap), `\Seen`/`\Flagged` updates, safe `MOVE`/`COPY`/`EXPUNGE`, and automatic `APPEND` to `Sent` on outbound mail.
  - Added full RFC 2047/5322/2045 MIME parser & strict XSS sanitizer (`webmail-mime.mjs`) supporting UTF-8/Windows-1251/KOI8-R charsets, `quoted-printable`/`base64`, nested multipart trees, inline `cid:` data-URI substitution, active tag/script/event/CSS-exfil stripping, external tracker image blocking by default (`Показать изображения` opt-in reload), and blocked executable attachment filtering.
  - Extended `src/mail/mail.mjs` (`buildWebmailMessage`, `verifySmtpConnectionWithConfig`, `sendMailWithSmtp`) with `To`/`Cc`, `In-Reply-To`/`References` threading, per-user TLS SMTP auth, and raw RFC 5322 output for `Sent` archiving.
  - Implemented DNS-pinned SSRF checks (`resolvePinned` + `isPrivateOrReservedIp`), bounded LRU metadata caches (`TtlLruCache`, zero email bodies stored in SQL), AES-256-GCM per-user password + optional cPanel API token encryption (`user-webmail-v1` subkey), RBAC + per-employee isolation, and `SENSITIVE_API_RE` rate limits on `/connect` and `/test`.
  - Served email HTML bodies exclusively via `/api/v1/webmail/messages/:uid/html` (`RAW_RESPONSE`, `X-Frame-Options: SAMEORIGIN`, scoped CSP `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'`) rendered inside `<iframe sandbox="">` without relaxing parent SPA CSP (`style-src 'self'`).
  - Added 1-click email-to-task workflow (`POST /api/v1/webmail/messages/:uid/prepare-task`) importing selected attachments directly into encrypted SmartTech storage (`file_blobs`) and prefilling `editTask`.
  - Added Super Admin & Admin control endpoints (`/api/v1/admin/webmail/{settings,users/:id,users/:id/provision,users/:id/test}`) supporting both **Automatic** (`admin_preconfigured` credentials or 1-click `cPanel UAPI /execute/Email/add_pop`) and **Manual** employee connection flows.
- **Database Schema `032` (`migrations/032_webmail.sql`, `src/db/{mysql-schema,mysql-migrate,sqlite-backup}.mjs`, `src/auth/{key-validation,user-deletion}.mjs`, `version.json`):**
  - Additive migration `032` introduces `mail_system_settings` (default `mail.smarttechllc.am`, `993/tls`, `465/tls`, `auto_and_manual`) and `user_mail_accounts`, preserving all historical migrations `001..031`.
  - Integrated Webmail encrypted secrets into `key-validation.mjs`, SQLite backup/restore parity (`sqlite-backup.mjs`, `mysql-migrate.mjs`), and complete credential wipe (`status='revoked'`, `password_enc=NULL`) on employee deletion (`user-deletion.mjs`).
- **Modular Frontend UI (`public/js/features/webmail/webmail-{viewer,compose,ui}.js`, `public/index.html`, `public/sw.js`, `public/styles/app.css`, `public/js/core/{app,i18n}.js`, `workspace-customizer.js`, `settings-routes.mjs`):**
  - Added dedicated **Mail (`#mail`)** section in navigation (desktop sidebar, mobile dock/drawer, workspace customizer, default landing page), 3-pane workspace with folder tree, search & pagination, sandboxed HTML/Text viewer with `SmartTechFilePreview.open` attachment preview, Compose/Reply/Reply-All/Forward modal with PC & PM Files attachments and unsaved draft guard, task creation modal, `Настройки -> Интеграции` card, Super Admin panel in System Settings, and Admin employee mailbox configurator in Team menu.
  - Added full HY/RU/EN translations (`0` duplicates), strict zero-inline-style CSP compliance, dark/light theme support, and responsive mobile (`0px` overflow) layout.
- **Verification:** Added `tests/features/webmail.test.mjs` (MIME/XSS/UTF-7 + full TLS IMAPS/SMTPS + cPanel mock + encrypted key validation + user deletion + SSRF suite), updated schema `032` regression assertions across database/security/MCP tests, and verified Playwright Chromium desktop & mobile UX (`0` errors, `0` CSP violations, `0px` mobile overflow).

## 2.2.6 — 2026-12-31

**cPanel `.htaccess` Compatibility & Password-Reset Rate-Limit Fix (`v2.2.5` Follow-Up, Schema `031`)**

- **`deploy/cpanel-security.htaccess`:** Moved `LimitRequestFields`, `LimitRequestFieldSize`, and `RequestReadTimeout` (valid only in Apache server config / `<VirtualHost>`, not `.htaccess`) out of active `.htaccess` directives into the documented WHM/VirtualHost include block while keeping `LimitRequestBody 67108864` active in `.htaccess`.
- **`src/auth/auth.mjs`:** Stopped clearing `reset:pub:` and `reset:admin:` hourly password-reset quota buckets inside `clearLoginProtection()` so consuming one reset token preserves the hourly email-throttle ceiling (`security-v132` #620 + anti-flood defense).
- **`tests/security/security-v225.test.mjs`:** Added `.htaccess` context check asserting no server-config-only directives appear uncommented.

## 2.2.5 — 2026-12-31

**HTTP/DDoS Hardening, Auth/MCP/Storage Security & Full-Site Bug Fixes (Schema `031`)**

- **HTTP / DDoS / Proxy Resilience (`src/core/app.mjs`, `src/core/config.mjs`, `src/core/http.mjs`, `lib/operations.mjs`, `lib/maintenance.mjs`, `deploy/cpanel-security.htaccess`, `SECURITY.md`, `docs/security/API_SECURITY.md`):**
  - Configured HTTP server socket timeouts and connection bounds (`headersTimeout=15s`, `requestTimeout=120s`, `keepAliveTimeout=5s`, `maxHeadersCount=64`, `maxRequestsPerSocket=1000`, `maxConnections=512`, `setTimeout=30s`) plus bounded `closeIdleConnections()`/`closeAllConnections()` shutdown drain.
  - Added CIDR + literal IP `net.BlockList` support for `TRUSTED_PROXIES` and opt-in `TRUST_CLOUDFLARE=1` (`cf-connecting-ip`), upgraded `BoundedRateLimiter` to true LRU with expired-first eviction and `Retry-After` headers, added declared `Content-Length` pre-reject and 30s timeout/abort cleanup to `readRawBody`, capped multipart parts at 64, added bounded LRU `STATIC_FILE_CACHE` with `no-store` preservation, added `/file-preview.js`, `/office-preview-worker.js`, `/sheetjs.js`, `/pdfjs.js`, `/pdfjs-worker.js`, and `/bg-*.svg` to `setupStaticAllow` and `buildHash`, allowed `PATCH` and blocked `http://` CORS origin downgrades behind HTTPS proxies.
  - Added read-only `checkMaintenanceBlocking(shared)` before auth/lease admission so public unauthenticated requests never trigger SQLite write locks during DDoS floods while preserving maintenance `503 UPDATE_IN_PROGRESS` responses; added Apache `LimitRequestBody`, `LimitRequestFields`, `LimitRequestFieldSize`, and `mod_reqtimeout` directives in `deploy/cpanel-security.htaccess`.
- **SSRF, Mail & Outbound Network Hardening (`src/core/validation.mjs`, `src/integrations/integrations-net.mjs`, `src/integrations/nextcloud-control.mjs`, `src/integrations/integrations-routes.mjs`, `src/mail/web-push.mjs`, `src/mail/mail.mjs`, `src/db/mysql-wire.mjs`):**
  - Hardened IPv4/IPv6 CIDR blocking (`::1`, `[::1]`, `::ffff:`, `64:ff9b::/96`, `64:ff9b:1::/48`, `fe80::/10`, `fec0::/10`, `2002::/16`, `2001::/32`, `100::/64`, `.localhost`).
  - Replaced native `fetch` in `web-push.mjs` delivery and subscription validation with DNS-pinned `safeOutboundRequest` (`maxRedirects: 0`), prevented `5xx` upstream responses from resetting runtime breakers in `integrations-net.mjs` and `nextcloud-control.mjs`, fixed `Set` check on `allowedHosts`, atomic `consume: true` check on Nextcloud login poll, and `provider = 'google_drive'` scoping on attachment unlink, cleaned `mail.mjs` MIME framing + STARTTLS timeout listener handoff, and omitted SNI `servername` on MySQL IP literals.
- **Auth, MFA, Setup, MCP & Storage Security (`src/auth/auth.mjs`, `src/auth/user-deletion.mjs`, `src/mcp/mcp-oauth.mjs`, `src/mcp/mcp-server.mjs`, `src/routes/setup.mjs`, `src/routes/routes.mjs`, `src/storage/storage.mjs`):**
  - Separated public vs admin password-reset rate buckets, made `verifyMfaChallenge` lock/attempt counting atomic (`FOR UPDATE` + `attempts < 5`), fixed `confirmMfa` same-window TOTP step reuse inside `db.tx` and revoked `trusted_devices` + MCP connections on MFA change/disable, pruned stale dynamic `mcp_oauth_clients`, and revoked MCP connections in `softDeleteEmployee`, `/api/auth/logout-all`, `PUT /api/users/:id`, and `/revoke-sessions`.
  - Blocked `recover-access` / `setup/save` from minting unverified sessions over MFA-enabled Super Admins and restricted setup-complete cookies when MFA enrollment is required; enforced `hasPermission(user, ...)`, `accessibleProjectIds` array conversion, `reviewerId` RBAC visibility, `assertActiveManagerAssignee`, approval workflow locks against participant bypass, `update_user` self-demotion/hierarchy checks, `must_change_password` blocking in MCP OAuth, fail-closed malformed policy JSON, atomic `cost`-weighted distributed MCP rate limiting, prototype-safe `parseCookiesSimple`, and batch RPC weight charging.
  - Added MySQL `GET_LOCK`/`RELEASE_LOCK` (`withBlobLock`) around `file_blobs` deduplication and `purgeFileRecord` file ops, checked mid-stream NUL bytes across all chunks for `.txt`/`.csv`, restricted `internal_note` support attachments to `super_admin` in `canUserAccessFile`, wrapped `/api/tasks/:id/comments` links in `workDb.tx`, included `workflow_status = 'archived'` in `/api/tasks/archive` & deadline overdue exclusion, fixed `recurring-tasks.mjs` `'ticket'`/`'manager_review'` + absent `task_members.created_at`, fixed `support-routes.mjs` internal note attachment leak, `diagnostics.mjs` audit column query, `backup.mjs` `pre_restore` preservation, `deployment.mjs` backup kind, and scoped `presence.mjs` queries.
- **Frontend UI, PWA & Lifecycle Fixes (`public/js/...`, `public/sw.js`):**
  - Cleared session caches/filters/open dialogs on `showLogin()`, deferred `URL.revokeObjectURL` across all blob downloads (`1500ms`), fixed async `bindSearch` focus crash + storage in-place row filter + reminder email diff-only `PUT`s + comment/tab/admin log/picker async sequence guards, self-cleaned `attachMentionAutocomplete` global pointer listeners and `onboarding-tour.js` resize listeners, keyed `workspace-customizer` feed cache by `userId` with baseline updates & drag cancellation cleanup, fixed `task-workspace.js` comment draft loss and infinite loading on Fullscreen toggle, deduplicated `onboarding-admin.js` checkboxes, fixed `system-admin.js` `<input type="date">` value truncation, escaped `cls` in `countries-flags.js`, removed dead nested code in `integrations.js`, and added offline-only `/index.html` navigation fallback in `sw.js`.
- **Verification:** Added `tests/security/security-v225.test.mjs`; rebuilt assets + unpacked release bundle check (`verify-everything.mjs`), all 17 non-MySQL `.test.mjs` suites, and Playwright local browser suites (`browser-ui-local.mjs`, `browser-file-preview.mjs`, `verify-v225-browser.mjs`) passed locally (zero runtime dependencies added; Schema unchanged at **`031`**). Full MySQL + 9-job cross-browser suite verified via GitHub Actions CI.

## 2.2.4 — 2026-12-29

**High-Fidelity OpenXML Excel Preview, Embedded Logos & Zoom Controls (Schema `031`)**

- **Root Cause:** `v2.2.2`'s Excel preview called SheetJS CE 0.20.3 without style extraction, explicitly dropped worksheet drawing/media relationships, returned only raw unstyled cell text arrays, hid zoom buttons, and rendered a generic CSS grid with forced `min-width: 5rem` and `white-space: pre-wrap`.
- **Direct OpenXML SpreadsheetML Engine (`public/js/features/office-preview-worker.js`):**
  - Replaced unstyled XLSX text dumping with a zero-dependency, security-hardened direct OpenXML parser (preserving strict zip-bomb, CRC-32, XXE/DOCTYPE/ENTITY, macro, external-link, and memory bounds; zero server binaries or external upload services).
  - Preserves original column widths (Excel MDW pixel math), row heights (`pt → px`), merged cells (`colSpan`/`rowSpan`, clamped across 50-row page boundaries), cell borders (hair/thin/dotted/dashed/medium/thick/double + resolved colors), background fills, ECMA-376 theme + HSL tint + indexed palette colors, fonts (family/size/color/bold/italic/underline/strikethrough with Armenian/Cyrillic fallback stacks), horizontal/vertical alignments, text wrapping, indentation, vertical rotation, rich text runs (`<r><rPr><t>`), `showGridLines` toggle (print-clean quotations vs gridded sheets), tab colors, hidden rows & columns, and stored cached formula results (never evaluates untrusted formulas).
  - Uses SheetJS CE 0.20.3 `SSF.format` for currency (`֏`, `$`, `₽`), percentage, negative `[Red]` conditional formats, and dates (`date1904` + auto-escaping dots in European/Armenian/Russian `dd.mm.yyyy` formats so SSF never throws `"bad second format: ."`).
  - Extracts strictly allow-listed, magic-byte-validated raster images/company logos (`PNG`/`JPEG`/`WEBP`/`GIF`/`BMP`, `<= 4 MB`/file, `<= 32 MP`, max `24` images / `8 MB` total) from `xl/drawings/` + `xl/media/*` as safe `data:` URIs (`SVG`/`WMF`/`EMF`/external URLs refused).
  - Enhanced legacy BIFF8 (`.xls`) fallback to preserve column widths, row heights, merges, and hidden flags.
- **Excel-Style Preview UI (`public/js/features/file-preview.js`, `public/styles/app.css`, `public/js/core/i18n.js`):**
  - Added auto initial `Fit to width` zoom (capped at `100%` so wide commercial documents open readable immediately), `Fit to window`, zoom `−`/`+`, zoom `%` selector (`25%..200%`), `100%` reset, fullscreen re-fit, proportional CSS scaler wrapper with accurate scrollbars, white paper sheet surface (legible in both light & dark themes), DOM-measured 0px-drift logo overlay layer (`.xlsx-drawings-layer`, keeping `<table>` free of `<img>`), Excel-style bottom worksheet tab bar synced with `<select>`, and 5 new HY/RU/EN i18n keys (`0` duplicates).
  - Preserved PDF, image, text, DOCX, CSV (including mobile scrollable grid), permissions, Nextcloud routing, and single close `×` button.
- **Explicit Unsupported Features:** Charts/Sparklines/SmartArt/Shapes, vector images (`SVG`/`WMF`/`EMF`, blocked for security), conditional formatting rules (color scales/data bars/icon sets), PivotTables, macros/VBA, external data links, live formula recalculation, print headers/footers/diagonal borders/comments popups/freeze panes, and legacy `.xls` embedded drawings/full theme colors.
- **Tests (`tests/browser/browser-file-preview.mjs`):** Updated sheet selector assertion for strict mode alongside zoom `<select>` and added assertions for worksheet tabs and Fit/Reset controls; verified visually with Armenian/Russian/English commercial quotation fixture containing logo, theme colors, merges, hidden row/col, rich text, cached formulas, `֏`/`$`/`₽`, `%`, and `dd.mm.yyyy` / `yyyy-mm-dd` dates (`0` errors, `0` CSP violations, `0px` mobile overflow).

## 2.2.3 — 2026-12-29

- Let the browser offer to save or update the login password after successful sign-in, including completed two-factor verification. Browser preferences control the prompt.
- Keep one-time and recovery codes out of the credential request. Sign-in continues when the browser does not support or declines saving.

## 2.2.2 — 2026-12-29

- Preview XLSX, XLS and CSV with worksheet selection, formatted values and paged read-only tables. DOCX previews show body text.
- Open task attachments from drafts, files, reference materials and submission history. Nextcloud document previews request original bytes instead of thumbnails.
- Bound preview transfers and Office processing. Existing storage policies, permissions and download actions remain in effect.

## 2.2.1 — 2026-12-24

**Modernized Sidebar SVG Icon Set, Pinned Pushpin Indicator & Clickable Home Logo (Schema `031`)**

- **Replaced misleading pinned dot (`public/styles/app.css`, `public/js/features/workspace-customizer.js`):** Removed `#nav button.is-pinned .nav-lbl::after` (which looked like a green/teal unread task or notification indicator under teal accent) and replaced it with a subtle flush-right monochrome pushpin SVG (`.nav-pin-ico`, `title="Pinned section"`, hidden automatically in collapsed rail mode and whenever a real unread badge is displayed). Replaced `★` Unicode shortcut icon with a crisp mini SVG star.
- **Clickable Smart Tech Brand Logo (`public/index.html`, `public/js/core/app.js`, `public/styles/app.css`):** Converted `#sidebarBrandBtn` (and `#topBarBrand`) to accessible `data-act="go-home"` buttons that navigate to the home page (`dashboard` or permitted fallback) in both expanded sidebar and collapsed icon-rail modes, with subtle hover lift/glow and focus ring.
- **Unified Modern SVG Icon System (`public/index.html`, `public/js/core/app.js`):** Upgraded workspace, admin, area-switcher, rail toggle, and footer icons to a cohesive `stroke-width="1.75"` rounded Lucide-style set (clearly differentiating `Chat` speech bubble with dots vs `Support` headset, 3-column Kanban `Board`, rounded check-square `Mine`, shield-check `Admin`, etc.) and added 3 HY/RU/EN i18n keys (`0` duplicates).

## 2.2.0 — 2026-12-24

**Deterministic Top-Bar Scroll Reset in `browser-regressions.mjs` (Schema `031`)**

- Fixed the intermittent 30s Playwright timeout in `tests/browser/browser-regressions.mjs` (`QA-14`) observed on the `v2.1.8` and `v2.1.9` tag CI runs (`#topProfileBtn` intercepted pointer events on `#languageSwitcher .flag-btn.active` whenever the previous `#users` dialog edit left `window.scrollY > 42` and the top bar remained scroll-collapsed).
- Explicitly scrolls to top and waits for `#preferences` to expand before cycling languages in `QA-14` (Schema unchanged at **`031`**; `main` run of `v2.1.9` had already passed 9/9).

## 2.1.9 — 2026-12-24

**Complete Workspace Drag-and-Drop, Appearance Background Studio, Scenic Image Gallery & Encrypted Disk Background Storage (Schema `031`)**

- **Additive Schema `031` & Encrypted Disk Storage (`migrations/031_background_file_storage.sql`, `src/db/mysql-schema.mjs`, `src/db/sqlite-backup.mjs`, `src/db/backup.mjs`, `src/routes/settings-routes.mjs`, `src/routes/workspace-customization.mjs`, `src/routes/routes.mjs`):**
  - Added nullable `storage_key` column to `user_workspace_backgrounds` (`001..030` checksums untouched).
  - Stored uploaded personal background images (PNG/JPEG/WebP, magic-byte validated, SVG refused, max 2 MB) AES-256-GCM encrypted (`SWB1` header, `0600` permissions) in `cfg.uploadsDir/workspace-backgrounds/<uuid>.enc` instead of bloating MariaDB `LONGTEXT` (`data_b64` left empty for new uploads, legacy `data_b64` rows remain readable for seamless upgrades).
  - Cleaned up replaced/deleted `.enc` files automatically and included `workspace-backgrounds/*.enc` inside self-contained encrypted backups (`src/db/backup.mjs`).
  - Added validated `background.fit` (`cover`/`contain`/`tile`) and `background.position` (`center`/`top`/`bottom`/`left`/`right`) customization fields.
- **Scenic Built-in Background Image Gallery (`public/assets/backgrounds/bg-*.svg`, `src/core/http.mjs`, `public/sw.js`):**
  - Added 6 crisp lightweight SVG backgrounds (`ararat-dawn`, `yerevan-horizon`, `alpine-waves`, `aurora-ribbons`, `geometric-glass`, `nordic-forest`) served from `/bg-*.svg` (flattened cleanly in release bundle `dist/smarttech-pm.json`) and cached by Service Worker.
- **Background Studio in `Profile → Appearance` (`public/js/core/app.js`, `public/js/features/workspace-customizer.js`, `public/styles/app.css`):**
  - Embedded dedicated `renderBackgroundStudio` directly inside `settings/appearance` with Default, Solid colors (+ custom hex), 6 Gradients, Scenic Gallery, Personal Upload/Replace/Remove, Brightness, Blur, Overlay Opacity, Scaling (`fit`), Position (`position`), explicit Preview/Save/Cancel/Reset controls, and a CSP-safe live mini workspace preview.
  - Fixed stacking context (`.ws-bg-layer` `z-index: 0`, `#app` `position: relative; z-index: 1; background: transparent`) and high-contrast `.area-context` pill badge so chosen backgrounds appear cleanly across the entire main working environment (`#dashboard`, `#board`, `#projects`, mobile), not only inside Settings.
- **Workspace Page HTML5 Drag-and-Drop (`settings/workspace`):**
  - Added true HTML5 drag-and-drop (`draggable="true"`, visual drop zones/targets, single-line aligned controls, accessible `↑`/`↓` fallback) for BOTH **Sidebar Navigation Sections** (reorder & drag between visible/hidden) and **Dashboard Widgets** (reorder, resize `S/M/L/Full`, toggle visibility).
  - Replaced duplicated background form in `settings/workspace` with compact live mini workspace preview + direct link to `Profile → Appearance`, plus explicit `Preview` / `Undo` / `Cancel` / `Reset` / `Save` controls.
- **New Employee Onboarding Wizard Step 2 (`public/js/features/onboarding-tour.js`):**
  - Integrated scenic background gallery, personal image upload/replace/remove, scaling/position controls, brightness/blur/overlay sliders, symmetrical 2×2 settings grid, and live mini workspace preview directly into Step 2 (`appearance`).
- **Translations & Tests (`public/js/core/i18n.js`, `tests/features/workspace-onboarding.test.mjs`, schema `031` assertions):**
  - Added 30 new HY/RU/EN translation keys (0 missing, 0 duplicate keys).
  - Expanded `workspace-onboarding.test.mjs` to assert encrypted disk storage, empty DB `data_b64`, replacement cleanup, backup archiving, legacy `data_b64` fallback, `fit`/`position` validation, and strict 2-employee isolation.
  - Updated schema version assertions (`030` → `031`) across 6 test files; verified locally with `i18n-ui`, `migration-007-to-011`, `verify-everything.mjs`, and 34/34 Playwright E2E checks (0 post-login browser errors, 0 external Nextcloud requests, `GET /api/state` SQL queries constant at `8`, full server restart persistence, 0px mobile overflow).

## 2.1.8 — 2026-12-24

**Singleton Seed Parity for `workspace_admin_defaults` in Backup & Migration (Schema `030`)**

- Added `workspace_admin_defaults` to the singleton pre-copy clear list in `src/db/sqlite-backup.mjs`, to `isSingletonTable` in `src/db/mysql-migrate.mjs`, and seeded identical default JSON values in `src/db/mysql-schema.mjs` (matching `presence_settings` convention), resolving `dual-db.test.mjs` and `setup-wizard.test.mjs` failures observed on `v2.1.7` (109/111 server tests, all 12 browser tests, `hosting`, `mobile`, and `mysql-staging` had already passed).

## 2.1.7 — 2026-12-24

**Personal Workspace Customization, Drag-and-Drop Dashboard, Guided Tours & Intelligent User Onboarding (Schema `030`)**

- **Additive Schema `030` (`migrations/030_workspace_customization_and_onboarding.sql`, `src/db/mysql-schema.mjs`, `src/db/sqlite-backup.mjs`):**
  - Added `user_workspace_backgrounds` (private per-user raster background storage, PNG/JPEG/WebP magic-byte validated, SVG refused, max 1.5 MB), `user_onboarding_state` (status, current step, completed/skipped steps, seen tours/features, recommended template), and `workspace_admin_defaults` (single-row Super Admin onboarding defaults).
  - Stored versioned `workspaceConfig` (`schemaVersion: 2`) cleanly inside `user_preferences.prefs_json` without modifying the legacy `/api/me/preferences` contract or losing existing user settings; historical migrations `001..029` untouched.
  - Integrated `diagnoseWorkspaceCustomizationLocal(db)` into Diagnostics (invalid JSON, orphaned onboarding/background rows, invalid statuses/MIME).
- **Backend Customization & Onboarding APIs (`src/routes/settings-routes.mjs`, `src/routes/workspace-customization.mjs`, `src/routes/routes.mjs`):**
  - Added `GET/PUT /api/me/workspace-config`, `POST /api/me/preferences/reset`, `PUT/DELETE/GET /api/me/background` (private to owner, `CSP: default-src 'none'; sandbox`), `GET/PUT /api/me/onboarding`, `POST /api/me/onboarding/restart`, and lightweight `GET /api/workspace/dashboard-feed` (existing DB tables only; zero Nextcloud polling).
  - Added Super Admin-only `GET /api/admin/onboarding`, `PUT /api/admin/onboarding/defaults` (never overwrites existing personal settings), `POST /api/admin/onboarding/users/:id/restart`, and `POST /api/admin/onboarding/users/:id/reset-workspace` (requires explicit `{ confirm: true }`).
  - Kept `GET /api/state` strictly constant query count (`small=8, big=8`) via `LEFT JOIN`s; stripped all personal customization fields from `users[]`.
  - Strict server-side allow-list validation: hex color regex, bounded brightness/blur/opacity, allow-listed nav sections/widgets/shortcuts — zero arbitrary HTML/JS/CSS injection.
- **Frontend Customization Studio, Personalized Dashboard & Onboarding (`public/js/features/workspace-customizer.js`, `public/js/features/onboarding-tour.js`, `public/js/admin/onboarding-admin.js`, `public/js/core/app.js`, `public/styles/app.css`, `public/js/core/i18n.js`):**
  - **6 Workspace Templates:** `standard`, `employee`, `project_management`, `management`, `minimal`, `custom`, with non-forced role-based recommendation badges.
  - **Background Studio (CSP `style-src 'self'` compliant):** Default, solid colors + custom hex, 6 gradients, 8 pure-CSS built-in presets, personal uploaded images (client-side optimized up to `1600px`), brightness/blur/opacity sliders, live preview, readability scrim.
  - **Customizable Drag-and-Drop Dashboard:** 13 RBAC-gated widgets with drag-and-drop AND accessible keyboard/button reorder (`↑`/`↓`), resize (`S`/`M`/`L`/`Full`), hide/restore, single-request persistence.
  - **Personal Navigation & Shortcuts:** Reorder, pin, hide (Settings, Help, notifications & security never hideable), restore hidden sections, compact/expanded sidebar, start page, up to 8 personal shortcuts.
  - **7-Step New Employee Onboarding Wizard & Reusable Spotlight Tour:** Launches on first login without interrupting mandatory password change or mandatory 2FA; live contextual spotlight tooltips, progress bar, Next/Back/Skip/Pause/Resume/Restart, optional contextual hints without restarting full onboarding after updates.
  - **Super Admin Panel (`#onboarding`):** Global toggle, role default templates, default visible sections, enabled built-in backgrounds, enabled/mandatory steps, employee status summary table, restart onboarding, explicitly confirmed layout reset.
  - Complete HY/RU/EN translations (182 new keys, 0 duplicate keys), light/dark themes, responsive desktop/tablet/mobile.

## 2.1.6 — 2026-12-24

**CI Test Payload Sync for `v2.1.5` Release (Schema `029`)**

- Fixed `memberIds` field name in `tests/features/task-workflow.test.mjs` (`POST /api/projects` rejected `members`), which was the sole failure across all 4 Node matrix jobs in `v2.1.5` (`browser`, `hosting`, `mobile`, and `mysql-staging` already passed on `v2.1.5`).

## 2.1.5 — 2026-12-24

**Intelligent Task Workflow, Role-Based Compact Workspace, Individual Employee Progress & Grouped Attachments (Schema `029`)**

- **Additive Schema `029` (`migrations/029_intelligent_task_workflow.sql`, `src/db/mysql-schema.mjs`, `src/db/sqlite-backup.mjs`):**
  - Added nullable/defaulted `instructions`, `workflow_status`, `reviewer_id`, `started_at`, `submitted_at`, and `archived_at` columns on `tasks` with safe backfill for pre-029 tasks (historical migrations `001..028` untouched).
  - Created `task_participant_progress` (responsible employees only: `assignee` + `coassignee`, never `watcher`), `task_submissions` (immutable submission/revision history with unique `(task_id, user_id, idempotency_key)`), `task_attachment_meta` (optional title, description, tags, comment, category without duplicating physical files), and `task_workflow_events` (full lifecycle audit trail).
  - Added Diagnostics integrity verifier `diagnoseTaskWorkflowIntegrityLocal(db)` verifying valid `workflow_status`, terminal consistency, orphan detection, and ensuring observers never enter execution progress.
- **Backend Workflow API & RBAC (`src/routes/task-workflow.mjs`, `src/auth/rbac.mjs`, `src/routes/routes.mjs`, `src/core/i18n-server.mjs`):**
  - Lifecycle: `assigned`, `in_progress`, `submitted`, `under_review`, `revision_required`, `completed`, `archived`.
  - `POST /api/tasks/:id/open` transitions **only** the responsible employee's assignment to `in_progress` (with `started_at`) on intentional first open — creator, admin, reviewer, observer opens, and background `GET /api/state` / `GET /api/tasks/:id/workspace` requests never mutate status.
  - Added `GET /api/tasks/:id/workspace`, `POST /api/tasks/:id/start`, `PUT /api/tasks/:id/draft`, idempotent `POST /api/tasks/:id/submit` (supports 0+ files, preserves other employees' progress, never auto-completes the task), `POST /api/tasks/:id/review` (`start_review`, `accept`, `request_revision` with required reason, `comment`), `POST /api/tasks/:id/archive`, `PUT /api/tasks/:id/attachments/meta`, `PUT /api/tasks/:id/participants` (role exclusivity + notify newly added users only), and `GET /api/tasks/:id/submissions`.
  - Kept `GET /api/state` strictly constant query count (`small=8, big=8`) via correlated scalar subqueries in `TASK_COLS`; hid internal `*_denied` security audit rows from employee task activity timelines.
  - Extended `resolveNotificationTargetUrl` and frontend deep links to support `/#task/<id>?submission=<sid>`.
- **Compact Role-Based Workspace UI (`public/js/features/task-workspace.js`, `public/js/core/app.js`, `public/styles/app.css`, `public/js/core/i18n.js`):**
  - Fixed header (title, workflow status, priority, 24h deadline + remaining time, context primary action, fullscreen toggle, universal `×` close), sticky footer, **5 tabs** (`Overview`, `Participants`, `Files & Results`, `Comments`, `Activity History`), collapsible advanced task settings, zero nested vertical scroll containers, and unsaved-draft close guard.
  - Dedicated searchable Employee Picker dialog (search, department/role filters, avatars, single/multi select, count, Confirm/Cancel) replacing permanently expanded participant checkboxes.
  - Attachments grouped strictly by uploader **employee ID** (distinct groups even for identical names), with department/title disambiguation, optional predefined + custom tags, category/tag/uploader/text filters, and zero file duplication or extra Nextcloud polling.
  - Real-count Board progress summary strip (total responsible, not started, in progress, submitted, accepted, revision required, overdue — zero artificial percentages) and smart filter bar (`assigned_to_me`, `created_by_me`, `in_progress`, `awaiting_my_review`, `revision_required`, `overdue`, `completed`).
  - Complete HY/RU/EN translations (0 duplicate keys), light & dark themes, responsive desktop (`1440×900`), tablet (`768×1024`), and mobile (`390×844`) layouts.
- **Verification fixes caught by live Playwright E2E:** Fixed TDZ initialization of `render` in `task-workspace.js`, fixed attachment row lookup from `allItems.indexOf(it)` to deterministic composite key `source:fileId:linkId`, fixed checkbox sizing inside `.tw-picker-row` / `.tw-file-main`, stacked `.tw-dash-stat` cards for long Armenian labels, and kept `+ Պիտակ` single-line.

## 2.1.4 — 2026-12-24

**Single Close Control in File Preview & Browser Test Sync (Schema `028`)**

- Removed the duplicate toolbar `"Закрыть"` button inside `.file-preview-dialog` when `window.SmartTechDialog` provides the universal upper-right `×` close button (`public/js/features/file-preview.js`), keeping a single clear close control while preserving standalone preview usage.
- Updated `tests/browser/browser-integrations.mjs` to accept the intentional unsaved-changes confirmation when cancelling a modified duplicate task draft, and updated `tests/browser/browser-system-admin.mjs` to click the unified `#empCenterDlg > .dlg-x-close` button.

## 2.1.3 — 2026-12-24

**CI Green Fix for `v2.1.2` Release (Zero Extra `/api/state` Queries & Async Modal Baseline)**

- Kept `GET /api/state` at constant query count (removed extra `reminder_settings` query; reuses `reminderTz` from the existing `tasks` query).
- Added per-field `patchBaseline(name, value)` in `openForm` so asynchronously hydrated fields (`maxStorageMb`, `nextcloudLogin`) inside Edit Employee never trigger false unsaved-changes confirmation prompts on Cancel / `×` (caught by `tests/browser/browser-regressions.mjs` QA-14).

## 2.1.2 — 2026-12-24

**Task Management UX/UI Improvements, Universal Dialog Close (X), 24-Hour Deadlines & Completion Tracking (Schema `028`)**

- **Task Completion Button & Explicit Tracking (Schema `028`, `migrations/028_task_completion_tracking.sql`, `POST /api/tasks/:id/complete`):**
  - Added a prominent, high-contrast **`✓ Завершить задачу` / `✓ Ավարտել առաջադրանքը` / `✓ Complete task`** button at the top of the Task Details window (`#btnCompleteTaskNow`) and a quick **`✓ Завершить`** action on **"Мои задачи"**, respecting permissions and active approval workflows (`manager_review` / `director_review` return `409 APPROVAL_STAGE_ACTIVE` instead of bypassing review).
  - Added additive nullable columns `tasks.completed_at` and `tasks.completed_by` (MySQL + SQLite + encrypted backup specs), updating immediately without a full page reload, displaying exact completion date/time/employee in the green completion banner, preventing duplicate completion notifications/audit logs (idempotent endpoint), and clearing completion fields on reopen.
- **Universal Upper-Right `×` Close Button, Unsaved Changes Guard & Crash Fixes (`window.SmartTechDialog`):**
  - Auto-mounted a consistent sticky upper-right **`×`** close button (`.dlg-x-close`) across every application `<dialog>` (Task details, New task, Projects, Employees, Notifications, Recurring tasks, Info, Mention cards, Invite email, Positions, Monitoring, MCP Admin, Work Time, File Preview, Support, and Cloud pickers) while excluding the system `#maintenanceOverlay`.
  - Preserved `Escape` key closing, added drag-safe backdrop closing (checking `pointerdown` directly on `<dialog>`), and enforced unsaved-changes confirmation prompts across form modals (`openForm`, `openDiscussionForm`) covering fields, draft checklists, draft files, and unsent comments.
  - Fixed two confirmed runtime bugs discovered during the modal audit: `openRecurringTasksModal()` calling undefined `openModal(...)` and employee delete confirmation calling undefined `openSafeDialog(...)` instead of `window.SmartTechIntegrations.openSafeDialog(...)`.
- **24-Hour Deadline Date + Time Picker & Calendar View (`dueDateTimeStr`, `Asia/Yerevan`):**
  - Paired date selection with a guaranteed 24-hour time input (`HH:mm`, auto-formatting `1430` → `14:30`) plus a visual all-hours `00..23` / `00..55` popover picker with quick presets (`09:00`, `12:00`, `14:00`, `16:00`, `18:00`, `20:00`, `23:59`), Clear Time & Clear Deadline actions, and timezone hint (`Asia/Yerevan` / configured reminder timezone).
  - Relaxed legacy SQLite `due_date GLOB` CHECK in additive migration `028` while preserving all existing `YYYY-MM-DD` deadlines (MySQL `VARCHAR(20)` already accommodates `YYYY-MM-DDTHH:mm`).
  - Updated `evaluateDeadlineWindow`, `task-reminders.mjs`, `i18n-server.mjs`, `mcp-server.mjs`, and all frontend views (Board cards, Task Details, My Tasks, Dashboard, Projects, Archive) to compute and display exact date + 24-hour time and human-readable hours/minutes overdue (`2 ч 15 мин` / `2 ժ 15 ր` / `2h 15m`).
  - Added a lightweight **`Доска` / `Календарь` (`Board` / `Calendar`)** month-grid toggle inside `#board` (zero extra API or Nextcloud calls).
- **Task Form Layout & i18n Polish:**
  - Reorganized `editTask` field order (full-width `Срок (дата и время)`, balanced side-by-side `Соисполнители` / `Наблюдатели`), added tooltips on action buttons, and added complete HY/RU/EN translations with zero duplicate keys.
- **All historical `001..027` migration checksums preserved; zero additional Nextcloud requests.**

## 2.1.1 — 2026-12-22

**MCP Task Checklists (Full CRUD + Toggle) & Recurring Tasks Engine (Schema `027`)**

- **MCP Task Checklists (`src/mcp/mcp-server.mjs` — 4 new tools + `get_task`/`create_task` parity):**
  - Added `list_task_checklist` (`pm.read`), `add_task_checklist_item` (`pm.write`, supports single `title` or batch `titles[]`), `update_task_checklist_item` (`pm.write`, rename `title`, toggle `done: true/false` with `checkedBy`/`checkedAt`, reorder `position`), and `delete_task_checklist_item` (`pm.write`).
  - Extended `get_task` to include full `checklist[]` items alongside `checklistTotal`/`checklistDone`, and extended `create_task` / `create_request` to accept an optional initial `checklist: string[]` array.
  - Enforces full SmartTech PM RBAC parity, 100-item per-task cap, approval-stage lock (`director_review`/`approved`), idempotency, and audit logging.
- **Recurring Tasks Engine — Full Stack + MCP (Schema `027`, `migrations/027_recurring_tasks.sql`, `src/routes/recurring-tasks.mjs`, `src/core/app.mjs`, `src/mcp/mcp-server.mjs`, `public/js/core/app.js`):**
  - Additive tables `recurring_tasks` and `recurring_task_runs` (`UNIQUE(recurring_task_id, occurrence_date)`) with full MySQL schema and encrypted SQLite backup/restore parity (`src/db/mysql-schema.mjs`, `src/db/sqlite-backup.mjs`).
  - Supports `daily`, `weekly` (`dayOfWeek`), `monthly` (`dayOfMonth` safely clamped on short months & leap years), and `yearly` (`monthOfYear` + `dayOfMonth`) schedules, custom `intervalValue`, `dueOffsetDays`, `startDate`/`endDate`, `Asia/Yerevan` timezone, and template `checklist[]` automatically copied onto every spawned occurrence.
  - Automatic multi-worker-safe server sweep (`runRecurringTasksSweep`, zero Nextcloud requests, pauses during maintenance windows) + REST API (`GET/POST /api/recurring-tasks`, `PUT/DELETE /api/recurring-tasks/:id`, `POST /api/recurring-tasks/:id/run-now`).
  - Added 5 MCP tools (`list_recurring_tasks`, `create_recurring_task`, `update_recurring_task`, `delete_recurring_task`, `run_recurring_task_now` — **48 MCP tools total**).
  - Added **«Повторяющиеся задачи» / «Կրկնվող առաջադրանքներ» / «Recurring tasks»** management modal on the Tasks Board header (`#board`) in HY/RU/EN.
- **All historical `001..026` migration checksums preserved.**

## 2.1.0 — 2026-12-20

**Modular Project Architecture (`src/`, `public/`, `tests/`, `docs/`) & Backwards-Compatible Release Bundler**

- **First `0..9` Minor Rollover (`2.0.9 → 2.1.0`):** Follows SmartTech PM's three-digit versioning policy (`2.0.9 → 2.1.0`).
- **Modular Backend `src/` (50 modules → 9 domain folders, 0 loose root files):**
  - `src/core/`, `src/auth/`, `src/db/`, `src/routes/`, `src/storage/`, `src/mail/`, `src/integrations/`, `src/mcp/`, `src/diagnostics/`.
- **Modular Frontend `public/` (30 assets → clean domain folders + 3 standard PWA root entrypoints):**
  - Root: `index.html`, `sw.js`, `manifest.webmanifest`.
  - Subfolders: `public/styles/`, `public/js/{core,admin,features,vendor}/`, `public/assets/{icons,avatars,screenshots}/`.
  - `src/core/http.mjs` resolves all root web URLs (`/app.js`, `/app.css`, `/logo.svg`, etc.) seamlessly from both organized `public/` and flat `dist/public/`, preserving full security traversal guards and PWA Service Worker compatibility.
- **Modular Test Suite `tests/` (66 files → 8 folders, 0 loose root files):**
  - `tests/features/`, `tests/security/`, `tests/database/`, `tests/deployment/`, `tests/integrations/`, `tests/browser/`, `tests/ci/`, `tests/helpers/` with synchronized `package.json` and `.github/workflows/ci.yml`.
- **Organized Documentation `docs/`:**
  - Moved historical audit/release reports to `docs/audit/reports/`, separated worker logs into `docs/audit/worklogs/{antigravity,codex,copilot}/`, moved PDF.js third-party notices to `docs/vendor/`, removed 5 unused duplicate SVGs in `docs/assets/ai/`, and cleaned stale local `tmp/` logs.
- **100% Backwards-Compatible Live Auto-Updates (`lib/release.mjs`, `scripts/build.mjs`):**
  - `pack()` collects nested `src/<domain>/*.mjs` and `public/**/*` recursively and emits canonical flat `src/*.mjs` and `public/*` paths in `smarttech-pm.json` (rewriting imports cleanly), ensuring direct automatic upgrades from `v1.7.9`, `v1.10.2`, and `v2.0.9` on `bebest.am` continue working without interruption.
- **No database schema changes (remains Schema `026`, all historical `001..026` checksums preserved).**

## 2.0.9 — 2026-12-20

**Opt-In Task Reminder Emails (Separate From In-App Notifications) & Per-Employee Admin Override (Schema `026`)**

- **Task Reminder Emails Strictly Opt-In (`OFF` by default — `migrations/026_admin_task_reminder_email_control.sql`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`, `src/task-reminders.mjs`, `src/routes.mjs`, `public/app.js`, `public/i18n.js` — Schema `026`):**
  - Previously, `notification_preferences.notify_email` defaulted to `1` (`true`), causing every employee to automatically receive task deadline reminder emails (`48h`, `24h`, `due_today`, daily `overdue`) even without asking for them.
  - Changed `notify_email` to **strictly opt-in (`DEFAULT 0` / `false`)** and performed a one-time Schema `026` upgrade reset so existing accounts do not continue receiving unwanted reminder emails unless they explicitly enable them.
  - Kept in-app and push notifications (`enabled`, `notifyAssigned`, `notifyUpdated`) completely independent: employees keep receiving in-app/PWA/mobile task notifications even while email reminders remain OFF, and toggling in-app/push notifications never turns email reminders on.
  - Updated **Settings → Notifications** (`#settings/notifications`) with a clear **«Email-напоминания о задачах»** / **«Առաջադրանքների Email հիշեցումներ»** / **«Task reminder emails»** toggle (OFF by default) so each employee chooses individually whether they want deadline reminders by email.
- **Per-Employee Admin Email Override (`task_reminder_email_allowed`, `GET/PUT /api/admin/reminders/email-preferences`):**
  - Preserved and extended administrator per-employee email reminder permission controls in Settings → Notifications (showing each employee's own opt-in state alongside admin allow/deny control without ever turning a user's `notify_email` on).
- **SQLite compatibility fix:** `ensureSystemSettingsRow` now uses `INSERT OR IGNORE` on SQLite and `INSERT IGNORE` on MySQL, removing spurious `near "IGNORE": syntax error` log lines in SQLite unit tests.
- **All historical `001..025` migration checksums preserved.**

## 2.0.8 — 2026-12-19

**Super Admin Platform Work-Time Tracking (Schema `025`) & AI System Mode (`system.read`)**

- **Super Admin-Only Platform Working Hours Tracking (`migrations/025_employee_work_time_tracking.sql`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`, `src/presence.mjs`, `public/work-time-admin.js` — Schema `025`):**
  - Automatically accrues elapsed time each employee spends on SmartTech PM (`active_seconds`, `idle_seconds`, `total_seconds`, `sessions_count`, `first_seen_at`, `last_seen_at`) directly from existing presence login/heartbeat/activity/logout events — **zero extra HTTP polling, zero multi-tab double-counting, zero overnight sleep inflation, zero Nextcloud requests**.
  - Strictly restricted to **`super_admin` ONLY**: `GET /api/admin/work-time` and `GET /api/admin/work-time/:userId` return `403` for `admin`, `hr`, `manager`, and `employee`, and the **`#worktime`** Admin Panel page is hidden from all non-`super_admin` accounts.
  - Added dedicated **«Рабочее время на платформе»** (`#worktime`) section with Today / 7d / 30d / This Month / Custom range filters, Department/Role/Search filters, KPI summary cards, per-employee day-by-day + session history modal, and CSV export in HY/RU/EN.
- **AI System Mode Permission (`system.read` scope — `src/mcp-oauth.mjs`, `src/mcp-server.mjs`, `public/mcp-admin.js`, `public/integrations.js`, `public/i18n.js` — 39 tools total):**
  - Added new **`system.read`** scope (`OFF` by default; explicitly granted by Super Admin) providing 7 sanitized System Mode tools:
    - `get_system_status_and_updates` (active version, schema, maintenance/update state, update diagnostic baselines)
    - `list_system_problems_and_bugs` (`employee_incidents` + `support_requests` with errors, severity, notes & resolutions)
    - `update_system_problem` (requires BOTH `system.read` + `pm.write` + `admin`/`super_admin`)
    - `get_system_diagnostics` (Stage A local health, employee integrity, integration diagnostics, Nextcloud governor state, diagnostic history — zero external requests, zero secrets)
    - `list_system_users_and_activity` (roles, departments, 2FA, integration statuses, open incidents, presence; includes today platform work-time **ONLY for `super_admin`**)
    - `get_employee_work_time_report` (**strictly `super_admin` ONLY**)
    - `list_system_audit_logs` (sanitized system & security audit logs with automatic secret redaction)
- **All historical `001..024` migration checksums preserved.**

## 2.0.7 — 2026-12-19

**Complete MCP Write Toolset (Move Tasks, Approvals, File Uploads, Time Logs, Notifications & Employees)**

- **Full SmartTech PM Write Parity in MCP (`src/mcp-server.mjs`, `src/mcp-oauth.mjs`, `public/mcp-admin.js`, `public/i18n.js` — 32 tools total):**
  - **Move tasks/requests between projects:** added `projectId` to `update_task` and `update_request` with target project existence & access checks (`isAdminOrAbove || canAccessProject`) and `updated_at` updates on both projects.
  - **Reviewer / Approver & Approval Workflow:** added `managerId`, `directorId`, `workflowType`, `coassignees`, `watchers`, and `approvalNote` to `create_task` / `update_task` / `update_request`, plus new **`update_task_approval`** (`submit_manager`, `manager_approve`, `director_approve`, `reject`, `reopen`) with full checklist enforcement, notifications, and audit logging.
  - **Encrypted File Upload:** added **`upload_file`** (up to 5 MiB via `contentBase64` or `contentText`; `/mcp` JSON body limit raised to 8 MiB) routing through `handleStreamingUpload` for full AES-256-GCM encryption, magic-byte validation, quotas, deduplication, and audit logging.
  - **Time Tracking (Work Logs):** added **`create_time_entry`**, **`update_time_entry`**, and **`delete_time_entry`** with `worklogs` permission & project ownership parity.
  - **Notifications:** added **`mark_notifications_read`** (`notificationIds` or `all: true`) scoped strictly to the connected user.
  - **Employee Management:** added **`update_user`** (`title`, `access`, `active`, `departmentId`/`department`, `positionId`, `managerId`, `directorId`, `preferredLanguage`, `permissions`) enforcing role hierarchy, last-active-super-admin guard, and immediate session/MCP revocation on deactivation (never touching passwords or 2FA).
- **No schema changes (stays Schema `024`).**

## 2.0.6 — 2026-12-19

**Full MCP Create/Edit/Delete + Talk Write, Per-Department AI Access Control (Schema `024`) & Conditional User AI Visibility**

- **Full MCP CRUD & Nextcloud Talk Write (`src/mcp-server.mjs`, `src/mcp-oauth.mjs` — 25 tools total):**
  - Added `create_project`, `delete_project`, `delete_task`, `delete_request`, and `delete_task_comment` under `pm.write` with exact SmartTech PM RBAC parity (`projects_manage`, `canDeleteProject`, `canDeleteTask`, author/admin comment delete), optimistic concurrency (`expectedUpdatedAt`), idempotency keys, and audit logging.
  - Added new **`chat.write`** OAuth/MCP scope (`MCP_SCOPES = ['pm.read', 'pm.write', 'chat.read', 'chat.write']`) and two Nextcloud Talk write tools: `send_chat_message` and `create_chat_room`, strictly executing through the connected employee's own Nextcloud credentials.
  - Updated `/oauth/authorize` consent descriptions and kept `pm.read` as the only default checked scope.
- **Per-Department AI / MCP Access Control (`migrations/024_mcp_department_permissions.sql`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`, `src/mcp-oauth.mjs`, `src/mcp-server.mjs`, `public/mcp-admin.js`, `public/i18n.js` — Schema `024`):**
  - Added additive table `mcp_department_permissions` (all historical `001..023` migration checksums preserved) and encrypted SQLite backup/restore support.
  - Enforced server-side precedence: Global enabled → Active account → Individual override (`deny` > `allow` > `inherit`) → **Department policy (`deny` > `allow` > `inherit`)** → Role policy (`allowedRoles`), with scope intersection and mandatory 2FA.
  - Denying a department immediately revokes active MCP tokens/connections for affected employees in that department (`department_permission_revoked`).
  - Added `PUT /api/admin/mcp/departments/:id/permission` (`super_admin` only), **«Доступ по отделам»** card & modal in **Admin Panel → Claude AI / MCP → Доступ и права**, department column/filter in **Employee Connections**, and HY/RU/EN localization.
- **Conditional AI Integration Visibility for Users (`public/integrations.js`):**
  - **Settings → Integrations** now displays **Claude AI & Gemini / MCP** only when `effectiveAllowed === true` (granted by role, department, or individual override), user is `super_admin`/`admin`, or user already has an active MCP connection. Opening AI access for a role, department, or employee automatically reveals the integration card for them.
- **Action Required After Upgrading to `v2.0.6`:**
  - Reconnect Claude / Gemini to grant the new **`pm.write`** (create/edit/delete) and/or **`chat.write`** (send Talk messages / create rooms) scopes if desired.

## 2.0.5 — 2026-12-19

**MCP OAuth Smart Session Auto-Detection & Inline 2FA QR Enrollment**

- **Active 2FA Session Auto-Detection (`src/mcp-oauth.mjs`, `src/mcp-server.mjs`):**
  - `/oauth/authorize` now automatically detects an active, non-restricted, 2FA-verified SmartTech PM browser session (`sid` cookie) and skips re-entering email, password, and a 6-digit TOTP code. Users see a green verified-session summary card, selectable scopes (`pm.read` pre-checked, `pm.write` / `chat.read` available within policy), a 1-click **"Разрешить доступ"** button, and a **"Войти под другим аккаунтом"** link (`?switch_account=1`).
  - Eliminates double-TOTP replay rejections caused by reusing the same 30-second code used moments earlier to sign into SmartTech PM.
  - Blocked roles or individually denied accounts immediately see the exact denial reason (e.g. `Для вашей роли подключение MCP отключено администратором`) without a misleading QR box or approve button.
- **Inline SVG QR Setup Only When 2FA Is Missing (`src/mcp-oauth.mjs`, `public/qr.js`):**
  - Removed the unconditional blue `"Настроить 2FA / получить новый QR-код"` banner from the `/oauth/authorize` consent page. It is now never shown when 2FA is already enabled.
  - When a permitted account does not yet have 2FA enabled (`mfa_enabled = 0`), `/oauth/authorize` stages `mfa_pending_secret_enc` (10-min TTL, keeping `mfa_enabled = 0` until confirmed) and renders a zero-dependency inline `<svg class="mfa-qr">` via `public/qr.js` alongside the manual Base32 secret and 6-digit confirmation input (plus the `Settings → Security` fallback link).
  - Confirming the code (`auth_mode=inline_mfa_confirm`, protected by a signed HMAC `mfa_enroll_token` bound to `userId`, `clientId`, and `codeChallenge` + CSRF cookie) atomically activates 2FA and issues the OAuth 2.1 authorization code in one step.
- **Clearer Unauthenticated Error Messaging (`src/mcp-oauth.mjs`):**
  - Made `totp_code` optional in the HTML credentials form with a concise hint (enter current code if 2FA is active, or leave blank to display inline QR if 2FA is not yet set up).
  - Clearly distinguishes missing TOTP code, replayed same-30s-window TOTP code, and invalid TOTP code for accounts where 2FA is already enabled — never showing a QR box in those states.
- **No schema changes (stays Schema `023`), zero external QR requests, zero Nextcloud requests.**

## 2.0.4 — 2026-12-19

**MCP OAuth Scope Selection (`pm.write` / `chat.read`) & Write RBAC Fix**

- **OAuth Consent Scope Selection Fix (`src/mcp-oauth.mjs`):**
  - Fixed a bug where omitting `?scope=` or sending only `scope=claudeai` / `scope=pm.read` collapsed `requestedScopes` down to `['pm.read']`, hiding the `pm.write` and `chat.read` checkboxes on the OAuth consent page and blocking users from granting write/chat scopes even when globally and individually permitted.
  - All globally permitted scopes (`settings.allowedScopes`, ordered `pm.read`, `pm.write`, `chat.read`) are now shown on the OAuth consent page while keeping `pm.read` as the safe default checked option, adding clear guidance explaining to check `pm.write` for task creation/editing and `chat.read` for Nextcloud Talk.
  - Preserved user-checked scopes across password/2FA retry renders, kept mandatory 2FA, global kill switch, `evaluateEmployeeMcpAccess` fail-closed policy checks, and strict intersection of final approved scopes with `accessEval.effectiveScopes`.
  - Refresh token rotation now monotonically intersects persisted scopes with `refreshAccess.effectiveScopes` so revoked global/individual scopes are dropped immediately on refresh.
- **MCP Write Tool RBAC Fixes (`src/mcp-server.mjs`):**
  - Fixed `update_project` calling `canEditProject(workDb, user, projectId)` with the wrong argument signature (previously returning `403 FORBIDDEN` for every user including `admin` and `super_admin`).
  - Fixed `create_task` / `create_request` calling `canEditProject(workDb, user, projectId)` and non-existent permission key `'tasks_create'` instead of `'tasks_manage'`.
  - Added `normalizeTaskForRbac()` so `canViewTask` / `canEditTask` in `get_task`, `update_task`, `update_request`, and `add_task_comment` receive `camelCase` fields (`projectId`, `assigneeId`, `createdBy`, `managerId`, `directorId`) plus `coassignees` / `watchers` from `task_members`.
- **Action Required After Upgrading to `v2.0.4`:**
  - Disconnect and reconnect SmartTech PM in Claude (Settings → Connectors). On the OAuth consent screen, explicitly check **`pm.write`** (and **`chat.read`** if needed) before confirming with your password and 6-digit 2FA code.

## 2.0.3 — 2026-12-19

**Google Gemini & Claude AI MCP Support + Interactive Step-by-Step Setup Guides**

- **Google Gemini MCP Client Compatibility (`src/http.mjs`, `src/mcp-oauth.mjs`):**
  - Added official Google/Gemini origins (`https://gemini.google.com`, `https://aistudio.google.com`, `https://idx.google.com`, `https://codeassist.google.com`) to the cookie-free `/mcp` & `/.well-known/*` CORS allowlist while preserving strict origin blocking for untrusted domains.
  - Added `detectMcpClientFamily()` and `clientFamily` (`claude` / `gemini` / `other`) on MCP connection records so **Gemini CLI**, **Antigravity**, and **Gemini Code Assist** connections display crisp `Gemini` badges alongside `Claude` connections.
- **In-App Step-by-Step Connection Guides (`public/integrations.js`, `public/mcp-admin.js`, `public/info.js`, `public/app.css`, `public/i18n.js`, `docs/integrations/GEMINI-SETUP.md`):**
  - Added interactive 4-tab step-by-step connection guides (**Gemini CLI**, **Antigravity / Code Assist**, **Claude Web / Desktop**, **Gemini Web**) in **Settings → Integrations → Claude AI & Gemini / MCP**, **Admin Panel → Claude AI / MCP → Overview**, and **Help Center → Claude AI & Google Gemini (MCP)** in Armenian, Russian, and English.
  - Upgraded the Personal MCP Token creator with quick client presets (`Gemini CLI`, `Antigravity`, `Gemini Code Assist`, `Claude Code`) and 1-click **Copy ready Gemini CLI JSON** / **Copy ready Antigravity JSON** buttons pre-filled with the live MCP endpoint and one-time Bearer token (never persisted or exposed again).
  - Updated `README.md` to reflect `v2.0.3`, Schema `023`, and all recent system capabilities.

## 2.0.2 — 2026-12-19

- Publish the MCP connection-page fixes from ea14930 and 9c3d9fb so Update Center can install them from a new release.
- Use the existing profile authenticator for Claude authorization; explain fresh-code and disabled-factor behavior.
- Add a same-origin button to authenticated QR enrollment in a new tab, preserving the OAuth consent page.
- Correct Settings → Security enrollment instructions and verify the full missing-MFA → QR setup → confirmation → successful OAuth flow.
- No schema or dependency changes; existing permissions, 2FA, CSRF and PKCE protections remain enforced.

## 2.0.1 — 2026-12-19

**Claude AI / MCP Administration Center & Fail-Closed Permissions**

- **Dedicated Claude AI / MCP Admin Panel Page (`public/mcp-admin.js`, `public/index.html`, `public/app.js`, `public/app.css`, `public/i18n.js`, `public/sw.js`, `src/http.mjs`, `lib/release.mjs`):**
  - Added dedicated **Claude AI / MCP** (`#mcp`) section in the Admin Panel sidebar right between **Security** and **System Setup** (and in mobile navigation + Admin Panel overview), with full HY/RU/EN localization, dark/light themes, and desktop/tablet/mobile/PWA responsiveness.
  - Implemented 5 fully functional backend-connected tabs:
    - **Overview** (`#mcp/overview`): live MCP server status, global enable/disable status, Connector URL with Copy button, OAuth 2.1 configuration status, connected employees, active/expired/revoked connections, real authorization failures, and total MCP request statistics (zero fabricated metrics).
    - **Access & Permissions** (`#mcp/access`): Super Admin global toggle, allowed employee roles (`super_admin`, `admin`, `hr`, `manager`, `employee`), allowed scopes (`pm.read` default read-only, `pm.write`, `chat.read`), personal tokens toggle, per-user rate limit (`10..1200` req/min), and individual overrides summary (read-only view for regular `admin`, server-enforced 403 on unauthorized writes).
    - **Employee Connections** (`#mcp/employees`): searchable and filterable employee table (avatar, email, role, policy & effective access status, connection status, 2FA status, granted scopes, last connection/activity), individual policy modal (`inherit` / `allow` / `deny` + per-employee scope subset), and confirmation-gated per-connection and revoke-all controls.
    - **Diagnostics** (`#mcp/diagnostics`): 8 local diagnostic checks (globally disabled, role policy, individual denials, missing 2FA, OAuth configuration, expired/revoked connections, rate limits, DB schema) plus an interactive Employee Access Troubleshooter with 1-click read-only individual allow resolution and **zero outbound Nextcloud requests**.
    - **Activity & Audit Logs** (`#mcp/logs`): filterable MCP audit log viewer (`dateFrom`, `dateTo`, `userId`, `eventType`, `status`, keyword search) with real counters and automatic redaction of all credentials, secrets, and tokens.
- **Authorization Fix & Fail-Closed Per-Employee Policy (`migrations/023_mcp_employee_permissions.sql`, `src/mcp-oauth.mjs`, `src/mcp-server.mjs`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`, `src/diagnostics.mjs`, Schema `023`):**
  - Builds cleanly on Codex's MCP admin backend foundation (`mcp_employee_permissions`, Schema `023`), adding `hr` to `MCP_ALLOWED_ROLES` and extending `mcp_employee_permissions` with `policy_mode` (`inherit` / `allow` / `deny`) and `allowed_scopes_json` (per-employee scope cap).
  - Resolved `Для вашей роли подключение MCP отключено администратором`: Super Admin can now authorize a specific employee individually (defaulting to read-only `pm.read`) directly through the UI without Terminal commands, manual DB edits, role escalation, opening MCP to other employees, or disabling mandatory 2FA.
  - Integrated local MCP diagnostics into `src/diagnostics.mjs` (`diagnoseIntegrationsLocal().components.claudeMcp`) and added `GET /api/admin/mcp/audit`.
  - Fixed `audit_logs` timestamp column (`ts`) queries in MCP diagnostics and audit endpoints, and wired `user_avatars` join for employee avatars in `/api/admin/mcp/overview`.

## 2.0.0 — 2026-12-19

**SmartTech PM Security, Stability & Automation Major Release**

- **Three-Digit Release Versioning Policy (`lib/versioning.mjs`, `lib/operations.mjs`, `lib/release.mjs`, `scripts/package.mjs`, `version.json`, `package.json`, `package-lock.json`, `public/manifest.webmanifest`):**
  - Published major release **v2.0.0** introducing the three-digit `0..9` minor and patch progression policy (`v2.0.0 → v2.0.1 → ... → v2.0.9 → v2.1.0 → ... → v2.9.9 → v3.0.0`).
  - Preserved full compatibility with all historical versions (`v0.x` and `v1.x`, including `v1.8.5` and `v1.10.0..v1.10.9`) for version comparisons, upgrades, backups, and diagnostics while rejecting non-compliant `v2.0.0+` bundles during packaging and release inspection.
- **Global Real-Time Update Notifications & Synchronized 15-State Lifecycle (`lib/maintenance.mjs`, `lib/operations.mjs`, `lib/deployment.mjs`, `src/http.mjs`, `src/routes.mjs`, `src/presence.mjs`, `public/maintenance.js`, `public/app.js`, `public/system-admin.js`, `public/app.css`, `public/i18n.js`):**
  - Implemented all 15 synchronized server-authoritative update lifecycle states (`new_version_available`, `preparing_update`, `update_scheduled`, `countdown_active`, `saving_work`, `maintenance_mode`, `creating_backup`, `installing_update`, `migrating_database`, `restarting_application`, `post_update_diagnostics`, `update_completed`, `update_failed`, `rollback_in_progress`, `previous_version_restored`).
  - Added global update announcement banner (`#globalUpdateNotice`) visible across all roles, pages, desktop/mobile browsers, and installed PWAs without manual reload, featuring an authoritative live `30 → 0s` countdown computed locally from server timestamps (`0` per-second server requests), adaptive cross-tab deduplicated polling (`BroadcastChannel` + `localStorage`), and heartbeat piggybacking (`POST /api/v1/presence/heartbeat`).
  - Protected employee work during countdown & cutover: automatic local draft preservation (`window.SmartTechDrafts.saveAll()`), safe postponement when active HTTP/DB requests (`web_requests`) are still running at T=0, automatic pause of background Nextcloud requests (`503 UPDATE_COUNTDOWN_PAUSED`, **0 outbound Nextcloud requests**) and scheduled Diagnostics, and controlled randomized reload jitter (`1.5s..6.0s`) after verified completion to prevent mass reload stampedes while preserving sessions and route hashes.
  - Strictly sanitized public `/api/v1/maintenance` payloads (zero internal paths, stack traces, DB errors, or credentials) while surfacing sanitized failure diagnostics, connected employee counts (`online`, `away`, active sessions), diagnostic verdicts, and recovery status to Super Admin.
- **Super Admin Update Center Rollout Controls (`#system`, `src/routes.mjs`, `public/system-admin.js`):**
  - Added `GET /api/v1/system/announcement` and Super Admin actions (`notify`, `schedule`, `start-countdown`, `postpone`, `cancel`), plus configurable `countdownSeconds` (`10..300`, default `30s`) and `autoAnnounce` (`true`) settings.
- **Comprehensive Security, Resilience, Diagnostics, Nextcloud Control & Presence Consolidation:**
  - Consolidates all v1.10.x security, credential protection, automated pre/post-update Diagnostics & self-healing, centralized Nextcloud overload control, and real-time 4-state employee presence monitoring into the verified v2.0.0 baseline, adding `X-Permitted-Cross-Domain-Policies: none` header hardening.
  - Documented in `docs/operations/UPDATE-NOTIFICATIONS-AND-VERSIONING.md` and verified in `tests/v2-versioning-and-update-notifications.test.mjs` and `tests/browser-system-admin.mjs`.

## 1.10.9 — 2026-12-18

- **Real-Time Employee Presence Monitoring (`src/presence.mjs`, `src/auth.mjs`, `src/monitoring-and-incidents.mjs`, `src/diagnostics.mjs`, `src/routes.mjs`, `src/app.mjs`, `migrations/022_employee_presence_monitoring.sql`, Schema `022`):**
  - Extended existing session tracking and Employee Directory with 4 authoritative server-side presence states (`online`, `away`, `offline`, `never_logged_in`), completely independent of Nextcloud, Google Drive, or Claude MCP (**zero outbound integration requests**).
  - Added 3 indexed additive tables (`presence_settings`, `employee_presence`, `employee_presence_sessions`) preserving all `001..021` migration checksums and 71-table encrypted SQLite backup/restore compatibility.
  - Tracked full activity metadata per employee: current presence status, last login, last activity, last online time, current session duration, active sessions count, sanitized device/client breakdown (restricted to `super_admin`/`admin` or self), and connection interruption time (logout or heartbeat expiration).
  - Implemented lightweight, overload-safe heartbeats (`POST /api/presence/heartbeat`): cross-tab deduplication via `BroadcastChannel` + `localStorage` leader throttling, hidden-tab slowdown, zero-keystroke passive input timestamping, `20s` per-session DB write throttling on reused authenticated requests, per-session rate limiting (`429 PRESENCE_RATE_LIMITED`), server-side timestamp clamping, Passenger-shared state, restart survival, and automatic expired-session cleanup.
  - Added Super Admin Presence Controls (`GET/PUT /api/admin/presence/settings`): global enable/disable, heartbeat interval (`60s`), away timeout (`300s`), offline timeout (`180s`), dashboard refresh interval (`30s`), session history retention (`30d`), and presence visibility permissions (`all_authenticated` / `admins_and_managers` / `admins_only`).
- **Employee Management & Super Admin Diagnostics UI (`public/app.js`, `public/employee-monitoring.js`, `public/system-admin.js`, `public/app.css`, `public/i18n.js`, `docs/operations/PRESENCE-MONITORING.md`):**
  - Added clickable real-time Presence Summary Bar (`Total`, `Online`, `Away`, `Offline`, `Never logged in`), `#empDirPresence` filter, 4-state card badges, full Employee Center activity breakdown with explicit presence-vs-working-time distinction, and quiet auto-refresh without full page reload.
  - Added **Employee Presence** real-time sub-tab and live System Health presence KPI card inside **System Administration → Diagnostics** (`#system/diagnostics`) with HY/RU/EN localization.
- **Regression & Browser Verification (`tests/presence-monitoring.test.mjs`, `tests/browser-system-admin.mjs`):**
  - Verified online/away/offline/never-logged-in transitions, multi-device sessions, logout invalidation, simulated Passenger restart persistence, zero outbound Nextcloud requests under circuit-open/suspended state, visibility RBAC, heartbeat rate limiting, auth write throttling, expired session cleanup, Diagnostics integration, and real Chromium UI across HY/RU/EN.

## 1.10.8 — 2026-12-18

- **Confirmed Credential Lifecycle & Security Root-Cause Fixes (`src/mcp-oauth.mjs`, `src/sqlite-backup.mjs`, `src/integrations-google.mjs`, `src/integrations-routes.mjs`, `src/integrations-store.mjs`, `src/routes.mjs`, `app.js`, `lib/deployment.mjs`, `public/app.js`):**
  - **CRITICAL (`src/mcp-oauth.mjs`):** Fixed `/oauth/authorize` POST password verification checking truthiness of `{ valid, needsRehash }` object instead of `passCheck?.valid`; wrapped TOTP secret decryption in safe error handling.
  - **HIGH (`src/sqlite-backup.mjs`):** Added `'revoked'` (written by soft-delete in `src/user-deletion.mjs`) to SQLite backup `CHECK` constraints on `user_integrations.status` and `integration_connection_history.status` so soft-deleted employees no longer break encrypted backups or pre-update snapshots.
  - **HIGH (`src/integrations-google.mjs`, `src/integrations-routes.mjs`):** Fixed `ensureFreshGoogleConnection()` overwriting `decryptError` rows to `needs_reauth`, and fixed Nextcloud admin `/verify`, user `/test`, Talk `/rooms`, and admin `/self-test` misreporting local decryption failures as missing/disconnected credentials (`INTEGRATION_NOT_CONFIGURED` / `INTEGRATION_NOT_CONNECTED`) instead of `INTEGRATION_DECRYPT_ERROR`.
  - **MEDIUM (`src/integrations-store.mjs`, `src/integrations-routes.mjs`, `public/app.js`, `app.js`, `lib/deployment.mjs`, `src/routes.mjs`):** Guarded `upsertIntegration` from clearing existing non-empty `access_secret_enc` with `NULL`; preserved existing custom Nextcloud `login_name` when omitted; added explicit user-edit tracking in `editUser()` so browser password-manager autofill cannot silently overwrite Nextcloud credentials; added `VAPID_`/`EXPO_` to Passenger `envKeyPattern` in `app.js` and aligned stale-env cleanup in `lib/deployment.mjs` `loadSharedEnv()`; revoked active MCP connections on self password change (`PUT /api/me/password`).
- **Automated System Diagnostics, Pre/Post-Update Baselines, Self-Healing & Overload Protection (`src/diagnostics.mjs`, `src/diagnostics-routes.mjs`, `scripts/diagnostics.mjs`, `lib/deployment.mjs`, `migrations/021_system_diagnostics_and_recovery.sql`, Schema `021`):**
  - Added 4 additive tables (`diagnostic_settings`, `diagnostic_runs`, `update_diagnostic_baselines`, `diagnostic_recovery_actions`) preserving all `001..020` migration checksums and 68-table encrypted SQLite backup/restore compatibility.
  - Integrated automated **Pre-Update Diagnostics** (11 checks: DB, disk, `.env`, key continuity fingerprints, employee & integration counts, local AES-256-GCM decryptability, HMAC-SHA256 integrity fingerprints, migration checksums, verified backup attachment) and **Post-Update Diagnostics** (14 checks detecting missing accounts, key changes, lost/broken credentials, and unauthorized password changes while excusing authorized concurrent password changes recorded in `audit_logs`) directly into `lib/deployment.mjs`.
  - Enforced safe rollback policy: critical local integrity regressions automatically halt background automation, preserve forensic evidence, and trigger safe application rollback without wiping legitimate DB data; external service unavailability alone never triggers an unnecessary rollback.
  - Implemented 6-tier server overload protection (deferring background integration/diagnostics under CPU/memory/DB/latency/disk/queue pressure while keeping auth, interactive employee actions, DB, and backups prioritized), Stage A (0 external requests) vs Stage B (budgeted, `429`-aborting external verification), and auditable bounded idempotent self-healing recovery (`runSafeRecovery`).
- **Super Admin Diagnostics Center (`#system/diagnostics`, `public/system-admin.js`, `public/app.js`, `public/app.css`, `public/i18n.js`, `docs/operations/DIAGNOSTICS-AND-RECOVERY.md`):**
  - Added dedicated **System Administration → Diagnostics** tab with 5 sub-tabs (**System Health**, **Employee Account Diagnostics**, **Integration Diagnostics**, **Update Diagnostics**, **Diagnostic History**), full Armenian/Russian/English translations, operational run/pause/emergency/recovery actions, automation & threshold controls, and sanitized downloadable JSON reports.
- **Mandatory 15-Employee Regression & Browser Verification (`tests/diagnostics-and-recovery.test.mjs`, `tests/browser-system-admin.mjs`):**
  - Verified all credential fixes, Stage A 0-request 15-employee checks, pre/post-update baseline & rollback signaling, concurrent authorized password changes, low-disk/tamper blocking, bounded self-healing, Stage B `429` abort & budget caps, Super Admin RBAC, and real Chromium UI across RU/EN/HY.

## 1.10.7 — 2026-12-18

- **Centralized Nextcloud Overload Prevention & Distributed Request Governor (`src/nextcloud-control.mjs`, `src/integrations-nextcloud.mjs`, `src/integrations-routes.mjs`, `src/monitoring-and-incidents.mjs`, `src/mcp-server.mjs`, `migrations/020_nextcloud_control_and_telemetry.sql`, Schema `020`):**
  - Routed 100% of outbound Nextcloud HTTP/OCS/WebDAV requests (Files, Talk, auth, capabilities, monitoring, admin self-test, MCP, Login Flow v2) through a single centralized governor (`governedNextcloudRequest`) backed by MySQL/MariaDB schema `020` (`nextcloud_control_settings`, `nextcloud_runtime_state`, `nextcloud_rate_buckets`, `nextcloud_request_metrics`).
  - Enforced distributed per-installation global RPM limits (`default: 120/min`), per-employee RPM limits (`default: 30/min`), controlled concurrency (`default: 3` interactive, `1` background), bounded queues (`max 20`), in-flight request deduplication, `Retry-After` compliance, exponential backoff with jitter, shared cooldowns, single-probe `half_open` circuit breaker recovery, and high-latency adaptive background suspension (`>= 4000ms`) across all Passenger workers.
  - Eliminated runaway automatic traffic amplification: disabled background unread Talk polling across dashboard/board tabs by default (`unreadPollingEnabled: false`), added cross-tab `BroadcastChannel` + `localStorage` leader coordination for unread and active Chat room polling in `public/integrations.js`, raised default active Talk sync interval from `5s` to server-configured `20s`, stopped scheduled background sweeps from firing WebDAV `PROPFIND` and Talk probes unless explicitly enabled (`filesBackgroundSyncEnabled: false`, `talkBackgroundPollingEnabled: false`), and raised per-user capabilities LRU capacity from `32` to `256` (15m TTL).
- **Super Admin Nextcloud Control Center, Operating Modes, Emergency Controls & Local Telemetry Dashboard (`public/system-admin.js`, `public/app.js`, `public/app.css`, `public/i18n.js`, `docs/integrations/NEXTCLOUD-CONTROL.md`):**
  - Added dedicated **System Administration → Nextcloud Control** (`#system/nextcloud`) tab restricted to `super_admin`.
  - Implemented three safe operating modes (`manual`, `balanced` conservative default, `automatic`), 9 independent feature toggles, 12 configurable rate/interval/protection limits persisted in DB and applied across all Passenger workers without redeployment.
  - Added persistent emergency switches **Pause All Nextcloud Background Requests** (`pauseBackground`) and **Suspend All Nextcloud Traffic** (`suspendAll`) with immediate queue cancellation, credential preservation, and restart persistence.
  - Added real-time and historical (`1h`, `24h`, `7d`, `30d`) outbound request monitoring dashboard using locally collected zero-secret telemetry (zero additional Nextcloud requests): RPM/RPH, active/queued, interactive vs background, success/failure, HTTP status distribution, average latency, suppressed duplicates, 429s, retries, circuit breaker/cooldown state, highest-volume component, and per-component/per-employee tables.
- **Files & Talk `REMOTE_ACCESS_REQUIRED` Root Cause Fixes (`INC-BACD4F75`, `INC-0C534479`):**
  - Reclassified HTTP `403` responses carrying rate-limit, brute-force, or WAF throttling headers/signals as temporary `UPSTREAM_RATE_LIMIT` (`429`) instead of `REMOTE_ACCESS_REQUIRED`.
  - Preserved verified Nextcloud `account_id` UIDs when re-saving preconfigured credentials and added one-shot WebDAV UID self-healing when stale email-as-UID paths return `403`, plus Talk `v4` → `v1` fallback on `404`/`405`.
- **Employee Management Filter UI Corrections (`public/employee-monitoring.js`, `public/app.css`, `src/monitoring-and-incidents.mjs`, `public/i18n.js`):**
  - Fixed `.filters input` CSS rule stretching checkboxes to `min-width: 170px`; rebuilt `.emp-dir-filters` as a clean responsive two-row layout with Search, Role (`#empDirRole`), Position, Department, Account Status, Integration Status, Technical Errors, Unresolved Incidents, Resolved Incidents, and Support Request checkboxes verified in HY, RU, and EN across desktop, tablet, and mobile viewports.
- **Regression, Load, Migration, Backup & Browser Verification (`tests/nextcloud-control-load.test.mjs`, `tests/browser-system-admin.mjs`):**
  - Added multi-worker distributed rate-limit, deduplication, half-open recovery probe, disguised-403, high-latency backoff, emergency pause/suspend, restart persistence, UID self-heal, zero-request dashboard, and employee directory filter tests; preserved all historical migration checksums (`001..019`) and SQLite encrypted backup/restore compatibility across all 64 tables.

## 1.10.6 — 2026-12-17

- Isolate Nextcloud capabilities caches by normalized installation URL and login so one employee's disabled Talk app cannot disable it for another. Preserve same-user caching, request deduplication and rate-limit protection.
- Label every live Nextcloud Files/Talk operation with its actual component. Resource-level 401 failures preserve the connected account and encrypted credentials, and incidents identify the affected service.
- Return resource access errors to the UI as `REMOTE_ACCESS_REQUIRED` (403). An external integration's authentication failure no longer logs the user out of SmartTech; actual SmartTech session failures still require sign-in. Cover both cases in real Chromium.
- Resolve only verified incident scopes: profile checks confirm authentication, Files/Talk requests confirm their respective service, and full monitoring confirms shared recovery. Repeated live successes can resolve incidents created by monitoring or another Passenger process after an earlier success.
- Reject HTTP 200 HTML, malformed OCS profile/capabilities data and explicit OCS failure metadata with a sanitized error instead of falsely confirming a connected account.
- Add targeted Nextcloud regression coverage for user-specific capabilities, malformed upstream responses, credential preservation and partial/repeated recovery. Preserve existing updater, backup/migration verification, PWA and other integration behavior; no schema, dependency or credential changes.

## 1.10.5 — 2026-12-17

- **PWA Install Experience & Richer Install UI (`public/index.html`, `public/app.js`, `public/i18n.js`, `public/manifest.webmanifest`, `public/screenshot-wide.png`, `public/screenshot-narrow.png`, `src/http.mjs`):**
  - Added a visible top-bar install button (`#quickInstallPwaBtn`) and a dismissible workspace install banner (`#pwaInstallBanner`, persisted in `localStorage` under `smarttech-pwa-install-dismissed` and cleared on `appinstalled`) so Chrome, Edge, Android, and iOS Safari users can install Smart Tech PM directly without navigating into Settings.
  - Generated branded zero-PII desktop (`1280×720`, `wide`) and mobile (`540×960`, `narrow`) screenshots (`public/screenshot-wide.png`, `public/screenshot-narrow.png`), included them in build/release verification (`scripts/build.mjs`, `.github/workflows/ci.yml`), and stamped them with `webBuildId` cache busting in `src/http.mjs`.
  - Completed applicable PWABuilder manifest enhancements: `lang`, `dir`, `display_override` (`["standalone", "minimal-ui"]`), `categories` (`["business", "productivity"]`), `prefer_related_applications: false`, `related_applications: []`, `launch_handler` (`focus-existing`), `edge_side_panel`, `screenshots`, and 4 app `shortcuts` (`/#dashboard`, `/#board`, `/#projects`, `/#chat`).
- **Installed PWA App Update Reliability & Background Sync (`public/sw.js`, `public/app.js`, `public/index.html`, `public/i18n.js`, `tests/browser-pwa.mjs`):**
  - Added a universal `#pwaClientUpdateBanner` with a one-click **"Обновить приложение"** action visible to all users whenever a newer PWA release is detected and auto-reload is deferred by an open modal or unsaved draft.
  - Fixed `smarttech:sw-version` handling after `controllerchange` so a newly activated Service Worker build reliably schedules an update reload (`schedulePwaReload`).
  - Added safe Service Worker `sync` (`smarttech-reconnect-sync`) and `periodicsync` (`smarttech-version-sync`, 12h when permission is granted) handlers that trigger `self.registration.update()` and notify clients without caching `/api/` JSON responses.
  - Extended Playwright R35 PWA verification (`tests/browser-pwa.mjs`) to verify all new manifest fields and live HTTP 200 PNG screenshot delivery.
- **Audit & Worklog Organization (`docs/audit/WORK-REPORT.md`, `docs/audit/worklogs/antigravity-2026-12-17-v1105-pwa-install-update.md`):**
  - Consolidated `v1.10.4` and `v1.10.5` entries into `docs/audit/WORK-REPORT.md` and separated the `v1.10.5` worklog into its own dedicated file under `docs/audit/worklogs/`.

## 1.10.4 — 2026-12-16

- Retry transient GitHub DNS, connection, HTTP and interrupted asset-transfer failures within a bounded deadline; report sanitized underlying error codes instead of only `fetch failed`.
- Do not permanently quarantine a release for transient download failures. Recognize legacy bare `fetch failed` quarantine records while retaining quarantine for failed integrity, backup, build, migration and health checks.
- Compare Git/cron update availability against the activated release, not the repository worker's version.
- Execute pre-update backup with the verified target release in a fresh process, then independently verify the encrypted archive before migration. Record worker/backup versions and exact failure phases. No historical migration or schema changes.
- **Automatic Update Scheduler & Passenger Worker Reliability (`lib/operations.mjs`, `lib/autoupdate.mjs`, `lib/deployment.mjs`, `lib/git.mjs`, `scripts/worker.mjs`, `src/routes.mjs`, `src/app.mjs`, `tests/autoupdate-scheduler.test.mjs`):**
  - Fixed `autoUpdateScheduleDue` so `"Any hour"` (`preferredHourLocal: null`) remains eligible for automatic installation even immediately after a recent check (`/api/system/offer`, `check.sh`, or UI check).
  - Added an in-app periodic auto-update sweep (`src/app.mjs`, `routes.triggerAutoUpdateSweep`) and triggers from `/api/system/offer` and `/api/system/settings` to execute due updates and rescue queued deployment jobs even when cPanel Cron is absent or delayed.
  - Hardened detached Passenger worker spawning (`PATH` resolution from `shared/node.path`, `process.execPath`, and `realpathSync`, `HOME` fallback, bounded `shared/logs/worker.log`, `npm-cli.js` POSIX fallback), made pre-install Git sync errors non-fatal when a verified GitHub Release is ready to install, avoided 12-hour install cooldown on Git-only syncs, and ensured `cron` health watchdog runs even after transient check/install errors.
- **Nextcloud Credential Preservation & Immediate Incident Auto-Resolution (`src/monitoring-and-incidents.mjs`, `src/integrations-routes.mjs`, `public/app.js`, `public/employee-monitoring.js`, `public/i18n.js`, `tests/nextcloud-monitoring-regression.test.mjs`):**
  - Auto-resolve open `INTEGRATION_REAUTH_REQUIRED` and integration incidents immediately across all successful Nextcloud and Google Drive connection/verification paths (`login/poll`, admin save/verify, user test, auto-connect, OAuth callback, first successful live API call, and partial monitoring checks where profile auth succeeds).
  - Preserved exact Nextcloud password characters (stopped trimming leading/trailing spaces) and allowed updating an employee's Nextcloud login without forcing password re-entry when an encrypted password is already saved.
  - Defaulted the Problems Dashboard (`#problems`) to active unresolved incidents (`status=active`, with full resolved history still accessible) and separated resolved incidents in the Employee Center modal.
- Regression coverage includes the genuine v1.10.2 worker upgrading with historical audit statuses and encrypted Nextcloud credentials, staged backup failure preserving the active app, auto-update scheduling & worker spawn, Nextcloud credential preservation & immediate incident resolution, and existing migration/restart/rollback tests.
- Production observations and remaining server-side limitations are documented in `docs/audit/worklogs/codex-2026-12-16-update-investigation.md` and `docs/audit/worklogs/antigravity-2026-12-16-auto-update-fix.md`. A release does not itself prove production activation or fix persistent hosting DNS outages.

## 1.10.3 — 2026-12-16

- **Nextcloud Error Classification, Incident Integrity & Brute-Force Prevention (`src/monitoring-and-incidents.mjs`, `src/integrations-routes.mjs`, `src/integrations-store.mjs`, `public/employee-monitoring.js`, `public/i18n.js`):**
  - **Resolved `INC-B7D768B8` (System-level rate-limit incident mislabeled with `INTEGRATION_REAUTH_REQUIRED`):** Separated `temporaryFailure` tracking from `profileFailure`/`filesFailure`/`talkFailure` inside `verifyEmployeeIntegrationConnection` and added a defensive invariant inside `recordEmployeeIncident` so temporary system-level incidents (`rate_limited`, `upstream_outage`, `upstream_timeout`, `circuit_breaker_open`) can never carry `INTEGRATION_REAUTH_REQUIRED`.
  - **Resolved `INC-9CF16A85` (34 repeated `INTEGRATION_REAUTH_REQUIRED` occurrences) & `INC-CED0CB2D` (Nextcloud brute-force `429`):** Stopped background monitoring (`runIntegrationMonitoringSweep`) from re-authenticating accounts already confirmed as `needs_reauth`, raised interactive auto-connect retry cooldown for `needs_reauth` accounts from `60s` to `3600s` (until credentials change or explicit manual test/reconnect), and prevented duplicate incident creation when `requireNextcloudConn` rejects locally.
  - **Complete 7-Way Error Classification (`classifyNextcloudError`):** Explicitly separated HTTP `401` (`auth_expired` / `INTEGRATION_REAUTH_REQUIRED`), HTTP `403` (`access_denied` / `REMOTE_ACCESS_REQUIRED`, never downgrading connected employees to `needs_reauth`), HTTP `429` (`rate_limited` / `UPSTREAM_RATE_LIMIT`), HTTP `502`/`503` (`upstream_outage` / `UPSTREAM_UNAVAILABLE`), timeouts (`upstream_timeout` / `UPSTREAM_TIMEOUT`), circuit breaker (`circuit_breaker_open` / `UPSTREAM_CIRCUIT_OPEN`), and local credential decryption failures (`credential_decryption_error` / `INTEGRATION_DECRYPT_ERROR`, preserving encrypted ciphertext untouched in `user_integrations`).
  - **Files & Talk Isolation:** Ensured Files-only or Talk-only failures after verified `/ocs/v2.php/cloud/user` authentication remain isolated to `files_status`/`talk_status` and `nextcloud_files`/`nextcloud_talk` incidents without invalidating overall `user_integrations.status`.
  - **Problems Dashboard & Translations:** Added explicit System vs Employee incident badges, added new localized incident categories (`upstream_timeout`, `circuit_breaker_open`, `access_denied`, `credential_decryption_error`) in Armenian, Russian, and English, expanded auto-resolution on verified recovery to cover all temporary system-level categories while preserving history, and fixed the remaining `300s` UI fallback to `3600s`.
  - **Regression Testing (`tests/nextcloud-monitoring-regression.test.mjs`):** Added 16-account regression suite covering `INC-B7D768B8` reproduction, all 7 error classes, decryption ciphertext preservation, scheduled sweep `needs_reauth` skip + mutex overlap, auto-recovery history preservation, and restart credential survival.

## 1.10.2 — 2026-12-16

- **Critical Claude Custom Connector & MCP `2025-11-25` Compatibility Fix (`src/mcp-oauth.mjs`, `src/mcp-server.mjs`, `src/http.mjs`, `deploy/cpanel-security.htaccess`, `tests/mcp-claude-integration.test.mjs`, `tests/passenger.sh`):**
  - **Apache / cPanel `.htaccess` OAuth Discovery Fix:** Updated `deploy/cpanel-security.htaccess` to explicitly permit `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-authorization-server/mcp`, and `/.well-known/openid-configuration` (previously blocked with HTTP `403` by `RewriteRule "(^|/)\." - [F,L]`) while keeping `.env`, `.git`, and all other dotfiles strictly denied.
  - **Real SSRF-Hardened Client ID Metadata Documents (CIMD, MCP `2025-11-25`):** Implemented `resolveOAuthClient` using DNS-pinned `safeOutboundRequest` (blocking private/loopback IPs, rejecting non-HTTPS and symmetric secrets, verifying exact `doc.client_id === clientId` and valid `redirect_uris`, and caching in `mcp_oauth_clients`) so advertising `client_id_metadata_document_supported: true` genuinely works for Claude alongside RFC 7591 Dynamic Client Registration (`/oauth/register`).
  - **RFC 9728 `401` + `WWW-Authenticate` Before Method Checks:** Updated `/mcp` to authenticate Bearer tokens FIRST on `POST`, `GET`, `HEAD`, and `DELETE`, always returning `401 Unauthorized` with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp", scope="pm.read"` (and `error="invalid_token"` for invalid/expired Bearer tokens) instead of `405` or `204` without discovery headers.
  - **MCP `2025-11-25` Negotiation & Discovery Completeness:** Added `2025-11-25` protocol negotiation and `MCP-Protocol-Version` response headers, `HEAD` support across all `/.well-known/*` endpoints, `/.well-known/oauth-authorization-server/mcp`, and `/.well-known/openid-configuration`.
  - **Cross-Origin CORS & Chrome CSP `form-action` Fix:** Enabled cookie-free CORS (`Access-Control-Allow-Origin`, `Access-Control-Expose-Headers: WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id`, `Cross-Origin-Resource-Policy: cross-origin`, `OPTIONS -> 204`) for Claude (`https://claude.ai`, `https://claude.com`) and MCP Inspector on MCP/OAuth endpoints without relaxing `/api/*` cookie security; updated `/oauth/authorize` CSP `form-action` to explicitly allow `'self'` + the validated OAuth callback origin so Chrome does not block the `302` callback redirect.
  - **OAuth 2.1 `client_secret_basic` & Resource Normalization:** Fixed `handleOAuthToken` to extract `client_id` from `Authorization: Basic` when omitted from form body, validate confidential client secrets on `refresh_token`, and normalize origin-level `resource` indicators (`https://bebest.am` → `https://bebest.am/mcp`) while strictly rejecting foreign resources.
  - **Verification:** Added full CIMD, `client_secret_basic`, CORS, CSP `form-action`, `GET/HEAD/DELETE/POST` `401` `WWW-Authenticate`, and `.htaccess` regression tests (`tests/mcp-claude-integration.test.mjs`) plus real Apache + Phusion Passenger + `.htaccess` MCP verification in `tests/passenger.sh`.

## 1.10.1 — 2026-12-16

- **Critical Production `v1.10.0` Pre-Update SQLite Backup `CHECK` Constraint Fix & Complete 60-Table Schema Audit (`src/sqlite-backup.mjs`, `src/monitoring-and-incidents.mjs`, `src/integrations-routes.mjs`, `lib/deployment.mjs`, `src/system-admin-routes.mjs`):**
  - Resolved production update failure `CHECK constraint failed: status IN ('success', 'denied', 'failure')` caused by legacy `audit_logs` rows written with `status = 'warning'` (from `integration.test_connection`, `integration.reconnect`, and `integration.nextcloud_admin_preconfigured` in `v1.8.5`–`v1.10.0`) being exported to SQLite backup snapshots.
  - Completed a full 60-table column and `CHECK`-constraint audit comparing `src/mysql-schema.mjs` (`UNIFIED_TABLES_DDL`), `TABLE_SPECS`, and `initSqliteBackupSchema` (`0` column mismatches). Widened SQLite backup schema post-migration (`migrations/001..019` untouched, all historical checksums preserved) for:
    - `audit_logs.status` (`'success'`, `'denied'`, `'failure'`, `'warning'`, `'error'`, `'info'`) while preserving append-only immutability triggers (`trg_audit_logs_immutable_upd`, `trg_audit_logs_immutable_del`) and exact SHA-256 `entry_hash` chains verbatim;
    - `user_integrations.status` and `integration_connection_history.status` (adding `'rate_limited'` and `'temporarily_unavailable'`);
    - `documents.size_bytes` (`CHECK (size_bytes > 0)` matching MySQL `BIGINT` without legacy 10 MB cap mismatch).
  - Normalized future `audit_logs` writes in `src/monitoring-and-incidents.mjs` and `src/integrations-routes.mjs` from `'warning'` to `'failure'`.
  - Upgraded backup export and Update Center failure diagnostics (`exportMysqlToSqliteSnapshot`, `lib/deployment.mjs`, `src/system-admin-routes.mjs`, `public/system-admin.js`, `public/i18n.js`) to surface the exact failing phase (`backup`), database table (`failingTable`), and constraint (`failingConstraint`) with sanitized error details.
- **Nextcloud `v1.8.5` Fast Connection Restoration & Strict Monitoring Isolation (`src/integrations-net.mjs`, `src/integrations-nextcloud.mjs`, `src/integrations-routes.mjs`, `src/integrations-store.mjs`, `src/monitoring-and-incidents.mjs`, `public/employee-monitoring.js`):**
  - Restored `v1.8.5` fast Nextcloud connection behavior: capabilities caching enabled by default (10-minute per-origin cache), centralized `ensureAutoConnectedNextcloud` across `/api/integrations`, `/api/chat/talk/rooms`, and all `requireNextcloudConn` WebDAV/Files/Talk routes, case-preserving custom Nextcloud login names, and immediate `last_sync_at` synchronization on connection.
  - Completely isolated background monitoring from interactive authentication/Files/Talk: raised default monitoring interval from `300s` to `3600s` (auto-upgrading untouched default rows while preserving admin-customized intervals), separated background circuit breaker (`bg:<origin>`) from interactive circuit breaker (`<origin>`), ensured temporary upstream `429`/`503`/timeout errors or partial Talk-only blips NEVER delete/overwrite credentials, NEVER trip the interactive circuit breaker, NEVER downgrade already-connected employees to `'error'`/`'needs_reauth'`, and preserve `last_sync_at` while showing independent Profile/Files/Talk and temporary outage indicators.
- **Admin Panel `#users` & `#system` UI Stability Fix (`public/system-admin.js`, `public/app.js`, `public/employee-monitoring.js`, `src/http.mjs`, `tests/browser-system-admin.mjs`):**
  - Eliminated continuous per-second loading flashes and modal/menu closures in Admin Panel Users and Update Center by removing the obsolete 5s `renderSystem()` interval, patching active update progress in-place without clearing `#view`, cancelling polling on route change/logout, and deferring background DOM refreshes while dialogs, action menus, popovers, or form inputs are active.
- **Regression Coverage (`tests/system-admin-center.test.mjs`, `tests/nextcloud-monitoring-regression.test.mjs`, `tests/browser-system-admin.mjs`, `tests/mariadb-upgrade-ci.mjs`):**
  - Added offline, real Chromium Playwright, and MariaDB 10.11 upgrade tests verifying historical `'warning'`/`'error'`/`'info'` audit chain backup/restore, `rate_limited`/`temporarily_unavailable` monitoring history, >10 MB document metadata, `3600s` default monitoring + 16-employee background-503 isolation, interactive auto-connect, and Update Center / Users UI stability.

## 1.10.0 — 2026-12-16

- **Complete Remote Claude AI / MCP Server (`https://bebest.am/mcp`, Schema `019`):**
  - Implemented stateless Streamable HTTP MCP endpoint (`POST /mcp`, `GET /mcp`, `DELETE /mcp`) compatible with Apache Passenger, CloudLinux, Node.js 22/24, and MariaDB 10.11 (`src/mcp-server.mjs`, `src/mcp-oauth.mjs`, `src/http.mjs`).
  - Implemented OAuth 2.1 Authorization Code + mandatory PKCE `S256`, RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource`), RFC 8414 Authorization Server Metadata (`/.well-known/oauth-authorization-server`), RFC 7591 Dynamic Client Registration (`/oauth/register`) with strict official Claude callback verification (`https://claude.ai/api/mcp/auth_callback`), mandatory password + TOTP 2FA consent screen (`/oauth/authorize`), 1h access tokens, 90d rotating refresh tokens with family reuse detection, immediate revocation (`/oauth/revoke`), SHA-256 hash-only token storage, and optional admin-gated personal MCP API tokens for Claude Code.
  - Implemented all 18 authorized MCP tools across 3 phases (`pm.read`, `pm.write`, `chat.read`) with strict per-request RBAC, project membership isolation, idempotency keys (`mcp_idempotency_keys`), optimistic concurrency (`expectedUpdatedAt`), distributed 120 req/min rate limiting (`mcp_rate_limits`), `Asia/Yerevan` ISO 8601 dates, `created_source` attribution (`claude` / `mcp`), and full audit logging.
  - Added Claude AI / MCP management panel in `Settings → Integrations` and Super Admin centralized MCP governance dashboard (`public/integrations.js`, `public/i18n.js` with full HY/RU/EN translations).
  - Added permanent `308` HTTPS canonical redirect from `https://www.bebest.am/*` to `https://bebest.am/*` (preserving path & query string, fixing `421 MISDIRECTED_REQUEST`).
  - Added additive migration `019_mcp_claude_integration.sql` (`src/mysql-schema.mjs`, `src/sqlite-backup.mjs`) preserving all historical migration checksums and encrypted backup/restore compatibility.
  - Created complete multilingual MCP documentation in `docs/integrations/` (`MCP-ARCHITECTURE.md`, `MCP-SECURITY.md`, `CLAUDE-SETUP.md`, `MCP-TOOLS.md`, `MCP-TROUBLESHOOTING.md`).
- **Critical Nextcloud Integration Monitoring Regression Fix (`src/integrations-net.mjs`, `src/integrations-nextcloud.mjs`, `src/integrations-routes.mjs`, `src/integrations-store.mjs`, `src/monitoring-and-incidents.mjs`, `public/employee-monitoring.js`):**
  - Added centralized per-host request scheduler (`upstreamHostScheduler`) with bounded interactive vs background concurrency, strict interactive priority for employee login/Files/Talk, shared per-host HTTP `429` + `Retry-After` cooldown with exponential backoff + jitter, and immediate background sweep suspension during cooldown.
  - Added in-process mutex + cross-process MySQL `GET_LOCK` advisory lock on `runIntegrationMonitoringSweep` to prevent overlapping sweeps across Passenger workers.
  - Separated credential persistence from connection verification, separated authentication status (`authStatus`) from temporary service availability (`serviceStatus` — never classifying `429`/`503`/`UPSTREAM_*` as `needs_reauth`), preserved `last_sync_at` / `lastSuccessAt`, exposed independent Profile/Files/Talk statuses, grouped shared Nextcloud outages into a single centralized system incident (`employee_id IS NULL`), and auto-resolved incidents upon verified recovery.
  - Added dedicated 16-employee Nextcloud monitoring regression test (`tests/nextcloud-monitoring-regression.test.mjs`) and end-to-end MCP/OAuth 2.1/RBAC/redirect regression suite (`tests/mcp-claude-integration.test.mjs`).

## 1.9.3 — 2026-12-15

- **Critical `v1.8.2`–`v1.8.5` → `v1.9.3` Migration Checksum Fix & Permanent Virtual-Ledger Decoupling (`src/mysql-schema.mjs`):**
  - Added the independently verified `v1.8.2`–`v1.8.5` historical digest for `012_unified_mysql_exclusive.sql` (`38279c987f71f6dec852eecdf201af834a88778a14f72b16a0a5d376d7c9b27c`) to `HISTORICAL_MIGRATION_CHECKSUMS['012']`, eliminating `MIGRATION_CHECKSUM_MISMATCH` on both `schema_migrations` and `work_schema_migrations` during upgrades from schema `016` while normalizing valid rows to the canonical `v1.9.0+` digest (`e7b196d8083434290a01e84b3c6fe645764e61e88c1bd095fcc90291be5488ff`).
  - Permanently decoupled virtual ledger checksums (`VIRTUAL_MIGRATION_CHECKSUMS`) from mutable `UNIFIED_TABLES_DDL` so future additive schema changes never invalidate historical migration `012` checksums, while preserving strict tampering rejection across both migration ledgers.
- **Migration & Subprocess Failure Diagnostics (`lib/deployment.mjs`, `scripts/migrate.mjs`):**
  - Updated `summarizeSubprocessOutput` and `scripts/migrate.mjs` error handling so failed migration/build subprocesses surface the real error headline and error code (e.g. `[MIGRATE_ERROR] [MIGRATION_CHECKSUM_MISMATCH] ...`) instead of Node.js's trailing version line (`Node.js v22.23.5`).
- **Regression Verification (`tests/external-security.test.mjs`, `tests/database-and-backup.test.mjs`, `tests/mariadb-upgrade-ci.mjs`):**
  - Added unit, MySQL 8.4, and MariaDB 10.11 upgrade tests verifying `012` historical checksum acceptance & canonical normalization on both ledgers, strict tamper rejection, `admin_preconfigured` Nextcloud backup/restore preservation, and real subprocess error extraction.

## 1.9.2 — 2026-12-15

- **SQLite Backup & Recovery Compatibility with `admin_preconfigured` & Expanded Integration Statuses (`src/sqlite-backup.mjs`, `tests/system-admin-center.test.mjs`, `tests/database-and-backup.test.mjs`, `tests/mariadb-upgrade-ci.mjs`):**
  - Fixed production `v1.8.5 -> v1.9.x` upgrade/backup blocker `CHECK constraint failed: auth_type IN ('login_flow_v2', 'app_password', 'oauth2')` by widening `user_integrations` in `initSqliteBackupSchema` after historical migrations `001..018` run verbatim (`auth_type IN ('login_flow_v2', 'app_password', 'oauth2', 'admin_preconfigured')` and `status IN ('connected', 'disconnected', 'needs_reauth', 'error', 'unknown')`) without modifying `migrations/011_user_integrations.sql` or altering any migration ledger checksums.
  - Audited all 40 live tables and CHECK constraints across schemas `16`, `17`, and `18`; added end-to-end backup, schema `16 -> 18` upgrade, and restore verification with encrypted `admin_preconfigured` Nextcloud credentials and support/monitoring/notification records on SQLite, MySQL 8.4, and MariaDB 10.11.
- **Retained Release Verification & Local Receipt Resilience (`lib/release.mjs`, `lib/recovery.mjs`):**
  - Updated `inspect(..., { requireCurrentManifest: false })` to accept retained legacy `v1.8.3` `public/robots.txt` / `public/.well-known/security.txt` entries solely during retained-release verification (keeping `pack()` and new-release verification `requireCurrentManifest: true` strictly enforced for `v1.7.9`/`v1.8.5` compatibility).
  - Updated `verifyInstalled` to use digest-verified local `shared/verified/<uuid>.json` receipts without unnecessary remote downloads and to report exact modified/missing filenames without deleting retained releases.

## 1.9.1 — 2026-12-15

- **MySQL Non-Enumerable Password Propagation & TLS Handshake Hardening (`src/mysql-db.mjs`, `src/mysql-wire.mjs`, `lib/deployment.mjs`, `scripts/{backup,migrate,restore}.mjs`, `tests/system-admin-center.test.mjs`):**
  - Fixed the CI #192 / MariaDB authentication regression (`MySQL/MariaDB authentication failed` / `Access denied (using password: NO)`) caused by `{ ...cfg.mysqlConfig, queryTimeoutMs: 120000 }` object spreads dropping the intentionally non-enumerable `password` property on `cfg.mysqlConfig`. Added a second options parameter `new MysqlDatabase(config, { auditDb, queryTimeoutMs })` and updated all 5 deployment and CLI maintenance call sites to pass `cfg.mysqlConfig` directly without spreading.
  - Added `detachSocket()` inside `createPacketReader` in `src/mysql-wire.mjs` to detach TCP listeners and clear packet buffers before `STARTTLS` upgrade (`tls.connect`), plus regression tests proving non-enumerable `password` preservation and zero `mysqlConfig` spreads across `src/`, `lib/`, and `scripts/`.
- **Pre-Update Backup & MySQL Wire Streaming Stability Fix (`src/mysql-wire.mjs`, `src/mysql-db.mjs`, `src/sqlite-backup.mjs`, `lib/deployment.mjs`, `scripts/backup.mjs`, `scripts/migrate.mjs`, `scripts/restore.mjs`):**
  - Eliminated `MySQL transaction connection lost; transaction aborted` during pre-update/manual MySQL->SQLite snapshots caused by quadratic `Buffer.concat` chunk copying, the 32 MB receive-buffer socket destroy limit, and unbounded single-query table exports (`15s` timeout).
  - Upgraded `createPacketReader` in `src/mysql-wire.mjs` to frame complete packets immediately into a FIFO queue (O(N) memory, 256 MB response cap, TCP keepalive enabled), added configurable `queryTimeoutMs` (`120s` for backup/migration/restore maintenance connections), and implemented keyset-paginated batch export inside `exportMysqlToSqliteSnapshot` while preserving single-transaction `REPEATABLE READ` consistency.
- **Sections 12–13 Monitoring & Incident Management Completeness (`src/auth.mjs`, `src/http.mjs`, `src/web-push.mjs`, `src/routes.mjs`, `src/monitoring-and-incidents.mjs`, `public/employee-monitoring.js`, `public/i18n.js`, `tests/employee-support-monitoring.test.mjs`):**
  - Added `lastSyncAt` display in Employee Integration Status, `firstSeenAt` + translated `category` + clickable linked support request badges on incident rows, pre-filled incident editing + dynamic support request linking (`#incEditReqId`), Problems Dashboard error category filter (`#pdCat`), optional `component` dashboard filter, and automatic non-fatal error hooks for active-user failed logins, 401/file-transfer/sync HTTP errors, and Expo/Web Push delivery failures with full HY/RU/EN translations.
- **Quarantined Update Diagnostics & Unified CI Publish (`lib/autoupdate.mjs`, `.github/workflows/ci.yml`):**
  - Updated `runCpanelGitSync` to report quarantined releases transparently (`Релиз vX.Y.Z пропущен (карантин после сбоя)`) instead of displaying `"Обновлений нет"`.
  - Enabled `publish` verification / automated tag-and-release publication cleanly on verified `main` pushes (`9/9` checks target).

## 1.9.0 — 2026-12-15

- **System Administration & Update Center Redesign — Section 23 (`src/system-admin-routes.mjs`, `src/backup.mjs`, `src/routes.mjs`, `src/http.mjs`, `public/system-admin.js`, `public/app.js`, `public/app.css`, `public/i18n.js`, `tests/system-admin-center.test.mjs`, `tests/browser-system-admin.mjs`):**
  - Replaced overcrowded system/setup/security panels with a clean, responsive 6-tab Administration & Update Center (`#system/overview`, `#system`, `#setup`, `#system/backups`, `#system/recovery`, `#system/logs`) supporting Desktop, Tablet, Mobile, PWA, Light/Dark themes, and complete HY/RU/EN translations.
  - Added `GET /api/admin/system/overview` exposing real runtime health, DB/schema/Node compatibility, 8-stage update tracker (`Downloading`, `Verifying files & SHA-256`, `Installing dependencies`, `Building`, `DB Backup`, `Database Migration`, `Health Check`, `Completed/Failed`), secret-redacted failure diagnostics + recommended actions without artificial countdowns, and separated `unresolvedErrorsCount`.
  - Moved Database & Configuration into `#setup` with passwords/keys/secrets hidden behind collapsed details and `#btnEditSysConfig` gated behind current password confirmation; added `GET /api/admin/backups/:backupId/download` + disk/header verification (`verified`, `unverified`, `failed`, `incomplete`) and `availableStorage` to `#system/backups` while isolating destructive DB restore/release rollback operations (`POST /api/admin/recovery/rollback`, `POST /api/admin/recovery/recover`) inside `#system/recovery` (Super Admin + explicit confirmation + password verification).
  - Added filterable, grouped, paginated, secret-sanitized `GET /api/admin/system/logs` viewer across `update`, `build`, `migration`, `backup`, `recovery`, `server`, `database`, and `integration` components, deduplicated `#security` (`renderSecurity`) backup tables, and fixed `refresh()` state identity preservation (`Object.assign(S, ...)`) and `needKeyConfirm` in `renderSetupWizardForm`.
- **Employee Directory Card Grid, Internal Support, Live Integration Monitoring & Centralized Problems Dashboard (`migrations/018_employee_support_and_monitoring.sql`, `src/support-routes.mjs`, `src/monitoring-and-incidents.mjs`, `public/employee-monitoring.js`, `src/positions.mjs`):**
  - Redesigned the Employee Directory as a responsive card grid showing rounded photos, activation state badges distinct from real-time session online presence, nationality flags, positions/departments, Nextcloud/Google Drive live health indicators, and direct shortcut icons for unread support requests and unresolved technical incidents.
  - Added persistent employee-to-Super-Admin internal support requests (`#support`) with file/screenshot attachments, HY/RU/EN localized alerts, strict RBAC (`super_admin` full workflow & 100%-resolution gate; `admin` read-only; `employee` own requests/archive), conversion to tasks, and centralized `GET /api/admin/problems/dashboard` (`#problems`) with sanitized deduplicated incident tracking and retry backoff.
- **Persistent Task Deadline Reminders, Manager/Director Escalation & Employee Positions Directory (`migrations/017_positions_and_task_reminders.sql`, `src/task-reminders.mjs`, `src/positions.mjs`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`):**
  - Added server-side MySQL deadline scheduler (`48h -> 24h -> deadline day (+manager) -> overdue (+director, creator, daily repeat)` in `Asia/Yerevan` default timezone) with duplicate prevention across restarts, deadline/assignee recalculation, configurable channels (in-app, Web/Expo push, email), and localized HY/RU/EN visual indicators.
  - Added configurable Job Positions & Departments directories with inline management, circular-hierarchy prevention, historical preservation on user deletion, and strict separation from security RBAC roles.

## 1.8.5 — 2026-12-15
- **Super Admin Nextcloud Pre-Configuration, Bulk Verification & Auto-Connect (`src/integrations-routes.mjs`, `public/app.js`, `public/integrations.js`, `public/i18n.js`):**
  - Added Super Admin Nextcloud `loginName` + `password` pre-setup across both employee creation and editing dialogs as well as a unified **Employee Nextcloud Access** verification panel in System Setup (`GET /api/admin/integrations/nextcloud/users`, `POST /api/admin/integrations/nextcloud/users/:id/verify`).
  - Always encrypts and persists credentials (`DATA_ENCRYPTION_KEY`, `admin_preconfigured`) in `user_integrations` even when Nextcloud upstream returns `401`/`403`/`429`/`503`, preserves them safely without returning secrets, and automatically completes connection (`GET /api/chat/talk/rooms`) once Nextcloud accepts `bebest` requests.
- **Help Center Employee Problem Reporting to Super Admins (`public/support.js`, `src/support-routes.mjs`, `src/mail.mjs`, `tests/browser-support.mjs`):**
  - Added authenticated AM/RU/EN Help reporting dialog with bounded descriptions and up to 3 PNG/JPEG/WebP attachments delivered via SMTP exclusively to active Super Admins with 10-minute MySQL rate limiting.
- **Live Integration Diagnostics (`R30`) & Standalone PWA / Mobile Push Testing (`R35`) (`src/integrations-routes.mjs`, `src/routes.mjs`, `src/i18n-server.mjs`, `public/app.js`, `mobile/App.js`, `mobile/i18n.mjs`):**
  - Added SSRF-safe `GET /api/admin/integrations/diagnostics` and `POST /api/admin/integrations/self-test` for Nextcloud, Google OAuth, and SMTP.
  - Added PWA standalone install controls (`beforeinstallprompt` / `appinstalled`), Service Worker status, `GET /api/push/status`, and localized `POST /api/push/mobile/test` across web and Expo mobile clients.
- **File Preview, Translation Opt-Out & Full HY/RU/EN Dictionary Parity (`public/i18n.js`, `public/file-preview.js`, `public/app.css`, `tests/browser-ui-local.mjs`, `tests/i18n-ui.test.mjs`):**
  - Fixed `['Բ', 'B', 'Բ']` byte-unit typo and duplicate trimmed keys in `public/i18n.js`, added ~80 missing `hy`/`ru`/`en` entries (Delete Employee, `H02` placeholders, Admin/System/Security, `maintenance.js`, `integrations.js`), guarded `data-no-translate` subtrees/text-nodes/attributes, improved narrow/landscape file-preview responsiveness, and enforced full UI translation key coverage in `tests/i18n-ui.test.mjs` and Playwright CI.

## 1.8.4 — 2026-12-14

- **Full `v1.7.9` Self-Update Backward Compatibility (`lib/release.mjs`, `scripts/build.mjs`, `src/http.mjs`, `src/routes.mjs`):**
  - Removed `public/robots.txt` and `public/.well-known/security.txt` from `smarttech-pm.json` so `v1.7.9`'s running `lib/release.mjs` (`inspect()` / `allowed()`) accepts the release bundle cleanly without failing with `Invalid release file`. Both endpoints continue serving HTTP `200 text/plain` dynamically from `src/http.mjs`.
  - Added a strictly scoped 120-second legacy upgrade probe transition window on `GET /api/health` (`isLegacyUpgradeProbeWindow`) returning `{ ok, status, instance, version }` only when `active.json` was just switched from a pre-`1.8.1` release (`v1.7.9`) and queried with `?probe=<uuid|timestamp>`, allowing `v1.7.9`'s activation `health()` and post-install `quickHealthProbe()` watchdog to succeed without spurious rollback while keeping all normal and post-transition public health responses stripped to `{ ok, status }`.
  - Updated `tests/mariadb-upgrade-ci.mjs` (`hosting` CI on Apache/Passenger + MariaDB 10.11) and `tests/external-security.test.mjs` to run `v1.7.9`'s genuine `inspect()` + `runWorker` + `quickHealthProbe` end-to-end against the new bundle.

## 1.8.3 — 2026-12-14

- **Critical `v1.7.9 -> v1.8.3` Upgrade & Migration Ledger Resolution (`src/mysql-schema.mjs`, `scripts/migrate.mjs`, `src/config.mjs`, `lib/deployment.mjs`):**
  - Fixed `MIGRATION_CHECKSUM_MISMATCH` (`exit 1`) on upgrades from `v1.7.8`/`v1.7.9` and legacy `v1.4.x` schemas by accepting LF/CRLF line endings, known published historical digests (`016_internal_attachment_storage.sql`), and `*_workspace_baseline.sql` rows in `work_schema_migrations`, automatically normalizing them to canonical SHA-256 digests while keeping strict tampering detection active.
  - Enabled `{ lenientSmtp: true }` in `scripts/migrate.mjs` and `backup()` (`lib/deployment.mjs`), and ensured `inspectEnvReadiness` honors `SETUP_COMPLETED` and `.setup-locked` alongside `SETUP_LOCKED=1`.
- **Subprocess Diagnostics, Secret Redaction & Failed Release Quarantine (`lib/deployment.mjs`, `lib/autoupdate.mjs`, `lib/operations.mjs`):**
  - Replaced opaque `'Build or migration subprocess failed (exit 1)'` errors with exact failing subprocess name, exit code, and secret-redacted stdout/stderr tails persisted to `operations.db` (`events`, `lastFailure`, `failedRelease`), alongside an isolated `tmp/npm-cache` and disabled update-notifier writes for `npm ci`.
  - Added failed `(version, digest)` release quarantine so automatic cron updates and cPanel Git sync do not repeatedly reinstall defective packages while preserving the active release and database state.
- **Security Hardening & cPanel/Passenger MariaDB 10.11 Verification (`src/http.mjs`, `public/*`, `tests/passenger.sh`, `tests/mariadb-upgrade-ci.mjs`, `.github/workflows/ci.yml`):**
  - Removed dormant Setup/Recovery DOM on configured sites, stripped `.env` / internal paths from public assets and dictionaries, tightened Service Worker cache validation, and added `public/robots.txt` + `public/.well-known/security.txt`.
  - Added direct `v1.7.9 -> v1.8.3` Apache/Phusion Passenger + **MariaDB 10.11** upgrade, failed-build quarantine, and post-cutover automatic rollback verification to GitHub Actions CI.

## 1.8.2 — 2026-12-14

- **Standalone PWA & Concurrent MySQL / Passenger Soak Coverage (`tests/load-soak.test.mjs`, `tests/browser-pwa.mjs`, `tests/passenger.sh`, `.github/workflows/ci.yml`):**
  - Added multi-wave concurrent MySQL + HTTP soak benchmark (`1000+` seeded tasks, parallel state/task/comment/security traffic, audit hash-chain continuity under concurrent writes) (`R45`).
  - Added 40-request parallel Apache + `libapache2-mod-passenger` burst verification to `tests/passenger.sh` (`R45`).
  - Added headless Playwright PWA verification (`tests/browser-pwa.mjs`) checking `manifest.webmanifest`, activated Service Worker (`/sw.js`), strict exclusion of `/api/*` from CacheStorage, mobile viewport layout, and Web Push VAPID key readiness (`R35` PWA/Web push path).
- **Phase 2 & Phase 3 Data Integrity, Audit Chain, Push & Localization (`src/`, `lib/`, `public/`, `mobile/`):**
  - Email-bound activation/reset tokens with atomic email change revocation (`C01`), MySQL transaction connection-loss certainty (`C02`), full `DATA_ENCRYPTION_KEY` store validation (`H01`), self-contained `STBK1` backups embedding encrypted `documents` and `file_blobs` (`H03`, `H04`), hardened `app.js` fallback validation & post-import health confirmation (`H06`), archived task reopen RBAC (`H09`), Argon2id Node 24/22 downgrade guard (`H10`), valid-invite preservation on SMTP resend failures (`M03`), and SHA-256 MySQL migration ledger verification + mandatory `pre_migrate` backups (`M05`).
  - Zero-downtime update staging (`N02`), unified `evaluateHealthResponse` probes across updater/recovery/diagnostics (`H07`), V2 hash-chained audit logs binding `user_agent` + tamper verification API + critical escalation (`M04`), notification deduplication & deferred attachment-safe comment notifications without silent errors (`M07`), soft deletion MySQL regression suite (`tests/user-deletion.test.mjs`, `M10`), full `hy`/`ru`/`en` mobile & server notification/reset localization + `expo-notifications` token registration (`M11`), full-table SQL security dashboard aggregation/export (`L01`), responsive fallback file preview in My Files / Shared Files (`N05`), and mobile policy & locked-dependency verification before cutover (`Release Integrity`).

## 1.8.1 — 2026-12-13

- **v1.8.1 Quick Fixes & Audit Hardening — 2026-12-14 (`src/`, `lib/`, `public/`, `scripts/`, `.github/`):**
  - Keep startup resilient to invalid optional `SMTP_*` values while preserving strict validation on Setup Save (`H08`).
  - Block saving `[DECRYPT_ERROR]` sentinels to PII columns, preserve existing unreadable ciphertext when omitted, and clear broken values safely in profile modals (`H02`).
  - Require positive `verified === true` confirmation for backup retention and weekly scheduling while preserving existing backup archives on disk (`H05`).
  - Verify live health in `scripts/doctor.mjs` against dynamic `APP_URL` and signed `/api/v1/internal/health` probes (`N01`).
  - Avoid maintenance `503` downtime and `drainRequests` when Git/Release updates are not available (`N02`), skip automatic rollback during Setup Mode (`N03`), and remove the duplicate `POST /api/tasks/:id/duplicate` route handler (`N04`).
  - Prevent forced reloads on `public/maintenance.js` failed-update UI (offering a clean close control) and run `tests/browser-file-preview.mjs` in GitHub Actions CI (`N05`).
  - Check all linked discussion projects in `canUserAccessFile` (`M06`), respect explicit employee selection across duplicate display names (`M08`), and update `README.md`, `CHANGELOG.md`, and `docs/AI-PROMPTS.md` (`L02`).
- **Safe update and zero unnecessary delay (`lib/deployment.mjs`, `lib/recovery.mjs`, `lib/maintenance.mjs`, `public/maintenance.js`):**
  - Download update bundles into an isolated staging directory, verify SHA-256 metadata and exact required files, install dependencies/build in staging, and activate only after complete validation.
  - Keep the current working release operational during preparation, reject missing/corrupted/incompatible files atomically, and preserve automatic rollback and the last verified working release.
  - Reject Setup Mode as a production health result; require database connectivity, application readiness and correct version identity before completion.
  - Remove the mandatory one-minute hold and artificial completion delay; show real phase/progress and reload immediately after readiness verification.
- **Update, health and setup hardening (`app.js`, `lib/autoupdate.mjs`, `lib/health-protocol.mjs`, `src/health.mjs`, `src/http.mjs`, `src/routes.mjs`, `src/setup.mjs`, `src/auth.mjs`, `src/config.mjs`):**
  - Add authenticated internal health probes, explicit setup/readiness separation, startup recovery and safer configuration/bootstrap handling.
  - Preserve existing data, `.env`, encryption keys, attachments and database state across update/restart/rollback paths.
- **Preview and PWA reliability (`public/file-preview.js`, `public/pdfjs.js`, `public/pdfjs-worker.js`, `public/app.js`, `public/sw.js`, `public/index.html`, `public/app.css`, `public/integrations.js`):**
  - Add same-origin internal image/text/PDF preview with PDF.js controls, preserve download fallback, and improve PWA/update asset handling.
- **Regression coverage and audit reporting (`tests/deployment.test.mjs`, `tests/maintenance.test.mjs`, `tests/external-security.test.mjs`, `tests/browser-file-preview.mjs`, `docs/audit/WORK-REPORT.md`):**
  - Cover corrupt/missing/interrupted updates, exact release verification, immediate maintenance completion, setup-mode health rejection and preview/security behavior.

## 1.7.9 — 2026-12-12

- Restore direct internal PDF/image/text preview in SmartTech PM with same-origin preview headers, modal viewer zoom/page controls, and optional downloads while preserving global security protections.
- Add the Super Admin-only Delete User action with confirmation, unfinished-task/project reassignment, safe soft deletion, session revocation, and protected primary/self deletion.
- Correct migration-count assertions and keep `/api/state` query count constant after adding archived-user support.

## 1.7.8 — 2026-12-12

- Duplicate an accessible task into an editable draft with independent approval and checklist state. Authorized copies retain selected attachments without fetching the same cloud bytes again.
- Combine project priority, status and text search on desktop and mobile web.
- Import Google Drive and Nextcloud attachments through the quota-checked encrypted upload path. Add a nullable internal file reference (schema 016). Existing external references remain readable.

## 1.7.7 — 2026-12-11

- **Header Notifications, Scroll-Collapsing Controls & Mobile Menu Indicator (`public/index.html`, `public/app.js`, `public/app.css`, `public/i18n.js`):**
  - Positioned `#notifBellBtn` directly beside `#languageSwitcher` in `.top-bar-controls` with uniform alignment, subtle unread pulse/glow animation (`has-unread`, `is-ringing`), `99+`-capped unread badge, notification type forwarding (`task`, `comment`, `mention`, `discussion`), and cross-tab/Service Worker push deduplication.
  - Added smooth scroll-triggered auto-collapse (`syncTopBarScrollState`) folding header controls into `#topProfileBtn` when scrolled down, with a compact floating quick-controls panel (`#topProfilePopover`: profile card, notifications button, EN/AM/RU flags, theme toggle) and illuminated `#topProfileNotifDot` indicator while collapsed.
  - Removed the red notification badge from `#mobileMenuBtn` inside `#mobileDock` and moved the live-synchronized notification bell (`#mobileSheetNotifBtn` + `#mobileSheetNotifBadge`) directly inside `#mobileSheet` beside the language flags and theme switcher.
- **Secure Email Activation Links & Invitation Email Management (`src/auth.mjs`, `src/routes.mjs`, `src/welcome-email.mjs`, `src/mail.mjs`, `src/config.mjs`, `migrations/014_activation_and_mentions.sql`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`):**
  - Removed manual password entry on employee creation (`MANUAL_PASSWORD_DISABLED`); employee registration issues a hashed 24-hour single-use activation link (`account_activations`, `POST /api/auth/activate`) blocking premature login (`ACCOUNT_PENDING_ACTIVATION`) and invalidating older activation links on resend.
  - Added Super Admin/HR/Admin structured invitation email management modal (`View Email`, `Preview Email`, `Send Again` in `AM`/`RU`/`EN`, delivery attempt history) restricted to `pending_activation` accounts without altering active employee passwords, plus live `.env` SMTP delivery fixes.
- **Employee Mentions (`@Mention`) & Fixed Nationality Directory (`src/routes.mjs`, `src/discussion-routes.mjs`, `src/countries.mjs`, `public/countries-flags.js`, `public/app.js`, `public/app.css`):**
  - Added `@` autocomplete employee mentions across task comments and project discussions with highlighted clickable mentions and task/PWA push notifications.
  - Replaced the open country list with the 8 fixed regional/nationality options (`AM`, `RU`, `BY`, `UZ`, `KZ`, `CN`, `IN`, `EU`) mapped to local SVG flags and `AM`/`RU`/`EN` email language suggestions, and fixed employee name column widths (`col-emp`), alignment, and non-shrinking avatars across desktop tables and mobile cards.

## 1.7.6 — 2026-12-11

- **Browser UI & Timezone Fixes (`public/integrations.js`, `tests/browser-settings.mjs`):**
  - Normalized SQL UTC timestamps (`YYYY-MM-DD HH:MM:SS`) in `parseUtcTimestampMs` inside `public/integrations.js` so Nextcloud Login Flow v2 no longer immediately expires in timezones east of UTC (such as `UTC+4` / `UTC+3`).
  - Updated `tests/browser-settings.mjs` assertions to validate v1.7.5 gender-based local SVG default avatars (`/avatar-neutral.svg` restoration on photo removal) and read-only role/HR restrictions alongside profile gender/language selectors.
- **CI Test Reliability (`tests/security-v132.test.mjs`):**
  - Replaced a fixed `300ms` sleep after concurrent background password-reset emails with `waitFor(...)` polling before asserting the hourly rate limit stops the 4th request, eliminating CPU-contention flakes in parallel CI test runs.

## 1.7.5 — 2026-12-11

- **Critical Production v1.7.0 Upgrade & Schema Compatibility Fix (`src/mysql-schema.mjs`, `src/web-push.mjs`, `src/integrations-google.mjs`):**
  - Fixed `boot_auto_rollback — MySQL error 1364: Field 'mysql_password_enc' doesn't have a default value` when upgrading configured `v1.7.0` MySQL/MariaDB schemas in strict SQL mode.
  - Replaced partial `INSERT INTO system_settings ... ON DUPLICATE KEY UPDATE` calls during startup (`ensureVapidKeys`, `syncSystemSettingsFromLiveConfig`) and central Google setup with singleton-row existence checks (`ensureSystemSettingsRow`) plus targeted `UPDATE` statements so existing `mysql_password_enc` credentials are never overwritten or validated as missing insert fields.
  - Added non-destructive `reconcileMysqlColumns(db, 'system_settings', SYSTEM_SETTINGS_COLUMN_SPECS)` in `upgradeMysqlSchema` so pre-existing strict `TEXT NOT NULL` columns safely relax to `TEXT NULL` while preserving all stored credentials and settings across upgrades.

- **Task Attachments on Assignment & Completed Tasks Archive (`src/routes.mjs`, `src/storage.mjs`, `src/storage-routes.mjs`, `public/app.js`, `public/integrations.js`, `public/app.css`, `public/i18n.js`):**
  - Added multi-source attachment staging directly inside task creation and editing forms (local files, platform files, Nextcloud, Google Drive) with previews, removal, quota checks, and unified assignment notifications listing attached files.
  - Added the dedicated **Completed Tasks Archive** (`#archive`) with filters (employee, project, department, date range), search, preserved full history/attachments/comments, and authorized manager/admin reopen workflow.

- **Employee Registration, Welcome Emails (`HY`/`RU`/`EN`), Gender Avatars & Searchable ISO 3166 Flags (`src/welcome-email.mjs`, `src/countries.mjs`, `src/mail.mjs`, `src/config.mjs`, `public/countries-flags.js`, `public/avatar-*.svg`):**
  - Implemented predefined responsive HTML + plain-text welcome email templates in Armenian (`hy`), Russian (`ru`), and English (`en`) automatically triggered upon employee registration with mandatory first-login password change, delivery status tracking, failure preservation, and `Resend Invitation` with fresh temporary password generation (zero plaintext password storage).
  - Extended SMTP support for `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` (TLS 465 / STARTTLS 587), `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM_EMAIL`, and `SMTP_FROM_NAME`, plus Super Admin SMTP verification and test-email controls; missing/partial SMTP settings never block startup or trigger Setup Mode.
  - Added `gender` (`male`/`female`/`unspecified`), `nationality` (ISO 3166-1 searchable selector with locally stored SVG flags and language auto-suggestion), `preferred_language`, and automatic gender-based offline SVG avatars across profiles, directory, projects, tasks, comments, discussions, pickers, and chat participants.

## 1.7.4 — 2026-12-11

- **Setup Mode & Encrypted Data Detection Fix (`src/setup.mjs`, `src/app.mjs`, `src/web-push.mjs`, `.github/workflows/ci.yml`):**
  - Fixed `hasEncryptedRecords()` querying nonexistent `files.deleted_at` column (replaced with `files.status = 'active'`) and isolated each table count so optional schema queries cannot suppress detection of existing encrypted PII, 2FA, or integration records.
  - Prevented `ensureVapidKeys()` and `hydrateCentralGoogleConfig()` from running during Setup Mode recovery when `DATA_ENCRYPTION_KEY` is still a placeholder, and guarded re-read decryption in `src/web-push.mjs` so key mismatches never abort Setup Mode boot.
  - Disabled CI matrix `fail-fast` in `.github/workflows/ci.yml` so all four supported Node.js versions (`22.13.0`, `22.23.5`, `22`, `24`) report independent test results.
  - Includes all `1.7.1`–`1.7.3` updates below.

## 1.7.3 — 2026-12-11

- **Release Integrity Verification Fix (`scripts/build.mjs`):**
  - Preserved strict byte-for-byte `public/` → `dist/public/` copying during release builds so `lib/recovery.mjs` (`verifyInstalled`) validates every deployed release cleanly (runtime PWA version/build stamping for `manifest.webmanifest`, `sw.js`, and `index.html` continues dynamically in `src/http.mjs`).
  - Includes all `1.7.1` & `1.7.2` updates below (PWA Web Push & auto-updates, responsive layout & mobile Nextcloud Chat, Permanent System Configuration dashboard, redesigned Security dashboard, and MySQL → SQLite backup nullability hardening).

## 1.7.2 — 2026-12-11

- **MySQL → SQLite Encrypted Backup Fix (`src/sqlite-backup.mjs`):**
  - Fixed `NOT NULL constraint failed: system_settings.mysql_password_enc` during encrypted SQLite recovery exports when `system_settings` row `id=1` is synchronized on startup or contains nullable MySQL `TEXT`/`MEDIUMTEXT` fields (`mysql_password_enc`, `mysql_ssl_ca`, `last_migration_summary`, `projects.description`, `tasks.description`, `tasks.approval_note`).
  - Added automatic schema-default fallback for `NULL` MySQL cells targeting `NOT NULL` SQLite snapshot columns so backups stay lossless across all 42 tables.
  - Includes all `1.7.1` features below (PWA Web Push & automatic updates, responsive layout & mobile Nextcloud Chat, Permanent System Configuration dashboard, and redesigned Security dashboard).

## 1.7.1 — 2026-12-11

- **PWA Web Push Notifications & Automatic Version Updates (`src/web-push.mjs`, `src/mysql-schema.mjs`, `src/sqlite-backup.mjs`, `src/routes.mjs`, `src/discussion-routes.mjs`, `src/http.mjs`, `scripts/build.mjs`, `public/sw.js`, `public/manifest.webmanifest`, `public/maintenance.js`, `public/app.js`):**
  - Implemented zero-dependency RFC 8291 (`aes128gcm`) + RFC 8292 (VAPID ES256) Web Push delivery with persistent encrypted VAPID keys in MySQL `system_settings`, per-device `push_subscriptions` storage, SSRF protection, automatic expired-endpoint pruning, and `/api/v1/push/*` endpoints.
  - Wired Web Push delivery across task assignments, updates, approvals, comments, RBAC-verified task `@mentions`, and project suggestions/discussions with deterministic deduplication tags, PNG notification icons, preference checks, and `#task/<id>` & `#project/<id>/discussions/<discussionId>` deep linking.
  - Synchronized PWA version across `manifest.webmanifest`, byte-stamped `/sw.js`, `<meta name="app-version">` / `<meta name="app-build">`, `/api/v1/health`, and `scripts/build.mjs`; fixed Service Worker `fetch` navigation handling, safe outdated-cache cleanup, automatic update detection (including legacy pre-meta installed PWAs), and preservation of sessions, preferences, and push subscriptions across updates.
- **Global Responsive Layout & Mobile Nextcloud Chat (`public/app.css`, `public/app.js`, `public/integrations.js`, `public/index.html`):**
  - Replaced hardcoded Chat `calc(100dvh - ...)` heights with a unified flex-column layout and CSS custom-property spacing tokens across all pages, eliminating footer overlap, double scrollbars, compact-mode mobile dock collisions, centered-mode alignment mismatches, and horizontal overflow.
  - Added Nextcloud Talk **Chat** directly to the mobile bottom navigation dock with live unread counters across dock, mobile drawer, and desktop sidebar (`syncUnreadSummary`).
  - Implemented dedicated two-view mobile Chat (conversation list `#chat` and selected thread `#chat/<roomToken>` with sticky `← Чаты` back button and browser/hardware Back support) plus `visualViewport` virtual keyboard handling so the message composer stays accessible while typing.
- **Permanent System Configuration Dashboard (`src/config.mjs`, `src/mysql-schema.mjs`, `src/app.mjs`, `src/setup.mjs`, `src/routes.mjs`, `public/app.js`):**
  - Replaced the default editable setup/migration form with a read-only **System Status Dashboard** (MySQL connection, initialization status, schema version, locked configuration status, encryption status, backup status, and application version) with password-free connection testing and an exclusive Super Admin **Edit Configuration** mode requiring password confirmation only when applying changes.
  - Removed legacy SQLite → MySQL migration prompts and `smarttech.db` checkboxes from normal administration after MySQL cutover, automatically recognized initialized MySQL databases on startup without reactivating Setup Mode, and restricted legacy SQLite import strictly to authorized recovery operations.
- **Redesigned Security Dashboard & Backup Retention View (`src/backup.mjs`, `src/app.mjs`, `src/routes.mjs`, `public/app.js`, `public/app.css`, `public/i18n.js`):**
  - Displayed only the latest 4 successful and verified weekly encrypted SQLite backups by default with last/next 7-day schedule status and expandable **Backup History** for older, pre-update, and recovery backups; ensured replacement-first 4-week rolling retention and post-startup weekly schedule checks.
  - Replaced the 40-row raw audit dump on the Security overview with a focused **Security Incidents** panel (failed logins, lockouts, suspicious auth, MFA failures, unauthorized access, critical errors, or clean **No security issues detected.** state) plus a **Detailed Audit Logs** view (`#security/audit`) with search, category/severity/status filters, and pagination while preserving all audit records.
  - Complete RU/EN/AM translations across all updated views.

## 1.7.0 — 2026-12-11

- **Project Suggestions & Discussions (`src/discussion-routes.mjs`, `src/mysql-schema.mjs`, `migrations/013_project_discussions.sql`, `src/sqlite-backup.mjs`, `src/storage.mjs`, `public/app.js`):**
  - New **Suggestions & Discussions** tab on every project page. Project participants create suggestions and discussion topics, reply, mention project colleagues and attach their own uploaded files (up to 10 per message).
  - Suggestion statuses **Pending → Under review → Accepted / Rejected → Implemented**, managed by administrators, the project owner and `lead` members (with an optional decision note); discussions can be closed and reopened.
  - Accepted suggestions convert into a project task in one step (requires `tasks_manage`); the suggestion links to the created task.
  - Append-only history (`project_discussion_events`): authors, timestamps, replies and every status change are preserved; events go to the audit log and to notifications (`discussion_new`, `discussion_reply`, `discussion_mention`, `suggestion_status`).
  - Strict server-side access: `canAccessProject` on every route; only active employees with project access can be mentioned; only the author's own active files can be attached; attached files become downloadable for project participants.
  - Schema **v013** (additive): `project_discussions`, `project_discussion_replies`, `project_discussion_attachments`, `project_discussion_events` in MySQL/MariaDB, created automatically at start-up on existing installations; included in encrypted SQLite recovery snapshots. No existing table or row is changed.
- **Help Center (`public/info.js`, `public/app.js`):** searchable, role-aware help for projects, tasks, approvals, discussions, time tracking, files, notifications, Nextcloud, Google Drive, account settings, security and administration; contextual **?** button in every page header; available in the sidebar, the mobile menu and before sign-in.
- **Security Information** page describing the implemented account protection, 2FA policy, sessions and trusted devices, encryption and incident reporting (no configuration or secrets are exposed).
- **Legal pages:** Privacy Policy, Terms of Use and Copyright Information; footer `© <current year> Smart Tech LLC. All rights reserved.` with the installed application version read from `/api/health`.
- Full RU/EN/AM translations, light/dark themes, desktop, mobile and PWA layouts for all new screens.
## 1.6.2 — 2026-12-11

- **Redesigned Enterprise Mobile Navigation Menu (`public/app.js`, `public/app.css`, `public/i18n.js`, `public/integrations.js`):**
  - Replaced the crowded 2-column mobile sheet button grid with a structured vertical enterprise drawer organized into **Workspace**, **Projects & Tasks**, **Files & Communication**, **Administration**, and a clearly separated **Settings & Logout** sticky footer.
  - Added a top user profile card (avatar, full name, role pill, subtitle), consistent SVG icons, active-page highlights, live unread/task/update counters (including dock badge sync), smooth slide/fade open and close animations with `prefers-reduced-motion` support, dark/light theme parity, small-device layout polish, and full RU/EN/AM translations while preserving all RBAC permissions.
- **Centralized Google Drive & Google Picker Integration (`src/mysql-schema.mjs`, `src/sqlite-backup.mjs`, `src/integrations-google.mjs`, `src/integrations-routes.mjs`, `src/routes.mjs`, `src/http.mjs`, `public/integrations.js`, `public/app.js`, `public/i18n.js`):**
  - Moved Google OAuth & Google Picker configuration to a one-time **Super Admin** central settings card (`GET/PUT /api/v1/admin/integrations/google/config`), stored AES-256-GCM encrypted in MySQL `system_settings` (synced to `shared/.env` and preserved in encrypted SQLite recovery backups across updates, restarts, and rollbacks); employees never create API keys or Client IDs.
  - Added read-only **Shared Company Drives** (`GET /api/integrations/google/drives`) and **Shared with me** support in both Google Picker (`Feature.SUPPORT_DRIVES`) and the built-in browser.
  - Added **Attach from Google Drive** across **tasks**, **projects**, **comments**, and **documents** (`external_file_links`, `GET/POST/DELETE /api/v1/integrations/google/attachments`), storing strictly read-only file references without copying, modifying, deleting, or changing Google Drive permissions.
- **Direct Nextcloud Login Flow v2 (`src/config.mjs`, `src/integrations-routes.mjs`, `public/integrations.js`, `.env.example`):**
  - Removed manual Nextcloud password entry and `POST /api/v1/integrations/nextcloud/app-password`; clicking **Connect Nextcloud** immediately starts official Nextcloud Login Flow v2 and automatically returns to SmartTech PM upon confirmation.

## 1.6.1 — 2026-12-10

- Fixed `tests/mysql-dual-ci.mjs` password hash assertion for Node.js 22.23.5 (`scrypt2$`) alongside Node.js 24+ (`$argon2id$`) so `mysql-staging` and automated GitHub Release publishing succeed cleanly across all supported Node runtimes alongside the `v1.6.0` Single-Database MySQL/MariaDB architecture below.

## 1.6.0 — 2026-12-10

- **Single-Database MySQL/MariaDB Live Architecture (`src/mysql-schema.mjs`, `src/mysql-db.mjs`, `src/app.mjs`, `src/setup.mjs`, `src/routes.mjs`, `app.js`):**
  - Consolidated all live application state (users, sessions, MFA, RBAC, system settings, encrypted PII, projects, tasks, checklists, two-stage approvals, work logs, notifications, preferences, avatars, files/quotas, Nextcloud/Google integrations, audit logs, and backup history) into unified InnoDB MySQL/MariaDB schema `012` (38 tables) and removed Dual Database / live SQLite selection (`src/dual-db.mjs` retired).
  - Enforced permanent one-time database configuration lock (`SETUP_LOCKED=1` in `shared/.env` and `system_settings.setup_locked`) preserved across updates, restarts, deployments, and rollbacks; configuration changes now require explicit Super Admin confirmation and current password verification.
  - Enforced fail-closed HTTP `503 DATABASE_UNAVAILABLE` during MySQL outages without silently falling back to an empty SQLite database, while keeping `shared/operations.db` isolated for deployment/recovery tracking without circular dependencies.
- **SQLite (`smarttech.db`) Exclusive Recovery Backup & Weekly Retention Architecture (`src/sqlite-backup.mjs`, `src/backup.mjs`, `scripts/backup.mjs`, `scripts/cleanup.mjs`, `lib/deployment.mjs`):**
  - Repurposed standalone SQLite (`smarttech.db` inside gzip-compressed AES-256-GCM `.db.gz.enc` bundles) exclusively as the MySQL/MariaDB recovery backup format with `PRAGMA integrity_check` + `foreign_key_check` + SHA-256 verification.
  - Implemented automatic verified `pre_update` backup before every update (retained through at least the next completed update), automatic 7-day weekly backup cadence with 28-day / 4-latest verified backup retention, replacement-first pruning, and Super Admin transactional restore (`POST /api/v1/admin/backups/restore` with `pre_restore` safety backup and newer-employee guard).
- **Idempotent Transactional SQLite-to-MySQL Migration Tool (`src/mysql-migrate.mjs`, `scripts/migrate-sqlite-to-mysql.mjs`, `POST /api/v1/setup/migrate-sqlite`):**
  - Added CLI and Admin Setup Wizard migration workflow with `--dry-run`, duplicate and conflict detection (`fail`, `skip`, `overwrite`), SHA-256 readback verification, and legacy `!auth-in-control-db` password hash upgrade support.
- **Security & Upgrade Hardening (`src/routes.mjs`, `src/mysql-schema.mjs`, `src/setup.mjs`):**
  - Verified `verifyPassword(...).valid` on Super Admin current-password confirmation guards (`POST /api/setup/save` and `POST /api/admin/backups/restore`), validated `DATA_ENCRYPTION_KEY` against existing encrypted MySQL records during Setup recovery, and preserved the `errno 1005/150` non-FK fallback for `task_checklist_items` in `upgradeMysqlSchema()`.

## 1.5.8 — 2026-12-10

- **Per-User MB Storage Quota in Team Editor (`src/storage-routes.mjs`, `public/app.js`, `public/i18n.js`):**
  - Added **Storage quota (MB)** (`maxStorageMb`) input and quick-select MB/GB preset chips (`50 МБ`–`5 ГБ` + default reset) directly inside the **Edit / New Employee** dialog for Admins / Super Admins, backed by `GET /api/admin/storage/quotas/:userId` and non-destructive partial updates on `PUT /api/admin/storage/quotas/:userId`.
- **Stacked Top-Bar Language Cycler (`public/index.html`, `public/app.css`, `public/i18n.js`, `public/app.js`):**
  - Stacked the three language flag SVG buttons (`EN`, `AM`, `RU`) into a single compact slot in `#languageSwitcher` so clicking cycles through the flag SVGs and switches the interface language immediately across RU/EN/AM.

## 1.5.7 — 2026-12-10

- **Locked Nextcloud Server & PM Login Sync (`src/config.mjs`, `src/integrations-routes.mjs`, `public/integrations.js`, `.env.example`):**
  - Fixed the company Nextcloud server URL to `https://smartcloud.royalarm.uk/` by default (`NEXTCLOUD_BASE_URL` / `NEXTCLOUD_ALLOWED_HOSTS`), rendered read-only in **Settings → Integrations** and strictly enforced server-side (`NEXTCLOUD_URL_LOCKED`).
  - Locked each employee's Nextcloud username/login to their signed-in Smart Tech PM account login (`user.email`), rendered read-only in the UI and enforced server-side for both password login (`NEXTCLOUD_LOGIN_LOCKED`) and Login Flow v2 (`NEXTCLOUD_LOGIN_MISMATCH`), leaving only password entry and Sign In interactive.
- **Employee Name Editing (`src/routes.mjs`, `public/app.js`, `public/i18n.js`):**
  - Enabled employees to update their own first and last name (`firstName` / `lastName` / `name`) in **Settings → Profile** via `PUT /api/employees/me` (synchronized across SQLite control DB and Dual-DB MySQL/MariaDB `users`), refreshing sidebar, mobile navigation, top-bar profile button, and initials live while keeping job title, role, email, permissions, and HR/salary fields protected.
- **Brand Identity & App Icons (`public/logo.svg`, `public/index.html`, `public/app.css`, `public/icon-*.png`, `public/apple-touch-icon.png`, `mobile/app.json`, `mobile/assets/*.png`):**
  - Updated the Smart Tech PM cobalt/cyan logo across the web SVG, animated login screen, PWA/iOS icons, and Android/iOS Expo adaptive icon assets (`#2563eb`).

## 1.5.6 — 2026-12-10

- **Nextcloud Talk (Exclusive Chat), Nextcloud Files & Read-Only Google Drive (`migrations/011_user_integrations.sql`, `src/integrations-*.mjs`, `public/integrations.js`):**
  - Added independent per-employee connections in **Settings → Integrations** via official Nextcloud Login Flow v2 (plus optional App Password) and Google OAuth 2.0 PKCE (`S256`) with AES-256-GCM per-user AAD encrypted token storage.
  - Added `#chat` powered exclusively by Nextcloud Talk (zero local chat messaging database; historical task `comments` untouched) supporting authorized rooms, paginated history, replies, Nextcloud attachments, read markers, incremental sync, and a clean connect prompt when disconnected or during upstream outages.
  - Added Nextcloud Files browsing, WebDAV search, sandboxed preview/download, and Talk room sharing (`shareType=10`, read-only permissions, no public links or server copies), plus strictly read-only Google Drive browsing, search, optional Google Picker, preview modal, and link sharing into Talk.
- **Brand Identity & Responsive UI/UX (`public/logo.svg`, `public/index.html`, `public/app.js`, `public/app.css`, `public/i18n.js`, `mobile/app.json`, `mobile/assets/`):**
  - Updated the Web, Login, PWA, iOS, and Android logo/icons to the interlocking midnight-blue & cyan/white ribbon mark, added a collapsible desktop sidebar, hideable top bar with inline SVG language flags & profile shortcut, centered mobile dock, responsive mobile card-tables, refined desktop/mobile Settings layout, and hidden notifications status banner when already active.

## 1.5.5 — 2026-12-10

- **MariaDB 10.11 / Schema v009 Login & Database Upgrade Resilience (`src/mysql-schema.mjs`, `src/dual-db.mjs`, `src/rbac.mjs`, `src/routes.mjs`, `public/app.js`):**
  - Prevented post-login `GET /api/v1/state` HTTP 500 lockouts by adding backward-compatible fallback queries in `rbac.mjs` and `routes.mjs` when an existing `009` MySQL/MariaDB database has not yet applied `010` columns/tables, and expanded `super_admin` recovery mode to surface any workspace MySQL/MariaDB schema error cleanly inside Admin Panel instead of failing login.
  - Made `upgradeMysqlWorkspace()` (`009 → 010`) resilient on MariaDB 10.11+: switched `approval_note` from inline `VARCHAR(1000)` to `TEXT DEFAULT NULL` to avoid InnoDB row-size limits, added non-FK fallback for `task_checklist_items` on errno 150/1005, skipped startup `foreignKeyErrors()` audit during live automatic schema upgrades, verified actual column/table presence even after partial runs, and exposed `schemaError` in `dualDb` diagnostics without locking retry state on failure.

## 1.5.4 — 2026-12-10

- Fixed `tests/mysql-dual-ci.mjs` variable references (`projId`/`mgrId` -> `projNew.json.id`/`1`) and added end-to-end MySQL 8.4 `/api/state` verification for the Bitrix-style ticketing/checklist two-stage approval pipeline so CI `mysql-staging` and GitHub Release publishing complete cleanly alongside `v1.5.3` changes below.

## 1.5.3 — 2026-12-10

- **Office Ticketing, Checklists & Two-Stage Approval Workflow (`migrations/010_task_approvals_and_checklists.sql`, `src/routes.mjs`, `src/rbac.mjs`, `public/app.js`, `mobile/App.js`):**
  - Added Bitrix-style **Task/Ticket Mode** (`workflowType`: `task` / `ticket`, `#TK-<id>`), interactive **Task Checklists** (`task_checklist_items` + progress counters synced in SQLite and MySQL/MariaDB), and a strict 2-stage **Employee/Author → Manager Checklist Approval → Director Final Approval** pipeline (`POST /api/tasks/:id/approval`).
  - Added instant **«+ Заявка»** modal with initial checklist builder & submit toggle, **«Ждут меня»** board filter tab, visual 3-step stepper inside task cards, return-for-revision feedback, audit logging, task notifications, EN/AM/RU translations, and mobile 1-tap approval actions.
- **cPanel User Disk Quota (`src/storage.mjs`):** Added `readLinuxUserQuota()` / `parseLinuxQuotaOutput()` so cPanel/CloudLinux accounts automatically display their actual account disk quota rather than server-wide partition usage when `HOSTING_DISK_QUOTA_BYTES` is unset.
- **Setup & MySQL Migration Hardening (`src/setup.mjs`, `src/dual-db.mjs`, `src/mysql-schema.mjs`):** Pre-validates `.env` configuration before disk writes, rolls back failed MySQL setup/migrations cleanly without corrupting session state, translates MySQL errors to explicit `4xx`/`503` responses, normalizes ISO timestamps to MySQL `DATETIME`, and topologically orders self-referencing folders.

## 1.5.2 — 2026-12-10

- Preserves v1.5.1 project task buttons on desktop and phones.
- Shows a compact version list on the Updates page, with links to GitHub release tags instead of long release notes.
- Removes the mobile-app QR/install dialog and its navigation buttons; 2FA QR enrollment remains available.
- Prevents narrow mobile headings from splitting words. The Files page shows personal storage quotas without presenting the server's disk capacity as the user's allowance.
- Adds a shared maintenance pause for install/sync/rollback operations: new application requests are blocked while existing requests drain, and clients show translated progress with a minimum one-minute pause. Longer updates stay paused until completion and health verification.
- Adds fresh asset fingerprints, no-store responses and network-only PWA shell loading; open clients reload after a verified update. The overlay is available to clients after they first load this version; already-open older clients do not contain the new UI code.
- Includes focused maintenance tests. Production deployment and production health are not asserted by this release.

## 1.5.1 — 2026-12-10

- **Projects:** each project row has a «Задачи» button (and the done/total count is a link) that opens the task board filtered to that project. On phones the button also sits under the project name, so it is reachable without scrolling the table sideways. Shown only to users who can open the board. Regression check in `tests/browser-mobile-ui.mjs` (desktop and iPhone).

## 1.5.0 — 2026-12-10

Personal settings for every employee and voluntary 2FA. Database schema 9 adds two tables (`migrations/009_user_settings.sql`; MySQL/MariaDB workspaces get them automatically on the first connection after the update). Existing data, keys and 2FA enrolments are kept; rolling back to 1.4.9 keeps all data (the new tables are ignored there).

- **2FA / TOTP:** mandatory enrolment right after sign-in now applies only to Super Admin and Admin. HR, managers and employees can turn 2FA on (and off) themselves under Settings → Security. Accounts that already use 2FA keep it: every sign-in still asks for the code. The security overview counts only Super Admin/Admin accounts without 2FA.
- **Settings section** (sidebar «⚙ Настройки», phone menu), one page with sections on desktop and a swipeable section strip on phones:
  - Profile: profile photo upload, replacement and removal (PNG/JPEG/WebP, cropped to 256×256 in the browser, stored server-side, shown in the menu, task cards and team lists; SVG and other formats are refused); personal phone, emergency contact and address. Name, job title, role and permissions remain read-only (managed by administrators/HR).
  - Security and 2FA: password change, 2FA setup/replacement/disable (disable only where 2FA is not mandatory), active sessions, sign out everywhere.
  - Appearance: light, dark or system theme (follows the device), six accent colours, normal or compact density.
  - Language and layout: interface language, start page after sign-in, full-width or centred page.
  - Overview: show/hide key figures, projects, deadlines and team load; "only my tasks" for figures and deadlines.
  - Notifications: task notifications, new assignments, task changes, browser permission.
  - Workspace: default task board filter (all / mine), default project status filter, default hours for new time entries.
- **Saved per account:** settings are stored on the server (`GET/PUT /api/me/preferences`, strictly validated, own account only) and applied on every device after sign-in; the quick theme and language controls in the toolbar save there too. Profile photos: `PUT/DELETE /api/me/avatar`, `GET /api/users/:id/avatar` (signed-in users, `nosniff`, sandbox CSP). Settings and photo versions arrive with `/api/state` without extra queries.
- **Fixes:** the profile window opened as a long modal mixing profile, 2FA and sessions; it is replaced by the Settings page. The Overview page has a "Customize" shortcut.
- Tests: `tests/personal-settings.test.mjs` (2FA policy per role, settings validation and isolation, photo upload/limits/serving), `tests/browser-settings.mjs` (phone and desktop, every section, persistence across devices; CI job `browser`), MySQL checks in `tests/mysql-dual-ci.mjs`.
## 1.4.9 — 2026-12-10

UI/UX and functional audit on phones (iPhone 13, Pixel 7, 360 px), tablet and desktop (1280, 1366, 1920) for all roles, every section, dialogs and the mobile menu, in real Chromium. No redesign, schema or API changes; data and keys are kept. Regression test: `tests/browser-mobile-ui.mjs` (runs in CI job `browser`; every check fails on v1.4.8).

- **PWA installation (Android, iOS):** the manifest had only an SVG icon with the combined purpose `any maskable`, and iOS had no `apple-touch-icon` (Safari cannot use SVG), so the home-screen icon was a page screenshot. Added PNG icons 192/512, a separate maskable 512 icon, `apple-touch-icon` 180 and the iOS web-app meta tags; `viewport-fit=cover` with safe-area insets keeps the toolbar, content and dock clear of the notch and home indicator.
- **Install hint on iPhone:** iOS has no install prompt, but the button said to use the browser menu. It now explains Safari → Share → Add to Home Screen (Android and desktop texts kept; EN/AM translations added).
- **Mobile login:** fields used 12–13 px text, so iOS Safari zoomed the page on focus; inputs are 16 px on phones and touch screens. E-mail field: no auto-capitalisation/autocorrect; 2FA code opens the numeric keypad.
- **Session on phones:** state, notifications and session validity are refreshed as soon as the app returns to the foreground (also after a back/forward-cache restore); background timers are suspended on phones, so data could stay stale for long and an expired session showed only on the next action.
- **Stale page content:** while a section loaded, the previous section's content stayed under the new header (e.g. the setup form under "Updates"); a loading state is shown instead.
- **Read-only task card:** opened scrolled to the comment box (first enabled field), hiding the title; it now opens at the top.
- **Files:** "Free (x%)" showed the used percentage (an empty quota read "Free (0%)").
- **Phone layout:** stat tiles two per row instead of one screen-high tile each; tables keep readable columns and scroll inside their panel instead of breaking dates and names into one word per line; filters and panel toolbars are aligned full-width; the task board shows one column per screen with swipe snapping; avatar initials fit their circle; larger checkboxes and table links on touch screens.
- **Icons:** the admin-area mobile dock showed the same icon for every section; the "enable task notifications" button used the same bell as the notification centre next to it and now has its own bell-plus icon.
## 1.4.8 — 2026-12-09

Maintenance release after a full audit of v1.4.7. No schema changes, UI redesign or new runtime dependencies; existing data, encryption keys and cPanel/Passenger layout are kept.

- **In-app update — needless reinstall (`lib/autoupdate.mjs`):** "cPanel Git + Release sync" on an installation without a release pointer (`active.json`, e.g. a Git-only checkout) treated the running version as `0.0.0` and downloaded and reinstalled the current release on every sync, even though the job reported "current version". The install now runs only when the release is newer than the running code and the activated release. Regression test: `tests/audit-v148.test.mjs`.
- **Updates page — operations DB held open (`src/routes.mjs`):** `GET /api/system` kept `operations.db` open while it inspected the Git checkout (a `git` subprocess). The database is now closed first, so polling the Updates page no longer holds the file during worker runs or shutdown (seen as `EBUSY` on Windows).
- **Mobile build dependencies (`mobile/package.json`):** `glob` and `minimatch` pulled in by the Expo CLI are pinned to fixed versions (npm `overrides`), closing the moderate `minimatch`/`glob` advisories; the Android and iOS bundles still export. The remaining `zod` advisory in `@expo/cli` is build-time only and needs a later Expo major upgrade.
- **CI (`.github/workflows/ci.yml`):** `actions/checkout` and `actions/setup-node` moved to v5 (Node 24 runtime); GitHub deprecated the Node 20 based v4 actions.
- **Browser regression test stability (`tests/browser-regressions.mjs`):** fixed delays replaced by waits for the real state, and an intercepted `/api/v1/system` request still in flight when the browser context closes no longer crashes the run.
- **Documentation (`docs/deployment/BACKUP_RECOVERY.md`):** states that encrypted backups cover the SQLite control database only; the MySQL/MariaDB workspace and uploaded files must be covered by hosting backups.

## 1.4.7 — 2026-12-09

Fixes for the independent QA audit of v1.4.6 (`docs/qa`, issues QA-01…QA-17). No new features, schema changes or UI redesign; existing data and encryption keys are kept. Regression tests: `tests/bug-audit.test.mjs` (server), `tests/browser-regressions.mjs` and `tests/browser-navigation.mjs` (browser, now run in CI job `browser`), MySQL 8.4 checks in `tests/mysql-dual-ci.mjs`.

**Upgrade note:** a Setup Token created by v1.3.11–v1.4.6 was also printed to the application log and is now treated as exposed. It is no longer accepted and is replaced automatically at the next Setup Mode start; read the new value from `shared/.setup-token`. Consider clearing old Passenger `stderr.log` files that contain `[SETUP MODE]` lines.

- **Security — Setup Token in logs (QA-03, `src/app.mjs`, `src/setup.mjs`, `scripts/setup-access.mjs`):** the token (sufficient to reset the Super Admin in Setup Mode) is no longer written to logs or echoed by `setup-access`; legacy tokens are invalidated and rotated.
- **Security — MySQL password disclosure (QA-04, `src/dual-db.mjs`, `src/routes.mjs`, `src/setup.mjs`):** the stored MySQL password was reused when host, port or user changed in the setup forms without re-entering it, so a rogue server could request caching_sha2 full authentication and receive it. It is now reused only for the same host, port and user.
- **Authorization — HR self-service (QA-01, `src/routes.mjs`):** an HR user could change their own HR record, including salary. Own personal contacts stay editable through `PUT /api/employees/me`.
- **Authorization — HR documents (QA-02, `src/files.mjs`):** HR could upload/delete HR and personal documents of a Super Admin and file HR documents about themselves; document rules now follow the HR profile rules.
- **Session race (QA-05, `public/app.js`):** a late 401 (or state) response of a request sent by an ended session signed out / overwrote the next user in the same tab. Responses of older sessions are now ignored; notification state is reset at logout.
- **Notifications (QA-06, QA-10, QA-12, QA-16, QA-17):** denied browser permission is reported as a warning instead of "enabled"; `GET /api/notifications?limit=abc|2.5` returned HTTP 500; `POST /api/notifications/read` with a huge id list returned 500 (now 400 above 500 ids); the last seen notification id is stored per user; the bell stays available without unread items.
- **PWA installation (QA-07, `public/app.js`):** clicking "install" or a download link no longer counts as an installation; only an accepted install prompt or the browser's `appinstalled` event does, and a new install offer from the browser clears a stale flag.
- **Time tracking (QA-09, `src/routes.mjs`):** project/task/person filters were applied after the 300-row limit, hiding older entries. Filters now run in SQL; invalid filter ids return 400.
- **Deployment — Git sync (QA-11, `lib/git.mjs`, `lib/autoupdate.mjs`):** after a fast-forward of a checkout that serves `dist/public`, web assets are rebuilt and the result is logged.
- **Performance — documents list (QA-13, `src/routes.mjs`):** filters run in SQL and access is evaluated once per scope/project/task instead of per document.
- **Accessibility & mobile (QA-08, QA-15, `public/app.js`):** the mobile menu sheet closes with Escape, keeps keyboard focus inside and returns it to the menu button (`aria-expanded`); the open section is always in the mobile dock; the encrypted backup action appears only in the Admin area, as on desktop.
- **Translations (QA-14, `public/app.js`, `public/i18n.js`):** remaining Russian labels on the Files and Updates pages are translated in EN/AM; the Setup page no longer suggests reading the token from the server console.
## 1.4.6 — 2026-12-09

- Separated the workspace from the Admin Panel, with an administration overview and a dedicated employee/access editor. The workspace team page is a directory.
- Unified navigation permissions, active menu state, hash history and fallback pages for Setup Mode, unavailable workspace databases and accounts without permitted sections.
- Fixed stale asynchronous page responses and errors replacing a newer page after navigation or logout.
- Made the desktop sidebar independently scrollable, wrapped long labels and header actions, and fixed sidebar CSS leaking into the mobile navigation dock.
- Added mobile section switching, quick install/notification controls and an offline indicator, with Armenian, English and Russian labels.
- Added an opt-in browser navigation regression script and an independent QA handoff in `docs/qa/CLAUDE_QA_PROMPT.txt`.
- This release does not include the separate uncommitted native-mobile, MySQL, Setup persistence or hosting-quota changes in the development workspace. Production deployment and production health are not verified by this release.

## 1.4.5 — 2026-12-09

- **Legacy cPanel Release Upgrade Fix (`lib/release.mjs`, `lib/recovery.mjs`, `tests/deployment.test.mjs`):**
  - Fixed `Error: Incomplete release` when upgrading existing cPanel installations (e.g. `v1.3.10` / `v1.3.12`) to `v1.4.x`: `verifyInstalled()` now validates already-installed/rollback releases against `baseRequired` + exact SHA-256 receipt integrity (`requireCurrentManifest: false`) instead of requiring files introduced in newer `v1.4.x` releases (`src/mysql-*.mjs`, `src/setup.mjs`, `scripts/setup-access.mjs`), while new incoming release installations still enforce the complete current manifest.

## 1.4.4 — 2026-12-09

- **Automatic Update Offers & One-Click/Auto-Install (`lib/operations.mjs`, `src/routes.mjs`, `public/app.js`, `public/index.html`):**
  - Enabled automatic update checking (`DEFAULT_AUTO_UPDATE.enabled = true`) out of the box and added `GET /api/v1/system/offer` checking GitHub Releases & Git status automatically.
  - Added prominent `#updateOfferBanner` prompt in the Web UI whenever a new release or commit is detected, with one-click **«Обновить сейчас»** and **«Включить автообновление»** (`autoInstall: true`).
- **Mobile App Installation (PWA + Download Links + QR) & Task Notifications (`migrations/008_notifications.sql`, `src/mysql-schema.mjs`, `src/routes.mjs`, `public/manifest.webmanifest`, `public/sw.js`, `public/app.js`, `mobile/App.js`):**
  - Added persistent `notification_preferences` and `notifications` tables (SQLite migration `008_notifications.sql` + MySQL `008` sync) triggered automatically on task assignment, participant updates, and task comments with strict Anti-IDOR scoping (`user_id = currentUser`).
  - Added `GET /api/v1/mobile/info` (supporting `ANDROID_DOWNLOAD_URL`, `IOS_DOWNLOAD_URL`, Store links, `/downloads/smarttech-pm.apk`, and installable Web/Mobile PWA `manifest.webmanifest` + `sw.js`).
  - Added Web **«📱 Мобильное приложение»** modal with QR code, download/PWA install, and notification activation + top header Notification Bell (`#notifBellBtn`) with browser OS push notifications.
  - Updated **Smart Tech PM Mobile (`mobile/App.js`, v1.2.0)** with **«🔔 Уведомления о задачах»** toggle, `Уведомления` inbox tab, live polling, vibration alerts, and mark-read actions.

## 1.4.3 — 2026-12-09

- **Complete EN / AM / RU UI Localization (`public/i18n.js`, `public/app.js`, `tests/i18n-ui.test.mjs`):**
  - Eliminated duplicate translation keys and separated `Роль` (Team column) from `Права` (File share permissions) cleanly across Russian, English, and Armenian.
  - Added full coverage and dynamic pattern translators for all Setup/Dual-DB messages, Storage/File MB metrics, unit labels (`Б`/`КБ`/`МБ`/`ГБ`/`ч`), session/backup/audit counts, and error/confirmation banners.
- **Matrix Login Backdrop & Night/Day Theme Polish (`public/matrix.js`, `public/index.html`, `public/app.css`, `scripts/build.mjs`):**
  - Added CSP-safe `<canvas id="loginMatrix">` digital rain backdrop behind translucent `.login-card` in both Night and Day themes, pausing automatically when `#login` is hidden or `prefers-reduced-motion: reduce` is enabled.
  - Improved Dark Night theme contrast (`--ok`, `--warn`, `--bad`, `<select><option>` styling, floating switcher backdrop) alongside Day Light clarity.
- **Simplified Employee File Transfer & MB Management (`public/app.js`, `public/app.css`):**
  - Added multi-file Drag & Drop upload zone (`#upDropZone`), live batch MB/GB progress bar, filename search filter, one-click colleague fast-share selector during upload (`#upShareTo`), and one-click share revocation (`×`) on shared file chips.
  - Added clear `МБ` quota readouts, user search (`#storageUserSearch`), and quick MB preset chips (`50 МБ`, `100 МБ`, `250 МБ`, `500 МБ`, `1 ГБ`, `2 ГБ`, `5 ГБ`) inside Admin Storage Settings and Per-User Quota dialogs.
- **Organized Documentation Layout (`docs/deployment/`, `docs/security/`):**
  - Moved deployment, recovery, database, storage, and security audit/contract Markdown docs cleanly into `docs/deployment/` and `docs/security/` while preserving `README.md`, `CHANGELOG.md`, and `SECURITY.md` at repository root with updated links.

## 1.4.2 — 2026-12-09

- **Granular Per-User Permissions & Regular User Mode (`migrations/007_user_permissions.sql`, `src/rbac.mjs`, `src/auth.mjs`, `src/routes.mjs`, `src/storage-routes.mjs`, `public/app.js`, `public/i18n.js`):**
  - Added `permissions_json` to `users` (synced cleanly to MySQL workspace DB) so Super Admin / Admin / HR can either restrict ordinary employees to only what they are permitted to open (e.g. hiding `Проекты`, `Команда`, `Учёт времени`, `Файлы`, or task/project creation) OR explicitly grant extra section/module permissions per individual user without full admin escalation.
  - Enforced backend authorization (`403 Forbidden`) across `/api/state`, `/api/projects*`, `/api/tasks`, `/api/work-logs*`, `/api/files*`, `/api/folders*`, `/api/admin/storage/dashboard`, and `/api/admin/audit-logs`/`backups`, plus anti-escalation checks preventing lower roles from granting permissions they do not hold or admin-only modules.
  - Added intuitive preset buttons (**По умолчанию для роли**, **Обычный сотрудник (минимум)**, **Только свои задачи**) and checkboxes in the Team user editor UI with full RU/EN/AM translations.
- **MySQL 8.4 End-to-End Fix (`src/mysql-schema.mjs`):**
  - Removed nonexistent `acknowledged_by` column from `storage_alerts` in MySQL DDL & `MIGRATION_SPECS`, fixed `backupFile` return property (`bk.filePath`), and added `permissions_json` column to MySQL `users` DDL & `MIGRATION_SPECS`.

## 1.4.1 — 2026-12-09

- **Web UI languages and appearance (`public/i18n.js`, `public/app.css`):**
  - Added English, Armenian, and Russian language selection with saved preference and locale-aware dates/numbers.
  - Added persistent day/night theme selection, defaulting to the operating system theme until changed.
- **cPanel Auto-Update Engine, Git Visibility & Immediate Background Execution (`src/routes.mjs`, `lib/git.mjs`, `lib/autoupdate.mjs`, `scripts/worker.mjs`):**
  - Fixed Admin Panel updates stalling in `queued`: `POST /api/system/:action` (`check`, `install`, `sync`, `backup`, `rollback`, `recover`) now immediately spawns detached fixed-argument `scripts/worker.mjs` under `worker-lock.db` mutual exclusion (never arbitrary shell execution).
  - Added Git repository inspection and safe fast-forward synchronization (`lib/git.mjs`) tracking `$HOME/repositories/smarttech-pm` (`branch`, `headSha`, `remoteSha`, `commitsAhead`, `latestTag`, `dirty`) alongside GitHub Releases in `GET /api/system` and Admin Panel (`Обновить через cPanel (Git + Релиз)`).
  - Fixed update timestamps & scheduling (`lib/operations.mjs`, `public/app.js`): normalized all SQLite `CURRENT_TIMESTAMP` job/log timestamps to ISO-8601 UTC (`...Z`), converted Admin Panel tables/logs/check times accurately into local timezone with UTC tooltip, added `checkedAt` tracking, and added configurable Auto-Update Schedule (`PUT /api/system/settings`: interval minutes, timezone-aware maintenance hour, Git sync toggle, self-heal toggle) respected by `cron`.
- **Automatic Self-Recovery & Boot Crash Protection (`app.js`, `lib/autoupdate.mjs`, `lib/deployment.mjs`):**
  - Hardened `health()` verification to probe both `/api/v1/health` and web UI `/` `< 500` so Passenger/SPA 500 errors fail health checks immediately and trigger automatic rollback.
  - Added startup boot self-recovery in `app.js`: if an updated release throws during boot/startup, `app.js` automatically restores the previous healthy release, logs a `boot_auto_rollback` recovery event, and serves HTTP 200 instead of Passenger HTTP 500.
  - Added watchdog HTTP 500 auto-rollback and automated corrupted-SQLite recovery from the newest verified AES-256-GCM `.db.gz.enc` backup (preserving corrupt forensics in `quarantine-*`, never overwriting healthy DBs).
- **Offline 2FA QR Code (`public/qr.js`, `public/app.js`):**
  - Added a zero-dependency ISO/IEC 18004 QR Code SVG encoder rendered completely client-side inside `renderMfaSetup` (mandatory 2FA enrolment and Account Security 2FA setup) so secret `otpauth://` URIs never leave the browser while remaining 100% compatible with strict CSP (`style-src 'self'`).
- **CI `mysql-staging` Fix (`tests/mysql-dual-ci.mjs`):**
  - Enrolled TOTP 2FA on Super Admin right after login before invoking protected `/api/v1/setup/*` endpoints under `NODE_ENV=production`.

## 1.4.0 — 2026-12-09

- **Dual Database Architecture (SQLite Control DB + MySQL/MariaDB Workspace DB):**
  - Split persistence cleanly between local SQLite `smarttech.db` (Super Admin & auth credentials, sessions, MFA, `system_settings`, security controls, audit logs, backups, updates) and MySQL/MariaDB (workspace employees, encrypted HR profiles, projects, project members, tasks, comments, `work_logs` work hours, documents, files, folders, shares, storage quotas).
  - Implemented zero-dependency pure-Node MySQL 8.x/9.x & MariaDB 10.2+/11.x wire client & worker-thread bridge (`src/mysql-wire.mjs`, `src/mysql-db.mjs`, `src/mysql-worker.mjs`, `src/mysql-schema.mjs`, `src/dual-db.mjs`) preserving full cPanel/CloudLinux/Passenger compatibility with zero external `node_modules` required.
  - Added encrypted MySQL credential storage (`mysql_password_enc` AES-256-GCM in SQLite `system_settings`, key kept separate in `shared/.env`; `DB_PASSWORD` & `ADMIN_PASSWORD` scrubbed from `.env`).
  - Added resilient MySQL outage handling: if MySQL/MariaDB is unavailable or uninitialized, `createApp` does not crash HTTP 500; Super Admin login, `/setup`, `/api/system/*`, backups, and audit logs continue operating through local SQLite while workspace APIs return controlled HTTP `503` (`WORKSPACE_DB_UNAVAILABLE`).
- **Independent Setup Wizard, Access Recovery & Work Hours (`work_logs`):**
  - Added `POST /api/setup/recover-access` + Setup Login recovery tab using `shared/.setup-token` for existing installs (`hasUsers: true`), plus CLI break-glass tool `scripts/setup-access.mjs` (`--reset-password`).
  - Added `POST /api/setup/mysql/initialize` & `POST /api/setup/mysql/migrate` for idempotent schema setup and zero-loss SQLite -> MySQL migration with row-count verification and post-setup lockdown.
  - Added Employee Work Hours (`work_logs` migration `006`, `/api/work-logs`, and UI tab) with strict RBAC and anti-IDOR.
  - Added live MySQL 8.4 end-to-end integration test (`tests/mysql-dual-ci.mjs`) to `mysql-staging` CI job and local wire/outage suite (`tests/dual-db.test.mjs`).

## 1.3.12 — 2026-12-09

- **Hosting / Passenger Integration Test & Release Verification:**
  - Updated `tests/passenger.sh` to verify that Apache/Phusion Passenger automatically generates `active.json` from a verified release instead of failing HTTP 500, and added end-to-end Setup Mode verification on Passenger (`/api/v1/health` HTTP 200 with `setupMode: true`, `/` -> `302 /setup`, `/setup` HTTP 200) when `shared/.env` and `active.json` are absent.

## 1.3.11 — 2026-12-09

- **Setup Mode & Zero-HTTP-500 Bootstrap (`app.js`, `src/config.mjs`, `src/setup.mjs`, `src/http.mjs`, `src/auth.mjs`, `src/routes.mjs`):**
  - When `$HOME/employees-app/shared/.env` is missing or contains placeholder/incomplete encryption or DB settings (`EXISTING_*`), the server starts cleanly in Setup Mode (defaulting `TRUST_PROXY=1` for Passenger/Apache) instead of crashing HTTP 500, serving `/api/v1/health` (`200`, `setupMode: true`), `/api/v1/setup/*`, and redirecting browser requests to `/setup`.
  - If `active.json` (and `shared/active.json`) is missing, `app.js` automatically detects the newest verified release inside `releases/`, generates `active.json` (`0600`), and boots without downtime; `deploy.sh` and `recover.sh` also write/update `active.json` safely even while `.env` keys are pending.
  - Added Admin Panel **System & Database Setup (`#setup`)** UI with domain (`APP_URL`), Admin credentials, `DB_TYPE` (`sqlite` / `mysql` with live zero-dependency MySQL/SQLite **Test Connection** via `src/mysql-probe.mjs`), encrypted DB data protection (verifies supplied original `DATA_ENCRYPTION_KEY` against existing `enc:v1:...` rows before saving), auto-generation of distinct 64-hex keys (`AUTH_TOKEN_SECRET`, `DATA_ENCRYPTION_KEY`, `BACKUP_ENCRYPTION_KEY`), atomic `shared/.env` (`0600`) creation, SQLite migrations, and automatic Passenger restart (`tmp/restart.txt`).
  - Updated `scripts/doctor.mjs`, `scripts/env-check.mjs --setup-ok`, `scripts/worker.mjs`, and `scripts/cpanel-install.sh` to recognize Setup Mode cleanly.

## 1.3.10 — 2026-12-09

- Harden sibling startup and recovery edge cases around `active.json`:
  - `app.js`, `scripts/maintenance.mjs` (`daily-backup`/`cleanup`), and `scripts/worker.mjs` (`health`) now survive not only a missing `active.json`, but also a 0-byte, corrupted JSON, or dangling-UUID `active.json` by falling back to `shared/active.json` and auto-recreating missing `tmp/` and `shared/*` subdirectories.
  - `recover.sh` and `deploy.sh`/`update.sh` archive any corrupted `active.json` under `shared/backups/bootstrap/`, reconcile orphaned `running`/`queued` jobs in `operations.db` while holding the exclusive worker lock, and fall back to verified `stagedOnly` releases when no previously-activated release directory remains.
  - Improve `scripts/worker.mjs` diagnostic messages when `shared/.env` or `APP_URL` is missing or malformed.

## 1.3.9 — 2026-12-09

- **Missing `active.json` (production HTTP 500) — root cause fixed:** releases up to 1.3.5 deleted `active.json` when the first activation failed its health check (`switchTo(null)` → `rmSync`). The pointer is now never deleted, and:
  - `shared/active.json` records the last pointer that passed the HTTPS health check (outside the app-root files, next to `.env` and the database). `app.js` starts that release if the root `active.json` is lost, so the site is not taken down.
  - `deploy.sh`, `update.sh` and `cpanel-install.sh` restore a missing `active.json` automatically before updating: candidates (last healthy, its previous, then retained releases newest first) must pass the full SHA-256 file check, the migration-ledger check, SQLite `integrity_check`/`foreign_key_check` and the live schema range. Corrupted or incompatible releases are skipped; with none valid nothing is activated and the database is untouched.
  - `recover.sh` works without a UUID (automatic selection) and still accepts an explicit UUID.
  - `doctor.sh` reports the last healthy pointer and the exact recovery command.
- Wait for full app child process exit and isolate outer `npm_*` variables in `tests/environment-parity.test.mjs` (Node 24 Linux CI teardown race).
- Includes all `1.3.8` fixes (stale Selector env clearing in `app.js`, AutoSSL `.htaccess` exception, `daily-backup`/`cleanup` Cron scripts, parity tests).

## 1.3.8 — 2026-12-09

- Clear stale CloudLinux Node.js Selector variables in `app.js` when omitted from `shared/.env` (`ADMIN_*`, `ALLOWED_HOSTS`, `CORS_ORIGINS`, etc.), preventing leftover `EXISTING_*` or stale host settings from breaking startup after `.env` repair.
- Allow `/.well-known/acme-challenge/*` in `deploy/cpanel-security.htaccess` while keeping `.env` and other dotfiles blocked (verified under Apache/Passenger in `tests/passenger.sh`).
- Add `scripts/daily-backup.sh` and `scripts/maintenance.mjs` (`daily-backup` and `cleanup` via `scripts/dispatch.sh`) using `shared/.env` and `active.json`, plus `tests/environment-parity.test.mjs` covering clean `npm ci` + `npm start` parity across development and managed production layouts.
- Set `0755` executable mode on `scripts/cleanup.sh`, `scripts/cpanel-install.sh`, and `scripts/daily-backup.sh`, and clean up `DEPLOYMENT.md` wording for `https://bebest.am`.

## 1.3.7 — 2026-12-09

- Confirm Apache/Passenger startup, HTTP 500 recovery and Host 421 checks on Node 22.23.5.
- Restart Passenger after idempotent bootstrap repair, including replacement of a recognized bootstrap.
- Verify existing published assets on CI retries without overwriting releases.
- Document the production root layout, hosting settings, diagnostic commands and remaining evidence needed for error 82f68870.


## 1.3.5 — 2026-12-08 (Production Domain Migration to https://bebest.am)

- **Production Domain Migration (`https://bebest.am`):**
  - Migrated `.env.example`, `scripts/cpanel-install.sh`, `public/index.html`, `mobile/App.js`, and deployment/cPanel docs from legacy `the former subdomain` / `the former subpath` to `https://bebest.am` (`bebest.am`, base URI `/`, docroot `$HOME/bebest.am`), keeping `smarttechllc.am` completely isolated and untouched.
  - Hardened Host/Origin/CORS handling in `src/config.mjs`, `src/http.mjs`, and `src/auth.mjs`: normalized `CORS_ORIGINS` and `ALLOWED_HOSTS` entries, extracted trusted `getRequestHost(cfg, req)` across `421 MISDIRECTED_REQUEST`, CORS preflight, and Cookie CSRF verification while preserving strict Host Header, HTTPS, CORS, CSRF, and CSP protections.
  - Added regression tests covering `bebest.am` Host/CORS/HTTP->HTTPS `308` redirect, trusted proxy `X-Forwarded-Host`, reset link generation, and `421 MISDIRECTED_REQUEST` rejection of legacy/untrusted hosts.

## 1.3.4 — 2026-12-08 (cPanel & Public Release Installer Fixes)

- **cPanel & GitHub Release Deployment Fixes:**
  - `scripts/cpanel-install.sh`: supports HTTPS Git remotes (`https://github.com/RoyalArm001/smarttech-pm.git`) without mandatory SSH keys, auto-discovers CloudLinux Node `22.23.5` (`nodevenv`), safely backs up default cPanel `app.js` stubs into `shared/backups/bootstrap/` before installing the real Passenger bootstrap, and keeps `$HOME/employees-app` + `$HOME/repositories/smarttech-pm`.
  - `scripts/dispatch.sh` & `scripts/cleanup.sh`: safely validate arguments, handle CRLF in `shared/node.path`, default to `$HOME/employees-app`, and resolve CloudLinux `nodevenv` + `npm` paths even under minimal Cron/Git-hook `PATH`.
  - `lib/release.mjs`, `lib/deployment.mjs` & `scripts/worker.mjs`: allow public GitHub Release downloads without a mandatory `GITHUB_TOKEN` (preserving token auth for private repos) and automatically back up unrecognized root startup files before atomic activation.

## 1.3.2 — 2026-12-08 (security hardening)

Upgrade notes: update the repository checkout to `v1.3.2` **before** installing (see `DEPLOYMENT.md` → "Updating to v1.3.2"). Privileged accounts without 2FA will have to enrol it at their next sign-in. Details, test results and remaining risks: `SECURITY_AUDIT_v1.3.2.md`.

- **Critical — MFA setup bypass fixed.** Setting up or replacing 2FA now requires the current password, plus a current TOTP code when 2FA is already active. The new secret is staged with a 10-minute TTL, and the old one stays active until the new one is confirmed. TOTP codes cannot be replayed. Confirmation rotates the recovery codes and revokes other sessions. Every step is audited.
- **Critical — strict RBAC hierarchy.** Super Admin > Admin > HR > Manager > Employee:
  - except for Super Admin, accounts can be managed only by a strictly higher rank, and nobody can raise their own role;
  - peers cannot take over each other's credentials, and the last active Super Admin is protected;
  - the new admin action `POST /api/users/:id/mfa-reset`;
  - no API response contains a password-reset token.
- **High — lockout DoS fixed.** Failed logins no longer lock the account:
  - per-IP and per-email+IP limits with a progressive delay and `Retry-After`;
  - under an account-level attack, only devices that have signed in before (trusted-device cookie/token) can sign in;
  - an e-mail notice goes to the account owner.
- **High — mandatory 2FA for Super Admin, Admin and HR**, always enforced in production (the old `REQUIRE_MFA_FOR_PRIVILEGED=0` no longer turns it off):
  - without 2FA these roles get only a 15-minute restricted session with no refresh token, in which they can set up 2FA;
  - existing sessions are restricted immediately.
- **High — trusted proxy headers.**
  - `X-Forwarded-For/-Proto/-Host` are honoured only from `TRUSTED_PROXIES`, which must be literal IPs;
  - unknown `Host` values get 421;
  - the HTTPS redirect always targets `APP_URL` (no open redirect, no loops);
  - new settings `ALLOWED_HOSTS` and `HTTPS_REDIRECT`.
- **Password recovery by e-mail** (`src/mail.mjs`, zero dependencies):
  - SMTP over implicit TLS or mandatory STARTTLS with certificate verification;
  - one-time hashed tokens valid for 30 minutes, rate-limited, with no account enumeration;
  - a reset keeps 2FA and revokes all sessions;
  - the UI says plainly when SMTP is not configured.
- **Performance:** `/api/state` no longer makes per-project/per-task queries (N+1). For an employee with 10,000 tasks in the system it went from 8,455 queries / 879 ms to 6 queries / 21 ms.
- **Fixed:** `/api/state` returned 500 for non-admin users on Node.js 22.13 (numbered SQL parameters).
- **Fixed:** the TLS health test no longer depends on a hard-coded Windows OpenSSL path.
- **Web and mobile:**
  - 2FA enrolment screen for restricted sessions;
  - "Forgot password" by e-mail, and reset links that prefill the form;
  - admin buttons "Send reset e-mail" and "Reset 2FA";
  - the mobile app keeps a trusted-device token.
- **Migration `005_security_hardening_v132.sql`:** additive only. Rolling back to v1.3.1 keeps all data (`compatibleDowngrade`), and restricted sessions are revoked first.
- **Docs:**
  - removed the real hosting username from public files (placeholder `CPANEL_USER`);
  - rewrote the README (`npm ci`, no `smarttech-pm-server` folder);
  - updated `API_SECURITY.md`, `SECURITY_REPORT.md`, `SECURITY_CONTRACT.md`, `CPANEL_INSTALLATION.md`, `DEPLOYMENT.md` and `.env.example`.
- **CI:** Node 22.23.5 added to the test matrix; the release bundle check covers `src/mail.mjs` and migration 005.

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
- Fixed cPanel Application Root (`employees-app`), active `package.json` sync for Run NPM Install, subdomain HTTPS (`https://the former subdomain`), and first-time installer (`scripts/cpanel-install.sh`).

## 1.1.0 — 2026-12-08

- Added cPanel Passenger startup, production web assets and a shared SQLite data directory.
- Added Super Admin release checks, verified backups, deployment progress, logs, history and rollback.
- Added an isolated Cron deployment worker, SHA-256 verification, atomic activation and schema compatibility checks.
- Added API v1 alongside the existing API, Android and iOS clients, secure mobile sessions and store update checks.

## 1.0.0

Initial web release for projects, tasks, employees, roles, comments and database backups.
