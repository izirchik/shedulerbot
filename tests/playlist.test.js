// tests/playlist.test.js — подтверждение queue и фильтрация чужих queueFail

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPlaylist } from '../src/bot/playlist.js';

function createFakeSocket() {
  const listeners = new Map();

  function on(eventName, listener) {
    const eventListeners = listeners.get(eventName) || [];
    eventListeners.push(listener);
    listeners.set(eventName, eventListeners);
  }

  function off(eventName, listener) {
    const eventListeners = listeners.get(eventName) || [];
    listeners.set(eventName, eventListeners.filter((item) => item !== listener));
  }

  function deliver(eventName, data) {
    const eventListeners = listeners.get(eventName) || [];
    for (const listener of eventListeners) {
      listener(data);
    }
  }

  return { connected: true, on, off, emit: () => {}, deliver };
}

describe('bot/playlist', () => {
  it('игнорирует queueFail другого медиа и ждёт подтверждение своего', async () => {
    const socket = createFakeSocket();
    const playlist = createPlaylist(() => socket, '_testbot');
    const result = playlist.queue({ type: 'yt', id: 'expected' });
    await Promise.resolve();

    socket.deliver('queueFail', { id: 'other', msg: 'чужая ошибка' });
    socket.deliver('queue', {
      item: { queueby: '_testbot', media: { type: 'yt', id: 'expected' }, uid: 42 },
    });

    assert.equal(await result, 42);
  });

  it('отклоняет очередь при queueFail запрошенного медиа', async () => {
    const socket = createFakeSocket();
    const playlist = createPlaylist(() => socket, '_testbot');
    const result = playlist.queue({ type: 'yt', id: 'blocked' });
    await Promise.resolve();

    socket.deliver('queueFail', { id: 'blocked', msg: 'Видео недоступно' });

    await assert.rejects(result, /Видео недоступно/);
  });

  it('очищает таймер при синхронном подтверждении queue', async () => {
    const socket = createFakeSocket();
    socket.emit = (eventName) => {
      socket.deliver(eventName, {
        item: { queueby: '_testbot', media: { type: 'yt', id: 'immediate' }, uid: 43 },
      });
    };
    const playlist = createPlaylist(() => socket, '_testbot');

    assert.equal(await playlist.queue({ type: 'yt', id: 'immediate' }), 43);
  });

  it('считает синхронное исключение emit неопределённым внешним исходом', async () => {
    const socket = createFakeSocket();
    socket.emit = () => {
      throw new Error('socket emit failed');
    };
    const playlist = createPlaylist(() => socket, '_testbot');

    await assert.rejects(
      playlist.queue({ type: 'yt', id: 'emit-error' }),
      (error) => error.externalEffectStarted === true && /socket emit failed/.test(error.message),
    );
  });
});
