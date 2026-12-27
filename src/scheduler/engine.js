// src/scheduler/engine.js — таймер ближайшего RAM-события, выполнение и безопасные ретраи.
// Путь: планирование ближайшего срока → durable marker → CyTube → сохранение результата → перепланирование.
// Не опрашивает PostgreSQL; очередь читается из RAM, SQL вызывается только при переходе статуса.

import { createLogger, runWithTraceId, short } from '../logger.js';

const log = createLogger('scheduler/engine');
// Три попытки — действующая политика планировщика; каждая считается после durable claim.
const MAX_ATTEMPTS = 3;
// Максимум таймера Node.js; большие интервалы разбиваются безопасным повторным расчётом.
const MAX_TIMER_DELAY_MS = 2_147_000_000;
// Запас ожидания события queue от медиабота после его ответа об успехе при skip_current (5 с в мс).
const COMMAND_SKIP_QUEUE_WAIT_MS = 5_000;

/**
 * Возвращает текущее локальное время для расчёта ближайшего запуска.
 * @returns {Date} Текущая дата.
 */
function getCurrentTime() {
  return new Date();
}

/**
 * Создаёт движок, который выполняет только RAM-проверки между статусными записями.
 * @param {object} options RAM-хранилище, бот, конфигурация и callback изменений.
 * @returns {object} Методы запуска, остановки, состояния и ручного тика.
 */
