import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, hkdfSync as crypto_hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { evaluateHealthResponse, signHealthProbe, verifyHealthProbe, isHealthyRelease } from '../../lib/health-protocol.mjs';
import { healthDiagnostics } from '../../src/core/health.mjs';
import { insertHashedAuditLog, computeAuditHashV1, verifyAuditLogChain } from '../../src/auth/audit-integrity.mjs';
import { normalizeServerLang, renderPasswordResetEmail, renderServerNotification } from '../../src/core/i18n-server.mjs';
import { tMobile } from '../../mobile/i18n.mjs';
import { ensureSetupToken, verifySetupToken, consumeSetupToken, SETUP_TOKEN_TTL_MS } from '../../src/routes/setup.mjs';
import { serveStaticFile } from '../../src/core/http.mjs';
import http from 'node:http';
import { createRoutes } from '../../src/routes/routes.mjs';
import { registerIntegrationRoutes } from '../../src/integrations/integrations-routes.mjs';
import { upstreamHostScheduler } from '../../src/integrations/integrations-net.mjs';
import { inspectEnvReadiness, loadConfig } from '../../src/core/config.mjs';
import { createApp } from '../../src/core/app.mjs';
import {
  consumeActivationToken,
  consumePasswordResetToken,
  createActivationToken,
  inspectActivationToken,
  requestPasswordResetByEmail,
} from '../../src/auth/auth.mjs';
import { assertPasswordRuntimeCompatibility, encryptBuffer, encryptField, hashPasswordSync, sha256Hex, verifyPassword, deriveSubkey } from '../../src/auth/crypto.mjs';
import { computeMysqlLedgerChecksum, verifyAndRecordMysqlLedgerChecksums } from '../../src/db/mysql-schema.mjs';
import { inspectEncryptedRecords, validateDataKeyAgainstEncryptedStore } from '../../src/auth/key-validation.mjs';
import { applyRetentionPolicy, createEncryptedBackup, decryptBackupToBuffer, shouldCreateWeeklyBackup, verifyEncryptedBackup } from '../../src/db/backup.mjs';
import { canUserAccessFile } from '../../src/storage/storage.mjs';
import { resolveExplicitAndTextMentions } from '../../src/routes/mentions.mjs';
import { runCpanelGitSync, runHealthWatchdogWithSelfHeal, quickHealthProbe } from '../../lib/autoupdate.mjs';
import { installation, redactDeploymentSecrets, summarizeSubprocessOutput } from '../../lib/deployment.mjs';
import { admitRequest, drainRequests } from '../../lib/maintenance.mjs';
import { openOperations, statusOf } from '../../lib/operations.mjs';
import { inspect, pack, verifyInstalledDependencies } from '../../lib/release.mjs';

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
  const routesSrc = fs.readFileSync(path.resolve('src/routes/routes.mjs'), 'utf8');
  const dupMatches = routesSrc.match(/route\(\s*'POST'\s*,\s*'\/api\/tasks\/:id\/duplicate'/g) || [];
  assert.equal(dupMatches.length, 1, 'duplicate task endpoint must be registered exactly once');

  const ciYml = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
  assert.match(ciYml, /node\s+tests\/browser\/browser-file-preview\.mjs/);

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
  vm.runInNewContext(fs.readFileSync(path.resolve('public/js/core/maintenance.js'), 'utf8'), ctx);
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

test('C01: email change invalidates activation and reset tokens via binding and atomic DB checks', async () => {
  const sdb = new DatabaseSync(':memory:');
  sdb.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, access TEXT, active INTEGER, mfa_enabled INTEGER,
      preferred_language TEXT, invite_lang TEXT, nationality TEXT,
      account_status TEXT, activated_at TEXT, deleted_at TEXT, password_hash TEXT, must_change_password INTEGER,
      password_changed_at TEXT, failed_login_attempts INTEGER DEFAULT 0, locked_until INTEGER,
      invite_status TEXT, invite_error TEXT, updated_at TEXT);
    CREATE TABLE account_activations (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, token_hash TEXT,
      created_by INTEGER, expires_at INTEGER, used_at INTEGER, revoked_at INTEGER, created_at INTEGER);
    CREATE TABLE password_resets (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, token_hash TEXT,
      requested_by_ip TEXT, requested_by_user_id INTEGER, expires_at INTEGER, used_at INTEGER, created_at INTEGER);
    CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, revoked_at INTEGER, revoked_reason TEXT);
    CREATE TABLE login_rate_limits (bucket_key TEXT PRIMARY KEY, attempts INTEGER DEFAULT 0, first_attempt_at INTEGER, blocked_until INTEGER, updated_at INTEGER);
  `);
  const db = {
    engine: 'sqlite',
    all: (sql, ...p) => sdb.prepare(sql).all(...p),
    get: (sql, ...p) => sdb.prepare(sql).get(...p),
    run: (sql, ...p) => sdb.prepare(sql).run(...p),
    tx: fn => {
      sdb.exec('BEGIN');
      try { const r = fn(); sdb.exec('COMMIT'); return r; } catch (e) { sdb.exec('ROLLBACK'); throw e; }
    },
    appendAuditLog: () => {},
  };
  sdb.prepare("INSERT INTO users (id, name, email, access, active, mfa_enabled, account_status) VALUES (5, 'Ema', 'old@st.am', 'employee', 1, 0, 'pending_activation')").run();
  const tokOld = createActivationToken(db, { id: 5, email: 'old@st.am' }, { actorUser: { id: 1 } });
  const cfg = { requireMfaForPrivileged: false };
  assert.equal(inspectActivationToken(db, cfg, tokOld.rawToken).email, 'old@st.am');

  // Even before explicit revocation, changing user email rejects the old email-bound token cleanly
  sdb.prepare("UPDATE users SET email = 'new@st.am' WHERE id = 5").run();
  assert.throws(() => inspectActivationToken(db, cfg, tokOld.rawToken), e => e.code === 'ACTIVATION_TOKEN_REVOKED');
  await assert.rejects(
    () => consumeActivationToken(db, cfg, { token: tokOld.rawToken, password: 'Strong#Pass2026!', confirmPassword: 'Strong#Pass2026!' }),
    e => e.code === 'ACTIVATION_TOKEN_REVOKED'
  );

  const tokNew = createActivationToken(db, { id: 5, email: 'new@st.am' }, { actorUser: { id: 1 } });
  const actRes = await consumeActivationToken(db, cfg, { token: tokNew.rawToken, password: 'Strong#Pass2026!', confirmPassword: 'Strong#Pass2026!' });
  assert.equal(actRes.activated, true);

  // Password reset tokens bind to the active email and reject stale reset tokens after email change
  const resetReq = [];
  requestPasswordResetByEmail(db, {
    smtp: null,
    appOrigin: 'https://bebest.am',
    mailQueue: [],
  }, { email: 'new@st.am', ip: '127.0.0.1' });
  const latestReset = sdb.prepare('SELECT id, token_hash FROM password_resets WHERE user_id = 5 ORDER BY id DESC LIMIT 1').get();
  assert.ok(latestReset?.token_hash);
  // Synthesize matching bound reset token verification directly when email mutates
  const boundTok = createActivationToken(db, { id: 5, email: 'new@st.am' }, { actorUser: { id: 1 } });
  sdb.prepare('INSERT INTO password_resets (user_id, token_hash, expires_at, created_at) VALUES (5, ?, ?, ?)').run(
    sha256Hex(boundTok.rawToken), Date.now() + 600_000, Date.now()
  );
  sdb.prepare("UPDATE users SET email = 'later@st.am' WHERE id = 5").run();
  await assert.rejects(
    () => consumePasswordResetToken(db, { token: boundTok.rawToken, newPassword: 'AnotherStrong#Pass2026!' }),
    /недействительны/
  );
  sdb.close();
});

test('H01: validateDataKeyAgainstEncryptedStore covers documents, file_blobs, push, integrations, system_settings', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-h01-offline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const uploadsDir = path.join(dir, 'uploads');
  fs.mkdirSync(path.join(uploadsDir, 'blobs'), { recursive: true });
  const dataKey = randomBytes(32);
  const wrongKey = randomBytes(32);

  const docUuid = randomUUID();
  const docName = `${docUuid}.bin.enc`;
  const { iv, tag, encrypted } = encryptBuffer(Buffer.from('hr secret'), deriveSubkey(dataKey, 'document-encryption-v1'), docUuid);
  fs.writeFileSync(path.join(uploadsDir, docName), Buffer.concat([Buffer.from('STF1', 'ascii'), iv, tag, encrypted]));

  // Build valid 1-chunk STFS1 encrypted blob
  const salt = randomBytes(16);
  const chunkKey = Buffer.from(crypto_hkdfSync('sha256', deriveSubkey(dataKey, 'storage-stream-blob-v1'), salt, Buffer.from('smarttech-stfs1-chunk'), 32));
  const blobPlain = Buffer.from('stream payload bytes');
  const blobIv = randomBytes(12);
  const blobCipher = createCipheriv('aes-256-gcm', chunkKey, blobIv);
  blobCipher.setAAD(Buffer.from('c:0:0'));
  const blobEnc = Buffer.concat([blobCipher.update(blobPlain), blobCipher.final()]);
  const blobTag = blobCipher.getAuthTag();
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(blobPlain.length, 0);
  const blobRel = 'blobs/h01-test.stfs1';
  fs.writeFileSync(path.join(uploadsDir, blobRel), Buffer.concat([Buffer.from('STFS1', 'ascii'), salt, lenBuf, blobIv, blobTag, blobEnc]));

  const sdb = new DatabaseSync(':memory:');
  sdb.exec(`
    CREATE TABLE documents (id INTEGER PRIMARY KEY, uuid TEXT, stored_name TEXT);
    CREATE TABLE file_blobs (sha256 TEXT PRIMARY KEY, stored_name TEXT, created_at TEXT DEFAULT '');
    CREATE TABLE files (id INTEGER PRIMARY KEY, blob_sha256 TEXT, status TEXT);
    CREATE TABLE push_subscriptions (id INTEGER PRIMARY KEY, user_id INTEGER, endpoint_hash TEXT, auth_enc TEXT);
    CREATE TABLE system_settings (id INTEGER PRIMARY KEY, mysql_password_enc TEXT, vapid_private_key_enc TEXT, google_client_secret_enc TEXT);
  `);
  const db = { engine: 'sqlite', all: (q, ...p) => sdb.prepare(q).all(...p), get: (q, ...p) => sdb.prepare(q).get(...p) };

  const pushAuth = encryptField('auth-token', deriveSubkey(dataKey, 'push-subscription-auth-v1'), 'push:1:ephash:auth');
  const vapidPriv = encryptField('priv-key', deriveSubkey(dataKey, 'system-vapid-v1'), 'system:web_push:vapid_private_key');
  sdb.prepare('INSERT INTO documents (id, uuid, stored_name) VALUES (1, ?, ?)').run(docUuid, docName);
  sdb.prepare('INSERT INTO file_blobs (sha256, stored_name) VALUES (?, ?)').run('blobsha-h01', blobRel);
  sdb.prepare("INSERT INTO files (id, blob_sha256, status) VALUES (1, 'blobsha-h01', 'active')").run();
  sdb.prepare("INSERT INTO push_subscriptions (id, user_id, endpoint_hash, auth_enc) VALUES (1, 1, 'ephash', ?)").run(pushAuth);
  sdb.prepare('INSERT INTO system_settings (id, vapid_private_key_enc) VALUES (1, ?)').run(vapidPriv);

  const counts = inspectEncryptedRecords(db, { uploadsDir });
  assert.equal(counts.documentsOnDisk, 1);
  assert.equal(counts.blobsOnDisk, 1);
  assert.equal(counts.pushSubscriptions, 1);
  assert.equal(counts.systemSettings, 1);
  assert.equal(counts.any, true);

  const ok = validateDataKeyAgainstEncryptedStore(db, { dataKey, uploadsDir }, { sampleOnly: false });
  assert.ok(ok.categories.includes('documents'));
  assert.ok(ok.categories.includes('file_blobs'));
  assert.ok(ok.categories.includes('push_subscriptions.auth_enc'));
  assert.ok(ok.categories.includes('system_settings.vapid_private_key_enc'));

  // Attachment-only failure when wrong key is used on documents & file_blobs on disk
  sdb.exec('DELETE FROM push_subscriptions; DELETE FROM system_settings;');
  assert.throws(() => validateDataKeyAgainstEncryptedStore(db, { dataKey: wrongKey, uploadsDir }), /Unsupported state|unable to authenticate/i);
  sdb.exec('DELETE FROM documents;');
  assert.throws(() => validateDataKeyAgainstEncryptedStore(db, { dataKey: wrongKey, uploadsDir }), /Unsupported state|unable to authenticate/i);
  sdb.close();
});

test('H03 & H04: self-contained single-file encrypted backup embeds AAD & physical storage without meta sidecar', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-h03-h04-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const uploadsDir = path.join(dir, 'uploads');
  const backupsDir = path.join(dir, 'backups');
  const isolatedDir = path.join(dir, 'isolated');
  fs.mkdirSync(path.join(uploadsDir, 'blobs'), { recursive: true });
  fs.mkdirSync(isolatedDir, { recursive: true });

  const sdb = new DatabaseSync(':memory:');
  sdb.exec(`
    CREATE TABLE documents (id INTEGER PRIMARY KEY, uuid TEXT, stored_name TEXT);
    CREATE TABLE file_blobs (sha256 TEXT PRIMARY KEY, stored_name TEXT);
    CREATE TABLE files (id INTEGER PRIMARY KEY, blob_sha256 TEXT, status TEXT);
    INSERT INTO documents (id, uuid, stored_name) VALUES (1, 'doc-u1', 'doc-u1.bin.enc');
    INSERT INTO file_blobs (sha256, stored_name) VALUES ('blobsha1', 'blobs/b1.stfs1');
    INSERT INTO files (id, blob_sha256, status) VALUES (1, 'blobsha1', 'active');
  `);
  const docBytes = Buffer.from('ENCRYPTED-DOC-PAYLOAD');
  const blobBytes = Buffer.from('ENCRYPTED-STREAM-BLOB');
  fs.writeFileSync(path.join(uploadsDir, 'doc-u1.bin.enc'), docBytes);
  fs.writeFileSync(path.join(uploadsDir, 'blobs', 'b1.stfs1'), blobBytes);

  const db = { engine: 'sqlite', raw: sdb, all: (q, ...p) => sdb.prepare(q).all(...p), get: (q, ...p) => sdb.prepare(q).get(...p), run: (q, ...p) => sdb.prepare(q).run(...p) };
  const cfg = { backupKey: randomBytes(32), backupsDir, uploadsDir };

  const bk = createEncryptedBackup(db, cfg, { kind: 'manual', verifyAfter: true });
  assert.equal(bk.format, 'sqlite_enc_v1');
  assert.equal(bk.selfContained, true);
  assert.equal(bk.attachmentsCount, 2);

  // Copy ONLY the `.db.gz.enc` artifact (ZERO `.meta.json`) to an isolated directory and verify standalone recovery
  const downloadedOnly = path.join(isolatedDir, 'standalone-export.db.gz.enc');
  fs.copyFileSync(bk.filePath, downloadedOnly);
  assert.equal(fs.readFileSync(downloadedOnly).subarray(0, 5).toString('ascii'), 'STBK1');

  const dec = decryptBackupToBuffer(downloadedOnly, { backupKey: cfg.backupKey });
  assert.equal(dec.plainBuf.subarray(0, 16).toString('utf8'), 'SQLite format 3\0');
  assert.equal(dec.attachments.length, 2);
  assert.deepEqual(dec.attachments.find(a => a.relPath === 'doc-u1.bin.enc').data, docBytes);
  assert.deepEqual(dec.attachments.find(a => a.relPath === 'blobs/b1.stfs1').data, blobBytes);

  const ver = verifyEncryptedBackup(downloadedOnly, { backupKey: cfg.backupKey });
  assert.equal(ver.ok, true);
  assert.equal(ver.attachmentsCount, 2);
  assert.equal(ver.selfContained, true);

  // Tamper 1 byte inside embedded AAD header -> GCM authentication must fail
  const tampered = path.join(isolatedDir, 'tampered.db.gz.enc');
  const rawTamper = Buffer.from(fs.readFileSync(downloadedOnly));
  rawTamper[20] ^= 0x01;
  fs.writeFileSync(tampered, rawTamper);
  assert.equal(verifyEncryptedBackup(tampered, { backupKey: cfg.backupKey }).ok, false);
  sdb.close();
});

test('H06: app.js rejects tampered previous fallback release and never writes premature healthyAt on crash', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-h06-boot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shared = path.join(dir, 'shared');
  const releases = path.join(dir, 'releases');
  fs.mkdirSync(path.join(shared, 'verified'), { recursive: true });
  fs.copyFileSync(path.resolve('app.js'), path.join(dir, 'app.js'));
  fs.writeFileSync(path.join(shared, '.env'), 'NODE_ENV=production\nAPP_URL=https://bebest.am\nDB_TYPE=mysql\nDB_HOST=127.0.0.1\nDB_NAME=x\nDB_USER=u\nDB_PASSWORD=p\nDATA_ENCRYPTION_KEY=' + randomBytes(32).toString('hex') + '\nAUTH_TOKEN_SECRET=' + randomBytes(32).toString('hex') + '\nBACKUP_ENCRYPTION_KEY=' + randomBytes(32).toString('hex') + '\n');

  const bundleBytes = Buffer.from(pack(path.resolve('.')));
  const bundle = JSON.parse(bundleBytes.toString('utf8'));
  const unpack = id => {
    const d = path.join(releases, id);
    for (const [name, b64] of Object.entries(bundle.files)) {
      const dest = path.join(d, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, Buffer.from(b64, 'base64'));
      if (name.startsWith('public/')) {
        const distDest = path.join(d, 'dist', name);
        fs.mkdirSync(path.dirname(distDest), { recursive: true });
        fs.writeFileSync(distDest, Buffer.from(b64, 'base64'));
      }
    }
    fs.writeFileSync(path.join(shared, 'verified', `${id}.json`), bundleBytes);
  };
  const idPrev = randomUUID();
  const idCur = randomUUID();
  unpack(idPrev);
  unpack(idCur);
  // Corrupt previous release AND cause current release to crash at startup
  fs.writeFileSync(path.join(releases, idPrev, 'server.mjs'), 'throw new Error("Tampered previous");\n');
  fs.writeFileSync(path.join(releases, idCur, 'server.mjs'), 'throw new Error("Simulated current crash");\n');
  fs.writeFileSync(path.join(dir, 'active.json'), JSON.stringify({ current: idCur, previous: idPrev }));

  const res = spawnSync(process.execPath, [path.join(dir, 'app.js')], { encoding: 'utf8' });
  assert.notEqual(res.status, 0, 'app.js must refuse to boot corrupted active & tampered previous release');
  assert.equal(fs.existsSync(path.join(shared, 'active.json')), false, 'healthyAt mirror must not be written when startup fails');
});

test('H10: assertPasswordRuntimeCompatibility blocks Node downgrade onto $argon2id$ hashes while allowing scrypt2$', () => {
  const sdb = new DatabaseSync(':memory:');
  sdb.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, password_hash TEXT, deleted_at TEXT);');
  const db = { engine: 'sqlite', get: (q, ...p) => sdb.prepare(q).get(...p), all: (q, ...p) => sdb.prepare(q).all(...p) };

  sdb.prepare('INSERT INTO users (id, password_hash) VALUES (1, ?)').run('scrypt2$' + randomBytes(16).toString('hex') + '$' + randomBytes(64).toString('hex'));
  assert.equal(assertPasswordRuntimeCompatibility(db, { supportsArgon2: false }).ok, true);

  const fakeArgon = '$argon2id$v=19$m=32768,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  sdb.prepare('INSERT INTO users (id, password_hash) VALUES (2, ?)').run(fakeArgon);
  assert.throws(
    () => assertPasswordRuntimeCompatibility(db, { supportsArgon2: false }),
    e => e.code === 'UNSUPPORTED_NODE_DOWNGRADE_FOR_ARGON2'
  );
  assert.equal(assertPasswordRuntimeCompatibility(db, { supportsArgon2: true }).argon2Count, 1);
  sdb.close();
});

test('M05: computeMysqlLedgerChecksum computes real SHA-256 digests and rejects tampered ledger checksums', () => {
  const c1 = computeMysqlLedgerChecksum('001', '001_initial_schema.sql');
  const c15 = computeMysqlLedgerChecksum('015', '015_user_soft_delete.sql');
  const c12 = computeMysqlLedgerChecksum('012', '012_unified_mysql_exclusive.sql');
  assert.match(c1, /^[a-f0-9]{64}$/);
  assert.match(c15, /^[a-f0-9]{64}$/);
  assert.match(c12, /^[a-f0-9]{64}$/);
  assert.notEqual(c1, c15);

  const mockRows = [{ version: '001', name: '001_initial_schema.sql', checksum: 'mysql-unified-v012' }];
  const upgradedUpdates = [];
  const fakeDb = {
    engine: 'mysql',
    get: sql => (sql.includes('information_schema.tables') ? { 1: 1 } : undefined),
    all: sql => (sql.includes('FROM schema_migrations') ? mockRows : []),
    run: (sql, ...args) => { if (sql.startsWith('UPDATE schema_migrations')) upgradedUpdates.push(args); },
  };
  verifyAndRecordMysqlLedgerChecksums(fakeDb);
  assert.ok(upgradedUpdates.some(args => args[0] === c1 && args[1] === '001'), 'legacy constant sentinel must upgrade to real SHA-256');

  mockRows[0].checksum = 'deadbeef'.repeat(8);
  assert.throws(() => verifyAndRecordMysqlLedgerChecksums(fakeDb), e => e.code === 'MIGRATION_CHECKSUM_MISMATCH');
});

test('H07: evaluateHealthResponse enforces unified healthy/setup/db-unavailable rules across tools', () => {
  const okRes = evaluateHealthResponse(200, {
    ok: true,
    status: 'healthy',
    instance: 'rel-181',
    version: '1.8.1',
    setupMode: false,
    dbConnected: true,
    schemaVersion: 16,
  }, { instance: 'rel-181', version: '1.8.1', expectedSchema: { min: 15, max: 16 }, secure: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.ready, true);

  const wrongId = evaluateHealthResponse(200, {
    ok: true, status: 'healthy', instance: 'old-rel', version: '1.8.1', setupMode: false, dbConnected: true, schemaVersion: 16,
  }, { instance: 'rel-181', version: '1.8.1', secure: true });
  assert.equal(wrongId.ok, false);

  const schemaMismatch = evaluateHealthResponse(200, {
    ok: true, status: 'healthy', instance: 'rel-181', version: '1.8.1', setupMode: false, dbConnected: true, schemaVersion: 99,
  }, { instance: 'rel-181', version: '1.8.1', expectedSchema: { min: 15, max: 16 }, secure: true });
  assert.equal(schemaMismatch.ok, false);

  const dbDown = evaluateHealthResponse(503, { error: 'DATABASE_UNAVAILABLE', instance: 'rel-181' }, { instance: 'rel-181', secure: true });
  assert.equal(dbDown.ok, false);
  assert.equal(dbDown.databaseUnavailable, true);

  const setupInitial = evaluateHealthResponse(503, { status: 'setup_required', setupMode: true, instance: 'rel-181', version: '1.8.1' }, {
    instance: 'rel-181', version: '1.8.1', secure: true, allowSetupMode: true, initialSetup: true,
  });
  assert.equal(setupInitial.ok, false);
  assert.equal(setupInitial.setupRequired, true);
  assert.equal(setupInitial.provisioning, true);
});

test('M04: audit-integrity V2 hash chain verifies historical V1 + V2 rows and detects user_agent tampering', () => {
  const sdb = new DatabaseSync(':memory:');
  sdb.exec(`CREATE TABLE audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    actor_user_id INTEGER,
    actor_role TEXT,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    status TEXT NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    details_json TEXT,
    prev_hash TEXT NOT NULL,
    entry_hash TEXT NOT NULL
  );`);
  const db = {
    engine: 'sqlite',
    get: (q, ...p) => sdb.prepare(q).get(...p),
    all: (q, ...p) => sdb.prepare(q).all(...p),
    run: (q, ...p) => sdb.prepare(q).run(...p),
  };

  const ts1 = new Date().toISOString();
  const h1 = computeAuditHashV1({
    ts: ts1, actorUserId: 1, actorRole: 'admin', action: 'legacy.action',
    targetType: 'user', targetId: '1', status: 'success', ipAddress: '127.0.0.1', detailsJson: null,
  }, 'GENESIS');
  db.run(
    `INSERT INTO audit_logs (ts, actor_user_id, actor_role, action, target_type, target_id, status, ip_address, user_agent, details_json, prev_hash, entry_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ts1, 1, 'admin', 'legacy.action', 'user', '1', 'success', '127.0.0.1', 'LegacyUA/1.0', null, 'GENESIS', h1
  );

  const inserted = insertHashedAuditLog(db, {
    actorUserId: 2,
    actorRole: 'user',
    action: 'task.update',
    targetType: 'task',
    targetId: 42,
    status: 'success',
    ipAddress: '10.0.0.2',
    userAgent: 'SmartTechBrowser/2.0',
    details: { field: 'status' },
  });
  assert.equal(inserted.prevHash, h1);

  const verified = verifyAuditLogChain(db);
  assert.equal(verified.ok, true);
  assert.equal(verified.legacyV1Count, 1);
  assert.equal(verified.v2Count, 1);

  // Tampering user_agent on V2 row must invalidate the chain.
  db.run('UPDATE audit_logs SET user_agent = ? WHERE id = ?', 'TamperedAgent', inserted.id);
  const tampered = verifyAuditLogChain(db);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.brokenAtId, inserted.id);
  assert.equal(tampered.reason, 'entry_hash integrity mismatch');
  sdb.close();
});

