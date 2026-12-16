// Duplicate scans: one per account, a couple at a time across the server, kept in memory.
// Cleaning up goes through the ordinary delete operation, so removed copies land in the
// trash, and only after the files are checked against what the scan saw.

const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const logger = require('../logger');
const drives = require('./drives');
const runner = require('./operation-runner');
const operationStore = require('../stores/operation-store');
const { genId } = require('../stores/db');

const LIMITS = {
  concurrent: 2,
  groups: 500,
  copiesPerGroup: 100,
  idleMs: 60 * 60 * 1000, // finished results are dropped this long after they were last read
};

const ACTIVE = new Set(['queued', 'running']);
const VERIFY_BATCH = 16;

const scans = new Map(); // account id -> scan
const queue = [];

class DuplicateError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isActive = (scan) => ACTIVE.has(scan.status);
const running = () => [...scans.values()].filter((s) => s.status === 'running').length;

function dispatch() {
  while (queue.length && running() < LIMITS.concurrent) run(queue.shift());
}

function finish(scan, status, fields = {}) {
  if (!isActive(scan)) return;
  Object.assign(scan, { status, finishedAt: new Date().toISOString(), ...fields });
  scan.worker?.terminate();
  scan.worker = null;
  const queued = queue.indexOf(scan);
  if (queued !== -1) queue.splice(queued, 1);
  touch(scan);
  dispatch();
}

function run(scan) {
  scan.status = 'running';
  const worker = new Worker(path.join(__dirname, 'duplicate-worker.js'), {
    workerData: { root: scan.root, minSize: scan.minSize, maxGroups: LIMITS.groups, maxCopies: LIMITS.copiesPerGroup },
  });
  scan.worker = worker;
  worker.on('message', (msg) => {
    if (msg.type === 'progress') scan.progress = msg.progress;
    else if (msg.type === 'done') finish(scan, 'done', { result: index(msg.result) });
    else finish(scan, 'failed', { error: 'This drive could not be read.' });
    if (msg.type === 'failed') logger.error(`[Duplicates] Scan of ${scan.root} failed: ${msg.message}`);
  });
  worker.on('error', (err) => {
    logger.error(`[Duplicates] The scan worker failed: ${err.message}`);
    finish(scan, 'failed', { error: 'The scan stopped unexpectedly.' });
  });
  worker.on('exit', () => finish(scan, 'failed', { error: 'The scan stopped unexpectedly.' }));
}

function index(result) {
  let id = 0;
  for (const group of result.groups) {
    group.id = id++;
    for (const file of group.files) file.id = id++;
  }
  return result;
}

function touch(scan) {
  clearTimeout(scan.idleTimer);
  if (isActive(scan)) return;
  scan.idleTimer = setTimeout(() => {
    if (scans.get(scan.userId) === scan) scans.delete(scan.userId);
  }, LIMITS.idleMs);
  scan.idleTimer.unref();
}

async function start(user, drive, minSize) {
  const root = drives.getDriveRoot(drive, user);
  if (!root) throw new DuplicateError(404, 'Drive not found.');
  // An account's own folder may not exist yet.
  if (drive === 'internal') await fs.promises.mkdir(root, { recursive: true });

  const earlier = scans.get(user.id);
  if (earlier && isActive(earlier)) throw new DuplicateError(409, `A scan of ${drives.driveName(earlier.drive)} is already running.`);
  if (earlier) clearTimeout(earlier.idleTimer);
  const scan = {
    id: genId(),
    userId: user.id,
    drive,
    root,
    minSize: Math.max(1, minSize),
    status: 'queued',
    progress: null,
    result: null,
    error: null,
    worker: null,
  };
  scans.set(user.id, scan);
  queue.push(scan);
  dispatch();
  return publicShape(scan);
}

function ownScan(user) {
  const scan = scans.get(user.id);
  return scan && drives.canReadDrive(scan.drive, user) ? scan : null;
}

function present(scan, file) {
  const full = drives.getSafePath(path.join(file.path, file.name), scan.drive, { id: scan.userId });
  try { return !!full && !!fs.lstatSync(full); } catch { return false; }
}

