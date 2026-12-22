// The search index, seen from the server: which trees it covers, what changed in them, and
// searching it. The work happens on two threads, search-index-worker.js (writes) and
// search-query-worker.js (reads).
//
// The index is only ever a shortcut. Whenever a tree isn't covered (first scan still running,
// index turned off or broken), search() says so and search.js walks the disk instead.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { Worker } = require('worker_threads');
const config = require('../config');
const logger = require('../logger');
const drives = require('./drives');
const userStore = require('../stores/user-store');
const { normalizePath } = require('../stores/quick-access-store');
const { IS_WINDOWS, isPathInside } = require('./paths');

const FULL_SCAN_MS = 6 * 60 * 60 * 1000;
const PLACE_MS = 2000;
const SETTLE_MS = 500;
const QUERY_TIMEOUT_MS = 10 * 1000;
const RESTART_MS = 5 * 1000;
const RESTART_MAX_MS = 10 * 60 * 1000;

const ACCOUNTS_DIR = path.join(config.CONTENT_DIR, 'u');
const INTERNAL = 'internal:';
const DRIVE = 'drive:';

let running = false;
let writer = null;
let reader = null;
let trusted = true;
let restartDelay = RESTART_MS;
let restartTimer = null;
let scanTimer = null;

const scopes = new Map();  // key -> { root, ready }
const applying = new Map(); // batch id -> { keys, placed, applied, place(), apply() }
const asking = new Map();   // query id -> resolve
let nextId = 1;
let batch = null;           // changes of the current tick, sent together

const post = (message) => { if (writer) writer.postMessage(message); };

function keyFor(driveId, userId) {
  return !driveId || driveId === 'internal' ? INTERNAL + userId : DRIVE + driveId;
}

// ---- What is covered ----

function cover(key, root) {
  if (!writer || scopes.has(key)) return;
  scopes.set(key, { root, ready: false });
  const kind = key.startsWith(INTERNAL) ? 'internal' : 'drive';
  post({ type: 'scope', key, root, kind, trusted });
  isWatchable(key).then((ok) => { if (ok && scopes.has(key)) post({ type: 'watch', key }); });
}

function coverAll() {
  if (!writer) return;
  const connected = new Set();
  for (const drive of drives.getDetectedDrives()) {
    connected.add(DRIVE + drive.id);
    cover(DRIVE + drive.id, drive.path);
  }
  for (const key of [...scopes.keys()]) {
    if (!key.startsWith(DRIVE) || connected.has(key)) continue;
    scopes.delete(key);
    post({ type: 'offline', key });
  }
  for (const user of userStore.list()) cover(INTERNAL + user.id, drives.userRootById(user.id));
}

// Windows reports changes in a whole tree cheaply, so files changed outside Velocity show up
// at once. A watched drive can't be ejected, so ones on a removable bus are left alone.
const FIXED_BUSES = new Set(['SATA', 'NVMe', 'SAS', 'RAID', 'ATA', 'SCSI', 'Storage Spaces']);
const busOf = new Map(); // letter -> Promise<boolean>
function isWatchable(key) {
  if (!IS_WINDOWS) return Promise.resolve(false);
  if (key.startsWith(INTERNAL)) return Promise.resolve(true);
  const drive = drives.getDetectedDrives().find((d) => DRIVE + d.id === key);
  const letter = drive && drive.type === 'local' && /^([A-Z]):$/i.exec(drive.letter || '');
  if (!letter) return Promise.resolve(false);
  if (!busOf.has(letter[1])) {
    busOf.set(letter[1], new Promise((resolve) => {
      const command = `(Get-Partition -DriveLetter ${letter[1]} | Get-Disk).BusType`;
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', command], { timeout: 20000, windowsHide: true },
        (err, stdout) => resolve(!err && FIXED_BUSES.has(String(stdout).trim())));
    }));
  }
  return busOf.get(letter[1]);
}

