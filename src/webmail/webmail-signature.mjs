import fs from 'node:fs';
import path from 'node:path';
import { DIST_PUBLIC_DIR, PUBLIC_DIR } from '../core/config.mjs';
import { HttpError } from '../core/validation.mjs';

export const SIGNATURE_LANGS = ['auto', 'am', 'ru', 'en', 'none'];
export const CONCRETE_SIG_LANGS = ['am', 'ru', 'en'];
export const SIGNATURE_LOGO_CID = 'smarttech-logo@smarttechllc.am';
const MAX_LOGO_BYTES = 512 * 1024;

export const DEFAULT_SIGNATURES = Object.freeze({
  am: Object.freeze({
    closing: 'Հարգանքով՝',
    companyName: 'Սմարթ Տեխ ՍՊԸ',
    website: 'https://smarttechllc.am',
    address: 'Երևան, Հայաստան',
    phoneLabel: 'Հեռ․',
    footerNote: 'Խնդրում ենք հաշվի առնել, որ սույն էլ․ նամակը կարող է պարունակել կորպորատիվ տեղեկատվություն։',
  }),
  ru: Object.freeze({
    closing: 'С уважением,',
    companyName: 'ООО «Смарт Тех»',
    website: 'https://smarttechllc.am',
    address: 'Ереван, Армения',
    phoneLabel: 'Тел.',
    footerNote: 'Данное сообщение может содержать конфиденциальную корпоративную информацию.',
  }),
  en: Object.freeze({
    closing: 'Best regards,',
    companyName: 'Smart Tech LLC',
    website: 'https://smarttechllc.am',
    address: 'Yerevan, Armenia',
    phoneLabel: 'Tel.',
    footerNote: 'This email may contain confidential corporate information.',
  }),
});

