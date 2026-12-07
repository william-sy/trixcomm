//! A Meshtastic radio as an account: plugged in over USB, over Bluetooth, or a node on the
//! network (TCP, port 4403). The radio's channels are rooms, direct messages to a node are 1:1 chats, and the nodes
//! it has heard are the people. Messages are short (200 bytes), text only; a reaction goes out as
//! a Meshtastic tapback. The radio keeps no history: what you see arrived while Trixcomm was on.

mod acks;
pub mod ask;
pub mod ble;
pub mod core;
mod history;
pub mod radio;
mod state;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use futures::stream::{BoxStream, StreamExt};
use meshtastic::api::{state::Configured, ConnectedStreamApi, StreamApi};
use meshtastic::packet::{PacketDestination, PacketReceiver, PacketRouter};
use meshtastic::protobufs::{self, from_radio, PortNum};
use meshtastic::types::{EncodedMeshPacketData, MeshChannel, NodeId};
use meshtastic::utils;
use rand::distr::{Alphanumeric, SampleString};
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use trix_core::adapter::{AdapterError, Result};
use trix_core::*;

pub use state::MAX_TEXT;
use history::{History, Record};
use state::{node_id, node_num, Mesh, Target};

pub const PROTOCOL: &str = "mesh";
/// Meshtastic's port for apps on the network.
const TCP_PORT: u16 = 4403;
/// How long the radio may take to send its node list and settings after connecting (Bluetooth
/// is slower, and may wait for the pairing dialog).
const CONFIG_TIMEOUT: Duration = Duration::from_secs(30);
const BLE_CONFIG_TIMEOUT: Duration = Duration::from_secs(120);
/// How long another node may take to answer a request (it may be several hops away).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
/// A remote admin session key is good for 300 s on the node; a fresh one is asked for before then.
const PASSKEY_LIFE: Duration = Duration::from_secs(240);
/// A radio's long name, at most (the radio's own limit is 39 bytes).
const MAX_LONG_NAME: usize = 39;
/// The radio retries a few times and then reports an error; without any answer by now, the
/// message counts as sent (the mesh may still have it).
const ACK_TIMEOUT: Duration = Duration::from_secs(90);

/// How Trixcomm reaches the radio.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Link {
    /// A USB serial port: "/dev/cu.usbmodem1101", "/dev/ttyACM0", "COM3".
    Serial { port: String },
    /// A node on the network: "192.168.1.20" or "meshtastic.local:4403".
    Tcp { address: String },
    /// A radio over Bluetooth, by the name it advertises ("Heltec_a1b2", "MeshCore-Willem").
    Bluetooth { name: String },
}

impl Link {
    fn describe(&self) -> String {
        match self {
            Link::Serial { port } => port.rsplit('/').next().unwrap_or(port).to_owned(),
            Link::Tcp { address } => address.clone(),
            Link::Bluetooth { name } => name.clone(),
        }
    }

    fn config_timeout(&self) -> Duration {
        if matches!(self, Link::Bluetooth { .. }) { BLE_CONFIG_TIMEOUT } else { CONFIG_TIMEOUT }
    }

    /// Connects and asks the radio for its settings (which it then sends as packets). Over
    /// Bluetooth, the link under the radio's new name when it was renamed.
    async fn open(&self) -> Result<(PacketReceiver, ConnectedStreamApi<Configured>, Option<Link>)> {
        let api = StreamApi::new();
        let mut renamed = None;
        let (packets, api) = match self {
            Link::Serial { port } => api.connect(utils::stream::build_serial_stream(port.clone(), None, None, None).map_err(err)?).await,
            Link::Tcp { address } => {
                let address = if address.contains(':') { address.trim().to_owned() } else { format!("{}:{TCP_PORT}", address.trim()) };
                api.connect(utils::stream::build_tcp_stream(address).await.map_err(|e| AdapterError::Network(e.to_string()))?).await
            }
            Link::Bluetooth { name } => {
                let (stream, now) = ble::meshtastic(name).await?;
                if now != *name {
                    renamed = Some(Link::Bluetooth { name: now });
                }
                api.connect(stream).await
            }
        };
        let api = api.configure(utils::generate_rand_id()).await.map_err(err)?;
        Ok((packets, api, renamed))
    }
}

/// The USB serial ports that could be a radio (Bluetooth and debug ports left out).
pub fn serial_ports() -> Vec<String> {
    let ports = utils::stream::available_serial_ports().unwrap_or_default();
    ports
        .into_iter()
        .filter(|p| {
            let l = p.to_lowercase();
            !l.contains("bluetooth") && !l.contains("debug-console") && !l.starts_with("/dev/tty.") && !l.contains("wlan")
        })
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Session {
    link: Link,
    /// Our node number, as the radio said at sign-in.
    node: u32,
    /// The key of the history kept on this computer (hex; made on first start when missing).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    history_key: Option<String>,
}

pub(crate) fn new_key() -> String {
    (0..32).map(|_| format!("{:02x}", rand::random::<u8>())).collect()
}

pub(crate) fn key_bytes(hex: &str) -> Vec<u8> {
    (0..hex.len() / 2).filter_map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()).collect()
}

pub(crate) fn err(e: impl std::fmt::Display) -> AdapterError {
    AdapterError::Other(e.to_string())
}

pub(crate) fn now() -> Timestamp {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as Timestamp).unwrap_or(0)
}

/// Adds a radio: connects, waits for its node list and settings, and takes its name.
pub async fn login(link: Link, data_dir: &Path) -> Result<(Arc<MeshAdapter>, Vec<u8>)> {
    let (mut packets, api, renamed) = link.open().await?;
    let link = renamed.unwrap_or(link);
    let mut mesh = Mesh::new(AccountId(String::new()), 0);
    let done = tokio::time::timeout(link.config_timeout(), async {
        while let Some(packet) = packets.recv().await {
            let complete = matches!(packet.payload_variant, Some(from_radio::PayloadVariant::ConfigCompleteId(_)));
            mesh.ingest(packet, now());
            if complete {
                return true;
            }
        }
        false
    })
    .await;
    let _ = api.disconnect().await;
    match done {
        Ok(true) if mesh.me != 0 => {}
        Ok(_) => return Err(err("the radio closed the connection; is it a Meshtastic radio?")),
        Err(_) => return Err(AdapterError::Network("no answer from the radio; is it a Meshtastic radio, and not in use by another app?".into())),
    }
    let name = mesh.name_of(mesh.me);
    let session = Session { link, node: mesh.me, history_key: Some(new_key()) };
    let blob = serde_json::to_vec(&session).map_err(err)?;
    let account = Account {
        id: AccountId(Alphanumeric.sample_string(&mut rand::rng(), 12)),
        protocol: ProtocolId(PROTOCOL.into()),
        org_name: format!("Meshtastic · {name}"),
        user_id: node_id(mesh.me),
        display_name: name,
        avatar_url: None,
    };
    let adapter = Arc::new(MeshAdapter::new(account, session, data_dir));
    register(&adapter);
    Ok((adapter, blob))
}

