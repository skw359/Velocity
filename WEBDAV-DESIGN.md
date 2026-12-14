# Velocity WebDAV Design

**Status:** built, all three stages of §11, in `webdav/`. Where the build settled something the plan left open, the section says so. The decisions still open in §10 run with their recommended defaults.

## 1. Goal

Let people open their Velocity storage as a network drive: **Map network drive** in Windows Explorer, **Connect to Server** in macOS Finder, file managers on Linux and Android, and sync tools such as rclone. They browse, open, save, copy, rename and delete files without the web app, under the same rules the web app enforces:

- each account sees only its own internal storage;
- external drives appear only to accounts the owner has given access to, and read-only access stays read-only;
- deleted and overwritten files go to the trash, as they do in the web app;
- paths cannot leave a drive, through `..` or a link.

**Not in scope:** CalDAV/CardDAV, WebDAV access to share links (§9), and server-side search through WebDAV (`SEARCH`).

## 2. What a client sees

One address per server, `https://<host>/dav/`. Its top level lists every drive the account can read. Each drive is a folder:

```
/dav/
├── Internal Storage/      → content/u/<account id>/
├── Media Disk/            → the external drive labelled "Media Disk"
└── Backup (E)/            → a second drive (on Windows, the letter tells similar labels apart)
```

- **Internal Storage** is always there and always writable.
- **An external drive** is listed only if the account's drive access is *read only* or *read and write*. With *no access* it isn't listed, and any path under it answers `404`, as if it did not exist.
- **An unplugged drive** disappears from the listing. Requests under it answer `404`, never `500`, and the server never creates the drive's root folder. That matches the rule `isolation.test.js` already tests for the web API.
- **Folder names** come from the drive's label (`drives.driveName`), cleaned to be a valid name and made unique with the drive id when two labels match. On Windows a drive id is its letter, so a disk that comes back under another letter gets a new folder name. The same limit applies to bookmarks in the web app today; §10 asks whether that's acceptable.
- **The top level itself is read-only.** Creating, renaming or deleting a drive folder answers `403`.
- **Mounting a deeper folder** such as `https://host/dav/Media%20Disk/Films/` works too: every folder is a valid mount point.

So one mapped drive shows everything an account can reach, and its permissions change when the owner changes drive access in **Settings → People**, with no remounting.

### Read-only drives

On a drive with read-only access, `GET`, `HEAD` and `PROPFIND` work, and every write method (`PUT`, `DELETE`, `MKCOL`, `MOVE`, `COPY` into it, `PROPPATCH`, `LOCK`) answers `403`. Copying *out of* a read-only drive to Internal Storage is allowed. The drive's `PROPFIND` answer also reports `DAV:current-user-privilege-set` without `write`. Clients that honour it show the drive as read-only; the others get an error when they try to write, which they report as "access denied".

## 3. Signing in: app passwords

WebDAV clients sign in with HTTP Basic authentication and save the credentials in the operating system's keychain. The account password should not be stored that way, so WebDAV uses **app passwords**:

- **Settings → WebDAV** shows the address to connect to and lets the user create an app password with a name ("Work laptop"). The password is shown once, as 24 random characters in groups.
- The server stores a SHA-256 hash of each app password, its name, when it was created and when it was last used, in a new `app_passwords` table in `operations.db`. App passwords are long and random, so a fast hash is safe here, and it keeps checking each request cheap. bcrypt at cost 12 would take about 250 ms *per request*, and a client opening a folder of photos sends hundreds of requests.
- The username is the account's username. The password is any of that account's app passwords. The account password is refused on `/dav`.
- **Revoking** an app password stops that device on its next request.
- **Changing the account password** revokes every app password. The web app already signs out every other session in this case, and this keeps the rule simple: a new password cuts off every device.
- **A suspended or deleted account** is refused on its next request: the account is read from the user store on every request, the way `auth.sessionUser` does.
- **Failed sign-ins** use the existing per-address throttle (`auth.isThrottled`, scope `webdav`). Clients repeat requests often, so only failures count.

WebDAV requests never create a session or set a cookie.

### Plain HTTP is allowed

`/dav` answers over plain HTTP as well as HTTPS, like the rest of the server. Basic authentication sends the app password with every request, so over plain HTTP anyone on the network path can read it: fine on a trusted home network, and the README recommends Caddy or Tailscale for anything else. The Settings panel says so when the page itself is on plain HTTP. Windows won't send Basic credentials over plain HTTP until `BasicAuthLevel` is set to 2 under `HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters`; the panel mentions that too.

Creating an app password needs the account password, so a borrowed browser session can't mint a credential that outlives it.

## 4. Methods

