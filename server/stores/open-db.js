// Opens a SQLite file with better-sqlite3, or the built-in node:sqlite where that can't load.
// For worker threads: the app's own database is stores/db.js.

let Better = null;
try {
  Better = require('better-sqlite3');
  new Better(':memory:').close();
} catch {
  Better = null;
}

function openDatabase(file, { readonly = false } = {}) {
  if (Better) return new Better(file, { readonly });
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(file, { readOnly: readonly });
}

// Runs fn in a transaction. fn must be synchronous.
function transact(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* SQLite already rolled back */ }
    throw err;
  }
}

const CORRUPT = 11;
const NOT_A_DB = 26;

// The file itself is damaged, as opposed to busy or out of space.
function isDamaged(err) {
  const code = String((err && err.code) || '');
  const primary = err && err.errcode ? err.errcode & 0xff : 0;
  return code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB' || primary === CORRUPT || primary === NOT_A_DB;
}

module.exports = { openDatabase, transact, isDamaged };
