import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {pack,assetName} from '../lib/release.mjs';
const root = new URL('../', import.meta.url);
fs.mkdirSync(new URL('dist/',root),{recursive:true});
fs.writeFileSync(new URL('dist/'+assetName,root),pack(fileURLToPath(root)));
console.log('Created '+assetName);
