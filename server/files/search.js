// Search over a WebSocket, of one drive or of every drive the account can read. A connection
// runs one search at a time (a new query cancels the last). The index answers at once; only
// files whose contents it hasn't read yet are opened. Where there is no index, the disk is
// walked instead. Reading the disk is bounded: only a few searches do it at once, each
// limited in results and, per drive, in entries examined, depth and time.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const logger = require('../logger');
const drives = require('./drives');
const userStore = require('../stores/user-store');
const auth = require('../auth');
const { isCrossSite } = require('../security');
const searchIndex = require('./search-index');
const { docMatch } = require('./doc-text');
const { MAX_TEXT_BYTES, isTextFile, isDocument, fold } = require('./search-text');

const LIMITS = {
  results: 500,
  entries: 200000,          // directory entries examined per drive
  depth: 32,
  durationMs: 60 * 1000,
  contentBytes: MAX_TEXT_BYTES,
  concurrent: 4,            // searches running at once, server-wide
  queryLength: 256,
};

const VERIFY_BATCH = 64;
const FLUSH_MS = 50;
// How long the first results wait for the index of a drive that is still taking in changes.
const HEAD_START_MS = 150;

// Server-wide slots; a search waits for one in arrival order.
let running = 0;
const waiting = [];
function acquireSlot() {
  if (running < LIMITS.concurrent) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}
function releaseSlot() {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

// Whether the file's text contains needle (already lower-cased). A match split across two
// read chunks still counts.
async function contentMatches(file, needle, search) {
  let stats;
  try { stats = await fs.promises.stat(file); } catch { return false; }
  if (!stats.isFile() || stats.size > LIMITS.contentBytes) return false;
  return new Promise((resolve) => {
    const stream = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024 });
    const keep = needle.length - 1;
    let tail = '';
    let found = false;
    stream.on('data', (chunk) => {
      if (search.cancelled) { stream.destroy(); return; }
      if ((tail + chunk).toLowerCase().includes(needle)) {
        found = true;
        stream.destroy();
        return;
      }
      tail = keep > 0 ? chunk.slice(-keep) : '';
    });
    stream.on('close', () => resolve(found));
    stream.on('error', () => resolve(false));
  });
}

// Whether a file's contents match: null, or what there is to show for it.
async function textMatch(file, needle, search) {
  if (isTextFile(file)) return (await contentMatches(file, needle, search)) ? {} : null;
  return isDocument(file) ? docMatch(file, needle) : null;
}

// Walks root depth-first, reporting each match. Returns true if a limit cut the search short.
async function walk(root, needle, search, out) {
  const deadline = Date.now() + LIMITS.durationMs;
  let examined = 0;
  const stack = [{ dir: root, depth: 0 }];

  while (stack.length) {
    if (search.cancelled) return false;
    if (out.full || Date.now() > deadline) return true;
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      // Unreadable directories are skipped quietly.
      if (error.code !== 'EPERM' && error.code !== 'EACCES') logger.error(`[Search] Error in directory ${dir}: ${error.message}`);
      continue;
    }
    const relative = '/' + path.relative(root, dir).split(path.sep).filter(Boolean).join('/');
    const subdirs = [];

    for (const entry of entries) {
      if (search.cancelled) return false;
      if (drives.isHiddenSystemEntry(entry.name)) continue;
      if (++examined > LIMITS.entries || Date.now() > deadline) return true;

      const fullPath = path.join(dir, entry.name);
      // Dirent types come from lstat, so a symlinked folder is never descended into.
      const isDir = entry.isDirectory();
      let match = fold(entry.name).includes(needle) ? {} : null;
      if (!match && entry.isFile()) match = await textMatch(fullPath, needle, search);
      if (match && !search.cancelled) {
        let stats;
        try { stats = await fs.promises.stat(fullPath); } catch { stats = null; }
        if (stats) {
          out.add({ name: entry.name, path: relative, type: isDir ? 'folder' : 'file', mtime: stats.mtime, ...match });
          if (out.full) return true;
        }
      }
      if (isDir && depth < LIMITS.depth) subdirs.push(fullPath);
    }
    // Reversed onto the stack so folders are visited in listing order.
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push({ dir: subdirs[i], depth: depth + 1 });
  }
  return false;
}

