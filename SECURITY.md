# Security Policy — Smart Tech PM

## Supported Versions

| Version | Branch | Status |
|---|---|---|
| `2.5.0` | `main` | Current release: Corporate Mail -> App / Desktop / Push Notifications, Mandatory Banner & Mobile Chat/Dock Flex Fix (Schema `036`) |
| `2.4.9` | `—` | Mobile Fixed-Dock Scroll-Clearance candidate (`browser-settings` fixed; mobile `#chat` fixed-height flex shrinkage caught in `browser-integrations`) |
| `2.4.8` | `—` | Initial `v2.4.8` candidate (`server`, `mysql-staging`, `mobile`, `hosting` passed; `browser-settings` fixed by mobile dock scroll clearance) |
| `2.4.7` | `—` | Compose Modal Polish & Fixed-Window Minute-Boundary CI Stability (Schema `035`) |
| `2.4.6` | `—` | Initial `v2.4.6` Compose polish candidate (`main` passed 9/9; `v2.4.6` tag `server (22.23.5)` hit UTC minute-boundary rollover in `nextcloud-control-load.test.mjs`) |
| `2.4.5` | `—` | Deduplicate Special IMAP Folders (`Սպամ`, `Արխիվ`) & Closable Folder Panel (Schema `035`) |
| `2.4.4` | `—` | Unified Mail Settings Modal (`⚙ Настройки`), Sidebar SVG Refresh, Winter Mode & `openEmpActionMenu` Guard Fix (Schema `035`) |
| `2.4.3` | `—` | Initial `v2.4.3` merge candidate (superseded by `v2.4.4` `openEmpActionMenu` `canManageTargetSecurity` isolated-slice fix) |
| `2.4.2` | `—` | Initial `v2.4.2` merge candidate (superseded by `v2.4.3` managed mailbox route sync) |
| `2.4.1` | `—` | Outlook/BlueMail Webmail, 3-Language Signatures, Multi-Mailbox & `has033` idempotency fix (Schema `035`) |
| `2.4.0` | `—` | Initial `v2.4.0` candidate (superseded by `v2.4.1` `has033` upgrade idempotency guard) |
| `2.3.1` | `—` | Setup `#users/mail` router prop & `browser-mobile-ui` async `hashchange` settling guard (Schema `033`) |
| `2.3.0` | `—` | Initial centralized Admin-Only Employee Mail provisioning (`auto_only` default, Schema `033`) |
| `2.2.9` | `—` | Employee Mail Directory (`#users/mail`), live status indicators, remote repair (superseded by `v2.3.0`) |
| `2.2.8` | `—` | Built-in corporate Webmail (non-enumerable `smtp.password` preservation, Schema `032`) |
| `2.2.7` | `—` | Initial Webmail candidate (superseded by `v2.2.8` non-enumerable `smtp.password` preservation & CI fixes) |
| `2.2.6` | `—` | Hardened HTTP timeouts, Slowloris defense, `.htaccess` context & password-reset throttle release |
| `2.2.5` | `—` | Initial `v2.2.5` remediation candidate (superseded by `v2.2.6` `.htaccess` and password-reset rate-limit fix) |
| `2.2.4` | `main` | High-fidelity OpenXML Excel viewer with styles, embedded logos & zoom controls |
| `2.2.3` | `main` | Browser password manager compatibility on login/2FA |
| `1.4.x–2.3.x` | `main` | Historical releases (upgrade to `2.4.0` recommended) |
| `1.0.0–1.1.0` | `—` | Deprecated legacy baseline |

## Built-In Security Controls (`2.5.0`)

- **Authentication:** Native Node.js `Argon2id` (`m=32768, t=3, p=1`) on Node `>=24.7`, strengthened `scrypt` (`N=32768, r=8, p=1`) on Node `22.x` (`22.23.5`), TOTP 2FA (RFC 6238) + recovery codes, persistent brute-force/account protection (`login_rate_limits` + trusted devices), forced password rotation on temporary accounts, short-lived JWT Access Tokens (`900s`) + rotating Refresh Tokens with reuse detection.
- **Authorization:** Strict backend 5-role RBAC (`super_admin`, `admin`, `hr`, `manager`, `employee`) with project/task/approval/support/comment/employee/document anti-IDOR checks and custom per-user permission enforcement across both REST and MCP endpoints.
- **Data Protection:** Live data stored exclusively in MySQL/MariaDB; AES-256-GCM encryption at rest for employee HR PII (`employee_profiles`), uploaded files (`documents`, magic-byte verified, UUID disk storage outside webroot), push auth secrets, integrations, and encrypted SQLite recovery backups (`STBK1`).
- **API, SSRF & DoS Hardening:** Strict CSP (`style-src 'self'`, `script-src 'self'`), HMAC CSRF tokens + `Origin` checks, Node HTTP timeouts (`headersTimeout: 15s`, socket idle `30s`, `requestTimeout: 120s`), bounded LRU rate limiting with `Retry-After`, trusted-proxy IP/CIDR + `CF-Connecting-IP` handling, DNS-pinned SSRF protection on outbound integrations & Web Push, `rejectUnknownFields` / `pickAllowed` mass-assignment guards, `realpathSync` static containment, and zero web terminal command execution.
- **Audit Logging:** Tamper-evident hash-chained `audit_logs` protected by append-only cryptographic hash chain (`verifyAuditLogChain`).

## Operator Responsibilities

1. Keep `shared/.env` and `shared/worker.env` outside `public_html` (`chmod 600`), never commit secrets to Git, and use distinct 256-bit random values for `DATA_ENCRYPTION_KEY`, `AUTH_TOKEN_SECRET`, and `BACKUP_ENCRYPTION_KEY`.
2. Use a read-only GitHub SSH Deploy Key for repository checkout and a fine-grained read-only (`Contents: Read-only`) token in `shared/worker.env`.
3. Enforce HTTPS (`https://bebest.am`) via cPanel AutoSSL and Force HTTPS Redirect (`TRUST_PROXY=1`, `COOKIE_SECURE=1`).
4. Apply `deploy/cpanel-security.htaccess` in Apache DocumentRoot (`/home/CPANEL_USER/bebest.am/.htaccess`) if Apache serves that path directly (do not touch `public_html` of `smarttechllc.am`).

## Detailed Audits & Contracts

- [SECURITY_REPORT.md](docs/security/SECURITY_REPORT.md) — OWASP Top 10 & API Security Top 10 findings and verification
- [SECURITY_CONTRACT.md](docs/security/SECURITY_CONTRACT.md) — Release packaging, DB migration, and rollback safety contract
- [API_SECURITY.md](docs/security/API_SECURITY.md) — Endpoint authorization matrix and token/upload specs
- [DATABASE_REPORT.md](docs/deployment/DATABASE_REPORT.md) — SQLite constraints, migrations, and PII encryption
- [BACKUP_RECOVERY.md](docs/deployment/BACKUP_RECOVERY.md) — Encrypted backup verification and non-destructive restore
