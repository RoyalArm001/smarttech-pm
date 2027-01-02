import crypto from 'node:crypto';
import { utcNowSql, utcShiftSql } from '../db/db.mjs';
import {
  buildOtpAuthUri,
  createCsrfToken,
  decryptField,
  deriveSubkey,
  DUMMY_PASSWORD_HASH,
  encryptField,
  generateTotpSecret,
  hashPassword,
  matchTotpStep,
  randomToken,
  randomUuid,
  sha256Hex,
  signJwt,
  verifyCsrfToken,
  verifyJwt,
  verifyPassword,
} from './crypto.mjs';
import { isMailConfigured, sendMail } from '../mail/mail.mjs';
import { markPresenceSessionEnded, recordPresenceLogin, touchPresenceFromAuth } from '../routes/presence.mjs';
import { normalizeServerLang, renderPasswordResetEmail } from '../core/i18n-server.mjs';
import { recordEmployeeIncident } from '../diagnostics/monitoring-and-incidents.mjs';
import { consumeSetupToken } from '../routes/setup.mjs';
import { resolveUserPermissions } from './rbac.mjs';
import { HttpError, validatePassword } from '../core/validation.mjs';

/* ================= Login protection parameters ================= */
const RATE_WINDOW_MS = 15 * 60_000;
const MAX_IP_FAILS = 30; // failed logins from one source IP (any account) per window
const IP_BLOCK_MS = 15 * 60_000;
const MAX_PAIR_FAILS = 5; // failed logins for one (IP, account) pair per window
const PAIR_BLOCK_MS = 15 * 60_000;
const PAIR_FREE_FAILS = 2; // progressive delay starts after this many failures
const PAIR_MAX_DELAY_MS = 30_000;
const ACCOUNT_WINDOW_MS = 60 * 60_000;
const ACCOUNT_ATTACK_THRESHOLD = 20; // failures per hour across ALL IPs => distributed attack suspected
const TRUSTED_DEVICE_DAYS = 90;
const SUSPICIOUS_NOTICE_INTERVAL_MS = 6 * 3600_000;

const MFA_CHALLENGE_TTL_MS = 5 * 60_000;
const MFA_PENDING_TTL_MS = 10 * 60_000;
const PASSWORD_RESET_TTL_MS = 30 * 60_000;
export const ACTIVATION_TTL_MS = 24 * 60 * 60_000;
const RESET_PER_ACCOUNT_PER_HOUR = 3;
const RESET_PER_IP_PER_HOUR = 10;

export const DEVICE_COOKIE = 'dt';

export function mfaSubkey(cfg) {
  return deriveSubkey(cfg.dataKey, 'mfa-totp-secret-v1');
}

export function piiSubkey(cfg) {
  return deriveSubkey(cfg.dataKey, 'employee-pii-v1');
}

export function parseCookies(header = '') {
  const out = Object.create(null);
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      const k = part.slice(0, i).trim();
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip malformed cookie */ }
    }
  }
  return out;
}

export function buildCookieHeaders(cfg, sidValue, csrfValue, maxAgeSec) {
  const sec = cfg.cookieSecure ? '; Secure' : '';
  return [
    `sid=${sidValue}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${sec}`,
    `csrf_token=${csrfValue}; Path=/; SameSite=Strict; Max-Age=${maxAgeSec}${sec}`,
  ];
}

function deviceCookieHeader(cfg, value, maxAgeSec) {
  const sec = cfg.cookieSecure ? '; Secure' : '';
  return `${DEVICE_COOKIE}=${value}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${sec}`;
}

function appendSetCookie(res, values) {
  const prev = res.getHeader('Set-Cookie');
  const list = prev ? (Array.isArray(prev) ? prev : [String(prev)]) : [];
  res.setHeader('Set-Cookie', [...list, ...values]);
}

/** Roles that must use MFA when REQUIRE_MFA_FOR_PRIVILEGED is in force. */
export function needsMfaEnrollment(cfg, user) {
  const enabled = user?.mfa_enabled ?? user?.mfaEnabled;
  return Boolean(cfg.requireMfaForPrivileged && cfg.mfaPrivilegedRoles.has(user?.access) && !enabled);
}

/* ================= Persistent rate-limit buckets ================= */
export function getBucket(db, key) {
  return db.get('SELECT attempts, first_attempt_at, blocked_until FROM login_rate_limits WHERE bucket_key = ?', key);
}

export function bumpBucket(db, key, windowMs, now = Date.now()) {
  const row = getBucket(db, key);
  if (!row || now - row.first_attempt_at > windowMs) {
    db.run(
      `INSERT INTO login_rate_limits (bucket_key, attempts, first_attempt_at, blocked_until, updated_at)
       VALUES (?, 1, ?, NULL, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET attempts = 1, first_attempt_at = excluded.first_attempt_at,
         blocked_until = NULL, updated_at = excluded.updated_at`,
      key, now, now
    );
    return 1;
  }
  db.run('UPDATE login_rate_limits SET attempts = attempts + 1, updated_at = ? WHERE bucket_key = ?', now, key);
  return row.attempts + 1;
}

export function blockBucket(db, key, untilMs) {
  db.run('UPDATE login_rate_limits SET blocked_until = ?, updated_at = ? WHERE bucket_key = ?', untilMs, Date.now(), key);
}

function tooMany(message, retryAfterMs, code = 'RATE_LIMIT') {
  const err = new HttpError(429, message, code);
  err.retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return err;
}

export function assertNotBlocked(db, key, message, now = Date.now()) {
  const row = getBucket(db, key);
  if (row?.blocked_until && row.blocked_until > now) {
    throw tooMany(message, row.blocked_until - now);
  }
}

export function accountUnderAttack(db, email, now = Date.now()) {
  const row = getBucket(db, `acct:${email}`);
  return Boolean(row && now - row.first_attempt_at <= ACCOUNT_WINDOW_MS && row.attempts >= ACCOUNT_ATTACK_THRESHOLD);
}

/** Clears every login-protection bucket for an account (admin unlock / successful password reset). */
export function clearLoginProtection(db, email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return;
  db.run(
    'DELETE FROM login_rate_limits WHERE bucket_key IN (?, ?) OR bucket_key LIKE ?',
    `acct:${e}`, `email:${e}`, `pair:%|${e}`
  );
  db.run('UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE email = ?', e);
}

