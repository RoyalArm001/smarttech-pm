import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { installation, health, runWorker } from '../lib/deployment.mjs';
import { githubSource } from '../lib/release.mjs';

process.umask(0o077);
const [action, root] = process.argv.slice(2);
if (!['deploy', 'cron', 'check', 'install', 'backup', 'rollback', 'health'].includes(action) || !root) {
  throw new Error('Invalid worker arguments');
}
const source = fileURLToPath(new URL('../', import.meta.url));
const ctx = installation(root);
if (path.resolve(root) === path.resolve(source) || root.startsWith(path.resolve(source) + path.sep)) {
  throw new Error('Use a separate application root');
}
const config = parseEnv(fs.readFileSync(path.join(ctx.shared, '.env'), 'utf8'));
const url = new URL(config.APP_URL);
if (url.protocol !== 'https:' || url.pathname !== '/' || url.username || url.password || url.hash || url.search) {
  throw new Error('Configure a dedicated HTTPS origin in shared/.env');
}
const check = (ctxArg, id) => health(ctxArg, id, url);

if (action === 'health') {
  const { current } = JSON.parse(fs.readFileSync(ctx.pointer, 'utf8'));
  await check(ctx, current);
} else {
  if (action === 'deploy') {
    for (const file of ['app.js', 'package.json', 'package-lock.json']) {
      try {
        fs.copyFileSync(path.join(source, file), path.join(root, file), fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }
  let github;
  const remote = () => {
    if (!github) {
      const settings = parseEnv(fs.readFileSync(path.join(ctx.shared, 'worker.env'), 'utf8'));
      github = githubSource(settings.GITHUB_REPOSITORY, settings.GITHUB_TOKEN);
    }
    return github;
  };
  const services = { health: check, latest: () => remote().latest(), download: r => remote().download(r) };
  await runWorker(ctx, services, action === 'cron' ? undefined : action === 'deploy' ? 'deploy' : action);
}
