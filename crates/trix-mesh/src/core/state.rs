//! What a MeshCore radio tells us, as chats. Its channels are rooms ("c0" is Public). Direct
//! messages are 1:1 chats, named after the contact's key prefix ("@a1b2c3d4e5f6"), the 6 bytes
//! a message carries to say who it's from. Its contacts (nodes that announced themselves) are
//! the people. Pure, so it's tested without a radio.

use std::collections::{BTreeMap, HashMap, HashSet};

use meshcore_rs::events::{ChannelMessage, Contact, ContactMessage, SelfInfo};
use trix_core::*;

use crate::history::Record;

/// What MeshCore takes in one message, in bytes (its firmware's limit is 160; a channel message
/// also carries the sender's name in front, so some room is kept).
pub const MAX_TEXT: usize = 150;

/// The public channel every MeshCore radio has (slot 0).
pub const PUBLIC_SECRET: [u8; 16] = [0x8b, 0x33, 0x87, 0xe9, 0xc5, 0xcd, 0xea, 0x6a, 0xc9, 0xe5, 0xed, 0xba, 0xa1, 0x15, 0xcd, 0x72];

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn unhex(text: &str) -> Option<Vec<u8>> {
    let text = text.trim();
    text.len().is_multiple_of(2).then(|| (0..text.len() / 2).map(|i| u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).ok()).collect::<Option<Vec<u8>>>()).flatten()
}

/// Where a conversation's messages go.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Channel(u8),
    /// A contact, by the hex of its key's first 6 bytes.
    Contact(String),
}

impl Target {
    pub fn of(remote: &str) -> Option<Target> {
        if let Some(i) = remote.strip_prefix('c') {
            return i.parse().ok().map(Target::Channel);
        }
        let prefix = remote.strip_prefix('@')?;
        (prefix.len() == 12 && unhex(prefix).is_some()).then(|| Target::Contact(prefix.to_owned()))
    }

    pub fn remote(&self) -> String {
        match self {
            Target::Channel(i) => format!("c{i}"),
            Target::Contact(p) => format!("@{p}"),
        }
    }
}

/// A contact the radio knows.
#[derive(Debug, Clone)]
pub struct Peer {
    pub name: String,
    pub public_key: [u8; 32],
    /// 1: a person's radio (chat), 2: a repeater, 3: a room server.
    pub kind: u8,
    /// When it last announced itself (seconds since 1970).
    pub last_advert: u32,
    /// Hops to it; -1: not known yet (messages flood).
    pub path_len: i8,
    /// Where its advert said it is (degrees), when it shares that.
    pub position: Option<(f64, f64)>,
    /// The contact as the radio has it, to write back changed (its permissions).
    pub contact: Contact,
}

/// What a contact may do (the bits above the "favourite" bit of its flags): ask for the battery
/// (1), location (2), sensors (4) when "who may ask" is "contacts I allow"; send this radio
/// commands, its CLI (8).
pub fn permissions_of(flags: u8) -> u8 {
    (flags >> 1) & 0b1111
}

pub fn with_permissions(flags: u8, permissions: u8) -> u8 {
    (flags & !0b1_1110) | ((permissions & 0b1111) << 1)
}

/// Microdegrees (as MeshCore sends them) to degrees; None for 0, 0 (not shared).
pub fn degrees(lat: i32, lon: i32) -> Option<(f64, f64)> {
    (lat != 0 || lon != 0).then(|| (lat as f64 / 1e6, lon as f64 / 1e6))
}

/// A room server's post (signed): it carries the first 4 bytes of its author's key.
pub const TXT_SIGNED: u8 = 2;
/// A command to a repeater or room server, or its reply.
pub const TXT_CLI: u8 = 1;

pub struct Core {
    account: AccountId,
    /// Our own key prefix (hex) and name.
    pub me: String,
    pub name: String,
    pub peers: HashMap<String, Peer>,
    /// Channel slot → name and secret, as on the radio.
    pub channels: BTreeMap<u8, (String, [u8; 16])>,
    /// What the radio said about itself at connecting (its location, who may ask it things).
    pub info: Option<SelfInfo>,
    chats: HashSet<String>,
    seen: HashSet<String>,
    pos: u64,
    /// Radios heard announcing themselves that the radio didn't add (it adds them only when told
    /// to, Settings → its radio), with when they were heard (ms): to add from Settings.
    pub heard: HashMap<String, (Contact, u64)>,
}

