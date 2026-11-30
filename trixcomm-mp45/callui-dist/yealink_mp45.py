"""
Yealink MP45 (VID 0x6993 / PID 0xB088) - minimal HID telephony driver.
Layout decoded from 1.pcapng (HID report descriptor, interface 3).

    pip install hidapi
    python yealink_mp45.py

Keys while running:  r = ring, a = answer, m = mute toggle, h = hold/resume,
                     e = end call, t [HH:MM] = set clock, q = quit

IMPORTANT: quit Yealink USB Connect (and Teams) first - they drive the same call
state and overwrite yours.
"""
import threading
import hid

VID, PID = 0x6993, 0xB088

# --- Interface 3, Telephony page (0x0B) / Headset (0x05), Report ID 0x02 ---
# INPUT  (2 bytes after ID), little-endian 16-bit, LSB first:
#   bit0 Hook Switch (absolute: 1 = off-hook/answered)
#   bit1 Line Busy Tone (absolute)
#   bit2 Phone Mute   (relative: 1 = button pressed -> toggle mute yourself)
#   bit3 Flash        (relative)
#   bit4 Redial       (relative)
#   bit5 Speed Dial   (relative)
#   bit6 Programmable Button 1
#   bit7-10 Telephony keypad (0..11), array
# OUTPUT (1 byte after ID) - drives the phone's call screen (confirmed, led.py v4):
LED_OFF_HOOK = 0x01   # active call
LED_MUTE     = 0x02   # muted (only together with OFF_HOOK)
LED_RING     = 0x04   # incoming call, phone rings
LED_HOLD     = 0x08   # on hold - must be sent WITHOUT OFF_HOOK (0x09 is ignored)
LED_MIC      = 0x10   # no visible effect
# Send it as a control SET_REPORT (HidD_SetOutputReport) like Teams does.
# Typical states:  idle 0x00, ringing 0x04, active 0x01, muted 0x03, hold 0x08

# --- Interface 3, Consumer page (0x0C), Report ID 0x01 ---
#   bit0 Volume Up, bit1 Volume Down  (Windows usually grabs this collection)

# --- Interface 3, Vendor page 0xFF30, Report ID 0x04 ---
# Mirrors report 0x02 plus extra vendor bits (0xFDFF, 0x2A, 0xFAFF). Not seen yet.

# --- Interface 3, Vendor page 0xFF99, Report ID 0x9B (input, 3 bytes) ---
#   9B 01 00 = Teams button down, 9B 00 00 = up   (confirmed in 2.pcapng)
# Date/time (0x15?) and display name (0xC8?) were never sent by Teams - unknown.


# --- Yealink "RC8" management protocol (from 3.pcapng, Yealink USB Connect) ---
# Interface 3, usage page 0xFF00, Report 0xC8, 1024-byte packets:
#   C8 | channel | len u16 | cmd | 02 | txn u16 | payload_len u32 | p1 u32 | p2 u32 | payload
#   channel 0x13 cmd 0x16 = run shell command on the phone (Linux), no reply.
#   channel 0x11 cmd 0x06/0x07 = config get/set (e.g. idle_displayname.mode).
def send_shell(mgmt_dev, command: str):
    import random, struct
    payload = command.encode() + b"\0"
    body = struct.pack("<BBHIII", 0x16, 0x02, random.randint(0, 0xFFFF),
                       len(payload), 0, 0) + payload
    pkt = bytes([0xC8, 0x13]) + struct.pack("<H", len(body)) + body
    mgmt_dev.write(pkt.ljust(1024, b"\0"))


def set_clock(mgmt_dev, when=None):
    """Set the phone's date/time exactly like Yealink USB Connect does."""
    import datetime
    when = when or datetime.datetime.now()
    # usbserver intercepts commands that START with "date -s " and parses them itself
    # (USB Connect format MMDDhhmmYYYY.ss, year ends up 1970). Wrapping the command
    # in ( ) sends it to the real busybox date, which sets the full date incl. year.
    send_shell(mgmt_dev, when.strftime("(date -s '%Y-%m-%d %H:%M:%S')"))


# Framing: byte after C8 = 0x10 | 1 (first fragment) | 2 (last fragment).
# Big messages are split into 1020-byte pieces; the u16 "len" of fragment i is
# (body bytes sent so far) + 4*i. Single-packet messages use 0x13.
def _send_msg(dev, cmd, p1, p2, payload, plen=None):
    import random, struct
    txn = random.randint(0, 0xFFFF)
    plen = len(payload) if plen is None else plen
    body = struct.pack("<BBHIII", cmd, 0x02, txn, plen, p1, p2) + payload
    chunks = [body[i:i + 1020] for i in range(0, len(body), 1020)]
    sent = 0
    for i, c in enumerate(chunks):
        sent += len(c)
        flag = 0x10 | (1 if i == 0 else 0) | (2 if i == len(chunks) - 1 else 0)
        pkt = bytes([0xC8, flag]) + struct.pack("<H", sent + 4 * i) + c
        dev.write(pkt.ljust(1024, b"\0"))
    return txn


