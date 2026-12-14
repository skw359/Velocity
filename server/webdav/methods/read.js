const fs = require('fs');
const path = require('path');
const logger = require('../../logger');
const drives = require('../../files/drives');
const disk = require('../../files/disk-space');
const { sendUserFile } = require('../../files/user-content');
const { countDownloadBytes, formatBytes } = require('../../routes/helpers');
const davPaths = require('../paths');
const locks = require('../locks');
const propfind = require('../propfind');
const { XmlError, escape, readBody } = require('../xml');
const { sendText, sendCondition, sendResolveFailure, NOT_FOUND } = require('../respond');

const STARTED = new Date();

function resource(base, names, displayName, stats, extra = {}) {
  const isCollection = !stats || stats.isDirectory();
  return { href: davPaths.href(base, names, isCollection), displayName, isCollection, stats, writable: false, ...extra };
}

async function childResources(base, target, user) {
  let entries;
  try {
    entries = await fs.promises.readdir(target.abs, { withFileTypes: true });
  } catch (err) {
    logger.warn(`[WebDAV] Could not list ${[target.folder, ...target.segments].join('/')}: ${err.code || err.message}`);
    return [];
  }
  const out = await Promise.all(entries.map(async (entry) => {
    if (drives.isHiddenSystemEntry(entry.name)) return null;
    const rel = [...target.segments, entry.name];
    let abs = path.join(target.abs, entry.name);
    // Links that leave the drive aren't listed, so nothing listed answers 404.
    if (entry.isSymbolicLink()) {
      abs = drives.getSafePath(rel.join('/'), target.driveId, user);
      if (!abs) return null;
    }
    try {
      const st = await fs.promises.stat(abs);
      if (!st.isFile() && !st.isDirectory()) return null;
      return resource(base, [target.folder, ...rel], entry.name, st, { abs, writable: target.writable });
    } catch {
      return null;
    }
  }));
  return out.filter(Boolean);
}

async function topLevelResources(base, user) {
  const out = [];
  for (const f of davPaths.driveFolders(user)) {
    const root = drives.getDriveRoot(f.driveId, user);
    let st = null;
    try { st = await fs.promises.stat(root); } catch { /* not there */ }
    if (f.driveId !== 'internal' && !(st && st.isDirectory())) continue;
    out.push(resource(base, [f.name], f.name, st && st.isDirectory() ? st : null, {
      abs: root, driveId: f.driveId, writable: drives.canWriteDrive(f.driveId, user),
    }));
  }
  return out;
}

async function quotaOf(root) {
  try {
    const { available, free, total } = await disk.check(root);
    return { available, used: total - free };
  } catch {
    return null;
  }
}

// Missing Depth is treated as 1, as Sabre/Nextcloud do; infinity is refused so one request
// can't walk a whole drive.
async function propfindMethod(ctx) {
  const { req, res, user, base } = ctx;
  const depth = String(req.headers.depth == null ? '1' : req.headers.depth).trim().toLowerCase();
  if (depth === 'infinity') return sendCondition(res, 403, 'propfind-finite-depth');
  if (depth !== '0' && depth !== '1') return sendText(res, 400, 'Depth must be 0 or 1.');

  let request;
  try {
    request = propfind.parseRequest(await readBody(req));
  } catch (err) {
    if (err.status === 413) return sendText(res, 413, 'Request body too large.');
    if (err instanceof XmlError) return sendText(res, 400, `Bad PROPFIND body: ${err.message}`);
    throw err;
  }

  const target = await davPaths.resolve(user, req.path);
  if (target.status) return sendResolveFailure(res, target.status);

  const resources = [];
  if (target.top) {
    const stats = { mtime: STARTED, birthtime: STARTED, birthtimeMs: STARTED.getTime(), isDirectory: () => true };
    resources.push(resource(base, [], 'Velocity', stats));
    if (depth === '1') {
      await davPaths.refreshDrives();
      resources.push(...await topLevelResources(base, user));
    }
  } else {
    let st;
    try { st = await fs.promises.stat(target.abs); } catch { return sendText(res, 404, NOT_FOUND); }
    if (!st.isFile() && !st.isDirectory()) return sendText(res, 404, NOT_FOUND);
    const names = [target.folder, ...target.segments];
    resources.push(resource(base, names, names[names.length - 1], st, { abs: target.abs, writable: target.writable }));
    if (depth === '1' && st.isDirectory()) resources.push(...await childResources(base, target, user));
  }

  const quotas = new Map();
  for (const r of resources) {
    if (!r.abs) continue;
    r.locks = locks.covering(r.abs);
    if (r.isCollection && propfind.wantsQuota(request)) {
      const root = r.driveId ? r.abs : target.root;
      if (!quotas.has(root)) quotas.set(root, await quotaOf(root));
      r.quota = quotas.get(root);
    }
  }

  res.status(207).type('application/xml; charset=utf-8').send(propfind.multistatus(resources, request));
}

function folderPage(res, title, links) {
  const items = links.map((l) => `<li><a href="${escape(l.href)}">${escape(l.displayName)}${l.isCollection ? '/' : ''}</a></li>`).join('\n');
  res.status(200).type('text/html; charset=utf-8').send(
    `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${escape(title)}</title></head>`
    + `<body><h1>${escape(title)}</h1><ul>\n${items}\n</ul>`
    + '<p>This is a WebDAV folder. Connect to it from your file manager to browse it there.</p></body></html>\n',
  );
}

async function getMethod(ctx) {
  const { req, res, user, base } = ctx;
  const target = await davPaths.resolve(user, req.path);
  if (target.status) return sendResolveFailure(res, target.status);
  if (target.top) return folderPage(res, 'Velocity', await topLevelResources(base, user));

  let st;
  try { st = await fs.promises.stat(target.abs); } catch { return sendText(res, 404, NOT_FOUND); }
  const names = [target.folder, ...target.segments];
  if (st.isDirectory()) {
    const children = await childResources(base, target, user);
    children.sort((a, b) => (b.isCollection - a.isCollection) || a.displayName.localeCompare(b.displayName));
    return folderPage(res, names.join(' / '), children);
  }
  if (!st.isFile()) return sendText(res, 404, NOT_FOUND);

  if (req.method === 'GET' && !req.headers.range) {
    logger.info(`[WebDAV] ${user.username} read ${names.join('/')} (${formatBytes(st.size)}) [IP: ${req.ip}]`);
  }
  countDownloadBytes(req, res, () => sendUserFile(req, res, target.abs));
}

module.exports = { propfindMethod, getMethod };
