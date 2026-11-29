//! Interactive test console (port of `yealink_mp45.py main()`).
//!
//! Keys: r = ring, a = answer, m = mute toggle, h = hold/resume, e = end call,
//!       t [HH:MM] = set clock, q = quit
//!
//! Quit Yealink USB Connect and Teams first.

use std::io::BufRead;
use std::sync::{Arc, Mutex};

use chrono::{Local, Timelike};
use yealink_mp45::{Event, Mp45};

fn main() -> yealink_mp45::Result<()> {
    let phone = Mp45::new()?;
    println!("MP45 HID collections:");
    for c in phone.collections() {
        println!("  iface={} usage_page={:#06X} usage={:#06X} path={:?}", c.interface, c.usage_page, c.usage, c.path);
    }

    let tel = Arc::new(Mutex::new(phone.open_telephony()?));
    let events = phone.listen()?;
    let tel2 = tel.clone();
    std::thread::spawn(move || {
        for ev in events {
            let mut t = tel2.lock().unwrap();
            if let Err(e) = t.follow(&ev) {
                eprintln!("  write failed: {e}");
            }
            match &ev {
                Event::HookChanged(h) => println!("{ev:?}  -> CALL {}", if *h { "ANSWERED / OFF-HOOK" } else { "ENDED / ON-HOOK" }),
                Event::MuteButton => println!("{ev:?}  -> MUTE {}", if t.is_muted() { "ON" } else { "OFF" }),
                Event::NumberDialed(n) => println!("  -> DIALED {n}"),
                _ => println!("{ev:?}"),
            }
        }
        println!("event stream ended (phone unplugged?)");
    });

    let mgmt = phone.open_management()?;
    mgmt.set_clock(None)?;
    println!("Clock synced. Type 't' to resync, or 't 12:34' to set a test time.");

    for line in std::io::stdin().lock().lines() {
        let k = line?.trim().to_lowercase();
        let mut t = tel.lock().unwrap();
        let res = match k.as_str() {
            "q" => break,
            "r" => t.ring(),
            "a" => t.answer(),
            "m" => t.toggle_mute(),
            "e" => t.end_call(),
            "h" => t.toggle_hold(),
            s if s.starts_with('t') => {
                let when = s[1..].trim().split_once(':').and_then(|(h, m)| {
                    let now = Local::now().naive_local();
                    now.with_hour(h.parse().ok()?)?.with_minute(m.parse().ok()?)
                });
                drop(t);
                mgmt.set_clock(when)?;
                println!("clock set");
                continue;
            }
            _ => continue,
        };
        match res {
            Ok(()) => println!("state -> {:#04X}", t.state()),
            Err(e) => println!("error: {e}"),
        }
    }
    Ok(())
}
