//! A MeshCore radio as an account (MeshCore's companion firmware, over USB, Bluetooth or the
//! network, TCP port 5000). Its channels are rooms (Public, hashtag channels like "#nl", private ones),
//! direct messages to its contacts are 1:1 chats. A direct message counts as delivered when the
//! contact's radio acknowledges it. Like Meshtastic the radio keeps no history: Trixcomm does,
//! encrypted on this computer.
//!
//! Repeaters and room servers take a password: logged in, Trixcomm can send a repeater commands
//! (its CLI) and ask it for its status. A room server then sends its posts, shown in its chat
//! under their authors' names.

pub mod lpp;
pub mod state;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures::stream::{BoxStream, StreamExt};
use meshcore_rs::events::{EventPayload, EventType, StatusData};
use meshcore_rs::packets::BinaryReqType;
use meshcore_rs::MeshCore;
use rand::distr::{Alphanumeric, SampleString};
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use trix_core::adapter::{AdapterError, Result};
use trix_core::*;

use crate::history::{History, Record};
use crate::{err, key_bytes, new_key, now, Link, Out, ReceiverStream};
pub use state::MAX_TEXT;
use state::{degrees, hashtag_secret, hex, permissions_of, short_hash, unhex, with_permissions, Core, Target, PUBLIC_SECRET, TXT_CLI};

pub const PROTOCOL: &str = "meshcore";
/// MeshCore's port for apps on the network (its Wi-Fi companion firmware).
const TCP_PORT: u16 = 5000;
const BAUD: u32 = 115_200;
/// A channel name, at most (the radio keeps 32 bytes, one of them the end).
pub const MAX_CHANNEL_NAME: usize = 31;
/// A radio's name, at most.
const MAX_NAME: usize = 31;
/// How long a repeater or room server may take to answer (it may be several hops away).
const ANSWER_TIMEOUT: Duration = Duration::from_secs(60);
/// The firmware's codes for what the protocol library doesn't cover.
const CMD_SEND_TXT_MSG: u8 = 2;
const CMD_SET_OTHER_PARAMS: u8 = 38;
const CMD_SEND_BINARY_REQ: u8 = 50;
/// What MeshCore's radios call themselves over Bluetooth: "MeshCore-" and their name.
const BLE_PREFIX: &str = "MeshCore-";

