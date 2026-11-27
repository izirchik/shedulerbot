// src/connector/index.js — Socket.IO-протокол календаря и связь с auth/scheduler.

import { Server } from 'socket.io';
import { logger } from '../logger.js';

const MAX_MESSAGE_SIZE = 10_240;

function createConnector({ httpServer, auth, scheduler, bot, config }) {
  const io = new Server(httpServer, createSocketOptions(config));
  io.on('connection', (socket) => handleConnection(io, socket, auth, scheduler, bot));

  return {
    notifyProof: (result) => notifyProof(io, result),
    broadcastChange: (type, event) => io.emit('events:changed', { type, event }),
    broadcastBotState: (online) => io.emit('bot:state', { online }),
    close: () => closeIo(io),
  };
}

function createSocketOptions(config) {
  const allowedOrigin = new URL(config.publicBaseUrl).origin;
  return {
    cors: { origin: buildOriginCheck(allowedOrigin) },
    allowRequest: buildRequestCheck(allowedOrigin),
    maxHttpBufferSize: MAX_MESSAGE_SIZE,
  };
}

function buildOriginCheck(allowedOrigin) {
  return (origin, callback) => {
    if (origin === allowedOrigin) return callback(null, true);
    callback(new Error('Origin не разрешён'));
  };
}

function buildRequestCheck(allowedOrigin) {
  return (request, callback) => callback(null, request.headers.origin === allowedOrigin);
}

async function handleConnection(io, socket, auth, scheduler, bot) {
  logger.info('connector', `Подключён браузер ${socket.id}`);
  await sendInitialState(socket, scheduler, bot);
  attachEditRequest(socket, auth);
  attachEventHandlers(socket, auth, scheduler, bot);
  socket.on('disconnect', () => auth.forgetSocket(socket.id));
  socket.on('error', (error) => logger.warn('connector', `Ошибка сокета: ${error.message}`));
}

async function sendInitialState(socket, scheduler, bot) {
  try {
    socket.emit('events:list', await scheduler.list());
    socket.emit('bot:state', { online: bot.isReady() });
    socket.emit('config', { commands: [] });
  } catch (error) {
    logger.error('connector', `Не удалось отдать начальное состояние: ${error.message}`);
  }
}

function attachEditRequest(socket, auth) {
  const limit = createRateLimit(5, 60_000);
  socket.on('edit:request', (acknowledge = () => {}) => {
    if (!limit()) return acknowledge(errorResult('rate_limited', 'Слишком много запросов подтверждения'));
    const code = auth.requestChallenge(socket.id);
    socket.emit('edit:challenge', { code });
    acknowledge({ ok: true });
  });
}

function attachEventHandlers(socket, auth, scheduler, bot) {
  const limit = createRateLimit(30, 60_000);
  socket.on('event:create', (input, acknowledge = () => {}) => runWrite(socket, auth, scheduler, bot, limit, 'create', input, acknowledge));
  socket.on('event:update', (input, acknowledge = () => {}) => runWrite(socket, auth, scheduler, bot, limit, 'update', input, acknowledge));
  socket.on('event:cancel', (input, acknowledge = () => {}) => runWrite(socket, auth, scheduler, bot, limit, 'cancel', input, acknowledge));
}

async function runWrite(socket, auth, scheduler, bot, limit, action, input, acknowledge) {
  try {
    checkWriteLimit(limit);
    checkBotReady(bot);
    const actor = getActor(auth, socket.id);
    const event = await scheduler[action](actor, input);
    acknowledge({ ok: true, event });
  } catch (error) {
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
  if (!result?.socketId) return;
  if (result.ok) return io.to(result.socketId).emit('edit:granted', { actor: result.actor });
  io.to(result.socketId).emit('edit:denied', { code: result.code, message: result.message });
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
  return new Promise((resolve) => io.close(resolve));
}

export { createConnector };
