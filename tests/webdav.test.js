// WebDAV reads: app passwords, the drive top level, PROPFIND/GET/HEAD, and the same
// isolation rules isolation.test.js checks for the web API. Writes are in webdav-write.test.js.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  isolate, cleanup, startServer, Client, signup, addUser, userRoot, linkDir,
} = require('./support/harness');

const dataDir = isolate();
const drives = require('../server/files/drives');
const extDrive = path.join(dataDir, 'external-disk');
const beyond = path.join(dataDir, 'beyond-the-drive');
const TEST_DISK = { id: 'ext1', path: extDrive, label: 'Test Disk' };

let server;
let alice;
let aliceUser;
let bob;   // external drives: read & write
let carol; // read only
let dave;  // no access

function basic(username, secret) {
  return `Basic ${Buffer.from(`${username}:${secret}`).toString('base64')}`;
}

async function appPassword(client, name = 'Test device', currentPassword = 'password123') {
  const res = await client.post('/api/account/app-passwords', { json: { name, currentPassword } });
  assert.strictEqual(res.status, 201, res.text);
  return res.json();
}

// A client with no cookies, like a WebDAV client.
function dav(method, url, { auth, depth, body, headers = {}, rawPath = false } = {}) {
  const h = { ...headers };
  if (auth) h.authorization = auth;
  if (depth !== undefined) h.depth = depth;
  return new Client(server.base).request(method, url, { body, headers: h, rawPath });
}

const hrefs = (xml) => [...xml.matchAll(/<D:href>([^<]*)<\/D:href>/g)].map((m) => m[1]);

const creds = {};

before(async () => {
  fs.mkdirSync(path.join(extDrive, 'media'), { recursive: true });
  fs.writeFileSync(path.join(extDrive, 'media', 'song.txt'), 'la la la');
  fs.writeFileSync(path.join(extDrive, 'page.html'), '<script>alert(1)</script>');
  fs.mkdirSync(beyond, { recursive: true });
  fs.writeFileSync(path.join(beyond, 'private.txt'), 'not part of the drive');
  linkDir(beyond, path.join(extDrive, 'escape-link'));
  drives.useFixedDrives([TEST_DISK]);

  server = await startServer();
  alice = new Client(server.base);
  aliceUser = await signup(alice, 'alice');
  bob = await addUser(alice, server.base, 'bob', { externalDrives: 'rw' });
  carol = await addUser(alice, server.base, 'carol', { externalDrives: 'ro' });
  dave = await addUser(alice, server.base, 'dave', { externalDrives: 'none' });

  const root = userRoot(dataDir, aliceUser.id);
  fs.mkdirSync(path.join(root, 'photos'), { recursive: true });
  fs.writeFileSync(path.join(root, 'diary.txt'), 'alice private');
  fs.writeFileSync(path.join(root, 'R&D 100%.txt'), 'odd name');
  fs.writeFileSync(path.join(root, '.secret'), 'hidden');
  fs.mkdirSync(path.join(root, '$RECYCLE.BIN'));

  creds.alice = basic('alice', (await appPassword(alice)).secret);
  creds.bob = basic('bob', (await appPassword(bob.client)).secret);
  creds.carol = basic('carol', (await appPassword(carol.client)).secret);
  creds.dave = basic('dave', (await appPassword(dave.client)).secret);
});

after(async () => {
  drives.useFixedDrives(null);
  await server.close();
  cleanup(dataDir);
});

