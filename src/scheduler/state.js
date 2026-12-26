// src/scheduler/state.js — RAM-кеш расписания и записи только при изменениях состояния.
// Загружает и сохраняет события через db.js; не выполняет запросов на каждом тике.
// Внешнее выполнение защищается сохранённым processing до обращения к CyTube.

import { DEFAULT_PLACEHOLDER_SETTINGS } from '../db.js';
import { createLogger, short } from '../logger.js';

const log = createLogger('scheduler/state');
// Хранит окно истории календаря: 30 дней в мс, как в API и startup-запросе БД.
const CALENDAR_HISTORY_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * @typedef {Object} ScheduledEvent
 * @property {string} id Идентификатор события.
 * @property {string} status Текущий статус расписания.
 * @property {Date | string} start_at Время запуска в UTC.
 * @property {number} [attempts] Число начатых попыток.
 * @property {string} [created_by] Имя автора события.
 */

/**
 * Возвращает текущее локальное время для операций календаря.
 * @returns {Date} Текущая дата.
 */
function getCurrentTime() {
  return new Date();
}

/**
 * Создаёт RAM-хранилище расписания с write-through переходами в PostgreSQL.
 * @param {{db: object, now?: () => Date}} options Зависимости хранилища и источник текущего времени.
 * @returns {object} Функции загрузки, чтения и сохранения переходов событий.
 */
