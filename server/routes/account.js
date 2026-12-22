// The signed-in account's own settings, and the owner's account administration.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcrypt');
const sharp = require('sharp');
const config = require('../config');
const logger = require('../logger');
const userStore = require('../stores/user-store');
const shareStore = require('../stores/share-store');
const quickAccessStore = require('../stores/quick-access-store');
const drives = require('../files/drives');
const trash = require('../files/trash');
const duplicates = require('../files/duplicates');
const searchIndex = require('../files/search-index');
const auth = require('../auth');
const appPasswords = require('../webdav/auth');

const DRIVE_MODES = ['none', 'ro', 'rw'];

function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < 8) return 'Password must be at least 8 characters.';
  if (password.length > 1024) return 'Password is too long.';
  return null;
}

const AVATAR_MAX_BYTES = 10 * 1024 * 1024;
const AVATAR_MAX_PIXELS = 50_000_000;
const AVATAR_SIZE = 256;
// Raster formats only: an SVG would be rendered by librsvg on the server.
const AVATAR_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'avif']);
const avatarBody = express.raw({ type: () => true, limit: AVATAR_MAX_BYTES });

function readAvatarBody(req, res, next) {
  avatarBody(req, res, (err) => {
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'too_large', message: 'That picture is over 10 MB.' });
    }
    next(err);
  });
}

function avatarPath(userId) {
  return typeof userId === 'string' && /^[A-Za-z0-9_-]+$/.test(userId)
    ? path.join(config.AVATAR_DIR, `${userId}.webp`)
    : null;
}

function removeAvatarFile(userId) {
  const file = avatarPath(userId);
  return file ? fs.promises.rm(file, { force: true }) : Promise.resolve();
}

