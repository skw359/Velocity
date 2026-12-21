// File requests: a link that lets anyone who has it upload into one of the owner's folders
// without seeing what's in it. Mounted inside the public share router, which resolves the
// link (expiry, password, pause, owner access) before these handlers run.
//
// Each upload names itself with a random id from the visitor's browser, and its chunks go
// into a hidden partial file keyed by that id, so two visitors sending files with the same
// name never write into each other's. A finished file takes a free name beside anything
// already there: a request never replaces or reveals an existing file.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const express = require('express');
const logger = require('../logger');
const bandwidth = require('../stats/bandwidth');
const drives = require('../files/drives');
const spaceCheck = require('../files/space-check');
const media = require('../files/media');
const dirSize = require('../files/dir-size');
const shareStore = require('../stores/share-store');
const userStore = require('../stores/user-store');
const { sanitizePathSegment, resolveInside, ensureDir } = require('../files/paths');
const { withFileLock, commitUpload } = require('../files/file-writes');
const {
    CHUNK_SIZE, UploadError, parseChunkHeaders, decodeHeader, byteLimit, fileSize,
    applyChunkTimeout, finishPartial, isClientGone,
} = require('../files/chunked-upload');
const { str, formatBytes } = require('./helpers');

const PARTIAL_PREFIX = '.velocity-request-';
const UPLOADER_NAME_MAX = 64;
// Left free on the owner's drive, so strangers with the link can't fill it to the last byte.
const FREE_SPACE_RESERVE = 1024 * 1024 * 1024;
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
// A re-sent last chunk whose reply was lost must not save the file a second time.
const COMPLETED_MEMORY_MS = 60 * 60 * 1000;
const completed = new Map();

function rememberCompleted(key) {
    completed.set(key, Date.now() + COMPLETED_MEMORY_MS);
    if (completed.size > 10000) {
        const now = Date.now();
        for (const [k, until] of completed) if (until <= now) completed.delete(k);
    }
}

function wasCompleted(key) {
    const until = completed.get(key);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    completed.delete(key);
    return false;
}

// One folder level named after the visitor, or '' for none. Never hidden, so the owner sees it.
function uploaderFolder(raw) {
    const name = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, UPLOADER_NAME_MAX).trim();
    if (!name) return '';
    return sanitizePathSegment(name.replace(/^\.+/, ''), '');
}

// The listing hides dot-files, and the owner must see everything sent to them.
function requestFileName(raw) {
    const base = sanitizePathSegment(path.basename(String(raw).replace(/\\/g, '/')), 'upload');
    return base.startsWith('.') ? `_${base}` : base;
}

function partialPathFor(finalDestPath, uploadId) {
    const tag = crypto.createHash('sha256').update(`${uploadId}\n${path.basename(finalDestPath)}`).digest('hex').slice(0, 24);
    return path.join(path.dirname(finalDestPath), `${PARTIAL_PREFIX}${tag}`);
}

// Where a resumed upload continues: whole chunks already on disk.
async function resumeOffset(partialPath) {
    const size = await fileSize(partialPath);
    return size > 0 ? Math.floor(size / CHUNK_SIZE) * CHUNK_SIZE : 0;
}

