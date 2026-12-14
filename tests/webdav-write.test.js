// WebDAV writes: PUT, MKCOL, DELETE, MOVE, COPY, PROPPATCH and locks, with drive
// permissions, the trash, macOS metadata files and confinement.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  isolate, cleanup, startServer, Client, signup, addUser, userRoot,
} = require('./support/harness');

const dataDir = isolate();
const drives = require('../server/files/drives');
const extDrive = path.join(dataDir, 'external-disk');
const TEST_DISK = { id: 'ext1', path: extDrive, label: 'Test Disk' };

let server;
let alice;
let aliceUser;
let bob;   // external drives: read & write
let carol; // read only
const creds = {};

function basic(username, secret) {
  return `Basic ${Buffer.from(`${username}:${secret}`).toString('base64')}`;
}

async function appPassword(client) {
  const res = await client.post('/api/account/app-passwords', { json: { name: 'Test', currentPassword: 'password123' } });
  assert.strictEqual(res.status, 201, res.text);
  return res.json().secret;
}

function dav(method, url, { auth = creds.alice, depth, body, headers = {}, rawPath = false, rawHeaders = false } = {}) {
  const h = { ...headers };
  if (auth) h.authorization = auth;
  if (depth !== undefined) h.depth = depth;
  return new Client(server.base).request(method, url, { body, headers: h, rawPath, rawHeaders });
}

const dest = (p) => ({ destination: `${server.base}${p}` });
const aliceRoot = () => userRoot(dataDir, aliceUser.id);
const inAlice = (...p) => path.join(aliceRoot(), ...p);
const read = (p) => fs.readFileSync(p, 'utf8');
const trashItems = async (client = alice) => (await client.get('/api/trash')).json().items;
const I = '/dav/Internal%20Storage';

before(async () => {
  fs.mkdirSync(path.join(extDrive, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(extDrive, 'shared', 'notes.txt'), 'shared notes');
  drives.useFixedDrives([TEST_DISK]);

  server = await startServer();
  alice = new Client(server.base);
  aliceUser = await signup(alice, 'alice');
  bob = await addUser(alice, server.base, 'bob', { externalDrives: 'rw' });
  carol = await addUser(alice, server.base, 'carol', { externalDrives: 'ro' });
  fs.mkdirSync(aliceRoot(), { recursive: true });

  creds.alice = basic('alice', await appPassword(alice));
  creds.bob = basic('bob', await appPassword(bob.client));
  creds.carol = basic('carol', await appPassword(carol.client));
});

after(async () => {
  drives.useFixedDrives(null);
  await server.close();
  cleanup(dataDir);
});

describe('PUT', () => {
  test('creates a file, then replaces it, keeping the old version in the trash', async () => {
    const created = await dav('PUT', `${I}/report.txt`, { body: 'first draft' });
    assert.strictEqual(created.status, 201);
    assert.ok(created.headers.etag);
    assert.strictEqual(read(inAlice('report.txt')), 'first draft');

    const replaced = await dav('PUT', `${I}/report.txt`, { body: 'second draft' });
    assert.strictEqual(replaced.status, 204);
    assert.strictEqual(read(inAlice('report.txt')), 'second draft');
    const kept = (await trashItems()).filter((t) => t.name === 'report.txt');
    assert.strictEqual(kept.length, 1);
    assert.strictEqual(kept[0].reason, 'replaced');
  });

  test('an empty file it replaces is not kept', async () => {
    assert.strictEqual((await dav('PUT', `${I}/finder.txt`, { body: '' })).status, 201);
    assert.strictEqual((await dav('PUT', `${I}/finder.txt`, { body: 'content' })).status, 204);
    assert.ok(!(await trashItems()).some((t) => t.name === 'finder.txt'));
  });

  test('keeps the modification time a sync client sends in X-OC-Mtime', async () => {
    const res = await dav('PUT', `${I}/synced.txt`, { body: 'x', headers: { 'x-oc-mtime': '1577880000' } });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.headers['x-oc-mtime'], 'accepted');
    assert.strictEqual(fs.statSync(inAlice('synced.txt')).mtime.toISOString(), '2020-01-01T12:00:00.000Z');
  });

  test('accepts a chunked body with no length, as Finder sends', async () => {
    const res = await dav('PUT', `${I}/chunked.txt`, { body: 'streamed', rawHeaders: true });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(read(inAlice('chunked.txt')), 'streamed');
  });

  test('refuses a missing parent, a folder, and partial writes', async () => {
    fs.mkdirSync(inAlice('a-folder'), { recursive: true });
    assert.strictEqual((await dav('PUT', `${I}/no-such-folder/x.txt`, { body: 'x' })).status, 409);
    assert.strictEqual((await dav('PUT', `${I}/a-folder`, { body: 'x' })).status, 405);
    assert.strictEqual((await dav('PUT', `${I}/part.txt`, { body: 'x', headers: { 'content-range': 'bytes 0-0/10' } })).status, 400);
    assert.ok(!fs.existsSync(inAlice('part.txt')));
  });

  test('leaves no partial file behind', async () => {
    assert.ok(!fs.readdirSync(aliceRoot()).some((n) => n.startsWith('.velocity-upload-')));
  });
});

