# Codex — Phase 1 Critical remediation work history

Append-only worker log. This file is not a shared ownership lock. The original audit and register history are preserved.

## 2026-12-13T15:00:21+04:00 | codex-phase1 | C01

- Status / prior status: `BLOCKED` / `OPEN_BASELINE`; inspection only, no claim of exclusive ownership or completed remediation.
- Worker: Codex (OpenAI), current conversation's primary agent.
- Workspace: `E:\AppS\smarttech-pm\smarttech-pm-server`; branch: `main`; base SHA: `cba9aaca06ca0c8cfeaae7231f5225457587b2b3`.
- Task: Phase 1 only, C01 followed by C02, local development only. No commit, push, merge, release, tag, version bump, deployment, production access or `.env` modification is authorized for this phase.
- Pre-existing changes: working and staged trees were clean. `git fetch origin` succeeded; `HEAD...origin/main` was `0 0`. The provided work report already exists at `docs/audit/WORK-REPORT.md`, including the original baseline and all 50 criteria; it was read completely and not overwritten.
- Ownership: the shared register lists C01/C02 as Unassigned. Only this primary agent is visible in the current session; that does not establish ownership across other developers or worktrees. Asked the owner to confirm exclusive C01/C02 scope over `src/routes.mjs`, `src/auth.mjs`, `src/mysql-worker.mjs`, `src/mysql-db.mjs` and corresponding regression tests. The owner answered `չգիտեմ` (I do not know). Exclusive ownership is therefore unconfirmed. No source/test files are reserved or edited by this worker.
- Original problem: an activation token sent before an email change can remain usable for the pending account after its email changes.
- Current source evidence: `src/routes.mjs`, PUT `/api/users/:id`, updates the email and consumes password-reset tokens on `emailChanged`, but does not revoke account-activation tokens. `src/auth.mjs` functions `createActivationToken` and `inspectActivationToken` associate the activation with user ID and join the current email, without a stored issued-email binding. `consumeActivationToken` checks the account before asynchronous password hashing, then consumes the token and changes account state in a transaction. No correction to these paths is present in the inspected base.
- Reproduction limits: this is source inspection, not a current end-to-end or concurrency reproduction. No application behavior is newly counted as verified.
- Modified files/functions: only this worker log was added. No application function, test, schema or configuration was changed.
- Database/API/config/dependency impact: none.
- Actual checks: Git status, working/staged diffs, base/remote comparison, the existing worklog, the complete shared register, relevant activation/email-change functions and test coverage locations were inspected.
- Runtime/test prerequisites: no TCP listener was found on local ports 3306/3307; no `mysqld`, `mariadbd`, `mysql` or `mariadb` command or matching Windows service was found by the checks performed. No MySQL/MariaDB installation directory was found directly under `C:\Program Files`. These checks do not rule out an isolated environment elsewhere, but none is identified or authorized for use. No Docker/database software was installed and no production credentials were read.
- Tests: no automated application tests were executed in this phase (0 passed / 0 failed / 0 skipped executions). Required isolated-MySQL regression testing is blocked before execution, not a passing test and not an application test failure. Historical CI and earlier audit results are not counted as verification of a fix.
- Blockers: coordinator-confirmed ownership and an identified isolated MySQL/MariaDB test environment.
- Readiness: original baseline remains 24/50 = 48%; no new candidate readiness is asserted. R13 remains a baseline defect, with no candidate fix or verification.
- Handoff: the designated coordinator must assign C01 and its file scope exclusively before editing. After assignment, reproduce the email-change/activation race, implement a compatible atomic correction, and add/run targeted regression tests against an authorized isolated MySQL database. Do not proceed into later remediation phases.
- Publication: no commit/push/merge/tag/release/deployment or CI dispatch in this phase. The existing `cba9aac` documentation commit belongs to the preceding separately authorized publication task.

## 2026-12-13T15:00:21+04:00 | codex-phase1 | C02

- Status / prior status: `BLOCKED` / `OPEN_BASELINE`; independent source inspection only while C01 ownership remains unresolved.
- Worker/workspace/base: Codex (OpenAI); `E:\AppS\smarttech-pm\smarttech-pm-server`; `main`; `cba9aaca06ca0c8cfeaae7231f5225457587b2b3`.
- Ownership: unconfirmed, as recorded above. No file claim or cross-worktree lock is implied by this log.
- Original problem: connection replacement can silently lose transaction state or repeat an already executed write.
- Current source evidence: `src/mysql-worker.mjs`, `ensureConnected`, opens a replacement connection without guarding active transaction state. The `tx_end` branch can reconnect before COMMIT/ROLLBACK. The ordinary query branch retries the same SQL for dropped connections whenever `!inTransaction`, without limiting replay to proven-safe operations. `src/mysql-db.mjs`, `wrapMysqlHelpers().tx`, depends on these worker operations for begin/commit/rollback. These paths are unchanged in the inspected base.
- Reproduction limits: no live MySQL fault-injection test was run; no fix or successful transaction behavior is claimed.
- Modified files/functions: only this worker log; no application or test code changes.
- Database/API/config/dependency impact: none.
- Actual checks: relevant worker state transitions, database wrapper transaction handling and isolated test helpers were read. Environment checks are recorded in C01 above.
- Tests: 0 new application-test executions; isolated MySQL connection-loss/uncertain-commit tests remain blocked before execution. No historical test is represented as current evidence.
- Blockers/dependencies: C01-first task order, coordinator-confirmed C02/file ownership, and an identified isolated MySQL/MariaDB test environment.
- Readiness: R09 remains a baseline defect; overall baseline stays 48%, with no new candidate score. Baseline findings remain 2 Critical / 10 High / 11 Medium / 2 Low; none was closed by this phase.
- Handoff: after coordinated C01 handoff, assign C02 exclusively; reproduce connection loss during transactions, writes and commit, then implement and test transaction pinning, safe failure and explicit uncertain outcomes without blind write replay.
- Consolidation: the designated coordinator should append the blocked status and this worklog link to the shared register. This worker did not alter that shared consolidation table without a confirmed coordinator role.
- Publication: none during this phase. No changes are staged.
