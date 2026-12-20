# SmartTech PM — Վերջնական Ամփոփիչ Աուդիտի և `v1.8.4` Թողարկման Հաշվետվություն

- **Ամսաթիվ՝** 2026-12-14
- **Ընթացիկ հրապարակված տարբերակ / Թեգ՝** [`v1.8.4`](https://github.com/RoyalArm001/smarttech-pm/releases/tag/v1.8.4)
- **Թեգի commit SHA՝** `345c82c054c6f33d2ca086b184e75595b4cdecd5` (`refs/tags/v1.8.4` -> `ae82c9f632d126dd39a94b860d2e708b1612ba57`)
- **Նախորդ պահպանված ռելիզներ՝** `v1.8.3` (`beb0f4be4a91499c0ad9f26c1d29f2198d6d00b1`), `v1.8.2` (`c2bb636037a906c50b584ce1bdaa2b38b4709d45`) — անձեռնմխելի
- **Կենդանի տվյալների բազայի շարժիչ և սխեմա՝** Միայն MySQL / MariaDB, սխեմա `016` (համատեղելի `11..16`, անվտանգ downgrade `10..15`), SQLite-ը՝ բացառապես գաղտնագրված backup/recovery ձևաչափ

---

## 1. Աուդիտի և զարգացման առաջընթացը (50 չափանիշներով)

| Փուլ / Տարբերակ | Հաստատված (`V`) | Մասնակի (`P`) | Թերի/Բաց (`D`) | Չստուգված (`U`) | Ընդհանուր պատրաստվածություն |
|---|---:|---:|---:|---:|---:|
| Սկզբնական աուդիտ (2026-12-13) | 24 | — | — | — | **48%** |
| Համեմատական աուդիտ (`1.8.1` @ `5ce9e5f`) | 26 | 4 | 14 | 6 | **52%** |
| `v1.8.1` Phase 1 Quick Fixes (`9e9b942`) | 30 | — | — | — | **60%** |
| `v1.8.1` Phase 2 Integrity & Stability (`996fc10e`) | 39 | — | — | — | **78%** |
| `v1.8.1` Phase 3 Final Corrections (`df7d32f0`) | 47 | 0 | 0 | 3 | **94%** |
| `v1.8.2` Soak + PWA (`c2bb6360`) | 48 | 1 | 0 | 1 | **96%** |
| **`v1.8.4` (`345c82c0`) — Ավարտական թողարկում** | **48** | **1** (`R35`) | **0** | **1** (`R30`) | **96% (+48 տոկոսային կետ, 0 կոդային բաց)** |

> **Կարևոր տարբերակում.** Ծրագրային ապահովման, տվյալների ամբողջականության, անվտանգության, ավտոմատ թարմացման (`v1.7.9 -> v1.8.4`), rollback-ի և փաստաթղթավորման մասով **բոլոր 100% իրականացվող և ավտոմատ ստուգվող պահանջները փակված են (`D = 0`)**։ Մնացած միակ 2 կետերը (`R30` և `R35`-ի ֆիզիկական սարքային մասը) պայմանավորված են բացառապես արտաքին կորպորատիվ հավատարմագրերով ու ֆիզիկական սարքավորմամբ։

---

## 2. Բոլոր հայտնաբերված խնդիրների (`C`, `H`, `M`, `L`, `N`) փակման ամփոփում

| Կարգ / ID | Առարկա | Վիճակը `v1.8.4`-ում | Հիմնական ֆայլեր և ապացույց |
|---|---|---|---|
| **C01** | Email փոփոխության ժամանակ activation/reset token-ների անվավերացում | **FIXED** | `src/auth.mjs`, `src/routes.mjs` (`tests/external-security.test.mjs`, MySQL CI) |
| **C02** | MySQL տրանզակցիայի ամբողջականություն կապի խափանման ժամանակ | **FIXED** | `src/mysql-db.mjs` (`tests/user-deletion.test.mjs`, MySQL CI) |
| **H01** | `DATA_ENCRYPTION_KEY` ստուգում բոլոր գաղտնագրված աղյուսակների վրա | **FIXED** | `src/key-validation.mjs`, `src/setup.mjs` (`tests/external-security.test.mjs`) |
| **H02** | `[DECRYPT_ERROR]` պաշտպանություն և անվնաս մասնակի թարմացում | **FIXED** | `src/routes.mjs`, `public/app.js` (`welcome-email-and-profiles.test.mjs`) |
| **H03 / H04** | Ինքնաբավ միաֆայլ encrypted backup (`STBK1`) ներառյալ կցորդների ֆայլերը | **FIXED** | `src/backup.mjs`, `src/sqlite-backup.mjs` (`tests/external-security.test.mjs`) |
| **H05** | Դրական `verified === true` ստուգում retention/շաբաթական backup-ում | **FIXED** | `src/backup.mjs`, `src/storage.mjs` (`tests/external-security.test.mjs`) |
| **H06** | Ստորագրված ռելիզի ստուգում և boot fallback պաշտպանություն `app.js`-ում | **FIXED** | `app.js`, `lib/recovery.mjs` (`tests/external-security.test.mjs`) |
| **H07** | Առողջության ստուգման միասնական արձանագրություն (`evaluateHealthResponse`) | **FIXED** | `lib/health-protocol.mjs`, `scripts/doctor.mjs`, `lib/autoupdate.mjs` |
| **H08** | Ոչ պարտադիր `SMTP_*` սխալների հանդուրժում boot/migrate/backup-ում | **FIXED** | `src/config.mjs`, `scripts/migrate.mjs`, `lib/deployment.mjs` (`lenientSmtp: true`) |
| **H09** | Ավարտված/արխիվացված առաջադրանքների վերաբացման RBAC պաշտպանություն | **FIXED** | `src/routes.mjs` (MySQL CI API թեստ) |
| **H10** | Node 22/24 Argon2id/scrypt2 գաղտնաբառի համատեղելիության պաշտպանություն | **FIXED** | `src/crypto.mjs`, `lib/deployment.mjs` (`tests/external-security.test.mjs`) |
| **M03** | Աշխատող invite-ի պահպանում SMTP resend ձախողման ժամանակ | **FIXED** | `src/auth.mjs`, `src/routes.mjs` (`welcome-email-and-profiles.test.mjs`) |
| **M04** | V2 audit hash-շղթա (`userAgent` կապմամբ) և խափանման էսկալացիա | **FIXED** | `src/audit-integrity.mjs`, `src/routes.mjs` (`tests/external-security.test.mjs`) |
| **M05 / Install Fix** | SHA-256 միգրացիոն մատյանի ստուգում՝ պատմական `v1.7.8`/`v1.4.x` նորմալացմամբ | **FIXED** | `src/mysql-schema.mjs`, `scripts/migrate.mjs` (`tests/mariadb-upgrade-ci.mjs`) |
| **M06** | Discussion ֆայլերի հասանելիության ստուգում բոլոր կապված նախագծերով | **FIXED** | `src/storage.mjs` (`tests/external-security.test.mjs`, `project-discussions.test.mjs`) |
| **M07** | Ծանուցումների deduplication և ձախողման retry/տեղեկացում | **FIXED** | `src/routes.mjs`, `public/app.js` |
| **M08** | Նույնանուն աշխատակիցների `@mention` տարբերակում ID-ով | **FIXED** | `src/mentions.mjs`, `public/app.js` (`tests/external-security.test.mjs`) |
| **M10** | Աշխատակցի ջնջման MySQL/HTTP regression թեստեր + rollback | **FIXED** | `src/user-deletion.mjs`, `tests/user-deletion.test.mjs` |
| **M11** | Ամբողջական `hy`/`ru`/`en` տեղայնացում և Native Expo Push (`mobile`) | **FIXED** | `mobile/i18n.mjs`, `mobile/App.js`, `src/i18n-server.mjs` (`mobile` CI + `phase3-stability`) |
| **L01** | Ամբողջ աղյուսակով SQL Security Dashboard ագրեգացիա և արտահանում | **FIXED** | `src/routes.mjs`, `public/app.js` |
| **L02** | `README.md`, `CHANGELOG.md`, `docs/AI-PROMPTS.md`, `docs/audit/` թարմացում | **FIXED** | Բոլոր փաստաթղթերը համահունչ են `v1.8.4`-ին և պահպանում են հեղինակներին |
| **N01–N05** | Doctor, զրոյական ավելորդ downtime, Setup Mode, Single Route, Preview & SW | **FIXED** | `lib/maintenance.mjs`, `public/maintenance.js`, `public/file-preview.js`, `public/sw.js` |
| **Install Self-Update** | `v1.7.9 -> v1.8.4` (`Invalid release file` + 120s legacy `probe` + կարանտին + redact) | **FIXED** | `lib/release.mjs`, `src/http.mjs`, `src/routes.mjs`, `lib/deployment.mjs`, `lib/autoupdate.mjs` |

---

## 3. Առաջին 50 չափանիշների (`R01–R50`) կարգավիճակը `v1.8.4`-ում

1. **Frontend/Backend (`R01–R05`)՝ 5/5 (100%)** — CRUD (`R01`), Duplicate Task (`R02`), արխիվի/վերաբացման արգելք (`R03`), ներքին PDF.js/նկար preview (`R04`), Priority+Search+Status ֆիլտրում (`R05`)։
2. **Տվյալների բազա (`R06–R10`)՝ 5/5 (100%)** — MySQL/MariaDB միակ live ԲԴ (`R06`), SQLite համադրում (`R07`), `v1.0.0..v1.7.9 -> 016` արդիացում (`R08`), տրանզակցիոն rollback (`R09`), պատմական + կանոնական SHA-256 մատյան (`R10`)։
3. **Անվտանգություն (`R11–R15`)՝ 5/5 (100%)** — MFA/Session (`R11`), RBAC/IDOR (`R12`), email-կապված token-ներ (`R13`), `DATA_ENCRYPTION_KEY` լիարժեք ստուգում (`R14`), V2 audit hash-շղթա (`R15`)։
4. **Աշխատակցի ջնջում (`R16–R20`)՝ 5/5 (100%)** — Պաշտպանված հաշիվներ (`R16`), հաստատում (`R17`), soft delete + session revocation (`R18`), վերանշանակում (`R19`), պատմության պահպանում (`R20`)։
5. **SMTP և ծանուցումներ (`R21–R25`)՝ 5/5 (100%)** — HY/RU/EN նամակներ (`R21`), բացակա SMTP գաղտնաբառ (`R22`), ոչ պարտադիր SMTP սխալների մեկուսացում (`R23`), resend-ի անվտանգություն (`R24`), deduplication/հետաձգված ծանուցումներ (`R25`)։
6. **Ինտեգրումներ (`R26–R30`)՝ 4/5 (80%, `U=1`)** — OAuth/mock (`R26`), SSRF պաշտպանություն (`R27`), ֆիզիկական պահեստի ներմուծում (`R28`), խափանման մեկուսացում (`R29`), արձանագրված սահմանափակում՝ `R30` իրական կորպորատիվ Google Drive / Nextcloud / SMTP հավատարմագրեր։
7. **Desktop / Mobile / PWA (`R31–R35`)՝ 4/5 + 1 մասնակի (`80% V, 1 P`)** — Desktop (`R31`), Mobile viewport (`R32`), Android/iOS Expo build (`R33`), PDF.js viewer (`R34`), PWA standalone + SW + VAPID Playwright ստուգում (`R35` ծրագրային ու browser մակարդակով անցել է; մնում է միայն ֆիզիկական Android/iOS սարքի վրա Expo Push-ի ընդունումը)։
8. **Backup / Recovery / Update (`R36–R40`)՝ 5/5 (100%)** — Encrypted snapshot (`R36`), SHA-256 + `STBK1` ինքնաբավ արտահանում (`R37–R38`), verified retention (`R39`), կենդանի `v1.7.9 -> v1.8.4` թարմացում + կարանտին + ավտոմատ rollback առանց 30/60s հապաղման (`R40`)։
9. **Performance / Hosting (`R41–R45`)՝ 5/5 (100%)** — Կայուն SQL հարցումներ (`R41`), Apache + Phusion Passenger (`R42`), `v1.7.9` health + signed probe (`R43`), Argon2 runtime safeguard (`R44`), `1000+` առաջադրանքների load soak և 40 զուգահեռ Passenger հարցումների թեստ (`R45`)։
10. **Որակ / Լեզուներ / Փաստաթղթեր (`R46–R50`)՝ 5/5 (100%)** — HY/RU/EN web (`R46`), `1.8.4` տարբերակ և README/CHANGELOG/AI-PROMPTS (`R47`), native HY/RU/EN (`R48`), recipient-localized ծանուցումներ (`R49`), regression + CI + downloaded release SHA-256 ստուգում (`R50`)։

---

## 4. `v1.8.4` Հրապարակման և CI Ստուգման Ապացույցներ

- **GitHub Actions CI ([Run 49348231579](https://github.com/RoyalArm001/smarttech-pm/actions/runs/49348231579))՝ 9/9 SUCCESS**
  - `server (22)`, `server (22.13.0)`, `server (22.23.5)`, `server (24)` — **104/104 PASS** (`0 fail`, `0 skipped`, `111` ֆայլ `smarttech-pm.json`)
  - `hosting` — MySQL 8.4 + **`10.11.20-MariaDB-ubu2204`** + Apache2 + Phusion Passenger՝ իրական `v1.7.9` `inspect()`, `runWorker179('install')`, `quickHealthProbe`, `pre_update` backup, բիզնես տվյալների պահպանում, կարանտին և ավտոմատ rollback — **PASS**
  - `mysql-staging` — Python migration + Node `mysql-dual-ci.mjs` (`1/1 PASS`) — **PASS**
  - `browser` — Բոլոր 8 Playwright սցենարները (ներառյալ `browser-file-preview.mjs` և `browser-pwa.mjs`) — **PASS**
  - `mobile` — Expo Android/iOS bundle export — **PASS**
  - `publish` — **PASS** ([Release v1.8.4](https://github.com/RoyalArm001/smarttech-pm/releases/tag/v1.8.4))
- **Անկախ ներբեռնված ակտիվների ստուգում՝**
  - `smarttech-pm.json` SHA-256 = `44a330c5c8b695684c9b698ea06641616de4e46bf2eee7f0a3199d52d897d30d` (ճշգրիտ համընկնում `SHA256SUMS.txt`-ի հետ)
  - `INSPECT_184_OK: 1.8.4 files: 111` և `LIVE_V179_INSPECT_OK: 1.8.4 files: 111`

---

## 5. Մնացած արտաքին միջավայրային կետեր (ոչ կոդային բացեր)

1. **`R30` (Իրական արտաքին հաշիվներ)՝** Google Drive OAuth, Nextcloud և իրական կորպորատիվ SMTP հաշիվների փորձարկում live արտադրական հավատարմագրերով (թեստային միջավայրում հավաստագրերը դիտավորյալ չեն պահվում անվտանգության նկատառումներով)։
2. **`R35` (Ֆիզիկական սարքավորում)՝** Ֆիզիկական Android / iOS հեռախոսի վրա իրական `ExpoPushToken`-ի գրանցում և APNs/FCM push ստացման հաստատում (Expo bundle-ը և backend/Web Push path-ը լիարժեք ստուգված են)։