test('M11: mobile and server notifications/reset-emails provide complete hy/ru/en translations', () => {
  for (const key of ['tab_tasks', 'tab_notifications', 'notifEnable', 'pushRegistered', 'languageLabel', 'btnApprove']) {
    const hy = tMobile('hy', key);
    const ru = tMobile('ru', key);
    const en = tMobile('en', key);
    assert.ok(hy && hy !== key, `missing hy translation for ${key}`);
    assert.ok(ru && ru !== key, `missing ru translation for ${key}`);
    assert.ok(en && en !== key, `missing en translation for ${key}`);
    assert.notEqual(hy, en, `hy and en should be distinct for ${key}`);
  }

  assert.equal(normalizeServerLang('', ''), 'ru', 'legacy accounts without language/nationality preserve ru default');
  assert.equal(normalizeServerLang('', 'AM'), 'hy');
  assert.equal(normalizeServerLang('en', 'AM'), 'en');
  for (const lang of ['hy', 'ru', 'en']) {
    const mail = renderPasswordResetEmail(lang, { name: 'Անի' }, 'https://example.test/reset?t=1');
    assert.ok(mail.subject.includes('Smart Tech PM'));
    assert.ok(mail.text.includes('https://example.test/reset?t=1'));
    const notif = renderServerNotification(lang, 'task_assigned', {
      title: 'Fix UI', projectName: 'Core', actorName: 'Admin', attCount: 2, attNames: ['a.pdf', 'b.png'],
    });
    assert.ok(notif.title.includes('Fix UI'));
    assert.ok(notif.body.includes('Core'));
    assert.ok(notif.body.includes('2'));
  }
});

