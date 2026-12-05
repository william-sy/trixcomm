//! Mattermost as an account. Its teams are teams, their channels channels, direct and group
//! messages chats, replies threads. Sign in with a password (and 2FA code), or a personal access
//! token; single sign-on (in the browser) isn't supported yet.
//!
//! At start the teams, channels and how far each was read come over the REST API, with each
//! channel's latest posts; from then on everything comes live over the WebSocket. After the
//! connection was gone a while, what changed meanwhile is caught up ("posts since").

mod api;
mod convert;
mod emoji;
mod ws;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use futures::stream::{self, BoxStream, StreamExt};
use futures::SinkExt;
use rand::distr::{Alphanumeric, SampleString};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, Notify};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use trix_core::adapter::{AdapterError, CrawlPage, History, Result};
use trix_core::*;

pub use api::{server_info, ServerInfo, MFA};
use api::Api;
use convert::{Channel, Directory, Membership, User};
use ws::Live;

pub const PROTOCOL: &str = "mattermost";
/// Posts loaded per channel at start (more on scrolling up).
const BACKFILL: u32 = 30;
/// Channels loaded at once at start.
const PARALLEL: usize = 6;
/// Someone typing stops showing after this without a new "typing".
const TYPING_FOR: Duration = Duration::from_secs(6);
/// The socket is pinged this often; silent for much longer, it's dead.
const PING_EVERY: Duration = Duration::from_secs(30);
const SILENCE: Duration = Duration::from_secs(100);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Session {
    server: String,
    token: String,
    user_id: String,
    /// A personal access token (made by the user; not revoked at sign-out) rather than a session.
    #[serde(default)]
    personal_token: bool,
}

pub(crate) fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn err(e: impl std::fmt::Display) -> AdapterError {
    AdapterError::Other(e.to_string())
}

/// Signs in with a login (email or username, or the AD/LDAP name) and password; `mfa` is the
/// code from an authenticator app, when the account has 2FA (an `MFA`-marked error asks for it).
pub async fn login_password(server: &str, login: &str, password: &str, mfa: Option<&str>) -> Result<(Arc<MattermostAdapter>, Vec<u8>)> {
    let server = api::normalize(server);
    let http = api::client();
    let mut body = json!({ "login_id": login.trim(), "password": password });
    if let Some(code) = mfa.map(str::trim).filter(|c| !c.is_empty()) {
        body["token"] = json!(code);
    }
    let response = api::check(http.post(format!("{server}/api/v4/users/login")).json(&body).send().await.map_err(api::network)?).await?;
    let token = response.headers().get("token").and_then(|t| t.to_str().ok()).map(ToOwned::to_owned).ok_or_else(|| err("the server sent no session token"))?;
    finish(server, token, false).await
}

/// Single sign-on, as Mattermost's mobile apps do it: the service's page, ending on an
/// `mmauth://callback` address (caught by the window it opened in) with the session's token, or
/// with the token in the window's cookies. The page to open.
pub fn sso_url(server: &str, service: &str) -> String {
    let server = api::normalize(server);
    if service == "saml" {
        format!("{server}/login/sso/saml?action=mobile&redirect_to=mmauth%3A%2F%2Fcallback")
    } else {
        format!("{server}/oauth/{service}/mobile_login?redirect_to=mmauth%3A%2F%2Fcallback")
    }
}

/// The session token in the `mmauth://callback?MMAUTHTOKEN=…` address, when the server put it there.
pub fn sso_token(callback: &str) -> Option<String> {
    let url = reqwest::Url::parse(callback).ok()?;
    let token = url.query_pairs().find(|(k, _)| k == "MMAUTHTOKEN").map(|(_, v)| v.into_owned());
    token
}

/// Finishes single sign-on with the session's token (a session: revoked at sign-out).
pub async fn login_session(server: &str, token: &str) -> Result<(Arc<MattermostAdapter>, Vec<u8>)> {
    finish(api::normalize(server), token.trim().to_owned(), false).await
}

/// Signs in with a personal access token (Profile → Security → Personal access tokens, when the
/// server allows them).
pub async fn login_token(server: &str, token: &str) -> Result<(Arc<MattermostAdapter>, Vec<u8>)> {
    finish(api::normalize(server), token.trim().to_owned(), true).await
}

async fn finish(server: String, token: String, personal_token: bool) -> Result<(Arc<MattermostAdapter>, Vec<u8>)> {
    let api = Api { http: api::client(), server: server.clone(), token: token.clone() };
    let me = api.get("/users/me").await?;
    let (user_id, user) = User::from_json(&me).ok_or_else(|| err("the server didn't say who you are"))?;
    let site = server_info(&server).await.map(|i| i.name).unwrap_or_else(|_| "Mattermost".into());
    let session = Session { server, token, user_id: user_id.clone(), personal_token };
    let blob = serde_json::to_vec(&session).map_err(err)?;
    let account = Account {
        id: AccountId(Alphanumeric.sample_string(&mut rand::rng(), 12)),
        protocol: ProtocolId(PROTOCOL.into()),
        org_name: site,
        user_id: user_id.clone(),
        display_name: user.display(),
        avatar_url: Some(format!("user:{user_id}")),
    };
    Ok((Arc::new(MattermostAdapter::new(account, session)), blob))
}

pub struct MattermostAdapter {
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
    /// Messages for the socket (typing), while it's connected.
    socket: Mutex<Option<mpsc::UnboundedSender<String>>>,
    seq: AtomicU64,
    wake: Notify,
    /// The status message last set from here.
    status_sent: trix_core::status::Sent,
}

/// A page of posts, oldest first, and the oldest's id when there are more before it.
type Page = (Vec<Value>, Option<String>);

#[derive(Default)]
struct State {
    channels: HashMap<String, Channel>,
    members: HashMap<String, Membership>,
    /// The oldest post loaded per channel; Some(None): its start is reached.
    oldest: HashMap<String, Option<String>>,
    /// Posts passed on, with when they were last edited (an edit or deletion shows once).
    seen: HashMap<String, u64>,
    /// Up to when everything is known (milliseconds); 0 before the first sync.
    synced_at: u64,
    /// Who is typing where, until when.
    typing: HashMap<String, Vec<(String, Instant)>>,
    /// The people with a DM: online or not (their status message is in the directory).
    presence: HashMap<String, Presence>,
}

