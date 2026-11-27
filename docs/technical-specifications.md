# Техническое задание: CyTube Scheduler (MVP)

**Суть.** Автоматизированный планировщик вставки контента в комнате cytube с визуальным календарем. Один Node.js-процесс. Пользователи CyTube видят общий календарь внутри комнаты. Пользователи с нужными правами CyTube создают в нём события. В назначенное время бот ставит медиа в плейлист или отправляет команду другому боту в чат. Личность и права пользователей определяет только CyTube.

## 1\. Границы MVP

**Входит:**

* календарь (неделя, день, месяц, список) в модальном окне комнаты;
* создание, правка, перенос и отмена событий;
* обновление календаря у всех зрителей в реальном времени;
* автоматическая постановка медиа в плейлист;
* события-команды другому боту (режимы `self` и `link`);
* простая админ-страница (только чтение и 3 действия).

**Не входит (v2):**

* повторяющиеся события;
* несколько комнат;
* часовой пояс комнаты (в MVP время показывается в поясе браузера);
* админ-календарь и настройки через UI;
* проверка пересечений (только визуальное предупреждение);
* загрузка метаданных медиа (длительность и название подтянет сам CyTube);
* уведомления в чат.

## 2\. Правила простоты

Это требования к коду наравне с функциональными:

1. **Один процесс, один экземпляр**, запуск `node src/index.js`. Микросервисов, очередей и внутренних сетевых соединений нет. Модули вызывают друг друга обычными функциями.
2.  Без TypeScript, ORM, React, сборщиков.
3. **Стиль:** JavaScript (ESM), фабричные функции `createX()` вместо классов, JSDoc только на публичных функциях.
4. **ESLint** разрешён и рекомендуется для enforce конвейерного стиля (запрет `class`, `this`, max-depth и т. п.).
5. **Комментарии объясняют «почему»**, а не «что».
6. Модуль общается с другими только через свой `index.js`. Остальные файлы модуля считаются внутренними.
7. Подробное логгирование работы всех модулей для помощи в трассировке данных и отладки. Можно использовать `pino`.

## 3\. Архитектура: четыре модуля

|Модуль|Собеседник|Отвечает за|
|-|-|-|
|`bot/`|CyTube|Состояние комнаты (пользователи, права) и выполнение команд в плейлисте и чате|
|`auth/`|никто (чистая логика)|Кто пользователь и что ему можно|
|`scheduler/`|PostgreSQL|Хранение расписания и его выполнение по времени|
|`connector/`|браузеры|Кто подключён к календарю, приём команд, рассылка изменений|

Служебные части: `db.js` (весь SQL), `web.js` (статика, `/health`, админка), `config.js`, `logger.js`.

**Зависимости:**

```
connector ──► auth, scheduler
scheduler ──► db            (bot и права приходят параметрами)
auth      ──► directory     (интерфейс, который реализует bot)
bot       ──► никого
```

* `bot` ничего не знает об остальных модулях.
* `auth` и `scheduler` не импортируют `socket.io`, `express` и `pg`, поэтому тестируются без сети.
* Связывает модули только `index.js`. Событийной шины нет, модули подписываются через `onX(fn)`.

```js
// index.js (суть)
const config    = loadConfig();
const db        = await createDb(config);               // подключение + схема
const web       = startWeb(config, db);                 // порт слушается сразу (для /health)
await db.acquireLeaderLock();                           // см. 6.7
const bot       = createBot(config);
const auth      = createAuth({ directory: bot.directory });
const scheduler = createScheduler({ db, bot, can: auth.can, config });
const connector = createConnector({ httpServer: web.server, auth, scheduler, bot, config });

bot.onPm((from, text) => connector.notify(auth.handleProof(text, from)));
bot.onState(connector.broadcastBotState);
scheduler.onChange(connector.broadcastChange);

bot.start();
scheduler.start();
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
```

## 4\. Структура проекта

