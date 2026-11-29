//! UI texts, screensaver and the persistent boot hook.
//!
//! `/boot/script/phone.sh` runs `/config/simulator.sh` **instead of** the normal
//! startup if it exists. The hook ([`HOOK_SH`]) runs `/config/custom/pre.sh` (max 3 s,
//! background) and then ALWAYS the original startup. [`PRE_SH`] bind-mounts every file
//! under `/config/custom/root/<path>` over `/<path>`. `/config` survives reboots; undo
//! with [`Rc8::uninstall_customization`].
//!
//! UI-text changes need a dskphone restart (`killall dskphone`, respawns in ~15 s).
//! Username and presence must be re-sent afterwards.

use std::path::Path;
use std::thread::sleep;
use std::time::Duration;

use crate::rc8::Rc8;
use crate::{Error, Result};

/// English UI language file (UTF-16, `"key"="value"` lines).
pub const LANG_EN: &str = "/phone/resource/system/language/000.GUI.English.lang";
/// Default idle background (480×800 JPEG). The MP45 idle screen does not show it.
pub const WALLPAPER_1: &str = "/phone/resource/system/wallpaper/bg_1.jpg";
/// PC caller card (68×68 PNG).
pub const ICON_PC_CARD: &str = "/phone/resource/system/theme/head/card_usb_pc.png";
/// Small PC call icon (40×40 PNG).
pub const ICON_PC_SMALL: &str = "/phone/resource/system/theme/head/call_device_usb_pc.png";
/// Idle illustration, per theme (440×280 PNG). `{theme}` = `dark` or `light`.
pub const IDLE_PICTURE: &str = "/phone/resource/system/theme/customtheme/{theme}/idle/pic_hello.png";
/// Screensaver folder: the screensaver is a slideshow of all images in it.
pub const SCREENSAVER_DIR: &str = "/data/userdata/screensaver";

const CUSTOM_ROOT: &str = "/config/custom/root";

/// Boot hook installed as `/config/simulator.sh`.
pub const HOOK_SH: &str = r##"#!/bin/sh
# MP45 boot hook. Called by /boot/script/phone.sh INSTEAD of the normal startup.
# 1) optional customizations: max 3 s, never fatal, disable with /config/custom/disable
if [ ! -f /config/custom/disable ] && [ -x /config/custom/pre.sh ]; then
    ( /config/custom/pre.sh ) > /tmp/custom.log 2>&1 &
    PRE=$!
    sleep 3
    kill $PRE 2>/dev/null
fi
echo "simulator.sh hook ran $(date)" > /tmp/hook_ran
# 2) ALWAYS run the original Yealink startup (hook check defused), with the UI chosen by flags:
#    /config/custom/no_ui_once  -> deleted immediately; this boot starts NO UI at all (test mode)
#    /config/custom/stock_ui    -> stock Yealink UI (phoneapp.sh/dskphone)
#    /config/custom/callui/run.sh executable -> custom UI (falls back to stock after 3 quick crashes)
#    otherwise                  -> stock Yealink UI
if [ -f /config/custom/no_ui_once ]; then
    rm -f /config/custom/no_ui_once; sync
    echo "NO-UI boot $(date)" >> /tmp/hook_ran
    sed -e 's#/config/simulator.sh#/config/.no-hook#' -e 's#/boot/script/phoneapp.sh#true#' /boot/script/phone.sh | sh
elif [ ! -f /config/custom/stock_ui ] && [ -x /config/custom/callui/run.sh ]; then
    echo "CALLUI boot $(date)" >> /tmp/hook_ran
    sed -e 's#/config/simulator.sh#/config/.no-hook#' -e 's#/boot/script/phoneapp.sh#/config/custom/callui/run.sh#' /boot/script/phone.sh | sh
else
    sed 's#/config/simulator.sh#/config/.no-hook#' /boot/script/phone.sh | sh
fi
"##;

/// Customization script installed as `/config/custom/pre.sh`.
pub const PRE_SH: &str = r##"#!/bin/sh
# Customizations applied at boot, before the phone UI starts.
# Every file under /config/custom/root/<path> is bind-mounted over /<path>.
echo "pre.sh start $(date)"
ROOT=/config/custom/root
if [ -d $ROOT ]; then
    cd $ROOT
    find . -type f | while read f; do
        t="/${f#./}"
        if [ -e "$t" ]; then
            mount --bind "$ROOT/${f#./}" "$t" && echo "overlay ok $t"
        else
            echo "skip, no target: $t"
        fi
    done
