// Deleted and replaced items, kept for restoring. Each is renamed into a trash folder on its
// own volume (content/.trash/<account>, or <drive>/.velocity-trash/<account>), stored under
// its record's id.
//
// The record is written before the item moves, so a crash never leaves an item without a
// record: a folder with none is garbage from an interrupted purge, and the startup sweep
// removes it.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const logger = require('../logger');
const drives = require('./drives');
const dirSize = require('./dir-size');
const { db, now, genId } = require('../stores/db');
const { changed } = require('./changes');
const { isPathInside, ensureDir, findFreeTransferName } = require('./paths');

const INTERNAL_TRASH_DIR = path.join(config.CONTENT_DIR, '.trash');
const EXTERNAL_TRASH_NAME = '.velocity-trash';

db.exec(`
  CREATE TABLE IF NOT EXISTS trash_items (
    id TEXT PRIMARY KEY,
    user TEXT NOT NULL,
    drive TEXT NOT NULL,
    originalPath TEXT NOT NULL,
    name TEXT NOT NULL,
    itemType TEXT,
    size INTEGER,
    reason TEXT,
    deletedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_trash_user ON trash_items (user, deletedAt);
`);

const insertRow = db.prepare(`
  INSERT OR IGNORE INTO trash_items (id,user,drive,originalPath,name,itemType,size,reason,deletedAt)
  VALUES (@id,@user,@drive,@originalPath,@name,@itemType,@size,@reason,@deletedAt)
`);
const selRow = db.prepare(`SELECT * FROM trash_items WHERE id = ?`);
const selUserRow = db.prepare(`SELECT * FROM trash_items WHERE id = ? AND user = ?`);
const selUserRows = db.prepare(`SELECT * FROM trash_items WHERE user = ? ORDER BY deletedAt DESC`);
const selExpired = db.prepare(`SELECT * FROM trash_items WHERE deletedAt < ?`);
const delRow = db.prepare(`DELETE FROM trash_items WHERE id = ?`);
const sumSizes = db.prepare(`SELECT COALESCE(SUM(size), 0) AS size FROM trash_items WHERE user = ? AND drive = ?`);
const setSize = db.prepare(`UPDATE trash_items SET size = ? WHERE id = ?`);

class TrashError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function trashRoot(driveId, userId) {
  if (!drives.userRootById(userId)) return null; // also validates the id as a path segment
  if (!driveId || driveId === 'internal') return path.join(INTERNAL_TRASH_DIR, userId);
  const root = drives.getDriveRoot(driveId, { id: userId });
  return root ? path.join(root, EXTERNAL_TRASH_NAME, userId) : null;
}

// null when the drive isn't plugged in. Drive roots outlive an unplugged drive, so the root
// itself is checked.
function storedPath(row) {
  const root = trashRoot(row.drive, row.user);
  if (!root) return null;
  if (row.drive !== 'internal' && !exists(drives.getDriveRoot(row.drive, { id: row.user }))) return null;
  return path.join(root, row.id);
}

// Ids whose record exists but whose item may not have moved yet.
const moving = new Set();

// The same key gives the same id, so a resumed operation finds its first attempt's record.
function idFor(userId, key) {
  return key ? crypto.createHash('sha256').update(`${userId}\0${key}`).digest('hex').slice(0, 32) : genId();
}

function normalizeDir(dir) {
  const parts = String(dir || '/').replace(/\\/g, '/').split('/').filter((p) => p && p !== '.');
  return `/${parts.join('/')}`;
}

