// src/admin/index.js — HTTP API административного интерфейса под HTTP Basic.
// Общается с фасадами bot, scheduler и db; не читает process.env и не проверяет credentials.

import express from 'express';
import { createLogger, getRecentLogs } from '../logger.js';

const log = createLogger('admin');
const ADMIN_ACTOR = Object.freeze({ username: 'admin', rank: 0, isAdmin: true });
// Максимальная длина одной строки Cookie в символах: покрывает полный заголовок Cookie браузера (до 16 КБ).
const MAX_PARSER_COOKIE_LENGTH = 16_000;
// Управляющие ASCII-символы (включая CR/LF), недопустимые в HTTP-заголовке Cookie.
const COOKIE_CONTROL_CHARS_PATTERN = /[\u0000-\u0008\u000a-\u001f\u007f]/;

/**
 * Создаёт защищённый HTTP API админки для состояния, календаря и действий администратора.
 * @param {{config: object, bot: object, scheduler: object, db: object}} options Фасады приложения.
 * @returns {import('express').Router} Express-маршрутизатор административного API.
 */
function createAdminRouter({ config, bot, scheduler, db }) {
  const router = express.Router();
  attachStatusRoutes(router, bot, scheduler, db);
  attachEventRoutes(router, config, scheduler);
  attachSettingsRoutes(router, config, scheduler, db);
  attachBotRoutes(router, config, bot);
  router.use(reportAdminError);
  return router;
}

/**
 * Подключает чтение состояния и событий к admin API.
 * @param {import('express').Router} router Маршрутизатор admin API.
 * @param {object} bot Фасад CyTube-бота.
 * @param {object} scheduler Фасад планировщика.
 * @param {object} db Фасад БД для чтения cached телеметрии.
 * @returns {void} Регистрирует GET-маршруты.
 */
function attachStatusRoutes(router, bot, scheduler, db) {
  router.get('/status', asyncRoute(
    /**
     * Возвращает состояние приложения и комнаты без запроса к PostgreSQL.
     * @param {import('express').Request} request HTTP-запрос администратора.
     * @param {import('express').Response} response HTTP-ответ администратора.
     * @returns {void} Отправляет снимок состояния без обращения к БД.
     */
    (_request, response) => {
      response.json({
        serverTime: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
        database: db.getDatabaseStatus(),
        bot: bot.getState(),
        scheduler: { running: scheduler.isRunning() },
        room: bot.directory.snapshot(),
        logs: getRecentLogs(),
      });
    },
  ));

  router.get('/events', asyncRoute(
    /**
     * Возвращает административный список всех известных событий.
     * @param {import('express').Request} request HTTP-запрос администратора.
     * @param {import('express').Response} response HTTP-ответ администратора.
     * @returns {Promise<void>} Завершается после получения списка из RAM.
     */
    async (_request, response) => {
      response.json({ events: await scheduler.listAdmin() });
    },
  ));
}

/**
 * Подключает административные операции над календарём.
 * @param {import('express').Router} router Маршрутизатор admin API.
 * @param {object} config Настройки публичного origin.
 * @param {object} scheduler Фасад планировщика.
 * @returns {void} Регистрирует CRUD-маршруты.
 */
function attachEventRoutes(router, config, scheduler) {
  router.post('/events', requireAdminMutation(config), asyncRoute(
    /**
     * Создаёт событие календаря от имени администратора.
     * @param {import('express').Request} request HTTP-запрос с данными события.
     * @param {import('express').Response} response HTTP-ответ с сохранённым событием.
     * @returns {Promise<void>} Завершается после сохранения события.
     */
    async (request, response) => {
      const event = await scheduler.create(ADMIN_ACTOR, request.body);
      response.status(201).json({ event });
    },
  ));

  router.put('/events/:id', requireAdminMutation(config), asyncRoute(
    /**
     * Изменяет событие календаря от имени администратора с проверкой версии.
     * @param {import('express').Request} request HTTP-запрос с id, version и полями события.
     * @param {import('express').Response} response HTTP-ответ с сохранённым событием.
     * @returns {Promise<void>} Завершается после сохранения изменения.
     */
    async (request, response) => {
      const event = await scheduler.update(ADMIN_ACTOR, { ...request.body, id: request.params.id });
      response.json({ event });
    },
  ));

  router.post('/events/:id/cancel', requireAdminMutation(config), asyncRoute(
    /**
     * Отменяет запланированное событие от имени администратора.
     * @param {import('express').Request} request HTTP-запрос с версией события.
     * @param {import('express').Response} response HTTP-ответ с отменённым событием.
     * @returns {Promise<void>} Завершается после сохранения отмены.
     */
    async (request, response) => {
      const event = await scheduler.cancel(ADMIN_ACTOR, {
        id: request.params.id,
        version: request.body?.version,
      });
      response.json({ event });
    },
  ));

  router.post('/events/:id/retry', requireAdminMutation(config), asyncRoute(
    /**
     * Повторно планирует завершившееся ошибкой медиа-событие.
     * @param {import('express').Request} request HTTP-запрос с версией события.
     * @param {import('express').Response} response HTTP-ответ с новым scheduled-событием.
     * @returns {Promise<void>} Завершается после сохранения повторного запуска.
     */
    async (request, response) => {
      const event = await scheduler.retryFailed(ADMIN_ACTOR, {
        id: request.params.id,
        version: request.body?.version,
      });
      response.json({ event });
    },
  ));

  router.delete('/events/:id', requireAdminMutation(config), asyncRoute(
    /**
     * Удаляет любое несcheduled-событие от имени HTTP Basic администратора.
     * @param {import('express').Request} request HTTP-запрос с id события.
     * @param {import('express').Response} response HTTP-ответ с удалённым событием.
     * @returns {Promise<void>} Завершается после hard delete и broadcast-синхронизации.
     */
    async (request, response) => {
      const event = await scheduler.deletePast(ADMIN_ACTOR, { id: request.params.id });
      response.json({ event });
    },
  ));
}

