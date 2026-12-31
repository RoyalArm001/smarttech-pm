import '../helpers/isolated-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverMailServers } from '../../src/webmail/webmail-discovery.mjs';

const settings = {
  imapHost: 'mail.example.org', imapPort: 9993, imapSecurity: 'tls',
  smtpHost: 'mail.example.org', smtpPort: 587, smtpSecurity: 'starttls',
  allowedHosts: ['mail.example.org'], allowCustomHost: false,
};
const resolver = { resolveSrv: async () => [] };

test('Discovery preserves company settings and only resolves hosts once', async () => {
  const calls = [];
  const result = await discoverMailServers('user@EXAMPLE.org', settings, {}, {
    resolver, validate: async name => calls.push(name),
  });
  const { allowedHosts, allowCustomHost, ...expected } = settings;
  assert.deepEqual(result, expected);
  assert.deepEqual(calls, ['mail.example.org']);
});

test('Discovery honors host policy, rejects invalid email and never contacts disallowed providers', async () => {
  let checked = 0;
  const deps = { resolver, validate: async () => { checked++; } };
  await assert.rejects(discoverMailServers('example', settings, {}, deps), { status: 400 });
  await assert.rejects(discoverMailServers('user@gmail.com', settings, {}, deps), { status: 422 });
  assert.equal(checked, 0);
  const result = await discoverMailServers('user@gmail.com', { ...settings, allowCustomHost: true }, {}, deps);
  assert.equal(result.imapHost, 'imap.gmail.com');
  assert.equal(result.smtpHost, 'smtp.gmail.com');
});

test('Discovery uses eligible SRV records, ignores off-domain redirects and falls back to validated hostnames', async () => {
  const hosts = [];
  const result = await discoverMailServers('user@other.test', { ...settings, allowCustomHost: true }, {}, {
    resolver: { resolveSrv: async name => {
      if (name.startsWith('_imaps.')) return [{ name: 'unexpected.example', port: 993 }];
      if (name.startsWith('_submission.')) return [{ name: 'out.other.test.', port: 587 }];
      return [];
    } },
    validate: async host => {
      hosts.push(host);
      if (host === 'mail.other.test') throw new Error('unavailable');
    },
  });
  assert.ok(!hosts.includes('unexpected.example'));
  assert.equal(result.imapHost, 'imap.other.test');
  assert.equal(result.smtpHost, 'out.other.test');
  assert.equal(result.smtpSecurity, 'starttls');
  assert.equal(result.smtpPort, 587);
  await assert.rejects(discoverMailServers('user@other.test', { ...settings, allowCustomHost: true }, {}, {
    resolver, validate: async () => { throw new Error('blocked'); },
  }), { status: 422 });
});
