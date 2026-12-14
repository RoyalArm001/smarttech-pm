# SmartTech PM — Audit & shared remediation register

Repository path՝ `docs/audit/WORK-REPORT.md`։

Բնօրինակ աուդիտ՝ [2026-12-13 Armenian audit](SmartTech-PM-Audit-2026-12-13.hy.md)։
AI գործակալների ընդհանուր կանոններ՝ [AGENTS.md](../../AGENTS.md)։

Այս ֆայլը պահպանված աուդիտի և հետագա աշխատանքների գրանցամատյան է։ Ստորև եղած phase/master prompt-երը ինքնուրույն չեն թույլատրում ուղղումներ կամ հրապարակում. գործում է օգտագործողի տվյալ առաջադրանքի հստակ սահմանած շրջանակը։
Repository: https://github.com/RoyalArm001/smarttech-pm

## 1. Baseline — անփոփոխ աուդիտային տվյալներ

- Version: `1.7.9`; schema: `16`; commit: `f9df20467afd997c154e278ea896881df7b09776`.
- Աղբյուր՝ օգտագործողի տրամադրած վերջին աուդիտը։ Այս ֆայլը նոր անկախ աուդիտ չէ։
- CI: [run 49012027758](https://github.com/RoyalArm001/smarttech-pm/actions/runs/49012027758), 9/9 jobs՝ ըստ աուդիտի։
- Local repository tests: 26 passed / 41 failed / 3 skipped (70 unique); 41 failures կապված էին MySQL անհասանելիության հետ, ոչ 41 առանձին հաստատված bug-ի։ CI նույն commit: 70/0/0 յուրաքանչյուր Node runtime-ի համար, 280/0/0 ընդհանուր, լրացուցիչ MySQL recovery 1/0/0։ Deletion permission/confirmation extra checks: 6/0/0։
- Local web build and Android/iOS bundle export passed; local browser/benchmark blocked by MySQL; Python migration blocked by missing PyMySQL; Linux/cPanel shell checks skipped locally. CI browser 6, Passenger HTTP 8, migration table checks 44 passed։
- Baseline: **24/50 verified (48%)**, 16 defective (32%), 3 partial (6%), 7 unverified (14%). This is verified requirements coverage, not reliability probability. Production, actual SMTP, devices and external accounts not verified.
- Baseline findings: 2 Critical, 10 High, 11 Medium, 2 Low. Findings and 50 criteria are different units; do not calculate readiness from issue count.
- No fixes, commits, pushes, releases or deployments were made by the source audit. This register itself does not certify any fix.

## 2. Collaboration rules — պարտադիր բոլոր աշխատողների համար

1. Before editing, inspect `git status --short`, `git branch --show-current`, `git rev-parse HEAD`, `git diff`, `git diff --cached`, existing work logs and current implementation. Fetch remote refs only if available; no automatic pull/merge/rebase. Record base SHA, workspace and agent/worker ID. Line numbers below are baseline references, not guaranteed current locations.
2. Reconcile this register with existing repository reports; do not overwrite or replace prior reports. If this file already exists, preserve all entries and append/merge only the necessary additions under coordination.
3. Each worker claims a specific issue ID with planned files, status and timestamp (ISO 8601 with offset). One writer per overlapping code path at a time. Use a genuinely shared coordinator/claim register or coordinator-assigned exclusive scopes; local copies are not a cross-worktree lock. If ownership cannot be confirmed, inspect only and record BLOCKED; do not assume a local file claim is sufficient.
4. Prefer separate assigned worktrees/branches when available and authorized, without automatic switching or creating branches in someone else's workspace. Never overwrite, revert, stash, reset, clean, checkout over, or stage another worker's changes. If a file changes unexpectedly, stop editing that file and report the conflict. Never resolve concurrent edits by discarding another worker's work.
5. Preserve existing successful features, user data, configuration, and compatibility. MySQL/MariaDB live; SQLite recovery/backup only. Migrations additive, idempotent and tested; no destructive schema changes. Never read/use production secrets or modify production/.env. Use isolated synthetic test data, local DB and mock services.
6. No commit, push, merge, tag, release, version bump, deployment, CI dispatch or production update without separate explicit user authorization. Local edits and tests only. Never publish partial work. Avoid unnecessary dependency churn.
7. First reproduce or inspect the issue; if already fixed by another worker, verify and record evidence instead of reimplementing. Add targeted regression tests. Use `FIXED_UNVERIFIED` until tests pass; use `VERIFIED_LOCAL` only with relevant evidence; external checks remain unverified if inaccessible. Keep original baseline untouched.
8. Update your own work log after every issue and before stopping, including actual files/symbols, test commands/results, limitations and remaining work. Prefer per-worker files `docs/audit/worklogs/<worker-id>.md` to prevent collisions. Only the designated coordinator consolidates the main register. Transfer logs explicitly between worktrees; no automatic cross-worktree merge. Do not record credentials, tokens, keys or employee data.
9. If environment prerequisites are missing, record them as blockers, separate infrastructure failures from product failures and continue only independent assigned work. Do not hide errors, weaken tests, or claim passing based on source inspection or older CI alone.

## 3. Issue register and phase prompts

Status at creation: all entries `OPEN_BASELINE` (latest implementation must be checked; no current assignment). Severity and code paths derive from the audit. Proposed acceptance criteria and phase grouping are remediation plans, not tested facts.

### Phase 1 — Critical security and transactions (first, sequential with separate ownership)

| ID | Severity | Finding / baseline reference | Required correction and acceptance |
|---|---|---|---|
| C01 | Critical | Old activation token survives email change — `src/routes.mjs:4981`, `src/auth.mjs:1092` | Atomically invalidate prior activation tokens when email changes; bind token validity to the intended account/email state, handle races, and ensure new activation works. Test old token rejection and single-use behavior. |
| C02 | Critical | Reconnect/retry can break transactions or repeat writes — `src/mysql-worker.mjs:35` | Pin transactions to one connection; abort on loss; never reconnect within a transaction or blindly replay writes/COMMIT. Surface uncertain commit outcome; prove no partial or duplicated writes in isolated MySQL fault-injection tests. |

**Phase prompt:** Implement only C01–C02 (or only the individually assigned ID). Inspect current changes, reproduce, implement minimal compatible fixes, add race/failure regression tests, update the work log, stop locally without commit/push.

### Phase 2 — Encryption, backups and recovery

| ID | Severity | Finding / baseline reference | Required correction and acceptance |
|---|---|---|---|
| H01 | High | Key validation misses encrypted files/integration secrets — `src/setup.mjs:119` | Verify every supported encrypted data class including attachment-only databases and integration secrets; reject wrong keys safely; test correct/wrong keys without exposing secrets. |
| H02 | High | HR `[DECRYPT_ERROR]` can overwrite encrypted data — `src/routes.mjs:219`, `public/app.js:7188` | Prevent sentinel round-trip and unsafe writes in API/UI; preserve ciphertext when decryption fails; test failed decrypt/edit and normal updates. |
| H03 | High | Backup download lacks required AAD metadata — `src/routes.mjs:5925`, `src/backup.mjs:184` | Provide self-contained encrypted export with authenticated metadata; retain legacy restore compatibility. Restore from downloaded artifact plus authorized key in isolated environment. |
| H04 | High | Backup omits real attachment bytes — `src/backup.mjs:38` | Provide complete consistent recovery of DB and managed attachment bytes, encrypted and integrity-checked; test total storage loss restore and missing/corrupt file detection. |
| H05 | High | `verified:null` accepted by scheduler/retention — `src/backup.mjs:322` | Count only positively verified backups as valid; retain recoverable copies; test missing metadata, tampering, scheduling and retention. |
| M05 | Medium | Constant migration checksum and startup upgrade without mandatory backup — `src/mysql-schema.mjs:1041`, `src/app.mjs:143` | Introduce actual deterministic migration integrity checks with safe legacy ledger transition; require verified pre-upgrade backup; test mismatch, idempotency and failure without data loss. |

**Phase prompt:** Resolve H01–H05 and M05 after C02 is verified. Preserve legacy formats and data; test complete recovery and migration using isolated MySQL/MariaDB. Record restore evidence and compatibility limits. No publication.

### Phase 3 — Startup, update, permissions and authentication

| ID | Severity | Finding / baseline reference | Required correction and acceptance |
|---|---|---|---|
| H06 | High | Boot rollback accepts incompletely verified releases; healthyAt premature — `app.js:83,186` | Require verified complete release/receipt and runtime readiness; write healthy state only after successful startup; test corrupt/incomplete release and rollback. |
| H07 | High | Deployment health accepts Setup Mode — `src/routes.mjs:348`, `lib/deployment.mjs:275` | Distinguish liveness from readiness; deployment requires connected DB, expected instance/version/schema and non-setup state; test failure and valid install without breaking initial setup. |
| H08 | High | Malformed optional SMTP causes boot failure — `src/config.mjs:33` | Keep application available on bad optional SMTP config; surface sanitized delivery/config errors; test invalid sender, port, security, missing password and valid mock delivery. |
| H09 | High | General task PUT bypasses completed-task reopen permissions — `src/routes.mjs:3321` | Enforce shared server-side status transition authorization across all paths; test permitted reopen and denied direct update. Preserve existing authorized edits. |
| H10 | High | Argon2 hash cannot verify on unsupported runtime downgrade — `src/crypto.mjs:64` | Ensure secure verification across supported runtimes or prevent unsupported downgrade before activation; preserve existing hashes, no weak fallback/reset. Test supported Node 22/24 combinations. |
| M03 | Medium | Failed invitation resend invalidates old working link; pending Super Admin restriction — `src/routes.mjs:4420` | Design safe resend lifecycle preserving usable old link on confirmed failure when appropriate, invalidating it on successful replacement; handle ambiguous delivery and concurrent activation securely. Test legitimate authorized pending-admin resend without weakening peer protection. |
| M04 | Medium | Audit hash coverage/verifier and silent append failures — `src/mysql-db.mjs:417` | Add versioned chain verification including relevant fields, safe legacy handling, serialized append and visible integrity failures; mandatory audit consistency for security mutations. Test tampering and write failure. |
| M09 | Medium | Public setup-status exposes DB metadata — `src/routes.mjs:436` | Minimize public response; restrict detailed diagnostics to authorized contexts; test pre/post setup without revealing secrets or internal DB metadata. |

**Phase prompt:** Resolve assigned H06–H10, M03, M04, M09 in small separately verified scopes. Coordinate shared files with other workers. Confirm rollback, health, authorization and runtime behavior with failure tests. No publication.

### Phase 4 — File preview, task and employee regression, notifications

| ID | Severity | Finding / baseline reference | Required correction and acceptance |
|---|---|---|---|
| M01 | Medium | Unsaved local image blocked by CSP — `public/app.js:5793`, `src/http.mjs:107` | Enable safe local image preview without broad CSP weakening; revoke object URLs; test actual visible image rendering in browser. |
| M02 | Medium | Native iframe PDF viewer lacks fallback and controls | Use secure PDF.js fallback/viewer, in-app zoom, page controls and fullscreen; preview without required manual download. Test visible pages for saved/local files, desktop/mobile viewport; keep unsupported-format download fallback. Real devices separately verified only when available. |
| M06 | Medium | Discussion attachment access checks first project only — `src/storage.mjs:849` | Evaluate all relevant authorized project associations without leaking data across boundaries; test authorized and unauthorized multi-project access. |
| M07 | Medium | Attachment-related deferred notification failures ignored — `public/app.js:6145` | Use reliable server-side delivery/retry or durable outbox as appropriate; surface failure and avoid duplicates; test outage/retry. |
| M08 | Medium | Mention ambiguity despite explicit selected ID — `src/routes.mjs:1900` | Respect authorized explicit IDs; avoid unintended same-name mentions; test duplicate names, access rules and notifications. |
| M10 | Medium | Delete User regression and PDF visual rendering gaps | Test existing deletion implementation on actual isolated MySQL: soft delete, session/token revocation, reassignment, history, rollback, concurrency and authorization; add PDF rendered-page checks with M02. Fix only demonstrated defects; do not duplicate existing functionality. |

**Phase prompt:** Implement assigned M01/M02/M06/M07/M08 or M10 only after relevant security/DB dependencies are verified. Use actual browser rendering and isolated MySQL regression tests. Verify that saved and unsaved files display inside the application without mandatory download. Do not rebuild existing Delete User unnecessarily.

### Phase 5 — Localization, dashboard and documentation

| ID | Severity | Finding / baseline reference | Required correction and acceptance |
|---|---|---|---|
| M11 | Medium | Native UI mostly Russian, server notifications not localized, native background push unconfirmed — `mobile/App.js` | Complete HY/RU/EN native UI and notification localization; verify/implement missing background push safely. Device-dependent checks remain unverified until performed on real supported devices. |
| L01 | Low | Security dashboard incident summary limited to 400, export 2000 — `src/routes.mjs:5717` | Accurate bounded aggregation and pagination/export; disclose limits and test large audit datasets without excessive resource use. |
| L02 | Low | Documentation overstates fullscreen and old audits | Align documentation with actual verified functionality and limitations; preserve truthful history and attribution. |

**Phase prompt:** Resolve assigned M11/L01/L02. Preserve translations, check native/web behavior, document actual limits and update current docs only with verified claims.

### Phase 6 — Independent final verification (no automatic fixes or release)

Verify all 50 original criteria below against the integrated candidate tree. Run targeted regressions and existing suite on isolated MySQL/MariaDB 10.11, supported Node 22/24, browser/hosting tests; verify priority/search/status combinations, existing Duplicate Task, integrations, backups and rollback. Record Chrome/installed PWA, physical Android/iOS, actual CloudLinux/cPanel/Passenger, real SMTP/Google/Nextcloud and load tests only when an authorized environment exists. Otherwise mark blocked/unverified. Do not use production credentials or trigger deployment. Review diffs and worklogs from all workers. Report exact test counts and readiness, residual risks and release recommendation. Stop for approval. No publication.

## 4. Original 50-criterion readiness matrix

Baseline codes: V=verified, D=defective, P=partial, U=unverified. Update a separate candidate column only after test evidence; original baseline never changes. Candidate starts blank, not zero. Each criterion has weight 1. A verified criterion requires relevant successful test or direct experiment on the candidate, not code presence or historical CI alone.

| ID | Criterion | Baseline | Candidate / evidence |
|---|---|---|---|
| R01 | Core CRUD | V | — |
| R02 | Duplicate Task | V | — |
| R03 | Completed task edit restrictions | D | — |
| R04 | Local file preview | D | — |
| R05 | Priority/search/status combined | U | — |
| R06 | MySQL live mode | V | — |
| R07 | Migration data comparison | V | — |
| R08 | Known schema upgrade | V | — |
| R09 | Transactions during connection loss | D | — |
| R10 | Migration checksum | D | — |
| R11 | MFA | V | — |
| R12 | Core RBAC/IDOR | V | — |
| R13 | Email/activation binding | D | — |
| R14 | Encryption key verification | D | — |
| R15 | Audit trail integrity | D | — |
| R16 | Protected users and roles | V | — |
| R17 | Mandatory deletion confirmation | V | — |
| R18 | Full soft delete/session revoke | U | — |
| R19 | Reassignment | U | — |
| R20 | History preservation | U | — |
| R21 | Localized email templates | V | — |
| R22 | Missing SMTP password handling | V | — |
| R23 | Other invalid SMTP settings | D | — |
| R24 | Resend old-link lifecycle | D | — |
| R25 | Deferred notification reliability | D | — |
| R26 | OAuth mock scenarios | V | — |
| R27 | SSRF protection | V | — |
| R28 | Internal storage import | V | — |
| R29 | Service failure isolation | V | — |
| R30 | Real external accounts | U | — |
| R31 | Desktop browser | V | — |
| R32 | Mobile viewport | V | — |
| R33 | Android/iOS build | V | — |
| R34 | Complete PDF viewer | P | — |
| R35 | Real installed PWA/device tests | U | — |
| R36 | Encrypted DB recovery | V | — |
| R37 | Checksum/tamper checks | V | — |
| R38 | Self-contained export | D | — |
| R39 | Verified retention | D | — |
| R40 | Boot rollback checks | D | — |
| R41 | Stable SQL query count | V | — |
| R42 | Passenger CI | V | — |
| R43 | Health acceptance | D | — |
| R44 | Runtime downgrade/password compatibility | D | — |
| R45 | Real load testing | U | — |
| R46 | Web dictionaries | V | — |
| R47 | Current version/credits | V | — |
| R48 | Native AM/EN | P | — |
| R49 | Notification language | D | — |
| R50 | Regression coverage of new critical scenarios | P | — |

Candidate readiness = verified criteria / 50 × 100. Show V/D/P/U counts summing to 50 after full assessment. Until all assessed, unassessed criteria are U, not silently carried forward as V. Additional findings remain separately tracked even if not represented by a dedicated criterion. Open Critical issues prohibit a release-ready conclusion regardless of percentage.

## 5. Shared status and append-only work logs

Allowed issue states: `OPEN_BASELINE`, `CLAIMED`, `IN_PROGRESS`, `BLOCKED`, `FIXED_UNVERIFIED`, `VERIFIED_LOCAL`, `VERIFIED_INTEGRATED`, `ALREADY_FIXED_VERIFIED`, `DEFERRED_APPROVED`. A claim is not proof of completion. External verification gaps must be explicit. Only coordinator edits this consolidation table after receiving logs; other workers append their own log files. Do not delete old entries.

| Issue IDs | Worker | Workspace / base SHA | Status | Evidence / last update |
|---|---|---|---|---|
| C01–C02 | Unassigned | — | OPEN_BASELINE | Source audit |
| H01–H10 | Unassigned | — | OPEN_BASELINE | Source audit |
| M01–M11 | Unassigned | — | OPEN_BASELINE | Source audit |
| L01–L02 | Unassigned | — | OPEN_BASELINE | Source audit |

### Work log entry template (copy for each issue, append at each checkpoint)

```markdown
## <ISO-8601 timestamp with offset> | <worker-id> | <issue-id>
- Status / prior status:
- Workspace, branch, base SHA:
- Assigned scope / reserved files (coordinator confirmation):
- Pre-existing changes observed (do not attribute to yourself):
- Reproduction / findings and evidence:
- Changes made: relative file path + function/symbol + concise change + reason:
- DB/API/config/dependency compatibility impact:
- Tests: command, environment/runtime, passed/failed/skipped, actual result:
- Blockers / remaining risk / unverified checks:
- Affected criteria Rxx and proposed candidate status with evidence:
- Git status/diff stat (sanitized; distinguish own vs other changes):
- Handoff: next action, released/reserved files, ownership:
- Publication: no commit/push/merge/tag/release/deploy; note any exception only if explicitly authorized.
```

### Coordinator final report template

- Candidate branch/base SHA and exact tested tree/diff identifier:
- Workers, issue IDs, actual modified paths/symbols and worklog links:
- Open / blocked / fixed-unverified / verified issues by severity:
- Original 48% vs candidate verified % (V/D/P/U counts, all 50 criteria):
- Test commands and actual counts, environment failures, skipped/unverified:
- Data/schema/backup compatibility and security review:
- Remaining Critical/High risks and release readiness:
- No publication without explicit owner approval.

## 6. Master prompt for any assigned worker

Read this report and existing repository worklogs. Inspect current branch, HEAD, diffs, and the latest accessible remote refs without merging or replacing existing changes. Work only on the issue IDs explicitly assigned by the coordinator. If none are assigned, select only the first available Critical issue after confirming exclusive ownership; if unavailable or overlapping, audit only and report the blocker. Do not repeat existing fixes. Reproduce, implement, add targeted tests, run relevant regressions in isolated environments, and update your append-only worklog after each issue. Provide actual evidence and report in Armenian. Never commit, push, merge, tag, bump versions, release, deploy, dispatch CI or modify production/.env without separate authorization. Stop after the assigned scope and handoff.


## 7. Register publication and documentation handoff

- 2026-12-13: Codex imported the owner-provided register and linked the preserved original audit. No finding was marked fixed or verified by this documentation task.
- The owner explicitly authorized publishing these reports and AI accountability instructions. This authorization does not authorize application fixes, tags, releases, deployments or manual CI dispatch.
- Work log: [Codex documentation publication](worklogs/codex-2026-12-13-documentation.md).
- Baseline percentages and all 50 criterion states remain unchanged; no candidate readiness is claimed.

## 8. 2026-12-13 — safe update and zero unnecessary delay

- Status: `FIXED_UNVERIFIED` for the requested local update-flow scope. The source changes are complete, but the MySQL-backed end-to-end update test could not run in the current environment because no isolated MySQL/MariaDB server is available.
- Worker/workspace: Copilot CLI (`copilot-safe-update`), `E:\AppS\smarttech-pm\smarttech-pm-server`, branch `main`. The repository root has no `HEAD`/base commit and all project directories were already untracked; no commit, push, release or deployment was performed.
- Modified application files:
  - `lib/maintenance.mjs`: completed update jobs no longer create a one-minute hold; public status is active only while queued/running.
  - `public/maintenance.js`: removed the artificial countdown and one-second completion delay; displays real phase/progress percentages and reloads after readiness verification.
  - `lib/deployment.mjs`: downloads into an isolated temporary directory, validates the SHA-256 bundle there, verifies the staged release files after dependency install/build, and distinguishes initial Setup Mode provisioning from production health.
  - `lib/recovery.mjs`: allows signed source-file verification to ignore generated `node_modules` dependencies while continuing to reject modified or missing source files.
  - `tests/maintenance.test.mjs`: updates the maintenance-status regression for immediate completion.
  - `tests/deployment.test.mjs`: adds interrupted-download and missing-file update failure cases alongside existing successful update, corrupt digest, startup failure and rollback coverage.
- Test results:
  - `node --check lib/deployment.mjs`, `node --check lib/maintenance.mjs`, `node --check lib/recovery.mjs`, `node --check public/maintenance.js`: passed.
  - `node --test tests/maintenance.test.mjs`: 2 passed, 1 failed because the test's isolated MySQL server was unavailable (`MYSQL_UNAVAILABLE`). The changed immediate-completion test passed.
  - `node --test --test-name-pattern='maintenance closes immediately' tests/maintenance.test.mjs`: 1 passed.
  - `node --test --test-name-pattern='rejects malformed deployment packages' tests/deployment.test.mjs`: 1 passed.
  - `node --test --test-name-pattern='verifyInstalled and inspect' tests/deployment.test.mjs`: 1 passed, including generated `node_modules` tolerance with exact source-file verification.
  - Full `node --test tests/deployment.test.mjs`: 4 passed, 1 failed before assertions because isolated MySQL/MariaDB was unavailable (`MYSQL_UNAVAILABLE`), 1 skipped on Windows (`dispatch.sh` Linux-only).
  - Full MySQL-backed deployment/update test was not executable in this environment; the failure was infrastructure-only, not an application assertion failure.
- Safety and compatibility:
  - Current release remains active while the downloaded asset is staged and inspected. A new release directory is written only after bundle validation; dependency installation/build and exact source-file verification happen before activation.
  - Production activation rejects Setup Mode. Initial deployment may explicitly accept provisioning-only health, but it does not write a verified-production healthy mirror.
  - Existing database backup, migration compatibility, pointer restore, automatic rollback and `.env`/attachment/user-data preservation paths remain in use.
- Remaining risks:
  - Full successful-update, interrupted-download, missing-file, startup-failure and automatic-rollback execution requires an authorized isolated MySQL/MariaDB server.
  - Browser/PWA reload timing needs a real installed-PWA check because the server-ready path was tested by source inspection and unit tests, not a physical browser/device.
  - No external deployment or production credentials were used.
- Publication: no commit, push, merge, tag, release, deployment or CI dispatch.
+
## 2026-12-14 — Codex: push and safe-update verification

- Scope: read-only implementation/Git/CI verification requested by user; only this audit appendix and individual log written. Base HEAD `7bc67eb599705a74889846e16425a753c0269f14`, workspace `E:\AppS\smarttech-pm\smarttech-pm-server`.
- Confirmed by fresh `git fetch origin main`: HEAD equals origin/main; ahead/behind 0/0; initially clean working tree. v1.8.1 code is committed as `1764ff6791ff86d15e77de425f6a2673b67b5d06`; report commit is `7bc67eb`. Push succeeded. No v1.8* remote tag; latest published release is v1.7.9. The earlier “no publication” audit text is historical, not current.
- Root-directory confusion: parent `E:\AppS\smarttech-pm` is a separate Git workspace listing the project directory as untracked. Git diagnosis must use the server repository above.
- GitHub run https://github.com/RoyalArm001/smarttech-pm/actions/runs/49120982809 : 2 successful verification jobs (mobile, mysql-staging), 6 failed (four server runtimes at npm test; browser at node tests/browser-integrations.mjs; hosting at bash tests/passenger.sh), Publish skipped. Previous code run 49120947559 also failed. Publish requires a version tag and successful dependencies; pushing main alone does not publish a release.
- Full job log API returns HTTP 403; public annotations contain only exit code 1. Exact failing assertions/root causes and CI test counts are unavailable. No speculative CI fix performed.
- Confirmed implemented: artificial hold/countdown removed (previous source used 60 seconds, not 30); status shows real phase/progress; isolated asset staging, bundle SHA-256/manifest/runtime checks, locked dependency build, staged source verification before pointer activation; strict production health and separate initial provisioning path; existing previous-release/rollback/worker-lock/event logging paths retained.
- Confirmed incomplete: application availability during preparation. maintenanceStatus marks queued/running install jobs active, admitRequest rejects requests while active, and runWorker drains before download/build. The old pointer stays active but workspace API availability is suspended during preparation. Earlier wording “current release remains active” must not be read as uninterrupted availability.
- Remaining risk: public/maintenance.js busy completion calls freshPage with force:true, bypassing reload-loop guard; full installed-PWA behavior not verified. Presence of rollback/locking code is not proof of successful startup-failure/rollback recovery.
- Tests rerun: maintenance immediate completion and drain tests 2 passed; deployment malformed-path package rejection and installed-file integrity/legacy compatibility tests 2 passed; external-security tests 6 passed. Total selected tests: 10 passed, 0 failed, 0 skipped. These are not the full suite and do not validate all corrupt/missing/interrupted-download/rollback scenarios.
- End-to-end successful update, corrupted/missing payload, interrupted download, startup failure and automatic rollback remain unverified here; prior isolated-MySQL runs were blocked. Live provider/device/production checks not performed.
- Readiness baseline unchanged. No source, schema, .env, credentials, data or production modifications. No new commit/push/tag/release/CI dispatch during this verification.
- Next handoff: obtain authorized CI log access, fix exact failures, preserve working-version availability through preparation, test rollback and reload-loop scenarios, then rerun CI. Release publication must follow verified checks and explicit authorization.

## 2026-12-14 — CI corrections in progress (Codex)

CI logs retrieved; previous access blocker resolved. Exact failures involve old public-health assertions, config-only environment rejection, lost worker/proxy health options, old preview selectors and obsolete Setup reactivation expectations. Product corrections and regression updates are recorded in [worker log](worklogs/codex-2026-12-14-ci-fixes.md). Build and 8 targeted tests passed; complete CI verification pending. No release or production deployment.

CI follow-up: ea8d8cd pushed; run 49221229241 passed browser/hosting/mobile/mysql-staging, server matrix still failed (Node 24: 73/77 passed). Exact remaining installer/recovery-contract causes corrected; next CI pending. Details in the Codex CI worklog.
