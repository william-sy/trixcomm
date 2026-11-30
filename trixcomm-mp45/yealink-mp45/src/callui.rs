//! Settings and data for the **custom on-phone UI** (`callui`, replaces the stock UI).
//!
//! `callui` reads plain files under `/config/custom` (persistent across reboots), so the host
//! only has to upload them over the management channel ([`Rc8`]):
//!
//! | File | Format | Picked up |
//! |---|---|---|
//! | [`CONF_PATH`] | `level=30`, `dim_level=5`, `dim=30`, `off=60`, `ringtone=Ring3.wav`, `ring_volume=5`, `teams_key=both` | within ~2 s |
//! | [`RINGTONES_DIR`]`/<name>.wav` | PCM WAV 16 kHz 16-bit mono | when selected in the conf |
//! | [`CONTACTS_PATH`] | UTF-8, `name<TAB>number` per line, order kept, `#` = comment | when Contacts opens |
//! | [`PHOTOS_DIR`]`/<number>.jpg\|png` | square image, ~200×200 | on the next draw |
//!
//! Outgoing calls placed on the phone reach the host exactly like stock dialing: a keypad burst
//! followed by off-hook ([`crate::Event::NumberDialed`] + [`crate::Event::HookChanged`]`(true)`).
//! **The host owns the outgoing call:** acknowledge with [`crate::Telephony::answer`] (0x01, the
//! phone shows "Calling…"), show [`crate::CallState::Active`] when the remote side picks up, and
//! end with [`crate::Telephony::end_call`] (0x00) when the phone goes on-hook *or* you cannot place
//! the call. The phone cannot end an outgoing call that the host never acknowledged.

use std::path::Path;
use std::time::Duration;

use crate::rc8::Rc8;
use crate::{Error, Result};

/// Screen settings file read by `callui`.
pub const CONF_PATH: &str = "/config/custom/callui.conf";
/// Phone book shown by `callui` (Contacts screen, caller names).
pub const CONTACTS_PATH: &str = "/config/custom/contacts.txt";
/// Contact photos, `<number>.jpg` or `<number>.png`.
pub const PHOTOS_DIR: &str = "/config/custom/photos";

/// Backlight behaviour of the custom UI. Times in seconds of inactivity, `0` = never.
/// During a call the screen always stays at `level`; any key, touch, hook or call event wakes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScreenSettings {
    /// Backlight level when active, 1–100 (stock uses 30).
    pub level: u8,
    /// Backlight level when dimmed, 0–100.
    pub dim_level: u8,
    /// Idle seconds before dimming (0 = never).
    pub dim_after: u32,
    /// Idle seconds before the screen turns off (backlight 0; 0 = never).
    pub off_after: u32,
}

impl Default for ScreenSettings {
    fn default() -> Self {
        Self { level: 30, dim_level: 5, dim_after: 30, off_after: 60 }
    }
}

impl ScreenSettings {
    /// File content for [`CONF_PATH`].
    pub fn to_conf(&self) -> String {
        format!(
            "level={}\ndim_level={}\ndim={}\noff={}\n",
            self.level.clamp(1, 100),
            self.dim_level.min(100),
            self.dim_after,
            self.off_after
        )
    }
}

/// One phone-book entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Contact {
    pub name: String,
    pub number: String,
}

impl Contact {
    pub fn new(name: impl Into<String>, number: impl Into<String>) -> Self {
        Self { name: name.into(), number: number.into() }
    }
}

/// File content for [`CONTACTS_PATH`]. Tabs in names become spaces; line breaks or an empty
/// number are rejected.
pub fn contacts_file(contacts: &[Contact]) -> Result<String> {
    let mut out = String::new();
    for c in contacts {
        let name = c.name.replace('\t', " ");
        let (name, number) = (name.trim(), c.number.trim());
        if number.is_empty() || name.contains(['\r', '\n']) || number.contains(['\r', '\n', '\t']) {
            return Err(Error::InvalidInput(format!("bad contact {:?} / {:?}", c.name, c.number)));
        }
        out.push_str(name);
        out.push('\t');
        out.push_str(number);
        out.push('\n');
    }
    Ok(out)
}

/// A number is used as a photo file name: allow only safe characters.
fn photo_name_ok(number: &str) -> bool {
    !number.is_empty()
        && number.len() <= 31
        && number.chars().all(|c| c.is_ascii_alphanumeric() || "+*#@._-".contains(c))
}

