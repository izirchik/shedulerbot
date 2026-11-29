# Контекст проекта для следующего агента

## Текущее изменение: этап 5 — календарь, админка и loader

- Медиа-события принимают любой абсолютный `http://`/`https://` URL до 2000 символов. Узнаваемые YouTube/Vimeo/Dailymotion сохраняют native тип; произвольные hosts передаются в CyTube как `fi` с URL в `id`. Сервер не делает fetch; прочие схемы, относительные и слишком длинные ссылки отвергаются. UI предупреждает, что неизвестный источник может не поддерживаться CyTube.
- Динамическая runtime-проверка создания и очереди неизвестного host, запрета `javascript:`/`file:`/`data:` и лимита URL проведена в отдельном отчёте; тесты из `tests/` не запускались.
- Исправлен запуск календаря: FullCalendar global bundle exports плагины как namespace с `default`; массив plugins должен содержать `FullCalendar.*.default`, иначе core падает в `buildPluginHooks` с `e is not iterable`. CSP календаря явно разрешает `font-src 'self' data:` для встроенного icon font FullCalendar.
- FullCalendar использует локальный `locales-all.global.min.js`, русскую locale (`locale: 'ru'`) и неделю с понедельника; ось времени и события явно форматируются в 24-часовом формате. Админские даты, включая последнее DB-обращение, отображаются через `ru-RU` без AM/PM.
- Общий room/admin календарь восстановлен в responsive demo-style week layout: стандартная toolbar, видимая all-day row, скроллируемый timeGrid, 15-минутная сетка и minute-accurate datetime-local форма.
- Ресурсы админки загружаются с `/admin-assets/...`, iframe администратора — с Basic-защищённого `/admin/calendar`.
- Добавлены FullCalendar (week/day/month/list, 15-минутная сетка, create/edit/drop/resize), realtime-обновления и пользовательский auth-flow `edit:request` → `postMessage` → `edit:granted` с одним повтором записи после `not_authorized`. Командные события остаются недоступны до этапа 7.
- Индикатор текущего времени календаря и проверка минимальной минуты используют оценку времени сервера из `/state`; отображение и ввод остаются в часовом поясе браузера, сохранение — абсолютными ISO UTC timestamps. При несинхронизированных часах операции записи закрыты; границу повторно проверяет сервер.
- Проверено: при искусственном отставании часов клиента на 5 минут индикатор совпадает с серверным временем, слот через 45 секунд блокируется, слот через 60 секунд разрешается; живой Socket.IO `event:create` принимает событие с запасом 90 секунд и отклоняет с прежней ошибкой событие через 30 секунд. Локальный datetime round-trip сохранил ISO-моменты в UTC, Los Angeles, Berlin и Tokyo.
- Добавлены `/loader.js` с кнопкой и iframe; мост принимает только сообщение от ожидаемого iframe с точным origin и challenge формата 32 hex, затем отправляет только `AUTH:<challenge>` настроенному CyTube-боту.
- Админка доступна на `/admin` только при заданных `ADMIN_USER` и `ADMIN_PASSWORD`; HTTP Basic защищает dashboard, calendar iframe, assets и API. Basic actor имеет admin-права независимо от CyTube PM/rank, а CRUD дополнительно проверяет same-origin, JSON и `X-Admin-Action`. При offline-боте администратор может управлять расписанием; исполнение ждёт подключения.
- Admin-панель использует dark graphite-тему. FullCalendar room/admin календарь использует официальный preset Vibey из themes.fullcalendar.io/custom; React/Tailwind source генератора адаптирован локально через стандартные CSS variables `themeSystem='standard'`, без ручного переопределения `.fc-*` и без копирования React-кода целиком.
- HTTP-логгер маскирует `Authorization` до записи в `raw`, включая DEBUG/TRACE. Страницы админки запрещены для индексации и имеют `no-store`; календарь ограничивает `frame-ancestors` origin-ами сервиса и CyTube.
- README, `docs/development-steps.md` и `docs/technical-specifications.md` описывают Basic auth `ADMIN_USER`/`ADMIN_PASSWORD`, HTTPS, кэширование браузером, CSRF-проверку и фиксированные admin routes; `ADMIN_TOKEN` не используется.
- Финальная проверка предыдущего изменения: `node --check`, целевой ESLint и `git diff --check` прошли; изолированные HTTP smoke-проверки подтвердили календарь/CSP, FullCalendar asset, loader, Basic-only admin routes, `noindex`/`no-store`, admin CRUD и reconnect. Socket.IO smoke подтвердил, что room-календарь по-прежнему использует PM challenge/grant и серверную permission-проверку.
- Admin routes используют постоянные `/admin`, `/admin/calendar` и `/admin/api/...`; Basic Auth остаётся единственной проверкой входа в административную поверхность.
- Полный `npm run lint` остаётся красным: 52 существующих lint-ошибки по длине функций/`require-await` в `src/db.js`, scheduler/bot и `tests/`, плюс неиспользуемый `deleteEvent` в `src/scheduler/state.js`; целевые новые web/admin/calendar файлы чистые. Unit-тесты запрещены пользовательскими инструкциями, не добавлялись и не запускались; реальная CyTube/Supabase/Render приёмка не проводилась.

