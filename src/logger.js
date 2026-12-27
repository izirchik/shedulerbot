// src/logger.js — единая настройка Pino, stdout и кольцевого буфера диагностики.
// DEBUG включает умеренную детализацию, TRACE — полные payload и трассировку.
// Модуль не форматирует бизнес-события и не управляет конфигурацией приложения.

import pino from 'pino';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * Настройки селекторов модулей для одного уровня логирования.
 * @typedef {object} ModuleLevelSetting
 * @property {boolean} isGlobal Применяется ли уровень ко всем модулям.
 * @property {Array<string>} selectors Имена модулей и подпапок с этим уровнем.
 * @property {Array<string>} exclusions Имена модулей, исключённых из детализации.
 */

const MAX_BUFFER_SIZE = 200;
const MAX_SHORT_STRING_LENGTH = 300;
const MAX_SHORT_ARRAY_ITEMS = 10;
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'];
const recentLogs = [];
const traceStorage = new AsyncLocalStorage();
const registeredLoggers = new Set();
let rawDebugSetting = (process.env.DEBUG || '').trim();
let rawTraceSetting = (process.env.TRACE || '').trim();
let configuredLogLevel = (process.env.LOG_LEVEL || 'info').trim().toLowerCase();
let debugSetting = parseModuleSetting(rawDebugSetting);
let traceSetting = parseModuleSetting(rawTraceSetting);
let moduleExclusions = [...debugSetting.exclusions, ...traceSetting.exclusions];
let hasDebugSelection = debugSetting.isGlobal || debugSetting.selectors.length > 0;
let hasTraceSelection = traceSetting.isGlobal || traceSetting.selectors.length > 0;
let bufferLevel = 'info';
if (hasDebugSelection) bufferLevel = 'debug';
if (hasTraceSelection) bufferLevel = 'trace';
const backgroundTraceId = `background-${process.pid}`;

const streams = [
  { level: 'trace', stream: process.stdout },
  { level: bufferLevel, stream: createBufferStream() },
];

const output = pino.multistream(streams);

/**
 * Создаёт Pino-логгер с именем модуля и индивидуальным уровнем детализации.
 * @param {string} moduleName Имя модуля для префикса и селекторов DEBUG/TRACE.
 * @returns {import('pino').Logger} Настроенный логгер модуля.
 */
function createLogger(moduleName) {
  const name = String(moduleName || 'app');
  const logger = pino({
    level: resolveModuleLevel(name),
    base: { module: name },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin: addTraceContext,
  }, output);
  registeredLoggers.add({ name, logger });
  return logger;
}

/**
 * Применяет новые настройки логирования ко всем созданным логгерам без перезапуска процесса.
 * @param {{logLevel?: string, debug?: string, trace?: string}} nextOptions Новые параметры логирования.
 * @returns {void} Обновляет уровни модулей и таймер предупреждения о DEBUG/TRACE.
 */
function applyLoggingConfig(nextOptions = {}) {
  if (typeof nextOptions.logLevel === 'string' && nextOptions.logLevel.trim()) {
    const candidate = nextOptions.logLevel.trim().toLowerCase();
    if (LOG_LEVELS.includes(candidate)) configuredLogLevel = candidate;
  }
  if (typeof nextOptions.debug === 'string') {
    rawDebugSetting = nextOptions.debug.trim();
  }
  if (typeof nextOptions.trace === 'string') {
    rawTraceSetting = nextOptions.trace.trim();
  }
  debugSetting = parseModuleSetting(rawDebugSetting);
  traceSetting = parseModuleSetting(rawTraceSetting);
  moduleExclusions = [...debugSetting.exclusions, ...traceSetting.exclusions];
  hasDebugSelection = debugSetting.isGlobal || debugSetting.selectors.length > 0;
  hasTraceSelection = traceSetting.isGlobal || traceSetting.selectors.length > 0;

  let nextBufferLevel = 'info';
  if (hasDebugSelection) nextBufferLevel = 'debug';
  if (hasTraceSelection) nextBufferLevel = 'trace';
  bufferLevel = nextBufferLevel;

  for (const entry of registeredLoggers) {
    if (entry.logger === debugWarningLog) continue;
    entry.logger.level = resolveModuleLevel(entry.name);
  }
  syncDebugWarningTimer();
}

/**
 * Разбирает список модулей и исключений одного уровня логирования.
 * @param {string|undefined} value Значение DEBUG или TRACE из окружения.
 * @returns {ModuleLevelSetting} Разобранные селекторы.
 */
function parseModuleSetting(value) {
  const rawValue = String(value || '').trim();
  if (['0', 'false'].includes(rawValue.toLowerCase())) {
    return { isGlobal: false, selectors: [], exclusions: [] };
  }

  const tokens = rawValue.split(',').map((token) => token.trim()).filter(Boolean);
  const positiveTokens = tokens.filter((token) => !token.startsWith('-'));
  const isGlobal = positiveTokens.some((token) => ['1', '*'].includes(token));
  const selectors = positiveTokens.filter((token) => !['1', '*'].includes(token));
  const exclusions = tokens
    .filter((token) => token.startsWith('-'))
    .map((token) => token.slice(1))
    .filter(Boolean);

  return { isGlobal, selectors, exclusions };
}

/**
 * Добавляет контекст текущей асинхронной операции к каждой записи.
 * @returns {{traceId: string, traceSource?: string}} Поля корреляции лога.
 */
function addTraceContext() {
  const context = traceStorage.getStore();
  return {
    traceId: context?.traceId || backgroundTraceId,
    ...(context?.source ? { traceSource: context.source } : {}),
  };
}

