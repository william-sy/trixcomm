//! Zulip as an account. A Zulip channel ("stream") is a team, and its topics are the team's
//! channels: the most recent ones, as Zulip's own sidebar shows them, plus any with unread
//! messages. A new topic is a new channel in that team. Direct messages are chats. Sign in with
//! an email (or LDAP username) and password, or an API key; single sign-on isn't supported yet.
//!
//! Live updates come from Zulip's event queue: registered at start (with the channels, people
//! and what's unread), then long-polled. A queue the server dropped (after ~10 minutes away) is
//! registered again, catching up on messages meanwhile.

mod api;
mod convert;

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use futures::stream::{self, BoxStream, StreamExt};
use rand::distr::{Alphanumeric, SampleString};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, Notify};
use tokio::task::JoinHandle;
use trix_core::adapter::{AdapterError, CrawlPage, History, Result};
use trix_core::*;

pub use api::{server_info, ServerInfo, Sso};
use api::Api;
use convert::{read_pos, Directory, Emoji, Stream, Target, User};

pub const PROTOCOL: &str = "zulip";
/// Topics shown per channel (the most recent; ones with unread messages too).
const TOPICS: usize = 20;
/// Messages loaded per channel at start, spread over its topics; more on scrolling up.
const BACKFILL: u32 = 100;
/// Direct message chats listed at start (the most recent).
const DIRECT_CHATS: usize = 50;
const PARALLEL: usize = 6;
const TYPING_FOR: Duration = Duration::from_secs(15);
/// Zulip's long poll answers with a heartbeat within about a minute.
const POLL_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Session {
    server: String,
    email: String,
    key: String,
    user_id: u64,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn err(e: impl std::fmt::Display) -> AdapterError {
    AdapterError::Other(e.to_string())
}

/// Signs in with an email (or LDAP username) and password: the server gives this device an API key.
pub async fn login_password(server: &str, username: &str, password: &str) -> Result<(Arc<ZulipAdapter>, Vec<u8>)> {
    let info = server_info(server).await?;
    let response = api::client().post(format!("{}/api/v1/fetch_api_key", info.server)).form(&[("username", username.trim()), ("password", password)]).timeout(Duration::from_secs(30)).send().await.map_err(api::network)?;
    let answer = api::answer(response).await.map_err(|e| match e {
        AdapterError::Other(m) if m.contains("password") || m.contains("credentials") => AdapterError::Auth(m),
        other => other,
    })?;
    let key = answer["api_key"].as_str().ok_or_else(|| err("the server gave no API key"))?;
    let email = answer["email"].as_str().unwrap_or(username).trim();
    finish(info, email.to_owned(), key.to_owned()).await
}

/// Single sign-on, as Zulip's mobile apps do it: the service's sign-in page with a one-time pad
/// of ours; at the end the server sends the API key, encrypted with that pad, to a `zulip://`
/// address (caught by the window it opened in). The page to open, and the pad.
pub fn sso_start(server: &str, login_url: &str) -> (String, String) {
    let otp: String = (0..32).map(|_| format!("{:02x}", rand::random::<u8>())).collect();
    let server = api::normalize(server);
    let start = if login_url.starts_with("http") { login_url.to_owned() } else { format!("{server}{login_url}") };
    let sep = if start.contains('?') { '&' } else { '?' };
    (format!("{start}{sep}mobile_flow_otp={otp}"), otp)
}

/// Finishes single sign-on with the `zulip://login?…` address the server ended on.
pub async fn login_sso(server: &str, callback: &str, otp: &str) -> Result<(Arc<ZulipAdapter>, Vec<u8>)> {
    let url = reqwest::Url::parse(callback).map_err(|_| err("the sign-in ended somewhere unexpected"))?;
    let query: HashMap<String, String> = url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    let email = query.get("email").ok_or_else(|| err("the sign-in didn't say who you are"))?;
    let key = query.get("otp_encrypted_api_key").and_then(|k| otp_decrypt(k, otp)).ok_or_else(|| err("the sign-in sent no usable key"))?;
    login_key(server, email, &key).await
}

/// Zulip's one-time-pad: each byte of the key (as hex) XOR the pad's.
fn otp_decrypt(encrypted: &str, otp: &str) -> Option<String> {
    let bytes = |s: &str| (0..s.len() / 2).map(|i| u8::from_str_radix(s.get(i * 2..i * 2 + 2)?, 16).ok()).collect::<Option<Vec<u8>>>();
    let (e, o) = (bytes(encrypted)?, bytes(otp)?);
    (e.len() <= o.len() && !e.is_empty()).then(|| e.iter().zip(&o).map(|(a, b)| (a ^ b) as char).collect())
}

/// Signs in with an API key (Personal settings → Account & privacy → API key).
pub async fn login_key(server: &str, email: &str, key: &str) -> Result<(Arc<ZulipAdapter>, Vec<u8>)> {
    let info = server_info(server).await?;
    finish(info, email.trim().to_owned(), key.trim().to_owned()).await
}

async fn finish(info: ServerInfo, email: String, key: String) -> Result<(Arc<ZulipAdapter>, Vec<u8>)> {
    let api = Api { http: api::client(), server: info.server.clone(), email: email.clone(), key: key.clone() };
    let me = api.get("/users/me", &[]).await?;
    let user_id = me["user_id"].as_u64().ok_or_else(|| err("the server didn't say who you are"))?;
    let session = Session { server: info.server.clone(), email, key, user_id };
    let blob = serde_json::to_vec(&session).map_err(err)?;
    let account = Account {
        id: AccountId(Alphanumeric.sample_string(&mut rand::rng(), 12)),
        protocol: ProtocolId(PROTOCOL.into()),
        org_name: info.name,
        user_id: user_id.to_string(),
        display_name: me["full_name"].as_str().unwrap_or_default().to_owned(),
        avatar_url: Some(format!("user:{user_id}")),
    };
    Ok((Arc::new(ZulipAdapter::new(account, session)), blob))
}

pub struct ZulipAdapter {
    inner: Arc<Inner>,
    task: Mutex<Option<JoinHandle<()>>>,
}

struct Inner {
    account: Mutex<Account>,
    session: Session,
    api: Api,
    dir: Mutex<Directory>,
    state: Mutex<State>,
    events: Mutex<Option<mpsc::UnboundedSender<AdapterEvent>>>,
    wake: Notify,
    /// The status message last set from here.
    status_sent: trix_core::status::Sent,
}

#[derive(Default)]
struct State {
    /// The event queue and the last event read from it.
    queue: Option<(String, i64)>,
    /// Topics shown per channel.
    topics: HashMap<u64, Vec<String>>,
    /// Conversations shown.
    known: HashSet<String>,
    /// The newest message id per conversation.
    latest: HashMap<String, u64>,
    unread: HashMap<String, BTreeSet<u64>>,
    /// The oldest message loaded per conversation; Some(None): its start is reached.
    oldest: HashMap<String, Option<u64>>,
    /// Messages passed on: their conversation and sender.
    seen: HashMap<u64, (String, u64)>,
    /// The newest message id at all (to catch up from after a gap).
    max_id: u64,
    typing: HashMap<String, Vec<(u64, Instant)>>,
    /// Widget messages (polls, todo lists): their conversation, sender and submessages so far.
    widgets: HashMap<u64, (String, u64, Vec<Value>)>,
    /// People's presence, and their status messages (text, and the emoji as shown).
    presence: HashMap<u64, Presence>,
    statuses: HashMap<u64, (String, Option<String>)>,
}

impl ZulipAdapter {
    fn new(account: Account, session: Session) -> Self {
        let api = Api { http: api::client(), server: session.server.clone(), email: session.email.clone(), key: session.key.clone() };
        let dir = Directory::new(account.id.clone(), session.user_id, session.server.clone());
        let inner = Inner { account: Mutex::new(account), session, api, dir: Mutex::new(dir), state: Mutex::default(), events: Mutex::new(None), wake: Notify::new(), status_sent: Default::default() };
        Self { inner: Arc::new(inner), task: Mutex::new(None) }
    }

    pub fn restore(account: Account, blob: &[u8]) -> Result<Arc<Self>> {
        let session: Session = serde_json::from_slice(blob).map_err(err)?;
        Ok(Arc::new(Self::new(account, session)))
    }

    fn target(conversation: &ConversationId) -> Result<Target> {
        Target::of(&conversation.remote).ok_or_else(|| err("not a Zulip conversation"))
    }
}

/// A message id may name one of its files ("100/1"): the message.
fn message_id(id: &MessageId) -> Result<u64> {
    id.0.split('/').next().and_then(|i| i.parse().ok()).ok_or_else(|| err("not a Zulip message"))
}

fn narrow(target: &Target) -> String {
    match target {
        Target::Topic { stream, topic } => json!([{ "operator": "stream", "operand": stream }, { "operator": "topic", "operand": topic }]).to_string(),
        Target::Direct(ids) => json!([{ "operator": "dm", "operand": ids }]).to_string(),
    }
}

fn presence(status: &str) -> Presence {
    match status {
        "active" => Presence::Available,
        "idle" => Presence::Away,
        _ => Presence::Offline,
    }
}

impl Inner {
    /// Someone's presence (or, with None, their status message) changed: passed on with both.
    fn presence_changed(&self, user: u64, presence: Option<Presence>) {
        let (presence, status) = {
            let mut state = self.state.lock().unwrap();
            let presence = match presence {
                Some(p) => {
                    state.presence.insert(user, p);
                    p
                }
                None => state.presence.get(&user).copied().unwrap_or(Presence::Offline),
            };
            let status = state.statuses.get(&user).and_then(|(text, emoji)| trix_core::status::join(emoji.as_deref(), text));
            (presence, status)
        };
        self.emit(AdapterEvent::PresenceChanged { user_id: user.to_string(), presence, status });
    }

    /// A status as Zulip sends it (all of it, or in an event only what changed).
    fn status_changed(&self, user: u64, st: &Value, emit: bool) {
        {
            let mut state = self.state.lock().unwrap();
            let entry = state.statuses.entry(user).or_default();
            if let Some(text) = st["status_text"].as_str() {
                entry.0 = text.to_owned();
            }
            if let Some(name) = st["emoji_name"].as_str() {
                entry.1 = match (name, st["reaction_type"].as_str(), st["emoji_code"].as_str()) {
                    ("", _, _) => None,
                    (_, Some("unicode_emoji"), Some(code)) => Some(Emoji::emoji(code)),
                    (name, _, _) => Some(format!(":{name}:")),
                };
            }
        }
        if emit {
            self.presence_changed(user, None);
        }
    }

    fn emit(&self, event: AdapterEvent) {
        if let Some(tx) = self.events.lock().unwrap().as_ref() {
            let _ = tx.send(event);
        }
    }

    fn me(&self) -> u64 {
        self.session.user_id
    }

    /// Shows a conversation (a new topic also joins its channel's team).
    fn show(&self, target: &Target) {
        let remote = target.remote();
        if !self.state.lock().unwrap().known.insert(remote) {
            return;
        }
        let dir = self.dir.lock().unwrap();
        self.emit(AdapterEvent::ConversationUpserted(dir.conversation(target)));
        if let Target::Topic { stream, topic } = target {
            let topics = {
                let mut state = self.state.lock().unwrap();
                let list = state.topics.entry(*stream).or_default();
                if !list.contains(topic) {
                    list.insert(0, topic.clone());
                }
                list.clone()
            };
            if let Some(team) = dir.team(*stream, &topics) {
                self.emit(AdapterEvent::TeamUpserted(team));
            }
        }
    }

    /// Passes messages on (oldest first), or returns their events (history pages).
    fn messages(&self, messages: &[Value], collect: bool) -> Vec<AdapterEvent> {
        let mut out = vec![];
        for m in messages {
            let Some(id) = m["id"].as_u64() else { continue };
            let Some(target) = self.dir.lock().unwrap().target_of(m) else { continue };
            let remote = target.remote();
            let sender = m["sender_id"].as_u64().unwrap_or(0);
            let fresh = {
                let mut state = self.state.lock().unwrap();
                state.max_id = state.max_id.max(id);
                let latest = state.latest.entry(remote.clone()).or_insert(0);
                *latest = (*latest).max(id);
                let unread = !m["flags"].as_array().is_some_and(|f| f.iter().any(|x| x == "read")) && sender != self.me();
                if unread && m["flags"].is_array() {
                    state.unread.entry(remote.clone()).or_default().insert(id);
                }
                if let Some(subs) = m["submessages"].as_array().filter(|s| !s.is_empty()) {
                    state.widgets.insert(id, (remote.clone(), sender, subs.clone()));
                }
                state.seen.insert(id, (remote.clone(), sender)).is_none()
            };
            if !fresh && !collect {
                continue;
            }
            if !collect {
                self.show(&target);
            }
            let events = self.dir.lock().unwrap().message(m);
            if collect {
                out.extend(events);
            } else {
                for e in events {
                    self.emit(e);
                }
            }
        }
        out
    }

    async fn fetch(&self, anchor: &str, before: u32, after: u32, narrow: &str) -> Result<Value> {
        let query = [("anchor", anchor.to_owned()), ("num_before", before.to_string()), ("num_after", after.to_string()), ("narrow", narrow.to_owned()), ("apply_markdown", "false".to_owned()), ("client_gravatar", "false".to_owned()), ("include_anchor", "false".to_owned())];
        self.api.get("/messages", &query).await
    }

    /// The emoji names this server uses (public; fetched once).
    async fn learn_emoji(&self) {
        if !self.dir.lock().unwrap().emoji.name_to_code.is_empty() {
            return;
        }
        let url = format!("{}/static/generated/emoji/emoji_codes.json", self.session.server);
        if let Ok(response) = self.api.http.get(url).timeout(Duration::from_secs(30)).send().await {
            if let Ok(v) = response.json::<Value>().await {
                self.dir.lock().unwrap().emoji = Emoji::from_json(&v);
            }
        }
    }

    /// Registers an event queue, with what's there now: channels, topics, people, unread,
    /// direct message chats; then loads recent messages (or what came while away).
    async fn register(self: &Arc<Self>) -> Result<()> {
        self.learn_emoji().await;
        let event_types = json!(["message", "update_message", "delete_message", "reaction", "typing", "subscription", "stream", "update_message_flags", "presence", "realm_user", "user_topic", "submessage", "user_status"]).to_string();
        let fetch = json!(["message", "update_message_flags", "realm_user", "subscription", "recent_private_conversations", "user_topic", "presence", "user_status"]).to_string();
        let capabilities = json!({ "notification_settings_null": true, "bulk_message_deletion": true, "stream_typing_notifications": true, "user_settings_object": true, "empty_topic_name": true }).to_string();
        let form = [("event_types", event_types), ("fetch_event_types", fetch), ("apply_markdown", "false".into()), ("client_gravatar", "false".into()), ("slim_presence", "true".into()), ("include_subscribers", "false".into()), ("client_capabilities", capabilities)];
        let state = self.api.send(self.api.request(Method::POST, "/register").timeout(Duration::from_secs(120)).form(&form)).await?;
        let me = self.me();
        let first = self.state.lock().unwrap().queue.is_none() && self.state.lock().unwrap().max_id == 0;

        // People, channels, muted topics.
        {
            let mut dir = self.dir.lock().unwrap();
            // Deactivated people, and the server's own bots (Welcome Bot, Notification Bot), too.
            let lists = ["realm_users", "realm_non_active_users", "cross_realm_bots"];
            for u in lists.iter().flat_map(|l| state[*l].as_array().into_iter().flatten()) {
                if let Some((id, user)) = User::from_json(u) {
                    dir.users.insert(id, user);
                }
            }
            dir.streams = state["subscriptions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|s| Some((s["stream_id"].as_u64()?, Stream { name: s["name"].as_str().unwrap_or_default().to_owned(), description: s["description"].as_str().unwrap_or_default().to_owned(), muted: s["is_muted"].as_bool().unwrap_or(s["in_home_view"].as_bool() == Some(false)) })))
                .collect();
            dir.topic_muted = state["user_topics"].as_array().into_iter().flatten().filter_map(|t| Some(((t["stream_id"].as_u64()?, t["topic_name"].as_str()?.to_owned()), t["visibility_policy"].as_u64()? == 1))).collect();
        }
        let unread = convert::unread(&state, me);
        let streams: Vec<u64> = self.dir.lock().unwrap().streams.keys().copied().collect();

        // Each channel's recent topics (and those with unread messages).
        let topic_lists: Vec<(u64, Vec<(String, u64)>)> = stream::iter(streams.clone())
            .map(|sid| {
                let this = self.clone();
                async move {
                    let topics = this.api.get(&format!("/users/me/{sid}/topics"), &[]).await.map(|v| v["topics"].as_array().cloned().unwrap_or_default()).unwrap_or_default();
                    (sid, topics.iter().filter_map(|t| Some((t["name"].as_str()?.to_owned(), t["max_id"].as_u64().unwrap_or(0)))).collect())
                }
            })
            .buffer_unordered(PARALLEL)
            .collect()
            .await;
        let previously: HashSet<String> = self.state.lock().unwrap().known.clone();
        let mut shown: HashSet<String> = HashSet::new();
        {
            let mut st = self.state.lock().unwrap();
            st.queue = Some((state["queue_id"].as_str().unwrap_or_default().to_owned(), state["last_event_id"].as_i64().unwrap_or(-1)));
            st.unread = unread.iter().map(|(k, v)| (k.clone(), v.iter().copied().collect())).collect();
            st.known.clear();
            st.topics.clear();
            for (sid, topics) in &topic_lists {
                let mut list: Vec<String> = topics.iter().take(TOPICS).map(|(n, _)| n.clone()).collect();
                for (name, _) in topics.iter().skip(TOPICS) {
                    if unread.contains_key(&Target::Topic { stream: *sid, topic: name.clone() }.remote()) {
                        list.push(name.clone());
                    }
                }
                for (name, max) in topics {
                    let remote = Target::Topic { stream: *sid, topic: name.clone() }.remote();
                    let latest = st.latest.entry(remote).or_insert(0);
                    *latest = (*latest).max(*max);
                }
                st.topics.insert(*sid, list);
            }
        }
        let topics = self.state.lock().unwrap().topics.clone();
        for (sid, list) in &topics {
            let team = self.dir.lock().unwrap().team(*sid, list);
            if let Some(team) = team {
                self.emit(AdapterEvent::TeamUpserted(team));
            }
            for topic in list {
                let target = Target::Topic { stream: *sid, topic: topic.clone() };
                shown.insert(target.remote());
                self.state.lock().unwrap().known.insert(target.remote());
                let conversation = self.dir.lock().unwrap().conversation(&target);
                self.emit(AdapterEvent::ConversationUpserted(conversation));
            }
        }
        // Direct message chats: the most recent, and any with unread messages.
        let mut recent: Vec<(Vec<u64>, u64)> = state["recent_private_conversations"].as_array().into_iter().flatten().map(|c| (c["user_ids"].as_array().into_iter().flatten().filter_map(Value::as_u64).collect(), c["max_message_id"].as_u64().unwrap_or(0))).collect();
        recent.sort_by_key(|(_, max)| std::cmp::Reverse(*max));
        let mut directs: Vec<Target> = recent.iter().take(DIRECT_CHATS).map(|(ids, _)| Target::direct(ids.clone(), me)).collect();
        for (ids, max) in &recent {
            let target = Target::direct(ids.clone(), me);
            let mut state = self.state.lock().unwrap();
            let latest = state.latest.entry(target.remote()).or_insert(0);
            *latest = (*latest).max(*max);
        }
        for remote in unread.keys().filter(|r| r.starts_with("dm:")) {
            if let Some(t) = Target::of(remote) {
                if !directs.contains(&t) {
                    directs.push(t);
                }
            }
        }
        for target in &directs {
            shown.insert(target.remote());
            self.state.lock().unwrap().known.insert(target.remote());
            let conversation = self.dir.lock().unwrap().conversation(target);
            self.emit(AdapterEvent::ConversationUpserted(conversation));
        }
        let account = self.dir.lock().unwrap().account.clone();
        for gone in previously.difference(&shown) {
            self.emit(AdapterEvent::ConversationRemoved(ConversationId { account: account.clone(), remote: gone.clone() }));
        }

        // Messages: each channel's latest and the latest direct messages; after a gap, what came since.
        let since = self.state.lock().unwrap().max_id;
        if first || since == 0 {
            let mut narrows: Vec<String> = streams.iter().map(|sid| json!([{ "operator": "stream", "operand": sid }]).to_string()).collect();
            narrows.push(json!([{ "operator": "is", "operand": "private" }]).to_string());
            let pages: Vec<Result<Value>> = stream::iter(narrows)
                .map(|n| {
                    let this = self.clone();
                    async move { this.fetch("newest", BACKFILL, 0, &n).await }
                })
                .buffer_unordered(PARALLEL)
                .collect()
                .await;
            for page in pages.into_iter().flatten() {
                let messages = page["messages"].as_array().cloned().unwrap_or_default();
                self.messages(&messages, false);
            }
        } else if let Ok(page) = self.fetch(&since.to_string(), 0, 1000, "[]").await {
            let messages = page["messages"].as_array().cloned().unwrap_or_default();
            self.messages(&messages, false);
        }

        // How far each conversation was read.
        let known: Vec<String> = self.state.lock().unwrap().known.iter().cloned().collect();
        for remote in known {
            self.emit_read(&remote, if first { 0 } else { now() });
        }

        // Status messages, then who's online (passed on with them).
        for (user, st) in state["user_status"].as_object().into_iter().flatten() {
            if let Ok(user_id) = user.parse::<u64>() {
                self.status_changed(user_id, st, false);
            }
        }
        for (user, p) in state["presences"].as_object().into_iter().flatten() {
            let Ok(user_id) = user.parse::<u64>() else { continue };
            let active = p["active_timestamp"].as_u64().unwrap_or(0);
            let idle = p["idle_timestamp"].as_u64().unwrap_or(0);
            let secs = now() / 1000;
            let presence = if secs.saturating_sub(active) < 140 { Presence::Available } else if secs.saturating_sub(idle) < 140 { Presence::Away } else { Presence::Offline };
            self.presence_changed(user_id, Some(presence));
        }
        Ok(())
    }

    /// How far a conversation is read: just before its first unread message, or all of it.
    fn emit_read(&self, remote: &str, at: u64) {
        let pos = {
            let state = self.state.lock().unwrap();
            match state.unread.get(remote).and_then(|u| u.iter().next()) {
                Some(first) => read_pos(first - 1),
                None => read_pos(state.latest.get(remote).copied().unwrap_or(0)),
            }
        };
        let conversation = self.dir.lock().unwrap().id(remote);
        self.emit(AdapterEvent::OwnReadReceipt { conversation, thread_root: None, pos, at, all_threads: true });
    }

    async fn run(self: Arc<Self>, tx: mpsc::UnboundedSender<AdapterEvent>) {
        let mut up = None;
        let mut wait = Duration::from_secs(2);
        loop {
            let need_register = self.state.lock().unwrap().queue.is_none();
            let result = if need_register { self.register().await } else { Ok(()) };
            let reason = match result {
                Err(e) => e.to_string(),
                Ok(()) => {
                    if up.replace(true) != Some(true) {
                        let _ = tx.send(AdapterEvent::Connected);
                    }
                    wait = Duration::from_secs(2);
                    match self.poll().await {
                        Ok(()) => continue,
                        Err(e) => {
                            let e = e.to_string();
                            if e.contains(api::QUEUE_GONE) {
                                // Away too long: a new queue, catching up.
                                self.state.lock().unwrap().queue = None;
                                continue;
                            }
                            e
                        }
                    }
                }
            };
            if tx.is_closed() {
                return;
            }
            if up.replace(false) != Some(false) {
                log::warn!("zulip: {reason}");
                let _ = tx.send(AdapterEvent::ConnectionLost { reason });
            }
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = self.wake.notified() => {}
            }
            wait = (wait * 2).min(Duration::from_secs(60));
        }
    }

    /// One long poll of the event queue (also returns when woken, or to expire typing).
    async fn poll(self: &Arc<Self>) -> Result<()> {
        let Some((queue, last)) = self.state.lock().unwrap().queue.clone() else { return Ok(()) };
        let request = self.api.request(Method::GET, "/events").query(&[("queue_id", queue.clone()), ("last_event_id", last.to_string())]).timeout(POLL_TIMEOUT);
        let answer = tokio::select! {
            a = self.api.send(request) => a?,
            _ = self.wake.notified() => return Ok(()),
            _ = tokio::time::sleep(Duration::from_secs(5)), if self.typing_pending() => {
                self.expire_typing();
                return Ok(());
            }
        };
        self.expire_typing();
        for event in answer["events"].as_array().into_iter().flatten() {
            if let Some(id) = event["id"].as_i64() {
                if let Some((_, last)) = self.state.lock().unwrap().queue.as_mut() {
                    *last = (*last).max(id);
                }
            }
            self.event(event).await;
        }
        Ok(())
    }

    async fn event(self: &Arc<Self>, e: &Value) {
        match e["type"].as_str().unwrap_or_default() {
            "message" => {
                let mut m = e["message"].clone();
                m["flags"] = e["flags"].clone();
                // Looked up first: a lock held through the blocks below would be taken again in them.
                let target = self.dir.lock().unwrap().target_of(&m);
                if let Some(target) = &target {
                    self.typing_stopped(&target.remote(), m["sender_id"].as_u64().unwrap_or(0));
                }
                self.messages(&[m.clone()], false);
                // Our own message: the conversation is read up to it.
                if let (Some(target), true) = (&target, m["sender_id"].as_u64() == Some(self.me())) {
                    self.state.lock().unwrap().unread.remove(&target.remote());
                    self.emit_read(&target.remote(), now());
                }
            }
            "update_message" => self.updated(e).await,
            "delete_message" => {
                let ids: Vec<u64> = e["message_ids"].as_array().map(|a| a.iter().filter_map(Value::as_u64).collect()).or_else(|| e["message_id"].as_u64().map(|i| vec![i])).unwrap_or_default();
                for id in ids {
                    let remote = self.state.lock().unwrap().seen.get(&id).map(|(r, _)| r.clone());
                    if let Some(remote) = remote {
                        let conversation = self.dir.lock().unwrap().id(&remote);
                        self.emit(AdapterEvent::MessageRedacted { conversation, id: MessageId(id.to_string()) });
                    }
                }
            }
            "reaction" => {
                let Some(message) = e["message_id"].as_u64() else { return };
                let Some(remote) = self.state.lock().unwrap().seen.get(&message).map(|(r, _)| r.clone()) else { return };
                let dir = self.dir.lock().unwrap();
                let conversation = dir.id(&remote);
                if e["op"] == "remove" {
                    if let (Some(user), Some(code)) = (e["user_id"].as_u64(), e["emoji_code"].as_str()) {
                        drop(dir);
                        self.emit(AdapterEvent::MessageRedacted { conversation, id: MessageId(convert::reaction_id(message, user, code)) });
                    }
                } else if let Some(event) = dir.reaction(&conversation, message, e) {
                    drop(dir);
                    self.emit(event);
                }
            }
            "typing" => {
                let sender = e["sender"]["user_id"].as_u64().unwrap_or(0);
                if sender == self.me() {
                    return;
                }
                let target = match (e["message_type"].as_str(), e["stream_id"].as_u64()) {
                    (Some("stream"), Some(stream)) => Target::Topic { stream, topic: e["topic"].as_str().unwrap_or_default().to_owned() },
                    _ => Target::direct(e["recipients"].as_array().into_iter().flatten().filter_map(|r| r["user_id"].as_u64()).collect(), self.me()),
                };
                let remote = target.remote();
                if e["op"] == "stop" {
                    self.typing_stopped(&remote, sender);
                } else {
                    {
                        let mut state = self.state.lock().unwrap();
                        let list = state.typing.entry(remote.clone()).or_default();
                        list.retain(|(u, _)| *u != sender);
                        list.push((sender, Instant::now() + TYPING_FOR));
                    }
                    self.emit_typing(&remote);
                }
            }
            "update_message_flags" if e["flag"] == "read" => {
                let ids: Vec<u64> = e["messages"].as_array().into_iter().flatten().filter_map(Value::as_u64).collect();
                let mut touched = HashSet::new();
                {
                    let mut state = self.state.lock().unwrap();
                    if e["all"] == true {
                        touched.extend(state.unread.keys().cloned());
                        state.unread.clear();
                    }
                    for id in ids {
                        let Some(remote) = state.seen.get(&id).map(|(r, _)| r.clone()).or_else(|| state.unread.iter().find(|(_, u)| u.contains(&id)).map(|(r, _)| r.clone())) else { continue };
                        let set = state.unread.entry(remote.clone()).or_default();
                        if e["op"] == "remove" {
                            set.insert(id);
                        } else {
                            set.remove(&id);
                        }
                        touched.insert(remote);
                    }
                }
                for remote in touched {
                    self.emit_read(&remote, now());
                }
            }
            "realm_user" => {
                if let Some((id, user)) = User::from_json(&e["person"]) {
                    let mut dir = self.dir.lock().unwrap();
                    match dir.users.get_mut(&id) {
                        // An update carries only what changed.
                        Some(known) if e["op"] == "update" => {
                            if let Some(name) = e["person"]["full_name"].as_str() {
                                known.name = name.to_owned();
                            }
                            if let Some(url) = e["person"]["avatar_url"].as_str() {
                                known.avatar_url = Some(url.to_owned());
                            }
                        }
                        _ => {
                            dir.users.insert(id, user);
                        }
                    }
                }
            }
            "presence" => {
                if let Some(user) = e["user_id"].as_u64() {
                    let status = e["presence"]["aggregated"]["status"].as_str().or(e["presence"]["website"]["status"].as_str()).unwrap_or("active");
                    self.presence_changed(user, Some(presence(status)));
                }
            }
            "user_status" => {
                if let Some(user) = e["user_id"].as_u64() {
                    self.status_changed(user, &e, true);
                }
            }
            "user_topic" => {
                if let (Some(stream), Some(topic), Some(policy)) = (e["stream_id"].as_u64(), e["topic_name"].as_str(), e["visibility_policy"].as_u64()) {
                    let target = Target::Topic { stream, topic: topic.to_owned() };
                    let conversation = {
                        let mut dir = self.dir.lock().unwrap();
                        dir.topic_muted.insert((stream, topic.to_owned()), policy == 1);
                        dir.conversation(&target)
                    };
                    if self.state.lock().unwrap().known.contains(&target.remote()) {
                        self.emit(AdapterEvent::ConversationUpserted(conversation));
                    }
                }
            }
            // A vote, a new option or task, a task done: the poll is fetched again, a todo list redrawn.
            "submessage" => {
                let Some(id) = e["message_id"].as_u64() else { return };
                let widget = {
                    let mut state = self.state.lock().unwrap();
                    state.widgets.get_mut(&id).map(|(remote, sender, subs)| {
                        subs.push(json!({ "msg_type": e["msg_type"], "sender_id": e["sender_id"], "content": e["content"] }));
                        (remote.clone(), *sender, subs.clone())
                    })
                };
                let Some((remote, sender, subs)) = widget else { return };
                let dir = self.dir.lock().unwrap();
                let conversation = dir.id(&remote);
                let event = match convert::widget(&subs) {
                    Some(convert::Widget::Poll(_)) => Some(AdapterEvent::PollChanged { conversation, poll: id.to_string() }),
                    Some(convert::Widget::Todo(_)) => dir.widget_body(id, &subs).map(|body| AdapterEvent::Edited { conversation, target: MessageId(id.to_string()), sender: sender.to_string(), body, at: now() }),
                    None => None,
                };
                drop(dir);
                if let Some(event) = event {
                    self.emit(event);
                }
            }
            // Channels joined, left, renamed: everything again with a new queue.
            "subscription" | "stream" => self.state.lock().unwrap().queue = None,
            _ => {}
        }
    }

    /// An edit (new text), or messages moved to another topic or channel.
    async fn updated(self: &Arc<Self>, e: &Value) {
        let Some(id) = e["message_id"].as_u64() else { return };
        if let Some(content) = e["content"].as_str() {
            let seen = self.state.lock().unwrap().seen.get(&id).cloned();
            if let Some((remote, sender)) = seen {
                let dir = self.dir.lock().unwrap();
                let (text, _) = convert::split_uploads(content);
                let event = AdapterEvent::Edited { conversation: dir.id(&remote), target: MessageId(id.to_string()), sender: sender.to_string(), body: dir.text_body(&text), at: e["edit_timestamp"].as_u64().unwrap_or(0) * 1000 };
                drop(dir);
                self.emit(event);
            }
        }
        let moved = e.get("new_stream_id").is_some_and(|v| !v.is_null()) || e.get("subject").is_some_and(|v| !v.is_null());
        if !moved {
            return;
        }
        let ids: Vec<u64> = e["message_ids"].as_array().into_iter().flatten().filter_map(Value::as_u64).take(100).collect();
        for id in &ids {
            let seen = self.state.lock().unwrap().seen.remove(id);
            if let Some((remote, _)) = seen {
                let conversation = self.dir.lock().unwrap().id(&remote);
                self.emit(AdapterEvent::MessageRedacted { conversation, id: MessageId(id.to_string()) });
            }
        }
        // Fetched again where they are now.
        if let Some(first) = ids.iter().min() {
            let narrow = json!([{ "operator": "id", "operand": first }]).to_string();
            if let Ok(page) = self.fetch(&(first - 1).to_string(), 0, ids.len() as u32, &narrow).await {
                let messages = page["messages"].as_array().cloned().unwrap_or_default();
                self.messages(&messages, false);
            }
            for id in ids.iter().filter(|i| *i != first) {
                let narrow = json!([{ "operator": "id", "operand": id }]).to_string();
                if let Ok(page) = self.fetch(&id.to_string(), 0, 0, &narrow).await {
                    let messages = page["messages"].as_array().cloned().unwrap_or_default();
                    self.messages(&messages, false);
                }
            }
        }
    }

    /// Mentions picked in the composer as Zulip writes them.
    fn mentions(&self, text: &str) -> String {
        let dir = self.dir.lock().unwrap();
        convert::rewrite_mentions(text, |id| dir.users.get(&id).map(|u| u.name.clone()))
    }

    fn typing_pending(&self) -> bool {
        self.state.lock().unwrap().typing.values().any(|l| !l.is_empty())
    }

    fn typing_stopped(&self, remote: &str, user: u64) {
        let changed = {
            let mut state = self.state.lock().unwrap();
            let list = state.typing.entry(remote.to_owned()).or_default();
            let before = list.len();
            list.retain(|(u, _)| *u != user);
            before != list.len()
        };
        if changed {
            self.emit_typing(remote);
        }
    }

    fn expire_typing(&self) {
        let expired: Vec<String> = {
            let mut state = self.state.lock().unwrap();
            let now = Instant::now();
            let mut expired = vec![];
            for (remote, list) in state.typing.iter_mut() {
                let before = list.len();
                list.retain(|(_, until)| *until > now);
                if before != list.len() {
                    expired.push(remote.clone());
                }
            }
            expired
        };
        for remote in expired {
            self.emit_typing(&remote);
        }
    }

    fn emit_typing(&self, remote: &str) {
        let users: Vec<u64> = self.state.lock().unwrap().typing.get(remote).map(|l| l.iter().map(|(u, _)| *u).collect()).unwrap_or_default();
        let dir = self.dir.lock().unwrap();
        let event = AdapterEvent::Typing { conversation: dir.id(remote), names: users.iter().map(|u| dir.name_of(*u)).collect() };
        drop(dir);
        self.emit(event);
    }
}

#[async_trait]
impl ProtocolAdapter for ZulipAdapter {
    fn account(&self) -> Account {
        self.inner.account.lock().unwrap().clone()
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities { e2ee: false, threads: false, reactions: true, edits: true, read_receipts: false, synced_marked_unread: false, teams: true, presence: true, typing: true, calls: false }
    }

    async fn refresh_profile(&self) -> Result<Account> {
        let me = self.inner.api.get("/users/me", &[]).await?;
        let mut account = self.inner.account.lock().unwrap();
        if let Some(name) = me["full_name"].as_str() {
            account.display_name = name.to_owned();
        }
        if let Some((id, user)) = User::from_json(&me) {
            account.avatar_url = Some(format!("user:{id}?{}", user.avatar_url.as_deref().map(|u| u.len()).unwrap_or(0)));
            self.inner.dir.lock().unwrap().users.insert(id, user);
        }
        Ok(account.clone())
    }

    fn home_server(&self) -> Option<String> {
        reqwest::Url::parse(&self.inner.session.server).ok().and_then(|u| u.host_str().map(ToOwned::to_owned))
    }

    async fn start(&self) -> Result<BoxStream<'static, AdapterEvent>> {
        let (tx, rx) = mpsc::unbounded_channel();
        *self.inner.events.lock().unwrap() = Some(tx.clone());
        let task = tokio::spawn(self.inner.clone().run(tx));
        if let Some(old) = self.task.lock().unwrap().replace(task) {
            old.abort();
        }
        Ok(ReceiverStream(rx).boxed())
    }

    fn wake(&self) {
        self.inner.wake.notify_waiters();
    }

    async fn stop(&self) -> Result<()> {
        if let Some(task) = self.task.lock().unwrap().take() {
            task.abort();
        }
        *self.inner.events.lock().unwrap() = None;
        Ok(())
    }

    async fn send(&self, conversation: &ConversationId, message: Outgoing) -> Result<MessageId> {
        let text = self.inner.mentions(&message.text);
        let text = if message.emote { format!("/me {text}") } else { text };
        let form: Vec<(&str, String)> = match Self::target(conversation)? {
            Target::Topic { stream, topic } => vec![("type", "stream".into()), ("to", stream.to_string()), ("topic", topic), ("content", text)],
            Target::Direct(ids) => vec![("type", "private".into()), ("to", json!(ids).to_string()), ("content", text)],
        };
        let answer = self.inner.api.form(Method::POST, "/messages", &form).await?;
        let id = answer["id"].as_u64().ok_or_else(|| err("the server sent no message id"))?;
        Ok(MessageId(id.to_string()))
    }

    async fn edit(&self, _conversation: &ConversationId, target: &MessageId, text: &str) -> Result<()> {
        self.inner.api.form(Method::PATCH, &format!("/messages/{}", message_id(target)?), &[("content", self.inner.mentions(text))]).await.map(drop)
    }

    /// Deletes a message, or takes back a reaction (its id: message, person, emoji code).
    async fn redact(&self, _conversation: &ConversationId, id: &MessageId) -> Result<()> {
        let parts: Vec<&str> = id.0.splitn(3, ':').collect();
        if let [message, _, code] = parts[..] {
            // A built-in emoji's code is in Zulip's table; otherwise it's the organisation's own.
            let name = self.inner.dir.lock().unwrap().emoji.code_to_name.get(code).cloned();
            let kind = if name.is_some() { "unicode_emoji" } else { "realm_emoji" };
            let mut form = vec![("emoji_code", code.to_owned()), ("reaction_type", kind.to_owned())];
            if let Some(name) = name {
                form.push(("emoji_name", name));
            }
            return self.inner.api.form(Method::DELETE, &format!("/messages/{message}/reactions"), &form).await.map(drop);
        }
        self.inner.api.form(Method::DELETE, &format!("/messages/{}", message_id(id)?), &[]).await.map(drop)
    }

    async fn react(&self, _conversation: &ConversationId, target: &MessageId, key: &str) -> Result<()> {
        let id = message_id(target)?;
        let known = self.inner.dir.lock().unwrap().emoji.of(key);
        let form = match known {
            Some((code, name)) => vec![("emoji_name", name), ("emoji_code", code), ("reaction_type", "unicode_emoji".to_owned())],
            // An organisation's own emoji, by name.
            None => vec![("emoji_name", key.trim_matches(':').to_owned())],
        };
        self.inner.api.form(Method::POST, &format!("/messages/{id}/reactions"), &form).await.map(drop)
    }

    /// Marks the conversation's unread messages read.
    async fn send_read_receipt(&self, conversation: &ConversationId, _thread_root: Option<&MessageId>, up_to: &MessageId) -> Result<()> {
        let up_to = message_id(up_to).unwrap_or(u64::MAX);
        let ids: Vec<u64> = self.inner.state.lock().unwrap().unread.get(&conversation.remote).map(|u| u.iter().copied().filter(|i| *i <= up_to).collect()).unwrap_or_default();
        if ids.is_empty() {
            return Ok(());
        }
        self.inner.api.form(Method::POST, "/messages/flags", &[("messages", json!(ids).to_string()), ("op", "add".into()), ("flag", "read".into())]).await?;
        if let Some(set) = self.inner.state.lock().unwrap().unread.get_mut(&conversation.remote) {
            for id in ids {
                set.remove(&id);
            }
        }
        Ok(())
    }

    async fn load_older(&self, conversation: &ConversationId, limit: u32) -> Result<History> {
        let target = Self::target(conversation)?;
        let remote = target.remote();
        let paged = self.inner.state.lock().unwrap().oldest.get(&remote).cloned();
        let anchor = match paged {
            Some(None) => return Ok(History { events: vec![], has_more: false }),
            Some(Some(id)) => id.to_string(),
            // Not paged yet: from the oldest message shown, or the newest.
            None => {
                let state = self.inner.state.lock().unwrap();
                state.seen.iter().filter(|(_, (r, _))| *r == remote).map(|(id, _)| *id).min().map(|i| i.to_string()).unwrap_or_else(|| "newest".into())
            }
        };
        let page = self.inner.fetch(&anchor, limit.max(1), 0, &narrow(&target)).await?;
        let messages = page["messages"].as_array().cloned().unwrap_or_default();
        let found_oldest = page["found_oldest"].as_bool().unwrap_or(messages.is_empty());
        let oldest = messages.first().and_then(|m| m["id"].as_u64()).or(anchor.parse().ok());
        self.inner.state.lock().unwrap().oldest.insert(remote, (!found_oldest).then_some(oldest).flatten());
        let events = self.inner.messages(&messages, true);
        Ok(History { events, has_more: !found_oldest })
    }

    async fn send_file(&self, conversation: &ConversationId, name: &str, mime: Option<&str>, data: Vec<u8>, caption: Option<&str>) -> Result<()> {
        let part = reqwest::multipart::Part::bytes(data).file_name(name.to_owned());
        let part = match mime {
            Some(m) => part.mime_str(m).map_err(err)?,
            None => part,
        };
        let form = reqwest::multipart::Form::new().part("file", part);
        let answer = self.inner.api.send(self.inner.api.request(Method::POST, "/user_uploads").timeout(Duration::from_secs(600)).multipart(form)).await?;
        let url = answer["url"].as_str().or(answer["uri"].as_str()).ok_or_else(|| err("the server didn't take the file"))?;
        let link = format!("[{}]({url})", name.replace(['[', ']'], ""));
        let text = match caption.map(str::trim).filter(|c| !c.is_empty()) {
            Some(c) => format!("{c}\n{link}"),
            None => link,
        };
        self.send(conversation, Outgoing { text, ..Default::default() }).await.map(drop)
    }

    /// The organisation's own emoji, as a pack (shown for ":name:", offered in the pickers).
    async fn image_packs(&self, _conversation: Option<&ConversationId>) -> Result<Vec<ImagePack>> {
        let answer = self.inner.api.get("/realm/emoji", &[]).await?;
        let mut images: Vec<PackImage> = answer["emoji"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(_, e)| e["deactivated"].as_bool() != Some(true))
            .filter_map(|(_, e)| Some(PackImage { shortcode: e["name"].as_str()?.to_owned(), url: format!("emoji:{}", e["source_url"].as_str()?), body: None, emoticon: true, sticker: false }))
            .collect();
        images.sort_by(|a, b| a.shortcode.cmp(&b.shortcode));
        Ok(if images.is_empty() { vec![] } else { vec![ImagePack { name: self.account().org_name, images }] })
    }

    /// "user:<id>" (a picture), "upload:/user_uploads/…" (a file someone sent), "emoji:<url>" (an
    /// organisation's own emoji).
    async fn fetch_media(&self, media: &str, _thumbnail: Option<(u32, u32)>) -> Result<Vec<u8>> {
        if let Some(rest) = media.strip_prefix("user:") {
            let id: u64 = rest.split('?').next().and_then(|i| i.parse().ok()).ok_or_else(|| err("not a user"))?;
            let url = self.inner.dir.lock().unwrap().users.get(&id).and_then(|u| u.avatar_url.clone()).unwrap_or_else(|| format!("/avatar/{id}"));
            return self.inner.api.bytes(&url).await;
        }
        if let Some(path) = media.strip_prefix("upload:") {
            let rest = path.strip_prefix("/user_uploads/").filter(|r| !r.contains("..")).ok_or_else(|| err("not an upload"))?;
            // A short-lived link to the file (fetching it needs no sign-in), or the file directly.
            if let Ok(answer) = self.inner.api.get(&format!("/user_uploads/{rest}"), &[]).await {
                if let Some(url) = answer["url"].as_str() {
                    return self.inner.api.bytes(url).await;
                }
            }
            return self.inner.api.bytes(path).await;
        }
        if let Some(url) = media.strip_prefix("emoji:") {
            if url.contains("..") {
                return Err(err("not an emoji"));
            }
            return self.inner.api.bytes(url).await;
        }
        Err(err("not a Zulip picture or file"))
    }

    async fn members(&self, conversation: &ConversationId) -> Result<Vec<Member>> {
        let ids: Vec<u64> = match Self::target(conversation)? {
            Target::Topic { stream, .. } => self.inner.api.get(&format!("/streams/{stream}/members"), &[]).await?["subscribers"].as_array().into_iter().flatten().filter_map(Value::as_u64).collect(),
            Target::Direct(mut ids) => {
                ids.push(self.inner.me());
                ids
            }
        };
        let dir = self.inner.dir.lock().unwrap();
        Ok(ids.iter().map(|id| Member { user_id: id.to_string(), name: dir.name_of(*id), avatar: Some(format!("user:{id}")) }).collect())
    }

    async fn profile(&self, user_id: &str) -> Result<Profile> {
        let id: u64 = user_id.parse().map_err(|_| err("not a Zulip user"))?;
        let name = self.inner.dir.lock().unwrap().name_of(id);
        let dm = Target::Direct(vec![id]).remote();
        let shared = if self.inner.state.lock().unwrap().known.contains(&dm) { vec![self.inner.dir.lock().unwrap().id(&dm).key()] } else { vec![] };
        Ok(Profile { user_id: user_id.to_owned(), name, avatar: Some(format!("user:{id}")), verified: None, shared, ignored: false, absence: None, radio: None })
    }

    async fn search_users(&self, term: &str) -> Result<Vec<Member>> {
        let term = term.trim().to_lowercase();
        let me = self.inner.me();
        let dir = self.inner.dir.lock().unwrap();
        let mut found: Vec<Member> = dir
            .users
            .iter()
            .filter(|(id, u)| **id != me && !u.is_bot && (term.is_empty() || u.name.to_lowercase().contains(&term) || u.email.to_lowercase().contains(&term)))
            .map(|(id, u)| Member { user_id: id.to_string(), name: u.name.clone(), avatar: Some(format!("user:{id}")) })
            .collect();
        found.sort_by(|a, b| a.name.cmp(&b.name));
        found.truncate(50);
        Ok(found)
    }

    /// A direct message chat with these people (it's on the server once someone writes in it).
    async fn create_chat(&self, users: &[String], _name: Option<&str>) -> Result<CommandOutput> {
        let ids: Vec<u64> = users.iter().filter_map(|u| u.parse().ok()).collect();
        if ids.is_empty() {
            return Err(err("pick someone to write to"));
        }
        let target = Target::direct(ids, self.inner.me());
        self.inner.show(&target);
        let key = self.inner.dir.lock().unwrap().id(&target.remote()).key();
        Ok(CommandOutput { message: String::new(), open: Some(key), text: None })
    }

    /// A new topic in a channel ("New channel" in its team); it's on the server with its first message.
    async fn create_room(&self, room: &NewRoom) -> Result<CommandOutput> {
        let stream = room.team.as_deref().and_then(|t| t.strip_prefix('s')).and_then(|s| s.parse().ok()).ok_or_else(|| err("a new topic goes in a channel: start it from the channel's team"))?;
        let topic = room.name.trim().to_owned();
        if topic.is_empty() || topic.chars().count() > 60 {
            return Err(err("a topic's name is 1 to 60 characters"));
        }
        let target = Target::Topic { stream, topic };
        self.inner.show(&target);
        let key = self.inner.dir.lock().unwrap().id(&target.remote()).key();
        Ok(CommandOutput { message: String::new(), open: Some(key), text: None })
    }

    /// A Zulip poll's results (counted from its votes).
    async fn poll(&self, conversation: &ConversationId, poll: &str) -> Result<PollView> {
        let id: u64 = poll.parse().map_err(|_| err("not a Zulip poll"))?;
        let known = self.inner.state.lock().unwrap().widgets.get(&id).map(|(_, _, subs)| subs.clone());
        let subs = match known {
            Some(k) => k,
            None => {
                // Not seen yet (an older message): fetched with its submessages.
                let narrow = json!([{ "operator": "id", "operand": id }]).to_string();
                let page = self.inner.fetch(&id.to_string(), 0, 0, &narrow).await?;
                let m = page["messages"].as_array().and_then(|m| m.first()).cloned().ok_or_else(|| err("that poll is gone"))?;
                let subs = m["submessages"].as_array().cloned().unwrap_or_default();
                let sender = m["sender_id"].as_u64().unwrap_or(0);
                self.inner.state.lock().unwrap().widgets.insert(id, (conversation.remote.clone(), sender, subs.clone()));
                subs
            }
        };
        let Some(convert::Widget::Poll(p)) = convert::widget(&subs) else { return Err(err("not a poll")) };
        // Zulip polls don't end: never offered as ours to end.
        Ok(convert::poll_view(&p, self.inner.me(), false))
    }

    /// Votes as Zulip takes them: one option at a time, on or off (the difference from now).
    async fn vote(&self, conversation: &ConversationId, poll: &str, answers: &[String]) -> Result<()> {
        let id: u64 = poll.parse().map_err(|_| err("not a Zulip poll"))?;
        let now_mine = self.poll(conversation, poll).await?.mine;
        let changes: Vec<(&String, i32)> = answers.iter().filter(|a| !now_mine.contains(a)).map(|a| (a, 1)).chain(now_mine.iter().filter(|m| !answers.contains(m)).map(|m| (m, -1))).collect();
        for (key, vote) in changes {
            let content = json!({ "type": "vote", "key": key, "vote": vote }).to_string();
            self.inner.api.form(Method::POST, "/submessage", &[("message_id", id.to_string()), ("msg_type", "widget".into()), ("content", content)]).await?;
        }
        Ok(())
    }

    /// A new poll: Zulip's "/poll" message (the question, then an option per line).
    async fn create_poll(&self, conversation: &ConversationId, question: &str, answers: &[String], _max_selections: u32, _disclosed: bool) -> Result<()> {
        let text = std::iter::once(format!("/poll {}", question.trim())).chain(answers.iter().map(|a| a.trim().to_owned()).filter(|a| !a.is_empty())).collect::<Vec<_>>().join("\n");
        self.send(conversation, Outgoing { text, ..Default::default() }).await.map(drop)
    }

    /// All of a channel's topics, shown or not (Browse in the team's menu), the most recent first.
    async fn space_rooms(&self, space: &str) -> Result<Vec<DirectoryRoom>> {
        let stream: u64 = space.strip_prefix('s').and_then(|s| s.parse().ok()).ok_or_else(|| err("not a Zulip channel"))?;
        let topics = self.inner.api.get(&format!("/users/me/{stream}/topics"), &[]).await?;
        // One lock at a time (the event task takes the directory, then the state).
        let known = self.inner.state.lock().unwrap().known.clone();
        let dir = self.inner.dir.lock().unwrap();
        let description = dir.streams.get(&stream).map(|s| s.description.clone()).filter(|d| !d.is_empty());
        Ok(topics["topics"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|t| {
                let topic = t["name"].as_str()?.to_owned();
                let remote = Target::Topic { stream, topic: topic.clone() }.remote();
                Some(DirectoryRoom {
                    joined: known.contains(&remote).then(|| dir.id(&remote).key()),
                    name: if topic.is_empty() { convert::NO_TOPIC.to_owned() } else { topic },
                    topic: description.clone(),
                    alias: None,
                    members: 0,
                    avatar: None,
                    is_space: false,
                    join_rule: Some("public".into()),
                    id: remote,
                })
            })
            .collect())
    }

    /// Shows a topic (from Browse): its messages load as it opens.
    async fn join_room(&self, address: &str, _via: Option<&str>) -> Result<CommandOutput> {
        let target = Target::of(address).ok_or_else(|| err("not a Zulip topic"))?;
        self.inner.show(&target);
        let remote = target.remote();
        let page = self.inner.fetch("newest", 30, 0, &narrow(&target)).await?;
        let messages = page["messages"].as_array().cloned().unwrap_or_default();
        self.inner.messages(&messages, false);
        self.inner.emit_read(&remote, now());
        let key = self.inner.dir.lock().unwrap().id(&remote).key();
        Ok(CommandOutput { message: String::new(), open: Some(key), text: None })
    }

    /// Older messages for the search index, page by page (doesn't touch what's on screen).
    async fn crawl(&self, conversation: &ConversationId, from: Option<String>, limit: u32) -> Result<Option<CrawlPage>> {
        let target = Self::target(conversation)?;
        let anchor = from.unwrap_or_else(|| "newest".into());
        let page = self.inner.fetch(&anchor, limit.clamp(1, 1000), 0, &narrow(&target)).await?;
        let messages = page["messages"].as_array().cloned().unwrap_or_default();
        let next = (!page["found_oldest"].as_bool().unwrap_or(true)).then(|| messages.first().and_then(|m| m["id"].as_u64()).map(|i| i.to_string())).flatten();
        let dir = self.inner.dir.lock().unwrap();
        let events = messages.iter().flat_map(|m| dir.message(m)).collect();
        Ok(Some(CrawlPage { events, next }))
    }

    async fn set_typing(&self, conversation: &ConversationId, typing: bool) -> Result<()> {
        let op = if typing { "start" } else { "stop" };
        let form: Vec<(&str, String)> = match Self::target(conversation)? {
            Target::Topic { stream, topic } => vec![("op", op.into()), ("type", "stream".into()), ("stream_id", stream.to_string()), ("topic", topic)],
            Target::Direct(ids) => vec![("op", op.into()), ("type", "direct".into()), ("to", json!(ids).to_string())],
        };
        self.inner.api.form(Method::POST, "/typing", &form).await.map(drop)
    }

    async fn set_presence(&self, presence: Presence, status_message: Option<String>) -> Result<()> {
        let status = if presence == Presence::Available { "active" } else { "idle" };
        self.inner.api.form(Method::POST, "/users/me/presence", &[("status", status.into()), ("slim_presence", "true".into())]).await?;
        // The status message (text and an emoji Zulip knows by name), only when it changed.
        if self.inner.status_sent.changed(status_message.as_deref()) {
            let status_message = status_message.filter(|s| !s.trim().is_empty());
            let (emoji, text) = status_message.as_deref().map(trix_core::status::split).unwrap_or_default();
            let known = emoji.as_deref().and_then(|e| self.inner.dir.lock().unwrap().emoji.of(e));
            let mut form = vec![("status_text", text.clone()), ("emoji_name", String::new())];
            match (known, emoji) {
                (Some((code, name)), _) => form = vec![("status_text", text), ("emoji_name", name), ("emoji_code", code), ("reaction_type", "unicode_emoji".into())],
                (None, Some(e)) => form[0].1 = format!("{e} {text}").trim().to_owned(),
                (None, None) => {}
            }
            if let Err(e) = self.inner.api.form(Method::POST, "/users/me/status", &form).await {
                self.inner.status_sent.forget();
                return Err(e);
            }
        }
        Ok(())
    }

    /// A topic muted or not (Zulip has no mentions-only level for a topic: that unmutes it).
    async fn set_notification_level(&self, conversation: &ConversationId, level: &str) -> Result<()> {
        let Target::Topic { stream, topic } = Self::target(conversation)? else { return Err(AdapterError::Unsupported("muting direct messages")) };
        let policy = if level == "mute" { "1" } else { "0" };
        self.inner.api.form(Method::POST, "/user_topics", &[("stream_id", stream.to_string()), ("topic", topic), ("visibility_policy", policy.into())]).await.map(drop)
    }
}