module.exports = function accountRoutes({ sessionStore }) {
  const router = express.Router();

  // Requires the current password, so a borrowed session can't lock the real owner out.
  // Every other session and every app password of the account stops working; this session stays.
  router.post('/account/password', async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    const problem = passwordProblem(newPassword);
    if (problem) return res.status(400).json({ error: 'weak_password', message: `New ${problem.charAt(0).toLowerCase()}${problem.slice(1)}` });
    const ok = typeof currentPassword === 'string'
      && await bcrypt.compare(currentPassword, req.user.passwordHash);
    if (!ok) {
      await new Promise(r => setTimeout(r, 300));
      return res.status(401).json({ error: 'wrong_password', message: 'Current password is incorrect.' });
    }
    userStore.setPassword(req.user.id, await bcrypt.hash(newPassword, auth.BCRYPT_COST));
    const ended = sessionStore.destroyUserSessions(req.user.id, req.sessionID);
    const revoked = appPasswords.revokeAll(req.user.id);
    logger.info(`[Account] '${req.user.username}' changed their password; ${ended} other session(s) signed out, ${revoked} app password(s) revoked [IP: ${req.ip}]`);
    res.json({ ok: true, signedOutSessions: ended, revokedAppPasswords: revoked });
  });

  router.get('/account/avatar', (req, res) => {
    const file = req.user.avatarAt && avatarPath(req.user.id);
    if (!file) return res.status(404).json({ error: 'not_found' });
    // The URL carries ?v=avatarAt, so a new picture is a new URL.
    res.set('Cache-Control', 'private, max-age=31536000, immutable');
    res.sendFile(file, { dotfiles: 'allow' }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'not_found' });
    });
  });

  // Takes the image as the raw request body and stores a square crop of it as WebP, so
  // what is served is always an image this server encoded, whatever was uploaded.
  router.put('/account/avatar', readAvatarBody, async (req, res) => {
    const input = Buffer.isBuffer(req.body) ? req.body : null;
    if (!input || input.length === 0) return res.status(400).json({ error: 'no_image', message: 'Choose a picture to upload.' });
    let output;
    try {
      const image = sharp(input, { limitInputPixels: AVATAR_MAX_PIXELS });
      const { format } = await image.metadata();
      if (!AVATAR_FORMATS.has(format)) throw new Error(`unsupported format: ${format}`);
      output = await image
        .rotate()
        .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover', position: 'attention' })
        .webp({ quality: 85 })
        .toBuffer();
    } catch (e) {
      logger.warn(`[Account] '${req.user.username}' uploaded a picture that could not be used: ${e.message}`);
      return res.status(400).json({ error: 'invalid_image', message: 'That file is not a picture Velocity can use. Try a JPEG, PNG, WebP, GIF or AVIF.' });
    }

    const file = avatarPath(req.user.id);
    const tmp = path.join(config.AVATAR_DIR, `.tmp-${crypto.randomBytes(6).toString('hex')}.webp`);
    try {
      await fs.promises.mkdir(config.AVATAR_DIR, { recursive: true });
      await fs.promises.writeFile(tmp, output);
      await fs.promises.rename(tmp, file);
    } finally {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
    }
    const updated = userStore.setAvatarAt(req.user.id, new Date().toISOString());
    logger.info(`[Account] '${req.user.username}' set a profile picture [IP: ${req.ip}]`);
    res.json({ account: userStore.publicShape(updated) });
  });

  router.delete('/account/avatar', async (req, res) => {
    await removeAvatarFile(req.user.id);
    const updated = userStore.setAvatarAt(req.user.id, null);
    logger.info(`[Account] '${req.user.username}' removed their profile picture [IP: ${req.ip}]`);
    res.json({ account: userStore.publicShape(updated) });
  });

  router.get('/account/app-passwords', (req, res) => {
    res.json({ passwords: appPasswords.list(req.user.id) });
  });

  // Needs the account password, so a borrowed session can't mint a credential that
  // outlives it.
  router.post('/account/app-passwords', async (req, res) => {
    const { name, currentPassword } = req.body || {};
    const problem = appPasswords.nameProblem(name);
    if (problem) return res.status(400).json({ error: 'invalid_name', message: problem });
    const ok = typeof currentPassword === 'string'
      && await bcrypt.compare(currentPassword, req.user.passwordHash);
    if (!ok) {
      await new Promise(r => setTimeout(r, 300));
      return res.status(401).json({ error: 'wrong_password', message: 'Your account password is incorrect.' });
    }
    let created;
    try {
      created = appPasswords.create(req.user.id, name);
    } catch (e) {
      if (e.code === 'too_many') return res.status(409).json({ error: 'too_many', message: e.message });
      throw e;
    }
    logger.info(`[Account] '${req.user.username}' created app password '${created.entry.name}' [IP: ${req.ip}]`);
    res.status(201).json({ password: created.entry, secret: created.secret });
  });

  router.delete('/account/app-passwords/:id', (req, res) => {
    if (!appPasswords.revoke(req.user.id, req.params.id)) return res.status(404).json({ error: 'not_found' });
    logger.info(`[Account] '${req.user.username}' revoked an app password [IP: ${req.ip}]`);
    res.json({ ok: true });
  });

  router.get('/admin/users', auth.requireOwner, (req, res) => {
    res.json({ accounts: userStore.list().map(userStore.publicShape), signupOpen: config.SIGNUP_MODE === 'open' });
  });

  // How the owner adds people while sign-up is closed (the default).
  router.post('/admin/users', auth.requireOwner, async (req, res) => {
    const { username, password, externalDrives } = req.body || {};
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: 'weak_password', message: problem });
    const nameErr = userStore.validateUsername(username);
    if (nameErr) return res.status(400).json({ error: 'invalid_username', message: nameErr });
    const mode = DRIVE_MODES.includes(externalDrives) ? externalDrives : 'ro';

    let user;
    try {
      user = userStore.create({ username, passwordHash: await bcrypt.hash(password, auth.BCRYPT_COST), role: 'user', externalDrives: mode });
    } catch (e) {
      if (e.message === 'username_taken') return res.status(409).json({ error: 'username_taken', message: 'That username is already taken.' });
      logger.error(`[Admin] Account creation failed: ${e.message}`);
      return res.status(500).json({ error: 'create_failed', message: 'Could not create the account.' });
    }
    try {
      fs.mkdirSync(drives.userRootById(user.id), { recursive: true });
    } catch (e) {
      userStore.remove(user.id);
      logger.error(`[Admin] Could not create storage root for '${user.username}': ${e.message}`);
      return res.status(500).json({ error: 'storage_init_failed', message: 'Could not create storage for the account.' });
    }
    logger.info(`[Admin] '${req.user.username}' created account '${user.username}' (externalDrives=${mode}) [IP: ${req.ip}]`);
    res.status(201).json({ account: userStore.publicShape(user) });
  });

  // Needs no old password, which is why it is owner-only. Signs the account out everywhere
  // (except the owner's own session when resetting their own password).
  router.post('/admin/users/:id/password', auth.requireOwner, async (req, res) => {
    const { newPassword } = req.body || {};
    const problem = passwordProblem(newPassword);
    if (problem) return res.status(400).json({ error: 'weak_password', message: problem });
    const target = userStore.getById(req.params.id);
    if (!target) return res.status(404).json({ error: 'not_found' });
    userStore.setPassword(target.id, await bcrypt.hash(newPassword, auth.BCRYPT_COST));
    const ended = sessionStore.destroyUserSessions(target.id, target.id === req.user.id ? req.sessionID : '');
    appPasswords.revokeAll(target.id);
    logger.info(`[Admin] '${req.user.username}' reset the password for '${target.username}'; ${ended} session(s) signed out [IP: ${req.ip}]`);
    res.json({ ok: true });
  });

  // requireLogin re-reads the account per request, so suspension ends open sessions immediately.
  router.post('/admin/users/:id/status', auth.requireOwner, (req, res) => {
    const status = req.body && req.body.status === 'active' ? 'active' : 'suspended';
    const target = userStore.getById(req.params.id);
    if (!target) return res.status(404).json({ error: 'not_found' });
    if (target.role === 'owner') return res.status(400).json({ error: 'cannot_suspend_owner' });
    const updated = userStore.setStatus(target.id, status);
    if (status === 'suspended') sessionStore.destroyUserSessions(target.id);
    logger.info(`[Admin] '${req.user.username}' set status=${status} for '${target.username}' [IP: ${req.ip}]`);
    res.json({ account: userStore.publicShape(updated) });
  });

  router.post('/admin/users/:id/drives', auth.requireOwner, (req, res) => {
    const mode = DRIVE_MODES.includes(req.body && req.body.externalDrives) ? req.body.externalDrives : 'ro';
    const target = userStore.getById(req.params.id);
    if (!target) return res.status(404).json({ error: 'not_found' });
    const updated = userStore.setExternalDrives(target.id, mode);
    logger.info(`[Admin] '${req.user.username}' set externalDrives=${mode} for '${target.username}' [IP: ${req.ip}]`);
    res.json({ account: userStore.publicShape(updated) });
  });

  // Removing the files is irreversible, so it is opt-in (?deleteFiles=1).
  router.delete('/admin/users/:id', auth.requireOwner, async (req, res) => {
    const target = userStore.getById(req.params.id);
    if (!target) return res.status(404).json({ error: 'not_found' });
    if (target.role === 'owner') return res.status(400).json({ error: 'cannot_delete_owner' });

    const deleteFiles = req.query.deleteFiles === '1' || req.query.deleteFiles === 'true';
    for (const rec of shareStore.listByOwner(target.id)) shareStore.remove(rec.token);
    userStore.remove(target.id);
    sessionStore.destroyUserSessions(target.id);
    appPasswords.revokeAll(target.id);
    duplicates.forget(target.id);
    quickAccessStore.removeUser(target.id);
    searchIndex.removeAccount(target.id);
    await removeAvatarFile(target.id).catch((e) => {
      logger.error(`[Admin] Could not remove the profile picture of '${target.username}': ${e.message}`);
    });
    if (deleteFiles) {
      for (const dir of [drives.userRootById(target.id), drives.cacheDirById(target.id)]) {
        if (!dir) continue;
        await fs.promises.rm(dir, { recursive: true, force: true }).catch((e) => {
          logger.error(`[Admin] Could not remove storage for '${target.username}': ${e.message}`);
        });
      }
      await trash.removeAccount(target.id).catch((e) => {
        logger.error(`[Admin] Could not remove the trash of '${target.username}': ${e.message}`);
      });
    }
    logger.info(`[Admin] '${req.user.username}' deleted account '${target.username}'${deleteFiles ? ' and its files' : ' (files kept)'} [IP: ${req.ip}]`);
    res.json({ ok: true, filesDeleted: deleteFiles });
  });

  return router;
};
