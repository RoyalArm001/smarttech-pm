import { evaluateHealthResponse, healthProbeRequest, isHealthyRelease } from './health-protocol.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { parseEnv } from 'node:util';
import {
  compare,
  enqueue,
  getAutoUpdateSettings,
  getUpdateAnnouncement,
  openOperations,
  save,
  saveAutoUpdateSettings,
  saveUpdateAnnouncement,
  setting,
  version as workerVersion,
} from './operations.mjs';
import { getMigrationFiles } from '../src/db/migrate.mjs';
import { releaseId, verifyInstalled } from './recovery.mjs';
import { discoverRepoDir, inspectGitRepository, syncGitCheckout } from './git.mjs';
import { inspect, verifyInstalledDependencies } from './release.mjs';
import { assertPasswordRuntimeCompatibility } from '../src/auth/crypto.mjs';
import { applyRetentionPolicy, createEncryptedBackup, verifyEncryptedBackup } from '../src/db/backup.mjs';
import { inspectEnvReadiness, loadConfig } from '../src/core/config.mjs';
import { MysqlDatabase, wrapMysqlHelpers } from '../src/db/mysql-db.mjs';
import { clearUpdatePauseCache, countActiveRequests, drainRequests } from './maintenance.mjs';

const read = file => JSON.parse(fs.readFileSync(file));
const stamp = () => new Date().toISOString();

export function installation(root) {
  if (!path.isAbsolute(root)) throw new Error('Application root must be absolute');
  const shared = path.join(root, 'shared');
  const releases = path.join(root, 'releases');
  for (const dir of [
    shared,
    releases,
    path.join(root, 'tmp'),
    ...['data', 'backups', 'uploads', 'documents', 'logs'].map(x => path.join(shared, x)),
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return { root, shared, releases, dbPath: path.join(shared, 'data', 'smarttech.db'), pointer: path.join(root, 'active.json') };
}

export function readValidPointer(ctx, file = ctx.pointer) {
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = read(file);
    if (!parsed || !releaseId.test(parsed.current)) return null;
    if (!fs.existsSync(path.join(ctx.releases, parsed.current, 'version.json'))) return null;
    return parsed;
  } catch {
    return null;
  }
}

const active = ctx => readValidPointer(ctx, ctx.pointer);

function archiveDamagedPointer(ctx) {
  if (!fs.existsSync(ctx.pointer) || readValidPointer(ctx, ctx.pointer)) return;
  try {
    const stampSafe = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(ctx.shared, 'backups', 'bootstrap', stampSafe);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(ctx.pointer, path.join(dir, 'active.json.corrupt'));
  } catch { /* best-effort forensic copy */ }
}

function metadata(ctx, id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid release directory');
  return read(path.join(ctx.releases, id, 'version.json'));
}

function withConfiguredMysql(ctx, fn, { initializeSchema = false } = {}) {
  const runtimeEnv = loadSharedEnv(ctx);
  const readiness = inspectEnvReadiness(runtimeEnv, ctx.shared);
  if (readiness.needsSetup) return null;
  const cfg = loadConfig(runtimeEnv, { allowSetupMode: true });
  const db = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig, { queryTimeoutMs: 120000 }));
  try {
    return fn(db, cfg, runtimeEnv);
  } finally {
    db.close();
  }
}

function databaseRevision(ctx) {
  const ver = withConfiguredMysql(ctx, db => {
    try {
      const row = db.get('SELECT MAX(CAST(version AS UNSIGNED)) AS v FROM schema_migrations');
      if (row && row.v !== null && row.v !== undefined) return Number(row.v) || 0;
    } catch { /* empty/new DB */ }
    return Number(db.get('PRAGMA user_version')?.user_version || 0);
  });
  return ver ?? 0;
}

function supports(meta, schema) {
  return schema >= meta.schema.min && schema <= meta.schema.max;
}

/**
 * Can targetMeta's code run on the database at `schema`? Besides its own declared range, a NEWER release
 * (currentMeta) may declare that its schema is a purely additive extension of older schemas
 * (schema.compatibleDowngrade): code written for those schemas ignores the added columns/tables, so a
 * rollback keeps every row written after the update instead of requiring a destructive restore.
 */
function supportsData(targetMeta, schema, currentMeta) {
  if (supports(targetMeta, schema)) return true;
  const additive = currentMeta?.schema?.target === schema ? currentMeta.schema.compatibleDowngrade : null;
  return Array.isArray(additive) && additive.some(s => Number.isInteger(s) && supports(targetMeta, s));
}

/** Before handing the database to an older release: features it does not know about must not leak access. */
function prepareDataForOlderRelease(ctx) {
  withConfiguredMysql(ctx, db => {
    db.run("UPDATE sessions SET revoked_at = ?, revoked_reason = 'rollback_restricted' WHERE mfa_restricted = 1 AND revoked_at IS NULL", Date.now());
  });
}

function canUpgradeSchema(previousMeta, nextMeta, currentSchema) {
  if (!previousMeta) return true;
  if (supports(previousMeta, nextMeta.schema.target)) return true;
  return Array.isArray(nextMeta.schema.upgradeFrom) && nextMeta.schema.upgradeFrom.includes(currentSchema);
}

export function loadSharedEnv(ctx) {
  const envFile = path.join(ctx.shared, '.env');
  const envExists = fs.existsSync(envFile);
  const parsed = envExists ? parseEnv(fs.readFileSync(envFile, 'utf8')) : {};
  const baseEnv = { ...process.env };
  if (envExists) {
    const envKeyPattern = /^(APP_|API_|DB_|SMARTTECH_|BACKUP|UPLOAD|LOGS_|ADMIN_|AUTH_|ACCESS_|SESSION_|JWT_|REFRESH_|DATA_|COOKIE_|TRUST|CORS_|ALLOWED_|HTTPS_|REQUIRE_|SMTP_|UPDATE_|HOSTING_|ANDROID_|IOS_|SUPER_|SETUP_|NEXTCLOUD_|GOOGLE_|VAPID_|EXPO_)/;
    for (const key of Object.keys(baseEnv)) {
      if (envKeyPattern.test(key) && !key.startsWith('SMARTTECH_TEST_') && !/^SMARTTECH_(ROOT|REPO|DOCROOT)$/.test(key) && !(key in parsed)) {
        delete baseEnv[key];
      }
    }
  }
  return {
    ...baseEnv,
    ...parsed,
    NODE_ENV: 'production',
    SHARED_DIR: ctx.shared,
    APP_URL: parsed.APP_URL || 'https://bebest.am',
    BACKUPS_DIR: parsed.BACKUPS_DIR || parsed.BACKUP_DIR || path.join(ctx.shared, 'backups'),
    UPLOADS_DIR: parsed.UPLOADS_DIR || parsed.UPLOAD_DIR || path.join(ctx.shared, 'uploads'),
    LOGS_DIR: parsed.LOGS_DIR || path.join(ctx.shared, 'logs'),
  };
}

