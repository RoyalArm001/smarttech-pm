import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isLoopbackHost } from '../core/config.mjs';
import { HttpError } from '../core/validation.mjs';

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const CIRCUIT_THRESHOLD = 4;
const CIRCUIT_COOLDOWN_MS = 25_000;
const MAX_CIRCUIT_ENTRIES = 128;

function expandIpv6Hextets(addr) {
  const clean = String(addr || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  let work = clean;
  if (work.includes('.')) {
    const lastColon = work.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4Part = work.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const [o1, o2, o3, o4] = v4Part.split('.').map(Number);
    work = `${work.slice(0, lastColon + 1)}${((o1 << 8) | o2).toString(16)}:${((o3 << 8) | o4).toString(16)}`;
  }
  const halves = work.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const all = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (all.length !== 8) return null;
  const nums = all.map(h => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  return nums.some(Number.isNaN) ? null : nums;
}

export function isPrivateOrReservedIp(ip) {
  const s = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(s);
  if (!family) return true;
  if (family === 4) {
    const [a, b, c] = s.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC 6598
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
    if (a === 192 && b === 168) return true; // RFC 1918
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmark RFC 2544
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  const h = expandIpv6Hextets(s);
  if (!h) return true;
  const zeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  if (zeroPrefix && (h[5] === 0 || h[5] === 0xffff)) {
    const embeddedV4 = `${h[6] >> 8}.${h[6] & 0xff}.${h[7] >> 8}.${h[7] & 0xff}`;
    if (h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
    if (h[5] === 0xffff) return isPrivateOrReservedIp(embeddedV4);
    return isPrivateOrReservedIp(embeddedV4) || h[6] !== 0 || h[7] > 1;
  }
  if ((h[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((h[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((h[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // discard 100::/64
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return true; // NAT64 64:ff9b::/96
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true; // NAT64 local 64:ff9b:1::/48
  if (h[0] === 0x2002) return true; // 6to4
  if (h[0] === 0x2001 && h[1] === 0x0000) return true; // Teredo
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
  return false;
}

export function allowLocalIntegrations(cfg) {
  return Boolean(cfg?.isTest && cfg?.integrations?.allowLocalInTest);
}

/**
 * Validates and parses an outbound integration URL against SSRF rules.
 * Strips trailing slash only when `asBaseUrl` is true.
 */
export function validateIntegrationUrl(rawUrl, cfg, { allowedHosts = null, asBaseUrl = false, allowTestLoopback = false } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new HttpError(400, 'Некорректный адрес внешнего сервера', 'INVALID_URL');
  }
  if (u.username || u.password) {
    throw new HttpError(400, 'Учётные данные внутри URL запрещены', 'INVALID_URL');
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const localAllowed = (allowLocalIntegrations(cfg) || Boolean(allowTestLoopback && cfg?.isTest)) && isLoopbackHost(host);
  if (u.protocol !== 'https:' && !(localAllowed && u.protocol === 'http:')) {
    throw new HttpError(400, 'Для подключения разрешён только протокол HTTPS', 'SSRF_BLOCKED');
  }
  if (!localAllowed) {
    if (
      host === 'localhost'
      || host.endsWith('.localhost')
      || host.endsWith('.local')
      || host.endsWith('.internal')
      || host === 'metadata.google.internal'
    ) {
      throw new HttpError(400, 'Локальные и внутренние адреса запрещены (SSRF)', 'SSRF_BLOCKED');
    }
    if (net.isIP(host) && isPrivateOrReservedIp(host)) {
      throw new HttpError(400, 'Приватные и зарезервированные IP-адреса запрещены (SSRF)', 'SSRF_BLOCKED');
    }
  }
  if (allowedHosts && allowedHosts.size > 0 && !allowedHosts.has(host)) {
    throw new HttpError(400, `Сервер «${host}» не разрешён администратором`, 'HOST_NOT_ALLOWED');
  }
  if (asBaseUrl) {
    if (u.search || u.hash) {
      throw new HttpError(400, 'Адрес сервера не должен содержать параметры запроса или фрагмент', 'INVALID_URL');
    }
    const cleanPath = u.pathname.replace(/\/+$/, '');
    return { url: new URL(u.origin + cleanPath), normalized: u.origin + cleanPath, origin: u.origin, host };
  }
  return { url: u, normalized: u.toString(), origin: u.origin, host };
}

export async function resolvePinned(hostname, cfg, { allowTestLoopback = false } = {}) {
  const cleanHost = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const localAllowed = (allowLocalIntegrations(cfg) || Boolean(allowTestLoopback && cfg?.isTest)) && isLoopbackHost(cleanHost);
  const ipFamily = net.isIP(cleanHost);
  if (ipFamily) {
    if (!localAllowed && isPrivateOrReservedIp(cleanHost)) {
      throw new HttpError(400, 'Приватные и зарезервированные IP-адреса запрещены (SSRF)', 'SSRF_BLOCKED');
    }
    return { address: cleanHost, family: ipFamily };
  }
  let records;
  try {
    records = await dns.lookup(cleanHost, { all: true, verbatim: true });
  } catch {
    throw new HttpError(502, 'Не удалось разрешить DNS-имя внешнего сервера', 'UPSTREAM_DNS_ERROR');
  }
  if (!Array.isArray(records) || !records.length) {
    throw new HttpError(502, 'DNS-записи внешнего сервера не найдены', 'UPSTREAM_DNS_ERROR');
  }
  for (const rec of records) {
    if (!localAllowed && isPrivateOrReservedIp(rec.address)) {
      throw new HttpError(400, 'Адрес внешнего сервера указывает на приватную сеть (SSRF)', 'SSRF_BLOCKED');
    }
  }
  return { address: records[0].address, family: records[0].family };
}

class CircuitBreakerRegistry {
  constructor() {
    this.map = new Map();
  }

  getState(key) {
    const entry = this.map.get(key);
    if (!entry) return { open: false, openUntil: 0, retryAfterSec: 0, failures: 0 };
    const now = Date.now();
    if (entry.openUntil && now < entry.openUntil) {
      return {
        open: true,
        openUntil: entry.openUntil,
        retryAfterSec: Math.max(1, Math.ceil((entry.openUntil - now) / 1000)),
        failures: entry.failures,
      };
    }
    if (entry.openUntil && now >= entry.openUntil) {
      this.map.delete(key);
      return { open: false, openUntil: 0, retryAfterSec: 0, failures: 0 };
    }
    return { open: false, openUntil: 0, retryAfterSec: 0, failures: entry.failures };
  }

  assertClosed(key) {
    const st = this.getState(key);
    if (st.open) {
      const err = new HttpError(503, 'Внешний сервис временно недоступен. Повторите позже.', 'UPSTREAM_CIRCUIT_OPEN');
      err.retryAfterSec = st.retryAfterSec;
      throw err;
    }
  }

  recordSuccess(key) {
    this.map.delete(key);
  }

  recordFailure(key) {
    if (this.map.size >= MAX_CIRCUIT_ENTRIES && !this.map.has(key)) {
      this.map.delete(this.map.keys().next().value);
    }
    const prev = this.map.get(key) || { failures: 0, openUntil: 0 };
    prev.failures += 1;
    if (prev.failures >= CIRCUIT_THRESHOLD) {
      prev.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
    }
    this.map.set(key, prev);
  }

  clear() {
    this.map.clear();
  }
}

export const upstreamBreakers = new CircuitBreakerRegistry();

const DEFAULT_MAX_INTERACTIVE_PER_HOST = 3;
const DEFAULT_MAX_BACKGROUND_PER_HOST = 1;
const DEFAULT_RATE_LIMIT_BASE_SEC = 5;
const DEFAULT_RATE_LIMIT_MAX_SEC = 300;
const MAX_SCHEDULER_HOSTS = 128;

/**
 * Centralized per-host outbound request scheduler:
 * - Enforces bounded per-host concurrency (interactive vs background).
 * - Strictly prioritizes interactive employee requests ahead of background monitoring.
 * - Shares HTTP 429 / Retry-After cooldown with exponential backoff + jitter across all employees
 *   targeting the same upstream host.
 * - Immediately suspends queued background requests when rate limiting or circuit-breaker cooldown triggers.
 */
class HostRequestScheduler {
  constructor() {
    this.hosts = new Map();
  }

  _getHost(origin) {
    let st = this.hosts.get(origin);
    if (!st) {
      if (this.hosts.size >= MAX_SCHEDULER_HOSTS) {
        for (const [k, v] of this.hosts.entries()) {
          if (v.activeInteractive === 0 && v.activeBackground === 0 && v.interactiveQueue.length === 0 && v.backgroundQueue.length === 0) {
            this.hosts.delete(k);
            break;
          }
        }
      }
      st = {
        activeInteractive: 0,
        activeBackground: 0,
        interactiveQueue: [],
        backgroundQueue: [],
        rateLimitedUntil: 0,
        rateLimitHits: 0,
      };
      this.hosts.set(origin, st);
    }
    return st;
  }

  getHostCooldownState(origin, { priority = 'background' } = {}) {
    const now = Date.now();
    const st = this.hosts.get(origin);
    const cb = upstreamBreakers.getState(origin);
    const bgCb = priority === 'background' ? upstreamBreakers.getState(`bg:${origin}`) : { open: false, openUntil: 0, retryAfterSec: 0 };
    const effectiveCb = (cb.open && (!bgCb.open || cb.openUntil >= bgCb.openUntil)) ? cb : bgCb;
    const rateLimited = Boolean(st && st.rateLimitedUntil > now);
    const rateRetrySec = rateLimited ? Math.max(1, Math.ceil((st.rateLimitedUntil - now) / 1000)) : 0;

    if (rateLimited && (!effectiveCb.open || st.rateLimitedUntil >= effectiveCb.openUntil)) {
      return {
        coolingDown: true,
        reason: 'rate_limit',
        retryAfterSec: rateRetrySec,
        untilMs: st.rateLimitedUntil,
        rateLimitHits: st.rateLimitHits,
        activeInteractive: st.activeInteractive,
        activeBackground: st.activeBackground,
      };
    }
    if (effectiveCb.open) {
      return {
        coolingDown: true,
        reason: 'circuit_open',
        retryAfterSec: effectiveCb.retryAfterSec,
        untilMs: effectiveCb.openUntil,
        rateLimitHits: st?.rateLimitHits || 0,
        activeInteractive: st?.activeInteractive || 0,
        activeBackground: st?.activeBackground || 0,
      };
    }
    return {
      coolingDown: false,
      reason: '',
      retryAfterSec: 0,
      untilMs: 0,
      rateLimitHits: st?.rateLimitHits || 0,
      activeInteractive: st?.activeInteractive || 0,
      activeBackground: st?.activeBackground || 0,
    };
  }

  isHostCoolingDown(origin, opts = {}) {
    return this.getHostCooldownState(origin, opts).coolingDown;
  }

  recordRateLimit(origin, retryAfterSec = 0, {
    baseBackoffSec = DEFAULT_RATE_LIMIT_BASE_SEC,
    maxBackoffSec = DEFAULT_RATE_LIMIT_MAX_SEC,
    jitterRatio = 0.2,
  } = {}) {
    const st = this._getHost(origin);
    st.rateLimitHits = Math.min(10, st.rateLimitHits + 1);
    const expSec = Math.min(maxBackoffSec, baseBackoffSec * Math.pow(2, Math.max(0, st.rateLimitHits - 1)));
    const headerSec = Number.isFinite(Number(retryAfterSec)) && Number(retryAfterSec) > 0
      ? Math.min(maxBackoffSec, Math.ceil(Number(retryAfterSec)))
      : 0;
    const effectiveBaseSec = Math.max(headerSec, expSec);
    const jitterMs = jitterRatio > 0 ? Math.floor(Math.random() * effectiveBaseSec * 1000 * jitterRatio) : 0;
    const delayMs = Math.min(maxBackoffSec * 1000, effectiveBaseSec * 1000 + jitterMs);
    const until = Date.now() + delayMs;
    if (until > st.rateLimitedUntil) {
      st.rateLimitedUntil = until;
    }
    const finalRetrySec = Math.max(1, Math.ceil((st.rateLimitedUntil - Date.now()) / 1000));
    // Immediately suspend all queued background monitoring requests for this host.
    while (st.backgroundQueue.length > 0) {
      const waiter = st.backgroundQueue.shift();
      const err = new HttpError(429, 'Nextcloud ограничил частоту запросов. Повторите позже.', 'UPSTREAM_RATE_LIMIT');
      err.retryAfterSec = finalRetrySec;
      waiter.reject(err);
    }
    return { retryAfterSec: finalRetrySec, untilMs: st.rateLimitedUntil, hits: st.rateLimitHits };
  }

  recordHostSuccess(origin) {
    const st = this.hosts.get(origin);
    if (!st) return;
    st.rateLimitHits = 0;
    if (st.rateLimitedUntil && Date.now() >= st.rateLimitedUntil) {
      st.rateLimitedUntil = 0;
    }
  }

  suspendBackgroundForCircuit(origin, retryAfterSec = 25) {
    const st = this.hosts.get(origin);
    if (!st) return;
    while (st.backgroundQueue.length > 0) {
      const waiter = st.backgroundQueue.shift();
      const err = new HttpError(503, 'Внешний сервис временно недоступен. Повторите позже.', 'UPSTREAM_CIRCUIT_OPEN');
      err.retryAfterSec = Math.max(1, retryAfterSec);
      waiter.reject(err);
    }
  }

  _drain(origin) {
    const st = this.hosts.get(origin);
    if (!st) return;
    // Always prioritize interactive requests ahead of background monitoring.
    while (st.interactiveQueue.length > 0) {
      const next = st.interactiveQueue[0];
      if (st.activeInteractive >= next.maxInteractive) break;
      st.interactiveQueue.shift();
      const cooldown = this.getHostCooldownState(origin, { priority: 'interactive' });
      if (cooldown.coolingDown && cooldown.reason === 'rate_limit') {
        const err = new HttpError(429, 'Nextcloud ограничил частоту запросов. Повторите позже.', 'UPSTREAM_RATE_LIMIT');
        err.retryAfterSec = cooldown.retryAfterSec;
        next.reject(err);
        continue;
      }
      st.activeInteractive += 1;
      next.resolve(this._makeReleaser(origin, 'interactive'));
    }
    // Background requests only proceed when no interactive requests are waiting and host is not cooling down.
    while (st.backgroundQueue.length > 0 && st.interactiveQueue.length === 0) {
      const next = st.backgroundQueue[0];
      if (st.activeBackground >= next.maxBackground) break;
      st.backgroundQueue.shift();
      const cooldown = this.getHostCooldownState(origin, { priority: 'interactive' });
      if (cooldown.coolingDown) {
        const err = cooldown.reason === 'rate_limit'
          ? new HttpError(429, 'Nextcloud ограничил частоту запросов. Повторите позже.', 'UPSTREAM_RATE_LIMIT')
          : new HttpError(503, 'Внешний сервис временно недоступен. Повторите позже.', 'UPSTREAM_CIRCUIT_OPEN');
        err.retryAfterSec = cooldown.retryAfterSec;
        next.reject(err);
        continue;
      }
      st.activeBackground += 1;
      next.resolve(this._makeReleaser(origin, 'background'));
    }
  }

  _makeReleaser(origin, priority) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const st = this.hosts.get(origin);
      if (!st) return;
      if (priority === 'background') st.activeBackground = Math.max(0, st.activeBackground - 1);
      else st.activeInteractive = Math.max(0, st.activeInteractive - 1);
      this._drain(origin);
    };
  }

  acquire(origin, {
    priority = 'interactive',
    maxInteractive = DEFAULT_MAX_INTERACTIVE_PER_HOST,
    maxBackground = DEFAULT_MAX_BACKGROUND_PER_HOST,
  } = {}) {
    const isBg = priority === 'background';
    const cooldown = this.getHostCooldownState(origin, { priority: isBg ? 'background' : 'interactive' });
    if (cooldown.coolingDown) {
      if (cooldown.reason === 'rate_limit') {
        const err = new HttpError(429, 'Nextcloud ограничил частоту запросов. Повторите позже.', 'UPSTREAM_RATE_LIMIT');
        err.retryAfterSec = cooldown.retryAfterSec;
        return Promise.reject(err);
      }
      if (isBg) {
        const err = new HttpError(503, 'Внешний сервис временно недоступен. Повторите позже.', 'UPSTREAM_CIRCUIT_OPEN');
        err.retryAfterSec = cooldown.retryAfterSec;
        return Promise.reject(err);
      }
    }

    const st = this._getHost(origin);
    const maxI = Math.max(1, Number(maxInteractive) || DEFAULT_MAX_INTERACTIVE_PER_HOST);
    const maxB = Math.max(1, Number(maxBackground) || DEFAULT_MAX_BACKGROUND_PER_HOST);

    if (!isBg && st.activeInteractive < maxI) {
      st.activeInteractive += 1;
      return Promise.resolve(this._makeReleaser(origin, 'interactive'));
    }
    if (isBg && st.activeBackground < maxB && st.interactiveQueue.length === 0) {
      st.activeBackground += 1;
      return Promise.resolve(this._makeReleaser(origin, 'background'));
    }

    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, maxInteractive: maxI, maxBackground: maxB };
      if (isBg) st.backgroundQueue.push(waiter);
      else st.interactiveQueue.push(waiter);
    });
  }

  clear() {
    for (const st of this.hosts.values()) {
      for (const w of [...st.interactiveQueue, ...st.backgroundQueue]) {
        w.reject(new HttpError(503, 'Запрос к внешнему серверу отменён', 'UPSTREAM_ABORTED'));
      }
    }
    this.hosts.clear();
  }
}

export const upstreamHostScheduler = new HostRequestScheduler();

function parseRetryAfter(raw) {
  if (!raw) return 0;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.min(300, Math.ceil(n));
  const ts = Date.parse(String(raw));
  if (!Number.isNaN(ts) && ts > Date.now()) return Math.min(300, Math.ceil((ts - Date.now()) / 1000));
  return 0;
}

function sendSingleRequest(u, pinned, { method, headers, body, timeoutMs, stream, maxBytes }) {
  return new Promise((resolve, reject) => {
    const transport = u.protocol === 'https:' ? https : http;
    const reqOpts = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers,
      timeout: timeoutMs,
      lookup: (_host, opts, cb) => {
        if (typeof opts === 'function') return opts(null, pinned.address, pinned.family);
        if (opts && opts.all) return cb(null, [{ address: pinned.address, family: pinned.family }]);
        return cb(null, pinned.address, pinned.family);
      },
    };
    if (u.protocol === 'https:') {
      reqOpts.servername = u.hostname;
      reqOpts.rejectUnauthorized = true;
      reqOpts.minVersion = 'TLSv1.2';
    }
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = transport.request(reqOpts, res => {
      const status = res.statusCode || 0;
      const respHeaders = res.headers || {};
      if (status >= 300 && status < 400 && respHeaders.location) {
        res.resume();
        settled = true;
        return resolve({ redirect: String(respHeaders.location), status, headers: respHeaders });
      }
      if (stream) {
        settled = true;
        return resolve({
          status,
          headers: respHeaders,
          stream: res,
          destroy: () => {
            try { res.destroy(); } catch { /* ignore */ }
            try { req.destroy(); } catch { /* ignore */ }
          },
          finalUrl: u.toString(),
        });
      }
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          res.destroy();
          req.destroy();
          return fail(new HttpError(502, 'Ответ внешнего сервера превышает допустимый размер', 'UPSTREAM_TOO_LARGE'));
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({
          status,
          headers: respHeaders,
          body: Buffer.concat(chunks),
          finalUrl: u.toString(),
        });
      });
      res.on('error', () => fail(new HttpError(502, 'Соединение с внешним сервером прервано', 'UPSTREAM_ERROR')));
    });
    req.on('timeout', () => {
      req.destroy();
      fail(new HttpError(504, 'Внешний сервис не ответил вовремя', 'UPSTREAM_TIMEOUT'));
    });
    req.on('error', () => {
      fail(new HttpError(502, 'Не удалось подключиться к внешнему сервису', 'UPSTREAM_UNREACHABLE'));
    });
    if (body !== undefined && body !== null) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Performs an SSRF-protected, DNS-pinned outbound request with redirect re-validation,
 * body size cap (or streaming mode), strict TLS verification, and circuit breaking.
 */
export async function safeOutboundRequest(rawUrl, cfg, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  allowedHosts = null,
  stream = false,
  skipCircuit = false,
  priority = 'interactive',
  maxRedirects = MAX_REDIRECTS,
  allowTestLoopback = false,
} = {}) {
  let currentUrl = rawUrl;
  let currentMethod = String(method || 'GET').toUpperCase();
  let currentBody = body;
  let currentHeaders = { ...headers };
  const initial = validateIntegrationUrl(rawUrl, cfg, { allowedHosts, allowTestLoopback });
  const breakerKey = initial.origin;
  const isBg = priority === 'background';
  const activeBreakerKey = isBg ? `bg:${breakerKey}` : breakerKey;
  if (!skipCircuit) {
    upstreamBreakers.assertClosed(breakerKey);
    if (isBg) upstreamBreakers.assertClosed(activeBreakerKey);
  }

  const releaseSlot = await upstreamHostScheduler.acquire(breakerKey, {
    priority,
    maxInteractive: cfg?.integrations?.hostMaxInteractiveConcurrency,
    maxBackground: cfg?.integrations?.hostMaxBackgroundConcurrency,
  });
  let handoffStreamRelease = false;

  try {
    if (!skipCircuit) {
      upstreamBreakers.assertClosed(breakerKey);
      if (isBg) upstreamBreakers.assertClosed(activeBreakerKey);
    }
    let prevOrigin = initial.origin;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const checked = hop === 0 ? initial : validateIntegrationUrl(currentUrl, cfg, { allowedHosts, allowTestLoopback });
      if (hop > 0 && checked.origin !== prevOrigin) {
        // Never leak Authorization or Cookie credentials across origin boundaries.
        for (const k of Object.keys(currentHeaders)) {
          const low = k.toLowerCase();
          if (low === 'authorization' || low === 'cookie') delete currentHeaders[k];
        }
      }
      const pinned = await resolvePinned(checked.host, cfg, { allowTestLoopback });
      const res = await sendSingleRequest(checked.url, pinned, {
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        timeoutMs,
        stream,
        maxBytes,
      });
      if (res.redirect) {
        if (hop === maxRedirects) {
          throw new HttpError(502, 'Слишком много перенаправлений внешнего сервера', 'UPSTREAM_REDIRECT_LIMIT');
        }
        prevOrigin = checked.origin;
        currentUrl = new URL(res.redirect, checked.url).toString();
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET';
          currentBody = null;
          for (const k of Object.keys(currentHeaders)) {
            if (k.toLowerCase() === 'content-length' || k.toLowerCase() === 'content-type') delete currentHeaders[k];
          }
        }
        continue;
      }
      res.retryAfterSec = res.status === 429 ? parseRetryAfter(res.headers['retry-after']) : 0;
      if (res.status === 429) {
        const rl = upstreamHostScheduler.recordRateLimit(breakerKey, res.retryAfterSec, {
          baseBackoffSec: cfg?.integrations?.rateLimitBaseBackoffSec ?? DEFAULT_RATE_LIMIT_BASE_SEC,
          jitterRatio: cfg?.integrations?.rateLimitJitterRatio ?? 0.2,
        });
        res.retryAfterSec = rl.retryAfterSec;
      } else if (res.status === 502 || res.status === 503 || res.status === 504) {
        if (!skipCircuit) {
          upstreamBreakers.recordFailure(activeBreakerKey);
          const cbState = upstreamBreakers.getState(activeBreakerKey);
          if (cbState.open) upstreamHostScheduler.suspendBackgroundForCircuit(breakerKey, cbState.retryAfterSec);
        }
      } else if (res.status >= 500) {
        if (!skipCircuit) {
          upstreamBreakers.recordFailure(activeBreakerKey);
        }
      } else {
        if (!skipCircuit) {
          upstreamBreakers.recordSuccess(breakerKey);
          upstreamBreakers.recordSuccess(`bg:${breakerKey}`);
        }
        upstreamHostScheduler.recordHostSuccess(breakerKey);
      }
      if (stream && res.stream) {
        handoffStreamRelease = true;
        const origDestroy = res.destroy;
        const onDone = () => releaseSlot();
        res.stream.once('end', onDone);
        res.stream.once('close', onDone);
        res.stream.once('error', onDone);
        res.destroy = () => {
          onDone();
          origDestroy();
        };
      }
      return res;
    }
    throw new HttpError(502, 'Не удалось выполнить запрос к внешнему серверу', 'UPSTREAM_ERROR');
  } catch (err) {
    if (
      !skipCircuit
      && err instanceof HttpError
      && ['UPSTREAM_TIMEOUT', 'UPSTREAM_UNREACHABLE', 'UPSTREAM_DNS_ERROR'].includes(err.code)
    ) {
      upstreamBreakers.recordFailure(activeBreakerKey);
      const cbState = upstreamBreakers.getState(activeBreakerKey);
      if (cbState.open) upstreamHostScheduler.suspendBackgroundForCircuit(breakerKey, cbState.retryAfterSec);
    }
    throw err;
  } finally {
    if (!handoffStreamRelease) releaseSlot();
  }
}

export class TtlLruCache {
  constructor(maxEntries = 100, defaultTtlMs = 10_000) {
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.map.delete(key);
      return undefined;
    }
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlMs = this.defaultTtlMs) {
    if (this.map.has(key)) this.map.delete(key);
    while (this.map.size >= this.maxEntries) {
      this.map.delete(this.map.keys().next().value);
    }
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
    return value;
  }

  deletePrefix(prefix) {
    for (const k of this.map.keys()) {
      if (k.startsWith(prefix)) this.map.delete(k);
    }
  }

  clear() {
    this.map.clear();
  }
}

export class SingleFlight {
  constructor() {
    this.inflight = new Map();
  }

  run(key, fn) {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this.inflight.get(key) === promise) this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }
}

export class UserRateLimiter {
  constructor(windowMs, maxRequests, maxEntries = 2_000) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.maxEntries = maxEntries;
    this.buckets = new Map();
  }

  check(key) {
    const now = Date.now();
    let entry = this.buckets.get(key);
    if (!entry || now - entry.start >= this.windowMs) {
      if (this.buckets.size >= this.maxEntries) {
        this.buckets.delete(this.buckets.keys().next().value);
      }
      this.buckets.set(key, { count: 1, start: now });
      return;
    }
    entry.count += 1;
    if (entry.count > this.maxRequests) {
      const retrySec = Math.max(1, Math.ceil((entry.start + this.windowMs - now) / 1000));
      const err = new HttpError(429, `Слишком много запросов к интеграции. Повторите через ${retrySec} сек.`, 'RATE_LIMIT');
      err.retryAfterSec = retrySec;
      throw err;
    }
  }
}

export function sanitizeContentDispositionFilename(name) {
  const base = String(name || 'file').replace(/[/\\:\0\r\n]+/g, '_').trim().slice(0, 180) || 'file';
  const ascii = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(base).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
