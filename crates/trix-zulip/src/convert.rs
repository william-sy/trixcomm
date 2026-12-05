//! Zulip's channels, topics and messages as Trixcomm's teams, channels and messages. Pure, so it's
//! tested against made-up JSON.
//!
//! - A Zulip channel ("stream") is a team; its topics are the team's channels ("s12/lunch").
//! - Direct messages: a 1:1 or group chat per set of people ("dm:7" or "dm:7,9", us left out).
//! - A message's position is its id (Zulip's ids only go up), times 16: the files of a message
//!   follow it one by one (see `pos`).
//! - Messages come as Zulip's own Markdown and are shown with ours: mentions ("@**Anna**") as
//!   "@Anna", ":emoji:" as the emoji, uploads ("[x.png](/user_uploads/…)") as files.

use std::collections::{BTreeMap, HashMap};

use serde_json::Value;
use trix_core::*;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct User {
    pub name: String,
    pub email: String,
    /// Absolute, or a path on the server.
    pub avatar_url: Option<String>,
    pub is_bot: bool,
}

impl User {
    pub fn from_json(u: &Value) -> Option<(u64, User)> {
        Some((u["user_id"].as_u64()?, User { name: u["full_name"].as_str().unwrap_or_default().to_owned(), email: u["email"].as_str().unwrap_or_default().to_owned(), avatar_url: u["avatar_url"].as_str().map(ToOwned::to_owned), is_bot: u["is_bot"].as_bool().unwrap_or(false) }))
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Stream {
    pub name: String,
    pub description: String,
    pub muted: bool,
}

/// Zulip's emoji names and codes ("+1" ↔ "1f44d"), as the server has them.
#[derive(Debug, Clone, Default)]
pub struct Emoji {
    pub name_to_code: HashMap<String, String>,
    pub code_to_name: HashMap<String, String>,
}

impl Emoji {
    /// From the server's `/static/generated/emoji/emoji_codes.json`.
    pub fn from_json(v: &Value) -> Emoji {
        let map = |k: &str| v[k].as_object().map(|m| m.iter().filter_map(|(a, b)| Some((a.clone(), b.as_str()?.to_owned()))).collect()).unwrap_or_default();
        Emoji { name_to_code: map("name_to_codepoint"), code_to_name: map("codepoint_to_name") }
    }

    /// The emoji for a code ("1f44d" → 👍).
    pub fn emoji(code: &str) -> String {
        code.split('-').filter_map(|h| u32::from_str_radix(h, 16).ok()).filter_map(char::from_u32).collect()
    }

    /// An emoji's code and Zulip name, when Zulip knows it.
    pub fn of(&self, emoji: &str) -> Option<(String, String)> {
        let code: Vec<String> = emoji.chars().filter(|c| *c != '\u{fe0f}').map(|c| format!("{:x}", c as u32)).collect();
        let code = code.join("-");
        self.code_to_name.get(&code).map(|name| (code, name.clone()))
    }
}

/// Where a conversation's messages go.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Topic { stream: u64, topic: String },
    /// The other people (us left out; only us: a note to self).
    Direct(Vec<u64>),
}

impl Target {
    pub fn remote(&self) -> String {
        match self {
            Target::Topic { stream, topic } => format!("s{stream}/{topic}"),
            Target::Direct(ids) => format!("dm:{}", ids.iter().map(u64::to_string).collect::<Vec<_>>().join(",")),
        }
    }

    pub fn of(remote: &str) -> Option<Target> {
        if let Some(ids) = remote.strip_prefix("dm:") {
            let ids: Option<Vec<u64>> = ids.split(',').map(|i| i.parse().ok()).collect();
            return ids.filter(|i| !i.is_empty()).map(Target::Direct);
        }
        let (stream, topic) = remote.strip_prefix('s')?.split_once('/')?;
        Some(Target::Topic { stream: stream.parse().ok()?, topic: topic.to_owned() })
    }

