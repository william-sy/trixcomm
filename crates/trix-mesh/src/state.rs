//! What the radio tells us, as chats: its channels become rooms, direct messages 1:1 chats, the
//! nodes it has heard the people in them. Pure (no radio needed), so it can be tested against
//! made-up packets until real hardware is at hand.

use std::collections::{BTreeMap, HashMap, HashSet};

use meshtastic::protobufs::{self, from_radio, mesh_packet, PortNum};
use meshtastic::Message as _;
use trix_core::*;

use crate::history::Record;

/// The broadcast address: a packet "to everyone" on a channel.
pub const BROADCAST: u32 = u32::MAX;
/// What Meshtastic's own apps allow in one text message, in bytes (the radio takes 233).
pub const MAX_TEXT: usize = 200;

/// A node's id as Meshtastic writes it: "!a1b2c3d4".
pub fn node_id(num: u32) -> String {
    format!("!{num:08x}")
}

/// The number back from "!a1b2c3d4".
pub fn node_num(id: &str) -> Option<u32> {
    u32::from_str_radix(id.strip_prefix('!')?, 16).ok()
}

/// A channel's conversation id: "ch0" for the primary channel.
pub fn channel_remote(index: u32) -> String {
    format!("ch{index}")
}

/// Where a conversation's messages go.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    Channel(u32),
    Node(u32),
}

impl Target {
    pub fn of(remote: &str) -> Option<Target> {
        if let Some(index) = remote.strip_prefix("ch") {
            return index.parse().ok().filter(|i| *i < 8).map(Target::Channel);
        }
        node_num(remote).map(Target::Node)
    }
}

/// A node heard on the mesh.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Node {
    pub long_name: String,
    pub short_name: String,
    /// Seconds since 1970; 0: not yet.
    pub last_heard: u32,
    pub snr: f32,
    pub battery: Option<u32>,
    pub hops_away: Option<u32>,
    /// Where it last said it is (degrees).
    pub position: Option<(f64, f64)>,
    /// Its public key (firmware 2.5+): what an admin key is, and what direct messages use.
    pub public_key: Vec<u8>,
}

/// A position's coordinates in degrees; None when it has none (0, 0 is "unknown" too).
pub fn coords(p: &protobufs::Position) -> Option<(f64, f64)> {
    match (p.latitude_i, p.longitude_i) {
        (Some(lat), Some(lon)) if lat != 0 || lon != 0 => Some((lat as f64 / 1e7, lon as f64 / 1e7)),
        _ => None,
    }
}

impl Node {
    fn name(&self, num: u32) -> String {
        if !self.long_name.is_empty() {
            self.long_name.clone()
        } else if !self.short_name.is_empty() {
            self.short_name.clone()
        } else {
            node_id(num)
        }
    }
}

pub struct Mesh {
    account: AccountId,
    /// Our own node number (0 until the radio says).
    pub me: u32,
    pub nodes: HashMap<u32, Node>,
    /// Enabled channels: index → name as set on the radio ("" for the default primary).
    channels: BTreeMap<u32, String>,
    /// The LoRa preset ("LongFast"): the primary channel's name when it has none.
    preset: Option<i32>,
    /// The radio's LoRa settings and its channels' full settings, for Settings → Accounts.
    pub lora: Option<protobufs::config::LoRaConfig>,
    pub settings: BTreeMap<u32, protobufs::ChannelSettings>,
    /// Who may administer the radio, and its keys (the private one is only ever sent back).
    pub security: Option<protobufs::config::SecurityConfig>,
    /// Whether the radio's position is fixed (set by hand) rather than from GPS.
    pub position_config: Option<protobufs::config::PositionConfig>,
    /// Nodes we have a 1:1 chat with (shown since a message went either way).
    chats: HashSet<u32>,
    /// (from, packet id) seen: the radio can pass a packet on twice.
    seen: HashSet<(u32, u32)>,
    pos: u64,
}