| Method | What it does | Reuses |
|---|---|---|
| `OPTIONS` | Advertises `DAV: 1, 2` and the allowed methods. Answered without authentication, as Windows expects. | — |
| `PROPFIND` | Lists a folder (Depth 0 or 1). `Depth: infinity` answers `403`, so one request can't walk a whole drive. A request with no `Depth` header is treated as Depth 1, as Sabre/Nextcloud do. | `drives.getSafePath`, `isHiddenSystemEntry` |
| `GET`, `HEAD` | Sends a file, with ranges and ETags. | `user-content.sendUserFile`, which keeps the sandbox CSP and download rule for HTML |
| `PUT` | Streams the body to a hidden partial file, checks free space, then renames it into place. A file it replaces goes to the trash as *replaced*, unless it was empty or macOS metadata: Finder writes every file twice (empty, then its content) and rewrites `.DS_Store` constantly. Chunked bodies with no length are accepted; `Content-Range` is refused. An `X-OC-Mtime` header (the ownCloud convention rclone sends with vendor `rclone`) sets the file's modification time and is answered `X-OC-Mtime: accepted`, so syncs keep dates and don't re-copy. | `partialPathFor`, `commitUpload`, `withFileLock`, `space-check` |
| `DELETE` | Moves the item to the trash. | `trash.moveToTrash` |
| `MKCOL` | Creates a folder. | `isValidItemName` |
| `MOVE` | Rename, or move within a drive: `rename`, with the destination checked and confined. When `Overwrite: T`, whatever was at the destination goes to the trash first. | `trash.moveToTrash`, `dirSize.invalidate` |
| `COPY` | Copies within or between drives. | the copy code in `operation-runner.js` |
| `MOVE` between drives | Copies, then moves the source to the trash. | as above |
| `PROPPATCH` | Answers success for each property without storing anything; Windows' `Win32LastModifiedTime` is applied to the file, so a copied file keeps its date. `DAV:` properties are computed, so setting one answers 403 (and 424 for the rest of that request). Refuses everything on read-only drives. | — |
| `LOCK`, `UNLOCK` | Write locks, kept in memory with a timeout (§5). | — |

A rename that only changes case (`a.txt` → `A.txt`) is recognised as the same file and renamed in place, never treated as an overwrite that would send the source to the trash.

All other methods answer `405`.

Every write checks `drives.canWriteDrive` for the drive it writes to. Every path, including the `Destination` header of `MOVE` and `COPY`, goes through `drives.getSafePath`. The destination must also be on this server and under `/dav/`. Item names follow the same rules as the web app (`isValidItemName`, no Windows device names).

Bytes sent by `GET` and received by `PUT` count towards the bandwidth widgets.

### The trash and hidden names

The web app hides names starting with a dot, and so does `PROPFIND`. That keeps `.velocity-trash`, `.velocity-upload-*` partials and other dot-files out of reach: reading, writing, moving or deleting any of them answers `404`.

macOS is the exception: Finder writes `._<name>` (resource forks) and `.DS_Store` next to the files you copy, and **a copy fails** if those writes are refused. So `PUT`, `DELETE`, `MOVE` and `PROPFIND` allow exactly those two patterns, and they are stored as ordinary files. The web app keeps hiding them because they start with a dot. Every other dot-name stays refused.

Windows writes `desktop.ini` and `Thumbs.db`, which are ordinary names and need nothing special.

## 5. Locks

Finder mounts a share **read-only** unless the server supports locks (`DAV: 2`), and Microsoft Office locks a document while it is open. Velocity provides real but simple locks:

- Exclusive and shared write locks on a file or folder, Depth 0 or infinity, held in memory with the client's timeout, capped at one hour. A lock is refreshed by a `LOCK` with no body and its token in `If`.
- Locking a name that doesn't exist creates an empty file there (RFC 4918 §7.3), as Office expects.
- `PUT`, `DELETE`, `MOVE`, `COPY` into, `MKCOL` and `PROPPATCH` on a locked item, or one inside a folder locked with Depth infinity, need its lock token in the `If` header, otherwise they answer `423 Locked`. A lock on a folder also protects what it contains: adding, removing or renaming an item in it needs the token too.
- The `If` header is evaluated in full, tagged and untagged lists, `Not`, lock tokens and ETags; when no list holds, the request answers `412`.
- Locks are per account. Another account can never write to a locked item on a shared external drive.
- A restart releases all locks, which clients handle by locking again.
- The web app ignores WebDAV locks, so an upload from the browser can still replace a file someone has open. Making the web app respect locks would mean changes across every write route, so it's left for later.

## 6. Working alongside the web app

- **Same files, same rules.** A `PUT` and a browser upload to the same path go through the same `withFileLock` key, so they run one after the other rather than mixing their bytes.
- **Shared helpers.** `commitUpload`, `withFileLock` and `partialPathFor` live in `file-writes.js`, used by both the upload route and WebDAV.
- **Folder sizes.** Every write calls `dirSize.invalidate`, so the web app's sizes stay right.
- **Share links** that point to a file moved or deleted over WebDAV break, as they would after the same change in the web app. The Shares page shows them as *item missing*.
- **Cross-site requests.** `security.refuseCrossSite` already runs before every route. Browsers can't send `PROPFIND` or other WebDAV methods to another site without a CORS preflight, which `/dav` never approves. WebDAV clients send no `Origin` header, so the check lets them through unchanged.

