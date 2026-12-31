import { resolveWelcomeLanguage } from './countries.mjs';

const DISCUSSION_STATUS_LABELS = Object.freeze({
  hy: {
    pending: 'Սպասման մեջ',
    under_review: 'Քննարկման մեջ',
    accepted: 'Ընդունված է',
    rejected: 'Մերժված է',
    implemented: 'Իրականացված է',
    open: 'Բաց',
    closed: 'Փակ',
  },
  ru: {
    pending: 'Ожидает',
    under_review: 'На рассмотрении',
    accepted: 'Принято',
    rejected: 'Отклонено',
    implemented: 'Реализовано',
    open: 'Открыто',
    closed: 'Закрыто',
  },
  en: {
    pending: 'Pending',
    under_review: 'Under review',
    accepted: 'Accepted',
    rejected: 'Rejected',
    implemented: 'Implemented',
    open: 'Open',
    closed: 'Closed',
  },
});

export function normalizeServerLang(rawLang, nationality = '') {
  const raw = String(rawLang || '').trim();
  const nat = String(nationality || '').trim();
  if (!raw && !nat) return 'ru';
  return resolveWelcomeLanguage({ preferredLanguage: raw, nationality: nat });
}

export function localizedDiscussionStatusLabel(status, lang = 'ru') {
  const l = normalizeServerLang(lang);
  return DISCUSSION_STATUS_LABELS[l]?.[status] || DISCUSSION_STATUS_LABELS.ru[status] || String(status || '');
}

export function formatAttachmentSuffixLocalized(lang = 'ru', names = [], total = names.length) {
  const n = Number(total || 0);
  if (!n) return '';
  const sample = names.filter(Boolean).slice(0, 3).map(s => String(s).slice(0, 48)).join(', ');
  const label = ({ hy: 'Ֆայլեր', en: 'Files', ru: 'Файлов' })[normalizeServerLang(lang)] || 'Файлов';
  return ` · 📎 ${label}: ${n}${sample ? ` (${sample}${n > 3 ? '…' : ''})` : ''}`;
}

export function renderPasswordResetEmail(lang = 'ru', user = {}, link = '') {
  const l = normalizeServerLang(lang);
  const name = user.name || '';
  if (l === 'hy') {
    return {
      subject: 'Smart Tech PM. գաղտնաբառի վերականգնում',
      text: [
        `Բարև Ձեզ, ${name}!`,
        '',
        'Ձեր Smart Tech PM հաշվի համար հարցվել է գաղտնաբառի վերականգնում։',
        'Նոր գաղտնաբառ սահմանելու համար բացեք հղումը (գործում է 30 րոպե, մեկ անգամ).',
        link,
        '',
        'Գաղտնաբառը փոխելուց հետո երկփուլ նույնականացումը (2FA) կմնա միացված։',
        'Եթե Դուք չեք հարցրել վերականգնում, պարզապես անտեսեք այս նամակը. գաղտնաբառը չի փոխվի։',
      ].join('\n'),
    };
  }
  if (l === 'en') {
    return {
      subject: 'Smart Tech PM: password reset',
      text: [
        `Hello, ${name}!`,
        '',
        'A password reset was requested for your Smart Tech PM account.',
        'Open the single-use link below to set a new password (valid for 30 minutes):',
        link,
        '',
        'Two-factor authentication (2FA) will remain enabled after your password is changed.',
        'If you did not request this reset, simply ignore this email and your password will remain unchanged.',
      ].join('\n'),
    };
  }
  return {
    subject: 'Smart Tech PM: восстановление пароля',
    text: [
      `Здравствуйте, ${name}!`,
      '',
      'Для вашей учётной записи Smart Tech PM запрошено восстановление пароля.',
      'Чтобы задать новый пароль, откройте ссылку (действует 30 минут, один раз):',
      link,
      '',
      'Двухфакторная аутентификация после смены пароля останется включённой.',
      'Если вы не запрашивали восстановление, просто проигнорируйте это письмо: пароль не изменится.',
    ].join('\n'),
  };
}