export function cleanupExpiredAuthState(db) {
  const now = Date.now();
  db.run('DELETE FROM sessions WHERE expires_at < ? AND (refresh_expires_at IS NULL OR refresh_expires_at < ?)', now, now);
  db.run('DELETE FROM mfa_challenges WHERE expires_at < ?', now);
  db.run('DELETE FROM password_resets WHERE expires_at < ?', now);
  try { db.run('DELETE FROM account_activations WHERE expires_at < ?', now); } catch { /* pre-014 */ }
  db.run('DELETE FROM login_rate_limits WHERE updated_at < ?', now - 24 * 3600_000);
  db.run('DELETE FROM trusted_devices WHERE expires_at < ?', now);
  db.run('UPDATE users SET mfa_pending_secret_enc = NULL, mfa_pending_expires_at = NULL WHERE mfa_pending_expires_at < ?', now);
  try {
    const cutoffSql = new Date(now - 7 * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
    db.run(
      `DELETE FROM mcp_oauth_clients
       WHERE is_dynamic = 1 AND updated_at < ?
         AND client_id NOT IN (SELECT DISTINCT client_id FROM mcp_connections WHERE revoked_at IS NULL)
         AND client_id NOT IN (SELECT DISTINCT client_id FROM mcp_oauth_codes WHERE consumed_at IS NULL)`,
      cutoffSql
    );
  } catch { /* non-fatal on pre-019 schemas */ }
}

/* ================= Trusted devices (anti-lockout) ================= */
function findTrustedDevice(db, rawToken, userId) {
  if (typeof rawToken !== 'string' || rawToken.length < 20 || rawToken.length > 200) return null;
  return db.get(
    'SELECT id FROM trusted_devices WHERE token_hash = ? AND user_id = ? AND expires_at > ?',
    sha256Hex(rawToken), userId, Date.now()
  );
}

function rememberDevice(db, userId, presentedToken) {
  const now = Date.now();
  const existing = presentedToken ? findTrustedDevice(db, presentedToken, userId) : null;
  if (existing) {
    db.run('UPDATE trusted_devices SET last_used_at = ? WHERE id = ?', now, existing.id);
    return presentedToken;
  }
  const raw = randomToken(32);
  db.run(
    'INSERT INTO trusted_devices (user_id, token_hash, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    userId, sha256Hex(raw), now, now, now + TRUSTED_DEVICE_DAYS * 86_400_000
  );
  return raw;
}

export function readDeviceToken(req, body) {
  const fromBody = typeof body?.deviceToken === 'string' ? body.deviceToken : '';
  return fromBody || parseCookies(req?.headers?.cookie)[DEVICE_COOKIE] || '';
}

export function attachDeviceCookie(res, cfg, deviceToken) {
  if (!deviceToken) return;
  appendSetCookie(res, [deviceCookieHeader(cfg, deviceToken, TRUSTED_DEVICE_DAYS * 86400)]);
}

/* ================= Session Creation & Token Issuance ================= */
function issueSessionTokens(db, cfg, { user, clientType, ip, userAgent, restricted = false, staySignedIn = false }) {
  const now = Date.now();
  const sessionId = randomUuid();
  const tokenFamily = randomUuid();
  const restrictedTtlMs = cfg.restrictedSessionMinutes * 60_000;
  const accessTtlSec = restricted ? Math.min(cfg.accessTokenTtlSec, cfg.restrictedSessionMinutes * 60) : cfg.accessTokenTtlSec;
  const accessToken = signJwt({ sub: user.id, sid: sessionId, role: user.access }, cfg.authSecret, accessTtlSec);
  // The marker is covered by token_hash. Editing a normal cookie cannot extend its session.
  const rememberedWeb = clientType === 'web' && staySignedIn === true && !restricted &&
    !user.must_change_password && !user.mustChangePassword;
  const rawSessionSecret = (rememberedWeb ? 'r1.' : '') + randomToken(32);
  const rawRefresh = restricted ? null : randomToken(36);
  const webExpiresAt = now + (restricted ? restrictedTtlMs : cfg.sessionIdleHours * 3600_000);
  const refreshExpiresAt = restricted ? null : now + cfg.refreshTokenDays * 86_400_000;

  db.run(
    `INSERT INTO sessions (id, token_hash, token_family, refresh_token_hash, user_id, client_type, ip_address, user_agent,
                           created_at, last_used_at, expires_at, refresh_expires_at, mfa_restricted)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    sessionId,
    sha256Hex(rawSessionSecret),
    tokenFamily,
    rawRefresh ? sha256Hex(rawRefresh) : null,
    user.id,
    clientType,
    String(ip || '').slice(0, 100),
    String(userAgent || '').slice(0, 250),
    now,
    now,
    restricted || (clientType === 'web' && !rememberedWeb) ? webExpiresAt : refreshExpiresAt,
    refreshExpiresAt,
    restricted ? 1 : 0
  );
  recordPresenceLogin(db, { userId: user.id, sessionId, clientType, userAgent, nowMs: now });

  return {
    sessionId,
    rawSessionSecret,
    accessToken,
    refreshToken: rawRefresh,
    expiresIn: accessTtlSec,
    refreshExpiresAt,
    restricted,
    csrfToken: createCsrfToken(sessionId, cfg.authSecret),
  };
}

export function issueDirectWebSession(db, cfg, { user, ip = '', userAgent = '', restricted = false }) {
  const issued = issueSessionTokens(db, cfg, { user, clientType: 'web', ip, userAgent, restricted: Boolean(restricted) });
  return { issued, deviceToken: restricted ? '' : rememberDevice(db, user.id, '') };
}

export function attachWebAuthCookies(res, cfg, issued) {
  const maxAge = issued.restricted ? cfg.restrictedSessionMinutes * 60 : cfg.refreshTokenDays * 86400;
  appendSetCookie(res, buildCookieHeaders(cfg, issued.rawSessionSecret, issued.csrfToken, maxAge));
}

export function clearWebAuthCookies(res, cfg) {
  appendSetCookie(res, buildCookieHeaders(cfg, '', '', 0));
}

const MAIL_APP_CLIENTS = {
  windows: 'mail-bebest-windows',
  android: 'mail-bebest-android',
};
const MAIL_APP_SCOPE = 'mail.app';
const MAIL_APP_CODE_TTL_MS = 180_000;

function parseSqlUtcMsSafe(sqlStr) {
  if (!sqlStr) return 0;
  const s = String(sqlStr).trim();
  const iso = s.includes('T') ? s : `${s.replace(' ', 'T')}${s.endsWith('Z') ? '' : 'Z'}`;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function validateMailAppRedirectUri(platform, rawUri) {
  const uri = String(rawUri || '').trim();
  if (platform === 'android') {
    if (uri !== 'mailbebest://callback') {
      throw new HttpError(400, 'Недопустимый redirectUri для Android', 'INVALID_REDIRECT_URI');
    }
    return uri;
  }
  if (platform === 'windows') {
    const m = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):(\d{4,5})\/callback$/.exec(uri);
    const port = m ? Number(m[1]) : 0;
    if (!m || !Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new HttpError(400, 'Недопустимый loopback redirectUri для Windows', 'INVALID_REDIRECT_URI');
    }
    return uri;
  }
  throw new HttpError(400, 'Недопустимая платформа Mail Bebest', 'INVALID_PLATFORM');
}

export function issueMailAppAuthCode(db, { user, platform, redirectUri, codeChallenge, state, ip = '', userAgent = '' }) {
  const normPlatform = String(platform || '').trim().toLowerCase();
  const clientId = MAIL_APP_CLIENTS[normPlatform];
  if (!clientId) throw new HttpError(400, 'Недопустимая платформа Mail Bebest', 'INVALID_PLATFORM');
  const validRedirect = validateMailAppRedirectUri(normPlatform, redirectUri);
  const challenge = String(codeChallenge || '').trim();
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
    throw new HttpError(400, 'Некорректный PKCE codeChallenge (S256)', 'INVALID_PKCE');
  }
  const cleanState = String(state || '').trim();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(cleanState)) {
    throw new HttpError(400, 'Некорректный параметр state', 'INVALID_STATE');
  }

  const rawCode = randomToken(32);
  const codeHash = sha256Hex(rawCode);
  const nowSql = utcNowSql();
  const expiresSql = utcShiftSql(MAIL_APP_CODE_TTL_MS);

  db.run(
    `INSERT INTO mcp_oauth_codes (
       code_hash, client_id, user_id, redirect_uri, scope, resource,
       code_challenge, code_challenge_method, mfa_verified, expires_at, created_at
     ) VALUES (?, ?, ?, ?, ?, '', ?, 'S256', 1, ?, ?)`,
    codeHash,
    clientId,
    user.id,
    validRedirect,
    MAIL_APP_SCOPE,
    challenge,
    expiresSql,
    nowSql
  );

  db.appendAuditLog({
    actorUserId: user.id,
    actorRole: user.access,
    action: 'auth.mail_app_code_issued',
    targetType: 'user',
    targetId: user.id,
    status: 'success',
    ipAddress: ip,
    userAgent,
    details: { platform: normPlatform, clientId },
  });

  const redirect = new URL(validRedirect);
  redirect.searchParams.set('code', rawCode);
  redirect.searchParams.set('state', cleanState);
  return {
    ok: true,
    code: rawCode,
    state: cleanState,
    redirectUrl: redirect.toString(),
    expiresIn: Math.floor(MAIL_APP_CODE_TTL_MS / 1000),
  };
}

export function exchangeMailAppAuthCode(db, cfg, { platform, code, redirectUri, codeVerifier, ip = '', userAgent = '' }) {
  const normPlatform = String(platform || '').trim().toLowerCase();
  const expectedClientId = MAIL_APP_CLIENTS[normPlatform];
  if (!expectedClientId) throw new HttpError(400, 'Недопустимая платформа Mail Bebest', 'INVALID_PLATFORM');
  const rawCode = String(code || '').trim();
  const verifier = String(codeVerifier || '').trim();
  const validRedirect = validateMailAppRedirectUri(normPlatform, redirectUri);
  if (!rawCode || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
    throw new HttpError(400, 'Отсутствуют обязательные параметры авторизации', 'INVALID_REQUEST');
  }

  const codeHash = sha256Hex(rawCode);
  const codeRow = db.get('SELECT * FROM mcp_oauth_codes WHERE code_hash = ?', codeHash);
  if (!codeRow || codeRow.scope !== MAIL_APP_SCOPE || codeRow.client_id !== expectedClientId) {
    throw new HttpError(400, 'Недействительный код авторизации', 'INVALID_GRANT');
  }
  if (codeRow.consumed_at) {
    db.appendAuditLog({
      actorUserId: codeRow.user_id,
      actorRole: null,
      action: 'auth.mail_app_replay_detected',
      targetType: 'user',
      targetId: codeRow.user_id,
      status: 'denied',
      ipAddress: ip,
      userAgent,
      details: { platform: normPlatform },
    });
    throw new HttpError(400, 'Код авторизации уже использован', 'INVALID_GRANT');
  }
  if (parseSqlUtcMsSafe(codeRow.expires_at) < Date.now()) {
    throw new HttpError(400, 'Срок действия кода авторизации истёк', 'INVALID_GRANT');
  }
  if (codeRow.redirect_uri !== validRedirect) {
    throw new HttpError(400, 'Несовпадение redirect_uri', 'INVALID_GRANT');
  }

  const expectedChallenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const actualBuf = Buffer.from(expectedChallenge, 'utf8');
  const expectedBuf = Buffer.from(String(codeRow.code_challenge || ''), 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new HttpError(400, 'Проверка PKCE не пройдена', 'INVALID_GRANT');
  }

  const userRow = db.get(
    `SELECT id, name, title, email, access, active, mfa_enabled, must_change_password, permissions_json,
            COALESCE(account_status, 'active') AS account_status, deleted_at
     FROM users WHERE id = ?`,
    codeRow.user_id
  );
  if (!userRow || !userRow.active || userRow.deleted_at || userRow.account_status !== 'active' || userRow.must_change_password) {
    throw new HttpError(403, 'Учётная запись неактивна или требует смены пароля', 'ACCESS_DENIED');
  }
  if (needsMfaEnrollment(cfg, userRow)) {
    throw new HttpError(403, 'Необходимо сначала настроить 2FA в веб-версии bebest.am', 'MFA_SETUP_REQUIRED');
  }

  const nowSql = utcNowSql();
  const authUser = toAuthUser({
    ...userRow,
    mfaEnabled: Boolean(userRow.mfa_enabled),
    mustChangePassword: Boolean(userRow.must_change_password),
    permissionsJson: userRow.permissions_json,
  });

  db.tx(() => {
    const upd = db.run(
      'UPDATE mcp_oauth_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL',
      nowSql,
      codeHash
    );
    if (!upd?.changes) {
      throw new HttpError(400, 'Код авторизации уже использован', 'INVALID_GRANT');
    }
  });

  const issued = issueSessionTokens(db, cfg, { user: authUser, clientType: 'mobile', ip, userAgent, restricted: false });
  db.appendAuditLog({
    actorUserId: authUser.id,
    actorRole: authUser.access,
    action: 'auth.mail_app_login',
    targetType: 'session',
    targetId: issued.sessionId,
    status: 'success',
    ipAddress: ip,
    userAgent,
    details: { platform: normPlatform, clientId: expectedClientId },
  });
  return { user: authUser, issued };
}

/* ================= Authenticate Request (Cookie + CSRF or Bearer JWT) ================= */
function toAuthUser(row) {
  const rawPerms = row.permissionsJson ?? row.permissions_json ?? null;
  return {
    id: row.id,
    name: row.name,
    title: row.title,
    email: row.email,
    access: row.access,
    mfaEnabled: Boolean(row.mfaEnabled),
    mustChangePassword: Boolean(row.mustChangePassword),
    hasCustomPermissions: Boolean(rawPerms),
    permissions: resolveUserPermissions(row.access, rawPerms),
  };
}

export function authenticateRequest(db, cfg, req) {
  const authHeader = String(req.headers.authorization || '');
  const now = Date.now();

  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    const claims = verifyJwt(token, cfg.authSecret);
    if (!claims || !claims.sid || !claims.sub) return null;
    const row = db.get(
      `SELECT s.id AS sid, s.revoked_at AS revokedAt, s.expires_at AS exp, s.client_type AS clientType,
              s.mfa_restricted AS mfaRestricted,
              u.id, u.name, u.title, u.email, u.access, u.active, u.mfa_enabled AS mfaEnabled,
              u.must_change_password AS mustChangePassword, u.permissions_json AS permissionsJson,
              COALESCE(u.account_status, 'active') AS accountStatus,
              u.deleted_at AS deletedAt
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = ? AND s.user_id = ?`,
      claims.sid, claims.sub
    );
    if (!row || row.revokedAt || row.exp < now || !row.active || row.deletedAt || (row.accountStatus ?? 'active') !== 'active') return null;
    db.run('UPDATE sessions SET last_used_at = ? WHERE id = ?', now, row.sid);
    const reqUrl = String(req.url || '');
    const isPassivePresenceSkip = /^\/api(?:\/v1)?\/(state|presence\/|admin\/diagnostics|admin\/nextcloud\/dashboard|notifications|health|client-version)/i.test(reqUrl);
    if (!isPassivePresenceSkip) {
      touchPresenceFromAuth(db, {
        userId: row.id,
        sessionId: row.sid,
        clientType: row.clientType || 'mobile',
        userAgent: req.headers['user-agent'] || '',
        isInteractive: true,
        nowMs: now,
      });
    }
    const user = toAuthUser(row);
    return {
      authType: 'bearer',
      sessionId: row.sid,
      sessionRestricted: Boolean(row.mfaRestricted),
      restricted: Boolean(row.mfaRestricted) || needsMfaEnrollment(cfg, user),
      user,
    };
  }

  const cookies = parseCookies(req.headers.cookie);
  const sidCookie = cookies.sid;
  if (!sidCookie) return null;

  const row = db.get(
    `SELECT s.id AS sid, s.revoked_at AS revokedAt, s.expires_at AS exp, s.last_used_at AS lastUsedAt, s.client_type AS clientType,
            s.refresh_expires_at AS rememberUntil,
            s.mfa_restricted AS mfaRestricted,
            u.id, u.name, u.title, u.email, u.access, u.active, u.mfa_enabled AS mfaEnabled,
            u.must_change_password AS mustChangePassword, u.permissions_json AS permissionsJson,
            COALESCE(u.account_status, 'active') AS accountStatus,
            u.deleted_at AS deletedAt
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    sha256Hex(sidCookie)
  );
  if (!row || row.revokedAt || row.exp < now || !row.active || row.deletedAt || (row.accountStatus ?? 'active') !== 'active') return null;

  // A remembered browser has a fixed server-side deadline. It still obeys revocation,
  // account status and MFA rules. Never roll the deadline on background polling.
  const remembered = row.clientType === 'web' && !row.mfaRestricted && sidCookie.startsWith('r1.');
  if (remembered && (!row.rememberUntil || row.rememberUntil <= now)) return null;
  if (!remembered && now - row.lastUsedAt > cfg.sessionIdleHours * 3600_000) {
    db.run("UPDATE sessions SET revoked_at = ?, revoked_reason = 'idle_timeout' WHERE id = ?", now, row.sid);
    markPresenceSessionEnded(db, { sessionId: row.sid, userId: row.id, reason: 'expired', nowMs: now });
    return null;
  }

  // Restricted (MFA enrolment) sessions have a fixed short lifetime and are never extended.
  if (row.mfaRestricted || remembered) {
    db.run('UPDATE sessions SET last_used_at = ? WHERE id = ?', now, row.sid);
  } else {
    db.run('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE id = ?', now, now + cfg.sessionIdleHours * 3600_000, row.sid);
  }
  const reqUrl = String(req.url || '');
  const isPassivePresenceSkip = /^\/api(?:\/v1)?\/(state|presence\/|admin\/diagnostics|admin\/nextcloud\/dashboard|notifications|health|client-version)/i.test(reqUrl);
  if (!isPassivePresenceSkip) {
    touchPresenceFromAuth(db, {
      userId: row.id,
      sessionId: row.sid,
      clientType: 'web',
      userAgent: req.headers['user-agent'] || '',
      isInteractive: true,
      nowMs: now,
    });
  }
  const user = toAuthUser(row);
  return {
    authType: 'cookie',
    sessionId: row.sid,
    csrfCookie: cookies.csrf_token || '',
    sessionRestricted: Boolean(row.mfaRestricted),
    restricted: Boolean(row.mfaRestricted) || needsMfaEnrollment(cfg, user),
    user,
  };
}

export function verifyCookieCsrf(cfg, req, authCtx, effectiveHost = req.headers.host) {
  if (!authCtx || authCtx.authType !== 'cookie') return;
  const headerToken = String(req.headers['x-csrf-token'] || '');
  if (!headerToken || !verifyCsrfToken(headerToken, authCtx.sessionId, cfg.authSecret)) {
    throw new HttpError(403, 'Недействительный CSRF-токен');
  }
  // Defense-in-depth Origin check when provided by browser (supports trusted proxy X-Forwarded-Host)
  const origin = req.headers.origin;
  const host = String(effectiveHost || req.headers.host || '').trim().toLowerCase();
  if (origin && host) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (originHost !== host && !cfg.corsOrigins.has(origin)) {
        throw new HttpError(403, 'Несовпадение Origin заголовка');
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(403, 'Некорректный Origin');
    }
  }
}

