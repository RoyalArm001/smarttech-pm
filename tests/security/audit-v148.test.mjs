import '../helpers/isolated-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCpanelGitSync } from '../../lib/autoupdate.mjs';
import { installation } from '../../lib/deployment.mjs';
import { openOperations, statusOf, version } from '../../lib/operations.mjs';

test('cPanel sync without a release pointer does not reinstall the version that is already running', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttech-nopointer-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctx = installation(path.join(home, 'app'));
  let downloads = 0;
  const services = {
    repoDir: path.join(home, 'no-repo'),
    latest: async () => ({ version, digest: 'sha256:' + '0'.repeat(64), published: '2026-12-09T10:00:00Z' }),
    download: async () => { downloads++; throw new Error('download must not be called'); },
    health: async () => {},
  };

  await runCpanelGitSync(ctx, services, { actor: 'super_admin' });

  assert.equal(downloads, 0, 'the release that is already running must not be downloaded again');
  const ops = openOperations(ctx.shared);
  try {
    const st = statusOf(ops);
    assert.equal(st.available, false);
    assert.equal(st.history.filter(j => j.action === 'install').length, 0, 'no install job may be queued');
    assert.equal(st.history[0].state, 'done');
  } finally {
    ops.close();
  }
});
