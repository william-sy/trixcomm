# Yealink MP45 – Interface Specification (Trixcomm layer)

Version 0.2 · 2026-11-29 (0.2: custom UI `callui` – LEDs, backlight, dialing, contacts) · Status markers: **[verified]** tested on the device, **[derived]** read from
firmware/logs but not exercised yet, **[proposed]** our own contract, not yet implemented.

This document describes how *any* program can drive a Yealink MP45 (USB VID `0x6993`, PID `0xB088`,
firmware 167.410.0.20) without Microsoft Teams. Background, raw findings and history: `MP45_NOTES.md`.

---

## 1. Architecture

```
            ┌──────────────────────────── PC ─────────────────────────────┐
            │  Your program (e.g. Trixcomm)                                │
            │    uses: Layer A (USB HID)  +  Layer C (JSON contract)       │
            └───────────────┬──────────────────────────────────────────────┘
                            │ USB: HID interface 3 (+ USB Audio for sound)
┌───────────────────────────┴──────────── MP45 (Linux 5.4, ARMv7, musl) ────────────┐
│ usbserver ──── Layer A protocols (telephony 0x02, display 0x13–0x16, RC8 0xC8)     │
│     │ msgkit (libusbservice.so)                                                    │
│ UI process:  dskphone (stock)   –or–   your own UI  (Layer D)                      │
│     │ msgkit (libipvpservice.so)          │ evdev / framebuffer                     │
│ ipvpserver + ipvpdevice (audio DSP, routing)   /dev/input/event0,1   /dev/fb0       │
│                                                                                    │
│ Layer B "semi-firmware": /config/simulator.sh boot hook + /config/custom overlays  │
└────────────────────────────────────────────────────────────────────────────────────┘
```

| Layer | Who implements it | Purpose |
|---|---|---|
| **A** USB HID protocols | Yealink firmware (stock) | Call control, display, events, management channel |
| **B** Semi-firmware | Us (files in `/config`) | Boot hook, file overlays, custom menus, branding |
| **C** JSON contract | Us | Stable, program-independent description of branding, directory, events, commands |
| **D** On-phone UI API | Yealink libraries | For a custom UI that replaces `dskphone` |

A host program normally only needs **A + C**. Layer B is installed once (by the host program).

---

## 2. Layer A – USB HID protocols

### 2.1 Device and collections

Interface 3 exposes several HID top-level collections; open them by **usage page**:

| Usage page | Direction / reports | Use |
|---|---|---|
| `0x000B` Telephony | in/out `0x02` | Call state LEDs, hook, mute, keypad |
| `0x000C` Consumer | in `0x01` | Volume up/down |
| `0xFF99` (#1, writable) | out `0x13 0x14 0x15 0x16` (18-byte writes) | Skype-for-Business display protocol |
| `0xFF99` (#2, readable) | in `0x9B` | Teams button |
| `0xFF00` | in/out `0xC8` (1024 bytes) | RC8 management channel |

Sound is plain USB Audio Class (mic + speaker) on interfaces 0–2.

### 2.2 Call state – report `0x02` out **[verified]**

One byte after the report ID. Send as a **control SET_REPORT** (Windows: `HidD_SetOutputReport`);
the interrupt pipe was unreliable on Windows.

| Value | Meaning |
|---|---|
| `0x00` | idle / call ended |
| `0x04` | ringing (incoming) |
| `0x01` | active call |
| `0x03` | active + muted |
| `0x08` | hold (**without** `0x01`; `0x09` is ignored) |

### 2.3 Display – reports `0x13–0x16` on `0xFF99` **[verified]**

All writes are 18 bytes (report ID + 17).

| Report | Layout | Meaning |
|---|---|---|
| `0x13` | byte1 bits 3–6 = screen | 0 no-change, 1 idle, 2 ready, 3 outgoing, 4 incoming, 5 active, 6 hold, 7 ended |
| `0x14` | byte1 = field | 1 user name, 6 party name (both shown); 2–5, 7–10 accepted but not shown |
| `0x15` | byte1 bit7 = last chunk, bytes 2–17 = 8 × UTF-16LE chars | text for the selected field, chunked |
| `0x16` | byte1 low nibble = presence | 1 online, 2 idle, 3 busy, 4 busy-idle, 5 away, 6 DND, 7 offline, 8 online-idle |

Rules: send the party name **after** the incoming screen; end a call with `ended (7)` then `idle (1)`.

### 2.4 Events – phone → host **[verified]**

| Source | Data | Event |
|---|---|---|
| `0x02` in, bit0 | 1/0 | hook switch (off-hook / on-hook) |
| `0x02` in, bit2 | press | mute button (toggle) |
| `0x02` in, bits 7–10 | keypad value (digit+1, `*`=11, `#`=12, 0=release) | **dialled number**, sent as a burst when the call is placed |
| `0x9B` in, byte1 bit0 | 1/0 | Teams button down/up |
| `0x01` in, byte1 bit0/bit1 | press | volume up / down |

### 2.5 RC8 management channel – report `0xC8` on `0xFF00` **[verified]**

Frame (1024 bytes, report ID first):

```
C8 | flag | len:u16 | cmd:u8 | 02 | txn:u16 | payload_len:u32 | p1:u32 | p2:u32 | payload…
flag = 0x10 | 0x01 (first fragment) | 0x02 (last fragment)   (single packet = 0x13)
fragment body = 1020 bytes; len of fragment i = body bytes sent so far + 4·i
all integers little-endian; replies echo cmd and txn; flag 0x3B = device notification (ignore)
```

| cmd | Request | Reply |
|---|---|---|
| `0x16` | shell command (root) as NUL-terminated string | none |
| `0x06` / `0x07` | config get / set: key (32-byte field) + value | key + value |
| `0x35` / `0x36` | same with 128-byte key field (any key length) | key + value |
| `0x01` | open: p1 = path length, p2 = mode, payload = path (256 bytes) | p1 = handle |
| `0x03` | seek to 0 (p1 = handle, 8-byte payload) | – |
| `0x04` | read: p1 = handle, p2 = bytes wanted (≤ 1000), 2 KB payload buffer | p2 = bytes read, payload |
| `0x05` | write: p1 = handle, p2 = length, payload = data (≤ 2 KB) | ack |
| `0x02` | close (p1 = handle) | ack |

Gotchas: an existing file is **not overwritten** by open/write → delete it first (shell `rm -f`);
shell commands starting with `date -s ` are intercepted by usbserver → wrap in `( … )`.

Useful settings (via `0x06/07`, long keys via `0x35/36`): see `MP45_NOTES.md` §5. Clock:
`(date -s 'YYYY-MM-DD HH:MM:SS')` (the phone has no RTC battery – set on every connect).

---

## 3. Layer B – Semi-firmware contract

### 3.1 Boot hook **[verified]**

`/boot/script/phone.sh` runs `/config/simulator.sh` **instead of** the normal startup if it exists.
Our hook:

1. If `/config/custom/disable` is absent and `/config/custom/pre.sh` is executable: run it
   (background, max 3 s, never fatal, log `/tmp/custom.log`).
2. If `/config/custom/no_ui_once` exists: delete it and start everything **except** the stock UI (test mode).
3. Otherwise start the original Yealink startup unchanged.

### 3.2 Filesystem contract **[verified]**

| Path on phone | Meaning |
|---|---|
| `/config/simulator.sh` | boot hook (exact content defined by the host library) |
| `/config/custom/pre.sh` | applies overlays at boot |
| `/config/custom/root/<abs path>` | every file here is bind-mounted over `/<abs path>` at boot |
| `/config/custom/disable` | flag: skip all customizations |
| `/config/custom/no_ui_once` | flag: one boot without stock UI |
| `/data/userdata/screensaver/*.jpg` | screensaver slideshow (480×800 JPEG) |
| `/config/custom/VERSION` | **[proposed]** installed layer version, for upgrades |

Uninstall = delete `/config/simulator.sh` and `/config/custom`, reboot.

### 3.3 Custom menus inside the stock UI **[verified]**

Menu pages are XML (`/phone/resource/menu/*.xml`). Because new files cannot be added by a single
file overlay, the host copies the menu folder, adds/edits pages, and bind-mounts the folder.

- Launcher: page `mainmenu` (opened by the idle side-panel settings button) becomes the Trixcomm hub.
- Selection signal: every contact is a link `openpage(tc-<code>)`; the UI logs
  `[CSettingUIManager::GetDialog] pageId[tc-<code>]`, which the host (or an on-phone helper) watches.
- Changes require a UI restart (`killall dskphone`, respawns in ~15 s) or a reboot.

### 3.4 Custom UI (`callui`) files **[verified]**

The custom on-phone UI (replaces `dskphone`, see §5) is configured with plain files the host uploads
over RC8. All persistent; Rust: `yealink_mp45::callui`, Python: `set_screen / set_contacts / set_contact_photo`.

| Path | Format | Picked up |
|---|---|---|
| `/config/custom/callui.conf` | lines `level=30`, `dim_level=5`, `dim=30`, `off=60` (idle seconds, 0 = never; backlight 0–100), `ringtone=Ring3.wav`, `ring_volume=5` (0–15), `teams_key=both\|pc\|contacts` (PC event and/or phone Contacts), `ring_lights=blink\|chase\|bounce\|sparkle\|alternate\|off\|custom`, `ring_pattern=S:120,HM:200,-:300` (P S H M T, A all, - none), `lights_demo=<n>` (changing n plays 6 s). Update by merging keys | ~2 s (re-read, applied on change) |
| `/config/custom/ringtones/<name>.wav` | PCM WAV **16 kHz, 16-bit, mono** (= stock format); `ringtone=` looks here first, then stock `Ring1–5.wav` | when selected |
| `/config/custom/contacts.txt` | UTF-8, `name<TAB>number` per line, order kept, `#` comment | when Contacts opens; also used for caller names |
| `/config/custom/photos/<number>.jpg\|png` | square image (~200×200) | next draw (fallback `/tmp/ui/photos`) |

### 3.4b Installing the custom UI **[verified]**

Package: `yealink-mp45/callui/dist` (prebuilt ARM binary, `run.sh`, logo, icons, `install_callui.py`,
`yealink_mp45.py`). `python install_callui.py [--status|--stock|--callui|--uninstall] [--no-reboot]`
(Windows/macOS/Linux, `pip install hidapi`). Rust: `Rc8::install_callui(dist, UiMode::Callui)`,
`set_ui_mode`, `uninstall_callui`, `callui_status`, `reboot`.

| Path / flag | Meaning |
|---|---|
| `/config/custom/callui/` | `callui`, `run.sh` (supervisor), `logo.png`, `icons/` |
| `/config/custom/stock_ui` | boot the stock UI even though callui is installed |
| boot hook | replaces `/boot/script/phoneapp.sh &` in `phone.sh` with `/config/custom/callui/run.sh &` |
| `run.sh` | restarts callui; 3 exits within 60 s each → `exec /boot/script/phoneapp.sh` (stock fallback) |
| `/tmp/callui.log`, `/tmp/hook_ran` | runtime logs (`CALLUI boot`); `CALLUI_VERBOSE=1` for debug logging |

### 3.5 Outgoing calls from the phone **[verified]**

Placing a call on the phone (keypad, dial pad, contact tap) makes usbserver send the **same reports as
stock dialing**: keypad burst (§2.4) then hook = off. **The host owns the call**:

1. on `number_dialed` + off-hook: send `0x01` (§2.2) and screen `outgoing (3)` (+ field 10 number,
   field 6 name) → phone shows "Calling…" (usbserver call state 2);
2. remote answers: screen `active (5)` → phone call state 3, timer starts;
3. phone goes on-hook → send `0x00`, `ended (7)`, `idle (1)`. Also send `0x00` if the call cannot be
   placed. **The phone cannot end an outgoing call the host never acknowledged** (usbserver keeps the line
   in state 1 until the host sends `0x00`; `callui` returns to idle after 3 s regardless).

---

## 4. Layer C – JSON contract **[proposed]**

A program-independent description that a host library compiles into Layer A/B operations. All files
are UTF-8 JSON. Codes are integers `1000 · account_index + contact_index` (account 1–999, contact 0–999).

### 4.1 `branding.json`

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "MP45 branding",
  "type": "object",
  "properties": {
    "texts":       { "type": "object", "additionalProperties": { "type": "string" },
                     "description": "English UI string → replacement, e.g. {\"PC Softphone\": \"Trixcomm\"}" },
    "idle_logo":   { "type": "object", "properties": { "light": {"type": "string"}, "dark": {"type": "string"} },
                     "description": "PNG paths, 440x280, replaces the idle illustration" },
    "device_icon": { "type": "string", "description": "PNG path, square; scaled to 60/48/40 px" },
    "launcher_icon": { "type": "string", "description": "PNG path, 48x48 side-panel button" },
    "screensaver": { "type": "array", "items": { "type": "string" }, "description": "JPEG paths, 480x800" }
  },
  "additionalProperties": false
}
```

### 4.2 `directory.json`

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "MP45 directory",
  "type": "object",
  "required": ["accounts"],
  "properties": {
    "accounts": {
      "type": "array", "maxItems": 999,
      "items": {
        "type": "object", "required": ["id", "name", "contacts"],
        "properties": {
          "id":   { "type": "integer", "minimum": 1, "maximum": 999 },
          "name": { "type": "string", "maxLength": 40 },
          "contacts": {
            "type": "array", "maxItems": 1000,
            "items": {
              "type": "object", "required": ["id", "name"],
              "properties": {
                "id":     { "type": "integer", "minimum": 0, "maximum": 999 },
                "name":   { "type": "string", "maxLength": 40 },
                "number": { "type": "string" },
                "favorite": { "type": "boolean" }
              }
            }
          }
        }
      }
    }
  }
}
```

The host compiles this into menu pages (`mainmenu` → `tc-acc<id>` → `tc-<code>`) and only restarts
the UI when the compiled result changed.

### 4.3 Events (phone → program), one JSON object per event

```json
{ "type": "hook",            "off_hook": true }
{ "type": "number_dialed",   "number": "0612345678" }
{ "type": "contact_selected","account": 2, "contact": 17, "code": 2017 }
{ "type": "mute_button" }
{ "type": "teams_button",    "down": true }
{ "type": "volume",          "direction": "up" }
```

### 4.4 Commands (program → phone)

```json
{ "cmd": "incoming_call", "name": "Alice · Matrix", "number": "+31…" }
{ "cmd": "call_state",    "state": "ringing|active|muted|hold|ended|idle" }
{ "cmd": "outgoing_call", "name": "Bob" }
{ "cmd": "user_name",     "text": "William" }
{ "cmd": "presence",      "value": "online|idle|busy|busy_idle|away|dnd|offline|online_idle" }
{ "cmd": "clock",         "local": "2026-11-28T13:00:00" }
{ "cmd": "setting",       "key": "theme.mode", "value": "1" }
{ "cmd": "apply_branding","file": "branding.json" }
{ "cmd": "apply_directory","file": "directory.json" }
{ "cmd": "screen",        "level": 30, "dim_level": 5, "dim_after": 30, "off_after": 60 }
{ "cmd": "ringtone",      "name": "Ring1.wav", "file": "custom.wav", "volume": 8 }
{ "cmd": "contacts",      "items": [ { "name": "Alice", "number": "0612345678", "photo": "alice.jpg" } ] }
```
(`screen` / `contacts` apply to the custom UI, §3.4.)

Semantics: incoming/outgoing calls are independent of any "selected account"; the program routes
answer/hang-up to the call it showed. Keypad numbers need a program-side rule (default account or prefix).

---

## 5. Layer D – On-phone UI API (for a custom UI replacing `dskphone`) **[derived]**

Run instead of `dskphone` via the boot hook (no watchdog applies when `dskphone` never starts).
Build target: Rust `armv7-unknown-linux-musleabihf`, dynamically linked against the phone's musl.

| Need | Interface | Status |
|---|---|---|
| Draw | `/dev/fb0` 480×800, 32 bpp ARGB (B at bit 0, A at 24), stride 1920, **single buffer** (virt = 480×800), `mmap` and write directly | **verified** (`phone_tests/hello.c`) |
| Touch | `/dev/input/event1` evdev multi-touch (53 = X, 54 = Y, 57 = tracking id, -1 = release); coordinates are screen pixels 1:1 (0–479, 0–799); act on release, a drag emits many reports | **verified** (drawing + touch in own program) |
| Keys / hook | `/dev/input/event0` evdev EV_KEY, hook = code 89 | verified (without dskphone) |
| Message system | `/usr/lib/libmkservice.so`: `mkit_create`, `mktask_*` | derived |
| Message system | `mkit_create(&ctx, "app_<name>", 5)` → ctx used by all service libraries | **verified** |
| Audio route | `/phone/lib/libipvpservice.so`: `ipvp_init(ctx, 0)`, `ipvp_get_mode(ctx)`, `ipvp_set_mode(ctx, 1 speaker / 2 handset)`, `ipvp_set_volume`, `ipvp_set_mute`, `ipvp_tone_play` | **verified** (get/set mode moved audio to the handset) |
| PC link – receive | `usbsrv_init(ctx, 0)`, `usbsrv_request_notify(ctx, 0x40000)`, then poll `mkit_peek(ctx, msg, 0)` (msg buffer, u16 50 at offset 4) | **verified** |
| PC link – send | `usbsrv_call_answer(ctx, 10000, call_id)` → msg 0x00040068 → usbserver `CALL ANSWER` → **PC receives hook on** | **verified** |
| | `usbsrv_call_hangup(ctx, 10000, call_id)` → 0x00040069 → usbserver `CALL HANGUP` → `hid: set hook:0` → **PC receives hook off** — only once the call is **active** (state 3, i.e. the PC answered with `0x01`) | **verified** |
| | to decline a call that is still ringing use `usbsrv_call_reject(ctx, 10000, call_id)` (0x4006D) | derived |
| | `usbsrv_call_set_mute(ctx, 10000, call_id, mute)` → 0x0004006F | **verified** |
| | **`usbsrv_call_dial(ctx, 10000, &call_id, "number")`** → 0x40067 (synchronous, returns the new call id) → PC receives keypad burst + hook on (§3.5). `usbsrv_call_dial_number` (0x40071) alone is dropped (no call exists) | **verified** |
| LEDs | **`/dev/keypad0`** (not `/dev/hpdev`, owned by hpdserver): `ioctl(0x40045816, {u32 mask, u32 0})` sets all LEDs; bit 0 power (red), 1 speaker, 2 headset (7 = headset too), 3 mute, 4 Teams. Flash ioctl `0x40045819` derived, unused (`callui` blinks in software) | **verified** |
| Backlight | `/dev/keypad0` `ioctl(0x40045882, int *level)`, 0–100, **0 = screen off**; stock level 30 | **verified** |
| Do not use | `/dev/keypad0` `0x40045814` = watchdog | – |

`call_id` = first u32 of notification `0x00040014` (e.g. 19010); dskphone uses 19000 for "off-hook before dialing".

**libusbservice function → message map [derived from code]:** answer 0x40068, hangup 0x40069, hold 0x4006A,
swap 0x4006B, reject 0x4006D, send_dtmf 0x4006E, set_mute 0x4006F, dial_number 0x40071, hangup_all 0x40072,
dial_phone_number 0x40073, dialout 0x40074, audio_set_volume 0x40079, audio_set_mute 0x4007B,
teams_report_button 0x4008E, busylight_sync_state 0x400C4, **set_dev_status 0x400C6** (busy status), reset 0x400D4.
All take `(ctx, handle=10000, value)`.

**Hang-up / hook-off – solved [2026-11-28]:** usbserver's `call_handler_run` dispatches each event to a
handler chosen by the line's **call state** (table of 8 handlers). The talking-state handler (`0x18bfc`) maps
HANGUP to an unconditional `hid_set_hook(0)`. Earlier tests failed because the PC side never answered with
`0x01`, so the line stayed in the incoming state. Verified sequence: PC rings (`0x04`) → UI
`usbsrv_call_answer` → PC sees hook on and sends `0x01` (state 3) → UI `usbsrv_call_hangup` → PC sees hook off.
Recommended UI sequence: answer + `set_dev_status(…,1)`; hang up + `set_dev_status(…,0)` (as dskphone).
Testing next to the stock UI is unreliable: dskphone reacts to the same call (it answered the call a second time).

**usbserver notification format [verified]** (buffer filled by `mkit_peek`, return > 0 = message):
offset 8 `u32 id` (`0x0004_00NN`, category 4 = mask 0x40000), 12 `u32 wparam` (10000 = USB device handle),
16 `u32 lparam`, 20 `u32 data pointer`, 24 `u32 data length`.

| id | Payload | Meaning |
|---|---|---|
| `0x00040001` / `0x00040003` | device info ("Yealink MP45", serial) | snapshot after subscribing |
| `0x00040022`–`0x00040024` | per channel (lparam 0–2): volume/mute/sample rate (48000) | snapshot |
| **`0x0004000D`** | **raw display report from the PC**: `13 <screen<<3>`, `14 <field>`, `15 <last> <8×UTF-16>` | caller name, number, call screen |
| **`0x00040014`** | 16 bytes: u32 call id, u32 @8 = call state (0 idle, 1 incoming / dialing, 2 outgoing (remote ringing), 3 active) | call state |
| `0x0004001E` / `0x0004001F` | – (no data) | PC speaker stream **start / stop** (0.2 had these swapped) |
| `0x00040020` / `0x00040021` | – (no data) | PC mic stream **start / stop**; keep the stream inactive (active=0) in `ipvp_config_uac` while stopped, 0 → 1 on start |
| `0x00040022` / `0x00040023` / `0x00040024` | lparam channel 0 spk, 1 mic | volume / mute / sample rate change |
| `0x00040015` | 272 bytes: call id + state + (name/number fields) | call info |
| `0x00040006`, `0x00040046` | – | seen in snapshot, meaning TBD |

msgkit names stay registered after a process exits → use a unique name per run (e.g. `app_<name><pid>`).
| Settings | `/usr/lib/libcfgservice.so` or `/boot/bin/cfgserver get/set` | derived |

Build recipe (verified): Zig `cc -target arm-linux-musleabihf -mcpu=cortex_a7 -O2 -s -dynamic
-Wl,-dynamic-linker,/lib/ld-musl-armhf.so.1`; load libraries with `dlopen` (declare dlopen/dlsym by hand –
the phone's musl lacks `__dlsym_time64`); run with `LD_LIBRARY_PATH=/phone/lib:/usr/lib:/boot/lib`.
Reference program: `phone_tests/ipvptest.c`.

Reference programs: `phone_tests/ipvptest.c` (audio), `phone_tests/usbtest.c` (PC notifications).
Avoid libc functions that newer musl headers redirect to `*_time64` (`time`, `clock_gettime`, `nanosleep`,
`dlsym` …) – the phone's musl predates them; `usleep` is fine.

Reference UI: `phone_tests/callui.c` (+ `ui.h`, icons from `make_icons.py`): idle/home, dial pad, contacts,
incoming/outgoing/active call, keys, hook, LEDs, screen timeouts. Also avoid `stat()` (`__stat_time64`).

Teams key → PC **[verified]**: `usbsrv_teams_report_button(ctx, 10000, 0, 3)` (0x4008E, value 3 = "pressed",
as dskphone `device_ReportTeamsPress`) → usbserver "hid: set teams key" → PC gets `9B 01 00` + `9B 00 00`.
Every call produces a full press+release, so `callui` reports on key-down only.

DTMF: keypad digits during an active call → `usbsrv_call_send_dtmf(ctx, 10000, call_id, '5')` (0x4006E, one
ASCII byte, as dskphone `device_UsbSendDtmf`) **[verified]**: the PC receives one telephony keypad press +
release per digit (same encoding as §2.4, hook stays on). Host: during a call treat each key as DTMF
(crate `Event::Key`), ignore the `number_dialed` grouping.

Open items for Layer D: meaning of the remaining snapshot IDs, headset mode (3 is a guess), a blocking
receive (`mkit_get_filedes` + `poll`) instead of polling.

---

## 6. Compatibility and versioning

- Verified on MP45 firmware **167.410.0.20**. Other firmware may change paths, menu page IDs and binaries.
- A host library should read `/phone/version` (`FIRMWARE_VERSION=`) and refuse Layer B/D operations on
  unknown versions; Layer A is expected to be stable (Microsoft/Yealink protocol).
- **[proposed]** Bump this spec's version on any breaking change; record the installed Layer B version in
  `/config/custom/VERSION`.
