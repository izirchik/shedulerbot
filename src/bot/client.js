// src/bot/client.js — подключение к CyTube через socket.io-client, вход, реконнект, фильтр PM
// Принимаются только PM формата AUTH:<32 hex>; собственные сообщения игнорируются.

import { io } from 'socket.io-client';
import { createLogger, short } from '../logger.js';

const log = createLogger('bot/client');
const AUTH_PM_PATTERN = /^AUTH:[0-9a-f]{32}$/;
const RECONNECT_MAX_DELAY_MS = 30_000;

/** Создаёт клиент подключения к CyTube. */
function createClient(config, registry, callbacks) {
  const botNameLower = config.cytubeUser.toLowerCase();
  const state = { socket: null, kicked: false, stopped: false };

  async function connect() {
    state.stopped = false;
    state.kicked = false;
    log.info({ channel: config.cytubeChannel }, 'Поиск Socket.IO сервера CyTube');
    const socketUrl = await resolveSocketUrl(config);
    if (state.stopped) {
      log.trace({}, 'Подключение отменено до создания сокета');
      return;
    }

    log.info({ socketUrl }, 'Создание Socket.IO подключения к CyTube');
    const socket = io(socketUrl, {
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelayMax: RECONNECT_MAX_DELAY_MS,
    });
    state.socket = socket;
    attachHandlers(socket, config, registry, state, botNameLower, callbacks);
  }

  function disconnect() {
    state.stopped = true;
    log.info({ isConnected: Boolean(state.socket?.connected) }, 'Отключение клиента CyTube');
    if (state.socket) {
      state.socket.disconnect();
      state.socket = null;
    }
    registry.reset();
    callbacks.onStateChange();
  }

  async function reconnect() {
    log.warn({}, 'Перезапуск подключения к CyTube');
    disconnect();
    await connect();
  }

  return {
    connect,
    disconnect,
    reconnect,
    getSocket: () => state.socket,
    isConnected: () => Boolean(state.socket?.connected),
    isKicked: () => state.kicked,
  };
}

async function resolveSocketUrl(config) {
  const endpoint = `${config.cytubeHost.replace(/\/$/, '')}/socketconfig/${config.cytubeChannel}.json`;
  log.trace({ endpoint }, 'Запрос socketconfig');
  try {
    const response = await fetch(endpoint);
    log.trace({ status: response.status, ok: response.ok }, 'Получен HTTP-ответ socketconfig');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    log.trace({ serverCount: Array.isArray(data?.servers) ? data.servers.length : 0, raw: data }, 'Данные socketconfig разобраны');

    const url = pickServerUrl(data);
    if (url) {
      log.info({ socketUrl: url }, 'Socket URL получен из socketconfig');
      return url;
    }
  } catch (err) {
    log.warn({ err, endpoint }, 'Не удалось получить socketconfig, будет использован fallback');
  }

  if (!config.cytubeSocketUrl) {
    log.error({ endpoint }, 'Socket URL отсутствует в socketconfig и CYTUBE_SOCKET_URL');
    throw new Error('Не удалось получить socketconfig и не задан CYTUBE_SOCKET_URL');
  }
  log.info({ socketUrl: config.cytubeSocketUrl }, 'Используется fallback Socket URL');
  return config.cytubeSocketUrl;
}

function pickServerUrl(data) {
  const servers = data?.servers;
  if (!Array.isArray(servers) || servers.length === 0) return null;
  const secure = servers.find((server) => server.secure);
  return (secure || servers[0]).url || null;
}

function attachHandlers(socket, config, registry, state, botNameLower, callbacks) {
  log.trace({}, 'Регистрация обработчиков CyTube-сокета');
  attachLifecycleHandlers(socket, config, registry, state, callbacks);
  attachRegistryHandlers(socket, registry, callbacks);
  attachPmHandler(socket, botNameLower, callbacks);
}