function createEngine({
  store,
  bot,
  moovieApi = null,
  config,
  onChange,
  now = getCurrentTime,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const runtime = {
    timer: null,
    isStarted: false,
    isTicking: false,
    activeTick: null,
    retryEventId: null,
    retryNotBeforeAt: 0,
    moovieApi,
  };

  /**
   * Запускает таймер ближайшего scheduled-события.
   * @returns {void} Ничего не возвращает.
   */
  function start() {
    if (runtime.isStarted) {
      log.trace({}, 'Планировщик уже запущен');
      return;
    }
    runtime.isStarted = true;
    scheduleNext(runtime, store, bot, config, onChange, now, setTimer, clearTimer);
    log.info({}, 'Планировщик запущен');
  }

  /**
   * Пересчитывает одноразовый таймер после изменения расписания или доступности бота.
   * @returns {void} Ничего не возвращает.
   */
  function reschedule() {
    if (!runtime.isStarted || runtime.isTicking) return;
    scheduleNext(runtime, store, bot, config, onChange, now, setTimer, clearTimer);
  }

  /**
   * Останавливает ожидающий таймер и дожидается активного события.
   * @returns {Promise<void>} Завершается после активного тика.
   */
  async function stop() {
    if (runtime.timer !== null) {
      clearTimer(runtime.timer);
      runtime.timer = null;
    }
    runtime.isStarted = false;
    if (runtime.activeTick) {
      await runtime.activeTick;
    }
    log.info({}, 'Планировщик остановлен');
  }

  return {
    start,
    stop,
    reschedule,
    notifyAvailabilityChanged: reschedule,
    /**
     * Возвращает состояние движка.
     * @returns {boolean} Признак работающего планировщика.
     */
    isRunning: () => runtime.isStarted,
    /**
     * Обрабатывает due-событие немедленно, сохраняя защиту от параллельных тиков.
     * @returns {Promise<void>} Завершается после обработки тика.
     */
    tick: () => runSafeTick(runtime, store, bot, config, onChange, now, setTimer, clearTimer),
  };
}

/**
 * Устанавливает одноразовый таймер ближайшего события без периодического опроса.
 * @param {object} runtime Состояние таймера и безопасного повтора.
 * @param {object} store RAM-хранилище расписания.
 * @param {object} bot Интерфейс состояния и операций бота.
 * @param {object} config Настройки окна опоздания и задержки безопасного повтора.
 * @param {Function} onChange Callback рассылки изменений календаря.
 * @param {() => Date} now Источник текущего времени.
 * @param {Function} setTimer Устанавливает одноразовый таймер.
 * @param {Function} clearTimer Отменяет ранее установленный таймер.
 * @returns {void} Ничего не возвращает.
 */
function scheduleNext(runtime, store, bot, config, onChange, now, setTimer, clearTimer) {
  if (runtime.timer !== null) {
    clearTimer(runtime.timer);
    runtime.timer = null;
  }
  if (!runtime.isStarted) return;

  const event = store.getNextScheduledEvent();
  if (!event) return;

  const currentTime = now().getTime();
  const startTime = new Date(event.start_at).getTime();
  let wakeTime = startTime;
  if (!bot.isReady()) {
    // Состояние бота перепланирует timer раньше; без него просыпаемся только на границе grace.
    wakeTime = startTime + config.misfireGraceSec * 1000;
  }
  if (runtime.retryEventId === event.id && startTime <= currentTime) {
    wakeTime = Math.max(wakeTime, runtime.retryNotBeforeAt);
  }

  const delayMs = Math.max(0, Math.min(wakeTime - currentTime, MAX_TIMER_DELAY_MS));
  runtime.timer = setTimer(
    /**
     * Запускает обработку события после срабатывания одноразового таймера.
     * @returns {void} Ничего не возвращает.
     */
    () => {
      runtime.timer = null;
      void runSafeTick(runtime, store, bot, config, onChange, now, setTimer, clearTimer);
    },
    delayMs,
  );
  log.debug({ eventId: event.id, delayMs, startAt: event.start_at }, 'Запланирован таймер ближайшего события');
}

/**
 * Выполняет наступившую задачу и перехватывает ошибку верхнего уровня.
 * @param {object} runtime Состояние таймера и текущего тика.
 * @param {object} store RAM-хранилище расписания.
 * @param {object} bot Интерфейс состояния и операций бота.
 * @param {object} config Настройки интервала и допустимого опоздания.
 * @param {Function} onChange Callback рассылки изменений календаря.
 * @param {() => Date} now Источник текущего времени.
 * @param {Function} setTimer Устанавливает одноразовый таймер.
 * @param {Function} clearTimer Отменяет ранее установленный таймер.
 * @returns {Promise<void>} Завершается после обработки тика.
 */
async function runSafeTick(runtime, store, bot, config, onChange, now, setTimer, clearTimer) {
  if (runtime.isTicking) {
    log.warn({}, 'Тик пропущен: предыдущий тик ещё выполняется');
    return;
  }
  runtime.isTicking = true;
  runtime.activeTick = runWithTraceId(
    'scheduler-tick',
    /**
     * Выполняет шаги тика внутри его trace-контекста.
     * @returns {Promise<void>} Завершается после исполнения due-события.
     */
    () => executeTick(runtime, store, bot, config, onChange, now),
  );
  try {
    await runtime.activeTick;
  } catch (err) {
    log.error({ err }, 'Ошибка тика планировщика');
    const nextEvent = store.getNextScheduledEvent();
    if (nextEvent) {
      runtime.retryEventId = nextEvent.id;
      runtime.retryNotBeforeAt = now().getTime() + config.schedulerRetryDelayMs;
    }
  } finally {
    runtime.isTicking = false;
    runtime.activeTick = null;
    if (runtime.isStarted) scheduleNext(runtime, store, bot, config, onChange, now, setTimer, clearTimer);
  }
}

/**
 * Обрабатывает просрочки и одно due-событие из RAM.
 * @param {object} runtime Состояние таймера и текущего тика.
 * @param {object} store RAM-хранилище расписания.
 * @param {object} bot Интерфейс состояния и операций бота.
 * @param {object} config Настройки планировщика.
 * @param {Function} onChange Callback рассылки изменений календаря.
 * @param {() => Date} now Источник текущего времени.
 * @returns {Promise<void>} Завершается после выполнения выбранного события.
 */
async function executeTick(runtime, store, bot, config, onChange, now) {
  const missed = await store.markMissedEvents(config.misfireGraceSec);
  if (missed.length > 0) {
    log.warn({
      count: missed.length,
      eventIds: short(missed.map(
        /**
         * Возвращает идентификатор события для компактной записи в лог.
         * @param {object} event Пропущенное событие.
         * @returns {string} Идентификатор события.
         */
        (event) => event.id,
      )),
    }, 'Найдены пропущенные события');
    if (log.isLevelEnabled('trace')) {
      log.trace({ events: short(missed), raw: missed }, 'Подробности пропущенных событий');
    }
  }
  notifyBatch(onChange, missed);

  if (!bot.isReady()) {
    return;
  }

  const event = await store.claimNextEvent();
  if (!event) return;

  if (runtime.retryEventId === event.id) {
    runtime.retryEventId = null;
    runtime.retryNotBeforeAt = 0;
  }
  notifyOne(onChange, event);
  log.debug({ eventId: event.id, attempts: event.attempts }, 'Событие получено через claim');
  if (log.isLevelEnabled('trace')) {
    log.trace({ raw: event }, 'Полные данные события, полученного через claim');
  }
  await processEvent(runtime, store, bot, config, onChange, now, event);
}

/**
 * Выполняет закреплённое событие и сохраняет подтверждённый или ошибочный исход.
 * @param {object} runtime Состояние безопасного повтора и активного тика.
 * @param {object} store RAM-хранилище расписания.
 * @param {object} bot Интерфейс операций с CyTube.
 * @param {object} config Настройки повторов.
 * @param {Function} onChange Callback рассылки изменений календаря.
 * @param {() => Date} now Источник текущего времени.
 * @param {object} event Закреплённое событие со статусом processing.
 * @returns {Promise<void>} Завершается после сохранения результата.
 * @throws {Error} Передаёт ошибку сохранения completed, failed или scheduled.
 */
async function processEvent(runtime, store, bot, config, onChange, now, event) {
  log.info({ eventId: event.id, kind: event.kind, attempts: event.attempts, startAt: event.start_at }, 'Начато выполнение события');
  try {
    const result = await dispatchEvent(store, bot, runtime.moovieApi, config, onChange, event);
    await saveDispatchSuccess(store, onChange, event, result);
  } catch (err) {
    log.error({ eventId: event.id, err }, 'Ошибка выполнения события');
    if (log.isLevelEnabled('trace')) {
      log.trace({ raw: { event, error: err } }, 'Контекст ошибки выполнения события');
    }
    await handleExecutionError(runtime, store, config, onChange, now, event, err);
  }
}

/**
 * Сохраняет успешный исход выполнения: completed либо command_sent с логом бота.
 * @param {object} store RAM-хранилище расписания.
 * @param {Function} onChange Callback рассылки изменений календаря.
 * @param {object} event Выполненное событие.
 * @param {{outcome?: string, botLog?: string} | undefined} result Результат обработчика события.
 * @returns {Promise<void>} Завершается после сохранения финального статуса и рассылки.
 */
async function saveDispatchSuccess(store, onChange, event, result) {
  const saved = result?.outcome === 'command_sent'
    ? await store.markCommandSent(event.id, result.botLog || '')
    : await store.markCompleted(event.id);
  if (!saved) {
    log.warn({ eventId: event.id }, 'Внешнее действие завершилось после удаления или изменения события; результат не сохранён');
    return;
  }
  notifyOne(onChange, saved);
  log.info({ eventId: event.id, status: saved.status }, 'Событие завершено');
}

/**
 * Выбирает обработчик по виду события.
 * @param {object} store RAM-хранилище расписания для промежуточного статуса command_sent.
 * @param {object} bot Интерфейс операций с CyTube.
 * @param {object} config Настройки целевого медиабота и времени ожидания ответа.
 * @param {Function} onChange Callback рассылки изменений календаря.
 * @param {object} event Событие со статусом processing.
 * @returns {Promise<{outcome: string, botLog?: string}>} Итог внешнего действия.
 * @throws {Error} Бросает ошибку для неподдерживаемого типа события или неудачи выполнения.
 */
async function dispatchEvent(store, bot, moovieApi, config, onChange, event) {
  log.trace({ eventId: event.id, kind: event.kind, raw: event }, 'Выбор обработчика события');
  if (event.kind === 'media') {
    await runMedia(bot, event);
    return { outcome: 'completed' };
  }
  if (event.kind === 'command') {
    return runCommand(store, bot, config, onChange, event);
  }
  if (event.kind === 'moovieapi') {
    await runMoovieApi(bot, moovieApi, event);
    return { outcome: 'completed' };
  }
  throw new Error(`Неподдерживаемый тип события: ${event.kind}`);
}

/**
 * Получает свежую мультиссылку от moovieapi и добавляет медиа в плейлист CyTube.
 * @param {object} bot Интерфейс операций с CyTube.
 * @param {object | null} moovieApi Клиент moovieapi.
 * @param {object} event Событие вида moovieapi со статусом processing.
 * @returns {Promise<void>} Завершается после постановки всех полученных элементов.
 * @throws {Error} Бросает ошибку при отсутствии клиента, пустом resolve или сбое CyTube.
 */
async function runMoovieApi(bot, moovieApi, event) {
  if (!moovieApi?.isConfigured()) {
    throw new Error('Интеграция с moovieapi не настроена (settings.moovieapi_url)');
  }
  const spec = {
    rezka_url: event.rezka_url,
    translators: event.media_spec?.translators,
    items: event.media_spec?.items,
    username: event.created_by,
  };
  const resolved = await moovieApi.resolveMedia(spec);
  const readyItems = extractResolvedMedia(resolved);
  if (readyItems.length === 0) {
    const firstError = resolved?.errors?.[0]?.error || 'moovieapi не вернул ни одной рабочей ссылки';
    throw new Error(firstError);
  }
  await queueResolvedItems(bot, event, readyItems);
}

/**
 * Отбирает из ответа moovieapi элементы с готовой ссылкой для очереди CyTube.
 * @param {object} resolved Ответ POST /api/media/resolve.
 * @returns {Array<{type: string, id: string}>} Список медиа-объектов для bot.playlist.queue.
 */
function extractResolvedMedia(resolved) {
  const items = Array.isArray(resolved?.items) ? resolved.items : [];
  const result = [];
  for (const item of items) {
    const mediaId = item?.playlist_url || item?.multi_url;
    if (!item?.ok || !mediaId) continue;
    const mediaType = item.playlist_url ? (item.playlist_type || 'cm') : 'fi';
    result.push({ type: mediaType, id: mediaId });
  }
  return result;
}

/**
 * Ставит все собранные мультиссылки в очередь CyTube с учётом skip_current.
 * @param {object} bot Интерфейс операций с CyTube.
 * @param {object} event Событие расписания.
 * @param {Array<{type: string, id: string}>} mediaList Список медиа для постановки.
 * @returns {Promise<void>} Завершается после подтверждения всех операций queue/play.
 */
async function queueResolvedItems(bot, event, mediaList) {
  for (let index = 0; index < mediaList.length; index += 1) {
    const media = mediaList[index];
    const shouldSkip = Boolean(event.skip_current) && index === 0;
    const pos = shouldSkip ? 'next' : 'end';
    const uid = await bot.playlist.queue(media, { pos, temp: true });
    log.trace({ eventId: event.id, index, uid, pos }, 'Элемент moovieapi добавлен в очередь');
    if (shouldSkip) {
      await bot.playlist.play(uid);
    }
  }
}

/**
 * Отправляет команду целевому медиаботу в PM с суффиксом `;byuser=username` (если задан `created_by`),
 * обновляет статус command_sent при ответах и при skip_current переключает воспроизведение на первый добавленный медиаботом элемент.
 * @param {object} store RAM-хранилище расписания.
 * @param {object} bot Интерфейс операций с CyTube.
 * @param {object} config Настройки mediabotName, времени ожидания и регулярных выражений ответа.
 * @param {Function} onChange Callback рассылки изменений календаря.
 * @param {object} event Событие-команда со статусом processing.
 * @returns {Promise<{outcome: string, botLog: string, queuedUid?: number | null}>} Итог ожидания (completed или command_sent) и лог ответов.
 * @throws {Error} Если медиабот не задан, оффлайн, промолчал, вернул ошибку или не удалось переключить элемент.
 */
async function runCommand(store, bot, config, onChange, event) {
  if (!config.mediabotName) {
    throw new Error('Целевой медиабот не задан в конфигурации (mediabot_name)');
  }

  const waitTimeMs = config.botResponseWaitTimeSec * 1000;
  const author = String(event.created_by || '').trim();
  const commandText = author ? `${event.command_query};byuser=${author}` : event.command_query;
  let progressChain = Promise.resolve();
  let isFinished = false;
  log.info({
    eventId: event.id,
    mediabotName: config.mediabotName,
    waitTimeSec: config.botResponseWaitTimeSec,
    skipCurrent: Boolean(event.skip_current),
  }, 'Выполнение события-команды через PM целевому боту');
  let result;

  try {
    result = await bot.sendCommandPm({
      targetBotName: config.mediabotName,
      commandText,
      timeoutMs: waitTimeMs,
      successRegex: config.botResponseSuccessRegex,
      errorRegex: config.botResponseErrorRegex,
      onBotReply: (botLog) => {
        progressChain = progressChain.then(() => (
          isFinished ? undefined : persistCommandSentProgress(store, onChange, event.id, botLog)
        ));
      },
    });


  } finally {
    isFinished = true;
    await progressChain;
  }
  if (event.skip_current) {
    await playQueuedCommandMedia(bot, config, event, result);
  }
  return result;
}

/**
 * Переключает воспроизведение на первый элемент, добавленный целевым медиаботом при skip_current.
 * Если успешный PM пришёл чуть раньше события queue, ждёт queue короткое окно COMMAND_SKIP_QUEUE_WAIT_MS.
 * @param {object} bot Интерфейс операций с CyTube.
 * @param {object} config Настройки целевого медиабота.
 * @param {object} event Событие-команда со включённым skip_current.
 * @param {{outcome: string, queuedUid?: number | null}} result Результат отправки PM-команды.
 * @returns {Promise<void>} Завершается после jumpTo либо предупреждения, если элемент не поступил.
 * @throws {Error} Пробрасывает ошибку bot.playlist.play, если переключение не удалось.
 */
async function playQueuedCommandMedia(bot, config, event, result) {
  let uid = result?.queuedUid ?? null;
  if (uid === null && result?.outcome === 'completed' && bot.chat?.waitQueueBy) {
    try {
      uid = await bot.chat.waitQueueBy(config.mediabotName, COMMAND_SKIP_QUEUE_WAIT_MS);
    } catch (err) {
      log.warn({ eventId: event.id, mediabotName: config.mediabotName, err }, 'skip_current не выполнен: элемент от медиабота не появился в плейлисте');
      return;
    }
  }
  if (uid === null) {
    log.warn({ eventId: event.id, mediabotName: config.mediabotName, outcome: result?.outcome }, 'skip_current не выполнен: медиабот не добавил элемент за время ожидания');
    return;
  }
  log.info({ eventId: event.id, uid }, 'Переключение воспроизведения на элемент, добавленный медиаботом');
  await bot.playlist.play(uid);
}

/**
 * Переводит событие в серый статус command_sent при первом и последующих ответах медиабота.
 * @param {object} store RAM-хранилище расписания.
 * @param {Function} onChange Callback рассылки изменений календаря.
 * @param {string} eventId Идентификатор события.
 * @param {string} botLog Накопленный лог сообщений от медиабота.
 * @returns {Promise<void>} Завершается после записи и рассылки промежуточного состояния.
 */
async function persistCommandSentProgress(store, onChange, eventId, botLog) {
  try {
    const updated = await store.markCommandSent(eventId, botLog);
    if (updated) notifyOne(onChange, updated);
  } catch (err) {
    log.warn({ eventId, err }, 'Не удалось сохранить промежуточный лог command_sent');
  }
}

/**
 * Добавляет медиа следующим после текущего элемента и при skip_current сразу переключает воспроизведение.
 * @param {object} bot Интерфейс операций с CyTube.
 * @param {object} event Медиа-событие со статусом processing.
 * @returns {Promise<void>} Завершается после подтверждения нужных операций.
 */
async function runMedia(bot, event) {
  const media = { type: event.media_type, id: event.media_id };
  if (log.isLevelEnabled('trace')) {
    log.trace({ eventId: event.id, media: short(media), skipCurrent: event.skip_current, raw: { event, media } }, 'Выполнение медиа-события');
  }
  const uid = await bot.playlist.queue(media, { pos: 'next', temp: true });
  log.trace({ eventId: event.id, uid }, 'Медиа добавлено следующим элементом');
  if (event.skip_current) {
    await bot.playlist.play(uid);
  }
}

/**
 * Повторяет только подтверждённо безопасные ошибки до отправки внешнего действия.
 * @param {object} runtime Состояние безопасного повтора и активного тика.
 * @param {object} store RAM-хранилище расписания.
 * @param {object} config Настройки допустимого опоздания.
 * @param {Function} onChange Callback рассылки изменений календаря.
 * @param {() => Date} now Источник текущего времени.
 * @param {object} event Закреплённое событие со статусом processing.
 * @param {Error} err Ошибка операции с признаком безопасного повтора.
 * @returns {Promise<void>} Завершается после сохранения failed или requeue.
 * @throws {Error} Передаёт ошибку сохранения перехода статуса.
 */
async function handleExecutionError(runtime, store, config, onChange, now, event, err) {
  const canRetry = err?.safeToRetry === true
    && isTemporaryError(err)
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
    await requeueAfterSafeError(runtime, store, onChange, now, config, event, err);
    return;
  }

  await saveExecutionFailure(store, onChange, event, err);
}

