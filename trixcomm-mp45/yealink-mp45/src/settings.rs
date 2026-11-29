//! Phone settings (cfgserver) and the clock, over RC8.
//!
//! Known keys: `local_time.time_format`, `local_time.date_format`, `theme.mode`,
//! `speaker.volume`, `keypad_tone.enable`, `features.pre_dial_tone.enable`,
//! `voice.ringtone.usb_ring_type` (e.g. `Default:Ring3.wav`), `voice.ringtone.usb_ring_volume`,
//! `idle_displayname.mode`, `phone_setting.backlight_time`, `phone_setting.active_backlight_level`,
//! `screensaver.mode`, `screensaver.wait_time`, `voice.tns.enable`, `voice.ans_nb.enable`,
//! `features.acoustic_shield.mode` / `.level`, `comf_noise.enable`, `base_audio.play`,
//! `features.auto_dial.enable`, `syslog.log_level`, `lang.gui`, `platform.mode`.
//!
//! Power LED (red, top-right), all 0/1: `phone_setting.common_power_led_enable` (idle),
//! `phone_setting.talk_and_dial_power_led_enable`, `phone_setting.ring_power_led_flash_enable`,
//! `phone_setting.mute_power_led_flash_enable`, `phone_setting.hold_and_held_power_led_flash_enable`,
//! `phone_setting.missed_call_power_led_flash.enable`, `phone_setting.voice_mail_power_led_flash_enable`.
//! LED changes apply at the next physical button press / hook change.

use chrono::NaiveDateTime;

use crate::rc8::{cmd, Rc8};
use crate::Result;

const BACKLIGHT_KEY: &str = "phone_setting.active_backlight_level";

impl Rc8 {
    /// Raw config request: `key` padded to `keylen`, then `value`, padded to 2 KB.
    /// Returns the value from the reply.
    pub fn config(&self, command: u8, key: &str, value: &str, keylen: usize) -> Result<String> {
        let mut payload = key.as_bytes().to_vec();
        payload.resize(payload.len().max(keylen), 0);
        payload.extend_from_slice(value.as_bytes());
        payload.resize(payload.len().max(0x800), 0);
        self.send(command, 0x11, 0, &payload)?;
        let data = self.recv(command)?.payload;
        let v = data.get(keylen..).unwrap_or_default();
        let v = v.split(|&b| b == 0).next().unwrap_or_default();
        Ok(String::from_utf8_lossy(v).into_owned())
    }

    /// Read a setting. Keys of 32+ bytes use the 128-byte-key command.
    pub fn get_setting(&self, key: &str) -> Result<String> {
        if key.len() < 32 {
            self.config(cmd::CONFIG_GET, key, "", 32)
        } else {
            self.config(cmd::CONFIG_GET_LONG, key, "", 128)
        }
    }

    /// Change a setting; returns the value the phone reports back.
    pub fn set_setting(&self, key: &str, value: impl ToString) -> Result<String> {
        let value = value.to_string();
        if key.len() < 32 {
            self.config(cmd::CONFIG_SET, key, &value, 32)
        } else {
            self.config(cmd::CONFIG_SET_LONG, key, &value, 128)
        }
    }

    pub fn get_backlight(&self) -> Result<String> {
        self.config(cmd::CONFIG_GET_LONG, BACKLIGHT_KEY, "", 128)
    }

    pub fn set_backlight(&self, level: u32) -> Result<String> {
        self.config(cmd::CONFIG_SET_LONG, BACKLIGHT_KEY, &level.to_string(), 128)
    }

    /// Set the phone's clock (it has no battery: send this on every connect).
    /// `None` = local time now.
    pub fn set_clock(&self, when: Option<NaiveDateTime>) -> Result<()> {
        let when = when.unwrap_or_else(|| chrono::Local::now().naive_local());
        self.shell(&clock_command(when))
    }
}

/// usbserver intercepts commands that START with `date -s ` and parses them in USB
/// Connect's `MMDDhhmmYYYY.ss` format (year ends up 1970). The parentheses send it to
/// busybox `date` instead, which sets the full date.
pub fn clock_command(when: NaiveDateTime) -> String {
    when.format("(date -s '%Y-%m-%d %H:%M:%S')").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    #[test]
    fn clock() {
        let t = NaiveDate::from_ymd_opt(2026, 11, 28).unwrap().and_hms_opt(9, 5, 3).unwrap();
        assert_eq!(clock_command(t), "(date -s '2026-11-28 09:05:03')");
    }
}
