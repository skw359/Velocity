// Keeps the search index (search.db) in step with the disk. search-index.js runs it on a
// worker thread and tells it which trees to index ("scopes": an account's storage, or an
// external drive) and what changed in them.
//
// The disk is the truth: a reported change only says where to look, so repeated, late or
// out-of-order reports all end in the right state. A file's row appears first and its text
// follows; until then the row says `text = 0` and a search reads that file itself.
//
// An error nobody handles here ends the thread. search-index.js starts it again and every
// scope is checked from scratch.

const fs = require('fs');
const path = require('path');
const { parentPort, workerData } = require('worker_threads');
const { openDatabase, transact, isDamaged } = require('../stores/open-db');
const { isHiddenSystemEntry } = require('./paths');
const { LIMITS: DOC_LIMITS, extractPages } = require('./doc-extract');
const { MAX_TEXT_BYTES, isTextFile, isDocument, extensionOf, fold } = require('./search-text');

const SCHEMA_VERSION = 1;
const STAT_BATCH = 32;
const SUBTREE_SCANS = 2;
const CHUNK_CHARS = 128 * 1024;
// More than the longest query, so a match across two chunks is whole in one of them.
const CHUNK_OVERLAP = 512;
// A file that keeps changing (a log) is read again at most this often.
const REREAD_MS = 30 * 1000;
const WATCH_DELAY_MS = 200;
const WATCH_BURST = 2000;
const MAX_RELISTS = 20;

const FILE = 0;
const FOLDER = 1;
const OTHER = 2; // links, devices: found by name, never opened

const TEXT_PENDING = 0;
const TEXT_DONE = 1;
const TEXT_NONE = 2;
const TEXT_UNREADABLE = 3; // locked or denied: tried again at the next full scan

process.on('uncaughtException', (err) => {
  parentPort.postMessage({ type: 'fatal', damaged: isDamaged(err), message: err && err.stack ? err.stack : String(err) });
  process.exit(1);
});

const db = openDatabase(workerData.dbFile);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA journal_size_limit = 67108864');

const version = db.prepare('PRAGMA user_version').get().user_version;
if (version === 0) {
  transact(db, () => db.exec(`
    CREATE TABLE scopes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL UNIQUE,
      volume TEXT,
      scannedAt INTEGER
    );
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope INTEGER NOT NULL,
      parent TEXT NOT NULL,
      fold TEXT NOT NULL,
      name TEXT NOT NULL,
      kind INTEGER NOT NULL,
      size INTEGER NOT NULL,
      mtime REAL NOT NULL,
      text INTEGER NOT NULL,
      textAt INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX entries_place ON entries (scope, parent, fold, name);
    CREATE INDEX entries_pending ON entries (scope, mtime) WHERE text = 0;
    CREATE TABLE texts (id INTEGER PRIMARY KEY AUTOINCREMENT, entry INTEGER NOT NULL, page INTEGER, body TEXT);
    CREATE INDEX texts_entry ON texts (entry);
    CREATE VIRTUAL TABLE names USING fts5(name, content='', contentless_delete=1, tokenize='trigram');
    CREATE VIRTUAL TABLE words USING fts5(body, content='', contentless_delete=1, tokenize='trigram');
    PRAGMA user_version = ${SCHEMA_VERSION};
  `));
} else if (version !== SCHEMA_VERSION) {
  parentPort.postMessage({ type: 'fatal', damaged: true, message: `made by another version (${version})` });
  process.exit(1);
}

// Everything below a folder: params are scope, path, path + '/', path + '0' ('0' follows '/').
const BELOW = 'scope = ? AND (parent = ? OR (parent >= ? AND parent < ?))';
const below = (scopeId, p) => (p === '/' ? [scopeId, '/', '/', '0'] : [scopeId, p, `${p}/`, `${p}0`]);

