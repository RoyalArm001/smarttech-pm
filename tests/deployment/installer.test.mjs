import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import {pathToFileURL} from 'node:url';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {root,start} from '../helpers/helpers.mjs';
import {pack} from '../../lib/release.mjs';
import {makeSelfSignedCert} from '../helpers/tls-fixture.mjs';

test('whole cPanel installer on fresh and existing account (isolated GitHub transport)',{skip:process.platform==='win32'},async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'smarttech-cpanel-'));
  const repo=path.join(home,'repositories','smarttech-pm'),app=path.join(home,'employees-app'),shared=path.join(app,'shared');
  const origin='https://github.com/RoyalArm001/smarttech-pm.git';
  fs.mkdirSync(path.dirname(repo),{recursive:true});
  execFileSync('git',['clone','-q','--local',root,repo]);
  execFileSync('git',['-C',repo,'remote','set-url','origin',origin]);
  const bytes=pack(repo),version=JSON.parse(fs.readFileSync(path.join(repo,'version.json'))).version;
  const asset=path.join(home,'asset.json'),hook=path.join(home,'github-fixture.mjs');
  fs.writeFileSync(asset,bytes);
  const digest='sha256:'+createHash('sha256').update(bytes).digest('hex');
  const release={tag_name:'v'+version,assets:[{id:1,state:'uploaded',name:'smarttech-pm.json',size:bytes.length,digest}]};
  fs.writeFileSync(hook,`import fs from 'node:fs';const native=globalThis.fetch;globalThis.fetch=(url,opt)=>{
    const u=new URL(url);if(u.hostname!=='api.github.com')return native(url,opt);
    if(u.pathname.endsWith('/releases/latest'))return Promise.resolve(Response.json(${JSON.stringify(release)}));
    if(u.pathname.endsWith('/releases/assets/1'))return Promise.resolve(new Response(fs.readFileSync(${JSON.stringify(asset)})));
    throw Error('Unexpected test URL');
  };`);
  const {cert,key}=makeSelfSignedCert(home);
  let running;
  const proxy=https.createServer({cert:fs.readFileSync(cert),key:fs.readFileSync(key)},async(req,res)=>{
    try {
      running ||= await start(path.join(app,'app.js'),{});
      const result=await fetch(running.url+req.url,{headers:{...req.headers,host:'bebest.am','X-Forwarded-Proto':'https'}});
      res.writeHead(result.status);res.end(await result.text());
    } catch {res.writeHead(503);res.end();}
  });
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
  t.after(async()=>{await running?.stop();await new Promise(r=>proxy.close(r));fs.rmSync(home,{recursive:true,force:true});});
  const env={...process.env,HOME:home,SMARTTECH_ROOT:app,SMARTTECH_REPO:repo,SMARTTECH_DOCROOT:path.join(home,'bebest.am'),
    APP_URL:'https://127.0.0.1:'+proxy.address().port,NODE_OPTIONS:'--import='+pathToFileURL(hook).href,NODE_EXTRA_CA_CERTS:cert,
    GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'url.'+pathToFileURL(root).href+'.insteadOf',GIT_CONFIG_VALUE_0:origin};
  delete env.DB_PATH;
  const install=()=>promisify(execFile)('/bin/bash',[path.join(repo,'scripts/cpanel-install.sh')],{env,timeout:60000});
  await install();
  const original=fs.readFileSync(path.join(shared,'.env')),pointer=fs.readFileSync(path.join(app,'active.json'));
  await install();
  assert.deepEqual(fs.readFileSync(path.join(shared,'.env')),original);
  assert.deepEqual(fs.readFileSync(path.join(app,'active.json')),pointer);
  assert.equal(fs.existsSync(path.join(shared,'data','smarttech.db')),false);
});
