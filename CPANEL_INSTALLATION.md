# cPanel + CloudLinux ամբողջական տեղադրման ուղեցույց — SmartTech PM

**Production Domain:** `https://pm.smarttechllc.am`  
**cPanel User:** `CPANEL_USER`  
**Application Root:** `/home/CPANEL_USER/employees-app`  
**Git Checkout:** `/home/CPANEL_USER/repositories/smarttech-pm`  
**Document Root:** `/home/CPANEL_USER/public_html/pm`  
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
mkdir -p /home/CPANEL_USER/repositories
git clone git@github-smarttech-pm:RoyalArm001/smarttech-pm.git /home/CPANEL_USER/repositories/smarttech-pm
```

*(Եթե GitHub repository-ն արդեն clone է արված HTTPS-ով կամ հին remote-ով, թարմացրեք միայն այս repo-ի remote-ը. `git -C /home/CPANEL_USER/repositories/smarttech-pm remote set-url origin git@github-smarttech-pm:RoyalArm001/smarttech-pm.git`։)*

---

## 2. Subdomain (`pm.smarttechllc.am`) և SSL/TLS կարգավորում cPanel-ում

1. **cPanel → Domains** բաժնում համոզվեք, որ `pm.smarttechllc.am`-ի Document Root-ը `/home/CPANEL_USER/public_html/pm` է, և միացրեք **Force HTTPS Redirect**։
2. **cPanel → SSL/TLS Status** բաժնում ընտրեք `pm.smarttechllc.am` և սեղմեք **Run AutoSSL**։ Սպասեք կանաչ Domain Validated սերտիֆիկատի հաստատմանը։
3. **cPanel → Setup Node.js App** բաժնում փոխեք հավելվածի կարգավորումները.
   - **Node.js version:** `22.23.5`
   - **Application mode:** `Production`
   - **Application root:** `/home/CPANEL_USER/employees-app`
   - **Application URL:** ընտրեք **`pm.smarttechllc.am`** (և ուղին՝ `/`) — հեռացրեք հին `smarttechllc.am/pm` արժեքը
   - **Application startup file:** `app.js`
   - Սեղմեք **Save**։

---

## 3. Առաջին տեղադրման Terminal հրամանները

Մուտք գործեք cPanel Terminal, ակտիվացրեք CloudLinux Node.js virtual environment-ը (ըստ cPanel-ի ցուցադրած `source` ուղու) և գործարկեք `cpanel-install.sh`-ը.

```bash
source /home/CPANEL_USER/nodevenv/employees-app/22/bin/activate
cd /home/CPANEL_USER/repositories/smarttech-pm
git fetch origin --tags
git checkout main # կամ համաձայնեցված թողարկման tag/branch

SMARTTECH_ROOT=/home/CPANEL_USER/employees-app \
SMARTTECH_REPO=/home/CPANEL_USER/repositories/smarttech-pm \
SMARTTECH_DOCROOT=/home/CPANEL_USER/public_html/pm \
GITHUB_SSH_ALIAS=github-smarttech-pm \
bash scripts/cpanel-install.sh
```

Երբ սկրիպտը ստեղծի `/home/CPANEL_USER/employees-app/shared/worker.env`, լրացրեք fine-grained GitHub token-ը (**Contents: Read-only** միայն `RoyalArm001/smarttech-pm`-ի համար) և կրկին գործարկեք.

```bash
cat > /home/CPANEL_USER/employees-app/shared/worker.env <<'EOF'
GITHUB_REPOSITORY=RoyalArm001/smarttech-pm
GITHUB_TOKEN=github_pat_REPLACE_ME
EOF
chmod 600 /home/CPANEL_USER/employees-app/shared/worker.env

SMARTTECH_ROOT=/home/CPANEL_USER/employees-app \
SMARTTECH_REPO=/home/CPANEL_USER/repositories/smarttech-pm \
SMARTTECH_DOCROOT=/home/CPANEL_USER/public_html/pm \
GITHUB_SSH_ALIAS=github-smarttech-pm \
bash scripts/cpanel-install.sh
```

Տեղադրումից հետո `/home/CPANEL_USER/employees-app/package.json`-ը համաժամեցված կլինի ակտիվ release-ի հետ, ուստի cPanel-ի **Run NPM Install** կոճակը կլինի ակտիվ։ Առաջին մուտքից հետո մուտք գործեք `https://pm.smarttechllc.am`, փոխեք ժամանակավոր `ADMIN_PASSWORD`-ը և ջնջեք `ADMIN_PASSWORD=` տողը `shared/.env`-ից։

---

## 4. Database Migration և Backup հրամաններ (Առանձին/Ձեռքով ստուգում)

