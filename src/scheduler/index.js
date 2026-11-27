// src/scheduler/index.js — фасад модуля scheduler/

import { createEngine } from './engine.js';
import { createEvents } from './events.js';

/** Создаёт планировщик расписания. */
function createScheduler({ db, bot, config, can = () => ({ ok: false, code: 'not_authorized', message: 'Авторизация не подключена' }), now }) {
  const changeListeners = [];
  const notifyChange = (type, event) => {
    for (const listener of changeListeners) {
      listener(type, event);
    }
  };

  const engine = createEngine({ db, bot, config, onChange: notifyChange, now });
  const events = createEvents({ db, can, config, now });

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

function notifySavedEvent(notifyChange, event) {
  notifyChange('upsert', event);
  return event;
}

function notifyCancelledEvent(notifyChange, event) {
  notifyChange('remove', event);
  return event;
}

export { createScheduler };
