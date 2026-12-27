// src/admin/index.js — HTTP API административного интерфейса под HTTP Basic.
// Общается с фасадами bot, scheduler, db и moovieApi; не читает process.env и не проверяет credentials.

import express from 'express';
import { applyLoggingConfig, createLogger, getRecentLogs } from '../logger.js';
import { createMoovieApiClient } from '../moovieapi/index.js';
import { applySingleSettingToConfig } from '../config.js';
import {
  APP_SETTINGS_DEFINITIONS,
  DEFINITIONS_BY_KEY,
  SETTINGS_GROUPS,
  toStoredSettingValue,
  validateSettingValue,
} from '../settings-registry.js';

const log = createLogger('admin');
const ADMIN_ACTOR = Object.freeze({ username: 'admin', rank: 0, isAdmin: true });
// Максимальная длина одной строки Cookie в символах: покрывает полный заголовок Cookie браузера (до 16 КБ).
const MAX_PARSER_COOKIE_LENGTH = 16_000;
// Управляющие ASCII-символы (включая CR/LF), недопустимые в HTTP-заголовке Cookie и строковых фильтрах.
const COOKIE_CONTROL_CHARS_PATTERN = /[\u0000-\u0008\u000a-\u001f\u007f]/;
const ALLOWED_MOOVIEAPI_LOG_LEVELS = new Set(['all', 'error', 'warn']);
// Нижняя граница параметра limit в REST API логов MoovieAPI (единица — количество записей).
const MIN_MOOVIEAPI_LOGS_LIMIT = 1;
// Верхняя граница параметра limit в REST API логов MoovieAPI (единица — количество записей).
const MAX_MOOVIEAPI_LOGS_LIMIT = 500;
// Максимальная длина фильтра scope по имени модуля MoovieAPI в символах.
const MAX_MOOVIEAPI_SCOPE_LENGTH = 120;
// Максимальная длина поисковой подстроки q для журнала MoovieAPI в символах.
const MAX_MOOVIEAPI_SEARCH_LENGTH = 300;

/**
 * Создаёт защищённый HTTP API админки для состояния, календаря, логов парсера и действий администратора.
 * Шаги: подключить маршруты статуса и событий → настройки → прокси логов MoovieAPI → управление ботом → обработчик ошибок.
 * @param {{config: object, bot: object, scheduler: object, db: object, moovieApi?: object | null}} options Фасады приложения.
 * @returns {import('express').Router} Express-маршрутизатор административного API.
 */
