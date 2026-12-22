# Release notes

## 1.9.11 (2026-12-22)

### New
- **Remind me about a message:** ⋯ → Remind me (in 20 minutes, 1 or 3 hours, tomorrow or Monday
  morning). At that time the meeting reminder's pop-up shows it, with its sound and a
  notification: Open message, 10 minutes later or Dismiss. A reminder that came due while
  Trixcomm was closed shows when it opens. Kept on this computer.
- **Reminders in Activity:** every reminder, soonest first. Click one to open the message, move it
  with Change…, or cancel it with ✕.
- **Pictures with a QR code are blurred,** with a warning and where the code leads, until you
  choose Show picture. A QR code in a message is a common trick to lead you to a fake sign-in page.
- **Channel notifications in the Teams list:** right-click a channel for all messages, mentions
  or off, or a team to set it for all its channels. A muted channel shows 🔕.
- **Screen time** (Settings): how long you typed and were in calls, and how many messages you
  sent, today, this week and this month. Kept only on this computer.
- **When people reacted:** hovering over a reaction lists who reacted and now also when. Zulip
  doesn't say when, so there it stays names only.

### Fixed
- **Replies looked like "null" in classic Element:** a reply sent from Trixcomm now carries the
  message it answers, as Element's own replies used to, so older apps show the quote.
- **Accepting a Matrix invite took several tries:** joining a room on another server can take
  longer than Trixcomm waited. It now waits for the server to finish, and the Accept button says
  "Joining…" in the meantime.
- **Matrix calls showed "ended the call" three times:** hanging up now sends a single hang-up.
- **Notification settings on Meshtastic and MeshCore:** Mentions only and Mute said "not
  supported by this protocol". They now work, kept on this computer.

## 1.9.10 (2026-12-17)

1.9.9 was tagged but never released; its changes are part of this release.

### New
- **"New messages" line:** opening a chat, a line shows where what you hadn't read yet begins.
  When that's more than a screen up, the chat opens at the line.
- **Mark all as read:** under ⋯ in the chat list, for the organization you're looking at.
- **Reply privately:** on someone's message in a group, room or channel, opens your chat with
  them with their message waiting above the message box; it's sent as a quote above your reply.
  Matrix, Talk, Mattermost and Zulip.
- **People in group chats:** a button in the chat's header shows who's in it at once (it was
  under ⋯ → Room info). Now also in Zulip and Mattermost, with a room info panel listing the
  members.
- **Mute someone in a Talk call:** owners and moderators can turn off someone's microphone (on
  their tile), as in Talk's apps. When a moderator mutes you, the call says who did it.
- **Emoji styles and skin tone:** Settings → Emoji & stickers picks how emoji look (this
  computer's own, Twemoji, Noto or OpenMoji) and your skin tone, used by the picker, the quick
  reactions and `:name` suggestions.
- **ntfy: favourite, archive and mute topics** (kept with the account, as ntfy has none of these).
- **Favourites on Zulip, Meshtastic and MeshCore,** kept on this computer, as these networks have
  none of their own.

### Changed
- **The Teams list says "Loading your teams…"** while an account is still syncing, instead of
  "You're not in any teams yet".
- **ntfy messages look like they do in ntfy's apps:** the title in bold above the text, the topic
  as the sender, Markdown formatted.
- **Videos in chats** fit their own size (up to 420 × 320) instead of stretching across the chat
  with a dark strip beside them. A video your computer can't play (an MKV on a Mac) shows its name
  and "Open in app" instead of a crossed-out play button.
- **`:name` emoji suggestions** find what the picker's search finds (Dutch names too); a
  reaction's tooltip names the emoji above who reacted.
- **The message box** grows with what you type up to 8 lines, then scrolls. Past two lines the
  text gets the whole width and the buttons go below it.

### Fixed
- **Bluetooth radios:** when your radio was out of reach and someone else's MeshCore radio was
  nearby, Trixcomm connected to theirs, and the system asked to pair with it. Now it only
  connects to your own radio, also after it was renamed.
- **Videos played from Nextcloud are downloaded once,** not again for every skip or seek.
- **MeshCore:** a Bluetooth connection that goes quiet without saying so is noticed and made again
  by itself (commands used to time out until a restart).
- **Linux without a language set** (LANG=C, as on a minimal Gentoo) or set as `nl_NL.UTF-8`: no
  more "RangeError: invalid language tag".

## 1.9.8 (2026-12-10)

### New
- **Pause your screen share:** ⏸ on the sharing bar. The others keep seeing the last picture,
  marked paused, while you look at something private; ▶ Resume shows your screen again.
- **Switch screens while sharing:** ⇄ on the sharing bar shares another screen or window
  without stopping.
- **Widgets on your shared screen:** a timer, stopwatch, clock or caption in a corner (⏱ on the
  sharing bar). Everyone sees them in the share, also in Talk's own apps.
- **Matrix calls catch up with Talk calls:** switch microphone or camera during the call (⚙),
  reactions, and the hourly break reminder.
- **MeshCore: add contacts:** radios your radio heard but didn't add (a repeater, someone's
  radio) are listed in Settings → Accounts → the radio → Contacts, to add with one click; or
  paste a contact link from MeshCore's app (Share contact).

### Changed
- **The break reminder in a call** pulses slowly in your accent colour, so it isn't overlooked.
- **The sharing bar is tidier:** the choices you need less often (who may draw, the pointer's
  style) are under ⋯.

### Fixed
- **Calendar:** short meetings back to back (three 15-minute standups) no longer cover each
  other; the time at the top stays when you make the window bigger and smaller again; the header
  fits a narrow window.
- **MeshCore:** when the radio refuses something, Trixcomm now says why, instead of
  "Timeout waiting for Some(Ok)"; slow connections (Bluetooth) get more time to answer.

## 1.9.7 (2026-12-08)

### New
- **Search, everything at once:** the search box at the top finds chats, people, messages and
  files as you type, in groups; ↑ ↓ and Enter open one. Settings → General → Search picks what
  it searches and in which accounts.