    /// The people of a direct message, sorted, without us (unless it's only us).
    pub fn direct(mut ids: Vec<u64>, me: u64) -> Target {
        ids.sort_unstable();
        ids.dedup();
        let others: Vec<u64> = ids.iter().copied().filter(|i| *i != me).collect();
        Target::Direct(if others.is_empty() { vec![me] } else { others })
    }
}

/// A team's id: the channel's ("s12").
pub fn team_remote(stream: u64) -> String {
    format!("s{stream}")
}

/// What a topic without a name is called (Zulip 9's "general chat").
pub const NO_TOPIC: &str = "general chat";

pub struct Directory {
    pub account: AccountId,
    pub me: u64,
    pub server: String,
    pub users: HashMap<u64, User>,
    pub streams: HashMap<u64, Stream>,
    pub emoji: Emoji,
    /// Topics muted (or, when the channel is muted, unmuted): (stream, topic) → muted.
    pub topic_muted: HashMap<(u64, String), bool>,
}

impl Directory {
    pub fn new(account: AccountId, me: u64, server: String) -> Self {
        Self { account, me, server, users: HashMap::new(), streams: HashMap::new(), emoji: Emoji::default(), topic_muted: HashMap::new() }
    }

    pub fn id(&self, remote: &str) -> ConversationId {
        ConversationId { account: self.account.clone(), remote: remote.to_owned() }
    }

    pub fn name_of(&self, user: u64) -> String {
        self.users.get(&user).map(|u| u.name.clone()).filter(|n| !n.is_empty()).unwrap_or_else(|| format!("user {user}"))
    }

    fn base(&self, target: &Target, kind: ConversationKind, name: String) -> Conversation {
        Conversation {
            id: self.id(&target.remote()),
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
            encrypted: false,
        }
    }

    pub fn conversation(&self, target: &Target) -> Conversation {
        match target {
            Target::Topic { stream, topic } => {
                let s = self.streams.get(stream);
                let name = if topic.is_empty() { NO_TOPIC.to_owned() } else { topic.clone() };
                let mut c = self.base(target, ConversationKind::Channel { team: s.map(|s| s.name.clone()) }, name);
                c.team_id = Some(team_remote(*stream));
                c.muted = self.topic_muted.get(&(*stream, topic.clone())).copied().unwrap_or(s.is_some_and(|s| s.muted));
                c
            }
            Target::Direct(ids) => {
                let names: Vec<String> = ids.iter().map(|i| self.name_of(*i)).collect();
                let kind = if ids.len() == 1 { ConversationKind::Direct } else { ConversationKind::Group };
                let mut c = self.base(target, kind, names.join(", "));
                if let [one] = ids[..] {
                    c.dm_user = Some(one.to_string());
                    c.avatar_url = Some(format!("user:{one}"));
                }
                c
            }
        }
    }

    pub fn team(&self, stream: u64, topics: &[String]) -> Option<Team> {
        let s = self.streams.get(&stream)?;
        Some(Team {
            id: self.id(&team_remote(stream)),
            name: s.name.clone(),
            topic: Some(s.description.clone()).filter(|d| !d.is_empty()),
            avatar_url: None,
            children: topics.iter().map(|t| Target::Topic { stream, topic: t.clone() }.remote()).collect(),
            order: None,
        })
    }

    /// Where a message belongs.
    pub fn target_of(&self, m: &Value) -> Option<Target> {
        match m["type"].as_str()? {
            "stream" | "channel" => Some(Target::Topic { stream: m["stream_id"].as_u64()?, topic: m["subject"].as_str().or(m["topic"].as_str()).unwrap_or_default().to_owned() }),
            _ => {
                let ids: Vec<u64> = m["display_recipient"].as_array()?.iter().filter_map(|r| r["id"].as_u64()).collect();
                Some(Target::direct(ids, self.me))
            }
        }
    }

    /// A message as its events: the message (and a file message per upload in it), its reactions.
    pub fn message(&self, m: &Value) -> Vec<AdapterEvent> {
        let (Some(id), Some(target)) = (m["id"].as_u64(), self.target_of(m)) else { return vec![] };
        let conversation = self.id(&target.remote());
        let sender = m["sender_id"].as_u64().unwrap_or(0);
        let from_me = sender == self.me;
        let flags: Vec<&str> = m["flags"].as_array().into_iter().flatten().filter_map(|f| f.as_str()).collect();
        let mentions_me = !from_me && flags.iter().any(|f| f.ends_with("mentioned"));
        let sender_name = m["sender_full_name"].as_str().map(ToOwned::to_owned).unwrap_or_else(|| self.name_of(sender));
        let at = m["timestamp"].as_u64().unwrap_or(0) * 1000;
        let base = |id: String, pos: u64, body: MessageBody| {
            AdapterEvent::Message(Message {
                id: MessageId(id),
                conversation: conversation.clone(),
                pos,
                sender: sender.to_string(),
                sender_name: sender_name.clone(),
                sent_at: at,
                body,
                thread_root: None,
                reply_to: None,
                sender_avatar: Some(format!("user:{sender}")),
                mentions_me,
                from_me,
            })
        };
        let content = m["content"].as_str().unwrap_or_default();
        let (text, uploads) = split_uploads(content);
        let mut events = vec![];
        // A poll or todo list ("/poll …", "/todo …"): its widget instead of the command's text.
        if let Some(body) = self.widget_body(id, m["submessages"].as_array().map(Vec::as_slice).unwrap_or_default()) {
            events.push(base(id.to_string(), pos(id, 0), body));
        } else if !text.trim().is_empty() || uploads.is_empty() {
            events.push(base(id.to_string(), pos(id, 0), self.text_body(&text)));
        }
        for (i, (name, path)) in uploads.iter().enumerate() {
            // The first file takes the message's id when there's no text before it.
            let n = events.len() as u64;
            let mid = if n == 0 { id.to_string() } else { format!("{id}/{i}") };
            events.push(base(mid, pos(id, n), file_body(name, path)));
        }
        for r in m["reactions"].as_array().into_iter().flatten() {
            if let Some(e) = self.reaction(&conversation, id, r) {
                events.push(e);
            }
        }
        events
    }

