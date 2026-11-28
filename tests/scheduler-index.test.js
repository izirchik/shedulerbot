// tests/scheduler-index.test.js — перепланирование ближайшего срока после пользовательского CRUD.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../src/scheduler/index.js';

const NOW = new Date('2026-11-27T12:00:00.000Z');

describe('scheduler/index', () => {
  it('перепланирует таймер после create/update/cancel без чтения БД после старта', async () => {
    const calls = [];
    const timers = [];
    let savedRow = null;
    const db = {
      loadSchedulerEvents: async () => {
        calls.push('load');
        return [];
      },
      failInterruptedEvents: async () => [],
      markEventsMissed: async () => [],
      claimEvent: async () => null,
      insertEvent: async (event) => {
        calls.push('insert');
        savedRow = mapEventRow(event, null);
        return savedRow;
      },
      updateEvent: async (event) => {
        calls.push('update');
        savedRow = mapEventRow(event, savedRow);
        savedRow.version = event.version + 1;
        return savedRow;
      },
      cancelEvent: async (id, version) => {
        calls.push('cancel');
        savedRow = { ...savedRow, id, status: 'cancelled', version: version + 1 };
        return savedRow;
      },
    };
    const scheduler = createScheduler({
      db,
      bot: { isReady: () => true, playlist: { queue: async () => 1, play: async () => 1 } },
      config: {
        schedulerRetryDelayMs: 2000,
        misfireGraceSec: 300,
        maxUpcomingPerUser: 10,
        maxFutureDays: 90,
      },
      can: () => ({ ok: true }),
      now: () => NOW,
      setTimer: (callback, delayMs) => {
        const timer = { callback, delayMs, isCancelled: false };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => { timer.isCancelled = true; },
    });

    await scheduler.initialize();
    scheduler.start();
    assert.equal(timers.length, 0);

    const startAt = new Date(NOW.getTime() + 120_000);
    const created = await scheduler.create({ username: 'alice' }, {
      title: 'Scheduled media',
      media_url: 'https://youtu.be/dQw4w9WgXcQ',
      start_at: startAt.toISOString(),
      end_at: new Date(startAt.getTime() + 600_000).toISOString(),
    });
    assert.equal(timers[0].delayMs, 120_000);

    const movedStartAt = new Date(NOW.getTime() + 240_000);
    await scheduler.update({ username: 'alice' }, {
      id: created.id,
      version: created.version,
      title: 'Moved media',
      media_url: 'https://youtu.be/dQw4w9WgXcQ',
      start_at: movedStartAt.toISOString(),
      end_at: new Date(movedStartAt.getTime() + 600_000).toISOString(),
    });
    assert.equal(timers[0].isCancelled, true);
    assert.equal(timers[1].delayMs, 240_000);

    await scheduler.cancel({ username: 'alice' }, { id: created.id, version: 2 });
    assert.equal(timers[1].isCancelled, true);
    assert.equal(timers.length, 2);
    assert.deepEqual(calls, ['load', 'insert', 'update', 'cancel']);
    await scheduler.stop();
  });

  it('выполняет due event по timer через DB transitions без SELECT', async () => {
    const calls = [];
    const timers = [];
    const dueEvent = {
      id: 'due-event',
      kind: 'media',
      status: 'scheduled',
      version: 1,
      attempts: 0,
      created_by: 'alice',
      title: 'Due media',
      media_type: 'yt',
      media_id: 'dQw4w9WgXcQ',
      start_at: new Date(NOW.getTime() - 60_000),
      end_at: new Date(NOW.getTime() + 540_000),
      skip_current: false,
    };
    const db = {
      loadSchedulerEvents: async () => {
        calls.push('load');
        return [dueEvent];
      },
      failInterruptedEvents: async () => [],
      markEventsMissed: async (ids) => {
        calls.push(['missed', ids]);
        return [];
      },
      claimEvent: async (id) => {
        calls.push(['processing', id]);
        return { ...dueEvent, status: 'processing', attempts: 1 };
      },
      markCompleted: async (id) => {
        calls.push(['completed', id]);
        return { ...dueEvent, status: 'completed', attempts: 1 };
      },
    };
    const scheduler = createScheduler({
      db,
      bot: {
        isReady: () => true,
        playlist: { queue: async () => 77, play: async () => 77 },
      },
      config: { schedulerRetryDelayMs: 2000, misfireGraceSec: 300 },
      now: () => NOW,
      setTimer: (callback, delayMs) => {
        const timer = { callback, delayMs, isCancelled: false };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => { timer.isCancelled = true; },
    });
    const completed = new Promise((resolve) => {
      scheduler.onChange((_type, event) => {
        if (event.status === 'completed') resolve();
      });
    });

    await scheduler.initialize();
    scheduler.start();
    assert.equal(timers[0].delayMs, 0);
    timers[0].callback();
    await completed;

    assert.deepEqual(calls, ['load', ['processing', 'due-event'], ['completed', 'due-event']]);
    await scheduler.stop();
  });
});

function mapEventRow(event, previousRow) {
  return {
    id: event.id || previousRow?.id || 'scheduled-event',
    kind: 'media',
    status: 'scheduled',
    version: event.version || 1,
    attempts: 0,
    created_by: event.createdBy || previousRow?.created_by || 'alice',
    title: event.title,
    media_url: event.mediaUrl,
    media_type: event.mediaType,
    media_id: event.mediaId,
    start_at: event.startAt,
    end_at: event.endAt,
    skip_current: Boolean(event.skipCurrent),
  };
}