impl Mesh {
    pub fn new(account: AccountId, me: u32) -> Self {
        Self { account, me, nodes: HashMap::new(), channels: BTreeMap::new(), preset: None, lora: None, settings: BTreeMap::new(), security: None, position_config: None, chats: HashSet::new(), seen: HashSet::new(), pos: 0 }
    }

    fn id(&self, remote: String) -> ConversationId {
        ConversationId { account: self.account.clone(), remote }
    }

    pub fn name_of(&self, num: u32) -> String {
        self.nodes.get(&num).map(|n| n.name(num)).unwrap_or_else(|| node_id(num))
    }

    fn channel_name(&self, index: u32) -> String {
        match self.channels.get(&index).map(String::as_str) {
            Some("") | None if index == 0 => self.preset.map(preset_name).unwrap_or("Primary").to_owned(),
            Some("") | None => format!("Channel {index}"),
            Some(name) => name.to_owned(),
        }
    }

    fn base(&self, remote: String, kind: ConversationKind, name: String) -> Conversation {
        Conversation {
            id: self.id(remote),
            kind,
            name,
            topic: None,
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
            // Channels are encrypted with their key, direct messages per node (firmware 2.5+),
            // but not end to end the way Trixcomm means it for Matrix: the lock stays off.
            encrypted: false,
        }
    }

    pub fn channel(&self, index: u32) -> Conversation {
        let mut c = self.base(channel_remote(index), ConversationKind::Room, self.channel_name(index));
        c.topic = Some("Meshtastic".into());
        c
    }

    pub fn chat(&self, num: u32) -> Conversation {
        let mut c = self.base(node_id(num), ConversationKind::Direct, self.name_of(num));
        c.dm_user = Some(node_id(num));
        c
    }

    /// Opens (shows) the 1:1 chat with a node; None when it was already there.
    pub fn open_chat(&mut self, num: u32) -> Option<Conversation> {
        self.chats.insert(num).then(|| self.chat(num))
    }

    /// The conversations known so far (after a reconnect: shown again as they were).
    /// A chat with a node removed from the list (it comes back with their next message).
    pub fn forget_chat(&mut self, node: u32) -> bool {
        self.chats.remove(&node)
    }

    pub fn conversations(&self) -> Vec<Conversation> {
        let channels = self.channels.keys().map(|i| self.channel(*i));
        channels.chain(self.chats.iter().map(|n| self.chat(*n))).collect()
    }

    /// The radio is sending its configuration again (after connecting): channels as it has them now.
    pub fn reset_channels(&mut self) {
        self.channels.clear();
        self.settings.clear();
    }

    /// One packet from the radio, as what changes in Trixcomm. `now` in milliseconds.
    pub fn ingest(&mut self, packet: protobufs::FromRadio, now: Timestamp) -> Vec<AdapterEvent> {
        match packet.payload_variant {
            Some(from_radio::PayloadVariant::MyInfo(info)) => {
                self.me = info.my_node_num;
                vec![]
            }
            Some(from_radio::PayloadVariant::NodeInfo(info)) => self.node_info(info),
            Some(from_radio::PayloadVariant::Channel(channel)) => self.channel_info(channel),
            Some(from_radio::PayloadVariant::Config(protobufs::Config { payload_variant: Some(protobufs::config::PayloadVariant::Lora(lora)) })) => {
                self.preset = lora.use_preset.then_some(lora.modem_preset);
                self.lora = Some(lora);
                // The primary channel without a name is called after the preset.
                match self.channels.get(&0) {
                    Some(name) if name.is_empty() => vec![AdapterEvent::ConversationUpserted(self.channel(0))],
                    _ => vec![],
                }
            }
            Some(from_radio::PayloadVariant::Config(protobufs::Config { payload_variant: Some(protobufs::config::PayloadVariant::Security(security)) })) => {
                self.security = Some(security);
                vec![]
            }
            Some(from_radio::PayloadVariant::Config(protobufs::Config { payload_variant: Some(protobufs::config::PayloadVariant::Position(position)) })) => {
                self.position_config = Some(position);
                vec![]
            }
            Some(from_radio::PayloadVariant::ConfigCompleteId(_)) => vec![AdapterEvent::Connected],
            Some(from_radio::PayloadVariant::Packet(packet)) => self.packet(packet, now),
            _ => vec![],
        }
    }

