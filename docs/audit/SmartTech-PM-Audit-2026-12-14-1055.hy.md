# SmartTech PM — Անկախ ամբողջական համակարգային աուդիտ

- **Ամսաթիվ և ժամ՝** 2026-12-14 10:55 (+04:00)
- **Ստուգված repository տարբերակ՝** `1.8.1` (`package.json`, `version.json`), **schema՝** `16` (`min: 11`, `max: 16`), **commit SHA՝** `5ce9e5f42204a84853cfcaf9ee8191ec1b5e8f53` (`origin/main`)
- **Արտադրական կայք (`https://bebest.am`) փաստացի վիճակ՝** ներկայումս տեղադրված է **`v1.7.9`** (`schemaVersion: "016"`, `dbVersion: "10.11.20-MariaDB-cll-lve"`, `instance: "c350b900-6ef3-4e60-acae-72dc5340e345"`), քանի որ `v1.8.1` release tag-ը դեռ հրապարակված չէ։
- **Ռեժիմ՝** **ՄԻԱՅՆ ԱՈՒԴԻՏ** — կոդի ուղղում, commit, push, merge, tag, release, deployment, `.env`/բազայի/production փոփոխություն **չի կատարվել**։ Պահպանված են բոլոր նախորդ զեկույցները և աշխատանքային գրանցամատյանները (`docs/audit/WORK-REPORT.md`, `docs/audit/worklogs/*`)։

---

## 1. Պատրաստվածության ամփոփ գնահատական (համեմատություն 48% բազայի հետ)

| Ցուցանիշ | Նախորդ աուդիտ (`v1.7.9`, `f9df204`) | Ներկա աուդիտ (`v1.8.1`, `5ce9e5f`) | Փոփոխություն |
|---|---:|---:|---:|
| **Ընդհանուր հաստատված պատրաստվածություն (50 չափանիշ)** | **48%** (`24/50`) | **52%** (`26/50`) | **+4% (+2 կետ)** |
| **Անվտանգություն (խիստ 5-կետային ոլորտ `R11–R15` / լայն 12-կետային շերտ)** | 40% (`2/5`) | **40%** (`2/5`) / **42%** (`5/12`) | Անփոփոխ՝ Critical/High բացերը մնում են |
| **Կայունություն (17 տվյալների/բազայի/recovery/hosting չափանիշ)** | — | **41%** (`7/17`, և 1 մասնակի) | Ցածր՝ `C02`, `H03–H06`, `H08`, `doctor.mjs` |
| Հաստատված (`✓ / V`) | 24 (48%) | **26 (52%)** | +2 |
| Թերությամբ (`✗ / D`) | 16 (32%) | **15 (30%)** | -1 |
| Մասնակի (`~ / P`) | 3 (6%) | **3 (6%)** | 0 |
| Չստուգված (`? / U`) | 7 (14%) | **6 (12%)** | -1 |

> **Կարևոր եզրակացություն.** Թեև հաստատված չափանիշների քանակը 48%-ից բարձրացել է 52% (հիմնականում ինքնուրույն PDF.js preview-ի, CSP-անվտանգ տեղական նկարի preview-ի, Project Priority ֆիլտրի և `v1.8.1` արտաքին անվտանգության խստացումների շնորհիվ), **բաց Critical (`C01`, `C02`) և High (`H01–H06`, `H08–H10`) խնդիրների պատճառով թեկնածուն դեռ պատրաստ չէ արտադրական թողարկման կամ ավտոմատ թարմացման համար։**

### Ոլորտային պատրաստվածություն (նույն 50 չափանիշներով)