/**
 * Возвращает событие в очередь только если его удаление не произошло во время внешнего вызова.
 * @param {object} runtime Состояние безопасного повтора.
 * @param {object} store RAM-хранилище и переходы статусов.
 * @param {Function} onChange Callback рассылки изменений календаря.
 * @param {() => Date} now Источник текущего времени.
 * @param {object} config Настройки задержки безопасного повтора.
 * @param {object} event Выполнявшееся событие.
 * @param {Error} err Подтверждённо безопасная ошибка внешнего вызова.
 * @returns {Promise<void>} Завершается после обновления очереди или предупреждения об удалённой записи.
 * @throws {Error} Передаёт ошибку записи безопасного повтора.
 */
async function requeueAfterSafeError(runtime, store, onChange, now, config, event, err) {
  const requeued = await store.requeueEvent(event.id, err.message);
  if (!requeued) {
    log.warn({ eventId: event.id }, 'Ошибка выполнения получена после удаления или изменения события; повтор не запланирован');
    return;
  }
  notifyOne(onChange, requeued);
  runtime.retryEventId = event.id;
  runtime.retryNotBeforeAt = now().getTime() + config.schedulerRetryDelayMs;
  log.warn({
    eventId: event.id,
    attempts: event.attempts,
    error: short(err.message),
  }, 'Событие возвращено в очередь');
}

