import { createTestMysqlDb, setTestUserPassword } from '../helpers/helpers.mjs';
import { HEALTHY_TEST_DISK } from '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../src/core/app.mjs';
import { parseLinuxQuotaOutput, runStorageCleanup } from '../../src/storage/storage.mjs';

function mkTempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `smarttech-stg-${name}-`));
}

function makePdf(sizeBytes, seedText = 'SMARTTECH-DATA') {
  const header = Buffer.from(`%PDF-1.4\n% ${seedText}\n`);
  if (sizeBytes <= header.length) return header.subarray(0, sizeBytes);
  const body = Buffer.alloc(sizeBytes - header.length, 0x41);
  return Buffer.concat([header, body]);
}

async function reqJson(baseUrl, method, urlPath, { body = undefined, bearer = '' } = {}) {
  const headers = { 'X-Requested-With': 'fetch' };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function uploadStream(baseUrl, bearer, filename, buf, { folderId = null, taskId = null } = {}) {
  const headers = {
    Authorization: `Bearer ${bearer}`,
    'X-Requested-With': 'fetch',
    'Content-Type': 'application/octet-stream',
    'X-File-Name': encodeURIComponent(filename),
  };
  if (folderId) headers['X-Folder-Id'] = String(folderId);
  if (taskId) headers['X-Task-Id'] = String(taskId);

  const res = await fetch(`${baseUrl}/api/v1/files/upload`, {
    method: 'POST',
    headers,
    body: buf,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test('Storage Management: streaming encryption, dedup, quotas, concurrency, IDOR, disk limits & cleanup', async () => {
  const dir = mkTempDir('full');
  const mysql = createTestMysqlDb('stg');
  const saPw = 'SuperStorage#2026!';
  const userPw = 'StaffStorage#2026!';
  const app = createApp({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    SMARTTECH_DATA_DIR: dir,
    ...mysql.env,
    BACKUPS_DIR: path.join(dir, 'backups'),
    UPLOADS_DIR: path.join(dir, 'uploads'),
    LOGS_DIR: path.join(dir, 'logs'),
    DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    AUTH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
    BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    ADMIN_EMAIL: 'sa@storage.local',
    ADMIN_PASSWORD: saPw,
  }, { skipMigrationBackup: true });

  const addr = await app.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const login = async (email, password) => {
      const r = await reqJson(baseUrl, 'POST', '/api/v1/login', {
        body: { email, password, clientType: 'mobile' },
      });
      assert.equal(r.status, 200);
      return r.data.accessToken;
    };

    const tokSa = await login('sa@storage.local', saPw);

    // Create 3 employees + 1 project + 1 task
    const mkEmp = async (name, email, access = 'employee') => {
      const r = await reqJson(baseUrl, 'POST', '/api/users', {
        bearer: tokSa,
        body: { name, email, access },
      });
      assert.equal(r.status, 200);
      setTestUserPassword(app.db, r.data.id, userPw);
      return r.data;
    };

    const emp1 = await mkEmp('Emp One', 'e1@storage.local');
    const emp2 = await mkEmp('Emp Two', 'e2@storage.local');
    const emp3 = await mkEmp('Emp Three', 'e3@storage.local');
    const tok1 = await login('e1@storage.local', userPw);
    const tok2 = await login('e2@storage.local', userPw);
    const tok3 = await login('e3@storage.local', userPw);

    const proj = await reqJson(baseUrl, 'POST', '/api/projects', {
      bearer: tokSa,
      body: { name: 'Storage Proj', client: 'Internal', memberIds: [emp1.id] },
    });
    const task = await reqJson(baseUrl, 'POST', '/api/tasks', {
      bearer: tokSa,
      body: { projectId: proj.data.id, title: 'Attach Docs', assigneeId: emp1.id },
    });

    // 1. Folder creation & duplicate prevention
    const fld = await reqJson(baseUrl, 'POST', '/api/folders', { bearer: tok1, body: { name: 'Contracts' } });
    assert.equal(fld.status, 200);
    const dupFld = await reqJson(baseUrl, 'POST', '/api/folders', { bearer: tok1, body: { name: 'contracts' } });
    assert.equal(dupFld.status, 409);

    // 2. Multi-chunk streaming upload (> 150 KB, crosses multiple 64KB GCM chunks) + disk encryption check
    const pdf1 = makePdf(150 * 1024, 'CONFIDENTIAL-CONTRACT-PAYLOAD');
    const up1 = await uploadStream(baseUrl, tok1, '../../evil/contract.pdf', pdf1, {
      folderId: fld.data.id,
      taskId: task.data.id,
    });
    assert.equal(up1.status, 200);
    assert.equal(up1.data.originalName, 'contract.pdf');
    assert.equal(up1.data.sizeBytes, pdf1.length);

    // Verify physical blob on disk is encrypted STFS1, NOT plaintext PDF
    const blobFiles = fs.readdirSync(path.join(app.cfg.uploadsDir, 'blobs'));
    assert.equal(blobFiles.length, 1);
    const onDisk = fs.readFileSync(path.join(app.cfg.uploadsDir, 'blobs', blobFiles[0]));
    assert.equal(onDisk.subarray(0, 5).toString('ascii'), 'STFS1');
    assert.equal(onDisk.includes('CONFIDENTIAL-CONTRACT-PAYLOAD'), false);

    // Owner download exact byte match
    const dl1 = await fetch(`${baseUrl}/api/v1/files/${up1.data.id}/download`, {
      headers: { Authorization: `Bearer ${tok1}` },
    });
    assert.equal(dl1.status, 200);
    assert.equal(dl1.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.ok(Buffer.from(await dl1.arrayBuffer()).equals(pdf1));

    const inline1 = await fetch(`${baseUrl}/api/v1/files/${up1.data.id}/download?inline=1`, {
      headers: { Authorization: `Bearer ${tok1}` },
    });
    assert.equal(inline1.status, 200);
    assert.ok(inline1.headers.get('content-disposition').startsWith('inline;'));
    assert.equal(inline1.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'self'");
    assert.equal(inline1.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.ok(Buffer.from(await inline1.arrayBuffer()).equals(pdf1));

    // 3. Unauthorized download (IDOR) blocked + audited
    const unauthDl = await fetch(`${baseUrl}/api/v1/files/${up1.data.id}/download`, {
      headers: { Authorization: `Bearer ${tok2}` },
    });
    assert.equal(unauthDl.status, 403);
    const unauthTaskDl = await fetch(`${baseUrl}/api/v1/files/${up1.data.id}/download`, {
      headers: { Authorization: `Bearer ${tok3}` },
    });
    assert.equal(unauthTaskDl.status, 403);
    const deniedLog = app.db.get("SELECT action, status FROM audit_logs WHERE action = 'file.download_denied' ORDER BY id DESC LIMIT 1");
    assert.equal(deniedLog.status, 'denied');

    // 4. Share permission ('view' blocks download, 'download' allows download)
    const shareView = await reqJson(baseUrl, 'POST', `/api/files/${up1.data.id}/share`, {
      bearer: tok1,
      body: { targetUserId: emp2.id, permission: 'view', note: 'FYI' },
    });
    assert.equal(shareView.status, 200);
    const dlViewOnly = await fetch(`${baseUrl}/api/v1/files/${up1.data.id}/download`, {
      headers: { Authorization: `Bearer ${tok2}` },
    });
    assert.equal(dlViewOnly.status, 403);

    const shareDl = await reqJson(baseUrl, 'POST', `/api/files/${up1.data.id}/share`, {
      bearer: tok1,
      body: { targetUserId: emp2.id, permission: 'download' },
    });
    assert.equal(shareDl.status, 200);
    const dlSharedOk = await fetch(`${baseUrl}/api/v1/files/${up1.data.id}/download`, {
      headers: { Authorization: `Bearer ${tok2}` },
    });
    assert.equal(dlSharedOk.status, 200);
    assert.ok(Buffer.from(await dlSharedOk.arrayBuffer()).equals(pdf1));

    // 5. SHA-256 Deduplication & Reference Counting
    const upDup = await uploadStream(baseUrl, tok2, 'contract-copy.pdf', pdf1);
    assert.equal(upDup.status, 200);
    assert.equal(upDup.data.deduplicated, true);
    assert.equal(fs.readdirSync(path.join(app.cfg.uploadsDir, 'blobs')).length, 1, 'Deduplicated upload must reuse single blob');
    assert.equal(app.db.get('SELECT ref_count FROM file_blobs WHERE sha256 = ?', up1.data.sha256).ref_count, 2);

    // Permanent delete by emp1 decrements ref_count to 1, keeping physical blob for emp2
    const del1 = await reqJson(baseUrl, 'DELETE', `/api/files/${up1.data.id}?permanent=1`, { bearer: tok1 });
    assert.equal(del1.status, 200);
    assert.equal(app.db.get('SELECT ref_count FROM file_blobs WHERE sha256 = ?', up1.data.sha256).ref_count, 1);
    assert.equal(fs.readdirSync(path.join(app.cfg.uploadsDir, 'blobs')).length, 1);

    // Permanent delete by emp2 drops ref_count to 0 and unlinks physical blob
    const del2 = await reqJson(baseUrl, 'DELETE', `/api/files/${upDup.data.id}?permanent=1`, { bearer: tok2 });
    assert.equal(del2.status, 200);
    assert.equal(fs.readdirSync(path.join(app.cfg.uploadsDir, 'blobs')).length, 0);

    // 6. Malicious / blocked file extensions rejected
    const badJs = await uploadStream(baseUrl, tok1, 'shell.js', Buffer.from('console.log(1);'));
    assert.equal(badJs.status, 400);
    const fakePdf = await uploadStream(baseUrl, tok1, 'evil.pdf', Buffer.from('MZ\x90\x00'));
    assert.equal(fakePdf.status, 400);

    // 7. User Quota, Daily Upload & Download Limits Enforcement
    // Emp3 quota: maxStorage = 100 KB, maxFile = 80 KB, dailyUpload = 120 KB, dailyDownload = 100 KB
    const setQ = await reqJson(baseUrl, 'PUT', `/api/admin/storage/quotas/${emp3.id}`, {
      bearer: tokSa,
      body: {
        maxStorageBytes: 100 * 1024,
        maxFileBytes: 80 * 1024,
        dailyUploadBytes: 120 * 1024,
        dailyDownloadBytes: 100 * 1024,
        canUpload: true,
        canDownload: true,
        retentionDays: 0,
      },
    });
    assert.equal(setQ.status, 200);

    // Partial update of maxStorageBytes preserves existing per-user file/daily limits, and GET reports custom flag
    const partialQ = await reqJson(baseUrl, 'PUT', `/api/admin/storage/quotas/${emp3.id}`, {
      bearer: tokSa,
      body: { maxStorageBytes: 100 * 1024 },
    });
    assert.equal(partialQ.status, 200);
    assert.equal(partialQ.data.maxFileBytes, 80 * 1024);
    assert.equal(partialQ.data.dailyUploadBytes, 120 * 1024);
    const getQ = await reqJson(baseUrl, 'GET', `/api/admin/storage/quotas/${emp3.id}`, { bearer: tokSa });
    assert.equal(getQ.status, 200);
    assert.equal(getQ.data.hasCustomMaxStorage, true);
    assert.equal(getQ.data.maxStorageBytes, 100 * 1024);
    assert.equal((await reqJson(baseUrl, 'GET', `/api/admin/storage/quotas/${emp3.id}`, { bearer: tok1 })).status, 403);

    const tooBig = await uploadStream(baseUrl, tok3, 'too-big.pdf', makePdf(90 * 1024, 'BIG'));
    assert.equal(tooBig.status, 413);

    const ok60 = await uploadStream(baseUrl, tok3, 'ok60.pdf', makePdf(60 * 1024, 'OK60'));
    assert.equal(ok60.status, 200);

    const overQuota = await uploadStream(baseUrl, tok3, 'over60.pdf', makePdf(60 * 1024, 'OVER60'));
    assert.equal(overQuota.status, 413);

    // Daily download limit test (100 KB max; 2x 60 KB -> second fails 429)
    const dlOk1 = await fetch(`${baseUrl}/api/v1/files/${ok60.data.id}/download`, { headers: { Authorization: `Bearer ${tok3}` } });
    assert.equal(dlOk1.status, 200);
    await dlOk1.arrayBuffer();
    const dlBlocked = await fetch(`${baseUrl}/api/v1/files/${ok60.data.id}/download`, { headers: { Authorization: `Bearer ${tok3}` } });
    assert.equal(dlBlocked.status, 429);

    // 8. Concurrent Uploads Must NOT Exceed User Quota (emp2 gets 100 KB max, fires 3 parallel 60 KB uploads)
    await reqJson(baseUrl, 'PUT', `/api/admin/storage/quotas/${emp2.id}`, {
      bearer: tokSa,
      body: {
        maxStorageBytes: 100 * 1024,
        maxFileBytes: 80 * 1024,
        dailyUploadBytes: 500 * 1024,
        dailyDownloadBytes: 500 * 1024,
      },
    });
    const concurrentResults = await Promise.all([
      uploadStream(baseUrl, tok2, 'c1.pdf', makePdf(60 * 1024, 'CONC1')),
      uploadStream(baseUrl, tok2, 'c2.pdf', makePdf(60 * 1024, 'CONC2')),
      uploadStream(baseUrl, tok2, 'c3.pdf', makePdf(60 * 1024, 'CONC3')),
    ]);
    const successes = concurrentResults.filter(r => r.status === 200);
    const rejections = concurrentResults.filter(r => r.status === 413 || r.status === 429);
    assert.equal(successes.length, 1, `Expected exactly 1 concurrent upload to succeed, got ${successes.length}`);
    assert.equal(rejections.length, 2);

    // 9. Automatic Storage Protection (70/80/90/95%) & Insufficient Disk Space
    app.cfg.simulatedDiskStats = { totalBytes: 1000 * 1024 * 1024, availableBytes: 280 * 1024 * 1024 }; // 72% used -> warning
    let dash = await reqJson(baseUrl, 'GET', '/api/admin/storage/dashboard', { bearer: tokSa });
    assert.equal(dash.status, 200);
    assert.equal(dash.data.disk.protectionLevel, 'warning');

    app.cfg.simulatedDiskStats = { totalBytes: 1000 * 1024 * 1024, availableBytes: 180 * 1024 * 1024 }; // 82% used -> admin_notify
    dash = await reqJson(baseUrl, 'GET', '/api/admin/storage/dashboard', { bearer: tokSa });
    assert.equal(dash.data.disk.protectionLevel, 'admin_notify');

    app.cfg.simulatedDiskStats = { totalBytes: 1000 * 1024 * 1024, availableBytes: 80 * 1024 * 1024 }; // 92% used -> block uploads (507)
    const blockedByDisk = await uploadStream(baseUrl, tok1, 'blocked92.pdf', makePdf(2048, 'BLOCK92'));
    assert.equal(blockedByDisk.status, 507);

    // Reset simulated disk & verify cleanup leaves active files untouched while removing expired trash/tmp
    app.cfg.simulatedDiskStats = HEALTHY_TEST_DISK; // back to a healthy simulated disk, never the host disk
    const tmpOld = path.join(app.cfg.uploadsDir, '.tmp', 'stale.part');
    fs.writeFileSync(tmpOld, 'junk');
    const oldTime = new Date(Date.now() - 48 * 3600_000);
    fs.utimesSync(tmpOld, oldTime, oldTime);

    const activeKeep = await uploadStream(baseUrl, tok1, 'active-keep.pdf', makePdf(2048, 'KEEP'));
    assert.equal(activeKeep.status, 200);
    const trashFile = await uploadStream(baseUrl, tok1, 'trash-me.pdf', makePdf(2048, 'TRASH'));
    assert.equal(trashFile.status, 200);
    await reqJson(baseUrl, 'DELETE', `/api/files/${trashFile.data.id}`, { bearer: tok1 });
    app.db.run("UPDATE files SET trashed_at = datetime('now', '-45 days') WHERE id = ?", trashFile.data.id);

    const cleanupRes = runStorageCleanup(app.db, app.cfg, { reason: 'test' });
    assert.ok(cleanupRes.removedTempFiles >= 1);
    assert.equal(cleanupRes.removedExpiredTrash, 1);
    assert.ok(app.db.get("SELECT id FROM files WHERE id = ? AND status = 'active'", activeKeep.data.id), 'Active employee file must never be deleted by cleanup');
    assert.equal(app.db.get('SELECT id FROM files WHERE id = ?', trashFile.data.id), undefined);

    // 10. Non-admin cannot access storage dashboard or settings
    assert.equal((await reqJson(baseUrl, 'GET', '/api/admin/storage/dashboard', { bearer: tok1 })).status, 403);
    assert.equal((await reqJson(baseUrl, 'PUT', '/api/admin/storage/settings', { bearer: tok1, body: { warnPct: 50 } })).status, 403);
  } finally {
    await app.stop();
    mysql.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseLinuxQuotaOutput extracts real cPanel account disk usage and quota limits cleanly', () => {
  const unwrapped = `Disk quotas for user acct (uid 1001):\n     Filesystem  blocks   quota   limit   grace\n/dev/nvme0n1p1 10276045* 25600000 25600000`;
  const r1 = parseLinuxQuotaOutput(unwrapped);
  assert.equal(r1.usedBytes, 10276045 * 1024);
  assert.equal(r1.limitBytes, 25600000 * 1024);
  assert.equal(r1.overQuota, true);

  const wrapped = `Disk quotas for user acct (uid 1001):\n  Filesystem  blocks  quota  limit\n  /dev/sda1\n             1048576 25600000 30720000`;
  const r2 = parseLinuxQuotaOutput(wrapped);
  assert.equal(r2.usedBytes, 1048576 * 1024);
  assert.equal(r2.limitBytes, 25600000 * 1024);
  assert.equal(r2.overQuota, false);
});
