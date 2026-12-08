# SmartTech PM — Production Deployment Guide (cPanel + CloudLinux)

## Production Environment Map

| Setting | Value |
|---|---|
| Hosting | cPanel + CloudLinux (Passenger) |
| Node.js | `22.23.5` (compatible with `>=22.13` and `24`) |
| Production Domain | `https://pm.smarttechllc.am` |
| Application URL (cPanel) | `pm.smarttechllc.am` (Base URI: `/`, **NOT** `smarttechllc.am/pm`) |
| Application Root | `/home/mdvovqwqjkwglcdq/employees-app` |
| Startup File | `app.js` |
| Git Repository Checkout | `/home/mdvovqwqjkwglcdq/repositories/smarttech-pm` |
| Document Root | `/home/mdvovqwqjkwglcdq/public_html/pm` (kept empty / security `.htaccess` only; Passenger routes `/` to Node) |
| Database Engine | SQLite (`node:sqlite`, WAL mode) at `/home/mdvovqwqjkwglcdq/employees-app/shared/data/smarttech.db` |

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

1. In **cPanel → Domains**, confirm `pm.smarttechllc.am` exists with Document Root `/home/mdvovqwqjkwglcdq/public_html/pm` and **Force HTTPS Redirect** enabled.
2. In **cPanel → SSL/TLS Status**, run **Run AutoSSL** for `pm.smarttechllc.am` and verify a valid certificate is installed (never disable TLS verification).
3. In **cPanel → Setup Node.js App** (or Application Manager):
   - **Node.js version:** `22.23.5` (or latest `22.x` available `>=22.13`)
   - **Application mode:** `Production`
   - **Application root:** `/home/mdvovqwqjkwglcdq/employees-app`
   - **Application URL:** `pm.smarttechllc.am` (base `/`) — change away from `smarttechllc.am/pm`!
   - **Application startup file:** `app.js`
4. Keep `public_html/pm` clean of conflicting apps; optionally place [deploy/cpanel-security.htaccess](deploy/cpanel-security.htaccess) rules at `/home/mdvovqwqjkwglcdq/public_html/pm/.htaccess` (preserving any cPanel AutoSSL `.well-known` / Passenger directives).

---

## 3. First-Time Automated Install (cPanel Terminal)

Activate your CloudLinux Node.js Virtual Environment, then run the scoped installer (it modifies **only** `employees-app`, `repositories/smarttech-pm`, and checks `public_html/pm`):

```bash
source /home/mdvovqwqjkwglcdq/nodevenv/employees-app/22/bin/activate
cd /home/mdvovqwqjkwglcdq/repositories/smarttech-pm
SMARTTECH_ROOT=/home/mdvovqwqjkwglcdq/employees-app \
SMARTTECH_REPO=/home/mdvovqwqjkwglcdq/repositories/smarttech-pm \
SMARTTECH_DOCROOT=/home/mdvovqwqjkwglcdq/public_html/pm \
GITHUB_SSH_ALIAS=github-smarttech-pm \
bash scripts/cpanel-install.sh
```

Then populate `/home/mdvovqwqjkwglcdq/employees-app/shared/worker.env` (`chmod 600`) with your fine-grained GitHub token (**Contents: Read-only**):
```dotenv
GITHUB_REPOSITORY=RoyalArm001/smarttech-pm
GITHUB_TOKEN=github_pat_...
```
Re-run `bash scripts/cpanel-install.sh`, then click **Run NPM Install** / **Restart** in cPanel Setup Node.js App if desired (`package.json` is automatically synced to `/home/mdvovqwqjkwglcdq/employees-app/package.json`).

---

## 4. Cron Job (Daily Encrypted Backups, Storage Cleanup & Web Update Queue)

In **cPanel → Cron Jobs**:
```cron
* * * * * /bin/bash /home/mdvovqwqjkwglcdq/repositories/smarttech-pm/scripts/cron.sh >> /home/mdvovqwqjkwglcdq/employees-app/shared/logs/cron.log 2>&1
15 3 * * * /bin/bash /home/mdvovqwqjkwglcdq/repositories/smarttech-pm/scripts/cleanup.sh >> /home/mdvovqwqjkwglcdq/employees-app/shared/logs/cleanup.log 2>&1
30 2 * * * . /home/mdvovqwqjkwglcdq/employees-app/shared/.env && SMARTTECH_DATA_DIR=/home/mdvovqwqjkwglcdq/employees-app/shared "$(cat /home/mdvovqwqjkwglcdq/employees-app/shared/node.path)" /home/mdvovqwqjkwglcdq/repositories/smarttech-pm/scripts/backup.mjs --kind=daily >> /home/mdvovqwqjkwglcdq/employees-app/shared/logs/backup.log 2>&1
```

---

## 5. GitHub Actions CI & Publish Rules

- Branch pushes and PRs run `server` (Node `22.13.0`, `22`, `24` + `bash -n` + bundle verification) and `mobile` (`expo export`). The `publish` job intentionally skips on untagged branch commits (`if: startsWith(github.ref, 'refs/tags/v')`).
- Creating a verified release requires matching `version.json`, `package.json`, `package-lock.json`, and pushing an annotated tag (`git tag -a v1.2.0 -m "Release v1.2.0" && git push origin v1.2.0`), which builds and attaches `smarttech-pm.json` + `SHA256SUMS.txt`.
