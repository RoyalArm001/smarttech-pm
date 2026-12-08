import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {root} from './helpers.mjs';
import {installation} from '../lib/deployment.mjs';

test('cPanel CLI health probe checks a TLS certificate and activated release identity',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'smarttech-tls-'));
  const ctx=installation(dir),id=randomUUID();
  const cert=path.join(dir,'cert.pem'),key=path.join(dir,'key.pem');
  const openssl=process.platform==='win32' && fs.existsSync('C:/Program Files/Git/usr/bin/openssl.exe') ? 'C:/Program Files/Git/usr/bin/openssl.exe' : 'openssl';
  execFileSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'pipe'});
  fs.mkdirSync(path.join(ctx.releases,id));
  fs.writeFileSync(path.join(ctx.releases,id,'version.json'),JSON.stringify({version:'1.1.0'}));
  fs.writeFileSync(ctx.pointer,JSON.stringify({current:id}));
  const srv=https.createServer({key:fs.readFileSync(key),cert:fs.readFileSync(cert)},(req,res)=>{
    assert.equal(new URL(req.url,'https://localhost').pathname,'/api/v1/health');
    res.end(JSON.stringify({ok:true,version:'1.1.0',instance:id}));
  });
  srv.listen(0,'127.0.0.1');await once(srv,'listening');
  t.after(async()=>{await new Promise(r=>srv.close(r));fs.rmSync(dir,{recursive:true,force:true});});
  fs.writeFileSync(path.join(ctx.shared,'.env'),'APP_URL=https://127.0.0.1:'+srv.address().port);
  await promisify(execFile)(process.execPath,[path.join(root,'scripts/worker.mjs'),'health',dir],{env:{...process.env,NODE_EXTRA_CA_CERTS:cert},timeout:12000});
});
