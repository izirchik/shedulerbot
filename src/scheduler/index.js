// src/scheduler/index.js — фасад модуля scheduler/

import { createEngine } from './engine.js';

/** Создаёт планировщик расписания. */
function createScheduler({ db, bot, config, now }) {
  const changeListeners = [];
  const notifyChange = (type, event) => {
    for (const listener of changeListeners) {
      listener(type, event);
    }
  };

  const engine = createEngine({ db, bot, config, onChange: notifyChange, now });

  return {
    start: () => engine.start(),
    stop: () => engine.stop(),
    isRunning: () => engine.isRunning(),
    tick: () => engine.tick(),
    onChange: (listener) => changeListeners.push(listener),
  };
}

export { createScheduler };
