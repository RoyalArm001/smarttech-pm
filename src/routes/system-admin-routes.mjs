import fs from 'node:fs';
import path from 'node:path';
import { listBackupFiles, readBackupDiskStatus } from '../db/backup.mjs';
import { isSubpath } from '../core/config.mjs';
import { verifyPassword } from '../auth/crypto.mjs';
import { healthDiagnostics } from '../core/health.mjs';
import { RAW_RESPONSE } from '../core/http.mjs';
import { sanitizeErrorMessage } from '../diagnostics/monitoring-and-incidents.mjs';
import { MYSQL_SCHEMA_VERSION } from '../db/mysql-schema.mjs';
import { HttpError, pickAllowed, rejectUnknownFields, str } from '../core/validation.mjs';

const SAFE_BACKUP_ID_RE = /^[A-Za-z0-9._-]{3,120}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeDetailsObject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) {
    return obj.slice(0, 20).map(v => (typeof v === 'string' ? sanitizeErrorMessage(v, 300) : sanitizeDetailsObject(v) ?? v));
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/(pass|secret|token|key|auth|cookie|cipher|private|credential|hash|env)/i.test(k) && !/schema|version|size|count|id|status|verified/i.test(k)) {
      continue;
    }
    if (v === null || v === undefined) continue;
    if (typeof v === 'string') out[k] = sanitizeErrorMessage(v, 400);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'object') out[k] = sanitizeDetailsObject(v);
  }
  return Object.keys(out).length ? out : null;
}

function toIsoStamp(val) {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)) {
    const parsed = new Date(`${s.replace(' ', 'T')}Z`);
    return Number.isNaN(parsed.getTime()) ? s : parsed.toISOString();
  }
  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime()) ? s : parsed.toISOString();
}

function classifyFailureStage(failure, latestJob) {
  const phase = String(failure?.phase || '').toLowerCase();
  if (['downloading', 'verifying', 'dependencies', 'building', 'backup', 'migration', 'health'].includes(phase)) {
    return phase;
  }
  const sub = String(failure?.subprocess || '').toLowerCase();
  const step = String(latestJob?.step || failure?.reason || '').toLowerCase();
  if (sub.includes('npm ci')) return 'dependencies';
  if (sub.includes('build.mjs') || step.includes('build')) return 'building';
  if (sub.includes('backup.mjs') || step.includes('backup') || step.includes('sqlite backup')) return 'backup';
  if (sub.includes('migrate.mjs') || step.includes('migrat')) return 'migration';
  if (step.includes('check constraint') || step.includes('foreign_key_check') || step.includes('integrity_check')) return 'backup';
  if (step.includes('health') || step.includes('activat')) return 'health';
  if (step.includes('verif') || step.includes('sha') || step.includes('incomplete') || step.includes('invalid')) return 'verifying';
  if (step.includes('download') || step.includes('fetch')) return 'downloading';
  return 'unknown';
}

function recommendFailureAction(stage, reason = '') {
  const low = String(reason || '').toLowerCase();
  if (stage === 'dependencies' || low.includes('npm') || low.includes('node')) return 'action_check_deps_node';
  if (stage === 'building') return 'action_check_build_logs';
  if (stage === 'migration' || low.includes('mysql') || low.includes('mariadb') || low.includes('schema')) return 'action_check_db_migration';
  if (stage === 'backup') return 'action_check_backup_storage';
  if (stage === 'verifying' || low.includes('sha-256') || low.includes('mismatch') || low.includes('invalid')) return 'action_wait_clean_release';
  if (stage === 'health' || low.includes('health') || low.includes('500')) return 'action_check_health_logs';
  return 'action_inspect_system_logs';
}

function buildUpdateStages(job, failureDiag) {
  const steps = [
    { key: 'downloading', label: 'Загрузка релиза' },
    { key: 'verifying', label: 'Проверка файлов и SHA-256' },
    { key: 'dependencies', label: 'Установка зависимостей' },
    { key: 'building', label: 'Сборка приложения' },
    { key: 'backup', label: 'Резервная копия БД' },
    { key: 'migration', label: 'Миграция базы данных' },
    { key: 'health', label: 'Проверка работоспособности' },
    { key: 'completed', label: job?.state === 'failed' ? 'Сбой установки' : 'Завершено' },
  ];
  if (!job) {
    return steps.map(s => ({ ...s, state: 'idle' }));
  }
  const st = String(job.state || '').toLowerCase();
  const prog = Number(job.progress || 0);
  const msg = String(job.step || '').toLowerCase();

  let activeIdx = 0;
  if (st === 'done') activeIdx = 7;
  else if (st === 'failed') {
    const fStage = failureDiag?.affectedStage || classifyFailureStage(null, job);
    const idx = steps.findIndex(x => x.key === fStage);
    activeIdx = idx >= 0 ? idx : Math.min(6, Math.max(0, Math.floor(prog / 15)));
  } else {
    if (msg.includes('health') || msg.includes('activating') || prog >= 85) activeIdx = 6;
    else if (msg.includes('migrat') || prog >= 80) activeIdx = 5;
    else if (msg.includes('backup') || prog >= 72) activeIdx = 4;
    else if (msg.includes('build') || prog >= 55) activeIdx = 3;
    else if (msg.includes('depend') || prog >= 50) activeIdx = 2;
    else if (msg.includes('verif') || msg.includes('staging') || prog >= 35) activeIdx = 1;
    else activeIdx = 0;
  }

  return steps.map((s, idx) => {
    if (st === 'done') return { ...s, state: 'done' };
    if (st === 'failed') {
      if (idx < activeIdx) return { ...s, state: 'done' };
      if (idx === activeIdx) return { ...s, state: 'failed' };
      return { ...s, state: idx === 7 ? 'failed' : 'pending' };
    }
    if (idx < activeIdx) return { ...s, state: 'done' };
    if (idx === activeIdx) return { ...s, state: 'active' };
    return { ...s, state: 'pending' };
  });
}

