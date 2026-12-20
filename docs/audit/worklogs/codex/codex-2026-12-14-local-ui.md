# Codex — local UI and translation corrections

## 2026-12-14 (Asia/Yerevan) — LOCAL-UI — VERIFIED_LOCAL within stated scope

- Worker: Codex. Workspace E:\AppS\smarttech-pm\smarttech-pm-server; main; base 5939c5e1cc725f1a57e7943c7e3d301a3e96d4cd (v1.8.4). Clean working and staged trees at task start. Latest user assigned local UI/design/translation fixes, explicitly local only. Prior contributors' work preserved.
- Focus: actual file-preview UI, shared translation opt-out, SMTP help copy and narrow/landscape layout; not a complete application audit.
- Confirmed reproduction: new loopback browser test failed before fixes because file name `Просмотр` became `View`. Automatic localization treated document names/content as UI strings. Existing opt-out was also ignored for directly added text nodes and attributes.
- public/i18n.js, localize: respect data-no-translate for subtree roots, text-node updates and attributes. Add RU/EN/AM preview errors, fallback, truncation notice and accessible control labels. Replace mixed Russian/English/Armenian server-configuration copy with natural language.
- public/file-preview.js, open/render/renderUnsupported: mark file names/text/metadata as user content, name dialog accessibly, label icon controls, localize preview errors, show invalid-image feedback, disclose 64 KiB text truncation, clear pending resize timer on cleanup. Existing CSP, downloads and access routes retained.
- public/app.css: wrap long file names and unsupported metadata; keep toolbar available in narrow/landscape dialog via constrained flex layout and scrollable content.
- public/app.js, SMTP setup help: use corrected translation key.
- tests/browser-ui-local.mjs: new synthetic loopback browser scenario with actual CSP, CSS and dictionary. RU/EN/AM file-content preservation, localized controls, opt-out for direct text/attributes, Armenian fallback, long names, 320x568 / 640x220 / 390x700 layouts, corrupt-image feedback and text truncation notice.
- tests/browser-file-preview.mjs: select controls by their new descriptive accessible labels; retained PDF pixel rendering/navigation/zoom and employee-menu checks.
- Actual results: initial new regression FAILED on unwanted file-name translation; after fixes new browser scenario PASS, existing preview browser scenario PASS; node --test tests/i18n-ui.test.mjs 2 passed / 0 failed / 0 skipped. npm run build PASS. Syntax checks for file-preview.js/i18n.js and git diff --check PASS. Screenshot in OS temporary directory visually inspected for Armenian 390x700 layout.
- No MySQL-backed full application session, real provider accounts, physical mobile hardware or installed PWA tested in this task. No new whole-system readiness percentage. Current checks use fixtures and prove only the stated UI behavior.
- Database/API/dependencies/.env/credentials/security headers/version: unchanged. No production access, commit, push, tag, release, deployment or CI dispatch. Modified files remain local.
- Handoff: review local diff; real-account/full application and device acceptance remains separate. Shared WORK-REPORT history left untouched.

- Final status observation: concurrent changes appeared in src/i18n-server.mjs and src/integrations-routes.mjs after task start. These files were not edited, staged or reverted by this worker and are excluded from the verification claims above.
