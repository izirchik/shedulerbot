// src/bot/playlist.js — операции с плейлистом: queue() и play()
// Операции выполняются строго по одной через цепочку промисов.
// Локальная копия плейлиста не ведётся.

import { createLogger, runWithTraceId, short } from '../logger.js';

const log = createLogger('bot/playlist');
// Таймаут протокольного подтверждения — 10 секунд, как в текущем контракте CyTube.
const OPERATION_TIMEOUT_MS = 10_000;

/**
 * Создаёт последовательный контроллер операций плейлиста CyTube.
 * @param {Function} getSocket Возвращает текущее Socket.IO-соединение.
 * @param {string} botUsername Имя бота для сопоставления подтверждения queue.
 * @returns {object} Методы queue и play с сериализацией операций.
 */
function createPlaylist(getSocket, botUsername) {
  const botNameLower = (botUsername || '').toLowerCase();
  let pendingChain = Promise.resolve();

  /**
   * Добавляет операцию в последовательную цепочку, не блокируя следующие ошибки.
   * @param {Function} operation Операция, выполняемая после предыдущей.
   * @returns {Promise<*>} Результат операции после завершения предыдущих.
   */
  function enqueue(operation) {
    const next = pendingChain.then(operation, operation);
    pendingChain = next.catch(
      /**
       * Позволяет следующей операции продолжить очередь после предыдущей ошибки.
       * @returns {void} Ничего не возвращает.
       */
      () => {},
    );
    return next;
  }

  /**
   * Добавляет медиа в очередь и ожидает подтверждение CyTube.
   * @param {{type: string, id: string}} media Тип и идентификатор медиа.
   * @param {object} options Позиция и признак временного элемента.
   * @returns {Promise<number>} UID добавленного элемента после подтверждения queue.
   * @throws {Error} Отклоняет Promise при ошибке отправки, отказе CyTube или таймауте подтверждения.
   */
  function queue(media, options = {}) {
    log.debug({ mediaType: media.type, next: Boolean(options.next) }, 'Операция queue поставлена в последовательную очередь');
    if (log.isLevelEnabled('trace')) {
      log.trace({ media: short(media), options, raw: { media, options } }, 'Операция queue поставлена в последовательную очередь');
    }
    return enqueue(
      /**
       * Выполняет queue после завершения предыдущих операций.
       * @returns {Promise<number>} UID после подтверждения CyTube.
       */
      () => executeQueue(getSocket(), botNameLower, media, options),
    );
  }

  /**
   * Переключает текущий элемент и ожидает подтверждение перехода от CyTube.
   * Необязательный предикат shouldExecute проверяется непосредственно перед отправкой jumpTo
   * после завершения предшествующих операций в цепочке, чтобы отменить устаревший автоскип.
   * @param {number} uid UID элемента плейлиста.
   * @param {{shouldExecute?: () => boolean}} [options={}] Условие актуальности перехода на момент отправки.
   * @returns {Promise<number | null>} UID после подтверждения перехода либо null, если переход отменён предикатом.
   * @throws {Error} Отклоняет Promise при отключении, ошибке отправки или таймауте подтверждения.
   */
  function play(uid, options = {}) {
    log.trace({ uid }, 'Операция play поставлена в последовательную очередь');
    return enqueue(
      /**
       * Выполняет jumpTo после завершения предыдущих операций, если переход ещё актуален.
       * @returns {Promise<number | null>} UID после подтверждения CyTube либо null при отмене.
       */
      () => {
        if (typeof options?.shouldExecute === 'function' && !options.shouldExecute()) {
          log.debug({ uid }, 'Операция play пропущена перед отправкой: условие больше не выполняется');
          return Promise.resolve(null);
        }
        return executePlay(getSocket(), uid);
      },
    );
  }

  return { queue, play };
}

/**
 * Отправляет queue только при подключённом сокете и классифицирует неопределённые исходы.
 * @param {object} socket Сокет CyTube.
 * @param {string} botNameLower Имя бота в нижнем регистре.
 * @param {{type: string, id: string}} media Тип и идентификатор медиа.
 * @param {object} options Позиция и признак временного элемента.
 * @returns {Promise<number>} UID после подтверждения добавления.
 * @throws {Error} Отклоняет Promise при отключении, отказе CyTube, ошибке emit или таймауте.
 */
