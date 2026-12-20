# Codex — internal preview and employee menu

## 2026-12-13T18:08:00+04:00 — local implementation / partial verification

- Worker: OpenAI Codex, task PREVIEW-DELETE (latest explicit user assignment; no Phase 1/database remediation).
- Workspace: `E:\AppS\smarttech-pm\smarttech-pm-server`; branch `main`; base `cba9aaca06ca0c8cfeaae7231f5225457587b2b3`, version 1.7.9.
- Existing uncommitted external-security changes and earlier worklogs were retained. This entry covers only this task's incremental edits. No remote/deployed version was changed or inspected.

### PREVIEW — implemented, locally tested

The frontend used a browser PDF iframe, including blob URLs for unsaved attachments. The existing restrictive CSP does not allow blob frames/images; browser PDF embedding was therefore an unreliable preview mechanism. Saved-file response headers already contain the earlier inline MIME/disposition, SAMEORIGIN and frame-ancestors correction. These headers were inspected, not weakened. The exact cause on the user's running installation remains unverified without its response/browser state.

- `public/file-preview.js`: new `SmartTechFilePreview.open`; authenticated same-origin byte fetch or local File; self-hosted PDF.js canvas rendering, page navigation, zoom, expanded/fullscreen view, optional download, cancellation/cleanup. Raster images use existing permitted data image sources; text is escaped via textContent and capped at 64 KiB; unsupported formats have a translated fallback.
- `public/pdfjs.js`, `public/pdfjs-worker.js`: matching PDF.js 6.5.438 browser distribution, registry SHA-512 checked. No runtime CDN or npm installation. Vendor provenance/license in `docs/audit/PDFJS-VENDOR.md`, `docs/audit/PDFJS-LICENSE.txt`.
- `public/app.js`, `openTaskAttachmentPreview`: shared viewer for local and stored files, including the existing internal-file mapping for imported Drive/Nextcloud attachments.
- `public/integrations.js`, `openNextcloudPreviewModal` / `openGooglePreviewModal`: shared viewer for proxied Nextcloud and internal Google files. Legacy Google reference-only external preview remains unchanged.
- `public/index.html`: loads viewer script. `public/app.css`: responsive viewer layout. `public/sw.js`: caches viewer and matching PDF worker/library as shell assets. `src/http.mjs`, createRequestHandler: includes new assets in revision digest. No new route, auth exception, header relaxation, or database change.

### DELETE — existing backend retained; menu correction locally tested

Delete functionality already exists in committed HEAD, not only unpublished changes: frontend eligibility, red trash action, summary/reassignment dialog and confirmation; Super Admin-only API routes and `src/user-deletion.mjs` soft deletion/revocation/history protection. No duplicate backend was introduced.

Confirmed UI defect: menu lacked viewport height constraint and internal scrolling, with Delete at the bottom; small landscape viewports can hide that action. Any scroll also closed the menu. `public/app.js`, openEmpActionMenu now places Delete first and permits scrolling within the menu while still closing on outside scroll/resize. `public/app.css`, .emp-action-menu limits height and enables scrolling. Existing Super Admin, primary account, self and deleted-account eligibility protections remain intact.

This does not establish that viewport clipping was the cause on the user's particular deployment. Role, cache and deployed-build mismatch were not tested remotely. Backend source inspection found existing soft deletion, session/token revocation, confirmation and unfinished responsibility reassignment; these are not claimed as newly implemented or end-to-end verified.

### Actual verification

- `node tests/browser-file-preview.mjs`: PASS, 1 multi-step browser scenario, 0 failed. Existing installed Chrome/Playwright, loopback-only fixture server using real application CSP/static serving. Verified saved/local PDF text pixels, two-page navigation, zoom, expanded view, 390x700 viewport, escaped HTML text, local PNG; 640x220 employee menu visibility/internal scroll/resize plus primary/self/Super Admin/deleted/non-Super-Admin eligibility exclusions. Zero mandatory downloads and zero page errors. Synthetic PDF response deliberately uses attachment disposition and X-Frame-Options DENY, proving rendering does not depend on embedding.
- `node --test tests/external-security.test.mjs tests/health.test.mjs tests/i18n-ui.test.mjs`: 9 passed, 0 failed, 0 skipped. This also checks that earlier security work remains passing.
- `node --check` for public/file-preview.js, public/app.js, public/integrations.js, public/sw.js and src/http.mjs: passed. `git diff --check`: passed (Git reports existing CRLF normalization warnings).
- New regression file: `tests/browser-file-preview.mjs`. Its menu fixtures execute the actual extracted frontend functions with controlled role state; they are not a backend authorization test.

### Remaining verification / handoff

- No isolated MySQL service available; live soft deletion, transactional history preservation, reassignment, permission/quota enforcement and session revocation were not executed. Existing server code retained.
- Real Google Drive/Nextcloud import/download flows, actual employee administration with live data, installed PWA, Safari/iOS/Android and older browsers remain unverified. Responsive Chrome emulation is not a device test.
- Complex PDF codecs/CJK/password-protected documents remain unverified; auxiliary PDF.js CMap/font/WASM distribution assets are not vendored. Unsupported office formats show the fallback rather than claiming native rendering.
- No new full-suite/CI/release tests performed. Historical CI is not used as verification of these edits. Audit baseline remains 48%; no readiness/security score recalculated.
- Next: review local diff, then run authorized isolated-MySQL deletion/reassignment tests and provider/device acceptance tests. No production access.
- Database/schema/API/configuration/credentials/encryption changes: none for this task. No .env changes, installation of database/Docker, commit, push, merge, tag, version bump, release or deployment.

Status: frontend corrections VERIFIED_LOCAL within the scenario above; backend/provider/device end-to-end acceptance UNVERIFIED. Development history saved; shared audit register left intact.
