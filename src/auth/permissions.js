// src/auth/permissions.js — проверка прав пользователя (MIN_CREATE_RANK и права комнаты) и бота.
// Не обращается к БД и сокетам напрямую; работает только по снимку реестра CyTube и порогу из конфига.

import { createLogger } from '../logger.js';

const log = createLogger('auth/permissions');
// Порог по умолчанию совпадает с модераторским рангом CyTube (1.5).
const DEFAULT_MIN_CREATE_RANK = 1.5;
// Ранг модератора канала в CyTube (Rank.Moderator в calzoneman/sync) для кнопок управления плейлистом.
const MODERATOR_RANK = 2;

/**
 * Создаёт фасад проверки прав для действий календаря.
 * @param {object} directory Реестр состояния комнаты CyTube.
 * @param {{minCreateRank?: number}} [options] Настройки минимального ранга создания событий.
 * @returns {{can: Function}} Объект с методом проверки прав.
 */
function createPermissions(directory, options = {}) {
  const fallbackMinCreateRank = typeof options.minCreateRank === 'number'
    ? options.minCreateRank
    : DEFAULT_MIN_CREATE_RANK;
  const getMinCreateRank = typeof options.getMinCreateRank === 'function'
    ? options.getMinCreateRank
    : () => fallbackMinCreateRank;

  return {
    can: (actor, action, event) => {
      const dynamicRank = getMinCreateRank();
      const minCreateRank = typeof dynamicRank === 'number' && Number.isFinite(dynamicRank)
        ? dynamicRank
        : fallbackMinCreateRank;
      const verdict = checkPermission(directory, minCreateRank, actor, action, event);
      if (log.isLevelEnabled('trace')) {
        log.trace({
          actor,
          action,
          minCreateRank,
          verdict,
          raw: { actor, action, event, minCreateRank, permissions: directory.getPermissions(), bot: directory.self() },
        }, 'Результат проверки разрешения');
      }
      return verdict;
    },
  };
}

/**
 * Проверяет действие по подтверждённой личности, MIN_CREATE_RANK и правам комнаты CyTube.
 * Шаги: обход для admin → свежесть реестра → ветвление по типу операции.
 * @param {object} directory Реестр CyTube с рангами и правами комнаты.
 * @param {number} minCreateRank Минимальный ранг пользователя для создания своих событий и skip_current.
 * @param {object | null} actor Подтверждённый пользователь либо внутренний admin actor.
 * @param {string} action Операция календаря.
 * @param {object | null} event Событие, для которого проверяется право.
 * @returns {{ok: boolean, code?: string, message?: string}} Вердикт проверки прав.
 */
function checkPermission(directory, minCreateRank, actor, action, event) {
  if (actor?.isAdmin) return allow();
  if (!actor || !directory.isFresh()) return deny('not_authorized', 'Требуется подтверждённая личность');
  if (action === 'create') return checkCreatePermission(directory, minCreateRank, actor, event);
  if (action === 'edit' || action === 'cancel') return checkChangePermission(directory, minCreateRank, actor, action, event);
  if (action === 'deletePast') return checkBothRanks(directory, actor, 'playlistdelete');
  if (action === 'togglePlaceholderSkip') return checkModeratorRank(actor);
  return deny('forbidden', 'Неизвестное действие');
}

/**
 * Проверяет наличие у пользователя ранга модератора канала CyTube (>= 2) для управления автоскипом заглушки.
 * @param {object} actor Подтверждённый пользователь комнаты.
 * @returns {{ok: boolean, code?: string, message?: string}} Вердикт по рангу модератора.
 */
function checkModeratorRank(actor) {
  if (typeof actor?.rank !== 'number' || actor.rank < MODERATOR_RANK) {
    log.trace({ requiredRank: MODERATOR_RANK, actorRank: actor?.rank }, 'Пользователю недостаточно ранга модератора');
    return deny('forbidden', 'Переключение автоскипа видео-заглушки доступно только модераторам');
  }
  return allow();
}

/**
 * Проверяет право создания события: ранг пользователя >= MIN_CREATE_RANK (включая skip_current)
 * и наличие у самого бота прав CyTube на добавление следующим элементом и переход.
 * @param {object} directory Реестр CyTube.
 * @param {number} minCreateRank Минимальный ранг пользователя из конфигурации.
 * @param {object} actor Подтверждённый пользователь.
 * @param {object | null} event Проверяемое событие.
 * @returns {{ok: boolean, code?: string, message?: string}} Вердикт проверки.
 */
function checkCreatePermission(directory, minCreateRank, actor, event) {
  const actorResult = checkActorMinRank(actor, minCreateRank);
  if (!actorResult.ok) return actorResult;
  if (event?.kind === 'command') {
    if (!shouldSkipCurrent(event)) return allow();
    return checkBotPlaylistPermission(directory, 'playlistjump');
  }

  const addResult = checkBotPlaylistPermission(directory, 'playlistadd');
  if (!addResult.ok) return addResult;
  const nextResult = checkBotPlaylistPermission(directory, 'playlistnext');
  if (!nextResult.ok) return nextResult;
  if (!shouldSkipCurrent(event)) return allow();
  return checkBotPlaylistPermission(directory, 'playlistjump');
}

