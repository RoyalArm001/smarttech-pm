# SECURITY AUDIT — SmartTech PM v1.3.2

| | |
|---|---|
| Baseline | `v1.3.1` (`origin/main` @ `2db6b06`) |
| Branch | `security/v1.3.2-hardening` |
| Date | 2026-12-08 |
| Commits | see section 9 |
| Pull Request | see section 9 |
| Production | **not deployed**. Deploying needs the administrator's confirmation |

**Overall status.** All Critical and High findings from the v1.3.2 scope are fixed in code and covered by regression tests that were actually run (section 6). The system is **not** declared fully secure: section 10 lists the remaining risks, all of which are Medium or Low. Two of them must be closed on the server: configuring SMTP and enrolling 2FA for privileged accounts. Before staff use it in production, the PR must pass CI, be reviewed and approved, and be deployed in the tested order (section 8).

All tests ran on isolated, temporary, synthetic data. No production database was used.

---

## 1. Findings

### F-1. MFA setup bypass

| | |
|---|---|
| **Severity** | Critical |
| **Affected File** | `src/auth.mjs` (`setupMfa`, `confirmMfa`), `src/routes.mjs` (`/api/auth/mfa/setup`, `/confirm`) |
| **Root Cause** | In v1.3.1, `POST /api/auth/mfa/setup` needed only a session. It immediately ran `UPDATE users SET mfa_secret_enc = <new>, mfa_enabled = 0`, with no password and no current code. Anyone holding a stolen cookie or token could therefore turn off the victim's active 2FA and attach their own authenticator. In addition, a TOTP code stayed valid for the whole window and could be replayed. |
| **Implemented Fix** | <ul><li>Setup requires `currentPassword`. If 2FA is active, it also requires a valid current `code`.</li><li>The new secret is only staged (`mfa_pending_secret_enc`, 10-minute TTL, its own AAD). The active secret keeps working until confirmation.</li><li>`confirm` checks the code against the staged secret. In one transaction it swaps the secret, rotates the recovery codes and revokes all other sessions.</li><li>Each TOTP time step is accepted once per user (`mfa_last_used_step`, atomic compare-and-set).</li><li>Audit entries: `auth.mfa_setup_started`, `auth.mfa_setup_denied`, `auth.mfa_confirm_failed`, `auth.mfa_enabled`, `auth.mfa_replaced`.</li><li>Web: the setup and replace forms ask for the password and code. Mobile: no changes needed.</li></ul> |
| **Regression Test** | `tests/security-v132.test.mjs` → "MFA: re-setup cannot disable active MFA, needs password + current TOTP, staged secret, no TOTP replay" |
| **Test Result** | Passed on Node 22.13.0, 22.23.5 and 24.23.0 |
| **Current Status** | Fixed |
| **Remaining Risks** | Whoever knows both the password and a current code (or a recovery code) can replace 2FA. That is by design. |

### F-2. RBAC hierarchy: peer takeover, reset token returned in responses

| | |
|---|---|
| **Severity** | Critical |
| **Affected File** | `src/rbac.mjs`, `src/routes.mjs` (users routes), `public/app.js` |
| **Root Cause** | <ul><li>`allowedTargetRolesForActor('admin')` included `admin`, and `canActorManageUser` let an Admin manage other Admins. An Admin could change another Admin's e-mail or password, or issue a reset for them, and so take the account over.</li><li>`POST /api/users/:id/password-reset` returned `resetToken` in the response, so the caller could set the password themselves.</li><li>There was no common "strictly lower rank" rule for security operations.</li></ul> |
| **Implemented Fix** | <ul><li>Strict rank: Super Admin > Admin > HR > Manager > Employee.</li><li>`allowedTargetRolesForActor`: Admin → HR, Manager, Employee; HR → Manager, Employee.</li><li>`canActorManageUser` allows only targets of strictly lower rank, except for Super Admin. Nobody can raise their own role.</li><li>New `canActorManageSecurity` covers reset mail, e-mail/password change, unlock and 2FA reset. These are never allowed on oneself or on a peer — not even Super Admin → Super Admin.</li><li>`canActorRevokeSessions`: Super Admin may revoke anyone's sessions.</li><li>The last active Super Admin is protected (existing check kept).</li><li>Changing a user's e-mail revokes their sessions and their open reset tokens.</li><li>The reset endpoint sends an e-mail and returns `{ok, delivered, expiresAt}`. No token appears in any response.</li><li>New `POST /api/users/:id/mfa-reset` (Super Admin, Admin).</li><li>Every denial is audited with status `denied`. All checks run on the server.</li></ul> |
| **Regression Test** | "RBAC: strict hierarchy for security operations, no self-escalation, last Super Admin protected, no reset token in responses"; the updated `tests/security-auth-rbac-api.test.mjs` |
| **Test Result** | Passed (all 3 Node versions) |
| **Current Status** | Fixed |
| **Remaining Risks** | <ul><li>Super Admin cannot reset a peer Super Admin's password or 2FA. If the only Super Admin loses both factors, recovery goes through the server CLI `scripts/reset-mfa.mjs` (needs shell access, audited).</li><li>Unchanged existing rule: a task watcher can read the task's project.</li></ul> |

