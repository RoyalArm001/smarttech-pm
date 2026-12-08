import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifest } from '../lib/operations.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const json = name => JSON.parse(fs.readFileSync(path.join(root,name)));
if ([json('package.json').version,json('package-lock.json').packages[''].version].some(v => v !== manifest.version)) throw new Error('Version mismatch');
for (const name of ['app.js','server.mjs',...['lib','scripts'].flatMap(dir => fs.readdirSync(path.join(root,dir)).filter(f=>f.endsWith('.mjs')).map(f=>dir+'/'+f)),'public/app.js']) {
  execFileSync(process.execPath,['--check',path.join(root,name)]);
}
const dest = path.join(root,'dist','public');
fs.mkdirSync(dest,{recursive:true});
fs.cpSync(path.join(root,'public'),dest,{recursive:true});
for (const file of ['index.html','app.js','app.css']) if (!fs.statSync(path.join(dest,file)).size) throw new Error('Missing web asset');
console.log('Backend checked and production web assets built.');