describe('signing in', () => {
  test('OPTIONS answers without credentials and advertises classes 1 and 2', async () => {
    const res = await dav('OPTIONS', '/dav/');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.dav, '1, 2');
    assert.match(res.headers.allow, /PROPFIND/);
  });

  test('every other request needs credentials, and gets a Basic challenge', async () => {
    const res = await dav('PROPFIND', '/dav/', { depth: '0' });
    assert.strictEqual(res.status, 401);
    assert.match(res.headers['www-authenticate'], /^Basic realm=/);
  });

  test('the account password is refused', async () => {
    const res = await dav('PROPFIND', '/dav/', { depth: '0', auth: basic('alice', 'password123') });
    assert.strictEqual(res.status, 401);
  });

  test("an app password works only with its own account's username", async () => {
    assert.strictEqual((await dav('PROPFIND', '/dav/', { depth: '0', auth: creds.alice })).status, 207);
    const aliceSecret = Buffer.from(creds.alice.slice(6), 'base64').toString().split(':')[1];
    assert.strictEqual((await dav('PROPFIND', '/dav/', { depth: '0', auth: basic('bob', aliceSecret) })).status, 401);
    assert.strictEqual((await dav('PROPFIND', '/dav/', { depth: '0', auth: basic('ALICE', aliceSecret.toUpperCase().replace(/-/g, '')) })).status, 207);
  });

  test('no response sets a cookie', async () => {
    for (const r of [await dav('OPTIONS', '/dav/'), await dav('PROPFIND', '/dav/', { depth: '1', auth: creds.alice }), await dav('GET', '/dav/Internal%20Storage/diary.txt', { auth: creds.alice })]) {
      assert.strictEqual(r.headers['set-cookie'], undefined);
    }
  });

  test('creating an app password needs the account password', async () => {
    const res = await alice.post('/api/account/app-passwords', { json: { name: 'x', currentPassword: 'wrong-password' } });
    assert.strictEqual(res.status, 401);
    const noName = await alice.post('/api/account/app-passwords', { json: { name: ' ', currentPassword: 'password123' } });
    assert.strictEqual(noName.status, 400);
  });

  test('the list shows names and dates, never the secret or its hash', async () => {
    const res = await alice.get('/api/account/app-passwords');
    assert.strictEqual(res.status, 200);
    const [entry] = res.json().passwords;
    assert.deepStrictEqual(Object.keys(entry).sort(), ['createdAt', 'id', 'lastUsedAt', 'name']);
    assert.ok(entry.lastUsedAt, 'use is recorded');
  });

  test('a revoked app password stops working', async () => {
    const { password, secret } = await appPassword(carol.client, 'Old phone');
    const auth = basic('carol', secret);
    assert.strictEqual((await dav('PROPFIND', '/dav/', { depth: '0', auth })).status, 207);
    assert.strictEqual((await carol.client.delete(`/api/account/app-passwords/${password.id}`)).status, 200);
    assert.strictEqual((await dav('PROPFIND', '/dav/', { depth: '0', auth })).status, 401);
    assert.strictEqual((await bob.client.delete(`/api/account/app-passwords/${password.id}`)).status, 404);
  });

  test('another account cannot revoke your app password', async () => {
    const [entry] = (await bob.client.get('/api/account/app-passwords')).json().passwords;
    assert.strictEqual((await dave.client.delete(`/api/account/app-passwords/${entry.id}`)).status, 404);
    assert.strictEqual((await dav('PROPFIND', '/dav/', { depth: '0', auth: creds.bob })).status, 207);
  });

  test('changing or resetting the account password revokes every app password', async () => {
    const extra = await addUser(alice, server.base, 'erin');
    const auth = basic('erin', (await appPassword(extra.client)).secret);
    const changed = await extra.client.post('/api/account/password', { json: { currentPassword: 'password123', newPassword: 'password456' } });
    assert.strictEqual(changed.status, 200);
    assert.strictEqual((await dav('PROPFIND', '/dav/', { depth: '0', auth })).status, 401);

    const auth2 = basic('erin', (await appPassword(extra.client, 'Laptop', 'password456')).secret);
    assert.strictEqual((await alice.post(`/api/admin/users/${extra.user.id}/password`, { json: { newPassword: 'password789' } })).status, 200);
    assert.strictEqual((await dav('PROPFIND', '/dav/', { depth: '0', auth: auth2 })).status, 401);
  });

  test('a suspended account is refused on its next request', async () => {
    const extra = await addUser(alice, server.base, 'frank');
    const auth = basic('frank', (await appPassword(extra.client)).secret);
    assert.strictEqual((await dav('PROPFIND', '/dav/', { depth: '0', auth })).status, 207);
    await alice.post(`/api/admin/users/${extra.user.id}/status`, { json: { status: 'suspended' } });
    assert.strictEqual((await dav('PROPFIND', '/dav/', { depth: '0', auth })).status, 401);
  });
});