function createAdminRouter({ config, bot, scheduler, db, moovieApi = null }) {
  const router = express.Router();
  const moovieApiClient = moovieApi || createMoovieApiClient(config, { loadBaseUrl: db?.loadMoovieApiUrl });
  const moovieApiTokenState = { cachedDbToken: null };
  attachStatusRoutes(router, bot, scheduler, db);
  attachEventRoutes(router, config, scheduler);
  attachSettingsRoutes(router, config, scheduler, db, moovieApiClient, moovieApiTokenState);
  attachMoovieApiLogsRoutes(router, config, moovieApiClient, db, moovieApiTokenState);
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
function attachSettingsRoutes(router, config, scheduler, db, moovieApiClient, moovieApiTokenState) {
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
  attachAppSettingsRoutes(router, config, scheduler, db, moovieApiClient, moovieApiTokenState);
}

/**
 * Подключает чтение и пакетное сохранение всех перенесённых в Supabase настроек приложения.
 * При сохранении обновляет БД, runtime config и живые подсистемы (логгер, MoovieAPI, min_admin_rank).
 * @param {import('express').Router} router Маршрутизатор admin API.
 * @param {object} config Рабочий объект runtime config.
 * @param {object} scheduler Фасад планировщика.
 * @param {object} db Фасад БД.
 * @param {object} moovieApiClient Клиент сервиса MoovieAPI.
 * @param {{cachedDbToken: string | null}} moovieApiTokenState Кэш токена логов MoovieAPI.
 * @returns {void} Регистрирует GET и PUT /settings/app.
 */
function attachAppSettingsRoutes(router, config, scheduler, db, moovieApiClient, moovieApiTokenState) {
  router.get('/settings/app', asyncRoute(
    async (_request, response) => {
      response.json(buildAppSettingsResponse(config));
    },
  ));

  router.put('/settings/app', requireAdminMutation(config), asyncRoute(
    async (request, response) => {
      const updates = parseAppSettingsPayload(request.body, config);
      const entries = updates.map(({ definition, value }) => [definition.key, value]);
      if (entries.length === 0) {
        response.json({ savedKeys: [], ...buildAppSettingsResponse(config) });
        return;
      }

      await db.saveSettingsBatch(entries);

      let loggingChanged = false;
      for (const { definition, value } of updates) {
        applySingleSettingToConfig(config, definition, value);
        if (definition.key === 'log_level' || definition.key === 'debug' || definition.key === 'trace') {
          loggingChanged = true;
        }
        if (definition.key === 'moovieapi_url') {
          moovieApiClient.invalidateBaseUrlCache?.();
        }
        if (definition.key === 'moovieapi_logs_token' && moovieApiTokenState) {
          moovieApiTokenState.cachedDbToken = value;
        }
        if (definition.key === 'min_admin_rank' && typeof scheduler?.saveMinAdminRank === 'function') {
          await scheduler.saveMinAdminRank(value);
        }
      }

      if (loggingChanged) {
        applyLoggingConfig({
          logLevel: config.logLevel,
          debug: config.debug,
          trace: config.trace,
        });
      }

      const savedKeys = updates.map(({ definition }) => definition.key);
      log.info({ savedKeys, count: savedKeys.length }, 'Настройки приложения сохранены в таблицу settings');
      response.json({ savedKeys, ...buildAppSettingsResponse(config) });
    },
  ));
}

/**
 * Собирает ответ GET/PUT /admin/api/settings/app со схемой групп, значениями и источниками.
 * @param {object} config Текущий объект runtime config.
 * @returns {{groups: ReadonlyArray<object>, items: Array<object>, bootstrap: object}} Снимок настроек.
 */
function buildAppSettingsResponse(config) {
  const sources = config.settingSources || {};
  const items = APP_SETTINGS_DEFINITIONS.map((definition) => ({
    key: definition.key,
    groupId: definition.groupId,
    label: definition.label,
    description: definition.description,
    type: definition.type,
    options: definition.options || null,
    min: definition.min ?? null,
    max: definition.max ?? null,
    step: definition.step ?? null,
    placeholder: definition.placeholder || '',
    applyMode: definition.applyMode,
    required: Boolean(definition.required),
    value: toStoredSettingValue(definition, config[definition.configKey]),
    source: sources[definition.key] || 'default',
  }));
  return {
    groups: SETTINGS_GROUPS,
    items,
    bootstrap: {
      port: config.port,
      nodeEnv: config.nodeEnv,
      databaseConfigured: Boolean(config.databaseUrl),
    },
  };
}

/**
 * Проверяет и нормализует тело PUT /admin/api/settings/app.
 * @param {*} body Тело JSON-запроса ({ settings: { [key]: value } } или { key, value }).
 * @param {object} config Текущий объект runtime config для проверки парных значений.
 * @returns {Array<{definition: import('../settings-registry.js').SettingDefinition, value: string|number|boolean}>} Проверенные обновления.
 */
function parseAppSettingsPayload(body, config) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createAdminValidationError('Нужен JSON-объект с полем settings');
  }
  const rawMap = body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)
    ? body.settings
    : (typeof body.key === 'string' ? { [body.key]: body.value } : null);
  if (!rawMap) {
    throw createAdminValidationError('Передайте объект settings или пару key/value');
  }

  const updates = [];
  const nextAdmin = { user: config.adminUser, password: config.adminPassword };
  for (const [key, rawValue] of Object.entries(rawMap)) {
    const definition = DEFINITIONS_BY_KEY.get(key);
    if (!definition) {
      throw createAdminValidationError(`Неизвестный ключ настройки: ${key}`);
    }
    const validatedValue = validateSettingValue(definition, rawValue, { nodeEnv: config.nodeEnv });
    if (definition.required && String(validatedValue).trim() === '') {
      throw createAdminValidationError(`Обязательный параметр ${definition.label} не может быть пустым`);
    }
    if (key === 'admin_user') nextAdmin.user = String(validatedValue);
    if (key === 'admin_password') nextAdmin.password = String(validatedValue);
    updates.push({ definition, value: validatedValue });
  }

  const hasAnyAdmin = Boolean(nextAdmin.user) || Boolean(nextAdmin.password);
  if (hasAnyAdmin && (!nextAdmin.user || !nextAdmin.password)) {
    throw createAdminValidationError('ADMIN_USER и ADMIN_PASSWORD должны быть заданы парой (или оба пустыми)');
  }
  return updates;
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
 * Подключает защищённые прокси-маршруты чтения и очистки журнала ошибок сервиса MoovieAPI.
 * Токен читается из Supabase (settings.moovieapi_logs_token) с запасным значением из .env
 * и подставляется только на сервере; при ответе upstream_auth выполняется однократное перечитывание из БД.
 * @param {import('express').Router} router Маршрутизатор admin API.
 * @param {object} config Настройки публичного origin для проверки мутаций и запасного MOOVIEAPI_LOGS_TOKEN.
 * @param {object} moovieApiClient Клиент сервиса moovieapi с методами fetchLogs и clearLogs.
 * @param {object} db Фасад БД для чтения ключа moovieapi_logs_token из таблицы settings.
 * @returns {void} Регистрирует GET /moovieapi-logs и POST /moovieapi-logs/clear.
 */
