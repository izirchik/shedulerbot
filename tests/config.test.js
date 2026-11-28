// tests/config.test.js — проверка loadConfig: обязательные переменные и значения по умолчанию

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

function setValidRequiredEnv() {
  process.env.PUBLIC_BASE_URL = 'https://scheduler.example.com';
  process.env.DATABASE_URL = 'postgresql://test:test@localhost/test';
  process.env.CYTUBE_HOST = 'https://tv.2ch.su';
  process.env.CYTUBE_CHANNEL = 'test';
  process.env.CYTUBE_USER = '_testbot';
  process.env.CYTUBE_PASSWORD = 'secret';
  process.env.LOG_LEVEL = 'info';
  process.env.DEBUG = '';
  process.env.NODE_ENV = 'test';
}

function runWithoutDatabaseUrl() {
  delete process.env.DATABASE_URL;
  let exitCode = null;
  const originalExit = process.exit;
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };

  try {
    loadConfig();
  } catch (err) {
    if (err.message !== 'EXIT') throw err;
  } finally {
    process.exit = originalExit;
  }

  return exitCode;
}

describe('loadConfig', () => {
  let savedEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
  });

  afterEach(() => {
    process.env = savedEnv;
  });

  it('выходит с кодом 1 без DATABASE_URL', () => {
    setValidRequiredEnv();
    assert.equal(runWithoutDatabaseUrl(), 1);
  });
});

describe('loadConfig - публичный адрес и debug', () => {
  let savedEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
  });

  afterEach(() => {
    process.env = savedEnv;
  });

  it('выходит с кодом 1 без PUBLIC_BASE_URL', () => {
    setValidRequiredEnv();
    delete process.env.PUBLIC_BASE_URL;
    let exitCode = null;
    const originalExit = process.exit;
    process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };

    try {
      loadConfig();
    } catch (err) {
      if (err.message !== 'EXIT') throw err;
    } finally {
      process.exit = originalExit;
    }

    assert.equal(exitCode, 1);
  });

  it('включает снимок реестра только при DEBUG_REGISTRY=1', () => {
    setValidRequiredEnv();
    process.env.DEBUG_REGISTRY = '1';
    assert.equal(loadConfig().debugRegistry, true);
    process.env.DEBUG_REGISTRY = 'true';
    assert.equal(loadConfig().debugRegistry, false);
  });

  it('читает LOG_LEVEL и DEBUG из окружения', () => {
    setValidRequiredEnv();
    process.env.LOG_LEVEL = 'debug';
    process.env.DEBUG = 'bot,db';
    const config = loadConfig();
    assert.equal(config.logLevel, 'debug');
    assert.equal(config.debug, 'bot,db');
  });

  it('отклоняет DEBUG=1 в production', () => {
    setValidRequiredEnv();
    process.env.NODE_ENV = 'production';
    process.env.DEBUG = '1';
    let exitCode = null;
    const originalExit = process.exit;
    process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };

    try {
      loadConfig();
    } catch (err) {
      if (err.message !== 'EXIT') throw err;
    } finally {
      process.exit = originalExit;
    }

    assert.equal(exitCode, 1);
  });
});

describe('loadConfig - числовые настройки', () => {
  let savedEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
  });

  afterEach(() => {
    process.env = savedEnv;
  });

  it('возвращает значения по умолчанию при заданных обязательных', () => {
    setValidRequiredEnv();
    delete process.env.PORT;
    delete process.env.SCHEDULER_RETRY_DELAY_MS;
    delete process.env.SCHEDULER_TICK_MS;
    delete process.env.MISFIRE_GRACE_SEC;

    const config = loadConfig();
    assert.equal(config.port, 3000);
    assert.equal(config.schedulerRetryDelayMs, 2000);
    assert.equal(config.misfireGraceSec, 300);
  });

  it('читает PORT из env', () => {
    setValidRequiredEnv();
    process.env.PORT = '4000';
    assert.equal(loadConfig().port, 4000);
  });

  it('читает задержку безопасного повтора и сохраняет обратную совместимость', () => {
    setValidRequiredEnv();
    process.env.SCHEDULER_RETRY_DELAY_MS = '3500';
    assert.equal(loadConfig().schedulerRetryDelayMs, 3500);

    delete process.env.SCHEDULER_RETRY_DELAY_MS;
    process.env.SCHEDULER_TICK_MS = '2500';
    assert.equal(loadConfig().schedulerRetryDelayMs, 2500);
  });
});
