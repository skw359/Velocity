const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { once } = require('events');
const WebSocket = require('ws');
const archiver = require('archiver');
const { isolate, cleanup, startServer, Client, signup, addUser, userRoot, linkDir, until } = require('./support/harness');

// search-indexed.test.js runs this file again with the search index on: both ways of
// searching must find the same things.
const INDEXED = process.env.VELOCITY_TEST_INDEXED === '1';
const dataDir = isolate(INDEXED ? { VELOCITY_SEARCH_INDEX: 'on' } : {});
const { startBackgroundWork, stopBackgroundWork } = require('../server/app');
const searchIndex = require('../server/files/search-index');
const { changed } = require('../server/files/changes');
const { LIMITS } = require('../server/files/search');
const { LIMITS: DOC_LIMITS } = require('../server/files/doc-text');
let server;
let client;
let user;
let papers;

// A PDF with one text line per page; `encrypt` adds a Standard security handler whose
// user password isn't empty, so it can't be opened.
function makePdf(pages, { encrypt = false } = {}) {
  const objs = [null, '<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids = [];
  for (const text of pages) {
    const stream = text ? `BT /F1 12 Tf 72 720 Td (${text}) Tj ET` : '';
    kids.push(`${objs.length} 0 R`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objs.length + 1} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  objs[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`;
  let trailer = `/Size ${objs.length + (encrypt ? 1 : 0)} /Root 1 0 R`;
  if (encrypt) {
    trailer += ` /Encrypt ${objs.length} 0 R /ID [<${'ab'.repeat(16)}> <${'ab'.repeat(16)}>]`;
    objs.push(`<< /Filter /Standard /V 1 /R 2 /O <${'11'.repeat(32)}> /U <${'22'.repeat(32)}> /P -4 >>`);
  }
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let n = 1; n < objs.length; n++) {
    offsets.push(out.length);
    out += `${n} 0 obj\n${objs[n]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.from(`${out}trailer\n<< ${trailer} >>\nstartxref\n${xref}\n%%EOF\n`, 'latin1');
}

async function makeDocx(file, paragraphs) {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('');
  const archive = archiver('zip');
  const out = fs.createWriteStream(file);
  archive.pipe(out);
  archive.append(`<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`, { name: 'word/document.xml' });
  await archive.finalize();
  await once(out, 'close');
}

before(async () => {
  server = await startServer();
  client = new Client(server.base);
  user = await signup(client, 'searcher');
  const root = userRoot(dataDir, user.id);
  fs.mkdirSync(path.join(root, 'docs', 'deep', 'deeper'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'Report-Alpha.txt'), 'nothing to see');
  fs.writeFileSync(path.join(root, 'docs', 'deep', 'deeper', 'notes.md'), 'the secret word is pineapple');
  // A match that straddles the 64 KB read boundary.
  fs.writeFileSync(path.join(root, 'docs', 'boundary.txt'), Buffer.concat([Buffer.alloc(64 * 1024 - 3, 'x'), Buffer.from('kiwifruit')]));
  // Too large to read: matched by name only.
  fs.writeFileSync(path.join(root, 'docs', 'huge.log'), Buffer.concat([Buffer.alloc(LIMITS.contentBytes + 10, 'y'), Buffer.from('mango')]));
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.git', 'pineapple-config'), '');
  fs.mkdirSync(path.join(root, 'cache'));
  fs.writeFileSync(path.join(root, 'cache', 'guava-recipe.txt'), '');
  fs.mkdirSync(path.join(root, 'many'));
  for (let i = 0; i < LIMITS.results + 50; i++) fs.writeFileSync(path.join(root, 'many', `banana-${i}.dat`), '');
  papers = path.join(root, 'papers');
  fs.mkdirSync(papers);
  fs.writeFileSync(path.join(papers, 'two-pages.pdf'), makePdf(['first page only', 'the hidden lychee is here']));
  fs.writeFileSync(path.join(papers, 'locked.pdf'), makePdf(['secret durian'], { encrypt: true }));
  fs.writeFileSync(path.join(papers, 'scan.pdf'), makePdf(['']));
  fs.writeFileSync(path.join(papers, 'broken.pdf'), Buffer.from('%PDF-1.4 not really a durian'));
  fs.writeFileSync(path.join(papers, 'broken.docx'), Buffer.from('PK durian garbage'));
  await makeDocx(path.join(papers, 'letter.docx'), ['Dear reader,', 'Tom &amp; Jerry like quince jam.']);
  fs.writeFileSync(path.join(papers, 'durian-notes.txt'), 'durian');
  if (INDEXED) {
    startBackgroundWork();
    await until('the index', () => searchIndex.search(user.id, 'internal', 'report', 1));
    await until('file contents', async () => (await searchIndex.pending(user.id, 'internal', null)).files.length === 0);
  }
});

after(async () => {
  if (INDEXED) await stopBackgroundWork();
  await server.close();
  cleanup(dataDir);
});

async function getTicket(c = client) {
  const res = await c.post('/api/search-ticket');
  assert.strictEqual(res.status, 200, res.text);
  return res.json().ticket;
}

function connect(c = client, headers = {}, ticket = null) {
  return new Promise((resolve, reject) => {
    const url = server.base.replace('http', 'ws') + (ticket ? `/?ticket=${encodeURIComponent(ticket)}` : '');
    const ws = new WebSocket(url, { headers: { cookie: c.cookieHeader(), origin: server.base, ...headers } });
    ws.messages = [];
    ws.on('message', (data) => ws.messages.push(JSON.parse(data)));
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (req, res) => reject(Object.assign(new Error(`upgrade refused: ${res.statusCode}`), { status: res.statusCode })));
    ws.once('error', reject);
  });
}

function search(ws, query, drive = 'internal') {
  const start = ws.messages.length;
  ws.send(JSON.stringify({ type: 'start_search', query, drive }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('search did not complete')), 30000);
    const check = () => {
      const fresh = ws.messages.slice(start);
      const done = fresh.find((m) => m.type === 'search_complete' || m.type === 'search_error');
      if (!done) return;
      clearTimeout(timer);
      ws.off('message', check);
      resolve({ results: fresh.filter((m) => m.type === 'search_result').map((m) => m.data), done });
    };
    ws.on('message', check);
  });
}

test('finds names and file contents, but not hidden entries', async () => {
  const ws = await connect();
  const byName = await search(ws, 'report-alpha');
  assert.deepStrictEqual(byName.results.map((r) => `${r.path}/${r.name}`), ['/docs/Report-Alpha.txt']);
  const byContent = await search(ws, 'PINEAPPLE');
  assert.deepStrictEqual(byContent.results.map((r) => `${r.path}/${r.name}`), ['/docs/deep/deeper/notes.md']);
  const split = await search(ws, 'kiwifruit');
  assert.deepStrictEqual(split.results.map((r) => r.name), ['boundary.txt']);
  ws.close();
});

test("a folder of the user's named cache is listed and searched like any other", async () => {
  const listing = (await client.get('/api/list?path=/&drive=internal')).json();
  assert.ok(listing.some((e) => e.name === 'cache'), JSON.stringify(listing));
  const ws = await connect();
  assert.deepStrictEqual((await search(ws, 'guava')).results.map((r) => `${r.path}/${r.name}`), ['/cache/guava-recipe.txt']);
  ws.close();
});

test('large files are matched by name only', async () => {
  const ws = await connect();
  assert.deepStrictEqual((await search(ws, 'mango')).results, []);
  assert.deepStrictEqual((await search(ws, 'huge.log')).results.map((r) => r.name), ['huge.log']);
  ws.close();
});

test('PDF and DOCX contents match with a snippet, and a PDF hit gives its page', async () => {
  const ws = await connect();
  const pdf = (await search(ws, 'LYCHEE')).results;
  assert.deepStrictEqual(pdf.map((r) => [r.name, r.page, r.snippet]), [['two-pages.pdf', 2, 'the hidden lychee is here']]);
  const docx = (await search(ws, 'jerry like')).results;
  assert.deepStrictEqual(docx.map((r) => [r.name, r.page, r.snippet]), [['letter.docx', undefined, 'Dear reader, Tom & Jerry like quince jam.']]);
  ws.close();
});

test('encrypted, image-only and corrupt documents are skipped without stopping the search', async () => {
  const ws = await connect();
  const { results, done } = await search(ws, 'durian');
  assert.strictEqual(done.type, 'search_complete');
  assert.deepStrictEqual(results.map((r) => r.name), ['durian-notes.txt']);
  assert.deepStrictEqual((await search(ws, 'scan')).results.map((r) => r.name), ['scan.pdf']);
  ws.close();
});

test('extracted text is reused until the document changes', async () => {
  const file = path.join(papers, 'cached.docx');
  await makeDocx(file, ['a ripe persimmon']);
  // Whole seconds, so restoring it later gives back exactly the same mtime.
  const mtime = new Date(2026, 0, 1);
  fs.utimesSync(file, mtime, mtime);
  changed(file);
  const ws = await connect();
  assert.deepStrictEqual((await search(ws, 'persimmon')).results.map((r) => r.name), ['cached.docx']);
  fs.writeFileSync(file, Buffer.alloc(fs.statSync(file).size, 'z'));
  fs.utimesSync(file, mtime, mtime);
  changed(file);
  assert.deepStrictEqual((await search(ws, 'persimmon')).results.map((r) => r.name), ['cached.docx']);
  fs.utimesSync(file, mtime, new Date(2026, 0, 2));
  changed(file);
  assert.deepStrictEqual((await search(ws, 'persimmon')).results, []);
  ws.close();
});

// The index reads documents on its own thread, out of reach of these limits.
test('oversized documents and slow parses fall back to name-only matching', { skip: INDEXED }, async (t) => {
  const { docBytes, parseMs } = DOC_LIMITS;
  t.after(() => Object.assign(DOC_LIMITS, { docBytes, parseMs }));
  fs.writeFileSync(path.join(papers, 'big-ledger.pdf'), makePdf(['a tamarind entry']));
  fs.writeFileSync(path.join(papers, 'slow-ledger.pdf'), makePdf(['a feijoa entry']));
  const ws = await connect();
  DOC_LIMITS.docBytes = 100;
  assert.deepStrictEqual((await search(ws, 'tamarind')).results, []);
  DOC_LIMITS.docBytes = docBytes;
  DOC_LIMITS.parseMs = 1;
  assert.deepStrictEqual((await search(ws, 'feijoa')).results, []);
  assert.deepStrictEqual((await search(ws, 'slow-ledger')).results.map((r) => r.name), ['slow-ledger.pdf']);
  ws.close();
});

test('results stop at the cap and the completion says so', async () => {
  const ws = await connect();
  const { results, done } = await search(ws, 'banana');
  assert.strictEqual(results.length, LIMITS.results);
  assert.strictEqual(done.truncated, true);
  ws.close();
});

test('a new query cancels the one still running', async () => {
  const ws = await connect();
  ws.send(JSON.stringify({ type: 'start_search', query: 'banana' }));
  const second = await search(ws, 'report-alpha');
  assert.deepStrictEqual(second.results.map((r) => r.name), ['Report-Alpha.txt']);
  await new Promise((r) => setTimeout(r, 300));
  const completes = ws.messages.filter((m) => m.type === 'search_complete');
  assert.strictEqual(completes.length, 1, 'the canceled search never reports completion');
  const afterSecond = ws.messages.slice(ws.messages.indexOf(completes[0]));
  assert.ok(!afterSecond.some((m) => m.type === 'search_result' && m.data.name.startsWith('banana')));
  ws.close();
});

test("links aren't followed into another account's storage", async () => {
  const other = await addUser(client, server.base, 'neighbour');
  fs.writeFileSync(path.join(userRoot(dataDir, other.user.id), 'neighbour-secret-papaya.txt'), 'papaya');
  linkDir(userRoot(dataDir, other.user.id), path.join(userRoot(dataDir, user.id), 'link-to-neighbour'));
  const ws = await connect();
  assert.deepStrictEqual((await search(ws, 'papaya')).results, []);
  ws.close();
});

test('a drive the account cannot read yields nothing', async () => {
  const ws = await connect();
  const { results } = await search(ws, 'a', 'not-a-drive');
  assert.deepStrictEqual(results, []);
  ws.close();
});

test('only signed-in, same-origin pages can open the socket', async () => {
  await assert.rejects(connect(new Client(server.base)), (e) => e.status === 401);
  await assert.rejects(connect(client, { origin: 'http://evil.example' }), (e) => e.status === 403);
  await assert.rejects(connect(client, { origin: `http://127.0.0.1:${server.port + 1}` }), (e) => e.status === 403);
  await assert.rejects(connect(client, { 'sec-fetch-site': 'same-site' }), (e) => e.status === 403);
  await assert.rejects(connect(client, { 'sec-fetch-site': 'cross-site' }), (e) => e.status === 403);
});

test('a page behind a proxy that rewrites Host can still open the socket', async () => {
  const ws = await connect(client, { origin: 'https://files.example.com', 'sec-fetch-site': 'same-origin' });
  ws.close();
  const fwd = await connect(client, { origin: 'https://files.example.com', 'x-forwarded-host': 'files.example.com' });
  fwd.close();
  const ticket = await getTicket();
  const withTicket = await connect(client, { origin: 'https://files.example.com' }, ticket);
  assert.strictEqual((await search(withTicket, 'report-alpha')).results.length, 1);
  withTicket.close();
});

test('a search ticket is single-use, tied to its account, and needed cross-site', async () => {
  const foreign = { origin: 'http://evil.example' };
  await assert.rejects(connect(client, foreign), (e) => e.status === 403);
  await assert.rejects(connect(client, foreign, 'made-up'), (e) => e.status === 403);

  const ticket = await getTicket();
  (await connect(client, foreign, ticket)).close();
  await assert.rejects(connect(client, foreign, ticket), (e) => e.status === 403, 'spent ticket reused');

  const { client: other } = await addUser(client, server.base, 'ticketthief');
  await assert.rejects(connect(other, foreign, await getTicket()), (e) => e.status === 403, 'another account');

  const res = await client.post('/api/search-ticket', { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.strictEqual(res.status, 403);
  assert.strictEqual((await new Client(server.base).post('/api/search-ticket')).status, 403, 'signed out');
});

test('an oversized or malformed message closes that socket and nothing else', async () => {
  const ws = await connect();
  const closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
  ws.send('x'.repeat(64 * 1024));
  assert.strictEqual(await closed, 1009);

  const ws2 = await connect();
  ws2.send('not json');
  ws2.send(JSON.stringify({ type: 'start_search', query: { $gt: '' } }));
  ws2.send(JSON.stringify(null));
  const ok = await search(ws2, 'report-alpha');
  assert.strictEqual(ok.results.length, 1);
  ws2.close();
  assert.strictEqual((await client.get('/api/auth-status')).json().loggedIn, true, 'server still healthy');
});
