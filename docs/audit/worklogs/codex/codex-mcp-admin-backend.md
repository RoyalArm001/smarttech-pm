# Codex MCP backend handoff to Gemini

- Worker: Codex, 2026-12-19. Base `31187d3`, initially clean main. Scope: MCP backend only. Existing global settings, connection listing/revocation and OAuth functionality reused. Prior developer/UI changes preserved.
- Changes: settings reads fail closed on missing/corrupt data or DB errors; empty role lists remain empty; strict boolean/role/scope/rate validation; Super Admin enforcement in mutation helpers; per-employee policy checked during authorization, code exchange, refresh, personal token creation and every bearer request. Bearer requests also require continuing MFA enrollment.
- Employee disable atomically persists policy, revokes all access/refresh/personal tokens and connections, and writes audit history. Re-enable never resurrects revoked credentials. DB errors deny access. Missing employee policy inherits global role policy for compatibility; explicit allow never overrides disabled global MCP, denied role, scopes, account status, MFA or existing resource RBAC.

## API contract
All API endpoints retain normal application session, CSRF, mandatory privileged MFA and RBAC middleware; `/api/v1/` aliases remain available.

- `GET /api/admin/mcp/overview?includeRevoked=1`: Super Admin or Admin read-only. Existing response `{endpointUrl, settings, connections, auditLogs}` now includes `employees: [{userId:number,name:string,role:string,enabled:boolean}]`. `enabled` is the employee policy, not effective global access. Existing connection/audit schemas unchanged.
- `PUT /api/admin/mcp/settings`: Super Admin only; partial body `{enabled?:boolean,allowedRoles?:string[],allowedScopes?:string[],personalTokensEnabled?:boolean,rateLimitPerMin?:integer}`. Roles: `super_admin`, `admin`, `manager`, `employee`; scopes: `pm.read`, `pm.write`, `chat.read`. Empty roles deny everyone; scopes must remain nonempty. Rate 10..1200. Unknown fields/values and coercible string booleans rejected (400). Returns settings `{enabled,allowedRoles,allowedScopes,personalTokensEnabled,rateLimitPerMin,updatedBy,updatedAt}`. Current global roles/scopes apply to existing bearer requests.
- NEW `PUT /api/admin/mcp/users/:id/permission`: Super Admin only; body `{enabled:boolean}`; response `{userId:number,enabled:boolean}`. Positive safe integer ID required; invalid body/ID 400, missing/deleted user 404, unauthorized role 403. No per-user scope escalation.
- Existing `POST /api/admin/mcp/users/:id/revoke-all`: Super Admin; response `{ok:true,userId,revokedCount}`. Now rejects fractional IDs instead of truncating them.
- Existing `DELETE /api/mcp/connections/:id` connection revocation behavior unchanged.
- Existing integration status response additionally exposes `employeeAllowed:boolean`.

## Database / files
Additive `migrations/023_mcp_employee_permissions.sql`: `user_id` PK, `enabled`, `updated_by`, `updated_at`. MySQL DDL/ledger in `src/mysql-schema.mjs`; backup/restore table specification in `src/sqlite-backup.mjs`. Historical migrations/checksums untouched. `version.json` schema target/max becomes 23; application version remains 2.0.0. No dependency, production data, credential or UI changes.

Runtime files: `src/mcp-oauth.mjs`, `src/mcp-server.mjs`. Tests: `tests/mcp-claude-integration.test.mjs`. Other modified files are the schema/backup files above and this handoff.

## Verification
`node --test tests/mcp-claude-integration.test.mjs`: **2 passed, 0 failed, 0 skipped**, final run 5.20s, Windows Node 24.19.0, isolated SQLite and local HTTP mocks. Includes OAuth PKCE/refresh, mandatory TOTP, 18 tools, RBAC, existing/new revocation, management route role metadata/overview, invalid IDs/settings, deny on DB errors, empty role policy and revoked-token persistence after re-enable. Initial test command could not write its log because tmp did not exist; directory creation corrected the test harness, subsequent two runs passed. Expected SQLite push-delivery fixture warning remains unrelated. No full suite, production access or live MySQL migration test performed (focused scope).

## Gemini frontend requirements
Consume overview employees and settings; show employee toggle separately from effective access (global AND role AND employee AND MFA/account checks). Admin is read-only; Super Admin may mutate. Use existing API/CSRF handling, refresh overview after writes, explain that disabling revokes connections and re-enabling requires reconnecting. Reuse existing connection revoke actions. Display sanitized errors; never render tokens. Implement UI separately; none changed here.

## Delivery
Verified backend prepared for `codex/mcp-admin-backend`, commit/push authorized by user. No version increment, tag, release or production deployment. Push may trigger ordinary branch CI; release job is restricted to main/tags. Exact pushed SHA reported in final response. Gemini owns remaining frontend work; future release owner must validate MySQL migration and backup restore before production deployment.

