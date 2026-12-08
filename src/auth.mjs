import {
  buildOtpAuthUri,
  createCsrfToken,
  decryptField,
  deriveSubkey,
  DUMMY_PASSWORD_HASH,
  encryptField,
  generateTotpSecret,
  hashPassword,
  randomToken,
  randomUuid,
  sha256Hex,
  signJwt,
  verifyCsrfToken,
  verifyJwt,
  verifyPassword,
  verifyTotpCode,
} from './crypto.mjs';
import { HttpError, validatePassword } from './validation.mjs';

const RATE_WINDOW_MS = 15 * 60_000;
const MAX_IP_FAILS = 15;
const MAX_EMAIL_FAILS = 5;
const ACCOUNT_LOCK_MS = 15 * 60_000;
const MFA_CHALLENGE_TTL_MS = 5 * 60_000;
const PASSWORD_RESET_TTL_MS = 30 * 60_000;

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

/* ================= Persistent Login Rate Limiting & Account Lockout ================= */
function checkRateBucket(db, key, maxAttempts) {
  const now = Date.now();
  const row = db.get('SELECT attempts, first_attempt_at, blocked_until FROM login_rate_limits WHERE bucket_key = ?', key);
  if (!row) return;
  if (row.blocked_until && row.blocked_until > now) {
    throw new HttpError(429, 'Слишком много неудачных попыток входа. Попробуйте позже.');
  }
  if (now - row.first_attempt_at < RATE_WINDOW_MS && row.attempts >= maxAttempts) {
    throw new HttpError(429, 'Превышен лимит попыток входа. Попробуйте через 15 минут.');
  }
}

function recordFailedBucket(db, key, maxAttempts) {
  const now = Date.now();
  const row = db.get('SELECT attempts, first_attempt_at FROM login_rate_limits WHERE bucket_key = ?', key);
  if (!row || now - row.first_attempt_at > RATE_WINDOW_MS) {
    db.run(
      `INSERT INTO login_rate_limits (bucket_key, attempts, first_attempt_at, blocked_until, updated_at)
       VALUES (?, 1, ?, NULL, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET attempts=1, first_attempt_at=excluded.first_attempt_at, blocked_until=NULL, updated_at=excluded.updated_at`,
      key, now, now
    );
    return 1;
  }
  const nextAttempts = row.attempts + 1;
  const blockedUntil = nextAttempts >= maxAttempts ? now + ACCOUNT_LOCK_MS : null;
  db.run(
    'UPDATE login_rate_limits SET attempts = ?, blocked_until = ?, updated_at = ? WHERE bucket_key = ?',
    nextAttempts, blockedUntil, now, key
  );
  return nextAttempts;
}

function clearRateBuckets(db, keys) {
  for (const k of keys) {
    db.run('DELETE FROM login_rate_limits WHERE bucket_key = ?', k);
  }
}

export function cleanupExpiredAuthState(db) {
  const now = Date.now();
  db.run('DELETE FROM sessions WHERE expires_at < ? AND (refresh_expires_at IS NULL OR refresh_expires_at < ?)', now, now);
  db.run('DELETE FROM mfa_challenges WHERE expires_at < ?', now);
  db.run('DELETE FROM password_resets WHERE expires_at < ?', now);
  db.run('DELETE FROM login_rate_limits WHERE updated_at < ?', now - 24 * 3600_000);
}