```
cytube-scheduler/
├── src/
│   ├── index.js              # сборка, запуск, graceful shutdown
│   ├── config.js             # env + проверка обязательных
│   ├── logger.js             # Pino multistream + кольцевой буфер 200 записей + traceId
│   ├── db.js                 # Pool, схема, leader-lock, ВСЕ запросы
│   ├── web.js                # Express: статика, /health, /loader.js, /admin
│   │
│   ├── bot/                  # 🤖 CyTube
│   │   ├── index.js          #   createBot(): start/stop/reconnect/isReady/directory/playlist/chat/onPm/onState
│   │   ├── client.js         #   socket.io-client, вход, реконнект, диспетчер событий, фильтр PM
│   │   ├── registry.js       #   пользователи, ранги, permissions, playlistLocked, fresh
│   │   ├── playlist.js       #   queue() и play() с ожиданием подтверждения
│   │   └── chat.js           #   send(), waitQueueBy(), waitChatLink()
│   │
│   ├── auth/                 # 🔐 Личность и права
│   │   ├── index.js          #   challenges + grants + getActor + handleProof
│   │   └── permissions.js    #   can(actor, action, event)
│   │
│   ├── scheduler/            # 🗓 Расписание
│   │   ├── index.js          #   фасад: create/update/cancel/list, start/stop, onChange
│   │   ├── events.js         #   валидация и правила изменения событий
│   │   ├── media-link.js     #   ссылка → {type, id}
│   │   ├── commands.js       #   загрузка commands.json, sanitizeQuery, buildText
│   │   └── engine.js         #   тик, claim, misfire, ретраи, runMedia / runCommand
│   │
│   └── connector/            # 📡 Пользователи
│       ├── index.js          #   Socket.IO-сервер, проверка Origin, рассылка
│       └── handlers.js       #   обработчики событий + простые лимиты
│
├── config/
│   └── commands.json         # белый список команд для другого бота
│
├── public/
│   ├── calendar/
│   │   ├── index.html
│   │   ├── app.js            #   Socket.IO-клиент, авторизация, состояние
│   │   ├── calendar.js       #   FullCalendar
│   │   ├── form.js           #   форма события (переключатель Ссылка / Команда)
│   │   └── style.css
│   └── admin/ index.html, admin.js
│
├── tests/                    # permissions, challenges, media-link, engine, commands
├── .env.example
├── .eslintrc.json
└── README.md
```

`loader.js` отдаётся динамически из `web.js`, потому что в него подставляются имя бота и адрес сервиса. FullCalendar раздаётся из `node_modules` по `/vendor/fullcalendar`.

## 5\. Как это работает

### 5.1. Встраивание в CyTube

1. В Channel JS комнаты подключается `<PUBLIC_BASE_URL>/loader.js`.
2. Loader добавляет кнопку «Расписание». По нажатию открывается модальное окно с `iframe` на `/calendar`.
3. Loader служит **мостом**: `window.socket` CyTube доступен только родительской странице, а iframe с нашего домена его не видит.
4. Единственная команда моста: iframe → родитель `{type:"send-proof", challenge}`. Родитель **обязан**:

   * проверить `event.origin === наш домен`;
   * проверить `challenge` по `^[0-9a-f]{32}$`;
   * отправить только `socket.emit("pm", {to: BOT_NAME, msg: "AUTH:" + challenge, meta: {}})`.

   Иначе XSS в iframe превращается в отправку произвольных PM от имени пользователя.

5. PM-панель с ботом видна пользователю. В MVP это терпимо; описывается в README.
6. Сервер отдаёт `Content-Security-Policy: frame-ancestors <CYTUBE_ORIGIN>`.
7. Если открыть `/calendar` напрямую, моста нет, и календарь работает только на чтение.

### 5.2. Бот (`bot/`)

**Вход:**

1. Адрес сокета берётся из `GET {CYTUBE_HOST}/socketconfig/{channel}.json` (запасной вариант: `CYTUBE_SOCKET_URL`).
2. Затем `joinChannel`, при `needPassword` отправляется `channelPassword`, затем `login`.
3. Бот слушает `userlist`, `addUser`, `userLeave`, `setUserRank`, `setPermissions`, `setPlaylistLocked`, `pm`, `queue`, `queueFail`, `kick`.

