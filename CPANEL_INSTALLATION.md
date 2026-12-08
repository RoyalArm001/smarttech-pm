# cPanel + CloudLinux ամբողջական տեղադրման ուղեցույց — SmartTech PM

**Production Domain:** `https://pm.smarttechllc.am`  
**cPanel User:** `mdvovqwqjkwglcdq`  
**Application Root:** `/home/mdvovqwqjkwglcdq/employees-app`  
**Git Checkout:** `/home/mdvovqwqjkwglcdq/repositories/smarttech-pm`  
**Document Root:** `/home/mdvovqwqjkwglcdq/public_html/pm`  
**Node.js:** `22.23.5` (Production, startup file `app.js`)

> Այս ուղեցույցի բոլոր քայլերը վերաբերում են **միայն** `employees-app`, `repositories/smarttech-pm` և `public_html/pm` պանակներին՝ չդիպչելով հաշվում առկա մյուս `smarttech` նախագծին։

---

## 1. SSH Deploy Key-ի կարգավորում (`Permission denied (publickey)`-ի լուծում)

cPanel Terminal-ում ստեղծեք առանձին read-only SSH բանալի՝ չվնասելով գոյություն ունեցող `~/.ssh/id_*` բանալիները.

```bash
mkdir -p ~/.ssh && chmod 700 ~/.ssh
ssh-keygen -t ed25519 -C "cpanel-smarttech-pm-deploy" -f ~/.ssh/id_ed25519_smarttech_pm -N ""
cat ~/.ssh/id_ed25519_smarttech_pm.pub
```

1. Պատճենեք public key-ը GitHub → `RoyalArm001/smarttech-pm` → **Settings → Deploy keys → Add deploy key** (թողեք **Allow write access**-ը անջատված)։
2. Ավելացրեք alias `~/.ssh/config`-ում (`chmod 600 ~/.ssh/config`).

```sshconfig
Host github-smarttech-pm
  HostName github.com
  User git
  IdentityFile ~/.ssh/id_ed25519_smarttech_pm
  IdentitiesOnly yes
```

3. Ստուգեք կապը և clone արեք մասնավոր պահոցը cPanel-ի checkout պանակում.

```bash
ssh -T git@github-smarttech-pm
mkdir -p /home/mdvovqwqjkwglcdq/repositories
git clone git@github-smarttech-pm:RoyalArm001/smarttech-pm.git /home/mdvovqwqjkwglcdq/repositories/smarttech-pm
```

*(Եթե GitHub repository-ն արդեն clone է արված HTTPS-ով կամ հին remote-ով, թարմացրեք միայն այս repo-ի remote-ը. `git -C /home/mdvovqwqjkwglcdq/repositories/smarttech-pm remote set-url origin git@github-smarttech-pm:RoyalArm001/smarttech-pm.git`։)*

---

## 2. Subdomain (`pm.smarttechllc.am`) և SSL/TLS կարգավորում cPanel-ում

1. **cPanel → Domains** բաժնում համոզվեք, որ `pm.smarttechllc.am`-ի Document Root-ը `/home/mdvovqwqjkwglcdq/public_html/pm` է, և միացրեք **Force HTTPS Redirect**։
2. **cPanel → SSL/TLS Status** բաժնում ընտրեք `pm.smarttechllc.am` և սեղմեք **Run AutoSSL**։ Սպասեք կանաչ Domain Validated սերտիֆիկատի հաստատմանը։
3. **cPanel → Setup Node.js App** բաժնում փոխեք հավելվածի կարգավորումները.
   - **Node.js version:** `22.23.5`
   - **Application mode:** `Production`
   - **Application root:** `/home/mdvovqwqjkwglcdq/employees-app`
   - **Application URL:** ընտրեք **`pm.smarttechllc.am`** (և ուղին՝ `/`) — հեռացրեք հին `smarttechllc.am/pm` արժեքը
   - **Application startup file:** `app.js`
   - Սեղմեք **Save**։

---

## 3. Առաջին տեղադրման Terminal հրամանները

Մուտք գործեք cPanel Terminal, ակտիվացրեք CloudLinux Node.js virtual environment-ը (ըստ cPanel-ի ցուցադրած `source` ուղու) և գործարկեք `cpanel-install.sh`-ը.

