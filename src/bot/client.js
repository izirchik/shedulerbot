// src/bot/client.js — подключение к CyTube через socket.io-client, вход в комнату, переподключение и фильтр PM.
// Общается с внешним сокетом CyTube, обновляет registry (включая копию плейлиста) и вызывает коллбэки фасада bot/.
// Не знает о БД и планировщике; принимает только авторизационные PM по шаблону AUTH_PM_PATTERN.

import { io } from 'socket.io-client';
import { createLogger, runWithTraceId, short } from '../logger.js';

const log = createLogger('bot/client');
const AUTH_PM_PATTERN = /^Авторизация для редактирования календаря\. Key: [0-9a-f]{32}$/;
// По умолчанию число попыток повторного входа не ограничено.
const DEFAULT_RECONNECT_ATTEMPTS = Infinity;
// Ступени задержек перед первыми 4 попытками переподключения (сразу, 3 с, 20 с, 40 с) в миллисекундах.
const RECONNECT_SCHEDULE_MS = [0, 3_000, 20_000, 40_000];
// Пауза между последующими попытками повторного входа (с 5-й и далее) — 60 секунд в миллисекундах.
const RECONNECT_STEADY_DELAY_MS = 60_000;
// Таймаут установки WebSocket-соединения с сервером CyTube в миллисекундах.
const SOCKET_CONNECT_TIMEOUT_MS = 15_000;
// Таймаут полного входа в комнату (login + userlist + permissions) после connect в миллисекундах.
const ROOM_JOIN_TIMEOUT_MS = 15_000;
// Длительность по умолчанию для медиа без длительности (live-трансляции, seconds <= 0): 1 час в секундах.
const DEFAULT_MEDIA_SECONDS = 3600;
const HANDLED_CYTUBE_EVENTS = [
  'connect',
  'needPassword',
  'login',
  'disconnect',
  'kick',
  'connect_error',
  'userlist',
  'addUser',
  'userLeave',
  'setUserRank',
  'setPermissions',
  'setPlaylistLocked',
  'channelOpts',
  'setChannelOpts',
  'pm',
  'playlist',
  'queue',
  'delete',
  'moveVideo',
  'setTemp',
  'setCurrent',
  'jumpTo',
  'changeMedia',
];
const LOGGED_CYTUBE_OUTGOING_EVENTS = [
  'joinChannel',
  'login',
  'channelPassword',
  'queue',
  'jumpTo',
  'chatMsg',
];

/**
 * @typedef {Object} ClientState
 * @property {object | null} socket Активный экземпляр сокета CyTube или null.
 * @property {boolean} kicked Признак того, что бот был исключён из комнаты.
 * @property {boolean} stopped Признак ручной остановки клиента.
 * @property {number} reconnectAttempt Номер текущей серии повторных попыток входа в комнату.
 * @property {NodeJS.Timeout | null} reconnectTimer Таймер отложенной попытки переподключения.
 * @property {NodeJS.Timeout | null} joinTimer Таймер ожидания полной синхронизации комнаты.
 * @property {number} generation Счётчик поколений подключения для отсечения устаревших асинхронных шагов.
 */

/**
 * @typedef {Object} MediaChange
 * @property {string} title Название медиа из changeMedia.
 * @property {string} type Тип медиа CyTube (yt, vi, fi и т. п.).
 * @property {string} id Идентификатор медиа CyTube.
 * @property {number} seconds Длительность в секундах (3600, если CyTube прислал <= 0).
 * @property {number | null} uid uid текущего элемента локальной копии плейлиста или null.
 * @property {string} queueby Ник добавившего элемент из локальной копии плейлиста или ''.
 */

/**
 * @typedef {Object} ClientCallbacks
 * @property {(from: string, text: string) => void} onPm Получен авторизационный PM.
 * @property {() => void} onStateChange Изменилось состояние подключения или реестра.
 * @property {(media: MediaChange) => void} onMedia В комнате началось новое медиа (changeMedia).
 * @property {(eventName: string) => void} [onPlaylist] Обновилась локальная копия плейлиста комнаты.
 */

