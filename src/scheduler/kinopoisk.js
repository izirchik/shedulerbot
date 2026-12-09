// src/scheduler/kinopoisk.js — загрузка выбранной информации о фильме/сериале из kinopoiskapiunofficial.tech.
// Общается только с внешним HTTP API по X-API-KEY; не знает о БД, RAM-кеше и браузерном UI.
// При ошибках сети/API возвращает null или частичный объект, не срывая сохранение события.

import { createLogger } from '../logger.js';

const log = createLogger('scheduler/kinopoisk');
const API_BASE_URL = 'https://kinopoiskapiunofficial.tech';
// Извлечение типа (film/series) и числового ID из ссылки Кинопоиска.
const KINOPOISK_URL_PATTERN = /^https?:\/\/(?:www\.)?kinopoisk\.ru\/(film|series)\/(\d+)(?:[/?#]|$)/i;
// Таймаут одного HTTP-запроса к API в миллисекундах (10 с, чтобы не подвешивать запись события).
const REQUEST_TIMEOUT_MS = 10_000;
// Максимум сохраняемых фактов из /facts (в штуках), чтобы не раздувать JSONB.
const MAX_FACTS_ITEMS = 20;
// Максимум сохраняемых участников из /staff (в штуках), чтобы не раздувать JSONB.
const MAX_STAFF_ITEMS = 10;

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

/**
 * Определяет тип контента Кинопоиска ('film' или 'series') по ответу API и ссылке kpid.
 * Если API недоступен или ключ не задан, тип определяется по самой ссылке (/film/ или /series/).
 * @param {*} kpid Ссылка на страницу фильма или сериала Кинопоиска.
 * @param {object | null} [kinopoiskInfo=null] Загруженные метаданные Kinopoisk API.
 * @returns {'film' | 'series' | null} Тип контента либо null, если kpid не является ссылкой Кинопоиска.
 */
function resolveKinopoiskType(kpid, kinopoiskInfo = null) {
  const parsed = parseKinopoiskUrl(kpid);
  if (!parsed) return null;
  const isSeries = Boolean(kinopoiskInfo?.film?.serial) || parsed.isSeries;
  return isSeries ? 'series' : 'film';
}

// Конвейер загрузки метаданных: parseKinopoiskUrl → проверка apiKey → requestJson(/films/{id}) →
// fetchDetailSections → сборка итогового JSONB-объекта.
/**
 * Загружает базовую карточку фильма/сериала, факты (до 20), награды, команду (до 10)
 * и список сезонов (только для сериалов) из kinopoiskapiunofficial.tech.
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
  const details = await fetchDetailSections(parsed.id, isSeries, apiKey, fetchFn);
  log.info({ kinopoiskId: parsed.id, isSeries }, 'Информация о видео получена из Kinopoisk API');

  return {
    kinopoiskId: parsed.id,
    fetchedAt: new Date().toISOString(),
    film,
    facts: details.facts,
    awards: details.awards,
    staff: details.staff,
    ...(isSeries ? { seasons: details.seasons } : {}),
  };
}

/**
 * Параллельно запрашивает facts (до MAX_FACTS_ITEMS), awards, staff (до MAX_STAFF_ITEMS)
 * и seasons (только для сериалов).
 * @param {number} filmId Числовой идентификатор фильма/сериала Кинопоиска.
 * @param {boolean} isSeries Признак сериала (включает запрос /seasons).
 * @param {string} apiKey Ключ доступа X-API-KEY.
 * @param {typeof fetch} fetchFn HTTP-клиент.
 * @returns {Promise<{facts: * | null, awards: * | null, staff: * | null, seasons: * | null}>} Дополнительные разделы метаданных.
 */
async function fetchDetailSections(filmId, isSeries, apiKey, fetchFn) {
  const [facts, awards, staff, seasons] = await Promise.all([
    requestJson(`/api/v2.2/films/${filmId}/facts`, apiKey, fetchFn),
    requestJson(`/api/v2.2/films/${filmId}/awards`, apiKey, fetchFn),
    requestJson(`/api/v1/staff?filmId=${filmId}`, apiKey, fetchFn),
    isSeries ? requestJson(`/api/v2.2/films/${filmId}/seasons`, apiKey, fetchFn) : Promise.resolve(null),
  ]);
  return {
    facts: limitCollection(facts, MAX_FACTS_ITEMS),
    awards: awards ?? null,
    staff: limitCollection(staff, MAX_STAFF_ITEMS),
    seasons: seasons ?? null,
  };
}

/**
 * Ограничивает число элементов в массиве или объекте формата { items: [...] }.
 * @param {*} data Ответ эндпоинта API либо null.
 * @param {number} maxItems Максимальное число сохраняемых элементов.
 * @returns {* | null} Обрезанная коллекция либо null.
 */
function limitCollection(data, maxItems) {
  if (!data) return null;
  if (Array.isArray(data)) return data.slice(0, maxItems);
  if (Array.isArray(data.items)) {
    return { ...data, items: data.items.slice(0, maxItems) };
  }
  return data;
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
  resolveKinopoiskType,
};
