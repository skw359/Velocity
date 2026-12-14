// /dav: the account's storage as a network drive (see WEBDAV-DESIGN.md). Requests sign in
// with Basic auth and an app password and never use a session. Plain HTTP is accepted as
// well as HTTPS.

const express = require('express');
const logger = require('../logger');
const auth = require('../auth');
const appPasswords = require('./auth');
const { sendText } = require('./respond');
const { propfindMethod, getMethod } = require('./methods/read');
const { putMethod, mkcolMethod, deleteMethod, proppatchMethod } = require('./methods/write');
const { moveMethod, copyMethod } = require('./methods/move-copy');
const { lockMethod, unlockMethod } = require('./methods/lock');

const METHODS = {
  PROPFIND: propfindMethod,
  GET: getMethod,
  HEAD: getMethod,
  PUT: putMethod,
  MKCOL: mkcolMethod,
  DELETE: deleteMethod,
  PROPPATCH: proppatchMethod,
  MOVE: moveMethod,
  COPY: copyMethod,
  LOCK: lockMethod,
  UNLOCK: unlockMethod,
};
const ALLOW = ['OPTIONS', ...Object.keys(METHODS)].join(', ');
const REALM = 'Velocity WebDAV';
const THROTTLE_SCOPE = 'webdav';

function challenge(res, status = 401) {
  res.set('WWW-Authenticate', `Basic realm="${REALM}", charset="UTF-8"`);
  sendText(res, status, status === 401 ? 'Sign in with your username and an app password.' : 'Too many failed sign-ins. Try again later.');
}

function basicCredentials(header) {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(String(header || ''));
  if (!m) return null;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 0) return null;
  return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

// Only failures count towards the throttle: many clients send their first request without
// credentials and wait for the challenge.
function authenticate(req, res) {
  const header = req.headers.authorization;
  if (!header) { challenge(res); return null; }
  if (auth.isThrottled(req, THROTTLE_SCOPE)) {
    logger.warn(`[WebDAV] Throttled sign-in from IP: ${req.ip}`);
    res.set('Retry-After', '900');
    challenge(res, 429);
    return null;
  }
  const creds = basicCredentials(header);
  const user = creds && appPasswords.verify(creds.username, creds.password);
  if (!user) {
    auth.noteAuthFailure(req, THROTTLE_SCOPE);
    logger.warn(`[WebDAV] Failed sign-in for '${creds ? creds.username : '(unreadable credentials)'}' from IP: ${req.ip}`);
    challenge(res);
    return null;
  }
  auth.clearAuthFailures(req, THROTTLE_SCOPE);
  return user;
}

async function dispatch(req, res) {
  res.set('DAV', '1, 2');
  res.set('MS-Author-Via', 'DAV');

  // Windows asks before it has credentials to send.
  if (req.method === 'OPTIONS') {
    res.set('Allow', ALLOW);
    res.set('Content-Length', '0');
    return res.status(200).end();
  }

  const user = authenticate(req, res);
  if (!user) return;

  const method = METHODS[req.method];
  if (!method) {
    res.set('Allow', ALLOW);
    return sendText(res, 405, 'Method not allowed.');
  }
  return method({ req, res, user, base: req.baseUrl });
}

module.exports = function webdavRoutes() {
  const router = express.Router();
  router.use((req, res) => {
    dispatch(req, res).catch((err) => {
      logger.error(`[WebDAV] ${req.method} ${req.originalUrl} failed: ${err.stack || err}`);
      if (!res.headersSent) sendText(res, 500, 'Something went wrong on the server.');
      else res.destroy(err);
    });
  });
  return router;
};

module.exports.basicCredentials = basicCredentials;