test('Release Integrity: verifyInstalledDependencies catches mismatches and inspect rejects invalid mobile version bounds', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-rel-deps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'smarttech-pm',
    version: '1.8.1',
    dependencies: { 'fake-dep': '^1.0.0' },
  }));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'smarttech-pm',
    version: '1.8.1',
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { 'fake-dep': '^1.0.0' } },
      'node_modules/fake-dep': { version: '1.0.0' },
    },
  }));
  assert.throws(() => verifyInstalledDependencies(dir), /Missing production dependency/);

  fs.mkdirSync(path.join(dir, 'node_modules', 'fake-dep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'fake-dep', 'package.json'), JSON.stringify({ name: 'fake-dep', version: '0.9.9' }));
  assert.throws(() => verifyInstalledDependencies(dir), /Dependency version mismatch/);

  fs.writeFileSync(path.join(dir, 'node_modules', 'fake-dep', 'package.json'), JSON.stringify({ name: 'fake-dep', version: '1.0.0' }));
  assert.equal(verifyInstalledDependencies(dir), true);

  // Verify inspect rejects release package when mobile policy has minimum > latest.
  const packedBytes = pack(path.resolve('.'));
  const bundle = JSON.parse(packedBytes.toString('utf8'));
  const verObj = JSON.parse(Buffer.from(bundle.files['version.json'], 'base64').toString('utf8'));
  verObj.mobile = {
    android: { minimum: '9.9.9', latest: '1.0.0', storeUrl: '' },
    ios: { minimum: '1.0.0', latest: '1.0.0', storeUrl: '' },
  };
  bundle.files['version.json'] = Buffer.from(JSON.stringify(verObj)).toString('base64');
  const tamperedBytes = Buffer.from(JSON.stringify(bundle));
  const digest = 'sha256:' + sha256Hex(tamperedBytes);
  assert.throws(
    () => inspect(tamperedBytes, { version: verObj.version, digest }),
    /Invalid mobile policy metadata/
  );
});