const isSmartTechBootstrap = buf => {
  const txt = buf.toString('utf8');
  return txt.includes('Stable CommonJS startup file for cPanel Application Manager')
    || (txt.includes('PhusionPassenger') && txt.includes('active.json'));
};

/**
 * Safely install/update root startup files (app.js, package.json, package-lock.json).
 * Any unrecognized or pre-existing cPanel placeholder file is backed up under shared/backups/bootstrap/
 * before atomic replacement so Passenger boots cleanly without losing the prior file.
 */
export function syncRuntimeBootstrap(sourceDir, ctx, { overwriteAll = true } = {}) {
  if (!sourceDir) return [];
  const backedUp = [];
  let stampSafe = null;
  for (const file of ['app.js', 'package.json', 'package-lock.json']) {
    const src = path.join(sourceDir, file);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(ctx.root, file);
    const srcBuf = fs.readFileSync(src);
    const dstExists = fs.existsSync(dst);
    if (dstExists) {
      const dstBuf = fs.readFileSync(dst);
      if (dstBuf.equals(srcBuf)) continue;
      const shouldReplace = overwriteAll
        || !fs.existsSync(ctx.pointer)
        || (file === 'app.js' && !isSmartTechBootstrap(dstBuf));
      if (!shouldReplace) continue;

      const needsBackup = (file === 'app.js' && !isSmartTechBootstrap(dstBuf)) || !fs.existsSync(ctx.pointer);
      if (needsBackup) {
        stampSafe = stampSafe || new Date().toISOString().replace(/[:.]/g, '-');
        const backupDir = path.join(ctx.shared, 'backups', 'bootstrap', stampSafe);
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        const backupPath = path.join(backupDir, file);
        fs.writeFileSync(backupPath, dstBuf, { mode: 0o600 });
        backedUp.push(backupPath);
      }
    }
    const tmp = `${dst}.${randomUUID()}`;
    fs.writeFileSync(tmp, srcBuf, { mode: 0o644 });
    fs.renameSync(tmp, dst);
  }
  return backedUp;
}

function syncRootRuntimeFiles(ctx, releaseId) {
  if (!releaseId) return;
  syncRuntimeBootstrap(path.join(ctx.releases, releaseId), ctx, { overwriteAll: true });
}

function writeAtomic(file, text) {
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// The application root pointer is never deleted. A failed activation either restores the previous
// pointer or keeps the staged one for diagnosis (older releases removed it here, which caused HTTP 500).
function switchTo(ctx, pointer) {
  if (!pointer?.current) throw new Error('No previous working release; retained staged pointer for recovery');
  archiveDamagedPointer(ctx);
  syncRootRuntimeFiles(ctx, pointer.current);
  writeAtomic(ctx.pointer, JSON.stringify({ current: pointer.current, previous: pointer.previous || null }));
  fs.writeFileSync(path.join(ctx.root, 'tmp', 'restart.txt'), stamp());
}

export const pointerMirror = ctx => path.join(ctx.shared, 'active.json');

/**
 * Last pointer that passed the HTTPS health check. It lives in shared/ (with .env and the database),
 * so removing or replacing application-root files cannot erase which verified release last worked.
 */
function rememberHealthy(ctx, pointer) {
  if (!pointer?.current) return;
  writeAtomic(pointerMirror(ctx), JSON.stringify({
    current: pointer.current,
    previous: pointer.previous || null,
    version: metadata(ctx, pointer.current).version,
    healthyAt: stamp(),
  }));
}

export function readPointerMirror(ctx) {
  try {
    const mirror = read(pointerMirror(ctx));
    return releaseId.test(mirror.current) ? mirror : null;
  } catch { return null; }
}

function safeVersion(ctx, id) {
  try { const v = metadata(ctx, id).version; compare(v, v); return v; } catch { return '0.0.0'; }
}

/** All UUID release directories present on disk (activated first, staged-only as fallback). */
function allReleaseDirs(ctx) {
  return fs.readdirSync(ctx.releases).filter(id => releaseId.test(id));
}

/** Release directories that were activated at least once (staged-only directories never served traffic). */
function retainedReleases(ctx, db) {
  return allReleaseDirs(ctx).filter(id => setting(db, 'stagedOnly:' + id) !== true);
}

/** Recovery order: last healthy pointer, its previous release, activated releases newest first, then staged releases newest first. */
function recoveryCandidates(ctx, db) {
  const mtime = id => fs.statSync(path.join(ctx.releases, id)).mtimeMs;
  const sortNewest = list => [...list].sort((a, b) => compare(safeVersion(ctx, b), safeVersion(ctx, a)) || mtime(b) - mtime(a));
  const retained = sortNewest(retainedReleases(ctx, db));
  const staged = sortNewest(allReleaseDirs(ctx).filter(id => setting(db, 'stagedOnly:' + id) === true));
  const mirror = readPointerMirror(ctx);
  return [...new Set([mirror?.current, mirror?.previous, ...retained, ...staged])]
    .filter(id => id && releaseId.test(id) && fs.existsSync(path.join(ctx.releases, id)));
}

function verifyDatabaseForRecovery(ctx) {
  withConfiguredMysql(ctx, db => {
    if (db.get('SELECT 1 AS ok')?.ok !== 1) throw new Error('MySQL connectivity check failed');
  });
}

function verifyMigrationLedger(ctx, id) {
  withConfiguredMysql(ctx, db => {
    const row = db.get('SELECT MAX(CAST(version AS UNSIGNED)) AS v FROM schema_migrations');
    const schema = Number(row?.v || 0);
    if (!schema) return;
    const m = metadata(ctx, id);
    if (!supports(m, schema)) throw new Error('Migration schema history does not match candidate');
  });
}

export async function health(ctx, id, url, { allowSetupMode = false } = {}) {
  const env = loadSharedEnv(ctx);
  const meta = metadata(ctx, id);
  const initialSetup = env.SETUP_LOCKED !== '1' && !env.SETUP_COMPLETED
    && !fs.existsSync(path.join(ctx.shared, '.setup-locked')) && inspectEnvReadiness(env, ctx.shared).needsSetup;
  let reason = 'no response';
  for (let i = 0; i < 30; i++) {
    try {
      const { url: endpoint, headers, secure } = healthProbeRequest(ctx, id, url, env);
      const res = await fetch(endpoint, { headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4000) });
      reason = 'HTTP ' + res.status;
      if (res.ok || (res.status === 503 && secure)) {
        const data = await res.json();
        const verdict = evaluateHealthResponse(res.status, data, {
          instance: id,
          version: meta.version,
          expectedSchema: meta.schema,
          secure,
          allowSetupMode,
          initialSetup,
        });
        if (verdict.ready) return verdict;
        if (verdict.provisioning) return { provisioning: true, ready: false };
        reason = verdict.reason || reason;
      } else { await res.body?.cancel(); }
    } catch (error) { if (error.name !== 'SyntaxError') reason = 'TLS, connection or timeout failure'; }
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error('Health check did not reach the activated release (' + reason + ')');
}

const SECRET_ENV_KEYS = [
  'GITHUB_TOKEN', 'ADMIN_PASSWORD', 'DB_PASSWORD', 'SMTP_PASSWORD',
  'DATA_ENCRYPTION_KEY', 'AUTH_TOKEN_SECRET', 'BACKUP_ENCRYPTION_KEY',
  'JWT_SECRET', 'SESSION_SECRET', 'UPDATE_HMAC_SECRET',
];

export function redactDeploymentSecrets(text, secretValues = []) {
  let out = String(text || '');
  for (const raw of secretValues) {
    const val = String(raw || '').trim();
    if (val.length >= 6) out = out.split(val).join('[REDACTED]');
  }
  out = out
    .replace(/(https?:\/\/[^:\s/]+:)[^@\s/]+@/gi, '$1[REDACTED]@')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._\-~+/=]+/gi, '$1[REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[REDACTED]')
    .replace(/((?:DATA_ENCRYPTION_KEY|AUTH_TOKEN_SECRET|BACKUP_ENCRYPTION_KEY|SESSION_SECRET|JWT_SECRET|DB_PASSWORD|SMTP_PASSWORD|GITHUB_TOKEN|ADMIN_PASSWORD|UPDATE_HMAC_SECRET)\s*=\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/\b[0-9a-f]{64,}\b/gi, '[REDACTED_HEX]');
  return out;
}

