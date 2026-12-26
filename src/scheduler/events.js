// src/scheduler/events.js — валидация и изменения медиа-событий, событий-команд и записей просмотра (watched).
// События-команды передают текст целевому медиаботу в PM как есть, без модификации текста запроса.
// Записи watched создаются только из changeMedia бота: их нельзя менять/отменять, удаление — как у прошедших событий.

import { parseMediaLink } from './media-link.js';
import { fetchKinopoiskInfo, parseKinopoiskUrl, resolveKinopoiskType } from './kinopoisk.js';
import { createLogger, short } from '../logger.js';

const log = createLogger('scheduler/events');
// Максимум URL-исключений автозаписи просмотров: защита от раздувания JSONB и O(n) проверки на каждом changeMedia.
// Максимальное число URL-исключений автозаписи просмотров (защита от переполнения JSONB).
const MAX_WATCHED_EXCLUSIONS = 500;
// Значение min_admin_rank по умолчанию, если не задано ни в БД, ни в .env (Rank.Admin = 3).
const DEFAULT_MIN_ADMIN_RANK = 3;
// Границы допустимого ранга CyTube для кнопки «Админ» (0 — гость, 255 — SiteAdmin).
const MIN_ALLOWED_ADMIN_RANK = 0;
const MAX_ALLOWED_ADMIN_RANK = 255;
// Максимальная длина одного URL-исключения или ссылки видео-заглушки в символах, как у media_url событий.
const MAX_EXCLUSION_LENGTH = 2000;
// Максимальное число ссылок видео-заглушки канала: защита от раздувания JSONB и лишних проверок плейлиста.
const MAX_PLACEHOLDER_URLS = 100;
// Полная ссылка Кинопоиска в title: хранится целиком в kpid и вырезается из названия карточки.
const KINOPOISK_URL_PATTERN = /https?:\/\/(?:www\.)?kinopoisk\.ru\/\S+/i;
// Стандартный 11-символьный идентификатор ролика YouTube для безопасной сборки URL превью.
const YOUTUBE_ID_PATTERN = /^[\w-]{11}$/;
// Ник после "by " в конце title (символы ника CyTube: буквы, цифры, _ и -); вырезается из названия карточки.
const TITLE_AUTHOR_PATTERN = /(?:^|\s+)by\s+([\w-]{1,20})\s*$/;
// Допуск для запуска события «прямо сейчас»: UI datetime-local даёт точность до минуты (до 60 с назад) + 10 с на сеть и дрейф часов.
const IMMEDIATE_START_GRACE_MS = 70_000;

function createEvents({ db, can, config, now = () => new Date() }) {
  log.trace({ maxUpcomingPerUser: config.maxUpcomingPerUser, maxFutureDays: config.maxFutureDays }, 'Модуль событий создан');
  return {
    create: (actor, input) => createEvent(db, can, config, now, actor, input),
    createFromWebhook: (input, kinopoiskCache) => createWebhookEvent(db, config, now, input, kinopoiskCache),
    update: (actor, input) => updateEvent(db, can, config, now, actor, input),
    cancel: (actor, input) => cancelEvent(db, can, actor, input),
    deletePast: (actor, input) => deletePastEvent(db, can, actor, input),
    recordWatched: (media) => recordWatchedMedia(db, config, now, media),
    getWatchedExclusions: () => db.getWatchedExclusions(),
    saveWatchedExclusions: (urls) => saveWatchedExclusions(db, urls),
    getPosterSettings: () => db.getPosterSettings(),
    savePosterSettings: (posterSettings) => savePosterSettings(db, posterSettings),
    getPlaceholderSettings: () => db.getPlaceholderSettings(),
    savePlaceholderSettings: (placeholderSettings) => savePlaceholderSettings(db, placeholderSettings),
    setPlaceholderSkip: (actor, input) => setPlaceholderSkip(db, can, actor, input),
    getMinAdminRank: () => resolveMinAdminRank(db, config),
    getAdminRankSettings: () => buildAdminRankSettings(db, config),
    saveMinAdminRank: (input) => saveMinAdminRank(db, config, input),
    list: () => db.listCalendarEvents(),
    listAdmin: () => db.listAdminEvents(),
  };
}

async function createEvent(db, can, config, now, actor, input) {
  if (log.isLevelEnabled('trace')) {
    log.trace({ actor, input: short(input), raw: { actor, input } }, 'Начата проверка нового события');
  }
  const event = validateScheduledEvent(input, config, now());
  if (log.isLevelEnabled('trace')) {
    log.trace({ event: short(event), raw: event }, 'Событие прошло проверку данных');
  }
  checkPermission(can, actor, 'create', event);
  await checkUpcomingLimit(db, config, actor.username);
  const kinopoiskInfo = await fetchKinopoiskInfo(event.kpid, config.kinopoiskApiKey);
  const kinopoiskType = resolveKinopoiskType(event.kpid, kinopoiskInfo);
  const saved = await db.insertEvent({ ...event, createdBy: actor.username, kinopoiskType, kinopoiskInfo });
  log.info({ eventId: saved.id, createdBy: actor.username, startAt: saved.start_at }, 'Новое событие сохранено');
  return saved;
}

/**
 * Создаёт событие moovieapi, полученное через защищённый webhook.
 * @param {object} db RAM/БД интерфейс планировщика.
 * @param {object} config Настройки горизонта планирования и Кинопоиска.
 * @param {() => Date} now Источник текущего времени.
 * @param {object} input Данные события из webhook.
 * @param {Map<string, object | null> | null} [kinopoiskCache=null] Локальный кеш метаданных Кинопоиска на время одной пачки webhook.
 * @returns {Promise<object>} Сохранённая запись scheduled_events.
 * @throws {Error} Бросает fail('username_required', ...) или fail('invalid', ...) при ошибке валидации.
 */
async function createWebhookEvent(db, config, now, input, kinopoiskCache = null) {
  if (log.isLevelEnabled('trace')) {
    log.trace({ input: short(input), raw: input }, 'Начата проверка webhook-события');
  }
  const event = validateMoovieApiEvent(input, config, now());
  const kinopoiskInfo = await loadKinopoiskInfoCached(event.kpid, config.kinopoiskApiKey, kinopoiskCache);
  const kinopoiskType = resolveKinopoiskType(event.kpid, kinopoiskInfo);
  const poster = resolveMoovieApiPoster(event.kpid, kinopoiskInfo);
  const saved = await db.insertEvent({ ...event, poster, kinopoiskType, kinopoiskInfo });
  log.info({
    eventId: saved.id,
    createdBy: saved.created_by,
    scheduleGroupId: saved.schedule_group_id,
    startAt: saved.start_at,
  }, 'Webhook-событие moovieapi сохранено');
  return saved;
}