- **Type `:smi` for emoji:** a list of emoji by name appears above the message box (your own and
  the server's emoji first), as in Element; Tab or Enter picks one.
- **Share links open in Trixcomm:** someone's share link (…/s/…) on your Nextcloud opens here: a
  file in the viewer, a folder as a list. Songs play with their cover (from the file, or the
  folder's cover image), title and artist, and their lyrics; timed lyrics follow the song.
- **Drag a file from Files into a chat:** hold it over Chat in the left bar, the chats open,
  drop it on one.
- **Screenshot of a shared screen,** drawings included: 📸 on the sharing bar, or above someone
  else's shared screen. Saved in Downloads.
- **Matrix calls in a window of their own,** like Talk calls: docked in the app or popped out,
  without hanging up. Drawing on someone's shared screen works in Matrix calls too (between
  Trixcomm apps).

### Changed
- **Opening a chat puts the cursor in the message box,** so you can type straight away.
- **A smiley at the end of a message** (XD, :) sent with Enter) becomes its emoji too.

### Fixed
- **macOS: arrow keys typed boxes** where the cursor couldn't move (Left in an empty message box).

## 1.9.6 (2026-12-07)

### New
- **A big pointer while you share your screen:** a big arrow, a spotlight, a comet (an arrow
  with a tail) or a pointing hand, in four sizes, with a ripple on every click (bigger when you
  click quickly). The others see it in the share; clicking works as usual. Choose it in
  Settings → Audio & video (try it there first), or turn it on, and pick style and size, with
  ➚ Pointer on the sharing bar. When you share a whole screen.
- **Others draw on your shared screen** (Talk calls): on the sharing bar choose who may draw
  (off, ask me, anyone). Someone watching with Trixcomm clicks Ask to draw, you allow or deny,
  and they draw with the same pen, highlighter, arrow and laser, with their name beside it.
  Everyone sees it in the share, also in Talk's own apps. When you share a whole screen.
- **Join a public mesh channel by name:** New room → Channel, type `#name`. MeshCore: its
  hashtag channels (`#nl`); Meshtastic: the channel of that name with the default key. A plain
  name still makes a private channel. In Settings → Accounts too.
- **Remove a mesh channel or chat** (right-click it, or its ⋯ menu): a channel goes off the
  radio, a chat with a node off the list until they write again; what Trixcomm kept of it is
  deleted too.

### Changed
- **Evening out other people's voices** now only turns down someone louder than the rest, each
  person on their own; quiet voices stay as they are. Before, one loud person could make
  everyone quieter (on speakers).

## 1.9.5 (2026-12-05)

### New
- **Status messages:** in the account menu (your picture, top right) → Set a status message.
  Type your own or pick one (In a meeting, Commuting, Out sick, On holiday, Working from home),
  have it cleared after an hour, four hours, today or this week, on one account or all of them.
  It goes to Nextcloud Talk, Mattermost and Zulip as their own status (emoji and text) and to
  Matrix; other people's status messages show in their chat, the chat list and their profile,
  from all four. Element doesn't show Matrix status messages; Trixcomm does.
- **Custom emoji pictures everywhere:** a Mattermost or Zulip server's own emoji and your Matrix
  emoji packs show as pictures in messages, in reactions and in the emoji pickers (Matrix
  reactions with a custom emoji too).
- **Maths:** formulas from Element (and Zulip's `$$…$$` and math blocks) are shown typeset.
- **Mattermost:** browse and join a team's channels (the team's menu), make new channels, the
  list of threads you follow, slash commands of the server and its integrations, mentions picked
  in the composer, older messages in full-history search.
- **Zulip:** all of a channel's topics in Browse, polls you can vote in and start (as Trixcomm
  polls), todo lists as checklists, spoilers, mentions picked in the composer, older messages in
  full-history search, `/poll` and `/todo`.

### Fixed
- **Zulip froze Trixcomm** after you sent a message, or when scrolling back in a topic.
- Mattermost and Zulip could freeze while browsing channels or opening a profile during a sync.
- The account menu scrolls when it's taller than the window.

## 1.9.4 (2026-12-05)

### New
- **Mesh radios over Bluetooth:** add a Meshtastic or MeshCore radio over Bluetooth, next to USB
  and the network (+ Add account → the radio → Bluetooth: radios nearby are listed). macOS and
  Linux; on Windows it's there but marked experimental (not tried yet). A radio that was renamed
  is found again by itself.
- **Where your radio is:** set its location by typing coordinates or pasting a map link
  (Settings → Accounts → the radio). Meshtastic: a fixed position; MeshCore: the location it
  announces, and whether it shares it.
- **Ask a node:** on a node's profile, a traceroute (the way there and back, with signal per
  hop), its position and its battery (Meshtastic), or its status and sensor readings (MeshCore).
- **Who may ask or administer your radio:** MeshCore: who may ask it for its battery, location
  and sensors (nobody, the contacts you allow, all your contacts), and whether it adds radios as
  contacts by itself; on a contact's profile, what that contact may ask for and whether it may
  send your radio commands. Meshtastic: your radio's public key, the keys of the radios that may
  administer it, and managed mode.
