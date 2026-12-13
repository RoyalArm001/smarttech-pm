# SmartTech PM — Անկախ տեխնիկական աուդիտ

Ամսաթիվ՝ 2026-12-13։ Ստորև պահպանված է զրույցում ներկայացված հաշվետվությունը։

**Չկատարված և խնդրահարույց կետեր դեռ կան։ Աուդիտի 50 չափելի չափանիշներից լիովին հաստատվել է 24-ը՝ 48%։ Սա ստուգված պահանջների կատարման ցուցանիշն է, ոչ համակարգի աշխատանքի հավանականության գնահատականը։ Critical խնդիրների պատճառով համակարգը լիովին պատրաստ համարել չի կարելի։**

Ստուգված տարբերակ՝ **v1.7.9**, schema՝ **16**, commit՝ `f9df20467afd997c154e278ea896881df7b09776`։ Այն համընկնում է `origin/main`-ի հետ։ Հիմնական և լրացուցիչ աշխատանքային պատճեններում չպահպանված փոփոխություններ չկային։

**Ոչինչ չեմ ուղղել, commit/push/release/deploy չեմ կատարել։** `.env`-ը, բանալիները և production-ը չեմ փոփոխել կամ օգտագործել։ Փորձարկումներն իրականացրել եմ ժամանակավոր պատճենում։

**Թեստերի փաստացի արդյունքները**

| Ստուգում | Անցած | Ձախողված | Բաց թողնված |
|---|---:|---:|---:|
| Տեղական՝ 70 եզակի repository թեստ | 26 | 41 | 3 |
| Նույն commit-ի CI՝ Node.js-ի յուրաքանչյուր տարբերակով | 70 | 0 | 0 |
| CI՝ չորս Node.js տարբերակներով միասին | 280 | 0 | 0 |
| CI՝ լրացուցիչ MySQL recovery թեստ | 1 | 0 | 0 |
| Աուդիտի լրացուցիչ՝ ջնջման թույլտվության/հաստատման ստուգումներ | 6 | 0 | 0 |

Տեղական 41 ձախողումը կապված էր անհրաժեշտ MySQL-ի անհասանելիության հետ․ դրանք ծրագրային 41 առանձին սխալ չեն։ Երեք բացթողումը Linux/cPanel shell ստուգումներ էին։ Երկու թեստային գործընթաց չփակվեցին fixture-ի ձախողումից հետո և դադարեցվեցին․ հաշվարկում ներառված են ստացված եզակի արդյունքները՝ առանց կրկնակի փորձերը կրկնահաշվելու։

Լրացուցիչ արդյունքներ՝