/**
 * @typedef {Object} ClientSession
 * @property {object} config Конфигурация подключения CyTube.
 * @property {object} registry Реестр пользователей и прав комнаты.
 * @property {ClientCallbacks} callbacks Коллбэки фасада бота.
 * @property {string} botNameLower Имя учётной записи бота в нижнем регистре.
 * @property {ClientState} state Текущее состояние подключения и таймеров.
 */

// Конвейер клиента: connectClient → resolveSocketUrl → openSocket → вход в комнату (joinChannel + login + реестр) → при обрыве или kick отложенный повтор через scheduleReconnect.
/**
 * Создаёт клиент подключения к комнате CyTube с ограниченным числом попыток повторного входа.
 * @param {object} config Конфигурация CyTube и лимита попыток переподключения.
 * @param {object} registry Реестр состояния комнаты CyTube.
 * @param {ClientCallbacks} callbacks Коллбэки событий бота.
 * @returns {object} Публичный интерфейс клиента CyTube.
 */
function createClient(config, registry, callbacks) {
  const session = {
    config,
    registry,
    callbacks,
    botNameLower: config.cytubeUser.toLowerCase(),
    state: makeInitialState(),
  };

  return {
    connect: () => connectClient(session),
    disconnect: () => disconnectClient(session),
    reconnect: () => reconnectClient(session),
    sendPm: (to, msg) => sendPm(session.state, to, msg),
    getSocket: () => session.state.socket,
    isConnected: () => Boolean(session.state.socket?.connected),
    isKicked: () => session.state.kicked,
  };
}

/**
 * Создаёт начальное состояние клиента до открытия соединения.
 * @returns {ClientState} Пустое состояние подключения и таймеров.
 */
function makeInitialState() {
  return {
    socket: null,
    kicked: false,
    stopped: false,
    reconnectAttempt: 0,
    reconnectTimer: null,
    joinTimer: null,
    generation: 0,
  };
}

/**
 * Открывает подключение к CyTube; при недоступности socketconfig переходит к отложенным попыткам.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @returns {Promise<void>} Завершается после создания сокета или постановки повтора в очередь.
 */
async function connectClient(session) {
  const { config, state } = session;
  state.stopped = false;
  state.kicked = false;
  state.reconnectAttempt = 0;
  clearTimers(state);
  closeSocket(state);
  const generation = nextGeneration(state);
  try {
    const socketUrl = await resolveSocketUrl(config);
    if (state.stopped || state.generation !== generation) return;
    openSocket(session, socketUrl);
  } catch (err) {
    if (state.stopped || state.generation !== generation) return;
    log.warn({ err }, 'Не удалось получить адрес сокета при старте подключения, переход к повторам');
    failConnectionAttempt(session, 'socketconfig_error');
  }
}

/**
 * Останавливает сокет и таймеры переподключения, сбрасывает реестр и уведомляет подписчиков.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @returns {void} Ничего не возвращает.
 */
function disconnectClient(session) {
  const { state, registry, callbacks } = session;
  state.stopped = true;
  nextGeneration(state);
  log.info({ isConnected: Boolean(state.socket?.connected) }, 'Отключение клиента CyTube');
  clearTimers(state);
  closeSocket(state);
  registry.reset();
  callbacks.onStateChange();
}

/**
 * Принудительно перезапускает подключение к CyTube с новым лимитом попыток.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @returns {Promise<void>} Завершается после инициации нового подключения.
 */
async function reconnectClient(session) {
  log.warn({}, 'Перезапуск подключения к CyTube');
  disconnectClient(session);
  await connectClient(session);
}

/**
 * Отправляет личное сообщение указанному пользователю CyTube.
 * @param {ClientState} state Состояние клиента с текущим сокетом.
 * @param {string} to Имя получателя PM.
 * @param {string} msg Текст личного сообщения.
 * @returns {void} Ничего не возвращает; при отсутствии подключения вызов игнорируется.
 */
function sendPm(state, to, msg) {
  if (!state.socket?.connected || !to || !msg) return;
  log.info({ to }, 'Отправка ответного PM пользователю');
  log.trace({ to, raw: { to, msg } }, 'CyTube ← pm');
  state.socket.emit('pm', { to, msg, meta: {} });
}

