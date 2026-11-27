// src/config.js — чтение env, проверка обязательных переменных
// Вход: process.env (через dotenv). Выход: замороженный объект конфига.

import 'dotenv/config';

/** Загружает конфигурацию из env, проверяет обязательные, возвращает объект. */
function loadConfig() {
  const raw = readEnv();
  const missing = findMissing(raw);
  if (missing.length > 0) {
    exitWithMissing(missing);
  }
  return freezeConfig(raw);
}

function readEnv() {
  return {
    port:                 parseInt(process.env.PORT, 10) || 3000,
    publicBaseUrl:        process.env.PUBLIC_BASE_URL || '',
    databaseUrl:          process.env.DATABASE_URL || '',

    cytubeHost:           process.env.CYTUBE_HOST || '',
    cytubeChannel:        process.env.CYTUBE_CHANNEL || '',
    cytubeChannelPassword: process.env.CYTUBE_CHANNEL_PASSWORD || '',
    cytubeUser:           process.env.CYTUBE_USER || '',
    cytubePassword:       process.env.CYTUBE_PASSWORD || '',
    cytubeOrigin:         process.env.CYTUBE_ORIGIN || process.env.CYTUBE_HOST || '',
    cytubeSocketUrl:      process.env.CYTUBE_SOCKET_URL || '',

    adminToken:           process.env.ADMIN_TOKEN || '',

    schedulerTickMs:      parseInt(process.env.SCHEDULER_TICK_MS, 10) || 2000,
    misfireGraceSec:      parseInt(process.env.MISFIRE_GRACE_SEC, 10) || 300,
    maxUpcomingPerUser:   parseInt(process.env.MAX_UPCOMING_PER_USER, 10) || 10,
    maxFutureDays:        parseInt(process.env.MAX_FUTURE_DAYS, 10) || 90,
    debugRegistry:        process.env.DEBUG_REGISTRY === '1',
  };
}

function findMissing(raw) {
  const required = [
    ['PUBLIC_BASE_URL', raw.publicBaseUrl],
    ['DATABASE_URL', raw.databaseUrl],
    ['CYTUBE_HOST', raw.cytubeHost],
    ['CYTUBE_CHANNEL', raw.cytubeChannel],
    ['CYTUBE_USER', raw.cytubeUser],
    ['CYTUBE_PASSWORD', raw.cytubePassword],
  ];
  return required
    .filter(([_name, value]) => !value)
    .map(([name]) => name);
}

function exitWithMissing(missing) {
  const list = missing.join(', ');
  console.error(`[config] Не заданы обязательные переменные: ${list}`);
  console.error('[config] Скопируйте .env.example в .env и заполните значения.');
  process.exit(1);
}

function freezeConfig(raw) {
  return Object.freeze(raw);
}

export { loadConfig };
