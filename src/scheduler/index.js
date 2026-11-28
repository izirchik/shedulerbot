// src/scheduler/index.js — фасад модуля scheduler/
// Связывает RAM-состояние, валидацию и движок с SQL-интерфейсом.
// Не допускает чтение БД из scheduler ticks.

import { createEngine } from './engine.js';
import { createEvents } from './events.js';
import { createSchedulerState } from './state.js';
import { createLogger, short } from '../logger.js';

const log = createLogger('scheduler');

/**
 * Создаёт планировщик расписания.
 * @param {{db: object, bot: object, config: object, can?: Function, now?: Function, setTimer?: Function, clearTimer?: Function}} options Зависимости планировщика и необязательные функции таймера.
 * @returns {object} API расписания и управления запуском.
 */
function createScheduler({
  db,
  bot,
  config,
  can = denyUnauthorized,
  now,
  setTimer,
  clearTimer,
}) {
  const changeListeners = [];
  const state = createSchedulerState({ db, now });
  /**
   * Рассылает подписчикам подтверждённое изменение календаря.
   * Ошибка подписчика прерывает вызывающий CRUD после фиксации записи в БД.
   * @param {string} type Тип операции: upsert или remove.
   * @param {object} event Сохранённое событие календаря.
   * @returns {void} Ничего не возвращает.
   * @throws {Error} Передаёт ошибку любого зарегистрированного подписчика.
   */
  const notifyChange = (type, event) => {
    logSchedulerChange(log, type, event);
    for (const listener of changeListeners) {
      listener(type, event);
    }
  };

  const engine = createEngine({ store: state, bot, config, onChange: notifyChange, now, setTimer, clearTimer });
  const events = createEvents({ db: state, can, config, now });
  log.info({ safeRetryDelayMs: config.schedulerRetryDelayMs }, 'Фасад планировщика создан');

  /**
   * Запускает движок только после загрузки RAM-календаря.
   * @returns {void} Ничего не возвращает.
   * @throws {Error} Бросает ошибку, если scheduler.initialize() ещё не завершился.
   */
  function start() {
    if (!state.isInitialized()) {
      throw new Error('Нельзя запустить планировщик до загрузки RAM-состояния');
    }
    engine.start();
  }

  /**
   * Создаёт событие и перепланирует ближайший таймер после подтверждённой записи.
   * @param {object} actor Пользователь, запросивший создание.
   * @param {object} input Данные события календаря.
   * @returns {Promise<object>} Сохранённое событие.
   * @throws {Error} С кодом invalid, limit_exceeded или отказа прав, а также при ошибке БД или подписчика.
   */
  async function create(actor, input) {
    const event = await events.create(actor, input);
    engine.reschedule();
    return notifySavedEvent(notifyChange, event);
  }

  /**
   * Изменяет событие и пересчитывает ближайший таймер после подтверждённой записи.
   * @param {object} actor Пользователь, запросивший изменение.
   * @param {object} input Данные изменения и версия события.
   * @returns {Promise<object>} Сохранённое событие.
   * @throws {Error} С кодом invalid, not_found, locked, conflict или отказа прав, а также при ошибке БД или подписчика.
   */
  async function update(actor, input) {
    const event = await events.update(actor, input);
    engine.reschedule();
    return notifySavedEvent(notifyChange, event);
  }

  /**
   * Отменяет событие и перепланирует таймер после подтверждённой записи.
   * @param {object} actor Пользователь, запросивший отмену.
   * @param {object} input Идентификатор и версия события.
   * @returns {Promise<object>} Сохранённое отменённое событие.
   * @throws {Error} С кодом invalid, not_found, locked, conflict или отказа прав, а также при ошибке БД или подписчика.
   */
  async function cancel(actor, input) {
    const event = await events.cancel(actor, input);
    engine.reschedule();
    return notifyCancelledEvent(notifyChange, event);
  }

  return {
    /**
     * Загружает начальное RAM-состояние из PostgreSQL.
     * @returns {Promise<void>} Завершается после загрузки и восстановления событий.
     */
    initialize: () => state.initialize(),
    start,
    /**
     * Останавливает таймер и ждёт активное событие.
     * @returns {Promise<void>} Завершается после остановки движка.
     */
    stop: () => engine.stop(),
    /**
     * Пересчитывает таймер после изменения доступности бота.
     * @returns {void} Ничего не возвращает.
     */
    notifyAvailabilityChanged: () => engine.notifyAvailabilityChanged(),
    /**
     * Возвращает состояние движка.
     * @returns {boolean} Признак работающего планировщика.
     */
    isRunning: () => engine.isRunning(),
    /**
     * Выполняет тик без ожидания ближайшего таймера.
     * @returns {Promise<void>} Завершается после обработки due-события.
     */
    tick: () => engine.tick(),
    create,
    update,
    cancel,
    /**
     * Возвращает текущий календарь.
     * @returns {Promise<Array<object>>} События календаря из RAM.
     */
    list: () => events.list(),
    /**
     * Регистрирует подписчика событий календаря.
     * @param {Function} listener Вызывается с типом изменения и сохранённым событием.
     * @returns {number} Число зарегистрированных подписчиков после добавления.
     */
    onChange: (listener) => changeListeners.push(listener),
  };
}

/**
 * Записывает подробности изменения календаря только в trace-режиме.
 * @param {object} logger Логгер scheduler-модуля.
 * @param {string} type Тип операции календаря.
 * @param {object} event Событие календаря.
 * @returns {void} Ничего не возвращает.
 */
function logSchedulerChange(logger, type, event) {
  if (!logger.isLevelEnabled('trace')) return;
  logger.trace({
    type,
    eventId: event?.id,
    status: event?.status,
    event: short(event),
    raw: event,
  }, 'Изменение передано подписчикам планировщика');
}

/**
 * Уведомляет подписчиков о сохранённом событии и возвращает его вызывающему коду.
 * @param {Function} notifyChange Функция рассылки изменений календаря.
 * @param {object} event Сохранённое событие.
 * @returns {object} Сохранённое событие.
 * @throws {Error} Передаёт ошибку подписчика после сохранения события.
 */
function notifySavedEvent(notifyChange, event) {
  notifyChange('upsert', event);
  return event;
}

/**
 * Уведомляет подписчиков об отмене и возвращает событие вызывающему коду.
 * @param {Function} notifyChange Функция рассылки изменений календаря.
 * @param {object} event Отменённое событие.
 * @returns {object} Отменённое событие.
 * @throws {Error} Передаёт ошибку подписчика после сохранения отмены.
 */
function notifyCancelledEvent(notifyChange, event) {
  notifyChange('remove', event);
  return event;
}

/**
 * Запрещает изменение расписания, если проверка прав не подключена.
 * @returns {{ok: false, code: string, message: string}} Решение об отказе.
 */
function denyUnauthorized() {
  return { ok: false, code: 'not_authorized', message: 'Авторизация не подключена' };
}

export { createScheduler };
