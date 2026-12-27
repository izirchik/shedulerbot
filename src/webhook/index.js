// src/webhook/index.js — защищённый webhook-роутер для приёма новых событий от moovieapi.
// Проверяет X-Webhook-Secret, валидирует пачку событий и передаёт их в scheduler.createBatchFromWebhook.
// Не работает с БД напрямую и не запускает собственный движок планирования.

import express from 'express';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createLogger, short } from '../logger.js';

const log = createLogger('webhook');
// Максимум событий за один webhook-запрос защищает RAM и БД от случайного флуда.
const MAX_BATCH_EVENTS = 100;

/**
 * Создаёт Express-роутер для приёма новых событий расписания от внешнего сервиса.
 * Шаги: проверить секрет → проверить пачку и автора → сохранить через scheduler → вернуть созданные события.
 * @param {{config: {webhookSecret: string}, scheduler: object}} deps Конфигурация и фасад планировщика.
 * @returns {import('express').Router} Настроенный роутер webhook.
 */
function createWebhookRouter({ config, scheduler }) {
  const router = express.Router();
  router.use(createSecretGuard(() => String(config?.webhookSecret || '').trim()));
  router.post('/events', createEventsHandler(scheduler));
  return router;
}

/**
 * Создаёт middleware проверки заголовка X-Webhook-Secret через timingSafeEqual.
 * Читает секрет динамически, чтобы изменения в админке применялись без перезапуска.
 * @param {() => string} getExpectedSecret Функция чтения текущего SCHEDULER_WEBHOOK_SECRET.
 * @returns {import('express').RequestHandler} Middleware авторизации webhook.
 */
function createSecretGuard(getExpectedSecret) {
  return (request, response, next) => {
    const expectedSecret = getExpectedSecret();
    if (!expectedSecret) {
      response.status(503).json({ ok: false, code: 'unconfigured', message: 'Webhook отключён: задайте scheduler_webhook_secret в настройках' });
      return;
    }
    const provided = request.get('x-webhook-secret') || '';
    if (!matchesSecret(provided, expectedSecret)) {
      log.warn({ path: request.originalUrl }, 'Отклонён webhook-запрос с неверным секретом');
      response.status(401).json({ ok: false, code: 'unauthorized', message: 'Неверный секрет webhook' });
      return;
    }
    next();
  };
}

/**
 * Сравнивает два секрета за постоянное время через SHA-256.
 * @param {string} provided Переданный в заголовке секрет.
 * @param {string} expected Ожидаемый секрет из конфигурации.
 * @returns {boolean} True при точном совпадении непустых секретов.
 */
function matchesSecret(provided, expected) {
  if (!provided || !expected) return false;
  const providedDigest = createHash('sha256').update(provided).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Создаёт обработчик POST /events для пакетного добавления событий расписания.
 * @param {object} scheduler Фасад планировщика с методом createBatchFromWebhook.
 * @returns {import('express').RequestHandler} Обработчик Express.
 */
function createEventsHandler(scheduler) {
  return async (request, response) => {
    try {
      const { groupId, prepared } = prepareWebhookBatch(request.body);
      const events = await scheduler.createBatchFromWebhook(prepared);
      log.info({ scheduleGroupId: groupId, createdCount: events.length }, 'Webhook-пачка событий принята');
      response.status(201).json({
        ok: true,
        schedule_group_id: groupId,
        created_count: events.length,
        events,
      });
    } catch (err) {
      sendWebhookError(response, err);
    }
  };
}

/**
 * Проверяет структуру тела запроса, наличие автора и назначает общий schedule_group_id.
 * @param {*} body Тело JSON-запроса webhook.
 * @returns {{groupId: string, prepared: Array<object>}} Общий идентификатор группы и список событий.
 * @throws {Error} Бросает ошибку с кодом invalid или username_required.
 */
function prepareWebhookBatch(body) {
  const rawEvents = body?.events;
  if (!Array.isArray(rawEvents) || rawEvents.length === 0 || rawEvents.length > MAX_BATCH_EVENTS) {
    throw createWebhookError('invalid', `Нужен массив events длиной от 1 до ${MAX_BATCH_EVENTS}`, 400);
  }
  const groupId = resolveGroupId(body?.schedule_group_id);
  const prepared = rawEvents.map((item) => prepareOneEvent(item, groupId));
  return { groupId, prepared };
}

/**
 * Возвращает переданный schedule_group_id или генерирует новый UUID для всей пачки.
 * @param {*} rawGroupId Идентификатор группы из тела запроса.
 * @returns {string} Нормализованный идентификатор группы.
 * @throws {Error} Бросает ошибку при некорректной строке группы.
 */
function resolveGroupId(rawGroupId) {
  if (rawGroupId === undefined || rawGroupId === null || rawGroupId === '') {
    return randomUUID();
  }
  if (typeof rawGroupId !== 'string' || rawGroupId.trim().length > 100) {
    throw createWebhookError('invalid', 'Некорректный schedule_group_id', 400);
  }
  return rawGroupId.trim();
}

/**
 * Проверяет наличие имени пользователя и добавляет общий schedule_group_id к событию.
 * @param {*} item Один элемент массива events.
 * @param {string} groupId Общий идентификатор группы.
 * @returns {object} Подготовленный объект события для scheduler.
 * @throws {Error} Бросает ошибку username_required, если created_by отсутствует.
 */
function prepareOneEvent(item, groupId) {
  const username = typeof item?.created_by === 'string' ? item.created_by.trim() : '';
  if (!username) {
    throw createWebhookError('username_required', 'Имя пользователя не найдено', 400);
  }
  return {
    ...item,
    created_by: username,
    schedule_group_id: item?.schedule_group_id || groupId,
  };
}

/**
 * Преобразует ошибку обработки webhook в безопасный JSON-ответ.
 * @param {import('express').Response} response HTTP-ответ Express.
 * @param {Error} err Пойманная ошибка.
 * @returns {void} Отправляет JSON-ответ со статусом ошибки.
 */
function sendWebhookError(response, err) {
  const status = resolveErrorStatus(err);
  const code = err?.code || 'internal_error';
  const message = status >= 500 ? 'Внутренняя ошибка обработки webhook' : (err?.message || 'Некорректный запрос');
  log.warn({ status, code, message: short(err?.message || '') }, 'Ошибка обработки webhook');
  response.status(status).json({ ok: false, code, message });
}

/**
 * Определяет HTTP-статус по коду ошибки планировщика или webhook.
 * @param {Error} err Ошибка обработки.
 * @returns {number} HTTP-код ответа.
 */
function resolveErrorStatus(err) {
  if (Number.isInteger(err?.status)) return err.status;
  if (err?.code === 'invalid' || err?.code === 'username_required') return 400;
  return 500;
}

/**
 * Создаёт ошибку webhook с кодом и HTTP-статусом.
 * @param {string} code Машинный код ошибки.
 * @param {string} message Текст ошибки для клиента.
 * @param {number} status HTTP-статус.
 * @returns {Error} Экземпляр ошибки.
 */
function createWebhookError(code, message, status) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

export { createWebhookRouter };
