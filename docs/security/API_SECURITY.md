# API SECURITY — Smart Tech PM

**Scope:** REST API (`/api/*` and `/api/v1/*` alias), Web Frontend (`public/`), and Mobile Application Clients (`mobile/`).

---

## 1. Authentication Architecture

### Password Security
- **Algorithm:** Native Node.js **Argon2id** (`crypto.argon2('argon2id', { memory: 32768, passes: 3, parallelism: 1, tagLength: 32 })`), stored in PHC format (`$argon2id$v=19$m=32768,t=3,p=1$...`).
- **Legacy Migration:** Existing `scrypt$` hashes from `v1.0.0` are verified via `crypto.timingSafeEqual` and transparently upgraded to Argon2id on successful login.
- **Timing-Attack Defense:** Nonexistent emails still run Argon2id against `DUMMY_PASSWORD_HASH`.
- **Password Policy (`validatePassword`):** Minimum 10 characters, max 200, at least 3 character classes (lowercase, uppercase, digits, symbols), blocks common passwords and passwords containing the user's email local part. Newly created/admin-reset accounts set `must_change_password = 1`.

### Dual-Client Session & Token Flows
| Client | Transport | Lifetimes | CSRF / Replay Controls |
|---|---|---|---|
| **Web** (`clientType: "web"`) | `HttpOnly; SameSite=Strict; Path=/` cookie (`Secure` in HTTPS/prod) + `csrf_token` cookie | Idle expiry: `SESSION_IDLE_HOURS` (default `24h`), Max refresh window: `14d` | HMAC-bound `X-CSRF-Token` header + `Origin` host match on all non-GET mutations |
| **Mobile / API** (`clientType: "mobile"`) | Short-lived HS256 JWT `Authorization: Bearer` + rotating Refresh Token (`POST /api/auth/refresh`) | Access JWT: `900s` (15 min), Refresh Token: `14d` | Refresh token stored only as SHA-256 hash; **reuse of rotated refresh token revokes entire session family** |

- **Immediate Revocation:** Even short-lived Access JWTs validate session existence (`revoked_at IS NULL`) and `users.active = 1` in SQLite on every API call.
- **2FA (TOTP RFC 6238):** Login returns `{ mfaRequired: true, challengeId }` without issuing tokens until `POST /api/auth/mfa/verify` passes (max 5 attempts per challenge, 5-min TTL). A TOTP time step is accepted at most once per user (`users.mfa_last_used_step`, atomic compare-and-set), so an observed code cannot be replayed.
- **2FA enrolment / replacement (v1.3.2):** `POST /api/auth/mfa/setup` requires `currentPassword`; if 2FA is already active it also requires a valid current `code`. The new secret is only *staged* (`mfa_pending_secret_enc`, 10-min TTL) — the active secret keeps working until `POST /api/auth/mfa/confirm` proves possession of the new one. Confirmation atomically swaps the secret, rotates the recovery codes and revokes every other session. Every step is audited (`auth.mfa_setup_*`, `auth.mfa_enabled`, `auth.mfa_replaced`).
- **Mandatory 2FA for `super_admin` and `admin`:** (since v1.5.0 HR, managers and employees enable 2FA voluntarily in Settings; an account that has 2FA keeps it) always enforced when `NODE_ENV=production` (`REQUIRE_MFA_FOR_PRIVILEGED=1` enables it elsewhere). Such a user without 2FA gets only a *restricted* session (`sessions.mfa_restricted = 1`, 15 min, no refresh token, never extended) that may call only `GET /api/auth/me`, the 2FA setup/confirm endpoints, `PUT /api/me/password`, logout and logout-all; every other route answers `403 MFA_SETUP_REQUIRED`. The rule is also evaluated on every request, so pre-existing full sessions and refresh tokens of such users are restricted immediately. After confirmation the restricted session is replaced by a full one. Privileged roles cannot disable their 2FA under the policy.
- **Brute Force / lockout-DoS protection (v1.3.2):** persistent `login_rate_limits` buckets: per IP (30 failures / 15 min → 15-min block) and per email+IP pair (progressive delay 2 s, 4 s … 30 s after the 2nd failure; 5 failures → 15-min block). The **account itself is never locked** by failed logins, so an attacker cannot lock a user out. Instead, more than 20 failures per account per hour switches the account into *protected* mode: logins from devices without a valid trusted-device token get `429 ACCOUNT_PROTECTED`, while devices that previously completed a full login (HttpOnly `dt` cookie on web, `deviceToken` in secure storage on mobile; 90 days, stored only as SHA-256 hash) keep working. The user is notified by e-mail (if SMTP is configured; at most once per 6 h). `429` responses carry `Retry-After`. No CAPTCHA: it would require third-party scripts and weaken the CSP.
- **Password reset by e-mail (v1.3.2):** `POST /api/auth/password-reset/request` always returns the same answer whether or not the address exists (no enumeration). If SMTP is not configured it returns `503 SMTP_NOT_CONFIGURED` for *every* address instead of pretending a mail was sent. Tokens: 32 random bytes, stored only as SHA-256 hash, single use, 30-min TTL, older open tokens invalidated; limits 3 per account / hour and 10 per IP / hour. The link is `APP_URL/#reset-token=…` (fragment — not sent to the server or proxies in logs; the web client removes it from the address bar immediately). `POST /api/auth/password-reset/confirm` sets the new password, keeps 2FA settings, and revokes all sessions and refresh tokens. `POST /api/users/:id/password-reset` (hierarchy-guarded) *sends* the mail and returns only `{ ok, delivered, expiresAt }` — **no API response ever contains a reset token.**
- **SMTP transport (`src/mail.mjs`):** implicit TLS or mandatory STARTTLS (the connection is aborted if STARTTLS is not offered); TLS ≥ 1.2 with certificate and host-name verification (`rejectUnauthorized: true`); plaintext only to a loopback relay. The SMTP password is never logged or returned by any endpoint.

