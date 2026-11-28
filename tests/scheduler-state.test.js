// tests/scheduler-state.test.js — RAM-календарь и event-driven записи PostgreSQL.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSchedulerState } from '../src/scheduler/state.js';

const NOW = new Date('2026-11-27T12:00:00.000Z');

function createDb(overrides = {}) {
  const calls = [];
  return {
    calls,
    loadSchedulerEvents: async () => {
      calls.push(['load']);
      return [];
    },
    failInterruptedEvents: async (ids) => {
      calls.push(['recover', ids]);
      return ids.map((id) => ({ id, status: 'failed' }));
    },
    markEventsMissed: async (ids) => {
      calls.push(['missed', ids]);
      return ids.map((id) => ({ id, status: 'missed' }));
    },
    claimEvent: async (id) => {
      calls.push(['claim', id]);
      return { id, status: 'processing', attempts: 1 };
    },
    insertEvent: async (event) => ({ id: 'new-event', status: 'scheduled', ...event }),
    updateEvent: async (event) => ({ ...event, version: event.version + 1 }),
    cancelEvent: async (id) => ({ id, status: 'cancelled' }),
    markCompleted: async (id) => ({ id, status: 'completed' }),
    markFailed: async (id, errorMessage) => ({ id, status: 'failed', error_message: errorMessage }),
    requeueEvent: async (id) => ({ id, status: 'scheduled' }),
    ...overrides,
  };
}

describe('scheduler/state', () => {
  it('загружает один раз, восстанавливает processing как failed и не читает БД на idle ticks', async () => {
    const db = createDb({
      loadSchedulerEvents: async () => {
        db.calls.push(['load']);
        return [
          { id: 'pending', status: 'scheduled', start_at: new Date(NOW.getTime() + 60_000) },
          { id: 'interrupted', status: 'processing', start_at: new Date(NOW.getTime() - 10_000) },
        ];
      },
      failInterruptedEvents: async (ids) => {
        db.calls.push(['recover', ids]);
        return ids.map((id) => ({
          id,
          status: 'failed',
          start_at: new Date(NOW.getTime() - 10_000),
        }));
      },
    });
    const state = createSchedulerState({ db, now: () => NOW });

    await state.initialize();
    assert.equal(db.calls[0][0], 'load');
    assert.deepEqual(db.calls[1], ['recover', ['interrupted']]);
    assert.equal(state.getNextScheduledEvent().id, 'pending');
    assert.deepEqual(await state.claimNextEvent(), null);
    assert.deepEqual(await state.markMissedEvents(300), []);
    assert.deepEqual(db.calls.map(([operation]) => operation), ['load', 'recover']);
    assert.equal((await state.listCalendarEvents()).find((event) => event.id === 'interrupted').status, 'failed');
  });

  it('фиксирует processing marker до выполнения и сохраняет scheduler status transitions', async () => {
    const dueEvent = {
      id: 'due-event',
      status: 'scheduled',
      attempts: 0,
      start_at: new Date(NOW.getTime() - 1000),
    };
    const db = createDb({
      loadSchedulerEvents: async () => [dueEvent],
      claimEvent: async (id) => {
        db.calls.push(['claim', id]);
        return { ...dueEvent, status: 'processing', attempts: 1 };
      },
      markCompleted: async (id) => {
        db.calls.push(['completed', id]);
        return { ...dueEvent, status: 'completed', attempts: 1 };
      },
    });
    const state = createSchedulerState({ db, now: () => NOW });

    await state.initialize();
    const claimed = await state.claimNextEvent();
    assert.equal(claimed.status, 'processing');
    assert.equal(state.getNextScheduledEvent(), null);
    const completed = await state.markCompleted(claimed.id);

    assert.deepEqual(db.calls, [['claim', 'due-event'], ['completed', 'due-event']]);
    assert.equal(completed.status, 'completed');
    assert.equal((await state.listCalendarEvents())[0].status, 'completed');
  });

  it('не читает БД повторно при отклонённом claim', async () => {
    const dueEvent = {
      id: 'raced-event',
      status: 'scheduled',
      attempts: 0,
      start_at: new Date(NOW.getTime() - 1000),
    };
    const db = createDb({
      loadSchedulerEvents: async () => {
        db.calls.push(['load']);
        return [dueEvent];
      },
      claimEvent: async (id) => {
        db.calls.push(['claim', id]);
        return null;
      },
    });
    const state = createSchedulerState({ db, now: () => NOW });
    await state.initialize();

    assert.equal(await state.claimNextEvent(), null);
    assert.deepEqual(db.calls, [['load'], ['claim', 'raced-event']]);
    assert.equal(state.getNextScheduledEvent(), null);
  });

  it('обновляет RAM только после сохранённых create, update и cancel', async () => {
    const calls = [];
    const startAt = new Date(NOW.getTime() + 60_000);
    const db = createDb({
      insertEvent: async (event) => {
        calls.push('insert');
        return { ...event, id: 'crud-event', created_by: 'alice', start_at: startAt, status: 'scheduled', version: 1 };
      },
      updateEvent: async (event) => {
        calls.push('update');
        return {
          ...event,
          title: 'Updated',
          created_by: 'alice',
          status: 'scheduled',
          start_at: startAt,
          version: 2,
        };
      },
      cancelEvent: async (id) => {
        calls.push('cancel');
        return { id, status: 'cancelled', start_at: startAt, created_by: 'alice', version: 3 };
      },
    });
    const state = createSchedulerState({ db, now: () => NOW });
    await state.initialize();

    await state.insertEvent({ title: 'Original', startAt });
    assert.equal(state.getNextScheduledEvent().id, 'crud-event');
    assert.equal(await state.countUpcomingEvents('alice'), 1);
    await state.updateEvent({ id: 'crud-event', version: 1, title: 'Updated', start_at: startAt });
    assert.equal((await state.findEvent('crud-event')).title, 'Updated');
    await state.cancelEvent('crud-event', 2);

    assert.deepEqual(calls, ['insert', 'update', 'cancel']);
    assert.equal(state.getNextScheduledEvent(), null);
    assert.equal(await state.countUpcomingEvents('alice'), 0);
    assert.deepEqual(await state.listCalendarEvents(), []);
  });
});
