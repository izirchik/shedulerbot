# Карта кода проекта

Общий проект состоит из двух модулей: **бот-шедулер-календарь** (этот репозиторий) и **MoovieAPI** (парсер HDRezka/Filmix). Модули обмениваются адресами и секретами через общую таблицу `settings` в Supabase (`moovieapi_url`, `moovieapi_logs_token`, `rezka_cookie`, `filmix_cookie`), чтобы не перезаписывать их вручную в `.env`. Настройки MoovieAPI интегрируются во вкладку «Настройки» админки шедулера, чтобы всё управление было в одном месте.

Индекс «функция / элемент → файлы и главные точки входа» для быстрого перехода без обхода репозитория.
**Правило обновления:** обновлять этот файл **после завершения работы**, если добавлены или изменены модули, экраны, маршруты или крупные блоки (не дублируя списки мелких функций и CSS-селекторов).

---

## Фронтенд: календарь (`public/calendar/`)

| Функция / элемент | Файлы | Ключевые точки входа |
|---|---|---|
| **Компактный календарь (неделя, слайдер ±7 дн., попап события)** | `index.html`, `app.js`, `style.css`, `vibey.css` | `createCalendar()`, `setCompactMode()`, `shiftCompactCalendar()`, `openCompactEventPopup()` |
| **Полный календарь и тулбар (фильтры, перетаскивание, статусы)** | `index.html`, `app.js`, `style.css`, `vibey.css` | `FULL_HEADER_TOOLBAR`, `mountFullToolbarControls()`, `applyCalendarFilters()`, `saveChangedTime()` |
| **Оверлей админки в раскрытом календаре** | `index.html`, `app.js`, `src/web.js` | `#open-admin`, `#admin-frame-overlay`, `openAdminFrame()`, `canAccessAdminButton()` |
| **Карточка события (форма, Кинопоиск, постер-фон, ошибка)** | `index.html`, `app.js`, `style.css`, `vibey.css` | `openEventForm()`, `fetchEventKinopoiskInfo()`, `renderEventKinopoiskView()`, `saveFormEvent()` |
| **Авторизация через CyTube PM, Socket.IO и часы** | `app.js` | `connectCalendarSocket()`, `requestAuthorization()`, `synchronizeServerClock()` |
| **Кнопка `⏭` автоскипа заглушки в `#plcontrol`** | `src/web.js` (`/loader.js`), `app.js` | `syncModeratorSkipControl()`, `handleSkipPlaceholderClick()`, `togglePlaceholderSkipFromRoom()` |
| **Режим админского календаря (`/admin/calendar`)** | `app.js` | ветка `isAdminCalendar`, `loadAdminCalendar()`, `fetchAdminApi()` |

---

## Фронтенд: админ-панель (`public/admin/`) и тест-страница

| Функция / элемент | Файлы | Ключевые точки входа |
|---|---|---|
| **Оболочка, вкладки, автообновление** | `index.html`, `admin.js`, `admin.css` | `initializeAdminPage()`, `showAdminTab()`, `refreshAdminPage()`, `fetchAdminApi()` |
| **Статус сервисов и PostgreSQL** | `index.html`, `admin.js`, `admin.css` | `#tab-status`, `renderAdminStatus()`, `createDatabaseStatusCard()`, `reconnectBot()` |
| **Комната CyTube (права, пользователи)** | `index.html`, `admin.js` | `#tab-room`, `renderRoom()` |
| **События (таблица, фильтр, повтор, удаление)** | `index.html`, `admin.js`, `admin.css` | `#tab-events`, `renderAdminEvents()`, `retryEvent()`, `deleteEvent()` |
| **Логи приложения (кольцевой буфер)** | `index.html`, `admin.js` | `#tab-logs`, `#admin-logs` |
| **Календарь администратора** | `index.html`, `admin.js` | `#tab-calendar`, `#admin-calendar-frame` |
| **Парсер MoovieAPI (журнал ошибок)** | `index.html`, `admin.js`, `admin.css` | `#tab-moovieapi`, `#moovieapi-tab-badge`, `loadMoovieApiLogs()`, `renderMoovieApiLogs()`, `clearMoovieApiLogs()` |
| **Настройки** (постеры, заглушка, `min_admin_rank`, cookie парсера, исключения, все переменные и флаги из `settings`) | `index.html`, `admin.js`, `admin.css` | `#tab-settings`, `registerSettingsControls()`, `save*Settings()`, `loadParserCookies()`, `saveParserCookies()`, `loadAppSettings()`, `renderAppSettings()`, `saveSingleAppSetting()` |
| **Тестовая страница встраивания** | `public/test/index.html` | — |