---

## 2. Role-Based Access Control (5-Role Matrix)

| Capability | `super_admin` | `admin` | `hr` | `manager` | `employee` |
|---|:---:|:---:|:---:|:---:|:---:|
| Manage `super_admin` users & system status (`GET /api/admin/system/status`, `/api/system/*`) | Yes | No | No | No | No |
| Manage `admin`, `hr`, `manager`, `employee` accounts (`POST/PUT /api/users`) | Yes | `hr`/`manager`/`employee` only (strictly lower rank) | `manager`/`employee` only | No | No |
| Security operations on another account: password reset mail, e-mail/password change, unlock, 2FA reset | Lower ranks (never a peer Super Admin) | Lower ranks | Lower ranks (no 2FA reset) | No | No |
| Read/Edit sensitive HR PII (`salary`, `hrNotes`, `employee_hr` docs) | Yes | No (account fields only) | Yes | No | No |
| View/Edit own profile (`GET/PUT /api/employees/me`: phone, address, emergency contact) | Yes | Yes | Yes | Yes | Yes |
| View/Edit other employee's personal info (`/api/employees/:id`) | Yes | Read (non-HR notes) | Yes | **403 Denied** | **403 Denied** |
| View all projects & budgets (`GET /api/state`) | Yes | Yes | Scoped projects (no budget) | Own/member projects (budget only if owner) | Assigned/member projects (no budget) |
| Create/Edit/Delete projects | Yes | Yes | No | Own projects only | No |
| Tasks & Comments | All | All | No task mutations | Own/accessible projects | Assigned/project tasks only (**Anti-IDOR**) |
| Audit Logs (`GET /api/admin/audit-logs`) | Yes | Read | No | No | No |
| Encrypted Backups (`POST /api/admin/backup`, `backups/run`, `backups/verify`) | Yes | Yes | No | No | No |

**Hierarchy rules (v1.3.2, enforced in `src/rbac.mjs`):** rank `super_admin` > `admin` > `hr` > `manager` > `employee`. Except for Super Admin, an actor may manage only accounts of *strictly lower* rank and may assign only strictly lower roles, so nobody can raise their own role or take over a peer. Security operations (`canActorManageSecurity`) are never allowed on oneself (use the self-service endpoints) or on a peer — a Super Admin can change a peer Super Admin's role, deactivate it or revoke its sessions, but cannot reset its password, 2FA or e-mail. The last active Super Admin cannot be demoted or deactivated. Every denial is written to `audit_logs` with status `denied`.

---

## 3. Complete API Endpoint Authorization Reference