test('Security Hardening: configured HTML strips setup/recovery DOM, public assets hide paths, robots/security.txt work safely', async () => {
  const publicDir = path.resolve('public');
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(publicDir, 'js', 'core', 'app.js'), 'utf8');
  const i18nJs = fs.readFileSync(path.join(publicDir, 'js', 'core', 'i18n.js'), 'utf8');
  const swJs = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');

  // No .env, chmod, or internal file paths exposed in public client files or translations
  for (const [name, content] of [['index.html', html], ['app.js', appJs], ['i18n.js', i18nJs]]) {
    assert.doesNotMatch(content, /\.env\b|chmod\s+600|shared\/|\.setup-token|\.setup-locked/, `${name} must not leak internal secret file names`);
  }

  // SW enforces single-cache lookup, empty-byte protection, version meta match, and omits cache prefix in GET_VERSION
  assert.doesNotMatch(swJs, /caches\.match\(url\.pathname\)/, 'sw.js must not fall back across older caches');
  assert.match(swJs, /bytes\.byteLength/, 'sw.js must verify non-empty bytes before caching live shell assets');
  assert.match(swJs, /content="\$\{APP_VERSION\}"/);
  assert.doesNotMatch(swJs, /cache:\s*CURRENT_CACHE/);

  // Test serveStaticFile HTTP responses under configured vs setupMode
  const mkRes = () => {
    const out = { status: 0, headers: {}, body: null };
    return {
      out,
      writeHead(st, hdr) { out.status = st; out.headers = hdr || {}; },
      end(b) { out.body = b ? b.toString('utf8') : ''; },
    };
  };

  // Configured site strips dormant Setup & Recovery DOM while Setup Mode serves it
  const configuredRes = mkRes();
  serveStaticFile({ publicDir, setupMode: false, setupLocked: true, appVersion: '1.10.0', webBuildId: 'rev123' }, { method: 'GET' }, configuredRes, new URL('https://bebest.am/'));
  assert.equal(configuredRes.out.status, 200);
  assert.doesNotMatch(configuredRes.out.body, /setupBootstrapForm|setupRecoverForm|openSetupRecoverBtn/);

  const setupRes = mkRes();
  serveStaticFile({ publicDir, setupMode: true, setupLocked: false, appVersion: '1.10.0', webBuildId: 'rev123' }, { method: 'GET' }, setupRes, new URL('https://bebest.am/setup'));
  assert.equal(setupRes.out.status, 200);
  assert.match(setupRes.out.body, /setupBootstrapForm/);
  assert.match(setupRes.out.body, /setupRecoverForm/);

  // robots.txt & RFC 9116 /.well-known/security.txt work while sensitive dotfiles stay 403
  const robotsRes = mkRes();
  serveStaticFile({ publicDir, setupMode: false, setupLocked: true, appVersion: '1.10.0' }, { method: 'GET' }, robotsRes, new URL('https://bebest.am/robots.txt'));
  assert.equal(robotsRes.out.status, 200);
  assert.match(robotsRes.out.body, /^User-agent: \*\s+Disallow: \//);
  assert.doesNotMatch(robotsRes.out.body, /\/api\/|\/setup|\/admin|\/backups/);

  const secRes = mkRes();
  serveStaticFile({ publicDir, setupMode: false, setupLocked: true, appVersion: '1.10.0' }, { method: 'GET' }, secRes, new URL('https://bebest.am/.well-known/security.txt'));
  assert.equal(secRes.out.status, 200);
  assert.match(secRes.out.body, /Contact: https:\/\/github\.com\/RoyalArm001\/smarttech-pm\/security\/advisories/);

  for (const blocked of ['/.env', '/.git/config', '/.well-known/acme-challenge/x', '/.well-known/other.txt']) {
    assert.throws(
      () => serveStaticFile({ publicDir, setupMode: false, setupLocked: true }, { method: 'GET' }, mkRes(), new URL(`https://bebest.am${blocked}`)),
      err => err.status === 403
    );
  }

  // Release packing stays compatible with legacy v1.7.9 allowed() rules (no .txt / .well-known files inside bundle)
  const packedBytes = pack(path.resolve('.'));
  const bundle = JSON.parse(packedBytes.toString('utf8'));
  assert.equal(Object.hasOwn(bundle.files, 'public/robots.txt'), false);
  assert.equal(Object.hasOwn(bundle.files, 'public/.well-known/security.txt'), false);
  for (const fname of Object.keys(bundle.files)) {
    assert.match(
      fname,
      /^(?:app\.js|server\.mjs|package\.json|package-lock\.json|version\.json|(?:lib|scripts|src)\/[a-z][a-z0-9-]*\.mjs|migrations\/\d+_[a-zA-Z0-9_]+\.sql|deploy\/[a-zA-Z0-9._-]+|public\/(?:index\.html|[a-zA-Z0-9_-]+\.(?:js|css|png|svg|ico|webmanifest)))$/,
      `bundle entry ${fname} must remain compatible with v1.7.9 inspect()`
    );
  }
});

