// src/scheduler/engine.js — тик планировщика, misfire, claim, ретраи, восстановление зависших
// Порядок шагов в тике: пропуск просроченных → зависшие processing → проверка бота → claim → выполнение → исход.

import { createLogger, runWithTraceId, short } from '../logger.js';

const log = createLogger('scheduler/engine');
const MAX_ATTEMPTS = 3;
const STUCK_PROCESSING_SEC = 60;

/** Создаёт движок планировщика. */
function createEngine({ db, bot, config, onChange, now = () => new Date() }) {
  const state = { timer: null, isTicking: false, lastIdleSummaryAt: 0 };

  function start() {
    if (state.timer) {
      log.trace({}, 'Планировщик уже запущен');
      return;
    }
    state.timer = setInterval(() => runSafeTick(state, db, bot, config, onChange, now), config.schedulerTickMs);
    log.info({ tickMs: config.schedulerTickMs }, 'Планировщик запущен');
  }

  function stop() {
    if (!state.timer) {
      log.trace({}, 'Планировщик уже остановлен');
      return;
    }
    clearInterval(state.timer);
    state.timer = null;
    log.info({}, 'Планировщик остановлен');
  }

  return {
    start,
    stop,
    isRunning: () => Boolean(state.timer),
    tick: () => runSafeTick(state, db, bot, config, onChange, now),
  };
}

async function runSafeTick(state, db, bot, config, onChange, now) {
  if (state.isTicking) {
    log.warn({}, 'Тик пропущен: предыдущий тик ещё выполняется');
    return;
  }
  state.isTicking = true;
  try {
    await runWithTraceId('scheduler-tick', () => executeTick(state, db, bot, config, onChange, now));
  } catch (err) {
    log.error({ err }, 'Ошибка тика планировщика');
  } finally {
    state.isTicking = false;
  }
}

async function executeTick(state, db, bot, config, onChange, now) {
  const missed = await db.markMissedEvents(config.misfireGraceSec);
  if (missed.length > 0) {
    log.warn({ count: missed.length, eventIds: missed.map((event) => event.id) }, 'Найдены пропущенные события');
    if (log.isLevelEnabled('trace')) {
      log.trace({ events: short(missed), raw: missed }, 'Подробности пропущенных событий');
    }
  }
  notifyBatch(onChange, missed);

  const stuck = await db.failStuckProcessing(STUCK_PROCESSING_SEC);
  if (stuck.length > 0) {
    log.error({ count: stuck.length, eventIds: stuck.map((event) => event.id) }, 'Найдены зависшие события processing');
    if (log.isLevelEnabled('trace')) {
      log.trace({ events: short(stuck), raw: stuck }, 'Подробности зависших событий processing');
    }
  }
  notifyBatch(onChange, stuck);

  if (!bot.isReady()) {
    logIdleSummary(state, 'bot_offline', missed.length, stuck.length);
    return;
  }

  const event = await db.claimNextEvent();
  if (!event) {
    logIdleSummary(state, 'no_scheduled_event', missed.length, stuck.length);
    return;
  }

  log.trace({ eventId: event.id, attempts: event.attempts, raw: event }, 'Событие получено через claim');
  await processEvent(db, bot, config, onChange, now, event);
}

function logIdleSummary(state, reason, missedCount, stuckCount) {
  const currentTime = Date.now();
  if (currentTime - state.lastIdleSummaryAt < 60_000) return;
  state.lastIdleSummaryAt = currentTime;
  log.info({ reason, missedCount, stuckCount }, 'Планировщик проверил очередь: активных событий нет');
}

async function processEvent(db, bot, config, onChange, now, event) {
  log.info({ eventId: event.id, kind: event.kind, attempts: event.attempts, startAt: event.start_at }, 'Начато выполнение события');
  try {
    await dispatchEvent(bot, event);
    const completed = await db.markCompleted(event.id);
    notifyOne(onChange, completed);
    log.info({ eventId: event.id, status: completed?.status }, 'Событие выполнено');
  } catch (err) {
    log.error({ eventId: event.id, err }, 'Ошибка выполнения события');
    if (log.isLevelEnabled('trace')) {
      log.trace({ raw: { event, error: err } }, 'Контекст ошибки выполнения события');
    }
    await handleExecutionError(db, config, onChange, now, event, err);
  }
}

async function dispatchEvent(bot, event) {
  log.trace({ eventId: event.id, kind: event.kind, raw: event }, 'Выбор обработчика события');
  if (event.kind === 'media') {
    await runMedia(bot, event);
    return;
  }
  throw new Error(`Неподдерживаемый тип события: ${event.kind}`);
}

async function runMedia(bot, event) {
  const media = { type: event.media_type, id: event.media_id };
  if (log.isLevelEnabled('trace')) {
    log.trace({ eventId: event.id, media: short(media), skipCurrent: event.skip_current, raw: { event, media } }, 'Выполнение медиа-события');
  }
  if (event.skip_current) {
    const uid = await bot.playlist.queue(media, { pos: 'next', temp: true });
    log.trace({ eventId: event.id, uid }, 'Медиа добавлено следующим элементом');
    await bot.playlist.play(uid);
    return;
  }
  const uid = await bot.playlist.queue(media, { pos: 'end', temp: true });
  log.trace({ eventId: event.id, uid }, 'Медиа добавлено в конец очереди');
}

async function handleExecutionError(db, config, onChange, now, event, err) {
  const canRetry = isTemporaryError(err)
    && event.attempts < MAX_ATTEMPTS
    && isWithinGraceWindow(event, now(), config.misfireGraceSec);

  log.trace({
    eventId: event.id,
    attempts: event.attempts,
    maxAttempts: MAX_ATTEMPTS,
    canRetry,
    raw: { event, error: err },
  }, 'Определён исход ошибки выполнения');

  if (canRetry) {
    const requeued = await db.requeueEvent(event.id, err.message);
    notifyOne(onChange, requeued);
    log.warn({ eventId: event.id, attempts: event.attempts, error: err.message }, 'Событие возвращено в очередь');
    return;
  }

  const failed = await db.markFailed(event.id, err.message);
  notifyOne(onChange, failed);
  log.error({ eventId: event.id, attempts: event.attempts, error: err.message, raw: { event, error: err } }, 'Событие помечено как failed');
}

function isTemporaryError(err) {
  if (err?.temporary) return true;
  const message = String(err?.message || '');
  return message.includes('Таймаут') || message.includes('не подключён');
}

function isWithinGraceWindow(event, currentTime, graceSec) {
  const deadlineMs = new Date(event.start_at).getTime() + graceSec * 1000;
  return currentTime.getTime() <= deadlineMs;
}

function notifyBatch(onChange, events) {
  if (!Array.isArray(events)) return;
  if (events.length > 0 && log.isLevelEnabled('trace')) {
    log.trace({ count: events.length, events: short(events), raw: events }, 'Рассылка пачки изменений планировщика');
  }
  for (const event of events) {
    notifyOne(onChange, event);
  }
}

function notifyOne(onChange, event) {
  if (!event || !onChange) return;
  try {
    log.trace({ eventId: event.id, status: event.status, raw: event }, 'Вызов onChange');
    onChange('upsert', event);
  } catch (err) {
    log.error({ eventId: event.id, err, raw: event }, 'Ошибка подписчика onChange');
  }
}

export { createEngine };
