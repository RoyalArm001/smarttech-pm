import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { installation, health, readPointerMirror, readValidPointer, runWorker } from '../lib/deployment.mjs';
import { githubSource } from '../lib/release.mjs';

process.umask(0o077);
const [action, root, candidate] = process.argv.slice(2);
if (!['deploy', 'cron', 'check', 'install', 'backup', 'rollback', 'sync', 'health', 'recover'].includes(action) || !root) {
  throw new Error('Invalid worker arguments');
}
const source = fileURLToPath(new URL('../', import.meta.url));
if (path.resolve(root) === path.resolve(source) || root.startsWith(path.resolve(source) + path.sep)) {
  throw new Error('Use a separate application root');
}
const ctx = installation(root);
const envPath = path.join(ctx.shared, '.env');
const config = fs.existsSync(envPath) ? parseEnv(fs.readFileSync(envPath, 'utf8')) : {};
const rawUrl = String(config.APP_URL || 'https://bebest.am').trim();
let url;
try { url = new URL(rawUrl); } catch { throw new Error(`Invalid APP_URL in shared/.env: ${rawUrl}`); }
if (url.protocol !== 'https:' || url.pathname !== '/' || url.username || url.password || url.hash || url.search) {
  throw new Error('Configure a dedicated HTTPS origin in shared/.env (e.g. APP_URL=https://bebest.am)');
}
const check = (ctxArg, id, options) => health(ctxArg, id, url, options);

if (action === 'health') {
  const pointer = readValidPointer(ctx) || readPointerMirror(ctx);
  if (!pointer) throw new Error('Missing or invalid active.json; run scripts/doctor.sh and scripts/recover.sh');
  // Explicit installer-only provisioning check; health() still enforces never-configured state.
  const result = await check(ctx, pointer.current, { allowSetupMode: candidate === '--provisioning' });
  if (result?.provisioning) console.log('Provisioning interface reachable; production readiness is not yet established');
} else {
  let github;
  const remote = () => {
    if (!github) {
      const workerEnvPath = path.join(ctx.shared, 'worker.env');
      const settings = fs.existsSync(workerEnvPath) ? parseEnv(fs.readFileSync(workerEnvPath, 'utf8')) : {};
      const repo = settings.GITHUB_REPOSITORY || config.GITHUB_REPOSITORY || 'RoyalArm001/smarttech-pm';
      github = githubSource(repo, settings.GITHUB_TOKEN || '');
    }
    return github;
  };
  const services = { health: check, latest: () => remote().latest(), download: r => remote().download(r), byVersion: v => remote().byVersion(v), repoDir: process.env.SMARTTECH_REPO || undefined };
  const { runAutoUpdateCron, runCpanelGitSync, runHealthWatchdogWithSelfHeal, syncPostInstallGit } = await import('../lib/autoupdate.mjs');
  const { openOperations } = await import('../lib/operations.mjs');
  if (action === 'sync') {
    await runCpanelGitSync(ctx, services);
  } else if (action === 'cron') {
    let firstErr = null;
    const capture = async fn => {
      try { await fn(); }
      catch (err) { if (!firstErr) firstErr = err; }
    };
    const opsPre = openOperations(ctx.shared);
    let nextQueuedAction = null;
    try { nextQueuedAction = opsPre.prepare("SELECT action FROM jobs WHERE state='queued' ORDER BY id LIMIT 1").get()?.action || null; }
    finally { opsPre.close(); }
    if (nextQueuedAction === 'sync') await capture(() => runCpanelGitSync(ctx, services));
    await capture(() => runWorker(ctx, services, undefined, candidate));
    if (!firstErr && (nextQueuedAction === 'install' || nextQueuedAction === 'deploy')) {
      await syncPostInstallGit(ctx, services).catch(() => null);
    }
    await capture(() => runAutoUpdateCron(ctx, services));
    if (url) await capture(() => runHealthWatchdogWithSelfHeal(ctx, services, url, { trigger: 'cron_watchdog' }));
    if (firstErr) throw firstErr;
  } else if (action === 'recover') {
    await runWorker(ctx, services, 'recover', candidate);
  } else {
    await runWorker(ctx, services, action === 'deploy' ? 'deploy' : action, candidate);
    if (['install', 'deploy'].includes(action)) await syncPostInstallGit(ctx, services);
  }
}
