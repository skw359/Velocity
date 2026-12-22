// Answers searches from the index that search-index-worker.js writes, on a thread of its own
// so a search over a big index holds up neither the server nor the indexing.

const { parentPort, workerData } = require('worker_threads');
const { openDatabase } = require('../stores/open-db');
const { fold, snippetOf } = require('./search-text');

const MAX_CANDIDATES = 50000;
const QUERY_MS = 3000;
const PENDING_PAGE = 500;
const TRIGRAM = 3;

const db = openDatabase(workerData.dbFile, { readonly: true });
db.exec('PRAGMA busy_timeout = 5000');

const FIELDS = 'e.id, e.parent, e.name, e.fold, e.kind, e.mtime';
const sql = {
  scope: db.prepare('SELECT id FROM scopes WHERE key = ?'),
  names: db.prepare(`SELECT ${FIELDS} FROM names n JOIN entries e ON e.id = n.rowid WHERE names MATCH ? AND e.scope = ?`),
  shortNames: db.prepare(`SELECT ${FIELDS} FROM entries e WHERE e.scope = ? AND instr(e.fold, ?) > 0`),
  // text = 0 is out of date or not read yet; those come from `pending`.
  words: db.prepare(`
    SELECT ${FIELDS}, t.id AS textId, t.page FROM words w JOIN texts t ON t.id = w.rowid JOIN entries e ON e.id = t.entry
    WHERE words MATCH ? AND e.scope = ? AND e.text <> 0
  `),
  body: db.prepare('SELECT body FROM texts WHERE id = ?'),
  pending: db.prepare(`
    SELECT ${FIELDS} FROM entries e WHERE e.scope = ? AND e.text = 0 AND (e.mtime < ? OR (e.mtime = ? AND e.id < ?))
    ORDER BY e.mtime DESC, e.id DESC LIMIT ${PENDING_PAGE}
  `),
};

function collect(rows, deadline, keep) {
  let seen = 0;
  for (const row of rows) {
    keep(row);
    if (++seen >= MAX_CANDIDATES || (seen % 256 === 0 && Date.now() > deadline)) return true;
  }
  return false;
}

const newestFirst = (a, b) => b.mtime - a.mtime || a.id - b.id;
const publicShape = ({ parent, name, kind, mtime }) => ({ path: parent, name, kind, mtime });

// Names that start with the query, then names that contain it, then contents.
function search({ key, query, limit }) {
  const scope = sql.scope.get(key);
  if (!scope) return { hits: [], truncated: false, unread: null };
  // Taken first: a file read in the meantime is then in both, never in neither.
  const unread = pending({ key });
  const needle = fold(query);
  const deadline = Date.now() + QUERY_MS;
  // Trigrams can't match anything shorter: those look at names only.
  const indexed = [...needle].length >= TRIGRAM;
  const phrase = `"${needle.replaceAll('"', '""')}"`;

  const byName = new Map();
  let truncated = collect(
    indexed ? sql.names.iterate(phrase, scope.id) : sql.shortNames.iterate(scope.id, needle),
    deadline, (row) => byName.set(row.id, row),
  );
  const rank = (row) => (row.fold.startsWith(needle) ? 0 : 1);
  const hits = [...byName.values()].sort((a, b) => rank(a) - rank(b) || newestFirst(a, b));

  if (indexed && hits.length < limit) {
    const byText = new Map();
    truncated = collect(sql.words.iterate(phrase, scope.id), deadline, (row) => {
      if (byName.has(row.id)) return;
      const earlier = byText.get(row.id);
      if (!earlier || row.textId < earlier.textId) byText.set(row.id, row);
    }) || truncated;
    hits.push(...[...byText.values()].sort(newestFirst));
  }

  if (hits.length > limit) truncated = true;
  return {
    truncated,
    unread,
    hits: hits.slice(0, limit).map((row) => {
      const hit = publicShape(row);
      const body = row.textId ? sql.body.get(row.textId)?.body : null;
      if (body) {
        hit.snippet = snippetOf(body, needle) ?? '';
        if (row.page) hit.page = row.page;
      }
      return hit;
    }),
  };
}

// Files whose text isn't in the index yet, newest first, a page at a time.
function pending({ key, after }) {
  const scope = sql.scope.get(key);
  if (!scope) return { files: [], after: null };
  const { mtime, id } = after || { mtime: Number.MAX_VALUE, id: 0 };
  const rows = sql.pending.all(scope.id, mtime, mtime, id);
  const last = rows.length === PENDING_PAGE ? rows[rows.length - 1] : null;
  return { files: rows.map(publicShape), after: last && { mtime: last.mtime, id: last.id } };
}

const handlers = { search, pending };

parentPort.on('message', ({ id, type, ...args }) => {
  try {
    parentPort.postMessage({ id, result: handlers[type](args) });
  } catch (err) {
    parentPort.postMessage({ id, error: err.message });
  }
});
