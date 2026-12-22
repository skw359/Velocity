// The text of one PDF or DOCX, parsed in its own bounded worker. Also used from the search
// index's worker thread, so it reports problems instead of logging them.

const path = require('path');
const { Worker } = require('worker_threads');

const LIMITS = {
  docBytes: 50 * 1024 * 1024,     // larger documents are matched by name only
  xmlBytes: 50 * 1024 * 1024,     // a DOCX's uncompressed text, against zip bombs
  parseMs: 5000,
  heapMb: 256,
};

// { pages } or, when there is no readable text, { pages: null, problem? }.
function extractPages(file) {
  return new Promise((resolve) => {
    const worker = new Worker(path.join(__dirname, 'doc-text-worker.js'), {
      workerData: { file, maxXmlBytes: LIMITS.xmlBytes },
      resourceLimits: { maxOldGenerationSizeMb: LIMITS.heapMb },
    });
    let done = false;
    const finish = (pages, problem = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.terminate();
      // Lines break anywhere in a PDF, so a phrase must match across them.
      resolve({ pages: pages && pages.map((p) => p.replace(/\s+/g, ' ').trim()), problem });
    };
    const timer = setTimeout(() => finish(null, 'timed out'), LIMITS.parseMs);
    worker.once('message', (m) => finish(m.pages || null, m.encrypted ? null : m.error));
    worker.once('error', (err) => finish(null, err.message));
    worker.once('exit', () => finish(null, 'parser exited'));
  });
}

module.exports = { LIMITS, extractPages };