/* ================= Session Creation & Token Issuance ================= */
function issueSessionTokens(db, cfg, { user, clientType, ip, userAgent, family = null }) {
  const now = Date.now();
  const sessionId = randomUuid();
  const tokenFamily = family || randomUuid();
  const accessToken = signJwt({ sub: user.id, sid: sessionId, role: user.access }, cfg.authSecret, cfg.accessTokenTtlSec);
  const rawSessionSecret = randomToken(32);
  const rawRefresh = randomToken(36);
  const webExpiresAt = now + cfg.sessionIdleHours * 3600_000;
  const refreshExpiresAt = now + cfg.refreshTokenDays * 86_400_000;

  db.run(
    `INSERT INTO sessions (id, token_hash, token_family, refresh_token_hash, user_id, client_type, ip_address, user_agent, created_at, last_used_at, expires_at, refresh_expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    sessionId,
    sha256Hex(rawSessionSecret),
    tokenFamily,
    sha256Hex(rawRefresh),
    user.id,
    clientType,
    String(ip || '').slice(0, 100),
    String(userAgent || '').slice(0, 250),
    now,
    now,
    clientType === 'web' ? webExpiresAt : refreshExpiresAt,
    refreshExpiresAt
  );

  return {
    sessionId,
    rawSessionSecret,
    accessToken,
    refreshToken: rawRefresh,
    expiresIn: cfg.accessTokenTtlSec,
    refreshExpiresAt,
    csrfToken: createCsrfToken(sessionId, cfg.authSecret),
  };
}

export function attachWebAuthCookies(res, cfg, issued) {
  const maxAge = cfg.refreshTokenDays * 86400;
  res.setHeader('Set-Cookie', buildCookieHeaders(cfg, issued.rawSessionSecret, issued.csrfToken, maxAge));
}

export function clearWebAuthCookies(res, cfg) {
  res.setHeader('Set-Cookie', buildCookieHeaders(cfg, '', '', 0));
}

/* ================= Authenticate Request (Cookie + CSRF or Bearer JWT) ================= */
export function authenticateRequest(db, cfg, req) {
  const authHeader = String(req.headers.authorization || '');
  const now = Date.now();

  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    const claims = verifyJwt(token, cfg.authSecret);
    if (!claims || !claims.sid || !claims.sub) return null;
    const row = db.get(
      `SELECT s.id AS sid, s.revoked_at AS revokedAt, s.expires_at AS exp, s.client_type AS clientType,
              u.id, u.name, u.title, u.email, u.access, u.active, u.mfa_enabled AS mfaEnabled,
              u.must_change_password AS mustChangePassword
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = ? AND s.user_id = ?`,
      claims.sid, claims.sub
    );
    if (!row || row.revokedAt || row.exp < now || !row.active) return null;
    db.run('UPDATE sessions SET last_used_at = ? WHERE id = ?', now, row.sid);
    return {
      authType: 'bearer',
      sessionId: row.sid,
      user: {
        id: row.id,
        name: row.name,
        title: row.title,
        email: row.email,
        access: row.access,
        mfaEnabled: Boolean(row.mfaEnabled),
        mustChangePassword: Boolean(row.mustChangePassword),
      },
    };
  }

  const cookies = parseCookies(req.headers.cookie);
  const sidCookie = cookies.sid;
  if (!sidCookie) return null;

  const row = db.get(
    `SELECT s.id AS sid, s.revoked_at AS revokedAt, s.expires_at AS exp, s.last_used_at AS lastUsedAt,
            u.id, u.name, u.title, u.email, u.access, u.active, u.mfa_enabled AS mfaEnabled,
            u.must_change_password AS mustChangePassword
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    sha256Hex(sidCookie)
  );
  if (!row || row.revokedAt || row.exp < now || !row.active) return null;

  // Enforce idle session expiration
  if (now - row.lastUsedAt > cfg.sessionIdleHours * 3600_000) {
    db.run("UPDATE sessions SET revoked_at = ?, revoked_reason = 'idle_timeout' WHERE id = ?", now, row.sid);
    return null;
  }

  db.run('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE id = ?', now, now + cfg.sessionIdleHours * 3600_000, row.sid);
  return {
    authType: 'cookie',
    sessionId: row.sid,
    csrfCookie: cookies.csrf_token || '',
    user: {
      id: row.id,
      name: row.name,
      title: row.title,
      email: row.email,
      access: row.access,
      mfaEnabled: Boolean(row.mfaEnabled),
      mustChangePassword: Boolean(row.mustChangePassword),
    },
  };
}

export function verifyCookieCsrf(cfg, req, authCtx) {
  if (!authCtx || authCtx.authType !== 'cookie') return;
  const headerToken = String(req.headers['x-csrf-token'] || '');
  if (!headerToken || !verifyCsrfToken(headerToken, authCtx.sessionId, cfg.authSecret)) {
    throw new HttpError(403, 'Недействительный CSRF-токен');
  }
  // Defense-in-depth Origin / Referer check when provided by browser
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host && !cfg.corsOrigins.has(origin)) {
        throw new HttpError(403, 'Несовпадение Origin заголовка');
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(403, 'Некорректный Origin');
    }
  }
}