test('v1.7.9 legacy health transition window reveals instance/version only during active <120s probe', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-v179-probe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const oldId = randomUUID();
  const newId = randomUUID();
  fs.mkdirSync(path.join(root, 'releases', oldId), { recursive: true });
  fs.mkdirSync(path.join(root, 'releases', newId, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'active.json'), JSON.stringify({ current: newId, previous: oldId }));

  const cfg = {
    authSecret: randomBytes(32),
    appVersion: '1.10.0',
    releaseInstance: newId,
    deploymentRoot: root,
    sharedDir: root,
  };
  const db = { get: () => ({ healthy: 1 }), serverVersion: '10.11.20-MariaDB' };
  const routes = createRoutes(db, cfg);
  const invoke = (urlStr) => {
    let status, body;
    const res = { writeHead(n) { status = n; }, end(b) { body = JSON.parse(b); } };
    const u = new URL('https://bebest.am' + urlStr);
    routes.find(r => r.method === 'GET' && r.re.test(u.pathname)).handler({ res, req: { method: 'GET', headers: {} }, url: u });
    return { status, body };
  };

  // Normal /api/health always strips instance/version/dbVersion even during transition
  assert.deepEqual(invoke('/api/health'), { status: 200, body: { ok: true, status: 'healthy' } });
  // v1.7.9 UUID health() & 13-digit quickHealthProbe() receive instance + version during active transition
  assert.deepEqual(invoke(`/api/health?probe=${randomUUID()}`), {
    status: 200,
    body: { ok: true, status: 'healthy', instance: newId, version: '1.10.0' },
  });
  assert.deepEqual(invoke(`/api/health?probe=${Date.now()}`), {
    status: 200,
    body: { ok: true, status: 'healthy', instance: newId, version: '1.10.0' },
  });
  // After 120s cutover window expires, even ?probe= strips instance & version permanently
  const oldMs = (Date.now() - 180_000) / 1000;
  fs.utimesSync(path.join(root, 'active.json'), oldMs, oldMs);
  assert.deepEqual(invoke(`/api/health?probe=${randomUUID()}`), { status: 200, body: { ok: true, status: 'healthy' } });
});