```bash
source /home/CPANEL_USER/nodevenv/employees-app/22/bin/activate
set -a; source /home/CPANEL_USER/employees-app/shared/.env; set +a
export SHARED_DIR=/home/CPANEL_USER/employees-app/shared
export DB_PATH=/home/CPANEL_USER/employees-app/shared/data/smarttech.db

# Ստուգված գաղտնագրված backup (AES-256-GCM)
node /home/CPANEL_USER/repositories/smarttech-pm/scripts/backup.mjs --kind=manual
node /home/CPANEL_USER/repositories/smarttech-pm/scripts/verify-backup.mjs --latest

# Forward-only SQLite միգրացիա (ավտոմատ pre-migrate backup-ով)
node /home/CPANEL_USER/repositories/smarttech-pm/scripts/migrate.mjs
```

---

## 5. Cron առաջադրանքներ (Auto-Update Worker, Storage Cleanup և Օրական Backup)

```cron
* * * * * SMARTTECH_ROOT=/home/CPANEL_USER/employees-app /bin/bash /home/CPANEL_USER/repositories/smarttech-pm/scripts/cron.sh >> /home/CPANEL_USER/employees-app/shared/logs/cron.log 2>&1
15 3 * * * SMARTTECH_ROOT=/home/CPANEL_USER/employees-app /bin/bash /home/CPANEL_USER/repositories/smarttech-pm/scripts/cleanup.sh >> /home/CPANEL_USER/employees-app/shared/logs/cleanup.log 2>&1
30 2 * * * . /home/CPANEL_USER/employees-app/shared/.env && SHARED_DIR=/home/CPANEL_USER/employees-app/shared DB_PATH=/home/CPANEL_USER/employees-app/shared/data/smarttech.db "$(cat /home/CPANEL_USER/employees-app/shared/node.path)" /home/CPANEL_USER/repositories/smarttech-pm/scripts/backup.mjs --kind=daily >> /home/CPANEL_USER/employees-app/shared/logs/backup.log 2>&1
```

---

## 6. Թարմացում v1.3.2-ի (անվտանգության թարմացում)

Ամբողջական, փորձարկված հերթականությունը՝ `DEPLOYMENT.md` → «Updating to v1.3.2»։ Մի սկսեք առանց ադմինիստրատորի հաստատման։ Թարմացումը չի փոփոխում `shared/.env`-ը, տվյալների բազան, `uploads`-ը և բանալիները։

```bash
source /home/CPANEL_USER/nodevenv/employees-app/22/bin/activate
set -a; source /home/CPANEL_USER/employees-app/shared/.env; set +a
export SHARED_DIR=/home/CPANEL_USER/employees-app/shared
export DB_PATH=/home/CPANEL_USER/employees-app/shared/data/smarttech.db

# 1. Ստուգված գաղտնագրված backup
node /home/CPANEL_USER/repositories/smarttech-pm/scripts/backup.mjs --kind=manual
node /home/CPANEL_USER/repositories/smarttech-pm/scripts/verify-backup.mjs --latest

# 2. Նախ թարմացրեք repository checkout-ը (cron worker-ն աշխատում է այստեղից)
cd /home/CPANEL_USER/repositories/smarttech-pm
git fetch origin --tags
git checkout v1.3.2

# 3. Տեղադրում (կամ Super Admin → «Обновления» → ստուգել → տեղադրել)
SMARTTECH_ROOT=/home/CPANEL_USER/employees-app bash scripts/check.sh
SMARTTECH_ROOT=/home/CPANEL_USER/employees-app bash scripts/update.sh
```

- `shared/.env`-ում `TRUSTED_PROXIES`-ը պետք է պարունակի միայն IP հասցեներ (`127.0.0.1,::1`)։ Գաղտնաբառով email վերականգնման համար լրացրեք `SMTP_*` փոփոխականները (տե՛ս `.env.example`)։ `#` պարունակող արժեքները գրեք չակերտներում։
- Թարմացումից հետո Super Admin, Admin և HR օգտատերերը, որոնք չունեն 2FA, մուտքի ժամանակ կտեսնեն 2FA կարգավորման էկրանը (ոչ ոք չի արգելափակվում)։
- Rollback՝ «Обновления» → rollback կամ `bash scripts/rollback.sh` (միայն քայլ 2-ից հետո)։ Տվյալները պահպանվում են։
- cPanel-ի **Run NPM Install** կոճակը կատարում է `npm install`։ Սերվերը արտաքին կախվածություններ չունի, ուստի դա անվնաս է։ Release-ները worker-ը միշտ կառուցում է `npm ci`-ով։