fi
echo "pre.sh done"
"##;

/// Decode a UTF-16 file (BOM-aware, little-endian without BOM).
pub fn decode_utf16(bytes: &[u8]) -> String {
    let (body, be) = match bytes {
        [0xFF, 0xFE, rest @ ..] => (rest, false),
        [0xFE, 0xFF, rest @ ..] => (rest, true),
        _ => (bytes, false),
    };
    let units = body.chunks_exact(2).map(|c| {
        let pair = [c[0], c[1]];
        if be { u16::from_be_bytes(pair) } else { u16::from_le_bytes(pair) }
    });
    char::decode_utf16(units).map(|r| r.unwrap_or(char::REPLACEMENT_CHARACTER)).collect()
}

/// Encode as UTF-16LE with BOM (like Python's `str.encode("utf-16")` on x86).
pub fn encode_utf16(text: &str) -> Vec<u8> {
    let mut out = vec![0xFF, 0xFE];
    for u in text.encode_utf16() {
        out.extend_from_slice(&u.to_le_bytes());
    }
    out
}

/// Replace `"key"="key"` with `"key"="value"` in a language file's text.
pub fn patch_language(text: &str, replacements: &[(&str, &str)]) -> Result<String> {
    let mut txt = text.to_owned();
    for (key, value) in replacements {
        let old = format!("\"{key}\"=\"{key}\"");
        if !txt.contains(&old) {
            return Err(Error::TextNotFound((*key).to_owned()));
        }
        txt = txt.replace(&old, &format!("\"{key}\"=\"{value}\""));
    }
    Ok(txt)
}

fn parent(path: &str) -> &str {
    path.rsplit_once('/').map(|(p, _)| p).filter(|p| !p.is_empty()).unwrap_or("/")
}

impl Rc8 {
    fn upload_text(&self, text: &str, remote: &str, mode: u32) -> Result<()> {
        self.upload(text.replace("\r\n", "\n").as_bytes(), remote, mode)
    }

    fn patched_language(&self, replacements: &[(&str, &str)]) -> Result<Vec<u8>> {
        let txt = decode_utf16(&self.read_file(LANG_EN)?);
        Ok(encode_utf16(&patch_language(&txt, replacements)?))
    }

    /// Change UI texts until the next reboot, e.g. `&[("PC Softphone", "My App")]`.
    /// Bind-mounts a patched copy of the English language file and, if `restart_ui`,
    /// restarts dskphone (screen blanks; blocks ~15 s). Returns the mount output.
    pub fn set_ui_text(&self, replacements: &[(&str, &str)], restart_ui: bool) -> Result<String> {
        self.run(&format!("umount {LANG_EN} 2>/dev/null; true"), Duration::from_millis(500))?;
        let data = self.patched_language(replacements)?;
        self.upload(&data, "/tmp/lang_en.lang", 0o644)?;
        let out = self.run(
            &format!("mount --bind /tmp/lang_en.lang {LANG_EN} && echo mounted"),
            Duration::from_millis(500),
        )?;
        if restart_ui {
            self.shell("(killall dskphone)")?;
            sleep(Duration::from_secs(15));
        }
        Ok(out.trim().to_owned())
    }

    /// Replace the "PC Softphone" caller label until the next reboot.
    pub fn set_softphone_label(&self, text: &str) -> Result<String> {
        self.set_ui_text(&[("PC Softphone", text)], true)
    }

