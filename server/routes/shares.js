// Share links: management for signed-in owners, and the public view anyone with a link
// (or, for a restricted link, only its owner) can open. File requests are share records too
// (type 'request'), with their own public upload route in file-requests.js; they never list
// or serve anything.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const bcrypt = require('bcrypt');
const config = require('../config');
const logger = require('../logger');
const auth = require('../auth');
const bandwidth = require('../stats/bandwidth');
const drives = require('../files/drives');
const shareStore = require('../stores/share-store');
const userStore = require('../stores/user-store');
const { isValidItemName, resolveInside, uniqueEntryNames } = require('../files/paths');
const { sendUserFile, applyUserContentHeaders } = require('../files/user-content');
const { str, assertReadable, assertWritable, resolveSelection, countDownloadBytes } = require('./helpers');
const { fileRequestRoutes, sweepRequestPartials } = require('./file-requests');

const form = multer({ limits: { fields: 20, fieldSize: 64 * 1024, files: 0, parts: 30 } }).none();
const unlockJson = express.json({ limit: '4kb' });

const PASSWORD_MIN_LENGTH = 6;
const MESSAGE_MAX_LENGTH = 500;
const PASSWORD_MAX_BYTES = 72; // bcrypt ignores everything past 72 bytes
const MAX_EXPIRY_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const UNLOCK_COOKIE = 'velocity.share';
const UNLOCK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// Never exposes the share's on-disk path or drive.
function ownerShare(rec) {
    return {
        token: rec.token,
        name: rec.name,
        type: rec.type,
        access: rec.access,
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt || null,
        expired: shareStore.isExpired(rec),
        hasPassword: !!rec.passwordHash,
        url: `/share/${rec.token}`,
        ...(rec.type === 'request' && {
            message: rec.message || '',
            received: rec.received || { files: 0, bytes: 0, lastAt: null },
        }),
    };
}

// Bound to the current hash, so changing the password signs out everyone who unlocked the link.
let unlockKey = null;
function unlockProof(rec) {
    if (!unlockKey) unlockKey = crypto.createHmac('sha256', auth.getSessionSecret()).update('share-unlock').digest();
    return crypto.createHmac('sha256', unlockKey).update(`${rec.token}\n${rec.passwordHash}`).digest('base64url');
}

function cookieValues(req, name) {
    const values = [];
    for (const part of String(req.headers.cookie || '').split(';')) {
        const i = part.indexOf('=');
        if (i > 0 && part.slice(0, i).trim() === name) values.push(part.slice(i + 1).trim());
    }
    return values;
}

function isUnlocked(req, rec) {
    const want = Buffer.from(unlockProof(rec));
    return cookieValues(req, UNLOCK_COOKIE).some((v) => {
        const got = Buffer.from(v);
        return got.length === want.length && crypto.timingSafeEqual(got, want);
    });
}

function unlockCookieOptions(req, rec) {
    const untilExpiry = rec.expiresAt ? Date.parse(rec.expiresAt) - Date.now() : Infinity;
    return {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.SECURE_COOKIES === 'auto' ? req.secure : config.SECURE_COOKIES,
        path: `/api/public/share/${rec.token}`,
        maxAge: Math.max(0, Math.min(UNLOCK_MAX_AGE_MS, untilExpiry)),
    };
}

function gateShare(req, rec) {
    if (!rec) return [404, 'not_found'];
    if (shareStore.isExpired(rec)) return [410, 'expired'];
    // 'restricted' means the owner only (for a request: paused); any other signed-in account is a stranger.
    const isOwner = shareStore.isOwner(rec, req.session.userId);
    if (rec.access !== 'public' && !isOwner) return [403, rec.type === 'request' ? 'paused' : 'login_required'];
    if (rec.passwordHash && !isOwner && !isUnlocked(req, rec)) return [401, 'password_required'];
    return null;
}