/* ================= Security notifications ================= */
function shouldNotify(db, userId, kind, intervalMs) {
  const now = Date.now();
  const row = db.get('SELECT last_sent_at FROM security_notifications WHERE user_id = ? AND kind = ?', userId, kind);
  if (row && now - row.last_sent_at < intervalMs) return false;
  db.run(
    `INSERT INTO security_notifications (user_id, kind, last_sent_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id, kind) DO UPDATE SET last_sent_at = excluded.last_sent_at`,
    userId, kind, now
  );
  return true;
}

function deliverInBackground(db, cfg, { userId, to, subject, text, auditAction }) {
  if (!isMailConfigured(cfg)) {
    db.appendAuditLog({ action: auditAction, targetType: 'user', targetId: userId, status: 'failure', details: { reason: 'smtp_not_configured' } });
    return;
  }
  sendMail(cfg, { to, subject, text }).then(
    () => {
      try {
        db.appendAuditLog({ action: auditAction, targetType: 'user', targetId: userId, status: 'success' });
      } catch { /* database may be closing */ }
    },
    err => {
      try {
        db.appendAuditLog({ action: auditAction, targetType: 'user', targetId: userId, status: 'failure', details: { error: String(err.message).slice(0, 160) } });
      } catch { /* database may be closing */ }
    }
  );
}

