import { Resolver } from 'node:dns/promises';
import { emailStr, HttpError } from '../core/validation.mjs';
import { assertAllowedMailHost } from './webmail-store.mjs';

const providerProfiles = new Map([
  ['gmail.com', ['imap.gmail.com', 'smtp.gmail.com', 465]],
  ['googlemail.com', ['imap.gmail.com', 'smtp.gmail.com', 465]],
  ['outlook.com', ['outlook.office365.com', 'smtp-mail.outlook.com', 587]],
  ['hotmail.com', ['outlook.office365.com', 'smtp-mail.outlook.com', 587]],
  ['live.com', ['outlook.office365.com', 'smtp-mail.outlook.com', 587]],
  ['msn.com', ['outlook.office365.com', 'smtp-mail.outlook.com', 587]],
  ['yahoo.com', ['imap.mail.yahoo.com', 'smtp.mail.yahoo.com', 465]],
  ['icloud.com', ['imap.mail.me.com', 'smtp.mail.me.com', 587]],
  ['yandex.ru', ['imap.yandex.ru', 'smtp.yandex.ru', 465]],
  ['yandex.com', ['imap.yandex.ru', 'smtp.yandex.ru', 465]],
  ['ya.ru', ['imap.yandex.ru', 'smtp.yandex.ru', 465]],
  ['mail.ru', ['imap.mail.ru', 'smtp.mail.ru', 465]],
  ['bk.ru', ['imap.mail.ru', 'smtp.mail.ru', 465]],
  ['list.ru', ['imap.mail.ru', 'smtp.mail.ru', 465]],
  ['inbox.ru', ['imap.mail.ru', 'smtp.mail.ru', 465]],
  ['zoho.com', ['imap.zoho.com', 'smtp.zoho.com', 465]],
  ['zohomail.com', ['imap.zoho.com', 'smtp.zoho.com', 465]],
]);

const mxProviderSuffixes = [
  ['.google.com', providerProfiles.get('gmail.com')],
  ['.googlemail.com', providerProfiles.get('gmail.com')],
  ['smtp.google.com', providerProfiles.get('gmail.com')],
  ['.mail.protection.outlook.com', providerProfiles.get('outlook.com')],
  ['mx.yandex.net', providerProfiles.get('yandex.ru')],
  ['.yandex.net', providerProfiles.get('yandex.ru')],
  ['emx.mail.ru', providerProfiles.get('mail.ru')],
  ['.zoho.com', providerProfiles.get('zoho.com')],
];

function matchMxProviderProfile(mxHosts) {
  for (const host of mxHosts) {
    for (const [suffix, prof] of mxProviderSuffixes) {
      if (host === suffix || (suffix.startsWith('.') && host.endsWith(suffix))) return prof;
    }
  }
  return null;
}

function endpoint(host, port, security = [143, 587].includes(port) ? 'starttls' : 'tls') {
  return { host, port, security };
}

// Discovery only looks up names. No connection or password is needed until the operator saves.
export async function discoverMailServers(address, settings, cfg, {
  resolver = new Resolver({ timeout: 2200, tries: 2 }),
  validate = assertAllowedMailHost,
  // Only the super-admin editor can preview hosts that still need approval.
  suggestApproval = false,
  savedProfile = null,
} = {}) {
  const domain = emailStr(address).split('@')[1];
  const allowed = new Set(settings.allowedHosts);
  const allowedName = host => settings.allowCustomHost || allowed.has(host);
  let profile = providerProfiles.get(domain);
  const companyHosts = [settings.imapHost, settings.smtpHost].filter(Boolean);
  const company = companyHosts.some(host => host === domain || host.endsWith('.' + domain));
  const checks = new Map();
  async function usable(host, preview = false) {
    if (!host || (!allowedName(host) && !preview)) return false;
    if (!checks.has(host)) {
      checks.set(host, validate(host, settings, cfg, { enforceAllowList: !preview }).then(() => true, () => false));
    }
    return checks.get(host);
  }

  // A verified profile for this exact organization domain can have unrelated hostnames
  // and custom ports. Never infer a password or carry credentials across mailboxes.
  if (savedProfile && !profile && !company &&
      ['tls', 'starttls'].includes(savedProfile.imapSecurity) &&
      ['tls', 'starttls'].includes(savedProfile.smtpSecurity) &&
      await usable(savedProfile.imapHost) && await usable(savedProfile.smtpHost)) {
    return savedProfile;
  }
  // MX records are for inbound delivery. Use them only to recognize an existing
  // company configuration or known cloud suite providers, never as arbitrary IMAP/SMTP endpoints.
  let companyAlias = false;
  let mxProviders = null;
  if (!company && !profile && resolver.resolveMx) {
    try {
      const answers = await resolver.resolveMx(domain);
      const mxHosts = answers.map(r => String(r.exchange || '').toLowerCase().replace(/\.$/, '')).filter(Boolean);
      companyAlias = mxHosts.some(host => companyHosts.includes(host));
      if (!companyAlias) mxProviders = matchMxProviderProfile(mxHosts);
    } catch { /* SRV and standard names may still be available. */ }
  }

  async function discoverProtocol(kind, services) {
    if (company || companyAlias) {
      const host = settings[kind + 'Host'];
      const security = settings[kind + 'Security'];
      if (security !== 'plain' && await usable(host)) return endpoint(host, settings[kind + 'Port'], security);
    }
    if (profile) {
      const host = profile[kind === 'imap' ? 0 : 1];
      return await usable(host, suggestApproval && !allowedName(host))
        ? endpoint(host, kind === 'imap' ? 993 : profile[2]) : null;
    }

    const records = await Promise.all(services.map(async ([service, port]) => {
      try {
        const answers = await resolver.resolveSrv(`_${service}._tcp.${domain}`);
        return answers.sort((a, b) => a.priority - b.priority).slice(0, 3)
          .filter(r => r.port === port)
          .map(r => endpoint(r.name.toLowerCase().replace(/\.$/, ''), port));
      } catch { return []; }
    }));
    // Ignore off-domain redirects unless the organization explicitly approved the target.
    const candidates = records.flat().filter(({ host }) =>
      host === domain || host.endsWith('.' + domain) || allowed.has(host));
    for (const host of [`mail.${domain}`, `${kind}.${domain}`]) {
      candidates.push(endpoint(host, services[0][1]));
    }
    for (const candidate of candidates) {
      if (await usable(candidate.host)) return candidate;
    }
    if (suggestApproval) {
      for (const candidate of candidates) {
        if (!allowedName(candidate.host) && await usable(candidate.host, true)) return candidate;
      }
    }
    if (mxProviders) {
      const host = mxProviders[kind === 'imap' ? 0 : 1];
      const port = kind === 'imap' ? 993 : mxProviders[2];
      if (await usable(host, suggestApproval && !allowedName(host))) return endpoint(host, port);
    }
    return null;
  }

  const [imap, smtp] = await Promise.all([
    discoverProtocol('imap', [['imaps', 993], ['imap', 143]]),
    discoverProtocol('smtp', [['submissions', 465], ['submission', 587]]),
  ]);
  if (!imap || !smtp) throw new HttpError(422, 'Не удалось определить серверы. Проверьте адрес или повторите поиск.', 'MAIL_DISCOVERY_FAILED');
  const needsApproval = [...new Set([imap.host, smtp.host].filter(host => !allowedName(host)))];
  return {
    ...(needsApproval.length ? { needsApproval } : {}),
    imapHost: imap.host, imapPort: imap.port, imapSecurity: imap.security,
    smtpHost: smtp.host, smtpPort: smtp.port, smtpSecurity: smtp.security,
  };
}