export function summarizeSubprocessOutput(stdout, stderr, secretValues = []) {
  const cleanErr = redactDeploymentSecrets(stderr || '', secretValues).trim();
  const cleanOut = redactDeploymentSecrets(stdout || '', secretValues).trim();
  const combinedLines = (cleanErr || cleanOut).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const isNoiseLine = line =>
    /^Node\.js\s+v\d+/i.test(line)
    || /^at\s+/.test(line)
    || /^[{}^]+$/.test(line)
    || /^file:\/\/\//.test(line);
  const errorLine = combinedLines.find(line =>
    /^(?:\[MIGRATE_ERROR\]|(?:[A-Z][A-Za-z0-9_]*)?Error:|AssertionError\b|SyntaxError:|TypeError:|RangeError:|MIGRATION_CHECKSUM_MISMATCH\b|MYSQL_[A-Z_]+\b)/.test(line)
  );
  const codeMatch = /\bcode:\s*'([A-Z0-9_]+)'/.exec(cleanErr || cleanOut);
  const informativeLines = combinedLines.filter(line => !isNoiseLine(line) && !/^code:\s*'[^']+'$/.test(line));
  let headline = errorLine
    || (informativeLines.length ? informativeLines[informativeLines.length - 1] : '')
    || (combinedLines.length ? combinedLines[combinedLines.length - 1] : '');
  if (codeMatch && headline && !headline.includes(codeMatch[1])) {
    headline = `${headline} [${codeMatch[1]}]`;
  }
  const lastLine = headline.slice(0, 260);
  return {
    lastLine,
    stderrTail: cleanErr.slice(-2000),
    stdoutTail: cleanOut.slice(-2000),
  };
}

