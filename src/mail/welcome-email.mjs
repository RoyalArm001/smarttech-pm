import crypto from 'node:crypto';
import { resolveLiveSmtpConfig } from '../core/config.mjs';
import { resolveWelcomeLanguage, toDisplayEmailLanguageCode } from '../core/countries.mjs';
import { isMailConfigured, sendMail } from './mail.mjs';

const PLATFORM_URL = 'https://bebest.am';

const ACCESS_NOTICES = Object.freeze({
  hy: {
    maskedPassword: '[Գաղտնիության համար թաքցված է]',
    maskedActivationLink: '[Մեկանգամյա ակտիվացման հղումը թաքցված է և ուղարկվել է աշխատակցին]',
    previewActivationLink: '[Մեկանգամյա ակտիվացման հղումը (գործում է 24 ժամ) կստեղծվի ուղարկման պահին]',
    unchangedPassword: 'Ձեր գործող գաղտնաբառը չի փոխվել',
    activeAccountNotice: 'Ձեր հաշիվը արդեն ակտիվացված է։ Մուտք գործելու համար օգտագործեք Ձեր գաղտնաբառը կամ անհրաժեշտության դեպքում օգտվեք գաղտնաբառի վերականգնման գործառույթից։',
    accessPasswordLabel: '🔑 Գաղտնաբառ (Password)',
    activationLinkLabel: '🔗 Ակտիվացման հղում',
    activationCtaLabel: 'Ակտիվացնել հաշիվը',
    activationSecurityNotice: 'Անվտանգության նկատառումներով գաղտնաբառերը էլ. փոստով չեն ուղարկվում։ Սեղմեք «Ակտիվացնել հաշիվը» կոճակը՝ Ձեր անձնական գաղտնաբառը սահմանելու համար։ Հղումը մեկանգամյա է և գործում է 24 ժամ։',
  },
  ru: {
    maskedPassword: '[Скрыт в целях безопасности]',
    maskedActivationLink: '[Одноразовая ссылка активации скрыта и отправлена сотруднику]',
    previewActivationLink: '[Одноразовая ссылка активации (действует 24 часа) будет создана при отправке]',
    unchangedPassword: 'Ваш текущий пароль не изменён',
    activeAccountNotice: 'Ваша учётная запись уже активирована. Используйте свой пароль для входа или при необходимости воспользуйтесь восстановлением пароля.',
    accessPasswordLabel: '🔑 Пароль (Password)',
    activationLinkLabel: '🔗 Ссылка активации',
    activationCtaLabel: 'Активировать аккаунт',
    activationSecurityNotice: 'В целях безопасности пароли не отправляются по электронной почте. Нажмите кнопку «Активировать аккаунт», чтобы задать свой личный пароль. Ссылка одноразовая и действительна 24 часа.',
  },
  en: {
    maskedPassword: '[Hidden for security reasons]',
    maskedActivationLink: '[Single-use activation link hidden; sent to recipient]',
    previewActivationLink: '[A single-use activation link (valid 24 hours) will be generated when sent]',
    unchangedPassword: 'Your current password remains unchanged',
    activeAccountNotice: 'Your account is already active. Sign in using your current password or use password recovery if needed.',
    accessPasswordLabel: '🔑 Password',
    activationLinkLabel: '🔗 Activation link',
    activationCtaLabel: 'Activate Account',
    activationSecurityNotice: 'For security reasons, passwords are never sent by email. Click Activate Account to create your personal password. This link is single-use and expires in 24 hours.',
  },
});

export function normalizeInviteStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'sent') return 'sent';
  if (s === 'failed') return 'failed';
  if (s === 'pending') return 'pending';
  return 'not_sent';
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

/**
 * Generates a high-entropy 14-character temporary password containing uppercase, lowercase,
 * numeric, and symbol characters compatible with strict password policy and email rendering.
 */