def _recv_msg(dev, cmd, timeout=2.0):
    """Collect fragments until a full reply with this cmd arrives -> (p1, p2, payload)."""
    import struct, time
    end, buf = time.time() + timeout, b""
    while time.time() < end:
        r = dev.read(1025, timeout_ms=200)
        if not r or r[0] != 0xC8 or (r[1] & 0xF0) != 0x10:
            continue  # ignore 0x3B "setting changed" notifications etc.
        r = bytes(r)
        if r[1] & 1:
            buf = b""
        buf += r[4:1024]
        if r[1] & 2:
            c, _, _, plen, p1, p2 = struct.unpack("<BBHIII", buf[:16])
            if c == cmd:
                return p1, p2, buf[16:16 + plen]
            buf = b""
    raise TimeoutError(f"no reply to cmd 0x{cmd:02X}")


def _cfg(dev, cmd, key, value="", keylen=32):
    payload = key.encode().ljust(keylen, b"\0") + value.encode()
    _send_msg(dev, cmd, 0x11, 0, payload.ljust(0x800, b"\0"))
    _, _, data = _recv_msg(dev, cmd)
    return data[keylen:].split(b"\0", 1)[0].decode(errors="replace")


# Keys seen in Yealink USB Connect (3.pcapng):
#   local_time.time_format 0/1, local_time.date_format 0/1, theme.mode 0/1,
#   speaker.volume, keypad_tone.enable, features.pre_dial_tone.enable,
#   voice.ringtone.usb_ring_type ("Default:Ring3.wav"), voice.ringtone.usb_ring_volume,
#   idle_displayname.mode, phone_setting.backlight_time (s), screensaver.mode,
#   screensaver.wait_time (s), voice.tns.enable, voice.ans_nb.enable,
#   features.acoustic_shield.mode/level, comf_noise.enable, base_audio.play,
#   features.auto_dial.enable, syslog.log_level, ethaddr (read only)
#   phone_setting.active_backlight_level -> uses get/set_backlight() below
#   Power LED (the red LED top-right), all 0/1:
#   phone_setting.common_power_led_enable (on when idle),
#   phone_setting.talk_and_dial_power_led_enable, phone_setting.ring_power_led_flash_enable,
#   phone_setting.mute_power_led_flash_enable, phone_setting.hold_and_held_power_led_flash_enable,
#   phone_setting.missed_call_power_led_flash.enable, phone_setting.mail_power_led_flash_enable,
#   phone_setting.voice_mail_power_led_flash_enable
# cmd 0x06/0x07 have a 32-byte key field; 0x35/0x36 are the same with a 128-byte
# key field (needed for long keys, works for all keys).
def get_setting(dev, key):
    if len(key) < 32:
        return _cfg(dev, 0x06, key)
    return _cfg(dev, 0x35, key, keylen=128)


def set_setting(dev, key, value):
    if len(key) < 32:
        return _cfg(dev, 0x07, key, str(value))
    return _cfg(dev, 0x36, key, str(value), keylen=128)


def get_backlight(dev):
    return _cfg(dev, 0x35, "phone_setting.active_backlight_level", keylen=128)


def set_backlight(dev, level):
    return _cfg(dev, 0x36, "phone_setting.active_backlight_level", str(level), keylen=128)


def upload_file(dev, local_path, remote_path, mode=0o744):
    """Copy a file onto the phone: open(0x01), 0x03, write(0x05) in 2 KB, close(0x02).
    NOTE: the phone does not overwrite an existing file, so the target is deleted first."""
    import time
    data = open(local_path, "rb").read()
    send_shell(dev, f"(rm -f '{remote_path}')")
    time.sleep(0.4)
    path = remote_path.encode()
    _send_msg(dev, 0x01, len(path), mode, path.ljust(256, b"\0"))
    handle, _, _ = _recv_msg(dev, 0x01)
    _send_msg(dev, 0x03, handle, 0, b"\0" * 8)
    _recv_msg(dev, 0x03)
    for i in range(0, len(data), 0x800):
        chunk = data[i:i + 0x800]
        _send_msg(dev, 0x05, handle, len(chunk), chunk)
        _recv_msg(dev, 0x05)
    _send_msg(dev, 0x02, handle, 0, b"")
    _recv_msg(dev, 0x02)


def read_file(dev, remote_path, chunk=1000):
    """Read a file from the phone: open(0x01), 0x03, read(0x04) in chunks, close(0x02)."""
    path = remote_path.encode()
    _send_msg(dev, 0x01, len(path), 0o744, path.ljust(256, b"\0"))
    handle, _, _ = _recv_msg(dev, 0x01)
    _send_msg(dev, 0x03, handle, 0, b"\0" * 8)
    _recv_msg(dev, 0x03)
    out = b""
    while True:
        _send_msg(dev, 0x04, handle, chunk, b"\0" * 0x800)
        _, n, data = _recv_msg(dev, 0x04)
        out += data[:n]
        if n < chunk:
            break
    _send_msg(dev, 0x02, handle, 0, b"")
    _recv_msg(dev, 0x02)
    return out


