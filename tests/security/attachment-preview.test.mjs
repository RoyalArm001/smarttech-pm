import assert from 'node:assert/strict';
import test from 'node:test';
import { canUserAccessFile, streamDecryptedFileDownload, checkExtensionAndSignature } from '../../src/storage/storage.mjs';

const user = { id: 5, access: 'employee' };
const file = { id: 1, ownerId: 2, taskId: 7, mimeType: 'application/vnd.ms-excel', status: 'active' };
const db = {
  get: sql => sql.includes('JOIN file_blobs') ? file : undefined,
  all: () => [],
  appendAuditLog() {},
};

test('Preview requires file access before opening storage, including imported and historical files', async () => {
  await assert.rejects(streamDecryptedFileDownload(db, {}, user, 1, {}, {inline:true}), {status:403});
  const reviewer = { ...db, get: sql => sql.includes('FROM tasks') ? {id:7,managerId:5} : undefined };
  assert.equal(canUserAccessFile(reviewer, user, file),true);
  const linked = { ...reviewer, all: sql => sql.includes('internal_file_id') ? [{targetType:'task',taskId:7}] : [] };
  assert.equal(canUserAccessFile(linked, user, {...file,taskId:null}),true);
  const shared = { ...db, get: sql => sql.includes('file_shares') ? {permission:'view'} : db.get(sql) };
  await assert.rejects(streamDecryptedFileDownload(shared, {}, user, 1, {}, {inline:true}), {status:403});
  const big = { ...db, get: () => ({...file,ownerId:user.id,sizeBytes:16*1024*1024}) };
  await assert.rejects(streamDecryptedFileDownload(big, {}, user, 1, {}, {inline:true}), {status:413});
});

test('Legacy XLS uploads still require an explicit storage policy and compound file signature', () => {
  const head = Buffer.from('d0cf11e0a1b11ae1','hex');
  assert.throws(()=>checkExtensionAndSignature('.xls',head,'.xlsx'),{status:400});
  assert.throws(()=>checkExtensionAndSignature('.xls',Buffer.from('not excel'),'.xls'),{status:400});
  checkExtensionAndSignature('.xls',head,'.xls');
});
