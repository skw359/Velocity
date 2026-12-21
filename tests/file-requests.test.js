// File requests: visitors upload into a folder they can't see.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isolate, cleanup, startServer, Client, signup, addUser, userRoot, CHUNK_SIZE } = require('./support/harness');

const dataDir = isolate();
const shareStore = require('../server/stores/share-store');
const { sweepRequestPartials, PARTIAL_PREFIX } = require('../server/routes/file-requests');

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
  fs.mkdirSync(path.join(root, 'inbox'));
  fs.writeFileSync(path.join(root, 'inbox', 'secret.txt'), 'not for visitors');
  fs.writeFileSync(path.join(root, 'notes.txt'), 'a file');
});

after(async () => {
  await server.close();
  cleanup(dataDir);
});

const uploadId = () => crypto.randomBytes(16).toString('hex');

async function makeRequest(name = 'inbox', settings) {
  const res = await alice.post('/api/share', { form: { name, path: '/', drive: 'internal', kind: 'request' } });
  assert.strictEqual(res.status, 200, res.text);
  const { token } = res.json().share;
  if (settings) assert.strictEqual((await alice.put(`/api/share/${token}`, { json: settings })).status, 200);
  return token;
}

function sendChunk(client, token, { name, index, total, size, data, id, uploader }) {
  const headers = {
    'content-type': 'application/octet-stream',
    'x-file-name': encodeURIComponent(name),
    'x-chunk-index': String(index),
    'x-total-chunks': String(total),
    'x-total-file-size': String(size),
  };
  if (id !== undefined) headers['x-upload-id'] = id;
  if (uploader !== undefined) headers['x-uploader-name'] = encodeURIComponent(uploader);
  return client.post(`/api/public/share/${token}/upload-chunk`, { body: data, headers });
}

async function upload(client, token, { name, data, id = uploadId(), uploader }) {
  const total = Math.max(1, Math.ceil(data.length / CHUNK_SIZE));
  let res;
  for (let index = 0; index < total; index++) {
    const chunk = data.subarray(index * CHUNK_SIZE, Math.min(data.length, (index + 1) * CHUNK_SIZE));
    res = await sendChunk(client, token, { name, index, total, size: data.length, data: chunk, id, uploader });
    if (res.status !== 200) return res;
  }
  return res;
}

describe('creating', () => {
  test('a request is made for a folder only, once, and apart from its view link', async () => {
    const token = await makeRequest();
    assert.strictEqual(await makeRequest(), token);
    const view = (await alice.post('/api/share', { form: { name: 'inbox', path: '/', drive: 'internal' } })).json().share;
    assert.notStrictEqual(view.token, token);
    assert.strictEqual(view.type, 'folder');

    const found = (await alice.get('/api/share?name=inbox&path=/&drive=internal&kind=request')).json().share;
    assert.strictEqual(found.token, token);
    assert.strictEqual(found.type, 'request');
    assert.strictEqual(found.access, 'public');
    assert.deepStrictEqual(found.received, { files: 0, bytes: 0, lastAt: null });
    assert.strictEqual((await alice.get('/api/share?name=inbox&path=/&drive=internal')).json().share.token, view.token);

    const file = await alice.post('/api/share', { form: { name: 'notes.txt', path: '/', drive: 'internal', kind: 'request' } });
    assert.strictEqual(file.status, 400);
  });

  test('a message is for requests only, and has a length limit', async () => {
    const token = await makeRequest();
    const ok = await alice.put(`/api/share/${token}`, { json: { message: '  Send me the photos  ' } });
    assert.strictEqual(ok.json().share.message, 'Send me the photos');
    assert.strictEqual((await alice.put(`/api/share/${token}`, { json: { message: 'x'.repeat(501) } })).status, 400);
    const view = (await alice.post('/api/share', { form: { name: 'notes.txt', path: '/', drive: 'internal' } })).json().share;
    assert.strictEqual((await alice.put(`/api/share/${view.token}`, { json: { message: 'hi' } })).status, 400);
  });

  test("another account can't manage the request", async () => {
    const token = await makeRequest();
    assert.strictEqual((await bob.client.put(`/api/share/${token}`, { json: { access: 'restricted' } })).status, 404);
    assert.strictEqual((await bob.client.delete(`/api/share/${token}`)).status, 404);
  });
});

