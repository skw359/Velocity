// Quick access: the account's pinned folders and recently opened files.
// Every change answers with the whole list, so the client never needs a second request.

const fs = require('fs');
const path = require('path');
const express = require('express');
const drives = require('../files/drives');
const store = require('../stores/quick-access-store');
const { isValidItemName } = require('../files/paths');
const { str, assertReadable } = require('./helpers');

async function statOrNull(driveId, p, user) {
    if (!drives.canReadDrive(driveId, user)) return null;
    const full = drives.getSafePath(p, driveId, user);
    if (!full) return null;
    try { return await fs.promises.stat(full); } catch { return null; }
}

// Pins whose folder is gone stay listed as missing: the folder may be in the trash or on a
// drive that is unplugged right now. A recent file that is gone is simply left out.
async function quickAccess(user) {
    const pinned = await Promise.all(store.listPins(user.id).map(async ({ drive, path: p }) => {
        const stats = await statOrNull(drive, p, user);
        return { drive, path: p, name: path.posix.basename(p), missing: !stats || !stats.isDirectory() };
    }));
    const recent = (await Promise.all(store.listRecent(user.id).map(async ({ drive, path: p, openedAt }) => {
        const stats = await statOrNull(drive, p, user);
        if (!stats || !stats.isFile()) return null;
        return { drive, dir: path.posix.dirname(p), name: path.posix.basename(p), openedAt, size: stats.size, mtime: stats.mtime };
    }))).filter(Boolean);
    return { pinned, recent, maxPins: store.MAX_PINS };
}

function location(src) {
    const s = src || {};
    return {
        drive: str(s.drive, 'internal') || 'internal',
        path: store.normalizePath(str(s.path, '/') || '/'),
    };
}

module.exports = function quickAccessRoutes() {
    const router = express.Router();

    router.get('/quick-access', async (req, res) => {
        res.json(await quickAccess(req.user));
    });

    router.post('/quick-access/pins', async (req, res) => {
        const { drive, path: p } = location(req.body);
        if (!assertReadable(drive, req, res)) return;
        const stats = await statOrNull(drive, p, req.user);
        if (!stats) return res.status(404).json({ error: 'not_found', message: 'That folder no longer exists.' });
        if (!stats.isDirectory()) return res.status(400).json({ error: 'not_a_folder', message: 'Only folders can be pinned.' });
        if (!store.pin(req.user.id, drive, p)) {
            return res.status(409).json({ error: 'too_many', message: `You can pin up to ${store.MAX_PINS} folders. Unpin one first.` });
        }
        res.json(await quickAccess(req.user));
    });

    router.delete('/quick-access/pins', async (req, res) => {
        const { drive, path: p } = location(req.query);
        store.unpin(req.user.id, drive, p);
        res.json(await quickAccess(req.user));
    });

    router.post('/quick-access/recent', async (req, res) => {
        const { drive, path: dir } = location(req.body);
        const name = req.body && req.body.name;
        if (!isValidItemName(name)) return res.status(400).json({ error: 'invalid_name', message: 'Invalid file name.' });
        if (!assertReadable(drive, req, res)) return;
        const p = path.posix.join(dir, name);
        const stats = await statOrNull(drive, p, req.user);
        if (!stats || !stats.isFile()) return res.status(404).json({ error: 'not_found', message: 'That file no longer exists.' });
        store.touchRecent(req.user.id, drive, p);
        res.json(await quickAccess(req.user));
    });

    // With drive and path, forgets that one file; without, the whole list.
    router.delete('/quick-access/recent', async (req, res) => {
        if (typeof req.query.path === 'string') {
            const { drive, path: p } = location(req.query);
            store.removeRecent(req.user.id, drive, p);
        } else {
            store.clearRecent(req.user.id);
        }
        res.json(await quickAccess(req.user));
    });

    return router;
};