| Ոլորտ | 5 չափանիշները (`5ce9e5f`) | Պատրաստվածություն | Համեմատություն 2026-12-13-ի հետ |
|---|---|---:|---|
| 1. Frontend/backend (`R01–R05`) | ✓ CRUD (`R01`), ✓ Duplicate Task (`R02`), ✗ ավարտված առաջադրանքի փոփոխում (`R03`), ✓ տեղական/պահպանված preview (`R04`), ✓ Priority+Search+Status (`R05`) | **80%** (`4/5`) | +40% (նախկինում 40%) |
| 2. Տվյալների բազա (`R06–R10`) | ✓ MySQL live (`R06`), ✓ migration համեմատում (`R07`), ✓ schema upgrade (`R08`), ✗ կապի կորստի տրանզակցիա (`R09`), ✗ migration checksum (`R10`) | **60%** (`3/5`) | Անփոփոխ (60%) |
| 3. Անվտանգություն (`R11–R15`) | ✓ MFA (`R11`), ✓ հիմնական RBAC/IDOR (`R12`), ✗ email/activation կապ (`R13`), ✗ կոդավորման բանալու ստուգում (`R14`), ✗ audit շղթա (`R15`) | **40%** (`2/5`) | Անփոփոխ (40%) |
| 4. Աշխատակցի ջնջում (`R16–R20`) | ✓ պաշտպանված դերեր/հաշիվներ (`R16`), ✓ հաստատում (`R17`), ? soft delete/session revoke (`R18`), ? վերանշանակում (`R19`), ? պատմություն (`R20`) | **40%** (`2/5`) | Անփոփոխ (40%) |
| 5. SMTP/ծանուցումներ (`R21–R25`) | ✓ լեզվային նամակներ (`R21`), ✓ բացակայող SMTP գաղտնաբառ (`R22`), ✗ սխալ SMTP կարգավորում (`R23`), ✗ resend հին հղում (`R24`), ✗ հետաձգված ծանուցում (`R25`) | **40%** (`2/5`) | Անփոփոխ (40%) |
| 6. Ինտեգրումներ (`R26–R30`) | ✓ OAuth mock (`R26`), ✓ SSRF (`R27`), ✓ ներքին պահեստ ներմուծում (`R28`), ✓ խափանման մեկուսացում (`R29`), ? իրական հաշիվներ (`R30`) | **80%** (`4/5`) | Անփոփոխ (80%) |
| 7. Desktop/mobile/PWA (`R31–R35`) | ✓ desktop (`R31`), ✓ mobile viewport (`R32`), ✓ Android/iOS build (`R33`), ✓ ամբողջական PDF.js viewer (`R34`), ? իրական PWA/սարք (`R35`) | **80%** (`4/5`) | +20% (նախկինում 60%) |
| 8. Backup/recovery/update (`R36–R40`) | ✓ կոդավորված DB recovery (`R36`), ✓ checksum/tamper (`R37`), ✗ ինքնաբավ արտահանում (`R38`), ✗ verified retention (`R39`), ✗ boot rollback (`R40`) | **40%** (`2/5`) | Անփոփոխ (40%) |
| 9. Performance/hosting (`R41–R45`) | ✓ կայուն SQL քանակ (`R41`), ✓ Passenger CI (`R42`), ~ health/ընդունում (`R43`), ✗ runtime downgrade/Argon2 (`R44`), ? իրական ծանրաբեռնվածություն (`R45`) | **40%** (`2/5`, 1 մասնակի) | Անփոփոխ 40% (`R43` ✗→~) |
| 10. Որակ/լեզուներ/փաստաթղթեր (`R46–R50`) | ✓ web բառարան (`R46`), ✗ տարբերակ/փաստաթղթեր (`R47`), ~ native AM/EN (`R48`), ✗ ծանուցումների լեզու (`R49`), ~ regression ծածկույթ (`R50`) | **20%** (`1/5`, 2 մասնակի) | -20% (նախկինում 40%՝ `1.7.8` հնացած docs-ի պատճառով) |

---

## 2. Թեստերի փաստացի արդյունքները և միջավայրային սահմանափակումները

### Ա. Տեղական միջավայր (Windows 11, Node `v24.19.0`, առանց տեղական MySQL/MariaDB-ի)

