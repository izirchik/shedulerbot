// tests/connector.test.js — Socket.IO-протокол Connector на общем HTTP-сервере.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { io } from 'socket.io-client';
import { createConnector } from '../src/connector/index.js';
import { createAuth } from '../src/auth/index.js';
import { startWeb } from '../src/web.js';

function waitFor(socket, eventName) {
  return new Promise((resolve) => socket.once(eventName, resolve));
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function createDependencies() {
  const calls = [];
  return {
    calls,
    auth: {
      requestChallenge: () => 'a'.repeat(32),
      getActor: () => ({ username: 'alice', rank: 2 }),
      forgetSocket: () => {},
    },
    scheduler: {
      list: () => Promise.resolve([{ id: 'event-1' }]),
      create: (_actor, input) => { calls.push(input); return Promise.resolve({ id: 'event-2' }); },
      update: () => Promise.resolve({}),
      cancel: () => Promise.resolve({}),
    },
    bot: { isReady: () => true },
  };
}

describe('connector', () => {
  const servers = [];
  const clients = [];
  const connectors = [];

  after(async () => {
    for (const client of clients) client.disconnect();
    for (const connector of connectors) await connector.close();
    for (const server of servers) await closeServer(server);
  });

  it('отдаёт начальное состояние, challenge и обрабатывает event:create', async () => {
    const server = createServer();
    servers.push(server);
    await listen(server);
    const port = server.address().port;
    const dependencies = createDependencies();
    const connector = createConnector({ httpServer: server, ...dependencies, config: { publicBaseUrl: `http://localhost:${port}` } });
    connectors.push(connector);
    const client = io(`http://127.0.0.1:${port}`, { autoConnect: false, transports: ['websocket'], extraHeaders: { Origin: `http://localhost:${port}` } });
    clients.push(client);
    const eventsList = waitFor(client, 'events:list');
    const botState = waitFor(client, 'bot:state');
    client.connect();

    assert.deepEqual(await eventsList, [{ id: 'event-1' }]);
    assert.deepEqual(await botState, { online: true });
    const challenge = waitFor(client, 'edit:challenge');
    assert.deepEqual(await client.emitWithAck('edit:request'), { ok: true });
    assert.deepEqual(await challenge, { code: 'a'.repeat(32) });
    assert.deepEqual(await client.emitWithAck('event:create', { title: 'x' }), { ok: true, event: { id: 'event-2' } });
    assert.deepEqual(dependencies.calls, [{ title: 'x' }]);
  });
});

describe('connector polling Origin', () => {
  it('принимает polling GET без Origin и отклоняет явно чужой Origin', verifyPollingOrigin);
});

describe('connector browser auth flow', () => {
  it('отвечает на запрос подтверждения сразу после connect во время загрузки событий', verifyAuthDuringInitialLoad);
});

/**
 * Проверяет polling handshake без Origin и отказ для явного постороннего origin.
 * @returns {Promise<void>} Завершается после проверки HTTP-ответов и закрытия тестового сервера.
 */
async function verifyPollingOrigin() {
  const server = createServer();
  await listen(server);
  const port = server.address().port;
  const connector = createConnector({
    httpServer: server,
    ...createDependencies(),
    config: { publicBaseUrl: `http://127.0.0.1:${port}`, port, nodeEnv: 'development' },
  });
  const pollingUrl = `http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling&t=regression`;

  try {
    const sameOriginResponse = await fetch(pollingUrl);
    assert.equal(sameOriginResponse.status, 200);
    assert.match(await sameOriginResponse.text(), /^0\{/);

    const crossOriginResponse = await fetch(pollingUrl, {
      headers: { Origin: 'https://attacker.example' },
    });
    assert.equal(crossOriginResponse.status, 400);
    assert.deepEqual(await crossOriginResponse.json(), { code: 3, message: 'Bad request' });
  } finally {
    await connector.close();
    await closeServer(server);
  }
}

/**
 * Проверяет HTTP-страницу и полный challenge/grant flow на polling-сокете при задержанном списке.
 * @returns {Promise<void>} Завершается после получения grant и остановки локального HTTP-сервера.
 */
async function verifyAuthDuringInitialLoad() {
  const web = startWeb({ port: 0 }, null);
  const server = web.server;
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;
  const pageResponse = await fetch(`http://127.0.0.1:${port}/test/`);
  assert.equal(pageResponse.status, 200);
  assert.match(await pageResponse.text(), /request-edit/);

  let releaseInitialList;
  const initialList = new Promise((resolve) => { releaseInitialList = resolve; });
  const directory = {
    isFresh: () => true,
    getUser: (username) => String(username).toLowerCase() === 'alice' ? { name: 'alice', rank: 1 } : null,
  };
  const auth = createAuth({ directory });
  const scheduler = { list: () => initialList };
  const bot = { isReady: () => true };
  const connector = createConnector({
    httpServer: server,
    auth,
    scheduler,
    bot,
    config: { publicBaseUrl: `http://127.0.0.1:${port}`, port, nodeEnv: 'test' },
  });
  const client = io(`http://127.0.0.1:${port}`);

  try {
    await verifyChallengeGrantFlow(client, auth, connector);
  } finally {
    releaseInitialList([]);
    client.disconnect();
    await connector.close();
    await closeServer(server);
  }
}

/**
 * Завершает запрос challenge и подтверждает его сообщением от пользователя.
 * @param {import('socket.io-client').Socket} client Клиент на стандартном polling-транспорте.
 * @param {ReturnType<typeof createAuth>} auth Фасад авторизации с тестовым реестром.
 * @param {ReturnType<typeof createConnector>} connector Фасад Socket.IO для доставки результата.
 * @returns {Promise<void>} Завершается после получения события edit:granted.
 */
async function verifyChallengeGrantFlow(client, auth, connector) {
  await waitFor(client, 'connect');
  const challenge = waitFor(client, 'edit:challenge');
  assert.deepEqual(await client.timeout(1000).emitWithAck('edit:request'), { ok: true });
  const challengeData = await challenge;

  const granted = waitFor(client, 'edit:granted');
  connector.notifyProof(auth.handleProof(`AUTH:${challengeData.code}`, 'alice'));
  assert.deepEqual(await granted, { actor: { username: 'alice', rank: 1 } });
  assert.deepEqual(auth.getActor(client.id), { username: 'alice', rank: 1 });
}
