//! Radios over Bluetooth (LE): finding them nearby, finding one again by name (also after it was
//! renamed), and Meshtastic's Bluetooth link. macOS and Linux; Windows works the same way but is
//! marked experimental (untested). A radio takes one Bluetooth connection at a time: the phone app
//! has to let go of it first. Pairing (the PIN on the radio's screen, or MeshCore's 123456) is the
//! system's own dialog.
//!
//! Meshtastic's library has a Bluetooth link of its own, but on Linux it only finds radios that
//! are already paired; this one finds them by what they advertise, on every system.

use std::time::Duration;

use btleplug::api::{Central, CentralEvent, Manager as _, Peripheral as _, ScanFilter, WriteType};
use btleplug::platform::{Adapter, Manager, Peripheral, PeripheralId};
use futures::StreamExt;
use meshtastic::api::StreamHandle;
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::sync::OnceCell;
use trix_core::adapter::{AdapterError, Result};
use uuid::Uuid;

const MESHTASTIC_SERVICE: Uuid = Uuid::from_u128(0x6ba1b218_15a8_461f_9fa8_5dcae273eafd);
const FROMRADIO: Uuid = Uuid::from_u128(0x2c55e69e_4993_11ed_b878_0242ac120002);
const TORADIO: Uuid = Uuid::from_u128(0xf75c76d2_129e_4dad_a1dd_7866124401e7);
const FROMNUM: Uuid = Uuid::from_u128(0xed9da18c_a800_4f66_a670_aa7547e34453);
/// MeshCore's companion radios use the "Nordic UART" service (other devices do too).
const MESHCORE_SERVICE: Uuid = Uuid::from_u128(0x6e400001_b5a3_f393_e0a9_e50e24dcca9e);

/// How long a scan listens.
pub const SCAN: Duration = Duration::from_secs(5);

/// The stream framing Meshtastic uses over USB and the network (and what its library expects).
const MAGIC: [u8; 2] = [0x94, 0xc3];

/// The system's Bluetooth adapter (made once: on macOS each manager starts a thread of its own).
static ADAPTER: OnceCell<Adapter> = OnceCell::const_new();

/// Which device each radio's name was found on this run, to know it again under a new name.
static SEEN_AS: std::sync::Mutex<Option<std::collections::HashMap<String, PeripheralId>>> = std::sync::Mutex::new(None);

fn remember(name: &str, id: PeripheralId) {
    SEEN_AS.lock().unwrap().get_or_insert_with(Default::default).insert(name.to_owned(), id);
}

fn remembered(name: &str) -> Option<PeripheralId> {
    SEEN_AS.lock().unwrap().as_ref()?.get(name).cloned()
}

fn ble_err(e: impl std::fmt::Display) -> AdapterError {
    AdapterError::Network(format!("Bluetooth: {e}"))
}

async fn adapter() -> Result<&'static Adapter> {
    ADAPTER
        .get_or_try_init(|| async {
            let manager = Manager::new().await.map_err(ble_err)?;
            let adapter = manager.adapters().await.map_err(ble_err)?.into_iter().next().ok_or_else(|| AdapterError::Network("this computer has no Bluetooth (or it's off)".into()))?;
            // macOS turns Bluetooth on for the app a moment after asking: a scan right away
            // can come back empty.
            tokio::time::sleep(Duration::from_millis(800)).await;
            Ok(adapter)
        })
        .await
}

/// Which kind of radio to look for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Meshtastic,
    MeshCore,
}

/// What a nearby device advertises: is it a radio of this kind?
pub fn is_kind(kind: Kind, name: &str, services: &[Uuid]) -> bool {
    match kind {
        Kind::Meshtastic => services.contains(&MESHTASTIC_SERVICE),
        // The UART service is common; MeshCore's own name for its radios makes it sure.
        Kind::MeshCore => name.starts_with("MeshCore") || services.contains(&MESHCORE_SERVICE),
    }
}

/// Radios of this kind nearby, by name (MeshCore's own names first).
pub async fn scan(kind: Kind) -> Result<Vec<String>> {
    let found = scan_peripherals(kind, SCAN).await?;
    let mut names: Vec<String> = found.into_iter().map(|(name, _)| name).collect();
    names.sort_by_key(|n| (!n.starts_with("MeshCore"), n.to_lowercase()));
    names.dedup();
    Ok(names)
}

async fn scan_peripherals(kind: Kind, duration: Duration) -> Result<Vec<(String, Peripheral)>> {
    let adapter = adapter().await?;
    // No filter: on Linux (BlueZ) a service filter isn't reliable, and this sees both kinds.
    adapter.start_scan(ScanFilter::default()).await.map_err(ble_err)?;
    tokio::time::sleep(duration).await;
    let _ = adapter.stop_scan().await;
    let mut found = vec![];
    for peripheral in adapter.peripherals().await.map_err(ble_err)? {
        let Ok(Some(props)) = peripheral.properties().await else { continue };
        let Some(name) = props.local_name.filter(|n| !n.trim().is_empty()) else { continue };
        if is_kind(kind, &name, &props.services) {
            found.push((name, peripheral));
        }
    }
    Ok(found)
}

