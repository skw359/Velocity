const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { isolate, cleanup, startServer, Client, signup, userRoot } = require('./support/harness');

const dataDir = isolate();
const store = require('../server/stores/operation-store');
const app = require('../server/app');

let server;
let client;
let user;
let root;

before(async () => {
  server = await startServer();
  client = new Client(server.base);
  user = await signup(client, 'waituser');
  root = userRoot(dataDir, user.id);
  fs.mkdirSync(path.join(root, 'dest'), { recursive: true });
  app.startBackgroundWork();
});
after(async () => {
  await app.stopBackgroundWork();
  await server.close();
  cleanup(dataDir);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(id) {
  for (let i = 0; i < 200; i++) {
    const rec = store.get(id);
    if (['completed', 'failed', 'canceled'].includes(rec.status)) return rec;
    await sleep(25);
  }
  throw new Error(`operation ${id} stuck in ${store.get(id).status}`);
}

function enqueueMove(name, wait) {
  return client.post('/api/operations', { json: { type: 'move', destPath: '/dest', wait, items: [{ name, sourcePath: '/' }] } });
}

describe('an enqueue that waits for the operation', () => {
  test('a fast move comes back already completed', async () => {
    fs.mkdirSync(path.join(root, 'quick'));
    const res = await enqueueMove('quick', 500);
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(res.json().status, 'completed');
    assert.ok(fs.existsSync(path.join(root, 'dest', 'quick')));
    assert.strictEqual(store.waiterCount(res.json().id), 0);
  });

  test('without wait the record comes back pending, as before', async () => {
    fs.mkdirSync(path.join(root, 'nowait'));
    const res = await enqueueMove('nowait');
    assert.strictEqual(res.json().status, 'pending');
    assert.strictEqual((await waitFor(res.json().id)).status, 'completed');
  });

  test('a failure comes back with its error', async () => {
    const res = await enqueueMove('not-there', 500);
    assert.strictEqual(res.json().status, 'failed');
    assert.match(res.json().error, /not found/i);
  });

  describe('while the runner is busy', () => {
    before(() => app.stopBackgroundWork());
    after(() => app.startBackgroundWork());

    test('it answers at the deadline with the op still queued, and the op runs later', async () => {
      fs.mkdirSync(path.join(root, 'later'));
      const t0 = Date.now();
      const res = await enqueueMove('later', 200);
      const took = Date.now() - t0;
      assert.strictEqual(res.json().status, 'pending');
      assert.ok(took >= 150 && took < 900, `took ${took} ms`);
      assert.strictEqual(store.waiterCount(res.json().id), 0);
      app.startBackgroundWork();
      assert.strictEqual((await waitFor(res.json().id)).status, 'completed');
      await app.stopBackgroundWork();
    });

    test('the wait is capped', async () => {
      fs.mkdirSync(path.join(root, 'capped'));
      const t0 = Date.now();
      const res = await enqueueMove('capped', 60000);
      const took = Date.now() - t0;
      assert.strictEqual(res.json().status, 'pending');
      assert.ok(took < 2000, `took ${took} ms`);
      store.finalize(res.json().id, 'canceled');
    });

    test('canceling ends the wait right away', async () => {
      fs.mkdirSync(path.join(root, 'cancelme'));
      const t0 = Date.now();
      const pending = enqueueMove('cancelme', 1000);
      let op;
      while (!(op = store.listActive(user.id).find((o) => o.items[0].name === 'cancelme'))) await sleep(5);
      assert.strictEqual((await client.delete(`/api/operations/${op.id}`)).status, 200);
      const res = await pending;
      assert.strictEqual(res.json().status, 'canceled');
      assert.ok(Date.now() - t0 < 800, `took ${Date.now() - t0} ms`);
      assert.ok(fs.existsSync(path.join(root, 'cancelme')));
    });

    test('a client that goes away leaves no waiter behind', async () => {
      fs.mkdirSync(path.join(root, 'gone'));
      const body = JSON.stringify({ type: 'move', destPath: '/dest', wait: 1000, items: [{ name: 'gone', sourcePath: '/' }] });
      const req = http.request(new URL('/api/operations', server.base), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), cookie: client.cookieHeader() },
      });
      req.on('error', () => {});
      req.end(body);
      let op;
      while (!(op = store.listActive(user.id).find((o) => o.items[0].name === 'gone'))) await sleep(5);
      assert.strictEqual(store.waiterCount(op.id), 1);
      req.destroy();
      await sleep(100);
      assert.strictEqual(store.waiterCount(op.id), 0);
      store.finalize(op.id, 'canceled');
    });
  });

  test('uploads are never held', async () => {
    const t0 = Date.now();
    const res = await client.post('/api/operations', { json: { type: 'upload', destPath: '/', wait: 1000, items: [{ name: 'u.bin', relPath: 'u.bin', size: 10 }] } });
    assert.strictEqual(res.json().status, 'pending');
    assert.ok(Date.now() - t0 < 500);
    store.finalize(res.json().id, 'canceled');
  });
});
