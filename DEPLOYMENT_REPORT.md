# SmartTech PM 1.1.0 — տեղակայման հաշվետվություն

Ելակետը `v1.0.0`-ն է՝ `3133a30`։ Այս թողարկումը շարունակում է գործող Node.js / SQLite նախագիծը։ GitHub պահոցի տեսանելիությունը փոխվել է **Private**-ի։ Հոստինգին միացում և production տվյալների տեղափոխում այս փուլում հետաձգվել են սեփականատիրոջ որոշմամբ։

## Հայտնաբերված խնդիրներ և փոփոխություններ

| Ելակետ | Իրականացված փոփոխություն |
|---|---|
| Միակ տեղական գործարկման կետ, տվյալների բազան կոդի պանակում | CommonJS Passenger բեռնիչ, առանձին release-ներ, մշտական shared բազա և փաստաթղթերի պանակներ |
| Միայն չտարբերակավորված վեբ API | Նույն handler-ներով `/api` և `/api/v1`, cookie և mobile bearer session, mobile version endpoint |
| Deploy, update, audit և rollback գործիքները բացակայում էին | Release digest, Cron հերթ, մեկ ակտիվ աշխատանք, backup, migration, restart, HTTPS health check, history և կոդի ավտոմատ rollback |
| Բոլոր ադմինները նույն իրավունքներն ունեին | Super Admin-ը հաստատվում է հաշվի ID-ով և ադմինի իրավունքով։ Այլ ադմինը չի կարող վերականգնել այդ հաշվի գաղտնաբառը։ |
| Mobile հավելվածներ չկային | Android և iOS Expo client՝ մուտք, առաջադրանքների կարգավիճակ, նախագծեր, աշխատակիցներ և խանութի թարմացման ծանուցում |
| Native template-ի և Gradle resolver-ի տարբերակների անհամատեղելիություն | Native template-ը ամրագրվել է Expo SDK 56-ին։ RN 0.85.3-ի Java toolchain resolver-ը հավասարեցվել է Gradle 9-ին։ |

## Ֆայլեր

- Գործող `server.mjs`, `public/app.js`, `public/index.html`, `package.json`, `.gitignore` և `README.md` ֆայլերը թարմացվել են։
- `app.js`, `version.json`, `package-lock.json`, `lib/{schema,operations,release,deployment}.mjs` ծառայում են գործարկմանը, migration-ին և release կառավարմանը։
- `.env.example`, `.gitattributes`, `.cpanel.yml`, `.github/workflows/ci.yml` և `scripts/` ներառում են build, package, deploy, cron, check, update, backup, rollback և healthcheck։
- `mobile/` ներառում է Android/iOS հավելվածը, API client-ը, Expo/EAS կարգավորումները և lockfile-ը։ `tests/`-ում պահվում են API, deployment և HTTPS փորձարկումները։ Տարբերակների պատմությունն ու տեղադրման ձեռնարկը պահվում են `CHANGELOG.md` և `DEPLOYMENT.md` ֆայլերում։

## Կատարված ստուգումներ

| Ստուգում | Արդյունք |
|---|---|
| Root npm ci, backend syntax, production web build և release asset | Անցել են |
| Node 22.13.0 և 24.19.0 | Ինտեգրացիոն թեստերն անցել են Windows-ում |
| Վեբ մուտք և session, սխալ գաղտնաբառ, CSRF, Super Admin, սովորական admin, manager և member | API ստուգումներն անցել են |
| Chrome համակարգի թարմացման բաժին | Մուտքը, նավիգացիան, կոճակի սեղմումը, առաջընթացը, հերթի կողպումը և մատյանը ստուգվել են իրական Chromium շարժիչով |
| SQLite և backup | Անցել են WAL բազայի snapshot, integrity check, աշխատակցի տվյալների ընթերցում և գոյություն ունեցող backup-ի վերագրման մերժում |
| Իրական v1.0.0-ից անցում | Նախնական Git tag-ի կոդով ստեղծված փորձնական բազան փոխանցվել է 1.1.0-ին։ Նախկին session-ով մուտքը, ադմինը, նախագիծը, առաջադրանքը և մեկնաբանությունը ստուգվել են նոր API-ով։ |
| Deployment, install, rollback, restart և տվյալների պահպանում | Տեղական release-ներով գործարկվել են իրական npm ci, build, migration և հավելվածի պրոցեսներ։ Հաջող և ձախողված թարմացումը, ընդհատված worker-ը, զուգահեռ աշխատանքի արգելքը և սխալ digest-ը ստուգվել են։ Բազայում հետթարմացման գրառումը, ֆայլերը, .env-ը և պատմությունը պահպանվել են։ |
| HTTPS healthcheck | CLI-ն ստուգվել է իրական տեղական TLS կապով և կոնկրետ release ID-ով |
| Mobile API և build | Android/iOS տարբերակի ստուգումը, mobile մուտքը, shared task-ի փոփոխությունը և logout-ն անցել են։ Երկու հարթակների production JavaScript/Hermes փաթեթները հավաքվել են։ |
| Native նախագծեր | Android նախագիծը գեներացվել է ամրագրված SDK 56 template-ով։ Windows-ում Expo-ն հրաժարվել է գեներացնել iOS native նախագիծը։ Ստորագրված IPA-ի համար անհրաժեշտ են macOS/Xcode և Apple-ի ստորագրման տվյալներ։ |
| Bash deployment գործիքներ | Բոլոր shell script-երն անցել են `bash -n` ստուգումը |

