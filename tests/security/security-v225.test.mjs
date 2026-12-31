import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  BoundedRateLimiter,
  applySecurityHeaders,
  readRawBody,
  serveStaticFile,
} from '../../src/core/http.mjs';
import {
  assertSafeOutboundUrl,
  isPrivateOrReservedIp as isPrivateValidationIp,
} from '../../src/core/validation.mjs';
import { isPrivateOrReservedIp as isPrivateNetIp } from '../../src/integrations/integrations-net.mjs';
import { resolveAndValidatePushEndpoint } from '../../src/mail/web-push.mjs';
import { parseCookiesSimple } from '../../src/mcp/mcp-oauth.mjs';
import { canUserAccessFile } from '../../src/storage/storage.mjs';
import { PUBLIC_DIR } from '../../src/core/config.mjs';
import { checkMaintenanceBlocking } from '../../lib/maintenance.mjs';

test('v2.2.5 DDoS rate limiter evicts expired entries before active blocks and computes Retry-After', () => {
  const rl = new BoundedRateLimiter(5000, 1, 2);
  rl.check('attacker-1');
  assert.throws(
    () => rl.check('attacker-1'),
    err => err?.status === 429 && Number(err.retryAfterSec) >= 1
  );
  // Simulate an older expired entry in slot 2
  rl.buckets.set('stale-ip', { count: 1, start: Date.now() - 10_000 });
  // A flood from a fresh IP should evict stale-ip first, keeping attacker-1 blocked
  rl.check('random-ip-2');
  assert.equal(rl.buckets.has('stale-ip'), false);
  assert.equal(rl.buckets.has('attacker-1'), true);
  assert.throws(() => rl.check('attacker-1'), err => err?.status === 429);
});

test('v2.2.5 CORS allows PATCH on allowed origins and blocks http:// downgrade behind HTTPS proxy', () => {
  const cfg = {
    trustProxy: true,
    trustedProxies: new Set(['127.0.0.1']),
    trustCloudflare: false,
    corsOrigins: new Set(['https://bebest.am']),
    integrations: { google: { configured: false, pickerEnabled: false } },
    cookieSecure: true,
  };
  const makeRes = () => ({
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
  });

  const okRes = makeRes();
  const okReq = {
    headers: { origin: 'https://bebest.am', host: 'bebest.am', 'x-forwarded-proto': 'https' },
    socket: { remoteAddress: '127.0.0.1' },
  };
  assert.equal(applySecurityHeaders(cfg, okReq, okRes, '/api/tasks/1'), true);
  assert.match(okRes.headers['Access-Control-Allow-Methods'], /\bPATCH\b/);

  const downgradeRes = makeRes();
  const downgradeReq = {
    headers: { origin: 'http://bebest.am', host: 'bebest.am', 'x-forwarded-proto': 'https' },
    socket: { remoteAddress: '127.0.0.1' },
  };
  assert.equal(applySecurityHeaders(cfg, downgradeReq, downgradeRes, '/api/tasks/1'), false);
});

test('v2.2.5 SSRF validators block bracketed IPv6, NAT64, 6to4, Site-Local, CGNAT, and .localhost', () => {
  const blockedIps = [
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    '[::ffff:7f00:1]',
    '64:ff9b::127.0.0.1',
    '64:ff9b:1::1',
    'fec0::1',
    '2002:7f00:1::1',
    '2001::1',
    'fe80::1ff:fe23:4567:890a',
    '100.64.0.1',
  ];
  for (const ip of blockedIps) {
    assert.equal(isPrivateValidationIp(ip), true, `validation.mjs must block ${ip}`);
    assert.equal(isPrivateNetIp(ip), true, `integrations-net.mjs must block ${ip}`);
  }
  assert.equal(isPrivateValidationIp('2606:4700:4700::1111'), false);
  assert.equal(isPrivateNetIp('2606:4700:4700::1111'), false);

  assert.throws(() => assertSafeOutboundUrl('https://sub.localhost/hook'), /Внутренние|localhost/i);
  assert.throws(() => assertSafeOutboundUrl('https://[::1]/hook'), /Приватные|SSRF/i);
});

