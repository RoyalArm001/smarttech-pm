# SmartTech PM `1.2.0` — Production Deployment & Audit Report

**Repository:** https://github.com/RoyalArm001/smarttech-pm  
**Target Domain:** https://pm.smarttechllc.am  
**Integrated Branch:** `security/database-hardening` (merged `origin/main` @ `45ba1d4` + security/DB hardening + cPanel production fixes)

---

## 1. Հայտնաբերված խնդիրներ (Իրական կոդի և սերվերի աուդիտ)

| # | Խնդիր | Աղբյուր / Վայր | Ազդեցություն | Կարգավիճակ |
|---|---|---|---|---|
| 1 | `Publish: Skipped` GitHub Actions-ում | `.github/workflows/ci.yml` (`if: startsWith(github.ref, 'refs/tags/v')`) | Նախատեսված վարքագիծ՝ branch push-ի ժամանակ անստուգ կոդը չի հրապարակվում, release-ը ստեղծվում է միայն `v*` tag push-ից հետո | Ստուգված է և ուժեղացված (`SHA256SUMS.txt` + bundle manifest check + Node `22`) |
| 2 | Սխալ default Application Root `scripts/dispatch.sh`-ում | `scripts/dispatch.sh` (`$HOME/apps/smarttech-pm`) | Իրական սերվերում root-ը `/home/mdvovqwqjkwglcdq/employees-app` է | Ուղղված է (`$HOME/employees-app` առաջնահերթությամբ + `SMARTTECH_ROOT`) |
| 3 | Բացակայող `package.json` Application Root-ում | `lib/deployment.mjs`, `scripts/worker.mjs` | CloudLinux cPanel-ի **Run NPM Install** կոճակը անջատված էր | Ուղղված է (`syncRootRuntimeFiles` + `worker.mjs` sync `package.json` & `package-lock.json`) |
| 4 | `lib/release.mjs`-ը բաց էր թողնում `src/`, `migrations/`, `deploy/` | `lib/release.mjs` (`allowed`, `required`) | Release bundle-ը չէր պարունակի hardened backend-ը | Ուղղված է + ստուգված `ci.yml`-ում |
| 5 | `lib/deployment.mjs` չգաղտնագրված `.db` backup + v1 schema limit | `lib/deployment.mjs`, `lib/schema.mjs`, `version.json` | Plaintext PII backup-ում և v3 schema migration արգելափակում | Ուղղված է (AES-256-GCM `STBK1` backup + `scripts/migrate.mjs` + `schema: 3`) |
| 6 | Application URL `smarttechllc.am/pm` + `Permission denied (publickey)` | cPanel կարգավորում / SSH deploy key | Սխալ subdomain routing և Git checkout-ի մերժում | Հստակ հրահանգներ և `scripts/cpanel-install.sh` (`github-smarttech-pm` alias) |
| 7 | Node.js `22.23.5` համատեղելիություն | `tests/security-auth-rbac-api.test.mjs` | Node 22-ում `crypto.argon2` բացակայում է (fallback `scrypt2$`) | Ուղղված է (ավտոմատ `Argon2id` Node 24-ում և ուժեղացված `scrypt2$` Node 22-ում) |
| 8 | MySQL vs SQLite անհամապատասխանություն պահանջի և կոդի միջև | Իրական կոդը օգտագործում է `node:sqlite`, ոչ MySQL | `DB_HOST`/`DB_USER` կոդում չեն օգտագործվում | Բացահայտ զեկուցված է, առանց թույլտվության DB շարժիչը չի փոխվել |
| 9 | `mobile/App.js` հին `/api/v1/mobile/login` և միայնակ token | `mobile/App.js` | Չէր աջակցում 2FA և rotating refresh token-ներ | Ուղղված է (`mobile/App.js` թարմացված + `expo export` անցած) |

---

## 2. Ֆայլերի ամփոփագիր (Ավելացված և թարմացված)

