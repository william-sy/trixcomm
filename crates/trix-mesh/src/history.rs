//! The radio keeps no history, so Trixcomm does: what arrived and what was sent, plus how far each
//! chat was read, in a file next to the app's other data, encrypted (the Matrix SDK's store
//! cipher; its key lives with the account in the keychain). Appended as it happens; read back
//! when the account starts, so chats look as they did before a restart.

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use matrix_sdk_store_encryption::{EncryptedValueBase64, StoreCipher};
use serde::{Deserialize, Serialize};

/// Kept per account; past this the oldest go when the account starts.
const KEEP: usize = 5000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Record {
    /// A message, received or sent (and delivered).
    Msg { conv: String, id: String, from: String, name: String, at: u64, text: String, #[serde(default)] reply: Option<String>, me: bool },
    /// A tapback on a message.
    React { conv: String, target: String, id: String, from: String, name: String, key: String, at: u64, me: bool },
    /// Read up to this message.
    Read { conv: String, id: String },
    /// A channel as the radio last had it (so its chat shows before the radio is connected).
    Chan { index: u32, name: String },
    /// A chat removed: what was kept of it before this goes.
    Forget { conv: String },
}

impl Record {
    fn conv(&self) -> Option<&str> {
        match self {
            Record::Msg { conv, .. } | Record::React { conv, .. } | Record::Read { conv, .. } | Record::Forget { conv } => Some(conv),
            Record::Chan { .. } => None,
        }
    }
}

/// Drops what a Forget removed (the chat's records before it) and the Forget itself.
fn without_forgotten(records: Vec<Record>) -> Vec<Record> {
    let mut gone = std::collections::HashSet::new();
    let mut kept: Vec<Record> = records
        .into_iter()
        .rev()
        .filter(|r| match r {
            Record::Forget { conv } => {
                gone.insert(conv.clone());
                false
            }
            // A removed channel's name goes too (Meshtastic's chats are "chN", MeshCore's "cN").
            Record::Chan { index, .. } => !gone.contains(&format!("ch{index}")) && !gone.contains(&format!("c{index}")),
            r => !r.conv().is_some_and(|c| gone.contains(c)),
        })
        .collect();
    kept.reverse();
    kept
}

pub struct History {
    path: PathBuf,
    cipher: StoreCipher,
    file: Mutex<File>,
}

impl History {
    /// Opens (or starts) the account's history; what's in it, oldest first. A file that the key
    /// can't open (the keychain entry was reset) is started over.
    pub fn open(dir: &Path, account: &str, key: &[u8]) -> std::io::Result<(Self, Vec<Record>)> {
        fs::create_dir_all(dir)?;
        let path = dir.join(format!("{account}.history"));
        let (cipher, records) = match Self::read(&path, key) {
            Some(read) => read,
            None => {
                let cipher = StoreCipher::new().map_err(std::io::Error::other)?;
                Self::write(&path, &cipher, key, &[])?;
                (cipher, vec![])
            }
        };
        // Removed chats go for good.
        let records = if records.iter().any(|r| matches!(r, Record::Forget { .. })) {
            let kept = without_forgotten(records);
            Self::write(&path, &cipher, key, &kept)?;
            kept
        } else {
            records
        };
        // Long enough: the oldest go (the read marks of what's kept stay).
        let records = if records.len() > KEEP + KEEP / 5 {
            let kept = records[records.len() - KEEP..].to_vec();
            Self::write(&path, &cipher, key, &kept)?;
            kept
        } else {
            records
        };
        let file = OpenOptions::new().append(true).open(&path)?;
        Ok((Self { path, cipher, file: Mutex::new(file) }, records))
    }

    fn read(path: &Path, key: &[u8]) -> Option<(StoreCipher, Vec<Record>)> {
        let mut lines = BufReader::new(File::open(path).ok()?).lines();
        let header: Vec<u8> = serde_json::from_str(&lines.next()?.ok()?).ok()?;
        let cipher = StoreCipher::import_with_key(key, &header).ok()?;
        // A line that can't be read (cut off by a crash) is skipped.
        let records = lines.map_while(Result::ok).filter_map(|line| open_line(&cipher, &line)).collect();
        Some((cipher, records))
    }

    fn write(path: &Path, cipher: &StoreCipher, key: &[u8], records: &[Record]) -> std::io::Result<()> {
        let header = cipher.export_with_key(key).map_err(std::io::Error::other)?;
        let mut out = serde_json::to_string(&header)?;
        out.push('\n');
        for r in records {
            out.push_str(&seal_line(cipher, r)?);
            out.push('\n');
        }
        let tmp = path.with_extension("history-new");
        fs::write(&tmp, out)?;
        fs::rename(tmp, path)
    }

    pub fn append(&self, record: &Record) {
        let line = match seal_line(&self.cipher, record) {
            Ok(line) => line,
            Err(e) => return log::warn!("meshtastic history: {e}"),
        };
        if let Err(e) = writeln!(self.file.lock().unwrap(), "{line}") {
            log::warn!("meshtastic history ({}): {e}", self.path.display());
        }
    }

    /// Signed out: the history goes too.
    pub fn delete(&self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn seal_line(cipher: &StoreCipher, record: &Record) -> std::io::Result<String> {
    let sealed = cipher.encrypt_value_base64_data(serde_json::to_vec(record)?).map_err(std::io::Error::other)?;
    Ok(serde_json::to_string(&sealed)?)
}

fn open_line(cipher: &StoreCipher, line: &str) -> Option<Record> {
    let sealed: EncryptedValueBase64 = serde_json::from_str(line).ok()?;
    serde_json::from_slice(&cipher.decrypt_value_base64_data(sealed).ok()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(i: usize) -> Record {
        Record::Msg { conv: "ch0".into(), id: i.to_string(), from: "!a1b2c3d4".into(), name: "Anna".into(), at: 1, text: format!("hello {i}"), reply: None, me: false }
    }

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("trix-mesh-test-{name}-{}", rand::random::<u64>()));
        let _ = fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn keeps_what_was_written_encrypted() {
        let d = dir("keep");
        let key = [7u8; 32];
        let (h, before) = History::open(&d, "acc", &key).unwrap();
        assert!(before.is_empty());
        h.append(&msg(1));
        h.append(&Record::Read { conv: "ch0".into(), id: "1".into() });
        drop(h);
        let raw = fs::read_to_string(d.join("acc.history")).unwrap();
        assert!(!raw.contains("hello"), "stored encrypted");
        let (_, after) = History::open(&d, "acc", &key).unwrap();
        assert_eq!(after, vec![msg(1), Record::Read { conv: "ch0".into(), id: "1".into() }]);
        // Another key can't read it: started over, not an error.
        let (_, other) = History::open(&d, "acc", &[8u8; 32]).unwrap();
        assert!(other.is_empty());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn the_oldest_go_past_the_limit() {
        let d = dir("trim");
        let key = [1u8; 32];
        let (h, _) = History::open(&d, "acc", &key).unwrap();
        for i in 0..KEEP + KEEP / 5 + 10 {
            h.append(&msg(i));
        }
        drop(h);
        let (_, kept) = History::open(&d, "acc", &key).unwrap();
        assert_eq!(kept.len(), KEEP);
        assert_eq!(kept.last(), Some(&msg(KEEP + KEEP / 5 + 9)));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn forgets_a_removed_chat() {
        let r = |conv: &str, id: &str| Record::Msg { conv: conv.into(), id: id.into(), from: "!a1b2c3d4".into(), name: "Anna".into(), at: 1, text: "hi".into(), reply: None, me: false };
        let chan = |index: u32| Record::Chan { index, name: "Test".into() };
        assert_eq!(without_forgotten(vec![chan(2), r("ch2", "1"), Record::Forget { conv: "ch2".into() }, chan(3)]), vec![chan(3)]);
        let records = vec![r("ch0", "1"), r("!a1b2c3d4", "2"), Record::Read { conv: "!a1b2c3d4".into(), id: "2".into() }, Record::Forget { conv: "!a1b2c3d4".into() }, r("!a1b2c3d4", "3"), r("ch0", "4")];
        assert_eq!(without_forgotten(records), vec![r("ch0", "1"), r("!a1b2c3d4", "3"), r("ch0", "4")]);
    }
}
