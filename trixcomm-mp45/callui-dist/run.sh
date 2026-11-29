#!/bin/sh
# callui supervisor, started by the boot hook INSTEAD of /boot/script/phoneapp.sh (stock UI).
# Restarts callui when it exits; 3 quick failures (< 60 s each) in a row -> fall back to the stock UI.
D=/config/custom/callui
LOG=/tmp/callui.log
export LD_LIBRARY_PATH=/phone/lib:/usr/lib:/boot/lib
echo "callui supervisor start $(date)" > $LOG
sleep 4                                   # let usbserver / ipvpserver come up
fails=0
while [ $fails -lt 3 ]; do
    if [ -f /config/custom/stock_ui ]; then break; fi
    t0=$(cut -d. -f1 /proc/uptime)
    $D/callui 0 >> $LOG 2>&1
    rc=$?
    t1=$(cut -d. -f1 /proc/uptime)
    echo "callui exited rc=$rc after $((t1 - t0)) s" >> $LOG
    if [ $((t1 - t0)) -lt 60 ]; then fails=$((fails + 1)); else fails=0; fi
    sleep 2
done
echo "FALLBACK to stock UI $(date)" >> $LOG
exec /boot/script/phoneapp.sh
