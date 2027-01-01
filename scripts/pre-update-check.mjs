import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createEncryptedBackup } from '../src/db/backup.mjs';
import { ensurePrivateDir, loadConfig } from '../src/core/config.mjs';
import { sha256Hex } from '../src/auth/crypto.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';
import { initializeMysqlSchema } from '../src/db/mysql-schema.mjs';

function parseArg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.find(a => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : '';
}

const cfg = loadConfig(process.env);
const lockPath = path.join(cfg.sharedDir || cfg.dataRoot, 'update.lock');
ensurePrivateDir(path.dirname(lockPath));

const releaseArtifact = parseArg('artifact');
const expectedSha = parseArg('expected-sha256').toLowerCase();
const releaseSig = parseArg('release-signature');
const toVersion = parseArg('to-version') || 'unknown';
const gitCommit = parseArg('git-commit') || '';
const authorizedBy = parseArg('authorized-by') || process.env.UPDATE_AUTHORIZED_BY || '';

if (!authorizedBy) {
  console.error(JSON.stringify({ ok: false, error: 'Deployment rejected: --authorized-by (Super Admin ID/email) is required' }));
  process.exit(1);
}

if (releaseArtifact) {
  const buf = fs.readFileSync(path.resolve(releaseArtifact));
  const actualSha = sha256Hex(buf);
  if (expectedSha && actualSha !== expectedSha) {
    console.error(JSON.stringify({ ok: false, error: 'Release SHA-256 verification failed', actualSha, expectedSha }));
    process.exit(1);
  }
  if (cfg.updateHmacSecret) {
    if (!releaseSig) {
      console.error(JSON.stringify({ ok: false, error: 'UPDATE_HMAC_SECRET is configured, --release-signature is required' }));
      process.exit(1);
    }
    const expectedSig = crypto.createHmac('sha256', cfg.updateHmacSecret).update(actualSha).digest('hex');
    const a = Buffer.from(releaseSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      console.error(JSON.stringify({ ok: false, error: 'Release HMAC signature verification failed' }));
      process.exit(1);
    }
  }
}

try {
  const fd = fs.openSync(lockPath, 'wx');
  const updateId = `upd-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(fd, JSON.stringify({ updateId, pid: process.pid, startedAt: new Date().toISOString(), authorizedBy }));
  fs.closeSync(fd);

  const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
  try {
    initializeMysqlSchema(db, cfg.mysqlConfig.database);
    const userCount = db.get('SELECT COUNT(*) AS n FROM users').n;
    const actor = db.get(
      "SELECT id, access FROM users WHERE email = ? AND access = 'super_admin' AND active = 1",
      authorizedBy.toLowerCase()
    );
    if (userCount > 0 && !actor) {
      throw new Error(`Deployment rejected: '${authorizedBy}' is not an active Super Admin`);
    }
    const bk = createEncryptedBackup(db, cfg, { kind: 'pre_update', createdBy: actor?.id || null, verifyAfter: true });
    if (!bk.verified) {
      throw new Error('Mandatory pre-update backup verification failed');
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(cfg.appRoot, 'package.json'), 'utf8'));
    let fromVer = pkg.version || '1.0.0';
    const verFile = path.join(cfg.appRoot, 'version.json');
    if (fs.existsSync(verFile)) {
      try { fromVer = JSON.parse(fs.readFileSync(verFile, 'utf8')).version || fromVer; } catch { /* fallback */ }
    }
    db.run(
      `INSERT INTO system_updates (update_id, from_version, to_version, git_commit, release_sha256, backup_id, status, initiated_by, notes)
       VALUES (?, ?, ?, ?, ?, ?, 'started', ?, ?)`,
      updateId,
      fromVer,
      toVersion,
      gitCommit,
      expectedSha || null,
      bk.backupId,
      actor?.id || null,
      `authorizedBy=${authorizedBy}`
    );
    db.appendAuditLog({
      actorUserId: actor?.id || null,
      actorRole: actor?.access || 'deployer',
      action: 'system.pre_update_ready',
      targetType: 'update',
      targetId: updateId,
      status: 'success',
      details: { toVersion, gitCommit, backupId: bk.backupId },
    });
    console.log(JSON.stringify({ ok: true, updateId, backupId: bk.backupId, lockPath }, null, 2));
  } catch (err) {
    fs.rmSync(lockPath, { force: true });
    throw err;
  } finally {
    db.close();
  }
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
}
