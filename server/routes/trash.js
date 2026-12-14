const express = require('express');
const config = require('../config');
const logger = require('../logger');
const trash = require('../files/trash');

function sendTrashFailure(res, e, what) {
  if (e instanceof trash.TrashError) return res.status(e.status).json({ error: 'trash', message: e.message });
  logger.error(`[Trash] ${what} failed: ${e && e.stack ? e.stack : e}`);
  res.status(500).json({ error: 'server_error', message: `Could not ${what}.` });
}

module.exports = function trashRoutes() {
  const router = express.Router();

  router.get('/trash', (req, res) => {
    res.json({ items: trash.list(req.user), retentionDays: config.TRASH_RETENTION_DAYS });
  });

  router.post('/trash/:id/restore', async (req, res) => {
    try {
      res.json(await trash.restore(req.user, req.params.id));
    } catch (e) {
      sendTrashFailure(res, e, 'restore the item');
    }
  });

  router.delete('/trash/:id', async (req, res) => {
    try {
      await trash.purge(req.user, req.params.id);
      res.json({ ok: true });
    } catch (e) {
      sendTrashFailure(res, e, 'delete the item');
    }
  });

  router.delete('/trash', async (req, res) => {
    try {
      const removed = await trash.empty(req.user);
      logger.info(`[Trash] '${req.user.username}' emptied the trash (${removed} item(s)) [IP: ${req.ip}]`);
      res.json({ ok: true, removed });
    } catch (e) {
      sendTrashFailure(res, e, 'empty the trash');
    }
  });

  return router;
};
