// src/index.js — сборка, запуск, graceful shutdown
// Вход → loadConfig → createDb → startWeb → acquireLeaderLock → createBot/Scheduler → start

import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { createBot } from './bot/index.js';
import { createAuth } from './auth/index.js';
import { createScheduler } from './scheduler/index.js';
import { createConnector } from './connector/index.js';
import { startWeb, closeServer } from './web.js';
import { createLogger, stopDebugWarning } from './logger.js';

const log = createLogger('index');
const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main() {
  const config = loadConfig();
  log.trace({ raw: config }, 'Запуск приложения с конфигурацией');

  const db = await createDb(config);
  log.trace({}, 'Модуль базы данных создан');

  const bot = createBot(config);
  const auth = createAuth({ directory: bot.directory });
  const scheduler = createScheduler({ db, bot, can: auth.can, config });
  const web = startWeb(config, db, bot, scheduler);
  const connector = createConnector({ httpServer: web.server, auth, scheduler, bot, config });
  log.trace({ port: config.port }, 'Основные модули созданы');

  registerShutdown(web.server, db, bot, scheduler, connector);
  registerErrorHandlers();

  bot.onPm((from, text) => {
    log.trace({ from, raw: { from, text } }, 'Получено PM-сообщение для проверки личности');
    const result = auth.handleProof(text, from);
    connector.notifyProof(result);
  });

  await db.acquireLeaderLock();
  bot.onState((online) => {
    log.info({ online }, 'Изменилось состояние бота');
    connector.broadcastBotState(online);
  });
  scheduler.onChange(connector.broadcastChange);
  await bot.start();
  scheduler.start();
  log.info({ port: config.port }, 'Приложение запущено');
}

function registerShutdown(server, db, bot, scheduler, connector) {
  let isShuttingDown = false;

  const shutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    stopDebugWarning();

    log.info({ signal }, 'Получен сигнал завершения');
    const forceTimer = startForceTimer();

    try {
      scheduler.stop();
      bot.stop();
      await connector.close();
      await closeServer(server);
      await db.close();
      log.info({}, 'Завершение выполнено');
      clearTimeout(forceTimer);
      process.exit(0);
    } catch (err) {
      log.error({ err, raw: err }, 'Ошибка при завершении приложения');
      clearTimeout(forceTimer);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

function startForceTimer() {
  const timer = setTimeout(() => {
    log.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, 'Принудительное завершение по таймауту');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  timer.unref();
  return timer;
}


function registerErrorHandlers() {
  process.on('unhandledRejection', (reason) => {
    log.error({ reason: reason?.message || String(reason) }, 'Необработанное отклонение Promise');
    if (log.isLevelEnabled('trace')) {
      log.trace({ raw: reason }, 'Полные данные необработанного отклонения Promise');
    }
  });
}

main().catch((err) => {
  log.fatal({ err }, 'Не удалось запустить приложение');
  if (log.isLevelEnabled('trace')) {
    log.trace({ raw: err }, 'Полные данные ошибки запуска');
  }
  process.exit(1);
});
