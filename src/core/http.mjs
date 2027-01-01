import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { admitRequest, checkMaintenanceBlocking, readMaintenance } from '../../lib/maintenance.mjs';
import { formatDisplayVersion, version } from '../../lib/operations.mjs';
import { authenticateRequest, verifyCookieCsrf } from '../auth/auth.mjs';
import { isLoopbackHost, normalizeIp } from './config.mjs';
import { handleMcpProtocolHttp } from '../mcp/mcp-server.mjs';
import { recordEmployeeIncident } from '../diagnostics/monitoring-and-incidents.mjs';
import { recordAppResponseMetric } from '../diagnostics/diagnostics.mjs';
import { HttpError } from './validation.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive',
};

const SENSITIVE_PREFIXES = ['/data', '/backups', '/logs', '/uploads', '/documents', '/src', '/lib', '/migrations', '/scripts', '/tests', '/deploy', '/shared', '/releases', '/node_modules', '/docs'];

function isTrustedProxyIp(cfg, ip) {
  if (!ip) return false;
  if (cfg.trustedProxies?.has(ip)) return true;
  if (cfg.trustedProxyBlockList) {
    const family = net.isIPv4(ip) ? 'ipv4' : (net.isIPv6(ip) ? 'ipv6' : '');
    if (family && cfg.trustedProxyBlockList.check(ip, family)) return true;
  }
  return false;
}

/**
 * The direct TCP peer is a trusted reverse proxy only when TRUST_PROXY=1 and its address is listed in
 * TRUSTED_PROXIES (default loopback). Under cPanel/Passenger the app listens on a private Unix socket
 * owned by Passenger: such a peer has no remoteAddress and is the local Passenger process itself.
 */
export function isTrustedProxyPeer(cfg, req) {
  if (!cfg.trustProxy) return false;
  const raw = req.socket?.remoteAddress;
  if (raw === undefined || raw === null || raw === '') return true; // Unix domain socket (Passenger)
  return isTrustedProxyIp(cfg, normalizeIp(raw));
}

