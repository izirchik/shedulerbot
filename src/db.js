// src/db.js — Pool (pg), схема, leader-lock и все SQL-запросы
//
// SSL: rejectUnauthorized = false для Supabase Session pooler.
// Почему: Supabase использует самоподписанные сертификаты на pooler-соединениях.
// Риск: отключение проверки сертификата делает соединение уязвимым к MITM-атаке,
// допустимо для MVP при работе с управляемым pooler-адресом Supabase.

import pg from 'pg';
import { logger } from './logger.js';

const { Pool } = pg;
const LEADER_LOCK_KEY = 748291034;

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL DEFAULT 'media',
  media_url       text,
  media_type      text,
  media_id        text,
  command_id      text,
  command_query   text,
  title           text NOT NULL,
  start_at        timestamptz NOT NULL,
  end_at          timestamptz NOT NULL,
  skip_current    boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'scheduled',
  attempts        int NOT NULL DEFAULT 0,
  locked_at       timestamptz,
  executed_at     timestamptz,
  error_message   text,
  created_by      text NOT NULL,
  version         int NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (end_at > start_at),
  CHECK (kind IN ('media', 'command')),
  CHECK (
    (kind = 'media'   AND media_url IS NOT NULL AND media_type IS NOT NULL AND media_id IS NOT NULL)
    OR
    (kind = 'command' AND command_id IS NOT NULL AND command_query IS NOT NULL)
  )
);
`;

const CREATE_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_events_status_start
  ON scheduled_events (status, start_at);
`;

const CLAIM_EVENT_SQL = `
UPDATE scheduled_events
SET status = 'processing', locked_at = now(), attempts = attempts + 1, updated_at = now()
WHERE id = (
  SELECT id FROM scheduled_events
  WHERE status = 'scheduled' AND start_at <= now()
  ORDER BY start_at, id
  LIMIT 1
  FOR UPDATE SKIP LOCKED
)
RETURNING *;
`;

async function createDb(config) {
  const pool = buildPool(config.databaseUrl);
  const state = { leaderClient: null };
  await pool.query(CREATE_TABLE_SQL);
  await pool.query(CREATE_INDEX_SQL);
  logger.info('db', 'Подключение установлено, схема проверена');

  return {
    pool,
    ping: () => ping(pool),
    close: () => closePool(pool, state),
    query: (text, params) => pool.query(text, params),
    acquireLeaderLock: () => acquireLeaderLock(pool, state),
    ...buildSchedulerQueries(pool),
  };
}

function buildPool(databaseUrl) {
  return new Pool({
    connectionString: databaseUrl,
    ssl: { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
}

async function acquireLeaderLock(pool, state) {
  const client = await pool.connect();
  const result = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [LEADER_LOCK_KEY]);
  if (!result.rows[0]?.locked) {
    client.release();
    throw new Error('Другой экземпляр уже удерживает leader lock');
  }
  state.leaderClient = client;
  logger.info('db', 'Leader lock получен');
  return true;
}

function buildSchedulerQueries(pool) {
  return {
    markMissedEvents: async (graceSec) => {
      const sql = `UPDATE scheduled_events SET status = 'missed', updated_at = now()
        WHERE status = 'scheduled' AND start_at < now() - ($1 * interval '1 second') RETURNING *;`;
      return (await pool.query(sql, [graceSec])).rows;
    },
    failStuckProcessing: async (stuckSec) => {
      const sql = `UPDATE scheduled_events SET status = 'failed',
        error_message = 'прервано перезапуском, проверьте плейлист', updated_at = now()
        WHERE status = 'processing' AND locked_at < now() - ($1 * interval '1 second') RETURNING *;`;
      return (await pool.query(sql, [stuckSec])).rows;
    },
    claimNextEvent: async () => (await pool.query(CLAIM_EVENT_SQL)).rows[0] || null,
    markCompleted: async (id) => {
      const sql = `UPDATE scheduled_events SET status = 'completed', executed_at = now(), updated_at = now() WHERE id = $1 RETURNING *;`;
      return (await pool.query(sql, [id])).rows[0] || null;
    },
    markFailed: async (id, errorMessage) => {
      const sql = `UPDATE scheduled_events SET status = 'failed', error_message = $2, updated_at = now() WHERE id = $1 RETURNING *;`;
      return (await pool.query(sql, [id, errorMessage])).rows[0] || null;
    },
    requeueEvent: async (id, errorMessage) => {
      const sql = `UPDATE scheduled_events SET status = 'scheduled', locked_at = NULL, error_message = $2, updated_at = now() WHERE id = $1 RETURNING *;`;
      return (await pool.query(sql, [id, errorMessage])).rows[0] || null;
    },
    listCalendarEvents: async () => (await pool.query(`SELECT * FROM scheduled_events
      WHERE start_at >= now() - interval '30 days' AND status != 'cancelled'
      ORDER BY start_at, id;`)).rows,
    countUpcomingEvents: async (username) => (await pool.query(`SELECT count(*)::int AS count
      FROM scheduled_events WHERE created_by = $1 AND status = 'scheduled' AND start_at > now();`, [username])).rows[0].count,
    findEvent: async (id) => (await pool.query('SELECT * FROM scheduled_events WHERE id = $1;', [id])).rows[0] || null,
    insertEvent: (event) => insertEvent(pool, event),
    updateEvent: (event) => updateEvent(pool, event),
    cancelEvent: (id, version) => cancelEvent(pool, id, version),
  };
}

async function insertEvent(pool, event) {
  const sql = `INSERT INTO scheduled_events
    (kind, media_url, media_type, media_id, title, start_at, end_at, skip_current, created_by)
    VALUES ('media', $1, $2, $3, $4, $5, $6, $7, $8) RETURNING *;`;
  const values = [event.mediaUrl, event.mediaType, event.mediaId, event.title, event.startAt, event.endAt, event.skipCurrent, event.createdBy];
  return (await pool.query(sql, values)).rows[0];
}

async function updateEvent(pool, event) {
  const sql = `UPDATE scheduled_events SET media_url = $3, media_type = $4, media_id = $5,
    title = $6, start_at = $7, end_at = $8, skip_current = $9, version = version + 1, updated_at = now()
    WHERE id = $1 AND version = $2 AND status = 'scheduled' RETURNING *;`;
  const values = [event.id, event.version, event.mediaUrl, event.mediaType, event.mediaId, event.title, event.startAt, event.endAt, event.skipCurrent];
  return (await pool.query(sql, values)).rows[0] || null;
}

async function cancelEvent(pool, id, version) {
  const sql = `UPDATE scheduled_events SET status = 'cancelled', version = version + 1, updated_at = now()
    WHERE id = $1 AND version = $2 AND status = 'scheduled' RETURNING *;`;
  return (await pool.query(sql, [id, version])).rows[0] || null;
}

async function ping(pool) {
  try {
    await pool.query('SELECT 1');
    return { ok: true, status: 'up' };
  } catch (err) {
    logger.error('db', `Ping failed: ${err.message}`);
    return { ok: false, status: 'down' };
  }
}

async function closePool(pool, state) {
  if (state.leaderClient) {
    state.leaderClient.release();
    state.leaderClient = null;
  }
  logger.info('db', 'Закрытие пула соединений');
  await pool.end();
  logger.info('db', 'Пул закрыт');
}

export { createDb };