def run_on_phone(dev, command, wait=1.0):
    """Run a shell command on the phone (root) and return its output."""
    import time
    send_shell(dev, f"({command}) > /tmp/.mp45_out 2>&1")
    time.sleep(wait)
    return read_file(dev, "/tmp/.mp45_out").decode(errors="replace")


def set_ui_text(dev, replacements, restart_ui=True):
    """Change texts in the phone UI, e.g. {"PC Softphone": "My App"}.
    Overlays a patched copy of the English language file via bind mount (RAM only,
    undone by a phone reboot) and restarts the UI process (screen blanks ~15 s;
    phoneapp.sh respawns dskphone). Username/presence must be re-sent afterwards."""
    import os, tempfile, time
    lang = "/phone/resource/system/language/000.GUI.English.lang"
    run_on_phone(dev, f"umount {lang} 2>/dev/null; true", 0.5)
    txt = read_file(dev, lang).decode("utf-16")
    for key, value in replacements.items():
        old = f'"{key}"="{key}"'
        if old not in txt:
            raise KeyError(f"text {key!r} not found in language file")
        txt = txt.replace(old, f'"{key}"="{value}"')
    tmp = os.path.join(tempfile.gettempdir(), "mp45_lang.lang")
    open(tmp, "wb").write(txt.encode("utf-16"))
    upload_file(dev, tmp, "/tmp/lang_en.lang", mode=0o644)
    print(run_on_phone(dev, f"mount --bind /tmp/lang_en.lang {lang} && echo mounted", 0.5).strip())
    if restart_ui:
        send_shell(dev, "(killall dskphone)")
        time.sleep(15)


# --- Persistent customization via the boot hook -----------------------------------
# /boot/script/phone.sh runs /config/simulator.sh INSTEAD of the normal startup.
# Our hook runs /config/custom/pre.sh (max 3 s, background) and then ALWAYS the
# original startup. /config survives reboots; undo with uninstall_customization().
HOOK_SH = """#!/bin/sh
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
"""

PRE_SH = """#!/bin/sh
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
"""


def _upload_text(dev, text, remote, mode):
    import os, tempfile
    tmp = os.path.join(tempfile.gettempdir(), "mp45_upload.tmp")
    open(tmp, "wb").write(text.replace("\r\n", "\n").encode())
    upload_file(dev, tmp, remote, mode=mode)


LANG_EN = "/phone/resource/system/language/000.GUI.English.lang"
WALLPAPER_1 = "/phone/resource/system/wallpaper/bg_1.jpg"          # default idle background (480x800 JPEG)
ICON_PC_CARD = "/phone/resource/system/theme/head/card_usb_pc.png"  # 68x68 PNG
ICON_PC_SMALL = "/phone/resource/system/theme/head/call_device_usb_pc.png"  # 40x40 PNG


def install_customization(dev, texts=None, files=None):
    """Install the boot hook + permanent customizations. Takes effect after a reboot.
      texts: {"PC Softphone": "Trixcomm"}            -> patched English language file
      files: {WALLPAPER_1: r"C:\\path\\bg.jpg", ...} -> any system file replaced by a local file
    Everything lives under /config/custom/root/<path> and is bind-mounted at boot."""
    import os, posixpath, tempfile
    root = "/config/custom/root"
    run_on_phone(dev, "mount | grep ' /phone/' | cut -d' ' -f3 | while read m; do umount $m; done; "
                      f"rm -rf {root}; mkdir -p {root}", 1)      # keep callui, contacts, settings
    uploads = dict(files or {})
    if texts:
        txt = read_file(dev, LANG_EN).decode("utf-16")      # original (overlays removed above)
        for key, value in texts.items():
            old = f'"{key}"="{key}"'
            if old not in txt:
                raise KeyError(f"text {key!r} not found in language file")
            txt = txt.replace(old, f'"{key}"="{value}"')
        tmp = os.path.join(tempfile.gettempdir(), "mp45_lang.lang")
        open(tmp, "wb").write(txt.encode("utf-16"))
        uploads[LANG_EN] = tmp
    dirs = sorted({posixpath.dirname(root + p) for p in uploads})
    run_on_phone(dev, "mkdir -p " + " ".join(dirs), 0.5)
    for remote, local in uploads.items():
        upload_file(dev, local, root + remote, mode=0o644)
    _upload_text(dev, PRE_SH, "/config/custom/pre.sh", 0o755)
    _upload_text(dev, HOOK_SH, "/config/simulator.sh", 0o755)
    out = run_on_phone(dev, "chmod 755 /config/simulator.sh /config/custom/pre.sh; "
                            "sh -n /config/simulator.sh && sh -n /config/custom/pre.sh && echo HOOK_OK; "
                            "ls -la /config/simulator.sh; find /config/custom -type f; df /config; sync", 1.5)
    if "HOOK_OK" not in out:
        raise RuntimeError("hook verification failed:\n" + out)
    return out