/// What the task that holds the connection is asked to do.
enum Command {
    Send(Outbound),
    /// The radio's own name (its "owner"), as other nodes see it.
    Rename { long: String, short: String, done: oneshot::Sender<Result<()>> },
    /// A setting (LoRa: region, preset, hops); the radio restarts to apply it.
    Config { config: protobufs::Config, done: oneshot::Sender<Result<()>> },
    /// A channel slot: added, changed, or turned off.
    Channel { channel: protobufs::Channel, done: oneshot::Sender<Result<()>> },
    /// A packet of our own making (a request to a node, an admin message): answered once the
    /// expected answer comes (None: once it's handed to the radio).
    Request { packet: protobufs::MeshPacket, expect: Option<ask::Expect>, done: oneshot::Sender<Result<protobufs::MeshPacket>> },
}

/// The radios signed in, so the host can reach one's settings (they aren't part of the
/// protocol-neutral adapter interface).
static RADIOS: Mutex<Vec<(String, Weak<MeshAdapter>)>> = Mutex::new(Vec::new());

fn register(adapter: &Arc<MeshAdapter>) {
    let id = adapter.account().id.0;
    let mut radios = RADIOS.lock().unwrap();
    radios.retain(|(a, w)| *a != id && w.strong_count() > 0);
    radios.push((id, Arc::downgrade(adapter)));
}

/// The radio of a signed-in Meshtastic account.
pub fn radio(account: &str) -> Option<Arc<MeshAdapter>> {
    RADIOS.lock().unwrap().iter().find(|(a, _)| a == account).and_then(|(_, w)| w.upgrade())
}

/// Something to send, handed to the task that holds the connection.
struct Outbound {
    to: Target,
    text: String,
    reply_to: Option<u32>,
    /// A tapback: `text` is the emoji, `reply_to` the message.
    emoji: bool,
    done: oneshot::Sender<Result<u32>>,
}

pub struct MeshAdapter {
    account: Mutex<Account>,
    session: Arc<Mutex<Session>>,
    /// Remote admin session keys, per node, with when they came.
    passkeys: Mutex<HashMap<u32, (Vec<u8>, Instant)>>,
    /// Nodes opened for administering: their LoRa settings, the base for a change.
    remote_lora: Mutex<HashMap<u32, protobufs::config::LoRaConfig>>,
    /// Where the history is kept ("…/mesh").
    dir: PathBuf,
    history: Mutex<Option<Arc<History>>>,
    /// The last read mark kept per chat (not written again for the same message).
    reads: Mutex<HashMap<String, String>>,
    mesh: Arc<Mutex<Mesh>>,
    outbox: Mutex<Option<mpsc::UnboundedSender<Command>>>,
    events: Mutex<Option<mpsc::UnboundedSender<AdapterEvent>>>,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl MeshAdapter {
    fn new(account: Account, session: Session, data_dir: &Path) -> Self {
        let mesh = Arc::new(Mutex::new(Mesh::new(account.id.clone(), session.node)));
        Self {
            account: Mutex::new(account),
            session: Arc::new(Mutex::new(session)),
            passkeys: Mutex::default(),
            remote_lora: Mutex::default(),
            dir: data_dir.join("mesh"),
            history: Mutex::new(None),
            reads: Mutex::default(),
            mesh,
            outbox: Mutex::new(None),
            events: Mutex::new(None),
            task: Mutex::new(None),
        }
    }

    pub fn restore(account: Account, blob: &[u8], data_dir: &Path) -> Result<Arc<Self>> {
        let session: Session = serde_json::from_slice(blob).map_err(err)?;
        let adapter = Arc::new(Self::new(account, session, data_dir));
        register(&adapter);
        Ok(adapter)
    }

    /// Opens the history (a key is made and stored first if the account has none yet) and puts
    /// what it kept back on screen: chats, messages, tapbacks, how far each chat was read.
    fn replay(&self, out: &Out) {
        let key = {
            let mut session = self.session.lock().unwrap();
            if session.history_key.is_none() {
                session.history_key = Some(new_key());
                if let Ok(blob) = serde_json::to_vec(&*session) {
                    out.forward(AdapterEvent::SessionChanged { account: self.account.lock().unwrap().id.clone(), session: blob });
                }
            }
            key_bytes(session.history_key.as_deref().unwrap_or_default())
        };
        let (history, records) = match History::open(&self.dir, &self.account.lock().unwrap().id.0.clone(), &key) {
            Ok(opened) => opened,
            Err(e) => return log::warn!("meshtastic: no history kept: {e}"),
        };
        let history = Arc::new(history);
        *self.history.lock().unwrap() = Some(history.clone());
        let mut mesh = self.mesh.lock().unwrap();
        let replayed: Vec<AdapterEvent> = records.iter().filter_map(|r| mesh.replay(r)).collect();
        for conversation in mesh.conversations() {
            out.forward(AdapterEvent::ConversationUpserted(conversation));
        }
        drop(mesh);
        let mut positions = HashMap::new();
        for event in replayed {
            if let AdapterEvent::Message(m) = &event {
                positions.insert((m.conversation.remote.clone(), m.id.0.clone()), m.pos);
            }
            out.forward(event);
        }
        let mut reads = self.reads.lock().unwrap();
        for record in &records {
            match record {
                Record::Read { conv, id } => {
                    reads.insert(conv.clone(), id.clone());
                }
                Record::Chan { index, name } => {
                    out.chans.lock().unwrap().insert(*index, name.clone());
                }
                _ => {}
            }
        }
        for (conv, id) in reads.iter() {
            if let Some(pos) = positions.get(&(conv.clone(), id.clone())) {
                out.forward(AdapterEvent::OwnReadReceipt { conversation: ConversationId { account: self.account.lock().unwrap().id.clone(), remote: conv.clone() }, thread_root: None, pos: *pos, at: now(), all_threads: true });
            }
        }
        *out.history.lock().unwrap() = Some(history);
    }

    /// Queues a packet and waits until the mesh has it (acknowledged, or no answer for a while);
    /// its packet id, or why the mesh couldn't deliver it.
    async fn transmit(&self, to: Target, text: String, reply_to: Option<u32>, emoji: bool) -> Result<u32> {
        if text.len() > MAX_TEXT {
            return Err(err(format!("too long for the mesh: {} of {MAX_TEXT} bytes", text.len())));
        }
        let outbox = self.outbox.lock().unwrap().clone().ok_or_else(|| err("not connected to the radio"))?;
        let (done, answer) = oneshot::channel();
        outbox.send(Command::Send(Outbound { to, text, reply_to, emoji, done })).map_err(|_| err("not connected to the radio"))?;
        answer.await.map_err(|_| AdapterError::Network("the radio went away".into()))?
    }
}

/// The radio's settings (Settings → Accounts): read from what it sent at connecting, changed
/// through the connection.
impl MeshAdapter {
    async fn command(&self, make: impl FnOnce(oneshot::Sender<Result<()>>) -> Command) -> Result<()> {
        let outbox = self.outbox.lock().unwrap().clone().ok_or_else(|| err("not connected to the radio"))?;
        let (done, answer) = oneshot::channel();
        outbox.send(make(done)).map_err(|_| err("not connected to the radio"))?;
        answer.await.map_err(|_| AdapterError::Network("the radio went away".into()))?
    }