---

## Бэкенд (`src/`)

| Подсистема | Файл | Назначение |
|---|---|---|
| **Точка входа и жизненный цикл** | `src/index.js` | Сборка модулей, порядок старта, leader-lock, graceful shutdown |
| **Реестр настроек** | `src/settings-registry.js` | Единый реестр ключей `settings` в Supabase, дефолты, legacy env, группы UI и валидация |
| **Конфигурация** | `src/config.js` | Bootstrap из `process.env`, слияние с `settings` (приоритет `Supabase > переменные окружения`), автомиграция и live-обновление |
| **Логгер и буфер админки** | `src/logger.js` | `createLogger()`, `applyLoggingConfig()`, `traceId`, `DEBUG`/`TRACE`, `short()`, `getRecentLogs()` |
| **PostgreSQL и `settings`** | `src/db.js` | Pool `pg`, схема, leader-lock, SQL для `scheduled_events` и `settings` (`loadAllSettings`, `saveSettingsBatch` и специализированные обёртки) |
| **HTTP-сервер и маршруты** | `src/web.js` | Express, статика, `/loader.js`, `/calendar/api/events/:id/kinopoisk`, `/state`, Basic auth для `/admin`, маскирование заголовков |
| **REST API админки** | `src/admin/index.js` | `/admin/api/*`: статус, события, настройки (включая `GET/PUT /settings/app`), прокси логов MoovieAPI (`GET /moovieapi-logs`, `POST /moovieapi-logs/clear`), переподключение бота |
| **Webhook приёма событий** | `src/webhook/index.js` | `POST /api/webhook/events` с проверкой `X-Webhook-Secret` |
| **Клиент MoovieAPI** | `src/moovieapi/index.js` | `createMoovieApiClient()`: динамический URL из `settings.moovieapi_url` (кеш 60 с), `POST /api/media/resolve`, `GET /api/logs`, `POST /api/logs/clear` |
| **Socket.IO для браузеров** | `src/connector/index.js` | Realtime-синхронизация, рассылка `settings:changed`, CRUD, `settings:placeholderSkip` |
| **Challenge-авторизация через PM** | `src/auth/index.js`, `src/auth/permissions.js` | Одноразовые challenge/grants, проверка рангов и прав комнаты/бота |
| **Планировщик** | `src/scheduler/index.js`, `engine.js`, `events.js`, `state.js` | RAM-кеш расписания, таймер ближайшего события, CRUD, безопасные повторы, запись `watched` |
| **Медиа, заглушка, Кинопоиск** | `src/scheduler/media-link.js`, `placeholder-skip.js`, `kinopoisk.js` | Разбор ссылок, автоскип видео-заглушки, сбор метаданных Кинопоиска |
| **CyTube-бот** | `src/bot/index.js`, `client.js`, `playlist.js`, `playlist-state.js`, `registry.js`, `pm-command.js`, `chat.js` | Сокет CyTube, реестр комнаты, RAM-копия плейлиста, очередь/переход, PM-команды, чат |

Диагностика CyTube: `docs/cytube-environment-diagnostics.md`.

---

## Политика проверок

- `npm run lint` (ESLint) и unit-тесты (`npm test` / `tests/`) временно не запускаются (см. `AGENTS.md`).
