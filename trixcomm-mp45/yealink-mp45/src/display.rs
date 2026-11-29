//! Skype-for-Business display protocol (page 0xFF99, 18-byte writes).
//!
//! Decoded from the phone's own `usbserver` binary and its log.
//!
//! Rules learned on the device:
//! - End a call with [`CallState::Ended`] **then** [`CallState::Idle`]
//!   ([`Display::finish_call`]); `NoChange` leaves the state stuck.
//! - Send the party name **after** the incoming screen ([`Display::incoming_call`] does this).
//! - No name sent → the phone shows "PC Softphone". The initials avatar is automatic.
//! - Only one call is shown at a time; call waiting must be handled in your software.

use std::thread::sleep;
use std::time::Duration;

use hidapi::HidDevice;

use crate::device::{usage_page, Mp45};
use crate::{Error, Result};

const REPORT_LEN: usize = 18;
const CALL_STATE_REPORT: u8 = 0x13;
const FIELD_REPORT: u8 = 0x14;
const CHAR_REPORT: u8 = 0x15;
const PRESENCE_REPORT: u8 = 0x16;

/// Call screen (report 0x13, bits 3–6). Names from the firmware's enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CallState {
    NoChange = 0,
    Idle = 1,
    Ready = 2,
    Outgoing = 3,
    Incoming = 4,
    Active = 5,
    Hold = 6,
    Ended = 7,
}

/// Display field (report 0x14).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Field {
    /// Shown on the idle screen.
    UserName = 1,
    UserStatus = 2,
    Date = 3,
    Time = 4,
    CallStatus = 5,
    /// Caller / callee name on the call screen.
    PartyName = 6,
    /// Received but not shown.
    PartyTitle = 7,
    /// Received but not shown.
    Subject = 8,
    Duration = 9,
    /// Received, but the name is shown instead.
    Number = 10,
}

/// Presence icon (report 0x16, low nibble).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Presence {
    Online = 1,
    Idle = 2,
    Busy = 3,
    BusyIdle = 4,
    Away = 5,
    DoNotDisturb = 6,
    Offline = 7,
    OnlineIdle = 8,
}

/// The 0xFF99 collection that accepts the display reports.
pub struct Display {
    dev: HidDevice,
}

impl Display {
    /// Find the 0xFF99 collection that accepts report 0x13 writes.
    pub(crate) fn open(phone: &Mp45) -> Result<Self> {
        for c in phone.collections() {
            if c.usage_page != usage_page::SFB {
                continue;
            }
            let Ok(dev) = phone.api().open_path(&c.path) else { continue };
            let mut probe = [0u8; REPORT_LEN];
            probe[0] = CALL_STATE_REPORT; // state 0 = no change
            if matches!(dev.write(&probe), Ok(n) if n > 0) {
                return Ok(Self { dev });
            }
        }
        Err(Error::CallUiNotFound)
    }

    fn write(&self, bytes: &[u8]) -> Result<()> {
        let mut r = [0u8; REPORT_LEN];
        r[..bytes.len()].copy_from_slice(bytes);
        self.dev.write(&r)?;
        Ok(())
    }

    pub fn set_call_state(&self, state: CallState) -> Result<()> {
        self.write(&[CALL_STATE_REPORT, ((state as u8) & 0x0F) << 3])
    }

    /// Write text into a display field, e.g. `set_text(Field::UserName, "Jane")`.
    pub fn set_text(&self, field: Field, text: &str) -> Result<()> {
        self.write(&[FIELD_REPORT, field as u8, 0])?;
        for chunk in char_reports(text) {
            self.dev.write(&chunk)?;
            sleep(Duration::from_millis(20));
        }
        Ok(())
    }

    pub fn set_presence(&self, presence: Presence) -> Result<()> {
        self.write(&[PRESENCE_REPORT, (presence as u8) & 0x0F, 0])
    }

    /// Show the incoming-call screen with the caller's name (name sent after the
    /// screen, otherwise the phone drops it). Ring separately with
    /// [`crate::Telephony::ring`].
    pub fn incoming_call(&self, name: &str, number: &str) -> Result<()> {
        self.set_call_state(CallState::Incoming)?;
        let shown = [name, number].into_iter().find(|s| !s.is_empty()).unwrap_or("Unknown");
        self.set_text(Field::PartyName, shown)?;
        if !number.is_empty() {
            self.set_text(Field::Number, number)?;
        }
        Ok(())
    }

    /// Clear the call screen: `Ended` (shown ~2 s), then `Idle`. Blocks 1.5 s.
    pub fn finish_call(&self) -> Result<()> {
        self.set_call_state(CallState::Ended)?;
        sleep(Duration::from_millis(1500));
        self.set_call_state(CallState::Idle)
    }
}

/// Split text into 0x15 character reports: byte 1 bit 7 = last chunk, then
/// 8 UTF-16LE code units. Empty text still sends one (empty, last) report.
pub fn char_reports(text: &str) -> Vec<[u8; REPORT_LEN]> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let chunks: Vec<&[u16]> = if units.is_empty() { vec![&[]] } else { units.chunks(8).collect() };
    let n = chunks.len();
    chunks
        .into_iter()
        .enumerate()
        .map(|(i, c)| {
            let mut r = [0u8; REPORT_LEN];
            r[0] = CHAR_REPORT;
            r[1] = if i == n - 1 { 0x80 } else { 0 };
            for (j, u) in c.iter().enumerate() {
                r[2 + 2 * j..4 + 2 * j].copy_from_slice(&u.to_le_bytes());
            }
            r
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks() {
        let r = char_reports("");
        assert_eq!(r.len(), 1);
        assert_eq!(&r[0][..2], &[0x15, 0x80]);

        let r = char_reports("Growarm Test");
        assert_eq!(r.len(), 2);
        assert_eq!(r[0][1], 0);
        assert_eq!(r[1][1], 0x80);
        assert_eq!(&r[0][2..6], &[b'G', 0, b'r', 0]);
        assert_eq!(&r[1][2..4], &[b'T', 0]);
    }
}
