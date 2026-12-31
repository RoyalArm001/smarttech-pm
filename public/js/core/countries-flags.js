(function (global) {
  'use strict';

  const FIXED_NATIONALITIES = [
    { code: 'AM', defaultLang: 'hy', en: 'Armenian', ru: 'Армянская', hy: 'Հայկական' },
    { code: 'RU', defaultLang: 'ru', en: 'Russian', ru: 'Российская', hy: 'Ռուսական' },
    { code: 'BY', defaultLang: 'ru', en: 'Belarusian', ru: 'Белорусская', hy: 'Բելառուսական' },
    { code: 'UZ', defaultLang: 'ru', en: 'Uzbek', ru: 'Узбекская', hy: 'Ուզբեկական' },
    { code: 'KZ', defaultLang: 'ru', en: 'Kazakh', ru: 'Казахстанская', hy: 'Ղազախական' },
    { code: 'CN', defaultLang: 'en', en: 'Chinese', ru: 'Китайская', hy: 'Չինական' },
    { code: 'IN', defaultLang: 'en', en: 'Indian', ru: 'Индийская', hy: 'Հնդկական' },
    { code: 'EU', defaultLang: 'en', en: 'European / English-speaking', ru: 'Европейская / англоязычная', hy: 'Եվրոպական / անգլալեզու' },
  ];
  const FIXED_MAP = new Map(FIXED_NATIONALITIES.map(c => [c.code, c]));
  const RU_LANG_NATIONALITIES = new Set(['RU', 'BY', 'UZ', 'KZ']);

  const NON_COUNTRIES = new Set(['EZ', 'QO', 'QU', 'UN', 'XA', 'XB', 'ZZ']);

  // Fallback localized Armenian names for pre-existing employee nationality records
  const HY_NAMES = {
    AM: 'Հայկական', RU: 'Ռուսական', BY: 'Բելառուսական', UZ: 'Ուզբեկական', KZ: 'Ղազախական',
    CN: 'Չինական', IN: 'Հնդկական', EU: 'Եվրոպական / անգլալեզու',
    US: 'ԱՄՆ', GB: 'Մեծ Բրիտանիա', DE: 'Գերմանիա', FR: 'Ֆրանսիա', GE: 'Վրաստան', UA: 'Ուկրաինա',
    IT: 'Իտալիա', ES: 'Իսպանիա', PL: 'Լեհաստան', NL: 'Նիդեռլանդներ', CH: 'Շվեյցարիա',
    GR: 'Հունաստան', CY: 'Կիպրոս', CA: 'Կանադա', AE: 'ԱՄԷ', IR: 'Իրան',
    JP: 'Ճապոնիա', KR: 'Հարավային Կորեա', IL: 'Իսրայել',
  };

  function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function currentLang() {
    const raw = global.AppI18n?.getLanguage?.() || 'ru';
    return raw === 'am' ? 'hy' : raw;
  }

  function buildAllKnownCountries() {
    const list = [...FIXED_NATIONALITIES];
    const enDisp = typeof Intl?.DisplayNames === 'function' ? new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }) : null;
    const ruDisp = typeof Intl?.DisplayNames === 'function' ? new Intl.DisplayNames(['ru'], { type: 'region', fallback: 'code' }) : null;
    const hyDisp = typeof Intl?.DisplayNames === 'function' ? new Intl.DisplayNames(['hy'], { type: 'region', fallback: 'code' }) : null;
    if (enDisp) {
      for (let i = 65; i <= 90; i++) {
        for (let j = 65; j <= 90; j++) {
          const code = String.fromCharCode(i, j);
          if (NON_COUNTRIES.has(code) || FIXED_MAP.has(code)) continue;
          const en = enDisp.of(code);
          if (!en || en === code || /^Unknown/i.test(en)) continue;
          const ru = ruDisp?.of(code) || en;
          const hyRaw = hyDisp?.of(code);
          const hy = (hyRaw && hyRaw !== code) ? hyRaw : (HY_NAMES[code] || en);
          list.push({ code, defaultLang: suggestLanguageForNationality(code), en, ru: ru === code ? en : ru, hy });
        }
      }
    }
    return list;
  }

  const COUNTRIES = FIXED_NATIONALITIES;
  const LEGACY_MAP = new Map(buildAllKnownCountries().map(c => [c.code, c]));
  const COUNTRY_MAP = LEGACY_MAP;

  // Compact local SVG flag geometry definitions (zero external network fetches)
  const H_STRIPS = {
    AM: ['#d90012', '#0033a0', '#f2a800'],
    RU: ['#ffffff', '#0039a6', '#d52b1e'],
    UA: ['#0057b7', '#ffd700'],
    DE: ['#111827', '#dd0000', '#ffce00'],
    NL: ['#ae1c28', '#ffffff', '#21468b'],
    LU: ['#ed2939', '#ffffff', '#00a1de'],
    AT: ['#ed2939', '#ffffff', '#ed2939'],
    HU: ['#cd2a3e', '#ffffff', '#436f4d'],
    BG: ['#ffffff', '#00966e', '#d62612'],
    EE: ['#0072ce', '#111827', '#ffffff'],
    LT: ['#fdb913', '#006a44', '#c1272d'],
    LV: ['#9e3039', '#9e3039', '#ffffff', '#9e3039', '#9e3039'],
    PL: ['#ffffff', '#dc143c'],
    MC: ['#ce1126', '#ffffff'],
    ID: ['#ce1126', '#ffffff'],
    AT2: ['#ed2939', '#ffffff', '#ed2939'],
    AE_BASE: ['#00732f', '#ffffff', '#111827'],
    AR: ['#74acdf', '#ffffff', '#74acdf'],
    CO: ['#fcd116', '#fcd116', '#003893', '#ce1126'],
    EC: ['#ffdd00', '#ffdd00', '#034ea2', '#ed1c24'],
    VE: ['#ffcc00', '#00247d', '#cf142b'],
    BO: ['#d52b1e', '#f9e300', '#007934'],
    ES: ['#aa151b', '#f1bf00', '#f1bf00', '#aa151b'],
    TH: ['#a51931', '#f4f5f8', '#2d2a4a', '#2d2a4a', '#f4f5f8', '#a51931'],
    SL: ['#1eb53a', '#ffffff', '#0072c6'],
    GA: ['#009e60', '#fcd116', '#3a75c4'],
    CR: ['#002b7f', '#ffffff', '#ce1126', '#ce1126', '#ffffff', '#002b7f'],
    IN: ['#ff9933', '#ffffff', '#138808'],
    IR: ['#239f40', '#ffffff', '#da0000'],
    EG: ['#ce1126', '#ffffff', '#111827'],
    SY: ['#ce1126', '#ffffff', '#111827'],
    IQ: ['#ce1126', '#ffffff', '#111827'],
    LB: ['#ed1c24', '#ffffff', '#ffffff', '#ed1c24'],
    AZ: ['#0092bc', '#e4002b', '#00af66'],
    UZ: ['#0099b5', '#ffffff', '#1eb53a'],
    TJ: ['#cc0000', '#ffffff', '#006600'],
    MM: ['#fecb00', '#34b233', '#ea2839'],
    ET: ['#078930', '#fcdd09', '#da121a'],
    GH: ['#cf0921', '#fcd116', '#006b3f'],
    YE: ['#ce1126', '#ffffff', '#111827'],
    HR: ['#ff0000', '#ffffff', '#171796'],
    SK: ['#ffffff', '#0b4ea2', '#ee1c25'],
    SI: ['#ffffff', '#005da4', '#ed1c24'],
    RS: ['#c6363c', '#0c4076', '#ffffff'],
    PY: ['#d52b1e', '#ffffff', '#0038a8'],
    MA_SKIP: null,
  };

  const V_STRIPS = {
    FR: ['#002395', '#ffffff', '#ed2939'],
    IT: ['#009246', '#ffffff', '#ce2b37'],
    BE: ['#111827', '#fae042', '#ed2939'],
    IE: ['#169b62', '#ffffff', '#ff883e'],
    RO: ['#002b7f', '#fcd116', '#ce1126'],
    MD: ['#0046ae', '#ffd200', '#cc092f'],
    CI: ['#f77f00', '#ffffff', '#009e60'],
    ML: ['#14b53a', '#fcd116', '#ce1126'],
    GN: ['#ce1126', '#fcd116', '#009460'],
    SN: ['#00853f', '#fdef42', '#e31b23'],
    CM: ['#007a5e', '#ce1126', '#fcd116'],
    TD: ['#002664', '#fecb00', '#c60c30'],
    PE: ['#d91023', '#ffffff', '#d91023'],
    NG: ['#008751', '#ffffff', '#008751'],
    CA: ['#d80621', '#ffffff', '#ffffff', '#d80621'],
    MX: ['#006847', '#ffffff', '#ce1126'],
    PT: ['#006600', '#ff0000', '#ff0000'],
    BY: ['#d22730', '#009739'],
    KZ: ['#00afca'],
    KZ_ALT: null,
  };

  const NORDICS = {
    SE: ['#006aa7', '#fecc00'],
    DK: ['#c60c30', '#ffffff'],
    FI: ['#ffffff', '#003580'],
    NO: ['#ba0c2f', '#ffffff', '#00205b'],
    IS: ['#02529c', '#ffffff', '#dc1e35'],
    AX: ['#0053a5', '#ffce00', '#d21034'],
  };

  const CUSTOM_SVG = {
    GB: '<rect width="24" height="18" fill="#012169"/><path d="M0 0L24 18M24 0L0 18" stroke="#fff" stroke-width="3.4"/><path d="M0 0L24 18M24 0L0 18" stroke="#C8102E" stroke-width="1.8"/><path d="M12 0V18M0 9H24" stroke="#fff" stroke-width="5.4"/><path d="M12 0V18M0 9H24" stroke="#C8102E" stroke-width="3"/>',
    US: '<rect width="24" height="18" fill="#ffffff"/><path d="M0 1h24M0 3.7h24M0 6.4h24M0 9.1h24M0 11.8h24M0 14.5h24M0 17.2h24" stroke="#b22234" stroke-width="1.35"/><rect width="10.5" height="9.6" fill="#3c3b6e"/><circle cx="2.3" cy="2.3" r=".6" fill="#fff"/><circle cx="5.2" cy="2.3" r=".6" fill="#fff"/><circle cx="8.1" cy="2.3" r=".6" fill="#fff"/><circle cx="3.7" cy="4.8" r=".6" fill="#fff"/><circle cx="6.7" cy="4.8" r=".6" fill="#fff"/><circle cx="2.3" cy="7.3" r=".6" fill="#fff"/><circle cx="5.2" cy="7.3" r=".6" fill="#fff"/><circle cx="8.1" cy="7.3" r=".6" fill="#fff"/>',
    GE: '<rect width="24" height="18" fill="#ffffff"/><path d="M12 0V18M0 9H24" stroke="#ff0000" stroke-width="3.6"/><path d="M5.5 2.5v3M4 4h3M18.5 2.5v3M17 4h3M5.5 12.5v3M4 14h3M18.5 12.5v3M17 14h3" stroke="#ff0000" stroke-width="1.3"/>',
    CH: '<rect width="24" height="18" fill="#d52b1e"/><path d="M12 4v10M7 9h10" stroke="#ffffff" stroke-width="3"/>',
    GR: '<rect width="24" height="18" fill="#0d5eaf"/><path d="M0 3h24M0 7h24M0 11h24M0 15h24" stroke="#fff" stroke-width="2"/><rect width="10" height="10" fill="#0d5eaf"/><path d="M5 0v10M0 5h10" stroke="#fff" stroke-width="2"/>',
    JP: '<rect width="24" height="18" fill="#ffffff"/><circle cx="12" cy="9" r="4.8" fill="#bc002d"/>',
    KR: '<rect width="24" height="18" fill="#ffffff"/><path d="M12 5a4 4 0 0 1 0 8 2 2 0 0 1 0-4 2 2 0 0 0 0-4Z" fill="#cd2e3a"/><path d="M12 13a4 4 0 0 1 0-8 2 2 0 0 1 0 4 2 2 0 0 0 0 4Z" fill="#0047a0"/>',
    CN: '<rect width="24" height="18" fill="#de2910"/><polygon points="5,2.6 5.7,4.8 8,4.8 6.1,6.1 6.8,8.3 5,7 3.2,8.3 3.9,6.1 2,4.8 4.3,4.8" fill="#ffde00"/><circle cx="9.6" cy="2.5" r=".75" fill="#ffde00"/><circle cx="11" cy="4.4" r=".75" fill="#ffde00"/><circle cx="11" cy="6.8" r=".75" fill="#ffde00"/><circle cx="9.5" cy="8.5" r=".75" fill="#ffde00"/>',
    IN: '<rect width="24" height="6" y="0" fill="#ff9933"/><rect width="24" height="6" y="6" fill="#ffffff"/><rect width="24" height="6" y="12" fill="#138808"/><circle cx="12" cy="9" r="2.2" fill="none" stroke="#000080" stroke-width="0.8"/><circle cx="12" cy="9" r="0.55" fill="#000080"/>',
    UZ: '<rect width="24" height="5.6" y="0" fill="#0099b5"/><rect width="24" height="0.8" y="5.6" fill="#ce1126"/><rect width="24" height="5.2" y="6.4" fill="#ffffff"/><rect width="24" height="0.8" y="11.6" fill="#ce1126"/><rect width="24" height="5.6" y="12.4" fill="#1eb53a"/><circle cx="4.2" cy="2.8" r="1.4" fill="#ffffff"/><circle cx="4.8" cy="2.8" r="1.15" fill="#0099b5"/><circle cx="7.4" cy="2" r="0.45" fill="#ffffff"/><circle cx="9" cy="2" r="0.45" fill="#ffffff"/><circle cx="7.4" cy="3.6" r="0.45" fill="#ffffff"/><circle cx="9" cy="3.6" r="0.45" fill="#ffffff"/><circle cx="10.6" cy="3.6" r="0.45" fill="#ffffff"/>',
    EU: '<rect width="24" height="18" fill="#003399"/><circle cx="12" cy="3.5" r="0.7" fill="#ffcc00"/><circle cx="14.7" cy="4.2" r="0.7" fill="#ffcc00"/><circle cx="16.8" cy="6.2" r="0.7" fill="#ffcc00"/><circle cx="17.5" cy="9" r="0.7" fill="#ffcc00"/><circle cx="16.8" cy="11.8" r="0.7" fill="#ffcc00"/><circle cx="14.7" cy="13.8" r="0.7" fill="#ffcc00"/><circle cx="12" cy="14.5" r="0.7" fill="#ffcc00"/><circle cx="9.3" cy="13.8" r="0.7" fill="#ffcc00"/><circle cx="7.2" cy="11.8" r="0.7" fill="#ffcc00"/><circle cx="6.5" cy="9" r="0.7" fill="#ffcc00"/><circle cx="7.2" cy="6.2" r="0.7" fill="#ffcc00"/><circle cx="9.3" cy="4.2" r="0.7" fill="#ffcc00"/>',
    IL: '<rect width="24" height="18" fill="#ffffff"/><rect y="2" width="24" height="2.4" fill="#0038b8"/><rect y="13.6" width="24" height="2.4" fill="#0038b8"/><polygon points="12,5.3 14.8,10.5 9.2,10.5" fill="none" stroke="#0038b8" stroke-width="1.1"/><polygon points="12,12.7 14.8,7.5 9.2,7.5" fill="none" stroke="#0038b8" stroke-width="1.1"/>',
    TR: '<rect width="24" height="18" fill="#e30a17"/><circle cx="10.2" cy="9" r="4.2" fill="#fff"/><circle cx="11.4" cy="9" r="3.4" fill="#e30a17"/><polygon points="15.2,7 15.8,8.7 17.5,8.7 16.1,9.7 16.6,11.4 15.2,10.4 13.8,11.4 14.3,9.7 12.9,8.7 14.6,8.7" fill="#fff"/>',
    AE: '<rect width="24" height="6" y="0" fill="#00732f"/><rect width="24" height="6" y="6" fill="#ffffff"/><rect width="24" height="6" y="12" fill="#111827"/><rect width="6.5" height="18" fill="#ff0000"/>',
    SA: '<rect width="24" height="18" fill="#006c35"/><path d="M6 12h12" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/><rect x="7.5" y="6.5" width="9" height="2.5" rx="1" fill="#fff" opacity=".9"/>',
    BR: '<rect width="24" height="18" fill="#009c3b"/><polygon points="12,2.5 21.5,9 12,15.5 2.5,9" fill="#ffdf00"/><circle cx="12" cy="9" r="3.2" fill="#002776"/>',
    CZ: '<rect width="24" height="9" y="0" fill="#ffffff"/><rect width="24" height="9" y="9" fill="#d7141a"/><polygon points="0,0 11,9 0,18" fill="#11457e"/>',
    BY: '<rect width="24" height="12" y="0" fill="#d22730"/><rect width="24" height="6" y="12" fill="#009739"/><rect width="3.8" height="18" fill="#ffffff"/><path d="M1.9 1.6l1.1 1.9-1.1 1.9-1.1-1.9zM1.9 7.1l1.1 1.9-1.1 1.9-1.1-1.9zM1.9 12.6l1.1 1.9-1.1 1.9-1.1-1.9z" fill="#d22730"/>',
    KZ: '<rect width="24" height="18" fill="#00afca"/><circle cx="13" cy="8.5" r="2.9" fill="#fec50c"/><circle cx="13" cy="8.5" r="4.1" fill="none" stroke="#fec50c" stroke-width="0.65" stroke-dasharray="1.1 1.1"/><rect x="1.6" y="2" width="2" height="14" rx=".8" fill="#fec50c"/>',
    CY: '<rect width="24" height="18" fill="#ffffff"/><ellipse cx="12" cy="8.2" rx="4.6" ry="2.6" fill="#d57800"/><path d="M8.5 13c2.2 1.2 4.8 1.2 7 0" stroke="#4e5b31" stroke-width="1.3" fill="none"/>',
    AU: '<rect width="24" height="18" fill="#00008b"/><rect width="11" height="9" fill="#012169"/><path d="M0 0L11 9M11 0L0 9" stroke="#fff" stroke-width="1.8"/><path d="M5.5 0V9M0 4.5H11" stroke="#fff" stroke-width="2.6"/><path d="M5.5 0V9M0 4.5H11" stroke="#C8102E" stroke-width="1.4"/><circle cx="17.5" cy="5.5" r="1.1" fill="#fff"/><circle cx="19.5" cy="9.5" r="1.1" fill="#fff"/><circle cx="16.5" cy="13.5" r="1.1" fill="#fff"/><circle cx="5.5" cy="13.5" r="1.5" fill="#fff"/>',
    NZ: '<rect width="24" height="18" fill="#00247d"/><rect width="11" height="9" fill="#012169"/><path d="M0 0L11 9M11 0L0 9" stroke="#fff" stroke-width="1.8"/><path d="M5.5 0V9M0 4.5H11" stroke="#fff" stroke-width="2.6"/><path d="M5.5 0V9M0 4.5H11" stroke="#C8102E" stroke-width="1.4"/><circle cx="17.5" cy="4.5" r="1" fill="#cc142b"/><circle cx="19.5" cy="8.5" r="1" fill="#cc142b"/><circle cx="17.5" cy="13.5" r="1" fill="#cc142b"/>',
    CL: '<rect width="24" height="9" y="0" fill="#ffffff"/><rect width="24" height="9" y="9" fill="#d52b1e"/><rect width="9" height="9" fill="#0039a6"/><circle cx="4.5" cy="4.5" r="1.6" fill="#fff"/>',
    ZA: '<rect width="24" height="6" y="0" fill="#e03c31"/><rect width="24" height="6" y="12" fill="#001489"/><rect width="24" height="6" y="6" fill="#ffffff"/><polygon points="0,0 11,9 0,18" fill="#007749"/><polygon points="0,2.5 8,9 0,15.5" fill="#111827"/>',
  };

  function innerFlagShapes(code) {
    if (CUSTOM_SVG[code]) return CUSTOM_SVG[code];
    if (NORDICS[code]) {
      const [bg, outer, inner] = NORDICS[code];
      return `<rect width="24" height="18" fill="${bg}"/><path d="M8.5 0V18M0 9H24" stroke="${outer}" stroke-width="${inner ? 4.4 : 3.2}"/>${inner ? `<path d="M8.5 0V18M0 9H24" stroke="${inner}" stroke-width="2.2"/>` : ''}`;
    }
    if (H_STRIPS[code]) {
      const cols = H_STRIPS[code];
      const h = 18 / cols.length;
      return cols.map((c, idx) => `<rect width="24" height="${(h + 0.1).toFixed(2)}" y="${(idx * h).toFixed(2)}" fill="${c}"/>`).join('');
    }
    if (V_STRIPS[code]) {
      const cols = V_STRIPS[code];
      const w = 24 / cols.length;
      const body = cols.map((c, idx) => `<rect width="${(w + 0.1).toFixed(2)}" height="18" x="${(idx * w).toFixed(2)}" fill="${c}"/>`).join('');
      return code === 'CA' ? `${body}<circle cx="12" cy="9" r="2.7" fill="#d80621"/>` : body;
    }
    // Deterministic crisp ISO badge fallback so all 249 ISO 3166 codes render completely offline
    const hash = code.charCodeAt(0) * 31 + code.charCodeAt(1);
    const hues = ['#1e3a8a', '#0f766e', '#1d4ed8', '#334155', '#4338ca', '#0369a1'];
    const c1 = hues[hash % hues.length];
    return `<rect width="24" height="18" fill="${c1}"/><rect y="12.5" width="24" height="5.5" fill="#0f172a" opacity=".28"/><text x="12" y="11.6" text-anchor="middle" font-family="ui-sans-serif,system-ui,sans-serif" font-size="7.5" font-weight="700" fill="#ffffff">${escHtml(code)}</text>`;
  }

  let flagUid = 0;

  function flagSvg(code, { size = 16, cls = '' } = {}) {
    const clean = String(code || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(clean) || !COUNTRY_MAP.has(clean)) return '';
    const clipId = `stFlag_${clean}_${++flagUid}`;
    const w = Math.round(size * 4 / 3);
    return `<svg class="country-flag-svg ${escHtml(cls)}" width="${w}" height="${size}" viewBox="0 0 24 18" aria-hidden="true"><defs><clipPath id="${clipId}"><rect width="24" height="18" rx="2.4"/></clipPath></defs><g clip-path="url(#${clipId})">${innerFlagShapes(clean)}</g><rect x="0.35" y="0.35" width="23.3" height="17.3" rx="2.2" fill="none" stroke="rgba(128,128,128,0.28)" stroke-width="0.7"/></svg>`;
  }

  function getCountryName(code, lang = currentLang()) {
    const clean = String(code || '').trim().toUpperCase();
    const item = COUNTRY_MAP.get(clean);
    if (!item) return clean;
    if (lang === 'hy' || lang === 'am') return item.hy || item.en;
    if (lang === 'ru') return item.ru || item.en;
    return item.en;
  }

  function defaultAvatarUrl(gender) {
    if (gender === 'male') return '/avatar-male.svg';
    if (gender === 'female') return '/avatar-female.svg';
    return '/avatar-neutral.svg';
  }

  function suggestLanguageForNationality(code) {
    const clean = String(code || '').trim().toUpperCase();
    if (clean === 'AM') return 'hy';
    if (RU_LANG_NATIONALITIES.has(clean)) return 'ru';
    return 'en';
  }

  function displayLanguageBadgeCode(lang) {
    const raw = String(lang || '').trim().toLowerCase();
    if (raw === 'hy' || raw === 'am') return 'AM';
    if (raw === 'ru') return 'RU';
    return 'EN';
  }

  /**
   * Mounts a compact fixed-option nationality selector backed by a hidden `<input name="...">`
   * displaying local SVG flags and preserving any pre-existing legacy ISO code without loss.
   */
  function mountNationalityPicker(container, {
    name = 'nationality',
    value = '',
    disabled = false,
    placeholder = 'Не указана',
    onChange = null,
  } = {}) {
    if (!container) return null;
    let cur = String(value || '').trim().toUpperCase();
    if (cur && !COUNTRY_MAP.has(cur)) cur = '';
    const lang = currentLang();
    const tFn = s => (global.AppI18n?.translate ? global.AppI18n.translate(s) : s);

    container.className = 'nat-picker';
    container.innerHTML = `
      <input type="hidden" name="${escHtml(name)}" value="${escHtml(cur)}">
      <button type="button" class="nat-trigger" ${disabled ? 'disabled' : ''} aria-haspopup="listbox" aria-expanded="false">
        <span class="nat-trigger-val"></span>
        <span class="nat-caret" aria-hidden="true">▾</span>
      </button>
      <div class="nat-menu" hidden>
        <div class="nat-list" role="listbox"></div>
      </div>`;

    const hidden = container.querySelector(`input[name="${name}"]`);
    const trigger = container.querySelector('.nat-trigger');
    const valSpan = container.querySelector('.nat-trigger-val');
    const menu = container.querySelector('.nat-menu');
    const listEl = container.querySelector('.nat-list');

    const paintTrigger = () => {
      if (cur && COUNTRY_MAP.has(cur)) {
        valSpan.innerHTML = `${flagSvg(cur, { size: 15 })}<span>${escHtml(getCountryName(cur, lang))}</span><small class="nat-iso">${escHtml(displayLanguageBadgeCode(suggestLanguageForNationality(cur)))}</small>`;
      } else {
        valSpan.innerHTML = `<span class="sub">${escHtml(tFn(placeholder))}</span>`;
      }
    };

    const paintList = () => {
      const optionsList = [...FIXED_NATIONALITIES];
      if (cur && !FIXED_MAP.has(cur) && COUNTRY_MAP.has(cur)) {
        optionsList.unshift(COUNTRY_MAP.get(cur));
      }
      const rows = [
        `<button type="button" class="nat-opt ${cur === '' ? 'selected' : ''}" role="option" aria-selected="${cur === '' ? 'true' : 'false'}" data-nat-code="">
          <span class="sub">— ${escHtml(tFn(placeholder))} —</span>
        </button>`,
        ...optionsList.map(c => `<button type="button" class="nat-opt ${cur === c.code ? 'selected' : ''}" role="option" aria-selected="${cur === c.code ? 'true' : 'false'}" data-nat-code="${escHtml(c.code)}">
          ${flagSvg(c.code, { size: 15 })}
          <span class="nat-opt-name">${escHtml(getCountryName(c.code, lang))}</span>
          <small class="nat-iso">${escHtml(displayLanguageBadgeCode(suggestLanguageForNationality(c.code)))}</small>
        </button>`),
      ];
      listEl.innerHTML = rows.join('');
    };

    const close = () => {
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
    };

    const selectCode = code => {
      cur = code;
      hidden.value = code;
      paintTrigger();
      close();
      if (typeof onChange === 'function') onChange(code);
    };

    const docClick = e => {
      if (!container.isConnected) {
        document.removeEventListener('click', docClick, true);
        return;
      }
      if (!container.contains(e.target)) close();
    };
    document.addEventListener('click', docClick, true);

    trigger.onclick = () => {
      if (disabled) return;
      const openNow = !menu.hidden;
      if (openNow) {
        close();
      } else {
        menu.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        paintList();
      }
    };

    trigger.onkeydown = e => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); trigger.focus(); }
    };
    listEl.onclick = e => {
      const opt = e.target.closest('[data-nat-code]');
      if (opt) selectCode(opt.dataset.natCode || '');
    };

    paintTrigger();
    return {
      getValue: () => cur,
      setValue: next => {
        cur = String(next || '').trim().toUpperCase();
        if (cur && !COUNTRY_MAP.has(cur)) cur = '';
        hidden.value = cur;
        paintTrigger();
      },
    };
  }

  global.SmartTechCountries = {
    COUNTRIES,
    FIXED_NATIONALITIES,
    flagSvg,
    getCountryName,
    defaultAvatarUrl,
    suggestLanguageForNationality,
    displayLanguageBadgeCode,
    mountNationalityPicker,
  };
}(window));
