# SmartTech PM — Claude AI Setup Guide (HY / RU / EN)

## Հայերեն (Armenian)
1. Համոզվեք, որ ձեր SmartTech PM հաշվում միացված է **երկփուլ վավերացումը (2FA / TOTP)** (`Կարգավորումներ → Պրոֆիլ և 2FA`)։
2. Բացեք **Claude Web** կամ **Claude Mobile** → **Settings → Connectors / Integrations → Add Custom Connector**։
3. Մուտքագրեք MCP սերվերի հասցեն՝ `https://bebest.am/mcp`։
4. Սեղմեք **Connect**։ Կբացվի SmartTech PM-ի պաշտոնական OAuth 2.1 էջը։
5. Մուտքագրեք ձեր էլ․ փոստը, գաղտնաբառը և 6-նիշ **2FA (TOTP)** կոդը։
6. Ընտրեք իրավունքները (լռելյայն ընտրված է միայն ընթերցման `pm.read`-ը․ անհրաժեշտության դեպքում ավելացրեք `pm.write` և `chat.read`) և սեղմեք **Թույլատրել**։
7. Միացումը ցանկացած պահի կարող եք անջատել `Կարգավորումներ → Ինտեգրացիաներ → Claude AI / MCP` բաժնից։

## Русский (Russian)
1. Убедитесь, что в вашем аккаунте SmartTech PM включена **двухфакторная аутентификация (2FA / TOTP)** (`Настройки → Профиль и 2FA`).
2. Откройте **Claude Web** или **Claude Mobile** → **Settings → Connectors → Add Custom Connector**.
3. Укажите URL MCP-сервера: `https://bebest.am/mcp`.
4. Нажмите **Connect** — откроется защищённая страница авторизации SmartTech PM (OAuth 2.1 + PKCE S256).
5. Введите email, пароль и 6-значный код **2FA (TOTP)**.
6. Выберите права (`pm.read` выбран по умолчанию; при необходимости отметьте `pm.write` и `chat.read`) и подтвердите доступ.
7. Для **Claude Code** (если Super Admin включил персональные токены) создайте токен в `Настройки → Интеграции → Claude AI / MCP` с подтверждением 2FA и передайте его в заголовке `Authorization: Bearer <token>`.

## English
1. Ensure **2FA (TOTP)** is enabled on your SmartTech PM account (`Settings → Profile & 2FA`).
2. Open **Claude Web** or **Claude Mobile** → **Settings → Connectors → Add Custom Connector**.
3. Enter the MCP Server URL: `https://bebest.am/mcp`.
4. Click **Connect** to open SmartTech PM's OAuth 2.1 + PKCE S256 consent screen.
5. Sign in with your email, password, and 6-digit **2FA (TOTP)** code.
6. Confirm scopes (`pm.read` is selected by default; optionally enable `pm.write` and `chat.read`).
7. Manage or revoke active connections at any time in `Settings → Integrations → Claude AI / MCP`.
