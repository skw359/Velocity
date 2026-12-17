// Extracts the text of one PDF (per page) or DOCX, off the main thread so a slow or hostile
// document can be cut off by terminating the worker.

const fs = require('fs');
const path = require('path');
const yauzl = require('yauzl');
const { parentPort, workerData } = require('worker_threads');

const { file, maxXmlBytes } = workerData;

async function pdfPages() {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(await fs.promises.readFile(file));
  const doc = await getDocument({ data, isEvalSupported: false, disableFontFace: true, verbosity: 0 }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const { items } = await (await doc.getPage(i)).getTextContent();
    pages.push(items.map((item) => item.str + (item.hasEOL ? '\n' : ' ')).join(''));
  }
  return pages;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function xmlText(xml) {
  return xml
    .replace(/<\/w:p>|<w:br\/>/g, '\n')
    .replace(/<w:tab\/>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (m, dec, hex, name) =>
      dec ? String.fromCodePoint(+dec) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ENTITIES[name] ?? m);
}

function docxPages() {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, validateEntrySizes: true }, (err, zip) => {
      if (err) return reject(err);
      zip.on('error', reject);
      zip.on('end', () => reject(new Error('no word/document.xml')));
      zip.on('entry', (entry) => {
        if (entry.fileName !== 'word/document.xml') return zip.readEntry();
        if (entry.uncompressedSize > maxXmlBytes) return reject(new Error('word/document.xml too large'));
        zip.openReadStream(entry, (err, stream) => {
          if (err) return reject(err);
          const chunks = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('error', reject);
          stream.on('end', () => resolve([xmlText(Buffer.concat(chunks).toString('utf8'))]));
        });
      });
      zip.readEntry();
    });
  });
}

(path.extname(file).toLowerCase() === '.pdf' ? pdfPages : docxPages)().then(
  (pages) => parentPort.postMessage({ pages }),
  (err) => parentPort.postMessage({ error: err.message, encrypted: err.name === 'PasswordException' }),
);
