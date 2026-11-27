// src/connector/index.js — Socket.IO-протокол календаря и связь с auth/scheduler.

import { Server } from 'socket.io';
import { createLogger, short } from '../logger.js';

const log = createLogger('connector');
const MAX_MESSAGE_SIZE = 10_240;

function createConnector({ httpServer, auth, scheduler, bot, config }) {
  const io = new Server(httpServer, createSocketOptions(config));
  io.on('connection', (socket) => handleConnection(io, socket, auth, scheduler, bot));

  log.info({ maxMessageSize: MAX_MESSAGE_SIZE }, 'Socket.IO connector создан');

  return {
    notifyProof: (result) => notifyProof(io, result),
    broadcastChange: (type, event) => broadcastChange(io, type, event),
    broadcastBotState: (online) => broadcastBotState(io, online),
    close: () => closeIo(io),
  };
}

function createSocketOptions(config) {
  const allowedOrigin = new URL(config.publicBaseUrl).origin;
  log.trace({ allowedOrigin, maxMessageSize: MAX_MESSAGE_SIZE }, 'Настройки Socket.IO');
  return {
    cors: { origin: buildOriginCheck(allowedOrigin) },
    allowRequest: buildRequestCheck(allowedOrigin),
    maxHttpBufferSize: MAX_MESSAGE_SIZE,
  };
}

function buildOriginCheck(allowedOrigin) {
  return (origin, callback) => {
    log.trace({ origin, allowedOrigin }, 'Проверка CORS Origin');
    if (origin === allowedOrigin) return callback(null, true);
    log.warn({ origin, allowedOrigin }, 'Отклонён CORS Origin');
    callback(new Error('Origin не разрешён'));
  };
}

function buildRequestCheck(allowedOrigin) {
  return (request, callback) => {
    const isAllowed = request.headers.origin === allowedOrigin;
    log.trace({
      origin: request.headers.origin,
      isAllowed,
      raw: { headers: request.headers },
    }, 'Проверка Origin при подключении Socket.IO');
    callback(null, isAllowed);
  };
}

async function handleConnection(io, socket, auth, scheduler, bot) {
  log.info({ socketId: socket.id, origin: socket.handshake.headers.origin }, 'Подключён браузер');
  log.trace({ socketId: socket.id, raw: socket.handshake }, 'Данные handshake браузера');
  await sendInitialState(socket, scheduler, bot);
  attachEditRequest(socket, auth);
  attachEventHandlers(socket, auth, scheduler, bot);
  socket.on('disconnect', (reason) => {
    log.info({ socketId: socket.id, reason }, 'Браузер отключён');
    auth.forgetSocket(socket.id);
  });
  socket.on('error', (error) => log.error({ socketId: socket.id, err: error }, 'Ошибка сокета браузера'));
}

async function sendInitialState(socket, scheduler, bot) {
  try {
    const events = await scheduler.list();
    const botState = { online: bot.isReady() };
    socket.emit('events:list', events);
    socket.emit('bot:state', botState);
    socket.emit('config', { commands: [] });
    log.trace({
      socketId: socket.id,
      eventCount: events.length,
      botState,
      raw: { events, botState, config: { commands: [] } },
    }, 'Начальное состояние отправлено браузеру');
  } catch (error) {
    log.error({ socketId: socket.id, err: error }, 'Не удалось отдать начальное состояние');
  }
}

function attachEditRequest(socket, auth) {
  const limit = createRateLimit(5, 60_000);
  socket.on('edit:request', (acknowledge = () => {}) => {
    log.trace({ socketId: socket.id }, 'Получен edit:request');
    if (!limit()) {
      log.warn({ socketId: socket.id }, 'Превышен лимит запросов подтверждения');
      return acknowledge(errorResult('rate_limited', 'Слишком много запросов подтверждения'));
    }
    const code = auth.requestChallenge(socket.id);
    socket.emit('edit:challenge', { code });
    log.trace({ socketId: socket.id, raw: { code } }, 'Отправлен edit:challenge');
    acknowledge({ ok: true });
  });
}

function attachEventHandlers(socket, auth, scheduler, bot) {
  const limit = createRateLimit(30, 60_000);
  socket.on('event:create', (input, acknowledge = () => {}) => {
    log.trace({ socketId: socket.id, action: 'create', raw: input }, 'Получен event:create');
    runWrite(socket, auth, scheduler, bot, limit, 'create', input, acknowledge);
  });
  socket.on('event:update', (input, acknowledge = () => {}) => {
    log.trace({ socketId: socket.id, action: 'update', raw: input }, 'Получен event:update');
    runWrite(socket, auth, scheduler, bot, limit, 'update', input, acknowledge);
  });
  socket.on('event:cancel', (input, acknowledge = () => {}) => {
    log.trace({ socketId: socket.id, action: 'cancel', raw: input }, 'Получен event:cancel');
    runWrite(socket, auth, scheduler, bot, limit, 'cancel', input, acknowledge);
  });
}

async function runWrite(socket, auth, scheduler, bot, limit, action, input, acknowledge) {
  try {
    checkWriteLimit(limit);
    checkBotReady(bot);
    const actor = getActor(auth, socket.id);
    log.trace({ socketId: socket.id, action, actor, raw: { input, actor } }, 'Начата операция записи');
    const event = await scheduler[action](actor, input);
    log.trace({ socketId: socket.id, action, eventId: event?.id, raw: event }, 'Операция записи завершена');
    acknowledge({ ok: true, event });
  } catch (error) {
    log.warn({ socketId: socket.id, action, err: error, raw: input }, 'Операция записи отклонена');
    acknowledge(toErrorResult(error));
  }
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
  if (result.ok) return io.to(result.socketId).emit('edit:granted', { actor: result.actor });
  io.to(result.socketId).emit('edit:denied', { code: result.code, message: result.message });
}

function broadcastChange(io, type, event) {
  log.trace({ type, eventId: event?.id, status: event?.status, raw: event }, 'Рассылка изменения календаря');
  io.emit('events:changed', { type, event });
}

function broadcastBotState(io, online) {
  log.info({ online }, 'Рассылка состояния бота');
  io.emit('bot:state', { online });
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