/** Last value of a (possibly repeated / comma-joined) forwarding header, as appended by the nearest proxy. */
function lastHeaderValue(value) {
  const joined = Array.isArray(value) ? value.join(',') : String(value || '');
  const parts = joined.split(',').map(s => s.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

export function getClientIp(cfg, req) {
  const remote = normalizeIp(req.socket?.remoteAddress) || (req.socket?.remoteAddress ? String(req.socket.remoteAddress) : 'local');
  if (!isTrustedProxyPeer(cfg, req)) return remote;
  if (cfg.trustCloudflare && req.headers['cf-connecting-ip']) {
    const cfIp = normalizeIp(lastHeaderValue(req.headers['cf-connecting-ip']));
    if (cfIp) return cfIp;
  }
  if (!req.headers['x-forwarded-for']) return remote;
  // Walk X-Forwarded-For from the right (closest hop) and skip our own trusted proxies; the first
  // untrusted hop is the client. Left-most entries are client-controlled and are never trusted blindly.
  const hops = String(req.headers['x-forwarded-for']).split(',').map(s => normalizeIp(s)).reverse();
  for (const hop of hops) {
    if (!hop) return remote; // malformed chain: fall back to the socket peer
    if (!isTrustedProxyIp(cfg, hop)) return hop;
  }
  return hops[hops.length - 1] || remote;
}

export function isHttpsRequest(cfg, req) {
  if (req.socket?.encrypted) return true;
  if (!isTrustedProxyPeer(cfg, req)) return false;
  return lastHeaderValue(req.headers['x-forwarded-proto']).toLowerCase() === 'https';
}

export function getRequestHost(cfg, req) {
  const forwardedHost = isTrustedProxyPeer(cfg, req) ? lastHeaderValue(req.headers['x-forwarded-host']) : '';
  return String(forwardedHost || req.headers.host || '').trim().toLowerCase();
}

/** Host header allow-list check (production). Loopback names are allowed for on-server health probes. */
export function isAllowedHost(cfg, req) {
  const hostHeader = getRequestHost(cfg, req);
  if (!hostHeader || /[\s/\\@]/.test(hostHeader)) return false;
  let hostname;
  try { hostname = new URL(`http://${hostHeader}`).hostname; } catch { return false; }
  if (isLoopbackHost(hostname)) return true;
  return cfg.allowedHosts.has(hostHeader) || cfg.allowedHosts.has(hostname);
}

export class BoundedRateLimiter {
  constructor(windowMs, maxRequests, maxEntries = 10_000) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.maxEntries = maxEntries;
    this.buckets = new Map();
  }

  _evictIfFull(now) {
    if (this.buckets.size < this.maxEntries) return;
    // Sweep expired buckets first so active attacker blocks cannot be washed out by random-IP floods.
    for (const [k, v] of this.buckets) {
      if (now - v.start >= this.windowMs) {
        this.buckets.delete(k);
        if (this.buckets.size < this.maxEntries) return;
      }
    }
    while (this.buckets.size >= this.maxEntries) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }

  check(key) {
    const now = Date.now();
    let entry = this.buckets.get(key);
    if (!entry || now - entry.start >= this.windowMs) {
      if (entry) this.buckets.delete(key);
      this._evictIfFull(now);
      entry = { count: 1, start: now };
      this.buckets.set(key, entry);
      return;
    }
    // Refresh recency (true LRU) so actively hitting keys stay tracked.
    this.buckets.delete(key);
    this.buckets.set(key, entry);
    entry.count++;
    if (entry.count > this.maxRequests) {
      const retrySec = Math.max(1, Math.ceil((entry.start + this.windowMs - now) / 1000));
      const err = new HttpError(429, `Слишком много запросов. Повторите через ${retrySec} сек.`, 'RATE_LIMIT');
      err.retryAfterSec = retrySec;
      throw err;
    }
  }
}

const MCP_DISCOVERY_CORS_PATHS = new Set([
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-authorization-server/mcp',
  '/.well-known/openid-configuration',
  '/oauth/register',
  '/oauth/token',
  '/oauth/revoke',
]);

function isMcpPublicOriginAllowed(cfg, req, origin) {
  if (!origin) return true;
  if (cfg?.appOrigin && origin === cfg.appOrigin.replace(/\/+$/, '')) return true;
  if (
    origin === 'https://claude.ai'
    || origin === 'https://claude.com'
    || origin === 'https://gemini.google.com'
    || origin === 'https://aistudio.google.com'
    || origin === 'https://idx.google.com'
    || origin === 'https://codeassist.google.com'
    || origin === 'https://inspector.modelcontextprotocol.io'
  ) return true;
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return true;
  const reqHost = getRequestHost(cfg, req);
  if (reqHost) {
    try {
      if (new URL(origin).host.toLowerCase() === reqHost) return true;
    } catch { /* ignore */ }
  }
  return false;
}

export function applySecurityHeaders(cfg, req, res, pathname = '') {
  const googleConfigured = Boolean(cfg.integrations?.google?.configured);
  const pickerOn = Boolean(cfg.integrations?.google?.pickerEnabled);
  const csp = pickerOn
    ? "default-src 'self'; script-src 'self' https://apis.google.com https://www.gstatic.com; style-src 'self' 'unsafe-inline' https://www.gstatic.com; img-src 'self' data: https://*.googleusercontent.com https://drive-thirdparty.googleusercontent.com https://www.gstatic.com; connect-src 'self' https://www.googleapis.com https://docs.google.com https://apis.google.com; frame-src 'self' https://docs.google.com https://accounts.google.com https://drive.google.com; worker-src 'self'; manifest-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    : googleConfigured
      ? "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://*.googleusercontent.com https://drive-thirdparty.googleusercontent.com; frame-src 'self' https://docs.google.com https://drive.google.com; worker-src 'self'; manifest-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
      : "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; worker-src 'self'; manifest-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', googleConfigured ? 'same-origin-allow-popups' : 'same-origin');
  const isMcpCors = pathname === '/mcp' || MCP_DISCOVERY_CORS_PATHS.has(pathname);
  res.setHeader('Cross-Origin-Resource-Policy', isMcpCors ? 'cross-origin' : 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  if (cfg.cookieSecure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  const origin = req.headers.origin;
  if (isMcpCors) {
    // OAuth discovery, DCR, token, and Streamable HTTP /mcp endpoints never use browser cookies.
    // Expose standard MCP & OAuth headers cross-origin for Claude web and MCP Inspector without credentials.
    if (MCP_DISCOVERY_CORS_PATHS.has(pathname)) {
      res.setHeader('Access-Control-Allow-Origin', origin || '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, MCP-Protocol-Version, Mcp-Session-Id');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
      res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, MCP-Protocol-Version');
      res.setHeader('Vary', 'Origin');
      return true;
    }
    if (origin) {
      if (!isMcpPublicOriginAllowed(cfg, req, origin)) return false;
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, HEAD, OPTIONS');
      res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id');
      res.setHeader('Vary', 'Origin');
    }
    return true;
  }

  if (origin) {
    if (cfg.corsOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CSRF-Token, X-Requested-With');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Vary', 'Origin');
    } else {
      const reqHost = getRequestHost(cfg, req);
      if (reqHost) {
        try {
          const parsedOrigin = new URL(origin);
          if (parsedOrigin.host.toLowerCase() !== reqHost) return false;
          if (isHttpsRequest(cfg, req) && parsedOrigin.protocol !== 'https:') return false;
        } catch {
          return false;
        }
      }
    }
  }
  return true;
}

export function sendJson(res, status, obj) {
  if (res.headersSent) return res.end();
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
  });
  res.end(JSON.stringify(obj));
}

export function readRawBody(req, maxBytes = 512 * 1024, timeoutMs = 30_000) {
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    req.destroy();
    return Promise.reject(new HttpError(413, 'Слишком большой запрос'));
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          finish(new HttpError(408, 'Превышено время чтения тела запроса', 'REQUEST_TIMEOUT'));
          req.destroy();
        }, timeoutMs)
      : null;
    if (timer?.unref) timer.unref();

    const finish = (err, buf = null) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
      if (err) reject(err);
      else resolve(buf);
    };
    const onData = chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        finish(new HttpError(413, 'Слишком большой запрос'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks));
    const onError = err => finish(err);
    const onAborted = () => finish(new HttpError(499, 'Соединение прервано клиентом', 'CLIENT_ABORTED'));
    const onClose = () => { if (!req.complete) finish(new HttpError(499, 'Соединение закрыто до завершения передачи')); };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

export async function readJsonBody(req, maxBytes = 512 * 1024) {
  const buf = await readRawBody(req, maxBytes);
  if (!buf.length) return {};
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected JSON object');
    }
    return parsed;
  } catch {
    throw new HttpError(400, 'Неверный JSON');
  }
}

