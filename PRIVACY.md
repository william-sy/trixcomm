# Privacy

Trixcomm is a desktop app for the chat and call servers you already use (Matrix, Nextcloud
Talk, Mattermost, Zulip, ntfy), and for LoRa mesh radios (Meshtastic, MeshCore). It has no
servers of its own: there is no Trixcomm account, no analytics, no tracking and no advertising.
The makers of Trixcomm receive nothing from the app.

## Where your data goes

- **Your own servers.** Messages, files, calls, contacts, calendars and notifications go to the
  servers you sign in to (your Matrix homeserver, your Nextcloud, your Mattermost or Zulip
  server, your ntfy server), and come from them. What happens there is up to those servers and
  their privacy policies. Translation goes through your own Nextcloud too.
- **Single sign-on.** Signing in through your organisation (Google, GitLab, SAML, …) happens in a
  window showing those sign-in pages; Trixcomm only keeps the session your server hands back.
- **Share links.** A share link to one of your own Nextcloud servers is opened by asking that
  server for the shared files.
- **Mesh radios.** Messages go out over the air from your radio. Channels are encrypted with their
  key, but a public channel's key is known to everyone, so anyone in range can read those. If you
  set your radio's location and let it share it, other radios receive it. Bluetooth is used only
  to talk to your own radio.
- **Calls.** Sound and video go to the other people in the call, through your server's call
  service or directly between the computers.
- **Link previews.** For a link in a message, the app fetches that web page itself, from your
  computer, to show its title and picture. The website sees that request (without cookies, and
  only for public addresses). Turn this off in Settings → Privacy.
- **Updates.** A copy downloaded from GitHub asks GitHub every six hours whether there's a newer
  version (turn this off in Settings → About). A copy from the Microsoft Store is updated by the
  Store.
- **ntfy add-on (off unless you turn it on).** Notifications, and if you choose so their text,
  also go to the ntfy server and topic you set.

## On your computer

- Your sign-ins are kept in the system's keychain (macOS Keychain, Windows Credential Manager,
  the Secret Service on Linux).
- The chat list, drafts, the search index and the mesh radios' message history are stored
  encrypted, with a key in that keychain.
- Screenshots of a shared screen go into your Downloads folder, nowhere else.
- A log file with technical details (such as server addresses and errors) helps solve problems.
  It stays on your computer; you only share it if you choose to.

## Microphone and camera

Used only in calls, for voice messages and for the tests in Settings → Audio & video. Noise
suppression and camera backgrounds run on your computer; nothing is sent elsewhere for them.

## Questions

Open an issue at https://github.com/william-sy/trixcomm/issues.

_Last updated: 2026-12-08_
