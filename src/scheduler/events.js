// src/scheduler/events.js — валидация и изменения медиа-событий календаря.
// Команды нельзя сохранять до этапа 7: без белого списка и исполнителя это дало бы произвольный чат-текст.

import { parseMediaLink } from './media-link.js';

function createEvents({ db, can, config, now = () => new Date() }) {
  return {
    create: (actor, input) => createEvent(db, can, config, now, actor, input),
    update: (actor, input) => updateEvent(db, can, config, now, actor, input),
    cancel: (actor, input) => cancelEvent(db, can, actor, input),
    list: () => db.listCalendarEvents(),
  };
}

async function createEvent(db, can, config, now, actor, input) {
  const event = validateMediaEvent(input, config, now());
  checkPermission(can, actor, 'create', event);
  await checkUpcomingLimit(db, config, actor.username);
  return db.insertEvent({ ...event, createdBy: actor.username });
}

async function updateEvent(db, can, config, now, actor, input) {
  const existing = await findEditableEvent(db, input);
  const event = validateMediaEvent({ ...existing, ...input }, config, now());
  checkPermission(can, actor, 'edit', { ...existing, ...event });
  const saved = await db.updateEvent({ ...event, id: existing.id, version: input.version });
  if (!saved) throw fail('conflict', 'Событие было изменено другим пользователем');
  return saved;
}

async function cancelEvent(db, can, actor, input) {
  const existing = await findEditableEvent(db, input);
  checkPermission(can, actor, 'cancel', existing);
  const cancelled = await db.cancelEvent(existing.id, input.version);
  if (!cancelled) throw fail('conflict', 'Событие было изменено другим пользователем');
  return cancelled;
}

async function findEditableEvent(db, input) {
  if (!input?.id || !Number.isInteger(input.version)) throw fail('invalid', 'Нужны id и version события');
  const event = await db.findEvent(input.id);
  if (!event) throw fail('not_found', 'Событие не найдено');
  if (event.status !== 'scheduled') throw fail('locked', 'Можно менять только запланированное событие');
  return event;
}

function validateMediaEvent(input, config, currentTime) {
  if (input?.kind && input.kind !== 'media') throw fail('invalid', 'События-команды будут доступны на этапе 7');
  const title = validateTitle(input?.title);
  const media = validateMediaUrl(input?.media_url);
  const time = validateTime(input, config, currentTime);
  return { title, mediaUrl: media.url, mediaType: media.type, mediaId: media.id, ...time, skipCurrent: Boolean(input?.skip_current) };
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
  return { startAt, endAt };
}

async function checkUpcomingLimit(db, config, username) {
  const count = await db.countUpcomingEvents(username);
  if (count >= config.maxUpcomingPerUser) throw fail('limit_exceeded', 'Достигнут лимит будущих событий');
}

function checkPermission(can, actor, action, event) {
  const verdict = can(actor, action, event);
  if (!verdict.ok) throw fail(verdict.code, verdict.message);
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export { createEvents };