function executeQueue(socket, botNameLower, media, options) {
  if (!socket?.connected) {
    log.warn({ media: short(media) }, 'Queue не выполнен: бот не подключён');
    return Promise.reject(createOperationError('Бот не подключён к CyTube', { safeToRetry: true }));
  }

  const pos = options.next ? 'next' : (options.pos || 'next');
  const temp = options.temp !== undefined ? Boolean(options.temp) : true;
  const payload = { id: media.id, type: media.type, pos, temp };

  return new Promise(
    /**
     * Подписывает подтверждения, отправляет queue и завершает его результатом.
     * @param {Function} resolve Завершает Promise с UID подтверждённого элемента.
     * @param {Function} reject Завершает Promise с ошибкой отправки или подтверждения.
     * @returns {void} Ничего не возвращает.
     */
    (resolve, reject) => {
      const bindTimeout = attachQueueListeners(socket, botNameLower, media, resolve, reject);
      const cleanupTimeout = startTimeout(bindTimeout, reject, 'Таймаут ожидания подтверждения queue (10 с)');
      log.trace({ event: 'queue', media: short(media), pos, temp, raw: payload }, 'CyTube ← queue');
      try {
        socket.emit('queue', payload);
      } catch (err) {
        cleanupTimeout();
        reject(createOperationError(err.message, { externalEffectStarted: true }));
      }
    },
  );
}

/**
 * Подписывается до отправки и фильтрует чужие queue/queueFail без id запроса.
 * @param {object} socket Сокет CyTube.
 * @param {string} botNameLower Имя бота в нижнем регистре.
 * @param {{type: string, id: string}} media Ожидаемые тип и идентификатор медиа.
 * @param {Function} resolve Завершает операцию UID подтверждённого элемента.
 * @param {Function} reject Завершает операцию при queueFail.
 * @returns {Function} Связывает таймер и возвращает функцию очистки слушателей.
 */
function attachQueueListeners(socket, botNameLower, media, resolve, reject) {
  let timer = null;

  /**
   * Завершает ожидание при подтверждении соответствующего queue-события.
   * @param {object} data Входящий payload queue от CyTube.
   * @returns {void} Ничего не возвращает.
   */
  const onQueue = (data) => {
    log.trace({ event: 'queue', raw: data }, 'CyTube → queue');
    if (!isMatchingQueue(data, botNameLower, media)) return;
    cleanup();
    log.info({ uid: data.item.uid, mediaType: media.type, mediaId: media.id }, 'CyTube подтвердил добавление в плейлист');
    resolve(data.item.uid);
  };

  /**
   * Отклоняет ожидание, если CyTube отказал именно запрошенному медиа.
   * @param {object} data Входящий payload queueFail от CyTube.
   * @returns {void} Ничего не возвращает.
   */
  const onQueueFail = (data) => {
    log.trace({ event: 'queueFail', raw: data }, 'CyTube → queueFail');
    if (!isMatchingQueueFail(data, media)) return;
    cleanup();
    rejectQueueFailure(media, data, reject);
  };

  /**
   * Оборачивает queue-обработчик trace-контекстом.
   * @param {Array<*>} args Аргументы входящего события.
   * @returns {void} Ничего не возвращает.
   */
  const tracedOnQueue = (...args) => runWithTraceId(
    'cytube:queue',
    /**
     * Сохраняет trace-контекст при обработке queue.
     * @returns {void} Ничего не возвращает.
     */
    () => onQueue(...args),
  );
  /**
   * Оборачивает queueFail-обработчик trace-контекстом.
   * @param {Array<*>} args Аргументы входящего события.
   * @returns {void} Ничего не возвращает.
   */
  const tracedOnQueueFail = (...args) => runWithTraceId(
    'cytube:queueFail',
    /**
     * Сохраняет trace-контекст при обработке queueFail.
     * @returns {void} Ничего не возвращает.
     */
    () => onQueueFail(...args),
  );

  /**
   * Очищает таймер подтверждения и отписывает обработчики queue.
   * @returns {void} Ничего не возвращает.
   */
  function cleanup() {
    if (timer) clearTimeout(timer);
    socket.off('queue', tracedOnQueue);
    socket.off('queueFail', tracedOnQueueFail);
  }

  socket.on('queue', tracedOnQueue);
  socket.on('queueFail', tracedOnQueueFail);

  return (
    /**
     * Связывает таймер ожидания с очисткой подписок.
     * @param {NodeJS.Timeout} createdTimer Таймер, созданный ожиданием подтверждения.
     * @returns {Function} Функция очистки таймера и слушателей.
     */
    (createdTimer) => {
      timer = createdTimer;
      return cleanup;
    }
  );
}

