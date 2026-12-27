// src/moovieapi/index.js — HTTP-клиент сервиса moovieapi для мультиссылок и журнала ошибок парсера.
// Выполняет POST /api/media/resolve, а также проксирует GET /api/logs и POST /api/logs/clear с X-Logs-Token.
// Не знает о БД, CyTube и расписании; ошибки сети и 5xx для resolve помечает безопасными для повтора.

import { createLogger, short } from '../logger.js';

const log = createLogger('moovieapi');
// HTTP-статусы временной недоступности, которые безопасно повторить до отправки команды в CyTube.
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
// Таймаут запросов админки к логам moovieapi в мс; 15 с не блокирует интерфейс при недоступном хосте.
const LOGS_REQUEST_TIMEOUT_MS = 15_000;
// Время жизни кеша moovieapi_url из таблицы settings (мс); 60 с балансирует нагрузку на БД и скорость переключения URL.
const BASE_URL_CACHE_TTL_MS = 60_000;

/**
 * @typedef {Object} MoovieApiLogsQuery
 * @property {string} [level] Фильтр уровня ('all' | 'error' | 'warn').
 * @property {string} [scope] Фильтр по модулю moovieapi.
 * @property {string} [q] Подстрока поиска по сообщению, коду, пути и модулю.
 * @property {number} [limit] Максимальное число записей (1..500).
 * @property {number} [offset] Смещение для пагинации (>= 0).
 * @property {number} [since_id] Возвращать только записи с id больше указанного.
 */

/**
 * Создаёт клиент сервиса moovieapi с динамическим чтением базового URL из settings.moovieapi_url.
 * Шаги: сохранить загрузчик URL и секреты → предоставить методы resolveMedia, fetchLogs и clearLogs.
 * @param {{moovieApiUrl?: string, moovieApiKey?: string, moovieApiLogsToken?: string, moovieApiTimeoutMs?: number}} config Настройки подключения к moovieapi.
 * @param {{loadBaseUrl?: () => Promise<string>}} [options={}] Зависимости динамического чтения настроек из БД.
 * @returns {{
 *   isConfigured: () => boolean,
 *   isLogsConfigured: () => boolean,
 *   resolveMedia: (spec: object) => Promise<object>,
 *   fetchLogs: (query?: MoovieApiLogsQuery, tokenOverride?: string) => Promise<object>,
 *   clearLogs: (level?: string, tokenOverride?: string) => Promise<object>
 * }} Интерфейс клиента moovieapi.
 */
