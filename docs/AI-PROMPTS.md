# AI-Assisted Development — Prompts and Implementation History

This document records development requirements and implementation results supported by repository history. It does not claim that every feature was authored by an AI tool.

## Mandatory accountability for every AI worker

All AI assistants must follow [AGENTS.md](../AGENTS.md): report actual changes, modified files, tests and their results, incomplete/unverified work, blockers and publication status. Maintain a per-worker log when edits are authorized; read-only work must remain read-only. User-facing reports are in Armenian unless otherwise requested. Existing AI credits and historical records below remain preserved.

- [Shared audit and remediation register](audit/WORK-REPORT.md): issue IDs, original 50 criteria, coordination rules and reporting templates. Phase prompts do not authorize work outside the user's current request.
- [Original v1.7.9 audit, 2026-12-13](audit/reports/SmartTech-PM-Audit-2026-12-13.hy.md): preserved findings and verification limits for commit `f9df20467afd997c154e278ea896881df7b09776`.
- [Update mechanism & comparative audit, 2026-12-14](audit/reports/SmartTech-PM-Audit-2026-12-14-1110.hy.md): independent comparison against `5ce9e5f42204a84853cfcaf9ee8191ec1b5e8f53` (`1.8.1`) and live `bebest.am` (`v1.7.9`).
- [Worker logs](audit/worklogs/): actual work and evidence. The release-status table below is an earlier historical snapshot; consult the dated audit and current source before making current-status claims.

## Status legend

- ✅ **Completed:** repository source and/or changelog support the implementation.
- 🟡 **Partially implemented:** the feature exists, but an identified gap remains.
- ⏳ **Pending:** a requirement is documented but not implemented in the published release.
- ❓ **Unverified:** source evidence exists, but runtime or external-system verification is unavailable.

## Evidence rules

1. Git commit messages and commit authorship are evidence of a commit, not evidence of an individual AI tool's authorship.
2. A commit body that explicitly names an AI tool is recorded as tool attribution.
3. If an original prompt is unavailable, the requirement is marked as a **reconstructed summary**.
4. Confidential data, real credentials, tokens, private keys and production secrets are never published.
5. Published requirements are compared with `origin/main`, the latest tag and `CHANGELOG.md`.

## Current release status