/**
 * Выполняет callback в отдельном контексте трассировки.
 * @param {string} source Источник операции: http, socket, pm, scheduler.
 * @param {Function} callback Асинхронная или синхронная операция.
 * @param {string} traceId Идентификатор цепочки; по умолчанию генерируется UUID.
 * @returns {*} Результат callback.
 */
function runWithTraceId(source, callback, traceId = randomUUID()) {
  return traceStorage.run({ traceId, source }, callback);
}

/**
 * Выбирает уровень логирования модуля с учётом DEBUG, TRACE и LOG_LEVEL.
 * @param {string} moduleName Имя модуля.
 * @returns {string} Уровень Pino.
 */
function resolveModuleLevel(moduleName) {
  const isExcludedModule = moduleExclusions.some(
    (name) => moduleName === name || moduleName.startsWith(`${name}/`),
  );
  if (isExcludedModule) return 'info';

  if (isModuleSelected(moduleName, traceSetting)) return 'trace';
  if (isModuleSelected(moduleName, debugSetting)) return 'debug';

  return LOG_LEVELS.includes(configuredLogLevel) ? configuredLogLevel : 'info';
}

/**
 * Определяет, выбран ли модуль глобально или указанным селектором.
 * @param {string} moduleName Имя проверяемого модуля.
 * @param {ModuleLevelSetting} setting Настройки одного уровня.
 * @returns {boolean} Признак совпадения имени модуля или его подпапки.
 */
function isModuleSelected(moduleName, setting) {
  if (setting.isGlobal) return true;
  return setting.selectors.some(
    (name) => moduleName === name || moduleName.startsWith(`${name}/`),
  );
}

/**
 * Создаёт поток, который сохраняет последние записи для админки.
 * @returns {{write: (line: string) => void}} Поток для Pino multistream.
 */
function createBufferStream() {
  return {
    write(line) {
      try {
        recentLogs.push(JSON.parse(line));
      } catch {
        recentLogs.push({ level: 50, msg: line.trim(), module: 'logger' });
      }

      if (recentLogs.length > MAX_BUFFER_SIZE) {
        recentLogs.shift();
      }
    },
  };
}

/**
 * Возвращает копию последних записей кольцевого буфера.
 * @returns {Array<object>} Последние записи в порядке поступления.
 */
function getRecentLogs() {
  return recentLogs.map((entry) => ({ ...entry }));
}

/**
 * Сокращает длинную строку, массив или объект для компактного поля лога.
 * @param {*} value Значение для сокращения.
 * @returns {*} Сокращённая копия значения; короткие значения возвращаются без изменений.
 */
function short(value) {
  if (typeof value === 'string') return shortString(value);

  if (Array.isArray(value)) {
    const shortened = value.slice(0, MAX_SHORT_ARRAY_ITEMS).map(short);
    if (value.length > MAX_SHORT_ARRAY_ITEMS) {
      shortened.push(`… ещё ${value.length - MAX_SHORT_ARRAY_ITEMS}`);
    }
    return shortened;
  }

  if (value && typeof value === 'object') {
    try {
      return shortString(JSON.stringify(value));
    } catch {
      return '[unserializable]';
    }
  }

  return value;
}

/**
 * Ограничивает длину строки и добавляет число отброшенных символов.
 * @param {string} value Исходная строка.
 * @returns {string} Исходная или сокращённая строка.
 */
function shortString(value) {
  if (value.length <= MAX_SHORT_STRING_LENGTH) return value;
  const omitted = value.length - MAX_SHORT_STRING_LENGTH;
  return `${value.slice(0, MAX_SHORT_STRING_LENGTH)}… (+${omitted} символов)`;
}


const debugWarningLog = createLogger('logger');
// Предупреждение о секретах должно быть видно даже при LOG_LEVEL=error или fatal.
debugWarningLog.level = 'warn';
let debugWarningTimer = null;

/**
 * Записывает предупреждение о подробном режиме логирования.
 * @returns {void} Ничего не возвращает.
 */
function writeDebugWarning() {
  debugWarningLog.warn({
    debug: rawDebugSetting,
    trace: rawTraceSetting,
    raw: {
      warning: 'TRACE может записывать пароли, токены, challenge-коды, тела запросов и SQL-параметры в stdout и кольцевой буфер',
    },
  }, 'ВНИМАНИЕ: включена расширенная детализация логов; TRACE может содержать секретные данные');
}

/**
 * Останавливает периодические предупреждения о подробном режиме.
 * @returns {void} Ничего не возвращает.
 */
function stopDebugWarning() {
  if (!debugWarningTimer) return;
  clearInterval(debugWarningTimer);
  debugWarningTimer = null;
}

/**
 * Включает или выключает периодическое предупреждение в зависимости от текущих флагов DEBUG/TRACE.
 * @returns {void} Ничего не возвращает.
 */
function syncDebugWarningTimer() {
  const shouldWarn = rawDebugSetting === '1' || hasTraceSelection;
  if (shouldWarn && !debugWarningTimer) {
    writeDebugWarning();
    // Сохраняет прежний период предупреждений: повторять сообщение раз в пять минут.
    debugWarningTimer = setInterval(writeDebugWarning, 5 * 60 * 1000);
    debugWarningTimer.unref();
  } else if (!shouldWarn && debugWarningTimer) {
    stopDebugWarning();
  }
}

syncDebugWarningTimer();

export { applyLoggingConfig, createLogger, getRecentLogs, runWithTraceId, short, stopDebugWarning };
