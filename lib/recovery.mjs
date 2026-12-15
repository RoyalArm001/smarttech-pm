import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {inspect} from './release.mjs';
import {setting,save} from './operations.mjs';

export const releaseId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export async function verifyInstalled(ctx, id, source, db, remember=false, { ignoreDirs = ['node_modules'] } = {}) {
  if (!releaseId.test(id)) throw new Error('Invalid release UUID');
  const dir = path.join(ctx.releases,id);
  if (fs.realpathSync(dir) !== path.join(fs.realpathSync(ctx.releases),id)) throw new Error('Release directory is a link');
  const saved = db && setting(db,'release:'+id);
  const receipt = path.join(ctx.shared,'verified',id+'.json');
  const metaFile = path.join(dir,'version.json');
  if (!fs.lstatSync(metaFile).isFile()) throw new Error('Missing regular version.json');
  const version = JSON.parse(fs.readFileSync(metaFile)).version;
  const release = saved || await source.byVersion(version);
  let bytes = null;
  if (fs.existsSync(receipt)) {
    const localBytes = fs.readFileSync(receipt);
    const matchesDigest = release?.digest && ('sha256:' + createHash('sha256').update(localBytes).digest('hex') === release.digest);
    if (saved || matchesDigest) bytes = localBytes;
  }
  if (!bytes) bytes = await source.download(release);
  const {files,meta} = inspect(bytes,release,{requireCurrentManifest:false});
  // The production build copies public/ byte-for-byte. Verify the files Passenger will actually serve.
  for (const [name,content] of [...files]) if (name.startsWith('public/')) files.set('dist/'+name,content);
  function visit(folder, prefix) {
    for (const entry of fs.readdirSync(folder,{withFileTypes:true})) {
      const name=prefix+entry.name;
      const file=path.join(folder,entry.name);
      if (entry.isDirectory() && ignoreDirs.includes(name)) continue;
      if (entry.isDirectory()) { visit(file,name+'/'); continue; }
      if (!entry.isFile() || !files.has(name) || !fs.readFileSync(file).equals(files.get(name))) throw new Error(`Release contains unexpected or modified files (${name})`);
      files.delete(name);
    }
  }
  visit(dir,'');
  if (files.size) throw new Error(`Release files are missing (${[...files.keys()].slice(0, 5).join(', ')})`);
  if (remember && (!saved || !fs.existsSync(receipt))) {
    fs.mkdirSync(path.dirname(receipt),{recursive:true,mode:0o700});
    if (!fs.existsSync(receipt)) fs.writeFileSync(receipt,bytes,{flag:'wx',mode:0o600});
    save(db,'release:'+id,release);
  }
  return meta;
}
