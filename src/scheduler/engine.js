// src/scheduler/engine.js — тик планировщика, misfire, claim, ретраи, восстановление зависших
// Порядок шагов в тике: пропуск просроченных → зависшие processing → проверка бота → claim → выполнение → исход.

import { logger } from '../logger.js';

const MAX_ATTEMPTS = 3;
const STUCK_PROCESSING_SEC = 60;

/** Создаёт движок планировщика. */
function createEngine({ db, bot, config, onChange, now = () => new Date() }) {
  const state = { timer: null, isTicking: false };

  function start() {
    if (state.timer) return;
    state.timer = setInterval(() => runSafeTick(state, db, bot, config, onChange, now), config.schedulerTickMs);
    logger.info('scheduler', `Планировщик запущен (тик ${config.schedulerTickMs} мс)`);
  }

  function stop() {
    if (!state.timer) return;
    clearInterval(state.timer);
    state.timer = null;
    logger.info('scheduler', 'Планировщик остановлен');
  }

  return {
    start,
    stop,
    isRunning: () => Boolean(state.timer),
    tick: () => runSafeTick(state, db, bot, config, onChange, now),
  };
}

async function runSafeTick(state, db, bot, config, onChange, now) {
  if (state.isTicking) return;
  state.isTicking = true;
  try {
    await executeTick(db, bot, config, onChange, now);
  } catch (err) {
    logger.error('scheduler', `Ошибка тика: ${err.message}`);
  } finally {
    state.isTicking = false;
  }
}

async function executeTick(db, bot, config, onChange, now) {
  const missed = await db.markMissedEvents(config.misfireGraceSec);
  notifyBatch(onChange, missed);

  const stuck = await db.failStuckProcessing(STUCK_PROCESSING_SEC);
  notifyBatch(onChange, stuck);

  if (!bot.isReady()) return;

  const event = await db.claimNextEvent();
  if (!event) return;

  await processEvent(db, bot, config, onChange, now, event);
}

async function processEvent(db, bot, config, onChange, now, event) {
  try {
    await dispatchEvent(bot, event);
    const completed = await db.markCompleted(event.id);
    notifyOne(onChange, completed);
    logger.info('scheduler', `Событие ${event.id} выполнено`);
  } catch (err) {
    await handleExecutionError(db, config, onChange, now, event, err);
  }
}

async function dispatchEvent(bot, event) {
  if (event.kind === 'media') {
    await runMedia(bot, event);
    return;
  }
  throw new Error(`Неподдерживаемый тип события: ${event.kind}`);
}

async function runMedia(bot, event) {
  const media = { type: event.media_type, id: event.media_id };
  if (event.skip_current) {
    const uid = await bot.playlist.queue(media, { pos: 'next', temp: true });
    await bot.playlist.play(uid);
    return;
  }
  await bot.playlist.queue(media, { pos: 'end', temp: true });
}

async function handleExecutionError(db, config, onChange, now, event, err) {
  const canRetry = isTemporaryError(err)
    && event.attempts < MAX_ATTEMPTS
    && isWithinGraceWindow(event, now(), config.misfireGraceSec);

  if (canRetry) {
    const requeued = await db.requeueEvent(event.id, err.message);
    notifyOne(onChange, requeued);
    logger.warn('scheduler', `Событие ${event.id} возвращено в очередь (попытка ${event.attempts}): ${err.message}`);
    return;
  }

  const failed = await db.markFailed(event.id, err.message);
  notifyOne(onChange, failed);
  logger.error('scheduler', `Событие ${event.id} завершилось ошибкой: ${err.message}`);
}

function isTemporaryError(err) {
  if (err?.temporary) return true;
  const msg = String(err?.message || '');
  return msg.includes('Таймаут') || msg.includes('не подключён');
}

function isWithinGraceWindow(event, currentTime, graceSec) {
  const deadlineMs = new Date(event.start_at).getTime() + graceSec * 1000;
  return currentTime.getTime() <= deadlineMs;
}

function notifyBatch(onChange, events) {
  if (!Array.isArray(events)) return;
  for (const event of events) {
    notifyOne(onChange, event);
  }
}

function notifyOne(onChange, event) {
  if (!event || !onChange) return;
  try {
    onChange('upsert', event);
  } catch (err) {
    logger.error('scheduler', `Ошибка подписчика onChange: ${err.message}`);
  }
}

export { createEngine };
