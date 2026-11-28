// src/db.js — Pool (pg), схема, leader-lock и SQL-доступ к данным.
// Передаёт результативные операции scheduler state; не содержит бизнес-логики очереди.
//
// SSL: rejectUnauthorized = false для Supabase Session pooler.
// Почему: Supabase использует самоподписанные сертификаты на pooler-соединениях.
// Риск: отключение проверки сертификата делает соединение уязвимым к MITM-атаке,
// допустимо для MVP при работе с управляемым pooler-адресом Supabase.

import pg from 'pg';
import { createLogger, short } from './logger.js';

const log = createLogger('db');
const { Pool } = pg;
// Стабильный уникальный ключ приложения; единица — PostgreSQL advisory-lock key.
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

/**
 * Создаёт пул PostgreSQL, проверяет схему и возвращает интерфейс доступа к данным.
 * @param {object} config Настройки подключения, включая databaseUrl.
 * @returns {Promise<object>} Интерфейс запросов и операций scheduler после проверки схемы.
 * @throws {Error} Передаёт ошибки создания пула и SQL-проверки схемы.
 */
async function createDb(config) {
  log.trace({ raw: config }, 'Создание подключения PostgreSQL');
  const pool = buildPool(config.databaseUrl);
  const state = { leaderClient: null };
  await queryWithTrace(pool, CREATE_TABLE_SQL, [], 'create table');
  await queryWithTrace(pool, CREATE_INDEX_SQL, [], 'create index');
  log.info({}, 'Подключение установлено, схема проверена');

  return {
    pool,
    /**
     * Проверяет доступность PostgreSQL.
     * @returns {Promise<{ok: boolean, status: string}>} Результат проверки.
     */
    ping: () => ping(pool),
    /**
     * Освобождает leader-lock и закрывает пул.
     * @returns {Promise<void>} Завершается после закрытия пула.
     * @throws {Error} Передаёт ошибку освобождения lock или закрытия пула.
     */
    close: () => closePool(pool, state),
    /**
     * Выполняет SQL-запрос через общий трейсинг БД.
     * @param {string} text SQL-запрос.
     * @param {Array<*>} params Параметры запроса.
     * @returns {Promise<object>} Результат запроса PostgreSQL.
     * @throws {Error} Передаёт ошибку SQL-запроса.
     */
    query: (text, params) => queryWithTrace(pool, text, params, 'query'),
    /**
     * Получает leader-lock на соединении пула.
     * @returns {Promise<boolean>} Завершается после получения блокировки.
     * @throws {Error} Если lock занят или подключение/запрос завершились ошибкой.
     */
    acquireLeaderLock: () => acquireLeaderLock(pool, state),
    ...buildSchedulerQueries(pool),
  };
}

/**
 * Создаёт ограниченный пул соединений PostgreSQL.
 * @param {string} databaseUrl Строка подключения к базе.
 * @returns {Pool} Настроенный пул PostgreSQL.
 */