describe('MKCOL and DELETE', () => {
  test('MKCOL creates a folder once, and needs its parent', async () => {
    assert.strictEqual((await dav('MKCOL', `${I}/Projects/`)).status, 201);
    assert.ok(fs.statSync(inAlice('Projects')).isDirectory());
    assert.strictEqual((await dav('MKCOL', `${I}/Projects/`)).status, 405);
    assert.strictEqual((await dav('MKCOL', `${I}/missing/child/`)).status, 409);
    assert.strictEqual((await dav('MKCOL', `${I}/with-body/`, { body: '<x/>' })).status, 415);
  });

  test('DELETE moves a file or folder to the trash', async () => {
    fs.mkdirSync(inAlice('old', 'deep'), { recursive: true });
    fs.writeFileSync(inAlice('old', 'deep', 'f.txt'), 'x');
    fs.writeFileSync(inAlice('bin.txt'), 'bye');
    assert.strictEqual((await dav('DELETE', `${I}/bin.txt`)).status, 204);
    assert.strictEqual((await dav('DELETE', `${I}/old/`)).status, 204);
    assert.ok(!fs.existsSync(inAlice('bin.txt')) && !fs.existsSync(inAlice('old')));
    const names = (await trashItems()).filter((t) => t.reason === 'deleted').map((t) => t.name);
    assert.ok(names.includes('bin.txt') && names.includes('old'));
    assert.strictEqual((await dav('DELETE', `${I}/bin.txt`)).status, 404);
  });
});

