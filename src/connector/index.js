// src/connector/index.js — Socket.IO-протокол браузеров и связь с auth/scheduler.
// Проверяет источник realtime-подключений и пересылает события фасадам системы.
// Не подтверждает личность и не содержит правил расписания.

import { Server } from 'socket.io';
import { createLogger, runWithTraceId, short } from '../logger.js';

const log = createLogger('connector');
const MAX_MESSAGE_SIZE = 10_240;

function createConnector({ httpServer, auth, scheduler, bot, config }) {
  const io = new Server(httpServer, createSocketOptions(config));
  io.on('connection', (socket) => runWithTraceId('app-socket:connection', () => handleConnection(io, socket, auth, scheduler, bot, config)));

  log.info({ maxMessageSize: MAX_MESSAGE_SIZE }, 'Socket.IO connector создан');

  return {
    notifyProof: (result) => notifyProof(io, result),
    broadcastChange: (type, event) => broadcastChange(io, type, event),
    broadcastBotState: (online) => broadcastBotState(io, online),
    broadcastSettings: (posterSettings) => broadcastSettings(io, posterSettings),
    close: () => closeIo(io),
  };
}

/**
 * Создаёт настройки Socket.IO с Origin для публичного и локального тестового интерфейса.
 * @param {{publicBaseUrl: string, port: number, nodeEnv: string}} config Конфигурация сервера.
 * @returns {object} Настройки CORS, проверки Origin и размера входящего сообщения.
 * @throws {TypeError} Если publicBaseUrl не является корректным URL.
 */
function createSocketOptions(config) {
  const allowedOrigins = getAllowedOrigins(config);
  log.trace({ allowedOrigins: [...allowedOrigins], maxMessageSize: MAX_MESSAGE_SIZE }, 'Настройки Socket.IO');
  return {
    cors: { origin: buildOriginCheck(allowedOrigins) },
    allowRequest: buildRequestCheck(allowedOrigins),
    maxHttpBufferSize: MAX_MESSAGE_SIZE,
  };
}

/**
 * Возвращает разрешённые origins; локальные адреса доступны только вне production.
 * @param {{publicBaseUrl: string, port: number, nodeEnv: string}} config Конфигурация сервера.
 * @returns {Set<string>} Точные разрешённые origins для Socket.IO.
 * @throws {TypeError} Если publicBaseUrl не является корректным URL.
 */
function getAllowedOrigins(config) {
  const allowedOrigins = new Set([new URL(config.publicBaseUrl).origin]);
  if (config.nodeEnv === 'production') return allowedOrigins;

  allowedOrigins.add(`http://localhost:${config.port}`);
  allowedOrigins.add(`http://127.0.0.1:${config.port}`);
  return allowedOrigins;
}

/**
 * Проверяет CORS Origin, учитывая same-origin polling без заголовка.
 * @param {Set<string>} allowedOrigins Точные разрешённые origins.
 * @returns {(origin: string | undefined, callback: (error: Error | null, allowed?: boolean) => void) => void} Проверка для middleware CORS.
 */
function buildOriginCheck(allowedOrigins) {
  return (origin, callback) => {
    const isAllowed = origin === undefined || allowedOrigins.has(origin);
    log.trace({ origin, allowedOrigins: [...allowedOrigins], isAllowed }, 'Проверка CORS Origin');
    if (isAllowed) return callback(null, true);
    log.warn({ origin, allowedOrigins: [...allowedOrigins] }, 'Отклонён CORS Origin');
    callback(new Error('Origin не разрешён'));
  };
}

/**
 * Проверяет Socket.IO-запросы, не требуя Origin у same-origin polling GET.
 * @param {Set<string>} allowedOrigins Точные разрешённые origins.
 * @returns {(request: import('node:http').IncomingMessage, callback: (error: Error | null, allowed: boolean) => void) => void} Проверка запроса Socket.IO.
 */
function buildRequestCheck(allowedOrigins) {
  return (request, callback) => {
    const origin = request.headers.origin;
    // Same-origin polling GET может не содержать Origin; явные чужие origins по-прежнему запрещены.
    const isAllowed = origin === undefined || allowedOrigins.has(origin);
    log.trace({
      origin,
      isAllowed,
      raw: { headers: request.headers },
    }, 'Проверка Origin при подключении Socket.IO');
    callback(null, isAllowed);
  };
}

