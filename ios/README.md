# Velocity for iPhone

A native client for your own Velocity server, in Swift and SwiftUI. It needs iOS 17 or later and talks to the same HTTP API as the web client. It has no third-party code, no analytics, and no service of its own in between.

**State of verification.** This app was written on a computer without Xcode. What has and hasn't been checked:

| Part | Checked how |
| --- | --- |
| `VelocityKit` (networking, uploads, search, offline library, models) | Compiled with Swift 6.4 on Linux; unit tests pass, and integration tests pass against a real Velocity server |
| App and Share extension code | Parsed, and type-checked against hand-written stand-ins for Apple's frameworks. That catches mistakes in this code, not wrong assumptions about Apple's |
| Xcode project, signing, layout, VoiceOver, Keychain, Face ID, background transfers, playback | **Not yet.** These need a Mac and a phone. The `iOS` GitHub workflow builds the app and runs the tests in a simulator |

Go through [the checklist](#first-run-checklist) before relying on it.

## Install it on your phone

You need a Mac with Xcode 16 or later and an Apple ID.

1. Create `ios/Config/Local.xcconfig` (git ignores it):

   ```
   VELOCITY_BUNDLE_ID = com.yourname.velocity
   DEVELOPMENT_TEAM = ABCDE12345
   ```

   The team ID is under Xcode › Settings › Accounts. The bundle ID can be anything unique to you.
2. Open `ios/Velocity.xcodeproj`, choose your iPhone, and press Run.
3. If signing complains, open **Signing & Capabilities** for both targets, `Velocity` and `VelocityShare`, and let Xcode register the app group `group.<your bundle ID>`. The two use it to share the session and the upload queue.
4. On the phone, allow the developer under **Settings › General › VPN & Device Management**.

With a free Apple ID, iOS stops opening the app after 7 days until you run it from Xcode again.

## Connecting

Enter the address you use in the browser. Without `https://` in front, HTTPS is tried.

- **HTTPS** works with any certificate iOS trusts. For your own certificate authority, install its profile and turn it on under **Settings › General › About › Certificate Trust Settings**. The app has no way to skip certificate checks.
- **HTTP on your own network** needs the switch *Allow unencrypted local connection*. It then works for private addresses (10.x, 172.16–31.x, 192.168.x, Tailscale's 100.64–127.x, link-local, `fd…`), names ending in `.local`, and single-word names. Your password and files travel unencrypted. HTTP to any other address is refused by the app, and by iOS.

  iOS 17 also blocks plain HTTP to bare addresses unless an app lists the ranges, which `Config/*-Info.plist` does. Early iOS 17 releases were reported to get this wrong; if an address fails, use the server's `.local` name.
- **A login page in front of Velocity** (Cloudflare Access, Authelia and the like) isn't supported. The app doesn't follow redirects, so it says so instead of handing your session to another site.

## How it behaves

**Your session.** The password is sent once, to sign in, and never stored. The session cookie is kept in the Keychain, on that device only, and attached only to requests for your server. The server ends a session after a week without use; the app then asks for your password and carries on where it was.

**The lock** (Settings › Require Face ID) covers what's on the phone. The server knows nothing about it.

**Uploads** are copied into the app first, so they survive the app being closed and the original being moved. They go up in the same 10 MB chunks as on the web, up to three files at once, and continue from what the server already has.

- *With the app open* they run at full speed.
- *After leaving it*, the next 120 MB is handed to iOS, which sends it when it sees fit. When that's done iOS usually wakes the app to hand over more. It may wait for Wi-Fi or power, and it stops if you swipe the app away. **Large uploads are only sure to finish with the app open.**

**Downloads** go to *Files › On My iPhone › Velocity › Downloads* and continue in the background. A single file can resume after a dropped connection. A folder arrives as a ZIP that the server makes as it sends, so it shows no percentage and starts over if interrupted. Several items as *one* ZIP need the app to stay open.

**Offline files** are only the ones you choose with *Keep Offline*. Each is stored with the size and date the server's file had, so a copy that has fallen behind is marked and never shown as current. Removing a copy never touches the server.

**Previews** are cached, up to about 500 MB. iOS plays MP4, MOV, M4A, MP3, WAV and FLAC; MKV, AVI and WebM have to go to another app. The server's thumbnails are 100 pixels wide, so the grid looks a little soft. It can't make them for HEIC photos; the phone does that itself for files up to 20 MB, on Wi-Fi only.

## Why there is no File Provider

A File Provider would list your server in the Files app. It needs three things the server doesn't have: an identity for each file that survives a rename, a way to ask "what changed since", and writes that fail if the file has changed. Without them Files would show stale folders and could overwrite newer edits. The Share extension and *Save to Files* cover the common cases. Adding it properly means extending the server first.

For the same reason, saving a text file checks whether it has changed just before writing. That narrows the chance of overwriting someone's edit, but can't rule it out.

## Working on it

```
ios/
  VelocityKit/      Everything that isn't UI. A Swift package that also builds on Linux
  Velocity/         The app
  VelocityShare/    The share sheet extension
  Shared/           UI and Keychain code used by both
  Config/           Build settings, Info.plists, entitlements
  scripts/          The throwaway server for integration tests
```

Files added to `Velocity`, `VelocityShare` or `Shared` join the targets by themselves.

Tests, from the repository's root:

```sh
swift test --package-path ios/VelocityKit                                        # unit tests only
npm install
node ios/scripts/test-server.js -- swift test --package-path ios/VelocityKit     # and against a real server
```

`test-server.js` runs this repository's server on a free port with a temporary data folder and made-up accounts, and removes it afterwards. It never opens your real data.

- [API.md](API.md): what the app relies on in the server, for whoever changes either.
- [PARITY.md](PARITY.md): how it compares with the web client, and what's missing.

The server needed no changes for this app.

## First-run checklist

What can only be tried on a phone:

- [ ] Sign in over HTTPS; close the app fully and reopen it: still signed in
- [ ] Sign in over HTTP to an IP address and to a `.local` name
- [ ] Turn on the lock, open a share sheet or a preview, switch apps: nothing shows until you unlock
- [ ] Upload a video over 500 MB, turn on airplane mode halfway, turn it off: it continues
- [ ] Start a large upload, leave the app for ten minutes, return: it's further along and finishes intact
- [ ] Download a large file and lock the phone: it arrives in Files
- [ ] Share a photo from Photos to Velocity, and use *Finish in Velocity* on a large one
- [ ] Play and seek in a long video; open a PDF, a Word file, a HEIC photo and a ZIP
- [ ] Browse a folder of several thousand photos in the grid
- [ ] VoiceOver, the largest text size, and dark mode on each tab