// Reports the index's hits that are still on the disk, then searches the files it hasn't
// read yet. Returns true if a limit cut the search short.
async function searchIndexed(first, { userId, driveId, root, query }, needle, search, out) {
  const pathOf = (item) => path.join(root, ...item.path.split('/'), item.name);
  const keyOf = (item) => `${item.path}/${item.name}`;
  const seen = new Set();

  const report = async (hits) => {
    const fresh = hits.filter((hit) => !seen.has(keyOf(hit)));
    for (let i = 0; i < fresh.length; i += VERIFY_BATCH) {
      const some = fresh.slice(i, i + VERIFY_BATCH);
      const stats = await Promise.all(some.map((hit) => fs.promises.stat(pathOf(hit)).catch(() => null)));
      if (search.cancelled) return;
      some.forEach((hit, n) => {
        if (out.full) return;
        seen.add(keyOf(hit));
        if (!stats[n]) {
          searchIndex.changed(pathOf(hit));
          return;
        }
        const { name, path: dir, kind, ...match } = hit;
        out.add({ ...match, name, path: dir, type: kind === 1 ? 'folder' : 'file', mtime: stats[n].mtime });
      });
    }
  };

  await report(first.hits);
  if (search.cancelled) return false;
  if (first.truncated || out.full) return true;
  let page = first.unread;
  if (!page || !page.files.length) return false;

  await search.diskSlot();
  const deadline = Date.now() + LIMITS.durationMs;
  while (page) {
    for (const file of page.files) {
      if (search.cancelled) return false;
      if (Date.now() > deadline || out.full) return true;
      if (seen.has(keyOf(file))) continue;
      const match = await textMatch(pathOf(file), needle, search);
      const stats = match && await fs.promises.stat(pathOf(file)).catch(() => null);
      if (!stats || search.cancelled) continue;
      seen.add(keyOf(file));
      out.add({ name: file.name, path: file.path, type: 'file', mtime: stats.mtime, ...match });
    }
    page = page.after && await searchIndex.pending(userId, driveId, page.after);
  }
  // What the index read meanwhile may have been on no page.
  if (first.unread.after && !search.cancelled) {
    const again = await searchIndex.search(userId, driveId, query, LIMITS.results);
    if (again) await report(again.hits);
  }
  return out.full;
}

// The drives to search, each with its root: the one asked for first, then for a search of
// every drive the others the account can read.
function targetsOf(user, driveId, allDrives) {
  if (!user || user.status !== 'active') return [];
  const ids = new Set([driveId]);
  if (allDrives) for (const id of ['internal', ...drives.getDetectedDrives().map((d) => d.id)]) ids.add(id);
  return [...ids]
    .filter((id) => drives.canReadDrive(id, user))
    .map((id) => ({ driveId: id, root: drives.getDriveRoot(id, user) }))
    .filter((target) => target.root);
}

// The index's own order: names that start with the query, names that contain it, contents;
// newest first in each.
function bestFirst(needle) {
  const rank = ({ name }) => {
    const at = fold(name).indexOf(needle);
    return at < 0 ? 2 : Math.min(at, 1);
  };
  return (a, b) => rank(a) - rank(b) || b.mtime - a.mtime;
}

// Several drives share one limit, so what is dropped is the least of all of them, not
// whatever the slowest drive had.
function keepBest(targets, order) {
  const all = targets.flatMap((target) => (target.first ? target.first.hits : []));
  if (all.length <= LIMITS.results) return;
  const kept = new Set(all.sort(order).slice(0, LIMITS.results));
  for (const { first } of targets) {
    if (!first) continue;
    const hits = first.hits.filter((hit) => kept.has(hit));
    if (hits.length < first.hits.length) first.truncated = true;
    first.hits = hits;
  }
}

async function runSearch(ws, search, userId, query, { driveId, allDrives }) {
  const send = (message) => {
    if (!search.cancelled && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ...message, id: search.id }));
  };
  // Re-read per search: the socket outlives the upgrade-time check.
  const targets = targetsOf(userStore.getById(userId), driveId, allDrives);
  if (!targets.length) {
    send({ type: 'search_complete' });
    return;
  }

  const needle = fold(query);
  const order = bestFirst(needle);

  // A search with an id gets its results in lists; one without, from a page loaded before
  // that was possible, gets them one by one.
  let list = [];
  let flushTimer = null;
  const flush = () => {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (targets.length > 1) list.sort(order);
    if (list.length) send({ type: 'search_results', data: list });
    list = [];
  };
  let results = 0;
  const isFull = () => results >= LIMITS.results;
  const outFor = (drive) => ({
    get full() { return isFull(); },
    add(item) {
      if (isFull()) return;
      results++;
      const data = { ...item, drive };
      if (search.id === undefined) {
        send({ type: 'search_result', data });
        return;
      }
      list.push(data);
      if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
    },
  });

  // Drives are separate disks, so one search reads all of its own in a single slot.
  let slot = null;
  search.diskSlot = () => { slot = slot || acquireSlot(); return slot; };

  let truncated = false;
  const failed = [];
  const searchDrive = async (target) => {
    const out = outFor(target.driveId);
    try {
      await target.asked;
      if (search.cancelled) return;
      if (target.first) {
        truncated = await searchIndexed(target.first, { userId, query, ...target }, needle, search, out) || truncated;
      } else {
        await search.diskSlot();
        truncated = await walk(target.root, needle, search, out) || truncated;
      }
    } catch (error) {
      logger.error(`[Search] Failed on ${target.driveId}: ${error && error.stack ? error.stack : error}`);
      failed.push(target.driveId);
    }
  };

  try {
    for (const target of targets) {
      target.asked = searchIndex.search(userId, target.driveId, query, LIMITS.results).then((first) => { target.first = first; });
      target.asked.catch(() => {}); // reported by searchDrive
    }
    if (targets.length > 1) {
      let timer;
      await Promise.race([
        Promise.allSettled(targets.map((target) => target.asked)),
        new Promise((resolve) => { timer = setTimeout(resolve, HEAD_START_MS); }),
      ]);
      clearTimeout(timer);
      keepBest(targets, order);
    }
    await Promise.all(targets.map(searchDrive));
    flush();
    if (failed.length === targets.length) send({ type: 'search_error', message: 'Error during search.' });
    else send({ type: 'search_complete', truncated, ...(failed.length && { failed }) });
  } finally {
    clearTimeout(flushTimer);
    if (slot) slot.then(releaseSlot);
  }
}

