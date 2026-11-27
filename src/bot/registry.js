// src/bot/registry.js — реестр пользователей, рангов, permissions и блокировки плейлиста
// Имена хранятся в нижнем регистре; fresh = вошёл && userlist && permissions.

/** Создаёт реестр состояния комнаты CyTube. */
function createRegistry(selfUsername) {
  const selfNameLower = (selfUsername || '').toLowerCase();
  const state = makeEmptyState();
  const isFresh = () => state.loggedIn && state.hasUserlist && state.hasPermissions;

  return {
    isFresh,
    setLoggedIn: (value) => { state.loggedIn = Boolean(value); },
    applyUserlist: (list) => applyUserlist(state, list),
    applyAddUser: (user) => upsertUser(state.users, user),
    applyUserLeave: (user) => deleteUser(state.users, user),
    applySetUserRank: (data) => updateRank(state.users, data),
    applySetPermissions: (perms) => applyPermissions(state, perms),
    applyPlaylistLocked: (locked) => { state.playlistLocked = Boolean(locked); },
    applyChannelOptions: (options) => applyChannelOptions(state, options),
    reset: () => resetState(state),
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
  if (!user?.name) return;
  const key = user.name.toLowerCase();
  users.set(key, { name: key, rank: user.rank });
}

function deleteUser(users, user) {
  if (!user?.name) return;
  users.delete(user.name.toLowerCase());
}

function updateRank(users, data) {
  if (!data?.name) return;
  const key = data.name.toLowerCase();
  if (users.has(key)) {
    users.set(key, { name: key, rank: data.rank });
  }
}

function applyPermissions(state, perms) {
  state.permissions = perms ? { ...perms } : {};
  state.hasPermissions = true;
}

function applyChannelOptions(state, options) {
  if (typeof options?.openqueue === 'boolean') {
    state.openQueue = options.openqueue;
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
  return {
    fresh: isFresh(),
    users: Array.from(state.users.values()),
    permissions: { ...state.permissions },
    playlistLocked: state.playlistLocked,
    openqueue: state.openQueue,
    self: state.users.get(selfNameLower) || { name: selfNameLower, rank: -1 },
  };
}

export { createRegistry };
