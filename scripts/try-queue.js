// scripts/try-queue.js — ручная проверка бота на реальной комнате CyTube
// Запуск: node scripts/try-queue.js [--queue <type> <id>] [--play] [--chat <text>]

import { loadConfig } from '../src/config.js';
import { createBot } from '../src/bot/index.js';
import { createLogger, short } from '../src/logger.js';

const log = createLogger('scripts/try-queue');

async function main() {
  const config = loadConfig();
  const bot = createBot(config);
  log.info({ channel: config.cytubeChannel, args: process.argv.slice(2) }, 'Запуск диагностического скрипта');

  await bot.start();
  await waitUntilReady(bot, 15_000);

  printStatus(bot);
  await runRequestedActions(bot, process.argv.slice(2));

  bot.stop();
  log.info({}, 'Диагностический скрипт завершён');
  process.exit(0);
}

function waitUntilReady(bot, timeoutMs) {
  if (bot.isReady()) {
    log.trace({}, 'Бот уже готов к работе');
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error('Таймаут ожидания готовности бота');
      log.error({ err: error, timeoutMs }, 'Не дождались готовности бота');
      reject(error);
    }, timeoutMs);
    bot.onState((online) => {
      log.trace({ online }, 'Получено изменение состояния бота при ожидании');
      if (!online) return;
      clearTimeout(timer);
      resolve();
    });
  });
}

function printStatus(bot) {
  const self = bot.directory.self();
  const users = bot.directory.getUsers();
  const permissions = bot.directory.getPermissions();
  log.info({ self, userCount: users.length }, 'Состояние комнаты');
  if (log.isLevelEnabled('trace')) {
    log.trace({ raw: { self, users, permissions } }, 'Подробный снимок состояния комнаты');
  }
  log.info({
    playlistadd: permissions.playlistadd,
    playlistjump: permissions.playlistjump,
    locked: bot.directory.isLocked(),
  }, 'Ключевые разрешения комнаты');
}

async function runRequestedActions(bot, args) {
  const queueIndex = args.indexOf('--queue');
  if (queueIndex !== -1) {
    const type = args[queueIndex + 1];
    const id = args[queueIndex + 2];
    log.info({ type, id }, 'Ручная проверка добавления медиа');
    const uid = await bot.playlist.queue({ type, id }, { pos: 'end', temp: true });
    log.info({ uid }, 'Медиа добавлено в плейлист');

    if (args.includes('--play')) {
      await bot.playlist.play(uid);
      log.info({ uid }, 'Воспроизведение переключено на добавленный элемент');
    }
  }

  const chatIndex = args.indexOf('--chat');
  if (chatIndex !== -1) {
    const text = args[chatIndex + 1];
    bot.chat.send(text);
    log.info({}, 'Тестовое сообщение отправлено в чат');
    if (log.isLevelEnabled('trace')) {
      log.trace({ raw: text }, 'Текст тестового сообщения');
    }
  }
}

main().catch((err) => {
  log.fatal({ err }, 'Ошибка диагностического скрипта');
  if (log.isLevelEnabled('trace')) {
    log.trace({ raw: err }, 'Полные данные ошибки диагностического скрипта');
  }
  process.exit(1);
});
