// access: 'restricted' opens only for the owner's session; 'public' for anyone with the link.
// type 'selection' records share several items (rec.items) and have no path/name of their own.
// type 'request' records are file requests: a folder that visitors can upload into but never
// see. For them 'restricted' means paused.
// One share per (owner, drive, path, name, kind), kind being 'request' or 'view'. The owner
// is in the key so two accounts sharing the same relative path can't collapse onto one token
// and manage each other's link.

const fs = require('fs');
const crypto = require('crypto');
const config = require('../config');
const logger = require('../logger');

const STORE_FILE = config.SHARES_FILE;

// token -> share record
const shares = new Map();

function load() {
  try {
    if (fs.existsSync(STORE_FILE)) {
      const data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      const list = Array.isArray(data) ? data : (data.shares || []);
      for (const rec of list) {
        if (rec && rec.token) shares.set(rec.token, rec);
      }
      const orphans = [...shares.values()].filter((r) => !r.ownerId).length;
      logger.info(`[Shares] Loaded ${shares.size} share link(s)${orphans ? ` (${orphans} without an owner)` : ''}.`);
    }
  } catch (err) {
    logger.error(`[Shares] Failed to load store, starting empty: ${err.message}`);
  }
}

// tmp + rename so a crash mid-write can't truncate the store.
function persist() {
  try {
    const tmp = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...shares.values()], null, 2));
    fs.renameSync(tmp, STORE_FILE);
  } catch (err) {
    logger.error(`[Shares] Failed to persist store: ${err.message}`);
  }
}

function targetKey(ownerId, drive, p, name) {
  const cleanPath = '/' + String(p == null ? '/' : p).replace(/^\/+|\/+$/g, '');
  return `${ownerId || '-'}::${drive || 'internal'}::${cleanPath}::${name}`;
}

function kindOf(rec) {
  return rec.type === 'request' ? 'request' : 'view';
}

function findByTarget(ownerId, drive, p, name, kind = 'view') {
  const key = targetKey(ownerId, drive, p, name);
  for (const rec of shares.values()) {
    if (!rec.items && kindOf(rec) === kind && targetKey(rec.ownerId, rec.drive, rec.path, rec.name) === key) return rec;
  }
  return null;
}

// Order-independent, so re-sharing the same selection finds its existing link.
function selectionKey(ownerId, drive, items) {
  return JSON.stringify(items.map((it) => targetKey(ownerId, drive, it.path, it.name)).sort());
}

function get(token) {
  return shares.get(token) || null;
}

// A record with no ownerId (pre-migration) is deliberately unmanageable rather than manageable-by-anyone.
function isOwner(rec, userId) {
  return !!(rec && userId && rec.ownerId === userId);
}

function listByOwner(ownerId) {
  return [...shares.values()].filter((r) => r.ownerId === ownerId);
}

function listRequests() {
  return [...shares.values()].filter((r) => r.type === 'request');
}

function insert(fields) {
  const rec = {
    token: crypto.randomBytes(16).toString('hex'),
    ...fields,
    access: fields.access === 'public' ? 'public' : 'restricted',
    createdAt: new Date().toISOString(),
  };
  shares.set(rec.token, rec);
  persist();
  return rec;
}

function create({ ownerId, name, path: p, drive, type, access }) {
  const existing = findByTarget(ownerId, drive, p, name);
  if (existing) return existing;
  return insert({
    ownerId: ownerId || null,
    name,
    path: p == null ? '/' : p,
    drive: drive || 'internal',
    type: type === 'folder' ? 'folder' : 'file',
    access,
  });
}

// Starts accepting files: the owner asked for an upload link, so a paused one would only confuse.
function createRequest({ ownerId, name, path: p, drive }) {
  const existing = findByTarget(ownerId, drive, p, name, 'request');
  if (existing) return existing;
  return insert({
    ownerId: ownerId || null,
    name,
    path: p == null ? '/' : p,
    drive: drive || 'internal',
    type: 'request',
    access: 'public',
    received: { files: 0, bytes: 0, lastAt: null },
  });
}

// One link for several items on one drive. items: [{ name, path, entryName }], where
// entryName is unique within the share and is the name viewers see.
function createSelection({ ownerId, drive, items, access }) {
  const key = selectionKey(ownerId, drive, items);
  for (const rec of shares.values()) {
    if (rec.items && selectionKey(rec.ownerId, rec.drive, rec.items) === key) return rec;
  }
  return insert({
    ownerId: ownerId || null,
    name: `${items.length} items`,
    drive: drive || 'internal',
    type: 'selection',
    items: items.map((it) => ({ name: it.name, path: it.path == null ? '/' : it.path, entryName: it.entryName })),
    access,
  });
}

function update(token, { access, expiresAt, passwordHash, message } = {}) {
  const rec = shares.get(token);
  if (!rec) return null;
  if (access !== undefined) rec.access = access === 'public' ? 'public' : 'restricted';
  if (expiresAt !== undefined) rec.expiresAt = expiresAt || null;
  if (passwordHash !== undefined) rec.passwordHash = passwordHash || null;
  if (message !== undefined) rec.message = message || null;
  persist();
  return rec;
}

function noteReceived(token, bytes) {
  const rec = shares.get(token);
  if (!rec) return;
  const prev = rec.received || { files: 0, bytes: 0 };
  rec.received = { files: prev.files + 1, bytes: prev.bytes + bytes, lastAt: new Date().toISOString() };
  persist();
}

function isExpired(rec, now = Date.now()) {
  return !!(rec && rec.expiresAt && Date.parse(rec.expiresAt) <= now);
}

function remove(token) {
  const ok = shares.delete(token);
  if (ok) persist();
  return ok;
}

load();

module.exports = {
  get, create, createSelection, createRequest, findByTarget, update, noteReceived, remove,
  isOwner, isExpired, listByOwner, listRequests,
};
