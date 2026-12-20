import { diagnosticHealth } from '../helpers/diagnostic-health.mjs';
import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomBytes, randomUUID} from 'node:crypto';
import {spawn, execFileSync, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {pack} from '../../lib/release.mjs';
import {installation, syncRuntimeBootstrap} from '../../lib/deployment.mjs';
import {createTestMysqlDb, root} from '../helpers/helpers.mjs';
import {MysqlDatabase, wrapMysqlHelpers} from '../../src/db/mysql-db.mjs';

function extract(dir) {
  for (const [name, data] of Object.entries(JSON.parse(pack(root)).files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, Buffer.from(data, 'base64'));
  }
}

function cleanNpmEnv(extra = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_(package|lifecycle|command)/i.test(k)));
  return {...base, ...extra};
}

function resolveNpmCli() {
  if (process.env.npm_execpath && fs.existsSync(process.env.npm_execpath)) return process.env.npm_execpath;
  const candidate = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(candidate)) return candidate;
  const posixCandidate = path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(posixCandidate)) return posixCandidate;
  throw new Error('Could not locate npm-cli.js; run this suite with npm test');
}

// Run the actual npm command, including its shell wrapper. Capture only our app PID
// so cleanup also terminates the grandchild on Windows without killing unrelated Node processes.
async function npmStart(cwd, env, t) {
  const npmCli = resolveNpmCli();
  const hook = path.join(cwd, 'test-pid.mjs');
  fs.writeFileSync(hook, `if (/[/\\\\](app\\.js|server\\.mjs)$/.test(process.argv[1] || '')) console.log('AUDIT_APP_PID='+process.pid);`);
  const child = spawn(process.execPath, [npmCli, 'start'], {
    cwd, env: cleanNpmEnv({...env, NODE_OPTIONS: '--import='+pathToFileURL(hook).href}), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '', appPid;
  const exit = once(child, 'exit');
  const waitPidExit = async pid => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try { process.kill(pid, 0); } catch { return; }
      await new Promise(r => setTimeout(r, 25));
    }
    try { process.kill(pid, 'SIGKILL'); } catch {}
  };
  const stop = async () => {
    const pid = appPid;
    appPid = undefined;
    if (pid) {try {process.kill(pid);} catch {} await waitPidExit(pid);}
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  };
  t.after(stop);
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('npm start timed out: '+output)), 20000);
    child.once('error', e => {clearTimeout(timer); reject(e);});
    child.once('exit', code => {clearTimeout(timer); reject(Error('npm start exited '+code+': '+output));});
    const collect = chunk => {
      output += chunk;
      const pid = /AUDIT_APP_PID=(\d+)/.exec(output); if (pid) appPid = Number(pid[1]);
      const ready = /Smart Tech PM listening (\d+)/.exec(output);
      if (ready) {clearTimeout(timer); resolve('http://127.0.0.1:'+ready[1]);}
    };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
  });
  return {url, stop};
}