test('Upgrade Resilience: legacy v1.7.8/v1.4.x/v1.8.5 migration checksums upgrade cleanly, tampered fail, secrets redact, diagnostics hide Node trailer & locked setup env tolerated', () => {
  const hist12 = '38279c987f71f6dec852eecdf201af834a88778a14f72b16a0a5d376d7c9b27c';
  const exp12 = computeMysqlLedgerChecksum('012', '012_unified_mysql_exclusive.sql');
  assert.equal(exp12, 'e7b196d8083434290a01e84b3c6fe645764e61e88c1bd095fcc90291be5488ff');
  const hist16 = '1ced16b51a02a02afc12d052ae59bcfb22278c620021f0b8c2258ea36832c8e7';
  const exp16 = computeMysqlLedgerChecksum('016', '016_internal_attachment_storage.sql');
  const exp06 = computeMysqlLedgerChecksum('006', '006_dual_database_and_work_logs.sql');
  const mainRows = [
    { version: '012', name: '012_unified_mysql_exclusive.sql', checksum: hist12 },
    { version: '016', name: '016_internal_attachment_storage.sql', checksum: hist16 },
  ];
  const workRows = [
    { version: '006', name: '006_workspace_baseline.sql', checksum: 'dead0000'.repeat(8) },
    { version: '012', name: '012_unified_mysql_exclusive.sql', checksum: hist12 },
  ];
  const updates = [];
  const fakeDb = {
    engine: 'mysql',
    get: sql => (sql.includes('information_schema.tables') ? { 1: 1 } : undefined),
    all: sql => (sql.includes('FROM work_schema_migrations') ? workRows : (sql.includes('FROM schema_migrations') ? mainRows : [])),
    run: (sql, ...args) => { if (sql.startsWith('UPDATE ')) updates.push({ sql, args }); },
  };
  verifyAndRecordMysqlLedgerChecksums(fakeDb);
  assert.ok(updates.some(u => u.sql.includes('schema_migrations') && u.args.includes(exp12) && u.args.includes('012')));
  assert.ok(updates.some(u => u.sql.includes('work_schema_migrations') && u.args.includes(exp12) && u.args.includes('012')));
  assert.ok(updates.some(u => u.sql.includes('schema_migrations') && u.args.includes(exp16) && u.args.includes('016')));
  assert.ok(updates.some(u => u.sql.includes('work_schema_migrations') && u.args.includes(exp06) && u.args.includes('006_dual_database_and_work_logs.sql')));

  // Arbitrarily tampered checksums must still be rejected on BOTH schema_migrations and work_schema_migrations
  mainRows[0].checksum = 'deadbeef'.repeat(8);
  assert.throws(() => verifyAndRecordMysqlLedgerChecksums(fakeDb), e => e.code === 'MIGRATION_CHECKSUM_MISMATCH');
  mainRows[0].checksum = hist12;
  workRows[1].checksum = 'cafebabe'.repeat(8);
  assert.throws(() => verifyAndRecordMysqlLedgerChecksums(fakeDb), e => e.code === 'MIGRATION_CHECKSUM_MISMATCH');
  workRows[1].checksum = hist12;

  // Subprocess diagnostics must surface the real migration error headline instead of "Node.js v22.23.5"
  const rawNodeStderr = [
    'file:///home/cpanel/app/src/mysql-schema.mjs:1234',
    '      const err = new Error("mismatch");',
    '                  ^',
    'Error: Migration checksum mismatch for schema_migrations v012 (012_unified_mysql_exclusive.sql): expected e7b1, got dead',
    '    at verifyAndRecordMysqlLedgerChecksums (file:///home/cpanel/app/src/mysql-schema.mjs:1234:19)',
    "  code: 'MIGRATION_CHECKSUM_MISMATCH'",
    '}',
    '',
    'Node.js v22.23.5',
  ].join('\n');
  const diag = summarizeSubprocessOutput('', rawNodeStderr, []);
  assert.doesNotMatch(diag.lastLine, /^Node\.js v/i);
  assert.match(diag.lastLine, /Migration checksum mismatch/);
  assert.match(diag.lastLine, /MIGRATION_CHECKSUM_MISMATCH/);

  // Redaction strips inline secrets, Bearer tokens, credentials URLs, and 64-char hex keys
  const rawErr = 'Error connecting mysql://user:TopSecretPass99@host/db Bearer tok_xyz_secret DATA_ENCRYPTION_KEY=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const redacted = redactDeploymentSecrets(rawErr, ['TopSecretPass99']);
  assert.doesNotMatch(redacted, /TopSecretPass99|tok_xyz_secret|aaaaaaaa/);
  assert.match(redacted, /\[REDACTED\]/);

  // inspectEnvReadiness respects .setup-locked / SETUP_COMPLETED when ADMIN_PASSWORD placeholder remains
  const ready = inspectEnvReadiness({
    NODE_ENV: 'production',
    SETUP_COMPLETED: '1',
    ADMIN_PASSWORD: 'REPLACE_WITH_ADMIN_PASSWORD',
    DATA_ENCRYPTION_KEY: 'a'.repeat(64),
    AUTH_TOKEN_SECRET: 'b'.repeat(64),
    BACKUP_ENCRYPTION_KEY: 'c'.repeat(64),
    DB_HOST: '127.0.0.1',
    DB_NAME: 'smarttech',
    DB_USER: 'root',
    DB_PASSWORD: 'MyStrongDbPass#2026',
  }, null);
  assert.equal(ready.needsSetup, false);
});