    pub fn radio_settings(&self) -> radio::RadioSettings {
        let mesh = self.mesh.lock().unwrap();
        let mut settings = radio::settings(mesh.lora.as_ref(), &mesh.settings, 0);
        let fixed = mesh.position_config.as_ref().is_some_and(|p| p.fixed_position);
        settings.location = mesh.nodes.get(&mesh.me).and_then(|n| n.position).map(|(latitude, longitude)| radio::Location { latitude, longitude, fixed });
        settings.security = mesh.security.as_ref().filter(|s| !s.public_key.is_empty()).map(radio::security);
        settings
    }

    /// Region, preset and hops; the radio restarts to apply them.
    pub async fn set_lora(&self, region: &str, preset: &str, hop_limit: u32) -> Result<()> {
        let lora = radio::changed_lora(self.mesh.lock().unwrap().lora.as_ref(), region, preset, hop_limit).map_err(err)?;
        let config = protobufs::Config { payload_variant: Some(protobufs::config::PayloadVariant::Lora(lora)) };
        self.command(|done| Command::Config { config, done }).await
    }

    /// Adds a channel (index None: the first free slot) or changes one: its name, and a new
    /// private key when asked (`new_key`), or the default public one (`public`).
    pub async fn save_channel(&self, index: Option<u32>, name: &str, new_key: bool, public: bool) -> Result<u32> {
        let name = name.trim();
        if name.len() > radio::MAX_CHANNEL_NAME {
            return Err(err(format!("a channel's name is at most {} bytes", radio::MAX_CHANNEL_NAME)));
        }
        let (index, mut settings) = {
            let mesh = self.mesh.lock().unwrap();
            match index {
                Some(i) => (i, mesh.settings.get(&i).cloned().ok_or_else(|| err("no such channel"))?),
                None => {
                    let free = (1..8).find(|i| !mesh.settings.contains_key(i)).ok_or_else(|| err("the radio has no free channel (8 at most)"))?;
                    (free, protobufs::ChannelSettings { psk: radio::new_key(), ..Default::default() })
                }
            }
        };
        if index > 0 && name.is_empty() {
            return Err(err("a channel needs a name"));
        }
        settings.name = name.to_owned();
        if new_key {
            settings.psk = radio::new_key();
        } else if public {
            settings.psk = vec![1];
        }
        let channel = radio::channel(index, Some(settings));
        self.command(|done| Command::Channel { channel, done }).await?;
        Ok(index)
    }

    /// Turns a channel off (not the primary one).
    pub async fn remove_channel(&self, index: u32) -> Result<()> {
        if index == 0 {
            return Err(err("the primary channel stays"));
        }
        let channel = radio::channel(index, None);
        self.command(|done| Command::Channel { channel, done }).await
    }

    /// A link (and its QR code) that adds this channel to another radio, with the LoRa settings.
    pub fn share_channel(&self, index: u32) -> Result<(String, Option<String>)> {
        let mesh = self.mesh.lock().unwrap();
        let settings = mesh.settings.get(&index).cloned().ok_or_else(|| err("no such channel"))?;
        let url = radio::link(&[settings], mesh.lora.as_ref(), true);
        let svg = radio::qr_svg(&url);
        Ok((url, svg))
    }

    /// What joining a channel link would add, and whether the radio's settings differ.
    pub fn preview_link(&self, url: &str) -> Result<radio::LinkPreview> {
        let set = radio::parse_link(url).ok_or_else(|| err("that isn't a Meshtastic channel link"))?;
        let mesh = self.mesh.lock().unwrap();
        Ok(radio::preview(&mesh.settings, mesh.lora.as_ref(), &set))
    }

    /// Adds the link's channels in free slots; `use_its_radio_settings`: also take its preset
    /// and region (the radio then restarts). The names added.
    pub async fn join_link(&self, url: &str, use_its_radio_settings: bool) -> Result<Vec<String>> {
        let set = radio::parse_link(url).ok_or_else(|| err("that isn't a Meshtastic channel link"))?;
        let (add, _, full) = radio::plan_join(&self.mesh.lock().unwrap().settings, &set);
        if add.is_empty() && full {
            return Err(err("the radio has no free channel (8 at most)"));
        }
        let mut names = vec![];
        for (index, settings) in add {
            names.push(settings.name.clone());
            let channel = radio::channel(index, Some(settings));
            self.command(|done| Command::Channel { channel, done }).await?;
        }
        if use_its_radio_settings {
            if let Some(theirs) = set.lora_config {
                let mut lora = self.mesh.lock().unwrap().lora.clone().unwrap_or_default();
                lora.use_preset = theirs.use_preset;
                lora.modem_preset = theirs.modem_preset;
                if theirs.region != 0 {
                    lora.region = theirs.region;
                }
                let config = protobufs::Config { payload_variant: Some(protobufs::config::PayloadVariant::Lora(lora)) };
                self.command(|done| Command::Config { config, done }).await?;
            }
        }
        Ok(names)
    }
}

/// Asking other nodes things, the radio's own location and who may administer it, and
/// administering another node over the mesh.
impl MeshAdapter {
    async fn request(&self, packet: protobufs::MeshPacket, expect: Option<ask::Expect>) -> Result<protobufs::MeshPacket> {
        let outbox = self.outbox.lock().unwrap().clone().ok_or_else(|| err("not connected to the radio"))?;
        let (done, answer) = oneshot::channel();
        outbox.send(Command::Request { packet, expect, done }).map_err(|_| err("not connected to the radio"))?;
        answer.await.map_err(|_| AdapterError::Network("the radio went away".into()))?
    }