**Реестр (`registry.js`):**

* Имена хранятся в нижнем регистре.
* `fresh = вошёл && получен userlist && получены permissions`.
* При `disconnect` реестр очищается, `fresh = false`.
* `isReady() = fresh`.

**Реконнект:** встроенный в socket.io-client (до 30 с). После каждого `connect` повторяется весь вход. При `kick` повторы прекращаются, статус виден в админке, поднять бота можно кнопкой «Переподключить».

**PM (`client.js`):** принимаются только сообщения по шаблону `^AUTH:[0-9a-f]{32}$`. Остальное молча игнорируется. Свои сообщения бот игнорирует. Ответных PM нет. Имя отправителя берётся из поля `username` события (его ставит сервер CyTube) и нормализуется.

**Плейлист (`playlist.js`):**

* `queue({type,id}, {pos, temp:true})` отправляет `socket.emit("queue", {id, type, pos, temp})` и ждёт подтверждения (входящее событие `queue` с `item.queueby === имя_бота` и совпадающими `type` + `id`) или `queueFail`, таймаут 10 с. Результат: `item.uid`.
* `play(uid)` отправляет `socket.emit("playlistJump", {uid})` и ждёт `setCurrent` с тем же `uid`, таймаут 10 с.
* Операции идут строго по одной (цепочка промисов).
* Локальная копия плейлиста не ведётся.

**Чат (`chat.js`):**

* `send(text)` отправляет `socket.emit("chatMsg", {msg: text, meta: {}})`.
* `waitQueueBy(botName, timeoutMs)` — подписка на входящее событие `queue`, фильтрация по `item.queueby === botName`, возвращает `item.uid`.
* `waitChatLink(botName, timeoutMs)` — подписка на `chatMsg`, фильтрация по `username === botName`, разбор HTML-ссылок из `msg`, возвращает `{type, id}` или `null`.
* Подписка создаётся **до** отправки сообщения, чтобы не пропустить быстрый ответ.

**Интерфейс `directory`** (для `auth`): `getUser(name) → {name, rank} | null`, `getPermissions()`, `isLocked()`, `isFresh()`, `self()`.

### 5.3. Авторизация (`auth/`)

Календарь по умолчанию открыт на чтение. Проверка личности запускается **только при попытке редактирования** и действует до отключения сокета.

1. Клиент отправляет `edit:request`.
2. Сервер создаёт challenge: `crypto.randomBytes(16).toString("hex")`, TTL 60 с, привязка к `socket.id`.
3. Клиент передаёт challenge родителю (мост), а тот отправляет PM боту.
4. `bot.onPm` вызывает `auth.handleProof(text, username)`. Проверяется, что challenge существует, не истёк, не использован, а пользователь есть в свежем реестре.
5. При успехе `grants[socketId] = username`, клиент получает `edit:granted`. Иначе приходит `edit:denied` с причиной.
6. `auth.getActor(socketId)` возвращает `{username, rank}` или `null` (нет grant, бот оффлайн, реестр устарел или пользователя нет в комнате). **Вызывается перед каждой операцией записи.**
7. При `disconnect` сокета grant удаляется.
8. Если клиент получил `not_authorized` (например, после реконнекта), он один раз сам проходит проверку заново и повторяет операцию.

**Нельзя доверять браузеру:** имени, рангу и любым данным о правах. Единственные источники правды: поле `username` в PM и реестр бота.

### 5.4. Права (`auth/permissions.js`)

Функция `can(actor, action, event?) → {ok:true} | {ok:false, code, message}`. Права берутся из `setPermissions`, а не из жёстких рангов. `can` проверяет **и пользователя, и бота**. Бот не должен делать от имени пользователя то, что тому запрещено в комнате, и не должен пытаться то, на что у него самого нет прав.

