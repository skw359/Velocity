const fs = require('fs');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const logger = require('../../logger');
const bandwidth = require('../../stats/bandwidth');
const drives = require('../../files/drives');
const dirSize = require('../../files/dir-size');
const media = require('../../files/media');
const trash = require('../../files/trash');
const spaceCheck = require('../../files/space-check');
const { formatBytes } = require('../../routes/helpers');
const { withFileLock, partialPathFor, commitUpload } = require('../../files/file-writes');
const davPaths = require('../paths');
const locks = require('../locks');
const { checkWrite } = require('../conditions');
const { etagFor } = require('../propfind');
const { DAV, XmlError, parse, readBody, escape } = require('../xml');
const { sendText, sendXml, sendResolveFailure, NOT_FOUND } = require('../respond');

const MS_NS = 'urn:schemas-microsoft-com:';

async function statOrNull(p) {
  try { return await fs.promises.stat(p); } catch { return null; }
}

// The target of a write, or null after answering 403/404. The top level and drives the
// account may only read are read-only.
async function resolveForWrite(ctx, rawPath = ctx.req.path) {
  const { res, user } = ctx;
  const target = await davPaths.resolve(user, rawPath);
  if (target.status) {
    if (target.atTop) sendText(res, 403, 'The top level is read-only.');
    else sendResolveFailure(res, target.status);
    return null;
  }
  if (target.top) {
    sendText(res, 403, 'The top level is read-only.');
    return null;
  }
  if (!target.writable) {
    logger.warn(`[WebDAV] ${user.username} denied write to drive ${target.driveId} [IP: ${ctx.req.ip}]`);
    sendText(res, 403, 'This drive is read-only for your account.');
    return null;
  }
  return target;
}

function isClientGone(err) {
  return err && ['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'ECONNABORTED', 'EPIPE'].includes(err.code);
}

function isFileBusy(err) {
  return err && ['EBUSY', 'EPERM', 'EACCES'].includes(err.code);
}

// Answers a failed filesystem change. True when it was answered.
function sendFsFailure(ctx, err, what) {
  const { res } = ctx;
  if (res.headersSent) return true;
  if (err && err.status && err.status < 500) { sendText(res, err.status, err.message); return true; }
  if (err && err.code === 'ENOSPC') { sendText(res, 507, 'The drive is full.'); return true; }
  if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) { sendText(res, 409, 'The parent folder does not exist.'); return true; }
  if (isFileBusy(err)) {
    logger.warn(`[WebDAV] ${what} refused by the file system: ${err.code}`);
    sendText(res, 423, 'The item is in use. Try again once it is closed.');
    return true;
  }
  return false;
}

// A replaced file goes to the trash, except an empty one and macOS metadata: Finder writes
// every file twice (empty, then its content) and rewrites .DS_Store all the time.
function keepsReplaced(name, stats) {
  return stats.size > 0 && !davPaths.isMacMetadata(name);
}

