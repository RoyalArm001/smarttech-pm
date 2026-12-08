import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

// Opening a live WAL database can create/update its shared-memory index even in read-only mode.
// Inspect a private, stable copy instead. Discard results if the source changed during copying.
export function withSnapshot(file, inspect) {
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'smarttech-diagnostic-'));
  const copy=path.join(scratch,'copy.db');
  function signature(name) {
    const s=fs.statSync(name,{throwIfNoEntry:false,bigint:true});
    return s ? [s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':') : null;
  }
  try {
    const suffixes=['','-wal','-journal'];
    const before=suffixes.map(s=>signature(file+s));
    if (!before[0]) throw new Error('Database missing');
    if (before[2]) throw new Error('Rollback journal present; check a quiesced snapshot');
    for (const [i,suffix] of suffixes.entries()) if (before[i]) fs.copyFileSync(file+suffix,copy+suffix);
    if (!suffixes.every((s,i)=>signature(file+s)===before[i])) throw new Error('Busy snapshot; retry');
    const db=new DatabaseSync(copy,{readOnly:true});
    try { return inspect(db); } finally { db.close(); }
  } finally { fs.rmSync(scratch,{recursive:true,force:true}); }
}
