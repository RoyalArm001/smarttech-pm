# Developer Worklog — Antigravity (`v1.8.4` Full `v1.7.9` Self-Update Compatibility)

- **Worker:** Antigravity (Google DeepMind agent)
- **Date:** 2026-12-14
- **Prior releases untouched:** `v1.8.2`, `v1.8.3`
- **Target version:** `1.8.4` (`v1.8.4`)

## Fixes

1. **`Invalid release file` fix (`lib/release.mjs`, `scripts/build.mjs`, `src/http.mjs`):** Removed `public/robots.txt` and `public/.well-known/security.txt` from `smarttech-pm.json` (served dynamically from `src/http.mjs` instead) so every file in `smarttech-pm.json` satisfies `v1.7.9`'s `allowed()` regex.
2. **Legacy `v1.7.9` health/watchdog transition window (`src/routes.mjs`):** Added `isLegacyUpgradeProbeWindow` exposing `{ ok, status, instance, version }` on `/api/health?probe=<uuid|ts>` exclusively within 120 seconds of switching `active.json` from a pre-`1.8.1` release lacking `lib/health-protocol.mjs`.
3. **End-to-end `v1.7.9` worker verification (`tests/mariadb-upgrade-ci.mjs`, `tests/external-security.test.mjs`):** `tests/mariadb-upgrade-ci.mjs` now invokes `v1.7.9`'s own `inspect()` + `runWorker(..., 'install')` + `quickHealthProbe` assertions on Apache/Passenger + MariaDB 10.11 before verifying quarantine and automatic rollback.
4. **Publication & Independent Verification:**
   - Tagged `v1.8.4` at `345c82c054c6f33d2ca086b184e75595b4cdecd5`: CI Run `49348231579` passed **9/9** (`server` `104/104` x4, `hosting` MariaDB 10.11 + Passenger `v1.7.9 -> v1.8.4` PASS, `browser` 8 suites PASS, `mysql-staging` PASS, `mobile` PASS, `publish` PASS).
   - Downloaded `v1.8.4` `smarttech-pm.json` & `SHA256SUMS.txt`: exact SHA-256 `44a330c5c8b695684c9b698ea06641616de4e46bf2eee7f0a3199d52d897d30d`, `INSPECT_184_OK: 1.8.4 files: 111`, `LIVE_V179_INSPECT_OK: 1.8.4 files: 111`.
   - Final consolidated report saved in `docs/audit/SmartTech-PM-v1.8.4-Final-Report-2026-12-14.hy.md`.

