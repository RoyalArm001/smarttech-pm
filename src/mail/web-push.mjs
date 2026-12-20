import crypto from 'node:crypto';
import net from 'node:net';
import { isLoopbackHost } from '../core/config.mjs';
import { decryptField, deriveSubkey, encryptField, sha256Hex } from '../auth/crypto.mjs';
import { utcNowSql } from '../db/db.mjs';
import { ensureSystemSettingsRow } from '../db/mysql-schema.mjs';
import { isMissingSchemaError } from '../auth/rbac.mjs';
import { HttpError } from '../core/validation.mjs';

const VAPID_AAD = 'system:web_push:vapid_private_key';
const MAX_PAYLOAD_BYTES = 3200;
const PUSH_TIMEOUT_MS = 8000;
const MAX_PERMANENT_FAILS = 5;

function vapidSubkey(cfg) {
  return deriveSubkey(cfg.dataKey, 'system-vapid-v1');
}

function pushAuthSubkey(cfg) {
  return deriveSubkey(cfg.dataKey, 'push-subscription-auth-v1');
}

function pushAuthAad(userId, endpointHash) {
  return `push:${userId}:${endpointHash}:auth`;
}

function leftPad32(buf) {
  if (buf.length === 32) return buf;
  if (buf.length > 32) return buf.subarray(buf.length - 32);
  return Buffer.concat([Buffer.alloc(32 - buf.length), buf]);
}

export function generateVapidKeyPair() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const x = leftPad32(Buffer.from(jwk.x, 'base64url'));
  const y = leftPad32(Buffer.from(jwk.y, 'base64url'));
  const d = leftPad32(Buffer.from(jwk.d, 'base64url'));
  return {
    publicKey: Buffer.concat([Buffer.from([0x04]), x, y]).toString('base64url'),
    privateKey: d.toString('base64url'),
  };
}

function isValidVapidPair(publicKey, privateKey) {
  try {
    const pub = Buffer.from(String(publicKey || ''), 'base64url');
    const priv = Buffer.from(String(privateKey || ''), 'base64url');
    if (pub.length !== 65 || pub[0] !== 0x04 || priv.length !== 32) return false;
    const x = pub.subarray(1, 33).toString('base64url');
    const y = pub.subarray(33, 65).toString('base64url');
    const d = priv.toString('base64url');
    crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x, y, d }, format: 'jwk' });
    return true;
  } catch {
    return false;
  }
}

function buildPrivateKeyObject(publicKey, privateKey) {
  const pub = Buffer.from(publicKey, 'base64url');
  const x = pub.subarray(1, 33).toString('base64url');
  const y = pub.subarray(33, 65).toString('base64url');
  const d = Buffer.from(privateKey, 'base64url').toString('base64url');
  return crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x, y, d }, format: 'jwk' });
}

function defaultVapidSubject(cfg) {
  const raw = String(cfg?.webPush?.subject || '').trim();
  if (/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/i.test(raw)) return raw;
  const email = String(cfg?.adminEmail || '').trim();
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return `mailto:${email}`;
  if (cfg?.appOrigin && cfg.appOrigin.startsWith('https://')) return cfg.appOrigin;
  return 'mailto:admin@bebest.am';
}

function makeVapidBundle(publicKey, privateKey, subject, source) {
  const bundle = {
    publicKey,
    subject,
    source,
    configured: true,
  };
  const keyObj = buildPrivateKeyObject(publicKey, privateKey);
  Object.defineProperty(bundle, 'privateKey', { value: privateKey, enumerable: false });
  Object.defineProperty(bundle, 'keyObject', { value: keyObj, enumerable: false });
  return bundle;
}

/**
 * Loads or generates a permanent P-256 VAPID keypair for Web Push.
 * Persists encrypted in MySQL `system_settings` so existing PWA subscriptions survive
 * updates, restarts, deployments, and rollbacks without requiring manual setup.
 */
