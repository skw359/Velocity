const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const {
  isolate, cleanup, startServer, Client, signup, addUser, uploadBuffer, userRoot, linkDir, until,
} = require('./support/harness');

const dataDir = isolate({ VELOCITY_SEARCH_INDEX: 'on' });
const { startBackgroundWork, stopBackgroundWork } = require('../server/app');
const drives = require('../server/files/drives');
const index = require('../server/files/search-index');
const { openDatabase } = require('../server/stores/open-db');

const WINDOWS = process.platform === 'win32';
const DB = path.join(dataDir, 'search.db');
const extDrive = path.join(dataDir, 'ext');
const EXT = { id: 'ext1', path: extDrive, label: 'Test Disk' };

let server;
let client;
let user;
let root;
let socket;

const ready = (id = user.id, drive = 'internal') => until(`the index of ${drive}`, () => index.search(id, drive, 'zzz', 1));
const allRead = (id = user.id, drive = 'internal') => until('file contents', async () => {
  await index.search(id, drive, 'zzz', 1); // waits for what has been reported
  const page = await index.pending(id, drive, null);
  return page && page.files.length === 0;
});

before(async () => {
  fs.mkdirSync(extDrive);
  fs.writeFileSync(path.join(extDrive, 'shared-walrus.txt'), 'tusks');
  drives.useFixedDrives([EXT]);
  server = await startServer();
  client = new Client(server.base);
  user = await signup(client, 'indexer');
  root = userRoot(dataDir, user.id);
  fs.mkdirSync(root, { recursive: true });
  startBackgroundWork();
  await ready();
  await ready(user.id, 'ext1');
  socket = await connect(client);
});

after(async () => {
  socket.close();
  await stopBackgroundWork();
  await server.close();
  drives.useFixedDrives(null);
  cleanup(dataDir);
});

// Windows refuses while a scan has the folder open.
const moveDir = (from, to) => until(`moving ${from}`, () => {
  try { fs.renameSync(from, to); return true; } catch { return false; }
});

// Every test works in a folder of its own.
let dir;
beforeEach(async () => {
  dir = `t${crypto.randomBytes(4).toString('hex')}`;
  assert.strictEqual((await client.post('/api/create-folder', { form: { folder: dir, path: '/', drive: 'internal' } })).status, 201);
});

function connect(c) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(server.base.replace('http', 'ws'), { headers: { cookie: c.cookieHeader(), origin: server.base } });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

let nextId = 1;
function searchWith(ws, query, drive = 'internal') {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const results = [];
    const timer = setTimeout(() => reject(new Error('search did not complete')), 30000);
    const onMessage = (data) => {
      const message = JSON.parse(data);
      if (message.id !== id) return;
      if (message.type === 'search_results') results.push(...message.data);
      else {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve({ results, done: message });
      }
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify({ type: 'start_search', id, query, drive }));
  });
}

const at = (r) => path.posix.join(r.path, r.name);
const find = async (query, drive) => (await searchWith(socket, query, drive)).results.map(at).sort();
// What the index itself says, before the server drops results that are gone from the disk.
const indexed = async (query, drive = 'internal', id = user.id) => (await index.search(id, drive, query, 500)).hits.map(at).sort();

const upload = async (name, text, where = `/${dir}`, drive = 'internal') => {
  const res = await uploadBuffer(client, { name: name.split('/').pop(), relPath: name, data: Buffer.from(text), dir: where, drive });
  assert.strictEqual(res.status, 200, res.text);
};
const post = async (url, form) => {
  const res = await client.post(url, { form });
  assert.ok(res.status < 300, `${url}: ${res.status} ${res.text}`);
};
const move = (name, from, to, extra = {}) => post('/api/transfer', { name, sourcePath: from, destPath: to, mode: 'move', ...extra });