/**
 * Подключает обработчики до загрузки начального состояния, чтобы ранние запросы не терялись.
 * @param {Server} io Socket.IO-сервер для рассылки proof.
 * @param {import('socket.io').Socket} socket Подключившийся браузерный сокет.
 * @param {object} auth Фасад авторизации.
 * @param {object} scheduler Фасад расписания.
 * @param {object} bot Фасад CyTube-бота.
 * @param {{minCreateRank?: number}} config Конфигурация сервера.
 * @returns {Promise<void>} Завершается после загрузки и отправки начального состояния.
 */
async function handleConnection(io, socket, auth, scheduler, bot, config) {
  log.info({ socketId: socket.id, origin: socket.handshake.headers.origin }, 'Подключён браузер');
  log.trace({ socketId: socket.id, raw: socket.handshake }, 'Данные handshake браузера');
  attachEditRequest(socket, auth);
  attachEventHandlers(socket, auth, scheduler, bot);
  onAppEvent(socket, 'disconnect', (reason) => {
    log.info({ socketId: socket.id, reason }, 'Браузер отключён');
    auth.forgetSocket(socket.id);
  });
  onAppEvent(socket, 'error', (error) => log.error({ socketId: socket.id, err: error }, 'Ошибка сокета браузера'));
  socket.onAny((eventName, ...args) => {
    if (['disconnect', 'error', 'edit:request', 'event:create', 'event:update', 'event:cancel', 'event:deletePast', 'settings:placeholderSkip'].includes(eventName)) return;
    runWithTraceId(`app-socket:${eventName}`, () => {
      if (log.isLevelEnabled('trace')) {
        log.trace({ socketId: socket.id, direction: 'in', eventName, payload: short(args), raw: args }, 'Получено дополнительное событие приложения');
      }
    });
  });
  await sendInitialState(socket, scheduler, bot, config);
}

async function sendInitialState(socket, scheduler, bot, config) {
  try {
    const events = await scheduler.list();
    const botState = { online: bot.isReady() };
    const clientConfig = {
      commands: [],
      minCreateRank: config?.minCreateRank,
      minAdminRank: scheduler.getMinAdminRank
        ? scheduler.getMinAdminRank()
        : config?.minAdminRank,
      cytubeOrigin: config?.cytubeOrigin ? new URL(config.cytubeOrigin).origin : undefined,
      posterSettings: scheduler.getPosterSettings
        ? scheduler.getPosterSettings()
        : { showChipPosters: true, showDialogPosters: true },
      placeholderSettings: scheduler.getPlaceholderSettings
        ? { skipPlaceholder: scheduler.getPlaceholderSettings().skipPlaceholder }
        : { skipPlaceholder: true },
    };

    if (log.isLevelEnabled('trace')) {
      log.trace({ socketId: socket.id, event: 'events:list', eventCount: events.length, payload: short(events), raw: events }, 'Socket.IO → events:list');
    }
    socket.emit('events:list', events);
    log.trace({ socketId: socket.id, event: 'bot:state', raw: botState }, 'Socket.IO → bot:state');
    socket.emit('bot:state', botState);
    log.trace({ socketId: socket.id, event: 'config', raw: clientConfig }, 'Socket.IO → config');
    socket.emit('config', clientConfig);
    log.trace({
      socketId: socket.id,
      eventCount: events.length,
      botState,
      raw: { events, botState, config: clientConfig },
    }, 'Начальное состояние отправлено браузеру');
  } catch (error) {
    log.error({ socketId: socket.id, err: error }, 'Не удалось отдать начальное состояние');
  }
}

function attachEditRequest(socket, auth) {
  const limit = createRateLimit(5, 60_000);
  onAppEvent(socket, 'edit:request', (acknowledge = () => {}) => {
    log.debug({ socketId: socket.id }, 'Получен edit:request');
    if (!limit()) {
      log.warn({ socketId: socket.id }, 'Превышен лимит запросов подтверждения');
      return sendAcknowledgement(socket, 'edit:request', acknowledge, errorResult('rate_limited', 'Слишком много запросов подтверждения'));
    }
    const code = auth.requestChallenge(socket.id);
    socket.emit('edit:challenge', { code });
    log.trace({ socketId: socket.id, raw: { code } }, 'Отправлен edit:challenge');
    sendAcknowledgement(socket, 'edit:request', acknowledge, { ok: true });
  });
}

/**
 * Регистрирует пользовательские CRUD-обработчики, включая защищённое удаление незапланированных событий.
 * @param {import('socket.io').Socket} socket Подключённый календарный клиент.
 * @param {object} auth Фасад challenge и подтверждённых actor.
 * @param {object} scheduler Фасад проверок и изменений расписания.
 * @param {object} bot Фасад состояния CyTube-бота.
 * @returns {void} Регистрирует обработчики Socket.IO.
 */