## Текущее изменение: RAM-очередь и timer планировщика

- Рабочий календарь и отсортированная очередь `scheduled` живут в RAM; после получения PostgreSQL advisory lock календарь загружается один раз, до создания Connector и запуска CyTube-бота. До завершения загрузки интерфейс состояния и запуск движка запрещены.
- Scheduler ставит одноразовый таймер на ближайшее событие; пустая очередь не имеет фонового таймера. Create/update/cancel пересчитывают ближайшее время после подтверждённой записи, а смена доступности бота пробуждает и перепланирует scheduler.
- Timer callbacks не выполняют SELECT. PostgreSQL обновляется при пользовательском CRUD и при реальном переходе статуса (`missed`, `processing`, `completed`, `failed`, `scheduled` после безопасного повтора); периодических snapshots и polling нет. `/state` также не обращается к БД: `services.db` и `registry.db` возвращают `not_checked`, что не подтверждает доступность PostgreSQL. `SCHEDULER_RETRY_DELAY_MS` (legacy `SCHEDULER_TICK_MS`) задаёт только задержку между безопасными повторами.
- События `missed` остаются в 30-дневной истории календаря, но отображаются только для чтения, не перетаскиваются и не мешают выделить/создать событие на том же интервале. Серверной проверки пересечения расписания нет; `missed` также не входит в лимит будущих событий, который считает только `scheduled`.
- Кнопка `Подтвердить права` запускает существующий PM challenge. В календаре комнаты одна кнопка действия появляется только после подтверждения администратора с правом `playlistdelete`: `scheduled` событие отменяется, любой другой статус (включая `cancelled`, будущие `failed` и `processing`) hard-delete-ится. Все статусы, включая отменённые, отображаются в 30-дневном окне; каждое изменение статуса `processing` публикуется календарям до запуска внешнего вызова. Scheduler и SQL независимо запрещают удалять `scheduled`; после DELETE обновляются RAM/очередь и все открытые календари получают `remove`. Подтверждение удаления `processing` предупреждает, что уже начавшееся действие в CyTube может завершиться.
- `/admin/api/status` также не обращается к PostgreSQL: возвращает `database.status = "not_checked"`, поэтому просмотр админки не создаёт DB ping или polling. Единственные реальные SQL-операции остаются у CRUD расписания и переходов scheduler.
- Admin calendar передаёт все записи через защищённый HTTP API, включая DELETE для любого статуса кроме `scheduled`; кнопка для non-scheduled ранее была скрыта из-за ошибочного исключения admin calendar, а запрос удаления пытался отправиться через отсутствующий Socket.IO transport.
- PostgreSQL telemetry обновляется общим wrapper всех реальных SQL-операций: startup/schema, leader lock, загрузка и CRUD/переходы scheduler. Cached accessor в admin `/status` показывает `not_checked/checking/ready/error`, время и reason последнего обращения и краткую ошибку; stale completion не может перезаписать более новое обращение.
- Карточка `PostgreSQL` показывает единственную цветную метку («здоровый»/«ошибка») и одну строку последнего DB-обращения: понятная причина, локальное время и `OK` либо безопасный текст ошибки. `detail` PostgreSQL, который может содержать значения строк/параметры, UI не получает; текст выводится через `textContent`. Чтение `/status` остаётся только чтением кэша и не выполняет SQL или ping.
- Событие сначала атомарно закрепляется статусом `processing` и увеличением счётчика попыток, только затем отправляется действие в CyTube. После перезапуска оставшиеся `processing` переводятся в `failed` с неопределённым исходом и автоматически не отправляются повторно.
- Повтор ограничен тремя попытками и окном опоздания, но возможен только для явно отмеченных ошибок до внешнего вызова (например, бот уже отключён до queue). Таймауты подтверждения, ошибки после вызова и исключения из `socket.emit` не повторяются.
- Exactly-once недостижим: CyTube не принимает idempotency key. Сбой после marker, но до отправки может пропустить действие; сбой после внешнего эффекта, но до записи `completed` оставляет исход неопределённым. Это компромисс at-most-once для автоматических повторов, а не гарантия доставки.
- Graceful shutdown останавливает ожидающий timer и дожидается активного события до освобождения leader lock. Если процесс аварийно завершается, `processing` будет восстановлен как `failed`.
- Добавлены focused tests для очереди RAM, ближайшего timer, перепланирования при CRUD/offline-online, startup recovery, порядка marker перед эффектом и неоднозначных playlist результатов.
- Настройка бывшего интервала переименована в `SCHEDULER_RETRY_DELAY_MS`; `SCHEDULER_TICK_MS` оставлен как legacy fallback, но больше не включает polling.
- Проверка: `node --test tests/scheduler-index.test.js tests/scheduler-state.test.js tests/engine.test.js tests/playlist.test.js tests/events.test.js tests/config.test.js` — 31/31 пройдено; `node --check` для изменённых JS-модулей и `git diff --check` прошли. Линтер не запускался.
- Документация текущего изменения обновлена в `readme.md`, `docs/context.md` и `docs/technical-specifications.md`; `.env.example` содержит новое имя переменной.
- Для изменённых scheduler/DB/bootstrap-модулей актуализированы русские JSDoc у всех функций и callback, а также пояснения к durable claim, тайм-аутам и leader-lock; длинные массивы и сообщения в обычных лог-полях ограничены через `short()`. Гарантии выполнения scheduler не менялись.
- `docs/technical-specifications.md` и README теперь явно требуют JSDoc у каждой функции, включая внутренние и inline callback. Этот статический аудит не запускал тесты и линтер; существующие тестовые файлы не менялись.

