// /dav/<drive folder>/<path> -> a drive and a confined path on it. Drive folders are named
// after their labels; labels that clash (ignoring case, as Windows and macOS clients do) get
// the drive letter, or on Linux the drive id, in brackets: "Backup (E)".

const fs = require('fs');
const drives = require('../files/drives');
const { isValidItemName, sanitizePathSegment } = require('../files/paths');

const INTERNAL_FOLDER = 'Internal Storage';

// detectExternalDrives rescans on every call while no drive is attached (PowerShell on
// Windows), and WebDAV clients send many requests.
const REFRESH_MS = 5000;
let lastRefresh = 0;
let refreshing = null;

function refreshDrives() {
  if (Date.now() - lastRefresh < REFRESH_MS) return Promise.resolve();
  if (!refreshing) {
    refreshing = drives.detectExternalDrives()
      .catch(() => {})
      .finally(() => { lastRefresh = Date.now(); refreshing = null; });
  }
  return refreshing;
}

function cleanLabel(drive) {
  const label = String(drive.label || drives.driveTag(drive) || drive.id).replace(/^[.\s]+/, '');
  return sanitizePathSegment(label, 'Drive');
}

function suffixFor(drive) {
  return drive.letter ? String(drive.letter).replace(/:$/, '') : drive.id;
}

function allDriveFolders() {
  const external = drives.getDetectedDrives().map((d) => ({ drive: d, base: cleanLabel(d) }));
  const counts = new Map([[INTERNAL_FOLDER.toLowerCase(), 1]]);
  for (const { base } of external) counts.set(base.toLowerCase(), (counts.get(base.toLowerCase()) || 0) + 1);
  return [
    { name: INTERNAL_FOLDER, driveId: 'internal' },
    ...external.map(({ drive, base }) => ({
      name: counts.get(base.toLowerCase()) > 1 ? `${base} (${suffixFor(drive)})` : base,
      driveId: drive.id,
    })),
  ];
}

function driveFolders(user) {
  return allDriveFolders().filter((f) => drives.canReadDrive(f.driveId, user));
}

function findFolder(user, name) {
  const folders = driveFolders(user);
  const lower = name.toLowerCase();
  return folders.find((f) => f.name === name) || folders.find((f) => f.name.toLowerCase() === lower) || null;
}

// Finder fails a copy when it can't write these beside the files, so they are the only
// dot-names WebDAV reaches. They are never listed, and the web app keeps hiding them.
function isMacMetadata(name) {
  return name === '.DS_Store' || (name.startsWith('._') && name.length > 2);
}

function splitPath(rawPath) {
  const segments = [];
  for (const raw of String(rawPath || '/').split('/')) {
    if (!raw) continue;
    try { segments.push(decodeURIComponent(raw)); } catch { return null; }
  }
  return segments;
}

// rawPath is relative to /dav and still percent-encoded. Returns { status } (400 or 404),
// { top: true }, or a target:
//   { folder, driveId, segments, abs, name, dir, writable }
// where dir is the parent's path on the drive ('/a/b') and name the last segment ('' for a
// drive's root). Hidden names and paths that leave the drive answer 404. Only the account's
// own internal folder is ever created: never an external drive's root.
async function resolve(user, rawPath) {
  const segments = splitPath(rawPath);
  if (!segments) return { status: 400 };
  if (segments.length === 0) return { top: true };

  const [folderName, ...rest] = segments;
  let folder = findFolder(user, folderName);
  if (!folder) {
    await refreshDrives();
    folder = findFolder(user, folderName);
  }
  if (!folder) return { status: 404, atTop: rest.length === 0 };

  const hidden = (seg, i) => drives.isHiddenSystemEntry(seg) && !(i === rest.length - 1 && isMacMetadata(seg));
  if (rest.some((seg, i) => !isValidItemName(seg) || hidden(seg, i))) return { status: 404 };

  const root = drives.getDriveRoot(folder.driveId, user);
  if (!root) return { status: 404 };
  if (folder.driveId === 'internal') await fs.promises.mkdir(root, { recursive: true }).catch(() => {});

  const abs = drives.getSafePath(rest.join('/'), folder.driveId, user);
  if (!abs) return { status: 404 };
  return {
    folder: folder.name,
    driveId: folder.driveId,
    segments: rest,
    abs,
    root,
    name: rest.length ? rest[rest.length - 1] : '',
    dir: `/${rest.slice(0, -1).join('/')}`,
    writable: drives.canWriteDrive(folder.driveId, user),
  };
}

function href(base, names, isCollection) {
  const p = names.map(encodeURIComponent).join('/');
  return `${base}/${p}${p && isCollection ? '/' : ''}`;
}

function requestHosts(req) {
  const hosts = [];
  if (req.headers.host) hosts.push(String(req.headers.host).toLowerCase());
  for (const h of String(req.headers['x-forwarded-host'] || '').split(',')) if (h.trim()) hosts.push(h.trim().toLowerCase());
  return hosts;
}

// A Destination header -> the path under /dav, still percent-encoded. { status } when it is
// missing or malformed (400) or names another server or a path outside /dav (502).
function destinationPath(req) {
  const raw = req.headers.destination;
  if (!raw) return { status: 400 };
  let url;
  try { url = new URL(raw, 'http://placeholder.invalid'); } catch { return { status: 400 }; }
  if (url.host !== 'placeholder.invalid' && !requestHosts(req).includes(url.host.toLowerCase())) return { status: 502 };
  const base = req.baseUrl;
  if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return { status: 502 };
  return { rawPath: url.pathname.slice(base.length) || '/' };
}

module.exports = { INTERNAL_FOLDER, refreshDrives, driveFolders, resolve, href, isMacMetadata, destinationPath };
