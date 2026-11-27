// src/bot/index.js — фасад модуля bot/
// Ничего не знает об остальных модулях системы; общается через коллбэки onPm и onState.

import { createRegistry } from './registry.js';
import { createClient } from './client.js';
import { createPlaylist } from './playlist.js';
import { createChat } from './chat.js';

/** Создаёт экземпляр CyTube-бота с единым фасадом. */
function createBot(config) {
  const registry = createRegistry(config.cytubeUser);
  const pmListeners = [];
  const stateListeners = [];
  let lastOnline = null;

  const callbacks = {
    onPm: (from, text) => notifyAll(pmListeners, from, text),
    onStateChange: () => {
      const online = registry.isFresh();
      if (online === lastOnline) return;
      lastOnline = online;
      notifyAll(stateListeners, online);
    },
  };

  const client = createClient(config, registry, callbacks);
  const playlist = createPlaylist(client.getSocket, config.cytubeUser);
  const chat = createChat(client.getSocket);

  return {
    start: () => client.connect(),
    stop: () => client.disconnect(),
    reconnect: () => client.reconnect(),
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
    onPm: (listener) => pmListeners.push(listener),
    onState: (listener) => stateListeners.push(listener),
  };
}

function notifyAll(listeners, ...args) {
  for (const listener of listeners) {
    listener(...args);
  }
}

export { createBot };