test('an upload is found by name and by contents at once, new folders included', async () => {
  await upload('trip/italy/gelato.txt', 'pistachio and stracciatella');
  assert.deepStrictEqual(await find('gelato'), [`/${dir}/trip/italy/gelato.txt`]);
  assert.deepStrictEqual(await find('stracciatella'), [`/${dir}/trip/italy/gelato.txt`]);
  assert.deepStrictEqual(await indexed('italy'), [`/${dir}/trip/italy`]);
});

test('create, rename, edit, duplicate and delete show at once', async () => {
  await post('/api/create-file', { filename: 'draft-okapi.txt', path: `/${dir}`, drive: 'internal' });
  assert.deepStrictEqual(await indexed('okapi'), [`/${dir}/draft-okapi.txt`]);

  await post('/api/rename', { oldName: 'draft-okapi.txt', newName: 'final-quokka.txt', path: `/${dir}`, drive: 'internal' });
  assert.deepStrictEqual(await indexed('okapi'), []);
  assert.deepStrictEqual(await indexed('quokka'), [`/${dir}/final-quokka.txt`]);

  const save = (content) => client.post('/api/save-file', { json: { name: 'final-quokka.txt', path: `/${dir}`, drive: 'internal', content } });
  assert.strictEqual((await save('the first tangelo')).status, 200);
  assert.deepStrictEqual(await find('tangelo'), [`/${dir}/final-quokka.txt`]);
  assert.strictEqual((await save('now a rambutan')).status, 200);
  assert.deepStrictEqual(await find('tangelo'), [], 'the text it no longer has');
  assert.deepStrictEqual(await find('rambutan'), [`/${dir}/final-quokka.txt`]);

  await post('/api/copy', { name: 'final-quokka.txt', path: `/${dir}`, drive: 'internal' });
  assert.deepStrictEqual(await find('rambutan'), [`/${dir}/final-quokka (copy).txt`, `/${dir}/final-quokka.txt`]);

  await post('/api/delete', { name: 'final-quokka.txt', path: `/${dir}`, drive: 'internal' });
  assert.deepStrictEqual(await indexed('quokka'), [`/${dir}/final-quokka (copy).txt`]);
  assert.deepStrictEqual(await find('rambutan'), [`/${dir}/final-quokka (copy).txt`]);
});

test('moving a folder carries everything in it, with the text already read', async () => {
  await upload('albums/2024/notes.txt', 'a wild capybara');
  await upload('albums-other/keep.txt', 'a tame capybara');
  await allRead();
  await post('/api/create-folder', { folder: 'archive', path: `/${dir}`, drive: 'internal' });
  await move('albums', `/${dir}`, `/${dir}/archive`);
  assert.deepStrictEqual(await indexed('capybara'), [`/${dir}/albums-other/keep.txt`, `/${dir}/archive/albums/2024/notes.txt`]);
  assert.deepStrictEqual((await index.pending(user.id, 'internal', null)).files, [], 'nothing is read again');
  assert.deepStrictEqual(await indexed('2024'), [`/${dir}/archive/albums/2024`]);

  await post('/api/rename', { oldName: 'archive', newName: 'vault 😀', path: `/${dir}`, drive: 'internal' });
  // A scan of the renamed folder that is still running would miss what moves out of it, and drop its text.
  assert.deepStrictEqual(await indexed('vault'), [`/${dir}/vault 😀`]);
  await move('albums', `/${dir}/vault 😀`, '/');
  assert.deepStrictEqual(await indexed('wild capybara'), ['/albums/2024/notes.txt']);
  await post('/api/delete', { name: 'albums', path: '/', drive: 'internal' });
  assert.deepStrictEqual(await indexed('capybara'), [`/${dir}/albums-other/keep.txt`]);
});

