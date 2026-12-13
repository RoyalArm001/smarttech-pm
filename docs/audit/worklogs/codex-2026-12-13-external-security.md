# External security corrections — Codex

## 2026-12-13 | external-security | local implementation

- Base: `cba9aaca06ca0c8cfeaae7231f5225457587b2b3`, branch `main`, workspace `E:\AppS\smarttech-pm\smarttech-pm-server`.
- Scope: owner's subsequent external-security correction request. This is separate from the previously blocked C01/C02 phase; those fixes are not claimed. The pre-existing untracked Phase 1 log was preserved. No other source edits were present at the start; no cross-worktree exclusivity is implied.
- Confirmed causes: unauthenticated health returned database/build/instance data; public setup status returned configuration details; public assets contained internal paths; setup tokens had no expiry and could be reused; invalid retained configuration could reopen setup; the static handler did not deny all sensitive extension variants inside the public directory.
- Changes:
  - `src/routes.mjs`, `src/health.mjs`: minimal public health, signed internal diagnostics, authenticated administrator diagnostics, restricted setup-status fields, separate client-version API.
  - `lib/health-protocol.mjs`, `lib/deployment.mjs`, `lib/autoupdate.mjs`: signed, short-lived, method/path-bound probes; expected-release checks; compatibility with older release endpoints for rollback. Initial provisioning is distinguished from database readiness.
  - `src/http.mjs`: opaque keyed UI asset revision, additional sensitive-path/extension filtering, setup request rate limiting, protected configured `/setup` route, health probe authentication independent of browser cookies.
  - `src/setup.mjs`, `src/auth.mjs`: one-hour setup-token expiry, serialized single-use consumption for bootstrap/recovery/MFA fallback, setup-lock checks.
  - `src/config.mjs`, `app.js`: private permanent setup marker and fail-closed configuration recovery. Actual `.env`, credentials and encryption keys were not edited.
  - `public/app.js`, `public/sw.js`, `public/maintenance.js`: use minimal readiness plus separate UI revision information for updates.
  - `public/index.html`, `public/i18n.js`, `public/app.js`: remove literal internal configuration/token paths.
  - `deploy/cpanel-security.htaccess`: expand private-directory and sensitive-extension denial, including source maps.
  - `tests/external-security.test.mjs`: six targeted regression tests.
- Actual validation: `node --test tests/external-security.test.mjs tests/health.test.mjs tests/i18n-ui.test.mjs`: 9 passed, 0 failed, 0 skipped. Syntax checks passed for 15 changed/new JavaScript modules. `git diff --check` passed. Public asset search found no remaining `shared/` literals.
- Test boundaries: new health tests exercise route handlers with a synthetic database interface, not live MySQL. Existing TLS test verifies the legacy worker probe path. Tokens/static-file/lock tests use disposable filesystem fixtures. No production testing occurred.
- Not verified: signed worker-to-server deployment end-to-end, first installation, existing-installation upgrade, actual MySQL readiness/outage, PWA/browser/device reload, Apache/LiteSpeed rules, full existing regression suite, real external integrations and complete Super Admin recovery. The environment has no identified isolated MySQL server; no Docker or database software was installed.
- Rollout risk: a worker already running the old code cannot authenticate the new internal diagnostics. Before any future publication, validate the worker-upgrade order and a full upgrade/rollback rehearsal; this local candidate is not certified release-ready. Existing tests expecting public technical health fields or reusable setup tokens also need contract-specific review in the isolated integration environment.
- Additional limits: a crashed token-consumption claim fails closed and requires authorized operator recovery. Missing configuration on a legacy installation with no permanent marker needs recovery validation; retained storage is checked by managed bootstrap. No claim is made that all historical installations are automatically recognizable.
- Security review limits: CSP/HSTS/CORS and cookie/CSRF/MFA enforcement were inspected in relevant HTTP/auth code; SQLi/XSS/SSRF/IDOR protections were not independently revalidated end-to-end. Previously reported activation and MySQL transaction findings remain open.
- Database/API impact: no schema/architecture changes; MySQL remains the live application database. Public health/setup response contracts change; internal diagnostics and client-version endpoints are added. No dependency or version changes.
- Status: implemented locally with targeted tests; integration verification remains incomplete. No artificial security score or new readiness percentage is asserted.
- Handoff: review diff, confirm overlapping ownership before integration, provide an isolated MySQL environment, update contract regressions and perform signed deployment/PWA/recovery verification before considering publication.
- Publication: no commit, push, merge, tag, release, deployment or manual CI dispatch. Original audit/register history preserved; designated coordinator can consolidate this log.
