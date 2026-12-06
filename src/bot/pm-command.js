// src/bot/pm-command.js — отправка команды целевому медиаботу в PM и сбор лога его ответов.
// Общается с сокетом CyTube и реестром комнаты; не обращается к БД и планировщику.
// Подписка создаётся ДО отправки PM, а после отправки автоматические повторы запрещены.

import { createLogger, runWithTraceId, short } from '../logger.js';

const log = createLogger('bot/pm-command');
// Запасной таймаут ожидания ответа медиабота: 30 секунд в миллисекундах.
const DEFAULT_WAIT_MS = 30_000;

/**
 * Создаёт исполнитель PM-команд для целевого медиабота поверх сокета и реестра комнаты.
 * @param {() => object | null} getSocket Возвращает текущее Socket.IO-соединение CyTube-клиента.
 * @param {object} directory Реестр пользователей комнаты для проверки онлайна медиабота.
 * @param {string} selfBotName Имя собственного аккаунта бота для фильтрации эхо-сообщений.
 * @returns {{sendAndWait: (options: object) => Promise<{outcome: string, botLog: string, queuedUid: number | null}>}} Фасад отправки PM-команды.
 */
function createPmCommand(getSocket, directory, selfBotName) {
  const selfBotLower = String(selfBotName || '').toLowerCase();

  /**
   * Проверяет онлайн целевого бота, отправляет команду в PM и отслеживает ответы.
   * @param {object} options Параметры отправки, таймаут, регулярные выражения и callback прогресса.
   * @returns {Promise<{outcome: string, botLog: string, queuedUid: number | null}>} Итог выполнения (completed или command_sent), лог бота и UID первого добавленного элемента.
   * @throws {Error} Если наш бот оффлайн, целевой бот отсутствует, промолчал, прислал ошибку или оборвалась связь.
   */
  function sendAndWait(options) {
    return executePmCommand(getSocket(), directory, selfBotLower, options);
  }

  return { sendAndWait };
}

/**
 * Проверяет предусловия подключения и запускает подписку с отправкой PM.
 * Почему так: если целевого бота нет в userlist комнаты, отправлять PM бессмысленно — сразу фиксируем ошибку;
 * подписка создаётся до socket.emit('pm'), чтобы быстрый ответ не потерялся.
 * @param {object | null} socket Активный сокет CyTube.
 * @param {object} directory Реестр участников комнаты.
 * @param {string} selfBotLower Имя нашего бота в нижнем регистре.
 * @param {object} options Настройки целевого бота, текста команды, таймаута и регулярок.
 * @returns {Promise<{outcome: string, botLog: string, queuedUid: number | null}>} Результат выполнения, лог сообщений и UID первого добавленного элемента.
 * @throws {Error} safeToRetry-ошибка при оффлайне нашего бота или постоянная ошибка при отсутствии медиабота.
 */
function executePmCommand(socket, directory, selfBotLower, options) {
  if (!socket?.connected) {
    const offlineError = new Error('Бот не подключён к CyTube');
    offlineError.safeToRetry = true;
    return Promise.reject(offlineError);
  }
  const { targetBotName, timeoutMs = DEFAULT_WAIT_MS } = options;
  if (!directory.getUser(targetBotName)) {
    return Promise.reject(new Error(`Целевой бот ${targetBotName} отсутствует в комнате (оффлайн)`));
  }
  const waitSeconds = Math.max(1, Math.round(timeoutMs / 1000));
  return collectTargetBotSession(socket, selfBotLower, { ...options, timeoutMs, waitSeconds });
}

/**
 * Подписывается на PM, чат и queue целевого бота, отправляет команду и собирает ответы до успеха, ошибки или таймаута.
 * Почему так: подписка на queue создаётся до отправки PM, чтобы не потерять первый добавленный элемент при skip_current.
 * @param {object} socket Подключённый сокет CyTube.
 * @param {string} selfBotLower Имя нашего бота в нижнем регистре.
 * @param {object} session Параметры ожидания (targetBotName, commandText, timeoutMs, waitSeconds, successRegex, errorRegex, onBotReply).
 * @returns {Promise<{outcome: string, botLog: string, queuedUid: number | null}>} Итоговый статус, лог ответов и UID первого добавленного элемента.
 */
