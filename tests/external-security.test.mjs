import './isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { signHealthProbe, verifyHealthProbe, isHealthyRelease } from '../lib/health-protocol.mjs';
import { healthDiagnostics } from '../src/health.mjs';
import { ensureSetupToken, verifySetupToken, consumeSetupToken, SETUP_TOKEN_TTL_MS } from '../src/setup.mjs';
import { serveStaticFile } from '../src/http.mjs';
import { createRoutes } from '../src/routes.mjs';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { applyRetentionPolicy, shouldCreateWeeklyBackup } from '../src/backup.mjs';
import { canUserAccessFile } from '../src/storage.mjs';
import { resolveExplicitAndTextMentions } from '../src/mentions.mjs';
import { runCpanelGitSync, runHealthWatchdogWithSelfHeal, quickHealthProbe } from '../lib/autoupdate.mjs';
import { installation } from '../lib/deployment.mjs';
import { admitRequest, drainRequests } from '../lib/maintenance.mjs';
import { openOperations, statusOf } from '../lib/operations.mjs';
import { pack } from '../lib/release.mjs';

test('locked production accepts complete injected configuration without reopening Setup', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-injected-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { NODE_ENV:'production', SHARED_DIR:dir, SETUP_LOCKED:'1', APP_URL:'https://example.test',
    DB_HOST:'127.0.0.1', DB_NAME:'fixture', DB_USER:'fixture', DB_PASSWORD:'fixture-password',
    DATA_ENCRYPTION_KEY:randomBytes(32).toString('hex'), AUTH_TOKEN_SECRET:randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY:randomBytes(32).toString('hex') };
  for (const allowSetupMode of [false, true]) {
    const cfg = loadConfig(env, { allowSetupMode });
    assert.equal(cfg.setupMode, false);
    assert.equal(cfg.setupLocked, true);
  }
  assert.throws(() => loadConfig({ ...env, AUTH_TOKEN_SECRET:'' }, { allowSetupMode:true }), /SETUP_LOCKED/);
});

test('health signatures bind method, path, timestamp and secret', () => {
  const key = randomBytes(32), url = new URL('https://example.test/api/v1/internal/health?probe=1');
  const headers = Object.fromEntries(Object.entries(signHealthProbe(key, url)).map(([k,v])=>[k.toLowerCase(),v]));
  const req = { method:'GET', headers };
  assert.equal(verifyHealthProbe(key,req,url),true);
  assert.equal(verifyHealthProbe(randomBytes(32),req,url),false);
  assert.equal(verifyHealthProbe(key,{...req,method:'POST'},url),false);
  assert.equal(verifyHealthProbe(key,req,new URL('https://example.test/api/health')),false);
  assert.equal(verifyHealthProbe(key,req,url,Date.now()+31_000),false);
});

test('public health strips infrastructure data and signed diagnostics require authorization', () => {
  const cfg = { authSecret:randomBytes(32), appVersion:'1.7.9', releaseInstance:'private-instance', webBuildId:'private-build' };
  const db = { get:()=>({healthy:1}), serverVersion:'private-db-version' };
  const routes=createRoutes(db,cfg);
  const invoke = name => {
    let status, body;
    const res={writeHead(n){status=n;},end(b){body=JSON.parse(b);}};
    routes.find(r=>r.method==='GET' && r.re.test(name)).handler({res,req:{method:'GET',headers:{}},url:new URL('https://example.test'+name)});
    return {status,body};
  };
  assert.deepEqual(invoke('/api/health'),{status:200,body:{ok:true,status:'healthy'}});
  assert.throws(()=>invoke('/api/internal/health'),e=>e.status===401);
  cfg.setupMode=true;
  assert.deepEqual(invoke('/api/health'),{status:503,body:{ok:false,status:'unavailable'}});
});

test('health diagnostics never reflect database exception secrets and reject setup readiness', () => {
  const cfg={releaseInstance:'id',appVersion:'1.7.9'};
  const result=healthDiagnostics({get(){throw new Error('secret password /private/path');}},cfg);
  assert.equal(result.ok,false);
  assert.doesNotMatch(JSON.stringify(result),/secret|private\/path/);
  assert.equal(isHealthyRelease({ok:true,instance:'id',version:'1.7.9',setupMode:true},'id','1.7.9'),false);
  assert.equal(isHealthyRelease({ok:true,instance:'id',version:'1.7.9',setupMode:false,status:'healthy',dbConnected:true},'id','1.7.9',{secure:true}),true);
});

