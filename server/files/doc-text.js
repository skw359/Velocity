// Content search inside PDF and DOCX files. Each document is parsed in its own bounded
// worker, and its text is kept in a small cache keyed by path, mtime and size.

const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const logger = require('../logger');

const LIMITS = {
  docBytes: 50 * 1024 * 1024,     // larger documents are matched by name only
  xmlBytes: 50 * 1024 * 1024,     // a DOCX's uncompressed text, against zip bombs
  parseMs: 5000,
  heapMb: 256,
  cacheChars: 16 * 1024 * 1024,
  snippetContext: 50,
};

const DOC_EXTENSIONS = new Set(['.pdf', '.docx']);

const cache = new Map();
let cachedChars = 0;

function remember(key, pages) {
  const size = pages ? pages.reduce((n, p) => n + p.length, 0) : 0;
  if (size > LIMITS.cacheChars) return;
  cache.set(key, { pages, size });
  cachedChars += size;
  for (const [oldKey, old] of cache) {
    if (cachedChars <= LIMITS.cacheChars) break;
    cache.delete(oldKey);
    cachedChars -= old.size;
  }
}

// Resolves to the document's pages, or null when it has no readable text.
function extract(file, stats) {
  const key = `${file}|${stats.mtimeMs}|${stats.size}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return Promise.resolve(hit.pages);
  }
  return new Promise((resolve) => {
    const worker = new Worker(path.join(__dirname, 'doc-text-worker.js'), {
      workerData: { file, maxXmlBytes: LIMITS.xmlBytes },
      resourceLimits: { maxOldGenerationSizeMb: LIMITS.heapMb },
    });
    let done = false;
    const finish = (pages, problem) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.terminate();
      if (problem) logger.warn(`[Search] Can't read ${file}: ${problem}`);
      remember(key, pages);
      resolve(pages);
    };
    const timer = setTimeout(() => finish(null, 'timed out'), LIMITS.parseMs);
    worker.once('message', (m) => finish(m.pages || null, m.encrypted ? null : m.error));
    worker.once('error', (err) => finish(null, err.message));
    worker.once('exit', () => finish(null, 'parser exited'));
  });
}

// The first match's surrounding text, and its page for a PDF, or null.
async function docMatch(file, needle) {
  let stats;
  try { stats = await fs.promises.stat(file); } catch { return null; }
  if (!stats.isFile() || stats.size > LIMITS.docBytes) return null;
  const pages = await extract(file, stats);
  if (!pages) return null;
  const isPdf = path.extname(file).toLowerCase() === '.pdf';
  for (let i = 0; i < pages.length; i++) {
    const at = pages[i].toLowerCase().indexOf(needle);
    if (at === -1) continue;
    const from = Math.max(0, at - LIMITS.snippetContext);
    const snippet = pages[i].slice(from, at + needle.length + LIMITS.snippetContext).replace(/\s+/g, ' ').trim();
    return isPdf ? { snippet, page: i + 1 } : { snippet };
  }
  return null;
}

module.exports = { LIMITS, DOC_EXTENSIONS, docMatch };