- **Հիմնական Deployment & Config:** `app.js`, `package.json`, `package-lock.json`, `version.json`, `CHANGELOG.md`, `.env.example`, `.gitignore`, `.cpanel.yml`, `deploy/cpanel-security.htaccess`, `.github/workflows/ci.yml`
- **Deployment / Worker / Release Modules:** `lib/deployment.mjs`, `lib/release.mjs`, `lib/operations.mjs`, `lib/schema.mjs`, `scripts/build.mjs`, `scripts/package.mjs`, `scripts/worker.mjs`, `scripts/dispatch.sh`, `scripts/cpanel-install.sh`
- **Hardened Server & DB Modules:** `server.mjs`, `src/{app,auth,backup,config,crypto,db,files,http,migrate,rbac,routes,validation}.mjs`, `migrations/{001..003}_*.sql`, `scripts/{migrate,backup,verify-backup,restore,pre-update-check,post-update-verify,rollback-guard}.mjs`
- **Web & Mobile Clients:** `public/{index.html,app.js,app.css,logo.svg}` (ներառյալ լոգո, login անիմացիա, 2FA, և Super Admin `⚙ Обновления` վահանակ), `mobile/App.js`, `mobile/api.mjs`
- **Փաստաթղթեր:** `SECURITY.md`, `DEPLOYMENT.md`, `CPANEL_INSTALLATION.md`, `DEPLOYMENT_REPORT.md`, `SECURITY_REPORT.md`, `SECURITY_CONTRACT.md`, `DATABASE_REPORT.md`, `BACKUP_RECOVERY.md`, `API_SECURITY.md`

---

## 3. cPanel-ի ճշգրիտ կարգավորումները (`pm.smarttechllc.am`)

- **Node.js Version:** `22.23.5`
- **Application Mode:** `Production`
- **Application Root:** `/home/mdvovqwqjkwglcdq/employees-app`
- **Application URL:** `pm.smarttechllc.am` (Base URI `/`)
- **Application Startup File:** `app.js`
- **Document Root:** `/home/mdvovqwqjkwglcdq/public_html/pm`
- **SSL/TLS:** AutoSSL + Force HTTPS Redirect միացված (`APP_URL=https://pm.smarttechllc.am`, `TRUST_PROXY=1`, `COOKIE_SECURE=1`)

---

## 4. Environment Variables-ի ամբողջական ցանկ (ըստ իրական կոդի)

### `shared/.env` (Web Runtime)
| Փոփոխական | Պարտադիր | Նշանակություն |
|---|---|---|
| `NODE_ENV` | Այո | `production` (`app.js`-ը նույնպես սահմանում է) |
| `APP_URL` | Այո | `https://pm.smarttechllc.am` (HTTPS redirect, healthcheck, CORS) |
| `API_URL` | Ոչ | `https://pm.smarttechllc.am/api/v1` (փաստաթղթավորված API endpoint) |
| `TRUST_PROXY` / `TRUSTED_PROXIES` | Այո | `1` և `127.0.0.1,::1` (Passenger/reverse proxy IP/HTTPS) |
| `COOKIE_SECURE` | Այո | `1` (HTTPS `Secure` cookie + HSTS) |
| `CORS_ORIGINS` | Այո | `https://pm.smarttechllc.am` |
| `DATA_ENCRYPTION_KEY` (alias `SESSION_SECRET`) | Այո | 64 hex նիշ՝ աշխատակիցների PII, 2FA գաղտնիքների և ֆայլերի AES-256-GCM բանալի |
| `AUTH_TOKEN_SECRET` (alias `JWT_SECRET`) | Այո | 64 hex նիշ՝ JWT Access և CSRF HMAC բանալի |
| `BACKUP_ENCRYPTION_KEY` | Այո | Առանձին 64 hex նիշ՝ գաղտնագրված SQLite backup-ների (`STBK1`) համար |
| `DB_PATH` / `SMARTTECH_DATA_DIR` | Սահմանվում է | `/home/mdvovqwqjkwglcdq/employees-app/shared/data/smarttech.db` |
| `BACKUP_DIR` / `BACKUPS_DIR` | Ոչ | Դեֆոլտ՝ `shared/backups` |
| `UPLOAD_DIR` / `UPLOADS_DIR` | Ոչ | Դեֆոլտ՝ `shared/uploads` |
| `LOGS_DIR` | Ոչ | Դեֆոլտ՝ `shared/logs` |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `SUPER_ADMIN_ID` | Առաջին գործարկում | Առաջին Super Admin հաշիվ (հեռացնել `ADMIN_PASSWORD`-ը մուտքից հետո) |
| `ACCESS_TOKEN_TTL_SEC` / `REFRESH_TOKEN_DAYS` / `SESSION_IDLE_HOURS` | Ոչ | `900`, `14`, `24` |
| `BACKUP_RETENTION_DAILY` / `_PRE_UPDATE` / `_MANUAL` | Ոչ | `14`, `30`, `14` օր |
| `ANDROID_STORE_URL` / `IOS_STORE_URL` | Ոչ | Play Store / App Store HTTPS URL-ներ |

