// src/index.js — сборка, запуск, graceful shutdown
// Вход → loadConfig → createDb → startWeb → acquireLeaderLock → createBot/Scheduler → start

import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { createBot } from './bot/index.js';
import { createAuth } from './auth/index.js';
import { createScheduler } from './scheduler/index.js';
import { createConnector } from './connector/index.js';
import { startWeb, closeServer } from './web.js';
import { createLogger, runWithTraceId } from './logger.js';

const log = createLogger('index');
const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main() {
  const config = loadConfig();
  const debugWarningTimer = startDebugWarning();
  log.trace({ raw: config }, 'Запуск приложения с конфигурацией');

  const db = await createDb(config);
  log.trace({}, 'Модуль базы данных создан');

  const bot = createBot(config);
  const auth = createAuth({ directory: bot.directory });
  const scheduler = createScheduler({ db, bot, can: auth.can, config });
  const web = startWeb(config, db, bot, scheduler);
  const connector = createConnector({ httpServer: web.server, auth, scheduler, bot, config });
  log.trace({ port: config.port }, 'Основные модули созданы');

  registerShutdown(web.server, db, bot, scheduler, connector, debugWarningTimer);
  registerErrorHandlers();

  bot.onPm((from, text) => runWithTraceId('cytube-pm', () => {
    log.trace({ from, raw: { from, text } }, 'Получено PM-сообщение для проверки личности');
    const result = auth.handleProof(text, from);
    connector.notifyProof(result);
  }));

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

function registerShutdown(server, db, bot, scheduler, connector, debugWarningTimer) {
  let isShuttingDown = false;

  const shutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    if (debugWarningTimer) clearInterval(debugWarningTimer);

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


function startDebugWarning() {
  if (process.env.DEBUG !== '1') return null;

  const writeWarning = () => {
    log.warn({
      debug: process.env.DEBUG,
      raw: {
        warning: 'DEBUG=1 пишет пароли, токены, challenge-коды, request/response body и SQL-параметры в stdout и кольцевой буфер',
      },
    }, 'ВНИМАНИЕ: включён DEBUG=1. Логи содержат секреты и полные диагностические данные');
  };

  writeWarning();
  const timer = setInterval(writeWarning, 5 * 60 * 1000);
  timer.unref();
  return timer;
}

function registerErrorHandlers() {
  process.on('unhandledRejection', (reason) => {
    log.error({ reason, raw: reason }, 'Необработанное отклонение Promise');
  });
}

main().catch((err) => {
  log.fatal({ err, raw: err }, 'Не удалось запустить приложение');
  process.exit(1);
});