function createSchedulerState({ db, now = getCurrentTime }) {
  const events = new Map();
  const scheduledEvents = [];
  const settings = {
    watchedUrlExclusions: [],
    posterSettings: { showChipPosters: true, showDialogPosters: true },
    placeholderSettings: {
      skipPlaceholder: DEFAULT_PLACEHOLDER_SETTINGS.skipPlaceholder,
      placeholderUrls: [...DEFAULT_PLACEHOLDER_SETTINGS.placeholderUrls],
    },
    minAdminRank: null,
  };
  let isInitialized = false;

  /**
   * Отмечает завершение начальной загрузки RAM-состояния.
   * @returns {void} Ничего не возвращает.
   */
  function finishInitialization() {
    isInitialized = true;
  }

  return { ...createDeleteEventApi(db, events, scheduledEvents, () => isInitialized),
    ...createWatchedApi(db, events, settings, now, () => isInitialized),
    ...createPosterSettingsApi(db, settings, () => isInitialized),
    ...createPlaceholderSettingsApi(db, settings, () => isInitialized),
    ...createMinAdminRankApi(db, settings, () => isInitialized),
    /**
     * Загружает начальное расписание и восстанавливает прерванные попытки.
     * @returns {Promise<void>} Завершается после загрузки состояния из PostgreSQL.
     * @throws {Error} Передаёт ошибку загрузки или восстановления состояния.
     */
    initialize: () => {
      if (isInitialized) return Promise.resolve();
      return initializeState(db, events, scheduledEvents, settings, finishInitialization);
    },
    /**
     * Возвращает признак завершённой загрузки RAM-состояния.
     * @returns {boolean} Признак завершённой загрузки.
     */
    isInitialized: () => isInitialized,
    /**
     * Возвращает календарные события из RAM в заданном окне истории.
     * @returns {Promise<Array<ScheduledEvent>>} Календарные события.
     * @throws {Error} Если RAM-состояние ещё не инициализировано.
     */
    listCalendarEvents: () => {
      assertInitialized(isInitialized);
      return listCalendarEvents(events, now);
    },
    /**
     * Возвращает все события, загруженные в административный RAM-кеш.
     * @returns {Array<ScheduledEvent>} События всех известных статусов в порядке запуска.
     * @throws {Error} Если RAM-состояние ещё не инициализировано.
     */
    listAdminEvents: () => {
      assertInitialized(isInitialized);
      return Array.from(events.values()).sort(compareEvents);
    },
    /**
     * Подсчитывает будущие события указанного автора в RAM.
     * @param {string} username Имя автора событий.
     * @returns {Promise<number>} Число будущих событий со статусом scheduled.
     * @throws {Error} Если RAM-состояние ещё не инициализировано.
     */
    countUpcomingEvents: (username) => {
      assertInitialized(isInitialized);
      return countUpcomingEvents(events, username, now);
    },
    /**
     * Возвращает ближайшее событие из очереди scheduled.
     * @returns {ScheduledEvent | null} Ближайшее событие или null.
     * @throws {Error} Если RAM-состояние ещё не инициализировано.
     */
    getNextScheduledEvent: () => {
      assertInitialized(isInitialized);
      return scheduledEvents[0] || null;
    },
    /**
     * Ищет событие в RAM без обращения к PostgreSQL.
     * @param {string} id Идентификатор события.
     * @returns {Promise<ScheduledEvent | null>} Найденное событие либо null.
     * @throws {Error} Если RAM-состояние ещё не инициализировано.
     */
    findEvent: (id) => {
      assertInitialized(isInitialized);
      return Promise.resolve(events.get(id) || null);
    },
    /**
     * Сохраняет новое событие и добавляет подтверждённую запись в RAM.
     * @param {object} event Проверенное событие для сохранения.
     * @returns {Promise<ScheduledEvent>} Сохранённое событие.
     * @throws {Error} Если RAM-состояние не инициализировано или INSERT завершился ошибкой.
     */
    insertEvent: (event) => {
      assertInitialized(isInitialized);
      return insertEvent(db, events, scheduledEvents, event);
    },
    /**
     * Сохраняет изменение события и обновляет RAM после подтверждения БД.
     * @param {object} event Изменение с id и version.
     * @returns {Promise<ScheduledEvent | null>} Обновлённое событие либо null при конфликте.
     * @throws {Error} Если RAM-состояние не инициализировано или UPDATE завершился ошибкой.
     */
    updateEvent: (event) => {
      assertInitialized(isInitialized);
      return updateEvent(db, events, scheduledEvents, event);
    },
    /**
     * Повторно ставит failed-медиа в очередь после подтверждения БД.
     * @param {string} id Идентификатор события.
     * @param {number} version Ожидаемая версия записи.
     * @param {Date} startAt Новое время запуска.
     * @param {Date} endAt Новое время окончания.
     * @returns {Promise<ScheduledEvent | null>} Изменённое событие или null при конфликте.
     * @throws {Error} Если RAM-состояние не инициализировано или UPDATE завершился ошибкой.
     */
    retryFailedEvent: (id, version, startAt, endAt) => {
      assertInitialized(isInitialized);
      return retryFailedEvent(db, events, scheduledEvents, id, version, startAt, endAt);
    },
    /**
     * Отмечает наступившие события как пропущенные.
     * @param {number} graceSec Допустимое опоздание в секундах.
     * @returns {Promise<Array<ScheduledEvent>>} Сохранённые переходы в missed.
     * @throws {Error} Если RAM-состояние не инициализировано или UPDATE завершился ошибкой.
     */
    markMissedEvents: (graceSec) => {
      assertInitialized(isInitialized);
      return markMissedEvents(db, events, scheduledEvents, now, graceSec);
    },
    /**
     * Фиксирует processing для ближайшего due-события до внешнего вызова.
     * @returns {Promise<ScheduledEvent | null>} Закреплённое событие либо null.
     * @throws {Error} Если RAM-состояние не инициализировано или claim завершился ошибкой.
     */
    claimNextEvent: () => {
      assertInitialized(isInitialized);
      return claimNextEvent(db, events, scheduledEvents, now);
    },
    ...createTransitionApi(db, events, scheduledEvents, () => isInitialized),
  };
}

/**
 * Создаёт методы переходов статуса выполняемого события с обновлением RAM-кеша.
 * @param {object} db Интерфейс SQL-операций событий.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий.
 * @param {() => boolean} isInitialized Признак готовности RAM-кеша.
 * @returns {object} Методы переходов в completed, command_sent, failed и requeue.
 */
