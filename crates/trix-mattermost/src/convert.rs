//! Mattermost's teams, channels and posts as Trixcomm's teams, conversations and messages. Pure,
//! so it's tested against made-up JSON.
//!
//! - A team is a team; its open and private channels are channels in it.
//! - A direct message channel ("D") is a 1:1 chat, a group message channel ("G") a group chat.
//! - A post is a message. Its position is when it was made (milliseconds), which is also how
//!   Mattermost marks how far a channel was read (`last_viewed_at`).
//! - A reply's `root_id` is its thread. System posts ("joined the channel") are notices.
//! - Files come as messages of their own: the post's text is the first file's caption.

use std::collections::HashMap;

use serde_json::Value;
use trix_core::*;

use crate::emoji;

/// Someone on the server.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct User {
    pub username: String,
    pub first_name: String,
    pub last_name: String,
    pub nickname: String,
    pub is_bot: bool,
    /// Their custom status ("🌴 On holiday"), while it lasts.
    pub status: Option<String>,
}

impl User {
    pub fn from_json(u: &Value) -> Option<(String, User)> {
        let s = |k: &str| u[k].as_str().unwrap_or_default().to_owned();
        let status = custom_status(&u["props"]["customStatus"], crate::now()).or_else(|| custom_status(&u["props"]["custom_status"], crate::now()));
        Some((u["id"].as_str()?.to_owned(), User { username: s("username"), first_name: s("first_name"), last_name: s("last_name"), nickname: s("nickname"), is_bot: u["is_bot"].as_bool().unwrap_or(false), status }))
    }

    /// Full name when they set one, otherwise their username.
    pub fn display(&self) -> String {
        let full = format!("{} {}", self.first_name, self.last_name).trim().to_owned();
        if !full.is_empty() {
            full
        } else if !self.nickname.is_empty() {
            self.nickname.clone()
        } else {
            self.username.clone()
        }
    }
}

/// A channel as the server describes it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Channel {
    pub id: String,
    pub team_id: String,
    /// "O" open, "P" private, "D" direct, "G" group.
    pub kind: String,
    /// The slug ("town-square"; for a DM "userid1__userid2").
    pub name: String,
    pub display_name: String,
    pub header: String,
    pub last_post_at: u64,
}

impl Channel {
    pub fn from_json(c: &Value) -> Option<Channel> {
        if c["delete_at"].as_u64().unwrap_or(0) > 0 {
            return None;
        }
        let s = |k: &str| c[k].as_str().unwrap_or_default().to_owned();
        Some(Channel { id: c["id"].as_str()?.to_owned(), team_id: s("team_id"), kind: s("type"), name: s("name"), display_name: s("display_name"), header: s("header"), last_post_at: c["last_post_at"].as_u64().unwrap_or(0) })
    }

    /// The other person in a DM ("a__b" with us as one of them; a DM with yourself is you).
    pub fn dm_partner(&self, me: &str) -> Option<String> {
        if self.kind != "D" {
            return None;
        }
        let (a, b) = self.name.split_once("__")?;
        Some(if a == me { b } else { a }.to_owned())
    }
}

/// How far we read a channel and how it notifies.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Membership {
    pub last_viewed_at: u64,
    /// "Mute channel" in Mattermost: unread only for mentions.
    pub muted: bool,
    /// Desktop notifications for mentions only.
    pub mentions_only: bool,
}

impl Membership {
    pub fn from_json(m: &Value) -> Option<(String, Membership)> {
        let props = &m["notify_props"];
        Some((m["channel_id"].as_str()?.to_owned(), Membership { last_viewed_at: m["last_viewed_at"].as_u64().unwrap_or(0), muted: props["mark_unread"].as_str() == Some("mention"), mentions_only: props["desktop"].as_str() == Some("mention") }))
    }
}

/// What converting needs to know: who we are, who people are, the teams' names.
pub struct Directory {
    pub account: AccountId,
    pub me: String,
    pub users: HashMap<String, User>,
    pub teams: HashMap<String, String>,
    pub favourites: std::collections::HashSet<String>,
}