test('a move that replaces a folder forgets what the old one held', async () => {
  await upload('new/box/inside-numbat.txt', 'x');
  await upload('old/box/inside-bilby.txt', 'x');
  await move('box', `/${dir}/new`, `/${dir}/old`, { conflict: 'replace' });
  assert.deepStrictEqual(await indexed('inside-numbat'), [`/${dir}/old/box/inside-numbat.txt`]);
  assert.deepStrictEqual(await indexed('inside-bilby'), []);
});

test('moves between drives and trash restores keep up', async () => {
  await upload('traveller-dugong.txt', 'seagrass');
  await move('traveller-dugong.txt', `/${dir}`, '/', { destDrive: 'ext1' });
  assert.deepStrictEqual(await indexed('dugong'), []);
  assert.deepStrictEqual(await find('seagrass', 'ext1'), ['/traveller-dugong.txt']);

  await post('/api/delete', { name: 'traveller-dugong.txt', path: '/', drive: 'ext1' });
  assert.deepStrictEqual(await indexed('dugong', 'ext1'), []);
  const item = (await client.get('/api/trash')).json().items.find((i) => i.name === 'traveller-dugong.txt');
  assert.ok((await client.post(`/api/trash/${item.id}/restore`)).status < 300);
  assert.deepStrictEqual(await find('seagrass', 'ext1'), ['/traveller-dugong.txt']);
  await post('/api/delete', { name: 'traveller-dugong.txt', path: '/', drive: 'ext1' });
});

test('extracting an archive shows its files and no working folder', async () => {
  await upload('pack/zorilla.txt', 'striped polecat');
  await post('/api/compress', { name: 'pack', type: 'folder', path: `/${dir}`, drive: 'internal' });
  await post('/api/delete', { name: 'pack', path: `/${dir}`, drive: 'internal' });
  await post('/api/extract', { filename: 'pack.tar.gz', name: 'pack.tar.gz', path: `/${dir}`, drive: 'internal' });
  assert.deepStrictEqual(await find('zorilla'), [`/${dir}/pack/zorilla.txt`]);
  await until('the working folder to go', async () => !(await indexed('partial')).length);
});

test('WebDAV writes, renames and deletes show at once', async () => {
  const { secret } = (await client.post('/api/account/app-passwords', { json: { name: 'dav', currentPassword: 'password123' } })).json();
  const headers = { authorization: `Basic ${Buffer.from(`indexer:${secret}`).toString('base64')}`, cookie: '' };
  const listing = await client.request('PROPFIND', '/dav/', { headers: { ...headers, depth: '1' } });
  const base = /<D:href>(\/dav\/[^<]*Internal[^<]*)<\/D:href>/i.exec(listing.text)[1].replace(/\/$/, '');
  const dav = async (method, name, extra = {}, body) => {
    const res = await client.request(method, `${base}/${dir}/${name}`, { headers: { ...headers, ...extra }, body });
    assert.ok(res.status < 300, `${method} ${name}: ${res.status} ${res.text}`);
  };
  await dav('PUT', 'Tapir.txt', {}, Buffer.from('malayan'));
  assert.deepStrictEqual(await find('malayan'), [`/${dir}/Tapir.txt`]);
  // Only the case changes: the same file on Windows.
  await dav('MOVE', 'Tapir.txt', { destination: `${server.base}${base}/${dir}/TAPIR.txt` });
  assert.deepStrictEqual(await indexed('tapir'), [`/${dir}/TAPIR.txt`]);
  await dav('DELETE', 'TAPIR.txt');
  assert.deepStrictEqual(await indexed('tapir'), []);
});

test('names that start with the query come first, then names, then contents, newest first', async () => {
  await upload('a-lemur.txt', 'x');
  await upload('lemur-old.txt', 'x');
  await upload('lemur-new.txt', 'x');
  await upload('zoo.txt', 'one lemur');
  const old = new Date(2020, 0, 1);
  fs.utimesSync(path.join(root, dir, 'lemur-old.txt'), old, old);
  require('../server/files/changes').changed(path.join(root, dir, 'lemur-old.txt'));
  await allRead();
  const { results } = await searchWith(socket, 'LEMUR');
  assert.deepStrictEqual(results.map((r) => r.name), ['lemur-new.txt', 'lemur-old.txt', 'a-lemur.txt', 'zoo.txt']);
});

