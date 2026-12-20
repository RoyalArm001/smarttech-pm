# Nextcloud admin password preconfiguration — Copilot

## 2026-12-15T09:40+04:00 — NEXTCLOUD-ADMIN-PASSWORD

- Worker: Copilot (AI assistant using Copilot SDK in VS Code).
- Workspace: `E:\AppS\smarttech-pm\smarttech-pm-server`; branch `main`; base `b63aca0a3d097b26006dce42792a530e9c878bf2`.
- User scope: add a Super Admin-only field for preconfiguring each employee's Nextcloud password so the employee's Nextcloud account is connected immediately and remains ready for their next system sign-in.
- Status: implemented locally. Static syntax checks passed. The targeted MySQL integration test could not run because no MySQL/MariaDB server was available at `127.0.0.1:3307`.

### Changes

- `src/integrations-routes.mjs`: added Super Admin-only `GET /api/v1/admin/integrations/nextcloud/users/:id` status and `PUT /api/v1/admin/integrations/nextcloud/users/:id` credential setup routes. The PUT route validates the target employee, checks the password against the locked Nextcloud server, enforces the locked PM-email login match, stores the encrypted password as `authType: 'admin_preconfigured'`, and clears the target user's integration caches. Employee-facing manual password login remains unavailable.
- `src/integrations-routes.mjs`: local Nextcloud disconnect now skips remote app-password revocation only for `admin_preconfigured` credentials, because the preconfigured value may be the employee's account password rather than an app password.
- `public/app.js`: added the password field to the existing employee edit dialog only for Super Admin users. Blank preserves the existing password; a non-empty value is sent to the protected setup endpoint after the employee update. Added a live configured/connected status check.
- `public/integrations.js`: labels `admin_preconfigured` connections as preconfigured by Super Admin.
- `public/i18n.js`: added AM/RU/EN labels for the password status and setup source.
- `tests/integrations-and-chat.test.mjs`: added regression coverage for Super Admin setup, secret-free API responses, encrypted-at-rest storage, employee authorization denial, immediate connected status and no remote password revocation on disconnect.
- `CHANGELOG.md`: documented the feature and affected files.

### Verification

- `node --check src/integrations-routes.mjs`
- `node --check public/app.js`
- `node --check public/integrations.js`
- `node --check public/i18n.js`
- `node --check tests/integrations-and-chat.test.mjs`
- All five syntax checks passed.
- `node --test tests/integrations-and-chat.test.mjs` ran the non-MySQL SSRF test successfully, but the integration test failed at setup with `MYSQL_UNAVAILABLE` because `127.0.0.1:3307` was not running. This is an environment limitation, not evidence of an application defect.

### Impact and limitations

- No schema migration or dependency change.
- The password is stored in the existing encrypted `user_integrations.access_secret_enc` column with per-user AAD.
- API responses never include the password. The UI field is blank and autocomplete uses `new-password`.
- The employee's Nextcloud login remains locked to the employee PM email.
- Real Nextcloud account validation and MySQL persistence remain unverified locally because the required MySQL service and real Nextcloud credentials are unavailable.
- No commit, push, release, deployment or CI dispatch performed.