function createMoovieApiClient(config, options = {}) {
  const loadBaseUrl = typeof options?.loadBaseUrl === 'function' ? options.loadBaseUrl : null;
  let cachedBaseUrl = normalizeBaseUrl(config?.moovieApiUrl);
  let cacheExpiresAt = 0;

  /**
   * Возвращает актуальный базовый URL MoovieAPI из settings.moovieapi_url (с кратким кешем в памяти).
   * @param {boolean} [forceReload=false] Принудительно перечитать ключ из БД.
   * @returns {Promise<string>} Нормализованный URL без завершающего слеша либо пустая строка.
   */
  async function resolveBaseUrl(forceReload = false) {
    const configBaseUrl = normalizeBaseUrl(config?.moovieApiUrl);
    if (!loadBaseUrl) return configBaseUrl;
    const now = Date.now();
    if (!forceReload && cachedBaseUrl && now < cacheExpiresAt) {
      return cachedBaseUrl;
    }
    const loaded = normalizeBaseUrl(await loadBaseUrl());
    cachedBaseUrl = loaded || configBaseUrl;
    cacheExpiresAt = cachedBaseUrl ? now + BASE_URL_CACHE_TTL_MS : 0;
    return cachedBaseUrl;
  }

  /**
   * Читает актуальный X-API-Key из runtime config.
   * @returns {string} Текущий API-ключ MoovieAPI.
   */
  function resolveApiKey() {
    return String(config?.moovieApiKey || '').trim();
  }

  /**
   * Читает актуальный X-Logs-Token из runtime config.
   * @returns {string} Текущий токен логов MoovieAPI.
   */
  function resolveConfigLogsToken() {
    return String(config?.moovieApiLogsToken || '').trim();
  }

  /**
   * Читает актуальный таймаут запроса resolve к MoovieAPI (мс).
   * @returns {number} Таймаут в миллисекундах (минимум 100 мс, по умолчанию 30 с).
   */
  function resolveTimeoutMs() {
    return Number(config?.moovieApiTimeoutMs) || 30_000;
  }

  return {
    /**
     * Сбрасывает кешированный базовый URL (вызывается после правки moovieapi_url в админке).
     * @returns {void} Ничего не возвращает.
     */
    invalidateBaseUrlCache: () => {
      cachedBaseUrl = normalizeBaseUrl(config?.moovieApiUrl);
      cacheExpiresAt = 0;
    },
    /**
     * Проверяет, настроен ли источник базового URL moovieapi (загрузчик из БД или явный URL).
     * @returns {boolean} True, если базовый URL может быть получен.
     */
    isConfigured: () => Boolean(loadBaseUrl || cachedBaseUrl || normalizeBaseUrl(config?.moovieApiUrl)),
    /**
     * Проверяет, заданы ли источник URL и токен чтения/очистки логов moovieapi.
     * @returns {boolean} True, если заданы источник URL и токен.
     */
    isLogsConfigured: () => Boolean((loadBaseUrl || cachedBaseUrl || normalizeBaseUrl(config?.moovieApiUrl)) && resolveConfigLogsToken()),
    /**
     * Запрашивает свежую мультиссылку у moovieapi по спецификации события.
     * @param {{rezka_url: string, translators?: Array<string|number>, items?: Array<object>, username?: string}} spec Параметры resolve.
     * @returns {Promise<object>} JSON-ответ /api/media/resolve со списком items.
     * @throws {Error} Бросает ошибку при сбое сети, таймауте или неуспешном HTTP-ответе.
     */
    resolveMedia: async (spec) => {
      const baseUrl = await resolveBaseUrl(false);
      return requestResolve(baseUrl, resolveApiKey(), resolveTimeoutMs(), spec);
    },
    /**
     * Запрашивает список записей журнала ошибок и предупреждений у сервиса moovieapi.
     * @param {MoovieApiLogsQuery} [query={}] Проверенные параметры фильтрации и пагинации.
     * @param {string} [tokenOverride] Токен из БД (приоритет над MOOVIEAPI_LOGS_TOKEN из .env).
     * @returns {Promise<object>} JSON-ответ GET /api/logs со счётчиками, модулями и массивом items.
     * @throws {Error} Бросает ошибку с кодом unconfigured, invalid, upstream_auth, upstream_timeout или upstream_error.
     */
    fetchLogs: async (query = {}, tokenOverride) => {
      const effectiveToken = resolveEffectiveLogsToken(tokenOverride, resolveConfigLogsToken());
      const baseUrl = await resolveBaseUrl(false);
      return requestLogs(baseUrl, effectiveToken, query);
    },
    /**
     * Очищает журнал ошибок сервиса moovieapi по выбранному уровню.
     * @param {string} [level='all'] Уровень очищаемых записей ('all' | 'error' | 'warn').
     * @param {string} [tokenOverride] Токен из БД (приоритет над MOOVIEAPI_LOGS_TOKEN из .env).
     * @returns {Promise<object>} JSON-ответ POST /api/logs/clear с числом удалённых записей.
     * @throws {Error} Бросает ошибку с кодом unconfigured, invalid, upstream_auth, upstream_timeout или upstream_error.
     */
    clearLogs: async (level = 'all', tokenOverride) => {
      const effectiveToken = resolveEffectiveLogsToken(tokenOverride, resolveConfigLogsToken());
      const baseUrl = await resolveBaseUrl(false);
      return requestClearLogs(baseUrl, effectiveToken, level);
    },
  };
}

/**
 * Нормализует базовый URL MoovieAPI и проверяет допустимую схему http/https.
 * @param {unknown} rawUrl Сырое значение URL.
 * @returns {string} URL без завершающего слеша либо пустая строка.
 */
function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : '';
}

/**
 * Выполняет HTTP POST /api/media/resolve с таймаутом и классификацией ошибок.
 * @param {string} baseUrl Базовый URL сервиса moovieapi без завершающего слеша.
 * @param {string} apiKey Необязательный X-API-Key.
 * @param {number} timeoutMs Таймаут запроса в мс.
 * @param {object} spec Спецификация медиа (rezka_url, translators, items, username).
 * @returns {Promise<object>} Разобранный JSON-ответ moovieapi.
 * @throws {Error} Ошибка с флагом safeToRetry для сетевых и временных HTTP-сбоев.
 */