function rejectUpgrade(socket, status) {
  if (socket.writable) socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

// One-time tickets for handshakes whose Origin can't be matched to Host, as behind a
// proxy that rewrites Host. They come from a POST, which refuseCrossSite guards.
const TICKET_TTL_MS = 60 * 1000;
const tickets = new Map();

function issueTicket(userId) {
  const now = Date.now();
  for (const [t, v] of tickets) if (v.expires <= now) tickets.delete(t);
  const ticket = crypto.randomBytes(32).toString('base64url');
  tickets.set(ticket, { userId, expires: now + TICKET_TTL_MS });
  return ticket;
}

function spendTicket(ticket, userId) {
  const entry = tickets.get(ticket);
  if (!entry) return false;
  tickets.delete(ticket);
  return entry.userId === userId && entry.expires > Date.now();
}

function ticketRoute(req, res) {
  res.json({ ticket: issueTicket(auth.sessionUser(req.session).id) });
}

function ticketParam(url) {
  try {
    return new URL(url, 'http://localhost').searchParams.get('ticket');
  } catch {
    return null;
  }
}

// Accepts search WebSockets on `server` for signed-in accounts only.
function attachSearch(server, { sessionMiddleware }) {
  // Messages are a short JSON command; anything bigger is refused by ws itself.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  server.on('upgrade', (request, socket, head) => {
    // Nothing else listens for errors on the raw socket until ws takes it over.
    socket.on('error', () => socket.destroy());
    // A page on another site (or another port of this host) must not ride the cookie in.
    const crossSite = isCrossSite(request.headers);
    const ticket = ticketParam(request.url);
    const refuse = () => {
      const h = request.headers;
      logger.warn(`[Search] Refused cross-site WebSocket (origin: ${h.origin}, host: ${h.host}, forwarded host: ${h['x-forwarded-host'] || 'none'}, site: ${h['sec-fetch-site'] || 'n/a'}, ticket: ${ticket ? 'invalid' : 'none'})`);
      rejectUpgrade(socket, '403 Forbidden');
    };
    if (crossSite && !ticket) return refuse();
    sessionMiddleware(request, {}, () => {
      const user = auth.sessionUser(request.session);
      if (!user) return rejectUpgrade(socket, '401 Unauthorized');
      const ticketOk = ticket ? spendTicket(ticket, user.id) : false;
      if (crossSite && !ticketOk) return refuse();
      request.searchUserId = user.id;
      wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
    });
  });

  wss.on('connection', (ws, request) => {
    const userId = request.searchUserId;
    let current = null;
    const cancel = () => {
      if (current) current.cancelled = true;
      current = null;
    };

    ws.on('error', (err) => logger.warn(`[Search] WebSocket error: ${err.message}`));
    ws.on('close', cancel);
    ws.on('message', (message) => {
      let parsed;
      try { parsed = JSON.parse(message); } catch { return; }
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.type === 'stop_search') return cancel();
      if (parsed.type !== 'start_search' || typeof parsed.query !== 'string' || !parsed.query) return;

      cancel();
      const id = Number.isSafeInteger(parsed.id) ? parsed.id : undefined;
      const search = { id, cancelled: false };
      current = search;
      const driveId = typeof parsed.drive === 'string' && parsed.drive ? parsed.drive : 'internal';
      runSearch(ws, search, userId, parsed.query.slice(0, LIMITS.queryLength), { driveId, allDrives: parsed.allDrives === true })
        .catch((error) => logger.error(`[Search] Failed: ${error && error.stack ? error.stack : error}`))
        .finally(() => { if (current === search) current = null; });
    });
  });

  return wss;
}

module.exports = { LIMITS, attachSearch, ticketRoute };
