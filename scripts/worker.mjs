import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { installation, health, readPointerMirror, readValidPointer, runWorker } from '../lib/deployment.mjs';
import { githubSource } from '../lib/release.mjs';

process.umask(0o077);
const [action, root, candidate] = process.argv.slice(2);
if (!['deploy', 'cron', 'check', 'install', 'backup', 'rollback', 'health', 'recover'].includes(action) || !root) {
  throw new Error('Invalid worker arguments');
}
const source = fileURLToPath(new URL('../', import.meta.url));
if (path.resolve(root) === path.resolve(source) || root.startsWith(path.resolve(source) + path.sep)) {
  throw new Error('Use a separate application root');
}
const ctx = installation(root);
const envPath = path.join(ctx.shared, '.env');
if (!fs.existsSync(envPath)) throw new Error(`Missing shared environment file: ${envPath}`);
const config = parseEnv(fs.readFileSync(envPath, 'utf8'));
if (!config.APP_URL) throw new Error('Missing APP_URL in shared/.env; configure APP_URL=https://bebest.am');
let url;
try { url = new URL(config.APP_URL); } catch { throw new Error(`Invalid APP_URL in shared/.env: ${config.APP_URL}`); }
if (url.protocol !== 'https:' || url.pathname !== '/' || url.username || url.password || url.hash || url.search) {
  throw new Error('Configure a dedicated HTTPS origin in shared/.env (e.g. APP_URL=https://bebest.am)');
}
const check = (ctxArg, id) => health(ctxArg, id, url);

if (action === 'health') {
  const pointer = readValidPointer(ctx) || readPointerMirror(ctx);
  if (!pointer) throw new Error('Missing or invalid active.json; run scripts/doctor.sh and scripts/recover.sh');
  await check(ctx, pointer.current);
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
  const services = { health: check, latest: () => remote().latest(), download: r => remote().download(r), byVersion: v => remote().byVersion(v) };
  await runWorker(ctx, services, action === 'cron' ? undefined : action === 'deploy' ? 'deploy' : action, candidate);
}
