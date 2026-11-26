// scripts/try-queue.js — ручная проверка бота на реальной комнате CyTube
// Запуск: node scripts/try-queue.js [--queue <type> <id>] [--play] [--chat <text>]

import { loadConfig } from '../src/config.js';
import { createBot } from '../src/bot/index.js';

async function main() {
  const config = loadConfig();
  const bot = createBot(config);

  await bot.start();
  await waitUntilReady(bot, 15_000);

  printStatus(bot);
  await runRequestedActions(bot, process.argv.slice(2));

  bot.stop();
  process.exit(0);
}

function waitUntilReady(bot, timeoutMs) {
  if (bot.isReady()) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Таймаут ожидания готовности бота')), timeoutMs);
    bot.onState((online) => {
      if (!online) return;
      clearTimeout(timer);
      resolve();
    });
  });
}

function printStatus(bot) {
  const self = bot.directory.self();
  const users = bot.directory.getUsers();
  const perms = bot.directory.getPermissions();
  console.log('Бот готов:', self);
  console.log('Пользователей в комнате:', users.length, users);
  console.log('playlistadd:', perms.playlistadd, 'playlistjump:', perms.playlistjump, 'locked:', bot.directory.isLocked());
}

async function runRequestedActions(bot, args) {
  const queueIndex = args.indexOf('--queue');
  if (queueIndex !== -1) {
    const type = args[queueIndex + 1];
    const id = args[queueIndex + 2];
    const uid = await bot.playlist.queue({ type, id }, { pos: 'end', temp: true });
    console.log('Добавлено в плейлист, uid =', uid);

    if (args.includes('--play')) {
      await bot.playlist.play(uid);
      console.log('Переключено на uid =', uid);
    }
  }

  const chatIndex = args.indexOf('--chat');
  if (chatIndex !== -1) {
    const text = args[chatIndex + 1];
    bot.chat.send(text);
    console.log('Отправлено в чат:', text);
  }
}

main().catch((err) => {
  console.error('Ошибка:', err.message);
  process.exit(1);
});