### F-3. Lockout DoS (account lockout by failed logins)

| | |
|---|---|
| **Severity** | High |
| **Affected File** | `src/auth.mjs` (`loginWithPassword`, rate limiting), `src/http.mjs`, `src/routes.mjs` |
| **Root Cause** | <ul><li>v1.3.1 set `users.locked_until` after 5 failures on an e-mail. Anyone who knew an address, including the Super Admin's, could keep that account locked indefinitely.</li><li>The IP limit (15 per 15 min) used the client IP derived from spoofable headers (F-5).</li><li>Under Passenger (Unix socket, empty peer address) every client probably fell into one IP bucket, so 15 failures from anyone would block sign-in for everyone. This comes from reading the code and was not checked on real Passenger.</li></ul> |
| **Implemented Fix** | <ul><li>Failed logins no longer lock the account (`locked_until` is not set automatically).</li><li>Buckets: per IP — 30 failures in 15 minutes, then a 15-minute block. Per email+IP — a progressive delay of 2 s, 4 s … 30 s after the 2nd failure, and a 15-minute block after 5 failures.</li><li>Responses are `429` with `Retry-After`.</li><li>Account-level detection: more than 20 failures per account per hour turns on protected mode. Sign-in then works only from trusted devices, i.e. devices that previously completed a full login: HttpOnly `dt` cookie on web, `deviceToken` on mobile, 90 days, stored as SHA-256. Others get `429 ACCOUNT_PROTECTED`.</li><li>The owner is notified by e-mail, at most once per 6 hours.</li><li>Safe recovery: a successful password reset by e-mail registers the device as trusted.</li><li>The client IP is taken only from trusted proxies (F-5), so a distributed attack does not create new buckets through `X-Forwarded-For`.</li><li>`/api/mobile/login` is included in `sensitiveLimiter`.</li></ul> |
| **Regression Test** | "Login protection: distributed attack cannot lock out Super Admin; trusted device keeps access; progressive delay per IP+account"; the "Proxy headers" test checks that a spoofed `X-Forwarded-For` does not bypass the limit |
| **Test Result** | Passed (all 3 Node versions) |
| **Current Status** | Fixed |
| **Remaining Risks** | <ul><li>**No CAPTCHA, deliberately.** It would need third-party scripts and a weaker CSP.</li><li>During an account-level attack, a legitimate user on a **new** device cannot sign in for up to an hour. Their way back is a password reset by e-mail, which needs SMTP (R-1).</li><li>Without SMTP, attack notifications are not sent; they are recorded in the audit log as `failure`.</li></ul> |

### F-4. `REQUIRE_MFA_FOR_PRIVILEGED` was not enforced

| | |
|---|---|
| **Severity** | High |
| **Affected File** | `src/config.mjs`, `src/auth.mjs`, `src/http.mjs`, `src/routes.mjs`, `public/app.js`, `mobile/App.js` |
| **Root Cause** | <ul><li>In v1.3.1 the flag was only read into the config and was not used anywhere.</li><li>The v1.3.1 `.env.example` shipped `REQUIRE_MFA_FOR_PRIVILEGED=0`.</li></ul> |
| **Implemented Fix** | <ul><li>In production the policy is always on for super_admin, admin and hr; an old `=0` is ignored. Outside production, `=1` turns it on.</li><li>Without 2FA these roles get only a restricted session (`sessions.mfa_restricted=1`, 15 minutes, never extended, no refresh token).</li><li>A restricted session can reach only `/api/auth/me`, 2FA setup/confirm, password change and logout. Everything else returns `403 MFA_SETUP_REQUIRED`.</li><li>The rule is checked on every request, so existing full sessions and refresh tokens of such users become restricted immediately. Refresh is refused.</li><li>After 2FA is confirmed, the session is replaced by a full one.</li><li>Privileged users cannot turn 2FA off.</li><li>Existing Super Admin: on next sign-in they see the enrolment screen. No lockout — tested in the real update (section 8).</li><li>Mobile: a restricted session is not stored; the app tells the user to enrol 2FA in the web version.</li></ul> |
| **Regression Test** | "Mandatory MFA for privileged roles: restricted session only, no refresh token, existing sessions restricted, safe enrolment"; the update E2E (section 8) |
| **Test Result** | Passed (all 3 Node versions; E2E on Node 22.23.5) |
| **Current Status** | Fixed |
| **Remaining Risks** | <ul><li>The mobile app has no own enrolment screen; privileged users must use the web version.</li><li>After the update, every privileged account must enrol 2FA (R-2).</li></ul> |

### F-5. Proxy headers trusted without checking the peer