test('setup tokens expire, are consumed once and cannot be used after setup lock', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'st-security-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cfg={sharedDir:dir,setupMode:true,setupLocked:false};
  const token=ensureSetupToken(cfg);
  assert.equal(verifySetupToken(cfg,token),true);
  assert.equal(consumeSetupToken(cfg,token),true);
  assert.equal(consumeSetupToken(cfg,token),false);
  const next=ensureSetupToken(cfg);
  const old=new Date(Date.now()-SETUP_TOKEN_TTL_MS-1000);
  fs.utimesSync(path.join(dir,'.setup-token'),old,old);
  assert.equal(verifySetupToken(cfg,next),false);
  cfg.setupLocked=true;
  assert.equal(ensureSetupToken(cfg),null);
  assert.equal(verifySetupToken(cfg,next),false);
});

test('static server denies secrets, source maps and disguised backups even inside public directory', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'st-public-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(const name of ['config.json','app.js.map','private.key','dump.sql','data.db','app.js.bak','private.key.js']) {
    fs.writeFileSync(path.join(dir,name),'PRIVATE');
    assert.throws(()=>serveStaticFile({publicDir:dir},{method:'GET'},{},new URL('http://localhost/'+name)),e=>e.status===403);
  }
  for(const name of ['/.env','/.git/config','/shared/config.js','/src/app.js']) {
    assert.throws(()=>serveStaticFile({publicDir:dir},{method:'GET'},{},new URL('http://localhost'+name)),e=>e.status===403);
  }
});

test('permanent setup marker prevents setup reactivation after configuration loss',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'st-locked-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'.setup-locked'),'configured\n');
  assert.throws(()=>loadConfig({NODE_ENV:'production',SHARED_DIR:dir},{allowSetupMode:true}),/SETUP_LOCKED/);
});

test('H08: invalid optional SMTP configuration disables mail instead of preventing app boot', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-smtp-lenient-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseEnv = {
    NODE_ENV: 'test',
    SHARED_DIR: dir,
    SMARTTECH_DATA_DIR: dir,
    DB_TYPE: 'mysql',
    DB_HOST: '127.0.0.1',
    DB_PORT: '1',
    DB_NAME: 'fixture',
    DB_USER: 'fixture',
    DB_PASSWORD: 'fixture-password',
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  };
  // Strict loadConfig still throws on invalid SMTP settings (Setup validation preserved)
  assert.throws(() => loadConfig({ ...baseEnv, SMTP_HOST: 'mail.example.invalid', SMTP_SECURE: 'bogus', SMTP_FROM: 'ops@example.invalid' }), /SMTP_SECURE/);

  // createApp boots cleanly with bad SMTP_PORT, SMTP_SECURE, SMTP_CA_FILE, and missing SMTP_USER
  for (const badSmtp of [
    { SMTP_HOST: 'mail.example.invalid', SMTP_PORT: '999999', SMTP_FROM: 'ops@example.invalid' },
    { SMTP_HOST: 'mail.example.invalid', SMTP_SECURE: 'none', SMTP_FROM: 'ops@example.invalid' },
    { SMTP_HOST: 'mail.example.invalid', SMTP_CA_FILE: path.join(dir, 'missing-ca.pem'), SMTP_FROM: 'ops@example.invalid' },
    { SMTP_HOST: 'mail.example.invalid', SMTP_PASSWORD: 'secret-without-user', SMTP_FROM: 'ops@example.invalid' },
  ]) {
    const app = createApp({ ...baseEnv, ...badSmtp });
    try {
      assert.equal(app.cfg.smtp.configured, false);
      assert.ok(app.cfg.smtp.error);
    } finally {
      await app.stop().catch(() => {});
    }
  }
});

test('H05: weekly check and retention require verified === true while preserving legacy null-verified files', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-h05-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const backupsDir = path.join(dir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });
  const cfg = {
    backupsDir,
    backupRetentionWeeklyDays: 28,
    backupRetentionWeeklyCount: 4,
    backupRetentionPreUpdate: 4,
    backupRetentionManual: 14,
  };
  const oldMs = Date.now() - 40 * 86_400_000;
  // Seed 6 old weekly backups with verified: null (missing positive verification)
  for (let i = 1; i <= 6; i++) {
    const base = `smarttech-weekly-2026100${i}-00000${i}`;
    const enc = path.join(backupsDir, `${base}.db.gz.enc`);
    const meta = path.join(backupsDir, `${base}.meta.json`);
    fs.writeFileSync(enc, `legacy-${i}`);
    fs.writeFileSync(meta, JSON.stringify({ backupId: base, kind: 'weekly', verified: null, createdAt: new Date(oldMs).toISOString() }));
    const ts = new Date(oldMs - i * 1000);
    fs.utimesSync(enc, ts, ts);
  }
  assert.equal(shouldCreateWeeklyBackup(cfg).needed, true, 'verified: null backup must not satisfy weekly schedule');
  const retentionBlocked = applyRetentionPolicy(cfg, 'weekly', { replacementVerified: true });
  assert.equal(retentionBlocked.count, 0, 'retention must not prune when no verified === true replacement exists');
  assert.equal(fs.readdirSync(backupsDir).filter(f => f.endsWith('.db.gz.enc')).length, 6);
});