function attachEventHandlers(socket, auth, scheduler, bot) {
  const limit = createRateLimit(30, 60_000);
  onAppEvent(socket, 'event:create', (input, acknowledge = () => {}) => {
    log.trace({ socketId: socket.id, action: 'create', raw: input }, 'Получен event:create');
    return runWrite(socket, auth, scheduler, bot, limit, 'create', input, acknowledge);
  });
  onAppEvent(socket, 'event:update', (input, acknowledge = () => {}) => {
    log.trace({ socketId: socket.id, action: 'update', raw: input }, 'Получен event:update');
    return runWrite(socket, auth, scheduler, bot, limit, 'update', input, acknowledge);
  });
  onAppEvent(socket, 'event:cancel', (input, acknowledge = () => {}) => {
    log.trace({ socketId: socket.id, action: 'cancel', raw: input }, 'Получен event:cancel');
    return runWrite(socket, auth, scheduler, bot, limit, 'cancel', input, acknowledge);
  });
  onAppEvent(socket, 'event:deletePast', (input, acknowledge = () => {}) => {
    log.trace({ socketId: socket.id, action: 'deletePast', eventId: input?.id }, 'Получен запрос удаления события вне scheduled');
    return runWrite(socket, auth, scheduler, bot, limit, 'deletePast', input, acknowledge);
  });
  onAppEvent(socket, 'settings:placeholderSkip', (input, acknowledge = () => {}) => {
    log.trace({ socketId: socket.id, raw: input }, 'Получен запрос переключения автоскипа видео-заглушки');
    return runPlaceholderSkipWrite(socket, auth, scheduler, bot, limit, input, acknowledge);
  });
}

/**
 * Переключает автоскип видео-заглушки после серверной проверки PM-авторизации и ранга модератора.
 * @param {import('socket.io').Socket} socket Клиентский сокет.
 * @param {object} auth Фасад подтверждённых личностей.
 * @param {object} scheduler Фасад планировщика и настроек.
 * @param {object} bot Фасад состояния бота.
 * @param {Function} limit Ограничитель частоты операций записи.
 * @param {{skipPlaceholder?: boolean}} input Запрошенное состояние переключателя.
 * @param {Function} acknowledge Callback Socket.IO ack.
 * @returns {Promise<void>} Завершается после отправки ack-результата.
 */
async function runPlaceholderSkipWrite(socket, auth, scheduler, bot, limit, input, acknowledge) {
  try {
    checkWriteLimit(limit);
    checkBotReady(bot);
    const actor = getActor(auth, socket.id);
    const saved = await scheduler.setPlaceholderSkip(actor, input);
    sendAcknowledgement(socket, 'settings:placeholderSkip', acknowledge, {
      ok: true,
      placeholderSettings: { skipPlaceholder: saved.skipPlaceholder },
    });
  } catch (error) {
    log.warn({ socketId: socket.id, err: error }, 'Переключение автоскипа видео-заглушки отклонено');
    sendAcknowledgement(socket, 'settings:placeholderSkip', acknowledge, toErrorResult(error));
  }
}

/**
 * Выполняет запись после серверной авторизации и проверяет доступность бота для playlist actions.
 * @param {import('socket.io').Socket} socket Клиент для подтверждения результата.
 * @param {object} auth Фасад получения подтверждённого actor.
 * @param {object} scheduler Scheduler-операция с серверной проверкой прав.
 * @param {object} bot Фасад состояния бота; для hard delete готовность не требуется.
 * @param {Function} limit Ограничитель частоты операций.
 * @param {string} action Имя метода scheduler.
 * @param {object} input Данные операции клиента.
 * @param {Function} acknowledge Callback Socket.IO ack.
 * @returns {Promise<void>} Завершается после отправки ack-результата.
 */
async function runWrite(socket, auth, scheduler, bot, limit, action, input, acknowledge) {
  try {
    checkWriteLimit(limit);
    // Отмена и удаление — операции только с расписанием: бот им не нужен, как и hard delete.
    if (action !== 'deletePast' && action !== 'cancel') checkBotReady(bot);
    const actor = getActor(auth, socket.id);
    log.trace({ socketId: socket.id, action, actor, raw: { input, actor } }, 'Начата операция записи');
    const event = await scheduler[action](actor, input);
    log.trace({ socketId: socket.id, action, eventId: event?.id, raw: event }, 'Операция записи завершена');
    sendAcknowledgement(socket, `event:${action}`, acknowledge, { ok: true, event });
  } catch (error) {
    log.warn({ socketId: socket.id, action, err: error }, 'Операция записи отклонена');
    if (log.isLevelEnabled('trace')) {
      log.trace({ socketId: socket.id, action, raw: input }, 'Payload отклонённой операции записи');
    }
    sendAcknowledgement(socket, `event:${action}`, acknowledge, toErrorResult(error));
  }
}