export function ensureVapidKeys(db, cfg) {
  if (!cfg) return null;
  if (cfg._vapidKeys?.configured) return cfg._vapidKeys;

  const subject = defaultVapidSubject(cfg);
  const envPub = String(cfg.webPush?.publicKey || '').trim();
  const envPriv = String(cfg.webPush?.privateKey || '').trim();
  if (envPub && envPriv && isValidVapidPair(envPub, envPriv)) {
    const bundle = makeVapidBundle(envPub, envPriv, subject, 'env');
    Object.defineProperty(cfg, '_vapidKeys', { value: bundle, enumerable: false, writable: true, configurable: true });
    return bundle;
  }

  if (!db || db.isSetupMemory || cfg.setupMode || !cfg.dataKey) return null;

  let row = null;
  try {
    row = db.get('SELECT vapid_public_key, vapid_private_key_enc, vapid_subject FROM system_settings WHERE id = 1');
  } catch (err) {
    if (isMissingSchemaError(err)) return null;
    throw err;
  }

  if (row?.vapid_public_key && row?.vapid_private_key_enc) {
    try {
      const decPriv = decryptField(String(row.vapid_private_key_enc), vapidSubkey(cfg), VAPID_AAD);
      if (isValidVapidPair(row.vapid_public_key, decPriv)) {
        const effSubject = String(row.vapid_subject || '').trim() || subject;
        const bundle = makeVapidBundle(String(row.vapid_public_key).trim(), decPriv, effSubject, 'database');
        Object.defineProperty(cfg, '_vapidKeys', { value: bundle, enumerable: false, writable: true, configurable: true });
        return bundle;
      }
    } catch {
      // Fall through to regenerate if encryption key rotated
    }
  }

  const generated = generateVapidKeyPair();
  const encPriv = encryptField(generated.privateKey, vapidSubkey(cfg), VAPID_AAD);
  const nowSql = utcNowSql();
  try {
    ensureSystemSettingsRow(db, nowSql);
    db.run(
      `UPDATE system_settings
       SET vapid_public_key = CASE WHEN vapid_public_key = '' OR vapid_private_key_enc IS NULL THEN ? ELSE vapid_public_key END,
           vapid_private_key_enc = CASE WHEN vapid_public_key = '' OR vapid_private_key_enc IS NULL THEN ? ELSE vapid_private_key_enc END,
           vapid_subject = CASE WHEN vapid_subject = '' THEN ? ELSE vapid_subject END,
           updated_at = ?
       WHERE id = 1`,
      generated.publicKey,
      encPriv,
      subject,
      nowSql
    );
    // Re-read after upsert so concurrent workers settle on the exact same persisted keypair
    const persisted = db.get('SELECT vapid_public_key, vapid_private_key_enc, vapid_subject FROM system_settings WHERE id = 1');
    if (persisted?.vapid_public_key && persisted?.vapid_private_key_enc) {
      try {
        const decPriv = decryptField(String(persisted.vapid_private_key_enc), vapidSubkey(cfg), VAPID_AAD);
        if (isValidVapidPair(persisted.vapid_public_key, decPriv)) {
          const bundle = makeVapidBundle(String(persisted.vapid_public_key).trim(), decPriv, String(persisted.vapid_subject || '').trim() || subject, 'database');
          Object.defineProperty(cfg, '_vapidKeys', { value: bundle, enumerable: false, writable: true, configurable: true });
          return bundle;
        }
      } catch {
        // Stored key encrypted with a different key; fall back to in-memory pair without crashing boot
      }
    }
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
    return null;
  }

  const fallbackBundle = makeVapidBundle(generated.publicKey, generated.privateKey, subject, 'memory');
  Object.defineProperty(cfg, '_vapidKeys', { value: fallbackBundle, enumerable: false, writable: true, configurable: true });
  return fallbackBundle;
}

function isPrivateOrBlockedHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (isLoopbackHost(h)) return true;
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.localhost')) return true;
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] >= 224) return true;
  } else if (ipVer === 6) {
    if (h === '::' || h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('::ffff:')) {
      return true;
    }
  }
  return false;
}