    /// Install the boot hook and permanent customizations. Takes effect after a reboot.
    ///
    /// - `texts`: e.g. `&[("PC Softphone", "Trixcomm")]` → patched English language file
    /// - `files`: `(remote system path, local file)`, e.g. `(ICON_PC_CARD, "card.png")`
    ///
    /// Everything lives under `/config/custom/root/<path>` and is bind-mounted at boot.
    /// Replaces any previous customization. Returns the verification output.
    pub fn install_customization(&self, texts: &[(&str, &str)], files: &[(&str, &Path)]) -> Result<String> {
        self.run(
            &format!(
                "mount | grep ' /phone/' | cut -d' ' -f3 | while read m; do umount $m; done; \
                 rm -rf {CUSTOM_ROOT}; mkdir -p {CUSTOM_ROOT}"   // keeps callui, contacts, settings
            ),
            Duration::from_secs(1),
        )?;
        let mut uploads: Vec<(String, Vec<u8>)> = Vec::new();
        for (remote, local) in files {
            uploads.push(((*remote).to_owned(), std::fs::read(local)?));
        }
        if !texts.is_empty() {
            // original file: overlays were removed above
            uploads.push((LANG_EN.to_owned(), self.patched_language(texts)?));
        }
        let mut dirs: Vec<String> = uploads.iter().map(|(r, _)| parent(&format!("{CUSTOM_ROOT}{r}")).to_owned()).collect();
        dirs.sort();
        dirs.dedup();
        if !dirs.is_empty() {
            self.run(&format!("mkdir -p {}", dirs.join(" ")), Duration::from_millis(500))?;
        }
        for (remote, data) in &uploads {
            self.upload(data, &format!("{CUSTOM_ROOT}{remote}"), 0o644)?;
        }
        self.upload_text(PRE_SH, "/config/custom/pre.sh", 0o755)?;
        self.upload_text(HOOK_SH, "/config/simulator.sh", 0o755)?;
        let out = self.run(
            "chmod 755 /config/simulator.sh /config/custom/pre.sh; \
             sh -n /config/simulator.sh && sh -n /config/custom/pre.sh && echo HOOK_OK; \
             ls -la /config/simulator.sh; find /config/custom -type f; df /config; sync",
            Duration::from_millis(1500),
        )?;
        if !out.contains("HOOK_OK") {
            return Err(Error::HookVerification(out));
        }
        Ok(out)
    }

    /// (Re)install only `/config/simulator.sh` and verify it.
    pub fn update_boot_hook(&self) -> Result<String> {
        self.upload_text(HOOK_SH, "/config/simulator.sh", 0o755)?;
        let out = self.run(
            "chmod 755 /config/simulator.sh; sh -n /config/simulator.sh && echo HOOK_OK; sync",
            Duration::from_secs(1),
        )?;
        if !out.contains("HOOK_OK") {
            return Err(Error::HookVerification(out));
        }
        Ok(out)
    }

    /// Next boot only: start everything except the Yealink UI (flag deletes itself).
    pub fn boot_without_ui_once(&self) -> Result<String> {
        self.run(
            "mkdir -p /config/custom; touch /config/custom/no_ui_once; sync; ls -la /config/custom/no_ui_once",
            Duration::from_secs(1),
        )
    }

    /// Remove boot hook and customizations; the phone is stock again after the next reboot.
    pub fn uninstall_customization(&self) -> Result<String> {
        self.run("rm -f /config/simulator.sh; rm -rf /config/custom; sync; ls /config", Duration::from_secs(1))
    }

    /// Delete all screensaver images.
    pub fn clear_screensaver_images(&self) -> Result<String> {
        self.run(&format!("rm -f {SCREENSAVER_DIR}/*; sync; ls {SCREENSAVER_DIR}"), Duration::from_secs(1))
    }

    /// Add a screensaver image and enable the screensaver. Provide a **480×800 JPEG**
    /// (no resizing is done here). The screensaver cycles through all images in
    /// [`SCREENSAVER_DIR`]; call [`Rc8::clear_screensaver_images`] first to show only this one.
    pub fn set_screensaver_image(&self, jpeg: impl AsRef<Path>) -> Result<()> {
        let name = chrono::Local::now().format("%Y%m%d-%H%M%S.jpg");
        self.upload_file(jpeg, &format!("{SCREENSAVER_DIR}/{name}"), 0o744)?;
        self.set_setting("screensaver.mode", 1)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_roundtrip_and_patch() {
        let src = "\"PC Softphone\"=\"PC Softphone\"\r\n\"Cancel\"=\"Cancel\"\r\n";
        let bytes = encode_utf16(src);
        assert_eq!(&bytes[..2], &[0xFF, 0xFE]);
        let txt = decode_utf16(&bytes);
        assert_eq!(txt, src);
        let patched = patch_language(&txt, &[("PC Softphone", "Trixcomm")]).unwrap();
        assert!(patched.starts_with("\"PC Softphone\"=\"Trixcomm\""));
        assert!(matches!(patch_language(&txt, &[("Nope", "x")]), Err(Error::TextNotFound(_))));
    }

    #[test]
    fn parents() {
        assert_eq!(parent("/config/custom/root/phone/a.png"), "/config/custom/root/phone");
        assert_eq!(parent("/a"), "/");
    }
}
