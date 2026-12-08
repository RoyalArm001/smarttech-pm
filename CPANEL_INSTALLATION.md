# cPanel + CloudLinux ամբողջական տեղադրման ուղեցույց — SmartTech PM

**Production Domain:** `https://bebest.am`  
**cPanel User:** `CPANEL_USER`  
**Application Root:** `/home/CPANEL_USER/employees-app` (release-worker mode, ստանդարտ) կամ `/home/CPANEL_USER/repositories/smarttech-pm` (checkout mode, բաժին 7)  
**Git Checkout:** `/home/CPANEL_USER/repositories/smarttech-pm`  
**Document Root:** `/home/CPANEL_USER/bebest.am`  
**Node.js:** `22.23.5` (Production, startup file `app.js`)

> Այս ուղեցույցի բոլոր քայլերը վերաբերում են **միայն** `employees-app`, `repositories/smarttech-pm` և `bebest.am` ուղիներին՝ չդիպչելով հաշվում առկա հիմնական `smarttechllc.am` (`public_html`) կայքին։

---

## 1. GitHub Repository Միացում (Public HTTPS կամ Private SSH)

### Տարբերակ A (Խորհուրդ է տրվում Public Repository-ի համար) — HTTPS առանց SSH բանալու
```bash
mkdir -p "$HOME/repositories"
git clone https://github.com/RoyalArm001/smarttech-pm.git "$HOME/repositories/smarttech-pm"
# Եթե արդեն clone արված է և ուզում եք անցնել HTTPS-ի.
git -C "$HOME/repositories/smarttech-pm" remote set-url origin https://github.com/RoyalArm001/smarttech-pm.git
```

### Տարբերակ B (Միայն Private Repository-ի համար) — Read-Only SSH Deploy Key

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

## 2. Դոմեն (`bebest.am`) և SSL/TLS կարգավորում cPanel-ում

1. **cPanel → Domains** բաժնում համոզվեք, որ `bebest.am`-ի Document Root-ը `/home/CPANEL_USER/bebest.am` է (առանձնացված `public_html`-ից), և միացրեք **Force HTTPS Redirect**։ Հիմնական `smarttechllc.am` կայքը չի փոխվում։
2. **cPanel → SSL/TLS Status** բաժնում ընտրեք `bebest.am` և սեղմեք **Run AutoSSL**։ Սպասեք կանաչ Domain Validated սերտիֆիկատի հաստատմանը։
3. **cPanel → Setup Node.js App** բաժնում փոխեք հավելվածի կարգավորումները.
   - **Node.js version:** `22.23.5`
   - **Application mode:** `Production`
   - **Application root:** `/home/CPANEL_USER/employees-app` (կամ `/home/CPANEL_USER/repositories/smarttech-pm` checkout mode-ի համար)
   - **Application URL:** **`bebest.am`** (և Application URI՝ `/`) — հեռացրեք հին `pm.smarttechllc.am` / `smarttechllc.am/pm` արժեքները
   - **Application startup file:** `app.js`
   - Սեղմեք **Save**։

---

## 3. Առաջին տեղադրման Terminal հրամանները (`$HOME/employees-app`)

Մուտք գործեք cPanel Terminal և գործարկեք տեղադրող սկրիպտը (սկրիպտը ինքնուրույն հայտնաբերում է CloudLinux Node.js `22.23.5`-ը, աջակցում է HTTPS remote առանց SSH-ի, կատարում է ստանդարտ cPanel `app.js`-ի backup և տեղադրում իրական bootstrap-ը).

```bash
cd "$HOME/repositories/smarttech-pm"
git fetch origin --tags
git checkout main

SMARTTECH_ROOT="$HOME/employees-app" \
SMARTTECH_REPO="$HOME/repositories/smarttech-pm" \
SMARTTECH_DOCROOT="$HOME/bebest.am" \
bash scripts/cpanel-install.sh
```

Public repository-ի դեպքում `GITHUB_TOKEN` պարտադիր չէ (`shared/worker.env`-ում մնում է դատարկ)։ Եթե repository-ն private է, լրացրեք `GITHUB_TOKEN=` դաշտը **Contents: Read-only** token-ով և վերագործարկեք `bash scripts/cpanel-install.sh`։

Տեղադրումից հետո `$HOME/employees-app/app.js`-ը և `package.json`-ը համաժամեցված կլինեն ակտիվ release-ի հետ (իսկ հին cPanel `app.js`-ը պահված կլինի `shared/backups/bootstrap/`-ում), ուստի cPanel-ի **Run NPM Install** կոճակը կլինի ակտիվ։ Առաջին մուտքից հետո մուտք գործեք `https://bebest.am`, փոխեք ժամանակավոր `ADMIN_PASSWORD`-ը և ջնջեք `ADMIN_PASSWORD=` տողը `shared/.env`-ից։

### Գոյություն ունեցող `shared/.env`-ի անվտանգ թարմացում դեպի `https://bebest.am` (առանց գաղտնաբառերի ու բանալիների կորստի)