function cleanSigField(val, maxLen = 160) {
  return String(val ?? '').replace(/[\r\n\0<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function cleanWebsiteUrl(raw) {
  const s = String(raw ?? '').trim().slice(0, 200);
  if (!s) return '';
  try {
    const candidate = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    const u = new URL(candidate);
    if (!['https:', 'http:'].includes(u.protocol)) return '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

export function normalizeSignatureTemplates(rawInput) {
  let parsed = rawInput;
  if (typeof rawInput === 'string') {
    try { parsed = rawInput.trim() ? JSON.parse(rawInput) : {}; } catch { parsed = {}; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  const out = {};
  for (const lang of CONCRETE_SIG_LANGS) {
    const def = DEFAULT_SIGNATURES[lang];
    const src = parsed[lang] && typeof parsed[lang] === 'object' ? parsed[lang] : {};
    out[lang] = {
      closing: src.closing !== undefined ? cleanSigField(src.closing, 80) : def.closing,
      companyName: src.companyName !== undefined ? cleanSigField(src.companyName, 120) : def.companyName,
      website: src.website !== undefined ? cleanWebsiteUrl(src.website) : def.website,
      address: src.address !== undefined ? cleanSigField(src.address, 140) : def.address,
      phoneLabel: src.phoneLabel !== undefined ? cleanSigField(src.phoneLabel, 24) : def.phoneLabel,
      footerNote: src.footerNote !== undefined ? cleanSigField(src.footerNote, 280) : def.footerNote,
    };
  }
  return out;
}

export function detectLogoMimeFromMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

export function parseAndValidateLogoUpload(rawData) {
  const s = String(rawData || '').trim();
  if (!s) return { mimeType: '', base64: null };
  const stripped = s.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
  let buf;
  try {
    buf = Buffer.from(stripped, 'base64');
  } catch {
    throw new HttpError(400, 'Некорректные данные изображения логотипа');
  }
  if (!buf.length) throw new HttpError(400, 'Файл логотипа пуст');
  if (buf.length > MAX_LOGO_BYTES) {
    throw new HttpError(413, 'Размер логотипа для подписи не должен превышать 512 КБ');
  }
  const mime = detectLogoMimeFromMagic(buf);
  if (!mime) {
    throw new HttpError(400, 'Поддерживаются только логотипы PNG, JPEG или WebP');
  }
  return { mimeType: mime, base64: buf.toString('base64') };
}

let cachedDefaultLogo = null;
export function getDefaultCompanyLogoAsset(cfg) {
  if (cachedDefaultLogo) return cachedDefaultLogo;
  const candidates = [
    cfg?.publicDir && path.join(cfg.publicDir, 'assets', 'icons', 'mail-company-logo.png'),
    cfg?.publicDir && path.join(cfg.publicDir, 'mail-company-logo.png'),
    path.join(PUBLIC_DIR, 'assets', 'icons', 'mail-company-logo.png'),
    path.join(PUBLIC_DIR, 'mail-company-logo.png'),
    path.join(DIST_PUBLIC_DIR, 'mail-company-logo.png'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const buffer = fs.readFileSync(p);
        if (buffer.length > 0) {
          cachedDefaultLogo = {
            mimeType: 'image/png',
            buffer,
            base64: buffer.toString('base64'),
            isDefault: true,
          };
          return cachedDefaultLogo;
        }
      }
    } catch { /* try next */ }
  }
  return { mimeType: '', buffer: Buffer.alloc(0), base64: '', isDefault: true };
}

export function getActiveCompanyLogoAsset(settingsRow, cfg) {
  const mime = String(settingsRow?.signature_logo_mime || '').trim();
  const b64 = String(settingsRow?.signature_logo_b64 || '').trim();
  if (mime && b64 && ['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
    try {
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > 0 && buf.length <= MAX_LOGO_BYTES && detectLogoMimeFromMagic(buf) === mime) {
        return { mimeType: mime, buffer: buf, base64: b64, isDefault: false };
      }
    } catch { /* fallback to default */ }
  }
  return getDefaultCompanyLogoAsset(cfg);
}

export function resolveSignatureLang(requestedLang, accountLang, settingsDefaultLang, userPreferredLang) {
  for (const cand of [requestedLang, accountLang, settingsDefaultLang]) {
    const c = String(cand || '').trim().toLowerCase();
    if (c === 'none') return 'none';
    if (CONCRETE_SIG_LANGS.includes(c)) return c;
  }
  const pref = String(userPreferredLang || '').trim().toLowerCase();
  if (pref === 'hy' || pref === 'am') return 'am';
  if (CONCRETE_SIG_LANGS.includes(pref)) return pref;
  return 'am';
}

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, m => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[m]));
}

export function buildSignatureData({
  userRow,
  accountRow,
  settings,
  lang = 'auto',
  logoSrc = '',
}) {
  const templates = normalizeSignatureTemplates(settings?.signatures);
  const effLang = resolveSignatureLang(
    lang,
    accountRow?.signature_lang,
    settings?.signatureDefaultLang,
    userRow?.preferred_language || userRow?.preferredLanguage
  );
  if (!settings?.signatureEnabled || effLang === 'none') {
    return { enabled: false, lang: 'none', fields: null, text: '', html: '' };
  }

  const tpl = templates[effLang] || templates.am;
  const name = cleanSigField(accountRow?.display_name || userRow?.name || '', 120);
  const title = cleanSigField(accountRow?.signature_title || userRow?.title || userRow?.positionName || '', 120);
  const department = cleanSigField(userRow?.department || '', 100);
  // Always dynamically reflects the sending mailbox email address!
  const email = cleanSigField(accountRow?.email || userRow?.email || '', 180).toLowerCase();
  const phone = cleanSigField(accountRow?.signature_phone || '', 64);
  const companyName = tpl.companyName || '';
  const website = tpl.website || '';
  const address = tpl.address || '';
  const closing = tpl.closing || '';
  const phoneLabel = tpl.phoneLabel || 'Tel.';
  const footerNote = tpl.footerNote || '';

  const textLines = [];
  if (closing) textLines.push(closing);
  if (name || title) textLines.push([name, title].filter(Boolean).join(' — '));
  if (department && companyName) textLines.push(`${department} · ${companyName}`);
  else if (companyName || department) textLines.push(companyName || department);
  const contactLine = [email, phone ? `${phoneLabel} ${phone}` : '', website].filter(Boolean).join(' | ');
  if (contactLine) textLines.push(contactLine);
  if (address) textLines.push(address);
  if (footerNote) textLines.push(footerNote);
  const text = textLines.length ? `-- \n${textLines.join('\n')}` : '';

  const metaParts = [];
  if (email) {
    metaParts.push(`<a href="mailto:${escHtml(email)}" style="color:#0d9488;text-decoration:none;font-weight:600">${escHtml(email)}</a>`);
  }
  if (phone) {
    metaParts.push(`<span style="color:#334155">${escHtml(phoneLabel)} ${escHtml(phone)}</span>`);
  }
  if (website) {
    const bareHost = website.replace(/^https?:\/\//i, '');
    metaParts.push(`<a href="${escHtml(website)}" style="color:#0f3a60;text-decoration:none;font-weight:600">${escHtml(bareHost)}</a>`);
  }

  const html = `
<div style="margin-top:18px;padding-top:12px;border-top:1px solid #e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;font-size:13px;line-height:1.45">
  ${closing ? `<div style="margin-bottom:10px;color:#475569">${escHtml(closing)}</div>` : ''}
  <table cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">
    <tr>
      ${logoSrc ? `<td style="vertical-align:middle;padding-right:14px;border-right:3px solid #0d9488"><img src="${escHtml(logoSrc)}" alt="${escHtml(companyName || 'Smart Tech')}" height="46" style="display:block;height:46px;width:auto;max-width:140px;border:0"></td>` : ''}
      <td style="vertical-align:middle;${logoSrc ? 'padding-left:14px' : ''}">
        ${name ? `<div style="font-size:15px;font-weight:700;color:#0f3a60;line-height:1.25">${escHtml(name)}</div>` : ''}
        ${title || department ? `<div style="font-size:12.5px;color:#475569;margin-top:2px">${escHtml([title, department].filter(Boolean).join(' · '))}</div>` : ''}
        ${companyName ? `<div style="font-size:12.5px;font-weight:600;color:#0f172a;margin-top:2px">${escHtml(companyName)}</div>` : ''}
        ${metaParts.length ? `<div style="font-size:12px;margin-top:5px">${metaParts.join(' &nbsp;·&nbsp; ')}</div>` : ''}
        ${address ? `<div style="font-size:11.5px;color:#64748b;margin-top:2px">${escHtml(address)}</div>` : ''}
      </td>
    </tr>
  </table>
  ${footerNote ? `<div style="margin-top:10px;font-size:11px;color:#64748b;max-width:560px">${escHtml(footerNote)}</div>` : ''}
</div>`.trim();

  return {
    enabled: true,
    lang: effLang,
    fields: { closing, name, title, department, companyName, email, phone, phoneLabel, website, address, footerNote },
    text,
    html,
  };
}

export function buildOutboundMailBodies({ plainTextBody, userRow, accountRow, settings, signatureLang, uiLang, logoBuffer, logoMime = 'image/png', hasLogo }) {
  const sig = buildSignatureData({
    userRow,
    accountRow,
    settings,
    lang: signatureLang || accountRow?.signature_lang || settings?.signatureDefaultLang || (uiLang || 'auto'),
    logoSrc: hasLogo ? `cid:${SIGNATURE_LOGO_CID}` : '',
  });
  const bodySafe = String(plainTextBody || '').trimEnd();
  const fullText = sig.enabled && sig.text ? `${bodySafe}\n\n${sig.text}` : bodySafe;
  const escapedHtmlBody = escHtml(bodySafe)
    .replace(/\r?\n/g, '<br>\n');
  const htmlDoc = `<!DOCTYPE html><html><body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:14px;line-height:1.55;color:#0f172a"><div>${escapedHtmlBody}</div>${sig.enabled && sig.html ? sig.html : ''}</body></html>`;
  const mime = logoMime && ['image/png', 'image/jpeg', 'image/webp'].includes(logoMime) ? logoMime : 'image/png';
  const ext = mime === 'image/jpeg' ? 'jpg' : (mime === 'image/webp' ? 'webp' : 'png');
  const inlineImages = sig.enabled && hasLogo && Buffer.isBuffer(logoBuffer) && logoBuffer.length > 0
    ? [{ cid: SIGNATURE_LOGO_CID, filename: `smarttech-logo.${ext}`, contentType: mime, content: logoBuffer }]
    : [];
  return {
    text: fullText,
    html: htmlDoc,
    inlineImages,
    signatureLang: sig.lang,
  };
}