/**
 * Запрашивает актуальный WebSocket-адрес канала в socketconfig или берёт резервный URL из конфига.
 * @param {object} config Конфигурация CyTube-хоста и канала.
 * @returns {Promise<string>} URL Socket.IO-сервера для подключения.
 * @throws {Error} Если socketconfig недоступен и не задан CYTUBE_SOCKET_URL.
 */
async function resolveSocketUrl(config) {
  const endpoint = `${config.cytubeHost.replace(/\/$/, '')}/socketconfig/${config.cytubeChannel}.json`;
  log.trace({ endpoint }, 'Запрос socketconfig');
  try {
    const response = await fetch(endpoint);
    log.trace({ status: response.status, ok: response.ok }, 'Получен HTTP-ответ socketconfig');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    log.trace({ serverCount: Array.isArray(data?.servers) ? data.servers.length : 0, raw: data }, 'Данные socketconfig разобраны');

    const url = pickServerUrl(data);
    if (url) {
      log.info({ socketUrl: url }, 'Socket URL получен из socketconfig');
      return url;
    }
  } catch (err) {
    log.warn({ err, endpoint }, 'Не удалось получить socketconfig, будет использован fallback');
  }

  if (!config.cytubeSocketUrl) {
    log.error({ endpoint }, 'Socket URL отсутствует в socketconfig и CYTUBE_SOCKET_URL');
    throw new Error('Не удалось получить socketconfig и не задан CYTUBE_SOCKET_URL');
  }
  log.info({ socketUrl: config.cytubeSocketUrl }, 'Используется fallback Socket URL');
  return config.cytubeSocketUrl;
}

/**
 * Выбирает предпочтительный защищённый сервер из ответа socketconfig.
 * @param {object} data Разобранный JSON-ответ socketconfig.
 * @returns {string | null} Адрес сервера или null при пустом списке.
 */
function pickServerUrl(data) {
  const servers = data?.servers;
  if (!Array.isArray(servers) || servers.length === 0) return null;
  const secure = servers.find((server) => server.secure);
  return (secure || servers[0]).url || null;
}

// Встроенный reconnection Socket.IO отключён: он не срабатывает при kick и io server disconnect,
// не перечитывает socketconfig и не учитывает фактический вход в комнату (registry.isFresh()).
/**
 * Создаёт новый экземпляр сокета без встроенного автоповтора и привязывает обработчики.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {string} socketUrl Адрес сервера Socket.IO.
 * @returns {void} Ничего не возвращает.
 */
function openSocket(session, socketUrl) {
  const socket = io(socketUrl, {
    transports: ['websocket'],
    reconnection: false,
    timeout: SOCKET_CONNECT_TIMEOUT_MS,
  });
  session.state.socket = socket;
  attachHandlers(session, socket);
}

/**
 * Регистрирует обработчики жизненного цикла, реестра, PM и трассировки на сокете.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {object} socket Экземпляр сокета Socket.IO.
 * @returns {void} Ничего не возвращает.
 */
function attachHandlers(session, socket) {
  log.trace({}, 'Регистрация обработчиков CyTube-сокета');
  attachLifecycleHandlers(session, socket);
  attachRegistryHandlers(session, socket);
  attachPlaylistHandlers(session, socket);
  attachPmHandler(session, socket);
  attachTraceHandlers(socket);
}

/**
 * Подключает трассировку входящих и исходящих событий, не покрытых основными обработчиками.
 * @param {object} socket Экземпляр сокета Socket.IO.
 * @returns {void} Ничего не возвращает.
 */
