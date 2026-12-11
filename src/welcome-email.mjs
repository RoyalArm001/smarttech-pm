import crypto from 'node:crypto';
import { resolveWelcomeLanguage } from './countries.mjs';
import { isMailConfigured, sendMail } from './mail.mjs';

const PLATFORM_URL = 'https://bebest.am';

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

function buildHtmlTemplate(tpl, { employeeEmail, temporaryPassword, platformUrl }) {
  const safeUrl = escapeHtml(platformUrl);
  const safeEmail = escapeHtml(employeeEmail);
  const safePass = escapeHtml(temporaryPassword);
  const sep = tpl.htmlLang === 'hy' ? '՝' : ':';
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
                  <tr>
                    <td style="padding:6px 0;color:#475569;vertical-align:top;">${escapeHtml(tpl.passwordLabel)}${sep}</td>
                    <td style="padding:6px 0;"><code style="display:inline-block;padding:4px 10px;background-color:#ffffff;border:1px solid #cbd5e1;border-radius:6px;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:14px;font-weight:700;color:#0f172a;letter-spacing:0.03em;">${safePass}</code></td>
                  </tr>
                </table>
              </div>
              <p style="margin:0 0 22px;text-align:center;">
                <a href="${safeUrl}" style="display:inline-block;padding:12px 26px;background-color:#2563eb;color:#ffffff;font-weight:600;font-size:14px;text-decoration:none;border-radius:10px;">${escapeHtml(tpl.ctaLabel)}</a>
              </p>
              <div style="background-color:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:12px 16px;margin:0 0 20px;font-size:13px;line-height:1.5;color:#92400e;">
                ${escapeHtml(tpl.securityNotice)}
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

function buildTextTemplate(tpl, { employeeEmail, temporaryPassword, platformUrl }) {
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
    `${tpl.passwordLabel}${sep} ${temporaryPassword}`,
    '',
    tpl.securityNotice,
    '',
    tpl.closingWish,
    '',
    tpl.signOffPrefix,
    'Smart Tech | Administration',
  ].join('\n');
}

/**
 * Renders one of the predefined HY / RU / EN welcome email templates without external translation APIs.
 */
export function renderWelcomeEmail({ language = '', nationality = '', employeeEmail, temporaryPassword, platformUrl = PLATFORM_URL }) {
  const lang = resolveWelcomeLanguage({ preferredLanguage: language, nationality });
  const tpl = TEMPLATES[lang] || TEMPLATES.en;
  const cleanUrl = /^https?:\/\//i.test(String(platformUrl || '')) ? String(platformUrl).replace(/\/+$/, '') : PLATFORM_URL;
  return {
    language: lang,
    subject: tpl.subject,
    text: buildTextTemplate(tpl, { employeeEmail, temporaryPassword, platformUrl: cleanUrl }),
    html: buildHtmlTemplate(tpl, { employeeEmail, temporaryPassword, platformUrl: cleanUrl }),
  };
}

/**
 * Delivers an employee welcome email and catches SMTP failures without exposing plaintext secrets.
 */
export async function sendWelcomeEmail(cfg, { to, temporaryPassword, language = '', nationality = '' }) {
  const lang = resolveWelcomeLanguage({ preferredLanguage: language, nationality });
  if (!isMailConfigured(cfg)) {
    return {
      attempted: false,
      delivered: false,
      status: 'not_configured',
      language: lang,
      error: cfg?.smtp?.error || 'SMTP_HOST not configured',
    };
  }
  const msg = renderWelcomeEmail({
    language: lang,
    nationality,
    employeeEmail: to,
    temporaryPassword,
    platformUrl: PLATFORM_URL,
  });
  try {
    await sendMail(cfg, { to, subject: msg.subject, text: msg.text, html: msg.html });
    return {
      attempted: true,
      delivered: true,
      status: 'sent',
      language: msg.language,
      sentAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
      error: '',
    };
  } catch (err) {
    const rawMsg = String(err?.message || 'SMTP delivery failed').replace(/[\r\n]+/g, ' ');
    // Scrub any accidental password occurrence before persisting or returning error text
    const safeError = (temporaryPassword ? rawMsg.split(temporaryPassword).join('[REDACTED]') : rawMsg).slice(0, 240);
    return {
      attempted: true,
      delivered: false,
      status: 'failed',
      language: msg.language,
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
