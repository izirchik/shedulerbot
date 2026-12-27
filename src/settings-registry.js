// src/settings-registry.js — единый реестр всех перенесённых в Supabase настроек приложения.
// Описывает ключи таблицы settings, типы полей, дефолты, legacy-переменные .env и правила валидации.
// Не обращается к БД и не запускает побочные эффекты; используется в config.js, db.js и admin API.

const LOG_LEVELS = Object.freeze(['fatal', 'error', 'warn', 'info', 'debug', 'trace']);

// Максимум длины одной обычной строковой настройки или секрета (символы).
const MAX_SETTING_STRING_LENGTH = 4000;
// Допустимые границы числовых параметров для защиты от опечаток в админке.
const MIN_RANK_VALUE = 0;
const MAX_RANK_VALUE = 255;
const MIN_POSITIVE_MS = 100;
const MAX_TIMEOUT_MS = 600_000;
const MIN_GRACE_SEC = 1;
const MAX_GRACE_SEC = 86_400;
const MIN_WAIT_TIME_SEC = 1;
const MAX_WAIT_TIME_SEC = 600;
const MIN_LIMIT_COUNT = 1;
const MAX_LIMIT_COUNT = 1000;
const MIN_FUTURE_DAYS = 1;
const MAX_FUTURE_DAYS_LIMIT = 3650;

/**
 * Описание одной настройки, хранящейся в таблице settings (Supabase).
 * @typedef {Object} SettingDefinition
 * @property {string} key Ключ в таблице settings.
 * @property {string} configKey Имя свойства в объекте runtime config.
 * @property {string} groupId Идентификатор визуальной группы в админке.
 * @property {string} label Короткая подпись поля в админке.
 * @property {string} description Пояснение смысла и формата значения.
 * @property {'string'|'url'|'secret'|'number'|'boolean'|'select'|'regex'} type Тип редактора и валидации.
 * @property {string|number|boolean} defaultValue Значение по умолчанию, если ключа нет ни в БД, ни в env.
 * @property {string} applyMode Режим применения: 'live' | 'reconnect' | 'restart'.
 * @property {Array<string>} envNames Соответствующие legacy-имена переменных окружения.
 * @property {Array<string>} [options] Допустимые значения для type='select'.
 * @property {number} [min] Минимальное значение для type='number'.
 * @property {number} [max] Максимальное значение для type='number'.
 * @property {number} [step] Шаг для type='number'.
 * @property {boolean} [allowNegativeOne] Разрешить -1 как «без ограничений».
 * @property {string} [placeholder] Подсказка внутри поля ввода.
 * @property {boolean} [required] Обязательно ли для запуска приложения.
 * @property {boolean} [integer] Требовать ли целое число.
 */

/** @type {ReadonlyArray<{id: string, title: string, description: string}>} */
const SETTINGS_GROUPS = Object.freeze([
  {
    id: 'http_admin',
    title: 'HTTP и доступ к админке',
    description: 'Публичный адрес сервиса и учётные данные HTTP Basic для /admin.',
  },
  {
    id: 'cytube',
    title: 'CyTube-бот',
    description: 'Подключение бота к комнате CyTube. После смены адреса, канала или логина нажмите «Переподключить бота».',
  },
  {
    id: 'scheduler',
    title: 'Планировщик и права',
    description: 'Лимиты расписания, окно опозданий и порог ранга для создания событий.',
  },
  {
    id: 'mediabot',
    title: 'Медиабот (команды в PM)',
    description: 'Имя целевого медиабота, таймаут ожидания и шаблоны ответов.',
  },
  {
    id: 'integrations',
    title: 'Интеграции и API',
    description: 'Ключи и адреса MoovieAPI, Webhook и Кинопоиска.',
  },
  {
    id: 'logging',
    title: 'Логирование и отладка',
    description: 'Уровни Pino, селекторы DEBUG/TRACE и отладочные флаги. Изменения применяются сразу.',
  },
]);

