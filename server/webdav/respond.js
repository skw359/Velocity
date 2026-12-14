const { escape } = require('./xml');

const XML_HEAD = '<?xml version="1.0" encoding="utf-8"?>\n';

function sendText(res, status, text) {
  res.status(status).type('text/plain').send(`${text}\n`);
}

function sendXml(res, status, body) {
  res.status(status).type('application/xml; charset=utf-8').send(XML_HEAD + body);
}

// A DAV:error body naming the precondition that failed (RFC 4918 §16).
function sendCondition(res, status, condition, hrefs = []) {
  const inner = hrefs.length ? hrefs.map((h) => `<D:href>${escape(h)}</D:href>`).join('') : '';
  sendXml(res, status, `<D:error xmlns:D="DAV:"><D:${condition}${inner ? `>${inner}</D:${condition}>` : '/>'}</D:error>`);
}

const NOT_FOUND = 'Not found.';

function sendResolveFailure(res, status) {
  sendText(res, status, status === 404 ? NOT_FOUND : 'Bad path.');
}

module.exports = { sendText, sendXml, sendCondition, sendResolveFailure, NOT_FOUND };
