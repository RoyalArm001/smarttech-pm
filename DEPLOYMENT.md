# SmartTech PM — Production Deployment Guide (cPanel + CloudLinux)

## Production Environment Map

| Setting | Value |
|---|---|
| Hosting | cPanel + CloudLinux (Passenger) |
| Node.js | `22.23.5` (compatible with `>=22.13` and `24`) |
| Production Domain | `https://pm.smarttechllc.am` |
| Application URL (cPanel) | `pm.smarttechllc.am` (Base URI: `/`, **NOT** `smarttechllc.am/pm`) |
| Application Root | `/home/CPANEL_USER/employees-app` |
| Startup File | `app.js` |
| Git Repository Checkout | `/home/CPANEL_USER/repositories/smarttech-pm` |
| Document Root | `/home/CPANEL_USER/public_html/pm` (kept empty / security `.htaccess` only; Passenger routes `/` to Node) |
| Database Engine | SQLite (`node:sqlite`, WAL mode) at `/home/CPANEL_USER/employees-app/shared/data/smarttech.db` |

> **Important Note on Database:** Inspecting the real source code confirms SmartTech PM uses **SQLite** (`node:sqlite`, `DB_PATH`), **not** MySQL/MariaDB. Do not point it to MySQL unless a confirmed MySQL migration is explicitly approved and implemented.

---

## 1. GitHub Private Repo SSH Deploy Key (Fixes `Permission denied (publickey)`)

1. In cPanel Terminal, generate a dedicated read-only SSH key for this repo (do **not** overwrite existing keys used by any other `smarttech` project):
   ```bash
   mkdir -p ~/.ssh && chmod 700 ~/.ssh
   ssh-keygen -t ed25519 -C "cpanel-smarttech-pm-deploy" -f ~/.ssh/id_ed25519_smarttech_pm -N ""
   cat ~/.ssh/id_ed25519_smarttech_pm.pub
   ```
2. Add the public key in GitHub: **Repo → Settings → Deploy keys → Add deploy key** (leave **Allow write access** UNCHECKED so it is read-only).
3. Configure `~/.ssh/config` (`chmod 600`) with a dedicated host alias so sibling projects stay untouched:
   ```sshconfig
   Host github-smarttech-pm
     HostName github.com
     User git
     IdentityFile ~/.ssh/id_ed25519_smarttech_pm
     IdentitiesOnly yes
   ```
4. Test & use the alias in cPanel Git Version Control:
   ```bash
   ssh -T git@github-smarttech-pm
   ```
   Clone URL in cPanel Git Version Control: `git@github-smarttech-pm:RoyalArm001/smarttech-pm.git`.

---

## 2. Subdomain, Application URL & SSL (`pm.smarttechllc.am`)

1. In **cPanel → Domains**, confirm `pm.smarttechllc.am` exists with Document Root `/home/CPANEL_USER/public_html/pm` and **Force HTTPS Redirect** enabled.
2. In **cPanel → SSL/TLS Status**, run **Run AutoSSL** for `pm.smarttechllc.am` and verify a valid certificate is installed (never disable TLS verification).
3. In **cPanel → Setup Node.js App** (or Application Manager):
   - **Node.js version:** `22.23.5` (or latest `22.x` available `>=22.13`)
   - **Application mode:** `Production`
   - **Application root:** `/home/CPANEL_USER/employees-app`
   - **Application URL:** `pm.smarttechllc.am` (base `/`) — change away from `smarttechllc.am/pm`!
   - **Application startup file:** `app.js`
4. Keep `public_html/pm` clean of conflicting apps; optionally place [deploy/cpanel-security.htaccess](deploy/cpanel-security.htaccess) rules at `/home/CPANEL_USER/public_html/pm/.htaccess` (preserving any cPanel AutoSSL `.well-known` / Passenger directives).

---

## 3. First-Time Automated Install (cPanel Terminal)

Activate your CloudLinux Node.js Virtual Environment, then run the scoped installer (it modifies **only** `employees-app`, `repositories/smarttech-pm`, and checks `public_html/pm`):

```bash
source /home/CPANEL_USER/nodevenv/employees-app/22/bin/activate
cd /home/CPANEL_USER/repositories/smarttech-pm
SMARTTECH_ROOT=/home/CPANEL_USER/employees-app \
SMARTTECH_REPO=/home/CPANEL_USER/repositories/smarttech-pm \
SMARTTECH_DOCROOT=/home/CPANEL_USER/public_html/pm \
GITHUB_SSH_ALIAS=github-smarttech-pm \
bash scripts/cpanel-install.sh
```

Then populate `/home/CPANEL_USER/employees-app/shared/worker.env` (`chmod 600`) with your fine-grained GitHub token (**Contents: Read-only**):
```dotenv
GITHUB_REPOSITORY=RoyalArm001/smarttech-pm
GITHUB_TOKEN=github_pat_...
```
Re-run `bash scripts/cpanel-install.sh`, then click **Run NPM Install** / **Restart** in cPanel Setup Node.js App if desired (`package.json` is automatically synced to `/home/CPANEL_USER/employees-app/package.json`).

---

