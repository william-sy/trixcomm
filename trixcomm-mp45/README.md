# Task: integrate the Yealink MP45 desk phone into Trixcomm

## Context

The Yealink MP45 is a USB desk phone, normally used with Microsoft Teams. This is **my own phone**.
I've already done the device work separately:

- The phone runs a custom on-phone UI ("callui") that I built and installed. It has incoming/outgoing call
  screens, a dial pad, contacts, LEDs, screen timeouts, a ringtone choice and keypad tones.
- The Rust crate `yealink-mp45` (in this folder) drives everything from the PC:
  - USB HID for call state and events
  - the phone's USB management interface for settings, contacts, photos and installing the custom UI

The phone side is finished; only host-started calls still need confirmation on the device.
**Your task is only the Trixcomm side**: use the
crate so that the MP45 works as a phone for Trixcomm's calls (Nextcloud Talk and Matrix).

## What's in this folder

| Path | What |
|---|---|
| `yealink-mp45/` | The Rust crate. Add it as a path dependency. |
| `yealink-mp45/INTEGRATION.md` | **Start here**: step-by-step checklist with code for every part |
| `yealink-mp45/INTERFACE_SPEC.md` | Reference for protocols and file contracts. You only need it for deeper questions. It mentions research files (`MP45_NOTES.md`, `phone_tests/…`) that are not included and not needed. |
| `callui-dist/` | Prebuilt custom-UI package, used by `install_callui()` (and `install_callui.py` for manual use) |

## What to build in Trixcomm

1. **Device service:** detect the phone (hot-plug), connect, set the clock on every connect.
2. **Custom UI install:** if `callui_status()` shows it isn't installed, offer to install it
   (`install_callui` + `reboot`). Expose "use stock UI" (`set_ui_mode`) in settings.
3. **Settings UI for the phone:**
   - screen dim/off timeouts and brightness (`set_screen`)
   - ringtone: stock tone or custom WAV (`set_stock_ringtone` / `set_custom_ringtone`), plus ring volume
   - Teams key behaviour (`set_teams_key`)
4. **Contacts sync:** push Trixcomm contacts and avatars from Nextcloud/Matrix (`set_contacts`,
   `set_contact_photo`). Only upload when something changed.
5. **Calls:** follow INTEGRATION.md §4–6 exactly.
   - Incoming: show name and number, ring; answer and hang up follow the hook events.
   - Outgoing: the phone dials, and **Trixcomm must acknowledge it and later end it**.
   - DTMF: send `Event::Key` during calls.
   - Mute.
   - Teams key: bring the Trixcomm window to the front.
   - Audio uses the phone's normal USB sound device ("Yealink MP45").
6. **Account rule:** a number dialled on the phone needs an account (default account, or a prefix rule).
   Make it configurable.

## Notes

- Teams and "Yealink USB Connect" must not run at the same time; they control the same phone.
- Target platforms are macOS and Windows. The crate's call-state write path is verified on Windows; on macOS
  it uses plain hidapi writes, which are untested. Test early, and tell me if output reports don't arrive.
- Not available: headset mode (untested) and the busylight accessory (not implemented).
