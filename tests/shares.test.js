// Share link expiry, passwords, and the owner's list of links.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { isolate, cleanup, startServer, Client, signup, addUser, userRoot } = require('./support/harness');

const dataDir = isolate();
const shareStore = require('../server/stores/share-store');

let server;
let alice;
let aliceUser;
let bob;

before(async () => {
  server = await startServer();
  alice = new Client(server.base);
  aliceUser = await signup(alice, 'alice');
  bob = await addUser(alice, server.base, 'bob');
  const root = userRoot(dataDir, aliceUser.id);
  fs.mkdirSync(path.join(root, 'album'));
  fs.writeFileSync(path.join(root, 'album', 'photo.txt'), 'a photo');
  fs.writeFileSync(path.join(root, 'notes.txt'), 'some notes');
  fs.writeFileSync(path.join(root, 'doomed.txt'), 'about to go');
});

after(async () => {
  await server.close();
  cleanup(dataDir);
});

async function share(name, settings = { access: 'public' }) {
  const { token } = (await alice.post('/api/share', { form: { name, path: '/', drive: 'internal' } })).json().share;
  const res = await alice.put(`/api/share/${token}`, { json: settings });
  assert.strictEqual(res.status, 200, res.text);
  return token;
}

const publicUrls = (token) => [
  `/api/public/share/${token}`,
  `/api/public/share/${token}/list`,
  `/api/public/share/${token}/raw?subpath=photo.txt`,
  `/api/public/share/${token}/download`,
];

