// src/web.js — Express: /health и статика
// /health всегда отвечает 200, чтобы хостинг не перезапускал сервис при оффлайн-боте.

import express from 'express';
import { logger } from './logger.js';

function startWeb(config, db, bot = null, scheduler = null) {
  const app = buildApp(db, bot, scheduler);
  const server = listen(app, config.port);
  return { app, server };
}

function buildApp(db, bot, scheduler) {
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (request, response) => handleHealth(request, response, db, bot, scheduler));
  return app;
}

function listen(app, port) {
  const server = app.listen(port, () => {
    logger.info('web', `HTTP-сервер слушает порт ${port}`);
  });
  return server;
}

async function handleHealth(_request, response, db, bot, scheduler) {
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

  response.status(200).json(body);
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
    logger.info('web', 'Закрытие HTTP-сервера');
    server.close((err) => {
      if (err) {
        reject(err);
        return;
      }
      logger.info('web', 'HTTP-сервер закрыт');
      resolve();
    });
  });
}

export { startWeb, closeServer };