test('M06: canUserAccessFile checks all linked discussion projects rather than LIMIT 1', () => {
  const file = { id: 77, ownerId: 99, scope: 'project', projectId: null, status: 'active' };
  const user = { id: 5, access: 'employee' };
  const smartDb = {
    all: sql => (sql.includes('FROM project_discussion_attachments') ? [{ projectId: 10 }, { projectId: 20 }] : []),
    get: (sql, projectId) => (sql.includes('FROM projects p') && projectId === 20 ? { 1: 1 } : undefined),
  };
  assert.equal(canUserAccessFile(smartDb, user, file), true);

  const deniedDb = {
    all: sql => (sql.includes('FROM project_discussion_attachments') ? [{ projectId: 10 }, { projectId: 30 }] : []),
    get: () => undefined,
  };
  assert.equal(canUserAccessFile(deniedDb, user, file), false);
});

test('M08: resolveExplicitAndTextMentions respects explicit ID among employees with identical names', () => {
  const candidates = [
    { id: 10, name: 'Иван Петров', email: 'ivan1@bebest.am', access: 'employee' },
    { id: 11, name: 'Иван Петров', email: 'ivan2@bebest.am', access: 'employee' },
    { id: 12, name: 'Елена Волкова', email: 'elena@bebest.am', access: 'employee' },
  ];
  assert.deepEqual(
    resolveExplicitAndTextMentions({
      candidates,
      text: '@Иван Петров проверь задачу',
      actorUserId: 1,
      explicitIds: [11],
      allowEmail: true,
      allowFirstName: true,
    }),
    [11]
  );
  assert.deepEqual(
    resolveExplicitAndTextMentions({
      candidates,
      text: '@Иван Петров @Иван Петров и @Елена Волкова',
      actorUserId: 1,
      explicitIds: [10, 11],
      allowEmail: true,
      allowFirstName: true,
    }),
    [10, 11, 12]
  );
});