- **Public:** `GET /api/health`, `GET /api/mobile/version`, `POST /api/login`, `POST /api/mobile/login`, `POST /api/auth/mfa/verify`, `POST /api/auth/refresh`, `POST /api/logout`, `GET /api/auth/password-reset/status`, `POST /api/auth/password-reset/request`, `POST /api/auth/password-reset/confirm`.
- **Allowed in a restricted (2FA enrolment) session:** `GET /api/auth/me`, `POST /api/auth/mfa/setup`, `POST /api/auth/mfa/confirm`, `PUT /api/me/password`, `POST /api/auth/logout-all`, `POST /api/logout`.
- **Authenticated (Any Active User):**
  - `GET /api/state` (strictly role-scoped users, projects, budgets, tasks)
  - `PUT /api/me/password` (`allowWhenMustChangePassword: true`; revokes other sessions)
  - `GET /api/auth/sessions`, `DELETE /api/auth/sessions/:id` (strictly `user_id = me.id`), `POST /api/auth/logout-all`
  - `POST /api/auth/mfa/setup`, `POST /api/auth/mfa/confirm`, `POST /api/auth/mfa/disable`
  - `GET /api/employees/me`, `PUT /api/employees/me` (explicit allowlist: `phone`, `address`, `emergencyContact`)
  - `GET /api/employees/:id` (`canViewEmployeeProfile` enforced; others → `403` + audit log)
  - `POST /api/tasks`, `PUT /api/tasks/:id`, `DELETE /api/tasks/:id`, `GET/POST /api/tasks/:id/comments`, `DELETE /api/comments/:id`
  - `GET /api/documents`, `POST /api/documents`, `GET /api/documents/:id/download`, `DELETE /api/documents/:id`
  - `GET/POST /api/projects/:id/discussions`, `GET /api/discussions/:id`, `POST /api/discussions/:id/replies` (`canAccessProject` on every call, denied reads → `403` + audit log; mentions limited to active employees with project access; attachments limited to the author's own active files)
  - `PUT /api/discussions/:id/status` (admins, the project owner and `lead` members), `POST /api/discussions/:id/convert` (same, plus `tasks_manage`; accepted suggestions only, once)
- **Privileged:**
  - `POST/PUT /api/projects`, `DELETE /api/projects/:id`, `PUT /api/projects/:id/members` (`super_admin`, `admin`, `manager` with ownership checks)
  - `POST/PUT /api/users`, `POST /api/users/:id/unlock`, `POST /api/users/:id/password-reset` (`super_admin`, `admin`, `hr` with hierarchy guard; reset sends an e-mail, never returns the token)
  - `POST /api/users/:id/mfa-reset` (`super_admin`, `admin`; strictly lower-ranked target; revokes the target's sessions)
  - `POST /api/users/:id/revoke-sessions`, `GET /api/admin/audit-logs`, `GET /api/admin/backups`, `POST /api/admin/backup`, `POST /api/admin/backups/run`, `POST /api/admin/backups/verify` (`super_admin`, `admin`)
  - `GET /api/employees`, `PUT /api/employees/:id` (`super_admin`, `hr`; `admin` read-only non-HR-sensitive on `/api/employees`)
  - `GET /api/admin/system/status`, `GET /api/system`, `POST /api/system/{check,install,backup,rollback}` (`super_admin` only)

---

## 4. OWASP API Threat Mitigations

- **SQL Injection:** Parameterized `node:sqlite` prepared statements + strict `VALID_TABLES` allowlist (`src/db.mjs`).
- **XSS & CSP:** Strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'none'`) with zero inline `style=` or `on*=` attributes in `public/index.html` and `public/app.js`; HTML escaping via `esc()`.
- **Mass Assignment & Prototype Pollution:** Every write route invokes `rejectUnknownFields` and `pickAllowed` rejecting `__proto__`, `constructor`, `prototype`, and unpermitted attributes.
- **File Upload / Download Security (`src/files.mjs`):** Allowlisted extensions (`.pdf`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.txt`, `.docx`, `.xlsx`) verified by magic bytes; max 10 MiB; UUID disk naming outside webroot; AES-256-GCM encryption at rest; downloads enforce `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`.
- **Rate Limiting & DoS (`src/core/http.mjs`, `src/core/app.mjs`):** Bounded LRU in-memory API limiters with `Retry-After` headers (`300 req/min` global, `1200 req/min` static/maintenance, `40 req/15m` sensitive auth/MFA/setup/MCP token endpoints), persistent MySQL login rate limits, HTTP timeouts (`headersTimeout: 15s`, socket idle `30s`, `maxHeadersCount: 64`, `maxConnections: 512`, `requestTimeout: 120s`), JSON body limit (`512 KB`, `30s` read timeout), multipart/streaming upload limits (`15 MB` / `50 MB+` quota-enforced).
- **Reverse proxy headers (v1.3.2):** `X-Forwarded-For`, `-Proto` and `-Host` are read only when `TRUST_PROXY=1` **and** the TCP peer is in `TRUSTED_PROXIES` (literal IPs; the Passenger Unix socket counts as the local trusted web server). The client IP is the right-most `X-Forwarded-For` hop that is not a trusted proxy; a malformed hop falls back to the socket peer. Only the last `X-Forwarded-Proto` value counts. In production a `Host`/`X-Forwarded-Host` outside `APP_URL` + `ALLOWED_HOSTS` (+ loopback) gets `421`; plain-HTTP requests are redirected with `308` to `APP_URL` + path (the target never comes from request headers, so no open redirect and no redirect loop behind a TLS-terminating proxy). `HTTPS_REDIRECT=0` leaves the redirect to Apache.
- **CORS & Headers:** Strict `CORS_ORIGINS` allowlist (never `*` with credentials), `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `HSTS` when HTTPS/prod.
- **SSRF:** Backend accepts no outbound fetch URLs from users; `assertSafeOutboundUrl` blocks `http://`, localhost, `.local`/`.internal`, RFC1918, loopback, and cloud metadata `169.254.169.254`.
- **Mobile Secret Policy:** Mobile app (`mobile/App.js`) stores zero DB passwords or server keys and persists only session tokens in `expo-secure-store` over HTTPS.