function reportSuspiciousActivity(db, cfg, user, ip, userAgent) {
  db.appendAuditLog({
    actorUserId: null,
    action: 'auth.suspicious_activity',
    targetType: 'user',
    targetId: user.id,
    status: 'denied',
    ipAddress: ip,
    userAgent,
    details: { reason: 'distributed_failed_logins', threshold: ACCOUNT_ATTACK_THRESHOLD },
  });
  if (!shouldNotify(db, user.id, 'suspicious_login', SUSPICIOUS_NOTICE_INTERVAL_MS)) return;
  deliverInBackground(db, cfg, {
    userId: user.id,
    to: user.email,
    subject: 'Smart Tech PM: подозрительные попытки входа',
    text: [
      `Здравствуйте, ${user.name}!`,
      '',
      'Зафиксировано много неудачных попыток входа в вашу учётную запись Smart Tech PM.',
      'Вход с новых устройств временно ограничен. С устройств, с которых вы уже входили, вход работает как обычно.',
      '',
      'Если это были не вы, ничего делать не нужно, но рекомендуем включить двухфакторную аутентификацию.',
      'Если вы не можете войти, воспользуйтесь восстановлением пароля на странице входа.',
    ].join('\n'),
    auditAction: 'auth.suspicious_login_notice',
  });
}