export function validatePushEndpoint(rawEndpoint, cfg) {
  const raw = String(rawEndpoint || '').trim();
  if (!raw || raw.length > 1024) {
    throw new HttpError(400, 'Некорректный адрес push-подписки');
  }
  let u;
  try { u = new URL(raw); } catch {
    throw new HttpError(400, 'Некорректный URL push-подписки');
  }
  if (u.username || u.password) {
    throw new HttpError(400, 'Push endpoint не должен содержать учётные данные');
  }
  const allowLoopback = Boolean(cfg?.isTest && isLoopbackHost(u.hostname));
  if (u.protocol !== 'https:' && !(allowLoopback && u.protocol === 'http:')) {
    throw new HttpError(400, 'Push endpoint должен использовать HTTPS');
  }
  if (!allowLoopback && isPrivateOrBlockedHost(u.hostname)) {
    throw new HttpError(400, 'Запрещённый адрес push-сервиса');
  }
  return u.href;
}

export function validatePushKeys(keys) {
  if (!keys || typeof keys !== 'object') {
    throw new HttpError(400, 'Отсутствуют криптографические ключи push-подписки');
  }
  const p256dh = String(keys.p256dh || '').trim();
  const auth = String(keys.auth || '').trim();
  let pubBuf;
  let authBuf;
  try {
    pubBuf = Buffer.from(p256dh, 'base64url');
    authBuf = Buffer.from(auth, 'base64url');
  } catch {
    throw new HttpError(400, 'Некорректный формат ключей push-подписки');
  }
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
    throw new HttpError(400, 'Некорректный ключ p256dh push-подписки');
  }
  if (authBuf.length !== 16) {
    throw new HttpError(400, 'Некорректный ключ auth push-подписки');
  }
  return {
    p256dh: pubBuf.toString('base64url'),
    auth: authBuf.toString('base64url'),
  };
}

/**
 * Encrypts a UTF-8 Web Push payload using RFC 8291 / RFC 8188 `aes128gcm` content encoding.
 */
export function encryptWebPushPayload(plaintext, { p256dh, auth }) {
  const uaPublic = Buffer.from(p256dh, 'base64url');
  const authSecret = Buffer.from(auth, 'base64url');
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04 || authSecret.length !== 16) {
    throw new Error('Invalid Web Push subscriber key material');
  }
  const bodyBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext || ''), 'utf8');
  if (bodyBuf.length > MAX_PAYLOAD_BYTES) {
    throw new Error('Web Push payload exceeds maximum safe size');
  }

  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(); // 65-byte uncompressed P-256 point
  const sharedSecret = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  // Single final RFC 8188 record with delimiter 0x02
  const padded = Buffer.concat([bodyBuf, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const rsBuf = Buffer.alloc(4);
  rsBuf.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rsBuf, Buffer.from([asPublic.length]), asPublic]);
  return Buffer.concat([header, ciphertext]);
}

/**
 * Signs an RFC 8292 ES256 VAPID authorization header for the target push service origin.
 */
export function buildVapidHeaders(endpoint, vapid) {
  const audience = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify({ aud: audience, exp, sub: vapid.subject })).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), {
    key: vapid.keyObject,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return {
    Authorization: `vapid t=${signingInput}.${sig}, k=${vapid.publicKey}`,
  };
}