- **Administer another Meshtastic node** over the mesh (Administer… on its profile, when it
  lists your radio's key as an admin key): its name, region, preset and hops, a fixed position,
  a restart. Encrypted for that node alone.
- **MeshCore repeaters and room servers:** log in with their password (remembered if you like,
  and logged in again whenever the radio connects). A repeater then takes commands in a console
  (its CLI); a room server sends its posts into its chat, under their authors' names. Someone's
  own radio takes commands too, when its owner allows yours to send them.
- **Mattermost (early):** + Add account → Mattermost. Sign in with your password (and 2FA code),
  a personal access token, or through GitLab, Google, Microsoft, OpenID or SAML (in a sign-in
  window). Teams and their channels, direct and group messages, threads, reactions, files,
  editing and deleting, pins, typing, who's online, favourites and muting; live, and caught up
  after being offline.
- **Zulip (early):** + Add account → Zulip. Sign in with your email and password, your API key,
  or the organisation's Google, GitHub, SAML … sign-in (in a sign-in window). Each channel is a
  team with its recent topics as channels (a new topic: New channel in its team), direct and
  group messages are chats. Reactions, files, editing and deleting, typing, who's online, muting
  topics, what's read kept in step with Zulip.

### Changed
- **Add account** lists the kinds of account as slim bars instead of big tiles.
- **A radio's settings** (Settings → Accounts) are laid out like the other settings pages:
  groups of rows, switches instead of checkboxes.

## 1.9.3 (2026-12-04)

### New
- **Meshtastic (early):** connect a Meshtastic radio over USB or the network (+ Add account →
  Meshtastic). Its channels show up as rooms and direct messages as chats, next to your other
  accounts; replies and reactions (tapbacks) go both ways. Messages are text only, with a
  counter of what's left of the 200 bytes. A message shows as sent once the mesh confirms it,
  or as failed with the reason (no route, no answer) to try again. The radio keeps no history,
  so Trixcomm does, encrypted on this computer. Click a node for its battery, signal and when
  it was last heard. In Settings → Accounts: rename your radio, set its region, preset and hops,
  add, rename, re-key or remove channels, share one as a link or QR code, and join a channel
  from a link someone sent you (`meshtastic.org/e/…`).
- **MeshCore (early):** the LoRa mesh much used in the Netherlands, next to Meshtastic (+ Add
  account → MeshCore; a radio with MeshCore's companion firmware, over USB or the network).
  Channels are rooms, messages to your contacts are chats, and a direct message shows as sent
  once the other radio confirms it. Join hashtag channels by name (`#nl`) or make a private
  one, announce your radio so others can add you, rename it; the same counter and encrypted
  history as Meshtastic.
- **Files, much more of it:**
  - **Views:** list, small or large icons, a tree that opens folders in place, and a **map**
    of what takes the space: every file and folder as a block sized by how much it takes,
    coloured by kind, with the folder's total per kind. Folders show their size in the list,
    and the bar at the bottom shows how much of your storage is used.
  - **Share** (right-click → Share…): with people, groups, Nextcloud Teams or an email
    address, view or edit; links with a password and an end date. See and change everything
    that's shared on a file or folder.
  - **Shared with me:** what others shared with you, with who it's from.
  - **Versions** (right-click → Versions…): restore an earlier version of a file; the current
    one is kept as a version.
  - **Deleted files:** restore what was deleted, delete it for good, or empty the bin.
  - **More opens in Trixcomm:** PDFs, text and Markdown files, sound (mp3, wav, …) and
    JPEG XL, with ‹ › through the folder.
  - **Type or paste a path**, as in Windows Explorer: click beside the folders above the list,
    or press Ctrl+L (⌘L). A link from Nextcloud's own Files works too.
- **Go to a chat with ⌘K** (Ctrl+K on Windows and Linux): type part of a name, then ↑ ↓ and
  Enter. It looks through every chat, room and channel of all your accounts; empty, it shows
  the chats you were in last. Set your own key in Settings → Shortcuts.
- **Search by sender:** `from:anna deploy` finds Anna's messages about deploying;
  `from:"Anna de Vries"` for a full name, `from:me` for your own (in Dutch `van:` and
  `van:mij`). On its own, `from:anna` lists Anna's messages. Works in the search across all
  chats and in the search inside a chat.
- **Add people to a Talk call** (the person-plus button in the call): search people on your
  Nextcloud, pick one or more, *Add and call*. In a group call they're added to the conversation
  and rung (moderators); in a 1:1 call a new group conversation is made for all of you and the
  call carries on there, as in Talk's own app.
- **Pictures in a chat:** ‹ › and the arrow keys go through the rest of a set sent together,
  and on through the chat's other pictures.
- **A sound when someone joins or leaves a call:** a soft rising or falling tone in Talk group
  calls (Settings → Audio & video; on by default).
- **Phone numbers in messages** are links: a click calls through the computer (an iPhone
  through the Mac, Phone Link on Windows).
- **Polls** can be started from the 📎 menu next to the message box, not only by typing /poll.
- **Desk phone: your own list.** In a chat, ⋯ → *Add to desk phone*. People you add are
  always on the phone; *Only my own list* (Settings → External devices) leaves the others off.

### Changed
- **Add account** starts with a choice of what to add, as tiles with a picture and a line on
  each (Matrix, Nextcloud Talk, ntfy, Meshtastic); its settings come on the next step.
- **Drafts** in the chat list's Quick views opens to the chats with something typed but not
  sent.

### Fixed
- **Matrix calls: sharing your screen** could leave the other person without your voice. The
  microphone keeps going while you pick what to share, and their screen can no longer take the
  place of their voice on your side.
- **Copying text from a message:** the bar with reactions and actions sits higher, over the
  message above rather than the one you point at, and hides while you select text.
- **Talk: people added to a 1:1 call.** Nextcloud carries the call on in a new group
  conversation; Trixcomm now moves you there by itself, as Talk's own app does, instead of
  ringing with a second call you couldn't pick up.
- Picking an emoji (a reaction, or in the message box) works on the first click, also from
  search results; it sometimes took two or three.
- After editing a message with ↑, leaving the chat and coming back no longer opens the
  message for editing again.

### Security
- A content security policy: only Trixcomm's own code can run in its windows.
- DOMPurify, which cleans formatted messages before they're shown, updated to fix known
  ways around it.

## 1.9.2 (2026-11-30)

### New
- **Even out my voice** (Settings → Audio & video, on by default): your voice reaches the others at
  about the same level whether you speak softly, loudly or away from the microphone. It only
  adapts while you speak, so it never turns room noise up.
- **Even out other people's voices** (Settings → Audio & video → Speaker, on by default): in Talk
  group calls each person is brought to about the same loudness before it plays, so you don't
  have to strain for the quiet one or turn down for the loud one.
- **Desk phone:** new screens on the Yealink MP45. A call you start in Trixcomm shows *Calling…*
  on the phone, and its lights can put on a show while a call rings: choose Blink, Chase, Bounce,
  Sparkle or Alternate, or make your own pattern (Settings → *External devices*; *Show* plays it).
  To get them, press *Update* under *Trixcomm's screens on the phone* (the phone restarts).

### Changed
- **Noise suppression** now offers Off and Standard. High made voices quieter and choppier and
  still let typing through, so it's switched off for now; if you had High you get Standard.

### Fixed
- The desk phone's microphone reaches the other side again.
- A Matrix call with the camera background on no longer slows down the rest of the app as much.
- The chat wallpaper no longer jumps when the pinned-messages bar appears.

## 1.9.1 (2026-11-30)

### New
- **Microphone boost** (Settings → Audio & video, and in a call's settings menu): makes a soft
  microphone louder in calls, from 50% to 800%, without distorting. Handy for a desk phone's
  handset or a quiet headset. *Test microphone* now shows the level others get, after noise
  suppression and the boost.

### Fixed
- **Desk phone with two calls:** a second call that comes in while you're in one rings in the app,
  and declining it no longer ends the first call on the phone. Hanging up on the phone ends only
  the call it shows (then a waiting call rings on it), and Mute and keys reach only that call.
- **Matrix calls without a TURN server:** when the homeserver offers no relay, calls now use STUN
  (as Element does), so two people behind home routers can still reach each other.
- **Two columns of faces** beside a shared screen no longer overlap when the strip is made wider.
- **A wide camera in a narrow tile** is shown whole instead of cutting off the sides (and a face
  that isn't in the middle).
- Talk: asking for someone who isn't sending video yet is no longer logged as an error.

## 1.9.0 (2026-11-29)

### New
- **High contrast** (Settings → General → Contrast): a light and a dark theme with black or white
  text, no faint grey, clear borders around messages, fields and menus, and a stronger accent.
  *System* (the default) follows the computer: macOS "Increase contrast"; Windows contrast themes
  keep selected and active things framed in the system's colours. The small grey text (times,
  hints) is darker in the normal themes too, so it's easier to read.
- **Bigger text, less motion, a visible focus:** an *Extra large* text size; *Motion: Less*
  (Settings → General; *System* follows the computer's "reduce motion") for no animations; and a
  clear frame around whatever has the keyboard focus.
- **Keyboard and screen readers:** F6 and Shift+F6 go between the parts of the window (the rail,
  the list, the conversation, the message box). In the conversation ↑ and ↓ go from message to
  message (Home and End: the oldest and newest shown; Escape: back to the message box); a message
  reached this way shows its actions, which Tab then reaches. Dialogs take the focus when they
  open, keep Tab inside and give it back when they close, and screen readers announce them by
  their title. Chat rows, photos in messages, a voice message's position (arrow keys: 5 seconds),
  ticks in the file picker, editable room details and teams in Browse now work with Enter, Space
  or the arrow keys; Delete removes the selected item in Activity. A new message in the chat
  you're in is read out by screen readers (once, not the history).
- **Settings, tidied up:** General, Notifications, Audio & video and Privacy now look alike:
  grouped, each setting's name (with its explanation under it) on the left and its control on the
  right, every dropdown the same width, switches for what's on or off.
- **A desk phone for calls** (Settings → *External devices*): the Yealink MP45. *Scan* finds it,
  *Use for calls* and it's picked up whenever it's plugged in. Matrix and Talk calls ring on it with
  the caller's name; pick up with the handset or the Speaker key, hang up, Mute stays in step both
  ways, and keys during a call go into it as tones. Call someone from the phone itself: your
  contacts with a phone number and your 1:1 chats are on it (with their pictures; chats get a
  number of their own, *1… on Nextcloud Talk and *2… on Matrix), and a number
  that isn't is looked up in an account's address book (a default account, or prefixes per
  account). Its screen brightness and timeouts, ringtone (Trixcomm's own, or one of the phone's)
  and ring volume, and the Teams key (brings Trixcomm to the front) are set from Trixcomm, which
  also installs its own screens on the phone. Quit Microsoft Teams and Yealink USB Connect first.
- **Chat wallpaper** (Settings → General): a pattern (dots, squares, waves, chat bubbles) or your
  own picture behind the messages of the open chat. Your picture fills the space or repeats, under
  a layer of the theme's colour (*Fade*) so the messages stay readable, in light and dark alike.
  Kept on this computer; high contrast shows none.
- **Others' video in the size that fits** (Talk calls with the video server): each person's video
  comes in the size of their tile (full, half or a quarter), and none for people not on screen
  (another page of a big call, the minimised call); with the window hidden, everyone small. Saves
  data and computer power in big calls. Smaller sizes need a sender that offers them (Talk's web
  app does, and now Trixcomm too). Settings → Audio & video and the call's ⚙ menu: *Others' video*
  Automatic, Always the best, Data saver or Off (sound only).
- **Your camera in three sizes** (Talk calls with the video server): full, half and a quarter, as
  Talk's web app sends it, so people with a small tile or a slow connection get a smaller one.
  Settings → Audio & video can turn it off.
- **What a chat is about, under its name:** the chat's header shows its description (Talk) or
  topic (Matrix) on one line under the name, as Talk and Element do; hover for all of it, click
  for the chat's details. 1:1 chats keep showing the other person's status there.
- **Microsoft Store (Windows), being set up:** every build now also makes a Store package (MSIX)
  of the same program. Copies from the Store are signed by Microsoft (no security warning when
  installing) and updated by the Store; Settings → About says so, and starting with Windows is
  switched in Windows' Settings → Apps → Startup. Until the listing is live, keep using the
  installer from the release. A privacy policy (PRIVACY.md) for the listing.

### Fixed
- More: apps with an icon of their own (ones your Nextcloud's admin added) showed a question
  mark, as those icons are only there for signed-in users. The app now fetches them signed in,
  as the web does; an icon that still can't be loaded shows the app's first letter. App icons on
  Nextcloud notifications in Activity load the same way.
- The messages jumped up and down a little when "… is typing" came and went: its line now keeps
  its place.
- After a ringtone or meeting reminder sound, the audio stayed switched on until the app quit
  (keeping the sound hardware awake for nothing); it pauses when nothing plays.

## 1.8.2 (2026-11-26)

### Fixed
- Chats could be missing after starting the app (Matrix rooms, also from their team in the Teams
  view) until the window was reloaded: the clean-up of chats saved from last time used a list
  that was already out of date when a room came in just then, and dropped it again.

## 1.8.1 (2026-11-26)

1.8.0 was tagged but never released; this is it, with one more fix.

### New
- **Drafts:** a message you're typing stays in the box when you go to another chat, and is there
  again when you come back (also after a restart, and in threads). Chats you left with a draft
  show *Draft:* and its text in the list. Drafts are kept encrypted on this computer, like the
  chat list.
- **A wider thread:** drag the thread pane's left edge to make it wider (or narrower again); it
  keeps that width. Double-click the edge for the standard width.
- **Zoom into a shared screen** (Talk and Matrix calls): pinch, or ⌘ + scroll (Ctrl + scroll on
  Windows and Linux), zooms in where you point; drag (or scroll) to look around, double-click to
  zoom in there or back to fit. − / + / Fit show when you hover the screen. Zoom shows as much
  detail as the sharer sends; a new share starts at fit.
- **Quick edit:** pressed Enter and spotted a typo? Arrow Up in the empty message box within 10
  seconds opens what you just sent for editing, with the cursor at the end; Enter saves, Escape
  cancels, and you're back in the message box. Works in threads too.
- **Talk calls: since when, and a break hint:** the call's header shows when the call started
  (*since 14:20*), and its timer counts from then, also when others were in it before you joined
  (Talk 17 and later; older servers: since you joined). After every full hour of the call a small
  hint suggests a short break (close it with ✕; it comes back after the next hour).
- **Noise suppression in calls** (Talk and Matrix): takes background noise out of your microphone
  before the others hear it. *Standard* (RNNoise) for steady noise such as a fan or hum, *High*
  (DeepFilterNet 3) also for keyboards, voices in the room and the street. Choose it in Settings →
  Audio & video (with *Hear yourself*: 5 seconds recorded and played back as the others would
  hear it), before joining, or during a call from the ⚙ menu. It all runs on your own computer;
  nothing is sent anywhere. Off unless you turn it on.
- **Links to chats:** type `#` and two letters of a chat's name in the message box; Tab (or a
  click) links that chat, shown as its name. Keep typing instead and it stays a #hashtag. Matrix
  sends a matrix.to link with the chat's name (Element shows it as a room pill; people who aren't
  in it are offered to join), Talk the conversation's link (Talk shows a card). Links to chats you
  know show as a pill with the chat's picture and name, also ones sent from other apps.
- **Call layout** (Talk calls): drag the edge of the strip of faces (beside or above a shared
  screen, under the speaker) to make the faces bigger or smaller; double-click it for the standard
  size. The layout menu has one or two rows of faces (columns beside a shared screen), so you
  scroll less through a big call. Both are remembered.
- **Record Talk calls:** on a Nextcloud with Talk's recording server, owners and moderators get a
  record button in the call's header: record video and sound, or only the sound, and stop again.
  Everyone in the call sees *Recording*; the recording lands in the Files of whoever started it.
  A recording that fails shows as such for those who can record. The button only shows where the
  server records calls.
- **Nextcloud notifications in Activity:** what your Nextcloud tells you besides the chats now
  shows in Activity, next to mentions and replies (and under its own *Nextcloud* filter): files
  shared with you, calendar invitations and reminders, Deck cards, announcements, a call recording
  that's ready, updates for admins. With the person's picture and the app's icon, and the server's
  own buttons (Accept, Decline, Share to chat, …), plus *Show in Files* when it's about one of your
  files (a call recording, a share). When a button makes Nextcloud remove the notification (Talk's
  *Share to chat* does), it stays in Activity greyed, with ✓ and what you did, until you take it
  out. A click opens it (a Talk link or one of your own
  files right in the app); ✕ dismisses it in Nextcloud too, so the web and your phone agree. New
  ones also pop up as a system notification (not during Do not disturb).
- **Contacts** in the rail (Nextcloud): the people in your Nextcloud address books, and anyone on
  your Nextcloud by searching. Pick someone for their card: *Chat* and *Call* open (or start) the
  Talk chat with them when they have an account on that Nextcloud (from the card's cloud id or
  email address), *Chat on Matrix* for a Matrix id on the card; email addresses open your mail app,
  phone numbers your computer's phone app (an iPhone through the Mac, Phone Link on Windows). The
  search goes through names, work, addresses and numbers. *Teams* lists your Nextcloud Teams: what's
  shared with a team (its Talk conversation and folders open right in the app, Deck boards and the
  rest in the browser; Nextcloud 29 and later) and its members (a click shows their card, with Chat
  and Call).
- **More** in the rail (Nextcloud): lists the apps your Nextcloud offers you (Office, Photos,
  Music, Deck, whatever it has), with their icons; one click opens it in your browser. Talk,
  Files, Notes, Calendar and Contacts are left out (they're in the app). With several Nextcloud
  accounts, each has its own part.
- **Time format setting** (Settings → Time format): System, 24-hour (14:20) or 12-hour
  (2:20 PM), whatever the app's language. System goes by your computer's language and region, so
  English on a European Mac now shows 14:20 instead of 2:20 PM.

### Fixed
- Matrix teams: rooms you're in could be missing from their team in the Teams view (and show as
  a plain room in Chat) until something about them changed, when the room loaded before its team,
  or when the room names the team as its own without the team listing it (Element shows those
  under the team too).
- The reply box in a thread used only half its width for text, next to its buttons. When the
  box is narrow (a thread, or a small window) the buttons now go on a row under the text, so the
  text gets the full width; the thread's box also sits closer to the edges.
- Uploading to Files said "Uploading 0 of 1" while the first file went up, with no progress. It
  now shows the file's name, which one of how many, and a progress bar; and it carries on (and
  shows again) when you go elsewhere in the app and come back.
- After signing out of a Matrix account, the app kept asking its server every minute whether
  your 1:1 contacts were online (with the revoked session, so each try failed) until it was
  restarted.
- Call times from an hour on read 1:30:23 instead of 90:23 (calls, voice messages, the calls
  list).
- Talk calls that ask everyone to agree to being recorded (a setting of the server or the
  conversation, Talk 18 and later) couldn't be joined. The pre-join screen now has a box to tick
  for that, and says when a call is already being recorded.
- Talk calls showed initials instead of people's pictures, and an empty circle for yourself;
  your own and everyone's profile picture now show when the camera is off.

## 1.7.0 (2026-11-24)

### New
- **Find a time** in New meeting (and Edit): as soon as you add people, everyone's free and busy
  times for the meeting's day show under People, you included, with the chosen time framed.
  Click a free spot to move the meeting there, or ‹ › to another day. A dot on each person says
  whether they're free at the chosen time (busy, tentative, outside their working hours, or
  unknown). *Suggest a time* lists the next times in the coming week when everyone is free,
  within working hours (8:00–18:00 on weekdays); one click picks one. Nextcloud answers this
  itself, across all of someone's calendars, without showing what their meetings are; it works
  for people on the same Nextcloud (email guests show as unknown).
- **Files** in the rail (Nextcloud): your folders, files changed in the last month, and a search
  through all your files. Drop files on it to upload them to the folder you're in (or use
  Upload; nothing is overwritten, a name that's taken gets "(2)"), make a folder. Open a file in
  Nextcloud (documents in Nextcloud Office) or on this computer, download it, copy a view-only
  link, send it to any chat (in a Talk chat on the same Nextcloud it's shared as a file,
  elsewhere as a link), rename it (in place), move it to another folder, or delete it (it goes
  to Deleted files in Nextcloud). Pictures and videos open in a **gallery** in the app: ‹ › or
  the arrow keys go through the other pictures and videos of the folder (or of Recent, or the
  search results), with Download, Open on this computer and Open in Nextcloud at the top.
- **Back and forward in Files** with the mouse's back and forward buttons, ⌘[ and ⌘] (Alt+← and
  Alt+→ on Windows and Linux) or the ‹ › buttons at the top: to the previous folder, Recent or
  search. In the gallery, back closes it first.
