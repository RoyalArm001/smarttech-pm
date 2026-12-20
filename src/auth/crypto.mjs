import crypto from 'node:crypto';
import { promisify } from 'node:util';

const argon2Async = typeof crypto.argon2 === 'function' ? promisify(crypto.argon2) : null;
const scryptAsync = promisify(crypto.scrypt);

// OWASP-aligned Argon2id parameters (32 MiB memory, 3 iterations, 1 thread, 32-byte tag)
const ARGON2_PARAMS = { memory: 32768, passes: 3, parallelism: 1, tagLength: 32 };

export const sha256Hex = data => crypto.createHash('sha256').update(data).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const randomUuid = () => crypto.randomUUID();

export function deriveSubkey(masterKey, info) {
  return Buffer.from(crypto.hkdfSync('sha256', masterKey, Buffer.from('smarttech-pm-hkdf-salt-v1'), Buffer.from(info), 32));
}

/* ================= Password Hashing (Argon2id + Legacy Scrypt Migration) ================= */
export async function hashPassword(plain) {
  const pw = String(plain);
  const nonce = crypto.randomBytes(16);
  if (argon2Async) {
    const tag = await argon2Async('argon2id', {
      message: pw,
      nonce,
      parallelism: ARGON2_PARAMS.parallelism,
      tagLength: ARGON2_PARAMS.tagLength,
      memory: ARGON2_PARAMS.memory,
      passes: ARGON2_PARAMS.passes,
    });
    const saltB64 = nonce.toString('base64').replace(/=+$/, '');
    const hashB64 = tag.toString('base64').replace(/=+$/, '');
    return `$argon2id$v=19$m=${ARGON2_PARAMS.memory},t=${ARGON2_PARAMS.passes},p=${ARGON2_PARAMS.parallelism}$${saltB64}$${hashB64}`;
  }
  const key = await scryptAsync(pw, nonce, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt2$${nonce.toString('hex')}$${key.toString('hex')}`;
}

export function hashPasswordSync(plain) {
  const pw = String(plain);
  const nonce = crypto.randomBytes(16);
  if (typeof crypto.argon2Sync === 'function') {
    const tag = crypto.argon2Sync('argon2id', {
      message: pw,
      nonce,
      parallelism: ARGON2_PARAMS.parallelism,
      tagLength: ARGON2_PARAMS.tagLength,
      memory: ARGON2_PARAMS.memory,
      passes: ARGON2_PARAMS.passes,
    });
    const saltB64 = nonce.toString('base64').replace(/=+$/, '');
    const hashB64 = tag.toString('base64').replace(/=+$/, '');
    return `$argon2id$v=19$m=${ARGON2_PARAMS.memory},t=${ARGON2_PARAMS.passes},p=${ARGON2_PARAMS.parallelism}$${saltB64}$${hashB64}`;
  }
  const key = crypto.scryptSync(pw, nonce, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt2$${nonce.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(plain, stored, { supportsArgon2 = Boolean(argon2Async) } = {}) {
  const s = String(stored || '');
  const pw = String(plain ?? '');
  if (!s) return { valid: false, needsRehash: false };

  if (s.startsWith('$argon2id$')) {
    if (!supportsArgon2) return { valid: false, needsRehash: false, unsupportedRuntime: true };
    // Format: $argon2id$v=19$m=...,t=...,p=...$<saltB64>$<hashB64>
    const parts = s.split('$');
    if (parts.length !== 6) return { valid: false, needsRehash: false };
    const params = Object.fromEntries(parts[3].split(',').map(kv => kv.split('=')));
    const memory = Number(params.m);
    const passes = Number(params.t);
    const parallelism = Number(params.p);
    if (!Number.isInteger(memory) || !Number.isInteger(passes) || !Number.isInteger(parallelism)) {
      return { valid: false, needsRehash: false };
    }
    const nonce = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (!nonce.length || !expected.length) return { valid: false, needsRehash: false };
    const actual = await argon2Async('argon2id', {
      message: pw,
      nonce,
      parallelism,
      tagLength: expected.length,
      memory,
      passes,
    });
    const valid = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    const needsRehash = valid && (memory < ARGON2_PARAMS.memory || passes < ARGON2_PARAMS.passes);
    return { valid, needsRehash };
  }

  if (s.startsWith('scrypt$') || s.startsWith('scrypt2$')) {
    const [scheme, saltHex, keyHex] = s.split('$');
    if (!saltHex || !keyHex) return { valid: false, needsRehash: false };
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(keyHex, 'hex');
    const opts = scheme === 'scrypt2' ? { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } : undefined;
    const actual = await scryptAsync(pw, salt, expected.length, opts);
    const valid = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    // Legacy weak scrypt$ must upgrade on every Node runtime (scrypt2$ on Node 22, $argon2id$ on Node 24+).
    const needsRehash = valid && (supportsArgon2 || scheme === 'scrypt');
    return { valid, needsRehash };
  }

  return { valid: false, needsRehash: false };
}

export const DUMMY_PASSWORD_HASH = hashPasswordSync(crypto.randomBytes(24).toString('hex'));

export function supportsArgon2Runtime() {
  return Boolean(argon2Async);
}

export function countArgon2PasswordHashes(db) {
  if (!db || db.engine === 'setup_memory') return 0;
  try {
    const hasUsers = db.engine === 'mysql'
      ? Boolean(db.get("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'users'"))
      : Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'"));
    if (!hasUsers) return 0;
    const row = db.get("SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL AND password_hash LIKE '$argon2id$%'");
    return Number(row?.n || 0);
  } catch {
    return 0;
  }
}

export function assertPasswordRuntimeCompatibility(db, { supportsArgon2 = Boolean(argon2Async) } = {}) {
  const argon2Count = countArgon2PasswordHashes(db);
  if (argon2Count > 0 && !supportsArgon2) {
    const err = new Error(
      `Unsupported Node.js runtime (${process.versions.node}): ${argon2Count} active $argon2id$ password hash(es) require Node.js >=24.7 with native crypto.argon2.`
    );
    err.code = 'UNSUPPORTED_NODE_DOWNGRADE_FOR_ARGON2';
    err.argon2Count = argon2Count;
    throw err;
  }
  return { ok: true, argon2Count, supportsArgon2 };
}

/* ================= AES-256-GCM Authenticated Encryption ================= */
export function encryptBuffer(plainBuf, key, aad = '') {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv, tag, encrypted };
}

export function decryptBuffer(encrypted, iv, tag, key, aad = '') {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

export function encryptField(value, key, aad = '') {
  if (value === undefined || value === null || value === '') return null;
  const { iv, tag, encrypted } = encryptBuffer(Buffer.from(String(value), 'utf8'), key, aad);
  return `enc:v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptField(stored, key, aad = '') {
  if (!stored) return '';
  if (!String(stored).startsWith('enc:v1:')) return String(stored);
  const [, , ivB64, tagB64, ctB64] = String(stored).split(':');
  if (!ivB64 || !tagB64 || !ctB64) throw new Error('Corrupted encrypted field format');
  const plain = decryptBuffer(
    Buffer.from(ctB64, 'base64url'),
    Buffer.from(ivB64, 'base64url'),
    Buffer.from(tagB64, 'base64url'),
    key,
    aad
  );
  return plain.toString('utf8');
}

/* ================= Signed Access JWT (HS256) & CSRF Tokens ================= */
const b64uJson = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');

export function signJwt(payload, secret, ttlSec) {
  const now = Math.floor(Date.now() / 1000);
  const full = { ...payload, iat: now, exp: now + ttlSec, jti: randomToken(12) };
  const head = b64uJson({ alg: 'HS256', typ: 'JWT' });
  const body = b64uJson(full);
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

export function verifyJwt(token, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [head, body, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    if (header.alg !== 'HS256' || header.typ !== 'JWT') return null;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!claims || typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000)) return null;
    return claims;
  } catch {
    return null;
  }
}

export function createCsrfToken(sessionId, secret) {
  const nonce = randomToken(16);
  const mac = crypto.createHmac('sha256', secret).update(`csrf:${sessionId}:${nonce}`).digest('base64url');
  return `${nonce}.${mac}`;
}

export function verifyCsrfToken(token, sessionId, secret) {
  if (typeof token !== 'string' || !sessionId) return false;
  const [nonce, mac] = token.split('.');
  if (!nonce || !mac) return false;
  const expected = crypto.createHmac('sha256', secret).update(`csrf:${sessionId}:${nonce}`).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ================= TOTP 2FA (RFC 6238, Base32, 6 digits, 30s step) ================= */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecret(bytes = 20) {
  const buf = crypto.randomBytes(bytes);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32(secret) {
  const clean = String(secret || '').toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 TOTP secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpCode(secret, timeMs = Date.now(), stepSec = 30) {
  const key = decodeBase32(secret);
  const counter = Math.floor(timeMs / 1000 / stepSec);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(secret, code, timeMs = Date.now(), window = 1) {
  const cleanCode = String(code || '').trim();
  if (!/^\d{6}$/.test(cleanCode)) return false;
  for (let w = -window; w <= window; w++) {
    const expected = generateTotpCode(secret, timeMs + w * 30_000);
    if (crypto.timingSafeEqual(Buffer.from(cleanCode), Buffer.from(expected))) return true;
  }
  return false;
}

/**
 * Returns the matched TOTP time-step (counter) or null. Callers store the last accepted step per user
 * and reject any step <= the stored one, so a code can never be replayed within its validity window.
 */
export function matchTotpStep(secret, code, timeMs = Date.now(), window = 1, stepSec = 30) {
  const cleanCode = String(code || '').trim();
  if (!/^\d{6}$/.test(cleanCode)) return null;
  const base = Math.floor(timeMs / 1000 / stepSec);
  let hit = null;
  for (let w = -window; w <= window; w++) {
    const expected = generateTotpCode(secret, (base + w) * stepSec * 1000, stepSec);
    if (crypto.timingSafeEqual(Buffer.from(cleanCode), Buffer.from(expected)) && hit === null) hit = base + w;
  }
  return hit;
}

export function buildOtpAuthUri(email, secret, issuer = 'SmartTechPM') {
  const label = encodeURIComponent(`${issuer}:${email}`);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
