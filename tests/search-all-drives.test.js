const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { isolate, cleanup, startServer, Client, signup, addUser, uploadBuffer, userRoot, until } = require('./support/harness');

const dataDir = isolate({ VELOCITY_SEARCH_INDEX: 'on' });
const { startBackgroundWork, stopBackgroundWork } = require('../server/app');
const drives = require('../server/files/drives');
const index = require('../server/files/search-index');
const { LIMITS } = require('../server/files/search');

const driveAt = (id) => ({ id, path: path.join(dataDir, id), label: id });
const ONE = driveAt('one');
const TWO = driveAt('two');
const IDS = ['internal', 'one', 'two'];

let server;
let admin;
let user;
let root;
const realSearch = index.search;
const realPending = index.pending;

const ready = (id, drive) => until(`the index of ${drive}`, () => realSearch(id, drive, 'zzz', 1));
const allRead = (drive) => until('file contents', async () => {
  await realSearch(user.id, drive, 'zzz', 1);
  return (await realPending(user.id, drive, null)).files.length === 0;
});
const write = (dir, name, text = '') => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};
const age = (file, minutes) => {
  const when = new Date(Date.now() - minutes * 60000);
  fs.utimesSync(file, when, when);
};

before(async () => {
  fs.mkdirSync(ONE.path);
  fs.mkdirSync(TWO.path);
  write(ONE.path, 'same/notes.txt', 'the walrus on one');
  write(TWO.path, 'same/notes.txt', 'the walrus on two');
  write(TWO.path, 'walrus.jpg');
  write(ONE.path, 'my walrus.jpg');
  for (let i = 0; i < LIMITS.results + 20; i++) write(ONE.path, `crowd/a-lemur-${i}.dat`);
  write(TWO.path, 'lemur.png');
  age(path.join(TWO.path, 'lemur.png'), 60 * 24);
  drives.useFixedDrives([ONE, TWO]);
  server = await startServer();
  admin = new Client(server.base);
  user = await signup(admin, 'everywhere');
  root = userRoot(dataDir, user.id);
  write(root, 'same/notes.txt', 'the walrus at home');
  startBackgroundWork();
  for (const id of IDS) await ready(user.id, id);
  for (const id of IDS) await allRead(id);
});

afterEach(() => {
  index.search = realSearch;
  index.pending = realPending;
});

after(async () => {
  await stopBackgroundWork();
  await server.close();
  drives.useFixedDrives(null);
  cleanup(dataDir);
});

let nextId = 1;
async function searchAll(query, { client = admin, drive = 'internal', allDrives = true, onResults = () => {} } = {}) {
  const ws = new WebSocket(server.base.replace('http', 'ws'), { headers: { cookie: client.cookieHeader(), origin: server.base } });
  const id = nextId++;
  try {
    return await new Promise((resolve, reject) => {
      const results = [];
      const timer = setTimeout(() => reject(new Error('search did not complete')), 30000);
      ws.once('error', reject);
      ws.once('open', () => ws.send(JSON.stringify({ type: 'start_search', id, query, drive, allDrives })));
      ws.on('message', (data) => {
        const message = JSON.parse(data);
        if (message.type === 'search_results') {
          results.push(...message.data);
          onResults(message.data);
          return;
        }
        clearTimeout(timer);
        resolve({ results, done: message });
      });
    });
  } finally {
    ws.close();
  }
}

const at = (r) => `${r.drive}:${path.posix.join(r.path, r.name)}`;
const found = async (query, options) => (await searchAll(query, options)).results.map(at).sort();
const WALRUSES = ['internal:/same/notes.txt', 'one:/my walrus.jpg', 'one:/same/notes.txt', 'two:/same/notes.txt', 'two:/walrus.jpg'];

test('one search covers every drive, each result with the drive it is on', async () => {
  assert.deepStrictEqual(await found('walrus'), WALRUSES);
  assert.deepStrictEqual(await found('walrus', { drive: 'two' }), WALRUSES);
  const { results } = await searchAll('walrus at home');
  assert.deepStrictEqual(results.map(at), ['internal:/same/notes.txt']);
  assert.strictEqual(results[0].mtime, fs.statSync(path.join(root, 'same', 'notes.txt')).mtime.toISOString());
});

test('without it a search stays on its own drive', async () => {
  assert.deepStrictEqual(await found('walrus', { allDrives: false }), ['internal:/same/notes.txt']);
  assert.deepStrictEqual(await found('walrus', { allDrives: false, drive: 'two' }), ['two:/same/notes.txt', 'two:/walrus.jpg']);
  assert.deepStrictEqual(await found('walrus', { allDrives: 'yes' }), ['internal:/same/notes.txt']);
});

test('the best matches of all drives come first', async () => {
  const names = (await searchAll('walrus')).results.map((r) => r.name);
  assert.deepStrictEqual(names, ['walrus.jpg', 'my walrus.jpg', 'notes.txt', 'notes.txt', 'notes.txt']);
});

test('a drive full of matches does not crowd out a better one elsewhere', async () => {
  const { results, done } = await searchAll('lemur', { drive: 'one' });
  assert.strictEqual(results.length, LIMITS.results);
  assert.strictEqual(done.truncated, true);
  assert.ok(results.some((r) => at(r) === 'two:/lemur.png'));
});

