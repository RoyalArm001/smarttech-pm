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
- **2FA (TOTP RFC 6238):** Enroll via `POST /api/auth/mfa/setup` & `confirm` (generates 8 single-use hashed recovery codes). Login returns `{ mfaRequired: true, challengeId }` without issuing tokens until `POST /api/auth/mfa/verify` passes (max 5 attempts per challenge, 5-min TTL).
- **Brute Force Protection:** Persistent SQLite-backed `login_rate_limits` (15 failures per IP / 15 min, 5 failures per account / 15 min → 15-min lockout) + `users.locked_until`. All failures and lockouts are written to `audit_logs`.
- **Password Reset:** `POST /api/auth/password-reset/request` returns a generic response without leaking user existence or tokens. Privileged admin/HR endpoint `POST /api/users/:id/password-reset` generates a single-use 30-min hashed token; `POST /api/auth/password-reset/confirm` updates password and revokes all active sessions.

---

## 2. Role-Based Access Control (5-Role Matrix)

| Capability | `super_admin` | `admin` | `hr` | `manager` | `employee` |
|---|:---:|:---:|:---:|:---:|:---:|
| Manage `super_admin` users & system status (`GET /api/admin/system/status`, `/api/system/*`) | Yes | No | No | No | No |
| Manage `admin`, `hr`, `manager`, `employee` accounts (`POST/PUT /api/users`) | Yes | Up to `admin` | `manager`/`employee` only | No | No |
| Read/Edit sensitive HR PII (`salary`, `hrNotes`, `employee_hr` docs) | Yes | No (account fields only) | Yes | No | No |
| View/Edit own profile (`GET/PUT /api/employees/me`: phone, address, emergency contact) | Yes | Yes | Yes | Yes | Yes |
| View/Edit other employee's personal info (`/api/employees/:id`) | Yes | Read (non-HR notes) | Yes | **403 Denied** | **403 Denied** |
| View all projects & budgets (`GET /api/state`) | Yes | Yes | Scoped projects (no budget) | Own/member projects (budget only if owner) | Assigned/member projects (no budget) |
| Create/Edit/Delete projects | Yes | Yes | No | Own projects only | No |
| Tasks & Comments | All | All | No task mutations | Own/accessible projects | Assigned/project tasks only (**Anti-IDOR**) |
| Audit Logs (`GET /api/admin/audit-logs`) | Yes | Read | No | No | No |
| Encrypted Backups (`POST /api/admin/backup`, `backups/run`, `backups/verify`) | Yes | Yes | No | No | No |

---

## 3. Complete API Endpoint Authorization Reference

- **Public:** `GET /api/health`, `GET /api/mobile/version`, `POST /api/login`, `POST /api/auth/mfa/verify`, `POST /api/auth/refresh`, `POST /api/logout`, `POST /api/auth/password-reset/request`, `POST /api/auth/password-reset/confirm`.
- **Authenticated (Any Active User):**
  - `GET /api/state` (strictly role-scoped users, projects, budgets, tasks)
  - `PUT /api/me/password` (`allowWhenMustChangePassword: true`; revokes other sessions)
  - `GET /api/auth/sessions`, `DELETE /api/auth/sessions/:id` (strictly `user_id = me.id`), `POST /api/auth/logout-all`
  - `POST /api/auth/mfa/setup`, `POST /api/auth/mfa/confirm`, `POST /api/auth/mfa/disable`
  - `GET /api/employees/me`, `PUT /api/employees/me` (explicit allowlist: `phone`, `address`, `emergencyContact`)
  - `GET /api/employees/:id` (`canViewEmployeeProfile` enforced; others → `403` + audit log)
  - `POST /api/tasks`, `PUT /api/tasks/:id`, `DELETE /api/tasks/:id`, `GET/POST /api/tasks/:id/comments`, `DELETE /api/comments/:id`
  - `GET /api/documents`, `POST /api/documents`, `GET /api/documents/:id/download`, `DELETE /api/documents/:id`
- **Privileged:**
  - `POST/PUT /api/projects`, `DELETE /api/projects/:id`, `PUT /api/projects/:id/members` (`super_admin`, `admin`, `manager` with ownership checks)
  - `POST/PUT /api/users`, `POST /api/users/:id/unlock`, `POST /api/users/:id/password-reset` (`super_admin`, `admin`, `hr` with hierarchy guard)
  - `POST /api/users/:id/revoke-sessions`, `GET /api/admin/audit-logs`, `GET /api/admin/backups`, `POST /api/admin/backup`, `POST /api/admin/backups/run`, `POST /api/admin/backups/verify` (`super_admin`, `admin`)
  - `GET /api/employees`, `PUT /api/employees/:id` (`super_admin`, `hr`; `admin` read-only non-HR-sensitive on `/api/employees`)
  - `GET /api/admin/system/status`, `GET /api/system`, `POST /api/system/{check,install,backup,rollback}` (`super_admin` only)

---

## 4. OWASP API Threat Mitigations

- **SQL Injection:** Parameterized `node:sqlite` prepared statements + strict `VALID_TABLES` allowlist (`src/db.mjs`).
- **XSS & CSP:** Strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'none'`) with zero inline `style=` or `on*=` attributes in `public/index.html` and `public/app.js`; HTML escaping via `esc()`.
- **Mass Assignment & Prototype Pollution:** Every write route invokes `rejectUnknownFields` and `pickAllowed` rejecting `__proto__`, `constructor`, `prototype`, and unpermitted attributes.
- **File Upload / Download Security (`src/files.mjs`):** Allowlisted extensions (`.pdf`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.txt`, `.docx`, `.xlsx`) verified by magic bytes; max 10 MiB; UUID disk naming outside webroot; AES-256-GCM encryption at rest; downloads enforce `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`.
- **Rate Limiting & DoS (`src/http.mjs`):** Bounded in-memory API limiters (300 req/min global, 40 req/15m on auth routes), persistent login rate limits, HTTP request/header timeouts (`30s`/`15s`), JSON body limit (`512 KB`), upload limit (`15 MB`).
- **CORS & Headers:** Strict `CORS_ORIGINS` allowlist (never `*` with credentials), `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `HSTS` when HTTPS/prod.
- **SSRF:** Backend accepts no outbound fetch URLs from users; `assertSafeOutboundUrl` blocks `http://`, localhost, `.local`/`.internal`, RFC1918, loopback, and cloud metadata `169.254.169.254`.
- **Mobile Secret Policy:** Mobile app (`mobile/App.js`) stores zero DB passwords or server keys and persists only session tokens in `expo-secure-store` over HTTPS.