/**
 * Загружает метаданные Кинопоиска с переиспользованием результата в рамках одной webhook-пачки.
 * Почему так: при планировании сезона сериала все события имеют один kp_url; без кеша
 * пачка из 10–20 событий упирается в лимит запросов kinopoiskapiunofficial.tech.
 * @param {string | null} kpid Ссылка на Кинопоиск.
 * @param {string} apiKey Ключ Kinopoisk API Unofficial.
 * @param {Map<string, object | null> | null} cache Локальный кеш пачки либо null.
 * @returns {Promise<object | null>} Загруженные метаданные Кинопоиска либо null.
 */
async function loadKinopoiskInfoCached(kpid, apiKey, cache) {
  if (!kpid) return null;
  if (cache && cache.has(kpid)) return cache.get(kpid);
  const info = await fetchKinopoiskInfo(kpid, apiKey);
  if (cache) cache.set(kpid, info);
  return info;
}

/**
 * Выбирает фоновое изображение чипса для события moovieapi: сначала coverUrl из Kinopoisk API,
 * при его отсутствии — постер из Kinopoisk API или стандартный URL постера по ID Кинопоиска.
 * @param {string | null} kpid Ссылка на страницу фильма или сериала Кинопоиска.
 * @param {object | null} kinopoiskInfo Загруженные метаданные Kinopoisk API.
 * @returns {string | null} Безопасный HTTP(S) URL обложки/постера либо null.
 */
function resolveMoovieApiPoster(kpid, kinopoiskInfo) {
  const film = kinopoiskInfo?.film;
  const coverUrl = pickSafeHttpUrl(film?.coverUrl);
  if (coverUrl) return coverUrl;
  const apiPosterUrl = pickSafeHttpUrl(film?.posterUrlPreview) || pickSafeHttpUrl(film?.posterUrl);
  if (apiPosterUrl) return apiPosterUrl;
  return resolveEventPoster({ kpid, mediaType: null, mediaId: null });
}

/**
 * Возвращает нормализованный абсолютный HTTP(S) URL или null для пустых/небезопасных строк.
 * @param {*} rawUrl Кандидат на URL изображения.
 * @returns {string | null} Проверенный URL либо null.
 */
function pickSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || !parseMediaLink(trimmed)) return null;
  return trimmed;
}

async function updateEvent(db, can, config, now, actor, input) {
  log.trace({ actor, eventId: input?.id, version: input?.version, raw: input }, 'Начато изменение события');
  const existing = await findEditableEvent(db, input);
  const event = validateScheduledEvent({ ...existing, ...input }, config, now());
  checkPermission(can, actor, 'edit', { ...existing, ...event });
  const saved = await db.updateEvent({ ...event, id: existing.id, version: input.version });
  if (!saved) throw fail('conflict', 'Событие было изменено другим пользователем');
  log.info({ eventId: saved.id, version: saved.version }, 'Событие изменено');
  return saved;
}

/**
 * Отменяет запланированное событие безвозвратным удалением записи.
 * Отдельного статуса cancelled больше нет: пользователь нажимает «Отменить», и событие исчезает.
 * @param {object} db Интерфейс RAM/БД для поиска и удаления события.
 * @param {Function} can Проверяет права на отмену.
 * @param {object} actor Подтверждённая личность.
 * @param {{id: string, version: number}} input Идентификатор и версия события.
 * @returns {Promise<object>} Удалённая запись для broadcast.
 * @throws {Error} Бросает fail('invalid', ...), fail('not_found', ...), fail('locked', ...) или fail('conflict', ...).
 */
async function cancelEvent(db, can, actor, input) {
  log.trace({ actor, eventId: input?.id, version: input?.version, raw: input }, 'Начата отмена события');
  const existing = await findEditableEvent(db, input);
  checkPermission(can, actor, 'cancel', existing);
  const deleted = await db.deleteScheduledEvent(existing.id, input.version);
  if (!deleted) throw fail('conflict', 'Событие изменилось или уже выполняется');
  log.info({ eventId: deleted.id }, 'Запланированное событие отменено и удалено');
  return deleted;
}

/**
 * Удаляет запись окончательно для подтверждённого администратора, если событие уже не scheduled.
 * @param {object} db Интерфейс RAM/БД для поиска и удаления события.
 * @param {Function} can Проверяет существующую авторизацию и право playlistdelete.
 * @param {object} actor Подтверждённая личность из Socket.IO или внутренний admin actor.
 * @param {{id: string}} input Идентификатор удаляемого события.
 * @returns {Promise<object>} Удалённая запись для broadcast другим клиентам.
 * @throws {Error} Бросает fail('invalid', ...), fail('not_found', ...), fail('locked', ...) или fail('conflict', ...).
 */
async function deletePastEvent(db, can, actor, input) {
  checkPermission(can, actor, 'deletePast');
  if (typeof input?.id !== 'string' || input.id.length === 0) {
    throw fail('invalid', 'Нужен id события', { field: 'id', rule: 'id должен быть непустой строкой' });
  }

  const existing = await db.findEvent(input.id);
  if (!existing) throw fail('not_found', 'Событие не найдено', { eventId: input.id });
  if (existing.status === 'scheduled') {
    throw fail('locked', 'Запланированное событие нельзя удалить; сначала отмените его', {
      eventId: existing.id,
      status: existing.status,
    });
  }

  const deleted = await db.deletePastEvent(existing.id);
  if (!deleted) throw fail('conflict', 'Событие изменилось или уже удалено');
  log.info({ eventId: deleted.id, deletedStatus: deleted.status }, 'Событие удалено администратором');
  return deleted;
}