/**
 * Проверяет минимальный ранг пользователя для создания и изменения собственных событий.
 * @param {object} actor Подтверждённый пользователь.
 * @param {number} minCreateRank Порог ранга из MIN_CREATE_RANK.
 * @returns {{ok: boolean, code?: string, message?: string}} Вердикт по рангу пользователя.
 */
function checkActorMinRank(actor, minCreateRank) {
  if (actor.rank < minCreateRank) {
    log.trace({ minCreateRank, actorRank: actor.rank }, 'Пользователю недостаточно ранга по MIN_CREATE_RANK');
    return deny('forbidden', `Недостаточен ранг пользователя (нужен не ниже ${minCreateRank})`);
  }
  return allow();
}

/**
 * Определяет, запрашивает ли событие прерывание текущего элемента.
 * @param {object | null} event Данные события.
 * @returns {boolean} Признак включённого skip_current.
 */
function shouldSkipCurrent(event) {
  return event?.skip_current === true || event?.skipCurrent === true;
}

/**
 * Проверяет право на изменение или отмену: для автора — по MIN_CREATE_RANK, для чужих — по playlistdelete.
 * @param {object} directory Реестр CyTube.
 * @param {number} minCreateRank Минимальный ранг создания из конфигурации.
 * @param {object} actor Подтверждённый пользователь.
 * @param {string} action Действие ('edit' или 'cancel').
 * @param {object | null} event Существующее или объединённое событие.
 * @returns {{ok: boolean, code?: string, message?: string}} Вердикт проверки.
 */
function checkChangePermission(directory, minCreateRank, actor, action, event) {
  if (isEventOwner(actor, event)) {
    if (action === 'cancel') return checkActorMinRank(actor, minCreateRank);
    return checkCreatePermission(directory, minCreateRank, actor, event);
  }
  return checkBothRanks(directory, actor, 'playlistdelete');
}

/**
 * Сравнивает автора события с текущим пользователем без учёта регистра.
 * @param {object} actor Подтверждённый пользователь.
 * @param {object | null} event Проверяемое событие.
 * @returns {boolean} True, если событие создано этим пользователем.
 */
function isEventOwner(actor, event) {
  return String(actor.username).toLowerCase() === String(event?.created_by).toLowerCase();
}

/**
 * Проверяет право плейлиста у бота по правилам CyTube (hasPermission в calzoneman/sync):
 * при открытой очереди достаточно выполнения oplaylist* ИЛИ базового playlist*.
 * @param {object} directory Реестр CyTube.
 * @param {string} baseName Базовое имя права (playlistadd, playlistnext, playlistjump).
 * @returns {{ok: boolean, code?: string, message?: string}} Вердикт по правам бота.
 */
function checkBotPlaylistPermission(directory, baseName) {
  const permissions = directory.getPermissions();
  const botRank = directory.self().rank;
  const openName = `o${baseName}`;

  if (directory.isOpenQueue() && typeof permissions[openName] === 'number' && botRank >= permissions[openName]) {
    return allow();
  }
  if (typeof permissions[baseName] === 'number' && botRank >= permissions[baseName]) {
    return allow();
  }

  const reportedName = directory.isOpenQueue() && typeof permissions[openName] === 'number' ? openName : baseName;
  if (typeof permissions[reportedName] !== 'number') {
    log.trace({ permissionName: reportedName, botRank }, 'Разрешение для бота отсутствует в настройках комнаты');
    return deny('forbidden', `В комнате нет права ${reportedName}`);
  }
  log.trace({ permissionName: reportedName, requiredRank: permissions[reportedName], botRank }, 'Боту недостаточно ранга');
  return deny('forbidden', `У бота нет права ${reportedName}`);
}

/**
 * Проверяет конкретное разрешение комнаты одновременно у пользователя и у бота.
 * @param {object} directory Реестр CyTube.
 * @param {object} actor Подтверждённый пользователь.
 * @param {string} permissionName Имя разрешения в setPermissions.
 * @returns {{ok: boolean, code?: string, message?: string}} Вердикт проверки.
 */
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

/**
 * Формирует положительный вердикт проверки прав.
 * @returns {{ok: true}} Разрешающий ответ.
 */
function allow() {
  return { ok: true };
}

/**
 * Формирует отказ проверки прав с кодом и текстом причины.
 * @param {string} code Код отказа.
 * @param {string} message Понятное описание причины отказа.
 * @returns {{ok: false, code: string, message: string}} Запрещающий ответ.
 */
function deny(code, message) {
  return { ok: false, code, message };
}

export { createPermissions };