/// Where the custom UI is installed (binary, `run.sh` supervisor, `logo.png`, `icons/`).
pub const CALLUI_DIR: &str = "/config/custom/callui";

/// Which UI the phone boots.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UiMode {
    /// Custom UI (if installed; falls back to stock after 3 quick crashes).
    Callui,
    /// Stock Yealink/Teams UI (flag `/config/custom/stock_ui`).
    Stock,
}

/// What the phone's Teams key does in the custom UI ([`Rc8::set_teams_key`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TeamsKey {
    /// Report to the PC ([`crate::Event::TeamsButton`]) **and** toggle Contacts when idle (default).
    #[default]
    Both,
    /// Only report to the PC (e.g. to raise the Trixcomm window).
    Pc,
    /// Only toggle the phone's Contacts screen; the PC gets nothing.
    Contacts,
}

impl TeamsKey {
    pub fn as_conf(self) -> &'static str {
        match self {
            TeamsKey::Both => "both",
            TeamsKey::Pc => "pc",
            TeamsKey::Contacts => "contacts",
        }
    }
}

/// LED show while ringing ([`Rc8::set_ring_lights`]).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum RingLights {
    /// Power + speaker LED blink (default).
    #[default]
    Blink,
    Chase,
    Bounce,
    Sparkle,
    Alternate,
    Off,
    /// Own pattern `"<leds>:<ms>,…"`: max 32 steps of 80–5000 ms; leds = any of `P`ower `S`peaker
    /// `H`eadset `M`ute `T`eams, `A` = all, `-` = none. E.g. `"S:120,H:120,M:120,T:120,-:300"`.
    Custom(String),
}

impl RingLights {
    pub fn as_conf(&self) -> &'static str {
        match self {
            RingLights::Blink => "blink",
            RingLights::Chase => "chase",
            RingLights::Bounce => "bounce",
            RingLights::Sparkle => "sparkle",
            RingLights::Alternate => "alternate",
            RingLights::Off => "off",
            RingLights::Custom(_) => "custom",
        }
    }
}

/// Validate a [`RingLights::Custom`] pattern.
pub fn check_ring_pattern(p: &str) -> Result<()> {
    let step_ok = |s: &str| {
        s.split_once(':').is_some_and(|(leds, ms)| {
            (leds == "-" || (!leds.is_empty() && leds.chars().all(|c| "PSHMTA".contains(c))))
                && ms.chars().all(|c| c.is_ascii_digit())
                && ms.parse::<u32>().is_ok_and(|m| (80..=5000).contains(&m))
        })
    };
    if p.len() > 380 || p.split(',').count() > 32 || !p.split(',').all(step_ok) {
        return Err(Error::InvalidInput(format!("bad ring pattern {p:?}")));
    }
    Ok(())
}

/// Result of [`Rc8::callui_status`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CalluiStatus {
    pub installed: bool,
    pub next_boot: UiMode,
    pub running: bool,
}

/// Custom ringtones, `<name>.wav`; the conf's `ringtone=` is looked up here first, then in [`STOCK_SOUND_DIR`].
pub const RINGTONES_DIR: &str = "/config/custom/ringtones";
/// Stock sounds on the phone (`Ring1.wav` … `Ring5.wav`).
pub const STOCK_SOUND_DIR: &str = "/phone/resource/system/sound";
/// Stock ringtone names.
pub const STOCK_RINGTONES: [&str; 5] = ["Ring1.wav", "Ring2.wav", "Ring3.wav", "Ring4.wav", "Ring5.wav"];

/// Merge `key=value` updates into an existing conf text (order kept, new keys appended).
pub fn merge_conf(old: &str, updates: &[(&str, String)]) -> String {
    let mut entries: Vec<(String, String)> = old
        .lines()
        .filter_map(|l| l.split_once('=').map(|(k, v)| (k.trim().to_owned(), v.trim().to_owned())))
        .collect();
    for (k, v) in updates {
        match entries.iter_mut().find(|(ek, _)| ek == k) {
            Some(e) => e.1 = v.clone(),
            None => entries.push(((*k).to_owned(), v.clone())),
        }
    }
    entries.iter().map(|(k, v)| format!("{k}={v}\n")).collect()
}