export function generateTemporaryPassword(length = 14) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%&*?+-';
  const all = upper + lower + digits + symbols;
  const pick = chars => chars[crypto.randomInt(chars.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < Math.max(12, length)) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

const TEMPLATES = Object.freeze({
  ru: {
    htmlLang: 'ru',
    subject: 'Smart Tech — Доступ к рабочей платформе BeBest.am',
    greeting: 'Уважаемый коллега!',
    introHtml: 'Представляем <strong>BeBest.am</strong> — внутреннюю рабочую платформу компании Smart Tech, предназначенную для эффективной организации рабочих процессов, получения задач, предоставления отчётов о выполненной работе и командного взаимодействия.',
    introText: 'Представляем BeBest.am — внутреннюю рабочую платформу компании Smart Tech, предназначенную для эффективной организации рабочих процессов, получения задач, предоставления отчётов о выполненной работе и командного взаимодействия.',
    credsHeading: 'Ваши индивидуальные данные для входа:',
    platformLabel: '🌐 Платформа',
    loginLabel: '👤 Логин (Login)',
    passwordLabel: '🔑 Временный пароль (Password)',
    ctaLabel: 'Войти в BeBest.am',
    securityNotice: 'Просим соблюдать конфиденциальность данных для входа и не передавать их третьим лицам. При первом входе необходимо изменить временный пароль.',
    closingWish: 'Желаем продуктивной и организованной работы!',
    signOffPrefix: 'С уважением,',
  },
  hy: {
    htmlLang: 'hy',
    subject: 'Smart Tech — Մուտք BeBest.am աշխատանքային հարթակ',
    greeting: 'Հարգելի՛ գործընկեր,',
    introHtml: 'Ներկայացնում ենք <strong>BeBest.am</strong>-ը՝ Smart Tech ընկերության ներքին աշխատանքային հարթակը, որը նախատեսված է աշխատանքային գործընթացների արդյունավետ կազմակերպման, առաջադրանքների ստացման, կատարված աշխատանքների հաշվետվությունների ներկայացման և թիմային համագործակցության համար։',
    introText: 'Ներկայացնում ենք BeBest.am-ը՝ Smart Tech ընկերության ներքին աշխատանքային հարթակը, որը նախատեսված է աշխատանքային գործընթացների արդյունավետ կազմակերպման, առաջադրանքների ստացման, կատարված աշխատանքների հաշվետվությունների ներկայացման և թիմային համագործակցության համար։',
    credsHeading: 'Ձեր անհատական մուտքի տվյալները՝',
    platformLabel: '🌐 Հարթակ',
    loginLabel: '👤 Մուտքանուն (Login)',
    passwordLabel: '🔑 Ժամանակավոր գաղտնաբառ (Password)',
    ctaLabel: 'Մուտք գործել BeBest.am',
    securityNotice: 'Խնդրում ենք պահպանել մուտքի տվյալների գաղտնիությունը և չփոխանցել դրանք երրորդ անձանց։ Առաջին մուտքի ժամանակ անհրաժեշտ է փոփոխել ժամանակավոր գաղտնաբառը։',
    closingWish: 'Մաղթում ենք արդյունավետ և կազմակերպված աշխատանք։',
    signOffPrefix: 'Հարգանքով՝',
  },
  en: {
    htmlLang: 'en',
    subject: 'Smart Tech — Access to the BeBest.am Workplace Platform',
    greeting: 'Dear Colleague,',
    introHtml: 'We are introducing <strong>BeBest.am</strong>, Smart Tech&#39;s internal workplace platform designed to streamline work processes, receive assignments, submit completed work reports, and support team collaboration.',
    introText: "We are introducing BeBest.am, Smart Tech's internal workplace platform designed to streamline work processes, receive assignments, submit completed work reports, and support team collaboration.",
    credsHeading: 'Your individual login credentials:',
    platformLabel: '🌐 Platform',
    loginLabel: '👤 Login',
    passwordLabel: '🔑 Temporary password',
    ctaLabel: 'Open BeBest.am',
    securityNotice: 'Please keep your login credentials confidential and do not share them with third parties. You must change your temporary password upon your first login.',
    closingWish: 'We wish you a productive and well-organized working experience.',
    signOffPrefix: 'Best regards,',
  },
});

function buildHtmlTemplate(tpl, {
  employeeEmail,
  credentialLabel = '',
  credentialDisplay = '',
  isLiteralCredential = false,
  isActivationEmail = false,
  ctaLabel,
  ctaUrl,
  showFallbackActivationUrl = false,
  activationUrlDisplay = '',
  securityNotice,
  platformUrl,
}) {
  const safeUrl = escapeHtml(platformUrl);
  const safeCtaUrl = escapeHtml(ctaUrl || platformUrl);
  const safeEmail = escapeHtml(employeeEmail);
  const safeCred = escapeHtml(credentialDisplay);
  const sep = tpl.htmlLang === 'hy' ? '՝' : ':';
  const credHtml = isLiteralCredential
    ? `<code style="display:inline-block;padding:4px 10px;background-color:#ffffff;border:1px solid #cbd5e1;border-radius:6px;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:14px;font-weight:700;color:#0f172a;letter-spacing:0.03em;">${safeCred}</code>`
    : `<span style="font-weight:600;color:#334155;">${safeCred}</span>`;
  return `<!DOCTYPE html>
<html lang="${tpl.htmlLang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${escapeHtml(tpl.subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f1f5f9;padding:28px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;width:100%;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;box-shadow:0 8px 24px rgba(15,23,42,0.06);">
          <tr>
            <td style="background:linear-gradient(135deg,#2563eb,#1e3a8a);padding:24px 28px;color:#ffffff;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td>
                    <div style="font-size:20px;font-weight:700;letter-spacing:-0.02em;line-height:1.25;">Smart Tech</div>
                    <div style="font-size:13px;color:#dbeafe;margin-top:4px;">BeBest.am · Workplace Platform</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;font-size:15px;line-height:1.62;color:#1e293b;">
              <p style="margin:0 0 16px;font-size:16px;font-weight:600;color:#0f172a;">${escapeHtml(tpl.greeting)}</p>
              <p style="margin:0 0 22px;">${tpl.introHtml}</p>
              <div style="background-color:#f8fafc;border:1px solid #dbeafe;border-radius:12px;padding:18px 20px;margin:0 0 22px;">
                <p style="margin:0 0 12px;font-size:14px;font-weight:700;color:#1e3a8a;">${escapeHtml(tpl.credsHeading)}</p>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="font-size:14px;">
                  <tr>
                    <td style="padding:6px 0;color:#475569;width:210px;vertical-align:top;">${escapeHtml(tpl.platformLabel)}${sep}</td>
                    <td style="padding:6px 0;font-weight:600;word-break:break-all;"><a href="${safeUrl}" style="color:#2563eb;text-decoration:none;">${safeUrl}</a></td>
                  </tr>
                  <tr>
                    <td style="padding:6px 0;color:#475569;vertical-align:top;">${escapeHtml(tpl.loginLabel)}${sep}</td>
                    <td style="padding:6px 0;font-weight:600;color:#0f172a;word-break:break-all;">${safeEmail}</td>
                  </tr>
                  ${!isActivationEmail && credentialLabel ? `<tr>
                    <td style="padding:6px 0;color:#475569;vertical-align:top;">${escapeHtml(credentialLabel)}${sep}</td>
                    <td style="padding:6px 0;">${credHtml}</td>
                  </tr>` : ''}
                  ${isActivationEmail && credentialLabel && !showFallbackActivationUrl ? `<tr>
                    <td style="padding:6px 0;color:#475569;vertical-align:top;">${escapeHtml(credentialLabel)}${sep}</td>
                    <td style="padding:6px 0;">${credHtml}</td>
                  </tr>` : ''}
                </table>
              </div>
              <p style="margin:0 0 20px;text-align:center;">
                <a href="${safeCtaUrl}" style="display:inline-block;padding:13px 28px;background-color:#2563eb;color:#ffffff;font-weight:600;font-size:14px;text-decoration:none;border-radius:10px;">${escapeHtml(ctaLabel)}</a>
              </p>
              ${showFallbackActivationUrl && activationUrlDisplay ? `<p style="margin:0 0 20px;font-size:12px;color:#475569;word-break:break-all;background:#f8fafc;padding:10px 12px;border-radius:8px;border:1px solid #e2e8f0;">${escapeHtml(credentialLabel)}${sep} <a href="${escapeHtml(activationUrlDisplay)}" style="color:#2563eb;">${escapeHtml(activationUrlDisplay)}</a></p>` : ''}
              <div style="background-color:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:12px 16px;margin:0 0 20px;font-size:13px;line-height:1.5;color:#92400e;">
                ${escapeHtml(securityNotice)}
              </div>
              <p style="margin:0 0 18px;">${escapeHtml(tpl.closingWish)}</p>
              <p style="margin:0;color:#334155;">${escapeHtml(tpl.signOffPrefix)}<br><strong>Smart Tech | Administration</strong></p>
            </td>
          </tr>
          <tr>
            <td style="padding:14px 28px;background-color:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;text-align:center;">
              Smart Tech | Administration · <a href="${safeUrl}" style="color:#64748b;text-decoration:none;">https://bebest.am</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function buildTextTemplate(tpl, { employeeEmail, credentialLabel, credentialDisplay, ctaLabel, ctaUrl, isActivationEmail, securityNotice, platformUrl }) {
  const sep = tpl.htmlLang === 'hy' ? '՝' : ':';
  return [
    tpl.greeting,
    '',
    tpl.introText,
    '',
    tpl.credsHeading,
    '',
    `${tpl.platformLabel}${sep} ${platformUrl}`,
    `${tpl.loginLabel}${sep} ${employeeEmail}`,
    ...(credentialLabel && credentialDisplay ? [`${credentialLabel}${sep} ${credentialDisplay}`] : []),
    ...(isActivationEmail && ctaUrl ? [`${ctaLabel}${sep} ${ctaUrl}`] : []),
    '',
    securityNotice,
    '',
    tpl.closingWish,
    '',
    tpl.signOffPrefix,
    'Smart Tech | Administration',
  ].join('\n');
}

/**
 * Renders one of the predefined HY / RU / EN welcome email templates without external translation APIs.
 * Activation-link emails never include passwords.
 */
export function renderWelcomeEmail({
  language = '',
  nationality = '',
  employeeEmail,
  temporaryPassword = '',
  activationUrl = '',
  mode = 'activation_link',
  hasActivePassword = false,
  platformUrl = PLATFORM_URL,
}) {
  const lang = resolveWelcomeLanguage({ preferredLanguage: language, nationality });
  const tpl = TEMPLATES[lang] || TEMPLATES.en;
  const notices = ACCESS_NOTICES[lang] || ACCESS_NOTICES.en;
  const cleanUrl = /^https?:\/\//i.test(String(platformUrl || '')) ? String(platformUrl).replace(/\/+$/, '') : PLATFORM_URL;
  const cleanActUrl = /^https?:\/\//i.test(String(activationUrl || '')) ? String(activationUrl).trim() : '';

  let isActivationEmail = false;
  let credentialLabel = tpl.passwordLabel;
  let credentialDisplay = temporaryPassword;
  let isLiteralCredential = Boolean(temporaryPassword);
  let securityNotice = tpl.securityNotice;
  let ctaLabel = tpl.ctaLabel;
  let ctaUrl = cleanUrl;
  let showFallbackActivationUrl = false;

  if (mode === 'activation_link') {
    isActivationEmail = true;
    credentialLabel = notices.activationLinkLabel;
    credentialDisplay = cleanActUrl || notices.maskedActivationLink;
    isLiteralCredential = false;
    ctaLabel = notices.activationCtaLabel;
    ctaUrl = cleanActUrl || cleanUrl;
    showFallbackActivationUrl = Boolean(cleanActUrl);
    securityNotice = notices.activationSecurityNotice;
  } else if (mode === 'activation_preview') {
    isActivationEmail = true;
    credentialLabel = notices.activationLinkLabel;
    credentialDisplay = notices.previewActivationLink;
    isLiteralCredential = false;
    ctaLabel = notices.activationCtaLabel;
    ctaUrl = cleanUrl;
    securityNotice = notices.activationSecurityNotice;
  } else if (mode === 'activation_sent') {
    isActivationEmail = true;
    credentialLabel = notices.activationLinkLabel;
    credentialDisplay = notices.maskedActivationLink;
    isLiteralCredential = false;
    ctaLabel = notices.activationCtaLabel;
    ctaUrl = cleanUrl;
    securityNotice = notices.activationSecurityNotice;
  } else if (mode === 'masked') {
    credentialDisplay = notices.maskedPassword;
    isLiteralCredential = false;
  } else if (mode === 'preview_new_password') {
    isActivationEmail = true;
    credentialLabel = notices.activationLinkLabel;
    credentialDisplay = notices.previewActivationLink;
    isLiteralCredential = false;
    ctaLabel = notices.activationCtaLabel;
    securityNotice = notices.activationSecurityNotice;
  } else if (mode === 'access_info') {
    credentialLabel = notices.accessPasswordLabel;
    credentialDisplay = notices.unchangedPassword;
    isLiteralCredential = false;
    if (hasActivePassword) securityNotice = notices.activeAccountNotice;
  }

  const fields = {
    employeeEmail: String(employeeEmail || ''),
    credentialLabel,
    credentialDisplay: String(credentialDisplay ?? ''),
    isLiteralCredential,
    isActivationEmail,
    ctaLabel,
    ctaUrl,
    showFallbackActivationUrl,
    activationUrlDisplay: cleanActUrl,
    securityNotice,
    platformUrl: cleanUrl,
  };
  return {
    language: lang,
    displayLanguage: toDisplayEmailLanguageCode(lang),
    subject: tpl.subject,
    text: buildTextTemplate(tpl, fields),
    html: buildHtmlTemplate(tpl, fields),
    preview: {
      subject: tpl.subject,
      language: lang,
      displayLanguage: toDisplayEmailLanguageCode(lang),
      greeting: tpl.greeting,
      introText: tpl.introText,
      credsHeading: tpl.credsHeading,
      platformLabel: tpl.platformLabel,
      platformUrl: cleanUrl,
      loginLabel: tpl.loginLabel,
      employeeEmail: fields.employeeEmail,
      passwordLabel: credentialLabel,
      passwordDisplay: fields.credentialDisplay,
      ctaLabel,
      isActivationEmail,
      securityNotice,
      closingWish: tpl.closingWish,
      signOffPrefix: tpl.signOffPrefix,
      signOffOrg: 'Smart Tech | Administration',
    },
  };
}

/**
 * Delivers an employee welcome or activation email and catches SMTP failures without exposing plaintext secrets or tokens.
 */
export async function sendWelcomeEmail(cfg, {
  to,
  temporaryPassword = '',
  activationUrl = '',
  language = '',
  nationality = '',
  mode = 'activation_link',
  hasActivePassword = false,
  platformUrl = '',
}) {
  const effectivePlatform = /^https?:\/\//i.test(String(platformUrl || cfg?.appOrigin || ''))
    ? String(platformUrl || cfg.appOrigin).replace(/\/+$/, '')
    : PLATFORM_URL;
  const lang = resolveWelcomeLanguage({ preferredLanguage: language, nationality });
  const msg = renderWelcomeEmail({
    language: lang,
    nationality,
    employeeEmail: to,
    temporaryPassword,
    activationUrl,
    mode,
    hasActivePassword,
    platformUrl: effectivePlatform,
  });
  if (!isMailConfigured(cfg)) {
    const effCfg = resolveLiveSmtpConfig(cfg);
    return {
      attempted: false,
      delivered: false,
      status: 'not_configured',
      canonicalStatus: 'not_sent',
      language: lang,
      displayLanguage: msg.displayLanguage,
      subject: msg.subject,
      sentAt: null,
      error: effCfg?.smtp?.error || 'SMTP_HOST not configured',
    };
  }
  try {
    await sendMail(cfg, { to, subject: msg.subject, text: msg.text, html: msg.html });
    return {
      attempted: true,
      delivered: true,
      status: 'sent',
      canonicalStatus: 'sent',
      language: msg.language,
      displayLanguage: msg.displayLanguage,
      subject: msg.subject,
      sentAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
      error: '',
    };
  } catch (err) {
    const rawMsg = String(err?.message || 'SMTP delivery failed').replace(/[\r\n]+/g, ' ');
    let safeError = temporaryPassword ? rawMsg.split(temporaryPassword).join('[REDACTED]') : rawMsg;
    if (activationUrl) safeError = safeError.split(activationUrl).join('[REDACTED]');
    safeError = safeError.slice(0, 240);
    return {
      attempted: true,
      delivered: false,
      status: 'failed',
      canonicalStatus: 'failed',
      language: msg.language,
      displayLanguage: msg.displayLanguage,
      subject: msg.subject,
      sentAt: null,
      error: safeError,
    };
  }
}

export function renderTestSmtpEmail({ platformUrl = PLATFORM_URL } = {}) {
  const cleanUrl = /^https?:\/\//i.test(String(platformUrl || '')) ? String(platformUrl).replace(/\/+$/, '') : PLATFORM_URL;
  return {
    subject: 'Smart Tech | Administration — SMTP Test',
    text: `SMTP test message from Smart Tech PM (${cleanUrl}). Connection and authentication succeeded.`,
    html: `<div style="font-family:-apple-system,Segoe UI,sans-serif;padding:20px;color:#0f172a;">
      <h2 style="margin:0 0 8px;color:#1e3a8a;">Smart Tech | Administration</h2>
      <p style="margin:0 0 12px;">SMTP connection verification succeeded for <strong><a href="${escapeHtml(cleanUrl)}" style="color:#2563eb;">${escapeHtml(cleanUrl)}</a></strong>.</p>
    </div>`,
  };
}