**Текущий этап:** Connector и Auth — основная серверная связка реализована; тестовая страница остаётся ручным протокольным тестом, а не CyTube loader.

## Последнее исправление polling 400

- Воспроизведён указанный Engine.IO handshake `GET /socket.io/?EIO=4&transport=polling`: без заголовка `Origin` сервер возвращал `400 {"code":3,"message":"Bad request"}`. С разрешённым Origin ответ был `200`.
- Причина — и CORS callback, и `allowRequest` отвергали запрос без Origin; браузерный same-origin polling GET может прийти без этого заголовка.
- CORS и `allowRequest` теперь допускают отсутствующий Origin для same-origin polling, сохраняя блокировку явно переданных origins вне списка.
- Добавлен регрессионный тест на polling handshake без Origin и отказ для `https://attacker.example`.

## Продолжение сквозной диагностики подтверждения

- Повторно проверен `127.0.0.1:3000`: порт не слушает, `.env` в checkout отсутствует; реальный пользовательский процесс в этой среде недоступен.
- На отдельном локальном HTTP/Socket.IO сервере воспроизведена гонка: `connect` клиенту уже доставлен, но `edit:request` ещё не зарегистрирован, потому что сервер ожидает `scheduler.list()`. Запрос с timeout не получает ack до завершения списка. Это объясняет ситуацию, когда кнопка разблокируется по `connect`, но challenge не появляется.
- Регистрация `edit:request` и остальных обработчиков перенесена перед асинхронную загрузку начального списка.
- Добавлен end-to-end тест: реальный `/test/` HTTP-маршрут, Socket.IO polling handshake, ранний `edit:request`, выдача challenge, принятие simulated CyTube proof и получение `edit:granted` при удерживаемой загрузке списка событий.
- Полный локальный прогон выполнен на `127.0.0.1:3000` с HTTP-страницей и Socket.IO из этого checkout: handshake, ранний запрос, challenge и grant прошли. Для прогона использовались тестовые auth/bot зависимости; реальный CyTube-бот не запускался из-за отсутствующего `.env`.
- Пользователь подтвердил, что воспроизводит ошибку из `E:\projects` командой `node src/index.js`; это основной checkout, а не текущая обновлённая worktree-ветка. Следовательно, его процесс не содержит исправления и продолжает отдавать старый 400. Основной checkout не изменялся; чтобы проверить фикс, сервер нужно запустить из обновлённой ветки или сначала перенести изменения в основной checkout.

