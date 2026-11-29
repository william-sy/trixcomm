#!/usr/bin/env python3
"""Install / update / switch the MP45 custom UI (callui). Works on Windows and macOS (and Linux).
Needs: pip install hidapi   — and quit Teams / Yealink USB Connect first.

  python install_callui.py              install or update, then reboot the phone
  python install_callui.py --status     show what is installed and which UI boots
  python install_callui.py --stock      boot the stock UI (callui stays installed)
  python install_callui.py --callui     boot callui again
  python install_callui.py --uninstall  remove callui (contacts and settings are kept)
  --no-reboot                           don't reboot afterwards
"""
import argparse, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
try:
    import hid
except ImportError:
    sys.exit("hidapi is missing: pip install hidapi")
import yealink_mp45 as y


def open_mgmt():
    devs = [d for d in hid.enumerate(y.VID, y.PID) if d["usage_page"] == 0xFF00]
    if not devs:
        sys.exit("MP45 not found (plugged in? Teams / USB Connect closed?)")
    d = hid.device()
    d.open_path(devs[0]["path"])
    return d


def status(d):
    out = y.run_on_phone(d, "cat /phone/version 2>/dev/null | grep -i firmware; "
                            "[ -x /config/simulator.sh ] && echo hook: installed || echo hook: MISSING; "
                            "grep -q CALLUI /config/simulator.sh 2>/dev/null && echo hook: callui-aware || echo hook: old; "
                            "[ -x /config/custom/callui/callui ] && echo callui: installed || echo callui: not installed; "
                            "[ -f /config/custom/stock_ui ] && echo next boot: stock UI || echo next boot: callui if installed; "
                            "ps | grep -q '[c]allui 0' && echo running now: callui || echo running now: not callui; "
                            "grep -c . /config/custom/contacts.txt 2>/dev/null | sed 's/^/contacts: /'; "
                            "cat /config/custom/callui.conf 2>/dev/null", 1.5)
    print(out.strip())


def main():
    ap = argparse.ArgumentParser(description="MP45 custom UI installer")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--status", action="store_true")
    g.add_argument("--stock", action="store_true")
    g.add_argument("--callui", action="store_true")
    g.add_argument("--uninstall", action="store_true")
    ap.add_argument("--no-reboot", action="store_true")
    a = ap.parse_args()
    d = open_mgmt()
    if a.status:
        return status(d)
    if a.stock:
        print(y.set_ui_mode(d, "stock").strip())
    elif a.callui:
        print(y.set_ui_mode(d, "callui").strip())
    elif a.uninstall:
        print(y.uninstall_callui(d).strip())
    else:
        print("installing callui ...")
        print(y.install_callui(d, HERE, ui="callui").strip())
    if a.no_reboot:
        print("done - reboot the phone to apply")
        return
    print("rebooting the phone (back in ~60-90 s) ...")
    y.reboot(d)
    time.sleep(2)


if __name__ == "__main__":
    main()
