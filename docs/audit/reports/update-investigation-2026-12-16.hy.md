# Թարմացումների հետազոտություն — 2026-12-16

## Հաստատված production վիճակ

| Չափանիշ | Դիտարկված արդյունք |
|---|---|
| Ակտիվ հավելված | **v1.10.2**՝ production Update Center-ից |
| Node.js | **v22.24.0**՝ նույն էջից |
| ՏԲ սխեմա | **019**՝ նույն էջից |
| cPanel Git checkout | `main`, `6f7ec25`, վերջին tag՝ `v1.10.3` |
| GitHub-ի վերջին թողարկումը հետազոտության սկզբում | **v1.10.3**, `5977a618765c154aef2c85c701478354ce6697f1` |
| Հանրային health | `200`, `{"ok":true,"status":"healthy"}` |
| Վերջին install-ի խափանում | 22:09:06՝ `fetch failed`, ներբեռնման փուլ |
| Առանձին Git sync խափանում | 22:20:16՝ `Could not resolve host` |
| Հետագա sync | 22:59:28՝ v1.10.3-ը բաց է թողնվել quarantine-ի պատճառով |

Ժամերը՝ Asia/Yerevan։ Տվյալները ստացվել են գոյություն ունեցող մուտքով էջի ընթերցումից և հանրային GitHub API-ից։ SSH/cPanel հրամաններ չեն գործարկվել։ Օգտագործողի հետագա հստակ սահմանափակմամբ աշխատանքը շարունակվել է միայն Git-ով՝ առանց production-ում ձեռքով փոփոխության։

## Պատճառները

1. **Վերջին խափանումը backup CHECK-ը չէ։** Install-ը վերադարձրել է ընդհանուր `fetch failed`, իսկ հաջորդ Git գործողությունը՝ DNS լուծման սխալ։ Հին կոդը չի պահել install-ի nested error-ը, ուստի այդ կոնկրետ fetch-ի DNS/timeout/TLS պատճառը վերջնականորեն տարբերակել հնարավոր չէ։
2. **Ցանցային խափանումը սխալմամբ quarantine էր դարձնում թողարկումը։** Հետագա ավտոմատ sync-ը արդեն հասանելի թողարկումը չէր փորձում տեղադրել։
3. **Հին worker-ի import-ները պահպանվում էին գործընթացում։** Update Center-ը նախընտրում էր ակտիվ թողարկման worker-ը, իսկ Git sync-ից հետո նույն գործընթացը շարունակում էր արդեն ներմուծված `createEncryptedBackup`-ով։ Repository-ի թարմացումը չի փոխում Node-ի հիշողության ESM մոդուլները։ Այդ պատճառով Terminal-ից նոր կոդով հաջող backup-ը չէր ապացուցում ավտոմատ հին worker-ի համատեղելիությունը։
4. **Repository-ի և ակտիվ տարբերակի շփոթում։** Git-ից աշխատող worker-ի `statusOf()`-ը կարող էր նոր repository-ի տարբերակը ներկայացնել որպես տեղադրված և սխալ որոշել, որ թարմացում չկա։

## Կատարված ուղղումները

- `lib/release.mjs`, `lib/update-errors.mjs`՝ սահմանափակ ցանցային կրկնափորձեր, ներառյալ ներբեռնման մարմնի ընդհատումը, DNS/timeout կոդերի անվտանգ արտածում, HTTP cooldown-ի պահպանում։ TLS և SHA-256 ստուգումները չեն թուլացվել։
- `lib/autoupdate.mjs`՝ ժամանակավոր ներբեռնման սխալները և հին կոնկրետ `fetch failed` գրառումները չեն արգելափակում թողարկումը մշտապես։ Backup/build/migration/integrity խափանումների quarantine-ը պահպանված է։ Տարբերակը որոշվում է ակտիվ pointer-ից։
- `lib/deployment.mjs`, `scripts/backup.mjs`՝ նոր թարմացումների backup-ը գործարկվում է ստուգված target release-ի առանձին Node գործընթացով։ Միգրացիայից առաջ պահանջվում են հաջող encrypted backup և անկախ վերստուգում։ Գրանցվում են worker/backup տարբերակները և ձախողման փուլը։
- Նոր թեստերը օգտագործում են իրական `v1.10.2` tag-ի կոդը, ոչ միայն վերանվանված ներկայիս կոդ։

