// tests/bot.test.js — тесты registry, фильтра PM и разбора HTML-ссылок чата

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRegistry } from '../src/bot/registry.js';
import { AUTH_PM_PATTERN } from '../src/bot/client.js';
import { extractLinkFromHtml } from '../src/bot/chat.js';

describe('bot/registry', () => {
  it('fresh становится true только после login + userlist + permissions', () => {
    const registry = createRegistry('_TestBot');
    assert.equal(registry.isFresh(), false);

    registry.setLoggedIn(true);
    assert.equal(registry.isFresh(), false);

    registry.applyUserlist([{ name: '_TestBot', rank: 2 }, { name: 'Alice', rank: 1 }]);
    assert.equal(registry.isFresh(), false);

    registry.applySetPermissions({ playlistadd: 1.5, oplaylistadd: -1 });
    assert.equal(registry.isFresh(), true);
  });

  it('нормализует имена в нижний регистр и отслеживает addUser / userLeave / setUserRank', () => {
    const registry = createRegistry('_testbot');
    registry.applyUserlist([{ name: 'Alice', rank: 1 }]);
    assert.deepEqual(registry.directory.getUser('ALICE'), { name: 'alice', rank: 1 });

    registry.applyAddUser({ name: 'Bob', rank: 2 });
    assert.deepEqual(registry.directory.getUser('bob'), { name: 'bob', rank: 2 });

    registry.applySetUserRank({ name: 'Bob', rank: 3 });
    assert.deepEqual(registry.directory.getUser('bob'), { name: 'bob', rank: 3 });

    registry.applyUserLeave({ name: 'Alice' });
    assert.equal(registry.directory.getUser('alice'), null);
  });

  it('reset очищает реестр и сбрасывает fresh', () => {
    const registry = createRegistry('_testbot');
    registry.setLoggedIn(true);
    registry.applyUserlist([{ name: 'Alice', rank: 1 }]);
    registry.applySetPermissions({ playlistadd: 1.5 });
    assert.equal(registry.isFresh(), true);

    registry.reset();
    assert.equal(registry.isFresh(), false);
    assert.equal(registry.directory.getUser('alice'), null);
  });

});

describe('bot/registry snapshot', () => {
  it('отдаёт снимок реестра для отладочного endpoint состояния', () => {
    const registry = createRegistry('_testbot');
    registry.setLoggedIn(true);
    registry.applyUserlist([{ name: '_TestBot', rank: 2 }, { name: 'Alice', rank: 1 }]);
    registry.applySetPermissions({ playlistadd: 1.5 });
    registry.applyPlaylistLocked(true);
    registry.applyChannelOptions({ openqueue: false });

    assert.deepEqual(registry.directory.snapshot(), {
      fresh: true,
      users: [{ name: '_testbot', rank: 2 }, { name: 'alice', rank: 1 }],
      permissions: { playlistadd: 1.5 },
      playlistLocked: true,
      openqueue: false,
      self: { name: '_testbot', rank: 2 },
    });
  });
});

describe('bot/PM filter', () => {
  it('принимает только AUTH:<32 hex>', () => {
    const valid = 'AUTH:0123456789abcdef0123456789abcdef';
    assert.equal(AUTH_PM_PATTERN.test(valid), true);
    assert.equal(AUTH_PM_PATTERN.test('AUTH:123'), false);
    assert.equal(AUTH_PM_PATTERN.test('hello AUTH:0123456789abcdef0123456789abcdef'), false);
    assert.equal(AUTH_PM_PATTERN.test('AUTH:0123456789ABCDEF0123456789abcdef'), false);
  });
});

describe('bot/chat extractLinkFromHtml', () => {
  it('извлекает href из тега <a> и декодирует &amp;', () => {
    const html = 'Смотри: <a href="https://www.youtube.com/watch?v=abc&amp;t=10" target="_blank">link</a>';
    assert.equal(extractLinkFromHtml(html), 'https://www.youtube.com/watch?v=abc&t=10');
  });

  it('извлекает обычную текстовую ссылку', () => {
    assert.equal(extractLinkFromHtml('вот https://youtu.be/dQw4w9WgXcQ глянь'), 'https://youtu.be/dQw4w9WgXcQ');
  });

  it('возвращает null если ссылки нет', () => {
    assert.equal(extractLinkFromHtml('просто текст без ссылки'), null);
  });
});