function attachTraceHandlers(socket) {
  socket.onAny((eventName, ...args) => {
    if (HANDLED_CYTUBE_EVENTS.includes(eventName) || !log.isLevelEnabled('trace')) return;
    runWithTraceId(`cytube:${eventName}`, () => {
      log.trace({ direction: 'in', eventName, payload: short(args), raw: args }, 'Получено дополнительное событие CyTube');
    });
  });

  socket.onAnyOutgoing((eventName, ...args) => {
    if (LOGGED_CYTUBE_OUTGOING_EVENTS.includes(eventName) || !log.isLevelEnabled('trace')) return;
    runWithTraceId(`cytube-out:${eventName}`, () => {
      log.trace({ direction: 'out', eventName, payload: short(args), raw: args }, 'Отправлено дополнительное событие CyTube');
    });
  });
}

/**
 * Регистрирует обработчики установки соединения, входа в комнату, ошибок, разрыва и кика.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {object} socket Экземпляр сокета Socket.IO.
 * @returns {void} Ничего не возвращает.
 */
function attachLifecycleHandlers(session, socket) {
  const { config } = session;
  onCyTubeEvent(session, socket, 'connect', () => {
    startJoinTimer(session, socket);
    log.info({ socketId: socket.id, channel: config.cytubeChannel }, 'Socket.IO подключён, отправляется вход в канал');
    const joinPayload = { name: config.cytubeChannel };
    log.trace({ event: 'joinChannel', raw: joinPayload }, 'CyTube ← joinChannel');
    socket.emit('joinChannel', joinPayload);
    const loginPayload = { name: config.cytubeUser, pw: config.cytubePassword };
    log.trace({ event: 'login', raw: loginPayload }, 'CyTube ← login');
    socket.emit('login', loginPayload);
  });

  onCyTubeEvent(session, socket, 'needPassword', (wrongPassword) => {
    handleNeedPassword(session, socket, wrongPassword);
  });
  onCyTubeEvent(session, socket, 'login', (data) => {
    log.trace({ event: 'login', raw: data }, 'CyTube → login');
    handleLoginResult(session, data);
  });
  onCyTubeEvent(session, socket, 'disconnect', (reason) => handleDisconnect(session, reason));
  onCyTubeEvent(session, socket, 'kick', (data) => handleKick(session, data));
  onCyTubeEvent(session, socket, 'connect_error', (err) => handleConnectError(session, err));
}

/**
 * Оборачивает обработчик входящего события CyTube в traceId и отсекает устаревшие сокеты.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {object} socket Сокет, на который подписан обработчик.
 * @param {string} eventName Имя события Socket.IO.
 * @param {Function} handler Функция обработки события.
 * @returns {Function} Зарегистрированный обёрнутый обработчик.
 */
function onCyTubeEvent(session, socket, eventName, handler) {
  const tracedHandler = (...args) => runWithTraceId(`cytube:${eventName}`, () => {
    if (session.state.socket !== socket) return undefined;
    if (log.isLevelEnabled('trace')) {
      log.trace({ direction: 'in', eventName, payload: short(args), raw: args }, 'CyTube event handler');
    }
    return handler(...args);
  });
  socket.on(eventName, tracedHandler);
  return tracedHandler;
}

/**
 * Запускает таймер контроля полного входа в комнату после открытия WebSocket.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {object} socket Текущий сокет попытки входа.
 * @returns {void} Ничего не возвращает.
 */
function startJoinTimer(session, socket) {
  clearJoinTimer(session.state);
  session.state.joinTimer = setTimeout(() => {
    runWithTraceId('cytube:join_timeout', () => {
      if (session.state.socket !== socket || session.state.stopped || session.registry.isFresh()) return;
      log.warn(
        { timeoutMs: ROOM_JOIN_TIMEOUT_MS, attempt: session.state.reconnectAttempt },
        'Таймаут входа в комнату CyTube',
      );
      failConnectionAttempt(session, 'join_timeout');
    });
  }, ROOM_JOIN_TIMEOUT_MS);
}

/**
 * Отправляет пароль комнаты или фиксирует отказ, если CyTube отклонил уже отправленный пароль.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {object} socket Текущий сокет CyTube.
 * @param {boolean} wrongPassword Признак повторного запроса после неверного пароля комнаты.
 * @returns {void} Ничего не возвращает.
 */
