import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { githubSource } from '../../lib/release.mjs';
import { networkFailure, isReleaseQuarantined } from '../../lib/update-errors.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { installationStatus, runCpanelGitSync } from '../../lib/autoupdate.mjs';
import { installation } from '../../lib/deployment.mjs';
import { openOperations, save, version } from '../../lib/operations.mjs';

const release = { version: '1.10.4', digest: 'sha256:' + 'a'.repeat(64), asset: 42 };
const dnsError = () => new TypeError('fetch failed secret-token', { cause: Object.assign(new Error('private URL'), { code: 'EAI_AGAIN' }) });

test('GitHub asset download retries DNS and interrupted body reads, preserving auth and digest checks', async () => {
  let calls = 0;
  const sleeps = [];
  const source = githubSource('RoyalArm001/smarttech-pm', 'test-token', {
    sleep: async ms => sleeps.push(ms),
    fetchImpl: async (url, options) => {
      calls++;
      assert.equal(options.headers.Authorization, 'Bearer test-token');
      assert.equal(url, 'https://api.github.com/repos/RoyalArm001/smarttech-pm/releases/assets/42');
      if (calls === 1) throw dnsError();
      if (calls === 2) return { ok: true, arrayBuffer: async () => { throw Object.assign(new Error('body reset'), { code: 'ECONNRESET' }); } };
      return new Response('verified later by inspect');
    },
  });
  assert.equal((await source.download(release)).toString(), 'verified later by inspect');
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [1000, 2000]);
});

test('exhausted DNS retries expose sanitized root cause and do not quarantine release', async () => {
  let calls = 0;
  const source = githubSource('RoyalArm001/smarttech-pm', '', {
    sleep: async () => {}, fetchImpl: async () => { calls++; throw dnsError(); },
  });
  await assert.rejects(source.latest(), error => {
    assert.match(error.message, /EAI_AGAIN.*attempts=3/);
    assert.doesNotMatch(error.message, /secret-token|private URL/);
    assert.equal(isReleaseQuarantined({ ...release, reason: error.message, phase: error.phase, retryable: error.retryable }, release), false);
    return true;
  });
  assert.equal(calls, 3);
});

test('HTTP transient errors retry, permanent HTTP and certificate failures fail closed', async () => {
  for (const status of [401, 403, 404, 429, 503]) {
    let calls = 0;
    const source = githubSource('RoyalArm001/smarttech-pm', '', {
      sleep: async () => {}, fetchImpl: async () => { calls++; return new Response('', { status }); },
    });
    await assert.rejects(source.latest(), new RegExp('HTTP ' + status));
    assert.equal(calls, [429, 503].includes(status) ? 3 : 1);
  }
  const cert = new TypeError('fetch failed', { cause: Object.assign(new Error('private cert'), { code: 'CERT_HAS_EXPIRED' }) });
  assert.equal(networkFailure(cert).retryable, false);
  let calls = 0;
  await assert.rejects(githubSource('RoyalArm001/smarttech-pm', '', {
    sleep: async () => {}, fetchImpl: async () => { calls++; throw cert; },
  }).latest(), /CERT_HAS_EXPIRED/);
  assert.equal(calls, 1);
});

test('only legacy bare fetch failures and explicitly transient downloads escape quarantine', () => {
  assert.equal(isReleaseQuarantined({ ...release, reason: 'fetch failed' }, release), false);
  for (const reason of ['CHECK constraint failed', 'Release SHA-256 mismatch', 'Migration checksum mismatch', 'Build failed']) {
    assert.equal(isReleaseQuarantined({ ...release, reason }, release), true);
  }
  assert.equal(isReleaseQuarantined({ ...release, reason: 'fetch failed', phase: 'migration' }, release), true);
  assert.equal(isReleaseQuarantined({ ...release, retryable: true, phase: 'backup' }, release), true);
  assert.equal(isReleaseQuarantined({ ...release, reason: 'failed' }, { ...release, digest: 'different' }), false);
});

test('GitHub Retry-After cooldown is respected without an unbounded worker sleep', async () => {
  let calls = 0;
  await assert.rejects(githubSource('RoyalArm001/smarttech-pm', '', {
    fetchImpl: async () => { calls++; return new Response('', { status: 429, headers: { 'Retry-After': '120' } }); },
    sleep: async () => assert.fail('must defer a long cooldown to the scheduler'),
  }).latest(), /HTTP 429.*attempts=1/);
  assert.equal(calls, 1);
  await assert.rejects(githubSource('RoyalArm001/smarttech-pm', '', {
    fetchImpl: async () => new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
    sleep: async () => assert.fail('must defer an exhausted API rate limit'),
  }).latest(), error => error.retryable === true && /HTTP 403.*attempts=1/.test(error.message));
});

test('Git worker compares release against active deployment instead of its newer repository version', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-worker-version-'));
  const ctx = installation(temp);
  const ops = openOperations(ctx.shared);
  t.after(() => { ops.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const id = randomUUID();
  fs.mkdirSync(path.join(ctx.releases, id));
  fs.writeFileSync(path.join(ctx.releases, id, 'version.json'), JSON.stringify({ version: '1.8.5' }));
  fs.writeFileSync(ctx.pointer, JSON.stringify({ current: id, previous: null }));
  const latest = { version, digest: release.digest };
  save(ops, 'latest', latest);
  assert.equal(installationStatus(ctx, ops).current, '1.8.5');
  assert.equal(installationStatus(ctx, ops).available, true);
  // Quarantine avoids invoking a real install; its message must still identify the old active release.
  save(ops, 'failedRelease', { ...latest, reason: 'CHECK constraint failed' });
  await runCpanelGitSync(ctx, { latest: async () => latest });
  assert.match(ops.prepare('SELECT step FROM jobs ORDER BY id DESC LIMIT 1').get().step, /карантин.*v1\.8\.5/);
});
