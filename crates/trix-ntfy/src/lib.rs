//! ntfy as an account: watch ntfy topics (ntfy.sh or your own server) and read their messages in
//! Trixcomm like chats, with notifications. Each topic is a conversation; writing in it publishes
//! to the topic. A topic is added as a new room and removed by leaving it.

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use futures::stream::{BoxStream, StreamExt};
use rand::distr::{Alphanumeric, SampleString};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use trix_core::adapter::{AdapterError, Result};
use trix_core::*;

pub const PROTOCOL: &str = "ntfy";
/// How far back the server's cache is read when watching starts (ntfy.sh keeps 12 hours).
const HISTORY: &str = "12h";
/// ntfy sends a keepalive every 45 seconds; silence much longer than that is a dead connection.
const SILENCE: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Session {
    server: String,
    topics: Vec<String>,
    /// An access token ("tk_…"), or user:password.
    token: Option<String>,
    /// Kept here only, as ntfy itself has no favourites, archive or per-topic notification
    /// settings: favourite topics, archived topics, and topic → "mentions" or "mute".
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    favourites: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    archived: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    levels: BTreeMap<String, String>,
}

/// Puts `topic` in `list` or takes it out.
fn mark(list: &mut Vec<String>, topic: &str, on: bool) {
    list.retain(|t| t != topic);
    if on {
        list.push(topic.to_owned());
    }
}

pub struct NtfyAdapter {
    account: Account,
    session: Mutex<Session>,
    http: reqwest::Client,
    events: Mutex<Option<mpsc::UnboundedSender<AdapterEvent>>>,
    watcher: Mutex<Option<JoinHandle<()>>>,
    shared: Arc<Shared>,
}

/// What the adapter and its watcher task both use.
struct Shared {
    account: AccountId,
    pos: AtomicU64,
    /// Messages already passed on (the cached history and the live stream overlap).
    seen: Mutex<HashSet<String>>,
    /// Messages we published ourselves (the stream echoes them back).
    sent: Mutex<HashSet<String>>,
}

fn err(e: impl std::fmt::Display) -> AdapterError {
    AdapterError::Other(e.to_string())
}

fn network(e: reqwest::Error) -> AdapterError {
    AdapterError::Network(e.to_string())
}

/// A topic name as ntfy allows it.
pub fn valid_topic(topic: &str) -> bool {
    !topic.is_empty() && topic.len() <= 64 && topic.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn client() -> reqwest::Client {
    // No overall timeout: the watching connection stays open (see SILENCE).
    reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).user_agent("Trixcomm").build().expect("http client")
}

fn authorized(builder: reqwest::RequestBuilder, token: Option<&str>) -> reqwest::RequestBuilder {
    match token.map(|t| (t, t.split_once(':'))) {
        Some((_, Some((user, password)))) => builder.basic_auth(user, Some(password)),
        Some((token, None)) => builder.bearer_auth(token),
        None => builder,
    }
}

/// Adds an ntfy account: checks that the server answers and the topics can be read.
pub async fn login(server: &str, topics: &[String], token: Option<&str>) -> Result<(Arc<NtfyAdapter>, Vec<u8>)> {
    let server = server.trim().trim_end_matches('/');
    let server = if server.starts_with("http") { server.to_owned() } else { format!("https://{server}") };
    let topics: Vec<String> = topics.iter().map(|t| t.trim().to_owned()).filter(|t| !t.is_empty()).collect();
    if topics.is_empty() {
        return Err(err("add at least one topic"));
    }
    if let Some(bad) = topics.iter().find(|t| !valid_topic(t)) {
        return Err(err(format!("\"{bad}\" isn't a topic name (letters, digits, - and _)")));
    }
    let token = token.map(str::trim).filter(|t| !t.is_empty()).map(ToOwned::to_owned);
    let http = client();
    // Reading the topics checks the server and the token in one go.
    let url = format!("{server}/{}/json?poll=1&since=1s", topics.join(","));
    let probe = authorized(http.get(url), token.as_deref()).timeout(Duration::from_secs(15)).send().await.map_err(network)?;
    match probe.status().as_u16() {
        200 => {}
        401 | 403 => return Err(AdapterError::Auth("the server wants an access token for these topics".into())),
        status => return Err(err(format!("the server answered {status}"))),
    }
    let host = reqwest::Url::parse(&server).ok().and_then(|u| u.host_str().map(ToOwned::to_owned)).unwrap_or_else(|| server.clone());
    let session = Session { server, topics, token, favourites: vec![], archived: vec![], levels: BTreeMap::new() };
    let blob = serde_json::to_vec(&session).map_err(err)?;
    let account = Account {
        id: AccountId(Alphanumeric.sample_string(&mut rand::rng(), 12)),
        protocol: ProtocolId(PROTOCOL.into()),
        org_name: format!("ntfy · {host}"),
        user_id: host,
        display_name: "ntfy".into(),
        avatar_url: None,
    };
    Ok((Arc::new(NtfyAdapter::new(account, session, http)), blob))
}