    fn me(&self) -> u32 {
        self.mesh.lock().unwrap().me
    }

    fn node(user_id: &str) -> Result<u32> {
        node_num(user_id).ok_or_else(|| err(format!("{user_id} isn't a node id")))
    }

    /// The way to a node and back, through the nodes that passed it on.
    pub async fn traceroute(&self, node: &str) -> Result<ask::Route> {
        let (to, me) = (Self::node(node)?, self.me());
        let answer = self.request(ask::traceroute(me, to), Some(ask::Expect::Reply)).await?;
        ask::route(&answer, me, &self.mesh.lock().unwrap()).ok_or_else(|| err("the answer couldn't be read"))
    }

    /// Asks a node where it is (ours isn't sent along). None: it doesn't share its position.
    pub async fn ask_position(&self, node: &str) -> Result<Option<(f64, f64)>> {
        let (to, me) = (Self::node(node)?, self.me());
        let answer = self.request(ask::position(me, to, None), Some(ask::Expect::Reply)).await?;
        let found = ask::position_of(&answer);
        if let Some(position) = found {
            self.mesh.lock().unwrap().nodes.entry(to).or_default().position = Some(position);
        }
        Ok(found)
    }

    /// Asks a node for its battery, voltage and air time.
    pub async fn ask_telemetry(&self, node: &str) -> Result<ask::Telemetry> {
        let (to, me) = (Self::node(node)?, self.me());
        let answer = self.request(ask::telemetry(me, to), Some(ask::Expect::Reply)).await?;
        let found = ask::telemetry_of(&answer).ok_or_else(|| err("the answer couldn't be read"))?;
        if let Some(battery) = found.battery {
            self.mesh.lock().unwrap().nodes.entry(to).or_default().battery = Some(battery);
        }
        Ok(found)
    }

    /// Fixes the radio's position (it then tells the mesh this one instead of its GPS's).
    pub async fn set_position(&self, lat: f64, lon: f64) -> Result<()> {
        ask::valid(lat, lon).map_err(err)?;
        let me = self.me();
        self.request(ask::admin(me, me, protobufs::admin_message::PayloadVariant::SetFixedPosition(ask::fixed(lat, lon)), vec![], false), None).await?;
        let mut mesh = self.mesh.lock().unwrap();
        mesh.nodes.entry(me).or_default().position = Some((lat, lon));
        mesh.position_config.get_or_insert_with(Default::default).fixed_position = true;
        Ok(())
    }

    /// Takes the fixed position away (the radio's GPS, if it has one, takes over).
    pub async fn clear_position(&self) -> Result<()> {
        let me = self.me();
        self.request(ask::admin(me, me, protobufs::admin_message::PayloadVariant::RemoveFixedPosition(true), vec![], false), None).await?;
        let mut mesh = self.mesh.lock().unwrap();
        mesh.nodes.entry(me).or_default().position = None;
        mesh.position_config.get_or_insert_with(Default::default).fixed_position = false;
        Ok(())
    }

    /// Who may administer this radio over the mesh (their radios' public keys), and whether it's
    /// managed: then only they can change it, not Trixcomm over USB or Bluetooth.
    pub async fn set_admin(&self, keys: &[String], managed: bool) -> Result<()> {
        let keys = radio::parse_admin_keys(keys).map_err(err)?;
        if managed && keys.is_empty() {
            return Err(err("add an admin key first: a managed radio can only be changed by its admins"));
        }
        let mut security = self.mesh.lock().unwrap().security.clone().ok_or_else(|| err("the radio hasn't sent its security settings (it needs firmware 2.5 or later)"))?;
        // Sent back whole: a radio given no private key makes new keys.
        if security.private_key.len() != 32 {
            return Err(err("the radio didn't share its keys, so its security settings can't be changed from here"));
        }
        security.admin_key = keys;
        security.is_managed = managed;
        let config = protobufs::Config { payload_variant: Some(protobufs::config::PayloadVariant::Security(security)) };
        self.command(|done| Command::Config { config, done }).await
    }

    /// An admin "get" to another node; its answer brings a session key for the changes after.
    async fn remote_get(&self, to: u32, variant: protobufs::admin_message::PayloadVariant) -> Result<protobufs::AdminMessage> {
        let me = self.me();
        let answer = self.request(ask::admin(me, to, variant, vec![], true), Some(ask::Expect::Reply)).await?;
        let message = ask::admin_of(&answer).ok_or_else(|| err("the answer couldn't be read"))?;
        if !message.session_passkey.is_empty() {
            self.passkeys.lock().unwrap().insert(to, (message.session_passkey.clone(), Instant::now()));
        }
        Ok(message)
    }

    /// An admin change on another node, with a fresh enough session key (asked for first).
    async fn remote_set(&self, to: u32, variant: protobufs::admin_message::PayloadVariant) -> Result<()> {
        let fresh = |a: &Self| a.passkeys.lock().unwrap().get(&to).filter(|(_, at)| at.elapsed() < PASSKEY_LIFE).map(|(k, _)| k.clone());
        let key = match fresh(self) {
            Some(key) => key,
            None => {
                self.remote_get(to, protobufs::admin_message::PayloadVariant::GetOwnerRequest(true)).await?;
                fresh(self).ok_or_else(|| err("that node didn't start an admin session (firmware 2.5 or later?)"))?
            }
        };
        let me = self.me();
        self.request(ask::admin(me, to, variant, key, false), Some(ask::Expect::Ack)).await.map(drop)
    }

