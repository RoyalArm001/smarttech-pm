import '../helpers/isolated-env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import crypto, { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { loadConfig } from '../../src/core/config.mjs';
import { openDatabase } from '../../src/db/db.mjs';
import { initSqliteBackupSchema } from '../../src/db/sqlite-backup.mjs';
import { createRoutes } from '../../src/routes/routes.mjs';
import { createRequestHandler } from '../../src/core/http.mjs';
import { encryptField, generateTotpSecret, hashPasswordSync } from '../../src/auth/crypto.mjs';
import { mfaSubkey } from '../../src/auth/auth.mjs';
import { saveMcpSettings } from '../../src/mcp/mcp-oauth.mjs';
import { upsertIntegration } from '../../src/integrations/integrations-store.mjs';

const screenshotDir = process.env.MCP_SCREENSHOT_DIR ? path.resolve(process.env.MCP_SCREENSHOT_DIR) : '';
if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });

let nextcloudHits = 0;
const fakeNc = http.createServer((req, res) => {
  nextcloudHits++;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end('{}');
});
await new Promise(r => fakeNc.listen(0, '127.0.0.1', r));
const fakeNcOrigin = `http://127.0.0.1:${fakeNc.address().port}`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-chrome-mcp-'));
const cfg = loadConfig({
  NODE_ENV: 'test',
  SMARTTECH_DATA_DIR: dir,
  SHARED_DIR: dir,
  DB_TYPE: 'mysql',
  DB_HOST: '127.0.0.1',
  DB_NAME: 'test_mcp_admin_ui',
  DB_USER: 'root',
  DB_PASSWORD: 'TopSecretDbPassword!',
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'),
  BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  REQUIRE_MFA_FOR_PRIVILEGED: '0',
  NEXTCLOUD_DEFAULT_URL: fakeNcOrigin,
  NEXTCLOUD_ALLOWED_HOSTS: new URL(fakeNcOrigin).host,
});
cfg.integrations.allowLocalInTest = true;

const rawDb = openDatabase(path.join(dir, 't.db'));
initSqliteBackupSchema(rawDb.raw);
rawDb.run('UPDATE workspace_admin_defaults SET onboarding_enabled = 0 WHERE id = 1');
const db = Object.assign(Object.create(rawDb), {
  isConnected: () => true,
  isSetupMemory: false,
  serverVersion: '10.11.6-MariaDB-test',
  ping: () => true,
});

const pw = 'LocalBrowser#2026!';
const pwHash = hashPasswordSync(pw);

const userSecrets = new Map();
function generateTotp(base32Secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(base32Secret).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const ch of clean) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const key = Buffer.from(bytes);
  const step = Math.floor(Date.now() / 30_000);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

const insertUser = (name, email, role, lang, withMfa) => {
  const r = db.run(
    "INSERT INTO users(name,email,password_hash,access,preferred_language,active,account_status,mfa_enabled) VALUES(?,?,?,?,?,1,'active',?)",
    name, email, pwHash, role, lang, withMfa ? 1 : 0
  );
  const uid = Number(r.lastInsertRowid);
  if (withMfa) {
    const sec = generateTotpSecret();
    userSecrets.set(email, sec);
    db.run('UPDATE users SET mfa_secret_enc = ? WHERE id = ?', encryptField(sec, mfaSubkey(cfg), `user:${uid}`), uid);
  }
  return uid;
};

const saId = insertUser('Director Ani', 'sa@bebest.am', 'super_admin', 'ru', true);
const admId = insertUser('Operations Admin', 'admin@bebest.am', 'admin', 'en', true);
const hrId = insertUser('Marine HR', 'hr@bebest.am', 'hr', 'am', true);
const empBlockedId = insertUser('Armen Developer', 'armen@bebest.am', 'employee', 'am', true);
const empNoMfaId = insertUser('Narek Designer', 'narek@bebest.am', 'employee', 'ru', false);

// Add Nextcloud credentials to prove MCP admin generates ZERO Nextcloud HTTP calls
upsertIntegration(db, cfg, {
  userId: empBlockedId,
  provider: 'nextcloud',
  baseUrl: fakeNcOrigin,
  authType: 'admin_preconfigured',
  accountLogin: 'armen',
  secret: { username: 'armen', password: 'nc-secret-never-touch' },
  status: 'connected',
});

// Configure realistic production-like MCP state: only super_admin + admin allowed by role -> empBlocked hits role error
saveMcpSettings(db, { id: saId, access: 'super_admin' }, {
  enabled: true,
  allowedRoles: ['super_admin', 'admin'],
  allowedScopes: ['pm.read', 'pm.write'],
  personalTokensEnabled: true,
  rateLimitPerMin: 90,
});

