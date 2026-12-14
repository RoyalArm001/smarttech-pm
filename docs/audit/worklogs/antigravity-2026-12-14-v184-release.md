# Developer Worklog — Antigravity (`v1.8.4` Full `v1.7.9` Self-Update Compatibility)

- **Worker:** Antigravity (Google DeepMind agent)
- **Date:** 2026-12-14
- **Prior releases untouched:** `v1.8.2`, `v1.8.3`
- **Target version:** `1.8.4` (`v1.8.4`)

## Fixes

1. **`Invalid release file` fix (`lib/release.mjs`, `scripts/build.mjs`, `src/http.mjs`):** Removed `public/robots.txt` and `public/.well-known/security.txt` from `smarttech-pm.json` (served dynamically from `src/http.mjs` instead) so every file in `smarttech-pm.json` satisfies `v1.7.9`'s `allowed()` regex.
2. **Legacy `v1.7.9` health/watchdog transition window (`src/routes.mjs`):** Added `isLegacyUpgradeProbeWindow` exposing `{ ok, status, instance, version }` on `/api/health?probe=<uuid|ts>` exclusively within 120 seconds of switching `active.json` from a pre-`1.8.1` release lacking `lib/health-protocol.mjs`.
3. **End-to-end `v1.7.9` worker verification (`tests/mariadb-upgrade-ci.mjs`, `tests/external-security.test.mjs`):** `tests/mariadb-upgrade-ci.mjs` now invokes `v1.7.9`'s own `inspect()` + `runWorker(..., 'install')` + `quickHealthProbe` assertions on Apache/Passenger + MariaDB 10.11 before verifying quarantine and automatic rollback.
