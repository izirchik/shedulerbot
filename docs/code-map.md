# Карта кода проекта

Таблица соответствия «функция / элемент интерфейса на человеческои языке  → файл и ключевые символы».
Используется как индекс для быстрого перехода к нужным файлам без обхода всего репозитория.
При добавлении новых экранов, визуальных блоков или модулей обновляйте эту карту в том же изменении.

---

## Фронтенд: календарь (`public/calendar/`)

| Визуальный элемент / функция                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | HTML (`public/calendar/index.html`) | JS (`public/calendar/app.js`) | CSS (`style.css` / `vibey.css`) |
|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|---|---|---|
| **Малый (компактный) календарь** (сетка недели, плавная прокрутка слайдера ±7 дней со стрелками снаружи блока на фоне сетки, клик по фону, кнопка раскрытия ⤢, передача высоты в iframe                                                                                                                                                                                                                                                                                                                    | `.calendar-stage`, `#compact-prev-week`, `#compact-next-week`, `#calendar`, `#expand-calendar` (динамически: `.compact-slider-viewport`, `.compact-slider-track`, `.compact-slider-pane`) | `compactWeek` в `createCalendar()`, `setCompactMode()`, `mountCompactExpandButton()`, `applyCompactModeClasses()`, `shiftCompactCalendar()`, `shouldAnimateCompactSlide()`, `measureCompactSliderGeometry()`, `applyInstantCompactShift()`, `pinExpandButtonToCalendar()`, `createCompactWeekPane()`, `createCompactSliderSession()`, `readTrackTranslateX()`, `stepCompactSliderSession()`, `animateCompactSliderTrack()`, `finishCompactSlide()`, `handleCompactCalendarClick()`, `notifyParentCalendarMode()`, `applyEventChipAppearance()`, `shouldShowChipStatusDot()`, `mountChipStatusDot()` | `style.css` (`body.compact-mode`, `.compact-week-nav`, `.compact-slider-viewport`, `.compact-slider-track`, `.compact-slider-pane`, `.expand-calendar-button`); `vibey.css` (`:root.dark:has(body.compact-mode)`, `:root.dark body.compact-mode`, `.vibey-compact`, `.compact-sliding`, `.compact-slider-viewport`, `.compact-week-nav`, `.fc-event--has-poster`, `.fc-event-status-dot`) |
| **Краткий попап события в малом календаре**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `#compact-event-dialog`, `#compact-event-time`, `#compact-event-text`, `#close-compact-dialog` | `handleCalendarEventClick()`, `openCompactEventPopup()`, `formatCompactEventTime()` | `style.css` (`dialog.compact-event-dialog`, `.compact-event-*`); `vibey.css` (`.compact-event-*`) |
| **Полный календарь** (на всю высоту окна, неделя/месяц/день, тулбар FullCalendar с бейджем даты, iOS-переключателем «YouTube видео», фильтром «Мои события» и кнопкой «Свернуть», нижний шеврон сворачивания, перетаскивание и ресайз, линия «сейчас», цвета статусов включая `watched`) | `#calendar`, `#calendar-toolbar-dock`, `.youtube-filter`, `#show-youtube`, `.mine-filter`, `#mine-only`, `#collapse-calendar`, `#collapse-calendar-bottom` | `FULL_HEADER_TOOLBAR`, `createCalendar()`, `mountFullToolbarControls()`, `renderDayHeaderContent()`, `renderEventContent()`, `updateVibeyDateBadge()`, `toCalendarEvent()`, `eventColor()`, `setEventColor()`, `applyEventChipAppearance()`, `shouldShowChipStatusDot()`, `mountChipStatusDot()`, `applyPosterSettings()`, `rerenderCalendarEvents()`, `saveChangedTime()`, `handleCollapseCalendarClick()` | `style.css` (`body:not(.compact-mode)`, `#calendar`, `body.embedded`, `.ios-toggle-filter`, `.ios-toggle-input`, `.ios-toggle-switch`, `.mine-filter`, `.collapse-calendar-chevron`, `.fc-event--watched`); `vibey.css` (`.vibey-demo.fc`, `.vibey-date-badge`, `.ios-toggle-filter`, `.ios-toggle-switch`, `.mine-filter`, `.toolbar-collapse-button`, `.collapse-calendar-chevron`, `.fc-event--watched`, `.fc-event--has-poster`, `.fc-event-status-dot`) |
| **Баннеры состояния и инициализация управления** (фильтры шапки, статус подключения и бота) | `#calendar-status`, `#bot-status` | `initializeCalendarPage()`, `registerCalendarControls()`, `isYouTubeCalendarEvent()`, `applyCalendarFilters()`, `updateBotStatus()`, `getBotStatusMessage()`, `setCalendarStatus()` | `style.css` (`.calendar-status`, `.bot-status`); `vibey.css` (`:root.dark`) |
| **Карточка создания / редактирования события, карточка события** форма, типы «Команда боту» / «Ссылка» | `#event-dialog`, `#event-form`, `#event-form-header`, `#close-event-dialog`, `#event-kp-section`, `.event-kp-dialog-backdrop`, `#event-kp-hero`, `#event-kp-hero-bg`, `#event-kp-hero-bg-blur`, `#event-kp-summary`, `#event-kp-genres`, `#event-kp-about-toggle`, `#event-kp-about-panel`, `#event-kp-cast-list`, `#event-kp-awards-list`, `#event-kp-facts-toggle`, `#event-kp-facts-list`, `#event-title-field`, `#media-fields`, `#command-fields`, `#event-kpid-field`, `#event-kpid-link`, `#event-error-panel` | `openEventForm()`, `fetchEventKinopoiskInfo()`, `syncEventDialogHeader()`, `renderEventKinopoiskView()`, `renderEventPosterHero()`, `renderEventPosterMeta()`, `setEventKinopoiskHeroBackdropImages()`, `renderEventKinopoiskHeroBackdrop()`, `handleEventKinopoiskHeroBgError()`, `clearEventKinopoiskView()`, `toggleEventKinopoiskAbout()`, `toggleEventKinopoiskFacts()`, `renderEventKpid()`, `parseSafeHttpUrl()`, `resolveEventDialogPosterUrl()`, `isYouTubePosterUrl()`, `extractYouTubeVideoId()`, `formatCssUrl()`, `applyEventFormAccessState()`, `renderEventFormTitle()`, `updateEventAction()`, `canDeleteNonScheduledEvent()`, `hasPlaylistDeletePermission()`, `updateEventKindFields()`, `updateSkipWarning()`, `readEventForm()`, `saveFormEvent()`, `openSelectedEventError()`, `performSelectedEventAction()`, `cancelSelectedEvent()`, `deleteSelectedEvent()` | `style.css` (`dialog`, `#event-dialog`, `.event-form-header`, `.event-dialog-close`, `.event-kp-*`, `.event-kp-dialog-backdrop`, `.event-kp-hero-bg-blur`, `.event-kp-hero--media`, `.event-kp-poster--wide`, `#event-form`, `.event-kpid-field`, `.event-kpid-link`, `.event-error-panel`, `#event-error-action`); `vibey.css` (`:root.dark dialog`, `:root.dark #event-dialog`, `.event-dialog-close`, `.event-kp-about-toggle`, `.event-kp-facts-toggle`, `:root.dark #event-form`, `.event-kpid-link`) |
| **Авторизация через CyTube PM, Socket.IO и синхронизация часов**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | — | `connectCalendarSocket()`, `requestAuthorization()`, `requestExpandAuthorization()`, `forwardChallengeToRoom()`, `writeWithAuthorization()`, `emitWrite()`, `synchronizeServerClock()`, `getServerNow()`, `canEditCalendar()` | — |
| **Режим админского календаря** (`/admin/calendar`, работа через REST вместо Socket.IO, синхронизация настроек постеров)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | те же элементы | ветка `isAdminCalendar`, `loadAdminCalendar()`, `fetchAdminApi()`, `createEvent()`, `updateEvent()`, `handleAdminPosterSettingsMessage()` | те же стили |

---

## Фронтенд: админ-панель (`public/admin/`) и тест-страница

| Визуальный элемент / функция | HTML | JS | CSS |
|---|---|---|---|
| **Оболочка и вкладки админки** (Статус, Комната, События, Логи, Календарь, Настройки) | `public/admin/index.html` (`.tabs`, `#tab-*`, `#refresh-admin`) | `public/admin/admin.js`: `initializeAdminPage()`, `showAdminTab()`, `refreshAdminPage()`, `fetchAdminApi()` | `public/admin/admin.css` |
| **Вкладка «Статус» и переподключение бота** (сервисы, статус БД) | `public/admin/index.html` (`#tab-status`, `#status-details`, `#reconnect-bot`) | `public/admin/admin.js`: `renderAdminStatus()`, `createDatabaseStatusCard()`, `getDatabaseStatusLabel()`, `formatDatabaseAccess()`, `reconnectBot()` | `public/admin/admin.css` |
| **Вкладка «Комната»** (права, очередь, список пользователей) | `public/admin/index.html` (`#tab-room`, `#room-permissions`, `#room-users`) | `public/admin/admin.js`: `renderRoom()` | `public/admin/admin.css` |
| **Вкладка «События»** (таблица, фильтр по статусу включая `watched`, повтор/удаление) | `public/admin/index.html` (`#tab-events`, `#event-status-filter`, `#admin-events`) | `public/admin/admin.js`: `renderAdminEvents()`, `createEventRow()`, `retryEvent()`, `deleteScheduledEvent()`, `deleteEvent()` | `public/admin/admin.css` |
| **Вкладка «Логи»** (кольцевой буфер журнала) | `public/admin/index.html` (`#tab-logs`, `#admin-logs`) | `public/admin/admin.js`: `refreshAdminPage()` | `public/admin/admin.css` |
| **Вкладка «Календарь»** (встроенный iframe `/admin/calendar`) | `public/admin/index.html` (`#tab-calendar`, `#admin-calendar-frame`) | `public/admin/admin.js`: `showAdminTab()`, `public/calendar/app.js` (`isAdminCalendar`) | `public/admin/admin.css` |
| **Вкладка «Настройки»** (блок «Постер-фон календаря» с двумя переключателями; блок «Исключения»: список URL-исключений автозаписи просмотров) | `public/admin/index.html` (`#tab-settings`, `#poster-chips-toggle`, `#poster-dialog-toggle`, `#poster-settings-status`, `#poster-settings-error`, `#watched-exclusions-input`, `#save-watched-exclusions`, `#watched-exclusions-status`, `#watched-exclusions-error`) | `public/admin/admin.js`: `renderPosterSettings()`, `savePosterSettings()`, `notifyAdminCalendarPosterSettings()`, `handleWatchedExclusionsInput()`, `renderWatchedExclusions()`, `saveWatchedExclusions()`, `parseWatchedExclusionsInput()`, `formatWatchedExclusions()` | `public/admin/admin.css` (`.settings-block`, `.settings-toggle`, `#watched-exclusions-input`, `.settings-actions`) |
| **Тестовая страница встраивания** | `public/test/index.html` | — | — |

---

## Бэкенд (`src/`)

### Ядро, HTTP, БД и логирование

| Подсистема / задача | Файл | За что отвечает |
|---|---|---|
| **Точка входа и жизненный цикл** | `src/index.js` | Сборка модулей, порядок старта (конфиг → БД → HTTP → leader-lock → загрузка RAM → connector/bot/scheduler), graceful shutdown |
| **Конфигурация и env** | `src/config.js` | Чтение и валидация `process.env`, режимы логирования, замороженный конфиг |
| **Логгер и кольцевой буфер** | `src/logger.js` | Единый `createLogger`, `AsyncLocalStorage` (`traceId`), `DEBUG`/`TRACE`, `short()`, `getRecentLogs()` |
| **PostgreSQL, схема и leader-lock** | `src/db.js` | Pool `pg`, миграции/схема таблиц, advisory leader-lock, SQL-запросы к событиям |
| **HTTP-сервер и маршруты** | `src/web.js` | Express-приложение, статика `/calendar`, `/admin`, `/vendor/fullcalendar`, `/calendar/api/events/:id/kinopoisk` (`createEventKinopoiskHandler`), health/time endpoints, HTTP Basic auth для админки |
| **REST API админки** | `src/admin/index.js` | Эндпоинты `/admin/api/*`: статус, комната, список/редактирование/повтор/удаление событий, логи, переподключение бота |

### Авторизация и realtime-связь с браузером

| Подсистема / задача | Файл | За что отвечает |
|---|---|---|
| **Socket.IO для браузеров** | `src/connector/index.js` | Realtime-подключения календаря, проверка origin, рассылка обновлений событий и статуса бота, приём CRUD-запросов |
| **Challenge-авторизация через PM** | `src/auth/index.js` | Одноразовые challenge-коды и grants, привязанные к Socket.IO-сокету |
| **Проверка прав пользователя и бота** | `src/auth/permissions.js` | Проверка `MIN_CREATE_RANK`, прав комнаты и бота по снимку реестра CyTube |

### Планировщик (`src/scheduler/`)

| Подсистема / задача | Файл | За что отвечает |
|---|---|---|
| **Фасад планировщика** | `src/scheduler/index.js` | Объединяет RAM-кеш, валидацию/CRUD и движок таймера |
| **Движок запуска и ретраев** | `src/scheduler/engine.js` | Таймер ближайшего события из RAM, переход в `processing` до вызова CyTube, выполнение, безопасные ретраи и перепланирование |
| **Валидация и CRUD событий** | `src/scheduler/events.js` | Правила создания/редактирования/отмены/удаления событий (`media` и `command`) |
| **RAM-состояние и запись в БД** | `src/scheduler/state.js` | Кеш расписания в памяти, запись в PostgreSQL только при изменениях статуса/данных |
| **Разбор медиа-ссылок** | `src/scheduler/media-link.js` | Преобразование HTTP(S) URL в формат очереди CyTube (`yt`, `vm`, `fi` и др.) |
| **Метаданные Кинопоиска** | `src/scheduler/kinopoisk.js` | `parseKinopoiskUrl()`, `resolveKinopoiskType()` и `fetchKinopoiskInfo()`: однократный сбор `film`, `facts` (до 20), `awards`, `staff` (до 8) и `seasons` (только для сериалов) из `kinopoiskapiunofficial.tech` в `kinopoisk_info` (`JSONB`) и типа `'film'`/`'series'` в `kinopoisk_type` |

### CyTube-бот (`src/bot/`)

| Подсистема / задача | Файл | За что отвечает |
|---|---|---|
| **Фасад бота** | `src/bot/index.js` | Единый интерфейс бота для остальных модулей, коллбэки `onPm` и `onState` |
| **Socket.IO-клиент CyTube** | `src/bot/client.js` | Подключение к комнате CyTube, логин, переподключение, приём и фильтрация PM (`AUTH_PM_PATTERN`) |
| **Операции с плейлистом** | `src/bot/playlist.js` | Последовательные `queue()` и `play()` через цепочку промисов, ожидание подтверждения |
| **PM-команды целевому медиаботу** | `src/bot/pm-command.js` | Отправка команды медиаботу в PM (подписка до отправки, без авторетраев) и сбор лога его ответов |
| **Чат комнаты** | `src/bot/chat.js` | Отправка сообщений в чат и ожидание ответа от другого бота |
| **Реестр комнаты** | `src/bot/registry.js` | Текущие пользователи, ранги, permissions, состояние блокировки плейлиста; владеет копией плейлиста (`registry.playlist`, `directory.getPlaylist/getCurrentItem/getItemByUid`) |
| **Локальная копия плейлиста** | `src/bot/playlist-state.js` | `createPlaylistState()`: `items` в порядке очереди + `currentUid` (только RAM), синхронизация по `playlist`/`queue`/`delete`/`moveVideo`/`setTemp`/`setCurrent`/`jumpTo` (обработчики в `client.js` → `attachPlaylistHandlers()`), очистка при разрыве |
| **Автозапись просмотров (watched)** | `src/bot/client.js` → `src/index.js` → `src/scheduler/events.js` | `handleChangeMedia()`/`buildMediaChange()` (берёт `queueby` из RAM-копии плейлиста) → `bot.onMedia` → `recordWatchedMedia()` → `scheduler.recordWatched()` → `recordWatchedMedia()` (`buildMediaUrl`, `isUrlExcluded`, `parseWatchedTitle` с очисткой `title` от ссылки КП и `by user`, `buildWatchedEvent`) |
| **URL-исключения автозаписи** | `src/admin/index.js`, `src/scheduler/state.js`, `src/db.js` | `GET/PUT /admin/api/settings/watched-exclusions` (`attachSettingsRoutes`), RAM-кеш `createWatchedApi()`, таблица `settings` (`buildSettingsQueries`, ключ `watched_url_exclusions`) |
| **Постеры событий и настройки постер-фона** | `src/db.js`, `src/scheduler/events.js`, `src/scheduler/state.js`, `src/scheduler/index.js`, `src/admin/index.js`, `src/connector/index.js`, `src/web.js` | Колонка `poster` в `scheduled_events`, `resolveEventPoster()` (КП `kpid` → YouTube `yt`), `GET/PUT /admin/api/settings/posters`, RAM-кеш `createPosterSettingsApi()` (ключ `calendar_poster_settings`), рассылка `broadcastSettings()` (`settings:changed` + `config.posterSettings`), CSP `img-src` для доменов постеров |

Информация  о работе с cytube. (https://github.com/calzoneman/sync) docs/cytube-environment-diagnostics.md

---

## Политика проверок

- Проверки `npm run lint` (ESLint) и unit-тесты (`npm test` / `tests/`) в проекте не выполняются (см. `AGENTS.md`, раздел «Временная политика тестирования»).