|Действие|Условие|
|-|-|
|`create`|право добавления в плейлист с учётом режима очереди (`playlistadd` / `oplaylistadd`)|
|`create` с `skip_current`|дополнительно `playlistnext` и `playlistjump`|
|`create` событие-команду|дополнительно `min_rank` из `commands.json`|
|`edit`, `cancel` своего события|автор (без учёта регистра) и права как у `create`|
|`edit`, `cancel` чужого|`playlistdelete`|
|админ из `/admin`|`actor.isAdmin` обходит проверки|

**Логика `playlistadd` / `oplaylistadd`:**
Если `openqueue = true` (очередь открыта), проверяется `oplaylistadd`; иначе `playlistadd`. Дробные ранги CyTube (1.5, 2.5 и т. п.) сравниваются как `actor.rank >= permission_value`.

Права проверяются **при создании и изменении**, а не в момент выполнения, иначе событие тихо сгорит. Точные ключи подтверждены в диагностике (см. `cytube-environment-diagnostics.md`).

### 5.5. События и календарь

Событие бывает двух видов: **медиа** (`kind = "media"`) или **команда** (`kind = "command"`).

**Общие поля:** `title`, `start_at`, `end_at`, `skip_current`, `kind`.

**Поля медиа-события:** `media_url`, `media_type`, `media_id`.

**Поля события-команды:** `command_id`, `command_query`.

* `start_at` — когда бот действует.
* `end_at` — только для отображения (длина блока). Бот в этот момент ничего не делает.

**Правила валидации (`scheduler/events.js`):**

* Для `kind = "media"`: `http/https`, распознаётся `media-link.js` при создании. Хранятся `media_type` и `media_id`. Сервер **не делает исходящих запросов по ссылке** (нет SSRF).
* Для `kind = "command"`: `command_id` проверяется по белому списку `commands.json`, `command_query` проходит `sanitizeQuery` (нормализация, обрезка, запрет переводов строки и опасных паттернов вроде `/kick`).
* `start_at` не раньше «сейчас + 60 с» и не позже «сейчас + `MAX_FUTURE_DAYS`».
* `end_at > start_at`, длительность не более 24 часов.
* Не более `MAX_UPCOMING_PER_USER` предстоящих событий на пользователя.
* Редактировать можно только события в статусе `scheduled`.
* Отмена мягкая: статус `cancelled`. Клиенты просто убирают такое событие из календаря.
* Изменение идёт с `version`. Если версия устарела, возвращается `conflict`.

**Типы медиа в MVP:** `yt`, `vi`, `dm`, `fi` (прямой файл по расширению). Остальные ссылки отклоняются с понятным текстом. Правила разбора лежат в одной таблице и легко расширяются. Можно взять логику `parseMediaLink` из CyTube (MIT) с сохранением лицензии.

**Поведение медиа в плейлисте:**

* `skip_current = false`: добавить в конец очереди (`pos: "end"`). Старт ровно в `start_at` не гарантируется, если впереди есть элементы. Форма показывает эту подсказку.
* `skip_current = true`: добавить `pos: "next"`, дождаться `uid` и вызвать `play(uid)`. Текущий элемент прерывается (UI предупреждает), посторонние элементы не удаляются.
* Элементы добавляются как временные (`temp: true`).

### 5.6. События-команды для другого бота

Событие с `kind = "command"` позволяет отправить команду другому боту, присутствующему в комнате. Бот-планировщик пишет в чат комнаты текст, сформированный по шаблону из `commands.json`, и ждёт реакции целевого бота.

**Белый список команд (`config/commands.json`):**

```json
[
  {
    "id": "play",
    "bot_name": "_console",
    "template": "$play {query}",
    "description": "Поиск и постановка через бота _console",
    "mode": "self",
    "timeout_sec": 30,
    "min_rank": 1
  },
  {
    "id": "play-link",
    "bot_name": "_console",
    "template": "$play {query}",
    "description": "Постановка по ссылке через бота _console",
    "mode": "link",
    "timeout_sec": 30,
    "min_rank": 1
  }
]
```

Файл загружается и валидируется при старте. Если формат неверный, процесс не стартует.

**Два режима выполнения:**

