# Trixcomm

One desktop app for your chats, calls, files and calendar, on open protocols. Trixcomm feels like
Microsoft Teams (and has much of what people like in Discord), but works with **Matrix**
(end-to-end encrypted), **Nextcloud Talk**, **Mattermost** and **Zulip**, with several organisations
at once. Off the grid, it also connects LoRa mesh radios (**Meshtastic** and **MeshCore**), and it can
watch **ntfy** topics. Free and open source (GPL-3.0), for macOS, Windows and Linux.

![Trixcomm: chats, rooms and channels on the left, a conversation's shared files on the right](images/window%20overview.png)

> **Status:** in daily use with Matrix and Nextcloud Talk; Mattermost, Zulip and the mesh radios
> are newer (tried on test servers and radios). The GitHub builds are not signed yet, so macOS
> and Windows warn when you first open the app; the Microsoft Store copy is signed by Microsoft.
> Runs on macOS (Apple Silicon), Windows and Linux.
> What changed in each version: [release notes](RELEASE_NOTES.md).

## Why

Many organisations run their own Matrix, Nextcloud, Mattermost or Zulip servers, but their
people miss the familiar Teams layout: one list of chats, teams with channels, a calendar, and
calls that just work. Trixcomm puts those together in one window, for every account you have,
while your messages stay on your own servers.

## Works with

| | Chat | Calls | More |
|---|---|---|---|
| **Matrix** | Rooms, spaces as teams, threads, end-to-end encryption, custom emoji and stickers | 1:1 voice and video, screen sharing | Device verification, room directory, bridged chats as the server provides them |
| **Nextcloud Talk** | Conversations, threads, polls, files | Group calls (gallery, speaker, pinned), screen sharing, recording | Files, Calendar, Contacts, Notes, translation, notifications, status |
| **Mattermost** (newer) | Teams and channels, threads list, slash commands, custom emoji | (none in Mattermost's free edition) | Password, 2FA, access token or single sign-on (GitLab, Google, SAML, …) |
| **Zulip** (newer) | Channels as teams, their topics as channels, polls and todo lists, maths | | Password, API key or single sign-on |
| **Meshtastic, MeshCore** | A LoRa radio's channels and direct messages, over USB, Bluetooth or the network | | Join channels by #name, location, asking nodes, administering nodes and MeshCore repeaters |
| **ntfy** | Topics as notification feeds | | |

## What it does

**Chat**
- Chats, rooms and channels from all your accounts in one list, grouped like Teams; unread,
  mentions, favourites and archive
- Replies, threads, reactions, edits, forwarding (also between networks), files and images, voice
  messages, polls, Markdown with a format bar, maths, spoilers, links to other chats
- Emoji by typing `:smi…`, as in Element; custom emoji from your server or your Matrix packs, in
  messages, reactions and the pickers; text smileys like `:)` and `XD` become emoji
- Status messages ("🌴 On holiday", cleared after an hour, today or this week) on Talk,
  Mattermost, Zulip and Matrix, and other people's shown with their name
- Translate a message through your own Nextcloud

<img src="images/forward%20message.png" width="420" alt="Forwarding a message to any chat, on any account, with a note">

**Search**
- One search box for everything, like Alfred or Spotlight: chats, people (each server's
  directory), messages and files as you type, grouped, with the arrow keys and Enter
- Full history, from an index on your own device that is encrypted on disk; choose what it
  searches and in which accounts (Settings → General → Search)
- A Shared tab per conversation: its media, files and links

**Organisations**
- Sign in to several accounts on any of the networks above; switch with ⌘1–9, or see everything
  together under *All organizations* (⌘0)
- Teams view: Matrix spaces, Mattermost teams and Zulip channels as teams with their channels;
  browse and join channels

<img src="images/multi%20org.png" width="340" alt="Switching between organisations"> <img src="images/Add%20new%20account.png" width="380" alt="Adding an account">

**Meetings and calls**
- Talk group calls with gallery, large gallery, speaker and pinned layouts; Matrix 1:1 voice and
  video calls
- Calls in the app or in a window of their own (for a second screen); moving between the two
  keeps the call going
- Screen sharing with a red border around what you share, drawing on your screen (pen,
  highlighter, arrow, laser pointer), and a big pointer (arrow, spotlight, comet or pointing hand)
  so the others see where you point
- Let others draw on your shared screen too (ask first, or anyone), when they use Trixcomm;
  everyone sees it in the share, also in Talk's own apps
- A screenshot of a shared screen, drawings included, with one click
- Background blur, pictures and moving backgrounds (leaves in the wind, drifting clouds,
  fireflies, misty mountains, or your own video or GIF), raise hand, reactions; switch microphone,
  speaker or camera during a call
- Noise suppression for your microphone (RNNoise: fans, hum, typing), a microphone boost, and
  "even out my voice"; someone much louder than the rest is turned down for you. All on your own
  computer
- Meet now, and Talk meeting settings (lobby, permissions, password, recording consent, …)

![A shared screen with the people above it](images/Screen%20sharing.png)

![Drawing on a shared screen: pen, highlighter and arrows, seen by everyone in the call](images/screen-sharing-drawing.jpg)

Talk meeting settings, right in the room's info panel:

<img src="images/Talk%20Room%20info%201.png" width="340" alt="Room info: picture, notifications, important and sensitive conversations"> <img src="images/Talk%20Room%20info%202.png" width="340" alt="Room info: guest access, password, lobby, permissions, message expiry">

**Desk phone**
- The Yealink MP45 USB desk phone works as a phone for Matrix and Talk calls (Settings →
  *External devices*): calls ring on it with the caller's name and a light show of your choice;
  pick up with the handset or the Speaker key, hang up and mute on the phone or in the app, and
  keys during a call go in as tones
- Call from the phone itself: your contacts with a phone number and your 1:1 chats are on it,
  with their pictures; a call you start in the app shows *Calling…* on the phone
- Screen brightness and timeouts, ringtone and ring volume, the ringing lights and the Teams key
  (brings Trixcomm to the front) are all set from Trixcomm. Quit Microsoft Teams and Yealink USB
  Connect first: they use the same phone

**Calendar, contacts and notes** (Nextcloud)
- Calendar: day, work week, week and month; meetings with a Talk room; repeating meetings (edit
  one or the whole series); a reminder five minutes before each meeting, with Join
- Find a time: everyone's free and busy times while you plan a meeting, and suggested times
- Your contacts and everyone on your Nextcloud; your notes

![The calendar's week view, with Meet now and New meeting](images/calendar-week.png)

![A meeting reminder with Dismiss, Open chat and Join](images/meeting%20reminder.png)

**Files** (Nextcloud)
- Your files as a list, icons, a tree or a map of what takes the space; recent files, search,
  shared with you, versions and deleted files; share with people or by link
- Pictures, videos, PDFs, text and music open in Trixcomm; songs with their cover, title, artist
  and lyrics (timed lyrics follow the song)
- Someone's share link to your Nextcloud opens in Trixcomm too
- Send a file to any chat, or drag it there: hold it over Chat in the left bar, then drop it

**Mesh radios** (Meshtastic, MeshCore)
- Chat over LoRa with no internet: channels as rooms, direct messages as chats, history kept
  encrypted on your computer
- Join public channels by `#name`, make private ones, share them as a link or QR code, remove them
- Your radio's location and settings, asking a node for its route, position or battery,
  administering another Meshtastic node, MeshCore repeaters and room servers

**Make it yours**
- Light and dark themes, high contrast, accent colours, text size, compact layout, your own
  colours per account
- English and Dutch

<img src="images/settings.png" width="420" alt="Settings in the dark theme"> <img src="images/Settings%20Light.png" width="420" alt="Settings in the light theme">

## Privacy and security

- Matrix messages are end-to-end encrypted (matrix-rust-sdk); you verify this device with your
  recovery key or another session
- Sign-in sessions are kept in the operating system's keychain
- The search index holds decrypted messages, so it is encrypted on disk with a key in the keychain
- Trixcomm talks to the servers of the accounts you add; besides those only to websites linked in
  messages (link previews, Settings → Privacy) and to GitHub to check for updates (Settings →
  About). Both can be turned off
- Updates are installed only when signed with Trixcomm's own update key

## Installing

Download the installer for your system from the
[latest release](https://github.com/william-sy/trixcomm/releases/latest): the `.dmg` (macOS),
`-setup.exe` or `.msi` (Windows), `.deb` or `.AppImage` (Linux). Builds of `main` between
releases are in the [build workflow](https://github.com/william-sy/trixcomm/actions) (open a run;
each installer downloads as a zip, kept for 30 days).
They aren't signed yet, so your system asks once whether you trust the app.
On Windows you can also get Trixcomm from the
[Microsoft Store](https://apps.microsoft.com/detail/9nm10blmw18q): that copy is signed by Microsoft
(no warnings) and updated by the Store. See [PRIVACY.md](PRIVACY.md) for what the app sends
where.

From 1.6 on, Trixcomm updates itself: when a new version is out it says so under the title bar,
and *Restart to update* installs it (never during a call). Settings → About has *Check for
updates*. The steps below are needed only for the first install. On Linux the AppImage and the
`.deb` both update; the `.deb` asks for your password.

**macOS (Apple Silicon):** open the `.dmg` and drag Trixcomm to Applications. macOS then says the
app can't be opened; remove the "downloaded from the internet" mark once:

```sh
xattr -dr com.apple.quarantine /Applications/Trixcomm.app
```

**Windows 10 and 11:** run `Trixcomm_<version>_x64-setup.exe` (installs for you only, no admin
needed) or the `.msi` (for all users, needs admin).

- The browser may warn that the file isn't commonly downloaded: choose *Keep*.
- SmartScreen shows "Windows protected your PC": click *More info*, then *Run anyway*. To skip
  that warning, unblock the file first: right-click it → *Properties* → tick *Unblock* → *OK*,
  or in PowerShell `Unblock-File .\Trixcomm_<version>_x64-setup.exe`.
- The app needs Microsoft Edge WebView2, which Windows 10 and 11 normally have; if not, the
  installer downloads it.

**Linux:** on Debian and Ubuntu install the `.deb` with
`sudo apt install ./Trixcomm_<version>_amd64.deb`. On other distributions (Fedora, Arch, Gentoo, …)
use the `.AppImage`: it brings its own WebKitGTK, so there's nothing else to install. Make it
executable (`chmod +x Trixcomm_*.AppImage`) and run it. AppImages need FUSE 2 (`libfuse2`; Gentoo
`sys-fs/fuse:0`); without it, run it with `--appimage-extract-and-run`.

Running the program from the `.deb` on another distribution instead ("libwebkit2gtk-4.1.so.0 =>
not found") needs WebKitGTK with API version 4.1: Fedora `webkit2gtk4.1`, Arch `webkit2gtk-4.1`,
openSUSE `libwebkit2gtk-4_1-0`, Gentoo `net-libs/webkit-gtk:4.1`. Don't link another version in its
place (4.0 or 6.0): they aren't interchangeable and the app crashes.

## Building

You need [Rust](https://rustup.rs) (stable), [Node.js](https://nodejs.org) 20 or newer, and the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform.

```sh
cd apps/desktop
npm install
npm run tauri dev      # run the app while developing
npm run tauri build    # make an installer for this platform
```

Tests:

```sh
cargo test --workspace             # Rust: protocol adapters, unread model, search, calendar
cd apps/desktop && npm run build   # type check, locale check and frontend build
```

## How it is built

A [Tauri 2](https://tauri.app) app: a Rust core that talks to the servers, and a React and
TypeScript interface.

```
crates/
  trix-core/     the model shared by all protocols, the adapter interface, unread tracking
  trix-matrix/   Matrix (matrix-sdk, sliding sync, end-to-end encryption)
  trix-talk/     Nextcloud Talk (chat, calls, calendar over CalDAV)
  trix-mattermost/ Mattermost (REST and its WebSocket)
  trix-zulip/    Zulip (REST and its event queue)
  trix-ntfy/     ntfy topics
  trix-mesh/     LoRa mesh radios: Meshtastic and MeshCore
  trix-search/   the encrypted full-text index
apps/desktop/
  src/           the interface (React)
  src-tauri/     the app host (Rust)
```

More in [ARCHITECTURE.md](ARCHITECTURE.md). What's done and what's next is in
[ROADMAP.md](ROADMAP.md).

## Licence

Trixcomm is free software: you can redistribute it and/or modify it under the terms of the
[GNU General Public License](LICENSE), version 3 or (at your option) any later version.

## Credits

Idea: William · Sponsored by [selectedwithtrust.com](https://selectedwithtrust.com) · Made with
Claude

Built in: [DeepFilterNet](https://github.com/Rikorose/DeepFilterNet) (MIT or Apache-2.0) and
[RNNoise](https://github.com/xiph/rnnoise) (BSD) through
[web-noise-suppressor](https://github.com/sapphi-red/web-noise-suppressor) (MIT) for noise
suppression, [MediaPipe](https://github.com/google-ai-edge/mediapipe) (Apache-2.0) for camera
backgrounds, emoji styles from [Twemoji](https://github.com/jdecked/twemoji) (graphics CC-BY 4.0, as a
font under the OFL via twemoji-colr-font), [OpenMoji](https://openmoji.org) (CC BY-SA 4.0) and
[Noto Emoji](https://github.com/googlefonts/noto-emoji) (OFL).

---

Trixcomm is not affiliated with or endorsed by Microsoft. Microsoft Teams is a trademark of
Microsoft Corporation.
