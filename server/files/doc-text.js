// Content search inside PDF and DOCX files the search index hasn't read yet. A document's
// text is kept in a small cache keyed by path, mtime and size.

const fs = require('fs');
const logger = require('../logger');
const { LIMITS: PARSE_LIMITS, extractPages } = require('./doc-extract');
const { DOC_EXTENSIONS, extensionOf, snippetOf } = require('./search-text');

const LIMITS = PARSE_LIMITS;
const CACHE_CHARS = 16 * 1024 * 1024;

const cache = new Map();
let cachedChars = 0;

function remember(key, pages) {
  const size = pages ? pages.reduce((n, p) => n + p.length, 0) : 0;
  if (size > CACHE_CHARS) return;
  if (cache.has(key)) cachedChars -= cache.get(key).size;
  cache.set(key, { pages, size });
  cachedChars += size;
  for (const [oldKey, old] of cache) {
    if (cachedChars <= CACHE_CHARS) break;
    cache.delete(oldKey);
    cachedChars -= old.size;
  }
}

// Resolves to the document's pages, or null when it has no readable text.
async function extract(file, stats) {
  const key = `${file}|${stats.mtimeMs}|${stats.size}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit.pages;
  }
  const { pages, problem } = await extractPages(file);
  if (problem) logger.warn(`[Search] Can't read ${file}: ${problem}`);
  remember(key, pages);
  return pages;
}

// The first match's surrounding text, and its page for a PDF, or null.
async function docMatch(file, needle) {
  let stats;
  try { stats = await fs.promises.stat(file); } catch { return null; }
  if (!stats.isFile() || stats.size > LIMITS.docBytes) return null;
  const pages = await extract(file, stats);
  if (!pages) return null;
  const isPdf = extensionOf(file) === '.pdf';
  for (let i = 0; i < pages.length; i++) {
    const snippet = snippetOf(pages[i], needle);
    if (snippet !== null) return isPdf ? { snippet, page: i + 1 } : { snippet };
  }
  return null;
}

module.exports = { LIMITS, DOC_EXTENSIONS, docMatch };