export function parseMultipartSingleFile(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(contentType || ''));
  if (!m) throw new HttpError(400, 'Отсутствует boundary в multipart/form-data');
  const boundary = m[1] || m[2];
  const delim = Buffer.from(`--${boundary}`);
  const fields = Object.create(null);
  let file = null;

  let partsCount = 0;
  let pos = buf.indexOf(delim);
  while (pos !== -1) {
    if (++partsCount > 64) {
      throw new HttpError(400, 'Слишком много частей в multipart/form-data');
    }
    pos += delim.length;
    if (buf.subarray(pos, pos + 2).equals(Buffer.from('--'))) break;
    if (buf.subarray(pos, pos + 2).equals(Buffer.from('\r\n'))) pos += 2;
    const nextPos = buf.indexOf(delim, pos);
    if (nextPos === -1) break;

    let part = buf.subarray(pos, nextPos);
    if (part.subarray(part.length - 2).equals(Buffer.from('\r\n'))) {
      part = part.subarray(0, part.length - 2);
    }
    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
    if (headerEnd !== -1) {
      const headersText = part.subarray(0, headerEnd).toString('utf8');
      const content = part.subarray(headerEnd + 4);
      const disp = /content-disposition:[^\r\n]*\bname="([^"]+)"(?:[^\r\n]*\bfilename="([^"]*)")?/i.exec(headersText);
      if (disp) {
        const name = disp[1];
        const filename = disp[2];
        if (name && name !== '__proto__' && name !== 'constructor' && name !== 'prototype') {
          if (filename !== undefined) {
            file = { fieldName: name, filename, buffer: content };
          } else {
            fields[name] = content.toString('utf8');
          }
        }
      }
    }
    pos = nextPos;
  }

  return { fields, file };
}

const PUBLIC_ASSET_SUBDIRS = Object.freeze([
  'styles',
  'js/core',
  'js/admin',
  'js/features',
  'js/features/webmail',
  'js/vendor',
  'assets/icons',
  'assets/avatars',
  'assets/backgrounds',
  'assets/screenshots',
]);

function resolvePublicAssetPath(publicReal, urlPath) {
  const direct = path.resolve(publicReal, '.' + urlPath);
  if (direct.startsWith(publicReal + path.sep) && fs.existsSync(direct)) {
    return direct;
  }
  if (/^\/[a-zA-Z0-9._-]+$/.test(urlPath)) {
    const base = urlPath.slice(1);
    for (const sub of PUBLIC_ASSET_SUBDIRS) {
      const nested = path.resolve(publicReal, sub, base);
      if (nested.startsWith(publicReal + path.sep) && fs.existsSync(nested)) {
        return nested;
      }
    }
  }
  return null;
}