// resolveRequest(req, res) -> { rec, owner, root } or null once it has sent the refusal.
function fileRequestRoutes(resolveRequest) {
    const router = express.Router();

    router.post('/:token/upload-chunk', async (req, res) => {
        const r = resolveRequest(req, res);
        if (!r) { req.resume(); return; }
        const { rec, owner, root } = r;

        let meta, uploadId, folder;
        try {
            meta = parseChunkHeaders(req);
            uploadId = str(req.headers['x-upload-id']);
            if (!/^[0-9a-f]{32}$/.test(uploadId)) throw new UploadError(400, 'Missing upload id.');
            folder = uploaderFolder(decodeHeader(req.headers['x-uploader-name'], ''));
        } catch (e) {
            req.resume();
            return res.status(e.status || 400).json({ error: 'invalid_chunk', message: e.message });
        }
        const { chunkIndex, totalFileSize, start, length, isLast } = meta;
        const fileName = requestFileName(meta.fileName);
        const relative = folder ? path.join(folder, fileName) : fileName;
        const finalDestPath = resolveInside(root, relative);
        if (!finalDestPath || finalDestPath === root) {
            req.resume();
            return res.status(400).json({ error: 'invalid_chunk', message: 'That file name cannot be used.' });
        }
        const partialPath = partialPathFor(finalDestPath, uploadId);
        const completedKey = `${rec.token}\n${uploadId}\n${relative}`;
        if (wasCompleted(completedKey)) {
            req.resume();
            return res.json({ received: totalFileSize, done: true });
        }

        if (chunkIndex === 0) {
            try {
                await spaceCheck.guardUploadFile(partialPath, totalFileSize + FREE_SPACE_RESERVE, rec.drive);
            } catch (e) {
                if (e instanceof spaceCheck.InsufficientSpaceError) {
                    req.resume();
                    logger.warn(`[Requests] Refused ${relative} for ${rec.token}: ${e.detail} [IP: ${req.ip}]`);
                    // Says nothing about how much space the owner has.
                    return res.status(507).json({ error: 'insufficient_space', message: "There isn't enough free space to receive this file." });
                }
                logger.warn(`[Requests] Space check failed, uploading anyway: ${e.message}`);
            }
        }

        applyChunkTimeout(req, res);
        let savedPath = null;
        try {
            await withFileLock(partialPath, async () => {
                if (chunkIndex === 0) {
                    await ensureDir(path.dirname(finalDestPath));
                    logger.info(`[Requests] Receiving ${relative} (${formatBytes(totalFileSize)}) for ${rec.token} [IP: ${req.ip}]`);
                } else if (await fileSize(partialPath) < start) {
                    throw new UploadError(409, 'Upload out of order; resume from the server offset.', {
                        error: 'upload_out_of_order',
                        offset: await resumeOffset(partialPath),
                    });
                }

                const limiter = byteLimit(length);
                const out = fs.createWriteStream(partialPath, { flags: chunkIndex === 0 ? 'w' : 'r+', start });
                try {
                    await pipeline(req, limiter, out);
                } finally {
                    bandwidth.addUploaded(limiter.bytes());
                }
                if (limiter.bytes() !== length) {
                    throw new UploadError(400, `Chunk ${chunkIndex} is incomplete (${limiter.bytes()} of ${length} bytes).`);
                }

                if (isLast) {
                    const size = await finishPartial(partialPath, totalFileSize);
                    if (size !== totalFileSize) {
                        throw new UploadError(409, `File is incomplete (${size} of ${totalFileSize} bytes).`, {
                            error: 'upload_incomplete',
                            offset: await resumeOffset(partialPath),
                        });
                    }
                    // Locked on the final name, like signed-in uploads, so two commits can't take one name.
                    savedPath = await withFileLock(finalDestPath, () => commitUpload(partialPath, finalDestPath, {
                        user: owner, driveId: rec.drive, dir: path.posix.join(rec.path, rec.name, folder), replace: false,
                    }));
                }
            });
        } catch (e) {
            if (e instanceof UploadError) {
                if (!req.complete) req.resume();
                logger.warn(`[Requests] Refused chunk ${chunkIndex} of ${relative} for ${rec.token}: ${e.message} [IP: ${req.ip}]`);
                if (!res.headersSent) res.status(e.status).json({ error: 'invalid_chunk', message: e.message, ...e.extra });
                return;
            }
            if (isClientGone(e)) {
                logger.warn(`[Requests] Visitor went away during chunk ${chunkIndex} of ${relative} for ${rec.token}`);
                return;
            }
            logger.error(`[Requests] Write error for ${relative} at "${finalDestPath}" for ${rec.token} [IP: ${req.ip}]: ${e && e.stack ? e.stack : e}`);
            if (!res.headersSent) res.status(500).json({ error: 'write_failed', message: 'The file could not be saved.' });
            return;
        }

        if (savedPath) {
            rememberCompleted(completedKey);
            shareStore.noteReceived(rec.token, totalFileSize);
            dirSize.invalidate(savedPath);
            media.enqueue(savedPath, drives.userCacheDir(owner));
            logger.info(`[Requests] Received ${path.relative(root, savedPath)} (${formatBytes(totalFileSize)}) for ${rec.token} [IP: ${req.ip}]`);
        }
        res.json({ received: start + length, done: isLast });
    });

    return router;
}

// Partial files sit in the request's folder or one level down (a visitor's named folder).
async function sweepFolder(root, olderThan) {
    let removed = 0;
    const visit = async (dir, depth) => {
        let entries;
        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            const abs = path.join(dir, entry.name);
            if (entry.isFile() && entry.name.startsWith(PARTIAL_PREFIX)) {
                try {
                    if ((await fs.promises.stat(abs)).mtimeMs <= olderThan) {
                        await fs.promises.rm(abs, { force: true });
                        removed++;
                    }
                } catch { /* still being written, or already gone */ }
            } else if (depth === 0 && entry.isDirectory()) {
                await visit(abs, 1);
            }
        }
    };
    await visit(root, 0);
    return removed;
}

function requestRoot(rec) {
    return drives.getSafePathForUser(path.join(rec.path, rec.name), rec.drive, rec.ownerId);
}

// Removes partial files idle for maxAgeMs, from every request or only the one given.
async function sweepRequestPartials({ maxAgeMs = ABANDONED_AFTER_MS, rec } = {}) {
    const olderThan = Date.now() - maxAgeMs;
    let removed = 0;
    for (const r of rec ? [rec] : shareStore.listRequests()) {
        if (!userStore.getById(r.ownerId)) continue;
        const root = requestRoot(r);
        if (root) removed += await sweepFolder(root, olderThan);
    }
    if (removed) logger.info(`[Requests] Removed ${removed} unfinished upload${removed === 1 ? '' : 's'}.`);
    return removed;
}

module.exports = { fileRequestRoutes, sweepRequestPartials, requestRoot, PARTIAL_PREFIX };
