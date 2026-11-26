// tests/logger.test.js — кольцевой буфер и маскирование секретов

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../src/logger.js';

describe('logger - кольцевой буфер', () => {
  it('хранит не более 200 записей', () => {
    const log = createLogger();
    for (let i = 0; i < 250; i++) {
      log.info('test', `message ${i}`);
    }
    const entries = log.getBuffer();
    assert.equal(entries.length, 200);
    assert.ok(entries[0].message.includes('message 50'));
    assert.ok(entries[199].message.includes('message 249'));
  });

  it('getBuffer возвращает копию', () => {
    const log = createLogger();
    log.info('test', 'msg');
    const buf = log.getBuffer();
    buf.push({ fake: true });
    assert.equal(log.getBuffer().length, 1);
  });
});

describe('logger - маскирование секретов', () => {
  it('маскирует пароли', () => {
    const log = createLogger();
    log.info('test', 'password= secret123');
    const entries = log.getBuffer();
    assert.ok(!entries[0].message.includes('secret123'));
    assert.ok(entries[0].message.includes('***'));
  });

  it('маскирует DATABASE_URL', () => {
    const log = createLogger();
    log.info('test', 'DATABASE_URL= pg://u:p@h/db');
    const entries = log.getBuffer();
    assert.ok(!entries[0].message.includes('pg://'));
  });

  it('маскирует postgresql:// строки', () => {
    const log = createLogger();
    log.info('test', 'to postgresql://user:pass@h:5432/db');
    const entries = log.getBuffer();
    assert.ok(!entries[0].message.includes('user:pass'));
  });

  it('не затирает обычный текст', () => {
    const log = createLogger();
    log.info('test', 'бот работает');
    assert.equal(log.getBuffer()[0].message, 'бот работает');
  });
});
