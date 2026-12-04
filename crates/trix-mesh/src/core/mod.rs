//! A MeshCore radio as an account (MeshCore's companion firmware, over USB or the network, TCP
//! port 5000). Its channels are rooms (Public, hashtag channels like "#nl", private ones),
//! direct messages to its contacts are 1:1 chats. A direct message counts as delivered when the
//! contact's radio acknowledges it. Like Meshtastic the radio keeps no history: Trixcomm does,
//! encrypted on this computer.

pub mod state;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures::stream::{BoxStream, StreamExt};
use meshcore_rs::events::{EventPayload, EventType};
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
use state::{hashtag_secret, hex, short_hash, unhex, Core, Target, PUBLIC_SECRET};

pub const PROTOCOL: &str = "meshcore";
/// MeshCore's port for apps on the network (its Wi-Fi companion firmware).
const TCP_PORT: u16 = 5000;
const BAUD: u32 = 115_200;
/// A channel name, at most (the radio keeps 32 bytes, one of them the end).
pub const MAX_CHANNEL_NAME: usize = 31;
/// A radio's name, at most.
const MAX_NAME: usize = 31;

async fn connect(link: &Link) -> Result<MeshCore> {
    let opening = async {
        match link {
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
    match tokio::time::timeout(Duration::from_secs(15), opening).await {
        Ok(Ok(mc)) => Ok(mc),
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
}

fn secs() -> u32 {
    (now() / 1000) as u32
}

/// Adds a MeshCore radio: connects, asks who it is, and takes its name.
pub async fn login(link: Link, data_dir: &Path) -> Result<(Arc<MeshCoreAdapter>, Vec<u8>)> {
    let mc = connect(&link).await?;
    let info = tokio::time::timeout(Duration::from_secs(10), async { mc.commands().lock().await.send_appstart().await }).await;
    let _ = mc.disconnect().await;
    let info = match info {
        Ok(Ok(info)) => info,
        Ok(Err(e)) => return Err(err(format!("the radio didn't answer as a MeshCore companion radio: {e}"))),
        Err(_) => return Err(AdapterError::Network("no answer from the radio; does it run MeshCore's companion firmware, and is no other app using it?".into())),
    };
    let me = hex(&info.public_key[..6]);
    let name = if info.name.is_empty() { me[..8].to_owned() } else { info.name.clone() };
    let session = Session { link, me: me.clone(), history_key: Some(new_key()) };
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
    session: Mutex<Session>,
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
            session: Mutex::new(session),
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
        CoreSettings {
            known: *self.known.lock().unwrap(),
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

    /// Announces this radio on the mesh (others can then add it as a contact).
    pub async fn advert(&self) -> Result<()> {
        self.command(|done| Command::Advert { done }).await
    }
}

/// A MeshCore radio's channels, as Settings → Accounts shows them.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreSettings {
    pub known: bool,
    pub channels: Vec<CoreChannel>,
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
async fn open(link: &Link, core: &Mutex<Core>, out: &Out) -> Result<MeshCore> {
    let mc = connect(link).await?;
    let setup = async {
        let commands = mc.commands().clone();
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
    let events = {
        let mut core = core.lock().unwrap();
        if !info.name.is_empty() {
            core.name = info.name.clone();
        }
        let mut events = core.set_contacts(&contacts);
        for ch in channels {
            events.extend(core.set_channel(ch.channel_idx, &ch.name, ch.secret));
        }
        events
    };
    for event in events {
        out.send(event);
    }
    Ok(mc)
}

async fn run(link: Link, core: Arc<Mutex<Core>>, out: Arc<Out>, known: Arc<Mutex<bool>>, mut outbox: mpsc::UnboundedReceiver<Command>) {
    let mut up = None;
    let mut wait = Duration::from_secs(2);
    let mut waiting: HashMap<[u8; 4], Waiting> = HashMap::new();
    let mut tick = tokio::time::interval(Duration::from_secs(5));
    loop {
        let reason = match open(&link, &core, &out).await {
            Err(e) => e.to_string(),
            Ok(mc) => {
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
                let reason = loop {
                    tokio::select! {
                        event = stream.next() => {
                            let Some(event) = event else { break "the radio went away".to_owned() };
                            match (event.event_type, event.payload) {
                                (EventType::Disconnected, _) => break "the radio went away".to_owned(),
                                (EventType::ContactMsgRecv, EventPayload::ContactMessage(m)) => {
                                    for e in core.lock().unwrap().contact_msg(&m, now()) {
                                        out.send(e);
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
                            handle(&mc, &core, &out, command, &mut waiting).await;
                        }
                        _ = tick.tick() => {
                            let late: Vec<[u8; 4]> = waiting.iter().filter(|(_, w)| Instant::now() > w.until).map(|(t, _)| *t).collect();
                            for tag in late {
                                if let Some(w) = waiting.remove(&tag) {
                                    let who = match &w.to { Target::Contact(p) => core.lock().unwrap().name_of(p), Target::Channel(_) => String::new() };
                                    let _ = w.done.send(Err(AdapterError::Other(format!("Not delivered: no confirmation from {who}"))));
                                }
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
                Command::Rename { done, .. } | Command::Channel { done, .. } | Command::Advert { done } => drop(done.send(Err(gone()))),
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

async fn handle(mc: &MeshCore, core: &Mutex<Core>, out: &Out, command: Command, waiting: &mut HashMap<[u8; 4], Waiting>) {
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
            let result = match c.set_name(&name).await {
                Ok(_) => c.send_advert(true).await.map(drop).map_err(err),
                Err(e) => Err(err(e)),
            };
            if result.is_ok() {
                core.lock().unwrap().name = name;
            }
            let _ = done.send(result);
        }
        Command::Channel { index, name, secret, done } => {
            let result = commands.lock().await.set_channel(index, &name, &secret).await.map_err(err);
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
        let link = self.session.lock().unwrap().link.clone();
        let task = tokio::spawn(run(link, self.core.clone(), out, self.known.clone(), queued));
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
        self.command(|done| Command::Rename { name, done }).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sessions_are_stored_readably() {
        let s = Session { link: Link::Serial { port: "/dev/ttyACM0".into() }, me: "a1b2c3d4e5f6".into(), history_key: None };
        assert_eq!(serde_json::to_string(&s).unwrap(), r#"{"link":{"kind":"serial","port":"/dev/ttyACM0"},"me":"a1b2c3d4e5f6"}"#);
    }
}