- **Show in Files:** a file in a Talk chat has *Show in Files* in its menu (right-click), which
  opens Files at its folder with the file highlighted. Clicking a link to one of your own
  Nextcloud files in any chat (a file link, or a share link you made) does the same instead of
  opening the browser; links to anything else still open in the browser.
- **An account whose server can't be reached stays in the app:** its chats stay in the list as
  they were last time, instead of disappearing (and they aren't dropped from the list saved for
  the next start either). It shows as *Offline* in the organizations menu and in Settings →
  Accounts, and a line above the chat list says so, with **Reconnect** to try again at once (it
  also retries by itself every few seconds); in its chats, the same line replaces the history
  that can't load. Once the server answers, everything catches up and chats that were really
  removed go. For Nextcloud: a maintenance or login page no longer counts as "no conversations",
  a server that doesn't answer at all (VPN off) is noticed after 15 seconds instead of hanging,
  errors say what went wrong (refused, unknown host, timed out) instead of only "error
  sending request", and a Nextcloud with Files but without Talk isn't offline: it has no chats,
  and is asked whether it has Talk every 10 minutes instead of failing every 5 seconds.
- **The minimised call can be moved:** drag it to another corner of the window; it stays there
  for the next call. In its corner it keeps clear of the message box, so Send stays clickable.
