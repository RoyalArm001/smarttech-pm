import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { discoverRepoDir, inspectGitRepository, syncGitCheckout } from './git.mjs';
import {
  autoUpdateScheduleDue,
  compare,
  getAutoUpdateSettings,
  openOperations,
  save,
  saveAutoUpdateSettings,
  statusOf,
} from './operations.mjs';
import { loadSharedEnv, readValidPointer, runWorker } from './deployment.mjs';
import { loadConfig } from '../src/config.mjs';
import { drainRequests } from './maintenance.mjs';
import { listBackupFiles, restoreEncryptedBackup, verifyEncryptedBackup } from '../src/backup.mjs';

function resolveDbPath(ctx) {
  const env = loadSharedEnv(ctx);
  if (env.DB_PATH && path.isAbsolute(env.DB_PATH)) return env.DB_PATH;
  return ctx.dbPath;
}

export function verifyRuntimeDbIntegrity(ctx) {
  const dbPath = resolveDbPath(ctx);
  if (!fs.existsSync(dbPath) || fs.statSync(dbPath).size === 0) {
    return { exists: false, ok: true, dbPath };
  }
  const probe = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = probe.prepare('PRAGMA integrity_check').get();
    return {
      exists: true,
      ok: row?.integrity_check === 'ok',
      detail: row?.integrity_check || 'unknown',
      dbPath,
    };
  } catch (err) {
    return { exists: true, ok: false, detail: err.message, dbPath };
  } finally {
    probe.close();
  }
}

export function repairCorruptSqliteFromLatestBackup(ctx) {
  const integrity = verifyRuntimeDbIntegrity(ctx);
  if (integrity.ok) {
    return { repaired: false, reason: 'Database integrity OK', dbPath: integrity.dbPath };
  }
  const env = loadSharedEnv(ctx);
  const cfg = loadConfig(
    { ...env, NODE_ENV: 'production', SHARED_DIR: ctx.shared, DB_PATH: integrity.dbPath },
    { allowSetupMode: true }
  );
  if (!cfg.backupKey || !cfg.setupDetails?.hasValidBackupKey) {
    return { repaired: false, reason: 'Missing valid BACKUP_ENCRYPTION_KEY for automated restore', detail: integrity.detail };
  }
  const backups = listBackupFiles(cfg);
  for (const b of backups) {
    try {
      const check = verifyEncryptedBackup(b.filePath, cfg);
      if (!check.ok) continue;
      // Archive corrupt files cleanly before restoring backup so forensics remain intact.
      const quarantineDir = path.join(path.dirname(integrity.dbPath), `quarantine-${Date.now()}`);
      fs.mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
      for (const suffix of ['', '-wal', '-shm']) {
        const src = integrity.dbPath + suffix;
        if (fs.existsSync(src)) fs.renameSync(src, path.join(quarantineDir, path.basename(src)));
      }
      restoreEncryptedBackup(b.filePath, cfg, { confirm: true, preserveNewerEmployees: false });
      return {
        repaired: true,
        backupFile: b.fileName,
        quarantineDir,
        dbPath: integrity.dbPath,
      };
    } catch { /* try older verified backup */ }
  }
  return { repaired: false, reason: 'No valid encrypted backup found for corrupted database', detail: integrity.detail };
}

export async function quickHealthProbe(ctx, id, url) {
  const endpoint = new URL('/api/v1/health', url);
  const homeEndpoint = new URL('/', url);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      endpoint.searchParams.set('probe', String(Date.now()));
      const res = await fetch(endpoint, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4000) });
      if (res.ok) {
        const data = await res.json();
        const homeRes = await fetch(homeEndpoint, { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(4000) });
        await homeRes.body?.cancel();
        if (data.ok && data.instance === id && homeRes.status < 500) {
          return { ok: true, status: homeRes.status, version: data.version };
        }
      } else {
        await res.body?.cancel();
      }
    } catch { /* retry once */ }
    if (attempt === 0) await new Promise(r => setTimeout(r, 2500));
  }
  return { ok: false };
}

export async function syncPostInstallGit(ctx, services = {}) {
  const repoDir = discoverRepoDir(ctx, services.repoDir);
  if (!repoDir) return null;
  const gitResult = await syncGitCheckout(repoDir).catch(err => ({ synced: false, skipped: true, reason: err.message }));
  const db = openOperations(ctx.shared);
  try {
    if (gitResult?.status) save(db, 'git', gitResult.status);
    else save(db, 'git', await inspectGitRepository(repoDir, { fetch: false }));
  } finally {
    db.close();
  }
  return gitResult;
}