function safeStatFs(dirPath) {
  try {
    if (!dirPath) return null;
    const target = fs.existsSync(dirPath) ? dirPath : path.dirname(dirPath);
    if (!fs.existsSync(target) || typeof fs.statfsSync !== 'function') return null;
    const st = fs.statfsSync(target);
    const bsize = Number(st.bsize || 0);
    const totalBytes = bsize * Number(st.blocks || 0);
    const freeBytes = bsize * Number(st.bavail ?? st.bfree ?? 0);
    return {
      totalBytes: Number.isFinite(totalBytes) ? totalBytes : null,
      freeBytes: Number.isFinite(freeBytes) ? freeBytes : null,
    };
  } catch {
    return null;
  }
}

function dbHasTable(db, tableName) {
  try {
    if (db.engine === 'mysql') {
      return Boolean(db.get('SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', tableName));
    }
    return Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?", tableName));
  } catch {
    return false;
  }
}

export function buildBackupCenterData(db, cfg, buildBackupGroups) {
  const groups = buildBackupGroups();
  const rawFiles = listBackupFiles(cfg);
  const historyRows = dbHasTable(db, 'backup_history')
    ? db.all(
      `SELECT backup_id AS backupId, kind, COALESCE(format, 'sqlite_enc_v1') AS format,
              sha256, size_bytes AS sizeBytes, encrypted, verified,
              schema_version AS schemaVersion, created_by AS createdBy, created_at AS createdAt,
              verified_at AS verifiedAt, notes
       FROM backup_history ORDER BY id DESC LIMIT 100`
    )
    : [];

  const fileMap = new Map(rawFiles.map(f => [f.backupId, f]));
  const historyMap = new Map(historyRows.map(h => [h.backupId, h]));

  const failedAuditSet = new Set();
  try {
    if (dbHasTable(db, 'audit_logs')) {
      for (const row of db.all(
        "SELECT target_id AS targetId FROM audit_logs WHERE action IN ('backup.verify', 'backup.create') AND status IN ('failure', 'error') ORDER BY id DESC LIMIT 50"
      )) {
        if (row?.targetId) failedAuditSet.add(String(row.targetId));
      }
    }
  } catch { /* ignore */ }

  const incompleteDisk = [];
  try {
    if (cfg.backupsDir && fs.existsSync(cfg.backupsDir)) {
      for (const fname of fs.readdirSync(cfg.backupsDir)) {
        if (fname.endsWith('.tmp') || fname.endsWith('.partial')) {
          const st = fs.statSync(path.join(cfg.backupsDir, fname));
          incompleteDisk.push({
            backupId: fname,
            fileName: fname,
            kind: 'partial',
            format: 'sqlite_enc_v1',
            createdAt: st.mtime.toISOString(),
            mtimeMs: st.mtimeMs,
            sizeBytes: st.size,
            sha256: null,
            encrypted: false,
            verified: false,
            verifiedAt: null,
            integrityStatus: 'incomplete',
            canDownload: false,
            canVerify: false,
          });
        }
      }
    }
  } catch { /* ignore */ }

  const combinedIds = [...new Set([...fileMap.keys(), ...historyMap.keys()])];
  const entries = [];
  for (const id of combinedIds) {
    const f = fileMap.get(id) || null;
    const h = historyMap.get(id) || null;
    const sizeBytes = Number(f?.sizeBytes ?? h?.sizeBytes ?? 0);
    const verifiedFlag = f ? f.verified : (h ? Boolean(Number(h.verified)) : null);
    const diskCheck = f?.filePath ? readBackupDiskStatus(f.filePath) : { exists: false, completeHeader: false };
    let integrityStatus = 'unverified';
    if (failedAuditSet.has(id) || (h && Number(h.verified) === 0 && verifiedFlag !== true)) {
      integrityStatus = 'failed';
    } else if (!f || !diskCheck.exists || sizeBytes <= 33 || !diskCheck.completeHeader) {
      integrityStatus = 'incomplete';
    } else if (verifiedFlag === false) {
      integrityStatus = 'failed';
    } else if (verifiedFlag === true || (h && Number(h.verified) === 1 && verifiedFlag !== false)) {
      integrityStatus = 'verified';
    } else {
      integrityStatus = 'unverified';
    }
    entries.push({
      backupId: id,
      fileName: f?.fileName || `${id}.db.gz.enc`,
      kind: f?.kind || h?.kind || 'manual',
      format: f?.format || h?.format || 'sqlite_enc_v1',
      createdAt: toIsoStamp(f?.createdAt || h?.createdAt),
      mtimeMs: f?.mtimeMs || Date.parse(String(h?.createdAt || '')) || 0,
      schemaVersion: f?.schemaVersion ?? h?.schemaVersion ?? null,
      sizeBytes,
      sha256: f?.sha256 || h?.sha256 || null,
      encrypted: Boolean(h?.encrypted ?? true),
      verified: integrityStatus === 'verified',
      verifiedAt: toIsoStamp(h?.verifiedAt),
      integrityStatus,
      canDownload: Boolean(f && diskCheck.exists && sizeBytes > 33),
      canVerify: Boolean(f && diskCheck.exists && sizeBytes > 33),
    });
  }

  for (const inc of incompleteDisk) entries.push(inc);
  entries.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));

  const counts = {
    total: entries.length,
    verified: entries.filter(e => e.integrityStatus === 'verified').length,
    unverified: entries.filter(e => e.integrityStatus === 'unverified').length,
    failed: entries.filter(e => e.integrityStatus === 'failed').length,
    incomplete: entries.filter(e => e.integrityStatus === 'incomplete').length,
  };

  const lastVerified = entries.find(e => e.integrityStatus === 'verified') || null;
  const lastSuccessful = entries.find(e => e.canDownload && e.integrityStatus !== 'failed' && e.integrityStatus !== 'incomplete') || lastVerified || null;
  const usedByBackupsBytes = rawFiles.reduce((sum, f) => sum + Number(f.sizeBytes || 0), 0);
  const diskFs = safeStatFs(cfg.backupsDir || cfg.dataRoot);

  return {
    ...groups,
    entries,
    summary: {
      lastSuccessful,
      lastVerified,
      nextScheduledAt: groups.weeklySchedule?.nextScheduledAt || null,
      weeklyDue: Boolean(groups.weeklySchedule?.due),
      encryptionFormat: 'AES-256-GCM · SQLite (self-contained)',
      counts,
      availableStorage: {
        freeBytes: diskFs?.freeBytes ?? null,
        totalBytes: diskFs?.totalBytes ?? null,
        usedByBackupsBytes,
        isolatedFromAppRoot: Boolean(cfg.backupsDir && !isSubpath(cfg.backupsDir, cfg.appRoot)),
      },
    },
  };
}