| Режим | Что делает бот | Как определяет успех |
|-|-|-|
| `self` | Отправляет текст в чат, ждёт появления элемента в плейлисте от `bot_name` | Входящее событие `queue` с `item.queueby === bot_name` |
| `link` | Отправляет текст в чат, ждёт ответного сообщения от `bot_name` с ссылкой, затем ставит эту ссылку сам | Входящий `chatMsg` от `bot_name`, разбор HTML-ссылки, затем `queue` |

**Правило: после отправки команды в чат ретраев нет.** Если целевой бот не ответил за `timeout_sec` — статус `failed`. Рестарт между отправкой и ответом — тоже `failed`. Причина: мы не знаем, обработал ли целевой бот сообщение; повтор может привести к двойному выполнению.

**`sanitizeQuery`:** обрезает пробелы, заменяет переводы строки на пробел, ограничивает длину (200 символов), отклоняет строки, совпадающие с опасными паттернами (`/kick`, `/ban` и т. п.).

**`buildText(template, query)`:** подставляет `query` в `{query}` шаблона. Результат — строка для `bot.chat.send()`.

### 5.7. Планировщик (`scheduler/engine.js`)

Тик каждые `SCHEDULER_TICK_MS` (2000 мс):

1. **Пропуск:** `scheduled` со `start_at < now() − grace` получают статус `missed`. Это делается всегда, даже если бот оффлайн.
2. Если `bot.isReady()` ложно, тик заканчивается. События остаются `scheduled` и ждут бота в пределах окна.
3. **Claim одного события:**

```sql
   UPDATE scheduled_events SET status='processing', locked_at=now(), attempts=attempts+1
   WHERE id = (SELECT id FROM scheduled_events
               WHERE status='scheduled' AND start_at <= now()
               ORDER BY start_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
   RETURNING *;
   ```

4. **Выполнение** в зависимости от `kind`:
   * `media` → `runMedia()`: постановка в плейлист (5.5).
   * `command` → `runCommand()`: отправка команды в чат и ожидание реакции (5.6).

5. **Исход:**

   * успех: `completed`, `executed_at = now()`;
   * временная ошибка (бот отключился, таймаут) **для `media`**: обратно в `scheduled`, если `attempts < 3` и окно не вышло;
   * временная ошибка **для `command`**: если команда **уже отправлена в чат** — `failed` (повтор опасен); если ещё не отправлена — обратно в `scheduled`;
   * постоянная ошибка (`queueFail`, нет прав, видео недоступно): `failed` с текстом в `error_message`.
6. **Зависшие `processing`** (старше 60 с, обычно после падения процесса) переводятся в `failed` с текстом «прервано перезапуском, проверьте плейлист». Автоповтор тут опасен дублем. Решение принимает админ кнопкой «Повторить».
7. Каждое изменение статуса вызывает `onChange`, и клиенты получают обновление.

Допустимое отклонение старта: до 3 секунд при готовом боте.


### 5.8. Realtime-протокол (`connector/`)

Все операции приложения идут через Socket.IO на том же HTTP-сервере и порту. PM нужен только для подтверждения личности.

|Клиент → сервер|Ответ (ack)|
|-|-|
|`edit:request`|`{ok}`, затем событие `edit:challenge {code}`|
|`event:create {…}`|`{ok:true, event}` или `{ok:false, code, message}`|
|`event:update {id, version, …}`|то же (перенос и resize тоже `update`)|
|`event:cancel {id, version}`|то же|

|Сервер → клиент|Когда|
|-|-|
|`events:list`|при подключении: события с `start_at ≥ now − 30 дней`, кроме `cancelled`|
|`events:changed {type:"upsert"\|"remove", event}`|после каждого изменения в БД (сначала запись, потом рассылка)|
|`edit:challenge`, `edit:granted`, `edit:denied`|этапы проверки личности|
|`bot:state {online}`|при смене состояния бота|
|`config`|при подключении: список команд из `commands.json` (для формы)|

**Коды ошибок:** `not_authorized`, `forbidden`, `invalid`, `conflict`, `locked`, `not_found`, `bot_offline`, `rate_limited`, `limit_exceeded`.

