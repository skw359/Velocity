// The chunk protocol shared by signed-in uploads (routes/uploads.js) and file request
// uploads (routes/file-requests.js): fixed-size chunks written at their own offsets, each
// checked against the declared file size.

const fs = require('fs');
const { Transform } = require('stream');

const CHUNK_SIZE = 10 * 1024 * 1024; // MUST match CHUNK_SIZE in client/src/hooks/useUpload.js and client/src/pages/RequestUpload.jsx
// A chunk whose connection sends nothing for this long is abandoned, freeing its file for
// the client's retry (the server has no other request timeout).
const CHUNK_IDLE_TIMEOUT_MS = 2 * 60 * 1000;

class UploadError extends Error {
    constructor(status, message, extra = {}) {
        super(message);
        this.status = status;
        this.extra = extra;
    }
}

function count(value) {
    const s = String(value == null ? '' : value).trim();
    return /^\d{1,15}$/.test(s) ? Number(s) : NaN;
}

function decodeHeader(value, fallback) {
    if (value == null || value === '') return fallback;
    try {
        return decodeURIComponent(String(value));
    } catch {
        throw new UploadError(400, 'Malformed upload header.');
    }
}

function expectedChunkCount(totalSize) {
    return Math.max(1, Math.ceil(totalSize / CHUNK_SIZE));
}

function chunkLength(index, totalChunks, totalSize) {
    return index === totalChunks - 1 ? totalSize - index * CHUNK_SIZE : CHUNK_SIZE;
}

function parseChunkHeaders(req) {
    const h = req.headers;
    const fileName = decodeHeader(h['x-file-name'], '');
    if (!fileName) throw new UploadError(400, 'Missing file name.');
    const meta = {
        fileName,
        relativePath: decodeHeader(h['x-relative-path'], fileName),
        currentPath: decodeHeader(h['x-current-path'], '/'),
        driveId: decodeHeader(h['x-drive-id'], 'internal'),
        chunkIndex: count(h['x-chunk-index']),
        totalChunks: count(h['x-total-chunks']),
        totalFileSize: count(h['x-total-file-size']),
        opId: typeof h['x-op-id'] === 'string' && h['x-op-id'] ? h['x-op-id'] : null,
    };
    if (!Number.isSafeInteger(meta.totalFileSize)) throw new UploadError(400, 'Invalid file size.');
    if (!Number.isSafeInteger(meta.totalChunks) || meta.totalChunks !== expectedChunkCount(meta.totalFileSize)) {
        throw new UploadError(400, 'Chunk count does not match the file size.');
    }
    if (!Number.isSafeInteger(meta.chunkIndex) || meta.chunkIndex >= meta.totalChunks) {
        throw new UploadError(400, 'Chunk index out of range.');
    }
    meta.start = meta.chunkIndex * CHUNK_SIZE;
    meta.length = chunkLength(meta.chunkIndex, meta.totalChunks, meta.totalFileSize);
    meta.isLast = meta.chunkIndex === meta.totalChunks - 1;
    const declared = h['content-length'];
    if (declared !== undefined && count(declared) !== meta.length) {
        throw new UploadError(400, `Chunk ${meta.chunkIndex} must be ${meta.length} bytes.`);
    }
    return meta;
}

// Passes bytes through, failing as soon as more than `limit` arrive.
function byteLimit(limit) {
    let seen = 0;
    const t = new Transform({
        transform(chunk, encoding, cb) {
            seen += chunk.length;
            if (seen > limit) return cb(new UploadError(400, 'Chunk is larger than declared.'));
            cb(null, chunk);
        },
    });
    t.bytes = () => seen;
    return t;
}

async function fileSize(file) {
    try {
        return (await fs.promises.stat(file)).size;
    } catch {
        return -1;
    }
}

// Cuts off a chunk whose sender goes quiet, and clears the socket timeout once the chunk is
// answered: keep-alive reuses the socket, and a later long request on it mustn't be cut off.
function applyChunkTimeout(req, res) {
    req.setTimeout(CHUNK_IDLE_TIMEOUT_MS, () => {
        req.destroy(Object.assign(new Error('Chunk upload stalled.'), { code: 'ECONNABORTED' }));
    });
    res.once('finish', () => { if (req.socket) req.socket.setTimeout(0); });
}

// Drops any stale tail past the declared size, then returns the size on disk.
async function finishPartial(partialPath, totalFileSize) {
    const fh = await fs.promises.open(partialPath, 'r+');
    try {
        if ((await fh.stat()).size > totalFileSize) await fh.truncate(totalFileSize);
        return (await fh.stat()).size;
    } finally {
        await fh.close();
    }
}

function isClientGone(e) {
    return !!e && (e.code === 'ERR_STREAM_PREMATURE_CLOSE' || e.code === 'ECONNRESET' || e.code === 'ECONNABORTED');
}

module.exports = {
    CHUNK_SIZE,
    UploadError,
    parseChunkHeaders,
    decodeHeader,
    byteLimit,
    fileSize,
    applyChunkTimeout,
    finishPartial,
    isClientGone,
};
