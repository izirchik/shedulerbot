// src/bot/playlist.js — операции с плейлистом: queue() и play()
// Операции выполняются строго по одной через цепочку промисов.
// Локальная копия плейлиста не ведётся.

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
    return enqueue(() => executeQueue(getSocket(), botNameLower, media, options));
  }

  function play(uid) {
    return enqueue(() => executePlay(getSocket(), uid));
  }

  return { queue, play };
}

function executeQueue(socket, botNameLower, media, options) {
  if (!socket?.connected) {
    return Promise.reject(new Error('Бот не подключён к CyTube'));
  }

  const pos = options.next ? 'next' : (options.pos || 'end');
  const temp = options.temp !== undefined ? Boolean(options.temp) : true;

  return new Promise((resolve, reject) => {
    const cleanup = attachQueueListeners(socket, botNameLower, media, resolve, reject);
    socket.emit('queue', { id: media.id, type: media.type, pos, temp });
    startTimeout(cleanup, reject, 'Таймаут ожидания подтверждения queue (10 с)');
  });
}

function attachQueueListeners(socket, botNameLower, media, resolve, reject) {
  let timer = null;

  const onQueue = (data) => {
    if (!isMatchingQueue(data, botNameLower, media)) return;
    cleanup();
    resolve(data.item.uid);
  };

  const onQueueFail = (data) => {
    if (!isMatchingQueueFail(data, media)) return;
    cleanup();
    reject(new Error(data?.msg || 'CyTube отклонил добавление видео'));
  };

  function cleanup() {
    if (timer) clearTimeout(timer);
    socket.off('queue', onQueue);
    socket.off('queueFail', onQueueFail);
  }

  socket.on('queue', onQueue);
  socket.on('queueFail', onQueueFail);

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
    return Promise.reject(new Error('Бот не подключён к CyTube'));
  }

  return new Promise((resolve, reject) => {
    const cleanup = attachPlayListener(socket, uid, resolve);
    socket.emit('playlistJump', { uid });
    startTimeout(cleanup, reject, 'Таймаут ожидания перехода playlistJump (10 с)');
  });
}

function attachPlayListener(socket, targetUid, resolve) {
  let timer = null;

  const onSetCurrent = (currentUid) => {
    if (currentUid !== targetUid) return;
    cleanup();
    resolve(targetUid);
  };

  function cleanup() {
    if (timer) clearTimeout(timer);
    socket.off('setCurrent', onSetCurrent);
  }

  socket.on('setCurrent', onSetCurrent);

  return (createdTimer) => {
    timer = createdTimer;
    return cleanup;
  };
}

function startTimeout(bindTimer, reject, message) {
  let cleanupFn = null;
  const timer = setTimeout(() => {
    if (cleanupFn) cleanupFn();
    reject(new Error(message));
  }, OPERATION_TIMEOUT_MS);
  cleanupFn = bindTimer(timer);
}

export { createPlaylist };