function createTransitionApi(db, events, scheduledEvents, isInitialized) {
  return {
    markCompleted: (id) => {
      assertInitialized(isInitialized());
      return saveTransition(db.markCompleted(id), events, scheduledEvents);
    },
    markCommandSent: (id, botLog) => {
      assertInitialized(isInitialized());
      return saveTransition(db.markCommandSent(id, botLog), events, scheduledEvents);
    },
    markFailed: (id, message) => {
      assertInitialized(isInitialized());
      return saveTransition(db.markFailed(id, message), events, scheduledEvents);
    },
    requeueEvent: (id, message) => {
      assertInitialized(isInitialized());
      return saveTransition(db.requeueEvent(id, message), events, scheduledEvents);
    },
  };
}

/**
 * Создаёт метод hard delete, синхронизирующий RAM только после подтверждения БД.
 * @param {object} db Интерфейс SQL-операций событий.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий.
 * @param {() => boolean} isInitialized Признак готовности RAM-кеша.
 * @returns {{deletePastEvent: (id: string) => Promise<ScheduledEvent | null>}} Защищённый метод удаления.
 */
function createDeleteEventApi(db, events, scheduledEvents, isInitialized) {
  return {
    /**
     * Удаляет событие, статус которого отличается от scheduled, из БД и RAM.
     * @param {string} id Идентификатор события.
     * @returns {Promise<ScheduledEvent | null>} Удалённая запись или null, если она отсутствует/ещё запланирована.
     * @throws {Error} Если RAM-состояние не инициализировано или DELETE завершился ошибкой.
     */
    deletePastEvent: (id) => {
      assertInitialized(isInitialized());
      return deletePastEvent(db, events, scheduledEvents, id);
    },
    /**
     * Удаляет scheduled-событие вместе с RAM-записью: отмена выполняется безвозвратным удалением.
     * @param {string} id Идентификатор события.
     * @param {number} version Ожидаемая версия записи.
     * @returns {Promise<ScheduledEvent | null>} Удалённая запись или null при конфликте версии/статуса.
     * @throws {Error} Если RAM-состояние не инициализировано или DELETE завершился ошибкой.
     */
    deleteScheduledEvent: (id, version) => {
      assertInitialized(isInitialized());
      return deleteScheduledEvent(db, events, scheduledEvents, id, version);
    },
  };
}

/**
 * Создаёт методы для записей просмотра (watched) и RAM-кеша URL-исключений.
 * @param {object} db Интерфейс SQL-операций событий и настроек.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {{watchedUrlExclusions: Array<string>}} settings RAM-кеш настроек.
 * @param {() => Date} now Источник текущего времени.
 * @param {() => boolean} isInitialized Признак готовности RAM-кеша.
 * @returns {object} Методы findUnfinishedWatchedEvent, getWatchedExclusions, saveWatchedExclusions.
 */
function createWatchedApi(db, events, settings, now, isInitialized) {
  return {
    /**
     * Ищет запись просмотра того же медиа, которая ещё не закончилась по end_at.
     * @param {string} mediaType Тип медиа CyTube.
     * @param {string} mediaId Идентификатор медиа CyTube.
     * @returns {ScheduledEvent | null} Найденная запись или null.
     * @throws {Error} Если RAM-состояние ещё не инициализировано.
     */
    findUnfinishedWatchedEvent: (mediaType, mediaId) => {
      assertInitialized(isInitialized());
      return findUnfinishedWatchedEvent(events, mediaType, mediaId, now);
    },
    /**
     * Возвращает копию списка URL-исключений из RAM.
     * @returns {Array<string>} Список URL-исключений.
     * @throws {Error} Если RAM-состояние ещё не инициализировано.
     */
    getWatchedExclusions: () => {
      assertInitialized(isInitialized());
      return [...settings.watchedUrlExclusions];
    },
    /**
     * Сохраняет список URL-исключений в БД и обновляет RAM после подтверждения.
     * @param {Array<string>} urls Проверенный список URL.
     * @returns {Promise<Array<string>>} Сохранённый список.
     * @throws {Error} Если RAM-состояние не инициализировано или UPSERT завершился ошибкой.
     */
    saveWatchedExclusions: async (urls) => {
      assertInitialized(isInitialized());
      const saved = await db.saveWatchedUrlExclusions(urls);
      settings.watchedUrlExclusions = Array.isArray(saved) ? saved : [];
      return [...settings.watchedUrlExclusions];
    },
  };
}

