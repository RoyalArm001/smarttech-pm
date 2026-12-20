import { loadConfig } from '../src/core/config.mjs';
import {
  attachBackupToBaseline,
  capturePreUpdateBaseline,
  getDiagnosticSettings,
  markBaselineRolledBack,
  verifyPostUpdateBaseline,
} from '../src/diagnostics/diagnostics.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';

function argVal(name, fallback = '') {
  const prefix = `--${name}=`;
  const hit = process.argv.find(a => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const phase = argVal('phase', 'pre_update');
const fromVersion = argVal('from-version', '');
const toVersion = argVal('to-version', '');
const baselineUuid = argVal('baseline', '');
const backupId = argVal('backup-id', '');
const verifiedFlag = argVal('verified', '0') === '1';
const expectedSchema = argVal('expected-schema', '');
const rollbackAvailable = argVal('rollback-available', '0') === '1';
const reason = argVal('reason', '');
const jobIdRaw = argVal('job-id', '');
const jobId = /^\d+$/.test(jobIdRaw) ? Number(jobIdRaw) : null;

const cfg = loadConfig(process.env, { lenientSmtp: true });
const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig, { queryTimeoutMs: 120000 }));

try {
  const settings = getDiagnosticSettings(db);
  if (phase === 'pre_update') {
    if (!settings.preUpdateEnabled) {
      console.log(JSON.stringify({ ok: true, skipped: true, phase: 'pre_update', reason: 'pre_update_diagnostics_disabled' }));
    } else {
      const res = capturePreUpdateBaseline(db, cfg, { fromVersion, toVersion, jobId });
      if (res.blocked) {
        console.error(JSON.stringify({
          ok: false,
          phase: 'pre_diagnostics',
          baselineUuid: res.baselineUuid,
          blockingErrors: res.blockingErrors,
          error: res.blockingErrors.map(e => `${e.code}: ${e.message}`).join('; '),
        }));
        process.exitCode = 1;
      } else {
        console.log(JSON.stringify({
          ok: true,
          phase: 'pre_update',
          baselineUuid: res.baselineUuid,
          overallStatus: res.overallStatus,
          warningsCount: res.warnings.length,
          employeeCount: res.preSnapshot.employeeCounts.total,
        }));
      }
    }
  } else if (phase === 'attach_backup') {
    attachBackupToBaseline(db, cfg, baselineUuid, { backupId, verified: verifiedFlag });
    console.log(JSON.stringify({ ok: true, phase: 'attach_backup', baselineUuid, backupId, verified: verifiedFlag }));
  } else if (phase === 'post_update') {
    if (!settings.postUpdateEnabled) {
      console.log(JSON.stringify({ ok: true, skipped: true, phase: 'post_update', reason: 'post_update_diagnostics_disabled' }));
    } else {
      const res = verifyPostUpdateBaseline(db, cfg, {
        baselineUuid,
        toVersion,
        expectedSchema: expectedSchema ? Number(expectedSchema) : null,
        rollbackAvailable,
      });
      if (!res.ok) {
        console.error(JSON.stringify({
          ok: false,
          phase: 'post_diagnostics',
          baselineUuid: res.baselineUuid,
          postRunUuid: res.postRunUuid,
          shouldRollback: res.shouldRollback,
          regressions: res.comparison.criticalRegressions,
          error: res.comparison.criticalRegressions.map(r => `${r.code}: ${r.message}`).join('; '),
        }));
        process.exitCode = 1;
      } else {
        console.log(JSON.stringify({
          ok: true,
          phase: 'post_update',
          baselineUuid: res.baselineUuid,
          postRunUuid: res.postRunUuid,
          status: res.status,
          overallStatus: res.overallStatus,
          warningsCount: res.comparison.warnings.length,
        }));
      }
    }
  } else if (phase === 'mark_rollback') {
    markBaselineRolledBack(db, baselineUuid, reason);
    console.log(JSON.stringify({ ok: true, phase: 'mark_rollback', baselineUuid }));
  } else {
    throw new Error(`Unsupported diagnostics phase: ${phase}`);
  }
} catch (err) {
  console.error(JSON.stringify({ ok: false, phase: phase === 'post_update' ? 'post_diagnostics' : 'pre_diagnostics', error: err.message }));
  process.exitCode = 1;
} finally {
  db.close();
}