impl Core {
    pub fn new(account: AccountId, me: String, name: String) -> Self {
        Self { account, me, name, peers: HashMap::new(), channels: BTreeMap::new(), info: None, chats: HashSet::new(), seen: HashSet::new(), pos: 0, heard: HashMap::new() }
    }

    /// A radio heard that isn't a contact (yet).
    pub fn heard_one(&mut self, contact: Contact, at: u64) {
        let prefix = hex(&contact.public_key[..6]);
        if !self.peers.contains_key(&prefix) && prefix != self.me {
            self.heard.insert(prefix, (contact, at));
        }
    }

    fn id(&self, remote: String) -> ConversationId {
        ConversationId { account: self.account.clone(), remote }
    }

    pub fn name_of(&self, prefix: &str) -> String {
        self.peers.get(prefix).map(|p| p.name.clone()).filter(|n| !n.is_empty()).unwrap_or_else(|| prefix.trim_start_matches('~').chars().take(8).collect())
    }

    fn base(&self, remote: String, kind: ConversationKind, name: String) -> Conversation {
        Conversation {
            id: self.id(remote),
            kind,
            name,
            topic: Some("MeshCore".into()),
            avatar_url: None,
            favourite: false,
            archived: false,
            muted: false,
            mentions_only: false,
            dm_user: None,
            invited_by: None,
            team_id: None,
            call_active: false,
            call_silent: false,
            extends: None,
            can_pin: false,
            pins: None,
            encrypted: false,
        }
    }

    pub fn channel(&self, index: u8) -> Conversation {
        let name = self.channels.get(&index).map(|(n, _)| n.clone()).unwrap_or_else(|| format!("Channel {index}"));
        self.base(Target::Channel(index).remote(), ConversationKind::Room, name)
    }

    pub fn chat(&self, prefix: &str) -> Conversation {
        let mut c = self.base(Target::Contact(prefix.to_owned()).remote(), ConversationKind::Direct, self.name_of(prefix));
        c.topic = None;
        c.dm_user = Some(format!("@{prefix}"));
        c
    }

    /// Opens the 1:1 chat with a contact; None when it was already there.
    pub fn open_chat(&mut self, prefix: &str) -> Option<Conversation> {
        self.chats.insert(prefix.to_owned()).then(|| self.chat(prefix))
    }

    /// A chat with a contact removed from the list (it comes back with their next message).
    pub fn forget_chat(&mut self, prefix: &str) -> bool {
        self.chats.remove(prefix)
    }

    pub fn conversations(&self) -> Vec<Conversation> {
        let channels = self.channels.keys().map(|i| self.channel(*i));
        channels.chain(self.chats.iter().map(|p| self.chat(p))).collect()
    }

    /// The radio's contact list: names of open chats follow.
    pub fn set_contacts(&mut self, contacts: &[Contact]) -> Vec<AdapterEvent> {
        let mut events = vec![];
        for c in contacts {
            let prefix = hex(&c.public_key[..6]);
            self.heard.remove(&prefix);
            let before = self.name_of(&prefix);
            self.peers.insert(prefix.clone(), Peer { name: c.adv_name.clone(), public_key: c.public_key, kind: c.contact_type, last_advert: c.last_advert, path_len: c.path_len, position: degrees(c.adv_lat, c.adv_lon), contact: c.clone() });
            if self.chats.contains(&prefix) && self.name_of(&prefix) != before {
                events.push(AdapterEvent::ConversationUpserted(self.chat(&prefix)));
            }
        }
        events
    }

    /// A channel slot as the radio has it: an empty name is an unused slot.
    pub fn set_channel(&mut self, index: u8, name: &str, secret: [u8; 16]) -> Vec<AdapterEvent> {
        let name = name.trim_end_matches('\0').trim();
        if name.is_empty() {
            return match self.channels.remove(&index) {
                Some(_) => vec![AdapterEvent::ConversationRemoved(self.id(Target::Channel(index).remote()))],
                None => vec![],
            };
        }
        if self.channels.get(&index).is_some_and(|(n, s)| n == name && *s == secret) {
            return vec![];
        }
        self.channels.insert(index, (name.to_owned(), secret));
        vec![AdapterEvent::ConversationUpserted(self.channel(index))]
    }

