// src/scheduler/kinopoisk.js — загрузка полной информации о фильме/сериале из kinopoiskapiunofficial.tech.
// Общается только с внешним HTTP API по X-API-KEY; не знает о БД, RAM-кеше и браузерном UI.
// При ошибках сети/API возвращает null или частичный объект, не срывая сохранение события.

import { createLogger } from '../logger.js';

const log = createLogger('scheduler/kinopoisk');
const API_BASE_URL = 'https://kinopoiskapiunofficial.tech';
// Извлечение типа (film/series) и числового ID из ссылки Кинопоиска.
const KINOPOISK_URL_PATTERN = /^https?:\/\/(?:www\.)?kinopoisk\.ru\/(film|series)\/(\d+)(?:[/?#]|$)/i;
// Таймаут одного HTTP-запроса к API в миллисекундах (10 с, чтобы не подвешивать запись события).
const REQUEST_TIMEOUT_MS = 10_000;
// Размер параллельной пачки подзапросов; меньше лимита API 25 req/sec, чтобы избегать 429.
const BATCH_SIZE = 5;

/**
 * Извлекает числовой ID и признак сериала из ссылки Кинопоиска.
 * @param {*} rawUrl Ссылка на страницу фильма или сериала Кинопоиска.
 * @returns {{id: number, isSeries: boolean} | null} Разобранные поля либо null.
 */
function parseKinopoiskUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const match = rawUrl.trim().match(KINOPOISK_URL_PATTERN);
  if (!match) return null;
  return {
    id: Number(match[2]),
    isSeries: match[1].toLowerCase() === 'series',
  };
}

// Конвейер загрузки метаданных: parseKinopoiskUrl → проверка apiKey → fetchFilmCard →
// buildDetailEndpoints → fetchEndpointsInBatches → сборка итогового JSONB-объекта.
/**
 * Загружает всю доступную информацию о фильме или сериале из kinopoiskapiunofficial.tech.
 * Для пагинируемых эндпоинтов запрашивается первая страница (page=1).
 * @param {*} kpid Ссылка на страницу фильма/сериала Кинопоиска.
 * @param {string} apiKey Ключ доступа X-API-KEY; пустая строка отключает запросы.
 * @param {typeof fetch} [fetchFn=fetch] HTTP-клиент (для подмены в проверках).
 * @returns {Promise<object | null>} Собранный объект метаданных либо null при отсутствии ключа/ID или сбое базового запроса.
 */
async function fetchKinopoiskInfo(kpid, apiKey, fetchFn = fetch) {
  const parsed = parseKinopoiskUrl(kpid);
  if (!parsed || !apiKey) return null;

  const film = await requestJson(`/api/v2.2/films/${parsed.id}`, apiKey, fetchFn);
  if (!film) {
    log.warn({ kinopoiskId: parsed.id }, 'Базовая карточка Кинопоиска не получена; дополнительные запросы пропущены');
    return null;
  }

  const isSeries = Boolean(film.serial) || parsed.isSeries;
  const endpoints = buildDetailEndpoints(parsed.id, isSeries);
  const details = await fetchEndpointsInBatches(endpoints, apiKey, fetchFn);

  log.info({
    kinopoiskId: parsed.id,
    isSeries,
    endpointCount: endpoints.length + 1,
  }, 'Информация о видео получена из Kinopoisk API');

  return {
    kinopoiskId: parsed.id,
    fetchedAt: new Date().toISOString(),
    film,
    seasons: details.seasons ?? null,
    staff: details.staff ?? null,
    facts: details.facts ?? null,
    distributions: details.distributions ?? null,
    boxOffice: details.boxOffice ?? null,
    awards: details.awards ?? null,
    videos: details.videos ?? null,
    similars: details.similars ?? null,
    relations: details.relations ?? null,
    sequelsAndPrequels: details.sequelsAndPrequels ?? null,
    images: details.images ?? null,
    reviews: details.reviews ?? null,
    externalSources: details.externalSources ?? null,
  };
}

/**
 * Формирует список дополнительных эндпоинтов для выбранного фильма или сериала.
 * Пагинируемые эндпоинты (images, reviews, external_sources) берут первую страницу (page=1):
 * в OpenAPI kinopoiskapiunofficial.tech размер страницы фиксирован сервером.
 * @param {number} filmId Числовой идентификатор фильма/сериала Кинопоиска.
 * @param {boolean} isSeries Признак сериала (добавляет эндпоинт /seasons).
 * @returns {Array<{key: string, path: string}>} Пары ключа результата и пути API.
 */
function buildDetailEndpoints(filmId, isSeries) {
  const endpoints = [
    { key: 'staff', path: `/api/v1/staff?filmId=${filmId}` },
    { key: 'facts', path: `/api/v2.2/films/${filmId}/facts` },
    { key: 'distributions', path: `/api/v2.2/films/${filmId}/distributions` },
    { key: 'boxOffice', path: `/api/v2.2/films/${filmId}/box_office` },
    { key: 'awards', path: `/api/v2.2/films/${filmId}/awards` },
    { key: 'videos', path: `/api/v2.2/films/${filmId}/videos` },
    { key: 'similars', path: `/api/v2.2/films/${filmId}/similars` },
    { key: 'relations', path: `/api/v2.2/films/${filmId}/relations` },
    { key: 'sequelsAndPrequels', path: `/api/v2.1/films/${filmId}/sequels_and_prequels` },
    { key: 'images', path: `/api/v2.2/films/${filmId}/images?type=STILL&page=1` },
    { key: 'reviews', path: `/api/v2.2/films/${filmId}/reviews?page=1&order=DATE_DESC` },
    { key: 'externalSources', path: `/api/v2.2/films/${filmId}/external_sources?page=1` },
  ];
  if (isSeries) {
    endpoints.unshift({ key: 'seasons', path: `/api/v2.2/films/${filmId}/seasons` });
  }
  return endpoints;
}

/**
 * Выполняет дополнительные запросы к API последовательными пачками по BATCH_SIZE.
 * @param {Array<{key: string, path: string}>} endpoints Список эндпоинтов для загрузки.
 * @param {string} apiKey Ключ доступа X-API-KEY.
 * @param {typeof fetch} fetchFn HTTP-клиент.
 * @returns {Promise<Record<string, *>>} Словарь результатов по ключам эндпоинтов.
 */
async function fetchEndpointsInBatches(endpoints, apiKey, fetchFn) {
  const results = {};
  for (let offset = 0; offset < endpoints.length; offset += BATCH_SIZE) {
    const batch = endpoints.slice(offset, offset + BATCH_SIZE);
    const settled = await Promise.all(
      batch.map((endpoint) => fetchEndpointEntry(endpoint, apiKey, fetchFn)),
    );
    for (const [key, value] of settled) {
      results[key] = value;
    }
  }
  return results;
}

/**
 * Загружает один дополнительный эндпоинт и возвращает пару [ключ, данные].
 * @param {{key: string, path: string}} endpoint Описание эндпоинта.
 * @param {string} apiKey Ключ доступа X-API-KEY.
 * @param {typeof fetch} fetchFn HTTP-клиент.
 * @returns {Promise<[string, *]>} Пара ключа и JSON-ответа либо null.
 */
async function fetchEndpointEntry(endpoint, apiKey, fetchFn) {
  const data = await requestJson(endpoint.path, apiKey, fetchFn);
  return [endpoint.key, data];
}

/**
 * Выполняет один GET-запрос к kinopoiskapiunofficial.tech с таймаутом и разбором JSON.
 * 404 логируется на debug (например, отсутствие сиквелов — штатный ответ API),
 * остальные ошибки логируются на warn и не прерывают сбор остальных данных.
 * @param {string} path Относительный путь API, начинающийся с '/'.
 * @param {string} apiKey Ключ доступа X-API-KEY.
 * @param {typeof fetch} fetchFn HTTP-клиент.
 * @returns {Promise<* | null>} Разобранный JSON-ответ либо null при ошибке.
 */
async function requestJson(path, apiKey, fetchFn) {
  const url = `${API_BASE_URL}${path}`;
  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: {
        'X-API-KEY': apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 404) {
      log.debug({ path, status: 404 }, 'Эндпоинт Кинопоиска вернул 404');
      return null;
    }
    if (!response.ok) {
      log.warn({ path, status: response.status }, 'Эндпоинт Кинопоиска вернул неуспешный статус');
      return null;
    }
    return await response.json();
  } catch (err) {
    log.warn({ err, path }, 'Не удалось выполнить запрос к Kinopoisk API');
    return null;
  }
}

export {
  fetchKinopoiskInfo,
  parseKinopoiskUrl,
};