## cPanel մուտքագրման տվյալներ

**Application Root** — `apps/smarttech-pm`։ **Startup File** — `app.js`։ **Node** — 22.13+ կամ 24։ **Application URL** — սեփական HTTPS դոմենի արմատը։ Դոմենը տրամադրվելու է տեղադրման ժամանակ։ **SQLite** — `$HOME/apps/smarttech-pm/shared/data/smarttech.db`։ **Environment** — `APP_URL`, `TRUST_PROXY`, `SUPER_ADMIN_ID`, սկզբնական `ADMIN_EMAIL` և `ADMIN_PASSWORD`, ընտրովի store URL-ներ։ Worker credentials-ը առանձին `shared/worker.env` ֆայլում են։

Առաջին տեղադրման կարգն է՝ դոմեն և TLS, private checkout, shared/.env և worker.env, գործող DB-ի ստուգված snapshot կամ նոր DB, Passenger հավելվածի գրանցում, `bash scripts/deploy.sh`, `bash scripts/healthcheck.sh`, ապա Cron։ Հետագա թարմացումը սկսվում է Super Admin-ի ստուգմամբ, շարունակվում է release-ի ընտրությամբ ու տեղադրմամբ և ավարտվում է HTTPS ստուգմամբ։ Ամբողջական հրամանները, միջավայրի երկու տարբերակներն ու հետադարձի կարգը տեղադրման ձեռնարկում են։ [Տեղադրման ձեռնարկ](DEPLOYMENT.md)

## GitHub և արտադրական սահմանափակումներ

`main` ճյուղում ուղարկվել են աղբյուրները, երկու lockfile-ները, թեստերը, փաստաթղթերը և CI-ն։ `v1.1.0`-ի annotated tag-ը մատնանշում է `594c6fc8e412d73679ccc180764d7696b28b2e94` կոմիթը։ GitHub-ի Linux runner-ներում հաջողվել են Node 22.13.0, Node 24 ու mobile ստուգումները։ Publish job-ը հրապարակել է stable Release-ը։ Առանձին ընթացող `security/database-hardening` ճյուղը մշակվում է սեփական աշխատանքային պանակում։ [Թողարկում](https://github.com/RoyalArm001/smarttech-pm/releases/tag/v1.1.0) · [CI և հրապարակում](https://github.com/RoyalArm001/smarttech-pm/actions/runs/48073287124)

Հրապարակված `smarttech-pm.json` asset-ը ներբեռնվել է մասնավոր GitHub API-ից և ամբողջությամբ տեղադրվել ժամանակավոր մաքուր պանակում։ Ստուգվել են GitHub-ի SHA-256 digest-ը, բազայի սկզբնական migration-ը և գործարկված հավելվածի version/instance պատասխանը։ SHA-256՝ `ea3d11430f04cad11b6e8e364bd213cbeb8f215ea45fa7d90f7cb1cfd752590e`։ Նախքան push-ը վերանայվել են ուղարկվող ֆայլերը և կատարվել է credential pattern-ների ստուգում։

Կոնկրետ հոսթինգի Passenger/Selector տարբերակը, proxy headers-ը, սկավառակի WAL/locking աջակցությունը, Cron պարբերականությունն ու արտաքին HTTPS հասանելիությունը ենթակա են ստուգման տեղադրման ժամանակ։ Android/iOS խանութների հաշիվները, վերջնական հավելվածի ID-ները և ստորագրման բանալիները պետք են store հրապարակման փուլում։ Ֆիզիկական սարքերի և խանութների ընդունման ստուգումները դեռ առանձին քայլեր են։
