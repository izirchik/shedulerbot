// src/web.js — Express: /health и статика
// /health всегда отвечает 200, чтобы хостинг не перезапускал сервис при оффлайн-боте.

import express from 'express';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { logger } from './logger.js';

const TEST_PAGE_DIR = fileURLToPath(new URL('../public/test', import.meta.url));

function startWeb(config, db, bot = null, scheduler = null) {
  const app = buildApp(config, db, bot, scheduler);
  const server = listen(app, config.port);
  return { app, server };
}

function buildApp(config, db, bot, scheduler) {
  const app = express();
  app.disable('x-powered-by');
  app.use('/test', express.static(path.join(TEST_PAGE_DIR)));
  app.get('/health', (request, response) => handleHealth(request, response, config, db, bot, scheduler));
  return app;
}

function listen(app, port) {
  const server = app.listen(port, () => {
    logger.info('web', `HTTP-сервер слушает порт ${port}`);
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

  response.status(200).json(body);
}

function addRegistrySnapshot(body, config, dbHealth, bot) {
  if (!config.debugRegistry || !bot) return;
  const botState = bot.getState();
  body.registry = {
    ...bot.directory.snapshot(),
    db: dbHealth.status,
    botConnected: botState.connected,
    synced: botState.online,
    playlistLocked: botState.playlistLocked,
  };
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