impl Directory {
    pub fn new(account: AccountId, me: String) -> Self {
        Self { account, me, users: HashMap::new(), teams: HashMap::new(), favourites: Default::default() }
    }

    pub fn id(&self, remote: &str) -> ConversationId {
        ConversationId { account: self.account.clone(), remote: remote.to_owned() }
    }

    pub fn name_of(&self, user: &str) -> String {
        self.users.get(user).map(User::display).unwrap_or_else(|| user.to_owned())
    }

    fn my_username(&self) -> Option<&str> {
        self.users.get(&self.me).map(|u| u.username.as_str()).filter(|u| !u.is_empty())
    }

    pub fn conversation(&self, c: &Channel, membership: Option<&Membership>) -> Conversation {
        let partner = c.dm_partner(&self.me);
        let (kind, name, team_id) = match c.kind.as_str() {
            "D" => (ConversationKind::Direct, partner.as_deref().map(|p| self.name_of(p)).unwrap_or_else(|| c.display_name.clone()), None),
            "G" => (ConversationKind::Group, group_name(&c.display_name, self.my_username()), None),
            _ => {
                let team = self.teams.get(&c.team_id).cloned();
                (ConversationKind::Channel { team }, c.display_name.clone(), (!c.team_id.is_empty()).then(|| c.team_id.clone()))
            }
        };
        Conversation {
            id: self.id(&c.id),
            kind,
            name,
            topic: Some(c.header.trim().to_owned()).filter(|h| !h.is_empty()),
            avatar_url: partner.as_ref().map(|p| format!("user:{p}")),
            favourite: self.favourites.contains(&c.id),
            archived: false,
            muted: membership.is_some_and(|m| m.muted),
            mentions_only: membership.is_some_and(|m| m.mentions_only && !m.muted),
            dm_user: partner,
            invited_by: None,
            team_id,
            call_active: false,
            call_silent: false,
            extends: None,
            can_pin: true,
            pins: None,
            encrypted: false,
        }
    }

    /// A post as the events it makes: its message(s) (one per file), and its reactions.
    pub fn post(&self, p: &Value) -> Vec<AdapterEvent> {
        let Some(id) = p["id"].as_str() else { return vec![] };
        let channel = p["channel_id"].as_str().unwrap_or_default();
        let conversation = self.id(channel);
        if p["delete_at"].as_u64().unwrap_or(0) > 0 {
            return vec![AdapterEvent::MessageRedacted { conversation, id: MessageId(id.to_owned()) }];
        }
        let user = p["user_id"].as_str().unwrap_or_default();
        let props = &p["props"];
        // Webhooks and bots may post under a name of their own.
        let sender_name = props["override_username"].as_str().filter(|n| !n.is_empty()).map(ToOwned::to_owned).unwrap_or_else(|| self.name_of(user));
        let at = p["create_at"].as_u64().unwrap_or(0);
        let from_me = user == self.me && props["from_webhook"].as_str() != Some("true");
        let text = p["message"].as_str().unwrap_or_default();
        let kind = p["type"].as_str().unwrap_or_default();
        let thread_root = p["root_id"].as_str().filter(|r| !r.is_empty()).map(|r| MessageId(r.to_owned()));
        let mentions_me = !from_me && self.mentions_me(text, p);
        let base = |id: String, pos: u64, body: MessageBody| {
            AdapterEvent::Message(Message {
                id: MessageId(id),
                conversation: conversation.clone(),
                pos,
                sender: user.to_owned(),
                sender_name: sender_name.clone(),
                sent_at: at,
                body,
                thread_root: thread_root.clone(),
                reply_to: None,
                sender_avatar: (!user.is_empty()).then(|| format!("user:{user}")),
                mentions_me,
                from_me,
            })
        };
        let mut events = vec![];
        let files = p["metadata"]["files"].as_array().cloned().unwrap_or_default();
        if kind.starts_with("system_") {
            events.push(base(id.to_owned(), at, MessageBody::Notice { plain: text.to_owned() }));
        } else if files.is_empty() {
            events.push(base(id.to_owned(), at, text_body(text)));
        } else {
            // One file: the text is its caption. More: the text first, then each file after it.
            let caption = (files.len() == 1 && !text.trim().is_empty()).then(|| text.to_owned());
            if files.len() > 1 && !text.trim().is_empty() {
                events.push(base(id.to_owned(), at, text_body(text)));
            }
            for (i, f) in files.iter().enumerate() {
                let n = events.len() as u64;
                let mid = if n == 0 { id.to_owned() } else { format!("{id}/{i}") };
                // Each its own position, in order: a millisecond apart.
                events.push(base(mid, at + n, file_body(f, caption.clone())));
            }
        }
        // Reactions that came with it (live ones arrive as their own events).
        for r in p["metadata"]["reactions"].as_array().into_iter().flatten() {
            if let Some(e) = self.reaction(channel, r) {
                events.push(e);
            }
        }
        events
    }