test('short, quoted, accented and wildcard queries are taken literally', async () => {
  await upload('caf\u00e9 "menu".txt', '100% off_now* (today) AND NOT "never"');
  await upload('q7.txt', 'x');
  await allRead();
  const menu = `/${dir}/caf\u00e9 _menu_.txt`;
  for (const query of ['CAF\u00c9', 'cafe\u0301', '100% off', 'off_now*', 'AND NOT "never"', '"never"', '(today)']) {
    assert.deepStrictEqual(await find(query), [menu], query);
  }
  assert.deepStrictEqual(await find('100_ off'), []);
  assert.deepStrictEqual(await find('q7'), [`/${dir}/q7.txt`]);
  assert.deepStrictEqual(await find('cafe'), []);
});

test('a match across two stored pieces of a long file is found', async () => {
  const filler = 'x'.repeat(128 * 1024 - 4);
  await upload('long.txt', `${filler}mongoose${filler}`);
  await allRead();
  assert.deepStrictEqual(await indexed('mongoose'), [`/${dir}/long.txt`]);
});

test("accounts never see each other's files, and a deleted account leaves nothing", async () => {
  const other = await addUser(client, server.base, 'neighbour');
  await uploadBuffer(other.client, { name: 'private-axolotl.txt', data: Buffer.from('salamander') });
  await ready(other.user.id);
  assert.deepStrictEqual(await indexed('axolotl', 'internal', other.user.id), ['/private-axolotl.txt']);
  assert.deepStrictEqual(await find('axolotl'), []);
  assert.deepStrictEqual(await find('salamander'), []);

  const locked = await addUser(client, server.base, 'nodrives', { externalDrives: 'none' });
  const ws = await connect(locked.client);
  assert.deepStrictEqual((await searchWith(ws, 'walrus', 'ext1')).results, []);
  ws.close();
  assert.deepStrictEqual(await find('walrus', 'ext1'), ['/shared-walrus.txt']);

  await client.delete(`/api/admin/users/${other.user.id}?deleteFiles=1`);
  await until('the rows to go', () => {
    const db = openDatabase(DB, { readonly: true });
    try {
      return !db.prepare("SELECT 1 AS x FROM scopes WHERE key = ?").get(`internal:${other.user.id}`)
        && !db.prepare("SELECT 1 AS x FROM entries WHERE name = 'private-axolotl.txt'").get();
    } finally { db.close(); }
  });
});

test('links are found by name but never followed', async () => {
  const outside = path.join(dataDir, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'hidden-pangolin.txt'), 'scales');
  linkDir(outside, path.join(root, dir, 'link-to-outside'));
  assert.strictEqual((await client.get(`/api/list?path=/${dir}&drive=internal`)).status, 200);
  await until('the link', async () => (await indexed('link-to-outside')).length === 1);
  require('../server/files/changes').changed(path.join(root, dir, 'link-to-outside', 'hidden-pangolin.txt'));
  assert.deepStrictEqual(await find('pangolin'), []);
});

