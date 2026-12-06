// src/scheduler/events.js — валидация и изменения медиа-событий и событий-команд календаря.
// События-команды передают текст целевому медиаботу в PM как есть, без модификации текста запроса.

import { parseMediaLink } from './media-link.js';
import { createLogger, short } from '../logger.js';

const log = createLogger('scheduler/events');

function createEvents({ db, can, config, now = () => new Date() }) {
  log.trace({ maxUpcomingPerUser: config.maxUpcomingPerUser, maxFutureDays: config.maxFutureDays }, 'Модуль событий создан');
  return {
    create: (actor, input) => createEvent(db, can, config, now, actor, input),
    update: (actor, input) => updateEvent(db, can, config, now, actor, input),
    cancel: (actor, input) => cancelEvent(db, can, actor, input),
    deletePast: (actor, input) => deletePastEvent(db, can, actor, input),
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
  const saved = await db.insertEvent({ ...event, createdBy: actor.username });
  log.info({ eventId: saved.id, createdBy: actor.username, startAt: saved.start_at }, 'Новое событие сохранено');
  return saved;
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
  if (event.status !== 'scheduled') throw fail('locked', 'Можно менять только запланированное событие', { eventId: event.id, receivedStatus: event.status, rule: 'status должен быть scheduled' });
  log.trace({ eventId: event.id, status: event.status, version: event.version, raw: event }, 'Найдено редактируемое событие');
  return event;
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
  throw fail('invalid', 'Неподдерживаемый тип события', { field: 'kind', received: kind });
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
  };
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
 * @throws {Error} Бросает fail('invalid', ...) для относительных, опасных или длиннее 2000 символов URL.
 */
function validateMediaUrl(rawUrl) {
  const media = parseMediaLink(rawUrl);
  if (!media) {
    throw fail('invalid', 'Укажите абсолютную ссылку HTTP или HTTPS длиной не более 2000 символов', {
      field: 'media_url',
      received: rawUrl,
      rule: 'абсолютный URL со схемой http: или https:, до 2000 символов',
    });
  }
  return { ...media, url: rawUrl.trim() };
}

function validateTime(input, config, currentTime) {
  const startAt = new Date(input?.start_at);
  const endAt = new Date(input?.end_at);
  if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) throw fail('invalid', 'Неверное время события', { fields: { start_at: input?.start_at, end_at: input?.end_at }, rule: 'start_at и end_at должны быть корректными датами' });
  if (startAt.getTime() < currentTime.getTime() + 60_000) throw fail('invalid', 'Начало должно быть минимум через минуту', { field: 'start_at', received: input?.start_at, minimum: new Date(currentTime.getTime() + 60_000).toISOString(), rule: 'начало минимум на 60 секунд позже текущего времени' });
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