function exists(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

// Copy-then-remove across volumes (a folder that is itself a mount point).
async function relocate(from, to) {
  try {
    await fs.promises.rename(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    try {
      await fs.promises.cp(from, to, { recursive: true, force: true, verbatimSymlinks: true });
    } catch (copyErr) {
      await fs.promises.rm(to, { recursive: true, force: true }).catch(() => {});
      throw copyErr;
    }
    await fs.promises.rm(from, { recursive: true, force: true });
  }
}

// Returns the record, or null when there was nothing to move. An item already inside a trash
// folder (reachable by path on an external drive) is deleted for good instead.
async function moveToTrash({ userId, drive = 'internal', dir = '/', name, fullPath, reason = 'deleted', key = null }) {
  const root = trashRoot(drive, userId);
  if (!root) throw new TrashError(400, 'This drive has no trash.');
  const base = path.dirname(root);
  if (isPathInside(base, fullPath) || isPathInside(fullPath, base)) {
    await fs.promises.rm(fullPath, { recursive: true, force: true });
    return null;
  }

  const id = idFor(userId, key);
  const dest = path.join(root, id);
  const earlier = selRow.get(id);
  if (earlier && exists(dest)) return earlier; // a resumed attempt: already moved

  let stats;
  try {
    stats = await fs.promises.lstat(fullPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    if (earlier) delRow.run(id);
    return null;
  }

  const row = earlier || {
    id,
    user: userId,
    drive: drive || 'internal',
    originalPath: normalizeDir(dir),
    name,
    itemType: stats.isDirectory() ? 'folder' : 'file',
    size: stats.isDirectory() ? null : stats.size,
    reason,
    deletedAt: now(),
  };
  moving.add(id);
  try {
    if (!earlier) insertRow.run(row);
    await ensureDir(root);
    await relocate(fullPath, dest);
  } catch (err) {
    delRow.run(id);
    throw err;
  } finally {
    moving.delete(id);
  }

  changed(fullPath);
  if (row.itemType === 'folder' && row.size == null) {
    dirSize.measure(dest)
      .then(({ size }) => setSize.run(size, id))
      .catch((e) => logger.debug(`[Trash] Could not size ${dest}: ${e.message}`));
  }
  logger.info(`[Trash] ${reason === 'replaced' ? 'Set aside replaced' : 'Moved to trash'}: ${path.posix.join(row.originalPath, row.name)} [Drive: ${row.drive}]`);
  return row;
}

function has(userId, key) {
  const row = selRow.get(idFor(userId, key));
  if (!row || row.user !== userId) return false;
  const p = storedPath(row);
  return !!p && exists(p);
}

function driveConnected(row) {
  return !!storedPath(row);
}

function publicShape(row, available) {
  const expiresAt = config.TRASH_RETENTION_DAYS > 0
    ? new Date(Date.parse(row.deletedAt) + config.TRASH_RETENTION_DAYS * 86400000).toISOString()
    : null;
  return {
    id: row.id,
    name: row.name,
    originalPath: row.originalPath,
    drive: row.drive,
    driveName: drives.driveName(row.drive),
    itemType: row.itemType,
    size: row.size,
    reason: row.reason,
    deletedAt: row.deletedAt,
    expiresAt,
    available,
  };
}

// A record whose item is gone (an interrupted delete, or removed by hand) is dropped.
function list(user) {
  const items = [];
  for (const row of selUserRows.all(user.id)) {
    if (moving.has(row.id) || !drives.canReadDrive(row.drive, user)) continue;
    const p = storedPath(row);
    if (!p) {
      items.push(publicShape(row, false));
      continue;
    }
    if (!exists(p)) {
      delRow.run(row.id);
      continue;
    }
    items.push(publicShape(row, true));
  }
  return items;
}

// A trashed folder counts once it has been measured, moments after it moved.
function usedBy(userId, drive) {
  return sumSizes.get(userId, drive).size;
}

function ownRow(user, id) {
  const row = typeof id === 'string' ? selUserRow.get(id, user.id) : null;
  if (!row) throw new TrashError(404, 'That item is no longer in the trash.');
  return row;
}

function requireWritable(row, user) {
  if (!drives.canWriteDrive(row.drive, user)) {
    throw new TrashError(403, 'This drive is read-only for your account.');
  }
}

async function restore(user, id) {
  const row = ownRow(user, id);
  requireWritable(row, user);
  const from = storedPath(row);
  if (!from) throw new TrashError(409, `${drives.driveName(row.drive)} isn't connected.`);
  if (moving.has(row.id)) throw new TrashError(409, 'That item is still being moved to the trash.');
  if (!exists(from)) {
    delRow.run(row.id);
    throw new TrashError(404, 'That item is no longer in the trash.');
  }

  const targetDir = drives.getSafePath(row.originalPath, row.drive, user);
  if (!targetDir) throw new TrashError(400, 'The original location is no longer valid.');
  try {
    await ensureDir(targetDir);
    if (!fs.statSync(targetDir).isDirectory()) throw new Error('not a folder');
  } catch {
    throw new TrashError(409, `Couldn't recreate ${row.originalPath}: something else has that name now.`);
  }

  let name = row.name;
  if (exists(path.join(targetDir, name))) name = findFreeTransferName(targetDir, row.name, row.itemType === 'folder');
  const to = path.join(targetDir, name);
  await relocate(from, to);
  delRow.run(row.id);
  changed(to);
  logger.info(`[Trash] Restored ${path.posix.join(row.originalPath, name)} [Drive: ${row.drive}]`);
  return { name, path: row.originalPath, drive: row.drive };
}

async function erase(row) {
  const p = storedPath(row);
  delRow.run(row.id);
  if (p) await fs.promises.rm(p, { recursive: true, force: true });
}

async function purge(user, id) {
  const row = ownRow(user, id);
  requireWritable(row, user);
  if (!driveConnected(row)) throw new TrashError(409, `${drives.driveName(row.drive)} isn't connected.`);
  await erase(row);
}

// Items on an unplugged drive keep their records until the drive is back.
async function empty(user) {
  let removed = 0;
  for (const row of selUserRows.all(user.id)) {
    if (moving.has(row.id) || !drives.canWriteDrive(row.drive, user) || !driveConnected(row)) continue;
    await erase(row);
    removed++;
  }
  return removed;
}

async function removeAccount(userId) {
  for (const row of selUserRows.all(userId)) {
    await erase(row).catch((e) => logger.warn(`[Trash] Could not remove ${row.id}: ${e.message}`));
  }
  const root = trashRoot('internal', userId);
  if (root) await fs.promises.rm(root, { recursive: true, force: true });
}

async function purgeExpired(days = config.TRASH_RETENTION_DAYS) {
  if (!(days > 0)) return 0;
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  let removed = 0;
  for (const row of selExpired.all(cutoff)) {
    if (moving.has(row.id) || !driveConnected(row)) continue;
    try {
      await erase(row);
      removed++;
    } catch (e) {
      logger.warn(`[Trash] Could not remove expired item ${row.id}: ${e.message}`);
    }
  }
  if (removed) logger.info(`[Trash] Removed ${removed} item(s) older than ${days} days.`);
  return removed;
}

async function sweepOrphans() {
  let accounts;
  try { accounts = await fs.promises.readdir(INTERNAL_TRASH_DIR); } catch { return 0; }
  let removed = 0;
  for (const account of accounts) {
    const root = path.join(INTERNAL_TRASH_DIR, account);
    let entries;
    try { entries = await fs.promises.readdir(root); } catch { continue; }
    for (const entry of entries) {
      const row = selRow.get(entry);
      if (row && row.user === account && row.drive === 'internal') continue;
      await fs.promises.rm(path.join(root, entry), { recursive: true, force: true }).catch(() => {});
      removed++;
    }
  }
  if (removed) logger.info(`[Trash] Removed ${removed} leftover item(s) with no trash record.`);
  return removed;
}

let timer = null;

function start() {
  if (timer) return;
  const run = () => purgeExpired().catch((e) => logger.error(`[Trash] Expiry failed: ${e.message}`));
  sweepOrphans().catch((e) => logger.error(`[Trash] Sweep failed: ${e.message}`)).then(run);
  timer = setInterval(run, 6 * 60 * 60 * 1000);
  timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  EXTERNAL_TRASH_NAME,
  TrashError,
  trashRoot,
  moveToTrash,
  has,
  list,
  usedBy,
  restore,
  purge,
  empty,
  removeAccount,
  purgeExpired,
  sweepOrphans,
  start,
  stop,
};
