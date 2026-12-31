// Lightweight Corporate Webmail incoming email checker & notification dispatcher.
// Sends Mail -> In-App, Desktop OS/Web Push, and Mobile Expo notifications cleanly without flooding IMAP.
import { utcNowSql } from '../db/db.mjs';
import { isMissingSchemaError } from '../auth/rbac.mjs';
import { checkImapInboxNewMail } from './webmail-imap.mjs';
import {
  assertAllowedMailHost,
  getDecryptedMailCredentials,
  getMailSystemSettings,
} from './webmail-store.mjs';

let sweepInFlight = false;

function mailTableScope(accountId) {
  return accountId
    ? { table: 'user_mail_extras', where: 'user_id = ? AND account_id = ?', idArgs: uid => [uid, accountId] }
    : { table: 'user_mail_accounts', where: 'user_id = ?', idArgs: uid => [uid] };
}

function parseSqlUtcMs(raw) {
  if (!raw) return 0;
  const s = String(raw).trim();
  const iso = s.includes('T') ? s : `${s.replace(' ', 'T')}Z`;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/** Advances last_notified_uid silently when the employee actively views INBOX so loaded emails are never double-notified. */
export function recordInteractiveInboxBaseline(db, userId, accountId, messages = []) {
  if (!db || !userId || !Array.isArray(messages) || !messages.length) return;
  let maxUid = 0;
  for (const m of messages) {
    const uid = Math.trunc(Number(m?.uid || 0));
    if (uid > maxUid) maxUid = uid;
  }
  if (maxUid <= 0) return;
  const { table, where, idArgs } = mailTableScope(accountId);
  try {
    db.run(
      `UPDATE ${table}
       SET last_notified_uid = ?
       WHERE ${where} AND COALESCE(last_notified_uid, 0) < ?`,
      maxUid,
      ...idArgs(userId),
      maxUid
    );
  } catch (err) {
    if (!isMissingSchemaError(err)) { /* ignore non-critical telemetry update error */ }
  }
}

function listEligibleMailboxes(db, { userId = null, cutoffMs = 0 } = {}) {
  const args = [];
  let extraFilter = '';
  if (userId) {
    extraFilter = ' AND u.id = ?';
    args.push(Number(userId));
  }

  const baseSelect = `
    SELECT m.user_id AS userId, m.account_id AS accountId, m.email, m.display_name AS displayName,
           m.imap_host AS imapHost, m.status, m.last_notified_uid AS lastNotifiedUid,
           m.last_inbox_uidnext AS lastInboxUidNext, m.last_inbox_sync_at AS lastInboxSyncAt,
           u.name AS userName, u.access AS userAccess,
           COALESCE(np.enabled, 1) AS notifEnabled,
           COALESCE(np.notify_mail, 1) AS notifyMail,
           np.mobile_push_token AS mobilePushToken
    FROM (
      SELECT user_id, '' AS account_id, email, display_name, imap_host, status, password_enc,
             last_notified_uid, last_inbox_uidnext, last_inbox_sync_at
      FROM user_mail_accounts
      UNION ALL
      SELECT user_id, account_id, email, display_name, imap_host, status, password_enc,
             last_notified_uid, last_inbox_uidnext, last_inbox_sync_at
      FROM user_mail_extras
    ) m
    JOIN users u ON u.id = m.user_id
    LEFT JOIN notification_preferences np ON np.user_id = u.id
    WHERE u.active = 1
      AND u.deleted_at IS NULL
      AND COALESCE(u.account_status, 'active') = 'active'
      AND m.status IN ('connected', 'admin_preconfigured')
      AND m.password_enc IS NOT NULL
      AND m.password_enc <> ''
      AND COALESCE(np.enabled, 1) = 1
      AND COALESCE(np.notify_mail, 1) = 1
      ${extraFilter}
  `;

  if (userId) {
    return db.all(`${baseSelect} ORDER BY m.last_inbox_sync_at ASC`, ...args);
  }

  // Background sweep targets accounts whose owner is active on a computer tab OR has Web/Mobile push registered.
  try {
    return db.all(
      `SELECT base.* FROM (${baseSelect}) base
       LEFT JOIN employee_presence ep ON ep.user_id = base.userId
       WHERE (ep.user_id IS NOT NULL AND (ep.disconnected_at IS NULL OR ep.last_heartbeat_at >= ?))
          OR (base.mobilePushToken IS NOT NULL AND base.mobilePushToken <> '')
          OR EXISTS (SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = base.userId)
       ORDER BY base.lastInboxSyncAt ASC`,
      Number(cutoffMs || 0)
    );
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
    return db.all(`${baseSelect} ORDER BY m.last_inbox_sync_at ASC`, ...args);
  }
}

/**
 * Checks active employees' INBOXes cleanly and sends App + Desktop + Push notifications for newly received mail.
 * Skips uninitialized historical mail cleanly on first run by seeding last_notified_uid silently.
 */
export async function runWebmailInboxSyncSweep(db, cfg, {
  sendNotification,
  nowMs = Date.now(),
  force = false,
  userId = null,
  cooldownMs = 45_000,
  errorCooldownMs = 300_000,
  limitMailboxes = 20,
  concurrency = 3,
  inboxChecker = checkImapInboxNewMail,
} = {}) {
  if (!db || !cfg || typeof sendNotification !== 'function') {
    return { checked: 0, notified: 0, seeded: 0, skipped: 'unconfigured' };
  }
  const settings = getMailSystemSettings(db, cfg);
  if (!settings.enabled || !settings.mailNotifyEnabled) {
    return { checked: 0, notified: 0, seeded: 0, skipped: 'disabled' };
  }
  if (!userId && sweepInFlight) {
    return { checked: 0, notified: 0, seeded: 0, skipped: 'in_flight' };
  }

  if (!userId) sweepInFlight = true;
  const summary = { checked: 0, notified: 0, seeded: 0, errors: 0 };
  try {
    const cutoffMs = Math.max(0, Number(nowMs || Date.now()) - 15 * 60_000);
    let candidates;
    try {
      candidates = listEligibleMailboxes(db, { userId, cutoffMs });
    } catch (err) {
      if (isMissingSchemaError(err)) return { ...summary, skipped: 'schema_outdated' };
      throw err;
    }

    const due = [];
    for (const row of candidates) {
      if (!force) {
        const lastSyncMs = parseSqlUtcMs(row.lastInboxSyncAt);
        const minWait = ['connected', 'admin_preconfigured'].includes(row.status) ? cooldownMs : errorCooldownMs;
        if (lastSyncMs && (nowMs - lastSyncMs) < minWait) continue;
      }
      due.push(row);
      if (due.length >= limitMailboxes) break;
    }
    if (!due.length) return summary;

    let cursor = 0;
    const workerCount = Math.min(concurrency, due.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < due.length) {
        const item = due[cursor++];
        const { table, where, idArgs } = mailTableScope(item.accountId);
        const nowSql = utcNowSql();
        try {
          const userStub = { id: Number(item.userId), email: item.email, name: item.displayName || item.userName || '' };
          const creds = getDecryptedMailCredentials(db, cfg, userStub, settings, item.accountId);
          await assertAllowedMailHost(creds.imap.host, settings, cfg, { enforceAllowList: !settings.allowCustomHost });

          const prevUid = Math.max(0, Math.trunc(Number(item.lastNotifiedUid || 0)));
          const prevUidNext = Math.max(0, Math.trunc(Number(item.lastInboxUidNext || 0)));
          const res = await inboxChecker(creds.imap, {
            lastNotifiedUid: prevUid,
            lastUidNext: prevUidNext,
            maxItems: 3,
          });
          summary.checked++;

          if (res.seeded) {
            db.run(
              `UPDATE ${table}
               SET last_notified_uid = CASE WHEN COALESCE(last_notified_uid, 0) < ? THEN ? ELSE last_notified_uid END,
                   last_inbox_uidnext = ?,
                   last_inbox_sync_at = ?
               WHERE ${where}`,
              Number(res.highestUid || 0),
              Number(res.highestUid || 0),
              Number(res.uidNext || 0),
              nowSql,
              ...idArgs(item.userId)
            );
            summary.seeded++;
            continue;
          }

          if (res.hasNew && Number(res.highestUid || 0) > prevUid) {
            // Atomically claim UID advancement before sending so parallel Passenger workers never double-notify.
            const claim = db.run(
              `UPDATE ${table}
               SET last_notified_uid = ?,
                   last_inbox_uidnext = ?,
                   last_inbox_sync_at = ?
               WHERE ${where} AND COALESCE(last_notified_uid, 0) < ?`,
              Number(res.highestUid),
              Number(res.uidNext || 0),
              nowSql,
              ...idArgs(item.userId),
              Number(res.highestUid)
            );
            if (Number(claim?.changes || 0) > 0) {
              const latest = res.newMessages[0] || {};
              const count = Math.max(1, Number(res.totalNewCount || res.newMessages.length || 1));
              const key = count > 1 ? 'mail_received_batch' : 'mail_received';
              const targetUrl = item.accountId ? `/#mail/${encodeURIComponent(item.accountId)}` : '/#mail';
              const fromLbl = latest.senderName || latest.senderEmail || item.email;
              const dispatchRes = sendNotification({
                recipientIds: [Number(item.userId)],
                type: 'mail_received',
                i18n: {
                  key,
                  params: {
                    count,
                    senderName: latest.senderName || '',
                    senderEmail: latest.senderEmail || '',
                    subject: latest.subject || '',
                    accountEmail: item.email || '',
                  },
                },
                title: count > 1 ? `Новые письма (${count}): ${fromLbl}` : `Новое письмо: ${fromLbl}`,
                body: [latest.subject || '', item.email || ''].filter(Boolean).join(' · '),
                url: targetUrl,
                actorUserId: null,
                allowDuplicate: true,
                deliverInApp: true,
                deliverPush: true,
              });
              if (Number(dispatchRes?.inserted || 0) > 0 || Number(dispatchRes?.webPushQueued || 0) > 0) {
                summary.notified += count;
              }
            }
          } else {
            db.run(
              `UPDATE ${table}
               SET last_notified_uid = CASE WHEN COALESCE(last_notified_uid, 0) < ? THEN ? ELSE last_notified_uid END,
                   last_inbox_uidnext = ?,
                   last_inbox_sync_at = ?
               WHERE ${where}`,
              Number(res.highestUid || prevUid),
              Number(res.highestUid || prevUid),
              Number(res.uidNext || prevUidNext),
              nowSql,
              ...idArgs(item.userId)
            );
          }
        } catch {
          summary.errors++;
          try {
            db.run(`UPDATE ${table} SET last_inbox_sync_at = ? WHERE ${where}`, nowSql, ...idArgs(item.userId));
          } catch { /* non-fatal */ }
        }
      }
    });

    await Promise.all(workers);
    return summary;
  } finally {
    if (!userId) sweepInFlight = false;
  }
}
