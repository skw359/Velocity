// Profile pictures: re-encoded on upload, private to their account, gone with it.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { isolate, cleanup, startServer, Client, signup, addUser } = require('./support/harness');

const dataDir = isolate();

let server;
let alice;
let bob;

before(async () => {
  server = await startServer();
  alice = new Client(server.base);
  await signup(alice, 'alice');
  bob = await addUser(alice, server.base, 'bob');
});

after(async () => {
  await server.close();
  cleanup(dataDir);
});

const png = (width, height) => sharp({ create: { width, height, channels: 3, background: '#3366cc' } }).png().toBuffer();
const upload = (client, body, type = 'image/png') => client.put('/api/account/avatar', { body, headers: { 'content-type': type } });
const me = async (client) => (await client.get('/api/auth-status')).json().user;

describe('profile pictures', () => {
  test('an upload is stored as a 256px square WebP and versions the account', async () => {
    const res = await upload(alice, await png(800, 400));
    assert.strictEqual(res.status, 200, res.text);
    const { avatarAt } = res.json().account;
    assert.ok(avatarAt);
    assert.strictEqual((await me(alice)).avatarAt, avatarAt);

    const got = await alice.get(`/api/account/avatar?v=${encodeURIComponent(avatarAt)}`);
    assert.strictEqual(got.status, 200);
    assert.match(got.headers['content-type'], /image\/webp/);
    const meta = await sharp(got.buffer).metadata();
    assert.deepStrictEqual([meta.format, meta.width, meta.height], ['webp', 256, 256]);
  });

  test('anything that is not a supported raster image is refused', async () => {
    const before = (await me(alice)).avatarAt;
    assert.strictEqual((await upload(alice, Buffer.from('not an image'), 'image/png')).status, 400);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    assert.strictEqual((await upload(alice, svg, 'image/svg+xml')).status, 400);
    assert.strictEqual((await upload(alice, Buffer.alloc(0))).status, 400);
    assert.strictEqual((await me(alice)).avatarAt, before);
  });

  test('pictures over 10 MB are refused', async () => {
    const res = await upload(alice, Buffer.alloc(10 * 1024 * 1024 + 1));
    assert.strictEqual(res.status, 413);
    assert.strictEqual(res.json().error, 'too_large');
  });

  test('another account has none until it uploads its own', async () => {
    assert.strictEqual((await me(bob.client)).avatarAt, null);
    assert.strictEqual((await bob.client.get('/api/account/avatar')).status, 404);
  });

  test('removing the picture clears it', async () => {
    const res = await alice.delete('/api/account/avatar');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json().account.avatarAt, null);
    assert.strictEqual((await alice.get('/api/account/avatar')).status, 404);
  });

  test('deleting an account deletes its picture', async () => {
    assert.strictEqual((await upload(bob.client, await png(64, 64))).status, 200);
    const file = path.join(dataDir, 'avatars', `${bob.user.id}.webp`);
    assert.ok(fs.existsSync(file));
    assert.strictEqual((await alice.delete(`/api/admin/users/${bob.user.id}`)).status, 200);
    assert.ok(!fs.existsSync(file));
  });
});