function collectTargetBotSession(socket, selfBotLower, session) {
  const targetLower = session.targetBotName.toLowerCase();
  const state = { logEntries: [], firstQueuedUid: null };

  return new Promise((resolve, reject) => {
    const handleIncoming = (sourceLabel, data) => {
      const plainText = matchBotMessage(data, selfBotLower, targetLower, sourceLabel);
      if (!plainText) return;
      state.logEntries.push(formatLogLine(sourceLabel, plainText));
      evaluateIncomingReply(session, state, plainText, cleanup, resolve, reject);
    };
    const handleQueue = (data) => {
      captureFirstQueuedUid(data, targetLower, session.targetBotName, state);
    };
    const onPm = (...args) => runWithTraceId('cytube:pm-command', () => handleIncoming('PM', ...args));
    const onChat = (...args) => runWithTraceId('cytube:chat-command', () => handleIncoming('чат', ...args));
    const onQueue = (...args) => runWithTraceId('cytube:queue-command', () => handleQueue(...args));
    const onDisconnect = (reason) => {
      cleanup();
      reject(buildDisconnectError(session.targetBotName, reason, state.logEntries));
    };
    const timer = setTimeout(() => {
      cleanup();
      finishOnTimeout(session, state, resolve, reject);
    }, session.timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      socket.off('pm', onPm);
      socket.off('chatMsg', onChat);
      socket.off('queue', onQueue);
      socket.off('disconnect', onDisconnect);
    }
    socket.on('pm', onPm);
    socket.on('chatMsg', onChat);
    socket.on('queue', onQueue);
    socket.on('disconnect', onDisconnect);
    emitCommandPm(socket, session.targetBotName, session.commandText, session.waitSeconds);
  });
}

/**
 * Запоминает UID первого элемента плейлиста, добавленного целевым медиаботом во время сессии.
 * @param {object} data Payload события queue от CyTube.
 * @param {string} targetLower Имя целевого медиабота в нижнем регистре.
 * @param {string} targetBotName Отображаемое имя целевого медиабота.
 * @param {{firstQueuedUid: number | null}} state Изменяемое состояние текущей сессии команды.
 * @returns {void} Ничего не возвращает.
 */
function captureFirstQueuedUid(data, targetLower, targetBotName, state) {
  if (state.firstQueuedUid !== null) return;
  const queueby = String(data?.item?.queueby || '').toLowerCase();
  if (queueby !== targetLower) return;
  const uid = data?.item?.uid;
  if (uid === undefined || uid === null) return;
  state.firstQueuedUid = uid;
  log.info({ targetBotName, uid }, 'Зафиксирован первый элемент плейлиста от целевого медиабота');
}

/**
 * Оценивает очередное сообщение от целевого бота по регулярным выражениям ошибки и успеха.
 * @param {object} session Настройки регулярных выражений и callback прогресса.
 * @param {{logEntries: Array<string>, firstQueuedUid: number | null}} state Накопленные ответы и первый UID элемента.
 * @param {string} plainText Текст только что полученного сообщения.
 * @param {() => void} cleanup Снимает подписки и таймер при финальном исходе.
 * @param {Function} resolve Завершает сессию успехом или command_sent.
 * @param {Function} reject Завершает сессию ошибкой выполнения.
 * @returns {void} Ничего не возвращает.
 */
function evaluateIncomingReply(session, state, plainText, cleanup, resolve, reject) {
  const botLog = state.logEntries.join('\n');
  if (session.errorRegex && session.errorRegex.test(plainText)) {
    cleanup();
    log.warn({ targetBotName: session.targetBotName, matchedReply: short(plainText) }, 'Целевой медиабот вернул сообщение об ошибке');
    reject(buildBotReplyError(session.targetBotName, botLog));
    return;
  }
  if (session.successRegex && session.successRegex.test(plainText)) {
    cleanup();
    log.info({ targetBotName: session.targetBotName }, 'Целевой медиабот подтвердил успешное выполнение');
    resolve({ outcome: 'completed', botLog, queuedUid: state.firstQueuedUid });
    return;
  }
  session.onBotReply?.(botLog);
}

/**
 * Завершает сессию по истечении BOT_RESPONSE_WAIT_TIME: без ответов — ошибка, с ответами без ошибок — command_sent.
 * @param {object} session Настройки целевого бота и времени ожидания.
 * @param {{logEntries: Array<string>, firstQueuedUid: number | null}} state Собранные сообщения и первый UID элемента.
 * @param {Function} resolve Разрешает Promise со статусом command_sent.
 * @param {Function} reject Отклоняет Promise при полном молчании бота.
 * @returns {void} Ничего не возвращает.
 */
