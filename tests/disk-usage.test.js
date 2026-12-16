const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isolate, cleanup, startServer, Client, signup, addUser, userRoot, linkDir } = require('./support/harness');

const dataDir = isolate();
const drives = require('../server/files/drives');
const dirSize = require('../server/files/dir-size');
const duplicates = require('../server/files/duplicates');
const store = require('../server/stores/operation-store');
const app = require('../server/app');

const extDrive = path.join(dataDir, 'external-disk');

let server;
let client;
let root;
let reader; // read-only external access
let outsider; // no external access

before(async () => {
  fs.mkdirSync(extDrive, { recursive: true });
  drives.useFixedDrives([{ id: 'ext1', path: extDrive, label: 'Test Disk' }]);
  server = await startServer();
  client = new Client(server.base);
  const user = await signup(client, 'diskowner');
  root = userRoot(dataDir, user.id);
  fs.mkdirSync(root, { recursive: true });
  reader = await addUser(client, server.base, 'reader', { externalDrives: 'ro' });
  outsider = await addUser(client, server.base, 'outsider', { externalDrives: 'none' });
  await client.post(`/api/admin/users/${user.id}/drives`, { json: { externalDrives: 'rw' } });
  app.startBackgroundWork();
});

after(async () => {
  await app.stopBackgroundWork();
  await duplicates.shutdown();
  await dirSize.shutdown();
  drives.useFixedDrives(null);
  await server.close();
  cleanup(dataDir);
});

