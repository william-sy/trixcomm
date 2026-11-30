//! Drive a **Yealink MP45** USB phone (VID `0x6993`, PID `0xB088`) from your own
//! software instead of Microsoft Teams.
//!
//! Port of the reference Python driver `yealink_mp45.py`; protocol details in
//! `INTERFACE_SPEC.md`.
//!
//! | Module | Contents |
//! |---|---|
//! | [`device`] | find the phone, open collections by usage page ([`Mp45`]) |
//! | [`telephony`] | ring / answer / mute / hold / end (report 0x02) |
//! | [`events`] | hook, mute button, keypad → [`Event::NumberDialed`], Teams button, volume |
//! | [`display`] | call screen, display texts, presence (page 0xFF99) |
//! | [`rc8`] | management protocol: shell as root, file read/write |
//! | [`settings`] | settings get/set, backlight, clock |
//! | [`customization`] | UI texts, screensaver, persistent boot hook + overlays |
//! | [`callui`] | custom on-phone UI: screen timeouts, contacts, photos; outgoing-call contract |
//!
//! Host-app checklist (install, settings, incoming/outgoing calls, DTMF): `INTEGRATION.md`.
//! Contracts: `INTERFACE_SPEC.md`. Custom on-phone UI package: `../callui-dist`.
//!
//! **Before use**, quit Yealink USB Connect and Teams. They drive the same call state.
//!
//! ```no_run
//! use yealink_mp45::{Mp45, Event, display::{CallState, Field, Presence}};
//!
//! let phone = Mp45::new()?;
//! let mut tel = phone.open_telephony()?;
//! let ui = phone.open_display()?;
//! let mgmt = phone.open_management()?;
//!
//! mgmt.set_clock(None)?;                    // no clock battery: send on every connect
//! ui.set_text(Field::UserName, "Jane Doe")?;
//! ui.set_presence(Presence::Online)?;
//!
//! // incoming call
//! ui.incoming_call("Bob", "0612345678")?;   // name is sent after the incoming screen
//! tel.ring()?;
//!
//! for ev in phone.listen()? {
//!     tel.follow(&ev)?;                     // Teams-like: hook -> answer/end, mute toggle
//!     match ev {
//!         Event::HookChanged(true) => ui.set_call_state(CallState::Active)?,
//!         Event::HookChanged(false) => ui.finish_call()?, // ENDED, then IDLE
//!         Event::NumberDialed(n) => println!("place call to {n}"),
//!         _ => {}
//!     }
//! }
//! # Ok::<(), yealink_mp45::Error>(())
//! ```

pub mod callui;
pub mod customization;
pub mod device;
pub mod display;
mod error;
pub mod events;
pub mod rc8;
pub mod settings;
pub mod telephony;

pub use callui::{CalluiStatus, Contact, RingLights, ScreenSettings, TeamsKey, UiMode};
pub use device::{CollectionInfo, Mp45, PID, VID};
pub use display::{CallState, Display, Field, Presence};
pub use error::{Error, Result};
pub use events::{Event, EventListener, Volume};
pub use rc8::Rc8;
pub use telephony::Telephony;