function finishOnTimeout(session, state, resolve, reject) {
  if (state.logEntries.length === 0) {
    log.warn({ targetBotName: session.targetBotName, waitSeconds: session.waitSeconds }, 'Целевой медиабот не ответил за отведённое время');
    const silentError = new Error(
      `Целевой бот ${session.targetBotName} не ответил за ${session.waitSeconds} с; повторная отправка запрещена`,
    );
    silentError.externalEffectStarted = true;
    silentError.effectRejected = true;
    reject(silentError);
    return;
  }
  log.info({ targetBotName: session.targetBotName, messageCount: state.logEntries.length }, 'Ожидание завершено со статусом command_sent');
  resolve({ outcome: 'command_sent', botLog: state.logEntries.join('\n'), queuedUid: state.firstQueuedUid });
}

/**
 * Отправляет команду целевому боту в PM и логирует факт отправки.
 * @param {object} socket Подключённый сокет CyTube.
 * @param {string} targetBotName Имя целевого медиабота.
 * @param {string} commandText Сырой текст команды без изменений.
 * @param {number} waitSeconds Время ожидания ответа в секундах.
 * @returns {void} Ничего не возвращает.
 */
function emitCommandPm(socket, targetBotName, commandText, waitSeconds) {
  log.info({ targetBotName, waitSeconds }, 'Отправка команды целевому медиаботу в PM');
  log.trace({ targetBotName, raw: { to: targetBotName, msg: commandText } }, 'CyTube ← pm (команда медиаботу)');
  socket.emit('pm', { to: targetBotName, msg: commandText, meta: {} });
}

/**
 * Проверяет принадлежность входящего сообщения целевому боту и очищает HTML.
 * @param {object} data Payload события pm или chatMsg.
 * @param {string} selfBotLower Имя нашего бота в нижнем регистре.
 * @param {string} targetLower Имя целевого медиабота в нижнем регистре.
 * @param {string} sourceLabel Источник сообщения (PM или чат).
 * @returns {string | null} Очищенный текст сообщения либо null для чужих/пустых сообщений.
 */
function matchBotMessage(data, selfBotLower, targetLower, sourceLabel) {
  const sender = String(data?.username || '').toLowerCase();
  if (!sender || sender === selfBotLower || sender !== targetLower) return null;
  const plainText = stripHtml(String(data?.msg || ''));
  if (!plainText) return null;
  log.trace({ sender: data?.username, source: sourceLabel, reply: short(plainText), raw: data }, 'CyTube → ответ целевого медиабота');
  return plainText;
}

/**
 * Форматирует одну строку лога сообщения от целевого бота с локальной меткой времени.
 * @param {string} sourceLabel Источник сообщения (PM или чат).
 * @param {string} plainText Очищенный текст сообщения.
 * @returns {string} Строка вида `[HH:MM:SS PM] текст`.
 */
function formatLogLine(sourceLabel, plainText) {
  const timeText = new Date().toLocaleTimeString('ru-RU', { hour12: false });
  return `[${timeText} ${sourceLabel}] ${plainText}`;
}

/**
 * Формирует неретраибельную ошибку при срабатывании регулярного выражения ошибки бота.
 * @param {string} targetBotName Имя целевого медиабота.
 * @param {string} botLog Собранный лог сообщений от бота.
 * @returns {Error} Ошибка с полным логом сообщений бота для карточки задачи.
 */
function buildBotReplyError(targetBotName, botLog) {
  const error = new Error(`Целевой бот ${targetBotName} сообщил об ошибке:\n${botLog}`);
  error.externalEffectStarted = true;
  error.effectRejected = true;
  return error;
}

/**
 * Формирует неретраибельную ошибку при разрыве связи во время ожидания ответа бота.
 * @param {string} targetBotName Имя целевого медиабота.
 * @param {string} reason Причина разрыва соединения.
 * @param {Array<string>} logEntries Успевшие прийти сообщения от бота.
 * @returns {Error} Ошибка с признаком начатого внешнего действия и собранным логом.
 */
function buildDisconnectError(targetBotName, reason, logEntries) {
  const suffix = logEntries.length > 0 ? `\n${logEntries.join('\n')}` : '';
  const error = new Error(`Соединение с CyTube прервано во время ожидания ответа ${targetBotName} (${reason})${suffix}`);
  error.externalEffectStarted = true;
  error.effectRejected = logEntries.length > 0;
  return error;
}

/**
 * Убирает HTML-теги CyTube и базовые сущности перед проверкой текста ответа.
 * @param {string} html Сырой текст сообщения из события pm или chatMsg.
 * @returns {string} Очищенный текст сообщения.
 */
function stripHtml(html) {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

export { createPmCommand };
