const fs = require('fs');
const path = require('path');
const logger = require('../../logger');
const dirSize = require('../../files/dir-size');
const davPaths = require('../paths');
const locks = require('../locks');
const { checkWrite } = require('../conditions');
const { activeLock } = require('../propfind');
const { DAV, XmlError, parse, child, serialize, escape, readBody } = require('../xml');
const { sendText, sendXml, sendCondition, sendResolveFailure } = require('../respond');
const { resolveForWrite, statOrNull } = require('./write');

function sendLock(res, status, lock) {
  res.set('Lock-Token', `<${lock.token}>`);
  sendXml(res, status, `<D:prop xmlns:D="DAV:"><D:lockdiscovery>${activeLock(lock)}</D:lockdiscovery></D:prop>`);
}

// { scope, ownerXml }, from a DAV:lockinfo body.
function parseLockInfo(body) {
  const root = parse(body);
  if (root.ns !== DAV || root.name !== 'lockinfo') throw new XmlError('Expected a DAV:lockinfo element.');
  const scopeEl = child(root, DAV, 'lockscope');
  const typeEl = child(root, DAV, 'locktype');
  if (!scopeEl || !typeEl || !child(typeEl, DAV, 'write')) throw new XmlError('A lock needs a lockscope and a write locktype.');
  const scope = child(scopeEl, DAV, 'exclusive') ? 'exclusive' : child(scopeEl, DAV, 'shared') ? 'shared' : null;
  if (!scope) throw new XmlError('Unknown lockscope.');
  const owner = child(root, DAV, 'owner');
  const ownerXml = owner ? (owner.children.length ? owner.children.map(serialize).join('') : escape(owner.text)) : '';
  return { scope, ownerXml };
}

async function refreshLock(ctx, target) {
  const { req, res, user } = ctx;
  const parsed = locks.parseIf(req.headers.if);
  if (!parsed) return sendText(res, 400, 'Refreshing a lock needs its token in an If header.');
  if (!(await checkWrite(ctx, target, { checks: [] }))) return;
  const lock = locks.covering(target.abs).find((l) => parsed.tokens.has(l.token) && l.userId === user.id);
  if (!lock) return sendText(res, 412, 'No lock of yours with that token covers this item.');
  locks.refresh(lock, locks.parseTimeout(req.headers.timeout));
  sendLock(res, 200, lock);
}

async function lockMethod(ctx) {
  const { req, res, user, base } = ctx;
  const target = await resolveForWrite(ctx);
  if (!target) return;

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    if (err.status === 413) return sendText(res, 413, 'Request body too large.');
    throw err;
  }
  if (!body.trim()) return refreshLock(ctx, target);

  let info;
  try {
    info = parseLockInfo(body);
  } catch (err) {
    if (err instanceof XmlError) return sendText(res, 400, `Bad LOCK body: ${err.message}`);
    throw err;
  }
  const depth = req.headers.depth == null ? 'infinity' : String(req.headers.depth).trim().toLowerCase();
  if (depth !== '0' && depth !== 'infinity') return sendText(res, 400, 'Depth must be 0 or infinity.');

  const existing = await statOrNull(target.abs);
  const tokens = await checkWrite(ctx, target, { checks: [] });
  if (!tokens) return;
  if (locks.conflicting(target.abs, depth, info.scope).length) return sendCondition(res, 423, 'no-conflicting-lock');

  let status = 200;
  if (!existing) {
    if (davPaths.isMacMetadata(target.name) || !target.segments.length) return sendText(res, 403, 'That item cannot be locked.');
    const parent = await statOrNull(path.dirname(target.abs));
    if (!parent || !parent.isDirectory()) return sendText(res, 409, 'The parent folder does not exist.');
    if (locks.blocking(user, tokens, target.abs, { member: true, parent: path.dirname(target.abs) })) {
      return sendCondition(res, 423, 'lock-token-submitted');
    }
    // Locking an unmapped URL creates an empty file (RFC 4918 §7.3).
    try {
      await fs.promises.writeFile(target.abs, '', { flag: 'wx' });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    dirSize.invalidate(target.abs);
    status = 201;
  }

  const isCollection = !!existing && existing.isDirectory();
  const lock = locks.create({
    user,
    abs: target.abs,
    href: davPaths.href(base, [target.folder, ...target.segments], isCollection),
    depth: isCollection ? depth : '0',
    scope: info.scope,
    ownerXml: info.ownerXml,
    timeout: locks.parseTimeout(req.headers.timeout),
  });
  logger.debug(`[WebDAV] ${user.username} locked ${[target.folder, ...target.segments].join('/')} (${info.scope})`);
  sendLock(res, status, lock);
}

async function unlockMethod(ctx) {
  const { req, res, user } = ctx;
  const target = await davPaths.resolve(user, req.path);
  if (target.status) return sendResolveFailure(res, target.status);
  if (target.top) return sendCondition(res, 409, 'lock-token-matches-request-uri');
  const m = /^\s*<([^>]+)>\s*$/.exec(String(req.headers['lock-token'] || ''));
  if (!m) return sendText(res, 400, 'UNLOCK needs a Lock-Token header.');
  const lock = locks.get(m[1]);
  if (!lock || !locks.covering(target.abs).includes(lock)) return sendCondition(res, 409, 'lock-token-matches-request-uri');
  if (lock.userId !== user.id) return sendText(res, 403, 'That lock belongs to another account.');
  locks.remove(lock.token);
  res.status(204).end();
}

module.exports = { lockMethod, unlockMethod };