/* ================= Login, MFA, Refresh, Logout, Password Reset ================= */
export async function loginWithPassword(db, cfg, { email, password, clientType = 'web', ip = '', userAgent = '' }) {
  if (!['web', 'mobile'].includes(clientType)) throw new HttpError(400, 'Недопустимый тип клиента');
  const normEmail = String(email || '').trim().toLowerCase();
  const pw = typeof password === 'string' ? password : '';
  const ipKey = `ip:${ip || 'unknown'}`;
  const emailKey = `email:${normEmail || 'empty'}`;

  checkRateBucket(db, ipKey, MAX_IP_FAILS);
  checkRateBucket(db, emailKey, MAX_EMAIL_FAILS);

  const user = db.get(
    `SELECT id, name, title, email, password_hash, access, active, failed_login_attempts,
            locked_until, must_change_password, mfa_enabled, mfa_secret_enc
     FROM users WHERE email = ?`,
    normEmail
  );

  const now = Date.now();
  if (user && user.locked_until && user.locked_until > now) {
    await verifyPassword(pw, DUMMY_PASSWORD_HASH);
    db.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.access,
      action: 'auth.login_blocked',
      targetType: 'user',
      targetId: user.id,
      status: 'denied',
      ipAddress: ip,
      userAgent,
      details: { reason: 'account_locked' },
    });
    throw new HttpError(429, 'Аккаунт временно заблокирован из-за неудачных попыток входа.');
  }

  const verifyRes = user
    ? await verifyPassword(pw, user.password_hash)
    : (await verifyPassword(pw, DUMMY_PASSWORD_HASH), { valid: false, needsRehash: false });

  if (!user || !verifyRes.valid || !user.active) {
    recordFailedBucket(db, ipKey, MAX_IP_FAILS);
    recordFailedBucket(db, emailKey, MAX_EMAIL_FAILS);
    if (user) {
      const nextFails = user.failed_login_attempts + 1;
      const lockUntil = nextFails >= MAX_EMAIL_FAILS ? now + ACCOUNT_LOCK_MS : null;
      db.run(
        'UPDATE users SET failed_login_attempts = ?, locked_until = ? WHERE id = ?',
        nextFails, lockUntil, user.id
      );
    }
    db.appendAuditLog({
      actorUserId: user?.id || null,
      actorRole: user?.access || null,
      action: 'auth.login_failed',
      targetType: 'user',
      targetId: normEmail,
      status: 'failure',
      ipAddress: ip,
      userAgent,
      details: { active: user ? Boolean(user.active) : false },
    });
    throw new HttpError(401, 'Неверный email или пароль');
  }

  // Upgrade legacy scrypt hash seamlessly to Argon2id
  if (verifyRes.needsRehash) {
    const upgraded = await hashPassword(pw);
    db.run('UPDATE users SET password_hash = ?, updated_at = datetime(\'now\') WHERE id = ?', upgraded, user.id);
  }

  clearRateBuckets(db, [ipKey, emailKey]);
  db.run('UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = ?', user.id);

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
    return { mfaRequired: true, challengeId, expiresIn: Math.floor(MFA_CHALLENGE_TTL_MS / 1000) };
  }

  const issued = issueSessionTokens(db, cfg, { user, clientType, ip, userAgent });
  db.appendAuditLog({
    actorUserId: user.id,
    actorRole: user.access,
    action: 'auth.login',
    targetType: 'session',
    targetId: issued.sessionId,
    status: 'success',
    ipAddress: ip,
    userAgent,
    details: { clientType },
  });

  return {
    mfaRequired: false,
    user: {
      id: user.id,
      name: user.name,
      access: user.access,
      mustChangePassword: Boolean(user.must_change_password),
      mfaEnabled: Boolean(user.mfa_enabled),
    },
    issued,
  };
}