function readDeploymentInspector(cfg, db, opsMod, opsStatus, appMeta) {
  const root = cfg.deploymentRoot || '';
  const shared = cfg.sharedDir || cfg.dataRoot || '';
  const releasesDir = root ? path.join(root, 'releases') : '';
  const verifiedDir = shared ? path.join(shared, 'verified') : '';
  const ptrFile = root ? path.join(root, 'active.json') : '';
  const mirrorFile = shared ? path.join(shared, 'active.json') : '';

  const readJsonSafe = file => {
    if (!file || !fs.existsSync(file)) return null;
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  };

  const ptr = readJsonSafe(ptrFile);
  const mirror = readJsonSafe(mirrorFile);
  const currentSchemaNum = Number(MYSQL_SCHEMA_VERSION) || Number(appMeta?.schema?.target || 0);

  const availableReleases = [];
  let opsDb = null;
  try {
    if (opsMod && shared) opsDb = opsMod.openOperations(shared);
    if (releasesDir && fs.existsSync(releasesDir)) {
      const dirs = fs.readdirSync(releasesDir).filter(id => UUID_RE.test(id));
      for (const id of dirs) {
        const dirPath = path.join(releasesDir, id);
        const meta = readJsonSafe(path.join(dirPath, 'version.json'));
        if (!meta?.version) continue;
        const st = fs.statSync(dirPath);
        const stagedOnly = opsDb ? opsMod.setting(opsDb, `stagedOnly:${id}`) === true : false;
        const hasReceipt = Boolean(verifiedDir && fs.existsSync(path.join(verifiedDir, `${id}.json`)));
        const minS = Number(meta.schema?.min || 0);
        const maxS = Number(meta.schema?.max || 0);
        const targetS = Number(meta.schema?.target || 0);
        const compatibleDirect = currentSchemaNum > 0 && minS <= currentSchemaNum && maxS >= currentSchemaNum;
        const compatibleAdditive = Boolean(
          Array.isArray(appMeta?.schema?.compatibleDowngrade)
          && appMeta.schema.target === currentSchemaNum
          && appMeta.schema.compatibleDowngrade.some(s => Number(s) >= minS && Number(s) <= maxS)
        );
        availableReleases.push({
          id,
          version: meta.version,
          installedAt: st.mtime.toISOString(),
          stagedOnly,
          verifiedReceipt: hasReceipt,
          schemaMin: minS,
          schemaTarget: targetS,
          schemaMax: maxS,
          compatibleWithCurrentDb: compatibleDirect || compatibleAdditive,
          isCurrent: ptr?.current === id,
          isPrevious: ptr?.previous === id,
          isHealthyPointer: mirror?.current === id,
        });
      }
      availableReleases.sort((a, b) => Date.parse(b.installedAt) - Date.parse(a.installedAt));
    }
  } catch { /* ignore */ }
  finally {
    try { opsDb?.close(); } catch { /* ignore */ }
  }

  const activeEntry = availableReleases.find(r => r.isCurrent) || null;
  const previousEntry = availableReleases.find(r => r.isPrevious) || null;
  const healthyEntry = mirror
    ? (availableReleases.find(r => r.id === mirror.current) || { id: mirror.current, version: mirror.version || null, healthyAt: mirror.healthyAt || null })
    : null;

  const recoveryHistory = [];
  const jobs = Array.isArray(opsStatus?.history) ? opsStatus.history : [];
  for (const j of jobs) {
    if (j.action === 'rollback' || j.action === 'recover' || /restor|rollback|recover/i.test(String(j.step || ''))) {
      recoveryHistory.push({
        id: `job:${j.id}`,
        ts: toIsoStamp(j.finished || j.created),
        operation: j.action,
        status: j.state === 'done' ? 'success' : (j.state === 'failed' ? 'failure' : j.state),
        reason: sanitizeErrorMessage(j.step || '', 320),
        actor: sanitizeErrorMessage(j.actor || '', 80),
        source: 'deployment_worker',
        historical: true,
      });
    }
  }
  if (dbHasTable(db, 'audit_logs')) {
    for (const row of db.all(
      `SELECT al.id, al.ts, al.action, al.target_id AS targetId, al.status, al.details_json AS detailsJson,
              COALESCE(u.name, '') AS actorName
       FROM audit_logs al LEFT JOIN users u ON u.id = al.actor_user_id
       WHERE al.action IN ('backup.restore', 'backup.restore_denied', 'system.enqueue_rollback', 'system.enqueue_recover', 'system.recovery_rollback', 'system.recovery_recover', 'system.recovery_denied')
       ORDER BY al.id DESC LIMIT 30`
    )) {
      let details = null;
      try { if (row.detailsJson) details = sanitizeDetailsObject(JSON.parse(row.detailsJson)); } catch { details = null; }
      recoveryHistory.push({
        id: `audit:${row.id}`,
        ts: toIsoStamp(row.ts),
        operation: row.action,
        status: row.status,
        reason: sanitizeErrorMessage(details?.reason || row.targetId || row.action, 240),
        actor: row.actorName || '',
        source: 'audit_log',
        details,
        historical: true,
      });
    }
  }
  recoveryHistory.sort((a, b) => (Date.parse(String(b.ts || '')) || 0) - (Date.parse(String(a.ts || '')) || 0));

  return {
    deploymentManaged: Boolean(root),
    activeRelease: activeEntry || {
      id: cfg.releaseInstance || null,
      version: appMeta?.version || cfg.appVersion,
      healthyAt: mirror?.healthyAt || null,
      verified: Boolean(activeEntry?.verifiedReceipt),
    },
    lastHealthyRelease: healthyEntry ? {
      id: healthyEntry.id || null,
      version: healthyEntry.version || mirror?.version || null,
      healthyAt: mirror?.healthyAt || healthyEntry.installedAt || null,
    } : null,
    previousReleaseId: ptr?.previous || null,
    previousVersion: opsStatus?.previous || previousEntry?.version || null,
    canRollback: Boolean(ptr?.previous || opsStatus?.previous),
    autoRecovery: {
      selfHealEnabled: opsStatus?.autoUpdate?.selfHeal !== false,
      lastRecovery: opsStatus?.recovery ? {
        ...opsStatus.recovery,
        reason: opsStatus.recovery.reason ? sanitizeErrorMessage(opsStatus.recovery.reason, 300) : '',
      } : null,
    },
    availableReleases,
    recoveryHistory: recoveryHistory.slice(0, 40),
  };
}

