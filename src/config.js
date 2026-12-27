// src/config.js — чтение bootstrap-окружения, слияние с таблицей settings в Supabase и валидация.
// Вход: process.env (bootstrap и legacy fallback) + таблица settings из БД.
// Выход: изменяемый в рантайме объект конфигурации (обновляется при правках в админке).

import 'dotenv/config';
import { createLogger } from './logger.js';
import {
  APP_SETTINGS_DEFINITIONS,
  LOG_LEVELS,
  toRuntimeConfigValue,
  validateSettingValue,
} from './settings-registry.js';

const log = createLogger('config');
// Порог ранга CyTube по умолчанию (1.5 — младший модератор в стандартной сетке рангов CyTube).
const DEFAULT_MIN_CREATE_RANK = 1.5;
// Минимальный ранг CyTube по умолчанию для кнопки «Админ» в раскрытом календаре (3 — Rank.Admin).
const DEFAULT_MIN_ADMIN_RANK = 3;
// По умолчанию бот пытается повторно войти в комнату CyTube без ограничения числа попыток.
const DEFAULT_CYTUBE_RECONNECT_ATTEMPTS = Infinity;

/**
 * Читает значение первой заданной переменной окружения (включая загруженные через dotenv/config).
 * @param {...string} names Имена переменной (синонимы в порядке предпочтения).
 * @returns {string} Первое найденное непустое значение либо пустая строка.
 */
function readEnvOrDotenv(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return '';
}

/**
 * Читает значение переменной окружения с источником ('env' | null).
 * Приоритет приложения: Supabase settings → переменные окружения.
 * @param {Array<string>} names Синонимы имени переменной.
 * @returns {{value: string, source: 'env'} | null} Найденное значение и его источник либо null.
 */
function readEnvOrDotenvWithSource(names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== '') {
      return { value: String(value).trim(), source: 'env' };
    }
  }
  return null;
}

/**
 * Читает начальную конфигурацию из окружения.
 * На этапе старта строго обязателен только DATABASE_URL, чтобы подключиться к Supabase
 * и дочитать остальные настройки из таблицы settings.
 * @returns {object} Начальная конфигурация приложения.
 */
function loadConfig() {
  const raw = readEnv();
  if (!raw.databaseUrl) {
    exitWithMissing(['DATABASE_URL']);
  }
  validateLoggingOptions(raw);
  attachBotResponseRegexes(raw);
  log.trace({
    port: raw.port,
    publicBaseUrl: raw.publicBaseUrl,
    nodeEnv: raw.nodeEnv,
    debugRegistry: raw.debugRegistry,
  }, 'Начальная конфигурация прочитана из окружения');

  return raw;
}

/**
 * Загружает настройки из таблицы settings в Supabase, мигрирует отсутствующие значения
 * из переменных окружения и применяет результат к объекту runtime config.
 * Приоритет: Supabase settings → переменные окружения → значение по умолчанию.
 * @param {object} config Рабочий объект конфигурации.
 * @param {{loadAllSettings: () => Promise<Map<string, *>>, saveSettingsBatch: (entries: Array<[string, *]>) => Promise<Map<string, *>>}} db Фасад БД.
 * @returns {Promise<{sources: Record<string, 'database'|'env'|'default'>, migratedKeys: Array<string>}>} Сводка источников настроек.
 */
async function hydrateConfigFromDatabase(config, db) {
  const dbRows = await db.loadAllSettings();
  const sources = {};
  const seedEntries = [];

  for (const definition of APP_SETTINGS_DEFINITIONS) {
    const hasDbValue = dbRows.has(definition.key);
    const fallback = readLegacyEnvValueWithSource(definition);

    if (hasDbValue) {
      applyRawDbValue(config, definition, dbRows.get(definition.key));
      sources[definition.key] = 'database';
      continue;
    }

    if (fallback !== null) {
      const validated = safeValidateForStartup(definition, fallback.value, config.nodeEnv);
      config[definition.configKey] = toRuntimeConfigValue(definition, validated);
      sources[definition.key] = fallback.source;
      seedEntries.push([definition.key, validated]);
      continue;
    }

    sources[definition.key] = 'default';
  }

  // Fallback для publicBaseUrl и cytubeOrigin после слияния с БД.
  if (!config.publicBaseUrl) {
    config.publicBaseUrl = readRenderExternalUrl();
  }
  if (!config.cytubeOrigin) {
    config.cytubeOrigin = config.cytubeHost || '';
  }

  const migratedKeys = await seedMissingSettings(db, seedEntries);
  config.settingSources = sources;

  validateLoggingOptions(config);
  validateAdminCredentials(config);
  attachBotResponseRegexes(config);

  const missing = findMissing(config);
  if (missing.length > 0) {
    exitWithMissing(missing);
  }

  log.info({
    dbKeysCount: dbRows.size,
    migratedCount: migratedKeys.length,
    migratedKeys,
  }, 'Настройки приложения синхронизированы с таблицей settings');

  return { sources, migratedKeys };
}