export function verifyMfaChallenge(db, cfg, { challengeId, code, recoveryCode, ip = '', userAgent = '' }) {
  const ch = db.get(
    `SELECT c.challenge_id, c.user_id, c.client_type, c.attempts, c.expires_at, c.consumed_at,
            u.id, u.name, u.access, u.active, u.mfa_enabled, u.mfa_secret_enc, u.must_change_password
     FROM mfa_challenges c JOIN users u ON u.id = c.user_id
     WHERE c.challenge_id = ?`,
    String(challengeId || '')
  );
  const now = Date.now();
  if (!ch || ch.consumed_at || ch.expires_at < now || !ch.active || !ch.mfa_enabled) {
    throw new HttpError(401, 'Код подтверждения истёк или недействителен');
  }
  if (ch.attempts >= 5) {
    db.run('UPDATE mfa_challenges SET consumed_at = ? WHERE challenge_id = ?', now, ch.challenge_id);
    throw new HttpError(429, 'Превышено число попыток 2FA. Войдите заново.');
  }

  let verified = false;
  if (code) {
    const secret = decryptField(ch.mfa_secret_enc, mfaSubkey(cfg), `user:${ch.user_id}`);
    verified = verifyTotpCode(secret, String(code));
  } else if (recoveryCode) {
    const rcHash = sha256Hex(String(recoveryCode).trim().toUpperCase());
    const row = db.get(
      'SELECT id FROM mfa_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL',
      ch.user_id, rcHash
    );
    if (row) {
      db.run('UPDATE mfa_recovery_codes SET used_at = ? WHERE id = ?', now, row.id);
      verified = true;
    }
  }

  if (!verified) {
    db.run('UPDATE mfa_challenges SET attempts = attempts + 1 WHERE challenge_id = ?', ch.challenge_id);
    db.appendAuditLog({
      actorUserId: ch.user_id,
      actorRole: ch.access,
      action: 'auth.mfa_failed',
      targetType: 'user',
      targetId: ch.user_id,
      status: 'failure',
      ipAddress: ip,
      userAgent,
    });
    throw new HttpError(401, 'Неверный код 2FA');
  }

  db.run('UPDATE mfa_challenges SET consumed_at = ? WHERE challenge_id = ?', now, ch.challenge_id);
  const issued = issueSessionTokens(db, cfg, { user: ch, clientType: ch.client_type, ip, userAgent });
  db.appendAuditLog({
    actorUserId: ch.user_id,
    actorRole: ch.access,
    action: 'auth.mfa_login',
    targetType: 'session',
    targetId: issued.sessionId,
    status: 'success',
    ipAddress: ip,
    userAgent,
  });
  return { user: ch, clientType: ch.client_type, issued };
}

export function setupMfa(db, cfg, user) {
  const secret = generateTotpSecret();
  const enc = encryptField(secret, mfaSubkey(cfg), `user:${user.id}`);
  db.run('UPDATE users SET mfa_secret_enc = ?, mfa_enabled = 0 WHERE id = ?', enc, user.id);
  return {
    secret,
    otpauthUri: buildOtpAuthUri(user.email, secret),
  };
}

export function confirmMfa(db, cfg, user, code, ip = '', userAgent = '') {
  const row = db.get('SELECT mfa_secret_enc FROM users WHERE id = ?', user.id);
  if (!row?.mfa_secret_enc) throw new HttpError(400, 'Сначала запустите настройку 2FA');
  const secret = decryptField(row.mfa_secret_enc, mfaSubkey(cfg), `user:${user.id}`);
  if (!verifyTotpCode(secret, String(code || ''))) {
    throw new HttpError(400, 'Неверный TOTP-код подтверждения');
  }

  const recoveryCodes = Array.from({ length: 8 }, () => randomToken(5).toUpperCase().slice(0, 8));
  const now = Date.now();
  db.tx(() => {
    db.run('UPDATE users SET mfa_enabled = 1, updated_at = datetime(\'now\') WHERE id = ?', user.id);
    db.run('DELETE FROM mfa_recovery_codes WHERE user_id = ?', user.id);
    for (const rc of recoveryCodes) {
      db.run('INSERT INTO mfa_recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)', user.id, sha256Hex(rc), now);
    }
  });
  db.appendAuditLog({
    actorUserId: user.id,
    actorRole: user.access,
    action: 'auth.mfa_enabled',
    targetType: 'user',
    targetId: user.id,
    status: 'success',
    ipAddress: ip,
    userAgent,
  });
  return { mfaEnabled: true, recoveryCodes };
}