def update_boot_hook(dev):
    """(Re)install only /config/simulator.sh from HOOK_SH and verify it."""
    _upload_text(dev, HOOK_SH, "/config/simulator.sh", 0o755)
    out = run_on_phone(dev, "chmod 755 /config/simulator.sh; sh -n /config/simulator.sh && echo HOOK_OK; sync", 1)
    if "HOOK_OK" not in out:
        raise RuntimeError("hook verification failed:\n" + out)
    return out


CALLUI_DIR = "/config/custom/callui"


def install_callui(dev, dist_dir, ui="callui"):
    """Install the custom UI from a dist folder (callui, run.sh, logo.png, icons/*.png) + the boot hook.
    ui: "callui" (default) or "stock" (keep it installed but boot the stock UI). Takes effect after a reboot."""
    import os
    need = ["callui", "run.sh", "logo.png"]
    missing = [f for f in need if not os.path.isfile(os.path.join(dist_dir, f))]
    if missing or not os.path.isdir(os.path.join(dist_dir, "icons")):
        raise FileNotFoundError(f"dist folder incomplete, missing {missing or ['icons/']}")
    run_on_phone(dev, f"rm -rf {CALLUI_DIR}.new; mkdir -p {CALLUI_DIR}.new/icons", 0.5)
    upload_file(dev, os.path.join(dist_dir, "callui"), f"{CALLUI_DIR}.new/callui", mode=0o755)
    with open(os.path.join(dist_dir, "run.sh"), encoding="utf-8") as f:
        _upload_text(dev, f.read(), f"{CALLUI_DIR}.new/run.sh", 0o755)
    upload_file(dev, os.path.join(dist_dir, "logo.png"), f"{CALLUI_DIR}.new/logo.png", mode=0o644)
    for name in sorted(os.listdir(os.path.join(dist_dir, "icons"))):
        if name.endswith(".png"):
            upload_file(dev, os.path.join(dist_dir, "icons", name), f"{CALLUI_DIR}.new/icons/{name}", mode=0o644)
    out = run_on_phone(dev, f"chmod 755 {CALLUI_DIR}.new/callui {CALLUI_DIR}.new/run.sh; "
                            f"sh -n {CALLUI_DIR}.new/run.sh && echo RUN_OK; "
                            f"rm -rf {CALLUI_DIR}.old; [ -d {CALLUI_DIR} ] && mv {CALLUI_DIR} {CALLUI_DIR}.old; "
                            f"mv {CALLUI_DIR}.new {CALLUI_DIR} && rm -rf {CALLUI_DIR}.old; "
                            f"ls -la {CALLUI_DIR}; echo icons: $(ls {CALLUI_DIR}/icons | grep -c png); sync", 2)
    if "RUN_OK" not in out:
        raise RuntimeError("run.sh verification failed:\n" + out)
    update_boot_hook(dev)
    set_ui_mode(dev, ui)
    return out


def set_ui_mode(dev, ui):
    """Which UI boots next: "callui" (custom, if installed) or "stock" (Yealink/Teams UI). Reboot to apply."""
    if ui not in ("callui", "stock"):
        raise ValueError('ui must be "callui" or "stock"')
    cmd = "rm -f /config/custom/stock_ui" if ui == "callui" else "mkdir -p /config/custom; touch /config/custom/stock_ui"
    return run_on_phone(dev, cmd + "; sync; ls /config/custom", 1)


def uninstall_callui(dev):
    """Remove the custom UI (contacts/settings kept); the stock UI boots after the next reboot."""
    return run_on_phone(dev, f"rm -rf {CALLUI_DIR} {CALLUI_DIR}.new {CALLUI_DIR}.old; sync; ls /config/custom", 1)


def reboot(dev):
    """Reboot the phone (USB disconnects for ~60 s)."""
    send_shell(dev, "(sleep 1; reboot) &")


def boot_without_ui_once(dev):
    """Next boot only: start everything except the Yealink UI (flag deletes itself at boot)."""
    return run_on_phone(dev, "mkdir -p /config/custom; touch /config/custom/no_ui_once; sync; ls -la /config/custom/no_ui_once", 1)


CALLUI_CONF = "/config/custom/callui.conf"


def _update_callui_conf(dev, updates):
    """Merge key=value updates into callui.conf (other keys kept); callui applies changes within ~2 s."""
    try:
        old = read_file(dev, CALLUI_CONF).decode("utf-8", "replace")
    except Exception:
        old = ""
    conf = {}
    for line in old.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            conf[k.strip()] = v.strip()
    conf.update({k: str(v) for k, v in updates.items()})
    body = "\\n".join(f"{k}={v}" for k, v in conf.items())
    return run_on_phone(dev, f"mkdir -p /config/custom; printf '{body}\\n' > {CALLUI_CONF}.tmp; "
                             f"mv {CALLUI_CONF}.tmp {CALLUI_CONF}; sync; cat {CALLUI_CONF}", 1)


