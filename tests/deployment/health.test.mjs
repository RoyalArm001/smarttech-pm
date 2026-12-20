import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {root} from '../helpers/helpers.mjs';
import {makeSelfSignedCert} from '../helpers/tls-fixture.mjs';
import {installation} from '../../lib/deployment.mjs';

test('cPanel CLI health probe checks a TLS certificate and activated release identity',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'smarttech-tls-'));
  const ctx=installation(dir),id=randomUUID();
  // OpenSSL is located portably (OPENSSL_BIN, PATH, Git for Windows); a missing OpenSSL fails loudly.
  const {cert,key}=makeSelfSignedCert(dir);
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
