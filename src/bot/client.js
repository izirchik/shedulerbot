// src/bot/client.js — подключение к CyTube через socket.io-client, вход, реконнект, фильтр PM
// Принимаются только PM формата «Авторизация для редактирования календаря. Key: <32 hex>»; собственные сообщения игнорируются.

import { io } from 'socket.io-client';
import { createLogger, runWithTraceId, short } from '../logger.js';

const log = createLogger('bot/client');
const AUTH_PM_PATTERN = /^Авторизация для редактирования календаря\. Key: [0-9a-f]{32}$/;
const RECONNECT_MAX_DELAY_MS = 30_000;
const HANDLED_CYTUBE_EVENTS = [
  'connect',
  'needPassword',
  'login',
  'disconnect',
  'kick',
  'connect_error',
  'userlist',
  'addUser',
  'userLeave',
  'setUserRank',
  'setPermissions',
  'setPlaylistLocked',
  'channelOpts',
  'setChannelOpts',
  'pm',
];
const LOGGED_CYTUBE_OUTGOING_EVENTS = [
  'joinChannel',
  'login',
  'channelPassword',
  'queue',
  'playlistJump',
  'chatMsg',
];

/** Создаёт клиент подключения к CyTube. */
function createClient(config, registry, callbacks) {
  const botNameLower = config.cytubeUser.toLowerCase();
  const state = { socket: null, kicked: false, stopped: false };

  async function connect() {
    state.stopped = false;
    state.kicked = false;
    const socketUrl = await resolveSocketUrl(config);
    if (state.stopped) return;
    const socket = io(socketUrl, {
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelayMax: RECONNECT_MAX_DELAY_MS,
    });
    state.socket = socket;
    attachHandlers(socket, config, registry, state, botNameLower, callbacks);
  }

  const disconnect = () => disconnectClient(state, registry, callbacks);

  async function reconnect() {
    log.warn({}, 'Перезапуск подключения к CyTube');
    disconnect();
    await connect();
  }
  return {
    connect,
    disconnect,
    reconnect,
    sendPm: (to, msg) => sendPm(state, to, msg),
    getSocket: () => state.socket,
    isConnected: () => Boolean(state.socket?.connected),
    isKicked: () => state.kicked,
  };
}

/**
 * Отключает сокет CyTube, сбрасывает реестр и уведомляет об изменении состояния.
 * @param {{socket: object | null, stopped: boolean}} state Состояние клиента.
 * @param {object} registry Реестр комнаты.
 * @param {{onStateChange: () => void}} callbacks Коллбэки клиента.
 * @returns {void} Ничего не возвращает.
 */
function disconnectClient(state, registry, callbacks) {
  state.stopped = true;
  log.info({ isConnected: Boolean(state.socket?.connected) }, 'Отключение клиента CyTube');
  if (state.socket) {
    state.socket.disconnect();
    state.socket = null;
  }
  registry.reset();
  callbacks.onStateChange();
}

/**
 * Отправляет личное сообщение указанному пользователю CyTube.
 * @param {{socket: object | null}} state Состояние клиента с текущим сокетом.
 * @param {string} to Имя получателя PM.
 * @param {string} msg Текст личного сообщения.
 * @returns {void} Ничего не возвращает; при отсутствии подключения вызов игнорируется.
 */
function sendPm(state, to, msg) {
  if (!state.socket?.connected || !to || !msg) return;
  log.info({ to }, 'Отправка ответного PM пользователю');
  log.trace({ to, raw: { to, msg } }, 'CyTube ← pm');
  state.socket.emit('pm', { to, msg, meta: {} });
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
  socket.onAny((eventName, ...args) => {
    if (HANDLED_CYTUBE_EVENTS.includes(eventName) || !log.isLevelEnabled('trace')) return;
    runWithTraceId(`cytube:${eventName}`, () => {
      log.trace({ direction: 'in', eventName, payload: short(args), raw: args }, 'Получено дополнительное событие CyTube');
    });
  });

  socket.onAnyOutgoing((eventName, ...args) => {
    if (LOGGED_CYTUBE_OUTGOING_EVENTS.includes(eventName) || !log.isLevelEnabled('trace')) return;
    runWithTraceId(`cytube-out:${eventName}`, () => {
      log.trace({ direction: 'out', eventName, payload: short(args), raw: args }, 'Отправлено дополнительное событие CyTube');
    });
  });
}