### `shared/worker.env` (Cron / Deployment Worker)
- `GITHUB_REPOSITORY=RoyalArm001/smarttech-pm`
- `GITHUB_TOKEN=<fine-grained token, միայն Contents: Read-only>`

### Նշում MySQL փոփոխականների մասին
`DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` փոփոխականները չեն օգտագործվում ընթացիկ կոդում, քանի որ կոդը աշխատում է SQLite-ով (`DB_PATH`)։ Եթե հաստատվի անցում MySQL/MariaDB-ի, անհրաժեշտ կլինի առանձին `smarttech_runtime` (`SELECT, INSERT, UPDATE, DELETE`) և `smarttech_migrator` (`CREATE, ALTER, INDEX, DROP`) MySQL օգտատերեր։

---

## 5. Անցկացված թեստերի և build-երի իրական արդյունքները

- `npm run build` (`scripts/build.mjs`): **Անցել է** (բոլոր `.mjs`, `app.js`, `public/app.js` syntax ստուգումները + `dist/public` asset-ները ստուգված են)։
- `npm run release` (`scripts/package.mjs`): **Անցել է** (`dist/smarttech-pm.json` ստեղծված է՝ ներառելով `src/`, `migrations/`, `deploy/`, `public/logo.svg`)։
- `npm test` (`node --test tests/*.test.mjs`): **8/8 թեստ անցել է (0 failed, 0 skipped)**՝
  - `tests/api.test.mjs`
  - `tests/database-and-backup.test.mjs`
  - `tests/deployment.test.mjs`
  - `tests/health.test.mjs`
  - `tests/security-auth-rbac-api.test.mjs`
- `bash -n scripts/*.sh`: **9/9 shell սկրիպտ անցել է** (`backup.sh`, `check.sh`, `cpanel-install.sh`, `cron.sh`, `deploy.sh`, `dispatch.sh`, `healthcheck.sh`, `rollback.sh`, `update.sh`)։
- `npm --prefix mobile run build` (`expo export --platform android --platform ios`): **Անցել է** (`Android` և `iOS` Hermes `.hbc` փաթեթները կառուցվել են)։

---

## 6. Չլուծված / Արտաքին կախվածությամբ կետեր (Թափանցիկ զեկուցում)

1. **Կենդանի cPanel սերվերի վրա գործարկումը (SSH, AutoSSL, Application URL `pm.smarttechllc.am`, Cron, `worker.env`)** չի կարող կատարվել տեղային Windows մեքենայից և պետք է կատարվի cPanel Terminal-ում/UI-ում [CPANEL_INSTALLATION.md](CPANEL_INSTALLATION.md)-ի քայլերով։
2. **`main` branch-ում merge և `v1.2.0` GitHub Release ստեղծումը.** փոփոխությունները push են արվում `security/database-hardening` branch-ում (առանց `main` կամ force push վերագրելու)։ `main` merge-ից և `v1.2.0` tag push-ից հետո GitHub Actions `publish` job-ը ավտոմատ կհրապարակի `v1.2.0` Release-ը (կամ `gh` CLI-ով համապատասխան token-ով)։
3. **Database շարժիչ.** համակարգը մնացել է SQLite-ում (`node:sqlite`), քանի որ MySQL/MariaDB տեղափոխումը պահանջում է բացահայտ հաստատում և driver-ի ավելացում։
4. **Mobile Expo dependencies (`npm audit --prefix mobile`).** 6 տրանզիտիվ խոցելիություն (`3 moderate`, `3 high`՝ `glob`, `minimatch`, `zod` build tooling-ի ներսում) մնում են բաց upstream Expo SDK 56-ի մեջ։
5. **SMTP առաքում.** password reset token-ները ստեղծվում են անվտանգ Admin/HR API-ով մինչև արտաքին SMTP սերվերի կցումը։