/**
 * Формирует ошибку отказа queue с реальными деталями CyTube для отладки.
 * Сообщение CyTube часто общее («unknown issue»), а link из payload показывает,
 * что именно он пытался открыть; без него причину видно только в trace-логе.
 * @param {{type: string, id: string}} media Медиа, добавление которого ожидалось.
 * @param {object} data Payload queueFail от CyTube.
 * @param {Function} reject Завершает ожидание ошибкой.
 * @returns {void} Ничего не возвращает.
 */
function rejectQueueFailure(media, data, reject) {
  const rejectionReason = short(String(data?.msg || JSON.stringify(data ?? {})));
  const rejectedLink = data?.link ? `; link: ${short(String(data.link))}` : '';
  const error = new Error(`CyTube отклонил добавление: ${rejectionReason}${rejectedLink}`);
  error.externalEffectStarted = true;
  error.effectRejected = true;
  log.warn({ err: error, media: short(media) }, 'CyTube отклонил добавление в плейлист');
  if (log.isLevelEnabled('trace')) {
    log.trace({ raw: { media, queueFail: data } }, 'Payload отклонённого queue');
  }
  reject(error);
}

/**
 * Сопоставляет queueFail с запрошенным медиа.
 * @param {object} data Payload queueFail.
 * @param {{id: string}} media Медиа, добавление которого ожидается.
 * @returns {boolean} Признак совпадения идентификатора.
 */
function isMatchingQueueFail(data, media) {
  if (!data?.id) return false;
  return String(data.id) === String(media.id);
}

/**
 * Сопоставляет подтверждение queue по боту и типу/идентификатору медиа.
 * @param {object} data Payload queue.
 * @param {string} botNameLower Имя бота в нижнем регистре.
 * @param {{type: string, id: string}} media Ожидаемое медиа.
 * @returns {boolean} Признак совпадения подтверждения.
 */
function isMatchingQueue(data, botNameLower, media) {
  const item = data?.item;
  if (!item) return false;
  const queueby = (item.queueby || '').toLowerCase();
  return queueby === botNameLower
    && item.media?.type === media.type
    && item.media?.id === media.id;
}

/**
 * Отправляет jumpTo и ожидает setCurrent для выбранного UID.
 * CyTube принимает событие jumpTo только со скалярным uid (число/строка);
 * обёртка { uid } или имя playlistJump сервером молча игнорируются.
 * @param {object} socket Сокет CyTube.
 * @param {number} uid UID элемента плейлиста.
 * @returns {Promise<number>} UID после подтверждения перехода.
 * @throws {Error} Отклоняет Promise при отключении, ошибке emit или таймауте подтверждения.
 */
function executePlay(socket, uid) {
  if (!socket?.connected) {
    log.warn({ uid }, 'JumpTo не выполнен: бот не подключён');
    return Promise.reject(createOperationError('Бот отключился после добавления медиа; переход не выполнен', {
      externalEffectStarted: true,
    }));
  }

  return new Promise(
    /**
     * Подписывает setCurrent, отправляет jumpTo и ожидает подтверждение.
     * @param {Function} resolve Завершает Promise с UID подтверждённого элемента.
     * @param {Function} reject Завершает Promise с ошибкой отправки или подтверждения.
     * @returns {void} Ничего не возвращает.
     */
    (resolve, reject) => {
      const bindTimeout = attachPlayListener(socket, uid, resolve);
      const cleanupTimeout = startTimeout(bindTimeout, reject, 'Таймаут ожидания перехода jumpTo (10 с)');
      log.trace({ event: 'jumpTo', uid, raw: uid }, 'CyTube ← jumpTo');
      try {
        socket.emit('jumpTo', uid);
      } catch (err) {
        cleanupTimeout();
        reject(createOperationError(err.message, { externalEffectStarted: true }));
      }
    },
  );
}

/**
 * Подписывается на setCurrent и входящий jumpTo до отправки, поскольку подтверждение не содержит id запроса.
 * На форке CyTube (tv.2ch.su) переключение элемента может подтверждаться событием jumpTo со строковым или числовым uid.
 * @param {object} socket Сокет CyTube.
 * @param {number} targetUid UID ожидаемого элемента.
 * @param {Function} resolve Завершает операцию после совпавшего подтверждения перехода.
 * @returns {Function} Связывает таймер и возвращает функцию очистки слушателей.
 */