function attachLifecycleHandlers(socket, config, registry, state, callbacks) {
  onCyTubeEvent(socket, 'connect', () => {
    log.info({ socketId: socket.id, channel: config.cytubeChannel }, 'Socket.IO подключён, отправляется вход в канал');
    const joinPayload = { name: config.cytubeChannel };
    log.trace({ event: 'joinChannel', raw: joinPayload }, 'CyTube ← joinChannel');
    socket.emit('joinChannel', joinPayload);
    const loginPayload = { name: config.cytubeUser, pw: config.cytubePassword };
    log.trace({ event: 'login', raw: loginPayload }, 'CyTube ← login');
    socket.emit('login', loginPayload);
  });

  onCyTubeEvent(socket, 'needPassword', () => {
    const password = config.cytubeChannelPassword;
    log.trace({ event: 'channelPassword', raw: password }, 'CyTube запросил пароль комнаты');
    socket.emit('channelPassword', password);
  });

  onCyTubeEvent(socket, 'login', (data) => {
    log.trace({ event: 'login', raw: data }, 'CyTube → login');
    handleLoginResult(data, registry, callbacks);
  });
  onCyTubeEvent(socket, 'disconnect', (reason) => handleDisconnect(reason, registry, callbacks));
  onCyTubeEvent(socket, 'kick', (data) => handleKick(data, socket, state, registry, callbacks));
  onCyTubeEvent(socket, 'connect_error', (err) => log.warn({ err }, 'Ошибка подключения к CyTube'));
}


function onCyTubeEvent(socket, eventName, handler) {
  const tracedHandler = (...args) => runWithTraceId(`cytube:${eventName}`, () => {
    if (log.isLevelEnabled('trace')) {
      log.trace({ direction: 'in', eventName, payload: short(args), raw: args }, 'CyTube event handler');
    }
    return handler(...args);
  });
  socket.on(eventName, tracedHandler);
  return tracedHandler;
}

function handleLoginResult(data, registry, callbacks) {
  if (!data?.success) {
    log.error({ error: data?.error || 'unknown' }, 'CyTube отклонил вход бота');
    if (log.isLevelEnabled('trace')) {
      log.trace({ raw: data }, 'Полный ответ CyTube на неудачный вход');
    }
    return;
  }
  log.info({ username: data.name }, 'Бот вошёл в CyTube');
  if (log.isLevelEnabled('trace')) {
    log.trace({ raw: data }, 'Полный ответ CyTube на успешный вход');
  }
  registry.setLoggedIn(true);
  callbacks.onStateChange();
}

function handleDisconnect(reason, registry, callbacks) {
  log.warn({ reason }, 'Соединение с CyTube разорвано');
  registry.reset();
  callbacks.onStateChange();
}

function handleKick(data, socket, state, registry, callbacks) {
  log.error({ reason: data?.reason || 'unknown' }, 'Бот исключён из комнаты CyTube');
  if (log.isLevelEnabled('trace')) {
    log.trace({ raw: data }, 'Полный payload события kick');
  }
  state.kicked = true;
  socket.disconnect();
  registry.reset();
  callbacks.onStateChange();
}

function attachRegistryHandlers(socket, registry, callbacks) {
  onCyTubeEvent(socket, 'userlist', (list) => {
    if (log.isLevelEnabled('trace')) {
      log.trace({ userCount: Array.isArray(list) ? list.length : null, users: short(list), raw: list }, 'CyTube → userlist');
    }
    registry.applyUserlist(list);
    callbacks.onStateChange();
  });
  onCyTubeEvent(socket, 'addUser', (user) => {
    log.trace({ raw: user }, 'CyTube → addUser');
    registry.applyAddUser(user);
  });
  onCyTubeEvent(socket, 'userLeave', (user) => {
    log.trace({ raw: user }, 'CyTube → userLeave');
    registry.applyUserLeave(user);
  });
  onCyTubeEvent(socket, 'setUserRank', (data) => {
    log.trace({ raw: data }, 'CyTube → setUserRank');
    registry.applySetUserRank(data);
  });
  onCyTubeEvent(socket, 'setPermissions', (perms) => {
    log.trace({ permissionCount: Object.keys(perms || {}).length, raw: perms }, 'CyTube → setPermissions');
    registry.applySetPermissions(perms);
    callbacks.onStateChange();
  });
  onCyTubeEvent(socket, 'setPlaylistLocked', (locked) => {
    log.trace({ raw: locked }, 'CyTube → setPlaylistLocked');
    registry.applyPlaylistLocked(locked);
  });
  onCyTubeEvent(socket, 'channelOpts', (options) => {
    log.trace({ raw: options }, 'CyTube → channelOpts');
    registry.applyChannelOptions(options);
  });
  onCyTubeEvent(socket, 'setChannelOpts', (options) => {
    log.trace({ raw: options }, 'CyTube → setChannelOpts');
    registry.applyChannelOptions(options);
  });
}

function attachPmHandler(socket, botNameLower, callbacks) {
  onCyTubeEvent(socket, 'pm', (data) => {
    log.trace({ sender: data?.username, raw: data }, 'CyTube → pm');
    const sender = (data?.username || '').toLowerCase();
    if (!sender || sender === botNameLower) return;
    if (!AUTH_PM_PATTERN.test(data?.msg || '')) return;
    log.info({ sender }, 'Получен PM challenge от пользователя');
    callbacks.onPm(sender, data.msg);
  });
}

export { createClient, AUTH_PM_PATTERN };