| Ստուգում | Անցած | Ձախողված | Բաց թողնված | Մեկնաբանություն |
|---|---:|---:|---:|---|
| 25 չկախվող `tests/*.test.mjs` ֆայլ (`--test-reporter=tap`) | **31** | **31** | **3** | Բոլոր 31 ձախողումը կապված է միայն տեղական MySQL-ի բացակայության հետ (`MYSQL_UNAVAILABLE`՝ պորտ `3307`), 3 skip՝ Windows-ի վրա Linux/cPanel shell թեստեր |
| Մնացած 2 թեստային ֆայլ (`security-v132.test.mjs`՝ 9 թեստ, `welcome-email-and-profiles.test.mjs`՝ 3 թեստ) | — | — | — | Կախվեցին 15 վրկ timeout-ում MySQL fixture-ի բացակայության պատճառով (`HUNG_15S`) |
| `node tests/browser-file-preview.mjs` (տեղական headless Chrome) | **1** | **0** | **0** | Անցավ՝ ստուգելով PDF.js `<canvas>`, zoom/page/expanded, local PNG, HTML escape, Delete մենյու և դերային սահմանափակումներ |
| Ընտրված non-MySQL unit թեստեր (`external-security`, `health`, `i18n-ui`, `qr`) + `npm run build` + `npm run release` | **11** | **0** | **0** | Բոլոր 11 թեստերն ու web build-ը անցան |

### Բ. GitHub Actions CI (`5ce9e5f`, [run 49228430748](https://github.com/RoyalArm001/smarttech-pm/actions/runs/49228430748))

| Job | Արդյունք | Փաստացի քանակներ |
|---|---|---|
| `server (22)`, `server (22.13.0)`, `server (22.23.5)`, `server (24)` | **4/4 success** | Յուրաքանչյուրում՝ **77 pass, 0 fail, 0 skipped** (ընդամենը **308 pass**) |
| `browser` (Playwright/Chrome) | **success** | 6 browser սցենար (`navigation`, `regressions`, `mobile-ui`, `settings`, `integrations`, `discussions`)։ *Ուշադրություն.* `browser-file-preview.mjs`-ը CI workflow-ում ներառված չէ |
| `hosting` (Apache 2 + `mod_passenger` + MariaDB/MySQL) | **success** | 8 HTTP/vhost ստուգում (`/api/v1/health` 200, `/` 200, ACME 200, `.env` 403, վատ `Host` 421, կորած `.env` 500 և այլն) |
| `mysql-staging` | **success** | `1/1` Setup+Migrate+Recovery թեստ, **44** աղյուսակի SHA-256 readback ստուգում |
| `mobile` (Expo bundle export) | **success** | Android (563 մոդուլ) և iOS (571 մոդուլ) bundle-ներ |
| `publish` | **skipped** | Գործարկվում է միայն `v*` tag push-ի ժամանակ |

### Գ. Կենդանի կայքի (`https://bebest.am`) ոչ-ավերիչ ստուգում (2026-12-14)