describe('the top level', () => {
  test('lists Internal Storage, and external drives only to accounts with access', async () => {
    const top = async (auth) => hrefs((await dav('PROPFIND', '/dav/', { depth: '1', auth })).text);
    assert.deepStrictEqual(await top(creds.bob), ['/dav/', '/dav/Internal%20Storage/', '/dav/Test%20Disk/']);
    assert.deepStrictEqual(await top(creds.carol), ['/dav/', '/dav/Internal%20Storage/', '/dav/Test%20Disk/']);
    assert.deepStrictEqual(await top(creds.dave), ['/dav/', '/dav/Internal%20Storage/']);
  });

  test('a drive without access answers 404, as if it did not exist', async () => {
    for (const url of ['/dav/Test%20Disk/', '/dav/Test%20Disk/media/song.txt']) {
      assert.strictEqual((await dav('PROPFIND', url, { depth: '0', auth: creds.dave })).status, 404);
      assert.strictEqual((await dav('GET', url, { auth: creds.dave })).status, 404);
    }
  });

  test('an unplugged drive disappears and its root is never created', async () => {
    const gone = path.join(dataDir, 'unplugged');
    drives.useFixedDrives([TEST_DISK, { id: 'ext2', path: gone, label: 'Gone' }]);
    try {
      const res = await dav('PROPFIND', '/dav/', { depth: '1', auth: creds.bob });
      assert.ok(!hrefs(res.text).includes('/dav/Gone/'));
      assert.strictEqual((await dav('PROPFIND', '/dav/Gone/', { depth: '1', auth: creds.bob })).status, 404);
      assert.ok(!fs.existsSync(gone));
    } finally {
      drives.useFixedDrives([TEST_DISK]);
    }
  });

  test('drives with the same label are told apart by id', async () => {
    const second = path.join(dataDir, 'second-disk');
    fs.mkdirSync(second, { recursive: true });
    drives.useFixedDrives([TEST_DISK, { id: 'ext2', path: second, label: 'test disk' }, { id: 'ext3', path: second, label: 'Internal Storage' }]);
    try {
      const listed = hrefs((await dav('PROPFIND', '/dav/', { depth: '1', auth: creds.bob })).text);
      assert.deepStrictEqual(listed, ['/dav/', '/dav/Internal%20Storage/', '/dav/Test%20Disk%20(ext1)/', '/dav/test%20disk%20(ext2)/', '/dav/Internal%20Storage%20(ext3)/']);
    } finally {
      drives.useFixedDrives([TEST_DISK]);
    }
  });
});