| | |
|---|---|
| **Severity** | High |
| **Affected File** | `src/http.mjs` (`getClientIp`, `isHttpsRequest`, `isAllowedHost`, HTTPS redirect), `src/config.mjs` |
| **Root Cause** | <ul><li>`getClientIp` took the **left-most** `X-Forwarded-For` value, which the client controls, so the IP could be spoofed and rate limits bypassed.</li><li>`X-Forwarded-Proto` was trusted from **any** peer whenever `TRUST_PROXY=1`, so the HTTPS redirect could be bypassed.</li><li>The `Host` header was not validated.</li><li>`TRUSTED_PROXIES` accepted values that could not be parsed.</li></ul> |
| **Implemented Fix** | <ul><li>`X-Forwarded-*` headers are read only when `TRUST_PROXY=1` and the TCP peer is in `TRUSTED_PROXIES`. The Passenger Unix socket counts as the trusted local web server.</li><li>Client IP: the right-most `X-Forwarded-For` hop that is not a trusted proxy. A malformed hop falls back to the socket peer.</li><li>Only the last `X-Forwarded-Proto` value counts.</li><li>`Host`/`X-Forwarded-Host` must be the `APP_URL` host, an `ALLOWED_HOSTS` entry or loopback; otherwise `421`.</li><li>The `308` redirect target is built only from `APP_URL` + path, never from headers: no open redirect, no loop behind TLS termination. `HTTPS_REDIRECT=0` is available as a fallback.</li><li>`TRUSTED_PROXIES` accepts literal IPs only; anything else stops startup.</li><li>Cookies: `Secure` in production (unchanged).</li><li>Settings are documented in `.env.example` and `API_SECURITY.md`.</li></ul> |
| **Regression Test** | "Proxy headers: X-Forwarded-* trusted only from trusted peers; Host allow-list; HTTPS redirect without open redirect" |
| **Test Result** | Passed (all 3 Node versions) |
| **Current Status** | Fixed |
| **Remaining Risks** | Not checked on real cPanel Passenger/Apache. The Unix-socket behaviour is covered by a unit test that simulates an empty `remoteAddress`. After deployment, check that the HTTPS redirect does not loop. If it does, set `HTTPS_REDIRECT=0` (Apache "Force HTTPS" stays on). |

### F-6. Password recovery without a delivery channel; reset tokens in API responses

| | |
|---|---|
| **Severity** | High (combined with F-2) |
| **Affected File** | new `src/mail.mjs`; `src/auth.mjs`, `src/config.mjs`, `src/routes.mjs`, `public/app.js`, `public/index.html` |
| **Root Cause** | <ul><li>v1.3.1 had no mail transport.</li><li>Self-service `request` created a token that could never be delivered.</li><li>The admin endpoint returned the token to the admin (F-2).</li></ul> |
| **Implemented Fix** | <ul><li>Dependency-free SMTP client: implicit TLS (465) or mandatory STARTTLS (587). If STARTTLS is not offered, the connection is aborted.</li><li>TLS ≥ 1.2 with certificate and host-name verification; optional `SMTP_CA_FILE`; plaintext only to a loopback MTA. AUTH PLAIN/LOGIN.</li><li>Settings: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`. The password is not an enumerable config property and is never logged.</li><li>Tokens: 32 bytes, stored as SHA-256, single use, 30-minute TTL; older open tokens are invalidated.</li><li>Limits: 3 per account and 10 per IP per hour.</li><li>The response does not depend on whether the address exists (no enumeration).</li><li>Without SMTP, `request` answers `503 SMTP_NOT_CONFIGURED` for every address; it never claims a mail was sent.</li><li>On delivery failure the token is invalidated and the admin gets `502 SMTP_DELIVERY_FAILED`.</li><li>A reset keeps the 2FA settings and revokes all sessions and refresh tokens.</li><li>The link is `APP_URL/#reset-token=…`. The fragment is not sent to the server; the web client removes it from the address bar and prefills the form.</li></ul> |
| **Regression Test** | "Password recovery by e-mail: one-time hashed tokens, no enumeration, MFA kept, sessions revoked, SMTP TLS verification" (fake SMTP server: plain, STARTTLS, implicit TLS, untrusted certificate refused) |
| **Test Result** | Passed (all 3 Node versions). The web UI was checked by hand in a browser: "Forgot password?" without SMTP, prefill from the link, admin dialog. |
| **Current Status** | Fixed in code; **not configured** in production (R-1) |
| **Remaining Risks** | <ul><li>Not tested against a real SMTP server.</li><li>A delivered link is only as safe as the employee's mailbox.</li></ul> |

### F-7. Real hosting username in public files

