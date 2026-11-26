# Контекст проекта для следующего агента

**Текущий этап:** Этап 3 «Планировщик (ядро продукта)» — **завершён**.
**Следующий этап:** Этап 4 «События-команды для другого бота» (см. `docs/development-steps.md`).

## Что уже реализовано (Этапы 1–3)

### Этап 1 («Каркас») & Этап 2 («Бот»)
- `src/config.js`, `src/logger.js`, `src/web.js` (`/health` со статусами `db`, `bot`, `scheduler`), `src/index.js`.
- `src/bot/` (`registry.js`, `client.js`, `playlist.js`, `chat.js`, `index.js`) + `scripts/try-queue.js`.

### Этап 3 («Планировщик»)
- `src/scheduler/media-link.js` — `parseMediaLink(rawUrl)` для `yt`, `vi`, `dm`, `fi` без сетевых запросов.
- `src/db.js` — `acquireLeaderLock()` на выделенном соединении (`pg_try_advisory_lock`) + SQL-методы планировщика: `markMissedEvents`, `failStuckProcessing`, `claimNextEvent` (`FOR UPDATE SKIP LOCKED`), `markCompleted`, `markFailed`, `requeueEvent`.
- `src/scheduler/engine.js` — `createEngine`: тик каждые `SCHEDULER_TICK_MS`, misfire (`missed` даже при оффлайн-боте), зависшие `processing` (> 60 с) → `failed`, `runMedia` (в конец или `pos: 'next'` + `play(uid)` при `skip_current`), ретраи до 3 раз при временных ошибках в пределах окна, `onChange`.
- `src/scheduler/index.js` — фасад `createScheduler({ db, bot, config, now })`.
- `src/index.js` — `acquireLeaderLock()` вызывается до `bot.start()` и `scheduler.start()`.

## Что проверено

- `npm run lint` — 0 ошибок.
- `npm test` — 30/30 тестов пройдено (включая `tests/media-link.test.js` и `tests/engine.test.js` с поддельным временем и поддельным `playlist`).
- Живой прогон с двумя одновременно запущенными экземплярами и реальной вставкой в SQL (описанный в «Готово, когда» этапа 3) не запускался в этом шаге — проверено юнит-тестами и кодом `acquireLeaderLock` / `FOR UPDATE SKIP LOCKED`.

## Что делать на Этапе 4 («События-команды для другого бота»)

1. Создать `config/commands.json` (белый список команд с `id`, `bot_name`, `template`, `description`, `mode`, `timeout_sec`, `min_rank`).
2. Создать `src/scheduler/commands.js`: загрузка и валидация `commands.json` при старте, `sanitizeQuery` (обрезка, замена `\n`, лимит 200 символов, блокировка `/kick`, `/ban` и т. п.), `buildText(template, query)`.
3. Добавить ветку `runCommand` в `src/scheduler/engine.js`:
   - режим `self`: `bot.chat.waitQueueBy(cmd.bot_name, timeoutMs)` (подписка до отправки!) → `bot.chat.send(text)`;
   - режим `link`: `bot.chat.waitChatLink(cmd.bot_name, timeoutMs)` (подписка до отправки!) → `bot.chat.send(text)` → `parseMediaLink(url)` → `bot.playlist.queue(...)` (и `play(uid)` если `skip_current`);
   - правило: **после отправки команды в чат ретраев нет** (любая ошибка/таймаут после `send` → `failed`).
4. Написать юнит-тесты для `commands.js` и ветки `runCommand` в `engine.test.js`.
