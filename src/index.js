// src/index.js — сборка, запуск, graceful shutdown
// Вход → loadConfig → createDb → startWeb → acquireLeaderLock → createBot/Scheduler → start

import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { createBot } from './bot/index.js';
import { createAuth } from './auth/index.js';
import { createScheduler } from './scheduler/index.js';
import { createConnector } from './connector/index.js';
import { startWeb, closeServer } from './web.js';
import { logger } from './logger.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main() {
  const config = loadConfig();
  const db = await createDb(config);
  const bot = createBot(config);
  const auth = createAuth({ directory: bot.directory });
  const scheduler = createScheduler({ db, bot, can: auth.can, config });
  const web = startWeb(config, db, bot, scheduler);
  const connector = createConnector({ httpServer: web.server, auth, scheduler, bot, config });

  registerShutdown(web.server, db, bot, scheduler, connector);
  registerErrorHandlers();

  bot.onPm((from, text) => connector.notifyProof(auth.handleProof(text, from)));
  await db.acquireLeaderLock();
  bot.onState((online) => {
    logger.info('index', `Состояние бота: online=${online}`);
    connector.broadcastBotState(online);
  });
  scheduler.onChange(connector.broadcastChange);
  await bot.start();
  scheduler.start();
  logger.info('index', 'Приложение запущено');
}

function registerShutdown(server, db, bot, scheduler, connector) {
  let isShuttingDown = false;

  const shutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info('index', `${signal} получен, начинается завершение`);
    const forceTimer = startForceTimer();

    try {
      scheduler.stop();
      bot.stop();
      await connector.close();
      await closeServer(server);
      await db.close();
      logger.info('index', 'Завершение выполнено');
      clearTimeout(forceTimer);
      process.exit(0);
    } catch (err) {
      logger.error('index', `Ошибка при завершении: ${err.message}`);
      clearTimeout(forceTimer);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

function startForceTimer() {
  const timer = setTimeout(() => {
    logger.error('index', 'Принудительное завершение по таймауту');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  timer.unref();
  return timer;
}

function registerErrorHandlers() {
  process.on('unhandledRejection', (reason) => {
    logger.error('index', `unhandledRejection: ${reason}`);
  });
}

main().catch((err) => {
  logger.error('index', `Не удалось запустить: ${err.message}`);
  process.exit(1);
});