    /// Our username, @channel, @all or @here (not in a DM), or a DM to us.
    fn mentions_me(&self, text: &str, p: &Value) -> bool {
        if p["props"]["mentions"].as_array().is_some_and(|m| m.iter().any(|v| v.as_str() == Some(self.me.as_str()))) {
            return true;
        }
        let words: Vec<&str> = text.split(|c: char| !(c.is_alphanumeric() || "@._-".contains(c))).collect();
        let named = |name: &str| words.iter().any(|w| w.trim_end_matches(['.', '_', '-']).eq_ignore_ascii_case(&format!("@{name}")));
        self.my_username().is_some_and(named) || named("channel") || named("all") || named("here")
    }

    /// A reaction: its id is post, person and emoji (removing it names the same).
    pub fn reaction(&self, channel: &str, r: &Value) -> Option<AdapterEvent> {
        let (post, user, name) = (r["post_id"].as_str()?, r["user_id"].as_str()?, r["emoji_name"].as_str()?);
        Some(AdapterEvent::Reaction {
            conversation: self.id(channel),
            target: MessageId(post.to_owned()),
            id: MessageId(reaction_id(post, user, name)),
            key: emoji::shown(name),
            sender: user.to_owned(),
            sender_name: self.name_of(user),
            from_me: user == self.me,
            at: r["create_at"].as_u64().unwrap_or(0),
        })
    }

    pub fn team(&self, t: &Value, channels: Vec<String>) -> Option<Team> {
        Some(Team {
            id: self.id(t["id"].as_str()?),
            name: t["display_name"].as_str().unwrap_or_default().to_owned(),
            topic: t["description"].as_str().filter(|d| !d.is_empty()).map(ToOwned::to_owned),
            avatar_url: (t["last_team_icon_update"].as_u64().unwrap_or(0) > 0).then(|| format!("team:{}", t["id"].as_str().unwrap_or_default())),
            children: channels,
            order: None,
        })
    }
}

/// A post's reactions as counts (after catching up, they replace what was shown).
pub fn reaction_counts(p: &Value, me: &str) -> Vec<ReactionCount> {
    let mut counts: Vec<ReactionCount> = vec![];
    for r in p["metadata"]["reactions"].as_array().into_iter().flatten() {
        let Some(name) = r["emoji_name"].as_str() else { continue };
        let key = emoji::shown(name);
        let mine = r["user_id"].as_str() == Some(me);
        match counts.iter_mut().find(|c| c.key == key) {
            Some(c) => {
                c.count += 1;
                c.mine |= mine;
            }
            None => counts.push(ReactionCount { key, count: 1, mine }),
        }
    }
    counts
}

/// An edited post's new text.
pub fn edited_body(p: &Value) -> MessageBody {
    text_body(p["message"].as_str().unwrap_or_default())
}

pub fn reaction_id(post: &str, user: &str, name: &str) -> String {
    format!("{post}:{user}:{name}")
}

/// A group's name without ourselves in it ("anna, bob, me" → "anna, bob").
fn group_name(display: &str, me: Option<&str>) -> String {
    let others: Vec<&str> = display.split(',').map(str::trim).filter(|n| Some(*n) != me && !n.is_empty()).collect();
    if others.is_empty() { display.to_owned() } else { others.join(", ") }
}