/**
 * Создаёт методы чтения и сохранения настроек постер-фона календаря с RAM-кешем.
 * @param {object} db Интерфейс SQL-операций настроек.
 * @param {{posterSettings: {showChipPosters: boolean, showDialogPosters: boolean}}} settings RAM-кеш настроек.
 * @param {() => boolean} isInitialized Признак готовности RAM-кеша.
 * @returns {object} Методы getPosterSettings и savePosterSettings.
 */
function createPosterSettingsApi(db, settings, isInitialized) {
  return {
    /**
     * Возвращает копию флагов отображения постеров из RAM.
     * @returns {{showChipPosters: boolean, showDialogPosters: boolean}} Текущие флаги постеров.
     * @throws {Error} Если RAM-состояние ещё не инициализировано.
     */
    getPosterSettings: () => {
      assertInitialized(isInitialized());
      return { ...settings.posterSettings };
    },
    /**
     * Сохраняет флаги отображения постеров в БД и обновляет RAM после подтверждения.
     * @param {{showChipPosters: boolean, showDialogPosters: boolean}} posterSettings Проверенные флаги.
     * @returns {Promise<{showChipPosters: boolean, showDialogPosters: boolean}>} Сохранённые флаги.
     * @throws {Error} Если RAM-состояние не инициализировано или UPSERT завершился ошибкой.
     */
    savePosterSettings: async (posterSettings) => {
      assertInitialized(isInitialized());
      const saved = await db.savePosterSettings(posterSettings);
      settings.posterSettings = { ...saved };
      return { ...settings.posterSettings };
    },
  };
}

/**
 * Создаёт методы чтения и сохранения настроек автоскипа видео-заглушки с RAM-кешем.
 * @param {object} db Интерфейс SQL-операций настроек.
 * @param {{placeholderSettings: {skipPlaceholder: boolean, placeholderUrls: Array<string>}}} settings RAM-кеш настроек.
 * @param {() => boolean} isInitialized Признак готовности RAM-кеша.
 * @returns {object} Методы getPlaceholderSettings и savePlaceholderSettings.
 */
function createPlaceholderSettingsApi(db, settings, isInitialized) {
  return {
    /**
     * Возвращает копию настроек автоскипа видео-заглушки из RAM.
     * @returns {{skipPlaceholder: boolean, placeholderUrls: Array<string>}} Текущие настройки видео-заглушки.
     * @throws {Error} Если RAM-состояние ещё не инициализировано.
     */
    getPlaceholderSettings: () => {
      assertInitialized(isInitialized());
      return {
        skipPlaceholder: settings.placeholderSettings.skipPlaceholder,
        placeholderUrls: [...settings.placeholderSettings.placeholderUrls],
      };
    },
    /**
     * Сохраняет настройки автоскипа видео-заглушки в БД и обновляет RAM после подтверждения.
     * @param {{skipPlaceholder: boolean, placeholderUrls: Array<string>}} placeholderSettings Проверенные настройки.
     * @returns {Promise<{skipPlaceholder: boolean, placeholderUrls: Array<string>}>} Сохранённые настройки.
     * @throws {Error} Если RAM-состояние не инициализировано или UPSERT завершился ошибкой.
     */
    savePlaceholderSettings: async (placeholderSettings) => {
      assertInitialized(isInitialized());
      const saved = await db.savePlaceholderSettings(placeholderSettings);
      settings.placeholderSettings = {
        skipPlaceholder: saved.skipPlaceholder,
        placeholderUrls: Array.isArray(saved.placeholderUrls) ? [...saved.placeholderUrls] : [],
      };
      return {
        skipPlaceholder: settings.placeholderSettings.skipPlaceholder,
        placeholderUrls: [...settings.placeholderSettings.placeholderUrls],
      };
    },
  };
}

