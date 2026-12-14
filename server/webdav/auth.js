// App passwords, the only credential /dav accepts. They are long and random, so a SHA-256
// hash is safe and keeps the per-request check cheap (bcrypt would cost ~250 ms a request).

const crypto = require('crypto');
const { db, now, genId } = require('../stores/db');
const logger = require('../logger');
const userStore = require('../stores/user-store');

db.exec(`
  CREATE TABLE IF NOT EXISTS app_passwords (
    id TEXT PRIMARY KEY,
    userId TEXT NOT NULL,
    name TEXT NOT NULL,
    hash TEXT NOT NULL,
    createdAt TEXT,
    lastUsedAt TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_app_passwords_hash ON app_passwords (hash);
  CREATE INDEX IF NOT EXISTS idx_app_passwords_user ON app_passwords (userId);
`);

const MAX_PER_ACCOUNT = 50;
const MAX_NAME_LENGTH = 64;
// No 0/o or 1/l/i: the password is often read off one screen and typed on another.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const LENGTH = 24;
const GROUP = 4;
const TOUCH_INTERVAL_MS = 60 * 1000;

const insert = db.prepare(`INSERT INTO app_passwords (id, userId, name, hash, createdAt, lastUsedAt) VALUES (?, ?, ?, ?, ?, NULL)`);
const selByUser = db.prepare(`SELECT id, name, createdAt, lastUsedAt FROM app_passwords WHERE userId = ? ORDER BY createdAt ASC`);
const countByUser = db.prepare(`SELECT COUNT(*) AS c FROM app_passwords WHERE userId = ?`);
const selByHash = db.prepare(`SELECT id, userId, lastUsedAt FROM app_passwords WHERE hash = ?`);
const delOne = db.prepare(`DELETE FROM app_passwords WHERE id = ? AND userId = ?`);
const delAll = db.prepare(`DELETE FROM app_passwords WHERE userId = ?`);
const touch = db.prepare(`UPDATE app_passwords SET lastUsedAt = ? WHERE id = ?`);

// Dashes, spaces and case are ignored, so a password typed by hand still matches.
function normalize(secret) {
  return String(secret).replace(/[\s-]/g, '').toLowerCase();
}

function hashOf(secret) {
  return crypto.createHash('sha256').update(normalize(secret)).digest('hex');
}

function generateSecret() {
  let chars = '';
  for (let i = 0; i < LENGTH; i++) chars += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return chars.match(new RegExp(`.{${GROUP}}`, 'g')).join('-');
}

function nameProblem(name) {
  if (typeof name !== 'string' || !name.trim()) return 'Give the app password a name, such as the device it is for.';
  if (name.trim().length > MAX_NAME_LENGTH) return `Use at most ${MAX_NAME_LENGTH} characters for the name.`;
  return null;
}

function list(userId) {
  return selByUser.all(userId);
}

// The secret is returned once and never stored.
function create(userId, name) {
  if (countByUser.get(userId).c >= MAX_PER_ACCOUNT) {
    const err = new Error(`An account can have at most ${MAX_PER_ACCOUNT} app passwords. Revoke one you no longer use.`);
    err.code = 'too_many';
    throw err;
  }
  const secret = generateSecret();
  const entry = { id: genId(), name: name.trim(), createdAt: now(), lastUsedAt: null };
  insert.run(entry.id, userId, entry.name, hashOf(secret), entry.createdAt);
  return { entry, secret };
}

function revoke(userId, id) {
  return delOne.run(id, userId).changes > 0;
}

function revokeAll(userId) {
  return delAll.run(userId).changes;
}

// The account is re-read every time, so suspending or deleting it takes effect at once.
function verify(username, secret) {
  if (typeof username !== 'string' || typeof secret !== 'string' || !secret || secret.length > 256) return null;
  const row = selByHash.get(hashOf(secret));
  if (!row) return null;
  const user = userStore.getById(row.userId);
  if (!user || user.status !== 'active') return null;
  if (user.usernameLower !== username.trim().toLowerCase()) return null;
  const last = row.lastUsedAt ? Date.parse(row.lastUsedAt) : 0;
  if (Date.now() - last > TOUCH_INTERVAL_MS) {
    try { touch.run(now(), row.id); } catch (e) { logger.debug(`[WebDAV] Could not record app password use: ${e.message}`); }
  }
  return user;
}

module.exports = { MAX_PER_ACCOUNT, nameProblem, list, create, revoke, revokeAll, verify, generateSecret, normalize };