impl MattermostAdapter {
    fn new(account: Account, session: Session) -> Self {
        let api = Api { http: api::client(), server: session.server.clone(), token: session.token.clone() };
        let dir = Directory::new(account.id.clone(), session.user_id.clone());
        let inner = Inner { account: Mutex::new(account), session, api, dir: Mutex::new(dir), state: Mutex::default(), events: Mutex::new(None), socket: Mutex::new(None), seq: AtomicU64::new(1), wake: Notify::new(), status_sent: Default::default() };
        Self { inner: Arc::new(inner), task: Mutex::new(None) }
    }

    pub fn restore(account: Account, blob: &[u8]) -> Result<Arc<Self>> {
        let session: Session = serde_json::from_slice(blob).map_err(err)?;
        Ok(Arc::new(Self::new(account, session)))
    }

    fn channel(conversation: &ConversationId) -> &str {
        &conversation.remote
    }
}

/// A message id may name one of a post's files ("post/1"): the post.
fn post_id(id: &MessageId) -> &str {
    id.0.split('/').next().unwrap_or(&id.0)
}

impl Inner {
    fn emit(&self, event: AdapterEvent) {
        if let Some(tx) = self.events.lock().unwrap().as_ref() {
            let _ = tx.send(event);
        }
    }

    fn me(&self) -> &str {
        &self.session.user_id
    }

    /// Looks up people not known yet (by id, in one request).
    async fn learn_users(&self, ids: &[String]) {
        let missing: Vec<&String> = {
            let dir = self.dir.lock().unwrap();
            ids.iter().filter(|id| !id.is_empty() && !dir.users.contains_key(*id)).collect()
        };
        if missing.is_empty() {
            return;
        }
        if let Ok(Value::Array(users)) = self.api.post("/users/ids", &json!(missing)).await {
            let mut dir = self.dir.lock().unwrap();
            for u in &users {
                if let Some((id, user)) = User::from_json(u) {
                    dir.users.insert(id, user);
                }
            }
        }
    }

    /// Passes posts on (oldest first): new ones as messages, changed ones as edits, deletions
    /// and new reaction counts. Returns the events instead when `collect` (history pages).
    async fn posts(&self, posts: &[Value], collect: bool) -> Vec<AdapterEvent> {
        self.learn_users(&convert::people_in(posts)).await;
        let mut out = vec![];
        for p in posts {
            let Some(id) = p["id"].as_str() else { continue };
            let edited = p["edit_at"].as_u64().unwrap_or(0);
            let deleted = p["delete_at"].as_u64().unwrap_or(0) > 0;
            let before = self.state.lock().unwrap().seen.insert(id.to_owned(), if deleted { u64::MAX } else { edited });
            let dir = self.dir.lock().unwrap();
            // History (scrolling up, the search index) wants whole messages, seen before or not.
            if collect {
                out.extend(dir.post(p));
                continue;
            }
            let events = match before {
                None if deleted => vec![],
                None => dir.post(p),
                Some(u64::MAX) => vec![],
                Some(_) if deleted => dir.post(p),
                Some(was) => {
                    let conversation = dir.id(p["channel_id"].as_str().unwrap_or_default());
                    let mut events = vec![AdapterEvent::ReactionsReplaced { conversation: conversation.clone(), target: MessageId(id.to_owned()), reactions: convert::reaction_counts(p, &dir.me) }];
                    if edited > was {
                        events.push(AdapterEvent::Edited { conversation, target: MessageId(id.to_owned()), sender: p["user_id"].as_str().unwrap_or_default().to_owned(), body: convert::edited_body(p), at: edited });
                    }
                    events
                }
            };
            drop(dir);
            for e in events {
                self.emit(e);
            }
        }
        out
    }

    /// A page of a channel's posts: the latest, or those before a post.
    async fn page(&self, channel: &str, before: Option<&str>, limit: u32) -> Result<Page> {
        let mut path = format!("/channels/{channel}/posts?per_page={limit}");
        if let Some(before) = before {
            path.push_str(&format!("&before={before}"));
        }
        let page = self.api.get(&path).await?;
        let posts = convert::ordered(&page);
        // Fewer than asked: the start of the channel.
        let oldest = (posts.len() as u32 >= limit).then(|| posts.first().and_then(|p| p["id"].as_str()).map(ToOwned::to_owned)).flatten();
        Ok((posts, oldest))
    }

