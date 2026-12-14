const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { isolate, cleanup, startServer, Client, signup, addUser, userRoot } = require('./support/harness');

const dataDir = isolate();
const drives = require('../server/files/drives');
const store = require('../server/stores/operation-store');
const runner = require('../server/files/operation-runner');
const trash = require('../server/files/trash');
const app = require('../server/app');
const { db } = require('../server/stores/db');

const extDrive = path.join(dataDir, 'external-disk');

let server;
let client;
let user;
let root;
let other; // a second account with read-write external access
let reader; // read-only external access

before(async () => {
  fs.mkdirSync(extDrive, { recursive: true });
  drives.useFixedDrives([{ id: 'ext1', path: extDrive, label: 'Test Disk' }]);
  server = await startServer();
  client = new Client(server.base);
  user = await signup(client, 'trashowner');
  root = userRoot(dataDir, user.id);
  fs.mkdirSync(root, { recursive: true });
  other = await addUser(client, server.base, 'neighbour', { externalDrives: 'rw' });
  reader = await addUser(client, server.base, 'reader', { externalDrives: 'ro' });
  await client.post(`/api/admin/users/${user.id}/drives`, { json: { externalDrives: 'rw' } });
  app.startBackgroundWork();
});

after(async () => {
  await app.stopBackgroundWork();
  drives.useFixedDrives(null);
  await server.close();
  cleanup(dataDir);
});

async function waitFor(id) {
  for (let i = 0; i < 200; i++) {
    const rec = store.get(id);
    if (['completed', 'failed', 'canceled'].includes(rec.status)) return rec;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`operation ${id} stuck in ${store.get(id).status}`);
}

async function runOp(c, body) {
  const res = await c.post('/api/operations', { json: body });
  assert.strictEqual(res.status, 200, res.text);
  return waitFor(res.json().id);
}

async function trashItems(c = client) {
  const res = await c.get('/api/trash');
  assert.strictEqual(res.status, 200, res.text);
  return res.json().items;
}

const find = async (name, c = client) => (await trashItems(c)).find((it) => it.name === name);

describe('deleting', () => {
  test('a deleted folder moves to the trash and restores where it was', async () => {
    fs.mkdirSync(path.join(root, 'docs', 'plans'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'plans', 'a.txt'), 'plan a');
    const done = await runOp(client, { type: 'delete', items: [{ name: 'plans', sourcePath: '/docs', sourceDrive: 'internal' }] });
    assert.strictEqual(done.status, 'completed');
    assert.ok(!fs.existsSync(path.join(root, 'docs', 'plans')));

    const entry = await find('plans');
    assert.ok(entry);
    assert.deepStrictEqual([entry.originalPath, entry.itemType, entry.reason, entry.drive, entry.available], ['/docs', 'folder', 'deleted', 'internal', true]);
    assert.ok(entry.expiresAt, 'a default retention applies');
    assert.deepStrictEqual(fs.readdirSync(root).sort(), ['docs']);

    const res = await client.post(`/api/trash/${entry.id}/restore`);
    assert.strictEqual(res.status, 200, res.text);
    assert.deepStrictEqual(res.json(), { name: 'plans', path: '/docs', drive: 'internal' });
    assert.strictEqual(fs.readFileSync(path.join(root, 'docs', 'plans', 'a.txt'), 'utf8'), 'plan a');
    assert.ok(!(await find('plans')));
  });

  test('a restore recreates a folder that is gone and keeps both when the name is taken', async () => {
    fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tmp', 'note.txt'), 'first');
    assert.strictEqual((await client.post('/api/delete', { form: { name: 'note.txt', path: '/tmp', drive: 'internal' } })).status, 200);
    const first = await find('note.txt');
    fs.rmSync(path.join(root, 'tmp'), { recursive: true });
    assert.strictEqual((await client.post(`/api/trash/${first.id}/restore`)).status, 200);
    assert.strictEqual(fs.readFileSync(path.join(root, 'tmp', 'note.txt'), 'utf8'), 'first');

    assert.strictEqual((await client.post('/api/delete', { form: { name: 'note.txt', path: '/tmp', drive: 'internal' } })).status, 200);
    fs.writeFileSync(path.join(root, 'tmp', 'note.txt'), 'second');
    const again = await find('note.txt');
    const res = (await client.post(`/api/trash/${again.id}/restore`)).json();
    assert.strictEqual(res.name, 'note-1.txt');
    assert.strictEqual(fs.readFileSync(path.join(root, 'tmp', 'note.txt'), 'utf8'), 'second');
    assert.strictEqual(fs.readFileSync(path.join(root, 'tmp', 'note-1.txt'), 'utf8'), 'first');
  });

  test('deleting for good and emptying the trash erase the items', async () => {
    for (const n of ['x1.txt', 'x2.txt', 'x3.txt']) fs.writeFileSync(path.join(root, n), n);
    await runOp(client, { type: 'delete', items: ['x1.txt', 'x2.txt', 'x3.txt'].map((name) => ({ name, sourcePath: '/', sourceDrive: 'internal' })) });
    const x1 = await find('x1.txt');
    assert.strictEqual((await client.delete(`/api/trash/${x1.id}`)).status, 200);
    assert.ok(!(await find('x1.txt')));
    assert.ok(!fs.existsSync(path.join(trash.trashRoot('internal', user.id), x1.id)));

    const res = await client.delete('/api/trash');
    assert.strictEqual(res.status, 200);
    assert.ok(res.json().removed >= 2);
    assert.deepStrictEqual(await trashItems(), []);
    assert.deepStrictEqual(fs.readdirSync(trash.trashRoot('internal', user.id)), []);
  });

  test("one account can't see, restore or erase another's trash", async () => {
    fs.writeFileSync(path.join(root, 'mine.txt'), 'mine');
    await client.post('/api/delete', { form: { name: 'mine.txt', path: '/', drive: 'internal' } });
    const mine = await find('mine.txt');
    assert.deepStrictEqual(await trashItems(other.client), []);
    assert.strictEqual((await other.client.post(`/api/trash/${mine.id}/restore`)).status, 404);
    assert.strictEqual((await other.client.delete(`/api/trash/${mine.id}`)).status, 404);
    await other.client.delete('/api/trash');
    assert.ok(await find('mine.txt'));
    assert.ok(!fs.existsSync(path.join(userRoot(dataDir, other.user.id), 'mine.txt')));
  });

  test('a resumed delete finds the item its first attempt already moved', async () => {
    fs.writeFileSync(path.join(root, 'once.txt'), 'once');
    const args = { userId: user.id, name: 'once.txt', path: '/', drive: 'internal', key: 'op-1:item-1' };
    await runner.performDelete(args);
    await runner.performDelete(args); // the source is gone; nothing more happens
    const entries = (await trashItems()).filter((it) => it.name === 'once.txt');
    assert.strictEqual(entries.length, 1);
  });
});

