// src/auth/index.js — одноразовые challenge и grants, связанные с Socket.IO-сокетом.

import { randomBytes } from 'node:crypto';
import { createPermissions } from './permissions.js';
import { createLogger } from '../logger.js';

const log = createLogger('auth');
// Время жизни одноразового challenge авторизации; единица — мс.
const CHALLENGE_TTL_MS = 60_000;
// Порог минимального ранга по умолчанию совпадает с модераторским рангом CyTube (1.5).
const DEFAULT_MIN_CREATE_RANK = 1.5;

function createAuth({ directory, minCreateRank, getMinCreateRank = null, now = () => Date.now() }) {
  const challenges = new Map();
  const grants = new Map();
  const fallbackMinCreateRank = typeof minCreateRank === 'number'
    ? minCreateRank
    : DEFAULT_MIN_CREATE_RANK;
  const resolveMinCreateRank = () => {
    if (typeof getMinCreateRank === 'function') {
      const dynamicValue = getMinCreateRank();
      if (typeof dynamicValue === 'number' && Number.isFinite(dynamicValue)) return dynamicValue;
    }
    return fallbackMinCreateRank;
  };
  const permissions = createPermissions(directory, {
    minCreateRank: fallbackMinCreateRank,
    getMinCreateRank: resolveMinCreateRank,
  });

  log.trace({}, 'Модуль авторизации создан');

  return {
    requestChallenge: (socketId) => requestChallenge(challenges, socketId, now),
    handleProof: (text, username) => handleProof(challenges, grants, directory, permissions, resolveMinCreateRank(), text, username, now),
    getActor: (socketId) => getActor(grants, directory, permissions, resolveMinCreateRank(), socketId),
    forgetSocket: (socketId) => forgetSocket(challenges, grants, socketId),
    can: permissions.can,
  };
}

function requestChallenge(challenges, socketId, now) {
  removeExpiredChallenges(challenges, now());
  const code = randomBytes(16).toString('hex');
  challenges.set(code, { socketId, expiresAt: now() + CHALLENGE_TTL_MS });
  log.trace({ socketId, expiresAt: now() + CHALLENGE_TTL_MS, raw: { challenge: code } }, 'Создан challenge авторизации');
  return code;
}

/**
 * Проверяет PM challenge и возвращает actor с capability для показа действий в UI.
 * @param {Map<string, {socketId: string, expiresAt: number}>} challenges Одноразовые challenge сокетов.
 * @param {Map<string, string>} grants Подтверждённые имена пользователей по socket id.
 * @param {object} directory Реестр пользователей и актуальных прав комнаты.
 * @param {object} permissions Фасад проверки разрешения playlistdelete.
 * @param {number} minCreateRank Минимальный ранг пользователя для создания и редактирования событий.
 * @param {string} text Текст PM-подтверждения.
 * @param {string} username Имя отправителя PM.
 * @param {() => number} now Источник текущего времени в epoch миллисекундах.
 * @returns {object} Результат проверки с actor либо безопасным кодом отказа.
 */