/**
 * Сохраняет ошибочный исход и отмечает внешнюю неопределённость только для существующей записи.
 * @param {object} store RAM-хранилище и переходы статусов.
 * @param {Function} onChange Callback рассылки изменений календаря.
 * @param {object} event Выполнявшееся событие.
 * @param {Error} err Ошибка выполнения внешнего действия.
 * @returns {Promise<void>} Завершается после сохранения failed или предупреждения об удалённой записи.
 * @throws {Error} Передаёт ошибку сохранения неуспешного перехода.
 */
async function saveExecutionFailure(store, onChange, event, err) {
  const errorMessage = err?.externalEffectStarted && !err?.effectRejected
    ? `Результат действия в CyTube неизвестен; автоматический повтор запрещён: ${err.message}`
    : err.message;
  const failed = await store.markFailed(event.id, errorMessage);
  if (!failed) {
    log.warn({ eventId: event.id }, 'Ошибка выполнения не сохранена: событие уже удалено или изменено');
    return;
  }
  notifyOne(onChange, failed);
  log.error({
    eventId: event.id,
    attempts: event.attempts,
    error: short(errorMessage),
  }, 'Событие помечено как failed');
}

/**
 * Определяет временную ошибку, не считая её автоматически безопасной для повтора.
 * @param {Error} err Ошибка внешней операции.
 * @returns {boolean} Признак временного характера ошибки.
 */
