# Developer Worklog — Antigravity (`v1.10.3` Nextcloud Error Classification, Incident Integrity & Brute-Force Prevention)

- **Date:** 2026-12-16
- **Worker:** Antigravity (Google DeepMind agent)
- **Baseline:** `v1.10.2` (commit `c3ca296`, schema `019`; live `bebest.am` verified at `v1.10.2`)
- **Target Release:** `v1.10.3` (schema `019`, all `v1.10.1` SQLite backup fixes & `v1.10.2` Claude MCP fixes preserved)

## 1. Confirmed Root Causes of Reported Production Incidents

1. **`INC-B7D768B8` (System-level rate-limit incident incorrectly associated with `INTEGRATION_REAUTH_REQUIRED`):**
   - File: `src/monitoring-and-incidents.mjs` (`verifyEmployeeIntegrationConnection`, lines 461–531 & 771–782).
   - Mechanism: When Profile succeeded (`200 OK`), Files returned `401` (`errorCode = 'INTEGRATION_REAUTH_REQUIRED'`), and Talk subsequently returned `429` (`temporaryOutage = true`, `isRateLimited = true`), `if (!sanitizedErr)` left `errorCode` and `sanitizedErr` stuck on the Files `401` values, which were then recorded onto the system-level (`employee_id = NULL`, `category = 'rate_limited'`) incident.
2. **`INC-9CF16A85` (`INTEGRATION_REAUTH_REQUIRED`, 34 occurrences) & `INC-CED0CB2D` (`UPSTREAM_RATE_LIMIT`, 5 occurrences):**
   - Files: `src/integrations-routes.mjs:235-237` (`ensureAutoConnectedNextcloud`), `src/monitoring-and-incidents.mjs:918-970` (`runIntegrationMonitoringSweep`), `src/integrations-routes.mjs:315-345` (`withNextcloudGuard`).
   - Mechanism: `ensureAutoConnectedNextcloud` retried `needs_reauth` accounts every `60s` during normal Chat/Integrations polling, and `runIntegrationMonitoringSweep` continued sending rejected `needs_reauth` credentials on background sweeps — causing repeated `401` incidents and triggering Nextcloud's built-in IP brute-force throttling (`429`) across all employees on `bebest.am`.
3. **Files/Talk Failures Invalidating Entire Connection & Decryption Error Misclassification:**
   - Files: `src/monitoring-and-incidents.mjs:521-522`, `src/integrations-store.mjs:78-81`, `src/integrations-routes.mjs:320-322, 1081-1086`.
   - Mechanism: Files/Talk `401` after verified Profile `200 OK` flipped overall `user_integrations.status` to `'needs_reauth'`; local `decryptField` failures were marked `'needs_reauth'` instead of a local configuration error (`INTEGRATION_DECRYPT_ERROR`).

## 2. Implemented Corrections

- `src/integrations-store.mjs`: Classified local decryption errors as `INTEGRATION_DECRYPT_ERROR` (`status: 'error'`, `decryptError: true`), preserving encrypted ciphertext untouched and never setting `'needs_reauth'`.
- `src/monitoring-and-incidents.mjs`: Added `classifyNextcloudError(err)` separating HTTP `401`, `403`, `429`, `502`/`503`, `504`/`UPSTREAM_TIMEOUT`, `UPSTREAM_CIRCUIT_OPEN`, and `INTEGRATION_DECRYPT_ERROR`; isolated `temporaryFailure` from `profileFailure`/`filesFailure`/`talkFailure`; enforced `recordEmployeeIncident` consistency invariant; prevented Files/Talk errors from downgrading valid Profile connections; skipped `needs_reauth` rows during scheduled sweeps (`!force`); expanded auto-resolution to `upstream_timeout` & `circuit_breaker_open` while preserving resolved history.
- `src/integrations-routes.mjs`: Raised `needs_reauth` auto-connect retry cooldown from `60s` to `3600s`; wired `classifyNextcloudError` into `withNextcloudGuard` and `POST /api/integrations/nextcloud/test`; avoided duplicate incident creation on local `requireNextcloudConn` rejections; surfaced `INTEGRATION_DECRYPT_ERROR` cleanly.
- `public/employee-monitoring.js` & `public/i18n.js`: Added System vs Employee incident badges, added `upstream_timeout`, `circuit_breaker_open`, `access_denied`, `credential_decryption_error` categories with full HY/RU/EN translations, and updated remaining `300s` UI fallback to `3600s`.
- `tests/nextcloud-monitoring-regression.test.mjs`: Added 16-account regression suite covering all 7 error classes, `INC-B7D768B8`/`INC-9CF16A85` prevention, ciphertext preservation, overlapping sweep mutex, auto-resolution, and restart survival.