function classifyLogEntry(source, rawOp, rawMsg, rawStatus = '', rawComp = '', rawSev = '') {
  const op = String(rawOp || '').toLowerCase();
  const msg = String(rawMsg || '').toLowerCase();
  const compHint = String(rawComp || '').toLowerCase();
  let component = 'server';
  if (compHint) {
    if (compHint.includes('nextcloud') || compHint.includes('google')) component = 'integration';
    else if (['update', 'build', 'migration', 'backup', 'recovery', 'database', 'server', 'integration'].includes(compHint)) component = compHint;
    else if (compHint === 'sync') component = 'integration';
    else component = 'server';
  }
  if (op.includes('rollback') || op.includes('recover') || msg.includes('rollback') || msg.includes('restored previous') || msg.includes('recovery')) {
    component = 'recovery';
  } else if (op.startsWith('backup.') || op === 'backup' || msg.includes('backup') || msg.includes('sqlite snapshot')) {
    component = 'backup';
  } else if (op.includes('migrat') || op.includes('schema') || msg.includes('migrat') || msg.includes('schema_migrations')) {
    component = 'migration';
  } else if (op.includes('build') || msg.includes('build.mjs') || msg.includes('npm ci') || msg.includes('[stderr]')) {
    component = 'build';
  } else if (op.startsWith('system.enqueue') || op === 'install' || op === 'sync' || op === 'check' || op.startsWith('system.auto_update') || source === 'system_updates') {
    component = 'update';
  } else if (op.includes('mysql') || op.includes('db_config') || msg.includes('mysql') || msg.includes('mariadb') || msg.includes('database')) {
    component = 'database';
  } else if (op.startsWith('integration.') || op.startsWith('smtp.') || msg.includes('nextcloud') || msg.includes('google drive')) {
    component = 'integration';
  }

  let status = String(rawStatus || '').toLowerCase();
  if (!status) {
    if (msg.includes('failed') || msg.includes('error') || msg.includes('mismatch') || msg.includes('denied')) status = 'error';
    else if (msg.includes('warn') || msg.includes('retry') || msg.includes('quarantined')) status = 'warning';
    else status = 'success';
  } else if (status === 'done') {
    status = 'success';
  } else if (!['success', 'warning', 'failure', 'error', 'denied', 'running', 'queued'].includes(status)) {
    status = 'info';
  }

  let severity = String(rawSev || '').toLowerCase() || 'info';
  if (severity === 'low') severity = 'info';
  if (!['critical', 'high', 'medium', 'info'].includes(severity)) severity = 'info';
  if (severity === 'info') {
    if (status === 'error' || status === 'failure') {
      severity = ['backup', 'recovery', 'migration', 'database'].includes(component) ? 'critical' : 'high';
    } else if (status === 'denied' || status === 'warning') {
      severity = 'medium';
    }
  }

  return { component, status, severity };
}