/**
 * Подключает чтение и сохранение настроек приложения (таблица settings).
 * @param {import('express').Router} router Маршрутизатор admin API.
 * @param {object} config Настройки публичного origin.
 * @param {object} scheduler Фасад планировщика с RAM-кешем настроек шедулера.
 * @param {object} db Фасад БД для прямого чтения и записи настроек стороннего парсера.
 * @returns {void} Регистрирует GET и PUT маршруты настроек.
 */
function attachSettingsRoutes(router, config, scheduler, db) {
  router.get('/settings/watched-exclusions', asyncRoute(
    (_request, response) => {
      response.json({ urls: scheduler.getWatchedExclusions() });
    },
  ));

  router.put('/settings/watched-exclusions', requireAdminMutation(config), asyncRoute(
    async (request, response) => {
      const urls = Array.isArray(request.body) ? request.body : request.body?.urls;
      response.json({ urls: await scheduler.saveWatchedExclusions(urls) });
    },
  ));

  router.get('/settings/posters', asyncRoute(
    (_request, response) => {
      response.json(scheduler.getPosterSettings());
    },
  ));

  router.put('/settings/posters', requireAdminMutation(config), asyncRoute(
    async (request, response) => {
      response.json(await scheduler.savePosterSettings(request.body));
    },
  ));

  router.get('/settings/placeholder', asyncRoute(
    (_request, response) => {
      response.json(scheduler.getPlaceholderSettings());
    },
  ));

  router.put('/settings/placeholder', requireAdminMutation(config), asyncRoute(
    async (request, response) => {
      response.json(await scheduler.savePlaceholderSettings(request.body));
    },
  ));

  router.get('/settings/admin-rank', asyncRoute(
    (_request, response) => {
      response.json(scheduler.getAdminRankSettings());
    },
  ));

  router.put('/settings/admin-rank', requireAdminMutation(config), asyncRoute(
    async (request, response) => {
      response.json(await scheduler.saveMinAdminRank(request.body));
    },
  ));

  attachParserCookieRoutes(router, config, db);
}

/**
 * Подключает маршруты прямого чтения и сохранения cookie стороннего сервиса-парсера в БД (без RAM-кеша).
 * @param {import('express').Router} router Маршрутизатор admin API.
 * @param {object} config Настройки публичного origin для проверки мутаций.
 * @param {object} db Фасад PostgreSQL с методами loadParserCookies и saveParserCookies.
 * @returns {void} Регистрирует GET и PUT маршруты /settings/cookies.
 */
function attachParserCookieRoutes(router, config, db) {
  router.get('/settings/cookies', asyncRoute(
    async (_request, response) => {
      response.json(await db.loadParserCookies());
    },
  ));

  router.put('/settings/cookies', requireAdminMutation(config), asyncRoute(
    async (request, response) => {
      const normalized = validateParserCookies(request.body);
      const saved = await db.saveParserCookies(normalized);
      log.info({
        hasRezkaCookie: saved.rezkaCookie.length > 0,
        hasFilmixCookie: saved.filmixCookie.length > 0,
      }, 'Настройки cookie сервиса-парсера сохранены');
      response.json(saved);
    },
  ));
}

/**
 * Валидирует пару строк cookie (rezka_cookie и filmix_cookie) для стороннего сервиса-парсера.
 * @param {*} input Тело PUT-запроса администратора.
 * @returns {{rezkaCookie: string, filmixCookie: string}} Обрезанные проверенные строки cookie.
 * @throws {Error} Бросает ошибку с code = 'invalid' при неверных типах, длине или управляющих символах.
 */
function validateParserCookies(input) {
  if (!input || typeof input !== 'object') {
    throw createAdminValidationError('Нужен объект со строками rezka_cookie и filmix_cookie');
  }
  const rawRezka = input.rezkaCookie !== undefined ? input.rezkaCookie : input.rezka_cookie;
  const rawFilmix = input.filmixCookie !== undefined ? input.filmixCookie : input.filmix_cookie;
  return {
    rezkaCookie: validateSingleParserCookie(rawRezka, 'rezka_cookie'),
    filmixCookie: validateSingleParserCookie(rawFilmix, 'filmix_cookie'),
  };
}