export function upsertPushSubscription(db, cfg, { userId, endpoint, keys, userAgent = '', appVersion = '' }) {
  const cleanEndpoint = validatePushEndpoint(endpoint, cfg);
  const cleanKeys = validatePushKeys(keys);
  const endpointHash = sha256Hex(cleanEndpoint);
  const authEnc = encryptField(cleanKeys.auth, pushAuthSubkey(cfg), pushAuthAad(userId, endpointHash));
  const cleanUa = String(userAgent || '').slice(0, 250);
  const cleanVer = String(appVersion || '').slice(0, 32);
  const nowSql = utcNowSql();

  db.run(
    `INSERT INTO push_subscriptions (
       user_id, endpoint_hash, endpoint, p256dh, auth_enc, user_agent, app_version,
       fail_count, last_error, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?)
     ON DUPLICATE KEY UPDATE
       user_id = VALUES(user_id),
       endpoint = VALUES(endpoint),
       p256dh = VALUES(p256dh),
       auth_enc = VALUES(auth_enc),
       user_agent = VALUES(user_agent),
       app_version = VALUES(app_version),
       fail_count = 0,
       last_error = '',
       updated_at = VALUES(updated_at)`,
    userId,
    endpointHash,
    cleanEndpoint,
    cleanKeys.p256dh,
    authEnc,
    cleanUa,
    cleanVer,
    nowSql,
    nowSql
  );

  const row = db.get('SELECT id FROM push_subscriptions WHERE endpoint_hash = ?', endpointHash);
  const count = Number(db.get('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', userId)?.n || 0);
  return { id: Number(row?.id || 0), count };
}

export function deletePushSubscription(db, userId, { endpoint = '', all = false } = {}) {
  if (all) {
    db.run('DELETE FROM push_subscriptions WHERE user_id = ?', userId);
  } else if (endpoint) {
    const hash = sha256Hex(String(endpoint).trim());
    db.run('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint_hash = ?', userId, hash);
  }
  return Number(db.get('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', userId)?.n || 0);
}

export function getUserPushSubscriptionCount(db, userId) {
  try {
    return Number(db.get('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', userId)?.n || 0);
  } catch (err) {
    if (isMissingSchemaError(err)) return 0;
    throw err;
  }
}

function buildCompactPayloadJson(item) {
  const payload = {
    notificationId: item.notificationId ?? null,
    type: String(item.type || 'task_updated').slice(0, 32),
    title: String(item.title || 'Smart Tech PM').slice(0, 140),
    body: String(item.body || '').slice(0, 280),
    tag: String(item.tag || (item.notificationId ? `smarttech-notif-${item.notificationId}` : 'smarttech-push')).slice(0, 64),
    url: String(item.url || '/#board').slice(0, 250),
    taskId: item.taskId ?? null,
    projectId: item.projectId ?? null,
    discussionId: item.discussionId ?? null,
    timestamp: Date.now(),
  };
  let buf = Buffer.from(JSON.stringify(payload), 'utf8');
  if (buf.length > MAX_PAYLOAD_BYTES) {
    payload.body = payload.body.slice(0, 120);
    payload.title = payload.title.slice(0, 90);
    buf = Buffer.from(JSON.stringify(payload), 'utf8');
  }
  return { payload, buf };
}

export async function sendSingleWebPush(sub, payloadItem, vapid, cfg) {
  if (typeof fetch !== 'function') return { ok: false, permanent: false, error: 'fetch unavailable' };
  const cleanEndpoint = validatePushEndpoint(sub.endpoint, cfg);
  const { payload, buf } = buildCompactPayloadJson(payloadItem);
  const encryptedBody = encryptWebPushPayload(buf, { p256dh: sub.p256dh, auth: sub.auth });
  const vapidHeaders = buildVapidHeaders(cleanEndpoint, vapid);
  const topic = String(payload.tag || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);

  const headers = {
    ...vapidHeaders,
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'aes128gcm',
    'Content-Length': String(encryptedBody.length),
    TTL: '86400',
    Urgency: 'high',
    ...(topic ? { Topic: topic } : {}),
  };

  const res = await fetch(cleanEndpoint, {
    method: 'POST',
    headers,
    body: encryptedBody,
    redirect: 'error',
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });

  if (res.status >= 200 && res.status < 300) {
    return { ok: true, status: res.status };
  }
  const permanent = res.status === 404 || res.status === 410 || res.status === 400;
  return { ok: false, status: res.status, permanent, error: `HTTP ${res.status}` };
}

/**
 * Dispatches Web Push notifications to all active browser/PWA subscriptions of the target users.
 * Non-blocking when called fire-and-forget; automatically removes expired (404/410) subscriptions.
 */
