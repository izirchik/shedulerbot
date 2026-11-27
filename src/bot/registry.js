// src/bot/registry.js — реестр пользователей, рангов, permissions и блокировки плейлиста
// Имена хранятся в нижнем регистре; fresh = вошёл && userlist && permissions.

import { createLogger, short } from '../logger.js';

const log = createLogger('bot/registry');

/** Создаёт реестр состояния комнаты CyTube. */
function createRegistry(selfUsername) {
  const selfNameLower = (selfUsername || '').toLowerCase();
  const state = makeEmptyState();
  const isFresh = () => state.loggedIn && state.hasUserlist && state.hasPermissions;

  log.info({ username: selfNameLower }, 'Реестр комнаты создан');

  return {
    isFresh,
    setLoggedIn: (value) => {
      state.loggedIn = Boolean(value);
      log.trace({ loggedIn: state.loggedIn, fresh: isFresh() }, 'Изменён признак входа бота');
    },
    applyUserlist: (list) => {
      if (log.isLevelEnabled('trace')) {
        log.trace({ userCount: Array.isArray(list) ? list.length : null, users: short(list), raw: list }, 'Обновление userlist');
      }
      applyUserlist(state, list);
      log.info({ userCount: state.users.size, fresh: isFresh() }, 'Реестр пользователей синхронизирован');
    },
    applyAddUser: (user) => {
      log.trace({ raw: user }, 'Обновление реестра: addUser');
      upsertUser(state.users, user);
    },
    applyUserLeave: (user) => {
      log.trace({ raw: user }, 'Обновление реестра: userLeave');
      deleteUser(state.users, user);
    },
    applySetUserRank: (data) => {
      log.trace({ raw: data }, 'Обновление реестра: setUserRank');
      updateRank(state.users, data);
    },
    applySetPermissions: (perms) => {
      log.trace({ permissionCount: Object.keys(perms || {}).length, raw: perms }, 'Обновление permissions комнаты');
      applyPermissions(state, perms);
      log.info({ fresh: isFresh() }, 'Разрешения комнаты синхронизированы');
    },
    applyPlaylistLocked: (locked) => {
      state.playlistLocked = Boolean(locked);
      log.info({ playlistLocked: state.playlistLocked }, 'Изменена блокировка плейлиста');
    },
    applyChannelOptions: (options) => {
      log.trace({ raw: options }, 'Получены настройки канала');
      applyChannelOptions(state, options);
    },
    reset: () => {
      log.warn({ previousUserCount: state.users.size }, 'Сброс реестра комнаты');
      resetState(state);
    },
    directory: buildDirectory(state, selfNameLower, isFresh),
  };
}

function makeEmptyState() {
  return {
    users: new Map(),
    permissions: {},
    playlistLocked: false,
    openQueue: null,
    loggedIn: false,
    hasUserlist: false,
    hasPermissions: false,
  };
}

function applyUserlist(state, list) {
  state.users.clear();
  if (Array.isArray(list)) {
    for (const user of list) {
      upsertUser(state.users, user);
    }
  }
  state.hasUserlist = true;
}

function upsertUser(users, user) {
  if (!user?.name) {
    log.trace({ raw: user }, 'Пропущен пользователь без имени');
    return;
  }
  const key = user.name.toLowerCase();
  users.set(key, { name: key, rank: user.rank });
}

function deleteUser(users, user) {
  if (!user?.name) return;
  const username = user.name.toLowerCase();
  const existed = users.delete(username);
  log.trace({ username, existed }, 'Пользователь удалён из реестра');
}

function updateRank(users, data) {
  if (!data?.name) return;
  const key = data.name.toLowerCase();
  if (users.has(key)) {
    users.set(key, { name: key, rank: data.rank });
    log.trace({ username: key, rank: data.rank }, 'Ранг пользователя обновлён');
  } else {
    log.trace({ username: key, rank: data.rank }, 'Ранг неизвестного пользователя не сохранён');
  }
}

function applyPermissions(state, perms) {
  state.permissions = perms ? { ...perms } : {};
  state.hasPermissions = true;
}

function applyChannelOptions(state, options) {
  if (typeof options?.openqueue === 'boolean') {
    state.openQueue = options.openqueue;
    log.info({ openqueue: state.openQueue }, 'Обновлён режим открытой очереди');
  }
}

function resetState(state) {
  state.users.clear();
  state.permissions = {};
  state.playlistLocked = false;
  state.openQueue = null;
  state.loggedIn = false;
  state.hasUserlist = false;
  state.hasPermissions = false;
}

function buildDirectory(state, selfNameLower, isFresh) {
  return {
    getUser: (name) => (name ? state.users.get(String(name).toLowerCase()) || null : null),
    getPermissions: () => ({ ...state.permissions }),
    isLocked: () => state.playlistLocked,
    isOpenQueue: () => state.openQueue === true,
    snapshot: () => snapshotDirectory(state, selfNameLower, isFresh),
    isFresh,
    self: () => state.users.get(selfNameLower) || { name: selfNameLower, rank: -1 },
    getUsers: () => Array.from(state.users.values()),
  };
}

function snapshotDirectory(state, selfNameLower, isFresh) {
  const snapshot = {
    fresh: isFresh(),
    users: Array.from(state.users.values()),
    permissions: { ...state.permissions },
    playlistLocked: state.playlistLocked,
    openqueue: state.openQueue,
    self: state.users.get(selfNameLower) || { name: selfNameLower, rank: -1 },
  };
  log.trace({ userCount: snapshot.users.length, fresh: snapshot.fresh, raw: snapshot }, 'Создан снимок реестра');
  return snapshot;
}

export { createRegistry };
