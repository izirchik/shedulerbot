// tests/logger.test.js — буфер, фильтрация DEBUG по модулям и сокращение диагностических значений

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createLogger, getRecentLogs, runWithTraceId, short } from '../src/logger.js';

process.env.LOG_LEVEL = 'info';

describe('logger - Pino и кольцевой буфер', () => {
  it('хранит не более 200 записей info и выше', () => {
    const log = createLogger('tests/logger/buffer');
    const marker = `buffer-${process.pid}-${Date.now()}`;

    for (let sequence = 0; sequence < 250; sequence += 1) {
      log.info({ marker, sequence }, 'buffer test');
    }

    const entries = getRecentLogs().filter((entry) => entry.marker === marker);
    assert.equal(entries.length, 200);
    assert.equal(entries[0].sequence, 50);
    assert.equal(entries[199].sequence, 249);
  });

  it('getRecentLogs возвращает копию массива и записей', () => {
    const log = createLogger('tests/logger/copy');
    const marker = `copy-${process.pid}-${Date.now()}`;
    log.info({ marker }, 'copy test');

    const entries = getRecentLogs();
    const entry = entries.find((item) => item.marker === marker);
    assert.ok(entry);
    entry.mutated = true;

    const currentEntry = getRecentLogs().find((item) => item.marker === marker);
    assert.equal(currentEntry.mutated, undefined);
  });
});

describe('logger - DEBUG', () => {
  it('сохраняет trace-записи в кольцевом буфере при DEBUG=1', () => {
    const source = `
      import { createLogger, getRecentLogs } from './src/logger.js';
      const log = createLogger('tests/debug-all');
      log.trace({ marker: 'debug-all-trace', secret: 'trace-secret' }, 'trace message');
      process.stdout.write('BUFFER:' + JSON.stringify(getRecentLogs().filter((entry) => entry.marker === 'debug-all-trace')));
    `;
    const result = runLoggerProcess(source, { DEBUG: '1', LOG_LEVEL: 'info' });

    assert.equal(result.status, 0, result.stderr);
    const entries = parseBufferResult(result.stdout);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].level, 10);
    assert.equal(entries[0].secret, 'trace-secret');
    assert.equal(entries[0].module, 'tests/debug-all');
  });

  it('включает trace только для перечисленных модулей и их подпапок', () => {
    const source = `
      import { createLogger, getRecentLogs } from './src/logger.js';
      createLogger('bot/client').trace({ marker: 'bot-trace' }, 'bot trace');
      createLogger('web').trace({ marker: 'web-trace' }, 'web trace');
      createLogger('web').info({ marker: 'web-info' }, 'web info');
      process.stdout.write('BUFFER:' + JSON.stringify(getRecentLogs().filter((entry) => ['bot-trace', 'web-trace', 'web-info'].includes(entry.marker))));
    `;
    const result = runLoggerProcess(source, { DEBUG: 'bot,db', LOG_LEVEL: 'info' });

    assert.equal(result.status, 0, result.stderr);
    const entries = parseBufferResult(result.stdout);
    assert.ok(entries.some((entry) => entry.marker === 'bot-trace' && entry.level === 10));
    assert.ok(!entries.some((entry) => entry.marker === 'web-trace'));
    assert.ok(entries.some((entry) => entry.marker === 'web-info' && entry.level === 30));
  });

  for (const debugSetting of ['*,-db', '1,-db']) {
    it(`исключает модуль db из глобального DEBUG (${debugSetting})`, () => {
      assertDebugExclusion(debugSetting);
    });
  }
});

describe('logger - AsyncLocalStorage trace context', () => {
  it('сохраняет traceId через асинхронные продолжения', async () => {
    const log = createLogger('tests/logger/trace');
    const marker = `trace-${process.pid}-${Date.now()}`;

    await runWithTraceId('logger-test', async () => {
      log.info({ marker, step: 'before' }, 'trace before await');
      await Promise.resolve();
      log.info({ marker, step: 'after' }, 'trace after await');
    });

    const entries = getRecentLogs().filter((entry) => entry.marker === marker);
    assert.equal(entries.length, 2);
    assert.ok(entries[0].traceId);
    assert.equal(entries[0].traceId, entries[1].traceId);
    assert.equal(entries[0].traceSource, 'logger-test');
    assert.equal(entries[1].traceSource, 'logger-test');
  });
});

describe('logger - short', () => {
  it('сокращает длинные строки и массивы', () => {
    const shortenedText = short('x'.repeat(350));
    const shortenedArray = short(Array.from({ length: 12 }, (_value, index) => index));

    assert.ok(shortenedText.length < 350);
    assert.equal(shortenedArray.length, 11);
    assert.equal(shortenedArray[10], '… ещё 2');
  });

  it('сокращает объект до компактной строки', () => {
    assert.equal(short({ name: 'bot', rank: 2 }), '{"name":"bot","rank":2}');
  });
});

/**
 * Запускает отдельный Node.js-процесс с изолированными настройками логирования.
 * @param {string} source JavaScript-код для проверки logger.
 * @param {object} loggingEnv Переменные логирования для дочернего процесса.
 * @returns {import('node:child_process').SpawnSyncReturns<string>} Результат запуска.
 */
function runLoggerProcess(source, loggingEnv) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test', ...loggingEnv },
  });
}

/**
 * Извлекает содержимое кольцевого буфера из результата дочернего процесса.
 * @param {string} output Стандартный вывод дочернего процесса.
 * @returns {Array<object>} Записи, которые logger сохранил в буфер.
 */
function parseBufferResult(output) {
  const markerLine = output.split(/\r?\n/).find((line) => line.startsWith('BUFFER:'));
  assert.ok(markerLine, 'дочерний процесс должен вывести BUFFER');
  return JSON.parse(markerLine.slice('BUFFER:'.length));
}

/**
 * Проверяет приоритет исключённого модуля и уровень остальных модулей в глобальном DEBUG.
 * @param {string} debugSetting Значение DEBUG дочернего процесса.
 * @returns {void} Ничего не возвращает.
 * @throws {AssertionError} Если процесс завершился с ошибкой или уровни записей отличаются от ожидаемых.
 */
function assertDebugExclusion(debugSetting) {
  const source = `
    import { createLogger, getRecentLogs } from './src/logger.js';
    createLogger('db').debug({ marker: 'db-debug' }, 'db debug');
    createLogger('db').info({ marker: 'db-info' }, 'db info');
    createLogger('bot').debug({ marker: 'bot-debug' }, 'bot debug');
    createLogger('bot').trace({ marker: 'bot-trace' }, 'bot trace');
    process.stdout.write('BUFFER:' + JSON.stringify(getRecentLogs().filter((entry) => ['db-debug', 'db-info', 'bot-debug', 'bot-trace'].includes(entry.marker))));
  `;
  const result = runLoggerProcess(source, { DEBUG: debugSetting, LOG_LEVEL: 'info' });

  assert.equal(result.status, 0, result.stderr);
  const entries = parseBufferResult(result.stdout);
  assert.ok(entries.some((entry) => entry.marker === 'db-info' && entry.level === 30));
  assert.ok(!entries.some((entry) => entry.marker === 'db-debug'));
  assert.ok(entries.some((entry) => entry.marker === 'bot-debug' && entry.level === 20));
  assert.ok(!entries.some((entry) => entry.marker === 'bot-trace'));
}
