import { evaluateHealthResponse, healthProbeRequest } from './health-protocol.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { discoverRepoDir, inspectGitRepository, syncGitCheckout } from './git.mjs';
import {
  autoUpdateScheduleDue,
  compare,
  getAutoUpdateSettings,
  openOperations,
  save,
  saveAutoUpdateSettings,
  setting,
  statusOf,
} from './operations.mjs';
import { loadSharedEnv, readValidPointer, runWorker } from './deployment.mjs';
import { inspectEnvReadiness, loadConfig } from '../src/core/config.mjs';
import { drainRequests } from './maintenance.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';
import { ensureWeeklyBackup } from '../src/db/backup.mjs';
import { isReleaseQuarantined } from './update-errors.mjs';

export function installationStatus(ctx, db) {
  const status = statusOf(db);
  const installed = statusVersionSafe(ctx);
  if (installed !== '0.0.0') {
    status.current = installed;
    status.available = Boolean(status.latest && compare(status.latest.version, installed) > 0);
  }
  return status;
}

export function verifyRuntimeMysqlHealth(ctx) {
  const env = loadSharedEnv(ctx);
  const readiness = inspectEnvReadiness(env, ctx.shared);
  if (readiness.needsSetup) {
    return { configured: false, ok: true, setupMode: true };
  }
  const cfg = loadConfig(env, { allowSetupMode: true });
  const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
  try {
    db.connect; // already connected upon MysqlDatabase instantiation
    const ping = db.get('SELECT 1 AS ok');
    return { configured: true, ok: ping?.ok === 1, engine: 'mysql', serverVersion: db.serverVersion || '' };
  } catch (err) {
    return { configured: true, ok: false, engine: 'mysql', detail: err.message };
  } finally {
    db.close();
  }
}

export function runScheduledWeeklyBackupCheck(ctx) {
  const env = loadSharedEnv(ctx);
  const readiness = inspectEnvReadiness(env, ctx.shared);
  if (readiness.needsSetup) return { skipped: true, reason: 'setup_mode' };
  const cfg = loadConfig(env, { allowSetupMode: true });
  const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig));
  try {
    db.connect; // already connected upon MysqlDatabase instantiation
    return ensureWeeklyBackup(db, cfg);
  } catch (err) {
    return { skipped: true, error: err.message };
  } finally {
    db.close();
  }
}

