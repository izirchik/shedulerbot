// src/auth/index.js — одноразовые challenge и grants, связанные с Socket.IO-сокетом.

import { randomBytes } from 'node:crypto';
import { createPermissions } from './permissions.js';

const CHALLENGE_TTL_MS = 60_000;

function createAuth({ directory, now = () => Date.now() }) {
  const challenges = new Map();
  const grants = new Map();
  const permissions = createPermissions(directory);

  return {
    requestChallenge: (socketId) => requestChallenge(challenges, socketId, now),
    handleProof: (text, username) => handleProof(challenges, grants, directory, text, username, now),
    getActor: (socketId) => getActor(grants, directory, socketId),
    forgetSocket: (socketId) => forgetSocket(challenges, grants, socketId),
    can: permissions.can,
  };
}

function requestChallenge(challenges, socketId, now) {
  removeExpiredChallenges(challenges, now());
  const code = randomBytes(16).toString('hex');
  challenges.set(code, { socketId, expiresAt: now() + CHALLENGE_TTL_MS });
  return code;
}

function handleProof(challenges, grants, directory, text, username, now) {
  const code = parseChallenge(text);
  if (!code) return { ok: false, code: 'invalid', message: 'Неверный формат подтверждения' };
  const challenge = challenges.get(code);
  challenges.delete(code);
  if (!challenge) return { ok: false, code: 'not_found', message: 'Подтверждение не найдено' };
  if (challenge.expiresAt < now()) return { ok: false, code: 'expired', socketId: challenge.socketId, message: 'Подтверждение истекло' };
  if (!directory.isFresh()) return { ok: false, code: 'bot_offline', socketId: challenge.socketId, message: 'Реестр бота не готов' };
  const user = directory.getUser(username);
  if (!user) return { ok: false, code: 'not_authorized', socketId: challenge.socketId, message: 'Пользователь не найден в комнате' };
  grants.set(challenge.socketId, user.name);
  return { ok: true, socketId: challenge.socketId, actor: { username: user.name, rank: user.rank } };
}

function getActor(grants, directory, socketId) {
  const username = grants.get(socketId);
  if (!username || !directory.isFresh()) return null;
  const user = directory.getUser(username);
  if (!user) return null;
  return { username: user.name, rank: user.rank };
}

function forgetSocket(challenges, grants, socketId) {
  grants.delete(socketId);
  for (const [code, challenge] of challenges) {
    if (challenge.socketId === socketId) challenges.delete(code);
  }
}

function removeExpiredChallenges(challenges, currentTime) {
  for (const [code, challenge] of challenges) {
    if (challenge.expiresAt < currentTime) challenges.delete(code);
  }
}

function parseChallenge(text) {
  const match = /^AUTH:([0-9a-f]{32})$/.exec(text || '');
  return match ? match[1] : null;
}

export { createAuth };
