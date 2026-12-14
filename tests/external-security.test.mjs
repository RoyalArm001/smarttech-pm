import './isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { signHealthProbe, verifyHealthProbe, isHealthyRelease } from '../lib/health-protocol.mjs';
import { healthDiagnostics } from '../src/health.mjs';
import { ensureSetupToken, verifySetupToken, consumeSetupToken, SETUP_TOKEN_TTL_MS } from '../src/setup.mjs';
import { serveStaticFile } from '../src/http.mjs';
import { createRoutes } from '../src/routes.mjs';
import { loadConfig } from '../src/config.mjs';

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