/// The radio to use when the one stored by name isn't seen: the same radio under a new name.
/// `same_device`: the name now on the device this radio was found on before (this run). A
/// Meshtastic radio's name ends in the last 4 digits of its address ("Heltec_a1b2"), which stay.
/// Never just another radio that happens to be around: connecting to someone else's radio makes
/// the system ask to pair with it (the caller still checks it's really the same radio).
pub fn pick(stored: &str, seen: &[String], same_device: Option<&str>) -> Option<String> {
    if seen.iter().any(|s| s == stored) {
        return Some(stored.to_owned());
    }
    if let Some(same) = same_device.filter(|d| seen.iter().any(|s| s == d)) {
        return Some(same.to_owned());
    }
    if let Some((_, suffix)) = stored.rsplit_once('_').filter(|(_, s)| s.len() == 4) {
        if let Some(same) = seen.iter().find(|s| s.rsplit_once('_').is_some_and(|(_, x)| x.eq_ignore_ascii_case(suffix))) {
            return Some(same.clone());
        }
    }
    None
}

/// Finds a radio by its name (or under a new one, see `pick`); the peripheral and its name now.
async fn find(kind: Kind, name: &str) -> Result<(Peripheral, String)> {
    let found = scan_peripherals(kind, SCAN).await?;
    let names: Vec<String> = found.iter().map(|(n, _)| n.clone()).collect();
    let before = remembered(name);
    let same_device = before.and_then(|id| found.iter().find(|(_, p)| p.id() == id).map(|(n, _)| n.clone()));
    let chosen = pick(name, &names, same_device.as_deref()).ok_or_else(|| AdapterError::Network(format!("{name} isn't in reach over Bluetooth (is it on, and not connected to a phone?)")))?;
    let peripheral = found.into_iter().find(|(n, _)| *n == chosen).map(|(_, p)| p).expect("picked from what was found");
    remember(name, peripheral.id());
    remember(&chosen, peripheral.id());
    Ok((peripheral, chosen))
}

/// A MeshCore radio's Bluetooth name now: the stored one, or its new name when it was renamed.
pub async fn meshcore_name(name: &str) -> Result<String> {
    // Seen right away: no need to scan for it twice (meshcore-rs scans again to connect).
    Ok(find(Kind::MeshCore, name).await?.1)
}

/// Connects to a Meshtastic radio over Bluetooth: a stream its library reads and writes like
/// USB, and the radio's name now.
pub async fn meshtastic(name: &str) -> Result<(StreamHandle<DuplexStream>, String)> {
    let (radio, name) = find(Kind::Meshtastic, name).await?;
    radio.connect().await.map_err(|e| AdapterError::Network(format!("Bluetooth: couldn't connect to {name} ({e}); pair it in the system's Bluetooth settings if it asks for a PIN")))?;
    let setup = async {
        radio.discover_services().await.map_err(ble_err)?;
        let chars = radio.characteristics();
        let find = |uuid| chars.iter().find(|c| c.uuid == uuid).cloned().ok_or_else(|| ble_err("not a Meshtastic radio (its service is missing)"));
        let (to, from, num) = (find(TORADIO)?, find(FROMRADIO)?, find(FROMNUM)?);
        radio.subscribe(&num).await.map_err(ble_err)?;
        Ok::<_, AdapterError>((to, from))
    };
    let (to, from) = match setup.await {
        Ok(chars) => chars,
        Err(e) => {
            let _ = radio.disconnect().await;
            return Err(e);
        }
    };
    let (client, server) = tokio::io::duplex(64 * 1024);
    tokio::spawn(bridge(radio, to, from, server));
    Ok((StreamHandle::from_stream(client), name))
}

