import { RAW_RESPONSE } from '../core/http.mjs';
import { utcNowSql } from '../db/db.mjs';
import { HttpError, rejectUnknownFields } from '../core/validation.mjs';

/*
 * Personal settings of the signed-in user. Every route works on `user.id` only: there is no user id in the URL
 * or body, so an employee can never change another account, a role, permissions or HR data from here.
 */

export const PREFERENCE_DEFAULTS = Object.freeze({
  theme: 'system',
  accent: 'blue',
  language: 'ru',
  density: 'comfortable',
  contentWidth: 'full',
  startView: 'dashboard',
  dashboard: Object.freeze({ stats: true, projects: true, deadlines: true, team: true, mineOnly: false }),
  workspace: Object.freeze({ boardAssignee: 'all', projectsStatus: '', worklogHours: 1 }),
});

const ENUMS = {
  theme: ['system', 'light', 'dark'],
  accent: ['blue', 'violet', 'green', 'teal', 'orange', 'rose'],
  language: ['ru', 'en', 'am'],
  density: ['comfortable', 'compact'],
  contentWidth: ['full', 'centered'],
  startView: ['dashboard', 'mine', 'board', 'projects', 'worklogs', 'files'],
};
const DASHBOARD_KEYS = ['stats', 'projects', 'deadlines', 'team', 'mineOnly'];
const WORKSPACE_ENUMS = { boardAssignee: ['all', 'me'], projectsStatus: ['', 'planning', 'active', 'hold', 'done'] };
const WORKSPACE_NUMS = { worklogHours: [0.5, 1, 2, 4, 8] };

export const AVATAR_MAX_BYTES = 256 * 1024;

function bool(v, field) {
  if (typeof v !== 'boolean') throw new HttpError(400, `Поле «${field}» должно быть true или false`);
  return v;
}

function pick(v, list, field) {
  if (typeof v !== 'string' || !list.includes(v)) throw new HttpError(400, `Недопустимое значение поля «${field}»`);
  return v;
}

/** Merges stored JSON with the defaults; unknown or invalid stored values fall back to the default. */
export function normalizePreferences(stored) {
  const src = stored && typeof stored === 'object' ? stored : {};
  const out = { ...PREFERENCE_DEFAULTS, dashboard: { ...PREFERENCE_DEFAULTS.dashboard }, workspace: { ...PREFERENCE_DEFAULTS.workspace } };
  for (const [key, list] of Object.entries(ENUMS)) if (list.includes(src[key])) out[key] = src[key];
  for (const key of DASHBOARD_KEYS) if (typeof src.dashboard?.[key] === 'boolean') out.dashboard[key] = src.dashboard[key];
  for (const [key, list] of Object.entries(WORKSPACE_ENUMS)) if (list.includes(src.workspace?.[key])) out.workspace[key] = src.workspace[key];
  for (const [key, list] of Object.entries(WORKSPACE_NUMS)) if (list.includes(src.workspace?.[key])) out.workspace[key] = src.workspace[key];
  return out;
}

/** Validates a partial update strictly (unknown keys and bad values are rejected, not ignored). */
export function validatePreferencePatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Ожидается объект настроек');
  rejectUnknownFields(body, [...Object.keys(ENUMS), 'dashboard', 'workspace']);
  const patch = {};
  for (const [key, list] of Object.entries(ENUMS)) if (body[key] !== undefined) patch[key] = pick(body[key], list, key);
  if (body.dashboard !== undefined) {
    if (!body.dashboard || typeof body.dashboard !== 'object' || Array.isArray(body.dashboard)) throw new HttpError(400, 'Недопустимые настройки обзора');
    rejectUnknownFields(body.dashboard, DASHBOARD_KEYS);
    patch.dashboard = {};
    for (const key of DASHBOARD_KEYS) if (body.dashboard[key] !== undefined) patch.dashboard[key] = bool(body.dashboard[key], key);
  }
  if (body.workspace !== undefined) {
    if (!body.workspace || typeof body.workspace !== 'object' || Array.isArray(body.workspace)) throw new HttpError(400, 'Недопустимые настройки рабочего пространства');
    rejectUnknownFields(body.workspace, [...Object.keys(WORKSPACE_ENUMS), ...Object.keys(WORKSPACE_NUMS)]);
    patch.workspace = {};
    for (const [key, list] of Object.entries(WORKSPACE_ENUMS)) if (body.workspace[key] !== undefined) patch.workspace[key] = pick(body.workspace[key], list, key);
    for (const [key, list] of Object.entries(WORKSPACE_NUMS)) {
      if (body.workspace[key] === undefined) continue;
      if (!list.includes(body.workspace[key])) throw new HttpError(400, `Недопустимое значение поля «${key}»`);
      patch.workspace[key] = body.workspace[key];
    }
  }
  return patch;
}