function handleProof(challenges, grants, directory, permissions, minCreateRank, text, username, now) {
  log.trace({ username, raw: { text, username } }, 'Получено подтверждение личности');
  const code = parseChallenge(text);
  if (!code) {
    log.warn({ username }, 'Отклонено подтверждение с неверным форматом');
    return { ok: false, code: 'invalid', message: 'Неверный формат подтверждения' };
  }

  const challenge = challenges.get(code);
  challenges.delete(code);
  if (!challenge) {
    log.warn({ username }, 'Challenge не найден или уже использован');
    if (log.isLevelEnabled('trace')) {
      log.trace({ username, raw: { code } }, 'Неизвестный или повторно использованный challenge');
    }
    return { ok: false, code: 'not_found', message: 'Подтверждение не найдено' };
  }
  if (challenge.expiresAt < now()) {
    log.warn({ username, socketId: challenge.socketId, expiresAt: challenge.expiresAt }, 'Срок действия challenge истёк');
    return { ok: false, code: 'expired', socketId: challenge.socketId, message: 'Подтверждение истекло' };
  }
  if (!directory.isFresh()) {
    log.warn({ username, socketId: challenge.socketId }, 'Нельзя подтвердить личность: реестр бота не готов');
    return { ok: false, code: 'bot_offline', socketId: challenge.socketId, message: 'Реестр бота не готов' };
  }

  const user = directory.getUser(username);
  if (!user) {
    log.warn({ username, socketId: challenge.socketId }, 'Пользователь не найден в реестре комнаты');
    return { ok: false, code: 'not_authorized', socketId: challenge.socketId, message: 'Пользователь не найден в комнате' };
  }

  grants.set(challenge.socketId, user.name);
  log.info({ socketId: challenge.socketId, username: user.name, rank: user.rank }, 'Пользователь подтвердил личность');
  return { ok: true, socketId: challenge.socketId, actor: createActor(user, permissions, minCreateRank) };
}

/**
 * Возвращает текущий подтверждённый actor и пересчитывает его UI capability.
 * @param {Map<string, string>} grants Подтверждённые имена пользователей по socket id.
 * @param {object} directory Реестр пользователей и актуальных прав комнаты.
 * @param {object} permissions Фасад проверки разрешения playlistdelete.
 * @param {number} minCreateRank Минимальный ранг пользователя для создания и редактирования событий.
 * @param {string} socketId Идентификатор подключённого клиента.
 * @returns {object | null} Actor из текущего реестра либо null без действующего grant.
 */
function getActor(grants, directory, permissions, minCreateRank, socketId) {
  const username = grants.get(socketId);
  if (!username || !directory.isFresh()) {
    log.trace({ socketId, hasGrant: Boolean(username), registryFresh: directory.isFresh() }, 'Нет действующего grant для сокета');
    return null;
  }

  const user = directory.getUser(username);
  if (!user) {
    log.trace({ socketId, username }, 'Пользователь с grant отсутствует в реестре');
    return null;
  }

  log.debug({ socketId, username: user.name, rank: user.rank }, 'Получен actor для сокета');
  return createActor(user, permissions, minCreateRank);
}

/**
 * Создаёт проверенную личность и вычисляет UI-подсказки по правам редактирования и удаления.
 * @param {object} user Пользователь из актуального реестра CyTube.
 * @param {object} permissions Фасад проверки прав комнаты.
 * @param {number} minCreateRank Минимальный ранг пользователя из MIN_CREATE_RANK.
 * @returns {{username: string, rank: number, canCreateEvents: boolean, canDeleteNonScheduledEvents: boolean}} Личность и UI-подсказки прав.
 */
function createActor(user, permissions, minCreateRank) {
  const actor = { username: user.name, rank: user.rank };
  const verdict = permissions.can(actor, 'deletePast', {});
  return {
    ...actor,
    canCreateEvents: typeof user.rank === 'number' && user.rank >= minCreateRank,
    canDeleteNonScheduledEvents: verdict.ok,
  };
}

function forgetSocket(challenges, grants, socketId) {
  const hadGrant = grants.delete(socketId);
  let removedChallenges = 0;
  for (const [code, challenge] of challenges) {
    if (challenge.socketId === socketId) {
      challenges.delete(code);
      removedChallenges += 1;
    }
  }
  log.trace({ socketId, hadGrant, removedChallenges }, 'Состояние авторизации сокета очищено');
}

function removeExpiredChallenges(challenges, currentTime) {
  let removedCount = 0;
  for (const [code, challenge] of challenges) {
    if (challenge.expiresAt < currentTime) {
      challenges.delete(code);
      removedCount += 1;
    }
  }
  if (removedCount > 0) log.trace({ removedCount }, 'Удалены истёкшие challenge');
}

function parseChallenge(text) {
  const match = /^Авторизация для редактирования календаря\. Key: ([0-9a-f]{32})$/.exec(text || '');
  return match ? match[1] : null;
}

export { createAuth };
