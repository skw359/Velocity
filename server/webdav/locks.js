// WebDAV write locks, held in memory: a restart releases them all, and clients lock again.
// Locks belong to an account. A lock only stops other writers whose request doesn't carry
// its token, and another account can never use a token it learned.

const crypto = require('crypto');
const { IS_WINDOWS, isPathInside } = require('../files/paths');

const MAX_TIMEOUT_S = 3600;
const locks = new Map(); // token -> lock

// Windows and macOS file systems ignore case, so "A.txt" and "a.txt" are one file to lock.
const FOLD_CASE = IS_WINDOWS || process.platform === 'darwin';
function keyOf(abs) {
  return FOLD_CASE ? abs.toLowerCase() : abs;
}

function prune() {
  const now = Date.now();
  for (const [token, lock] of locks) if (lock.expires <= now) locks.delete(token);
}

// "Second-600, Infinite" -> seconds, capped at an hour.
function parseTimeout(header) {
  for (const part of String(header || '').split(',')) {
    const m = /^\s*Second-(\d+)\s*$/i.exec(part);
    if (m) return Math.max(1, Math.min(MAX_TIMEOUT_S, Number(m[1])));
    if (/^\s*Infinite\s*$/i.test(part)) return MAX_TIMEOUT_S;
  }
  return MAX_TIMEOUT_S;
}

// Locks that apply to abs itself: on it, or on a folder above it with Depth infinity.
function covering(abs) {
  prune();
  const key = keyOf(abs);
  return [...locks.values()].filter((l) => l.key === key || (l.depth === 'infinity' && isPathInside(l.key, key)));
}

function below(abs) {
  prune();
  const key = keyOf(abs);
  return [...locks.values()].filter((l) => l.key !== key && isPathInside(key, l.key));
}

function conflicting(abs, depth, scope) {
  const existing = depth === 'infinity' ? [...covering(abs), ...below(abs)] : covering(abs);
  return existing.filter((l) => scope === 'exclusive' || l.scope === 'exclusive');
}

function create({ user, abs, href, depth, scope, ownerXml, timeout }) {
  const lock = {
    token: `opaquelocktoken:${crypto.randomUUID()}`,
    userId: user.id,
    key: keyOf(abs),
    href,
    depth,
    scope,
    ownerXml: ownerXml || '',
    timeout,
    expires: Date.now() + timeout * 1000,
  };
  locks.set(lock.token, lock);
  return lock;
}

function get(token) {
  prune();
  return locks.get(token) || null;
}

function refresh(lock, timeout) {
  lock.timeout = timeout;
  lock.expires = Date.now() + timeout * 1000;
}

function remove(token) {
  locks.delete(token);
}

function removeUnder(abs) {
  const key = keyOf(abs);
  for (const [token, lock] of locks) if (isPathInside(key, lock.key)) locks.delete(token);
}

// The lock that stops this account writing, or null. `deep` also checks locks inside a
// folder (DELETE, MOVE); `member` the parent folder, whose membership a lock also protects
// (creating, deleting or renaming an item in it).
function blocking(user, tokens, abs, { deep = false, member = false, parent = null } = {}) {
  const held = (l) => l.userId === user.id && tokens.has(l.token);
  const candidates = [...covering(abs)];
  if (deep) candidates.push(...below(abs));
  if (member && parent) candidates.push(...covering(parent).filter((l) => l.key === keyOf(parent)));
  return candidates.find((l) => !held(l)) || null;
}

function clear() {
  locks.clear();
}

// The If header (RFC 4918 §10.4): optional resource tags, each followed by lists of
// conditions in parentheses. Returns { groups: [{ resource, lists: [[cond]] }], tokens }
// or null when it can't be parsed. A condition is { not, token } or { not, etag }.
function parseIf(header) {
  const src = String(header || '');
  const groups = [];
  const tokens = new Set();
  let current = null;
  let list = null;
  let not = false;
  const re = /\s*(?:(<[^>]*>)|(\()|(\))|(Not)\b|\[([^\]]*)\])/iy;
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) return null;
    pos = re.lastIndex;
    if (m[1]) {
      const value = m[1].slice(1, -1);
      if (list) {
        list.push({ not, token: value });
        if (!not) tokens.add(value);
        not = false;
      } else {
        current = { resource: value, lists: [] };
        groups.push(current);
      }
    } else if (m[2]) {
      if (list) return null;
      if (!current) { current = { resource: null, lists: [] }; groups.push(current); }
      list = [];
    } else if (m[3]) {
      if (!list || !list.length || not) return null;
      current.lists.push(list);
      list = null;
    } else if (m[4]) {
      if (!list || not) return null;
      not = true;
    } else {
      if (!list) return null;
      list.push({ not, etag: m[5] });
      not = false;
    }
  }
  if (list || !groups.length || groups.some((g) => !g.lists.length)) return null;
  return { groups, tokens };
}

function sameEtag(a, b) {
  const strip = (e) => String(e || '').trim().replace(/^W\//, '');
  return !!a && !!b && strip(a) === strip(b);
}

// True when at least one list matches. stateOf(resource | null) resolves to { abs, etag }
// for the request's own resource or a tagged one, or null when it isn't one of ours.
async function evaluateIf(parsed, stateOf) {
  for (const group of parsed.groups) {
    const state = await stateOf(group.resource);
    for (const list of group.lists) {
      const ok = list.every((c) => {
        const holds = c.token !== undefined
          ? !!state && covering(state.abs).some((l) => l.token === c.token)
          : !!state && sameEtag(state.etag, c.etag);
        return c.not ? !holds : holds;
      });
      if (ok) return true;
    }
  }
  return false;
}

module.exports = {
  MAX_TIMEOUT_S, parseTimeout, covering, conflicting, create, get, refresh, remove, removeUnder,
  blocking, clear, parseIf, evaluateIf,
};