**Защита:**

* Проверка `Origin` при подключении.
* `maxHttpBufferSize` около 10 КБ.
* Лимит: 5 `edit:request` в минуту и 30 операций записи в минуту на сокет (простой счётчик).
* Ограничение на число одновременно ожидающих challenge.

### 5.9. Админка (`/admin`, по желанию)

* Включается только если задан `ADMIN_TOKEN`. Иначе роут не монтируется.
* Доступ: HTTP Basic (пароль = токен), сравнение constant-time, только по HTTPS. Изменяющие запросы требуют заголовок `X-Admin: 1`. Это защита от CSRF, так как браузер сам подставляет Basic-учётку.
* Одна страница, вкладки:

  * **Статус:** бот (подключён, реестр свежий, ранг бота), БД, планировщик, uptime, время сервера.
  * **Комната:** пользователи с рангами, текущие permissions, блокировка плейлиста.
  * **События:** таблица с фильтром по статусу. Действия: «Отменить» и «Повторить». «Повторить» ставит `start_at = now + 15 с` и сохраняет длительность.
  * **Логи:** последние 200 строк.
* Кнопка «Переподключить бота».
* Админка читает фасады модулей. Если её удалить, система работает как раньше.

## 6\. Данные

Одна таблица, схема применяется при старте (`CREATE TABLE IF NOT EXISTS`). Версионированные миграции появятся вместе с первой реальной правкой схемы.

```sql
CREATE TABLE IF NOT EXISTS scheduled_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL DEFAULT 'media',
    -- 'media' | 'command'

  -- поля медиа-события (NULL для kind='command')
  media_url       text,
  media_type      text,
  media_id        text,

  -- поля события-команды (NULL для kind='media')
  command_id      text,
  command_query   text,

  title           text NOT NULL,
  start_at        timestamptz NOT NULL,
  end_at          timestamptz NOT NULL,
  skip_current    boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'scheduled',
    -- scheduled | processing | completed | failed | missed | cancelled
  attempts        int NOT NULL DEFAULT 0,
  locked_at       timestamptz,
  executed_at     timestamptz,
  error_message   text,
  created_by      text NOT NULL,
  version         int NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (end_at > start_at),
  CHECK (kind IN ('media', 'command')),
  CHECK (
    (kind = 'media'   AND media_url IS NOT NULL AND media_type IS NOT NULL AND media_id IS NOT NULL)
    OR
    (kind = 'command' AND command_id IS NOT NULL AND command_query IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_events_status_start ON scheduled_events (status, start_at);
```

Все времена в UTC (`timestamptz`). Параметризованные запросы везде. Весь SQL живёт в `db.js`.

## 7\. Конфигурация

|Переменная|Назначение|По умолчанию|
|-|-|-|
|`PORT`|порт HTTP|3000|
|`PUBLIC_BASE_URL`|публичный HTTPS-адрес сервиса|— (обязательна)|
|`DATABASE_URL`|Supabase, **Session pooler**|— (обязательна)|
|`CYTUBE_HOST`|например `https://tv.2ch.su`|— (обязательна)|
|`CYTUBE_CHANNEL`|имя канала|— (обязательна)|
|`CYTUBE_CHANNEL_PASSWORD`|пароль канала|—|
|`CYTUBE_USER`, `CYTUBE_PASSWORD`|аккаунт бота|— (обязательны)|
|`CYTUBE_ORIGIN`|для `frame-ancestors` и Origin|= `CYTUBE_HOST`|
|`ADMIN_TOKEN`|включает админку|—|
|`SCHEDULER_TICK_MS`|интервал тика|2000|
|`MISFIRE_GRACE_SEC`|окно опоздания|300|
|`MAX_UPCOMING_PER_USER`|лимит предстоящих событий|10|
|`MAX_FUTURE_DAYS`|горизонт планирования|90|