// Every covered tree absPath is in (a mount can sit inside another), with its path there.
function placesOf(absPath) {
  const places = [];
  const add = (key, root) => {
    if (!isPathInside(root, absPath)) return;
    cover(key, root);
    places.push({ key, path: `/${path.relative(root, absPath).split(path.sep).filter(Boolean).join('/')}` });
  };
  if (isPathInside(ACCOUNTS_DIR, absPath)) {
    const [id] = path.relative(ACCOUNTS_DIR, absPath).split(path.sep);
    if (id && userStore.getById(id)) add(INTERNAL + id, path.join(ACCOUNTS_DIR, id));
  }
  for (const drive of drives.getDetectedDrives()) add(DRIVE + drive.id, drive.path);
  return places;
}

// ---- What changed ----

function currentBatch() {
  if (!batch) {
    batch = { moves: [], paths: [] };
    queueMicrotask(sendBatch);
  }
  return batch;
}

// Moves are sent ahead of the paths reported with them: the old path is gone from the disk,
// and looking there first would forget what is to be carried to the new one.
function sendBatch() {
  if (!batch) return;
  const { moves, paths } = batch;
  batch = null;
  if (!writer) return;
  const id = nextId++;
  const entry = { keys: new Set(paths.map((p) => p.key)) };
  entry.placed = new Promise((resolve) => { entry.place = resolve; });
  entry.applied = new Promise((resolve) => { entry.apply = resolve; });
  applying.set(id, entry);
  post({ type: 'batch', id, moves, paths });
}

function changed(absPath) {
  if (writer) currentBatch().paths.push(...placesOf(path.resolve(absPath)));
}

function moved({ userId, fromDrive, fromPath, toDrive, toPath }) {
  if (!writer) return;
  const from = { key: keyFor(fromDrive, userId), path: normalizePath(fromPath) };
  const to = { key: keyFor(toDrive, userId), path: normalizePath(toPath) };
  const { moves, paths } = currentBatch();
  moves.push({ from, to });
  paths.push(from, to);
}

// A folder someone has opened, in case it was changed outside Velocity.
function opened(absPath) {
  if (!writer) return;
  for (const place of placesOf(absPath)) post({ type: 'look', ...place });
}

function removeAccount(userId) {
  scopes.delete(INTERNAL + userId);
  post({ type: 'drop', key: INTERNAL + userId });
}

async function within(ms, promises) {
  let timer;
  await Promise.race([Promise.all(promises), new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
  clearTimeout(timer);
}

// Resolves once everything reported so far for a tree is in the index. What is inside a
// changed folder gets less time: a huge copy needn't hold every search up.
async function settled(key) {
  sendBatch();
  const unfinished = [...applying.values()].filter((entry) => entry.keys.has(key));
  if (!unfinished.length) return;
  await within(PLACE_MS, unfinished.map((entry) => entry.placed));
  await within(SETTLE_MS, unfinished.map((entry) => entry.applied));
}

// ---- Searching ----

function ask(type, args) {
  if (!reader) return Promise.resolve(null);
  const id = nextId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(null), QUERY_TIMEOUT_MS);
    const finish = (result) => {
      clearTimeout(timer);
      asking.delete(id);
      resolve(result);
    };
    asking.set(id, finish);
    reader.postMessage({ id, type, ...args });
  });
}

// { hits: [{ path, name, kind, mtime, snippet?, page? }], truncated, unread }, or null when this
// drive has to be searched on disk. Hits may be gone from the disk by now, and `unread` is
// the first page of the files whose contents aren't in the index yet: both are for the
// caller to check.
async function search(userId, driveId, query, limit) {
  const key = keyFor(driveId, userId);
  if (!scopes.get(key)?.ready) return null;
  await settled(key);
  return ask('search', { key, query, limit });
}

// A page of unread files: { files, after }. Pass `after` back for the next page; null means
// that was the last.
function pending(userId, driveId, after) {
  return ask('pending', { key: keyFor(driveId, userId), after });
}

// ---- The threads ----