    /// A time from the sender's clock, unless it's clearly off (then when it arrived).
    fn when(sent: u32, now: Timestamp) -> Timestamp {
        let at = sent as Timestamp * 1000;
        if at.abs_diff(now) < 86_400_000 { at } else { now }
    }

    #[allow(clippy::too_many_arguments)]
    fn message(&mut self, conv: String, id: String, sender: String, sender_name: String, at: Timestamp, text: String, from_me: bool) -> AdapterEvent {
        self.pos += 1;
        AdapterEvent::Message(Message {
            id: MessageId(id),
            conversation: self.id(conv),
            pos: self.pos,
            sender,
            sender_name,
            sent_at: at,
            body: MessageBody::Text { plain: text, html: None },
            thread_root: None,
            reply_to: None,
            sender_avatar: None,
            mentions_me: false,
            from_me,
        })
    }

    /// A direct message from a contact.
    pub fn contact_msg(&mut self, m: &ContactMessage, now: Timestamp) -> Vec<AdapterEvent> {
        let prefix = hex(&m.sender_prefix);
        let id = format!("{prefix}-{}-{:08x}", m.sender_timestamp, short_hash(&m.text));
        if !self.seen.insert(id.clone()) {
            return vec![];
        }
        let mut events = vec![];
        if let Some(chat) = self.open_chat(&prefix) {
            events.push(AdapterEvent::ConversationUpserted(chat));
        }
        // A room server's post: from its author (a contact we know, or the start of their key).
        let (sender, name) = match m.signature.filter(|_| m.txt_type == TXT_SIGNED) {
            Some(author) => {
                let author = hex(&author);
                match self.peers.keys().find(|k| k.starts_with(&author)).cloned() {
                    Some(k) => (format!("@{k}"), self.name_of(&k)),
                    None if author == self.me[..8] => (format!("@{}", self.me), self.name.clone()),
                    None => (format!("~{author}"), author),
                }
            }
            None => (format!("@{prefix}"), self.name_of(&prefix)),
        };
        let from_me = sender == format!("@{}", self.me);
        events.push(self.message(Target::Contact(prefix.clone()).remote(), id, sender, name, Self::when(m.sender_timestamp, now), m.text.clone(), from_me));
        events
    }

    /// A channel message: its text starts with the sender's name ("Anna: hello").
    pub fn channel_msg(&mut self, m: &ChannelMessage, now: Timestamp) -> Vec<AdapterEvent> {
        let id = format!("c{}-{}-{:08x}", m.channel_idx, m.sender_timestamp, short_hash(&m.text));
        if !self.seen.insert(id.clone()) {
            return vec![];
        }
        let (name, text) = match m.text.split_once(": ") {
            Some((name, text)) if !name.is_empty() && name.len() <= 32 => (name.to_owned(), text.to_owned()),
            _ => (String::new(), m.text.clone()),
        };
        // The sender is a contact when one has that name; otherwise known by name only.
        let sender = self.peers.iter().find(|(_, p)| p.name == name).map(|(k, _)| format!("@{k}")).unwrap_or_else(|| format!("~{name}"));
        let shown = if name.is_empty() { "?".to_owned() } else { name };
        vec![self.message(Target::Channel(m.channel_idx).remote(), id, sender, shown, Self::when(m.sender_timestamp, now), text, false)]
    }

    /// Our own message, once sent (the radio doesn't echo it).
    pub fn own(&mut self, to: &Target, id: String, text: String, now: Timestamp) -> Vec<AdapterEvent> {
        self.seen.insert(id.clone());
        let mut events = vec![];
        if let Target::Contact(prefix) = to {
            if let Some(chat) = self.open_chat(prefix) {
                events.push(AdapterEvent::ConversationUpserted(chat));
            }
        }
        let (me, name) = (format!("@{}", self.me), self.name.clone());
        events.push(self.message(to.remote(), id, me, name, now, text, true));
        events
    }

