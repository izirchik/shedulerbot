# Контекст проекта для следующего агента

**Текущий этап:** Этап 3 «Планировщик (ядро продукта)» — **завершён и проверен аудитом кода**.
**Следующий этап:** Этап 4 «События-команды для другого бота» (см. `docs/development-steps.md`).

## Что уже реализовано (Этапы 1–3)

### Этап 1 («Каркас») & Этап 2 («Бот»)
- `src/config.js`, `src/logger.js`, `src/web.js` (`/health` со статусами `db`, `bot`, `scheduler`), `src/index.js`.
- `PUBLIC_BASE_URL` теперь, как требует ТЗ, обязательна. HTTP-сервер начинает слушать до получения leader-lock; бот и планировщик запускаются только после lock.
- `src/bot/` (`registry.js`, `client.js`, `playlist.js`, `chat.js`, `index.js`) + `scripts/try-queue.js`.
- `queueFail` от другого медиа больше не прерывает ожидание подтверждения собственного `queue`.

### Этап 3 («Планировщик»)
- `src/scheduler/media-link.js` — `parseMediaLink(rawUrl)` для `yt`, `vi`, `dm`, `fi` без сетевых запросов.
- `src/db.js` — `acquireLeaderLock()` на выделенном соединении (`pg_try_advisory_lock`) + SQL-методы планировщика: `markMissedEvents`, `failStuckProcessing`, `claimNextEvent` (`FOR UPDATE SKIP LOCKED`), `markCompleted`, `markFailed`, `requeueEvent`.
- `src/scheduler/engine.js` — `createEngine`: тик каждые `SCHEDULER_TICK_MS`, misfire (`missed` даже при оффлайн-боте), зависшие `processing` (> 60 с) → `failed`, `runMedia` (в конец или `pos: 'next'` + `play(uid)` при `skip_current`), ретраи до 3 раз при временных ошибках в пределах окна, `onChange`.
- `src/scheduler/index.js` — фасад `createScheduler({ db, bot, config, now })`.
- `src/index.js` — `acquireLeaderLock()` вызывается до `bot.start()` и `scheduler.start()`.
- Отладка реестра завершена: `DEBUG_REGISTRY=1` документирован в `.env.example`, `GET /health` включает `registry` со снимком пользователей, permissions, `playlistLocked`, `openqueue`, состояниями DB и подключения бота. Реестр читает `channelOpts` / `setChannelOpts`, если CyTube присылает `openqueue`.
- Исключение в подписчике `onChange` логируется и больше не меняет уже завершённое событие на `failed`.
- `src/logger.js`: `DEBUG=*,-db` и `DEBUG=1,-db` включают `debug` для всех модулей, кроме `db` и его подпапок (`info`); остальные форматы DEBUG сохраняют прежнее поведение.

## Что проверено

- ESLint для `src/` и `tests/` — 0 ошибок.
- Node test runner — 36/36 тестов пройдено, включая новые проверки `DEBUG_REGISTRY`, обязательности `PUBLIC_BASE_URL`, `/health`, snapshot реестра и фильтрации чужого `queueFail`.
- Живой прогон с двумя одновременно запущенными экземплярами и реальной вставкой в SQL (описанный в «Готово, когда» этапа 3) не запускался в этом шаге — результат подтверждён юнит-тестами и ревизией `acquireLeaderLock` / `FOR UPDATE SKIP LOCKED`.

## Что делать на Этапе 4 («События-команды для другого бота»)

1. Создать `config/commands.json` (белый список команд с `id`, `bot_name`, `template`, `description`, `mode`, `timeout_sec`, `min_rank`).
2. Создать `src/scheduler/commands.js`: загрузка и валидация `commands.json` при старте, `sanitizeQuery` (обрезка, замена `\n`, лимит 200 символов, блокировка `/kick`, `/ban` и т. п.), `buildText(template, query)`.
3. Добавить ветку `runCommand` в `src/scheduler/engine.js`:
   - режим `self`: `bot.chat.waitQueueBy(cmd.bot_name, timeoutMs)` (подписка до отправки!) → `bot.chat.send(text)`;
   - режим `link`: `bot.chat.waitChatLink(cmd.bot_name, timeoutMs)` (подписка до отправки!) → `bot.chat.send(text)` → `parseMediaLink(url)` → `bot.playlist.queue(...)` (и `play(uid)` если `skip_current`);
   - правило: **после отправки команды в чат ретраев нет** (любая ошибка/таймаут после `send` → `failed`).
4. Написать юнит-тесты для `commands.js` и ветки `runCommand` в `engine.test.js`.