describe('reading', () => {
  test('a folder lists its files and folders, hiding dot-names and system folders', async () => {
    const res = await dav('PROPFIND', '/dav/Internal%20Storage/', { depth: '1', auth: creds.alice });
    assert.strictEqual(res.status, 207);
    assert.match(res.headers['content-type'], /application\/xml/);
    assert.deepStrictEqual(hrefs(res.text).sort(), [
      '/dav/Internal%20Storage/',
      '/dav/Internal%20Storage/R%26D%20100%25.txt',
      '/dav/Internal%20Storage/diary.txt',
      '/dav/Internal%20Storage/photos/',
    ]);
    assert.match(res.text, /<D:displayname>R&amp;D 100%.txt<\/D:displayname>/);
    assert.match(res.text, /<D:getcontentlength>13<\/D:getcontentlength>/);
  });

  test('Depth 0 answers for the item alone; Depth infinity is refused', async () => {
    const zero = await dav('PROPFIND', '/dav/Internal%20Storage/', { depth: '0', auth: creds.alice });
    assert.deepStrictEqual(hrefs(zero.text), ['/dav/Internal%20Storage/']);
    const inf = await dav('PROPFIND', '/dav/Internal%20Storage/', { depth: 'infinity', auth: creds.alice });
    assert.strictEqual(inf.status, 403);
    assert.match(inf.text, /propfind-finite-depth/);
  });

  test('named properties it lacks come back as 404', async () => {
    const body = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:x="urn:example"><d:prop><d:getetag/><x:color/><d:current-user-privilege-set/></d:prop></d:propfind>';
    const res = await dav('PROPFIND', '/dav/Internal%20Storage/diary.txt', { depth: '0', auth: creds.alice, body });
    assert.strictEqual(res.status, 207);
    assert.match(res.text, /<D:getetag>W\/&quot;/);
    assert.match(res.text, /<D:privilege><D:read\/><\/D:privilege><D:privilege><D:write\/>/);
    assert.match(res.text, /<color xmlns="urn:example"\/><\/D:prop><D:status>HTTP\/1.1 404 Not Found/);
  });

  test('a read-only drive reports no write privilege and no lock support', async () => {
    const body = '<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-privilege-set/><d:supportedlock/></d:prop></d:propfind>';
    const res = await dav('PROPFIND', '/dav/Test%20Disk/media/song.txt', { depth: '0', auth: creds.carol, body });
    assert.match(res.text, /<D:privilege><D:read\/><\/D:privilege><\/D:current-user-privilege-set>/);
    assert.match(res.text, /<D:supportedlock\/>/);
  });

  test('folders report the free and used space of their drive', async () => {
    const body = '<d:propfind xmlns:d="DAV:"><d:prop><d:quota-available-bytes/><d:quota-used-bytes/></d:prop></d:propfind>';
    const res = await dav('PROPFIND', '/dav/', { depth: '1', auth: creds.bob, body });
    const internal = res.text.split('<D:response>').find((r) => r.includes('/dav/Internal%20Storage/'));
    assert.match(internal, /<D:quota-available-bytes>\d+<\/D:quota-available-bytes><D:quota-used-bytes>\d+<\/D:quota-used-bytes>/);
    const file = await dav('PROPFIND', '/dav/Internal%20Storage/diary.txt', { depth: '0', auth: creds.alice, body });
    assert.match(file.text, /404 Not Found/);
  });

  test('a body with a DOCTYPE or broken XML is refused', async () => {
    const bomb = '<?xml version="1.0"?><!DOCTYPE d [<!ENTITY a "aaaa">]><d:propfind xmlns:d="DAV:"><d:allprop/></d:propfind>';
    for (const body of [bomb, '<d:propfind xmlns:d="DAV:"><d:prop>', '<x:propfind><x:allprop/></x:propfind>']) {
      const res = await dav('PROPFIND', '/dav/Internal%20Storage/', { depth: '0', auth: creds.alice, body });
      assert.strictEqual(res.status, 400, body);
    }
  });

  test('GET sends the file, with ranges and an ETag that matches PROPFIND', async () => {
    const res = await dav('GET', '/dav/Internal%20Storage/diary.txt', { auth: creds.alice });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.text, 'alice private');
    const prop = await dav('PROPFIND', '/dav/Internal%20Storage/diary.txt', { depth: '0', auth: creds.alice });
    assert.ok(prop.text.includes(`<D:getetag>${res.headers.etag.replace(/"/g, '&quot;')}</D:getetag>`));

    const part = await dav('GET', '/dav/Internal%20Storage/diary.txt', { auth: creds.alice, headers: { range: 'bytes=0-4' } });
    assert.strictEqual(part.status, 206);
    assert.strictEqual(part.text, 'alice');

    const head = await dav('HEAD', '/dav/Internal%20Storage/diary.txt', { auth: creds.alice });
    assert.strictEqual(head.status, 200);
    assert.strictEqual(head.headers['content-length'], '13');
    assert.strictEqual(head.text, '');
  });

  test('read-only drive access reads the drive', async () => {
    const res = await dav('GET', '/dav/Test%20Disk/media/song.txt', { auth: creds.carol });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.text, 'la la la');
  });

  test('an uploaded page is served sandboxed, never as part of the app', async () => {
    const res = await dav('GET', '/dav/Test%20Disk/page.html', { auth: creds.bob });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers['content-security-policy'], /sandbox/);
    assert.match(res.headers['content-disposition'], /attachment/);
  });

  test('a browser opening a folder gets a plain list of links', async () => {
    const res = await dav('GET', '/dav/Internal%20Storage/', { auth: creds.alice });
    assert.strictEqual(res.status, 200);
    assert.match(res.text, /href="\/dav\/Internal%20Storage\/R%26D%20100%25.txt">R&amp;D 100%.txt</);
    assert.doesNotMatch(res.text, /\.secret/);
  });
});

