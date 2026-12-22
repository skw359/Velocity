# iPhone app and web client compared

| Web client | iPhone app | Notes |
| --- | --- | --- |
| Sign in, first account, open sign-up | Yes | |
| Internal storage and external drives, with their permissions | Yes | Actions an account can't take are left out; the server still decides |
| List and grid, sorting, type filter | Yes | |
| Path at the top | Different | Tap the folder's name for the folders above it |
| Create, rename, duplicate, copy, move, delete | Yes | |
| Drag to move, keyboard shortcuts, clipboard copy and paste | No | *Move…* and *Copy To…* with a folder picker instead |
| Trash: restore, delete, empty | Yes | |
| Compress and extract | Yes | |
| Resumable uploads, conflict choices, folder upload | Yes | Empty folders inside an uploaded folder aren't created |
| Upload progress after closing the page | Better | The queue survives restarts; see the README for background limits |
| Download a file, a folder, a selection | Yes | |
| Search as you type, names and contents, one or all drives | Yes | |
| Preview images, video, audio, PDF, code | Yes | iOS can't play MKV, AVI or WebM |
| .mov converted to .mp4 for playback | Not needed | iOS plays .mov |
| CR3 raw previews | Yes | With the same optional server tools |
| Edit text and code | Yes | Files up to 1 MB in UTF-8; simple colouring |
| Office documents | Better | Shown with Quick Look; the web client doesn't preview them |
| Share links with expiry and password | Yes | |
| File requests | Yes | Creating and managing. Sending files to one happens in a browser |
| Pinned folders and recent files | Yes | Shared with the web client |
| Folder sizes map, duplicate finder | Yes | |
| "Large files" across a whole drive | No | Neither has it: the server has no such list. *Storage* sorts each folder largest first |
| Running and past operations | Yes | |
| Password, profile picture, app passwords | Yes | |
| People, for the owner | Yes | |
| Processor use and upload/download totals | Yes | As numbers, without the live graphs |
| Light and dark | Yes | |
| WebDAV | Not applicable | That's how other apps connect |
| None | Offline files | |
| None | Share sheet extension | |
| None | Face ID lock | |

## Not built

- **File Provider** (your server inside the Files app): the server lacks what it needs. See the README.
- **iPad layout**: it runs on an iPad in iPhone size.
- **Notifications, widgets, Shortcuts.**
- **Automatic photo backup.** Photos are uploaded when you choose them.
- **Languages** other than English.
- **End-to-end encryption**: `E2EE-DESIGN.md` is a design; the server doesn't have it either.
- **Tests of the app's screens.** The tests cover `VelocityKit`. The upload and download managers, which sit on iOS's background sessions, have none; the rules they follow (chunk order, rewinding, what a response means, what survives a restart) are tested in `VelocityKit`.
