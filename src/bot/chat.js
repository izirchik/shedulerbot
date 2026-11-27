// src/bot/chat.js — отправка сообщений в чат и ожидание ответа от другого бота
// Подписка на события создаётся ДО отправки сообщения, чтобы не пропустить быстрый ответ.

import { createLogger, runWithTraceId, short } from '../logger.js';

const log = createLogger('bot/chat');
const DEFAULT_TIMEOUT_MS = 30_000;

/** Создаёт контроллер чата поверх сокета CyTube. */
function createChat(getSocket) {
  function send(text) {
    const socket = getSocket();
    if (!socket?.connected) {
      log.warn({}, 'Сообщение в чат не отправлено: бот не подключён');
      throw new Error('Бот не подключён к CyTube');
    }
    const payload = { msg: text, meta: {} };
    if (log.isLevelEnabled('trace')) {
      log.trace({ event: 'chatMsg', message: short(text), raw: payload }, 'CyTube ← chatMsg');
    }
    socket.emit('chatMsg', payload);
  }

  function waitQueueBy(botName, timeoutMs = DEFAULT_TIMEOUT_MS) {
    log.trace({ botName, timeoutMs }, 'Ожидание элемента плейлиста от другого бота');
    return awaitQueueBy(getSocket(), botName, timeoutMs);
  }

  function waitChatLink(botName, timeoutMs = DEFAULT_TIMEOUT_MS) {
    log.trace({ botName, timeoutMs }, 'Ожидание ссылки от другого бота в чате');
    return awaitChatLink(getSocket(), botName, timeoutMs);
  }

  return { send, waitQueueBy, waitChatLink };
}

function awaitQueueBy(socket, botName, timeoutMs) {
  if (!socket?.connected) {
    log.warn({ botName }, 'Нельзя ждать queue: бот не подключён');
    return Promise.reject(new Error('Бот не подключён к CyTube'));
  }

  const targetLower = botName.toLowerCase();
  return new Promise((resolve, reject) => {
    const onQueue = (data) => {
      log.trace({ event: 'queue', raw: data }, 'CyTube → queue (ожидание другого бота)');
      const queueby = (data?.item?.queueby || '').toLowerCase();
      if (queueby !== targetLower) return;
      cleanup();
      log.info({ botName, uid: data.item.uid }, 'Получен элемент от целевого бота');
      resolve(data.item.uid);
    };
    const tracedOnQueue = (...args) => runWithTraceId('cytube:queue', () => onQueue(...args));
    const cleanup = setupWait(socket, 'queue', tracedOnQueue, timeoutMs, reject, 'Таймаут ожидания элемента от бота');
  });
}

function awaitChatLink(socket, botName, timeoutMs) {
  if (!socket?.connected) {
    log.warn({ botName }, 'Нельзя ждать chatMsg: бот не подключён');
    return Promise.reject(new Error('Бот не подключён к CyTube'));
  }

  const targetLower = botName.toLowerCase();
  return new Promise((resolve, reject) => {
    const onChatMsg = (data) => {
      if (log.isLevelEnabled('trace')) {
        log.trace({ event: 'chatMsg', sender: data?.username, message: short(data?.msg || ''), raw: data }, 'CyTube → chatMsg (ожидание ссылки)');
      }
      const sender = (data?.username || '').toLowerCase();
      if (sender !== targetLower) return;
      const url = extractLinkFromHtml(data?.msg || '');
      if (!url) {
        log.trace({ botName, raw: data }, 'Сообщение целевого бота не содержит поддерживаемую ссылку');
        return;
      }
      cleanup();
      log.info({ botName, url }, 'Получена ссылка от целевого бота');
      resolve(url);
    };
    const tracedOnChatMsg = (...args) => runWithTraceId('cytube:chatMsg', () => onChatMsg(...args));
    const cleanup = setupWait(socket, 'chatMsg', tracedOnChatMsg, timeoutMs, reject, 'Таймаут ожидания ссылки от бота');
  });
}

function setupWait(socket, eventName, handler, timeoutMs, reject, timeoutMessage) {
  const startedAt = Date.now();
  const timer = setTimeout(() => {
    socket.off(eventName, handler);
    const error = new Error(timeoutMessage);
    log.warn({ eventName, timeoutMs, durationMs: Date.now() - startedAt, err: error }, 'Истёк таймаут ожидания события чата');
    reject(error);
  }, timeoutMs);

  socket.on(eventName, handler);
  log.trace({ eventName, timeoutMs }, 'Подписка на событие CyTube создана');

  return () => {
    clearTimeout(timer);
    socket.off(eventName, handler);
    log.trace({ eventName, durationMs: Date.now() - startedAt }, 'Подписка на событие CyTube снята');
  };
}

/**
 * Извлекает первую http/https ссылку из HTML-сообщения CyTube-чата.
 * CyTube оборачивает ссылки в <a href="..." target="_blank">...</a> и экранирует &.
 */
function extractLinkFromHtml(html) {
  if (log.isLevelEnabled('trace')) {
    log.trace({ message: short(html || ''), raw: html }, 'Разбор HTML-сообщения на ссылку');
  }
  if (!html) return null;
  const hrefMatch = html.match(/href=["'](https?:\/\/[^"']+)["']/i);
  if (hrefMatch) {
    return decodeHtmlEntities(hrefMatch[1]);
  }
  const plainMatch = html.match(/https?:\/\/[^\s<"']+/i);
  return plainMatch ? decodeHtmlEntities(plainMatch[0]) : null;
}

function decodeHtmlEntities(text) {
  return text.replace(/&amp;/g, '&');
}

export { createChat, extractLinkFromHtml };