export async function sendWebPushBatch(db, cfg, deliveries = []) {
  if (!deliveries.length || !db || db.isSetupMemory) return { attempted: 0, delivered: 0, removed: 0, failedDeliveries: [] };
  const vapid = ensureVapidKeys(db, cfg);
  if (!vapid) return { attempted: 0, delivered: 0, removed: 0, failedDeliveries: [] };

  const userIds = [...new Set(deliveries.map(d => Number(d.userId)).filter(id => Number.isInteger(id) && id > 0))];
  if (!userIds.length) return { attempted: 0, delivered: 0, removed: 0, failedDeliveries: [] };

  let rows = [];
  try {
    const ph = userIds.map(() => '?').join(',');
    rows = db.all(
      `SELECT id, user_id AS userId, endpoint_hash AS endpointHash, endpoint, p256dh, auth_enc AS authEnc, fail_count AS failCount
       FROM push_subscriptions
       WHERE user_id IN (${ph})`,
      ...userIds
    );
  } catch (err) {
    if (isMissingSchemaError(err)) return { attempted: 0, delivered: 0, removed: 0, failedDeliveries: [] };
    return { attempted: 0, delivered: 0, removed: 0, failedDeliveries: [] };
  }
  if (!rows.length) return { attempted: 0, delivered: 0, removed: 0, failedDeliveries: [] };

  const byUser = new Map();
  const key = pushAuthSubkey(cfg);
  for (const r of rows) {
    if (cfg.isTest && !isLoopbackHost((() => { try { return new URL(r.endpoint).hostname; } catch { return ''; } })())) {
      continue;
    }
    let auth = '';
    try {
      auth = decryptField(r.authEnc, key, pushAuthAad(r.userId, r.endpointHash));
    } catch {
      continue;
    }
    if (!byUser.has(r.userId)) byUser.set(r.userId, []);
    byUser.get(r.userId).push({ ...r, auth });
  }

  const jobs = [];
  for (const d of deliveries) {
    const subs = byUser.get(Number(d.userId)) || [];
    for (const sub of subs) {
      jobs.push({ sub, item: d });
    }
  }
  if (!jobs.length) return { attempted: 0, delivered: 0, removed: 0, failedDeliveries: [] };

  let delivered = 0;
  let removed = 0;
  const failedDeliveries = [];
  const results = await Promise.allSettled(jobs.map(j => sendSingleWebPush(j.sub, j.item, vapid, cfg)));
  const nowSql = utcNowSql();

  for (let i = 0; i < results.length; i++) {
    const { sub } = jobs[i];
    const r = results[i];
    if (r.status === 'fulfilled' && r.value.ok) {
      delivered++;
      try {
        db.run(
          "UPDATE push_subscriptions SET last_success_at = ?, fail_count = 0, last_error = '', updated_at = ? WHERE id = ?",
          nowSql, nowSql, sub.id
        );
      } catch { /* ignore */ }
    } else {
      const permanent = r.status === 'fulfilled' && Boolean(r.value.permanent);
      const status = r.status === 'fulfilled' ? Number(r.value.status || 0) : 0;
      const errMsg = r.status === 'fulfilled' ? r.value.error : String(r.reason?.message || 'Push send failed');
      const nextFails = Number(sub.failCount || 0) + 1;
      failedDeliveries.push({ userId: Number(sub.userId || jobs[i].item?.userId || 0), status, error: errMsg });
      try {
        if (permanent || nextFails >= MAX_PERMANENT_FAILS) {
          db.run('DELETE FROM push_subscriptions WHERE id = ?', sub.id);
          removed++;
        } else {
          db.run(
            'UPDATE push_subscriptions SET fail_count = ?, last_error = ?, updated_at = ? WHERE id = ?',
            nextFails, errMsg.slice(0, 240), nowSql, sub.id
          );
        }
      } catch { /* ignore */ }
    }
  }

  return { attempted: jobs.length, delivered, removed, failedDeliveries };
}
