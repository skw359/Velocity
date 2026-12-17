// Pinned folders and recent files: per account, and kept in step with renames and moves.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { isolate, cleanup, startServer, Client, signup, addUser, userRoot } = require('./support/harness');

const dataDir = isolate();
const store = require('../server/stores/quick-access-store');
const app = require('../server/app');

let server;
let alice;
let aliceUser;
let bob;
let root;

before(async () => {
  server = await startServer();
  alice = new Client(server.base);
  aliceUser = await signup(alice, 'alice');
  bob = await addUser(alice, server.base, 'bob');
  root = userRoot(dataDir, aliceUser.id);
  fs.mkdirSync(path.join(root, 'Photos', '2024'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Archive'));
  fs.writeFileSync(path.join(root, 'Photos', '2024', 'beach.txt'), 'sand');
  fs.writeFileSync(path.join(root, 'notes.txt'), 'notes');
  app.startBackgroundWork();
});

after(async () => {
  await app.stopBackgroundWork();
  await server.close();
  cleanup(dataDir);
});

const pin = (client, p, drive = 'internal') => client.post('/api/quick-access/pins', { json: { drive, path: p } });
const unpin = (client, p) => client.delete(`/api/quick-access/pins?drive=internal&path=${encodeURIComponent(p)}`);
const opened = (client, dir, name) => client.post('/api/quick-access/recent', { json: { drive: 'internal', path: dir, name } });
const list = async (client) => (await client.get('/api/quick-access')).json();

describe('pinned folders', () => {
  test('a folder can be pinned once and unpinned', async () => {
    assert.strictEqual((await pin(alice, '/Photos/')).status, 200);
    const res = await pin(alice, 'Photos');
    assert.strictEqual(res.status, 200, res.text);
    assert.deepStrictEqual(res.json().pinned, [{ drive: 'internal', path: '/Photos', name: 'Photos', missing: false }]);
    assert.deepStrictEqual((await unpin(alice, '/Photos')).json().pinned, []);
  });

  test('files, missing folders and paths outside the account are refused', async () => {
    assert.strictEqual((await pin(alice, '/notes.txt')).status, 400);
    assert.strictEqual((await pin(alice, '/Nope')).status, 404);
    assert.strictEqual((await pin(alice, '/../..')).status, 200); // normalizes to the root
    assert.notStrictEqual((await pin(alice, '/', 'Z:nowhere')).status, 200);
    await unpin(alice, '/');
    assert.deepStrictEqual((await list(alice)).pinned, []);
  });

  test('another account sees none of them', async () => {
    await pin(alice, '/Archive');
    assert.deepStrictEqual((await list(bob.client)).pinned, []);
    assert.strictEqual((await pin(bob.client, '/Archive')).status, 404); // not in bob's storage
    await unpin(alice, '/Archive');
  });

  test('a deleted folder stays pinned, marked missing', async () => {
    fs.mkdirSync(path.join(root, 'Temp'));
    await pin(alice, '/Temp');
    fs.rmdirSync(path.join(root, 'Temp'));
    assert.deepStrictEqual((await list(alice)).pinned, [{ drive: 'internal', path: '/Temp', name: 'Temp', missing: true }]);
    await unpin(alice, '/Temp');
  });

  test('the number of pins is capped', async () => {
    for (let i = 0; i < store.MAX_PINS; i++) store.pin(aliceUser.id, 'internal', `/fake-${i}`);
    assert.strictEqual((await pin(alice, '/Archive')).status, 409);
    for (let i = 0; i < store.MAX_PINS; i++) store.unpin(aliceUser.id, 'internal', `/fake-${i}`);
  });
});

describe('recent files', () => {
  test('opened files are listed newest first, without repeats', async () => {
    await opened(alice, '/', 'notes.txt');
    await opened(alice, '/Photos/2024', 'beach.txt');
    const res = await opened(alice, '/', 'notes.txt');
    assert.strictEqual(res.status, 200, res.text);
    assert.deepStrictEqual(res.json().recent.map((r) => `${r.dir}|${r.name}`), ['/|notes.txt', '/Photos/2024|beach.txt']);
    assert.strictEqual(res.json().recent[0].size, 5);
  });

  test('folders and missing files are not recorded', async () => {
    assert.strictEqual((await opened(alice, '/', 'Photos')).status, 404);
    assert.strictEqual((await opened(alice, '/', 'ghost.txt')).status, 404);
    assert.strictEqual((await opened(alice, '/', '../notes.txt')).status, 400);
  });

  test('the list keeps only the most recent files', async () => {
    fs.mkdirSync(path.join(root, 'many'));
    for (let i = 0; i < store.MAX_RECENT + 5; i++) {
      fs.writeFileSync(path.join(root, 'many', `f${i}.txt`), '');
      await opened(alice, '/many', `f${i}.txt`);
    }
    const { recent } = await list(alice);
    assert.strictEqual(recent.length, store.MAX_RECENT);
    assert.strictEqual(recent[0].name, `f${store.MAX_RECENT + 4}.txt`);
    assert.strictEqual(store.listRecent(aliceUser.id).length, store.MAX_RECENT);
  });

  test('one file can be forgotten, or all of them', async () => {
    const one = await alice.delete('/api/quick-access/recent?drive=internal&path=%2Fmany%2Ff24.txt');
    assert.ok(!one.json().recent.some((r) => r.name === 'f24.txt'));
    assert.deepStrictEqual((await alice.delete('/api/quick-access/recent')).json().recent, []);
  });
});

describe('renames and moves', () => {
  test('renaming a folder carries pins and recent files inside it along', async () => {
    await pin(alice, '/Photos');
    await pin(alice, '/Photos/2024');
    await opened(alice, '/Photos/2024', 'beach.txt');
    const res = await alice.post('/api/rename', { form: { oldName: 'Photos', newName: 'Pictures', path: '/', drive: 'internal' } });
    assert.strictEqual(res.status, 200, res.text);
    const after = await list(alice);
    assert.deepStrictEqual(after.pinned.map((p) => p.path), ['/Pictures', '/Pictures/2024']);
    assert.ok(after.pinned.every((p) => !p.missing));
    assert.deepStrictEqual(after.recent.map((r) => r.dir), ['/Pictures/2024']);
  });

  test('a folder whose name merely starts the same is left alone', async () => {
    fs.mkdirSync(path.join(root, 'Pictures-old'));
    await pin(alice, '/Pictures-old');
    await alice.post('/api/rename', { form: { oldName: 'Pictures', newName: 'Photos', path: '/', drive: 'internal' } });
    assert.deepStrictEqual((await list(alice)).pinned.map((p) => p.path), ['/Photos', '/Photos/2024', '/Pictures-old']);
  });

  test('moving a folder carries its pin along', async () => {
    const res = await alice.post('/api/operations', {
      json: { type: 'move', destPath: '/Archive', wait: 2000, items: [{ name: 'Photos', sourcePath: '/' }] },
    });
    assert.strictEqual(res.json().status, 'completed', res.text);
    const after = await list(alice);
    assert.deepStrictEqual(after.pinned.map((p) => p.path), ['/Archive/Photos', '/Archive/Photos/2024', '/Pictures-old']);
    assert.deepStrictEqual(after.recent.map((r) => r.dir), ['/Archive/Photos/2024']);
  });

  test("another account's entries at the same path are untouched", () => {
    store.pin(bob.user.id, 'internal', '/Archive/Photos');
    store.relocate({ userId: aliceUser.id, fromPath: '/Archive/Photos', toPath: '/Elsewhere' });
    assert.deepStrictEqual(store.listPins(bob.user.id).map((p) => p.path), ['/Archive/Photos']);
    store.relocate({ userId: aliceUser.id, fromPath: '/Elsewhere', toPath: '/Archive/Photos' });
  });

  test('on a shared external drive every account follows the move', () => {
    store.pin(aliceUser.id, 'ext1', '/Music/Rock');
    store.pin(bob.user.id, 'ext1', '/Music');
    store.relocate({ userId: aliceUser.id, fromDrive: 'ext1', fromPath: '/Music', toDrive: 'ext1', toPath: '/Audio' });
    assert.ok(store.listPins(aliceUser.id).some((p) => p.drive === 'ext1' && p.path === '/Audio/Rock'));
    assert.ok(store.listPins(bob.user.id).some((p) => p.drive === 'ext1' && p.path === '/Audio'));
  });
});

test('deleting an account forgets its pins and recent files', async () => {
  const carol = await addUser(alice, server.base, 'carol');
  store.pin(carol.user.id, 'internal', '/');
  store.touchRecent(carol.user.id, 'internal', '/x.txt');
  assert.strictEqual((await alice.delete(`/api/admin/users/${carol.user.id}`)).status, 200);
  assert.deepStrictEqual(store.listPins(carol.user.id), []);
  assert.deepStrictEqual(store.listRecent(carol.user.id), []);
});