async function requestResolve(baseUrl, apiKey, timeoutMs, spec) {
  if (!baseUrl) {
    throw createResolveError('Не найден URL MoovieAPI: добавьте ключ moovieapi_url в таблицу settings (Supabase)', false);
  }
  const endpoint = `${baseUrl}/api/media/resolve`;
  const payload = buildResolvePayload(spec);
  log.debug({ endpoint, url: short(payload.url), hasItems: Boolean(payload.items) }, 'Запрос мультиссылки у moovieapi');

  const response = await sendResolveRequest(endpoint, buildResolveHeaders(apiKey), payload, timeoutMs);
  const body = await parseJsonResponse(response);
  if (!response.ok) {
    const message = extractUpstreamMessage(body) || `moovieapi ответил статусом HTTP ${response.status}`;
    throw createResolveError(message, RETRYABLE_HTTP_STATUSES.has(response.status));
  }
  log.debug({ itemCount: body?.items?.length || 0 }, 'Ответ moovieapi получен');
  return body;
}

/**
 * Формирует тело запроса для POST /api/media/resolve.
 * @param {{rezka_url: string, translators?: Array<string|number>, items?: Array<object>, username?: string}} spec Спецификация события.
 * @returns {object} Тело JSON-запроса для moovieapi.
 */
function buildResolvePayload(spec) {
  const payload = { url: spec.rezka_url };
  if (Array.isArray(spec.translators) && spec.translators.length > 0) {
    payload.translators = spec.translators;
  }
  if (Array.isArray(spec.items) && spec.items.length > 0) {
    payload.items = spec.items;
  }
  if (typeof spec.username === 'string' && spec.username.trim().length > 0) {
    payload.username = spec.username.trim();
  }
  return payload;
}

/**
 * Собирает HTTP-заголовки запроса resolve к moovieapi.
 * @param {string} apiKey Необязательный ключ API.
 * @returns {object} Заголовки запроса.
 */
function buildResolveHeaders(apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['X-API-Key'] = apiKey;
  return headers;
}

/**
 * Выполняет POST-запрос resolve с отменой по таймауту через AbortController.
 * @param {string} endpoint Полный URL эндпоинта.
 * @param {object} headers HTTP-заголовки.
 * @param {object} payload JSON-тело запроса.
 * @param {number} timeoutMs Таймаут в мс.
 * @returns {Promise<Response>} Ответ fetch.
 * @throws {Error} Бросает ошибку с safeToRetry=true при сетевом сбое или таймауте.
 */
async function sendResolveRequest(endpoint, headers, payload, timeoutMs) {
  try {
    return await executeHttpRequest(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    }, timeoutMs);
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    const message = isAbort
      ? `Таймаут запроса к moovieapi (${timeoutMs} мс)`
      : `Ошибка соединения с moovieapi: ${err?.message || 'неизвестная ошибка'}`;
    throw createResolveError(message, true);
  }
}

/**
 * Запрашивает журнал ошибок moovieapi через GET /api/logs с заголовком X-Logs-Token.
 * Шаги: проверить конфигурацию → собрать URL с query → выполнить запрос → проверить ответ.
 * @param {string} baseUrl Базовый URL сервиса moovieapi без завершающего слеша.
 * @param {string} logsToken Токен доступа к логам (MOOVIEAPI_LOGS_TOKEN).
 * @param {MoovieApiLogsQuery} query Проверенные параметры фильтрации.
 * @returns {Promise<object>} Объект ответа с items, counts, scopes, storage и retention.
 * @throws {Error} Бросает ошибку с машинным полем code для маппинга в admin API.
 */
async function requestLogs(baseUrl, logsToken, query) {
  ensureLogsConfiguration(baseUrl, logsToken);
  const endpoint = buildLogsEndpoint(baseUrl, query);
  log.debug({
    level: query.level || 'all',
    scope: query.scope || '',
    hasSearch: Boolean(query.q),
    limit: query.limit,
    offset: query.offset,
  }, 'Запрос журнала ошибок у moovieapi');

  const response = await sendLogsRequest(endpoint, {
    method: 'GET',
    headers: buildLogsHeaders(logsToken, false),
  });
  const body = await parseJsonResponse(response);
  if (!response.ok) {
    throw mapLogsHttpError(response.status, body);
  }
  if (!body || typeof body !== 'object') {
    throw createLogsError('upstream_error', 'MoovieAPI вернул пустой или некорректный JSON-ответ');
  }
  return body;
}

