#!/bin/sh
# Try a USB phone or headset's call buttons and lights one by one (macOS), the way Trixcomm uses
# them: the standard HID telephony part (hook switch, mute, ring and call lights) that business
# phones and headsets share, plus a few experiments with the Teams/Yealink display reports.
#
#   apps/desktop/scripts/phone-test.sh            the first phone or headset found
#   apps/desktop/scripts/phone-test.sh yealink    one whose name contains "yealink"
#
# Run it in a terminal of your own (it reads commands as you type them). Built once with swiftc
# (Xcode's command line tools) into $TMPDIR/trixcomm-phone-test.
set -e
[ "$(uname)" = Darwin ] || { echo "This test is for macOS."; exit 1; }
dir="${TMPDIR:-/tmp}/trixcomm-phone-test"
mkdir -p "$dir"
cat > "$dir/main.swift.new" <<'SWIFT'
import Foundation
import IOKit.hid

setvbuf(stdout, nil, _IOLBF, 0)
let filter = CommandLine.arguments.dropFirst().first?.lowercased()

let buttons: [UInt32: String] = [0x20: "hook switch", 0x97: "line busy tone", 0x2F: "mute key", 0x21: "flash (hold) key",
                                 0x24: "redial key", 0x50: "speed dial key", 0x07: "programmable key"]
// The keypad's value: 1–9, 10 = *, 11 = #; 0 is both "0" and "nothing pressed" on the MP45.
let keypad = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "#"]
let lights: [(key: String, usage: UInt32, name: String)] = [
    ("o", 0x17, "off-hook (in a call)"), ("r", 0x18, "ring"), ("m", 0x09, "mute"), ("h", 0x20, "hold"), ("i", 0x21, "microphone"),
]

var device: IOHIDDevice?
var lightElements: [UInt32: IOHIDElement] = [:]
var lit = Set<UInt32>()
var last: [String: Int] = [:]

func failed(_ r: IOReturn) -> String { r == kIOReturnSuccess ? "" : " — failed (0x\(String(UInt32(bitPattern: r), radix: 16)))" }
func hex(_ bytes: [UInt8]) -> String { bytes.map { String(format: "%02x", $0) }.joined(separator: " ") }
func prop(_ d: IOHIDDevice, _ key: String) -> Any? { IOHIDDeviceGetProperty(d, key as CFString) }

func help() {
    print("""
    Commands (type one, then Enter):
      o  off-hook light (in a call)    r  ring          m  mute light
      h  hold                          i  microphone    0  all lights off
      s  which lights are on
      f  read the device's feature reports
      t <0|1> <text>    try: text for the display (report 0x15, up to 8 characters, flag 0 or 1)
      p <1-10> [0|1]    try: presence (report 0x14)
      x <hex bytes>     send a raw output report, report id first (e.g. x 02 01)
      ?  this list      q  quit (lights off)
    Each light command switches that light on or off. Presses on the phone show as they come (←).
    """)
}

func setLight(_ usage: UInt32, _ on: Bool, quiet: Bool = false) {
    guard let d = device else { print("  no phone connected"); return }
    guard let e = lightElements[usage] else { print("  this device has no such light"); return }
    if on { lit.insert(usage) } else { lit.remove(usage) }
    let r = IOHIDDeviceSetValue(d, e, IOHIDValueCreateWithIntegerValue(kCFAllocatorDefault, e, 0, on ? 1 : 0))
    if !quiet || r != kIOReturnSuccess {
        print("→ \(lights.first { $0.usage == usage }!.name): \(on ? "on" : "off")\(failed(r))")
    }
}

func status() {
    let names = lights.filter { lit.contains($0.usage) }.map { $0.name }
    print("  lights on: \(names.isEmpty ? "none" : names.joined(separator: ", "))")
}