/**
 * Создаёт методы чтения и сохранения переопределения min_admin_rank с RAM-кешем.
 * @param {object} db Интерфейс SQL-операций настроек.
 * @param {{minAdminRank: number | null}} settings RAM-кеш настроек.
 * @param {() => boolean} isInitialized Признак готовности RAM-кеша.
 * @returns {object} Методы getMinAdminRank и saveMinAdminRank.
 */
function createMinAdminRankApi(db, settings, isInitialized) {
  return {
    /**
     * Возвращает значение min_admin_rank из таблицы settings в RAM либо null, если переопределение не задано.
     * @returns {number | null} Значение из БД или null.
     * @throws {Error} Если RAM-состояние ещё не инициализировано.
     */
    getMinAdminRank: () => {
      assertInitialized(isInitialized());
      return settings.minAdminRank;
    },
    /**
     * Сохраняет min_admin_rank в таблицу settings и обновляет RAM-кеш после подтверждения БД.
     * @param {number} rank Проверенное конечное число ранга.
     * @returns {Promise<number>} Сохранённое числовое значение.
     * @throws {Error} Если RAM-состояние не инициализировано или UPSERT завершился ошибкой.
     */
    saveMinAdminRank: async (rank) => {
      assertInitialized(isInitialized());
      const saved = await db.saveMinAdminRank(rank);
      settings.minAdminRank = saved;
      return saved;
    },
  };
}

/**
 * Ищет незавершённую (end_at в будущем) запись просмотра указанного медиа.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {string} mediaType Тип медиа CyTube.
 * @param {string} mediaId Идентификатор медиа CyTube.
 * @param {() => Date} now Источник текущего времени.
 * @returns {ScheduledEvent | null} Найденная запись или null.
 */
function findUnfinishedWatchedEvent(events, mediaType, mediaId, now) {
  const currentTime = now().getTime();
  for (const event of events.values()) {
    if (event.status === 'watched'
      && event.media_type === mediaType
      && event.media_id === mediaId
      && new Date(event.end_at).getTime() > currentTime) {
      return event;
    }
  }
  return null;
}

/**
 * Удаляет scheduled-событие из БД и RAM только после подтверждения SQL.
 * @param {object} db Интерфейс SQL-операций событий.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий.
 * @param {string} id Идентификатор события.
 * @param {number} version Ожидаемая версия записи.
 * @returns {Promise<ScheduledEvent | null>} Удалённая запись или null, если её уже закрепил scheduler.
 * @throws {Error} Передаёт ошибку SQL DELETE.
 */
async function deleteScheduledEvent(db, events, scheduledEvents, id, version) {
  const deleted = await db.deleteScheduledEvent(id, version);
  if (!deleted) return null;
  deleteEvent(events, scheduledEvents, id);
  return deleted;
}

/**
 * Запрещает работу с календарём до загрузки его начального снимка.
 * @param {boolean} isInitialized Признак завершённой инициализации.
 * @returns {void} Ничего не возвращает.
 * @throws {Error} Бросает ошибку, если кеш ещё не загружен.
 */
function assertInitialized(isInitialized) {
  if (!isInitialized) throw new Error('RAM-состояние планировщика ещё не инициализировано');
}

/**
 * Загружает все настройки из таблицы settings в RAM-кеш при старте планировщика.
 * @param {object} db Интерфейс SQL-операций настроек.
 * @param {object} settings Объект RAM-кеша настроек.
 * @returns {Promise<void>} Завершается после чтения всех ключей настроек.
 * @throws {Error} Передаёт ошибку чтения PostgreSQL.
 */
async function loadInitialSettings(db, settings) {
  settings.watchedUrlExclusions = await db.loadWatchedUrlExclusions();
  settings.posterSettings = db.loadPosterSettings
    ? await db.loadPosterSettings()
    : { showChipPosters: true, showDialogPosters: true };
  settings.placeholderSettings = db.loadPlaceholderSettings
    ? await db.loadPlaceholderSettings()
    : {
      skipPlaceholder: DEFAULT_PLACEHOLDER_SETTINGS.skipPlaceholder,
      placeholderUrls: [...DEFAULT_PLACEHOLDER_SETTINGS.placeholderUrls],
    };
  settings.minAdminRank = db.loadMinAdminRank
    ? await db.loadMinAdminRank()
    : null;
}

