// src/auth/index.js — одноразовые challenge и grants, связанные с Socket.IO-сокетом.

import { randomBytes } from 'node:crypto';
import { createPermissions } from './permissions.js';
import { createLogger } from '../logger.js';

const log = createLogger('auth');
const CHALLENGE_TTL_MS = 60_000;

function createAuth({ directory, minCreateRank, now = () => Date.now() }) {
  const challenges = new Map();
  const grants = new Map();
  const permissions = createPermissions(directory, { minCreateRank });

  log.trace({}, 'Модуль авторизации создан');

  return {
    requestChallenge: (socketId) => requestChallenge(challenges, socketId, now),
    handleProof: (text, username) => handleProof(challenges, grants, directory, permissions, text, username, now),
    getActor: (socketId) => getActor(grants, directory, permissions, socketId),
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
 * Проверяет PM challenge и возвращает actor с capability для показа админских действий.
 * @param {Map<string, {socketId: string, expiresAt: number}>} challenges Одноразовые challenge сокетов.
 * @param {Map<string, string>} grants Подтверждённые имена пользователей по socket id.
 * @param {object} directory Реестр пользователей и актуальных прав комнаты.
 * @param {object} permissions Фасад проверки разрешения playlistdelete.
 * @param {string} text Текст PM-подтверждения.
 * @param {string} username Имя отправителя PM.
 * @param {() => number} now Источник текущего времени в epoch миллисекундах.
 * @returns {object} Результат проверки с actor либо безопасным кодом отказа.
 */
function handleProof(challenges, grants, directory, permissions, text, username, now) {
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
  return { ok: true, socketId: challenge.socketId, actor: createActor(user, permissions) };
}

/**
 * Возвращает текущий подтверждённый actor и пересчитывает его UI capability.
 * @param {Map<string, string>} grants Подтверждённые имена пользователей по socket id.
 * @param {object} directory Реестр пользователей и актуальных прав комнаты.
 * @param {object} permissions Фасад проверки разрешения playlistdelete.
 * @param {string} socketId Идентификатор подключённого клиента.
 * @returns {object | null} Actor из текущего реестра либо null без действующего grant.
 */
function getActor(grants, directory, permissions, socketId) {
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
  return createActor(user, permissions);
}

/**
 * Создаёт проверенную личность и вычисляет право на удаление незапланированных событий.
 * @param {object} user Пользователь из актуального реестра CyTube.
 * @param {object} permissions Фасад проверки прав комнаты.
 * @returns {{username: string, rank: number, canDeleteNonScheduledEvents: boolean}} Личность и UI-подсказка о праве удаления.
 */
function createActor(user, permissions) {
  const actor = { username: user.name, rank: user.rank };
  const verdict = permissions.can(actor, 'deletePast', {});
  return { ...actor, canDeleteNonScheduledEvents: verdict.ok };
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