export function renderServerNotification(lang = 'ru', key, p = {}) {
  const l = normalizeServerLang(lang);
  const att = p.attCount ? formatAttachmentSuffixLocalized(l, p.attNames || [], p.attCount) : '';
  const projActor = [p.projectName || '', p.actorName || ''].filter(Boolean).join(' · ');

  switch (key) {
    case 'task_assigned': {
      const titles = {
        hy: `Նշանակված է առաջադրանք՝ ${p.title || ''}`,
        en: `Task assigned: ${p.title || ''}`,
        ru: `Назначена задача: ${p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: `${projActor}${att}`.trim() };
    }
    case 'task_submitted_manager': {
      const titles = {
        hy: `Հայտ մենեջերին՝ ${p.title || ''}`,
        en: `Submitted to manager: ${p.title || ''}`,
        ru: `Заявка менеджеру: ${p.title || ''}`,
      };
      const senderLabel = ({ hy: 'Ուղարկեց', en: 'Submitted by', ru: 'Отправил(а)' })[l];
      const base = [p.projectName || '', p.actorName ? `${senderLabel}: ${p.actorName}` : ''].filter(Boolean).join(' · ');
      return { title: titles[l] || titles.ru, body: `${base}${att}`.trim() };
    }
    case 'task_director_review': {
      const titles = {
        hy: `Տնօրենի հաստատմանը՝ ${p.title || ''}`,
        en: `For director approval: ${p.title || ''}`,
        ru: `На утверждение директору: ${p.title || ''}`,
      };
      const mgrLabel = ({ hy: 'Ստուգեց մենեջերը', en: 'Reviewed by manager', ru: 'Проверил(а) менеджер' })[l];
      return {
        title: titles[l] || titles.ru,
        body: [p.projectName || '', p.actorName ? `${mgrLabel}: ${p.actorName}` : ''].filter(Boolean).join(' · '),
      };
    }
    case 'task_approved_director': {
      const titles = {
        hy: `Հաստատված է տնօրենի կողմից՝ ${p.title || ''}`,
        en: `Approved by director: ${p.title || ''}`,
        ru: `Утверждено директором: ${p.title || ''}`,
      };
      const dirLabel = ({ hy: 'Հաստատեց', en: 'Approved by', ru: 'Утвердил(а)' })[l];
      return {
        title: titles[l] || titles.ru,
        body: [p.projectName || '', p.actorName ? `${dirLabel}: ${p.actorName}` : ''].filter(Boolean).join(' · '),
      };
    }
    case 'task_rejected': {
      const titles = {
        hy: `Վերադարձված է լրամշակման՝ ${p.title || ''}`,
        en: `Returned for revision: ${p.title || ''}`,
        ru: `Возвращено на доработку: ${p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: `${p.actorName || ''}: ${p.note || ''}`.slice(0, 240) };
    }
    case 'task_completed': {
      const titles = {
        hy: `Առաջադրանքն ավարտված է՝ ${p.title || ''}`,
        en: `Task completed: ${p.title || ''}`,
        ru: `Задача завершена: ${p.title || ''}`,
      };
      const parts = [p.projectName || '', p.actorName || '', p.note || ''].filter(Boolean);
      return { title: titles[l] || titles.ru, body: parts.join(' · ') };
    }
    case 'task_submitted': {
      const titles = {
        hy: `Աշխատանքն ուղարկվել է ստուգման՝ ${p.title || ''}`,
        en: `Work submitted for review: ${p.title || ''}`,
        ru: `Работа отправлена на проверку: ${p.title || ''}`,
      };
      const parts = [p.projectName || '', p.actorName || '', p.note ? String(p.note).slice(0, 140) : ''].filter(Boolean);
      return { title: titles[l] || titles.ru, body: `${parts.join(' · ')}${att}`.trim() };
    }
    case 'task_resubmitted': {
      const titles = {
        hy: `Ուղղված աշխատանքն ուղարկվել է ստուգման՝ ${p.title || ''}`,
        en: `Revised work submitted: ${p.title || ''}`,
        ru: `Исправленная работа отправлена на проверку: ${p.title || ''}`,
      };
      const parts = [p.projectName || '', p.actorName || '', p.note ? String(p.note).slice(0, 140) : ''].filter(Boolean);
      return { title: titles[l] || titles.ru, body: `${parts.join(' · ')}${att}`.trim() };
    }
    case 'task_work_accepted': {
      const titles = {
        hy: `Ձեր աշխատանքն ընդունվել է՝ ${p.title || ''}`,
        en: `Your work was accepted: ${p.title || ''}`,
        ru: `Ваша работа принята: ${p.title || ''}`,
      };
      const parts = [p.projectName || '', p.actorName || '', p.note ? String(p.note).slice(0, 140) : ''].filter(Boolean);
      return { title: titles[l] || titles.ru, body: parts.join(' · ') };
    }
    case 'task_revision_requested': {
      const titles = {
        hy: `Պահանջվում է լրամշակում՝ ${p.title || ''}`,
        en: `Revision requested: ${p.title || ''}`,
        ru: `Запрошена доработка: ${p.title || ''}`,
      };
      const parts = [p.actorName || '', p.note ? String(p.note).slice(0, 180) : ''].filter(Boolean);
      return { title: titles[l] || titles.ru, body: parts.join(': ') };
    }
    case 'task_review_comment': {
      const titles = {
        hy: `Ստուգողի մեկնաբանություն՝ ${p.title || ''}`,
        en: `Review comment: ${p.title || ''}`,
        ru: `Комментарий проверяющего: ${p.title || ''}`,
      };
      const parts = [p.actorName || '', p.note ? String(p.note).slice(0, 180) : ''].filter(Boolean);
      return { title: titles[l] || titles.ru, body: parts.join(': ') };
    }
    case 'task_archived': {
      const titles = {
        hy: `Առաջադրանքն արխիվացվել է՝ ${p.title || ''}`,
        en: `Task archived: ${p.title || ''}`,
        ru: `Задача архивирована: ${p.title || ''}`,
      };
      const parts = [p.projectName || '', p.actorName || ''].filter(Boolean);
      return { title: titles[l] || titles.ru, body: parts.join(' · ') };
    }
    case 'task_reopened': {
      const titles = {
        hy: `Առաջադրանքը վերաբացվել է՝ ${p.title || ''}`,
        en: `Task reopened: ${p.title || ''}`,
        ru: `Задача переоткрыта: ${p.title || ''}`,
      };
      return {
        title: titles[l] || titles.ru,
        body: [projActor, p.note || ''].filter(Boolean).join(' · ').slice(0, 240),
      };
    }
    case 'task_updated': {
      const titles = {
        hy: `Առաջադրանքը թարմացվել է՝ ${p.title || ''}`,
        en: `Task updated: ${p.title || ''}`,
        ru: `Обновлена задача: ${p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: [p.projectName || '', p.status || '', p.actorName || ''].filter(Boolean).join(' · ') };
    }
    case 'task_attachments_added': {
      const titles = {
        hy: `Առաջադրանքին կցվել են ֆայլեր՝ ${p.title || ''}`,
        en: `Files attached to task: ${p.title || ''}`,
        ru: `К задаче прикреплены файлы: ${p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: `${projActor}${att}`.trim() };
    }
    case 'task_mention': {
      const titles = {
        hy: `Ձեզ նշել են առաջադրանքում՝ ${p.title || ''}`,
        en: `You were mentioned in task: ${p.title || ''}`,
        ru: `Вас упомянули в задаче: ${p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: `${p.actorName || ''}: ${String(p.snippet || '').slice(0, 140)}` };
    }
    case 'task_comment': {
      const titles = {
        hy: `Նոր մեկնաբանություն՝ ${p.title || ''}`,
        en: `New comment: ${p.title || ''}`,
        ru: `Новый комментарий: ${p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: `${p.actorName || ''}: ${String(p.snippet || '').slice(0, 140)}` };
    }
    case 'user_handoff': {
      const hasT = Number(p.transferredTasks || 0) > 0;
      const hasP = Number(p.transferredProjects || 0) > 0;
      const titles = {
        hy: hasT && hasP ? 'Ձեզ փոխանցվել են առաջադրանքներ և նախագծեր' : (hasT ? 'Ձեզ փոխանցվել են ակտիվ առաջադրանքներ' : 'Ձեզ փոխանցվել է նախագծերի ղեկավարումը'),
        en: hasT && hasP ? 'Tasks and projects reassigned to you' : (hasT ? 'Active tasks reassigned to you' : 'Project ownership reassigned to you'),
        ru: hasT && hasP ? 'Вам переданы задачи и проекты' : (hasT ? 'Вам переданы активные задачи' : 'Вам передано руководство проектами'),
      };
      const tLbl = ({ hy: 'առաջադրանքներ', en: 'tasks', ru: 'задач' })[l];
      const pLbl = ({ hy: 'նախագծեր', en: 'projects', ru: 'проектов' })[l];
      const parts = [];
      if (hasT) parts.push(`${tLbl}: ${p.transferredTasks}`);
      if (hasP) parts.push(`${pLbl}: ${p.transferredProjects}`);
      const bodies = {
        hy: `Աշխատակից ${p.deletedUserName || ''} հեռացվելուց հետո Ձեզ փոխանցվել են ակտիվ նշանակումներ (${parts.join(', ')})։`,
        en: `Following removal of ${p.deletedUserName || ''}, active assignments have been transferred to you (${parts.join(', ')}).`,
        ru: `После удаления сотрудника ${p.deletedUserName || ''} вам переданы активные назначения (${parts.join(', ')}).`,
      };
      return { title: titles[l] || titles.ru, body: bodies[l] || bodies.ru };
    }
    case 'discussion_mention': {
      const titles = {
        hy: `Ձեզ նշել են՝ ${p.title || ''}`,
        en: `You were mentioned: ${p.title || ''}`,
        ru: `Вас упомянули: ${p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: `${p.actorName || ''}: ${String(p.snippet || '').slice(0, 140)}` };
    }
    case 'discussion_created': {
      const isSug = p.kind === 'suggestion';
      const titles = {
        hy: `${isSug ? 'Նոր առաջարկ' : 'Նոր քննարկում'}՝ ${p.title || ''}`,
        en: `${isSug ? 'New suggestion' : 'New discussion'}: ${p.title || ''}`,
        ru: `${isSug ? 'Новое предложение' : 'Новое обсуждение'}: ${p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: projActor };
    }
    case 'discussion_reply': {
      const titles = {
        hy: `Նոր պատասխան՝ ${p.title || ''}`,
        en: `New reply: ${p.title || ''}`,
        ru: `Новый ответ: ${p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: `${p.actorName || ''}: ${String(p.snippet || '').slice(0, 140)}` };
    }
    case 'discussion_status': {
      const st = localizedDiscussionStatusLabel(p.status, l);
      return {
        title: `${p.title || ''}: ${st}`,
        body: p.note ? `${p.actorName || ''}: ${String(p.note).slice(0, 140)}` : (p.actorName || ''),
      };
    }
    case 'suggestion_new_task': {
      const titles = {
        hy: `Նոր առաջադրանք՝ ${p.title || ''}`,
        en: `New task: ${p.title || ''}`,
        ru: `Новая задача: ${p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: projActor };
    }
    case 'suggestion_converted': {
      const labels = {
        hy: 'վերածվել է առաջադրանքի',
        en: 'converted to task',
        ru: 'преобразовано в задачу',
      };
      return { title: `${p.title || ''}: ${labels[l] || labels.ru}`, body: p.actorName || '' };
    }
    case 'push_test': {
      const bodies = {
        hy: 'Սարքի push-ծանուցումները ճիշտ են աշխատում։',
        en: 'Push notifications on this device are working properly.',
        ru: 'Push-уведомления на этом устройстве работают корректно.',
      };
      return { title: 'Smart Tech PM', body: bodies[l] || bodies.ru };
    }
    case 'task_reminder_before': {
      const hrs = Number(p.hoursBefore || p.hoursLeft || 24);
      const titles = {
        hy: `Հիշեցում (${hrs} ժամ)՝ ${p.title || ''}`,
        en: `Reminder (${hrs}h left): ${p.title || ''}`,
        ru: `Напоминание (до срока ${hrs} ч): ${p.title || ''}`,
      };
      const dueLbl = ({ hy: 'Վերջնաժամկետ', en: 'Deadline', ru: 'Срок' })[l];
      const respLbl = ({ hy: 'Պատասխանատու', en: 'Assignee', ru: 'Ответственный' })[l];
      const parts = [p.projectName || '', p.responsibleNames ? `${respLbl}: ${p.responsibleNames}` : '', p.dueDate ? `${dueLbl}: ${p.dueDate}` : ''].filter(Boolean);
      return { title: titles[l] || titles.ru, body: parts.join(' · ') };
    }
    case 'task_reminder_due_today': {
      const titles = {
        hy: `Վերջնաժամկետն այսօր է՝ ${p.title || ''}`,
        en: `Due today: ${p.title || ''}`,
        ru: `Срок сегодня: ${p.title || ''}`,
      };
      const dueLbl = ({ hy: 'Վերջնաժամկետ', en: 'Deadline', ru: 'Срок' })[l];
      const respLbl = ({ hy: 'Պատասխանատու', en: 'Assignee', ru: 'Ответственный' })[l];
      const parts = [p.projectName || '', p.responsibleNames ? `${respLbl}: ${p.responsibleNames}` : '', p.dueDate ? `${dueLbl}: ${p.dueDate}` : ''].filter(Boolean);
      return { title: titles[l] || titles.ru, body: parts.join(' · ') };
    }
    case 'task_reminder_manager_due': {
      const titles = {
        hy: `Առաջադրանքի ժամկետն այսօր է (ղեկավար)՝ ${p.title || ''}`,
        en: `Team task due today: ${p.title || ''}`,
        ru: `Срок задачи сотрудника сегодня: ${p.title || ''}`,
      };
      const dueLbl = ({ hy: 'Վերջնաժամկետ', en: 'Deadline', ru: 'Срок' })[l];
      const respLbl = ({ hy: 'Պատասխանատու', en: 'Assignee', ru: 'Ответственный' })[l];
      const parts = [p.projectName || '', p.responsibleNames ? `${respLbl}: ${p.responsibleNames}` : '', p.dueDate ? `${dueLbl}: ${p.dueDate}` : ''].filter(Boolean);
      return { title: titles[l] || titles.ru, body: parts.join(' · ') };
    }
    case 'task_reminder_overdue_employee': {
      const ovMin = Number(p.overdueMinutes || 0);
      const days = Math.floor(Number(p.overdueDays || 0));
      const ovDur = days >= 1
        ? ({ hy: `${days} օր`, en: `${days}d`, ru: `${days} дн.` })[l]
        : (ovMin > 0
          ? (() => {
              const h = Math.floor(ovMin / 60);
              const m = ovMin % 60;
              if (h > 0 && m > 0) return ({ hy: `${h} ժ ${m} ր`, en: `${h}h ${m}m`, ru: `${h} ч ${m} мин` })[l];
              if (h > 0) return ({ hy: `${h} ժ`, en: `${h}h`, ru: `${h} ч` })[l];
              return ({ hy: `${m} ր`, en: `${m}m`, ru: `${m} мин` })[l];
            })()
          : ({ hy: '1 օր', en: '1d', ru: '1 дн.' })[l]);
      const ovText = ({ hy: `Ուշացում՝ ${ovDur}`, en: `Overdue: ${ovDur}`, ru: `Просрочено: ${ovDur}` })[l];
      const titles = {
        hy: `Ժամկետանց առաջադրանք (${ovDur})՝ ${p.title || ''}`,
        en: `Overdue task (${ovDur}): ${p.title || ''}`,
        ru: `Просроченная задача (${ovDur}): ${p.title || ''}`,
      };
      const dueLbl = ({ hy: 'Վերջնաժամկետ', en: 'Deadline', ru: 'Срок' })[l];
      const respLbl = ({ hy: 'Պատասխանատու', en: 'Assignee', ru: 'Ответственный' })[l];
      const parts = [p.projectName || '', p.responsibleNames ? `${respLbl}: ${p.responsibleNames}` : '', p.dueDate ? `${dueLbl}: ${p.dueDate}` : '', ovText].filter(Boolean);
      return { title: titles[l] || titles.ru, body: parts.join(' · ') };
    }
    case 'task_reminder_overdue_director':
    case 'task_reminder_overdue_creator': {
      const days = Math.max(1, Number(p.overdueDays || 1));
      const ovText = ({ hy: `Ուշացում՝ ${days} օր`, en: `Overdue: ${days}d`, ru: `Просрочено: ${days} дн.` })[l];
      const titles = {
        hy: `Էսկալացիա՝ ժամկետանց առաջադրանք (${days} օր)՝ ${p.title || ''}`,
        en: `Escalation — Overdue task (${days}d): ${p.title || ''}`,
        ru: `Эскалация: просрочена задача (${days} дн.) — ${p.title || ''}`,
      };
      const dueLbl = ({ hy: 'Վերջնաժամկետ', en: 'Deadline', ru: 'Срок' })[l];
      const respLbl = ({ hy: 'Պատասխանատու', en: 'Assignee', ru: 'Ответственный' })[l];
      const parts = [p.projectName || '', p.responsibleNames ? `${respLbl}: ${p.responsibleNames}` : '', p.dueDate ? `${dueLbl}: ${p.dueDate}` : '', ovText].filter(Boolean);
      return { title: titles[l] || titles.ru, body: parts.join(' · ') };
    }
    case 'support_new_request': {
      const titles = {
        hy: `Նոր դիմում աջակցման (${p.requestCode || ''})՝ ${p.subject || p.title || ''}`,
        en: `New support request (${p.requestCode || ''}): ${p.subject || p.title || ''}`,
        ru: `Новое обращение в поддержку (${p.requestCode || ''}): ${p.subject || p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: [p.employeeName || p.actorName || '', p.categoryLabel || p.category || '', p.priorityLabel || p.priority || ''].filter(Boolean).join(' · ') };
    }
    case 'support_reply': {
      const titles = {
        hy: `Պատասխան դիմումի վերաբերյալ (${p.requestCode || ''})՝ ${p.subject || p.title || ''}`,
        en: `Reply on support request (${p.requestCode || ''}): ${p.subject || p.title || ''}`,
        ru: `Ответ по обращению (${p.requestCode || ''}): ${p.subject || p.title || ''}`,
      };
      return { title: titles[l] || titles.ru, body: [p.actorName || '', p.snippet || p.body || ''].filter(Boolean).join(': ') };
    }
    case 'support_resolved': {
      const titles = {
        hy: `Դիմումը լուծված է 100% (${p.requestCode || ''})՝ ${p.subject || p.title || ''}`,
        en: `Support request resolved 100% (${p.requestCode || ''}): ${p.subject || p.title || ''}`,
        ru: `Обращение решено на 100% (${p.requestCode || ''}): ${p.subject || p.title || ''}`,
      };
      const byLbl = ({ hy: 'Կատարող', en: 'Resolved by', ru: 'Решил(а)' })[l];
      return { title: titles[l] || titles.ru, body: [p.actorName ? `${byLbl}: ${p.actorName}` : '', p.resolutionDescription || p.body || ''].filter(Boolean).join(' · ') };
    }
    case 'integration_failure': {
      const titles = {
        hy: `Ինտեգրացիայի խնդիր (${p.providerLabel || p.provider || ''})՝ ${p.employeeName || ''}`,
        en: `Integration error (${p.providerLabel || p.provider || ''}): ${p.employeeName || ''}`,
        ru: `Ошибка интеграции (${p.providerLabel || p.provider || ''}): ${p.employeeName || ''}`,
      };
      return { title: titles[l] || titles.ru, body: String(p.error || p.body || '') };
    }
    case 'integration_recovered': {
      const titles = {
        hy: `Ինտեգրացիան վերականգնված է՝ ${p.providerLabel || p.provider || ''}`,
        en: `Integration connection restored: ${p.providerLabel || p.provider || ''}`,
        ru: `Подключение интеграции восстановлено: ${p.providerLabel || p.provider || ''}`,
      };
      return { title: titles[l] || titles.ru, body: String(p.employeeName || p.body || '') };
    }
    case 'mail_received': {
      const fromLabel = p.senderName || p.senderEmail || p.accountEmail || '';
      const subj = p.subject || ({ hy: '(առանց թեմայի)', en: '(no subject)', ru: '(без темы)' })[l];
      const titles = {
        hy: `Նոր նամակ՝ ${fromLabel}`,
        en: `New email: ${fromLabel}`,
        ru: `Новое письмо: ${fromLabel}`,
      };
      return {
        title: (titles[l] || titles.ru).slice(0, 190),
        body: [subj, p.accountEmail || ''].filter(Boolean).join(' · ').slice(0, 240),
      };
    }
    case 'mail_received_batch': {
      const n = Math.max(2, Number(p.count || 2));
      const fromLabel = p.senderName || p.senderEmail || p.accountEmail || '';
      const titles = {
        hy: `Նոր նամակներ (${n})՝ ${fromLabel}`,
        en: `New emails (${n}): ${fromLabel}`,
        ru: `Новые письма (${n}): ${fromLabel}`,
      };
      const subj = p.subject || '';
      return {
        title: (titles[l] || titles.ru).slice(0, 190),
        body: [subj, p.accountEmail || ''].filter(Boolean).join(' · ').slice(0, 240),
      };
    }
    default:
      return { title: String(p.title || ''), body: String(p.body || '') };
  }
}

export function renderTaskReminderEmail(lang = 'ru', {
  notificationKey = 'task_reminder_before',
  title = '',
  projectName = '',
  responsibleNames = '',
  dueDate = '',
  overdueDays = 0,
  hoursBefore = 0,
  taskUrl = '',
} = {}) {
  const l = normalizeServerLang(lang);
  const rendered = renderServerNotification(l, notificationKey, {
    title,
    projectName,
    responsibleNames,
    dueDate,
    overdueDays,
    hoursBefore,
  });
  const labels = {
    hy: {
      task: 'Առաջադրանք',
      project: 'Նախագիծ',
      responsible: 'Պատասխանատու',
      due: 'Վերջնաժամկետ',
      overdue: 'Ուշացման տևողություն',
      days: 'օր',
      link: 'Բացել առաջադրանքը',
    },
    en: {
      task: 'Task',
      project: 'Project',
      responsible: 'Responsible employee',
      due: 'Deadline',
      overdue: 'Overdue duration',
      days: 'd',
      link: 'Open task',
    },
    ru: {
      task: 'Задача',
      project: 'Проект',
      responsible: 'Ответственный',
      due: 'Срок выполнения',
      overdue: 'Просрочка',
      days: 'дн.',
      link: 'Открыть задачу',
    },
  }[l];
  const lines = [
    rendered.title,
    '',
    `${labels.task}: ${title}`,
    projectName ? `${labels.project}: ${projectName}` : '',
    responsibleNames ? `${labels.responsible}: ${responsibleNames}` : '',
    dueDate ? `${labels.due}: ${dueDate}` : '',
    Number(overdueDays) > 0 ? `${labels.overdue}: ${Number(overdueDays)} ${labels.days}` : '',
    taskUrl ? `${labels.link}: ${taskUrl}` : '',
  ].filter(Boolean);
  return {
    subject: `Smart Tech PM — ${rendered.title}`,
    text: lines.join('\n'),
  };
}
