# SmartTech PM — Թարմացման մեխանիզմի և համեմատական համակարգային աուդիտ

- **Ամսաթիվ և ժամ՝** 2026-12-14 11:10 (+04:00)
- **Ստուգված կոդի տարբերակ՝** `1.8.1` ([package.json](file:///E:/AppS/smarttech-pm/smarttech-pm-server/package.json), [version.json](file:///E:/AppS/smarttech-pm/smarttech-pm-server/version.json)), **schema՝** `16` (`min: 11`, `max: 16`), **commit SHA՝** `5ce9e5f42204a84853cfcaf9ee8191ec1b5e8f53` (`origin/main`)
- **Կենդանի կայք (`https://bebest.am`)՝** `v1.7.9` (`build: 7de3ab1f11867af8cfc12827`, `10.11.20-MariaDB-cll-lve`, `schemaVersion: "016"`)
- **Ռեժիմ՝** **ՄԻԱՅՆ ԱՈՒԴԻՏ և ԱՈՒԴԻՏԱՅԻՆ ՓԱՍՏԱԹՂԹԵՐԻ ԹԱՐՄԱՑՈՒՄ**։ Աշխատանքային կոդի փոփոխություն, commit, push, release, deploy կամ արտադրական տվյալների/բազայի փոփոխություն **չի կատարվել**։

---

## Մաս 1. Ինչո՞ւ է թարմացման էկրանը դեռ ցուցադրում 60 վայրկյանանոց հետհաշվարկ

### 1.1. Անմիջական պատճառը կենդանի կայքում (`https://bebest.am`)
Ոչ-ավերիչ ստուգումներով (`2026-12-14T06:48Z–06:58Z`) հաստատվեց, որ `https://bebest.am` արտադրական կայքում **դեռ աշխատում է `v1.7.9`-ը**, քանի որ `v1.8.1`-ը կա միայն `origin/main` ճյուղում (`5ce9e5f`), բայց `v1.8.1` release tag-ը և `smarttech-pm.json` ակտիվը դեռ չեն հրապարակվել (CI `publish` job-ը `skipped` է)։

Կենդանի կայքից ստացված փաստացի պատասխանները.
1. `GET https://bebest.am/api/v1/maintenance` վերադարձրել է.
   ```json
   {"active":false,"id":108,"state":"done","phase":"ready","progress":100,"startedAt":"2026-12-14T06:48:11.000Z","holdUntil":"2026-12-14T06:49:11.000Z","remainingSeconds":0,"ready":true,"version":"1.7.9","build":"7de3ab1f11867af8cfc12827"}
   ```
   Երևում է ճիշտ **60.0 վրկ** (`06:48:11` → `06:49:11`) պարտադիր `holdUntil` պատուհան՝ ավարտված `sync`/`check` աշխատանքից հետո։
2. `GET https://bebest.am/maintenance.js` (տողեր `151–152` և `232–234`) սպասարկում է **`v1.7.9`** կոդը.
   - `const seconds = Math.max(0, Number(status.remainingSeconds) || 0);`
   - `detail.textContent = seconds ? `${tr('Пауза около минуты. Осталось секунд:')} ${seconds}` : ...` (հայերեն՝ *«Դադարը մոտ մեկ րոպե է։ Մնացել է վայրկյան՝»*, առկա նաև [public/i18n.js:74](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/i18n.js#L74))։
   - Բացի դրանից, `v1.7.9` `maintenance.js`-ի տող `233`-ում կար պարտադիր `await new Promise(resolve => setTimeout(resolve, 1000))`, և `freshPage`-ում SW waiting-ի համար մինչև `3500 + 3500 + 2500 ms` սպասում։

### 1.2. Ինչպե՞ս է իրականացված թարմացման էկրանը և հետհաշվարկը `v1.8.1` (`5ce9e5f`) կոդում
| Բաղադրիչ և ֆունկցիա | Տեսակ / պայման | Վարքագիծ `v1.8.1`-ում |
|---|---|---|
| `maintenanceStatus` ([lib/maintenance.mjs:10-24](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/maintenance.mjs#L10-L24)) | Տեխնիկական վերացում | `60s` hold-ը (`holdUntil` / `remainingSeconds`) **լիովին հեռացված է**։ `active` դրոշը `true` է միայն երբ `job.state IN ('queued','running')` (`:14`)։ |
| `drainRequests` ([lib/maintenance.mjs:52-65](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/maintenance.mjs#L52-L65)) | **Առավելագույն timeout** (`60_000 ms`) + `2500 ms` polling notice | Պարտադիր `60s` դադար **չէ**։ Պարզապես սպասում է `noticeMs = 2500 ms`, ապա մինչև `60s` կանգնեցնում է արդեն սկսված `web_requests`-ի ավարտը (պարապ վիճակում ավարտվում է ~`2.51 վրկ`-ում)։ |
| `show`, `check`, `freshPage` ([public/maintenance.js:129-245](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/maintenance.js#L129-L245)) | Վիզուալ ցուցիչ / Polling (`2000 ms`) | Ցուցադրում է իրական փուլը + `%`, առանց վայրկյանների հետհաշվարկի և առանց 1-վրկ ավելորդ sleep-ի։ Աշխատում է `waitForSwActivation(..., 2500)` (`:68-85`), միայն եթե նոր SW սպասում է։ |
| Cache / Service Worker ([src/http.mjs:283-315](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/http.mjs#L283-L315), [public/sw.js:32-196](file:///E:/AppS/smarttech-pm/smarttech-pm-server/public/sw.js#L32-L196)) | Cache-bust & `no-store` | `index.html`-ը բոլոր script-երին ավելացնում է `?v=<webBuildId>`, բոլոր shell ռեսուրսներն ու `/api/v1/maintenance`-ը գալիս են `Cache-Control: no-store` header-ով։ Սակայն եթե արդեն բացված `v1.7.9` էջը սկսի թարմացումը դեպի `v1.8.1`, այդ բացված browser tab-ը կշարունակի աշխատեցնել հիշողության մեջ գտնվող `v1.7.9` `maintenance.js`-ը մինչ reload-ը։ |

### 1.3. Կայքի reload, failed state և Service Worker դիտարկումներ (`v1.8.1`)
- **Հաջող ավարտից հետո.** երբ `maintenanceStatus`-ը տալիս է `active: false, ready: true`, `check()`-ը ստուգում է `verifyReleaseReady(targetBuild)` (`/api/v1/health` + `/api/v1/client-version` ու `revision === expectedBuild`), ապա **անմիջապես** կանչում է `freshPage(targetKey, { force: true })`, որը մաքրում է SW cache-ը և վերաբեռնում էջը `_app=<targetKey>`-ով (`public/maintenance.js:188-190, 213-217`)։
- **Նոր բացահայտված խնդիր (`N05`) — Failed state-ի ժամանակ թարմացման սխալի թաքցնում և `force: true` շրջանցում.** `public/maintenance.js:216-217`-ում, եթե worker-ը ավարտվել է `state === 'failed'`-ով, `show({ ...status, phase: 'failed', progress: 100 })` գրելուց միլիվայրկյան անց `line 217`-ը առանց սպասելու կանչում է `freshPage(targetKey, { force: true })` (շրջանցելով 120-վրկ reload guard-ը և թաքցնելով «Обновление не завершено» հաղորդագրությունը)։

### 1.4. Ֆայլերի ամբողջականություն, staging, ատոմարություն, rollback և փաստացի ժամանակներ

1. **Staging և ամբողջականություն (`lib/deployment.mjs:509-550`, `lib/release.mjs:81-160`, `lib/recovery.mjs:7-39`).**
   - Ներբեռնումը կատարվում է մեկուսացված `tmp/update-*` պանակում, գրվում և վերընթերցվում է սկավառակից, ստուգվում է GitHub-ի `sha256` digest-ի, Node/schema տարբերակների, թույլատրելի ֆայլերի ու required manifest-ի հետ։ Նոր release-ը բացվում է նոր UUID պանակում (`releases/<key>`), տեղադրվում է `npm ci --ignore-scripts --omit=dev`, կառուցվում է `dist/public`-ը, և `verifyInstalled()`-ը համեմատում է **բոլոր ոչ-`node_modules`** ֆայլերը բայտ առ բայտ։
   - **Բացեր.**
     - Worker-ը չի ստորագրում/ստուգում manifest-ի HMAC-ը (`UPDATE_HMAC_SECRET`-ը կա միայն ձեռքի CLI-ում)։
     - `verifyInstalled()`-ը անտեսում է `releases/<key>/node_modules/`-ը։
     - [app.js](file:///E:/AppS/smarttech-pm/smarttech-pm-server/app.js#L48-L105,L158,L199-L221) (`H06`) boot fallback-ում չի կանչում `verifyInstalled()`, բավարարվում է 5 ֆայլով (կամ 1 `server.mjs`-ով `active.previous`-ի համար), receipt-ը պարտադիր չի պահում, SHA-256 չի ստուգում, և `healthyAt`-ը գրում է **մինչև** `import(entry)` մեկնարկը։
2. **Մեկուսացված ժամանակային չափումներ (փաստացի չափված `2026-12-14`, `task-580`).**
   - Release bundle-ի չափ՝ **`5,929,127` բայթ**։
   - `pack()`՝ **`38 ms`**; `inspect()` (SHA-256 + manifest)՝ **`18 ms`**; staging extract՝ **`92 ms`**։
   - `scripts/build.mjs`՝ **`8,172 ms`**; `verifyInstalled()` (byte-for-byte ստուգում)՝ **`322 ms`**։
   - `drainRequests()` (պարապ `web_requests`-ով, ներառյալ `noticeMs=2500`)՝ **`2,514 ms`**։
   - `jobs` state `'done'` դարձնելուց հետո `readMaintenance()`-ի անցում `active: true -> false`՝ **`7 ms`** (զրո 60s արհեստական դադար)։
   - Այս մեկուսացված փուլերի գումարային տևողությունը (առանց GitHub ցանցի, `npm ci`-ի, MySQL backup-ի և MySQL migrate-ի)՝ **`~11.16 վայրկյան`**։
3. **Առանձին սերվիսային անհասանելիություն (`downtime`) — ԲԱՐՁՐ ԽՆԴԻՐ (`N02`).**
   - Քանի որ `POST /api/system/install`-ը անմիջապես դնում է `state='queued'` ([src/routes.mjs:994](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/routes.mjs#L994)), `maintenanceStatus`-ը `active: true` է ամբողջ `queued`/`running` ընթացքում ([lib/maintenance.mjs:14](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/maintenance.mjs#L14)), իսկ `runWorker`-ը (`lib/deployment.mjs:450`) կանչում է `drainRequests`-ը մինչ ներբեռնումը, բակապը, `npm ci`-ը (մինչև `120s`) և build-ը՝ **`admitRequest`-ը վերադարձնում է `503 UPDATE_IN_PROGRESS` ամբողջ նախապատրաստական փուլում (այսինքն՝ ամբողջ թարմացման տևողությունը = սերվիսային downtime)**, և անգամ `sync`-ի ժամանակ երբ նոր թարմացում չկա ([lib/autoupdate.mjs:111-117](file:///E:/AppS/smarttech-pm/smarttech-pm-server/lib/autoupdate.mjs#L111-L117))։
4. **Խափանված թարմացումից պաշտպանություն.** corrupt/incompatible release-ի դեպքում `inspect()`, `canUpgradeSchema()`, `build()`, `verifyInstalled()`, `migrate` կամ `health` ձախողումը կանչում է `recover()` (`lib/deployment.mjs:369-413`), որը զրոյացնում է `state='failed'` (դադարեցնելով `503` pause-ը անմիջապես) և, եթե նոր pointer արդեն գրված էր, հետ է գլորում նախորդ release-ի վրա (եթե ոչ միայն թեստի մեջ, այլ նաև `setupMode`-ում չլինի watchdog `N03`)։

---

## Մաս 2. Համեմատական աուդիտ (նախորդ բոլոր գտածոները ընթացիկ կոդի և փորձարկումների դիմաց)

Ուսումնասիրվել են `docs/`-ի բոլոր փաստաթղթերը ([WORK-REPORT.md](file:///E:/AppS/smarttech-pm/smarttech-pm-server/docs/audit/WORK-REPORT.md), [SmartTech-PM-Audit-2026-12-13.hy.md](file:///E:/AppS/smarttech-pm/smarttech-pm-server/docs/audit/SmartTech-PM-Audit-2026-12-13.hy.md), բոլոր 8 worklog-երը, `docs/deployment/*`, `docs/security/*`, `docs/qa/*`, `docs/AI-PROMPTS.md`, `PDFJS-VENDOR.md`, `PDFJS-LICENSE.txt`)։ Տես մանրամասն դասակարգված գրանցամատյանը՝ [WORK-REPORT.md §9](file:///E:/AppS/smarttech-pm/smarttech-pm-server/docs/audit/WORK-REPORT.md)։

### Դասակարգված ամփոփում (`2026-12-14`)

- **FIXED — անկախ հաստատված (3 + մասնակի UI):**
  - **M01** — Տեղական նկարների preview (`FileReader.readAsDataURL`, խիստ CSP առանց `blob:`-ի) — հաստատված է տեղական Chrome թեստով (`tests/browser-file-preview.mjs`)։
  - **M02** (`R34`) — Ինքնուրույն vendored Mozilla PDF.js `v6.5.438` viewer (zoom, էջեր, fullscreen/expanded, `<canvas>`) — հաստատված է տեղական Chrome թեստով (`tests/browser-file-preview.mjs`)։
  - **M09** — Հանրային health/setup արտահոսքերի փակում, `.setup-token` 1ժ/1-անգամ, `.setup-locked`, ստատիկ ֆայլերի արգելափակում (`tests/external-security.test.mjs`, `doctor.mjs` lock, CI `49228430748`)։ *Նշում.* կենդանի `bebest.am`-ը դեռ `v1.7.9` է, ուստի կայքում դեռ ակտիվ է հինը։
- **PARTIALLY FIXED (4):**
  - **C02 (Critical)** — MySQL `tx_begin`-ը ուղղված է (`5ce9e5f`), սակայն `tx_end` (`src/mysql-worker.mjs:56`) կապի կորստի ժամանակ վերամիանում է նոր `autocommit=1` սեսիային և կեղծ հաստատում է `COMMIT`-ը, իսկ `COMMIT`-ի անկումը չի տարբերակում անորոշ արդյունքը։
  - **H07 (High)** — Deployment readiness-ը այլևս չի ընդունում Setup Mode-ը (`lib/deployment.mjs:265-289`, `isHealthyRelease`), սակայն `doctor.mjs` health check-ը կոտրված է (`N01`)։
  - **H08 (High)** — Դատարկ `SMTP_PASSWORD`-ը հանդուրժվում է, սակայն սխալ `SMTP_FROM`/`PORT`/`SECURE` կարգավորումները նորմալ startup-ում տապալում են boot-ը, իսկ `SMTP_CA_FILE`-ը անգամ `lenient: true`-ում տապալում է `ENOENT`-ով (`src/config.mjs:104`)։
  - **M10 (Medium)** — Delete User UI մենյուի scroll/դիրքը ուղղված և ստուգված է, սակայն backend `softDeleteEmployee`-ը ([src/user-deletion.mjs](file:///E:/AppS/smarttech-pm/smarttech-pm-server/src/user-deletion.mjs)) չունի ոչ մի backend/API/DB թեստ։
- **NOT FIXED (16):** `C01` (Critical՝ email փոփոխության ժամանակ `account_activations`-ը չի չեղարկվում և email-ին կապված չէ), `H01`, `H02`, `H03`, `H04`, `H05`, `H06`, `H09`, `H10`, `M03`, `M04`, `M05`, `M06`, `M07`, `M08`, `M11`, `L01`։
- **REGRESSION (2, ներառյալ N01-ի health մասը):**
  - **L02** — `package.json` ու `version.json` `1.8.1` են, բայց `README.md` ու `docs/AI-PROMPTS.md` մնացել են `v1.7.8`-ի վրա (և Delete User-ը նշում են pending), իսկ `CHANGELOG.md:20` դեռ պնդում է v1.7.9 fullscreen։
  - **N01** — `scripts/doctor.mjs:14,120–138`-ի `/api/v1/health` ստուգումը կոտրվել է `M09` հանրային payload-ի կրճատման պատճառով։
- **UNVERIFIED (6 չափանիշ):** `R18–R20` (Delete User backend/reassignment/history runtime թեստ), `R30` (իրական Google/Nextcloud/SMTP հաշիվներ), `R35` (իրական Android/iOS/installed PWA), `R45` (իրական բեռնվածության թեստ)։
- **NEW ISSUE (5):** `N01` (`doctor.mjs` health failure — High), `N02` (503 downtime ամբողջ prep/sync-ի ընթացքում — High), `N03` (`autoupdate` watchdog առանց `setupMode` check-ի — Medium), `N04` (`POST /api/tasks/:id/duplicate` կրկնակի route — Medium), `N05` (`public/maintenance.js` `failed` վիճակում `force: true` reload + `browser-file-preview.mjs` CI-ից դուրս — Medium)։

---

## Մաս 3. Պատրաստվածության վերջնական հաշվարկ (համեմատած 48% բազայի հետ)

| Չափանիշային ցուցանիշ | Նախորդ (`v1.7.9`, `f9df204`) | Ներկա (`v1.8.1`, `5ce9e5f`) | Փոփոխություն |
|---|---:|---:|---:|
| **Ընդհանուր պատրաստվածություն (50 չափանիշ)** | **48%** (`24/50`) | **52%** (`26/50`) | **+4 տոկոսային կետ** |
| **Անվտանգություն (`R11–R15` / լայն 12-կետային շերտ)** | 40% (`2/5`) | **40%** (`2/5`) / **42%** (`5/12`) | +0 / անբավարար (`C01`, `H01`, `H02`, `H09`, `M04`) |
| **Կայունություն (17 հիմնական շահագործման չափանիշ)** | — | **41%** (`7/17`, + `R43` մասնակի) | Ցածր (`C02`, `H03–H06`, `H08`, `N01`, `N02`) |
| **Ֆունկցիոնալություն (`R01–R05`, `R16–R20`, `R26–R35`, `R46–R50`)** | — | **56%** (`14/25`) | +12% բազայի համեմատ (`R04`, `R05`, `R34`) |

- **V / D / P / U բաշխում (`5ce9e5f`):** **26 հաստատված (`✓`)**, **15 թերությամբ (`✗`)**, **3 մասնակի (`~`)**, **6 չստուգված (`?`)**։
- **Փաստացի թեստեր.**
  - Տեղական (Windows, առանց MySQL)՝ 25 ֆայլում **31 pass / 31 fail (`MYSQL_UNAVAILABLE`) / 3 skip (Linux-only)**, + 2 MySQL-fixture կախված ֆայլ (`security-v132` 9 թեստ, `welcome-email-and-profiles` 3 թեստ) + `browser-file-preview.mjs` (**1/1 pass**) + ընտրված 11 unit թեստ (**11/11 pass**)։
  - CI (`5ce9e5f`, [run 49228430748](https://github.com/RoyalArm001/smarttech-pm/actions/runs/49228430748))՝ 4 Node matrix (`77/77 pass` յուրաքանչյուրում = **308 pass**), `browser` (**6/6**), `hosting` (**8 HTTP**), `mysql-staging` (**1/1** + **44 աղյուսակ SHA-256**), `mobile` (Android + iOS build), `publish` (**skipped**)։

---

## Մաս 4. Առաջնահերթ մնացած աշխատանքները

1. **Critical (`C01`, `C02`):** `PUT /api/users/:id`-ում չեղարկել նաև `account_activations`-ը և կապել token-ները email-ին; արգելել `tx_end` վերամիացումը `COMMIT`-ի համար և ավելացնել MySQL fault-injection թեստեր։
2. **Release/Update/Recovery blockers (`H03–H06`, `N01–N03`, `H10`):** ուղղել `doctor.mjs` ստորագրված health probe-ը; տեղափոխել `503` downtime-ը միայն վերջնական migrate+switch փուլի վրա; ուղղել `app.js` rollback-ի SHA-256/`healthyAt` ստուգումը; ավելացնել AAD+blob backup և `verified === true` պահանջ; կանխել Node 24→22 `$argon2id$` downgrade-ը։
3. **Անվտանգություն և տվյալների պաշտպանություն (`H01`, `H02`, `H08`, `H09`, `M04`, `M05`):** փակել `[DECRYPT_ERROR]` վերագրանցումը, `PUT /api/tasks/:id` reopen շրջանցումը, ընդլայնել key validation-ը և migration checksum-երը, պահել optional SMTP սխալները non-fatal։
4. **Արտադրանքի որակ, թեստեր և փաստաթղթեր (`M03`, `M06–M08`, `M10`, `M11`, `L01–L02`, `N04–N05`):** ավելացնել `softDeleteEmployee` backend թեստերը և `browser-file-preview.mjs`-ը CI-ում, վերացնել կրկնակի `duplicate` route-ը, ավարտել `mobile/App.js` և ծանուցումների թարգմանությունները, թարմացնել `README.md`/`docs/AI-PROMPTS.md` (`1.8.1`), ապա կատարել device/PWA և արտաքին հաշիվների թեստավորում։