function handleNeedPassword(session, socket, wrongPassword) {
  if (wrongPassword) {
    log.error({ channel: session.config.cytubeChannel }, 'CyTube отклонил пароль комнаты');
    failConnectionAttempt(session, 'invalid_channel_password');
    return;
  }
  const password = session.config.cytubeChannelPassword;
  log.trace({ event: 'channelPassword', raw: password }, 'CyTube запросил пароль комнаты');
  socket.emit('channelPassword', password);
}

/**
 * Обрабатывает ответ CyTube на попытку авторизации учётной записи бота.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {object} data Ответ события login от CyTube.
 * @returns {void} Ничего не возвращает.
 */
function handleLoginResult(session, data) {
  if (!data?.success) {
    log.error({ error: data?.error || 'unknown' }, 'CyTube отклонил вход бота');
    if (log.isLevelEnabled('trace')) {
      log.trace({ raw: data }, 'Полный ответ CyTube на неудачный вход');
    }
    failConnectionAttempt(session, 'login_failed');
    return;
  }
  log.info({ username: data.name }, 'Бот вошёл в CyTube');
  if (log.isLevelEnabled('trace')) {
    log.trace({ raw: data }, 'Полный ответ CyTube на успешный вход');
  }
  session.registry.setLoggedIn(true);
  notifyAndCompleteEntry(session);
}

// Счётчик попыток сбрасывается только после полной синхронизации комнаты (login + userlist + permissions):
// сброс на раннем событии connect привёл бы к бесконечному циклу при мгновенном kick после joinChannel.
/**
 * Фиксирует успешный вход в комнату при готовности реестра и уведомляет подписчиков состояния.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @returns {void} Ничего не возвращает.
 */
function notifyAndCompleteEntry(session) {
  const { state, registry, callbacks } = session;
  if (registry.isFresh()) {
    clearJoinTimer(state);
    const completedAttempt = state.reconnectAttempt;
    state.reconnectAttempt = 0;
    state.kicked = false;
    if (completedAttempt > 0) {
      log.info({ attempt: completedAttempt }, 'Вход в комнату CyTube восстановлен после переподключения');
    }
  }
  callbacks.onStateChange();
}

/**
 * Обрабатывает разрыв транспортного или серверного соединения с CyTube.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {string} reason Причина отключения сокета.
 * @returns {void} Ничего не возвращает.
 */
function handleDisconnect(session, reason) {
  log.warn({ reason, attempt: session.state.reconnectAttempt }, 'Соединение с CyTube разорвано');
  failConnectionAttempt(session, 'disconnect');
}

/**
 * Обрабатывает исключение бота из комнаты и запускает серию попыток возврата.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {object} data Payload события kick от CyTube.
 * @returns {void} Ничего не возвращает.
 */
function handleKick(session, data) {
  log.error({ reason: data?.reason || 'unknown' }, 'Бот исключён из комнаты CyTube');
  if (log.isLevelEnabled('trace')) {
    log.trace({ raw: data }, 'Полный payload события kick');
  }
  session.state.kicked = true;
  failConnectionAttempt(session, 'kick');
}

/**
 * Обрабатывает ошибку установки соединения с сервером CyTube.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {Error} err Ошибка подключения Socket.IO.
 * @returns {void} Ничего не возвращает.
 */
function handleConnectError(session, err) {
  log.warn({ err, attempt: session.state.reconnectAttempt }, 'Ошибка подключения к CyTube');
  failConnectionAttempt(session, 'connect_error');
}

/**
 * Закрывает текущую сессию сокета, сбрасывает реестр и планирует следующую попытку входа.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {string} trigger Причина завершения текущей попытки.
 * @returns {void} Ничего не возвращает.
 */
function failConnectionAttempt(session, trigger) {
  closeSocket(session.state);
  session.registry.reset();
  session.callbacks.onStateChange();
  scheduleReconnect(session, trigger);
}

/**
 * Планирует очередную попытку входа в комнату по ступенчатому расписанию (0, 3, 20, 40, далее 60 с).
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {string} trigger Событие, вызвавшее переподключение.
 * @returns {void} Ничего не возвращает.
 */
