// src/db.js — Pool (pg), схема, leader-lock и SQL-доступ к данным (scheduled_events, settings).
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
CREATE INDEX IF NOT EXISTS idx_events_schedule_group
  ON scheduled_events (schedule_group_id)
  WHERE schedule_group_id IS NOT NULL;
`;

// Миграция существующих баз: CREATE TABLE IF NOT EXISTS не добавляет колонки в уже созданную таблицу.
// Ограничения CHECK на status в схеме нет, поэтому статус 'watched' разрешён без изменения constraints.
// Старые записи не заполняются: poster, kinopoisk_type и kinopoisk_info остаются NULL до новой записи события.
const MIGRATE_EVENTS_SQL = `
ALTER TABLE scheduled_events
  ADD COLUMN IF NOT EXISTS kpid text,
  ADD COLUMN IF NOT EXISTS poster text,
  ADD COLUMN IF NOT EXISTS kinopoisk_type text,
  ADD COLUMN IF NOT EXISTS kinopoisk_info jsonb,
  ADD COLUMN IF NOT EXISTS rezka_url text,
  ADD COLUMN IF NOT EXISTS kp_url text,
  ADD COLUMN IF NOT EXISTS media_spec jsonb,
  ADD COLUMN IF NOT EXISTS schedule_group_id text;

DO $$
DECLARE
  constraint_row record;
