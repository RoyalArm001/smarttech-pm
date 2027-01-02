# Smart Tech PM

<p align="center">
  <a href="https://bebest.am">
    <img src="public/logo.svg" alt="Smart Tech PM" width="96" height="96">
  </a>
</p>

<p align="center">
  <strong>Корпоративная система управления проектами, задачами, сотрудниками и файлами</strong>
</p>

<p align="center">
  <a href="https://github.com/RoyalArm001/smarttech-pm/releases/tag/v2.8">
    <img alt="Release" src="https://img.shields.io/badge/release-v2.8-2f81f7?style=for-the-badge">
  </a>
  <img alt="Source Version" src="https://img.shields.io/badge/source-2.8-1f6feb?style=for-the-badge">
  <a href="https://github.com/RoyalArm001/smarttech-pm/actions/workflows/ci.yml">
    <img alt="CI" src="https://img.shields.io/github/actions/workflow/status/RoyalArm001/smarttech-pm/ci.yml?branch=main&style=for-the-badge&label=CI">
  </a>
  <img alt="Database" src="https://img.shields.io/badge/database-MySQL%20%2F%20MariaDB-4479A1?style=for-the-badge">
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=for-the-badge&logo=node.js&logoColor=white">
  <img alt="Platforms" src="https://img.shields.io/badge/platform-Web%20%7C%20PWA%20%7C%20Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-8250df?style=for-the-badge">
</p>

<p align="center">
  <a href="https://bebest.am">BeBest.am</a> ·
  <a href="https://github.com/RoyalArm001/smarttech-pm/releases">GitHub Releases</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="docs/AI-PROMPTS.md">AI development history</a>
</p>

---

## Содержание