function scheduleReconnect(session, trigger) {
  const { config, state } = session;
  if (state.stopped || state.reconnectTimer) return;
  const maxAttempts = config.cytubeReconnectAttempts ?? DEFAULT_RECONNECT_ATTEMPTS;
  if (state.reconnectAttempt >= maxAttempts) {
    log.error(
      { attempts: state.reconnectAttempt, maxAttempts, trigger },
      'Исчерпаны попытки повторного входа в комнату CyTube',
    );
    return;
  }
  const attempt = state.reconnectAttempt + 1;
  state.reconnectAttempt = attempt;
  const delayMs = getReconnectDelayMs(config, attempt);
  const maxAttemptsLabel = formatMaxAttempts(maxAttempts);
  const generation = nextGeneration(state);
  log.warn(
    { attempt, maxAttempts: maxAttemptsLabel, delayMs, trigger },
    'Запланирована попытка повторного входа в комнату CyTube',
  );
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    runWithTraceId(`cytube:reconnect:${attempt}`, () => (
      runReconnectAttempt(session, generation, attempt, maxAttemptsLabel)
    ));
  }, delayMs);
}

/**
 * Возвращает задержку перед попыткой с номером attempt (1-я — 0 мс, 2-я — 3 с, 3-я — 20 с, 4-я — 40 с, далее — 60 с).
 * @param {object} config Конфигурация с необязательным переопределением задержки.
 * @param {number} attempt Порядковый номер попытки (начиная с 1).
 * @returns {number} Задержка перед попыткой в миллисекундах.
 */
function getReconnectDelayMs(config, attempt) {
  if (config.cytubeReconnectDelayMs !== undefined) return config.cytubeReconnectDelayMs;
  return RECONNECT_SCHEDULE_MS[attempt - 1] ?? RECONNECT_STEADY_DELAY_MS;
}

/**
 * Преобразует лимит попыток в читаемое поле лога без потери Infinity при JSON-сериализации.
 * @param {number} maxAttempts Числовой лимит попыток или Infinity.
 * @returns {number | string} Конечное число попыток или строка 'unlimited'.
 */
function formatMaxAttempts(maxAttempts) {
  return Number.isFinite(maxAttempts) ? maxAttempts : 'unlimited';
}

/**
 * Выполняет отложенную попытку повторного входа в комнату CyTube.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {number} generation Номер поколения подключения на момент постановки таймера.
 * @param {number} attempt Номер текущей попытки (начиная с 1).
 * @param {number | string} maxAttempts Числовой лимит попыток или 'unlimited' для логов.
 * @returns {Promise<void>} Завершается после открытия сокета или планирования следующего повтора.
 */
async function runReconnectAttempt(session, generation, attempt, maxAttempts) {
  const { config, state } = session;
  if (state.stopped || state.generation !== generation) return;
  log.info({ attempt, maxAttempts, channel: config.cytubeChannel }, 'Попытка повторного входа в комнату CyTube');
  try {
    const socketUrl = await resolveSocketUrl(config);
    if (state.stopped || state.generation !== generation) return;
    openSocket(session, socketUrl);
  } catch (err) {
    if (state.stopped || state.generation !== generation) return;
    log.warn({ err, attempt, maxAttempts }, 'Не удалось получить адрес сокета при переподключении');
    scheduleReconnect(session, 'socketconfig_error');
  }
}

// Слушатели снимаются до socket.disconnect(), чтобы синхронное событие disconnect
// закрываемого сокета не вызывало повторный сброс реестра и лишний шаг переподключения.
/**
 * Безопасно отсоединяет и закрывает текущий экземпляр сокета без побочных событий.
 * @param {ClientState} state Состояние клиента.
 * @returns {void} Ничего не возвращает.
 */
function closeSocket(state) {
  clearJoinTimer(state);
  const socket = state.socket;
  if (!socket) return;
  state.socket = null;
  socket.offAny();
  socket.offAnyOutgoing();
  socket.removeAllListeners();
  socket.disconnect();
}

/**
 * Очищает таймеры ожидания входа в комнату и отложенного переподключения.
 * @param {ClientState} state Состояние клиента.
 * @returns {void} Ничего не возвращает.
 */