describe('MOVE and COPY', () => {
  test('MOVE renames, and Overwrite decides what happens to an existing destination', async () => {
    fs.writeFileSync(inAlice('draft.txt'), 'draft');
    fs.writeFileSync(inAlice('final.txt'), 'old final');
    assert.strictEqual((await dav('MOVE', `${I}/draft.txt`, { headers: { ...dest(`${I}/final.txt`), overwrite: 'F' } })).status, 412);
    assert.strictEqual(read(inAlice('final.txt')), 'old final');

    assert.strictEqual((await dav('MOVE', `${I}/draft.txt`, { headers: dest(`${I}/final.txt`) })).status, 204);
    assert.strictEqual(read(inAlice('final.txt')), 'draft');
    assert.ok(!fs.existsSync(inAlice('draft.txt')));
    assert.ok((await trashItems()).some((t) => t.name === 'final.txt' && t.reason === 'replaced'));

    assert.strictEqual((await dav('MOVE', `${I}/final.txt`, { headers: dest(`${I}/Projects/final.txt`) })).status, 201);
    assert.strictEqual(read(inAlice('Projects', 'final.txt')), 'draft');
  });

  test('a rename that only changes case keeps the file', async () => {
    fs.writeFileSync(inAlice('case.txt'), 'keep me');
    const before = (await trashItems()).length;
    assert.strictEqual((await dav('MOVE', `${I}/case.txt`, { headers: dest(`${I}/Case.txt`) })).status, 201);
    assert.deepStrictEqual(fs.readdirSync(aliceRoot()).filter((n) => n.toLowerCase() === 'case.txt'), ['Case.txt']);
    assert.strictEqual(read(inAlice('Case.txt')), 'keep me');
    assert.strictEqual((await trashItems()).length, before);
  });

  test('COPY copies files and whole folders; Depth 0 copies only the folder', async () => {
    fs.mkdirSync(inAlice('src', 'sub'), { recursive: true });
    fs.writeFileSync(inAlice('src', 'sub', 'a.txt'), 'a');
    assert.strictEqual((await dav('COPY', `${I}/src/`, { headers: dest(`${I}/src-copy/`) })).status, 201);
    assert.strictEqual(read(inAlice('src-copy', 'sub', 'a.txt')), 'a');
    assert.strictEqual((await dav('COPY', `${I}/src/`, { depth: '0', headers: dest(`${I}/src-empty/`) })).status, 201);
    assert.deepStrictEqual(fs.readdirSync(inAlice('src-empty')), []);
    assert.strictEqual(read(inAlice('src', 'sub', 'a.txt')), 'a');
  });

  test('refuses impossible destinations', async () => {
    const cases = [
      [{ ...dest(`${I}/src/sub/inside/`) }, 403, '/src/', 'MOVE'],
      [{ ...dest(`${I}/src/`) }, 403, '/src/', 'COPY'],
      [{ ...dest(`${I}/nowhere/x/`) }, 409, '/src/', 'MOVE'],
      [{ destination: `http://elsewhere.example${I}/x/` }, 502, '/src/', 'MOVE'],
      [{ ...dest('/api/x') }, 502, '/src/', 'MOVE'],
      [{}, 400, '/src/', 'MOVE'],
      [{ ...dest('/dav/New%20Drive/') }, 403, '/src/', 'MOVE'],
      [{ ...dest('/dav/Test%20Disk/') }, 403, '/src/', 'COPY'],
    ];
    for (const [headers, status, from, method] of cases) {
      const res = await dav(method, `${I}${from}`, { headers });
      assert.strictEqual(res.status, status, `${method} -> ${headers.destination}: ${res.text}`);
    }
    assert.ok(fs.existsSync(inAlice('src', 'sub', 'a.txt')));
  });

  test("a destination can't reach another account's storage", async () => {
    const bobRoot = userRoot(dataDir, bob.user.id);
    fs.mkdirSync(bobRoot, { recursive: true });
    fs.writeFileSync(inAlice('secret.txt'), 'alice only');
    for (const target of [`/dav/Internal%20Storage/..%2F${bob.user.id}/stolen.txt`, `/dav/Internal%20Storage/%2e%2e/${bob.user.id}/stolen.txt`]) {
      const res = await dav('COPY', `${I}/secret.txt`, { headers: { destination: target } });
      assert.ok([403, 502].includes(res.status), `${target}: ${res.status}`);
    }
    assert.ok(!fs.existsSync(path.join(bobRoot, 'stolen.txt')));
    assert.ok(!fs.existsSync(path.join(path.dirname(aliceRoot()), 'stolen.txt')));
  });

  test('MOVE between drives copies and removes the source', async () => {
    assert.strictEqual((await dav('PUT', `${I}/to-disk.txt`, { auth: creds.bob, body: 'travelling' })).status, 201);
    const res = await dav('MOVE', `${I}/to-disk.txt`, { auth: creds.bob, headers: dest('/dav/Test%20Disk/shared/to-disk.txt') });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(read(path.join(extDrive, 'shared', 'to-disk.txt')), 'travelling');
    assert.ok(!fs.existsSync(path.join(userRoot(dataDir, bob.user.id), 'to-disk.txt')));
  });
});

