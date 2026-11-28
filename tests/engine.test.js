// tests/engine.test.js — тесты RAM-движка планировщика и границ безопасного повтора.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/scheduler/engine.js';

function makeFakeDb(overrides = {}) {
  const calls = [];
  return {
    calls,
    markMissedEvents: () => Promise.resolve([]),
    claimNextEvent: () => Promise.resolve(null),
    getNextScheduledEvent: () => null,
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

const BASE_CONFIG = { schedulerRetryDelayMs: 2000, misfireGraceSec: 300 };

function createFakeTimers() {
  const timers = [];
  return {
    timers,
    setTimer: (callback, delayMs) => {
      const timer = { callback, delayMs, isCancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.isCancelled = true; },
  };
}

describe('scheduler/engine - misfire и оффлайн бот', () => {
  it('помечает missed при оффлайн-боте, но не делает claim', async () => {
    let claimed = false;
    const changes = [];
    const db = makeFakeDb({
      markMissedEvents: () => Promise.resolve([{ id: 'm1', status: 'missed' }]),
      claimNextEvent: () => { claimed = true; return Promise.resolve(null); },
    });
    const engine = createEngine({ store: db, bot: makeFakeBot({ ready: false }), config: BASE_CONFIG, onChange: (t, e) => changes.push([t, e.id]) });

    await engine.tick();
    assert.equal(claimed, false);
    assert.deepEqual(changes, [['upsert', 'm1']]);
  });
});

describe('scheduler/engine - nearest-event timer', () => {
  it('планирует ближайший event и пересчитывает таймер после изменения RAM-очереди', async () => {
    let nextEvent = { id: 'later', start_at: new Date('2026-11-27T12:10:00.000Z') };
    const timers = createFakeTimers();
    const engine = createEngine({
      store: makeFakeDb({ getNextScheduledEvent: () => nextEvent }),
      bot: makeFakeBot(),
      config: BASE_CONFIG,
      now: () => new Date('2026-11-27T12:00:00.000Z'),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    engine.start();
    assert.equal(timers.timers[0].delayMs, 600_000);

    nextEvent = { id: 'earlier', start_at: new Date('2026-11-27T12:02:00.000Z') };
    engine.reschedule();
    assert.equal(timers.timers[0].isCancelled, true);
    assert.equal(timers.timers[1].delayMs, 120_000);
    await engine.stop();
  });

  it('не устанавливает idle polling и перепланирует offline event на срок grace', async () => {
    let nextEvent = null;
    let isReady = false;
    const timers = createFakeTimers();
    const bot = {
      isReady: () => isReady,
      playlist: { queue: async () => 1, play: async () => 1 },
    };
    const offlineEngine = createEngine({
      store: makeFakeDb({ getNextScheduledEvent: () => nextEvent }),
      bot,
      config: BASE_CONFIG,
      now: () => new Date('2026-11-27T12:00:00.000Z'),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    offlineEngine.start();
    assert.equal(timers.timers.length, 0);

    nextEvent = { id: 'due-offline', start_at: new Date('2026-11-27T11:59:00.000Z') };
    offlineEngine.reschedule();
    assert.equal(timers.timers[0].delayMs, 240_000);

    isReady = true;
    offlineEngine.notifyAvailabilityChanged();
    assert.equal(timers.timers[0].isCancelled, true);
    assert.equal(timers.timers[1].delayMs, 0);
    await offlineEngine.stop();
  });
});

describe('scheduler/engine - выполнение media и skip_current', () => {
  it('ставит видео в конец очереди и помечает completed', async () => {
    const queueCalls = [];
    const event = { id: 'e1', kind: 'media', media_type: 'yt', media_id: 'abc12345678', skip_current: false, attempts: 1, start_at: '2026-11-26T17:00:00Z' };
    const db = makeFakeDb({ claimNextEvent: () => Promise.resolve(event) });
    const bot = makeFakeBot({ queueFn: (m, opts) => { queueCalls.push([m, opts]); return Promise.resolve(101); } });
    const engine = createEngine({ store: db, bot, config: BASE_CONFIG });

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
    const engine = createEngine({ store: db, bot, config: BASE_CONFIG });

    await engine.tick();
    assert.deepEqual(ops, [['queue', 'next'], ['play', 77]]);
    assert.deepEqual(db.calls, [['completed', 'e2']]);
  });
});

describe('scheduler/engine - ретраи и ошибки', () => {
  it('не повторяет внешний вызов с неизвестным результатом после таймаута', async () => {
    const event = { id: 'e3', kind: 'media', media_type: 'yt', media_id: 'abc', skip_current: false, attempts: 1, start_at: '2026-11-26T17:00:00Z' };
    const db = makeFakeDb({ claimNextEvent: () => Promise.resolve(event) });
    const error = new Error('Таймаут ожидания подтверждения queue (10 с)');
    error.externalEffectStarted = true;
    const bot = makeFakeBot({ queueFn: () => Promise.reject(error) });
    const engine = createEngine({ store: db, bot, config: BASE_CONFIG, now: () => new Date('2026-11-26T17:01:00Z') });

    await engine.tick();
    assert.equal(db.calls[0][0], 'failed');
    assert.match(db.calls[0][2], /результат действия в CyTube неизвестен/i);
  });

  it('повторяет только временную ошибку до внешнего вызова', async () => {
    const event = { id: 'e3-safe', kind: 'media', media_type: 'yt', media_id: 'abc', skip_current: false, attempts: 1, start_at: '2026-11-26T17:00:00Z' };
    const db = makeFakeDb({ claimNextEvent: () => Promise.resolve(event) });
    const error = new Error('Бот не подключён к CyTube');
    error.safeToRetry = true;
    const bot = makeFakeBot({ queueFn: () => Promise.reject(error) });
    const engine = createEngine({ store: db, bot, config: BASE_CONFIG, now: () => new Date('2026-11-26T17:01:00Z') });

    await engine.tick();
    assert.equal(db.calls[0][0], 'requeued');
  });

  it('помечает failed при исчерпании попыток или истечении окна', async () => {
    const event = { id: 'e4', kind: 'media', media_type: 'yt', media_id: 'abc', skip_current: false, attempts: 3, start_at: '2026-11-26T17:00:00Z' };
    const db = makeFakeDb({ claimNextEvent: () => Promise.resolve(event) });
    const bot = makeFakeBot({ queueFn: () => Promise.reject(new Error('Таймаут ожидания')) });
    const engine = createEngine({ store: db, bot, config: BASE_CONFIG, now: () => new Date('2026-11-26T17:01:00Z') });

    await engine.tick();
    assert.equal(db.calls[0][0], 'failed');
  });

  it('помечает failed сразу при постоянной ошибке (queueFail)', async () => {
    const event = { id: 'e5', kind: 'media', media_type: 'yt', media_id: 'bad', skip_current: false, attempts: 1, start_at: '2026-11-26T17:00:00Z' };
    const db = makeFakeDb({ claimNextEvent: () => Promise.resolve(event) });
    const bot = makeFakeBot({ queueFn: () => Promise.reject(new Error('Video not found')) });
    const engine = createEngine({ store: db, bot, config: BASE_CONFIG, now: () => new Date('2026-11-26T17:01:00Z') });

    await engine.tick();
    assert.deepEqual(db.calls, [['failed', 'e5', 'Video not found']]);
  });

  it('сохраняет processing marker до отправки внешнего действия', async () => {
    const callOrder = [];
    const event = { id: 'e6', kind: 'media', media_type: 'yt', media_id: 'abc', skip_current: false, attempts: 1, start_at: '2026-11-26T17:00:00Z' };
    const store = makeFakeDb({
      claimNextEvent: () => {
        callOrder.push('processing marker');
        return Promise.resolve(event);
      },
    });
    const bot = makeFakeBot({
      queueFn: () => {
        callOrder.push('CyTube request');
        return Promise.resolve(52);
      },
    });
    const engine = createEngine({ store, bot, config: BASE_CONFIG });

    await engine.tick();
    assert.deepEqual(callOrder, ['processing marker', 'CyTube request']);
  });
});