/** @type {ReadonlyArray<SettingDefinition>} */
const APP_SETTINGS_DEFINITIONS = Object.freeze([
  // HTTP и доступ к админке
  {
    key: 'public_base_url',
    configKey: 'publicBaseUrl',
    groupId: 'http_admin',
    label: 'PUBLIC_BASE_URL',
    description: 'Публичный HTTPS-адрес сервиса (origin для CORS, CSRF и /loader.js). На Render при пустом значении берётся RENDER_EXTERNAL_URL.',
    type: 'url',
    defaultValue: '',
    applyMode: 'restart',
    envNames: ['PUBLIC_BASE_URL'],
    placeholder: 'https://your-service.onrender.com',
    required: true,
  },
  {
    key: 'admin_user',
    configKey: 'adminUser',
    groupId: 'http_admin',
    label: 'ADMIN_USER',
    description: 'Логин HTTP Basic для входа в /admin и /admin/api.',
    type: 'string',
    defaultValue: '',
    applyMode: 'live',
    envNames: ['ADMIN_USER'],
    placeholder: 'admin',
  },
  {
    key: 'admin_password',
    configKey: 'adminPassword',
    groupId: 'http_admin',
    label: 'ADMIN_PASSWORD',
    description: 'Пароль HTTP Basic для входа в /admin и /admin/api.',
    type: 'secret',
    defaultValue: '',
    applyMode: 'live',
    envNames: ['ADMIN_PASSWORD'],
    placeholder: '••••••••',
  },
  {
    key: 'min_admin_rank',
    configKey: 'minAdminRank',
    groupId: 'http_admin',
    label: 'MIN_ADMIN_RANK',
    description: 'Минимальный ранг CyTube для показа кнопки «Админ» в раскрытом календаре.',
    type: 'number',
    defaultValue: 3,
    min: MIN_RANK_VALUE,
    max: MAX_RANK_VALUE,
    step: 0.5,
    applyMode: 'live',
    envNames: ['MIN_ADMIN_RANK', 'min_admin_rank'],
    placeholder: '3',
  },

  // CyTube-бот
  {
    key: 'cytube_host',
    configKey: 'cytubeHost',
    groupId: 'cytube',
    label: 'CYTUBE_HOST',
    description: 'Базовый адрес сервера CyTube.',
    type: 'url',
    defaultValue: '',
    applyMode: 'reconnect',
    envNames: ['CYTUBE_HOST'],
    placeholder: 'https://cytu.be',
    required: true,
  },
  {
    key: 'cytube_channel',
    configKey: 'cytubeChannel',
    groupId: 'cytube',
    label: 'CYTUBE_CHANNEL',
    description: 'Имя комнаты CyTube, к которой подключается бот.',
    type: 'string',
    defaultValue: '',
    applyMode: 'reconnect',
    envNames: ['CYTUBE_CHANNEL'],
    placeholder: 'your_channel',
    required: true,
  },
  {
    key: 'cytube_channel_password',
    configKey: 'cytubeChannelPassword',
    groupId: 'cytube',
    label: 'CYTUBE_CHANNEL_PASSWORD',
    description: 'Пароль комнаты CyTube (оставьте пустым, если комната открытая).',
    type: 'secret',
    defaultValue: '',
    applyMode: 'reconnect',
    envNames: ['CYTUBE_CHANNEL_PASSWORD'],
    placeholder: 'Необязательно',
  },
  {
    key: 'cytube_user',
    configKey: 'cytubeUser',
    groupId: 'cytube',
    label: 'CYTUBE_USER',
    description: 'Имя аккаунта бота в CyTube.',
    type: 'string',
    defaultValue: '',
    applyMode: 'reconnect',
    envNames: ['CYTUBE_USER'],
    placeholder: 'bot_username',
    required: true,
  },
  {
    key: 'cytube_password',
    configKey: 'cytubePassword',
    groupId: 'cytube',
    label: 'CYTUBE_PASSWORD',
    description: 'Пароль аккаунта бота в CyTube.',
    type: 'secret',
    defaultValue: '',
    applyMode: 'reconnect',
    envNames: ['CYTUBE_PASSWORD'],
    placeholder: '••••••••',
    required: true,
  },
  {
    key: 'cytube_origin',
    configKey: 'cytubeOrigin',
    groupId: 'cytube',
    label: 'CYTUBE_ORIGIN',
    description: 'Origin CyTube для CSP frame-ancestors и postMessage. Если пусто — берётся CYTUBE_HOST.',
    type: 'url',
    defaultValue: '',
    applyMode: 'restart',
    envNames: ['CYTUBE_ORIGIN'],
    placeholder: 'https://cytu.be',
  },
  {
    key: 'cytube_socket_url',
    configKey: 'cytubeSocketUrl',
    groupId: 'cytube',
    label: 'CYTUBE_SOCKET_URL',
    description: 'Запасной URL Socket.IO сервера CyTube (используется только если socketconfig не ответил).',
    type: 'url',
    defaultValue: '',
    applyMode: 'reconnect',
    envNames: ['CYTUBE_SOCKET_URL'],
    placeholder: 'https://...',
  },
  {
    key: 'cytube_reconnect_attempts',
    configKey: 'cytubeReconnectAttempts',
    groupId: 'cytube',
    label: 'CYTUBE_RECONNECT_ATTEMPTS',
    description: 'Лимит попыток повторного входа в комнату (-1 = бесконечно, 0 = отключить).',
    type: 'number',
    defaultValue: -1,
    min: -1,
    max: 10_000,
    step: 1,
    integer: true,
    allowNegativeOne: true,
    applyMode: 'live',
    envNames: ['CYTUBE_RECONNECT_ATTEMPTS', 'cytube_reconnect_attempts'],
    placeholder: '-1',
  },

  // Планировщик и права
  {
    key: 'scheduler_retry_delay_ms',
    configKey: 'schedulerRetryDelayMs',
    groupId: 'scheduler',
    label: 'SCHEDULER_RETRY_DELAY_MS',
    description: 'Задержка безопасного повтора задачи планировщика (мс).',
    type: 'number',
    defaultValue: 2000,
    min: MIN_POSITIVE_MS,
    max: MAX_TIMEOUT_MS,
    step: 100,
    integer: true,
    applyMode: 'live',
    envNames: ['SCHEDULER_RETRY_DELAY_MS', 'SCHEDULER_TICK_MS'],
    placeholder: '2000',
  },
  {
    key: 'misfire_grace_sec',
    configKey: 'misfireGraceSec',
    groupId: 'scheduler',
    label: 'MISFIRE_GRACE_SEC',
    description: 'Окно допустимого опоздания события до пометки missed (сек).',
    type: 'number',
    defaultValue: 300,
    min: MIN_GRACE_SEC,
    max: MAX_GRACE_SEC,
    step: 1,
    integer: true,
    applyMode: 'live',
    envNames: ['MISFIRE_GRACE_SEC'],
    placeholder: '300',
  },
  {
    key: 'max_upcoming_per_user',
    configKey: 'maxUpcomingPerUser',
    groupId: 'scheduler',
    label: 'MAX_UPCOMING_PER_USER',
    description: 'Максимум будущих событий на одного пользователя.',
    type: 'number',
    defaultValue: 10,
    min: MIN_LIMIT_COUNT,
    max: MAX_LIMIT_COUNT,
    step: 1,
    integer: true,
    applyMode: 'live',
    envNames: ['MAX_UPCOMING_PER_USER'],
    placeholder: '10',
  },
  {
    key: 'max_future_days',
    configKey: 'maxFutureDays',
    groupId: 'scheduler',
    label: 'MAX_FUTURE_DAYS',
    description: 'Горизонт планирования событий в будущее (дней).',
    type: 'number',
    defaultValue: 90,
    min: MIN_FUTURE_DAYS,
    max: MAX_FUTURE_DAYS_LIMIT,
    step: 1,
    integer: true,
    applyMode: 'live',
    envNames: ['MAX_FUTURE_DAYS'],
    placeholder: '90',
  },
  {
    key: 'min_create_rank',
    configKey: 'minCreateRank',
    groupId: 'scheduler',
    label: 'MIN_CREATE_RANK',
    description: 'Минимальный ранг CyTube для создания своих событий и skip_current.',
    type: 'number',
    defaultValue: 1.5,
    min: MIN_RANK_VALUE,
    max: MAX_RANK_VALUE,
    step: 0.5,
    applyMode: 'live',
    envNames: ['MIN_CREATE_RANK', 'min_create_rank'],
    placeholder: '1.5',
  },

  // Медиабот (команды в PM)
  {
    key: 'mediabot_name',
    configKey: 'mediabotName',
    groupId: 'mediabot',
    label: 'MEDIABOT_NAME',
    description: 'Ник целевого медиабота для событий-команд в личных сообщениях.',
    type: 'string',
    defaultValue: '',
    applyMode: 'live',
    envNames: ['MEDIABOT_NAME', 'mediabot_name'],
    placeholder: 'mediabot',
  },
  {
    key: 'bot_response_wait_time',
    configKey: 'botResponseWaitTimeSec',
    groupId: 'mediabot',
    label: 'BOT_RESPONSE_WAIT_TIME',
    description: 'Время ожидания ответа медиабота (сек).',
    type: 'number',
    defaultValue: 30,
    min: MIN_WAIT_TIME_SEC,
    max: MAX_WAIT_TIME_SEC,
    step: 1,
    integer: true,
    applyMode: 'live',
    envNames: ['BOT_RESPONSE_WAIT_TIME', 'bot_response_wait_time'],
    placeholder: '30',
  },
  {
    key: 'bot_response_success_message',
    configKey: 'botResponseSuccessPattern',
    groupId: 'mediabot',
    label: 'BOT_RESPONSE_SUCCESS_MESSAGE',
    description: 'Регулярное выражение успешного ответа медиабота (пусто = не проверять).',
    type: 'regex',
    defaultValue: '',
    applyMode: 'live',
    envNames: [
      'BOT_RESPONSE_SUCCSESS_MESSAGE',
      'bot_response_succsess_message',
      'BOT_RESPONSE_SUCCESS_MESSAGE',
      'bot_response_success_message',
    ],
    placeholder: 'добавлено|queued',
  },
  {
    key: 'bot_response_error_message',
    configKey: 'botResponseErrorPattern',
    groupId: 'mediabot',
    label: 'BOT_RESPONSE_ERROR_MESSAGE',
    description: 'Регулярное выражение ошибочного ответа медиабота (пусто = не проверять).',
    type: 'regex',
    defaultValue: '',
    applyMode: 'live',
    envNames: ['BOT_RESPONSE_ERROR_MESSAGE', 'bot_response_error_message'],
    placeholder: 'ошибка|error',
  },

  // Интеграции и API
  {
    key: 'moovieapi_url',
    configKey: 'moovieApiUrl',
    groupId: 'integrations',
    label: 'MOOVIEAPI_URL',
    description: 'Базовый URL сервиса MoovieAPI (без завершающего слеша).',
    type: 'url',
    defaultValue: '',
    applyMode: 'live',
    envNames: [],
    placeholder: 'https://moovieapi.example.com',
  },
  {
    key: 'moovieapi_api_key',
    configKey: 'moovieApiKey',
    groupId: 'integrations',
    label: 'MOOVIEAPI_API_KEY',
    description: 'Ключ X-API-Key для запросов /api/media/resolve в MoovieAPI.',
    type: 'secret',
    defaultValue: '',
    applyMode: 'live',
    envNames: ['MOOVIEAPI_API_KEY'],
    placeholder: '••••••••',
  },
  {
    key: 'moovieapi_logs_token',
    configKey: 'moovieApiLogsToken',
    groupId: 'integrations',
    label: 'MOOVIEAPI_LOGS_TOKEN',
    description: 'Токен X-Logs-Token для чтения и очистки журнала ошибок MoovieAPI.',
    type: 'secret',
    defaultValue: '',
    applyMode: 'live',
    envNames: ['MOOVIEAPI_LOGS_TOKEN'],
    placeholder: '••••••••',
  },
  {
    key: 'moovieapi_timeout_ms',
    configKey: 'moovieApiTimeoutMs',
    groupId: 'integrations',
    label: 'MOOVIEAPI_TIMEOUT_MS',
    description: 'Таймаут запроса resolve к MoovieAPI (мс).',
    type: 'number',
    defaultValue: 30_000,
    min: MIN_POSITIVE_MS,
    max: MAX_TIMEOUT_MS,
    step: 500,
    integer: true,
    applyMode: 'live',
    envNames: ['MOOVIEAPI_TIMEOUT_MS'],
    placeholder: '30000',
  },
  {
    key: 'scheduler_webhook_secret',
    configKey: 'webhookSecret',
    groupId: 'integrations',
    label: 'SCHEDULER_WEBHOOK_SECRET',
    description: 'Секрет заголовка X-Webhook-Secret для POST /api/webhook/events (пусто = webhook отключён).',
    type: 'secret',
    defaultValue: '',
    applyMode: 'live',
    envNames: ['SCHEDULER_WEBHOOK_SECRET'],
    placeholder: '••••••••',
  },
  {
    key: 'kinopoisk_api_key',
    configKey: 'kinopoiskApiKey',
    groupId: 'integrations',
    label: 'KINOPOISK_API_KEY',
    description: 'X-API-KEY для https://kinopoiskapiunofficial.tech/ (пусто = не запрашивать метаданные).',
    type: 'secret',
    defaultValue: '',
    applyMode: 'live',
    envNames: ['KINOPOISK_API_KEY', 'kinopoisk_api_key'],
    placeholder: '••••••••',
  },

  // Логирование и отладка
  {
    key: 'log_level',
    configKey: 'logLevel',
    groupId: 'logging',
    label: 'LOG_LEVEL',
    description: 'Базовый уровень логирования для модулей вне DEBUG и TRACE.',
    type: 'select',
    options: [...LOG_LEVELS],
    defaultValue: 'info',
    applyMode: 'live',
    envNames: ['LOG_LEVEL'],
  },
  {
    key: 'debug',
    configKey: 'debug',
    groupId: 'logging',
    label: 'DEBUG',
    description: 'Селекторы уровня debug: 1 или *, либо список через запятую (bot,db,-db).',
    type: 'string',
    defaultValue: '',
    applyMode: 'live',
    envNames: ['DEBUG'],
    placeholder: 'bot,db',
  },
  {
    key: 'trace',
    configKey: 'trace',
    groupId: 'logging',
    label: 'TRACE',
    description: 'Селекторы уровня trace (перекрывает DEBUG; осторожно: может содержать секреты).',
    type: 'string',
    defaultValue: '',
    applyMode: 'live',
    envNames: ['TRACE'],
    placeholder: 'bot,connector',
  },
  {
    key: 'trace_raw',
    configKey: 'traceRaw',
    groupId: 'logging',
    label: 'TRACE_RAW',
    description: 'Показывать поле raw в консольном выводе start:trace.',
    type: 'boolean',
    defaultValue: false,
    applyMode: 'live',
    envNames: ['TRACE_RAW'],
  },
  {
    key: 'debug_registry',
    configKey: 'debugRegistry',
    groupId: 'logging',
    label: 'DEBUG_REGISTRY',
    description: 'Добавлять снимок реестра комнаты в ответ GET /state.',
    type: 'boolean',
    defaultValue: false,
    applyMode: 'live',
    envNames: ['DEBUG_REGISTRY'],
  },
]);