function isTemporaryError(err) {
  if (err?.safeToRetry === true) return true;
  if (err?.temporary) return true;
  const message = String(err?.message || '');
  return message.includes('Таймаут') || message.includes('не подключён');
}

/**
 * Проверяет, не вышло ли событие за окно опоздания.
 * @param {object} event Событие со временем start_at.
 * @param {Date} currentTime Текущее время.
 * @param {number} graceSec Допустимое опоздание в секундах.
 * @returns {boolean} Признак, что повтор ещё допустим по времени.
 */
function isWithinGraceWindow(event, currentTime, graceSec) {
  const deadlineMs = new Date(event.start_at).getTime() + graceSec * 1000;
  return currentTime.getTime() <= deadlineMs;
}

/**
 * Передаёт подписчику каждое сохранённое изменение.
 * @param {Function} onChange Callback рассылки либо undefined.
 * @param {Array<object>} events Список изменённых событий.
 * @returns {void} Ничего не возвращает.
 */
function notifyBatch(onChange, events) {
  if (!Array.isArray(events)) return;
  if (events.length > 0 && log.isLevelEnabled('trace')) {
    log.trace({ count: events.length, events: short(events), raw: events }, 'Рассылка пачки изменений планировщика');
  }
  for (const event of events) {
    notifyOne(onChange, event);
  }
}

/**
 * Передаёт одно изменение подписчику, не прерывая выполнение тика при его ошибке.
 * @param {Function} onChange Callback рассылки либо undefined.
 * @param {object} event Сохранённое событие.
 * @returns {void} Ничего не возвращает.
 */
function notifyOne(onChange, event) {
  if (!event || !onChange) return;
  try {
    log.trace({ eventId: event.id, status: event.status, raw: event }, 'Вызов onChange');
    onChange('upsert', event);
  } catch (err) {
    log.error({ eventId: event.id, err }, 'Ошибка подписчика onChange');
  }
}

export { createEngine };