describe('visiting', () => {
  test('a visitor sees the folder name and message, never what is in it', async () => {
    const token = await makeRequest('inbox', { message: 'Wedding photos please' });
    const anon = new Client(server.base);
    const meta = (await anon.get(`/api/public/share/${token}`)).json();
    assert.deepStrictEqual(meta, { name: 'inbox', type: 'request', message: 'Wedding photos please', expiresAt: null });
    for (const url of [`/list`, `/raw?subpath=secret.txt`, `/download`, `/download?subpath=secret.txt`]) {
      const res = await anon.get(`/api/public/share/${token}${url}`);
      assert.strictEqual(res.status, 404, url);
      assert.doesNotMatch(res.text, /not for visitors|secret/);
    }
    // Not even the owner can browse through the request link.
    assert.strictEqual((await alice.get(`/api/public/share/${token}/list`)).status, 404);
  });

  test("a view link can't be uploaded into", async () => {
    const view = (await alice.post('/api/share', { form: { name: 'inbox', path: '/', drive: 'internal' } })).json().share;
    await alice.put(`/api/share/${view.token}`, { json: { access: 'public' } });
    const res = await upload(new Client(server.base), view.token, { name: 'sneaky.txt', data: Buffer.from('x') });
    assert.strictEqual(res.status, 404);
    assert.ok(!fs.existsSync(path.join(root, 'inbox', 'sneaky.txt')));
  });
});

