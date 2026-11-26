// src/logger.js — вывод в console + кольцевой буфер последних 200 строк (для админки)
// Почему кольцевой буфер: админка показывает логи без внешних зависимостей.
// Секреты маскируются перед записью.

const MAX_BUFFER_SIZE = 200;

const SECRET_PATTERNS = [
  /password[=:]\s*\S+/gi,
  /token[=:]\s*\S+/gi,
  /postgresql:\/\/[^\s]+/gi,
  /DATABASE_URL[=:]\s*\S+/gi,
];

function maskSecrets(text) {
  let masked = String(text);
  for (const pattern of SECRET_PATTERNS) {
    masked = masked.replace(pattern, (match) => {
      const eqIndex = match.search(/[=:]/);
      if (eqIndex === -1) return '***';
      return match.slice(0, eqIndex + 1) + ' ***';
    });
  }
  return masked;
}

function createLogger() {
  const buffer = [];

  function pushToBuffer(entry) {
    buffer.push(entry);
    if (buffer.length > MAX_BUFFER_SIZE) {
      buffer.shift();
    }
  }

  function formatEntry(level, module, message) {
    const timestamp = new Date().toISOString();
    return { timestamp, level, module, message };
  }

  function info(module, message) {
    const masked = maskSecrets(message);
    const entry = formatEntry('info', module, masked);
    console.log(`${entry.timestamp} [${module}] ${masked}`);
    pushToBuffer(entry);
  }

  function error(module, message) {
    const masked = maskSecrets(message);
    const entry = formatEntry('error', module, masked);
    console.error(`${entry.timestamp} [${module}] ERROR: ${masked}`);
    pushToBuffer(entry);
  }

  function warn(module, message) {
    const masked = maskSecrets(message);
    const entry = formatEntry('warn', module, masked);
    console.warn(`${entry.timestamp} [${module}] WARN: ${masked}`);
    pushToBuffer(entry);
  }

  function getBuffer() {
    return [...buffer];
  }

  return { info, error, warn, getBuffer };
}

const logger = createLogger();

export { createLogger, logger };