/**
 * Отправляет команду очистки логов moovieapi через POST /api/logs/clear с заголовком X-Logs-Token.
 * Шаги: проверить конфигурацию → отправить POST с уровнем очистки → проверить ответ.
 * @param {string} baseUrl Базовый URL сервиса moovieapi без завершающего слеша.
 * @param {string} logsToken Токен доступа к логам (MOOVIEAPI_LOGS_TOKEN).
 * @param {string} level Уровень очистки ('all' | 'error' | 'warn').
 * @returns {Promise<object>} JSON-ответ с флагом ok и числом удалённых записей deleted.
 * @throws {Error} Бросает ошибку с машинным полем code для маппинга в admin API.
 */
async function requestClearLogs(baseUrl, logsToken, level) {
  ensureLogsConfiguration(baseUrl, logsToken);
  const endpoint = `${baseUrl}/api/logs/clear`;
  log.info({ level }, 'Запрос очистки журнала ошибок moovieapi');

  const response = await sendLogsRequest(endpoint, {
    method: 'POST',
    headers: buildLogsHeaders(logsToken, true),
    body: JSON.stringify({ level }),
  });
  const body = await parseJsonResponse(response);
  if (!response.ok) {
    throw mapLogsHttpError(response.status, body);
  }
  return body && typeof body === 'object' ? body : { ok: true, level };
}

/**
 * Выбирает токен логов: приоритет у значения из Supabase, иначе значение из .env.
 * @param {string | undefined} tokenOverride Токен, переданный из хранилища настроек БД.
 * @param {string} envToken Токен из переменной окружения MOOVIEAPI_LOGS_TOKEN.
 * @returns {string} Нормализованный токен доступа к логам.
 */
function resolveEffectiveLogsToken(tokenOverride, envToken) {
  if (typeof tokenOverride === 'string' && tokenOverride.trim().length > 0) {
    return tokenOverride.trim();
  }
  return envToken;
}

/**
 * Проверяет наличие MOOVIEAPI_URL и токена логов перед проксированием запросов админки.
 * @param {string} baseUrl Базовый URL сервиса moovieapi.
 * @param {string} logsToken Токен доступа к логам moovieapi.
 * @returns {void} Ничего не возвращает, если оба параметра заданы.
 * @throws {Error} Бросает ошибку с code='unconfigured' при отсутствии URL или токена.
 */
function ensureLogsConfiguration(baseUrl, logsToken) {
  if (!baseUrl) {
    throw createLogsError('unconfigured', 'Не найден URL MoovieAPI: добавьте ключ moovieapi_url в таблицу settings (Supabase)');
  }
  if (!logsToken) {
    throw createLogsError(
      'unconfigured',
      'Не найден токен логов MoovieAPI: добавьте ключ moovieapi_logs_token в таблицу settings (Supabase) или задайте MOOVIEAPI_LOGS_TOKEN в .env',
    );
  }
}

/**
 * Собирает безопасный URL GET /api/logs только из разрешённых параметров фильтрации.
 * @param {string} baseUrl Базовый URL сервиса moovieapi.
 * @param {MoovieApiLogsQuery} query Проверенные параметры запроса.
 * @returns {string} Полный URL запроса к moovieapi.
 */
function buildLogsEndpoint(baseUrl, query) {
  const url = new URL(`${baseUrl}/api/logs`);
  if (query.level) url.searchParams.set('level', query.level);
  if (query.scope) url.searchParams.set('scope', query.scope);
  if (query.q) url.searchParams.set('q', query.q);
  if (query.limit !== undefined) url.searchParams.set('limit', String(query.limit));
  if (query.offset !== undefined) url.searchParams.set('offset', String(query.offset));
  if (query.since_id !== undefined) url.searchParams.set('since_id', String(query.since_id));
  return url.toString();
}

/**
 * Формирует заголовки авторизации X-Logs-Token для эндпоинтов журнала moovieapi.
 * @param {string} logsToken Секретный токен логов из конфигурации.
 * @param {boolean} includeJsonContentType Добавлять ли Content-Type: application/json.
 * @returns {object} Объект HTTP-заголовков без утечки токена в клиентский браузер.
 */