    /// Lists teams and channels (again), and brings each channel up to date.
    async fn sync(self: &Arc<Self>) -> Result<()> {
        let started = now();
        let me = self.me().to_owned();
        let teams = self.api.get("/users/me/teams").await?;
        let teams: Vec<Value> = teams.as_array().cloned().unwrap_or_default();
        // All channels in one go (Mattermost 6.1+), or team by team.
        let channels: Vec<Value> = match self.api.get("/users/me/channels").await {
            Ok(Value::Array(all)) => all,
            _ => {
                let mut all = vec![];
                for t in &teams {
                    if let Some(tid) = t["id"].as_str() {
                        all.extend(self.api.get(&format!("/users/me/teams/{tid}/channels")).await?.as_array().cloned().unwrap_or_default());
                    }
                }
                all
            }
        };
        let mut members: HashMap<String, Membership> = HashMap::new();
        let mut page = 0;
        loop {
            match self.api.get(&format!("/users/me/channel_members?page={page}&per_page=200")).await {
                Ok(Value::Array(list)) => {
                    let full = list.len() == 200;
                    members.extend(list.iter().filter_map(Membership::from_json));
                    if !full {
                        break;
                    }
                    page += 1;
                }
                _ => {
                    for t in &teams {
                        if let Some(tid) = t["id"].as_str() {
                            if let Ok(Value::Array(list)) = self.api.get(&format!("/users/me/teams/{tid}/channels/members")).await {
                                members.extend(list.iter().filter_map(Membership::from_json));
                            }
                        }
                    }
                    break;
                }
            }
        }
        let favourites: HashSet<String> = match self.api.get("/users/me/preferences/favorite_channel").await {
            Ok(Value::Array(prefs)) => prefs.iter().filter(|p| p["value"] == "true").filter_map(|p| p["name"].as_str().map(ToOwned::to_owned)).collect(),
            _ => HashSet::new(),
        };
        let mut seen_ids = HashSet::new();
        let channels: Vec<Channel> = channels.iter().filter_map(Channel::from_json).filter(|c| seen_ids.insert(c.id.clone())).collect();
        let partners: Vec<String> = channels.iter().filter_map(|c| c.dm_partner(&me)).collect();
        let mut wanted = partners.clone();
        wanted.push(me.clone());
        self.learn_users(&wanted).await;

        // Teams and conversations, and those gone since the last time.
        let (gone, events) = {
            let mut dir = self.dir.lock().unwrap();
            dir.teams = teams.iter().filter_map(|t| Some((t["id"].as_str()?.to_owned(), t["display_name"].as_str().unwrap_or_default().to_owned()))).collect();
            dir.favourites = favourites;
            let mut events = vec![];
            for t in &teams {
                let tid = t["id"].as_str().unwrap_or_default();
                let children = channels.iter().filter(|c| c.team_id == tid && (c.kind == "O" || c.kind == "P")).map(|c| c.id.clone()).collect();
                events.extend(dir.team(t, children).map(AdapterEvent::TeamUpserted));
            }
            for c in &channels {
                events.push(AdapterEvent::ConversationUpserted(dir.conversation(c, members.get(&c.id))));
            }
            let state = self.state.lock().unwrap();
            let gone: Vec<String> = state.channels.keys().filter(|id| !seen_ids.contains(*id)).cloned().collect();
            (gone, events)
        };
        for e in events {
            self.emit(e);
        }
        let account = self.dir.lock().unwrap().account.clone();
        for id in &gone {
            self.emit(AdapterEvent::ConversationRemoved(ConversationId { account: account.clone(), remote: id.clone() }));
        }

        // Posts: the latest page of channels not loaded yet, what changed since for the rest.
        let (fresh, changed, synced_at) = {
            let mut state = self.state.lock().unwrap();
            for id in &gone {
                state.channels.remove(id);
                state.members.remove(id);
                state.oldest.remove(id);
            }
            let synced_at = state.synced_at;
            let fresh: Vec<String> = channels.iter().filter(|c| !state.oldest.contains_key(&c.id)).map(|c| c.id.clone()).collect();
            let changed: Vec<String> = channels.iter().filter(|c| state.oldest.contains_key(&c.id) && c.last_post_at >= synced_at).map(|c| c.id.clone()).collect();
            (fresh, changed, synced_at)
        };
        let pages: Vec<(String, Result<Page>)> = stream::iter(fresh)
            .map(|id| {
                let this = self.clone();
                async move {
                    let page = this.page(&id, None, BACKFILL).await;
                    (id, page)
                }
            })
            .buffer_unordered(PARALLEL)
            .collect()
            .await;
        for (id, page) in pages {
            if let Ok((posts, oldest)) = page {
                self.state.lock().unwrap().oldest.insert(id, oldest);
                self.posts(&posts, false).await;
            }
        }
        for id in changed {
            // A minute's margin: clocks differ a little.
            if let Ok(page) = self.api.get(&format!("/channels/{id}/posts?since={}", synced_at.saturating_sub(60_000))).await {
                self.posts(&convert::ordered(&page), false).await;
            }
        }

        // How far each channel was read (here or elsewhere).
        let first = synced_at == 0;
        let reads: Vec<(String, u64)> = {
            let mut state = self.state.lock().unwrap();
            let reads = members.iter().filter(|(id, m)| seen_ids.contains(*id) && state.members.get(*id).map(|old| old.last_viewed_at) != Some(m.last_viewed_at)).map(|(id, m)| (id.clone(), m.last_viewed_at)).collect();
            state.channels = channels.iter().map(|c| (c.id.clone(), c.clone())).collect();
            state.members = members;
            state.synced_at = started;
            reads
        };
        for (id, at) in reads {
            self.emit(AdapterEvent::OwnReadReceipt { conversation: ConversationId { account: account.clone(), remote: id }, thread_root: None, pos: at, at: if first { 0 } else { now() }, all_threads: true });
        }

        // The people we have DMs with: online or not.
        if !partners.is_empty() {
            if let Ok(Value::Array(statuses)) = self.api.post("/users/status/ids", &json!(partners)).await {
                for s in statuses {
                    if let (Some(user), Some(status)) = (s["user_id"].as_str(), s["status"].as_str()) {
                        self.presence_changed(user, Some(presence(status)));
                    }
                }
            }
        }
        Ok(())
    }