export async function runCpanelGitSync(ctx, services, { actor = 'super_admin' } = {}) {
  const db = openOperations(ctx.shared);
  let jobId = null;
  let gitResult = null;
  let checkedRelease = null;
  let willInstall = false;
  try {
    const queuedSync = db.prepare("SELECT id, actor FROM jobs WHERE state='queued' AND action='sync' ORDER BY id LIMIT 1").get();
    const busyOther = db.prepare("SELECT id FROM jobs WHERE state='running' OR (state='queued' AND action!='sync')").get();
    if (busyOther) {
      throw Object.assign(new Error('Another deployment action is pending'), { code: 'BUSY' });
    }
    if (queuedSync) {
      jobId = Number(queuedSync.id);
      db.prepare("UPDATE jobs SET state='running',progress=15,step='Синхронизация Git в cPanel' WHERE id=?").run(jobId);
    } else {
      jobId = Number(
        db.prepare("INSERT INTO jobs(action,actor,state,progress,step) VALUES('sync',?,'running',15,'Синхронизация Git в cPanel')").run(String(actor)).lastInsertRowid
      );
    }
    await drainRequests(db);
    const repoDir = discoverRepoDir(ctx, services.repoDir);
    if (repoDir) {
      gitResult = await syncGitCheckout(repoDir);
      if (gitResult.status) save(db, 'git', gitResult.status);
      db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(
        jobId,
        gitResult.synced
          ? `cPanel Git synced to ${gitResult.status?.headSha || 'HEAD'} (${gitResult.status?.branch || 'main'})`
            + (gitResult.rebuild?.needed ? (gitResult.rebuild.ok ? '; web assets rebuilt' : `; web asset rebuild FAILED: ${gitResult.rebuild.error}`) : '')
          : `cPanel Git sync skipped: ${gitResult.reason}`
      );
    } else {
      db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(jobId, 'cPanel Git repository directory not found; checking GitHub Releases');
    }

    db.prepare("UPDATE jobs SET progress=35,step='Проверка GitHub Releases' WHERE id=?").run(jobId);
    const nowIso = new Date().toISOString();
    checkedRelease = { ...(await services.latest()), checkedAt: nowIso };
    save(db, 'latest', checkedRelease);
    save(db, 'checkedAt', nowIso);
    saveAutoUpdateSettings(db, { lastCheckAt: nowIso });
    const st = statusOf(db);
    willInstall = st.available;

    db.prepare("UPDATE jobs SET state='done',progress=100,step=?,finished=CURRENT_TIMESTAMP WHERE id=?").run(
      willInstall
        ? `Git синхронизирован · Найден релиз v${checkedRelease.version}, запуск установки`
        : gitResult?.synced
          ? `Git синхронизирован (${gitResult.status?.headSha || ''}) · Актуальная версия v${st.current}`
          : `Проверка завершена · Актуальная версия v${st.current}`,
      jobId
    );
    if (gitResult?.synced && !willInstall) {
      try {
        fs.mkdirSync(path.join(ctx.root, 'tmp'), { recursive: true });
        fs.writeFileSync(path.join(ctx.root, 'tmp', 'restart.txt'), `${nowIso}\n`);
      } catch { /* ignore */ }
    }
  } catch (err) {
    if (jobId) {
      try {
        db.prepare("UPDATE jobs SET state='failed',progress=100,step=?,finished=CURRENT_TIMESTAMP WHERE id=?").run(err.message.slice(0, 200), jobId);
        db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(jobId, `Sync error: ${err.message}`);
      } catch { /* ignore */ }
    }
    throw err;
  } finally {
    db.close();
  }

  // Install only when the job above announced it (release newer than the running code) AND it is newer than
  // the activated release. Without active.json (Git-only checkout) the pointer version is unknown ('0.0.0'),
  // so the running version decides; otherwise every sync re-downloaded and reinstalled the current release.
  if (willInstall && checkedRelease && compare(checkedRelease.version, statusVersionSafe(ctx)) > 0) {
    await runWorker(ctx, services, 'install');
    // Re-save Git checkout state after verified release install
    const repoDir = discoverRepoDir(ctx, services.repoDir);
    if (repoDir) {
      const postGit = await syncGitCheckout(repoDir).catch(() => null);
      const dbAfter = openOperations(ctx.shared);
      try {
        if (postGit?.status) save(dbAfter, 'git', postGit.status);
      } finally {
        dbAfter.close();
      }
    }
  }
  return { gitResult, latest: checkedRelease };
}

function statusVersionSafe(ctx) {
  const ptr = readValidPointer(ctx);
  if (ptr?.current) {
    const vf = path.join(ctx.releases, ptr.current, 'version.json');
    if (fs.existsSync(vf)) {
      try { return JSON.parse(fs.readFileSync(vf, 'utf8')).version; } catch { /* ignore */ }
    }
  }
  return '0.0.0';
}

