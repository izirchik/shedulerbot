// scripts/start-trace.js — локальный запуск приложения с TRACE и форматированием Pino.
// Соединяет stdout приложения со входом pino-pretty и сохраняет код завершения приложения.
// Не изменяет production-команду и не управляет конфигурацией сервиса.

import { execSync, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';

const prettyCliPath = fileURLToPath(new URL('../node_modules/pino-pretty/bin.js', import.meta.url));
const prettyArguments = [prettyCliPath, '--messageFormat', '[{module}] {msg}'];
const isMainModule = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

/**
 * Запускает приложение с TRACE и передаёт его stdout в pino-pretty.
 * @param {Array<string>} applicationArguments Аргументы Node для запуска приложения.
 * @returns {Promise<void>} Завершается после закрытия приложения и форматтера.
 */
async function runTrace(applicationArguments = ['src/index.js']) {
  setWindowsConsoleEncoding();
  const application = spawn(process.execPath, applicationArguments, {
    env: { ...process.env, TRACE: '1' },
    stdio: ['inherit', 'pipe', 'inherit'],
  });
  const formatter = spawn(process.execPath, prettyArguments, {
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  const outputFilter = createTraceOutputFilter(process.env.TRACE_RAW === '1');
  application.stdout?.pipe(outputFilter).pipe(formatter.stdin);

  try {
    const [applicationStatus, formatterStatus] = await Promise.all([
      waitForChild(application),
      waitForChild(formatter),
    ]);
    process.exitCode = resolveExitCode(applicationStatus) || resolveExitCode(formatterStatus);
  } catch (error) {
    application.kill();
    formatter.kill();
    throw error;
  }
}

/**
 * Создаёт поток, который удаляет поле raw только из консольных JSON-записей.
 * @param {boolean} includeRaw Признак показа raw, включаемый через TRACE_RAW=1.
 * @returns {Transform} Поток для фильтрации построчного JSON stdout.
 */
function createTraceOutputFilter(includeRaw) {
  const decoder = new StringDecoder('utf8');
  let remainder = '';

  return new Transform({
    transform: transformTraceChunk,
    flush: flushTraceOutput,
  });

  /**
   * Буферизует неполную строку и фильтрует завершённые записи JSON.
   * @param {Buffer|string} chunk Очередная часть stdout приложения.
   * @param {BufferEncoding} encoding Кодировка строкового фрагмента.
   * @param {Function} callback Завершает обработку фрагмента или передаёт ошибку потоку.
   * @returns {void} Передаёт обработанные строки в следующий поток.
   */
  function transformTraceChunk(chunk, encoding, callback) {
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    const lines = (remainder + decoder.write(input)).split('\n');
    remainder = lines.pop();
    if (lines.length === 0) {
      callback();
      return;
    }

    const filteredLines = [];
    for (const line of lines) {
      filteredLines.push(filterTraceLine(line, includeRaw));
    }
    callback(null, `${filteredLines.join('\n')}\n`);
  }

  /**
   * Передаёт последнюю строку, даже если процесс не завершил её переводом строки.
   * @param {Function} callback Завершает flush или передаёт ошибку потоку.
   * @returns {void} Передаёт остаток буфера в следующий поток.
   */
  function flushTraceOutput(callback) {
    const finalLine = remainder + decoder.end();
    if (!finalLine) {
      callback();
      return;
    }
    callback(null, `${filterTraceLine(finalLine, includeRaw)}\n`);
  }
}

/**
 * Удаляет верхнеуровневое поле raw из JSON-строки, сохраняя остальные строки без изменений.
 * @param {string} line Строка лога из stdout.
 * @param {boolean} includeRaw Признак показа поля raw.
 * @returns {string} JSON без raw, исходный JSON при TRACE_RAW=1 или не-JSON строка.
 */
function filterTraceLine(line, includeRaw) {
  if (includeRaw || line.length === 0) return line;
  try {
    const record = JSON.parse(line);
    if (!record || typeof record !== 'object' || Array.isArray(record)) return line;
    delete record.raw;
    return JSON.stringify(record);
  } catch {
    return line;
  }
}

/**
 * Включает UTF-8 для Windows-консоли перед форматированием русских сообщений.
 * @returns {void} Ничего не возвращает.
 */
function setWindowsConsoleEncoding() {
  if (process.platform !== 'win32') return;
  // 65001 — идентификатор кодовой страницы UTF-8 в Windows.
  execSync('chcp 65001', { stdio: 'ignore' });
}

/**
 * Ожидает завершения дочернего процесса или возвращает ошибку его запуска.
 * @param {import('node:child_process').ChildProcess} child Дочерний процесс.
 * @returns {Promise<{code: number|null, signal: NodeJS.Signals|null}>} Результат завершения процесса.
 */
function waitForChild(child) {
  return new Promise((resolvePromise, rejectPromise) => {
    child.once('error', rejectPromise);
    child.once(
      'close',
      /**
       * Возвращает код и сигнал завершившегося дочернего процесса.
       * @param {number|null} code Код завершения процесса.
       * @param {NodeJS.Signals|null} signal Сигнал, завершивший процесс.
       * @returns {void} Передаёт результат ожидания Promise.
       */
      (code, signal) => resolvePromise({ code, signal }),
    );
  });
}

/**
 * Преобразует результат дочернего процесса в код завершения оболочки.
 * @param {{code: number|null, signal: NodeJS.Signals|null}} status Код или сигнал завершения.
 * @returns {number} Код для процесса-обёртки.
 */
function resolveExitCode(status) {
  if (status.code !== null) return status.code;
  return status.signal ? 1 : 0;
}

if (isMainModule) {
  await runTrace();
}

export { createTraceOutputFilter, runTrace };
