import { Resolver } from 'node:dns/promises';
import { emailStr, HttpError } from '../core/validation.mjs';
import { assertAllowedMailHost } from './webmail-store.mjs';

const providerProfiles = new Map([
  ['gmail.com', ['imap.gmail.com', 'smtp.gmail.com', 465]],
  ['googlemail.com', ['imap.gmail.com', 'smtp.gmail.com', 465]],
  ['outlook.com', ['outlook.office365.com', 'smtp-mail.outlook.com', 587]],
  ['hotmail.com', ['outlook.office365.com', 'smtp-mail.outlook.com', 587]],
  ['yahoo.com', ['imap.mail.yahoo.com', 'smtp.mail.yahoo.com', 465]],
  ['icloud.com', ['imap.mail.me.com', 'smtp.mail.me.com', 587]],
]);

function endpoint(host, port, security = [143, 587].includes(port) ? 'starttls' : 'tls') {
  return { host, port, security };
}

// Discovery only looks up names. No connection or password is needed until the operator saves.
export async function discoverMailServers(address, settings, cfg, {
  resolver = new Resolver({ timeout: 1300, tries: 1 }),
  validate = assertAllowedMailHost,
} = {}) {
  const domain = emailStr(address).split('@')[1];
  const allowed = new Set(settings.allowedHosts);
  const allowedName = host => settings.allowCustomHost || allowed.has(host);
  const profile = providerProfiles.get(domain);
  const company = [settings.imapHost, settings.smtpHost].some(host => host === domain || host.endsWith('.' + domain));
  const checks = new Map();
  async function usable(host) {
    if (!host || !allowedName(host)) return false;
    if (!checks.has(host)) checks.set(host, validate(host, settings, cfg).then(() => true, () => false));
    return checks.get(host);
  }

  async function discoverProtocol(kind, services) {
    if (company) {
      const host = settings[kind + 'Host'];
      const security = settings[kind + 'Security'];
      if (security !== 'plain' && await usable(host)) return endpoint(host, settings[kind + 'Port'], security);
    }
    if (profile) {
      const host = profile[kind === 'imap' ? 0 : 1];
      return await usable(host) ? endpoint(host, kind === 'imap' ? 993 : profile[2]) : null;
    }

    const records = await Promise.all(services.map(async ([service, port]) => {
      try {
        const answers = await resolver.resolveSrv(`_${service}._tcp.${domain}`);
        return answers.sort((a, b) => a.priority - b.priority).slice(0, 3)
          .filter(r => r.port === port)
          .map(r => endpoint(r.name.toLowerCase().replace(/\.$/, ''), port));
      } catch { return []; }
    }));
    for (const candidate of records.flat()) {
      // A domain cannot redirect credentials to an unrelated, unapproved server.
      const h = candidate.host;
      if ((h === domain || h.endsWith('.' + domain) || allowed.has(h)) && await usable(h)) return candidate;
    }
    for (const host of [`mail.${domain}`, `${kind}.${domain}`]) {
      if (await usable(host)) return endpoint(host, services[0][1]);
    }
    return null;
  }

  const [imap, smtp] = await Promise.all([
    discoverProtocol('imap', [['imaps', 993], ['imap', 143]]),
    discoverProtocol('smtp', [['submissions', 465], ['submission', 587]]),
  ]);
  if (!imap || !smtp) throw new HttpError(422, 'Серверы не найдены или не разрешены. Укажите их вручную.', 'MAIL_DISCOVERY_FAILED');
  return {
    imapHost: imap.host, imapPort: imap.port, imapSecurity: imap.security,
    smtpHost: smtp.host, smtpPort: smtp.port, smtpSecurity: smtp.security,
  };
}