Без обязательной переменной приложение не стартует и пишет понятное сообщение. Секреты никогда не передаются в браузер. В обычном режиме логирования пароли, токены и полные payloads не выводятся. `DEBUG=1` или `DEBUG=*` включает полную трассировку всех модулей; список через запятую (например, `DEBUG=bot,db`) включает `trace` только для выбранных модулей и их подпапок. Исключения через `-` ограничивают глобальный режим: `DEBUG=*,-db` или `DEBUG=1,-db` оставляют `db` и его подпапки на уровне `info`, а для остальных модулей устанавливают `debug`. Трассировка включает пароли, токены, коды challenge, тела запросов и ответов, а также SQL с параметрами. Кольцевой буфер админки остаётся включённым и хранит до 200 записей: `info+` в обычном режиме и `trace+` при выбранном режиме `DEBUG`. Полные данные также записываются в поле `raw`. Каждая строка содержит `traceId` из `AsyncLocalStorage`; контексты создаются для HTTP-запроса, событий Socket.IO, PM и тика планировщика. При `DEBUG=1` предупреждающий баннер выводится при старте и далее раз в пять минут. При `NODE_ENV=production` запуск с `DEBUG=1` запрещён. Для человекочитаемого вывода используется `npm run dev` с `pino-pretty`.

## 8\. Безопасность (чек-лист)

* Права проверяются на сервере перед каждой записью, источник правды: реестр бота.
* Challenge: 128 бит, одноразовый, TTL 60 с, привязан к сокету.
* Мост в `loader.js`: проверка `origin`, шаблон challenge, адресат PM только бот.
* Бот принимает только PM формата `AUTH:<32 hex>`.
* Никаких исходящих запросов по пользовательским ссылкам.
* Вывод только через `textContent`, схема ссылки `http/https` проверена на сервере.
* Лимиты: размер сообщения, частота, число событий на пользователя.
* Админка: constant-time сравнение токена, заголовок против CSRF, отключена по умолчанию.
* Аккаунт бота отдельный, ранг модератор (2). Не владелец.
* Белый список команд: только явно описанные в `commands.json` принимаются.
* `sanitizeQuery` блокирует опасные паттерны (`/kick`, `/ban` и т. п.).

## 9\. CyTube: протокол Socket.IO

