# Developer Worklog — Antigravity (`v1.8.3` Safe Release & MariaDB 10.11 Upgrade Verification)

- **Worker:** Antigravity (Google DeepMind agent)
- **Date:** 2026-12-14
- **Baseline commit:** `a2dd636616e58b90e704b60a96e11edab408f5b4` (`v1.8.2` untouched)
- **Target version:** `1.8.3` (tag `v1.8.3`)

## Summary of Changes

1. **Deployment Backup & npm Cache Hardening (`lib/deployment.mjs`):**
   - `backup()` now invokes `loadConfig(runtimeEnv, { lenientSmtp: true })` so pre-update backups do not fail when optional SMTP configuration is invalid.
   - `build()` explicitly sets `npm_config_logs_dir` inside `tmp/npm-cache` and `npm_config_update_notifier=false`.
2. **MariaDB 10.11 Direct `v1.7.9 -> v1.8.3` Apache/Passenger Integration Test (`tests/mariadb-upgrade-ci.mjs`, `tests/passenger.sh`, `.github/workflows/ci.yml`):**
   - Configured official `mariadb:10.11` service inside the CI `hosting` job on port `3307`.
   - Verifies MariaDB `10.11`, boots real `v1.7.9` under Apache + Phusion Passenger, seeds historical migration ledger state + invalid optional SMTP + business records, performs full `runWorker(..., 'install')` to `1.8.3`, validates signed health, encrypted backup, failed-release quarantine, automatic rollback, and absence of artificial 30s/60s maintenance timers.
3. **Version, Documentation & Published Release Verification:**
   - Updated `version.json`, `package.json`, `package-lock.json`, `public/manifest.webmanifest`, `README.md`, `CHANGELOG.md`, `docs/AI-PROMPTS.md`, `docs/audit/WORK-REPORT.md`, `docs/audit/SmartTech-PM-v1.8.3-Release-Report-2026-12-14.hy.md`, and `tests/external-security.test.mjs` to `1.8.3`.
   - Tagged `v1.8.3` at `beb0f4be4a91499c0ad9f26c1d29f2198d6d00b1`: CI Run `49295177600` passed `9/9` including `publish`; downloaded `smarttech-pm.json` (`6,018,711` B) and verified exact SHA-256 match against `SHA256SUMS.txt` (`6c96a609cab48826c12746468379d560b8e1574710f7b5fd2e96f38081ebb718`) and `inspect()` (`113` files). `v1.8.2` untouched at `2628f0c260ab509c2eaa5e4552fb95c43219be90`.