const DEFINITIONS_BY_KEY = new Map(APP_SETTINGS_DEFINITIONS.map((def) => [def.key, def]));

/**
 * Проверяет и нормализует одно значение настройки согласно её описанию в реестре.
 * @param {SettingDefinition} definition Описание настройки.
 * @param {*} rawValue Входное значение из БД, env или HTTP-запроса.
 * @param {{nodeEnv?: string}} [options={}] Контекст проверки (например, nodeEnv).
 * @returns {string|number|boolean} Проверенное значение.
 * @throws {Error} Бросает ошибку с code='invalid' при неверном типе или формате.
 */
function validateSettingValue(definition, rawValue, options = {}) {
  if (definition.type === 'boolean') return validateBooleanSetting(definition, rawValue);
  if (definition.type === 'number') return validateNumberSetting(definition, rawValue);
  if (definition.type === 'select') return validateSelectSetting(definition, rawValue);
  if (definition.type === 'url') return validateUrlSetting(definition, rawValue);
  if (definition.type === 'regex') return validateRegexSetting(definition, rawValue);
  return validateStringSetting(definition, rawValue, options);
}

/**
 * Приводит и проверяет булево значение флага.
 * @param {SettingDefinition} definition Описание флага.
 * @param {*} rawValue Входное значение.
 * @returns {boolean} Нормализованный флаг.
 */