function runDeploymentSubprocess(label, file, args, opts, secretValues = []) {
  try {
    return execFileSync(file, args, { ...opts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const exitCode = error.status ?? null;
    const signal = error.signal || null;
    const diag = summarizeSubprocessOutput(error.stdout, error.stderr, secretValues);
    const detail = diag.lastLine || redactDeploymentSecrets(error.message || 'subprocess failed', secretValues);
    const wrapped = new Error(`${label} failed (exit ${exitCode !== null ? exitCode : signal || 'unknown'}): ${detail}`);
    wrapped.subprocess = label;
    wrapped.exitCode = exitCode;
    wrapped.signal = signal;
    wrapped.stderrTail = diag.stderrTail;
    wrapped.stdoutTail = diag.stdoutTail;
    if (label === 'scripts/backup.mjs') {
      for (const line of String(error.stderr || '').split(/\r?\n/)) {
        try {
          const detail = JSON.parse(line);
          if (detail.ok === false && detail.phase === 'backup') {
            wrapped.table = detail.table;
            wrapped.constraint = detail.constraint;
          }
        } catch { /* Node warnings are not structured backup diagnostics. */ }
      }
    }
    throw wrapped;
  }
}

function collectRuntimeSecrets(env) {
  return SECRET_ENV_KEYS.map(k => env?.[k]).filter(Boolean);
}

function build(dir, ctx = null, runtimeEnv = null, onPhase = () => {}) {
  const secretValues = [...collectRuntimeSecrets(process.env), ...collectRuntimeSecrets(runtimeEnv)];
  const env = { ...process.env };
  for (const name of SECRET_ENV_KEYS) {
    delete env[name];
  }
  const execDir = path.dirname(process.execPath);
  let realExecDir = execDir;
  try { realExecDir = path.dirname(fs.realpathSync(process.execPath)); } catch { /* ignore */ }
  let savedNodeDir = '';
  if (ctx?.shared) {
    try {
      const nodePathFile = path.join(ctx.shared, 'node.path');
      if (fs.existsSync(nodePathFile)) {
        const savedBin = fs.readFileSync(nodePathFile, 'utf8').trim();
        if (savedBin) savedNodeDir = path.dirname(savedBin);
      }
    } catch { /* ignore */ }
  }
  const pathParts = [
    savedNodeDir,
    execDir,
    realExecDir,
    ...(env.PATH ? env.PATH.split(path.delimiter) : []),
    ...(process.platform === 'win32' ? [] : ['/usr/local/bin', '/usr/bin', '/bin']),
  ].filter(Boolean);
  env.PATH = [...new Set(pathParts)].join(path.delimiter);
  if (!env.HOME) env.HOME = os.homedir();
  env.npm_config_engine_strict = 'true';
  if (ctx?.root) {
    const npmCache = path.join(ctx.root, 'tmp', 'npm-cache');
    fs.mkdirSync(npmCache, { recursive: true, mode: 0o700 });
    env.npm_config_cache = npmCache;
    env.npm_config_logs_dir = npmCache;
  }
  env.npm_config_update_notifier = 'false';
  const opts = { cwd: dir, env, timeout: 120000 };
  const args = ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'];
  onPhase('dependencies');
  if (process.platform === 'win32') {
    const cli = process.env.npm_execpath || path.join(execDir, 'node_modules/npm/bin/npm-cli.js');
    runDeploymentSubprocess('npm ci', process.execPath, [cli, ...args], opts, secretValues);
  } else {
    const npmBin = [
      path.join(execDir, 'npm'),
      path.join(realExecDir, 'npm'),
      savedNodeDir ? path.join(savedNodeDir, 'npm') : '',
    ].find(p => p && fs.existsSync(p));
    const npmCli = !npmBin ? [
      path.join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.join(realExecDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      savedNodeDir ? path.join(savedNodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js') : '',
    ].find(p => p && fs.existsSync(p)) : null;
    if (npmBin) {
      runDeploymentSubprocess('npm ci', npmBin, args, opts, secretValues);
    } else if (npmCli) {
      runDeploymentSubprocess('npm ci', process.execPath, [npmCli, ...args], opts, secretValues);
    } else {
      runDeploymentSubprocess('npm ci', 'npm', args, opts, secretValues);
    }
  }
  onPhase('building');
  runDeploymentSubprocess('scripts/build.mjs', process.execPath, ['scripts/build.mjs'], opts, secretValues);
}

export async function runWorker(ctx, services, requested, candidate) {
  const runtime = loadSharedEnv(ctx);
  const db = openOperations(ctx.shared);
  const lock = new DatabaseSync(path.join(ctx.shared, 'worker-lock.db'));
  try {
    try { lock.exec('BEGIN IMMEDIATE'); } catch (err) { if (err.errcode === 5 && !requested) return; throw err; }
    /**
     * Restore a missing active.json from a retained release that passes the full SHA-256 file check,
     * matches the database migration ledger and supports the live schema. Data, .env and keys are
     * never modified; only the pointer is written. With `preferred`, only that UUID is considered.
     */
    async function recoverActivePointer(preferred) {
      verifyDatabaseForRecovery(ctx);
      const schema = databaseRevision(ctx);
      const ids = preferred ? [preferred] : recoveryCandidates(ctx, db);
      if (!ids.length) throw new Error('No retained release can restore active.json');
      const mirror = readPointerMirror(ctx);
      const reasons = [];
      for (const id of ids) {
        try {
          const meta = await verifyInstalled(ctx, id, services, db, true);
          verifyMigrationLedger(ctx, id);
          if (schema > 0 && !supports(meta, schema)) throw new Error('Candidate does not support current SQLite schema');
          const previous = mirror?.current === id && mirror.previous && fs.existsSync(path.join(ctx.releases, mirror.previous)) ? mirror.previous : null;
          switchTo(ctx, { current: id, previous });
          save(db, 'stagedOnly:' + id, false);
          return { id, meta };
        } catch (error) {
          if (preferred) throw error;
          reasons.push(id + ': ' + error.message);
        }
      }
      throw new Error('No verified release is compatible with the current database (' + reasons.join('; ') + ')');
    }
    if (requested === 'recover') {
      if (active(ctx)) throw new Error('An active pointer already exists; use healthcheck or rollback');
      loadConfig(runtime, { allowSetupMode: true });
      for (const staleJob of db.prepare("SELECT id,action,state FROM jobs WHERE state IN ('running','queued')").all()) {
        db.prepare("UPDATE jobs SET state='failed',step='Superseded by pointer recovery',progress=100,finished=CURRENT_TIMESTAMP WHERE id=?").run(staleJob.id);
        db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(staleJob.id, `Reconciled stale ${staleJob.state} ${staleJob.action} job before pointer recovery`);
      }
      const jobId = enqueue(db,'rollback','cPanel recovery');
      db.prepare("UPDATE jobs SET state='running',step='Recovering verified release' WHERE id=?").run(jobId);
      try {
        await drainRequests(db);
        const recovered = await recoverActivePointer(candidate || null);
        await services.health(ctx, recovered.id);
        rememberHealthy(ctx, active(ctx));
        finish(jobId,'done','Recovered verified release v' + recovered.meta.version + ' (' + recovered.id + ')');
      } catch (error) { finish(jobId,'failed','Recovered pointer kept; health check failed, inspect doctor output'); throw error; }
      return;
    }
    let job = db.prepare("SELECT * FROM jobs WHERE state='running'").get();
    let targetRelease = null;
    async function restore(prior) {
      if (!prior) throw new Error('No previous working release; retained staged pointer for diagnosis');
      await verifyInstalled(ctx, prior.current, services, db);
      const now = active(ctx);
      let currentMeta;
      try { currentMeta = now && metadata(ctx, now.current); } catch { /* previous version can still support the live schema */ }
      if (prior && !supportsData(metadata(ctx, prior.current), databaseRevision(ctx), currentMeta)) {
        throw new Error('Previous release is incompatible with current data; operator recovery required');
      }
      if (prior && !supports(metadata(ctx, prior.current), databaseRevision(ctx))) prepareDataForOlderRelease(ctx);
      switchTo(ctx, prior);
      await services.health(ctx, prior.current);
      rememberHealthy(ctx, prior);
      save(db, 'previous', prior?.previous ? metadata(ctx, prior.previous).version : null);
    }
    function finish(id, state, msg) {
      db.prepare('UPDATE jobs SET state=?,step=?,progress=100,finished=CURRENT_TIMESTAMP WHERE id=?').run(state, msg, id);
      db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(id, msg);
    }
    async function recover(j, message) {
      let restoredVer = null;
      if (j.prior !== null) {
        try {
          const priorPtr = JSON.parse(j.prior);
          try {
            saveUpdateAnnouncement(db, {
              state: 'rollback_in_progress',
              recoveryStatus: 'in_progress',
              rollbackFromVersion: targetRelease?.version || null,
              sanitizedFailureReason: String(message || '').slice(0, 300),
              jobId: j.id,
            });
            clearUpdatePauseCache(ctx.shared);
          } catch { /* non-fatal */ }
          await restore(priorPtr);
          try { restoredVer = priorPtr?.current ? metadata(ctx, priorPtr.current).version : null; } catch { restoredVer = null; }
          message += '; previous state restored';
        } catch (err) {
          message += '; ' + err.message;
        }
      }
      try {
        saveUpdateAnnouncement(db, {
          state: restoredVer ? 'previous_version_restored' : 'update_failed',
          recoveryStatus: restoredVer ? 'restored' : (j.prior !== null ? 'failed' : 'preserved'),
          restoredVersion: restoredVer || (pointer?.current ? safeVersion(ctx, pointer.current) : workerVersion),
          countdownStartsAt: null,
          countdownEndsAt: null,
          sanitizedFailureReason: String(message || '').slice(0, 300),
          jobId: j.id,
        });
        clearUpdatePauseCache(ctx.shared);
      } catch { /* non-fatal */ }
      finish(j.id, 'failed', message);
    }
    if (job) { await drainRequests(db); await recover(job, 'Worker interrupted'); if (!requested) return; }
    if (requested) enqueue(db, requested === 'deploy' ? 'install' : requested, 'cPanel');
    job = db.prepare("SELECT * FROM jobs WHERE state='queued'").get();
    if (!job) return;
    const id = job.id;
    let pointer;
    let phase = 'verifying';
    function step(percent, message, nextPhase = phase) {
      phase = nextPhase;
      db.prepare("UPDATE jobs SET state='running',progress=?,step=? WHERE id=?").run(percent, message, id);
      db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(id, message);
    }
    // The target has passed SHA-256, locked dependency and exact file verification before this call.
    // A fresh process is essential: the running worker's ESM imports may predate backup corrections.
    function stagedBackup(dir, version) {
      const env = loadSharedEnv(ctx);
      try {
        const output = runDeploymentSubprocess('scripts/backup.mjs', process.execPath,
          ['scripts/backup.mjs', '--kind=pre_update'],
          { cwd: dir, env, timeout: 300000 }, collectRuntimeSecrets(env));
        const res = JSON.parse(output);
        const cfg = loadConfig(env, { lenientSmtp: true });
        if (res.ok !== true || res.verified !== true || res.kind !== 'pre_update'
          || typeof res.filePath !== 'string' || path.dirname(path.resolve(res.filePath)) !== path.resolve(cfg.backupsDir)) {
          throw new Error('Staged backup did not return a verified pre-update archive');
        }
        const verified = verifyEncryptedBackup(res.filePath, cfg);
        if (!verified.ok) throw new Error('Independent backup verification failed: ' + verified.error);
        save(db, 'backup', { filename: path.basename(res.filePath), sha256: res.sha256,
          encrypted: true, format: res.format, at: stamp(), status: 'verified', implementationVersion: version });
        db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(id, `Verified pre-update backup using target release v${version}`);
        return res;
      } catch (error) {
        error.phase = 'backup';
        save(db, 'backup', { ...setting(db, 'backup'), status: 'failed', failedAt: stamp() });
        throw error;
      }
    }
    function runStagedDiagnostics(dir, args, diagPhase) {
      const scriptPath = path.join(dir, 'scripts', 'diagnostics.mjs');
      if (!fs.existsSync(scriptPath)) return null;
      const env = loadSharedEnv(ctx);
      try {
        const output = runDeploymentSubprocess('scripts/diagnostics.mjs', process.execPath,
          ['scripts/diagnostics.mjs', ...args],
          { cwd: dir, env, timeout: 120000 }, collectRuntimeSecrets(env));
        return JSON.parse(String(output || '{}').trim() || '{}');
      } catch (error) {
        error.phase = diagPhase;
        throw error;
      }
    }
    function backup(kind = 'pre_update') {
      const runtimeEnv = loadSharedEnv(ctx);
      try {
        const cfg = loadConfig(runtimeEnv, { lenientSmtp: true });
        const appDb = wrapMysqlHelpers(new MysqlDatabase(cfg.mysqlConfig, { queryTimeoutMs: 120000 }));
        try {
          const res = createEncryptedBackup(appDb, cfg, { kind, verifyAfter: true });
          const pruned = applyRetentionPolicy(cfg, kind, { db: appDb, replacementVerified: res.verified, replacementBackupId: res.backupId }).deleted;
          save(db, 'backup', {
            filename: path.basename(res.filePath),
            sha256: res.sha256,
            encrypted: true,
            format: res.format || 'sqlite_enc_v1',
            at: stamp(),
            status: 'verified',
            pruned,
          });
          return res;
        } finally {
          appDb.close();
        }
      } catch (error) {
        if (!error.phase) error.phase = 'backup';
        save(db, 'backup', { ...setting(db, 'backup'), status: 'failed', failedAt: stamp() });
        throw error;
      }
    }
    async function activate(next, { allowSetupMode = false } = {}) {
      db.prepare('UPDATE jobs SET prior=? WHERE id=?').run(JSON.stringify(pointer), id);
      step(85, 'Activating release and restarting Passenger', 'health');
      save(db,'stagedOnly:'+next.current,false);
      switchTo(ctx, next);
      step(92, 'Checking application health');
      const healthResult = await services.health(ctx, next.current, { allowSetupMode });
      if (healthResult?.ready === false && !allowSetupMode) throw new Error('Setup Mode is not a production-ready health result');
      if (healthResult?.provisioning === true && allowSetupMode) {
        save(db, 'previous', next.previous ? metadata(ctx, next.previous).version : null);
        save(db, 'mysqlSchemaVersion', metadata(ctx, next.current).schema?.target || 12);
        return;
      }
      rememberHealthy(ctx, next);
      save(db, 'previous', next.previous ? metadata(ctx, next.previous).version : null);
      save(db, 'mysqlSchemaVersion', metadata(ctx, next.current).schema?.target || 12);
    }
    try {
      step(5, 'Started ' + job.action);
      db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(id,
        'Worker v' + workerVersion);
      if (job.action === 'rollback') await drainRequests(db);
      pointer = active(ctx);
      const readiness = inspectEnvReadiness(runtime, ctx.shared);
      if (['install','rollback'].includes(job.action)) {
        loadConfig(runtime, { allowSetupMode: job.action === 'install' });
      }
      if (job.action === 'backup') { phase = 'backup'; backup('manual'); }
      else if (job.action === 'rollback') {
        if (!pointer?.previous) throw new Error('No previous deployment');
        const previousMeta = await verifyInstalled(ctx, pointer.previous, services, db);
        if (!supportsData(previousMeta, databaseRevision(ctx), metadata(ctx, pointer.current))) throw new Error('Incompatible rollback schema');
        try {
          saveUpdateAnnouncement(db, {
            state: 'rollback_in_progress',
            recoveryStatus: 'in_progress',
            rollbackFromVersion: safeVersion(ctx, pointer.current),
            targetVersion: previousMeta.version,
            jobId: id,
          });
          clearUpdatePauseCache(ctx.shared);
        } catch { /* non-fatal */ }
        step(35, 'Backing up current database', 'backup'); backup();
        if (!supports(previousMeta, databaseRevision(ctx))) prepareDataForOlderRelease(ctx);
        await activate({ current: pointer.previous, previous: pointer.current });
        try {
          saveUpdateAnnouncement(db, {
            state: 'previous_version_restored',
            recoveryStatus: 'restored',
            restoredVersion: previousMeta.version,
            currentVersion: previousMeta.version,
            countdownStartsAt: null,
            countdownEndsAt: null,
            jobId: id,
          });
          clearUpdatePauseCache(ctx.shared);
        } catch { /* non-fatal */ }
      } else {
        const reviewed = setting(db, 'latest');
        phase = 'downloading';
        const rawRelease = await services.latest();
        const checkedAt = new Date().toISOString();
        const release = { ...rawRelease, checkedAt };
        targetRelease = release;
        save(db, 'latest', release);
        save(db, 'checkedAt', checkedAt);
        saveAutoUpdateSettings(db, { lastCheckAt: checkedAt });
        const repoDir = discoverRepoDir(ctx, services.repoDir);
        if (repoDir) {
          const gitInfo = await inspectGitRepository(repoDir, { fetch: true });
          save(db, 'git', gitInfo);
          if (gitInfo.available) {
            db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(
              id,
              gitInfo.updateAvailable
                ? `Git origin/main ahead by ${gitInfo.commitsAhead} commit(s) (${gitInfo.headSha} -> ${gitInfo.remoteSha})`
                : `Git ${gitInfo.branch} up to date (${gitInfo.headSha || 'none'}${gitInfo.latestTag ? ', tag ' + gitInfo.latestTag : ''})`
            );
          }
        }
        if (job.action === 'install') {
          phase = 'verifying';
          if (pointer && requested !== 'deploy' && (!reviewed || release.digest !== reviewed.digest || release.version !== reviewed.version)) {
            throw new Error('Release changed; review it before installing');
          }
          let recovered = false;
          if (!pointer && allReleaseDirs(ctx).length) {
            // active.json was lost or corrupted (older releases removed it after a failed first activation,
            // or it was damaged outside the worker). Restore it from a verified release before any upgrade.
            step(10, 'Restoring missing or damaged active.json from verified releases');
            const restored = await recoverActivePointer(null);
            db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(id, 'Restored active.json to v' + restored.meta.version + ' (' + restored.id + ')');
            pointer = active(ctx);
            recovered = true;
          }
          const previous = pointer && await verifyInstalled(ctx,pointer.current,services,db,true);
          if (previous && (requested === 'deploy' || recovered) && previous.version === release.version) {
            syncRuntimeBootstrap(path.join(ctx.releases, pointer.current), ctx, { overwriteAll: true });
            fs.writeFileSync(path.join(ctx.root, 'tmp', 'restart.txt'), stamp());
            const healthResult = await services.health(ctx,pointer.current,{ allowSetupMode: requested === 'deploy' && readiness.needsSetup });
            if (healthResult?.provisioning !== true) rememberHealthy(ctx, pointer);
            finish(id, 'done', recovered ? 'Restored active.json; already on latest release' : 'Already installed');
            return;
          }
          if (previous && compare(release.version, previous.version) <= 0) throw new Error('No newer release');
          const stagingDir = fs.mkdtempSync(path.join(ctx.root, 'tmp', 'update-'));
          let stagedKey = null;
          let stagedDirPath = null;
          let stagedReceiptPath = null;
          try {
            // Phases 15..65 run in isolated staging while the running release remains 100% live (N02).
            try {
              saveUpdateAnnouncement(db, {
                state: 'preparing_update',
                targetVersion: release.version,
                currentVersion: previous?.version || workerVersion,
                recoveryStatus: 'none',
                sanitizedFailureReason: null,
                cancelledAt: null,
                jobId: id,
              });
              clearUpdatePauseCache(ctx.shared);
            } catch { /* non-fatal */ }
            step(15, 'Downloading release in isolated staging', 'downloading');
            const asset = await services.download(release);
            const assetFile = path.join(stagingDir, 'release.json');
            fs.writeFileSync(assetFile, asset, { mode: 0o600, flag: 'wx' });
            phase = 'verifying';
            const { files, meta } = inspect(fs.readFileSync(assetFile), release);
            const hasMysql = !readiness.needsSetup;
            const schema = hasMysql ? databaseRevision(ctx) : 0;
            const existing = schema > 0;
            if (existing && (schema > meta.schema.target || !canUpgradeSchema(previous, meta, schema))) {
              throw new Error('Migration would prevent safe rollback');
            }
            if (hasMysql) {
              const compatCfg = loadConfig(runtime, { allowSetupMode: true });
              const compatDb = wrapMysqlHelpers(new MysqlDatabase(compatCfg.mysqlConfig));
              try { assertPasswordRuntimeCompatibility(compatDb); }
              finally { compatDb.close(); }
            }
            step(35, 'Staging release files in isolated directory');
            const key = randomUUID();
            stagedKey = key;
            const dir = path.join(ctx.releases, key);
            stagedDirPath = dir;
            save(db,'stagedOnly:'+key,true);
            fs.mkdirSync(dir, { mode: 0o700 });
            for (const [name, data] of files) {
              const dest = path.join(dir, name);
              fs.mkdirSync(path.dirname(dest), { recursive: true });
              fs.writeFileSync(dest, data, { flag: 'wx' });
            }
            step(50, 'Installing locked dependencies and building');
            build(dir, ctx, runtime, next => { phase = next; });
            phase = 'dependencies';
            verifyInstalledDependencies(dir);
            step(60, 'Verifying release integrity and files', 'verifying');
            const vault = path.join(ctx.shared,'verified');
            fs.mkdirSync(vault,{recursive:true,mode:0o700});
            stagedReceiptPath = path.join(vault,key+'.json');
            fs.writeFileSync(stagedReceiptPath,fs.readFileSync(assetFile),{flag:'wx',mode:0o600});
            save(db,'release:'+key,release);
            await verifyInstalled(ctx,key,services,db,true);

            // Synchronized pre-cutover employee countdown (default 30s) with cancel/postpone & active-request protection.
            const autoCfg = getAutoUpdateSettings(db);
            const explicitCountdownMs = process.env.SMARTTECH_UPDATE_COUNTDOWN_MS !== undefined
              ? Math.max(0, Number(process.env.SMARTTECH_UPDATE_COUNTDOWN_MS) || 0)
              : null;
            const curAnn = getUpdateAnnouncement(db);
            const hasActiveAdminCountdown = Boolean(
              (curAnn.state === 'countdown_active' || curAnn.state === 'saving_work')
              && curAnn.countdownEndsAt
            );
            const shouldCountdown = hasActiveAdminCountdown
              || (explicitCountdownMs !== null
                ? explicitCountdownMs > 0
                : (process.env.NODE_ENV !== 'test' && autoCfg.autoAnnounce !== false && autoCfg.countdownSeconds > 0));
            if (shouldCountdown) {
              const nowMs = Date.now();
              const defaultDurMs = explicitCountdownMs !== null ? explicitCountdownMs : (autoCfg.countdownSeconds * 1000);
              const existingEndMs = hasActiveAdminCountdown ? Date.parse(curAnn.countdownEndsAt) : 0;
              let endMs = existingEndMs > nowMs ? existingEndMs : (nowMs + defaultDurMs);
              const startIso = hasActiveAdminCountdown && curAnn.countdownStartsAt ? curAnn.countdownStartsAt : new Date(nowMs).toISOString();
              saveUpdateAnnouncement(db, {
                state: (endMs - nowMs) <= 10_000 ? 'saving_work' : 'countdown_active',
                targetVersion: meta.version,
                currentVersion: previous?.version || workerVersion,
                countdownSeconds: Math.max(10, Math.min(300, Math.round(defaultDurMs / 1000) || autoCfg.countdownSeconds || 30)),
                countdownStartsAt: startIso,
                countdownEndsAt: new Date(endMs).toISOString(),
                postponeReason: 'none',
                jobId: id,
              });
              clearUpdatePauseCache(ctx.shared);
              let autoPostpones = 0;
              const maxAutoPostpones = 3;
              while (true) {
                const liveAnn = getUpdateAnnouncement(db);
                if (liveAnn.state === 'idle' && liveAnn.cancelledAt) {
                  db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(id, 'Update cancelled by Super Admin during countdown');
                  if (stagedKey) {
                    try { if (stagedDirPath) fs.rmSync(stagedDirPath, { recursive: true, force: true }); } catch {}
                    try { if (stagedReceiptPath) fs.rmSync(stagedReceiptPath, { force: true }); } catch {}
                    stagedKey = null;
                  }
                  finish(id, 'done', 'Cancelled during countdown; active version preserved');
                  return;
                }
                if (liveAnn.countdownEndsAt) {
                  const updatedEnd = Date.parse(liveAnn.countdownEndsAt);
                  if (Number.isFinite(updatedEnd) && updatedEnd > endMs) endMs = updatedEnd;
                }
                const remMs = endMs - Date.now();
                if (remMs <= 10_000 && liveAnn.state === 'countdown_active') {
                  saveUpdateAnnouncement(db, { state: 'saving_work', jobId: id });
                  clearUpdatePauseCache(ctx.shared);
                }
                if (remMs <= 0) {
                  const busyReqs = countActiveRequests(db);
                  if (busyReqs > 0 && autoPostpones < maxAutoPostpones) {
                    autoPostpones++;
                    const extendMs = explicitCountdownMs !== null ? Math.min(2000, Math.max(300, explicitCountdownMs)) : 15_000;
                    endMs = Date.now() + extendMs;
                    saveUpdateAnnouncement(db, {
                      state: 'countdown_active',
                      countdownEndsAt: new Date(endMs).toISOString(),
                      postponedCount: (liveAnn.postponedCount || 0) + 1,
                      postponeReason: 'active_operations',
                      jobId: id,
                    });
                    clearUpdatePauseCache(ctx.shared);
                    db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(id, `Postponed cutover by ${Math.round(extendMs / 1000)}s while ${busyReqs} active request(s) finish`);
                    continue;
                  }
                  break;
                }
                await new Promise(r => setTimeout(r, Math.min(500, Math.max(50, remMs))));
              }
            }

            // Enter maintenance mode only at cutover (pre-update diagnostics, backup, DB migration and release swap >= 70%).
            try {
              saveUpdateAnnouncement(db, {
                state: 'maintenance_mode',
                targetVersion: meta.version,
                currentVersion: previous?.version || workerVersion,
                countdownStartsAt: null,
                countdownEndsAt: null,
                jobId: id,
              });
              clearUpdatePauseCache(ctx.shared);
            } catch { /* non-fatal */ }
            step(70, 'Draining active requests for migration and release cutover', 'draining');
            await drainRequests(db);
            let preBaselineUuid = '';
            if (existing && hasMysql) {
              step(71, 'Running pre-update integrity diagnostics', 'verifying');
              const preDiag = runStagedDiagnostics(dir, [
                '--phase=pre_update',
                `--from-version=${previous?.version || ''}`,
                `--to-version=${meta.version}`,
                `--job-id=${id}`,
              ], 'verifying');
              if (preDiag?.baselineUuid) {
                preBaselineUuid = String(preDiag.baselineUuid);
                save(db, 'lastUpdateBaseline', { baselineUuid: preBaselineUuid, fromVersion: previous?.version || '', toVersion: meta.version, at: stamp() });
                db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(id, `Pre-update diagnostics passed (${preDiag.employeeCount ?? 0} employees verified, baseline ${preBaselineUuid.slice(0, 8)})`);
              }
              step(74, 'Creating verified MySQL->SQLite backup', 'backup');
              const backupRes = stagedBackup(dir, meta.version);
              if (preBaselineUuid && backupRes?.backupId) {
                try {
                  runStagedDiagnostics(dir, [
                    '--phase=attach_backup',
                    `--baseline=${preBaselineUuid}`,
                    `--backup-id=${backupRes.backupId}`,
                    `--verified=${backupRes.verified ? 1 : 0}`,
                  ], 'backup');
                } catch { /* non-fatal baseline backup link */ }
              }
            } else {
              step(74, 'Setup Mode: MySQL not yet configured; skipping DB backup');
            }
            if (!hasMysql) {
              step(80, 'Setup Mode: MySQL initialization deferred to /setup wizard');
            } else {
              step(80, 'Migrating MySQL database transactionally', 'migration');
              const migEnv = loadSharedEnv(ctx);
              runDeploymentSubprocess(
                'scripts/migrate.mjs',
                process.execPath,
                ['scripts/migrate.mjs', '--skip-backup'],
                { cwd: dir, env: migEnv, timeout: 60000 },
                collectRuntimeSecrets(migEnv)
              );
              if (databaseRevision(ctx) !== meta.schema.target) throw new Error('Unexpected MySQL schema after migration');
            }
            stagedKey = null; // From activation onward, rollback/recover handles recovery cleanly
            await activate({ current: key, previous: pointer?.current || null }, {
              allowSetupMode: requested === 'deploy' && readiness.needsSetup,
            });
            if (existing && hasMysql) {
              step(96, 'Running post-update integrity diagnostics', 'health');
              try {
                const postDiag = runStagedDiagnostics(dir, [
                  '--phase=post_update',
                  ...(preBaselineUuid ? [`--baseline=${preBaselineUuid}`] : []),
                  `--to-version=${meta.version}`,
                  `--expected-schema=${meta.schema.target}`,
                  `--rollback-available=${pointer?.current ? 1 : 0}`,
                  `--job-id=${id}`,
                ], 'health');
                if (postDiag?.postRunUuid) {
                  db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(id, `Post-update diagnostics passed (${postDiag.status || 'passed'}, run ${String(postDiag.postRunUuid).slice(0, 8)})`);
                }
              } catch (postDiagErr) {
                if (preBaselineUuid) {
                  try {
                    runStagedDiagnostics(dir, [
                      '--phase=mark_rollback',
                      `--baseline=${preBaselineUuid}`,
                      `--reason=${String(postDiagErr?.message || 'post_update_diagnostics_failed').slice(0, 160)}`,
                    ], 'health');
                  } catch { /* non-fatal */ }
                }
                throw postDiagErr;
              }
            }
            if (hasMysql && fs.existsSync(path.join(dir, 'scripts', 'backup.mjs'))) {
              // Prune only pre-update/weekly backups eligible after a verified install succeeded.
              try {
                withConfiguredMysql(ctx, (appDb, appCfg) => applyRetentionPolicy(appCfg, 'weekly', { db: appDb, replacementVerified: true }));
              } catch { /* non-fatal post-activate retention check */ }
            }
            try {
              saveUpdateAnnouncement(db, {
                state: 'update_completed',
                targetVersion: meta.version,
                currentVersion: meta.version,
                completedVersion: meta.version,
                completedAt: stamp(),
                countdownStartsAt: null,
                countdownEndsAt: null,
                recoveryStatus: 'none',
                sanitizedFailureReason: null,
                jobId: id,
              });
              clearUpdatePauseCache(ctx.shared);
            } catch { /* non-fatal */ }
          } catch (installErr) {
            if (stagedKey) {
              try { if (stagedDirPath) fs.rmSync(stagedDirPath, { recursive: true, force: true }); } catch {}
              try { if (stagedReceiptPath) fs.rmSync(stagedReceiptPath, { force: true }); } catch {}
            }
            throw installErr;
          } finally {
            fs.rmSync(stagingDir, { recursive: true, force: true });
          }
        }
      }
      if (job.action === 'install') {
        save(db, 'failedRelease', null);
        save(db, 'lastFailure', null);
      }
      finish(id, 'done', 'Completed');
    } catch (error) {
      const secrets = [...collectRuntimeSecrets(process.env), ...collectRuntimeSecrets(runtime)];
      const baseMsg = error.subprocess
        ? error.message
        : (error.status !== undefined
          ? `${summarizeSubprocessOutput(error.stdout, error.stderr, secrets).lastLine || 'Build or migration subprocess failed'} (exit ${error.status})`
          : error.message);
      const msg = redactDeploymentSecrets(baseMsg, secrets).slice(0, 400);
      if (error.stderrTail) {
        db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(id, `[stderr] ${error.stderrTail.slice(-900)}`);
      }
      if (error.stdoutTail) {
        db.prepare('INSERT INTO events(job,message) VALUES(?,?)').run(id, `[stdout] ${error.stdoutTail.slice(-600)}`);
      }
      const cleanTable = error.table ? redactDeploymentSecrets(String(error.table), secrets).slice(0, 80) : null;
      const cleanConstraint = error.constraint ? redactDeploymentSecrets(String(error.constraint), secrets).slice(0, 200) : null;
      const cleanPhase = error.phase ? String(error.phase).slice(0, 40) : phase;
      const retryable = error.retryable === true && cleanPhase === 'downloading';
      if (job.action === 'install' && targetRelease?.version && targetRelease?.digest) {
        const prevFail = setting(db, 'failedRelease');
        const same = prevFail && prevFail.version === targetRelease.version && prevFail.digest === targetRelease.digest;
        save(db, 'failedRelease', {
          version: targetRelease.version,
          digest: targetRelease.digest,
          failedAt: stamp(),
          reason: msg,
          phase: cleanPhase,
          retryable,
          table: cleanTable,
          constraint: cleanConstraint,
          subprocess: error.subprocess || null,
          exitCode: error.exitCode ?? error.status ?? null,
          attempts: same ? Number(prevFail.attempts || 1) + 1 : 1,
        });
      }
      if (job.action === 'install') {
        save(db, 'lastFailure', {
          at: stamp(),
          version: targetRelease?.version || null,
          digest: targetRelease?.digest || null,
          phase: cleanPhase,
          retryable,
          table: cleanTable,
          constraint: cleanConstraint,
          subprocess: error.subprocess || null,
          exitCode: error.exitCode ?? error.status ?? null,
          signal: error.signal || null,
          reason: msg,
          stderrTail: error.stderrTail || '',
          stdoutTail: error.stdoutTail || '',
        });
      }
      await recover(db.prepare('SELECT * FROM jobs WHERE id=?').get(id), msg);
      throw new Error(db.prepare('SELECT step FROM jobs WHERE id=?').get(id).step);
    }
  } finally { lock.close(); db.close(); }
}