/**
 * Применяет одно сохранённое значение настройки к runtime config на лету.
 * @param {object} config Рабочий объект конфигурации.
 * @param {import('./settings-registry.js').SettingDefinition} definition Описание настройки.
 * @param {string|number|boolean} validatedValue Проверенное значение.
 * @returns {void} Обновляет поля config и производные значения (regex, origin, source).
 */
function applySingleSettingToConfig(config, definition, validatedValue) {
  config[definition.configKey] = toRuntimeConfigValue(definition, validatedValue);
  if (config.settingSources) {
    config.settingSources[definition.key] = 'database';
  }
  if (definition.key === 'cytube_host' && !config.cytubeOrigin) {
    config.cytubeOrigin = config.cytubeHost;
  }
  if (definition.key === 'bot_response_success_message' || definition.key === 'bot_response_error_message') {
    attachBotResponseRegexes(config);
  }
}

/**
 * Автоматически переносит отсутствующие в БД настройки из legacy env в таблицу settings.
 * @param {{saveSettingsBatch: (entries: Array<[string, *]>) => Promise<Map<string, *>>}} db Фасад БД.
 * @param {Array<[string, *]>} seedEntries Пары ключ-значение для начального заполнения.
 * @returns {Promise<Array<string>>} Список успешно перенесённых ключей.
 */
async function seedMissingSettings(db, seedEntries) {
  if (seedEntries.length === 0 || typeof db.saveSettingsBatch !== 'function') {
    return [];
  }
  try {
    await db.saveSettingsBatch(seedEntries);
    return seedEntries.map(([key]) => key);
  } catch (err) {
    log.warn({ err, keys: seedEntries.map(([key]) => key) }, 'Не удалось автоматически перенести настройки из env в settings');
    return [];
  }
}

/**
 * Применяет значение настройки из БД к config, игнорируя повреждённое значение с предупреждением.
 * @param {object} config Рабочий объект конфигурации.
 * @param {import('./settings-registry.js').SettingDefinition} definition Описание настройки.
 * @param {*} dbValue Сырое JSONB-значение из таблицы settings.
 * @returns {void} Обновляет свойство config при успешной проверке.
 */
function applyRawDbValue(config, definition, dbValue) {
  try {
    const validated = validateSettingValue(definition, dbValue, { nodeEnv: config.nodeEnv });
    config[definition.configKey] = toRuntimeConfigValue(definition, validated);
  } catch (err) {
    log.warn(
      { key: definition.key, err: err.message },
      'Некорректное значение настройки в таблице settings — использован fallback',
    );
  }
}

/**
 * Валидирует значение legacy env для миграции в таблицу settings.
 * @param {import('./settings-registry.js').SettingDefinition} definition Описание настройки.
 * @param {*} rawValue Значение из process.env.
 * @param {string} nodeEnv Режим процесса.
 * @returns {string|number|boolean} Нормализованное значение или defaultValue при ошибке.
 */
function safeValidateForStartup(definition, rawValue, nodeEnv) {
  try {
    return validateSettingValue(definition, rawValue, { nodeEnv });
  } catch (err) {
    log.error({ key: definition.key, err: err.message }, 'Некорректное значение в переменной окружения');
    process.exit(1);
  }
}

/**
 * Возвращает первое заданное значение настройки по приоритету: .env → переменные окружения.
 * @param {import('./settings-registry.js').SettingDefinition} definition Описание настройки.
 * @returns {{value: string, source: 'dotenv' | 'env'} | null} Значение и его источник или null.
 */
