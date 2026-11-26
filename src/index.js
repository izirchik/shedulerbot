// src/index.js — сборка, запуск, graceful shutdown
// Вход → loadConfig → createDb → startWeb → acquireLeaderLock → createBot/Scheduler → start

import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { createBot } from './bot/index.js';
import { createScheduler } from './scheduler/index.js';
import { startWeb, closeServer } from './web.js';
import { logger } from './logger.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main() {
  const config = loadConfig();
  const db = await createDb(config);
  await db.acquireLeaderLock();

  const bot = createBot(config);
  const scheduler = createScheduler({ db, bot, config });
  const web = startWeb(config, db, bot, scheduler);

  registerShutdown(web.server, db, bot, scheduler);
  registerErrorHandlers();

  bot.onState((online) => logger.info('index', `Состояние бота: online=${online}`));
  await bot.start();
  scheduler.start();
  logger.info('index', 'Приложение запущено');
}

function registerShutdown(server, db, bot, scheduler) {
  let isShuttingDown = false;

  const shutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info('index', `${signal} получен, начинается завершение`);
    const forceTimer = startForceTimer();

    try {
      scheduler.stop();
      bot.stop();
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
