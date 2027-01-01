import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { createApp } from '../../src/core/app.mjs';
import { diagnoseWorkspaceCustomizationLocal } from '../../src/diagnostics/diagnostics.mjs';
import { createEncryptedBackup } from '../../src/db/backup.mjs';

function makePng() {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = buf => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.from([0, 60, 120, 200, 0, 80, 140, 220, 0, 40, 90, 160, 100, 150, 240]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function reqJson(base, method, urlPath, { body, bearer } = {}) {
  const headers = { 'X-Requested-With': 'fetch' };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) return { status: res.status, headers: res.headers, json: await res.json() };
  return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
}

test('Personal workspace customization v2.1.7: isolation, validation, backgrounds, onboarding & Super Admin defaults', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-ws217-'));
  const mysql = createTestMysqlDb('ws217');
  const app = createApp({
    NODE_ENV: 'test',
    ...mysql.env,
    SMARTTECH_DATA_DIR: dir,
    ADMIN_EMAIL: 'sa@st.am',
    ADMIN_PASSWORD: 'SuperAdminPassword!2026',
    PORT: '0',
  });
  t.after(async () => {
    await app.stop();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const addr = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  const saLg = await reqJson(base, 'POST', '/api/v1/login', {
    body: { email: 'sa@st.am', password: 'SuperAdminPassword!2026', clientType: 'mobile' },
  });
  assert.equal(saLg.status, 200);
  const saTok = saLg.json.accessToken;

  const mkUser = async (name, email, access) => {
    const r = await reqJson(base, 'POST', '/api/v1/users', {
      bearer: saTok,
      body: { name, title: access, email, access },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    setTestUserPassword(app.db, r.json.id, 'StrongUserPass!2026');
    const lg = await reqJson(base, 'POST', '/api/v1/login', {
      body: { email, password: 'StrongUserPass!2026', clientType: 'mobile' },
    });
    assert.equal(lg.status, 200);
    return { id: r.json.id, token: lg.json.accessToken };
  };

  const mgr = await mkUser('Manager One', 'mgr@st.am', 'manager');
  const emp1 = await mkUser('Employee One', 'emp1@st.am', 'employee');
  const emp2 = await mkUser('Employee Two', 'emp2@st.am', 'employee');

  // Role-based template recommendations
  const empCfg = await reqJson(base, 'GET', '/api/me/workspace-config', { bearer: emp1.token });
  assert.equal(empCfg.status, 200);
  assert.equal(empCfg.json.recommendedTemplate, 'employee');
  assert.equal(empCfg.json.onboarding.status, 'not_started');

  const mgrCfg = await reqJson(base, 'GET', '/api/me/workspace-config', { bearer: mgr.token });
  assert.equal(mgrCfg.json.recommendedTemplate, 'project_management');

  // Security & validation: reject arbitrary CSS/URL/JS/unknown fields
  for (const bad of [
    { fontSize: 'huge' },
    { background: { type: 'solid', value: 'url(javascript:alert(1))' } },
    { background: { type: 'builtin', value: '../etc/passwd' } },
    { background: { type: 'default', blur: 999 } },
    { background: { type: 'default', fit: 'stretch' } },
    { background: { type: 'default', position: 'diagonal' } },
    { shortcuts: [{ id: 'x', label: 'Bad', target: 'javascript:alert(1)' }] },
    { navigation: { order: ['admin'] } },
  ]) {
    const r = await reqJson(base, 'PUT', '/api/me/workspace-config', { bearer: emp1.token, body: bad });
    assert.equal(r.status, 400, `must reject ${JSON.stringify(bad)}`);
  }

  // Scenic built-in backgrounds are available by default
  assert.ok(empCfg.json.builtinBackgrounds.includes('ararat-dawn'), 'scenic SVG background ararat-dawn must be listed');
  assert.ok(empCfg.json.builtinBackgrounds.includes('nordic-forest'), 'scenic SVG background nordic-forest must be listed');

  assert.equal(empCfg.json.workspaceConfig.proofLevel, 'medium');
  const badLevel = await reqJson(base, 'PUT', '/api/me/workspace-config', {
    bearer: emp1.token, body: { proofLevel: 'invalid' },
  });
  assert.equal(badLevel.status, 400);

  // Save personal workspace config for emp1 only (including fit & position)
  const save1 = await reqJson(base, 'PUT', '/api/me/workspace-config', {
    bearer: emp1.token,
    body: {
      fontSize: 'large',
      sidebarMode: 'compact',
      proofLevel: 'high',
      template: 'custom',
      background: { type: 'gradient', value: 'emerald-teal', brightness: 95, blur: 4, opacity: 85, fit: 'contain', position: 'top' },
      navigation: { order: ['mine', 'board', 'files'], hidden: ['archive'], pinned: ['mine', 'board'] },
      shortcuts: [{ id: 'sc1', label: 'My Tasks', target: 'mine' }],
      preferences: { theme: 'dark', accent: 'teal', language: 'am', startView: 'mine' },
    },
  });
  assert.equal(save1.status, 200, JSON.stringify(save1.json));
  assert.equal(save1.json.workspaceConfig.background.fit, 'contain');
  assert.equal(save1.json.workspaceConfig.background.position, 'top');

  // Verify isolation: emp2 still sees defaults!
  const emp2St = await reqJson(base, 'GET', '/api/state', { bearer: emp2.token });
  assert.equal(emp2St.json.me.workspaceConfig.proofLevel, 'medium');
  assert.equal(emp2St.json.me.workspaceConfig.fontSize, 'normal');
  assert.equal(emp2St.json.me.workspaceConfig.background.type, 'default');
  assert.equal(emp2St.json.me.preferences.theme, 'system');

  // Verify emp1 state persists across new session / device!
  const emp1Mob = await reqJson(base, 'POST', '/api/v1/login', {
    body: { email: 'emp1@st.am', password: 'StrongUserPass!2026', clientType: 'mobile' },
  });
  const emp1St = await reqJson(base, 'GET', '/api/state', { bearer: emp1Mob.json.accessToken });
  assert.equal(emp1St.json.me.workspaceConfig.proofLevel, 'high');
  assert.equal(emp1St.json.me.workspaceConfig.fontSize, 'large');
  assert.equal(emp1St.json.me.workspaceConfig.sidebarMode, 'compact');
  assert.equal(emp1St.json.me.workspaceConfig.background.value, 'emerald-teal');
  assert.equal(emp1St.json.me.preferences.language, 'am');

  // Background image upload: PNG accepted, SVG refused, strictly private to owner
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>').toString('base64');
  assert.equal((await reqJson(base, 'PUT', '/api/me/background', { bearer: emp1.token, body: { image: `data:image/svg+xml;base64,${svg}` } })).status, 400);

  const pngBuf = makePng();
  const upBg = await reqJson(base, 'PUT', '/api/me/background', {
    bearer: emp1.token,
    body: { image: `data:image/png;base64,${pngBuf.toString('base64')}`, width: 2, height: 2 },
  });
  assert.equal(upBg.status, 200);
  assert.equal(upBg.json.backgroundVersion, 1);
  assert.equal(upBg.json.storedOnDisk, true, 'background must be stored encrypted on disk, not bloated in MariaDB');

  // Verify encrypted disk storage & empty data_b64 in DB
  const bgRow1 = app.db.get('SELECT storage_key, data_b64 FROM user_workspace_backgrounds WHERE user_id = ?', emp1.id);
  assert.match(String(bgRow1.storage_key || ''), /^[0-9a-f-]{36}\.enc$/i);
  assert.equal(String(bgRow1.data_b64 || ''), '', 'MariaDB must not hold large base64 background blobs');
  const bgFile1 = path.join(app.cfg.uploadsDir, 'workspace-backgrounds', bgRow1.storage_key);
  assert.ok(fs.existsSync(bgFile1), 'encrypted background file must exist on disk');
  assert.equal(fs.readFileSync(bgFile1).subarray(0, 4).toString('ascii'), 'SWB1');

  // Encrypted backup includes the background file
  const bk = createEncryptedBackup(app.db, app.cfg, { kind: 'manual', verifyAfter: true, includeStorage: true });
  assert.ok(bk.attachmentsCount >= 1, 'backup must archive encrypted workspace background file');

  // Replacing deletes the old encrypted file cleanly
  const upBg2 = await reqJson(base, 'PUT', '/api/me/background', {
    bearer: emp1.token,
    body: { image: `data:image/png;base64,${pngBuf.toString('base64')}`, width: 2, height: 2 },
  });
  assert.equal(upBg2.status, 200);
  assert.equal(upBg2.json.backgroundVersion, 2);
  const bgRow2 = app.db.get('SELECT storage_key FROM user_workspace_backgrounds WHERE user_id = ?', emp1.id);
  assert.notEqual(bgRow2.storage_key, bgRow1.storage_key);
  assert.equal(fs.existsSync(bgFile1), false, 'replaced encrypted background file must be removed');
  const bgFile2 = path.join(app.cfg.uploadsDir, 'workspace-backgrounds', bgRow2.storage_key);
  assert.ok(fs.existsSync(bgFile2));

  const gotBg1 = await reqJson(base, 'GET', '/api/me/background?v=2', { bearer: emp1.token });
  assert.equal(gotBg1.status, 200);
  assert.equal(gotBg1.headers.get('content-type'), 'image/png');
  assert.match(gotBg1.headers.get('content-security-policy'), /sandbox/);
  assert.equal((await reqJson(base, 'GET', '/api/me/background?v=2', { bearer: emp2.token })).status, 404, 'another employee must not see emp1 background');

  // Legacy data_b64 row fallback still works seamlessly (v2.1.7/v2.1.8 upgrade compatibility)
  app.db.run(
    'INSERT INTO user_workspace_backgrounds (user_id, mime, data_b64, storage_key, width, height, size_bytes, version, updated_at) VALUES (?, ?, ?, NULL, 2, 2, ?, 1, ?)',
    emp2.id, 'image/png', pngBuf.toString('base64'), pngBuf.length, '2026-01-01 00:00:00'
  );
  const legacyBg = await reqJson(base, 'GET', '/api/me/background?v=1', { bearer: emp2.token });
  assert.equal(legacyBg.status, 200);
  assert.equal(legacyBg.headers.get('content-type'), 'image/png');
  assert.equal((await reqJson(base, 'DELETE', '/api/me/background', { bearer: emp2.token })).status, 200);

  // Onboarding lifecycle: in_progress -> skipped -> restart -> completed
  assert.equal((await reqJson(base, 'PUT', '/api/me/onboarding', { bearer: emp1.token, body: { status: 'in_progress', currentStep: 3, completedSteps: ['welcome', 'appearance'] } })).status, 200);
  assert.equal((await reqJson(base, 'PUT', '/api/me/onboarding', { bearer: emp1.token, body: { status: 'completed', currentStep: 7, seenTours: ['onboarding_main_tour'] } })).status, 200);

  // Admin RBAC: non-super-admin denied
  assert.equal((await reqJson(base, 'GET', '/api/admin/onboarding', { bearer: mgr.token })).status, 403);
  assert.equal((await reqJson(base, 'GET', '/api/admin/onboarding', { bearer: emp1.token })).status, 403);

  // Super Admin updates role defaults — MUST NOT overwrite emp1's personal preferences!
  const admUpd = await reqJson(base, 'PUT', '/api/admin/onboarding/defaults', {
    bearer: saTok,
    body: { onboardingEnabled: true, roleTemplates: { employee: 'minimal' }, featureHintsVersion: 2 },
  });
  assert.equal(admUpd.status, 200);
  const emp1AfterAdm = await reqJson(base, 'GET', '/api/me/workspace-config', { bearer: emp1.token });
  assert.equal(emp1AfterAdm.json.workspaceConfig.fontSize, 'large', 'admin default update must never overwrite existing personal settings');

  // Super Admin sees employee onboarding statuses & restarts onboarding
  const admList = await reqJson(base, 'GET', '/api/admin/onboarding', { bearer: saTok });
  assert.equal(admList.status, 200);
  assert.ok(admList.json.users.some(u => u.id === emp1.id && u.onboardingStatus === 'completed'));
  assert.equal((await reqJson(base, 'POST', `/api/admin/onboarding/users/${emp1.id}/restart`, { bearer: saTok, body: {} })).status, 200);
  assert.equal((await reqJson(base, 'GET', '/api/me/onboarding', { bearer: emp1.token })).json.onboarding.status, 'not_started');

  // Reset requires confirm: true
  assert.equal((await reqJson(base, 'POST', `/api/admin/onboarding/users/${emp1.id}/reset-workspace`, { bearer: saTok, body: {} })).status, 400);
  assert.equal((await reqJson(base, 'POST', `/api/admin/onboarding/users/${emp1.id}/reset-workspace`, { bearer: saTok, body: { confirm: true } })).status, 200);

  // Dashboard feed works without Nextcloud polling
  const feed = await reqJson(base, 'GET', '/api/workspace/dashboard-feed', { bearer: emp1.token });
  assert.equal(feed.status, 200);
  assert.ok(Array.isArray(feed.json.notifications));

  // Diagnostics integrity check healthy
  const diag = diagnoseWorkspaceCustomizationLocal(app.db);
  assert.equal(diag.status, 'healthy', JSON.stringify(diag));
});
