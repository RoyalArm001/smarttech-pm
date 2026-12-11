import { HttpError } from './validation.mjs';

export const GENDERS = ['male', 'female', 'unspecified'];
export const WELCOME_LANGUAGES = ['hy', 'ru', 'en'];

const NON_COUNTRY_ISO_CODES = new Set([
  'EU', 'EZ', 'QO', 'QU', 'UN', 'XA', 'XB', 'ZZ',
]);

function buildIsoCountryCodeSet() {
  const codes = new Set();
  if (typeof Intl?.DisplayNames === 'function') {
    const enNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
    for (let i = 65; i <= 90; i++) {
      for (let j = 65; j <= 90; j++) {
        const code = String.fromCharCode(i, j);
        if (NON_COUNTRY_ISO_CODES.has(code)) continue;
        const resolved = enNames.of(code);
        if (resolved && resolved !== code && !/^Unknown Region/i.test(resolved)) {
          codes.add(code);
        }
      }
    }
  }
  for (const core of ['AM', 'RU', 'US', 'GB', 'DE', 'FR', 'GE', 'UA', 'BY', 'KZ']) codes.add(core);
  return codes;
}

export const ISO_COUNTRY_CODES = buildIsoCountryCodeSet();

/** Validates and normalizes employee gender. Defaults to 'unspecified'. */
export function normalizeGender(value, fallback = 'unspecified') {
  if (value === undefined || value === null || value === '') return fallback;
  const g = String(value).trim().toLowerCase();
  if (!GENDERS.includes(g)) {
    throw new HttpError(400, 'Недопустимое значение поля «Пол»');
  }
  return g;
}

/** Validates and normalizes an ISO 3166-1 alpha-2 nationality/country code (or empty string). */
export function normalizeNationality(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const code = String(value).trim().toUpperCase();
  if (!code) return '';
  if (!/^[A-Z]{2}$/.test(code) || !ISO_COUNTRY_CODES.has(code)) {
    throw new HttpError(400, 'Недопустимый код страны (ISO 3166-1)');
  }
  return code;
}

/** Validates and normalizes email / profile language code ('hy', 'ru', 'en', or ''). */
export function normalizePreferredLanguage(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return '';
  if (raw === 'am' || raw === 'hy') return 'hy';
  if (raw === 'ru') return 'ru';
  if (raw === 'en') return 'en';
  throw new HttpError(400, 'Недопустимый язык приветственного письма');
}

/** Maps an ISO 3166 nationality code to the default welcome email language ('hy', 'ru', or 'en'). */
export function suggestEmailLanguageForNationality(nationality) {
  const code = String(nationality || '').trim().toUpperCase();
  if (code === 'AM') return 'hy';
  if (code === 'RU') return 'ru';
  return 'en';
}

/** Resolves effective welcome email language, preferring an explicit override and falling back to EN. */
export function resolveWelcomeLanguage({ preferredLanguage = '', nationality = '' } = {}) {
  const explicit = preferredLanguage ? normalizePreferredLanguage(preferredLanguage, '') : '';
  if (explicit) return explicit;
  return suggestEmailLanguageForNationality(nationality);
}