| | |
|---|---|
| **Severity** | Medium (information disclosure) |
| **Affected File** | `.env.example`, `CPANEL_INSTALLATION.md`, `DEPLOYMENT.md`, `DEPLOYMENT_REPORT.md`, `SECURITY.md`, `STORAGE_MANAGEMENT.md`, `scripts/cpanel-install.sh` (comments only) |
| **Root Cause** | The cPanel username and paths `/home/<user>/…` were written into the docs. |
| **Implemented Fix** | Replaced with the placeholder `CPANEL_USER` (63 occurrences). Scripts already use `$HOME`; their logic is unchanged. |
| **Regression Test** | `git grep` of the working tree: 0 occurrences |
| **Test Result** | Passed |
| **Current Status** | Fixed in current files. **It remains in git history** (introduced in commit `4cc779b`, v1.3.0). Per the requirements, history is not rewritten and nothing is force-pushed. |
| **Remaining Risks** | The username stays visible in history and in the published v1.3.0/v1.3.1 releases. It is not a secret on its own, but it simplifies targeted attacks. Recommendation: rely on SSH keys, disable password login for SSH/cPanel and keep 2FA on cPanel. |

**History secrets audit** (`git log --all -p`, all branches):
- searched for `PASSWORD|SECRET|KEY|TOKEN=<value>`, private-key headers, `ghp_`, `github_pat_`, `AKIA…` and `xox…`, plus every file ever committed with names like `.env`, `*.pem`, `*.key` or `*.db`;
- the only `ADMIN_PASSWORD=` hit is a test fixture that generates a random UUID;
- the only 64-hex string is a published SHA-256 checksum;
- the only committed `.env*` file is `.env.example`, with empty values;
- **no real secrets were found**, so no separate secrets report is needed;
- `.gitignore` covers `.env*`, `worker.env`, `*.db*`, `*.key`, `*.pem` and `shared/`.

### F-8. `/api/state` N+1

| | |
|---|---|
| **Severity** | Medium (performance / DoS potential) |
| **Affected File** | `src/routes.mjs` (`/api/state`, `withMembers`), `src/rbac.mjs` (`accessibleProjectIds`), migration 005 (indexes) |
| **Root Cause** | For non-admins, access was checked for each project and each task separately, and members were loaded per task. |
| **Implemented Fix** | <ul><li>One query builds the set of accessible projects, using the same rules as `canAccessProject`.</li><li>Tasks are selected with `json_each` + `EXISTS`; members are loaded in one batch.</li><li>Indexes `idx_project_members_project_user`, `idx_task_members_task`.</li></ul> |
| **Regression Test** | "/api/state: constant SQL query count (no N+1) with unchanged visibility rules"; benchmark in section 7 |
| **Test Result** | Passed. The query count no longer depends on data size, and visibility is unchanged (identical between v1.3.1 and v1.3.2 in the benchmark). |
| **Current Status** | Fixed |
| **Remaining Risks** | For Admins `/api/state` still returns every task. At 10,000 tasks that is ≈75 ms and a large response; pagination is a separate task. |

### F-9. Node.js 22.13: `/api/state` returned 500 (found while testing)

| | |
|---|---|
| **Severity** | High (availability at the minimum supported Node version) |
| **Affected File** | `src/rbac.mjs`, `src/routes.mjs` |
| **Root Cause** | The first version of the F-8 fix reused numbered SQL parameters (`?1`). `node:sqlite` in Node 22.13 rejects them with "column index out of range"; 22.23.5 and 24 do not. |
| **Implemented Fix** | Plain positional `?` parameters. |
| **Regression Test** | The whole suite on Node 22.13.0 |
| **Test Result** | Before the fix: 4 failures on Node 22.13.0. After: 18/18 |
| **Current Status** | Fixed. The defect never reached a release. |
| **Remaining Risks** | — |

### F-10. OpenSSL in tests

| | |
|---|---|
| **Severity** | Low (test infrastructure) |
| **Affected File** | `tests/health.test.mjs`, new `tests/tls-fixture.mjs` |
| **Root Cause** | The test hard-coded `C:/Program Files/Git/usr/bin/openssl.exe` and failed anywhere else. |
| **Implemented Fix** | `findOpenssl()` checks `OPENSSL_BIN`, then `PATH`, then Git for Windows next to `git.exe`, then Program Files, and gives a clear error. A temporary self-signed certificate is generated. The test is **not** disabled. |
| **Regression Test** | `tests/health.test.mjs` (HTTPS/HSTS) |
| **Test Result** | Passed (Windows, with OpenSSL from PortableGit). On CI (Ubuntu) `openssl` is on `PATH`. |
| **Current Status** | Fixed |
| **Remaining Risks** | — |

**Backup encryption and restore:**
- `tests/database-and-backup.test.mjs` covers creating, verifying and restoring encrypted backups (`restoreEncryptedBackup`, including the confirm and `preserveNewerEmployees` guards) and passed on all 3 Node versions;
- in the update E2E (section 8), the `pre_update` backup was created, decrypted and checked with `verifyEncryptedBackup`;
- the backup file contains no plain SQLite header.