    /// What the history kept, back as it was.
    pub fn replay(&mut self, record: &Record) -> Option<AdapterEvent> {
        match record {
            Record::Chan { index, name } => {
                self.channels.entry(*index as u8).or_insert_with(|| (name.clone(), [0; 16]));
                None
            }
            Record::Msg { conv, id, from, name, at, text, me, .. } => {
                if !self.seen.insert(id.clone()) {
                    return None;
                }
                if let Some(Target::Contact(prefix)) = Target::of(conv) {
                    self.chats.insert(prefix);
                }
                Some(self.message(conv.clone(), id.clone(), from.clone(), name.clone(), *at, text.clone(), *me))
            }
            Record::React { .. } | Record::Read { .. } | Record::Forget { .. } => None,
        }
    }

    /// People's radios (not repeaters or room servers), the most recently heard first.
    pub fn members(&self) -> Vec<Member> {
        let mut peers: Vec<(&String, &Peer)> = self.peers.iter().filter(|(_, p)| p.kind == 1).collect();
        peers.sort_by_key(|(_, p)| std::cmp::Reverse(p.last_advert));
        peers.into_iter().map(|(k, p)| Member { user_id: format!("@{k}"), name: p.name.clone(), avatar: None }).collect()
    }

    pub fn profile(&self, prefix: &str) -> Profile {
        let peer = self.peers.get(prefix);
        Profile {
            user_id: format!("@{prefix}"),
            name: self.name_of(prefix),
            avatar: None,
            verified: None,
            shared: self.chats.contains(prefix).then(|| self.id(format!("@{prefix}")).key()).into_iter().collect(),
            ignored: false,
            absence: None,
            radio: peer.map(|p| RadioNode {
                short_name: String::new(),
                role: match p.kind {
                    2 => Some("repeater".into()),
                    3 => Some("room".into()),
                    _ => None,
                },
                last_heard: (p.last_advert > 0).then(|| p.last_advert as i64 * 1000),
                battery: None,
                snr: None,
                hops_away: (p.path_len >= 0).then_some(p.path_len as u32),
                latitude: p.position.map(|l| l.0),
                longitude: p.position.map(|l| l.1),
            }),
        }
    }
}

/// A short hash of a text, so the same message heard twice is recognised.
pub fn short_hash(text: &str) -> u32 {
    text.bytes().fold(0x811c_9dc5u32, |h, b| (h ^ b as u32).wrapping_mul(0x0100_0193))
}

/// A hashtag channel's secret: the first 16 bytes of the SHA-256 of its name, "#" included (so
/// everyone who types the same name is in the same channel). Exactly as typed: "#NL" and "#nl"
/// are different channels (the UI writes names in lower case, as MeshCore's apps do).
pub fn hashtag_secret(name: &str) -> [u8; 16] {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(name.trim().as_bytes());
    digest[..16].try_into().expect("16 bytes")
}

#[cfg(test)]
mod tests {
    use super::*;

    const ANNA: [u8; 6] = [0xa1, 0xb2, 0xc3, 0xd4, 0xe5, 0xf6];

    fn core() -> Core {
        let mut c = Core::new(AccountId("a".into()), "0102030405ff".into(), "Me".into());
        let mut key = [0u8; 32];
        key[..6].copy_from_slice(&ANNA);
        c.set_contacts(&[Contact { public_key: key, contact_type: 1, flags: 0, path_len: 2, out_path: vec![], adv_name: "Anna".into(), last_advert: 1_800_000_000, adv_lat: 0, adv_lon: 0, last_modification_timestamp: 0 }]);
        c
    }

    fn dm(text: &str, ts: u32) -> ContactMessage {
        ContactMessage { sender_prefix: ANNA, path_len: 1, txt_type: 0, sender_timestamp: ts, text: text.into(), snr: None, signature: None }
    }

    #[test]
    fn a_direct_message_opens_a_chat_once() {
        let mut c = core();
        let now = 1_800_000_000_000;
        let ev = c.contact_msg(&dm("hoi", 1_800_000_000), now);
        assert!(matches!(&ev[0], AdapterEvent::ConversationUpserted(conv) if conv.name == "Anna" && conv.id.remote == "@a1b2c3d4e5f6"));
        assert!(matches!(&ev[1], AdapterEvent::Message(m) if m.sender_name == "Anna" && m.sent_at == now && !m.from_me));
        // Delivered twice: shown once.
        assert!(c.contact_msg(&dm("hoi", 1_800_000_000), now).is_empty());
        // A clock far off: the time it arrived.
        let ev = c.contact_msg(&dm("later", 5), now);
        assert!(matches!(&ev[0], AdapterEvent::Message(m) if m.sent_at == now));
    }

