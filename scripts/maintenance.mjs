// Cron uses the active release and the same private environment as Passenger.
// Never source dotenv as shell code or initialize data when configuration is lost.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {installation, loadSharedEnv, readPointerMirror, readValidPointer} from '../lib/deployment.mjs';

process.umask(0o077);
const [action, root] = process.argv.slice(2);
if (!['daily-backup', 'weekly-backup', 'cleanup'].includes(action) || !root || !path.isAbsolute(root)) {
  throw new Error('Expected weekly-backup, daily-backup or cleanup and an absolute application root');
}
const shared = path.join(root, 'shared');
if (!fs.existsSync(path.join(shared, '.env'))) throw new Error('Missing shared/.env; restore original configuration');
const ctx = installation(root);
const pointer = readValidPointer(ctx) || readPointerMirror(ctx);
if (!pointer || !fs.existsSync(path.join(ctx.releases, pointer.current, 'scripts'))) {
  throw new Error('Invalid or missing active release pointer; run scripts/recover.sh');
}
const current = pointer.current;
const release = path.join(root, 'releases', current);
const env = loadSharedEnv(ctx);
Object.assign(env, {APP_ROOT: root, RELEASE_INSTANCE: current});
const cfgFile = fs.existsSync(path.join(release, 'src', 'core', 'config.mjs')) ? path.join(release, 'src', 'core', 'config.mjs') : path.join(release, 'src', 'config.mjs');
  const {inspectEnvReadiness, loadConfig} = await import(pathToFileURL(cfgFile));
const readiness = inspectEnvReadiness(env, shared);
if (readiness.needsSetup) throw new Error('MySQL configuration incomplete in shared/.env; complete /setup first');
loadConfig(env); // Validate before the child opens MySQL.
const script = action === 'cleanup' ? 'cleanup.mjs' : 'backup.mjs';
execFileSync(process.execPath, [path.join(release, 'scripts', script), ...(action !== 'cleanup' ? ['--kind=weekly'] : [])], {
  cwd: release, env, stdio: 'inherit',
});
