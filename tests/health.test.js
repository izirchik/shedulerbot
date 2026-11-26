// tests/health.test.js — /health при рабочей и недоступной БД

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startWeb, closeServer } from '../src/web.js';

function makeStubDb(isUp) {
  return {
    ping: () => Promise.resolve(
      isUp ? { ok: true, status: 'up' } : { ok: false, status: 'down' },
    ),
    close: () => Promise.resolve(),
  };
}

function httpGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}${path}`, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.on('error', reject);
  });
}

describe('/health', () => {
  const servers = [];

  after(async () => {
    for (const server of servers) {
      await closeServer(server);
    }
  });

  it('200 и db:up при рабочей БД', async () => {
    const web = startWeb({ port: 0 }, makeStubDb(true));
    servers.push(web.server);
    const port = web.server.address().port;
    const r = await httpGet(port, '/health');
    assert.equal(r.status, 200);
    assert.equal(r.body.services.db, 'up');
    assert.equal(r.body.services.bot, 'not_started');
    assert.equal(r.body.services.scheduler, 'not_started');
  });

  it('200 и db:down при недоступной БД', async () => {
    const web = startWeb({ port: 0 }, makeStubDb(false));
    servers.push(web.server);
    const port = web.server.address().port;
    const r = await httpGet(port, '/health');
    assert.equal(r.status, 200);
    assert.equal(r.body.services.db, 'down');
  });
});
