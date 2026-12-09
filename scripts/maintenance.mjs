// Cron uses the active release and the same private environment as Passenger.
// Never source dotenv as shell code or initialize data when configuration is lost.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {loadSharedEnv} from '../lib/deployment.mjs';
import {releaseId} from '../lib/recovery.mjs';

process.umask(0o077);
const [action, root] = process.argv.slice(2);
if (!['daily-backup', 'cleanup'].includes(action) || !root || !path.isAbsolute(root)) {
  throw new Error('Expected daily-backup or cleanup and an absolute application root');
}
const shared = path.join(root, 'shared');
if (!fs.existsSync(path.join(shared, '.env'))) throw new Error('Missing shared/.env; restore original configuration');
const {current} = JSON.parse(fs.readFileSync(path.join(root, 'active.json'), 'utf8'));
if (!releaseId.test(current)) throw new Error('Invalid active release pointer');
const release = path.join(root, 'releases', current);
const env = loadSharedEnv({shared, dbPath: path.join(shared, 'data', 'smarttech.db')});
Object.assign(env, {APP_ROOT: root, RELEASE_INSTANCE: current});
if (!fs.statSync(env.DB_PATH, {throwIfNoEntry: false})?.isFile()) throw new Error('Configured production database is missing');
const {loadConfig} = await import(pathToFileURL(path.join(release, 'src', 'config.mjs')));
loadConfig(env); // Validate before the child can open or create any database.
const script = action === 'cleanup' ? 'cleanup.mjs' : 'backup.mjs';
execFileSync(process.execPath, [path.join(release, 'scripts', script), ...(action === 'daily-backup' ? ['--kind=daily'] : [])], {
  cwd: release, env, stdio: 'inherit',
});