export function registerSystemAdminRoutes(route, deps) {
  const {
    db,
    cfg,
    readAppVersionInfo,
    setupStatusPayload,
    buildBackupGroups,
    loadOpsModule,
    loadGitModule,
    triggerDeploymentWorker,
  } = deps;

  async function readOpsStatusSafe() {
    const opsMod = await loadOpsModule().catch(() => null);
    if (!opsMod) return { opsMod: null, status: null };
    const shared = cfg.sharedDir || cfg.dataRoot;
    const opsDb = opsMod.openOperations(shared);
    try {
      const status = opsMod.statusOf(opsDb);
      if (!status.git && cfg.repoRoot) {
        const gitMod = await loadGitModule().catch(() => null);
        if (gitMod?.inspectGitRepository) {
          status.git = await gitMod.inspectGitRepository(cfg.repoRoot, { fetch: false, cacheMs: 15000 }).catch(() => null);
        }
      }
      return { opsMod, status };
    } finally {
      opsDb.close();
    }
  }

  function countUnresolvedErrors() {
    let incCount = 0;
    try {
      if (dbHasTable(db, 'employee_incidents')) {
        incCount = Number(
          db.get("SELECT COUNT(*) AS n FROM employee_incidents WHERE status IN ('new', 'investigating', 'in_progress')")?.n || 0
        );
      }
    } catch { incCount = 0; }
    let recentCritAudit = 0;
    try {
      if (dbHasTable(db, 'audit_logs')) {
        const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
        recentCritAudit = Number(
          db.get(
            "SELECT COUNT(*) AS n FROM audit_logs WHERE ts >= ? AND status IN ('failure', 'error') AND (action LIKE 'backup.%' OR action LIKE 'system.%' OR action LIKE 'migration.%')",
            dayAgo
          )?.n || 0
        );
      }
    } catch { recentCritAudit = 0; }
    return incCount + recentCritAudit;
  }

  route('GET', '/api/admin/system/overview', { roles: ['super_admin'] }, async () => {
    const appMeta = readAppVersionInfo();
    const diag = healthDiagnostics(db, cfg);
    const setupInfo = setupStatusPayload({ includeDefaults: true });
    const { opsMod, status: opsStatus } = await readOpsStatusSafe();
    const backups = buildBackupCenterData(db, cfg, buildBackupGroups);
    const recovery = readDeploymentInspector(cfg, db, opsMod, opsStatus, appMeta);

    const history = (Array.isArray(opsStatus?.history) ? opsStatus.history : []).map(h => ({
      ...h,
      step: sanitizeErrorMessage(h.step || '', 260),
    }));
    const currentJob = history.find(j => ['queued', 'running'].includes(j.state)) || null;
    const installJobs = history.filter(j => ['install', 'sync'].includes(j.action));
    const lastAttempt = installJobs[0] || history[0] || null;
    let lastSuccessfulUpdate = installJobs.find(j => j.state === 'done') || null;
    if (!lastSuccessfulUpdate && dbHasTable(db, 'system_updates')) {
      try {
        const row = db.get("SELECT update_id AS id, to_version AS version, finished_at AS finished, started_at AS created FROM system_updates WHERE status = 'completed' ORDER BY id DESC LIMIT 1");
        if (row) lastSuccessfulUpdate = { id: row.id, action: 'install', state: 'done', step: `v${row.version}`, finished: toIsoStamp(row.finished || row.created) };
      } catch { /* ignore */ }
    }

    const lastFailure = opsStatus?.lastFailure || null;
    const failedJob = lastAttempt?.state === 'failed' ? lastAttempt : null;
    let failureDiagnostics = null;
    if (lastFailure || failedJob) {
      const rawReason = lastFailure?.reason || failedJob?.step || '';
      const stage = classifyFailureStage(lastFailure, failedJob);
      const cleanErr = sanitizeErrorMessage(rawReason, 400);
      let rollbackResult = 'none';
      if (/previous state restored/i.test(rawReason) || /previous state restored/i.test(String(failedJob?.step || ''))) {
        rollbackResult = 'restored_previous';
      } else if (recovery.activeRelease?.id && !['health', 'migration'].includes(stage)) {
        rollbackResult = 'preserved_active';
      } else {
        rollbackResult = 'manual_check_required';
      }
      const tableMatch = rawReason.match(/table\s+["'`]?([a-z_][a-z0-9_]*)["'`]?/i);
      const constraintMatch = rawReason.match(/(CHECK constraint failed:[^;\n]+|NOT NULL constraint failed:[^;\n]+|UNIQUE constraint failed:[^;\n]+|FOREIGN KEY constraint failed)/i);
      failureDiagnostics = {
        at: toIsoStamp(lastFailure?.at || failedJob?.finished || failedJob?.created),
        version: lastFailure?.version || opsStatus?.failedRelease?.version || null,
        attempts: Number(opsStatus?.failedRelease?.attempts || 1),
        affectedStage: stage,
        failingTable: lastFailure?.table || (tableMatch ? tableMatch[1] : null),
        failingConstraint: lastFailure?.constraint
          ? sanitizeErrorMessage(lastFailure.constraint, 200)
          : (constraintMatch ? sanitizeErrorMessage(constraintMatch[1].trim(), 200) : null),
        sanitizedError: cleanErr,
        stderrTail: lastFailure?.stderrTail ? sanitizeErrorMessage(lastFailure.stderrTail, 1000) : '',
        rollbackResult,
        recommendedAction: recommendFailureAction(stage, rawReason),
      };
    }

    const activeJobForStages = currentJob || failedJob || (lastAttempt?.state === 'done' ? lastAttempt : null);
    const stageSteps = buildUpdateStages(activeJobForStages, failureDiagnostics);

    const relPkgPath = path.join(cfg.appRoot, 'package.json');
    let nodeRequired = '>=22.0.0';
    try { nodeRequired = JSON.parse(fs.readFileSync(relPkgPath, 'utf8'))?.engines?.node || nodeRequired; } catch { /* ignore */ }

    const latestDigest = opsStatus?.latest?.digest || null;
    const sha256Verified = Boolean(latestDigest && /^sha256:[a-f0-9]{64}$/i.test(String(latestDigest)));

    const unresolvedErrorsCount = countUnresolvedErrors();

    return {
      app: {
        version: appMeta.version || cfg.appVersion,
        schemaTarget: Number(appMeta.schema?.target || MYSQL_SCHEMA_VERSION),
        webBuildId: cfg.webBuildId,
        nodeVersion: process.version,
        uptimeSeconds: Math.max(0, Math.floor(process.uptime())),
        pid: process.pid,
        deploymentManaged: Boolean(cfg.deploymentRoot),
      },
      health: {
        ok: Boolean(diag.ok),
        status: diag.status,
        dbConnected: Boolean(setupInfo.database?.connected),
        dbEngine: 'mysql',
        dbVersion: setupInfo.database?.serverVersion || '',
        schemaVersion: setupInfo.database?.schemaVersion || MYSQL_SCHEMA_VERSION,
        targetSchemaVersion: MYSQL_SCHEMA_VERSION,
        lastMigratedAt: toIsoStamp(setupInfo.database?.lastMigratedAt),
        setupLocked: Boolean(setupInfo.setupLocked),
        storageIsolated: !isSubpath(cfg.sharedDir || cfg.dataRoot, cfg.appRoot),
      },
      updates: {
        current: opsStatus?.current || appMeta.version,
        serverTimeUtc: opsStatus?.serverTimeUtc || new Date().toISOString(),
        latest: opsStatus?.latest || null,
        available: Boolean(opsStatus?.available),
        checkedAt: opsStatus?.checkedAt || null,
        remoteCheckError: (() => {
          try {
            const opsDb = opsMod?.openOperations?.(cfg.sharedDir || cfg.dataRoot);
            if (!opsDb) return null;
            try { return opsMod.setting(opsDb, 'remoteCheckError') || null; } finally { opsDb.close(); }
          } catch { return null; }
        })(),
        git: opsStatus?.git ? {
          ...opsStatus.git,
          remoteUrl: opsStatus.git.remoteUrl ? sanitizeErrorMessage(opsStatus.git.remoteUrl, 260) : '',
          fetchError: opsStatus.git.fetchError ? sanitizeErrorMessage(opsStatus.git.fetchError, 260) : '',
        } : null,
        autoUpdate: opsStatus?.autoUpdate || { enabled: false, autoInstall: false, intervalMinutes: 60 },
        currentJob,
        lastSuccessfulUpdate,
        lastAttempt,
        failedRelease: opsStatus?.failedRelease ? {
          ...opsStatus.failedRelease,
          reason: sanitizeErrorMessage(opsStatus.failedRelease.reason || '', 300),
        } : null,
        failureDiagnostics,
        stageSteps,
        compatibility: {
          nodeActual: process.version,
          nodeRequired,
          nodeCompatible: Number(process.versions.node.split('.')[0]) >= 22,
          schemaCurrent: setupInfo.database?.schemaVersion || MYSQL_SCHEMA_VERSION,
          schemaTarget: MYSQL_SCHEMA_VERSION,
          sha256: latestDigest,
          sha256FormatValid: sha256Verified,
          releaseVerified: Boolean(recovery.activeRelease?.verified),
        },
        history,
        logs: Array.isArray(opsStatus?.logs)
          ? opsStatus.logs.map(l => ({ ...l, message: sanitizeErrorMessage(l.message || '', 320) }))
          : [],
      },
      backups: {
        summary: backups.summary,
        entries: backups.entries.slice(0, 60),
        retentionPolicy: backups.retentionPolicy,
      },
      recovery,
      unresolvedErrorsCount,
    };
  });

  route('GET', '/api/admin/backups/:backupId/download', { roles: ['super_admin', 'admin'] }, ({ user, params, res, ip, userAgent }) => {
    const backupId = str(params.backupId || '', 'backupId', { required: true, max: 120 });
    if (!SAFE_BACKUP_ID_RE.test(backupId)) {
      throw new HttpError(400, 'Некорректный идентификатор резервной копии');
    }
    const match = listBackupFiles(cfg).find(f => f.backupId === backupId);
    if (!match || !fs.existsSync(match.filePath)) {
      throw new HttpError(404, 'Резервная копия не найдена');
    }
    const buf = fs.readFileSync(match.filePath);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'backup.download',
      targetType: 'backup',
      targetId: backupId,
      status: 'success',
      ipAddress: ip,
      userAgent,
      details: { sizeBytes: buf.length, kind: match.kind },
    });
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': buf.length,
      'Content-Disposition': `attachment; filename="${backupId}.db.gz.enc"`,
      ...(match.sha256 ? { 'X-Backup-Sha256': match.sha256 } : {}),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
    return RAW_RESPONSE;
  });

  for (const action of ['rollback', 'recover']) {
    route('POST', `/api/admin/recovery/${action}`, { roles: ['super_admin'] }, async ({ user, body, ip, userAgent }) => {
      rejectUnknownFields(body || {}, ['confirm', 'currentPassword']);
      const clean = pickAllowed(body || {}, ['confirm', 'currentPassword']);
      if (clean.confirm !== true) {
        throw new HttpError(400, 'Подтвердите выполнение операции восстановления');
      }
      const callerRow = db.get('SELECT password_hash FROM users WHERE id = ?', user.id);
      const pwOk = await verifyPassword(String(clean.currentPassword || ''), callerRow?.password_hash || '');
      if (!pwOk?.valid) {
        db.appendAuditLog({
          actorUserId: user.id,
          actorRole: user.access,
          action: 'system.recovery_denied',
          targetType: 'deployment_job',
          targetId: action,
          status: 'denied',
          ipAddress: ip,
          userAgent,
          details: { action, reason: 'invalid_password' },
        });
        throw new HttpError(403, 'Для операции восстановления введите действующий пароль Super Admin');
      }
      if (!cfg.deploymentRoot) {
        throw new HttpError(503, 'Deployment worker is not configured');
      }
      const opsMod = await loadOpsModule();
      if (!opsMod) throw new HttpError(503, 'Deployment operations module is not installed in this branch');
      const opsDb = opsMod.openOperations(cfg.sharedDir || cfg.dataRoot);
      try {
        if (action === 'recover') {
          const busy = opsDb.prepare("SELECT id FROM jobs WHERE state IN ('queued','running')").get();
          if (busy) throw new HttpError(409, 'Another deployment action is pending');
          const triggered = triggerDeploymentWorker('recover');
          db.appendAuditLog({
            actorUserId: user.id,
            actorRole: user.access,
            action: 'system.recovery_recover',
            targetType: 'deployment_job',
            targetId: triggered ? 'recover-worker' : 'recover-inline',
            status: 'success',
            ipAddress: ip,
            userAgent,
          });
          return { ok: true, id: 0, action, triggered };
        }
        const jobId = opsMod.enqueue(opsDb, 'rollback', String(user.id));
        const triggered = triggerDeploymentWorker('cron');
        db.appendAuditLog({
          actorUserId: user.id,
          actorRole: user.access,
          action: 'system.recovery_rollback',
          targetType: 'deployment_job',
          targetId: jobId,
          status: 'success',
          ipAddress: ip,
          userAgent,
          details: { triggered },
        });
        return { ok: true, id: jobId, action, triggered };
      } catch (e) {
        if (e.code === 'BUSY') throw new HttpError(409, e.message);
        throw e;
      } finally {
        opsDb.close();
      }
    });
  }

  route('GET', '/api/admin/system/logs', { roles: ['super_admin', 'admin'] }, async ({ url }) => {
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const componentFilter = String(url.searchParams.get('component') || '').trim().toLowerCase();
    const severityFilter = String(url.searchParams.get('severity') || '').trim().toLowerCase();
    const statusFilter = String(url.searchParams.get('status') || '').trim().toLowerCase();
    const operationFilter = String(url.searchParams.get('operation') || '').trim().toLowerCase();
    const dateFrom = String(url.searchParams.get('dateFrom') || '').trim();
    const dateTo = String(url.searchParams.get('dateTo') || '').trim();
    const groupRepeated = url.searchParams.get('group') === '1';
    const page = Math.max(1, Math.trunc(Number(url.searchParams.get('page')) || 1));
    const pageSize = Math.min(100, Math.max(5, Math.trunc(Number(url.searchParams.get('pageSize')) || 25)));

    const entries = [];
    const userNames = new Map();
    try {
      for (const u of db.all('SELECT id, name FROM users')) userNames.set(Number(u.id), u.name);
    } catch { /* ignore */ }

    // 1. Deployment / Update / Build / Recovery worker events & jobs
    const { status: opsStatus } = await readOpsStatusSafe();
    if (opsStatus) {
      const jobMap = new Map((opsStatus.history || []).map(j => [Number(j.id), j]));
      for (const j of (opsStatus.history || [])) {
        const cls = classifyLogEntry('deployment_job', j.action, j.step, j.state);
        entries.push({
          id: `job:${j.id}`,
          ts: toIsoStamp(j.finished || j.created),
          component: cls.component,
          operation: j.action,
          severity: cls.severity,
          status: cls.status,
          message: sanitizeErrorMessage(j.step || j.action, 360),
          actorName: j.actor ? (userNames.get(Number(j.actor)) || String(j.actor)) : 'system',
          occurrences: 1,
          details: sanitizeDetailsObject({ jobId: j.id, action: j.action, progress: j.progress, state: j.state, created: j.created, finished: j.finished }),
        });
      }
      for (const ev of (opsStatus.logs || [])) {
        const parentJob = jobMap.get(Number(ev.job));
        const cls = classifyLogEntry('deployment_event', parentJob?.action || 'update_event', ev.message, '');
        entries.push({
          id: `ev:${ev.job}:${entries.length}`,
          ts: toIsoStamp(ev.at),
          component: cls.component,
          operation: parentJob?.action || 'event',
          severity: cls.severity,
          status: cls.status,
          message: sanitizeErrorMessage(ev.message || '', 400),
          actorName: parentJob?.actor ? (userNames.get(Number(parentJob.actor)) || String(parentJob.actor)) : 'worker',
          occurrences: 1,
          details: sanitizeDetailsObject({ jobId: ev.job, action: parentJob?.action || null, jobState: parentJob?.state || null }),
        });
      }
    }

    // 2. Database system_updates + backup_history
    if (dbHasTable(db, 'system_updates')) {
      try {
        for (const r of db.all(
          `SELECT id, update_id AS updateId, from_version AS fromVersion, to_version AS toVersion,
                  status, error_message AS errorMessage, started_at AS startedAt, finished_at AS finishedAt
           FROM system_updates ORDER BY id DESC LIMIT 40`
        )) {
          const msg = r.errorMessage
            ? `v${r.fromVersion || '?'} -> v${r.toVersion || '?'}: ${sanitizeErrorMessage(r.errorMessage, 280)}`
            : `v${r.fromVersion || '?'} -> v${r.toVersion || '?'} (${r.status})`;
          const cls = classifyLogEntry('system_updates', 'system_update', msg, r.status);
          entries.push({
            id: `upd:${r.id}`,
            ts: toIsoStamp(r.finishedAt || r.startedAt),
            component: 'update',
            operation: 'system_update',
            severity: cls.severity,
            status: cls.status,
            message: msg,
            actorName: 'updater',
            occurrences: 1,
            details: sanitizeDetailsObject({ updateId: r.updateId, fromVersion: r.fromVersion, toVersion: r.toVersion }),
          });
        }
      } catch { /* ignore */ }
    }

    if (dbHasTable(db, 'backup_history')) {
      try {
        for (const b of db.all(
          `SELECT id, backup_id AS backupId, kind, size_bytes AS sizeBytes, verified,
                  schema_version AS schemaVersion, created_by AS createdBy, created_at AS createdAt, notes
           FROM backup_history ORDER BY id DESC LIMIT 60`
        )) {
          const st = Number(b.verified) === 1 ? 'success' : 'warning';
          const cls = classifyLogEntry('backup_history', `backup.${b.kind}`, b.notes || b.backupId, st, 'backup');
          entries.push({
            id: `bk:${b.id}`,
            ts: toIsoStamp(b.createdAt),
            component: 'backup',
            operation: `backup.${b.kind || 'manual'}`,
            severity: st === 'warning' ? 'medium' : 'info',
            status: st,
            message: `${b.backupId} (${b.kind || 'manual'}, schema v${b.schemaVersion ?? '?'}, ${b.sizeBytes || 0} B)`,
            actorName: b.createdBy ? (userNames.get(Number(b.createdBy)) || `ID ${b.createdBy}`) : 'scheduler',
            occurrences: 1,
            details: sanitizeDetailsObject({ backupId: b.backupId, kind: b.kind, sizeBytes: b.sizeBytes, verified: Boolean(Number(b.verified)), notes: b.notes }),
          });
        }
      } catch { /* ignore */ }
    }

    // 3. Sanitized Employee & Application / DB / Integration Technical Incidents
    if (dbHasTable(db, 'employee_incidents')) {
      try {
        for (const inc of db.all(
          `SELECT id, incident_code AS incidentCode, employee_id AS employeeId, component, category, severity,
                  sanitized_message AS sanitizedMessage, error_code AS errorCode, correlation_id AS correlationId,
                  occurrences, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, status
           FROM employee_incidents ORDER BY last_seen_at DESC, id DESC LIMIT 120`
        )) {
          const st = ['resolved', 'archived'].includes(inc.status) ? 'success' : 'error';
          const cls = classifyLogEntry('employee_incidents', inc.category, inc.sanitizedMessage, st, inc.component, inc.severity);
          entries.push({
            id: `inc:${inc.id}`,
            ts: toIsoStamp(inc.lastSeenAt || inc.firstSeenAt),
            component: cls.component,
            operation: inc.category || inc.component,
            severity: cls.severity,
            status: st,
            message: `[${inc.incidentCode}] ${sanitizeErrorMessage(inc.sanitizedMessage, 320)}`,
            actorName: inc.employeeId ? (userNames.get(Number(inc.employeeId)) || `ID ${inc.employeeId}`) : 'system',
            occurrences: Number(inc.occurrences || 1),
            firstSeenAt: toIsoStamp(inc.firstSeenAt),
            lastSeenAt: toIsoStamp(inc.lastSeenAt),
            details: sanitizeDetailsObject({
              incidentCode: inc.incidentCode,
              rawComponent: inc.component,
              category: inc.category,
              errorCode: inc.errorCode,
              correlationId: inc.correlationId,
              incidentStatus: inc.status,
              occurrences: inc.occurrences,
            }),
          });
        }
      } catch { /* ignore */ }
    }

    // 4. Audit logs (server, database, backup, migration, recovery, security failures)
    if (dbHasTable(db, 'audit_logs')) {
      try {
        for (const al of db.all(
          `SELECT id, ts, actor_user_id AS actorUserId, actor_role AS actorRole, action,
                  target_type AS targetType, target_id AS targetId, status, ip_address AS ipAddress, details_json AS detailsJson
           FROM audit_logs ORDER BY id DESC LIMIT 250`
        )) {
          let details = null;
          try { if (al.detailsJson) details = sanitizeDetailsObject(JSON.parse(al.detailsJson)); } catch { details = null; }
          const cls = classifyLogEntry('audit_logs', al.action, `${al.action} ${details?.reason || details?.error || ''}`, al.status);
          entries.push({
            id: `aud:${al.id}`,
            ts: toIsoStamp(al.ts),
            component: cls.component,
            operation: al.action,
            severity: cls.severity,
            status: cls.status,
            message: details?.error || details?.reason
              ? `${al.action}: ${sanitizeErrorMessage(details.error || details.reason, 260)}`
              : `${al.action}${al.targetId ? ` (#${al.targetId})` : ''}`,
            actorName: al.actorUserId ? (userNames.get(Number(al.actorUserId)) || `ID ${al.actorUserId}`) : 'system',
            occurrences: 1,
            details: sanitizeDetailsObject({ ...details, targetType: al.targetType, targetId: al.targetId, ipAddress: al.ipAddress, actorRole: al.actorRole }),
          });
        }
      } catch { /* ignore */ }
    }

    const fromMs = /^\d{4}-\d{2}-\d{2}$/.test(dateFrom) ? Date.parse(`${dateFrom}T00:00:00Z`) : null;
    const toMs = /^\d{4}-\d{2}-\d{2}$/.test(dateTo) ? Date.parse(`${dateTo}T23:59:59.999Z`) : null;

    const filtered = entries.filter(e => {
      if (componentFilter && e.component !== componentFilter) return false;
      if (severityFilter && e.severity !== severityFilter) return false;
      if (statusFilter && e.status !== statusFilter) return false;
      if (operationFilter && !String(e.operation || '').toLowerCase().includes(operationFilter)) return false;
      const tMs = e.ts ? Date.parse(e.ts) : 0;
      if (fromMs !== null && (!tMs || tMs < fromMs)) return false;
      if (toMs !== null && (!tMs || tMs > toMs)) return false;
      if (q) {
        const hay = `${e.operation} ${e.message} ${e.actorName} ${e.component} ${JSON.stringify(e.details || {})}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).sort((a, b) => (Date.parse(String(b.ts || '')) || 0) - (Date.parse(String(a.ts || '')) || 0));

    let finalList = filtered;
    if (groupRepeated) {
      const map = new Map();
      for (const e of filtered) {
        const key = `${e.component}|${e.operation}|${e.status}|${String(e.message || '').replace(/#\d+/g, '#*')}`;
        const existing = map.get(key);
        if (!existing) {
          map.set(key, {
            ...e,
            occurrences: Number(e.occurrences || 1),
            firstSeenAt: e.firstSeenAt || e.ts,
            lastSeenAt: e.lastSeenAt || e.ts,
          });
        } else {
          existing.occurrences += Number(e.occurrences || 1);
          if (e.ts && (!existing.firstSeenAt || e.ts < existing.firstSeenAt)) existing.firstSeenAt = e.ts;
          if (e.ts && (!existing.lastSeenAt || e.ts > existing.lastSeenAt)) {
            existing.lastSeenAt = e.ts;
            existing.ts = e.ts;
          }
        }
      }
      finalList = [...map.values()].sort((a, b) => (Date.parse(String(b.ts || '')) || 0) - (Date.parse(String(a.ts || '')) || 0));
    }

    const total = finalList.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const items = finalList.slice((safePage - 1) * pageSize, safePage * pageSize);

    const componentCounts = {};
    const severityCounts = {};
    for (const e of entries) {
      componentCounts[e.component] = (componentCounts[e.component] || 0) + 1;
      severityCounts[e.severity] = (severityCounts[e.severity] || 0) + 1;
    }

    return {
      items,
      total,
      page: safePage,
      pageSize,
      totalPages,
      grouped: groupRepeated,
      facets: { components: componentCounts, severities: severityCounts },
    };
  });
}