function buildPool(databaseUrl) {
  log.trace({ raw: { databaseUrl, max: 5, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 } }, 'Параметры пула PostgreSQL');
  return new Pool({
    connectionString: databaseUrl,
    ssl: { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
}

/**
 * Выполняет SQL-запрос и записывает параметры, результат и длительность.
 * @param {object} client Пул PostgreSQL или выделенное соединение.
 * @param {string} sql SQL-запрос.
 * @param {Array<*>} params Параметры SQL-запроса.
 * @param {string} operation Название операции для трассировки.
 * @returns {Promise<object>} Результат запроса PostgreSQL.
 * @throws {Error} Исходная ошибка драйвера pg.
 */
async function queryWithTrace(client, sql, params = [], operation = 'query') {
  const startedAt = Date.now();
  log.trace({ operation, raw: { sql, params } }, 'SQL запрос отправлен');

  try {
    const result = await client.query(sql, params);
    if (log.isLevelEnabled('trace')) {
      log.trace({
        operation,
        durationMs: Date.now() - startedAt,
        rowCount: result.rowCount,
        rows: short(result.rows),
        raw: { sql, params, rows: result.rows },
      }, 'SQL запрос выполнен');
    }
    return result;
  } catch (err) {
    log.error({
      operation,
      err,
      code: err.code,
      detail: short(err.detail),
      constraint: short(err.constraint),
      durationMs: Date.now() - startedAt,
    }, 'Ошибка SQL-запроса');
    if (log.isLevelEnabled('trace')) {
      log.trace({
        operation,
        raw: {
          sql,
          params,
          code: err.code,
          detail: err.detail,
          constraint: err.constraint,
        },
      }, 'SQL и параметры неудачного запроса');
    }
    throw err;
  }
}

/**
 * Получает advisory lock на выделенном соединении и удерживает его до закрытия пула.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {{leaderClient: object | null}} state Состояние выделенного соединения leader-lock.
 * @returns {Promise<boolean>} Завершается после получения блокировки.
 * @throws {Error} Если другой экземпляр удерживает lock или соединение/запрос завершились ошибкой.
 */
async function acquireLeaderLock(pool, state) {
  log.trace({ lockKey: LEADER_LOCK_KEY }, 'Запрос leader-lock');
  const client = await pool.connect();
  const result = await queryWithTrace(client, 'SELECT pg_try_advisory_lock($1) AS locked', [LEADER_LOCK_KEY], 'acquire leader lock');
  if (!result.rows[0]?.locked) {
    log.warn({ lockKey: LEADER_LOCK_KEY }, 'Leader-lock уже удерживается другим экземпляром');
    client.release();
    throw new Error('Другой экземпляр уже удерживает leader lock');
  }
  state.leaderClient = client;
  log.info({ lockKey: LEADER_LOCK_KEY }, 'Leader lock получен');
  return true;
}

/**
 * Создаёт SQL-операции scheduler, разделяя startup load и event-driven записи.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @returns {object} Методы загрузки календаря и сохранения переходов.
 */
function buildSchedulerQueries(pool) {
  return {
    /**
     * Загружает активное и недавнее расписание для начального RAM-состояния.
     * @returns {Promise<Array<object>>} События календаря, упорядоченные по времени и id.
     * @throws {Error} Если запрос загрузки не выполнен.
     */
    loadSchedulerEvents: async () => {
      const sql = `SELECT * FROM scheduled_events
        WHERE start_at >= now() - interval '30 days' OR status IN ('scheduled', 'processing')
        ORDER BY start_at, id;`;
      return (await queryWithTrace(pool, sql, [], 'load scheduler state')).rows;
    },
    /**
     * Переводит указанные события в missed только если они ещё scheduled.
     * @param {Array<string>} ids Идентификаторы просроченных событий.
     * @returns {Promise<Array<object>>} События, переведённые в missed.
     * @throws {Error} Если запрос обновления не выполнен.
     */
    markEventsMissed: async (ids) => {
      const sql = `UPDATE scheduled_events SET status = 'missed', updated_at = now()
        WHERE id = ANY($1::uuid[]) AND status = 'scheduled' RETURNING *;`;
      return (await queryWithTrace(pool, sql, [ids], 'mark missed events')).rows;
    },
    /**
     * Закрывает прерванные попытки как failed без повторной отправки в CyTube.
     * @param {Array<string>} ids Идентификаторы событий со статусом processing.
     * @returns {Promise<Array<object>>} События, закрытые как failed.
     * @throws {Error} Если запрос восстановления не выполнен.
     */
    failInterruptedEvents: async (ids) => {
      const sql = `UPDATE scheduled_events SET status = 'failed',
        error_message = 'Выполнение прервано перезапуском; результат CyTube неопределён, автоматический повтор запрещён',
        updated_at = now()
        WHERE id = ANY($1::uuid[]) AND status = 'processing' RETURNING *;`;
      return (await queryWithTrace(pool, sql, [ids], 'fail interrupted events')).rows;
    },
    /**
     * Сохраняет durable marker processing до внешнего действия.
     * @param {string} id Идентификатор кандидата из RAM-очереди.
     * @returns {Promise<object | null>} Закреплённое событие либо null при конфликте статуса.
     * @throws {Error} Если запрос claim не выполнен.
     */
    claimEvent: async (id) => {
      const sql = `UPDATE scheduled_events
        SET status = 'processing', locked_at = now(), attempts = attempts + 1, updated_at = now()
        WHERE id = $1 AND status = 'scheduled' RETURNING *;`;
      return (await queryWithTrace(pool, sql, [id], 'claim event before execution')).rows[0] || null;
    },
    /**
     * Сохраняет подтверждённое завершение внешнего действия.
     * @param {string} id Идентификатор события.
     * @returns {Promise<object | null>} Обновлённое событие либо null, если запись отсутствует.
     * @throws {Error} Если запрос обновления не выполнен.
     */
    markCompleted: async (id) => {
      const sql = `UPDATE scheduled_events SET status = 'completed', executed_at = now(), updated_at = now() WHERE id = $1 RETURNING *;`;
      return (await queryWithTrace(pool, sql, [id], 'mark event completed')).rows[0] || null;
    },
    /**
     * Сохраняет окончательную ошибку выполнения события.
     * @param {string} id Идентификатор события.
     * @param {string} errorMessage Причина завершения со статусом failed.
     * @returns {Promise<object | null>} Обновлённое событие либо null, если запись отсутствует.
     * @throws {Error} Если запрос обновления не выполнен.
     */
    markFailed: async (id, errorMessage) => {
      const sql = `UPDATE scheduled_events SET status = 'failed', error_message = $2, updated_at = now() WHERE id = $1 RETURNING *;`;
      return (await queryWithTrace(pool, sql, [id, errorMessage], 'mark event failed')).rows[0] || null;
    },
    /**
     * Возвращает событие в scheduled только после ошибки до внешнего эффекта.
     * @param {string} id Идентификатор события.
     * @param {string} errorMessage Причина безопасного повтора.
     * @returns {Promise<object | null>} Обновлённое событие либо null, если запись отсутствует.
     * @throws {Error} Если запрос обновления не выполнен.
     */
    requeueEvent: async (id, errorMessage) => {
      const sql = `UPDATE scheduled_events SET status = 'scheduled', locked_at = NULL, error_message = $2, updated_at = now() WHERE id = $1 RETURNING *;`;
      return (await queryWithTrace(pool, sql, [id, errorMessage], 'requeue event')).rows[0] || null;
    },
    /**
     * Вставляет событие календаря.
     * @param {object} event Проверенное событие для сохранения.
     * @returns {Promise<object>} Созданная запись PostgreSQL.
     * @throws {Error} Если запрос вставки не выполнен.
     */
    insertEvent: (event) => insertEvent(pool, event),
    /**
     * Сохраняет изменение события при совпадении версии и статуса.
     * @param {object} event Проверенное изменение с id и version.
     * @returns {Promise<object | null>} Обновлённая запись либо null при конфликте.
     * @throws {Error} Если запрос обновления не выполнен.
     */
    updateEvent: (event) => updateEvent(pool, event),
    /**
     * Отменяет событие при совпадении версии и статуса.
     * @param {string} id Идентификатор события.
     * @param {number} version Ожидаемая версия события.
     * @returns {Promise<object | null>} Отменённая запись либо null при конфликте.
     * @throws {Error} Если запрос отмены не выполнен.
     */
    cancelEvent: (id, version) => cancelEvent(pool, id, version),
  };
}

/**
 * Вставляет медиа-событие календаря в PostgreSQL.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {object} event Проверенное событие для сохранения.
 * @returns {Promise<object>} Созданная запись.
 * @throws {Error} Если запрос вставки не выполнен.
 */
async function insertEvent(pool, event) {
  const sql = `INSERT INTO scheduled_events
    (kind, media_url, media_type, media_id, title, start_at, end_at, skip_current, created_by)
    VALUES ('media', $1, $2, $3, $4, $5, $6, $7, $8) RETURNING *;`;
  const values = [event.mediaUrl, event.mediaType, event.mediaId, event.title, event.startAt, event.endAt, event.skipCurrent, event.createdBy];
  return (await queryWithTrace(pool, sql, values, 'insert event')).rows[0];
}

/**
 * Обновляет событие только при совпадении версии и scheduled-статуса.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {object} event Проверенное изменение с id и version.
 * @returns {Promise<object | null>} Обновлённая запись либо null при конфликте.
 * @throws {Error} Если запрос обновления не выполнен.
 */
async function updateEvent(pool, event) {
  const sql = `UPDATE scheduled_events SET media_url = $3, media_type = $4, media_id = $5,
    title = $6, start_at = $7, end_at = $8, skip_current = $9, version = version + 1, updated_at = now()
    WHERE id = $1 AND version = $2 AND status = 'scheduled' RETURNING *;`;
  const values = [event.id, event.version, event.mediaUrl, event.mediaType, event.mediaId, event.title, event.startAt, event.endAt, event.skipCurrent];
  return (await queryWithTrace(pool, sql, values, 'update event')).rows[0] || null;
}

/**
 * Отменяет событие только при совпадении версии и scheduled-статуса.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {string} id Идентификатор события.
 * @param {number} version Ожидаемая версия события.
 * @returns {Promise<object | null>} Отменённая запись либо null при конфликте.
 * @throws {Error} Если запрос отмены не выполнен.
 */
async function cancelEvent(pool, id, version) {
  const sql = `UPDATE scheduled_events SET status = 'cancelled', version = version + 1, updated_at = now()
    WHERE id = $1 AND version = $2 AND status = 'scheduled' RETURNING *;`;
  return (await queryWithTrace(pool, sql, [id, version], 'cancel event')).rows[0] || null;
}

/**
 * Проверяет доступность PostgreSQL отдельным запросом SELECT 1.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @returns {Promise<{ok: boolean, status: string}>} Результат проверки соединения.
 */
async function ping(pool) {
  try {
    await queryWithTrace(pool, 'SELECT 1', [], 'database ping');
    log.trace({}, 'Проверка PostgreSQL прошла успешно');
    return { ok: true, status: 'up' };
  } catch (err) {
    log.error({ err }, 'Проверка PostgreSQL завершилась ошибкой');
    return { ok: false, status: 'down' };
  }
}

/**
 * Освобождает leader-lock и закрывает все соединения пула.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {{leaderClient: object | null}} state Состояние выделенного соединения leader-lock.
 * @returns {Promise<void>} Завершается после закрытия пула.
 * @throws {Error} Передаёт ошибку закрытия пула.
 */
async function closePool(pool, state) {
  if (state.leaderClient) {
    log.trace({}, 'Освобождение соединения leader-lock');
    state.leaderClient.release();
    state.leaderClient = null;
  }
  log.info({}, 'Закрытие пула соединений');
  await pool.end();
  log.info({}, 'Пул соединений закрыт');
}

export { createDb };
