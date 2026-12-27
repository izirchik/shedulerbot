// src/config.js — чтение env, проверка обязательных переменных и режима логирования.
// Вход: process.env (через dotenv). Выход: замороженный объект конфига.
// Не запускает приложение и не открывает соединения с БД или внешними сервисами.

import 'dotenv/config';
import { createLogger } from './logger.js';

const log = createLogger('config');
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'];
// Порог ранга CyTube по умолчанию (1.5 — младший модератор в стандартной сетке рангов CyTube).
const DEFAULT_MIN_CREATE_RANK = 1.5;
// Минимальный ранг CyTube по умолчанию для кнопки «Админ» в раскрытом календаре (3 — Rank.Admin).
const DEFAULT_MIN_ADMIN_RANK = 3;
// По умолчанию бот пытается повторно войти в комнату CyTube без ограничения числа попыток.
const DEFAULT_CYTUBE_RECONNECT_ATTEMPTS = Infinity;

/**
 * Читает, проверяет и замораживает конфигурацию приложения.
 * @returns {object} Проверенная конфигурация приложения.
 */
function loadConfig() {
  const raw = readEnv();
  validateLoggingOptions(raw);
  validateAdminCredentials(raw);
  attachBotResponseRegexes(raw);
  log.trace({
    port: raw.port,
    publicBaseUrl: raw.publicBaseUrl,
    nodeEnv: raw.nodeEnv,
    debugRegistry: raw.debugRegistry,
  }, 'Конфигурация прочитана из окружения');

  const missing = findMissing(raw);
  if (missing.length > 0) {
    exitWithMissing(missing);
  }

  return freezeConfig(raw);
}

/**
 * Считывает переменные окружения и применяет значения по умолчанию.
 * @returns {object} Нормализованные значения конфигурации.
 */
function readEnv() {
  return {
    port:                  parseInt(process.env.PORT, 10) || 3000,
    publicBaseUrl:         readPublicBaseUrl(),
    databaseUrl:           process.env.DATABASE_URL || '',

    cytubeHost:            process.env.CYTUBE_HOST || '',
    cytubeChannel:         process.env.CYTUBE_CHANNEL || '',
    cytubeChannelPassword: process.env.CYTUBE_CHANNEL_PASSWORD || '',
    cytubeUser:            process.env.CYTUBE_USER || '',
    cytubePassword:        process.env.CYTUBE_PASSWORD || '',
    cytubeOrigin:          process.env.CYTUBE_ORIGIN || process.env.CYTUBE_HOST || '',
    cytubeSocketUrl:       process.env.CYTUBE_SOCKET_URL || '',
    cytubeReconnectAttempts: readCytubeReconnectAttempts(),

    adminUser:             process.env.ADMIN_USER || '',
    adminPassword:         process.env.ADMIN_PASSWORD || '',
    minAdminRank:          readMinAdminRank(),
    ...readWebhookAndMoovieApiOptions(),

    // Задержка безопасного повтора в мс; 2000 мс сохраняют прежний интервал между попытками.
    schedulerRetryDelayMs: parseInt(
      process.env.SCHEDULER_RETRY_DELAY_MS || process.env.SCHEDULER_TICK_MS,
      10,
    ) || 2000,
    misfireGraceSec:       parseInt(process.env.MISFIRE_GRACE_SEC, 10) || 300,
    maxUpcomingPerUser:    parseInt(process.env.MAX_UPCOMING_PER_USER, 10) || 10,
    maxFutureDays:         parseInt(process.env.MAX_FUTURE_DAYS, 10) || 90,
    minCreateRank:         readMinCreateRank(),
    mediabotName:          (process.env.MEDIABOT_NAME ?? process.env.mediabot_name ?? '').trim(),
    // Время ожидания ответа целевого медиабота в секундах; по умолчанию 30 с.
    botResponseWaitTimeSec: parseInt(
      process.env.BOT_RESPONSE_WAIT_TIME ?? process.env.bot_response_wait_time,
      10,
    ) || 30,
    ...readBotResponsePatterns(),
    kinopoiskApiKey:       (process.env.KINOPOISK_API_KEY ?? process.env.kinopoisk_api_key ?? '').trim(),
    debugRegistry:         process.env.DEBUG_REGISTRY === '1',
    logLevel:              (process.env.LOG_LEVEL || 'info').trim(),
    debug:                 (process.env.DEBUG || '').trim(),
    trace:                 (process.env.TRACE || '').trim(),
    nodeEnv:               process.env.NODE_ENV || 'development',
  };
}

/**
 * Читает необязательные настройки webhook и сервиса moovieapi.
 * Базовый URL MoovieAPI больше не задаётся через env — он читается динамически из settings.moovieapi_url.
 * @returns {{webhookSecret: string, moovieApiKey: string, moovieApiLogsToken: string, moovieApiTimeoutMs: number}} Параметры интеграции.
 */
function readWebhookAndMoovieApiOptions() {
  return {
    webhookSecret: (process.env.SCHEDULER_WEBHOOK_SECRET || '').trim(),
    moovieApiKey: (process.env.MOOVIEAPI_API_KEY || '').trim(),
    moovieApiLogsToken: (process.env.MOOVIEAPI_LOGS_TOKEN || '').trim(),
    // Таймаут запроса resolve к moovieapi в мс; 30 с покрывает медленные ответы HDRezka/Filmix.
    moovieApiTimeoutMs: parseInt(process.env.MOOVIEAPI_TIMEOUT_MS, 10) || 30_000,
  };
}

