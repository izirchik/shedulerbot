// src/bot/index.js — фасад модуля bot/
// Ничего не знает об остальных модулях системы; общается через коллбэки onPm и onState.

import { createRegistry } from './registry.js';
import { createClient } from './client.js';
import { createPlaylist } from './playlist.js';
import { createChat } from './chat.js';
import { createPmCommand } from './pm-command.js';
import { createLogger } from '../logger.js';

const log = createLogger('bot');

/** Создаёт экземпляр CyTube-бота с единым фасадом. */
function createBot(config) {
  log.info({ channel: config.cytubeChannel, username: config.cytubeUser }, 'Создание CyTube-бота');
  const registry = createRegistry(config.cytubeUser);
  const pmListeners = [];
  const stateListeners = [];
  const callbacks = createBotCallbacks(registry, pmListeners, stateListeners);
  const client = createClient(config, registry, callbacks);
  const playlist = createPlaylist(client.getSocket, config.cytubeUser);
  const chat = createChat(client.getSocket);
  const pmCommand = createPmCommand(client.getSocket, registry.directory, config.cytubeUser);

  return buildBotApi(config, registry, client, playlist, chat, pmCommand, pmListeners, stateListeners);
}

function createBotCallbacks(registry, pmListeners, stateListeners) {
  let lastOnline = null;

  function onPm(from, text) {
    log.trace({ from, raw: { from, text } }, 'PM передан подписчикам бота');
    notifyAll(pmListeners, from, text);
  }

  function onStateChange() {
    const online = registry.isFresh();
    if (online === lastOnline) return;
    lastOnline = online;
    log.info({ online }, 'Изменилось состояние реестра бота');
    if (log.isLevelEnabled('trace')) {
      log.trace({ online, raw: registry.directory.snapshot() }, 'Снимок реестра при изменении состояния');
    }
    notifyAll(stateListeners, online);
  }

  return { onPm, onStateChange };
}

function buildBotApi(config, registry, client, playlist, chat, pmCommand, pmListeners, stateListeners) {
  return {
    start: () => {
      log.info({ channel: config.cytubeChannel }, 'Запуск бота');
      return client.connect();
    },
    stop: () => {
      log.info({}, 'Остановка бота');
      return client.disconnect();
    },
    reconnect: () => {
      log.warn({}, 'Запрошено переподключение бота');
      return client.reconnect();
    },
    isReady: () => registry.isFresh(),
    getState: () => ({
      online: registry.isFresh(),
      connected: client.isConnected(),
      kicked: client.isKicked(),
      self: registry.directory.self(),
      playlistLocked: registry.directory.isLocked(),
    }),
    directory: registry.directory,
    playlist,
    chat,
    sendPm: (to, msg) => client.sendPm(to, msg),
    sendCommandPm: (options) => pmCommand.sendAndWait(options),
    onPm: (listener) => {
      log.trace({}, 'Добавлен подписчик PM бота');
      return pmListeners.push(listener);
    },
    onState: (listener) => {
      log.trace({}, 'Добавлен подписчик состояния бота');
      return stateListeners.push(listener);
    },
  };
}

function notifyAll(listeners, ...args) {
  log.trace({ listenerCount: listeners.length, raw: args }, 'Вызов подписчиков бота');
  for (const listener of listeners) {
    listener(...args);
  }
}

export { createBot };