    fn node_info(&mut self, info: protobufs::NodeInfo) -> Vec<AdapterEvent> {
        let node = self.nodes.entry(info.num).or_default();
        let before = node.name(info.num);
        if let Some(user) = &info.user {
            node.long_name = user.long_name.clone();
            node.short_name = user.short_name.clone();
            if !user.public_key.is_empty() {
                node.public_key = user.public_key.clone();
            }
        }
        if let Some(position) = info.position.as_ref().and_then(coords) {
            node.position = Some(position);
        }
        node.last_heard = node.last_heard.max(info.last_heard);
        node.snr = info.snr;
        node.hops_away = info.hops_away;
        if let Some(battery) = info.device_metrics.and_then(|m| m.battery_level) {
            node.battery = Some(battery);
        }
        self.renamed(info.num, before)
    }

    /// A node's name changed: its 1:1 chat carries the new one.
    fn renamed(&self, num: u32, before: String) -> Vec<AdapterEvent> {
        if self.chats.contains(&num) && self.name_of(num) != before {
            vec![AdapterEvent::ConversationUpserted(self.chat(num))]
        } else {
            vec![]
        }
    }

    fn channel_info(&mut self, channel: protobufs::Channel) -> Vec<AdapterEvent> {
        let index = channel.index.clamp(0, 7) as u32;
        if channel.role == protobufs::channel::Role::Disabled as i32 {
            self.settings.remove(&index);
            return match self.channels.remove(&index) {
                Some(_) => vec![AdapterEvent::ConversationRemoved(self.id(channel_remote(index)))],
                None => vec![],
            };
        }
        let settings = channel.settings.unwrap_or_default();
        self.channels.insert(index, settings.name.clone());
        self.settings.insert(index, settings);
        vec![AdapterEvent::ConversationUpserted(self.channel(index))]
    }

    fn packet(&mut self, packet: protobufs::MeshPacket, now: Timestamp) -> Vec<AdapterEvent> {
        let Some(mesh_packet::PayloadVariant::Decoded(data)) = &packet.payload_variant else {
            return vec![]; // encrypted for a channel we don't have the key of
        };
        if packet.from != self.me {
            let node = self.nodes.entry(packet.from).or_default();
            node.last_heard = node.last_heard.max(if packet.rx_time > 0 { packet.rx_time } else { (now / 1000) as u32 });
            if packet.rx_snr != 0.0 {
                node.snr = packet.rx_snr;
            }
        }
        match PortNum::try_from(data.portnum) {
            Ok(PortNum::TextMessageApp) => self.text(&packet, data, now),
            Ok(PortNum::NodeinfoApp) => match protobufs::User::decode(data.payload.as_slice()) {
                Ok(user) => {
                    let before = self.name_of(packet.from);
                    let node = self.nodes.entry(packet.from).or_default();
                    node.long_name = user.long_name;
                    node.short_name = user.short_name;
                    if !user.public_key.is_empty() {
                        node.public_key = user.public_key;
                    }
                    self.renamed(packet.from, before)
                }
                Err(_) => vec![],
            },
            Ok(PortNum::PositionApp) => {
                if let Some(position) = protobufs::Position::decode(data.payload.as_slice()).ok().as_ref().and_then(coords) {
                    self.nodes.entry(packet.from).or_default().position = Some(position);
                }
                vec![]
            }
            Ok(PortNum::TelemetryApp) => {
                if let Ok(protobufs::Telemetry { variant: Some(protobufs::telemetry::Variant::DeviceMetrics(m)), .. }) = protobufs::Telemetry::decode(data.payload.as_slice()) {
                    if let (Some(battery), Some(node)) = (m.battery_level, self.nodes.get_mut(&packet.from)) {
                        node.battery = Some(battery);
                    }
                }
                vec![]
            }
            _ => vec![],
        }
    }

