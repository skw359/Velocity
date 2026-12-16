// Finds files with identical contents under one root, for duplicates.js, which starts a
// worker per scan and cancels it by terminating it. Files are narrowed by size, then by a
// hash of their first bytes, and only a full SHA-256 makes a match.

const { parentPort, workerData } = require('worker_threads');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isHiddenSystemEntry } = require('./paths');

const PREFIX_BYTES = 64 * 1024;
const READ_BYTES = 1024 * 1024;
const LSTAT_BATCH = 32;
const PREFIX_BATCH = 4;
const PROGRESS_INTERVAL_MS = 250;

const { root, minSize, maxGroups, maxCopies } = workerData;

const progress = { phase: 'listing', files: 0, bytesDone: 0, bytesTotal: 0 };
let lastReport = 0;

function report(force = false) {
  const now = Date.now();
  if (!force && now - lastReport < PROGRESS_INTERVAL_MS) return;
  lastReport = now;
  parentPort.postMessage({ type: 'progress', progress: { ...progress } });
}

function enterPhase(phase, bytesTotal) {
  Object.assign(progress, { phase, bytesDone: 0, bytesTotal });
  report(true);
}

async function inBatches(items, size, fn) {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(fn));
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (groups.has(key)) groups.get(key).push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

async function listFiles() {
  const files = [];
  const dirs = [''];
  while (dirs.length) {
    const rel = dirs.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true });
    } catch (err) {
      if (rel === '') throw err;
      continue;
    }
    await inBatches(entries, LSTAT_BATCH, async (entry) => {
      if (isHiddenSystemEntry(entry.name)) return;
      const itemRel = path.join(rel, entry.name);
      if (entry.isDirectory()) {
        dirs.push(itemRel);
        return;
      }
      if (!entry.isFile()) return;
      let stats;
      try {
        stats = await fs.promises.lstat(path.join(root, itemRel), { bigint: true });
      } catch {
        return;
      }
      progress.files++;
      // Removing one name of a hard-linked file frees nothing.
      if (stats.nlink > 1n || stats.size < BigInt(minSize)) return;
      files.push({ rel: itemRel, size: Number(stats.size), mtimeNs: stats.mtimeNs, dev: stats.dev, ino: stats.ino });
    });
    report();
  }
  return files;
}

// The same file reached twice (a bind mount) must never count as its own copy. Some
// filesystems report no inode numbers, so 0 says nothing.
function distinctFiles(group) {
  const seen = new Set();
  return group.filter((file) => {
    if (file.ino === 0n) return true;
    const key = `${file.dev}:${file.ino}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// null for a file that can't be read or is no longer the one that was listed.
async function hashFile(file, limit) {
  let handle;
  try {
    handle = await fs.promises.open(path.join(root, file.rel), 'r');
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, limit));
    let position = 0;
    while (position < limit) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, limit - position), position);
      if (bytesRead === 0) return null;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
      progress.bytesDone += bytesRead;
      report();
    }
    const stats = await handle.stat({ bigint: true });
    if (stats.size !== BigInt(file.size) || stats.mtimeNs !== file.mtimeNs) return null;
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function splitByHash(groups, limitOf, batch) {
  const matched = [];
  for (const group of groups) {
    await inBatches(group, batch, async (file) => { file.hash = await hashFile(file, limitOf(file)); });
    matched.push(...groupBy(group.filter((f) => f.hash), (f) => f.hash).filter((g) => g.length > 1));
  }
  return matched;
}

const sumBytes = (groups, bytesOf) => groups.reduce((sum, g) => sum + g.reduce((s, f) => s + bytesOf(f), 0), 0);

async function scan() {
  const prefixOf = (file) => Math.min(file.size, PREFIX_BYTES);
  const sameSize = groupBy(await listFiles(), (f) => f.size)
    .filter((g) => g.length > 1)
    .map(distinctFiles)
    .filter((g) => g.length > 1);

  enterPhase('comparing', sumBytes(sameSize, prefixOf));
  const samePrefix = await splitByHash(sameSize, prefixOf, PREFIX_BATCH);

  // A file no longer than the prefix has already been hashed whole.
  const done = samePrefix.filter((g) => g[0].size <= PREFIX_BYTES);
  const large = samePrefix.filter((g) => g[0].size > PREFIX_BYTES);
  enterPhase('verifying', sumBytes(large, (f) => f.size));
  done.push(...await splitByHash(large, (f) => f.size, 1));

  const wasted = (g) => g[0].size * (g.length - 1);
  done.sort((a, b) => wasted(b) - wasted(a));
  return {
    totalGroups: done.length,
    totalWasted: done.reduce((sum, g) => sum + wasted(g), 0),
    filesScanned: progress.files,
    groups: done.slice(0, maxGroups).map((g) => ({
      size: g[0].size,
      copies: g.length,
      files: g
        .sort((a, b) => (a.mtimeNs < b.mtimeNs ? -1 : a.mtimeNs > b.mtimeNs ? 1 : a.rel.localeCompare(b.rel)))
        .slice(0, maxCopies)
        .map((f) => ({
          name: path.basename(f.rel),
          path: `/${path.dirname(f.rel).split(path.sep).filter((s) => s !== '.').join('/')}`,
          mtimeNs: f.mtimeNs,
        })),
    })),
  };
}

scan().then(
  (result) => parentPort.postMessage({ type: 'done', result }),
  (err) => parentPort.postMessage({ type: 'failed', message: err.message }),
);
