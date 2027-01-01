## 2027-01-01 | Antigravity | v2.5.1 — Voice-to-Text Dictation, Mail Bebest PWA & Full Claude MCP Corporate Mail

- **Base Commit:** `87df91e` (`v2.5.0`, Schema `036`) -> **`v2.5.1`** (`main`)
- **Concurrent Developer Preservation:** Preserved concurrent Codex additions across `proofreading.js` / `proof-{worker,hy,en,ru}.js` / `tools/build-proof-dictionaries.mjs` / `settings-routes.mjs` / `workspace-customization.mjs` / `workspace-customizer.js` / `mcp-server.mjs` / `mcp-oauth.mjs` / `mcp-admin.js` / `webmail-routes.mjs` / `routes.mjs`.

### Changes Delivered
1. **Voice-to-Text Dictation (`public/js/features/voice-input.js`):**
   - `window.SmartTechVoiceInput` using browser `SpeechRecognition` / `webkitSpeechRecognition`, cursor-preserving `insertTextAtCursor` (`input` + `change` events), deduplicated mobile commitment, HY/RU/EN language pills, live interim bar, and automatic shutdown on send/close/navigation.
   - Wired into `#chat` (`public/js/features/integrations.js`), `#mail` Compose (`public/js/features/webmail/webmail-compose.js`), Project Discussions/Suggestions (`public/js/core/app.js`), and Task Comments (`public/js/core/app.js`, `public/js/features/task-workspace.js`).
2. **Mail Bebest Standalone PWA (`/mail`):**
   - Created `public/assets/icons/mail-logo.svg` + PNG icon set (`mail-icon-192.png`, `mail-icon-512.png`, `mail-icon-maskable-512.png`, `mail-apple-touch-icon.png`), `public/mail-manifest.webmanifest` (`id: "/mail"`, `scope: "/mail"`, `start_url: "/mail"`), and scoped `public/mail-sw.js` (`mail-bebest-shell-`).
   - Added `/mail` dynamic shell serving in `src/core/http.mjs`, `IS_MAIL_PWA` direct-to-mail routing/branding/install flows in `public/js/core/app.js` & `public/js/features/webmail/webmail-ui.js`, offline `/mail-*` icon allowlist in `public/sw.js`, and Apache/Passenger verification in `tests/ci/passenger.sh` + `tests/browser/browser-mail-pwa.mjs`.
3. **Claude AI / MCP Corporate Mail Upgrade:**
   - Expanded `MAIL_TOOLS` in `src/mcp/mcp-server.mjs` & `registerWebmailRoutes` in `src/webmail/webmail-routes.mjs` with `read_email_attachment`, `set_email_flags`, `move_email`, `import_email_to_task_draft`, and upgraded `send_email` (`references`, `signatureLang`, authorized PM `fileIds`), plus updated `mcp-oauth.mjs` / `integrations.js` scope documentation and `tests/features/webmail.test.mjs`.
4. **i18n & CI Completeness:**
   - Restored 18 dropped mail directory keys and added 3 missing `work-time-admin.js` keys in `public/js/core/i18n.js` (`0` missing keys across all `public/js/`), added `browser-mail-pwa.mjs`, `browser-webmail-connection.mjs`, `browser-sidebar-snow.mjs`, and `browser-proofreading.mjs` to `.github/workflows/ci.yml`.