// Sends the error response itself and returns null on failure.
function resolveShare(req, res) {
    const rec = shareStore.get(str(req.params.token));
    // A request's folder is for uploading into, never for looking at.
    if (rec && rec.type === 'request') { res.status(404).json({ error: 'not_found' }); return null; }
    const refused = gateShare(req, rec);
    if (refused) { res.status(refused[0]).json({ error: refused[1] }); return null; }
    // A link can't outlive its owner's access. Checked per view, so reinstating the
    // account brings its links back.
    const owner = userStore.getById(rec.ownerId);
    if (!owner || owner.status !== 'active' || !drives.canReadDrive(rec.drive, owner)) {
        res.status(404).json({ error: 'gone' }); return null;
    }
    // Resolve inside the owner's storage, never the viewer's.
    if (rec.items) {
        // A multi-item share has no folder of its own: its root lists whichever items still exist.
        const entries = rec.items
            .map((it) => ({ name: it.entryName, abs: drives.getSafePathForUser(path.join(it.path, it.name), rec.drive, rec.ownerId) }))
            .filter((e) => e.abs && fs.existsSync(e.abs));
        if (entries.length === 0) { res.status(404).json({ error: 'gone' }); return null; }
        return { rec, entries };
    }
    const root = drives.getSafePathForUser(path.join(rec.path, rec.name), rec.drive, rec.ownerId);
    if (!root || !fs.existsSync(root)) { res.status(404).json({ error: 'gone' }); return null; }
    return { rec, root };
}

// The folder a file request uploads into, or null once the refusal is sent. A request stops
// taking files when its owner loses write access, exactly as a share stops opening.
function resolveRequest(req, res) {
    const rec = shareStore.get(str(req.params.token));
    if (rec && rec.type !== 'request') { res.status(404).json({ error: 'not_found' }); return null; }
    const refused = gateShare(req, rec);
    if (refused) { res.status(refused[0]).json({ error: refused[1] }); return null; }
    const owner = userStore.getById(rec.ownerId);
    if (!owner || owner.status !== 'active' || !drives.canWriteDrive(rec.drive, owner)) {
        res.status(404).json({ error: 'gone' }); return null;
    }
    const root = drives.getSafePathForUser(path.join(rec.path, rec.name), rec.drive, rec.ownerId);
    let isDir = false;
    try { isDir = !!root && fs.statSync(root).isDirectory(); } catch { /* gone */ }
    if (!isDir) { res.status(404).json({ error: 'gone' }); return null; }
    return { rec, owner, root };
}

// Returns null if the subpath would escape the share (lexically or through a link) or
// names something the listing hides. In a multi-item share the first segment picks the
// item, and its root (no subpath) has no single path on disk.
function resolveShareSubpath(r, subpath) {
    const segments = String(subpath).split(/[\\/]/).filter(Boolean);
    if (segments.some((seg) => seg === '..' || drives.isHiddenSystemEntry(seg))) return null;
    let root = r.root;
    let rest = segments;
    if (r.entries) {
        const entry = r.entries.find((e) => e.name === segments[0]);
        if (!entry) return null;
        root = entry.abs;
        rest = segments.slice(1);
    }
    return rest.length ? resolveInside(root, rest.join('/')) : root;
}

// Streams a zip that `fill(archive)` populates; stops zipping if the viewer disconnects.
function streamShareZip(res, fileName, fill) {
    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', (err) => {
        if (!res.headersSent) res.status(500).send('Error creating archive.');
        else res.destroy(err);
    });
    archive.on('warning', (err) => logger.warn(`[Shares] Archive warning: ${err.code || err.message}`));
    archive.on('end', () => bandwidth.addDownloaded(archive.pointer()));
    res.on('close', () => { if (!res.writableFinished) archive.abort(); });
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.attachment(fileName);
    archive.pipe(res);
    fill(archive);
    archive.finalize().catch(() => { /* surfaced via 'error' above */ });
}

function parseShareChanges(body, rec) {
    const changes = {};
    if (body.message !== undefined) {
        if (rec.type !== 'request') return { error: 'Only file requests have a message.' };
        if (body.message !== null && typeof body.message !== 'string') return { error: 'The message must be text.' };
        const message = (body.message || '').trim();
        if (message.length > MESSAGE_MAX_LENGTH) return { error: `Keep the message under ${MESSAGE_MAX_LENGTH} characters.` };
        changes.message = message || null;
    }
    if (body.access !== undefined) {
        if (body.access !== 'public' && body.access !== 'restricted') return { error: 'Access must be public or restricted.' };
        changes.access = body.access;
    }
    if (body.expiresAt !== undefined) {
        if (body.expiresAt === null || body.expiresAt === '') {
            changes.expiresAt = null;
        } else {
            const at = typeof body.expiresAt === 'string' ? Date.parse(body.expiresAt) : NaN;
            if (!Number.isFinite(at)) return { error: 'That expiry date is not valid.' };
            if (at <= Date.now()) return { error: 'Pick an expiry date in the future.' };
            if (at > Date.now() + MAX_EXPIRY_MS) return { error: 'Pick an expiry date within ten years.' };
            changes.expiresAt = new Date(at).toISOString();
        }
    }
    if (body.password !== undefined) {
        if (body.password === null || body.password === '') {
            changes.password = null;
        } else if (typeof body.password !== 'string') {
            return { error: 'The password must be text.' };
        } else if (body.password.length < PASSWORD_MIN_LENGTH) {
            return { error: `Use at least ${PASSWORD_MIN_LENGTH} characters for the password.` };
        } else if (Buffer.byteLength(body.password) > PASSWORD_MAX_BYTES) {
            return { error: 'That password is too long.' };
        } else {
            changes.password = body.password;
        }
    }
    return changes;
}