/* ================= Login ================= */
export async function loginWithPassword(db, cfg, { email, password, clientType = 'web', staySignedIn = false, ip = '', userAgent = '', deviceToken = '' }) {
  if (!['web', 'mobile'].includes(clientType)) throw new HttpError(400, 'Недопустимый тип клиента');
  const normEmail = String(email || '').trim().toLowerCase().slice(0, 254);
  const pw = typeof password === 'string' ? password : '';
  const ipKey = `ip:${ip || 'unknown'}`;
  const pairKey = `pair:${ip || 'unknown'}|${normEmail || 'empty'}`;
  const acctKey = `acct:${normEmail || 'empty'}`;
  const now = Date.now();

  assertNotBlocked(db, ipKey, 'Слишком много неудачных попыток входа с вашего адреса. Попробуйте позже.', now);
  assertNotBlocked(db, pairKey, 'Слишком много неудачных попыток. Повторите позже.', now);

  const user = db.get(
    `SELECT id, name, title, email, password_hash, access, active, must_change_password, mfa_enabled, permissions_json,
            COALESCE(account_status, 'active') AS account_status, deleted_at
     FROM users WHERE email = ?`,
    normEmail
  );
  const trusted = user ? Boolean(findTrustedDevice(db, deviceToken, user.id)) : false;

  // Distributed attack on this account: only devices that already logged in successfully may try.
  // The attacker cannot lock out the owner (trusted devices and e-mail recovery keep working).
  if (!trusted && accountUnderAttack(db, normEmail, now)) {
    await verifyPassword(pw, DUMMY_PASSWORD_HASH);
    db.appendAuditLog({
      actorUserId: null,
      action: 'auth.login_blocked',
      targetType: 'user',
      targetId: user?.id ?? normEmail,
      status: 'denied',
      ipAddress: ip,
      userAgent,
      details: { reason: 'account_protection_untrusted_device' },
    });
    throw tooMany(
      'Вход с нового устройства временно ограничен из-за подозрительной активности. Войдите с устройства, которым уже пользовались, или восстановите пароль по email.',
      ACCOUNT_WINDOW_MS,
      'ACCOUNT_PROTECTED'
    );
  }

  const isDeletedAccount = Boolean(user && (user.deleted_at || String(user.account_status || 'active') === 'deleted'));
  const isNonLoginHash = Boolean(user && (/^!(?:pending|deleted):/.test(String(user.password_hash || ''))));
  const verifyRes = (user && !isNonLoginHash && !isDeletedAccount)
    ? await verifyPassword(pw, user.password_hash)
    : (await verifyPassword(pw, DUMMY_PASSWORD_HASH), { valid: false, needsRehash: false });

  if (user && user.active && !isDeletedAccount && String(user.account_status || 'active') === 'pending_activation') {
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'auth.login_denied_pending',
      targetType: 'user',
      targetId: user.id,
      status: 'denied',
      ipAddress: ip,
      userAgent,
      details: { reason: 'pending_activation' },
    });
    throw new HttpError(
      403,
      'Учётная запись ожидает активации. Задайте пароль по ссылке из приветственного письма.',
      'ACCOUNT_PENDING_ACTIVATION'
    );
  }

  if (!user || !verifyRes.valid || !user.active || isDeletedAccount) {
    let deletedAuditUser = isDeletedAccount ? user : null;
    if (!user && !db.isSetupMemory) {
      try {
        deletedAuditUser = db.get('SELECT id, access FROM users WHERE original_email = ? AND deleted_at IS NOT NULL ORDER BY id DESC LIMIT 1', normEmail) || null;
      } catch { /* pre-015 fallback */ }
    }
    const ipFails = bumpBucket(db, ipKey, RATE_WINDOW_MS, now);
    if (ipFails >= MAX_IP_FAILS) blockBucket(db, ipKey, now + IP_BLOCK_MS);
    const pairFails = bumpBucket(db, pairKey, RATE_WINDOW_MS, now);
    if (pairFails >= MAX_PAIR_FAILS) {
      blockBucket(db, pairKey, now + PAIR_BLOCK_MS);
    } else if (pairFails > PAIR_FREE_FAILS) {
      // Progressive delay: 2 s, 4 s, 8 s ... (capped) before the next attempt is accepted
      blockBucket(db, pairKey, now + Math.min(PAIR_MAX_DELAY_MS, 1000 * 2 ** (pairFails - PAIR_FREE_FAILS)));
    }
    if (!trusted) {
      const acctFails = bumpBucket(db, acctKey, ACCOUNT_WINDOW_MS, now);
      if (user && !isDeletedAccount && acctFails === ACCOUNT_ATTACK_THRESHOLD) reportSuspiciousActivity(db, cfg, user, ip, userAgent);
    }
    db.appendAuditLog({
      actorUserId: user?.id || deletedAuditUser?.id || null,
      actorRole: user?.access || deletedAuditUser?.access || null,
      action: 'auth.login_failed',
      targetType: 'user',
      targetId: user?.id ?? deletedAuditUser?.id ?? normEmail,
      status: 'failure',
      ipAddress: ip,
      userAgent,
      details: { active: user ? Boolean(user.active) : false, deleted: Boolean(deletedAuditUser), trustedDevice: trusted },
    });
    if (!cfg.setupMode && !db.isSetupMemory && user?.id && !isDeletedAccount) {
      recordEmployeeIncident(db, {
        employeeId: user.id,
        component: 'auth',
        category: 'auth_failed',
        severity: 'medium',
        message: 'Ошибка входа в аккаунт',
        errorCode: 'LOGIN_FAILED',
      });
    }
    throw new HttpError(401, 'Неверный email или пароль');
  }

  // Upgrade legacy scrypt hash seamlessly to Argon2id
  if (verifyRes.needsRehash) {
    const upgraded = await hashPassword(pw);
    db.run('UPDATE users SET password_hash = ?, updated_at = datetime(\'now\') WHERE id = ?', upgraded, user.id);
  }

  if (cfg.setupMode && user.access !== 'super_admin') {
    throw new HttpError(403, 'В режиме первоначальной настройки вход разрешён только Super Admin', 'SETUP_REQUIRED');
  }

  db.run('DELETE FROM login_rate_limits WHERE bucket_key = ?', pairKey);

  // If 2FA enabled, issue short-lived MFA challenge instead of full session
  if (user.mfa_enabled) {
    const challengeId = randomToken(24);
    db.run(
      `INSERT INTO mfa_challenges (challenge_id, user_id, client_type, ip_address, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      challengeId, user.id, clientType, String(ip || '').slice(0, 100), now + MFA_CHALLENGE_TTL_MS
    );
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'auth.mfa_challenge',
      targetType: 'user',
      targetId: user.id,
      status: 'success',
      ipAddress: ip,
      userAgent,
    });
    return {
      mfaRequired: true,
      challengeId,
      expiresIn: Math.floor(MFA_CHALLENGE_TTL_MS / 1000),
      ...(cfg.setupMode && !cfg.setupDetails?.hasValidDataKey ? { setupMfaRecovery: true } : {}),
    };
  }

  // Mandatory MFA for privileged roles: restricted session that can only complete MFA enrolment
  const restricted = needsMfaEnrollment(cfg, user);
  const issued = issueSessionTokens(db, cfg, { user, clientType, ip, userAgent, restricted, staySignedIn });
  const newDeviceToken = restricted ? null : rememberDevice(db, user.id, deviceToken);
  db.appendAuditLog({
    actorUserId: user.id,
    actorRole: user.access,
    action: restricted ? 'auth.login_restricted_mfa_setup' : 'auth.login',
    targetType: 'session',
    targetId: issued.sessionId,
    status: 'success',
    ipAddress: ip,
    userAgent,
    details: { clientType, trustedDevice: trusted },
  });

  return {
    mfaRequired: false,
    mfaSetupRequired: restricted,
    user: {
      id: user.id,
      name: user.name,
      access: user.access,
      mustChangePassword: Boolean(user.must_change_password),
      mfaEnabled: Boolean(user.mfa_enabled),
      hasCustomPermissions: Boolean(user.permissions_json),
      permissions: resolveUserPermissions(user.access, user.permissions_json),
    },
    issued,
    deviceToken: newDeviceToken,
  };
}

/* ================= TOTP with replay protection ================= */
export function consumeTotp(db, userId, secret, code) {
  const step = matchTotpStep(secret, code);
  if (step === null) return false;
  // Atomic compare-and-set: a step can be used exactly once per account (also across parallel requests)
  const r = db.run(
    'UPDATE users SET mfa_last_used_step = ? WHERE id = ? AND (mfa_last_used_step IS NULL OR mfa_last_used_step < ?)',
    step, userId, step
  );
  return r.changes === 1;
}

export function newRecoveryCodes() {
  return Array.from({ length: 8 }, () => randomToken(8).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 10));
}

export function storeRecoveryCodes(db, userId, codes) {
  const now = Date.now();
  db.run('DELETE FROM mfa_recovery_codes WHERE user_id = ?', userId);
  for (const rc of codes) {
    db.run('INSERT INTO mfa_recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)', userId, sha256Hex(rc), now);
  }
}

export function verifyMfaChallenge(db, cfg, { challengeId, code, recoveryCode, staySignedIn = false, ip = '', userAgent = '', deviceToken = '' }) {
  const ch = db.tx(() => {
    const lockSql = db.engine === 'mysql' ? ' FOR UPDATE' : '';
    const row = db.get(
      `SELECT c.challenge_id, c.user_id, c.client_type, c.attempts, c.expires_at, c.consumed_at,
              u.id, u.name, u.email, u.access, u.active, u.mfa_enabled, u.mfa_secret_enc, u.must_change_password, u.permissions_json,
              COALESCE(u.account_status, 'active') AS account_status, u.deleted_at
       FROM mfa_challenges c JOIN users u ON u.id = c.user_id
       WHERE c.challenge_id = ?${lockSql}`,
      String(challengeId || '')
    );
    return row;
  });
  const now = Date.now();
  if (!ch || ch.consumed_at || ch.expires_at < now || !ch.active || !ch.mfa_enabled || ch.deleted_at || ch.account_status !== 'active') {
    throw new HttpError(401, 'Код подтверждения истёк или недействителен');
  }
  if (ch.attempts >= 5) {
    db.run('UPDATE mfa_challenges SET consumed_at = ? WHERE challenge_id = ? AND consumed_at IS NULL', now, ch.challenge_id);
    throw new HttpError(429, 'Превышено число попыток 2FA. Войдите заново.');
  }

  let verified = false;
  let method = 'totp';
  if (cfg.setupMode && !cfg.setupDetails?.hasValidDataKey && consumeSetupToken(cfg, code || recoveryCode)) {
    verified = true;
    method = 'setup_token';
  } else if (code) {
    try {
      const secret = decryptField(ch.mfa_secret_enc, mfaSubkey(cfg), `user:${ch.user_id}`);
      verified = consumeTotp(db, ch.user_id, secret, String(code));
    } catch {
      if (cfg.setupMode) throw new HttpError(401, 'Проверка 2FA недоступна. Используйте разрешённый одноразовый код восстановления.');
      throw new HttpError(500, 'Ошибка расшифровки 2FA');
    }
  } else if (recoveryCode) {
    method = 'recovery_code';
    const rcHash = sha256Hex(String(recoveryCode).trim().toUpperCase());
    const r = db.run(
      'UPDATE mfa_recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL',
      now, ch.user_id, rcHash
    );
    verified = r.changes === 1;
  }

  if (!verified) {
    db.run(
      `UPDATE mfa_challenges
       SET attempts = attempts + 1,
           consumed_at = CASE WHEN attempts + 1 >= 5 THEN ? ELSE consumed_at END
       WHERE challenge_id = ? AND attempts < 5 AND consumed_at IS NULL`,
      now, ch.challenge_id
    );
    db.appendAuditLog({
      actorUserId: ch.user_id,
      actorRole: ch.access,
      action: 'auth.mfa_failed',
      targetType: 'user',
      targetId: ch.user_id,
      status: 'failure',
      ipAddress: ip,
      userAgent,
      details: { method },
    });
    throw new HttpError(401, 'Неверный или уже использованный код 2FA');
  }

  const consumed = db.run('UPDATE mfa_challenges SET consumed_at = ? WHERE challenge_id = ? AND consumed_at IS NULL', now, ch.challenge_id);
  if (consumed.changes !== 1) throw new HttpError(401, 'Код подтверждения уже использован');
  const issued = issueSessionTokens(db, cfg, { user: ch, clientType: ch.client_type, ip, userAgent, staySignedIn });
  const newDeviceToken = rememberDevice(db, ch.user_id, deviceToken);
  db.appendAuditLog({
    actorUserId: ch.user_id,
    actorRole: ch.access,
    action: 'auth.mfa_login',
    targetType: 'session',
    targetId: issued.sessionId,
    status: 'success',
    ipAddress: ip,
    userAgent,
    details: { method },
  });
  return { user: ch, clientType: ch.client_type, issued, deviceToken: newDeviceToken };
}

/* ================= MFA enrolment / replacement / removal ================= */
async function requireCurrentPassword(db, user, currentPassword, action, ip, userAgent) {
  const row = db.get('SELECT password_hash FROM users WHERE id = ?', user.id);
  const res = await verifyPassword(String(currentPassword || ''), row?.password_hash || DUMMY_PASSWORD_HASH);
  if (!res.valid) {
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action, targetType: 'user', targetId: user.id,
      status: 'denied', ipAddress: ip, userAgent, details: { reason: 'bad_password' },
    });
    throw new HttpError(400, 'Неверный текущий пароль');
  }
}

/**
 * Starts MFA enrolment or replacement. The new secret is staged in mfa_pending_secret_enc (10 min TTL);
 * an already active MFA secret stays in force until the new one is confirmed. Replacing an active MFA
 * requires the current password AND a valid (not yet used) code from the current authenticator.
 */
export async function setupMfa(db, cfg, user, { currentPassword, code } = {}, ip = '', userAgent = '') {
  await requireCurrentPassword(db, user, currentPassword, 'auth.mfa_setup_denied', ip, userAgent);
  const row = db.get('SELECT email, mfa_enabled, mfa_secret_enc FROM users WHERE id = ?', user.id);
  if (row.mfa_enabled) {
    const current = decryptField(row.mfa_secret_enc, mfaSubkey(cfg), `user:${user.id}`);
    if (!consumeTotp(db, user.id, current, String(code || ''))) {
      db.appendAuditLog({
        actorUserId: user.id, actorRole: user.access, action: 'auth.mfa_setup_denied', targetType: 'user',
        targetId: user.id, status: 'denied', ipAddress: ip, userAgent, details: { reason: 'bad_current_totp' },
      });
      throw new HttpError(400, 'Для замены 2FA введите действующий код из текущего приложения-аутентификатора');
    }
  }
  const secret = generateTotpSecret();
  const expiresAt = Date.now() + MFA_PENDING_TTL_MS;
  db.run(
    'UPDATE users SET mfa_pending_secret_enc = ?, mfa_pending_expires_at = ? WHERE id = ?',
    encryptField(secret, mfaSubkey(cfg), `user:${user.id}:pending`), expiresAt, user.id
  );
  db.appendAuditLog({
    actorUserId: user.id, actorRole: user.access, action: 'auth.mfa_setup_started', targetType: 'user',
    targetId: user.id, status: 'success', ipAddress: ip, userAgent, details: { replacing: Boolean(row.mfa_enabled) },
  });
  return {
    secret,
    otpauthUri: buildOtpAuthUri(row.email, secret),
    expiresAt: new Date(expiresAt).toISOString(),
    replacing: Boolean(row.mfa_enabled),
  };
}

/** Confirms the staged secret, activates it, rotates recovery codes and revokes all other sessions. */
export function confirmMfa(db, cfg, auth, code, ip = '', userAgent = '') {
  const user = auth.user;
  const row = db.get('SELECT mfa_enabled, mfa_pending_secret_enc, mfa_pending_expires_at FROM users WHERE id = ?', user.id);
  if (!row?.mfa_pending_secret_enc) throw new HttpError(400, 'Сначала запустите настройку 2FA');
  if (!row.mfa_pending_expires_at || row.mfa_pending_expires_at < Date.now()) {
    db.run('UPDATE users SET mfa_pending_secret_enc = NULL, mfa_pending_expires_at = NULL WHERE id = ?', user.id);
    throw new HttpError(400, 'Время настройки 2FA истекло. Начните настройку заново.');
  }
  const secret = decryptField(row.mfa_pending_secret_enc, mfaSubkey(cfg), `user:${user.id}:pending`);
  const pendingStep = matchTotpStep(secret, String(code || ''));
  if (pendingStep === null) {
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'auth.mfa_confirm_failed', targetType: 'user',
      targetId: user.id, status: 'failure', ipAddress: ip, userAgent,
    });
    throw new HttpError(400, 'Неверный TOTP-код подтверждения');
  }

  const recoveryCodes = newRecoveryCodes();
  const now = Date.now();
  db.tx(() => {
    const upd = db.run(
      `UPDATE users SET mfa_secret_enc = ?, mfa_enabled = 1, mfa_pending_secret_enc = NULL, mfa_pending_expires_at = NULL,
              mfa_last_used_step = ?, updated_at = datetime('now') WHERE id = ? AND mfa_pending_secret_enc IS NOT NULL`,
      encryptField(secret, mfaSubkey(cfg), `user:${user.id}`), pendingStep, user.id
    );
    if (upd.changes !== 1) throw new HttpError(400, 'Время настройки 2FA истекло. Начните настройку заново.');
    storeRecoveryCodes(db, user.id, recoveryCodes);
    // Old sessions (possibly opened with the previous factor or before MFA existed) are terminated.
    db.run(
      "UPDATE sessions SET revoked_at = ?, revoked_reason = 'mfa_changed' WHERE user_id = ? AND revoked_at IS NULL AND (id <> ? OR mfa_restricted = 1)",
      now, user.id, auth.sessionId
    );
    if (row.mfa_enabled) {
      db.run('DELETE FROM trusted_devices WHERE user_id = ?', user.id);
      revokeUserMcpConnectionsSafe(db, user.id, 'mfa_replaced');
    }
  });
  db.appendAuditLog({
    actorUserId: user.id, actorRole: user.access,
    action: row.mfa_enabled ? 'auth.mfa_replaced' : 'auth.mfa_enabled',
    targetType: 'user', targetId: user.id, status: 'success', ipAddress: ip, userAgent,
  });
  return { mfaEnabled: true, recoveryCodes, sessionReplaced: Boolean(auth.sessionRestricted) };
}

/** Issues a fresh full session after a restricted session completed MFA enrolment. */
export function issueFullSessionAfterEnrollment(db, cfg, auth, clientType, ip, userAgent, deviceToken) {
  const user = db.get('SELECT id, access FROM users WHERE id = ?', auth.user.id);
  const issued = issueSessionTokens(db, cfg, { user, clientType, ip, userAgent });
  return { issued, deviceToken: rememberDevice(db, user.id, deviceToken) };
}

export async function disableMfa(db, cfg, auth, { currentPassword, code }, ip = '', userAgent = '') {
  const user = auth.user;
  if (cfg.requireMfaForPrivileged && cfg.mfaPrivilegedRoles.has(user.access)) {
    throw new HttpError(403, 'Для вашей роли двухфакторная аутентификация обязательна. Используйте замену 2FA.');
  }
  await requireCurrentPassword(db, user, currentPassword, 'auth.mfa_disable_denied', ip, userAgent);
  const row = db.get('SELECT mfa_enabled, mfa_secret_enc FROM users WHERE id = ?', user.id);
  if (!row?.mfa_enabled) throw new HttpError(400, '2FA не включена');
  const secret = decryptField(row.mfa_secret_enc, mfaSubkey(cfg), `user:${user.id}`);
  if (!consumeTotp(db, user.id, secret, String(code || ''))) {
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'auth.mfa_disable_denied', targetType: 'user',
      targetId: user.id, status: 'denied', ipAddress: ip, userAgent, details: { reason: 'bad_totp' },
    });
    throw new HttpError(400, 'Неверный или уже использованный TOTP-код');
  }
  db.tx(() => {
    db.run(
      `UPDATE users SET mfa_enabled = 0, mfa_secret_enc = NULL, mfa_pending_secret_enc = NULL, mfa_pending_expires_at = NULL,
              updated_at = datetime('now') WHERE id = ?`,
      user.id
    );
    db.run('DELETE FROM mfa_recovery_codes WHERE user_id = ?', user.id);
    db.run(
      "UPDATE sessions SET revoked_at = ?, revoked_reason = 'mfa_changed' WHERE user_id = ? AND id <> ? AND revoked_at IS NULL",
      Date.now(), user.id, auth.sessionId
    );
    revokeUserMcpConnectionsSafe(db, user.id, 'mfa_disabled');
  });
  db.appendAuditLog({
    actorUserId: user.id, actorRole: user.access, action: 'auth.mfa_disabled', targetType: 'user',
    targetId: user.id, status: 'success', ipAddress: ip, userAgent,
  });
}

export function revokeUserMcpConnectionsSafe(db, userId, reason) {
  try {
    const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ');
    db.run(
      'UPDATE mcp_connections SET revoked_at = ?, revoked_reason = ?, updated_at = ? WHERE user_id = ? AND revoked_at IS NULL',
      nowSql, String(reason || 'security_change').slice(0, 120), nowSql, userId
    );
    db.run('UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', nowSql, userId);
  } catch { /* non-fatal on pre-019 schemas */ }
}

/** Administrative MFA reset (lost authenticator). Hierarchy is checked by the caller. */
export function resetUserMfa(db, actor, targetId, ip = '', userAgent = '') {
  db.tx(() => {
    db.run(
      `UPDATE users SET mfa_enabled = 0, mfa_secret_enc = NULL, mfa_pending_secret_enc = NULL, mfa_pending_expires_at = NULL,
              mfa_last_used_step = NULL, updated_at = datetime('now') WHERE id = ?`,
      targetId
    );
    db.run('DELETE FROM mfa_recovery_codes WHERE user_id = ?', targetId);
    db.run("UPDATE sessions SET revoked_at = ?, revoked_reason = 'mfa_reset_by_admin' WHERE user_id = ? AND revoked_at IS NULL", Date.now(), targetId);
    db.run('DELETE FROM trusted_devices WHERE user_id = ?', targetId);
    revokeUserMcpConnectionsSafe(db, targetId, 'mfa_reset_by_admin');
  });
  db.appendAuditLog({
    actorUserId: actor?.id ?? null, actorRole: actor?.access ?? 'cli', action: 'user.mfa_reset', targetType: 'user',
    targetId, status: 'success', ipAddress: ip, userAgent,
  });
}

/* ================= Rotating Refresh Token with Reuse Detection ================= */
export function rotateRefreshToken(db, cfg, rawRefreshToken, ip = '', userAgent = '') {
  if (typeof rawRefreshToken !== 'string' || rawRefreshToken.length < 20) {
    throw new HttpError(401, 'Недействительный refresh-токен');
  }
  const hash = sha256Hex(rawRefreshToken);
  const now = Date.now();

  // Reuse detection: if someone replays a previously rotated refresh token, revoke entire token family!
  const replayed = db.get('SELECT id, user_id, token_family FROM sessions WHERE prev_refresh_hash = ?', hash);
  if (replayed) {
    db.run(
      "UPDATE sessions SET revoked_at = ?, revoked_reason = 'refresh_reuse_detected' WHERE token_family = ?",
      now, replayed.token_family
    );
    db.appendAuditLog({
      actorUserId: replayed.user_id,
      action: 'auth.refresh_reuse_detected',
      targetType: 'session_family',
      targetId: replayed.token_family,
      status: 'denied',
      ipAddress: ip,
      userAgent,
    });
    throw new HttpError(401, 'Обнаружено повторное использование токена. Все сессии семейства отозваны.');
  }

  const sess = db.get(
    `SELECT s.id, s.token_family, s.user_id, s.client_type, s.refresh_expires_at, s.revoked_at, s.mfa_restricted,
            u.access, u.active, u.mfa_enabled, COALESCE(u.account_status, 'active') AS account_status, u.deleted_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.refresh_token_hash = ?`,
    hash
  );
  if (!sess || sess.revoked_at || !sess.active || sess.deleted_at || sess.account_status !== 'active' || !sess.refresh_expires_at || sess.refresh_expires_at < now) {
    throw new HttpError(401, 'Refresh-токен истёк или отозван');
  }
  if (sess.mfa_restricted || needsMfaEnrollment(cfg, sess)) {
    throw new HttpError(403, 'Для продолжения настройте двухфакторную аутентификацию', 'MFA_SETUP_REQUIRED');
  }

  const nextRefresh = randomToken(36);
  const nextAccess = signJwt({ sub: sess.user_id, sid: sess.id, role: sess.access }, cfg.authSecret, cfg.accessTokenTtlSec);
  const nextRefreshExp = now + cfg.refreshTokenDays * 86_400_000;

  const upd = db.run(
    `UPDATE sessions
     SET prev_refresh_hash = ?, refresh_token_hash = ?, refresh_expires_at = ?, expires_at = ?, last_used_at = ?
     WHERE id = ? AND refresh_token_hash = ?`,
    hash, sha256Hex(nextRefresh), nextRefreshExp, nextRefreshExp, now, sess.id, hash
  );
  if (upd.changes !== 1) throw new HttpError(401, 'Refresh-токен уже использован');

  return {
    accessToken: nextAccess,
    refreshToken: nextRefresh,
    expiresIn: cfg.accessTokenTtlSec,
    refreshExpiresAt: nextRefreshExp,
  };
}

/* ================= Password reset by e-mail ================= */
function resetLink(cfg, rawToken) {
  const base = cfg.appOrigin || `http://${cfg.host === '0.0.0.0' ? 'localhost' : cfg.host}:${cfg.port}`;
  return `${base}/#reset-token=${encodeURIComponent(rawToken)}`;
}

function resetMailContent(user, link) {
  const lang = normalizeServerLang(user?.preferred_language || '', user?.nationality || '');
  return renderPasswordResetEmail(lang, user, link);
}

function withinHourlyLimit(db, key, limit) {
  const n = bumpBucket(db, key, 3600_000);
  return n <= limit;
}

function signEmailBinding(secretPart, userId, email) {
  const norm = String(email || '').trim().toLowerCase();
  return crypto.createHmac('sha256', secretPart).update(`${Number(userId)}:${norm}`).digest('hex').slice(0, 24);
}

function buildEmailBoundToken(userId, email) {
  const secretPart = crypto.randomBytes(24).toString('hex');
  return `${secretPart}_${signEmailBinding(secretPart, userId, email)}`;
}

function verifyEmailBoundToken(rawToken, userId, email) {
  const s = String(rawToken || '');
  const boundMatch = /^([0-9a-f]{48})_([0-9a-f]{24})$/i.exec(s) || /^([A-Za-z0-9_-]{16,})\.([0-9a-f]{24})$/i.exec(s);
  if (!boundMatch) return true; // Legacy pre-binding tokens rely on atomic emailChanged revocation and full sha256(token) lookup
  const [, secretPart, tag] = boundMatch;
  const expected = signEmailBinding(secretPart, userId, email);
  return crypto.timingSafeEqual(Buffer.from(tag.toLowerCase(), 'utf8'), Buffer.from(expected, 'utf8'));
}

function createResetToken(db, user, { actorUser = null, ip = '' }) {
  const rawToken = buildEmailBoundToken(user.id, user.email);
  const now = Date.now();
  db.tx(() => {
    db.run('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL', now, user.id);
    db.run(
      `INSERT INTO password_resets (user_id, token_hash, requested_by_ip, requested_by_user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      user.id, sha256Hex(rawToken), String(ip || '').slice(0, 100), actorUser?.id || null, now + PASSWORD_RESET_TTL_MS, now
    );
  });
  return rawToken;
}

/**
 * Public "forgot password". Always answers the same way for existing and unknown e-mails; the mail is
 * sent in the background so response timing does not reveal whether the account exists.
 * Callers must check isMailConfigured() first and never claim delivery when SMTP is not configured.
 */
export function requestPasswordResetByEmail(db, cfg, { email, ip = '', userAgent = '' }) {
  const normEmail = String(email || '').trim().toLowerCase().slice(0, 254);
  const ipOk = withinHourlyLimit(db, `resetip:${ip || 'unknown'}`, RESET_PER_IP_PER_HOUR);
  const acctOk = withinHourlyLimit(db, `reset:pub:${normEmail || 'empty'}`, RESET_PER_ACCOUNT_PER_HOUR);
  const user = db.get("SELECT id, name, email, active, preferred_language, invite_lang, nationality, COALESCE(account_status, 'active') AS account_status, deleted_at FROM users WHERE email = ?", normEmail);
  if (!ipOk || !acctOk || !user || !user.active || user.deleted_at || user.account_status !== 'active') {
    db.appendAuditLog({
      action: 'auth.password_reset_requested', targetType: 'user', targetId: user?.id ?? normEmail,
      status: 'denied', ipAddress: ip, userAgent,
      details: { reason: !ipOk || !acctOk ? 'rate_limited' : (user?.deleted_at || user?.account_status === 'deleted' ? 'account_deleted' : (user?.account_status === 'pending_activation' ? 'pending_activation' : 'unknown_or_inactive')) },
    });
    return;
  }
  const raw = createResetToken(db, user, { ip });
  db.appendAuditLog({
    actorUserId: user.id, action: 'auth.password_reset_requested', targetType: 'user', targetId: user.id,
    status: 'success', ipAddress: ip, userAgent, details: { channel: 'email' },
  });
  const resetMail = resetMailContent(user, resetLink(cfg, raw));
  deliverInBackground(db, cfg, {
    userId: user.id,
    to: user.email,
    subject: resetMail.subject,
    text: resetMail.text,
    auditAction: 'auth.password_reset_mail',
  });
}

/** Administrator/HR initiated reset: the link goes ONLY to the employee's mailbox, never to the actor. */
export async function sendAdminPasswordReset(db, cfg, { target, actorUser, ip = '', userAgent = '' }) {
  if (!isMailConfigured(cfg)) {
    throw new HttpError(503, 'Отправка писем не настроена (SMTP). Настройте SMTP_* в shared/.env.', 'SMTP_NOT_CONFIGURED');
  }
  if (target.deleted_at || String(target.account_status || 'active') === 'deleted') {
    throw new HttpError(409, 'Удалённую учётную запись нельзя изменить или сбросить пароль', 'USER_DELETED');
  }
  if (!target.active) throw new HttpError(400, 'Учётная запись отключена');
  if (String(target.account_status || 'active') === 'pending_activation') {
    throw new HttpError(400, 'Учётная запись ещё не активирована. Используйте повторную отправку приглашения для отправки ссылки активации.', 'ACCOUNT_PENDING_ACTIVATION');
  }
  if (!withinHourlyLimit(db, `reset:admin:${target.email}`, RESET_PER_ACCOUNT_PER_HOUR * 2)) {
    throw tooMany('Слишком много запросов сброса для этого сотрудника. Повторите позже.', 3600_000);
  }
  const raw = createResetToken(db, target, { actorUser, ip });
  const base = {
    actorUserId: actorUser.id, actorRole: actorUser.access, targetType: 'user', targetId: target.id, ipAddress: ip, userAgent,
  };
  const adminResetMail = resetMailContent(target, resetLink(cfg, raw));
  try {
    await sendMail(cfg, { to: target.email, subject: adminResetMail.subject, text: adminResetMail.text });
  } catch (err) {
    db.run('UPDATE password_resets SET used_at = ? WHERE token_hash = ?', Date.now(), sha256Hex(raw));
    db.appendAuditLog({ ...base, action: 'auth.password_reset_mail', status: 'failure', details: { error: String(err.message).slice(0, 160) } });
    throw new HttpError(502, 'Не удалось отправить письмо. Проверьте настройки SMTP и журнал аудита.', 'SMTP_DELIVERY_FAILED');
  }
  db.appendAuditLog({ ...base, action: 'auth.password_reset_mail', status: 'success', details: { initiatedBy: 'admin' } });
  return { delivered: true, expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS).toISOString() };
}

export async function consumePasswordResetToken(db, { token, newPassword, ip = '', userAgent = '', deviceToken = '' }) {
  const hash = sha256Hex(String(token || ''));
  const now = Date.now();
  const row = db.get(
    `SELECT pr.id, pr.user_id, pr.expires_at, pr.used_at, u.email, u.active,
            COALESCE(u.account_status, 'active') AS account_status, u.deleted_at
     FROM password_resets pr JOIN users u ON u.id = pr.user_id
     WHERE pr.token_hash = ?`,
    hash
  );
  if (!row || row.used_at || row.expires_at < now || !row.active || row.deleted_at || row.account_status !== 'active'
      || !verifyEmailBoundToken(token, row.user_id, row.email)) {
    throw new HttpError(400, 'Ссылка или токен сброса пароля недействительны или истекли');
  }
  const validPw = validatePassword(newPassword, 'Новый пароль', { emailHint: row.email });
  const newHash = await hashPassword(validPw);
  db.tx(() => {
    const liveUser = db.get("SELECT email, active, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?", row.user_id);
    if (!liveUser || !liveUser.active || liveUser.deleted_at || liveUser.account_status !== 'active'
        || String(liveUser.email || '').trim().toLowerCase() !== String(row.email || '').trim().toLowerCase()
        || !verifyEmailBoundToken(token, row.user_id, liveUser.email)) {
      throw new HttpError(400, 'Ссылка или токен сброса пароля недействительны или истекли');
    }
    const used = db.run('UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL', now, row.id);
    if (used.changes !== 1) throw new HttpError(400, 'Ссылка сброса уже использована');
    db.run('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL', now, row.user_id);
    // MFA settings are intentionally left untouched: a reset never weakens the second factor.
    db.run(
      "UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
      newHash, row.user_id
    );
    db.run("UPDATE sessions SET revoked_at = ?, revoked_reason = 'password_reset' WHERE user_id = ? AND revoked_at IS NULL", now, row.user_id);
    revokeUserMcpConnectionsSafe(db, row.user_id, 'password_reset');
  });
  clearLoginProtection(db, row.email);
  db.appendAuditLog({
    actorUserId: row.user_id,
    action: 'auth.password_reset_completed',
    targetType: 'user',
    targetId: row.user_id,
    status: 'success',
    ipAddress: ip,
    userAgent,
  });
  // The device that proved mailbox ownership becomes trusted, so it can log in even during an ongoing attack.
  return { userId: row.user_id, deviceToken: rememberDevice(db, row.user_id, deviceToken) };
}

/* ================= Employee Account Activation Links (Single-Use, 24h TTL) ================= */

export function buildActivationLink(cfg, rawToken) {
  const rawBase = cfg?.appOrigin || 'https://bebest.am';
  const base = String(rawBase).replace(/\/+$/, '');
  return `${base}/#activate=${encodeURIComponent(rawToken)}`;
}

/**
 * Generates a cryptographically strong single-use activation token (24h TTL).
 * Stores ONLY the SHA-256 hash and invalidates all previous unconsumed links for the user.
 */
export function createActivationToken(db, user, { actorUser = null, revokePrevious = true } = {}) {
  const rawToken = buildEmailBoundToken(user.id, user.email);
  const tokenHash = sha256Hex(rawToken);
  const now = Date.now();
  const expiresAt = now + ACTIVATION_TTL_MS;
  db.tx(() => {
    if (revokePrevious) {
      db.run(
        'UPDATE account_activations SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL',
        now,
        user.id
      );
    }
    db.run(
      `INSERT INTO account_activations (user_id, token_hash, created_by, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      user.id,
      tokenHash,
      actorUser?.id || null,
      expiresAt,
      now
    );
  });
  return { rawToken, tokenHash, expiresAt };
}

/** Revokes an unused activation token hash (e.g. if SMTP delivery failed). */
export function revokeActivationTokenHash(db, tokenHash) {
  if (!tokenHash) return;
  try {
    db.run(
      'UPDATE account_activations SET revoked_at = ? WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL',
      Date.now(),
      tokenHash
    );
  } catch { /* ignore */ }
}

/** Revokes all prior unused activation tokens once a newer replacement email is confirmed sent. */
export function revokeOtherActivationTokens(db, userId, keepTokenHash) {
  if (!userId || !keepTokenHash) return;
  db.run(
    'UPDATE account_activations SET revoked_at = ? WHERE user_id = ? AND token_hash <> ? AND used_at IS NULL AND revoked_at IS NULL',
    Date.now(),
    userId,
    keepTokenHash
  );
}

/** Validates an activation token cleanly without consuming it. */
export function inspectActivationToken(db, cfg, rawToken) {
  const token = String(rawToken || '').trim();
  if (token.length < 16 || token.length > 256) {
    throw new HttpError(400, 'Некорректная или повреждённая ссылка активации', 'ACTIVATION_TOKEN_INVALID');
  }
  const hash = sha256Hex(token);
  const row = db.get(
    `SELECT aa.id, aa.user_id, aa.expires_at, aa.used_at, aa.revoked_at,
            u.name, u.email, u.access, u.active, u.mfa_enabled,
            COALESCE(u.account_status, 'active') AS account_status, u.deleted_at
     FROM account_activations aa
     JOIN users u ON u.id = aa.user_id
     WHERE aa.token_hash = ?`,
    hash
  );
  if (!row) {
    throw new HttpError(400, 'Ссылка активации недействительна или не найдена', 'ACTIVATION_TOKEN_INVALID');
  }
  if (row.deleted_at || row.account_status === 'deleted') {
    throw new HttpError(403, 'Учётная запись удалена', 'ACCOUNT_DELETED');
  }
  if (row.used_at || row.account_status === 'active') {
    throw new HttpError(400, 'Эта ссылка активации уже была использована или учётная запись уже активна', 'ACTIVATION_TOKEN_USED');
  }
  if (row.revoked_at) {
    throw new HttpError(400, 'Эта ссылка активации аннулирована, так как было отправлено более новое приглашение', 'ACTIVATION_TOKEN_REVOKED');
  }
  if (Number(row.expires_at) < Date.now()) {
    throw new HttpError(400, 'Срок действия ссылки активации истёк (24 часа). Запросите новое приглашение у администратора.', 'ACTIVATION_TOKEN_EXPIRED');
  }
  if (!row.active) {
    throw new HttpError(403, 'Учётная запись отключена администратором', 'ACCOUNT_DISABLED');
  }
  if (!verifyEmailBoundToken(token, row.user_id, row.email)) {
    throw new HttpError(400, 'Ссылка активации недействительна для текущего адреса электронной почты', 'ACTIVATION_TOKEN_REVOKED');
  }
  return {
    valid: true,
    userId: Number(row.user_id),
    name: row.name,
    email: row.email,
    access: row.access,
    expiresAt: new Date(Number(row.expires_at)).toISOString(),
    mfaRequired: needsMfaEnrollment(cfg, row),
    _row: row,
  };
}

/**
 * Atomically consumes a valid activation token, sets the employee's chosen password under full
 * password policy, activates the account, and permanently invalidates the activation link.
 */
export async function consumeActivationToken(db, cfg, { token, password, confirmPassword, ip = '', userAgent = '' }) {
  const checked = inspectActivationToken(db, cfg, token);
  const row = checked._row;
  if (typeof confirmPassword === 'string' && password !== confirmPassword) {
    throw new HttpError(400, 'Пароли не совпадают');
  }
  const validPw = validatePassword(password, 'Пароль', { emailHint: row.email });
  const newHash = await hashPassword(validPw);
  const now = Date.now();
  const nowSql = new Date(now).toISOString().slice(0, 19).replace('T', ' ');

  db.tx(() => {
    const liveUser = db.get("SELECT email, active, deleted_at, COALESCE(account_status, 'active') AS account_status FROM users WHERE id = ?", row.user_id);
    if (!liveUser || liveUser.deleted_at || liveUser.account_status !== 'pending_activation' || !liveUser.active
        || String(liveUser.email || '').trim().toLowerCase() !== String(row.email || '').trim().toLowerCase()
        || !verifyEmailBoundToken(token, row.user_id, liveUser.email)) {
      throw new HttpError(400, 'Ссылка активации недействительна или учётная запись изменилась', 'ACTIVATION_TOKEN_REVOKED');
    }
    const used = db.run(
      'UPDATE account_activations SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at >= ?',
      now,
      row.id,
      now
    );
    if (used.changes !== 1) {
      throw new HttpError(400, 'Ссылка активации уже использована или истекла', 'ACTIVATION_TOKEN_USED');
    }
    db.run(
      'UPDATE account_activations SET revoked_at = ? WHERE user_id = ? AND id <> ? AND used_at IS NULL AND revoked_at IS NULL',
      now,
      row.user_id,
      row.id
    );
    // Preserve existing MFA/role settings; activate account and set user-chosen password.
    db.run(
      `UPDATE users
       SET password_hash = ?,
           account_status = 'active',
           activated_at = ?,
           must_change_password = 0,
           password_changed_at = ?,
           failed_login_attempts = 0,
           locked_until = NULL,
           invite_status = 'sent',
           invite_error = '',
           updated_at = ?
       WHERE id = ?`,
      newHash,
      nowSql,
      nowSql,
      nowSql,
      row.user_id
    );
    db.run("UPDATE sessions SET revoked_at = ?, revoked_reason = 'account_activated' WHERE user_id = ? AND revoked_at IS NULL", now, row.user_id);
  });

  clearLoginProtection(db, row.email);
  db.appendAuditLog({
    actorUserId: row.user_id,
    actorRole: row.access,
    action: 'auth.account_activated',
    targetType: 'user',
    targetId: row.user_id,
    status: 'success',
    ipAddress: ip,
    userAgent,
    details: { method: 'email_activation_link' },
  });

  return {
    ok: true,
    activated: true,
    userId: Number(row.user_id),
    email: row.email,
    mfaRequired: Boolean(row.mfa_enabled),
    mfaSetupRequired: needsMfaEnrollment(cfg, row),
  };
}