for (const mode of ['development', 'production']) test('clean npm install/start and web/API in '+mode+' layout', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-parity-'));
  const mysql = createTestMysqlDb('par');
  // Registered first; explicitly stop before removing the fixture in the final hook.
  let server;
  t.after(async () => {await server?.stop(); mysql.drop(); fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});});
  const email = 'audit@example.invalid', password = 'AuditOnly#2026Strong!';
  let cwd, ctx, release;
  const env = {NODE_ENV: mode, HOST: '127.0.0.1', PORT: '0', ADMIN_EMAIL: email, ADMIN_PASSWORD: password, ...mysql.env};
  if (mode === 'development') {
    cwd = path.join(dir, 'checkout'); extract(cwd);
    env.SMARTTECH_DATA_DIR = path.join(dir, 'local-data');
  } else {
    ctx = installation(path.join(dir, 'employees-app'));
    cwd = ctx.root;
    const id = randomUUID(); release = path.join(ctx.releases, id); extract(release);
    execFileSync(process.execPath, ['scripts/build.mjs'], {cwd: release});
    syncRuntimeBootstrap(release, ctx);
    fs.writeFileSync(ctx.pointer, JSON.stringify({current: id, previous: null}));
    fs.writeFileSync(path.join(ctx.shared, '.env'), [
      'APP_URL=https://bebest.am', 'TRUST_PROXY=1', 'ADMIN_EMAIL='+email, 'ADMIN_PASSWORD="'+password+'"',
      'DB_TYPE=mysql', 'DB_HOST='+mysql.host, 'DB_PORT='+mysql.port, 'DB_NAME='+mysql.database, 'DB_USER='+mysql.user, 'DB_PASSWORD='+mysql.password, 'SETUP_LOCKED=1',
      ...['DATA_ENCRYPTION_KEY', 'AUTH_TOKEN_SECRET', 'BACKUP_ENCRYPTION_KEY'].map(k => k+'='+randomBytes(32).toString('hex')),
    ].join('\n'), {mode: 0o600});
    env.DATA_ENCRYPTION_KEY = 'EXISTING_stale_selector_value';
    assert.equal(fs.existsSync(path.join(cwd, 'server.mjs')), false);
  }
  execFileSync(process.execPath, [resolveNpmCli(), 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], {cwd, env: cleanNpmEnv(), stdio: 'pipe'});
  server = await npmStart(cwd, env, t);
  const headers = mode === 'production' ? {'X-Forwarded-Host': 'bebest.am', 'X-Forwarded-Proto': 'https'} : {};
  const health = await fetch(server.url+'/api/v1/health', {headers});
  assert.equal(health.status, 200);
  const data = await health.json(); assert.equal(data.ok, true);
  assert.deepEqual(data, { ok: true, status: 'healthy' });
  if (ctx) assert.equal((await (await diagnosticHealth(server.url, ctx, headers)).json()).instance, JSON.parse(fs.readFileSync(ctx.pointer)).current);
  for (const route of ['/', '/app.js', '/app.css', '/logo.svg']) {
    const response = await fetch(server.url+route, {headers});
    assert.equal(response.status, 200, route); assert.ok((await response.text()).length > 0);
  }
  const login = await fetch(server.url+'/api/v1/login', {method: 'POST', headers: {...headers, 'Content-Type': 'application/json'}, body: JSON.stringify({email, password, clientType: 'mobile'})});
  assert.equal(login.status, 200);
  const session = await login.json();
  assert.equal(session.mfaSetupRequired, mode === 'production');
  assert.ok(session.accessToken);
  if (ctx) {
    const wrongHost = await fetch(server.url+'/api/v1/health', {headers: {...headers, 'X-Forwarded-Host': 'wrong.example.invalid'}});
    assert.equal(wrongHost.status, 421);
    const redirect = await fetch(server.url+'/', {headers: {'X-Forwarded-Host': 'bebest.am'}, redirect: 'manual'});
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get('location'), 'https://bebest.am/');
  }
  await server.stop();
  const dbCheck = wrapMysqlHelpers(new MysqlDatabase({host: mysql.host, port: mysql.port, database: mysql.database, user: mysql.user, password: mysql.password}));
  assert.equal(dbCheck.get('SELECT 1 AS ok').ok, 1);
  assert.equal(dbCheck.get('SELECT COUNT(*) AS n FROM users').n, 1); dbCheck.close();
  if (ctx) {
    const maintenance = path.join(root, 'scripts', 'maintenance.mjs');
    // Minimal Cron environment: secrets exist ONLY in dotenv, including a literal '#'.
    const cleanEnv = {...process.env, NODE_ENV: 'development', DATA_ENCRYPTION_KEY: 'EXISTING_stale_value'};
    const result = execFileSync(process.execPath, [maintenance, 'daily-backup', cwd], {env: cleanEnv, encoding: 'utf8'});
    const bk = JSON.parse(result);
    assert.equal(bk.ok, true);
    assert.equal(bk.kind, 'weekly');
    assert.ok(fs.readdirSync(path.join(ctx.shared, 'backups')).some(f => f.endsWith('.db.gz.enc')));
    execFileSync(process.execPath, [maintenance, 'cleanup', cwd], {env: cleanEnv, stdio: 'pipe'});
    const envPath = path.join(ctx.shared, '.env');
    fs.renameSync(envPath, envPath+'.saved');
    const missing = spawnSync(process.execPath, [maintenance, 'cleanup', cwd], {env: cleanEnv, encoding: 'utf8'});
    assert.notEqual(missing.status, 0); assert.match(missing.stderr, /Missing shared\/\.env/);
    fs.renameSync(envPath+'.saved', envPath);
    assert.equal(fs.existsSync(ctx.dbPath), false, 'Live MySQL app must never create smarttech.db');
    assert.equal(fs.existsSync(path.join(ctx.shared, 'data', '.dev-secrets.json')), false);
  }
});
