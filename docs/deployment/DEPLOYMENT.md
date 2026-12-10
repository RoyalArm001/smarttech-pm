# SmartTech PM — Production Deployment Guide (cPanel + CloudLinux)

## Production Environment Map

| Setting | Value |
|---|---|
| Hosting | cPanel + CloudLinux (Passenger) |
| Node.js | `22.23.5` (compatible with `>=22.13` and `24`) |
| Production Domain | `https://bebest.am` |
| Application URL (cPanel) | `bebest.am` (Base URI: `/`, **NOT** `retired.example.invalid` or `the former application subpath`) |
| Application Root (cPanel "Setup Node.js App") | `/home/CPANEL_USER/employees-app` (release-worker mode) or `/home/CPANEL_USER/repositories/smarttech-pm` (checkout mode) |
| Startup File | `app.js` |
| Git Repository Checkout | `/home/CPANEL_USER/repositories/smarttech-pm` |
| Data directory (`SMARTTECH_DATA_DIR`) | `/home/CPANEL_USER/employees-app/shared` (`backups/`, `uploads/`, `documents/`, `logs/`, `operations.db`) |
| Document Root | `/home/CPANEL_USER/bebest.am` (kept isolated from `smarttechllc.am` in `public_html`) |
| Database Engine | **MySQL / MariaDB** exclusively (`DB_TYPE=mysql`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, schema `012`) |
| Recovery Backup Format | Encrypted standalone SQLite `smarttech.db` archives (`.db.gz.enc`, AES-256-GCM) |

### Deployment modes

`app.js` supports two layouts. **Check which one your server uses** in cPanel → Setup Node.js App → *Application root*:

| | **Checkout mode** (current production) | Release-worker mode |
|---|---|---|
| Application root | `repositories/smarttech-pm` | `employees-app` |
| What Passenger runs | `app.js` → `server.mjs` straight from the git checkout | `app.js` → `employees-app/releases/<id>/server.mjs` (`active.json`) |
| Settings come from | cPanel *Environment variables* of the app (the checkout's `app.js` does **not** read `shared/.env`) | `employees-app/shared/.env` |
| How to update / roll back | `git checkout <tag>` → `npm ci` → `npm run build` → `scripts/migrate.mjs` → restart (section 7) | worker: check → install / rollback (section 6) |
| In-app "Обновления" page, `scripts/update.sh`, `cron.sh` | **do not use**: they deploy into `employees-app/releases`, which Passenger does not serve in this mode | used |

In both modes the database, uploads, backups and keys live **outside** the code directory. In production the app refuses to start if they are inside it.

> **Single-Database MySQL Architecture (v1.6.0+):** SmartTech PM uses **MySQL / MariaDB** exclusively as its live application database (`DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `SETUP_LOCKED=1`). Standalone `smarttech.db` SQLite files are used solely as encrypted (`AES-256-GCM`) MySQL recovery backups (`.db.gz.enc`) and as an explicit migration source via `scripts/migrate-sqlite-to-mysql.mjs`. The app fails closed (`503 DATABASE_UNAVAILABLE`) when MySQL is unreachable rather than falling back to SQLite.

---

## 1. GitHub Access (Public HTTPS or Private SSH Deploy Key)

- **Public repository (no SSH required):** `git clone https://github.com/RoyalArm001/smarttech-pm.git "$HOME/repositories/smarttech-pm"`. `cpanel-install.sh` and `githubSource()` work with HTTPS remotes and download public GitHub Releases without requiring `GITHUB_TOKEN`.
- **Private repository (optional SSH Deploy Key):**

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

## 2. Domain, Application URL & SSL (`bebest.am`)

1. In **cPanel → Domains**, confirm `bebest.am` exists with its isolated Document Root `/home/CPANEL_USER/bebest.am` and **Force HTTPS Redirect** enabled (never modify primary `smarttechllc.am`).
2. In **cPanel → SSL/TLS Status**, run **Run AutoSSL** for `bebest.am` and verify a valid certificate is installed (never disable TLS verification).
3. In **cPanel → Setup Node.js App** (or Application Manager):
   - **Node.js version:** `22.23.5` (or latest `22.x` available `>=22.13`)
   - **Application mode:** `Production`
   - **Application root:** `/home/CPANEL_USER/employees-app` (release-worker mode) — or `/home/CPANEL_USER/repositories/smarttech-pm` for checkout mode
   - **Application URL:** `bebest.am` (base `/`) — ensure no legacy domain or subpath setting remains!
   - **Application startup file:** `app.js`
   - **Environment variables:** `NODE_ENV=production`, `APP_URL=https://bebest.am`, `API_URL=https://bebest.am/api/v1`, `CORS_ORIGINS=https://bebest.am`, `COOKIE_SECURE=1`, `TRUST_PROXY=1`, `TRUSTED_PROXIES=127.0.0.1,::1`, `DATA_ENCRYPTION_KEY`, `AUTH_TOKEN_SECRET`, `BACKUP_ENCRYPTION_KEY`, optional `SMTP_*` — full list in `.env.example`
4. Keep `bebest.am` Document Root clean of conflicting apps; optionally place [deploy/cpanel-security.htaccess](../../deploy/cpanel-security.htaccess) rules at `/home/CPANEL_USER/bebest.am/.htaccess` (preserving cPanel AutoSSL `.well-known` / Passenger directives).

---

## 3. First-Time Automated Install (cPanel Terminal, `$HOME/employees-app`)

Run the scoped installer (it auto-discovers CloudLinux Node.js `22.23.5`, supports HTTPS remotes without SSH, backs up any default cPanel `app.js` under `shared/backups/bootstrap/`, and modifies **only** `employees-app`, `repositories/smarttech-pm`, and read-only checks `$HOME/bebest.am`):

```bash
cd "$HOME/repositories/smarttech-pm"
git fetch origin --tags
git checkout main

SMARTTECH_ROOT="$HOME/employees-app" \
SMARTTECH_REPO="$HOME/repositories/smarttech-pm" \
SMARTTECH_DOCROOT="$HOME/bebest.am" \
bash scripts/cpanel-install.sh
```

For public repositories, `GITHUB_TOKEN` in `$HOME/employees-app/shared/worker.env` stays empty and downloads work automatically. For private repositories, add `GITHUB_TOKEN=github_pat_...` (**Contents: Read-only**) to `shared/worker.env` (`chmod 600`) and re-run `bash scripts/cpanel-install.sh`. Click **Restart** (and **Run NPM Install** if desired) in cPanel Setup Node.js App (`package.json` is automatically synced to `$HOME/employees-app/package.json`).

---

## 4. Cron Job (Daily Encrypted Backups, Storage Cleanup & Web Update Queue)

In **cPanel → Cron Jobs**:
```cron
* * * * * /bin/bash /home/CPANEL_USER/repositories/smarttech-pm/scripts/cron.sh >> /home/CPANEL_USER/employees-app/shared/logs/cron.log 2>&1
15 3 * * * /bin/bash /home/CPANEL_USER/repositories/smarttech-pm/scripts/cleanup.sh >> /home/CPANEL_USER/employees-app/shared/logs/cleanup.log 2>&1
30 2 * * 0 . /home/CPANEL_USER/employees-app/shared/.env && SMARTTECH_DATA_DIR=/home/CPANEL_USER/employees-app/shared "$(cat /home/CPANEL_USER/employees-app/shared/node.path)" /home/CPANEL_USER/repositories/smarttech-pm/scripts/backup.mjs --kind=weekly >> /home/CPANEL_USER/employees-app/shared/logs/backup.log 2>&1
```

---

## 5. GitHub Actions CI & Publish Rules

- Branch pushes and PRs run `server` (Node `22.13.0`, `22.23.5`, `22`, `24` + `bash -n` + bundle verification) and `mobile` (`expo export`). The `publish` job intentionally skips on untagged branch commits (`if: startsWith(github.ref, 'refs/tags/v')`).
- Creating a verified release requires matching `version.json`, `package.json`, `package-lock.json`, and pushing an annotated tag (`git tag -a v1.2.0 -m "Release v1.2.0" && git push origin v1.2.0`), which builds and attaches `smarttech-pm.json` + `SHA256SUMS.txt`.

---

## 6. Updating to v1.3.2 in release-worker mode (Application root = `employees-app`) — tested order

> If your Application root is `repositories/smarttech-pm`, skip this section and use **section 7**.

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
   - Super Admin and Admin accounts without 2FA (HR, managers and employees: voluntary since v1.5.0) see the 2FA enrolment screen at sign-in. They need their password and an authenticator app; nobody is locked out.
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

## 7. Updating to v1.3.2 in checkout mode (Application root = `repositories/smarttech-pm`) — tested order

This is the current production layout: Passenger runs `app.js` → `server.mjs` directly from the git checkout, settings come from the app's *Environment variables* in cPanel → Setup Node.js App, and the data lives in `SMARTTECH_DATA_DIR` outside the checkout. Tested end to end on Node 22.23.5 with a real `git checkout` v1.3.1 → v1.3.2 → v1.3.1 → v1.3.2 on isolated data (`SECURITY_AUDIT_v1.3.2.md`, section 8).

**Do not start without the administrator's go-ahead.** Nothing below touches the database file, uploads, documents, backups or the keys except the migration step (which first makes its own encrypted backup).

0. **Shell with the same environment as the app.** The maintenance scripts read the configuration from the environment, exactly like the app:
   ```bash
   source /home/CPANEL_USER/nodevenv/repositories/smarttech-pm/22/bin/activate
   cd /home/CPANEL_USER/repositories/smarttech-pm
   node -v                                    # must be 22.13 or newer (22.23.5 tested)
   echo "$NODE_ENV $SMARTTECH_DATA_DIR"       # must print: production /home/CPANEL_USER/employees-app/shared
   ```
   If the variables are empty, the activate script did not export the cPanel values: export them in this shell from a private file (`chmod 600`, outside the checkout), e.g. `set -a; . /home/CPANEL_USER/employees-app/shared/.env; set +a`. **Never run `npm test` in this shell** — use a fresh shell without the production variables for tests (since v1.3.2 the tests isolate themselves, older versions did not).
1. **Verified backup:**
   ```bash
   node scripts/backup.mjs --kind=manual
   node scripts/verify-backup.mjs --latest
   ```
2. **Make sure the checkout has no local edits** (`git status --short` must be empty for tracked files; if it is not, stop and save those changes first — do not discard them).
3. **Switch the code to the release tag, install, build:**
   ```bash
   git fetch origin --tags
   git checkout v1.3.2
   npm ci --omit=dev --ignore-scripts
   npm run build        # REQUIRED: production serves dist/public; without it the browser keeps the old v1.3.1 UI
   ```
4. **Review the settings** in cPanel → Setup Node.js App → Environment variables (same list as section 6, step 3: `TRUSTED_PROXIES` literal IPs only, optional `SMTP_*`, `HTTPS_REDIRECT`, values with `#` quoted in files).
5. **Migrate** (schema 4 → 5; an encrypted pre-migration backup is written to `$SMARTTECH_DATA_DIR/backups` first; the server would also do this on start):
   ```bash
   node scripts/migrate.mjs
   ```
6. **Restart:** cPanel → Setup Node.js App → *Restart*, or `mkdir -p tmp && touch tmp/restart.txt`.
7. **Check:** `curl -s https://bebest.am/api/v1/health` shows `"version":"1.4.5"`; sign in. Privileged accounts without 2FA get the enrolment screen (section 6, step 5).
8. **Rollback to v1.3.1** (code only — the database stays at schema 5, which v1.3.1 can use; data written after the update is kept):
   ```bash
   node scripts/prepare-rollback.mjs     # revokes restricted 2FA-enrolment sessions; prints the schema
   git checkout v1.3.1
   npm ci --omit=dev --ignore-scripts
   npm run build
   mkdir -p tmp && touch tmp/restart.txt
   ```
   Going forward again later is the same steps 3–6. Restore a backup (`CPANEL_INSTALLATION.md`, "Restore") only if the data itself must go back.
9. **Do not use** the in-app "Обновления" page, `scripts/check.sh`/`update.sh`/`rollback.sh` or the update queue of `cron.sh` in this mode: they install into `employees-app/releases`, which Passenger does not serve here. The daily encrypted backup cron line from section 4 still works and is still needed; it reads its settings from `employees-app/shared/.env`, so that private file (`chmod 600`) must hold the same keys and `SMARTTECH_DATA_DIR` as the cPanel environment variables. A key mismatch makes backups unreadable for the app.
10. **Break-glass 2FA reset:** as in section 6, step 8, from the shell of step 0.