function write(base, rel, data, mtime) {
  const full = path.join(base, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  if (mtime) fs.utimesSync(full, new Date(mtime), new Date(mtime));
  return full;
}

async function usage(c, folder = '/', drive = 'internal') {
  const res = await c.get(`/api/disk-usage?path=${encodeURIComponent(folder)}&drive=${drive}`);
  assert.strictEqual(res.status, 200, res.text);
  const lines = res.text.trim().split('\n').map((l) => JSON.parse(l));
  const sizes = {};
  for (const e of lines[0].entries) sizes[e.name] = e.size;
  for (const l of lines) if (l.type === 'size') sizes[l.name] = l.size;
  return { first: lines[0], done: lines.at(-1), sizes };
}

const currentScan = async (c = client) => (await c.get('/api/duplicates')).json().scan;

async function scan(c = client, { drive = 'internal', minSize = 1 } = {}) {
  const res = await c.post('/api/duplicates', { json: { drive, minSize } });
  assert.strictEqual(res.status, 200, res.text);
  for (let i = 0; i < 400; i++) {
    const s = await currentScan(c);
    if (!['queued', 'running'].includes(s.status)) return s;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('scan stuck');
}

async function waitFor(id) {
  for (let i = 0; i < 200; i++) {
    const rec = store.get(id);
    if (['completed', 'failed', 'canceled'].includes(rec.status)) return rec;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('operation stuck');
}

const where = (f) => path.posix.join(f.path, f.name);
const groupOf = (s, file) => s.result.groups.find((g) => g.files.some((f) => where(f) === file));
const clean = (s, files, c = client) => c.post('/api/duplicates/clean', { json: { scanId: s.id, fileIds: files.map((f) => f.id) } });

describe('folder sizes', () => {
  before(() => {
    write(root, 'usage/one.bin', Buffer.alloc(1000));
    write(root, 'usage/a/two.bin', Buffer.alloc(2000));
    write(root, 'usage/a/b/three.bin', Buffer.alloc(3000));
    write(root, 'usage/empty/.keep', '');
    write(root, 'usage/.cfg/hidden.bin', Buffer.alloc(700));
    const outside = path.join(dataDir, 'outside');
    write(outside, 'big.bin', Buffer.alloc(50000));
    linkDir(outside, path.join(root, 'usage', 'link'));
  });

  test('lists a folder with the size of everything in it', async () => {
    const { first, done, sizes } = await usage(client, '/usage');
    assert.deepStrictEqual(sizes, { 'one.bin': 1000, a: 5000, empty: 0 });
    assert.strictEqual(first.entries.find((e) => e.name === 'a').size, null, 'folders are measured after the listing');
    assert.strictEqual(first.hiddenCount, 1);
    assert.strictEqual(done.hiddenSize, 700);
    assert.ok(done.disk.total >= done.disk.used);
  });

  test('refuses other drives, bad paths and missing folders', async () => {
    assert.strictEqual((await outsider.client.get('/api/disk-usage?path=/&drive=ext1')).status, 403);
    assert.strictEqual((await client.get('/api/disk-usage?path=/../..&drive=internal')).status, 400);
    assert.strictEqual((await client.get('/api/disk-usage?path=/nope&drive=internal')).status, 404);
    assert.strictEqual((await client.get('/api/disk-usage?path=/usage/one.bin&drive=internal')).status, 404);
  });

  test("an external drive's trash folder is left out, and only your own trash is reported", async () => {
    write(extDrive, 'shared.bin', Buffer.alloc(4000));
    write(extDrive, 'gone.bin', Buffer.alloc(1500));
    const res = await client.post('/api/operations', { json: { type: 'delete', items: [{ name: 'gone.bin', sourcePath: '/', sourceDrive: 'ext1' }] } });
    await waitFor(res.json().id);
    const mine = await usage(client, '/', 'ext1');
    assert.deepStrictEqual(mine.sizes, { 'shared.bin': 4000 });
    assert.strictEqual(mine.first.hiddenCount, 0);
    assert.strictEqual(mine.done.trashSize, 1500);
    assert.strictEqual((await usage(reader.client, '/', 'ext1')).done.trashSize, 0);
  });
});

describe('finding duplicates', () => {
  const big = crypto.randomBytes(200 * 1024);

  test('matches contents, not names, and tells apart files that differ after the first bytes', async () => {
    write(root, 'dup/one/photo.raw', big, '2024-01-01');
    write(root, 'dup/two/renamed.bin', big, '2025-01-01');
    const tail = Buffer.from(big);
    tail[tail.length - 1] ^= 1;
    write(root, 'dup/near-miss.raw', tail);
    write(root, 'dup/small-1.txt', 'same text');
    write(root, 'dup/small-2.txt', 'same text');
    write(root, 'dup/small-3.txt', 'diff text');
    write(root, 'dup/.hidden/photo.raw', big);
    write(root, 'dup/empty-1', '');
    write(root, 'dup/empty-2', '');
    linkDir(path.join(root, 'dup', 'one'), path.join(root, 'dup', 'linked'));

    const s = await scan();
    assert.strictEqual(s.status, 'done');
    const photos = groupOf(s, '/dup/one/photo.raw');
    assert.deepStrictEqual(photos.files.map(where), ['/dup/one/photo.raw', '/dup/two/renamed.bin'], 'oldest first');
    assert.strictEqual(photos.size, big.length);
    assert.deepStrictEqual(groupOf(s, '/dup/small-1.txt').files.map(where), ['/dup/small-1.txt', '/dup/small-2.txt']);
    assert.ok(!groupOf(s, '/dup/near-miss.raw') && !groupOf(s, '/dup/empty-1'));
    assert.strictEqual(s.result.groups[0].id, photos.id, 'most wasted space first');
    assert.strictEqual(s.result.totalWasted, big.length + 'same text'.length);
    assert.ok(!groupOf(await scan(client, { minSize: 1000 }), '/dup/small-1.txt'));
  });

  test('hard links are not duplicates', async () => {
    const a = write(root, 'hard/a.bin', crypto.randomBytes(5000));
    fs.linkSync(a, path.join(root, 'hard', 'b.bin'));
    assert.ok(!groupOf(await scan(), '/hard/a.bin'));
  });

  test("scans stay inside the account's own access", async () => {
    write(extDrive, 'x1.bin', big);
    write(extDrive, 'x2.bin', big);
    assert.strictEqual((await outsider.client.post('/api/duplicates', { json: { drive: 'ext1' } })).status, 403);
    const s = await scan(reader.client, { drive: 'ext1' });
    const group = groupOf(s, '/x1.bin');
    assert.ok(group);
    assert.strictEqual(await currentScan(outsider.client), null);
    assert.strictEqual((await clean(s, [group.files[0]], reader.client)).status, 403, 'read-only access cannot clean up');
    assert.strictEqual((await clean(s, [group.files[0]], client)).status, 409, "another account's scan");
    assert.ok(fs.existsSync(path.join(extDrive, 'x1.bin')));
  });

  test('a scan can be canceled, and only one runs per account', async () => {
    const dir = path.join(root, 'slow');
    for (let i = 0; i < 12; i++) write(dir, `${i}.bin`, Buffer.alloc(24 * 1024 * 1024));
    assert.strictEqual((await client.post('/api/duplicates', { json: { drive: 'internal' } })).status, 200);
    assert.strictEqual((await client.post('/api/duplicates', { json: { drive: 'ext1' } })).status, 409);
    await client.delete('/api/duplicates');
    assert.strictEqual((await currentScan()).status, 'canceled');
    fs.rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 100 });
    assert.strictEqual((await scan()).status, 'done');
  });
});

describe('cleaning up duplicates', () => {
  const data = crypto.randomBytes(9000);

  test('copies go to the trash and can be restored', async () => {
    for (const n of [1, 2, 3]) write(root, `clean/${n}.bin`, data);
    const s = await scan();
    const group = groupOf(s, '/clean/1.bin');
    const extras = group.files.filter((f) => f.name !== '2.bin');
    const res = await clean(s, extras);
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(res.json().skipped, 0);
    assert.strictEqual((await waitFor(res.json().operation.id)).status, 'completed');
    assert.deepStrictEqual(fs.readdirSync(path.join(root, 'clean')), ['2.bin']);

    const after = await currentScan();
    assert.ok(!groupOf(after, '/clean/2.bin'), 'the group is gone once one copy is left');
    assert.strictEqual(after.result.totalWasted, s.result.totalWasted - 2 * data.length);
    assert.strictEqual(after.result.totalGroups, s.result.totalGroups - 1);

    const item = (await client.get('/api/trash')).json().items.find((it) => it.name === '1.bin');
    assert.strictEqual((await client.post(`/api/trash/${item.id}/restore`)).status, 200);
    assert.deepStrictEqual(fs.readFileSync(path.join(root, 'clean', '1.bin')), data);
  });

  test('every copy can never be removed, even over two requests', async () => {
    for (const n of [1, 2, 3]) write(root, `keep/${n}.bin`, crypto.createHash('sha512').update('keep').digest());
    const s = await scan();
    const { files } = groupOf(s, '/keep/1.bin');
    assert.strictEqual((await clean(s, files)).status, 409);
    const first = await clean(s, files.slice(0, 2));
    assert.strictEqual(first.status, 200, first.text);
    assert.strictEqual((await clean(s, files.slice(2))).status, 409);
    await waitFor(first.json().operation.id);
    assert.strictEqual((await clean(s, files.slice(2))).status, 409);
    assert.strictEqual(fs.readdirSync(path.join(root, 'keep')).length, 1);
  });

  test('files changed since the scan are skipped, and a changed copy is not the one kept', async () => {
    for (const n of [1, 2, 3]) write(root, `stale/${n}.bin`, Buffer.alloc(8000, 7), '2024-05-05');
    const s = await scan();
    const { files } = groupOf(s, '/stale/1.bin');
    const byName = (n) => files.find((f) => f.name === n);
    write(root, 'stale/1.bin', Buffer.alloc(8000, 9));

    assert.strictEqual((await clean(s, [byName('2.bin'), byName('3.bin')])).status, 409);
    const res = await clean(s, [byName('1.bin'), byName('2.bin')]);
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(res.json().skipped, 1);
    await waitFor(res.json().operation.id);
    assert.deepStrictEqual(fs.readdirSync(path.join(root, 'stale')).sort(), ['1.bin', '3.bin']);
  });
});
