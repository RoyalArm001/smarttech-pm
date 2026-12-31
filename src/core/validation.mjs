import net from 'node:net';

export class HttpError extends Error {
  constructor(status, message, code = undefined) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function pickAllowed(body, allowedFields) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Expected a JSON object');
  }
  const out = Object.create(null);
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new HttpError(400, `Forbidden field key: ${key}`);
    }
    if (allowedFields.includes(key)) {
      out[key] = body[key];
    }
  }
  return out;
}

export function rejectUnknownFields(body, allowedFields) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Expected a JSON object');
  }
  const allowed = new Set(allowedFields);
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_KEYS.has(key) || !allowed.has(key)) {
      throw new HttpError(400, `Field not allowed: ${key}`);
    }
  }
}

export function str(v, field, { required = false, min = 0, max = 200 } = {}) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string' && typeof v !== 'number') {
    throw new HttpError(400, `Поле «${field}» заполнено неверно`);
  }
  const s = String(v).replace(/\0/g, '').trim();
  if (required && !s) throw new HttpError(400, `Поле «${field}» обязательно`);
  if (s && s.length < min) throw new HttpError(400, `Поле «${field}» короче ${min} символов`);
  if (s.length > max) throw new HttpError(400, `Поле «${field}» длиннее ${max} символов`);
  return s;
}

export function oneOf(v, list, def, field) {
  if (v === undefined || v === null || v === '') return def;
  if (!list.includes(v)) throw new HttpError(400, `Недопустимое значение поля «${field}»`);
  return v;
}

export function dateStr(v, field) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    throw new HttpError(400, `Поле «${field}»: неверная дата`);
  }
  const parsed = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== v) {
    throw new HttpError(400, `Поле «${field}»: несуществующая дата`);
  }
  return v;
}

/**
 * Validates a task deadline as either date-only (`YYYY-MM-DD`) or 24-hour date+time
 * (`YYYY-MM-DDTHH:mm` or `YYYY-MM-DD HH:mm`), normalized to `YYYY-MM-DDTHH:mm` (16 chars).
 */
export function dueDateTimeStr(v, field) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') {
    throw new HttpError(400, `Поле «${field}»: неверный формат срока`);
  }
  const clean = v.trim();
  if (!clean) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    return dateStr(clean, field);
  }
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/.exec(clean);
  if (!m) {
    throw new HttpError(400, `Поле «${field}»: используйте дату YYYY-MM-DD или дату и время YYYY-MM-DD HH:mm (24 ч)`);
  }
  const ymd = dateStr(m[1], field);
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    throw new HttpError(400, `Поле «${field}»: неверное время (00:00–23:59)`);
  }
  return `${ymd}T${m[2]}:${m[3]}`;
}

export function num(v, field, { min = 0, max = 1e12 } = {}) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new HttpError(400, `Поле «${field}»: нужно число от ${min} до ${max}`);
  }
  return n;
}

export function refId(db, v, table, field, required = false) {
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpError(400, `Поле «${field}» обязательно`);
    return null;
  }
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0 || !db.recordExists(table, id)) {
    throw new HttpError(400, `Поле «${field}»: запись не найдена`);
  }
  return id;
}

export function emailStr(v) {
  const e = str(v, 'Email', { required: true, max: 200 }).toLowerCase();
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(e)) {
    throw new HttpError(400, 'Неверный формат email');
  }
  return e;
}

const COMMON_WEAK_PASSWORDS = new Set([
  '12345678', '123456789', '1234567890', 'password', 'password123',
  'qwerty123', 'admin123', 'admin1234', 'letmein123', 'welcome123',
  'smarttech', 'smarttech123', 'changeme123',
]);

export function validatePassword(v, field = 'Пароль', { emailHint = '' } = {}) {
  if (typeof v !== 'string') throw new HttpError(400, `${field}: ожидается строка`);
  if (v.length < 10) throw new HttpError(400, `${field}: минимум 10 символов`);
  if (v.length > 200) throw new HttpError(400, `${field}: слишком длинный`);
  const lower = v.toLowerCase();
  if (COMMON_WEAK_PASSWORDS.has(lower)) {
    throw new HttpError(400, `${field}: пароль слишком простой`);
  }
  if (emailHint) {
    const local = String(emailHint).split('@')[0]?.toLowerCase();
    if (local && local.length >= 4 && lower.includes(local)) {
      throw new HttpError(400, `${field}: не должен содержать ваш email`);
    }
  }
  let classes = 0;
  if (/[a-zа-яё]/.test(v)) classes++;
  if (/[A-ZА-ЯЁ]/.test(v)) classes++;
  if (/\d/.test(v)) classes++;
  if (/[^a-zA-Zа-яА-ЯёЁ0-9\s]/.test(v)) classes++;
  if (classes < 3) {
    throw new HttpError(400, `${field}: используйте минимум 3 категории символов (строчные, заглавные, цифры, спецсимволы)`);
  }
  return v;
}

export function idList(db, v, field, maxItems = 100) {
  if (v === undefined || v === null || v === '') return [];
  if (!Array.isArray(v) || v.length > maxItems) {
    throw new HttpError(400, `Поле «${field}» заполнено неверно`);
  }
  const ids = [...new Set(v.map(Number))];
  for (const id of ids) {
    if (!Number.isInteger(id) || id <= 0 || !db.recordExists('users', id)) {
      throw new HttpError(400, `Поле «${field}»: сотрудник не найден`);
    }
  }
  return ids;
}

/* ================= SSRF Outbound URL Guard ================= */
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
  const clean = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(clean);
  if (!family) return true;
  if (family === 4) {
    const parts = clean.split('.').map(Number);
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata / link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true;
    return false;
  }
  const h = expandIpv6Hextets(clean);
  if (!h) return true;
  // :: / ::1 / ::/96 IPv4-compatible / ::ffff:0:0/96 IPv4-mapped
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

export function assertSafeOutboundUrl(rawUrl, { allowedHosts = null } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl));
  } catch {
    throw new HttpError(400, 'Некорректный URL');
  }
  if (u.protocol !== 'https:') {
    throw new HttpError(400, 'Разрешён только HTTPS');
  }
  if (u.username || u.password) {
    throw new HttpError(400, 'Учётные данные в URL запрещены');
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new HttpError(400, 'Внутренние хосты запрещены (SSRF)');
  }
  if (net.isIP(host) && isPrivateOrReservedIp(host)) {
    throw new HttpError(400, 'Приватные и локальные IP-адреса запрещены (SSRF)');
  }
  if (allowedHosts && !allowedHosts.has(host)) {
    throw new HttpError(400, `Хост ${host} отсутствует в белом списке`);
  }
  return u.toString();
}