test('v2.2.5 Web Push endpoint validator enforces HTTPS and rejects internal/loopback hosts', async () => {
  const cfg = { isTest: false };
  await assert.rejects(() => resolveAndValidatePushEndpoint(cfg, 'http://push.example/sub'), { status: 400 });
  await assert.rejects(() => resolveAndValidatePushEndpoint(cfg, 'https://127.0.0.1/sub'), { status: 400 });
  await assert.rejects(() => resolveAndValidatePushEndpoint(cfg, 'https://[::1]/sub'), { status: 400 });
});

test('v2.2.5 OAuth parseCookiesSimple handles malformed encoding safely without prototype pollution', () => {
  const parsed = parseCookiesSimple('__proto__=polluted; constructor=bad; broken=%E0%A4%A; ok=val%201');
  assert.equal(Object.getPrototypeOf(parsed), null);
  assert.equal(parsed.ok, 'val 1');
  assert.equal(parsed.__proto__, undefined);
  assert.equal(({}).polluted, undefined);
});

test('v2.2.5 internal_note support attachments stay restricted to super_admin in canUserAccessFile', () => {
  const file = { id: 99, ownerId: 1, taskId: null, status: 'active' };
  const db = {
    get(sql) {
      if (sql.includes("m.message_type = 'internal_note'")) return { messageType: 'internal_note' };
      if (sql.includes('FROM support_request_attachments')) return { employeeId: 20 };
      return undefined;
    },
    all: () => [],
  };
  assert.equal(canUserAccessFile(db, { id: 20, access: 'employee' }, file), false);
  assert.equal(canUserAccessFile(db, { id: 21, access: 'admin' }, file), false);
  assert.equal(canUserAccessFile(db, { id: 22, access: 'super_admin' }, file), true);
  assert.equal(canUserAccessFile(db, { id: 1, access: 'admin' }, file), true);
});

test('v2.2.5 readRawBody rejects spoofed Content-Length > maxBytes immediately', async () => {
  let destroyed = false;
  const fakeReq = new Readable({ read() {} });
  fakeReq.headers = { 'content-length': String(10 * 1024 * 1024) };
  fakeReq.destroy = () => { destroyed = true; };
  await assert.rejects(() => readRawBody(fakeReq, 1024, 5000), err => err?.status === 413);
  assert.equal(destroyed, true);
});

test('v2.2.5 static server serves organized preview/worker/vendor/svg assets cleanly and read-only maintenance probe handles absent DB', () => {
  assert.deepEqual(checkMaintenanceBlocking(path.join(PUBLIC_DIR, '__nonexistent_shared__')), { active: false });

  for (const urlPath of [
    '/file-preview.js',
    '/office-preview-worker.js',
    '/sheetjs.js',
    '/pdfjs.js',
    '/pdfjs-worker.js',
    '/avatar-female.svg',
    '/bg-ararat-dawn.svg',
  ]) {
    let status = 0;
    let bodyLen = 0;
    serveStaticFile(
      { publicDir: PUBLIC_DIR, setupMode: false, setupLocked: true, appVersion: '2.2.5', webBuildId: 'v225test' },
      { method: 'GET' },
      { writeHead(s) { status = s; }, end(b) { bodyLen = b ? b.length : 0; } },
      new URL('https://bebest.am' + urlPath)
    );
    assert.equal(status, 200, `${urlPath} must return 200`);
    assert.ok(bodyLen > 0, `${urlPath} must be non-empty`);
  }

  // .htaccess context safety: server-config-only directives must not appear uncommented in deploy/cpanel-security.htaccess
  const htaccess = fs.readFileSync(path.resolve('deploy/cpanel-security.htaccess'), 'utf8');
  const activeLines = htaccess.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  for (const dir of activeLines) {
    assert.doesNotMatch(dir, /^(?:LimitRequestFields|LimitRequestFieldSize|RequestReadTimeout)\b/i);
  }
});
