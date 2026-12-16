import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function redactRemoteUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.username || u.password) {
      u.username = '';
      u.password = '';
    }
    return u.toString();
  } catch {
    // SSH remotes like git@github.com:owner/repo.git have no secret embedded
    return s;
  }
}

async function runGit(repoDir, args, timeoutMs = 15000) {
  const pathParts = [
    ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
    ...(process.platform === 'win32' ? [] : ['/usr/local/bin', '/usr/bin', '/bin']),
  ].filter(Boolean);
  const { stdout } = await execFileAsync('git', ['-C', repoDir, ...args], {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      HOME: process.env.HOME || os.homedir(),
      PATH: [...new Set(pathParts)].join(path.delimiter),
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
    },
  });
  return String(stdout || '').trim();
}

export function discoverRepoDir(ctx, explicitRepo = process.env.SMARTTECH_REPO) {
  const candidates = [];
  if (explicitRepo) candidates.push(path.resolve(explicitRepo));
  if (ctx?.root) {
    const absRoot = path.resolve(ctx.root);
    if (path.basename(absRoot) === 'employees-app') {
      candidates.push(path.join(path.dirname(absRoot), 'repositories', 'smarttech-pm'));
    }
    candidates.push(absRoot);
  }
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(path.join(candidate, '.git'))) {
      return candidate;
    }
  }
  return null;
}

const gitInspectCache = new Map();
const gitInspectInFlight = new Map();

