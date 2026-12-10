import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isLoopbackHost } from './config.mjs';
import { HttpError } from './validation.mjs';

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const CIRCUIT_THRESHOLD = 4;
const CIRCUIT_COOLDOWN_MS = 25_000;
const MAX_CIRCUIT_ENTRIES = 128;

export function isPrivateOrReservedIp(ip) {
  let s = String(ip || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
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
  if (s.startsWith('::ffff:')) {
    const mapped = s.slice(7);
    if (net.isIPv4(mapped)) return isPrivateOrReservedIp(mapped);
    // Hex-encoded IPv4-mapped form e.g. ::ffff:7f00:1
    const m = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (m) {
      const hi = parseInt(m[1], 16);
      const lo = parseInt(m[2], 16);
      return isPrivateOrReservedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return true;
  }
  if (s === '::' || s === '::1') return true;
  if (s.startsWith('fc') || s.startsWith('fd')) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(s)) return true; // link-local fe80::/10
  if (s.startsWith('ff')) return true; // multicast
  if (s.startsWith('2001:db8:') || s.startsWith('2001:0db8:')) return true; // documentation
  return false;
}

export function allowLocalIntegrations(cfg) {
  return Boolean(cfg?.isTest && cfg?.integrations?.allowLocalInTest);
}

/**
 * Validates and parses an outbound integration URL against SSRF rules.
 * Strips trailing slash only when `asBaseUrl` is true.
 */
export function validateIntegrationUrl(rawUrl, cfg, { allowedHosts = null, asBaseUrl = false } = {}) {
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
  const localAllowed = allowLocalIntegrations(cfg) && isLoopbackHost(host);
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

async function resolvePinned(hostname, cfg) {
  const cleanHost = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const localAllowed = allowLocalIntegrations(cfg) && isLoopbackHost(cleanHost);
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

  assertClosed(key) {
    const entry = this.map.get(key);
    if (!entry) return;
    if (entry.openUntil && Date.now() < entry.openUntil) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.openUntil - Date.now()) / 1000));
      const err = new HttpError(503, 'Внешний сервис временно недоступен. Повторите позже.', 'UPSTREAM_CIRCUIT_OPEN');
      err.retryAfterSec = retryAfterSec;
      throw err;
    }
    if (entry.openUntil && Date.now() >= entry.openUntil) {
      this.map.delete(key);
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
} = {}) {
  let currentUrl = rawUrl;
  let currentMethod = String(method || 'GET').toUpperCase();
  let currentBody = body;
  let currentHeaders = { ...headers };
  const initial = validateIntegrationUrl(rawUrl, cfg, { allowedHosts });
  const breakerKey = initial.origin;
  if (!skipCircuit) upstreamBreakers.assertClosed(breakerKey);

  try {
    let prevOrigin = initial.origin;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const checked = hop === 0 ? initial : validateIntegrationUrl(currentUrl, cfg, { allowedHosts });
      if (hop > 0 && checked.origin !== prevOrigin) {
        // Never leak Authorization or Cookie credentials across origin boundaries.
        for (const k of Object.keys(currentHeaders)) {
          const low = k.toLowerCase();
          if (low === 'authorization' || low === 'cookie') delete currentHeaders[k];
        }
      }
      const pinned = await resolvePinned(checked.host, cfg);
      const res = await sendSingleRequest(checked.url, pinned, {
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        timeoutMs,
        stream,
        maxBytes,
      });
      if (res.redirect) {
        if (hop === MAX_REDIRECTS) {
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
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        if (!skipCircuit) upstreamBreakers.recordFailure(breakerKey);
      } else {
        if (!skipCircuit) upstreamBreakers.recordSuccess(breakerKey);
      }
      res.retryAfterSec = res.status === 429 ? parseRetryAfter(res.headers['retry-after']) : 0;
      return res;
    }
    throw new HttpError(502, 'Не удалось выполнить запрос к внешнему серверу', 'UPSTREAM_ERROR');
  } catch (err) {
    if (
      !skipCircuit
      && err instanceof HttpError
      && ['UPSTREAM_TIMEOUT', 'UPSTREAM_UNREACHABLE', 'UPSTREAM_DNS_ERROR'].includes(err.code)
    ) {
      upstreamBreakers.recordFailure(breakerKey);
    }
    throw err;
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