    /// Keeps the account up to date: syncs, then follows the socket; reconnects (catching up)
    /// with growing pauses when the connection goes.
    async fn run(self: Arc<Self>, tx: mpsc::UnboundedSender<AdapterEvent>) {
        let mut up = None;
        let mut wait = Duration::from_secs(2);
        loop {
            let reason = match self.sync().await {
                Err(e) => e.to_string(),
                Ok(()) => match ws::connect(&self.api).await {
                    Err(e) => e.to_string(),
                    Ok(socket) => {
                        if up.replace(true) != Some(true) {
                            let _ = tx.send(AdapterEvent::Connected);
                        }
                        wait = Duration::from_secs(2);
                        let reason = self.listen(socket).await;
                        // Woken (the computer slept): straight back, no "connection lost".
                        if reason.is_empty() {
                            continue;
                        }
                        reason
                    }
                },
            };
            if tx.is_closed() {
                return;
            }
            if up.replace(false) != Some(false) {
                log::warn!("mattermost: {reason}");
                let _ = tx.send(AdapterEvent::ConnectionLost { reason });
            }
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = self.wake.notified() => {}
            }
            wait = (wait * 2).min(Duration::from_secs(60));
        }
    }

    /// Follows the socket until it closes; why (empty: woken, to reconnect right away).
    async fn listen(self: &Arc<Self>, mut socket: ws::Socket) -> String {
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
        *self.socket.lock().unwrap() = Some(out_tx);
        let mut ping = tokio::time::interval(PING_EVERY);
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        let mut heard = Instant::now();
        let reason = loop {
            tokio::select! {
                message = socket.next() => match message {
                    Some(Ok(WsMessage::Text(text))) => {
                        heard = Instant::now();
                        for live in ws::parse(text.as_str(), self.me(), now()) {
                            self.live(live).await;
                        }
                    }
                    Some(Ok(WsMessage::Close(_))) | None => break "the server closed the live connection".to_owned(),
                    Some(Ok(_)) => heard = Instant::now(),
                    Some(Err(e)) => break e.to_string(),
                },
                out = out_rx.recv() => if let Some(out) = out {
                    if socket.send(out.into()).await.is_err() {
                        break "the live connection broke".to_owned();
                    }
                },
                _ = ping.tick() => {
                    if heard.elapsed() > SILENCE {
                        break "no answer on the live connection".to_owned();
                    }
                    let _ = socket.send(WsMessage::Ping(Vec::new().into())).await;
                }
                _ = tick.tick() => self.expire_typing(),
                _ = self.wake.notified() => break String::new(),
            }
        };
        *self.socket.lock().unwrap() = None;
        let _ = socket.close(None).await;
        reason
    }

    async fn live(self: &Arc<Self>, live: Live) {
        match live {
            Live::Posted(p) | Live::Edited(p) | Live::Deleted(p) => {
                let channel = p["channel_id"].as_str().unwrap_or_default().to_owned();
                if !self.state.lock().unwrap().channels.contains_key(&channel) {
                    // A new chat (someone wrote to us first): list the channels again.
                    let _ = self.sync().await;
                }
                if let Some(user) = p["user_id"].as_str() {
                    self.typing_stopped(&channel, user);
                }
                self.posts(&[p], false).await;
            }
            Live::ReactionAdded { channel, reaction } => {
                if let Some(user) = reaction["user_id"].as_str() {
                    self.learn_users(&[user.to_owned()]).await;
                }
                let event = self.dir.lock().unwrap().reaction(&channel, &reaction);
                if let Some(e) = event {
                    self.emit(e);
                }
            }
            Live::ReactionRemoved { channel, reaction } => {
                if let (Some(post), Some(user), Some(name)) = (reaction["post_id"].as_str(), reaction["user_id"].as_str(), reaction["emoji_name"].as_str()) {
                    let conversation = self.dir.lock().unwrap().id(&channel);
                    self.emit(AdapterEvent::MessageRedacted { conversation, id: MessageId(convert::reaction_id(post, user, name)) });
                }
            }
            Live::Typing { channel, user } => {
                self.learn_users(std::slice::from_ref(&user)).await;
                {
                    let mut state = self.state.lock().unwrap();
                    let list = state.typing.entry(channel.clone()).or_default();
                    list.retain(|(u, _)| *u != user);
                    list.push((user, Instant::now() + TYPING_FOR));
                }
                self.emit_typing(&channel);
            }
            Live::Viewed { channel, at } => {
                let conversation = self.dir.lock().unwrap().id(&channel);
                if let Some(m) = self.state.lock().unwrap().members.get_mut(&channel) {
                    m.last_viewed_at = at;
                }
                self.emit(AdapterEvent::OwnReadReceipt { conversation, thread_root: None, pos: at, at: now(), all_threads: true });
            }
            Live::Status { user, status } => self.presence_changed(&user, Some(presence(&status))),
            Live::ChannelsChanged => {
                let _ = self.sync().await;
            }
            Live::Removed { channel } => {
                self.state.lock().unwrap().channels.remove(&channel);
                let conversation = self.dir.lock().unwrap().id(&channel);
                self.emit(AdapterEvent::ConversationRemoved(conversation));
            }
            Live::UserUpdated(u) => {
                if let Some((id, user)) = User::from_json(&u) {
                    let status_changed = self.dir.lock().unwrap().users.insert(id.clone(), user.clone()).is_none_or(|old| old.status != user.status);
                    if status_changed {
                        self.presence_changed(&id, None);
                    }
                    // Their DM is named after them.
                    let dm = {
                        let state = self.state.lock().unwrap();
                        state.channels.values().find(|c| c.dm_partner(self.me()).as_deref() == Some(id.as_str())).cloned().map(|c| (state.members.get(&c.id).cloned(), c))
                    };
                    if let Some((membership, c)) = dm {
                        let conversation = self.dir.lock().unwrap().conversation(&c, membership.as_ref());
                        self.emit(AdapterEvent::ConversationUpserted(conversation));
                    }
                }
            }
        }
    }

    /// Someone's presence (or, with None, their status message) changed: passed on with both.
    fn presence_changed(&self, user: &str, presence: Option<Presence>) {
        let presence = {
            let mut state = self.state.lock().unwrap();
            match presence {
                Some(p) => {
                    state.presence.insert(user.to_owned(), p);
                    p
                }
                // Only for the people whose presence we follow (the ones with a DM).
                None => match state.presence.get(user) {
                    Some(p) => *p,
                    None => return,
                },
            }
        };
        let status = self.dir.lock().unwrap().users.get(user).and_then(|u| u.status.clone());
        self.emit(AdapterEvent::PresenceChanged { user_id: user.to_owned(), presence, status });
    }

    fn typing_stopped(&self, channel: &str, user: &str) {
        let changed = {
            let mut state = self.state.lock().unwrap();
            let list = state.typing.entry(channel.to_owned()).or_default();
            let before = list.len();
            list.retain(|(u, _)| u != user);
            list.len() != before
        };
        if changed {
            self.emit_typing(channel);
        }
    }

    fn expire_typing(&self) {
        let expired: Vec<String> = {
            let mut state = self.state.lock().unwrap();
            let now = Instant::now();
            let mut expired = vec![];
            for (channel, list) in state.typing.iter_mut() {
                let before = list.len();
                list.retain(|(_, until)| *until > now);
                if list.len() != before {
                    expired.push(channel.clone());
                }
            }
            expired
        };
        for channel in expired {
            self.emit_typing(&channel);
        }
    }

    fn emit_typing(&self, channel: &str) {
        let users: Vec<String> = self.state.lock().unwrap().typing.get(channel).map(|l| l.iter().map(|(u, _)| u.clone()).collect()).unwrap_or_default();
        let dir = self.dir.lock().unwrap();
        let names = users.iter().map(|u| dir.name_of(u)).collect();
        let conversation = dir.id(channel);
        drop(dir);
        self.emit(AdapterEvent::Typing { conversation, names });
    }

    /// Uploads a file to a channel; its id, to attach to a post.
    async fn upload(&self, channel: &str, name: &str, mime: Option<&str>, data: Vec<u8>) -> Result<String> {
        let part = reqwest::multipart::Part::bytes(data).file_name(name.to_owned());
        let part = match mime {
            Some(m) => part.mime_str(m).map_err(err)?,
            None => part,
        };
        let form = reqwest::multipart::Form::new().text("channel_id", channel.to_owned()).part("files", part);
        let answer = self.api.json(self.api.request(Method::POST, "/files").timeout(Duration::from_secs(600)).multipart(form)).await?;
        answer["file_infos"][0]["id"].as_str().map(ToOwned::to_owned).ok_or_else(|| err("the server didn't take the file"))
    }

    /// Creates a post and shows it at once (the socket's copy is then recognised).
    async fn create_post(&self, body: Value) -> Result<MessageId> {
        let post = self.api.post("/posts", &body).await?;
        let id = post["id"].as_str().ok_or_else(|| err("the server sent no post id"))?.to_owned();
        self.posts(&[post], false).await;
        Ok(MessageId(id))
    }
}

