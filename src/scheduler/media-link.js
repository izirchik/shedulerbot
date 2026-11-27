// src/scheduler/media-link.js — разбор медиа-ссылок в { type, id }
// Поддерживаются: yt, vi, dm, fi. Исходящих запросов по ссылке не делается.

import { createLogger, short } from '../logger.js';

const log = createLogger('scheduler/media-link');
const FILE_EXTENSIONS = /\.(mp4|webm|ogg|ogv|mp3|m4a|m3u8)(\?.*)?$/i;

const MEDIA_RULES = [
  { type: 'yt', match: matchYouTube },
  { type: 'vi', match: matchVimeo },
  { type: 'dm', match: matchDailymotion },
  { type: 'fi', match: matchDirectFile },
];

/** Разбирает URL в { type, id } или возвращает null, если формат не поддерживается. */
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

  log.trace({ hostname: url.hostname, pathname: url.pathname, raw: rawUrl }, 'Формат ссылки не поддерживается');
  return null;
}

function parseHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const url = new URL(rawUrl.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch (err) {
    if (log.isLevelEnabled('trace')) {
      log.trace({ err, url: short(rawUrl), raw: rawUrl }, 'Не удалось разобрать URL медиа');
    }
    return null;
  }
}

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

function matchVimeo(url) {
  const host = url.hostname.replace(/^www\./, '');
  if (host !== 'vimeo.com') return null;
  const match = url.pathname.match(/\/(\d+)(?:\/|$)/);
  return match ? match[1] : null;
}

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

function matchDirectFile(url) {
  if (!FILE_EXTENSIONS.test(url.pathname)) return null;
  return url.href;
}

export { parseMediaLink };
