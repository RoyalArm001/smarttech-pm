# SmartTech PM — Antigravity Comparative & Update Audit Log (2026-12-14)

- **Worker:** Antigravity
- **Mode:** Audit only (no application code, config, `.env`, DB, commit, push, release, or deployment changes).
- **Audited repo HEAD:** `5ce9e5f42204a84853cfcaf9ee8191ec1b5e8f53` (`v1.8.1`, schema `16`).
- **Live website inspected non-destructively:** `https://bebest.am` — observed still serving **`v1.7.9`** (`build: 7de3ab1f11867af8cfc12827`, `10.11.20-MariaDB-cll-lve`, `schemaVersion: 016`).

## Update mechanism verification

1. **Why 60-second countdown still appeared on live site:** Live `https://bebest.am/api/v1/maintenance` returned `startedAt: 2026-12-14T06:48:11.000Z`, `holdUntil: 2026-12-14T06:49:11.000Z`, `version: "1.7.9"`, and live `https://bebest.am/maintenance.js` contains the v1.7.9 countdown (`'Пауза около минуты. Осталось секунд:'`) + `1000 ms` delay because `v1.8.1` has not been tagged/released to GitHub Releases (`publish` job skipped).
2. **Code in `v1.8.1` (`5ce9e5f`):** `lib/maintenance.mjs:10-24` removes `holdUntil`/`remainingSeconds`; isolated timing run measured `pack=38ms`, `inspect=18ms`, `extract=92ms`, `build=8172ms`, `verifyInstalled=322ms`, `drainRequests(idle)=2514ms`, `postDoneRead=7ms` with `activeImmediatelyAfterDone=false`. However, `admitRequest` (`src/http.mjs:396`) + `drainRequests` (`lib/deployment.mjs:450`) still trigger full `503 UPDATE_IN_PROGRESS` downtime throughout preparation (download/`npm ci`/build/sync), and `public/maintenance.js:217` triggers `freshPage(..., { force: true })` even after `status.state === 'failed'`.

## Verification summary

- Local (Windows, no MySQL): `25` non-hanging test files -> `31 pass / 31 fail (MYSQL_UNAVAILABLE) / 3 skip`; `2` files hung (`security-v132.test.mjs`, `welcome-email-and-profiles.test.mjs`); `node tests/browser-file-preview.mjs` -> `1/1 pass`; `external-security` + `health` + `i18n-ui` + `qr` -> `11/11 pass`.
- CI (`5ce9e5f`, run `49228430748`): `server (22/22.13.0/22.23.5/24)` -> `77/77 pass` each (`308/308`); `browser` -> `6/6 pass`; `hosting` -> `8/8 pass`; `mysql-staging` -> `1/1 pass` (`44` tables SHA-256 verified); `mobile` -> Android/iOS Expo bundles built; `publish` -> `skipped`.
- Documentation updated (read-only audit records only): `docs/audit/WORK-REPORT.md`, `docs/AI-PROMPTS.md`, `docs/audit/SmartTech-PM-Audit-2026-12-14-1110.hy.md`, and this log. Baseline `24/50 = 48%` and all prior developer records preserved intact; candidate verified readiness = `26/50 = 52%`.