### F-11. Documentation and encoding

| | |
|---|---|
| **Severity** | Low |
| **Affected File** | `README.md`, `API_SECURITY.md`, `SECURITY_REPORT.md`, `SECURITY_CONTRACT.md`, `CPANEL_INSTALLATION.md`, `DEPLOYMENT.md`, `CHANGELOG.md`, `.env.example` |
| **Root Cause** | <ul><li>The README described v1.1: scrypt, 3 roles, the `smarttech-pm-server` folder, unencrypted `.db` backups.</li><li>It contradicted itself: "npm install не нужен" next to `npm ci`.</li><li>The security reports did not show the current status.</li></ul> |
| **Implemented Fix** | <ul><li>Rewrote the README: `npm ci` everywhere, with an explanation (no runtime dependencies; `npm ci` checks the lockfile); current roles and features.</li><li>Added v1.3.2 sections to the other documents and kept their history.</li><li>Added the tested update order.</li></ul> |
| **Regression Test** | — (documents) |
| **Test Result** | Encoding check: `package.json`, `server.mjs` and the documents are valid UTF-8. The "mojibake" in package.json reported in the earlier review was **a false positive** (PowerShell 5.1 read the file as ANSI); the file was not damaged. |
| **Current Status** | Fixed |
| **Remaining Risks** | `DATABASE_REPORT.md` and `DEPLOYMENT_REPORT.md` are historical reports and keep their old texts (with the username replaced). |

### F-12. Tests on the server used the production environment (the 3 failing cPanel suites)

| | |
|---|---|
| **Severity** | High (risk to production data when tests run on the server) |
| **Affected File** | `src/config.mjs`, `src/storage.mjs`, `tests/*.test.mjs`, `tests/helpers.mjs` |
| **Root Cause** | <ul><li>On cPanel the tests were run in a shell where the nodevenv activation and/or `shared/.env` had exported the production variables (`NODE_ENV`, `DB_PATH`, `SMARTTECH_DATA_DIR`, keys, `TRUST_PROXY`, …).</li><li>The test servers inherited them: `deployment.test` started an app that opened the **production** `DB_PATH` ("file is not a database" with the test key), and `api.test`/auth tests ran with production cookie, proxy and MFA rules.</li><li>`storage-and-files.test` read the real disk of the shared hosting account, so quota warnings and upload blocks depended on how full the server was.</li></ul> These match the three suites that failed on the server: Deployment, Authentication/RBAC and Storage/File Management. |
| **Implemented Fix** | <ul><li>New `tests/isolated-env.mjs`, imported first by every test file: removes every application variable (`NODE_ENV`, `DB_PATH`, `*_DIR`, keys, `SMTP_*`, `GITHUB_*`, `ADMIN_*`, proxy and cookie settings, quota, …) from the test process before any code reads it.</li><li>Disk statistics in tests come from a fixed simulated disk (`SMARTTECH_TEST_DISK_STATS`, honoured **only** when `NODE_ENV=test`), never from the real partition.</li><li>`HOSTING_DISK_QUOTA_BYTES` added as an explicit config value.</li><li>Docs: never run tests in a shell with the production environment.</li></ul> |
| **Regression Test** | All 18 tests run with a production-like environment exported (production `NODE_ENV`, `DB_PATH` to a sentinel database, real keys, `TRUST_PROXY`, a 1 KB hosting quota). |
| **Test Result** | Before: `deployment.test` and `api.test` failed, matching the server. After: 18/18 pass; the sentinel "production" database is byte-for-byte unchanged (SHA-256 before = after). |
| **Current Status** | Fixed |
| **Remaining Risks** | If tests were run on the server with v1.3.1 and the production environment, test servers may have opened the production database. Before the update: `PRAGMA integrity_check`, and look in the audit log / users for test entries such as `*@example.invalid` or `*.test` addresses. Not checked on the server (no access). |

CSP is unchanged (`default-src 'self'; script-src 'self'; …`). The new UI adds no inline scripts or styles.

---

## 2. Changed and created files

**Created:**
- `migrations/005_security_hardening_v132.sql`
- `src/mail.mjs`
- `scripts/reset-mfa.mjs`
- `scripts/prepare-rollback.mjs` (manual code rollback in checkout mode)
- `tests/isolated-env.mjs`
- `tests/security-v132.test.mjs`
- `tests/smtp-fake.mjs`
- `tests/tls-fixture.mjs`
- `tests/bench-state.mjs`
- `SECURITY_AUDIT_v1.3.2.md`

