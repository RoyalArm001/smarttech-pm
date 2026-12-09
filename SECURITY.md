# Security Policy — Smart Tech PM

## Supported Versions

| Version | Branch | Status |
|---|---|---|
| `1.4.5` | `main` | Fixed `Incomplete release` during live cPanel upgrades from `v1.3.x` releases while keeping full new-bundle verification |
| `1.4.4` | `main` | Automatic update offers & one-click/auto-install, installable Mobile PWA & APK download modal, and SQLite+MySQL task assignment notifications across Web and Mobile |
| `1.4.3` | `main` | EN/AM/RU translation completeness, Dark/Light theme polish, Matrix login canvas backdrop, simplified drag-and-drop & MB quota UI, organized `docs/` structure |
| `1.4.2` | `main` | Granular per-user module/action permissions + restricted regular user mode, MySQL 8.4 Dual DB migration fix, offline 2FA QR SVG, instant cPanel Git/Release auto-update worker & self-recovery |
| `1.2.0` | `security/database-hardening` | Security, DB, RBAC, 2FA & Encrypted Backup Hardened |
| `1.1.0` | `main` (`45ba1d4`) | Legacy deployment baseline (lacks RBAC/2FA/PII & backup encryption — upgrade recommended) |
| `1.0.0` | `v1.0.0` (`3133a30`) | Deprecated initial release |

## Built-In Security Controls (`1.4.5`)

- **Authentication:** Native Node.js `Argon2id` (`m=32768, t=3, p=1`) on Node `>=24.7`, strengthened `scrypt` (`N=32768, r=8, p=1`) on Node `22.x` (`22.23.5`), TOTP 2FA (RFC 6238) + recovery codes, persistent brute-force/account lockout, forced password rotation on temporary accounts, short-lived JWT Access Tokens (`900s`) + rotating Refresh Tokens with reuse detection.
- **Authorization:** Strict backend 5-role RBAC (`super_admin`, `admin`, `hr`, `manager`, `employee`) with project/task/comment/employee/document anti-IDOR checks.
- **Data Protection:** AES-256-GCM encryption at rest for employee HR PII (`employee_profiles`), uploaded files (`documents`, magic-byte verified, UUID disk storage outside webroot), and SQLite backups (`STBK1`).
- **API & Web Hardening:** Strict CSP (`style-src 'self'`, `script-src 'self'`), HMAC CSRF tokens + `Origin` checks, bounded rate limiting, `rejectUnknownFields` / `pickAllowed` mass-assignment guards, `realpathSync` static containment, and zero web terminal command execution.
- **Audit Logging:** Tamper-evident hash-chained `audit_logs` protected by SQLite immutability triggers.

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