/**
 * Загружает рабочий календарь и настройки один раз и закрывает незавершённые попытки без повтора.
 * @param {object} db Интерфейс SQL-операций над событиями расписания и настройками.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий в порядке запуска.
 * @param {{watchedUrlExclusions: Array<string>}} settings RAM-кеш настроек.
 * @param {() => void} finishInitialization Функция фиксации готовности кеша.
 * @returns {Promise<void>} Завершается после загрузки и восстановления всех событий.
 * @throws {Error} Передаёт ошибку загрузки или записи статусов восстановления.
 */
async function initializeState(db, events, scheduledEvents, settings, finishInitialization) {
  await loadInitialSettings(db, settings);
  const loadedEvents = await db.loadSchedulerEvents();
  for (const event of loadedEvents) {
    replaceEvent(events, scheduledEvents, event);
  }

  const interruptedIds = loadedEvents
    .filter(
      /**
       * Отбирает события, прерванные в статусе processing.
       * @param {ScheduledEvent} event Событие из начальной выборки.
       * @returns {boolean} Признак незавершённого выполнения.
       */
      (event) => event.status === 'processing',
    )
    .map(
      /**
       * Возвращает идентификатор события для пакетного восстановления.
       * @param {ScheduledEvent} event Событие из начальной выборки.
       * @returns {string} Идентификатор события.
       */
      (event) => event.id,
    );
  if (interruptedIds.length > 0) {
    const failedEvents = await db.failInterruptedEvents(interruptedIds);
    for (const event of failedEvents) {
      replaceEvent(events, scheduledEvents, event);
    }
    log.warn({
      count: failedEvents.length,
      eventIds: short(failedEvents.map(
        /**
         * Возвращает идентификатор события для диагностического сообщения.
         * @param {ScheduledEvent} event Событие, закрытое при восстановлении.
         * @returns {string} Идентификатор события.
         */
        (event) => event.id,
      )),
    }, 'Незавершённые выполнения закрыты без автоматического повтора');
  }

  finishInitialization();
  log.info({ eventCount: events.size, watchedExclusionCount: settings.watchedUrlExclusions.length }, 'RAM-состояние расписания загружено');
}

/**
 * Возвращает календарные события из RAM в том же временном окне, что и API.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {() => Date} now Источник текущего времени.
 * @returns {Promise<Array<ScheduledEvent>>} Все статусы событий с началом в пределах 30-дневной истории.
 */
function listCalendarEvents(events, now) {
  const earliestTime = now().getTime() - CALENDAR_HISTORY_MS;
  const result = Array.from(events.values())
    .filter(
      /**
       * Оставляет события, попадающие в окно истории, включая отменённые.
       * @param {ScheduledEvent} event Кандидат на выдачу в календаре.
       * @returns {boolean} Признак включения события в календарь.
       */
      (event) => new Date(event.start_at).getTime() >= earliestTime,
    )
    .sort(compareEvents);
  return Promise.resolve(result);
}

/**
 * Подсчитывает будущие запланированные события автора в RAM.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {string} username Имя пользователя-создателя.
 * @param {() => Date} now Источник текущего времени.
 * @returns {Promise<number>} Количество будущих событий со статусом scheduled.
 */
function countUpcomingEvents(events, username, now) {
  const currentTime = now().getTime();
  let count = 0;
  for (const event of events.values()) {
    if (event.status === 'scheduled'
      && event.created_by === username
      && new Date(event.start_at).getTime() > currentTime) {
      count += 1;
    }
  }
  return Promise.resolve(count);
}

/**
 * Удаляет событие с отличным от scheduled статусом в PostgreSQL, затем синхронизирует RAM-кэш и очередь.
 * @param {object} db Интерфейс SQL-операций над событиями расписания.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий.
 * @param {string} id Идентификатор события.
 * @returns {Promise<ScheduledEvent | null>} Удалённая запись или null при гонке/неподходящем статусе.
 * @throws {Error} Передаёт ошибку SQL DELETE.
 */