**Changed:**
- code: `src/auth.mjs`, `src/config.mjs`, `src/crypto.mjs`, `src/http.mjs`, `src/rbac.mjs`, `src/routes.mjs`, `src/storage.mjs`, `lib/deployment.mjs`, `public/app.js`, `public/index.html`, `mobile/App.js`, `mobile/api.mjs`
- version and CI: `version.json`, `package.json`, `package-lock.json`, `.github/workflows/ci.yml`
- tests: every `tests/*.test.mjs` and `tests/helpers.mjs` (isolation import); content changes in `tests/database-and-backup.test.mjs`, `tests/deployment.test.mjs`, `tests/health.test.mjs`, `tests/security-auth-rbac-api.test.mjs`, `tests/storage-and-files.test.mjs`
- docs and config: `.env.example`, `README.md`, `API_SECURITY.md`, `SECURITY_REPORT.md`, `SECURITY_CONTRACT.md`, `CPANEL_INSTALLATION.md`, `DEPLOYMENT.md`, `DEPLOYMENT_REPORT.md`, `SECURITY.md`, `STORAGE_MANAGEMENT.md`, `CHANGELOG.md`, `.gitignore` (`tmp/`), `scripts/cpanel-install.sh` (comments only)

Migrations 001–004 are not modified (their checksums are protected). Migration 005 is additive only.

## 3. Database migration

Migration 005 changes:
- `users`: `mfa_pending_secret_enc`, `mfa_pending_expires_at`, `mfa_last_used_step`;
- `sessions`: `mfa_restricted`;
- new tables `trusted_devices` and `security_notifications`;
- 3 indexes.

Data is not modified. Before migrating a non-empty database, an encrypted backup is created. `version.json`: `schema {target 5, min 5, max 5, upgradeFrom [0,1,3,4,5], compatibleDowngrade [4]}`.
- `5` in `upgradeFrom` allows installing v1.3.2 again after a rollback. Without it the worker refused ("Migration would prevent safe rollback"); this was found by the E2E.
- `compatibleDowngrade: [4]` lets the v1.3.2 worker hand a schema-5 database to v1.3.1 code without restoring it.

## 4. Environment variables (new or changed)

| Variable | Default | Purpose |
|---|---|---|
| `SMTP_HOST` | empty (recovery off) | SMTP server |
| `SMTP_PORT` | `587` | Port |
| `SMTP_SECURE` | auto: 465→`tls`, otherwise `starttls` | `tls` \| `starttls` \| `none` (loopback only) |
| `SMTP_USER` / `SMTP_PASSWORD` | — | Set both or neither. **The password is a secret**: only in `shared/.env` |
| `SMTP_FROM` | required when `SMTP_HOST` is set | Sender, e.g. `"Smart Tech PM <no-reply@smarttechllc.am>"` |
| `SMTP_CA_FILE` | — | Extra CA (PEM) |
| `SMTP_TIMEOUT_MS` | `15000` | Timeout |
| `ALLOWED_HOSTS` | — | Extra allowed host names |
| `HTTPS_REDIRECT` | `1` | `0` leaves the redirect to Apache |
| `TRUSTED_PROXIES` | `127.0.0.1,::1` | Literal IPs only (otherwise the app does not start) |
| `REQUIRE_MFA_FOR_PRIVILEGED` | always on in production | `1` turns it on in dev/test |

## 5. Web and mobile

**Web** (checked by hand in a browser against a local server on isolated data, Node 24):
- privileged login without 2FA → enrolment screen → confirmation → full session;
- "Forgot password?" without SMTP shows an honest message;
- a `#reset-token=…` link prefills the form and is removed from the address bar;
- admin dialog: "Отправить письмо для сброса пароля" (without SMTP an honest error appears and no token is shown) and "Сбросить 2FA".

**Mobile:** `deviceToken` is kept in SecureStore across logouts; `mfaSetupRequired` and `MFA_SETUP_REQUIRED` are handled. Build: `npm ci --prefix mobile` + `npm --prefix mobile run build` → iOS and Android bundles exported.
- On Windows the build needs a path shorter than 260 characters; in the original deep path `hermesc.exe` could not be launched (ENOENT).
- Not tested on a device or emulator.

## 6. Test results (actually run)

| Check | Node 22.13.0 | Node 22.23.5 | Node 24.23.0 |
|---|---|---|---|
| `npm ci --ignore-scripts` | ✅ | ✅ | ✅ |
| `npm run build` | ✅ | ✅ | ✅ |
| `npm test` (`node --test tests/*.test.mjs`) | ✅ 18/18, skipped 0 | ✅ 18/18, skipped 0 | ✅ 18/18, skipped 0 |
| `bash -n scripts/*.sh` (10 files) | ✅ (Git Bash) | | |
| `npm run release` + bundle check (incl. `src/mail.mjs`, migration 005) | | ✅ 45 files | |
| `npm ci --prefix mobile` + `npm --prefix mobile run build` | | | ✅ (short path) |
| Update E2E v1.3.1 → v1.3.2 → rollback → v1.3.2, two orders (release-worker mode) | | ✅ | |
| Update E2E in checkout mode (Application root = `repositories/smarttech-pm`), real `git checkout` | | ✅ | |
| `npm test` with a production-like environment exported (F-12) | | ✅ 18/18, sentinel DB unchanged | ✅ 18/18 |
| `/api/state` benchmark 100 / 1,000 / 10,000 | | | ✅ |