- **New meetings in your account's time zone:** a meeting made in Trixcomm is saved in the
  calendar's time zone as your Nextcloud account has it (or the one of your working hours), not
  in UTC, so Nextcloud and other calendar apps show and edit it in the right zone. When that zone
  differs from your computer's, the dialog says so; the times you pick are your computer's.
- **Camera quality** (Settings → Audio & video, and in a Talk call's ⚙︎ menu and before
  joining): *Automatic* sends your camera the way Talk's own app does, in full quality (up to 1080p) while you speak and in
  calls with fewer than 20 cameras, lower in very big calls, and HD at most with a background
  effect. Or pick High (1080p), HD (720p), Standard (480p) or Low (360p, saves data). Before,
  calls used the camera's default, usually 640×480, so others saw you softer than Talk users.
  In a Talk call a change applies at once.

### Fixed
- Calendar: inviting someone by typing their address and clicking *Invite …* added them and
  removed them again straight away, so the meeting was saved without them. An address you typed
  but didn't add yet now counts when you click Send.
- The minimised call covered the Send button.
- A message you send with formatting (a code block, a list, bold) shows formatted right away,
  instead of as raw Markdown until the server's copy arrived.
- Chats stay scrolled to the bottom while you're there: a reaction, a big emoji, the sent tick
  or a picture loading at the end no longer ends up cut off below the edge (nor when the typing
  line appears or the message box grows). A thread opens at its newest reply and follows new
  ones the same way. Scrolled up to read, nothing moves.