function readLegacyEnvValueWithSource(definition) {
  const fromNames = readEnvOrDotenvWithSource(definition.envNames || []);
  if (fromNames) return fromNames;
  if (definition.key === 'public_base_url') {
    const renderUrl = readRenderExternalUrl();
    if (renderUrl) return { value: renderUrl, source: 'env' };
  }
  return null;
}

/**
 * Считывает bootstrap-переменные по приоритету: .env → process.env.
 * @returns {object} Нормализованные значения конфигурации.
 */
function readEnv() {
  return {
    port:                  parseInt(readEnvOrDotenv('PORT'), 10) || 3000,
    publicBaseUrl:         readPublicBaseUrl(),
    databaseUrl:           readEnvOrDotenv('DATABASE_URL'),

    cytubeHost:            readEnvOrDotenv('CYTUBE_HOST'),
    cytubeChannel:         readEnvOrDotenv('CYTUBE_CHANNEL'),
    cytubeChannelPassword: readEnvOrDotenv('CYTUBE_CHANNEL_PASSWORD'),
    cytubeUser:            readEnvOrDotenv('CYTUBE_USER'),
    cytubePassword:        readEnvOrDotenv('CYTUBE_PASSWORD'),
    cytubeOrigin:          readEnvOrDotenv('CYTUBE_ORIGIN', 'CYTUBE_HOST'),
    cytubeSocketUrl:       readEnvOrDotenv('CYTUBE_SOCKET_URL'),
    cytubeReconnectAttempts: readCytubeReconnectAttempts(),

    adminUser:             readEnvOrDotenv('ADMIN_USER'),
    adminPassword:         readEnvOrDotenv('ADMIN_PASSWORD'),
    minAdminRank:          readMinAdminRank(),
    ...readWebhookAndMoovieApiOptions(),

    // Задержка безопасного повтора в мс; 2000 мс сохраняют прежний интервал между попытками.
    schedulerRetryDelayMs: parseInt(
      readEnvOrDotenv('SCHEDULER_RETRY_DELAY_MS', 'SCHEDULER_TICK_MS'),
      10,
    ) || 2000,
    misfireGraceSec:       parseInt(readEnvOrDotenv('MISFIRE_GRACE_SEC'), 10) || 300,
    maxUpcomingPerUser:    parseInt(readEnvOrDotenv('MAX_UPCOMING_PER_USER'), 10) || 10,
    maxFutureDays:         parseInt(readEnvOrDotenv('MAX_FUTURE_DAYS'), 10) || 90,
    minCreateRank:         readMinCreateRank(),
    mediabotName:          readEnvOrDotenv('MEDIABOT_NAME', 'mediabot_name'),
    // Время ожидания ответа целевого медиабота в секундах; по умолчанию 30 с.
    botResponseWaitTimeSec: parseInt(
      readEnvOrDotenv('BOT_RESPONSE_WAIT_TIME', 'bot_response_wait_time'),
      10,
    ) || 30,
    ...readBotResponsePatterns(),
    kinopoiskApiKey:       readEnvOrDotenv('KINOPOISK_API_KEY', 'kinopoisk_api_key'),
    moovieApiUrl:          '',
    debugRegistry:         readEnvOrDotenv('DEBUG_REGISTRY') === '1',
    traceRaw:              readEnvOrDotenv('TRACE_RAW') === '1',
    logLevel:              readEnvOrDotenv('LOG_LEVEL') || 'info',
    debug:                 readEnvOrDotenv('DEBUG'),
    trace:                 readEnvOrDotenv('TRACE'),
    nodeEnv:               readEnvOrDotenv('NODE_ENV') || 'development',
    settingSources:        {},
  };
}

/**
 * Читает необязательные настройки webhook и сервиса moovieapi.
 * @returns {{webhookSecret: string, moovieApiKey: string, moovieApiLogsToken: string, moovieApiTimeoutMs: number}} Параметры интеграции.
 */
function readWebhookAndMoovieApiOptions() {
  return {
    webhookSecret: readEnvOrDotenv('SCHEDULER_WEBHOOK_SECRET'),
    moovieApiKey: readEnvOrDotenv('MOOVIEAPI_API_KEY'),
    moovieApiLogsToken: readEnvOrDotenv('MOOVIEAPI_LOGS_TOKEN'),
    // Таймаут запроса resolve к moovieapi в мс; 30 с покрывает медленные ответы HDRezka/Filmix.
    moovieApiTimeoutMs: parseInt(readEnvOrDotenv('MOOVIEAPI_TIMEOUT_MS'), 10) || 30_000,
  };
}

