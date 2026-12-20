import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseKeyMaterial } from '../src/core/config.mjs';

const MAX_AGE_MS = 30_000;
const canonical = url => url.pathname.replace(/^\/api\/v1(?=\/|$)/, '/api') + url.search;
const sign = (key, url, time, nonce) => createHmac('sha256', key)
  .update(`smarttech-health-v1\nGET\n${canonical(url)}\n${time}\n${nonce}`).digest('hex');

export function signHealthProbe(key, url, now = Date.now()) {
  if (!Buffer.isBuffer(key) || key.length < 32) throw new Error('Health probe authentication is unavailable');
  const time = String(now), nonce = randomBytes(16).toString('hex');
  return { 'X-SmartTech-Health-Time': time, 'X-SmartTech-Health-Nonce': nonce,
    'X-SmartTech-Health-Signature': sign(key, url, time, nonce) };
}

export function verifyHealthProbe(key, req, url, now = Date.now()) {
  if (req.method !== 'GET' || !Buffer.isBuffer(key) || key.length < 32) return false;
  const time = req.headers['x-smarttech-health-time'];
  const nonce = req.headers['x-smarttech-health-nonce'];
  const signature = req.headers['x-smarttech-health-signature'];
  if (typeof time !== 'string' || !/^\d{13}$/.test(time) || Math.abs(now - Number(time)) > MAX_AGE_MS
      || typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)
      || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) return false;
  return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(key, url, time, nonce), 'hex'));
}

// A new worker can still inspect an older, verified release during rollback.
// New releases never fall back to the public endpoint if authentication fails.
export function healthProbeRequest(ctx, id, origin, env) {
  const secure = fs.existsSync(path.join(ctx.releases, id, 'lib', 'health-protocol.mjs'));
  const url = new URL(secure ? '/api/v1/internal/health' : '/api/v1/health', origin);
  if (url.protocol !== 'https:') throw new Error('Health check requires HTTPS');
  url.searchParams.set('probe', randomBytes(16).toString('hex'));
  if (!secure) return { url, headers: {}, secure };
  let key = parseKeyMaterial(env.AUTH_TOKEN_SECRET || env.JWT_SECRET, 'AUTH_TOKEN_SECRET');
  if (!key) {
    // Only a fresh, unconfigured installation may use its existing setup-session key.
    if (env.SETUP_LOCKED === '1' || fs.existsSync(path.join(ctx.shared, '.setup-locked'))) {
      throw new Error('Health probe authentication is unavailable');
    }
    const file = path.join(env.SMARTTECH_DATA_DIR || ctx.shared, '.setup-session.key');
    key = parseKeyMaterial(fs.readFileSync(file, 'utf8'), 'Setup session key');
  }
  return { url, headers: signHealthProbe(key, url), secure };
}

export function isHealthyRelease(data, id, version, { secure = false } = {}) {
  return Boolean(data?.ok && data.instance === id && (!version || data.version === version)
    && data.setupMode !== true && data.dbConnected !== false
    && (!secure || (data.status === 'healthy' && data.dbConnected === true && data.setupMode === false)));
}

/**
 * Evaluates a `/api/v1/internal/health` or `/api/v1/health` HTTP response consistently across
 * deployment, recovery, autoupdate watchdog, and `doctor.mjs` diagnostics.
 */
export function evaluateHealthResponse(statusCode, data, {
  instance,
  version = null,
  expectedSchema = null,
  secure = false,
  allowSetupMode = false,
  initialSetup = false,
} = {}) {
  if (statusCode >= 200 && statusCode < 300) {
    if (!isHealthyRelease(data, instance, version, { secure })) {
      return { ok: false, ready: false, provisioning: false, reason: 'wrong release identity or unhealthy database' };
    }
    if (secure && expectedSchema && data?.schemaVersion !== undefined) {
      const sv = Number(data.schemaVersion);
      if (!Number.isInteger(sv) || sv < expectedSchema.min || sv > expectedSchema.max) {
        return { ok: false, ready: false, provisioning: false, reason: 'schema version mismatch on health endpoint' };
      }
    }
    return {
      ok: true,
      ready: true,
      provisioning: false,
      version: data?.version || null,
      schemaVersion: data?.schemaVersion ?? null,
    };
  }
  if (statusCode === 503) {
    if (data?.error === 'DATABASE_UNAVAILABLE' && (!data.instance || data.instance === instance)) {
      return { ok: false, ready: false, provisioning: false, databaseUnavailable: true, reason: 'database temporarily unavailable' };
    }
    const isSetup = data?.status === 'setup_required' || data?.setupMode === true;
    const idOk = !data?.instance || data.instance === instance;
    const verOk = !version || !data?.version || data.version === version;
    if (isSetup && idOk && verOk) {
      return {
        ok: false,
        ready: false,
        setupRequired: true,
        provisioning: Boolean(allowSetupMode && initialSetup && secure),
        reason: 'setup mode is not ready for production',
      };
    }
  }
  return { ok: false, ready: false, provisioning: false, reason: `HTTP ${statusCode}` };
}
