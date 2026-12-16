// What takes up space on a drive: sizes of everything in a folder, and duplicate files.

const fs = require('fs');
const path = require('path');
const express = require('express');
const logger = require('../logger');
const disk = require('../files/disk-space');
const drives = require('../files/drives');
const dirSize = require('../files/dir-size');
const duplicates = require('../files/duplicates');
const trash = require('../files/trash');
const { str, assertReadable, assertWritable } = require('./helpers');

// The size workers are shared with the file list, so one large folder can't fill their queue.
const CONCURRENT_SIZES = 2;

// Trash is reported on its own, and on an external drive that folder holds every account's.
const isCounted = (entry) => entry.name !== trash.EXTERNAL_TRASH_NAME && (entry.isFile() || entry.isDirectory());

async function measureAll(items, isStopped, onSize) {
    const pending = [...items];
    await Promise.all(Array.from({ length: CONCURRENT_SIZES }, async () => {
        while (pending.length && !isStopped()) {
            const item = pending.shift();
            let size = 0;
            try {
                ({ size } = await dirSize.measure(item.full));
            } catch (err) {
                logger.debug(`[Size] Could not size ${item.full}: ${err.message}`);
            }
            onSize(item, size);
        }
    }));
}

function sendFailure(res, e, what) {
    if (e instanceof duplicates.DuplicateError) return res.status(e.status).json({ error: 'duplicates', message: e.message });
    logger.error(`[Duplicates] ${what} failed: ${e && e.stack ? e.stack : e}`);
    res.status(500).json({ error: 'server_error', message: `Could not ${what}.` });
}

module.exports = function diskUsageRoutes() {
    const router = express.Router();

    // One JSON object per line: the folder's entries straight away, each folder's size as it
    // is measured, then the totals.
    router.get('/disk-usage', async (req, res) => {
        const folder = str(req.query.path, '/') || '/';
        const drive = str(req.query.drive, 'internal') || 'internal';
        if (!assertReadable(drive, req, res)) return;
        const target = drives.getSafePath(folder, drive, req.user);
        if (!target) return res.status(400).json({ error: 'bad_path', message: 'Invalid path.' });

        let dirents;
        try {
            if (drive === 'internal' && target === drives.getDriveRoot(drive, req.user)) await fs.promises.mkdir(target, { recursive: true });
            dirents = (await fs.promises.readdir(target, { withFileTypes: true })).filter(isCounted);
        } catch (err) {
            if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return res.status(404).json({ error: 'not_found', message: 'That folder no longer exists.' });
            logger.error(`[Size] Could not read ${target}: ${err.message}`);
            return res.status(500).json({ error: 'server_error', message: 'Could not read that folder.' });
        }

        const full = (entry) => path.join(target, entry.name);
        const visible = dirents.filter((e) => !drives.isHiddenSystemEntry(e.name));
        const hidden = dirents.filter((e) => drives.isHiddenSystemEntry(e.name));
        const entries = await Promise.all(visible.map(async (e) => {
            if (e.isDirectory()) return { name: e.name, type: 'folder', size: null };
            const size = await fs.promises.lstat(full(e)).then((s) => s.size, () => 0);
            return { name: e.name, type: 'file', size };
        }));

        let stopped = false;
        res.on('close', () => { stopped = true; });
        res.set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
        const send = (line) => { if (!stopped) res.write(`${JSON.stringify(line)}\n`); };
        try {
            send({ type: 'entries', entries, hiddenCount: hidden.length });
            const folders = visible.filter((e) => e.isDirectory()).map((e) => ({ name: e.name, full: full(e) }));
            await measureAll(folders, () => stopped, (item, size) => send({ type: 'size', name: item.name, size }));
            let hiddenSize = 0;
            await measureAll(hidden.map((e) => ({ full: full(e) })), () => stopped, (item, size) => { hiddenSize += size; });
            if (stopped) return;
            const volume = await disk.check(target).catch(() => null);
            send({
                type: 'done',
                hiddenSize,
                trashSize: trash.usedBy(req.user.id, drive),
                disk: volume && { used: volume.total - volume.free, total: volume.total },
            });
            res.end();
        } catch (err) {
            logger.error(`[Size] Disk usage of ${target} failed: ${err.message}`);
            res.destroy();
        }
    });

    router.get('/duplicates', (req, res) => res.json({ scan: duplicates.status(req.user) }));

    router.post('/duplicates', async (req, res) => {
        const body = req.body || {};
        const drive = str(body.drive, 'internal') || 'internal';
        const minSize = Number.isSafeInteger(body.minSize) && body.minSize > 0 ? body.minSize : 1;
        if (!assertReadable(drive, req, res)) return;
        try {
            res.json({ scan: await duplicates.start(req.user, drive, minSize) });
        } catch (e) {
            sendFailure(res, e, 'start the scan');
        }
    });

    router.delete('/duplicates', (req, res) => {
        duplicates.cancel(req.user);
        res.json({ ok: true });
    });

    router.post('/duplicates/clean', async (req, res) => {
        const body = req.body || {};
        const fileIds = Array.isArray(body.fileIds) ? body.fileIds.filter(Number.isInteger) : [];
        if (fileIds.length === 0) return res.status(400).json({ error: 'bad_request', message: 'No files chosen.' });
        const scan = duplicates.status(req.user);
        if (scan && !assertWritable(scan.drive, req, res)) return;
        try {
            const clientId = typeof body.clientId === 'string' ? body.clientId.slice(0, 100) : undefined;
            res.json(await duplicates.clean(req.user, { scanId: str(body.scanId), fileIds, clientId }));
        } catch (e) {
            sendFailure(res, e, 'move those files to the trash');
        }
    });

    return router;
};