async function deletePastEvent(db, events, scheduledEvents, id) {
  const deleted = await db.deletePastEvent(id);
  if (!deleted) return null;
  deleteEvent(events, scheduledEvents, id);
  return deleted;
}

/**
 * Сохраняет новое событие в БД и добавляет подтверждённую запись в RAM.
 * @param {object} db Интерфейс SQL-операций над событиями расписания.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий в порядке запуска.
 * @param {object} event Проверенное событие для сохранения.
 * @returns {Promise<ScheduledEvent>} Созданное событие из PostgreSQL.
 */
async function insertEvent(db, events, scheduledEvents, event) {
  const saved = await db.insertEvent(event);
  replaceEvent(events, scheduledEvents, saved);
  return saved;
}

/**
 * Сохраняет изменение по версии и обновляет RAM только после DB-подтверждения.
 * @param {object} db Интерфейс SQL-операций над событиями расписания.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий в порядке запуска.
 * @param {object} event Проверенное изменение с id и version.
 * @returns {Promise<ScheduledEvent | null>} Изменённое событие либо null при конфликте версии.
 */
async function updateEvent(db, events, scheduledEvents, event) {
  const saved = await db.updateEvent(event);
  if (saved) replaceEvent(events, scheduledEvents, saved);
  return saved;
}

/**
 * Записывает административный повтор в БД и отражает его в RAM-очереди.
 * @param {object} db Интерфейс SQL-операций над событиями расписания.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий.
 * @param {string} id Идентификатор события.
 * @param {number} version Ожидаемая версия записи.
 * @param {Date} startAt Новое время запуска.
 * @param {Date} endAt Новое время окончания.
 * @returns {Promise<ScheduledEvent | null>} Обновлённое событие или null при конфликте.
 */
async function retryFailedEvent(db, events, scheduledEvents, id, version, startAt, endAt) {
  const saved = await db.retryFailedEvent(id, version, startAt, endAt);
  if (saved) replaceEvent(events, scheduledEvents, saved);
  return saved;
}

/**
 * Сохраняет как missed только наступившие события и обновляет соответствующие записи RAM.
 * @param {object} db Интерфейс SQL-операций над событиями расписания.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий в порядке запуска.
 * @param {() => Date} now Источник текущего времени.
 * @param {number} graceSec Допустимое опоздание в секундах.
 * @returns {Promise<Array<ScheduledEvent>>} События, подтверждённо переведённые в missed.
 */
async function markMissedEvents(db, events, scheduledEvents, now, graceSec) {
  const cutoffTime = now().getTime() - graceSec * 1000;
  const overdueIds = [];
  for (const event of scheduledEvents) {
    if (new Date(event.start_at).getTime() >= cutoffTime) break;
    overdueIds.push(event.id);
  }
  if (overdueIds.length === 0) return [];

  const missedEvents = await db.markEventsMissed(overdueIds);
  return saveTransitions(events, scheduledEvents, missedEvents);
}

/**
 * Выбирает наступившее событие из RAM и фиксирует processing до любого CyTube-вызова.
 * @param {object} db Интерфейс SQL-операций над событиями расписания.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий в порядке запуска.
 * @param {() => Date} now Источник текущего времени.
 * @returns {Promise<ScheduledEvent | null>} Зафиксированное событие либо null при отсутствии кандидата.
 */
async function claimNextEvent(db, events, scheduledEvents, now) {
  const currentTime = now().getTime();
  const candidate = scheduledEvents[0];
  if (!candidate || new Date(candidate.start_at).getTime() > currentTime) return null;

  // Durable marker до CyTube нужен для at-most-once восстановления; crash до отправки
  // может пропустить действие, но удаление marker могло бы повторить внешний эффект.
  const claimed = await db.claimEvent(candidate.id);
  if (claimed) {
    replaceEvent(events, scheduledEvents, claimed);
    return claimed;
  }

  deleteEventFromQueue(scheduledEvents, candidate.id);
  log.error({ eventId: candidate.id }, 'БД отклонила claim; событие исключено из RAM-очереди до перезапуска');
  return null;
}

