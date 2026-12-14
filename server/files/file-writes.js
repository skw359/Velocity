// Writing a file under its final name, shared by browser uploads and WebDAV PUT. Both go
// through withFileLock with the destination path as key, so two writers to one file run one
// after the other rather than mixing their bytes.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('../logger');
const trash = require('./trash');
const { findFreeTransferName } = require('./paths');

const fileLocks = new Map();
async function withFileLock(key, fn) {
    const prev = fileLocks.get(key) || Promise.resolve();
    let release;
    const mine = new Promise((r) => { release = r; });
    const chained = prev.then(() => mine);
    fileLocks.set(key, chained);
    await prev;
    try {
        return await fn();
    } finally {
        release();
        if (fileLocks.get(key) === chained) fileLocks.delete(key);
    }
}

// Hashed, so it stays short whatever the length of the real name.
function partialPathFor(finalDestPath) {
    const tag = crypto.createHash('sha256').update(path.basename(finalDestPath)).digest('hex').slice(0, 16);
    return path.join(path.dirname(finalDestPath), `.velocity-upload-${tag}`);
}

// With `replace`, whatever is at the name goes to the trash first. Without it, something
// that appeared there meanwhile is kept and the file takes a free name beside it.
async function commitUpload(partial, finalDestPath, { user, driveId, dir, replace }) {
    let dest = finalDestPath;
    let existing = true;
    try { await fs.promises.lstat(dest); } catch { existing = false; }
    if (existing && replace) {
        await trash.moveToTrash({
            userId: user.id, drive: driveId, dir, name: path.basename(dest), fullPath: dest, reason: 'replaced',
        });
    } else if (existing) {
        const destDir = path.dirname(dest);
        dest = path.join(destDir, findFreeTransferName(destDir, path.basename(dest), false));
        logger.info(`[Upload] '${path.basename(finalDestPath)}' already exists and wasn't chosen to be replaced; saved as '${path.basename(dest)}'.`);
    }
    await fs.promises.rename(partial, dest);
    return dest;
}

module.exports = { withFileLock, partialPathFor, commitUpload };
