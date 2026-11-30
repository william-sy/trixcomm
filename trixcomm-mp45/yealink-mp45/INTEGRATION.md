# Integrating the MP45 into Trixcomm

Checklist for the host app. Everything here is in this crate (`yealink_mp45`); background in
`INTERFACE_SPEC.md` (contracts). Tested on firmware 167.410.0.20.

## 1. Connect

```rust
use yealink_mp45::*;
let phone = Mp45::new()?;                 // VID 0x6993 / PID 0xB088; quit Teams / USB Connect first
let mgmt  = phone.open_management()?;     // Rc8: shell, files, settings, callui
let mut tel = phone.open_telephony()?;    // call state (report 0x02)
let ui    = phone.open_display()?;        // call screen + caller name/number
mgmt.set_clock(None)?;                    // no RTC battery: send on every connect
```

## 2. Make sure the custom UI is installed (once)

```rust
let st = mgmt.callui_status()?;
if !st.installed {
    mgmt.install_callui("path/to/callui-dist", UiMode::Callui)?;   // ships as ../callui-dist
    mgmt.reboot()?;                                                // USB gone ~60–90 s, then reconnect
}
```
Fallback to the stock UI is automatic (3 quick crashes); `set_ui_mode(UiMode::Stock)` + reboot forces it.
Manual tool for the same: `python callui-dist/install_callui.py [--status|--stock|--callui|--uninstall]`.

## 3. Push settings and data (persistent; safe to repeat on every connect)

| What | Call | Notes |
|---|---|---|
| Screen | `mgmt.set_screen(&ScreenSettings::default())` | 30 s dim, 60 s off; 0 = never; live within ~2 s |
| Ringtone | `set_stock_ringtone("Ring3.wav")` / `set_custom_ringtone("x.wav", &wav)` | custom = PCM 16 kHz 16-bit mono |
| Ring volume | `set_ring_volume(0..=15)` | |
| Ring lights | `set_ring_lights(&RingLights::Chase)`, `demo_ring_lights()` | presets or `Custom("S:120,H:120,-:300")`; demo plays 6 s while idle |
| Teams key | `set_teams_key(TeamsKey::Pc)` | `Both` (default: PC event + phone Contacts), `Pc` (only Trixcomm), `Contacts` (only phone) |
| Contacts | `set_contacts(&[Contact::new("Alice", "0612345678"), …])` | order kept; also used for caller names |
| Photos | `set_contact_photo("0612345678", "alice.jpg")` | square, ~200 px; `remove_contact_photo` |

Only upload when something changed (each call is a few HID round trips; photos take longer).

## 4. Incoming call (PC → phone)

1. `ui.incoming_call(name, number)?` then `tel.ring()?` → phone rings, shows name/photo/initials.
2. User answers (button, Speaker key or handset) → `Event::HookChanged(true)` → `tel.answer()?` +
   `ui.set_call_state(CallState::Active)?`; start audio on the USB sound device ("Yealink MP45").
3. Remote hangs up → `tel.end_call()?` + `ui.finish_call()?`.
   User hangs up → `Event::HookChanged(false)` → end the call in Trixcomm, then the same two calls.
4. Declined on the phone → also `HookChanged(false)` without having been answered.

`tel.follow(&event)` implements the hook/mute echo Teams-style if you prefer.

## 5. Outgoing call (phone → PC) — **the host owns it**

1. `Event::NumberDialed(n)` + `HookChanged(true)` (keypad, dial pad or contact tap on the phone).
2. Immediately `tel.answer()?` (0x01) and `ui.set_call_state(CallState::Outgoing)?`
   (+ `ui.set_text(Field::PartyName, name)` if known) → phone shows "Calling…".
3. Remote picks up → `ui.set_call_state(CallState::Active)?` → phone starts the timer.
4. Phone hangs up (`HookChanged(false)`) **or the call fails** → `tel.end_call()?` + `ui.finish_call()?`.
   Without this the phone's line stays busy: the phone cannot end a call the host never acknowledged.
5. Choosing the account for a dialled number is a Trixcomm rule (default account / prefix).

## 5b. Outgoing call started in Trixcomm (needs callui of 2026-11-30 or later; not yet verified on the device)

1. `ui.set_call_state(CallState::Outgoing)?`, `set_text(Field::PartyName, ..)`, `set_text(Field::Number, ..)`,
   then `tel.answer()?` → phone shows "Calling…" and switches audio on.
2. Remote picks up → `CallState::Active`. End → `tel.end_call()?` + `ui.finish_call()?`.

## 6. During a call

| Phone action | Event | Host |
|---|---|---|
| Keypad digit | `Event::Key(c)` | send DTMF `c` into the call; ignore `NumberDialed` while a call is active |
| Mute key / button | `Event::MuteButton` (toggle) | mute the mic, `tel.set_muted(..)` to keep the phone's state in sync |
| Vol ± | `Event::Volume(..)` | optional; the phone already changes its own speaker volume |
| Teams key (any time) | `Event::TeamsButton(true)` then `(false)` — one pair per press (unless `TeamsKey::Contacts`) | e.g. bring the Trixcomm window to the front; with `TeamsKey::Both` the phone also toggles Contacts when idle |

## 7. Presence / idle

`ui.set_text(Field::UserName, "…")`, `ui.set_presence(Presence::Online)` – used by the stock UI; the custom
UI currently shows clock + logo + Keypad/Contacts on idle.

## Not available / untested

- Headset mode (untested, no headset), busylight accessory (`usbsrv_busylight_*` exists in firmware, not
  exposed), hold/transfer UI on the phone (protocol supports hold `0x08`, custom UI has no button yet).
