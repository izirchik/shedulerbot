// tests/connector.test.js — Socket.IO-протокол Connector на общем HTTP-сервере.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { io } from 'socket.io-client';
import { createConnector } from '../src/connector/index.js';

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