    #[test]
    fn a_channel_message_names_its_sender_from_the_text() {
        let mut c = core();
        c.set_channel(0, "Public", PUBLIC_SECRET);
        let m = ChannelMessage { channel_idx: 0, path_len: 3, txt_type: 0, sender_timestamp: 1_800_000_000, text: "Anna: hello mesh".into(), snr: None };
        let ev = c.channel_msg(&m, 1_800_000_000_000);
        let [AdapterEvent::Message(msg)] = &ev[..] else { panic!("{ev:?}") };
        assert_eq!((msg.sender_name.as_str(), msg.sender.as_str(), msg.body.plain_text().as_str(), msg.conversation.remote.as_str()), ("Anna", "@a1b2c3d4e5f6", "hello mesh", "c0"));
        let stranger = ChannelMessage { text: "Bob: hi".into(), sender_timestamp: 1_800_000_001, ..m };
        assert!(matches!(&c.channel_msg(&stranger, 0)[..], [AdapterEvent::Message(msg)] if msg.sender == "~Bob"));
    }

    #[test]
    fn a_room_servers_post_is_from_its_author() {
        let mut c = core();
        let room = [0x99, 0x88, 0x77, 0x66, 0x55, 0x44];
        let post = ContactMessage { sender_prefix: room, path_len: 1, txt_type: TXT_SIGNED, sender_timestamp: 1_800_000_000, text: "meeting at 8".into(), snr: None, signature: Some([0xa1, 0xb2, 0xc3, 0xd4]) };
        let ev = c.contact_msg(&post, 1_800_000_000_000);
        let AdapterEvent::Message(m) = &ev[1] else { panic!("{ev:?}") };
        assert_eq!((m.conversation.remote.as_str(), m.sender.as_str(), m.sender_name.as_str()), ("@998877665544", "@a1b2c3d4e5f6", "Anna"));
        // Our own post, sent back by the room: ours.
        let mine = ContactMessage { signature: Some([1, 2, 3, 4]), sender_timestamp: 1_800_000_001, ..post };
        assert!(matches!(&c.contact_msg(&mine, 0)[..], [AdapterEvent::Message(m)] if m.from_me));
    }

    #[test]
    fn contact_permissions_sit_above_the_favourite_bit() {
        assert_eq!(with_permissions(0b0001, 0b101), 0b1011);
        assert_eq!(permissions_of(0b1011), 0b101);
        assert_eq!(with_permissions(0b1111, 0), 0b0001);
        // Commands (the firmware's "remote CLI allowed", 0x10).
        assert_eq!(with_permissions(0, 8), 0x10);
    }

    #[test]
    fn channels_come_and_go() {
        let mut c = core();
        assert!(matches!(&c.set_channel(1, "#nl", hashtag_secret("#nl"))[..], [AdapterEvent::ConversationUpserted(conv)] if conv.name == "#nl" && conv.id.remote == "c1"));
        assert!(c.set_channel(1, "#nl", hashtag_secret("#nl")).is_empty());
        assert!(matches!(&c.set_channel(1, "", [0; 16])[..], [AdapterEvent::ConversationRemoved(id)] if id.remote == "c1"));
    }

    #[test]
    fn targets_and_keys() {
        assert_eq!(Target::of("c3"), Some(Target::Channel(3)));
        assert_eq!(Target::of("@a1b2c3d4e5f6"), Some(Target::Contact("a1b2c3d4e5f6".into())));
        assert_eq!(Target::of("@xyz"), None);
        assert_eq!(unhex("0aff"), Some(vec![10, 255]));
        assert_eq!(hashtag_secret(" #nl "), hashtag_secret("#nl"));
        assert_ne!(hashtag_secret("#nl"), hashtag_secret("#be"));
        let c = core();
        assert_eq!(c.members().len(), 1);
        assert_eq!(c.profile("a1b2c3d4e5f6").radio.unwrap().hops_away, Some(2));
    }
}