async function putMethod(ctx) {
  const { req, res, user } = ctx;
  const target = await resolveForWrite(ctx);
  if (!target) return;
  if (!target.segments.length) return sendText(res, 405, 'A folder cannot be written as a file.');
  if (req.headers['content-range']) return sendText(res, 400, 'Partial PUT is not supported.');

  const existing = await statOrNull(target.abs);
  if (existing && existing.isDirectory()) return sendText(res, 405, 'A folder cannot be written as a file.');
  const parent = await statOrNull(path.dirname(target.abs));
  if (!parent || !parent.isDirectory()) return sendText(res, 409, 'The parent folder does not exist.');
  if (!(await checkWrite(ctx, target, { member: !existing }))) return;

  let declared = null;
  if (req.headers['content-length'] !== undefined) {
    declared = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(declared) || declared < 0) return sendText(res, 400, 'Invalid Content-Length.');
  }

  const partial = partialPathFor(target.abs);
  if (declared) {
    try {
      await spaceCheck.guardUploadFile(partial, declared, target.driveId);
    } catch (e) {
      if (e instanceof spaceCheck.InsufficientSpaceError) {
        logger.warn(`[WebDAV] Refused PUT of ${target.name}: ${e.detail} [IP: ${req.ip}]`);
        return sendText(res, 507, e.detail);
      }
      logger.warn(`[WebDAV] Space check failed, writing anyway: ${e.message}`);
    }
  }

  let created = false;
  let received = 0;
  try {
    await withFileLock(target.abs, async () => {
      const counter = new Transform({
        transform(chunk, encoding, cb) { received += chunk.length; cb(null, chunk); },
      });
      try {
        await pipeline(req, counter, fs.createWriteStream(partial));
        if (declared !== null && received !== declared) {
          throw Object.assign(new Error(`Received ${received} of ${declared} bytes.`), { status: 400 });
        }
        const before = await statOrNull(target.abs);
        if (before && before.isDirectory()) throw Object.assign(new Error('A folder cannot be written as a file.'), { status: 405 });
        created = !before;
        if (before && keepsReplaced(target.name, before)) {
          await commitUpload(partial, target.abs, { user, driveId: target.driveId, dir: target.dir, replace: true });
        } else {
          await fs.promises.rename(partial, target.abs);
        }
      } catch (err) {
        await fs.promises.rm(partial, { force: true }).catch(() => {});
        throw err;
      } finally {
        bandwidth.addUploaded(received);
      }
    });
  } catch (err) {
    if (isClientGone(err)) {
      logger.warn(`[WebDAV] Client went away during PUT of ${target.name} [IP: ${req.ip}]`);
      return;
    }
    if (sendFsFailure(ctx, err, `PUT of ${target.name}`)) return;
    throw err;
  }

  // The ownCloud convention rclone and sync clients use to keep a file's modification time.
  const ocMtime = Number(req.headers['x-oc-mtime']);
  if (req.headers['x-oc-mtime'] !== undefined && Number.isFinite(ocMtime) && ocMtime > 0) {
    try {
      await fs.promises.utimes(target.abs, new Date(), new Date(ocMtime * 1000));
      res.set('X-OC-Mtime', 'accepted');
    } catch (e) {
      logger.debug(`[WebDAV] Could not set the time of ${target.name}: ${e.message}`);
    }
  }

  dirSize.invalidate(target.abs);
  if (!davPaths.isMacMetadata(target.name)) {
    media.enqueue(target.abs, drives.userCacheDir(user));
    logger.info(`[WebDAV] ${user.username} wrote ${[target.folder, ...target.segments].join('/')} (${formatBytes(received)}) [IP: ${req.ip}]`);
  }
  const st = await statOrNull(target.abs);
  if (st) res.set('ETag', etagFor(st));
  res.status(created ? 201 : 204).end();
}

async function mkcolMethod(ctx) {
  const { req, res, user } = ctx;
  const target = await resolveForWrite(ctx);
  if (!target) return;
  if (!target.segments.length) return sendText(res, 405, 'The folder already exists.');
  const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'] !== undefined;
  if (hasBody) return sendText(res, 415, 'MKCOL takes no body.');
  if (davPaths.isMacMetadata(target.name)) return sendText(res, 403, 'That name is reserved.');
  if (await statOrNull(target.abs)) return sendText(res, 405, 'Something with that name already exists.');
  const parent = await statOrNull(path.dirname(target.abs));
  if (!parent || !parent.isDirectory()) return sendText(res, 409, 'The parent folder does not exist.');
  if (!(await checkWrite(ctx, target, { member: true }))) return;
  try {
    await fs.promises.mkdir(target.abs);
  } catch (err) {
    if (err.code === 'EEXIST') return sendText(res, 405, 'Something with that name already exists.');
    if (sendFsFailure(ctx, err, `MKCOL of ${target.name}`)) return;
    throw err;
  }
  dirSize.invalidate(target.abs);
  logger.info(`[WebDAV] ${user.username} created folder ${[target.folder, ...target.segments].join('/')} [IP: ${req.ip}]`);
  res.status(201).end();
}

// Moves an item to the trash, or deletes macOS metadata outright.
async function discard(user, target, reason) {
  if (davPaths.isMacMetadata(target.name)) {
    await fs.promises.rm(target.abs, { recursive: true, force: true });
  } else {
    await trash.moveToTrash({ userId: user.id, drive: target.driveId, dir: target.dir, name: target.name, fullPath: target.abs, reason });
  }
  locks.removeUnder(target.abs);
  dirSize.invalidate(target.abs);
}