test('R30: Admin integration diagnostics & live self-test probes Nextcloud/Google cleanly without secrets', async t => {
  const srv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/status.php') {
      res.end(JSON.stringify({ installed: true, versionstring: '29.0.5', productname: 'Nextcloud' }));
      return;
    }
    if (req.url === '/.well-known/openid-configuration') {
      res.end(JSON.stringify({
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  const dataKey = randomBytes(32);
  const cfg = {
    isTest: true,
    isProduction: false,
    dataKey,
    dataRoot: os.tmpdir(),
    integrations: {
      allowLocalInTest: true,
      nextcloud: { defaultBaseUrl: baseUrl, allowedHosts: ['127.0.0.1'], lockLoginName: false, lockBaseUrl: false },
      google: {
        configured: true,
        clientId: 'client-id-123',
        clientSecret: 'super-secret-oauth-client-secret',
        apiKey: '',
        appId: '',
        pickerEnabled: false,
        redirectUri: 'https://bebest.am/api/v1/integrations/google/callback',
        oauthDiscoveryUrl: `${baseUrl}/.well-known/openid-configuration`,
      },
    },
  };
  const registered = [];
  const rawRoute = (method, pattern, opts, handler) => registered.push({ method, pattern, opts, handler });
  const stubDb = {
    all: sql => (sql.includes('user_integrations') ? [{ provider: 'nextcloud', status: 'connected', cnt: 2 }] : []),
    get: () => undefined,
    run: () => ({ changes: 0 }),
    appendAuditLog: () => {},
  };
  registerIntegrationRoutes(rawRoute, { db: stubDb, workDb: stubDb, cfg });

  const diagRoute = registered.find(r => r.method === 'GET' && r.pattern === '/api/admin/integrations/diagnostics');
  const testRoute = registered.find(r => r.method === 'POST' && r.pattern === '/api/admin/integrations/self-test');
  assert.ok(diagRoute && testRoute);
  assert.deepEqual(diagRoute.opts.roles, ['super_admin', 'admin']);
  assert.deepEqual(testRoute.opts.roles, ['super_admin', 'admin']);

  const adminUser = { id: 1, access: 'super_admin', email: 'admin@bebest.am' };
  const diag = await diagRoute.handler({ req: { headers: { host: 'bebest.am' } }, user: adminUser });
  assert.equal(diag.nextcloud.defaultBaseUrl, baseUrl);
  assert.equal(diag.nextcloud.connectedUsers, 2);
  assert.equal(diag.google.configured, true);
  assert.doesNotMatch(JSON.stringify(diag), /super-secret-oauth-client-secret/);

  const res = await testRoute.handler({
    req: { headers: { host: 'bebest.am' } },
    user: adminUser,
    body: { probeRemote: true },
    ip: '127.0.0.1',
    userAgent: 'test',
  });
  assert.equal(res.ok, true);
  assert.equal(res.nextcloud.reachable, true);
  assert.equal(res.nextcloud.installed, true);
  assert.equal(res.nextcloud.version, '29.0.5');
  assert.equal(res.google.reachable, true);
  assert.doesNotMatch(JSON.stringify(res), /super-secret-oauth-client-secret/);
});

test('R35: Standalone PWA diagnostics & mobile Expo Push test endpoint localize and enforce token state', async t => {
  let receivedBatch = null;
  let nextMode = 'ok';
  const expoSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      receivedBatch = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.setHeader('Content-Type', 'application/json');
      if (nextMode === 'unregistered') {
        res.end(JSON.stringify({ data: [{ status: 'error', details: { error: 'DeviceNotRegistered' } }] }));
      } else {
        res.end(JSON.stringify({ data: [{ status: 'ok', id: 'ticket-1' }] }));
      }
    });
  });
  await new Promise(resolve => expoSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => expoSrv.close());

  let storedToken = null;
  let storedPlat = null;
  const mockDb = {
    get(sql) {
      if (sql.includes('FROM notification_preferences')) {
        return storedToken
          ? { userId: 7, enabled: 1, notifyAssigned: 1, notifyUpdated: 1, mobilePushToken: storedToken, mobilePlatform: storedPlat }
          : null;
      }
      if (sql.includes('COUNT(*) AS c FROM push_subscriptions')) return { c: 1 };
      return null;
    },
    all: () => [],
    run(sql) {
      if (sql.includes('SET mobile_push_token = NULL')) {
        storedToken = null;
      }
      return { changes: 1 };
    },
    tx: fn => fn(),
    appendAuditLog: () => {},
  };
  const cfg = {
    isTest: true,
    authSecret: randomBytes(32),
    dataKey: randomBytes(32),
    backupKey: randomBytes(32),
    sharedDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sm-r35-')),
    appVersion: '1.10.0',
    expoPushUrl: `http://127.0.0.1:${expoSrv.address().port}/push`,
    webPush: { configured: false, publicKey: '', subject: 'mailto:admin@bebest.am' },
  };
  t.after(() => fs.rmSync(cfg.sharedDir, { recursive: true, force: true }));
  const { createRoutes } = await import('../../src/routes/routes.mjs');
  const routes = createRoutes(mockDb, cfg);
  const statusRoute = routes.find(r => r.method === 'GET' && r.re.test('/api/push/status'));
  const mobileTestRoute = routes.find(r => r.method === 'POST' && r.re.test('/api/push/mobile/test'));
  assert.ok(statusRoute && mobileTestRoute);

  const user = { id: 7, access: 'employee', preferredLanguage: 'hy' };
  const s0 = statusRoute.handler({ user });
  assert.equal(s0.mobileRegistered, false);
  await assert.rejects(() => mobileTestRoute.handler({ user, body: {} }), err => err.status === 409);

  storedToken = 'ExponentPushToken[AbCdEf1234567890]';
  storedPlat = 'android';
  const s1 = statusRoute.handler({ user });
  assert.equal(s1.mobileRegistered, true);
  assert.equal(s1.mobilePlatform, 'android');
  assert.doesNotMatch(JSON.stringify(s1), /ExponentPushToken/);

  const testOk = await mobileTestRoute.handler({ user, body: {} });
  assert.equal(testOk.ok, true);
  assert.equal(testOk.sent, 1);
  assert.equal(receivedBatch?.[0]?.title, 'Smart Tech PM');
  assert.equal(receivedBatch?.[0]?.body, renderServerNotification('hy', 'push_test', {}).body);

  // DeviceNotRegistered prunes stale Expo token cleanly
  nextMode = 'unregistered';
  const testClean = await mobileTestRoute.handler({ user, body: {} });
  assert.equal(testClean.ok, false);
  assert.equal(testClean.cleaned, 1);
  assert.equal(storedToken, null);

  // Verify web UI & mobile dictionary wiring
  const appJs = fs.readFileSync(path.resolve('public/js/core/app.js'), 'utf8');
  for (const snippet of ['beforeinstallprompt', 'isStandalonePwa', 'btnInstallPwa', 'btnTestMobilePush', 'btnTestAllIntegrations']) {
    assert.ok(appJs.includes(snippet), `public/app.js missing ${snippet}`);
  }
  for (const lang of ['hy', 'ru', 'en']) {
    for (const k of ['pushTestBtn', 'pushTestOk', 'pushTestFail']) {
      assert.ok(tMobile(lang, k) !== k, `mobile/i18n.mjs missing ${lang}.${k}`);
    }
  }
});