test('files changed outside Velocity: opening the folder is enough, and gone ones never show', async () => {
  await upload('stays-ocelot.txt', 'x', '/', 'ext1');
  fs.unlinkSync(path.join(extDrive, 'stays-ocelot.txt'));
  assert.deepStrictEqual(await find('ocelot', 'ext1'), []);
  fs.mkdirSync(path.join(extDrive, 'dropped-in', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(extDrive, 'dropped-in', 'deep', 'serval.txt'), 'x');
  await client.get('/api/list?path=/&drive=ext1');
  await until('the new files', async () => (await indexed('serval', 'ext1')).length === 1);
});

test('on Windows, changes made outside Velocity show without opening anything', { skip: !WINDOWS }, async () => {
  const file = path.join(root, dir, 'outsider-fossa.txt');
  fs.writeFileSync(file, 'x');
  await until('the new file', async () => (await indexed('outsider-fossa')).length === 1);
  fs.renameSync(file, path.join(root, dir, 'outsider-genet.txt'));
  await until('the rename', async () => (await indexed('outsider-genet')).length === 1 && !(await indexed('outsider-fossa')).length);
  fs.rmSync(path.join(root, dir, 'outsider-genet.txt'));
  await until('the removal', async () => !(await indexed('outsider-genet')).length);
});

test('many changes at once all land', async () => {
  await Promise.all(Array.from({ length: 60 }, (_, i) => upload(`burst/kea-${i}.txt`, `parrot ${i}`)));
  assert.strictEqual((await find('kea-')).length, 60);
  await Promise.all(Array.from({ length: 30 }, (_, i) => post('/api/delete', { name: `kea-${i}.txt`, path: `/${dir}/burst`, drive: 'internal' })));
  assert.strictEqual((await indexed('kea-')).length, 30);
});

test('an unplugged drive keeps its index, and is checked when it returns', async () => {
  await upload('resident-manul.txt', 'pallas', '/', 'ext1');
  assert.deepStrictEqual(await indexed('manul', 'ext1'), ['/resident-manul.txt']);
  const away = path.join(dataDir, 'ext-away');
  drives.useFixedDrives([]);
  await moveDir(extDrive, away);
  assert.deepStrictEqual(await find('manul', 'ext1'), []);
  // Still listed, but only its empty mount point is left.
  fs.mkdirSync(extDrive);
  drives.useFixedDrives([EXT]);
  await until('the search', async () => (await find('manul', 'ext1')).length === 0);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const db = openDatabase(DB, { readonly: true });
  assert.ok(db.prepare("SELECT 1 AS x FROM entries WHERE name = 'resident-manul.txt'").get());
  db.close();

  drives.useFixedDrives([]);
  await until('the empty folder to go', () => { try { fs.rmdirSync(extDrive); return true; } catch { return false; } });
  fs.writeFileSync(path.join(away, 'added-caracal.txt'), 'x');
  await moveDir(away, extDrive);
  drives.useFixedDrives([EXT]);
  await ready(user.id, 'ext1');
  await until('the check', async () => (await indexed('caracal', 'ext1')).length === 1);
  assert.deepStrictEqual(await indexed('manul', 'ext1'), ['/resident-manul.txt']);
});

test('changes made while the server was off are found after a restart', async () => {
  await upload('before-kudu.txt', 'x');
  await stopBackgroundWork();
  fs.renameSync(path.join(root, dir, 'before-kudu.txt'), path.join(root, dir, 'after-eland.txt'));
  assert.deepStrictEqual(await find('eland'), [`/${dir}/after-eland.txt`], 'searched on disk meanwhile');
  startBackgroundWork();
  await ready();
  await until('the check', async () => (await indexed('eland')).length === 1);
  assert.deepStrictEqual(await indexed('kudu'), []);
});

test('a damaged or outdated index is rebuilt', async () => {
  await upload('sturdy-wombat.txt', 'burrow');
  for (const damage of [
    () => fs.writeFileSync(DB, crypto.randomBytes(8192)),
    () => { const db = openDatabase(DB); db.exec('PRAGMA user_version = 99'); db.close(); },
  ]) {
    await stopBackgroundWork();
    for (const suffix of ['-wal', '-shm']) fs.rmSync(DB + suffix, { force: true });
    damage();
    startBackgroundWork();
    assert.deepStrictEqual(await find('wombat'), [`/${dir}/sturdy-wombat.txt`]);
    await ready();
    await allRead();
    assert.deepStrictEqual(await indexed('burrow'), [`/${dir}/sturdy-wombat.txt`]);
  }
});
