// PROPFIND requests and multistatus answers. Only live properties exist; anything else a
// client names comes back in a 404 propstat (RFC 4918).

const { DAV, XmlError, parse, child, escape } = require('./xml');

const ALLPROP = ['displayname', 'resourcetype', 'getcontentlength', 'getlastmodified', 'creationdate', 'getetag', 'supportedlock', 'lockdiscovery'];
// RFC 3744 and RFC 4331: not part of allprop.
const NAMED_ONLY = ['current-user-privilege-set', 'quota-available-bytes', 'quota-used-bytes'];
const QUOTA_PROPS = new Set(['quota-available-bytes', 'quota-used-bytes']);

const SUPPORTED_LOCK = ['exclusive', 'shared']
  .map((scope) => `<D:lockentry><D:lockscope><D:${scope}/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>`)
  .join('');

// An empty body means allprop.
function parseRequest(body) {
  if (!body || !body.trim()) return { mode: 'allprop', props: [] };
  const root = parse(body);
  if (root.ns !== DAV || root.name !== 'propfind') throw new XmlError('Expected a DAV:propfind element.');
  if (child(root, DAV, 'propname')) return { mode: 'propname', props: [] };
  const prop = child(root, DAV, 'prop');
  if (prop) return { mode: 'prop', props: prop.children.map((c) => ({ ns: c.ns, name: c.name })) };
  if (child(root, DAV, 'allprop')) return { mode: 'allprop', props: [] };
  throw new XmlError('A propfind needs prop, allprop or propname.');
}

function wantsQuota(request) {
  return request.mode === 'prop' && request.props.some((p) => p.ns === DAV && QUOTA_PROPS.has(p.name));
}

// Same format as the weak ETag express's sendFile sends, so PROPFIND and GET agree.
function etagFor(stats) {
  return `W/"${stats.size.toString(16)}-${stats.mtime.getTime().toString(16)}"`;
}

function activeLock(lock) {
  return '<D:activelock>'
    + `<D:locktype><D:write/></D:locktype><D:lockscope><D:${lock.scope}/></D:lockscope>`
    + `<D:depth>${lock.depth}</D:depth>`
    + (lock.ownerXml ? `<D:owner>${lock.ownerXml}</D:owner>` : '')
    + `<D:timeout>Second-${Math.max(0, Math.round((lock.expires - Date.now()) / 1000))}</D:timeout>`
    + `<D:locktoken><D:href>${escape(lock.token)}</D:href></D:locktoken>`
    + `<D:lockroot><D:href>${escape(lock.href)}</D:href></D:lockroot>`
    + '</D:activelock>';
}

function lockDiscovery(locks) {
  return (locks || []).map(activeLock).join('');
}

// r: { href, displayName, isCollection, stats, writable, locks?, quota? }
function davValue(name, r) {
  switch (name) {
    case 'displayname': return escape(r.displayName);
    case 'resourcetype': return r.isCollection ? '<D:collection/>' : '';
    case 'getcontentlength': return r.isCollection || !r.stats ? undefined : String(r.stats.size);
    case 'getlastmodified': return r.stats ? r.stats.mtime.toUTCString() : undefined;
    case 'creationdate':
      if (!r.stats) return undefined;
      // birthtime is 0 on filesystems that don't record it.
      return (r.stats.birthtimeMs > 0 ? r.stats.birthtime : r.stats.ctime || r.stats.mtime).toISOString();
    case 'getetag': return r.isCollection || !r.stats ? undefined : escape(etagFor(r.stats));
    case 'supportedlock': return r.writable ? SUPPORTED_LOCK : '';
    case 'lockdiscovery': return lockDiscovery(r.locks);
    case 'current-user-privilege-set':
      return '<D:privilege><D:read/></D:privilege>'
        + (r.writable ? '<D:privilege><D:write/></D:privilege><D:privilege><D:write-content/></D:privilege><D:privilege><D:write-properties/></D:privilege><D:privilege><D:bind/></D:privilege><D:privilege><D:unbind/></D:privilege>' : '');
    case 'quota-available-bytes': return r.isCollection && r.quota ? String(Math.max(0, r.quota.available)) : undefined;
    case 'quota-used-bytes': return r.isCollection && r.quota ? String(Math.max(0, r.quota.used)) : undefined;
    default: return undefined;
  }
}

function element(ns, name, inner) {
  const tag = ns === DAV ? `D:${name}` : name;
  const nsAttr = ns === DAV ? '' : ` xmlns="${escape(ns)}"`;
  return inner ? `<${tag}${nsAttr}>${inner}</${tag}>` : `<${tag}${nsAttr}/>`;
}

function propstat(props, status) {
  return `<D:propstat><D:prop>${props.join('')}</D:prop><D:status>HTTP/1.1 ${status}</D:status></D:propstat>`;
}

function responseFor(resource, request) {
  const found = [];
  const missing = [];
  if (request.mode === 'propname') {
    for (const name of [...ALLPROP, ...NAMED_ONLY]) {
      if (davValue(name, resource) !== undefined) found.push(element(DAV, name, ''));
    }
  } else {
    const wanted = request.mode === 'allprop' ? ALLPROP.map((name) => ({ ns: DAV, name })) : request.props;
    for (const { ns, name } of wanted) {
      const value = ns === DAV ? davValue(name, resource) : undefined;
      if (value !== undefined) found.push(element(ns, name, value));
      else if (request.mode === 'prop') missing.push(element(ns, name, ''));
    }
  }
  let out = `<D:response><D:href>${escape(resource.href)}</D:href>`;
  if (found.length || !missing.length) out += propstat(found, '200 OK');
  if (missing.length) out += propstat(missing, '404 Not Found');
  return `${out}</D:response>`;
}

function multistatus(resources, request) {
  return '<?xml version="1.0" encoding="utf-8"?>\n'
    + `<D:multistatus xmlns:D="DAV:">${resources.map((r) => responseFor(r, request)).join('')}</D:multistatus>`;
}

module.exports = { parseRequest, wantsQuota, multistatus, etagFor, lockDiscovery, activeLock };