test('Nextcloud admin pre-setup stores encrypted credentials even when upstream rejects and auto-connects once unblocked', async t => {
  const { registerIntegrationRoutes } = await import('../../src/integrations/integrations-routes.mjs');
  let ncMode = 'auth_fail'; // 'auth_fail' | 'server_block' | 'ok'
  const ncSrv = http.createServer((req, res) => {
    if (ncMode === 'server_block') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '5' });
      return res.end(JSON.stringify({ message: 'Brute force throttle' }));
    }
    if (ncMode === 'auth_fail') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ocs: { meta: { statuscode: 401, message: 'Login required' } } }));
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url.includes('/ocs/v2.php/cloud/user')) {
      return res.end(JSON.stringify({ ocs: { data: { id: 'nc_armen', 'display-name': 'Armen', email: 'armen@bebest.am' } } }));
    }
    if (req.url.includes('/ocs/v2.php/cloud/capabilities')) {
      return res.end(JSON.stringify({ ocs: { data: { version: { string: '29.0.5' }, capabilities: { spreed: { features: ['conversation-v4'] }, files: true, files_sharing: { api_enabled: true } } } } }));
    }
    if (req.url.includes('/ocs/v2.php/apps/spreed/api/v4/room')) {
      return res.end(JSON.stringify({ ocs: { data: [{ token: 'room1', type: 2, displayName: 'Support', unreadMessages: 0, lastActivity: 1700000000 }] } }));
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => ncSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => ncSrv.close());

  const baseUrl = `http://127.0.0.1:${ncSrv.address().port}`;
  const storedRows = new Map();
  const mockUsers = [
    { id: 1, name: 'Super Admin', email: 'admin@bebest.am', access: 'super_admin', active: 1, accountStatus: 'active' },
    { id: 2, name: 'Armen', email: 'armen@bebest.am', access: 'employee', active: 1, accountStatus: 'active' },
  ];
  const mockDb = {
    tx: fn => fn(),
    get(sql, ...args) {
      if (sql.includes('FROM users WHERE id = ?')) {
        return mockUsers.find(u => u.id === Number(args[0])) || null;
      }
      if (sql.includes('FROM user_integrations') && sql.includes('user_id = ?')) {
        const row = storedRows.get(Number(args[0]));
        if (!row) return null;
        return {
          ...row,
          has_password: row.access_secret_enc ? 1 : 0,
        };
      }
      return null;
    },
    all(sql) {
      if (sql.includes('FROM users') && sql.includes('id != ?')) {
        return [];
      }
      if (sql.includes('FROM users')) {
        return mockUsers;
      }
      if (sql.includes('FROM user_integrations')) {
        return [...storedRows.values()].map(r => ({ ...r, has_password: r.access_secret_enc ? 1 : 0 }));
      }
      return [];
    },
    run(sql, ...args) {
      if (sql.startsWith('INSERT INTO user_integrations')) {
        const [userId, provider, bUrl, authType, accountId, loginName, accountEmail, accountName, accessEnc, refreshEnc, tokenExpiresAt, scopesJson, capsJson, status, lastError, lastCheckedAt, connectedAt, updatedAt] = args;
        storedRows.set(Number(userId), {
          id: userId, user_id: userId, provider, base_url: bUrl, auth_type: authType,
          account_id: accountId, login_name: loginName, account_email: accountEmail, account_name: accountName,
          access_secret_enc: accessEnc, refresh_secret_enc: refreshEnc, token_expires_at: tokenExpiresAt,
          scopes_json: scopesJson, capabilities_json: capsJson, status, last_error: lastError,
          last_checked_at: lastCheckedAt, connected_at: connectedAt, updated_at: updatedAt,
        });
      } else if (sql.startsWith('UPDATE user_integrations') && args.length >= 16) {
        const userId = Number(args[15]);
        const prev = storedRows.get(userId) || {};
        storedRows.set(userId, {
          ...prev,
          base_url: args[0], auth_type: args[1], account_id: args[2], login_name: args[3],
          account_email: args[4], account_name: args[5], access_secret_enc: args[6],
          refresh_secret_enc: args[7], token_expires_at: args[8], scopes_json: args[9],
          capabilities_json: args[10], status: args[11], last_error: args[12],
          last_checked_at: args[13], updated_at: args[14],
        });
      } else if (sql.startsWith('UPDATE user_integrations')) {
        const hasCaps = sql.includes('capabilities_json');
        const userId = Number(args[hasCaps ? 5 : 4]);
        const prev = storedRows.get(userId) || {};
        storedRows.set(userId, {
          ...prev,
          status: args[0],
          last_error: args[1],
          ...(hasCaps ? { capabilities_json: args[2], last_checked_at: args[3], updated_at: args[4] } : { last_checked_at: args[2], updated_at: args[3] }),
        });
      }
      return { changes: 1 };
    },
    appendAuditLog: () => {},
  };
  const cfg = {
    isTest: true,
    isProduction: false,
    authSecret: randomBytes(32),
    dataKey: randomBytes(32),
    backupKey: randomBytes(32),
    dataRoot: os.tmpdir(),
    integrations: {
      allowLocalInTest: true,
      nextcloud: { defaultBaseUrl: baseUrl, allowedHosts: ['127.0.0.1'], lockLoginName: true, lockBaseUrl: true },
      google: { configured: false, clientId: '', clientSecret: '', apiKey: '', appId: '', pickerEnabled: false, redirectUri: '', scopes: [] },
    },
  };
  const registered = [];
  registerIntegrationRoutes((method, pattern, opts, handler) => registered.push({ method, pattern, opts, handler }), { db: mockDb, workDb: mockDb, cfg });

  const putUserNc = registered.find(r => r.method === 'PUT' && r.pattern === '/api/admin/integrations/nextcloud/users/:id');
  const getUsersNc = registered.find(r => r.method === 'GET' && r.pattern === '/api/admin/integrations/nextcloud/users');
  const verifyUserNc = registered.find(r => r.method === 'POST' && r.pattern === '/api/admin/integrations/nextcloud/users/:id/verify');
  const chatRooms = registered.find(r => r.method === 'GET' && r.pattern === '/api/chat/talk/rooms');
  assert.ok(putUserNc && getUsersNc && verifyUserNc && chatRooms);

  const admin = mockUsers[0];
  const emp = mockUsers[1];
  const saveBlocked = await putUserNc.handler({
    user: admin,
    params: { id: String(emp.id) },
    body: { loginName: 'nc_armen', password: 'PreSavedNcSecret!2026' },
    ip: '127.0.0.1',
    userAgent: 'test',
  });
  assert.equal(saveBlocked.ok, true);
  assert.equal(saveBlocked.connected, false);
  assert.equal(saveBlocked.needsCloudApproval, true);
  assert.equal(saveBlocked.integration.status, 'needs_reauth');
  assert.doesNotMatch(JSON.stringify(saveBlocked), /PreSavedNcSecret!2026/);
  assert.ok(storedRows.get(emp.id)?.access_secret_enc?.startsWith('enc:v1:'));

  // Admin list shows configured without leaking secrets
  const listRes = await getUsersNc.handler({ user: admin });
  const empRow = listRes.users.find(u => u.userId === emp.id);
  assert.equal(empRow.configured, true);
  assert.equal(empRow.connected, false);
  assert.equal(empRow.loginName, 'nc_armen');
  assert.doesNotMatch(JSON.stringify(listRes), /PreSavedNcSecret!2026/);

  // Simulate upstream 429 rate-limit / brute-force rejection before Nextcloud is unblocked
  ncMode = 'server_block';
  const verBlocked = await verifyUserNc.handler({
    user: admin,
    params: { id: String(emp.id) },
    body: {},
    ip: '127.0.0.1',
    userAgent: 'test',
  });
  assert.equal(verBlocked.ok, true);
  assert.equal(verBlocked.connected, false);
  assert.equal(verBlocked.reasonCode, 'UPSTREAM_RATE_LIMIT');
  assert.equal(storedRows.get(emp.id)?.status, 'error');

  // Once Nextcloud allows bebest and rate-limit cooldown has elapsed, employee opening Chat auto-connects using stored encrypted credentials
  ncMode = 'ok';
  upstreamHostScheduler.clear();
  storedRows.get(emp.id).last_checked_at = '2020-01-01 00:00:00';
  const roomsRes = await chatRooms.handler({ user: emp, url: new URL('http://127.0.0.1/api/chat/talk/rooms') });
  assert.equal(roomsRes.connected, true);
  assert.equal(roomsRes.available, true);
  assert.equal(roomsRes.rooms.length, 1);
  assert.equal(roomsRes.rooms[0].title, 'Support');
});