test('accounts reach only the drives they may read', async () => {
  const shut = await addUser(admin, server.base, 'noexternal', { externalDrives: 'none' });
  const reader = await addUser(admin, server.base, 'readsonly', { externalDrives: 'ro' });
  assert.deepStrictEqual(await found('walrus', { client: shut.client }), []);
  assert.deepStrictEqual(await found('walrus', { client: shut.client, drive: 'one' }), []);
  // Never another account's internal files.
  assert.deepStrictEqual(await found('walrus', { client: reader.client }), WALRUSES.slice(1));
});

test('moves between drives, edits and deletes show at once', async () => {
  const put = async (name, text, drive) => {
    const res = await uploadBuffer(admin, { name, relPath: name, data: Buffer.from(text), dir: '/', drive });
    assert.strictEqual(res.status, 200, res.text);
  };
  const post = async (url, form) => {
    const res = await admin.post(url, { form });
    assert.ok(res.status < 300, `${url}: ${res.status} ${res.text}`);
  };
  await put('gecko.txt', 'sticky', 'internal');
  assert.deepStrictEqual(await found('gecko'), ['internal:/gecko.txt']);
  const op = await admin.post('/api/operations', {
    json: { type: 'move', destDrive: 'two', destPath: '/', wait: 1000, items: [{ name: 'gecko.txt', sourceDrive: 'internal', sourcePath: '/' }] },
  });
  assert.strictEqual(op.json().status, 'completed', op.text);
  assert.deepStrictEqual(await found('gecko'), ['two:/gecko.txt']);
  await post('/api/rename', { oldName: 'gecko.txt', newName: 'newt.txt', path: '/', drive: 'two' });
  assert.deepStrictEqual(await found('gecko'), []);
  assert.deepStrictEqual(await found('sticky'), ['two:/newt.txt']);
  await post('/api/delete', { name: 'newt.txt', path: '/', drive: 'two' });
  assert.deepStrictEqual(await found('sticky'), []);
});

test('one delete of a path that two drives share takes only the chosen ones', async () => {
  for (const dir of [root, ONE.path, TWO.path]) write(dir, 'twin/ibis.txt', 'wading');
  for (const id of IDS) assert.strictEqual((await admin.get(`/api/list?path=/twin&drive=${id}`)).status, 200);
  const at3 = IDS.map((id) => `${id}:/twin/ibis.txt`);
  await until('the new files', async () => (await found('ibis')).join() === at3.join());
  const op = await admin.post('/api/operations', {
    json: { type: 'delete', wait: 1000, items: ['one', 'two'].map((sourceDrive) => ({ name: 'ibis.txt', sourceDrive, sourcePath: '/twin' })) },
  });
  assert.strictEqual(op.json().status, 'completed', op.text);
  assert.deepStrictEqual(await found('ibis'), ['internal:/twin/ibis.txt']);
});

test('drives whose index is not ready are read from the disk alongside the rest', async () => {
  index.search = async (userId, drive, ...rest) => (drive === 'one' ? null : realSearch(userId, drive, ...rest));
  assert.deepStrictEqual(await found('walrus'), WALRUSES);
  index.search = async () => null;
  assert.deepStrictEqual(await found('walrus'), WALRUSES);
  assert.strictEqual((await searchAll('lemur')).results.length, LIMITS.results);
});

test('a drive that is slow to answer does not hold up the others', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  index.search = async (userId, drive, ...rest) => {
    if (drive === 'one') await held;
    return realSearch(userId, drive, ...rest);
  };
  const early = [];
  const { results } = await searchAll('walrus', {
    onResults: (list) => {
      if (list.some((r) => r.drive === 'one')) return;
      early.push(...list.map(at));
      if (early.length === 3) release();
    },
  });
  assert.strictEqual(early.length, 3);
  assert.deepStrictEqual(results.map(at).sort(), WALRUSES);
});

test('a drive that fails is named, and the rest is still searched', async () => {
  index.search = async (userId, drive, ...rest) => {
    if (drive === 'one') throw new Error('unreadable');
    return realSearch(userId, drive, ...rest);
  };
  const { results, done } = await searchAll('walrus');
  assert.deepStrictEqual(results.map(at).sort(), WALRUSES.filter((r) => !r.startsWith('one:')));
  assert.strictEqual(done.type, 'search_complete');
  assert.deepStrictEqual(done.failed, ['one']);

  index.search = async () => { throw new Error('unreadable'); };
  assert.strictEqual((await searchAll('walrus')).done.type, 'search_error');
});

test('an unplugged drive drops out and comes back', async () => {
  const away = `${ONE.path}-away`;
  await until('unplugging', () => {
    try { fs.renameSync(ONE.path, away); return true; } catch { return false; }
  });
  const without = WALRUSES.filter((r) => !r.startsWith('one:'));
  // First while it is still listed as connected, as it is until drives are next looked for.
  assert.deepStrictEqual(await found('walrus'), without);
  drives.useFixedDrives([TWO]);
  assert.deepStrictEqual(await found('walrus'), without);
  fs.renameSync(away, ONE.path);
  drives.useFixedDrives([ONE, TWO]);
  assert.deepStrictEqual(await found('walrus'), WALRUSES);
});