impl Inner {
    /// Mentions picked in the composer come as `[Name](https://matrix.to/#/<id>)`: Mattermost's
    /// "@username" instead.
    fn mentions(&self, text: &str) -> String {
        let dir = self.dir.lock().unwrap();
        convert::rewrite_mentions(text, |id| dir.users.get(id).map(|u| format!("@{}", u.username)))
    }

    /// The team a channel is in (for commands and new channels).
    fn team_of(&self, channel: &str) -> Option<String> {
        let state = self.state.lock().unwrap();
        let team = state.channels.get(channel).map(|c| c.team_id.clone()).filter(|t| !t.is_empty());
        // A direct message has no team: the first one we're in.
        team.or_else(|| state.channels.values().map(|c| c.team_id.clone()).find(|t| !t.is_empty()))
    }
}

fn presence(status: &str) -> Presence {
    match status {
        "online" => Presence::Available,
        "away" => Presence::Away,
        "dnd" => Presence::Busy,
        _ => Presence::Offline,
    }
}

#[async_trait]
impl ProtocolAdapter for MattermostAdapter {
    fn account(&self) -> Account {
        self.inner.account.lock().unwrap().clone()
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities { e2ee: false, threads: true, reactions: true, edits: true, read_receipts: false, synced_marked_unread: false, teams: true, presence: true, typing: true, calls: false }
    }

    async fn refresh_profile(&self) -> Result<Account> {
        let me = self.inner.api.get("/users/me").await?;
        if let Some((id, user)) = User::from_json(&me) {
            let mut account = self.inner.account.lock().unwrap();
            account.display_name = user.display();
            // Their picture's version: a new one isn't hidden behind the cached old one.
            account.avatar_url = Some(format!("user:{id}?{}", me["last_picture_update"].as_u64().unwrap_or(0)));
            self.inner.dir.lock().unwrap().users.insert(id, user);
        }
        Ok(self.account())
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
        *self.inner.socket.lock().unwrap() = None;
        Ok(())
    }

    /// A session made by signing in ends with it; a personal access token stays (its owner
    /// manages it in Mattermost).
    async fn logout(&self) -> Result<()> {
        if !self.inner.session.personal_token {
            let _ = self.inner.api.post("/users/logout", &Value::Null).await;
        }
        Ok(())
    }

    async fn send(&self, conversation: &ConversationId, message: Outgoing) -> Result<MessageId> {
        let text = self.inner.mentions(&message.text);
        let text = if message.emote { format!("*{text}*") } else { text };
        let mut body = json!({ "channel_id": Self::channel(conversation), "message": text });
        if let Some(root) = &message.thread_root {
            body["root_id"] = json!(post_id(root));
        }
        self.inner.create_post(body).await
    }

    async fn edit(&self, _conversation: &ConversationId, target: &MessageId, text: &str) -> Result<()> {
        self.inner.api.put(&format!("/posts/{}/patch", post_id(target)), &json!({ "message": self.inner.mentions(text) })).await.map(drop)
    }

    /// Deletes a post, or takes back a reaction (its id names the post, person and emoji).
    async fn redact(&self, _conversation: &ConversationId, id: &MessageId) -> Result<()> {
        let parts: Vec<&str> = id.0.splitn(3, ':').collect();
        if let [post, user, name] = parts[..] {
            return self.inner.api.delete(&format!("/users/{user}/posts/{post}/reactions/{name}")).await.map(drop);
        }
        self.inner.api.delete(&format!("/posts/{}", post_id(id))).await.map(drop)
    }

    async fn react(&self, _conversation: &ConversationId, target: &MessageId, key: &str) -> Result<()> {
        let name = emoji::name(key).map(ToOwned::to_owned).unwrap_or_else(|| key.trim_matches(':').to_owned());
        self.inner.api.post("/reactions", &json!({ "user_id": self.inner.me(), "post_id": post_id(target), "emoji_name": name })).await.map(drop)
    }

    /// Mattermost keeps how far a channel was read per person, not per message: viewing the
    /// channel marks all of it read.
    async fn send_read_receipt(&self, conversation: &ConversationId, _thread_root: Option<&MessageId>, _up_to: &MessageId) -> Result<()> {
        self.inner.api.post("/channels/members/me/view", &json!({ "channel_id": Self::channel(conversation), "prev_channel_id": "" })).await.map(drop)
    }

