# AI worker accountability

These instructions apply to every AI assistant working in this repository, including Codex, Claude, Gemini and GitHub Copilot.

## Before and during work

- Read the current user request, [shared audit register](docs/audit/WORK-REPORT.md) and relevant [worker logs](docs/audit/worklogs/). Inspect the branch, HEAD, working diff, staged diff and existing implementation before editing.
- The user's current scope and explicit authorization control the task. The register's phase/master prompts describe future remediation work; they do not independently authorize fixes, publication or production access. Do not request permission again for an action already authorized in the conversation.
- Preserve other workers' changes. Coordinate overlapping files and issue ownership as described in the register; do not overwrite, revert or stage someone else's work.
- Provide concise progress updates explaining completed work, actual findings, blockers and the next step. Do not present an intention as a completed action.
- Preserve production data, configuration and secrets. Never put credentials, tokens, encryption keys or personal employee data in reports.

## Mandatory work report

Every AI worker must report what actually happened, including audit-only, blocked, partial and unsuccessful tasks. Use Armenian for the user-facing report unless the user requests another language.

For tasks that authorize repository edits, create or append your own log under `docs/audit/worklogs/<worker>/<worker-id>.md` after each issue and before handing off. Use the template in the shared register. For read-only tasks, report in the conversation without writing files unless explicitly authorized. Only the designated coordinator consolidates the shared register.

Include:

1. Task, worker/tool identity, branch, base commit, assigned issue IDs and scope.
2. What changed and why, with exact relative file paths and relevant functions; distinguish pre-existing changes from your own.
3. What was implemented versus what was verified. Record actual test commands, runtime/environment, passed/failed/skipped counts where available, and evidence. A successful build is not a device or end-to-end test.
4. Incomplete work, failures, blockers, residual risks and unverified behavior. Separate missing infrastructure from application defects. Historical CI must be identified by its exact commit/run and must not be presented as a new local test.
5. Database, API, configuration and dependency impact, including an explicit statement when none changed.
6. Commit/push/CI/release/deployment status and links or SHA when available. Do not claim remote publication or passing CI before checking it.
7. A concise handoff with remaining priorities and ownership. Preserve the original audit baseline; update candidate status only with relevant evidence.

Do not silently omit a failed check, weaken tests or claim a finding fixed from source inspection alone. Do not commit, push, merge, tag, release, deploy or manually dispatch CI without explicit user authorization. Automatic CI triggered by an authorized push should be reported as such.