impl NtfyAdapter {
    fn new(account: Account, session: Session, http: reqwest::Client) -> Self {
        let shared = Arc::new(Shared { account: account.id.clone(), pos: AtomicU64::new(0), seen: Mutex::default(), sent: Mutex::default() });
        Self { account, session: Mutex::new(session), http, events: Mutex::new(None), watcher: Mutex::new(None), shared }
    }

    pub fn restore(account: Account, blob: &[u8]) -> Result<Arc<Self>> {
        let session: Session = serde_json::from_slice(blob).map_err(err)?;
        Ok(Arc::new(Self::new(account, session, client())))
    }

    fn conversation(&self, session: &Session, topic: &str) -> Conversation {
        let level = session.levels.get(topic).map(String::as_str);
        Conversation {
            id: ConversationId { account: self.account.id.clone(), remote: topic.to_owned() },
            // A named room: every message notifies by default (Settings → Notifications → chats).
            kind: ConversationKind::Room,
            name: topic.to_owned(),
            topic: None,
            avatar_url: None,
            favourite: session.favourites.iter().any(|t| t == topic),
            archived: session.archived.iter().any(|t| t == topic),
            muted: level == Some("mute"),
            mentions_only: level == Some("mentions"),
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

    fn send_event(&self, event: AdapterEvent) {
        if let Some(tx) = self.events.lock().unwrap().as_ref() {
            let _ = tx.send(event);
        }
    }

    /// (Re)starts watching the current topics, in one connection.
    fn watch(&self) {
        let Some(tx) = self.events.lock().unwrap().clone() else { return };
        if let Some(old) = self.watcher.lock().unwrap().take() {
            old.abort();
        }
        let session = self.session.lock().unwrap().clone();
        let (http, shared) = (self.http.clone(), self.shared.clone());
        *self.watcher.lock().unwrap() = Some(tokio::spawn(async move { shared.watch(http, session, tx).await }));
    }

    /// The topic list changed: stored again by the host, and watched anew.
    fn topics_changed(&self) {
        self.store();
        self.watch();
    }

    /// The session stored again by the host.
    fn store(&self) {
        if let Ok(blob) = serde_json::to_vec(&*self.session.lock().unwrap()) {
            self.send_event(AdapterEvent::SessionChanged { account: self.account.id.clone(), session: blob });
        }
    }

    /// Changes what's kept here about a topic (favourite, archived, notifications), stores it
    /// and shows the topic's room with it.
    fn change(&self, conversation: &ConversationId, edit: impl FnOnce(&mut Session, &str)) -> Result<()> {
        let room = {
            let mut session = self.session.lock().unwrap();
            if !session.topics.contains(&conversation.remote) {
                return Err(err(format!("not watching {}", conversation.remote)));
            }
            edit(&mut session, &conversation.remote);
            self.conversation(&session, &conversation.remote)
        };
        self.store();
        self.send_event(AdapterEvent::ConversationUpserted(room));
        Ok(())
    }
}

impl Shared {
    async fn watch(&self, http: reqwest::Client, session: Session, tx: mpsc::UnboundedSender<AdapterEvent>) {
        if session.topics.is_empty() {
            return;
        }
        // First the server's cached history, then from the last message seen after a reconnect.
        let mut since = HISTORY.to_owned();
        // Whether the server answered last time (None: not tried yet).
        let mut up = None;
        let mut wait = Duration::from_secs(2);
        loop {
            let url = format!("{}/{}/json?since={since}", session.server, session.topics.join(","));
            if let Err(reason) = self.listen(&http, &url, session.token.as_deref(), &tx, &mut since, &mut up, &mut wait).await {
                if std::mem::replace(&mut up, Some(false)) != Some(false) {
                    let _ = tx.send(AdapterEvent::ConnectionLost { reason });
                }
            }
            if tx.is_closed() {
                return;
            }
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(Duration::from_secs(60));
        }
    }

    /// One connection: passes on messages until it closes (Ok) or fails.
    #[allow(clippy::too_many_arguments)]
    async fn listen(&self, http: &reqwest::Client, url: &str, token: Option<&str>, tx: &mpsc::UnboundedSender<AdapterEvent>, since: &mut String, up: &mut Option<bool>, wait: &mut Duration) -> std::result::Result<(), String> {
        let mut response = authorized(http.get(url), token).send().await.map_err(|e| e.to_string())?;
        if !response.status().is_success() {
            return Err(format!("the server answered {}", response.status()));
        }
        if std::mem::replace(up, Some(true)) != Some(true) {
            let _ = tx.send(AdapterEvent::Connected);
        }
        *wait = Duration::from_secs(2);
        let mut buffer: Vec<u8> = vec![];
        loop {
            let chunk = match tokio::time::timeout(SILENCE, response.chunk()).await {
                Err(_) => return Err("no keepalive from the server".into()),
                Ok(Err(e)) => return Err(e.to_string()),
                Ok(Ok(None)) => return Ok(()),
                Ok(Ok(Some(chunk))) => chunk,
            };
            buffer.extend_from_slice(&chunk);
            while let Some(end) = buffer.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = buffer.drain(..=end).collect();
                let Ok(event) = serde_json::from_slice::<Value>(&line) else { continue };
                if event["event"] != "message" {
                    continue; // open, keepalive, poll_request
                }
                if let Some(id) = event["id"].as_str() {
                    *since = id.to_owned();
                }
                if let Some(message) = self.message(&event) {
                    let _ = tx.send(AdapterEvent::Message(message));
                }
            }
            if tx.is_closed() {
                return Ok(());
            }
        }
    }

    /// An ntfy message as a chat message, laid out as in ntfy's own apps: the title in bold above
    /// the text, tags as emoji in front, the link and attachment below. The topic itself is the
    /// sender (ntfy messages have none). Priority 4 and 5 count as a mention (they notify anyway).
    fn message(&self, e: &Value) -> Option<Message> {
        let id = e["id"].as_str()?.to_owned();
        if !self.seen.lock().unwrap().insert(id.clone()) {
            return None;
        }
        let topic = e["topic"].as_str()?.to_owned();
        let from_me = self.sent.lock().unwrap().contains(&id);
        Some(Message {
            id: MessageId(id),
            conversation: ConversationId { account: self.account.clone(), remote: topic.clone() },
            pos: self.pos.fetch_add(1, Ordering::Relaxed) + 1,
            sender: format!("ntfy:{topic}"),
            sender_name: topic,
            sent_at: e["time"].as_u64().unwrap_or(0) * 1000,
            body: body(e),
            thread_root: None,
            reply_to: None,
            sender_avatar: None,
            mentions_me: e["priority"].as_u64().unwrap_or(3) >= 4 && !from_me,
            from_me,
        })
    }
}

/// The text of an ntfy message: the title (the tags' emoji in front of it) on its own line above
/// the message, then the link and attachment. Formatted when there's a title (in bold) or the
/// message is Markdown; the plain text (previews, notifications, search) has the same lines.
fn body(e: &Value) -> MessageBody {
    let marks: String = e["tags"].as_array().map(|tags| tags.iter().filter_map(|t| t.as_str()).filter_map(emoji).collect()).unwrap_or_default();
    let marked = |s: &str| if marks.is_empty() { s.to_owned() } else { format!("{marks} {s}") };
    let title = e["title"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(marked);
    let text = e["message"].as_str().unwrap_or_default();
    let text = if title.is_some() { text.to_owned() } else { marked(text) };
    let mut below = vec![];
    if let Some(click) = e["click"].as_str().filter(|c| !c.is_empty()) {
        below.push(click.to_owned());
    }
    if let (Some(name), Some(url)) = (e["attachment"]["name"].as_str(), e["attachment"]["url"].as_str()) {
        below.push(format!("📎 {name}: {url}"));
    }
    let lines: Vec<&str> = title.iter().chain([&text]).chain(&below).map(String::as_str).filter(|l| !l.is_empty()).collect();
    let plain = lines.join("\n");
    let formatted = if e["content_type"] == "text/markdown" { markdown_html(&text) } else { None };
    if title.is_none() && formatted.is_none() {
        return MessageBody::Text { plain, html: None };
    }
    let mut html = title.as_deref().map(|t| format!("<strong>{}</strong>", escape(t))).unwrap_or_default();
    match formatted {
        // Paragraphs start on a line of their own after the title.
        Some(blocks) => {
            html.push_str(&blocks);
            for line in &below {
                html.push_str(&format!("<p>{}</p>", escape(line)));
            }
        }
        None => {
            for line in lines.iter().skip(1) {
                html.push_str("<br>");
                html.push_str(&escape(line).replace('\n', "<br>"));
            }
        }
    }
    MessageBody::Text { plain, html: Some(html) }
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Markdown as HTML, only when there's formatting in it (plain text stays plain). HTML typed
/// into a message is shown as text, as ntfy's apps do.
fn markdown_html(text: &str) -> Option<String> {
    use pulldown_cmark::{Event, Options, Parser, Tag};
    let options = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let formatted = Parser::new_ext(text, options).any(|e| match e {
        Event::Start(tag) => !matches!(tag, Tag::Paragraph),
        Event::Code(_) | Event::TaskListMarker(_) => true,
        _ => false,
    });
    if !formatted {
        return None;
    }
    let events = Parser::new_ext(text, options).map(|e| match e {
        Event::SoftBreak => Event::HardBreak,
        Event::Html(raw) | Event::InlineHtml(raw) => Event::Text(raw),
        other => other,
    });
    let mut html = String::new();
    pulldown_cmark::html::push_html(&mut html, events);
    Some(html)
}

/// The emoji for ntfy's most used tags (other tags aren't shown, as in ntfy's own apps).
fn emoji(tag: &str) -> Option<&'static str> {
    Some(match tag {
        "warning" => "⚠️",
        "rotating_light" => "🚨",
        "white_check_mark" | "heavy_check_mark" => "✅",
        "x" | "no_entry" => "❌",
        "tada" | "partying_face" => "🎉",
        "skull" => "💀",
        "loudspeaker" => "📢",
        "bell" => "🔔",
        "+1" => "👍",
        "-1" => "👎",
        "computer" => "💻",
        "fire" => "🔥",
        "calendar" => "📅",
        "speech_balloon" => "💬",
        "telephone_receiver" => "📞",
        "information_source" => "ℹ️",
        _ => return None,
    })
}

#[async_trait]
impl ProtocolAdapter for NtfyAdapter {
    fn account(&self) -> Account {
        self.account.clone()
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities::default()
    }

    async fn start(&self) -> Result<BoxStream<'static, AdapterEvent>> {
        let (tx, rx) = mpsc::unbounded_channel();
        let session = self.session.lock().unwrap().clone();
        for topic in &session.topics {
            let _ = tx.send(AdapterEvent::ConversationUpserted(self.conversation(&session, topic)));
        }
        *self.events.lock().unwrap() = Some(tx);
        self.watch();
        Ok(ReceiverStream(rx).boxed())
    }

    /// A fresh connection, continuing after the last message seen (seen ones aren't repeated).
    fn wake(&self) {
        self.watch();
    }

    async fn stop(&self) -> Result<()> {
        if let Some(task) = self.watcher.lock().unwrap().take() {
            task.abort();
        }
        *self.events.lock().unwrap() = None;
        Ok(())
    }

    /// Publishes to the topic (Markdown, as the composer writes it).
    async fn send(&self, conversation: &ConversationId, message: Outgoing) -> Result<MessageId> {
        let session = self.session.lock().unwrap().clone();
        let body = serde_json::json!({ "topic": conversation.remote, "message": message.text, "markdown": true });
        let request = self.http.post(&session.server).timeout(Duration::from_secs(15)).header("Content-Type", "application/json").body(body.to_string());
        let response = authorized(request, session.token.as_deref()).send().await.map_err(network)?;
        if !response.status().is_success() {
            return Err(err(format!("the server answered {}", response.status())));
        }
        let published: Value = response.json().await.map_err(network)?;
        let id = published["id"].as_str().ok_or_else(|| err("the server sent no message id"))?.to_owned();
        self.shared.sent.lock().unwrap().insert(id.clone());
        Ok(MessageId(id))
    }

    /// The topic's page on the server (subscribe there or in the ntfy app).
    async fn conversation_link(&self, conversation: &ConversationId) -> Result<String> {
        Ok(format!("{}/{}", self.session.lock().unwrap().server, conversation.remote))
    }

    /// ntfy has no read receipts; what you've read is kept here only.
    async fn send_read_receipt(&self, _conversation: &ConversationId, _thread_root: Option<&MessageId>, _up_to: &MessageId) -> Result<()> {
        Ok(())
    }

    /// "New room": watches another topic.
    async fn create_room(&self, room: &NewRoom) -> Result<CommandOutput> {
        let topic = room.name.trim().to_owned();
        if !valid_topic(&topic) {
            return Err(err(format!("\"{topic}\" isn't a topic name (letters, digits, - and _)")));
        }
        let conversation = {
            let mut session = self.session.lock().unwrap();
            if !session.topics.contains(&topic) {
                session.topics.push(topic.clone());
            }
            self.conversation(&session, &topic)
        };
        let key = conversation.id.key();
        self.send_event(AdapterEvent::ConversationUpserted(conversation));
        self.topics_changed();
        Ok(CommandOutput { message: format!("Watching {topic}"), open: Some(key), text: None })
    }

    /// Leaving a topic's room stops watching it.
    async fn leave(&self, conversation: &ConversationId) -> Result<()> {
        {
            let mut session = self.session.lock().unwrap();
            let topic = &conversation.remote;
            session.topics.retain(|t| t != topic);
            mark(&mut session.favourites, topic, false);
            mark(&mut session.archived, topic, false);
            session.levels.remove(topic);
        }
        self.send_event(AdapterEvent::ConversationRemoved(conversation.clone()));
        self.topics_changed();
        Ok(())
    }

    /// Kept in Trixcomm only (ntfy has no favourites).
    async fn set_favourite(&self, conversation: &ConversationId, value: bool) -> Result<()> {
        self.change(conversation, |s, topic| mark(&mut s.favourites, topic, value))
    }

    /// Kept in Trixcomm only.
    async fn set_archived(&self, conversation: &ConversationId, value: bool) -> Result<()> {
        self.change(conversation, |s, topic| mark(&mut s.archived, topic, value))
    }

    /// "all", "mentions" (priority 4 and 5 only) or "mute"; kept in Trixcomm only.
    async fn set_notification_level(&self, conversation: &ConversationId, level: &str) -> Result<()> {
        self.change(conversation, |s, topic| {
            if matches!(level, "mentions" | "mute") {
                s.levels.insert(topic.to_owned(), level.to_owned());
            } else {
                s.levels.remove(topic);
            }
        })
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

    fn shared() -> Shared {
        Shared { account: AccountId("a".into()), pos: AtomicU64::new(0), seen: Mutex::default(), sent: Mutex::default() }
    }

    #[test]
    fn turns_an_ntfy_message_into_a_chat_message() {
        let s = shared();
        let e = serde_json::json!({ "id": "abc", "time": 1795080000, "event": "message", "topic": "backups", "title": "Nightly backup", "message": "Done in 4 min",
            "priority": 5, "tags": ["white_check_mark", "server"], "click": "https://example.org/log", "attachment": { "name": "log.txt", "url": "https://example.org/log.txt" } });
        let m = s.message(&e).unwrap();
        // The topic sends; the title goes in bold above the text, as in ntfy's apps.
        assert_eq!(m.sender_name, "backups");
        assert_eq!(m.conversation.remote, "backups");
        assert_eq!(m.sent_at, 1_795_080_000_000);
        assert!(m.mentions_me && !m.from_me);
        let MessageBody::Text { plain, html } = &m.body else { panic!() };
        assert_eq!(plain, "✅ Nightly backup\nDone in 4 min\nhttps://example.org/log\n📎 log.txt: https://example.org/log.txt");
        assert_eq!(html.as_deref(), Some("<strong>✅ Nightly backup</strong><br>Done in 4 min<br>https://example.org/log<br>📎 log.txt: https://example.org/log.txt"));
        // Seen once: the same message from the history and the stream shows once.
        assert!(s.message(&e).is_none());
    }

    #[test]
    fn without_a_title_the_emoji_go_before_the_text() {
        let e = serde_json::json!({ "id": "x", "topic": "t", "message": "Disk <90%> full\nsoon", "tags": ["warning"] });
        assert!(matches!(body(&e), MessageBody::Text { plain, html: None } if plain == "⚠️ Disk <90%> full\nsoon"));
        let e = serde_json::json!({ "id": "y", "topic": "t", "title": "[prod] A & B", "message": "line 1\nline <2>" });
        let MessageBody::Text { plain, html } = body(&e) else { panic!() };
        assert_eq!(plain, "[prod] A & B\nline 1\nline <2>");
        assert_eq!(html.as_deref(), Some("<strong>[prod] A &amp; B</strong><br>line 1<br>line &lt;2&gt;"));
    }

    #[test]
    fn markdown_messages_are_formatted() {
        let e = serde_json::json!({ "id": "m", "topic": "t", "title": "Deploy", "message": "**done** <b>x</b>", "content_type": "text/markdown", "click": "https://ci.example.org/1" });
        let MessageBody::Text { plain, html: Some(html) } = body(&e) else { panic!() };
        assert_eq!(plain, "Deploy\n**done** <b>x</b>\nhttps://ci.example.org/1");
        assert_eq!(html, "<strong>Deploy</strong><p><strong>done</strong> &lt;b&gt;x&lt;/b&gt;</p>\n<p>https://ci.example.org/1</p>");
    }

    #[tokio::test]
    async fn favourites_archive_and_notifications_are_kept_with_the_account() {
        // A session stored before these existed still reads.
        let old = br#"{"server":"https://ntfy.sh","topics":["alerts","backups"],"token":null}"#;
        let account = Account { id: AccountId("a".into()), protocol: ProtocolId(PROTOCOL.into()), org_name: "ntfy".into(), user_id: "ntfy.sh".into(), display_name: "ntfy".into(), avatar_url: None };
        let adapter = NtfyAdapter::restore(account.clone(), old).unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        *adapter.events.lock().unwrap() = Some(tx);
        let alerts = ConversationId { account: account.id.clone(), remote: "alerts".into() };
        adapter.set_favourite(&alerts, true).await.unwrap();
        adapter.set_archived(&alerts, true).await.unwrap();
        adapter.set_notification_level(&alerts, "mute").await.unwrap();
        let mut stored = None;
        let mut room = None;
        while let Ok(event) = rx.try_recv() {
            match event {
                AdapterEvent::SessionChanged { session, .. } => stored = Some(session),
                AdapterEvent::ConversationUpserted(c) => room = Some(c),
                _ => {}
            }
        }
        let room = room.unwrap();
        assert!(room.favourite && room.archived && room.muted && !room.mentions_only);
        // Stored, and back after a restart.
        let again = NtfyAdapter::restore(account.clone(), &stored.unwrap()).unwrap();
        let session = again.session.lock().unwrap().clone();
        assert!(again.conversation(&session, "alerts").favourite && !again.conversation(&session, "backups").favourite);
        // Back to normal, and forgotten when the topic is left.
        adapter.set_notification_level(&alerts, "all").await.unwrap();
        assert!(adapter.session.lock().unwrap().levels.is_empty());
        adapter.leave(&alerts).await.unwrap();
        let session = adapter.session.lock().unwrap().clone();
        assert!(session.favourites.is_empty() && session.archived.is_empty() && session.topics == ["backups"]);
        let unknown = ConversationId { account: account.id, remote: "other".into() };
        assert!(adapter.set_favourite(&unknown, true).await.is_err());
    }

    #[test]
    fn topic_names() {
        assert!(valid_topic("trixcomm-alerts_1"));
        assert!(!valid_topic("with space") && !valid_topic("a/b") && !valid_topic(""));
    }
}

#[cfg(test)]
mod live {
    use super::*;

    #[tokio::test]
    #[ignore = "needs the internet (a throwaway topic on ntfy.sh)"]
    async fn watches_and_publishes() {
        let topic = format!("trixcomm-test-{}", rand::random::<u64>());
        let (adapter, _) = login("ntfy.sh", std::slice::from_ref(&topic), None).await.expect("login");
        let mut events = adapter.start().await.expect("start");
        assert!(matches!(events.next().await, Some(AdapterEvent::ConversationUpserted(c)) if c.name == topic));
        // Give the watcher a moment to connect, then publish into the topic.
        tokio::time::sleep(Duration::from_secs(2)).await;
        let conversation = ConversationId { account: adapter.account().id, remote: topic.clone() };
        let id = adapter.send(&conversation, Outgoing { text: "hello **world**".into(), ..Default::default() }).await.expect("send");
        let message = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if let Some(AdapterEvent::Message(m)) = events.next().await {
                    return m;
                }
            }
        })
        .await
        .expect("the message comes back over the watching connection");
        assert_eq!(message.id, id);
        assert!(message.from_me);
        assert_eq!(message.body.plain_text(), "hello **world**");
        adapter.stop().await.unwrap();
    }
}