describe('replacing', () => {
  test('a copy that replaces sets the old item aside, once, even when resumed', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'dst'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'report.txt'), 'new report');
    fs.writeFileSync(path.join(root, 'dst', 'report.txt'), 'old report');
    const done = await runOp(client, {
      type: 'copy', destPath: '/dst', destDrive: 'internal',
      items: [{ name: 'report.txt', sourcePath: '/src', sourceDrive: 'internal', conflict: 'replace' }],
    });
    assert.strictEqual(done.status, 'completed', done.error);
    assert.strictEqual(fs.readFileSync(path.join(root, 'dst', 'report.txt'), 'utf8'), 'new report');
    const old = await find('report.txt');
    assert.strictEqual(old.reason, 'replaced');
    assert.strictEqual(old.originalPath, '/dst');

    // A resume after a crash neither trashes the new copy nor copies again.
    const item = done.items[0];
    const rerun = { ...done, items: [{ ...item, status: 'pending' }] };
    await runner.performItem(rerun, rerun.items[0]);
    assert.strictEqual((await trashItems()).filter((it) => it.name === 'report.txt').length, 1);
    assert.strictEqual(fs.readFileSync(path.join(root, 'dst', 'report.txt'), 'utf8'), 'new report');
    assert.ok(!fs.readdirSync(path.join(root, 'dst')).some((n) => n.startsWith('.velocity')), 'no partial copy left');
  });

  test('a move that replaces a folder sets the old folder aside', async () => {
    fs.mkdirSync(path.join(root, 'm-src', 'album'), { recursive: true });
    fs.mkdirSync(path.join(root, 'm-dst', 'album'), { recursive: true });
    fs.writeFileSync(path.join(root, 'm-src', 'album', 'new.jpg'), 'new');
    fs.writeFileSync(path.join(root, 'm-dst', 'album', 'old.jpg'), 'old');
    const done = await runOp(client, {
      type: 'move', destPath: '/m-dst', destDrive: 'internal',
      items: [{ name: 'album', sourcePath: '/m-src', sourceDrive: 'internal', conflict: 'replace' }],
    });
    assert.strictEqual(done.status, 'completed', done.error);
    assert.deepStrictEqual(fs.readdirSync(path.join(root, 'm-dst', 'album')), ['new.jpg']);
    assert.ok(!fs.existsSync(path.join(root, 'm-src', 'album')));
    const old = await find('album');
    assert.strictEqual(old.itemType, 'folder');
    await client.post(`/api/trash/${old.id}/restore`);
    assert.deepStrictEqual(fs.readdirSync(path.join(root, 'm-dst', 'album-1')), ['old.jpg']);
  });

  test('a copy that fails leaves the item it would replace in place', async () => {
    fs.mkdirSync(path.join(root, 'f-dst'), { recursive: true });
    fs.writeFileSync(path.join(root, 'f-dst', 'keep.txt'), 'keep me');
    await assert.rejects(runner.performTransferItem({
      userId: user.id, name: 'keep.txt', sourcePath: '/no-such-folder', destPath: '/f-dst', mode: 'copy', conflict: 'replace',
    }));
    assert.strictEqual(fs.readFileSync(path.join(root, 'f-dst', 'keep.txt'), 'utf8'), 'keep me');
    assert.ok(!(await find('keep.txt')));
  });
});

