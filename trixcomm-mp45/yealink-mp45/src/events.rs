//! Input events from the phone, read on background threads.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvError, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use hidapi::HidDevice;

use crate::device::{usage_page, Mp45};
use crate::telephony::{keypad_char, TelephonyInput, REPORT_ID as TELEPHONY_REPORT};
use crate::{Error, Result};

/// Pause after the last keypad press before a dialed number counts as complete.
pub const DIAL_TIMEOUT: Duration = Duration::from_millis(300);

/// Report ID of the Teams button (page 0xFF99, input): `9B 01 00` down, `9B 00 00` up.
pub const TEAMS_BUTTON_REPORT: u8 = 0x9B;
/// Report ID of the consumer volume buttons: `01 01` up, `01 02` down.
pub const VOLUME_REPORT: u8 = 0x01;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Volume {
    Up,
    Down,
}

/// Something the user did on the phone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// Hook switch changed: `true` = off-hook (handset lifted / call answered on the phone).
    /// Also sent once for the first telephony report after [`Mp45::listen`].
    HookChanged(bool),
    /// "Line busy" input bit changed (set while off-hook; meaning unclear).
    LineBusy(bool),
    /// Mute button pressed. It is a toggle: track the mute state yourself
    /// (or call [`crate::Telephony::follow`]).
    MuteButton,
    Flash,
    Redial,
    SpeedDial,
    ProgrammableButton,
    /// A single keypad press (`0`–`9`, `*`, `#`). **During an active call this is a DTMF
    /// digit** (the custom UI sends each key press as one press/release while off-hook):
    /// send it as DTMF into the call.
    Key(char),
    /// The user placed a call: the phone sends the whole number as a burst of
    /// keypad presses, collected until a [`DIAL_TIMEOUT`] pause. Only meaningful when no call
    /// is active — during a call, ignore it and use [`Event::Key`] (DTMF) instead.
    NumberDialed(String),
    /// Teams button: `true` = pressed, `false` = released.
    TeamsButton(bool),
    /// Volume button pressed.
    Volume(Volume),
    /// Any other input report (raw bytes, report ID first).
    Report(Vec<u8>),
}

/// Collects the keypad burst into a number.
#[derive(Debug, Default)]
pub struct DialCollector {
    buf: String,
    last_press: Option<Instant>,
    last_key: u8,
}

impl DialCollector {
    /// Feed a keypad value; returns the character for a new press.
    pub fn feed(&mut self, value: u8, now: Instant) -> Option<char> {
        let mut pressed = None;
        if value != 0 && value != self.last_key {
            let c = keypad_char(value).unwrap_or('?');
            self.buf.push(c);
            self.last_press = Some(now);
            pressed = Some(c);
        }
        self.last_key = value;
        pressed
    }

    /// Returns the number once the burst is over.
    pub fn poll(&mut self, now: Instant) -> Option<String> {
        match self.last_press {
            Some(t) if !self.buf.is_empty() && now.duration_since(t) > DIAL_TIMEOUT => {
                self.last_press = None;
                Some(std::mem::take(&mut self.buf))
            }
            _ => None,
        }
    }
}

/// Stateful decoder turning raw input reports into [`Event`]s (edge detection,
/// dial collection). Used by the listener threads; public for custom read loops.
#[derive(Debug, Default)]
pub struct InputDecoder {
    last_telephony: Option<u16>,
    last_volume: u8,
    dial: DialCollector,
}

impl InputDecoder {
    pub fn decode(&mut self, report: &[u8], now: Instant, out: &mut Vec<Event>) {
        let Some(&rid) = report.first() else { return };
        match rid {
            TELEPHONY_REPORT if report.len() >= 3 => {
                let bits = u16::from_le_bytes([report[1], report[2]]);
                let cur = TelephonyInput::from_bits(bits);
                let prev = self.last_telephony.map(TelephonyInput::from_bits);
                let p = prev.unwrap_or_default();
                if prev.is_none() || cur.hook != p.hook {
                    out.push(Event::HookChanged(cur.hook));
                }
                if prev.is_some() && cur.line_busy != p.line_busy {
                    out.push(Event::LineBusy(cur.line_busy));
                }
                let edges = [
                    (cur.mute_button, p.mute_button, Event::MuteButton),
                    (cur.flash, p.flash, Event::Flash),
                    (cur.redial, p.redial, Event::Redial),
                    (cur.speed_dial, p.speed_dial, Event::SpeedDial),
                    (cur.programmable_button, p.programmable_button, Event::ProgrammableButton),
                ];
                for (now_set, was_set, ev) in edges {
                    if now_set && !was_set {
                        out.push(ev);
                    }
                }
                if let Some(c) = self.dial.feed(cur.keypad, now) {
                    out.push(Event::Key(c));
                }
                self.last_telephony = Some(bits);
            }
            TEAMS_BUTTON_REPORT if report.len() >= 2 => {
                out.push(Event::TeamsButton(report[1] & 1 != 0));
            }
            VOLUME_REPORT if report.len() >= 2 => {
                let v = report[1];
                let rising = v & !self.last_volume;
                if rising & 1 != 0 {
                    out.push(Event::Volume(Volume::Up));
                }
                if rising & 2 != 0 {
                    out.push(Event::Volume(Volume::Down));
                }
                self.last_volume = v;
            }
            _ => out.push(Event::Report(report.to_vec())),
        }
    }

    /// Call regularly (every ~100 ms) to emit [`Event::NumberDialed`].
    pub fn poll(&mut self, now: Instant, out: &mut Vec<Event>) {
        if let Some(n) = self.dial.poll(now) {
            out.push(Event::NumberDialed(n));
        }
    }
}

