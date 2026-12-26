// src/scheduler/index.js — фасад модуля scheduler/
// Связывает RAM-состояние, валидацию и движок с SQL-интерфейсом.
// Не допускает чтение БД из scheduler ticks.

import { createEngine } from './engine.js';
import { createEvents } from './events.js';
import { createPlaceholderSkipper } from './placeholder-skip.js';
import { createSchedulerState } from './state.js';
import { createLogger, short } from '../logger.js';

const log = createLogger('scheduler');
// Админский повтор назначает выполнение на 15 секунд вперёд, как задано ТЗ.
const ADMIN_RETRY_DELAY_MS = 15_000;

/**
 * Создаёт планировщик расписания.
 * @param {{db: object, bot: object, config: object, can?: Function, now?: Function, setTimer?: Function, clearTimer?: Function}} options Зависимости планировщика и необязательные функции таймера.
 * @returns {object} API расписания и управления запуском.
 */
function createScheduler({
  db,
  bot,
  moovieApi = null,
  config,
  can = denyUnauthorized,
  now,
  setTimer,
  clearTimer,
}) {
  const changeListeners = [];
  const settingsListeners = [];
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

  const engine = createEngine({ store: state, bot, moovieApi, config, onChange: notifyChange, now, setTimer, clearTimer });
  const events = createEvents({ db: state, can, config, now });
  const placeholderSkipper = createPlaceholderSkipper({
    bot,
    getPlaceholderSettings: () => (state.isInitialized() ? state.getPlaceholderSettings() : null),
    now,
    setTimer,
    clearTimer,
  });
  bot?.onPlaylist?.((eventName) => placeholderSkipper.scheduleCheck(`playlist:${eventName}`));
  const adminApi = createAdminApi(state, engine, notifyChange, now);
  const settingsApi = createSettingsApi(events, settingsListeners, placeholderSkipper);
  log.info({ safeRetryDelayMs: config.schedulerRetryDelayMs }, 'Фасад планировщика создан');

  const start = createStart(state, engine, placeholderSkipper);
  const createBatchFromWebhook = createWebhookBatchHandler(events, engine, notifyChange);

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
   * Отменяет scheduled-событие удалением записи и перепланирует таймер.
   * @param {object} actor Пользователь, запросивший отмену.
   * @param {object} input Идентификатор и версия события.
   * @returns {Promise<object>} Удалённое событие.
   * @throws {Error} С кодом invalid, not_found, locked, conflict или отказа прав, а также при ошибке БД или подписчика.
   */
  async function cancel(actor, input) {
    const event = await events.cancel(actor, input);
    engine.reschedule();
    notifyChange('remove', event);
    return event;
  }

  const deletePast = createDeletePast(events, engine, notifyChange);

  /**
   * Записывает просмотр нового медиа комнаты и рассылает его как обычное изменение календаря.
   * Таймер не перепланируется: статус watched не попадает в очередь движка.
   * @param {{title: string, type: string, id: string, seconds: number, uid: number | null, queueby: string}} media Описание медиа из changeMedia.
   * @returns {Promise<object | null>} Сохранённая запись или null, если медиа исключено или уже записано.
   * @throws {Error} При ошибке БД или подписчика.
   */
  async function recordWatched(media) {
    const event = await events.recordWatched(media);
    if (!event) return null;
    return notifySavedEvent(notifyChange, event);
  }

  return {
    /**
     * Загружает начальное RAM-состояние из PostgreSQL.
     * @returns {Promise<void>} Завершается после загрузки и восстановления событий.
     */
    initialize: () => state.initialize(),
    start,
    /**
     * Останавливает таймеры автоскипа и планировщика, дожидаясь активного события.
     * @returns {Promise<void>} Завершается после остановки движка.
     */
    stop: () => {
      placeholderSkipper.stop();
      return engine.stop();
    },
    /**
     * Пересчитывает таймер и проверяет автоскип видео-заглушки после изменения доступности бота.
     * @returns {void} Ничего не возвращает.
     */
    notifyAvailabilityChanged: () => {
      engine.notifyAvailabilityChanged();
      placeholderSkipper.scheduleCheck('bot_availability');
    },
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
    createBatchFromWebhook,
    update,
    cancel,
    deletePast,
    recordWatched,
    ...settingsApi,
    ...adminApi,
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
 * Создаёт методы чтения/сохранения настроек и подписки на изменение настроек постеров.
 * @param {object} events Валидатор операций событий и настроек.
 * @param {Array<Function>} settingsListeners Подписчики на обновление настроек постеров.
 * @param {object} placeholderSkipper Контроллер автоскипа видео-заглушки.
 * @returns {object} Методы работы с исключениями, настройками постеров и видео-заглушки.
 */
function createSettingsApi(events, settingsListeners, placeholderSkipper) {
  return {
    getWatchedExclusions: () => events.getWatchedExclusions(),
    saveWatchedExclusions: (urls) => events.saveWatchedExclusions(urls),
    getPosterSettings: () => events.getPosterSettings(),
    /**
     * Сохраняет настройки постеров и рассылает их подписчикам после подтверждения БД.
     * @param {*} posterSettings Новые флаги отображения постер-фона.
     * @returns {Promise<{showChipPosters: boolean, showDialogPosters: boolean}>} Сохранённые флаги.
     */
    savePosterSettings: async (posterSettings) => {
      const saved = await events.savePosterSettings(posterSettings);
      notifySettingsListeners(settingsListeners, { posterSettings: saved });
      return saved;
    },
    getPlaceholderSettings: () => events.getPlaceholderSettings(),
    /**
     * Сохраняет настройки автоскипа видео-заглушки, рассылает новое состояние флага и проверяет плейлист.
     * @param {*} placeholderSettings Переключатель skipPlaceholder и массив ссылок placeholderUrls.
     * @returns {Promise<{skipPlaceholder: boolean, placeholderUrls: Array<string>}>} Сохранённые настройки.
     */
    savePlaceholderSettings: async (placeholderSettings) => {
      const saved = await events.savePlaceholderSettings(placeholderSettings);
      placeholderSkipper.notifySettingsChanged();
      notifySettingsListeners(settingsListeners, {
        placeholderSettings: { skipPlaceholder: saved.skipPlaceholder },
      });
      return saved;
    },
    /**
     * Переключает флаг автоскипа видео-заглушки от имени модератора комнаты, рассылает флаг и проверяет плейлист.
     * @param {object} actor Подтверждённый модератор комнаты.
     * @param {{skipPlaceholder?: boolean}} input Новое состояние автоскипа.
     * @returns {Promise<{skipPlaceholder: boolean, placeholderUrls: Array<string>}>} Сохранённые настройки.
     */
    setPlaceholderSkip: async (actor, input) => {
      const saved = await events.setPlaceholderSkip(actor, input);
      placeholderSkipper.notifySettingsChanged();
      notifySettingsListeners(settingsListeners, {
        placeholderSettings: { skipPlaceholder: saved.skipPlaceholder },
      });
      return saved;
    },
    getMinAdminRank: () => events.getMinAdminRank(),
    getAdminRankSettings: () => events.getAdminRankSettings(),
    /**
     * Сохраняет min_admin_rank в БД и рассылает обновлённый порог всем открытым календарям.
     * @param {*} input Новое значение min_admin_rank.
     * @returns {Promise<{minAdminRank: number, source: 'database', envMinAdminRank: number}>} Сохранённые настройки.
     */
    saveMinAdminRank: async (input) => {
      const saved = await events.saveMinAdminRank(input);
      notifySettingsListeners(settingsListeners, { minAdminRank: saved.minAdminRank });
      return saved;
    },
    onSettingsChange: (listener) => settingsListeners.push(listener),
  };
}

/**
 * Уведомляет подписчиков об изменении клиентских настроек (постеры или флаг автоскипа заглушки).
 * @param {Array<Function>} settingsListeners Список подписчиков настроек.
 * @param {object} payload Пакет изменённых настроек для рассылки.
 * @returns {void} Ничего не возвращает.
 */
function notifySettingsListeners(settingsListeners, payload) {
  for (const listener of settingsListeners) {
    listener(payload);
  }
}

/**
 * Создаёт запуск движка и начальной проверки автоскипа, запрещённый до загрузки RAM-календаря.
 * @param {object} state RAM-состояние расписания.
 * @param {object} engine Движок расписания.
 * @param {object} placeholderSkipper Контроллер автоскипа видео-заглушки.
 * @returns {() => void} Функция запуска планировщика.
 * @throws {Error} При вызове до завершения scheduler.initialize().
 */
function createStart(state, engine, placeholderSkipper) {
  return function start() {
    if (!state.isInitialized()) {
      throw new Error('Нельзя запустить планировщик до загрузки RAM-состояния');
    }
    engine.start();
    placeholderSkipper.scheduleCheck('scheduler_start');
  };
}

/**
 * Создаёт пакетную запись webhook-событий в БД/RAM с перепланированием таймера.
 * @param {object} events Фасад валидации и записи событий.
 * @param {object} engine Существующий движок расписания.
 * @param {Function} notifyChange Callback рассылки изменений календаря.
 * @returns {(items: Array<object>) => Promise<Array<object>>} Функция сохранения пачки событий.
 */
function createWebhookBatchHandler(events, engine, notifyChange) {
  return async function createBatchFromWebhook(items) {
    const kinopoiskCache = new Map();
    const saved = [];
    for (const item of items) {
      const event = await events.createFromWebhook(item, kinopoiskCache);
      saved.push(event);
    }
    engine.reschedule();
    for (const event of saved) {
      notifyChange('upsert', event);
    }
    return saved;
  };
}

/**
 * Удаляет событие, статус которого отличается от scheduled, и синхронизирует расписание.
 * @param {object} events Валидатор операций событий календаря.
 * @param {object} engine Движок для пересчёта ближайшего таймера.
 * @param {Function} notifyChange Рассылает подтверждённые изменения календаря.
 * @returns {(actor: object, input: {id: string}) => Promise<object>} Защищённая admin-операция удаления.
 */
function createDeletePast(events, engine, notifyChange) {
  return async function deletePast(actor, input) {
    const event = await events.deletePast(actor, input);
    engine.reschedule();
    notifyChange('remove', event);
    return event;
  };
}

/**
 * Создаёт методы администрирования расписания вне публичного пользовательского CRUD.
 * @param {object} state RAM-состояние расписания.
 * @param {object} engine Движок планировщика для пересчёта таймера.
 * @param {Function} notifyChange Рассылает подтверждённые изменения календаря.
 * @param {(() => Date) | undefined} now Источник времени либо системное время.
 * @returns {{retryFailed: Function, listAdmin: Function}} Ограниченные admin-операции расписания.
 */
function createAdminApi(state, engine, notifyChange, now) {
  /**
   * Перезапускает только failed-медиа от имени защищённого административного маршрута.
   * @param {object} actor Внутренний администратор, выданный защищённым HTTP-маршрутом.
   * @param {{id: string, version: number}} input Идентификатор и версия failed-события.
   * @returns {Promise<object>} Переведённое в scheduled событие.
   * @throws {Error} С кодом forbidden, invalid, not_found, locked или conflict при отказе операции.
   */
  async function retryFailed(actor, input) {
    if (!actor?.isAdmin) throw schedulerFailure('forbidden', 'Повтор доступен только администратору');
    if (!input?.id || !Number.isInteger(input.version)) {
      throw schedulerFailure('invalid', 'Нужны id и целочисленная version события');
    }

    const existing = await state.findEvent(input.id);
    if (!existing) throw schedulerFailure('not_found', 'Событие не найдено');
    if (existing.status !== 'failed' || existing.kind !== 'media') {
      throw schedulerFailure('locked', 'Повтор доступен только для failed-медиа');
    }

    const durationMs = new Date(existing.end_at).getTime() - new Date(existing.start_at).getTime();
    const currentTime = now ? now() : new Date();
    const startAt = new Date(currentTime.getTime() + ADMIN_RETRY_DELAY_MS);
    const endAt = new Date(startAt.getTime() + durationMs);
    const event = await state.retryFailedEvent(input.id, input.version, startAt, endAt);
    if (!event) throw schedulerFailure('conflict', 'Событие было изменено другим пользователем');
    engine.reschedule();
    return notifySavedEvent(notifyChange, event);
  }

  /**
   * Возвращает все загруженные в RAM события для административной таблицы.
   * @returns {Array<object>} События известных статусов.
   */
  function listAdmin() {
    return state.listAdminEvents();
  }

  return { retryFailed, listAdmin };
}

/**
 * Создаёт ошибку административного CRUD с машинным кодом.
 * @param {string} code Код отказа.
 * @param {string} message Безопасное сообщение для администратора.
 * @returns {Error} Ошибка для ответа HTTP API.
 */
function schedulerFailure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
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
 * Запрещает изменение расписания, если проверка прав не подключена.
 * @returns {{ok: false, code: string, message: string}} Решение об отказе.
 */
function denyUnauthorized() {
  return { ok: false, code: 'not_authorized', message: 'Авторизация не подключена' };
}

export { createScheduler };
