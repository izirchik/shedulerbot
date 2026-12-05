// src/index.js — сборка, запуск, graceful shutdown
// Вход → конфигурация/БД → HTTP → leader-lock → загрузка RAM-состояния → connector/bot/scheduler
// Не содержит бизнес-логики модулей, только связывает их жизненные циклы.

import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { createBot } from './bot/index.js';
import { createAuth } from './auth/index.js';
import { createScheduler } from './scheduler/index.js';
import { createConnector } from './connector/index.js';
import { startWeb, closeServer } from './web.js';
import { createLogger, stopDebugWarning } from './logger.js';

const log = createLogger('index');
// Отсечка graceful shutdown — 10 секунд, чтобы дождаться активной scheduler-операции.
const SHUTDOWN_TIMEOUT_MS = 10_000;
// Окно ожидания leader-lock при пересечении деплоев на Render; единица — миллисекунды.
const LEADER_LOCK_WAIT_MS = 60_000;
// Интервал между попытками получить leader-lock; единица — миллисекунды.
const LEADER_LOCK_RETRY_MS = 2_000;

/**
 * Собирает приложение и запускает компоненты в порядке их зависимостей.
 * @returns {Promise<void>} Завершается после запуска HTTP, бота и планировщика.
 * @throws {Error} Отклоняет Promise при ошибке создания компонентов или старта.
 */
async function main() {
  const config = loadConfig();
  log.trace({
    port: config.port,
    publicBaseUrl: config.publicBaseUrl,
    cytubeChannel: config.cytubeChannel,
    nodeEnv: config.nodeEnv,
    debugRegistry: config.debugRegistry,
  }, 'Запуск приложения с конфигурацией');

  const db = await createDb(config);
  log.trace({}, 'Модуль базы данных создан');

  const bot = createBot(config);
  const auth = createAuth({ directory: bot.directory, minCreateRank: config.minCreateRank });
  const scheduler = createScheduler({ db, bot, can: auth.can, config });
  const web = startWeb(config, bot, scheduler, db);
  log.debug({ port: config.port }, 'Основные модули созданы');

  registerErrorHandlers();

  await acquireLeaderLockWithWait(db);
  await scheduler.initialize();
  const connector = createConnector({ httpServer: web.server, auth, scheduler, bot, config });
  registerShutdown(web.server, db, bot, scheduler, connector);

  bot.onPm((from, text) => handleBotPm(bot, auth, connector, config, from, text));

  bot.onState(
    /**
     * Перепланирует таймер и рассылает новое состояние доступности бота.
     * @param {boolean} online Признак готовности бота к выполнению.
     * @returns {void} Ничего не возвращает.
     */
    (online) => {
      log.info({ online }, 'Изменилось состояние бота');
      scheduler.notifyAvailabilityChanged();
      connector.broadcastBotState(online);
    },
  );
  scheduler.onChange(connector.broadcastChange);
  await bot.start();
  scheduler.start();
  log.info({ port: config.port }, 'Приложение запущено');
}

/**
 * Обрабатывает входящий PM challenge, уведомляет connector и отвечает пользователю в PM.
 * @param {object} bot Фасад CyTube-бота с методом sendPm().
 * @param {object} auth Фасад авторизации.
 * @param {object} connector Фасад Socket.IO connector.
 * @param {object} config Проверенная конфигурация приложения.
 * @param {string} from Имя отправителя PM.
 * @param {string} text Текст PM.
 * @returns {void} Ничего не возвращает.
 */
function handleBotPm(bot, auth, connector, config, from, text) {
  log.trace({ from, raw: { from, text } }, 'Получено PM-сообщение для проверки личности');
  const result = auth.handleProof(text, from);
  connector.notifyProof(result);
  replyToAuthPm(bot, auth, config, from, result);
}

/**
 * Отправляет пользователю понятный ответ в PM по итогам проверки личности и прав редактирования.
 * @param {object} bot Фасад CyTube-бота с методом sendPm().
 * @param {object} auth Фасад авторизации с методом can().
 * @param {object} config Проверенная конфигурация приложения.
 * @param {string} from Имя отправителя исходного PM.
 * @param {object} result Результат auth.handleProof().
 * @returns {void} Ничего не возвращает; при невалидном challenge ответ не отправляется.
 */
function replyToAuthPm(bot, auth, config, from, result) {
  if (!result?.ok || !result.actor) return;
  const recipient = result.actor.username || from;
  const hasEditRights = canEditCalendar(auth, config, result.actor);
  const message = hasEditRights ? 'Успешно' : 'Недостаточно прав для редактирования календаря';
  bot.sendPm(recipient, message);
}

/**
 * Проверяет, может ли подтверждённый пользователь редактировать календарь комнаты.
 * @param {object} auth Фасад авторизации с методом can().
 * @param {object} config Проверенная конфигурация приложения.
 * @param {object} actor Подтверждённый пользователь CyTube.
 * @returns {boolean} true, если пользователь может создавать медиа/команды или удалять чужие/прошедшие.
 */
function canEditCalendar(auth, config, actor) {
  return auth.can(actor, 'create', {}).ok
    || (Boolean(config.mediabotName) && auth.can(actor, 'create', { kind: 'command' }).ok)
    || auth.can(actor, 'deletePast', {}).ok;
}

