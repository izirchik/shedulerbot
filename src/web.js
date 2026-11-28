// Запускает HTTP-сервер и обслуживает статические страницы и health endpoint.
// Общается с Express, logger и переданными фасадами bot/scheduler.
// Не обращается к PostgreSQL и не владеет состоянием бизнес-модулей.

import express from 'express';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createLogger, runWithTraceId } from './logger.js';

const log = createLogger('web');
const TEST_PAGE_DIR = fileURLToPath(new URL('../public/test', import.meta.url));

/**
 * Создаёт HTTP-приложение и запускает его на заданном порту.
 * Шаги: собрать Express-приложение → подключить middleware и маршруты → слушать порт.
 * @param {object} config Настройки HTTP-сервера и диагностики.
 * @param {object | null} [bot=null] Фасад CyTube-бота или null до его запуска.
 * @param {object | null} [scheduler=null] Фасад планировщика или null до его запуска.
 * @returns {{app: object, server: object}} Express-приложение и запущенный HTTP-сервер.
 * @throws {Error} Если Express не может создать или запустить HTTP-сервер.
 */
function startWeb(config, bot = null, scheduler = null) {
  log.info({ port: config.port }, 'Запуск HTTP-сервера');
  const app = buildApp(config, bot, scheduler);
  const server = listen(app, config.port);
  return { app, server };
}

/**
 * Собирает middleware и маршруты HTTP-приложения.
 * @param {object} config Настройки HTTP-приложения.
 * @param {object | null} bot Фасад CyTube-бота или null до его запуска.
 * @param {object | null} scheduler Фасад планировщика или null до его запуска.
 * @returns {object} Готовое Express-приложение.
 */
function buildApp(config, bot, scheduler) {
  const app = express();
  app.disable('x-powered-by');
  app.use(logHttpRequests);
  app.use('/test', express.static(path.join(TEST_PAGE_DIR)));

  /**
   * Формирует ответ состояния без запроса к БД.
   * @param {object} request HTTP-запрос health endpoint.
   * @param {object} response HTTP-ответ health endpoint.
   * @returns {void} Отправляет JSON-ответ со статусом HTTP 200.
   */
  function respondToHealth(request, response) {
    handleHealth(request, response, config, bot, scheduler);
  }

  app.get('/health', respondToHealth);
  return app;
}

/**
 * Логирует HTTP-запрос и ответ в контексте traceId.
 * @param {object} request Входящий HTTP-запрос.
 * @param {object} response Формируемый HTTP-ответ.
 * @param {() => void} next Продолжает обработку запроса в Express.
 * @returns {void} Передаёт запрос следующему middleware.
 */
function logHttpRequests(request, response, next) {
  /**
   * Выполняет логирование внутри контекста одного HTTP-запроса.
   * @returns {void} Завершает синхронную настройку логирования запроса.
   */
  return runWithTraceId('http-request', () => {
    const startedAt = Date.now();
    const rawRequest = { method: request.method, url: request.originalUrl, headers: request.headers, body: request.body };
    log.trace({ method: request.method, url: request.originalUrl, raw: rawRequest }, 'Получен HTTP-запрос');

    /**
     * Записывает метаданные ответа после завершения отправки клиенту.
     * @returns {void} Добавляет запись в trace-журнал.
     */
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

/**
 * Начинает принимать HTTP-соединения на порту приложения.
 * @param {object} app Настроенное Express-приложение.
 * @param {number} port Номер TCP-порта для HTTP-сервера.
 * @returns {object} Запущенный HTTP-сервер.
 */
function listen(app, port) {
  /**
   * Сообщает, что HTTP-сервер начал принимать соединения.
   * @returns {void} Записывает порт в журнал.
   */
  const server = app.listen(port, () => {
    log.info({ port }, 'HTTP-сервер слушает порт');
  });
  return server;
}

/**
 * Возвращает состояние сервисов без обращения к PostgreSQL.
 * @param {object} _request HTTP-запрос health endpoint.
 * @param {object} response HTTP-ответ health endpoint.
 * @param {object} config Настройки health endpoint.
 * @param {object | null} bot Фасад CyTube-бота или null до его запуска.
 * @param {object | null} scheduler Фасад планировщика или null до его запуска.
 * @returns {void} Отправляет JSON-ответ с HTTP 200.
 */
function handleHealth(_request, response, config, bot, scheduler) {
  const body = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    services: {
      db: 'not_checked',
      bot: resolveBotStatus(bot),
      scheduler: resolveSchedulerStatus(scheduler),
    },
  };

  addRegistrySnapshot(body, config, bot);
  log.trace({ services: body.services, raw: body }, 'Сформирован ответ /health');
  response.status(200).json(body);
}

/**
 * Добавляет отладочный снимок состояния бота и оставляет статус БД непроверенным.
 * @param {object} body Формируемый ответ health endpoint.
 * @param {object} config Настройки включения снимка реестра.
 * @param {object | null} bot Фасад CyTube-бота или null до его запуска.
 * @returns {void} Изменяет ответ только при включённой отладке и доступном боте.
 */
function addRegistrySnapshot(body, config, bot) {
  if (!(config.debugRegistry || config.debug === '1') || !bot) return;
  const botState = bot.getState();
  body.registry = {
    ...bot.directory.snapshot(),
    db: body.services.db,
    botConnected: botState.connected,
    synced: botState.online,
    playlistLocked: botState.playlistLocked,
  };
  log.trace({ raw: body.registry }, 'Снимок реестра добавлен в /health');
}

/**
 * Определяет доступность фасада CyTube-бота по его текущему состоянию.
 * @param {object | null} bot Фасад CyTube-бота или null до его запуска.
 * @returns {string} Статус бота: not_started, ready, kicked или connecting.
 */
function resolveBotStatus(bot) {
  if (!bot) return 'not_started';
  if (bot.isReady()) return 'ready';
  if (bot.getState().kicked) return 'kicked';
  return 'connecting';
}

/**
 * Определяет состояние фасада планировщика.
 * @param {object | null} scheduler Фасад планировщика или null до его запуска.
 * @returns {string} Статус планировщика: not_started, running или stopped.
 */
function resolveSchedulerStatus(scheduler) {
  if (!scheduler) return 'not_started';
  return scheduler.isRunning() ? 'running' : 'stopped';
}

/**
 * Закрывает HTTP-сервер и сообщает об ошибке завершения через отклонённый Promise.
 * @param {object} server HTTP-сервер, который необходимо закрыть.
 * @returns {Promise<void>} Завершается после закрытия сервера.
 * @throws {Error} Отклоняет Promise при ошибке закрытия HTTP-сервера.
 */
function closeServer(server) {
  /**
   * Закрывает listener и передаёт вызывающему коду результат операции.
   * @param {(value: void) => void} resolve Завершает Promise при успешном закрытии.
   * @param {(reason: Error) => void} reject Отклоняет Promise при ошибке закрытия.
   * @returns {void} Завершает Promise либо передаёт ошибку закрытия.
   */
  return new Promise((resolve, reject) => {
    log.info({}, 'Закрытие HTTP-сервера');
    /**
     * Завершает обработку результата закрытия сервера.
     * @param {Error | undefined} err Ошибка закрытия или undefined при успехе.
     * @returns {void} Завершает Promise закрытия.
     */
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