async function shareLocation(rec, owner) {
    const drive = rec.drive || 'internal';
    const location = {
        drive,
        driveName: drives.driveName(drive),
        path: rec.items ? null : rec.path,
        itemNames: rec.items ? rec.items.map((it) => it.entryName) : undefined,
    };
    const canUse = rec.type === 'request' ? drives.canWriteDrive(drive, owner) : drives.canReadDrive(drive, owner);
    if (!canUse) return { ...location, available: false, unavailableReason: 'no_access' };
    const targets = rec.items ? rec.items.map((it) => path.join(it.path, it.name)) : [path.join(rec.path, rec.name)];
    for (const target of targets) {
        const abs = drives.getSafePath(target, drive, owner);
        if (abs && await fs.promises.access(abs).then(() => true, () => false)) return { ...location, available: true };
    }
    return { ...location, available: false, unavailableReason: 'missing' };
}

// Management, mounted behind requireLogin.
function shareRoutes() {
    const router = express.Router();

    // Returns the existing link if the item is already shared. kind 'request' makes a file
    // request for a folder instead of a link to view it.
    router.post('/share', form, (req, res) => {
        const name = str(req.body.name);
        const currentPath = str(req.body.path, '/') || '/';
        const driveId = str(req.body.drive, 'internal') || 'internal';
        const isRequest = str(req.body.kind) === 'request';
        if (!name) return res.status(400).send('Item name not provided.');
        if (!isValidItemName(name)) return res.status(400).send('Invalid path.');
        if (!assertReadable(driveId, req, res)) return;
        if (isRequest && !assertWritable(driveId, req, res)) return;
        const itemPath = drives.getSafePath(path.join(currentPath, name), driveId, req.user);
        if (!itemPath) return res.status(400).send('Invalid path.');
        let stats;
        try { stats = fs.statSync(itemPath); }
        catch { return res.status(404).send('Item not found.'); }
        if (isRequest) {
            if (!stats.isDirectory()) return res.status(400).send('Files can only be requested into a folder.');
            const rec = shareStore.createRequest({ ownerId: req.user.id, name, path: currentPath, drive: driveId });
            logger.info(`[Shares] File request ${rec.token} -> ${name} [IP: ${req.ip}]`);
            return res.json({ share: ownerShare(rec) });
        }
        const rec = shareStore.create({
            ownerId: req.user.id,
            name, path: currentPath, drive: driveId,
            type: stats.isDirectory() ? 'folder' : 'file',
        });
        logger.info(`[Shares] Link ${rec.token} -> ${name} (${rec.access}) [IP: ${req.ip}]`);
        res.json({ share: ownerShare(rec) });
    });

    // One link for several items, which viewers see as a folder holding them. Returns the
    // existing link if this exact selection is already shared.
    router.post('/share-multiple', async (req, res) => {
        const selection = await resolveSelection(req.body && req.body.items, req, res);
        if (!selection) return;
        const driveId = selection[0].drive;
        if (selection.some((s) => s.drive !== driveId)) return res.status(400).send('Items must be on the same drive.');
        const entryNames = uniqueEntryNames(selection.map((s) => ({ name: s.name, isDirectory: s.stats.isDirectory() })));
        const rec = shareStore.createSelection({
            ownerId: req.user.id,
            drive: driveId,
            items: selection.map((s, i) => ({ name: s.name, path: s.path, entryName: entryNames[i] })),
        });
        logger.info(`[Shares] Link ${rec.token} -> ${selection.length} items (${rec.access}) [IP: ${req.ip}]`);
        res.json({ share: ownerShare(rec) });
    });

    router.get('/share', (req, res) => {
        const name = str(req.query.name);
        if (!name) return res.status(400).send('Item name not provided.');
        const kind = str(req.query.kind) === 'request' ? 'request' : 'view';
        const rec = shareStore.findByTarget(req.user.id, str(req.query.drive, 'internal') || 'internal', str(req.query.path, '/') || '/', name, kind);
        res.json({ share: rec ? ownerShare(rec) : null });
    });

    router.get('/shares', async (req, res) => {
        const recs = shareStore.listByOwner(req.user.id)
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        const shares = await Promise.all(recs.map(async (rec) => ({ ...ownerShare(rec), ...await shareLocation(rec, req.user) })));
        res.json({ shares });
    });

    // Changes only the fields sent: access, expiresAt (ISO or null), password (string, or null to remove).
    router.put('/share/:token', async (req, res) => {
        const existing = shareStore.get(req.params.token);
        if (!shareStore.isOwner(existing, req.user.id)) {
            return res.status(404).send('Share not found.');
        }
        const changes = parseShareChanges(req.body || {}, existing);
        if (changes.error) return res.status(400).json({ error: 'invalid_setting', message: changes.error });
        if (typeof changes.password === 'string') {
            changes.passwordHash = await bcrypt.hash(changes.password, auth.BCRYPT_COST);
        } else if (changes.password === null) {
            changes.passwordHash = null;
        }
        const rec = shareStore.update(req.params.token, {
            access: changes.access, expiresAt: changes.expiresAt, passwordHash: changes.passwordHash, message: changes.message,
        });
        if (!rec) return res.status(404).send('Share not found.');
        const summary = [
            changes.access !== undefined && `access ${rec.access}`,
            changes.expiresAt !== undefined && `expiry ${rec.expiresAt || 'none'}`,
            changes.passwordHash !== undefined && (rec.passwordHash ? 'password set' : 'password removed'),
            changes.message !== undefined && (rec.message ? 'message set' : 'message removed'),
        ].filter(Boolean).join(', ');
        if (summary) logger.info(`[Shares] Link ${rec.token}: ${summary} [IP: ${req.ip}]`);
        res.json({ share: ownerShare(rec) });
    });

    router.delete('/share/:token', (req, res) => {
        const rec = shareStore.get(req.params.token);
        if (!shareStore.isOwner(rec, req.user.id)) {
            return res.status(404).send('Share not found.');
        }
        const ok = shareStore.remove(req.params.token);
        if (!ok) return res.status(404).send('Share not found.');
        // Its visitors can't finish what they started, so their partial files go now.
        if (rec.type === 'request') {
            sweepRequestPartials({ rec, maxAgeMs: 0 }).catch((e) => logger.warn(`[Requests] Cleanup failed: ${e.message}`));
        }
        logger.info(`[Shares] Link ${req.params.token} revoked [IP: ${req.ip}]`);
        res.json({ success: true });
    });

    return router;
}

