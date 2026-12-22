// The one place told about every path Velocity adds, rewrites, moves or removes, so whatever
// is remembered about stored files stays true.

const dirSize = require('./dir-size');
const searchIndex = require('./search-index');
const quickAccessStore = require('../stores/quick-access-store');

// Absolute paths, after the change.
function changed(...absPaths) {
  for (const p of absPaths) {
    if (!p) continue;
    dirSize.invalidate(p);
    searchIndex.changed(p);
  }
}

// { userId, fromDrive, fromPath, toDrive, toPath }, with drive-relative paths. Comes as well
// as changed() for both ends: it lets an item keep what is known about it.
function relocated(move) {
  searchIndex.moved(move);
  quickAccessStore.relocate(move);
}

module.exports = { changed, relocated };