/// Check that WAV bytes are what the phone plays: PCM, 16 kHz, 16-bit, mono.
pub fn check_ringtone_wav(wav: &[u8]) -> Result<()> {
    let bad = |m: &str| Err(Error::InvalidInput(format!("ringtone: {m} (need PCM WAV 16 kHz 16-bit mono)")));
    if wav.len() < 44 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return bad("not a WAV file");
    }
    let mut i = 12;
    while i + 8 <= wav.len() {
        let len = u32::from_le_bytes(wav[i + 4..i + 8].try_into().unwrap()) as usize;
        if &wav[i..i + 4] == b"fmt " && i + 24 <= wav.len() {
            let u16at = |o: usize| u16::from_le_bytes([wav[i + 8 + o], wav[i + 9 + o]]);
            let rate = u32::from_le_bytes(wav[i + 12..i + 16].try_into().unwrap());
            return if u16at(0) != 1 { bad("not PCM") }
                else if u16at(2) != 1 { bad("not mono") }
                else if rate != 16000 { bad("not 16 kHz") }
                else if u16at(14) != 16 { bad("not 16-bit") }
                else { Ok(()) };
        }
        i += 8 + len + (len & 1);
    }
    bad("no fmt chunk")
}

impl Rc8 {
    /// Merge `key=value` pairs into [`CONF_PATH`] (other keys kept); `callui` applies them within ~2 s.
    pub fn update_callui_conf(&self, updates: &[(&str, String)]) -> Result<()> {
        let old = self.read_file(CONF_PATH).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
        self.run("mkdir -p /config/custom", Duration::from_millis(500))?;
        self.upload(merge_conf(&old, updates).as_bytes(), CONF_PATH, 0o644)?;
        self.run("sync", Duration::from_millis(300))?;
        Ok(())
    }

    /// Set the custom UI's backlight levels and timeouts (persistent, applied within ~2 s).
    pub fn set_screen(&self, s: &ScreenSettings) -> Result<()> {
        self.update_callui_conf(&[
            ("level", s.level.clamp(1, 100).to_string()),
            ("dim_level", s.dim_level.min(100).to_string()),
            ("dim", s.dim_after.to_string()),
            ("off", s.off_after.to_string()),
        ])
    }

    /// Use a stock ringtone ([`STOCK_RINGTONES`], e.g. `"Ring1.wav"`).
    pub fn set_stock_ringtone(&self, name: &str) -> Result<()> {
        if !STOCK_RINGTONES.contains(&name) {
            return Err(Error::InvalidInput(format!("unknown stock ringtone {name:?}")));
        }
        self.update_callui_conf(&[("ringtone", name.to_owned())])
    }

    /// Upload a custom ringtone (PCM WAV, 16 kHz, 16-bit, mono — convert beforehand) and use it.
    /// `name` is the file name on the phone, e.g. `"trixcomm.wav"`.
    pub fn set_custom_ringtone(&self, name: &str, wav: &[u8]) -> Result<()> {
        if !name.ends_with(".wav") || !photo_name_ok(name) {
            return Err(Error::InvalidInput(format!("ringtone name {name:?}: use [A-Za-z0-9._-] ending in .wav")));
        }
        check_ringtone_wav(wav)?;
        self.run(&format!("mkdir -p {RINGTONES_DIR}"), Duration::from_millis(500))?;
        self.upload(wav, &format!("{RINGTONES_DIR}/{name}"), 0o644)?;
        self.update_callui_conf(&[("ringtone", name.to_owned())])
    }