- Տեղական web build և Android/iOS bundle export՝ **հաջող**։
- Browser-ի բոլոր վեց սցենարները փորձարկվեցին, բայց տեղական կատարումը կանգնեց MySQL-ի բացակայությունից։
- Python migration ստուգումը կանգնեց բացակայող `PyMySQL` կախվածությունից։
- Performance benchmark-ը կանգնեց MySQL-ի բացակայությունից։
- Նույն commit-ի CI-ում browser-ի **6 սցենարները**, Passenger-ի **8 HTTP ստուգումները** և migration-ի **44 աղյուսակային ստուգումները** հաջող էին։
- CI-ի ութ ստուգման job-երը և Publish-ը հաջող են։ Սա նախկին կատարման ստուգումն է, նոր workflow չեմ գործարկել։ [CI-ի արդյունքները](https://github.com/RoyalArm001/smarttech-pm/actions/runs/49012027758)

**Պատրաստվածության հաշվարկը**

Յուրաքանչյուր կետ ունի հավասար կշիռ։ Միավոր ստանում է միայն հաստատված կետը՝ համապատասխան անցած թեստով կամ ուղղակի փորձարկմամբ։ Կոդի առկայությունն ինքնին բավարար չէ։

Նշաններ՝ **✓ հաստատված**, **✗ թերություն**, **~ մասնակի**, **? չստուգված**։

| Ոլորտ | Հինգ գնահատված չափանիշները | Պատրաստվածություն |
|---|---|---:|
| Frontend/backend | ✓ հիմնական CRUD, ✓ Duplicate Task, ✗ ավարտված առաջադրանքի փոփոխման սահմանափակում, ✗ տեղական preview, ? priority/search/status համակցություն | **40%** |
| Տվյալների բազա | ✓ MySQL live ռեժիմ, ✓ migration-ի տվյալների համեմատում, ✓ հայտնի schema upgrade, ✗ կապի կորստի տրանզակցիաներ, ✗ migration checksum | **60%** |
| Անվտանգություն | ✓ MFA, ✓ հիմնական RBAC/IDOR, ✗ email/activation կապ, ✗ կոդավորման բանալու ստուգում, ✗ audit trail-ի ամբողջականություն | **40%** |
| Աշխատակցի ջնջում | ✓ պաշտպանված հաշիվներ և դերեր, ✓ պարտադիր հաստատում, ? ամբողջական soft delete/session revoke, ? վերանշանակում, ? պատմության պահպանում | **40%** |
| SMTP/ծանուցումներ | ✓ նամակների լեզվային ձևանմուշներ, ✓ բացակայող SMTP password-ի մշակում, ✗ այլ սխալ SMTP կարգավորումներ, ✗ resend-ի հին հղում, ✗ հետաձգված ծանուցման հուսալիություն | **40%** |
| Ինտեգրումներ | ✓ OAuth փորձնական սցենարներ, ✓ SSRF պաշտպանություն, ✓ ներքին պահեստ ներմուծում, ✓ ծառայության խափանման մեկուսացում, ? իրական արտաքին հաշիվներ | **80%** |
| Desktop/mobile/PWA | ✓ desktop browser, ✓ mobile viewport, ✓ Android/iOS build, ~ ամբողջական PDF viewer, ? իրական installed PWA/device փորձարկում | **60%** |
| Backup/recovery/update | ✓ կոդավորված DB recovery, ✓ checksum/tamper ստուգումներ, ✗ ինքնաբավ արտահանում, ✗ verified retention, ✗ boot rollback-ի ստուգումներ | **40%** |
| Performance/hosting | ✓ կայուն SQL հարցումների քանակ, ✓ Passenger CI, ✗ health-ի ընդունման պայման, ✗ runtime downgrade/password համատեղելիություն, ? իրական ծանրաբեռնվածություն | **40%** |
| Որակ/լեզուներ/փաստաթղթեր | ✓ web բառարաններ, ✓ ընթացիկ տարբերակ/credits, ~ native AM/EN, ✗ ծանուցումների լեզու, ~ նոր կարևոր սցենարների regression ծածկույթ | **40%** |

Ընդհանուր՝ **կատարված՝ 24/50 = 48%**, **թերությամբ՝ 16/50 = 32%**, **մասնակի՝ 3/50 = 6%**, **չստուգված՝ 7/50 = 14%**։

**Հայտնաբերված խնդիրները**

Ստորև «կոդային» նշանակում է՝ խնդրահարույց ճանապարհը հաստատվում է ընթացիկ կոդից, սակայն ամբողջական MySQL սցենարը տեղական միջավայրում չի վերարտադրվել։ «Վերարտադրված» կետերը ստուգվել են մեկուսացված փորձով։

| Մակարդակ | Խնդիր և հետևանք |
|---|---|
| **Critical — կոդային** | **Email-ի փոփոխությունը չի չեղարկում ակտիվացման հին հղումը։** Չեղարկվում են password-reset token-ները, բայց ոչ `account_activations`-ը։ Հին հասցեատերը կարող է ակտիվացնել արդեն այլ email-ին վերագրված սպասող հաշիվը։ [routes.mjs:4981](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/routes.mjs#L4981), [auth.mjs:1092](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/auth.mjs#L1092) |
| **Critical — կոդային** | **MySQL reconnect-ը կարող է խախտել տրանզակցիայի ամբողջականությունը։** Կապը կարող է վերաստեղծվել ընթացիկ տրանզակցիայի կամ `COMMIT`-ի ժամանակ։ Տրանզակցիայից դուրս կորած կապից հետո գրող SQL-ն էլ կարող է կրկնվել։ [mysql-worker.mjs:35](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/mysql-worker.mjs#L35) |
| **High — վերարտադրված/կոդային** | **Բանալու ստուգումը թերի է։** Միայն կոդավորված ֆայլեր ունեցող բազայի համար `hasEncryptedRecords().any` վերադարձնում է `false`։ Integration գաղտնիքների առկայությունը հաշվվում է, բայց դրանց վերծանումը ստուգման մեջ չկա։ [setup.mjs:119](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/setup.mjs#L119) |
| **High — կոդային** | **HR-ի վերծանման սխալը կարող է պահպանվել որպես տվյալ։** API-ն վերադարձնում է `[DECRYPT_ERROR]`, իսկ խմբագրման ձևը կարող է այդ արժեքը նորից ուղարկել և վերագրանցել։ [routes.mjs:219](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/routes.mjs#L219), [app.js:7188](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/public/app.js#L7188) |
| **High — վերարտադրված** | **Ներբեռնված backup-ը ինքնաբավ չէ։** Endpoint-ը տալիս է միայն `.db.gz.enc`, մինչդեռ վերծանումը պահանջում է `.meta.json`-ի AAD-ը։ Առանց sidecar-ի ստացվեց authentication failure։ [routes.mjs:5925](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/routes.mjs#L5925), [backup.mjs:184](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/backup.mjs#L184) |
| **High — կոդային սահմանափակում** | **DB backup-ը չի ներառում կցված ֆայլերի իրական բովանդակությունը։** Միայն այդ backup-ով ամբողջ պահեստի կորստից հետո կցորդների վերականգնումը հնարավոր չէ։ [backup.mjs:38](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/backup.mjs#L38) |
| **High — վերարտադրված/կոդային** | **Չստուգված backup-ը համարվում է բավարար։** `verified: null`-ը անցնում է `!== false` պայմանով։ Metadata չունեցող փորձնական ֆայլը հետաձգեց հաջորդ backup-ը յոթ օրով։ Նույն մոտեցումն օգտագործվում է retention-ում։ [backup.mjs:322](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/backup.mjs#L322) |
| **High — կոդային** | **Boot rollback-ի ստուգումները թերի են։** Նախորդ release-ը կարող է ընտրվել միայն entry file-ի առկայությամբ, `healthyAt`-ը գրվում է մինչև հաջող մեկնարկը։ Այլ ընտրության ճանապարհում ստուգվում են միայն հինգ ֆայլեր, receipt-ն էլ պարտադիր չէ։ [app.js:83](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/app.js#L83), [app.js:186](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/app.js#L186) |
| **High — կոդային** | **Health check-ը կարող է ընդունել Setup Mode-ը։** Այն վերադարձնում է `ok:true`, չնայած `dbConnected:false` է, իսկ deployment probe-ը ստուգում է `ok`, instance և version։ [routes.mjs:348](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/routes.mjs#L348), [deployment.mjs:275](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/lib/deployment.mjs#L275) |
| **High — վերարտադրված/կոդային** | **Սխալ optional SMTP կարգավորումը կարող է կանգնեցնել startup-ը։** Բացակայող password-ը մշակվում է, սակայն սխալ sender/port/security կարգավորումները strict configuration-ում exception են առաջացնում։ [config.mjs:33](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/config.mjs#L33) |
| **High — կոդային** | **Ավարտված առաջադրանքի վերաբացման սահմանափակումը շրջանցելի է ընդհանուր PUT endpoint-ով։** Առանձին `/reopen` endpoint-ը պահանջում է բարձր իրավունք, բայց ընդհանուր խմբագրումը թույլ է տալիս կատարողին փոխել `status`-ը։ [routes.mjs:3321](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/routes.mjs#L3321) |
| **High — կոդային** | **Password hash-ի runtime downgrade անհամատեղելիություն։** Argon2-ով ստեղծված hash-ը չի ստուգվում Argon2 չունեցող runtime-ում։ Node 24-ից աջակցվող Node 22 միջավայր անցումը կարող է փակել մուտքը։ [crypto.mjs:64](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/crypto.mjs#L64) |
| **Medium — վերարտադրված** | **Չպահպանված տեղական նկարի preview-ը Chrome-ը դեռ արգելափակում է։** UI-ն ստեղծում է `blob:` URL, իսկ CSP-ի `img-src`-ը դա չի թույլատրում։ Chrome-ի իրական փորձով ստացվեց CSP block։ [app.js:5793](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/public/app.js#L5793), [http.mjs:107](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/http.mjs#L107) |
| **Medium — մասնակի** | **PDF viewer-ի պահանջը ամբողջությամբ ավարտված չէ։** Օգտագործվում է native iframe․ PDF.js fallback և հավելվածի սեփական zoom/page/fullscreen controls չկան։ `allowfullscreen` հատկանիշը ինքնուրույն fullscreen կոճակ չէ։ |
| **Medium — կոդային** | **Invitation resend-ի ձախողումը կորցնում է նաև հին աշխատող հղումը։** Նախորդ token-ը չեղարկվում է մինչև SMTP ուղարկումը, իսկ ձախողման դեպքում նորն էլ է չեղարկվում։ Նոր pending Super Admin-ին հրավեր վերահղելն էլ սահմանափակվում է peer-security ստուգմամբ։ [routes.mjs:4420](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/routes.mjs#L4420) |
| **Medium — կոդային** | **Audit trail-ը լիարժեք tamper verification չունի։** `user_agent`-ը hash-ի մեջ չի մտնում, առանձին ամբողջ շղթայի verifier չգտնվեց, որոշ գրանցման սխալներ միայն log են դառնում։ [mysql-db.mjs:417](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/mysql-db.mjs#L417) |
| **Medium — կոդային** | **Migration ledger-ի checksum-ը իրական checksum չէ։** Օգտագործվում է հաստատուն `mysql-unified-v012` արժեք։ Startup-ը կարող է schema upgrade նախաձեռնել՝ այդ ճանապարհում պարտադիր նախնական backup չունենալով։ [mysql-schema.mjs:1041](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/mysql-schema.mjs#L1041), [app.mjs:143](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/app.mjs#L143) |
| **Medium — կոդային** | **Մի քանի նախագծում օգտագործվող discussion կցորդի հասանելիությունը սխալ կարող է մերժվել։** Ստուգվում է միայն առաջին կապված նախագիծը՝ `LIMIT 1`։ [storage.mjs:849](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/storage.mjs#L849) |
| **Medium — կոդային** | **Որոշ ծանուցումներ կարող են լուռ կորել։** Կցորդներով ստեղծման վերջնական notification API-ի սխալը frontend-ը անտեսում է։ [app.js:6145](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/public/app.js#L6145) |
| **Medium — կոդային** | **`@mention`-ը կարող է ընտրել ավելորդ մարդկանց։** Նույն անուն ունեցող մի քանի օգտատեր կարող է համընկնել տեքստային որոնմամբ՝ նույնիսկ explicit ID ընտրելուց հետո։ [routes.mjs:1900](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/routes.mjs#L1900) |
| **Medium — կոդային** | **Հանրային setup-status-ը բացահայտում է ներքին DB metadata։** Պատասխանում կան host, database, user և migration տեղեկություններ։ Գաղտնաբառի արտահոսք չեմ հաստատել։ [routes.mjs:436](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/routes.mjs#L436) |
| **Medium — ծածկույթի բաց** | **Delete User-ի ամբողջական regression թեստեր չգտնվեցին։** Session revocation, բոլոր վերանշանակումները, պատմության պահպանումը և տրանզակցիայի rollback-ը միասին չստուգված են։ PDF-ի տեսանելի էջերի իրական rendering ստուգումն էլ բացակայում է։ |
| **Medium — մասնակի/կոդային** | **Լեզվային և native mobile ծածկույթը ամբողջական չէ։** Native UI-ն հիմնականում ռուսերեն է, մի շարք server-generated ծանուցումներ չեն հետևում ընտրված լեզվին։ Native background push-ի ամբողջական իրականացում չգտնվեց։ [mobile/App.js](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/mobile/App.js) |
| **Low — կոդային սահմանափակում** | **Security dashboard-ը կարող է թերի պատկեր տալ։** Incident ամփոփումը հիմնված է վերջին 400 audit գրառումների վրա, մանրամասն արտահանումը՝ առավելագույնը 2000-ի։ [routes.mjs:5717](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/src/routes.mjs#L5717) |
| **Low — փաստաթղթեր** | **Որոշ ձևակերպումներ գերազանցում են ապացուցված հնարավորությունները։** Օրինակ՝ fullscreen preview-ի հայտարարությունը։ Նախորդ տարբերակների audit փաստաթղթերը նույնպես ընթացիկ տարբերակի ամբողջական հաստատում չեն։ [CHANGELOG.md:5](https://github.com/RoyalArm001/smarttech-pm/blob/f9df20467afd997c154e278ea896881df7b09776/CHANGELOG.md#L5) |

**Նախորդ պահանջներից ինչն է արդեն առկա**

- **Duplicate Task**՝ նույն commit-ի անցած թեստը ստուգում է նոր ID, խմբագրված վերնագիր/կատարող, completion/approval/checklist reset և cloud կցորդների պահպանում։
- **Google Drive/Nextcloud կցորդներ**՝ փորձնական ծառայություններով հաստատված է ֆայլի բովանդակության ներմուծումը ներքին պահեստ, ոչ միայն հղման պահպանումը։ Իրական հաշիվներով փորձ չեմ կատարել։
- **Project Priority Filter**՝ կոդում առկա է և համակցվում է որոնման ու status-ի պայմանների հետ։ Այդ համակցությունների առանձին browser հաստատում չկա։
- **Պահպանված PDF-ի նախկին Chrome block**՝ հակասող preview headers/sandbox կարգավորումները փոփոխված են։ Ներկա կոդը տալիս է համապատասխան inline/same-origin headers։ Իրական PDF-ի desktop/mobile/PWA rendering-ը ամբողջությամբ հաստատված չէ։
- **Delete User կոճակը**՝ առկա է արդեն հրապարակված v1.7.9-ում՝ կարմիր գործողությամբ, աղբաման պատկերակով և հաստատմամբ։ Այն միայն չհրապարակված տեղական փոփոխություն չէ։ Backend-ում առկա են soft delete, session revoke և վերանշանակման ճյուղերը, բայց դրանց ամբողջական աշխատանքը դեռ չեմ համարում թեստով հաստատված։
- MySQL-ը հիմնական live DB-ն է, SQLite-ը կիրառվում է recovery snapshot-ների համար։ Նախորդ backup schema-version անհամապատասխանությունն ուղղված է։

**Առաջնահերթ մնացած ուղղումները**

1. Փակել **երկու Critical** խնդիրները՝ activation token-ի կապը email փոփոխության հետ և MySQL տրանզակցիայի reconnect/retry վարքը։
2. Ապահովել ամբողջական recovery՝ բանալու ստուգում, ինքնաբավ backup արտահանում, ֆայլերի պահուստավորում և verified-only retention։
3. Խստացնել rollback/health պայմանները, վերացնել SMTP startup failure-ը և archived-task permission bypass-ը։
4. Ավելացնել Delete User-ի իրական MySQL regression սցենարները և պահպանված/տեղական PDF/image preview-ի browser թեստերը։
5. Ավարտել mobile/PWA իրական սարքերի, արտաքին ինտեգրումների և ծանրաբեռնվածության ստուգումները։

**Փոփոխված repository ֆայլեր՝ 0։ Տվյալների բազայի փոփոխություններ՝ 0։** Production-ի վիճակը, իրական SMTP առաքումը և իրական սարքերի աշխատանքը այս աուդիտով հաստատված չեն։