function validateBooleanSetting(definition, rawValue) {
  if (typeof rawValue === 'boolean') return rawValue;
  if (typeof rawValue === 'number' && (rawValue === 0 || rawValue === 1)) return rawValue === 1;
  if (typeof rawValue === 'string') {
    const normalized = rawValue.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'off', ''].includes(normalized)) return false;
  }
  throw createValidationError(`Параметр ${definition.key} должен быть булевым значением`);
}

/**
 * Приводит и проверяет числовое значение с учётом границ и allowNegativeOne.
 * @param {SettingDefinition} definition Описание числового параметра.
 * @param {*} rawValue Входное значение.
 * @returns {number} Проверенное конечное число.
 */
function validateNumberSetting(definition, rawValue) {
  if (rawValue === '' || rawValue === null || rawValue === undefined) {
    return Number(definition.defaultValue);
  }
  const parsed = typeof rawValue === 'number' ? rawValue : Number(String(rawValue).trim());
  if (!Number.isFinite(parsed)) {
    throw createValidationError(`Параметр ${definition.key} должен быть числом`);
  }
  if (definition.integer && !Number.isInteger(parsed)) {
    throw createValidationError(`Параметр ${definition.key} должен быть целым числом`);
  }
  if (definition.allowNegativeOne && parsed === -1) return -1;
  if (typeof definition.min === 'number' && parsed < definition.min) {
    throw createValidationError(`Параметр ${definition.key} должен быть не меньше ${definition.min}`);
  }
  if (typeof definition.max === 'number' && parsed > definition.max) {
    throw createValidationError(`Параметр ${definition.key} должен быть не больше ${definition.max}`);
  }
  return parsed;
}