## 4. Cron Job (Daily Encrypted Backups, Storage Cleanup & Web Update Queue)

In **cPanel → Cron Jobs**:
```cron
* * * * * /bin/bash /home/CPANEL_USER/repositories/smarttech-pm/scripts/cron.sh >> /home/CPANEL_USER/employees-app/shared/logs/cron.log 2>&1
15 3 * * * /bin/bash /home/CPANEL_USER/repositories/smarttech-pm/scripts/cleanup.sh >> /home/CPANEL_USER/employees-app/shared/logs/cleanup.log 2>&1
30 2 * * * . /home/CPANEL_USER/employees-app/shared/.env && SMARTTECH_DATA_DIR=/home/CPANEL_USER/employees-app/shared "$(cat /home/CPANEL_USER/employees-app/shared/node.path)" /home/CPANEL_USER/repositories/smarttech-pm/scripts/backup.mjs --kind=daily >> /home/CPANEL_USER/employees-app/shared/logs/backup.log 2>&1
```

---

## 5. GitHub Actions CI & Publish Rules

- Branch pushes and PRs run `server` (Node `22.13.0`, `22.23.5`, `22`, `24` + `bash -n` + bundle verification) and `mobile` (`expo export`). The `publish` job intentionally skips on untagged branch commits (`if: startsWith(github.ref, 'refs/tags/v')`).
- Creating a verified release requires matching `version.json`, `package.json`, `package-lock.json`, and pushing an annotated tag (`git tag -a v1.2.0 -m "Release v1.2.0" && git push origin v1.2.0`), which builds and attaches `smarttech-pm.json` + `SHA256SUMS.txt`.

---

## 6. Updating to v1.3.2 (security hardening) — tested order

Tested end to end with the real worker, release bundles and server processes on Node 22.23.5 (isolated data; see `SECURITY_AUDIT_v1.3.2.md`). **Do not start without the administrator's go-ahead and a fresh verified backup.** The update never touches `shared/.env`, `shared/data`, `shared/uploads`, `shared/documents` or the keys.

1. **Verified backup first** (section "Database Migration & Backup" in `CPANEL_INSTALLATION.md`): `scripts/backup.mjs --kind=manual`, then `scripts/verify-backup.mjs --latest`.
2. **Update the repository checkout to the release tag** (this updates the worker that runs from cron):
   ```bash
   cd /home/CPANEL_USER/repositories/smarttech-pm
   git fetch origin --tags
   git checkout v1.3.2
   ```
   Why first: the v1.3.1 worker can install v1.3.2, but it **refuses** a later rollback to v1.3.1 ("Incompatible rollback schema"; tested, nothing breaks, v1.3.2 stays active). The v1.3.2 worker knows that schema 5 is an additive extension of schema 4 and can roll back without touching data.
3. **Review `shared/.env`** (`chmod 600`). New and changed settings:
   - `TRUSTED_PROXIES`: literal IPs only (`127.0.0.1,::1`); a host name now stops the app from starting.
   - `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` for password-recovery mail. Use the cPanel mailbox, port 465 `tls` or 587 `starttls`. Leave `SMTP_HOST` empty to keep e-mail recovery off; the UI then says so.
   - `HTTPS_REDIRECT=1` (default). Set it to `0` only if cPanel "Force HTTPS Redirect" already handles it and you see redirect loops.
   - `REQUIRE_MFA_FOR_PRIVILEGED`: always on in production. An old `=0` is ignored.
   - Values containing `#` must be quoted (`SMTP_PASSWORD="ab#cd"`), otherwise everything after `#` is treated as a comment.
4. **Install:** Super Admin → "Обновления" → check → install, or from the terminal `bash scripts/check.sh` followed by `bash scripts/update.sh` (an install without a preceding check is refused). The worker:
   - verifies the SHA-256 digest;
   - creates and verifies an encrypted `pre_update` backup;
   - builds the release, applies migration `005` transactionally, switches `active.json` and checks health.
5. **After the update:**
   - Super Admin, Admin and HR accounts without 2FA see the 2FA enrolment screen at sign-in. They need their password and an authenticator app; nobody is locked out.
   - Their existing sessions are restricted immediately.
   - Employee and Manager sessions keep working.
   - The mobile app asks privileged users without 2FA to enrol in the web version first.
6. **Rollback** (only with the v1.3.2 worker from step 2): "Обновления" → rollback, or `bash scripts/rollback.sh`.
   - The database is **not** restored. Data written after the update stays.
   - 2FA set up under v1.3.2 keeps working in v1.3.1.
   - Restricted enrolment sessions are revoked first, because v1.3.1 would treat them as full sessions.
   - Installing v1.3.2 again later works.
7. If something goes wrong during the install, the worker restores the previous release automatically ("previous state restored").
8. **Break-glass (lost authenticator *and* recovery codes, e.g. the only Super Admin):** with the production environment loaded, run `node scripts/reset-mfa.mjs --email=user@example.com` (dry run), then add `--confirm`. It disables 2FA for that account, revokes its sessions and writes `user.mfa_reset` (actor `cli`) to the audit log; in production the user enrols again at the next sign-in.