// A copy sent to the trash leaves the results once it is gone. If its operation ended
// without moving it (canceled, failed), it can be picked again.
function settle(scan) {
  if (!scan.result) return;
  for (const group of scan.result.groups) {
    if (!group.files.some((f) => f.opId)) continue;
    const before = group.files.length;
    group.files = group.files.filter((file) => {
      if (!file.opId) return true;
      if (!present(scan, file)) return false;
      const op = operationStore.getMeta(file.opId);
      if (!op || !['pending', 'running'].includes(op.status)) file.opId = null;
      return true;
    });
    const removed = before - group.files.length;
    if (!removed) continue;
    const wastedBefore = group.copies - 1;
    group.copies -= removed;
    scan.result.totalWasted -= group.size * (wastedBefore - Math.max(0, group.copies - 1));
  }
  scan.result.totalGroups -= scan.result.groups.filter((g) => g.copies < 2).length;
  scan.result.groups = scan.result.groups.filter((g) => g.files.length > 1);
}

function publicShape(scan) {
  const { result } = scan;
  return {
    id: scan.id,
    drive: scan.drive,
    driveName: drives.driveName(scan.drive),
    minSize: scan.minSize,
    status: scan.status,
    progress: scan.progress,
    error: scan.error,
    finishedAt: scan.finishedAt || null,
    result: result && {
      totalGroups: result.totalGroups,
      totalWasted: result.totalWasted,
      filesScanned: result.filesScanned,
      groups: result.groups.map((g) => ({
        id: g.id,
        size: g.size,
        copies: g.copies,
        files: g.files.map((f) => ({
          id: f.id, name: f.name, path: f.path, mtime: new Date(Number(f.mtimeNs / 1000000n)).toISOString(), removing: !!f.opId,
        })),
      })),
    },
  };
}

function status(user) {
  const scan = ownScan(user);
  if (!scan) return null;
  settle(scan);
  touch(scan);
  return publicShape(scan);
}

function cancel(user) {
  const scan = ownScan(user);
  if (scan && isActive(scan)) finish(scan, 'canceled');
}

async function unchanged(scan, group, file) {
  const full = drives.getSafePath(path.join(file.path, file.name), scan.drive, { id: scan.userId });
  if (!full) return false;
  try {
    const stats = await fs.promises.lstat(full, { bigint: true });
    return stats.isFile() && stats.size === BigInt(group.size) && stats.mtimeNs === file.mtimeNs;
  } catch {
    return false;
  }
}

// Queues the chosen copies for the trash. Every group keeps at least one copy that is still
// on disk as scanned; chosen copies that have changed since are skipped.
async function clean(user, { scanId, fileIds, clientId }) {
  const scan = ownScan(user);
  if (!scan || scan.id !== scanId || !scan.result) throw new DuplicateError(409, 'These results are out of date. Scan again.');
  if (scan.cleaning) throw new DuplicateError(409, 'A cleanup is already starting. Try again in a moment.');
  scan.cleaning = true;
  try {
    settle(scan);
    const wanted = new Set(fileIds);
    const chosen = [];
    let skipped = 0;
    for (const group of scan.result.groups) {
      const picked = group.files.filter((f) => wanted.has(f.id) && !f.opId);
      if (picked.length === 0) continue;
      let kept = false;
      for (const file of group.files) {
        if (wanted.has(file.id) || file.opId) continue;
        kept = await unchanged(scan, group, file);
        if (kept) break;
      }
      if (!kept) {
        throw new DuplicateError(409, `No unchanged copy of '${picked[0].name}' would be left, so nothing was removed. Keep one copy, or scan again.`);
      }
      for (let i = 0; i < picked.length; i += VERIFY_BATCH) {
        const batch = picked.slice(i, i + VERIFY_BATCH);
        const ok = await Promise.all(batch.map((file) => unchanged(scan, group, file)));
        batch.forEach((file, n) => { if (ok[n]) chosen.push(file); else skipped++; });
      }
    }
    if (chosen.length === 0) throw new DuplicateError(409, 'Those files have changed or are gone. Scan again.');

    const operation = operationStore.create(
      { user: user.id, type: 'delete', destDrive: scan.drive, destPath: '/', clientId },
      chosen.map((f) => ({ name: f.name, sourceDrive: scan.drive, sourcePath: f.path, itemType: 'file' })),
    );
    for (const file of chosen) file.opId = operation.id;
    runner.wake();
    return { operation, skipped };
  } finally {
    scan.cleaning = false;
  }
}

function forget(userId) {
  const scan = scans.get(userId);
  if (!scan) return;
  finish(scan, 'canceled');
  clearTimeout(scan.idleTimer);
  scans.delete(userId);
}

async function shutdown() {
  queue.length = 0;
  const workers = [...scans.values()].map((s) => s.worker).filter(Boolean);
  for (const userId of [...scans.keys()]) forget(userId);
  await Promise.all(workers.map((w) => w.terminate()));
}

module.exports = { LIMITS, DuplicateError, start, status, cancel, clean, forget, shutdown };