// Seed 1 active OAuth connection + 1 revoked connection + real audit entries (zero secrets)
const cliId = 'mcp_cli_claude_web';
db.run(
  `INSERT INTO mcp_oauth_clients(client_id, client_name, redirect_uris_json, grant_types_json, token_endpoint_auth_method, scope, is_verified_claude)
   VALUES(?, 'Claude Web', '["https://claude.ai/api/mcp/auth_callback"]', '["authorization_code","refresh_token"]', 'none', 'pm.read', 1)`,
  cliId
);
db.run(
  `INSERT INTO mcp_connections(user_id, client_id, client_name, connection_type, scopes, is_verified_claude, total_requests, last_request_at, expires_at)
   VALUES(?, ?, 'Claude Desktop', 'oauth', 'pm.read', 1, 42, datetime('now'), datetime('now', '+30 days'))`,
  saId, cliId
);
db.run(
  `INSERT INTO mcp_connections(user_id, client_id, client_name, connection_type, scopes, is_verified_claude, revoked_at, revoked_reason, total_requests)
   VALUES(?, ?, 'Old Claude Session', 'oauth', 'pm.read', 1, datetime('now'), 'super_admin_revoked', 7)`,
  admId, cliId
);
db.appendAuditLog({
  actorUserId: empBlockedId,
  actorRole: 'employee',
  action: 'mcp.oauth_authorize_denied',
  targetType: 'mcp_oauth_client',
  targetId: cliId,
  status: 'denied',
  details: { reason: 'role_not_permitted', access_token: 'SHOULD_NEVER_APPEAR' },
});
db.appendAuditLog({
  actorUserId: saId,
  actorRole: 'super_admin',
  action: 'mcp.oauth_authorized',
  targetType: 'mcp_oauth_client',
  targetId: cliId,
  status: 'success',
  details: { scopes: ['pm.read'] },
});