describe('expiry', () => {
  test('a link with a future expiry opens and reports when it ends', async () => {
    const expiresAt = new Date(Date.now() + 86400000).toISOString();
    const token = await share('album', { access: 'public', expiresAt });
    const meta = (await new Client(server.base).get(`/api/public/share/${token}`)).json();
    assert.strictEqual(meta.expiresAt, expiresAt);
  });

  test('an expired link opens for nobody, its owner included', async () => {
    const token = await share('album', { access: 'public' });
    shareStore.update(token, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    for (const client of [new Client(server.base), alice]) {
      for (const url of publicUrls(token)) {
        const res = await client.get(url);
        assert.strictEqual(res.status, 410, url);
        assert.doesNotMatch(res.text, /a photo/);
      }
    }
    const listed = (await alice.get('/api/shares')).json().shares.find((s) => s.token === token);
    assert.strictEqual(listed.expired, true);
    await alice.put(`/api/share/${token}`, { json: { expiresAt: null } });
    assert.strictEqual((await new Client(server.base).get(`/api/public/share/${token}`)).status, 200);
  });

  test('expiry dates in the past, unparseable, or decades away are refused', async () => {
    const token = await share('notes.txt');
    for (const expiresAt of [new Date(Date.now() - 60000).toISOString(), 'next tuesday', 12345, '2999-01-01T00:00:00Z']) {
      const res = await alice.put(`/api/share/${token}`, { json: { expiresAt } });
      assert.strictEqual(res.status, 400, String(expiresAt));
    }
    assert.strictEqual((await alice.put(`/api/share/${token}`, { json: { access: 'everyone' } })).status, 400);
  });
});

describe('passwords', () => {
  let token;
  before(async () => {
    token = await share('album', { access: 'public', expiresAt: null, password: 'open sesame' });
  });

  test('without the password a visitor learns nothing', async () => {
    const anon = new Client(server.base);
    for (const url of publicUrls(token)) {
      const res = await anon.get(url);
      assert.strictEqual(res.status, 401, url);
      assert.deepStrictEqual(res.json(), { error: 'password_required' });
    }
  });

  test('the owner never needs it', async () => {
    assert.strictEqual((await alice.get(`/api/public/share/${token}/raw?subpath=photo.txt`)).text, 'a photo');
  });

  test('a wrong password is refused, the right one opens the link', async () => {
    const anon = new Client(server.base);
    const wrong = await anon.post(`/api/public/share/${token}/unlock`, { json: { password: 'open sesam' } });
    assert.strictEqual(wrong.status, 401);
    assert.strictEqual((await anon.get(`/api/public/share/${token}`)).status, 401);

    const right = await anon.post(`/api/public/share/${token}/unlock`, { json: { password: 'open sesame' } });
    assert.strictEqual(right.status, 200);
    assert.match(String(right.headers['set-cookie']), new RegExp(`Path=/api/public/share/${token};.*HttpOnly`, 'i'));
    assert.strictEqual((await anon.get(`/api/public/share/${token}/raw?subpath=photo.txt`)).text, 'a photo');
  });

  test("an unlock cookie doesn't open another link", async () => {
    const other = await share('notes.txt', { access: 'public', password: 'another one' });
    const anon = new Client(server.base);
    await anon.post(`/api/public/share/${token}/unlock`, { json: { password: 'open sesame' } });
    assert.strictEqual((await anon.get(`/api/public/share/${other}`)).status, 401);
    await alice.put(`/api/share/${other}`, { json: { password: null } });
  });

  test('changing the password locks out everyone who unlocked it', async () => {
    const anon = new Client(server.base);
    await anon.post(`/api/public/share/${token}/unlock`, { json: { password: 'open sesame' } });
    assert.strictEqual((await anon.get(`/api/public/share/${token}`)).status, 200);
    await alice.put(`/api/share/${token}`, { json: { password: 'new secret' } });
    assert.strictEqual((await anon.get(`/api/public/share/${token}`)).status, 401);
  });

  test('removing the password opens the link again', async () => {
    await alice.put(`/api/share/${token}`, { json: { password: null } });
    const res = await new Client(server.base).get(`/api/public/share/${token}`);
    assert.strictEqual(res.status, 200);
    await alice.put(`/api/share/${token}`, { json: { password: 'new secret' } });
  });

  test("a restricted link can't be unlocked by a stranger", async () => {
    await alice.put(`/api/share/${token}`, { json: { access: 'restricted' } });
    const res = await new Client(server.base).post(`/api/public/share/${token}/unlock`, { json: { password: 'new secret' } });
    assert.strictEqual(res.status, 403);
    await alice.put(`/api/share/${token}`, { json: { access: 'public' } });
  });

  test('passwords that are too short or too long are refused', async () => {
    for (const password of ['12345', 'x'.repeat(73), 42]) {
      const res = await alice.put(`/api/share/${token}`, { json: { password } });
      assert.strictEqual(res.status, 400, String(password).slice(0, 10));
    }
  });
});

describe('the list of links', () => {
  test('shows only your own links, with where they point and whether they still open', async () => {
    const doomed = await share('doomed.txt');
    fs.rmSync(path.join(userRoot(dataDir, aliceUser.id), 'doomed.txt'));
    const { shares } = (await alice.get('/api/shares')).json();
    const byName = Object.fromEntries(shares.map((s) => [s.name, s]));
    assert.strictEqual(byName['notes.txt'].available, true);
    assert.strictEqual(byName['notes.txt'].driveName, 'Internal Storage');
    assert.strictEqual(byName['notes.txt'].path, '/');
    const gone = shares.find((s) => s.token === doomed);
    assert.strictEqual(gone.available, false);
    assert.strictEqual(gone.unavailableReason, 'missing');
    assert.ok(shares.every((s) => !('passwordHash' in s)));
    assert.doesNotMatch(JSON.stringify(shares), new RegExp(aliceUser.id));

    assert.deepStrictEqual((await bob.client.get('/api/shares')).json().shares, []);
  });

  test("another account can't change or remove your link", async () => {
    const token = await share('notes.txt');
    assert.strictEqual((await bob.client.put(`/api/share/${token}`, { json: { expiresAt: null, password: null } })).status, 404);
    assert.strictEqual((await bob.client.delete(`/api/share/${token}`)).status, 404);
  });
});

// Last: it leaves this address throttled.
test('repeated wrong passwords are slowed down', async () => {
  const token = await share('album', { access: 'public', password: 'right answer' });
  const anon = new Client(server.base);
  let last;
  for (let i = 0; i < 11; i++) {
    last = await anon.post(`/api/public/share/${token}/unlock`, { json: { password: `guess ${i}` } });
  }
  assert.strictEqual(last.status, 429);
  const right = await anon.post(`/api/public/share/${token}/unlock`, { json: { password: 'right answer' } });
  assert.strictEqual(right.status, 429);
});
