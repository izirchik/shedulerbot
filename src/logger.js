// src/logger.js — единая настройка Pino, stdout и кольцевого буфера диагностики.
// DEBUG выбирает модули для trace; буфер сохраняет info+ или полную трассировку выбранных модулей.

import pino from 'pino';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

const MAX_BUFFER_SIZE = 200;
const MAX_SHORT_STRING_LENGTH = 300;
const MAX_SHORT_ARRAY_ITEMS = 10;
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'];
const recentLogs = [];
const traceStorage = new AsyncLocalStorage();
const rawDebugSetting = (process.env.DEBUG || '').trim();
const debugSetting = ['0', 'false'].includes(rawDebugSetting.toLowerCase()) ? '' : rawDebugSetting;
const debugModules = debugSetting.split(',').map((name) => name.trim()).filter(Boolean);
const debugSelectors = debugModules.filter((name) => !name.startsWith('-'));
const debugExclusions = debugModules
  .filter((name) => name.startsWith('-'))
  .map((name) => name.slice(1))
  .filter(Boolean);
// Глобальный фильтр с исключениями снижает шум, но оставляет debug для остальных модулей.
const debugAllWithExclusions = debugSelectors.length === 1
  && ['1', '*'].includes(debugSelectors[0])
  && debugExclusions.length > 0
  && debugModules.every((name) => name === debugSelectors[0] || name.startsWith('-'));
const debugAllModules = debugSetting === '1' || debugSetting === '*' || debugAllWithExclusions;
const hasDebugFilter = debugAllModules || debugModules.length > 0;
const bufferLevel = hasDebugFilter ? 'trace' : 'info';
const backgroundTraceId = `background-${process.pid}`;

const streams = [
  { level: 'trace', stream: process.stdout },
  { level: bufferLevel, stream: createBufferStream() },
];

const output = pino.multistream(streams);

/**
 * Создаёт Pino-логгер с именем модуля и индивидуальным уровнем детализации.
 * @param {string} moduleName Имя модуля для префикса и фильтра DEBUG.
 * @returns {import('pino').Logger} Настроенный логгер модуля.
 */
function createLogger(moduleName) {
  const name = String(moduleName || 'app');
  return pino({
    level: resolveModuleLevel(name),
    base: { module: name },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin: addTraceContext,
  }, output);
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
 * Выбирает уровень логирования для модуля с учётом переменной DEBUG.
 * @param {string} moduleName Имя модуля.
 * @returns {string} Уровень Pino.
 */
function resolveModuleLevel(moduleName) {
  const isExcludedModule = debugExclusions.some(
    (name) => moduleName === name || moduleName.startsWith(`${name}/`),
  );
  if (isExcludedModule) return 'info';

  if (debugAllWithExclusions) return 'debug';
  if (debugAllModules) return 'trace';

  const isDebugModule = debugSelectors.some(
    (name) => moduleName === name || moduleName.startsWith(`${name}/`),
  );
  if (isDebugModule) return 'trace';

  const configuredLevel = (process.env.LOG_LEVEL || 'info').trim().toLowerCase();
  return LOG_LEVELS.includes(configuredLevel) ? configuredLevel : 'info';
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
let debugWarningTimer = null;

function writeDebugWarning() {
  debugWarningLog.warn({
    debug: process.env.DEBUG,
    raw: {
      warning: 'DEBUG=1 пишет пароли, токены, challenge-коды, request/response body и SQL-параметры в stdout и кольцевой буфер',
    },
  }, 'ВНИМАНИЕ: включён DEBUG=1. Логи содержат секреты и полные диагностические данные');
}

function stopDebugWarning() {
  if (!debugWarningTimer) return;
  clearInterval(debugWarningTimer);
  debugWarningTimer = null;
}

if (debugSetting === '1') {
  writeDebugWarning();
  debugWarningTimer = setInterval(writeDebugWarning, 5 * 60 * 1000);
  debugWarningTimer.unref();
}

export { createLogger, getRecentLogs, runWithTraceId, short, stopDebugWarning };
