# SmartTech PM — `v1.8.3` Անվտանգ Թողարկման և Թարմացման Ստուգման Հաշվետվություն

- **Ամսաթիվ՝** 2026-12-14
- **Թողարկված տարբերակ / Թեգ՝** [`v1.8.3`](https://github.com/RoyalArm001/smarttech-pm/releases/tag/v1.8.3)
- **Թեգի commit SHA՝** `beb0f4be4a91499c0ad9f26c1d29f2198d6d00b1` (`refs/tags/v1.8.3` -> `08749e65eff5359d3abcccf278ee63b8c8fb21ae`)
- **Նախորդ հրապարակված ռելիզ (`v1.8.2`)՝** Անձեռնմխելի (`refs/tags/v1.8.2` -> `2628f0c260ab509c2eaa5e4552fb95c43219be90`, [`v1.8.2`](https://github.com/RoyalArm001/smarttech-pm/releases/tag/v1.8.2))
- **Գործող սխեմա (MySQL / MariaDB)՝** `016` (համատեղելի է `11..16`, անվտանգ rollback downgrade `10..15`)

---

## 1. Նախնական `v1.7.9 -> v1.8.2` խափանման արմատական պատճառը

Արտադրական `v1.7.9` տարբերակից `v1.8.2`-ի ավտոմատ տեղադրումը երկու անգամ խափանվել էր `Build or migration subprocess failed (exit 1)` սխալով՝ հետևյալ հաստատված պատճառների համադրությամբ․

1. **Պատմական միգրացիոն մատյանի checksum-ների մերժում (`src/mysql-schema.mjs`)**
   - `verifyAndRecordMysqlLedgerChecksums` ֆունկցիան (ավելացված `v1.8.2`-ում `M05`-ի շրջանակում) համեմատում էր `schema_migrations` և `work_schema_migrations` աղյուսակների checksum-ները միայն `'mysql-unified-v012'` արժեքի կամ ընթացիկ ֆայլի LF SHA-256-ի հետ։
   - Այն մերժում էր `v1.7.8` (`634df4c`) տարբերակով գրանցված `016_internal_attachment_storage.sql`-ի պատմական SHA-256 արժեքը (`1ced16b51a02a02afc12d052ae59bcfb22278c620021f0b8c2258ea36832c8e7`, նախքան `cbccf80` ուղղումը), CRLF տարբերակները և հին երկբազա (`v1.4.0–v1.5.6`) `work_schema_migrations` (`*_workspace_baseline.sql`) գրառումները՝ նետելով `MIGRATION_CHECKSUM_MISMATCH` (`scripts/migrate.mjs`, `exit 1`)։
2. **Միգրացիայի և backup-ի խիստ SMTP / Setup-lock մշակում (`scripts/migrate.mjs`, `src/config.mjs`, `lib/deployment.mjs`)**
   - `scripts/migrate.mjs`-ը և `backup()`-ը կանչում էին `loadConfig(env)` առանց `{ lenientSmtp: true }`, ուստի կամայական ոչ ճիշտ կամ հնացած optional `SMTP_*` արժեքը (օրինակ՝ բացակա `SMTP_CA_FILE`) կասեցնում էր միգրացիան կամ pre-update backup-ը։
   - `inspectEnvReadiness` ֆունկցիան `ADMIN_PASSWORD` placeholder-ի ստուգման ժամանակ հաշվի էր առնում միայն `SETUP_LOCKED === '1'`-ը՝ անտեսելով `SETUP_COMPLETED` և `.setup-locked` նշիչները։
3. **Ենթապրոցեսի սխալների կորուստ և կրկնակի փորձարկում (`lib/deployment.mjs`, `lib/autoupdate.mjs`)**
   - `execFileSync` ձախողումները դուրս էին բերվում որպես անանուն `'Build or migration subprocess failed (exit 1)'`՝ առանց stdout/stderr պահպանման, `npm ci`-ի cache-ը մեկուսացված չէր հավելվածի ժամանակավոր պանակում, և չկար ձախողված `(version, digest)` փաթեթի կարանտին։

---

## 2. Իրականացված ուղղումները (`v1.8.3`)

- **Միգրացիոն մատյանի համատեղելիություն ([src/mysql-schema.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/mysql-schema.mjs))՝** `verifyAndRecordMysqlLedgerChecksums` ֆունկցիան ընդունում է LF/CRLF տարբերակները, հայտնի հրապարակված պատմական հեշերը (ներառյալ `v1.7.8` `016`), և `*_workspace_baseline.sql` տողերը՝ ավտոմատ թարմացնելով դրանք կանոնական SHA-256-ի, մինչդեռ կամայական կամ կեղծված checksum-ների դեպքում շարունակում է նետել `MIGRATION_CHECKSUM_MISMATCH`։
- **Կարգավորում, միգրացիա և pre-update backup ([scripts/migrate.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/scripts/migrate.mjs), [src/config.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/src/config.mjs), [lib/deployment.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/lib/deployment.mjs))՝** `{ lenientSmtp: true }` պարամետր և՛ միգրացիայի, և՛ `backup()`-ի համար, `SETUP_COMPLETED` / `.setup-locked` ճանաչում, ինչպես նաև մեկուսացված `tmp/npm-cache` (`npm_config_cache`, `npm_config_logs_dir`, `npm_config_update_notifier=false`)։
- **Դիագնոստիկա, գաղտնիքների մաքրում և կարանտին ([lib/deployment.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/lib/deployment.mjs), [lib/autoupdate.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/lib/autoupdate.mjs), [lib/operations.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/lib/operations.mjs))՝** `runDeploymentSubprocess` և `redactDeploymentSecrets`-ը գրանցում են ենթապրոցեսի իրական անունը, ելքի կոդը և մաքրված stdout/stderr պոչերը `operations.db`-ում (`events`, `lastFailure`, `failedRelease`), իսկ `runAutoUpdateCron`-ն ու `runCpanelGitSync`-ը բաց են թողնում կարանտինում գտնվող ձախողված `(version, digest)` ռելիզի կրկնակի ավտոմատ տեղադրումը։
- **Արհեստական 30/60-վայրկյան սպասման բացակայություն ([public/maintenance.js](file:///e:/AppS/smarttech-pm/smarttech-pm-server/public/maintenance.js), [lib/maintenance.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/lib/maintenance.mjs))՝** սպասարկման ռեժիմը միանում է միայն բուն cutover-ից հետո (`progress >= 70`), `maintenance.js`-ը հարցում է կատարում ամեն 2 վայրկյանը մեկ և առողջացումից անմիջապես հետո թարմացնում է էջը՝ առանց 30/60 վայրկյան արհեստական հետհաշվարկի։
- **Անվտանգության տեղական ամրապնդում** (Setup/Recovery DOM մաքրում կարգավորված տեղակայումներում, ներքին ուղիների հեռացում հրապարակային ակտիվներից, `sw.js` քեշի ստուգում, `robots.txt` և `.well-known/security.txt`)։

---

## 3. MariaDB 10.11 + Apache / Phusion Passenger ամբողջական թարմացման ստուգում

Նախքան և ընթացքում `v1.8.3` հրապարակման՝ GitHub Actions CI-ի `hosting` աշխատանքում (Ubuntu 24.04 + Apache2 + `libapache2-mod-passenger` + պաշտոնական **`mariadb:10.11`** կոնտեյներ՝ `10.11.20-MariaDB-ubu2204`, ինչպես նաև `mysql:8.4`) իրականացվել է ամբողջական էնդ-թու-էնդ փորձարկում ([tests/passenger.sh](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/passenger.sh), [tests/mariadb-upgrade-ci.mjs](file:///e:/AppS/smarttech-pm/smarttech-pm-server/tests/mariadb-upgrade-ci.mjs))՝

1. **Իրական `v1.7.9`-ի տեղադրում և մեկնարկ՝** `git archive v1.7.9`-ից ստացված և `v1.7.9` `pack()`-ով փաթեթավորված ռելիզը կատարել է միգրացիա MariaDB 10.11-ում, ստեղծել է օգտատեր/նախագիծ/առաջադրանք, գրանցել `v1.7.8` `016` պատմական digest և `006_workspace_baseline.sql`, մեկնարկել է Apache/Passenger-ի տակ (`PASS: v1.7.9 running cleanly under Apache + Phusion Passenger + MariaDB 10.11`)։
2. **Ուղիղ `v1.7.9 -> v1.8.3` թարմացում (նաև անվավեր optional `SMTP_CA_FILE`-ի պայմաններում)՝** `runWorker(..., 'install')`-ը կատարել է ստուգված encrypted `pre_update` backup (`status === 'verified'`), միգրացրել է MariaDB 10.11 սխեման (`schema: 016`) և նորմալացրել մատյանի հեշերը, ակտիվացրել է `v1.8.3`-ը Passenger-ի տակ (`dbVersion` հաստատված `10.11.*MariaDB`), պահպանելով բոլոր բիզնես գրառումները։
3. **Խափանված փաթեթի կարանտին և գաղտնիքների մաքրում՝** `scripts/build.mjs` (`exit 1` + `Bearer` token արտահոսք)-ը մերժվել է հստակ ենթապրոցեսի անունով, գաղտնիքները փոխարինվել են `[REDACTED]`-ով, ակտիվ `v1.8.3` կայքը մնացել է անխափան, և `runAutoUpdateCron`-ը բաց է թողել կրկնակի փորձը (`skippedReason: 'failed_release_quarantined'`, `downloadCalls === 0`)։
4. **Ավտոմատ rollback cutover-ից հետո՝** post-activation առողջության ստուգման ձախողման (`9.9.8`) դեպքում `runWorker`-ը ինքնաբերաբար վերադարձրել է `active.json`-ը `v1.8.3`-ի, վերականգնել է Apache/Passenger առողջ պատասխանը (`HTTP 200`)՝ առանց տվյալների կորստի։

---

## 4. Ինչու էր `Publish`-ը բաց թողնվել `main` push-ում և ինչ է արձանագրվել `v1.8.3` թողարկումում

- `.github/workflows/ci.yml` ֆայլի `publish` փուլը պարունակում է `if: startsWith(github.ref, 'refs/tags/v')` և `needs: [server, mobile, hosting, mysql-staging, browser]`: Այդ պատճառով `main` ճյուղի սովորական push-երի վրա (`a2dd636` և `beb0f4b` [Run 49294497200](https://github.com/RoyalArm001/smarttech-pm/actions/runs/49294497200)) 8/8 ստուգիչ փուլերը հաջող են անցնում, իսկ `publish`-ը նախատեսված կերպով բաց է թողնվում (`skipped`)։
- `beb0f4be4a91499c0ad9f26c1d29f2198d6d00b1`-ի վրա `v1.8.3` թեգի ստեղծումից և push-ից հետո գործարկվել է **[Run 49295177600](https://github.com/RoyalArm001/smarttech-pm/actions/runs/49295177600)** (`tag: v1.8.3`), որտեղ **9/9 փուլերը հաջող են ավարտվել (`SUCCESS`)**․
  - `server (22)` — **success** (`103/103 PASS`, `0 fail`, `0 skipped`)
  - `server (22.13.0)` — **success**
  - `server (22.23.5)` — **success**
  - `server (24)` — **success**
  - `hosting` — **success** (MySQL 8.4 + **MariaDB 10.11.20** + Apache2 + Phusion Passenger `v1.7.9 -> v1.8.3` + quarantine + rollback)
  - `mysql-staging` — **success**
  - `browser` — **success** (Playwright նավիգացիա, regression, mobile UI, preview, PWA և այլն)
  - `mobile` — **success**
  - `publish` — **success**

### Ռելիզի ֆայլերի անկախ SHA-256 և ամբողջականության ստուգում

Ներբեռնվել և անկախ կերպով տեղական միջավայրում ստուգվել են [v1.8.3 ռելիզի](https://github.com/RoyalArm001/smarttech-pm/releases/tag/v1.8.3) հրապարակված ակտիվները․
- `smarttech-pm.json` (`6,018,711` բայթ)՝ հաշվարկված SHA-256 = `6c96a609cab48826c12746468379d560b8e1574710f7b5fd2e96f38081ebb718`
- `SHA256SUMS.txt` (`84` բայթ, GitHub digest `e5492a0f0978a8576a3acc7510608e1eb83d07dee39c99c1b241b5a4f758041a`)՝ պարունակությունը ճշգրտորեն համընկնում է՝ `6c96a609cab48826c12746468379d560b8e1574710f7b5fd2e96f38081ebb718  smarttech-pm.json`
- `lib/release.mjs` (`inspect`) ստուգում՝ `INSPECT_OK 1.8.3` (`schema: target 16, min 11, max 16`, `113` փաթեթավորված ֆայլ)։

---

## 5. Մնացած ռիսկեր և սահմանափակումներ

- Սույն ստուգումն իրականացվել է մեկուսացված GitHub Actions (MariaDB 10.11, MySQL 8.4, Apache + Phusion Passenger) և տեղական թեստային միջավայրում․ արտադրական կայքը (`bebest.am`) և դրա `.env`-ն, բանալիները ու կենդանի բազան չեն փոփոխվել։
- Արտադրական cPanel սերվերում իրական թարմացումը պետք է կատարվի սովորական վահանակի/ավտոմատ թարմացման մեխանիզմով `v1.8.3`-ի վրա (եթե կրկնակի `v1.8.2` ձախողումը դեռ հիշողության մեջ է, `v1.8.3`-ի նոր տարբերակն ու digest-ը ունեն ինքնուրույն կարգավիճակ և չեն ընկնում `v1.8.2`-ի կարանտինի տակ)։
- Արտաքին կորպորատիվ հաշիվները (`R30` իրական Google Drive / Nextcloud / SMTP հավատարմագրեր) և ֆիզիկական Android/iOS սարքերի վրա Expo push ստացումը (`R35`) շարունակում են կախված մնալ կենդանի հավատարմագրերից ու սարքավորումից։