const sql = {
  scope: db.prepare('SELECT * FROM scopes WHERE key = ?'),
  scopeKeys: db.prepare('SELECT id, key FROM scopes'),
  addScope: db.prepare('INSERT INTO scopes (key) VALUES (?)'),
  scanned: db.prepare('UPDATE scopes SET scannedAt = ?, volume = ? WHERE id = ?'),
  dropScope: db.prepare('DELETE FROM scopes WHERE id = ?'),
  one: db.prepare('SELECT * FROM entries WHERE scope = ? AND parent = ? AND fold = ? AND name = ?'),
  byId: db.prepare('SELECT * FROM entries WHERE id = ?'),
  sameFold: db.prepare('SELECT * FROM entries WHERE scope = ? AND parent = ? AND fold = ?'),
  children: db.prepare('SELECT * FROM entries WHERE scope = ? AND parent = ?'),
  any: db.prepare('SELECT 1 AS x FROM entries WHERE scope = ? LIMIT 1'),
  count: db.prepare('SELECT COUNT(*) AS n FROM entries WHERE scope = ?'),
  add: db.prepare('INSERT INTO entries (scope, parent, fold, name, kind, size, mtime, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  restat: db.prepare('UPDATE entries SET size = ?, mtime = ?, text = ? WHERE id = ?'),
  place: db.prepare('UPDATE entries SET scope = ?, parent = ?, fold = ?, name = ?, text = ? WHERE id = ?'),
  moveBelow: db.prepare(`UPDATE entries SET scope = ?, parent = ? || substr(parent, ?) WHERE ${BELOW}`),
  addName: db.prepare('INSERT INTO names (rowid, name) VALUES (?, ?)'),
  dropName: db.prepare('DELETE FROM names WHERE rowid = ?'),
  drop: db.prepare('DELETE FROM entries WHERE id = ?'),
  dropWords: db.prepare('DELETE FROM words WHERE rowid IN (SELECT id FROM texts WHERE entry = ?)'),
  dropTexts: db.prepare('DELETE FROM texts WHERE entry = ?'),
  addText: db.prepare('INSERT INTO texts (entry, page, body) VALUES (?, ?, ?)'),
  addWords: db.prepare('INSERT INTO words (rowid, body) VALUES (?, ?)'),
  setText: db.prepare('UPDATE entries SET text = ?, textAt = ? WHERE id = ?'),
  retryUnreadable: db.prepare(`UPDATE entries SET text = ${TEXT_PENDING}, textAt = 0 WHERE scope = ? AND text = ${TEXT_UNREADABLE}`),
  nextPending: db.prepare(`SELECT id FROM entries WHERE scope = ? AND text = ${TEXT_PENDING} AND textAt <= ? ORDER BY mtime DESC LIMIT 1`),
  anyPending: db.prepare(`SELECT 1 AS x FROM entries WHERE scope = ? AND text = ${TEXT_PENDING} LIMIT 1`),
  dropBelow: [
    `DELETE FROM words WHERE rowid IN (SELECT t.id FROM texts t JOIN entries e ON e.id = t.entry WHERE ${BELOW})`,
    `DELETE FROM texts WHERE entry IN (SELECT id FROM entries WHERE ${BELOW})`,
    `DELETE FROM names WHERE rowid IN (SELECT id FROM entries WHERE ${BELOW})`,
    `DELETE FROM entries WHERE ${BELOW}`,
  ].map((s) => db.prepare(s)),
};

const scopes = new Map(); // key -> { id, key, root, kind, ready, watcher, dirty, dirtyTimer, scanQueued, dropped }

const join = (parent, name) => (parent === '/' ? `/${name}` : `${parent}/${name}`);
const split = (p) => p.split('/').filter(Boolean);
const parentOf = (p) => `/${split(p).slice(0, -1).join('/')}`;
const nameOf = (p) => split(p).pop();
const absolute = (scope, p) => path.join(scope.root, ...split(p));
const isMissing = (err) => err.code === 'ENOENT' || err.code === 'ENOTDIR';
const kindOf = (st) => (st.isDirectory() ? FOLDER : st.isFile() ? FILE : OTHER);
const log = (level, message) => parentPort.postMessage({ type: 'log', level, message });
const rowAt = (scope, p) => sql.one.get(scope.id, parentOf(p), fold(nameOf(p)), nameOf(p));

function hasText(name, kind, size) {
  if (kind !== FILE || size === 0) return false;
  return isTextFile(name) ? size <= MAX_TEXT_BYTES : isDocument(name) && size <= DOC_LIMITS.docBytes;
}

// ---- Rows. All synchronous, so nothing interleaves with them. ----

function dropText(id) {
  sql.dropWords.run(id);
  sql.dropTexts.run(id);
}

function removeRow(row) {
  if (row.kind === FOLDER) {
    const args = below(row.scope, join(row.parent, row.name));
    for (const statement of sql.dropBelow) statement.run(...args);
  }
  dropText(row.id);
  sql.dropName.run(row.id);
  sql.drop.run(row.id);
}

function clearScope(scopeId) {
  for (const statement of sql.dropBelow) statement.run(...below(scopeId, '/'));
}

// Returns whether the row is new.
function putRow(scope, parent, name, st) {
  const kind = kindOf(st);
  const size = kind === FILE ? st.size : 0;
  let row = sql.one.get(scope.id, parent, fold(name), name);
  if (row && row.kind !== kind) {
    removeRow(row);
    row = null;
  }
  const readable = hasText(name, kind, size);
  if (!row) {
    const text = readable ? TEXT_PENDING : TEXT_NONE;
    const id = Number(sql.add.run(scope.id, parent, fold(name), name, kind, size, st.mtimeMs, text).lastInsertRowid);
    sql.addName.run(id, name.normalize('NFC'));
    if (readable) wakeReader();
    return true;
  }
  if (row.size !== size || row.mtime !== st.mtimeMs) {
    if (!readable && row.text !== TEXT_NONE) dropText(row.id);
    sql.restat.run(size, st.mtimeMs, readable ? TEXT_PENDING : TEXT_NONE, row.id);
    if (readable) wakeReader();
  }
  return false;
}

// Carries an item and everything in it to its new place, with the text already read.
function moveRows(from, to) {
  if (from.scope === to.scope && from.path === to.path) return;
  const row = rowAt(from.scope, from.path);
  if (!row) return;
  const stale = rowAt(to.scope, to.path);
  if (stale) removeRow(stale);
  const name = nameOf(to.path);
  if (name !== row.name) {
    sql.dropName.run(row.id);
    sql.addName.run(row.id, name.normalize('NFC'));
  }
  let { text } = row;
  if (extensionOf(name) !== extensionOf(row.name)) {
    dropText(row.id);
    text = hasText(name, row.kind, row.size) ? TEXT_PENDING : TEXT_NONE;
  }
  sql.place.run(to.scope.id, parentOf(to.path), fold(name), name, text, row.id);
  if (row.kind === FOLDER) {
    // substr() counts characters, not UTF-16 units.
    sql.moveBelow.run(to.scope.id, to.path, [...from.path].length + 1, ...below(from.scope.id, from.path));
  }
  if (text === TEXT_PENDING) wakeReader();
}

// ---- Scans ----

// Changes reported while scans run. A listing made before one of them may be out of date by
// the time it is written, so it is made again.
let reported = [];
let reportCount = 0;
let scansRunning = 0;

function noteReported(scope, p) {
  reportCount++;
  if (scansRunning > 0) reported.push({ n: reportCount, scope, parent: parentOf(p), path: p });
}

function reportedSince(mark, scope, dir) {
  return reported.some((c) => c.n > mark && c.scope === scope
    && (c.parent === dir || c.path === dir || c.path === '/' || dir.startsWith(`${c.path}/`)));
}

// { items: [{ name, st }], unsure: names that are there but can't be examined }
async function listFolder(scope, dir) {
  const abs = absolute(scope, dir);
  const names = (await fs.promises.readdir(abs)).filter((name) => !isHiddenSystemEntry(name));
  const items = [];
  const unsure = new Set();
  for (let i = 0; i < names.length; i += STAT_BATCH) {
    await Promise.all(names.slice(i, i + STAT_BATCH).map(async (name) => {
      try {
        items.push({ name, st: await fs.promises.lstat(path.join(abs, name)) });
      } catch (err) {
        if (!isMissing(err)) unsure.add(name);
      }
    }));
  }
  return { items, unsure };
}

// Makes the rows of one folder match the disk. Returns the folders in it, or throws when it
// can't be listed.
async function scanFolder(scope, dir) {
  for (let attempt = 0; ; attempt++) {
    const mark = reportCount;
    const { items, unsure } = await listFolder(scope, dir);
    if (scope.dropped) return [];
    if (attempt < MAX_RELISTS && reportedSince(mark, scope, dir)) continue;
    // An unmounted drive can leave its empty folder behind.
    if (dir === '/' && scope.kind === 'drive' && items.length === 0 && unsure.size === 0) {
      throw Object.assign(new Error('nothing there'), { code: 'ENOENT' });
    }
    const folders = [];
    transact(db, () => {
      const listed = new Set(unsure);
      for (const { name, st } of items) {
        listed.add(name);
        const isNew = putRow(scope, dir, name, st);
        if (st.isDirectory()) folders.push({ path: join(dir, name), isNew });
      }
      for (const row of sql.children.all(scope.id, dir)) if (!listed.has(row.name)) removeRow(row);
    });
    return folders;
  }
}

// Scans start and, below it, every folder (deep) or only those the index didn't know.
async function scanTree(scope, start, deep) {
  scansRunning++;
  try {
    const stack = [start];
    while (stack.length && !scope.dropped) {
      const dir = stack.pop();
      let folders;
      try {
        folders = await scanFolder(scope, dir);
      } catch (err) {
        if (!isDiskError(err)) throw err;
        if (dir === start) return err;
        continue;
      }
      for (const folder of folders) if (deep || folder.isNew) stack.push(folder.path);
    }
    return null;
  } finally {
    if (--scansRunning === 0) reported = [];
  }
}

// Anything else (the database, a bug) must end the thread, not pass for an unreadable file.
function isDiskError(err) {
  return !!err.syscall || isMissing(err);
}

let subtreeSlots = SUBTREE_SCANS;
const subtreeQueue = [];
async function scanSubtree(scope, dir, deep) {
  if (subtreeSlots > 0) subtreeSlots--;
  else await new Promise((resolve) => subtreeQueue.push(resolve));
  try {
    await scanTree(scope, dir, deep);
  } finally {
    const next = subtreeQueue.shift();
    if (next) next();
    else subtreeSlots++;
  }
}

async function volumeOf(root) {
  try { return String((await fs.promises.stat(root, { bigint: true })).dev); } catch { return null; }
}

function setReady(scope, ready) {
  if (scope.ready === ready) return;
  scope.ready = ready;
  parentPort.postMessage({ type: ready ? 'ready' : 'not-ready', key: scope.key });
  if (ready) wakeReader();
}

let fullScans = Promise.resolve();
function queueFullScan(scope) {
  if (scope.scanQueued || scope.dropped) return;
  scope.scanQueued = true;
  fullScans = fullScans.then(() => fullScan(scope));
}

async function fullScan(scope) {
  scope.scanQueued = false;
  if (scope.dropped) return;
  const startedAt = Date.now();
  const first = !sql.scope.get(scope.key).scannedAt;
  startWatching(scope);
  sql.retryUnreadable.run(scope.id);
  const problem = await scanTree(scope, '/', true);
  if (scope.dropped) return;
  if (problem) {
    // An account that has stored nothing yet has no folder. Any other root that can't be
    // read is taken for unplugged, and its rows are kept for when it is back.
    const known = !!sql.any.get(scope.id);
    const empty = isMissing(problem) && (!known || (scope.kind === 'internal' && fs.existsSync(path.dirname(scope.root))));
    if (!empty) {
      log('debug', `[Search] Could not scan ${scope.root}: ${problem.message}`);
      return;
    }
    if (known) transact(db, () => clearScope(scope.id));
  }
  const volume = await volumeOf(scope.root);
  if (scope.dropped) return;
  sql.scanned.run(Date.now(), volume, scope.id);
  setReady(scope, true);
  log(first ? 'info' : 'debug', `[Search] ${first ? 'Indexed' : 'Checked'} ${sql.count.get(scope.id).n} item(s) in ${scope.root} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
}

// ---- Reported changes ----

async function isOnline(scope) {
  try {
    if (scope.kind === 'internal') return (await fs.promises.stat(scope.root)).isDirectory();
    return (await fs.promises.readdir(scope.root)).length > 0;
  } catch (err) {
    return scope.kind === 'internal' && isMissing(err) && fs.existsSync(path.dirname(scope.root));
  }
}

// The name an item really has. Where case doesn't matter, a path may spell it differently
// from the disk, and a rename may change nothing else.
async function trueName(scope, parent, name) {
  const alike = sql.sameFold.all(scope.id, parent, fold(name));
  if (alike.every((row) => row.name === name)) return name;
  let names;
  try { names = await fs.promises.readdir(absolute(scope, parent)); } catch { return name; }
  const present = new Set(names);
  transact(db, () => { for (const row of alike) if (!present.has(row.name)) removeRow(row); });
  if (present.has(name)) return name;
  try { await fs.promises.lstat(path.join(absolute(scope, parent), name)); } catch { return name; }
  return names.find((n) => fold(n) === fold(name)) || name;
}

// Looks at one path and makes its rows match. Resolves to the scan of a folder that needs
// one ('deep': any folder; else only one that is new), which the caller needn't wait for.
async function resync(scope, p, deep) {
  if (scope.dropped) return null;
  if (p === '/') return { done: scanSubtree(scope, '/', deep) };
  const segments = split(p);
  if (segments.some(isHiddenSystemEntry)) return null;
  let parent = '/';
  for (let i = 0; i < segments.length; i++) {
    const last = i === segments.length - 1;
    const name = await trueName(scope, parent, segments[i]);
    let st;
    try {
      st = await fs.promises.lstat(absolute(scope, join(parent, name)));
    } catch (err) {
      if (!isMissing(err) || !(await isOnline(scope)) || scope.dropped) return null;
      const row = sql.one.get(scope.id, parent, fold(name), name);
      if (row) transact(db, () => removeRow(row));
      return null;
    }
    if (scope.dropped) return null;
    if (!last && !st.isDirectory()) return null; // through a link: not part of this tree
    const isNew = transact(db, () => putRow(scope, parent, name, st));
    parent = join(parent, name);
    if (last && st.isDirectory() && (deep || isNew)) return { done: scanSubtree(scope, parent, true) };
    if (last && !st.isDirectory()) {
      const row = rowAt(scope, parent);
      if (row && row.text === TEXT_PENDING && (deep || row.textAt === 0)) readSoon(row.id);
    }
  }
  return null;
}

// One at a time, in the order they were reported.
let lane = Promise.resolve();
function inOrder(fn) {
  lane = lane.then(fn);
  return lane;
}

// How many reports of each path are waiting. Only the last one looks: it sees the outcome of
// them all, and one change is often reported more than once.
const waiting = new Map();
const waitingKey = (scope, p) => `${scope.id} ${p}`;

function expect(scope, p) {
  noteReported(scope, p);
  const key = waitingKey(scope, p);
  waiting.set(key, (waiting.get(key) || 0) + 1);
}

async function resyncLast(scope, p, deep) {
  const key = waitingKey(scope, p);
  const left = waiting.get(key) - 1;
  if (left > 0) {
    waiting.set(key, left);
    return null;
  }
  waiting.delete(key);
  return resync(scope, p, deep);
}

function applyBatch({ id, moves, paths }) {
  const at = ({ key, path: p }) => ({ scope: scopes.get(key), path: p });
  const known = (place) => !!place.scope;
  const places = paths.map(at).filter(known);
  for (const { scope, path: p } of places) expect(scope, p);
  inOrder(async () => {
    const wanted = moves.map((m) => ({ from: at(m.from), to: at(m.to) })).filter((m) => known(m.from) && known(m.to));
    if (wanted.length) transact(db, () => { for (const m of wanted) moveRows(m.from, m.to); });
    const scans = [];
    for (const { scope, path: p } of places) {
      const scan = await resyncLast(scope, p, true);
      if (scan) scans.push(scan.done);
    }
    parentPort.postMessage({ type: 'placed', id });
    Promise.all(scans).then(() => parentPort.postMessage({ type: 'applied', id }));
  });
}

// ---- Changes made outside Velocity ----

function startWatching(scope) {
  if (!scope.watch || scope.watcher || scope.dropped) return;
  let watcher;
  try {
    watcher = fs.watch(scope.root, { recursive: true, persistent: false });
  } catch {
    return; // no such folder yet: tried again at the next scan
  }
  scope.watcher = watcher;
  watcher.on('change', (event, filename) => {
    // No name: too much happened at once for the system to say what.
    const p = filename ? `/${String(filename).split(path.sep).filter(Boolean).join('/')}` : null;
    if (p && split(p).some(isHiddenSystemEntry)) return;
    if (!p) scope.dirty.clear();
    scope.dirty.add(p || '/');
    if (!scope.dirtyTimer) scope.dirtyTimer = setTimeout(() => flushWatched(scope), WATCH_DELAY_MS);
  });
  watcher.on('error', () => stopWatching(scope));
}

function stopWatching(scope) {
  if (scope.watcher) scope.watcher.close();
  scope.watcher = null;
  clearTimeout(scope.dirtyTimer);
  scope.dirtyTimer = null;
  scope.dirty.clear();
}

function flushWatched(scope) {
  scope.dirtyTimer = null;
  const paths = [...scope.dirty];
  scope.dirty.clear();
  if (paths.includes('/') || paths.length > WATCH_BURST) {
    noteReported(scope, '/');
    queueFullScan(scope);
    return;
  }
  for (const p of paths) {
    noteReported(scope, p);
    inOrder(() => resync(scope, p, false).then(() => {}));
  }
}

// ---- File text ----

const soon = [];
let wakeUp = null;

function wakeReader() {
  if (wakeUp) wakeUp();
}

function readSoon(id) {
  soon.push(id);
  wakeReader();
}

const canRead = (scopeId) => [...scopes.values()].find((s) => s.id === scopeId && s.ready && !s.dropped);

function nextToRead() {
  while (soon.length) {
    const row = sql.byId.get(soon.shift());
    if (row && row.text === TEXT_PENDING && canRead(row.scope)) return row;
  }
  for (const scope of scopes.values()) {
    if (!scope.ready) continue;
    const next = sql.nextPending.get(scope.id, Date.now() - REREAD_MS);
    if (next) return sql.byId.get(next.id);
  }
  return null;
}

async function readLoop() {
  for (;;) {
    const row = nextToRead();
    if (row) {
      await readText(row);
      continue;
    }
    const unread = [...scopes.values()].some((s) => s.ready && sql.anyPending.get(s.id));
    let timer = null;
    await new Promise((resolve) => {
      wakeUp = resolve;
      if (unread) timer = setTimeout(resolve, 5000);
    });
    clearTimeout(timer);
    wakeUp = null;
  }
}

function* chunksOf(pages, isDoc, isPdf) {
  for (let i = 0; i < pages.length; i++) {
    for (let at = 0; at < pages[i].length; at += CHUNK_CHARS) {
      const body = pages[i].slice(at, at + CHUNK_CHARS + CHUNK_OVERLAP);
      // Only documents keep their text, for the snippet: getting it again means parsing.
      yield { page: isPdf ? i + 1 : null, body, kept: isDoc ? body : null };
    }
  }
}

async function readText(row) {
  const scope = canRead(row.scope);
  const place = join(row.parent, row.name);
  const file = absolute(scope, place);
  const isDoc = isDocument(row.name);
  const giveUp = () => sql.setText.run(TEXT_UNREADABLE, Date.now(), row.id);

  let pages;
  try {
    const before = await fs.promises.lstat(file);
    if (kindOf(before) !== FILE || before.size !== row.size || before.mtimeMs !== row.mtime) {
      sql.setText.run(TEXT_PENDING, Date.now(), row.id);
      inOrder(() => resync(scope, place, false).then(() => {}));
      await lane;
      return;
    }
    if (isDoc) {
      const { pages: found, problem } = await extractPages(file);
      if (problem) log('debug', `[Search] Can't read ${file}: ${problem}`);
      pages = found || [];
    } else {
      // Without its NULs, UTF-16 text mostly reads like any other.
      pages = [(await fs.promises.readFile(file, 'utf8')).replaceAll('\0', '')];
    }
    const after = await fs.promises.lstat(file);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      sql.setText.run(TEXT_PENDING, Date.now(), row.id);
      return;
    }
  } catch (err) {
    if (!isDiskError(err)) throw err;
    giveUp();
    if (isMissing(err)) inOrder(() => resync(scope, place, false).then(() => {}));
    return;
  }

  // Written in steps, so changes and searches aren't held up by a big file. The row can be
  // changed or removed between them.
  const same = () => {
    const now = sql.byId.get(row.id);
    return !!now && now.text === TEXT_PENDING && now.size === row.size && now.mtime === row.mtime && now.name === row.name;
  };
  if (!same()) return;
  transact(db, () => dropText(row.id));
  let found = false;
  for (const { page, body, kept } of chunksOf(pages.map((p) => p.normalize('NFC')), isDoc, extensionOf(row.name) === '.pdf')) {
    if (!same()) return;
    transact(db, () => {
      const id = Number(sql.addText.run(row.id, page, kept).lastInsertRowid);
      sql.addWords.run(id, body);
    });
    found = true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (same()) sql.setText.run(found ? TEXT_DONE : TEXT_NONE, Date.now(), row.id);
}