    pub fn reaction(&self, conversation: &ConversationId, message: u64, r: &Value) -> Option<AdapterEvent> {
        let user = r["user_id"].as_u64().or(r["user"]["user_id"].as_u64())?;
        let code = r["emoji_code"].as_str()?;
        Some(AdapterEvent::Reaction {
            conversation: conversation.clone(),
            target: MessageId(message.to_string()),
            id: MessageId(reaction_id(message, user, code)),
            key: reaction_key(r),
            sender: user.to_string(),
            sender_name: self.name_of(user),
            from_me: user == self.me,
            at: 0,
        })
    }

    /// Zulip's Markdown as ours: mentions, channel links and emoji written out, links to the
    /// server made whole.
    pub fn text_body(&self, content: &str) -> MessageBody {
        let text = self.plain(content);
        let html = markdown_html(&inline_math(&text)).map(|h| math_html(&h));
        MessageBody::Text { plain: text, html }
    }

    pub fn plain(&self, content: &str) -> String {
        let mut text = mentions(&spoilers(content));
        text = self.replace_emoji(&text);
        text.replace("](/", &format!("]({}/", self.server))
    }

    fn replace_emoji(&self, text: &str) -> String {
        if !text.contains(':') || self.emoji.name_to_code.is_empty() {
            return text.to_owned();
        }
        let mut out = String::with_capacity(text.len());
        let mut rest = text;
        while let Some(start) = rest.find(':') {
            out.push_str(&rest[..start]);
            let after = &rest[start + 1..];
            match after.find(':') {
                Some(end) if end > 0 && after[..end].chars().all(|c| c.is_ascii_alphanumeric() || "_+-".contains(c)) && self.emoji.name_to_code.contains_key(&after[..end]) => {
                    out.push_str(&Emoji::emoji(&self.emoji.name_to_code[&after[..end]]));
                    rest = &after[end + 1..];
                }
                _ => {
                    out.push(':');
                    rest = after;
                }
            }
        }
        out.push_str(rest);
        out
    }
}

/// The position of a message's `n`th part (0: the message itself).
pub fn pos(id: u64, n: u64) -> TimelinePos {
    id * 16 + n.min(15)
}

/// The position "read up to and with message `id`".
pub fn read_pos(id: u64) -> TimelinePos {
    id * 16 + 15
}

impl Directory {
    /// A widget message's body: a poll (its results fetched by the UI), or a todo list's text.
    pub fn widget_body(&self, id: u64, submessages: &[Value]) -> Option<MessageBody> {
        match widget(submessages)? {
            Widget::Poll(p) => Some(MessageBody::Poll { id: id.to_string(), question: p.question }),
            Widget::Todo(t) => {
                let mut lines = vec![];
                if !t.title.is_empty() {
                    lines.push(format!("**{}**", t.title));
                }
                for task in &t.tasks {
                    let mark = if task.done { "- [x]" } else { "- [ ]" };
                    lines.push(if task.desc.is_empty() { format!("{mark} {}", task.task) } else { format!("{mark} {}: {}", task.task, task.desc) });
                }
                Some(self.text_body(&lines.join("\n")))
            }
        }
    }
}

/// A Zulip widget, from its message's submessages (the first one starts it; the rest change it).
#[derive(Debug, Clone, PartialEq)]
pub enum Widget {
    Poll(Poll),
    Todo(Todo),
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Poll {
    pub question: String,
    /// (key, text): "canned,0" for the first options, "<sender>,<n>" for ones added later.
    pub options: Vec<(String, String)>,
    /// Who voted for which option.
    pub votes: BTreeMap<String, std::collections::BTreeSet<u64>>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Todo {
    pub title: String,
    pub tasks: Vec<Task>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Task {
    /// "0,canned" for the first tasks, "<n>,<sender>" for ones added later.
    pub key: String,
    pub task: String,
    pub desc: String,
    pub done: bool,
}

pub fn widget(submessages: &[Value]) -> Option<Widget> {
    let parsed: Vec<(u64, Value)> = submessages
        .iter()
        .filter(|s| s["msg_type"].as_str().unwrap_or("widget") == "widget")
        .filter_map(|s| Some((s["sender_id"].as_u64().unwrap_or(0), serde_json::from_str::<Value>(s["content"].as_str()?).ok()?)))
        .collect();
    let (_, first) = parsed.first()?;
    let extra = &first["extra_data"];
    match first["widget_type"].as_str()? {
        "poll" => {
            let mut poll = Poll { question: extra["question"].as_str().unwrap_or_default().to_owned(), ..Default::default() };
            for (i, o) in extra["options"].as_array().into_iter().flatten().enumerate() {
                poll.options.push((format!("canned,{i}"), o.as_str().unwrap_or_default().to_owned()));
            }
            for (sender, c) in &parsed[1..] {
                match c["type"].as_str() {
                    Some("vote") => {
                        let Some(key) = c["key"].as_str() else { continue };
                        let voters = poll.votes.entry(key.to_owned()).or_default();
                        if c["vote"].as_i64() == Some(-1) {
                            voters.remove(sender);
                        } else {
                            voters.insert(*sender);
                        }
                    }
                    Some("new_option") => {
                        let key = format!("{sender},{}", c["idx"].as_u64().unwrap_or(0));
                        poll.options.push((key, c["option"].as_str().unwrap_or_default().to_owned()));
                    }
                    Some("question") => poll.question = c["question"].as_str().unwrap_or_default().to_owned(),
                    _ => {}
                }
            }
            Some(Widget::Poll(poll))
        }
        "todo" => {
            let mut todo = Todo { title: extra["task_list_title"].as_str().unwrap_or_default().to_owned(), ..Default::default() };
            for (i, t) in extra["tasks"].as_array().into_iter().flatten().enumerate() {
                todo.tasks.push(Task { key: format!("{i},canned"), task: t["task"].as_str().unwrap_or_default().to_owned(), desc: t["desc"].as_str().unwrap_or_default().to_owned(), done: false });
            }
            for (sender, c) in &parsed[1..] {
                match c["type"].as_str() {
                    Some("new_task") => {
                        let key = format!("{},{sender}", c["key"].as_u64().map(|k| k.to_string()).or(c["key"].as_str().map(ToOwned::to_owned)).unwrap_or_default());
                        todo.tasks.push(Task { key, task: c["task"].as_str().unwrap_or_default().to_owned(), desc: c["desc"].as_str().unwrap_or_default().to_owned(), done: c["completed"].as_bool().unwrap_or(false) });
                    }
                    Some("strike") => {
                        if let Some(task) = todo.tasks.iter_mut().find(|t| Some(t.key.as_str()) == c["key"].as_str()) {
                            task.done = !task.done;
                        }
                    }
                    Some("new_task_list_title") => todo.title = c["title"].as_str().unwrap_or_default().to_owned(),
                    _ => {}
                }
            }
            Some(Widget::Todo(todo))
        }
        _ => None,
    }
}

/// A poll as Trixcomm shows it; `ours`: we started it.
pub fn poll_view(poll: &Poll, me: u64, ours: bool) -> PollView {
    let count = |key: &str| poll.votes.get(key).map(|v| v.len() as u32).unwrap_or(0);
    let voters: std::collections::BTreeSet<u64> = poll.votes.values().flatten().copied().collect();
    PollView {
        question: poll.question.clone(),
        answers: poll.options.iter().map(|(k, text)| (k.clone(), text.clone(), count(k))).collect(),
        // Zulip polls take a vote on each option.
        max_selections: poll.options.len().max(1) as u32,
        disclosed: true,
        ended: false,
        mine: poll.options.iter().filter(|(k, _)| poll.votes.get(k).is_some_and(|v| v.contains(&me))).map(|(k, _)| k.clone()).collect(),
        voters: voters.len() as u32,
        ours,
    }
}

pub fn reaction_id(message: u64, user: u64, code: &str) -> String {
    format!("{message}:{user}:{code}")
}

/// A reaction as shown: the emoji, or ":name:" for an organisation's own.
pub fn reaction_key(r: &Value) -> String {
    match (r["reaction_type"].as_str(), r["emoji_code"].as_str()) {
        (Some("unicode_emoji") | None, Some(code)) => Emoji::emoji(code),
        _ => format!(":{}:", r["emoji_name"].as_str().unwrap_or("?")),
    }
}

/// "@**Anna**" and "@**Anna|12**" → "@Anna"; silent "@_**Anna**" → "Anna"; groups "@*team*" →
/// "@team"; channel links "#**general>lunch**" → "#general > lunch".
pub fn mentions(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let next = ["@_**", "@**", "#**", "@*"].iter().filter_map(|p| rest.find(p).map(|i| (i, *p))).min_by_key(|(i, p)| (*i, std::cmp::Reverse(p.len())));
        let Some((at, prefix)) = next else { break };
        let closer = if prefix == "@*" { "*" } else { "**" };
        let body_start = at + prefix.len();
        match rest[body_start..].find(closer) {
            Some(len) if len > 0 && !rest[body_start..body_start + len].contains('\n') => {
                out.push_str(&rest[..at]);
                let name = &rest[body_start..body_start + len];
                let name = name.split('|').next().unwrap_or(name);
                match prefix {
                    "@_**" => out.push_str(name),
                    "#**" => {
                        out.push('#');
                        out.push_str(&name.replacen('>', " > ", 1));
                    }
                    _ => {
                        out.push('@');
                        out.push_str(name);
                    }
                }
                rest = &rest[body_start + len + closer.len()..];
            }
            _ => {
                out.push_str(&rest[..body_start]);
                rest = &rest[body_start..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Zulip's spoiler blocks ("```spoiler Title" … "```") as a quote headed "Spoiler: Title" (shown
/// open; better than a code block).
pub fn spoilers(text: &str) -> String {
    if !text.contains("```spoiler") {
        return text.to_owned();
    }
    let mut out = vec![];
    let mut inside = false;
    for line in text.lines() {
        if let Some(title) = line.trim_start().strip_prefix("```spoiler") {
            inside = true;
            let title = title.trim();
            out.push(if title.is_empty() { "> **Spoiler**".to_owned() } else { format!("> **Spoiler: {title}**") });
        } else if inside && line.trim() == "```" {
            inside = false;
            out.push(String::new());
        } else if inside {
            out.push(format!("> {line}"));
        } else {
            out.push(line.to_owned());
        }
    }
    out.join("\n").trim_end().to_owned()
}

/// The composer's mention links (`[Name](https://matrix.to/#/<id>)`) as Zulip's "@**Name|id**".
pub fn rewrite_mentions(text: &str, name_of: impl Fn(u64) -> Option<String>) -> String {
    const LINK: &str = "](https://matrix.to/#/";
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('[') {
        let Some(mid) = rest[start..].find(LINK) else { break };
        let after = start + mid + LINK.len();
        let Some(end) = rest[after..].find(')') else { break };
        let id = rest[after..after + end].parse::<u64>().ok();
        match id.and_then(|id| name_of(id).map(|n| (id, n))) {
            Some((id, name)) => {
                out.push_str(&rest[..start]);
                out.push_str(&format!("@**{name}|{id}**"));
            }
            None => out.push_str(&rest[..after + end + 1]),
        }
        rest = &rest[after + end + 1..];
    }
    out.push_str(rest);
    out
}

/// Uploads linked in a message ("[plan.pdf](/user_uploads/2/ab/xyz/plan.pdf)"): the text without
/// those links (when a link is all of its line), and each upload's name and path.
pub fn split_uploads(content: &str) -> (String, Vec<(String, String)>) {
    let mut uploads = vec![];
    let mut kept = vec![];
    for line in content.lines() {
        let mut rest = line.trim();
        let mut found = vec![];
        // A line of nothing but upload links (the way Zulip writes them) becomes files.
        while let Some(link) = parse_link(rest).filter(|(_, path, _)| path.starts_with("/user_uploads/")) {
            found.push((link.0, link.1));
            rest = link.2.trim_start();
        }
        if !found.is_empty() && rest.is_empty() {
            uploads.extend(found);
        } else {
            kept.push(line);
        }
    }
    (kept.join("\n").trim().to_owned(), uploads)
}

/// "[name](path) rest" → (name, path, rest).
fn parse_link(s: &str) -> Option<(String, String, &str)> {
    let s = s.strip_prefix('[')?;
    let close = s.find("](")?;
    let name = &s[..close];
    let after = &s[close + 2..];
    let end = after.find(')')?;
    Some((name.to_owned(), after[..end].to_owned(), &after[end + 1..]))
}

fn file_body(name: &str, path: &str) -> MessageBody {
    let ext = path.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
    let (kind, mime) = match ext.as_str() {
        "png" => (FileKind::Image, "image/png"),
        "jpg" | "jpeg" => (FileKind::Image, "image/jpeg"),
        "gif" => (FileKind::Image, "image/gif"),
        "webp" => (FileKind::Image, "image/webp"),
        "mp4" => (FileKind::Video, "video/mp4"),
        "webm" => (FileKind::Video, "video/webm"),
        "mov" => (FileKind::Video, "video/quicktime"),
        "mp3" => (FileKind::Audio, "audio/mpeg"),
        "ogg" | "oga" => (FileKind::Audio, "audio/ogg"),
        "m4a" => (FileKind::Audio, "audio/mp4"),
        "wav" => (FileKind::Audio, "audio/wav"),
        "pdf" => (FileKind::File, "application/pdf"),
        _ => (FileKind::File, ""),
    };
    let name = if name.trim().is_empty() { path.rsplit('/').next().unwrap_or("file").to_owned() } else { name.to_owned() };
    MessageBody::File { name, media: format!("upload:{path}"), kind, mime: (!mime.is_empty()).then(|| mime.to_owned()), size: None, caption: None, voice: None }
}

/// Marks inline maths ("$$x^2$$", on one line) as code with a marker, for `math_html` to find.
const MATH: char = '\u{f8ff}';

pub fn inline_math(text: &str) -> String {
    if !text.contains("$$") {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut in_fence = false;
    for (i, line) in text.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
        }
        if in_fence {
            out.push_str(line);
            continue;
        }
        let mut rest = line;
        while let Some(start) = rest.find("$$") {
            let after = &rest[start + 2..];
            let Some(end) = after.find("$$").filter(|e| *e > 0) else { break };
            let tex = &after[..end];
            let ticks = if tex.contains('`') { "``" } else { "`" };
            out.push_str(&rest[..start]);
            out.push_str(&format!("{ticks}{MATH}{tex}{ticks}"));
            rest = &after[end + 2..];
        }
        out.push_str(rest);
    }
    out
}

/// Maths in the HTML as Matrix writes it (`data-mx-maths`, which the app sets with KaTeX):
/// the marked inline code, and ```math blocks.
pub fn math_html(html: &str) -> String {
    let mut out = html.to_owned();
    let open = format!("<code>{MATH}");
    while let Some(start) = out.find(&open) {
        let Some(len) = out[start..].find("</code>") else { break };
        let tex = out[start + open.len()..start + len].to_owned();
        out.replace_range(start..start + len + "</code>".len(), &format!("<span data-mx-maths=\"{tex}\"><code>{tex}</code></span>"));
    }
    let block = "<pre><code class=\"language-math\">";
    while let Some(start) = out.find(block) {
        let Some(len) = out[start..].find("</code></pre>") else { break };
        let tex = out[start + block.len()..start + len].trim_end().to_owned();
        out.replace_range(start..start + len + "</code></pre>".len(), &format!("<div data-mx-maths=\"{tex}\"><pre><code>{tex}</code></pre></div>"));
    }
    out
}

/// Markdown as HTML, only when there's formatting in it; typed HTML shown as text.
pub fn markdown_html(text: &str) -> Option<String> {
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

/// Unread messages from the register answer, by conversation (`unread_msgs`).
pub fn unread(state: &Value, me: u64) -> BTreeMap<String, Vec<u64>> {
    let mut out: BTreeMap<String, Vec<u64>> = BTreeMap::new();
    let u = &state["unread_msgs"];
    for s in u["streams"].as_array().into_iter().flatten() {
        if let Some(stream) = s["stream_id"].as_u64() {
            let target = Target::Topic { stream, topic: s["topic"].as_str().unwrap_or_default().to_owned() };
            out.entry(target.remote()).or_default().extend(ids(&s["unread_message_ids"]));
        }
    }
    for d in u["dms"].as_array().or(u["pms"].as_array()).into_iter().flatten() {
        if let Some(other) = d["other_user_id"].as_u64().or(d["sender_id"].as_u64()) {
            out.entry(Target::direct(vec![other], me).remote()).or_default().extend(ids(&d["unread_message_ids"]));
        }
    }
    for h in u["huddles"].as_array().into_iter().flatten() {
        let people: Vec<u64> = h["user_ids_string"].as_str().unwrap_or_default().split(',').filter_map(|i| i.parse().ok()).collect();
        out.entry(Target::direct(people, me).remote()).or_default().extend(ids(&h["unread_message_ids"]));
    }
    out
}

fn ids(v: &Value) -> impl Iterator<Item = u64> + '_ {
    v.as_array().into_iter().flatten().filter_map(Value::as_u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ME: u64 = 7;

    fn dir() -> Directory {
        let mut d = Directory::new(AccountId("acc".into()), ME, "https://acme.zulipchat.com".into());
        d.users.insert(9, User { name: "Anna".into(), ..Default::default() });
        d.users.insert(11, User { name: "Bob".into(), ..Default::default() });
        d.streams.insert(12, Stream { name: "general".into(), description: "Everyone".into(), muted: false });
        d.emoji = Emoji::from_json(&json!({ "name_to_codepoint": { "+1": "1f44d", "tada": "1f389" }, "codepoint_to_name": { "1f44d": "+1", "1f389": "tada" } }));
        d
    }

    #[test]
    fn targets_and_conversations() {
        let d = dir();
        let topic = Target::Topic { stream: 12, topic: "lunch/plans".into() };
        assert_eq!(topic.remote(), "s12/lunch/plans");
        assert_eq!(Target::of("s12/lunch/plans"), Some(topic.clone()));
        let c = d.conversation(&topic);
        assert_eq!((c.kind.clone(), c.team_id.as_deref(), c.name.as_str()), (ConversationKind::Channel { team: Some("general".into()) }, Some("s12"), "lunch/plans"));
        assert_eq!(Target::direct(vec![11, ME, 9], ME).remote(), "dm:9,11");
        assert_eq!(Target::direct(vec![ME], ME).remote(), "dm:7");
        let g = d.conversation(&Target::of("dm:9,11").unwrap());
        assert_eq!((g.kind, g.name.as_str()), (ConversationKind::Group, "Anna, Bob"));
        let dm = d.conversation(&Target::of("dm:9").unwrap());
        assert_eq!((dm.kind, dm.dm_user.as_deref()), (ConversationKind::Direct, Some("9")));
        assert_eq!(d.team(12, &["lunch".into()]).unwrap().children, vec!["s12/lunch"]);
    }

    #[test]
    fn messages_and_their_text() {
        let d = dir();
        let m = json!({ "id": 100, "type": "stream", "stream_id": 12, "subject": "lunch", "sender_id": 9, "sender_full_name": "Anna", "timestamp": 1_800_000_000u64,
            "content": "hi @**Willem|7**, see #**general>plans** :tada: [doc](/user_uploads/2/a/b/doc.pdf) **now**", "flags": ["mentioned"],
            "reactions": [{ "emoji_name": "+1", "emoji_code": "1f44d", "reaction_type": "unicode_emoji", "user_id": 7 }] });
        let ev = d.message(&m);
        let AdapterEvent::Message(msg) = &ev[0] else { panic!("{ev:?}") };
        assert_eq!((msg.pos, msg.conversation.remote.as_str(), msg.sent_at), (1600, "s12/lunch", 1_800_000_000_000));
        assert!(msg.mentions_me && !msg.from_me);
        let plain = msg.body.plain_text();
        assert_eq!(plain, "hi @Willem, see #general > plans 🎉 [doc](https://acme.zulipchat.com/user_uploads/2/a/b/doc.pdf) **now**");
        assert!(matches!(&ev[1], AdapterEvent::Reaction { key, from_me: true, id, .. } if key == "👍" && id.0 == "100:7:1f44d"));
        assert_eq!(d.emoji.of("👍"), Some(("1f44d".into(), "+1".into())));
    }

    #[test]
    fn uploads_on_their_own_line_are_files() {
        let d = dir();
        let m = json!({ "id": 101, "type": "private", "display_recipient": [{ "id": 7 }, { "id": 9 }], "sender_id": 7, "timestamp": 1,
            "content": "the plan\n[plan.pdf](/user_uploads/2/ab/x/plan.pdf)\n[photo.png](/user_uploads/2/ab/y/photo.png)" });
        let ev = d.message(&m);
        let ids: Vec<&str> = ev.iter().filter_map(|e| if let AdapterEvent::Message(m) = e { Some(m.id.0.as_str()) } else { None }).collect();
        assert_eq!(ids, ["101", "101/0", "101/1"]);
        assert!(matches!(&ev[2], AdapterEvent::Message(m) if m.conversation.remote == "dm:9" && m.from_me && matches!(&m.body, MessageBody::File { kind: FileKind::Image, media, .. } if media == "upload:/user_uploads/2/ab/y/photo.png")));
        assert_eq!(mentions("@_**Anna** and @*backend* and a **bold** word"), "Anna and @backend and a **bold** word");
    }

    #[test]
    fn spoilers_and_mentions_written_out() {
        assert_eq!(spoilers("before\n```spoiler The end\nthey win\n```\nafter"), "before\n> **Spoiler: The end**\n> they win\n\nafter");
        let d = dir();
        assert_eq!(rewrite_mentions("hi [Anna](https://matrix.to/#/9)!", |id| d.users.get(&id).map(|u| u.name.clone())), "hi @**Anna|9**!");
    }

    #[test]
    fn maths_as_matrix_writes_it() {
        let d = dir();
        let MessageBody::Text { plain, html: Some(html) } = d.text_body("area $$\\pi r^2$$ and\n```math\nx < 1\n```") else { panic!() };
        assert_eq!(plain, "area $$\\pi r^2$$ and\n```math\nx < 1\n```");
        assert!(html.contains(r#"<span data-mx-maths="\pi r^2"><code>\pi r^2</code></span>"#), "{html}");
        assert!(html.contains(r#"<div data-mx-maths="x &lt; 1"><pre><code>x &lt; 1</code></pre></div>"#), "{html}");
        // In a code block it stays as typed.
        assert_eq!(inline_math("```\n$$a$$\n```"), "```\n$$a$$\n```");
    }

    #[test]
    fn polls_and_todo_lists() {
        let sub = |sender: u64, c: Value| json!({ "msg_type": "widget", "sender_id": sender, "content": c.to_string() });
        let poll = vec![
            sub(9, json!({ "widget_type": "poll", "extra_data": { "question": "Lunch?", "options": ["Pizza", "Sushi"] } })),
            sub(7, json!({ "type": "vote", "key": "canned,1", "vote": 1 })),
            sub(9, json!({ "type": "new_option", "idx": 1, "option": "Soup" })),
            sub(9, json!({ "type": "vote", "key": "9,1", "vote": 1 })),
            sub(7, json!({ "type": "vote", "key": "9,1", "vote": 1 })),
            sub(7, json!({ "type": "vote", "key": "9,1", "vote": -1 })),
        ];
        let Some(Widget::Poll(p)) = widget(&poll) else { panic!() };
        let view = poll_view(&p, ME, false);
        assert_eq!(view.answers, vec![("canned,0".into(), "Pizza".into(), 0), ("canned,1".into(), "Sushi".into(), 1), ("9,1".into(), "Soup".into(), 1)]);
        assert_eq!((view.mine.clone(), view.voters), (vec!["canned,1".to_owned()], 2));
        let todo = vec![
            sub(9, json!({ "widget_type": "todo", "extra_data": { "task_list_title": "Release", "tasks": [{ "task": "Build", "desc": "" }] } })),
            sub(7, json!({ "type": "new_task", "key": 1, "task": "Test", "desc": "on a server", "completed": false })),
            sub(7, json!({ "type": "strike", "key": "0,canned" })),
        ];
        let d = dir();
        let MessageBody::Text { plain, .. } = d.widget_body(5, &todo).unwrap() else { panic!() };
        assert_eq!(plain, "**Release**\n- [x] Build\n- [ ] Test: on a server");
    }

    #[test]
    fn unread_from_register() {
        let state = json!({ "unread_msgs": { "streams": [{ "stream_id": 12, "topic": "lunch", "unread_message_ids": [5, 6] }], "dms": [{ "other_user_id": 9, "unread_message_ids": [8] }], "huddles": [{ "user_ids_string": "7,9,11", "unread_message_ids": [9] }] } });
        let u = unread(&state, ME);
        assert_eq!(u.get("s12/lunch"), Some(&vec![5, 6]));
        assert_eq!(u.get("dm:9"), Some(&vec![8]));
        assert_eq!(u.get("dm:9,11"), Some(&vec![9]));
    }
}