function clearTimers(state) {
  clearReconnectTimer(state);
  clearJoinTimer(state);
}

/**
 * Отменяет запланированный таймер повторного подключения.
 * @param {ClientState} state Состояние клиента.
 * @returns {void} Ничего не возвращает.
 */
function clearReconnectTimer(state) {
  if (!state.reconnectTimer) return;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
}

/**
 * Отменяет таймер ожидания синхронизации комнаты.
 * @param {ClientState} state Состояние клиента.
 * @returns {void} Ничего не возвращает.
 */
function clearJoinTimer(state) {
  if (!state.joinTimer) return;
  clearTimeout(state.joinTimer);
  state.joinTimer = null;
}

/**
 * Увеличивает счётчик поколений подключения для инвалидации прежних асинхронных операций.
 * @param {ClientState} state Состояние клиента.
 * @returns {number} Новый номер поколения.
 */
function nextGeneration(state) {
  state.generation += 1;
  return state.generation;
}

/**
 * Подписывает реестр комнаты на события списка пользователей, рангов, прав и настроек канала.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {object} socket Экземпляр сокета Socket.IO.
 * @returns {void} Ничего не возвращает.
 */
function attachRegistryHandlers(session, socket) {
  const { registry } = session;
  onCyTubeEvent(session, socket, 'userlist', (list) => {
    if (log.isLevelEnabled('trace')) {
      log.trace({ userCount: Array.isArray(list) ? list.length : null, users: short(list), raw: list }, 'CyTube → userlist');
    }
    registry.applyUserlist(list);
    notifyAndCompleteEntry(session);
  });
  onCyTubeEvent(session, socket, 'addUser', (user) => {
    log.trace({ raw: user }, 'CyTube → addUser');
    registry.applyAddUser(user);
  });
  onCyTubeEvent(session, socket, 'userLeave', (user) => {
    log.trace({ raw: user }, 'CyTube → userLeave');
    registry.applyUserLeave(user);
  });
  onCyTubeEvent(session, socket, 'setUserRank', (data) => {
    log.trace({ raw: data }, 'CyTube → setUserRank');
    registry.applySetUserRank(data);
  });
  onCyTubeEvent(session, socket, 'setPermissions', (perms) => {
    log.trace({ permissionCount: Object.keys(perms || {}).length, raw: perms }, 'CyTube → setPermissions');
    registry.applySetPermissions(perms);
    notifyAndCompleteEntry(session);
  });
  onCyTubeEvent(session, socket, 'setPlaylistLocked', (locked) => {
    log.trace({ raw: locked }, 'CyTube → setPlaylistLocked');
    registry.applyPlaylistLocked(locked);
  });
  onCyTubeEvent(session, socket, 'channelOpts', (options) => {
    log.trace({ raw: options }, 'CyTube → channelOpts');
    registry.applyChannelOptions(options);
  });
  onCyTubeEvent(session, socket, 'setChannelOpts', (options) => {
    log.trace({ raw: options }, 'CyTube → setChannelOpts');
    registry.applyChannelOptions(options);
  });
}

/**
 * Синхронизирует локальную копию плейлиста по событиям CyTube и сообщает о смене медиа.
 * Очистка копии при разрыве выполняется через registry.reset() в failConnectionAttempt/disconnectClient.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {object} socket Экземпляр сокета Socket.IO.
 * @returns {void} Ничего не возвращает.
 */