function attachLifecycleHandlers(socket, config, registry, state, callbacks) {
  socket.on('connect', () => {
    log.info({ socketId: socket.id, channel: config.cytubeChannel }, 'Socket.IO подключён, отправляется вход в канал');
    const joinPayload = { name: config.cytubeChannel };
    log.trace({ event: 'joinChannel', raw: joinPayload }, 'CyTube ← joinChannel');
    socket.emit('joinChannel', joinPayload);
    const loginPayload = { name: config.cytubeUser, pw: config.cytubePassword };
    log.trace({ event: 'login', raw: loginPayload }, 'CyTube ← login');
    socket.emit('login', loginPayload);
  });

  socket.on('needPassword', () => {
    const password = config.cytubeChannelPassword;
    log.trace({ event: 'channelPassword', raw: password }, 'CyTube запросил пароль комнаты');
    socket.emit('channelPassword', password);
  });

  socket.on('login', (data) => {
    log.trace({ event: 'login', raw: data }, 'CyTube → login');
    handleLoginResult(data, registry, callbacks);
  });
  socket.on('disconnect', (reason) => handleDisconnect(reason, registry, callbacks));
  socket.on('kick', (data) => handleKick(data, socket, state, registry, callbacks));
  socket.on('connect_error', (err) => log.warn({ err }, 'Ошибка подключения к CyTube'));
}

function handleLoginResult(data, registry, callbacks) {
  if (!data?.success) {
    log.error({ raw: data }, 'CyTube отклонил вход бота');
    return;
  }
  log.info({ username: data.name, raw: data }, 'Бот вошёл в CyTube');
  registry.setLoggedIn(true);
  callbacks.onStateChange();
}

function handleDisconnect(reason, registry, callbacks) {
  log.warn({ reason }, 'Соединение с CyTube разорвано');
  registry.reset();
  callbacks.onStateChange();
}

function handleKick(data, socket, state, registry, callbacks) {
  log.error({ raw: data }, 'Бот исключён из комнаты CyTube');
  state.kicked = true;
  socket.disconnect();
  registry.reset();
  callbacks.onStateChange();
}

function attachRegistryHandlers(socket, registry, callbacks) {
  socket.on('userlist', (list) => {
    log.trace({ userCount: Array.isArray(list) ? list.length : null, users: short(list), raw: list }, 'CyTube → userlist');
    registry.applyUserlist(list);
    callbacks.onStateChange();
  });
  socket.on('addUser', (user) => {
    log.trace({ raw: user }, 'CyTube → addUser');
    registry.applyAddUser(user);
  });
  socket.on('userLeave', (user) => {
    log.trace({ raw: user }, 'CyTube → userLeave');
    registry.applyUserLeave(user);
  });
  socket.on('setUserRank', (data) => {
    log.trace({ raw: data }, 'CyTube → setUserRank');
    registry.applySetUserRank(data);
  });
  socket.on('setPermissions', (perms) => {
    log.trace({ permissionCount: Object.keys(perms || {}).length, raw: perms }, 'CyTube → setPermissions');
    registry.applySetPermissions(perms);
    callbacks.onStateChange();
  });
  socket.on('setPlaylistLocked', (locked) => {
    log.trace({ raw: locked }, 'CyTube → setPlaylistLocked');
    registry.applyPlaylistLocked(locked);
  });
  socket.on('channelOpts', (options) => {
    log.trace({ raw: options }, 'CyTube → channelOpts');
    registry.applyChannelOptions(options);
  });
  socket.on('setChannelOpts', (options) => {
    log.trace({ raw: options }, 'CyTube → setChannelOpts');
    registry.applyChannelOptions(options);
  });
}

function attachPmHandler(socket, botNameLower, callbacks) {
  socket.on('pm', (data) => {
    log.trace({ sender: data?.username, raw: data }, 'CyTube → pm');
    const sender = (data?.username || '').toLowerCase();
    if (!sender || sender === botNameLower) return;
    if (!AUTH_PM_PATTERN.test(data?.msg || '')) return;
    log.info({ sender }, 'Получен PM challenge от пользователя');
    callbacks.onPm(sender, data.msg);
  });
}

export { createClient, AUTH_PM_PATTERN };
