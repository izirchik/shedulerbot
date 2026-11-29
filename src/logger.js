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
const rawDebugSetting = (process.env.DEBUG || '').trim();
const debugSetting = parseModuleSetting(rawDebugSetting);
const traceSetting = parseModuleSetting(process.env.TRACE);
const moduleExclusions = [...debugSetting.exclusions, ...traceSetting.exclusions];
const hasDebugSelection = debugSetting.isGlobal || debugSetting.selectors.length > 0;
const hasTraceSelection = traceSetting.isGlobal || traceSetting.selectors.length > 0;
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
  return pino({
    level: resolveModuleLevel(name),
    base: { module: name },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin: addTraceContext,
  }, output);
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

  const configuredLevel = (process.env.LOG_LEVEL || 'info').trim().toLowerCase();
  return LOG_LEVELS.includes(configuredLevel) ? configuredLevel : 'info';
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
    debug: process.env.DEBUG,
    trace: process.env.TRACE,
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

if (rawDebugSetting === '1' || hasTraceSelection) {
  writeDebugWarning();
  // Сохраняет прежний период предупреждений: повторять сообщение раз в пять минут.
  debugWarningTimer = setInterval(writeDebugWarning, 5 * 60 * 1000);
  debugWarningTimer.unref();
}

export { createLogger, getRecentLogs, runWithTraceId, short, stopDebugWarning };
