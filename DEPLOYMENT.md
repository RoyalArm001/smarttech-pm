# SmartTech PM-ի տեղադրում cPanel-ում

## Միջավայր

| Դաշտ | Արժեք |
|---|---|
| Application Root | `apps/smarttech-pm`՝ cPanel հաշվի home-ի նկատմամբ |
| Application URL | Կազմակերպության սեփական դոմենի կամ ենթադոմենի HTTPS հասցեն՝ `/` ուղու վրա։ Նույն հասցեն լրացրեք `APP_URL`-ում։ |
| Startup File | `app.js`, CommonJS բեռնիչ |
| Node / npm | Node 22.13.0 կամ ավելի նոր՝ աշխատող `node:sqlite`-ով։ Node 24-ը նույնպես փորձարկված է։ |
| Ռեժիմ | Production, Passenger, տեղական սկավառակ՝ SQLite WAL և ֆայլերի կողպումներ աջակցող |
| Կոդի checkout | `$HOME/repositories/smarttech-pm` |
| Մշտական բազա | `$HOME/apps/smarttech-pm/shared/data/smarttech.db` |

cPanel **Application Manager**-ում ընտրեք դոմենը, base URL `/`, application path-ը և Production ռեժիմը։ **CloudLinux Setup Node.js App**-ում ընտրեք Node տարբերակը և նշեք նույն application root-ը, URL-ն ու startup file-ը։ Երկուսի համար էլ `app.js`-ը բեռնում է ակտիվ ESM սերվերը։ Օգտագործեք հոսթինգում առկա ինտերֆեյսներից մեկը։ Apache-ի document root-ը պետք է լինի առանձին դատարկ պանակ։ Հավելվածի root-ը, checkout-ը և shared-ը պահեք `public_html`-ից դուրս։ [cPanel Application Manager](https://docs.cpanel.net/cpanel/software/application-manager/) · [Passenger startup և restart](https://docs.cpanel.net/knowledge-base/web-services/how-to-install-a-node.js-application/) · [CloudLinux Node.js Selector](https://docs.cloudlinux.com/cloudlinuxos/cloudlinux_os_components/)

## Առաջին տեղադրում

1. Ստեղծեք դոմենը և վավեր վկայագիրը։ Միացրեք cPanel-ի Force HTTPS Redirect-ը։ Հաստատեք, որ Passenger-ին հասնող վստահելի reverse proxy-ն վերագրում է `X-Forwarded-Proto` և `X-Forwarded-For` վերնագրերը։ Հավելվածն օգտագործում է secure cookie, HSTS և նույն HTTPS origin-ը։
2. **Git Version Control**-ում ավելացրեք մասնավոր պահոցը՝ `git@github.com:RoyalArm001/smarttech-pm.git`, օգտագործելով այս պահոցին կցված read-only deploy key։ Checkout-ը ինքնին հավելվածի root-ը չէ։ Ստորև բերված հրամանները գործարկեք cPanel Terminal/SSH-ից՝ տվյալ հաշվի անունից։

```bash
cd "$HOME/repositories/smarttech-pm"
git fetch origin --tags
git switch --detach v1.1.0
umask 077
APP_DIR="$HOME/apps/smarttech-pm"
mkdir -p "$APP_DIR/shared/data" "$APP_DIR/tmp"
test -f "$APP_DIR/shared/.env" || cp .env.example "$APP_DIR/shared/.env"
test -f "$APP_DIR/app.js" || cp app.js "$APP_DIR/app.js"
```

3. Ընտրեք հոսթինգի Node միջավայրը։ CloudLinux-ի դեպքում ակտիվացրեք **Setup Node.js App**-ում ցուցադրված virtual environment-ը։ Application Manager-ի դեպքում PATH-ում ավելացրեք մատակարարի Node-ի և npm-ի bin պանակը։ Հաստատեք և պահպանեք բացարձակ ճանապարհը cPanel Git hook-ի ու Cron-ի համար։

```bash
node --version
npm --version
node -e "require('node:sqlite')"
command -v node > "$APP_DIR/shared/node.path"
```

4. Մասնավոր `shared/.env` ֆայլում լրացրեք `APP_URL`, `TRUST_PROXY=1`, `ADMIN_EMAIL`, առնվազն 8 նիշով եզակի սկզբնական `ADMIN_PASSWORD` և `SUPER_ADMIN_ID`։ Դատարկ բազայի առաջին ադմինիստրատորի ID-ն 1 է։ Գործող բազայի համար նախ հաստատեք վստահելի ակտիվ ադմինիստրատորի իրական ID-ն։ Super Admin կարգավիճակը կապված է նույն ID-ի և `admin` իրավունքի հետ։ Առաջին մուտքից հետո փոխեք գաղտնաբառը և հեռացրեք սկզբնական գաղտնաբառը ֆայլից։ Բեռնիչն ինքն է սահմանում `NODE_ENV`, `SHARED_DIR`, `DB_PATH`, `APP_ROOT` և `RELEASE_INSTANCE`։ Passenger-ին պորտ տրամադրելու կարիք չկա։
5. Ստեղծեք առանձին `shared/worker.env` ֆայլ։ Լրացրեք `GITHUB_REPOSITORY=RoyalArm001/smarttech-pm` և `GITHUB_TOKEN`՝ հենց այս մասնավոր պահոցի **Contents: Read-only** թույլտվությամբ fine-grained token։ Ֆայլը կարդում է Cron-ի worker-ը։ Վեբ հավելվածի environment-ում այդ արժեքը մի տեղադրեք։ Կիրառեք `chmod 600 "$APP_DIR/shared/.env" "$APP_DIR/shared/worker.env"`։
6. **Գործող v1.0.0 բազա տեղափոխելիս** պլանավորեք գրառումների դադար և կանգնեցրեք հին հավելվածը։ Նոր checkout-ից գործարկեք հետևյալ հրամանը։ Փոխարինեք առաջին փաստարկը հին իրական բազայի ուղով։ Գործիքը ստեղծում է SQLite snapshot, ստուգում է ամբողջականությունը և հրաժարվում է վերագրել գոյություն ունեցող նպատակային ֆայլը։ Հին բազան ու դրա բոլոր կից ֆայլերը պահեք մինչև ընդունման ստուգումը։

```bash
node --input-type=module -e "import {snapshot} from './lib/schema.mjs'; snapshot(process.argv[1],process.argv[2])" /absolute/path/to/old/smarttech.db "$APP_DIR/shared/data/smarttech.db"
```

7. Գրանցեք Passenger հավելվածը վերոնշյալ root-ով և domain-ով։ Checkout-ում կատարեք `bash scripts/deploy.sh` կամ cPanel-ի **Deploy HEAD Commit** գործողությունը։ `.cpanel.yml`-ը կանչում է նույն script-ը։ Առաջին տեղադրումը բեռնում է վերջին **հրապարակված stable GitHub Release**-ը։ Սովորական branch push-ը սերվերին չի ակտիվացնում։ Տեղադրման ընթացքում worker-ը ստեղծում է առաջին schema-ն կամ թարմացնում է փոխանցված v1 բազան։
8. Գործարկեք `bash scripts/healthcheck.sh`։ Բացեք HTTPS հասցեն, մուտք գործեք և ստուգեք թիմը, նախագծերը, առաջադրանքներն ու «Обновления системы» բաժինը։ Եթե հին տեղադրումից գաղթել եք, վերահաստատեք աշխատակիցների ու նախագծերի քանակը մինչև նոր գրառումներ ընդունելը։
9. **Cron Jobs**-ում ավելացրեք հետևյալ առաջադրանքը և ընտրեք հոսթինգի թույլատրած նվազագույն պարբերականությունը։ Օգտագործեք հաշվի իրական absolute path-ը, եթե պանելը չի ընդլայնում `$HOME`-ը։

```cron
* * * * * /bin/bash "$HOME/repositories/smarttech-pm/scripts/cron.sh" >> "$HOME/apps/smarttech-pm/shared/cron.log" 2>&1
```

Եթե այլ application root եք ընտրել, նույն `SMARTTECH_ROOT` absolute path-ը փոխանցեք shell հրամաններին, Git deployment task-ին և Cron-ին։ Պետք են Bash, npm, աշխատող Passenger restart, writable տեղական սկավառակ, outbound HTTPS դեպի GitHub-ի API/asset ծառայություններ ու հավելվածի սեփական դոմեն։ Սովորական cPanel հաշիվը բավարար է։

## Թարմացում և հետադարձ

Super Admin-ի «Обновления системы» բաժնում նախ սեղմեք «Проверить обновления», կարդացեք տարբերակը, ամսաթիվն ու release notes-ը, ապա ընտրեք «Установить обновление»։ Ստուգումից հետո release-ի փոփոխվելու դեպքում պահանջվում է նոր ստուգում։ Cron-ը ընդունում է միայն check, backup, install, rollback գործողությունները։ Ամսաթվերը և կատարողը պահպանվում են `shared/operations.db`-ում։ Կառավարման նույն գործողությունները SSH-ից հասանելի են `scripts/check.sh`, `backup.sh`, `update.sh`, `rollback.sh` և `healthcheck.sh` գործիքներով։

Worker-ը ստուգում է GitHub-ի SHA-256 digest-ը, package/lock տարբերակները, Node-ի և schema-ի համատեղելիությունը, պատրաստում և ստուգում է բազայի պատճենը, պահպանում է նախորդ թողարկումը և unpack է անում նոր release առանձին UUID պանակում։ Այնտեղ կատարում է engine-strict `npm ci`, build, transaction-ով migration, ապա ատոմային փոխարինում է `active.json`-ը և գրում `tmp/restart.txt`։ HTTPS health check-ը պահանջում է ակտիվ թողարկման կոնկրետ ID-ն ու սպասվող տարբերակը։ Անհաջող ակտիվացումից կամ worker-ի ընդհատումից հետո նախորդ աշխատունակ կոդը վերաակտիվացվում է՝ ստուգելով DB schema-ն։ Հաստատված snapshot-ները պահպանվում են `shared/backups`-ում։ Հետադարձը շարունակում է օգտագործել նույն բազան՝ վերջին գրառումներով։

Առաջին տեղադրման ժամանակ նախորդ կառավարվող թողարկում դեռ չկա։ Այդ պահին fallback-ը հին առանձին տեղադրումն է կամ առաջին տեղադրման սխալը շտկելն ու կրկնելը։ Անհամատեղելի schema-ով թարմացումը մերժվում է մինչև migration-ը։ Schema-ի հետադարձ անհամատեղելի փոփոխության համար թողարկեք միջանկյալ՝ երկու schema-ներն էլ կարդացող տարբերակ։ Վթարից հետո նոր գրառումները ստուգելու և բազայի վերականգնումը հաստատելու պատասխանատվությունը մնում է օպերատորին։ Պարբերաբար ապահովեք ամբողջ `shared/`-ի առանձին, սահմանափակ հասանելիությամբ server backup՝ փաստաթղթերը, ֆայլերը, կարգավորումները և պատմությունը ներառելու համար։

## Նոր release և mobile տարբերակ

Փոխեք server-ի `package.json`, root lockfile, `version.json` և `CHANGELOG.md`։ Կատարեք `npm ci`, `npm run build`, `npm test`, `npm ci --prefix mobile`, `npm --prefix mobile run build`։ Ապա կատարեք commit, push և annotated `vMAJOR.MINOR.PATCH` tag։ GitHub Actions-ը թողարկում է stable Release՝ `smarttech-pm.json` asset-ով, երբ անցնում են երկու Node և mobile ստուգումները։ Worker-ը ստուգում է GitHub-ի հաշվարկած digest-ը։ cPanel-ի deployment controller-ի փոփոխությունների դեպքում առանձին թարմացրեք վստահված checkout-ը նոր փորձարկված tag-ին։ [GitHub Releases API](https://docs.github.com/en/rest/releases/releases)

Mobile կոդը `mobile/`-ում է։ `npm ci`-ից հետո `npm start`-ը բացում է Expo-ն։ Օգտագործողը մուտքագրում է կազմակերպության HTTPS հասցեն կամ build-ի պահին սահմանվում է `EXPO_PUBLIC_APP_URL`։ Android/iOS-ը օգտվում են `/api/v1`-ից և պահում session token-ը SecureStore-ում։ Տարբերակի ստուգումը հրապարակային է՝ `GET /api/v1/mobile/version?platform=ios&version=1.0.0`։ Native build-ի համար օգտագործեք `npm run prebuild:native -- --platform android` կամ macOS-ում `--platform ios`, ապա համապատասխանաբար Gradle կամ Xcode։ EAS-ի production պրոֆիլը ևս ամրագրում է համապատասխան native template-ը։

Store-ի release-ի համար հաստատեք կազմակերպության bundle/application ID-ները, ավելացրեք signing credentials ձեր build համակարգում և բարձրացրեք build համարը։ Հրապարակումից հետո լրացրեք `ANDROID_STORE_URL` կամ `IOS_STORE_URL` և հաջորդ server release-ի `version.json`-ում բարձրացրեք `mobile.<platform>.latest`-ը։ Հին բինարների աջակցությունն ավարտելիս բարձրացրեք `minimum`-ը։ Հավելվածը ցույց է տալիս ծանուցում և բացում է Google Play-ը կամ App Store-ը։ [Expo SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/) · [Store build](https://docs.expo.dev/build/setup/)