func send(_ bytes: [UInt8]) {
    guard let d = device, let id = bytes.first else { print("  no phone connected"); return }
    if id == 0xC8 { print("  not 0xC8: that's the phone's settings and firmware channel"); return }
    var report = bytes
    let r = IOHIDDeviceSetReport(d, kIOHIDReportTypeOutput, CFIndex(id), &report, report.count)
    print("→ report \(hex(bytes))\(failed(r))")
}

func readFeatures() {
    guard let d = device else { print("  no phone connected"); return }
    let elements = (IOHIDDeviceCopyMatchingElements(d, nil, IOOptionBits(kIOHIDOptionsTypeNone)) as? [IOHIDElement] ?? [])
        .filter { IOHIDElementGetType($0) == kIOHIDElementTypeFeature }
    // Each report's size from its fields (macOS hands back more than the report holds).
    var bits: [UInt32: Int] = [:]
    for e in elements { bits[IOHIDElementGetReportID(e), default: 0] += Int(IOHIDElementGetReportSize(e) * IOHIDElementGetReportCount(e)) }
    if bits.isEmpty { print("  no feature reports"); return }
    let maxSize = prop(d, kIOHIDMaxFeatureReportSizeKey) as? Int ?? 64
    for (id, size) in bits.sorted(by: { $0.key < $1.key }) {
        var buf = [UInt8](repeating: 0, count: 1024)
        var len = CFIndex(buf.count)
        let r = IOHIDDeviceGetReport(d, kIOHIDReportTypeFeature, CFIndex(id), &buf, &len)
        print(String(format: "  feature 0x%02X: ", id) + (r == kIOReturnSuccess ? hex(Array(buf.prefix(min(len, 1 + (size + 7) / 8, maxSize)))) : failed(r)))
    }
}

func attach(_ d: IOHIDDevice) {
    let name = prop(d, kIOHIDProductKey) as? String ?? "?"
    if device != nil { return }
    if let f = filter, !name.lowercased().contains(f) { return }
    device = d
    lightElements = [:]
    let elements = IOHIDDeviceCopyMatchingElements(d, nil, IOOptionBits(kIOHIDOptionsTypeNone)) as? [IOHIDElement] ?? []
    for e in elements where IOHIDElementGetType(e) == kIOHIDElementTypeOutput && IOHIDElementGetUsagePage(e) == 0x08 {
        let usage = IOHIDElementGetUsage(e)
        if lightElements[usage] == nil { lightElements[usage] = e }
    }
    let vendor = prop(d, kIOHIDVendorIDKey) as? Int ?? 0, product = prop(d, kIOHIDProductIDKey) as? Int ?? 0
    let found = lights.filter { lightElements[$0.usage] != nil }.map { $0.name }
    print(String(format: "Found: %@ (%04x:%04x). Lights: ", name, vendor, product) + (found.isEmpty ? "none" : found.joined(separator: ", ")))
    IOHIDDeviceRegisterInputValueCallback(d, { _, _, _, value in onValue(value) }, nil)
    // Back after a disconnect: what was on goes on again.
    for usage in lit { setLight(usage, true, quiet: true) }
}

func onValue(_ value: IOHIDValue) {
    let e = IOHIDValueGetElement(value)
    let page = IOHIDElementGetUsagePage(e), usage = IOHIDElementGetUsage(e)
    let v = IOHIDValueGetIntegerValue(value)
    let id = "\(page):\(usage):\(IOHIDElementGetReportID(e))"
    let pressed = IOHIDElementIsRelative(e) && v != 0
    if last[id] == v && !pressed { return }
    let first = last[id] == nil
    last[id] = v
    if page == 0x0B && usage == 0xFFFFFFFF {
        if v > 0 && v < keypad.count { print("← keypad \(keypad[v])") }
    } else if page == 0x0B, let name = buttons[usage] {
        if usage == 0x20 { print("← hook switch: \(v != 0 ? "off-hook (picked up / call key)" : "on-hook (hung up)")") }
        else if v != 0 { print("← \(name)\(usage == 0x97 ? ": on" : "")") }
        else if usage == 0x97 && !first { print("← line busy tone: off") }
    } else if page == 0x0B && (0xB0...0xBB).contains(usage) {
        // The keypad's own elements; the array value above already says which key.
    } else if page == 0xFF99 && usage == 0x04 {
        if v != 0 { print("← Teams button") }
    } else if page == 0x0C && (usage == 0xE9 || usage == 0xEA) {
        if v != 0 { print("← volume \(usage == 0xE9 ? "up" : "down")") }
    } else if v != 0 || !first {
        print(String(format: "← page 0x%X usage 0x%X = %d", page, usage, v))
    }
}