describe('external drives', () => {
  test('an item deleted on a drive is kept on that drive, and restores there', async () => {
    fs.writeFileSync(path.join(extDrive, 'ext.txt'), 'on the disk');
    const done = await runOp(client, { type: 'delete', items: [{ name: 'ext.txt', sourcePath: '/', sourceDrive: 'ext1' }] });
    assert.strictEqual(done.status, 'completed', done.error);
    const entry = await find('ext.txt');
    assert.strictEqual(entry.drive, 'ext1');
    assert.strictEqual(entry.driveName, 'Test Disk');
    assert.ok(fs.existsSync(path.join(extDrive, '.velocity-trash', user.id, entry.id)));
    const listing = (await client.get('/api/list?path=/&drive=ext1')).json().map((e) => e.name);
    assert.ok(!listing.includes('.velocity-trash'));

    await client.post(`/api/admin/users/${user.id}/drives`, { json: { externalDrives: 'ro' } });
    assert.strictEqual((await client.post(`/api/trash/${entry.id}/restore`)).status, 403);
    await client.post(`/api/admin/users/${user.id}/drives`, { json: { externalDrives: 'none' } });
    assert.ok(!(await find('ext.txt')), 'hidden from an account that may not see the drive');
    await client.post(`/api/admin/users/${user.id}/drives`, { json: { externalDrives: 'rw' } });

    assert.strictEqual((await client.post(`/api/trash/${entry.id}/restore`)).status, 200);
    assert.strictEqual(fs.readFileSync(path.join(extDrive, 'ext.txt'), 'utf8'), 'on the disk');
  });

  test('an item already in a trash folder is deleted for good, not trashed again', async () => {
    const stray = path.join(extDrive, '.velocity-trash', 'stray.txt');
    fs.mkdirSync(path.dirname(stray), { recursive: true });
    fs.writeFileSync(stray, 'x');
    await runner.performDelete({ userId: other.user.id, name: 'stray.txt', path: '/.velocity-trash', drive: 'ext1' });
    assert.ok(!fs.existsSync(stray));
    assert.deepStrictEqual(await trashItems(other.client), []);
  });

  test('a read-only account cannot trash anything on the drive', async () => {
    fs.writeFileSync(path.join(extDrive, 'ro.txt'), 'x');
    assert.strictEqual((await reader.client.post('/api/delete', { form: { name: 'ro.txt', path: '/', drive: 'ext1' } })).status, 403);
    assert.ok(fs.existsSync(path.join(extDrive, 'ro.txt')));
  });
});

describe('housekeeping', () => {
  test('items past the retention period are erased; newer ones stay', async () => {
    for (const n of ['old.txt', 'new.txt']) {
      fs.writeFileSync(path.join(root, n), n);
      await client.post('/api/delete', { form: { name: n, path: '/', drive: 'internal' } });
    }
    const old = await find('old.txt');
    db.prepare('UPDATE trash_items SET deletedAt = ? WHERE id = ?').run(new Date(Date.now() - 40 * 86400000).toISOString(), old.id);
    assert.strictEqual(await trash.purgeExpired(30), 1);
    assert.ok(!(await find('old.txt')));
    assert.ok(!fs.existsSync(path.join(trash.trashRoot('internal', user.id), old.id)));
    assert.ok(await find('new.txt'));
  });

  test('a folder in the trash with no record is swept; a record with no item is dropped', async () => {
    const orphan = path.join(trash.trashRoot('internal', user.id), 'not-a-record');
    fs.mkdirSync(orphan, { recursive: true });
    assert.ok(await trash.sweepOrphans() >= 1);
    assert.ok(!fs.existsSync(orphan));

    const entry = await find('new.txt');
    fs.rmSync(path.join(trash.trashRoot('internal', user.id), entry.id), { force: true });
    assert.ok(!(await find('new.txt')));
  });

  test("deleting an account with its files removes its trash", async () => {
    const gone = await addUser(client, server.base, 'leaving');
    fs.mkdirSync(userRoot(dataDir, gone.user.id), { recursive: true });
    fs.writeFileSync(path.join(userRoot(dataDir, gone.user.id), 'bye.txt'), 'bye');
    await gone.client.post('/api/delete', { form: { name: 'bye.txt', path: '/', drive: 'internal' } });
    const leavingRoot = trash.trashRoot('internal', gone.user.id);
    assert.strictEqual(fs.readdirSync(leavingRoot).length, 1);
    assert.strictEqual((await client.delete(`/api/admin/users/${gone.user.id}?deleteFiles=1`)).status, 200);
    assert.ok(!fs.existsSync(leavingRoot));
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM trash_items WHERE user = ?').get(gone.user.id).n, 0);
  });
});