function attachMoovieApiLogsRoutes(router, config, moovieApiClient, db, tokenState = { cachedDbToken: null }) {
  /**
   * Возвращает актуальный токен логов: приоритет у settings.moovieapi_logs_token в Supabase, иначе .env.
   * @param {boolean} [forceReload=false] Принудительно перечитать ключ из таблицы settings.
   * @returns {Promise<string>} Токен доступа к логам (может быть пустой строкой).
   */
  async function resolveLogsToken(forceReload = false) {
    if (typeof db?.loadMoovieApiLogsToken === 'function' && (forceReload || tokenState.cachedDbToken === null)) {
      tokenState.cachedDbToken = await db.loadMoovieApiLogsToken();
    }
    return tokenState.cachedDbToken || config?.moovieApiLogsToken || '';
  }

  /**
   * Выполняет операцию с MoovieAPI и при upstream_auth один раз перечитывает токен из Supabase.
   * @param {(token: string) => Promise<object>} operation Вызов fetchLogs или clearLogs.
   * @returns {Promise<object>} Ответ сервиса MoovieAPI.
   */
  async function callWithTokenRefresh(operation) {
    const firstToken = await resolveLogsToken(false);
    try {
      return await operation(firstToken);
    } catch (err) {
      if (err?.code !== 'upstream_auth' || typeof db?.loadMoovieApiLogsToken !== 'function') {
        throw err;
      }
      const refreshedToken = await resolveLogsToken(true);
      if (!refreshedToken || refreshedToken === firstToken) {
        throw err;
      }
      return operation(refreshedToken);
    }
  }

  router.get('/moovieapi-logs', asyncRoute(
    /**
     * Проксирует проверенные query-параметры в GET <settings.moovieapi_url>/api/logs.
     * @param {import('express').Request} request HTTP-запрос администратора.
     * @param {import('express').Response} response HTTP-ответ с журналом ошибок MoovieAPI.
     * @returns {Promise<void>} Завершается после получения и передачи JSON-ответа.
     */
    async (request, response) => {
      const query = validateMoovieApiLogsQuery(request.query);
      const logsPayload = await callWithTokenRefresh((token) => moovieApiClient.fetchLogs(query, token));
      response.json(logsPayload);
    },
  ));

  router.post('/moovieapi-logs/clear', requireAdminMutation(config), asyncRoute(
    /**
     * Проксирует команду очистки журнала в POST <settings.moovieapi_url>/api/logs/clear.
     * @param {import('express').Request} request HTTP-запрос с полем level ('all' | 'error' | 'warn').
     * @param {import('express').Response} response HTTP-ответ с количеством удалённых записей.
     * @returns {Promise<void>} Завершается после очистки журнала на стороне MoovieAPI.
     */
    async (request, response) => {
      const level = validateMoovieApiClearLevel(request.body);
      const result = await callWithTokenRefresh((token) => moovieApiClient.clearLogs(level, token));
      log.info({ level, deleted: result?.deleted ?? null }, 'Очищен журнал ошибок сервиса MoovieAPI');
      response.json(result);
    },
  ));
}

/**
 * Проверяет и нормализует query-параметры запроса GET /admin/api/moovieapi-logs.
 * @param {object | undefined} rawQuery Объект request.query из Express.
 * @returns {{level?: string, scope?: string, q?: string, limit?: number, offset?: number, since_id?: number}} Безопасный набор параметров.
 * @throws {Error} Бросает ошибку с code = 'invalid' при выходе параметров за допустимые границы.
 */
