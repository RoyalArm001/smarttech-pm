# SmartTech PM — `v1.8.5` Թողարկման Ամփոփիչ Հաշվետվություն

- **Ամսաթիվ՝** 2026-12-15
- **Թիրախային տարբերակ / Թեգ՝** `v1.8.5` (`1.8.5`)
- **Նախորդ պահպանված ռելիզներ՝** `v1.8.4` (`345c82c054c6f33d2ca086b184e75595b4cdecd5`), `v1.8.3`, `v1.8.2`, `v1.7.9`
- **Կենդանի տվյալների բազա՝** Միայն MySQL / MariaDB, սխեմա `016` (SQLite-ը՝ բացառապես գաղտնագրված backup/recovery ձևաչափ)

---

## 1. Կատարված համախմբում և լրացումներ (`v1.8.4 -> v1.8.5`)

1. **Nextcloud աշխատակիցների նախնական կարգավորում և ավտոմատ միացում (`src/integrations-routes.mjs`, `public/app.js`, `public/integrations.js`):**
   - Super Admin-ի համար ավելացվել է `Логин Nextcloud` + `Пароль Nextcloud` դաշտերը թե՛ **նոր աշխատակից ստեղծելիս**, թե՛ **խմբագրելիս**, ինչպես նաև **«Доступ сотрудников к Nextcloud»** միասնական աղյուսակը (`GET /api/admin/integrations/nextcloud/users`, `POST /api/admin/integrations/nextcloud/users/:id/verify`, «Проверить все»)։
   - Նախապես մուտքագրված լոգինն ու գաղտնաբառը **միշտ գաղտնագրվում (`enc:v1:`) և պահվում են `user_integrations`-ում** նույնիսկ եթե տվյալ պահին Nextcloud-ը վերադարձնում է `401`/`403`/`429`/`503`։
   - Երբ աշխատակիցը բացում է Չատը (`GET /api/chat/talk/rooms`), պահված `admin_preconfigured` տվյալներով համակարգը ավտոմատ ստուգում և ակտիվացնում է միացումը, իսկ եթե Nextcloud-ը պահանջում է մուտք/հաստատում (`needs_reauth`), ցուցադրվում է հստակ ուղղորդում և Login Flow v2 կոճակ։

2. **Օգնության կենտրոնից խնդրի հաղորդում Super Admin-ներին (`public/support.js`, `src/support-routes.mjs`, `src/mail.mjs`):**
   - Ավելացվել է վավերացված `hy`/`ru`/`en` հաղորդման ձև (մինչև 3 PNG/JPEG/WebP նկար, 1 ՄԲ), որը SMTP-ով ուղարկվում է միայն ակտիվ Super Admin-ներին՝ առանց ստացողների հասցեները բացահայտելու։

3. **`R30` / `R35` լրացումներ (`src/integrations-routes.mjs`, `src/routes.mjs`, `src/i18n-server.mjs`, `public/app.js`, `mobile/`):**
   - Ավելացվել են `GET /api/admin/integrations/diagnostics`, `POST /api/admin/integrations/self-test`, PWA standalone տեղադրման/Service Worker ցուցիչները, `GET /api/push/status` և տեղայնացված `POST /api/push/mobile/test` (Web + Expo mobile)։

4. **Ֆայլերի դիտում, `data-no-translate` և `hy`/`ru`/`en` լիարժեք թարգմանական համադրում (`public/i18n.js`, `public/file-preview.js`, `public/app.css`, `tests/i18n-ui.test.mjs`):**
   - Ուղղվել է `['Բ', 'B', 'Բ']` բայթային բանալու սխալը, մաքրվել են trim-ից հետո կրկնվող բանալիները, ավելացվել են ~80 բացակայող թարգմանություններ (ներառյալ Delete Employee, `H02`, `maintenance.js`, `integrations.js`), պաշտպանվել են ֆայլերի անուններն ու նեղ/landscape դիտումը, և ավելացվել է բառարանի ավտոմատ լրիվության թեստ։

---

## 2. Բրաուզերի console-ի հաղորդագրությունների ախտորոշում

1. **`Unchecked runtime.lastError: Could not establish connection. Receiving end does not exist.` (`/#system:1`, `/#users:1`):**
   - SmartTech PM-ի կոդում `chrome.runtime` / `runtime.lastError` չկա (0 համընկնում)։ Սա գեներացվում է օգտատիրոջ Chrome դիտարկիչում տեղադրված **բրաուզերի ընդլայնումների (browser extensions)** կողմից SPA hash փոփոխությունների ժամանակ։
2. **`maintenance:1` / `/api/v1/state:1 Failed to load resource: net::ERR_NETWORK_CHANGED`:**
   - Chromium-ի ցանցային մակարդակի ընդհատում է, երբ դիտարկիչի/օպերացիոն համակարգի ցանցային ինտերֆեյսը (Wi-Fi/VPN/IP) կամ սերվերի restart-ը վերամիանում է ընթացիկ `fetch()` հարցման պահին։ `public/maintenance.js`-ը և հավելվածը բռնում են այս բացառությունը և ավտոմատ վերականգնում polling-ը։

---

## 3. Մնացած արտաքին/սարքային սահմանափակումները (կախված live միջավայրից)

- **`R30` (Իրական արտաքին հավատարմագրեր)՝** իրական կորպորատիվ Google Drive, Nextcloud (ներառյալ brute-force IP whitelist-ի կիրառումը `smartcloud`-ի վրա `bebest.am`-ի IP-ի համար) և իրական SMTP առաքում՝ արտադրական կամ թեստային կենդանի հաշիվներով։
- **`R35` (Ֆիզիկական սարք)՝** իրական Android / iOS հեռախոսի վրա `ExpoPushToken`-ի գրանցում և APNs/FCM push-ի ընդունում։