/**
 * Читает лимит попыток повторного входа бота в комнату CyTube (пусто или -1 = бесконечно).
 * Значение 0 отключает повторы, положительное целое ограничивает число попыток.
 * @returns {number} Неотрицательное число попыток или Infinity для постоянного переподключения.
 */
function readCytubeReconnectAttempts() {
  const rawValue = (
    process.env.CYTUBE_RECONNECT_ATTEMPTS
    ?? process.env.cytube_reconnect_attempts
    ?? ''
  ).trim();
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
 * Значение из таблицы settings (ключ min_admin_rank) в Supabase имеет приоритет над переменной окружения.
 * @returns {number} Числовой порог ранга CyTube.
 */
function readMinAdminRank() {
  const rawValue = (process.env.MIN_ADMIN_RANK ?? process.env.min_admin_rank ?? '').trim();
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
 * Разбирает число явно через Number(), чтобы значения 0 и -1 не заменялись дефолтом.
 * @returns {number} Числовой порог ранга CyTube.
 */
function readMinCreateRank() {
  const rawValue = (process.env.MIN_CREATE_RANK ?? process.env.min_create_rank ?? '').trim();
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
 * Поддерживает как написание bot_response_succsess_message, так и bot_response_success_message.
 * @returns {{botResponseSuccessPattern: string, botResponseErrorPattern: string}} Сырые строки шаблонов.
 */
function readBotResponsePatterns() {
  const successPattern = process.env.BOT_RESPONSE_SUCCSESS_MESSAGE
    ?? process.env.bot_response_succsess_message
    ?? process.env.BOT_RESPONSE_SUCCESS_MESSAGE
    ?? process.env.bot_response_success_message
    ?? '';
  const errorPattern = process.env.BOT_RESPONSE_ERROR_MESSAGE
    ?? process.env.bot_response_error_message
    ?? '';
  return {
    botResponseSuccessPattern: successPattern.trim(),
    botResponseErrorPattern: errorPattern.trim(),
  };
}

/**
 * Компилирует необязательные регулярные выражения ответов медиабота при старте процесса.
 * @param {object} raw Конфигурация до заморозки.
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
 * Проверяет и компилирует регулярное выражение из env-переменной.
 * @param {string} pattern Текст регулярного выражения; пустая строка отключает проверку.
 * @param {string} variableName Имя переменной для понятного сообщения об ошибке.
 * @returns {RegExp | null} Скомпилированное регистронезависимое выражение или null.
 */
function compileOptionalRegex(pattern, variableName) {
  if (!pattern) return null;
  try {
    return new RegExp(pattern, 'i');
  } catch (err) {
    log.error({ variable: variableName, pattern, err }, 'Некорректное регулярное выражение в переменной окружения');
    process.exit(1);
  }
}

/**
 * Определяет публичный адрес сервиса: явный PUBLIC_BASE_URL или адрес, выданный Render.
 * Render выставляет RENDER_EXTERNAL_URL (и RENDER_EXTERNAL_HOSTNAME) для Web Service,
 * поэтому на onrender.com адрес не нужно вводить вручную. Явное значение остаётся главным:
 * при своём домене Render продолжает отдавать onrender.com, а нам нужен кастомный origin.
 * @returns {string} Публичный HTTPS-адрес сервиса или пустая строка, если адрес неизвестен.
 */
function readPublicBaseUrl() {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL;
  if (process.env.RENDER_EXTERNAL_URL) return process.env.RENDER_EXTERNAL_URL;
  if (process.env.RENDER_EXTERNAL_HOSTNAME) return `https://${process.env.RENDER_EXTERNAL_HOSTNAME}`;
  return '';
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
 * Находит обязательные параметры, которые не заданы.
 * @param {object} raw Нормализованные значения конфигурации.
 * @returns {Array<string>} Имена отсутствующих переменных окружения.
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
    .filter(isMissingVariable)
    .map(getMissingVariableName);
}

/**
 * Проверяет, задано ли значение конфигурационной переменной.
 * @param {[string, string]} requiredVariable Пара имени переменной и её значения.
 * @returns {boolean} Признак отсутствующего значения.
 */
function isMissingVariable([_name, value]) {
  return !value;
}

/**
 * Возвращает имя отсутствующей переменной из её пары.
 * @param {[string, string]} requiredVariable Пара имени переменной и её значения.
 * @returns {string} Имя переменной окружения.
 */
function getMissingVariableName([name]) {
  return name;
}

/**
 * Завершает запуск с сообщением о недостающих обязательных настройках.
 * @param {Array<string>} missing Список имён отсутствующих переменных.
 * @returns {never} Не возвращает управление вызывающему коду.
 */
function exitWithMissing(missing) {
  log.error({ missing }, 'Не заданы обязательные переменные');
  log.error({}, 'Заполните переменные локально в .env или на хостинге в Environment (шаблон — .env.example)');
  process.exit(1);
}

/**
 * Запрещает изменение конфигурации после её проверки.
 * @param {object} raw Проверенные значения конфигурации.
 * @returns {Readonly<object>} Замороженная конфигурация.
 */
function freezeConfig(raw) {
  return Object.freeze(raw);
}

export { loadConfig };