    /// Install or update the custom UI from a dist folder (`callui`, `run.sh`, `logo.png`, `icons/*.png`,
    /// as produced by `callui/src/build_dist.py`), (re)install the boot hook and select `ui`.
    /// Uploads into `callui.new` and swaps atomically. Takes effect after [`Rc8::reboot`].
    pub fn install_callui(&self, dist: impl AsRef<Path>, ui: UiMode) -> Result<String> {
        let dist = dist.as_ref();
        for f in ["callui", "run.sh", "logo.png"] {
            if !dist.join(f).is_file() {
                return Err(Error::InvalidInput(format!("dist folder incomplete: {f} missing")));
            }
        }
        let new = format!("{CALLUI_DIR}.new");
        self.run(&format!("rm -rf {new}; mkdir -p {new}/icons"), Duration::from_millis(500))?;
        self.upload_file(dist.join("callui"), &format!("{new}/callui"), 0o755)?;
        let run_sh = std::fs::read_to_string(dist.join("run.sh"))?.replace("\r\n", "\n");
        self.upload(run_sh.as_bytes(), &format!("{new}/run.sh"), 0o755)?;
        self.upload_file(dist.join("logo.png"), &format!("{new}/logo.png"), 0o644)?;
        let mut icons: Vec<_> = std::fs::read_dir(dist.join("icons"))?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|e| e == "png"))
            .collect();
        icons.sort();
        for p in icons {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_owned();
            self.upload_file(&p, &format!("{new}/icons/{name}"), 0o644)?;
        }
        let out = self.run(
            &format!(
                "chmod 755 {new}/callui {new}/run.sh; sh -n {new}/run.sh && echo RUN_OK; \
                 rm -rf {CALLUI_DIR}.old; [ -d {CALLUI_DIR} ] && mv {CALLUI_DIR} {CALLUI_DIR}.old; \
                 mv {new} {CALLUI_DIR} && rm -rf {CALLUI_DIR}.old; ls -la {CALLUI_DIR}; sync"
            ),
            Duration::from_secs(2),
        )?;
        if !out.contains("RUN_OK") {
            return Err(Error::HookVerification(out));
        }
        self.update_boot_hook()?;
        self.set_ui_mode(ui)?;
        Ok(out)
    }

    /// Which UI boots next (reboot to apply). [`UiMode::Stock`] keeps callui installed.
    pub fn set_ui_mode(&self, ui: UiMode) -> Result<()> {
        let cmd = match ui {
            UiMode::Callui => "rm -f /config/custom/stock_ui; sync",
            UiMode::Stock => "mkdir -p /config/custom; touch /config/custom/stock_ui; sync",
        };
        self.run(cmd, Duration::from_millis(800))?;
        Ok(())
    }

    /// Remove the custom UI (contacts, photos, ringtones and settings are kept); stock UI after reboot.
    pub fn uninstall_callui(&self) -> Result<()> {
        self.run(&format!("rm -rf {CALLUI_DIR} {CALLUI_DIR}.new {CALLUI_DIR}.old; sync"), Duration::from_secs(1))?;
        Ok(())
    }

    /// Is callui installed, and is it the process running right now?
    pub fn callui_status(&self) -> Result<CalluiStatus> {
        let out = self.run(
            &format!(
                "[ -x {CALLUI_DIR}/callui ] && echo INSTALLED; [ -f /config/custom/stock_ui ] && echo STOCK; \
                 ps | grep -q '[c]allui 0' && echo RUNNING"
            ),
            Duration::from_secs(1),
        )?;
        Ok(CalluiStatus {
            installed: out.contains("INSTALLED"),
            next_boot: if out.contains("STOCK") { UiMode::Stock } else { UiMode::Callui },
            running: out.contains("RUNNING"),
        })
    }

    /// Reboot the phone (USB disconnects for ~60–90 s).
    pub fn reboot(&self) -> Result<()> {
        self.shell("(sleep 1; reboot) &")
    }

    /// What the Teams key does (persistent, applied within ~2 s).
    pub fn set_teams_key(&self, mode: TeamsKey) -> Result<()> {
        self.update_callui_conf(&[("teams_key", mode.as_conf().to_owned())])
    }

    /// LED show while ringing (persistent, applied within ~2 s).
    pub fn set_ring_lights(&self, lights: &RingLights) -> Result<()> {
        let mut updates = vec![("ring_lights", lights.as_conf().to_owned())];
        if let RingLights::Custom(p) = lights {
            check_ring_pattern(p)?;
            updates.push(("ring_pattern", p.clone()));
        }
        self.update_callui_conf(&updates)
    }

    /// Play the configured ring lights for 6 s now (only while the phone is idle).
    pub fn demo_ring_lights(&self) -> Result<()> {
        let n = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(1, |d| d.as_secs() % 1_000_000);
        self.update_callui_conf(&[("lights_demo", n.to_string())])
    }

    /// Ring volume 0–15 (the Vol keys change it while ringing until the next conf change).
    pub fn set_ring_volume(&self, volume: u8) -> Result<()> {
        self.update_callui_conf(&[("ring_volume", volume.min(15).to_string())])
    }

    /// Replace the custom UI's phone book. Returns the number of contacts written.
    pub fn set_contacts(&self, contacts: &[Contact]) -> Result<usize> {
        let body = contacts_file(contacts)?;
        self.run("mkdir -p /config/custom", Duration::from_millis(500))?;
        self.upload(body.as_bytes(), CONTACTS_PATH, 0o644)?;
        self.run("sync", Duration::from_millis(300))?;
        Ok(contacts.len())
    }

    /// Set the photo for a number (JPEG or PNG by file extension; square, ~200×200 is plenty).
    pub fn set_contact_photo(&self, number: &str, image: impl AsRef<Path>) -> Result<()> {
        if !photo_name_ok(number) {
            return Err(Error::InvalidInput(format!("number {number:?} not usable as a file name")));
        }
        let image = image.as_ref();
        let ext = match image.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase) {
            Some(e) if e == "png" => "png",
            _ => "jpg",
        };
        self.run(
            &format!("mkdir -p {PHOTOS_DIR}; rm -f '{PHOTOS_DIR}/{number}.jpg' '{PHOTOS_DIR}/{number}.png'"),
            Duration::from_millis(500),
        )?;
        self.upload_file(image, &format!("{PHOTOS_DIR}/{number}.{ext}"), 0o644)
    }

    /// Remove a number's photo.
    pub fn remove_contact_photo(&self, number: &str) -> Result<()> {
        if !photo_name_ok(number) {
            return Err(Error::InvalidInput(format!("number {number:?} not usable as a file name")));
        }
        self.run(&format!("rm -f '{PHOTOS_DIR}/{number}.jpg' '{PHOTOS_DIR}/{number}.png'"), Duration::from_millis(500))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conf_default_and_clamp() {
        assert_eq!(ScreenSettings::default().to_conf(), "level=30\ndim_level=5\ndim=30\noff=60\n");
        let s = ScreenSettings { level: 0, dim_level: 200, dim_after: 0, off_after: 0 };
        assert_eq!(s.to_conf(), "level=1\ndim_level=100\ndim=0\noff=0\n");
    }

    #[test]
    fn contacts_format() {
        let f = contacts_file(&[Contact::new("José\tMüller", "+31612340000"), Contact::new("Bob", " 0201 ")]).unwrap();
        assert_eq!(f, "José Müller\t+31612340000\nBob\t0201\n");
        assert!(contacts_file(&[Contact::new("A\nB", "1")]).is_err());
        assert!(contacts_file(&[Contact::new("A", "")]).is_err());
    }

    #[test]
    fn conf_merge() {
        let old = "level=30\ndim=30\nringtone=Ring3.wav\n";
        let m = merge_conf(old, &[("dim", "10".into()), ("ring_volume", "7".into())]);
        assert_eq!(m, "level=30\ndim=10\nringtone=Ring3.wav\nring_volume=7\n");
        assert_eq!(merge_conf("", &[("off", "0".into())]), "off=0\n");
    }

    #[test]
    fn wav_check() {
        let mk = |ch: u16, rate: u32, bits: u16| {
            let mut w = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0".to_vec();
            w.extend_from_slice(&1u16.to_le_bytes());
            w.extend_from_slice(&ch.to_le_bytes());
            w.extend_from_slice(&rate.to_le_bytes());
            w.extend_from_slice(&(rate * 2).to_le_bytes());
            w.extend_from_slice(&2u16.to_le_bytes());
            w.extend_from_slice(&bits.to_le_bytes());
            w.extend_from_slice(b"data\0\0\0\0");
            w
        };
        assert!(check_ringtone_wav(&mk(1, 16000, 16)).is_ok());
        assert!(check_ringtone_wav(&mk(2, 16000, 16)).is_err());
        assert!(check_ringtone_wav(&mk(1, 44100, 16)).is_err());
        assert!(check_ringtone_wav(b"nope").is_err());
    }

    #[test]
    fn ring_patterns() {
        assert!(check_ring_pattern("S:120,HM:200,-:300").is_ok());
        for bad in ["", "S", "X:100", "S:10", "S:9000", "S:120,", "S:120;reboot", "-S:100"] {
            assert!(check_ring_pattern(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn photo_names() {
        assert!(photo_name_ok("+31612340000"));
        assert!(!photo_name_ok("06'; rm -rf /"));
        assert!(!photo_name_ok(""));
    }
}
