// tests/engine.test.js — тесты движка планировщика с поддельным временем и playlist

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/scheduler/engine.js';

function makeFakeDb(overrides = {}) {
  const calls = [];
  return {
    calls,
    markMissedEvents: () => Promise.resolve([]),
    failStuckProcessing: () => Promise.resolve([]),
    claimNextEvent: () => Promise.resolve(null),
    markCompleted: (id) => { calls.push(['completed', id]); return Promise.resolve({ id, status: 'completed' }); },
    markFailed: (id, msg) => { calls.push(['failed', id, msg]); return Promise.resolve({ id, status: 'failed', error_message: msg }); },
    requeueEvent: (id, msg) => { calls.push(['requeued', id, msg]); return Promise.resolve({ id, status: 'scheduled', error_message: msg }); },
    ...overrides,
  };
}

function makeFakeBot({ ready = true, queueFn, playFn } = {}) {
  return {
    isReady: () => ready,
    playlist: {
      queue: queueFn || (() => Promise.resolve(42)),
      play: playFn || (() => Promise.resolve(42)),
    },
  };
}

const BASE_CONFIG = { schedulerTickMs: 2000, misfireGraceSec: 300 };

describe('scheduler/engine - misfire и оффлайн бот', () => {
  it('помечает missed и stuck даже при оффлайн-боте, но не делает claim', async () => {
    let claimed = false;
    const changes = [];
    const db = makeFakeDb({
      markMissedEvents: () => Promise.resolve([{ id: 'm1', status: 'missed' }]),
      failStuckProcessing: () => Promise.resolve([{ id: 's1', status: 'failed' }]),
      claimNextEvent: () => { claimed = true; return Promise.resolve(null); },
    });
    const engine = createEngine({ db, bot: makeFakeBot({ ready: false }), config: BASE_CONFIG, onChange: (t, e) => changes.push([t, e.id]) });

    await engine.tick();
    assert.equal(claimed, false);
    assert.deepEqual(changes, [['upsert', 'm1'], ['upsert', 's1']]);
  });
});

describe('scheduler/engine - выполнение media и skip_current', () => {
  it('ставит видео в конец очереди и помечает completed', async () => {
    const queueCalls = [];
    const event = { id: 'e1', kind: 'media', media_type: 'yt', media_id: 'abc12345678', skip_current: false, attempts: 1, start_at: '2026-11-26T17:00:00Z' };
    const db = makeFakeDb({ claimNextEvent: () => Promise.resolve(event) });
    const bot = makeFakeBot({ queueFn: (m, opts) => { queueCalls.push([m, opts]); return Promise.resolve(101); } });
    const engine = createEngine({ db, bot, config: BASE_CONFIG });

    await engine.tick();
    assert.deepEqual(queueCalls, [[{ type: 'yt', id: 'abc12345678' }, { pos: 'end', temp: true }]]);
    assert.deepEqual(db.calls, [['completed', 'e1']]);
  });

  it('при skip_current=true ставит pos:next и вызывает play(uid)', async () => {
    const ops = [];
    const event = { id: 'e2', kind: 'media', media_type: 'yt', media_id: 'abc12345678', skip_current: true, attempts: 1, start_at: '2026-11-26T17:00:00Z' };
    const db = makeFakeDb({ claimNextEvent: () => Promise.resolve(event) });
    const bot = makeFakeBot({
      queueFn: (_m, opts) => { ops.push(['queue', opts.pos]); return Promise.resolve(77); },
      playFn: (uid) => { ops.push(['play', uid]); return Promise.resolve(uid); },
    });
    const engine = createEngine({ db, bot, config: BASE_CONFIG });

    await engine.tick();
    assert.deepEqual(ops, [['queue', 'next'], ['play', 77]]);
    assert.deepEqual(db.calls, [['completed', 'e2']]);
  });
});

describe('scheduler/engine - ретраи и ошибки', () => {
  it('делает ретрай при временной ошибке (таймаут) если attempts < 3 и окно не вышло', async () => {
    const event = { id: 'e3', kind: 'media', media_type: 'yt', media_id: 'abc', skip_current: false, attempts: 1, start_at: '2026-11-26T17:00:00Z' };
    const db = makeFakeDb({ claimNextEvent: () => Promise.resolve(event) });
    const bot = makeFakeBot({ queueFn: () => Promise.reject(new Error('Таймаут ожидания подтверждения queue (10 с)')) });
    const engine = createEngine({ db, bot, config: BASE_CONFIG, now: () => new Date('2026-11-26T17:01:00Z') });

    await engine.tick();
    assert.equal(db.calls[0][0], 'requeued');
  });

  it('помечает failed при исчерпании попыток или истечении окна', async () => {
    const event = { id: 'e4', kind: 'media', media_type: 'yt', media_id: 'abc', skip_current: false, attempts: 3, start_at: '2026-11-26T17:00:00Z' };
    const db = makeFakeDb({ claimNextEvent: () => Promise.resolve(event) });
    const bot = makeFakeBot({ queueFn: () => Promise.reject(new Error('Таймаут ожидания')) });
    const engine = createEngine({ db, bot, config: BASE_CONFIG, now: () => new Date('2026-11-26T17:01:00Z') });

    await engine.tick();
    assert.equal(db.calls[0][0], 'failed');
  });

  it('помечает failed сразу при постоянной ошибке (queueFail)', async () => {
    const event = { id: 'e5', kind: 'media', media_type: 'yt', media_id: 'bad', skip_current: false, attempts: 1, start_at: '2026-11-26T17:00:00Z' };
    const db = makeFakeDb({ claimNextEvent: () => Promise.resolve(event) });
    const bot = makeFakeBot({ queueFn: () => Promise.reject(new Error('Video not found')) });
    const engine = createEngine({ db, bot, config: BASE_CONFIG, now: () => new Date('2026-11-26T17:01:00Z') });

    await engine.tick();
    assert.deepEqual(db.calls, [['failed', 'e5', 'Video not found']]);
  });
});
