// Reads the small XML bodies WebDAV clients send, and escapes the XML sent back.
// A minimal reader rather than a library: it refuses DOCTYPEs, entity declarations, CDATA
// and processing instructions outright, so a body can't expand or pull in a file.

const DAV = 'DAV:';
const MAX_BODY_BYTES = 64 * 1024;
const MAX_DEPTH = 32;
const MAX_ELEMENTS = 2000;

class XmlError extends Error {}

const PREDEFINED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeText(raw) {
  return raw.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);|&/gi, (match, ref) => {
    if (!ref) throw new XmlError('Bare & in text.');
    if (ref[0] === '#') {
      const code = ref[1].toLowerCase() === 'x' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) throw new XmlError('Bad character reference.');
      return String.fromCodePoint(code);
    }
    if (!(ref in PREDEFINED)) throw new XmlError('Unknown entity.');
    return PREDEFINED[ref];
  });
}

const TAG = /<(\/?)([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
const ATTR = /([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;

// Returns the root element { qname, ns, name, attrs, children, text }, with ns resolved to
// its namespace URI.
function parse(input) {
  let src = String(input);
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  src = src.replace(/^\s*<\?xml\b[^?]*\?>/, '').replace(/<!--[\s\S]*?-->/g, '');
  if (src.includes('<!') || src.includes('<?')) throw new XmlError('DOCTYPEs, CDATA and processing instructions are not accepted.');

  const stack = [];
  const nsStack = [{ xml: 'http://www.w3.org/XML/1998/namespace' }];
  let root = null;
  let elements = 0;
  let pos = 0;

  while (pos < src.length) {
    const lt = src.indexOf('<', pos);
    const textEnd = lt === -1 ? src.length : lt;
    if (textEnd > pos) {
      const raw = src.slice(pos, textEnd);
      if (stack.length) stack[stack.length - 1].text += decodeText(raw);
      else if (raw.trim()) throw new XmlError('Text outside the root element.');
      pos = textEnd;
      if (lt === -1) break;
    }

    TAG.lastIndex = pos;
    const m = TAG.exec(src);
    if (!m) throw new XmlError('Malformed tag.');
    pos = TAG.lastIndex;
    const [, closing, qname, attrText, selfClosing] = m;

    if (closing) {
      if (attrText || selfClosing) throw new XmlError('Malformed closing tag.');
      const open = stack.pop();
      nsStack.pop();
      if (!open || open.qname !== qname) throw new XmlError('Mismatched closing tag.');
      continue;
    }

    if (root && !stack.length) throw new XmlError('More than one root element.');
    if (++elements > MAX_ELEMENTS) throw new XmlError('Too many elements.');
    if (stack.length >= MAX_DEPTH) throw new XmlError('Nested too deeply.');

    const scope = { ...nsStack[nsStack.length - 1] };
    const attrs = {};
    for (const a of attrText.matchAll(ATTR)) {
      const value = decodeText(a[2] !== undefined ? a[2] : a[3]);
      if (a[1] === 'xmlns') scope[''] = value;
      else if (a[1].startsWith('xmlns:')) scope[a[1].slice(6)] = value;
      else attrs[a[1]] = value;
    }
    const colon = qname.indexOf(':');
    const prefix = colon === -1 ? '' : qname.slice(0, colon);
    const ns = scope[prefix];
    if (prefix && ns === undefined) throw new XmlError(`Undeclared namespace prefix '${prefix}'.`);

    const el = { qname, ns: ns || '', name: colon === -1 ? qname : qname.slice(colon + 1), attrs, children: [], text: '' };
    if (stack.length) stack[stack.length - 1].children.push(el);
    else root = el;
    if (!selfClosing) {
      stack.push(el);
      nsStack.push(scope);
    }
  }

  if (stack.length) throw new XmlError('Unclosed element.');
  if (!root) throw new XmlError('No root element.');
  return root;
}

function child(el, ns, name) {
  return el.children.find((c) => c.ns === ns && c.name === name) || null;
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

// Also drops the control characters XML 1.0 can't carry, which a Linux file name may contain.
function escape(value) {
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

// Writes a parsed element back out with its namespace declared on itself, so it stays valid
// wherever it is placed (a LOCK owner echoed in lockdiscovery).
function serialize(el) {
  const ns = ` xmlns="${escape(el.ns)}"`;
  const attrs = Object.entries(el.attrs).filter(([k]) => !k.includes(':')).map(([k, v]) => ` ${k}="${escape(v)}"`).join('');
  const inner = el.children.length ? el.children.map(serialize).join('') : escape(el.text);
  return inner ? `<${el.name}${ns}${attrs}>${inner}</${el.name}>` : `<${el.name}${ns}${attrs}/>`;
}

function tooLarge() {
  const err = new Error('Request body too large.');
  err.status = 413;
  return err;
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      return reject(tooLarge());
    }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        req.resume();
        return reject(tooLarge());
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', (err) => { if (!done) { done = true; reject(err); } });
  });
}

module.exports = { DAV, XmlError, parse, child, escape, serialize, readBody, MAX_BODY_BYTES };
