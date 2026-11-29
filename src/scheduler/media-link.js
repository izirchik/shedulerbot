// src/scheduler/media-link.js — преобразует безопасный HTTP(S) URL в модель очереди CyTube.
// Узнаёт типы популярных площадок; неизвестные hosts отправляются как прямые ссылки `fi`.
// Не проверяет доступность ссылки и никогда не делает исходящий HTTP-запрос.

import { createLogger, short } from '../logger.js';

const log = createLogger('scheduler/media-link');
// Ограничение повторяет maxlength формы; единица — символы JavaScript строки URL.
const MAX_MEDIA_URL_LENGTH = 2000;
const MEDIA_RULES = [
  { type: 'yt', match: matchYouTube },
  { type: 'vi', match: matchVimeo },
  { type: 'dm', match: matchDailymotion },
];

/**
 * Разбирает безопасный абсолютный HTTP(S) URL в тип и идентификатор CyTube.
 * @param {*} rawUrl URL из пользовательской формы или API.
 * @returns {{type: string, id: string} | null} Модель CyTube либо null при недопустимой ссылке.
 */
function parseMediaLink(rawUrl) {
  if (log.isLevelEnabled('trace')) {
    log.trace({ url: short(rawUrl), raw: rawUrl }, 'Разбор ссылки на медиа начат');
  }
  const url = parseHttpUrl(rawUrl);
  if (!url) {
    if (log.isLevelEnabled('trace')) {
      log.trace({ url: short(rawUrl), raw: rawUrl }, 'Ссылка не является корректным HTTP URL');
    }
    return null;
  }

  for (const rule of MEDIA_RULES) {
    const id = rule.match(url);
    if (id) {
      const result = { type: rule.type, id };
      log.trace({ result, raw: { input: rawUrl, result } }, 'Ссылка распознана как медиа');
      return result;
    }
  }

  // CyTube принимает прямые URL как `fi`; неизвестные host не требуют server-side fetch,
  // а отклонение здесь мешало бы поддерживаемым самой комнатой прямым источникам.
  const result = { type: 'fi', id: url.href };
  log.trace({ hostname: url.hostname, result, raw: { input: rawUrl, result } }, 'Неизвестный host сохранён как прямая ссылка');
  return result;
}

/**
 * Разбирает только ограниченный по длине абсолютный HTTP(S) URL.
 * @param {*} rawUrl Исходная ссылка.
 * @returns {URL | null} Разобранный URL или null для пустого, длинного, относительного либо опасного URL.
 */
function parseHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_MEDIA_URL_LENGTH) return null;
  const normalizedUrl = rawUrl.trim();
  if (!normalizedUrl) return null;
  try {
    const url = new URL(normalizedUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch (err) {
    if (log.isLevelEnabled('trace')) {
      log.trace({ err, url: short(rawUrl), raw: rawUrl }, 'Не удалось разобрать URL медиа');
    }
    return null;
  }
}

/**
 * Извлекает YouTube video ID из поддерживаемых URL.
 * @param {URL} url Проверенный HTTP(S) URL.
 * @returns {string | null} ID ролика либо null, если формат не распознан.
 */
function matchYouTube(url) {
  const host = url.hostname.replace(/^www\./, '').replace(/^m\./, '');
  if (host === 'youtu.be') {
    const id = url.pathname.slice(1).split('/')[0];
    return /^[\w-]{11}$/.test(id) ? id : null;
  }
  if (host !== 'youtube.com') return null;
  const vParam = url.searchParams.get('v');
  if (vParam && /^[\w-]{11}$/.test(vParam)) return vParam;

  const pathMatch = url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/);
  return pathMatch ? pathMatch[1] : null;
}

/**
 * Извлекает Vimeo video ID из поддерживаемых URL.
 * @param {URL} url Проверенный HTTP(S) URL.
 * @returns {string | null} ID ролика либо null, если формат не распознан.
 */
function matchVimeo(url) {
  const host = url.hostname.replace(/^www\./, '');
  if (host !== 'vimeo.com') return null;
  const match = url.pathname.match(/\/(\d+)(?:\/|$)/);
  return match ? match[1] : null;
}

/**
 * Извлекает Dailymotion video ID из поддерживаемых URL.
 * @param {URL} url Проверенный HTTP(S) URL.
 * @returns {string | null} ID ролика либо null, если формат не распознан.
 */
function matchDailymotion(url) {
  const host = url.hostname.replace(/^www\./, '');
  if (host === 'dai.ly') {
    const id = url.pathname.slice(1).split('/')[0];
    return /^[a-zA-Z0-9]+$/.test(id) ? id : null;
  }
  if (host !== 'dailymotion.com') return null;
  const match = url.pathname.match(/^\/video\/([a-zA-Z0-9]+)/);
  return match ? match[1] : null;
}

export { parseMediaLink };