function validateMoovieApiLogsQuery(rawQuery) {
  const query = {};
  const level = validateOptionalLogsString(rawQuery?.level, 'level', 16);
  if (level) {
    if (!ALLOWED_MOOVIEAPI_LOG_LEVELS.has(level)) {
      throw createAdminValidationError('Параметр level должен иметь значение all, error или warn');
    }
    query.level = level;
  }

  const scope = validateOptionalLogsString(rawQuery?.scope, 'scope', MAX_MOOVIEAPI_SCOPE_LENGTH);
  if (scope) query.scope = scope;

  const search = validateOptionalLogsString(rawQuery?.q, 'q', MAX_MOOVIEAPI_SEARCH_LENGTH);
  if (search) query.q = search;

  const limit = validateOptionalLogsInteger(
    rawQuery?.limit,
    'limit',
    MIN_MOOVIEAPI_LOGS_LIMIT,
    MAX_MOOVIEAPI_LOGS_LIMIT,
  );
  if (limit !== undefined) query.limit = limit;

  const offset = validateOptionalLogsInteger(rawQuery?.offset, 'offset', 0, Number.MAX_SAFE_INTEGER);
  if (offset !== undefined) query.offset = offset;

  const sinceId = validateOptionalLogsInteger(rawQuery?.since_id, 'since_id', 0, Number.MAX_SAFE_INTEGER);
  if (sinceId !== undefined) query.since_id = sinceId;

  return query;
}

/**
 * Проверяет необязательный строковый query-параметр на тип, длину и отсутствие управляющих символов.
 * @param {*} rawValue Входное значение параметра из request.query.
 * @param {string} parameterName Имя параметра для сообщения об ошибке.
 * @param {number} maxLength Максимально допустимая длина строки в символах.
 * @returns {string} Обрезанная непустая строка либо пустая строка, если параметр не задан.
 * @throws {Error} Бросает ошибку с code = 'invalid' при массиве, превышении длины или управляющих символах.
 */
function validateOptionalLogsString(rawValue, parameterName, maxLength) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return '';
  if (typeof rawValue !== 'string') {
    throw createAdminValidationError(`Параметр ${parameterName} должен быть строкой`);
  }
  const normalized = rawValue.trim();
  if (normalized.length > maxLength) {
    throw createAdminValidationError(`Длина параметра ${parameterName} не более ${maxLength} символов`);
  }
  if (COOKIE_CONTROL_CHARS_PATTERN.test(normalized)) {
    throw createAdminValidationError(`Параметр ${parameterName} содержит недопустимые управляющие символы`);
  }
  return normalized;
}

/**
 * Проверяет необязательный целочисленный query-параметр и его вхождение в допустимый диапазон.
 * @param {*} rawValue Входное значение параметра из request.query.
 * @param {string} parameterName Имя параметра для сообщения об ошибке.
 * @param {number} minValue Минимальное допустимое целое значение.
 * @param {number} maxValue Максимальное допустимое целое значение.
 * @returns {number | undefined} Проверенное целое число или undefined, если параметр не передан.
 * @throws {Error} Бросает ошибку с code = 'invalid' при нечисловом или выходящем за границы значении.
 */
function validateOptionalLogsInteger(rawValue, parameterName, minValue, maxValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return undefined;
  if (typeof rawValue !== 'string' || !/^\d+$/.test(rawValue.trim())) {
    throw createAdminValidationError(`Параметр ${parameterName} должен быть целым неотрицательным числом`);
  }
  const parsed = Number(rawValue.trim());
  if (!Number.isSafeInteger(parsed) || parsed < minValue || parsed > maxValue) {
    throw createAdminValidationError(`Параметр ${parameterName} должен быть в диапазоне ${minValue}..${maxValue}`);
  }
  return parsed;
}

/**
 * Проверяет уровень очистки логов в теле POST /admin/api/moovieapi-logs/clear.
 * @param {*} body Разобранное JSON-тело запроса.
 * @returns {string} Допустимый уровень очистки ('all' | 'error' | 'warn').
 * @throws {Error} Бросает ошибку с code = 'invalid' при неподдерживаемом значении level.
 */
function validateMoovieApiClearLevel(body) {
  if (body !== undefined && (body === null || typeof body !== 'object' || Array.isArray(body))) {
    throw createAdminValidationError('Тело запроса должно быть JSON-объектом');
  }
  const rawLevel = body?.level === undefined ? 'all' : body.level;
  if (typeof rawLevel !== 'string' || !ALLOWED_MOOVIEAPI_LOG_LEVELS.has(rawLevel.trim())) {
    throw createAdminValidationError('Поле level должно иметь значение all, error или warn');
  }
  return rawLevel.trim();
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
    unconfigured: 503,
    upstream_auth: 502,
    upstream_error: 502,
    upstream_timeout: 504,
  };
  return statuses[code] || 500;
}

export { createAdminRouter };
