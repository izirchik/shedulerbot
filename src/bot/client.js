// src/bot/client.js — подключение к CyTube через socket.io-client, вход, реконнект, фильтр PM
// Принимаются только PM формата AUTH:<32 hex>; собственные сообщения игнорируются.

import { io } from 'socket.io-client';
import { logger } from '../logger.js';

const AUTH_PM_PATTERN = /^AUTH:[0-9a-f]{32}$/;
const RECONNECT_MAX_DELAY_MS = 30_000;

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

  function disconnect() {
    state.stopped = true;
    if (state.socket) {
      state.socket.disconnect();
      state.socket = null;
    }
    registry.reset();
    callbacks.onStateChange();
  }

  async function reconnect() {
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
  try {
    const response = await fetch(endpoint);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const url = pickServerUrl(data);
    if (url) {
      logger.info('bot', `Socket URL из socketconfig: ${url}`);
      return url;
    }
  } catch (err) {
    logger.warn('bot', `Не удалось получить socketconfig (${err.message}), используем fallback`);
  }
  if (!config.cytubeSocketUrl) {
    throw new Error('Не удалось получить socketconfig и не задан CYTUBE_SOCKET_URL');
  }
  return config.cytubeSocketUrl;
}

function pickServerUrl(data) {
  const servers = data?.servers;
  if (!Array.isArray(servers) || servers.length === 0) return null;
  const secure = servers.find((server) => server.secure);
  return (secure || servers[0]).url || null;
}

function attachHandlers(socket, config, registry, state, botNameLower, callbacks) {
  attachLifecycleHandlers(socket, config, registry, state, callbacks);
  attachRegistryHandlers(socket, registry, callbacks);
  attachPmHandler(socket, botNameLower, callbacks);
}

function attachLifecycleHandlers(socket, config, registry, state, callbacks) {
  socket.on('connect', () => {
    logger.info('bot', `Сокет подключён, вход в канал ${config.cytubeChannel}`);
    socket.emit('joinChannel', { name: config.cytubeChannel });
    socket.emit('login', { name: config.cytubeUser, pw: config.cytubePassword });
  });

  socket.on('needPassword', () => {
    logger.info('bot', 'Канал требует пароль, отправляем channelPassword');
    socket.emit('channelPassword', config.cytubeChannelPassword);
  });

  socket.on('login', (data) => handleLoginResult(data, registry, callbacks));
  socket.on('disconnect', (reason) => handleDisconnect(reason, registry, callbacks));
  socket.on('kick', (data) => handleKick(data, socket, state, registry, callbacks));
  socket.on('connect_error', (err) => logger.warn('bot', `Ошибка подключения: ${err.message}`));
}

function handleLoginResult(data, registry, callbacks) {
  if (!data?.success) {
    logger.error('bot', `Ошибка входа бота: ${data?.error || 'неизвестно'}`);
    return;
  }
  logger.info('bot', `Бот вошёл как ${data.name}`);
  registry.setLoggedIn(true);
  callbacks.onStateChange();
}

function handleDisconnect(reason, registry, callbacks) {
  logger.warn('bot', `Отключён от CyTube: ${reason}`);
  registry.reset();
  callbacks.onStateChange();
}

function handleKick(data, socket, state, registry, callbacks) {
  logger.error('bot', `Бот кикнут из комнаты: ${data?.reason || 'без причины'}`);
  state.kicked = true;
  socket.disconnect();
  registry.reset();
  callbacks.onStateChange();
}

function attachRegistryHandlers(socket, registry, callbacks) {
  socket.on('userlist', (list) => {
    registry.applyUserlist(list);
    callbacks.onStateChange();
  });
  socket.on('addUser', (user) => registry.applyAddUser(user));
  socket.on('userLeave', (user) => registry.applyUserLeave(user));
  socket.on('setUserRank', (data) => registry.applySetUserRank(data));
  socket.on('setPermissions', (perms) => {
    registry.applySetPermissions(perms);
    callbacks.onStateChange();
  });
  socket.on('setPlaylistLocked', (locked) => registry.applyPlaylistLocked(locked));
  socket.on('channelOpts', (options) => registry.applyChannelOptions(options));
  socket.on('setChannelOpts', (options) => registry.applyChannelOptions(options));
}

function attachPmHandler(socket, botNameLower, callbacks) {
  socket.on('pm', (data) => {
    const sender = (data?.username || '').toLowerCase();
    if (!sender || sender === botNameLower) return;
    if (!AUTH_PM_PATTERN.test(data?.msg || '')) return;
    callbacks.onPm(sender, data.msg);
  });
}

export { createClient, AUTH_PM_PATTERN };