function startThreads() {
  restartTimer = null;
  if (!running) return;
  const thread = new Worker(path.join(__dirname, 'search-index-worker.js'), { workerData: { dbFile: config.SEARCH_DB_FILE } });
  writer = thread;
  thread.unref();
  let fatal = null;
  thread.on('message', (message) => {
    if (thread !== writer) return;
    switch (message.type) {
      case 'open':
        startReader();
        post({ type: 'prune', accounts: userStore.list().map((u) => INTERNAL + u.id) });
        coverAll();
        break;
      case 'ready':
      case 'not-ready': {
        const scope = scopes.get(message.key);
        if (scope) scope.ready = message.type === 'ready';
        restartDelay = RESTART_MS;
        break;
      }
      case 'placed':
        applying.get(message.id)?.place();
        break;
      case 'applied':
        applying.get(message.id)?.apply();
        applying.delete(message.id);
        break;
      case 'log':
        logger[message.level](message.message);
        break;
      case 'fatal':
        fatal = message;
        break;
    }
  });
  thread.on('error', (err) => { fatal = fatal || { message: err.message }; });
  thread.on('exit', () => {
    if (thread === writer) recover(fatal || { message: 'the thread stopped' });
  });
}

function startReader() {
  const thread = new Worker(path.join(__dirname, 'search-query-worker.js'), { workerData: { dbFile: config.SEARCH_DB_FILE } });
  reader = thread;
  thread.unref();
  let problem = 'the thread stopped';
  thread.on('message', ({ id, result, error }) => {
    if (error) logger.warn(`[Search] The index could not answer: ${error}`);
    asking.get(id)?.(error ? null : result);
    if (error && /malformed|not a database/i.test(error) && thread === reader) recover({ message: error, damaged: true });
  });
  thread.on('error', (err) => { problem = err.message; });
  thread.on('exit', () => {
    if (thread === reader) recover({ message: problem });
  });
}

async function stopThreads() {
  const threads = [writer, reader].filter(Boolean);
  writer = null;
  reader = null;
  batch = null;
  scopes.clear();
  for (const entry of applying.values()) {
    entry.place();
    entry.apply();
  }
  applying.clear();
  for (const finish of [...asking.values()]) finish(null);
  await Promise.all(threads.map((t) => t.terminate()));
}

// Searches walk the disk until the index is back. Everything is checked again before it is
// used, since changes may have been missed; a damaged index is made anew.
async function recover({ message, damaged }) {
  const delay = restartDelay;
  restartDelay = Math.min(restartDelay * 4, RESTART_MAX_MS);
  trusted = false;
  logger.warn(`[Search] The index ${damaged ? 'is unusable and will be rebuilt' : `stopped and will restart in ${Math.round(delay / 1000)}s`}: ${message}`);
  await stopThreads();
  if (!running) return;
  if (damaged) {
    for (const suffix of ['', '-wal', '-shm']) {
      await fs.promises.rm(config.SEARCH_DB_FILE + suffix, { force: true, maxRetries: 5 })
        .catch((e) => logger.error(`[Search] Could not remove ${config.SEARCH_DB_FILE}${suffix}: ${e.message}`));
    }
  }
  if (!running || writer || restartTimer) return;
  restartTimer = setTimeout(startThreads, damaged && delay === RESTART_MS ? 0 : delay);
  restartTimer.unref();
}

function start() {
  if (running || !config.SEARCH_INDEX) return;
  running = true;
  trusted = true;
  restartDelay = RESTART_MS;
  drives.onDrivesChanged(coverAll);
  startThreads();
  scanTimer = setInterval(() => {
    drives.detectExternalDrives()
      .then(coverAll)
      .then(() => { for (const key of scopes.keys()) post({ type: 'scan', key }); })
      .catch((e) => logger.warn(`[Search] Could not check the index: ${e.message}`));
  }, FULL_SCAN_MS);
  scanTimer.unref();
}

function stop() {
  running = false;
  drives.onDrivesChanged(() => {});
  clearInterval(scanTimer);
  clearTimeout(restartTimer);
  restartTimer = null;
  return stopThreads();
}

module.exports = { start, stop, changed, moved, opened, removeAccount, search, pending };