async function deleteMethod(ctx) {
  const { req, res, user } = ctx;
  const target = await resolveForWrite(ctx);
  if (!target) return;
  if (!target.segments.length) return sendText(res, 403, 'A drive cannot be deleted.');
  try { await fs.promises.lstat(target.abs); } catch { return sendText(res, 404, NOT_FOUND); }
  if (!(await checkWrite(ctx, target, { deep: true, member: true }))) return;
  try {
    await discard(user, target, 'deleted');
  } catch (err) {
    if (sendFsFailure(ctx, err, `DELETE of ${target.name}`)) return;
    throw err;
  }
  logger.info(`[WebDAV] ${user.username} deleted ${[target.folder, ...target.segments].join('/')} [IP: ${req.ip}]`);
  res.status(204).end();
}

function propElement(p, inner = '') {
  const tag = p.ns === DAV ? `D:${p.name}` : p.name;
  const nsAttr = p.ns === DAV ? '' : ` xmlns="${escape(p.ns)}"`;
  return inner ? `<${tag}${nsAttr}>${inner}</${tag}>` : `<${tag}${nsAttr}/>`;
}

// Properties are answered as set without being stored, which Windows and macOS need to
// finish a copy. The DAV: ones are computed and can't be changed. Windows' own modification
// time is applied to the file, so a copied file keeps its date.
async function proppatchMethod(ctx) {
  const { req, res } = ctx;
  const target = await resolveForWrite(ctx);
  if (!target) return;
  const st = await statOrNull(target.abs);
  if (!st) return sendText(res, 404, NOT_FOUND);

  let updates;
  try {
    const root = parse(await readBody(req));
    if (root.ns !== DAV || root.name !== 'propertyupdate') throw new XmlError('Expected a DAV:propertyupdate element.');
    updates = [];
    for (const action of root.children) {
      if (action.ns !== DAV || (action.name !== 'set' && action.name !== 'remove')) throw new XmlError('Expected set or remove.');
      for (const prop of action.children.filter((c) => c.ns === DAV && c.name === 'prop')) {
        for (const p of prop.children) updates.push({ ns: p.ns, name: p.name, set: action.name === 'set', text: p.text });
      }
    }
  } catch (err) {
    if (err.status === 413) return sendText(res, 413, 'Request body too large.');
    if (err instanceof XmlError) return sendText(res, 400, `Bad PROPPATCH body: ${err.message}`);
    throw err;
  }
  if (!(await checkWrite(ctx, target))) return;

  const forbidden = updates.filter((u) => u.ns === DAV);
  const others = updates.filter((u) => u.ns !== DAV);
  const propstat = (list, status, condition = '') => (list.length
    ? `<D:propstat><D:prop>${list.map((u) => propElement(u)).join('')}</D:prop><D:status>HTTP/1.1 ${status}</D:status>${condition}</D:propstat>`
    : '');

  let body;
  if (forbidden.length) {
    body = propstat(forbidden, '403 Forbidden', '<D:error><D:cannot-modify-protected-property/></D:error>')
      + propstat(others, '424 Failed Dependency');
  } else {
    const mtime = others.find((u) => u.ns === MS_NS && u.name === 'Win32LastModifiedTime' && u.set);
    const when = mtime ? new Date(mtime.text.trim()) : null;
    if (when && !Number.isNaN(when.getTime())) {
      await fs.promises.utimes(target.abs, st.atime, when).catch((e) => logger.debug(`[WebDAV] Could not set the time of ${target.name}: ${e.message}`));
    }
    body = propstat(others, '200 OK');
  }
  const href = davPaths.href(ctx.base, [target.folder, ...target.segments], st.isDirectory());
  sendXml(res, 207, `<D:multistatus xmlns:D="DAV:"><D:response><D:href>${escape(href)}</D:href>${body}</D:response></D:multistatus>`);
}

module.exports = {
  putMethod, mkcolMethod, deleteMethod, proppatchMethod, resolveForWrite, discard, statOrNull, sendFsFailure,
};