CyTube-сервер (`tv.2ch.su`) соответствует репозиторию [calzoneman/sync](https://github.com/calzoneman/sync). Версия клиента Socket.IO: `^4.8.4`.

**Ключевые события (подтверждены в диагностике):**

| Операция | Клиент → сервер | Сервер → все клиенты |
|-|-|-|
| Добавить в очередь | `socket.emit("queue", {id, type, pos, temp})` | `queue` с `{item: {media, uid, temp, queueby}, after}` |
| Перейти к элементу | `socket.emit("playlistJump", {uid})` | `setCurrent` с `uid`, затем `changeMedia` |
| Ошибка добавления | — | `queueFail` с `{msg, link, id}` |
| Отправить в чат | `socket.emit("chatMsg", {msg, meta:{}})` | `chatMsg` с `{username, msg, time, meta}` |
| Отправить PM | `socket.emit("pm", {to, msg, meta:{}})` | `pm` с `{username, msg, to, time, meta}` |

**`queue` — подтверждение добавления:** после успешного `queue` от клиента сервер рассылает событие `queue` всем клиентам. `item.uid` — уникальный ID элемента в плейлисте, `item.queueby` — имя добавившего. Бот сопоставляет `queueby === своё_имя` и `type + id` для подтверждения.

**`playlistJump` — переход к элементу:** клиент отправляет `{uid}`, сервер рассылает `setCurrent` с этим `uid` и `changeMedia` с метаданными. Требует ранг ≥ `playlistjump`.

## 10\. Развёртывание и известные ограничения

* Запуск: `npm start` (`node src/index.js`). Работает локально (`.env`) и на Render. Специфичных API Render нет, читается только `PORT`. Режим cluster не используется.
* Файловая система хоста для данных не используется.
* `/health` отвечает 200, пока жив HTTP, и показывает состояние `db`, `bot`, `scheduler` в теле. Иначе хостинг будет перезапускать сервис, пока бот оффлайн.
* **Render, бесплатный тариф:** сервис засыпает без входящих запросов (~15 минут), и планировщик останавливается. Для реального использования нужен платный always-on инстанс или VPS.
* **Supabase, бесплатный тариф:** проект ставится на паузу при неактивности. Прямое подключение работает только по IPv6, поэтому используется Session pooler. Transaction pooler (порт 6543) **не подходит** из-за advisory-lock.
* Время работы бота зависит от аптайма сервера. Пропущенные события не наверстываются после окна `MISFIRE_GRACE_SEC`.
* PM-панель видна пользователю при отправке challenge. В MVP это терпимо; описывается в README.
* README содержит пошаговую инструкцию: Supabase → аккаунт бота в CyTube (выдать ранг модератора) → Channel JS → деплой.

## 11\. Этапы (ориентир для одного разработчика: 12–15 рабочих дней)

|#|Этап|Результат|
|-|-|-|
|1|Каркас|`node src/index.js`, Express + Socket.IO на одном порту, БД (с полями `kind`, `command_id`, `command_query` сразу), `/health`|
|2|Бот|Вход, реестр, permissions, реконнект. `queue`, `play` и `send` вызываются тестовым скриптом|
|3|**Планировщик**|Событие, вставленное через SQL, ставится в плейлист вовремя. Проверены рестарт, misfire, ретраи, второй экземпляр. Ядро продукта работает без единой строки UI|
|4|**События-команды**|Команда другому боту в режимах `self` и `link`. Правило «после отправки ретраев нет». Нет ответа за `timeout_sec` → `failed`|
|5|Connector и auth|События, challenge, права. Проверяется простой тестовой HTML-страницей|
|6|Календарь и loader|FullCalendar, форма (переключатель Ссылка / Команда), iframe и мост в реальной комнате|
|7|Админка, README, деплой|Работает на Render или локально, пройдена приёмка|

Подробности этапов — в `docs/development-steps.md`.

## 12\. Критерии приёмки

1. `node src/index.js` запускает всё в одном процессе на одном порту.
2. Бот переподключается после обрыва, реестр и права пересобираются.
3. Календарь открывается без входа на чтение. При оффлайн-боте правка заблокирована, чтение работает.
4. Пользователь без прав получает `forbidden`. Подделать имя нельзя (проверено двумя аккаунтами).
5. Повторное использование challenge, challenge с чужого сокета и истёкший challenge отклоняются.
6. Изменения мгновенно видны в двух браузерах. Устаревший `version` даёт `conflict`.
7. Событие срабатывает в срок (±3 с) и ровно один раз.
8. Рестарт процесса за минуту до старта не теряет событие.
9. Если бот был оффлайн дольше окна опоздания, событие получает `missed` и не выполняется.
10. `skip_current` не удаляет посторонние элементы плейлиста. Недоступное видео и нехватка прав дают `failed` с понятной причиной.
11. Два одновременно запущенных экземпляра не дублируют постановку.
12. XSS в названии и ссылке не исполняется.
13. Админка недоступна без `ADMIN_TOKEN`. Если токен не задан, роута нет.
14. В режиме `self`: в `start_at` в чат уходит ровно одно сообщение. При появлении элемента от целевого бота событие становится `completed`.
15. В режиме `link`: ставится ссылка только от нужного бота. Чужой ответ и недопустимая ссылка игнорируются или дают `failed`.
16. Нет ответа целевого бота за `timeout_sec` → `failed`, повторной отправки нет.
17. Рестарт между отправкой команды и ответом → `failed`, а не повтор.
18. `command_query` с переводом строки, `/kick x`, слишком длинный → отклонён или нормализован.
19. Только команды из `commands.json` принимаются. Произвольный текст в чат отправить нельзя.

## 13\. Отложено на v2 (в схеме и коде не предусматривать заранее)

Повторяющиеся события · часовой пояс комнаты · админ-календарь и настройки в UI · проверка пересечений · идемпотентность по `client_req_id` · проверка наличия медиа в плейлисте при восстановлении · несколько комнат · оповещения в чат · скрытие PM-панели бота ·
