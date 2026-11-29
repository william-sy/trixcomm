//! Yealink "RC8" management protocol (report 0xC8, page 0xFF00, 1024-byte packets).
//!
//! Frame: `C8 | flag | len u16 | cmd | 02 | txn u16 | payload_len u32 | p1 u32 | p2 u32 | payload`
//! - flag = `0x10 | 1 (first) | 2 (last)`; a single packet uses `0x13`.
//! - Messages are split into 1020-byte fragments; `len` of fragment *i* is
//!   (body bytes sent so far) + 4·i.
//! - Device notifications use flag `0x3B` (e.g. "setting changed") and are ignored.

use std::path::Path;
use std::sync::atomic::{AtomicU16, Ordering};
use std::thread::sleep;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use hidapi::HidDevice;

use crate::{Error, Result};

pub const REPORT_ID: u8 = 0xC8;
pub const PACKET_LEN: usize = 1024;
const FRAGMENT_LEN: usize = 1020;
const HEADER_LEN: usize = 16;

/// RC8 command codes.
pub mod cmd {
    pub const FILE_OPEN: u8 = 0x01;
    pub const FILE_CLOSE: u8 = 0x02;
    pub const FILE_SEEK0: u8 = 0x03;
    pub const FILE_READ: u8 = 0x04;
    pub const FILE_WRITE: u8 = 0x05;
    pub const CONFIG_GET: u8 = 0x06;
    pub const CONFIG_SET: u8 = 0x07;
    /// Run a shell command as root (no reply). Commands **starting** with
    /// `date -s ` are intercepted by usbserver: wrap them in parentheses.
    pub const SHELL: u8 = 0x16;
    pub const CONFIG_GET_LONG: u8 = 0x35;
    pub const CONFIG_SET_LONG: u8 = 0x36;
    pub const LIST_SCREENSAVERS: u8 = 0x37;
}

/// Reply to an RC8 request.
#[derive(Debug, Clone)]
pub struct Reply {
    pub p1: u32,
    pub p2: u32,
    pub payload: Vec<u8>,
}

/// Split one RC8 message into 1024-byte packets.
pub fn frame(command: u8, txn: u16, payload_len: u32, p1: u32, p2: u32, payload: &[u8]) -> Vec<[u8; PACKET_LEN]> {
    let mut body = Vec::with_capacity(HEADER_LEN + payload.len());
    body.push(command);
    body.push(0x02);
    body.extend_from_slice(&txn.to_le_bytes());
    body.extend_from_slice(&payload_len.to_le_bytes());
    body.extend_from_slice(&p1.to_le_bytes());
    body.extend_from_slice(&p2.to_le_bytes());
    body.extend_from_slice(payload);

    let chunks: Vec<&[u8]> = body.chunks(FRAGMENT_LEN).collect();
    let n = chunks.len();
    let mut sent = 0usize;
    chunks
        .into_iter()
        .enumerate()
        .map(|(i, c)| {
            sent += c.len();
            let flag = 0x10 | u8::from(i == 0) | (u8::from(i == n - 1) << 1);
            let mut pkt = [0u8; PACKET_LEN];
            pkt[0] = REPORT_ID;
            pkt[1] = flag;
            pkt[2..4].copy_from_slice(&((sent + 4 * i) as u16).to_le_bytes());
            pkt[4..4 + c.len()].copy_from_slice(c);
            pkt
        })
        .collect()
}

/// Reassembles fragments into complete messages.
#[derive(Debug, Default)]
pub struct Reassembler {
    buf: Vec<u8>,
}

impl Reassembler {
    /// Feed one input report; returns `(cmd, reply)` when a message is complete.
    pub fn feed(&mut self, report: &[u8]) -> Option<(u8, Reply)> {
        if report.len() < 4 || report[0] != REPORT_ID || report[1] & 0xF0 != 0x10 {
            return None; // 0x3B notifications etc.
        }
        if report[1] & 1 != 0 {
            self.buf.clear();
        }
        self.buf.extend_from_slice(&report[4..report.len().min(PACKET_LEN)]);
        if report[1] & 2 == 0 || self.buf.len() < HEADER_LEN {
            return None;
        }
        let b = std::mem::take(&mut self.buf);
        let u32_at = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
        let plen = u32_at(4) as usize;
        let end = (HEADER_LEN + plen).min(b.len());
        Some((b[0], Reply { p1: u32_at(8), p2: u32_at(12), payload: b[HEADER_LEN..end].to_vec() }))
    }
}

static TXN: AtomicU16 = AtomicU16::new(0);

fn next_txn() -> u16 {
    if TXN.load(Ordering::Relaxed) == 0 {
        let seed = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(1);
        let _ = TXN.compare_exchange(0, (seed as u16) | 1, Ordering::Relaxed, Ordering::Relaxed);
    }
    TXN.fetch_add(1, Ordering::Relaxed)
}

/// Connection to the RC8 management collection.
///
/// Settings, clock and customization helpers are also methods on this type
/// (see [`crate::settings`] and [`crate::customization`]).
pub struct Rc8 {
    dev: HidDevice,
    /// How long [`Rc8::recv`] waits for a reply.
    pub timeout: Duration,
}

impl Rc8 {
    pub fn new(dev: HidDevice) -> Self {
        Self { dev, timeout: Duration::from_secs(2) }
    }

    /// Send a message; returns its transaction ID.
    pub fn send(&self, command: u8, p1: u32, p2: u32, payload: &[u8]) -> Result<u16> {
        self.send_with_len(command, p1, p2, payload, payload.len() as u32)
    }