```bash
source /home/mdvovqwqjkwglcdq/nodevenv/employees-app/22/bin/activate
cd /home/mdvovqwqjkwglcdq/repositories/smarttech-pm
git fetch origin --tags
git checkout main # կամ համաձայնեցված թողարկման tag/branch

SMARTTECH_ROOT=/home/mdvovqwqjkwglcdq/employees-app \
SMARTTECH_REPO=/home/mdvovqwqjkwglcdq/repositories/smarttech-pm \
SMARTTECH_DOCROOT=/home/mdvovqwqjkwglcdq/public_html/pm \
GITHUB_SSH_ALIAS=github-smarttech-pm \
bash scripts/cpanel-install.sh
```

Երբ սկրիպտը ստեղծի `/home/mdvovqwqjkwglcdq/employees-app/shared/worker.env`, լրացրեք fine-grained GitHub token-ը (**Contents: Read-only** միայն `RoyalArm001/smarttech-pm`-ի համար) և կրկին գործարկեք.

```bash
cat > /home/mdvovqwqjkwglcdq/employees-app/shared/worker.env <<'EOF'
GITHUB_REPOSITORY=RoyalArm001/smarttech-pm
GITHUB_TOKEN=github_pat_REPLACE_ME
EOF
chmod 600 /home/mdvovqwqjkwglcdq/employees-app/shared/worker.env

SMARTTECH_ROOT=/home/mdvovqwqjkwglcdq/employees-app \
SMARTTECH_REPO=/home/mdvovqwqjkwglcdq/repositories/smarttech-pm \
SMARTTECH_DOCROOT=/home/mdvovqwqjkwglcdq/public_html/pm \
GITHUB_SSH_ALIAS=github-smarttech-pm \
bash scripts/cpanel-install.sh
```

Տեղադրումից հետո `/home/mdvovqwqjkwglcdq/employees-app/package.json`-ը համաժամեցված կլինի ակտիվ release-ի հետ, ուստի cPanel-ի **Run NPM Install** կոճակը կլինի ակտիվ։ Առաջին մուտքից հետո մուտք գործեք `https://pm.smarttechllc.am`, փոխեք ժամանակավոր `ADMIN_PASSWORD`-ը և ջնջեք `ADMIN_PASSWORD=` տողը `shared/.env`-ից։

---

## 4. Database Migration և Backup հրամաններ (Առանձին/Ձեռքով ստուգում)

```bash
source /home/mdvovqwqjkwglcdq/nodevenv/employees-app/22/bin/activate
set -a; source /home/mdvovqwqjkwglcdq/employees-app/shared/.env; set +a
export SHARED_DIR=/home/mdvovqwqjkwglcdq/employees-app/shared
export DB_PATH=/home/mdvovqwqjkwglcdq/employees-app/shared/data/smarttech.db

# Ստուգված գաղտնագրված backup (AES-256-GCM)
node /home/mdvovqwqjkwglcdq/repositories/smarttech-pm/scripts/backup.mjs --kind=manual
node /home/mdvovqwqjkwglcdq/repositories/smarttech-pm/scripts/verify-backup.mjs --latest

# Forward-only SQLite միգրացիա (ավտոմատ pre-migrate backup-ով)
node /home/mdvovqwqjkwglcdq/repositories/smarttech-pm/scripts/migrate.mjs
```

---

## 5. Cron առաջադրանքներ (Auto-Update Worker, Storage Cleanup և Օրական Backup)

```cron
* * * * * SMARTTECH_ROOT=/home/mdvovqwqjkwglcdq/employees-app /bin/bash /home/mdvovqwqjkwglcdq/repositories/smarttech-pm/scripts/cron.sh >> /home/mdvovqwqjkwglcdq/employees-app/shared/logs/cron.log 2>&1
15 3 * * * SMARTTECH_ROOT=/home/mdvovqwqjkwglcdq/employees-app /bin/bash /home/mdvovqwqjkwglcdq/repositories/smarttech-pm/scripts/cleanup.sh >> /home/mdvovqwqjkwglcdq/employees-app/shared/logs/cleanup.log 2>&1
30 2 * * * . /home/mdvovqwqjkwglcdq/employees-app/shared/.env && SHARED_DIR=/home/mdvovqwqjkwglcdq/employees-app/shared DB_PATH=/home/mdvovqwqjkwglcdq/employees-app/shared/data/smarttech.db "$(cat /home/mdvovqwqjkwglcdq/employees-app/shared/node.path)" /home/mdvovqwqjkwglcdq/repositories/smarttech-pm/scripts/backup.mjs --kind=daily >> /home/mdvovqwqjkwglcdq/employees-app/shared/logs/backup.log 2>&1
```