    async fn load_older(&self, conversation: &ConversationId, limit: u32) -> Result<History> {
        let channel = Self::channel(conversation);
        let before = match self.inner.state.lock().unwrap().oldest.get(channel).cloned() {
            Some(None) => return Ok(History { events: vec![], has_more: false }),
            Some(Some(id)) => Some(id),
            None => None,
        };
        let (posts, oldest) = self.inner.page(channel, before.as_deref(), limit.max(1)).await?;
        self.inner.state.lock().unwrap().oldest.insert(channel.to_owned(), oldest.clone());
        let events = self.inner.posts(&posts, true).await;
        Ok(History { events, has_more: oldest.is_some() })
    }

    async fn load_thread(&self, _conversation: &ConversationId, root: &MessageId) -> Result<History> {
        let thread = self.inner.api.get(&format!("/posts/{}/thread", post_id(root))).await?;
        let mut posts: Vec<Value> = thread["posts"].as_object().map(|m| m.values().cloned().collect()).unwrap_or_default();
        posts.sort_by_key(|p| p["create_at"].as_u64().unwrap_or(0));
        let events = self.inner.posts(&posts, true).await;
        Ok(History { events, has_more: false })
    }

    async fn pinned(&self, conversation: &ConversationId) -> Result<Vec<Message>> {
        let page = self.inner.api.get(&format!("/channels/{}/pinned", Self::channel(conversation))).await?;
        let posts = convert::ordered(&page);
        self.inner.learn_users(&convert::people_in(&posts)).await;
        let dir = self.inner.dir.lock().unwrap();
        Ok(posts.iter().flat_map(|p| dir.post(p)).filter_map(|e| if let AdapterEvent::Message(m) = e { Some(m) } else { None }).collect())
    }

    async fn set_pinned(&self, _conversation: &ConversationId, message: &MessageId, pinned: bool) -> Result<()> {
        let action = if pinned { "pin" } else { "unpin" };
        self.inner.api.post(&format!("/posts/{}/{action}", post_id(message)), &Value::Null).await.map(drop)
    }

    async fn send_file(&self, conversation: &ConversationId, name: &str, mime: Option<&str>, data: Vec<u8>, caption: Option<&str>) -> Result<()> {
        self.send_file_related(conversation, None, None, name, mime, data, caption, None).await
    }

    async fn send_file_related(&self, conversation: &ConversationId, thread_root: Option<&MessageId>, _reply_to: Option<&MessageId>, name: &str, mime: Option<&str>, data: Vec<u8>, caption: Option<&str>, _thumb: Option<VideoThumb>) -> Result<()> {
        let channel = Self::channel(conversation);
        let file = self.inner.upload(channel, name, mime, data).await?;
        let mut body = json!({ "channel_id": channel, "message": caption.unwrap_or_default(), "file_ids": [file] });
        if let Some(root) = thread_root {
            body["root_id"] = json!(post_id(root));
        }
        self.inner.create_post(body).await.map(drop)
    }

    /// The server's own (custom) emoji, as a pack: shown for ":name:" in messages and reactions,
    /// and offered in the emoji pickers.
    async fn image_packs(&self, _conversation: Option<&ConversationId>) -> Result<Vec<ImagePack>> {
        let mut images = vec![];
        for page in 0..10 {
            let list = self.inner.api.get(&format!("/emoji?page={page}&per_page=200&sort=name")).await?;
            let list = list.as_array().cloned().unwrap_or_default();
            images.extend(list.iter().filter_map(|e| Some(PackImage { shortcode: e["name"].as_str()?.to_owned(), url: format!("emoji:{}", e["id"].as_str()?), body: None, emoticon: true, sticker: false })));
            if list.len() < 200 {
                break;
            }
        }
        Ok(if images.is_empty() { vec![] } else { vec![ImagePack { name: self.account().org_name, images }] })
    }

