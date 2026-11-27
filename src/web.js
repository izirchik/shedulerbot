// src/web.js — Express: /health и статика
// /health всегда отвечает 200, чтобы хостинг не перезапускал сервис при оффлайн-боте.

import express from 'express';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createLogger, runWithTraceId, short } from './logger.js';

const log = createLogger('web');
const TEST_PAGE_DIR = fileURLToPath(new URL('../public/test', import.meta.url));

function startWeb(config, db, bot = null, scheduler = null) {
  log.info({ port: config.port }, 'Запуск HTTP-сервера');
  const app = buildApp(config, db, bot, scheduler);
  const server = listen(app, config.port);
  return { app, server };
}

function buildApp(config, db, bot, scheduler) {
  const app = express();
  app.disable('x-powered-by');
  app.use(logHttpRequests);
  app.use('/test', express.static(path.join(TEST_PAGE_DIR)));
  app.get('/health', (request, response) => handleHealth(request, response, config, db, bot, scheduler));
  return app;
}

function logHttpRequests(request, response, next) {
  return runWithTraceId('http-request', () => {
    const startedAt = Date.now();
    const rawRequest = { method: request.method, url: request.originalUrl, headers: request.headers, body: request.body };
    log.trace({ method: request.method, url: request.originalUrl, raw: rawRequest }, 'Получен HTTP-запрос');

    response.on('finish', () => {
      log.trace({
        method: request.method,
        url: request.originalUrl,
        statusCode: response.statusCode,
        durationMs: Date.now() - startedAt,
        raw: { request: rawRequest, responseHeaders: response.getHeaders() },
      }, 'HTTP-ответ отправлен');
    });
    next();
  });
}

function listen(app, port) {
  const server = app.listen(port, () => {
    log.info({ port }, 'HTTP-сервер слушает порт');
  });
  return server;
}

async function handleHealth(_request, response, config, db, bot, scheduler) {
  const dbHealth = await db.ping();
  const body = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    services: {
      db: dbHealth.status,
      bot: resolveBotStatus(bot),
      scheduler: resolveSchedulerStatus(scheduler),
    },
  };

  addRegistrySnapshot(body, config, dbHealth, bot);
  log.trace({ services: body.services, raw: short(body) }, 'Сформирован ответ /health');
  response.status(200).json(body);
}

function addRegistrySnapshot(body, config, dbHealth, bot) {
  if (!(config.debugRegistry || config.debug === '1') || !bot) return;
  const botState = bot.getState();
  body.registry = {
    ...bot.directory.snapshot(),
    db: dbHealth.status,
    botConnected: botState.connected,
    synced: botState.online,
    playlistLocked: botState.playlistLocked,
  };
  log.trace({ raw: body.registry }, 'Снимок реестра добавлен в /health');
}

function resolveBotStatus(bot) {
  if (!bot) return 'not_started';
  if (bot.isReady()) return 'ready';
  if (bot.getState().kicked) return 'kicked';
  return 'connecting';
}

function resolveSchedulerStatus(scheduler) {
  if (!scheduler) return 'not_started';
  return scheduler.isRunning() ? 'running' : 'stopped';
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    log.info({}, 'Закрытие HTTP-сервера');
    server.close((err) => {
      if (err) {
        log.error({ err }, 'Ошибка закрытия HTTP-сервера');
        reject(err);
        return;
      }
      log.info({}, 'HTTP-сервер закрыт');
      resolve();
    });
  });
}

export { startWeb, closeServer };