/**
 * Проверяет одну строку cookie на тип, максимальную длину и отсутствие переводов строк/управляющих байтов.
 * @param {*} rawCookie Входное значение поля cookie.
 * @param {string} fieldName Имя ключа настройки в таблице settings.
 * @returns {string} Обрезанная строка cookie (пустая строка разрешена).
 * @throws {Error} Бросает ошибку с code = 'invalid' при некорректном значении.
 */
function validateSingleParserCookie(rawCookie, fieldName) {
  if (typeof rawCookie !== 'string') {
    throw createAdminValidationError(`Поле ${fieldName} должно быть строкой`);
  }
  const normalized = rawCookie.trim();
  if (normalized.length > MAX_PARSER_COOKIE_LENGTH) {
    throw createAdminValidationError(`Длина ${fieldName} не более ${MAX_PARSER_COOKIE_LENGTH} символов`);
  }
  if (COOKIE_CONTROL_CHARS_PATTERN.test(normalized)) {
    throw createAdminValidationError(`Поле ${fieldName} не должно содержать переводов строк или управляющих символов`);
  }
  return normalized;
}

/**
 * Создаёт ошибку валидации admin API с машинным кодом invalid (HTTP 400).
 * @param {string} message Понятное сообщение для администратора.
 * @returns {Error & {code: string}} Экземпляр ошибки валидации.
 */
function createAdminValidationError(message) {
  const error = new Error(message);
  error.code = 'invalid';
  return error;
}

/**
 * Подключает административную команду переподключения бота.
 * @param {import('express').Router} router Маршрутизатор admin API.
 * @param {object} config Настройки публичного origin.
 * @param {object} bot Фасад CyTube-бота.
 * @returns {void} Регистрирует POST-маршрут.
 */
function attachBotRoutes(router, config, bot) {
  router.post('/bot/reconnect', requireAdminMutation(config), asyncRoute(
    /**
     * Запрашивает переподключение CyTube-бота.
     * @param {import('express').Request} request HTTP-запрос администратора.
     * @param {import('express').Response} response HTTP-ответ о принятии операции.
     * @returns {Promise<void>} Завершается после начала переподключения.
     */
    async (_request, response) => {
      await bot.reconnect();
      response.json({ ok: true });
    },
  ));
}

/**
 * Проверяет same-origin и нестандартный заголовок перед изменяющими admin-запросами.
 * @param {object} config Настройки публичного origin сервиса.
 * @returns {import('express').RequestHandler} Middleware защиты от CSRF.
 */
function requireAdminMutation(config) {
  const expectedOrigin = new URL(config.publicBaseUrl).origin;
  return (request, response, next) => {
    const isJson = request.is('application/json');
    const hasExpectedOrigin = request.get('origin') === expectedOrigin;
    const hasIntentHeader = request.get('x-admin-action') === '1';
    if (isJson && hasExpectedOrigin && hasIntentHeader) {
      next();
      return;
    }
    response.status(403).json({ error: { code: 'forbidden', message: 'Запрос не прошёл проверку источника' } });
  };
}

/**
 * Преобразует отклонение async-обработчика в передачу ошибки Express.
 * @param {(request: import('express').Request, response: import('express').Response) => Promise<void>} handler Асинхронный обработчик.
 * @returns {import('express').RequestHandler} Обёрнутый обработчик маршрута.
 */
function asyncRoute(handler) {
  return (request, response, next) => {
    Promise.resolve(handler(request, response)).catch(next);
  };
}

/**
 * Формирует JSON-ответ административного API с реальным текстом ошибки для отладки.
 * Admin API защищён Basic-аутентификацией и same-origin проверками, поэтому маскировать
 * сообщение сервера здесь не нужно: без него причину сбоя видно только в логах Render.
 * @param {Error} error Ошибка маршрута.
 * @param {import('express').Request} request HTTP-запрос.
 * @param {import('express').Response} response HTTP-ответ.
 * @param {import('express').NextFunction} next Следующий обработчик Express.
 * @returns {void} Отправляет нормализованную ошибку или передаёт её дальше.
 */
function reportAdminError(error, request, response, next) {
  if (response.headersSent) {
    next(error);
    return;
  }
  const code = error.code || 'internal';
  const status = resolveHttpStatus(code);
  log.warn({ code, message: error.message, method: request.method }, 'Административная операция завершилась ошибкой');
  response.status(status).json({
    error: {
      code,
      message: error.message,
    },
  });
}

/**
 * Сопоставляет код ошибки расписания с HTTP-статусом.
 * @param {string} code Машинный код ошибки.
 * @returns {number} HTTP-статус для клиента.
 */
function resolveHttpStatus(code) {
  const statuses = {
    invalid: 400,
    not_found: 404,
    locked: 409,
    conflict: 409,
    forbidden: 403,
    not_authorized: 403,
    limit_exceeded: 409,
    rate_limited: 429,
  };
  return statuses[code] || 500;
}

export { createAdminRouter };