test('N02 & N03: no-op cPanel Git sync avoids maintenance downtime and Setup Mode watchdog skips rollback', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-n02-n03-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctx = installation(path.join(home, 'app'));
  const curVersion = JSON.parse(fs.readFileSync(path.resolve('version.json'), 'utf8')).version;
  fs.writeFileSync(path.join(ctx.shared, '.env'), 'NODE_ENV=production\nAPP_URL=https://bebest.am\nDB_TYPE=mysql\nDB_HOST=127.0.0.1\nDB_NAME=pending\n');
  const ops = openOperations(ctx.shared);
  ops.close();

  const bundle = JSON.parse(pack(path.resolve('.')));
  const syncRes = await runCpanelGitSync(ctx, {
    repoDir: path.join(home, 'no-repo'),
    latest: async () => ({ version: curVersion, digest: bundle.digest, published: '2026-12-14T00:00:00Z' }),
    download: async () => { throw new Error('download must not run'); },
    health: async () => {},
  }, { actor: '1' });
  assert.equal(syncRes.latest.version, curVersion);
  const lease = admitRequest(ctx.shared);
  assert.equal(lease.status.active, false, 'no-op sync must not leave maintenance active');
  lease.release();
  const opsAfter = openOperations(ctx.shared);
  try {
    const st = statusOf(opsAfter);
    assert.equal(st.history[0].action, 'sync');
    assert.equal(st.history[0].state, 'done');
  } finally {
    opsAfter.close();
  }
  // Ensure drainRequests doesn't block after no-op sync
  const dbCheck = openOperations(ctx.shared);
  await drainRequests(dbCheck, { noticeMs: 0, timeoutMs: 50 });
  dbCheck.close();

  // N03: Setup Mode watchdog must never roll back active.json
  const relOld = randomUUID();
  const relNew = randomUUID();
  fs.mkdirSync(path.join(ctx.releases, relNew, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(ctx.releases, relNew, 'version.json'), JSON.stringify({ version: curVersion }));
  fs.writeFileSync(path.join(ctx.releases, relNew, 'lib', 'health-protocol.mjs'), '');
  fs.writeFileSync(ctx.pointer, JSON.stringify({ current: relNew, previous: relOld }));
  const wdSetup = await runHealthWatchdogWithSelfHeal(ctx, {
    quickHealth: async () => ({ ok: false, setupRequired: true, status: 503 }),
  }, 'https://bebest.am', { forceProbe: true });
  assert.equal(wdSetup.skippedRollback, true);
  assert.equal(wdSetup.reason, 'SETUP_REQUIRED');
  assert.equal(JSON.parse(fs.readFileSync(ctx.pointer, 'utf8')).current, relNew);

  // Verify quickHealthProbe parses 503 setup_required accurately without rollback
  fs.writeFileSync(path.join(ctx.shared, '.setup-session.key'), randomBytes(32).toString('hex'));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, status: 'setup_required', setupMode: true, instance: relNew }), { status: 503 });
  try {
    const probed = await quickHealthProbe(ctx, relNew, 'https://bebest.am');
    assert.equal(probed.ok, false);
    assert.equal(probed.setupRequired, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('N04 & N05: single task duplicate route, failed maintenance screen avoids forced reload, CI runs preview browser suite', async () => {
  const routesSrc = fs.readFileSync(path.resolve('src/routes.mjs'), 'utf8');
  const dupMatches = routesSrc.match(/route\(\s*'POST'\s*,\s*'\/api\/tasks\/:id\/duplicate'/g) || [];
  assert.equal(dupMatches.length, 1, 'duplicate task endpoint must be registered exactly once');

  const ciYml = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
  assert.match(ciYml, /node\s+tests\/browser-file-preview\.mjs/);

  // Verify public/maintenance.js handles state === "failed" without calling location.replace
  const makeEl = tag => ({
    tagName: tag.toUpperCase(),
    textContent: '',
    hidden: false,
    open: false,
    value: 0,
    children: [],
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener() {},
    showModal() { this.open = true; },
    close() { this.open = false; },
    append(el) { this.children.push(el); },
    get firstElementChild() { return this.children[0]; },
    remove() {},
    querySelector(sel) {
      return this._sub?.[sel] || null;
    },
    set innerHTML(v) {
      const mk = () => makeEl('div');
      this._sub = {
        h2: mk(), p: mk(), progress: mk(), ol: mk(), small: mk(),
        '.maintenance-actions': mk(), '#maintenanceDismiss': mk(),
      };
    },
  });
  let replaceCount = 0;
  let maintPayload = { active: true, ready: true, state: 'running', phase: 'building', progress: 50, version: '1.8.1', build: 'b1' };
  const store = new Map();
  const win = {
    SmartTechPwaUpdate: null,
    AppI18n: { locale: 'ru-RU', translate: s => s },
    addEventListener() {},
  };
  const doc = {
    hidden: false,
    activeElement: null,
    body: makeEl('body'),
    addEventListener() {},
    createElement: makeEl,
    querySelector(sel) {
      if (sel === 'meta[name="app-build"]') return { content: 'b1' };
      if (sel === 'meta[name="app-version"]') return { content: '1.8.1' };
      return null;
    },
  };
  const ctx = {
    window: win,
    document: doc,
    location: { href: 'https://bebest.am/#board', replace: () => { replaceCount++; } },
    history: { replaceState() {} },
    sessionStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
    URL,
    AbortSignal,
    setInterval: () => 0,
    setTimeout,
    clearTimeout,
    navigator: {},
    fetch: async () => ({ ok: true, json: async () => maintPayload }),
  };
  vm.runInNewContext(fs.readFileSync(path.resolve('public/maintenance.js'), 'utf8'), ctx);
  // Wait for initial auto-check invoked by maintenance.js IIFE to settle before asserting state
  for (let i = 0; i < 6; i++) await Promise.resolve();
  if (!win.SmartTechMaintenance.active) await win.SmartTechMaintenance.check();
  assert.equal(win.SmartTechMaintenance.active, true);
  maintPayload = { active: false, ready: true, state: 'failed', phase: 'failed', progress: 100, version: '1.8.1', build: 'b1' };
  await win.SmartTechMaintenance.check();
  assert.equal(replaceCount, 0, 'failed update must not trigger forced page reload');
  assert.equal(win.SmartTechMaintenance.active, false);
  const overlayEl = doc.body.children[0];
  assert.equal(overlayEl.querySelector('.maintenance-actions').hidden, false, 'dismiss action must be visible on failed update');
  overlayEl.querySelector('#maintenanceDismiss').onclick();
  assert.equal(overlayEl.open, false);
});