describe('uploading', () => {
  test('a visitor uploads a multi-chunk file and the owner sees it counted', async () => {
    const token = await makeRequest();
    const data = crypto.randomBytes(CHUNK_SIZE + 123);
    const res = await upload(new Client(server.base), token, { name: 'big.bin', data });
    assert.strictEqual(res.status, 200, res.text);
    assert.deepStrictEqual(res.json(), { received: data.length, done: true });
    assert.ok(fs.readFileSync(path.join(root, 'inbox', 'big.bin')).equals(data));
    assert.ok(!fs.readdirSync(path.join(root, 'inbox')).some((n) => n.startsWith(PARTIAL_PREFIX)));
    const listed = (await alice.get('/api/shares')).json().shares.find((s) => s.token === token);
    assert.strictEqual(listed.received.files, 1);
    assert.strictEqual(listed.received.bytes, data.length);
    assert.ok(listed.received.lastAt);
    assert.strictEqual(listed.available, true);
  });

  test('an existing file is never replaced: the upload takes a free name', async () => {
    const token = await makeRequest();
    const res = await upload(new Client(server.base), token, { name: 'secret.txt', data: Buffer.from('from a visitor') });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(fs.readFileSync(path.join(root, 'inbox', 'secret.txt'), 'utf8'), 'not for visitors');
    assert.strictEqual(fs.readFileSync(path.join(root, 'inbox', 'secret-1.txt'), 'utf8'), 'from a visitor');
    assert.ok(!(await alice.get('/api/trash')).json().items.some((it) => it.name === 'secret.txt'));
  });

  test("a visitor's name becomes their folder, and names can't climb out or hide", async () => {
    const token = await makeRequest();
    const anon = new Client(server.base);
    assert.strictEqual((await upload(anon, token, { name: 'a.txt', data: Buffer.from('a'), uploader: '  Sam Lee ' })).status, 200);
    assert.strictEqual(fs.readFileSync(path.join(root, 'inbox', 'Sam Lee', 'a.txt'), 'utf8'), 'a');

    assert.strictEqual((await upload(anon, token, { name: '../../escape.txt', data: Buffer.from('e'), uploader: '..' })).status, 200);
    assert.ok(!fs.existsSync(path.join(root, 'escape.txt')));
    assert.strictEqual(fs.readFileSync(path.join(root, 'inbox', 'escape.txt'), 'utf8'), 'e');

    assert.strictEqual((await upload(anon, token, { name: '.hidden', data: Buffer.from('h'), uploader: '.dots' })).status, 200);
    assert.strictEqual(fs.readFileSync(path.join(root, 'inbox', 'dots', '_.hidden'), 'utf8'), 'h');
  });

  test('two visitors sending the same name at once keep both files intact', async () => {
    const token = await makeRequest();
    const one = crypto.randomBytes(CHUNK_SIZE + 10);
    const two = crypto.randomBytes(CHUNK_SIZE + 20);
    const [a, b] = [uploadId(), uploadId()];
    const send = (data, id, index) => sendChunk(new Client(server.base), token, {
      name: 'same.bin', index, total: 2, size: data.length, id,
      data: index === 0 ? data.subarray(0, CHUNK_SIZE) : data.subarray(CHUNK_SIZE),
    });
    assert.strictEqual((await send(one, a, 0)).status, 200);
    assert.strictEqual((await send(two, b, 0)).status, 200);
    assert.strictEqual((await send(one, a, 1)).status, 200);
    assert.strictEqual((await send(two, b, 1)).status, 200);
    const saved = ['same.bin', 'same-1.bin'].map((n) => fs.readFileSync(path.join(root, 'inbox', n)));
    assert.ok(saved.some((d) => d.equals(one)) && saved.some((d) => d.equals(two)));
  });

  test('a re-sent last chunk is acknowledged without saving the file twice', async () => {
    const token = await makeRequest();
    const data = crypto.randomBytes(100);
    const id = uploadId();
    const anon = new Client(server.base);
    assert.strictEqual((await upload(anon, token, { name: 'once.txt', data, id })).status, 200);
    const again = await upload(anon, token, { name: 'once.txt', data, id });
    assert.strictEqual(again.status, 200);
    assert.deepStrictEqual(again.json(), { received: data.length, done: true });
    assert.ok(!fs.existsSync(path.join(root, 'inbox', 'once-1.txt')));
  });

  test('a skipped chunk is refused with the offset to resume from', async () => {
    const token = await makeRequest();
    const data = crypto.randomBytes(2 * CHUNK_SIZE + 5);
    const id = uploadId();
    const anon = new Client(server.base);
    const chunk = (i) => data.subarray(i * CHUNK_SIZE, Math.min(data.length, (i + 1) * CHUNK_SIZE));
    assert.strictEqual((await sendChunk(anon, token, { name: 'gap.bin', index: 0, total: 3, size: data.length, data: chunk(0), id })).status, 200);
    const skipped = await sendChunk(anon, token, { name: 'gap.bin', index: 2, total: 3, size: data.length, data: chunk(2), id });
    assert.strictEqual(skipped.status, 409);
    assert.strictEqual(skipped.json().offset, CHUNK_SIZE);
    assert.strictEqual((await sendChunk(anon, token, { name: 'gap.bin', index: 1, total: 3, size: data.length, data: chunk(1), id })).status, 200);
    assert.strictEqual((await sendChunk(anon, token, { name: 'gap.bin', index: 2, total: 3, size: data.length, data: chunk(2), id })).status, 200);
    assert.ok(fs.readFileSync(path.join(root, 'inbox', 'gap.bin')).equals(data));
  });

  test('an upload without a well-formed id is refused', async () => {
    const token = await makeRequest();
    for (const id of [undefined, 'short', 'z'.repeat(32)]) {
      const res = await sendChunk(new Client(server.base), token, { name: 'x.txt', index: 0, total: 1, size: 1, data: Buffer.from('x'), id });
      assert.strictEqual(res.status, 400, String(id));
    }
  });
});