/**
 * Обновляет RAM-кеш только после успешной записи перехода в PostgreSQL.
 * @param {Promise<object | null>} transition Запрос сохранения перехода.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий в порядке запуска.
 * @returns {Promise<ScheduledEvent | null>} Сохранённое событие либо null.
 * @throws {Error} Передаёт ошибку сохранения перехода в PostgreSQL.
 */
async function saveTransition(transition, events, scheduledEvents) {
  const saved = await transition;
  if (saved) replaceEvent(events, scheduledEvents, saved);
  return saved;
}

/**
 * Применяет сохранённые события к RAM-кешу.
 * @param {Map<string, ScheduledEvent>} events RAM-карта событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий в порядке запуска.
 * @param {Array<ScheduledEvent>} savedEvents Подтверждённые записи PostgreSQL.
 * @returns {Array<ScheduledEvent>} Сохранённые события.
 */
function saveTransitions(events, scheduledEvents, savedEvents) {
  for (const event of savedEvents) {
    replaceEvent(events, scheduledEvents, event);
  }
  if (savedEvents.length > 0) {
    log.trace({ count: savedEvents.length, events: short(savedEvents) }, 'Переходы расписания сохранены в RAM');
  }
  return savedEvents;
}

/**
 * Заменяет событие в RAM-календаре и сохраняет порядок очереди scheduled-событий.
 * @param {Map<string, ScheduledEvent>} events RAM-карта всех событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий.
 * @param {ScheduledEvent} event Подтверждённое событие из PostgreSQL.
 * @returns {void} Ничего не возвращает.
 */
function replaceEvent(events, scheduledEvents, event) {
  events.set(event.id, event);
  const existingIndex = scheduledEvents.findIndex(
    /**
     * Находит текущую версию события в RAM-очереди.
     * @param {ScheduledEvent} scheduledEvent Кандидат из очереди.
     * @returns {boolean} Признак совпадения идентификатора.
     */
    (scheduledEvent) => scheduledEvent.id === event.id,
  );
  if (existingIndex !== -1) scheduledEvents.splice(existingIndex, 1);
  if (event.status === 'scheduled') {
    scheduledEvents.push(event);
    scheduledEvents.sort(compareEvents);
  }
}

/**
 * Удаляет событие из RAM-календаря и очереди времени запуска.
 * @param {Map<string, ScheduledEvent>} events RAM-карта всех событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий.
 * @param {string} id Идентификатор удаляемого события.
 * @returns {void} Ничего не возвращает.
 */
function deleteEvent(events, scheduledEvents, id) {
  events.delete(id);
  deleteEventFromQueue(scheduledEvents, id);
}

/**
 * Удаляет событие только из очереди due-событий.
 * @param {Array<ScheduledEvent>} scheduledEvents Очередь scheduled-событий.
 * @param {string} id Идентификатор удаляемого из очереди события.
 * @returns {void} Ничего не возвращает.
 */
function deleteEventFromQueue(scheduledEvents, id) {
  const existingIndex = scheduledEvents.findIndex(
    /**
     * Находит событие по идентификатору перед удалением из очереди.
     * @param {ScheduledEvent} event Кандидат из очереди.
     * @returns {boolean} Признак совпадения идентификатора.
     */
    (event) => event.id === id,
  );
  if (existingIndex !== -1) scheduledEvents.splice(existingIndex, 1);
}

/**
 * Сортирует события по времени начала и идентификатору для стабильного выбора.
 * @param {ScheduledEvent} left Первое событие.
 * @param {ScheduledEvent} right Второе событие.
 * @returns {number} Отрицательное, нулевое или положительное значение сортировки.
 */
function compareEvents(left, right) {
  const timeDifference = new Date(left.start_at).getTime() - new Date(right.start_at).getTime();
  if (timeDifference !== 0) return timeDifference;
  return String(left.id).localeCompare(String(right.id));
}

export { createSchedulerState };