/**
 * Читает лимит попыток повторного входа бота в комнату CyTube (пусто или -1 = бесконечно).
 * @returns {number} Неотрицательное число попыток или Infinity для постоянного переподключения.
 */
function readCytubeReconnectAttempts() {
  const rawValue = readEnvOrDotenv('CYTUBE_RECONNECT_ATTEMPTS', 'cytube_reconnect_attempts');
  if (rawValue === '' || rawValue === '-1') return DEFAULT_CYTUBE_RECONNECT_ATTEMPTS;
  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed < 0) {
    log.error(
      { variable: 'CYTUBE_RECONNECT_ATTEMPTS', value: rawValue },
      'Некорректное целое число в CYTUBE_RECONNECT_ATTEMPTS',
    );
    process.exit(1);
  }
  return parsed;
}

/**
 * Читает минимальный ранг CyTube для показа кнопки «Админ» в раскрытом календаре (по умолчанию 3).
 * @returns {number} Числовой порог ранга CyTube.
 */
function readMinAdminRank() {
  const rawValue = readEnvOrDotenv('MIN_ADMIN_RANK', 'min_admin_rank');
  if (rawValue === '') return DEFAULT_MIN_ADMIN_RANK;
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed)) {
    log.error({ variable: 'MIN_ADMIN_RANK', value: rawValue }, 'Некорректное число в MIN_ADMIN_RANK');
    process.exit(1);
  }
  return parsed;
}

/**
 * Читает минимальный ранг CyTube для создания событий и skip_current (по умолчанию 1.5).
 * @returns {number} Числовой порог ранга CyTube.
 */
function readMinCreateRank() {
  const rawValue = readEnvOrDotenv('MIN_CREATE_RANK', 'min_create_rank');
  if (rawValue === '') return DEFAULT_MIN_CREATE_RANK;
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed)) {
    log.error({ variable: 'MIN_CREATE_RANK', value: rawValue }, 'Некорректное число в MIN_CREATE_RANK');
    process.exit(1);
  }
  return parsed;
}

/**
 * Читает шаблоны регулярных выражений успешного и ошибочного ответа медиабота.
 * @returns {{botResponseSuccessPattern: string, botResponseErrorPattern: string}} Сырые строки шаблонов.
 */
function readBotResponsePatterns() {
  return {
    botResponseSuccessPattern: readEnvOrDotenv(
      'BOT_RESPONSE_SUCCSESS_MESSAGE',
      'bot_response_succsess_message',
      'BOT_RESPONSE_SUCCESS_MESSAGE',
      'bot_response_success_message',
    ),
    botResponseErrorPattern: readEnvOrDotenv(
      'BOT_RESPONSE_ERROR_MESSAGE',
      'bot_response_error_message',
    ),
  };
}

/**
 * Компилирует необязательные регулярные выражения ответов медиабота.
 * @param {object} raw Конфигурация.
 * @returns {void} Добавляет скомпилированные RegExp или null в объект конфигурации.
 */
function attachBotResponseRegexes(raw) {
  raw.botResponseSuccessRegex = compileOptionalRegex(
    raw.botResponseSuccessPattern,
    'BOT_RESPONSE_SUCCSESS_MESSAGE',
  );
  raw.botResponseErrorRegex = compileOptionalRegex(
    raw.botResponseErrorPattern,
    'BOT_RESPONSE_ERROR_MESSAGE',
  );
}

/**
 * Проверяет и компилирует регулярное выражение.
 * @param {string} pattern Текст регулярного выражения; пустая строка отключает проверку.
 * @param {string} variableName Имя переменной для понятного сообщения об ошибке.
 * @returns {RegExp | null} Скомпилированное регистронезависимое выражение или null.
 */
function compileOptionalRegex(pattern, variableName) {
  if (!pattern) return null;
  try {
    return new RegExp(pattern, 'i');
  } catch (err) {
    log.error({ variable: variableName, pattern, err }, 'Некорректное регулярное выражение в настройке');
    process.exit(1);
  }
}

/**
 * Определяет внешний адрес, выданный хостингом Render.
 * @returns {string} Публичный HTTPS-адрес Render или пустая строка.
 */