Before the fixes, the new tests failed on v1.3.1 behaviour, and Node 22.13.0 had 4 failures (F-9). Failures were investigated, not hidden; none of the tests is skipped or disabled. `mobile` `npm audit`: 6 vulnerabilities (3 moderate, 3 high) in Expo build tooling. They existed before v1.3.2 and `mobile/package-lock.json` is unchanged (R-4).

## 7. Performance: `/api/state`

`node tests/bench-state.mjs <codeRoot>` on Node 24.23.0, Windows:
- synthetic data: 50 projects, 29 users, N tasks with 2 participants each;
- median of 6 runs after a warm-up run;
- "before" = `git archive v1.3.1`.

| Tasks | Role | v1.3.1: time / queries | v1.3.2: time / queries | Visible (projects/tasks), same in both |
|---|---|---|---|---|
| 100 | employee | 2.8 ms / 139 | 1.9 ms / 6 | 8 / 16 |
| 1,000 | employee | 17.5 ms / 895 | 2.8 ms / 6 | 8 / 160 |
| 10,000 | employee | 878.9 ms / 8,455 | 21.3 ms / 6 | 8 / 1,600 |
| 100 | super_admin | 6.8 ms / 5 | 4.8 ms / 5 | 50 / 100 |
| 1,000 | super_admin | 10.6 ms / 5 | 9.8 ms / 5 | 50 / 1,000 |
| 10,000 | super_admin | 77.6 ms / 5 | 75.2 ms / 5 | 50 / 10,000 |

## 8. Update compatibility v1.3.1 → v1.3.2 (cPanel)

What the test used:
- the real `lib/deployment.mjs` worker from both versions;
- release bundles `pack(v1.3.1)` and `pack(v1.3.2)`;
- `app.js` from both versions, run in separate processes in production mode;
- Node 22.23.5 (as in production);
- a `.env` like v1.3.1 production, including `REQUIRE_MFA_FOR_PRIVILEGED=0`.

**Order B (recommended: update the checkout first, then install):**
1. v1.3.1 is deployed and data created: users, project, task, comment, an upload file.
2. The v1.3.2 worker installs v1.3.2:
   - an encrypted `pre_update` backup is created and verified;
   - schema 4 → 5;
   - row counts, `uploads` and `.env` (hash) are unchanged.
3. The employee session survives. The Super Admin's existing session gets `403 MFA_SETUP_REQUIRED`, even though the `.env` says `=0`.
4. A new Super Admin login gets a restricted session, enrols 2FA and receives a full session; data is created after the update.
5. Rollback to v1.3.1:
   - the database is not restored, schema 5 is kept, and the post-update data remains;
   - restricted sessions are revoked;
   - v1.3.1 serves the schema-5 database;
   - v1.3.1 accepts the 2FA secret created under v1.3.2.
6. Installing v1.3.2 again succeeds and all data is present.

**Order A (only the release is installed, the checkout still has the v1.3.1 worker):** the install succeeds. The v1.3.1 worker **safely refuses** a rollback ("Incompatible rollback schema") and v1.3.2 stays healthy. After the checkout is updated, the rollback works.

**Conclusion for release-worker mode:** update the checkout (`git checkout v1.3.2`) first, then install. Instructions: `DEPLOYMENT.md` §6 (English) and `CPANEL_INSTALLATION.md` §6 (Armenian).

**Checkout mode — the current production layout (cPanel Application root = `/home/CPANEL_USER/repositories/smarttech-pm`).** Passenger runs `app.js` → `server.mjs` straight from the git checkout; settings come from the cPanel environment variables; data in `SMARTTECH_DATA_DIR` outside the checkout. Tested on Node 22.23.5 with a clone of this repository, real `git checkout`, `npm ci --omit=dev --ignore-scripts`, `npm run build`, separate server processes in production mode:
1. v1.3.1 from the checkout; users, project, task and an upload created.
2. `git checkout` v1.3.2 **without** `npm run build`: the browser still receives the old v1.3.1 `dist/public` frontend → `npm run build` is a required step (documented).
3. Proper update (checkout, `npm ci`, build, `scripts/migrate.mjs`, restart): version 1.3.2, schema 5, user and task counts unchanged, upload file intact, an encrypted pre-migration backup in `SMARTTECH_DATA_DIR/backups`, the browser gets the new frontend, Super Admin gets 2FA enrolment (not a lockout), nothing written into the checkout, no tracked file modified.
4. Rollback: `scripts/prepare-rollback.mjs` revokes restricted sessions → `git checkout v1.3.1` + `npm ci` + build → v1.3.1 runs on schema 5 and keeps the data written after the update.
5. Roll forward to v1.3.2 again works.