/**
 * Проверяет значение из фиксированного списка вариантов.
 * @param {SettingDefinition} definition Описание select-настройки.
 * @param {*} rawValue Входное значение.
 * @returns {string} Выбранное допустимое значение.
 */
function validateSelectSetting(definition, rawValue) {
  const normalized = String(rawValue ?? '').trim().toLowerCase();
  if (!definition.options?.includes(normalized)) {
    throw createValidationError(
      `Параметр ${definition.key} должен быть одним из: ${(definition.options || []).join(', ')}`,
    );
  }
  return normalized;
}

/**
 * Проверяет строку URL (http/https) либо разрешает пустую строку для необязательных URL.
 * @param {SettingDefinition} definition Описание URL-настройки.
 * @param {*} rawValue Входное значение.
 * @returns {string} Обрезанный URL без завершающего слеша или пустая строка.
 */
function validateUrlSetting(definition, rawValue) {
  if (typeof rawValue !== 'string') {
    throw createValidationError(`Параметр ${definition.key} должен быть строкой URL`);
  }
  const normalized = rawValue.trim().replace(/\/+$/, '');
  if (!normalized) return '';
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw createValidationError(`Параметр ${definition.key} содержит некорректный URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createValidationError(`Параметр ${definition.key} должен начинаться с http:// или https://`);
  }
  return normalized;
}

