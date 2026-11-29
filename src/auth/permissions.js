// src/auth/permissions.js — проверка прав пользователя и бота по permissions комнаты.

import { createLogger } from '../logger.js';

const log = createLogger('auth/permissions');

function createPermissions(directory) {
  return {
    can: (actor, action, event) => {
      const verdict = checkPermission(directory, actor, action, event);
      if (log.isLevelEnabled('trace')) {
        log.trace({
          actor,
          action,
          verdict,
          raw: { actor, action, event, permissions: directory.getPermissions(), bot: directory.self() },
        }, 'Результат проверки разрешения');
      }
      return verdict;
    },
  };
}

/**
 * Проверяет действие по подтверждённой личности и актуальным permissions комнаты.
 * @param {object} directory Реестр CyTube с рангами и правами комнаты.
 * @param {object | null} actor Подтверждённый пользователь либо внутренний admin actor.
 * @param {string} action Операция календаря.
 * @param {object | null} event Событие, для которого проверяется право.
 * @returns {{ok: boolean, code?: string, message?: string}} Вердикт проверки прав.
 */
function checkPermission(directory, actor, action, event) {
  if (actor?.isAdmin) return allow();
  if (!actor || !directory.isFresh()) return deny('not_authorized', 'Требуется подтверждённая личность');
  if (action === 'create') return checkCreatePermission(directory, actor, event);
  if (action === 'edit' || action === 'cancel') return checkChangePermission(directory, actor, event);
  if (action === 'deletePast') return checkBothRanks(directory, actor, 'playlistdelete');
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
  if (typeof requiredRank !== 'number') {
    log.trace({ permissionName, actorRank: actor.rank }, 'Разрешение отсутствует в настройках комнаты');
    return deny('forbidden', `В комнате нет права ${permissionName}`);
  }
  if (actor.rank < requiredRank) {
    log.trace({ permissionName, requiredRank, actorRank: actor.rank }, 'Пользователю недостаточно ранга');
    return deny('forbidden', `Недостаточен ранг для ${permissionName}`);
  }

  const botRank = directory.self().rank;
  if (botRank < requiredRank) {
    log.trace({ permissionName, requiredRank, actorRank: actor.rank, botRank }, 'Боту недостаточно ранга');
    return deny('forbidden', `У бота нет права ${permissionName}`);
  }
  return allow();
}

function allow() {
  return { ok: true };
}

function deny(code, message) {
  return { ok: false, code, message };
}

export { createPermissions };