export function serveStaticFile(cfg, req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'Метод не поддерживается');
  }
  let p;
  try {
    p = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, 'Неверный адрес');
  }
  if (p.includes('\0') || p.includes('\\')) {
    throw new HttpError(400, 'Недопустимый путь');
  }
  if (p === '/' || p === '/setup' || p === '/setup/' || p === '/activate' || p === '/activate/') p = '/index.html';
  const isMailPwaEntry = p === '/mail' || p === '/mail/';
  if (isMailPwaEntry) p = '/index.html';

  // Explicitly deny dotfiles (.env, .git, etc.) and internal paths except RFC 9116 /.well-known/security.txt.
  const lower = p.toLowerCase();
  const isSecurityTxt = lower === '/.well-known/security.txt';
  const segments = p.split('/').filter(Boolean);
  if (!isSecurityTxt && segments.some(seg => seg.startsWith('.') || seg === '..')) {
    throw new HttpError(403, 'Доступ запрещён');
  }
  if (SENSITIVE_PREFIXES.some(pref => lower === pref || lower.startsWith(pref + '/'))) {
    throw new HttpError(403, 'Доступ запрещён');
  }

  const name = path.posix.basename(lower);
  if (!Object.hasOwn(MIME, path.posix.extname(name))
      || /(?:\.(?:env|git|db|sqlite3?|sql|log|key|pem|p12|pfx|enc|bak|backup|old|orig|save|swp|map))(?:\.|$)|~$/.test(name)
      || /^(?:package(?:-lock)?|config|credentials|secrets|active|version)(?:\.|$)/.test(name)) {
    throw new HttpError(403, 'Доступ запрещён');
  }

  // Serve robots.txt and RFC 9116 /.well-known/security.txt dynamically when not present on disk
  // so release bundles remain strictly compatible with legacy v1.7.9 allowed() validation.
  if (lower === '/robots.txt' || isSecurityTxt) {
    const publicRoot = cfg.publicDir && fs.existsSync(cfg.publicDir) ? fs.realpathSync(cfg.publicDir) : null;
    const diskCandidate = publicRoot ? path.resolve(publicRoot, '.' + p) : null;
    if (!diskCandidate || !diskCandidate.startsWith(publicRoot + path.sep) || !fs.existsSync(diskCandidate)) {
      const origin = String(cfg.appOrigin || `${url.protocol}//${url.host}` || 'https://bebest.am').replace(/\/+$/, '');
      const textBody = lower === '/robots.txt'
        ? 'User-agent: *\nDisallow: /\n'
        : `Contact: https://github.com/RoyalArm001/smarttech-pm/security/advisories\nPreferred-Languages: hy, en, ru\nCanonical: ${origin}/.well-known/security.txt\nExpires: 2027-12-31T23:59:59Z\n`;
      const buf = Buffer.from(textBody, 'utf8');
      res.writeHead(200, {
        'Content-Type': MIME['.txt'],
        'Content-Length': String(buf.length),
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }
  }

  const publicReal = fs.realpathSync(cfg.publicDir);
  const candidate = resolvePublicAssetPath(publicReal, p);
  if (!candidate) {
    throw new HttpError(404, 'Не найдено');
  }

  const resolvedReal = fs.realpathSync(candidate);
  if (!resolvedReal.startsWith(publicReal + path.sep)) {
    throw new HttpError(403, 'Доступ запрещён');
  }
  const st = fs.statSync(resolvedReal);
  if (!st.isFile()) {
    throw new HttpError(404, 'Не найдено');
  }

const STATIC_FILE_CACHE = new Map();
const MAX_STATIC_CACHE_ENTRIES = 64;
const MAX_STATIC_CACHE_BYTES = 4 * 1024 * 1024;

function readStaticFileCached(resolvedReal, st) {
  const key = resolvedReal;
  const cached = STATIC_FILE_CACHE.get(key);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    STATIC_FILE_CACHE.delete(key);
    STATIC_FILE_CACHE.set(key, cached);
    return cached.buf;
  }
  const buf = fs.readFileSync(resolvedReal);
  if (st.size <= MAX_STATIC_CACHE_BYTES) {
    if (STATIC_FILE_CACHE.size >= MAX_STATIC_CACHE_ENTRIES) {
      STATIC_FILE_CACHE.delete(STATIC_FILE_CACHE.keys().next().value);
    }
    STATIC_FILE_CACHE.set(key, { mtimeMs: st.mtimeMs, size: st.size, buf });
  }
  return buf;
}

  let buf = readStaticFileCached(resolvedReal, st);
  const ext = path.extname(resolvedReal).toLowerCase();
  const baseName = path.basename(resolvedReal).toLowerCase();
  const rawAppVer = cfg.appVersion || version;
  const appVer = formatDisplayVersion(rawAppVer) || rawAppVer;
  const extraHeaders = {};

  if (ext === '.html' && (!cfg.setupMode || cfg.setupLocked)) {
    let cleanHtml = buf.toString('utf8')
      .replace(/<!-- SETUP_BANNER_START -->[\s\S]*?<!-- SETUP_BANNER_END -->/g, '')
      .replace(/<!-- SETUP_RECOVER_BTN_START -->[\s\S]*?<!-- SETUP_RECOVER_BTN_END -->/g, '')
      .replace(/<!-- SETUP_FORMS_START -->[\s\S]*?<!-- SETUP_FORMS_END -->/g, '');
    buf = Buffer.from(cleanHtml);
  }
  if (isMailPwaEntry) {
    let mailHtml = buf.toString('utf8')
      .replace('<title>Smart Tech — Управление проектами</title>', '<title>Mail Bebest — Корпоративная почта</title>')
      .replace('<link rel="icon" type="image/svg+xml" href="/logo.svg">', '<link rel="icon" type="image/svg+xml" href="/mail-logo.svg">')
      .replace('<link rel="manifest" href="/manifest.webmanifest">', '<link rel="manifest" href="/mail-manifest.webmanifest">')
      .replace('<link rel="apple-touch-icon" href="/apple-touch-icon.png">', '<link rel="apple-touch-icon" href="/mail-apple-touch-icon.png">')
      .replace('<meta name="apple-mobile-web-app-title" content="SmartTech PM">', '<meta name="apple-mobile-web-app-title" content="Mail Bebest">')
      .replace('content="#2563eb"', 'content="#0284c7"')
      .replace('</head>', '<meta name="app-mode" content="mail-pwa"></head>')
      .replace('<img src="/logo.svg" alt="" class="top-bar-logo" aria-hidden="true">\n    <span>Smart Tech</span>', '<img src="/mail-logo.svg" alt="" class="top-bar-logo" aria-hidden="true">\n    <span>Mail Bebest</span>')
      .replace('<img src="/logo.svg" alt="" class="top-bar-logo" aria-hidden="true">\r\n    <span>Smart Tech</span>', '<img src="/mail-logo.svg" alt="" class="top-bar-logo" aria-hidden="true">\r\n    <span>Mail Bebest</span>')
      .replace('<img src="/logo.svg" alt="" class="brand-logo-sm" aria-hidden="true">\n        <div class="brand-text">\n          <span>Smart Tech</span>', '<img src="/mail-logo.svg" alt="" class="brand-logo-sm" aria-hidden="true">\n        <div class="brand-text">\n          <span>Mail Bebest</span>')
      .replace('<img src="/logo.svg" alt="" class="brand-logo-sm" aria-hidden="true">\r\n        <div class="brand-text">\r\n          <span>Smart Tech</span>', '<img src="/mail-logo.svg" alt="" class="brand-logo-sm" aria-hidden="true">\r\n        <div class="brand-text">\r\n          <span>Mail Bebest</span>')
      .replace(/<div class="logo-wrap" aria-hidden="true">[\s\S]*?<\/div>\s*<div class="brand-text">\s*<span>Smart Tech<\/span>\s*<small>Управление проектами и командой<\/small>\s*<\/div>/, '<div class="logo-wrap" aria-hidden="true"><img src="/mail-logo.svg" alt="" class="brand-logo"></div>\n      <div class="brand-text">\n        <span>Mail Bebest</span>\n        <small>Корпоративная почта</small>\n      </div>');
    buf = Buffer.from(mailHtml);
  }
  if (ext === '.html' && cfg.webBuildId) {
    const html = buf.toString('utf8')
      .replace('</head>', `<meta name="app-version" content="${appVer}"><meta name="app-build" content="${cfg.webBuildId}"></head>`)
      .replace(/((?:src|href)="\/[^"?]+\.(?:js|css|webmanifest))"/g, `$1?v=${cfg.webBuildId}"`);
    buf = Buffer.from(html);
  } else if (baseName === 'sw.js' || baseName === 'mail-sw.js') {
    const swSrc = buf.toString('utf8')
      .replace(/const APP_VERSION = '[^']*';/, `const APP_VERSION = '${appVer}';`)
      .replace(/const APP_BUILD = '[^']*';/, `const APP_BUILD = '${cfg.webBuildId || 'dev'}';`);
    buf = Buffer.from(swSrc);
    extraHeaders['Service-Worker-Allowed'] = baseName === 'mail-sw.js' ? '/mail' : '/';
  } else if (baseName === 'manifest.webmanifest' || baseName === 'mail-manifest.webmanifest') {
    try {
      const m = JSON.parse(buf.toString('utf8'));
      m.version = appVer;
      m.version_name = `v${appVer}`;
      const stampLocalAsset = item => (
        item && typeof item.src === 'string' && item.src.startsWith('/') && !item.src.includes('?')
          ? { ...item, src: `${item.src}?v=${cfg.webBuildId}` }
          : item
      );
      if (cfg.webBuildId && Array.isArray(m.icons)) {
        m.icons = m.icons.map(stampLocalAsset);
      }
      if (cfg.webBuildId && Array.isArray(m.screenshots)) {
        m.screenshots = m.screenshots.map(stampLocalAsset);
      }
      if (cfg.webBuildId && Array.isArray(m.shortcuts)) {
        m.shortcuts = m.shortcuts.map(sc => (
          sc && Array.isArray(sc.icons) ? { ...sc, icons: sc.icons.map(stampLocalAsset) } : sc
        ));
      }
      buf = Buffer.from(JSON.stringify(m, null, 2) + '\n');
    } catch { /* serve verbatim if malformed */ }
  }
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    Pragma: 'no-cache',
    Expires: '0',
    'Surrogate-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(req.method === 'HEAD' ? undefined : buf);
}

export const RAW_RESPONSE = Symbol('raw');

const SENSITIVE_API_RE = /^\/api\/(?:login|mobile\/login|mcp\/personal-tokens|setup\/|auth\/(?:mfa\/|password-reset\/|activate)|webmail\/(?:connect|test)|admin\/webmail\/users)/;

export function createRequestHandler({ db, cfg, routes }) {
  const buildHash = createHash('sha256').update(version);
  const publicRealForHash = cfg.publicDir && fs.existsSync(cfg.publicDir) ? fs.realpathSync(cfg.publicDir) : null;
  for (const name of [
    'proofreading.js', 'proof-worker.js', 'proof-en.js', 'proof-hy.js', 'proof-ru.js',
    'file-preview.js', 'office-preview-worker.js', 'sheetjs.js', 'task-workspace.js', 'workspace-customizer.js', 'voice-input.js', 'onboarding-tour.js', 'onboarding-admin.js',
    'webmail-viewer.js', 'webmail-compose.js', 'webmail-ui.js', 'pdfjs.js', 'pdfjs-worker.js', 'support.js',
    'employee-monitoring.js', 'system-admin.js', 'mcp-admin.js', 'work-time-admin.js',
    'index.html', 'app.js', 'integrations.js', 'info.js', 'countries-flags.js', 'app.css',
    'i18n.js', 'maintenance.js', 'matrix.js', 'qr.js', 'sw.js', 'mail-sw.js', 'manifest.webmanifest', 'mail-manifest.webmanifest',
    'logo.svg', 'mail-logo.svg', 'mail-company-logo.png', 'avatar-male.svg', 'avatar-female.svg', 'avatar-neutral.svg',
    'bg-ararat-dawn.svg', 'bg-yerevan-horizon.svg', 'bg-alpine-waves.svg', 'bg-aurora-ribbons.svg', 'bg-geometric-glass.svg', 'bg-nordic-forest.svg',
    'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png',
    'mail-icon-192.png', 'mail-icon-512.png', 'mail-icon-maskable-512.png', 'mail-apple-touch-icon.png',
    'screenshot-wide.png', 'screenshot-narrow.png',
  ]) {
    const file = publicRealForHash ? resolvePublicAssetPath(publicRealForHash, '/' + name) : null;
    if (file) buildHash.update(fs.readFileSync(file));
  }
  cfg.appVersion = version;
  // Stable across workers, changes with public assets, and does not disclose the source/build digest.
  cfg.webBuildId = createHmac('sha256', cfg.authSecret).update('public-assets-v1:' + buildHash.digest('hex')).digest('hex').slice(0, 24);
  const shared = cfg.deploymentRoot ? (cfg.sharedDir || path.join(cfg.deploymentRoot, 'shared')) : null;
  const globalLimiter = new BoundedRateLimiter(60_000, 300);
  const staticLimiter = new BoundedRateLimiter(60_000, 1200);
  const maintenanceLimiter = new BoundedRateLimiter(60_000, 1200);
  const sensitiveLimiter = new BoundedRateLimiter(15 * 60_000, 40);

  return async (req, res) => {
    const reqStartMs = Date.now();
    let releaseRequest;
    let activeAuthCtx = null;
    let parsedPath = '';
    let preParsedUrl = null;
    try {
      preParsedUrl = new URL(req.url || '/', 'http://localhost');
      parsedPath = preParsedUrl.pathname;
    } catch { /* handled below */ }
    const corsOk = applySecurityHeaders(cfg, req, res, parsedPath);
    const ip = getClientIp(cfg, req);

    if (req.method === 'OPTIONS') {
      if (!corsOk) {
        res.writeHead(403);
        return res.end();
      }
      res.writeHead(204);
      return res.end();
    }

    try {
      const url = preParsedUrl || new URL(req.url || '/', 'http://localhost');
      parsedPath = url.pathname;

      if (cfg.isProduction && cfg.appOrigin) {
        // Host Header Injection: only the configured origin (plus loopback for on-server probes) is served.
        if (!isAllowedHost(cfg, req)) {
          // Permanent canonical redirect for www.<canonical-host> -> https://<canonical-host>
          // when www.<canonical-host> is not explicitly configured in ALLOWED_HOSTS (fixes 421 MISDIRECTED_REQUEST).
          const reqHost = getRequestHost(cfg, req);
          let reqHostname = '';
          let canonicalHostname = '';
          try { reqHostname = new URL(`http://${reqHost}`).hostname.toLowerCase(); } catch { /* ignore */ }
          try { canonicalHostname = new URL(cfg.appOrigin).hostname.toLowerCase(); } catch { /* ignore */ }
          if (canonicalHostname && !canonicalHostname.startsWith('www.') && reqHostname === `www.${canonicalHostname}`) {
            const target = new URL(url.pathname + url.search, cfg.appOrigin);
            if (target.origin !== cfg.appOrigin) throw new HttpError(400, 'Неверный адрес');
            res.writeHead(308, { Location: target.href, 'Cache-Control': 'public, max-age=3600' });
            return res.end();
          }
          throw new HttpError(421, 'Неизвестный адрес сайта', 'MISDIRECTED_REQUEST');
        }
        // HTTPS redirect: X-Forwarded-Proto is honoured only from a trusted proxy peer. The target is always
        // the configured APP_URL origin (never the Host header), so it cannot become an open redirect.
        // HTTPS_REDIRECT=0 leaves the redirect to Apache (.htaccess) if the proxy does not forward the scheme.
        if (cfg.httpsRedirect && !isHttpsRequest(cfg, req)) {
          const target = new URL(url.pathname + url.search, cfg.appOrigin);
          if (target.origin !== cfg.appOrigin) throw new HttpError(400, 'Неверный адрес');
          res.writeHead(308, { Location: target.href });
          return res.end();
        }
      }

      // Remote MCP Server & OAuth 2.1 Discovery/Authorize/Token/Revoke endpoints (stateless, Passenger-safe)
      if (
        !cfg.setupMode
        && (
          url.pathname === '/mcp'
          || url.pathname === '/.well-known/oauth-protected-resource'
          || url.pathname === '/.well-known/oauth-protected-resource/mcp'
          || url.pathname === '/.well-known/oauth-authorization-server'
          || url.pathname === '/.well-known/oauth-authorization-server/mcp'
          || url.pathname === '/.well-known/openid-configuration'
          || url.pathname === '/oauth/register'
          || url.pathname === '/oauth/authorize'
          || url.pathname === '/oauth/token'
          || url.pathname === '/oauth/revoke'
        )
      ) {
        if (url.pathname.startsWith('/oauth/')) {
          sensitiveLimiter.check(`oauth:${ip}`);
        } else {
          globalLimiter.check(`mcp:${ip}`);
        }
        if (shared) {
          const maintStatus = checkMaintenanceBlocking(shared);
          if (maintStatus.active) {
            res.setHeader('Retry-After', '2');
            return sendJson(res, 503, { code: 'UPDATE_IN_PROGRESS', error: 'System update in progress', maintenance: maintStatus });
          }
          if (req.headers.authorization || (url.pathname.startsWith('/oauth/') && req.method === 'POST')) {
            const admission = admitRequest(shared);
            if (admission.status.active) {
              res.setHeader('Retry-After', '2');
              return sendJson(res, 503, { code: 'UPDATE_IN_PROGRESS', error: 'System update in progress', maintenance: admission.status });
            }
            releaseRequest = admission.release;
          }
        }
        const handled = await handleMcpProtocolHttp({
          db,
          workDb: db,
          cfg,
          req,
          res,
          url,
          ip,
          userAgent: String(req.headers['user-agent'] || '').slice(0, 250),
          webmail: routes.webmail,
          notify: routes.sendTaskNotifications || null,
        });
        if (handled) return;
      }

      url.pathname = url.pathname.replace(/^\/api\/v1(?=\/|$)/, '/api');

      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        if (!corsOk) {
          throw new HttpError(403, 'Cross-origin запрос отклонён политикой CORS');
        }
        if (url.pathname === '/api/maintenance' && req.method === 'GET') {
          maintenanceLimiter.check(`m:${ip}`);
          const maintDir = shared || cfg.sharedDir || cfg.dataRoot || null;
          const status = readMaintenance(maintDir);
          let ready = true;
          if (shared && cfg.releaseInstance !== 'development') {
            try {
              const pointer = JSON.parse(fs.readFileSync(path.join(cfg.deploymentRoot, 'active.json'), 'utf8'));
              ready = pointer.current === cfg.releaseInstance;
            } catch { ready = false; }
          }
          res.setHeader('Expires', '0');
          res.setHeader('Surrogate-Control', 'no-store');
          return sendJson(res, 200, { ...status, ready, version, build: cfg.webBuildId });
        }
        globalLimiter.check(`g:${ip}`);
        if (shared && !['/api/health', '/api/internal/health', '/api/admin/health', '/api/client-version'].includes(url.pathname)) {
          const maintStatus = checkMaintenanceBlocking(shared);
          if (maintStatus.active) {
            res.setHeader('Retry-After', '2');
            return sendJson(res, 503, { code: 'UPDATE_IN_PROGRESS', error: 'System update in progress', maintenance: maintStatus });
          }
        }

        const matched = routes.find(r => r.method === req.method && r.re.test(url.pathname));
        if (!matched) throw new HttpError(404, 'Не найдено');

        if (SENSITIVE_API_RE.test(url.pathname)) {
          sensitiveLimiter.check(`s:${ip}`);
        }

        if (cfg.setupMode && !matched.allowDuringSetup) {
          throw new HttpError(503, 'Система временно недоступна. Обратитесь к администратору.', 'SETUP_REQUIRED');
        }

        const matchGroups = url.pathname.match(matched.re)?.groups || {};
        const params = Object.fromEntries(
          Object.entries(matchGroups).map(([k, v]) => [k, /^\d+$/.test(v) ? Number(v) : v])
        );

        let authCtx = null;
        try {
          authCtx = matched.skipAuth ? null : authenticateRequest(db, cfg, req);
          activeAuthCtx = authCtx;
        } catch (authErr) {
          if (authErr instanceof HttpError) throw authErr;
          if (['MYSQL_UNAVAILABLE', 'DATABASE_UNAVAILABLE', 'ECONNREFUSED', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST'].includes(authErr?.code)) {
            throw new HttpError(503, 'База данных MySQL/MariaDB временно недоступна', 'DATABASE_UNAVAILABLE');
          }
          throw authErr;
        }
        if (!matched.public) {
          if (!authCtx) throw new HttpError(401, 'Требуется вход');
          if (matched.roles && !matched.roles.includes(authCtx.user.access)) {
            db.appendAuditLog({
              actorUserId: authCtx.user.id,
              actorRole: authCtx.user.access,
              action: 'rbac.denied',
              targetType: 'endpoint',
              targetId: `${req.method} ${url.pathname}`,
              status: 'denied',
              ipAddress: ip,
              userAgent: req.headers['user-agent'] || '',
            });
            throw new HttpError(403, 'Недостаточно прав');
          }
        }

        if (
          shared
          && !['/api/health', '/api/internal/health', '/api/admin/health', '/api/client-version'].includes(url.pathname)
          && (matched.streaming || (authCtx && req.method !== 'GET' && req.method !== 'HEAD'))
        ) {
          const admission = admitRequest(shared);
          if (admission.status.active) {
            res.setHeader('Retry-After', '2');
            return sendJson(res, 503, { code: 'UPDATE_IN_PROGRESS', error: 'System update in progress', maintenance: admission.status });
          }
          releaseRequest = admission.release;
        }
        if (matched.streaming || matched.maxBodyBytes > 512 * 1024) {
          try { req.setTimeout?.(120_000); } catch { /* ignore */ }
        }

        // Enforce CSRF on cookie-authenticated state-changing requests (including backup export POST/etc.)
        const reqHost = getRequestHost(cfg, req);
        if (authCtx?.authType === 'cookie' && req.method !== 'GET' && req.method !== 'HEAD') {
          verifyCookieCsrf(cfg, req, authCtx, reqHost);
        } else if (matched.csrfForCookie && authCtx?.authType === 'cookie') {
          verifyCookieCsrf(cfg, req, authCtx, reqHost);
        }

        // Mandatory MFA: a restricted session may only reach the MFA enrolment endpoints (enforced for every
        // method, including GET, so no personal data or admin function is reachable before enrolment).
        // In Setup Mode a Super Admin can configure DB/.env before completing MFA enrolment.
        if (!matched.public && authCtx?.restricted && !matched.allowRestricted && !(cfg.setupMode && matched.allowDuringSetup)) {
          throw new HttpError(403, 'Для вашей роли обязательна двухфакторная аутентификация. Завершите настройку 2FA.', 'MFA_SETUP_REQUIRED');
        }

        // Force password change enforcement if flagged (except password change & auth endpoints)
        if (
          authCtx?.user?.mustChangePassword
          && !matched.allowWhenMustChangePassword
          && !(cfg.setupMode && matched.allowDuringSetup)
          && req.method !== 'GET'
        ) {
          throw new HttpError(403, 'Необходимо сначала сменить временный пароль', 'MUST_CHANGE_PASSWORD');
        }

        let body = {};
        let rawPayload = null;
        if (matched.streaming) {
          // Leave req stream untouched for constant-memory streaming handler
        } else if (matched.multipart) {
          const ct = String(req.headers['content-type'] || '');
          if (ct.includes('multipart/form-data')) {
            rawPayload = await readRawBody(req, matched.maxBodyBytes || 15 * 1024 * 1024);
            rawPayload = parseMultipartSingleFile(rawPayload, ct);
          } else {
            body = await readJsonBody(req, matched.maxBodyBytes || 15 * 1024 * 1024);
          }
        } else if (
          req.method === 'POST'
          || req.method === 'PUT'
          || req.method === 'PATCH'
          || (req.method === 'DELETE' && (
            String(req.headers['content-type'] || '').toLowerCase().includes('application/json')
            || Number(req.headers['content-length'] || 0) > 0
            || Boolean(req.headers['transfer-encoding'])
          ))
        ) {
          body = await readJsonBody(req, matched.maxBodyBytes || 512 * 1024);
        }

        const out = await matched.handler({
          req,
          res,
          url,
          auth: authCtx,
          user: authCtx?.user || null,
          params,
          body,
          multipart: rawPayload,
          ip,
          userAgent: String(req.headers['user-agent'] || '').slice(0, 250),
        });
        if (out !== RAW_RESPONSE) {
          sendJson(res, matched.statusCode || 200, out ?? { ok: true });
        }
      } else {
        const setupStaticAllow = new Set([
          '/setup', '/setup/', '/app.js', '/app.css', '/i18n.js', '/countries-flags.js', '/matrix.js',
          '/proofreading.js', '/proof-worker.js', '/proof-en.js', '/proof-hy.js', '/proof-ru.js',
          '/qr.js', '/file-preview.js', '/office-preview-worker.js', '/sheetjs.js', '/pdfjs.js', '/pdfjs-worker.js',
          '/integrations.js', '/info.js', '/support.js', '/task-workspace.js', '/workspace-customizer.js', '/voice-input.js', '/onboarding-tour.js', '/onboarding-admin.js', '/employee-monitoring.js', '/system-admin.js', '/mcp-admin.js', '/work-time-admin.js', '/maintenance.js', '/sw.js', '/mail-sw.js', '/logo.svg', '/mail-logo.svg',
          '/avatar-male.svg', '/avatar-female.svg', '/avatar-neutral.svg',
          '/bg-ararat-dawn.svg', '/bg-yerevan-horizon.svg', '/bg-alpine-waves.svg', '/bg-aurora-ribbons.svg', '/bg-geometric-glass.svg', '/bg-nordic-forest.svg',
          '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/apple-touch-icon.png',
          '/mail-icon-192.png', '/mail-icon-512.png', '/mail-icon-maskable-512.png', '/mail-apple-touch-icon.png',
          '/manifest.webmanifest', '/mail-manifest.webmanifest', '/favicon.ico', '/robots.txt', '/.well-known/security.txt',
        ]);
        staticLimiter.check(`st:${ip}`);
        if (cfg.setupMode && !setupStaticAllow.has(url.pathname)) {
          res.writeHead(302, { Location: '/setup' });
          return res.end();
        }
        if (['/setup', '/setup/'].includes(url.pathname) && (!cfg.setupMode || cfg.setupLocked)) {
          const auth = authenticateRequest(db, cfg, req);
          if (!auth || auth.restricted || auth.user.access !== 'super_admin') throw new HttpError(404, 'Не найдено');
        }
        serveStaticFile(cfg, req, res, url);
      }
    } catch (err) {
      const dbDown = ['MYSQL_UNAVAILABLE', 'DATABASE_UNAVAILABLE', 'ECONNREFUSED', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST'].includes(err?.code);
      const httpErr = dbDown && !(err instanceof HttpError)
        ? new HttpError(503, 'База данных MySQL/MariaDB временно недоступна', 'DATABASE_UNAVAILABLE')
        : err;
      const status = httpErr instanceof HttpError ? httpErr.status : 500;
      if (status === 500) {
        console.error('[SERVER_ERROR]', err);
      }
      if (!cfg.setupMode && activeAuthCtx?.user?.id) {
        const cleanApi = parsedPath.replace(/^\/api\/v1(?=\/|$)/, '/api');
        const comp = cleanApi.includes('/chat/talk') ? 'nextcloud_talk'
          : cleanApi.includes('/integrations/nextcloud/files') ? 'nextcloud_files'
          : cleanApi.includes('/integrations/nextcloud') ? 'nextcloud'
          : cleanApi.includes('/integrations/google') ? 'google_drive'
          : (cleanApi.includes('/files') || cleanApi.includes('/documents') || cleanApi.includes('/attachments')) ? 'files'
          : cleanApi.includes('/tasks') ? 'tasks'
          : cleanApi.includes('/projects') ? 'projects'
          : (cleanApi.includes('/notifications') || cleanApi.includes('/push')) ? 'notifications'
          : cleanApi.includes('/sync') ? 'sync'
          : cleanApi.includes('/auth') ? 'auth'
          : 'api';
        const isServerOrQuota = status >= 500 || status === 502 || status === 503 || status === 504 || status === 507;
        const isFileTransferFailure = comp === 'files' && (status === 413 || status === 415 || status === 422 || status === 507 || status >= 500);
        const isAuthSessionFailure = comp === 'auth' && (status === 401 || status >= 500);
        if (isServerOrQuota || isFileTransferFailure || isAuthSessionFailure) {
          let category = status === 507 ? 'storage_full' : 'server_error';
          if (isFileTransferFailure && status !== 507) {
            category = (cleanApi.includes('/download') || cleanApi.includes('/content')) ? 'download_failed' : 'upload_failed';
          } else if (isAuthSessionFailure && status === 401) {
            category = 'session_error';
          } else if (comp === 'sync' && status >= 500) {
            category = 'sync_error';
          }
          recordEmployeeIncident(db, {
            employeeId: activeAuthCtx.user.id,
            component: comp,
            category,
            severity: (status >= 500 || status === 507) ? 'high' : 'medium',
            message: httpErr?.message || 'Ошибка сервера',
            errorCode: httpErr?.code || String(status),
          });
        }
      }
      if (httpErr instanceof HttpError && httpErr.retryAfterSec && !res.headersSent) {
        res.setHeader('Retry-After', String(httpErr.retryAfterSec));
      }
      sendJson(res, status, {
        error: status === 500 ? 'Внутренняя ошибка сервера' : httpErr.message,
        ...(httpErr instanceof HttpError && httpErr.code ? { code: httpErr.code } : {}),
      });
    } finally {
      if (parsedPath.startsWith('/api/')) {
        const recordMetric = () => recordAppResponseMetric(Date.now() - reqStartMs, res.statusCode || 200);
        if (res.writableFinished || res.destroyed) recordMetric();
        else res.once('finish', recordMetric);
      }
      if (releaseRequest) {
        const release = () => {
          try { releaseRequest?.(); }
          catch { console.error('[MAINTENANCE] Could not clear completed request lease'); }
          finally { releaseRequest = null; }
        };
        if (res.writableFinished || res.destroyed) release();
        else { res.once('finish', release); res.once('close', release); }
      }
    }
  };
}
