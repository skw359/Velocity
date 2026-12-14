const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { isolate, cleanup, userRoot } = require('./support/harness');

const dataDir = isolate();
const drives = require('../server/files/drives');

after(() => cleanup(dataDir));

test("an old cache in an account's files moves out once, and a later 'cache' folder stays", async () => {
  const root = userRoot(dataDir, 'acct1');
  fs.mkdirSync(path.join(root, 'cache', 'thumbs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'cache', 'thumbs', 'abc.jpg'), 'thumb');
  fs.mkdirSync(userRoot(dataDir, 'acct2'), { recursive: true });

  assert.strictEqual(await drives.migrateLegacyCaches(), 1);
  assert.ok(!fs.existsSync(path.join(root, 'cache')));
  const moved = path.join(drives.cacheDirById('acct1'), 'thumbs', 'abc.jpg');
  assert.strictEqual(fs.readFileSync(moved, 'utf8'), 'thumb');

  fs.mkdirSync(path.join(root, 'cache'));
  fs.writeFileSync(path.join(root, 'cache', 'mine.txt'), 'mine');
  assert.strictEqual(await drives.migrateLegacyCaches(), 0);
  assert.strictEqual(fs.readFileSync(path.join(root, 'cache', 'mine.txt'), 'utf8'), 'mine');
});

test('the cache lives outside the account tree', () => {
  const dir = drives.userCacheDir({ id: 'acct3' });
  assert.ok(!dir.startsWith(userRoot(dataDir, 'acct3')));
  assert.ok(fs.existsSync(dir));
  assert.strictEqual(drives.userCacheDir({ id: '../escape' }), null);
});