def set_screen(dev, dim_after=30, off_after=60, level=30, dim_level=5):
    """Custom UI (callui) screen settings, persisted in /config/custom/callui.conf and picked up within ~2 s.
    dim_after / off_after: idle seconds before dimming / screen off (0 = never); level / dim_level: backlight 0..100."""
    vals = {"level": level, "dim_level": dim_level, "dim": dim_after, "off": off_after}
    for k, v in vals.items():
        if not isinstance(v, int) or not 0 <= v <= 86400:
            raise ValueError(f"{k} must be an int 0..86400")
    return _update_callui_conf(dev, vals)


def set_teams_key(dev, mode="both"):
    """Custom UI (callui) Teams key: "both" (tell the PC + toggle Contacts when idle), "pc" (only the PC
    gets the press, report 0x9B) or "contacts" (only the phone's Contacts screen). Persistent, live."""
    if mode not in ("both", "pc", "contacts"):
        raise ValueError('mode must be "both", "pc" or "contacts"')
    return _update_callui_conf(dev, {"teams_key": mode})


RING_LIGHTS = ["blink", "chase", "bounce", "sparkle", "alternate", "off", "custom"]


def set_ring_lights(dev, mode="blink", pattern=None, demo=False):
    """Custom UI (callui) LED show while ringing: one of RING_LIGHTS. Persistent, live.
    pattern (implies mode "custom"): "<leds>:<ms>,..." max 32 steps of 80-5000 ms, leds = any of
    P(ower) S(peaker) H(eadset) M(ute) T(eams), A = all, - = none, e.g. "S:120,H:120,M:120,T:120,-:300".
    demo: play it for 6 s now (when idle)."""
    import re, time
    if pattern is not None:
        if not re.fullmatch(r"(?:[PSHMTA]+|-):\d{2,4}(?:,(?:[PSHMTA]+|-):\d{2,4}){0,31}", pattern) or len(pattern) > 380:
            raise ValueError("bad pattern, expected e.g. 'S:120,HM:200,-:300'")
        mode = "custom"
    if mode not in RING_LIGHTS:
        raise ValueError(f"mode must be one of {RING_LIGHTS}")
    updates = {"ring_lights": mode}
    if pattern is not None:
        updates["ring_pattern"] = pattern
    if demo:
        updates["lights_demo"] = int(time.time()) % 1000000
    return _update_callui_conf(dev, updates)


STOCK_RINGTONES = ["Ring1.wav", "Ring2.wav", "Ring3.wav", "Ring4.wav", "Ring5.wav"]