```bash
cp -p "$HOME/employees-app/shared/.env" "$HOME/employees-app/shared/backups/env-pre-bebest-$(date -u +%Y%m%dT%H%M%SZ).env" && \
"$(tr -d '\r' < "$HOME/employees-app/shared/node.path")" -e '
const fs = require("node:fs");
const p = process.env.HOME + "/employees-app/shared/.env";
const updates = { NODE_ENV:"production", APP_URL:"https://bebest.am", API_URL:"https://bebest.am/api/v1", CORS_ORIGINS:"https://bebest.am", COOKIE_SECURE:"1", TRUST_PROXY:"1", TRUSTED_PROXIES:"127.0.0.1,::1" };
const seen = new Set();
const lines = fs.readFileSync(p, "utf8").split(/\r?\n/).map(l => { const m = /^([A-Z0-9_]+)=/.exec(l); if (m && Object.hasOwn(updates, m[1])) { seen.add(m[1]); return m[1] + "=" + updates[m[1]]; } return l; });
for (const [k, v] of Object.entries(updates)) if (!seen.has(k)) lines.push(k + "=" + v);
fs.writeFileSync(p + ".tmp", lines.filter((l, i, a) => i < a.length - 1 || l !== "").join("\n") + "\n", { mode: 0o600 });
fs.renameSync(p + ".tmp", p);
'
```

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

## 6. Թարմացում v1.3.2-ի release-worker mode-ում (Application root = `employees-app`)

> Եթե ձեր Application root-ը `repositories/smarttech-pm` է, օգտագործեք **բաժին 7**-ը։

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
git checkout v1.3.5

# 3. Տեղադրում (կամ Super Admin → «Обновления» → ստուգել → տեղադրել)
SMARTTECH_ROOT=/home/CPANEL_USER/employees-app bash scripts/check.sh
SMARTTECH_ROOT=/home/CPANEL_USER/employees-app bash scripts/update.sh
```

- `shared/.env`-ում `TRUSTED_PROXIES`-ը պետք է պարունակի միայն IP հասցեներ (`127.0.0.1,::1`)։ Գաղտնաբառով email վերականգնման համար լրացրեք `SMTP_*` փոփոխականները (տե՛ս `.env.example`)։ `#` պարունակող արժեքները գրեք չակերտներում։
- Թարմացումից հետո Super Admin, Admin և HR օգտատերերը, որոնք չունեն 2FA, մուտքի ժամանակ կտեսնեն 2FA կարգավորման էկրանը (ոչ ոք չի արգելափակվում)։
- Rollback՝ «Обновления» → rollback կամ `bash scripts/rollback.sh` (միայն քայլ 2-ից հետո)։ Տվյալները պահպանվում են։
- cPanel-ի **Run NPM Install** կոճակը կատարում է `npm install`։ Սերվերը արտաքին կախվածություններ չունի, ուստի դա անվնաս է։ Release-ները worker-ը միշտ կառուցում է `npm ci`-ով։
---

## 7. Թարմացում v1.3.2-ի checkout mode-ում (Application root = `repositories/smarttech-pm`)

Ընթացիկ production-ում Passenger-ը `app.js` → `server.mjs`-ը գործարկում է անմիջապես git checkout-ից, կարգավորումները վերցվում են cPanel → Setup Node.js App → *Environment variables*-ից, իսկ տվյալները գտնվում են checkout-ից դուրս՝ `SMARTTECH_DATA_DIR`-ում (օր.՝ `/home/CPANEL_USER/employees-app/shared`)։ Հերթականությունը փորձարկված է Node 22.23.5-ով (մանրամասներ՝ `DEPLOYMENT.md`, բաժին 7)։ Մի սկսեք առանց ադմինիստրատորի հաստատման։

```bash
# 0. Shell՝ նույն միջավայրով, ինչ հավելվածը
source /home/CPANEL_USER/nodevenv/repositories/smarttech-pm/22/bin/activate
cd /home/CPANEL_USER/repositories/smarttech-pm
echo "$NODE_ENV $SMARTTECH_DATA_DIR"   # պետք է լինի՝ production /home/CPANEL_USER/employees-app/shared
# եթե դատարկ է՝ set -a; . /home/CPANEL_USER/employees-app/shared/.env; set +a

# 1. Ստուգված գաղտնագրված backup
node scripts/backup.mjs --kind=manual
node scripts/verify-backup.mjs --latest

# 2. Checkout-ում չպետք է լինեն տեղային փոփոխություններ (արդյունքը պետք է դատարկ լինի)
git status --short --untracked-files=no

# 3. Կոդ, կախվածություններ, frontend build (build-ը պարտադիր է, այլապես կմնա հին UI-ը)
git fetch origin --tags
git checkout v1.3.5
npm ci --omit=dev --ignore-scripts
npm run build

# 4. Միգրացիա (ավտոմատ գաղտնագրված backup)
node scripts/migrate.mjs

# 5. Վերագործարկում (կամ cPanel → Setup Node.js App → Restart)
mkdir -p tmp && touch tmp/restart.txt
curl -s https://bebest.am/api/v1/health   # "version":"1.3.5"
```

Rollback v1.3.1-ի (միայն կոդը. տվյալների բազան մնում է սխեմա 5-ում, որը v1.3.1-ը կարող է օգտագործել, թարմացումից հետո գրված տվյալները պահպանվում են).

```bash
node scripts/prepare-rollback.mjs
git checkout v1.3.1
npm ci --omit=dev --ignore-scripts
npm run build
mkdir -p tmp && touch tmp/restart.txt
```

- Այս mode-ում **մի օգտագործեք** «Обновления» էջը, `check.sh`/`update.sh`/`rollback.sh`-ը. դրանք տեղադրում են `employees-app/releases`-ում, որը Passenger-ը այստեղ չի սպասարկում։
- Օրական backup-ի cron-ը (բաժին 5) կարդում է `employees-app/shared/.env`-ը, ուստի այդ ֆայլում (`chmod 600`) բանալիները և `SMARTTECH_DATA_DIR`-ը պետք է համընկնեն cPanel-ի environment variables-ի հետ։
- **Երբեք մի գործարկեք `npm test` production միջավայրով shell-ում.** թեստերի համար բացեք նոր, մաքուր shell։
