// tests/media-link.test.js — разбор медиа-ссылок yt, vi, dm, fi и отклонение некорректных

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseMediaLink } from '../src/scheduler/media-link.js';

describe('parseMediaLink - YouTube', () => {
  it('распознаёт youtube.com/watch?v=...', () => {
    assert.deepEqual(
      parseMediaLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42'),
      { type: 'yt', id: 'dQw4w9WgXcQ' },
    );
  });

  it('распознаёт youtu.be/..., shorts, embed, live', () => {
    assert.deepEqual(parseMediaLink('https://youtu.be/dQw4w9WgXcQ'), { type: 'yt', id: 'dQw4w9WgXcQ' });
    assert.deepEqual(parseMediaLink('https://youtube.com/shorts/dQw4w9WgXcQ'), { type: 'yt', id: 'dQw4w9WgXcQ' });
    assert.deepEqual(parseMediaLink('https://www.youtube.com/embed/dQw4w9WgXcQ'), { type: 'yt', id: 'dQw4w9WgXcQ' });
    assert.deepEqual(parseMediaLink('https://www.youtube.com/live/dQw4w9WgXcQ'), { type: 'yt', id: 'dQw4w9WgXcQ' });
  });
});

describe('parseMediaLink - Vimeo, Dailymotion, File', () => {
  it('распознаёт vimeo.com', () => {
    assert.deepEqual(parseMediaLink('https://vimeo.com/123456789'), { type: 'vi', id: '123456789' });
  });

  it('распознаёт dailymotion и dai.ly', () => {
    assert.deepEqual(parseMediaLink('https://www.dailymotion.com/video/x8abc12'), { type: 'dm', id: 'x8abc12' });
    assert.deepEqual(parseMediaLink('https://dai.ly/x8abc12'), { type: 'dm', id: 'x8abc12' });
  });

  it('распознаёт прямые файлы (fi)', () => {
    assert.deepEqual(
      parseMediaLink('https://cdn.example.com/video/clip.mp4?token=1'),
      { type: 'fi', id: 'https://cdn.example.com/video/clip.mp4?token=1' },
    );
    assert.deepEqual(
      parseMediaLink('https://cdn.example.com/stream/playlist.m3u8'),
      { type: 'fi', id: 'https://cdn.example.com/stream/playlist.m3u8' },
    );
  });
});

describe('parseMediaLink - некорректные ссылки', () => {
  it('отклоняет не-http схемы, пустые строки и неподдерживаемые сайты', () => {
    assert.equal(parseMediaLink('javascript:alert(1)'), null);
    assert.equal(parseMediaLink('ftp://example.com/file.mp4'), null);
    assert.equal(parseMediaLink('https://example.com/page.html'), null);
    assert.equal(parseMediaLink('не ссылка'), null);
    assert.equal(parseMediaLink(''), null);
  });
});