BEGIN
  FOR constraint_row IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'scheduled_events'::regclass
      AND contype = 'c'
      AND conname NOT IN ('scheduled_events_kind_v2_check', 'scheduled_events_payload_v2_check')
      AND pg_get_constraintdef(oid) LIKE '%command%'
  LOOP
    EXECUTE format('ALTER TABLE scheduled_events DROP CONSTRAINT IF EXISTS %I', constraint_row.conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'scheduled_events'::regclass
      AND conname = 'scheduled_events_kind_v2_check'
  ) THEN
    ALTER TABLE scheduled_events
      ADD CONSTRAINT scheduled_events_kind_v2_check
      CHECK (kind IN ('media', 'command', 'moovieapi'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'scheduled_events'::regclass
      AND conname = 'scheduled_events_payload_v2_check'
  ) THEN
    ALTER TABLE scheduled_events
      ADD CONSTRAINT scheduled_events_payload_v2_check
      CHECK (
        (kind = 'media'     AND media_url IS NOT NULL AND media_type IS NOT NULL AND media_id IS NOT NULL)
        OR
        (kind = 'command'   AND command_id IS NOT NULL AND command_query IS NOT NULL)
        OR
        (kind = 'moovieapi' AND rezka_url IS NOT NULL AND media_spec IS NOT NULL)
      );
  END IF;
END $$;
`;

// Рабочие колонки события для RAM-кеша, Socket.IO и админского списка.
// kinopoisk_info намеренно не включён: полный JSONB-снимок Кинопоиска весит сотни КБ,
// пока не выводится в интерфейсе и не должен раздувать RAM и трафик events:list/events:changed.
const EVENT_COLUMNS = `
  id, kind, media_url, media_type, media_id, command_id, command_query,
  title, start_at, end_at, skip_current, status, attempts, locked_at,
  executed_at, error_message, created_by, version, created_at, updated_at,
  kpid, poster, kinopoisk_type, rezka_url, kp_url, media_spec, schedule_group_id
`.trim();

const CREATE_SETTINGS_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

// Ключ таблицы settings со списком URL-исключений для автозаписи просмотров (JSON-массив строк).
const WATCHED_URL_EXCLUSIONS_KEY = 'watched_url_exclusions';
// Ключ таблицы settings с флагами отображения постер-фона в календаре (JSON-объект).
const POSTER_SETTINGS_KEY = 'calendar_poster_settings';
const DEFAULT_POSTER_SETTINGS = Object.freeze({
  showChipPosters: true,
  showDialogPosters: true,
});
// Ключ таблицы settings с настройками автоскипа прикреплённых видео-заглушек канала (JSON-объект).
const PLACEHOLDER_SETTINGS_KEY = 'placeholder_video_settings';
// Ссылка прикреплённого видео-заглушки на канале по умолчанию.
const DEFAULT_PLACEHOLDER_VIDEO_URL = 'https://youtube.com/watch?v=xORCbIptqcc';
const DEFAULT_PLACEHOLDER_VIDEO_URLS = Object.freeze([DEFAULT_PLACEHOLDER_VIDEO_URL]);
const DEFAULT_PLACEHOLDER_SETTINGS = Object.freeze({
  skipPlaceholder: true,
  placeholderUrls: DEFAULT_PLACEHOLDER_VIDEO_URLS,
});
// Ключ таблицы settings со строкой Cookie для стороннего сервиса-парсера HDRezka (JSON-строка).
const REZKA_COOKIE_KEY = 'rezka_cookie';
// Ключ таблицы settings со строкой Cookie для стороннего сервиса-парсера Filmix (JSON-строка).
const FILMIX_COOKIE_KEY = 'filmix_cookie';
const DEFAULT_PARSER_COOKIES = Object.freeze({
  rezkaCookie: '',
  filmixCookie: '',
});
// Ключ таблицы settings с базовым URL сервиса MoovieAPI (JSON-строка, например "https://example.sslip.io").
const MOOVIEAPI_URL_KEY = 'moovieapi_url';
// Ключ таблицы settings с токеном доступа к логам ошибок MoovieAPI (JSON-строка, приоритет над MOOVIEAPI_LOGS_TOKEN).
const MOOVIEAPI_LOGS_TOKEN_KEY = 'moovieapi_logs_token';
// Ключ таблицы settings с минимальным рангом CyTube для показа кнопки «Админ» в раскрытом календаре (JSON-число).
const MIN_ADMIN_RANK_KEY = 'min_admin_rank';
// Значение min_admin_rank по умолчанию, если не задано ни в БД, ни в .env (Rank.Admin = 3).
const DEFAULT_MIN_ADMIN_RANK = 3;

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
  const telemetry = createDatabaseTelemetry();
  pool.databaseTelemetry = telemetry;
  await queryWithTrace(pool, CREATE_TABLE_SQL, [], 'create table', telemetry);
  await queryWithTrace(pool, MIGRATE_EVENTS_SQL, [], 'migrate events table', telemetry);
  await queryWithTrace(pool, CREATE_INDEX_SQL, [], 'create index', telemetry);
  await queryWithTrace(pool, CREATE_SETTINGS_SQL, [], 'create settings table', telemetry);
  log.info({}, 'Подключение установлено, схема проверена');

  return {
    pool,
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
    query: (text, params) => queryWithTrace(pool, text, params, 'query', telemetry),
    /**
     * Получает leader-lock на соединении пула.
     * @returns {Promise<boolean>} Завершается после получения блокировки.
     * @throws {Error} Если lock занят или подключение/запрос завершились ошибкой.
     */
    acquireLeaderLock: () => acquireLeaderLock(pool, state, telemetry),
    getDatabaseStatus: () => getDatabaseStatus(telemetry),
    ...buildSchedulerQueries(pool, telemetry),
    ...buildAdminQueries(pool, telemetry),
    ...buildSettingsQueries(pool),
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
 * Создаёт кэшируемое состояние реальных обращений PostgreSQL.
 * @returns {{sequence: number, status: string, lastAccessAt: string | null, lastReason: string | null, errorSummary: string | null}} Начальная телеметрия БД.
 */
function createDatabaseTelemetry() {
  return {
    sequence: 0,
    status: 'not_checked',
    lastAccessAt: null,
    lastReason: null,
    errorSummary: null,
  };
}

/**
 * Помечает начало реального SQL-запроса и возвращает номер обращения.
 * @param {{sequence: number, status: string, lastAccessAt: string | null, lastReason: string | null, errorSummary: string | null}} telemetry Кэшированное состояние БД.
 * @param {string} reason Понятная причина конкретного SQL-запроса.
 * @returns {number} Последовательный номер обращения для защиты от устаревшего завершения.
 */
function beginDatabaseAccess(telemetry, reason) {
  telemetry.sequence += 1;
  telemetry.status = 'checking';
  telemetry.lastAccessAt = new Date().toISOString();
  telemetry.lastReason = reason;
  telemetry.errorSummary = null;
  return telemetry.sequence;
}

/**
 * Помечает успешное или ошибочное завершение реального SQL-запроса.
 * @param {{sequence: number, status: string, lastAccessAt: string | null, lastReason: string | null, errorSummary: string | null}} telemetry Кэшированное состояние БД.
 * @param {number} sequence Номер обращения, которое завершилось.
 * @param {string} reason Понятная причина конкретного SQL-запроса.
 * @param {Error | null} error Ошибка запроса либо null при успехе.
 * @returns {void} Обновляет только самое новое обращение.
 */
function completeDatabaseAccess(telemetry, sequence, reason, error) {
  if (sequence !== telemetry.sequence) return;
  telemetry.status = error ? 'error' : 'ready';
  telemetry.lastAccessAt = new Date().toISOString();
  telemetry.lastReason = reason;
  telemetry.errorSummary = error ? summarizeDatabaseError(error) : null;
}

/**
 * Классифицирует ошибку по SQLSTATE, не раскрывая сообщения с данными запроса.
 * @param {Error & {code?: string}} error Ошибка драйвера PostgreSQL или транспорта.
 * @returns {string} Безопасное описание категории ошибки.
 */
function summarizeDatabaseError(error) {
  const code = typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
    ? error.code
    : null;
  const categories = {
    '08': 'Ошибка соединения с PostgreSQL',
    '22': 'Некорректные данные для PostgreSQL',
    '23': 'Нарушено ограничение PostgreSQL',
    '28': 'Ошибка аутентификации PostgreSQL',
    '40': 'Транзакция PostgreSQL отменена',
    '42': 'Ошибка SQL или прав доступа PostgreSQL',
    '53': 'Недостаточно ресурсов PostgreSQL',
    '55': 'Недопустимое состояние объекта PostgreSQL',
    '57': 'Операция PostgreSQL прервана',
    '58': 'Системная ошибка PostgreSQL',
    'XX': 'Внутренняя ошибка PostgreSQL',
  };
  if (!code) return 'Ошибка обращения к PostgreSQL';
  return `${categories[code.slice(0, 2)] || 'Ошибка PostgreSQL'} (код ${code})`;
}

/**
 * Возвращает снимок текущей телеметрии PostgreSQL без запросов к базе.
 * @param {{sequence: number, status: string, lastAccessAt: string | null, lastReason: string | null, errorSummary: string | null}} telemetry Кэшированное состояние БД.
 * @returns {{status: string, lastAccessAt: string | null, lastReason: string | null, errorSummary: string | null}} Копия состояния для административного API.
 */
function getDatabaseStatus(telemetry) {
  return {
    status: telemetry.status,
    lastAccessAt: telemetry.lastAccessAt,
    lastReason: telemetry.lastReason,
    errorSummary: telemetry.errorSummary,
  };
}

/**
 * Выполняет SQL-запрос и записывает параметры, результат и длительность.
 * @param {object} client Пул PostgreSQL или выделенное соединение.
 * @param {string} sql SQL-запрос.
 * @param {Array<*>} params Параметры SQL-запроса.
 * @param {string} operation Название операции для трассировки.
 * @param {{sequence: number, status: string, lastAccessAt: string | null, lastReason: string | null, errorSummary: string | null} | null} [telemetry=null] Кэшированное состояние БД.
 * @returns {Promise<object>} Результат запроса PostgreSQL.
 * @throws {Error} Исходная ошибка драйвера pg.
 */
async function queryWithTrace(client, sql, params = [], operation = 'query', telemetry = null) {
  const startedAt = Date.now();
  const activeTelemetry = telemetry || client.databaseTelemetry || null;
  const accessSequence = activeTelemetry ? beginDatabaseAccess(activeTelemetry, operation) : null;
  log.trace({ operation, raw: { sql, params } }, 'SQL запрос отправлен');

  try {
    const result = await client.query(sql, params);
    if (activeTelemetry) completeDatabaseAccess(activeTelemetry, accessSequence, operation, null);
    logDatabaseSuccess(operation, startedAt, sql, params, result);
    return result;
  } catch (err) {
    if (activeTelemetry) completeDatabaseAccess(activeTelemetry, accessSequence, operation, err);
    logDatabaseError(operation, startedAt, sql, params, err);
    throw err;
  }
}

/**
 * Записывает успешный SQL-запрос с длительностью и строками результата.
 * @param {string} operation Название SQL-операции.
 * @param {number} startedAt Время начала запроса в epoch-миллисекундах.
 * @param {string} sql Текст SQL-запроса.
 * @param {Array<*>} params Параметры запроса.
 * @param {object} result Результат запроса PostgreSQL.
 * @returns {void} Записывает сводку debug и, при включённом trace, полные SQL-данные.
 */
function logDatabaseSuccess(operation, startedAt, sql, params, result) {
  const durationMs = Date.now() - startedAt;
  log.debug({ operation, durationMs, rowCount: result.rowCount }, 'SQL запрос выполнен');
  if (!log.isLevelEnabled('trace')) return;
  log.trace({
    operation,
    durationMs,
    rowCount: result.rowCount,
    rows: short(result.rows),
    raw: { sql, params, rows: result.rows },
  }, 'SQL запрос выполнен');
}

/**
 * Записывает ошибочный SQL-запрос с кодом и безопасной сводкой.
 * @param {string} operation Название SQL-операции.
 * @param {number} startedAt Время начала запроса в epoch-миллисекундах.
 * @param {string} sql Текст SQL-запроса.
 * @param {Array<*>} params Параметры запроса.
 * @param {Error & {code?: string, detail?: string, constraint?: string}} error Ошибка PostgreSQL.
 * @returns {void} Записывает ошибку и trace-поля при включённом уровне.
 */
function logDatabaseError(operation, startedAt, sql, params, error) {
  log.error({
    operation,
    err: error,
    code: error.code,
    detail: short(error.detail),
    constraint: short(error.constraint),
    durationMs: Date.now() - startedAt,
  }, 'Ошибка SQL-запроса');
  if (!log.isLevelEnabled('trace')) return;
  log.trace({
    operation,
    raw: { sql, params, code: error.code, detail: error.detail, constraint: error.constraint },
  }, 'SQL и параметры неудачного запроса');
}

/**
 * Получает advisory lock на выделенном соединении и удерживает его до закрытия пула.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {{leaderClient: object | null}} state Состояние выделенного соединения leader-lock.
 * @param {{sequence: number, status: string, lastAccessAt: string | null, lastReason: string | null, errorSummary: string | null}} telemetry Кэшированное состояние БД.
 * @returns {Promise<boolean>} Завершается после получения блокировки.
 * @throws {Error} Если другой экземпляр удерживает lock или соединение/запрос завершились ошибкой.
 */
async function acquireLeaderLock(pool, state, telemetry) {
  log.trace({ lockKey: LEADER_LOCK_KEY }, 'Запрос leader-lock');
  let client;
  try {
    client = await pool.connect();
  } catch (error) {
    const sequence = beginDatabaseAccess(telemetry, 'acquire leader lock');
    completeDatabaseAccess(telemetry, sequence, 'acquire leader lock', error);
    throw error;
  }
  const result = await queryWithTrace(client, 'SELECT pg_try_advisory_lock($1) AS locked', [LEADER_LOCK_KEY], 'acquire leader lock', telemetry);
  if (!result.rows[0]?.locked) {
    log.warn({ lockKey: LEADER_LOCK_KEY }, 'Leader-lock уже удерживается другим экземпляром');
    client.release();
    const lockError = new Error('Другой экземпляр уже удерживает leader lock');
    // Код нужен вызывающему коду, чтобы отличить занятый lock от реальной ошибки БД.
    lockError.code = 'LEADER_LOCK_BUSY';
    completeDatabaseAccess(telemetry, telemetry.sequence, 'acquire leader lock', lockError);
    throw lockError;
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
      const sql = `SELECT ${EVENT_COLUMNS} FROM scheduled_events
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
        WHERE id = ANY($1::uuid[]) AND status = 'scheduled' RETURNING ${EVENT_COLUMNS};`;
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
        WHERE id = ANY($1::uuid[]) AND status = 'processing' RETURNING ${EVENT_COLUMNS};`;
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
        WHERE id = $1 AND status = 'scheduled' RETURNING ${EVENT_COLUMNS};`;
      return (await queryWithTrace(pool, sql, [id], 'claim event before execution')).rows[0] || null;
    },
    ...buildStatusTransitionQueries(pool),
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
     * Загружает сохранённые метаданные Кинопоиска одного события по требованию карточки.
     * @param {string} id UUID события расписания.
     * @returns {Promise<object | null>} Объект kinopoisk_info из JSONB либо null.
     * @throws {Error} Если SQL-запрос завершился ошибкой.
     */
    getEventKinopoiskInfo: (id) => getEventKinopoiskInfo(pool, id),
  };
}

/**
 * Создаёт SQL-запросы переходов статуса выполняемого события.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @returns {object} Методы переходов в completed, command_sent, failed и requeue.
 */
function buildStatusTransitionQueries(pool) {
  return {
    /**
     * Сохраняет подтверждённое завершение внешнего действия и очищает лог ошибки.
     * @param {string} id Идентификатор события.
     * @returns {Promise<object | null>} Обновлённое событие либо null, если запись отсутствует.
     * @throws {Error} Если запрос обновления не выполнен.
     */
    markCompleted: async (id) => {
      const sql = `UPDATE scheduled_events
        SET status = 'completed', executed_at = now(), error_message = NULL, updated_at = now()
        WHERE id = $1 RETURNING ${EVENT_COLUMNS};`;
      return (await queryWithTrace(pool, sql, [id], 'mark event completed')).rows[0] || null;
    },
    /**
     * Переводит событие-команду в статус command_sent и сохраняет лог сообщений медиабота.
     * @param {string} id Идентификатор события.
     * @param {string} botLog Собранный лог сообщений от целевого медиабота.
     * @returns {Promise<object | null>} Обновлённое событие либо null, если запись отсутствует.
     * @throws {Error} Если запрос обновления не выполнен.
     */
    markCommandSent: async (id, botLog) => {
      const sql = `UPDATE scheduled_events
        SET status = 'command_sent', executed_at = COALESCE(executed_at, now()), error_message = $2, updated_at = now()
        WHERE id = $1 AND status IN ('processing', 'command_sent') RETURNING ${EVENT_COLUMNS};`;
      return (await queryWithTrace(pool, sql, [id, botLog], 'mark event command_sent')).rows[0] || null;
    },
    /**
     * Сохраняет окончательную ошибку выполнения события (или лог отладки при ошибке бота).
     * @param {string} id Идентификатор события.
     * @param {string} errorMessage Причина или лог завершения со статусом failed.
     * @returns {Promise<object | null>} Обновлённое событие либо null, если запись отсутствует.
     * @throws {Error} Если запрос обновления не выполнен.
     */
    markFailed: async (id, errorMessage) => {
      const sql = `UPDATE scheduled_events SET status = 'failed', error_message = $2, updated_at = now() WHERE id = $1 RETURNING ${EVENT_COLUMNS};`;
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
      const sql = `UPDATE scheduled_events SET status = 'scheduled', locked_at = NULL, error_message = $2, updated_at = now() WHERE id = $1 RETURNING ${EVENT_COLUMNS};`;
      return (await queryWithTrace(pool, sql, [id, errorMessage], 'requeue event')).rows[0] || null;
    },
  };
}

/**
 * Создаёт SQL-операции, доступные только административному интерфейсу.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @returns {object} Методы административной работы с событиями.
 */
function buildAdminQueries(pool) {
  return {
    /**
     * Возвращает failed-медиа в очередь с новым временем и прежней длительностью.
     * @param {string} id Идентификатор события.
     * @param {number} version Ожидаемая версия записи.
     * @param {Date} startAt Новое время запуска.
     * @param {Date} endAt Новое время окончания.
     * @returns {Promise<object | null>} Обновлённое событие или null при конфликте.
     * @throws {Error} Если SQL-операция повтора не выполнена.
     */
    retryFailedEvent: (id, version, startAt, endAt) => retryFailedEvent(pool, id, version, startAt, endAt),
    /**
     * Удаляет запись окончательно только после наступления времени её начала.
     * @param {string} id Идентификатор события.
     * @returns {Promise<object | null>} Удалённое событие либо null, если оно отсутствует или ещё не началось.
     * @throws {Error} Если SQL-операция удаления не выполнена.
     */
    deletePastEvent: (id) => deletePastEvent(pool, id),
    /**
     * Удаляет ещё не запущенное событие по id и версии: отмена scheduled выполняется удалением.
     * @param {string} id Идентификатор события.
     * @param {number} version Ожидаемая версия записи.
     * @returns {Promise<object | null>} Удалённое событие либо null, если статус уже изменился.
     * @throws {Error} Если SQL-операция удаления не выполнена.
     */
    deleteScheduledEvent: (id, version) => deleteSchedulerEvent(pool, id, version),
  };
}

/**
 * Безопасно переводит только failed-медиа в scheduled с условием версии.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {string} id Идентификатор события.
 * @param {number} version Ожидаемая версия записи.
 * @param {Date} startAt Новое время запуска.
 * @param {Date} endAt Новое время окончания.
 * @returns {Promise<object | null>} Обновлённая запись или null при конфликте.
 * @throws {Error} Если SQL-операция повтора не выполнена.
 */
async function retryFailedEvent(pool, id, version, startAt, endAt) {
  const sql = `UPDATE scheduled_events SET status = 'scheduled', start_at = $3, end_at = $4,
    attempts = 0, locked_at = NULL, executed_at = NULL, error_message = NULL,
    version = version + 1, updated_at = now()
    WHERE id = $1 AND version = $2 AND status = 'failed' AND kind = 'media' RETURNING ${EVENT_COLUMNS};`;
  return (await queryWithTrace(pool, sql, [id, version, startAt, endAt], 'admin retry failed event')).rows[0] || null;
}

/**
 * Вставляет медиа-событие, событие-команду или запись просмотра (watched) в PostgreSQL.
 * Метаданные kinopoisk_info сохраняются один раз при вставке (как JSONB) и не возвращаются в RAM-строке.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {object} event Проверенное событие; status по умолчанию 'scheduled', kpid, poster, kinopoiskType и kinopoiskInfo по умолчанию null.
 * @returns {Promise<object>} Созданная запись без тяжёлой колонки kinopoisk_info.
 * @throws {Error} Если запрос вставки не выполнен.
 */
async function insertEvent(pool, event) {
  const sql = `INSERT INTO scheduled_events
    (kind, media_url, media_type, media_id, command_id, command_query, title, start_at, end_at, skip_current, created_by, status, kpid, poster, kinopoisk_type, kinopoisk_info, rezka_url, kp_url, media_spec, schedule_group_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18, $19::jsonb, $20) RETURNING ${EVENT_COLUMNS};`;
  const kinopoiskInfoJson = event.kinopoiskInfo ? JSON.stringify(event.kinopoiskInfo) : null;
  const mediaSpecJson = event.mediaSpec ? JSON.stringify(event.mediaSpec) : null;
  const values = [
    event.kind || 'media',
    event.mediaUrl ?? null,
    event.mediaType ?? null,
    event.mediaId ?? null,
    event.commandId ?? null,
    event.commandQuery ?? null,
    event.title,
    event.startAt,
    event.endAt,
    event.skipCurrent,
    event.createdBy,
    event.status ?? 'scheduled',
    event.kpid ?? null,
    event.poster ?? null,
    event.kinopoiskType ?? null,
    kinopoiskInfoJson,
    event.rezkaUrl ?? null,
    event.kpUrl ?? null,
    mediaSpecJson,
    event.scheduleGroupId ?? null,
  ];
  return (await queryWithTrace(pool, sql, values, 'insert event')).rows[0];
}

/**
 * Обновляет событие только при совпадении версии и scheduled-статуса.
 * Колонки kpid и kinopoisk_info при редактировании не перезаписываются.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {object} event Проверенное изменение с id и version.
 * @returns {Promise<object | null>} Обновлённая запись либо null при конфликте.
 * @throws {Error} Если запрос обновления не выполнен.
 */
async function updateEvent(pool, event) {
  const sql = `UPDATE scheduled_events
    SET kind = $3, media_url = $4, media_type = $5, media_id = $6,
      command_id = $7, command_query = $8,
      title = $9, start_at = $10, end_at = $11, skip_current = $12,
      poster = $13, rezka_url = COALESCE($14, rezka_url),
      version = version + 1, updated_at = now()
    WHERE id = $1 AND version = $2 AND status = 'scheduled' RETURNING ${EVENT_COLUMNS};`;
  const values = [
    event.id,
    event.version,
    event.kind || 'media',
    event.mediaUrl ?? null,
    event.mediaType ?? null,
    event.mediaId ?? null,
    event.commandId ?? null,
    event.commandQuery ?? null,
    event.title,
    event.startAt,
    event.endAt,
    event.skipCurrent,
    event.poster ?? null,
    event.rezkaUrl ?? null,
  ];
  return (await queryWithTrace(pool, sql, values, 'update event')).rows[0] || null;
}

/**
 * Читает сохранённый JSONB-снимок kinopoisk_info для одного события по UUID.
 * Выделено в отдельный запрос, чтобы не включать тяжёлый JSONB в массовый список событий и RAM-кеш.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {string} id UUID события расписания.
 * @returns {Promise<object | null>} Объект kinopoisk_info либо null, если запись отсутствует или метаданных нет.
 * @throws {Error} Если SQL-запрос завершился ошибкой.
 */
async function getEventKinopoiskInfo(pool, id) {
  const sql = 'SELECT kinopoisk_info FROM scheduled_events WHERE id = $1;';
  const row = (await queryWithTrace(pool, sql, [id], 'select event kinopoisk_info')).rows[0];
  return row?.kinopoisk_info ?? null;
}

/**
 * Удаляет событие только если оно уже не имеет статус scheduled.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {string} id Идентификатор события.
 * @returns {Promise<object | null>} Удалённая запись или null, если она отсутствует или ещё scheduled.
 * @throws {Error} Если DELETE-запрос завершился ошибкой.
 */
async function deletePastEvent(pool, id) {
  const sql = `DELETE FROM scheduled_events
    WHERE id = $1 AND status <> 'scheduled'
    RETURNING ${EVENT_COLUMNS};`;
  return (await queryWithTrace(pool, sql, [id], 'delete non-scheduled event')).rows[0] || null;
}

/**
 * Удаляет scheduled-событие, если версия и статус всё ещё совпадают.
 * Условие по статусу не даёт удалить событие, которое scheduler уже закрепил как processing.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {string} id Идентификатор события.
 * @param {number} version Ожидаемая версия записи.
 * @returns {Promise<object | null>} Удалённое событие либо null при изменении версии или статуса.
 * @throws {Error} Если DELETE-запрос завершился ошибкой.
 */
async function deleteSchedulerEvent(pool, id, version) {
  const sql = `DELETE FROM scheduled_events
    WHERE id = $1 AND version = $2 AND status = 'scheduled'
    RETURNING ${EVENT_COLUMNS};`;
  return (await queryWithTrace(pool, sql, [id, version], 'delete scheduled event')).rows[0] || null;
}

/**
 * Создаёт SQL-операции чтения и записи таблицы settings.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @returns {object} Методы getSetting/saveSetting и обёртки для списка URL-исключений watched.
 */
function buildSettingsQueries(pool) {
  return {
    /**
     * Читает значение настройки по ключу.
     * @param {string} key Ключ настройки.
     * @returns {Promise<* | null>} Разобранное JSONB-значение или null, если ключа нет.
     * @throws {Error} Если SELECT завершился ошибкой.
     */
    getSetting: (key) => getSetting(pool, key),
    /**
     * Сохраняет значение настройки (insert или update).
     * @param {string} key Ключ настройки.
     * @param {*} value Значение, сериализуемое в JSON.
     * @returns {Promise<*>} Сохранённое значение из БД.
     * @throws {Error} Если UPSERT завершился ошибкой.
     */
    saveSetting: (key, value) => saveSetting(pool, key, value),
    /**
     * Загружает все строки таблицы settings одним SQL-запросом.
     * @returns {Promise<Map<string, *>>} Карта key -> JSONB-значение.
     * @throws {Error} Если SELECT завершился ошибкой.
     */
    loadAllSettings: () => loadAllSettings(pool),
    /**
     * Атомарно сохраняет пакет настроек (массив пар [key, value]) одним UPSERT-запросом.
     * @param {Array<[string, *]>} entries Пары ключ-значение для сохранения.
     * @returns {Promise<Map<string, *>>} Карта сохранённых значений из БД.
     * @throws {Error} Если UPSERT завершился ошибкой.
     */
    saveSettingsBatch: (entries) => saveSettingsBatch(pool, entries),
    /**
     * Читает список URL-исключений автозаписи просмотров.
     * @returns {Promise<Array<string>>} Массив строк; [] если настройки нет или она не массив.
     * @throws {Error} Если SELECT завершился ошибкой.
     */
    loadWatchedUrlExclusions: async () => {
      const value = await getSetting(pool, WATCHED_URL_EXCLUSIONS_KEY);
      return Array.isArray(value) ? value.filter((url) => typeof url === 'string') : [];
    },
    /**
     * Сохраняет список URL-исключений автозаписи просмотров.
     * @param {Array<string>} urls Проверенный массив URL.
     * @returns {Promise<Array<string>>} Сохранённый массив.
     * @throws {Error} Если UPSERT завершился ошибкой.
     */
    saveWatchedUrlExclusions: (urls) => saveSetting(pool, WATCHED_URL_EXCLUSIONS_KEY, urls),
    /**
     * Читает настройки отображения постер-фона в календаре (по умолчанию оба флага включены).
     * @returns {Promise<{showChipPosters: boolean, showDialogPosters: boolean}>} Нормализованные флаги постеров.
     * @throws {Error} Если SELECT завершился ошибкой.
     */
    loadPosterSettings: async () => {
      const value = await getSetting(pool, POSTER_SETTINGS_KEY);
      return normalizePosterSettings(value);
    },
    /**
     * Сохраняет настройки отображения постер-фона в календаре.
     * @param {{showChipPosters: boolean, showDialogPosters: boolean}} posterSettings Проверенные флаги постеров.
     * @returns {Promise<{showChipPosters: boolean, showDialogPosters: boolean}>} Сохранённые нормализованные флаги.
     * @throws {Error} Если UPSERT завершился ошибкой.
     */
    savePosterSettings: async (posterSettings) => {
      const saved = await saveSetting(pool, POSTER_SETTINGS_KEY, normalizePosterSettings(posterSettings));
      return normalizePosterSettings(saved);
    },
    /**
     * Читает настройки автоскипа прикреплённых видео-заглушек канала.
     * @returns {Promise<{skipPlaceholder: boolean, placeholderUrls: Array<string>}>} Нормализованные настройки видео-заглушки.
     * @throws {Error} Если SELECT завершился ошибкой.
     */
    loadPlaceholderSettings: async () => {
      const value = await getSetting(pool, PLACEHOLDER_SETTINGS_KEY);
      return normalizePlaceholderSettings(value);
    },
    /**
     * Сохраняет настройки автоскипа прикреплённых видео-заглушек канала.
     * @param {{skipPlaceholder: boolean, placeholderUrls: Array<string>}} placeholderSettings Проверенные настройки видео-заглушки.
     * @returns {Promise<{skipPlaceholder: boolean, placeholderUrls: Array<string>}>} Сохранённые нормализованные настройки.
     * @throws {Error} Если UPSERT завершился ошибкой.
     */
    savePlaceholderSettings: async (placeholderSettings) => {
      const saved = await saveSetting(
        pool,
        PLACEHOLDER_SETTINGS_KEY,
        normalizePlaceholderSettings(placeholderSettings),
      );
      return normalizePlaceholderSettings(saved);
    },
    /**
     * Читает строки cookie стороннего сервиса-парсера (ключи rezka_cookie и filmix_cookie).
     * @returns {Promise<{rezkaCookie: string, filmixCookie: string}>} Нормализованные строки cookie.
     * @throws {Error} Если SELECT завершился ошибкой.
     */
    loadParserCookies: () => loadParserCookies(pool),
    /**
     * Сохраняет строки cookie стороннего сервиса-парсера в ключи rezka_cookie и filmix_cookie.
     * @param {{rezkaCookie: string, filmixCookie: string}} parserCookies Проверенные строки cookie.
     * @returns {Promise<{rezkaCookie: string, filmixCookie: string}>} Сохранённые нормализованные строки cookie.
     * @throws {Error} Если UPSERT завершился ошибкой.
     */
    saveParserCookies: (parserCookies) => saveParserCookies(pool, parserCookies),
    /**
     * Читает переопределение минимального ранга админки (ключ min_admin_rank).
     * @returns {Promise<number | null>} Число из таблицы settings или null, если ключ не задан.
     * @throws {Error} Если SELECT завершился ошибкой.
     */
    loadMinAdminRank: async () => {
      const value = await getSetting(pool, MIN_ADMIN_RANK_KEY);
      return normalizeMinAdminRank(value);
    },
    /**
     * Сохраняет минимальный ранг для кнопки «Админ» в таблице settings (ключ min_admin_rank).
     * @param {number} rank Проверенное конечное число ранга.
     * @returns {Promise<number>} Сохранённое числовое значение из БД.
     * @throws {Error} Если UPSERT завершился ошибкой.
     */
    saveMinAdminRank: async (rank) => {
      const saved = await saveSetting(pool, MIN_ADMIN_RANK_KEY, rank);
      return normalizeMinAdminRank(saved);
    },
    /**
     * Читает базовый URL сервиса MoovieAPI из таблицы settings (ключ moovieapi_url).
     * @returns {Promise<string>} Нормализованный URL без завершающего слеша или пустая строка, если ключ не задан.
     * @throws {Error} Если SELECT завершился ошибкой.
     */
    loadMoovieApiUrl: async () => {
      const value = await getSetting(pool, MOOVIEAPI_URL_KEY);
      return normalizeMoovieApiUrl(value);
    },
    /**
     * Сохраняет базовый URL сервиса MoovieAPI в таблицу settings (ключ moovieapi_url).
     * @param {string} url Базовый URL сервиса MoovieAPI.
     * @returns {Promise<string>} Сохранённый нормализованный URL из БД.
     * @throws {Error} Если UPSERT завершился ошибкой.
     */
    saveMoovieApiUrl: async (url) => {
      const normalized = normalizeMoovieApiUrl(url);
      const saved = await saveSetting(pool, MOOVIEAPI_URL_KEY, normalized);
      return normalizeMoovieApiUrl(saved);
    },
    /**
     * Читает токен доступа к логам ошибок MoovieAPI из таблицы settings (ключ moovieapi_logs_token).
     * @returns {Promise<string>} Обрезанная строка токена или пустая строка, если ключ не задан.
     * @throws {Error} Если SELECT завершился ошибкой.
     */
    loadMoovieApiLogsToken: async () => {
      const value = await getSetting(pool, MOOVIEAPI_LOGS_TOKEN_KEY);
      return normalizeCookieValue(value);
    },
    /**
     * Сохраняет токен доступа к логам ошибок MoovieAPI в таблицу settings (ключ moovieapi_logs_token).
     * @param {string} token Непустая или пустая строка токена.
     * @returns {Promise<string>} Сохранённое нормализованное значение из БД.
     * @throws {Error} Если UPSERT завершился ошибкой.
     */
    saveMoovieApiLogsToken: async (token) => {
      const normalized = normalizeCookieValue(token);
      const saved = await saveSetting(pool, MOOVIEAPI_LOGS_TOKEN_KEY, normalized);
      return normalizeCookieValue(saved);
    },
  };
}

/**
 * Читает строки rezka_cookie и filmix_cookie из таблицы settings одним SQL-запросом.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @returns {Promise<{rezkaCookie: string, filmixCookie: string}>} Значения cookie (пустые строки, если ключи ещё не созданы).
 * @throws {Error} Если SELECT завершился ошибкой.
 */
async function loadParserCookies(pool) {
  const sql = 'SELECT key, value FROM settings WHERE key = ANY($1::text[]);';
  const result = await queryWithTrace(
    pool,
    sql,
    [[REZKA_COOKIE_KEY, FILMIX_COOKIE_KEY]],
    'load parser cookies',
  );
  const rowsByKey = new Map(result.rows.map((row) => [row.key, row.value]));
  return normalizeParserCookies({
    rezkaCookie: rowsByKey.get(REZKA_COOKIE_KEY),
    filmixCookie: rowsByKey.get(FILMIX_COOKIE_KEY),
  });
}

/**
 * Сохраняет строки rezka_cookie и filmix_cookie в таблицу settings одним атомарным UPSERT.
 * Значения сериализуются через JSON.stringify, чтобы в колонку JSONB записались скалярные JSON-строки.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {{rezkaCookie?: string, filmixCookie?: string}} parserCookies Проверенные строки cookie.
 * @returns {Promise<{rezkaCookie: string, filmixCookie: string}>} Сохранённые нормализованные значения из БД.
 * @throws {Error} Если UPSERT завершился ошибкой.
 */
async function saveParserCookies(pool, parserCookies) {
  const normalized = normalizeParserCookies(parserCookies);
  const sql = `INSERT INTO settings (key, value, updated_at)
    VALUES ($1, $2::jsonb, now()), ($3, $4::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    RETURNING key, value;`;
  const params = [
    REZKA_COOKIE_KEY,
    JSON.stringify(normalized.rezkaCookie),
    FILMIX_COOKIE_KEY,
    JSON.stringify(normalized.filmixCookie),
  ];
  const result = await queryWithTrace(pool, sql, params, 'save parser cookies');
  const rowsByKey = new Map(result.rows.map((row) => [row.key, row.value]));
  return normalizeParserCookies({
    rezkaCookie: rowsByKey.get(REZKA_COOKIE_KEY),
    filmixCookie: rowsByKey.get(FILMIX_COOKIE_KEY),
  });
}

/**
 * Приводит JSONB-значение настройки min_admin_rank к конечному числу либо null.
 * @param {*} value Сырое значение из таблицы settings.
 * @returns {number | null} Конечное число ранга или null, если значение не задано/некорректно.
 */
function normalizeMinAdminRank(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Приводит сырое JSONB-значение одной строки cookie к обрезанной строке.
 * @param {*} value Сырое значение из БД или входного объекта.
 * @returns {string} Строка cookie либо пустая строка.
 */
function normalizeCookieValue(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Приводит сырое JSONB-значение moovieapi_url к строке без завершающих слешей.
 * @param {*} value Сырое значение из таблицы settings.
 * @returns {string} Нормализованный URL либо пустая строка.
 */
function normalizeMoovieApiUrl(value) {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
}

/**
 * Приводит объект настроек cookie парсера к паре строковых полей rezkaCookie и filmixCookie.
 * @param {*} value Сырое значение настроек cookie.
 * @returns {{rezkaCookie: string, filmixCookie: string}} Нормализованные строки cookie.
 */
function normalizeParserCookies(value) {
  return {
    rezkaCookie: normalizeCookieValue(value?.rezkaCookie ?? value?.rezka_cookie),
    filmixCookie: normalizeCookieValue(value?.filmixCookie ?? value?.filmix_cookie),
  };
}

/**
 * Приводит JSONB-значение настроек видео-заглушки к полному объекту с массивом ссылок и переключателем.
 * Поддерживает миграцию на лету со старого строкового поля placeholderUrl в массив placeholderUrls.
 * @param {*} value Сырое значение из БД или параметра сохранения.
 * @returns {{skipPlaceholder: boolean, placeholderUrls: Array<string>}} Нормализованные настройки видео-заглушки.
 */
function normalizePlaceholderSettings(value) {
  return {
    skipPlaceholder: typeof value?.skipPlaceholder === 'boolean'
      ? value.skipPlaceholder
      : DEFAULT_PLACEHOLDER_SETTINGS.skipPlaceholder,
    placeholderUrls: normalizePlaceholderUrls(value),
  };
}

/**
 * Извлекает и нормализует массив ссылок видео-заглушки из JSONB-значения настройки.
 * @param {*} value Сырое значение настройки из БД или запроса сохранения.
 * @returns {Array<string>} Массив обрезанных непустых уникальных ссылок.
 */
function normalizePlaceholderUrls(value) {
  if (Array.isArray(value?.placeholderUrls)) {
    return deduplicateTrimmedUrls(value.placeholderUrls);
  }
  if (typeof value?.placeholderUrl === 'string') {
    return deduplicateTrimmedUrls(value.placeholderUrl.split(','));
  }
  return [...DEFAULT_PLACEHOLDER_SETTINGS.placeholderUrls];
}

/**
 * Обрезает пробелы вокруг URL, отбрасывает пустые элементы и удаляет дубликаты с сохранением порядка.
 * @param {Array<*>} rawUrls Сырой список кандидатов на URL.
 * @returns {Array<string>} Очищенный список уникальных непустых строк.
 */
function deduplicateTrimmedUrls(rawUrls) {
  const cleaned = rawUrls
    .filter((url) => typeof url === 'string')
    .map((url) => url.trim())
    .filter((url) => url.length > 0);
  return [...new Set(cleaned)];
}

/**
 * Приводит JSONB-значение настроек постеров к полному объекту булевых флагов.
 * @param {*} value Сырое значение из БД или параметра сохранения.
 * @returns {{showChipPosters: boolean, showDialogPosters: boolean}} Объект с дефолтами true.
 */
function normalizePosterSettings(value) {
  return {
    showChipPosters: typeof value?.showChipPosters === 'boolean'
      ? value.showChipPosters
      : DEFAULT_POSTER_SETTINGS.showChipPosters,
    showDialogPosters: typeof value?.showDialogPosters === 'boolean'
      ? value.showDialogPosters
      : DEFAULT_POSTER_SETTINGS.showDialogPosters,
  };
}

/**
 * Читает JSONB-значение настройки.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {string} key Ключ настройки.
 * @returns {Promise<* | null>} Значение или null, если ключ отсутствует.
 * @throws {Error} Если SELECT завершился ошибкой.
 */
async function getSetting(pool, key) {
  const sql = 'SELECT value FROM settings WHERE key = $1;';
  const result = await queryWithTrace(pool, sql, [key], 'get setting');
  return result.rows[0]?.value ?? null;
}

/**
 * Сохраняет JSONB-значение настройки через UPSERT.
 * Значение передаётся строкой JSON с приведением ::jsonb: без JSON.stringify драйвер pg
 * сериализует JS-массив как PostgreSQL ARRAY ('{a,b}'), и запись в JSONB упадёт.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {string} key Ключ настройки.
 * @param {*} value Значение, сериализуемое в JSON.
 * @returns {Promise<*>} Сохранённое значение из БД.
 * @throws {Error} Если UPSERT завершился ошибкой.
 */
async function saveSetting(pool, key, value) {
  const sql = `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    RETURNING value;`;
  const result = await queryWithTrace(pool, sql, [key, JSON.stringify(value)], 'save setting');
  return result.rows[0].value;
}

/**
 * Читает все ключи и JSONB-значения таблицы settings одним SQL-запросом.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @returns {Promise<Map<string, *>>} Карта ключ -> разобранное JSONB-значение.
 * @throws {Error} Если SELECT завершился ошибкой.
 */
async function loadAllSettings(pool) {
  const sql = 'SELECT key, value FROM settings ORDER BY key;';
  const result = await queryWithTrace(pool, sql, [], 'load all settings');
  return new Map(result.rows.map((row) => [row.key, row.value]));
}

/**
 * Сохраняет пакет настроек одним параметризованным UPSERT-запросом.
 * @param {Pool} pool Пул соединений PostgreSQL.
 * @param {Array<[string, *]>} entries Массив пар [key, value].
 * @returns {Promise<Map<string, *>>} Карта сохранённых значений из БД.
 * @throws {Error} Если UPSERT завершился ошибкой.
 */
async function saveSettingsBatch(pool, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return new Map();
  const placeholders = [];
  const params = [];
  for (let index = 0; index < entries.length; index += 1) {
    const [key, value] = entries[index];
    const base = index * 2;
    placeholders.push(`($${base + 1}, $${base + 2}::jsonb, now())`);
    params.push(key, JSON.stringify(value));
  }
  const sql = `INSERT INTO settings (key, value, updated_at)
    VALUES ${placeholders.join(', ')}
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    RETURNING key, value;`;
  const result = await queryWithTrace(pool, sql, params, 'save settings batch');
  return new Map(result.rows.map((row) => [row.key, row.value]));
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

export {
  DEFAULT_MIN_ADMIN_RANK,
  DEFAULT_PARSER_COOKIES,
  DEFAULT_PLACEHOLDER_SETTINGS,
  DEFAULT_PLACEHOLDER_VIDEO_URL,
  DEFAULT_PLACEHOLDER_VIDEO_URLS,
  FILMIX_COOKIE_KEY,
  MIN_ADMIN_RANK_KEY,
  REZKA_COOKIE_KEY,
  createDatabaseTelemetry,
  createDb,
  getDatabaseStatus,
  queryWithTrace,
};