    /// Opens another node for administering: its names, LoRa settings and position. Fails when
    /// it doesn't list this radio's key as an admin key.
    pub async fn remote_open(&self, node: &str) -> Result<radio::RemoteNode> {
        use protobufs::admin_message::{ConfigType, PayloadVariant as A};
        use protobufs::config::PayloadVariant as C;
        let to = Self::node(node)?;
        let owner = match self.remote_get(to, A::GetOwnerRequest(true)).await?.payload_variant {
            Some(A::GetOwnerResponse(user)) => user,
            _ => return Err(err("that node didn't say who it is")),
        };
        let lora = match self.remote_get(to, A::GetConfigRequest(ConfigType::LoraConfig as i32)).await?.payload_variant {
            Some(A::GetConfigResponse(protobufs::Config { payload_variant: Some(C::Lora(lora)) })) => Some(lora),
            _ => None,
        };
        let fixed = match self.remote_get(to, A::GetConfigRequest(ConfigType::PositionConfig as i32)).await?.payload_variant {
            Some(A::GetConfigResponse(protobufs::Config { payload_variant: Some(C::Position(p)) })) => p.fixed_position,
            _ => false,
        };
        let position = self.mesh.lock().unwrap().nodes.get(&to).and_then(|n| n.position);
        if let Some(lora) = &lora {
            self.remote_lora.lock().unwrap().insert(to, lora.clone());
        }
        Ok(radio::remote(node_id(to), owner, lora.as_ref(), fixed, position))
    }

    pub async fn remote_rename(&self, node: &str, long: &str, short: &str) -> Result<()> {
        let (long, short) = (long.trim(), short.trim());
        if long.is_empty() || long.len() > MAX_LONG_NAME || short.is_empty() || short.len() > 4 {
            return Err(err(format!("a name is 1 to {MAX_LONG_NAME} bytes, a short name 1 to 4")));
        }
        let user = protobufs::User { long_name: long.to_owned(), short_name: short.to_owned(), ..Default::default() };
        self.remote_set(Self::node(node)?, protobufs::admin_message::PayloadVariant::SetOwner(user)).await
    }

    /// Another node's region, preset and hops (it restarts to apply them).
    pub async fn remote_set_lora(&self, node: &str, region: &str, preset: &str, hop_limit: u32) -> Result<()> {
        let to = Self::node(node)?;
        let current = self.remote_lora.lock().unwrap().get(&to).cloned().ok_or_else(|| err("open the node first"))?;
        let lora = radio::changed_lora(Some(&current), region, preset, hop_limit).map_err(err)?;
        let config = protobufs::Config { payload_variant: Some(protobufs::config::PayloadVariant::Lora(lora.clone())) };
        self.remote_set(to, protobufs::admin_message::PayloadVariant::SetConfig(config)).await?;
        self.remote_lora.lock().unwrap().insert(to, lora);
        Ok(())
    }

    pub async fn remote_set_position(&self, node: &str, lat: f64, lon: f64) -> Result<()> {
        ask::valid(lat, lon).map_err(err)?;
        let to = Self::node(node)?;
        self.remote_set(to, protobufs::admin_message::PayloadVariant::SetFixedPosition(ask::fixed(lat, lon))).await?;
        self.mesh.lock().unwrap().nodes.entry(to).or_default().position = Some((lat, lon));
        Ok(())
    }

    pub async fn remote_reboot(&self, node: &str) -> Result<()> {
        self.remote_set(Self::node(node)?, protobufs::admin_message::PayloadVariant::RebootSeconds(5)).await
    }
}

/// Catches the packet the library sends, so its id is known (and it shows as our message).
struct Router {
    me: u32,
    sent: Option<protobufs::MeshPacket>,
}

impl PacketRouter<(), std::io::Error> for Router {
    fn handle_packet_from_radio(&mut self, _packet: protobufs::FromRadio) -> std::result::Result<(), std::io::Error> {
        Ok(())
    }
    fn handle_mesh_packet(&mut self, packet: protobufs::MeshPacket) -> std::result::Result<(), std::io::Error> {
        self.sent = Some(packet);
        Ok(())
    }
    fn source_node_id(&self) -> NodeId {
        NodeId::new(self.me)
    }
}

/// Where events go: on to Trixcomm, and what's worth keeping into the history.
pub(crate) struct Out {
    pub(crate) events: mpsc::UnboundedSender<AdapterEvent>,
    pub(crate) history: Mutex<Option<Arc<History>>>,
    /// Channel names as last kept (written again only when one changes).
    pub(crate) chans: Mutex<HashMap<u32, String>>,
}

impl Out {
    /// Passes an event on, without keeping it (the history's own replay).
    pub(crate) fn forward(&self, event: AdapterEvent) {
        let _ = self.events.send(event);
    }

    /// Passes an event on and keeps it.
    pub(crate) fn send(&self, event: AdapterEvent) {
        if let Some(record) = self.record(&event) {
            if let Some(history) = &*self.history.lock().unwrap() {
                history.append(&record);
            }
        }
        self.forward(event);
    }