// The public view: no login required (restricted links check the owner's session).
function publicShareRoutes() {
    const router = express.Router();

    router.get('/:token', (req, res) => {
        if (shareStore.get(str(req.params.token))?.type === 'request') {
            const r = resolveRequest(req, res); if (!r) return;
            return res.json({ name: r.rec.name, type: 'request', message: r.rec.message || '', expiresAt: r.rec.expiresAt || null });
        }
        const r = resolveShare(req, res); if (!r) return;
        const name = r.entries ? `${r.entries.length} ${r.entries.length === 1 ? 'item' : 'items'}` : r.rec.name;
        res.json({ name, type: r.rec.type, access: r.rec.access, expiresAt: r.rec.expiresAt || null });
    });

    router.post('/:token/unlock', unlockJson, async (req, res) => {
        const rec = shareStore.get(str(req.params.token));
        const refused = gateShare(req, rec);
        if (refused && refused[1] !== 'password_required') return res.status(refused[0]).json({ error: refused[1] });
        if (!refused) return res.json({ success: true });
        if (auth.isThrottled(req, 'share-unlock')) {
            logger.warn(`[Shares] Throttled unlock attempt for ${rec.token} [IP: ${req.ip}]`);
            return res.status(429).json({ error: 'too_many_attempts' });
        }
        const password = req.body && req.body.password;
        const matches = typeof password === 'string' && password !== '' && await bcrypt.compare(password, rec.passwordHash);
        if (!matches) {
            auth.noteAuthFailure(req, 'share-unlock');
            logger.warn(`[Shares] Wrong password for ${rec.token} [IP: ${req.ip}]`);
            await new Promise((r) => setTimeout(r, 300));
            return res.status(401).json({ error: 'wrong_password' });
        }
        res.cookie(UNLOCK_COOKIE, unlockProof(rec), unlockCookieOptions(req, rec));
        res.json({ success: true });
    });

    router.use(fileRequestRoutes(resolveRequest));

    router.get('/:token/list', async (req, res) => {
        const r = resolveShare(req, res); if (!r) return;
        if (r.rec.type === 'file') return res.status(400).json({ error: 'not_a_folder' });
        const subpath = str(req.query.subpath);
        try {
            let children;
            if (r.entries && !subpath) {
                children = r.entries;
            } else {
                const target = resolveShareSubpath(r, subpath);
                if (!target) return res.status(400).json({ error: 'invalid_path' });
                const names = await fs.promises.readdir(target);
                children = names.filter((n) => !drives.isHiddenSystemEntry(n)).map((n) => ({ name: n, abs: path.join(target, n) }));
            }
            const items = await Promise.all(children.map(async ({ name, abs }) => {
                try {
                    const st = await fs.promises.stat(abs);
                    return {
                        name,
                        type: st.isDirectory() ? 'folder' : 'file',
                        mtime: st.mtime,
                        size: st.isFile() ? st.size : undefined,
                    };
                } catch { return null; }
            }));
            res.json(items.filter(Boolean));
        } catch (err) {
            logger.error(`[Shares] List failed for ${req.params.token}: ${err.message}`);
            res.status(500).json({ error: 'list_failed' });
        }
    });

    // Inline with range support, so shared videos can be scrubbed; anything a browser could
    // run as a page downloads instead (see user-content.js).
    router.get('/:token/raw', countDownloadBytes, (req, res) => {
        const r = resolveShare(req, res); if (!r) return;
        const target = resolveShareSubpath(r, str(req.query.subpath));
        if (!target) return res.status(400).send('Invalid path.');
        let st;
        try { st = fs.statSync(target); } catch { return res.status(404).send('Not found.'); }
        if (!st.isFile()) return res.status(400).send('Not a file.');
        sendUserFile(req, res, target, { crossOrigin: true });
    });

    router.get('/:token/download', countDownloadBytes, (req, res) => {
        const r = resolveShare(req, res); if (!r) return;
        const subpath = str(req.query.subpath);
        // The root of a multi-item share downloads every item it holds, side by side.
        if (r.entries && !subpath) {
            logger.info(`[Shares] Download ${req.params.token}: ${r.entries.length} items [IP: ${req.ip}]`);
            return streamShareZip(res, 'download.zip', (archive) => {
                for (const e of r.entries) {
                    if (fs.statSync(e.abs).isDirectory()) archive.directory(e.abs, e.name);
                    else archive.file(e.abs, { name: e.name });
                }
            });
        }
        const target = resolveShareSubpath(r, subpath);
        if (!target) return res.status(400).send('Invalid path.');
        let st;
        try { st = fs.statSync(target); } catch { return res.status(404).send('Not found.'); }
        const baseName = path.basename(target);

        if (st.isFile()) {
            logger.info(`[Shares] Download ${req.params.token}: ${baseName} [IP: ${req.ip}]`);
            const stream = fs.createReadStream(target);
            stream.on('open', () => {
                applyUserContentHeaders(res, target, { crossOrigin: true, forceDownload: true });
                stream.pipe(res);
            });
            stream.on('end', () => bandwidth.addDownloaded(st.size));
            stream.on('error', (err) => {
                if (!res.headersSent) res.status(500).send('Error reading file.');
                else res.destroy(err);
            });
            res.on('close', () => stream.destroy());
        } else {
            logger.info(`[Shares] Download ${req.params.token}: ${baseName} (folder) [IP: ${req.ip}]`);
            streamShareZip(res, `${baseName}.zip`, (archive) => archive.directory(target, false));
        }
    });

    return router;
}

module.exports = { shareRoutes, publicShareRoutes };