    /// A text message, or a tapback (an emoji on an earlier message).
    fn text(&mut self, packet: &protobufs::MeshPacket, data: &protobufs::Data, now: Timestamp) -> Vec<AdapterEvent> {
        if !self.seen.insert((packet.from, packet.id)) {
            return vec![];
        }
        let from_me = packet.from == self.me;
        let mut events = vec![];
        let remote = if packet.to == BROADCAST {
            channel_remote(packet.channel)
        } else {
            let other = if from_me { packet.to } else { packet.from };
            if !from_me && packet.to != self.me {
                return vec![]; // someone else's direct message, passed on by our radio
            }
            if let Some(chat) = self.open_chat(other) {
                events.push(AdapterEvent::ConversationUpserted(chat));
            }
            node_id(other)
        };
        let conversation = self.id(remote);
        let text = String::from_utf8_lossy(&data.payload).into_owned();
        let at = if packet.rx_time > 0 { packet.rx_time as Timestamp * 1000 } else { now };
        let (sender, sender_name) = (node_id(packet.from), self.name_of(packet.from));
        if data.emoji != 0 && data.reply_id != 0 {
            events.push(AdapterEvent::Reaction { conversation, target: MessageId(data.reply_id.to_string()), id: MessageId(packet.id.to_string()), key: text, sender, sender_name, from_me, at });
            return events;
        }
        self.pos += 1;
        events.push(AdapterEvent::Message(Message {
            id: MessageId(packet.id.to_string()),
            conversation,
            pos: self.pos,
            sender,
            sender_name,
            sent_at: at,
            body: MessageBody::Text { plain: text, html: None },
            thread_root: None,
            reply_to: (data.reply_id != 0).then(|| MessageId(data.reply_id.to_string())),
            sender_avatar: None,
            mentions_me: false,
            from_me,
        }));
        events
    }

    /// What the history kept, back as it was (in order; read marks are the caller's).
    pub fn replay(&mut self, record: &Record) -> Option<AdapterEvent> {
        match record {
            Record::Chan { index, name } => {
                self.channels.entry(*index).or_insert_with(|| name.clone());
                None
            }
            // Already applied when the history was opened.
            Record::Read { .. } | Record::Forget { .. } => None,
            Record::Msg { conv, id, from, name, at, text, reply, me } => {
                self.remember(conv, id, from)?;
                self.pos += 1;
                Some(AdapterEvent::Message(Message {
                    id: MessageId(id.clone()),
                    conversation: self.id(conv.clone()),
                    pos: self.pos,
                    sender: from.clone(),
                    sender_name: name.clone(),
                    sent_at: *at,
                    body: MessageBody::Text { plain: text.clone(), html: None },
                    thread_root: None,
                    reply_to: reply.clone().map(MessageId),
                    sender_avatar: None,
                    mentions_me: false,
                    from_me: *me,
                }))
            }
            Record::React { conv, target, id, from, name, key, at, me } => {
                self.remember(conv, id, from)?;
                Some(AdapterEvent::Reaction { conversation: self.id(conv.clone()), target: MessageId(target.clone()), id: MessageId(id.clone()), key: key.clone(), sender: from.clone(), sender_name: name.clone(), from_me: *me, at: *at })
            }
        }
    }

    /// A kept message: seen (not shown twice when the radio still had it), its chat open.
    fn remember(&mut self, conv: &str, id: &str, from: &str) -> Option<()> {
        let (from, id) = (node_num(from)?, id.parse().ok()?);
        if !self.seen.insert((from, id)) {
            return None;
        }
        if let Some(Target::Node(num)) = Target::of(conv) {
            self.chats.insert(num);
        }
        Some(())
    }

