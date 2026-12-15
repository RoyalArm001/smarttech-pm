# Help support reporting — Codex

## 2026-12-15T08:31:02+04:00 — HELP-SUPPORT

- Worker: Codex. User-assigned scope: local Help form for employee problem reports and images sent only to Super Admins.
- Workspace: `E:\AppS\smarttech-pm\smarttech-pm-server`; branch `main`; base `5939c5e1cc725f1a57e7943c7e3d301a3e96d4cd` (1.8.4).
- Original limitation: Help did not provide the requested structured employee-to-Super-Admin email reporting flow.
- Status: implemented; offline unit and mocked browser checks passed. MySQL integration and real SMTP delivery remain unverified. No readiness percentage changed.

### Changes owned by this task

- `public/support.js`: new localized AM/RU/EN dialog, report category, urgency, subject, description, reproduction steps, expected result, circumstances/device/cause, up to three PNG/JPEG/WebP images (1 MiB each), previews/removal, discard confirmation, draft retention on failure and authenticated visibility. Drafts exist only in memory while the dialog remains open.
- `public/app.js`: `bindHelpSearch` integration and `showLogin` clearing the support dialog on session termination. Other existing edits preserved.
- `public/app.css`: appended responsive support dialog and image layout only.
- `public/index.html`: load support script.
- `public/sw.js`: include script in shell assets; `src/http.mjs`: build fingerprint and setup static asset allowlist. Setup does not expose the reporting button or API.
- `src/support-routes.mjs`: `validateSupportReport`, `claimAttempt`, `registerSupportRoutes`. Authenticated POST `/api/support/report` (existing versioned alias applies), server-selected active/non-deleted Super Admin recipients only, bounded fields and image signatures, three attempts per ten minutes using existing shared MySQL rate buckets, sanitized errors and explicit accepted/partial results. No client-controlled recipient, no recipient-address disclosure.
- `src/routes.mjs`: import/register the support route only; preserved unrelated local notification changes.
- `src/mail.mjs`: optional image MIME attachments in `buildMessage` and `sendMail`, retaining existing SMTP transport and plain/HTML mail behavior.
- `tests/support-report.test.mjs`: offline validation, recipient boundary, throttle and delivery failure/partial behavior, MIME binary preservation.
- `tests/browser-support.mjs`: loopback Chrome fixture using actual security headers/assets with mocked API.
- `tests/support-report-mysql.test.mjs`: added disposable MySQL recipient-filter/throttle regression; not executed without an isolated MySQL service.

### Actual verification

- Node v24.19.0, Windows, installed headless Chrome through existing Playwright.
- `node --test tests/support-report.test.mjs tests/i18n-ui.test.mjs`: 6 passed, 0 failed, 0 skipped.
- `node tests/browser-support.mjs`: final PASS across AM/RU/EN, narrow mobile viewport and desktop; guest visibility, required fields, images add/remove, failure draft retention, successful retry, dialog cleanup, no page errors. API/SMTP mocked; not full application end-to-end or physical-device testing.
- One intermediate browser rerun timed out because a newly tightened test selector selected a disabled image-removal button instead of the Close button. Corrected the selector to the actions row; final rerun passed. No product behavior or assertion weakened.
- `npm run build`: passed, backend checked and production web assets built. Subsequent dialog-cleanup addition was included before this build.
- `node --check public/support.js`, `src/support-routes.mjs`, `tests/support-report-mysql.test.mjs`: passed.
- `git diff --check`: passed; Git reports existing CRLF normalization warnings.
- Browser screenshot: OS temporary directory `smarttech-support-am.png`; not repository data.

### Impact and limitations / handoff

- No schema migrations, database architecture changes, dependencies, version changes, credentials or `.env` changes. Uses existing MySQL rate table; no report archive/table added. Images are email attachments, not publicly hosted files.
- Existing API authentication/CSRF protections retained; full HTTP authentication/MFA/CSRF flow was not exercised by these isolated tests.
- SMTP acceptance is not proof of inbox delivery. Real SMTP, real MySQL locking/filtering, installed PWA/offline behavior and physical mobile devices remain unverified. Sending requires connectivity, configured SMTP and an active Super Admin mailbox. Unsupported formats and images above the stated limits are rejected. Reports are not persistently saved for later delivery.
- Pre-existing modifications from other contributors and prior Codex UI work were retained (including mobile files, i18n, integrations, notifications, preview changes and external security tests). No shared-register consolidation or cross-worktree lock is claimed.
- Coordinator handoff: run the new MySQL regression in the existing isolated CI/staging test environment, then verify SMTP delivery using authorized test mailboxes and installed PWA before publication.
- No commit, push, merge, tag, release, deployment or CI dispatch performed. Production not accessed. Individual history saved here; shared audit baseline unchanged.

## 2026-12-15 — HELP-SUPPORT publication authorized

- User explicitly authorized push after the local implementation report.
- Fetched origin/main; base remained 5939c5e. Prepared only HELP-SUPPORT changes; prior UI fixes and other contributors' changes remain unstaged locally.
- Verified the exact staged snapshot in an isolated temporary directory with existing node_modules: 6 unit tests passed, 0 failed/skipped; AM/RU/EN mocked browser scenarios passed; production build passed; staged diff check passed.
- gh CLI is unavailable; this is a tooling limitation, not a test failure. Remote CI results must be checked separately after push. MySQL/real SMTP limitations above still apply.
- Authorized operation: commit and ordinary push to main, without tag, version bump, release or deployment. Publish job is tag-only. This entry records preparation; successful push will be reported with its actual SHA.
