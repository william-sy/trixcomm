//! Call control via the Telephony page (report 0x02).
//!
//! The output report drives the phone's call screen. It is sent as a control
//! SET_REPORT (`HidD_SetOutputReport` on Windows), like Teams does: the interrupt
//! endpoint was unreliable.

use std::ffi::CStr;

use hidapi::HidApi;

use crate::events::Event;
use crate::Result;

/// Report ID of the telephony input/output report.
pub const REPORT_ID: u8 = 0x02;

/// Output bit: off-hook / active call.
pub const OFF_HOOK: u8 = 0x01;
/// Output bit: muted (only together with [`OFF_HOOK`]).
pub const MUTE: u8 = 0x02;
/// Output bit: incoming call, the phone rings.
pub const RING: u8 = 0x04;
/// Output bit: on hold. Must be sent **without** [`OFF_HOOK`] (`0x09` is ignored).
pub const HOLD: u8 = 0x08;
/// Output bit: microphone (no visible effect).
pub const MIC: u8 = 0x10;

/// Typical output states.
pub mod state {
    pub const IDLE: u8 = 0x00;
    pub const RINGING: u8 = super::RING;
    pub const ACTIVE: u8 = super::OFF_HOOK;
    pub const MUTED: u8 = super::OFF_HOOK | super::MUTE;
    pub const HOLD: u8 = super::HOLD;
}

/// Decoded telephony input report (16-bit little-endian after the report ID).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TelephonyInput {
    /// Hook switch (absolute): `true` = off-hook / answered.
    pub hook: bool,
    /// "Line busy" (absolute). Set while off-hook, exact meaning unclear.
    pub line_busy: bool,
    /// Mute button (relative): each press toggles. Track mute state yourself.
    pub mute_button: bool,
    pub flash: bool,
    pub redial: bool,
    pub speed_dial: bool,
    pub programmable_button: bool,
    /// Keypad value: 0 = released, digit + 1 for `0`–`9`, 11 = `*`, 12 = `#`.
    pub keypad: u8,
}

impl TelephonyInput {
    /// Decode a raw input report (including the report ID byte).
    pub fn decode(report: &[u8]) -> Option<Self> {
        if report.len() < 3 || report[0] != REPORT_ID {
            return None;
        }
        Some(Self::from_bits(u16::from_le_bytes([report[1], report[2]])))
    }

    pub fn from_bits(v: u16) -> Self {
        Self {
            hook: v & 0x01 != 0,
            line_busy: v & 0x02 != 0,
            mute_button: v & 0x04 != 0,
            flash: v & 0x08 != 0,
            redial: v & 0x10 != 0,
            speed_dial: v & 0x20 != 0,
            programmable_button: v & 0x40 != 0,
            keypad: ((v >> 7) & 0x0F) as u8,
        }
    }
}

/// Map a keypad value to its character (`1` → `'0'` … `10` → `'9'`, `11` → `'*'`, `12` → `'#'`).
pub fn keypad_char(value: u8) -> Option<char> {
    match value {
        1..=10 => Some((b'0' + value - 1) as char),
        11 => Some('*'),
        12 => Some('#'),
        _ => None,
    }
}

/// Writer for the telephony output report, with the current LED/call state.
pub struct Telephony {
    out: Writer,
    leds: u8,
}

impl Telephony {
    pub(crate) fn open(api: &HidApi, path: &CStr) -> Result<Self> {
        Ok(Self { out: Writer::open(api, path)?, leds: 0 })
    }

    /// Current output state (combination of [`OFF_HOOK`], [`MUTE`], [`RING`], [`HOLD`]).
    pub fn state(&self) -> u8 {
        self.leds
    }

    pub fn is_muted(&self) -> bool {
        self.leds & MUTE != 0
    }

    pub fn is_on_hold(&self) -> bool {
        self.leds & HOLD != 0
    }

    /// Send a raw output state.
    pub fn set_state(&mut self, value: u8) -> Result<()> {
        self.out.write(&[REPORT_ID, value])?;
        self.leds = value;
        Ok(())
    }

    pub fn ring(&mut self) -> Result<()> {
        self.set_state(state::RINGING)
    }

    pub fn answer(&mut self) -> Result<()> {
        self.set_state(state::ACTIVE)
    }