/**
 * Проверяет регулярное выражение (пустая строка отключает проверку).
 * @param {SettingDefinition} definition Описание regex-настройки.
 * @param {*} rawValue Входное значение.
 * @returns {string} Проверенный текст регулярного выражения.
 */
function validateRegexSetting(definition, rawValue) {
  if (typeof rawValue !== 'string') {
    throw createValidationError(`Параметр ${definition.key} должен быть строкой регулярного выражения`);
  }
  const normalized = rawValue.trim();
  if (!normalized) return '';
  if (normalized.length > MAX_SETTING_STRING_LENGTH) {
    throw createValidationError(`Параметр ${definition.key} длиннее ${MAX_SETTING_STRING_LENGTH} символов`);
  }
  try {
    // Проверяем компиляцию заранее, чтобы сохранить только рабочее выражение.
    new RegExp(normalized, 'i');
  } catch (err) {
    throw createValidationError(`Некорректное регулярное выражение в ${definition.key}: ${err.message}`);
  }
  return normalized;
}

/**
 * Проверяет обычную строковую или секретную настройку.
 * @param {SettingDefinition} definition Описание строкового параметра.
 * @param {*} rawValue Входное значение.
 * @param {{nodeEnv?: string}} [options={}] Контекст проверки.
 * @returns {string} Обрезанная проверенная строка.
 */