In checkout mode the in-app "Обновления" page and `check.sh`/`update.sh`/`rollback.sh` install into `employees-app/releases`, which Passenger does not serve; they must not be used there. Instructions: `DEPLOYMENT.md` §7 and `CPANEL_INSTALLATION.md` §7.

Never delete or overwrite `shared/.env`, `shared/data`, `shared/uploads`, `shared/documents` or `shared/backups`, or the keys. The worker does not touch them.

## 9. Git, CI and release

| | |
|---|---|
| Branch | `security/v1.3.2-hardening` (from `origin/main` = `v1.3.1`) |
| Commits | `2c0ce00` fix(security): prevent MFA bypass · `670b2fb` fix(rbac): enforce strict account hierarchy · `3f663b4` fix(auth): harden login rate limiting · `29c50eb` fix(auth): enforce mandatory MFA · `25a6f22` fix(proxy): validate trusted HTTPS headers · `f6cf738` feat(auth): implement secure SMTP password recovery · `ea5b418` perf(database): optimize state queries · `1d2976a` test(security): add authentication regression tests · `b8c1036` docs: update deployment and security documentation · `ade1d51` fix(test): isolate tests from the host environment · `a3faa31` docs: document checkout application root |
| Pull Request | [#1 Security hardening v1.3.2](https://github.com/RoyalArm001/smarttech-pm/pull/1), merged with a merge commit (history kept, no force push) |
| Merge commit | `7ed2970d46e208ff8a610dba3034158961d405e7` (`main`) |
| GitHub Actions | All green on the PR run, on `main` after the merge and on the `v1.3.2` tag: server jobs on Node 22.13.0, 22.23.5, 22 (resolved to 22.23.5) and 24 (24.22.3) — 18 tests, 18 pass, 0 fail, 0 skipped each; release bundle check 47 files; mobile export iOS + Android; `publish` succeeded on the tag |
| Release | [v1.3.2](https://github.com/RoyalArm001/smarttech-pm/releases/tag/v1.3.2) on tag `v1.3.2` → `7ed2970`. Assets `smarttech-pm.json` and `SHA256SUMS.txt`; SHA-256 `22bc2679adb9a1f78c6f4462b4dcb765359cade82a0b438bb700236d90054676`, re-checked after download. The `v1.3.1` release is unchanged. Production is **not** deployed; the administrator updates cPanel manually (`DEPLOYMENT.md` §7). || Final test count | 18/18 on Node 22.13.0, 22.23.5 and 24.23.0 (0 skipped) |

## 10. Remaining risks and open issues

| # | Risk | Level | What to do |
|---|---|---|---|
| R-1 | SMTP is not configured in production. E-mail recovery and attack notifications are off (the UI says so honestly). | Medium | Fill in `SMTP_*` in `shared/.env` (cPanel mailbox, 465/`tls` or 587/`starttls`) and send a test reset |
| R-2 | After the update, every Super Admin, Admin and HR must enrol 2FA. Until then their access is restricted. | Medium (operational) | Warn them beforehand; have an authenticator app ready and keep the recovery codes |
| R-3 | Not checked on real cPanel Passenger/Apache: HTTPS redirect, Unix socket, `X-Forwarded-*` | Medium | Smoke test after deployment: HTTP→HTTPS, no loop, sign-in, `/api/health`; if it loops, set `HTTPS_REDIRECT=0` |
| R-4 | `mobile`: 6 npm audit findings in Expo tooling (pre-existing) | Low–Medium | Update the Expo SDK in a separate task |
| R-5 | No CAPTCHA. During an account attack, new devices cannot sign in for up to an hour; recovery is by e-mail. | Low | Deliberate choice (CSP); depends on R-1 |
| R-6 | The hosting username remains in git history and old releases | Low | No history rewrite (requirement); SSH keys, cPanel 2FA |
| R-7 | The in-memory API limiter is per process (several Passenger processes multiply it). Login limits are in SQLite and shared. | Low | Existing behaviour |
| R-8 | `/api/state` for Admins returns every task (≈75 ms at 10,000) | Low | Pagination, as a separate task |
| R-9 | The mobile app has no 2FA enrolment screen of its own | Low | Privileged users enrol in the web version |
| R-10 | A watcher of a task can read the task's project (existing rule) | Low | Product decision |
| R-11 | Tests may have run against the production database on the server before v1.3.2 (F-12) | Medium (until checked) | Before updating: `PRAGMA integrity_check`; search users / audit log for test addresses (`example.invalid`, `*.test`) |
| R-12 | Checkout mode has no automatic web update or automatic rollback; it is a manual, documented procedure | Low | Follow `DEPLOYMENT.md` §7; or switch to release-worker mode later |

**The system is not declared fully secure.** Every Critical and High finding in scope is fixed and tested. Before staff use the production system:
1. CI must pass and the PR must be approved;
2. the update must be done in the tested order, with the administrator's consent;
3. R-1 to R-3 must be closed.
