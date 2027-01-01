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

test('Admin discovery recognizes a company MX alias but never treats arbitrary MX as a login server', async () => {
  const checked = [];
  const deps = {
    resolver: { ...resolver, resolveMx: async () => [{ exchange: 'MAIL.example.org.' }] },
    validate: async host => checked.push(host),
  };
  const result = await discoverMailServers('user@alias.test', settings, {}, deps);
  assert.equal(result.imapPort, 9993);
  assert.equal(result.smtpSecurity, 'starttls');
  assert.deepEqual(checked, ['mail.example.org']);
  deps.resolver.resolveMx = async () => [{ exchange: 'spam-filter.example.org' }];
  await assert.rejects(discoverMailServers('user@alias.test', settings, {}, deps), { status: 422 });
  assert.deepEqual(checked, ['mail.example.org']);
});

test('Admin can preview a provider without authorizing it or bypassing address validation', async () => {
  const preview = { resolver, suggestApproval: true, validate: async () => {} };
  const result = await discoverMailServers('user@gmail.com', settings, {}, preview);
  assert.deepEqual(result.needsApproval, ['imap.gmail.com', 'smtp.gmail.com']);
  assert.deepEqual(settings.allowedHosts, ['mail.example.org']);
  await assert.rejects(discoverMailServers('user@gmail.com', settings, {}, {
    ...preview, validate: async () => { throw new Error('blocked network'); },
  }), { status: 422 });
  const approved = await discoverMailServers('user@gmail.com', {
    ...settings, allowedHosts: [...settings.allowedHosts, ...result.needsApproval],
  }, {}, preview);
  assert.equal(approved.needsApproval, undefined);
  assert.equal(approved.smtpPort, 465);
});

test('An allowed server wins over unapproved suggestions and external redirects are ignored', async () => {
  const calls = [];
  const found = await discoverMailServers('user@other.test', {
    ...settings, allowedHosts: ['imap.other.test', 'smtp.other.test'],
  }, {}, {
    suggestApproval: true,
    resolver: { resolveSrv: async () => [{ priority: 0, port: 993, name: 'redirect.invalid.' }] },
    validate: async host => calls.push(host),
  });
  assert.deepEqual(calls.sort(), ['imap.other.test', 'smtp.other.test']);
  assert.equal(found.needsApproval, undefined);
});

test('Discovery supports CIS providers and cloud MX aliases without trusting arbitrary MX hosts', async () => {
  const checked = [];
  const yandex = await discoverMailServers('user@yandex.ru', settings, {}, {
    suggestApproval: true,
    resolver,
    validate: async host => checked.push(host),
  });
  assert.equal(yandex.imapHost, 'imap.yandex.ru');
  assert.equal(yandex.smtpHost, 'smtp.yandex.ru');
  assert.deepEqual(yandex.needsApproval, ['imap.yandex.ru', 'smtp.yandex.ru']);

  const workspace = await discoverMailServers('ceo@company.am', settings, {}, {
    suggestApproval: true,
    resolver: {
      resolveSrv: async () => [],
      resolveMx: async () => [{ exchange: 'aspmx.l.google.com.' }],
    },
    validate: async host => {
      if (host.endsWith('.company.am')) throw new Error('no local mail host');
    },
  });
  assert.equal(workspace.imapHost, 'imap.gmail.com');
  assert.equal(workspace.smtpHost, 'smtp.gmail.com');
  assert.deepEqual(workspace.needsApproval, ['imap.gmail.com', 'smtp.gmail.com']);

  await assert.rejects(discoverMailServers('ceo@company.am', settings, {}, {
    suggestApproval: true,
    resolver: {
      resolveSrv: async () => [],
      resolveMx: async () => [{ exchange: 'spam-filter.example.org.' }],
    },
    validate: async host => {
      if (host.endsWith('.company.am')) throw new Error('no local mail host');
    },
  }), { status: 422 });
});
