MP45 custom UI (callui) - install package
=========================================
Needs Python 3.8+ and hidapi:   pip install hidapi
Quit Teams / Yealink USB Connect first (they hold the phone's HID interface).

  python install_callui.py              install (or update) callui + boot hook, then reboot the phone
  python install_callui.py --status     what is installed / which UI boots
  python install_callui.py --stock      boot the stock Yealink/Teams UI (callui stays installed)
  python install_callui.py --callui     boot callui again
  python install_callui.py --uninstall  remove callui (contacts/settings kept), stock UI after reboot
  add --no-reboot to skip the reboot

Safety: if callui crashes 3 times within a minute each, the phone falls back to the stock UI
by itself. The management channel (this script) keeps working in every mode.
Rebuild from source: see ../src (build_dist.py, Zig cross-compiler, MP45_NOTES.md).
