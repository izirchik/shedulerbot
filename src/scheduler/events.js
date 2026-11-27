// src/scheduler/events.js — валидация и изменения медиа-событий календаря.
// Команды нельзя сохранять до этапа 7: без белого списка и исполнителя это дало бы произвольный чат-текст.

import { parseMediaLink } from './media-link.js';
import { createLogger, short } from '../logger.js';

const log = createLogger('scheduler/events');

function createEvents({ db, can, config, now = () => new Date() }) {
  log.trace({ maxUpcomingPerUser: config.maxUpcomingPerUser, maxFutureDays: config.maxFutureDays }, 'Модуль событий создан');
  return {
    create: (actor, input) => createEvent(db, can, config, now, actor, input),
    update: (actor, input) => updateEvent(db, can, config, now, actor, input),
    cancel: (actor, input) => cancelEvent(db, can, actor, input),
    list: () => db.listCalendarEvents(),
  };
}

async function createEvent(db, can, config, now, actor, input) {
  log.trace({ actor, input: short(input), raw: { actor, input } }, 'Начата проверка нового события');
  const event = validateMediaEvent(input, config, now());
  log.trace({ event: short(event), raw: event }, 'Событие прошло проверку данных');
  checkPermission(can, actor, 'create', event);
  await checkUpcomingLimit(db, config, actor.username);
  const saved = await db.insertEvent({ ...event, createdBy: actor.username });
  log.info({ eventId: saved.id, createdBy: actor.username, startAt: saved.start_at }, 'Новое событие сохранено');
  return saved;
}

async function updateEvent(db, can, config, now, actor, input) {
  log.trace({ actor, eventId: input?.id, version: input?.version, raw: input }, 'Начато изменение события');
  const existing = await findEditableEvent(db, input);
  const event = validateMediaEvent({ ...existing, ...input }, config, now());
  checkPermission(can, actor, 'edit', { ...existing, ...event });
  const saved = await db.updateEvent({ ...event, id: existing.id, version: input.version });
  if (!saved) throw fail('conflict', 'Событие было изменено другим пользователем');
  log.info({ eventId: saved.id, version: saved.version }, 'Событие изменено');
  return saved;
}

async function cancelEvent(db, can, actor, input) {
  log.trace({ actor, eventId: input?.id, version: input?.version, raw: input }, 'Начата отмена события');
  const existing = await findEditableEvent(db, input);
  checkPermission(can, actor, 'cancel', existing);
  const cancelled = await db.cancelEvent(existing.id, input.version);
  if (!cancelled) throw fail('conflict', 'Событие было изменено другим пользователем');
  log.info({ eventId: cancelled.id, version: cancelled.version }, 'Событие отменено');
  return cancelled;
}

async function findEditableEvent(db, input) {
  if (!input?.id || !Number.isInteger(input.version)) throw fail('invalid', 'Нужны id и version события');
  const event = await db.findEvent(input.id);
  if (!event) throw fail('not_found', 'Событие не найдено');
  if (event.status !== 'scheduled') throw fail('locked', 'Можно менять только запланированное событие');
  log.trace({ eventId: event.id, status: event.status, version: event.version, raw: event }, 'Найдено редактируемое событие');
  return event;
}

function validateMediaEvent(input, config, currentTime) {
  log.trace({ input: short(input), raw: input }, 'Проверка полей медиа-события');
  if (input?.kind && input.kind !== 'media') throw fail('invalid', 'События-команды будут доступны на этапе 7');
  const title = validateTitle(input?.title);
  const media = validateMediaUrl(input?.media_url);
  const time = validateTime(input, config, currentTime);
  const event = { title, mediaUrl: media.url, mediaType: media.type, mediaId: media.id, ...time, skipCurrent: Boolean(input?.skip_current) };
  log.trace({ event: short(event), raw: event }, 'Нормализованы поля медиа-события');
  return event;
}

function validateTitle(title) {
  if (typeof title !== 'string') throw fail('invalid', 'Нужно название события');
  const normalized = title.trim();
  if (!normalized || normalized.length > 200) throw fail('invalid', 'Название должно содержать от 1 до 200 символов');
  return normalized;
}

function validateMediaUrl(rawUrl) {
  const media = parseMediaLink(rawUrl);
  if (!media) throw fail('invalid', 'Ссылка должна быть поддерживаемым http/https медиа');
  return { ...media, url: rawUrl.trim() };
}

function validateTime(input, config, currentTime) {
  const startAt = new Date(input?.start_at);
  const endAt = new Date(input?.end_at);
  if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) throw fail('invalid', 'Неверное время события');
  if (startAt.getTime() < currentTime.getTime() + 60_000) throw fail('invalid', 'Начало должно быть минимум через минуту');
  if (startAt.getTime() > currentTime.getTime() + config.maxFutureDays * 86_400_000) throw fail('invalid', 'Событие слишком далеко в будущем');
  if (endAt <= startAt || endAt.getTime() - startAt.getTime() > 86_400_000) throw fail('invalid', 'Длительность должна быть от 1 мс до 24 часов');
  log.trace({ startAt, endAt, durationMs: endAt.getTime() - startAt.getTime() }, 'Временные поля события прошли проверку');
  return { startAt, endAt };
}

async function checkUpcomingLimit(db, config, username) {
  const count = await db.countUpcomingEvents(username);
  log.trace({ username, count, limit: config.maxUpcomingPerUser }, 'Проверка лимита будущих событий');
  if (count >= config.maxUpcomingPerUser) throw fail('limit_exceeded', 'Достигнут лимит будущих событий');
}

function checkPermission(can, actor, action, event) {
  const verdict = can(actor, action, event);
  log.trace({ actor, action, verdict, raw: { actor, action, event } }, 'Проверены права на изменение расписания');
  if (!verdict.ok) throw fail(verdict.code, verdict.message);
}

function fail(code, message) {
  log.warn({ code, message }, 'Операция с событием отклонена');
  const error = new Error(message);
  error.code = code;
  return error;
}

export { createEvents };
