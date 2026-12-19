// src/moovieapi/index.js — HTTP-клиент сервиса moovieapi для отложенной сборки мультиссылок.
// Отправляет POST /api/media/resolve по ссылке на HDRezka/Filmix и выбранным озвучкам/сериям.
// Не знает о БД, CyTube и расписании; ошибки сети и 5xx помечает как безопасные для повтора.

import { createLogger, short } from '../logger.js';

const log = createLogger('moovieapi');
// HTTP-статусы временной недоступности, которые безопасно повторить до отправки команды в CyTube.
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Создаёт клиент сервиса moovieapi из конфигурации приложения.
 * Шаги: сохранить базовый URL и секрет → предоставить проверки готовности и вызов resolve.
 * @param {{moovieApiUrl?: string, moovieApiKey?: string, moovieApiTimeoutMs?: number}} config Настройки подключения к moovieapi.
 * @returns {{isConfigured: () => boolean, resolveMedia: (spec: object) => Promise<object>}} Интерфейс клиента moovieapi.
 */
function createMoovieApiClient(config) {
  const baseUrl = String(config?.moovieApiUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(config?.moovieApiKey || '').trim();
  const timeoutMs = Number(config?.moovieApiTimeoutMs) || 30_000;

  return {
    /**
     * Проверяет, настроен ли базовый URL moovieapi.
     * @returns {boolean} True, если MOOVIEAPI_URL задан.
     */
    isConfigured: () => Boolean(baseUrl),
    /**
     * Запрашивает свежую мультиссылку у moovieapi по спецификации события.
     * @param {{rezka_url: string, translators?: Array<string|number>, items?: Array<object>, username?: string}} spec Параметры resolve.
     * @returns {Promise<object>} JSON-ответ /api/media/resolve со списком items.
     * @throws {Error} Бросает ошибку при сбое сети, таймауте или неуспешном HTTP-ответе.
     */
    resolveMedia: (spec) => requestResolve(baseUrl, apiKey, timeoutMs, spec),
  };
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
    throw createError('MOOVIEAPI_URL не настроен в конфигурации планировщика', false);
  }
  const endpoint = `${baseUrl}/api/media/resolve`;
  const payload = buildResolvePayload(spec);
  log.debug({ endpoint, url: short(payload.url), hasItems: Boolean(payload.items) }, 'Запрос мультиссылки у moovieapi');

  const response = await fetchWithTimeout(endpoint, buildHeaders(apiKey), payload, timeoutMs);
  const body = await parseJsonResponse(response);
  if (!response.ok) {
    const message = body?.error?.message || `moovieapi ответил статусом HTTP ${response.status}`;
    throw createError(message, RETRYABLE_HTTP_STATUSES.has(response.status));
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
 * Собирает HTTP-заголовки запроса к moovieapi.
 * @param {string} apiKey Необязательный ключ API.
 * @returns {object} Заголовки запроса.
 */
function buildHeaders(apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['X-API-Key'] = apiKey;
  return headers;
}

/**
 * Выполняет POST-запрос с отменой по таймауту через AbortController.
 * @param {string} endpoint Полный URL эндпоинта.
 * @param {object} headers HTTP-заголовки.
 * @param {object} payload JSON-тело запроса.
 * @param {number} timeoutMs Таймаут в мс.
 * @returns {Promise<Response>} Ответ fetch.
 * @throws {Error} Бросает ошибку с safeToRetry=true при сетевом сбое или таймауте.
 */
async function fetchWithTimeout(endpoint, headers, payload, timeoutMs) {
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    const message = isAbort
      ? `Таймаут запроса к moovieapi (${timeoutMs} мс)`
      : `Ошибка соединения с moovieapi: ${err?.message || 'неизвестная ошибка'}`;
    throw createError(message, true);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Безопасно читает JSON-тело HTTP-ответа.
 * @param {Response} response Ответ fetch.
 * @returns {Promise<object | null>} Разобранный JSON или null при невалидном теле.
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
 * Создаёт ошибку клиента с признаком безопасности повтора до отправки в CyTube.
 * @param {string} message Описание ошибки.
 * @param {boolean} safeToRetry Разрешён ли безопасный повтор в движке планировщика.
 * @returns {Error} Экземпляр ошибки.
 */
function createError(message, safeToRetry) {
  const error = new Error(message);
  error.safeToRetry = safeToRetry;
  error.temporary = safeToRetry;
  return error;
}

export { createMoovieApiClient };