async function findEditableEvent(db, input) {
  if (!input?.id || !Number.isInteger(input.version)) throw fail('invalid', 'Нужны id и version события', { fields: { id: input?.id, version: input?.version }, rule: 'id обязателен, version должен быть целым числом' });
  const event = await db.findEvent(input.id);
  if (!event) throw fail('not_found', 'Событие не найдено', { eventId: input.id });
  if (event.status === 'watched') throw fail('locked', 'Запись о просмотре нельзя изменить или отменить', { eventId: event.id, receivedStatus: event.status });
  if (event.status !== 'scheduled') throw fail('locked', 'Можно менять только запланированное событие', { eventId: event.id, receivedStatus: event.status, rule: 'status должен быть scheduled' });
  log.trace({ eventId: event.id, status: event.status, version: event.version, raw: event }, 'Найдено редактируемое событие');
  return event;
}

// Конвейер записи просмотра: buildMediaUrl → isUrlExcluded → findUnfinishedWatchedEvent (дубль) →
// parseWatchedTitle → fetchKinopoiskInfo → buildWatchedEvent → db.insertEvent (БД + RAM).
/**
 * Создаёт запись просмотра (status = 'watched') для нового медиа комнаты.
 * @param {object} db RAM-состояние планировщика с write-through в PostgreSQL.
 * @param {object} config Настройки приложения, включая kinopoiskApiKey.
 * @param {() => Date} now Источник текущего времени.
 * @param {{title: string, type: string, id: string, seconds: number, uid: number | null, queueby: string}} media Описание медиа из changeMedia.
 * @returns {Promise<object | null>} Сохранённая запись либо null, если медиа исключено или уже записано.
 * @throws {Error} Передаёт ошибку INSERT или неинициализированного RAM-состояния.
 */
async function recordWatchedMedia(db, config, now, media) {
  if (!media?.type || !media?.id) {
    log.warn({}, 'Запись просмотра пропущена: нет type/id медиа');
    return null;
  }
  const mediaUrl = buildMediaUrl(media.type, media.id);
  if (isUrlExcluded(mediaUrl, db.getWatchedExclusions())) {
    log.info({ mediaUrl }, 'Запись просмотра пропущена: URL в списке исключений');
    return null;
  }
  // При каждом (пере)входе в комнату CyTube повторно шлёт changeMedia для текущего медиа.
  // Без этой проверки каждый reconnect создавал бы дубль записи просмотра.
  const duplicate = db.findUnfinishedWatchedEvent(media.type, media.id);
  if (duplicate) {
    log.debug({ eventId: duplicate.id, mediaUrl }, 'Запись просмотра пропущена: медиа уже записано и ещё идёт');
    return null;
  }
  const titleInfo = parseWatchedTitle(media.title, media.queueby);
  const kinopoiskInfo = await fetchKinopoiskInfo(titleInfo.kpid, config.kinopoiskApiKey);
  const event = buildWatchedEvent(media, mediaUrl, titleInfo, now(), kinopoiskInfo);
  const saved = await db.insertEvent(event);
  log.info({ eventId: saved.id, mediaUrl, createdBy: saved.created_by, kpid: saved.kpid }, 'Записан просмотр медиа');
  return saved;
}

// Обратное преобразование type/id CyTube в URL. Для типов, где CyTube хранит в id сам URL
// (fi, cm, hl, rt и т. п.), берём id как есть. Неизвестный тип даёт "type:id": media_url NOT NULL,
// а без значения запись упала бы на CHECK, и просмотр потерялся бы.
/**
 * Восстанавливает URL медиа по type/id CyTube.
 * @param {string} type Тип медиа CyTube.
 * @param {string} id Идентификатор медиа CyTube.
 * @returns {string} URL медиа или "type:id" для неизвестных типов.
 */