export async function quickHealthProbe(ctx, id, url) {
  const env = loadSharedEnv(ctx);
  const homeEndpoint = new URL('/', url);
  let expectedVersion = null;
  let expectedSchema = null;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(ctx.releases, id, 'version.json'), 'utf8'));
    expectedVersion = meta.version || null;
    expectedSchema = meta.schema || null;
  } catch { /* ignore if corrupt; evaluateHealthResponse checks instance/status */ }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { url: endpoint, headers, secure } = healthProbeRequest(ctx, id, url, env);
      const res = await fetch(endpoint, { headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4000) });
      const data = await res.json().catch(() => null);
      const verdict = evaluateHealthResponse(res.status, data, {
        instance: id,
        version: expectedVersion,
        expectedSchema,
        secure,
        allowSetupMode: false,
      });
      if (verdict.ready) {
        const homeRes = await fetch(homeEndpoint, { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(4000) });
        await homeRes.body?.cancel();
        if (homeRes.status < 500) {
          return { ok: true, status: homeRes.status, version: verdict.version };
        }
      } else if (verdict.databaseUnavailable) {
        return { ok: false, databaseUnavailable: true, status: 503 };
      } else if (verdict.setupRequired) {
        return { ok: false, setupRequired: true, status: 503 };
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
      db.prepare("UPDATE jobs SET state='running',progress=15,step='Проверка обновлений Git и GitHub Releases' WHERE id=?").run(jobId);
    } else {
      jobId = Number(
        db.prepare("INSERT INTO jobs(action,actor,state,progress,step) VALUES('sync',?,'running',15,'Проверка обновлений Git и GitHub Releases')").run(String(actor)).lastInsertRowid
      );
    }

    const repoDir = discoverRepoDir(ctx, services.repoDir);
    let preGit = null;
    if (repoDir) {
      preGit = await inspectGitRepository(repoDir, { fetch: true }).catch(err => ({ available: false, updateAvailable: false, reason: err.message }));
      if (preGit) save(db, 'git', preGit);
    }

    db.prepare("UPDATE jobs SET progress=35,step='Проверка GitHub Releases' WHERE id=?").run(jobId);
    const nowIso = new Date().toISOString();
    checkedRelease = { ...(await services.latest()), checkedAt: nowIso };
    save(db, 'latest', checkedRelease);
    save(db, 'checkedAt', nowIso);
    saveAutoUpdateSettings(db, { lastCheckAt: nowIso });
    const st = installationStatus(ctx, db);
    const failed = setting(db, 'failedRelease');
    const isQuarantined = isReleaseQuarantined(failed, checkedRelease);
    willInstall = st.available && !isQuarantined;
    if (st.available && isQuarantined) {
      db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(
        jobId,
        `Автоустановка v${checkedRelease.version} пропущена (карантин после сбоя: ${failed.reason || 'failed'})`
      );
    }

    const needsGitSync = Boolean(repoDir && preGit?.available && preGit?.updateAvailable);
    if (needsGitSync) {
      db.prepare("UPDATE jobs SET progress=65,step='Синхронизация Git в cPanel' WHERE id=?").run(jobId);
      try {
        await drainRequests(db);
        gitResult = await syncGitCheckout(repoDir);
      } catch (gitErr) {
        if (!willInstall) throw gitErr;
        gitResult = {
          synced: false,
          skipped: true,
          reason: `Git sync failed before release install (${gitErr.message}); continuing with verified release`,
        };
      }
      if (gitResult.status) save(db, 'git', gitResult.status);
      db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(
        jobId,
        gitResult.synced
          ? `cPanel Git synced to ${gitResult.status?.headSha || 'HEAD'} (${gitResult.status?.branch || 'main'})`
            + (gitResult.rebuild?.needed ? (gitResult.rebuild.ok ? '; web assets rebuilt' : `; web asset rebuild FAILED: ${gitResult.rebuild.error}`) : '')
          : `cPanel Git sync skipped: ${gitResult.reason}`
      );
    } else if (repoDir) {
      gitResult = { synced: false, skipped: true, reason: preGit?.reason || 'Git checkout already up to date', status: preGit };
      db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(jobId, 'cPanel Git checkout already up to date; skipped disruptive sync');
    } else {
      gitResult = { synced: false, skipped: true, reason: 'cPanel Git repository directory not found' };
      db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(jobId, 'cPanel Git repository directory not found; checked GitHub Releases');
    }

    db.prepare("UPDATE jobs SET state='done',progress=100,step=?,finished=CURRENT_TIMESTAMP WHERE id=?").run(
      willInstall
        ? `Обнаружен релиз v${checkedRelease.version}, запуск установки`
        : (st.available && isQuarantined)
          ? `Релиз v${checkedRelease.version} пропущен (карантин после сбоя) · Актуальная версия v${st.current}`
          : gitResult?.synced
            ? `Git синхронизирован (${gitResult.status?.headSha || ''}) · Актуальная версия v${st.current}`
            : `Обновлений нет · Актуальная версия v${st.current}`,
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
    const dbCheck = openOperations(ctx.shared);
    let quarantineSkip = false;
    try {
      const failed = setting(dbCheck, 'failedRelease');
      if (isReleaseQuarantined(failed, checkedRelease)) {
        quarantineSkip = true;
      }
    } finally {
      dbCheck.close();
    }
    if (!quarantineSkip) {
      await runWorker(ctx, services, 'install');
    }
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
    st = installationStatus(ctx, db);
  } finally {
    db.close();
  }

  try { runScheduledWeeklyBackupCheck(ctx); } catch { /* non-fatal weekly backup check */ }
  const due = autoUpdateScheduleDue(autoCfg);
  if (!due.checkDue && !due.installDue) return { ran: false, reason: 'not_due' };

  if (due.checkDue) {
    await runWorker(ctx, services, 'check');
  }

  const dbAfter = openOperations(ctx.shared);
  let blockedByFailure = false;
  try {
    st = installationStatus(ctx, dbAfter);
    autoCfg = getAutoUpdateSettings(dbAfter);
    blockedByFailure = isReleaseQuarantined(st.failedRelease, st.latest);
  } finally {
    dbAfter.close();
  }

  if (due.installDue && blockedByFailure) {
    return { ran: due.checkDue, skippedReason: 'failed_release_quarantined', failedRelease: st.failedRelease };
  }

  if (due.installDue && (st.available || (autoCfg.syncGit && st.git?.updateAvailable))) {
    const beforeCurrent = readValidPointer(ctx)?.current || null;
    if (autoCfg.syncGit) {
      await runCpanelGitSync(ctx, services, { actor: 'auto-schedule' });
    } else if (st.available) {
      await runWorker(ctx, services, 'install');
    }
    const afterCurrent = readValidPointer(ctx)?.current || null;
    const releaseInstalled = Boolean(afterCurrent && afterCurrent !== beforeCurrent);
    if (releaseInstalled) {
      const dbDone = openOperations(ctx.shared);
      try {
        saveAutoUpdateSettings(dbDone, { lastAutoUpdateAt: new Date().toISOString() });
      } finally {
        dbDone.close();
      }
    }
    return { ran: true, action: releaseInstalled ? 'auto_install' : 'auto_sync', available: st.available };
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

  // 1. Check active pointer and HTTP health (never silently fall back to or recreate SQLite)
  const dbHealth = verifyRuntimeMysqlHealth(ctx);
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

  if (!url) {
    if (dbHealth.setupMode) return { ok: true, mysqlOk: false, setupMode: true, skippedRollback: true, reason: 'SETUP_REQUIRED' };
    return { ok: true, mysqlOk: dbHealth.ok };
  }
  const probe = services.quickHealth
    ? await services.quickHealth(ctx, pointer.current, url)
    : await quickHealthProbe(ctx, pointer.current, url);
  if (probe.ok) return { ok: true, mysqlOk: dbHealth.ok, version: probe.version };
  if (probe.databaseUnavailable) {
    // Active release is healthy; MySQL itself is temporarily unavailable (fail-closed 503). Code rollback cannot help.
    return { ok: false, skippedRollback: true, reason: 'DATABASE_UNAVAILABLE' };
  }
  if (probe.setupRequired || dbHealth.setupMode) {
    // Installation is intentionally in Setup Mode awaiting initial configuration; never roll back code.
    return { ok: false, setupMode: true, skippedRollback: true, reason: 'SETUP_REQUIRED' };
  }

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
      const failedRelease = setting(dbRec, 'release:' + pointer.current);
      if (failedRelease?.version && failedRelease?.digest) {
        const reason = 'Active release failed runtime health; previous healthy release restored';
        save(dbRec, 'failedRelease', { version: failedRelease.version, digest: failedRelease.digest,
          failedAt: new Date().toISOString(), reason, phase: 'health', retryable: false, attempts: 1 });
        save(dbRec, 'lastFailure', { version: failedRelease.version, digest: failedRelease.digest,
          at: new Date().toISOString(), reason, phase: 'health', retryable: false });
      }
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