describe('drive permissions', () => {
  test('read-only access refuses every write but allows copying out', async () => {
    const writes = [
      ['PUT', '/dav/Test%20Disk/shared/new.txt', { body: 'x' }],
      ['DELETE', '/dav/Test%20Disk/shared/notes.txt', {}],
      ['MKCOL', '/dav/Test%20Disk/newdir/', {}],
      ['MOVE', '/dav/Test%20Disk/shared/notes.txt', { headers: dest('/dav/Test%20Disk/shared/moved.txt') }],
      ['MOVE', '/dav/Test%20Disk/shared/notes.txt', { headers: dest(`${I}/taken.txt`) }],
      ['COPY', `${I}/`, { headers: dest('/dav/Test%20Disk/shared/in/') }],
      ['PROPPATCH', '/dav/Test%20Disk/shared/notes.txt', { body: '<d:propertyupdate xmlns:d="DAV:"/>' }],
      ['LOCK', '/dav/Test%20Disk/shared/notes.txt', { body: '<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>' }],
    ];
    for (const [method, url, opts] of writes) {
      assert.strictEqual((await dav(method, url, { auth: creds.carol, ...opts })).status, 403, `${method} ${url}`);
    }
    assert.deepStrictEqual(fs.readdirSync(path.join(extDrive, 'shared')).sort(), ['notes.txt', 'to-disk.txt']);

    const out = await dav('COPY', '/dav/Test%20Disk/shared/notes.txt', { auth: creds.carol, headers: dest(`${I}/notes.txt`) });
    assert.strictEqual(out.status, 201);
    assert.strictEqual(read(path.join(userRoot(dataDir, carol.user.id), 'notes.txt')), 'shared notes');
  });

  test('the top level and the drive folders themselves are read-only', async () => {
    assert.strictEqual((await dav('MKCOL', '/dav/New/')).status, 403);
    assert.strictEqual((await dav('PUT', '/dav/file.txt', { body: 'x' })).status, 403);
    assert.strictEqual((await dav('DELETE', '/dav/Internal%20Storage/')).status, 403);
    assert.strictEqual((await dav('MOVE', '/dav/Internal%20Storage/', { headers: dest('/dav/Renamed/') })).status, 403);
    assert.strictEqual((await dav('DELETE', '/dav/')).status, 403);
  });
});

describe('dot-names', () => {
  test('ordinary dot-names stay out of reach', async () => {
    for (const [method, url] of [['PUT', `${I}/.hidden`], ['MKCOL', `${I}/.config/`], ['PUT', `${I}/.velocity-trash/x`]]) {
      assert.strictEqual((await dav(method, url, { body: method === 'PUT' ? 'x' : undefined })).status, 404, `${method} ${url}`);
    }
    assert.ok(!fs.existsSync(inAlice('.hidden')));
  });

  test("macOS ._ files and .DS_Store can be written, read and deleted, but aren't listed or trashed", async () => {
    assert.strictEqual((await dav('PUT', `${I}/._report.txt`, { body: 'fork' })).status, 201);
    assert.strictEqual((await dav('PUT', `${I}/.DS_Store`, { body: 'ds' })).status, 201);
    assert.strictEqual((await dav('PUT', `${I}/.DS_Store`, { body: 'ds2' })).status, 204);
    assert.strictEqual((await dav('GET', `${I}/._report.txt`)).text, 'fork');
    const listing = await dav('PROPFIND', `${I}/`, { depth: '1' });
    assert.doesNotMatch(listing.text, /DS_Store|\._report/);
    assert.strictEqual((await dav('DELETE', `${I}/._report.txt`)).status, 204);
    assert.ok(!(await trashItems()).some((t) => /DS_Store|^\._/.test(t.name)));
    const web = (await alice.get('/api/list?path=/&drive=internal')).json().map((e) => e.name);
    assert.ok(!web.includes('.DS_Store'));
  });
});

describe('PROPPATCH', () => {
  test("answers success without storing, and applies Windows' modification time", async () => {
    fs.writeFileSync(inAlice('dated.txt'), 'x');
    const body = '<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:"><D:set><D:prop>'
      + '<Z:Win32LastModifiedTime>Wed, 01 Jan 2020 12:00:00 GMT</Z:Win32LastModifiedTime><Z:Win32FileAttributes>00000020</Z:Win32FileAttributes>'
      + '</D:prop></D:set></D:propertyupdate>';
    const res = await dav('PROPPATCH', `${I}/dated.txt`, { body });
    assert.strictEqual(res.status, 207);
    assert.match(res.text, /200 OK/);
    assert.strictEqual(fs.statSync(inAlice('dated.txt')).mtime.toISOString(), '2020-01-01T12:00:00.000Z');
  });

  test('refuses to change computed DAV: properties', async () => {
    const body = '<d:propertyupdate xmlns:d="DAV:" xmlns:x="urn:x"><d:set><d:prop><d:getetag>x</d:getetag><x:a>1</x:a></d:prop></d:set></d:propertyupdate>';
    const res = await dav('PROPPATCH', `${I}/dated.txt`, { body });
    assert.strictEqual(res.status, 207);
    assert.match(res.text, /403 Forbidden/);
    assert.match(res.text, /424 Failed Dependency/);
  });
});

