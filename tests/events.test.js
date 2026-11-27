// tests/events.test.js — валидация и оптимистичное изменение событий.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createEvents } from '../src/scheduler/events.js';

const NOW = new Date('2026-11-27T10:00:00.000Z');
const CONFIG = { maxFutureDays: 90, maxUpcomingPerUser: 10 };

function createDb(overrides = {}) {
  return {
    countUpcomingEvents: () => Promise.resolve(0),
    insertEvent: (event) => Promise.resolve({ id: 'event-1', version: 1, status: 'scheduled', ...event }),
    findEvent: () => Promise.resolve(null),
    updateEvent: (event) => Promise.resolve({ ...event, version: event.version + 1 }),
    cancelEvent: () => Promise.resolve({ id: 'event-1', status: 'cancelled' }),
    listCalendarEvents: () => Promise.resolve([]),
    ...overrides,
  };
}

function createInput() {
  return {
    title: 'Тестовое видео',
    media_url: 'https://youtu.be/dQw4w9WgXcQ',
    start_at: '2026-11-27T10:02:00.000Z',
    end_at: '2026-11-27T10:12:00.000Z',
    skip_current: true,
  };
}

function allow() {
  return { ok: true };
}

describe('scheduler/events', () => {
  it('создаёт валидное media-событие с разобранным медиа', async () => {
    const events = createEvents({ db: createDb(), can: allow, config: CONFIG, now: () => NOW });
    const event = await events.create({ username: 'alice', rank: 2 }, createInput());

    assert.equal(event.mediaType, 'yt');
    assert.equal(event.mediaId, 'dQw4w9WgXcQ');
    assert.equal(event.createdBy, 'alice');
  });

  it('не принимает событие-команду до этапа 7', async () => {
    const events = createEvents({ db: createDb(), can: allow, config: CONFIG, now: () => NOW });
    await assert.rejects(events.create({ username: 'alice', rank: 2 }, { ...createInput(), kind: 'command' }), { code: 'invalid' });
  });

  it('требует актуальную версию при изменении', async () => {
    const existing = { id: 'event-1', version: 2, status: 'scheduled', created_by: 'alice', ...createInput() };
    const db = createDb({ findEvent: () => Promise.resolve(existing), updateEvent: () => Promise.resolve(null) });
    const events = createEvents({ db, can: allow, config: CONFIG, now: () => NOW });
    await assert.rejects(events.update({ username: 'alice', rank: 2 }, { ...createInput(), id: 'event-1', version: 1 }), { code: 'conflict' });
  });
});
