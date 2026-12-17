// Pinned folders and recently opened files, per account. Paths are drive-relative and
// normalized ('/' or '/Photos/2024').

const { db, now } = require('./db');

const MAX_PINS = 50;
const MAX_RECENT = 20;

db.exec(`
  CREATE TABLE IF NOT EXISTS pinned_folders (
    userId TEXT NOT NULL,
    drive TEXT NOT NULL,
    path TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    PRIMARY KEY (userId, drive, path)
  );
  CREATE TABLE IF NOT EXISTS recent_files (
    userId TEXT NOT NULL,
    drive TEXT NOT NULL,
    path TEXT NOT NULL,
    openedAt TEXT NOT NULL,
    PRIMARY KEY (userId, drive, path)
  );
`);

// On Windows a backslash is a separator too; elsewhere it can be part of a name.
const SEPARATORS = process.platform === 'win32' ? /[\\/]/ : /\//;

// '..' is resolved lexically and can't climb above the root.
function normalizePath(p) {
  const segments = [];
  for (const s of String(p == null ? '/' : p).split(SEPARATORS)) {
    if (s === '..') segments.pop();
    else if (s && s !== '.') segments.push(s);
  }
  return '/' + segments.join('/');
}

const selPins = db.prepare(`SELECT drive, path, createdAt FROM pinned_folders WHERE userId = ? ORDER BY createdAt, rowid`);
const countPins = db.prepare(`SELECT COUNT(*) AS c FROM pinned_folders WHERE userId = ?`);
const insPin = db.prepare(`INSERT OR IGNORE INTO pinned_folders (userId, drive, path, createdAt) VALUES (?, ?, ?, ?)`);
const delPin = db.prepare(`DELETE FROM pinned_folders WHERE userId = ? AND drive = ? AND path = ?`);
const hasPin = db.prepare(`SELECT 1 AS x FROM pinned_folders WHERE userId = ? AND drive = ? AND path = ?`);

const selRecent = db.prepare(`SELECT drive, path, openedAt FROM recent_files WHERE userId = ? ORDER BY openedAt DESC, rowid DESC`);
const upsertRecent = db.prepare(`
  INSERT INTO recent_files (userId, drive, path, openedAt) VALUES (?, ?, ?, ?)
  ON CONFLICT (userId, drive, path) DO UPDATE SET openedAt = excluded.openedAt
`);
const trimRecent = db.prepare(`
  DELETE FROM recent_files WHERE userId = ? AND rowid NOT IN (
    SELECT rowid FROM recent_files WHERE userId = ? ORDER BY openedAt DESC, rowid DESC LIMIT ${MAX_RECENT}
  )
`);
const delRecent = db.prepare(`DELETE FROM recent_files WHERE userId = ? AND drive = ? AND path = ?`);
const clearRecentStmt = db.prepare(`DELETE FROM recent_files WHERE userId = ?`);

const TABLES = ['pinned_folders', 'recent_files'].map((table) => ({
  byDrive: db.prepare(`SELECT rowid AS id, userId, path FROM ${table} WHERE drive = ?`),
  byUserDrive: db.prepare(`SELECT rowid AS id, userId, path FROM ${table} WHERE drive = ? AND userId = ?`),
  // OR REPLACE: a move that replaced a pinned item takes its place in the list.
  move: db.prepare(`UPDATE OR REPLACE ${table} SET drive = ?, path = ? WHERE rowid = ?`),
  removeUser: db.prepare(`DELETE FROM ${table} WHERE userId = ?`),
}));

function listPins(userId) {
  return selPins.all(userId);
}

// false when the account already has MAX_PINS.
function pin(userId, drive, p) {
  const path = normalizePath(p);
  if (hasPin.get(userId, drive, path)) return true;
  if (countPins.get(userId).c >= MAX_PINS) return false;
  insPin.run(userId, drive, path, now());
  return true;
}

function unpin(userId, drive, p) {
  delPin.run(userId, drive, normalizePath(p));
}

function listRecent(userId) {
  return selRecent.all(userId);
}

function touchRecent(userId, drive, p) {
  upsertRecent.run(userId, drive, normalizePath(p), now());
  trimRecent.run(userId, userId);
}

function removeRecent(userId, drive, p) {
  delRecent.run(userId, drive, normalizePath(p));
}

function clearRecent(userId) {
  clearRecentStmt.run(userId);
}

// An item (and everything under it) moved from one place to another. External drives are
// shared, so a move within one carries every account's entries along; anywhere else only
// the mover's, as another account's internal storage is a different tree.
function relocate({ userId, fromDrive = 'internal', fromPath, toDrive = 'internal', toPath }) {
  const from = normalizePath(fromPath);
  const to = normalizePath(toPath);
  if (from === '/' || (from === to && fromDrive === toDrive)) return;
  const everyone = fromDrive === toDrive && fromDrive !== 'internal';
  for (const t of TABLES) {
    const rows = everyone ? t.byDrive.all(fromDrive) : t.byUserDrive.all(fromDrive, userId);
    for (const row of rows) {
      if (row.path !== from && !row.path.startsWith(`${from}/`)) continue;
      t.move.run(toDrive, to + row.path.slice(from.length), row.id);
    }
  }
}

function removeUser(userId) {
  for (const t of TABLES) t.removeUser.run(userId);
}

module.exports = {
  MAX_PINS,
  MAX_RECENT,
  normalizePath,
  listPins,
  pin,
  unpin,
  listRecent,
  touchRecent,
  removeRecent,
  clearRecent,
  relocate,
  removeUser,
};