export async function disableMfa(db, cfg, user, { currentPassword, code }, ip = '', userAgent = '') {
  const row = db.get('SELECT password_hash, mfa_enabled, mfa_secret_enc FROM users WHERE id = ?', user.id);
  const pwOk = await verifyPassword(String(currentPassword || ''), row?.password_hash || '');
  if (!pwOk.valid) throw new HttpError(400, 'Неверный текущий пароль');
  if (!row?.mfa_enabled) throw new HttpError(400, '2FA не включена');
  const secret = decryptField(row.mfa_secret_enc, mfaSubkey(cfg), `user:${user.id}`);
  if (!verifyTotpCode(secret, String(code || ''))) {
    throw new HttpError(400, 'Неверный TOTP-код');
  }
  db.tx(() => {
    db.run('UPDATE users SET mfa_enabled = 0, mfa_secret_enc = NULL, updated_at = datetime(\'now\') WHERE id = ?', user.id);
    db.run('DELETE FROM mfa_recovery_codes WHERE user_id = ?', user.id);
  });
  db.appendAuditLog({
    actorUserId: user.id,
    actorRole: user.access,
    action: 'auth.mfa_disabled',
    targetType: 'user',
    targetId: user.id,
    status: 'success',
    ipAddress: ip,
    userAgent,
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
    `SELECT s.id, s.token_family, s.user_id, s.client_type, s.refresh_expires_at, s.revoked_at,
            u.access, u.active
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.refresh_token_hash = ?`,
    hash
  );
  if (!sess || sess.revoked_at || !sess.active || !sess.refresh_expires_at || sess.refresh_expires_at < now) {
    throw new HttpError(401, 'Refresh-токен истёк или отозван');
  }

  const nextRefresh = randomToken(36);
  const nextAccess = signJwt({ sub: sess.user_id, sid: sess.id, role: sess.access }, cfg.authSecret, cfg.accessTokenTtlSec);
  const nextRefreshExp = now + cfg.refreshTokenDays * 86_400_000;

  db.run(
    `UPDATE sessions
     SET prev_refresh_hash = ?, refresh_token_hash = ?, refresh_expires_at = ?, expires_at = ?, last_used_at = ?
     WHERE id = ?`,
    hash, sha256Hex(nextRefresh), nextRefreshExp, nextRefreshExp, now, sess.id
  );

  return {
    accessToken: nextAccess,
    refreshToken: nextRefresh,
    expiresIn: cfg.accessTokenTtlSec,
    refreshExpiresAt: nextRefreshExp,
  };
}

/* ================= Secure Password Reset Tokens ================= */
export function createPasswordResetToken(db, { email, actorUser = null, ip = '' }) {
  const normEmail = String(email || '').trim().toLowerCase();
  const user = db.get('SELECT id, email, active FROM users WHERE email = ?', normEmail);
  if (!user || !user.active) {
    return { issued: false };
  }
  const rawToken = randomToken(32);
  const now = Date.now();
  db.tx(() => {
    db.run('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL', user.id);
    db.run(
      `INSERT INTO password_resets (user_id, token_hash, requested_by_ip, requested_by_user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      user.id, sha256Hex(rawToken), String(ip || '').slice(0, 100), actorUser?.id || null, now + PASSWORD_RESET_TTL_MS, now
    );
  });
  db.appendAuditLog({
    actorUserId: actorUser?.id || user.id,
    actorRole: actorUser?.access || null,
    action: 'auth.password_reset_requested',
    targetType: 'user',
    targetId: user.id,
    status: 'success',
    ipAddress: ip,
  });
  return {
    issued: true,
    userId: user.id,
    resetToken: rawToken,
    expiresAt: new Date(now + PASSWORD_RESET_TTL_MS).toISOString(),
  };
}

export async function consumePasswordResetToken(db, { token, newPassword, ip = '', userAgent = '' }) {
  const hash = sha256Hex(String(token || ''));
  const now = Date.now();
  const row = db.get(
    `SELECT pr.id, pr.user_id, pr.expires_at, pr.used_at, u.email, u.active
     FROM password_resets pr JOIN users u ON u.id = pr.user_id
     WHERE pr.token_hash = ?`,
    hash
  );
  if (!row || row.used_at || row.expires_at < now || !row.active) {
    throw new HttpError(400, 'Токен сброса пароля недействителен или истёк');
  }
  const validPw = validatePassword(newPassword, 'Новый пароль', { emailHint: row.email });
  const newHash = await hashPassword(validPw);
  db.tx(() => {
    db.run('UPDATE password_resets SET used_at = ? WHERE id = ?', now, row.id);
    db.run(
      "UPDATE users SET password_hash = ?, must_change_password = 0, failed_login_attempts = 0, locked_until = NULL, password_changed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
      newHash, row.user_id
    );
    // Revoke ALL active sessions upon password reset
    db.run("UPDATE sessions SET revoked_at = ?, revoked_reason = 'password_reset' WHERE user_id = ? AND revoked_at IS NULL", now, row.user_id);
  });
  db.appendAuditLog({
    actorUserId: row.user_id,
    action: 'auth.password_reset_completed',
    targetType: 'user',
    targetId: row.user_id,
    status: 'success',
    ipAddress: ip,
    userAgent,
  });
}