function attachPlayListener(socket, targetUid, resolve) {
  let timer = null;
  const expectedUid = Number(targetUid);

  /**
   * Завершает ожидание при переходе к целевому UID.
   * @param {string} eventName Имя входящего события подтверждения.
   * @param {number | string | {uid?: number | string}} payload UID, установленный CyTube.
   * @returns {void} Ничего не возвращает.
   */
  const onCurrentChanged = (eventName, payload) => {
    const currentUid = extractConfirmedUid(payload);
    log.trace({ event: eventName, currentUid, targetUid: expectedUid }, 'CyTube → подтверждение текущего элемента');
    if (currentUid !== expectedUid) return;
    cleanup();
    log.info({ uid: targetUid, event: eventName }, 'CyTube подтвердил переход к элементу плейлиста');
    resolve(targetUid);
  };

  /**
   * Очищает таймер и отписывает обработчики подтверждения перехода.
   * @returns {void} Ничего не возвращает.
   */
  function cleanup() {
    if (timer) clearTimeout(timer);
    socket.off('setCurrent', tracedOnSetCurrent);
    socket.off('jumpTo', tracedOnJumpTo);
  }

  /**
   * Оборачивает setCurrent-обработчик trace-контекстом.
   * @param {number | string | {uid?: number | string}} currentUid UID, установленный CyTube.
   * @returns {void} Ничего не возвращает.
   */
  const tracedOnSetCurrent = (currentUid) => runWithTraceId(
    'cytube:setCurrent',
    /**
     * Сохраняет trace-контекст при обработке setCurrent.
     * @returns {void} Ничего не возвращает.
     */
    () => onCurrentChanged('setCurrent', currentUid),
  );

  /**
   * Оборачивает jumpTo-обработчик trace-контекстом.
   * @param {number | string | {uid?: number | string}} currentUid UID, установленный форком CyTube.
   * @returns {void} Ничего не возвращает.
   */
  const tracedOnJumpTo = (currentUid) => runWithTraceId(
    'cytube:jumpTo',
    /**
     * Сохраняет trace-контекст при обработке jumpTo.
     * @returns {void} Ничего не возвращает.
     */
    () => onCurrentChanged('jumpTo', currentUid),
  );

  socket.on('setCurrent', tracedOnSetCurrent);
  socket.on('jumpTo', tracedOnJumpTo);

  return (
    /**
     * Связывает таймер ожидания с очисткой подписки.
     * @param {NodeJS.Timeout} createdTimer Таймер, созданный ожиданием подтверждения.
     * @returns {Function} Функция очистки таймера и слушателей.
     */
    (createdTimer) => {
      timer = createdTimer;
      return cleanup;
    }
  );
}

/**
 * Приводит payload подтверждения setCurrent/jumpTo к числовому uid.
 * @param {number | string | {uid?: number | string}} payload Входящее значение от CyTube.
 * @returns {number | null} Числовой uid либо null для пустого или некорректного значения.
 */
function extractConfirmedUid(payload) {
  const rawUid = typeof payload === 'object' && payload !== null ? payload.uid : payload;
  if (rawUid === null || rawUid === undefined || rawUid === '') return null;
  const numericUid = Number(rawUid);
  return Number.isFinite(numericUid) ? numericUid : null;
}

/**
 * Завершает операцию с неопределённым исходом, если подтверждение не пришло вовремя.
 * @param {Function} bindTimer Связывает таймер с очисткой подписок.
 * @param {Function} reject Отклоняет ожидающий Promise.
 * @param {string} message Текст ошибки таймаута.
 * @returns {Function} Очищает таймер и все связанные подписки.
 */
function startTimeout(bindTimer, reject, message) {
  let cleanupFn = null;
  const timer = setTimeout(
    /**
     * Завершает операцию неопределённым исходом после истечения срока ожидания.
     * @returns {void} Ничего не возвращает.
     */
    () => {
      if (cleanupFn) cleanupFn();
      const error = createOperationError(message, { externalEffectStarted: true });
      log.error({ err: error, timeoutMs: OPERATION_TIMEOUT_MS }, 'Истёк таймаут операции плейлиста');
      reject(error);
    },
    OPERATION_TIMEOUT_MS,
  );
  cleanupFn = bindTimer(timer);
  return cleanupFn;
}

/**
 * Помечает неоднозначность внешнего вызова для безопасного решения о повторе.
 * @param {string} message Причина отказа операции.
 * @param {{safeToRetry?: boolean, externalEffectStarted?: boolean}} details Признаки отправки внешнего действия.
 * @returns {Error} Ошибка с классификацией повторного выполнения.
 */
function createOperationError(message, details = {}) {
  const error = new Error(message);
  if (details.safeToRetry) error.safeToRetry = true;
  if (details.externalEffectStarted) error.externalEffectStarted = true;
  return error;
}

export { createPlaylist };
