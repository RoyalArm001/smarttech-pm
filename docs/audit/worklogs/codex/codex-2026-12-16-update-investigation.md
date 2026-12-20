# Codex — production update investigation, 2026-12-16

- User-assigned scope: production update diagnosis and Git-delivered corrections; no SSH/cPanel intervention after the user's clarification. No direct production writes authorized by that clarification.
- Workspace: `smarttech-pm-server`, branch `main`, base `6f7ec250818e2d497ae69dd2743b80b97c8a33f9`. Working and staged diffs were empty. `focused-release` and the parent repository are untouched. Reviewed AGENTS, shared register, Copilot safe-update and Antigravity backup/1.10.3 worklogs.
- Claimed scope: update transport/quarantine, verified target backup execution, failure diagnostics and upgrade regression tests. No integration, employee, project, task, MCP or historical migration edits.

## Directly observed production evidence

- Authenticated Update Center read: active **1.10.2**, Node **22.24.0**, schema **019**; cPanel repository `main` at `6f7ec25`, tag **1.10.3**. Public `/api/health` returned `{"ok":true,"status":"healthy"}`.
- Live GitHub API: latest **v1.10.3**, published `2026-12-16T17:19:10Z`, release commit `5977a618765c154aef2c85c701478354ce6697f1`. Web search cache returned obsolete 1.3.7 and was rejected as stale evidence.
- Update history (Asia/Yerevan): 22:09:06 install failed `fetch failed`; 22:20:16 Git sync failed `Could not resolve host`; 22:59:28 sync skipped 1.10.3 as quarantined. Earlier 19:46:57 CHECK failure, successful backups at 19:52:46/19:55:51 and successful cPanel install at 19:59:01.
- Latest failure is in GitHub transport, not a newly observed backup CHECK failure. The UI does not retain the nested fetch error code, so the precise cause of the 22:09 fetch itself cannot be proven; DNS failure is separately explicit in the 22:20 Git event.
- Source confirms active-release worker preference (`src/routes.mjs`), static backup imports in `lib/deployment.mjs`, and same-process worker reuse after Git sync. Updating checkout files cannot replace already imported ESM modules. This explains how a terminal invocation of newer code differs from automatic older worker code.
- No server shell inspected. Ownership, filesystem free space/quotas, cPanel/CloudLinux settings, OS DNS resolver, processes/locks and complete server logs remain unverified. Browser read is not shell diagnostics.

## Implementation (verification pending)

- `lib/release.mjs`, `lib/update-errors.mjs`: bounded GET retries including body reads, safe nested DNS/connection code extraction, no raw signed URLs/tokens; TLS/integrity failures remain fail-closed.
- `lib/autoupdate.mjs`: transient download failures and exact legacy `fetch failed` records do not permanently quarantine a release. Backup/build/migration/integrity failures still quarantine.
- `lib/deployment.mjs`, `scripts/backup.mjs`: backup runs from the verified staged target in a fresh Node process before migration. Requires successful encrypted backup and independent archive verification. Worker and backup implementation versions recorded; explicit phase captured for failures. Config/keys are inherited from shared runtime and not rewritten.
- `tests/update-transport.test.mjs`: DNS/body retry, bounded exhaustion/redaction, permanent HTTP/TLS rejection and conservative quarantine compatibility.

## Limitations and next checks

- No claim of production repair from publication alone. User explicitly requires Git-only changes; production install verification depends on the existing server fetching/running the release.
- Immutable older workers cannot acquire new pre-backup behavior merely because a release was published. The currently installed 1.10.2 already contains the necessary CHECK backup fix; its first upgrade must be tested using its actual worker. Subsequent upgrades use the new staged-backup path.
- Local Docker daemon unavailable. An existing portable MariaDB binary was found; isolated test database startup and regression tests pending.
- Commit/push/CI/release: not yet performed. No schema, dependency or production credential changes.

## Local verification and additional confirmed defect

- `lib/autoupdate.mjs`: repository-loaded `statusOf()` used its own package version as installed version. Replaced automatic/sync decisions with `installationStatus()` reading the active pointer. Regression reproduces repository=new vs active=old and verifies correct availability/quarantine messaging.
- Local MariaDB **11.4.14**, loopback **3318**, dedicated `tmp/update-test-db`, synthetic credentials/data only. Initial background launch exited with the sandbox; subsequent sandboxed TCP timed out. Restart outside the sandbox resolved test infrastructure access. No production DB was contacted.
- `node --test tests/installed-version-upgrade.test.mjs tests/deployment.test.mjs tests/autoupdate.test.mjs`: **8 passed / 0 failed / 1 Windows-only shell skip** (153.45 s), Node **24.19.0**. Actual `git archive v1.10.2` source booted, its worker installed the candidate, historical `warning` audit chain and encrypted Nextcloud secret survived; encrypted backup verified. Target backup sentinel failed before migration and preserved healthy active app. Existing upgrade, crash recovery, health rollback, DB-outage guard and restore tests passed.
- `node --test tests/update-transport.test.mjs`: **6 passed / 0 failed**. Covers DNS/body retries, sanitized nested errors, transient vs persistent quarantine, TLS rejection, Retry-After cooldown and actual-version selection.
- Initial broad targeted run before DB access worked: **14 pass / 3 infrastructure failures / 1 skip**; the three failed suites subsequently passed with reachable isolated MariaDB.
- Added `v1.10.2` tag fetch to each CI server matrix job so the installed-version test cannot silently substitute current code. Existing nine-job release gate retained.
- Candidate version **1.10.4**, schema remains **019**. Full regression run and release build in progress; final CI/production status must be recorded separately from these local results.

## Follow-up recorded 2026-12-17

- The full updater regression run subsequently completed **141 passed / 0 failed / 3 Windows skips**, 313.2 s (`tmp/update-full-final.log`). These are historical results for the updater changes, not the later Nextcloud follow-up.
- Concurrent Antigravity incorporated this work into release commit `98a1a828d2dcefd2c3ad7ba67d3d1fa06dade075` (v1.10.4). The next v1.10.5 commit `dfd14df3096949af6a047dc596f3e7f1a96fc89a` was verified live on GitHub with **9/9 successful jobs**, run `49975138917`. Its PWA and updater changes are preserved.
- Production installation remains unverified after the user's Git-only restriction. Latest user scope also requests Nextcloud investigation; see [2026-12-17 follow-up](codex-2026-12-17-nextcloud.md) for new defects, reproductions and candidate verification.