func command(_ line: String) {
    let words = line.split(separator: " ").map(String.init)
    guard let cmd = words.first else { return }
    if let light = lights.first(where: { $0.key == cmd }) {
        setLight(light.usage, !lit.contains(light.usage))
        return
    }
    switch cmd {
    case "0": for usage in lit { setLight(usage, false) }
    case "s": status()
    case "f": readFeatures()
    case "t":
        guard words.count >= 3, let flag = UInt8(words[1]) else { print("  t <0|1> <text>"); return }
        let units = Array(words[2...].joined(separator: " ").utf16.prefix(8))
        var bytes: [UInt8] = [0x15, flag != 0 ? 0x80 : 0]
        for i in 0..<8 { let u = i < units.count ? units[i] : 0; bytes += [UInt8(u & 0xFF), UInt8(u >> 8)] }
        send(bytes)
    case "p":
        guard words.count >= 2, let n = UInt8(words[1]), (1...10).contains(n) else { print("  p <1-10> [0|1]"); return }
        let flag = words.count > 2 && words[2] != "0"
        send([0x14, n, flag ? 0x80 : 0])
    case "x":
        let bytes = words.dropFirst().compactMap { UInt8($0, radix: 16) }
        if bytes.count != words.count - 1 || bytes.isEmpty { print("  x <hex bytes>, e.g. x 02 01"); return }
        send(bytes)
    case "?", "help": help()
    case "q": quit()
    default: print("  unknown command (? for the list)")
    }
}

func quit() -> Never {
    for usage in lit { setLight(usage, false, quiet: true) }
    exit(0)
}

let manager = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
IOHIDManagerSetDeviceMatching(manager, [kIOHIDPrimaryUsagePageKey: 0x0B] as CFDictionary)
IOHIDManagerRegisterDeviceMatchingCallback(manager, { _, _, _, d in attach(d) }, nil)
IOHIDManagerRegisterDeviceRemovalCallback(manager, { _, _, _, d in
    if let current = device, CFEqual(current, d) {
        device = nil
        print("… phone disconnected (waiting for it to come back)")
    }
}, nil)
IOHIDManagerScheduleWithRunLoop(manager, CFRunLoopGetMain(), CFRunLoopMode.defaultMode.rawValue)
let opened = IOHIDManagerOpen(manager, IOOptionBits(kIOHIDOptionsTypeNone))
if opened != kIOReturnSuccess { print("Couldn't open HID devices\(failed(opened))") }

help()
DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
    if device == nil { print("No phone or headset found yet (waiting; plug one in).") }
}

signal(SIGINT, SIG_IGN)
let interrupt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
interrupt.setEventHandler { quit() }
interrupt.resume()

DispatchQueue.global().async {
    while let line = readLine() {
        DispatchQueue.main.async { command(line.trimmingCharacters(in: .whitespaces)) }
    }
    DispatchQueue.main.async { quit() }
}
CFRunLoopRun()
SWIFT
if ! cmp -s "$dir/main.swift.new" "$dir/main.swift" || [ ! -x "$dir/phone-test" ]; then
  mv "$dir/main.swift.new" "$dir/main.swift"
  echo "Building the test (once)…"
  swiftc -O "$dir/main.swift" -o "$dir/phone-test"
else
  rm "$dir/main.swift.new"
fi
exec "$dir/phone-test" "$@"
