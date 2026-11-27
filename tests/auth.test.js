// tests/auth.test.js — одноразовые подтверждения личности и права CyTube.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createAuth } from '../src/auth/index.js';
import { createPermissions } from '../src/auth/permissions.js';

function createDirectory({ fresh = true, openQueue = false } = {}) {
  const users = new Map([['alice', { name: 'alice', rank: 2 }], ['bot', { name: 'bot', rank: 2 }]]);
  return {
    isFresh: () => fresh,
    isOpenQueue: () => openQueue,
    getUser: (name) => users.get(String(name).toLowerCase()) || null,
    getPermissions: () => ({ playlistadd: 1.5, oplaylistadd: 1, playlistnext: 1.5, playlistjump: 1.5, playlistdelete: 2 }),
    self: () => users.get('bot'),
  };
}

describe('auth/challenges', () => {
  it('выдаёт одноразовый grant только пользователю из свежего реестра', () => {
    const auth = createAuth({ directory: createDirectory() });
    const challenge = auth.requestChallenge('socket-1');
    const result = auth.handleProof(`AUTH:${challenge}`, 'Alice');

    assert.deepEqual(result, { ok: true, socketId: 'socket-1', actor: { username: 'alice', rank: 2 } });
    assert.deepEqual(auth.getActor('socket-1'), { username: 'alice', rank: 2 });
    assert.equal(auth.handleProof(`AUTH:${challenge}`, 'Alice').ok, false);
  });

  it('отклоняет истёкший challenge и удаляет grant при disconnect', () => {
    let currentTime = 0;
    const auth = createAuth({ directory: createDirectory(), now: () => currentTime });
    const expired = auth.requestChallenge('socket-expired');
    currentTime = 60_001;
    assert.equal(auth.handleProof(`AUTH:${expired}`, 'Alice').code, 'expired');

    const active = auth.requestChallenge('socket-active');
    auth.handleProof(`AUTH:${active}`, 'Alice');
    auth.forgetSocket('socket-active');
    assert.equal(auth.getActor('socket-active'), null);
  });
});

describe('auth/permissions', () => {
  it('проверяет права пользователя и бота для skip_current', () => {
    const permissions = createPermissions(createDirectory());
    assert.deepEqual(permissions.can({ username: 'alice', rank: 2 }, 'create', { skip_current: true }), { ok: true });
  });

  it('требует playlistdelete для изменения чужого события', () => {
    const permissions = createPermissions(createDirectory());
    const result = permissions.can({ username: 'alice', rank: 1.5 }, 'cancel', { created_by: 'bob' });
    assert.equal(result.code, 'forbidden');
  });
});