function buildLogsHeaders(logsToken, includeJsonContentType) {
  const headers = {
    Accept: 'application/json',
    'X-Logs-Token': logsToken,
  };
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

/**
 * Выполняет HTTP-запрос к эндпоинту логов moovieapi с ограничением по времени.
 * @param {string} endpoint Полный URL эндпоинта логов.
 * @param {RequestInit} requestOptions Метод, заголовки и тело запроса.
 * @returns {Promise<Response>} HTTP-ответ от moovieapi.
 * @throws {Error} Бросает ошибку с code='upstream_timeout' или code='upstream_error' при сбое сети.
 */
async function sendLogsRequest(endpoint, requestOptions) {
  try {
    return await executeHttpRequest(endpoint, requestOptions, LOGS_REQUEST_TIMEOUT_MS);
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw createLogsError('upstream_timeout', `Таймаут ответа MoovieAPI (${LOGS_REQUEST_TIMEOUT_MS} мс)`);
    }
    throw createLogsError('upstream_error', `Не удалось подключиться к MoovieAPI: ${err?.message || 'ошибка сети'}`);
  }
}

/**
 * Преобразует неуспешный HTTP-статус MoovieAPI в ошибку для администратора.
 * Отказы 401/403 от MoovieAPI помечаются кодом upstream_auth (HTTP 502 в admin API), а не 401:
 * возврат 401 с домена админки мог бы быть воспринят браузером как сбой HTTP Basic авторизации самой админки.
 * @param {number} status HTTP-код ответа MoovieAPI.
 * @param {object | null} body Разобранное JSON-тело ответа или null.
 * @returns {Error & {code: string}} Экземпляр ошибки с понятным текстом.
 */
function mapLogsHttpError(status, body) {
  const detail = extractUpstreamMessage(body);
  const suffix = detail ? `: ${detail}` : '';
  if (status === 401 || status === 403) {
    return createLogsError('upstream_auth', `MoovieAPI отклонил MOOVIEAPI_LOGS_TOKEN (HTTP ${status})${suffix}`);
  }
  if (status === 400) {
    return createLogsError('invalid', `MoovieAPI отклонил параметры запроса (HTTP 400)${suffix}`);
  }
  return createLogsError('upstream_error', `MoovieAPI ответил статусом HTTP ${status}${suffix}`);
}

/**
 * Выполняет fetch с принудительной отменой по таймауту через AbortController.
 * @param {string} endpoint Полный URL запроса.
 * @param {RequestInit} requestOptions Опции fetch (метод, заголовки, тело).
 * @param {number} timeoutMs Таймаут ожидания ответа в миллисекундах.
 * @returns {Promise<Response>} Ответ fetch.
 * @throws {Error} Сетевая ошибка или AbortError при превышении timeoutMs.
 */
async function executeHttpRequest(endpoint, requestOptions, timeoutMs) {
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(endpoint, {
      ...requestOptions,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Безопасно читает JSON-тело HTTP-ответа.
 * @param {Response} response Ответ fetch.
 * @returns {Promise<object | null>} Разобранный JSON или null при пустом/невалидном теле.
 */
async function parseJsonResponse(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Извлекает человекочитаемое описание ошибки из различных форматов ответа MoovieAPI.
 * @param {object | null} body Разобранное JSON-тело ответа.
 * @returns {string} Текст ошибки или пустая строка.
 */
function extractUpstreamMessage(body) {
  if (!body || typeof body !== 'object') return '';
  if (typeof body.error?.message === 'string') return body.error.message.trim();
  if (typeof body.error === 'string') return body.error.trim();
  if (typeof body.message === 'string') return body.message.trim();
  return '';
}

/**
 * Создаёт ошибку клиента resolve с признаком безопасности повтора до отправки в CyTube.
 * @param {string} message Описание ошибки.
 * @param {boolean} safeToRetry Разрешён ли безопасный повтор в движке планировщика.
 * @returns {Error} Экземпляр ошибки.
 */
function createResolveError(message, safeToRetry) {
  const error = new Error(message);
  error.safeToRetry = safeToRetry;
  error.temporary = safeToRetry;
  return error;
}

/**
 * Создаёт типизированную ошибку прокси логов для admin API.
 * @param {string} code Машинный код ошибки (unconfigured, invalid, upstream_auth, upstream_timeout, upstream_error).
 * @param {string} message Понятное сообщение для администратора.
 * @returns {Error & {code: string}} Экземпляр ошибки.
 */
function createLogsError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export { createMoovieApiClient };