Պատմական migrations-ը, encryption key-երը, Nextcloud/Google Drive/Claude MCP-ի կոդը և աշխատակիցների/նախագծերի/առաջադրանքների գործառույթները չեն փոփոխվել։ Schema՝ **019**, նոր dependency՝ **չկա**։

## Ստուգումներ

- Տեղական միջավայր՝ Windows, Node **24.19.0**, մեկուսացված MariaDB **11.4.14**, սինթետիկ տվյալներ։ Սա իրական CloudLinux/Passenger production-ի ամբողջական կրկնօրինակը չէ։
- Սկզբնական targeted run՝ **8 հաջող, 0 ձախողված, 1 Windows shell skip**։ Ստուգված են v1.10.2-ից upgrade, encrypted backup, audit hash chain, encrypted Nextcloud secret-ի անփոփոխություն, activation, crash recovery, rollback և restore։
- Ցանցային/տարբերակների թեստեր՝ **6/6**։
- `npm run build`, `npm run release`՝ հաջող։
- Ամբողջ regression հավաքածուի, վերջնական commit-ի, CI-ի և հրապարակման արդյունքները գրանցվում են [աշխատանքային մատյանում](worklogs/codex-2026-12-16-update-investigation.md) և վերջնական հաղորդագրությունում։

## Չհաստատված մասերը

- Սերվերի disk/inode/quota, filesystem ownership/permissions, LVE սահմանափակումներ, իրական MariaDB տարբերակ/կապի մանրամասներ, Passenger mapping, OS DNS resolver, մնացորդային գործընթացներ և locks։
- Production-ում նոր թողարկման ակտիվացումը։ GitHub-ի հաջող release-ը այդ արդյունքի ապացույց չէ։
- Անընդհատ չաշխատող hosting DNS-ը հավելվածի retry-ով չի վերանորոգվում։
- Շատ հին worker-ը չի ստանում նոր pre-backup վարքագիծ պարզապես release հրապարակելուց։ Ներկայում production-ում հաստատված v1.10.2-ն արդեն ունի CHECK compatibility շտկումը, և նրա իրական worker-ով անցումն առանձին ստուգված է։ Ավելի հին, կոնկրետ անհամատեղելի տվյալներով installation-ների համար լրիվ ավտոմատ առաջին անցումը երաշխավորված չէ։

## Բացակայող սերվերային ապացույցի read-only հրամաններ

Սրանք այս առաջադրանքում **չեն գործարկվել** և սովորական թարմացման պարտադիր ձեռքով քայլեր չեն։ Դրանք նախատեսված են ապագա թույլատրված hosting ախտորոշման համար․

```bash
APP_ROOT="$HOME/employees-app"
REPO="$HOME/repositories/smarttech-pm"
SMARTTECH_ROOT="$APP_ROOT" bash "$REPO/scripts/doctor.sh"
git -C "$REPO" status --short
git -C "$REPO" log -1 --format='%H %s'
df -h "$APP_ROOT"
df -i "$APP_ROOT"
ulimit -a
id
stat -c '%U:%G %a %n' "$APP_ROOT" "$APP_ROOT/shared" "$APP_ROOT/releases" "$APP_ROOT/shared/.env"
ps -u "$(id -un)" -o pid,ppid,etime,comm
getent ahosts api.github.com
getent ahosts github.com
```

Չարտածել `.env`-ի պարունակությունը, token-ները կամ գործընթացների ամբողջ environment-ը։ cPanel/LVE և Passenger provider-managed սահմանափակումների վերջնական ապացույցը պահանջում է hosting-ի համապատասխան կարգավորումների հասանելիություն։
