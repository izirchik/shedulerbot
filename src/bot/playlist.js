// src/bot/playlist.js — операции с плейлистом: queue() и play()
// Операции выполняются строго по одной через цепочку промисов.
// Локальная копия плейлиста не ведётся.

import { createLogger, runWithTraceId, short } from '../logger.js';

const log = createLogger('bot/playlist');
const OPERATION_TIMEOUT_MS = 10_000;

/** Создаёт контроллер плейлиста поверх сокета CyTube. */
function createPlaylist(getSocket, botUsername) {
  const botNameLower = (botUsername || '').toLowerCase();
  let pendingChain = Promise.resolve();

  function enqueue(operation) {
    const next = pendingChain.then(operation, operation);
    pendingChain = next.catch(() => {});
    return next;
  }

  function queue(media, options = {}) {
    if (log.isLevelEnabled('trace')) {
      log.trace({ media: short(media), options, raw: { media, options } }, 'Операция queue поставлена в последовательную очередь');
    }
    return enqueue(() => executeQueue(getSocket(), botNameLower, media, options));
  }

  function play(uid) {
    log.trace({ uid }, 'Операция play поставлена в последовательную очередь');
    return enqueue(() => executePlay(getSocket(), uid));
  }

  return { queue, play };
}

function executeQueue(socket, botNameLower, media, options) {
  if (!socket?.connected) {
    log.warn({ media: short(media), raw: media }, 'Queue не выполнен: бот не подключён');
    return Promise.reject(new Error('Бот не подключён к CyTube'));
  }

  const pos = options.next ? 'next' : (options.pos || 'end');
  const temp = options.temp !== undefined ? Boolean(options.temp) : true;
  const payload = { id: media.id, type: media.type, pos, temp };

  return new Promise((resolve, reject) => {
    const cleanup = attachQueueListeners(socket, botNameLower, media, resolve, reject);
    log.trace({ event: 'queue', media: short(media), pos, temp, raw: payload }, 'CyTube ← queue');
    socket.emit('queue', payload);
    startTimeout(cleanup, reject, 'Таймаут ожидания подтверждения queue (10 с)');
  });
}

function attachQueueListeners(socket, botNameLower, media, resolve, reject) {
  let timer = null;

  const onQueue = (data) => {
    log.trace({ event: 'queue', raw: data }, 'CyTube → queue');
    if (!isMatchingQueue(data, botNameLower, media)) return;
    cleanup();
    log.info({ uid: data.item.uid, mediaType: media.type, mediaId: media.id }, 'CyTube подтвердил добавление в плейлист');
    resolve(data.item.uid);
  };

  const onQueueFail = (data) => {
    log.trace({ event: 'queueFail', raw: data }, 'CyTube → queueFail');
    if (!isMatchingQueueFail(data, media)) return;
    cleanup();
    const error = new Error(data?.msg || 'CyTube отклонил добавление видео');
    log.warn({ err: error, media: short(media) }, 'CyTube отклонил добавление в плейлист');
    if (log.isLevelEnabled('trace')) {
      log.trace({ raw: { media, queueFail: data } }, 'Payload отклонённого queue');
    }
    reject(error);
  };

  const tracedOnQueue = (...args) => runWithTraceId('cytube:queue', () => onQueue(...args));
  const tracedOnQueueFail = (...args) => runWithTraceId('cytube:queueFail', () => onQueueFail(...args));

  function cleanup() {
    if (timer) clearTimeout(timer);
    socket.off('queue', tracedOnQueue);
    socket.off('queueFail', tracedOnQueueFail);
  }

  socket.on('queue', tracedOnQueue);
  socket.on('queueFail', tracedOnQueueFail);

  return (createdTimer) => {
    timer = createdTimer;
    return cleanup;
  };
}

function isMatchingQueueFail(data, media) {
  if (!data?.id) return false;
  return String(data.id) === String(media.id);
}

function isMatchingQueue(data, botNameLower, media) {
  const item = data?.item;
  if (!item) return false;
  const queueby = (item.queueby || '').toLowerCase();
  return queueby === botNameLower
    && item.media?.type === media.type
    && item.media?.id === media.id;
}

function executePlay(socket, uid) {
  if (!socket?.connected) {
    log.warn({ uid }, 'PlaylistJump не выполнен: бот не подключён');
    return Promise.reject(new Error('Бот не подключён к CyTube'));
  }

  return new Promise((resolve, reject) => {
    const cleanup = attachPlayListener(socket, uid, resolve);
    const payload = { uid };
    log.trace({ event: 'playlistJump', uid, raw: payload }, 'CyTube ← playlistJump');
    socket.emit('playlistJump', payload);
    startTimeout(cleanup, reject, 'Таймаут ожидания перехода playlistJump (10 с)');
  });
}

function attachPlayListener(socket, targetUid, resolve) {
  let timer = null;

  const onSetCurrent = (currentUid) => {
    log.trace({ event: 'setCurrent', currentUid, targetUid }, 'CyTube → setCurrent');
    if (currentUid !== targetUid) return;
    cleanup();
    log.info({ uid: targetUid }, 'CyTube подтвердил переход к элементу плейлиста');
    resolve(targetUid);
  };

  function cleanup() {
    if (timer) clearTimeout(timer);
    socket.off('setCurrent', tracedOnSetCurrent);
  }

  const tracedOnSetCurrent = (currentUid) => runWithTraceId('cytube:setCurrent', () => onSetCurrent(currentUid));
  socket.on('setCurrent', tracedOnSetCurrent);

  return (createdTimer) => {
    timer = createdTimer;
    return cleanup;
  };
}

function startTimeout(bindTimer, reject, message) {
  let cleanupFn = null;
  const timer = setTimeout(() => {
    if (cleanupFn) cleanupFn();
    const error = new Error(message);
    log.error({ err: error, timeoutMs: OPERATION_TIMEOUT_MS }, 'Истёк таймаут операции плейлиста');
    reject(error);
  }, OPERATION_TIMEOUT_MS);
  cleanupFn = bindTimer(timer);
}

export { createPlaylist };