export async function inspectGitRepository(repoDir, { fetch = true, timeoutMs = 15000, cacheMs = 0 } = {}) {
  if (!repoDir || !fs.existsSync(path.join(repoDir, '.git'))) {
    return {
      available: false,
      repoDir: repoDir || null,
      updateAvailable: false,
      checkedAt: new Date().toISOString(),
      reason: 'Git-репозиторий не обнаружен',
    };
  }
  if (!fetch && cacheMs > 0) {
    const cached = gitInspectCache.get(repoDir);
    if (cached && (Date.now() - cached.at) < cacheMs) return cached.value;
    if (gitInspectInFlight.has(repoDir)) return gitInspectInFlight.get(repoDir);
  }
  const runInspect = async () => {
  let fetchError = null;
  if (fetch) {
    try {
      await runGit(repoDir, ['fetch', '--tags', '--prune', 'origin'], timeoutMs);
    } catch (err) {
      fetchError = err?.stderr ? String(err.stderr).trim().split('\n')[0] : err.message;
    }
  }
  try {
    const branch = await runGit(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'], timeoutMs);
    const headSha = await runGit(repoDir, ['rev-parse', '--short', 'HEAD'], timeoutMs);
    let remoteBranch = null;
    for (const candidate of ['origin/main', 'origin/master', branch !== 'HEAD' ? `origin/${branch}` : ''].filter(Boolean)) {
      try {
        await runGit(repoDir, ['rev-parse', '--verify', candidate], timeoutMs);
        remoteBranch = candidate;
        break;
      } catch { /* try next remote ref */ }
    }
    let remoteSha = null;
    let commitsAhead = 0;
    let commitsBehind = 0;
    let remoteHeadMessage = '';
    let remoteHeadAt = null;
    if (remoteBranch) {
      remoteSha = await runGit(repoDir, ['rev-parse', '--short', remoteBranch], timeoutMs);
      commitsAhead = Number(await runGit(repoDir, ['rev-list', '--count', `HEAD..${remoteBranch}`], timeoutMs)) || 0;
      commitsBehind = Number(await runGit(repoDir, ['rev-list', '--count', `${remoteBranch}..HEAD`], timeoutMs)) || 0;
      remoteHeadMessage = await runGit(repoDir, ['log', '-1', '--pretty=%s', remoteBranch], timeoutMs);
      const rawAt = await runGit(repoDir, ['log', '-1', '--pretty=%cI', remoteBranch], timeoutMs);
      remoteHeadAt = rawAt ? new Date(rawAt).toISOString() : null;
    }
    let latestTag = null;
    try {
      latestTag = await runGit(repoDir, ['describe', '--tags', '--abbrev=0', remoteBranch || 'HEAD'], timeoutMs);
    } catch {
      try {
        const tags = await runGit(repoDir, ['tag', '--sort=-v:refname'], timeoutMs);
        latestTag = tags.split(/\r?\n/).find(Boolean) || null;
      } catch { /* no tags */ }
    }
    let headTag = null;
    try {
      headTag = await runGit(repoDir, ['describe', '--tags', '--exact-match', 'HEAD'], timeoutMs);
    } catch { /* HEAD has no exact tag */ }
    let remoteUrl = '';
    try {
      remoteUrl = redactRemoteUrl(await runGit(repoDir, ['remote', 'get-url', 'origin'], timeoutMs));
    } catch { /* no origin */ }
    const dirty = Boolean(await runGit(repoDir, ['status', '--porcelain', '--untracked-files=no'], timeoutMs));

    return {
      available: true,
      repoDir,
      remoteUrl,
      branch,
      detached: branch === 'HEAD',
      headSha,
      headTag,
      remoteBranch,
      remoteSha,
      commitsAhead,
      commitsBehind,
      latestTag,
      remoteHeadMessage,
      remoteHeadAt,
      dirty,
      updateAvailable: commitsAhead > 0,
      checkedAt: new Date().toISOString(),
      fetchError,
    };
  } catch (err) {
    return {
      available: false,
      repoDir,
      updateAvailable: false,
      checkedAt: new Date().toISOString(),
      fetchError,
      reason: err.message,
    };
  }
  };
  const promise = runInspect();
  if (!fetch && cacheMs > 0) {
    gitInspectInFlight.set(repoDir, promise);
    try {
      const val = await promise;
      gitInspectCache.set(repoDir, { at: Date.now(), value: val });
      return val;
    } finally {
      gitInspectInFlight.delete(repoDir);
    }
  }
  const val = await promise;
  gitInspectCache.set(repoDir, { at: Date.now(), value: val });
  return val;
}

export async function syncGitCheckout(repoDir, { timeoutMs = 20000 } = {}) {
  gitInspectCache.delete(repoDir);
  if (!repoDir || !fs.existsSync(path.join(repoDir, '.git'))) {
    return { synced: false, skipped: true, reason: 'Git-репозиторий не обнаружен' };
  }
  await runGit(repoDir, ['fetch', '--tags', '--prune', 'origin'], timeoutMs);
  const dirty = Boolean(await runGit(repoDir, ['status', '--porcelain', '--untracked-files=no'], timeoutMs));
  if (dirty) {
    const status = await inspectGitRepository(repoDir, { fetch: false, timeoutMs });
    return {
      synced: false,
      skipped: true,
      reason: 'В репозитории есть незафиксированные локальные изменения; автоматический fast-forward пропущен для сохранности данных',
      status,
    };
  }
  let remoteBranch = null;
  let targetBranch = 'main';
  for (const [rb, lb] of [['origin/main', 'main'], ['origin/master', 'master']]) {
    try {
      await runGit(repoDir, ['rev-parse', '--verify', rb], timeoutMs);
      remoteBranch = rb;
      targetBranch = lb;
      break;
    } catch { /* try next */ }
  }
  if (!remoteBranch) {
    const status = await inspectGitRepository(repoDir, { fetch: false, timeoutMs });
    return { synced: false, skipped: true, reason: 'Ветка origin/main не найдена в remote origin', status };
  }
  const currentBranch = await runGit(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'], timeoutMs);
  if (currentBranch === 'HEAD' || currentBranch !== targetBranch) {
    let hasLocalBranch = false;
    try {
      await runGit(repoDir, ['rev-parse', '--verify', `refs/heads/${targetBranch}`], timeoutMs);
      hasLocalBranch = true;
    } catch { /* create clean tracking branch if needed */ }
    if (hasLocalBranch) {
      await runGit(repoDir, ['checkout', targetBranch], timeoutMs);
    } else {
      await runGit(repoDir, ['checkout', '-b', targetBranch, remoteBranch], timeoutMs);
    }
  }
  const beforeSha = await runGit(repoDir, ['rev-parse', 'HEAD'], timeoutMs);
  await runGit(repoDir, ['merge', '--ff-only', remoteBranch], timeoutMs);
  const afterSha = await runGit(repoDir, ['rev-parse', 'HEAD'], timeoutMs);
  // A production checkout serves dist/public. After new commits arrive the built copy must be refreshed,
  // otherwise the browser keeps receiving the previous frontend against the new backend.
  let rebuild = { needed: false };
  if (beforeSha !== afterSha && fs.existsSync(path.join(repoDir, 'dist', 'public'))) {
    try {
      await execFileAsync(process.execPath, [path.join(repoDir, 'scripts', 'build.mjs')], {
        cwd: repoDir, timeout: 120000, windowsHide: true, maxBuffer: 1024 * 1024,
      });
      rebuild = { needed: true, ok: true };
    } catch (err) {
      rebuild = { needed: true, ok: false, error: String(err?.stderr || err?.message || err).trim().split('\n')[0] };
    }
  }
  const status = await inspectGitRepository(repoDir, { fetch: false, timeoutMs });
  return { synced: true, skipped: false, status, rebuild };
}
