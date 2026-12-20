// src/bot/index.js — фасад модуля bot/
// Ничего не знает об остальных модулях системы; общается через коллбэки onPm, onState и onMedia.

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
  const listeners = { pm: [], state: [], media: [], playlist: [] };
  const callbacks = createBotCallbacks(registry, listeners);
  const client = createClient(config, registry, callbacks);
  const playlist = createPlaylist(client.getSocket, config.cytubeUser);
  const chat = createChat(client.getSocket);
  const pmCommand = createPmCommand(client.getSocket, registry.directory, config.cytubeUser);

  return buildBotApi(config, registry, client, playlist, chat, pmCommand, listeners);
}

/**
 * Создаёт коллбэки клиента, рассылающие события подписчикам фасада.
 * @param {object} registry Реестр комнаты.
 * @param {{pm: Array<Function>, state: Array<Function>, media: Array<Function>, playlist: Array<Function>}} listeners Списки подписчиков.
 * @returns {{onPm: Function, onStateChange: Function, onMedia: Function, onPlaylist: Function}} Коллбэки для bot/client.js.
 */
function createBotCallbacks(registry, listeners) {
  let lastOnline = null;

  function onPm(from, text) {
    log.trace({ from, raw: { from, text } }, 'PM передан подписчикам бота');
    notifyAll(listeners.pm, from, text);
  }

  function onStateChange() {
    const online = registry.isFresh();
    if (online === lastOnline) return;
    lastOnline = online;
    log.info({ online }, 'Изменилось состояние реестра бота');
    if (log.isLevelEnabled('trace')) {
      log.trace({ online, raw: registry.directory.snapshot() }, 'Снимок реестра при изменении состояния');
    }
    notifyAll(listeners.state, online);
  }

  function onMedia(media) {
    notifyAll(listeners.media, media);
  }

  function onPlaylist(eventName) {
    notifyAll(listeners.playlist, eventName);
  }

  return { onPm, onStateChange, onMedia, onPlaylist };
}

function buildBotApi(config, registry, client, playlist, chat, pmCommand, listeners) {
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
    ...buildPlaylistAccess(registry),
    playlist,
    chat,
    sendPm: (to, msg) => client.sendPm(to, msg),
    sendCommandPm: (options) => pmCommand.sendAndWait(options),
    ...buildSubscriptionApi(listeners),
  };
}

/**
 * Создаёт методы подписки на события фасада бота.
 * @param {{pm: Array<Function>, state: Array<Function>, media: Array<Function>, playlist: Array<Function>}} listeners Списки подписчиков.
 * @returns {{onPm: Function, onState: Function, onMedia: Function, onPlaylist: Function}} Методы подписки; каждый возвращает число подписчиков.
 */
function buildSubscriptionApi(listeners) {
  return {
    onPm: (listener) => {
      log.trace({}, 'Добавлен подписчик PM бота');
      return listeners.pm.push(listener);
    },
    onState: (listener) => {
      log.trace({}, 'Добавлен подписчик состояния бота');
      return listeners.state.push(listener);
    },
    /**
     * Регистрирует подписчика смены медиа в комнате (changeMedia).
     * @param {(media: {title: string, type: string, id: string, seconds: number, uid: number | null, queueby: string}) => void} listener Подписчик.
     * @returns {number} Число подписчиков после добавления.
     */
    onMedia: (listener) => {
      log.trace({}, 'Добавлен подписчик смены медиа');
      return listeners.media.push(listener);
    },
    /**
     * Регистрирует подписчика изменений локальной копии плейлиста комнаты.
     * @param {(eventName: string) => void} listener Подписчик с именем события CyTube.
     * @returns {number} Число подписчиков после добавления.
     */
    onPlaylist: (listener) => {
      log.trace({}, 'Добавлен подписчик изменений плейлиста');
      return listeners.playlist.push(listener);
    },
  };
}

/**
 * Создаёт методы чтения локальной копии плейлиста комнаты для фасада бота.
 * @param {object} registry Реестр комнаты с копией плейлиста.
 * @returns {{getPlaylist: Function, getCurrentItem: Function, getItemByUid: Function}} Методы чтения (возвращают копии).
 */
function buildPlaylistAccess(registry) {
  return {
    getPlaylist: () => registry.directory.getPlaylist(),
    getCurrentItem: () => registry.directory.getCurrentItem(),
    getItemByUid: (uid) => registry.directory.getItemByUid(uid),
  };
}

function notifyAll(listeners, ...args) {
  log.trace({ listenerCount: listeners.length, raw: args }, 'Вызов подписчиков бота');
  for (const listener of listeners) {
    listener(...args);
  }
}

export { createBot };
