import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {pack,assetName} from '../lib/release.mjs';
import {version, assertValidReleaseVersion} from '../lib/operations.mjs';
const root = new URL('../', import.meta.url);
assertValidReleaseVersion(version, { requireV2Policy: true });
fs.mkdirSync(new URL('dist/',root),{recursive:true});
fs.writeFileSync(new URL('dist/'+assetName,root),pack(fileURLToPath(root)));
console.log('Created '+assetName+' (v'+version+')');