    /// Like [`Rc8::send`] with an explicit `payload_len` header field.
    pub fn send_with_len(&self, command: u8, p1: u32, p2: u32, payload: &[u8], payload_len: u32) -> Result<u16> {
        let txn = next_txn();
        for pkt in frame(command, txn, payload_len, p1, p2, payload) {
            self.dev.write(&pkt)?;
        }
        Ok(txn)
    }

    /// Wait for a complete reply to `command`.
    pub fn recv(&self, command: u8) -> Result<Reply> {
        let end = Instant::now() + self.timeout;
        let mut asm = Reassembler::default();
        let mut buf = [0u8; PACKET_LEN + 1];
        while Instant::now() < end {
            let n = self.dev.read_timeout(&mut buf, 200)?;
            if n == 0 {
                continue;
            }
            if let Some((c, reply)) = asm.feed(&buf[..n]) {
                if c == command {
                    return Ok(reply);
                }
            }
        }
        Err(Error::Timeout(command))
    }

    /// Send and wait for the reply.
    pub fn request(&self, command: u8, p1: u32, p2: u32, payload: &[u8]) -> Result<Reply> {
        self.send(command, p1, p2, payload)?;
        self.recv(command)
    }

    /// Run a shell command on the phone as root. No reply, no output; see [`Rc8::run`].
    pub fn shell(&self, command: &str) -> Result<()> {
        let mut payload = command.as_bytes().to_vec();
        payload.push(0);
        self.send(cmd::SHELL, 0, 0, &payload)?;
        Ok(())
    }

    /// Run a shell command and return its output (stdout + stderr). Waits `wait`
    /// for the command to finish before reading the output file.
    pub fn run(&self, command: &str, wait: Duration) -> Result<String> {
        self.shell(&format!("({command}) > /tmp/.mp45_out 2>&1"))?;
        sleep(wait);
        Ok(String::from_utf8_lossy(&self.read_file("/tmp/.mp45_out")?).into_owned())
    }

    fn open_remote(&self, remote_path: &str, mode: u32) -> Result<u32> {
        let path = remote_path.as_bytes();
        let mut payload = path.to_vec();
        payload.resize(payload.len().max(256), 0);
        let handle = self.request(cmd::FILE_OPEN, path.len() as u32, mode, &payload)?.p1;
        self.request(cmd::FILE_SEEK0, handle, 0, &[0; 8])?;
        Ok(handle)
    }

    fn close_remote(&self, handle: u32) -> Result<()> {
        self.request(cmd::FILE_CLOSE, handle, 0, &[])?;
        Ok(())
    }

    /// Read a file from the phone.
    pub fn read_file(&self, remote_path: &str) -> Result<Vec<u8>> {
        const CHUNK: u32 = 1000;
        let handle = self.open_remote(remote_path, 0o744)?;
        let mut out = Vec::new();
        loop {
            let r = self.request(cmd::FILE_READ, handle, CHUNK, &[0; 0x800])?;
            let n = (r.p2 as usize).min(r.payload.len());
            out.extend_from_slice(&r.payload[..n]);
            if r.p2 < CHUNK {
                break;
            }
        }
        self.close_remote(handle)?;
        Ok(out)
    }

    /// Write bytes to a file on the phone. The phone does not overwrite an existing
    /// file, so the target is deleted first.
    pub fn upload(&self, data: &[u8], remote_path: &str, mode: u32) -> Result<()> {
        self.shell(&format!("(rm -f '{remote_path}')"))?;
        sleep(Duration::from_millis(400));
        let handle = self.open_remote(remote_path, mode)?;
        for chunk in data.chunks(0x800) {
            self.request(cmd::FILE_WRITE, handle, chunk.len() as u32, chunk)?;
        }
        self.close_remote(handle)
    }

    /// Copy a local file onto the phone.
    pub fn upload_file(&self, local: impl AsRef<Path>, remote_path: &str, mode: u32) -> Result<()> {
        let data = std::fs::read(local)?;
        self.upload(&data, remote_path, mode)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_packet() {
        let p = frame(0x16, 0x1234, 5, 0, 0, b"ls\0\0\0");
        assert_eq!(p.len(), 1);
        assert_eq!(&p[0][..4], &[0xC8, 0x13, 21, 0]);
        assert_eq!(&p[0][4..8], &[0x16, 0x02, 0x34, 0x12]);
        assert_eq!(&p[0][20..22], b"ls");
    }

    #[test]
    fn fragments_roundtrip() {
        let payload: Vec<u8> = (0..0x800u32).map(|i| i as u8).collect();
        let p = frame(0x05, 1, payload.len() as u32, 7, 0x800, &payload);
        // body = 16 + 2048 = 2064 -> 1020, 1020, 24
        assert_eq!(p.len(), 3);
        assert_eq!(p.iter().map(|x| x[1]).collect::<Vec<_>>(), vec![0x11, 0x10, 0x12]);
        let lens: Vec<u16> = p.iter().map(|x| u16::from_le_bytes([x[2], x[3]])).collect();
        assert_eq!(lens, vec![1020, 2040 + 4, 2064 + 8]);

        let mut asm = Reassembler::default();
        assert!(asm.feed(&p[0]).is_none());
        assert!(asm.feed(&[0xC8, 0x3B, 0, 0, 1]).is_none()); // notification ignored
        assert!(asm.feed(&p[1]).is_none());
        let (c, r) = asm.feed(&p[2]).unwrap();
        assert_eq!(c, 0x05);
        assert_eq!((r.p1, r.p2), (7, 0x800));
        assert_eq!(r.payload, payload);
    }
}
