'use strict';

(() => {
  const entries = [
    ['Smart Tech — Управление проектами', 'Smart Tech — Project Management', 'Smart Tech — Նախագծերի կառավարում'],
    ['Управление проектами и командой', 'Project and team management', 'Նախագծերի և թիմի կառավարում'],
    ['Управление проектами', 'Project management', 'Նախագծերի կառավարում'],
    ['Рабочее пространство', 'Workspace', 'Աշխատանքային տարածք'],
    ['Email', 'Email', 'Էլ․ փոստ'],
    ['Пароль', 'Password', 'Գաղտնաբառ'],
    ['Показать пароль', 'Show password', 'Ցուցադրել գաղտնաբառը'],
    ['Показать / скрыть пароль', 'Show / hide password', 'Ցուցադրել / թաքցնել գաղտնաբառը'],
    ['Код 2FA (TOTP или резервный код)', '2FA code (TOTP or recovery code)', '2FA կոդ (TOTP կամ պահուստային կոդ)'],
    ['Войти в систему', 'Sign in', 'Մուտք գործել'],
    ['Забыли пароль?', 'Forgot password?', 'Մոռացե՞լ եք գաղտնաբառը'],
    ['У меня есть код сброса из письма', 'I have a reset code from the email', 'Ունեմ նամակով ստացած վերակայման կոդ'],
    ['Сброс доступа Super Admin по Setup Token', 'Reset Super Admin access with Setup Token', 'Վերականգնել Super Admin-ի մուտքը Setup Token-ով'],
    ['Защищённый контур · Argon2id · CSRF · 2FA', 'Protected environment · Argon2id · CSRF · 2FA', 'Պաշտպանված միջավայր · Argon2id · CSRF · 2FA'],
    ['Первичная настройка администратора', 'Initial administrator setup', 'Ադմինիստրատորի սկզբնական կարգավորում'],
    ['Имя администратора', 'Administrator name', 'Ադմինիստրատորի անունը'],
    ['Супер Администратор', 'Super Administrator', 'Գլխավոր ադմինիստրատոր'],
    ['Пароль администратора (мин. 10 символов)', 'Administrator password (min. 10 characters)', 'Ադմինիստրատորի գաղտնաբառ (առնվազն 10 նիշ)'],
    ['Создать Super Admin и продолжить', 'Create Super Admin and continue', 'Ստեղծել Super Admin և շարունակել'],
    ['Вход в настройку по Setup Token', 'Setup sign-in with Setup Token', 'Մուտք կարգավորումների բաժին Setup Token-ով'],
    ['Восстановить доступ и войти', 'Restore access and sign in', 'Վերականգնել մուտքը և մուտք գործել'],
    ['Назад ко входу по паролю', 'Back to password sign-in', 'Վերադառնալ գաղտնաբառով մուտքին'],
    ['Обзор', 'Overview', 'Ակնարկ'],
    ['Проекты', 'Projects', 'Նախագծեր'],
    ['Доска задач', 'Task board', 'Առաջադրանքների տախտակ'],
    ['Мои задачи', 'My tasks', 'Իմ առաջադրանքները'],
    ['Учёт времени', 'Time tracking', 'Ժամանակի հաշվառում'],
    ['Учёт рабочего времени', 'Work time tracking', 'Աշխատաժամանակի հաշվառում'],
    ['Файлы', 'Files', 'Ֆայլեր'],
    ['Файлы и обмен', 'Files and sharing', 'Ֆայլեր և փոխանակում'],
    ['Команда', 'Team', 'Թիմ'],
    ['Хранилище', 'Storage', 'Պահոց'],
    ['Безопасность', 'Security', 'Անվտանգություն'],
    ['Настройка БД / ENV', 'DB / ENV setup', 'ՏԲ / ENV կարգավորում'],
    ['Обновления', 'Updates', 'Թարմացումներ'],
    ['Профиль и 2FA', 'Profile and 2FA', 'Պրոֆիլ և 2FA'],
    ['Сменить пароль', 'Change password', 'Փոխել գաղտնաբառը'],
    ['⬇ Зашифр. резервная копия', '⬇ Encrypted backup', '⬇ Կոդավորված պահուստային պատճեն'],
    ['Выйти', 'Sign out', 'Ելք'],
    ['Планирование', 'Planned', 'Պլանավորվում է'],
    ['В работе', 'In progress', 'Ընթացքում է'],
    ['Приостановлен', 'On hold', 'Կասեցված է'],
    ['Завершён', 'Completed', 'Ավարտված է'],
    ['К выполнению', 'To do', 'Կատարման ենթակա'],
    ['На проверке', 'In review', 'Ստուգման փուլում'],
    ['Готово', 'Done', 'Պատրաստ է'],
    ['Низкий', 'Low', 'Ցածր'],
    ['Средний', 'Medium', 'Միջին'],
    ['Высокий', 'High', 'Բարձր'],
    ['Критичный', 'Critical', 'Կրիտիկական'],
    ['Супер-администратор', 'Super Administrator', 'Գլխավոր ադմինիստրատոր'],
    ['Администратор', 'Administrator', 'Ադմինիստրատոր'],
    ['HR-менеджер', 'HR Manager', 'HR կառավարիչ'],
    ['Менеджер', 'Manager', 'Կառավարիչ'],
    ['Сотрудник', 'Employee', 'Աշխատակից'],
    ['Активен', 'Active', 'Ակտիվ'],
    ['В отпуске', 'On leave', 'Արձակուրդում է'],
    ['Уволен', 'Terminated', 'Աշխատանքից ազատված է'],
    ['Доступных проектов', 'Available projects', 'Հասանելի նախագծեր'],
    ['Активных проектов', 'Active projects', 'Ակտիվ նախագծեր'],
    ['Открытых задач', 'Open tasks', 'Բաց առաջադրանքներ'],
    ['Просрочено', 'Overdue', 'Ժամկետանց'],
    ['Задач выполнено', 'Tasks completed', 'Կատարված առաջադրանքներ'],
    ['Проект', 'Project', 'Նախագիծ'],
    ['Статус', 'Status', 'Կարգավիճակ'],
    ['Руководитель', 'Owner', 'Պատասխանատու'],
    ['Дедлайн', 'Deadline', 'Վերջնաժամկետ'],
    ['Прогресс', 'Progress', 'Առաջընթաց'],
    ['Проектов пока нет', 'No projects yet', 'Նախագծեր դեռ չկան'],
    ['Ближайшие сроки', 'Upcoming deadlines', 'Մոտակա վերջնաժամկետներ'],
    ['Нет открытых задач со сроками', 'No open tasks with deadlines', 'Բաց առաջադրանքներ՝ վերջնաժամկետով, չկան'],
    ['Загрузка команды', 'Team workload', 'Թիմի ծանրաբեռնվածություն'],
    ['Открыто', 'Open', 'Բաց'],
    ['Часы (оценка)', 'Hours (estimate)', 'Ժամեր (գնահատում)'],
    ['Нет сотрудников', 'No employees', 'Աշխատակիցներ չկան'],
    ['Приоритет', 'Priority', 'Առաջնահերթություն'],
    ['Сроки', 'Dates', 'Ժամկետներ'],
    ['Бюджет', 'Budget', 'Բյուջե'],
    ['Задачи', 'Tasks', 'Առաջադրանքներ'],
    ['Изменить', 'Edit', 'Խմբագրել'],
    ['Открыть', 'Open', 'Բացել'],
    ['Поиск по названию или клиенту', 'Search by name or client', 'Որոնել ըստ անվանման կամ հաճախորդի'],
    ['Все статусы', 'All statuses', 'Բոլոր կարգավիճակները'],
    ['Проекты не найдены', 'No projects found', 'Նախագծեր չեն գտնվել'],
    ['Изменить проект', 'Edit project', 'Խմբագրել նախագիծը'],
    ['🗂 На доске', '🗂 Open board', '🗂 Բացել տախտակը'],
    ['+ Задача в проект', '+ Project task', '+ Առաջադրանք նախագծում'],
    ['Исполнитель', 'Assignee', 'Կատարող'],
    ['Соисполнители', 'Co-assignees', 'Համակատարողներ'],
    ['Наблюдатели', 'Watchers', 'Դիտորդներ'],
    ['Срок', 'Due date', 'Վերջնաժամկետ'],
    ['Оценка', 'Estimate', 'Գնահատում'],
    ['В проекте пока нет задач.', 'There are no tasks in this project yet.', 'Այս նախագծում դեռ առաջադրանքներ չկան։'],
    ['Все проекты', 'All projects', 'Բոլոր նախագծերը'],
    ['Все участники', 'All participants', 'Բոլոր մասնակիցները'],
    ['Поиск задач', 'Search tasks', 'Որոնել առաջադրանքներ'],
    ['Перетащите задачу сюда', 'Drag a task here', 'Քաշեք առաջադրանքը այստեղ'],
    ['Исполнитель: ', 'Assignee: ', 'Կատարող՝ '],
    ['не назначен', 'unassigned', 'նշանակված չէ'],
    ['Задач нет', 'No tasks', 'Առաջադրանքներ չկան'],
    ['Участвую', 'I participate', 'Մասնակցում եմ'],
    ['Моя роль', 'My role', 'Իմ դերը'],
    ['Наблюдатель не может менять статус', 'Watchers cannot change the status', 'Դիտորդները չեն կարող փոխել կարգավիճակը'],
    ['Статус обновлён', 'Status updated', 'Կարգավիճակը թարմացվեց'],
    ['Должность', 'Job title', 'Պաշտոն'],
    ['Права', 'Role', 'Դեր'],
    ['Ведёт проектов', 'Projects owned', 'Նախագծերի ղեկավարում'],
    ['Выполнено', 'Completed', 'Կատարված է'],
    ['(отключён)', '(disabled)', '(անջատված)'],
    ['HR-профиль', 'HR profile', 'HR պրոֆիլ'],
    ['Безопасность и резервные копии', 'Security and backups', 'Անվտանգություն և պահուստային պատճեններ'],
    ['Создать и проверить backup', 'Create and verify backup', 'Ստեղծել և ստուգել պահուստային պատճենը'],
    ['⬇ Скачать зашифр. копию', '⬇ Download encrypted backup', '⬇ Ներբեռնել կոդավորված պատճենը'],
    ['Состояние системы (Super Admin)', 'System status (Super Admin)', 'Համակարգի կարգավիճակ (Super Admin)'],
    ['БД вне кода', 'Database outside code folder', 'ՏԲ-ն կոդի պանակից դուրս է'],
    ['Внутри папки кода (dev)', 'Inside code folder (dev)', 'Կոդի պանակի ներսում (dev)'],
    ['Зашифрованные резервные копии', 'Encrypted backups', 'Կոդավորված պահուստային պատճեններ'],
    ['Резервных копий пока нет', 'No backups yet', 'Պահուստային պատճեններ դեռ չկան'],
    ['Проверить целостность', 'Verify integrity', 'Ստուգել ամբողջականությունը'],
    ['Журнал аудита безопасности', 'Security audit log', 'Անվտանգության աուդիտի մատյան'],
    ['Событие', 'Event', 'Իրադարձություն'],
    ['Пользователь', 'User', 'Օգտատեր'],
    ['Цель', 'Target', 'Թիրախ'],
    ['Папка', 'Folder', 'Պանակ'],
    ['Корзина', 'Trash', 'Աղբարկղ'],
    ['Активные файлы', 'Active files', 'Ակտիվ ֆայլեր'],
    ['Загрузка файлов…', 'Loading files…', 'Ֆայլերը բեռնվում են…'],
    ['Моё дисковое пространство', 'My disk space', 'Իմ սկավառակի տարածքը'],
    ['Использовано из ', 'Used of ', 'Օգտագործված՝ '],
    ['Свободно (', 'Available (', 'Հասանելի է ('],
    ['Загружено сегодня / ', 'Uploaded today / ', 'Այսօր վերբեռնված / '],
    ['Скачано сегодня / ', 'Downloaded today / ', 'Այսօր ներբեռնված / '],
    ['Макс. размер файла: ', 'Max file size: ', 'Ֆայլի առավելագույն չափը՝ '],
    [' · Разрешённые типы: ', ' · Allowed types: ', ' · Թույլատրված տեսակները՝ '],
    ['Загрузить файл', 'Upload file', 'Վերբեռնել ֆայլ'],
    ['Корневая папка', 'Root folder', 'Արմատային պանակ'],
    ['Без привязки к задаче', 'No task linked', 'Առանց առաջադրանքի կապի'],
    ['Загрузить', 'Upload', 'Վերբեռնել'],
    ['Мои файлы', 'My files', 'Իմ ֆայլերը'],
    ['Все папки', 'All folders', 'Բոլոր պանակները'],
    ['Только корень', 'Root only', 'Միայն արմատային պանակը'],
    ['Удалить выбранную папку', 'Delete selected folder', 'Ջնջել ընտրված պանակը'],
    ['Размер', 'Size', 'Չափը'],
    ['Папка / Задача', 'Folder / Task', 'Պանակ / Առաջադրանք'],
    ['Доступ', 'Access', 'Հասանելիություն'],
    ['Дата', 'Date', 'Ամսաթիվ'],
    ['Личный', 'Private', 'Անձնական'],
    ['Скачать', 'Download', 'Ներբեռնել'],
    ['Передать', 'Share', 'Կիսվել'],
    ['Восстановить', 'Restore', 'Վերականգնել'],
    ['Удалить навсегда', 'Delete permanently', 'Ջնջել ընդմիշտ'],
    ['В корзину', 'Move to trash', 'Տեղափոխել աղբարկղ'],
    ['Файлов нет', 'No files', 'Ֆայլեր չկան'],
    ['Переданные мне файлы', 'Files shared with me', 'Ինձ հետ կիսված ֆայլեր'],
    ['Отправитель', 'Sender', 'Ուղարկող'],
    ['Права', 'Permission', 'Թույլտվություն'],
    ['Комментарий', 'Comment', 'Մեկնաբանություն'],
    ['Вам пока не передавали файлы', 'No files have been shared with you yet', 'Ձեզ հետ դեռ ֆայլեր չեն կիսվել'],
    ['Новая папка', 'New folder', 'Նոր պանակ'],
    ['Название папки', 'Folder name', 'Պանակի անունը'],
    ['Внутри папки', 'Inside folder', 'Պանակի ներսում'],
    ['Корень', 'Root', 'Արմատ'],
    ['Удалить папку (файлы внутри будут перенесены в корзину)?', 'Delete folder (files inside will be moved to trash)?', 'Ջնջե՞լ պանակը (ներսի ֆայլերը կտեղափոխվեն աղբարկղ)։'],
    ['Папка удалена', 'Folder deleted', 'Պանակը ջնջվեց'],
    ['Выберите файл', 'Select a file', 'Ընտրեք ֆայլը'],
    ['Файл успешно загружен', 'File uploaded successfully', 'Ֆայլը հաջողությամբ վերբեռնվեց'],
    ['Зашифрованная резервная копия скачана', 'Encrypted backup downloaded', 'Կոդավորված պահուստային պատճենը ներբեռնվեց'],
    ['Управление хранилищем', 'Storage management', 'Պահոցի կառավարում'],
    ['Загрузка статистики хранилища…', 'Loading storage statistics…', 'Պահոցի վիճակագրությունը բեռնվում է…'],
    ['Состояние диска хостинга (', 'Hosting disk status (', 'Հոսթինգի սկավառակի վիճակը ('],
    ['Всего места (', 'Total space (', 'Ընդհանուր տարածք ('],
    ['Занято (', 'Used (', 'Օգտագործված ('],
    ['Доступно (', 'Available (', 'Հասանելի է ('],
    ['Всего файлов (', 'Total files (', 'Ընդհանուր ֆայլեր ('],
    ['База данных', 'Database', 'Տվյալների բազա'],
    ['Резервные копии', 'Backups', 'Պահուստային պատճեններ'],
    ['Временные файлы', 'Temporary files', 'Ժամանակավոր ֆայլեր'],
    ['Использование пространства по сотрудникам', 'Storage usage by employee', 'Պահոցի օգտագործումն ըստ աշխատակիցների'],
    ['Использовано', 'Used', 'Օգտագործված'],
    ['Лимит', 'Limit', 'Սահմանաչափ'],
    ['Занято %', 'Used %', 'Օգտագործված %'],
    ['Квота', 'Quota', 'Քվոտա'],
    ['Сотрудников', 'Employees', 'Աշխատակիցներ'],
    ['Записать часы', 'Log hours', 'Գրանցել ժամերը'],
    ['Всего учтено', 'Total tracked', 'Ընդհանուր հաշվառված'],
    ['Оплачиваемых (Billable)', 'Billable', 'Վճարովի (Billable)'],
    ['Мои часы', 'My hours', 'Իմ ժամերը'],
    ['Записей', 'Entries', 'Գրառումներ'],
    ['Журнал рабочего времени', 'Work time log', 'Աշխատաժամանակի մատյան'],
    ['Описание', 'Description', 'Նկարագրություն'],
    ['Записей рабочего времени пока нет', 'No work time entries yet', 'Աշխատաժամանակի գրառումներ դեռ չկան'],
    ['Задача (необязательно)', 'Task (optional)', 'Առաջադրանք (ըստ ցանկության)'],
    ['Часы (0.1 - 24)', 'Hours (0.1–24)', 'Ժամեր (0.1–24)'],
    ['Оплачиваемое время', 'Billable time', 'Վճարովի ժամանակ'],
    ['Описание выполненной работы', 'Work description', 'Կատարված աշխատանքի նկարագրություն'],
    ['Восстановление пароля', 'Password recovery', 'Գաղտնաբառի վերականգնում'],
    ['Email учётной записи', 'Account email', 'Հաշվի էլ․ փոստ'],
    ['Установка нового пароля', 'Set a new password', 'Սահմանել նոր գաղտնաբառ'],
    ['Одноразовый код сброса из письма', 'One-time reset code from email', 'Նամակի մեկանգամյա վերակայման կոդը'],
    ['Новый пароль', 'New password', 'Նոր գաղտնաբառ'],
    ['Повторите новый пароль', 'Repeat new password', 'Կրկնել նոր գաղտնաբառը'],
    ['Минимум 10 символов и 3 категории (заглавные, строчные, цифры, спецсимволы).', 'At least 10 characters and 3 categories (uppercase, lowercase, digits, symbols).', 'Առնվազն 10 նիշ և 3 տեսակ (մեծատառեր, փոքրատառեր, թվեր, հատուկ նիշեր)։'],
    ['Минимум 10 символов и 3 категории (заглавные, строчные, цифры, спецсимволы)', 'At least 10 characters and 3 categories (uppercase, lowercase, digits, symbols)', 'Առնվազն 10 նիշ և 3 տեսակ (մեծատառեր, փոքրատառեր, թվեր, հատուկ նիշեր)'],
    ['Пароли не совпадают', 'Passwords do not match', 'Գաղտնաբառերը չեն համընկնում'],
    ['Новые пароли не совпадают', 'The new passwords do not match', 'Նոր գաղտնաբառերը չեն համընկնում'],
    ['Текущий пароль', 'Current password', 'Ընթացիկ գաղտնաբառ'],
    ['Текущий код 2FA', 'Current 2FA code', 'Ընթացիկ 2FA կոդը'],
    ['Продолжить', 'Continue', 'Շարունակել'],
    ['Создать новый ключ', 'Create a new key', 'Ստեղծել նոր բանալի'],
    ['Подтвердить', 'Confirm', 'Հաստատել'],
    ['Закрыть', 'Close', 'Փակել'],
    ['Отмена', 'Cancel', 'Չեղարկել'],
    ['Сохранить', 'Save', 'Պահպանել'],
    ['Удалить', 'Delete', 'Ջնջել'],
    ['Сохранено', 'Saved', 'Պահպանվեց'],
    ['Удалено', 'Deleted', 'Ջնջվեց'],
    ['Сохранено', 'Saved', 'Պահպանվեց'],
    ['Удалить без возможности восстановления?', 'Delete permanently?', 'Ջնջե՞լ անդառնալիորեն։'],
    ['Заполните поле «', 'Fill in the field “', 'Լրացրեք «'],
    ['Смена пароля', 'Change password', 'Գաղտնաբառի փոփոխություն'],
    ['Требуется смена временного пароля', 'Temporary password change required', 'Պահանջվում է ժամանակավոր գաղտնաբառի փոփոխություն'],
    ['Код подтверждения', 'Verification code', 'Հաստատման կոդ'],
    ['Сессия истекла, войдите снова', 'Session expired. Please sign in again.', 'Սեսիայի ժամկետն ավարտվել է։ Կրկին մուտք գործեք։'],
    ['Ошибка', 'Error', 'Սխալ'],
    ['Создать и проверить', 'Create and verify', 'Ստեղծել և ստուգել'],
    ['Локальный вход Super Admin, безопасность и обновления через ', 'Local Super Admin sign-in, security, and updates through ', 'Super Admin-ի տեղային մուտքը, անվտանգությունն ու թարմացումները՝ '],
    ['Настройки и .env сохранены', 'Settings and .env saved', 'Կարգավորումներն ու .env-ը պահպանվեցին'],
    ['Подключение успешно проверено', 'Connection test successful', 'Կապը հաջողությամբ ստուգվեց'],
    ['Перемещено в корзину', 'Moved to trash', 'Տեղափոխվեց աղբարկղ'],
    ['Удалено навсегда', 'Deleted permanently', 'Ջնջվեց ընդմիշտ'],
    ['Активен ', 'Active ', 'Ակտիվ է '],
    ['Сброс доступа по Setup Token', 'Reset access with Setup Token', 'Վերականգնել մուտքը Setup Token-ով'],
    ['Language', 'Language', 'Լեզու', 'Язык'],
    ['Preferences', 'Preferences', 'Նախընտրանքներ', 'Настройки'],
    ['🌙 Night', '🌙 Night', '🌙 Գիշեր', '🌙 Ночь'],
    ['☀ Day', '☀ Day', '☀ Ցերեկ', '☀ День'],
    ['Switch to day mode', 'Switch to day mode', 'Անցնել ցերեկային ռեժիմի', 'Включить дневной режим'],
    ['Switch to night mode', 'Switch to night mode', 'Անցնել գիշերային ռեժիմի', 'Включить ночной режим'],
    ['Բ', 'B', 'Բ'],
    ['КБ', 'KB', 'ԿԲ'],
    ['МБ', 'MB', 'ՄԲ'],
    ['ГБ', 'GB', 'ԳԲ'],
    ['📊 Обзор', '📊 Overview', '📊 Ակնարկ'],
    ['📁 Проекты', '📁 Projects', '📁 Նախագծեր'],
    ['🗂 Доска задач', '🗂 Task board', '🗂 Առաջադրանքների տախտակ'],
    ['✅ Мои задачи', '✅ My tasks', '✅ Իմ առաջադրանքները'],
    ['⏱ Учёт времени', '⏱ Time tracking', '⏱ Ժամանակի հաշվառում'],
    ['📂 Файлы', '📂 Files', '📂 Ֆայլեր'],
    ['👥 Команда', '👥 Team', '👥 Թիմ'],
    ['💾 Хранилище', '💾 Storage', '💾 Պահոց'],
    ['🛡 Безопасность', '🛡 Security', '🛡 Անվտանգություն'],
    ['🛠 Настройка БД / ENV', '🛠 DB / ENV setup', '🛠 ՏԲ / ENV կարգավորում'],
    ['⚙ Обновления', '⚙ Updates', '⚙ Թարմացումներ'],
    ['Настройка доступа по Setup Token', 'Setup Token access recovery', 'Մուտքի վերականգնում Setup Token-ով'],
    ['Одноразовый токен сервера', 'One-time server token', 'Սերվերի մեկանգամյա թոքեն'],
    ['Скопируйте из shared/.setup-token', 'Copy from shared/.setup-token', 'Պատճենեք shared/.setup-token-ից'],
    ['Email Super Admin (оставьте или уточните)', 'Super Admin email (keep or update)', 'Super Admin-ի էլ․ փոստը (թողնել կամ փոխել)'],
    ['Новый пароль Super Admin (мин. 10 символов)', 'New Super Admin password (min. 10 characters)', 'Super Admin-ի նոր գաղտնաբառը (առնվազն 10 նիշ)'],
    ['Файл shared/.env ещё не настроен. Введите одноразовый Setup Token из shared/.setup-token (или консоли сервера) и создайте Super Admin для перехода к настройке БД.', 'The shared/.env file is not configured. Enter the one-time Setup Token from shared/.setup-token (or the server console) and create a Super Admin to continue to database setup.', 'shared/.env ֆայլը կարգավորված չէ։ Մուտքագրեք shared/.setup-token-ի (կամ սերվերի վահանակի) մեկանգամյա Setup Token-ը և ստեղծեք Super Admin՝ ՏԲ կարգավորմանը անցնելու համար։'],
    ['Введите одноразовый Setup Token из файла shared/.setup-token на сервере, чтобы задать новый пароль Super Admin, снять возможную блокировку и открыть Dual DB Setup.', 'Enter the one-time Setup Token from shared/.setup-token on the server to set a new Super Admin password, clear any lockout, and open Dual DB Setup.', 'Մուտքագրեք սերվերի shared/.setup-token ֆայլի մեկանգամյա Setup Token-ը՝ Super Admin-ի նոր գաղտնաբառ սահմանելու, հնարավոր արգելափակումն անջատելու և Dual DB Setup-ը բացելու համար։'],
    ['Setup Mode: файл shared/.env требует настройки (). Войдите с учётной записью Super Admin (или нажмите «Сброс доступа по Setup Token» ниже).', 'Setup Mode: shared/.env requires configuration. Sign in as Super Admin (or select “Reset access with Setup Token” below).', 'Setup Mode․ shared/.env-ը կարգավորման կարիք ունի։ Մուտք գործեք Super Admin հաշվով (կամ ընտրեք «Վերականգնել մուտքը Setup Token-ով»)։'],
    ['Требуется двухфакторная аутентификация', 'Two-factor authentication required', 'Պահանջվում է երկփուլ նույնականացում'],
    ['Для вашей роли 2FA обязательна. Пока она не настроена, доступ к данным закрыт. Сессия ограничена 15 минутами.', '2FA is required for your role. Data access is disabled until it is configured. The session is limited to 15 minutes.', 'Ձեր դերի համար 2FA-ն պարտադիր է։ Մինչև կարգավորելը տվյալների հասանելիությունն անջատված է։ Սեսիայի տևողությունը սահմանափակված է 15 րոպեով։'],
    ['Перейти в систему', 'Continue to app', 'Անցնել համակարգ'],
    ['Добавьте ключ в приложение-аутентификатор (Google Authenticator, Microsoft Authenticator, Aegis…).', 'Add the key to an authenticator app (Google Authenticator, Microsoft Authenticator, Aegis…).', 'Ավելացրեք բանալին նույնականացման հավելվածում (Google Authenticator, Microsoft Authenticator, Aegis…)։'],
    ['Секрет: ', 'Secret: ', 'Գաղտնիք՝ '],
    ['Действителен до: ', 'Expires: ', 'Վավեր է մինչև՝ '],
    ['6-значный код из приложения', '6-digit code from the app', 'Հավելվածի 6-նիշ կոդը'],
    ['Сохраните резервные коды в надёжном месте — они показываются один раз:', 'Save the recovery codes in a safe place — they are shown only once:', 'Պահեք պահուստային կոդերը ապահով տեղում․ դրանք ցուցադրվում են միայն մեկ անգամ։'],
    ['Введите код подтверждения', 'Enter the verification code', 'Մուտքագրեք հաստատման կոդը'],
    ['Если адрес зарегистрирован, письмо отправлено', 'If the address is registered, an email has been sent', 'Եթե հասցեն գրանցված է, նամակն ուղարկվել է'],
    ['Восстановление пароля по email не настроено. Обратитесь к администратору или HR.', 'Email password recovery is not configured. Contact an administrator or HR.', 'Էլ․ փոստով գաղտնաբառի վերականգնումը կարգավորված չէ։ Կապվեք ադմինիստրատորի կամ HR-ի հետ։'],
    ['Пароль изменён. Все прежние сессии завершены — войдите с новым паролем', 'Password changed. All previous sessions have ended — sign in with your new password.', 'Գաղտնաբառը փոխվեց։ Նախորդ բոլոր սեսիաներն ավարտվել են․ մուտք գործեք նոր գաղտնաբառով։'],
    ['Email не настроен', 'Email is not configured', 'Էլ․ փոստը կարգավորված չէ'],
    ['Имя', 'Name', 'Անուն'],
    ['Клиент', 'Client', 'Հաճախորդ'],
    ['Активные проекты', 'Active projects', 'Ակտիվ նախագծեր'],
    ['Срок выполнения', 'Due date', 'Կատարման վերջնաժամկետ'],
    ['+ Задача', '+ Task', '+ Առաջադրանք'],
    ['+ Проект', '+ Project', '+ Նախագիծ'],
    ['+ Сотрудник', '+ Employee', '+ Աշխատակից'],
    ['+ Записать часы', '+ Log hours', '+ Գրանցել ժամերը'],
    ['Включить автопроверку обновлений (cPanel Cron)', 'Enable automatic update checks (cPanel Cron)', 'Միացնել թարմացումների ավտոմատ ստուգումը (cPanel Cron)'],
    ['Версии, Git и cPanel обновление', 'Versions, Git, and cPanel updates', 'Տարբերակներ, Git և cPanel թարմացումներ'],
    ['Проверить Git и релизы', 'Check Git and releases', 'Ստուգել Git-ը և թողարկումները'],
    ['Нажмите «Проверить»', 'Select “Check”', 'Սեղմեք «Ստուգել»'],
    ['Релиз актуален', 'Release is up to date', 'Թողարկումն արդիական է'],
    ['Доступно обновление v', 'Update available v', 'Հասանելի է թարմացում v'],
    ['Посмотреть журнал', 'View log', 'Դիտել մատյանը'],
    ['Создать копию', 'Create backup', 'Ստեղծել պահուստային պատճեն'],
    ['Откатить версию', 'Roll back version', 'Վերադարձնել նախորդ տարբերակին'],
    ['Самовосстановление', 'Self-recovery', 'Ինքնավերականգնում'],
    ['История операций', 'Operation history', 'Գործողությունների պատմություն'],
    ['Дата и время', 'Date and time', 'Ամսաթիվ և ժամ'],
    ['Инициатор', 'Initiator', 'Նախաձեռնող'],
    ['Результат', 'Result', 'Արդյունք'],
    ['Только SQLite', 'SQLite only', 'Միայն SQLite'],
    ['Подключена', 'Connected', 'Միացված է'],
    ['Недоступна', 'Unavailable', 'Անհասանելի է'],
    ['Инициализирована', 'Initialized', 'Նախնականացված է'],
    ['Ожидает настройки', 'Waiting for setup', 'Սպասում է կարգավորմանը'],
    ['Нет', 'No', 'Ոչ'],
    ['Да', 'Yes', 'Այո'],
    ['Dual Database: SQLite (система/авторизация) + MySQL/MariaDB (рабочие данные)', 'Dual Database: SQLite (system/authentication) + MySQL/MariaDB (workspace data)', 'Dual Database․ SQLite (համակարգ/նույնականացում) + MySQL/MariaDB (աշխատանքային տվյալներ)'],
    ['Только SQLite (без подключения MySQL)', 'SQLite only (without MySQL connection)', 'Միայն SQLite (առանց MySQL կապի)'],
    ['Путь к системной БД SQLite (DB_PATH) *', 'System SQLite database path (DB_PATH) *', 'Համակարգային SQLite ՏԲ-ի ուղին (DB_PATH) *'],
    ['Ключи шифрования (.env — отдельно от баз данных)', 'Encryption keys (.env — separate from databases)', 'Կոդավորման բանալիներ (.env — առանձին ՏԲ-ներից)'],
    ['Загрузка параметров системы и баз данных…', 'Loading system and database settings…', 'Համակարգի և ՏԲ կարգավորումները բեռնվում են…'],
    ['Доступно ', 'Available ', 'Հասանելի է '],
    ['Наблюдатели: ', 'Watchers: ', 'Դիտորդներ՝ '],
    ['Только просмотр в списке', 'View only in list', 'Միայն դիտում ցանկում'],
    ['Нет доступных сотрудников для передачи', 'No employees available to share with', 'Կիսվելու համար հասանելի աշխատակիցներ չկան'],
    ['Скачивание', 'Download', 'Ներբեռնում'],
    ['Просмотр', 'View', 'Դիտում'],
    ['Восстановлено', 'Restored', 'Վերականգնվեց'],
    ['Восстановление', 'Recovery', 'Վերականգնում'],
    ['Создать папку', 'Create folder', 'Ստեղծել պանակ'],
    ['Название', 'Name', 'Անվանում'],
    ['Редактировать проект', 'Edit project', 'Խմբագրել նախագիծը'],
    ['Новый проект', 'New project', 'Նոր նախագիծ'],
    ['Начало', 'Start date', 'Սկիզբ'],
    ['Дедлайн', 'Deadline', 'Վերջնաժամկետ'],
    ['Бюджет, $', 'Budget, $', 'Բյուջե, $'],
    ['Задача', 'Task', 'Առաջադրանք'],
    ['Задача (только просмотр)', 'Task (read only)', 'Առաջադրանք (միայն դիտում)'],
    ['Новая задача', 'New task', 'Նոր առաջադրանք'],
    ['Исполнитель (ответственный)', 'Assignee (responsible)', 'Կատարող (պատասխանատու)'],
    ['Оценка, ч', 'Estimate, hours', 'Գնահատում, ժամ'],
    ['Соисполнители — помогают и могут менять задачу', 'Co-assignees — help with and can edit the task', 'Համակատարողներ — օգնում են և կարող են խմբագրել առաջադրանքը'],
    ['Наблюдатели — видят ход работы и комментируют', 'Watchers — can follow progress and comment', 'Դիտորդներ — հետևում են աշխատանքին և մեկնաբանում'],
    ['Создал(а): ', 'Created by: ', 'Ստեղծել է՝ '],
    ['Файлы задачи', 'Task files', 'Առաջադրանքի ֆայլեր'],
    ['Загрузка…', 'Loading…', 'Բեռնվում է…'],
    ['Прикрепить файл', 'Attach file', 'Կցել ֆայլ'],
    ['Прикреплённых файлов нет', 'No attached files', 'Կցված ֆայլեր չկան'],
    ['Файл прикреплён', 'File attached', 'Ֆայլը կցվեց'],
    ['Написать комментарий…', 'Write a comment…', 'Գրել մեկնաբանություն…'],
    ['Отправить', 'Send', 'Ուղարկել'],
    ['удалить', 'delete', 'ջնջել'],
    ['Комментариев пока нет', 'No comments yet', 'Մեկնաբանություններ դեռ չկան'],
    ['Редактировать сотрудника', 'Edit employee', 'Խմբագրել աշխատակցին'],
    ['Новый сотрудник', 'New employee', 'Նոր աշխատակից'],
    ['Имя и фамилия', 'Full name', 'Անուն և ազգանուն'],
    ['Email (логин)', 'Email (login)', 'Էլ․ փոստ (մուտքանուն)'],
    ['Отключён', 'Disabled', 'Անջատված է'],
    ['Оставьте пустым, чтобы не менять. Минимум 10 символов и 3 категории.', 'Leave blank to keep unchanged. At least 10 characters and 3 character types.', 'Թողեք դատարկ՝ չփոխելու համար։ Առնվազն 10 նիշ և 3 տեսակի նիշ։'],
    ['Минимум 10 символов и 3 категории. При первом входе потребуется смена пароля.', 'At least 10 characters and 3 character types. A password change is required at first sign-in.', 'Առնվազն 10 նիշ և 3 տեսակի նիշ։ Առաջին մուտքի ժամանակ կպահանջվի գաղտնաբառի փոփոխություն։'],
    ['Разблокировать вход', 'Unlock sign-in', 'Ապաբացել մուտքը'],
    ['Отправить письмо для сброса пароля', 'Send password reset email', 'Ուղարկել գաղտնաբառի վերակայման նամակ'],
    ['Завершить все сессии', 'End all sessions', 'Ավարտել բոլոր սեսիաները'],
    ['Сбросить 2FA', 'Reset 2FA', 'Վերակայել 2FA-ն'],
    ['Блокировка снята', 'Account unlocked', 'Հաշիվն ապաբացվեց'],
    ['Письмо со ссылкой для сброса отправлено на ', 'Password reset link sent to ', 'Գաղտնաբառի վերակայման հղումն ուղարկվել է՝ '],
    ['Ссылка действительна до ', 'Link expires: ', 'Հղման ժամկետն ավարտվում է՝ '],
    ['2FA сброшена, сессии завершены', '2FA reset; sessions ended', '2FA-ն վերակայվեց, սեսիաներն ավարտվեցին'],
    ['Отдел', 'Department', 'Բաժին'],
    ['Дата найма', 'Hire date', 'Աշխատանքի ընդունման ամսաթիվ'],
    ['Телефон (зашифр.)', 'Phone (encrypted)', 'Հեռախոս (կոդավորված)'],
    ['Адрес (зашифр.)', 'Address (encrypted)', 'Հասցե (կոդավորված)'],
    ['Паспорт / ID (зашифр.)', 'Passport / ID (encrypted)', 'Անձնագիր / ID (կոդավորված)'],
    ['Экстренный контакт (зашифр.)', 'Emergency contact (encrypted)', 'Արտակարգ կապ (կոդավորված)'],
    ['Оклад (зашифр.)', 'Salary (encrypted)', 'Աշխատավարձ (կոդավորված)'],
    ['HR-заметки (зашифр.)', 'HR notes (encrypted)', 'HR նշումներ (կոդավորված)'],
    ['Документы сотрудника (зашифрованы)', 'Employee documents (encrypted)', 'Աշխատակցի փաստաթղթերը (կոդավորված)'],
    ['Загрузить HR-документ', 'Upload HR document', 'Վերբեռնել HR փաստաթուղթ'],
    ['Документов нет', 'No documents', 'Փաստաթղթեր չկան'],
    ['Документ зашифрован и загружен', 'Document encrypted and uploaded', 'Փաստաթուղթը կոդավորվեց և վերբեռնվեց'],
    ['Мой профиль, 2FA и активные сессии', 'My profile, 2FA, and active sessions', 'Իմ պրոֆիլը, 2FA-ն և ակտիվ սեսիաները'],
    ['Личный телефон', 'Personal phone', 'Անձնական հեռախոս'],
    ['Экстренный контакт', 'Emergency contact', 'Արտակարգ կապ'],
    ['Адрес проживания', 'Home address', 'Բնակության հասցե'],
    ['Двухфакторная аутентификация (2FA / TOTP): ', 'Two-factor authentication (2FA / TOTP): ', 'Երկփուլ նույնականացում (2FA / TOTP)՝ '],
    ['Включена', 'Enabled', 'Միացված է'],
    ['Выключена', 'Disabled', 'Անջատված է'],
    ['Заменить устройство 2FA', 'Replace 2FA device', 'Փոխել 2FA սարքը'],
    ['Отключить 2FA', 'Disable 2FA', 'Անջատել 2FA-ն'],
    ['Настроить 2FA (TOTP)', 'Set up 2FA (TOTP)', 'Կարգավորել 2FA-ն (TOTP)'],
    ['Активные сессии', 'Active sessions', 'Ակտիվ սեսիաներ'],
    ['(текущая)', '(current)', '(ընթացիկ)'],
    ['завершить', 'end', 'ավարտել'],
    ['Выйти со всех устройств', 'Sign out from all devices', 'Դուրս գալ բոլոր սարքերից'],
    ['Подтвердить отключение', 'Confirm disable', 'Հաստատել անջատումը'],
    ['2FA отключена', '2FA disabled', '2FA-ն անջատվեց'],
    ['Сессия завершена', 'Session ended', 'Սեսիան ավարտվեց'],
    ['Сбросить 2FA для ', 'Reset 2FA for ', 'Վերակայե՞լ 2FA-ն՝ '],
    ['? Все сессии сотрудника будут завершены, при следующем входе 2FA придётся настроить заново.', '? All employee sessions will end; 2FA must be set up again at next sign-in.', '՞ Աշխատակցի բոլոր սեսիաները կավարտվեն, և հաջորդ մուտքի ժամանակ 2FA-ն պետք է կրկին կարգավորվի։'],
    ['Нет сотрудников', 'No employees', 'Աշխատակիցներ չկան'],
    ['— не назначено —', '— not assigned —', '— նշանակված չէ —'],
    ['Заполните поле', 'Fill in the field', 'Լրացրեք դաշտը'],
    ['Сначала создайте проект', 'Create a project first', 'Նախ ստեղծեք նախագիծ'],
    ['Пока нет проектов', 'No projects yet', 'Նախագծեր դեռ չկան'],
    ['Сохранить расписание', 'Save schedule', 'Պահպանել ժամանակացույցը'],
    ['Расписание автообновления сохранено', 'Auto-update schedule saved', 'Ավտոթարմացման ժամանակացույցը պահպանվեց'],
    ['Обновить через cPanel (Git + Релиз)', 'Update through cPanel (Git + Release)', 'Թարմացնել cPanel-ով (Git + թողարկում)'],
    ['Установить релиз', 'Install release', 'Տեղադրել թողարկումը'],
    ['Проверить Git и релизы', 'Check Git and releases', 'Ստուգել Git-ը և թողարկումները'],
    ['Автоматически устанавливать обновления в выбранное время', 'Automatically install updates at the selected time', 'Ավտոմատ տեղադրել թարմացումները ընտրված ժամին'],
    ['Синхронизировать Git cPanel при обновлении', 'Sync cPanel Git during updates', 'Թարմացման ժամանակ համաժամեցնել cPanel Git-ը'],
    ['Автоматическое самовосстановление при сбое / HTTP 500', 'Automatic recovery on failure / HTTP 500', 'Ավտոմատ վերականգնում խափանման / HTTP 500-ի դեպքում'],
    ['Интервал проверки (мин.)', 'Check interval (min.)', 'Ստուգման միջակայք (րոպե)'],
    ['Любой час', 'Any hour', 'Ցանկացած ժամ'],
    ['Срок доступа (дней, пусто = бессрочно)', 'Access duration (days, blank = unlimited)', 'Հասանելիության ժամկետ (օր, դատարկ = անժամկետ)'],
    ['Сотрудник', 'Employee', 'Աշխատակից'],
    ['Наблюдатель', 'Watcher', 'Դիտորդ'],
    ['Автор', 'Creator', 'Ստեղծող'],
    ['Соисполнитель', 'Co-assignee', 'Համակատարող'],
    ['Задача (необязательно)', 'Task (optional)', 'Առաջադրանք (ըստ ցանկության)'],
    ['Запись рабочего времени удалена?', 'Delete this work time entry?', 'Ջնջե՞լ աշխատաժամանակի այս գրառումը։'],
  ];

  const dictionaries = { en: Object.create(null), am: Object.create(null) };
  const russian = Object.create(null);
  for (const [source, english, armenian, russianValue] of entries) {
    dictionaries.en[source] = english;
    dictionaries.am[source] = armenian;
    if (russianValue) russian[source] = russianValue;
  }
  dictionaries.ru = russian;

  const supported = new Set(['en', 'am', 'ru']);
  const textSources = new WeakMap();
  const attributeSources = new WeakMap();
  const storedLanguage = localStorage.getItem('smarttech-language');
  let language = supported.has(storedLanguage) ? storedLanguage : 'ru';
  const storedTheme = localStorage.getItem('smarttech-theme');
  document.documentElement.dataset.theme = storedTheme === 'light' || storedTheme === 'dark'
    ? storedTheme
    : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

  function translate(value) {
    const direct = dictionaries[language]?.[value];
    if (direct) return direct;
    if (language === 'ru') return value;
    const missingField = /^Заполните поле «(.+)»$/.exec(value);
    if (missingField) return `${translate('Заполните поле')} “${translate(missingField[1])}”`;
    const statusError = /^Ошибка (\d+)$/.exec(value);
    if (statusError) return `${language === 'am' ? 'Սխալ' : 'Error'} ${statusError[1]}`;
    return value;
  }

  function localize(root) {
    if (!root) return;
    if (root.nodeType === Node.TEXT_NODE) {
      if (!textSources.has(root)) textSources.set(root, root.nodeValue);
      const original = textSources.get(root);
      const trimmed = original.trim();
      const translated = translate(trimmed);
      if (translated !== trimmed) root.nodeValue = original.replace(trimmed, translated);
      return;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return node.parentElement?.closest('script,style,[data-no-translate]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      if (!textSources.has(node)) textSources.set(node, node.nodeValue);
      const original = textSources.get(node);
      const trimmed = original.trim();
      const translated = translate(trimmed);
      if (translated !== trimmed) node.nodeValue = original.replace(trimmed, translated);
    }

    const elements = root.nodeType === Node.ELEMENT_NODE ? [root, ...root.querySelectorAll('*')] : [];
    for (const element of elements) {
      for (const attribute of ['placeholder', 'title', 'aria-label']) {
        if (!element.hasAttribute(attribute)) continue;
        let sources = attributeSources.get(element);
        if (!sources) {
          sources = Object.create(null);
          attributeSources.set(element, sources);
        }
        if (!(attribute in sources)) sources[attribute] = element.getAttribute(attribute);
        const original = sources[attribute];
        const translated = translate(original);
        if (translated !== original) element.setAttribute(attribute, translated);
      }
    }
  }

  function setLanguage(next) {
    if (!supported.has(next)) return;
    language = next;
    localStorage.setItem('smarttech-language', language);
    document.documentElement.lang = language === 'am' ? 'hy' : language;
    document.title = translate('Smart Tech — Управление проектами');
    localize(document.body);
    updateControls();
  }

  function currentTheme() {
    return document.documentElement.dataset.theme
      || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  }

  function updateControls() {
    const languageSelect = document.getElementById('languageSelect');
    if (languageSelect) {
      languageSelect.value = language;
      languageSelect.setAttribute('aria-label', translate('Language'));
    }
    const preferences = document.getElementById('preferences');
    if (preferences) preferences.setAttribute('aria-label', translate('Preferences'));
    const themeButton = document.getElementById('themeToggle');
    if (themeButton) {
      const dark = currentTheme() === 'dark';
      themeButton.textContent = translate(dark ? '☀ Day' : '🌙 Night');
      themeButton.title = translate(dark ? 'Switch to day mode' : 'Switch to night mode');
      themeButton.setAttribute('aria-label', themeButton.title);
    }
  }

  function setTheme(theme) {
    if (theme !== 'light' && theme !== 'dark') return;
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('smarttech-theme', theme);
    updateControls();
  }

  document.documentElement.lang = language === 'am' ? 'hy' : language;
  document.title = translate('Smart Tech — Управление проектами');
  new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.TEXT_NODE) localize(node);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  window.AppI18n = {
    get language() { return language; },
    get locale() { return language === 'am' ? 'hy-AM' : language === 'en' ? 'en-US' : 'ru-RU'; },
    translate,
    localize,
    setLanguage,
    setTheme,
    currentTheme,
    updateControls,
  };
})();