- TLS հավաստագիր՝ վավեր (`CN=bebest.am`, Let's Encrypt, մինչև Feb 22 2027), `HSTS`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `CSP` առանց `blob:`/`unsafe-inline`։
- `/manifest.webmanifest` (`200`, 1013 B), `/sw.js` (`200`, 10769 B), `/app.js` (`200`, 457481 B)։ `/.env` (`404`), `/config.json` (`404`), `/smarttech.db` (`403 Forbidden`), `/app.js.map` (`socket hang up`)։
- **Կարևոր շեղում.** կայքում դեռ աշխատում է **`v1.7.9`**-ը (`/api/v1/client-version`, `/api/v1/internal/health`, `/file-preview.js`, `/pdfjs.js` վերադարձնում են `404`), ուստի արտադրական կայքում **դեռ բաց են հին M09 տեղեկատվական արտահոսքերը** (`/api/v1/health` վերադարձնում է `dbVersion`, `build`, `instance`, `version`, իսկ `/api/v1/setup/status`-ը՝ DB metadata, `schemaVersion`, `initializedAt`, `serverVersion`)։

---

## 3. Աուդիտի արդյունքները՝ ուղղված, մասնակի ուղղված, չլուծված և նոր հայտնաբերված խնդիրներ

### Ա. Իրապես ուղղված և հաստատված (`v1.8.1`)

1. **Տեղական նկարների preview և CSP համատեղելիություն (`M01`):** [public/file-preview.js](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/file-preview.js#L88-L94), [src/http.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/http.mjs#L104-L112) — `blob:` URL-ներից հրաժարվելով `FileReader.readAsDataURL` միջոցով, պահպանելով խիստ CSP-ն։ Ստուգված է Chrome-ում (`tests/browser-file-preview.mjs`)։
2. **Ինքնուրույն PDF.js viewer և կառավարում (`M02` / `R34`):** [public/file-preview.js](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/file-preview.js#L1-L103), [public/pdfjs.js](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/pdfjs.js), [public/pdfjs-worker.js](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/pdfjs-worker.js) — իսկական vendored Mozilla PDF.js `v6.5.438` (stub չէ)՝ `<canvas>` rendering-ով, էջերի նավիգացիայով, zoom (`0.25x–4x`), ընդլայնված/fullscreen դիտմամբ, escaping-ով տեքստի համար։
3. **Աշխատակցի ջնջման մենյուի UI/scrolling (`M10` UI մաս):** [public/app.js](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/app.js#L4300-L4350), [public/app.css](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/app.css) — Delete գործողությունը տեղափոխված է վերև, ավելացված է ներքին scroll փոքր էկրանների համար։
4. **30/60 վայրկյան արհեստական սպասման վերացում.** [lib/maintenance.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/maintenance.mjs#L10-L24), [public/maintenance.js](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/maintenance.js#L211-L217) — թարմացման ավարտից հետո մեկրոպեանոց hold-ը և հետհաշվարկը հեռացված են, ցուցադրվում է իրական phase/progress։
5. **Թարմացման ստուգման խստացում `verifyInstalled`-ում.** [lib/deployment.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/deployment.mjs#L512-L545), [lib/recovery.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/recovery.mjs#L7-L39) — փաթեթի SHA-256 ստուգում մեկուսացված `tmp/update-*`-ում և post-build բոլոր աղբյուր/build ֆայլերի ճշգրիտ համեմատում։
6. **Հանրային health/setup արտահոսքերի, setup-token-ի և ստատիկ ֆայլերի պաշտպանություն կոդում (`M09`):** [src/routes.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L349-L366,L511-L515), [lib/health-protocol.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/health-protocol.mjs#L1-L53), [src/setup.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/setup.mjs), [src/http.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/http.mjs#L227-L275), [deploy/cpanel-security.htaccess](file:///E:/AppS/smarttech-pm/smarttech-pm-server/deploy/cpanel-security.htaccess) — `/api/health`-ը տալիս է միայն `{ ok, status }`, `/api/internal/health`-ը HMAC-SHA256 ստորագրված է, `/api/setup/status`-ը թաքցնում է DB դաշտերը, `.setup-token`-ը մեկանգամյա է և 1-ժամյա, `.setup-locked`-ը խափանում է fail-closed (և ուղղված է `doctor.mjs`-ում՝ `ac45da6`)։ *(Live `bebest.am`-ում դեռ ակտիվ չէ մինչև release-ը։)*
7. **Project Priority Filter համակցում և Duplicate Task API.** Հաստատվել է CI browser և integration թեստերով ([tests/browser-integrations.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/tests/browser-integrations.mjs#L403-L411), [tests/integrations-and-chat.test.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/tests/integrations-and-chat.test.mjs#L934-L947))։

---

### Բ. Մասնակի ուղղված խնդիրներ

1. **Critical (`C02`) — MySQL տրանզակցիաներ և կապի վերականգնում** ([src/mysql-worker.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/mysql-worker.mjs#L27-L78), [src/mysql-db.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/mysql-db.mjs#L360-L387))
   - *Ինչ է ուղղված.* `tx_begin`-ը այլևս չի միացնում `inTransaction = true` մինչև `START TRANSACTION`-ի հաջողությունը (`5ce9e5f`), և սովորական հարցումները չեն վերամիանում `inTransaction === true` վիճակում։
   - *Մնացած թերությունը.* `tx_end` ճյուղում (`src/mysql-worker.mjs:56`՝ `client && client.isAlive() ? client : await ensureConnected()`) եթե կապը ընկել է տրանզակցիայի ընթացքում (և խափանումը կլանվել է կամ տեղի է ունեցել մինչ `COMMIT`), `COMMIT`-ը բացում է **նոր `autocommit=1` կապ** և վերադարձնում `OK`, կորցնելով հետգլորված գրառումները։ `COMMIT`-ի ժամանակ կապի կորուստը նույնպես չի տարբերակում անորոշ (uncertain) commit արդյունքը (`MYSQL_UNAVAILABLE`)։ Fault-injection թեստեր չկան։

2. **High (`H07`) — Deployment health-ի տարբերակում Setup Mode-ից** ([lib/deployment.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/deployment.mjs#L265-L289), [lib/health-protocol.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/health-protocol.mjs#L49-L53))
   - *Ինչ է ուղղված.* `isHealthyRelease`-ը մերժում է `setupMode: true` և `dbConnected: false`, տարբերակելով `--provisioning` տեղադրումը արտադրական պատրաստվածությունից։
   - *Մնացած/նոր կոտրված մաս.* Տես նոր հայտնաբերված թերություն #1 (`doctor.mjs` health ստուգում) և `autoupdate.mjs` watchdog `setupMode` բացը։

3. **High (`H08`) — Սխալ optional SMTP-ի հանդուրժողականություն** ([src/config.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/config.mjs#L33-L122,L680))
   - *Ինչ է ուղղված.* Բացակայող `SMTP_PASSWORD`-ը հանդուրժվում է (`configured: false`)։
   - *Մնացած թերությունը.* Նորմալ boot-ում (`allowSetupMode: false`, [server.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/server.mjs#L10-L11)) `SMTP_FROM`/`SMTP_PORT`/`SMTP_SECURE` սխալները դեռ տապալում են startup-ը։ Անգամ `lenient: true` դեպքում `fs.readFileSync(env.SMTP_CA_FILE)` ([src/config.mjs:104](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/config.mjs#L104)) չունի `try/catch` և կոտրում է boot-ը `ENOENT`-ով։

---

### Գ. Չլուծված նախկին խնդիրներ (`Critical` / `High` / `Medium` / `Low`)

| ID | Մակարդակ | Վիճակ | Ֆայլեր և տեխնիկական ապացույց |
|---|---|---|---|
| **C01** | **Critical** | **Չլուծված** | `PUT /api/users/:id` ([src/routes.mjs:4946-4948](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L4946-L4948)) չեղարկում է միայն `password_resets`-ը, բայց ոչ `account_activations`-ը։ `account_activations` և `password_resets` աղյուսակները/ֆունկցիաները ([src/auth.mjs:1049-1206](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/auth.mjs#L1049-L1206)) չեն պահում ուղարկված email-ը՝ թույլ տալով հին հղումով ակտիվացնել արդեն փոխված email-ով հաշիվը։ |
| **H01** | **High** | **Չլուծված** | `hasEncryptedRecords` ([src/setup.mjs:144](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/setup.mjs#L144)) անտեսում է `documents`, `files`, `system_settings` և `push_subscriptions`-ը։ `assertDataKeyMatchesExistingMysqlRecords` ([src/setup.mjs:538-585](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/setup.mjs#L538-L585)) ստուգում է միայն 1 տող `employee_profiles` կամ `users.mfa_secret_enc`։ `env-check.mjs:36-48`-ը նույնպես բաց է թողնում integration-ները, ֆայլերն ու `salary_enc`/`national_id_enc`/`hr_notes_enc`-ը։ |
| **H02** | **High** | **Չլուծված** | `formatEmployeeProfile` ([src/routes.mjs:222](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L222)) վերադարձնում է `'[DECRYPT_ERROR]'`, իսկ [public/app.js:7142-7159,7486-7554](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/app.js#L7142-L7159) և `PUT /api/employees/:id` / `me` ([src/routes.mjs:5145-5307](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L5262-L5307)) չեն արգելափակում sentinel-ի վերագրանցումը։ Մասնակի թարմացման ժամանակ չփոփոխված դաշտի `decryptField`-ը կարող է նաև առաջացնել չմշակված HTTP 500։ |
| **H03** | **High** | **Չլուծված** | `POST /api/admin/backup` ([src/routes.mjs:5890-5913](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L5890-L5913)) ուղարկում է միայն `.db.gz.enc` առանց `aad` header/trailer-ի, մինչդեռ `decryptBackupToBuffer` ([src/backup.mjs:184-193](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/backup.mjs#L184-L193)) պահանջում է `.meta.json`-ի `aad`-ը։ Առանց sidecar-ի վերականգնումը ձախողվում է։ |
| **H04** | **High** | **Չլուծված** | `createEncryptedBackup` ([src/backup.mjs:42-176](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/backup.mjs#L42-L176)) արտահանում է միայն DB աղյուսակները՝ առանց `uploads/blobs/*.stfs` և `uploads/*.bin.enc` ֆայլերի։ |
| **H05** | **High** | **Չլուծված** | `listBackupFiles` ([src/backup.mjs:311](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/backup.mjs#L311)) տալիս է `verified: null` երբ `.meta.json`-ը բացակայում է, իսկ [src/backup.mjs:323,438-440](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/backup.mjs#L323), [src/storage.mjs:451-453](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/storage.mjs#L451-L453), [src/routes.mjs:451,460,5542](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L5542) ստուգում են `verified !== false`՝ ընդունելով չստուգված backup-ը որպես վավեր։ |
| **H06** | **High** | **Չլուծված** | [app.js](file:///E:/AppS/smarttech-pm/smarttech-pm-server/app.js#L48-L105,L158,L201-L221)-ում `findNewestValidRelease`-ը ստուգում է միայն 5 ֆայլ, receipt-ը պարտադիր չէ և առանց SHA-256-ի է, `active.previous`-ը ստուգում է միայն `server.mjs`-ի առկայությունը, և `healthyAt`-ը գրվում է **մինչև** `import(entry)` մեկնարկը։ |
| **H09** | **High** | **Չլուծված** | `PUT /api/tasks/:id` ([src/routes.mjs:3286-3396](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L3286-L3396)) ստուգում է միայն `canEditTask`, շրջանցելով `canReopenArchivedTask`-ը ([src/routes.mjs:1984-2000](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L1984-L2000)), և վերաբացելիս չի զրոյացնում `approval_stage = 'approved'`-ը։ |
| **H10** | **High** | **Չլուծված** | [src/crypto.mjs:64-65](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/crypto.mjs#L64-L65)-ում `$argon2id$` hash-երը Node 22-ում անվերապահ վերադարձնում են `valid: false`։ Startup-ը/pre-update-ը չեն կանխում Node 24 → 22 downgrade-ը, իսկ shell սկրիպտները նախընտրում են Node 22 ուղին Node 24-ից առաջ։ |
| **M03** | **Medium** | **Չլուծված** | `dispatchActivationInvitation` ([src/routes.mjs:4385-4405](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L4385)) չեղարկում է հին token-ը մինչ SMTP փորձը։ `resend-invite` ([src/routes.mjs:4561](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L4561)) օգտագործում է `canActorManageSecurity`, որը արգելում է Super Admin-ին վերաուղարկել հրավեր `pending_activation` Super Admin-ի համար։ |
| **M04** | **Medium** | **Չլուծված** | `audit_logs` hash շղթան ([src/mysql-db.mjs:417-450](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/mysql-db.mjs#L417-L450)) չի ներառում `user_agent`-ը, չկա շղթայի ստուգիչ, ոչ-DB սխալները գրանցվում են միայն `console.error`-ով։ |
| **M05** | **Medium** | **Չլուծված** | [src/mysql-schema.mjs:1041,1082](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/mysql-schema.mjs#L1041)-ում գրանցվում է հաստատուն `'mysql-unified-v012'` checksum, իսկ [src/app.mjs:142-152](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/app.mjs#L142-L152) startup upgrade-ը չի պահանջում verified pre-upgrade backup։ |
| **M06** | **Medium** | **Չլուծված** | `canUserAccessFile` ([src/storage.mjs:847-858](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/storage.mjs#L847-L858)) քննարկման կցորդի համար օգտագործում է `LIMIT 1`, մերժելով 2-րդ նախագծի անդամներին։ |
| **M07** | **Medium** | **Չլուծված** | [public/app.js:6097,6469,6504,6518](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/app.js#L6097)-ում հետաձգված ծանուցման սխալները անտեսվում են `.catch(() => {})`-ով (նաև Drive մեկնաբանությունը ուղարկում է ծանուցում մինչ կցորդի ամրագրումը՝ `:6569-6580`)։ |
| **M08** | **Medium** | **Չլուծված** | [src/routes.mjs:1865-1895](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L1865-L1895) և [src/discussion-routes.mjs:125-140](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/discussion-routes.mjs#L125-L140) explicit ID-ների առկայության դեպքում էլ սկանավորում են բոլոր անունները և ավելացնում նույնանուն օգտատերերին։ |
| **M10 (թեստեր)** | **Medium** | **Մասամբ** | Backend `softDeleteEmployee` ([src/user-deletion.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/user-deletion.mjs)) կոդում կա, բայց **զրո backend API/DB regression թեստ** կա ջնջման, revocation-ի, reassignment-ի և rollback-ի վրա։ |
| **M11** | **Medium** | **Չլուծված** | [mobile/App.js](file:///E:/AppS/smarttech-pm/smarttech-pm-server/mobile/App.js) հիմնականում ռուսերեն է (միայն 1 կոճակ է թարգմանվում), բացակայում է `expo-notifications` token գրանցումը; server push/in-app և reset նամակները ռուսերեն են։ |
| **L01** | **Low** | **Չլուծված** | `GET /api/admin/security/overview` ([src/routes.mjs:5679-5710](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L5679)) հաշվում է միայն վերջին 400 audit տողերը, իսկ `audit-logs` filtering-ը սահմանափակված է 2000 տողով։ |
| **L02** | **Low** | **Վատթարացած** | `package.json` ու `version.json` `1.8.1` են, բայց [README.md:14-15,58-59](file:///E:/AppS/smarttech-pm/smarttech-pm-server/README.md#L14) և [docs/AI-PROMPTS.md:30-33,48](file:///E:/AppS/smarttech-pm/smarttech-pm-server/docs/AI-PROMPTS.md#L30) դեռ գրում են `v1.7.8` և «Delete User pending»։ [CHANGELOG.md:20](file:///E:/AppS/smarttech-pm/smarttech-pm-server/CHANGELOG.md#L20) դեռ պնդում է v1.7.9 fullscreen։ |

---

### Դ. Նոր հայտնաբերված խնդիրներ (`1.8.1` փոփոխությունների արդյունքում)

1. **High — `scripts/doctor.mjs` health ստուգումը կոտրված է `v1.8.1`-ի նկատմամբ.** [scripts/doctor.mjs:120-125](file:///E:/AppS/smarttech-pm/smarttech-pm-server/scripts/doctor.mjs#L120-L125) դեռ դիմում է հանրային `/api/v1/health`-ին (ոչ ստորագրված `/api/v1/internal/health`-ին), ստուգում է `healthBody.instance === active` և `healthBody.setupMode` (որոնք `v1.8.1`-ում հանվել են հանրային պատասխանից) և կոշտ պահում է `origin = 'https://bebest.am'` (`line 14`)։ Արդյունքում առողջ `v1.8.1` սերվերի վրա `doctor.mjs`-ը **միշտ ձախողվում է** (`tests/recovery.test.mjs:266` mock-ի պատճառով չէր բռնվել)։
2. **High — Լրիվ 503 անհասանելիություն թարմացման նախապատրաստման ընթացքում.** [lib/maintenance.mjs:11-14](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/maintenance.mjs#L11), [src/http.mjs:396-403](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/http.mjs#L396-L403), [lib/deployment.mjs:450-545](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/deployment.mjs#L450), [lib/autoupdate.mjs:111-117](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/autoupdate.mjs#L111) — `drainRequests`-ը և `UPDATE_IN_PROGRESS` (`503`) ռեժիմը միանում են մինչ ներբեռնումը, բակապը, `npm ci`-ը և build-ը, ինչի հետևանքով ամբողջ կայքը անհասանելի է դառնում ամբողջ նախապատրաստական փուլում (և անգամ `sync`-ի ժամանակ, երբ թարմացում չկա)։
3. **Medium — `runHealthWatchdogWithSelfHeal`-ը չի հաշվի առնում Setup Mode-ը.** [lib/autoupdate.mjs:264-308](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/autoupdate.mjs#L264-L308)-ում watchdog-ը ստուգում է `DATABASE_UNAVAILABLE`, բայց ոչ `setupMode === true` (`status: 'setup_required'`), ուստի կարող է սկսել rollback `/setup`-ի սպասող տեղադրման վրա։
4. **Medium — `POST /api/tasks/:id/duplicate` կրկնակի route գրանցում.** [src/routes.mjs:2681-2774](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L2681) և [2776-2976](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L2776) — նույն method/path-ը գրանցված է երկու անգամ; երկրորդ տարբերակը մեռած կոդ է (`routes.find`-ը վերցնում է առաջինը)։
5. **Medium — `public/maintenance.js` և preview թեստավորման բացեր.** [public/maintenance.js:217](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/maintenance.js#L217) օգտագործում է `freshPage(..., { force: true })` (շրջանցելով 120-վրկ reload guard-ը, իսկ `status.state === 'failed'`-ի ժամանակ թաքցնում է սխալը refresh-ով); `tests/browser-file-preview.mjs`-ը չկա CI-ում; `Мои файлы` էջում preview կոճակ չկա; դատարկ `File.type`-ով տեղական նկարի համար չկա ընդլայնման fallback։
6. **Low — `sqlite-backup.mjs` schema metadata և փոքր edge case-եր.** `TABLE_SPECS`-ում `task_members` PK-ն նշված է 2 սյունակով ([src/sqlite-backup.mjs:334](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/sqlite-backup.mjs#L334)) ի տարբերություն MySQL 3-սյունակ PK-ի (`src/mysql-schema.mjs:421`); `scanSql` ([src/mysql-db.mjs:93](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/mysql-db.mjs#L93)) չի անտեսում MySQL `#` մեկնաբանությունները։

---

## 4. Առաջնահերթ մնացած ուղղումները (ճանապարհային քարտեզ)

1. **Critical (`C01`, `C02`):** Կապել `account_activations` և `password_resets` token-ները թիրախային email-ին և չեղարկել activation-ը email փոխելիս; արգելել `tx_end` վերամիացումը նոր autocommit սեսիային և տարբերակել անորոշ `COMMIT` արդյունքները՝ ավելացնելով MySQL fault-injection թեստեր։
2. **High Recovery & Security (`H01–H06`, `H08–H10`, `doctor.mjs`):**
   - Դարձնել backup արտահանումը ինքնաբավ (`H03`), ներառել ֆայլային պահեստի պահուստավորումը (`H04`), խստացնել `verified === true` պահանջը (`H05`)։
   - Ուղղել `app.js` rollback ստուգումն ու `healthyAt`-ի գրման պահը (`H06`), ուղղել `scripts/doctor.mjs` ստորագրված `/api/v1/internal/health` հարցումը և `autoupdate.mjs` `setupMode` պաշտպանությունը։
   - Վերացնել `H02` `[DECRYPT_ERROR]` վերագրանցումը, `H09` `PUT /api/tasks/:id` reopen շրջանցումը, `H01` բանալու ամբողջական ստուգումը, `H08` `SMTP_CA_FILE`/optional SMTP crash-ը և `H10` Node 22/24 Argon2 համատեղելիությունը։
3. **Update Availability, Regression & Medium (`M03–M08`, `M10–M11`, `L01–L02`):**
   - Տեղափոխել `drainRequests`/maintenance արգելափակումը միայն վերջնական DB migration և pointer switch փուլի վրա՝ վերացնելով նախապատրաստման downtime-ը։
   - Ավելացնել backend API/DB թեստեր `softDeleteEmployee`-ի համար (`M10`), ուղղել `M03`, `M04`, `M05`, `M06`, `M07`, `M08`, մաքրել կրկնակի `duplicate` route-ը, ավելացնել `tests/browser-file-preview.mjs`-ը CI-ում։
   - Ավարտել `mobile/App.js` և սերվերային ծանուցումների թարգմանությունն ու Expo Push-ը (`M11`), թարմացնել `README.md` / `docs/AI-PROMPTS.md` (`1.8.1`), ապա անցկացնել թեստավորում իրական PWA/սարքերի, արտաքին OAuth/Nextcloud/SMTP հաշիվների և ծանրաբեռնվածության վրա։
