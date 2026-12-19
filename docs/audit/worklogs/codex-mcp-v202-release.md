# Codex — publish MCP enrollment fixes as v2.0.2

User explicitly requested the missing tag/release. Worker Codex, 2026-12-19; started at main 9c3d9fb, concurrent README-only commit da1f569 preserved without staging/editing its content.

Root cause: prior main pushes retained version 2.0.1, so CI verified the already-published release rather than replacing its immutable assets. Version metadata now advances to 2.0.2, including release title and PWA manifest; CHANGELOG documents the consent/enrollment corrections. No schema, dependency, credential or runtime logic changes in this release commit.

Files: package.json, package-lock.json, version.json, public/manifest.webmanifest, CHANGELOG.md and this log. Existing enrollment fixes remain in ancestry (ea14930 and 9c3d9fb).

Verification: npm run build and npm run release succeeded (v2.0.2); node --test tests/mcp-claude-integration.test.mjs: 3 passed, 0 failed/skipped, 21.41s. Historical base runtime 9c3d9fb GitHub run 50494373355 verified 9/9 successful jobs. This is not the new release commit's CI; that run and publication must be checked after push.

Delivery: authorized main push uses existing gated publish job to create v2.0.2 tag and release assets only after validation jobs succeed. No force-tag or replacement of older assets. Exact commit, fresh CI and release status are reported in the final response. Production activation remains unverified; GitHub publication alone does not prove installation.