    fn record(&self, event: &AdapterEvent) -> Option<Record> {
        Some(match event {
            AdapterEvent::Message(m) => {
                let MessageBody::Text { plain, .. } = &m.body else { return None };
                Record::Msg { conv: m.conversation.remote.clone(), id: m.id.0.clone(), from: m.sender.clone(), name: m.sender_name.clone(), at: m.sent_at, text: plain.clone(), reply: m.reply_to.as_ref().map(|r| r.0.clone()), me: m.from_me }
            }
            AdapterEvent::Reaction { conversation, target, id, key, sender, sender_name, from_me, at } => {
                Record::React { conv: conversation.remote.clone(), target: target.0.clone(), id: id.0.clone(), from: sender.clone(), name: sender_name.clone(), key: key.clone(), at: *at, me: *from_me }
            }
            AdapterEvent::ConversationUpserted(c) => {
                // A channel ("ch2" on Meshtastic, "c2" on MeshCore): its slot after the letters.
                if c.kind != ConversationKind::Room {
                    return None;
                }
                let index: u32 = c.id.remote.trim_start_matches(|ch: char| ch.is_ascii_alphabetic()).parse().ok()?;
                if self.chans.lock().unwrap().insert(index, c.name.clone()).as_ref() == Some(&c.name) {
                    return None;
                }
                Record::Chan { index, name: c.name.clone() }
            }
            _ => return None,
        })
    }
}

/// A message handed to the radio, waiting for the mesh to acknowledge it.
struct Waiting {
    to: Target,
    /// Shown as our message once delivered (a failed one stays a failed copy, to retry).
    packet: protobufs::MeshPacket,
    done: oneshot::Sender<Result<u32>>,
    since: Instant,
}

/// Holds the connection: passes on what the radio says, sends what's queued, and reconnects
/// (the radio unplugged, the node rebooted) with growing pauses.
/// A request waiting for its answer.
struct Pending {
    to: u32,
    expect: ask::Expect,
    done: oneshot::Sender<Result<protobufs::MeshPacket>>,
    since: Instant,
}

async fn run(session: Arc<Mutex<Session>>, account: AccountId, mesh: Arc<Mutex<Mesh>>, out: Arc<Out>, mut outbox: mpsc::UnboundedReceiver<Command>) {
    let mut up = None;
    let mut wait = Duration::from_secs(2);
    let mut waiting: HashMap<u32, Waiting> = HashMap::new();
    let mut requests: HashMap<u32, Pending> = HashMap::new();
    let mut tick = tokio::time::interval(Duration::from_secs(5));
    loop {
        let (link, expected) = {
            let s = session.lock().unwrap();
            (s.link.clone(), s.node)
        };
        let reason = match link.open().await {
            Err(e) => e.to_string(),
            Ok((mut packets, mut api, renamed)) => {
                if let Some(renamed) = renamed {
                    // Found under its new Bluetooth name: kept, so it's found at once next time.
                    let mut s = session.lock().unwrap();
                    s.link = renamed;
                    if let Ok(blob) = serde_json::to_vec(&*s) {
                        out.forward(AdapterEvent::SessionChanged { account: account.clone(), session: blob });
                    }
                }
                mesh.lock().unwrap().reset_channels();
                let reason = loop {
                    tokio::select! {
                        packet = packets.recv() => {
                            let Some(packet) = packet else { break "the radio went away".to_owned() };
                            if let Some(from_radio::PayloadVariant::MyInfo(info)) = &packet.payload_variant {
                                // Another radio on that port (or the only one in Bluetooth reach).
                                if expected != 0 && info.my_node_num != expected {
                                    break format!("a different radio answered ({}, not {})", node_id(info.my_node_num), node_id(expected));
                                }
                            }
                            if let Some(from_radio::PayloadVariant::Packet(p)) = &packet.payload_variant {
                                if let Some((id, from, code)) = acks::routing(p) {
                                    if let Some(outcome) = waiting.get(&id).and_then(|w| acks::outcome(w.to, from, code)) {
                                        if let Some(w) = waiting.remove(&id) {
                                            settle(&mesh, &out, w, outcome);
                                        }
                                    }
                                    if let Some(r) = requests.get(&id) {
                                        if code != 0 {
                                            let r = requests.remove(&id).expect("just seen");
                                            let _ = r.done.send(Err(AdapterError::Other(acks::reason(code, false).to_owned())));
                                        } else if r.expect == ask::Expect::Ack && from == r.to {
                                            let r = requests.remove(&id).expect("just seen");
                                            let _ = r.done.send(Ok(p.clone()));
                                        }
                                    }
                                }
                                if let Some((id, from)) = ask::reply(p) {
                                    if requests.get(&id).is_some_and(|r| r.expect == ask::Expect::Reply && r.to == from) {
                                        let r = requests.remove(&id).expect("just seen");
                                        let _ = r.done.send(Ok(p.clone()));
                                    }
                                }
                            }
                            for event in mesh.lock().unwrap().ingest(packet, now()) {
                                if matches!(event, AdapterEvent::Connected) {
                                    if up == Some(true) {
                                        continue;
                                    }
                                    up = Some(true);
                                    wait = Duration::from_secs(2);
                                }
                                out.send(event);
                            }
                        }
                        queued = outbox.recv() => {
                            let Some(queued) = queued else {
                                let _ = api.disconnect().await;
                                return;
                            };
                            match queued {
                                Command::Send(queued) => match send(&mut api, &mesh, &queued).await {
                                    Ok(packet) => {
                                        waiting.insert(packet.id, Waiting { to: queued.to, packet, done: queued.done, since: Instant::now() });
                                    }
                                    Err(e) => {
                                        let _ = queued.done.send(Err(e));
                                    }
                                },
                                Command::Rename { long, short, done } => {
                                    let mut router = Router { me: mesh.lock().unwrap().me, sent: None };
                                    let user = protobufs::User { long_name: long, short_name: short, ..Default::default() };
                                    let _ = done.send(api.update_user(&mut router, user).await.map_err(err));
                                }
                                Command::Config { config, done } => {
                                    let mut router = Router { me: mesh.lock().unwrap().me, sent: None };
                                    let result = api.update_config(&mut router, config.clone()).await.map_err(err);
                                    if result.is_ok() {
                                        // Known at once; the radio confirms after its restart.
                                        let update = protobufs::FromRadio { id: 0, payload_variant: Some(from_radio::PayloadVariant::Config(config)) };
                                        for event in mesh.lock().unwrap().ingest(update, now()) {
                                            out.send(event);
                                        }
                                    }
                                    let _ = done.send(result);
                                }
                                Command::Channel { channel, done } => {
                                    let mut router = Router { me: mesh.lock().unwrap().me, sent: None };
                                    let result = api.update_channel_config(&mut router, channel.clone()).await.map_err(err);
                                    if result.is_ok() {
                                        // The channel's chat shows up (or goes) right away.
                                        let update = protobufs::FromRadio { id: 0, payload_variant: Some(from_radio::PayloadVariant::Channel(channel)) };
                                        for event in mesh.lock().unwrap().ingest(update, now()) {
                                            out.send(event);
                                        }
                                    }
                                    let _ = done.send(result);
                                }
                                Command::Request { packet, expect, done } => {
                                    let (id, to) = (packet.id, packet.to);
                                    match api.send_to_radio_packet(Some(protobufs::to_radio::PayloadVariant::Packet(packet.clone()))).await {
                                        Err(e) => drop(done.send(Err(err(e)))),
                                        Ok(()) => match expect {
                                            None => drop(done.send(Ok(packet))),
                                            Some(expect) => {
                                                requests.insert(id, Pending { to, expect, done, since: Instant::now() });
                                            }
                                        },
                                    }
                                }
                            }
                        }
                        _ = tick.tick() => {
                            let late: Vec<u32> = requests.iter().filter(|(_, r)| r.since.elapsed() > REQUEST_TIMEOUT).map(|(id, _)| *id).collect();
                            for id in late {
                                if let Some(r) = requests.remove(&id) {
                                    let _ = r.done.send(Err(AdapterError::Other("no answer from that node".into())));
                                }
                            }
                            let late: Vec<u32> = waiting.iter().filter(|(_, w)| w.since.elapsed() > ACK_TIMEOUT).map(|(id, _)| *id).collect();
                            for id in late {
                                if let Some(w) = waiting.remove(&id) {
                                    settle(&mesh, &out, w, acks::Outcome::Delivered);
                                }
                            }
                        }
                    }
                };
                let _ = api.disconnect().await;
                reason
            }
        };
        // What the radio already has may still go out: shown as sent.
        for (_, w) in waiting.drain() {
            settle(&mesh, &out, w, acks::Outcome::Delivered);
        }
        for (_, r) in requests.drain() {
            let _ = r.done.send(Err(AdapterError::Network("the radio went away before the answer came".into())));
        }
        if out.events.is_closed() {
            return;
        }
        if up.replace(false) != Some(false) {
            log::warn!("meshtastic ({}): {reason}", link.describe());
            out.forward(AdapterEvent::ConnectionLost { reason });
        }
        // Messages queued meanwhile fail now, instead of waiting for a radio that's gone.
        while let Ok(queued) = outbox.try_recv() {
            let gone = || AdapterError::Network("not connected to the radio".into());
            match queued {
                Command::Send(q) => drop(q.done.send(Err(gone()))),
                Command::Rename { done, .. } | Command::Config { done, .. } | Command::Channel { done, .. } => drop(done.send(Err(gone()))),
                Command::Request { done, .. } => drop(done.send(Err(gone()))),
            }
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(Duration::from_secs(30));
    }
}

/// The mesh answered about a message: shown as ours and the sender told, or failed with why.
fn settle(mesh: &Mutex<Mesh>, out: &Out, w: Waiting, outcome: acks::Outcome) {
    let id = w.packet.id;
    match outcome {
        acks::Outcome::Delivered => {
            // The radio doesn't echo what we send: our message (or tapback) is shown from here.
            let echo = protobufs::FromRadio { id: 0, payload_variant: Some(from_radio::PayloadVariant::Packet(w.packet)) };
            for event in mesh.lock().unwrap().ingest(echo, now()) {
                out.send(event);
            }
            let _ = w.done.send(Ok(id));
        }
        acks::Outcome::Failed(why) => {
            log::info!("meshtastic: message {id} not delivered: {why}");
            let _ = w.done.send(Err(AdapterError::Other(format!("Not delivered: {why}"))));
        }
    }
}

/// Hands a message to the radio; the packet as sent (its id is what the mesh's answer names).
async fn send(api: &mut ConnectedStreamApi<Configured>, mesh: &Mutex<Mesh>, out: &Outbound) -> Result<protobufs::MeshPacket> {
    let mut router = Router { me: mesh.lock().unwrap().me, sent: None };
    let (destination, channel) = match out.to {
        Target::Channel(index) => (PacketDestination::Broadcast, index),
        Target::Node(num) => (PacketDestination::Node(NodeId::new(num)), 0),
    };
    let data = EncodedMeshPacketData::new(out.text.as_bytes().to_vec());
    let channel = MeshChannel::new(channel).map_err(err)?;
    // Acknowledged by the mesh; a reply or tapback names the message it's about.
    api.send_mesh_packet(&mut router, data, PortNum::TextMessageApp, destination, channel, true, false, true, out.reply_to, out.emoji.then_some(1))
        .await
        .map_err(err)?;
    router.sent.ok_or_else(|| err("the radio didn't take the message"))
}

#[async_trait]
impl ProtocolAdapter for MeshAdapter {
    fn account(&self) -> Account {
        self.account.lock().unwrap().clone()
    }

    /// The account carries the radio's name as it is now.
    async fn refresh_profile(&self) -> Result<Account> {
        let mut account = self.account.lock().unwrap();
        let mesh = self.mesh.lock().unwrap();
        let name = mesh.name_of(mesh.me);
        account.org_name = format!("Meshtastic · {name}");
        account.display_name = name;
        Ok(account.clone())
    }

    /// Renames the radio (its long name; the short one stays, or is made from it). Other nodes
    /// see it the next time the radio tells the mesh who it is.
    async fn set_display_name(&self, name: &str) -> Result<()> {
        let long = name.trim().to_owned();
        if long.is_empty() || long.len() > MAX_LONG_NAME {
            return Err(err(format!("a radio's name is 1 to {MAX_LONG_NAME} bytes")));
        }
        let (me, short) = {
            let mesh = self.mesh.lock().unwrap();
            (mesh.me, mesh.nodes.get(&mesh.me).map(|n| n.short_name.clone()).unwrap_or_default())
        };
        let short = if short.is_empty() { long.chars().filter(|c| c.is_alphanumeric()).take(4).collect() } else { short };
        let outbox = self.outbox.lock().unwrap().clone().ok_or_else(|| err("not connected to the radio"))?;
        let (done, answer) = oneshot::channel();
        outbox.send(Command::Rename { long: long.clone(), short: short.clone(), done }).map_err(|_| err("not connected to the radio"))?;
        answer.await.map_err(|_| AdapterError::Network("the radio went away".into()))??;
        let mut mesh = self.mesh.lock().unwrap();
        let node = mesh.nodes.entry(me).or_default();
        node.long_name = long;
        node.short_name = short;
        Ok(())
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities { reactions: true, ..Capabilities::default() }
    }

    async fn start(&self) -> Result<BoxStream<'static, AdapterEvent>> {
        let (events, stream) = mpsc::unbounded_channel();
        let out = Arc::new(Out { events: events.clone(), history: Mutex::new(None), chans: Mutex::default() });
        // After a restart: the chats from before show right away, the radio fills in the rest.
        self.replay(&out);
        let (outbox, queued) = mpsc::unbounded_channel();
        *self.outbox.lock().unwrap() = Some(outbox);
        *self.events.lock().unwrap() = Some(events);
        let task = tokio::spawn(run(self.session.clone(), self.account.lock().unwrap().id.clone(), self.mesh.clone(), out, queued));
        if let Some(old) = self.task.lock().unwrap().replace(task) {
            old.abort();
        }
        Ok(ReceiverStream(stream).boxed())
    }

    async fn stop(&self) -> Result<()> {
        // Dropping the outbox lets the task disconnect cleanly (the serial port is freed).
        *self.outbox.lock().unwrap() = None;
        *self.events.lock().unwrap() = None;
        if let Some(task) = self.task.lock().unwrap().take() {
            let abort = task.abort_handle();
            tokio::spawn(async move {
                if tokio::time::timeout(Duration::from_secs(3), task).await.is_err() {
                    abort.abort();
                }
            });
        }
        Ok(())
    }

    async fn send(&self, conversation: &ConversationId, message: Outgoing) -> Result<MessageId> {
        let to = Target::of(&conversation.remote).ok_or_else(|| err("not a Meshtastic chat"))?;
        let reply_to = message.reply_to.as_ref().and_then(|r| r.0.parse().ok());
        let text = if message.emote { format!("* {}", message.text) } else { message.text };
        Ok(MessageId(self.transmit(to, text, reply_to, false).await?.to_string()))
    }

    /// A Meshtastic tapback (it can't be taken back).
    async fn react(&self, conversation: &ConversationId, target: &MessageId, key: &str) -> Result<()> {
        let to = Target::of(&conversation.remote).ok_or_else(|| err("not a Meshtastic chat"))?;
        let target = target.0.parse().map_err(|_| err("can't react to that message"))?;
        self.transmit(to, key.to_owned(), Some(target), true).await.map(drop)
    }

    /// The mesh has no read receipts; what you've read is kept here only (in the history).
    /// Removes a channel from the radio (not the primary one), or a chat with a node from the
    /// list; either way what Trixcomm kept of it goes too.
    async fn leave(&self, conversation: &ConversationId) -> Result<()> {
        let target = Target::of(&conversation.remote).ok_or_else(|| err("not a Meshtastic chat"))?;
        match target {
            Target::Channel(index) => self.remove_channel(index).await?,
            Target::Node(node) => {
                self.mesh.lock().unwrap().forget_chat(node);
                if let Some(events) = &*self.events.lock().unwrap() {
                    let _ = events.send(AdapterEvent::ConversationRemoved(conversation.clone()));
                }
            }
        }
        if let Some(history) = &*self.history.lock().unwrap() {
            history.append(&Record::Forget { conv: conversation.remote.clone() });
        }
        Ok(())
    }

    async fn send_read_receipt(&self, conversation: &ConversationId, _thread_root: Option<&MessageId>, up_to: &MessageId) -> Result<()> {
        let conv = conversation.remote.clone();
        if self.reads.lock().unwrap().insert(conv.clone(), up_to.0.clone()).as_ref() != Some(&up_to.0) {
            if let Some(history) = &*self.history.lock().unwrap() {
                history.append(&Record::Read { conv, id: up_to.0.clone() });
            }
        }
        Ok(())
    }

    /// Signed out: the history kept on this computer goes too.
    async fn logout(&self) -> Result<()> {
        if let Some(history) = self.history.lock().unwrap().take() {
            history.delete();
        }
        Ok(())
    }

    /// A channel: every node heard (the radio doesn't know who has the channel); a chat: that node.
    async fn members(&self, conversation: &ConversationId) -> Result<Vec<Member>> {
        let mesh = self.mesh.lock().unwrap();
        Ok(match Target::of(&conversation.remote) {
            Some(Target::Node(num)) => vec![Member { user_id: node_id(num), name: mesh.name_of(num), avatar: None }],
            _ => mesh.members(),
        })
    }

    /// A node: its names and how it's doing (battery, signal, hops, when last heard).
    async fn profile(&self, user_id: &str) -> Result<Profile> {
        let num = node_num(user_id).ok_or_else(|| err(format!("{user_id} isn't a node id")))?;
        Ok(self.mesh.lock().unwrap().profile(num))
    }

    /// Nodes heard, by name, short name or id: to start a chat with.
    async fn search_users(&self, term: &str) -> Result<Vec<Member>> {
        let term = term.trim().to_lowercase();
        let mesh = self.mesh.lock().unwrap();
        Ok(mesh
            .members()
            .into_iter()
            .filter(|m| term.is_empty() || m.name.to_lowercase().contains(&term) || m.user_id.contains(&term))
            .take(50)
            .collect())
    }

    /// A 1:1 chat with a node (the mesh has no group chats).
    async fn create_chat(&self, users: &[String], _name: Option<&str>) -> Result<CommandOutput> {
        let [user] = users else { return Err(err("Meshtastic chats are with one node; use a channel for more")) };
        let num = node_num(user).ok_or_else(|| err(format!("{user} isn't a node id")))?;
        let opened = self.mesh.lock().unwrap().open_chat(num);
        let chat = opened.clone().unwrap_or_else(|| self.mesh.lock().unwrap().chat(num));
        if let (Some(chat), Some(events)) = (opened, &*self.events.lock().unwrap()) {
            let _ = events.send(AdapterEvent::ConversationUpserted(chat));
        }
        let key = chat.id.key();
        Ok(CommandOutput { message: format!("Chat with {}", chat.name), open: Some(key), text: None })
    }
}

pub(crate) struct ReceiverStream<T>(pub(crate) mpsc::UnboundedReceiver<T>);

impl<T> futures::Stream for ReceiverStream<T> {
    type Item = T;
    fn poll_next(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Option<T>> {
        self.0.poll_recv(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_are_stored_readably() {
        let session = Session { link: Link::Tcp { address: "192.168.1.20".into() }, node: 7, history_key: None };
        let json = serde_json::to_string(&session).unwrap();
        assert_eq!(json, r#"{"link":{"kind":"tcp","address":"192.168.1.20"},"node":7}"#);
        let ble: Link = serde_json::from_str(r#"{"kind":"bluetooth","name":"Heltec_a1b2"}"#).unwrap();
        assert_eq!(ble.describe(), "Heltec_a1b2");
        let back: Session = serde_json::from_str(r#"{"link":{"kind":"serial","port":"/dev/ttyACM0"},"node":1}"#).unwrap();
        assert_eq!(back.link, Link::Serial { port: "/dev/ttyACM0".into() });
        assert_eq!(back.link.describe(), "ttyACM0");
    }

    #[tokio::test]
    async fn too_long_is_refused_before_the_radio() {
        let account = Account { id: AccountId("a".into()), protocol: ProtocolId(PROTOCOL.into()), org_name: String::new(), user_id: String::new(), display_name: String::new(), avatar_url: None };
        let adapter = MeshAdapter::new(account, Session { link: Link::Tcp { address: "x".into() }, node: 1, history_key: None }, &std::env::temp_dir());
        let e = adapter.transmit(Target::Channel(0), "x".repeat(MAX_TEXT + 1), None, false).await.unwrap_err();
        assert!(e.to_string().contains("too long"), "{e}");
    }
}
