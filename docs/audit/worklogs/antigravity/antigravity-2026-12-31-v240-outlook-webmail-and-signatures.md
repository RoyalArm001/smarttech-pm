# Work Log — v2.4.0 Outlook/BlueMail Webmail Redesign & 3-Language Corporate Signatures (Schema 034 + 035)

- **Worker:** Antigravity (Google DeepMind) — alongside concurrent Codex `MAIL-MULTI-AUTO` (`035`)
- **Date:** 2026-12-31
- **Base Commit:** `513b6f6` (`v2.3.1`, Schema `033`)
- **Target Version:** `v2.4.0` (Schema `035`: `034_webmail_signatures.sql` + `035_webmail_extra_accounts.sql`)

## Summary of Changes

1. **Outlook / BlueMail Webmail Workspace & Duplicate IMAP Folder Fix:**
   - Removed the redundant `.wm-status-strip` status banner above the healthy workspace (`public/js/features/webmail/webmail-ui.js`), moving the active green indicator dot and quick test icon into `.wm-acct-pill` beside the user email and prominent `+ Написать письмо` rail CTA.
   - Styled `#app[data-view="mail"]:has(.wm-workspace)` with full-viewport flex geometry (`public/styles/app.css`) to maximize workspace height for messages and HTML reading iframes, fixed `.wm-mobile-only` specificity so the mobile back button stays hidden on desktop, added vector SVG folder icons, sender initials `.wm-avatar` badges, unread stripe indicators, attachment clip badges, and quick list filter pills (`Все` / `Непрочитанные` / `★ Важные`).
   - Fixed `folderDisplayName()` (`public/js/features/webmail/webmail-viewer.js`) to translate Mail Archive as `'Архив писем'` (`Archive` / `'Արխիվ'`) instead of `'Архив'` (`'Պատմություն'`) and disambiguate duplicate IMAP role folders (`Archive` vs `Archve · INBOX.Archive`, `Spam` vs `Spam · spam`), alongside 40 new zero-duplicate i18n tuples (`public/js/core/i18n.js`).

2. **3-Language Corporate Email Signatures & Default SmartTech Company Logo (Schema `034`):**
   - Created additive migration `migrations/034_webmail_signatures.sql` and mirrored all columns in `src/db/{mysql-schema,sqlite-backup}.mjs`.
   - Added SmartTech company logo (`public/assets/icons/mail-company-logo.png`, registered in `src/core/http.mjs` `buildHash` assets and resolved from both `public/assets/icons/` and flattened `public/` bundles in `src/webmail/webmail-signature.mjs`).
   - Extended `src/mail/mail.mjs` (`buildWebmailMessage`) with `multipart/related` `Content-ID` inline PNG embedding (`cid:smarttech-logo@smarttechllc.am`), and `src/webmail/webmail-routes.mjs` with `GET/PUT /api/webmail/signature`, `GET /api/webmail/signature/logo`, `signatureLang` on `POST /api/webmail/send`, Super Admin AM/RU/EN template & logo controls on `PUT /api/admin/webmail/settings`, and per-employee `signatureTitle` / `signaturePhone` / `signatureLang` on `PUT /api/admin/webmail/users/:id`.
   - Added CSP-compliant light-paper email signature preview cards and controls in Compose (`public/js/features/webmail/webmail-compose.js`), Personal Signature modal (`#wmBtnSignature`), Admin Settings studio (`#setup`), `#users/mail` studio modal (`✒ Шаблон подписи`), and employee mail editor tabs.