    /// A node's profile: its name and how it's doing, as last heard.
    pub fn profile(&self, num: u32) -> Profile {
        let node = self.nodes.get(&num);
        let chat = self.chats.contains(&num).then(|| self.id(node_id(num)).key());
        Profile {
            user_id: node_id(num),
            name: self.name_of(num),
            avatar: None,
            verified: None,
            shared: chat.into_iter().collect(),
            ignored: false,
            absence: None,
            radio: node.map(|n| RadioNode {
                short_name: n.short_name.clone(),
                role: None,
                last_heard: (n.last_heard > 0).then(|| n.last_heard as i64 * 1000),
                battery: n.battery.filter(|b| *b > 0),
                snr: (n.snr != 0.0).then_some(n.snr),
                hops_away: n.hops_away,
                latitude: n.position.map(|p| p.0),
                longitude: n.position.map(|p| p.1),
            }),
        }
    }

    /// Nodes for the member list and for finding someone to write to (not ourselves).
    pub fn members(&self) -> Vec<Member> {
        let mut nodes: Vec<(&u32, &Node)> = self.nodes.iter().filter(|(n, _)| **n != self.me).collect();
        nodes.sort_by_key(|(_, node)| std::cmp::Reverse(node.last_heard));
        nodes.into_iter().map(|(n, node)| Member { user_id: node_id(*n), name: node.name(*n), avatar: None }).collect()
    }
}