function attachPlaylistHandlers(session, socket) {
  const { playlist } = session.registry;
  const notifyPlaylist = (eventName) => session.callbacks.onPlaylist?.(eventName);
  onCyTubeEvent(session, socket, 'playlist', (items) => {
    playlist.applyPlaylist(items);
    notifyPlaylist('playlist');
  });
  onCyTubeEvent(session, socket, 'queue', (data) => {
    playlist.applyQueue(data);
    notifyPlaylist('queue');
  });
  onCyTubeEvent(session, socket, 'delete', (data) => {
    playlist.applyDelete(data);
    notifyPlaylist('delete');
  });
  onCyTubeEvent(session, socket, 'moveVideo', (data) => {
    playlist.applyMoveVideo(data);
    notifyPlaylist('moveVideo');
  });
  onCyTubeEvent(session, socket, 'setTemp', (data) => playlist.applySetTemp(data));
  onCyTubeEvent(session, socket, 'setCurrent', (uid) => {
    playlist.applySetCurrent(uid);
    notifyPlaylist('setCurrent');
  });
  // На форке CyTube (tv.2ch.su) переключение элемента транслируется входящим jumpTo перед changeMedia.
  onCyTubeEvent(session, socket, 'jumpTo', (uid) => {
    playlist.applySetCurrent(uid);
    notifyPlaylist('jumpTo');
  });
  onCyTubeEvent(session, socket, 'changeMedia', (data) => handleChangeMedia(session, data));
}

/**
 * Собирает описание нового медиа, при отсутствии currentUid синхронизирует его по найденному элементу
 * и передаёт описание в коллбэки onMedia и onPlaylist.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {object} data Payload события changeMedia.
 * @returns {void} Ничего не возвращает.
 */
function handleChangeMedia(session, data) {
  if (!data?.type || !data?.id) {
    log.warn({}, 'Пропущено событие changeMedia без type/id');
    return;
  }
  const media = buildMediaChange(data, session.registry.directory);
  if (session.registry.directory.getCurrentItem() === null && media.uid !== null) {
    session.registry.playlist.applySetCurrent(media.uid);
  }
  log.info({ type: media.type, id: media.id, uid: media.uid, seconds: media.seconds }, 'В комнате сменилось медиа');
  session.callbacks.onMedia(media);
  session.callbacks.onPlaylist?.('changeMedia');
}

/**
 * Формирует MediaChange из changeMedia и текущего элемента локальной копии плейлиста.
 * CyTube шлёт setCurrent/jumpTo перед changeMedia, поэтому currentUid обычно уже актуален;
 * если текущий элемент не совпадает по type/id, ищем элемент с тем же медиа в очереди.
 * @param {object} data Payload события changeMedia.
 * @param {object} directory Справочник реестра с методами чтения плейлиста.
 * @returns {MediaChange} Описание нового медиа.
 */
function buildMediaChange(data, directory) {
  const playlistItem = findPlaylistItemForMedia(data, directory);
  const seconds = Number(data.seconds);
  return {
    title: typeof data.title === 'string' ? data.title : '',
    type: String(data.type),
    id: String(data.id),
    seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_MEDIA_SECONDS,
    uid: playlistItem?.uid ?? null,
    queueby: playlistItem?.queueby || '',
  };
}

/**
 * Находит элемент плейлиста, соответствующий медиа из changeMedia.
 * @param {object} data Payload события changeMedia.
 * @param {object} directory Справочник реестра с методами чтения плейлиста.
 * @returns {object | null} Элемент плейлиста или null, если копия пуста или медиа в ней нет.
 */
function findPlaylistItemForMedia(data, directory) {
  const isSameMedia = (item) => item?.media?.type === data.type && String(item?.media?.id) === String(data.id);
  const currentItem = directory.getCurrentItem();
  if (isSameMedia(currentItem)) return currentItem;
  return directory.getPlaylist().items.find(isSameMedia) || null;
}

/**
 * Подписывает клиент на входящие PM и пропускает только сообщения подтверждения личности.
 * @param {ClientSession} session Сессия клиента CyTube.
 * @param {object} socket Экземпляр сокета Socket.IO.
 * @returns {void} Ничего не возвращает.
 */
function attachPmHandler(session, socket) {
  onCyTubeEvent(session, socket, 'pm', (data) => {
    log.trace({ sender: data?.username, raw: data }, 'CyTube → pm');
    const sender = (data?.username || '').toLowerCase();
    if (!sender || sender === session.botNameLower) return;
    if (!AUTH_PM_PATTERN.test(data?.msg || '')) return;
    log.info({ sender }, 'Получен PM challenge от пользователя');
    session.callbacks.onPm(sender, data.msg);
  });
}

export { createClient, AUTH_PM_PATTERN };
