// Проверяет контракт endpoint состояния через локальный HTTP-сервер.
// Использует web-модуль и не подключается к PostgreSQL.
// Не проверяет внешние сервисы и сетевые ресурсы.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startWeb, closeServer } from '../src/web.js';

/**
 * Выполняет HTTP GET и разбирает ответ как JSON.
 * @param {number} port Порт локального HTTP-сервера.
 * @param {string} route Путь HTTP-запроса.
 * @returns {Promise<{status: number, body: object}>} HTTP-статус и разобранное JSON-тело ответа.
 * @throws {Error} Отклоняет Promise при сетевой ошибке запроса.
 */
function httpGet(port, route) {
  return new Promise(
    /**
     * Запускает GET-запрос и завершает Promise по результату HTTP-ответа.
     * @param {(value: {status: number, body: object}) => void} resolve Завершает Promise с HTTP-результатом.
     * @param {(reason: Error) => void} reject Отклоняет Promise при ошибке запроса.
     * @returns {void} Регистрирует обработчики запроса.
     */
    (resolve, reject) => {
      /**
       * Разбирает успешный ответ GET-запроса.
       * @param {object} response HTTP-ответ сервера.
       * @returns {void} Регистрирует чтение тела ответа.
       */
      const request = http.get(`http://127.0.0.1:${port}${route}`, (response) => {
        let data = '';
        /**
         * Добавляет очередную часть HTTP-тела к буферу JSON.
         * @param {string} chunk Принятая часть HTTP-тела.
         * @returns {void} Обновляет буфер ответа.
         */
        response.on('data', (chunk) => { data += chunk; });
        /**
         * Разбирает накопленное тело ответа после его получения.
         * @returns {void} Завершает Promise с HTTP-статусом и JSON-телом.
         */
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
      });
      request.on('error', reject);
    },
  );
}

/**
 * Проверяет HTTP-ответ состояния без вызовов PostgreSQL.
 * @returns {void} Регистрирует тесты и закрывает созданные серверы после завершения.
 */
describe('/state', () => {
  const servers = [];

  /**
   * Закрывает все HTTP-серверы, созданные тестами набора.
   * @returns {Promise<void>} Завершается после закрытия каждого сервера.
   */
  after(async () => {
    for (const server of servers) {
      await closeServer(server);
    }
  });

  /**
   * Проверяет фиксированный статус БД и статусы не запущенных модулей.
   * @returns {Promise<void>} Завершается после получения и проверки ответа состояния.
   */
  it('возвращает db:not_checked без проверки PostgreSQL', async () => {
    // Порт 0 просит ОС выбрать свободный локальный порт.
    const web = startWeb({ port: 0 });
    servers.push(web.server);
    const port = web.server.address().port;
    const result = await httpGet(port, '/state');
    assert.equal(result.status, 200);
    assert.equal(result.body.services.db, 'not_checked');
    assert.equal(result.body.services.bot, 'not_started');
    assert.equal(result.body.services.scheduler, 'not_started');
    assert.equal(result.body.registry, undefined);
  });
});

/**
 * Проверяет поля debug-снимка реестра, добавляемого к ответу состояния.
 * @returns {void} Регистрирует тест и освобождает его HTTP-сервер.
 */
describe('/state - отладочный реестр', () => {
  const servers = [];

  /**
   * Закрывает HTTP-сервер после завершения теста снимка.
   * @returns {Promise<void>} Завершается после закрытия каждого сервера.
   */
  after(async () => {
    for (const server of servers) {
      await closeServer(server);
    }
  });

  /**
   * Проверяет снимок реестра и фиксированный статус БД.
   * @returns {Promise<void>} Завершается после получения и проверки ответа состояния.
   */
  it('добавляет отладочный снимок и оставляет db:not_checked', async () => {
    const bot = {
      /**
       * Сообщает тестовому endpoint, что бот готов.
       * @returns {boolean} Всегда возвращает true.
       */
      isReady: () => true,
      /**
       * Возвращает текущее тестовое состояние CyTube-соединения.
       * @returns {object} Состояние подключения бота.
       */
      getState: () => ({ connected: true, online: true, kicked: false, playlistLocked: false }),
      directory: {
        /**
         * Создаёт тестовый снимок реестра.
         * @returns {object} Данные реестра комнаты.
         */
        snapshot: () => ({ fresh: true, users: [], permissions: {}, playlistLocked: false, openqueue: true, self: { name: 'bot', rank: 2 } }),
      },
    };
    const web = startWeb({ port: 0, debugRegistry: true }, bot);
    servers.push(web.server);
    const result = await httpGet(web.server.address().port, '/state');

    assert.equal(result.body.services.db, 'not_checked');
    assert.equal(result.body.registry.db, 'not_checked');
    assert.equal(result.body.registry.botConnected, true);
    assert.equal(result.body.registry.synced, true);
    assert.equal(result.body.registry.openqueue, true);
  });
});
