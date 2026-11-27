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
}

function runWithoutDatabaseUrl() {
  delete process.env.DATABASE_URL;
  let exitCode = null;
  const originalExit = process.exit;
  const originalError = console.error;
  const errors = [];
  process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
  console.error = (msg) => errors.push(msg);

  try {
    loadConfig();
  } catch (err) {
    if (err.message !== 'EXIT') throw err;
  } finally {
    process.exit = originalExit;
    console.error = originalError;
  }

  return { exitCode, errors };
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
    const { exitCode, errors } = runWithoutDatabaseUrl();
    assert.equal(exitCode, 1);
    const mentioned = errors.some((e) => String(e).includes('DATABASE_URL'));
    assert.ok(mentioned, 'должен упомянуть DATABASE_URL');
  });

});

describe('loadConfig - публичный адрес и debug', () => {
  it('выходит с кодом 1 без PUBLIC_BASE_URL', () => {
    setValidRequiredEnv();
    delete process.env.PUBLIC_BASE_URL;
    let exitCode = null;
    const originalExit = process.exit;
    const originalError = console.error;
    const errors = [];
    process.exit = (code) => { exitCode = code; throw new Error('EXIT'); };
    console.error = (message) => errors.push(message);

    try {
      loadConfig();
    } catch (err) {
      if (err.message !== 'EXIT') throw err;
    } finally {
      process.exit = originalExit;
      console.error = originalError;
    }

    assert.equal(exitCode, 1);
    assert.ok(errors.some((message) => String(message).includes('PUBLIC_BASE_URL')));
  });

  it('включает снимок реестра только при DEBUG_REGISTRY=1', () => {
    setValidRequiredEnv();
    process.env.DEBUG_REGISTRY = '1';
    assert.equal(loadConfig().debugRegistry, true);
    process.env.DEBUG_REGISTRY = 'true';
    assert.equal(loadConfig().debugRegistry, false);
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
    delete process.env.SCHEDULER_TICK_MS;
    delete process.env.MISFIRE_GRACE_SEC;

    const config = loadConfig();
    assert.equal(config.port, 3000);
    assert.equal(config.schedulerTickMs, 2000);
    assert.equal(config.misfireGraceSec, 300);
  });

  it('читает PORT из env', () => {
    setValidRequiredEnv();
    process.env.PORT = '4000';
    assert.equal(loadConfig().port, 4000);
  });
});