export async function runAutoUpdateCron(ctx, services) {
  const db = openOperations(ctx.shared);
  let autoCfg;
  let st;
  try {
    if (db.prepare("SELECT id FROM jobs WHERE state IN ('queued','running')").get()) {
      return { ran: false, reason: 'busy' };
    }
    autoCfg = getAutoUpdateSettings(db);
    st = statusOf(db);
  } finally {
    db.close();
  }

  const due = autoUpdateScheduleDue(autoCfg);
  if (!due.checkDue && !due.installDue) return { ran: false, reason: 'not_due' };

  if (due.checkDue) {
    await runWorker(ctx, services, 'check');
  }

  const dbAfter = openOperations(ctx.shared);
  try {
    st = statusOf(dbAfter);
    autoCfg = getAutoUpdateSettings(dbAfter);
  } finally {
    dbAfter.close();
  }

  if (due.installDue && (st.available || (autoCfg.syncGit && st.git?.updateAvailable))) {
    if (autoCfg.syncGit) {
      await runCpanelGitSync(ctx, services, { actor: 'auto-schedule' });
    } else if (st.available) {
      await runWorker(ctx, services, 'install');
    }
    const dbDone = openOperations(ctx.shared);
    try {
      saveAutoUpdateSettings(dbDone, { lastAutoUpdateAt: new Date().toISOString() });
    } finally {
      dbDone.close();
    }
    return { ran: true, action: 'auto_install', available: st.available };
  }
  return { ran: due.checkDue, action: due.checkDue ? 'auto_check' : 'none' };
}

export async function runHealthWatchdogWithSelfHeal(ctx, services, url, { trigger = 'watchdog', forceProbe = false } = {}) {
  const db = openOperations(ctx.shared);
  let autoCfg;
  let st;
  try {
    if (db.prepare("SELECT id FROM jobs WHERE state IN ('queued','running')").get()) {
      return { ok: true, skipped: true, reason: 'busy' };
    }
    autoCfg = getAutoUpdateSettings(db);
    st = statusOf(db);
  } finally {
    db.close();
  }
  if (!forceProbe && !autoCfg.selfHeal) {
    return { ok: true, skipped: true, reason: 'disabled' };
  }

  // 1. Verify SQLite integrity first; repair from latest verified encrypted backup ONLY if corrupted.
  const dbHealth = repairCorruptSqliteFromLatestBackup(ctx);
  if (dbHealth.repaired) {
    const dbRec = openOperations(ctx.shared);
    try {
      save(dbRec, 'recovery', {
        at: new Date().toISOString(),
        trigger,
        kind: 'database_backup_restore',
        restoredBackup: dbHealth.backupFile,
        ok: true,
        reason: 'SQLite integrity check failed; restored from verified encrypted backup',
      });
    } finally {
      dbRec.close();
    }
  }

  // 2. Check active pointer and HTTP health
  const pointer = readValidPointer(ctx);
  if (!pointer || !pointer.current) {
    await runWorker(ctx, services, 'recover');
    const restoredPtr = readValidPointer(ctx);
    const dbRec = openOperations(ctx.shared);
    try {
      save(dbRec, 'recovery', {
        at: new Date().toISOString(),
        trigger,
        kind: 'pointer_recovery',
        restoredId: restoredPtr?.current || null,
        ok: Boolean(restoredPtr?.current),
        reason: 'Missing or invalid active.json restored automatically',
      });
    } finally {
      dbRec.close();
    }
    return { ok: true, recovered: true, kind: 'pointer_recovery', restoredId: restoredPtr?.current };
  }

  if (!url) return { ok: true, dbRepaired: dbHealth.repaired };
  const probe = services.quickHealth
    ? await services.quickHealth(ctx, pointer.current, url)
    : await quickHealthProbe(ctx, pointer.current, url);
  if (probe.ok) return { ok: true, dbRepaired: dbHealth.repaired, version: probe.version };

  // Active release failed health probe -> Self-heal by rolling back to previous or recovering verified candidate
  const canRollback = Boolean(st.previous);
  try {
    if (canRollback) {
      await runWorker(ctx, services, 'rollback');
    } else {
      // Archive damaged/unhealthy active.json so `recover` can restore pointer.previous or newest verified release.
      const bootBkDir = path.join(ctx.shared, 'backups', 'bootstrap', new Date().toISOString().replace(/[:.]/g, '-'));
      fs.mkdirSync(bootBkDir, { recursive: true, mode: 0o700 });
      if (fs.existsSync(ctx.pointer)) fs.copyFileSync(ctx.pointer, path.join(bootBkDir, 'active.json.unhealthy'));
      fs.rmSync(ctx.pointer, { force: true });
      const preferred = pointer.previous && pointer.previous !== pointer.current ? pointer.previous : undefined;
      await runWorker(ctx, services, 'recover', preferred);
    }
    const restored = readValidPointer(ctx);
    const dbRec = openOperations(ctx.shared);
    try {
      save(dbRec, 'recovery', {
        at: new Date().toISOString(),
        trigger,
        kind: canRollback ? 'auto_rollback' : 'auto_recover',
        failedId: pointer.current,
        restoredId: restored?.current || null,
        ok: true,
        reason: 'Live health probe failed (HTTP 500/unreachable); automatically restored previous healthy release',
      });
    } finally {
      dbRec.close();
    }
    return { ok: true, recovered: true, kind: canRollback ? 'auto_rollback' : 'auto_recover', restoredId: restored?.current };
  } catch (err) {
    const dbRec = openOperations(ctx.shared);
    try {
      save(dbRec, 'recovery', {
        at: new Date().toISOString(),
        trigger,
        kind: 'self_heal_failed',
        failedId: pointer.current,
        ok: false,
        reason: err.message,
      });
    } finally {
      dbRec.close();
    }
    throw err;
  }
}