describe('locks', () => {
  const lockBody = (scope = 'exclusive') => '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:">'
    + `<D:lockscope><D:${scope}/></D:lockscope><D:locktype><D:write/></D:locktype>`
    + '<D:owner><D:href>mailto:someone@example.com</D:href></D:owner></D:lockinfo>';
  const tokenOf = (res) => res.headers['lock-token'].replace(/[<>]/g, '');

  test('a locked file needs its token to be written, and only by its own account', async () => {
    assert.strictEqual((await dav('PUT', '/dav/Test%20Disk/shared/doc.txt', { auth: creds.bob, body: 'v1' })).status, 201);
    const locked = await dav('LOCK', '/dav/Test%20Disk/shared/doc.txt', { auth: creds.bob, body: lockBody(), headers: { timeout: 'Second-600' } });
    assert.strictEqual(locked.status, 200);
    assert.match(locked.text, /<D:owner><href xmlns="DAV:">mailto:someone@example.com<\/href><\/D:owner>/);
    assert.match(locked.text, /<D:timeout>Second-(600|599)<\/D:timeout>/);
    const token = tokenOf(locked);

    assert.strictEqual((await dav('PUT', '/dav/Test%20Disk/shared/doc.txt', { auth: creds.bob, body: 'v2' })).status, 423);
    assert.strictEqual((await dav('PUT', '/dav/Test%20Disk/shared/doc.txt', { auth: creds.alice, body: 'v2', headers: { if: `(<${token}>)` } })).status, 423);
    assert.strictEqual((await dav('DELETE', '/dav/Test%20Disk/shared/', { auth: creds.bob })).status, 423);
    assert.strictEqual(read(path.join(extDrive, 'shared', 'doc.txt')), 'v1');

    assert.strictEqual((await dav('PUT', '/dav/Test%20Disk/shared/doc.txt', { auth: creds.bob, body: 'v2', headers: { if: `(<${token}>)` } })).status, 204);
    assert.strictEqual(read(path.join(extDrive, 'shared', 'doc.txt')), 'v2');

    const found = await dav('PROPFIND', '/dav/Test%20Disk/shared/doc.txt', { auth: creds.alice, depth: '0' });
    assert.ok(found.text.includes(token));

    assert.strictEqual((await dav('UNLOCK', '/dav/Test%20Disk/shared/doc.txt', { auth: creds.alice, headers: { 'lock-token': `<${token}>` } })).status, 403);
    assert.strictEqual((await dav('UNLOCK', '/dav/Test%20Disk/shared/notes.txt', { auth: creds.bob, headers: { 'lock-token': `<${token}>` } })).status, 409);
    assert.strictEqual((await dav('UNLOCK', '/dav/Test%20Disk/shared/doc.txt', { auth: creds.bob, headers: { 'lock-token': `<${token}>` } })).status, 204);
    assert.strictEqual((await dav('PUT', '/dav/Test%20Disk/shared/doc.txt', { auth: creds.alice, body: 'v3' })).status, 204);
  });

  test('exclusive locks conflict; shared locks share', async () => {
    fs.writeFileSync(inAlice('lockme.txt'), 'x');
    const first = await dav('LOCK', `${I}/lockme.txt`, { body: lockBody() });
    assert.strictEqual(first.status, 200);
    assert.strictEqual((await dav('LOCK', `${I}/lockme.txt`, { body: lockBody() })).status, 423);
    assert.strictEqual((await dav('UNLOCK', `${I}/lockme.txt`, { headers: { 'lock-token': `<${tokenOf(first)}>` } })).status, 204);

    const s1 = await dav('LOCK', `${I}/lockme.txt`, { body: lockBody('shared') });
    const s2 = await dav('LOCK', `${I}/lockme.txt`, { body: lockBody('shared') });
    assert.strictEqual(s1.status, 200);
    assert.strictEqual(s2.status, 200);
    assert.strictEqual((await dav('LOCK', `${I}/lockme.txt`, { body: lockBody() })).status, 423);
    for (const r of [s1, s2]) await dav('UNLOCK', `${I}/lockme.txt`, { headers: { 'lock-token': `<${tokenOf(r)}>` } });
  });

  test('a folder locked with Depth infinity protects what is inside it', async () => {
    fs.mkdirSync(inAlice('locked-dir'), { recursive: true });
    const res = await dav('LOCK', `${I}/locked-dir/`, { body: lockBody() });
    assert.strictEqual(res.status, 200);
    assert.match(res.text, /<D:depth>infinity<\/D:depth>/);
    const token = tokenOf(res);
    assert.strictEqual((await dav('PUT', `${I}/locked-dir/new.txt`, { body: 'x' })).status, 423);
    assert.strictEqual((await dav('PUT', `${I}/locked-dir/new.txt`, { body: 'x', headers: { if: `<${server.base}${I}/locked-dir/> (<${token}>)` } })).status, 201);
    assert.strictEqual((await dav('MOVE', `${I}/locked-dir/new.txt`, { headers: dest(`${I}/escaped.txt`) })).status, 423);
    await dav('UNLOCK', `${I}/locked-dir/`, { headers: { 'lock-token': `<${token}>` } });
  });

  test('locking a name that does not exist creates an empty file', async () => {
    const res = await dav('LOCK', `${I}/new-doc.docx`, { body: lockBody(), depth: '0' });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(fs.statSync(inAlice('new-doc.docx')).size, 0);
    const token = tokenOf(res);
    assert.strictEqual((await dav('PUT', `${I}/new-doc.docx`, { body: 'doc', headers: { if: `(<${token}>)` } })).status, 204);
    await dav('UNLOCK', `${I}/new-doc.docx`, { headers: { 'lock-token': `<${token}>` } });
  });

  test('a lock can be refreshed, and expires', async () => {
    fs.writeFileSync(inAlice('short.txt'), 'x');
    const res = await dav('LOCK', `${I}/short.txt`, { body: lockBody(), headers: { timeout: 'Second-1' } });
    const token = tokenOf(res);
    const refreshed = await dav('LOCK', `${I}/short.txt`, { headers: { if: `(<${token}>)`, timeout: 'Second-1' } });
    assert.strictEqual(refreshed.status, 200);
    assert.strictEqual((await dav('LOCK', `${I}/short.txt`, { headers: { if: '(<opaquelocktoken:not-real>)' } })).status, 412);
    await new Promise((r) => setTimeout(r, 1200));
    assert.strictEqual((await dav('PUT', `${I}/short.txt`, { body: 'free again' })).status, 204);
  });

  test('If header conditions are evaluated', async () => {
    fs.writeFileSync(inAlice('cond.txt'), 'x');
    assert.strictEqual((await dav('PUT', `${I}/cond.txt`, { body: 'y', headers: { if: '(<DAV:no-lock>)' } })).status, 412);
    assert.strictEqual((await dav('PUT', `${I}/cond.txt`, { body: 'y', headers: { if: '(Not <DAV:no-lock>)' } })).status, 204);
    const etag = (await dav('HEAD', `${I}/cond.txt`)).headers.etag;
    assert.strictEqual((await dav('PUT', `${I}/cond.txt`, { body: 'z', headers: { if: '(["W/\\"0-0\\""])' } })).status, 412);
    assert.strictEqual((await dav('PUT', `${I}/cond.txt`, { body: 'z', headers: { if: `([${etag}])` } })).status, 204);
    assert.strictEqual((await dav('PUT', `${I}/cond.txt`, { body: 'z', headers: { if: '(garbage' } })).status, 400);
  });
});
