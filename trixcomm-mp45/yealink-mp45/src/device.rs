//! Finding the phone and opening its HID collections by usage page.

use std::ffi::CString;

use hidapi::{HidApi, HidDevice};

use crate::display::Display;
use crate::events::EventListener;
use crate::rc8::Rc8;
use crate::telephony::Telephony;
use crate::{Error, Result};

/// Yealink USB vendor ID.
pub const VID: u16 = 0x6993;
/// MP45 product ID.
pub const PID: u16 = 0xB088;

/// HID usage pages exposed by the MP45 (interface 3 unless noted).
pub mod usage_page {
    /// Telephony: hook, mute button, keypad / call state LEDs (report 0x02).
    pub const TELEPHONY: u16 = 0x000B;
    /// Consumer: volume up/down (report 0x01). Windows usually owns it.
    pub const CONSUMER: u16 = 0x000C;
    /// Yealink mirror of report 0x02 (report 0x04). Output does nothing.
    pub const YEALINK_MIRROR: u16 = 0xFF30;
    /// Skype-for-Business display protocol (0x13–0x16) and Teams button (0x9B).
    /// Present twice: the first collection takes the display writes, the second
    /// sends the Teams button.
    pub const SFB: u16 = 0xFF99;
    /// Yealink "RC8" management protocol (report 0xC8, 1024 bytes).
    pub const MANAGEMENT: u16 = 0xFF00;
    /// HID debug interface (interface 4, `usbdbg`). Not used.
    pub const DEBUG: u16 = 0xFF01;
}

/// One HID collection (top-level usage) of the phone.
#[derive(Debug, Clone)]
pub struct CollectionInfo {
    pub path: CString,
    pub interface: i32,
    pub usage_page: u16,
    pub usage: u16,
}

/// Entry point: owns the hidapi context and opens the phone's collections.
///
/// **Before use**, quit Yealink USB Connect and Teams. They drive the same call state
/// and overwrite yours.
pub struct Mp45 {
    api: HidApi,
}

impl Mp45 {
    pub fn new() -> Result<Self> {
        Ok(Self { api: HidApi::new()? })
    }

    /// Re-scan the USB bus, e.g. after the phone was plugged in.
    pub fn refresh(&mut self) -> Result<()> {
        self.api.refresh_devices()?;
        Ok(())
    }

    /// Access the underlying hidapi context.
    pub fn api(&self) -> &HidApi {
        &self.api
    }

    /// All HID collections of every connected MP45.
    pub fn collections(&self) -> Vec<CollectionInfo> {
        self.api
            .device_list()
            .filter(|d| d.vendor_id() == VID && d.product_id() == PID)
            .map(|d| CollectionInfo {
                path: d.path().to_owned(),
                interface: d.interface_number(),
                usage_page: d.usage_page(),
                usage: d.usage(),
            })
            .collect()
    }

    /// Is a phone connected?
    pub fn is_connected(&self) -> bool {
        !self.collections().is_empty()
    }

    /// Path of the first collection with this usage page.
    pub fn find(&self, page: u16) -> Result<CollectionInfo> {
        self.collections()
            .into_iter()
            .find(|c| c.usage_page == page)
            .ok_or(Error::CollectionNotFound(page))
    }

    /// Open the first collection with this usage page as a raw hidapi device.
    pub fn open_page(&self, page: u16) -> Result<HidDevice> {
        let c = self.find(page)?;
        Ok(self.api.open_path(&c.path)?)
    }

    /// Call control: ring / answer / mute / hold / end (report 0x02 out).
    pub fn open_telephony(&self) -> Result<Telephony> {
        let c = self.find(usage_page::TELEPHONY)?;
        Telephony::open(&self.api, &c.path)
    }

    /// Call screen, display texts and presence (page 0xFF99, reports 0x13–0x16).
    pub fn open_display(&self) -> Result<Display> {
        Display::open(self)
    }

    /// RC8 management channel: shell, files, settings, clock, customization.
    pub fn open_management(&self) -> Result<Rc8> {
        Ok(Rc8::new(self.open_page(usage_page::MANAGEMENT)?))
    }

    /// Start background reader threads and return a stream of [`crate::Event`]s
    /// (hook, mute button, dialed numbers, Teams button, volume).
    pub fn listen(&self) -> Result<EventListener> {
        EventListener::start(self)
    }
}