## Результат текущего изменения

- Проверен checkout `nsected/shedulerbot`: `git ls-remote origin HEAD` успешно вернул HEAD, недоступность GitHub remote в прошлой попытке не воспроизвелась.
- Из среды этой сессии `http://127.0.0.1:3000/test/` не отвечает (соединение отклонено); `.env` в checkout отсутствует. `node_modules` отсутствовал в начале работы, затем зависимости установлены через `npm ci`. Это не доказывает, что пользовательский локальный процесс выключен, но живую страницу из этой сессии проверить нельзя.
- Connector до исправления разрешал только origin из `PUBLIC_BASE_URL`. Поэтому локальная тестовая страница блокировалась, если локальный origin отличался от публичного.
- Вне `NODE_ENV=production` Socket.IO теперь дополнительно принимает только точные origins `http://localhost:<PORT>` и `http://127.0.0.1:<PORT>`. В production список по-прежнему содержит только origin `PUBLIC_BASE_URL`.
- `/test/` теперь показывает состояние подключения и ошибки, ожидает Socket.IO ack и отображает результат запроса. Она объясняет ручной шаг: отправить `AUTH:<32 hex>` боту в CyTube PM; bridge/loader, который сделал бы это автоматически, в этом этапе не реализован.
- Auth уже создаёт одноразовый challenge, привязанный к socket, принимает PM от бота и рассылает `edit:granted`/`edit:denied`; сам auth-flow не требовал переписывания.

## Документация, изменённая вместе с кодом

- `readme.md` — описан порядок проверки `/test/` и ограничения локального Origin/production.
- `docs/context.md` — этот актуальный контекст и границы проверки.

## Проверки

- `node --test tests/connector.test.js tests/auth.test.js` — 7/7 тестов прошли, включая ранний `edit:request` при отложенной загрузке.
- `npx eslint src/connector/index.js tests/connector.test.js` — ошибок нет.
- Встроенный JavaScript страницы `/test/` прошёл синтаксическую проверку.
- Ручная Socket.IO-проверка подтвердила подключение и выдачу challenge с `127.0.0.1` в development и отказ от незаданного localhost origin в production.
- Реальную конфигурацию пользователя и CyTube PM проверить не удалось: `.env` отсутствует, поэтому auth proof в локальном прогоне был симулирован.

## Основные точки реализации

- `src/connector/index.js` — origin-фильтр и Socket.IO handlers.
- `src/auth/index.js` — challenge, grants, обработка PM и получение actor.
- `src/index.js` — связь PM бота с `auth.handleProof()` и `connector.notifyProof()`.
- `public/test/index.html` — ручная страница проверки challenge.
- `tests/connector.test.js` — регрессионная проверка polling без Origin и блокировки постороннего Origin.
- `tests/auth.test.js` — существующие проверки auth.