fn text_body(text: &str) -> MessageBody {
    let text = emoji::replace_shortcodes(text);
    let html = markdown_html(&text);
    MessageBody::Text { plain: text, html }
}

fn file_body(f: &Value, caption: Option<String>) -> MessageBody {
    let mime = f["mime_type"].as_str().filter(|m| !m.is_empty()).map(ToOwned::to_owned);
    let kind = match mime.as_deref().map(|m| m.split('/').next().unwrap_or_default()) {
        Some("image") => FileKind::Image,
        Some("video") => FileKind::Video,
        Some("audio") => FileKind::Audio,
        _ => FileKind::File,
    };
    MessageBody::File {
        name: f["name"].as_str().unwrap_or("file").to_owned(),
        media: format!("file:{}", f["id"].as_str().unwrap_or_default()),
        kind,
        mime,
        size: f["size"].as_u64(),
        caption: caption.map(|c| emoji::replace_shortcodes(&c)),
        voice: None,
    }
}

/// Rewrites the composer's mention links (`[Name](https://matrix.to/#/<id>)`) with `name_for`;
/// links it has no name for stay as they are.
pub fn rewrite_mentions(text: &str, name_for: impl Fn(&str) -> Option<String>) -> String {
    const LINK: &str = "](https://matrix.to/#/";
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('[') {
        let Some(mid) = rest[start..].find(LINK) else { break };
        let after = start + mid + LINK.len();
        let Some(end) = rest[after..].find(')') else { break };
        match name_for(&rest[after..after + end]) {
            Some(mention) => {
                out.push_str(&rest[..start]);
                out.push_str(&mention);
            }
            None => out.push_str(&rest[..after + end + 1]),
        }
        rest = &rest[after + end + 1..];
    }
    out.push_str(rest);
    out
}

/// A channel's URL name from its display name ("Release Plans!" → "release-plans"), with a few
/// random characters so it doesn't clash with an existing one.
pub fn slug(name: &str) -> String {
    let mut slug: String = name.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    while slug.contains("--") {
        slug = slug.replace("--", "-");
    }
    let slug = slug.trim_matches('-');
    let base: String = slug.chars().take(50).collect();
    let tail: String = (0..4).map(|_| char::from(b'a' + rand::random::<u8>() % 26)).collect();
    if base.is_empty() { format!("channel-{tail}") } else { format!("{base}-{tail}") }
}

/// Mattermost's Markdown as HTML, only when there's formatting in it (plain text stays plain).
/// HTML typed into a message is shown as text, as Mattermost does.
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

/// A page of posts (`{ order: [newest first], posts: {id: post} }`), oldest first.
pub fn ordered(page: &Value) -> Vec<Value> {
    let mut posts: Vec<Value> = page["order"].as_array().into_iter().flatten().filter_map(|id| id.as_str()).filter_map(|id| page["posts"].get(id).cloned()).collect();
    posts.reverse();
    posts
}

