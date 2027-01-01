'use strict';
/*
 * Smart Tech — Help Center, legal pages and security information (RU / EN / AM).
 * Every statement here describes behaviour that exists in this version of the application; nothing in this
 * file makes legal or compliance claims on behalf of the company. Content is authored per language and the
 * rendered blocks carry data-no-translate, so the automatic RU→EN/AM translator does not touch them.
 * Body markup: one string per block; "- " starts a list item, "## " a sub-heading, everything else a paragraph.
 */
(() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const lang = () => (window.AppI18n?.language === 'en' || window.AppI18n?.language === 'am' ? window.AppI18n.language : 'ru');
  const pick = obj => (obj && (obj[lang()] ?? obj.ru)) || '';

  const UI = {
    company: { ru: 'Smart Tech LLC', en: 'Smart Tech LLC', am: 'Smart Tech LLC' },
    rights: { ru: 'Все права защищены.', en: 'All rights reserved.', am: 'Բոլոր իրավունքները պաշտպանված են։' },
    version: { ru: 'Версия', en: 'Version', am: 'Տարբերակ' },
    help: { ru: 'Справочный центр', en: 'Help Center', am: 'Օգնության կենտրոն' },
    privacy: { ru: 'Политика конфиденциальности', en: 'Privacy Policy', am: 'Գաղտնիության քաղաքականություն' },
    terms: { ru: 'Условия использования', en: 'Terms of Use', am: 'Օգտագործման պայմաններ' },
    copyright: { ru: 'Авторские права', en: 'Copyright', am: 'Հեղինակային իրավունք' },
    security: { ru: 'Информация о безопасности', en: 'Security Information', am: 'Անվտանգության տեղեկատվություն' },
    search: { ru: 'Поиск по справке', en: 'Search help', am: 'Որոնում օգնության մեջ' },
    noResults: { ru: 'Ничего не найдено. Попробуйте другие слова.', en: 'Nothing found. Try other words.', am: 'Ոչինչ չի գտնվել։ Փորձեք այլ բառեր։' },
    all: { ru: 'Все разделы', en: 'All topics', am: 'Բոլոր բաժինները' },
    forAll: { ru: 'Для всех сотрудников', en: 'For all employees', am: 'Բոլոր աշխատակիցների համար' },
    forManagers: { ru: 'Для руководителей проектов', en: 'For project managers', am: 'Նախագծերի ղեկավարների համար' },
    forAdmins: { ru: 'Для администраторов', en: 'For administrators', am: 'Ադմինիստրատորների համար' },
    back: { ru: '← Все разделы справки', en: '← All help topics', am: '← Օգնության բոլոր բաժինները' },
    related: { ru: 'Связанные разделы', en: 'Related topics', am: 'Առնչվող բաժիններ' },
    close: { ru: 'Закрыть', en: 'Close', am: 'Փակել' },
    updated: { ru: 'Относится к установленной версии', en: 'Applies to the installed version', am: 'Վերաբերում է տեղադրված տարբերակին' },
    contextHelp: { ru: 'Справка по этому разделу', en: 'Help for this section', am: 'Օգնություն այս բաժնի համար' },
  };

  /* ---------------- Help Center ---------------- */
  // audience: 'all' | 'manager' (project owners/leads, projects_manage) | 'admin' (admin area)
  const HELP = [
    {
      id: 'start', audience: 'all', related: ['settings', 'notifications'],
      title: { ru: 'Начало работы', en: 'Getting started', am: 'Աշխատանքի սկիզբ' },
      body: {
        ru: [
          'Smart Tech — рабочее пространство компании для проектов, задач, учёта времени и файлов. Набор разделов в меню зависит от вашей роли и прав, которые назначает администратор.',
          '## Навигация',
          '- На компьютере разделы находятся в левом меню; его можно свернуть кнопкой со стрелкой.',
          '- На телефоне основные разделы — в нижней панели, остальные — в пункте «Меню».',
          '- Кнопка «?» в заголовке страницы открывает справку по текущему разделу.',
          '## Первый вход',
          '- Если администратор выдал временный пароль, система попросит сразу задать новый.',
          '- Администраторы обязаны подключить двухфакторную аутентификацию (2FA) при первом входе. Остальные сотрудники могут включить её добровольно в «Настройки → Безопасность и 2FA».',
          '- Приложение можно установить на телефон или компьютер как PWA: кнопка загрузки в верхней панели.',
        ],
        en: [
          'Smart Tech is the company workspace for projects, tasks, time tracking and files. The sections you see in the menu depend on your role and the rights assigned by an administrator.',
          '## Navigation',
          '- On a computer, sections are in the left menu; collapse it with the arrow button.',
          '- On a phone, the main sections are in the bottom bar and the rest are under “Menu”.',
          '- The “?” button in a page header opens help for the current section.',
          '## First sign-in',
          '- If an administrator gave you a temporary password, you will be asked to set a new one right away.',
          '- Administrators must set up two-factor authentication (2FA) at first sign-in. Other employees can turn it on voluntarily in “Settings → Security & 2FA”.',
          '- You can install the app on a phone or computer as a PWA using the download button in the top bar.',
        ],
        am: [
          'Smart Tech-ը ընկերության աշխատանքային տարածքն է նախագծերի, առաջադրանքների, ժամանակի հաշվառման և ֆայլերի համար։ Ընտրացանկում տեսանելի բաժինները կախված են ձեր դերից և ադմինիստրատորի տրամադրած իրավունքներից։',
          '## Նավիգացիա',
          '- Համակարգչում բաժինները ձախ ընտրացանկում են․ այն կարելի է ծալել սլաքով կոճակով։',
          '- Հեռախոսում հիմնական բաժինները ներքևի վահանակում են, մնացածը՝ «Ընտրացանկ» կետում։',
          '- Էջի վերնագրի «?» կոճակը բացում է ընթացիկ բաժնի օգնությունը։',
          '## Առաջին մուտք',
          '- Եթե ադմինիստրատորը տվել է ժամանակավոր գաղտնաբառ, համակարգը անմիջապես կխնդրի սահմանել նորը։',
          '- Ադմինիստրատորները պարտավոր են առաջին մուտքի ժամանակ միացնել երկգործոն նույնականացումը (2FA)։ Մյուս աշխատակիցները կարող են այն միացնել կամավոր՝ «Կարգավորումներ → Անվտանգություն և 2FA» բաժնում։',
          '- Հավելվածը կարելի է տեղադրել հեռախոսում կամ համակարգչում որպես PWA՝ վերևի վահանակի ներբեռնման կոճակով։',
        ],
      },
    },
    {
      id: 'projects', audience: 'all', related: ['tasks', 'discussions', 'files'],
      title: { ru: 'Проекты', en: 'Projects', am: 'Նախագծեր' },
      body: {
        ru: [
          'В разделе «Проекты» показаны проекты, к которым у вас есть доступ: вы руководитель, участник или участвуете в одной из его задач. Администраторы видят все проекты.',
          '- Поиск по названию или клиенту и фильтр по статусу — над списком.',
          '- Кнопка «Задачи» в строке проекта открывает доску, отфильтрованную по этому проекту.',
          '- Страница проекта показывает статус, сроки, бюджет, прогресс, документы проекта и задачи по статусам.',
          '- Вкладка «Предложения и обсуждения» на странице проекта — место для идей и обсуждений команды.',
          '## Управление проектами',
          '- Создавать проекты могут пользователи с правом «Управление проектами». Изменять проект может его руководитель (менеджер) или администратор.',
          '- В карточке проекта задаются руководитель, участники, приоритет, сроки и бюджет.',
          '- К проекту можно прикрепить документы и ссылки на файлы Google Drive.',
        ],
        en: [
          'The “Projects” section lists the projects you can access: you lead it, are a member, or take part in one of its tasks. Administrators see all projects.',
          '- Search by name or client and filter by status above the list.',
          '- The “Tasks” button in a project row opens the board filtered to that project.',
          '- A project page shows its status, dates, budget, progress, project documents and tasks grouped by status.',
          '- The “Suggestions & Discussions” tab on the project page is where the team shares ideas and discusses work.',
          '## Managing projects',
          '- Users with the “Manage projects” right can create projects. A project can be changed by its lead (manager) or an administrator.',
          '- The project form sets the lead, members, priority, dates and budget.',
          '- Documents and Google Drive file links can be attached to a project.',
        ],
        am: [
          '«Նախագծեր» բաժնում ցուցադրվում են այն նախագծերը, որոնց հասանելիություն ունեք՝ դուք ղեկավարն եք, մասնակից եք կամ մասնակցում եք դրա առաջադրանքներից մեկին։ Ադմինիստրատորները տեսնում են բոլոր նախագծերը։',
          '- Որոնում ըստ անվան կամ հաճախորդի և ֆիլտր ըստ կարգավիճակի՝ ցանկի վերևում։',
          '- Նախագծի տողի «Առաջադրանքներ» կոճակը բացում է այդ նախագծով ֆիլտրված տախտակը։',
          '- Նախագծի էջում ցուցադրվում են կարգավիճակը, ժամկետները, բյուջեն, առաջընթացը, փաստաթղթերը և առաջադրանքներն ըստ կարգավիճակի։',
          '- Նախագծի էջի «Առաջարկներ և քննարկումներ» ներդիրը թիմի գաղափարների և քննարկումների համար է։',
          '## Նախագծերի կառավարում',
          '- Նախագծեր ստեղծել կարող են «Նախագծերի կառավարում» իրավունք ունեցող օգտատերերը։ Նախագիծը փոփոխել կարող է դրա ղեկավարը (մենեջերը) կամ ադմինիստրատորը։',
          '- Նախագծի քարտում սահմանվում են ղեկավարը, մասնակիցները, առաջնահերթությունը, ժամկետները և բյուջեն։',
          '- Նախագծին կարելի է կցել փաստաթղթեր և Google Drive ֆայլերի հղումներ։',
        ],
      },
    },
    {
      id: 'tasks', audience: 'all', related: ['approvals', 'worklogs', 'notifications'],
      title: { ru: 'Задачи и доска', en: 'Tasks and the board', am: 'Առաջադրանքներ և տախտակ' },
      body: {
        ru: [
          '«Доска задач» показывает задачи по колонкам: «К выполнению», «В работе», «На проверке», «Готово». «Мои задачи» — задачи, где вы исполнитель, соисполнитель, наблюдатель или согласующий.',
          '- Фильтры доски: проект, исполнитель, этап согласования и поиск.',
          '- В задаче указываются исполнитель, соисполнители, наблюдатели, приоритет, срок, оценка в часах и чек-лист.',
          '- В задаче можно оставлять комментарии; участники получают уведомления.',
          '- Просроченные задачи отмечаются красным значком.',
          '## Права',
          '- Создание задач доступно пользователям с правом «Создание задач» в проектах, к которым у них есть доступ.',
          '- Изменять и удалять задачу может администратор или руководитель проекта.',
        ],
        en: [
          'The “Task board” shows tasks in columns: “To do”, “In progress”, “In review”, “Done”. “My tasks” lists tasks where you are the assignee, co-assignee, watcher or approver.',
          '- Board filters: project, assignee, approval stage and search.',
          '- A task has an assignee, co-assignees, watchers, priority, due date, estimate in hours and a checklist.',
          '- You can comment on a task; participants are notified.',
          '- Overdue tasks are marked with a red badge.',
          '## Rights',
          '- Users with the “Create tasks” right can create tasks in projects they can access.',
          '- A task can be changed or deleted by an administrator or the project lead.',
        ],
        am: [
          '«Առաջադրանքների տախտակը» ցույց է տալիս առաջադրանքները սյունակներով՝ «Կատարման համար», «Ընթացքում», «Ստուգման մեջ», «Պատրաստ է»։ «Իմ առաջադրանքները»՝ այն առաջադրանքներն են, որտեղ դուք կատարող, համակատարող, դիտորդ կամ հաստատող եք։',
          '- Տախտակի ֆիլտրեր՝ նախագիծ, կատարող, հաստատման փուլ և որոնում։',
          '- Առաջադրանքում նշվում են կատարողը, համակատարողները, դիտորդները, առաջնահերթությունը, ժամկետը, ժամերի գնահատականը և ստուգաթերթը։',
          '- Առաջադրանքում կարելի է թողնել մեկնաբանություններ․ մասնակիցները ստանում են ծանուցումներ։',
          '- Ժամկետանց առաջադրանքները նշվում են կարմիր նշանով։',
          '## Իրավունքներ',
          '- Առաջադրանքներ ստեղծել կարող են «Առաջադրանքների ստեղծում» իրավունք ունեցող օգտատերերը՝ իրենց հասանելի նախագծերում։',
          '- Առաջադրանքը փոփոխել և ջնջել կարող է ադմինիստրատորը կամ նախագծի ղեկավարը։',
        ],
      },
    },
    {
      id: 'approvals', audience: 'all', related: ['tasks'],
      title: { ru: 'Заявки и согласования', en: 'Requests and approvals', am: 'Հայտեր և հաստատումներ' },
      body: {
        ru: [
          'Кроме обычных задач можно создать заявку («+ Заявка») — она проходит двухэтапное согласование.',
          '- Этапы: «У менеджера» → «У директора» → «Утверждено». Согласующий может вернуть заявку «На доработку» с комментарием.',
          '- Менеджер и директор выбираются при создании; если не указаны, система подставляет руководителя проекта и администратора.',
          '- Заявки, ожидающие вашего решения, видны в «Моих задачах» и в фильтре «Согласование» на доске.',
        ],
        en: [
          'Besides regular tasks you can create a request (“+ Request”) that goes through a two-stage approval.',
          '- Stages: “With manager” → “With director” → “Approved”. An approver can send it back for rework with a comment.',
          '- The manager and director are chosen when the request is created; if left empty, the project lead and an administrator are used.',
          '- Requests waiting for your decision appear in “My tasks” and in the board’s approval filter.',
        ],
        am: [
          'Սովորական առաջադրանքներից բացի կարելի է ստեղծել հայտ («+ Հայտ»), որն անցնում է երկփուլ հաստատում։',
          '- Փուլեր՝ «Մենեջերի մոտ» → «Տնօրենի մոտ» → «Հաստատված է»։ Հաստատողը կարող է հայտը վերադարձնել լրամշակման՝ մեկնաբանությամբ։',
          '- Մենեջերն ու տնօրենը ընտրվում են ստեղծելիս․ եթե նշված չեն, համակարգը նշանակում է նախագծի ղեկավարին և ադմինիստրատորին։',
          '- Ձեր որոշմանը սպասող հայտերը երևում են «Իմ առաջադրանքներում» և տախտակի հաստատման ֆիլտրում։',
        ],
      },
    },
    {
      id: 'discussions', audience: 'all', related: ['projects', 'tasks', 'notifications'],
      title: { ru: 'Предложения и обсуждения', en: 'Suggestions and discussions', am: 'Առաջարկներ և քննարկումներ' },
      body: {
        ru: [
          'На странице каждого проекта есть вкладка «Предложения и обсуждения». Её видят все, у кого есть доступ к проекту.',
          '- «Предложение» — идея по улучшению. Оно проходит статусы: «Ожидает», «На рассмотрении», «Принято», «Отклонено», «Реализовано».',
          '- «Обсуждение» — тема для вопросов и обмена мнениями; руководитель может закрыть или снова открыть её.',
          '- В теме и ответах можно упомянуть коллег из проекта и прикрепить свои файлы (до 10 на сообщение). Упомянутые сотрудники получают уведомление.',
          '- Прикреплённые файлы становятся доступны для скачивания всем участникам проекта.',
          '- История сохраняется полностью: авторы, время, ответы и все смены статусов.',
          '## Для руководителей проекта',
          '- Статусы меняют администратор, руководитель проекта и участники с ролью «lead»; к смене статуса можно добавить комментарий.',
          '- Принятое предложение можно одной кнопкой преобразовать в задачу проекта (нужно право «Создание задач»). Ссылка на задачу появится в предложении.',
        ],
        en: [
          'Every project page has a “Suggestions & Discussions” tab. Everyone who can access the project can see it.',
          '- A “suggestion” is an improvement idea. It moves through: “Pending”, “Under review”, “Accepted”, “Rejected”, “Implemented”.',
          '- A “discussion” is a topic for questions and opinions; the project lead can close or reopen it.',
          '- In a topic and its replies you can mention project colleagues and attach your own files (up to 10 per message). Mentioned employees are notified.',
          '- Attached files become downloadable for all project participants.',
          '- The full history is kept: authors, times, replies and every status change.',
          '## For project leads',
          '- Statuses are changed by administrators, the project lead and members with the “lead” role; you can add a note to a status change.',
          '- An accepted suggestion can be turned into a project task with one button (requires the “Create tasks” right). The suggestion then links to the task.',
        ],
        am: [
          'Յուրաքանչյուր նախագծի էջում կա «Առաջարկներ և քննարկումներ» ներդիրը։ Այն տեսնում են բոլոր նրանք, ովքեր նախագծի հասանելիություն ունեն։',
          '- «Առաջարկը» բարելավման գաղափար է։ Այն անցնում է կարգավիճակներով՝ «Սպասում է», «Քննարկման մեջ», «Ընդունված է», «Մերժված է», «Իրականացված է»։',
          '- «Քննարկումը» հարցերի և կարծիքների փոխանակման թեմա է․ ղեկավարը կարող է այն փակել կամ նորից բացել։',
          '- Թեմայում և պատասխաններում կարելի է նշել նախագծի գործընկերներին և կցել ձեր ֆայլերը (մինչև 10 հաղորդագրության համար)։ Նշված աշխատակիցները ստանում են ծանուցում։',
          '- Կցված ֆայլերը հասանելի են դառնում ներբեռնման համար նախագծի բոլոր մասնակիցներին։',
          '- Պատմությունը պահպանվում է ամբողջությամբ՝ հեղինակները, ժամանակը, պատասխանները և կարգավիճակի բոլոր փոփոխությունները։',
          '## Նախագծի ղեկավարների համար',
          '- Կարգավիճակները փոխում են ադմինիստրատորը, նախագծի ղեկավարը և «lead» դերով մասնակիցները․ փոփոխությանը կարելի է ավելացնել մեկնաբանություն։',
          '- Ընդունված առաջարկը մեկ կոճակով կարելի է վերածել նախագծի առաջադրանքի («Առաջադրանքների ստեղծում» իրավունքով)։ Առաջարկում կհայտնվի առաջադրանքի հղումը։',
        ],
      },
    },
    {
      id: 'worklogs', audience: 'all', related: ['tasks', 'projects'],
      title: { ru: 'Учёт времени', en: 'Time tracking', am: 'Ժամանակի հաշվառում' },
      body: {
        ru: [
          'В разделе «Учёт времени» сотрудники записывают отработанные часы по проектам и задачам.',
          '- Укажите дату, проект, при необходимости задачу, количество часов и описание работы.',
          '- Значение часов по умолчанию для новой записи задаётся в «Настройки → Рабочее пространство».',
          '- Фильтры позволяют посмотреть записи за период, по проекту и сотруднику (в пределах ваших прав).',
          '- Раздел доступен, если у вас включено право «Учёт времени».',
        ],
        en: [
          'In “Time tracking” employees record hours worked on projects and tasks.',
          '- Enter the date, project, optionally a task, the number of hours and a description of the work.',
          '- The default hours for a new entry are set in “Settings → Workspace”.',
          '- Filters show entries for a period, a project and an employee (within your rights).',
          '- The section is available if the “Time tracking” right is enabled for you.',
        ],
        am: [
          '«Ժամանակի հաշվառում» բաժնում աշխատակիցները գրանցում են նախագծերի և առաջադրանքների վրա աշխատած ժամերը։',
          '- Նշեք ամսաթիվը, նախագիծը, անհրաժեշտության դեպքում՝ առաջադրանքը, ժամերի քանակը և աշխատանքի նկարագրությունը։',
          '- Նոր գրառման լռելյայն ժամերը սահմանվում են «Կարգավորումներ → Աշխատանքային տարածք» բաժնում։',
          '- Ֆիլտրերը թույլ են տալիս դիտել գրառումները ըստ ժամանակահատվածի, նախագծի և աշխատակցի (ձեր իրավունքների սահմաններում)։',
          '- Բաժինը հասանելի է, եթե ձեզ համար միացված է «Ժամանակի հաշվառում» իրավունքը։',
        ],
      },
    },
    {
      id: 'files', audience: 'all', related: ['google-drive', 'nextcloud', 'security'],
      title: { ru: 'Файлы и обмен', en: 'Files and sharing', am: 'Ֆայլեր և փոխանակում' },
      body: {
        ru: [
          'Раздел «Файлы» — ваше личное хранилище в системе компании.',
          '- Загружайте файлы перетаскиванием или кнопкой загрузки; создавайте папки.',
          '- Файл можно передать коллеге с правом просмотра или скачивания и, при необходимости, со сроком действия.',
          '- Удалённые файлы попадают в корзину, откуда их можно восстановить, пока корзина не очищена.',
          '- Объём хранилища ограничен квотой; максимальный размер и разрешённые типы файлов задаёт администратор.',
          '- Файлы хранятся на сервере компании в зашифрованном виде.',
        ],
        en: [
          '“Files” is your personal storage in the company system.',
          '- Upload files by drag and drop or with the upload button; create folders.',
          '- A file can be shared with a colleague with view or download permission and, if needed, an expiry date.',
          '- Deleted files go to the trash, from which they can be restored until the trash is emptied.',
          '- Storage is limited by a quota; the maximum file size and allowed file types are set by an administrator.',
          '- Files are stored encrypted on the company server.',
        ],
        am: [
          '«Ֆայլեր» բաժինը ձեր անձնական պահոցն է ընկերության համակարգում։',
          '- Վերբեռնեք ֆայլերը քաշելով կամ վերբեռնման կոճակով, ստեղծեք թղթապանակներ։',
          '- Ֆայլը կարելի է փոխանցել գործընկերոջը՝ դիտման կամ ներբեռնման իրավունքով և, անհրաժեշտության դեպքում, գործողության ժամկետով։',
          '- Ջնջված ֆայլերը տեղափոխվում են աղբարկղ, որտեղից կարելի է դրանք վերականգնել, քանի դեռ աղբարկղը չի մաքրվել։',
          '- Պահոցի ծավալը սահմանափակված է քվոտայով․ ֆայլի առավելագույն չափը և թույլատրված տեսակները սահմանում է ադմինիստրատորը։',
          '- Ֆայլերը պահվում են ընկերության սերվերում գաղտնագրված տեսքով։',
        ],
      },
    },
    {
      id: 'notifications', audience: 'all', related: ['settings', 'tasks'],
      title: { ru: 'Уведомления', en: 'Notifications', am: 'Ծանուցումներ' },
      body: {
        ru: [
          'Колокольчик в заголовке страницы открывает список уведомлений; число на нём — непрочитанные.',
          '- Уведомления приходят о назначенных задачах, изменениях и комментариях в ваших задачах, ответах и упоминаниях в обсуждениях проектов и о смене статуса ваших предложений.',
          '- Включить уведомления браузера можно кнопкой с колокольчиком в верхней панели; браузер запросит разрешение.',
          '- Что именно присылать, настраивается в «Настройки → Уведомления».',
        ],
        en: [
          'The bell in the page header opens your notifications; the number on it is the unread count.',
          '- You are notified about assigned tasks, changes and comments in your tasks, replies and mentions in project discussions, and status changes of your suggestions.',
          '- Turn on browser notifications with the bell button in the top bar; the browser will ask for permission.',
          '- Choose what you receive in “Settings → Notifications”.',
        ],
        am: [
          'Էջի վերնագրի զանգակը բացում է ծանուցումների ցանկը, իսկ դրա վրայի թիվը չկարդացածների քանակն է։',
          '- Ծանուցումներ են գալիս նշանակված առաջադրանքների, ձեր առաջադրանքների փոփոխությունների և մեկնաբանությունների, նախագծերի քննարկումներում պատասխանների և նշումների, ինչպես նաև ձեր առաջարկների կարգավիճակի փոփոխության մասին։',
          '- Դիտարկիչի ծանուցումները միացրեք վերևի վահանակի զանգակով կոճակով․ դիտարկիչը կխնդրի թույլտվություն։',
          '- Ինչ ստանալը կարգավորվում է «Կարգավորումներ → Ծանուցումներ» բաժնում։',
        ],
      },
    },
    {
      id: 'nextcloud', audience: 'all', related: ['files', 'google-drive'],
      title: { ru: 'Nextcloud: чат и файлы', en: 'Nextcloud: chat and files', am: 'Nextcloud՝ զրույց և ֆայլեր' },
      body: {
        ru: [
          'Если в компании подключён Nextcloud, раздел «Чат» работает через Nextcloud Talk, а в настройках доступны Nextcloud Files.',
          '- Подключите свою учётную запись: «Настройки → Интеграции → Nextcloud». Вход выполняется на странице Nextcloud (Login Flow v2) — пароль от Nextcloud в Smart Tech не вводится.',
          '- После подключения доступны ваши комнаты Talk, создание новых комнат и отправка сообщений.',
          '- Сообщения хранятся в Nextcloud Talk; Smart Tech не ведёт отдельную базу переписки.',
          '- Отключить интеграцию можно там же; выданный доступ хранится на сервере в зашифрованном виде.',
        ],
        en: [
          'If your company uses Nextcloud, the “Chat” section works through Nextcloud Talk and Nextcloud Files is available in settings.',
          '- Connect your account in “Settings → Integrations → Nextcloud”. You sign in on the Nextcloud page (Login Flow v2); your Nextcloud password is never entered into Smart Tech.',
          '- Once connected you can use your Talk rooms, create new rooms and send messages.',
          '- Messages are stored in Nextcloud Talk; Smart Tech keeps no separate chat database.',
          '- You can disconnect in the same place; the granted access is stored encrypted on the server.',
        ],
        am: [
          'Եթե ընկերությունում միացված է Nextcloud-ը, «Զրույց» բաժինն աշխատում է Nextcloud Talk-ի միջոցով, իսկ կարգավորումներում հասանելի է Nextcloud Files-ը։',
          '- Միացրեք ձեր հաշիվը՝ «Կարգավորումներ → Ինտեգրումներ → Nextcloud»։ Մուտքը կատարվում է Nextcloud-ի էջում (Login Flow v2)․ Nextcloud-ի գաղտնաբառը Smart Tech-ում չի մուտքագրվում։',
          '- Միանալուց հետո հասանելի են ձեր Talk սենյակները, նոր սենյակների ստեղծումը և հաղորդագրությունների ուղարկումը։',
          '- Հաղորդագրությունները պահվում են Nextcloud Talk-ում․ Smart Tech-ը առանձին նամակագրության բազա չի վարում։',
          '- Ինտեգրումը կարելի է անջատել նույն տեղում․ տրամադրված հասանելիությունը պահվում է սերվերում գաղտնագրված։',
        ],
      },
    },
    {
      id: 'google-drive', audience: 'all', related: ['files', 'projects'],
      title: { ru: 'Google Drive', en: 'Google Drive', am: 'Google Drive' },
      body: {
        ru: [
          'Интеграция с Google Drive позволяет прикреплять ссылки на файлы Google Drive к проектам, задачам и комментариям.',
          '- Подключите свой аккаунт Google: «Настройки → Интеграции → Google Drive». Доступ — только для чтения.',
          '- Кнопка «Прикрепить из Google Drive» открывает окно выбора файлов Google. В Smart Tech сохраняется ссылка и название файла, сам файл остаётся в Google Drive.',
          '- Кто может открыть файл, определяют права доступа в Google Drive.',
          '- Интеграцию включает администратор; если кнопки нет, Google Drive в компании не настроен.',
        ],
        en: [
          'The Google Drive integration lets you attach links to Google Drive files to projects, tasks and comments.',
          '- Connect your Google account in “Settings → Integrations → Google Drive”. Access is read-only.',
          '- “Attach from Google Drive” opens the Google file picker. Smart Tech stores the link and file name; the file itself stays in Google Drive.',
          '- Who can open the file is decided by the sharing settings in Google Drive.',
          '- An administrator enables the integration; if the button is missing, Google Drive is not configured for your company.',
        ],
        am: [
          'Google Drive-ի ինտեգրումը թույլ է տալիս նախագծերին, առաջադրանքներին և մեկնաբանություններին կցել Google Drive ֆայլերի հղումներ։',
          '- Միացրեք ձեր Google հաշիվը՝ «Կարգավորումներ → Ինտեգրումներ → Google Drive»։ Հասանելիությունը միայն ընթերցման համար է։',
          '- «Կցել Google Drive-ից» կոճակը բացում է Google ֆայլերի ընտրության պատուհանը։ Smart Tech-ում պահվում են հղումը և ֆայլի անունը, իսկ ֆայլը մնում է Google Drive-ում։',
          '- Ով կարող է բացել ֆայլը, որոշում են Google Drive-ի հասանելիության կարգավորումները։',
          '- Ինտեգրումը միացնում է ադմինիստրատորը․ եթե կոճակը չկա, Google Drive-ը ընկերությունում կարգավորված չէ։',
        ],
      },
    },
    {
      id: 'ai-mcp', audience: 'all', related: ['security', 'settings', 'nextcloud'],
      title: {
        ru: 'Claude AI и Google Gemini (MCP)',
        en: 'Claude AI & Google Gemini (MCP)',
        am: 'Claude AI և Google Gemini (MCP)',
      },
      body: {
        ru: [
          'SmartTech PM предоставляет защищённый удалённый MCP-сервер (https://bebest.am/mcp), к которому можно подключить Claude AI и Google Gemini в пределах ваших прав доступа и при обязательной 2FA.',
          '- Автоматическое подключение Claude (Web / Desktop): добавьте URL https://bebest.am/mcp в Claude → Settings → Connectors → Add custom connector и пройдите вход по паролю и коду 2FA.',
          '- Ручное подключение Google Gemini (Gemini CLI): 1) Включите 2FA и убедитесь, что Super Admin разрешил персональные токены MCP; 2) Откройте «Настройки → Интеграции → Claude AI & Gemini / MCP» и создайте персональный токен с кодом 2FA; 3) Скопируйте готовый JSON-блок и вставьте его в ~/.gemini/settings.json; 4) Перезапустите Gemini CLI и выполните /mcp.',
          '- Ручное подключение Antigravity / Gemini Code Assist: создайте персональный токен в «Настройки → Интеграции», скопируйте готовый JSON-блок для Antigravity, добавьте его в конфигурацию MCP-серверов IDE и обновите список серверов.',
          '- Примечание про gemini.google.com: обычный браузерный чат gemini.google.com пока не поддерживает добавление произвольных внешних MCP-серверов; используйте Gemini CLI, Antigravity или Gemini Code Assist.',
          '- Отключить любой клиент или отозвать токен можно мгновенно в «Настройки → Интеграции» или в «Админ-панель → Claude AI / MCP».',
        ],
        en: [
          'SmartTech PM provides a secure remote MCP server (https://bebest.am/mcp) that connects with both Claude AI and Google Gemini within your account permissions and with mandatory 2FA.',
          '- Automatic Claude (Web / Desktop) setup: add https://bebest.am/mcp in Claude → Settings → Connectors → Add custom connector and sign in with your password and 6-digit 2FA code.',
          '- Manual Google Gemini (Gemini CLI) setup: 1) Ensure 2FA is enabled and Super Admin enabled personal MCP tokens; 2) Open “Settings → Integrations → Claude AI & Gemini / MCP” and create a personal token with 2FA; 3) Copy the ready-made JSON snippet into ~/.gemini/settings.json; 4) Restart Gemini CLI and run /mcp.',
          '- Manual Antigravity / Gemini Code Assist setup: generate a personal token in “Settings → Integrations”, copy the ready-made Antigravity JSON snippet into your IDE MCP configuration, and reload MCP servers.',
          '- Note about gemini.google.com: standard browser chat on gemini.google.com does not yet support custom external MCP URLs; use Gemini CLI, Antigravity, or Gemini Code Assist instead.',
          '- Any connection or token can be revoked immediately in “Settings → Integrations” or “Admin Panel → Claude AI / MCP”.',
        ],
        am: [
          'SmartTech PM-ը տրամադրում է պաշտպանված հեռակա MCP սերվեր (https://bebest.am/mcp), որին կարելի է միացնել թե՛ Claude AI-ն, թե՛ Google Gemini-ն՝ ձեր իրավունքների սահմաններում և պարտադիր 2FA-ով։',
          '- Claude (Web / Desktop) ավտոմատ միացում. ավելացրեք https://bebest.am/mcp հասցեն Claude → Settings → Connectors → Add custom connector բաժնում և հաստատեք մուտքը գաղտնաբառով ու 6-նիշ 2FA կոդով։',
          '- Google Gemini (Gemini CLI) ձեռքով միացում. 1) Միացրեք 2FA-ն և համոզվեք, որ Super Admin-ը թույլատրել է MCP անձնական թոքենները. 2) Բացեք «Կարգավորումներ → Ինտեգրումներ → Claude AI & Gemini / MCP» և 2FA կոդով ստեղծեք անձնական թոքեն. 3) Պատճենեք պատրաստի JSON կոդը և տեղադրեք ~/.gemini/settings.json ֆայլում. 4) Վերագործարկեք Gemini CLI-ն և գրեք /mcp։',
          '- Antigravity / Gemini Code Assist ձեռքով միացում. «Կարգավորումներ → Ինտեգրումներ» բաժնում ստեղծեք անձնական թոքեն, պատճենեք պատրաստի Antigravity JSON կոդը IDE-ի MCP կարգավորումներում և թարմացրեք MCP սերվերները։',
          '- Նշում gemini.google.com-ի մասին. սովորական բրաուզերային gemini.google.com չաթը դեռ չի աջակցում արտաքին կամայական MCP URL-ներ. Gemini-ով աշխատելու համար օգտագործեք Gemini CLI, Antigravity կամ Gemini Code Assist։',
          '- Ցանկացած միացում կամ թոքեն կարելի է անմիջապես հետ կանչել «Կարգավորումներ → Ինտեգրումներ» կամ «Ադմին վահանակ → Claude AI / MCP» բաժնում։',
        ],
      },
    },
    {
      id: 'settings', audience: 'all', related: ['security', 'notifications'],
      title: { ru: 'Настройки аккаунта', en: 'Account settings', am: 'Հաշվի կարգավորումներ' },
      body: {
        ru: [
          'Кнопка «Настройки» внизу меню открывает ваши личные настройки. Они сохраняются в аккаунте и действуют на всех устройствах.',
          '- Профиль: имя, должность и фото (загрузка, замена, удаление).',
          '- Безопасность и 2FA: смена пароля, двухфакторная аутентификация, активные сессии.',
          '- Оформление: светлая, тёмная или системная тема и цвет акцента.',
          '- Язык и макет: язык интерфейса (русский, английский, армянский), плотность и ширина страницы, стартовый раздел.',
          '- Обзор: какие блоки показывать на главной странице.',
          '- Уведомления и рабочее пространство: что присылать и значения по умолчанию.',
          'Роль, права доступа и кадровые данные в личных настройках не меняются — это делает администратор или HR.',
        ],
        en: [
          'The “Settings” button at the bottom of the menu opens your personal settings. They are saved to your account and apply on all devices.',
          '- Profile: name, job title and photo (upload, replace, remove).',
          '- Security & 2FA: change password, two-factor authentication, active sessions.',
          '- Appearance: light, dark or system theme and accent colour.',
          '- Language & layout: interface language (Russian, English, Armenian), density, page width and start page.',
          '- Overview: which blocks appear on the home page.',
          '- Notifications and workspace: what you receive and default values.',
          'Your role, access rights and HR data cannot be changed in personal settings — an administrator or HR does that.',
        ],
        am: [
          'Ընտրացանկի ներքևի «Կարգավորումներ» կոճակը բացում է ձեր անձնական կարգավորումները։ Դրանք պահվում են հաշվում և գործում են բոլոր սարքերում։',
          '- Պրոֆիլ՝ անուն, պաշտոն և լուսանկար (վերբեռնում, փոխարինում, հեռացում)։',
          '- Անվտանգություն և 2FA՝ գաղտնաբառի փոփոխություն, երկգործոն նույնականացում, ակտիվ սեսիաներ։',
          '- Ձևավորում՝ բաց, մուգ կամ համակարգային թեմա և շեշտադրման գույն։',
          '- Լեզու և դասավորություն՝ ինտերֆեյսի լեզուն (ռուսերեն, անգլերեն, հայերեն), խտությունը, էջի լայնությունը և մեկնարկային բաժինը։',
          '- Ակնարկ՝ ինչ բլոկներ ցուցադրել գլխավոր էջում։',
          '- Ծանուցումներ և աշխատանքային տարածք՝ ինչ ստանալ և լռելյայն արժեքներ։',
          'Դերը, հասանելիության իրավունքները և կադրային տվյալները անձնական կարգավորումներում չեն փոխվում․ դա անում է ադմինիստրատորը կամ HR-ը։',
        ],
      },
    },
    {
      id: 'security', audience: 'all', related: ['settings'],
      title: { ru: 'Безопасность аккаунта', en: 'Account security', am: 'Հաշվի անվտանգություն' },
      body: {
        ru: [
          '- Двухфакторная аутентификация: «Настройки → Безопасность и 2FA» → отсканируйте QR-код в приложении-аутентификаторе и введите код. Сохраните резервные коды в надёжном месте.',
          '- Если телефон с аутентификатором утерян, войдите по резервному коду или обратитесь к администратору для сброса 2FA.',
          '- Там же — список активных сессий: завершите незнакомые или все сессии сразу.',
          '- Забыли пароль — ссылка «Забыли пароль?» на странице входа отправит код сброса на вашу рабочую почту (если в компании настроена почта).',
          'Подробнее — на странице «Информация о безопасности».',
        ],
        en: [
          '- Two-factor authentication: “Settings → Security & 2FA” → scan the QR code with an authenticator app and enter the code. Keep the recovery codes somewhere safe.',
          '- If you lose the phone with the authenticator, sign in with a recovery code or ask an administrator to reset 2FA.',
          '- The same page lists your active sessions: end unfamiliar ones or all sessions at once.',
          '- Forgot your password? “Forgot password?” on the sign-in page sends a reset code to your work email (if email is configured for your company).',
          'More on the “Security Information” page.',
        ],
        am: [
          '- Երկգործոն նույնականացում՝ «Կարգավորումներ → Անվտանգություն և 2FA» → սկանավորեք QR կոդը նույնականացման հավելվածով և մուտքագրեք կոդը։ Պահուստային կոդերը պահեք ապահով տեղում։',
          '- Եթե նույնականացման հավելվածով հեռախոսը կորել է, մուտք գործեք պահուստային կոդով կամ դիմեք ադմինիստրատորին՝ 2FA-ն վերակայելու համար։',
          '- Նույն էջում է ակտիվ սեսիաների ցանկը․ ավարտեք անծանոթ կամ բոլոր սեսիաները միանգամից։',
          '- Մոռացել եք գաղտնաբառը՝ մուտքի էջի «Մոռացե՞լ եք գաղտնաբառը» հղումը վերակայման կոդ կուղարկի ձեր աշխատանքային էլ. փոստին (եթե ընկերությունում փոստը կարգավորված է)։',
          'Մանրամասները՝ «Անվտանգության տեղեկատվություն» էջում։',
        ],
      },
    },
    {
      id: 'admin', audience: 'admin', related: ['security'],
      title: { ru: 'Администрирование', en: 'Administration', am: 'Ադմինիստրացիա' },
      body: {
        ru: [
          'Переключатель «Работа / Админ-панель» в меню виден пользователям с административными правами.',
          '- «Сотрудники и доступ»: учётные записи, роли (Супер-администратор, Администратор, HR, Менеджер, Сотрудник), права по модулям, блокировка, сброс пароля и 2FA.',
          '- «Хранилище»: заполненность диска, квоты сотрудников, разрешённые типы и размеры файлов, очистка корзины.',
          '- «Безопасность»: журнал аудита и сводка по защите учётных записей.',
          '- «Обновления»: установленная версия, последний релиз и установка обновлений (только Супер-администратор).',
          '- «Зашифр. резервная копия»: скачивание проверенной зашифрованной копии базы данных.',
          'Двухфакторная аутентификация обязательна для ролей Супер-администратор и Администратор.',
        ],
        en: [
          'The “Work / Admin panel” switch in the menu is visible to users with administrative rights.',
          '- “Employees & access”: accounts, roles (Super admin, Admin, HR, Manager, Employee), per-module rights, blocking, password and 2FA reset.',
          '- “Storage”: disk usage, employee quotas, allowed file types and sizes, trash cleanup.',
          '- “Security”: audit log and an account-protection overview.',
          '- “Updates”: installed version, latest release and installing updates (Super admin only).',
          '- “Encrypted backup”: download a verified encrypted copy of the database.',
          'Two-factor authentication is mandatory for the Super admin and Admin roles.',
        ],
        am: [
          'Ընտրացանկի «Աշխատանք / Ադմին-վահանակ» փոխարկիչը տեսանելի է ադմինիստրատիվ իրավունքներ ունեցող օգտատերերին։',
          '- «Աշխատակիցներ և հասանելիություն»՝ հաշիվներ, դերեր (Սուպեր-ադմինիստրատոր, Ադմինիստրատոր, HR, Մենեջեր, Աշխատակից), իրավունքներ ըստ մոդուլների, արգելափակում, գաղտնաբառի և 2FA-ի վերակայում։',
          '- «Պահոց»՝ սկավառակի զբաղվածություն, աշխատակիցների քվոտաներ, թույլատրված ֆայլերի տեսակներ և չափեր, աղբարկղի մաքրում։',
          '- «Անվտանգություն»՝ աուդիտի մատյան և հաշիվների պաշտպանության ամփոփում։',
          '- «Թարմացումներ»՝ տեղադրված տարբերակը, վերջին թողարկումը և թարմացումների տեղադրումը (միայն Սուպեր-ադմինիստրատոր)։',
          '- «Գաղտնագրված պահուստային պատճեն»՝ տվյալների բազայի ստուգված գաղտնագրված պատճենի ներբեռնում։',
          'Երկգործոն նույնականացումը պարտադիր է Սուպեր-ադմինիստրատոր և Ադմինիստրատոր դերերի համար։',
        ],
      },
    },
  ];

  /* ---------------- Security information ---------------- */
  const SECURITY = {
    ru: [
      'На этой странице описано, как Smart Tech защищает учётные записи и данные. Конфигурация сервера, ключи и учётные данные здесь не раскрываются.',
      '## Защита учётной записи',
      '- Пароли хранятся только в виде стойкого хеша (Argon2id; на серверах без него — усиленный scrypt). Исходный пароль не сохраняется.',
      '- После серии неудачных попыток входа вход временно ограничивается; при подозрительной активности войти можно только с устройства, с которого уже выполнялся вход, или через восстановление пароля по почте.',
      '- Временный пароль, выданный администратором, нужно сменить при первом входе.',
      '## Двухфакторная аутентификация (2FA)',
      '- Используются одноразовые коды TOTP из приложения-аутентификатора и резервные коды.',
      '- Для ролей Супер-администратор и Администратор 2FA обязательна; остальные сотрудники включают её добровольно и не могут отключить её без кода.',
      '## Активные сессии и доверенные устройства',
      '- Сессия использует короткоживущий токен доступа и регулярно обновляемый токен с обнаружением повторного использования. Неактивная сессия завершается автоматически.',
      '- В «Настройки → Безопасность и 2FA» видны активные сессии; любую из них или все сразу можно завершить.',
      '- Устройство, с которого успешно выполнен вход, запоминается как доверенное (до 90 дней). Это не отменяет пароль и 2FA, но позволяет войти, пока вход с новых устройств временно ограничен.',
      '## Конфиденциальность и шифрование данных',
      '- Кадровые персональные данные сотрудников, загруженные файлы и резервные копии шифруются на сервере (AES-256-GCM).',
      '- Доступы к Nextcloud и Google Drive, выданные сотрудниками, хранятся в зашифрованном виде.',
      '- Доступ к проектам, задачам, файлам и обсуждениям проверяется на сервере для каждого запроса по роли и участию в проекте.',
      '- Браузер получает строгую политику безопасности содержимого (CSP), защиту от CSRF и запрет встраивания страниц; при работе по HTTPS включается HSTS.',
      '- Действия, важные для безопасности (входы, смена прав, операции с файлами и данными), записываются в журнал аудита.',
      '## Как сообщить об инциденте',
      '- Если вы заметили подозрительный вход, незнакомую сессию, утечку пароля или ошибку доступа к чужим данным — немедленно сообщите администратору системы вашей компании.',
      '- Если возможно, сразу смените пароль и завершите все сессии в «Настройки → Безопасность и 2FA».',
      '- Укажите время, что именно произошло и, если есть, снимок экрана. Не пересылайте пароли и коды 2FA — их никто не вправе у вас запрашивать.',
    ],
    en: [
      'This page explains how Smart Tech protects accounts and data. Server configuration, keys and credentials are never shown here.',
      '## Account protection',
      '- Passwords are stored only as a strong hash (Argon2id; on servers without it, hardened scrypt). The original password is never stored.',
      '- After a series of failed sign-ins, sign-in is temporarily limited; during suspicious activity only devices that signed in before, or password recovery by email, can be used.',
      '- A temporary password issued by an administrator must be changed at first sign-in.',
      '## Two-factor authentication (2FA)',
      '- One-time TOTP codes from an authenticator app and recovery codes are used.',
      '- 2FA is mandatory for the Super admin and Admin roles; other employees turn it on voluntarily and cannot turn it off without a code.',
      '## Active sessions and trusted devices',
      '- A session uses a short-lived access token and a regularly rotated refresh token with reuse detection. Inactive sessions end automatically.',
      '- “Settings → Security & 2FA” lists your active sessions; you can end any one of them or all at once.',
      '- A device that signed in successfully is remembered as trusted (up to 90 days). It does not replace the password or 2FA, but it can still sign in while sign-ins from new devices are temporarily limited.',
      '## Data privacy and encryption',
      '- Employee HR personal data, uploaded files and backups are encrypted on the server (AES-256-GCM).',
      '- Nextcloud and Google Drive access granted by employees is stored encrypted.',
      '- Access to projects, tasks, files and discussions is checked on the server for every request, by role and project participation.',
      '- The browser receives a strict Content Security Policy (CSP), CSRF protection and a no-framing rule; HSTS is enabled when served over HTTPS.',
      '- Security-relevant actions (sign-ins, rights changes, file and data operations) are written to the audit log.',
      '## Reporting a security incident',
      '- If you notice a suspicious sign-in, an unfamiliar session, a leaked password or access to someone else’s data, tell your company’s system administrator immediately.',
      '- If you can, change your password and end all sessions in “Settings → Security & 2FA” right away.',
      '- Say when it happened, what exactly happened and, if available, include a screenshot. Never send passwords or 2FA codes — nobody is entitled to ask you for them.',
    ],
    am: [
      'Այս էջում նկարագրված է, թե ինչպես է Smart Tech-ը պաշտպանում հաշիվները և տվյալները։ Սերվերի կոնֆիգուրացիան, բանալիները և մուտքի տվյալներն այստեղ չեն բացահայտվում։',
      '## Հաշվի պաշտպանություն',
      '- Գաղտնաբառերը պահվում են միայն ամուր հեշի տեսքով (Argon2id, իսկ դրա բացակայության դեպքում՝ ուժեղացված scrypt)։ Սկզբնական գաղտնաբառը չի պահվում։',
      '- Մի շարք անհաջող փորձերից հետո մուտքը ժամանակավորապես սահմանափակվում է․ կասկածելի ակտիվության ժամանակ մուտք գործել կարելի է միայն արդեն օգտագործված սարքից կամ փոստով գաղտնաբառի վերականգնմամբ։',
      '- Ադմինիստրատորի տրամադրած ժամանակավոր գաղտնաբառը պետք է փոխել առաջին մուտքի ժամանակ։',
      '## Երկգործոն նույնականացում (2FA)',
      '- Օգտագործվում են նույնականացման հավելվածի TOTP միանգամյա կոդեր և պահուստային կոդեր։',
      '- Սուպեր-ադմինիստրատոր և Ադմինիստրատոր դերերի համար 2FA-ն պարտադիր է․ մյուս աշխատակիցներն այն միացնում են կամավոր և չեն կարող անջատել առանց կոդի։',
      '## Ակտիվ սեսիաներ և վստահելի սարքեր',
      '- Սեսիան օգտագործում է կարճաժամկետ հասանելիության թոքեն և պարբերաբար թարմացվող թոքեն՝ կրկնակի օգտագործման հայտնաբերմամբ։ Անգործուն սեսիան ավարտվում է ավտոմատ։',
      '- «Կարգավորումներ → Անվտանգություն և 2FA» բաժնում երևում են ակտիվ սեսիաները․ կարելի է ավարտել դրանցից ցանկացածը կամ բոլորը միանգամից։',
      '- Սարքը, որից հաջողությամբ մուտք է կատարվել, հիշվում է որպես վստահելի (մինչև 90 օր)։ Դա չի փոխարինում գաղտնաբառին և 2FA-ին, բայց թույլ է տալիս մուտք գործել, երբ նոր սարքերից մուտքը ժամանակավորապես սահմանափակված է։',
      '## Տվյալների գաղտնիություն և գաղտնագրում',
      '- Աշխատակիցների կադրային անձնական տվյալները, վերբեռնված ֆայլերը և պահուստային պատճենները գաղտնագրվում են սերվերում (AES-256-GCM)։',
      '- Աշխատակիցների տրամադրած Nextcloud և Google Drive հասանելիությունները պահվում են գաղտնագրված։',
      '- Նախագծերի, առաջադրանքների, ֆայլերի և քննարկումների հասանելիությունը ստուգվում է սերվերում յուրաքանչյուր հարցման համար՝ ըստ դերի և նախագծում մասնակցության։',
      '- Դիտարկիչը ստանում է բովանդակության անվտանգության խիստ քաղաքականություն (CSP), CSRF պաշտպանություն և էջերի ներդրման արգելք․ HTTPS-ով աշխատելիս միացվում է HSTS-ը։',
      '- Անվտանգության համար կարևոր գործողությունները (մուտքեր, իրավունքների փոփոխություն, ֆայլերի և տվյալների հետ գործողություններ) գրանցվում են աուդիտի մատյանում։',
      '## Ինչպես հաղորդել միջադեպի մասին',
      '- Եթե նկատել եք կասկածելի մուտք, անծանոթ սեսիա, գաղտնաբառի արտահոսք կամ ուրիշի տվյալների հասանելիություն, անմիջապես տեղեկացրեք ձեր ընկերության համակարգի ադմինիստրատորին։',
      '- Հնարավորության դեպքում անմիջապես փոխեք գաղտնաբառը և ավարտեք բոլոր սեսիաները՝ «Կարգավորումներ → Անվտանգություն և 2FA»։',
      '- Նշեք ժամանակը, թե կոնկրետ ինչ է տեղի ունեցել և, եթե կա, կցեք էկրանի պատկեր։ Մի՛ ուղարկեք գաղտնաբառեր և 2FA կոդեր․ ոչ ոք իրավունք չունի դրանք ձեզնից պահանջել։',
    ],
  };

  /* ---------------- Legal pages ---------------- */
  const LEGAL = {
    privacy: {
      ru: [
        'Здесь описано, какие данные обрабатывает приложение Smart Tech и как оно их защищает. Порядок обработки персональных данных сотрудников определяется внутренними документами компании-работодателя; по вопросам о ваших данных обращайтесь к администратору или в отдел кадров.',
        '## Какие данные хранятся',
        '- Учётная запись: имя, рабочий email, должность, роль и права, фото профиля, личные настройки интерфейса.',
        '- Рабочие данные: проекты, задачи, комментарии, предложения и обсуждения, записи учёта времени, загруженные файлы.',
        '- Кадровые данные сотрудников, которые вносят HR и администраторы, — хранятся в зашифрованном виде.',
        '- Служебные данные безопасности: сессии, доверенные устройства, журнал аудита (включая IP-адрес и браузер при входе и важных действиях).',
        '- Подключённые интеграции (Nextcloud, Google Drive): данные доступа, выданные вами, хранятся в зашифрованном виде.',
        '## Где и как хранятся данные',
        '- Данные хранятся в базе данных и файловом хранилище на сервере, которым управляет ваша компания.',
        '- Резервные копии создаются в зашифрованном виде; срок их хранения настраивает администратор.',
        '- Файлы в корзине и временные файлы удаляются по правилам очистки, заданным администратором.',
        '## Кто видит данные',
        '- Доступ определяется ролью и участием в проектах и проверяется на сервере.',
        '- Кадровые данные доступны только ролям, которым это разрешено (HR и администраторы).',
        '- При использовании Google Drive или Nextcloud данные этих сервисов обрабатываются их владельцами в соответствии с их правилами.',
        '## Cookies и хранилище браузера',
        '- Используются только технические cookies для входа, защиты от CSRF и распознавания доверенного устройства.',
        '- В хранилище браузера сохраняются настройки интерфейса (тема, язык, макет). Рекламные и аналитические трекеры не используются.',
      ],
      en: [
        'This page describes what data the Smart Tech application processes and how it protects it. The processing of employees’ personal data is governed by your employer’s internal policies; for questions about your data, contact an administrator or HR.',
        '## What data is stored',
        '- Account: name, work email, job title, role and rights, profile photo, personal interface settings.',
        '- Work data: projects, tasks, comments, suggestions and discussions, time entries, uploaded files.',
        '- Employee HR data entered by HR and administrators is stored encrypted.',
        '- Security records: sessions, trusted devices, the audit log (including IP address and browser for sign-ins and important actions).',
        '- Connected integrations (Nextcloud, Google Drive): the access you grant is stored encrypted.',
        '## Where and how data is stored',
        '- Data is kept in the database and file storage on a server managed by your company.',
        '- Backups are created encrypted; their retention is set by an administrator.',
        '- Files in the trash and temporary files are removed according to cleanup rules set by an administrator.',
        '## Who can see data',
        '- Access is determined by your role and project participation and is checked on the server.',
        '- HR data is available only to roles allowed to see it (HR and administrators).',
        '- When you use Google Drive or Nextcloud, data in those services is processed by their providers under their own terms.',
        '## Cookies and browser storage',
        '- Only technical cookies are used: for sign-in, CSRF protection and recognising a trusted device.',
        '- Browser storage keeps interface settings (theme, language, layout). No advertising or analytics trackers are used.',
      ],
      am: [
        'Այստեղ նկարագրված է, թե ինչ տվյալներ է մշակում Smart Tech հավելվածը և ինչպես է դրանք պաշտպանում։ Աշխատակիցների անձնական տվյալների մշակման կարգը սահմանվում է գործատու ընկերության ներքին փաստաթղթերով․ ձեր տվյալների վերաբերյալ հարցերով դիմեք ադմինիստրատորին կամ կադրերի բաժին։',
        '## Ինչ տվյալներ են պահվում',
        '- Հաշիվ՝ անուն, աշխատանքային էլ. փոստ, պաշտոն, դեր և իրավունքներ, պրոֆիլի լուսանկար, ինտերֆեյսի անձնական կարգավորումներ։',
        '- Աշխատանքային տվյալներ՝ նախագծեր, առաջադրանքներ, մեկնաբանություններ, առաջարկներ և քննարկումներ, ժամանակի հաշվառման գրառումներ, վերբեռնված ֆայլեր։',
        '- Աշխատակիցների կադրային տվյալները, որոնք մուտքագրում են HR-ը և ադմինիստրատորները, պահվում են գաղտնագրված։',
        '- Անվտանգության տվյալներ՝ սեսիաներ, վստահելի սարքեր, աուդիտի մատյան (ներառյալ IP հասցեն և դիտարկիչը մուտքի և կարևոր գործողությունների ժամանակ)։',
        '- Միացված ինտեգրումներ (Nextcloud, Google Drive)՝ ձեր տրամադրած հասանելիությունը պահվում է գաղտնագրված։',
        '## Որտեղ և ինչպես են պահվում տվյալները',
        '- Տվյալները պահվում են ձեր ընկերության կառավարած սերվերի տվյալների բազայում և ֆայլային պահոցում։',
        '- Պահուստային պատճենները ստեղծվում են գաղտնագրված․ դրանց պահպանման ժամկետը սահմանում է ադմինիստրատորը։',
        '- Աղբարկղի և ժամանակավոր ֆայլերը ջնջվում են ադմինիստրատորի սահմանած մաքրման կանոններով։',
        '## Ով է տեսնում տվյալները',
        '- Հասանելիությունը որոշվում է դերով և նախագծերում մասնակցությամբ և ստուգվում է սերվերում։',
        '- Կադրային տվյալները հասանելի են միայն թույլատրված դերերին (HR և ադմինիստրատորներ)։',
        '- Google Drive կամ Nextcloud օգտագործելիս այդ ծառայությունների տվյալները մշակվում են դրանց սեփականատերերի կողմից՝ իրենց կանոններով։',
        '## Cookies և դիտարկիչի պահոց',
        '- Օգտագործվում են միայն տեխնիկական cookies՝ մուտքի, CSRF պաշտպանության և վստահելի սարքի ճանաչման համար։',
        '- Դիտարկիչի պահոցում պահվում են ինտերֆեյսի կարգավորումները (թեմա, լեզու, դասավորություն)։ Գովազդային և վերլուծական հետագծիչներ չեն օգտագործվում։',
      ],
    },
    terms: {
      ru: [
        'Smart Tech — внутренняя рабочая система компании. Пользоваться ею могут только сотрудники и другие лица, которым администратор выдал учётную запись.',
        '## Учётная запись',
        '- Учётная запись персональна: не передавайте пароль, коды 2FA и резервные коды другим людям.',
        '- Вы отвечаете за действия, выполненные под вашей учётной записью, и обязаны сообщить администратору о подозрении на её компрометацию.',
        '## Допустимое использование',
        '- Используйте систему для рабочих задач компании и в пределах выданных прав.',
        '- Не загружайте вредоносные файлы и материалы, на размещение которых у вас нет права.',
        '- Не пытайтесь получить доступ к данным и функциям, которые вам не назначены.',
        '- Соблюдайте внутренние правила компании о конфиденциальности при работе с проектами, файлами и обсуждениями.',
        '## Контроль и доступ',
        '- Важные действия записываются в журнал аудита.',
        '- Администраторы могут изменять права, блокировать учётные записи и сбрасывать доступ в соответствии с правилами компании.',
        'Эти условия описывают правила использования приложения и дополняют, но не заменяют внутренние документы компании.',
      ],
      en: [
        'Smart Tech is the company’s internal work system. It may be used only by employees and other people who were given an account by an administrator.',
        '## Your account',
        '- Your account is personal: do not share your password, 2FA codes or recovery codes with anyone.',
        '- You are responsible for actions performed under your account and must tell an administrator if you suspect it has been compromised.',
        '## Acceptable use',
        '- Use the system for company work and within the rights you were given.',
        '- Do not upload malicious files or material you have no right to share.',
        '- Do not try to access data or functions that were not assigned to you.',
        '- Follow the company’s confidentiality rules when working with projects, files and discussions.',
        '## Oversight and access',
        '- Important actions are recorded in the audit log.',
        '- Administrators may change rights, block accounts and reset access in line with company rules.',
        'These terms describe how the application may be used; they complement, and do not replace, the company’s internal documents.',
      ],
      am: [
        'Smart Tech-ը ընկերության ներքին աշխատանքային համակարգն է։ Այն կարող են օգտագործել միայն աշխատակիցները և այլ անձինք, որոնց ադմինիստրատորը հաշիվ է տրամադրել։',
        '## Հաշիվ',
        '- Հաշիվը անձնական է․ մի՛ փոխանցեք գաղտնաբառը, 2FA կոդերը և պահուստային կոդերը այլ անձանց։',
        '- Դուք պատասխանատու եք ձեր հաշվով կատարված գործողությունների համար և պարտավոր եք տեղեկացնել ադմինիստրատորին՝ դրա վտանգման կասկածի դեպքում։',
        '## Թույլատրելի օգտագործում',
        '- Օգտագործեք համակարգը ընկերության աշխատանքային խնդիրների համար և տրամադրված իրավունքների սահմաններում։',
        '- Մի՛ վերբեռնեք վնասակար ֆայլեր և նյութեր, որոնց տեղադրման իրավունք չունեք։',
        '- Մի՛ փորձեք մուտք գործել ձեզ չնշանակված տվյալներին և գործառույթներին։',
        '- Նախագծերի, ֆայլերի և քննարկումների հետ աշխատելիս պահպանեք ընկերության գաղտնիության ներքին կանոնները։',
        '## Վերահսկողություն և հասանելիություն',
        '- Կարևոր գործողությունները գրանցվում են աուդիտի մատյանում։',
        '- Ադմինիստրատորները կարող են փոխել իրավունքները, արգելափակել հաշիվները և վերակայել հասանելիությունը՝ ընկերության կանոններին համապատասխան։',
        'Այս պայմանները նկարագրում են հավելվածի օգտագործման կանոնները և լրացնում, բայց չեն փոխարինում ընկերության ներքին փաստաթղթերին։',
      ],
    },
    copyright: {
      ru: [
        '© {year} Smart Tech LLC. Все права защищены.',
        'Программное обеспечение Smart Tech PM, его исходный код, интерфейс, логотип и документация принадлежат Smart Tech LLC. Копирование, распространение и изменение без разрешения правообладателя не допускаются.',
        'Материалы, которые сотрудники загружают в систему (файлы, описания, комментарии), остаются под правилами компании, в которой они созданы.',
        'Названия Google Drive, Nextcloud и других сторонних сервисов принадлежат их владельцам и используются только для обозначения интеграций.',
        'Установленная версия: {version}.',
      ],
      en: [
        '© {year} Smart Tech LLC. All rights reserved.',
        'The Smart Tech PM software, its source code, interface, logo and documentation belong to Smart Tech LLC. Copying, distributing or modifying them without the rights holder’s permission is not allowed.',
        'Material that employees upload to the system (files, descriptions, comments) remains subject to the rules of the company in which it was created.',
        'Google Drive, Nextcloud and other third-party service names belong to their owners and are used only to identify integrations.',
        'Installed version: {version}.',
      ],
      am: [
        '© {year} Smart Tech LLC։ Բոլոր իրավունքները պաշտպանված են։',
        'Smart Tech PM ծրագրային ապահովումը, դրա սկզբնական կոդը, ինտերֆեյսը, լոգոն և փաստաթղթերը պատկանում են Smart Tech LLC-ին։ Դրանց պատճենումը, տարածումը և փոփոխումը առանց իրավատիրոջ թույլտվության չի թույլատրվում։',
        'Աշխատակիցների կողմից համակարգ վերբեռնված նյութերը (ֆայլեր, նկարագրություններ, մեկնաբանություններ) մնում են այն ընկերության կանոնների ներքո, որտեղ ստեղծվել են։',
        'Google Drive, Nextcloud և այլ արտաքին ծառայությունների անվանումները պատկանում են իրենց սեփականատերերին և օգտագործվում են միայն ինտեգրումները նշելու համար։',
        'Տեղադրված տարբերակը՝ {version}։',
      ],
    },
  };

  // Section (view base or "base/arg") → help topic for the contextual «?» button.
  const CONTEXT = {
    dashboard: 'start', projects: 'projects', project: 'projects', board: 'tasks', mine: 'tasks', archive: 'tasks',
    worklogs: 'worklogs', files: 'files', chat: 'nextcloud', team: 'start', settings: 'settings',
    'settings/security': 'security', 'settings/notifications': 'notifications', 'settings/integrations': 'google-drive',
    admin: 'admin', users: 'admin', storage: 'admin', security: 'admin', system: 'admin', setup: 'admin',
    discussions: 'discussions',
  };

  function blocksHtml(blocks, vars = {}) {
    let html = '';
    let list = [];
    const flush = () => { if (list.length) { html += `<ul>${list.map(li => `<li>${li}</li>`).join('')}</ul>`; list = []; } };
    for (const raw of blocks) {
      const text = esc(String(raw).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)));
      if (raw.startsWith('- ')) { list.push(text.slice(2)); continue; }
      flush();
      if (raw.startsWith('## ')) html += `<h3>${text.slice(3)}</h3>`;
      else html += `<p>${text}</p>`;
    }
    flush();
    return html;
  }

  const audienceLabel = a => pick(a === 'admin' ? UI.forAdmins : a === 'manager' ? UI.forManagers : UI.forAll);
  const topicText = t => `${pick(t.title)} ${(t.body[lang()] || t.body.ru).join(' ')}`.toLowerCase();

  /**
   * Help Center markup. canSeeAdmin hides administrator topics from users who have no admin area.
   * Returns { html, bind(root, { onOpen }) } so app.js can wire search and topic links.
   */
  function renderHelp({ topic = '', query = '', canSeeAdmin = false } = {}) {
    const visible = HELP.filter(t => t.audience !== 'admin' || canSeeAdmin);
    const current = visible.find(t => t.id === topic);
    if (current) {
      const related = (current.related || []).map(id => visible.find(t => t.id === id)).filter(Boolean);
      return `<div class="help-wrap" data-no-translate>
        <button type="button" class="link help-back" data-help-topic="">${esc(pick(UI.back))}</button>
        <article class="panel help-article">
          <div class="help-kicker">${esc(audienceLabel(current.audience))}</div>
          <h2>${esc(pick(current.title))}</h2>
          ${blocksHtml(current.body[lang()] || current.body.ru)}
          ${related.length ? `<div class="help-related"><h3>${esc(pick(UI.related))}</h3>${related.map(t => `<button type="button" class="chip" data-help-topic="${esc(t.id)}">${esc(pick(t.title))}</button>`).join('')}</div>` : ''}
        </article>
      </div>`;
    }
    const q = String(query || '').trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    const hits = words.length ? visible.filter(t => words.every(w => topicText(t).includes(w))) : visible;
    const groups = ['all', 'manager', 'admin'].map(a => [a, hits.filter(t => t.audience === a)]).filter(([, l]) => l.length);
    const card = t => {
      const first = (t.body[lang()] || t.body.ru).find(b => !b.startsWith('## ') && !b.startsWith('- ')) || '';
      return `<button type="button" class="help-card" data-help-topic="${esc(t.id)}"><b>${esc(pick(t.title))}</b><span>${esc(first.length > 150 ? first.slice(0, 147) + '…' : first)}</span></button>`;
    };
    return `<div class="help-wrap" data-no-translate>
      <div class="help-search"><input type="search" id="helpSearch" placeholder="${esc(pick(UI.search))}" aria-label="${esc(pick(UI.search))}" value="${esc(query)}" autocomplete="off"></div>
      ${groups.length ? groups.map(([a, l]) => `<section class="help-group"><h2>${esc(audienceLabel(a))}</h2><div class="help-grid">${l.map(card).join('')}</div></section>`).join('')
        : `<div class="panel empty">${esc(pick(UI.noResults))}</div>`}
      <section class="help-group"><div class="help-grid help-links">
        <button type="button" class="help-card" data-info-link="security-info"><b>${esc(pick(UI.security))}</b></button>
        <button type="button" class="help-card" data-info-link="legal/privacy"><b>${esc(pick(UI.privacy))}</b></button>
        <button type="button" class="help-card" data-info-link="legal/terms"><b>${esc(pick(UI.terms))}</b></button>
        <button type="button" class="help-card" data-info-link="legal/copyright"><b>${esc(pick(UI.copyright))}</b></button>
      </div></section>
    </div>`;
  }

  const fmtVer = raw => (window.SmartTechVersion?.format ? window.SmartTechVersion.format(raw) : String(raw ?? '').replace(/^v/i, ''));

  function securityHtml({ version = '' } = {}) {
    const v = fmtVer(version);
    return `<article class="panel help-article" data-no-translate>${blocksHtml(SECURITY[lang()] || SECURITY.ru)}
      <p class="sub">${esc(pick(UI.updated))}: ${esc(v || '—')}</p></article>`;
  }

  function legalHtml(kind, { version = '', year = new Date().getFullYear() } = {}) {
    const doc = LEGAL[kind];
    if (!doc) return '';
    const v = fmtVer(version);
    return `<article class="panel help-article" data-no-translate>${blocksHtml(doc[lang()] || doc.ru, { year, version: v || '—' })}
      ${kind !== 'copyright' ? `<p class="sub">${esc(pick(UI.updated))}: ${esc(v || '—')}</p>` : ''}</article>`;
  }

  function title(kind) {
    return pick({ help: UI.help, privacy: UI.privacy, terms: UI.terms, copyright: UI.copyright, security: UI.security }[kind]);
  }

  function footerHtml({ version = '' } = {}) {
    const year = new Date().getFullYear();
    const v = fmtVer(version);
    return `<div class="app-footer-inner" data-no-translate>
      <span>© ${year} ${esc(pick(UI.company))}. ${esc(pick(UI.rights))}</span>
      ${v ? `<span class="app-footer-ver">${esc(pick(UI.version))} ${esc(v)}</span>` : ''}
      <nav class="app-footer-links" aria-label="${esc(pick(UI.help))}">
        <button type="button" class="link" data-info-link="help">${esc(pick(UI.help))}</button>
        <button type="button" class="link" data-info-link="security-info">${esc(pick(UI.security))}</button>
        <button type="button" class="link" data-info-link="legal/privacy">${esc(pick(UI.privacy))}</button>
        <button type="button" class="link" data-info-link="legal/terms">${esc(pick(UI.terms))}</button>
        <button type="button" class="link" data-info-link="legal/copyright">${esc(pick(UI.copyright))}</button>
      </nav>
    </div>`;
  }

  function helpTopicFor(viewName) {
    const v = String(viewName || '');
    const [base, arg, sub] = v.split('/');
    if (base === 'project' && sub === 'discussions') return 'discussions';
    return CONTEXT[`${base}/${arg}`] || CONTEXT[base] || 'start';
  }

  window.SmartTechInfo = { renderHelp, securityHtml, legalHtml, footerHtml, helpTopicFor, title, ui: key => pick(UI[key]) };
})();