Перед запуском приложения нужны переменные окружения из `.env.example` и установленные npm-зависимости. Секреты из локальной документации не копировать в код, отчёты или коммиты.

## Уровни логирования DEBUG и TRACE

- `LOG_LEVEL` задаёт базовый уровень модулей вне выбранных селекторов и по умолчанию равен `info`; явное `LOG_LEVEL=trace` может включить trace для таких модулей без флага TRACE, но не меняет порог кольцевого буфера.
- `DEBUG=1` или `DEBUG=*` включает `debug` глобально; `DEBUG=module1,module2` выбирает перечисленные модули и подпапки. Эти записи — сводки операций без полных payloads.
- `TRACE=1`/`TRACE=*` включает `trace` глобально; список имён ограничивает trace теми же точными модулями и подпапками. При совпадении DEBUG/TRACE выигрывает `trace`.
- Исключение `-db` в любом флаге действует на оба уровня и оставляет модуль `db` и подпапки на `info`, даже если они выбраны другим флагом. Селекторы регистрозависимы; `0`/`false` отключают флаг.
- Кольцевой буфер до 200 записей использует порог `info` по умолчанию, `debug` при выбранном DEBUG и `trace` при выбранном TRACE. DEBUG=1 и включённый TRACE предупреждают при старте и каждые пять минут; в production запрещены точные значения `DEBUG=1` и `TRACE=1`.
- Изменены: `src/logger.js`, `src/config.js`, `src/index.js`, `src/db.js`, `src/auth/index.js`, `src/connector/index.js`, `src/scheduler/engine.js`, `src/scheduler/events.js`, `src/bot/playlist.js`, `.env.example`, `readme.md`, `AGENTS.md`, `docs/technical-specifications.md`, `docs/development-steps.md` и этот файл.
- Проверки: `node --check` для девяти изменённых JS и `git diff --check` прошли. Эфемерные runtime-скрипты подтвердили default info, DEBUG-only без trace в stdout/buffer, DEBUG при `LOG_LEVEL=trace`, отдельный `LOG_LEVEL=trace` baseline, TRACE, именованные селекторы и подпапки, исключения `-db`, приоритет TRACE, startup warning при высоком `LOG_LEVEL` и production-отказ для `DEBUG=1`/`TRACE=1`. ESLint для изменённых JS прошёл при отключённом `max-lines-per-function`; стандартный запуск сообщает три исходных нарушения лимита длины в неизменённых функциях `attachQueueListeners`, `buildSchedulerQueries` и `createEngine`. Unit-тесты из `tests/` не запускались.

## Локальный запуск с TRACE

- `npm run start:trace` запускает `scripts/start-trace.js`, который задаёт `TRACE=1` только приложению, фильтрует поле `raw` в консольном JSON по умолчанию (показывает при `TRACE_RAW=1`), передаёт stdout в `pino-pretty`, переключает Windows-консоль на UTF-8 и возвращает nonzero exit code приложения. Буфер и исходные записи не меняются. Production `npm start` не изменён.
- Скрипт предназначен для локальной диагностики. При `NODE_ENV=production` `TRACE=1` запрещён конфигурацией. Trace-логи могут содержать учётные данные, challenge-коды, тела запросов и SQL-параметры.
- Изменены `package.json`, `scripts/start-trace.js`, `.env.example`, `readme.md` и этот файл. Stub-приложение подтвердило pretty-вывод, TRACE=1, успешный exit 0 и точную передачу exit 23; `npm run start:trace` с пустыми обязательными env-переменными вернул 1 до внешних подключений. Эфемерные проверки подтвердили скрытие `raw` по умолчанию и при `TRACE_RAW=0`, показ при `TRACE_RAW=1`, сохранение `raw` в app ring-buffer и пропуск не-JSON/разбитых между чанками строк. Русские pretty warning/config сообщения отображаются корректно в Windows. В production script отклонён конфигурацией. `node --check`, ESLint для helper, package JSON и `git diff --check` прошли; unit-тесты из `tests/` не запускались.
