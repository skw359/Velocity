// What search reads and how it compares text, shared by the disk walk and the index. Used on
// worker threads too, so nothing here may load the logger or the app's database.

const path = require('path');

const MAX_TEXT_BYTES = 10 * 1024 * 1024; // larger files are matched by name only
const SNIPPET_CONTEXT = 50;

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.json', '.js', '.html', '.css', '.xml', '.yaml', '.yml',
  '.py', '.java', '.c', '.cpp', '.h', '.cs', '.sh', '.log', '.ini', '.cfg',
]);
const DOC_EXTENSIONS = new Set(['.pdf', '.docx']);

const extensionOf = (name) => path.extname(name).toLowerCase();
const isTextFile = (name) => TEXT_EXTENSIONS.has(extensionOf(name));
const isDocument = (name) => DOC_EXTENSIONS.has(extensionOf(name));

// macOS clients send accents as separate characters; composed, both spellings match.
const fold = (text) => text.normalize('NFC').toLowerCase();

// The text around a match, or null when needle (already folded) isn't in it.
function snippetOf(text, needle) {
  const at = text.toLowerCase().indexOf(needle);
  if (at === -1) return null;
  return text.slice(Math.max(0, at - SNIPPET_CONTEXT), at + needle.length + SNIPPET_CONTEXT).replace(/\s+/g, ' ').trim();
}

module.exports = { MAX_TEXT_BYTES, DOC_EXTENSIONS, isTextFile, isDocument, extensionOf, fold, snippetOf };