function buildMediaUrl(type, id) {
  const urlBuilders = {
    yt: () => `https://www.youtube.com/watch?v=${id}`,
    yp: () => `https://www.youtube.com/playlist?list=${id}`,
    vi: () => `https://vimeo.com/${id}`,
    dm: () => `https://www.dailymotion.com/video/${id}`,
    tw: () => `https://www.twitch.tv/${id}`,
    tv: () => `https://www.twitch.tv/videos/${id.replace(/^v/, '')}`,
    tc: () => `https://clips.twitch.tv/${id}`,
    gd: () => `https://docs.google.com/file/d/${id}`,
    sb: () => `https://streamable.com/${id}`,
    im: () => `https://imgur.com/a/${id}`,
  };
  if (urlBuilders[type]) return urlBuilders[type]();
  if (/^https?:\/\//i.test(id)) return id;
  return `${type}:${id}`;
}

/**
 * Проверяет, совпадает ли URL с элементом списка исключений или содержит его.
 * @param {string} mediaUrl URL медиа.
 * @param {Array<string>} exclusions Список URL-исключений.
 * @returns {boolean} true, если запись просмотра делать не нужно.
 */
function isUrlExcluded(mediaUrl, exclusions) {
  return exclusions.some((exclusion) => exclusion.length > 0 && mediaUrl.includes(exclusion));
}

/**
 * Извлекает из title ссылку Кинопоиска и автора, возвращая очищенное от них название видео.
 * Ссылка КП удаляется первой, чтобы хвост "by Ник" распознавался независимо от порядка ссылки и ника.
 * Автор: 1) ник после "by " в конце title, 2) queueby из локального зеркала плейлиста, 3) ''.
 * Ограничение: название, оканчивающееся на " by Слово" (например, "Stand by Me"), даст ник "Me".
 * @param {string} title Название медиа из changeMedia.
 * @param {string} queueby Ник добавившего элемент из локального плейлиста.
 * @returns {{cleanTitle: string, kpid: string | null, createdBy: string}} Очищенное название, полный URL Кинопоиска (или null) и автор.
 */
function parseWatchedTitle(title, queueby) {
  const text = typeof title === 'string' ? title : '';
  const kinopoiskMatch = text.match(KINOPOISK_URL_PATTERN);
  const withoutKinopoisk = kinopoiskMatch ? text.replace(KINOPOISK_URL_PATTERN, ' ') : text;
  const authorMatch = withoutKinopoisk.match(TITLE_AUTHOR_PATTERN);
  const withoutAuthor = authorMatch
    ? withoutKinopoisk.slice(0, authorMatch.index)
    : withoutKinopoisk;
  const cleanTitle = withoutAuthor.replace(/\s+/g, ' ').trim();
  return {
    cleanTitle,
    kpid: kinopoiskMatch ? kinopoiskMatch[0] : null,
    createdBy: authorMatch?.[1] || queueby || '',
  };
}

/**
 * Формирует URL постера без внешних API-ключей по приоритету: Кинопоиск (kpid) → YouTube (media_type === 'yt').
 * @param {{kpid?: string | null, mediaType?: string | null, mediaId?: string | null}} source Поля события.
 * @returns {string | null} URL изображения постера либо null.
 */
function resolveEventPoster({ kpid, mediaType, mediaId }) {
  const parsedKinopoisk = parseKinopoiskUrl(kpid);
  if (parsedKinopoisk) {
    return `https://kinopoiskapiunofficial.tech/images/posters/kp_small/${parsedKinopoisk.id}.jpg`;
  }
  if (mediaType === 'yt' && typeof mediaId === 'string' && YOUTUBE_ID_PATTERN.test(mediaId)) {
    return `https://i.ytimg.com/vi/${mediaId}/mqdefault.jpg`;
  }
  return null;
}

/**
 * Формирует поля записи просмотра для insertEvent.
 * @param {{title: string, type: string, id: string, seconds: number}} media Описание медиа.
 * @param {string} mediaUrl Восстановленный URL медиа.
 * @param {{cleanTitle: string, kpid: string | null, createdBy: string}} titleInfo Результат разбора и очистки title.
 * @param {Date} currentTime Текущее время (start_at).
 * @param {object | null} [kinopoiskInfo=null] Полные метаданные видео из Kinopoisk API.
 * @returns {object} Поля события со status = 'watched'.
 */
function buildWatchedEvent(media, mediaUrl, titleInfo, currentTime, kinopoiskInfo = null) {
  const title = titleInfo.cleanTitle || mediaUrl;
  return {
    kind: 'media',
    status: 'watched',
    title,
    mediaUrl,
    mediaType: media.type,
    mediaId: media.id,
    commandId: null,
    commandQuery: null,
    startAt: currentTime,
    endAt: new Date(currentTime.getTime() + media.seconds * 1000),
    skipCurrent: false,
    createdBy: titleInfo.createdBy,
    kpid: titleInfo.kpid,
    poster: resolveEventPoster({ kpid: titleInfo.kpid, mediaType: media.type, mediaId: media.id }),
    kinopoiskType: resolveKinopoiskType(titleInfo.kpid, kinopoiskInfo),
    kinopoiskInfo,
  };
}

/**
 * Проверяет и сохраняет список URL-исключений автозаписи просмотров.
 * Строки обрезаются по краям, пустые и повторы удаляются.
 * @param {object} db RAM-состояние планировщика с методом saveWatchedExclusions.
 * @param {*} urls Список из запроса администратора.
 * @returns {Promise<Array<string>>} Сохранённый нормализованный список.
 * @throws {Error} Бросает fail('invalid', ...), если это не массив строк, элементов больше MAX_WATCHED_EXCLUSIONS или строка длиннее MAX_EXCLUSION_LENGTH.
 */
async function saveWatchedExclusions(db, urls) {
  const normalizedUrls = validateExclusionList(urls);
  const saved = await db.saveWatchedExclusions(normalizedUrls);
  log.info({ count: saved.length }, 'Список URL-исключений просмотров сохранён');
  return saved;
}

/**
 * Нормализует список URL-исключений.
 * @param {*} urls Список из запроса.
 * @returns {Array<string>} Обрезанные непустые уникальные строки.
 * @throws {Error} Бросает fail('invalid', ...) при неверном формате или превышении лимитов.
 */
function validateExclusionList(urls) {
  if (!Array.isArray(urls) || urls.some((url) => typeof url !== 'string')) {
    throw fail('invalid', 'Список исключений должен быть массивом строк', { field: 'urls' });
  }
  const normalizedUrls = [...new Set(urls.map((url) => url.trim()).filter((url) => url.length > 0))];
  if (normalizedUrls.length > MAX_WATCHED_EXCLUSIONS) {
    throw fail('invalid', `Не более ${MAX_WATCHED_EXCLUSIONS} исключений`, { field: 'urls', count: normalizedUrls.length });
  }
  if (normalizedUrls.some((url) => url.length > MAX_EXCLUSION_LENGTH)) {
    throw fail('invalid', `Длина исключения не более ${MAX_EXCLUSION_LENGTH} символов`, { field: 'urls' });
  }
  return normalizedUrls;
}

/**
 * Проверяет и сохраняет флаги отображения постер-фона в календаре.
 * @param {object} db RAM-состояние планировщика с методом savePosterSettings.
 * @param {*} input Объект с булевыми полями showChipPosters и showDialogPosters.
 * @returns {Promise<{showChipPosters: boolean, showDialogPosters: boolean}>} Сохранённые настройки.
 * @throws {Error} Бросает fail('invalid', ...), если флаги отсутствуют или не булевы.
 */
async function savePosterSettings(db, input) {
  const normalized = validatePosterSettings(input);
  const saved = await db.savePosterSettings(normalized);
  log.info(saved, 'Настройки постер-фона календаря сохранены');
  return saved;
}

/**
 * Проверяет булевы флаги настроек постер-фона календаря.
 * @param {*} input Входное тело запроса администратора.
 * @returns {{showChipPosters: boolean, showDialogPosters: boolean}} Проверенные настройки.
 * @throws {Error} Бросает fail('invalid', ...) при неверных типах полей.
 */
function validatePosterSettings(input) {
  if (!input || typeof input !== 'object'
    || typeof input.showChipPosters !== 'boolean'
    || typeof input.showDialogPosters !== 'boolean') {
    throw fail('invalid', 'Нужны булевы поля showChipPosters и showDialogPosters', { field: 'posterSettings' });
  }
  return {
    showChipPosters: input.showChipPosters,
    showDialogPosters: input.showDialogPosters,
  };
}

/**
 * Проверяет и сохраняет настройки автоскипа прикреплённых видео-заглушек канала.
 * @param {object} db RAM-состояние планировщика с методом savePlaceholderSettings.
 * @param {*} input Объект с булевым skipPlaceholder и списком ссылок placeholderUrls (или строкой через запятую).
 * @returns {Promise<{skipPlaceholder: boolean, placeholderUrls: Array<string>}>} Сохранённые настройки.
 * @throws {Error} Бросает fail('invalid', ...) при неверном типе полей или некорректных ссылках.
 */
async function savePlaceholderSettings(db, input) {
  const normalized = validatePlaceholderSettings(input);
  const saved = await db.savePlaceholderSettings(normalized);
  log.info({
    skipPlaceholder: saved.skipPlaceholder,
    count: saved.placeholderUrls.length,
    placeholderUrls: short(saved.placeholderUrls),
  }, 'Настройки автоскипа видео-заглушки сохранены');
  return saved;
}

/**
 * Переключает флаг автоскипа видео-заглушки по запросу подтверждённого модератора комнаты,
 * не изменяя сохранённый список ссылок видео-заглушки.
 * @param {object} db RAM-состояние планировщика с методами чтения и сохранения настроек заглушки.
 * @param {Function} can Фасад проверки прав пользователя.
 * @param {object} actor Подтверждённая личность из Socket.IO или внутренний admin actor.
 * @param {{skipPlaceholder?: boolean}} input Новое булево состояние переключателя.
 * @returns {Promise<{skipPlaceholder: boolean, placeholderUrls: Array<string>}>} Сохранённые настройки видео-заглушки.
 * @throws {Error} Бросает fail('not_authorized' | 'forbidden' | 'invalid', ...) при отказе прав или неверных данных.
 */
async function setPlaceholderSkip(db, can, actor, input) {
  checkPermission(can, actor, 'togglePlaceholderSkip');
  if (!input || typeof input.skipPlaceholder !== 'boolean') {
    throw fail('invalid', 'Нужно булево поле skipPlaceholder', { field: 'skipPlaceholder' });
  }
  const current = db.getPlaceholderSettings();
  const saved = await savePlaceholderSettings(db, {
    skipPlaceholder: input.skipPlaceholder,
    placeholderUrls: current.placeholderUrls,
  });
  log.info(
    { username: actor?.username, skipPlaceholder: saved.skipPlaceholder },
    'Модератор переключил автоскип видео-заглушки',
  );
  return saved;
}

/**
 * Проверяет переключатель и массив ссылок видео-заглушки канала.
 * Пустой список допускается только при выключенном автоскипе, чтобы можно было очистить поле;
 * при включённом автоскипе требуется хотя бы один валидный абсолютный HTTP(S) URL.
 * @param {*} input Входное тело запроса администратора.
 * @returns {{skipPlaceholder: boolean, placeholderUrls: Array<string>}} Проверенные настройки видео-заглушки.
 * @throws {Error} Бросает fail('invalid', ...) при отсутствии полей, превышении лимитов или неверном URL.
 */
function validatePlaceholderSettings(input) {
  if (!input || typeof input !== 'object' || typeof input.skipPlaceholder !== 'boolean') {
    throw fail('invalid', 'Нужны булево поле skipPlaceholder и массив строк placeholderUrls', {
      field: 'placeholderSettings',
    });
  }
  const rawUrls = extractPlaceholderUrlItems(input);
  const placeholderUrls = [...new Set(rawUrls.map((url) => url.trim()).filter((url) => url.length > 0))];
  if (placeholderUrls.length > MAX_PLACEHOLDER_URLS) {
    throw fail('invalid', `Не более ${MAX_PLACEHOLDER_URLS} ссылок видео-заглушки`, {
      field: 'placeholderUrls',
      count: placeholderUrls.length,
    });
  }
  if (placeholderUrls.length === 0) {
    if (input.skipPlaceholder) {
      throw fail('invalid', 'Укажите хотя бы одну ссылку видео-заглушки, чтобы включить автоскип', {
        field: 'placeholderUrls',
      });
    }
    return { skipPlaceholder: false, placeholderUrls: [] };
  }
  for (const placeholderUrl of placeholderUrls) {
    if (placeholderUrl.length > MAX_EXCLUSION_LENGTH) {
      throw fail('invalid', `Длина ссылки видео-заглушки не более ${MAX_EXCLUSION_LENGTH} символов`, {
        field: 'placeholderUrls',
        received: short(placeholderUrl),
      });
    }
    if (!parseMediaLink(placeholderUrl)) {
      throw fail('invalid', 'Укажите корректные абсолютные ссылки HTTP или HTTPS для видео-заглушки', {
        field: 'placeholderUrls',
        received: short(placeholderUrl),
      });
    }
  }
  return {
    skipPlaceholder: input.skipPlaceholder,
    placeholderUrls,
  };
}

/**
 * Извлекает список сырых строк URL видео-заглушки из массива placeholderUrls или строки через запятую.
 * @param {object} input Входной объект настроек видео-заглушки.
 * @returns {Array<string>} Массив строковых элементов до обрезки и фильтрации пустых значений.
 * @throws {Error} Бросает fail('invalid', ...), если ссылки не переданы ни массивом строк, ни строкой.
 */
function extractPlaceholderUrlItems(input) {
  if (Array.isArray(input.placeholderUrls)) {
    if (input.placeholderUrls.some((url) => typeof url !== 'string')) {
      throw fail('invalid', 'Поле placeholderUrls должно быть массивом строк', {
        field: 'placeholderUrls',
      });
    }
    return input.placeholderUrls;
  }
  if (typeof input.placeholderUrls === 'string') {
    return input.placeholderUrls.split(',');
  }
  if (typeof input.placeholderUrl === 'string') {
    return input.placeholderUrl.split(',');
  }
  throw fail('invalid', 'Нужны булево поле skipPlaceholder и массив строк placeholderUrls', {
    field: 'placeholderSettings',
  });
}

/**
 * Определяет значение min_admin_rank из .env либо стандартный порог 3.
 * @param {object} config Конфигурация приложения.
 * @returns {number} Порог ранга из .env или 3 по умолчанию.
 */
function resolveEnvMinAdminRank(config) {
  return typeof config?.minAdminRank === 'number' && Number.isFinite(config.minAdminRank)
    ? config.minAdminRank
    : DEFAULT_MIN_ADMIN_RANK;
}

/**
 * Вычисляет эффективное значение min_admin_rank: приоритет у значения в БД (Supabase settings), иначе .env.
 * @param {object} db RAM-состояние планировщика.
 * @param {object} config Конфигурация приложения.
 * @returns {number} Действующий минимальный ранг для кнопки «Админ».
 */
function resolveMinAdminRank(db, config) {
  const dbValue = db.getMinAdminRank ? db.getMinAdminRank() : null;
  if (typeof dbValue === 'number' && Number.isFinite(dbValue)) return dbValue;
  return resolveEnvMinAdminRank(config);
}

/**
 * Формирует полные метаданные настройки min_admin_rank для админки (действующее значение, источник и дефолт из .env).
 * @param {object} db RAM-состояние планировщика.
 * @param {object} config Конфигурация приложения.
 * @returns {{minAdminRank: number, source: 'database' | 'env', envMinAdminRank: number}} Текущие параметры ранга.
 */
function buildAdminRankSettings(db, config) {
  const envMinAdminRank = resolveEnvMinAdminRank(config);
  const dbValue = db.getMinAdminRank ? db.getMinAdminRank() : null;
  const hasDbOverride = typeof dbValue === 'number' && Number.isFinite(dbValue);
  return {
    minAdminRank: hasDbOverride ? dbValue : envMinAdminRank,
    source: hasDbOverride ? 'database' : 'env',
    envMinAdminRank,
  };
}

/**
 * Проверяет и сохраняет min_admin_rank в таблицу settings и RAM-кеш планировщика.
 * @param {object} db RAM-состояние планировщика с методом saveMinAdminRank.
 * @param {object} config Конфигурация приложения.
 * @param {*} input Тело запроса администратора ({minAdminRank} или {min_admin_rank} или число).
 * @returns {Promise<{minAdminRank: number, source: 'database', envMinAdminRank: number}>} Сохранённые настройки ранга.
 * @throws {Error} Бросает fail('invalid', ...) при некорректном числе или выходе за пределы диапазона.
 */
async function saveMinAdminRank(db, config, input) {
  const rawRank = typeof input === 'number' || typeof input === 'string'
    ? input
    : (input?.minAdminRank !== undefined ? input.minAdminRank : input?.min_admin_rank);
  const parsed = typeof rawRank === 'string' && rawRank.trim() !== ''
    ? Number(rawRank.trim())
    : (typeof rawRank === 'number' ? rawRank : NaN);
  if (!Number.isFinite(parsed) || parsed < MIN_ALLOWED_ADMIN_RANK || parsed > MAX_ALLOWED_ADMIN_RANK) {
    throw fail(
      'invalid',
      `Поле min_admin_rank должно быть числом от ${MIN_ALLOWED_ADMIN_RANK} до ${MAX_ALLOWED_ADMIN_RANK}`,
      { field: 'minAdminRank' },
    );
  }
  const saved = await db.saveMinAdminRank(parsed);
  log.info({ minAdminRank: saved }, 'Настройка min_admin_rank сохранена');
  return {
    minAdminRank: saved,
    source: 'database',
    envMinAdminRank: resolveEnvMinAdminRank(config),
  };
}

/**
 * Выбирает проверку полей по типу события (медиа или команда боту в PM).
 * @param {object} input Входные поля события.
 * @param {object} config Настройки планировщика и целевого медиабота.
 * @param {Date} currentTime Текущее время для проверок расписания.
 * @returns {object} Проверенные поля для базы данных.
 * @throws {Error} Бросает fail('invalid', ...) при неверных полях или ненастроенном медиаботе.
 */
function validateScheduledEvent(input, config, currentTime) {
  const kind = input?.kind || 'media';
  if (kind === 'media') return validateMediaEvent(input, config, currentTime);
  if (kind === 'command') return validateCommandEvent(input, config, currentTime);
  if (kind === 'moovieapi') return validateMoovieApiUpdate(input, config, currentTime);
  throw fail('invalid', 'Неподдерживаемый тип события', { field: 'kind', received: kind });
}

/**
 * Валидирует редактирование запланированного события moovieapi из полного календаря.
 * Сохраняет существующий poster и kpid, позволяя менять название, ссылку на резку, время и skip_current.
 * @param {object} input Объединённые поля существующего события и правки пользователя.
 * @param {object} config Настройки горизонта планирования.
 * @param {Date} currentTime Текущее время для проверок расписания.
 * @returns {object} Проверенные поля для updateEvent.
 * @throws {Error} Бросает fail('invalid', ...) при некорректных полях.
 */
function validateMoovieApiUpdate(input, config, currentTime) {
  const title = validateTitle(input?.title);
  const rezkaUrl = validateHttpUrlField(input?.rezka_url, 'rezka_url', true);
  const time = validateTime(input, config, currentTime);
  const kpid = normalizeKpid(input?.kpid || input?.kp_url);
  return {
    kind: 'moovieapi',
    title,
    mediaUrl: null,
    mediaType: null,
    mediaId: null,
    commandId: null,
    commandQuery: null,
    rezkaUrl,
    ...time,
    skipCurrent: input?.skip_current === true,
    kpid,
    poster: pickSafeHttpUrl(input?.poster) || resolveEventPoster({ kpid, mediaType: null, mediaId: null }),
  };
}

/**
 * Валидирует поля медиа-события и преобразует ссылку в CyTube type/id.
 * @param {object} input Входные поля события.
 * @param {object} config Настройки горизонта планирования.
 * @param {Date} currentTime Текущее время для проверок расписания.
 * @returns {object} Проверенные поля для базы данных.
 * @throws {Error} Бросает fail('invalid', ...) при неверном названии, URL или времени.
 */
function validateMediaEvent(input, config, currentTime) {
  if (log.isLevelEnabled('trace')) {
    log.trace({ input: short(input), raw: input }, 'Проверка полей медиа-события');
  }
  const title = validateTitle(input?.title);
  const media = validateMediaUrl(input?.media_url);
  const time = validateTime(input, config, currentTime);
  const kpid = normalizeKpid(input?.kpid);
  const event = {
    kind: 'media',
    title,
    mediaUrl: media.url,
    mediaType: media.type,
    mediaId: media.id,
    commandId: null,
    commandQuery: null,
    ...time,
    skipCurrent: Boolean(input?.skip_current),
    kpid,
    poster: resolveEventPoster({ kpid, mediaType: media.type, mediaId: media.id }),
  };
  if (log.isLevelEnabled('trace')) {
    log.trace({ event: short(event), raw: event }, 'Нормализованы поля медиа-события');
  }
  return event;
}

/**
 * Подготавливает поля события-команды, сохраняя текст PM-сообщения без изменений.
 * @param {object} input Входные поля события.
 * @param {object} config Настройки целевого медиабота и горизонта планирования.
 * @param {Date} currentTime Текущее время для проверок расписания.
 * @returns {object} Проверенные поля события-команды для базы данных.
 * @throws {Error} Бросает fail('invalid', ...) при пустом тексте команды, ненастроенном боте или неверном времени.
 */
function validateCommandEvent(input, config, currentTime) {
  if (!config.mediabotName) {
    throw fail('invalid', 'Целевой медиабот не задан в настройках сервера (mediabot_name)', { field: 'mediabot_name' });
  }
  const title = validateTitle(input?.title);
  if (typeof input?.command_query !== 'string' || input.command_query.length === 0) {
    throw fail('invalid', 'Введите текст команды для бота', { field: 'command_query' });
  }
  const time = validateTime(input, config, currentTime);
  const kpid = normalizeKpid(input?.kpid);
  return {
    kind: 'command',
    title,
    mediaUrl: null,
    mediaType: null,
    mediaId: null,
    commandId: 'pm',
    commandQuery: input.command_query,
    ...time,
    skipCurrent: Boolean(input?.skip_current),
    kpid,
    poster: resolveEventPoster({ kpid, mediaType: null, mediaId: null }),
  };
}

/**
 * Нормализует необязательное поле kpid (ссылка на Кинопоиск).
 * @param {*} rawKpid Входное значение kpid.
 * @returns {string | null} Обрезанная непустая строка либо null.
 */
function normalizeKpid(rawKpid) {
  if (typeof rawKpid !== 'string') return null;
  const trimmed = rawKpid.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validateTitle(title) {
  if (typeof title !== 'string') throw fail('invalid', 'Нужно название события', { field: 'title', received: title, rule: 'значение должно быть строкой' });
  const normalized = title.trim();
  if (!normalized || normalized.length > 200) throw fail('invalid', 'Название должно содержать от 1 до 200 символов', { field: 'title', received: title, normalized, length: normalized.length, rule: 'от 1 до 200 символов после trim' });
  return normalized;
}

/**
 * Проверяет безопасный HTTP(S) URL и получает CyTube type/id.
 * @param {*} rawUrl URL из формы или API.
 * @returns {{type: string, id: string, url: string}} Ссылка для хранения и очередь CyTube.
 * @throws {Error} Бросает fail('invalid', ...) для пустых, относительных или небезопасных URL.
 */
function validateMediaUrl(rawUrl) {
  const media = parseMediaLink(rawUrl);
  if (!media) {
    throw fail('invalid', 'Укажите абсолютную ссылку HTTP или HTTPS', {
      field: 'media_url',
      received: rawUrl,
      rule: 'абсолютный URL со схемой http: или https:',
    });
  }
  return { ...media, url: rawUrl.trim() };
}

/**
 * Валидирует поля события moovieapi из webhook.
 * @param {object} input Входные поля webhook-события.
 * @param {object} config Настройки горизонта планирования.
 * @param {Date} currentTime Текущее время для проверок расписания.
 * @returns {object} Проверенные поля события для записи в БД.
 * @throws {Error} Бросает fail('username_required', ...) или fail('invalid', ...).
 */
function validateMoovieApiEvent(input, config, currentTime) {
  const createdBy = validateUsername(input?.created_by);
  const title = validateTitle(input?.title);
  const rezkaUrl = validateHttpUrlField(input?.rezka_url, 'rezka_url', true);
  const kpUrl = validateHttpUrlField(input?.kp_url, 'kp_url', false);
  const mediaSpec = validateMediaSpec(input);
  const scheduleGroupId = validateScheduleGroupId(input?.schedule_group_id);
  const time = validateTime(input, config, currentTime);

  return {
    kind: 'moovieapi',
    title,
    rezkaUrl,
    kpUrl,
    kpid: kpUrl,
    mediaSpec,
    scheduleGroupId,
    createdBy,
    ...time,
    skipCurrent: input?.skip_current === true,
  };
}

/**
 * Проверяет наличие непустого имени пользователя; анонимные события отклоняются.
 * @param {*} rawUsername Имя автора события.
 * @returns {string} Нормализованное имя пользователя.
 * @throws {Error} Бросает fail('username_required', 'Имя пользователя не найдено') для пустого имени.
 */
function validateUsername(rawUsername) {
  const normalized = typeof rawUsername === 'string' ? rawUsername.trim() : '';
  if (!normalized || normalized.length > 100) {
    throw fail('username_required', 'Имя пользователя не найдено', {
      field: 'created_by',
      rule: 'непустая строка до 100 символов',
    });
  }
  return normalized;
}

/**
 * Проверяет абсолютный HTTP(S) URL для полей rezka_url и kp_url.
 * @param {*} rawUrl Исходное значение ссылки.
 * @param {string} fieldName Имя проверяемого поля.
 * @param {boolean} isRequired Признак обязательности поля.
 * @returns {string | null} Проверенный URL или null для необязательного пустого поля.
 * @throws {Error} Бросает fail('invalid', ...) при некорректной ссылке.
 */
function validateHttpUrlField(rawUrl, fieldName, isRequired) {
  if (rawUrl === undefined || rawUrl === null || rawUrl === '') {
    if (!isRequired) return null;
    throw fail('invalid', `Нужна корректная ссылка ${fieldName}`, { field: fieldName });
  }
  if (!parseMediaLink(rawUrl)) {
    throw fail('invalid', `Поле ${fieldName} должно быть абсолютным HTTP(S) URL`, {
      field: fieldName,
      received: short(rawUrl),
    });
  }
  return rawUrl.trim();
}

/**
 * Проверяет спецификацию озвучек и серий для отложенного POST /api/media/resolve.
 * @param {object} input Входные поля webhook-события.
 * @returns {{translators: Array<string | number>, items: Array<object> | null}} Нормализованная спецификация.
 * @throws {Error} Бросает fail('invalid', ...) при некорректных озвучках или сериях.
 */
function validateMediaSpec(input) {
  const rawTranslators = input?.translators ?? input?.media_spec?.translators ?? [];
  if (!Array.isArray(rawTranslators) || rawTranslators.length > 50) {
    throw fail('invalid', 'Некорректный список озвучек', { field: 'translators' });
  }
  const translators = rawTranslators.map(normalizeTranslatorKey);
  const rawItems = input?.items ?? input?.media_spec?.items ?? null;
  const items = rawItems === null ? null : validateSeriesItems(rawItems);
  return { translators, items };
}

/**
 * Проверяет один ключ или маску озвучки.
 * @param {*} entry Элемент массива translators.
 * @returns {string | number} Проверенный идентификатор озвучки.
 * @throws {Error} Бросает fail('invalid', ...) для пустого или неподдерживаемого значения.
 */
function normalizeTranslatorKey(entry) {
  if (typeof entry === 'number' && Number.isInteger(entry)) return entry;
  if (typeof entry === 'string' && entry.trim().length > 0 && entry.trim().length <= 100) {
    return entry.trim();
  }
  throw fail('invalid', 'Некорректный ключ озвучки', { field: 'translators' });
}

/**
 * Проверяет массив элементов сериала для resolve.
 * @param {*} rawItems Массив сезонов и серий.
 * @returns {Array<object>} Проверенный список элементов сериала.
 * @throws {Error} Бросает fail('invalid', ...) при неверной структуре.
 */
function validateSeriesItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 500) {
    throw fail('invalid', 'Некорректный список серий сериала', { field: 'items' });
  }
  return rawItems.map(normalizeSeriesItem);
}