def _wav_16k_mono(path):
    """Read a PCM WAV and return 16 kHz / 16-bit / mono WAV bytes (the phone's ringtone format)."""
    import io, struct, wave
    with wave.open(path, "rb") as w:
        ch, width, rate, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        raw = w.readframes(n)
    if width not in (1, 2, 4):
        raise ValueError("unsupported WAV sample width (use 8/16/32-bit PCM)")
    fmt = {1: "B", 2: "h", 4: "i"}[width]
    samples = struct.unpack(f"<{len(raw) // width}{fmt}", raw)
    scale = {1: lambda s: (s - 128) << 8, 2: lambda s: s, 4: lambda s: s >> 16}[width]
    mono = [sum(scale(s) for s in samples[i:i + ch]) // ch for i in range(0, len(samples), ch)]
    if rate != 16000 and mono:                                   # linear resample
        out_n = max(1, len(mono) * 16000 // rate)
        step = (len(mono) - 1) / max(1, out_n - 1)
        res = []
        for i in range(out_n):
            p = i * step; j = int(p); f = p - j
            b = mono[j + 1] if j + 1 < len(mono) else mono[j]
            res.append(int(mono[j] + (b - mono[j]) * f))
        mono = res
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
        w.writeframes(struct.pack(f"<{len(mono)}h", *(max(-32768, min(32767, s)) for s in mono)))
    return buf.getvalue()


def set_ringtone(dev, ringtone=None, volume=None):
    """Custom UI (callui) ringtone and/or ring volume (0..15), persistent.
    ringtone: a stock name (STOCK_RINGTONES, e.g. 'Ring1.wav') or a local .wav file path, which is converted
    to 16 kHz mono and uploaded to /config/custom/ringtones/."""
    import os, re, tempfile
    updates = {}
    if ringtone is not None:
        if os.path.isfile(ringtone):
            name = re.sub(r"[^A-Za-z0-9._-]", "_", os.path.splitext(os.path.basename(ringtone))[0])[:40] + ".wav"
            fd, tmp = tempfile.mkstemp(suffix=".wav")
            with os.fdopen(fd, "wb") as f:
                f.write(_wav_16k_mono(ringtone))
            try:
                run_on_phone(dev, "mkdir -p /config/custom/ringtones", 0.5)
                upload_file(dev, tmp, f"/config/custom/ringtones/{name}", mode=0o644)
            finally:
                os.remove(tmp)
        elif ringtone in STOCK_RINGTONES:
            name = ringtone
        else:
            raise ValueError(f"{ringtone!r} is neither a local .wav file nor one of {STOCK_RINGTONES}")
        updates["ringtone"] = name
    if volume is not None:
        if not isinstance(volume, int) or not 0 <= volume <= 15:
            raise ValueError("volume must be an int 0..15")
        updates["ring_volume"] = volume
    return _update_callui_conf(dev, updates) if updates else ""


def set_contacts(dev, contacts):
    """Custom UI (callui) phone book: list of (name, number). Stored as /config/custom/contacts.txt
    (UTF-8, 'name<TAB>number' per line, order kept); callui reloads it when the Contacts screen opens."""
    import os, tempfile
    lines = []
    for name, number in contacts:
        name, number = str(name).replace("\t", " ").strip(), str(number).strip()
        if any(c in name + number for c in "\r\n") or not number:
            raise ValueError(f"bad contact {name!r} {number!r}")
        lines.append(f"{name}\t{number}\n")
    fd, tmp = tempfile.mkstemp(suffix=".txt")
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        f.writelines(lines)
    try:
        run_on_phone(dev, "mkdir -p /config/custom", 0.5)
        upload_file(dev, tmp, "/config/custom/contacts.txt", mode=0o644)
    finally:
        os.remove(tmp)
    return len(lines)


def set_contact_photo(dev, number, image_path):
    """Photo for a number (JPEG or PNG, square, ~200x200 is plenty) shown on call screens and in Contacts."""
    import re
    if not re.fullmatch(r"[0-9+*#A-Za-z@._-]{1,31}", number):
        raise ValueError("number has characters not allowed in a file name")
    ext = "png" if image_path.lower().endswith(".png") else "jpg"
    run_on_phone(dev, f"mkdir -p /config/custom/photos; rm -f '/config/custom/photos/{number}.jpg' "
                      f"'/config/custom/photos/{number}.png'", 0.5)
    upload_file(dev, image_path, f"/config/custom/photos/{number}.{ext}", mode=0o644)


def uninstall_customization(dev):
    """Remove boot hook and customizations; phone is stock again after the next reboot."""
    return run_on_phone(dev, "rm -f /config/simulator.sh; rm -rf /config/custom; sync; "
                             "ls /config", 1)


def set_softphone_label(dev, text):
    """Replace the 'PC Softphone' caller label, e.g. set_softphone_label(mgmt, 'My App')."""
    set_ui_text(dev, {"PC Softphone": text})


def clear_screensaver_images(dev):
    """Delete all screensaver images (the screensaver is a slideshow of all files in the folder)."""
    return run_on_phone(dev, "rm -f /data/userdata/screensaver/*; sync; ls /data/userdata/screensaver", 1)


def set_screensaver_image(dev, image_path, size=(480, 800)):
    """Upload a picture as screensaver (USB Connect used 240x400; the screen is 480x800)."""
    import datetime, os, tempfile
    src = image_path
    try:  # resize/convert if Pillow is installed
        from PIL import Image
        img = Image.open(image_path).convert("RGB").resize(size)
        src = os.path.join(tempfile.gettempdir(), "mp45_screensaver.jpg")
        img.save(src, "JPEG", quality=90)
    except ImportError:
        pass
    name = datetime.datetime.now().strftime("%Y%m%d-%H%M%S.jpg")
    upload_file(dev, src, "/data/userdata/screensaver/" + name)
    set_setting(dev, "screensaver.mode", 1)


# --- Call screen / speaker LED (0xFF99 collection, report 0x13, 18-byte writes) ---
# Confirmed on the device: value in bits 3-6 of byte 1.
CALL_NO_CHANGE, CALL_IDLE, CALL_READY = 0, 1, 2   # names from the firmware's enum
CALL_OUTGOING, CALL_INCOMING, CALL_ACTIVE, CALL_HOLD, CALL_ENDED = 3, 4, 5, 6, 7
# 0 = "no change" (state stays!). End a call with CALL_ENDED, then CALL_IDLE.


def open_call_ui():
    """Return the 0xFF99 collection that accepts report 0x13 writes."""
    for d in hid.enumerate(VID, PID):
        if d["usage_page"] != 0xFF99:
            continue
        h = hid.device()
        h.open_path(d["path"])
        try:
            if h.write(bytes([0x13] + [0] * 17)) > 0:
                return h
        except OSError:
            pass
    raise OSError("call UI collection not found")


def set_call_state(ui_dev, state):
    ui_dev.write(bytes([0x13, (state & 0x0F) << 3]).ljust(18, b"\0"))


# --- Skype-for-Business display protocol (decoded from the phone's own usbserver) ---
# 0x14 = display field index, 0x15 = character report (Last bit + 8 UTF-16 chars),
# 0x16 = presence icon. All on the same 0xFF99 collection, 18-byte writes.
FIELD_USER_NAME, FIELD_USER_STATUS, FIELD_DATE, FIELD_TIME, FIELD_CALL_STATUS = 1, 2, 3, 4, 5
FIELD_PARTY_NAME, FIELD_PARTY_TITLE, FIELD_SUBJECT, FIELD_DURATION, FIELD_NUMBER = 6, 7, 8, 9, 10
# (field numbers after USER_NAME follow the firmware's enum order - only USER_NAME confirmed)

PRESENCE_ONLINE, PRESENCE_IDLE, PRESENCE_BUSY, PRESENCE_BUSY_IDLE = 1, 2, 3, 4
PRESENCE_AWAY, PRESENCE_DND, PRESENCE_OFFLINE, PRESENCE_ONLINE_IDLE = 5, 6, 7, 8


def set_display_text(ui_dev, field, text):
    """Write text into a display field, e.g. set_display_text(ui, FIELD_USER_NAME, 'Jane')."""
    import time
    ui_dev.write(bytes([0x14, field, 0]).ljust(18, b"\0"))
    data = text.encode("utf-16-le")
    chunks = [data[i:i + 16] for i in range(0, len(data), 16)] or [b""]
    for i, c in enumerate(chunks):
        last = 0x80 if i == len(chunks) - 1 else 0x00
        ui_dev.write(bytes([0x15, last]) + c.ljust(16, b"\0"))
        time.sleep(0.02)


def incoming_call(ui_dev, name, number=""):
    """Show the incoming-call screen with caller name (initials avatar is automatic).
    The name must be sent AFTER the incoming screen (before it, the phone drops it:
    'call display incoming not active'). Ring separately with ring()."""
    set_call_state(ui_dev, CALL_INCOMING)
    set_display_text(ui_dev, FIELD_PARTY_NAME, name or number or "Unknown")
    if number:
        set_display_text(ui_dev, FIELD_NUMBER, number)


def finish_call(ui_dev):
    """Clear the call screen: CALL_ENDED (shows ~2 s) then CALL_IDLE."""
    import time
    set_call_state(ui_dev, CALL_ENDED)
    time.sleep(1.5)
    set_call_state(ui_dev, CALL_IDLE)


def set_presence(ui_dev, presence):
    ui_dev.write(bytes([0x16, presence & 0x0F, 0]).ljust(18, b"\0"))


def find_paths():
    devs = hid.enumerate(VID, PID)
    for d in devs:
        print(f"  iface={d['interface_number']} usage_page=0x{d['usage_page']:04X} "
              f"usage=0x{d['usage']:04X} path={d['path']!r}")
    tel = next((d["path"] for d in devs if d["usage_page"] == 0x0B), None)
    vend = next((d["path"] for d in devs if d["usage_page"] == 0xFF30), None)
    return tel, vend


def decode_telephony(data):
    v = data[1] | (data[2] << 8)
    return {
        "hook": bool(v & 0x01),
        "busy": bool(v & 0x02),
        "mute_btn": bool(v & 0x04),
        "flash": bool(v & 0x08),
        "redial": bool(v & 0x10),
        "speed_dial": bool(v & 0x20),
        "prog_btn": bool(v & 0x40),
        "keypad": (v >> 7) & 0x0F,
    }


# Dialing on the phone: when the user places the call, the phone sends the whole
# number as a burst of keypad presses (value = digit + 1, 0 = released).
# Confirmed on the device: 0612345678 -> 1,7,2,3,4,5,6,7,8,9 and "*#" -> 11,12.
KEYPAD_CHARS = {i + 1: str(i) for i in range(10)} | {11: "*", 12: "#"}
_dial_buf = ""
_dial_last = 0.0
_last_key = 0


def on_number_dialed(number):
    """Override/replace this in your own software: place the call to `number`."""
    print(f"  -> DIALED {number}")


def _feed_keypad(value):
    global _dial_buf, _dial_last, _last_key
    import time
    if value and value != _last_key:
        _dial_buf += KEYPAD_CHARS.get(value, "?")
        _dial_last = time.time()
    _last_key = value


def _dial_flusher():
    global _dial_buf
    import time
    while True:
        time.sleep(0.1)
        if _dial_buf and time.time() - _dial_last > 0.3:  # burst over
            number, _dial_buf = _dial_buf, ""
            on_number_dialed(number)


class TelephonyOut:
    """Writes output reports via HidD_SetOutputReport (control pipe), as Teams does."""

    def __init__(self, path):
        import sys
        if sys.platform != "win32":
            # macOS/Linux: plain hidapi write (on macOS this is IOHIDDeviceSetReport(output)).
            # UNTESTED on the phone - on Windows the interrupt-pipe write was unreliable.
            self._hid = hid.device()
            self._hid.open_path(path)
            self.write = lambda data: self._hid.write(bytes(data))
            return
        import ctypes
        from ctypes import wintypes
        self._c, self._w = ctypes, wintypes
        self._k32, self._hid = ctypes.windll.kernel32, ctypes.windll.hid
        self._k32.CreateFileW.restype = wintypes.HANDLE
        p = path.decode() if isinstance(path, bytes) else path
        self._h = self._k32.CreateFileW(p, 0xC0000000, 3, None, 3, 0, None)
        if self._h in (None, wintypes.HANDLE(-1).value):
            raise OSError("could not open telephony collection for writing")

    def write(self, data):
        buf = (self._c.c_ubyte * len(data))(*data)
        if not self._hid.HidD_SetOutputReport(self._w.HANDLE(self._h), buf, len(data)):
            raise OSError(f"SetOutputReport failed, err {self._k32.GetLastError()}")


tel = None          # telephony read handle (hid.device)
tel_out = None      # telephony write handle (TelephonyOut)
leds = 0            # current output-report state
last_hook = None


def set_leds(value):
    global leds
    leds = value
    tel_out.write([0x02, leds])


# High-level call control
def ring():          set_leds(LED_RING)
def answer():        set_leds(LED_OFF_HOOK)
def hold():          set_leds(LED_HOLD)
def end_call():      set_leds(0)
def toggle_mute():
    if leds & LED_OFF_HOOK:
        set_leds(leds ^ LED_MUTE)


def reader(dev, name):
    global last_hook
    while True:
        try:
            data = dev.read(1025, timeout_ms=500)
        except OSError:
            # Some collections (e.g. first 0xFF99 one) have no input reports.
            print(f"  [{name}] no input reports - not listening on it")
            return
        if not data:
            continue
        rid = data[0]
        line = f"[{name}] raw={bytes(data).hex(' ')}"
        if rid == 0x02:
            t = decode_telephony(data)
            line += f"  {t}"
            _feed_keypad(t["keypad"])
            # Teams behaviour (2.pcapng): echo hook state back as the Off-Hook LED.
            if t["hook"] != last_hook:
                last_hook = t["hook"]
                answer() if t["hook"] else end_call()
                line += "  -> CALL " + ("ANSWERED / OFF-HOOK" if t["hook"] else "ENDED / ON-HOOK")
            if t["mute_btn"]:  # relative: each press toggles
                toggle_mute()
                line += f"  -> MUTE {'ON' if leds & LED_MUTE else 'OFF'}"
        elif rid == 0x9B:  # vendor page 0xFF99 - Teams button (confirmed in 2.pcapng)
            line += "  TEAMS BUTTON " + ("DOWN" if data[1] & 1 else "UP")
        elif rid == 0x01 and len(data) > 1:
            if data[1] & 1:
                line += "  VOLUME UP"
            if data[1] & 2:
                line += "  VOLUME DOWN"
        print(line)


def main():
    print("MP45 HID collections:")
    tel_path, _ = find_paths()
    if not tel_path:
        raise SystemExit("Telephony collection not found - is the MP45 plugged in?")

    global tel, tel_out
    tel = hid.device()
    tel.open_path(tel_path)
    tel_out = TelephonyOut(tel_path)
    threading.Thread(target=reader, args=(tel, "tel"), daemon=True).start()
    threading.Thread(target=_dial_flusher, daemon=True).start()

    # Listen on every other collection too (0xFF30, 0xFF99 = Teams page, 0xFF00 ...)
    for d in hid.enumerate(VID, PID):
        if d["path"] == tel_path:
            continue
        try:
            dev = hid.device()
            dev.open_path(d["path"])
            name = f"if{d['interface_number']}/0x{d['usage_page']:04X}"
            threading.Thread(target=reader, args=(dev, name), daemon=True).start()
        except OSError as e:  # Windows keeps some (e.g. Consumer) for itself
            print(f"  could not open 0x{d['usage_page']:04X}: {e}")

    mgmt = hid.device()
    mgmt.open_path(next(d["path"] for d in hid.enumerate(VID, PID)
                        if d["usage_page"] == 0xFF00))
    set_clock(mgmt)
    print("Clock synced. Type 't' to resync, or 't 12:34' to set a test time.")

    keymap = {"r": ring, "a": answer, "m": toggle_mute, "e": end_call,
              "h": lambda: answer() if leds & LED_HOLD else hold()}
    while True:
        k = input().strip().lower()
        if k == "q":
            break
        if k.startswith("t"):
            import datetime
            when = None
            if len(k) > 2:
                hh, mm = map(int, k[2:].split(":"))
                when = datetime.datetime.now().replace(hour=hh, minute=mm)
            set_clock(mgmt, when)
            print("clock set")
            continue
        if k in keymap:
            keymap[k]()
            print(f"state -> 0x{leds:02X}")


if __name__ == "__main__":
    main()
