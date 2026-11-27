// src/scheduler/index.js — фасад модуля scheduler/

import { createEngine } from './engine.js';
import { createEvents } from './events.js';
import { createLogger, short } from '../logger.js';

const log = createLogger('scheduler');

 /** Создаёт планировщик расписания. */
function createScheduler({ db, bot, config, can = () => ({ ok: false, code: 'not_authorized', message: 'Авторизация не подключена' }), now }) {
  const changeListeners = [];
  const notifyChange = (type, event) => {
    if (log.isLevelEnabled('trace')) {
      log.trace({ type, eventId: event?.id, status: event?.status, event: short(event), raw: event }, 'Изменение передано подписчикам планировщика');
    }
    for (const listener of changeListeners) {
      listener(type, event);
    }
  };

  const engine = createEngine({ db, bot, config, onChange: notifyChange, now });
  const events = createEvents({ db, can, config, now });
  log.info({ tickMs: config.schedulerTickMs }, 'Фасад планировщика создан');

  return {
    start: () => {
      log.info({}, 'Запуск планировщика через фасад');
      return engine.start();
    },
    stop: () => {
      log.info({}, 'Остановка планировщика через фасад');
      return engine.stop();
    },
    isRunning: () => engine.isRunning(),
    tick: () => {
      log.trace({}, 'Запрошен ручной тик планировщика');
      return engine.tick();
    },
    create: async (actor, input) => {
      log.trace({ actor, raw: { actor, input } }, 'Запрошено создание события');
      return notifySavedEvent(notifyChange, await events.create(actor, input));
    },
    update: async (actor, input) => {
      log.trace({ actor, eventId: input?.id, raw: { actor, input } }, 'Запрошено изменение события');
      return notifySavedEvent(notifyChange, await events.update(actor, input));
    },
    cancel: async (actor, input) => {
      log.trace({ actor, eventId: input?.id, raw: { actor, input } }, 'Запрошена отмена события');
      return notifyCancelledEvent(notifyChange, await events.cancel(actor, input));
    },
    list: async () => {
      const result = await events.list();
      if (log.isLevelEnabled('trace')) {
        log.trace({ eventCount: result.length, events: short(result), raw: result }, 'Список событий получен');
      }
      return result;
    },
    onChange: (listener) => {
      log.trace({}, 'Добавлен подписчик изменений планировщика');
      return changeListeners.push(listener);
    },
  };
}

function notifySavedEvent(notifyChange, event) {
  notifyChange('upsert', event);
  return event;
}

function notifyCancelledEvent(notifyChange, event) {
  notifyChange('remove', event);
  return event;
}

export { createScheduler };