/**
 * Проверяет один элемент сериала (сезон, серия или список серий).
 * @param {*} item Объект сезона/серии.
 * @returns {object} Нормализованный объект элемента.
 * @throws {Error} Бросает fail('invalid', ...) при некорректных номерах сезона или серии.
 */
function normalizeSeriesItem(item) {
  const season = Number(item?.season);
  if (!Number.isInteger(season) || season <= 0) {
    throw fail('invalid', 'Некорректный номер сезона в items', { field: 'items.season' });
  }
  const normalized = { season };
  if (item?.episode !== undefined) {
    const episode = Number(item.episode);
    if (!Number.isInteger(episode) || episode <= 0) {
      throw fail('invalid', 'Некорректный номер серии в items', { field: 'items.episode' });
    }
    normalized.episode = episode;
  }
  if (Array.isArray(item?.episodes) && item.episodes.length > 0) {
    normalized.episodes = item.episodes.map(normalizeEpisodeNumber);
  }
  if (Array.isArray(item?.translators) && item.translators.length > 0) {
    normalized.translators = item.translators.map(normalizeTranslatorKey);
  }
  return normalized;
}

/**
 * Проверяет один номер серии в массиве episodes.
 * @param {*} rawEpisode Номер серии.
 * @returns {number} Положительное целое число.
 * @throws {Error} Бросает fail('invalid', ...) при некорректном номере.
 */