## 7. Client quirks to plan for

| Client | Quirk | Handling |
|---|---|---|
| Windows Explorer | Needs the **WebClient** service running. | Explain on the Settings → WebDAV panel. |
| Windows Explorer | Refuses files over **50 MB** by default (`FileSizeLimitInBytes` in the registry). | Explain on the panel, with the registry fix. Suggest rclone or another WebDAV app for large files. |
| Windows Explorer | Shows free space only if `quota-available-bytes` and `quota-used-bytes` are present (RFC 4331). | Report them from `disk-space` for the drive. |
| Windows Explorer | Sends `PROPPATCH` for time stamps after every upload and fails the copy if it's refused. | `PROPPATCH` answers success (§4). |
| macOS Finder | Read-only without lock support. | §5. |
| macOS Finder | Writes `._*` and `.DS_Store`. | §4. |
| macOS Finder | Sends names in decomposed Unicode (é as e + accent). A file saved from a Mac and one from Windows can then look identical but have different names. | Leave names as sent for now; §10 asks whether to normalise them. |
| All clients | Linux drives are case-sensitive; Windows and macOS clients assume they aren't. | Nothing to do, but worth a line in the docs. |
| Office | Locks while a document is open and saves via a temporary name plus `MOVE`. | §5, and `MOVE` with `Overwrite`. |

## 8. Code layout

```
webdav/
  index.js       mounts /dav: Basic auth, method dispatch
  auth.js        app passwords: create, list, revoke, verify (SHA-256)
  paths.js       /dav/<drive folder>/... → drive and confined path, drive folder names, Destination
  propfind.js    builds the multistatus XML for folders and files
  locks.js       in-memory lock table, timeouts, If-header parsing and evaluation
  conditions.js  the If-header and lock checks every write goes through
  xml.js         the small XML reader and escaping
  respond.js     plain-text and XML error answers
  methods/       read.js, write.js, move-copy.js, lock.js
file-writes.js   withFileLock, partialPathFor, commitUpload, shared with routes/uploads.js
routes/account.js  app-password routes for Settings
client/src/pages/SettingsPage.jsx  the WebDAV panel
tests/webdav.test.js, tests/webdav-write.test.js
```

`app.js` mounts `/dav` before the session middleware, because WebDAV requests never use sessions, and before the SPA's catch-all route.

**XML:** `webdav/xml.js`, a deliberately small reader for `PROPFIND` (and later `LOCK`) bodies. It handles elements, attributes, namespaces and the five predefined entities, and refuses DOCTYPEs, entity declarations, CDATA and processing instructions, so an XML body can't expand into gigabytes or read files. Bodies are capped at 64 KiB, 32 levels and 2000 elements. Responses are built as strings with every value escaped. It needs no new dependency.

**Why not a ready-made WebDAV server package?** Packages such as `webdav-server` and `nephele` handle the protocol, but each would need a custom storage adapter to apply Velocity's rules: per-account roots, drive permissions, link confinement, the trash, hidden names and free-space checks. Those rules are most of the work. Building the protocol layer directly on the existing modules keeps one set of safety code instead of two. It's worth spending an hour checking whether one of those packages' adapter interfaces would fit cleanly before starting.

## 9. Later, if wanted

- **Share links over WebDAV:** mount a public share link read-only at `/dav-share/<token>/`, using the link's password as the Basic password. It would follow the same expiry and password rules as the web page.
- **Per-account switch:** the owner turns WebDAV on or off for each account in Settings → People.
- **Web app respects locks** (§5).

## 10. Decisions needed

1. **Folder names on Windows.** Drive folder names include the letter only when two labels would clash, so a disk that comes back under a new letter changes name only in that case. Acceptable, or should drives get permanent ids stored per disk?
2. ~~**Plain HTTP.**~~ Decided: allowed, like the rest of the server (§3).
3. **Unicode names from macOS.** Leave as sent (recommended for a first version), or normalise every new name to NFC?
4. **On by default?** WebDAV does nothing until someone creates an app password, so having it on by default is harmless. Add `VELOCITY_WEBDAV=off` to disable it entirely?

## 11. Build order

All three are built.

1. **Read-only.** App passwords and the Settings panel; `OPTIONS`, `PROPFIND`, `GET`, `HEAD`; the drive top level and permissions. Test with Windows Explorer, Finder, rclone and an Android file manager.
2. **Writes on one drive.** `PUT`, `MKCOL`, `DELETE` to the trash, `MOVE` and `COPY` within a drive, `PROPPATCH`, locks, and the macOS dot-file exception.
3. **Between drives and polish.** `COPY` and `MOVE` across drives, quota properties, and the client notes on the Settings panel.

Each stage ships with tests in `tests/webdav.test.js` through the existing harness, whose `Client.request` already sends any method. They cover the same ground `isolation.test.js` covers for the web API: another account's files, drives without access, read-only drives, `..` and links in paths and in `Destination`, and dot-names. The `litmus` WebDAV conformance suite can run against a test server as a final check.