function onAppEvent(socket, eventName, handler) {
  const tracedHandler = (...args) => runWithTraceId(`app-socket:${eventName}`, () => {
    const payload = typeof args.at(-1) === 'function' ? args.slice(0, -1) : args;
    if (log.isLevelEnabled('trace')) {
      log.trace({ socketId: socket.id, direction: 'in', eventName, payload: short(payload), raw: payload }, 'Получено событие приложения');
    }
    return handler(...args);
  });
  socket.on(eventName, tracedHandler);
}

function sendAcknowledgement(socket, eventName, acknowledge, payload) {
  log.trace({ socketId: socket.id, eventName, acknowledgement: payload, raw: payload }, 'Socket.IO → acknowledgement');
  acknowledge(payload);
}

function createRateLimit(maximum, windowMs) {
  const requests = [];
  return () => {
    const earliest = Date.now() - windowMs;
    while (requests[0] < earliest) requests.shift();
    if (requests.length >= maximum) return false;
    requests.push(Date.now());
    return true;
  };
}

function checkWriteLimit(limit) {
  if (!limit()) throw fail('rate_limited', 'Слишком много операций записи');
}

function checkBotReady(bot) {
  if (!bot.isReady()) throw fail('bot_offline', 'Бот не готов к работе');
}

function getActor(auth, socketId) {
  const actor = auth.getActor(socketId);
  if (!actor) throw fail('not_authorized', 'Сначала подтвердите личность');
  return actor;
}

function notifyProof(io, result) {
  log.trace({ socketId: result?.socketId, ok: result?.ok, code: result?.code, raw: result }, 'Получен результат проверки личности');
  if (!result?.socketId) return;
  if (result.ok) {
    const payload = { actor: result.actor };
    log.trace({ socketId: result.socketId, event: 'edit:granted', raw: payload }, 'Socket.IO → edit:granted');
    return io.to(result.socketId).emit('edit:granted', payload);
  }
  const payload = { code: result.code, message: result.message };
  log.trace({ socketId: result.socketId, event: 'edit:denied', raw: payload }, 'Socket.IO → edit:denied');
  io.to(result.socketId).emit('edit:denied', payload);
}

function broadcastChange(io, type, event) {
  log.trace({ type, eventId: event?.id, status: event?.status, raw: event }, 'Рассылка изменения календаря');
  const payload = { type, event };
  if (log.isLevelEnabled('trace')) {
    log.trace({ event: 'events:changed', payload: short(payload), raw: payload }, 'Socket.IO → events:changed');
  }
  return io.emit('events:changed', payload);
}

function broadcastBotState(io, online) {
  log.info({ online }, 'Рассылка состояния бота');
  const payload = { online };
  log.trace({ event: 'bot:state', raw: payload }, 'Socket.IO → bot:state');
  return io.emit('bot:state', payload);
}

/**
 * Рассылает обновлённые настройки (постеры или состояние автоскипа видео-заглушки) подключённым клиентам.
 * Для обратной совместимости оборачивает плоский объект флагов постеров в поле posterSettings.
 * @param {Server} io Socket.IO-сервер.
 * @param {object} settingsUpdate Пакет изменённых настроек.
 * @returns {boolean} Результат отправки события Socket.IO.
 */
function broadcastSettings(io, settingsUpdate) {
  const payload = settingsUpdate?.posterSettings || settingsUpdate?.placeholderSettings
    ? settingsUpdate
    : { posterSettings: settingsUpdate };
  log.info(payload, 'Рассылка обновлённых настроек клиентам');
  log.trace({ event: 'settings:changed', raw: payload }, 'Socket.IO → settings:changed');
  return io.emit('settings:changed', payload);
}

function toErrorResult(error) {
  return errorResult(error.code || 'invalid', error.message || 'Некорректный запрос');
}

function errorResult(code, message) {
  return { ok: false, code, message };
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function closeIo(io) {
  log.info({}, 'Закрытие Socket.IO connector');
  return new Promise((resolve) => io.close(() => {
    log.info({}, 'Socket.IO connector закрыт');
    resolve();
  }));
}

export { createConnector };