function normalizeEpisodeNumber(rawEpisode) {
  const episode = Number(rawEpisode);
  if (!Number.isInteger(episode) || episode <= 0) {
    throw fail('invalid', 'Некорректный номер серии в items.episodes', { field: 'items.episodes' });
  }
  return episode;
}

/**
 * Проверяет необязательный общий идентификатор группы запланированных событий.
 * @param {*} rawGroupId Идентификатор группы.
 * @returns {string | null} Проверенная строка или null.
 * @throws {Error} Бросает fail('invalid', ...) при слишком длинном значении.
 */
function validateScheduleGroupId(rawGroupId) {
  if (rawGroupId === undefined || rawGroupId === null || rawGroupId === '') return null;
  if (typeof rawGroupId !== 'string' || rawGroupId.trim().length > 100) {
    throw fail('invalid', 'Некорректный schedule_group_id', { field: 'schedule_group_id' });
  }
  return rawGroupId.trim();
}

function validateTime(input, config, currentTime) {
  const startAt = new Date(input?.start_at);
  const endAt = new Date(input?.end_at);
  if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) throw fail('invalid', 'Неверное время события', { fields: { start_at: input?.start_at, end_at: input?.end_at }, rule: 'start_at и end_at должны быть корректными датами' });
  const misfireGraceMs = Number.isFinite(config?.misfireGraceSec) ? config.misfireGraceSec * 1000 : IMMEDIATE_START_GRACE_MS;
  const minStartMs = currentTime.getTime() - Math.min(IMMEDIATE_START_GRACE_MS, misfireGraceMs);
  if (startAt.getTime() < minStartMs) {
    throw fail('invalid', 'Начало не может быть в прошлом', {
      field: 'start_at',
      received: input?.start_at,
      minimum: new Date(minStartMs).toISOString(),
      rule: 'начало не раньше текущего времени с допуском текущей минуты',
    });
  }
  if (startAt.getTime() > currentTime.getTime() + config.maxFutureDays * 86_400_000) throw fail('invalid', 'Событие слишком далеко в будущем', { field: 'start_at', received: input?.start_at, maximum: new Date(currentTime.getTime() + config.maxFutureDays * 86_400_000).toISOString(), maxFutureDays: config.maxFutureDays, rule: 'событие должно быть в пределах MAX_FUTURE_DAYS' });
  if (endAt <= startAt || endAt.getTime() - startAt.getTime() > 86_400_000) throw fail('invalid', 'Длительность должна быть от 1 мс до 24 часов', { fields: { start_at: input?.start_at, end_at: input?.end_at }, durationMs: endAt.getTime() - startAt.getTime(), rule: 'end_at позже start_at, длительность не более 24 часов' });
  log.debug({ startAt, endAt, durationMs: endAt.getTime() - startAt.getTime() }, 'Временные поля события прошли проверку');
  return { startAt, endAt };
}

async function checkUpcomingLimit(db, config, username) {
  const count = await db.countUpcomingEvents(username);
  log.debug({ username, count, limit: config.maxUpcomingPerUser }, 'Проверка лимита будущих событий');
  if (count >= config.maxUpcomingPerUser) throw fail('limit_exceeded', 'Достигнут лимит будущих событий', { username, count, limit: config.maxUpcomingPerUser, rule: 'количество будущих событий меньше MAX_UPCOMING_PER_USER' });
}

function checkPermission(can, actor, action, event = null) {
  const verdict = can(actor, action, event);
  log.trace({ actor, action, verdict, raw: { actor, action, event } }, 'Проверены права на изменение расписания');
  if (!verdict.ok) throw fail(verdict.code, verdict.message);
}

function fail(code, message, details = {}) {
  log.warn({ code, message }, 'Операция с событием отклонена');
  if (log.isLevelEnabled('trace')) {
    log.trace({ code, message, ...details, raw: details }, 'Подробности отклонённого события');
  }
  const error = new Error(message);
  error.code = code;
  return error;
}

export { createEvents };