/// Everyone a page of posts mentions as author or reactor (to look up their names first).
pub fn people_in(posts: &[Value]) -> Vec<String> {
    let mut ids: Vec<String> = posts
        .iter()
        .flat_map(|p| std::iter::once(p["user_id"].as_str()).chain(p["metadata"]["reactions"].as_array().into_iter().flatten().map(|r| r["user_id"].as_str())))
        .flatten()
        .map(ToOwned::to_owned)
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// A custom status as Mattermost keeps it (a JSON string in the user's props: emoji name, text,
/// when it ends), as one line; None when there's none or it has ended (`now` in milliseconds).
pub fn custom_status(prop: &Value, now: u64) -> Option<String> {
    let v: Value = serde_json::from_str(prop.as_str()?).ok()?;
    let ends = v["expires_at"].as_str().and_then(iso_ms).filter(|_| !matches!(v["duration"].as_str(), None | Some("" | "dont_clear")));
    if ends.is_some_and(|end| end <= now) {
        return None;
    }
    let emoji = v["emoji"].as_str().filter(|e| !e.is_empty()).map(|name| crate::emoji::emoji(name).map(ToOwned::to_owned).unwrap_or_else(|| format!(":{name}:")));
    trix_core::status::join(emoji.as_deref(), v["text"].as_str().unwrap_or_default())
}

/// "2026-12-05T22:59:59.999Z" → milliseconds since 1970 (UTC times only, as Mattermost writes them).
pub fn iso_ms(s: &str) -> Option<u64> {
    let num = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, m, d, hh, mm, ss) = (num(0..4)?, num(5..7)?, num(8..10)?, num(11..13)?, num(14..16)?, num(17..19)?);
    let ms = if s.as_bytes().get(19) == Some(&b'.') { s.get(20..23).and_then(|f| f.parse::<i64>().ok()).unwrap_or(0) } else { 0 };
    // Days since 1970-01-01 (Howard Hinnant's days_from_civil).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    u64::try_from(((days * 24 + hh) * 60 + mm) * 60_000 + ss * 1000 + ms).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ME: &str = "me00000000000000000000000a";
    const ANNA: &str = "anna000000000000000000000a";

    fn dir() -> Directory {
        let mut d = Directory::new(AccountId("acc".into()), ME.into());
        d.users.insert(ME.into(), User { username: "willem".into(), ..Default::default() });
        d.users.insert(ANNA.into(), User { username: "anna".into(), first_name: "Anna".into(), last_name: "de Vries".into(), ..Default::default() });
        d.teams.insert("t1".into(), "Engineering".into());
        d
    }

    #[test]
    fn channels_become_conversations() {
        let d = dir();
        let open = Channel::from_json(&json!({ "id": "c1", "team_id": "t1", "type": "O", "name": "town-square", "display_name": "Town Square", "header": " Welcome " })).unwrap();
        let c = d.conversation(&open, Some(&Membership { last_viewed_at: 5, muted: true, mentions_only: false }));
        assert_eq!(c.kind, ConversationKind::Channel { team: Some("Engineering".into()) });
        assert_eq!((c.team_id.as_deref(), c.topic.as_deref(), c.muted), (Some("t1"), Some("Welcome"), true));
        let dm = Channel::from_json(&json!({ "id": "c2", "team_id": "", "type": "D", "name": format!("{ANNA}__{ME}"), "display_name": "" })).unwrap();
        let c = d.conversation(&dm, None);
        assert_eq!((c.kind.clone(), c.name.as_str(), c.dm_user.as_deref()), (ConversationKind::Direct, "Anna de Vries", Some(ANNA)));
        let gm = Channel::from_json(&json!({ "id": "c3", "type": "G", "name": "x", "display_name": "anna, bob, willem" })).unwrap();
        assert_eq!(d.conversation(&gm, None).name, "anna, bob");
        assert!(Channel::from_json(&json!({ "id": "c4", "delete_at": 9 })).is_none());
    }

    #[test]
    fn posts_become_messages() {
        let d = dir();
        let p = json!({ "id": "p1", "channel_id": "c1", "user_id": ANNA, "create_at": 1_800_000_000_000u64, "message": "hi @willem :+1: **now**", "root_id": "r1", "type": "",
            "metadata": { "reactions": [{ "user_id": ME, "post_id": "p1", "emoji_name": "heart", "create_at": 1 }] } });
        let ev = d.post(&p);
        let AdapterEvent::Message(m) = &ev[0] else { panic!("{ev:?}") };
        assert_eq!((m.pos, m.sender_name.as_str(), m.thread_root.as_ref().map(|r| r.0.as_str())), (1_800_000_000_000, "Anna de Vries", Some("r1")));
        assert!(m.mentions_me && !m.from_me);
        assert!(matches!(&m.body, MessageBody::Text { plain, html: Some(h) } if plain == "hi @willem 👍 **now**" && h.contains("<strong>now</strong>")));
        assert!(matches!(&ev[1], AdapterEvent::Reaction { key, from_me: true, id, .. } if key == "❤️" && id.0 == format!("p1:{ME}:heart")));
        // Deleted: gone.
        assert!(matches!(&d.post(&json!({ "id": "p1", "channel_id": "c1", "delete_at": 5 }))[..], [AdapterEvent::MessageRedacted { .. }]));
        // A system post is a notice.
        let sys = d.post(&json!({ "id": "p2", "channel_id": "c1", "user_id": ANNA, "type": "system_join_channel", "message": "anna joined the channel." }));
        assert!(matches!(&sys[0], AdapterEvent::Message(m) if matches!(&m.body, MessageBody::Notice { .. })));
    }

    #[test]
    fn files_are_messages_with_the_text_as_caption() {
        let d = dir();
        let p = json!({ "id": "p3", "channel_id": "c1", "user_id": ME, "create_at": 7, "message": "the plan",
            "metadata": { "files": [{ "id": "f1", "name": "plan.pdf", "mime_type": "application/pdf", "size": 1200 }] } });
        let ev = d.post(&p);
        assert!(matches!(&ev[..], [AdapterEvent::Message(m)] if m.id.0 == "p3" && m.from_me && matches!(&m.body, MessageBody::File { media, caption: Some(c), kind: FileKind::File, .. } if media == "file:f1" && c == "the plan")));
        let two = json!({ "id": "p4", "channel_id": "c1", "user_id": ME, "create_at": 8, "message": "pics",
            "metadata": { "files": [{ "id": "a", "name": "a.png", "mime_type": "image/png" }, { "id": "b", "name": "b.png", "mime_type": "image/png" }] } });
        let ids: Vec<String> = d.post(&two).iter().filter_map(|e| if let AdapterEvent::Message(m) = e { Some(m.id.0.clone()) } else { None }).collect();
        assert_eq!(ids, ["p4", "p4/0", "p4/1"]);
    }

    #[test]
    fn mentions_and_slugs() {
        let d = dir();
        let text = rewrite_mentions(&format!("hi [Anna de Vries](https://matrix.to/#/{ANNA}) and [x](https://matrix.to/#/nobody)"), |id| d.users.get(id).map(|u| format!("@{}", u.username)));
        assert_eq!(text, "hi @anna and [x](https://matrix.to/#/nobody)");
        let s = slug("Release Plans 2027!");
        assert!(s.starts_with("release-plans-2027-") && s.len() == "release-plans-2027-".len() + 4, "{s}");
    }

    #[test]
    fn pages_come_oldest_first() {
        let page = json!({ "order": ["b", "a"], "posts": { "a": { "id": "a", "user_id": "u1" }, "b": { "id": "b", "user_id": "u2", "metadata": { "reactions": [{ "user_id": "u3" }] } } } });
        let posts = ordered(&page);
        assert_eq!(posts.iter().map(|p| p["id"].as_str().unwrap()).collect::<Vec<_>>(), ["a", "b"]);
        assert_eq!(people_in(&posts), ["u1", "u2", "u3"]);
    }

    #[test]
    fn reads_a_custom_status_while_it_lasts() {
        assert_eq!(iso_ms("1970-01-02T00:00:01.500Z"), Some(86_401_500));
        assert_eq!(iso_ms("2026-12-05T12:00:00Z"), Some(1_796_472_000_000));
        let prop = json!(r#"{"emoji":"palm_tree","text":"On holiday","duration":"date_and_time","expires_at":"2026-12-05T12:00:00Z"}"#);
        assert_eq!(custom_status(&prop, 1_796_471_999_000).as_deref(), Some("🌴 On holiday"));
        assert_eq!(custom_status(&prop, 1_796_472_000_000), None);
        let forever = json!(r#"{"emoji":"house","text":"Working from home","duration":"","expires_at":"0001-01-01T00:00:00Z"}"#);
        assert_eq!(custom_status(&forever, u64::MAX).as_deref(), Some("🏠 Working from home"));
        assert_eq!(custom_status(&json!(r#"{"emoji":"partyparrot","text":""}"#), 0).as_deref(), Some(":partyparrot:"));
    }
}