/// The LoRa preset's name as Meshtastic's apps show it (the default primary channel's name).
#[allow(deprecated)] // the old presets still turn up on radios
pub fn preset_name(preset: i32) -> &'static str {
    use protobufs::config::lo_ra_config::ModemPreset as P;
    match P::try_from(preset) {
        Ok(P::LongFast) => "LongFast",
        Ok(P::LongSlow) => "LongSlow",
        Ok(P::VeryLongSlow) => "VeryLongSlow",
        Ok(P::MediumSlow) => "MediumSlow",
        Ok(P::MediumFast) => "MediumFast",
        Ok(P::ShortSlow) => "ShortSlow",
        Ok(P::ShortFast) => "ShortFast",
        Ok(P::LongModerate) => "LongModerate",
        _ => "Primary",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use protobufs::{from_radio::PayloadVariant as F, FromRadio};

    const ME: u32 = 0x0000_beef;
    const ANNA: u32 = 0xa1b2_c3d4;

    fn radio(p: F) -> FromRadio {
        FromRadio { id: 0, payload_variant: Some(p) }
    }

    fn text(from: u32, to: u32, id: u32, channel: u32, body: &str, reply: u32, emoji: u32) -> FromRadio {
        radio(F::Packet(protobufs::MeshPacket {
            from,
            to,
            id,
            channel,
            rx_time: 1_800_000_000,
            payload_variant: Some(mesh_packet::PayloadVariant::Decoded(protobufs::Data {
                portnum: PortNum::TextMessageApp as i32,
                payload: body.as_bytes().to_vec(),
                reply_id: reply,
                emoji,
                ..Default::default()
            })),
            ..Default::default()
        }))
    }

    fn mesh() -> Mesh {
        let mut m = Mesh::new(AccountId("a".into()), 0);
        m.ingest(radio(F::MyInfo(protobufs::MyNodeInfo { my_node_num: ME, ..Default::default() })), 0);
        m.ingest(radio(F::NodeInfo(protobufs::NodeInfo { num: ANNA, user: Some(protobufs::User { long_name: "Anna's T-Echo".into(), short_name: "ANNA".into(), ..Default::default() }), ..Default::default() })), 0);
        m
    }

    fn channel(index: i32, name: &str, role: protobufs::channel::Role) -> FromRadio {
        radio(F::Channel(protobufs::Channel { index, role: role as i32, settings: Some(protobufs::ChannelSettings { name: name.into(), ..Default::default() }) }))
    }

    #[test]
    fn channels_become_rooms_named_after_the_preset() {
        let mut m = mesh();
        let ev = m.ingest(channel(0, "", protobufs::channel::Role::Primary), 0);
        assert!(matches!(&ev[..], [AdapterEvent::ConversationUpserted(c)] if c.name == "Primary" && c.id.remote == "ch0"));
        let lora = protobufs::config::LoRaConfig { use_preset: true, modem_preset: protobufs::config::lo_ra_config::ModemPreset::LongFast as i32, ..Default::default() };
        let ev = m.ingest(radio(F::Config(protobufs::Config { payload_variant: Some(protobufs::config::PayloadVariant::Lora(lora)) })), 0);
        assert!(matches!(&ev[..], [AdapterEvent::ConversationUpserted(c)] if c.name == "LongFast"));
        let ev = m.ingest(channel(1, "Team", protobufs::channel::Role::Secondary), 0);
        assert!(matches!(&ev[..], [AdapterEvent::ConversationUpserted(c)] if c.name == "Team"));
        // A slot that's off isn't a room.
        assert!(m.ingest(channel(2, "", protobufs::channel::Role::Disabled), 0).is_empty());
        assert_eq!(m.conversations().len(), 2);
    }

    #[test]
    fn a_broadcast_is_a_channel_message() {
        let mut m = mesh();
        let ev = m.ingest(text(ANNA, BROADCAST, 7, 1, "hello mesh", 0, 0), 0);
        let [AdapterEvent::Message(msg)] = &ev[..] else { panic!("{ev:?}") };
        assert_eq!(msg.conversation.remote, "ch1");
        assert_eq!(msg.sender, "!a1b2c3d4");
        assert_eq!(msg.sender_name, "Anna's T-Echo");
        assert_eq!(msg.sent_at, 1_800_000_000_000);
        assert!(!msg.from_me);
        // Heard twice (passed on by another node): shown once.
        assert!(m.ingest(text(ANNA, BROADCAST, 7, 1, "hello mesh", 0, 0), 0).is_empty());
    }

    #[test]
    fn a_direct_message_opens_a_chat() {
        let mut m = mesh();
        let ev = m.ingest(text(ANNA, ME, 8, 0, "psst", 0, 0), 0);
        assert!(matches!(&ev[0], AdapterEvent::ConversationUpserted(c) if c.kind == ConversationKind::Direct && c.dm_user.as_deref() == Some("!a1b2c3d4")));
        assert!(matches!(&ev[1], AdapterEvent::Message(msg) if msg.conversation.remote == "!a1b2c3d4"));
        // Our own reply (echoed back) lands in the same chat, and the chat isn't announced again.
        let ev = m.ingest(text(ME, ANNA, 9, 0, "hi!", 8, 0), 0);
        let [AdapterEvent::Message(msg)] = &ev[..] else { panic!("{ev:?}") };
        assert!(msg.from_me);
        assert_eq!(msg.reply_to, Some(MessageId("8".into())));
        // Someone else's direct message isn't ours to show.
        assert!(m.ingest(text(ANNA, 0x1234, 10, 0, "not for you", 0, 0), 0).is_empty());
    }

    #[test]
    fn a_tapback_is_a_reaction() {
        let mut m = mesh();
        let ev = m.ingest(text(ANNA, BROADCAST, 11, 0, "👍", 7, 1), 0);
        assert!(matches!(&ev[..], [AdapterEvent::Reaction { target, key, .. }] if target.0 == "7" && key == "👍"));
    }

    #[test]
    fn a_new_name_renames_the_chat() {
        let mut m = mesh();
        m.ingest(text(ANNA, ME, 12, 0, "hey", 0, 0), 0);
        let ev = m.ingest(radio(F::NodeInfo(protobufs::NodeInfo { num: ANNA, user: Some(protobufs::User { long_name: "Anna".into(), ..Default::default() }), ..Default::default() })), 0);
        assert!(matches!(&ev[..], [AdapterEvent::ConversationUpserted(c)] if c.name == "Anna"));
    }

    #[test]
    fn ids_and_targets() {
        assert_eq!(node_id(ANNA), "!a1b2c3d4");
        assert_eq!(node_num("!a1b2c3d4"), Some(ANNA));
        assert_eq!(Target::of("ch3"), Some(Target::Channel(3)));
        assert_eq!(Target::of("ch9"), None);
        assert_eq!(Target::of("!a1b2c3d4"), Some(Target::Node(ANNA)));
        let m = mesh();
        assert_eq!(m.members().len(), 1);
    }
}