/// Connects; over Bluetooth, the link under the radio's new name when it was renamed.
async fn connect(link: &Link) -> Result<(MeshCore, Option<Link>)> {
    let mut renamed = None;
    let ble = matches!(link, Link::Bluetooth { .. });
    let opening = async {
        match link {
            Link::Bluetooth { name } => {
                let now = crate::ble::meshcore_name(name).await.map_err(|e| meshcore_rs::Error::connection(e.to_string()))?;
                if now != *name {
                    renamed = Some(Link::Bluetooth { name: now.clone() });
                }
                // The library looks for the radio again, briefly (2 s): a few tries.
                let mut tries = 0;
                loop {
                    tries += 1;
                    match MeshCore::ble_connect(&now).await {
                        Err(e) if tries < 3 && e.to_string().contains("not found") => tokio::time::sleep(Duration::from_millis(500)).await,
                        other => break other,
                    }
                }
            }
            Link::Serial { port } => MeshCore::serial(port, BAUD).await,
            Link::Tcp { address } => {
                let address = address.trim();
                let (host, port) = match address.rsplit_once(':') {
                    Some((h, p)) if p.parse::<u16>().is_ok() => (h, p.parse().unwrap_or(TCP_PORT)),
                    _ => (address, TCP_PORT),
                };
                MeshCore::tcp(host, port).await
            }
        }
    };
    // Bluetooth scans first, and may wait for the pairing dialog (MeshCore's PIN: 123456).
    let limit = Duration::from_secs(if ble { 60 } else { 15 });
    match tokio::time::timeout(limit, opening).await {
        Ok(Ok(mc)) => Ok((mc, renamed)),
        Ok(Err(e)) => Err(AdapterError::Network(e.to_string())),
        Err(_) => Err(AdapterError::Network("no answer from the radio".into())),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Session {
    link: Link,
    /// Our key prefix (hex), as the radio said at sign-in.
    me: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    history_key: Option<String>,
    /// Room servers and repeaters to log in to again at connecting: key prefix → password
    /// (kept with the rest of the session, in the system's keychain).
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    logins: HashMap<String, String>,
}

fn secs() -> u32 {
    (now() / 1000) as u32
}

/// Adds a MeshCore radio: connects, asks who it is, and takes its name.
pub async fn login(link: Link, data_dir: &Path) -> Result<(Arc<MeshCoreAdapter>, Vec<u8>)> {
    let (mc, renamed) = connect(&link).await?;
    let link = renamed.unwrap_or(link);
    let info = tokio::time::timeout(Duration::from_secs(10), async { mc.commands().lock().await.send_appstart().await }).await;
    let _ = mc.disconnect().await;
    let info = match info {
        Ok(Ok(info)) => info,
        Ok(Err(e)) => return Err(err(format!("the radio didn't answer as a MeshCore companion radio: {e}"))),
        Err(_) => return Err(AdapterError::Network("no answer from the radio; does it run MeshCore's companion firmware, and is no other app using it?".into())),
    };
    let me = hex(&info.public_key[..6]);
    let name = if info.name.is_empty() { me[..8].to_owned() } else { info.name.clone() };
    let session = Session { link, me: me.clone(), history_key: Some(new_key()), logins: HashMap::new() };
    let blob = serde_json::to_vec(&session).map_err(err)?;
    let account = Account {
        id: AccountId(Alphanumeric.sample_string(&mut rand::rng(), 12)),
        protocol: ProtocolId(PROTOCOL.into()),
        org_name: format!("MeshCore · {name}"),
        user_id: format!("@{me}"),
        display_name: name,
        avatar_url: None,
    };
    let adapter = Arc::new(MeshCoreAdapter::new(account, session, data_dir));
    register(&adapter);
    Ok((adapter, blob))
}

static RADIOS: Mutex<Vec<(String, Weak<MeshCoreAdapter>)>> = Mutex::new(Vec::new());

fn register(adapter: &Arc<MeshCoreAdapter>) {
    let id = adapter.account().id.0;
    let mut radios = RADIOS.lock().unwrap();
    radios.retain(|(a, w)| *a != id && w.strong_count() > 0);
    radios.push((id, Arc::downgrade(adapter)));
}

/// The radio of a signed-in MeshCore account (for its settings).
pub fn radio(account: &str) -> Option<Arc<MeshCoreAdapter>> {
    RADIOS.lock().unwrap().iter().find(|(a, _)| a == account).and_then(|(_, w)| w.upgrade())
}

enum Command {
    Send { to: Target, text: String, done: oneshot::Sender<Result<String>> },
    Rename { name: String, done: oneshot::Sender<Result<()>> },
    Channel { index: u8, name: String, secret: [u8; 16], done: oneshot::Sender<Result<()>> },
    /// Tells the mesh who we are, so others can add us as a contact.
    Advert { done: oneshot::Sender<Result<()>> },
    /// A contact's card (an advert, as MeshCore's apps share it) onto the radio.
    ImportCard { card: Vec<u8>, done: oneshot::Sender<Result<()>> },
    /// The location the radio announces (0, 0: none).
    Location { lat: f64, lon: f64, done: oneshot::Sender<Result<()>> },
    /// Who may ask the radio things, whether it shares its location, whether it adds contacts.
    Permissions { permissions: Permissions, done: oneshot::Sender<Result<()>> },
    /// Logs in to a repeater or room server.
    Login { key: [u8; 32], password: String, done: oneshot::Sender<Result<()>> },
    Logout { key: [u8; 32], done: oneshot::Sender<Result<()>> },
    /// A command for a repeater (or room server) we're logged in to; answered with its reply.
    Cli { prefix: String, command: String, done: oneshot::Sender<Result<String>> },
    /// A contact written back to the radio (its permissions changed).
    Contact { contact: meshcore_rs::events::Contact, done: oneshot::Sender<Result<()>> },
    /// Asks a node for its status or its sensors' readings.
    Ask { key: [u8; 32], what: BinaryReqType, done: oneshot::Sender<Result<Answer>> },
}

/// What a node answered.
pub enum Answer {
    Status(StatusData),
    Telemetry(Vec<u8>),
}

/// Requests and logins waiting for their answers.
#[derive(Default)]
struct Asked {
    /// The one login the radio follows at a time.
    login: Option<(oneshot::Sender<Result<()>>, Instant)>,
    /// Commands, by the contact they went to.
    cli: HashMap<String, (oneshot::Sender<Result<String>>, Instant)>,
    /// Status and telemetry requests: by their tag, and the contact's prefix.
    asks: Vec<(String, String, oneshot::Sender<Result<Answer>>, Instant)>,
}

/// Who may ask the radio things, and what it shares.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    /// Its location goes out with its adverts.
    pub share_location: bool,
    /// Nodes heard announcing themselves become contacts by themselves.
    pub auto_add: bool,
    /// Who may ask for its battery, its location, its sensors: 0 nobody, 1 contacts given
    /// permission (set in MeshCore's own app), 2 everyone.
    pub telemetry_base: u8,
    pub telemetry_location: u8,
    pub telemetry_environment: u8,
}

impl Permissions {
    fn from_info(info: &meshcore_rs::events::SelfInfo) -> Self {
        Self { share_location: info.adv_loc_policy != 0, auto_add: !info.manual_add_contacts, telemetry_base: info.telemetry_mode_base, telemetry_location: info.telemetry_mode_loc, telemetry_environment: info.telemetry_mode_env }
    }

    /// The firmware's CMD_SET_OTHER_PARAMS: manual add, the three telemetry modes in one byte
    /// (2 bits each), the advert location policy, and multi-acks (kept as it was).
    fn frame(&self, multi_acks: u8) -> [u8; 5] {
        let modes = (self.telemetry_environment.min(2) << 4) | (self.telemetry_location.min(2) << 2) | self.telemetry_base.min(2);
        [CMD_SET_OTHER_PARAMS, u8::from(!self.auto_add), modes, u8::from(self.share_location), multi_acks]
    }
}

/// A direct message waiting for the contact's radio to acknowledge it.
struct Waiting {
    to: Target,
    id: String,
    text: String,
    done: oneshot::Sender<Result<String>>,
    until: Instant,
}

pub struct MeshCoreAdapter {
    account: Mutex<Account>,
    session: Arc<Mutex<Session>>,
    dir: PathBuf,
    core: Arc<Mutex<Core>>,
    history: Mutex<Option<Arc<History>>>,
    reads: Mutex<HashMap<String, String>>,
    outbox: Mutex<Option<mpsc::UnboundedSender<Command>>>,
    events: Mutex<Option<mpsc::UnboundedSender<AdapterEvent>>>,
    task: Mutex<Option<JoinHandle<()>>>,
    /// Whether the radio has been reached since starting (its channels are then known).
    known: Arc<Mutex<bool>>,
}

impl MeshCoreAdapter {
    fn new(account: Account, session: Session, data_dir: &Path) -> Self {
        let core = Core::new(account.id.clone(), session.me.clone(), account.display_name.clone());
        Self {
            account: Mutex::new(account),
            session: Arc::new(Mutex::new(session)),
            dir: data_dir.join("mesh"),
            core: Arc::new(Mutex::new(core)),
            history: Mutex::new(None),
            reads: Mutex::default(),
            outbox: Mutex::new(None),
            events: Mutex::new(None),
            task: Mutex::new(None),
            known: Arc::new(Mutex::new(false)),
        }
    }

    pub fn restore(account: Account, blob: &[u8], data_dir: &Path) -> Result<Arc<Self>> {
        let session: Session = serde_json::from_slice(blob).map_err(err)?;
        let adapter = Arc::new(Self::new(account, session, data_dir));
        register(&adapter);
        Ok(adapter)
    }

    fn account_id(&self) -> AccountId {
        self.account.lock().unwrap().id.clone()
    }

    async fn command<T>(&self, make: impl FnOnce(oneshot::Sender<Result<T>>) -> Command) -> Result<T> {
        let outbox = self.outbox.lock().unwrap().clone().ok_or_else(|| err("not connected to the radio"))?;
        let (done, answer) = oneshot::channel();
        outbox.send(make(done)).map_err(|_| err("not connected to the radio"))?;
        answer.await.map_err(|_| AdapterError::Network("the radio went away".into()))?
    }

    /// The history back on screen (a key is made first if the account has none yet).
    fn replay(&self, out: &Out) {
        let key = {
            let mut session = self.session.lock().unwrap();
            if session.history_key.is_none() {
                session.history_key = Some(new_key());
                if let Ok(blob) = serde_json::to_vec(&*session) {
                    out.forward(AdapterEvent::SessionChanged { account: self.account_id(), session: blob });
                }
            }
            key_bytes(session.history_key.as_deref().unwrap_or_default())
        };
        let (history, records) = match History::open(&self.dir, &self.account_id().0, &key) {
            Ok(opened) => opened,
            Err(e) => return log::warn!("meshcore: no history kept: {e}"),
        };
        let history = Arc::new(history);
        *self.history.lock().unwrap() = Some(history.clone());
        let mut core = self.core.lock().unwrap();
        let replayed: Vec<AdapterEvent> = records.iter().filter_map(|r| core.replay(r)).collect();
        for conversation in core.conversations() {
            out.forward(AdapterEvent::ConversationUpserted(conversation));
        }
        drop(core);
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
                out.forward(AdapterEvent::OwnReadReceipt { conversation: ConversationId { account: self.account_id(), remote: conv.clone() }, thread_root: None, pos: *pos, at: now(), all_threads: true });
            }
        }
        *out.history.lock().unwrap() = Some(history);
    }

    /// The radio's channels, for Settings → Accounts.
    pub fn radio_settings(&self) -> CoreSettings {
        let core = self.core.lock().unwrap();
        let mut heard: Vec<HeardRadio> = core
            .heard
            .iter()
            .map(|(prefix, (c, at))| HeardRadio { prefix: prefix.clone(), name: c.adv_name.clone(), kind: kind_word(c.contact_type), heard_at: *at, hops: u8::try_from(c.path_len).ok().filter(|h| *h < 64) })
            .collect();
        heard.sort_by_key(|h| std::cmp::Reverse(h.heard_at));
        CoreSettings {
            heard,
            known: *self.known.lock().unwrap(),
            location: core.info.as_ref().and_then(|i| degrees(i.adv_lat, i.adv_lon)).map(|(latitude, longitude)| CoreLocation { latitude, longitude }),
            permissions: core.info.as_ref().map(Permissions::from_info),
            channels: core
                .channels
                .iter()
                .map(|(i, (name, secret))| CoreChannel {
                    index: *i,
                    name: name.clone(),
                    kind: if *secret == PUBLIC_SECRET {
                        "public"
                    } else if name.starts_with('#') && *secret == hashtag_secret(name) {
                        "hashtag"
                    } else {
                        "private"
                    },
                    secret: hex(secret),
                })
                .collect(),
        }
    }

    /// Adds a channel in the first free slot: a hashtag channel ("#nl", its key follows from
    /// the name), one with a key someone gave you (hex), or a new private one.
    pub async fn add_channel(&self, name: &str, secret: Option<&str>) -> Result<u8> {
        let name = name.trim();
        if name.is_empty() || name.len() > MAX_CHANNEL_NAME {
            return Err(err(format!("a channel's name is 1 to {MAX_CHANNEL_NAME} bytes")));
        }
        let secret: [u8; 16] = match secret.map(str::trim).filter(|s| !s.is_empty()) {
            Some(hex) => unhex(hex).and_then(|b| b.try_into().ok()).ok_or_else(|| err("a channel key is 32 hexadecimal characters"))?,
            None if name.starts_with('#') => hashtag_secret(name),
            None => std::array::from_fn(|_| rand::random::<u8>()),
        };
        let index = {
            let core = self.core.lock().unwrap();
            if core.channels.values().any(|(n, s)| n == name && *s == secret) {
                return Err(err(format!("{name} is already on the radio")));
            }
            (1..8u8).find(|i| !core.channels.contains_key(i)).ok_or_else(|| err("the radio has no free channel"))?
        };
        let name = name.to_owned();
        self.command(|done| Command::Channel { index, name, secret, done }).await?;
        Ok(index)
    }

    pub async fn remove_channel(&self, index: u8) -> Result<()> {
        if index == 0 {
            return Err(err("the Public channel stays"));
        }
        self.command(|done| Command::Channel { index, name: String::new(), secret: [0; 16], done }).await
    }

    /// Adds a radio that was heard (Settings → its radio) as a contact.
    pub async fn add_heard(&self, prefix: &str) -> Result<()> {
        let contact = self.core.lock().unwrap().heard.get(prefix).map(|(c, _)| c.clone()).ok_or_else(|| err("that radio isn't in the list any more"))?;
        self.command(|done| Command::Contact { contact, done }).await
    }

    /// Adds a contact from what MeshCore's apps share: "meshcore://contact/add?name=…&public_key=…&type=…",
    /// or a contact card "meshcore://<hex>" (its advert).
    pub async fn add_from_link(&self, link: &str) -> Result<String> {
        let link = link.trim();
        let rest = link.strip_prefix("meshcore://").ok_or_else(|| err("not a MeshCore contact link (meshcore://…)"))?;
        if let Some(query) = rest.strip_prefix("contact/add?") {
            let mut name = String::new();
            let mut key = None;
            let mut kind = 1u8;
            for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
                match k.as_ref() {
                    "name" => name = v.into_owned(),
                    "public_key" => key = unhex32(&v),
                    "type" => kind = v.parse().unwrap_or(1),
                    _ => {}
                }
            }
            let public_key = key.ok_or_else(|| err("the link has no public key"))?;
            let contact = meshcore_rs::events::Contact { public_key, contact_type: kind, flags: 0, path_len: -1, out_path: vec![], adv_name: name.clone(), last_advert: 0, adv_lat: 0, adv_lon: 0, last_modification_timestamp: 0 };
            self.command(|done| Command::Contact { contact, done }).await?;
            return Ok(name);
        }
        let hexdata: String = rest.chars().filter(|c| !c.is_whitespace()).collect();
        let card = (0..hexdata.len()).step_by(2).map(|i| hexdata.get(i..i + 2).and_then(|b| u8::from_str_radix(b, 16).ok())).collect::<Option<Vec<u8>>>().filter(|c| c.len() > 32).ok_or_else(|| err("not a MeshCore contact card"))?;
        self.command(|done| Command::ImportCard { card, done }).await?;
        Ok(String::new())
    }

    /// Announces this radio on the mesh (others can then add it as a contact).
    pub async fn advert(&self) -> Result<()> {
        self.command(|done| Command::Advert { done }).await
    }

    /// The location the radio announces; None takes it away.
    pub async fn set_location(&self, at: Option<(f64, f64)>) -> Result<()> {
        let (lat, lon) = match at {
            Some((lat, lon)) => {
                crate::ask::valid(lat, lon).map_err(err)?;
                (lat, lon)
            }
            None => (0.0, 0.0),
        };
        self.command(|done| Command::Location { lat, lon, done }).await
    }

    pub async fn set_permissions(&self, permissions: Permissions) -> Result<()> {
        if self.core.lock().unwrap().info.is_none() {
            return Err(err("not connected to the radio"));
        }
        self.command(|done| Command::Permissions { permissions, done }).await
    }

    fn key_of(&self, contact: &str) -> Result<(String, [u8; 32])> {
        let Some(Target::Contact(prefix)) = Target::of(contact) else { return Err(err(format!("{contact} isn't a contact"))) };
        let key = self.core.lock().unwrap().peers.get(&prefix).map(|p| p.public_key).ok_or_else(|| err("that contact isn't on the radio any more"))?;
        Ok((prefix, key))
    }

    /// Logs in to a repeater or room server (an empty password: as a guest, where it allows
    /// that). `remember`: again at each connect (a room server then sends what's new).
    pub async fn login(&self, contact: &str, password: &str, remember: bool) -> Result<()> {
        let (prefix, key) = self.key_of(contact)?;
        let password = password.to_owned();
        self.command(|done| Command::Login { key, password: password.clone(), done }).await?;
        let mut session = self.session.lock().unwrap();
        let changed = if remember { session.logins.insert(prefix, password.clone()).as_ref() != Some(&password) } else { session.logins.remove(&prefix).is_some() };
        if changed {
            self.session_changed(&session);
        }
        Ok(())
    }

    pub async fn logout(&self, contact: &str) -> Result<()> {
        let (prefix, key) = self.key_of(contact)?;
        let result = self.command(|done| Command::Logout { key, done }).await;
        let mut session = self.session.lock().unwrap();
        if session.logins.remove(&prefix).is_some() {
            self.session_changed(&session);
        }
        result
    }

    /// What a contact may do when "who may ask" is "contacts I allow": ask for the battery (1),
    /// location (2), sensors (4); and send this radio commands (8, whatever "who may ask" is).
    pub fn contact_permissions(&self, contact: &str) -> Result<u8> {
        let (prefix, _) = self.key_of(contact)?;
        Ok(self.core.lock().unwrap().peers.get(&prefix).map(|p| permissions_of(p.contact.flags)).unwrap_or(0))
    }

    pub async fn set_contact_permissions(&self, contact: &str, permissions: u8) -> Result<()> {
        let (prefix, _) = self.key_of(contact)?;
        let mut contact = self.core.lock().unwrap().peers.get(&prefix).map(|p| p.contact.clone()).ok_or_else(|| err("that contact isn't on the radio any more"))?;
        contact.flags = with_permissions(contact.flags, permissions);
        self.command(|done| Command::Contact { contact, done }).await
    }

    /// Whether Trixcomm logs in to this contact by itself at connecting.
    pub fn remembered(&self, contact: &str) -> bool {
        contact.strip_prefix('@').is_some_and(|p| self.session.lock().unwrap().logins.contains_key(p))
    }

    fn session_changed(&self, session: &Session) {
        if let (Ok(blob), Some(events)) = (serde_json::to_vec(session), &*self.events.lock().unwrap()) {
            let _ = events.send(AdapterEvent::SessionChanged { account: self.account_id(), session: blob });
        }
    }

    /// Sends a repeater (or room server) a command, as its CLI takes them ("ver", "clock",
    /// "advert", "get radio", "set tx 20" …); its reply.
    pub async fn cli(&self, contact: &str, command: &str) -> Result<String> {
        let (prefix, _) = self.key_of(contact)?;
        let command = command.trim().to_owned();
        if command.is_empty() || command.len() > MAX_TEXT {
            return Err(err(format!("a command is 1 to {MAX_TEXT} bytes")));
        }
        self.command(|done| Command::Cli { prefix, command, done }).await
    }

    /// A node's status: battery, uptime, what it heard and sent (repeaters and room servers
    /// answer once you're logged in).
    pub async fn status(&self, contact: &str) -> Result<CoreStatus> {
        let (_, key) = self.key_of(contact)?;
        match self.command(|done| Command::Ask { key, what: BinaryReqType::Status, done }).await? {
            Answer::Status(s) => Ok(CoreStatus::from(&s)),
            Answer::Telemetry(_) => Err(err("the answer couldn't be read")),
        }
    }

    /// A node's readings: battery voltage, and its sensors' (when it lets us ask).
    pub async fn telemetry(&self, contact: &str) -> Result<Vec<lpp::Reading>> {
        let (prefix, key) = self.key_of(contact)?;
        match self.command(|done| Command::Ask { key, what: BinaryReqType::Telemetry, done }).await? {
            Answer::Telemetry(data) => {
                let readings = lpp::parse(&data);
                if let Some((lat, lon)) = lpp::location(&readings) {
                    if let Some(peer) = self.core.lock().unwrap().peers.get_mut(&prefix) {
                        peer.position = Some((lat, lon));
                    }
                }
                Ok(readings)
            }
            Answer::Status(_) => Err(err("the answer couldn't be read")),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreLocation {
    pub latitude: f64,
    pub longitude: f64,
}

/// A node's status, as Trixcomm shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreStatus {
    pub battery_mv: u16,
    pub uptime_seconds: u32,
    /// Seconds it spent sending and receiving.
    pub airtime_seconds: u32,
    pub rx_airtime_seconds: u32,
    pub received: u32,
    pub sent: u32,
    pub flood_sent: u32,
    pub direct_sent: u32,
    pub duplicates: u32,
    pub queue: u16,
    pub noise_floor: i16,
    pub last_rssi: i16,
    pub last_snr: f32,
}

impl From<&StatusData> for CoreStatus {
    fn from(s: &StatusData) -> Self {
        Self { battery_mv: s.battery_mv, uptime_seconds: s.uptime, airtime_seconds: s.airtime, rx_airtime_seconds: s.rx_airtime, received: s.nb_recv, sent: s.nb_sent, flood_sent: s.flood_sent, direct_sent: s.direct_sent, duplicates: s.dup_count, queue: s.tx_queue_len, noise_floor: s.noise_floor, last_rssi: s.last_rssi, last_snr: s.snr }
    }
}

/// A MeshCore radio's channels, as Settings → Accounts shows them.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreSettings {
    pub known: bool,
    pub channels: Vec<CoreChannel>,
    /// Radios heard that aren't contacts, the most recent first.
    pub heard: Vec<HeardRadio>,
    /// The location it announces (None: none).
    pub location: Option<CoreLocation>,
    /// None until the radio has said (connected).
    pub permissions: Option<Permissions>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeardRadio {
    pub prefix: String,
    pub name: String,
    /// "chat" (someone's radio), "repeater", "room" (a room server) or "sensor".
    pub kind: &'static str,
    /// When it was heard, Unix milliseconds.
    pub heard_at: u64,
    /// How many hops away (None: not known, or straight from the flood).
    pub hops: Option<u8>,
}

/// MeshCore's contact types as words.
pub fn kind_word(contact_type: u8) -> &'static str {
    match contact_type {
        2 => "repeater",
        3 => "room",
        4 => "sensor",
        _ => "chat",
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreChannel {
    pub index: u8,
    pub name: String,
    /// "public" (everyone's), "hashtag" (its key follows from its name) or "private".
    pub kind: &'static str,
    /// Its key (hex), to give to who should join a private channel.
    pub secret: String,
}

/// Connects and reads what the radio has: who it is, its contacts and channels.
async fn open(link: &Link, core: &Mutex<Core>, out: &Out) -> Result<(MeshCore, Option<Link>)> {
    let (mc, renamed) = connect(link).await?;
    let setup = async {
        let commands = mc.commands().clone();
        // Bluetooth and a busy radio can take longer than the library's 5 seconds to answer.
        commands.lock().await.set_default_timeout(Duration::from_secs(10));
        let c = commands.lock().await;
        let info = c.send_appstart().await.map_err(err)?;
        // The radio keeps no time of its own: messages carry ours.
        let _ = c.set_time(secs()).await;
        let slots = c.send_device_query().await.ok().and_then(|d| d.max_channels).unwrap_or(8);
        let contacts = c.get_contacts(0).await.unwrap_or_default();
        let mut channels = vec![];
        for i in 0..slots {
            match c.get_channel(i).await {
                Ok(ch) => channels.push(ch),
                Err(_) => break,
            }
        }
        Ok::<_, AdapterError>((info, contacts, channels))
    };
    let (info, contacts, channels) = match tokio::time::timeout(Duration::from_secs(30), setup).await {
        Ok(Ok(found)) => found,
        Ok(Err(e)) => {
            let _ = mc.disconnect().await;
            return Err(e);
        }
        Err(_) => {
            let _ = mc.disconnect().await;
            return Err(AdapterError::Network("the radio stopped answering".into()));
        }
    };
    // Another radio on that port (Bluetooth only takes the same device, or one by its name).
    let me = core.lock().unwrap().me.clone();
    if hex(&info.public_key[..6]) != me {
        let _ = mc.disconnect().await;
        return Err(AdapterError::Network(format!("a different radio answered ({}, not this account's)", info.name)));
    }
    let events = {
        let mut core = core.lock().unwrap();
        if !info.name.is_empty() {
            core.name = info.name.clone();
        }
        core.info = Some(info.clone());
        let mut events = core.set_contacts(&contacts);
        for ch in channels {
            events.extend(core.set_channel(ch.channel_idx, &ch.name, ch.secret));
        }
        events
    };
    for event in events {
        out.send(event);
    }
    Ok((mc, renamed))
}

/// How long the radio may say nothing before it's asked whether it's still there.
const QUIET_LINK: Duration = Duration::from_secs(60);

async fn run(session: Arc<Mutex<Session>>, account: AccountId, core: Arc<Mutex<Core>>, out: Arc<Out>, known: Arc<Mutex<bool>>, mut outbox: mpsc::UnboundedReceiver<Command>) {
    let mut up = None;
    let mut wait = Duration::from_secs(2);
    let mut waiting: HashMap<[u8; 4], Waiting> = HashMap::new();
    let mut asked = Asked::default();
    let mut tick = tokio::time::interval(Duration::from_secs(5));
    loop {
        let link = session.lock().unwrap().link.clone();
        let reason = match open(&link, &core, &out).await {
            Err(e) => e.to_string(),
            Ok((mc, renamed)) => {
                if let Some(renamed) = renamed {
                    let mut s = session.lock().unwrap();
                    s.link = renamed;
                    if let Ok(blob) = serde_json::to_vec(&*s) {
                        out.forward(AdapterEvent::SessionChanged { account: account.clone(), session: blob });
                    }
                }
                // Room servers and repeaters logged in to before: again (a room server then
                // sends its posts). The radio follows one login at a time, so one by one.
                let logins: Vec<[u8; 32]> = {
                    let (s, c) = (session.lock().unwrap(), core.lock().unwrap());
                    s.logins.keys().filter_map(|p| c.peers.get(p).map(|peer| peer.public_key)).collect()
                };
                if !logins.is_empty() {
                    let passwords = session.lock().unwrap().logins.clone();
                    let commands = mc.commands().clone();
                    tokio::spawn(async move {
                        for key in logins {
                            if let Some(password) = passwords.get(&hex(&key[..6])) {
                                let _ = commands.lock().await.send_login(key.to_vec(), password).await;
                            }
                            tokio::time::sleep(Duration::from_secs(8)).await;
                        }
                    });
                }
                let mut stream = mc.event_stream();
                // Messages that came in while nobody was connected, and from now on as they come.
                mc.start_auto_message_fetching().await;
                let fetch = mc.commands().clone();
                tokio::spawn(async move { while let Ok(Some(_)) = fetch.lock().await.get_msg().await {} });
                *known.lock().unwrap() = true;
                if up != Some(true) {
                    up = Some(true);
                    out.forward(AdapterEvent::Connected);
                }
                wait = Duration::from_secs(2);
                // A link (Bluetooth above all) can go quiet without ever saying it's gone: then
                // commands only time out until Trixcomm restarts. After a minute without a word
                // from the radio it's asked the time; two of those unanswered and the connection
                // is made again, as after a drop.
                let mut heard = Instant::now();
                let mut unanswered = 0u8;
                let reason = loop {
                    tokio::select! {
                        event = stream.next() => {
                            let Some(event) = event else { break "the radio went away".to_owned() };
                            heard = Instant::now();
                            unanswered = 0;
                            let event_type = event.event_type;
                            match (event_type, event.payload.clone()) {
                                (EventType::Disconnected, _) => break "the radio went away".to_owned(),
                                // A repeater's reply to a command: for whoever asked, not the chat.
                                (EventType::ContactMsgRecv, EventPayload::ContactMessage(m)) if m.txt_type == TXT_CLI => {
                                    if let Some((done, _)) = asked.cli.remove(&hex(&m.sender_prefix)) {
                                        let _ = done.send(Ok(m.text.clone()));
                                    }
                                }
                                (EventType::ContactMsgRecv, EventPayload::ContactMessage(m)) => {
                                    for e in core.lock().unwrap().contact_msg(&m, now()) {
                                        out.send(e);
                                    }
                                }
                                (EventType::LoginSuccess, _) => {
                                    if let Some((done, _)) = asked.login.take() {
                                        let _ = done.send(Ok(()));
                                    }
                                }
                                (EventType::LoginFailed, _) => {
                                    if let Some((done, _)) = asked.login.take() {
                                        let _ = done.send(Err(err("wrong password")));
                                    }
                                }
                                (EventType::StatusResponse, EventPayload::Status(status)) => {
                                    if let Some(i) = event.attributes.get("tag").and_then(|tag| asked.asks.iter().position(|a| a.0 == *tag || a.1 == *tag)) {
                                        let _ = asked.asks.remove(i).2.send(Ok(Answer::Status(status)));
                                    }
                                }
                                (EventType::BinaryResponse, EventPayload::BinaryResponse { data, .. }) => {
                                    if let Some(i) = event.attributes.get("tag").and_then(|tag| asked.asks.iter().position(|a| a.0 == *tag)) {
                                        let _ = asked.asks.remove(i).2.send(Ok(Answer::Telemetry(data)));
                                    }
                                }
                                (EventType::TelemetryResponse, EventPayload::Telemetry(data)) => {
                                    if let Some(i) = event.attributes.get("tag").and_then(|tag| asked.asks.iter().position(|a| a.0 == *tag || a.1 == *tag)) {
                                        let _ = asked.asks.remove(i).2.send(Ok(Answer::Telemetry(data)));
                                    }
                                }
                                (EventType::ChannelMsgRecv, EventPayload::ChannelMessage(m)) => {
                                    for e in core.lock().unwrap().channel_msg(&m, now()) {
                                        out.send(e);
                                    }
                                }
                                (EventType::Ack, EventPayload::Ack { tag }) => {
                                    if let Some(w) = waiting.remove(&tag) {
                                        delivered(&core, &out, w);
                                    }
                                }
                                // A radio heard that the radio didn't add as a contact (it adds them only
                                // when told to): kept, to add from Settings.
                                (EventType::NewContact, EventPayload::Contact(c)) => core.lock().unwrap().heard_one(c, now()),
                                // Someone announced themselves or a route changed: the contacts again.
                                (EventType::Advertisement | EventType::NewContact | EventType::PathUpdate, _) => {
                                    if let Ok(contacts) = mc.commands().lock().await.get_contacts(0).await {
                                        for e in core.lock().unwrap().set_contacts(&contacts) {
                                            out.send(e);
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                        command = outbox.recv() => {
                            let Some(command) = command else {
                                let _ = mc.disconnect().await;
                                return;
                            };
                            handle(&mc, &core, &out, command, &mut waiting, &mut asked).await;
                        }
                        _ = tick.tick() => {
                            if heard.elapsed() > QUIET_LINK {
                                let answer = tokio::time::timeout(Duration::from_secs(10), async { mc.commands().lock().await.get_time().await }).await;
                                if matches!(answer, Ok(Ok(_))) {
                                    heard = Instant::now();
                                    unanswered = 0;
                                } else {
                                    unanswered += 1;
                                    // Asked again in 15 seconds.
                                    heard = Instant::now().checked_sub(QUIET_LINK - Duration::from_secs(15)).unwrap_or_else(Instant::now);
                                    log::info!("meshcore: the radio didn't answer a check ({unanswered})");
                                    if unanswered >= 2 {
                                        break "the connection went quiet (the radio stopped answering); connecting again".to_owned();
                                    }
                                }
                            }
                            let late: Vec<[u8; 4]> = waiting.iter().filter(|(_, w)| Instant::now() > w.until).map(|(t, _)| *t).collect();
                            for tag in late {
                                if let Some(w) = waiting.remove(&tag) {
                                    let who = match &w.to { Target::Contact(p) => core.lock().unwrap().name_of(p), Target::Channel(_) => String::new() };
                                    let _ = w.done.send(Err(AdapterError::Other(format!("Not delivered: no confirmation from {who}"))));
                                }
                            }
                            let late = |at: &Instant| at.elapsed() > ANSWER_TIMEOUT;
                            if asked.login.as_ref().is_some_and(|(_, at)| late(at)) {
                                let _ = asked.login.take().expect("just seen").0.send(Err(err("no answer (out of reach?)")));
                            }
                            for prefix in asked.cli.iter().filter(|(_, (_, at))| late(at)).map(|(p, _)| p.clone()).collect::<Vec<_>>() {
                                let _ = asked.cli.remove(&prefix).expect("just seen").0.send(Err(err("no reply (are you logged in?)")));
                            }
                            while let Some(i) = asked.asks.iter().position(|a| late(&a.3)) {
                                let _ = asked.asks.remove(i).2.send(Err(err("no answer: out of reach, or it doesn't let you ask (it has to allow you at least its battery; a repeater wants you logged in)")));
                            }
                        }
                    }
                };
                mc.stop_auto_message_fetching().await;
                let _ = mc.disconnect().await;
                reason
            }
        };
        for (_, w) in waiting.drain() {
            let _ = w.done.send(Err(AdapterError::Network("the radio went away before it was confirmed".into())));
        }
        asked = Asked::default();
        if out.events.is_closed() {
            return;
        }
        if up.replace(false) != Some(false) {
            log::warn!("meshcore: {reason}");
            out.forward(AdapterEvent::ConnectionLost { reason });
        }
        while let Ok(command) = outbox.try_recv() {
            let gone = || AdapterError::Network("not connected to the radio".into());
            match command {
                Command::Send { done, .. } => drop(done.send(Err(gone()))),
                Command::Rename { done, .. } | Command::Channel { done, .. } | Command::Advert { done } | Command::Location { done, .. } | Command::Permissions { done, .. } | Command::Login { done, .. } | Command::Logout { done, .. } | Command::Contact { done, .. } | Command::ImportCard { done, .. } => drop(done.send(Err(gone()))),
                Command::Cli { done, .. } => drop(done.send(Err(gone()))),
                Command::Ask { done, .. } => drop(done.send(Err(gone()))),
            }
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(Duration::from_secs(30));
    }
}

/// Our direct message reached the contact: shown as ours, and the sender told.
fn delivered(core: &Mutex<Core>, out: &Out, w: Waiting) {
    for e in core.lock().unwrap().own(&w.to, w.id.clone(), w.text, now()) {
        out.send(e);
    }
    let _ = w.done.send(Ok(w.id));
}

async fn handle(mc: &MeshCore, core: &Mutex<Core>, out: &Out, command: Command, waiting: &mut HashMap<[u8; 4], Waiting>, asked: &mut Asked) {
    let commands = mc.commands().clone();
    match command {
        Command::Send { to, text, done } => {
            let id = format!("me-{}-{:08x}", secs(), short_hash(&text));
            match &to {
                Target::Channel(index) => {
                    let result = commands.lock().await.send_channel_msg(*index, &text, None).await.map_err(err);
                    match result {
                        Ok(()) => {
                            for e in core.lock().unwrap().own(&to, id.clone(), text, now()) {
                                out.send(e);
                            }
                            let _ = done.send(Ok(id));
                        }
                        Err(e) => drop(done.send(Err(e))),
                    }
                }
                Target::Contact(prefix) => {
                    let Some(key) = core.lock().unwrap().peers.get(prefix).map(|p| p.public_key) else {
                        return drop(done.send(Err(err("that contact isn't on the radio any more"))));
                    };
                    match commands.lock().await.send_msg(key.to_vec(), &text, None).await {
                        Ok(sent) => {
                            // The radio's own estimate of how long the answer may take, with room.
                            let wait = Duration::from_millis(sent.suggested_timeout as u64 * 2).clamp(Duration::from_secs(15), Duration::from_secs(90));
                            waiting.insert(sent.expected_ack, Waiting { to, id, text, done, until: Instant::now() + wait });
                        }
                        Err(e) => drop(done.send(Err(err(e)))),
                    }
                }
            }
        }
        Command::Rename { name, done } => {
            let c = commands.lock().await;
            let result = match answered(&c, c.set_name(&name)).await {
                Ok(_) => c.send_advert(true).await.map(drop).map_err(err),
                Err(e) => Err(err(e)),
            };
            if result.is_ok() {
                core.lock().unwrap().name = name;
            }
            let _ = done.send(result);
        }
        Command::Channel { index, name, secret, done } => {
            let c = commands.lock().await;
            let result = answered(&c, c.set_channel(index, &name, &secret)).await;
            drop(c);
            if result.is_ok() {
                for e in core.lock().unwrap().set_channel(index, &name, secret) {
                    out.send(e);
                }
            }
            let _ = done.send(result);
        }
        Command::Advert { done } => {
            let _ = done.send(commands.lock().await.send_advert(true).await.map(drop).map_err(err));
        }
        Command::Location { lat, lon, done } => {
            let c = commands.lock().await;
            let result = answered(&c, c.set_coords(lat, lon)).await.map(drop);
            drop(c);
            if result.is_ok() {
                if let Some(info) = core.lock().unwrap().info.as_mut() {
                    (info.adv_lat, info.adv_lon) = ((lat * 1e6).round() as i32, (lon * 1e6).round() as i32);
                }
            }
            let _ = done.send(result);
        }
        Command::Permissions { permissions, done } => {
            let multi_acks = core.lock().unwrap().info.as_ref().map(|i| i.multi_acks).unwrap_or(0);
            let c = commands.lock().await;
            let frame = permissions.frame(multi_acks);
            let result = answered(&c, c.send(&frame, Some(EventType::Ok))).await.map(drop);
            drop(c);
            if result.is_ok() {
                if let Some(info) = core.lock().unwrap().info.as_mut() {
                    info.adv_loc_policy = u8::from(permissions.share_location);
                    info.manual_add_contacts = !permissions.auto_add;
                    (info.telemetry_mode_base, info.telemetry_mode_loc, info.telemetry_mode_env) = (permissions.telemetry_base, permissions.telemetry_location, permissions.telemetry_environment);
                }
            }
            let _ = done.send(result);
        }
        Command::Login { key, password, done } => {
            if asked.login.is_some() {
                return drop(done.send(Err(err("another login is still waiting for its answer"))));
            }
            match commands.lock().await.send_login(key.to_vec(), &password).await {
                Ok(_) => asked.login = Some((done, Instant::now())),
                Err(e) => drop(done.send(Err(err(e)))),
            }
        }
        Command::Logout { key, done } => {
            let c = commands.lock().await;
            let _ = done.send(answered(&c, c.send_logout(key.to_vec())).await);
        }
        Command::Cli { prefix, command, done } => {
            let Some(bytes) = unhex(&prefix) else { return drop(done.send(Err(err("not a contact")))) };
            // As a text message of the CLI kind; the radio puts in its own time.
            let mut frame = vec![CMD_SEND_TXT_MSG, TXT_CLI, 0];
            frame.extend_from_slice(&secs().to_le_bytes());
            frame.extend_from_slice(&bytes);
            frame.extend_from_slice(command.as_bytes());
            match commands.lock().await.send(&frame, Some(EventType::MsgSent)).await {
                Ok(e) if e.event_type == EventType::Error => drop(done.send(Err(err("the radio refused the command")))),
                Ok(_) => {
                    if let Some((older, _)) = asked.cli.insert(prefix, (done, Instant::now())) {
                        let _ = older.send(Err(err("a newer command went to the same node")));
                    }
                }
                Err(e) => drop(done.send(Err(err(e)))),
            }
        }
        Command::Contact { contact, done } => {
            let c = commands.lock().await;
            let result = answered(&c, c.add_contact(&contact)).await;
            drop(c);
            if result.is_ok() {
                let known = core.lock().unwrap().peers.get_mut(&hex(&contact.public_key[..6])).map(|peer| peer.contact = contact).is_some();
                // A new contact: the list again, so it shows.
                if !known {
                    if let Ok(contacts) = commands.lock().await.get_contacts(0).await {
                        for e in core.lock().unwrap().set_contacts(&contacts) {
                            out.send(e);
                        }
                    }
                }
            }
            let _ = done.send(result);
        }
        Command::ImportCard { card, done } => {
            let c = commands.lock().await;
            let result = answered(&c, c.import_contact(&card)).await;
            drop(c);
            if result.is_ok() {
                if let Ok(contacts) = commands.lock().await.get_contacts(0).await {
                    for e in core.lock().unwrap().set_contacts(&contacts) {
                        out.send(e);
                    }
                }
            }
            let _ = done.send(result);
        }
        // Telemetry as MeshCore's own apps ask for it: the type, then 4 reserved bytes (the first
        // is a mask of permissions *not* wanted: 0, all of them). Its answer comes back as a plain
        // binary response, matched by its tag below.
        Command::Ask { key, what: BinaryReqType::Telemetry, done } => {
            let mut frame = vec![CMD_SEND_BINARY_REQ];
            frame.extend_from_slice(&key);
            frame.extend_from_slice(&[BinaryReqType::Telemetry as u8, 0, 0, 0, 0]);
            match commands.lock().await.send(&frame, Some(EventType::MsgSent)).await {
                Ok(meshcore_rs::MeshCoreEvent { payload: EventPayload::MsgSent(sent), .. }) => asked.asks.push((hex(&sent.expected_ack), hex(&key[..6]), done, Instant::now())),
                Ok(_) => drop(done.send(Err(err("the radio refused the request")))),
                Err(e) => drop(done.send(Err(err(e)))),
            }
        }
        Command::Ask { key, what, done } => match commands.lock().await.send_binary_req(key.to_vec(), what).await {
            Ok(sent) => asked.asks.push((hex(&sent.expected_ack), hex(&key[..6]), done, Instant::now())),
            Err(e) => drop(done.send(Err(err(e)))),
        },
    }
}

#[async_trait]
impl ProtocolAdapter for MeshCoreAdapter {
    fn account(&self) -> Account {
        self.account.lock().unwrap().clone()
    }

    async fn refresh_profile(&self) -> Result<Account> {
        let mut account = self.account.lock().unwrap();
        let name = self.core.lock().unwrap().name.clone();
        account.org_name = format!("MeshCore · {name}");
        account.display_name = name;
        Ok(account.clone())
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities::default()
    }

    async fn start(&self) -> Result<BoxStream<'static, AdapterEvent>> {
        let (events, stream) = mpsc::unbounded_channel();
        let out = Arc::new(Out { events: events.clone(), history: Mutex::new(None), chans: Mutex::default() });
        self.replay(&out);
        let (outbox, queued) = mpsc::unbounded_channel();
        *self.outbox.lock().unwrap() = Some(outbox);
        *self.events.lock().unwrap() = Some(events);
        let task = tokio::spawn(run(self.session.clone(), self.account_id(), self.core.clone(), out, self.known.clone(), queued));
        if let Some(old) = self.task.lock().unwrap().replace(task) {
            old.abort();
        }
        Ok(ReceiverStream(stream).boxed())
    }

    async fn stop(&self) -> Result<()> {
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
        let to = Target::of(&conversation.remote).ok_or_else(|| err("not a MeshCore chat"))?;
        let text = message.text;
        // A channel message carries our name in front ("Me: …"): it counts too.
        let room = match to {
            Target::Channel(_) => MAX_TEXT.saturating_sub(self.core.lock().unwrap().name.len() + 2),
            Target::Contact(_) => MAX_TEXT,
        };
        if text.len() > room {
            return Err(err(format!("too long for the mesh: {} of {room} bytes", text.len())));
        }
        Ok(MessageId(self.command(|done| Command::Send { to, text, done }).await?))
    }

    /// Removes a channel from the radio (not Public), or a chat with a contact from the list (the
    /// contact stays on the radio); either way what Trixcomm kept of it goes too.
    async fn leave(&self, conversation: &ConversationId) -> Result<()> {
        let target = Target::of(&conversation.remote).ok_or_else(|| err("not a MeshCore chat"))?;
        match target {
            Target::Channel(index) => self.remove_channel(index).await?,
            Target::Contact(prefix) => {
                self.core.lock().unwrap().forget_chat(&prefix);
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

    async fn logout(&self) -> Result<()> {
        if let Some(history) = self.history.lock().unwrap().take() {
            history.delete();
        }
        Ok(())
    }

    async fn members(&self, conversation: &ConversationId) -> Result<Vec<Member>> {
        let core = self.core.lock().unwrap();
        Ok(match Target::of(&conversation.remote) {
            Some(Target::Contact(p)) => vec![Member { user_id: format!("@{p}"), name: core.name_of(&p), avatar: None }],
            _ => core.members(),
        })
    }

    async fn search_users(&self, term: &str) -> Result<Vec<Member>> {
        let term = term.trim().to_lowercase();
        Ok(self.core.lock().unwrap().members().into_iter().filter(|m| term.is_empty() || m.name.to_lowercase().contains(&term) || m.user_id.contains(&term)).take(50).collect())
    }

    /// A 1:1 chat with a contact.
    async fn create_chat(&self, users: &[String], _name: Option<&str>) -> Result<CommandOutput> {
        let [user] = users else { return Err(err("MeshCore chats are with one contact; use a channel for more")) };
        let Some(Target::Contact(prefix)) = Target::of(user) else { return Err(err(format!("{user} isn't a contact"))) };
        let opened = self.core.lock().unwrap().open_chat(&prefix);
        let chat = opened.clone().unwrap_or_else(|| self.core.lock().unwrap().chat(&prefix));
        if let (Some(chat), Some(events)) = (opened, &*self.events.lock().unwrap()) {
            let _ = events.send(AdapterEvent::ConversationUpserted(chat));
        }
        Ok(CommandOutput { message: format!("Chat with {}", chat.name), open: Some(chat.id.key()), text: None })
    }

    async fn profile(&self, user_id: &str) -> Result<Profile> {
        let prefix = user_id.strip_prefix('@').unwrap_or(user_id);
        Ok(self.core.lock().unwrap().profile(prefix))
    }

    /// Renames the radio and announces it under the new name.
    async fn set_display_name(&self, name: &str) -> Result<()> {
        let name = name.trim().to_owned();
        if name.is_empty() || name.len() > MAX_NAME {
            return Err(err(format!("a radio's name is 1 to {MAX_NAME} bytes")));
        }
        self.command(|done| Command::Rename { name: name.clone(), done }).await?;
        // Over Bluetooth the radio now calls itself by the new name too.
        let mut session = self.session.lock().unwrap();
        if let Link::Bluetooth { name: ble } = &session.link {
            if ble.starts_with(BLE_PREFIX) {
                session.link = Link::Bluetooth { name: format!("{BLE_PREFIX}{name}") };
                self.session_changed(&session);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sessions_are_stored_readably() {
        let s = Session { link: Link::Serial { port: "/dev/ttyACM0".into() }, me: "a1b2c3d4e5f6".into(), history_key: None, logins: HashMap::new() };
        assert_eq!(serde_json::to_string(&s).unwrap(), r#"{"link":{"kind":"serial","port":"/dev/ttyACM0"},"me":"a1b2c3d4e5f6"}"#);
        let back: Session = serde_json::from_str(r#"{"link":{"kind":"bluetooth","name":"MeshCore-Willem"},"me":"a1b2c3d4e5f6","logins":{"0102030405ff":"secret"}}"#).unwrap();
        assert_eq!(back.logins.get("0102030405ff").map(String::as_str), Some("secret"));
    }

    #[test]
    fn permissions_frame_as_the_firmware_reads_them() {
        let p = Permissions { share_location: true, auto_add: false, telemetry_base: 2, telemetry_location: 0, telemetry_environment: 1 };
        // manual add on, env 1 << 4 | loc 0 << 2 | base 2, share location, multi-acks kept.
        assert_eq!(p.frame(1), [38, 1, 0b01_00_10, 1, 1]);
    }
}

/// 64 hex digits as a 32-byte key.
fn unhex32(s: &str) -> Option<[u8; 32]> {
    let s = s.trim();
    if s.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(s.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(out)
}

/**
 * A command the radio answers with OK, its refusal caught too: the library only waits for the
 * answer it expects, so the radio saying no (an error answer) came out as "Timeout waiting for
 * Some(Ok)" after a while. Both now say what happened.
 */
async fn answered<T>(c: &meshcore_rs::commands::CommandHandler, run: impl std::future::Future<Output = meshcore_rs::Result<T>>) -> Result<T> {
    let refusal = async {
        match c.wait_for_event(Some(EventType::Error), HashMap::new(), Duration::from_secs(30)).await {
            Ok(event) => event,
            Err(_) => std::future::pending().await,
        }
    };
    tokio::select! {
        result = run => result.map_err(|e| match e {
            meshcore_rs::Error::Timeout(_) => err("the radio didn't answer in time (busy, or the connection is slow); try again"),
            e => err(e),
        }),
        event = refusal => Err(err(refused(&event))),
    }
}

/// The radio's reason for saying no (MeshCore's error codes).
fn refused(event: &meshcore_rs::MeshCoreEvent) -> String {
    let code = match &event.payload {
        EventPayload::String(s) => s.bytes().next().unwrap_or(0),
        _ => 0,
    };
    match code {
        1 => "the radio doesn't know this command (its firmware may be older)".into(),
        2 => "the radio couldn't find that (a contact or channel it doesn't have)".into(),
        3 => "the radio's list is full (contacts or channels)".into(),
        4 => "the radio can't do that right now".into(),
        6 => "the radio refused the value".into(),
        n => format!("the radio refused (error {n})"),
    }
}