function readRenderExternalUrl() {
  if (process.env.RENDER_EXTERNAL_URL) return process.env.RENDER_EXTERNAL_URL;
  if (process.env.RENDER_EXTERNAL_HOSTNAME) return `https://${process.env.RENDER_EXTERNAL_HOSTNAME}`;
  return '';
}

/**
 * Определяет публичный адрес сервиса: явный PUBLIC_BASE_URL или адрес, выданный Render.
 * @returns {string} Публичный HTTPS-адрес сервиса или пустая строка, если адрес неизвестен.
 */
function readPublicBaseUrl() {
  const explicit = readEnvOrDotenv('PUBLIC_BASE_URL');
  if (explicit) return explicit;
  return readRenderExternalUrl();
}

/**
 * Проверяет парную конфигурацию HTTP Basic и исключает небезопасные значения.
 * @param {object} raw Нормализованные значения конфигурации.
 * @returns {void} Ничего не возвращает при отключённой или допустимой Basic auth.
 */
function validateAdminCredentials(raw) {
  const hasAdminUser = raw.adminUser.length > 0;
  const hasAdminPassword = raw.adminPassword.length > 0;
  if (!hasAdminUser && !hasAdminPassword) return;

  const hasInvalidUsername = !raw.adminUser.trim() || /[:\u0000-\u001f\u007f]/.test(raw.adminUser);
  const hasInvalidPassword = !raw.adminPassword.trim()
    || /[\u0000-\u001f\u007f]/.test(raw.adminPassword);
  if (!hasAdminUser || !hasAdminPassword || hasInvalidUsername || hasInvalidPassword) {
    log.error({ variables: ['ADMIN_USER', 'ADMIN_PASSWORD'] }, 'Для Basic auth нужны непустые допустимые ADMIN_USER и ADMIN_PASSWORD');
    process.exit(1);
  }

  if (raw.nodeEnv === 'production' && !/^https:\/\//i.test(raw.publicBaseUrl)) {
    log.error({ variable: 'PUBLIC_BASE_URL' }, 'HTTP Basic в production требует HTTPS в PUBLIC_BASE_URL');
    process.exit(1);
  }
}

/**
 * Останавливает запуск при недопустимом уровне или DEBUG=1/TRACE=1 в production.
 * @param {object} raw Сырые настройки окружения.
 * @returns {void} Ничего не возвращает.
 */
function validateLoggingOptions(raw) {
  if (!LOG_LEVELS.includes(raw.logLevel.toLowerCase())) {
    log.error({ logLevel: raw.logLevel, allowedLevels: LOG_LEVELS }, 'Некорректный LOG_LEVEL');
    process.exit(1);
  }

  if (raw.nodeEnv === 'production' && (raw.debug === '1' || raw.trace === '1')) {
    log.error({ nodeEnv: raw.nodeEnv, debug: raw.debug, trace: raw.trace }, 'DEBUG=1 и TRACE=1 запрещены в production');
    process.exit(1);
  }
}

/**
 * Находит обязательные параметры, которые не заданы ни в таблице settings, ни в env.
 * @param {object} raw Нормализованные значения конфигурации.
 * @returns {Array<string>} Имена отсутствующих параметров.
 */
function findMissing(raw) {
  const required = [
    ['PUBLIC_BASE_URL', raw.publicBaseUrl],
    ['DATABASE_URL', raw.databaseUrl],
    ['CYTUBE_HOST', raw.cytubeHost],
    ['CYTUBE_CHANNEL', raw.cytubeChannel],
    ['CYTUBE_USER', raw.cytubeUser],
    ['CYTUBE_PASSWORD', raw.cytubePassword],
  ];
  return required
    .filter(([_name, value]) => !value)
    .map(([name]) => name);
}

/**
 * Завершает запуск с сообщением о недостающих обязательных настройках.
 * @param {Array<string>} missing Список имён отсутствующих параметров.
 * @returns {never} Не возвращает управление вызывающему коду.
 */
function exitWithMissing(missing) {
  log.error({ missing }, 'Не заданы обязательные настройки');
  log.error({}, 'Заполните DATABASE_URL в .env (остальные настройки хранятся в таблице settings в Supabase и редактируются в админке)');
  process.exit(1);
}

export { applySingleSettingToConfig, hydrateConfigFromDatabase, loadConfig };