/// Background readers for the telephony, consumer and 0xFF99 collections.
/// Dropping it stops the threads.
pub struct EventListener {
    rx: Receiver<Event>,
    stop: Arc<AtomicBool>,
    threads: Vec<JoinHandle<()>>,
}

impl EventListener {
    pub(crate) fn start(phone: &Mp45) -> Result<Self> {
        let (tx, rx) = mpsc::channel();
        let stop = Arc::new(AtomicBool::new(false));
        let mut threads = Vec::new();
        let mut have_telephony = false;
        let mut opened = Vec::new();
        for c in phone.collections() {
            let wanted = matches!(
                c.usage_page,
                usage_page::TELEPHONY | usage_page::CONSUMER | usage_page::SFB
            );
            if !wanted {
                // 0xFF00 must stay free for RC8 replies; 0xFF30 only mirrors 0x02.
                continue;
            }
            // macOS lists every collection of an interface under the same path (one IOHIDDevice
            // that delivers all its input reports): one reader per path, or every event comes
            // once per collection.
            if opened.contains(&c.path) {
                have_telephony |= c.usage_page == usage_page::TELEPHONY;
                continue;
            }
            // Windows keeps some collections (e.g. Consumer) for itself: skip those.
            let Ok(dev) = phone.api().open_path(&c.path) else { continue };
            have_telephony |= c.usage_page == usage_page::TELEPHONY;
            opened.push(c.path.clone());
            threads.push(spawn_reader(dev, tx.clone(), stop.clone()));
        }
        if !have_telephony {
            stop.store(true, Ordering::Relaxed);
            return Err(Error::CollectionNotFound(usage_page::TELEPHONY));
        }
        Ok(Self { rx, stop, threads })
    }

    pub fn recv(&self) -> Option<Event> {
        self.rx.recv().ok()
    }

    /// `Ok(None)` on timeout, `Err` once all reader threads have exited (phone unplugged).
    pub fn recv_timeout(&self, timeout: Duration) -> std::result::Result<Option<Event>, RecvError> {
        match self.rx.recv_timeout(timeout) {
            Ok(e) => Ok(Some(e)),
            Err(RecvTimeoutError::Timeout) => Ok(None),
            Err(RecvTimeoutError::Disconnected) => Err(RecvError),
        }
    }

    pub fn try_recv(&self) -> Option<Event> {
        self.rx.try_recv().ok()
    }

    /// The raw channel, e.g. to forward into an async runtime.
    pub fn receiver(&self) -> &Receiver<Event> {
        &self.rx
    }
}

impl Iterator for EventListener {
    type Item = Event;
    fn next(&mut self) -> Option<Event> {
        self.recv()
    }
}

impl Drop for EventListener {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        for t in self.threads.drain(..) {
            let _ = t.join();
        }
    }
}

fn spawn_reader(dev: HidDevice, tx: Sender<Event>, stop: Arc<AtomicBool>) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut buf = [0u8; 1025];
        let mut decoder = InputDecoder::default();
        let mut events = Vec::new();
        while !stop.load(Ordering::Relaxed) {
            // Collections without input reports (first 0xFF99) error out: just stop.
            let Ok(n) = dev.read_timeout(&mut buf, 100) else { return };
            let now = Instant::now();
            if n > 0 {
                decoder.decode(&buf[..n], now, &mut events);
            }
            decoder.poll(now, &mut events);
            for e in events.drain(..) {
                if tx.send(e).is_err() {
                    return;
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tel(hook: bool, keypad: u16, extra: u16) -> Vec<u8> {
        let v = hook as u16 | (keypad << 7) | extra;
        vec![0x02, v as u8, (v >> 8) as u8]
    }

    #[test]
    fn dial_burst() {
        let mut d = InputDecoder::default();
        let mut out = Vec::new();
        let t0 = Instant::now();
        // 0612345678 -> 1,7,2,3,4,5,6,7,8,9
        for k in [1, 7, 2, 3, 4, 5, 6, 7, 8, 9] {
            d.decode(&tel(true, k, 0), t0, &mut out);
            d.decode(&tel(true, 0, 0), t0, &mut out);
        }
        d.poll(t0 + Duration::from_millis(100), &mut out);
        assert!(!out.iter().any(|e| matches!(e, Event::NumberDialed(_))));
        d.poll(t0 + Duration::from_millis(400), &mut out);
        assert_eq!(out.first(), Some(&Event::HookChanged(true)));
        assert_eq!(out.last(), Some(&Event::NumberDialed("0612345678".into())));
        assert_eq!(out.iter().filter(|e| matches!(e, Event::Key(_))).count(), 10);
    }

    #[test]
    fn edges() {
        let mut d = InputDecoder::default();
        let mut out = Vec::new();
        let t = Instant::now();
        d.decode(&tel(false, 0, 0), t, &mut out);
        d.decode(&tel(true, 0, 0x04), t, &mut out);
        d.decode(&tel(true, 0, 0x04), t, &mut out); // held: no second press
        d.decode(&tel(true, 0, 0), t, &mut out);
        d.decode(&[0x9B, 1, 0], t, &mut out);
        d.decode(&[0x01, 2], t, &mut out);
        d.decode(&[0x01, 0], t, &mut out);
        assert_eq!(
            out,
            vec![
                Event::HookChanged(false),
                Event::HookChanged(true),
                Event::MuteButton,
                Event::TeamsButton(true),
                Event::Volume(Volume::Down),
            ]
        );
    }
}