/**
 * Получает leader-lock, ожидая освобождения при пересечении деплоев.
 * Render может поднять новый инстанс до остановки старого; без ожидания новый процесс
 * упал бы на занятом advisory lock, и деплой выглядел бы сломанным. Реальные ошибки БД
 * не ретраятся — они означают неверную конфигурацию или недоступную базу.
 * @param {object} db Интерфейс БД с методом acquireLeaderLock().
 * @returns {Promise<void>} Завершается после получения lock.
 * @throws {Error} Ошибка БД или ошибка занятого lock после истечения окна ожидания.
 */
async function acquireLeaderLockWithWait(db) {
  const waitUntil = Date.now() + LEADER_LOCK_WAIT_MS;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    if (await tryAcquireLeaderLock(db)) return;
    if (Date.now() >= waitUntil) {
      const timeoutError = new Error('Leader-lock занят дольше отведённого окна ожидания');
      timeoutError.code = 'LEADER_LOCK_BUSY';
      throw timeoutError;
    }
    log.warn({ attempt, retryDelayMs: LEADER_LOCK_RETRY_MS, waitMs: LEADER_LOCK_WAIT_MS }, 'Leader-lock занят, ждём освобождения');
    await waitForLeaderLockRetry(LEADER_LOCK_RETRY_MS);
  }
}

/**
 * Пытается получить leader-lock и отличает занятый lock от реальной ошибки БД.
 * @param {object} db Интерфейс БД с методом acquireLeaderLock().
 * @returns {Promise<boolean>} true — lock получен; false — lock удерживает другой экземпляр.
 * @throws {Error} Любая ошибка, кроме занятого leader-lock.
 */
async function tryAcquireLeaderLock(db) {
  try {
    await db.acquireLeaderLock();
    return true;
  } catch (err) {
    if (err.code === 'LEADER_LOCK_BUSY') return false;
    throw err;
  }
}

/**
 * Ждёт заданное время перед следующей попыткой получить leader-lock.
 * @param {number} milliseconds Длительность ожидания в миллисекундах.
 * @returns {Promise<void>} Завершается по таймеру.
 */
function waitForLeaderLockRetry(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

/**
 * Регистрирует обработчики завершения и закрывает компоненты в безопасном порядке.
 * @param {object} server HTTP-сервер приложения.
 * @param {object} db Интерфейс базы данных и leader-lock.
 * @param {object} bot Интерфейс управления CyTube-ботом.
 * @param {object} scheduler Интерфейс управления планировщиком.
 * @param {object} connector Интерфейс Socket.IO connector.
 * @returns {void} Ничего не возвращает.
 */
function registerShutdown(server, db, bot, scheduler, connector) {
  let isShuttingDown = false;

  /**
   * Останавливает компоненты и освобождает leader-lock после активной операции.
   * @param {string} signal Имя системного сигнала завершения.
   * @returns {Promise<void>} Завершается после закрытия компонентов или выхода с ошибкой.
   */
  const shutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    stopDebugWarning();

    log.info({ signal }, 'Получен сигнал завершения');
    const forceTimer = startForceTimer();

    try {
      await scheduler.stop();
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

  process.on(
    'SIGTERM',
    /**
     * Завершает приложение после получения SIGTERM.
     * @returns {Promise<void>} Завершается после процедуры graceful shutdown.
     */
    () => shutdown('SIGTERM'),
  );
  process.on(
    'SIGINT',
    /**
     * Завершает приложение после получения SIGINT.
     * @returns {Promise<void>} Завершается после процедуры graceful shutdown.
     */
    () => shutdown('SIGINT'),
  );
}

/**
 * Завершает процесс, если graceful shutdown не укладывается в заданный срок.
 * @returns {NodeJS.Timeout} Таймер принудительного завершения процесса.
 */
function startForceTimer() {
  const timer = setTimeout(
    /**
     * Прерывает процесс, если graceful shutdown не завершился вовремя.
     * @returns {never} Завершает процесс с кодом 1.
     */
    () => {
      log.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, 'Принудительное завершение по таймауту');
      process.exit(1);
    },
    SHUTDOWN_TIMEOUT_MS,
  );
  timer.unref();
  return timer;
}


/**
 * Регистрирует обработчик необработанных отклонений Promise.
 * @returns {void} Ничего не возвращает.
 */
function registerErrorHandlers() {
  process.on(
    'unhandledRejection',
    /**
     * Записывает причину необработанного отклонения Promise.
     * @param {*} reason Причина, переданная в reject.
     * @returns {void} Ничего не возвращает.
     */
    (reason) => {
      log.error({ err: reason }, 'Необработанное отклонение Promise');
      if (log.isLevelEnabled('trace')) {
        log.trace({ raw: reason }, 'Полные данные необработанного отклонения Promise');
      }
    },
  );
}

main().catch(
  /**
   * Логирует ошибку сборки или запуска приложения и завершает процесс.
   * @param {Error} err Ошибка запуска приложения.
   * @returns {never} Завершает процесс с кодом 1.
   */
  (err) => {
    log.fatal({ err }, 'Не удалось запустить приложение');
    if (log.isLevelEnabled('trace')) {
      log.trace({ raw: err }, 'Полные данные ошибки запуска');
    }
    process.exit(1);
  },
);
