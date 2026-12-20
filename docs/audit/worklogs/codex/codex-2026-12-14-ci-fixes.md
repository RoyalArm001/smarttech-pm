# Codex CI corrections — append-only

## 2026-12-14 — CI-FIX: implementation and first validation

- Worker Codex; E:\AppS\smarttech-pm\smarttech-pm-server, main, base 7bc67eb599705a74889846e16425a753c0269f14. User authorized fixes and push. Prior audit entries preserved.
- Retrieved exact server/browser/hosting logs from run 49120982809 using existing Git authentication and a credential-free signed artifact redirect. Earlier log-access blocker resolved; no credentials printed or saved.
- Product fixes: src/config.mjs loadConfig now accepts complete environment-injected settings without physical .env while preserving permanent lock and missing-secret rejection. scripts/worker.mjs forwards explicit initial-provisioning health options.
- tests/diagnostic-health.mjs and tests/{autoupdate,deployment,environment-parity,recovery,setup-wizard}.test.mjs preserve instance/database assertions using signed private health; public health must remain minimal. Setup tests now assert locked installations reject lost configuration. Legacy migration fixture explicitly models a never-locked legacy installation.
- tests/installer.test.mjs forwards signed headers through fixture proxy; tests/browser-integrations.mjs asserts loaded images in current viewer; tests/bug-audit.test.mjs marks token fixture as authorized Setup Mode; tests/passenger.sh checks private-field absence and locked configuration-loss rejection. tests/external-security.test.mjs adds injected-config regression.
- Local: npm run build passed; external-security 7 passed, token test 1 passed. Browser-preview standalone test initially failed at employee-menu visibility after viewport/fullscreen transitions; tests/browser-file-preview.mjs separates the independent menu fixture by reloading after setting viewport. Retest pending.
- Full MySQL/Apache/Linux checks require GitHub Actions; no local database/Docker installation. No disabled tests or weakened CI gates. No schema, production, .env, keys, dependency, version, tag or release changes.
- Status: local fixes, CI pending. Remaining safe-update availability/reload-loop findings are separate from these exact CI failures. No readiness score asserted.

- Browser regression rerun: 1 scenario passed, 0 page errors, no required downloads.

## Follow-up ? run 49221229241

- Commit ea8d8cd pushed successfully. Browser, hosting, mobile and mysql-staging passed. Server (24): 77 tests, 73 passed, 4 failed, 0 skipped; all four server matrix jobs failed. Exact logs retrieved.
- Follow-up fixes: scripts/cpanel-install.sh explicitly requests initial-provisioning health via scripts/worker.mjs; normal health remains strict and provisioning still requires unconfigured/unlocked state. The final installer check had incorrectly applied production readiness to a fresh installation awaiting Setup.
- tests/dual-db.test.mjs now explicitly models a never-locked legacy recovery fixture, rather than accidentally creating a permanent marker while seeding. tests/setup-wizard.test.mjs moves recovery detail assertions to authenticated setup/config and checks public omission. tests/welcome-email-and-profiles.test.mjs verifies minimal public health plus actual runtime setupMode.
- Syntax and diff checks passed. No test skipped; no protection weakened. Second CI pending.
