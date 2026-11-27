// src/auth/permissions.js — проверка прав пользователя и бота по permissions комнаты.

function createPermissions(directory) {
  return { can: (actor, action, event) => checkPermission(directory, actor, action, event) };
}

function checkPermission(directory, actor, action, event) {
  if (actor?.isAdmin) return allow();
  if (!actor || !directory.isFresh()) return deny('not_authorized', 'Требуется подтверждённая личность');
  if (action === 'create') return checkCreatePermission(directory, actor, event);
  if (action === 'edit' || action === 'cancel') return checkChangePermission(directory, actor, event);
  return deny('forbidden', 'Неизвестное действие');
}

function checkCreatePermission(directory, actor, event) {
  const addPermission = directory.isOpenQueue() ? 'oplaylistadd' : 'playlistadd';
  const addResult = checkBothRanks(directory, actor, addPermission);
  if (!addResult.ok) return addResult;
  if (!shouldSkipCurrent(event)) return allow();
  const nextResult = checkBothRanks(directory, actor, 'playlistnext');
  if (!nextResult.ok) return nextResult;
  return checkBothRanks(directory, actor, 'playlistjump');
}

function shouldSkipCurrent(event) {
  return event?.skip_current === true || event?.skipCurrent === true;
}

function checkChangePermission(directory, actor, event) {
  if (isEventOwner(actor, event)) return checkCreatePermission(directory, actor, event);
  return checkBothRanks(directory, actor, 'playlistdelete');
}

function isEventOwner(actor, event) {
  return String(actor.username).toLowerCase() === String(event?.created_by).toLowerCase();
}

function checkBothRanks(directory, actor, permissionName) {
  const requiredRank = directory.getPermissions()[permissionName];
  if (typeof requiredRank !== 'number') return deny('forbidden', `В комнате нет права ${permissionName}`);
  if (actor.rank < requiredRank) return deny('forbidden', `Недостаточен ранг для ${permissionName}`);
  if (directory.self().rank < requiredRank) return deny('forbidden', `У бота нет права ${permissionName}`);
  return allow();
}

function allow() {
  return { ok: true };
}

function deny(code, message) {
  return { ok: false, code, message };
}

export { createPermissions };