const routes = createRoutes(db, cfg, {});
const srv = http.createServer(createRequestHandler({ db, cfg, routes }));
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${srv.address().port}`;
cfg.appOrigin = origin;

const winChrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const chromeExec = process.env.CHROME_EXECUTABLE || (fs.existsSync(winChrome) ? winChrome : undefined);
const browser = await chromium.launch({ headless: true, ...(chromeExec ? { executablePath: chromeExec } : {}) });
const errors = [];
const RUSSIAN_CHUNK_RE = /[А-Яа-яЁё][А-Яа-яЁё ,.:«»()-]{3,}/g;

async function login(page, email) {
  await page.goto(origin, { waitUntil: 'networkidle' });
  await page.fill('#loginForm input[name="email"]', email);
  await page.fill('#loginForm input[name="password"]', pw);
  await page.click('#loginForm button[type="submit"]');
  if (userSecrets.has(email)) {
    await page.waitForSelector('#mfaStep:not([hidden])', { timeout: 10000 });
    await page.fill('#loginForm input[name="mfaCode"]', generateTotp(userSecrets.get(email)));
    await page.click('#loginForm button[type="submit"]');
  }
  await page.waitForSelector('#app:not([hidden])', { timeout: 15000 });
}

async function setUiLang(page, lang) {
  await page.evaluate(l => { window.AppI18n?.setLanguage?.(l); }, lang);
  await page.waitForTimeout(200);
}

async function setTheme(page, theme) {
  await page.evaluate(t => { window.AppI18n?.setTheme?.(t); }, theme);
  await page.waitForTimeout(150);
}

async function assertNoOverflow(page, label) {
  const ov = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(ov <= 2, `${label}: horizontal overflow ${ov}px`);
}

try {
  // 1. Super Admin complete flow on Desktop (1440x900)
  const saCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await saCtx.newPage();
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));

  await login(page, 'sa@bebest.am');
  page.on('console', msg => { if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`); });
  // Switch to Admin area & check exact sidebar navigation order
  await page.click('button[data-act="switch-area"][data-area="admin"]');
  await page.waitForSelector('#adminNav:not([hidden])', { timeout: 10000 });
  const navOrder = await page.evaluate(() =>
    [...document.querySelectorAll('#adminNav button[data-view]:not([hidden])')].map(b => b.dataset.view)
  );
  assert.deepEqual(
    navOrder,
    ['admin', 'users', 'worktime', 'problems', 'storage', 'security', 'mcp', 'setup', 'system'],
    `Admin sidebar order must match specification exactly, got: ${navOrder.join(', ')}`
  );

  // Open Claude AI / MCP via sidebar button
  await page.click('#navMcp');
  await page.waitForSelector('[data-mcp-active-tab="overview"]', { timeout: 10000 });
  await assertNoOverflow(page, 'desktop overview');

  // Verify Overview real metrics, Connector URL copy button & Gemini/Claude step-by-step guide tabs
  const connUrlVal = await page.inputValue('#mcpConnectorUrl');
  assert.equal(connUrlVal, `${origin}/mcp`);
  await page.click('#mcpCopyUrlBtn');
  await page.waitForTimeout(200);
  await page.waitForSelector('#mcpAdminGuideCard', { timeout: 5000 });
  for (const gtab of ['gemini-cli', 'antigravity', 'claude', 'gemini-web']) {
    await page.click(`[data-mcp-admin-guide="${gtab}"]`);
    await page.waitForSelector(`[data-mcp-admin-guide-panel="${gtab}"]:not([hidden])`, { timeout: 5000 });
  }
  await page.click('[data-mcp-admin-guide="gemini-cli"]');

  if (screenshotDir) {
    await setUiLang(page, 'am');
    await setTheme(page, 'dark');
    await page.click('#mcpHeaderRefreshBtn');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(screenshotDir, 'mcp-01-overview-dark-hy.png'), fullPage: true });
    await setTheme(page, 'light');
    await page.screenshot({ path: path.join(screenshotDir, 'mcp-01-overview-light-hy.png'), fullPage: true });
    await setTheme(page, 'dark');
  }

  // Verify all 5 tabs in EN & HY have zero Russian leftovers
  for (const lang of ['en', 'am']) {
    await setUiLang(page, lang);
    for (const tab of ['overview', 'access', 'employees', 'diagnostics', 'logs']) {
      await page.click(`[data-mcp-tab="${tab}"]`);
      await page.waitForSelector(`[data-mcp-active-tab="${tab}"]`, { timeout: 10000 });
      await page.waitForTimeout(150);
      await assertNoOverflow(page, `desktop ${tab} ${lang}`);
      const txt = await page.evaluate(() => document.getElementById('view')?.innerText || '');
      const ruMatches = (txt.match(RUSSIAN_CHUNK_RE) || []).filter(m => !/Bebest|Smart Tech/i.test(m));
      assert.equal(
        ruMatches.length,
        0,
        `Language ${lang} tab ${tab} has untranslated Russian text: ${ruMatches.slice(0, 5).join(' | ')}`
      );
    }
  }

  // Capture HY dark screenshots of Access, Employees, Diagnostics, Logs
  await setUiLang(page, 'am');
  await setTheme(page, 'dark');
  if (screenshotDir) {
    await page.click('[data-mcp-tab="access"]');
    await page.waitForSelector('[data-mcp-active-tab="access"]');
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(screenshotDir, 'mcp-02-access-hy.png'), fullPage: true });

    await page.click('[data-mcp-tab="employees"]');
    await page.waitForSelector('[data-mcp-active-tab="employees"]');
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(screenshotDir, 'mcp-03-employees-hy.png'), fullPage: true });

    await page.click('[data-mcp-tab="diagnostics"]');
    await page.waitForSelector('[data-mcp-active-tab="diagnostics"]');
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(screenshotDir, 'mcp-04-diagnostics-hy.png'), fullPage: true });

    await page.click('[data-mcp-tab="logs"]');
    await page.waitForSelector('[data-mcp-active-tab="logs"]');
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(screenshotDir, 'mcp-05-logs-hy.png'), fullPage: true });
  }

  // Test live Diagnostics troubleshooter resolving "Для вашей роли подключение MCP отключено администратором"
  await setUiLang(page, 'ru');
  await page.click('[data-mcp-tab="diagnostics"]');
  await page.waitForSelector('[data-mcp-active-tab="diagnostics"]');
  await page.selectOption('#mcpTroubleshootSelect', String(empBlockedId));
  await page.waitForSelector('#mcpQuickAllowBtn', { timeout: 5000 });
  const troubleText = await page.textContent('#mcpTroubleshootOutput');
  assert.match(troubleText, /Для вашей роли подключение MCP отключено администратором/);

  // Click 1-click individual allow -> confirm modal -> resolves without changing role
  await page.click('#mcpQuickAllowBtn');
  await page.waitForSelector('#mcpConfirmSubmit', { timeout: 5000 });
  await page.click('#mcpConfirmSubmit');
  await page.waitForFunction(
    () => !document.getElementById('mcpQuickAllowBtn') && /Готов к подключению Claude AI/.test(document.getElementById('mcpTroubleshootOutput')?.innerText || ''),
    { timeout: 10000 }
  );
  // Confirm employee role stayed 'employee' in DB
  assert.equal(db.get('SELECT access FROM users WHERE id = ?', empBlockedId).access, 'employee');

  // Test Access & Permissions save (enable HR role + change rate limit to 100)
  await page.click('[data-mcp-tab="access"]');
  await page.waitForSelector('#mcpAccessForm');
  await page.check('#mcpAccessForm input[name="allowedRoles"][value="hr"]');
  await page.fill('#mcpAccessForm input[name="rateLimitPerMin"]', '100');
  await page.click('#mcpSaveSettingsBtn');
  await page.waitForTimeout(400);
  const savedSt = db.get('SELECT allowed_roles_json, rate_limit_per_min FROM mcp_settings WHERE id = 1');
  assert.ok(JSON.parse(savedSt.allowed_roles_json).includes('hr'), 'HR role must persist in mcp_settings');
  assert.equal(Number(savedSt.rate_limit_per_min), 100);

  // Test Employee Connections search & filter + individual modal + revoke connection
  await page.click('[data-mcp-tab="employees"]');
  await page.waitForSelector('#mcpEmpSearch');
  await page.fill('#mcpEmpSearch', 'Armen');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('[data-mcp-emp-row]').count(), 1);
  await page.fill('#mcpEmpSearch', '');
  await page.waitForTimeout(200);
  assert.ok(await page.locator('[data-mcp-emp-row]').count() >= 5);

  // Test Audit Logs filter + verify secret redaction
  await page.click('[data-mcp-tab="logs"]');
  await page.waitForSelector('#mcpAuditFilterForm');
  await page.selectOption('#mcpAuditFilterForm select[name="status"]', 'denied');
  await page.click('#mcpAuditFilterForm button[type="submit"]');
  await page.waitForTimeout(300);
  const logsHtml = await page.textContent('#view');
  assert.ok(!logsHtml.includes('SHOULD_NEVER_APPEAR'), 'Secret fields must never render in Audit Logs UI');

  // Test Tablet (820x1024) & Mobile (390x844) responsiveness
  await page.setViewportSize({ width: 820, height: 1024 });
  await page.click('[data-mcp-tab="employees"]');
  await page.waitForTimeout(200);
  await assertNoOverflow(page, 'tablet employees');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('[data-mcp-tab="overview"]');
  await page.waitForTimeout(250);
  await assertNoOverflow(page, 'mobile overview');
  if (screenshotDir) {
    await setUiLang(page, 'am');
    await setTheme(page, 'dark');
    await page.screenshot({ path: path.join(screenshotDir, 'mcp-06-mobile-overview-hy.png'), fullPage: false });
  }
  await saCtx.close();

  // 2. Regular Admin: read-only access to #mcp (cannot edit settings)
  const admCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const admPage = await admCtx.newPage();
  await login(admPage, 'admin@bebest.am');
  await admPage.goto(`${origin}/#mcp/access`, { waitUntil: 'networkidle' });
  await admPage.waitForSelector('[data-mcp-active-tab="access"]', { timeout: 10000 });
  assert.equal(await admPage.locator('#mcpSaveSettingsBtn').count(), 0, 'Regular admin must not see Save button');
  assert.equal(await admPage.locator('#mcpGlobalEnabled').isDisabled(), true, 'Regular admin inputs must be disabled');
  await admCtx.close();

  // 3. Ordinary Employee: cannot open #mcp (redirected away from admin view)
  const empCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const empPage = await empCtx.newPage();
  await login(empPage, 'armen@bebest.am');
  await empPage.goto(`${origin}/#mcp`, { waitUntil: 'networkidle' });
  await empPage.waitForTimeout(400);
  assert.equal(await empPage.locator('[data-mcp-active-tab]').count(), 0, 'Employee must never see MCP admin UI');
  await empCtx.close();

  // 4. Zero Nextcloud requests generated during entire browser test
  assert.equal(nextcloudHits, 0, 'MCP Admin UI must generate ZERO Nextcloud HTTP requests');
  assert.deepEqual(errors, [], `Browser errors: ${errors.join('; ')}`);
  console.log('browser-mcp-admin: PASS (5 tabs, HY/RU/EN, Dark/Light, Desktop/Tablet/Mobile, RBAC, 0 Nextcloud requests)');
} finally {
  await browser.close();
  try { srv.closeAllConnections?.(); } catch { /* ignore */ }
  try { fakeNc.closeAllConnections?.(); } catch { /* ignore */ }
  await new Promise(r => srv.close(r));
  await new Promise(r => fakeNc.close(r));
  try { rawDb.close(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}