struct ReceiverStream<T>(mpsc::UnboundedReceiver<T>);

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
    fn the_one_time_pad_round_trips() {
        let (url, otp) = sso_start("acme.zulipchat.com", "/accounts/login/social/google");
        assert!(url.starts_with("https://acme.zulipchat.com/accounts/login/social/google?mobile_flow_otp=") && otp.len() == 64);
        // As Zulip encrypts it: each character's code XOR the pad's byte, as two hex digits.
        let key = "abcdefghijklmnopqrstuvwxyz012345";
        let encrypted: String = key.bytes().enumerate().map(|(i, c)| format!("{:02x}", c ^ u8::from_str_radix(&otp[i * 2..i * 2 + 2], 16).unwrap())).collect();
        assert_eq!(otp_decrypt(&encrypted, &otp).as_deref(), Some(key));
    }

    #[test]
    fn ids_and_narrows() {
        assert_eq!(message_id(&MessageId("100/2".into())).unwrap(), 100);
        assert!(message_id(&MessageId("x".into())).is_err());
        assert_eq!(narrow(&Target::Topic { stream: 3, topic: "a".into() }), r#"[{"operand":3,"operator":"stream"},{"operand":"a","operator":"topic"}]"#);
        assert_eq!(presence("idle"), Presence::Away);
    }
}