    pub fn hold(&mut self) -> Result<()> {
        self.set_state(state::HOLD)
    }

    pub fn end_call(&mut self) -> Result<()> {
        self.set_state(state::IDLE)
    }

    /// Toggle mute. Only has an effect during an active (off-hook) call.
    pub fn toggle_mute(&mut self) -> Result<()> {
        if self.leds & OFF_HOOK != 0 {
            self.set_state(self.leds ^ MUTE)?;
        }
        Ok(())
    }

    pub fn set_muted(&mut self, muted: bool) -> Result<()> {
        if self.is_muted() != muted {
            self.toggle_mute()?;
        }
        Ok(())
    }

    /// Hold the call, or resume it if it is on hold.
    pub fn toggle_hold(&mut self) -> Result<()> {
        if self.is_on_hold() {
            self.answer()
        } else {
            self.hold()
        }
    }

    /// Teams-like default reaction to phone events: echo the hook state as the
    /// off-hook LED (answer / end) and toggle mute when the mute button is pressed.
    /// Returns `true` if the state changed.
    pub fn follow(&mut self, event: &Event) -> Result<bool> {
        let before = self.leds;
        match event {
            Event::HookChanged(true) => self.answer()?,
            Event::HookChanged(false) => self.end_call()?,
            Event::MuteButton => self.toggle_mute()?,
            _ => {}
        }
        Ok(self.leds != before)
    }
}

// ---- platform-specific output writer -------------------------------------------------

#[cfg(windows)]
struct Writer {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

// The handle is only used through &mut self.
#[cfg(windows)]
unsafe impl Send for Writer {}

#[cfg(windows)]
impl Writer {
    fn open(_api: &HidApi, path: &CStr) -> Result<Self> {
        use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
        };
        let wide: Vec<u16> = path.to_string_lossy().encode_utf16().chain(Some(0)).collect();
        // SAFETY: `wide` is NUL-terminated and outlives the call.
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                std::ptr::null(),
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(Self { handle })
    }

    fn write(&mut self, data: &[u8]) -> Result<()> {
        use windows_sys::Win32::Devices::HumanInterfaceDevice::HidD_SetOutputReport;
        use windows_sys::Win32::Foundation::GetLastError;
        // SAFETY: valid handle; buffer pointer/length describe `data`.
        let ok = unsafe { HidD_SetOutputReport(self.handle, data.as_ptr().cast(), data.len() as u32) };
        if ok == 0 {
            return Err(crate::Error::SetOutputReport(unsafe { GetLastError() }));
        }
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for Writer {
    fn drop(&mut self) {
        // SAFETY: handle came from CreateFileW and is closed once.
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.handle) };
    }
}

/// macOS / Linux: plain hidapi write (on macOS this is IOHIDDeviceSetReport(output)).
/// UNTESTED on the phone: on Windows the interrupt-pipe write was unreliable.
#[cfg(not(windows))]
struct Writer {
    dev: hidapi::HidDevice,
}

#[cfg(not(windows))]
impl Writer {
    fn open(api: &HidApi, path: &CStr) -> Result<Self> {
        Ok(Self { dev: api.open_path(path)? })
    }

    fn write(&mut self, data: &[u8]) -> Result<()> {
        self.dev.write(data)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_bits() {
        let t = TelephonyInput::decode(&[0x02, 0x01, 0x00]).unwrap();
        assert!(t.hook && !t.mute_button);
        assert_eq!(t.keypad, 0);
        // keypad value 7 ("6") in bits 7-10, plus mute button
        let v: u16 = (7 << 7) | 0x04;
        let t = TelephonyInput::decode(&[0x02, v as u8, (v >> 8) as u8]).unwrap();
        assert!(t.mute_button);
        assert_eq!(t.keypad, 7);
        assert_eq!(keypad_char(t.keypad), Some('6'));
        assert!(TelephonyInput::decode(&[0x9B, 0, 0]).is_none());
    }

    #[test]
    fn keypad_chars() {
        assert_eq!(keypad_char(1), Some('0'));
        assert_eq!(keypad_char(10), Some('9'));
        assert_eq!(keypad_char(11), Some('*'));
        assert_eq!(keypad_char(12), Some('#'));
        assert_eq!(keypad_char(0), None);
    }
}
