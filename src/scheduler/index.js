// src/scheduler/index.js — фасад модуля scheduler/

import { createEngine } from './engine.js';
import { createEvents } from './events.js';
import { createLogger, short } from '../logger.js';

const log = createLogger('scheduler');

 /** Создаёт планировщик расписания. */
function createScheduler({ db, bot, config, can = () => ({ ok: false, code: 'not_authorized', message: 'Авторизация не подключена' }), now }) {
  const changeListeners = [];
  const notifyChange = (type, event) => {
    logSchedulerChange(log, type, event);
    for (const listener of changeListeners) {
      listener(type, event);
    }
  };

  const engine = createEngine({ db, bot, config, onChange: notifyChange, now });
  const events = createEvents({ db, can, config, now });
  log.info({ tickMs: config.schedulerTickMs }, 'Фасад планировщика создан');

  return {
    start: () => engine.start(),
    stop: () => engine.stop(),
    isRunning: () => engine.isRunning(),
    tick: () => engine.tick(),
    create: async (actor, input) => notifySavedEvent(notifyChange, await events.create(actor, input)),
    update: async (actor, input) => notifySavedEvent(notifyChange, await events.update(actor, input)),
    cancel: async (actor, input) => notifyCancelledEvent(notifyChange, await events.cancel(actor, input)),
    list: () => events.list(),
    onChange: (listener) => changeListeners.push(listener),
  };
}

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

function notifySavedEvent(notifyChange, event) {
  notifyChange('upsert', event);
  return event;
}

function notifyCancelledEvent(notifyChange, event) {
  notifyChange('remove', event);
  return event;
}

export { createScheduler };