function validateStringSetting(definition, rawValue, options = {}) {
  if (typeof rawValue !== 'string') {
    throw createValidationError(`Параметр ${definition.key} должен быть строкой`);
  }
  const normalized = rawValue.trim();
  if (normalized.length > MAX_SETTING_STRING_LENGTH) {
    throw createValidationError(`Параметр ${definition.key} длиннее ${MAX_SETTING_STRING_LENGTH} символов`);
  }
  if (/[\u0000-\u001f\u007f]/.test(normalized)) {
    throw createValidationError(`Параметр ${definition.key} не должен содержать управляющих символов`);
  }
  if (definition.key === 'admin_user' && normalized.includes(':')) {
    throw createValidationError('Параметр admin_user не должен содержать двоеточие (:)');
  }
  if (options.nodeEnv === 'production' && (definition.key === 'debug' || definition.key === 'trace') && normalized === '1') {
    throw createValidationError(`${definition.label}=1 запрещён в production`);
  }
  return normalized;
}

/**
 * Преобразует сохранённое значение настройки в значение поля runtime config.
 * @param {SettingDefinition} definition Описание настройки.
 * @param {string|number|boolean} normalizedValue Проверенное значение из БД/валидации.
 * @returns {string|number|boolean} Значение для runtime config (например, -1 -> Infinity для reconnectAttempts).
 */
function toRuntimeConfigValue(definition, normalizedValue) {
  if (definition.key === 'cytube_reconnect_attempts') {
    return normalizedValue === -1 ? Infinity : normalizedValue;
  }
  return normalizedValue;
}

/**
 * Преобразует значение runtime config обратно в JSON-совместимое значение таблицы settings.
 * @param {SettingDefinition} definition Описание настройки.
 * @param {*} runtimeValue Значение из объекта config.
 * @returns {string|number|boolean} Значение для хранения и отображения в админке.
 */
function toStoredSettingValue(definition, runtimeValue) {
  if (definition.key === 'cytube_reconnect_attempts') {
    return runtimeValue === Infinity ? -1 : runtimeValue;
  }
  if (runtimeValue === undefined || runtimeValue === null) {
    return definition.defaultValue;
  }
  return runtimeValue;
}

/**
 * Создаёт ошибку валидации настроек с кодом invalid (HTTP 400).
 * @param {string} message Описание проблемы.
 * @returns {Error & {code: string}} Экземпляр ошибки.
 */
function createValidationError(message) {
  const error = new Error(message);
  error.code = 'invalid';
  return error;
}

export {
  APP_SETTINGS_DEFINITIONS,
  DEFINITIONS_BY_KEY,
  LOG_LEVELS,
  SETTINGS_GROUPS,
  toRuntimeConfigValue,
  toStoredSettingValue,
  validateSettingValue,
};