- [Текущая версия](#текущая-версия)
- [Архитектура](#архитектура)
- [Основные возможности](#основные-возможности)
- [Безопасность и контроль доступа](#безопасность-и-контроль-доступа)
- [Интеграции](#интеграции)
- [PWA, мобильные приложения и интерфейсы](#pwa-мобильные-приложения-и-интерфейсы)
- [Системные требования](#системные-требования)
- [Быстрый старт](#быстрый-старт)
- [Конфигурация](#конфигурация)
- [База данных, резервные копии и восстановление](#база-данных-резервные-копии-и-восстановление)
- [Обновления и откат](#обновления-и-откат)
- [Структура проекта](#структура-проекта)
- [Документация](#документация)
- [AI-Assisted Development](#ai-assisted-development)
- [Авторы и вклад](#авторы-и-вклад)

---

## Текущая версия

| Параметр | Значение |
|---|---|
| Application version | **2.8** (`main`, technical SemVer `2.8.0`) |
| Release | [v2.8](https://github.com/RoyalArm001/smarttech-pm/releases/tag/v2.8) (9/9 CI required) |
| Versioning policy | Two-part `MAJOR.MINOR` (`2.6 → 2.7 → 2.8 → 2.9 → 3.0`, `minor` 0..9; backwards-compatible with `≤ 2.5.x`) |
| Database schema | **037** (`migrations/001..037`, additive migrations, encrypted SQLite backup compatible) |
| API | `v1` + MCP `2025-11-25` (OAuth 2.1 + PKCE + 2FA: PM, Mail, Nextcloud Cloud Documents & Shared Company Mail) |
| Live database | **MySQL / MariaDB only** |
| Recovery snapshot | SQLite, encrypted AES-256-GCM |
| Server runtime | Node.js **22.13+** |
| Web / PWA versions | **2.8** (`manifest.webmanifest` for Smart Tech PM + `/mail-manifest.webmanifest` for Mail Bebest) |
| Native Desktop & Mobile | Windows `.msi` (`V2.8`), macOS `.dmg`/`.zip` (`V2.8`), Linux `.deb`/`.tar.gz` (`V2.8`), Android APK (`V2.9`), Expo client (`1.2.0`) |
| Production domain | [https://bebest.am](https://bebest.am) |

> Release source and CI are linked from the versioned GitHub release.

## Архитектура

Smart Tech PM — серверное Node.js-приложение с веб-клиентом и отдельным Expo-мобильным клиентом.

- **Live application database:** MySQL / MariaDB. Все рабочие данные, авторизация, MFA, RBAC, проекты, задачи, файлы, интеграции, настройки, уведомления и audit log находятся в единой live-базе.
- **SQLite:** используется только для создания encrypted recovery snapshots и восстановления MySQL/MariaDB. SQLite не является live-базой приложения.
- **Server:** Node.js 22.13+, zero-dependency server runtime, HTTP API v1, cookie sessions + CSRF для Web и Bearer access/refresh tokens для Mobile.
- **Web client:** SPA в `public/`, PWA manifest, Service Worker, responsive desktop/mobile UI.
- **Mobile client:** Expo в `mobile/`, Android/iOS.
- **Hosting:** cPanel, CloudLinux Node.js Selector, Apache / Phusion Passenger.
- **Updates:** verified GitHub Releases, SHA-256 asset verification, pre-update backup, schema compatibility checks, health check and automatic rollback.

## Основные возможности

### Сотрудники и аккаунты

- Регистрация сотрудника без ручного пароля.
- Одноразовая ссылка активации на 24 часа с SHA-256 hash token.
- Pending activation status и блокировка входа до активации.
- Structured invitation email preview, history and resend для Super Admin / Admin / HR.
- Armenian, Russian and English welcome emails.
- Gender, nationality and preferred language fields.
- Gender-based local SVG avatars and uploaded profile photos.
- Employee profiles, HR fields, roles, custom permissions and account status.

### Проекты и задачи

- Projects, project members, statuses, priorities, budgets and deadlines.
- Kanban board, task assignee/co-assignees/watchers and task filters.
- Task checklists and two-stage employee/manager/director approval workflow.
- The Expo task, project and file screens can open the mobile web workspace for duplication, filters and the device/cloud file picker. The browser uses its own sign-in session.
- Editable task duplication with fresh completion, checklist and approval state. Project priority combines with status and search.
- Comments, task attachments and employee `@mentions`.
- Completed tasks archive with filters, history, attachment counts and authorized reopen.
- Work logs and project/task activity.
- Project suggestions and discussions with replies, mentions, attachments, status history and conversion to task.

### Файлы и хранение

- Encrypted file storage with streaming upload/download.
- SHA-256 blob deduplication and safe reference counting.
- Per-user and global quotas, allowed file types and transfer limits.
- Folders, sharing, trash and storage dashboard.
- Task, comment, project and document attachment links.

### Уведомления

- In-app notification centre and unread counters.
- Browser notifications and Web Push (VAPID, RFC 8291 / RFC 8292).
- Task assignment, update, approval, comment, mention and discussion notifications.
- Notification deep links to tasks and discussions.
- Notification preferences and per-device push subscriptions.

### Обновления, диагностика и администрирование

- Super Admin **System Administration Center** (`#system`): System Overview, Diagnostics, Nextcloud Control, Update Center, Backups, Recovery & Rollback, System Logs.
- **Automated System Diagnostics & Self-Healing (`#system/diagnostics`)**: pre-update and post-update integrity baselines, local credential decryptability checks (zero external traffic), bounded recovery actions, and 6-tier overload protection.
- **Real-Time Employee Presence Monitoring**: 4-state live presence (`Online`, `Away`, `Offline`, `Never logged in`) with cross-tab heartbeat deduplication and zero Nextcloud dependency.
- **Global Real-Time Update Notifications**: 15-state synchronized rollout lifecycle with live `30 → 0s` countdown across all tabs and installed PWAs, draft preservation, controlled maintenance mode, and jittered reload.
- **Dedicated Claude AI / MCP Administration Center (`#mcp`)**: 5 tabs (Overview, Access & Permissions, Employee Connections, Diagnostics with per-employee troubleshooter, Activity & Audit Logs) with fail-closed `inherit` / `allow` / `deny` per-employee policies and per-employee scope caps.
- Permanent Setup Lock after database configuration.
- GitHub Release / Git update checks, SHA-256 verification, pre-update encrypted backup, health check and automatic rollback.
- Security overview, incident view and detailed audit log.

## Безопасность и контроль доступа

- Role hierarchy: **Super Admin > Admin > HR > Manager > Employee**.
- Server-side RBAC and anti-IDOR checks.
- Custom per-user permissions without full admin escalation.
- Argon2id password hashes on Node.js 24+ and hardened scrypt2 on Node.js 22.
- TOTP MFA, recovery codes and trusted devices.
- Mandatory MFA for privileged roles in production.
- Restricted 15-minute MFA enrollment sessions.
- Rotating refresh tokens, CSRF protection and session revocation.
- Password reset by SMTP with hashed one-time links.
- AES-256-GCM encryption for PII, integrations and backups.
- Tamper-evident audit log hash chain.
- Trusted proxy and host header validation.
- HTTPS redirect, CSP and secure cookie settings.
- Setup Lock and protected environment configuration.

## Интеграции

### Nextcloud

- Official Nextcloud Login Flow v2.
- Nextcloud Files browsing, preview and attachment import (`folder` + document indexing).
- Nextcloud Talk rooms, message history, incremental sync, read status and file sharing.
- Centralized **Nextcloud Control Center (`#system/nextcloud`)**: `manual` / `balanced` / `automatic` modes, distributed rate limits, request deduplication, adaptive circuit breaker, emergency background/full pause, and local `1h`–`30d` telemetry charts.
- Per-project **Cloud Folder** binding (`nextcloudFolder`), read-only cloud folder/document access (`list_folder`, `read_file` for `.xlsx`/`.docx`/`.pdf` & scans, `list_recent_files`), and explicit `UPSTREAM_UNAVAILABLE` diagnostics when cloud storage is unreachable.
- SSRF protection and host allow-list.

### Mail Bebest (Корпоративная почта)

- Встроенный корпоративный почтовый клиент (`#mail`) и независимое PWA-приложение (`/mail`), оформленные в стиле Outlook / BlueMail, с общим входом или ручной настройкой IMAP/SMTP (`465/993`).
- Поддержка нескольких почтовых ящиков, автоматическое определение настроек сервера, 3-язычные корпоративные подписи с логотипом компании и дедупликация специальных папок (`INBOX`, `Sent`, `Drafts`, `Spam`, `Archive`, `Trash`).
- Голосовой ввод текста (`HY` / `RU` / `EN`), мгновенные уведомления «почта → приложение / рабочий стол / Android» и импорт писем/вложений в задачи и проекты.

### Claude AI & Google Gemini / MCP

- Remote Streamable HTTP MCP server (`https://bebest.am/mcp`, protocol `2025-11-25`) with OAuth 2.1 + PKCE S256, CIMD/DCR, Bearer personal tokens, and mandatory 2FA.
- Supports both **Claude AI** (Web / Desktop / Claude Code) and **Google Gemini** (Gemini CLI, Antigravity, Gemini Code Assist) with interactive in-app step-by-step setup guides and 1-click JSON config generation.
- Cloud & Shared Mail capabilities: read-only Nextcloud project folder navigation and document extraction (`xlsx`/`docx`/`pdf`/scans), shared corporate mailbox monitoring (threads, reply/SLA tracking, drafts, project/task linking with send disabled by default and full audit logging).
- Dedicated 5-tab **Claude AI / MCP** Admin Center (`#mcp`) supporting global kill switch, allowed roles (`super_admin`, `admin`, `hr`, `manager`, `employee`), fail-closed `allow`/`deny`/`inherit` employee overrides, 8 local diagnostic checks, and redacted audit logs.

### Google Drive

- Central Super Admin OAuth configuration.
- Read-only Google Drive file listing and preview.
- Shared drives and `shared with me`.
- New cloud attachments are downloaded into encrypted internal storage. Existing reference-only attachments remain accessible. Supported Google Workspace documents are exported as PDF.

### SMTP

- TLS 465 / STARTTLS 587 / local MTA modes.
- Certificate verification and configurable CA file.
- Localized welcome, activation and password reset emails.
- SMTP status and test-email controls.

## Приложения для платформ (PWA, Desktop и Mobile)

- **Smart Tech PM & Mail Bebest PWA** (`/` и `/mail`): отдельные манифесты, иконки и изолированные Service Workers с автоматическим обнаружением обновлений.
- **Windows (`desktop/windows/`, V2.8)**: нативное WPF + WebView2 приложение (включает `Bebest PM` и оффлайн `Mail Bebest` с шифрованным хранилищем AES-256-GCM / DPAPI и `.msi` установщиком для `Program Files`).
- **macOS (`desktop/mac/`, V2.8)**: нативное Cocoa + `WKWebView` универсальное приложение (`BebestPM-mac.dmg` / `.zip`).
- **Linux (`desktop/linux/`, V2.8)**: нативное GTK3 + WebKit2GTK приложение (`.deb` и `.tar.gz`).
- **Android (`mobile/mail-android/`, V2.9)**: единое приложение `Bebest PM` + `Mail Bebest` со встроенными системными уведомлениями, 3-язычным интерфейсом (`HY`/`RU`/`EN`), проверкой v2/v3 подписи и SHA-256 при автоматических фоновых обновлениях.
- **Expo Mobile (`mobile/`)**: кроссплатформенный мобильный проект Android/iOS.
- Встроенная локальная проверка орфографии и пунктуации (`HY` / `RU` / `EN`) на базе Web Worker без передачи текстов во внешние сервисы.
- Голосовой ввод текста, тёмная/светлая темы, 3 языка интерфейса (`HY`/`RU`/`EN`) и быстрая панель загрузки для всех 4 ОС (Windows / macOS / Linux / Android).

## Системные требования

### Server

- Node.js **22.13 or newer**.
- npm, matching `package-lock.json`.
- MySQL / MariaDB live database.
- cPanel/Passenger hosting is supported by the deployment scripts.
- HTTPS origin for production.
- Protected environment configuration outside the application code directory.

### CI evidence

The current CI workflow verifies:

- Node.js `22.13.0`
- Node.js `22.23.5`
- Node.js `22`
- Node.js `24`
- Browser/Playwright
- Hosting / Passenger
- Mobile build
- MySQL staging
- Release publish

MySQL 8.4 and MariaDB 10.11 upgrade compatibility are verified by the CI workflow.

## Быстрый старт

Перед запуском настройте подключение к MySQL/MariaDB и защищённые переменные окружения (см. `.env.example`).

```bash
npm ci --ignore-scripts
npm run build
node server.mjs
```

Первичная настройка выполняется через встроенный защищённый Setup Wizard с последующей постоянной блокировкой (Setup Lock).

## Конфигурация

Конфигурация задаётся через защищённый файл окружения вне публичного каталога веб-сервера (подробный шаблон без секретов: [`.env.example`](.env.example)).

Основные группы параметров:

| Категория | Назначение |
|---|---|
| Application Origin & Security | Выделенный HTTPS-домен, заголовки прокси, защита Host/HTTPS |
| Live Database | Параметры подключения к MySQL / MariaDB |
| Encryption & Signing | Ключи шифрования персональных данных, интеграций, сессий и бэкапов |
| Mail & Push | Настройки SMTP-уведомлений и Web Push (VAPID) |

Секреты, пароли, ключи шифрования и учётные данные никогда не публикуются и не хранятся в репозитории.

## База данных, резервные копии и восстановление

- MySQL/MariaDB is the only live application database.
- SQLite is used only inside encrypted recovery backups.
- Schema migrations are additive and non-destructive.
- Existing records and encryption keys are preserved across upgrades.
- Database schema is automatically upgraded at startup.
- Weekly encrypted backups are verified and retained.
- Pre-update backup is created before a release update.
- Restore creates a pre-restore safety backup.
- Backup format: gzip-compressed SQLite snapshot + AES-256-GCM envelope.
- Integrity checks include SQLite `integrity_check`, `foreign_key_check` and SHA-256.

Commands:

```bash
npm run backup
npm run backup:weekly
npm run backup:verify
npm run restore
```

Details: [Backup and Recovery](docs/deployment/BACKUP_RECOVERY.md).

## Обновления и откат

The deployment worker:

1. Checks the latest stable GitHub Release.
2. Verifies release SHA-256 and required manifest.
3. Checks schema compatibility.
4. Creates a verified pre-update backup.
5. Stages and builds the release.
6. Runs migrations.
7. Activates the release.
8. Checks `/api/v1/health` and the web UI.
9. Restores the previous verified release if activation or health check fails.

Deployment docs:

- [cPanel installation](docs/deployment/CPANEL_INSTALLATION.md)
- [Deployment and rollback](docs/deployment/DEPLOYMENT.md)
- [Production recovery](docs/deployment/PRODUCTION_RECOVERY.md)
- [Deployment report](docs/deployment/DEPLOYMENT_REPORT.md)

## Структура проекта

```text
app.js              — Passenger / cPanel bootstrap
server.mjs          — Node.js entry point
src/                — modular server backend:
  ├─ core/          — app, HTTP server, config, health, validation, i18n, countries
  ├─ auth/          — auth, RBAC, crypto, audit integrity, key validation, user deletion
  ├─ db/            — MySQL wire/worker/pool/schema/migrate, SQLite backup snapshots
  ├─ routes/        — core routes, setup, settings, system admin, discussions, support, presence, reminders
  ├─ storage/       — encrypted file storage, quotas, sharing and documents
  ├─ mail/          — SMTP mail, welcome emails and Web/Expo push
  ├─ webmail/       — IMAP/SMTP client, server auto-discovery, corporate signatures & alerts
  ├─ integrations/  — Nextcloud Files/Talk, Google Drive and Nextcloud Control Center
  ├─ mcp/           — Claude/Gemini MCP server, OAuth 2.1 + 2FA, cloud document reader & shared mail
  └─ diagnostics/   — diagnostics engine, self-healing and incident monitoring
lib/                — release verification, deployment, rollback and operations
migrations/         — additive SQL migration files (001..037)
deploy/             — cPanel Apache security rules (.htaccess)
resources/          — shared multilingual UI dictionary (native-ui.json for HY/RU/EN native apps)
desktop/            — native desktop apps:
  ├─ windows/       — WPF + WebView2 suite & Velopack MSI packaging
  ├─ mac/           — Cocoa + WKWebView macOS bundle & DMG packaging
  └─ linux/         — GTK3 + WebKit2GTK package (.deb & .tar.gz)
public/             — web SPA, PWA, translations and static assets:
  ├─ index.html, sw.js, mail-sw.js, manifest.webmanifest, mail-manifest.webmanifest
  ├─ styles/        — app.css
  ├─ js/            — core/, admin/, features/, vendor/
  └─ assets/        — icons/, avatars/, backgrounds/, screenshots/
mobile/             — Expo mobile project and native Android APK (`mobile/mail-android/`)
scripts/            — build, backup, migration, cPanel and recovery commands
docs/               — structured documentation:
  ├─ audit/         — WORK-REPORT.md, reports/ and worklogs/{antigravity,codex,copilot}/
  ├─ deployment/    — cPanel, backup, storage and recovery guides
  ├─ integrations/  — Claude MCP, Google Gemini and Nextcloud Control docs
  ├─ operations/    — diagnostics, presence and update notification docs
  ├─ security/      — API security, security contract and audit docs
  ├─ qa/            — QA prompts
  ├─ vendor/        — third-party PDF.js license & vendor notice
  └─ assets/ai/     — AI brand icons
tests/              — structured test suites:
  ├─ features/      — core app, UI, i18n, presence, reminders, support tests
  ├─ security/      — auth, RBAC, permissions, deletion, external security tests
  ├─ database/      — MySQL, backup/restore, migrations, setup, storage, soak tests
  ├─ deployment/    — autoupdate, recovery, health, diagnostics, maintenance tests
  ├─ integrations/  — MCP, Nextcloud and Google Drive integration tests
  ├─ browser/       — Playwright E2E browser UI tests
  ├─ ci/            — cPanel/Passenger & MySQL/MariaDB staging harnesses
  └─ helpers/       — shared test helpers, fixtures and benchmarks
```

## Документация

- [CHANGELOG.md](CHANGELOG.md)
- [AI-PROMPTS.md](docs/AI-PROMPTS.md)
- [Diagnostics and recovery](docs/operations/DIAGNOSTICS-AND-RECOVERY.md)
- [Employee presence monitoring](docs/operations/PRESENCE-MONITORING.md)
- [Update notifications & versioning policy](docs/operations/UPDATE-NOTIFICATIONS-AND-VERSIONING.md)
- [Nextcloud Control Center](docs/integrations/NEXTCLOUD-CONTROL.md)
- [Claude AI / MCP Setup & Troubleshooting](docs/integrations/MCP-TROUBLESHOOTING.md)
- [Google Gemini (MCP) Connection Guide](docs/integrations/GEMINI-SETUP.md)
- [cPanel installation](docs/deployment/CPANEL_INSTALLATION.md)
- [Deployment and rollback](docs/deployment/DEPLOYMENT.md)
- [Backup and recovery](docs/deployment/BACKUP_RECOVERY.md)
- [Storage management](docs/deployment/STORAGE_MANAGEMENT.md)
- [API security](docs/security/API_SECURITY.md)
- [Security audit](docs/security/SECURITY_AUDIT_v1.3.2.md)
- [Security contract](docs/security/SECURITY_CONTRACT.md)

## AI-Assisted Development

The repository uses AI-assisted development where it is documented by Git history or repository documents. AI tools assist human contributors; they do not replace review, testing or human authorship.

<table>
  <tr>
    <td align="center" width="25%">
      <a href="https://docs.anthropic.com/en/docs/claude-code/overview">
        <img src="docs/assets/ai/brand-claude.svg" alt="Claude Code" width="60" height="60"><br>
        <strong>Claude Code</strong><br>
        <sub>Anthropic</sub>
      </a>
    </td>
    <td align="center" width="25%">
      <a href="https://gemini.google.com/">
        <img src="docs/assets/ai/brand-gemini.svg" alt="Gemini" width="60" height="60"><br>
        <strong>Gemini</strong><br>
        <sub>Google · 3× Pro</sub>
      </a>
    </td>
    <td align="center" width="25%">
      <a href="https://openai.com/codex/">
        <img src="docs/assets/ai/brand-codex.svg" alt="Codex" width="60" height="60"><br>
        <strong>Codex</strong><br>
        <sub>OpenAI · Plus</sub>
      </a>
    </td>
    <td align="center" width="25%">
      <a href="https://github.com/features/copilot">
        <img src="docs/assets/ai/brand-copilot.svg" alt="GitHub Copilot" width="60" height="60"><br>
        <strong>GitHub Copilot</strong><br>
        <sub>GitHub · Pro</sub>
      </a>
    </td>
  </tr>
  <tr>
    <td align="center" width="25%">
      <a href="https://cursor.com/">
        <img src="docs/assets/ai/brand-cursor.svg" alt="Cursor" width="60" height="60"><br>
        <strong>Cursor</strong><br>
        <sub>Cursor · Pro</sub>
      </a>
    </td>
    <td align="center" width="25%">
      <a href="https://www.deepseek.com/">
        <img src="docs/assets/ai/brand-deepseek.svg" alt="DeepSeek" width="60" height="60"><br>
        <strong>DeepSeek</strong><br>
        <sub>Advisor</sub>
      </a>
    </td>
    <td align="center" width="25%">
      <a href="https://hackerai.co/">
        <img src="docs/assets/ai/brand-hackerai.svg" alt="HackerAI" width="60" height="60"><br>
        <strong>HackerAI</strong><br>
        <sub>Security · Pro</sub>
      </a>
    </td>
    <td align="center" width="25%">
      <strong>7 AI Tools</strong><br>
      <sub>Active Stack</sub>
    </td>
  </tr>
</table>

### AI Tool Subscriptions & Monthly Cost

| AI Tool | Provider | Plan | Unit Price | Users | Monthly Total | Accounts |
|---|---|---|---|---:|---:|---|
| **Claude Code** | Anthropic | Pro | $20.00 / mo | — | — | — |
| **Gemini (Antigravity)** | Google | Google AI Pro | $19.99 / mo | 3 | **$59.97 / mo** | `ditaknet`, `royalarm001`, `itarmenia001` |
| **Codex** | OpenAI | ChatGPT Plus | $20.00 / mo | 1 | **$20.00 / mo** | `royalarm001` |
| **GitHub Copilot** | GitHub | Copilot Pro | $10.00 / mo | 1 | **$10.00 / mo** | `royalarm001` |
| **Cursor** | Cursor | Cursor Pro | $20.00 / mo | 1 | **$20.00 / mo** | `itarmenia001` |
| **DeepSeek** | DeepSeek | Advisor *(Consultant)* | — | — | — | — |
| **HackerAI** | HackerAI | Pro | $29.00 / mo *($24/mo annual)* | 1 | **$29.00 / mo** | `ditaknet` |
| **Total (Active Paid Subscriptions)** | | | | **7 paid** | **$138.97 / mo** | |

> *Pricing reflects publicly listed vendor subscription rates (USD/month, 2026). Full email addresses and private credentials are intentionally hidden for privacy and security.*

### AI Contribution Report (By Role & Workload)

| AI Tool | Primary Role | Workload | Key Responsibilities & Deliverables |
|---|---|---|---|
| **Gemini (Antigravity)** | Core System & Backend Engineering | **Primary (Highest)** | Internal system architecture, core server logic, MySQL/MariaDB migrations & checksums, encrypted SQLite backup/recovery, Nextcloud/Google Drive/Claude MCP integrations, monitoring & incident classification, CI/CD and release fixes |
| **Codex** | Features & UI/UX Design | **High** | Core product functionality, responsive UI/UX design & redesign, mobile/deployment engineering, and feature development |
| **HackerAI** | Security Auditing & Hardening | **High (Security)** | Independent security audits, vulnerability assessment, penetration testing checks, and defensive security hardening requirements |
| **Claude Code** | Info, Documentation & QA | **Medium–High (QA)** | Informational & help content, documentation, QA verification, bug hunting, and regression checks |
| **Cursor** | IDE Development & Debugging | **Medium** | Targeted code implementation, debugging, refactoring, and interactive code review (`itarmenia001`) |
| **GitHub Copilot** | Review & Docs Support | **Supporting** | Inline code assistance, repository review, and documentation preparation (`royalarm001`) |
| **DeepSeek** | Technical Advisor | **Advisory** | Architectural consultation, second-opinion analysis, and technical advisory |

- **Human authors:** commit authorship, architecture decisions, final verification and production operations remain with the human Git commit authors recorded in Git history. AI assistance does not replace human authorship.

The detailed, evidence-based history is in [docs/AI-PROMPTS.md](docs/AI-PROMPTS.md).

## Авторы и вклад

Human authors and contributors are preserved from Git history and repository documents. The repository owner is [RoyalArm001](https://github.com/RoyalArm001). Git history records human commits by `ditaknet-sudo` and `vanush111`, among others.

For a new AI-assisted contribution:

1. Preserve the original requirement or prompt where it is safe to publish.
2. Record the exact commit SHA and release/tag.
3. Distinguish completed, partial, pending and unverified work.
4. Never infer AI authorship from a commit author or a tool name alone.
5. Keep secrets, credentials and production identifiers out of documentation.