// ---- Messages ----

const handlers = {
  // trusted: false after a crash, when a change may have been missed.
  async scope({ key, root, kind, trusted }) {
    if (scopes.has(key)) return;
    let row = sql.scope.get(key);
    if (!row) {
      sql.addScope.run(key);
      row = sql.scope.get(key);
    }
    const scope = { id: row.id, key, root, kind, ready: false, watch: false, watcher: null, dirty: new Set(), dirtyTimer: null, scanQueued: false, dropped: false };
    scopes.set(key, scope);
    // Another disk under the same drive letter is searched the slow way until it is scanned.
    if (trusted && row.scannedAt && (kind === 'internal' || row.volume === await volumeOf(root))) setReady(scope, true);
    queueFullScan(scope);
  },
  watch({ key }) {
    const scope = scopes.get(key);
    if (!scope) return;
    scope.watch = true;
    startWatching(scope);
  },
  // Unplugged: rows stay for when it is back.
  offline({ key }) {
    const scope = scopes.get(key);
    if (!scope) return;
    scope.dropped = true;
    stopWatching(scope);
    scopes.delete(key);
  },
  drop({ key }) {
    handlers.offline({ key });
    const row = sql.scope.get(key);
    if (!row) return;
    transact(db, () => {
      clearScope(row.id);
      sql.dropScope.run(row.id);
    });
  },
  // Storage of accounts that no longer exist.
  prune({ accounts }) {
    const keep = new Set(accounts);
    for (const { key } of sql.scopeKeys.all()) {
      if (key.startsWith('internal:') && !keep.has(key)) handlers.drop({ key });
    }
  },
  scan({ key }) {
    const scope = scopes.get(key);
    if (scope) queueFullScan(scope);
  },
  // Someone opened this folder.
  look({ key, path: p }) {
    const scope = scopes.get(key);
    if (scope && scope.ready && !scope.watcher && !split(p).some(isHiddenSystemEntry)) scanSubtree(scope, p, false);
  },
  batch: applyBatch,
};

parentPort.on('message', (message) => handlers[message.type](message));
parentPort.postMessage({ type: 'open' });
readLoop();