- A chat opened at a mention from Activity (or a search result or link) jumped back to that
  message every time you came back to it. It's jumped to once now; later the chat opens at the
  newest message.
- A picture that's gone from the server (a 404) shows as *Picture not available* instead of a
  broken image, and isn't fetched again on every redraw (which filled the log with errors).
- Search on macOS: clicking a result closed the results without opening the message. It opens
  now (in its chat, or as a preview when it's further back than the chat has loaded).

## 1.6.0 (2026-11-23)

### New
- **New name: Trixcomm** (it was ms_trix). Your accounts, settings, search index and encryption
  keys carry over. Installing 1.6 adds Trixcomm next to the old app: on macOS delete
  ms_trix.app from Applications, on Windows uninstall ms_trix, on Linux remove the old package.
- **Copy link to this chat** (chat header ⋯): a matrix.to link for Matrix (the room's address if
  it has one), the conversation link for Talk, the topic's page for ntfy.
- **Translate a message** (message ⋯ → Translate) through your own Nextcloud, when it has a
  translation provider (its translation API, or Task Processing on Nextcloud 30 and later). Works
  for Matrix messages too, through your Nextcloud account. Into the app's language; the
  translation shows under the message.
- **Out of office** (Nextcloud 28 and later): a Talk user's profile card shows that they're away,
  until when, their message and who to ask instead.
- **In a meeting:** while a meeting in your Nextcloud calendar runs, your Matrix accounts show you
  as busy, "In a meeting until 15:00" (only while you're available; Settings → General → Status
  to turn it off). Nextcloud does this itself for Talk.
- **Talk sessions:** Settings → Accounts has a button to Nextcloud's Security settings, where your
  devices and app passwords are listed and can be revoked (Nextcloud has no API for that list).
- **Updates by themselves:** when a new version is out, a bar under the title says so, with
  What's new and *Restart to update* (not during a call). Settings → About shows the version, has
  *Check for updates* and a switch for checking automatically (at start and every six hours, on
  by default). Only updates signed with Trixcomm's own key are installed, so after this version
  nobody needs macOS's quarantine command or Windows' "Run anyway" again. Works for every
  installer: the macOS app, Windows setup and MSI, Linux AppImage and .deb (asks for your
  password).

### Fixed
- **Talk calls without a camera:** people on Talk saw you muted and never speaking, and you
  couldn't hear people who had no video. Trixcomm now tells everyone about its microphone,
  camera, speaking and name the way Talk's own apps do (and reads theirs), and plays each
  person's sound in a player of its own, whatever their tile shows. On macOS call sound follows
  the Mac's sound output.
- Your speaking ring didn't show in speaker view (your tile is the small one there).
- A problem drawing the call screen no longer ends the call: the screen shows the error and the
  call carries on.
- The call screen's dropdowns and menus were light in the light theme; they're dark like the
  call screen now.
- A meeting with many people: the list showed everyone crammed together. It now says how many
  answered what, lists everyone on a line of their own and scrolls.

### Other
- No more references to one organisation in the docs, the demo data and the tests: Trixcomm is
  for anyone on Matrix and Nextcloud Talk. The phishing check's list of well-known sites is
  general now; your own accounts' domains are still added to it.

## 1.5.1 (2026-11-23)

### Fixed
- In a Talk call, people using Talk in their browser saw you but didn't hear you. Talk's web app
  keeps a participant silent until told their microphone is on; Trixcomm now tells everyone who
  joins, as Talk's own apps do (it also shows your camera as off when it is).

## 1.5 (2026-11-22)

### New
- **Share several Nextcloud files at once:** tick files and folders in the Nextcloud picker (also
  from different folders) and share them together; a folder is shared as a whole.
- **Colours in code blocks:** a block written as ```yaml (or json, bash, python, rust, sql, …:
  all of highlight.js's roughly 190 languages) shows in that language's colours, in Matrix and
  Talk messages and in the notes preview. Rarely used languages load the first time they appear.
- **Tables:** the format bar's Table button picks a size on a grid and inserts an empty table.
- **Pictures sent together** show as one message with a small grid (Matrix and Talk send each
  picture separately); deleting it deletes all of them.
- **Talk threads** (Talk 22 and later): replies in a thread show in the thread pane instead of
  the chat, replying there stays in the thread, and the Threads list works for Talk chats.
- **Pinned messages** (Matrix, and Talk 23 and later): pin or unpin from a message's ⋯ menu. The
  latest pinned shows under the chat header (a click goes to it and on to the next), with
  "All pinned" for the list. Pins are for everyone in the chat: in Matrix they sync to Element and
  Element X.
- **Dates in messages** (2026-12-09, 9-12-2026, "9 december", "December 9", with a time too) get a
  dotted underline: hover for the weekday and how far away it is, click for that month with the
  day marked, what's in your calendar then, and Open in calendar / Add to calendar (day and time
  filled in, the message in its details). A weekday that doesn't fit ("Thursday 9 December" on a
  Wednesday) gets a wavy line, and the composer says so before you send.
- **Activity:** Clear empties the feed (with Undo), and ✕ on an item removes just that one. Only on
  this computer; new activity still shows up.
- **Notes:** search looks in the text of your notes too (with the same search syntax as messages),
  showing the line that matched; the format bar has the Table button.
- **Talk messages show their formatting** (tables, bold, lists, code), as in Talk itself.
- **Silent calls:** start a Talk call silently (▾ next to the call buttons), so nobody is rung.
  Calls others start silently don't ring you either, unless you turn on "Ring for silent calls
  too" (Settings → Notifications), the Teams way where nothing is silent.

### Fixed
- Starting the first call after a restart or sleep showed nothing for seconds: the call screen now
  says "Starting the call…" at once, then "Starting your camera and microphone…" until they're on,
  and the camera system is warmed up after the app starts (first camera start ~3.5 s → under 1 s).
- A wide picture made its bubble stretch across the chat; bubbles now fit their picture.
- Home and End typed a box in text fields on macOS: they move to the start or end of the line now
  (with ⌘ of the whole text, with Shift selecting).
- Talk calls: someone whose app sends sound and picture separately could be seen but not heard.
  The log now also notes, a few seconds in, how much sound goes each way.
- Web links inside formatted messages (with bold, a list, …) weren't clickable.
- After the computer was locked or asleep, messages took a while to come in (up to a minute):
  the app now reconnects every account as soon as the computer wakes, and on macOS it isn't
  napped while the screen is locked, so messages keep coming in meanwhile.
- Speaker layout jumped from person to person in quick back-and-forth: someone now takes the big
  picture after talking for a moment (1.5 s) and keeps it at least 3 s unless they stop; short
  sounds don't move it, and a change fades in.
- Talk calls in group chats rang only as a quiet pop-up; they ring now too (muted conversations
  stay quiet), and on an incoming call the Dock icon bounces (the taskbar button flashes on
  Windows) so it's noticed with another app in front.
- Replying with a file (a GIF, a picture): the reply was lost on sending; the file now goes as
  the reply (Matrix; on Talk where the server supports it).

### Other
- Downloads from GitHub: one per installer (macOS .dmg; Windows setup or .msi; Linux .deb or
  AppImage) instead of the app twice in one zip, so they're about half the size; kept 30 days.
  The README explains installing on each system (macOS quarantine, Windows SmartScreen).

## 1.4 (2026-11-19)

### Fixed
- The buttons in someone's profile card no longer break over two lines ("Copy user ID").
- The calendar (and meeting reminders) only cover Nextcloud accounts with the Calendar app; a
  Nextcloud without it no longer offers its calendar for new meetings, which then failed.
- A meeting invitation's answers (Accept, Maybe, Decline) stay together on one line.
- Pictures shared in Nextcloud Talk showed as a question mark instead of the picture.
- Settings → Audio & video: the camera list showed only "Device 1" (which did nothing) until the
  camera was tested. Clicking a list now asks for access and shows the real devices, and your
  saved camera shows by name meanwhile.
- Calls start faster with a camera background: the person detection loads as the call opens.
- The format bar's buttons no longer break over two lines and its help text stays on one line
  (shortened with … when there's no room), also in the narrow thread reply box.
- Pictures and files can be pasted, attached or dropped (on the open thread) in a thread's reply
  box too; they go into the thread.
- Verifying someone by emoji could stay at "Waiting for … to accept" until it timed out: the
  room the verification runs in is now followed closely, so the other side's answers aren't
  cut short by sliding sync.

## 1.3 (2026-11-19)

### New
- **Notifications on your phone (ntfy):** Settings → Notifications can also send notifications
  to an ntfy topic, for the ntfy app on your phone: only while you're away from the computer, or
  always, and never during do not disturb. By default just who and where ("New message"); the
  message text only if you turn that on. Works with ntfy.sh or your own server (access token
  kept in the keychain).
- **Watch ntfy topics:** add ntfy as an account (Add account → ntfy) to follow topics from
  ntfy.sh or your own server, for backups, servers or your own scripts. Each topic is a chat with
  notifications (urgent ones even with "mentions only"); writing in it publishes to the topic.
  Add more topics with New room; leave the chat to stop watching.
- **Notes:** your Nextcloud Notes in the app (Notes in the left rail, when your Nextcloud has the
  Notes app): by category, favourites first, searchable; write in Markdown with a preview, saved
  as you type, with a format bar (⌘B / ⌘I); categories can be filtered, made, renamed and
  removed. If a note was changed elsewhere meanwhile, you choose which version to keep.
- **Talk links open here:** a link to a Talk conversation on your own Nextcloud opens it in the
  app (joining it first if needed); a call going on there opens its pre-join screen.
- **Hide your own video** in a call, only on your own screen (layout menu, or ✕ on your tile).
- **Advanced search:** "exact phrases" in quotes, wildcards within a word (*part*, part*, *ing)
  and an Aa switch to match capitals, in the main search and in a chat's search.

## 1.2 (2026-11-19)

### New
- **Do not disturb** (account menu): no notifications or sounds for 30 minutes, 1 or 2 hours,
  the rest of the day, until a time you choose, or until you turn it off. Calls and meeting
  reminders still show, silently. You show as busy, with when it ends as your status.
- **#hashtags:** tags in messages are highlighted; click one to see every message with that tag,
  in this chat or in all chats. Searching for "#tag" finds only that tag.
- **Link previews:** a card with the page's title, description and picture under messages with
  a link. This app fetches them itself, so your server never sees links from encrypted chats;
  turn them off in Settings → Privacy.
- **Phishing check:** links whose text shows another address than where they go, look-alike
  letters, names that imitate your own or well-known domains (paypal-login.com, paypa1.com), and
  address tricks are marked with ⚠ and ask before they open. The preview also shows where a short
  link really leads. All checked on this computer.
- **Repeating meetings:** every day, every weekday, every week on the days you pick, every two
  weeks, every month (on a date or e.g. the third Tuesday) or every year, ending never, on a
  date or after a number of times. They keep their local time when summer time starts or ends.
- **Send later:** 🕓 next to Send schedules a message for later today, tomorrow morning, Monday
  morning or a time you choose. This app sends it, so leave it running; if it's closed then, the
  message goes out when you next open it. Waiting messages show at the bottom of the chat, where
  you can send them now, edit or delete them.

## 1.1 (2026-11-18)

### New
- **Moving backgrounds** for your camera in calls: leaves in the wind, drifting clouds, fireflies
  and misty mountains (drawn by the app), or your own video (MP4, MOV, WebM) or GIF up to 60 MB.
- **Change devices during a call:** the ⚙ menu switches microphone, speaker and camera without
  rejoining. Devices picked before joining are remembered for the next call, and joining a
  running call starts with your camera on or off as you last had it.
- **Messages show at once:** ⏱ while sending, ✓ when the server has it, ✓✓ when someone has read
  it. A message that couldn't be sent offers Try again or Delete. Message status (right-click on
  your message) shows who has read it in a group chat.
- **Teams and channels:** create a team, and add channels to it that team members (or anyone)
  can join.
- **Threads list:** all threads in a room, or only the ones you're part of.
- **Invisible crypto (Matrix):** room keys only go to devices their owner has verified; a warning
  above the chat when someone's identity changes; a clear message when your device needs
  verifying before you can send.
- **Spelling suggestions on macOS:** press Tab to accept one, Esc to dismiss it. Follows the
  language you type in.
- **Send with Enter or ⌘ Enter:** a setting, which also applies with the format bar open.

### Fixed
- No sound in a call that runs in its own window, or after switching to a Bluetooth headset.
- A call moved out of the app a second time came out too large for its window.
- The microphone and camera chosen before joining were forgotten; choices made in a call could
  be overwritten by the app.
- "Join now" pressed before the preview was ready joined without the camera; switching devices
  quickly before joining could fail with "NotAllowedError".
- "Loading older messages…" flickering in a group chat.
- Messages that couldn't be decrypted now really ask your key backup again.

### Other
- macOS builds are for Apple Silicon only.

## 1.0 (2026-11-18)

- Nextcloud Talk next to Matrix: chat, room settings, Meet now, forwarding between the two.
- Talk group calls: layouts, screen sharing with drawing, camera backgrounds, calls in their own
  window without rejoining; Matrix 1:1 calls.
- Nextcloud calendar with recurring meetings, meeting reminders and ringtones.
- Encrypted search through your full history, and the Shared tab; Matrix sliding sync.
- Settings (About, notifications, audio output), in English and Dutch.
- Licensed GPL-3.0-or-later.