/// Passes packets between the radio's characteristics and the stream: what's written to the
/// stream (framed) goes to "toradio"; "fromradio" is read until empty whenever the radio says it
/// has something ("fromnum"), after each write, and every few seconds to be sure.
async fn bridge(radio: Peripheral, to: btleplug::api::Characteristic, from: btleplug::api::Characteristic, mut server: DuplexStream) {
    let adapter = ADAPTER.get();
    let mut notifications = match radio.notifications().await {
        Ok(n) => n,
        Err(_) => return,
    };
    let mut events = match adapter {
        Some(a) => a.events().await.ok(),
        None => None,
    };
    let id = radio.id();
    let mut pending: Vec<u8> = vec![];
    let mut buf = vec![0u8; 4096];
    let mut poll = tokio::time::interval(Duration::from_secs(3));
    let drain = |radio: &Peripheral, from: &btleplug::api::Characteristic| {
        let (radio, from) = (radio.clone(), from.clone());
        async move {
            let mut packets = vec![];
            // A bound, in case the radio keeps answering.
            for _ in 0..512 {
                match radio.read(&from).await {
                    Ok(data) if !data.is_empty() => packets.push(data),
                    Ok(_) => break,
                    Err(e) => return Err(e),
                }
            }
            Ok(packets)
        }
    };
    loop {
        let read = tokio::select! {
            n = notifications.next() => match n {
                Some(_) => true,
                None => break,
            },
            n = server.read(&mut buf) => match n {
                Ok(0) | Err(_) => break, // the connection was closed on our side
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let mut failed = false;
                    for frame in take_frames(&mut pending) {
                        if radio.write(&to, &frame, WriteType::WithResponse).await.is_err() {
                            failed = true;
                            break;
                        }
                    }
                    if failed {
                        break;
                    }
                    true
                }
            },
            _ = poll.tick() => true,
            event = async { match events.as_mut() { Some(e) => e.next().await, None => std::future::pending().await } } => {
                if matches!(&event, Some(CentralEvent::DeviceDisconnected(p)) if *p == id) || event.is_none() {
                    break;
                }
                false
            }
        };
        if read {
            match drain(&radio, &from).await {
                Ok(packets) => {
                    for packet in packets {
                        if server.write_all(&frame(&packet)).await.is_err() {
                            let _ = radio.disconnect().await;
                            return;
                        }
                    }
                }
                Err(_) => break,
            }
        }
    }
    let _ = radio.disconnect().await;
}

/// One packet, framed for the stream.
fn frame(packet: &[u8]) -> Vec<u8> {
    let len = packet.len() as u16;
    let mut out = Vec::with_capacity(packet.len() + 4);
    out.extend_from_slice(&MAGIC);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(packet);
    out
}

/// The whole packets in what was written so far (the rest waits for more).
fn take_frames(pending: &mut Vec<u8>) -> Vec<Vec<u8>> {
    let mut frames = vec![];
    loop {
        // Skip anything before the next frame's start.
        match pending.windows(2).position(|w| w == MAGIC) {
            Some(0) => {}
            Some(at) => drop(pending.drain(..at)),
            None => {
                let keep = usize::from(pending.last() == Some(&MAGIC[0]));
                pending.drain(..pending.len() - keep);
                return frames;
            }
        }
        if pending.len() < 4 {
            return frames;
        }
        let len = u16::from_be_bytes([pending[2], pending[3]]) as usize;
        if pending.len() < 4 + len {
            return frames;
        }
        frames.push(pending[4..4 + len].to_vec());
        pending.drain(..4 + len);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_come_out_whole() {
        let mut pending = frame(b"hello");
        pending.extend_from_slice(&frame(b"mesh")[..3]);
        assert_eq!(take_frames(&mut pending), vec![b"hello".to_vec()]);
        pending.extend_from_slice(&frame(b"mesh")[3..]);
        assert_eq!(take_frames(&mut pending), vec![b"mesh".to_vec()]);
        assert!(pending.is_empty());
        // Noise before a frame is skipped.
        let mut pending = vec![1, 2, 3];
        pending.extend_from_slice(&frame(b"x"));
        assert_eq!(take_frames(&mut pending), vec![b"x".to_vec()]);
    }

    #[test]
    fn a_renamed_radio_is_found_again() {
        let seen = vec!["Anna_a1b2".to_owned(), "Bob_ffff".to_owned()];
        assert_eq!(pick("Anna_a1b2", &seen, None).as_deref(), Some("Anna_a1b2"));
        // Meshtastic: same address digits, new short name.
        assert_eq!(pick("Meshtastic_A1B2", &seen, None).as_deref(), Some("Anna_a1b2"));
        // Two around and no match: don't guess.
        assert_eq!(pick("MeshCore-Old", &seen, None), None);
        // The same device as before, renamed.
        let new = ["MeshCore-New".to_owned(), "MeshCore-Stranger".to_owned()];
        assert_eq!(pick("MeshCore-Old", &new, Some("MeshCore-New")).as_deref(), Some("MeshCore-New"));
        // Out of reach, someone else's radio around: not that one (it would ask to pair).
        assert_eq!(pick("MeshCore-Mine", &["MeshCore-Stranger".to_owned()], None), None);
    }

    #[test]
    fn kinds() {
        assert!(is_kind(Kind::Meshtastic, "x", &[MESHTASTIC_SERVICE]));
        assert!(!is_kind(Kind::Meshtastic, "MeshCore-x", &[]));
        assert!(is_kind(Kind::MeshCore, "MeshCore-Willem", &[]));
        assert!(!is_kind(Kind::MeshCore, "Headphones", &[]));
    }
}