    /// "file:<id>" (a thumbnail or preview when asked for a small one), "user:<id>" (a picture),
    /// "team:<id>" (a team's icon), "emoji:<id>" (a custom emoji).
    async fn fetch_media(&self, media: &str, thumbnail: Option<(u32, u32)>) -> Result<Vec<u8>> {
        let id = |rest: &str| rest.split('?').next().unwrap_or_default().to_owned();
        let ok = |id: &str| !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric());
        let path = if let Some(rest) = media.strip_prefix("file:") {
            let file = id(rest);
            match thumbnail {
                Some((w, _)) if w <= 400 => format!("/files/{file}/thumbnail"),
                Some(_) => format!("/files/{file}/preview"),
                None => format!("/files/{file}"),
            }
        } else if let Some(rest) = media.strip_prefix("user:") {
            format!("/users/{}/image", id(rest))
        } else if let Some(rest) = media.strip_prefix("team:") {
            format!("/teams/{}/image", id(rest))
        } else if let Some(rest) = media.strip_prefix("emoji:") {
            format!("/emoji/{}/image", id(rest))
        } else {
            return Err(err("not a Mattermost picture or file"));
        };
        let target = path.split('/').nth(2).unwrap_or_default();
        if !ok(target) {
            return Err(err("not a Mattermost id"));
        }
        match self.inner.api.bytes(&path).await {
            // No thumbnail (not an image): the file itself.
            Err(_) if thumbnail.is_some() && media.starts_with("file:") => self.inner.api.bytes(&format!("/files/{target}")).await,
            other => other,
        }
    }

    async fn members(&self, conversation: &ConversationId) -> Result<Vec<Member>> {
        let users = self.inner.api.get(&format!("/users?in_channel={}&per_page=200&active=true", Self::channel(conversation))).await?;
        let mut dir = self.inner.dir.lock().unwrap();
        Ok(users
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(User::from_json)
            .map(|(id, user)| {
                let member = Member { user_id: id.clone(), name: user.display(), avatar: Some(format!("user:{id}")) };
                dir.users.insert(id, user);
                member
            })
            .collect())
    }

    async fn profile(&self, user_id: &str) -> Result<Profile> {
        let u = self.inner.api.get(&format!("/users/{user_id}")).await?;
        let (id, user) = User::from_json(&u).ok_or_else(|| err("no such user"))?;
        // One lock at a time (syncing takes the directory, then the state).
        let dms: Vec<String> = self.inner.state.lock().unwrap().channels.values().filter(|c| c.dm_partner(self.inner.me()).as_deref() == Some(id.as_str())).map(|c| c.id.clone()).collect();
        let shared = {
            let dir = self.inner.dir.lock().unwrap();
            dms.iter().map(|c| dir.id(c).key()).collect()
        };
        let name = user.display();
        self.inner.dir.lock().unwrap().users.insert(id.clone(), user);
        Ok(Profile { user_id: id.clone(), name, avatar: Some(format!("user:{id}")), verified: None, shared, ignored: false, absence: None, radio: None })
    }

    async fn search_users(&self, term: &str) -> Result<Vec<Member>> {
        let users = self.inner.api.post("/users/search", &json!({ "term": term.trim(), "limit": 50, "allow_inactive": false })).await?;
        Ok(users.as_array().into_iter().flatten().filter_map(User::from_json).filter(|(id, _)| id != self.inner.me()).map(|(id, user)| Member { user_id: id.clone(), name: user.display(), avatar: Some(format!("user:{id}")) }).collect())
    }

    /// A direct message with one person, a group message with more (up to 7 others).
    async fn create_chat(&self, users: &[String], _name: Option<&str>) -> Result<CommandOutput> {
        let me = self.inner.me().to_owned();
        let channel = match users {
            [] => return Err(err("pick someone to write to")),
            [one] => self.inner.api.post("/channels/direct", &json!([me, one])).await?,
            more => {
                let mut ids: Vec<&String> = more.iter().collect();
                ids.push(&me);
                self.inner.api.post("/channels/group", &json!(ids)).await?
            }
        };
        let id = channel["id"].as_str().ok_or_else(|| err("the server made no chat"))?.to_owned();
        self.inner.sync().await?;
        let key = self.inner.dir.lock().unwrap().id(&id).key();
        Ok(CommandOutput { message: String::new(), open: Some(key), text: None })
    }

    async fn leave(&self, conversation: &ConversationId) -> Result<()> {
        self.inner.api.delete(&format!("/channels/{}/members/{}", Self::channel(conversation), self.inner.me())).await.map(drop)
    }

    /// A slash command for the server ("/away", an integration's "/jira …"); its answer.
    async fn command(&self, conversation: &ConversationId, name: &str, args: &str) -> Result<CommandOutput> {
        let channel = Self::channel(conversation);
        let mut body = json!({ "channel_id": channel, "command": format!("/{name} {args}").trim_end() });
        if let Some(team) = self.inner.team_of(channel) {
            body["team_id"] = json!(team);
        }
        let answer = self.inner.api.post("/commands/execute", &body).await?;
        let text = answer["text"].as_str().or(answer["message"].as_str()).unwrap_or_default().to_owned();
        Ok(CommandOutput { message: text, open: None, text: None })
    }

    /// A team's open channels, joined or not (Browse in the team's menu).
    async fn space_rooms(&self, space: &str) -> Result<Vec<DirectoryRoom>> {
        let channels = self.inner.api.get(&format!("/teams/{space}/channels?per_page=200")).await?;
        // One lock at a time (syncing takes the directory, then the state).
        let mine: HashSet<String> = self.inner.state.lock().unwrap().channels.keys().cloned().collect();
        let dir = self.inner.dir.lock().unwrap();
        let mut rooms: Vec<DirectoryRoom> = channels
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|c| {
                let id = c["id"].as_str()?.to_owned();
                Some(DirectoryRoom {
                    joined: mine.contains(&id).then(|| dir.id(&id).key()),
                    name: c["display_name"].as_str().unwrap_or_default().to_owned(),
                    topic: c["purpose"].as_str().or(c["header"].as_str()).filter(|t| !t.is_empty()).map(ToOwned::to_owned),
                    alias: None,
                    members: 0,
                    avatar: None,
                    is_space: false,
                    join_rule: Some("public".into()),
                    id,
                })
            })
            .collect();
        rooms.sort_by_key(|r| r.name.to_lowercase());
        Ok(rooms)
    }

    async fn join_room(&self, address: &str, _via: Option<&str>) -> Result<CommandOutput> {
        let me = self.inner.me().to_owned();
        self.inner.api.post(&format!("/channels/{address}/members"), &json!({ "user_id": me })).await?;
        self.inner.sync().await?;
        let key = self.inner.dir.lock().unwrap().id(address).key();
        Ok(CommandOutput { message: String::new(), open: Some(key), text: None })
    }

    /// A new channel in a team (open, or private when not public).
    async fn create_room(&self, room: &NewRoom) -> Result<CommandOutput> {
        let team = room.team.clone().ok_or_else(|| err("a new channel goes in a team: start it from the team's menu"))?;
        let display = room.name.trim();
        if display.is_empty() || display.chars().count() > 64 {
            return Err(err("a channel's name is 1 to 64 characters"));
        }
        let slug = convert::slug(display);
        let body = json!({ "team_id": team, "name": slug, "display_name": display, "purpose": room.topic.clone().unwrap_or_default(), "type": if room.public { "O" } else { "P" } });
        let channel = self.inner.api.post("/channels", &body).await?;
        let id = channel["id"].as_str().ok_or_else(|| err("the server made no channel"))?.to_owned();
        for user in &room.invite {
            let _ = self.inner.api.post(&format!("/channels/{id}/members"), &json!({ "user_id": user })).await;
        }
        self.inner.sync().await?;
        let key = self.inner.dir.lock().unwrap().id(&id).key();
        Ok(CommandOutput { message: String::new(), open: Some(key), text: None })
    }

    /// Older posts for the search index, page by page (doesn't touch what's on screen).
    async fn crawl(&self, conversation: &ConversationId, from: Option<String>, limit: u32) -> Result<Option<CrawlPage>> {
        let (posts, oldest) = self.inner.page(Self::channel(conversation), from.as_deref(), limit.clamp(1, 200)).await?;
        self.inner.learn_users(&convert::people_in(&posts)).await;
        let dir = self.inner.dir.lock().unwrap();
        let events = posts.iter().flat_map(|p| dir.post(p)).collect();
        Ok(Some(CrawlPage { events, next: oldest }))
    }

    /// The channel's threads: those you follow (Mattermost's "collapsed reply threads"), newest
    /// first; without that feature on the server, the threads among the posts loaded here.
    async fn threads(&self, conversation: &ConversationId, mine: bool) -> Result<Vec<ThreadInfo>> {
        let channel = Self::channel(conversation).to_owned();
        let me = self.inner.me().to_owned();
        let team = self.inner.team_of(&channel).unwrap_or_default();
        let followed = self.inner.api.get(&format!("/users/{me}/teams/{team}/threads?per_page=100&extended=false")).await.ok();
        let list: Vec<Value> = followed.as_ref().and_then(|f| f["threads"].as_array()).cloned().unwrap_or_default();
        let dir = self.inner.dir.lock().unwrap();
        let mut threads: Vec<ThreadInfo> = list
            .iter()
            .filter(|t| t["post"]["channel_id"].as_str() == Some(channel.as_str()))
            .filter_map(|t| {
                let post = &t["post"];
                let author = post["user_id"].as_str().unwrap_or_default();
                Some(ThreadInfo {
                    root: post["id"].as_str()?.to_owned(),
                    sender_name: dir.name_of(author),
                    sender_avatar: Some(format!("user:{author}")),
                    preview: post["message"].as_str().unwrap_or_default().chars().take(140).collect(),
                    sent_at: post["create_at"].as_u64().unwrap_or(0),
                    replies: t["reply_count"].as_u64().unwrap_or(0) as u32,
                    latest_name: None,
                    latest_at: t["last_reply_at"].as_u64(),
                    mine: author == me || t["participants"].as_array().is_some_and(|p| p.iter().any(|x| x["id"].as_str() == Some(me.as_str()) || x.as_str() == Some(me.as_str()))),
                })
            })
            .filter(|t| !mine || t.mine)
            .collect();
        threads.sort_by_key(|t| std::cmp::Reverse(t.latest_at.unwrap_or(t.sent_at)));
        Ok(threads)
    }

    async fn set_typing(&self, conversation: &ConversationId, typing: bool) -> Result<()> {
        if typing {
            if let Some(socket) = self.inner.socket.lock().unwrap().as_ref() {
                let seq = self.inner.seq.fetch_add(1, Ordering::Relaxed) + 1;
                let _ = socket.send(ws::typing(seq, Self::channel(conversation), None));
            }
        }
        Ok(())
    }

    async fn set_presence(&self, presence: Presence, status_message: Option<String>) -> Result<()> {
        let status = match presence {
            Presence::Available => "online",
            Presence::Away => "away",
            Presence::Busy => "dnd",
            Presence::Offline => "offline",
        };
        self.inner.api.put("/users/me/status", &json!({ "user_id": self.inner.me(), "status": status })).await?;
        // The custom status (emoji name and text), only when it changed.
        if self.inner.status_sent.changed(status_message.as_deref()) {
            let status_message = status_message.filter(|s| !s.trim().is_empty());
            let sent = match status_message.as_deref().map(trix_core::status::split) {
                Some((emoji, text)) => {
                    // An emoji Mattermost has no name for stays in the text; without one, its default.
                    let (name, text) = match emoji.as_deref() {
                        Some(e) => match emoji::name(e) {
                            Some(name) => (name.to_owned(), text),
                            None => ("speech_balloon".to_owned(), format!("{e} {text}").trim().to_owned()),
                        },
                        None => ("speech_balloon".to_owned(), text),
                    };
                    self.inner.api.put("/users/me/status/custom", &json!({ "emoji": name, "text": text })).await
                }
                None => self.inner.api.delete("/users/me/status/custom").await,
            };
            if let Err(e) = sent {
                self.inner.status_sent.forget();
                return Err(e);
            }
        }
        Ok(())
    }

    async fn set_favourite(&self, conversation: &ConversationId, value: bool) -> Result<()> {
        let me = self.inner.me();
        let pref = json!([{ "user_id": me, "category": "favorite_channel", "name": Self::channel(conversation), "value": value.to_string() }]);
        self.inner.api.put(&format!("/users/{me}/preferences"), &pref).await?;
        let mut dir = self.inner.dir.lock().unwrap();
        if value {
            dir.favourites.insert(conversation.remote.clone());
        } else {
            dir.favourites.remove(&conversation.remote);
        }
        Ok(())
    }

    /// "all", "mentions" (notifications only for mentions) or "mute" (unread only for mentions).
    async fn set_notification_level(&self, conversation: &ConversationId, level: &str) -> Result<()> {
        let me = self.inner.me();
        let props = match level {
            "mute" => json!({ "mark_unread": "mention", "desktop": "default" }),
            "mentions" => json!({ "mark_unread": "all", "desktop": "mention" }),
            _ => json!({ "mark_unread": "all", "desktop": "default" }),
        };
        let mut props = props;
        props["channel_id"] = json!(Self::channel(conversation));
        props["user_id"] = json!(me);
        self.inner.api.put(&format!("/channels/{}/members/{me}/notify_props", Self::channel(conversation)), &props).await.map(drop)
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
    fn single_sign_on_addresses() {
        assert_eq!(sso_url("chat.acme.org", "gitlab"), "https://chat.acme.org/oauth/gitlab/mobile_login?redirect_to=mmauth%3A%2F%2Fcallback");
        assert!(sso_url("chat.acme.org", "saml").contains("/login/sso/saml?action=mobile"));
        assert_eq!(sso_token("mmauth://callback?MMAUTHTOKEN=abc&MMCSRF=x").as_deref(), Some("abc"));
        assert_eq!(sso_token("mmauth://callback"), None);
    }

    #[test]
    fn sessions_and_ids() {
        let s = Session { server: "https://chat.acme.org".into(), token: "t".into(), user_id: "u".into(), personal_token: false };
        let back: Session = serde_json::from_slice(&serde_json::to_vec(&s).unwrap()).unwrap();
        assert_eq!(back.server, "https://chat.acme.org");
        assert_eq!(post_id(&MessageId("p1/2".into())), "p1");
        assert_eq!(post_id(&MessageId("p1".into())), "p1");
        assert_eq!(presence("dnd"), Presence::Busy);
    }
}
