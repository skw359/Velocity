// The If header and locks, checked before every write. Answers 400, 412 or 423 itself and
// returns null, or returns the set of lock tokens the request submitted.

const fs = require('fs');
const path = require('path');
const locks = require('./locks');
const davPaths = require('./paths');
const { etagFor } = require('./propfind');
const { sendText, sendCondition } = require('./respond');

async function stateOfTarget(target) {
  if (!target || target.top) return null;
  let etag = null;
  try {
    const st = await fs.promises.stat(target.abs);
    if (st.isFile()) etag = etagFor(st);
  } catch { /* an unmapped URL has no ETag but can still be locked */ }
  return { abs: target.abs, etag };
}

async function stateOfUrl(ctx, url) {
  let pathname;
  try { pathname = new URL(url, 'http://placeholder.invalid').pathname; } catch { return null; }
  if (pathname !== ctx.base && !pathname.startsWith(`${ctx.base}/`)) return null;
  return stateOfTarget(await davPaths.resolve(ctx.user, pathname.slice(ctx.base.length)));
}

// target is the request's own resource, which an untagged If header is about. The paths
// whose locks are checked default to target alone; opts.checks lists them instead, as
// [{ abs, deep, member }], for MOVE and COPY.
async function checkWrite(ctx, target, opts = {}) {
  const { req, res, user } = ctx;
  let tokens = new Set();
  if (req.headers.if !== undefined) {
    const parsed = locks.parseIf(req.headers.if);
    if (!parsed) {
      sendText(res, 400, 'Malformed If header.');
      return null;
    }
    const ok = await locks.evaluateIf(parsed, (resource) => (resource === null ? stateOfTarget(target) : stateOfUrl(ctx, resource)));
    if (!ok) {
      sendText(res, 412, 'Precondition failed.');
      return null;
    }
    tokens = parsed.tokens;
  }

  const checks = opts.checks || [{ abs: target.abs, deep: opts.deep, member: opts.member }];
  for (const c of checks) {
    const lock = locks.blocking(user, tokens, c.abs, { deep: c.deep, member: c.member, parent: path.dirname(c.abs) });
    if (lock) {
      sendCondition(res, 423, 'lock-token-submitted', [lock.href]);
      return null;
    }
  }
  return tokens;
}

module.exports = { checkWrite };