describe("paths can't leave their drive or account", () => {
  test("another account's storage is out of reach", async () => {
    const id = aliceUser.id;
    const urls = [
      `/dav/Internal%20Storage/%2e%2e/${id}/diary.txt`,
      `/dav/Internal%20Storage/..%2F${id}/diary.txt`,
      `/dav/Internal%20Storage/..%5C${id}%5Cdiary.txt`,
      `/dav/Internal%20Storage/%2e%2e/%2e%2e/u/${id}/diary.txt`,
      `/dav/Test%20Disk/%2e%2e/content/u/${id}/diary.txt`,
    ];
    for (const url of urls) {
      for (const method of ['GET', 'PROPFIND']) {
        const res = await dav(method, url, { auth: creds.bob, depth: '0', rawPath: true });
        assert.ok([400, 404].includes(res.status), `${method} ${url}: ${res.status}`);
        assert.doesNotMatch(res.text, /alice private/);
      }
    }
  });

  test('a link that leaves the drive is neither listed nor followed', async () => {
    const list = await dav('PROPFIND', '/dav/Test%20Disk/', { depth: '1', auth: creds.bob });
    assert.ok(!hrefs(list.text).some((h) => h.includes('escape-link')));
    for (const url of ['/dav/Test%20Disk/escape-link/', '/dav/Test%20Disk/escape-link/private.txt']) {
      assert.strictEqual((await dav('GET', url, { auth: creds.bob })).status, 404);
      assert.strictEqual((await dav('PROPFIND', url, { depth: '0', auth: creds.bob })).status, 404);
    }
  });

  test('dot-names and system folders answer 404', async () => {
    for (const url of ['/dav/Internal%20Storage/.secret', '/dav/Internal%20Storage/%24RECYCLE.BIN/', '/dav/Internal%20Storage/.velocity-trash/']) {
      assert.strictEqual((await dav('GET', url, { auth: creds.alice })).status, 404, url);
      assert.strictEqual((await dav('PROPFIND', url, { depth: '0', auth: creds.alice })).status, 404, url);
    }
  });

  test('a path that is not valid percent-encoding answers 400', async () => {
    assert.strictEqual((await dav('GET', '/dav/Internal%20Storage/%E0%A4%A', { auth: creds.alice, rawPath: true })).status, 400);
  });
});

// Last: it throttles this test's address for the rest of the file.
describe('failed sign-ins are throttled', () => {
  test('after ten failures even the right password waits', async () => {
    for (let i = 0; i < 10; i++) {
      assert.strictEqual((await dav('PROPFIND', '/dav/', { depth: '0', auth: basic('alice', `wrong-${i}`) })).status, 401);
    }
    const res = await dav('PROPFIND', '/dav/', { depth: '0', auth: creds.alice });
    assert.strictEqual(res.status, 429);
    assert.ok(res.headers['retry-after']);
  });
});
