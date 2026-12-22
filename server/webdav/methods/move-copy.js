// MOVE and COPY, within a drive or between drives, through the same transfer code the web
// app's operations use. Whatever an overwrite replaces goes to the trash.

const fs = require('fs');
const path = require('path');
const logger = require('../../logger');
const runner = require('../../files/operation-runner');
const spaceCheck = require('../../files/space-check');
const { changed, relocated } = require('../../files/changes');
const { isPathInside } = require('../../files/paths');
const davPaths = require('../paths');
const locks = require('../locks');
const { checkWrite } = require('../conditions');
const { sendText, sendResolveFailure, NOT_FOUND } = require('../respond');
const { resolveForWrite, discard, statOrNull, sendFsFailure } = require('./write');

function label(t) {
  return [t.folder, ...t.segments].join('/');
}

async function transfer(ctx, mode) {
  const { req, res, user } = ctx;

  const source = await davPaths.resolve(user, req.path);
  if (source.status) return sendResolveFailure(res, source.status);
  if (source.top || !source.segments.length) return sendText(res, 403, 'Drives and the top level cannot be moved or copied.');
  if (mode === 'move' && !source.writable) return sendText(res, 403, 'This drive is read-only for your account.');
  const srcStat = await statOrNull(source.abs);
  if (!srcStat) return sendText(res, 404, NOT_FOUND);

  const depthHeader = req.headers.depth == null ? 'infinity' : String(req.headers.depth).trim().toLowerCase();
  if (depthHeader !== 'infinity' && (mode === 'move' || depthHeader !== '0')) {
    return sendText(res, 400, mode === 'move' ? 'MOVE needs Depth: infinity.' : 'COPY needs Depth 0 or infinity.');
  }
  const overwriteHeader = String(req.headers.overwrite == null ? 'T' : req.headers.overwrite).trim().toUpperCase();
  if (overwriteHeader !== 'T' && overwriteHeader !== 'F') return sendText(res, 400, 'Overwrite must be T or F.');

  const destination = davPaths.destinationPath(req);
  if (destination.status) {
    return sendText(res, destination.status, destination.status === 502 ? 'The destination is not on this WebDAV server.' : 'Missing or malformed Destination.');
  }
  const resolved = await davPaths.resolve(user, destination.rawPath);
  if (resolved.status && !resolved.atTop) return sendText(res, 403, 'The destination is not allowed.');
  const target = await resolveForWrite(ctx, destination.rawPath);
  if (!target) return;
  if (!target.segments.length) return sendText(res, 403, 'A drive cannot be replaced.');

  if (path.resolve(source.abs) === path.resolve(target.abs)) return sendText(res, 403, 'The source and destination are the same.');
  const destStat = await statOrNull(target.abs);
  // On Windows and macOS "a.txt" and "A.txt" are one file: renaming between them is a
  // rename, never an overwrite of the source by itself. exFAT reports no inode numbers.
  const caseRename = !!destStat && destStat.dev === srcStat.dev && (destStat.ino !== 0
    ? destStat.ino === srcStat.ino
    : source.abs.toLowerCase() === target.abs.toLowerCase());
  if (caseRename && mode === 'copy') return sendText(res, 403, 'The source and destination are the same.');
  if (destStat && !caseRename && overwriteHeader === 'F') return sendText(res, 412, 'The destination exists and Overwrite is F.');
  if (srcStat.isDirectory() && isPathInside(source.abs, target.abs)) return sendText(res, 403, 'A folder cannot be moved or copied into itself.');
  if (destStat && !caseRename && isPathInside(target.abs, source.abs)) return sendText(res, 403, 'The destination contains the source.');
  const destParent = await statOrNull(path.dirname(target.abs));
  if (!destParent || !destParent.isDirectory()) return sendText(res, 409, 'The destination folder does not exist.');

  const checks = [{ abs: target.abs, deep: !!destStat, member: !destStat || caseRename }];
  if (mode === 'move') checks.unshift({ abs: source.abs, deep: true, member: true });
  if (!(await checkWrite(ctx, source, { checks }))) return;

  if (!caseRename && (mode === 'copy' || srcStat.dev !== destParent.dev)) {
    try {
      await spaceCheck.check({
        userId: user.id, type: mode, destDrive: target.driveId, destPath: target.dir,
        items: [{ name: source.name, sourcePath: source.dir, sourceDrive: source.driveId }],
      });
    } catch (e) {
      if (e instanceof spaceCheck.InsufficientSpaceError) {
        logger.warn(`[WebDAV] Refused ${mode} of ${label(source)}: ${e.detail} [IP: ${req.ip}]`);
        return sendText(res, 507, e.detail);
      }
      logger.warn(`[WebDAV] Space check failed, going ahead: ${e.message}`);
    }
  }

  try {
    if (caseRename) {
      await fs.promises.rename(source.abs, target.abs);
      relocated({
        userId: user.id,
        fromDrive: source.driveId, fromPath: path.posix.join(source.dir, source.name),
        toDrive: target.driveId, toPath: path.posix.join(target.dir, target.name),
      });
      changed(source.abs, target.abs);
    } else if (mode === 'copy' && depthHeader === '0' && srcStat.isDirectory()) {
      if (destStat) await discard(user, target, 'replaced');
      await fs.promises.mkdir(target.abs);
      changed(target.abs);
    } else {
      await runner.performTransferItem({
        userId: user.id,
        name: source.name,
        sourcePath: source.dir,
        sourceDrive: source.driveId,
        destPath: target.dir,
        destDrive: target.driveId,
        mode,
        conflict: 'replace',
      }, { fixedName: target.name });
    }
  } catch (err) {
    if (sendFsFailure(ctx, err, `${mode.toUpperCase()} of ${label(source)}`)) return;
    throw err;
  }

  if (mode === 'move') locks.removeUnder(source.abs);
  logger.info(`[WebDAV] ${user.username} ${mode === 'move' ? 'moved' : 'copied'} ${label(source)} to ${label(target)} [IP: ${req.ip}]`);
  res.status(destStat && !caseRename ? 204 : 201).end();
}

module.exports = {
  moveMethod: (ctx) => transfer(ctx, 'move'),
  copyMethod: (ctx) => transfer(ctx, 'copy'),
};