describe('access', () => {
  test('a paused request takes nothing, except from its owner', async () => {
    const token = await makeRequest('inbox', { access: 'restricted' });
    const anon = new Client(server.base);
    assert.deepStrictEqual((await anon.get(`/api/public/share/${token}`)).json(), { error: 'paused' });
    const res = await upload(anon, token, { name: 'paused.txt', data: Buffer.from('p') });
    assert.strictEqual(res.status, 403);
    assert.ok(!fs.existsSync(path.join(root, 'inbox', 'paused.txt')));
    assert.strictEqual((await upload(alice, token, { name: 'mine.txt', data: Buffer.from('m') })).status, 200);
    await alice.put(`/api/share/${token}`, { json: { access: 'public' } });
  });

  test('an expired request takes nothing', async () => {
    const token = await makeRequest();
    shareStore.update(token, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    const res = await upload(new Client(server.base), token, { name: 'late.txt', data: Buffer.from('l') });
    assert.strictEqual(res.status, 410);
    shareStore.update(token, { expiresAt: null });
  });

  test('a password-protected request takes files only after unlocking', async () => {
    const token = await makeRequest('inbox', { password: 'letmein' });
    const anon = new Client(server.base);
    assert.strictEqual((await upload(anon, token, { name: 'locked.txt', data: Buffer.from('l') })).status, 401);
    assert.strictEqual((await anon.post(`/api/public/share/${token}/unlock`, { json: { password: 'letmein' } })).status, 200);
    assert.strictEqual((await upload(anon, token, { name: 'locked.txt', data: Buffer.from('l') })).status, 200);
    await alice.put(`/api/share/${token}`, { json: { password: null } });
  });

  test('a request for a folder that is gone reports it', async () => {
    fs.mkdirSync(path.join(root, 'temporary'));
    const token = await makeRequest('temporary');
    fs.rmdirSync(path.join(root, 'temporary'));
    const anon = new Client(server.base);
    assert.deepStrictEqual((await anon.get(`/api/public/share/${token}`)).json(), { error: 'gone' });
    assert.strictEqual((await upload(anon, token, { name: 'x.txt', data: Buffer.from('x') })).status, 404);
    assert.ok(!fs.existsSync(path.join(root, 'temporary')));
  });
});

describe('cleanup', () => {
  test('unfinished uploads are swept once idle, and right away when the request is removed', async () => {
    fs.mkdirSync(path.join(root, 'drop'));
    const token = await makeRequest('drop');
    const anon = new Client(server.base);
    const data = crypto.randomBytes(CHUNK_SIZE + 1);
    const send = (name, uploader) => sendChunk(anon, token, {
      name, index: 0, total: 2, size: data.length, data: data.subarray(0, CHUNK_SIZE), id: uploadId(), uploader,
    });
    assert.strictEqual((await send('old.bin')).status, 200);
    assert.strictEqual((await send('new.bin', 'Kim')).status, 200);
    const partials = () => [
      ...fs.readdirSync(path.join(root, 'drop')),
      ...fs.readdirSync(path.join(root, 'drop', 'Kim')),
    ].filter((n) => n.startsWith(PARTIAL_PREFIX));
    assert.strictEqual(partials().length, 2);
    const listing = (await alice.get('/api/list?path=/drop&drive=internal')).json().map((e) => e.name);
    assert.deepStrictEqual(listing, ['Kim'], 'partial files are hidden from the owner');

    const oldPartial = fs.readdirSync(path.join(root, 'drop')).find((n) => n.startsWith(PARTIAL_PREFIX));
    const longAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(path.join(root, 'drop', oldPartial), longAgo, longAgo);
    assert.strictEqual(await sweepRequestPartials(), 1);
    assert.strictEqual(partials().length, 1);

    assert.strictEqual((await alice.delete(`/api/share/${token}`)).status, 200);
    for (let i = 0; i < 40 && partials().length; i++) await new Promise((r) => setTimeout(r, 25));
    assert.strictEqual(partials().length, 0);
    // A small body: the 404 comes back before a large one is read, and the client can still be writing it when the socket closes.
    const after = await sendChunk(anon, token, { name: 'after.bin', index: 0, total: 1, size: 1, data: Buffer.from('a'), id: uploadId() });
    assert.strictEqual(after.status, 404);
  });
});