/** Detects the image type from its first bytes; SVG and anything else is refused (no script-capable formats). */
export function detectAvatarMime(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export function registerSettingsRoutes(route, workDb, db) {
  /** One query: the normalized settings and whether the user has saved any yet. */
  function readPrefsRow(userId) {
    let row;
    try { row = workDb.get('SELECT prefs_json FROM user_preferences WHERE user_id = ?', userId); } catch { row = null; }
    let parsed = {};
    try { parsed = row?.prefs_json ? JSON.parse(row.prefs_json) : {}; } catch { parsed = {}; }
    return { preferences: normalizePreferences(parsed), stored: Boolean(row) };
  }
  const readPrefs = userId => readPrefsRow(userId).preferences;
  /** Same result from a users row that was joined with user_preferences (columns prefs_json, prefs_user_id). */
  function prefsFromRow(row) {
    let parsed = {};
    try { parsed = row?.prefs_json ? JSON.parse(row.prefs_json) : {}; } catch { parsed = {}; }
    return { preferences: normalizePreferences(parsed), stored: Boolean(row?.prefs_user_id) };
  }

  function avatarVersion(userId) {
    try { return Number(workDb.get('SELECT version FROM user_avatars WHERE user_id = ?', userId)?.version || 0); } catch { return 0; }
  }

  function hasStoredPrefs(userId) {
    try { return Boolean(workDb.get('SELECT user_id FROM user_preferences WHERE user_id = ?', userId)); } catch { return false; }
  }

  route('GET', '/api/me/preferences', {}, ({ user }) => ({ preferences: readPrefs(user.id), stored: hasStoredPrefs(user.id), avatarVersion: avatarVersion(user.id) }));

  route('PUT', '/api/me/preferences', { maxBodyBytes: 16 * 1024 }, ({ user, body }) => {
    const patch = validatePreferencePatch(body);
    const cur = readPrefs(user.id);
    const next = normalizePreferences({
      ...cur,
      ...patch,
      dashboard: { ...cur.dashboard, ...(patch.dashboard || {}) },
      workspace: { ...cur.workspace, ...(patch.workspace || {}) },
    });
    const json = JSON.stringify(next);
    const nowSql = utcNowSql();
    workDb.tx(() => {
      if (workDb.get('SELECT user_id FROM user_preferences WHERE user_id = ?', user.id)) {
        workDb.run('UPDATE user_preferences SET prefs_json = ?, updated_at = ? WHERE user_id = ?', json, nowSql, user.id);
      } else {
        workDb.run('INSERT INTO user_preferences (user_id, prefs_json, updated_at) VALUES (?, ?, ?)', user.id, json, nowSql);
      }
    });
    return { preferences: next };
  });

  // Upload or replace the profile photo. The client sends a square image already scaled down (base64).
  route('PUT', '/api/me/avatar', { maxBodyBytes: 400 * 1024 }, ({ user, body, ip, userAgent }) => {
    rejectUnknownFields(body, ['image']);
    const raw = typeof body.image === 'string' ? body.image.replace(/^data:image\/(png|jpeg|webp);base64,/, '') : '';
    if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new HttpError(400, 'Загрузите изображение PNG, JPEG или WebP');
    const buf = Buffer.from(raw, 'base64');
    if (!buf.length || buf.length > AVATAR_MAX_BYTES) throw new HttpError(413, 'Фото слишком большое: максимум 256 КБ');
    const mime = detectAvatarMime(buf);
    if (!mime) throw new HttpError(400, 'Загрузите изображение PNG, JPEG или WebP');
    const data = buf.toString('base64');
    const nowSql = utcNowSql();
    let version = 1;
    workDb.tx(() => {
      const cur = workDb.get('SELECT version FROM user_avatars WHERE user_id = ?', user.id);
      if (cur) {
        version = Number(cur.version || 0) + 1;
        workDb.run('UPDATE user_avatars SET mime = ?, data_b64 = ?, version = ?, updated_at = ? WHERE user_id = ?', mime, data, version, nowSql, user.id);
      } else {
        workDb.run('INSERT INTO user_avatars (user_id, mime, data_b64, version, updated_at) VALUES (?, ?, ?, ?, ?)', user.id, mime, data, version, nowSql);
      }
    });
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'profile.avatar_update', targetType: 'user', targetId: user.id,
      status: 'success', ipAddress: ip, userAgent, details: { bytes: buf.length, mime },
    });
    return { avatarVersion: version };
  });

  route('DELETE', '/api/me/avatar', {}, ({ user, ip, userAgent }) => {
    workDb.run('DELETE FROM user_avatars WHERE user_id = ?', user.id);
    db.appendAuditLog({
      actorUserId: user.id, actorRole: user.access, action: 'profile.avatar_remove', targetType: 'user', targetId: user.id,
      status: 'success', ipAddress: ip, userAgent,
    });
    return { avatarVersion: 0 };
  });

  // Profile photos are visible to signed-in users only (names and initials are already shown to colleagues).
  route('GET', '/api/users/:id/avatar', {}, ({ res, params }) => {
    const id = Number(params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, 'Фото не найдено');
    const row = workDb.get('SELECT mime, data_b64, version FROM user_avatars WHERE user_id = ?', id);
    if (!row) throw new HttpError(404, 'Фото не найдено');
    const buf = Buffer.from(row.data_b64, 'base64');
    const mime = detectAvatarMime(buf);
    if (!mime) throw new HttpError(404, 'Фото не найдено');
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': buf.length,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=86400',
    });
    res.end(buf);
    return RAW_RESPONSE;
  });

  return {
    readPrefs,
    readPrefsRow,
    prefsFromRow,
  };
}