Current published release: [v1.9.3](https://github.com/RoyalArm001/smarttech-pm/releases/tag/v1.9.3)

Application version (`main` baseline): `1.9.3`
Database schema: `018`

| Requirement | Status | Repository evidence |
|---|---|---|
| Safe staged updates, internal health probe, audit integrity, localized push & concurrency soak (`v1.8.2`) | ✅ | `lib/deployment.mjs`, `lib/health-protocol.mjs`, `src/audit-integrity.mjs`, `src/i18n-server.mjs`, `mobile/i18n.mjs`, `tests/phase3-stability.test.mjs`, `tests/load-soak.test.mjs`, `tests/browser-pwa.mjs`, `docs/audit/WORK-REPORT.md` |
| Internal PDF/image/text modal preview (`v1.7.9`) | ✅ | `public/file-preview.js`, `tests/browser-file-preview.mjs` (fullscreen mode not present; modal zoom/paging verified) |
| Editable task duplication, combined project filters, physical cloud imports | ✅ | `v1.7.8` release (`src/routes.mjs`, `src/storage.mjs`) |
| Passwordless employee activation | ✅ | `v1.7.7` commit and `src/auth.mjs` / `src/routes.mjs` |
| Invitation preview, history and resend | ✅ | `v1.7.7` commit and welcome-email routes |
| Employee mentions & homonym-safe selection | ✅ | `v1.7.7`, `1.8.1` (`src/mentions.mjs`, `src/routes.mjs`, `src/discussion-routes.mjs`, `public/app.js`) |
| Task attachments and completed archive | ✅ | `v1.7.5` commit and task routes |
| Project suggestions and discussions | ✅ | `v1.7.0` commit and `src/discussion-routes.mjs` |
| Nextcloud Talk and Files | ✅ | `v1.5.6`, `v1.6.2` and integration routes |
| Google Drive read-only integration | ✅ | `v1.5.6`, `v1.6.2` and integration routes |
| PWA automatic updates and push | ✅ | `v1.7.1` commit and PWA/Service Worker files |
| Desktop/mobile responsive navigation | ✅ | `v1.7.7`, `v1.7.1`, `v1.4.9` |
| Armenian/Russian/English UI | ✅ | `v1.4.3`, `v1.7.7` and `public/i18n.js` |
| Delete User / soft deletion / reassignment | ✅ | Implemented in `src/user-deletion.mjs`, `migrations/015_user_soft_delete.sql`, `public/app.js`; full MySQL/HTTP regression verified in `tests/user-deletion.test.mjs` |
| MariaDB 10.11 / direct `v1.7.9 -> v1.8.4` upgrade & rollback | ✅ | Verified in CI `hosting` job on Ubuntu + Apache2 + Phusion Passenger + MariaDB 10.11 using genuine `v1.7.9` worker & `quickHealthProbe` (`tests/passenger.sh`, `tests/mariadb-upgrade-ci.mjs`); real external corporate accounts (`R30`) and physical device push receipt (`R35`) remain environment-dependent |
| Direct release asset verification | ✅ | `v1.8.3` and `v1.8.4` `smarttech-pm.json` & `SHA256SUMS.txt` independently downloaded, SHA-256 hashed (`44a330c5c8b695684c9b698ea06641616de4e46bf2eee7f0a3199d52d897d30d` for `v1.8.4`), and verified with both `v1.8.4` and `v1.7.9` `lib/release.mjs` `inspect()` (`111` files) |

## Version history

The table below combines changelog entries, commit subjects and repository documents. Entries marked **Reconstructed** are summaries, not original prompts.

| Version / date | Requirement or work | Result | AI/tool evidence |
|---|---|---|---|
| **v1.9.3** — 2026-12-15 | Fix `MIGRATION_CHECKSUM_MISMATCH` on `012_unified_mysql_exclusive.sql` when upgrading from `v1.8.2`–`v1.8.5` (`schema 016`) by adding verified historical checksum `38279c98...` to `HISTORICAL_MIGRATION_CHECKSUMS` and permanently decoupling virtual ledger checksums from mutable `UNIFIED_TABLES_DDL`, plus fix migration/subprocess error diagnostics to surface actual error instead of `Node.js vX.Y.Z` | ✅ Released (`v1.9.3`) | Antigravity (`docs/audit/WORK-REPORT.md`, `docs/audit/worklogs/`) |
| **v1.9.2** — 2026-12-15 | Fix SQLite backup/recovery `user_integrations` CHECK constraint compatibility with `admin_preconfigured` & expanded integration statuses across schemas 16–18 without touching historical migrations, harden retained release SHA-256/manifest verification without deleting releases, and verify `v1.8.5` (schema 16) -> `v1.9.2` (schema 18) upgrade, backup & restore on MySQL 8.4 and MariaDB 10.11 | ✅ Released (`v1.9.2`) | Antigravity (`docs/audit/WORK-REPORT.md`, `docs/audit/worklogs/`) |
| **v1.9.1** — 2026-12-15 | Fix `MySQL transaction connection lost; transaction aborted` during large pre-update/manual backups (O(N) MySQL wire packet queue raising buffer cap to 256 MB + TCP keepalive, keyset-paginated `exportMysqlToSqliteSnapshot` batches, 120s snapshot/migration timeout), accurate quarantined-release messaging in `sync`, and unified CI `publish` checks on `main` pushes | ✅ Released (`v1.9.1`) | Antigravity (`docs/audit/WORK-REPORT.md`, `docs/audit/worklogs/`) |
| **v1.9.0** — 2026-12-15 | Persistent task deadline reminders & manager/director escalation (`017`), configurable job positions & departments directory (`017`/`018`), Employee Card Grid with integration monitoring/sanitized incidents/internal support/centralized Problems Dashboard (`018`), and 6-tab System Administration & Update Center redesign (`Section 23`) | ✅ Released (`v1.9.0`) | Co-developed with Antigravity (`docs/audit/WORK-REPORT.md`, `docs/audit/worklogs/`) |
| **v1.8.5** — 2026-12-15 | Super Admin Nextcloud pre-setup (create/edit/bulk verify + encrypted persistence & auto-connect), Help Center employee problem-report emails to Super Admins, R30/R35 live diagnostics & mobile/PWA push test, UI `data-no-translate`/preview fixes & complete HY/RU/EN dictionary parity guard | ✅ Published (`v1.8.5`) | Co-developed with Codex / Copilot / Antigravity (`docs/audit/worklogs/`) |
| **v1.8.4** — 2026-12-14 | Full `v1.7.9` worker backward compatibility (`Invalid release file` fix via `src/http.mjs` `robots.txt`/`security.txt`, 120s legacy `health()`/`quickHealthProbe()` transition window) verified end-to-end with genuine `v1.7.9` worker on MariaDB 10.11 + Apache/Passenger | ✅ Published (`v1.8.4`) | GitHub Actions [Run 49348231579](https://github.com/RoyalArm001/smarttech-pm/actions/runs/49348231579) (`9/9`) & `docs/audit/worklogs/` |
| **v1.8.3** — 2026-12-14 | Safe `v1.7.9 -> v1.8.3` upgrade fix (historical ledger checksums, redacted subprocess logs, failed-release quarantine), focused security hardening & MariaDB 10.11 Apache/Passenger upgrade CI | ✅ Superseded by `v1.8.4` (`public/.txt` rejected by `v1.7.9` `inspect()`) | Repository worklogs (`docs/audit/worklogs/`) |
| **v1.8.2** — 2026-12-14 | Phase 2 + Phase 3 data integrity, audit hash chain, HY/RU/EN mobile & server push/notifications, full SQL security dashboard, MySQL+Passenger concurrency soak (`R45`) & Playwright standalone PWA check (`R35` web) | ✅ Published (`v1.8.2`) | Repository worklogs (`docs/audit/worklogs/`) |
| **v1.8.1** — 2026-12-13..14 | Staged update, signed health probes, internal file preview, audit hardening & Phases 1–3 fixes | ✅ Superseded by `v1.8.2` | Repository worklogs (`docs/audit/worklogs/`) |
| **v1.7.9** — 2026-12-12 | Delete User (`migration 015`), internal PDF/image/text modal preview, migration-count fixes | ✅ Published (`v1.7.9`) | Git history & `docs/audit/` |
| **v1.7.8** — 2026-12-12 | Task duplication, combined project filters, physical cloud attachment import | ✅ Published | Reviewed and corrected with Codex |
| **v1.7.7** — 2026-12-11 | Header notifications, scroll-collapse controls, mobile notification indicator, email activation links, invitation manager, employee mentions, fixed nationalities and alignment fixes | ✅ Completed | Commit body explicitly says “Co-developed with Gemini (Antigravity) / Codex / Claude Code” |
| **v1.7.6** — 2026-12-11 | Browser settings, Nextcloud UTC expiry, SMTP test reliability | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.7.5** — 2026-12-11 | MySQL strict-mode 1364 fix, task archive/attachments, welcome emails and avatars | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.7.4** — 2026-12-11 | Setup Mode encrypted-record detection and VAPID boot guard | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.7.3** — 2026-12-11 | Byte-identical `dist/public` release verification | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.7.2** — 2026-12-11 | MySQL-to-SQLite nullable TEXT backup fix | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.7.1** — 2026-12-11 | PWA Web Push, automatic updates, responsive layout, mobile chat, permanent configuration and security dashboard | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.7.0** — 2026-12-11 | Project suggestions/discussions, Help Center, legal and security pages | ✅ Completed | Commit author is human; no AI tool attribution in commit body |
| **v1.6.2** — 2026-12-11 | Enterprise mobile menu, central Google Drive Picker, Nextcloud Login Flow v2 | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.6.1** — 2026-12-10 | Node 22/24 password hash CI compatibility | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.6.0** — 2026-12-10 | Single live MySQL/MariaDB database and encrypted SQLite recovery backups | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.5.6** — 2026-12-10 | Nextcloud Talk/Files, read-only Google Drive, logo and responsive UI | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.5.5** — 2026-12-10 | MariaDB 009→010 upgrade and login-state resilience | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.5.3** — 2026-12-10 | Ticketing, checklists and two-stage approval pipeline | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.5.0** — 2026-12-10 | Personal settings, profile photos and voluntary 2FA | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.4.9** — 2026-12-10 | Mobile/desktop UI audit fixes and PWA install | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.4.7** — 2026-12-09 | Independent QA findings QA-01…QA-17 | ✅ Completed | Original QA prompt is preserved in `docs/qa/CLAUDE_QA_PROMPT.txt`; AI tool identity is not independently verified |
| **v1.4.6** — 2026-12-09 | Separate Workspace/Admin navigation and responsive fixes | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.4.4** — 2026-12-09 | Automatic update offers, mobile install and task notifications | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.4.3** — 2026-12-09 | EN/AM/RU UI, Matrix login, themes and file transfer | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.4.1** — 2026-12-09 | cPanel auto-update, Git visibility, self-recovery and 2FA QR | ✅ Completed | Commit subject only; AI tool not documented |
| **v1.3.2** — 2026-12-08 | MFA, RBAC, lockout, trusted proxy, password recovery and security hardening | ✅ Completed | Security documents describe Codex coordination; no individual commit attribution is inferred |
| **v1.2.0** — 2026-12-08 | cPanel/Passenger deployment and mobile integration merged with security/database hardening | ✅ Completed | Security documents describe Codex deployment/mobile work |
| **v1.1.0** — 2026-12-08 | cPanel Passenger startup, release management and mobile API | ✅ Completed | Security documents describe Codex deployment/mobile work |
| **v1.0.0** — 2026-12-08 | Initial projects, tasks, employees, roles, comments and backups | ✅ Completed | Original prompt unavailable; reconstructed summary |

## Detailed development records

### v1.7.7 — notification, activation and mention workflow

**Original prompt:** unavailable as a full prompt.
**Reconstructed requirement:** implement secure employee activation links, invitation management, employee mentions, nationality selection and responsive notification UI.

**Completed functionality**

- Header notification bell and 99+ unread counter.
- Scroll-collapse controls and mobile sheet notification indicator.
- 24-hour single-use hashed activation link.
- Invitation preview/view/resend/history in AM/RU/EN.
- `@mention` autocomplete and clickable mention tags.
- Eight fixed nationality options and local SVG flags.
- Employee column alignment fixes.

**Evidence**

- Commit: [`eb59d5d6edd04dbdaab039360f54445aff176543`](https://github.com/RoyalArm001/smarttech-pm/commit/eb59d5d6edd04dbdaab039360f54445aff176543)
- Release: [v1.7.7](https://github.com/RoyalArm001/smarttech-pm/releases/tag/v1.7.7)
- Commit body: “Tools: Co-developed with Gemini (Antigravity) / Codex / Claude Code”

**Caution:** the commit body records co-development, but it does not assign individual features to each AI tool.

### v1.7.5 — upgrade fix and employee onboarding

**Original prompt:** unavailable.
**Reconstructed requirement:** fix strict MySQL upgrade error 1364, add task attachments/archive and localized employee welcome emails.

**Completed functionality**

- Strict-mode `system_settings` reconciliation.
- Task attachment staging and completed archive.
- Armenian/Russian/English welcome email templates.
- Gender, nationality and preferred-language fields.
- Default SVG avatars.

**Evidence**

- Commit: [`cb0afe41ea87a678e7969c18874122fe84184d48`](https://github.com/RoyalArm001/smarttech-pm/commit/cb0afe41ea87a678e7969c18874122fe84184d48)
- Changelog: [v1.7.5](../CHANGELOG.md#v175--2026-12-11)

### v1.7.1 — PWA, push, responsive UI and security dashboard

**Original prompt:** unavailable.
**Reconstructed requirement:** implement PWA push notifications, automatic updates, mobile chat and permanent system configuration.

**Completed functionality**

- RFC 8291 / RFC 8292 Web Push.
- PWA version/build synchronization.
- Automatic Service Worker update detection.
- Mobile Nextcloud Talk chat.
- Permanent System Status dashboard.
- Redesigned security dashboard.

**Evidence**

- Commit: [`439c022097e1402dc7063435ce0bbc4e16a106bc`](https://github.com/RoyalArm001/smarttech-pm/commit/439c022097e1402dc7063435ce0bbc4e16a106bc)
- Changelog: [v1.7.1](../CHANGELOG.md#v171--2026-12-11)

### v1.7.0 — suggestions, discussions, Help Center and legal pages

**Original prompt:** unavailable.
**Reconstructed requirement:** add project suggestions/discussions, Help Center and legal/security information.

**Completed functionality**

- Suggestion statuses and conversion to task.
- Discussion replies, mentions and attachments.
- Append-only discussion event history.
- Searchable role-aware Help Center.
- Privacy, terms, copyright and security information.

**Evidence**

- Commit: [`f528273f280ce3bf3ec629d7b264c506fca43b66`](https://github.com/RoyalArm001/smarttech-pm/commit/f528273f280ce3bf3ec629d7b264c506fca43b66)
- Changelog: [v1.7.0](../CHANGELOG.md#v170--2026-12-11)

### v1.6.0 — MySQL/MariaDB-only live architecture

**Original prompt:** unavailable.
**Reconstructed requirement:** replace dual live databases with one MySQL/MariaDB live database and retain SQLite only for recovery backups.

**Completed functionality**

- Unified live application state in MySQL/MariaDB.
- Permanent Setup Lock.
- Fail-closed database outage behavior.
- SQLite-only encrypted recovery snapshots.
- Weekly backup retention and restore safety.

**Evidence**

- Commit: [`d0f9c764606b2061e92d92780e0bafd42b432532`](https://github.com/RoyalArm001/smarttech-pm/commit/d0f9c764606b2061e92d92780e0bafd42b432532)
- Changelog: [v1.6.0](../CHANGELOG.md#v160--2026-12-10)

### v1.4.7 — independent QA audit and fixes

**Original prompt:** available and preserved below.

**Completed functionality**

- QA-01…QA-17 fixes described in the changelog.
- HR authorization, session race, notifications, PWA install semantics, time filters and deployment/Git fixes.

**Evidence**

- Commit: [`4dd365b019cc8e8b2129745906e5805f34b0a8f2`](https://github.com/RoyalArm001/smarttech-pm/commit/4dd365b019cc8e8b2129745906e5805f34b0a8f2)
- Original prompt: [`docs/qa/CLAUDE_QA_PROMPT.txt`](qa/CLAUDE_QA_PROMPT.txt)

### v1.3.2 — security hardening

**Original prompt:** unavailable.
**Reconstructed requirement:** implement MFA, strict RBAC, lockout protection, trusted proxy handling and password recovery.

**Completed functionality**

- Mandatory MFA for privileged roles.
- Strict hierarchy and peer protection.
- Login rate limits and trusted-device behavior.
- Password recovery via SMTP.
- Security audit and API protections.

**Evidence**

- Commit: [`29c50eb6c75f12f74023b066c8cad6b10c963610`](https://github.com/RoyalArm001/smarttech-pm/commit/29c50eb6c75f12f74023b066c8cad6b10c963610)
- Changelog: [v1.3.2](../CHANGELOG.md#v132--2026-12-08-security-hardening)
- Security contract: [SECURITY_CONTRACT.md](security/SECURITY_CONTRACT.md)

## Available original prompt

The following sanitized extract is preserved from [`docs/qa/CLAUDE_QA_PROMPT.txt`](qa/CLAUDE_QA_PROMPT.txt). The full original prompt remains in that file. Confidential values are absent; production URLs and public repository links remain because they are not secrets.

<details>
<summary>Original QA prompt — v1.4.6 independent audit</summary>

```text
SmartTech PM — независимый QA-аудит после v1.4.6

Ты — Senior QA Engineer и независимый reviewer. Проверь реальный код и поведение SmartTech PM, найди воспроизводимые баги, регрессии, недостающую функциональность и пробелы в тестировании. Не считай утверждения предыдущего разработчика доказательством. Ответ пользователю дай на армянском языке; технические идентификаторы оставь как в коде.

Репозиторий: https://github.com/RoyalArm001/smarttech-pm
Версия для проверки: tag v1.4.6; сравнение изменений: v1.4.5...v1.4.6.

Ограничения:
- Аудит и тестирование выполняй на временных данных в изолированном окружении.
- Не выполняй production deployment, push, создание release, изменение production ENV, ключей, БД, пользователей, расписаний обновления или разрешений.
- Не печатай секреты, реальные пароли, токены и персональные данные.
- Если доступ/окружение отсутствует, укажи «не проверено».

Обязательная матрица:
A. Меню и роли: RBAC, индивидуальные разрешения, прямые URL/API-запросы, reload/deep link, Back/Forward, logout/login.
B. PC/адаптивность: desktop, tablet, phone, масштаб, RU/EN/AM, светлая/тёмная тема, keyboard и accessibility.
C. Async/сеть: медленные успешные и ошибочные ответы, 401/403/409/500/503, stale responses и logout.
D. Основные сценарии: проекты, задачи, участники, статусы, комментарии, фильтры, work logs, файлы и квоты.
E. Установка/уведомления: PWA, APK link, notification permissions, polling, фон и закрытый браузер.
F. Setup/DB: placeholder env, valid env, encrypted data, setup token, active.json, valid/corrupted release, MySQL/MariaDB.
G. Безопасность/deployment: RBAC/IDOR, MFA/CSRF/session lifecycle, XSS, secret disclosure, SHA-256, backup/restore/rollback.

Формат результата:
1. Проверенный SHA, окружение, выполненные команды и готовность.
2. Таблица проблем P0/P1/P2/P3 с доказательством, риском и исправлением.
3. Недостающие функции, неполное покрытие и проверки без доступа.
4. Что прошло, что не проверено и блокеры.
5. Приоритетный план исправлений.
```

</details>

## Future prompt format

Use this structure for future AI-assisted work:

```markdown
### <version or task>

- Date:
- Human owner:
- AI tool:
- Original prompt link or `unavailable`:
- Requirement:
- Scope:
- Restrictions:
- Completed:
- Partial:
- Pending:
- Unverified:
- Commit SHA:
- Release/tag:
- Tests/evidence:
- Confidential-data review:
```

## Attribution policy

- **Claude Code — Anthropic:** repository history explicitly names Claude Code in the `v1.7.7` commit body.
- **Gemini — Google:** repository history explicitly names Gemini (Antigravity) in the `v1.7.7` commit body.
- **Codex — OpenAI:** repository history and security documents describe Codex integration work.
- **GitHub Copilot — GitHub:** used for the current repository review/documentation update; no prior commit authorship is claimed.

No AI tool is presented as the human commit author. Human commit identities remain those recorded in Git history.
